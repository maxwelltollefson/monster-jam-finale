#!/usr/bin/env python3
"""Real PBR maps (normal + ORM) and tiered basecolour for the Beam-Monsters truck bodies.

WHY THIS EXISTS
---------------
`convert_trucks.py` exports a body as COLOUR ONLY: Blender caps every image at 1024 px, writes it
as JPEG, and only the base-colour map ever reaches the GLB.  The pack itself ships full 4096 x 4096
PBR sets next to every body (`<stem>_n.normal.dds`, `_r.data.dds`, `_m.data.dds`, `_o.data.dds`)
and names them per material in `main.materials.json` — with `clearCoatFactor: 1` on the painted
gelcoat, i.e. the pack's own authoring intent is clearcoat paint.  The one normal map that DOES
ship inside the GLB is a 1024 px JPEG of a 4096 px BC5 normal (44 kB on the 1950 Chevy body): JPEG
on a tangent-space normal wrecks it.

This tool reads those DDS files directly with Pillow (BC1/BC4/BC5/BC7 all decode) and writes, per
family, a small manifest plus the two maps the renderer can actually use:

    public/assets/tex/pbr/<family>/n-<set>-<size>.png     tangent-space normal (lossless PNG)
    public/assets/tex/pbr/<family>/orm-<set>-<size>.png   R = AO, G = roughness, B = metalness
    public/assets/tex/pbr/<family>/pbr.json               material slot -> maps, tiers, ?v= stamps

TWO TIERS, because a 4K RGBA map is 85 MiB of VRAM and an iPhone tab is killed around 1.5 GB of
whole-page memory (WebGL textures count against the page):
    desktop  normal 2048 + ORM 1024     21.3 + 5.3 MiB
    phone    normal 1024 + ORM 1024      5.3 + 5.3 MiB
The hero body (Grave Digger / chevy) is the exception: the pack's source is already 4096, so that
one family is written 4096 desktop / 2048 phone for BOTH the normal and the ORM. No 8K.

BC5 NORMALS
------------
Pillow decodes DXGI BC5 (the pack's `_n.normal.dds`) as RGB with the blue channel stuck at 0.
A tangent-space normal whose Z is 0 points backwards, and the paint reads as a flat livery JPEG
no matter how good the albedo is. `reconstruct_normal()` rebuilds Z = sqrt(1-x^2-y^2). The green
channel is left alone: the GLB Blender already shipped correlates +0.995 with this DDS, so the
pack's XY are the convention three.js has been lighting.

A map that is FLAT (every texel within a hair of the same value) is not written at all: the
manifest carries the scalar instead and the renderer uses the factor.  That is most of the small
parts (bolts, lexan, lens) and it is free memory.

BASE COLOUR
-----------
The livery JPEG *is* the body's base colour on the painted slot (src/trucks.ts swaps it in at
runtime), so the base-colour tier lives there: `skins` writes a 2048 px JPEG for every roster row
and a 4096 px one for the hero trucks, alongside the existing 1024 px file which stays as the
instant fallback.

CACHE BUSTING
-------------
Every URL in `pbr.json` carries `?v=<sha1-10>` — the same convention the catalog uses for
`body.glb`.  public/sw.js only serves an `/assets/` URL cache-first when it carries that stamp.

    python tools/convert_truck_pbr.py scan                     # what maps the pack has
    python tools/convert_truck_pbr.py build --all              # every family that has maps
    python tools/convert_truck_pbr.py build --families chevy,maxd
    python tools/convert_truck_pbr.py skins --all              # 2K/4K liveries
"""
import argparse
import glob
import hashlib
import io
import json
import os
import sys
import time

from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)

import convert_trucks as ct                                    # noqa: E402  (data tables only)

OUT_ROOT = os.path.join(ROOT, "public", "assets", "tex", "pbr")
SKIN_OUT = ct.SKIN_OUT
CATALOG = os.path.join(ct.OUT_ROOT, "trucks.json")

