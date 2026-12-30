"""Convert Beam-Monsters monster-truck bodies + livery skins into game-ready assets.

Two assets out of one source tree
---------------------------------
The pack paints ~210 liveries onto a few dozen body meshes (41 models ship; the roster uses 12),
so baking a livery into a body GLB means shipping the same 2 MB mesh 150 times.  The pipeline
splits them instead:

  public/assets/models/trucks/bodies/<family>/body.glb   one shared mesh per body family
                                                         (5.18 m, bottom y = 0, opaque,
                                                         <= 60 k tris, <= ~3 MB, two-sided
                                                         shell backface-culled)
  public/assets/tex/skins/<truck id>.jpg                 1024 px JPEG livery per truck
  public/assets/models/trucks/trucks.json                the catalog: N trucks over 12 bodies

At runtime src/trucks.ts mounts the shared body and swaps the livery onto the family's skin
material slots (`BM_Body_*`); bolts, lexan, fibreglass and the lens/lights keep the maps
baked into the GLB.  A family whose livery paints more than one material (Scooby-Doo! paints
the body and its tail, Zombie the body and its extras) exports one JPEG per material and the
catalog row carries a `skinsByMaterial` map.

Source: tools/bm/chassis/vehicles/BMChassisPack/Main/Common/Bodies/<Body>/
          <Body>.dae                      (Collada, Z-up, metres)   -- 5 of the 7 bodies
          <Body>.cached.dts               (BeamNG v31 shape, msgpack+zstd) -- the two
                                                                        panel vans that
                                                                        ship no .dae
        plus the pack's .dds PBR maps, its skin.materials*.json (authoritative preset ->
        colour map table) and its .jbeam skin blocks (authoritative display names).

Usage
-----
  # 1. decode every livery to a 1024 px JPEG + a pixel fingerprint (one Blender run, ~1 min)
  blender -b -P tools/convert_trucks.py -- skins
  # 2. publish the roster: copy the chosen liveries, dedupe, stamp, write trucks.json
  python tools/convert_trucks.py --catalog
  # 3. re-export a shared body (rarely needed: the seven bodies are already built)
  python tools/dts_to_glb.py --mesh <Bodies>/<family>.cached.dts <cache>/<family>.npz
  blender -b -P tools/convert_trucks.py -- willys

What the body pass does:
  * imports the .dae (or builds the meshes from the decoded .dts)
  * throws away the imported materials and rebuilds one opaque Principled BSDF per
    material slot, textured from the pack's *.materials.json or, failing that, by name
  * the family's default livery .dds replaces the base colour of the main body material.
    The pack ships no unpainted body map - its `BM_Body_*_b.color.dds` files are the lens
    and lights atlases - so the default livery IS the neutral base the runtime overwrites
  * downscales every image to <= 1024 px, exports as JPEG
  * scales the body so its longest horizontal axis is 5.18 m (17 ft), centres it in X/Z
    and drops the ROCKER (its sill, which the pack authors PACK_ROCKER_Z above the ground)
    to y = 0 - that is where the runtime pins the body datum (TRUCK.bodyBottom, and both
    src/trucks.ts normaliseBody and src/garage.ts normalizeInto re-base the body on its
    lowest vertex).  A source whose lowest geometry is not the sill names it: `dropParts`
    leaves whole parts out (the Spider-Man body's wheel-hub discs), `trimBelow` deletes
    loose islands under a source height (the JCB's step ladder, which the pack hangs off
    its chassis).  Both existed and both lifted the shell off the chassis - 1.327 m for
    Spider-Man, 0.304 m for the JCB
  * decimates to <= 60000 tris and writes bodies/<family>/body.glb
"""
import base64
import glob
import hashlib
import json
import os
import re
import shutil
import struct
import sys
import tempfile

try:
    import bpy
    from mathutils import Matrix, Vector
    HAVE_BPY = True
except ImportError:                                    # catalog mode runs outside Blender
    HAVE_BPY = False

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
BODIES = os.path.join(HERE, "bm", "chassis", "vehicles", "BMChassisPack",
                      "Main", "Common", "Bodies")
OUT_ROOT = os.path.join(ROOT, "public", "assets", "models", "trucks")
BODY_OUT = os.path.join(OUT_ROOT, "bodies")
SKIN_OUT = os.path.join(ROOT, "public", "assets", "tex", "skins")
# Staging for the livery JPEGs + their fingerprints: one Blender pass writes them here and the
# catalog pass picks the roster out of it, so changing which liveries ship never needs another
# DDS decode (and the 4096 px DDS never lands in the repo).
STAGE = os.environ.get("MJ_SKIN_STAGE") or os.path.join(tempfile.gettempdir(), "mj_skins")
MANIFEST = os.path.join(STAGE, "liveries.json")

# Decoded .cached.dts geometry (tools/dts_to_glb.py --mesh) is cached per family id here.
DTS_CACHE = os.environ.get("MJ_DTS_CACHE") or os.path.join(tempfile.gettempdir(), "mj_dts_cache")

TARGET_LEN = 5.18          # metres, longest horizontal axis
TEX_SIZE = 1024            # max image edge after downscale
MAX_TRIS = 60000
MAX_BYTES = 6 * 1000 * 1000
JPEG_QUALITY = 88

# The height of the body's rocker (sill) above the ground in the pack's own vehicle frame.
# Every body in BMChassisPack is authored Z-up with z = 0 on the ground, so the rocker lands
# at the same height in every source model: 1.807 m in the Spider-Man DTS, 1.826 m in the
# 1951 Ford Panel Van DAE, 1.784 m in the 2017 Shark DAE.  That is why the runtime pins the
# body datum at TRUCK.bodyBottom = 1.80 m (src/heroModel.ts): dropping the body's rocker on
# y = 0 puts it back on the chassis.
# Nothing below does arithmetic with it: the export drops the body's own LOWEST VERTEX, which
# is the rocker for every family whose source has nothing hanging under the sill.  The two that
# did are fixed at the source instead - see dropParts / trimBelow in FAMILIES.
PACK_ROCKER_Z = 1.80

# ---------------------------------------------------------------------------
# Chassis packs (Willman, CRC).  These are the builders' own vehicle packs - body, skins, chassis
# and engine in one tree - and their layout is NOT the chassis pack's per-body directory:
#
#   vehicles/<Pack>/DAE/Bodies/<Body>.dae          (Willman; CRC spells it Dae/Bodies)
#   vehicles/<Pack>/Textures/Skins/skin_<key>.png  the paint, named after the pack's globalSkin
#   vehicles/<Pack>/Jbeam/Bodies/<Pack>_skins.jbeam the authoritative paint table
#
# So a family opts in with "pack" and then resolves every path through fam_path() instead of
# BODIES.  Its livery is found from the pack's own skin table (pack_skin_table) rather than a
# per-body material preset, which these packs do not ship.
# ---------------------------------------------------------------------------
PACK_ROOT = {
    "chassis": BODIES,
    "willman": os.path.join(HERE, "bm", "willman", "vehicles", "Willman"),
    "crc": os.path.join(HERE, "bm", "crc", "vehicles", "CRC"),
}


def fam_root(fam):
    """The source tree a family's relative paths hang off."""
    return PACK_ROOT.get(fam.get("pack") or "chassis") or BODIES


def fam_path(fam, rel):
    """Resolve a family-relative source path (BODIES for the chassis pack's per-body dirs, the
    pack's own vehicle dir for a chassis pack)."""
    return os.path.join(fam_root(fam), rel)


def source_path(rel):
    """Resolve a livery colour map: absolute for a chassis pack, else relative to BODIES."""
    return rel if os.path.isabs(rel) else os.path.join(BODIES, rel)


_PACK_SKINS = {}


def pack_skin_table(pack):
    """The chassis pack's own paint table -> [{obj, name, slot, key, texture, exists}].

    <Pack>_skins.jbeam is a flat list of objects
        "<obj>": { "information": {"name": "Hotwheels 2001"},
                   "slotType": "skin_2002FordF250_body", "globalSkin": "HotWheels2001" },
    where `slotType` is the body slot a paint belongs to and `globalSkin` is the key its texture
    is named after (Textures/Skins/skin_<key>.png).  A skin whose PNG is not on disk is kept with
    exists=False so the caller can skip it explicitly instead of silently.
    """
    if pack in _PACK_SKINS:
        return _PACK_SKINS[pack]
    root = PACK_ROOT[pack]
    out = []
    by_key = {}
    # EVERY jbeam in Jbeam/Bodies, not just the pack's own <Pack>_skins.jbeam: the builders
    # register most of their liveries inside the PER-BODY jbeams instead (<Owner>_body_<Body>.
    # jbeam - Meents3_body_2000FuturisticSpikedSUV.jbeam carries Max-D's six paints, HARPER_body_
    # 1999fordf350.jbeam Outlaw's ten, Meents1_body_2003customturtle.jbeam TMNT's four).  Reading
    # only *skins*.jbeam left Max-D, Outlaw, Sniper, Bear Foot, TMNT and Equalizer undiscoverable
    # even though the art is on disk.  Same block shape, so the same regex; one row per globalSkin
    # key, preferring a row whose PNG actually exists.
    for path in sorted(glob.glob(os.path.join(root, "Jbeam", "Bodies", "*.jbeam"))):
        txt = open(path, encoding="utf-8", errors="replace").read()
        for m in re.finditer(r'"(\w+)":\{\s*"information":\{(.*?)\},\s*"slotType":"([^"]+)"'
                             r'(.*?)\n\}', txt, re.S):
            obj, info, slot, rest = m.groups()
            nm = re.search(r'"name":"([^"]*)"', info)
            gs = re.search(r'"globalSkin":"([^"]*)"', rest)
            if not gs:
                continue
            tex = os.path.join(root, "Textures", "Skins", "skin_%s.png" % gs.group(1))
            row = {"obj": obj, "name": nm.group(1) if nm else obj, "slot": slot,
                   "key": gs.group(1), "texture": tex, "exists": os.path.isfile(tex),
                   "file": os.path.basename(path)}
            prev = by_key.get(row["key"])
            if prev is None:
                by_key[row["key"]] = row
                out.append(row)
            elif row["exists"] and not prev["exists"]:
                out[out.index(prev)] = row
                by_key[row["key"]] = row
    _PACK_SKINS[pack] = out
    return out

