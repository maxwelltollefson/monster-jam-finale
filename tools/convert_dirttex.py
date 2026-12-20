#!/usr/bin/env python3
"""convert_dirttex.py - real Monster Jam dirt + concrete terrain maps -> public/assets/tex/track/.

Reads the Allegiant 2026 level straight out of `Allegiant2026Fall.zip` (in memory, nothing is staged or
extracted) and writes small web-ready maps that the track / apron materials can point at:

  dirt_color.jpg        1024   Dirt/BaseDirt_B.color.jpg                 JPEG q80     albedo, packed brown dirt
  dirt_normal.jpg       1024   Dirt/BaseDirt_N.normal.png                JPEG q85 4:4:4  tangent-space normal, Z rebuilt
  dirt_rough.jpg        1024   Dirt/BaseDirt_R.data.png                 JPEG q90     greyscale roughness
  apron_color.jpg       1024   Concrete/ConcreteBase_D.color.jpg        JPEG q80     albedo, weathered concrete
  apron_normal.jpg      1024   Concrete/ConcreteBase_N.normal.png       JPEG q85 4:4:4  tangent-space normal, Z rebuilt
  apron_ao.jpg          1024   Concrete/ConcreteBase_AO.data.png       JPEG q90     greyscale AO (extra)
  dirt_color_red.jpg    1024   DirtColors/BaseDirt_MonsterJam_B_ColorA.jpg  JPEG q80  red-clay MJ variant (extra)

Usage:
  python tools/convert_dirttex.py                     # write the set into public/assets/tex/track/
  python tools/convert_dirttex.py --dirt-color red    # use the Monster Jam red-clay variant as dirt_color.jpg
  python tools/convert_dirttex.py --dirt-color brown  # use the Monster Jam warm-brown variant instead
  python tools/convert_dirttex.py --json              # machine-readable report on stdout
  MJ_ZIP=<path> python tools/convert_dirttex.py       # override the source archive

Source notes (BeamNG level data):
  * `*_N.normal.png` are 2-channel maps: X,Y in R,G and B is dead (mean ~11 for dirt, 0 for concrete).
    Writing them to JPEG as-is would leave every normal with Z~0, so Z is rebuilt from the normalised XY
    and the vector is renormalised. Nothing else is done to them - no colour correction, no sharpening,
    and the alpha-free source orientation is kept as authored (see the height-map correlation check below).
  * `*_R.data.png` / `*_AO.data.png` / `*_H.data.png` are single-channel data maps (some ship as
    palettised PNGs / RGBA with a flat alpha); they are flattened to L, never tone-mapped.
  * The green-channel convention is verified here instead of assumed: the stored XY is correlated against
    the gradient of the matching `*_H.data.png` height map. OpenGL / +Y-up (what three.js expects)
    shows up as corr(nx, dH/du) > 0 and corr(ny, dH/dv) < 0; the dirt map is the reference and the
    concrete map has to agree with it or the run fails loudly.
"""
import argparse
import io
import json
import os
import sys
import zipfile

import numpy as np
from PIL import Image, ImageStat

Image.MAX_IMAGE_PIXELS = None  # the sources are 2048^2, well inside anything dangerous

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
OUT_DIR = os.path.join(REPO, "public", "assets", "tex", "track")
ZIP_PATH = os.environ.get("MJ_ZIP", "C:/Users/Leon/Downloads/Allegiant2026Fall.zip")

# terrains/ is identical in both level twins; Freestyle is the level we ship, Racing is the fallback.
LEVEL_PREFIXES = (
    "levels/Allegiant2026Freestyle/art/terrains/",
    "levels/Allegiant2026Racing/art/terrains/",
)

# dirt_color.jpg candidates. The level ships three Monster Jam recolours of the same dirt set:
#   base  BaseDirt_B.color.jpg              mean RGB (93, 80, 63)  neutral packed brown - default
#   brown MonsterJam_B_Brown.jpg            mean RGB (106, 91, 74) warmest/most saturated brown
#   red   MonsterJam_B_ColorA.jpg           mean RGB (119, 22, 10) red-clay recolour, R dominates 5:1
# ColorA is not black but it is a saturated red clay, not the brown track dirt, so `base` is the default
# and ColorA ships alongside as dirt_color_red.jpg.
DIRT_COLOR_SOURCES = {
    "base": "Dirt/BaseDirt_B.color.jpg",
    "brown": "DirtColors/BaseDirt_MonsterJam_B_Brown.jpg",
    "red": "DirtColors/BaseDirt_MonsterJam_B_ColorA.jpg",
}