# Sizes written per tier.  `desktop` is what a Windows/Mac/Linux browser asks for, `phone` what
# deviceClass 'iphone' | 'mobile' asks for (src/quality.ts detectDevice()).
TIER_SIZES = {
    "normal": {"desktop": 2048, "phone": 1024},
    "orm": {"desktop": 1024, "phone": 1024},
}
# Grave Digger's chevy body is the hero. Native source is 4096; desktop keeps it, the phone
# gets 2048. A second 4K RGBA map is 85 MiB, so this list stays the one truck the camera
# actually fills the screen with — not the whole roster. No 8K.
HERO_BODIES = {"chevy"}
HERO_TIER_SIZES = {
    "normal": {"desktop": 4096, "phone": 2048},
    "orm": {"desktop": 4096, "phone": 2048},
}


def tier_sizes(fam_id):
    return HERO_TIER_SIZES if fam_id in HERO_BODIES else TIER_SIZES


SKIN_TIERS = {"desktop": 4096, "phone": 2048}
# 4K liveries are 1.7 MB each: only the hero trucks ship one, everyone else tops out at 2K.
HERO_4K = {"gravedigger", "sonuvadigger", "megalodon", "eltoroloco", "zombie", "scoobydoo",
           "monstermutt", "gravediggerlegend", "maxd"}
JPEG_Q = 88

FLAT_TOL = 2.0        # an 8-bit channel whose whole image is within +-2 of its mean is a constant

# --- material tables ---------------------------------------------------------------
# Every pack keeps its own `main.materials.json` table (the chassis pack one per body dir, plus
# one under Shared/; Willman and CRC one per textures dir).  An entry's `Stages[0]` names the maps
# by BeamNG URL, `/vehicles/<Pack>/...`, which is a path under that pack's vehicle root.
_TABLE_CACHE = {}
_URL_CACHE = {}


def pack_root(fam):
    return ct.fam_root(fam)


def vehicle_root(fam):
    """The `<pack>/vehicles/<Pack>` directory a `/vehicles/<Pack>/...` URL hangs off.

    Every pack tree lives under `tools/bm/<pack>/vehicles/<Pack>/...` (chassis:
    `BMChassisPack/Main/Common/Bodies`, Willman/CRC: their own vehicle dir), so the root is the
    `<Pack>` directory directly under the first `vehicles` segment of the family's pack root.
    """
    parts = os.path.abspath(pack_root(fam)).replace("\\", "/").split("/")
    for i, seg in enumerate(parts):
        if seg.lower() == "vehicles" and i + 1 < len(parts):
            return "/".join(parts[:i + 2])
    return "/".join(parts)


def url_to_local(url, fam):
    """/vehicles/<Pack>/rest -> <pack vehicle root>/rest."""
    if not url:
        return None
    rest = url.replace("\\", "/")
    i = rest.find("/vehicles/")
    if i >= 0:
        rest = rest[i + len("/vehicles/"):]
        rest = rest.split("/", 1)[1] if "/" in rest else rest
    cand = os.path.normpath(os.path.join(vehicle_root(fam), rest))
    if os.path.isfile(cand):
        return cand
    # some packs spell the pack dir differently from the URL: try a couple of roots
    for root in (pack_root(fam), ct.BODIES):
        cand2 = os.path.normpath(os.path.join(root, rest))
        if os.path.isfile(cand2):
            return cand2
    return None


def material_tables(fam):
    """Merged material table for a family's pack (cached)."""
    key = fam.get("pack") or "chassis"
    if key in _TABLE_CACHE:
        return _TABLE_CACHE[key]
    table = {}
    roots = [pack_root(fam)]
    hits = []
    for root in roots:
        hits += sorted(glob.glob(os.path.join(root, "main.materials.json")))
        hits += sorted(glob.glob(os.path.join(root, "*", "main.materials.json")))
        hits += sorted(glob.glob(os.path.join(root, "**", "main.materials.json"), recursive=True))
    seen = set()
    for p in hits:
        if p in seen:
            continue
        seen.add(p)
        try:
            d = json.load(open(p, encoding="utf-8", errors="replace"))
        except Exception:
            continue
        if not isinstance(d, dict):
            continue
        for k, v in d.items():
            if isinstance(v, dict) and k not in table:
                table[k] = v
    _TABLE_CACHE[key] = table
    return table