# ---------------------------------------------------------------------------
# Body families.  `id` is the family key used in URLs and in the catalog; `dts` is the
# compiled Torque shape used when the pack ships no .dae (decoded by tools/dts_to_glb.py
# into DTS_CACHE/<id>.npz).  `skinMats` are the material slots a livery paints - everything
# else on the body (bolts, lexan, fibreglass, lens/lights) keeps the map baked into the GLB.
#
#   1948WillysPanelVan  ->  Son-uva Digger 2020/2020WR/2022/2024/2025Anaheim/2026
#   1950ChevyPanelVan   ->  Grave Digger 18..45 (the modern fleet), 111 liveries
#   1951FordPanelVan    ->  Grave Digger The Legend 2011..2017 + Debut, Grandma 2017/2025
#   2008CustomZombie    ->  Zombie (body + extras)
#   2013CustomScooby    ->  Scooby-Doo! (body + tail)
#   2017CustomShark     ->  Megalodon, 20 driver liveries
#   2018CustomDragon    ->  Dragon / Dragon Ice / Dragon Fire
#   2008FordF150        ->  no livery at all in the pack, so it is NOT in the game any more:
#                           a bare shell in the garage read as a broken truck
# ---------------------------------------------------------------------------
FAMILIES = [
    {
        "id": "willys",
        "dir": "1948WillysPanelVan",
        "dts": "BM_Body_1948WillysPanelVan.cached.dts",
        "mainMat": "BM_Body_1948WillysPanelVan",
        "skinMats": ["BM_Body_1948WillysPanelVan"],
        "label": "Son-uva Digger",
        "skin": "1948WillysPanelVan/BM_Skin_SonUvaDigger2024_b.color.dds",
        "note": ("Son-uva Digger's real body: the 1948 Willys Panel Van. Ships in the pack "
                 "only as a compiled Torque shape (BM_Body_1948WillysPanelVan.cached.dts), "
                 "decoded by tools/dts_to_glb.py. Baked base livery = SonUvaDigger2024 "
                 "(1948WillysPanelVan/main.materials.json); the runtime overwrites it with "
                 "the selected truck's skin JPEG."),
    },
    {
        "id": "chevy",
        "dir": "1950ChevyPanelVan",
        "dts": "BM_Body_1950ChevyPanelVan.cached.dts",
        "mainMat": "BM_Body_1950ChevyPanelVan",
        "skinMats": ["BM_Body_1950ChevyPanelVan"],
        "label": "Grave Digger",
        "skin": "1950ChevyPanelVan/BM_Skin_GraveDigger36_DAnderson2021_b.color.dds",
        "note": ("The modern Grave Digger fleet body: the 1950 Chevy Panel Van, a compiled "
                 "Torque shape (BM_Body_1950ChevyPanelVan.cached.dts) decoded by "
                 "tools/dts_to_glb.py. 111 liveries ship for it. Baked base livery = Grave "
                 "Digger 36, Dennis Anderson 2021."),
    },
    {
        "id": "ford",
        "dir": "1951FordPanelVan",
        "dae": "BM_Body_1951FordPanelVan.dae",
        "mainMat": "BM_Body_1951FordPanelVan",
        "skinMats": ["BM_Body_1951FordPanelVan"],
        "label": "Grave Digger the Legend",
        "skin": "1951FordPanelVan/BM_skin_GraveDiggerTheLegend2011_b.color.dds",
        "note": ("The 1951 Ford Panel Van (the only panel van the pack ships as a .dae): "
                 "Grave Digger the Legend 2011-2017 and the Grave Digger Grandma trucks. "
                 "Baked base livery = Grave Digger the Legend 2011."),
    },
    {
        "id": "shark",
        "dir": "2017CustomShark",
        "dae": "BM_Body_2017CustomShark.dae",
        "mainMat": "BM_Body_2017CustomShark",
        "skinMats": ["BM_Body_2017CustomShark"],
        "label": "Megalodon",
        "skin": "2017CustomShark/BM_Skin_2017CustomShark_Megalodon.color.dds",
        "note": ("FELD's custom shark body (2017CustomShark). Megalodon is a multi-driver "
                 "truck - the pack ships 20 driver liveries for it. Baked base livery = "
                 "Megalodon."),
    },
    {
        "id": "dragon",
        "dir": "2018CustomDragon",
        "dae": "BM_Body_2018CustomDragon.dae",
        "mainMat": "BM_Body_2018CustomDragon",
        "skinMats": ["BM_Body_2018CustomDragon"],
        "label": "Dragon",
        "skin": "2018CustomDragon/BM_Skin_Dragon.color.dds",
        "note": ("FELD's custom dragon body (2018CustomDragon): Dragon, Dragon Ice and "
                 "Dragon Fire liveries. Baked base livery = Dragon."),
    },
    {
        "id": "zombie",
        "dir": "2008CustomZombie",
        "dae": "2008CustomZombie.dae",
        "mainMat": "BM_Body_2008CustomZombie",
        # the livery paints two slots: the body and its zombie "extras"
        "skinMats": ["BM_Body_2008CustomZombie", "BM_Body_2008CustomZombie_Extras"],
        "label": "Zombie",
        "skin": "2008CustomZombie/BM_Skin_Zombie_b.color.dds",
        "note": ("Zombie (2008CustomZombie). The livery paints two atlases - the body and "
                 "its extras - so the catalog row carries a skinsByMaterial pair. Baked "
                 "base livery = Zombie."),
    },
    {
        "id": "scooby",
        "dir": "2013CustomScooby",
        "dae": "2013CustomScooby.dae",
        "mainMat": "BM_Body_2013CustomScooby",
        # the livery paints two slots: the dog body and its tail
        "skinMats": ["BM_Body_2013CustomScooby", "BM_Body_2013CustomScooby_Tail"],
        "label": "Scooby-Doo!",
        "skin": "2013CustomScooby/BM_Skin_ScoobyDoo_b.color.dds",
        "note": ("FELD's custom Scooby-Doo! body (2013CustomScooby). The livery paints two "
                 "atlases - the dog body and its tail - so the catalog row carries a "
                 "skinsByMaterial pair. Baked base livery = ScoobyDoo."),
    },

    # ---- the rest of the pack's body models: one truck each, added because the SHAPE is new --
    # The pack ships 41 body models in Main/Common/Bodies; the seven above are the ones the
    # original roster used.  These five are the remaining bodies whose silhouette is a different
    # KIND of vehicle (a school bus, a semi tractor, a backhoe, a longhorn bull, a flying
    # saucer) rather than another repaint of a van - see the body inventory in the roster notes.
    {
        "id": "schoolbus",
        "dir": "2025CustomSchoolBus",
        "dts": "BM_2025CustomSchoolBus.cached.dts",
        "mainMat": "BM_Body_2025CustomSchoolBus",
        "skinMats": ["BM_Body_2025CustomSchoolBus"],
        "label": "Classroom Crusher",
        "skin": "2025CustomSchoolBus/BM_Body_2025CustomSchoolBus_b.color.dds",
        "note": ("The 2025 Custom School Bus body - a full school-bus shell with window frames, "
                 "a stop-sign mount and roof wing, nothing like a pickup. Ships only as a "
                 "compiled Torque shape, decoded by tools/dts_to_glb.py. The pack registers one "
                 "livery for it (Classroom Crusher), whose atlas is the body's own colour map."),
    },
    {
        "id": "peterbilt",
        "dir": "2022CustomPeterbilt",
        "dts": "BM_Body_2022CustomPeterbilt.cached.dts",
        "mainMat": "BM_Body_2022CustomPeterbilt",
        "skinMats": ["BM_Body_2022CustomPeterbilt"],
        "label": "Lucas Oil Stabilizer",
        "skin": "2022CustomPeterbilt/BM_Skin_LucasStabilizer2026_b.color.dds",
        "note": ("The 2022 Custom Peterbilt - a long-nose semi tractor with sleeper, twin stacks, "
                 "air cleaners and a 5th wheel. Compiled Torque shape. Baked base livery = "
                 "Lucas Oil Stabilizer 2026; the pack ships one more paint (2022 Debut)."),
    },
    {
        "id": "backhoe",
        "dir": "2024CustomBackhoe",
        "dae": "2024CustomBackhoe.dae",
        "mainMat": "BM_Body_2024CustomBackhoe",
        "skinMats": ["BM_Body_2024CustomBackhoe"],
        "label": "JCB Digatron",
        "skin": "2024CustomBackhoe/BM_Skin_JCBDigatron_2025_b.color.dds",
        # The bodyside ships the truck's tread-plate step ladder - two 0.30 x 0.54 m pads and
        # their rail, at |x| 0.88..1.18 - hanging at source z 1.276..1.336, 0.30 m UNDER the cab
        # sill (1.576) with no geometry at all in the gap: the pack hangs it off the chassis,
        # which the game builds itself.  The export anchors on the lowest vertex and both
        # src/trucks.ts normaliseBody and src/garage.ts normalizeInto re-base on the bounding
        # box, so the ladder was the anchor and the whole shell rode 0.300 m x the 1.014 export
        # scale = 0.304 m above the datum (sill 0.710 m above it against 0.410 for every other
        # truck).  Trim it and the sill becomes the anchor, exactly like the other 24 families.
        "trimBelow": 1.55,
        "note": ("The 2024 Custom Backhoe - JCB Digatron's construction-machine body (loader "
                 "arms and bucket over a cab). Ships as a .dae. The livery also paints a second "
                 "slot (BM_Body_2024CustomBackhoe_Glass) which is not swapped at runtime, so the "
                 "glass keeps the JCBDigatron_Glass_2024 map baked into the GLB."),
    },
    {
        "id": "bull",
        "dir": "2008CustomBull",
        "dts": "BM_Body_2008CustomBull.cached.dts",
        "mainMat": "BM_Body_2008CustomBull",
        "skinMats": ["BM_Body_2008CustomBull"],
        "label": "El Toro Loco",
        "skin": "2008CustomBull/BM_Skin_2008CustomBull_ElToroLoco2023.color.dds",
        "note": ("The 2008 Custom Bull - El Toro Loco's longhorn body: a bull's head and horns "
                 "stand in for the hood and roof. Compiled Torque shape, 49 liveries in the pack "
                 "(plus the Bulldozer paints). Baked base livery = El Toro Loco 2023."),
    },
    {
        "id": "ufo",
        "dir": "2016CustomUFO",
        "dts": "BM_Body_2016CustomUFO.cached.dts",
        "mainMat": "BM_Body_2016CustomUFO",
        "skinMats": ["BM_Body_2016CustomUFO"],
        "label": "Alien Invasion",
        "skin": "2016CustomUFO/BM_Skin_2016CustomUFO_AlienInvasion.color.dds",
        "note": ("The 2016 Custom UFO - Alien Invasion's flying-saucer body (glass dome over a "
                 "disc, LED strips around the rim). Compiled Torque shape, one livery atlas."),
    },

    # ---- popularity pass: the famous trucks the roster had never shipped ------------------
    # One truck per body model, chosen for FAME (not for catalogue size): the roster is capped
    # at 25 DISTINCT trucks and every entry below is a truck a Monster Jam fan names without
    # prompting.  These replaced the year/colour variants the roster used to carry (Grave
    # Digger 20/29/36/41/42, Son-uva Digger 2020WR/2024/2026, Megalodon Fire/Neon/Sanford,
    # Dragon Fire/Ice, the Legend 2017, Grandma) - one entry per truck, one body each.
    {
        "id": "mutt",
        "dir": "2016CustomMutt",
        "dts": "BM_Body_2016CustomMutt.cached.dts",
        "mainMat": "BM_Body_2016CustomMutt",
        "skinMats": ["BM_Body_2016CustomMutt"],
        "label": "Monster Mutt",
        "skin": "2016CustomMutt/BM_skin_MonsterMutt2016_b.color.dds",
        "note": ("The 2016 Custom Mutt - Monster Mutt's dog body: snout, ears, tongue and tail are "
                 "the body itself. Compiled Torque shape; the pack ships the 2016 and 2025 "
                 "paints, both naming no driver (Monster Mutt is a multi-driver truck)."),
    },
    {
        "id": "jurassic",
        "dir": "2021CustomTriceratops",
        "dae": "BM_Body_2021CustomTriceratops.dae",
        "mainMat": "BM_Body_2021CustomTriceratops",
        "skinMats": ["BM_Body_2021CustomTriceratops"],
        "label": "Jurassic Attack",
        "skin": "2021CustomTriceratops/BM_skin_JurassicAttack2025DWidner_b.color.dds",
        "note": ("The 2021 Custom Triceratops - Jurassic Attack's dinosaur body (horns, frill and "
                 "beak stand in for the hood and grille). Ships as a .dae; the pack carries 13 "
                 "driver paints for it."),
    },
    {
        "id": "kraken",
        "dir": "2019CustomKraken",
        "dts": "2019CustomKraken.cached.dts",
        # The kraken IS the truck: an octopus body wrapped over an Escalade shell.  The livery
        # paints BOTH atlases (the creature and the Escalade underneath), so the catalog row
        # carries a skinsByMaterial pair - same arrangement as Zombie and Scooby-Doo.
        "mainMat": "BM_body_2019CustomKraken",
        "skinMats": ["BM_body_2019CustomKraken", "BM_Body_2008CadillacEscalade"],
        # baked into the GLB under the .dts's own spelling (the compiled shape calls the two
        # slots BM_Body_2019CustomKraken and BM_body_2008CadillacEscalade - the pack's skin
        # table spells both the other way round; the runtime match is case-insensitive)
        "skins": {
            "BM_Body_2019CustomKraken": "2019CustomKraken/BM_skin_Kraken2019_b.color.dds",
            "BM_body_2008CadillacEscalade": "2019CustomKraken/BM_skin_EscaladeKraken2019_b.color.dds",
        },
        "label": "Kraken",
        "skin": "2019CustomKraken/BM_skin_Kraken2019_b.color.dds",
        "note": ("The 2019 Custom Kraken - tentacles, mantle and eyes over a Cadillac Escalade "
                 "shell. Compiled Torque shape, 7 paints in the pack (green, blue, purple, wood "
                 "grain, World Finals editions); baked base livery = Kraken 2019."),
    },
    {
        "id": "robotdino",
        "dir": "2023CustomRobotDinosaur",
        "dts": "BM_Body_2023CustomRobotDinosaur.cached.dts",
        "mainMat": "BM_Body_2023CustomRobotDinosaur",
        "skinMats": ["BM_Body_2023CustomRobotDinosaur"],
        "label": "ThunderROARus",
        "skin": "2023CustomRobotDinosaur/BM_Skin_2023CustomRobotDinosaur_ThunderROARus_B.color.dds",
        "note": ("The 2023 Custom Robot Dinosaur - ThunderROARus: a mechanical T-rex with LED eyes "
                 "and a hinged jaw. Compiled Torque shape. Its skin.materials.json presets point "
                 "BM_Body_* at the shared BM_Body_Base map, so the livery is discovered from the "
                 "art (BM_Skin_2023CustomRobotDinosaur_ThunderROARus_B) against the jbeam "
                 "globalSkin name."),
    },
    {
        "id": "dragonoid",
        "dir": "2019CustomDragonoid",
        "dts": "BM_Body_2019CustomDragonoid.cached.dts",
        "mainMat": "BM_Body_2019CustomDragonoid",
        "skinMats": ["BM_Body_2019CustomDragonoid"],
        "label": "Bakugan Dragonoid",
        "skin": "2019CustomDragonoid/BM_Skin_BakuganDragonoid2019_b.color.dds",
        "note": ("The 2019 Custom Dragonoid - Bakugan Dragonoid's armoured robot-dragon body. "
                 "Compiled Torque shape; the pack ships the 2019 and the 2023 Neon paints."),
    },
    {
        "id": "mohawk",
        "dir": "2008CadillacEscalade",
        "dts": "BM_Body_2008CadillacEscalade.cached.dts",
        # mainMat is the name the pack's SKIN TABLE addresses (so the catalog's livery keys and
        # the art-pass discovery line up); the compiled shape spells the same two slots
        # "BM_body_..." and gets its maps from `skins` below.  The runtime material match is
        # case-insensitive, so the livery still lands on the real slot.
        "mainMat": "BM_Body_2008CadillacEscalade",
        "skinMats": ["BM_Body_2008CadillacEscalade"],
        # The hair (and the scalp it grows out of) are separate materials with no map of their
        # own in the pack's material table: without these they bake flat grey.
        "skins": {
            "BM_body_2008CadillacEscalade": "2008CadillacEscalade/BM_skin_GreatClipsMohawkWarrior2016.color.dds",
            "BM_body_2008CadillacEscalade_MohawkBase": "2008CadillacEscalade/BM_skin_MohawkBase.color.dds",
            "BM_body_2008CadillacEscalade_MohawkHair_Original":
                "2008CadillacEscalade/BM_skin_MohawkHair_Original.color.dds",
        },
        "label": "Mohawk Warrior",
        "skin": "2008CadillacEscalade/BM_skin_GreatClipsMohawkWarrior2016.color.dds",
        "note": ("The 2008 Cadillac Escalade - Mohawk Warrior's body (the Escalade shell with the "
                 "mohawk hair fitting). Compiled Torque shape. Every preset in the pack points "
                 "BM_Body_* at the shared BM_Body_Base map, so its liveries come off the art "
                 "against the jbeam globalSkin names."),
    },
    {
        "id": "soldier",
        "dir": "2015CustomMilitaryTruck",
        "dts": "2015CustomMilitaryTruck.cached.dts",
        "mainMat": "BM_Body_2015CustomMilitaryTruck",
        "skinMats": ["BM_Body_2015CustomMilitaryTruck"],
        "label": "Soldier Fortune",
        "skin": "2015CustomMilitaryTruck/BM_Skin_SoldierFortune2015_b.color.dds",
        "note": ("The 2015 Custom Military Truck - Soldier Fortune's armoured truck body (grille "
                 "guard, turret and LED bar). Compiled Torque shape; the pack ships the 2015 "
                 "paint and the 2016 Black Ops edition."),
    },
    {
        "id": "earthshaker",
        "dir": "2017CustomDumpTruck",
        "dts": "2017CustomDumpTruck.cached.dts",
        "mainMat": "BM_Body_2017CustomDumpTruck",
        "skinMats": ["BM_Body_2017CustomDumpTruck"],
        "label": "EarthShaker",
        "skin": "2017CustomDumpTruck/BM_Skin_EarthShaker2017_b.color.dds",
        "note": ("The 2017 Custom Dump Truck - EarthShaker's dump body (tipping bed over a pickup "
                 "cab). Compiled Torque shape; the pack ships the 2017 paint and the 2023 Neon."),
    },
    {
        "id": "knucklehead",
        "dir": "2015CustomSkull",
        "dts": "BM_Body_2015CustomSkull.cached.dts",
        "mainMat": "BM_Body_2015CustomSkull",
        "skinMats": ["BM_Body_2015CustomSkull"],
        "label": "KnuckleHead",
        "skin": "2015CustomSkull/BM_Skin_2015CustomSkull_Knucklehead2015_B.color.dds",
        "note": ("The 2015 Custom Skull - KnuckleHead: a giant skull with chrome teeth. Compiled "
                 "Torque shape, 642 k tris in the pack, decimated to the 60 k budget. One paint."),
    },
    {
        "id": "pirate",
        "dir": "2016CustomPirate",
        "dts": "BM_Body_2016CustomPirate.cached.dts",
        "mainMat": "BM_Body_2016CustomPirate",
        "skinMats": ["BM_Body_2016CustomPirate"],
        "label": "Pirate's Curse",
        "skin": "2016CustomPirate/BM_Skin_PiratesCurse_b.color.dds",
        "note": ("The 2016 Custom Pirate - Pirate's Curse: a skull-and-cutlass pirate ship body. "
                 "Compiled Torque shape, one paint."),
    },
    {
        "id": "taz",
        "dir": "2005CustomTaz",
        "dts": "BM_Body_2005CustomTaz.cached.dts",
        "mainMat": "BM_Body_2005CustomTaz",
        "skinMats": ["BM_Body_2005CustomTaz"],
        "label": "Tasmanian Devil",
        "skin": "2005CustomTaz/skin_TasmanianDevil_b.color.dds",
        "note": ("The 2005 Custom TAZ - Tasmanian Devil: the Looney Tunes character as a body "
                 "(the pack also carries the newer TAZ paint). Compiled Torque shape."),
    },
    {
        "id": "velociraptor",
        "dir": "2022CustomVelociraptor",
        "dae": "BM_Body_2022CustomVelociraptor.dae",
        "mainMat": "BM_Body_2022CustomVelociraptor",
        "skinMats": ["BM_Body_2022CustomVelociraptor"],
        "label": "Velociraptor",
        "skin": "2022CustomVelociraptor/BM_Skin_2022CustomVelociraptor_Velociraptor2023DOlfert.color.dds",
        "note": ("The 2022 Custom Velociraptor - the raptor body (snout, claws and tail over the "
                 "chassis). Ships as a .dae; three driver paints in the pack."),
    },
    {
        "id": "spider",
        "dir": "2023CustomSpider",
        "dts": "BM_body_2023CustomSpider.cached.dts",
        "mainMat": "BM_body_2023CustomSpider",
        "skinMats": ["BM_body_2023CustomSpider"],
        "label": "Spider-Man",
        "skin": "2023CustomSpider/BM_Skin_SpiderMan2023.dds",
        # The DTS carries its own wheel decoration on top of the body: four
        # BM_Wheel_SpiderInsert hub discs (thin 0.6 m rings at |x| 1.63, z 0.56..1.18).  The game
        # draws wheels from convert_wheels.py and its wheelbase (3.05 m) does not match the
        # pack's (3.93 m), so the discs are not body shell - and left in they reached z 0.561,
        # 1.246 m under the shell's floor (1.807 m).  The export drops the LOWEST VERTEX onto
        # the datum, so that 1.246 m became the shell sitting 1.327 m (x the 1.065 export
        # scale) above the chassis: measured in the garage, shell floor 1.737 m root-space
        # against 0.410 for every other body.
        "dropParts": ["BM_Wheel_SpiderInsert"],
        # The pack's SpiderMan2023 preset points BM_Body_2023CustomSpider at the body's OWN BASE
        # MAP (BM_body_2023CustomSpider_b.color.dds - a flat light-grey sheet with no paint on
        # it), so discovering this truck through the preset shipped an unpainted white shell.
        # The real livery art in the same folder is BM_Skin_SpiderMan2023.dds (no ".color" in
        # the name, so the art pass never saw it), hence the explicit `livery` override.
        # (paths in `livery` are relative to the family's own body dir, like the presets)
        "livery": {"key": "SpiderMan2023",
                   "materials": {"BM_body_2023CustomSpider": "BM_Skin_SpiderMan2023.dds"}},
        "note": ("The 2023 Custom Spider - Spider-Man's webbed body. Compiled Torque shape, one "
                 "paint: BM_Skin_SpiderMan2023.dds (the pack's own preset maps the slot to its "
                 "blank base map instead, so the livery is pinned in FAMILIES)."),
    },
    # ---- Willman + CRC chassis packs: ONE truck per NEW body silhouette, never a re-paint ------
    # Two builders' packs, and their tree is not the chassis pack's (see PACK_ROOT): flat .dae
    # bodies in DAE/Bodies, flat PNG paint in Textures/Skins named after the pack's globalSkin,
    # and <Pack>_skins.jbeam as the table that names it.  What the packs ship vs what is used:
    #   CRC      1957ChevyBelAir -> Avenger (45 paints on that one slot, 32 with art on disk);
    #            1986ChevyS10 / 2002ChevyS10 -> Rage, 2017Custom3DShark -> Megalodon,
    #            2008CustomZombie / 2016CustomMutt / 2016CustomPirate -> bodies already in the
    #            garage; 1941Willys -> the Willys shell Son-uva Digger already wears;
    #            1967Chevelle / 2014SuperDuty / 2008F150 / 2008F150CrewCab -> the pack registers
    #            no livery art for their slot.
    #   Willman  2002FordF250 -> Hot Wheels (9 paints: Hotwheels 2001/2002/2004/2006, High Roller
    #            2001-2003, Bob & Tom 95/101.5); 1993ChevySilverado -> Monster Patrol / Taurus /
    #            NWO (10 paints); 2010FordF250 -> Thor (one paint, and the same Super Duty shell
    #            as the 2002); 2000CustomBull -> the bull El Toro Loco already wears;
    #            MeentsST2022CustomRoboDino -> the robot dinosaur ThunderROARus already wears;
    #            2003CustomTurtle / 2005CustomApe / the MeentsST stunt and police-helmet shells ->
    #            no livery art for their slot in the pack.
    # The two Willman families below are FRONT-ENGINE in the pack.  The game draws its own chassis
    # detail (src/chassisDetail.ts), which builds ONE blown big block at a hard-coded mid-engine Z,
    # and the packs' chassis models are never loaded - see the front-engine note in the skill.
    {
        "id": "belair",
        "pack": "crc",
        "dir": "Dae/Bodies",
        "dae": "1957ChevyBelAir.dae",
        "mainMat": "CRC_body_1957chevybelair",
        "skinMats": ["CRC_body_1957chevybelair"],
        "slot": "skin_1957chevybelair_body",
        "label": "Avenger",
        "skin": "Textures/Skins/skin_Avenger.png",
        "note": ("The CRC pack's 1957 Chevy Bel Air - Avenger's body, and a silhouette the roster "
                 "did not have (a 50s pillarless coupe next to the panel vans and pickups). The "
                 "pack paints 45 Avenger liveries onto this one body; the base is the plain "
                 "Avenger paint. The DAE's other slots (headlights, lexan, fibreglass, chassis) "
                 "carry no maps in the Collada, so they export dark/glass like the panel vans'."),
    },
    {
        "id": "f250",
        "pack": "willman",
        "dir": "DAE/Bodies",
        "dae": "2002FordF250.dae",
        "mainMat": "Willman_body_2002FordF250",
        "skinMats": ["Willman_body_2002FordF250"],
        "slot": "skin_2002FordF250_body",
        "label": "Hot Wheels",
        "skin": "Textures/Skins/skin_HotWheels2001.png",
        # The Willman pack builds this chassis with the engine in the NOSE: src/chassisDetail.ts
        # has a front-engine layout (engine just behind the front axle, gearbox behind it,
        # radiator in the grille) and src/truck.ts also moves the weight split with it.
        "engine": "front",
        "note": ("The Willman pack's 2002 Ford F-250 Super Duty - the modern full-size pickup "
                 "shell, which the roster did not have. Nine liveries ship for it: Hot Wheels "
                 "2001/2002/2004/2006, High Roller 2001-2003 and Bob & Tom 95/101.5. Base = the "
                 "Hot Wheels 2001 paint. Willman chassis: FRONT ENGINE in the pack."),
    },
    {
        "id": "k9",
        "pack": "crc",
        "dir": "Dae/Bodies",
        "dae": "2004CustomK9.dae",
        "mainMat": "CRC_body_2004customk9",
        "skinMats": ["CRC_body_2004customk9"],
        "slot": "skin_2004customk9_body",
        "label": "Brutus",
        "skin": "Textures/Skins/skin_BrutusA.png",
        "note": ("The CRC pack's 2004 Custom K9 - the K9 pickup shell, painted Brutus (the pack "
                 "also carries Spike 2012/2018 and two further Brutus paints). Base = the plain "
                 "Brutus paint."),
    },
    {
        "id": "silverado",
        "pack": "willman",
        "dir": "DAE/Bodies",
        "dae": "1993ChevySilverado.dae",
        "mainMat": "Willman_body_1993ChevySilverado",
        "skinMats": ["Willman_body_1993ChevySilverado"],
        "slot": "skin_1993ChevySilverado_body",
        "label": "Monster Patrol",
        "skin": "Textures/Skins/skin_MonsterPatrol1993.png",
        "engine": "front",
        "note": ("The Willman pack's 1993 Chevy Silverado - the early-90s OBS pickup, with the "
                 "Monster Patrol light bar, mirrors and wing as its own material slots. Ten "
                 "liveries ship for this slot: Monster Patrol 1993/1994/1997 (Shafer, Tom), "
                 "Taurus 1992/1993/Black and NWO Debut/Spray Paint/World Finals 1. Base = "
                 "Monster Patrol 1993. Willman chassis: FRONT ENGINE in the pack."),
    },

    # =====================================================================================
    # THE SECOND WAVE (ranks 30..49).  The player's rule: "Take all trucks that are not like
    # the same" - one row per GENUINELY DIFFERENT body silhouette, never a re-paint.  Surveyed
    # and deliberately NOT here:
    #   * a second paint of a name already shipped: Max-D 10th/RED/BLACK (Max-D 2016 ships),
    #     Outlaw 2012..2019 (Outlaw 2011 ships), Blue Thunder 2016/2017/2022 and the other 50
    #     paints of the 2008 F-150, TMNT don/leo/mikey, Sparkle Smash 2025 Blood/Sullivan/
    #     VanCleave/WorldFinalsXXV, Wrecking Crew's Rage paints, Axe Arlington 2022, the second
    #     Nomad paints (AvengerNomad / AvengerUSACustom / BeamMonstersNomadBlackOut)
    #   * a body whose pack slot registers no paint art on disk (every NEAPolice* key of the
    #     Willman police helmet, 1995FordF150, 2000CustomApe, 2014SuperDuty, 2008f150crewcab,
    #     1991ChevySilverado, 2008FordSUV, 1967Chevelle, the Meents stunt shells)
    #   * the 12-triangle IndyCar stub in the CRC pack - nothing to render
    #   * a SECOND truck on a silhouette already spoken for: the 1941 Willys shapes already
    #     carry Son-uva Digger, the crew cab is Northern Nightmare's and has no art anyway, and
    #     the 1971 C10's only art is Avenger's own paint (skin_avengerc102023) which would put
    #     Avenger in the garage twice
    # The seven WILLMAN rows are FRONT-ENGINE in the pack ("engine": "front"), which
    # src/chassisDetail.ts renders and src/truck.ts weights - the same field ranks 27 and 29
    # already carry.
    {
        "id": "maxd",
        "pack": "willman",
        "dir": "DAE/Bodies",
        "dae": "2000FuturisticSpikedSUV_meents3.dae",
        "mainMat": "Meents3_body_2000FuturisticSpikedSUV",
        "skinMats": ["Meents3_body_2000FuturisticSpikedSUV"],
        "slot": "skin_2000FuturisticSpikedSUV_body",
        "label": "Max-D",
        "skin": "Textures/Skins/skin_MaxD2016.png",
        "engine": "front",
        "note": ("The Willman pack's 2000 Futuristic Spiked SUV - Max-D's own body, spikes and "
                 "all, which the roster did not have. Six paints ship for the slot; the PNG art "
                 "exists for five (MaxD2016, MaxD10th, MaxD10thchrome, MaxDRED, MaxDBLACK - "
                 "MaxD2016Orange is a jbeam key with no texture). This is Max-D 2016. Willman "
                 "chassis: FRONT ENGINE in the pack."),
    },
    {
        "id": "outlaw",
        "pack": "willman",
        "dir": "DAE/Bodies",
        "dae": "1999FordF350.dae",
        "mainMat": "HARPER_body_1999fordf350",
        "skinMats": ["HARPER_body_1999fordf350"],
        "slot": "skin_1999fordf350_body",
        "label": "Outlaw",
        "skin": "Textures/Skins/skin_Outlaw2011.png",
        "engine": "front",
        "note": ("The Willman pack's 1999 Ford F-350 - Outlaw's body, a silhouette the roster did "
                 "not have (a 1-ton dually nose next to the F-250 and the Silverado). Ten paints "
                 "ship for the slot (Outlaw 2011-2019 + Commander 2014) and all ten have art on "
                 "disk; this is Outlaw 2011. Willman chassis: FRONT ENGINE in the pack."),
    },
    {
        "id": "bigfoot",
        "dir": "2020FordRaptor",
        "dae": "BM_Body_2020FordRaptor.dae",
        "mainMat": "BM_Body_2020FordRaptor",
        "skinMats": ["BM_Body_2020FordRaptor"],
        "label": "Bigfoot",
        # The body's own main.materials.json points at Shared/BM_Body_Base_B.color.dds - a blank
        # grey sheet - so the baked base livery is pinned to the pack's Bigfoot art instead: a
        # body GLB that ships blank reads in the garage as a broken truck.
        "skin": "2020FordRaptor/BM_skin_Bigfoot19_RS.color.dds",
        # The DAE ships BOTH hoods. Bigfoot 19 (Racing Stripe).pc sets
        # BM_Body_2020FordRaptor_HoodPanel = BM_Body_2020FordRaptor_HoodPanel (the stock
        # hood). Snake Bite (Green).pc / Snake Bite (Red).pc are the configs that set
        # that same slot to BM_Body_CustomSnake_HoodPanel — the fang hood (jbeam
        # BM_Body_CustomSnake_HoodPanel.jbeam; DAE node of that name, eye material
        # BM_Body_CustomSnake_Eye on the same mesh). Left in, Bigfoot wears the fangs.
        "dropParts": ["BM_Body_CustomSnake"],
        "note": ("The 2020 Ford Raptor - Bigfoot 19 (the monster truck that started the whole "
                 "sport, on a modern Raptor shell). The pack paints it Bigfoot 19 RS, Gunkster, "
                 "RaceAce and four SnakeBite liveries; this is Bigfoot 19 RS. The body is a "
                 "96 640-triangle .dae with a blank shared base map, so the base livery is "
                 "pinned here."),
    },
    {
        "id": "thor",
        "dir": "2023CustomThor",
        "dts": "BM_Body_2023CustomThor.cached.dts",
        "mainMat": "BM_Body_2023CustomThor",
        "skinMats": ["BM_Body_2023CustomThor"],
        "label": "Thor",
        "skin": "2023CustomThor/BM_Body_2023CustomThor_B.color.dds",
        "note": ("The 2023 Custom Thor - the hammer-and-cape truck (268 068 triangles, 14 objects: "
                 "cape panels, wing panels, the Mjolnir hammer on its own material). One paint: "
                 "Thor2023. Compiled Torque shape; the cape and hammer keep the maps baked into "
                 "the GLB, only the painted shell takes the livery."),
    },
    {
        "id": "panther",
        "dir": "2023CustomPanther",
        "dts": "BM_Body_2023CustomPanther.cached.dts",
        "mainMat": "BM_Body_2023CustomPanther",
        "skinMats": ["BM_Body_2023CustomPanther"],
        "label": "Black Panther",
        "skin": "2023CustomPanther/BM_Body_2023CustomPanther_b.color.dds",
        "note": ("The 2023 Custom Black Panther - 157 750 triangles over five body panels. One "
                 "paint (BlackPanther2023), which IS the body's own colour map. Compiled Torque "
                 "shape."),
    },
    {
        "id": "ironman",
        "dir": "2023CustomIronMan",
        "dts": "BM_Body_2023CustomIronMan.cached.dts",
        "mainMat": "BM_Body_2023CustomIronMan",
        "skinMats": ["BM_Body_2023CustomIronMan"],
        "label": "Iron Man",
        "skin": "2023CustomIronMan/BM_Body_2023CustomIronMan_B.color.dds",
        "note": ("The 2023 Custom Iron Man - the armoured red-and-gold suit (136 038 triangles; "
                 "the plastics, the lights and the emissive slots keep their baked maps). One "
                 "paint: IronMan2023. Compiled Torque shape."),
    },
    {
        "id": "sparkle",
        "dir": "2023CustomUnicorn",
        "dts": "BM_Body_2023CustomUnicorn.cached.dts",
        "mainMat": "BM_Body_2023CustomUnicorn",
        # TWO atlases: the unicorn body and its "misc" trim (mane, horn, tail, ears).  The pack's
        # skin.materials.json spells the second slot BM_Body_2023CustomUnicorn_misc while the
        # compiled shape calls it BM_Body_2023CustomUnicorn_Misc - discover_liveries now matches
        # material names case-insensitively so both atlases are found.
        "skinMats": ["BM_Body_2023CustomUnicorn", "BM_Body_2023CustomUnicorn_Misc"],
        "skins": {
            "BM_Body_2023CustomUnicorn": "2023CustomUnicorn/BM_Skin_SparkleSmash2024.dds",
            "BM_Body_2023CustomUnicorn_Misc":
                "2023CustomUnicorn/BM_Skin_2023CustomUnicorn_Misc_b.color.dds",
        },
        "label": "Sparkle Smash",
        # main.materials.json maps both slots at Shared/BM_Body_Base_B.color.dds (blank), and the
        # pack's only skin.materials.json presets are the two Stars & Stripes paints.  The real
        # Sparkle Smash 2024 art is BM_Skin_SparkleSmash2024.dds, which carries no ".color" in its
        # name so the art pass cannot see it either - the livery is PINNED here, the way
        # Spider-Man's is.  Second atlas = the pack's own "misc" sheet from the same skin.
        "livery": {"key": "SparkleSmash2024",
                   "materials": {
                       "BM_Body_2023CustomUnicorn": "BM_Skin_SparkleSmash2024.dds",
                       "BM_Body_2023CustomUnicorn_Misc":
                           "BM_Skin_2023CustomUnicorn_Misc_b.color.dds"}},
        "skin": "2023CustomUnicorn/BM_Skin_SparkleSmash2024.dds",
        "note": ("The 2023 Custom Unicorn - Sparkle Smash, the rainbow unicorn (284 840 triangles: "
                 "mane, ears, horn and tail are separate parts). Two atlases per livery, so the "
                 "catalog row carries a skinsByMaterial pair. Eight paints ship (Sparkle Smash "
                 "2024/2025 Blood/Sullivan/VanCleave/World Finals XXV and three S&S ones); this "
                 "is Sparkle Smash 2024. Compiled Torque shape with a blank shared base map, so "
                 "the base livery is pinned here."),
    },
    {
        "id": "bluethunder",
        "dir": "2008FordF150",
        # ONLY the body .dae: the folder also ships BM_Body_2008FordF150_BaileyAddons.dae (a
        # Bailey-circuit add-on shell 24 MB of its own) which is not body shell and would drag a
        # second set of panels and its own material into the GLB.
        "dae": "BM_Body_2008FordF150.dae",
        "mainMat": "BM_Body_2008FordF150",
        "skinMats": ["BM_Body_2008FordF150"],
        "label": "Blue Thunder",
        "skin": "2008FordF150/BM_skin_2008FordF150_BlueThunder2014.color.dds",
        # The F-150 DAE bakes every optional part. Blue Thunder (2014).pc does not set
        # BM_Body_2008FordF150_Superman2017_CapePanel (that slot is added by the Superman
        # skin block and turned ON in Superman (2005/2013/2017).pc). The five cape meshes
        # are BM_Body_2008FordF150_CapePanel_{Hood,CabL,CabR,L,R}. The same config sets
        # GPanel_L and GPanel_R to "" — only Grinder (2009).pc and Grinder (2013).pc turn
        # those on (panels, bolts, mounts, chassis). Ears/tongue/tail are not in this DAE.
        # BedCapPanel is an untextured orphan in the same DAE (no jbeam flexbody; the
        # BedAccessories slot is "" in Blue Thunder (2014).pc). Left in, it exports with
        # no material and reads as a white slab over the bed.
        "dropParts": [
            "BM_Body_2008FordF150_CapePanel",
            "BM_Body_2008FordF150_GPanel",
            "BM_Body_2008FordF150_BedCapPanel",
        ],
        "note": ("The 2008 Ford F-150 - Blue Thunder's body (172 284 triangles). The pack paints "
                 "some 54 liveries onto this one shell (Blue Thunder 2014/2016/2017/2022, Madusa, "
                 "Superman, Metal Mulisha, Monster Energy, Nitro Circus, the military ones); this "
                 "is Blue Thunder 2014. New silhouette: the roster had no 2008 F-150."),
    },
    {
        "id": "wreckingcrew",
        "pack": "crc",
        "dir": "Dae/Bodies",
        "dae": "2002ChevyS10.dae",
        "mainMat": "CRC_body_2002chevys10",
        "skinMats": ["CRC_body_2002chevys10"],
        "slot": "skin_2002chevys10_body",
        "label": "Wrecking Crew",
        "skin": "Textures/Skins/skin_WreckingCrew.png",
        "note": ("The CRC pack's 2002 Chevy S-10 - Wrecking Crew's compact pickup (115 300 "
                 "triangles, the pack's double-shelled S-10 so the outer skin is backface-culled "
                 "against its inner liner). Fourteen paints ship for the slot; this is the "
                 "WreckingCrew one (the Rage A-D and the Avenger/Spike/Brutus ones are other "
                 "trucks)."),
    },
    {
        "id": "nea",
        "dir": "2014CustomHelmet",
        "dts": "BM_Body_2014CustomHelmet.cached.dts",
        "mainMat": "BM_Body_2014CustomHelmet",
        "skinMats": ["BM_Body_2014CustomHelmet"],
        "label": "N.E.A.",
        # Both of the pack's presets (NEAPolice2014, NEAPolice2017BlueCustom) map the body slot at
        # Shared/BM_Body_Base_B.color.dds - the BLANK shared base map - so the preset route loses
        # the whole paint (that file is not even in the body's own folder).  The real art sits in
        # the folder as BM_skin_NEABlue.color.dds / BM_skin_NEAChrome.color.dds, whose names match
        # no jbeam key, so the livery is PINNED here.
        "livery": {"key": "NEAPolice2014",
                   "materials": {"BM_Body_2014CustomHelmet": "BM_skin_NEABlue.color.dds"}},
        "skin": "2014CustomHelmet/BM_skin_NEABlue.color.dds",
        "note": ("The 2014 Custom Police Helmet - N.E.A.'s riot helmet (13 538 triangles, the "
                 "smallest body in the garage after the skate deck's sibling parts: dome, visor, "
                 "hood, back, LED strips). The pack's skin table registers seven NEAPolice*/"
                 "Doomsday keys but only two colour maps exist on disk (NEABlue, NEAChrome); the "
                 "base livery is pinned to NEA Blue. Compiled Torque shape with a blank shared "
                 "base map."),
    },
    {
        "id": "whiplash",
        "dir": "1941WillysFeld",
        "dts": "BM_Body_1941WillysFeld.cached.dts",
        "mainMat": "BM_Body_1941WillysFeld",
        "skinMats": ["BM_Body_1941WillysFeld"],
        "label": "Whiplash",
        # Both presets (Whiplash2018, Whiplash2019) map the body slot at the BLANK shared base map
        # Shared/BM_Body_Base_B.color.dds; the paint art is BM_skin_1941WillysFeld_Whiplash.color.dds
        # whose name matches no jbeam key.  Pinned, like Spider-Man's and N.E.A.'s.
        "livery": {"key": "Whiplash2018",
                   "materials": {"BM_Body_1941WillysFeld":
                                 "BM_skin_1941WillysFeld_Whiplash.color.dds"}},
        "skin": "1941WillysFeld/BM_skin_1941WillysFeld_Whiplash.color.dds",
        "note": ("The 1941 Willys - the FELD Whiplash body (24 576 triangles, a single shell plus "
                 "its windshield). The pack ships Whiplash and a WGears paint; this is Whiplash. "
                 "Distinct from the 1948/1951 panel vans the Willys shapes already carry "
                 "(Son-uva Digger, Grave Digger the Legend) - this is the flat-fender Jeep pickup. "
                 "Compiled Torque shape with a blank shared base map, so the base livery is "
                 "pinned here."),
    },
    {
        "id": "tmnt",
        "pack": "willman",
        "dir": "DAE/Bodies",
        "dae": "2003CustomTurtle.dae",
        "mainMat": "Meents1_body_2003customturtle",
        "skinMats": ["Meents1_body_2003customturtle"],
        "slot": "skin_2003customturtlemeents3_body",
        "label": "Teenage Mutant Ninja Turtles",
        "skin": "Textures/Skins/skin_TMNT.png",
        "engine": "front",
        "note": ("The Willman pack's 2003 Custom Turtle - the Teenage Mutant Ninja Turtles body "
                 "(230 688 triangles in a 72 MB Collada: a turtle shell with its own hood/roof/"
                 "cab/shell parts and a teeth material). Four paints ship (TMNT, TMNTdon, "
                 "TMNTleo, TMNTmikey); ONE is picked here - the plain TMNT paint. Willman "
                 "chassis: FRONT ENGINE in the pack."),
    },
    {
        "id": "shellshocked",
        "dir": "2025CustomTurtle",
        "dts": "BM_Body_2025CustomTurtle.cached.dts",
        "mainMat": "BM_Body_2025CustomTurtle",
        "skinMats": ["BM_Body_2025CustomTurtle"],
        # The shape carries the pack's CHASSIS support bar (CRD3_Chassis_2025CustomTurtleSupportBar,
        # 320 tris at z 2.62..3.24): it is mounted on the chassis, not on the shell, and the
        # export re-bases the body on its lowest vertex, so a part that reaches under the rocker
        # moves the whole shell.  Dropped for the same reason Spider-Man's hub discs are.
        "dropParts": ["CRD3_Chassis_2025CustomTurtleSupportBar"],
        "label": "Shell Shocked",
        "skin": "2025CustomTurtle/BM_Skin_2025CustomTurtle_ShellShocked_B.color.dds",
        "note": ("The 2025 Custom Turtle - Shell Shocked's armoured turtle (365 632 triangles over "
                 "11 objects: cab side panels, body side panels, hood, lenses, lights). One paint "
                 "(ShellShockedDebut). Compiled Torque shape; the chassis support bar the shape "
                 "carries is dropped in dropParts so it cannot move the body anchor."),
    },
    {
        "id": "sniper",
        "pack": "willman",
        "dir": "DAE/Bodies",
        "dae": "2001ChevySilverado.dae",
        "mainMat": "HARPER_body_2001ChevySilverado",
        "skinMats": ["HARPER_body_2001ChevySilverado"],
        "slot": "skin_2001ChevySilverado_body",
        "label": "Sniper",
        "skin": "Textures/Skins/skin_Sniper.png",
        "engine": "front",
        "note": ("The Willman pack's 2001 Chevy Silverado - Sniper's body (31 656 triangles). "
                 "Three paints ship for the slot (Sniper, SniperLate, Incinirator); this is the "
                 "plain Sniper one. A different Silverado generation from the OBS Monster Patrol "
                 "already in the garage. Willman chassis: FRONT ENGINE in the pack."),
    },
    {
        "id": "bearfoot",
        "pack": "willman",
        "dir": "DAE/Bodies",
        "dae": "2005FordF150.dae",
        "mainMat": "HARPER_body_2005FordF150",
        "skinMats": ["HARPER_body_2005FordF150"],
        "slot": "skin_2005FordF150_body",
        "label": "Bear Foot",
        "skin": "Textures/Skins/skin_BearFoot.png",
        "engine": "front",
        "note": ("The Willman pack's 2005 Ford F-150 - Bear Foot's body (41 908 triangles), a "
                 "generation of F-150 the garage did not have. Three paints ship for the slot "
                 "(ElOsoLoco, BearFoot, TexasStomper); this is Bear Foot. Willman chassis: FRONT "
                 "ENGINE in the pack."),
    },
    {
        "id": "firestorm",
        "pack": "willman",
        "dir": "DAE/Bodies",
        "dae": "2012F150hotwheelsfirestormmeents.dae",
        "mainMat": "Meents8_body_2012f150hotwheelsfirestorm",
        "skinMats": ["Meents8_body_2012f150hotwheelsfirestorm"],
        # This one skin block is registered on a BODY-TYPE slot (Meents3_body_type_F) rather than
        # a skin_<Body>_body slot, so the family names that slot to find its paint.
        "slot": "Meents3_body_type_F",
        "label": "Team Hot Wheels Firestorm",
        "skin": "Textures/Skins/skin_HWFS2012.png",
        "engine": "front",
        "note": ("The Willman pack's 2012 Ford F-150 Hot Wheels Firestorm - Team Hot Wheels' "
                 "fire-breathing F-150 (34 380 triangles, one paint: HWFS2012). A second Hot "
                 "Wheels card is fine here: it is a different truck on a different body (the "
                 "2002 F-250 Super Duty is the Hot Wheels truck already in the garage). Willman "
                 "chassis: FRONT ENGINE in the pack."),
    },
    {
        "id": "equalizer",
        "pack": "willman",
        "dir": "DAE/Bodies",
        "dae": "1998ChevySilverado.dae",
        "mainMat": "HARPER_body_1998ChevySilverado",
        "skinMats": ["HARPER_body_1998ChevySilverado"],
        "slot": "skin_1998ChevySilverado_body",
        "label": "Equalizer",
        "skin": "Textures/Skins/skin_Equalizer.png",
        # 46 468 triangles of panels with ~1.6 vertices per triangle: under MAX_TRIS, so the
        # "too many triangles" path never welded them, and the collapse decimator needs shared
        # edges.  "weld" runs weld_exact_duplicates() unconditionally.
        "weld": True,
        "engine": "front",
        "note": ("The Willman pack's 1998 Chevy Silverado - Equalizer (46 468 triangles, one "
                 "paint). Its panels ship unwelded (~1.6 vertices per triangle), so the weld runs "
                 "before anything else touches the mesh. Willman chassis: FRONT ENGINE in the "
                 "pack."),
    },
    {
        "id": "wreckdeck",
        "dir": "2025CustomSkateBoard",
        "dts": "BM_Body_2025CustomSkateBoard.cached.dts",
        "mainMat": "BM_Body_2025CustomSkateBoard",
        "skinMats": ["BM_Body_2025CustomSkateBoard", "BM_Body_2025CustomSkateBoard_Extras"],
        "skins": {
            "BM_Body_2025CustomSkateBoard":
                "2025CustomSkateBoard/BM_Skin_2025CustomSkateBoard_TechDeckWreckDeck_B.color.dds",
            "BM_Body_2025CustomSkateBoard_Extras":
                "2025CustomSkateBoard/"
                "BM_Skin_2025CustomSkateBoard_TechDeckWreckDeck_Extras_B.color.dds",
        },
        # The shape carries the skateboard's own truck/bogie hardware (TrucksPanels, 216 tris)
        # hanging 0.26 m BELOW the deck - it is running gear, not shell, and the export drops
        # the lowest vertex onto the body datum, so leaving it in lifts the whole deck.
        "dropParts": ["BM_Body_2025CustomSkateBoard_TrucksPanels"],
        "label": "Wreck Deck",
        "skin": "2025CustomSkateBoard/BM_Skin_2025CustomSkateBoard_TechDeckWreckDeck_B.color.dds",
        "note": ("The 2025 Custom Skateboard - the Tech Deck Wreck Deck body (40 888 triangles, "
                 "two atlases: the deck and its Extras trim, so the row carries a "
                 "skinsByMaterial pair). One paint. The pack names no driver and the skin id is "
                 "TechDeckWreckDeck, so the truck is called Wreck Deck and claims no driver. "
                 "Compiled Torque shape with a blank shared base map, so the base livery is "
                 "pinned here."),
    },
    {
        "id": "axe",
        "pack": "crc",
        "dir": "Dae/Bodies",
        "dae": "1941Willys.dae",
        "mainMat": "CRC_body_1941willys",
        "skinMats": ["CRC_body_1941willys"],
        "slot": "skin_1941willys_body",
        "label": "Axe",
        "skin": "Textures/Skins/skin_Axe.png",
        "note": ("The CRC pack's 1941 Willys - Axe's flat-fender Jeep (58 100 triangles). Two "
                 "paints ship for the slot (Axe, AxeArlington2022) but only the Axe one has art "
                 "on disk. A body shape of its own in the CRC tree, separate from the 1948/1951 "
                 "panel vans the Willys shapes carry in the garage."),
    },
    {
        "id": "nomad",
        "pack": "crc",
        "dir": "Dae/Bodies",
        "dae": "1957ChevyNomad.dae",
        "mainMat": "CRC_body_1957chevynomad",
        "skinMats": ["CRC_body_1957chevynomad"],
        "slot": "skin_1957chevynomad_body",
        "label": "Beam-Monsters Nomad",
        "skin": "Textures/Skins/skin_BeamMonstersNomad.png",
        "note": ("The CRC pack's 1957 Chevy Nomad - the pack's own Beam-Monsters house truck on a "
                 "50s Nomad wagon shell (a silhouette the garage had no wagon for; the other 50s "
                 "car in the roster is the Bel Air coupe). Four paints are registered for the "
                 "slot and three have art: the BeamMonstersNomad house livery is the base, the "
                 "other two are Avenger's own Nomad paints."),
    },
]
FAMILY_BY_ID = {f["id"]: f for f in FAMILIES}

