#!/usr/bin/env python3
"""Stamp each imported prop placement with the level's own `hidden` flag.

    python tools/polish_imported_props.py                # every imported track
    python tools/polish_imported_props.py --track glendale-wf-custom-skills
    python tools/polish_imported_props.py --check        # report, write nothing

WHY. A BeamNG level keeps the TSStatics it built the track out of, and it hides the ones it no
longer draws: `hidden: true` in items.level.json. Glendale WF Custom Skills is the loud case —
160 TSStatics, 17 of them live (11 ATLTrenchBoxColorB, 4 MJPipe, 1 MetalRamp26 and the stadium
shell) and 143 RampPack ramp pieces marked hidden. The level's ramps are its SCULPTED DIRT (the
470 DecalRoad splines paint the yellow/blue decks and the white curbing on it); the hidden ramp
pieces are the forms it replaced, stretched 8-12x on one axis and left poking up to 4 m out of
the dirt, plus seven `ramp_rampbase_medium` standing 12.6 m above the east bank as 52 m slabs.
Measured on the meshes themselves against terrain.json: 151 of the 159 placements showed surface
above the dirt, 9 140 m2 of untextured taupe panel across the whole course — which is what the
player sees as "weird walls and stuff on the ramps" (screenshots under
%LOCALAPPDATA%/hermes/cache/scratch/mj/skills/).

`isRenderEnabled` is false on EVERY TSStatic in these files, so it cannot gate anything; `hidden`
is the only per-placement visibility the level gives us, and it is exactly the set to drop.

WHAT IT WRITES. `"levelHidden": true` on a placement whose source TSStatic is hidden. Nothing
else in props.json is touched, and a placement the level does NOT hide is never given the flag,
so a track with no hidden props (Allegiant 2026, World Finals 25 — verified: all four of WF25's
placements are `hidden: None` in the source, and Allegiant's three likewise) comes out of this
script byte-identical. `src/trackPolish.ts` `polishPropPlacement({ levelHidden })` then hides the
placement before any other rule: no draw, no collider, no shadow (arena.ts `props.levelHidden`).

The importer does the same thing at import time (tools/import_track.py, `levelHidden` on the
props.json entry), so a fresh `import_track.py --force` and this script agree; this exists for
tracks already on disk and as a re-runnable, idempotent repair.
"""
import argparse
import json
import os
import sys
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TRACKS = os.path.join(ROOT, "public", "assets", "tracks")
DOWNLOADS = os.path.join(os.path.expanduser("~"), "Downloads")


def shape_stem(shape):
    s = os.path.basename(str(shape).replace("\\", "/")).lower()
    return s[:-4] if s.endswith(".dae") else s


def source_statics(zip_path, level):
    """Every TSStatic in the level's MissionGroup tree: (stem, beam position, hidden)."""
    out = []
    prefix = "levels/%s/main/" % level
    with zipfile.ZipFile(zip_path) as zf:
        for name in zf.namelist():
            if not name.endswith("items.level.json") or not name.startswith(prefix):
                continue
            raw = zf.read(name).decode("utf-8", "replace")
            for line in raw.splitlines():
                line = line.strip()
                if not line or '"TSStatic"' not in line:
                    continue
                try:
                    o = json.loads(line)
                except ValueError:
                    continue
                if o.get("class") != "TSStatic":
                    continue
                pos = o.get("position") or []
                if len(pos) < 3:
                    continue
                out.append({
                    "stem": shape_stem(o.get("shapeName") or ""),
                    "shape": str(o.get("shapeName") or ""),
                    "pos": [float(pos[0]), float(pos[1]), float(pos[2])],
                    "hidden": bool(o.get("hidden", False)),
                    "group": name[len(prefix):].rsplit("/", 1)[0],
                })
    return out


def find_zip(track_dir, props, meta):
    names = []
    for cand in (meta.get("sourceZip"), (props.get("source") or {}).get("zip")):
        if cand and cand not in names:
            names.append(cand)
    for name in names:
        for base in (DOWNLOADS, os.path.join(ROOT, "tools", "bm"),
                     os.path.dirname(os.path.abspath(track_dir))):
            p = os.path.join(base, name)
            if os.path.exists(p):
                return p
    return None