def body_table(fam):
    """The family's own `main.materials.json` (chassis pack keeps one per body directory)."""
    p = os.path.join(pack_root(fam), fam["dir"], "main.materials.json")
    if os.path.isfile(p):
        try:
            d = json.load(open(p, encoding="utf-8", errors="replace"))
            if isinstance(d, dict):
                return d
        except Exception:
            pass
    return {}


def pick_entry(fam, matname):
    """Best material-table row for a GLB slot name: exact, case-insensitive, then prefix."""
    own = body_table(fam)
    pool = [(own, "body"), (material_tables(fam), "pack")]
    low = matname.lower()
    for tab, where in pool:
        for k, v in tab.items():
            if k == matname:
                return v, where
        for k, v in tab.items():
            if k.lower() == low:
                return v, where
    # prefix: Willman/CRC name the paint variants `Meents3_body_..._head.skin_...`
    best = None
    for tab, where in pool:
        for k, v in tab.items():
            kl = k.lower()
            if kl.startswith(low) or low.startswith(kl):
                score = min(len(kl), len(low))
                if best is None or score > best[0]:
                    best = (score, v, where)
    if best:
        return best[1], best[2]
    return None, None


MAP_KEYS = {"normal": "normalMap", "rough": "roughnessMap", "metal": "metallicMap",
            "ao": "ambientOcclusionMap"}


def gather_maps(fam, matname):
    """{kind: local dds path} + the pack's clearcoat factors for one material slot."""
    entry, where = pick_entry(fam, matname)
    out = {"normal": None, "rough": None, "metal": None, "ao": None,
           "clearcoat": None, "clearcoatRough": None, "where": where}
    if not entry:
        return out
    stages = entry.get("Stages") or []
    for st in stages:
        if not isinstance(st, dict):
            continue
        for kind, key in MAP_KEYS.items():
            if out[kind] is None and st.get(key):
                p = url_to_local(st[key], fam)
                if p:
                    out[kind] = p
        if out["clearcoat"] is None and st.get("clearCoatFactor") is not None:
            try:
                out["clearcoat"] = float(st["clearCoatFactor"])
            except Exception:
                pass
        for k in ("clearCoatRoughnessFactor", "clearcoatRoughnessFactor"):
            if out["clearcoatRough"] is None and st.get(k) is not None:
                out["clearcoatRough"] = float(st[k])
    return out


# --- image helpers -----------------------------------------------------------------
def reconstruct_normal(im):
    """BC5 stores only XY. Pillow returns that as RGB with B = 0, which is a normal pointing
    backwards (Z decoded as -1). Rebuild the unit Z. Leave Y unflipped — see the module doc."""
    im = im.convert("RGB")
    if im.getchannel("B").getextrema()[1] > 8:
        return im
    import numpy as np
    a = np.asarray(im).astype(np.float32)
    x = a[:, :, 0] * (2.0 / 255.0) - 1.0
    y = a[:, :, 1] * (2.0 / 255.0) - 1.0
    z = np.sqrt(np.clip(1.0 - x * x - y * y, 0.0, 1.0))
    out = a.copy()
    out[:, :, 2] = (z * 0.5 + 0.5) * 255.0
    return Image.fromarray(out.astype(np.uint8), "RGB")


def decode(path):
    """Decode a .dds to a PIL image (BC1/BC4/BC5/BC7 all handled by Pillow's BCn decoder)."""
    hit = _URL_CACHE.get(path)
    if hit is not None:
        return hit
    im = Image.open(path)
    im.load()
    _URL_CACHE[path] = im
    return im


def is_flat(im):
    """(flat?, mean) for an 8-bit image: every texel within FLAT_TOL of the mean."""
    g = im.convert("L") if im.mode in ("L", "1") else im.convert("L")
    lo, hi = g.getextrema()
    if hi - lo <= int(FLAT_TOL * 2):
        stat = g.resize((1, 1), Image.BOX).getpixel((0, 0))
        return True, stat
    return False, None


def resize(im, size, mode):
    im = im.convert(mode)
    if im.size != (size, size):
        im = im.resize((size, size), Image.LANCZOS)
    return im


def save_png(im, path):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    buf = io.BytesIO()
    im.save(buf, "PNG", optimize=True)
    data = buf.getvalue()
    with open(path, "wb") as fh:
        fh.write(data)
    return len(data)