# kind: color (RGB JPEG) | normal (2-channel -> Z rebuilt, 4:4:4) | gray (L JPEG data map)
def build_plan(dirt_color):
    plan = [
        dict(key="dirt_color",   out="dirt_color.jpg",  src=DIRT_COLOR_SOURCES[dirt_color],
             kind="color",  quality=80, subsampling=2),
        dict(key="dirt_normal",  out="dirt_normal.jpg", src="Dirt/BaseDirt_N.normal.png",
             kind="normal", quality=85, subsampling=0, height="Dirt/BaseDirt_H.data.png"),
        dict(key="dirt_rough",   out="dirt_rough.jpg",  src="Dirt/BaseDirt_R.data.png",
             kind="gray",   quality=90),
        dict(key="apron_color",  out="apron_color.jpg", src="Concrete/ConcreteBase_D.color.jpg",
             kind="color",  quality=80, subsampling=2),
        dict(key="apron_normal", out="apron_normal.jpg", src="Concrete/ConcreteBase_N.normal.png",
             kind="normal", quality=85, subsampling=0, height="Concrete/ConcreteBase_H.data.png"),
        dict(key="apron_ao",     out="apron_ao.jpg",    src="Concrete/ConcreteBase_AO.data.png",
             kind="gray",   quality=90, extra=True),
    ]
    if dirt_color != "red":
        plan.append(dict(key="dirt_color_red", out="dirt_color_red.jpg",
                         src=DIRT_COLOR_SOURCES["red"], kind="color", quality=80, subsampling=2,
                         extra=True))
    return plan


# --------------------------------------------------------------------------- source access


def resolve_level(z, names):
    """Pick the level whose terrains/ actually carries the dirt set."""
    for prefix in LEVEL_PREFIXES:
        if prefix + "Dirt/BaseDirt_B.color.jpg" in names and prefix + "Dirt/BaseDirt_N.normal.png" in names:
            return prefix
    raise SystemExit("convert_dirttex: no level with the dirt terrain set in %s" % ZIP_PATH)


def open_member(z, member):
    try:
        data = z.read(member)
    except KeyError:
        raise SystemExit("convert_dirttex: zip member missing: %s" % member)
    return Image.open(io.BytesIO(data)), len(data)


# --------------------------------------------------------------------------- probing / verification


def probe(im):
    """Per-channel statistics, used to prove nothing shipped black or blown out."""
    rgb = im.convert("RGB")
    st = ImageStat.Stat(rgb)
    return {
        "mode": im.mode,
        "size": list(im.size),
        "mean": [round(v, 1) for v in st.mean],
        "stddev": [round(v, 1) for v in st.stddev],
        "min": [int(v[0]) for v in st.extrema],
        "max": [int(v[1]) for v in st.extrema],
    }


def flatline(pr):
    """'ok' | 'BLACK' | 'WHITE' | 'FLAT' from channel stats.

    A bright map is only a failure when it is bright *and* featureless - an AO map that sits around
    244 with a stddev of 19 is a real AO map, a map that is 255 everywhere is not.
    """
    mean = sum(pr["mean"]) / 3.0
    spread = max(pr["mean"]) - min(pr["mean"])
    sd = max(pr["stddev"])
    if max(pr["max"]) < 24 or mean < 12:
        return "BLACK"
    if mean > 235 and sd < 4:
        return "WHITE"
    if sd < 1.0 and spread < 2.0:
        return "FLAT"
    return "ok"


def normal_stats(path):
    """Read a written normal map back and measure it like a shader would."""
    a = np.asarray(Image.open(path).convert("RGB")).astype(np.float32) / 255.0
    mean = a.reshape(-1, 3).mean(0) * 255.0
    std = a.reshape(-1, 3).std(0) * 255.0
    v = a * 2.0 - 1.0
    length = np.sqrt((v * v).sum(-1))
    return {
        "mean": [round(float(x), 1) for x in mean],
        "stddev": [round(float(x), 1) for x in std],
        "mean_len": round(float(length.mean()), 3),
        "min_blue": round(float(a[..., 2].min()), 3),
        "frac_negative_z": round(float((a[..., 2] < 0.5).mean()), 4),
    }


def _corr(a, b):
    a = a - a.mean()
    b = b - b.mean()
    den = float(np.sqrt((a * a).sum() * (b * b).sum()))
    return float((a * b).sum() / den) if den > 1e-9 else 0.0