# ---------------------------------------------------------------------------
# Roster: the liveries that become trucks.
#
# One row per truck.  `key` is the pack's own globalSkin id (the key discover_liveries()
# produces); the name/driver/year come off the pack's jbeam skin label, which the pack writes
# as "<Truck> (<year> <initial>.<Surname>)" - so a livery that names its driver is credited to
# that driver, and a livery that does not keeps an empty driver field instead of inventing
# one.  `id` is the catalog id (also the skin JPEG's filename) and is what localStorage
# stores; the seven ids that shipped before the body/skin split are kept unchanged so an
# existing save keeps loading the same truck.
# ---------------------------------------------------------------------------
ROSTER = [
    # ONE ENTRY PER TRUCK, ORDERED BY POPULARITY (`rank` 1 = the truck a Monster Jam fan names
    # first).  The roster is capped at 25 DISTINCT trucks over 25 body families, so no
    # silhouette can appear twice: the year / colour / driver variants the previous roster
    # carried - Grave Digger 20 (2012 green), 29 (chrome), 41 (pink), 42 (2026), Son-uva Digger
    # 2020 World Record and 2024, Megalodon Sanford / Neon / Fire, Dragon Fire / Ice, Grave
    # Digger the Legend 2017 and Grandma - were dropped ("I just want one of each truck") and
    # their slots went to famous trucks the pack ships bodies for and the game had never built
    # (Monster Mutt, Jurassic Attack, Kraken, ThunderROARus, Bakugan Dragonoid, ...).
    #
    # The order of this list IS the shipped order: build_catalog() writes trucks.json rows in
    # it, src/trucks.ts FALLBACK_TRUCKS mirrors it, and the garage renders the catalog in
    # order - so the garage list reads as this ranking.
    #
    # `key` is the pack's own globalSkin id (the key discover_liveries() produces); the
    # name/driver/year come off the pack's jbeam skin label, which the pack writes as
    # "<Truck> (<year> <initial>.<Surname>)".  `id` is the catalog id (also the skin JPEG's
    # filename) and is what localStorage stores.

    # ---------------------------------------------------------- 1. Grave Digger (chevy)
    {"id": "gravedigger", "key": "GraveDigger36_DAnderson2021", "year": 2021, "rank": 1,
     "name": "Grave Digger", "driver": "Dennis Anderson",
     "note": "The most famous monster truck there is, on its real body: the 1950 Chevy Panel Van. "
             "The pack's own Grave Digger paint (36, Dennis Anderson 2021) - black and green with "
             "the flame-and-chrome scheme, and the livery baked into the shared Chevy body."},

    # ------------------------------------------------------- 2. Son-uva Digger (willys)
    {"id": "sonuvadigger", "key": "SonUvaDigger2024", "year": 2024, "rank": 2,
     "name": "Son-uva Digger", "driver": "Ryan Anderson",
     "note": "Ryan Anderson's truck on its real body, the 1948 Willys Panel Van. The pack's 2024 "
             "Son-uva Digger paint - the livery it also bakes into the shared Willys body, and "
             "the game's default truck."},

    # ------------------------------------------------------------- 3. Megalodon (shark)
    {"id": "megalodon", "key": "Megalodon", "year": 0, "rank": 3,
     "name": "Megalodon", "driver": "",
     "note": "FELD's custom shark body - the truck that made the shark silhouette a Monster Jam "
             "staple. Multi-driver truck, so the base livery claims no driver."},

    # ---------------------------------------------------------- 4. El Toro Loco (bull)
    {"id": "eltoroloco", "key": "ElToroLoco2023", "year": 2023, "rank": 4,
     "name": "El Toro Loco", "driver": "",
     "note": "The 2008 Custom Bull body: the bull's head and horns are the hood and roof. "
             "Multi-driver truck and the pack's own label names no driver for the 2023 paint."},

    # ------------------------------------------------------------- 5. Zombie (zombie)
    {"id": "zombie", "key": "Zombie", "year": 0, "rank": 5,
     "name": "Zombie", "driver": "Bari Musawwir",
     "note": "Zombie (2008CustomZombie): the livery paints two atlases - the body and its extras - "
             "so the catalog row carries a skinsByMaterial pair."},

    # --------------------------------------------------------- 6. Scooby-Doo! (scooby)
    {"id": "scoobydoo", "key": "ScoobyDoo", "year": 0, "rank": 6,
     "name": "Scooby-Doo!", "driver": "",
     "note": "FELD's custom Scooby-Doo! dog body. Multi-driver truck and the pack's skin names no "
             "driver. The livery paints the dog body and its tail - two atlases, two JPEGs, one "
             "skinsByMaterial pair."},

    # -------------------------------------------------------- 7. Monster Mutt (mutt)
    {"id": "monstermutt", "key": "MonsterMutt2016", "year": 2016, "rank": 7,
     "name": "Monster Mutt", "driver": "",
     "note": "The 2016 Custom Mutt - Monster Mutt's dog body (snout, ears, tongue, tail). "
             "Multi-driver truck; the pack's own label names no driver."},

    # ---------------------------------------- 8. Grave Digger the Legend (ford)
    {"id": "gravediggerlegend", "key": "GraveDiggerTheLegend2011", "year": 2011, "rank": 8,
     "name": "Grave Digger the Legend", "driver": "Adam Anderson",
     "note": "Grave Digger the Legend (FELD, 2011-2015) on the 1951 Ford Panel Van - this mesh IS "
             "the truck's real body, and the 2011 livery is baked into the shared Ford body."},

    # --------------------------------------------------- 9. Jurassic Attack (jurassic)
    {"id": "jurassicattack", "key": "JurassicAttack2025DWidner", "year": 2025, "rank": 9,
     "name": "Jurassic Attack", "driver": "D. Widner",
     "note": "The 2021 Custom Triceratops - Jurassic Attack's dinosaur body. The pack ships 13 "
             "driver paints for it; this is the 2025 D. Widner one."},

    # ------------------------------------------------------------- 10. Kraken (kraken)
    {"id": "kraken", "key": "Kraken2019", "year": 2019, "rank": 10,
     "name": "Kraken", "driver": "",
     "note": "The 2019 Custom Kraken - an octopus wrapped over a Cadillac Escalade shell. The "
             "livery paints both atlases (the creature and the Escalade under it), so the row "
             "carries a skinsByMaterial pair."},

    # ------------------------------------------------------ 11. ThunderROARus (robotdino)
    {"id": "thunderoarus", "key": "ThunderROARus", "year": 2023, "rank": 11,
     "name": "ThunderROARus", "driver": "",
     "note": "The 2023 Custom Robot Dinosaur - the mechanical T-rex. The pack ships three paints "
             "(ThunderROARus, T. Ochs 2023, World Finals 23); this is the plain one."},

    # ------------------------------------------------------------- 12. Dragon (dragon)
    {"id": "dragon", "key": "Dragon", "year": 0, "rank": 12,
     "name": "Dragon", "driver": "",
     "note": "FELD's custom dragon body (2018CustomDragon)."},

    # ---------------------------------------------------- 13. Soldier Fortune (soldier)
    {"id": "soldierfortune", "key": "SoldierFortune2015", "year": 2015, "rank": 13,
     "name": "Soldier Fortune", "driver": "",
     "note": "The 2015 Custom Military Truck - Soldier Fortune's armoured truck body (grille guard, "
             "turret, LED bar). The pack ships the 2015 paint and the 2016 Black Ops edition."},

    # ------------------------------------------------- 14. Bakugan Dragonoid (dragonoid)
    {"id": "bakugandragonoid", "key": "BakuganDragonoid2019", "year": 2019, "rank": 14,
     "name": "Bakugan Dragonoid", "driver": "",
     "note": "The 2019 Custom Dragonoid - the armoured robot-dragon body. The pack also carries "
             "the 2023 Neon paint; this is the 2019 original."},

    # ---------------------------------------------------- 15. Mohawk Warrior (mohawk)
    {"id": "mohawkwarrior", "key": "GreatClipsMohawkWarrior2016", "year": 2016, "rank": 15,
     "name": "Mohawk Warrior", "driver": "",
     "note": "Mohawk Warrior on the 2008 Cadillac Escalade body (the Escalade shell with the "
             "mohawk hair fitting). The pack's own label carries the sponsor, Great Clips."},

    # ------------------------------------------------------- 16. EarthShaker (earthshaker)
    {"id": "earthshaker", "key": "EarthShaker2017", "year": 2017, "rank": 16,
     "name": "EarthShaker", "driver": "",
     "note": "The 2017 Custom Dump Truck - EarthShaker's tipping dump body. The pack ships the "
             "2017 paint and the 2023 Neon; this is the 2017 original."},

    # -------------------------------------------------------- 17. KnuckleHead (knucklehead)
    {"id": "knucklehead", "key": "Knucklehead2015", "year": 2015, "rank": 17,
     "name": "KnuckleHead", "driver": "",
     "note": "The 2015 Custom Skull - a giant skull with chrome teeth. The pack's single paint."},

    # ----------------------------------------------------- 18. Pirate's Curse (pirate)
    {"id": "piratescurse", "key": "PiratesCurse", "year": 0, "rank": 18,
     "name": "Pirate's Curse", "driver": "",
     "note": "The 2016 Custom Pirate - the pirate-ship skull body. The pack's label gives no year "
             "or driver for it, so neither is claimed."},

    # -------------------------------------------------- 19. Tasmanian Devil (taz)
    {"id": "tasmaniandevil", "key": "TasmanianDevil", "year": 0, "rank": 19,
     "name": "Tasmanian Devil", "driver": "",
     "note": "The 2005 Custom TAZ - the Looney Tunes character as a body. The pack ships the "
             "Tasmanian Devil and the newer TAZ paint."},

    # ------------------------------------------------------ 20. Velociraptor (velociraptor)
    {"id": "velociraptor", "key": "Velociraptor2023DOlfert", "year": 2023, "rank": 20,
     "name": "Velociraptor", "driver": "D. Olfert",
     "note": "The 2022 Custom Velociraptor. Three driver paints ship in the pack; this is the "
             "2023 D. Olfert one."},

    # --------------------------------------------------- 21. Alien Invasion (ufo)
    {"id": "alieninvasion", "key": "AlienInvasion2016", "year": 2016, "rank": 21,
     "name": "Alien Invasion", "driver": "",
     "note": "The 2016 Custom UFO - a flying saucer with a glass dome and LED strips around the "
             "rim. The pack's single livery atlas."},

    # -------------------------------------------------------- 22. Spider-Man (spider)
    {"id": "spiderman", "key": "SpiderMan2023", "year": 2023, "rank": 22,
     "name": "Spider-Man", "driver": "",
     "note": "The 2023 Custom Spider - Spider-Man's webbed body. The pack's single paint."},

    # ----------------------------------------------- 23. Lucas Oil Stabilizer (peterbilt)
    {"id": "peterbilt", "key": "LucasOilStabilizer2026", "year": 2026, "rank": 23,
     "name": "Lucas Oil Stabilizer", "driver": "",
     "note": "The 2022 Custom Peterbilt - a long-nose semi tractor with sleeper and twin stacks. "
             "The pack's own label gives the year but names no driver, so none is claimed."},

    # ---------------------------------------------------- 24. JCB Digatron (backhoe)
    {"id": "digatron", "key": "Digatron", "year": 2025, "rank": 24,
     "name": "JCB Digatron", "driver": "",
     "note": "The 2024 Custom Backhoe - the construction machine, not a pickup. Baked into the "
             "shared backhoe body."},

    # -------------------------------------------- 25. Classroom Crusher (schoolbus)
    {"id": "schoolbus", "key": "ClassroomCrusher", "year": 2025, "rank": 25,
     "name": "Classroom Crusher", "driver": "",
     "note": "The 2025 Custom School Bus - the pack's only school bus and its only livery."},
    # ------------------------------------------------- 26 Avenger (belair) - CRC chassis pack
    {"id": "avenger", "key": "Avenger", "year": 0, "rank": 26,
     "name": "Avenger", "driver": "",
     "note": "Avenger on the CRC pack's 1957 Chevy Bel Air. The pack ships 45 Avenger paints for "
             "this body (World Finals 7/12/13/21/22, USA, All Out, Christmas, Hagerstown, Spider, "
             "Rusted); this is the plain Avenger one. New silhouette: the roster had no 50s car."},

    # --------------------------------------------- 27 Hot Wheels (f250) - Willman chassis pack
    {"id": "hotwheels", "key": "HotWheels2001", "year": 2001, "rank": 27,
     "name": "Hot Wheels", "driver": "",
     "note": "Hot Wheels on the Willman pack's 2002 Ford F-250 Super Duty. The pack ships eight "
             "more paints for it (Hotwheels 2002/2004/2006, High Roller 2001-2003, Bob & Tom "
             "95/101.5); this is the 2001 one. Willman chassis - front engine in the pack."},

    # --------------------------------------------------- 28 Brutus (k9) - CRC chassis pack
    {"id": "brutus", "key": "BrutusA", "year": 0, "rank": 28,
     "name": "Brutus", "driver": "",
     "note": "Brutus on the CRC pack's 2004 Custom K9 body. The pack also carries Brutus (2010), "
             "two Spike paints and a Brutus Wolf; this is the plain Brutus paint."},

    # ------------------------------------ 29 Monster Patrol (silverado) - Willman chassis pack
    {"id": "monsterpatrol", "key": "MonsterPatrol1993", "year": 1993, "rank": 29,
     "name": "Monster Patrol", "driver": "",
     "note": "Monster Patrol on the Willman pack's 1993 Chevy Silverado - the early-90s OBS pickup "
             "with its own light bar, mirrors and wing slots. The pack ships nine more paints for "
             "it (Monster Patrol 1994/1997 Shafer and Tom, Taurus 1992/1993/Black, NWO "
             "Debut/Spray Paint/World Finals 1). Willman chassis - front engine in the pack."},

    # =====================================================================================
    # 30..49: THE SECOND WAVE.  Appended after the 29 so ranks 1-29 do not move.  One entry per
    # GENUINELY DIFFERENT truck (the player's rule: "Take all trucks that are not like the
    # same") - every row is a body silhouette the garage did not have, and every one has paint
    # art of its own on disk (no blank shells: the three that a pack maps at its blank shared
    # base map - Sparkle Smash, N.E.A., Whiplash - pin their livery in FAMILIES instead).
    # `driver` is filled ONLY where the pack's own skin label names one: every label here is a
    # truck name, except Shell Shock'ed's "Debut D.Widner".
    {"id": "maxd", "key": "MaxD2016", "year": 2016, "rank": 30,
     "name": "Max-D", "driver": "",
     "note": "The Willman pack's 2000 Futuristic Spiked SUV: Max-D's own spiked body. Six paints "
             "ship for the slot (Max-D 2016, 10th Anniversary, 10th Chrome, RED, BLACK, and a "
             "MaxD2016Orange key with no art); this is Max-D 2016. Willman chassis - front "
             "engine in the pack."},

    {"id": "outlaw", "key": "Outlaw2011", "year": 2011, "rank": 31,
     "name": "Outlaw", "driver": "",
     "note": "The Willman pack's 1999 Ford F-350 - Outlaw's one-ton dually nose, a silhouette the "
             "garage did not have. Ten paints ship (Outlaw 2011-2019 + Commander 2014); this is "
             "Outlaw 2011. Willman chassis - front engine in the pack."},

    {"id": "bigfoot", "key": "Bigfoot19_RS", "year": 0, "rank": 32,
     "name": "Bigfoot", "driver": "",
     "note": "The 2020 Ford Raptor shell painted Bigfoot 19 (Racing Stripe) - the truck that "
             "started monster trucks, on a modern Raptor. The pack also paints it Gunkster, "
             "Race Ace and two Snake Bite liveries. The body's own material table points at the "
             "blank shared base map, so the base livery is pinned in FAMILIES."},

    {"id": "thor", "key": "Thor2023", "year": 2023, "rank": 33,
     "name": "Thor", "driver": "",
     "note": "The 2023 Custom Thor - a Thor head with cape panels, wing panels and the Mjolnir "
             "hammer on its own material. One paint (Thor 2023). Compiled Torque shape."},

    {"id": "panther", "key": "BlackPanther2023", "year": 2023, "rank": 34,
     "name": "Black Panther", "driver": "",
     "note": "The 2023 Custom Black Panther - 157 750 triangles of panther bodywork over five "
             "panels. One paint (Black Panther 2023), which is the body's own colour map. "
             "Compiled Torque shape."},

    {"id": "ironman", "key": "IronMan2023", "year": 2023, "rank": 35,
     "name": "Iron Man", "driver": "",
     "note": "The 2023 Custom Iron Man - the armoured suit, red and gold, with separate plastics "
             "and light slots. One paint (Iron Man 2023). Compiled Torque shape."},

    {"id": "sparkle", "key": "SparkleSmash2024", "year": 2024, "rank": 36,
     "name": "Sparkle Smash", "driver": "",
     "note": "The 2023 Custom Unicorn - Sparkle Smash: mane, horn, ears and tail are separate "
             "parts, and the livery paints TWO atlases (the body and its misc trim), so the row "
             "carries a skinsByMaterial pair. Eight paints ship; this is Sparkle Smash 2024, "
             "pinned in FAMILIES because the pack maps both slots at the blank shared base map."},

    {"id": "bluethunder", "key": "BlueThunder2014", "year": 2014, "rank": 37,
     "name": "Blue Thunder", "driver": "",
     "note": "The 2008 Ford F-150 - Blue Thunder's body. The pack paints some 54 liveries onto "
             "this one shell (Blue Thunder 2014/2016/2022, Madusa, Superman, Metal Mulisha, "
             "Monster Energy, Nitro Circus, the military ones); this is Blue Thunder 2014. Only "
             "the body .dae is used - the folder's _BaileyAddons.dae is a separate add-on shell."},

    {"id": "wreckingcrew", "key": "WreckingCrew", "year": 0, "rank": 38,
     "name": "Wrecking Crew", "driver": "",
     "note": "The CRC pack's 2002 Chevy S-10 - Wrecking Crew's compact pickup (double-shelled, so "
             "the outer skin is backface-culled against its inner liner). Fourteen paints ship "
             "for the slot (Rage A-D, Avenger's, Spike's, Brutus's); this is Wrecking Crew."},

    {"id": "nea", "key": "NEAPolice2014", "year": 2014, "rank": 39,
     "name": "N.E.A.", "driver": "",
     "note": "The 2014 Custom Police Helmet - N.E.A.'s riot helmet (13 538 triangles: dome, "
             "visor, hood, LED strips). Both of the pack's presets point the body slot at the "
             "blank shared base map, so the livery is pinned to the pack's own NEA Blue art."},

    {"id": "whiplash", "key": "Whiplash2018", "year": 2018, "rank": 40,
     "name": "Whiplash", "driver": "",
     "note": "The 1941 Willys - the FELD Whiplash flat-fender Jeep pickup, a body of its own "
             "next to the 1948/1951 panel vans the Willys shapes carry. The pack's presets point "
             "at the blank shared base map, so the livery is pinned to its Whiplash art."},

    {"id": "tmnt", "key": "TMNT", "year": 0, "rank": 41,
     "name": "Teenage Mutant Ninja Turtles", "driver": "",
     "note": "The Willman pack's 2003 Custom Turtle - the Ninja Turtles body (a turtle shell with "
             "its own hood, roof, cab and shell parts). Four paints ship (one per turtle); this "
             "is the plain TMNT one. Willman chassis - front engine in the pack."},

    {"id": "shellshocked", "key": "ShellShockedDebut", "year": 0, "rank": 42,
     "name": "Shell Shocked", "driver": "D. Widner",
     "note": "The 2025 Custom Turtle - Shell Shocked's armoured turtle. The pack's own skin "
             "label for this paint is \"Shell Shock'ed (Debut D.Widner)\", so the driver is "
             "credited from the pack rather than guessed. The chassis support bar the shape "
             "carries is dropped in FAMILIES so it cannot move the body anchor."},

    {"id": "sniper", "key": "Sniper", "year": 0, "rank": 43,
     "name": "Sniper", "driver": "",
     "note": "The Willman pack's 2001 Chevy Silverado - Sniper's body, a later Silverado "
             "generation than the OBS Monster Patrol. Three paints ship (Sniper, Sniper Late, "
             "Incinirator); this is the early Sniper one. Willman chassis - front engine in the "
             "pack."},

    {"id": "bearfoot", "key": "BearFoot", "year": 0, "rank": 44,
     "name": "Bear Foot", "driver": "",
     "note": "The Willman pack's 2005 Ford F-150 - Bear Foot, an F-150 generation the garage did "
             "not have. Three paints ship (El Oso Loco, Bear Foot, Texas Stomper); this is Bear "
             "Foot. Willman chassis - front engine in the pack."},

    {"id": "firestorm", "key": "HWFS2012", "year": 2012, "rank": 45,
     "name": "Team Hot Wheels Firestorm", "driver": "",
     "note": "The Willman pack's 2012 Ford F-150 Hot Wheels Firestorm - Team Hot Wheels' "
             "fire-breathing F-150, one paint (the pack calls it the \"2012 F-150 Hot Wheels "
             "Firestorm Fiberglass Body\"). A second Hot Wheels card on a different body. Willman "
             "chassis - front engine in the pack."},

    {"id": "equalizer", "key": "Equalizer", "year": 0, "rank": 46,
     "name": "Equalizer", "driver": "",
     "note": "The Willman pack's 1998 Chevy Silverado - Equalizer, one paint. Its panels ship "
             "unwelded (~1.6 vertices per triangle), so the weld runs before anything else "
             "touches the mesh. Willman chassis - front engine in the pack."},

    {"id": "wreckdeck", "key": "TechDeckWreckDeck", "year": 0, "rank": 47,
     "name": "Wreck Deck", "driver": "",
     "note": "The 2025 Custom Skateboard - the Tech Deck Wreck Deck body: the deck and its "
             "Extras trim on two atlases (a skinsByMaterial pair). One paint, no driver named by "
             "the pack. The skateboard's own truck hardware is dropped in FAMILIES: it hangs "
             "0.26 m under the deck and would lift the whole body off its datum."},

    {"id": "axe", "key": "Axe", "year": 0, "rank": 48,
     "name": "Axe", "driver": "",
     "note": "The CRC pack's 1941 Willys - Axe's flat-fender Jeep pickup. Two paints are "
             "registered for the slot but only the Axe one has art on disk."},

    {"id": "nomad", "key": "BeamMonstersNomad", "year": 0, "rank": 49,
     "name": "Beam-Monsters Nomad", "driver": "",
     "note": "The CRC pack's 1957 Chevy Nomad - the pack's own Beam-Monsters house livery on a 50s "
             "wagon shell the garage had no silhouette for. Three of its four registered paints "
             "have art; the other two are Avenger's own Nomad paints."},

    # ---------------------------------------------------------------- THE CAREER PLAIN SHELLS
    #
    # NOT garage trucks: these four are the unpainted mid-grey shells a career run starts on
    # (src/careerData.ts START_BODIES, mirrored by FALLBACK_TRUCKS in src/trucks.ts and
    # src/garage.ts).  They are listed HERE, after the 49 ranked trucks, because the catalog pass
    # prunes every row and every JPEG no ROSTER entry references - without these specs a
    # `catalog` run (or any `<family>` run, which ends in a soft catalog pass) deleted all four
    # rows and their skins, and the career's start bodies vanished until they were restored by
    # hand.
    #
    # What makes them different from a pack truck, and what `blank` tells the writer:
    #   * they have no pack livery, so no `key` and nothing to look up in the livery manifest -
    #     their art is a generated flat mid-grey sheet that lives only in public/assets/tex/skins/
    #     (publish_skins keeps that file, stamps its hash, and skips the fingerprint/dedupe pass);
    #   * their `family` is named in the spec, because there is no livery record to carry it;
    #   * `familyName` is the BODY class, not the family's label: the four families these bodies
    #     belong to are shared with a named truck, so their label is that truck's name (Grave
    #     Digger the Legend, Son-uva Digger, Lucas Oil Stabilizer, KnuckleHead) and calling a
    #     plain grey shell that in the career UI would be a lie;
    #   * NO `rank`.  build_catalog omits the field for them, so they sort after the ranked 49
    #     and the garage list (which renders the catalog in order) never shows them as a truck to
    #     buy - they are only reachable through the career / the debug override.
    {"id": "blankpanel", "blank": True, "family": "ford", "familyName": "1951 Ford Panel Van",
     "name": "Plain Panel Van (1951 Ford)", "driver": "",
     "note": "A blank, unpainted independent shell: the 1951 Ford Panel Van body with a generated "
             "flat mid-grey livery. Career-mode start body. Same shared GLB as Grave Digger the "
             "Legend."},

    {"id": "blankwillys", "blank": True, "family": "willys", "familyName": "1948 Willys Panel Van",
     "name": "Plain Panel Van (1948 Willys)", "driver": "",
     "note": "A blank, unpainted independent shell: the 1948 Willys Panel Van body with a "
             "generated flat mid-grey livery. Career-mode start body. Same shared GLB as "
             "Son-uva Digger."},

    {"id": "blankpeterbilt", "blank": True, "family": "peterbilt", "familyName": "2022 Custom Peterbilt",
     "name": "Plain Long-Nose (Peterbilt)", "driver": "",
     "note": "A blank, unpainted independent shell: the 2022 Custom Peterbilt long-nose with a "
             "generated flat mid-grey livery. Career-mode start body. Same shared GLB as the "
             "Lucas Oil Stabilizer."},

    {"id": "blankskull", "blank": True, "family": "knucklehead", "familyName": "2015 Custom Skull",
     "name": "Plain Skull Shell", "driver": "",
     "note": "A blank, unpainted independent shell: the 2015 Custom Skull body with a generated "
             "flat mid-grey livery. Career-mode start body. Same shared GLB as KnuckleHead."},
]