def sha1_10(data):
    return hashlib.sha1(data).hexdigest()[:10]


def stamp(path, url_base):
    """`url_base?v=<sha1-10 of the bytes>` — public/sw.js cache-first key."""
    h = hashlib.sha1(open(path, "rb").read()).hexdigest()[:10]
    return "%s?v=%s" % (url_base, h)


# --- per-family build --------------------------------------------------------------
def body_slots(family):
    """Material slot names of the exported GLB (the truth about what the renderer will see)."""
    p = os.path.join(ct.BODY_OUT, family, "body.glb")
    if not os.path.isfile(p):
        return []
    d = open(p, "rb").read(20)
    import struct
    n = struct.unpack_from("<I", d, 12)[0]
    j = json.loads(open(p, "rb").read(20 + n)[20:])
    return [m.get("name") for m in j.get("materials", []) if m.get("name")]


def orm_from(ao, rough, metal):
    """Pack the three source maps into one RGB: R = AO, G = roughness, B = metalness.

    A channel whose source map is missing or flat becomes a constant in the packed image, and the
    constant is reported so the manifest can say what the body actually is (AO 255 = no baked
    occlusion, metalness 0 = nothing metallic on this slot).
    """
    consts = {"ao": 255, "rough": 200, "metal": 0}
    flats = {}
    imgs = {}
    for kind, img in (("ao", ao), ("rough", rough), ("metal", metal)):
        if img is None:
            continue
        flat, mean = is_flat(img)
        if flat:
            flats[kind] = mean
            consts[kind] = mean
        else:
            imgs[kind] = img.convert("L")
    if not imgs:
        return None, {k: flats.get(k) for k in ("ao", "rough", "metal")}
    size = next(iter(imgs.values())).size
    chans = []
    for kind in ("ao", "rough", "metal"):
        im = imgs.get(kind)
        if im is None:
            im = Image.new("L", size, consts[kind])
        elif im.size != size:
            im = im.resize(size, Image.LANCZOS)
        chans.append(im)
    return Image.merge("RGB", tuple(chans)), {k: flats.get(k) for k in ("ao", "rough", "metal")}


def set_key(fam, m):
    """Content key for one source map set — the SAME key for every family that points at the
    same DDS files, so the shared sets (Shared/BM_fiberglass_*, BM_Body_Base_*, Harper_chassis,
    Willman_fiberglass …) are written ONCE instead of once per body (44 x 2.6 MB of one normal
    map otherwise)."""
    bits = []
    for kind in ("normal", "rough", "metal", "ao"):
        p = m.get(kind)
        bits.append("%s:%d" % (os.path.basename(p), os.path.getsize(p)) if p else "-")
    return hashlib.sha1("|".join(bits).encode()).hexdigest()[:8]