def height_corr(normal_path, height_member_bytes):
    """corr(nx, dH/du), corr(ny, dH/dv) between a normal map and its matching height map.

    A standard height field read as OpenGL / +Y-up (what three.js expects) gives a *negative* X
    correlation and a *positive* Y correlation. Reading these numbers:
      * a height map that stores inverse polarity flips BOTH signs,
      * a DirectX (-Y) normal map flips ONLY the green axis,
      * so two maps share a tangent basis when their X axes agree. X agreeing with Y disagreeing
        means one of them needs its green channel flipped; that is what the cross-check below tests.
    """
    n = Image.open(normal_path).convert("RGB")
    nx_img, ny_img, _ = n.split()
    h = Image.open(io.BytesIO(height_member_bytes)).convert("L")
    h = h.resize((n.size[0], n.size[1]), Image.LANCZOS)
    nx = (np.asarray(nx_img).astype(np.float32) / 127.5) - 1.0
    ny = (np.asarray(ny_img).astype(np.float32) / 127.5) - 1.0
    hh = np.asarray(h).astype(np.float32) / 255.0
    return round(_corr(nx, np.gradient(hh, axis=1)), 3), round(_corr(ny, np.gradient(hh, axis=0)), 3)


# --------------------------------------------------------------------------- conversion


def _save_jpeg(im, dst, quality, subsampling=None):
    kw = dict(quality=quality, optimize=True)
    if subsampling is not None:
        kw["subsampling"] = subsampling
    try:
        im.save(dst, "JPEG", **kw)
    except OSError:
        # Pillow's optimiser can blow its buffer on big maps; identical pixels, larger file.
        im.save(dst, "JPEG", **{k: v for k, v in kw.items() if k != "optimize"})


def write_map(im, dst, spec, max_px):
    """Downscale one source map and write it. Returns (size_px, extra_notes)."""
    notes = {}
    if spec["kind"] == "gray":
        g = im.convert("L")
        g.thumbnail((max_px, max_px), Image.LANCZOS)
        _save_jpeg(g, dst, spec["quality"])
        return g.size, notes

    rgb = im.convert("RGB")
    rgb.thumbnail((max_px, max_px), Image.LANCZOS)
    a = np.asarray(rgb).astype(np.float32) / 255.0

    if spec["kind"] == "normal":
        # The shipped maps carry X,Y in R,G and a dead B. Rebuild Z, then renormalise the vector so
        # steep pixels (|XY| > 1) fold back onto the unit hemisphere instead of clipping to a wall.
        x = a[..., 0] * 2.0 - 1.0
        y = a[..., 1] * 2.0 - 1.0
        notes["frac_clipped_xy"] = round(float((x * x + y * y > 1.0).mean()), 4)
        z = np.sqrt(np.clip(1.0 - x * x - y * y, 0.0, 1.0))
        ln = np.sqrt(x * x + y * y + z * z)
        ln[ln < 1e-6] = 1.0
        out = np.stack([x / ln * 0.5 + 0.5, y / ln * 0.5 + 0.5, z / ln * 0.5 + 0.5], axis=-1)
        _save_jpeg(Image.fromarray((out * 255.0).round().astype(np.uint8)), dst,
                   spec["quality"], spec.get("subsampling", 0))
        return rgb.size, notes

    _save_jpeg(rgb, dst, spec["quality"], spec.get("subsampling", 2))
    return rgb.size, notes


# --------------------------------------------------------------------------- report


def _scratch():
    for c in (os.environ.get("HERMES_SCRATCH"),
              os.path.join(os.environ.get("LOCALAPPDATA", ""), "hermes", "cache", "scratch"),
              os.environ.get("TMPDIR"),
              os.path.join(os.path.expanduser("~"), ".cache")):
        if c and os.path.isdir(c):
            return os.path.join(c, "dirttex")
    return os.path.join(os.path.expanduser("~"), ".cache", "dirttex")


