#!/usr/bin/env python3
"""fix_prop_origins.py — move every converted prop back onto the pivot its level placed it by.

    python tools/fix_prop_origins.py            # apply to every track that needs it
    python tools/fix_prop_origins.py --dry-run  # report only
    python tools/fix_prop_origins.py --track glendale-wf-freestyle

WHY. `tools/import_track.py`'s Blender step used to re-centre every converted prop on its own
bounding box (and sit its base on y = 0) before exporting the GLB, while props.json's `pos` is the
level's authored TSStatic origin — the pivot the .dae is authored around. For a prop whose mesh is
not symmetric about its pivot the two disagree, and the prop is drawn (and collided) somewhere the
level never put it. The ATL container boxes, which carry the levels' `Trench_Box_Ramp_A/B` backflip
ramps, are the worst case in the set: the ramp hangs off one side, so their bbox centre is 0.83 m
from their pivot — measured on `atltrenchboxcolorb` / `atltrenchboxcolora` on all five tracks that
use them (glendale-wf-freestyle/-racing/-custom-skills, atlanta-25-freestyle, atlanta-2025-racing).

WHAT THIS DOES. For every placement that has a `url` (a converted GLB) and a `shape` (the .dae it
came from), it measures the shift the exporter baked into that GLB — `prop_origins.model_origin_shift`
compares the GLB's own bounds with the .dae's world bounds — and writes the compensating
translation into `pos`:  pos -= R * S * shift  (see `prop_origins.fixed_pos`). The mesh then lands
exactly where the level put it, and `originFix` records the shift that was removed.

Idempotent: the shifts that were applied for a model are recorded in the props.json header under
`propsOrigin.models`, and a model that is already there is skipped. A model whose GLB already sits
on its pivot measures 0 and is left alone (nothing is written for it). models that come from the
shared prop pack (no `url`/no .dae — Allegiant's MiniFlip / Pipe / TrenchBox and the WMT
TrackPropPack pieces) have no .dae to measure and are never touched.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import prop_origins as PO          # noqa: E402

REPO = os.path.dirname(HERE)
TRACKS = os.path.join(REPO, "public", "assets", "tracks")
ZIP_DIRS = [os.path.join(os.path.expanduser("~"), "Downloads"), os.path.join(os.path.expanduser("~"), "Documents"),
            os.path.expanduser("~"), REPO]


def r4(v: float) -> float:
    return round(float(v), 4)


def find_zip(name: str) -> str | None:
    if not name:
        return None
    for d in ZIP_DIRS:
        p = os.path.join(d, name)
        if os.path.exists(p):
            return p
    stem = os.path.splitext(name)[0].lower()
    for d in ZIP_DIRS:
        if not os.path.isdir(d):
            continue
        for f in os.listdir(d):
            if f.lower() == name.lower():
                return os.path.join(d, f)
            # `Downloads` holds hand-renamed copies ("WMT Fargo 2026 Freestyle.zip" vs the level's
            # own ...F.zip); fall back to the longest common prefix of the stem.
            fl = os.path.splitext(f)[0].lower()
            if f.lower().endswith(".zip") and stem[:10] and fl[:10] == stem[:10]:
                return os.path.join(d, f)
    return None


def fix_track(folder: str, dry: bool) -> dict:
    """Returns {'track', 'models': {...}, 'moved': n, 'maxMove': m, 'skipped': reason}."""
    props_path = os.path.join(folder, "props.json")
    meta_path = os.path.join(folder, "meta.json")
    out = {"track": os.path.basename(folder), "models": {}, "moved": 0, "maxMove": 0.0, "skipped": ""}
    if not (os.path.exists(props_path) and os.path.exists(meta_path)):
        out["skipped"] = "no props.json/meta.json"
        return out
    meta = json.load(open(meta_path, encoding="utf-8"))
    zp = find_zip(meta.get("sourceZip") or "")
    if not zp:
        out["skipped"] = "source zip not found (%s)" % meta.get("sourceZip")
        return out
    doc = json.load(open(props_path, encoding="utf-8"))
    props = doc.get("props") or []
    if not props:
        out["skipped"] = "no props"
        return out
    done = dict((doc.get("propsOrigin") or {}).get("models") or {})

    # one .dae per model, measured once
    shapes = {}
    for p in props:
        if p.get("url") and p.get("shape") and p["model"] not in shapes:
            shapes[p["model"]] = p
    shifts = {}
    with zipfile.ZipFile(zp) as zf:
        for model, p in shapes.items():
            if model in done:
                continue                     # already compensated in this file
            member = PO.dae_member_for(zf, p["shape"])
            if not member:
                continue
            glb = os.path.join(folder, "props", os.path.basename(p["url"]))
            if not os.path.exists(glb):
                continue
            try:
                db = PO.dae_visual_bounds(zf.read(member))
            except Exception:
                db = None
            if db is None:
                continue
            sh = PO.model_origin_shift(glb, db)
            if sh and max(abs(v) for v in sh) > 1e-4:
                shifts[model] = sh
    if not shifts:
        out["skipped"] = "nothing to fix"
        return out

    applied = {}
    for p in props:
        sh = shifts.get(p.get("model"))
        if not sh or p.get("originFix"):
            continue
        new_pos = PO.fixed_pos(p["pos"], p.get("rot3"), float(p.get("scale") or 1.0),
                               p.get("scaleVec"), sh)
        move = max(abs(new_pos[i] - p["pos"][i]) for i in range(3))
        out["moved"] += 1
        out["maxMove"] = max(out["maxMove"], move)
        if not dry:
            p["pos"] = [r4(v) for v in new_pos]
            p["originFix"] = [r4(v) for v in sh]
        applied[p["model"]] = [r4(v) for v in sh]
    out["models"] = {m: [round(v, 3) for v in s] for m, s in sorted(shifts.items())}
    if dry or not out["moved"]:
        return out

    hdr = doc.setdefault("propsOrigin", {})
    hdr["note"] = (
        "`pos` is the level's own TSStatic origin (the pivot the .dae was authored around). The "
        "converted GLB used to be re-centred on its bounding box, which moved the mesh away from "
        "that pivot by the model's bbox-centre offset; `originFix` is the shift that was taken "
        "back out of `pos` (pos -= R*S*shift) so the prop is drawn and collided where the level "
        "put it. Measured per model from the GLB's bounds vs the .dae's own bounds — "
        "tools/prop_origins.py + tools/fix_prop_origins.py (idempotent; import_track.py writes "
        "the same numbers on a fresh import)")
    mods = hdr.setdefault("models", {})
    mods.update(applied)
    with open(props_path, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, indent=1)
        fh.write("\n")
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--track", action="append", default=None, help="track id (repeatable)")
    a = ap.parse_args(argv)
    folders = []
    for name in sorted(os.listdir(TRACKS)):
        f = os.path.join(TRACKS, name)
        if not os.path.isdir(f):
            continue
        if a.track and name not in a.track:
            continue
        folders.append(f)
    tot_moved, worst = 0, 0.0
    for f in folders:
        res = fix_track(f, a.dry_run)
        if res["skipped"] and res["skipped"] != "nothing to fix":
            print("%-30s skipped: %s" % (res["track"], res["skipped"]))
            continue
        if not res["models"]:
            continue
        print("%-30s %2d model(s) %2d placement(s) moved, max %.2f m  %s"
              % (res["track"], len(res["models"]), res["moved"], res["maxMove"],
                 ", ".join("%s %+.2f/%+.2f/%+.2f" % (m, v[0], v[1], v[2])
                           for m, v in sorted(res["models"].items(),
                                              key=lambda kv: -max(abs(x) for x in kv[1]))[:4])))
        tot_moved += res["moved"]
        worst = max(worst, res["maxMove"])
    print("\n%s: %d placement(s) moved, largest %.2f m" %
          ("DRY RUN" if a.dry_run else "applied", tot_moved, worst))
    return 0


if __name__ == "__main__":
    sys.exit(main())