def build_family(fam, force=False, verbose=True):
    fid = fam["id"]
    outdir = os.path.join(OUT_ROOT, fid)
    slots = body_slots(fid)
    if not slots:
        return {"family": fid, "error": "no exported body.glb"}
    plans = {}
    for slot in slots:
        m = gather_maps(fam, slot)
        if not any(m[k] for k in ("normal", "rough", "metal", "ao")):
            continue
        plans[slot] = m
    if not plans:
        return {"family": fid, "materials": {}, "note": "pack ships no PBR maps for this body"}

    # one file per unique SOURCE SET, not per material: lens/lights reuse the body's maps.
    # Sets are written to a CONTENT-ADDRESSED directory (`_sets/<key>/`) shared by every family
    # that points at the same DDS files; the manifest carries page-root-relative URLs.
    sets = {}
    mat_out = {}
    for slot, m in plans.items():
        key = set_key(fam, m)
        sets.setdefault(key, []).append(slot)

    files = {}
    for key, slots_for in sets.items():
        m = plans[slots_for[0]]
        name = key
        setdir = os.path.join(OUT_ROOT, "_sets", name)
        rec = {"slots": sorted(slots_for), "maps": {}, "flat": {}, "set": name}
        normal_path = m["normal"]
        if normal_path:
            try:
                nim = reconstruct_normal(decode(normal_path))
                flat, mean = is_flat(nim)
                if flat:
                    rec["flat"]["normal"] = mean
                else:
                    for tier, size in tier_sizes(fid)["normal"].items():
                        base = "n-%d.png" % size
                        path = os.path.join(setdir, base)
                        if force or not os.path.isfile(path):
                            save_png(resize(nim, size, "RGB"), path)
                        files[(name, base)] = path
                        rec["maps"].setdefault("normal", {})[tier] = (base, size)
            except Exception as exc:
                rec["error_normal"] = "%s: %s" % (os.path.basename(normal_path), exc)
        try:
            ao = decode(m["ao"]) if m["ao"] else None
            rough = decode(m["rough"]) if m["rough"] else None
            metal = decode(m["metal"]) if m["metal"] else None
        except Exception as exc:
            ao = rough = metal = None
            rec["error_orm"] = str(exc)
        orm, flats = orm_from(ao, rough, metal)
        rec["flat"].update({k: v for k, v in flats.items() if v is not None})
        if orm is not None:
            for tier, size in tier_sizes(fid)["orm"].items():
                base = "orm-%d.png" % size
                path = os.path.join(setdir, base)
                if force or not os.path.isfile(path):
                    save_png(resize(orm, size, "RGB"), path)
                files[(name, base)] = path
                rec["maps"].setdefault("orm", {})[tier] = (base, size)
        rec["source"] = {k: (os.path.basename(m[k]) if m[k] else None)
                         for k in ("normal", "rough", "metal", "ao")}
        rec["clearcoat"] = m.get("clearcoat")
        rec["clearcoatRoughness"] = m.get("clearcoatRough")
        rec["where"] = m.get("where")
        for slot in slots_for:
            mat_out[slot] = rec

    # prune stale files in this family's dir (the maps now live in _sets/)
    if os.path.isdir(outdir):
        for p in glob.glob(os.path.join(outdir, "*.*")):
            if os.path.basename(p) != "pbr.json":
                try:
                    os.remove(p)
                except OSError:
                    pass

    manifest = {"family": fid, "generated": time.strftime("%Y-%m-%d"), "materials": {}}
    total_bytes = 0
    for slot, rec in mat_out.items():
        maps = {}
        for kind, tiers in rec["maps"].items():
            maps[kind] = {}
            for tier, (base, size) in tiers.items():
                p = files.get((rec["set"], base))
                if not p or not os.path.isfile(p):
                    continue
                total_bytes += os.path.getsize(p)
                url = "assets/tex/pbr/_sets/%s/%s" % (rec["set"], base)
                maps[kind][tier] = {"url": stamp(p, url), "size": size}
        entry = {"maps": maps}
        if rec.get("flat"):
            entry["flat"] = rec["flat"]
        if rec.get("clearcoat"):
            entry["clearcoat"] = rec["clearcoat"]
        if rec.get("clearcoatRoughness") is not None:
            entry["clearcoatRoughness"] = rec["clearcoatRoughness"]
        if rec.get("source"):
            entry["source"] = rec["source"]
        manifest["materials"][slot] = entry

    os.makedirs(outdir, exist_ok=True)
    mpath = os.path.join(outdir, "pbr.json")
    with open(mpath, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, indent=1, sort_keys=True)
    if verbose:
        kinds = {}
        for slot, e in manifest["materials"].items():
            for k, v in e.get("maps", {}).items():
                kinds.setdefault(k, set()).update(v.keys())
        print("PBR %-14s %d slot(s)  %s  %d files / %.2f MB" % (
            fid, len(manifest["materials"]),
            " ".join("%s[%s]" % (k, ",".join(sorted(v))) for k, v in sorted(kinds.items())) or "-",
            len(files), total_bytes / 1e6))
    return {"family": fid, "materials": manifest["materials"], "bytes": total_bytes,
            "files": sorted(files)}


# --- livery (base colour) tiers ------------------------------------------------------
def skin_rows():
    try:
        rows = json.load(open(CATALOG, encoding="utf-8"))
    except Exception:
        return []
    return rows if isinstance(rows, list) else []