def main():
    ap = argparse.ArgumentParser(description="Extract + downscale the Monster Jam dirt/concrete terrain maps.")
    ap.add_argument("--zip", dest="zip_path", default=ZIP_PATH, help="Allegiant2026Fall.zip (default: %(default)s)")
    ap.add_argument("--px", type=int, default=1024, help="max edge in pixels (default: 1024)")
    ap.add_argument("--dirt-color", choices=sorted(DIRT_COLOR_SOURCES), default="base",
                    help="which Monster Jam recolour becomes dirt_color.jpg (default: base)")
    ap.add_argument("--json", action="store_true", help="print the report as JSON instead of a table")
    args = ap.parse_args()

    if not os.path.exists(args.zip_path):
        raise SystemExit("convert_dirttex: zip not found: %s (set MJ_ZIP)" % args.zip_path)
    os.makedirs(OUT_DIR, exist_ok=True)
    plan = build_plan(args.dirt_color)
    failures = []
    records = []

    with zipfile.ZipFile(args.zip_path) as z:
        names = set(z.namelist())
        level = resolve_level(z, names)
        height_bytes = {}

        def height_bytes_for(rel):
            if rel not in height_bytes:
                member = level + rel
                try:
                    height_bytes[rel] = z.read(member)
                except KeyError:
                    height_bytes[rel] = None
            return height_bytes[rel]

        for spec in plan:
            member = level + spec["src"]
            im, src_bytes = open_member(z, member)
            src_probe = probe(im)
            dst = os.path.join(OUT_DIR, spec["out"])
            size, notes = write_map(im, dst, spec, args.px)
            rec = {
                "file": "assets/tex/track/" + spec["out"],
                "path": dst,
                "name": spec["out"],
                "key": spec["key"],
                "role": {"color": "albedo (sRGB)", "normal": "tangent-space normal (OpenGL/+Y-up, Z rebuilt)",
                         "gray": "linear data (roughness/AO)"}[spec["kind"]],
                "kind": spec["kind"],
                "extra": bool(spec.get("extra")),
                "source_member": member,
                "source_bytes": src_bytes,
                "source": src_probe,
                "source_verdict": flatline(src_probe),
                "px": [size[0], size[1]],
                "bytes": os.path.getsize(dst),
                "encoder": "JPEG q%d%s" % (spec["quality"],
                                           "" if spec["kind"] == "gray"
                                           else (" 4:4:4" if spec.get("subsampling") == 0 else " 4:2:0")),
                "notes": notes,
            }
            # read the written file back: this is what the browser gets, not what we meant to write
            out_probe = probe(Image.open(dst))
            rec["output"] = out_probe
            rec["output_verdict"] = flatline(out_probe)
            if rec["output_verdict"] != "ok":
                failures.append("%s: output looks %s (mean %s)" % (spec["out"], rec["output_verdict"], out_probe["mean"]))
            if rec["source_verdict"] != "ok":
                failures.append("%s: source %s looks %s (mean %s)" % (
                    spec["out"], os.path.basename(spec["src"]), rec["source_verdict"], src_probe["mean"]))
            if spec["kind"] == "normal":
                rec["normal"] = normal_stats(dst)
                hb = height_bytes_for(spec["height"]) if spec.get("height") else None
                if hb:
                    cx, cy = height_corr(dst, hb)
                    rec["height_corr"] = {"x": cx, "y": cy, "height_member": level + spec["height"]}
            records.append(rec)

    # ---- cross-checks -----------------------------------------------------------------------------
    normals = [r for r in records if r["kind"] == "normal"]
    for r in normals:
        n = r["normal"]
        mr, mg, mb = n["mean"]
        if not (104.0 <= mr <= 152.0 and 104.0 <= mg <= 152.0):
            failures.append("%s: R/G means %.1f/%.1f are not near 128/128" % (r["name"], mr, mg))
        if mb < 190.0:
            failures.append("%s: blue mean %.1f - Z channel looks missing" % (r["name"], mb))
        if max(n["stddev"][0], n["stddev"][1]) < 3.0:
            failures.append("%s: R/G stddev %.1f - normal map looks flat" % (r["name"], max(n["stddev"][:2])))
        if not (0.9 <= n["mean_len"] <= 1.1):
            failures.append("%s: mean vector length %.3f is not unit length" % (r["name"], n["mean_len"]))

    ref = next((r for r in normals if r["key"] == "dirt_normal"), None)

    def _axes(hc):
        """Read one normal/height pair.

        A real normal map cannot have its X axis flipped by convention (only the green channel is
        engine-dependent), so corr_x > 0 says the *height map* stores inverse polarity. Dividing that
        out leaves corr_y, and only then does a mismatch mean a DirectX (-Y) green channel.
        Returns (height_inverted, green_flipped).
        """
        sx = hc["x"] > 0   # inverted against the standard OpenGL reading on X
        sy = hc["y"] < 0   # inverted against the standard OpenGL reading on Y
        return sx, (sy != sx)

    convention = {}
    for r in normals:
        hc = r.get("height_corr")
        if not hc:
            continue
        h_inv, g_flip = _axes(hc)
        convention[r["name"]] = {"corr_x": hc["x"], "corr_y": hc["y"],
                                 "height_map_inverted": h_inv, "green_flipped": g_flip}
        if abs(hc["x"]) < 0.15 or abs(hc["y"]) < 0.15:
            failures.append("%s: weak correlation with its height map (x%+.2f y%+.2f) - map may be junk"
                            % (r["name"], hc["x"], hc["y"]))

    if ref and ref.get("height_corr"):
        _, ref_flip = _axes(ref["height_corr"])
        for r in normals:
            hc = r.get("height_corr")
            if not hc or r is ref:
                continue
            _, g_flip = _axes(hc)
            if g_flip != ref_flip:
                failures.append("%s: green channel reads %s while the dirt map reads %s - one of the two "
                                "is DirectX (-Y) and needs a green-channel flip"
                                % (r["name"], "flipped" if g_flip else "standard",
                                   "flipped" if ref_flip else "standard"))
        names = [n for n in convention]
        convention["_reading"] = (
            "height maps: " + ", ".join("%s %s" % (n, "inverse polarity" if convention[n]["height_map_inverted"]
                                                   else "normal polarity") for n in names)
            + "; green channel: " + ("DirectX (-Y), needs a flip" if ref_flip
                                     else "OpenGL (+Y-up) on every map, ships as authored, no flip"))

    report = {
        "zip": args.zip_path,
        "level": level,
        "out_dir": OUT_DIR,
        "dirt_color_choice": args.dirt_color,
        "max_px": args.px,
        "files": records,
        "normal_convention": convention,
        "failures": failures,
    }
    try:
        os.makedirs(_scratch(), exist_ok=True)
        with open(os.path.join(_scratch(), "dirttex_report.json"), "w") as fh:
            json.dump(report, fh, indent=1)
    except OSError:
        pass

    if args.json:
        print(json.dumps(report, indent=1))
    else:
        print("source level: %s" % level)
        print("out dir     : %s\n" % OUT_DIR)
        print("%-20s %-11s %-9s %8s  %-22s %-16s %s" % (
            "file", "px", "bytes", "kB", "source mean R/G/B", "src spread", "verdict"))
        print("-" * 104)
        for r in records:
            s = r["source"]
            print("%-20s %-11s %-9d %8.1f  %-22s %-16s %s%s" % (
                r["name"], "%dx%d" % tuple(r["px"]), r["bytes"], r["bytes"] / 1024.0,
                "%6.1f/%6.1f/%6.1f" % tuple(s["mean"]),
                "sd %.1f/%.1f/%.1f" % tuple(s["stddev"]),
                r["source_verdict"],
                "   [extra]" if r["extra"] else ""))
        print("\nnormal maps (measured on the written JPEG, 128/128/255 = flat):")
        for r in normals:
            n = r["normal"]
            line = "  %-18s mean R/G/B %6.1f/%6.1f/%6.1f   sd %5.1f/%5.1f  |n| %.3f  min B %.2f" % (
                r["name"], n["mean"][0], n["mean"][1], n["mean"][2],
                n["stddev"][0], n["stddev"][1], n["mean_len"], n["min_blue"])
            hc = r.get("height_corr")
            if hc:
                line += "   height corr x%+.2f y%+.2f" % (hc["x"], hc["y"])
            if r["notes"].get("frac_clipped_xy"):
                line += "   clipped|XY|>1: %.2f%%" % (100.0 * r["notes"]["frac_clipped_xy"])
            print(line)
        if convention:
            print("\nnormal convention (vs a standard OpenGL/+Y-up height field: corr x<0, y>0):")
            for name, c in convention.items():
                if name == "_reading":
                    continue
                print("  %-18s corr x%+.2f y%+.2f -> height map %s polarity, green channel %s"
                      % (name, c["corr_x"], c["corr_y"],
                         "INVERSE" if c["height_map_inverted"] else "normal",
                         "DirectX (-Y) - FLIPPED" if c["green_flipped"] else "OpenGL (+Y-up)"))
            print("  reading: %s" % convention.get("_reading", ""))
        print("\ndirt colour candidates in the archive (mean R/G/B):")
        print("  base   BaseDirt_B.color.jpg                   93/80/63   neutral packed brown  <- dirt_color.jpg")
        print("  brown  BaseDirt_MonsterJam_B_Brown.jpg       106/91/74   warmest Monster Jam brown")
        print("  red    BaseDirt_MonsterJam_B_ColorA.jpg      119/22/10   red clay recolour (shipped as dirt_color_red.jpg)")
        print("  black  BaseDirt_MonsterJam_B_Black.jpg        30/29/25   near-black, unusable as track dirt")
        print("\n%s" % ("FAILED:\n  " + "\n  ".join(failures) if failures else "all checks passed"))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
