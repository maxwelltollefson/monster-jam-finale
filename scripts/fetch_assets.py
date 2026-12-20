#!/usr/bin/env python3
"""Fetch CC0 Poly Haven assets (textures, HDRIs, models) into public/assets/.

Everything here is CC0 (polyhaven.com) - no login, no attribution needed, CORS-open.
Run:  python scripts/fetch_assets.py
Writes public/assets/manifest.json describing what landed on disk.
"""
import json, os, sys, urllib.request, time

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "public", "assets")
API = "https://api.polyhaven.com/files/"

TEXTURES = ["brown_mud", "muddy_tracks", "metal_plate", "rubber_tiles", "concrete_floor_01"]
MODELS = ["flood_lights", "old_tyre", "portable_searchlight", "megaphone", "concrete_road_barrier_02", "covered_car"]
HDRIS = ["stadium_01"]
TEX_RES = "2k"
MODEL_RES = "1k"
HDRI_RES = "1k"


def http(url, tries=3):
    last = None
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "hermes-asset-fetch/1.0"})
            return urllib.request.urlopen(req, timeout=120).read()
        except Exception as e:  # noqa
            last = e
            time.sleep(1.5 * (i + 1))
    raise last


def fetch_files(asset):
    return json.loads(http(API + asset))


def save(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if os.path.exists(path) and os.path.getsize(path) == len(data):
        return False
    with open(path, "wb") as f:
        f.write(data)
    return True


def dl(url, path, log):
    if os.path.exists(path) and os.path.getsize(path) > 1024:
        return False
    data = http(url)
    nw = save(path, data)
    if nw:
        log.append(f"  + {os.path.relpath(path, ROOT)}  {len(data)/1024:.0f} KB")
    return nw


def main():
    manifest = {"textures": {}, "models": {}, "hdris": []}
    log = []

    for name in TEXTURES:
        try:
            f = fetch_files(name)
            out = {}
            maps = {"Diffuse": "diff", "nor_gl": "nor_gl", "arm": "arm"}
            for src, suffix in maps.items():
                if src not in f:
                    continue
                node = f[src].get(TEX_RES, {}).get("jpg")
                if not node:
                    continue
                p = os.path.join(ROOT, "tex", name, f"{name}_{suffix}_{TEX_RES}.jpg")
                dl(node["url"], p, log)
                out[suffix] = f"assets/tex/{name}/{name}_{suffix}_{TEX_RES}.jpg"
            manifest["textures"][name] = out
            print("tex", name, list(out))
        except Exception as e:
            print("FAILED texture", name, e)

    for name in MODELS:
        try:
            f = fetch_files(name)
            g = f["gltf"][MODEL_RES]["gltf"]
            base = os.path.join(ROOT, "models", name)
            gp = os.path.join(base, f"{name}_{MODEL_RES}.gltf")
            dl(g["url"], gp, log)
            for rel, node in (g.get("include") or {}).items():
                dl(node["url"], os.path.join(base, rel), log)
            manifest["models"][name] = f"assets/models/{name}/{name}_{MODEL_RES}.gltf"
            print("model", name, g.get("size", 0) // 1024, "KB +", len(g.get("include") or {}), "files")
        except Exception as e:
            print("FAILED model", name, e)

    for name in HDRIS:
        try:
            f = fetch_files(name)
            node = f["hdri"][HDRI_RES]["hdr"]
            p = os.path.join(ROOT, "hdri", f"{name}_{HDRI_RES}.hdr")
            dl(node["url"], p, log)
            manifest["hdris"].append(f"assets/hdri/{name}_{HDRI_RES}.hdr")
            print("hdri", name, node.get("size", 0) // 1024, "KB")
        except Exception as e:
            print("FAILED hdri", name, e)

    with open(os.path.join(ROOT, "manifest.json"), "w") as fh:
        json.dump(manifest, fh, indent=1)
    print("\n".join(log[-60:]))
    print("manifest written:", os.path.join(ROOT, "manifest.json"))


if __name__ == "__main__":
    main()