# Near-duplicate detection.  Liveries are compared on a 256x256 RGB box-average (4 px blocks of
# the 1024 px sheet we ship), so "identical" means identical as rendered.  A 256 grid is the
# finest that still fits a manifest: it is needed because a driver's name repainted on the door
# is only ~0.15 % of the sheet (measured: Grave Digger 38 M.Cody 2026 vs 42 A.Anderson 2026
# differ in 1 439 of 1 048 576 pixels), which a 32 or 96 grid averages away completely.
# The test is two-part: the painted bytes must be the same (pxSha over the grid) or the grids may
# differ in at most DUP_CELL_MAX cells (0.012 %) with a negligible mean.  Both numbers are
# printed for every drop and for the closest pair that survives, so the threshold is a
# measurement rather than a guess.
FP_SIZE = 256
DUP_CELL_TOL = 0.06          # a cell "differs" above this (15/255 per channel)
DUP_CELL_MAX = 8             # cells that may still differ and it is the same paint
DUP_MEAN_ABS = 0.0015        # ...and the mean |channel difference| has to be this small too


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------
def norm(s):
    return re.sub(r"[^a-z0-9]", "", s.lower())


def load_json_tolerant(path):
    """BeamNG's *.materials.json is JSON-with-comments and trailing commas."""
    txt = open(path, encoding="utf-8", errors="replace").read()
    txt = re.sub(r"/\*.*?\*/", "", txt, flags=re.S)
    txt = re.sub(r"//[^\n]*", "", txt)
    txt = re.sub(r",(\s*[}\]])", r"\1", txt)
    return json.loads(txt)