def stamp(track_dir, zip_path=None, dry=False, quiet=False):
    props_path = os.path.join(track_dir, "props.json")
    if not os.path.exists(props_path):
        return None
    props = json.load(open(props_path, "r", encoding="utf-8"))
    meta = {}
    mp = os.path.join(track_dir, "meta.json")
    if os.path.exists(mp):
        meta = json.load(open(mp, "r", encoding="utf-8"))
    level = meta.get("sourceLevel") or (props.get("source") or {}).get("level") or meta.get("id")
    zip_path = zip_path or find_zip(track_dir, props, meta)
    if not zip_path or not os.path.exists(zip_path):
        print("  %s: source zip not found (%s) — skipped"
              % (meta.get("id", os.path.basename(track_dir)), meta.get("sourceZip")))
        return None
    floor = float(props.get("floorElevation") or meta.get("floorElevation") or 0.0)
    statics = source_statics(zip_path, level)
    # the importer writes three.js positions rounded to 4 decimals, so match the nearest source
    # TSStatic of the same model instead of an exact key (a rounding boundary would miss)
    by_stem = {}
    for s in statics:
        bx, by, bz = s["pos"]
        by_stem.setdefault(s["stem"], []).append(([bx, bz - floor, -by], s["hidden"]))

    changed, hidden_models, unmatched = 0, {}, 0
    for e in props.get("props", []):
        pos = e.get("pos") or []
        if len(pos) < 3:
            continue
        want = [float(pos[0]), float(pos[1]), float(pos[2])]
        src = None
        best = 0.02                                     # metres: the level's own positions
        for stem in (str(e.get("model", "")).lower(), shape_stem(e.get("shape", ""))):
            for tpos, hid in by_stem.get(stem, ()):
                d = max(abs(tpos[0] - want[0]), abs(tpos[1] - want[1]), abs(tpos[2] - want[2]))
                if d < best:
                    best, src = d, hid
        if src is None:
            unmatched += 1
            continue
        stem = str(e.get("model", "")).lower()
        if src:
            if e.get("levelHidden") is not True:
                e["levelHidden"] = True
                changed += 1
            hidden_models[stem] = hidden_models.get(stem, 0) + 1
        elif "levelHidden" in e:
            del e["levelHidden"]
            changed += 1
    total = len(props.get("props", []))
    n_hidden = sum(hidden_models.values())
    tid = meta.get("id", os.path.basename(track_dir))
    if changed and not dry:
        with open(props_path, "w", encoding="utf-8") as fh:
            json.dump(props, fh, indent=1)
            fh.write("\n")
    if not quiet:
        print("  %s: %d placement(s) of %d; %d marked levelHidden (the level's own hidden:true)%s"
              % (tid, total, total, n_hidden, "" if changed or dry else " (already stamped)"))
        for m, n in sorted(hidden_models.items(), key=lambda kv: -kv[1]):
            print("      %-24s %3d" % (m, n))
        if unmatched:
            print("      %d placement(s) had no matching TSStatic in the source (left alone)"
                  % unmatched)
    return {"id": tid, "total": total, "levelHidden": n_hidden, "changed": changed,
            "models": hidden_models, "unmatched": unmatched}


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--track", help="a track id under public/assets/tracks (default: all)")
    ap.add_argument("--zip", help="override the source level zip")
    ap.add_argument("--check", action="store_true", help="report only, write nothing")
    ap.add_argument("--quiet", action="store_true")
    a = ap.parse_args()
    ids = sorted(d for d in os.listdir(TRACKS)
                 if os.path.isdir(os.path.join(TRACKS, d)))
    if a.track:
        ids = [i for i in ids if i == a.track]
        if not ids:
            print("no such track: %s" % a.track)
            return 2
    res = []
    for tid in ids:
        r = stamp(os.path.join(TRACKS, tid), a.zip, a.check, a.quiet)
        if r:
            res.append(r)
    if not a.quiet:
        tot = sum(r["levelHidden"] for r in res)
        print("  -> %d placement(s) marked levelHidden across %d track(s)%s"
              % (tot, len(res), " (check only, nothing written)" if a.check else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())