def build_skins(only=None, force=False, verbose=True):
    """2048 px (phone) + 4096 px (hero only) copies of the roster liveries.

    `<id>.jpg` (1024, written by convert_trucks.py) stays as the instant fallback; the tier files
    are `<id>-2k.jpg` / `<id>-4k.jpg`.  The source is the 4096 px `_b.color.dds` the pack ships.
    """
    fam_by_id = {f["id"]: f for f in ct.FAMILIES}
    out = []
    for row in skin_rows():
        tid = row.get("id")
        if not tid or (only and tid not in only):
            continue
        fam = fam_by_id.get(row.get("family") or "")
        src = row.get("skin")
        if not fam or not src:
            if verbose:
                print("SKIN %-20s skipped: no source atlas on the row" % tid)
            continue
        p = os.path.join(ct.fam_root(fam), fam["dir"], src)
        if not os.path.isfile(p):
            cand = glob.glob(os.path.join(ct.fam_root(fam), "**", src), recursive=True)
            p = cand[0] if cand else None
        if not p:
            if verbose:
                print("SKIN %-20s skipped: %s not on disk" % (tid, src))
            continue
        sizes = {"phone": SKIN_TIERS["phone"]}
        if tid in HERO_4K:
            sizes["desktop"] = SKIN_TIERS["desktop"]
        try:
            im = decode(p).convert("RGB")
        except Exception as exc:
            if verbose:
                print("SKIN %-20s decode failed: %s" % (tid, exc))
            continue
        rec = {"id": tid, "source": os.path.basename(p), "tiers": {}}
        for tier, size in sizes.items():
            suffix = "-4k" if size >= 4096 else "-2k"
            base = "%s%s.jpg" % (tid, suffix)
            path = os.path.join(SKIN_OUT, base)
            if force or not os.path.isfile(path):
                out_im = im if im.size == (size, size) else im.resize((size, size), Image.LANCZOS)
                buf = io.BytesIO()
                out_im.save(buf, "JPEG", quality=JPEG_Q, optimize=True, progressive=True)
                data = buf.getvalue()
                os.makedirs(SKIN_OUT, exist_ok=True)
                with open(path, "wb") as fh:
                    fh.write(data)
            rec["tiers"][tier] = {"url": stamp(path, base), "size": size,
                                  "bytes": os.path.getsize(path)}
        out.append(rec)
        if verbose:
            print("SKIN %-20s %s  %s" % (tid, os.path.basename(p),
                                         " ".join("%s=%dpx/%.2fMB" % (
                                             t, r["size"], r["bytes"] / 1e6)
                                             for t, r in rec["tiers"].items())))
    idx = os.path.join(SKIN_OUT, "skins-index.json")
    old = {}
    if os.path.isfile(idx):
        try:
            old = {r["id"]: r for r in json.load(open(idx, encoding="utf-8")).get("rows", [])}
        except Exception:
            old = {}
    for r in out:
        old[r["id"]] = r
    with open(idx, "w", encoding="utf-8") as fh:
        json.dump({"rows": [old[k] for k in sorted(old)]}, fh, indent=1, sort_keys=True)
    return out


# --- scan ----------------------------------------------------------------------------
def scan(only=None):
    rows = []
    for fam in ct.FAMILIES:
        if only and fam["id"] not in only:
            continue
        slots = body_slots(fam["id"])
        rec = {"family": fam["id"], "pack": fam.get("pack") or "chassis", "slots": len(slots),
               "materials": {}}
        for slot in slots:
            m = gather_maps(fam, slot)
            have = {k: os.path.basename(m[k]) for k in ("normal", "rough", "metal", "ao") if m[k]}
            if have:
                rec["materials"][slot] = have
                if m.get("clearcoat"):
                    rec["materials"][slot]["clearcoat"] = m["clearcoat"]
        rec["mapped"] = len(rec["materials"])
        rows.append(rec)
        print("%-16s %-8s slots %2d  mapped %2d  %s" % (
            rec["family"], rec["pack"], rec["slots"], rec["mapped"],
            ", ".join("%s:%s" % (s, "+".join(sorted(v))) for s, v in
                      list(rec["materials"].items())[:2])[:120]))
    ok = [r for r in rows if r["mapped"]]
    print("\n%d/%d families have pack PBR maps" % (len(ok), len(rows)))
    return rows