SLOTS = (("base", "baseColorMap"), ("normal", "normalMap"),
         ("rough", "roughnessMap"), ("metal", "metallicMap"))


def material_tables(bodydir):
    """material name -> {slot: basename} from every *.materials*.json in the folder."""
    table, factors = {}, {}
    for jf in sorted(glob.glob(os.path.join(bodydir, "*.json"))):
        if "materials" not in os.path.basename(jf).lower():
            continue
        try:
            data = load_json_tolerant(jf)
        except Exception:
            continue
        if not isinstance(data, dict):
            continue
        for key, val in data.items():
            if not isinstance(val, dict):
                continue
            mat = key.split(".")[0]                       # "BM_Body_X.skin_Y.Z" -> "BM_Body_X"
            stage = (val.get("Stages") or [{}])[0] or {}
            ent = table.setdefault(mat, {})
            for slot, field in SLOTS:
                ref = stage.get(field)
                if ref and slot not in ent:
                    ent[slot] = os.path.basename(str(ref).replace("\\", "/"))
            fac = factors.setdefault(mat, {})
            for fld in ("metallicFactor", "roughnessFactor"):
                v = stage.get(fld)
                if isinstance(v, (int, float)) and fld not in fac:
                    fac[fld] = float(v)
    return table, factors


def find_colour_by_name(matname, colour_files, suffix=r"\.color\.dds$"):
    """Last-resort match: material name -> a *_b.color.dds / *.color.dds in the folder."""
    n = norm(matname)
    stems = [n, re.sub(r"on$", "", n), re.sub(r"dot$", "", n)]
    best, best_score = None, 0
    for f in colour_files:
        stem = norm(re.sub(suffix, "", f, flags=re.I))
        for cand in stems:
            if not cand or not stem:
                continue
            score = 0
            if stem == cand:
                score = 1000
            elif stem.startswith(cand) or cand.startswith(stem):
                score = min(len(stem), len(cand))
            elif cand in stem or stem in cand:
                score = min(len(stem), len(cand)) * 0.5
            if score > best_score:
                best, best_score = f, score
    return best if best_score >= 8 else None


def sha1_file(path, n=None):
    h = hashlib.sha1()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()[:n] if n else h.hexdigest()


# ---------------------------------------------------------------------------
# Livery discovery — the pack's own tables, nothing guessed
# ---------------------------------------------------------------------------
def jbeam_skin_names(bodydir):
    """globalSkin -> the pack's display name for that livery.

    Every livery is a `"BM_Skin_X": { "information": { "name": "…" }, "globalSkin": "X",
    "slotType": "skin_<Body>" }` block, and that `name` is the label the pack's own menu
    shows ("Grave Digger 42 (2026 A.Anderson)", "Megalodon (2022 A.Sanford)"), so it is used
    verbatim rather than parsed out of a filename.
    """
    out = {}
    for jf in sorted(glob.glob(os.path.join(bodydir, "*.jbeam"))):
        txt = open(jf, encoding="utf-8", errors="replace").read()
        for m in re.finditer(r'"([A-Za-z0-9_.\-]+)"\s*:\s*\{', txt):
            key = m.group(1)
            i = m.end() - 1
            depth, end = 0, None
            for j in range(i, min(len(txt), i + 60000)):
                c = txt[j]
                if c == "{":
                    depth += 1
                elif c == "}":
                    depth -= 1
                    if depth == 0:
                        end = j
                        break
            if end is None:
                continue
            blk = txt[i:end + 1]
            nm = re.search(r'"name"\s*:\s*"([^"]*)"', blk)
            gs = re.search(r'"globalSkin"\s*:\s*"([^"]*)"', blk)
            slot = re.search(r'"slotType"\s*:\s*"([^"]*)"', blk)
            if not (nm and gs and slot):
                continue
            if not slot.group(1).lower().startswith("skin_"):
                continue
            out[gs.group(1)] = {"name": nm.group(1), "jbeamKey": key, "slot": slot.group(1)}
    return out


def skin_presets(bodydir):
    """preset -> {material: colour-map basename} from the pack's skin.materials*.json."""
    presets = {}
    for jf in sorted(glob.glob(os.path.join(bodydir, "*.json"))):
        base = os.path.basename(jf).lower()
        if "materials" not in base or base.startswith("main"):
            continue
        try:
            data = load_json_tolerant(jf)
        except Exception:
            continue
        if not isinstance(data, dict):
            continue
        for key, val in data.items():
            if not isinstance(val, dict) or ".skin_" not in key:
                continue
            mat = key.split(".")[0]
            preset = key.split(".")[-1]
            stage = (val.get("Stages") or [{}])[0] or {}
            ref = stage.get("baseColorMap")
            if not ref:
                continue
            presets.setdefault(preset, {})[mat] = os.path.basename(str(ref).replace("\\", "/"))
    return presets


def derive_name(preset):
    """Fallback display name from a preset id ("GraveDigger39_CSaucier2024")."""
    m = re.match(r"^([A-Za-z]+?)(\d+)_(.*)$", preset)
    if m:
        return "%s %s (%s)" % (m.group(1), m.group(2), m.group(3))
    return re.sub(r"(?<=[a-z])(?=[A-Z])", " ", preset)


def discover_liveries():
    """Every livery the pack ships, one entry per distinct set of colour maps.

    Returns {globalSkin key: {key, family, dir, name, presets, origin, materials}} where
    `materials` maps a body material slot to its colour-map .dds (relative to BODIES).
    Two sources, both the pack's own: the skin presets in skin.materials*.json (its
    authoritative material -> colour map table), and livery art on disk that no preset
    registers (the Dragon Fire art ships with a jbeam block but no preset).
    """
    out = {}
    for fam in FAMILIES:
        bodydir = fam_path(fam, fam["dir"])
        if not os.path.isdir(bodydir):
            continue
        if fam.get("pack"):
            # A chassis pack names its paint in its own skin table, keyed by the body SLOT the
            # pack hangs it off and the globalSkin the texture file is named after.  The texture
            # paths are absolute, so source_path() passes them through untouched.
            for sk in pack_skin_table(fam["pack"]):
                if sk["slot"] != fam["slot"] or not sk["exists"] or sk["key"] in out:
                    continue
                out[sk["key"]] = {
                    "key": sk["key"], "family": fam["id"], "dir": fam["dir"], "name": sk["name"],
                    "presets": [], "origin": "packskin",
                    "materials": {fam["mainMat"]: sk["texture"]},
                }
            continue
        skin_mats = set(fam["skinMats"])
        # Material-name CASE: a pack's skin table spells a slot the other way round from the
        # compiled shape (Sparkle Smash's second atlas is BM_Body_2023CustomUnicorn_misc in
        # skin.materials.json and BM_Body_2023CustomUnicorn_Misc in the .dts), and an exact
        # compare silently dropped that atlas.  Match case-insensitively and keep the family's
        # own spelling in the result, since that is what the GLB's material is called.
        skin_by_low = {m.lower(): m for m in skin_mats}
        names = jbeam_skin_names(bodydir)
        presets = skin_presets(bodydir)
        on_disk = set(os.listdir(bodydir))
        # BeamNG is case-insensitive: a preset can name "BM_Skin_X_b.color.dds" while the file
        # on disk is "BM_skin_X_b.color.dds".  Resolve every reference to the real spelling.
        by_lower = {f.lower(): f for f in on_disk}

        by_sig = {}
        for preset, mats in presets.items():
            sel = {}
            for m, f in mats.items():
                canon = skin_by_low.get(m.lower())
                if canon is None:
                    continue
                real = by_lower.get(f.lower())
                if real:
                    sel[canon] = real
            if not sel:
                continue
            sig = tuple(sorted(sel.values()))
            rec = by_sig.setdefault(sig, {"materials": sel, "presets": []})
            rec["presets"].append(preset)

        for sig, rec in by_sig.items():
            sel = rec["materials"]
            if any(f not in on_disk for f in sel.values()):
                continue
            key, name = None, None
            for preset in rec["presets"]:
                if preset in names and name is None:
                    name, key = names[preset]["name"], preset
            if key is None:
                key = rec["presets"][0]
                name = derive_name(key)
            out.setdefault(key, {
                "key": key, "family": fam["id"], "dir": fam["dir"], "name": name,
                "presets": list(rec["presets"]), "origin": "preset",
                "materials": {m: "%s/%s" % (fam["dir"], f) for m, f in sel.items()},
            })

        # livery art on disk that no preset registers
        used = set()
        for rec in out.values():
            if rec["dir"] == fam["dir"]:
                used.update(os.path.basename(v) for v in rec["materials"].values())
        for f in sorted(on_disk):
            low = f.lower()
            if not (low.endswith("_b.color.dds") or low.endswith(".color.dds")):
                continue
            if f in used or re.match(r"^bm_body_", low):
                continue            # the body's own base / lens / lights colour maps
            stem = re.sub(r"\.color\.dds$", "", f, flags=re.I)
            stem = re.sub(r"^bm_skin_", "", stem, flags=re.I)
            # The pack names its base maps both "..._b.color.dds" and "..._B.color.dds" (the
            # 2023 Custom Robot Dinosaur's ThunderROARus art is the capital-B kind), and the
            # trailing _b is a base-map marker, not part of the livery's name: without this the
            # stem ends "_B" and no globalSkin matches it ("ThunderROARus" was undiscoverable).
            stem = re.sub(r"_[bB]$", "", stem)
            cand = None
            for g in names:
                if stem == g or stem.endswith("_" + g) or stem.endswith(g):
                    if cand is None or len(g) > len(cand):
                        cand = g
            if cand is None or cand in out:
                continue
            out[cand] = {
                "key": cand, "family": fam["id"], "dir": fam["dir"],
                "name": names[cand]["name"], "presets": [], "origin": "art",
                "materials": {fam["mainMat"]: "%s/%s" % (fam["dir"], f)},
            }

        # A family can PIN its livery outright (fam["livery"]) when neither route above finds the
        # right art: Spider-Man's preset points at the body's blank base map and its real
        # BM_Skin_SpiderMan2023.dds carries no ".color" suffix for the art pass.
        ov = fam.get("livery")
        if ov:
            key = ov["key"]
            out[key] = {
                "key": key, "family": fam["id"], "dir": fam["dir"],
                "name": names.get(key, {}).get("name", derive_name(key)),
                "presets": [], "origin": "override",
                "materials": {m: "%s/%s" % (fam["dir"], f) for m, f in ov["materials"].items()},
            }
    return out


# ---------------------------------------------------------------------------
# GLB inspection (used for verification, works without Blender)
# ---------------------------------------------------------------------------
def glb_report(path):
    with open(path, "rb") as fh:
        data = fh.read()
    magic, version, total = struct.unpack("<4sII", data[:12])
    assert magic == b"glTF", "not a GLB"
    off, js, binlen = 12, None, 0
    while off < total:
        clen, ctype = struct.unpack("<I4s", data[off:off + 8])
        chunk = data[off + 8:off + 8 + clen]
        if ctype == b"JSON":
            js = json.loads(chunk.decode("utf-8"))
        elif ctype.startswith(b"BIN"):
            binlen = clen
        off += 8 + clen + ((4 - clen % 4) % 4 if clen % 4 else 0)
    accessors = js.get("accessors", [])
    tris, verts = 0, 0
    mn, mx = [1e30] * 3, [-1e30] * 3
    for mesh in js.get("meshes", []):
        for prim in mesh.get("primitives", []):
            pos = prim.get("attributes", {}).get("POSITION")
            if pos is not None:
                a = accessors[pos]
                verts += a.get("count", 0)
                for i in range(3):
                    if "min" in a:
                        mn[i] = min(mn[i], a["min"][i])
                        mx[i] = max(mx[i], a["max"][i])
            if "indices" in prim:
                tris += accessors[prim["indices"]].get("count", 0) // 3
            elif pos is not None:
                tris += accessors[pos].get("count", 0) // 3
    imgs = []
    for im in js.get("images", []):
        bv = js.get("bufferViews", [])[im["bufferView"]] if "bufferView" in im else {}
        imgs.append({"name": im.get("name"), "mime": im.get("mimeType"),
                     "bytes": bv.get("byteLength", 0)})
    return {
        "tris": tris,
        "verts": verts,
        "materials": [{"name": m.get("name"),
                       "alphaMode": m.get("alphaMode", "OPAQUE"),
                       "doubleSided": m.get("doubleSided", False),
                       "hasBaseTex": "baseColorTexture" in m.get("pbrMetallicRoughness", {}),
                       "hasNormalTex": "normalTexture" in m}
                      for m in js.get("materials", [])],
        "images": imgs,
        "bbox": {"min": [round(v, 4) for v in mn], "max": [round(v, 4) for v in mx]},
        "bytes": len(data),
        "binBytes": binlen,
    }


# ---------------------------------------------------------------------------
# Blender side — body export
# ---------------------------------------------------------------------------
def rebuild_materials(family, bodydir, skin_path, report):
    table, factors = material_tables(bodydir)
    # material name -> absolute path of the livery atlas painted onto it.  Most families ship
    # one skin for the main body material; a custom body can ship several (Scooby-Doo! paints
    # the dog body and its tail from two atlases).
    skins = {}
    for mat, rel in (family.get("skins") or {}).items():
        skins[mat] = source_path(rel)
    if skin_path:
        skins.setdefault(family["mainMat"], skin_path)
    files = {f.lower(): f for f in os.listdir(bodydir)}
    colour_files = [f for f in os.listdir(bodydir)
                    if f.lower().endswith(".color.dds") or re.search(r"_b\.color\.dds$", f, re.I)]
    normal_files = [f for f in os.listdir(bodydir) if f.lower().endswith(".normal.dds")]
    loaded = {}

    def img(fname, srgb):
        path = os.path.join(bodydir, fname)
        if path in loaded:
            return loaded[path]
        im = bpy.data.images.load(path, check_existing=True)
        im.colorspace_settings.name = "sRGB" if srgb else "Non-Color"
        loaded[path] = im
        return im

    for mat in list(bpy.data.materials):
        base = re.sub(r"\.\d+$", "", mat.name)
        low = base.lower()
        slot = {"mat": base}
        mat.use_nodes = True
        nt = mat.node_tree
        nt.nodes.clear()
        out = nt.nodes.new("ShaderNodeOutputMaterial")
        out.location = (320, 0)
        bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
        bsdf.location = (0, 0)
        nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])

        # --- windows / lexan: opaque dark glass, never alpha-blended -------------
        if "lexan" in low or ("glass" in low and "fiberglass" not in low):
            dark = 0.012 if "black" in low else 0.03
            bsdf.inputs["Base Color"].default_value = (dark * 0.6, dark * 0.8, dark, 1.0)
            bsdf.inputs["Roughness"].default_value = 0.08
            bsdf.inputs["Metallic"].default_value = 0.35
            slot["mode"] = "glass"
            report["materials"].append(slot)
            continue

        entry = table.get(base, {})
        colour = None
        if base in skins:
            colour = skins[base]                        # livery overrides the body colour map
            slot["mode"] = "skin"
        else:
            cand = entry.get("base")
            if cand and cand.lower() in files:
                colour = os.path.join(bodydir, files[cand.lower()])
                slot["mode"] = "json"
            else:
                cand = find_colour_by_name(base, colour_files)
                if cand:
                    colour = os.path.join(bodydir, cand)
                    slot["mode"] = "name"

        nrm = entry.get("normal")
        nrm = os.path.join(bodydir, files[nrm.lower()]) if nrm and nrm.lower() in files else None
        if nrm is None:
            cand_n = find_colour_by_name(base, normal_files, suffix=r"\.normal\.dds$")
            if cand_n:
                nrm = os.path.join(bodydir, cand_n)
                slot["normal_mode"] = "name"

        bsdf.inputs["Metallic"].default_value = 0.15
        bsdf.inputs["Roughness"].default_value = 0.45
        if "chassis" in low or "chrome" in low or "bolt" in low:
            bsdf.inputs["Metallic"].default_value = 0.85
            bsdf.inputs["Roughness"].default_value = 0.32
        elif "fiberglass" in low:
            bsdf.inputs["Metallic"].default_value = 0.05
            bsdf.inputs["Roughness"].default_value = 0.3

        if colour:
            tex = nt.nodes.new("ShaderNodeTexImage")
            tex.location = (-420, 120)
            tex.image = img(os.path.basename(colour), True) if os.path.dirname(colour) == bodydir \
                else _load_abs(colour, True, loaded)
            nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
            slot["base"] = os.path.basename(colour)
        else:
            bsdf.inputs["Base Color"].default_value = (0.09, 0.09, 0.10, 1.0)
            slot["base"] = None

        if nrm:
            ntex = nt.nodes.new("ShaderNodeTexImage")
            ntex.location = (-620, -260)
            ntex.image = img(os.path.basename(nrm), False)
            nmap = nt.nodes.new("ShaderNodeNormalMap")
            nmap.location = (-260, -260)
            nt.links.new(ntex.outputs["Color"], nmap.inputs["Color"])
            nt.links.new(nmap.outputs["Normal"], bsdf.inputs["Normal"])
            slot["normal"] = os.path.basename(nrm)

        # guarantee opaque: alpha untouched and fully closed
        for sock in ("Alpha",):
            if sock in bsdf.inputs:
                bsdf.inputs[sock].default_value = 1.0
        mat.use_backface_culling = False
        report["materials"].append(slot)


def _load_abs(path, srgb, loaded):
    if path in loaded:
        return loaded[path]
    im = bpy.data.images.load(path, check_existing=True)
    im.colorspace_settings.name = "sRGB" if srgb else "Non-Color"
    loaded[path] = im
    return im


# ---------------------------------------------------------------------------
# z-fight: the Beam-Monsters "two-sided shell"
#
# Every BM body is authored as ONE surface stored TWICE in the same mesh: a painted outer face
# (BM_Body_*, normals out) and an inner liner (BM_Fiberglass, normals in), coincident to
# < 0.2 mm.  Exported double-sided (which is what `use_backface_culling = False` produces) the
# GPU rasterises both in the same pixels at the same depth and the winner flips per pixel — the
# salt-and-pepper z-fighting on the whole body.
#
# Backface culling kills it exactly: from outside only the painted face survives, from inside
# only the liner.  Nothing is deleted, no geometry is moved.  The `mjTwoSidedShell` custom
# property rides the glTF `extras` into material.userData so the runtime can re-assert
# THREE.FrontSide (src/trucks.ts and src/garage.ts force DoubleSide on everything).
# ---------------------------------------------------------------------------
SHELL_AREA_TOL = 0.15             # |areaA - areaB| / max(areaA, areaB): prefilter only
SHELL_COVER = 0.60                # >=60 % of one slot's area must LIE ON the other's surface
SHELL_DOT = -0.5                  # ...and face the other way (a twin, not a copy)
SHELL_GRID = 0.06                 # metres: lookup cell for the coincidence sample
SHELL_SAMPLES = 2500              # triangles sampled per slot pair
SHELL_PUSH = 0.0015               # metres: extra liner setback, only when it cannot be seen


def _mesh_tri_arrays(me):
    """Per-triangle positions, area, unit normal and material slot of a Blender mesh."""
    import numpy as np
    me.calc_loop_triangles()
    lt = me.loop_triangles
    n = len(lt)
    if n == 0:
        return None
    co = np.empty(len(me.vertices) * 3, dtype=np.float64)
    me.vertices.foreach_get("co", co)
    co = co.reshape(-1, 3)
    idx = np.empty(n * 3, dtype=np.int32)
    lt.foreach_get("vertices", idx)
    idx = idx.reshape(-1, 3)
    mi = np.empty(n, dtype=np.int32)
    lt.foreach_get("material_index", mi)
    tri = co[idx]
    cr = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    ln = np.linalg.norm(cr, axis=1)
    return co, tri, ln * 0.5, cr / np.maximum(ln, 1e-15)[:, None], mi, idx


def _base_mat_name(mat):
    return re.sub(r"\.\d+$", "", mat.name) if mat is not None else ""


def _cell_grid(tri, cell):
    """triangle -> the grid cells its AABB touches."""
    import numpy as np
    lo = np.floor(tri.min(axis=1) / cell).astype(np.int64)
    hi = np.floor(tri.max(axis=1) / cell).astype(np.int64)
    g = {}
    for k in range(len(tri)):
        for x in range(lo[k, 0], hi[k, 0] + 1):
            for y in range(lo[k, 1], hi[k, 1] + 1):
                for z in range(lo[k, 2], hi[k, 2] + 1):
                    g.setdefault((x, y, z), []).append(k)
    return g