def build_wheels(force=False):
    """Beadlock normal + ORM, and the cut-Firestone albedo at 4K/2K.

    The cut Firestone `_N.normal.dds` is a real file and it is flat (stddev ~1.8 on X/Y,
    blue 0). There is no tread in the source to recover — the runtime keeps that normal and
    instead forces rubber roughness / zero metalness. The beadlock normal DOES have machined
    detail and the GLB copy of it was crushed; this rewrites it with Z reconstructed.
    """
    wheel_root = os.path.join(
        ROOT, "tools", "bm", "chassis", "vehicles", "BMChassisPack",
        "Main", "Common", "Wheels")
    out = os.path.join(OUT_ROOT, "wheels")
    os.makedirs(out, exist_ok=True)
    written = []
    tex = os.path.join(wheel_root, "Textures")
    npath = os.path.join(tex, "BM_AOPBeadlockedRim10L_N.normal.dds")
    if os.path.isfile(npath):
        nim = reconstruct_normal(decode(npath))
        path = os.path.join(out, "bead-n-2048.png")
        if force or not os.path.isfile(path):
            save_png(resize(nim, 2048, "RGB"), path)
        written.append(path)
        try:
            ao = decode(os.path.join(tex, "BM_AOPBeadlockedRim10L_A.data.dds"))
            rough = decode(os.path.join(tex, "BM_AOPBeadlockedRim10L_R.data.dds"))
            metal = decode(os.path.join(tex, "BM_AOPBeadlockedRim10L_M.data.dds"))
        except Exception as exc:
            ao = rough = metal = None
            print("WHEELS bead ORM skipped:", exc)
        orm, _flats = orm_from(ao, rough, metal)
        if orm is not None:
            path = os.path.join(out, "bead-orm-2048.png")
            if force or not os.path.isfile(path):
                save_png(resize(orm, 2048, "RGB"), path)
            written.append(path)
    color = os.path.join(wheel_root, "TireTextures", "Firestone",
                         "BM_CutFirestoneTire_B.color.dds")
    if os.path.isfile(color):
        cim = decode(color)
        for size in (4096, 2048):
            path = os.path.join(out, "tire-b-%d.jpg" % size)
            if force or not os.path.isfile(path):
                im = resize(cim, size, "RGB")
                buf = io.BytesIO()
                im.save(buf, "JPEG", quality=JPEG_Q, optimize=True)
                data = buf.getvalue()
                with open(path, "wb") as fh:
                    fh.write(data)
            written.append(path)
    man = {
        "note": "beadlock normal+ORM at the 2048 source size; tyre albedo 4K/2K. "
                "The cut Firestone normal has no tread (stddev ~1.8) — not re-exported.",
        "files": {},
    }
    for p in written:
        rel = "assets/tex/pbr/wheels/" + os.path.basename(p)
        man["files"][os.path.basename(p)] = {
            "url": stamp(p, rel), "bytes": os.path.getsize(p),
        }
    with open(os.path.join(out, "wheels.json"), "w", encoding="utf-8") as fh:
        json.dump(man, fh, indent=1, sort_keys=True)
    print("WHEELS %d file(s), %.2f MB" % (
        len(written), sum(os.path.getsize(p) for p in written) / 1e6))
    return man


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("cmd", choices=["scan", "build", "skins"])
    ap.add_argument("--families", default="")
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--json", default="")
    args = ap.parse_args()
    only = set(x for x in args.families.split(",") if x) or None
    if args.cmd == "scan":
        rows = scan(only)
        if args.json:
            json.dump(rows, open(args.json, "w", encoding="utf-8"), indent=1)
    elif args.cmd == "build":
        fams = [f for f in ct.FAMILIES if (args.all or not only or f["id"] in only)]
        if not args.all and not only:
            raise SystemExit("build needs --all or --families a,b")
        tot = 0
        for fam in fams:
            r = build_family(fam, force=args.force)
            tot += r.get("bytes") or 0
        print("total new PBR bytes %.2f MB" % (tot / 1e6))
        if args.all or (only and "chevy" in only):
            build_wheels(force=args.force)
    elif args.cmd == "skins":
        build_skins(only=only, force=args.force)


if __name__ == "__main__":
    main()