def _lies_on(tri_a, nrm_a, area_a, tri_b, nrm_b, grid_b):
    """How much of A lies on B's surface, and the mean normal dot of the matching faces.

    Samples the centroid of a strided subset of A's triangles, finds a B triangle in the same
    grid cell whose plane is within SHELL_COVER of the point and whose barycentric span contains
    it.  Returns (covered_fraction, area_weighted_mean_normal_dot).
    """
    import numpy as np
    n = len(tri_a)
    if n == 0 or not grid_b:
        return 0.0, 0.0
    step = max(1, n // SHELL_SAMPLES)
    idx = range(0, n, step)
    sampled = float(area_a[::step].sum())
    if sampled <= 1e-9:
        return 0.0, 0.0
    hit_area = 0.0
    dotsum = 0.0
    for k in idx:
        p = tri_a[k].mean(axis=0)
        cc = tuple(np.floor(p / SHELL_GRID).astype(np.int64))
        for cand in grid_b.get(cc, ()):
            tb = tri_b[cand]
            nb = nrm_b[cand]
            if abs(float(np.dot(p - tb[0], nb))) > SHELL_PUSH + 4e-4:
                continue
            v0 = tb[1] - tb[0]
            v1 = tb[2] - tb[0]
            v2 = p - tb[0]
            d00 = float(v0 @ v0); d01 = float(v0 @ v1); d11 = float(v1 @ v1)
            d20 = float(v2 @ v0); d21 = float(v2 @ v1)
            den = d00 * d11 - d01 * d01
            if abs(den) < 1e-18:
                continue
            v = (d11 * d20 - d01 * d21) / den
            w = (d00 * d21 - d01 * d20) / den
            if v < -0.03 or w < -0.03 or (1.0 - v - w) < -0.03:
                continue
            hit_area += float(area_a[k])
            dotsum += float(nrm_a[k] @ nb) * float(area_a[k])
            break
    return hit_area / sampled, (dotsum / hit_area if hit_area > 0 else 0.0)


def cull_double_shells(objects, report):
    """Backface-cull the outer/inner pair of every two-sided shell, and set the liner back.

    A two-sided shell is two material slots of ONE mesh object that carry the same surface,
    coincident to < 1.5 mm, with opposite normals: >= 60 % of one slot's area lies on the other
    and the faces look the other way.  Both slots get backface culling (glTF doubleSided:false) —
    from outside only the painted face is rasterised, from inside only the liner, so the two can
    never land in the same pixel.
    """
    import numpy as np
    pairs = []                      # (outer name, inner name, area m2)
    inner_slots = []                # (object, slot dict) to set back 1.5 mm
    for o in objects:
        me = o.data
        if len(me.materials) < 2:
            continue
        d = _mesh_tri_arrays(me)
        if d is None:
            continue
        co, tri, area, nrm, mi, _vidx = d
        centre = co.mean(axis=0)
        delta = tri.mean(axis=1) - centre
        dlen = np.linalg.norm(delta, axis=1)
        ok = dlen > 1e-3
        outward = np.zeros(len(tri), dtype=bool)
        outward[ok] = np.einsum("ij,ij->i", nrm[ok], delta[ok] / dlen[ok, None]) > 0.0

        slots = {}
        for k in np.unique(mi):
            k = int(k)
            if k < 0 or k >= len(me.materials):
                continue
            nm = _base_mat_name(me.materials[k])
            if not nm:
                continue
            sel = mi == k
            tot = float(area[sel].sum())
            slots[k] = {"name": nm, "sel": sel, "area": tot,
                        "out_frac": float(area[sel][outward[sel]].sum()) / max(tot, 1e-12)}
        keys = sorted(slots)
        for ii in range(len(keys)):
            for jj in range(ii + 1, len(keys)):
                ka, kb = keys[ii], keys[jj]
                sa, sb = slots[ka], slots[kb]
                big = max(sa["area"], sb["area"])
                if big < 0.05:
                    continue
                if abs(sa["area"] - sb["area"]) / max(big, 1e-12) > SHELL_AREA_TOL:
                    continue
                sel_a, sel_b = sa["sel"], sb["sel"]
                tri_b = tri[sel_b]
                nrm_b = nrm[sel_b]
                grid_b = _cell_grid(tri_b, SHELL_GRID)
                cov_a, dot_a = _lies_on(tri[sel_a], nrm[sel_a], area[sel_a], tri_b, nrm_b, grid_b)
                if cov_a < SHELL_COVER or dot_a > SHELL_DOT:
                    tri_a, nrm_a = tri[sel_a], nrm[sel_a]
                    grid_a = _cell_grid(tri_a, SHELL_GRID)
                    cov_b, dot_b = _lies_on(tri_b, nrm_b, area[sel_b], tri_a, nrm_a, grid_a)
                    if cov_b < SHELL_COVER or dot_b > SHELL_DOT:
                        continue
                    cov_a, dot_a = cov_b, dot_b
                outer, inner = (sa, sb) if sa["out_frac"] >= sb["out_frac"] else (sb, sa)
                pairs.append((outer["name"], inner["name"], outer["area"]))
                inner_slots.append((o, inner))
                report.setdefault("shell_pairs", []).append(
                    {"mesh": o.name, "outer": outer["name"], "inner": inner["name"],
                     "area_m2": round(outer["area"], 3), "covered": round(cov_a, 3),
                     "normal_dot": round(dot_a, 3),
                     "outward": [round(outer["out_frac"], 3), round(inner["out_frac"], 3)]})

    culled = set()
    for outer_name, inner_name, _slot in pairs:
        for nm, role in ((outer_name, "outer"), (inner_name, "inner")):
            for m in bpy.data.materials:
                if _base_mat_name(m) == nm:
                    m.use_backface_culling = True
                    m["mjTwoSidedShell"] = role
                    culled.add(nm)

    # Belt and braces: set the liner back 1.5 mm so the pair is not coplanar AT ALL, in case a
    # future renderer draws it double-sided anyway.  Only possible when the liner owns its own
    # vertices (otherwise moving it would drag the painted face along).
    pushed = []
    for o, slot in inner_slots:
        me = o.data
        d = _mesh_tri_arrays(me)
        if d is None:
            continue
        co, tri, area, nrm, mi, vidx = d
        sel = slot["sel"]
        v_in = np.unique(vidx[sel])
        v_out = np.unique(vidx[~sel])
        if np.intersect1d(v_in, v_out).size:
            report.setdefault("notes", []).append(
                "shell %s shares vertices with the painted face, no setback" % slot["name"])
            continue
        vn = np.zeros_like(co)
        fv = vidx[sel]
        fn = nrm[sel] * area[sel][:, None]
        for c in range(3):
            np.add.at(vn, fv[:, c], fn)
        ln = np.linalg.norm(vn, axis=1)
        good = ln > 1e-12
        vn[good] /= ln[good, None]
        out = co.copy()
        out[v_in] += vn[v_in] * SHELL_PUSH
        me.vertices.foreach_set("co", out.reshape(-1))
        me.update()
        pushed.append("%s/%s" % (o.name, slot["name"]))
    if pushed:
        report["shell_setback"] = pushed
    report["shell_culled"] = sorted(culled)
    return pairs


# ---------------------------------------------------------------------------
# UV repair — a Collada import can land a COLLAPSED UV layer
# ---------------------------------------------------------------------------
# The Avenger (CRC 1957 Chevy Bel Air, Dae/Bodies/1957ChevyBelAir.dae) shipped as a BLACK body:
# every TEXCOORD_0 in the exported GLB was (0, 0), so the paint sampled one dark texel of
# skin_Avenger.png while the atlas itself was the classic livery (lime green + gold, red-orange
# AVENGER wordmark, white skull).  The source DAE carries real UVs - the roof panel alone has
# 5 496 distinct pairs over u 0.17-0.85 - and Blender 4.5's Collada importer landed that layer
# with a single distinct value (uniq 1).  The headlight / lexan / windshield parts of the same
# file imported fine, so it is per-geometry, not per-file.
#
# So the layer is rebuilt from the file's own <input semantic="TEXCOORD"> data instead of
# trusting the importer: corners are matched by their POSITION sequence (the importer keeps DAE
# corner order exactly - verified on the healthy headlight geometries: identical loop count,
# |position| agreement 2e-7, and the rebuilt UVs reproduce the importer's own to 5e-8), and
# nothing is touched on a layer that already has real UVs.  Runs on the raw imported mesh,
# before welding / decimating, so the collapse decimator still sees the full-resolution layout.
UV_COLLAPSE_MIN_TRIS = 100         # below this a mesh cannot show a UV layout worth rebuilding
UV_MATCH_TOL = 1e-3                # metres: corner-sequence agreement required to trust a row


def _col_dae_uv_rows(dae):
    """Per DAE geometry: {id, n, pos (per corner), uv (per corner), uniq, sid, name}.

    Reads the <triangles> / <polylist> / <polygons> <p> arrays and the <source>s they name
    directly, so the UVs come from the file rather than from whatever an importer decided.
    """
    import xml.etree.ElementTree as ET
    import numpy as np

    def tag(e):
        return e.tag.split("}")[-1]

    root = ET.parse(dae).getroot()
    rows = []
    for g in root.iter():
        if tag(g) != "geometry":
            continue
        mesh = [c for c in g if tag(c) == "mesh"]
        if not mesh:
            continue
        mesh = mesh[0]
        src = {}
        for s in mesh:
            if tag(s) != "source":
                continue
            fa = [c for c in s if tag(c) == "float_array"]
            if not fa or not fa[0].text:
                continue
            acc = [c for c in s.iter() if tag(c) == "accessor"]
            stride = int(acc[0].get("stride")) if acc else 1
            src[s.get("id")] = (np.array(fa[0].text.split(), dtype="<f8"), stride)
        core = [c for c in mesh if tag(c) == "vertices"]
        posref = [i.get("source", "").lstrip("#") for i in core[0]
                  if i.get("semantic") == "POSITION"] if core else []
        if not posref or posref[0] not in src:
            continue
        pos, pstride = src[posref[0]]
        pos = pos.reshape(-1, pstride)[:, :3]
        cv, cu, uvref = [], [], None
        for prim in mesh:
            if tag(prim) not in ("triangles", "polylist", "polygons"):
                continue
            ins = {}
            for i in prim:
                if tag(i) == "input":
                    ins[i.get("semantic")] = (int(i.get("offset") or 0),
                                              (i.get("source") or "").lstrip("#"))
            if "VERTEX" not in ins or "TEXCOORD" not in ins or ins["TEXCOORD"][1] not in src:
                cv, cu, uvref = [], [], None      # a primitive with no mapped layout
                break
            uvref = ins["TEXCOORD"][1]
            off = max(v[0] for v in ins.values()) + 1
            for el in [c for c in prim if tag(c) == "p"]:
                if not el.text:
                    continue
                arr = np.array(el.text.split(), dtype="<i8").reshape(-1, off)
                cv.append(arr[:, ins["VERTEX"][0]])
                cu.append(arr[:, ins["TEXCOORD"][0]])
        if not cv or uvref is None:
            continue
        cv = np.concatenate(cv)
        cu = np.concatenate(cu)
        uv, ustride = src[uvref]
        uv = uv.reshape(-1, ustride)[:, :2]
        if cu.max(initial=-1) >= len(uv) or cv.max(initial=-1) >= len(pos):
            continue
        corners = uv[cu]
        rows.append({"id": g.get("id"), "sid": uvref, "n": len(cv),
                     "pos": pos[cv], "uv": corners,
                     "uniq": int(len(np.unique(np.round(corners, 6), axis=0)))})
    return rows


def repair_collapsed_uv_layers(meshes, dae, report):
    """Refill a UV layer the Collada importer landed collapsed, from the source DAE.

    Returns the number of layers repaired; the report carries `uvRepair` (what was refilled)
    and `uvRepairSelfCheck` (the worst disagreement, in UV units, between the rebuilt layer
    and a layer the importer had already got right - i.e. the proof the rebuild is faithful).
    """
    import numpy as np
    if not dae or not os.path.isfile(dae):
        return 0
    need_min = UV_COLLAPSE_MIN_TRIS * 3
    collapsed = []
    for o in meshes:
        me = o.data
        if not me.uv_layers or len(me.loops) < need_min:
            continue
        arr = np.empty(len(me.loops) * 2, dtype=np.float32)
        me.uv_layers[0].data.foreach_get("uv", arr)
        if len(np.unique(np.round(arr.reshape(-1, 2), 5), axis=0)) <= 1:
            collapsed.append(o)
    if not collapsed:
        return 0                 # healthy file: no DAE parse, no cost
    rows = _col_dae_uv_rows(dae)
    fixed, selfcheck = 0, None
    for o in meshes:
        me = o.data
        nl = len(me.loops)
        if not me.uv_layers or nl == 0:
            continue
        arr = np.empty(nl * 2, dtype=np.float32)
        me.uv_layers[0].data.foreach_get("uv", arr)
        cur = arr.reshape(-1, 2)
        uniq = int(len(np.unique(np.round(cur, 5), axis=0)))
        need = uniq <= 1 and nl >= need_min
        cands = [r for r in rows if r["n"] == nl]
        if not cands:
            if need:
                report.setdefault("notes", []).append(
                    "%s: %d loops, UV layer collapsed and no DAE geometry has that corner "
                    "count - left collapsed" % (o.name, nl))
            continue
        idx = np.empty(nl, dtype=np.int32)
        me.loops.foreach_get("vertex_index", idx)
        co = np.empty(len(me.vertices) * 3, dtype=np.float64)
        me.vertices.foreach_get("co", co)
        M = np.array(o.matrix_world)
        wp = co.reshape(-1, 3)[idx] @ M[:3, :3].T + M[:3, 3]
        scored = sorted(((float(np.abs(wp - r["pos"]).max()), r) for r in cands),
                        key=lambda t: t[0])
        best_d, best = scored[0]
        if best_d > UV_MATCH_TOL:
            if need:
                report.setdefault("notes", []).append(
                    "%s: no DAE geometry matches its corner positions (closest %.2e m) - left "
                    "collapsed" % (o.name, best_d))
            continue
        twins = [r for d_, r in scored if d_ <= UV_MATCH_TOL]
        if len(twins) > 1 and any(not np.array_equal(t["uv"], best["uv"]) for t in twins[1:]):
            # coincident twin shells carrying different art: pick by the layer's own name, which
            # the importer derives from the TEXCOORD <source> id
            ln = me.uv_layers[0].name
            named = [r for r in twins if r["sid"].startswith(ln) or ln.startswith(r["sid"])]
            if len(named) == 1:
                best = named[0]
        if need and best["uniq"] > 1:
            me.uv_layers[0].data.foreach_set("uv", best["uv"].astype(np.float32).ravel())
            me.update()
            fixed += 1
            report.setdefault("uvRepair", []).append(
                {"mesh": o.name, "geometry": best["id"], "loops": nl,
                 "uniqBefore": uniq, "uniqAfter": best["uniq"],
                 "u": [round(float(best["uv"][:, 0].min()), 4),
                       round(float(best["uv"][:, 0].max()), 4)],
                 "v": [round(float(best["uv"][:, 1].min()), 4),
                       round(float(best["uv"][:, 1].max()), 4)]})
        elif uniq > 1:
            d_uv = float(np.abs(cur - best["uv"]).max())
            selfcheck = d_uv if selfcheck is None else max(selfcheck, d_uv)
    if fixed:
        report["notes"].append(
            "UV repair: refilled %d collapsed UV layer(s) from %s "
            "(importer-faithful check %s)" %
            (fixed, os.path.basename(dae),
             ("%.2e" % selfcheck) if selfcheck is not None else "n/a"))
    if selfcheck is not None:
        report["uvRepairSelfCheck"] = float("%.3e" % selfcheck)
    return fixed


def build_dts_meshes(family, report):
    """Build the Blender meshes straight from the decoded .cached.dts (see module docstring).

    The .npz holds, per TSShape object: positions, per-vertex normals, UVs, triangle indices
    and the DTS material index of every triangle (tools/dts_to_glb.py --mesh).  Coordinates
    are the shape's own (Torque Z-up, metres) - identical to what the .dae route imports, so
    the normalisation below and the exporter's Y-up conversion put the body in the same
    orientation as every other truck.

    The decoded UVs are already in Blender/OpenGL convention: dts_to_glb.py flips the shape's
    DirectX V (V = 0 at the top of the image) with FLIP_TVERT_V, because this function writes
    them straight into a Blender UV loop with no further transform.  Do NOT flip again here -
    an un-flipped V puts every panel on the wrong atlas island (see dts_to_glb.FLIP_TVERT_V).
    """
    import numpy as np
    npz = os.path.join(DTS_CACHE, family["id"] + ".npz")
    if not os.path.isfile(npz):
        raise SystemExit("missing %s\n  run: python tools/dts_to_glb.py --mesh "
                         "tools/bm/.../Bodies/%s/%s %s" %
                         (npz, family["dir"], family["dts"], npz))
    z = np.load(npz, allow_pickle=False)
    meta = json.loads(str(z["meta"]))
    report["dts"] = {"file": meta["file"], "objects": len(meta["meshes"]),
                     "tris": meta["tris"], "materials": meta["materials"],
                     "decoder": "tools/dts_to_glb.py"}

    # one Blender material per DTS material, in DTS index order: polygon.material_index
    # therefore IS the DTS material index, and rebuild_materials() matches them by name.
    mats = []
    for nm in meta["materials"]:
        m = bpy.data.materials.new(nm)
        m.use_nodes = True
        mats.append(m)

    scene = bpy.context.scene
    objs = []
    for desc in meta["meshes"]:
        k = desc["key"]
        pos = np.ascontiguousarray(z[k + "_pos"], dtype=np.float32)
        nrm = np.ascontiguousarray(z[k + "_nrm"], dtype=np.float32)
        uv = np.ascontiguousarray(z[k + "_uv"], dtype=np.float32)
        tri = np.ascontiguousarray(z[k + "_tri"], dtype=np.int32)
        tmat = np.ascontiguousarray(z[k + "_mat"], dtype=np.int32)
        me = bpy.data.meshes.new(desc["name"])
        me.from_pydata(pos.tolist(), [], tri.tolist())
        me.update()
        for m in mats:
            me.materials.append(m)
        me.polygons.foreach_set("material_index", tmat)
        me.polygons.foreach_set("use_smooth", np.ones(len(tri), dtype=bool))
        uvl = me.uv_layers.new(name="UVMap")
        # loop order == face order == tri order, so the per-vertex UVs map straight through
        uvl.data.foreach_set("uv", np.ascontiguousarray(uv[tri.reshape(-1)]).reshape(-1))
        try:
            me.normals_split_custom_set_from_vertices(nrm.tolist())
        except Exception as exc:
            report["notes"].append("custom normals failed on %s: %s" % (desc["name"], exc))
        me.update()
        o = bpy.data.objects.new(desc["name"], me)
        scene.collection.objects.link(o)
        if desc["meshType"] != 0:
            report["notes"].append("%s is mesh type %d" % (desc["name"], desc["meshType"]))
        objs.append(o)
    report["meshes"] = len(objs)
    report["tris_raw"] = int(sum(len(z[d["key"] + "_tri"]) for d in meta["meshes"]))
    return objs


def bake_world_transforms(meshes):
    """Bake each object's world matrix into its mesh, then drop hierarchy."""
    worlds = {o.name: o.matrix_world.copy() for o in meshes}
    for o in meshes:
        o.parent = None
    for o in meshes:
        mw = worlds[o.name]
        if o.data.users > 1:
            o.data = o.data.copy()
        o.data.transform(mw)
        o.matrix_world = Matrix.Identity(4)


def bbox_of(meshes):
    mn, mx = [1e30] * 3, [-1e30] * 3
    for o in meshes:
        for corner in o.bound_box:
            for i in range(3):
                mn[i] = min(mn[i], corner[i])
                mx[i] = max(mx[i], corner[i])
    return mn, mx


def tri_count(meshes):
    return sum(sum(len(p.vertices) - 2 for p in o.data.polygons) for o in meshes)


def decimate_to_budget(meshes, report, passes=3):
    """Collapse-decimate every part over 400 tris until the body fits MAX_TRIS."""
    for _pass in range(passes):
        cur = tri_count(meshes)
        if cur <= MAX_TRIS:
            break
        r = MAX_TRIS / float(cur)
        for o in meshes:
            n = sum(len(p.vertices) - 2 for p in o.data.polygons)
            if n < 400:                       # leave tiny parts alone
                continue
            bpy.context.view_layer.objects.active = o
            o.select_set(True)
            md = o.modifiers.new(name="dec", type="DECIMATE")
            md.ratio = max(0.02, r)
            try:
                bpy.ops.object.modifier_apply(modifier=md.name)
            except Exception as exc:
                report["notes"].append("decimate failed on %s: %s" % (o.name, exc))
                o.modifiers.remove(md)
            o.select_set(False)
    report["tris"] = tri_count(meshes)
    return report["tris"]


WELD_DIST = 1e-5              # metres: exact duplicates only (0.01 mm)
UNWELDED_MIN_TRIS = 20000     # a part this big with >0.8 verts per tri has no shared edges
UNWELDED_VERT_RATIO = 0.8


def unwelded_panels(meshes):
    """Parts with one vertex per triangle corner, which no collapse can simplify.

    Measured in the pack's compiled shapes: the 2015 Custom Skull's hood is 214 320 triangles on
    193 903 vertices and its hair 163 664 on 311 489, the Escalade's mohawk hair 92 800 on
    271 000.  Every other body model in the pack shares its vertices (~0.5-0.8 verts per tri).
    """
    out = []
    for o in meshes:
        n = sum(len(p.vertices) - 2 for p in o.data.polygons)
        v = len(o.data.vertices)
        if n >= UNWELDED_MIN_TRIS and v > UNWELDED_VERT_RATIO * n:
            out.append({"part": o.name, "tris": n, "verts": v})
    return out


def weld_exact_duplicates(meshes, report):
    """Merge coincident vertices so the collapse decimator has edges to collapse.

    A body can ship a panel with one vertex per triangle corner (the 2015 Custom Skull's hood is
    214 320 triangles on 193 903 vertices, its hair 163 664 on 311 489).  Collapse decimation
    needs shared edges, so those panels came out of a 0.093 ratio pass at 0.53 / 0.22 and the
    body landed at 154 k tris and 14.6 MB instead of the 60 k / 6 MB budget.  The weld distance
    is 0.01 mm, fifty times smaller than the ~0.2 mm gap between the outer skin and its inner
    liner, so the two-shell structure the culling relies on stays two shells.
    """
    import bmesh
    merged = 0
    for o in meshes:
        before = len(o.data.vertices)
        bm = bmesh.new()
        bm.from_mesh(o.data)
        bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=WELD_DIST)
        bm.to_mesh(o.data)
        bm.free()
        o.data.update()
        merged += before - len(o.data.vertices)
    report["notes"].append("welded %d coincident vertices (%.2f mm) so decimation could run"
                           % (merged, WELD_DIST * 1000.0))
    return merged


def trim_below(meshes, z, report):
    """Delete every loose island that hangs under `z` (source frame, Z-up metres).

    The export drops the LOWEST VERTEX onto the body datum, and both the runtime
    (src/trucks.ts normaliseBody) and the garage (src/garage.ts normalizeInto) re-base on the
    bounding box bottom, so geometry hanging under the body's rocker (its sill) lifts the whole
    shell by that much.  This is for the bodies that ship a part mounted on the pack's CHASSIS
    rather than on the shell: the JCB's tread-plate step ladder (two pads and their rail) hangs
    from z 1.276 to the sill at 1.576 with nothing at all in the gap, and it was the ladder,
    not the sill, that the export anchored on.  Whole islands only, so a part welded to the
    shell is never cut in half - and no island is left dangling below the line.
    """
    import bmesh
    dropped = 0
    parts = 0
    for o in meshes:
        bm = bmesh.new()
        bm.from_mesh(o.data)
        bm.verts.ensure_lookup_table()
        seen = set()
        kill = []
        for v in bm.verts:
            if v.index in seen:
                continue
            stack = [v]
            comp = []
            seen.add(v.index)
            while stack:
                cur = stack.pop()
                comp.append(cur)
                for e in cur.link_edges:
                    other = e.other_vert(cur)
                    if other.index not in seen:
                        seen.add(other.index)
                        stack.append(other)
            if min(c.co.z for c in comp) < z:
                kill.extend(comp)
        if kill:
            bmesh.ops.delete(bm, geom=kill, context='VERTS')
            bm.to_mesh(o.data)
            o.data.update()
            dropped += len(kill)
            parts += 1
        bm.free()
    if dropped:
        report["notes"].append("trimmed %d vertices (whole islands reaching below z %.3f m) from "
                               "%d part(s) so the rocker is the lowest geometry" %
                               (dropped, z, parts))
    return dropped


def convert(family_id):
    """Export one shared body GLB: public/assets/models/trucks/bodies/<family>/body.glb."""
    fam = FAMILY_BY_ID.get(family_id)
    if fam is None:
        raise SystemExit("unknown body family %r (have: %s)" %
                         (family_id, ", ".join(f["id"] for f in FAMILIES)))
    bodydir = fam_path(fam, fam["dir"])
    dts_source = fam.get("dts")
    dae = None if dts_source else os.path.join(bodydir, fam["dae"])
    if dae and not os.path.isfile(dae):
        raise SystemExit("missing dae " + dae)
    if dts_source and not os.path.isfile(os.path.join(bodydir, dts_source)):
        raise SystemExit("missing dts " + os.path.join(bodydir, dts_source))
    skin_path = None
    if fam.get("skin"):
        skin_path = fam_path(fam, fam["skin"])
        if not os.path.isfile(skin_path):
            raise SystemExit("missing skin " + skin_path)

    report = {"family": fam["id"], "materials": [], "notes": []}
    bpy.ops.wm.read_factory_settings(use_empty=True)
    if dts_source:
        meshes = build_dts_meshes(fam, report)
    else:
        bpy.ops.wm.collada_import(filepath=dae)
        scene = bpy.context.scene
        for o in list(scene.objects):
            if o.type != "MESH":
                bpy.data.objects.remove(o, do_unlink=True)
        meshes = [o for o in scene.objects if o.type == "MESH"]
        # The Collada importer is not trusted with the UV layer: on the CRC 1957 Chevy Bel Air
        # (Avenger) it landed every painted panel collapsed to a single UV value, which exported
        # as TEXCOORD_0 = (0, 0) and rendered the truck black.  Refill from the DAE's own
        # TEXCOORD data - before welding/decimating, and only where the layer is collapsed.
        report["uvRepaired"] = repair_collapsed_uv_layers(meshes, dae, report)
    report["meshes"] = len(meshes)
    report["tris_raw"] = tri_count(meshes)

    # ---- drop parts that are not body shell ---------------------------------
    # Some source bodies ship geometry that is not the painted shell (the 2023 Custom Spider
    # carries four BM_Wheel_SpiderInsert hub discs).  Left in, a part that reaches below the
    # rocker drags the bounding box down with it, and since the placement below drops the
    # lowest vertex onto the datum that lifts the whole shell off the chassis.
    drops = fam.get("dropParts") or []
    if drops:
        kept = []
        for o in meshes:
            if any(o.name.startswith(pat) for pat in drops):
                report["notes"].append("%s dropped: not body shell" % o.name)
                bpy.data.objects.remove(o, do_unlink=True)
            else:
                kept.append(o)
        meshes = kept
        report["meshes"] = len(meshes)
        report["tris_raw"] = tri_count(meshes)

    rebuild_materials(fam, bodydir, skin_path, report)

    # ---- normalise orientation / scale / placement --------------------------
    bake_world_transforms(meshes)
    bpy.context.view_layer.update()
    trim = fam.get("trimBelow")
    if trim is not None:
        trim_below(meshes, float(trim), report)
        report["tris"] = tri_count(meshes)
        bpy.context.view_layer.update()
    mn, mx = bbox_of(meshes)
    size = [mx[i] - mn[i] for i in range(3)]
    report["size_raw"] = [round(v, 4) for v in size]
    horizontal = max(size[0], size[1])
    if horizontal < 1e-6:
        raise SystemExit("degenerate body bbox %s" % size)
    s = TARGET_LEN / horizontal
    cx, cy = (mn[0] + mx[0]) / 2.0, (mn[1] + mx[1]) / 2.0
    M = (Matrix.Translation((-cx * s, -cy * s, -mn[2] * s)) @
         Matrix.Scale(s, 4))
    for o in meshes:
        o.data.transform(M)
        o.data.update()
    bpy.context.view_layer.update()
    mn, mx = bbox_of(meshes)
    size = [mx[i] - mn[i] for i in range(3)]
    report["size_scaled"] = [round(v, 4) for v in size]
    report["scale"] = round(s, 6)
    report["tris"] = tri_count(meshes)

    # ---- z-fight: backface-cull the two-sided shell, set the liner back ------
    # The decoded shapes are dense (215 884 tris on the Willys): detect the coincident
    # outer/liner pair on the FULL-RESOLUTION mesh, where the two surfaces are exactly
    # coincident, and decimate afterwards so the cull flag survives the collapse.
    if dts_source:
        cull_double_shells(meshes, report)
        bpy.context.view_layer.update()

    # ---- weld / decimate to budget ------------------------------------------
    # A family can ask for the weld outright (`"weld": True`).  The Willman 1998 Chevy Silverado
    # (Equalizer) ships panels with ~1.6 vertices per triangle: unwelded, but only 46 k tris, so
    # the > MAX_TRIS test below never fired and the weld - the thing that gives the collapse
    # decimator shared edges to collapse - never ran.
    if fam.get("weld"):
        weld_exact_duplicates(meshes, report)
        report["tris"] = tri_count(meshes)
    if report["tris"] > MAX_TRIS:
        # Weld BEFORE decimating when a panel is unwelded - collapse decimation needs shared
        # edges, and decimating first only mangles the mesh (the skull's 642 k tris came out at
        # 154 k tris / 14.6 MB that way, and at 59 994 once welded first).
        unwelded = unwelded_panels(meshes)
        if unwelded:
            report["unweldedPanels"] = unwelded
            weld_exact_duplicates(meshes, report)
        decimate_to_budget(meshes, report)
        if report["tris"] > MAX_TRIS and weld_exact_duplicates(meshes, report):
            decimate_to_budget(meshes, report)         # still over: weld and retry
        report["tris"] = tri_count(meshes)

    if not dts_source:
        cull_double_shells(meshes, report)
        bpy.context.view_layer.update()

    # ---- images: cap at 1024 px --------------------------------------------
    report["images"] = []
    for im in list(bpy.data.images):
        if im.source not in ("FILE", "SEQUENCE", "TILED") or im.size[0] == 0:
            continue
        w, h = im.size
        if max(w, h) > TEX_SIZE:
            f = TEX_SIZE / float(max(w, h))
            try:
                im.scale(max(1, int(round(w * f))), max(1, int(round(h * f))))
            except Exception as exc:
                report["notes"].append("scale failed %s: %s" % (im.name, exc))
        report["images"].append({"name": im.name, "src": [w, h], "out": list(im.size)})

    # ---- export -------------------------------------------------------------
    out = os.path.join(BODY_OUT, fam["id"], "body.glb")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    want = dict(
        filepath=out, export_format="GLB", export_apply=True, export_yup=True,
        export_image_format="JPEG", export_image_quality=JPEG_QUALITY,
        export_materials="EXPORT", export_cameras=False, export_lights=False,
        export_animations=False, export_skins=False, export_morph=False,
        export_texcoords=True, export_normals=True, export_tangents=False,
        export_vertex_color="NONE", use_selection=False, export_extras=True,
        export_apply_modifiers=True,
    )
    props = bpy.ops.export_scene.gltf.get_rna_type().properties.keys()
    kwargs = {k: v for k, v in want.items() if k in props}
    bpy.ops.export_scene.gltf(**kwargs)

    glb = glb_report(out)
    report["glb"] = glb
    report["bytes"] = glb["bytes"]
    report["tris"] = glb["tris"]
    report["blend"] = [m["name"] for m in glb["materials"] if m["alphaMode"] != "OPAQUE"]
    report["over_budget"] = {"bytes": glb["bytes"] > MAX_BYTES, "tris": glb["tris"] > MAX_TRIS}

    meta = {
        "family": fam["id"],
        "label": fam["label"],
        "body": "assets/models/trucks/bodies/%s/body.glb" % fam["id"],
        # the livery baked into the shared body: the family's default, overwritten at runtime
        "baseSkin": os.path.basename(skin_path) if skin_path else None,
        "skinMats": fam["skinMats"],
        "bodySource": "%s/%s" % (fam["dir"], fam.get("dts") or fam.get("dae")),
        "lengthM": round(max(glb["bbox"]["max"][0] - glb["bbox"]["min"][0],
                             glb["bbox"]["max"][2] - glb["bbox"]["min"][2]), 3),
        "tris": glb["tris"],
        "bytes": glb["bytes"],
        "note": fam.get("note"),
    }
    with open(os.path.join(BODY_OUT, fam["id"], "meta.json"), "w", encoding="utf-8") as fh:
        json.dump({"body": meta, "report": report}, fh, indent=2)
    # Re-stamp the catalog in the same breath as the export: every row carries the content hash
    # of the body it points at (`body.glb?v=<sha1>`), which is what makes a re-exported body a
    # brand-new URL instead of a stale cache hit.
    build_catalog(soft=True)
    print("MJBODY " + json.dumps({"meta": meta, "tris": glb["tris"], "bytes": glb["bytes"],
                                  "blend": report["blend"], "bbox": glb["bbox"],
                                  "materials": report["materials"], "notes": report["notes"]}))
    return meta


# ---------------------------------------------------------------------------
# Blender side — livery export
# ---------------------------------------------------------------------------
def _pixels(im):
    """An image's RGBA rows as a numpy array (h, w, channels)."""
    import numpy as np
    w, h = im.size
    ch = im.channels
    arr = np.empty(w * h * ch, dtype=np.float32)
    im.pixels.foreach_get(arr)
    return arr.reshape(h, w, ch)


def _fingerprint(rgb, n=FP_SIZE):
    """n x n RGB box-average of an image -> uint8 array (the duplicate comparison key).

    Crops to the largest whole multiple of n (at most n-1 px) and block-averages, so the work
    is a single reshape instead of n*n slices.  Only roster liveries are fingerprinted: the grid
    is 196 KB per livery, which is fine in the (temporary) staging manifest and pointless for
    the ~90 liveries that never ship.
    """
    import numpy as np
    h, w, _ = rgb.shape
    ch, cw = (h // n) * n, (w // n) * n
    crop = rgb[:ch, :cw]
    out = crop.reshape(n, ch // n, n, cw // n, 3).mean(axis=(1, 3))
    return np.clip(out * 255.0 + 0.5, 0, 255).astype(np.uint8)


def export_liveries():
    """Decode every livery's colour maps to 1024 px JPEGs in STAGE + a fingerprint manifest.

    One Blender run for the whole pack: each candidate livery is loaded once, scaled to the
    shipping size, fingerprinted (32x32 RGB box-average + a hash of that) and written as JPEG.
    The catalog pass picks the roster out of STAGE, so changing which liveries ship never needs
    another 4096 px DDS decode.
    """
    import numpy as np
    os.makedirs(STAGE, exist_ok=True)
    roster_keys = set(s["key"] for s in ROSTER if s.get("key"))    # the career shells ship no pack livery
    livers = discover_liveries()
    print("[skins] %d candidate liveries in the pack" % len(livers))
    manifest = {"texSize": TEX_SIZE, "families": {}, "liveries": {}}
    for fam in FAMILIES:
        manifest["families"][fam["id"]] = {"label": fam["label"],
                                           "mainMat": fam["mainMat"],
                                           "skinMats": fam["skinMats"]}
    done = 0
    decode_all = bool(os.environ.get("MJ_SKINS_ALL"))
    for key in sorted(livers):
        # Only a roster livery can ship, so only a roster livery is worth a 4096 px DDS decode:
        # the pack paints ~300 liveries onto the families in FAMILIES and the catalog pass reads
        # nothing but the roster's.  MJ_SKINS_ALL=1 decodes the lot (for a look at what else the
        # pack has); the roster is then picked from STAGE as before.
        if key not in roster_keys and not decode_all:
            continue
        rec = livers[key]
        fam = FAMILY_BY_ID[rec["family"]]
        entry = {"key": key, "family": rec["family"], "name": rec["name"],
                 "presets": rec["presets"], "origin": rec["origin"], "materials": {}}
        for mat in sorted(rec["materials"]):
            rel = rec["materials"][mat]
            im = bpy.data.images.load(source_path(rel), check_existing=False)
            im.colorspace_settings.name = "sRGB"
            w, h = im.size
            if max(w, h) > TEX_SIZE:
                f = TEX_SIZE / float(max(w, h))
                im.scale(max(1, int(round(w * f))), max(1, int(round(h * f))))
            rgb = _pixels(im)[:, :, :3]
            size_after = list(im.size)
            out = os.path.join(STAGE, "%s__%s__%s.jpg" % (rec["family"], key, mat))
            im.filepath_raw = out
            im.file_format = "JPEG"
            im.save()
            bpy.data.images.remove(im)
            info = {"src": os.path.basename(rel), "jpg": os.path.basename(out),
                    "bytes": os.path.getsize(out), "size": size_after}
            if key in roster_keys:              # fingerprint only what can ship
                fp = _fingerprint(rgb)
                info["pxSha"] = hashlib.sha1(np.ascontiguousarray(fp).tobytes()).hexdigest()
                info["fp"] = base64.b64encode(fp.tobytes()).decode("ascii")
            entry["materials"][mat] = info
        main = entry["materials"].get(fam["mainMat"]) or next(iter(entry["materials"].values()))
        entry["pxSha"] = main.get("pxSha")
        manifest["liveries"][key] = entry
        done += 1
        if done % 15 == 0:
            print("[skins] %d/%d" % (done, len(livers)))
    with open(MANIFEST, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh)
    n_jpg = sum(len(e["materials"]) for e in manifest["liveries"].values())
    tot = sum(m["bytes"] for e in manifest["liveries"].values() for m in e["materials"].values())
    print("[skins] wrote %d liveries / %d JPEGs, %.1f MB total, avg %.0f KB -> %s" %
          (len(manifest["liveries"]), n_jpg, tot / 1e6, tot / max(1, n_jpg) / 1e3, STAGE))
    return manifest


# ---------------------------------------------------------------------------
# Catalog pass (plain python)
# ---------------------------------------------------------------------------
def load_manifest():
    if not os.path.isfile(MANIFEST):
        return None
    with open(MANIFEST, encoding="utf-8") as fh:
        return json.load(fh)


def fp_distance(a, b):
    """Compare two fingerprints -> (mean |diff| per channel, cells that differ noticeably)."""
    try:
        import numpy as np
        x = np.frombuffer(a, dtype=np.uint8).astype(np.int16)
        y = np.frombuffer(b, dtype=np.uint8).astype(np.int16)
        if x.size != y.size:
            return 1.0, 1 << 30
        d = np.abs(x - y).reshape(-1, 3)
        per_cell = d.max(axis=1)
        return float(d.mean()) / 255.0, int((per_cell > DUP_CELL_TOL * 255.0).sum())
    except ImportError:                     # no numpy: coarse but still correct at the extremes
        if len(a) != len(b):
            return 1.0, 1 << 30
        tot, over, n = 0.0, 0, len(a) // 3
        for i in range(n):
            d0 = abs(a[i * 3] - b[i * 3])
            d1 = abs(a[i * 3 + 1] - b[i * 3 + 1])
            d2 = abs(a[i * 3 + 2] - b[i * 3 + 2])
            tot += d0 + d1 + d2
            if max(d0, d1, d2) > DUP_CELL_TOL * 255.0:
                over += 1
        return tot / (n * 3) / 255.0, over


def skin_mat_suffix(fam_id, mat):
    """'BM_Body_2013CustomScooby_Tail' -> 'tail' (the suffix for the extra-material JPEG)."""
    main = FAMILY_BY_ID[fam_id]["mainMat"]
    if mat == main:
        return None
    tail = mat[len(main):].lstrip("_") if mat.startswith(main) else mat
    if not mat.startswith(main):
        # Not a suffix of the main slot: a SECOND ATLAS named after an unrelated material.
        # Kraken is the case - the octopus and the Escalade shell it sits on are two body
        # materials with two atlases - so name its JPEG after the other body, minus the
        # engine prefix and the model year ("kraken.cadillac-escalade.jpg").
        tail = re.sub(r"(?i)^bm_body_?", "", tail)
        tail = re.sub(r"^\d{4}", "", tail)
        tail = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "-", tail)     # CadillacEscalade -> Cadillac-Escalade
    return re.sub(r"[^a-z0-9]+", "-", tail.lower()).strip("-") or "extra"


def _main_fp(rec):
    """The fingerprint of a livery's main body material (what the dedupe compares)."""
    m = rec["materials"].get(FAMILY_BY_ID[rec["family"]]["mainMat"])
    if m is None:
        m = next(iter(rec["materials"].values()))
    return base64.b64decode(m["fp"])


def publish_skins(manifest):
    """Copy the roster's liveries out of STAGE into public/assets/tex/skins/, deduped.

    Identical paint is dropped (pixel fingerprint + a hash of the decoded pixels), never
    silently: every drop is reported with the distance that triggered it.
    """
    os.makedirs(SKIN_OUT, exist_ok=True)
    livers = manifest["liveries"]
    rows, kept, dropped, missing = [], [], [], []
    closest = None                      # the nearest pair that BOTH survive (the dedupe margin)
    for spec in ROSTER:
        if spec.get("blank"):
            # THE CAREER PLAIN SHELLS: no pack livery to look up, no fingerprint, no dedupe.  The
            # flat mid-grey sheet is already in SKIN_OUT (it is generated art, not a pack decode),
            # so the row only has to name it and carry its bytes - which is what keeps the JPEG
            # alive through the prune in build_catalog below.  A missing file is reported as
            # missing and the row is NOT written (a catalog row pointing at no art is worse than
            # a loud gap).
            fam = FAMILY_BY_ID[spec["family"]]
            mat = fam["mainMat"]
            name = spec["id"] + ".jpg"
            dst = os.path.join(SKIN_OUT, name)
            if not os.path.isfile(dst):
                missing.append("%s (%s)" % (spec["id"], mat))
                continue
            url = "assets/tex/skins/%s?v=%s" % (name, sha1_file(dst, 10))
            rows.append({"spec": spec, "livery": None,
                         "skinsByMaterial": {mat: url}, "bytesByMat": {mat: os.path.getsize(dst)}})
            continue
        rec = livers.get(spec["key"])
        if rec is None:
            missing.append(spec["key"])
            continue
        fps = _main_fp(rec)
        dup_of, best, best_id = None, (1.0, 1 << 30), None
        for other_id, other_fp, other_sha in kept:
            mean, cells = fp_distance(fps, other_fp)
            if mean < best[0]:
                best, best_id = (mean, cells), other_id
            if rec["pxSha"] == other_sha or (cells <= DUP_CELL_MAX and mean <= DUP_MEAN_ABS):
                dup_of = other_id
                break
        if dup_of is not None:
            dropped.append({"id": spec["id"], "duplicateOf": dup_of,
                            "meanAbs": round(best[0], 6), "diffCells": best[1],
                            "pxSha": rec["pxSha"][:10]})
            continue
        if best_id is not None and (closest is None or best[1] < closest["diffCells"]):
            closest = {"id": spec["id"], "closestTo": best_id,
                       "meanAbs": round(best[0], 6), "diffCells": best[1]}
        kept.append((spec["id"], fps, rec["pxSha"]))

        skins_by_mat, bytes_by_mat = {}, {}
        for mat, info in rec["materials"].items():
            suffix = skin_mat_suffix(rec["family"], mat)
            name = spec["id"] + (("." + suffix) if suffix else "") + ".jpg"
            src = os.path.join(STAGE, info["jpg"])
            dst = os.path.join(SKIN_OUT, name)
            if os.path.isfile(src):
                shutil.copyfile(src, dst)
            if not os.path.isfile(dst):
                missing.append("%s (%s)" % (spec["id"], mat))
                continue
            skins_by_mat[mat] = "assets/tex/skins/%s?v=%s" % (name, sha1_file(dst, 10))
            bytes_by_mat[mat] = os.path.getsize(dst)
        rows.append({"spec": spec, "livery": rec, "skinsByMaterial": skins_by_mat,
                     "bytesByMat": bytes_by_mat})
    report = {"dropped": dropped, "missing": missing, "candidates": len(livers),
              "rosterSize": len(ROSTER), "closestKeptPair": closest}
    return rows, report


def build_catalog(soft=False):
    """Write public/assets/models/trucks/trucks.json from the roster + the exported assets."""
    manifest = load_manifest()
    if manifest is None:
        msg = ("[catalog] no livery manifest at %s - run: blender -b -P "
               "tools/convert_trucks.py -- skins" % MANIFEST)
        if soft:
            print(msg)
            return None
        raise SystemExit(msg)

    rows, report = publish_skins(manifest)
    entries, skipped = [], []
    for row in rows:
        spec, rec = row["spec"], row["livery"]
        blank = bool(spec.get("blank"))
        # A career shell has no livery record, so the spec itself names the body family.
        fam = FAMILY_BY_ID[spec["family"] if blank else rec["family"]]
        glb = os.path.join(BODY_OUT, fam["id"], "body.glb")
        meta_path = os.path.join(BODY_OUT, fam["id"], "meta.json")
        if not os.path.isfile(glb):
            skipped.append({"id": spec["id"], "why": "missing body %s" % glb})
            continue
        body_path = "assets/models/trucks/bodies/%s/body.glb" % fam["id"]
        rev = sha1_file(glb, 10)
        body_url = "%s?v=%s" % (body_path, rev)
        glb_meta = {}
        if os.path.isfile(meta_path):
            glb_meta = json.load(open(meta_path, encoding="utf-8")).get("body", {})
        skins = row["skinsByMaterial"]
        main_url = skins.get(fam["mainMat"]) or next(iter(skins.values()), "")
        if blank:
            main_mat = fam["mainMat"]
        else:
            main_mat = fam["mainMat"] if fam["mainMat"] in rec["materials"] \
                else next(iter(rec["materials"]))
        ent = {
            "id": spec["id"],
            "name": spec["name"],
            "driver": spec.get("driver", ""),
        }
        # 1 = the most famous truck.  The rows are written in ROSTER order, which is this
        # ranking, and the garage renders the catalog in order - the field makes that order
        # explicit and lets a reader (or a probe) sort on it.
        # THE CAREER SHELLS GET NO `rank` AT ALL: they are not part of the ranking, they sit
        # after the 49 ranked rows in ROSTER order, and their absence from the garage list is
        # what keeps the plain shells out of the truck picker (src/trucks.ts / src/garage.ts
        # carry them in FALLBACK_TRUCKS instead, for the career and the debug override).
        if not blank:
            ent["rank"] = int(spec.get("rank") or (len(entries) + 1))
        ent.update({
            # WHERE THE ENGINE SITS, from the family row ("engine": "front" on the two Willman
            # trucks).  Written for the families that have it and OMITTED for everything else, so
            # an existing row is byte-identical and the absent field means the mid-engine truck
            # (src/trucks.ts toDef whitelists it; src/garage.ts mirrors it).
            "family": fam["id"],
            "familyName": spec["familyName"] if blank else fam["label"],
            "body": body_url,
            "bodyUrl": body_url,
            "bodyPath": body_path,
            "hash": rev,
        })
        if not blank:       # a shell's art is generated, so there is no pack colour-map filename
            ent["skin"] = os.path.basename(rec["materials"][main_mat]["src"])
        ent.update({
            "skinId": "BlankGrey" if blank else rec["key"],
            "skinMapUrl": main_url,
            "skinsByMaterial": skins,
            "lengthM": glb_meta.get("lengthM", TARGET_LEN),
            "tris": glb_meta.get("tris", 0),
            "bytes": os.path.getsize(glb),
            "skinBytes": sum(row["bytesByMat"].values()),
        })
        if fam.get("engine"):
            ent["enginePlacement"] = fam["engine"]
        if spec.get("year"):
            ent["year"] = int(spec["year"])
        if not blank and rec.get("presets") and rec["presets"][0] != rec["key"]:
            ent["preset"] = rec["presets"][0]
        if spec.get("note"):
            ent["note"] = spec["note"]
        entries.append(ent)

    path = os.path.join(OUT_ROOT, "trucks.json")
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(entries, fh, indent=2)
        fh.write("\n")

    # prune skins no truck references any more
    used = set()
    for e in entries:
        for url in e["skinsByMaterial"].values():
            used.add(os.path.basename(url.split("?")[0]))
    for f in sorted(os.listdir(SKIN_OUT)):
        if f not in used:
            os.remove(os.path.join(SKIN_OUT, f))

    fams = {}
    for e in entries:
        fams[e["family"]] = fams.get(e["family"], 0) + 1
    body_bytes = {}
    for fid in sorted(fams):
        p = os.path.join(BODY_OUT, fid, "body.glb")
        body_bytes[fid] = os.path.getsize(p) if os.path.isfile(p) else 0
    skin_total = sum(e["skinBytes"] for e in entries)
    n_jpg = len(used)
    summary = {
        "catalog": path,
        "trucks": len(entries),
        "families": fams,
        "sharedBodies": body_bytes,
        "bodyBytesTotal": sum(body_bytes.values()),
        "skinFiles": n_jpg,
        "skinBytesTotal": skin_total,
        "skinAvgBytes": int(skin_total / max(1, n_jpg)),
        "candidatesInPack": report["candidates"],
        "droppedDuplicates": report["dropped"],
        "closestKeptPair": report["closestKeptPair"],
        "missing": report["missing"],
        "skipped": skipped,
        "ids": [e["id"] for e in entries],
    }
    print(json.dumps(summary, indent=2))
    return entries


if __name__ == "__main__":
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else sys.argv[1:]
    if not argv:
        raise SystemExit("usage: blender -b -P tools/convert_trucks.py -- "
                         "skins | catalog | <body family> | ids | bodies | liveries")
    cmd = argv[0]
    if cmd in ("catalog", "--catalog"):
        build_catalog()
    elif cmd == "skins":
        export_liveries()
    elif cmd == "ids":
        print("\n".join(s["id"] for s in ROSTER))
    elif cmd == "bodies":
        print("\n".join(f["id"] for f in FAMILIES))
    elif cmd == "liveries":
        for k, v in sorted(discover_liveries().items()):
            print("%-12s %-42s %-46s %s" % (v["family"], k, v["name"],
                                            sorted(v["materials"].values())))
    else:
        for fid in argv:
            convert(fid)
