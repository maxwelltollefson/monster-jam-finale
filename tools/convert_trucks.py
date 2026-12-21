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
    and drops the bottom to y = 0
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
        "label": "Grave Digger \u2014 The Legend & Grandma",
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
    # The pack paints ~210 liveries onto 41 body models; this roster is curated for LOOKS, not
    # for catalogue size: one truck per distinct body, plus the liveries that are clearly a
    # different paint job (year spans, colour editions, driver-era repaints).  Near-duplicate
    # year swaps are skipped - publish_skins() drops them by pixel fingerprint anyway.
    # (2008FordF150 ships a .dae with no livery at all in the pack, so it stays out: a bare
    # shell in the garage reads as a broken truck.)

    # ---------------------------------------------------------------- Son-uva Digger
    {"id": "sonuvadigger", "key": "SonUvaDigger2024", "year": 2024,
     "name": "Son-uva Digger", "driver": "Ryan Anderson",
     "note": "The pack's current Son-uva Digger livery (2024) on the 1948 Willys Panel Van - "
             "the game's default truck, and the livery baked into the shared Willys body."},
    {"id": "sud-2026", "key": "SonUvaDigger2026", "year": 2026,
     "name": "Son-uva Digger (2026)", "driver": "Ryan Anderson"},
    {"id": "sud-2020-wr", "key": "SonUvaDigger2020WR", "year": 2020,
     "name": "Son-uva Digger (2020 World Record)", "driver": "Ryan Anderson"},

    # ------------------------------------------------------------------- Grave Digger
    {"id": "gravedigger", "key": "GraveDigger36_DAnderson2021", "year": 2021,
     "name": "Grave Digger 36", "driver": "Dennis Anderson",
     "note": "Grave Digger 36, Dennis Anderson 2021 - the pack's base Grave Digger livery, "
             "and the livery baked into the shared Chevy body."},
    {"id": "gd42-aanderson-2026", "key": "GraveDigger42_AAnderson2026", "year": 2026,
     "name": "Grave Digger 42 (2026)", "driver": "Adam Anderson",
     "note": "The newest Grave Digger paint in the pack (2026, Adam Anderson) - a full repaint "
             "of the modern scheme, not a year swap of the base livery."},
    {"id": "gd29-chrome-2016", "key": "GraveDigger29_2016", "year": 2016,
     "name": "Grave Digger 29 (SEMA Chrome 2016)", "driver": "",
     "note": "The one-off SEMA Chrome paint job: bare metal instead of green."},
    {"id": "gd20-2012-green", "key": "GraveDigger20_2012Green", "year": 2012,
     "name": "Grave Digger 20 (2012 Green)", "driver": "",
     "note": "The 2012 green-era scheme, before the modern Grave Digger paint."},
    {"id": "gd41-kanderson-pink", "key": "GraveDigger41_KAndersonPink", "year": 2022,
     "name": "Grave Digger 41 (Pink)", "driver": "K. Anderson",
     "note": "The pink breast-cancer-awareness paint from Krysten Anderson's Grave Digger."},

    # ------------------------------------------------- Grave Digger Legend and Grandma
    {"id": "gravediggerlegend", "key": "GraveDiggerTheLegend2011", "year": 2011,
     "name": "Grave Digger the Legend", "driver": "Adam Anderson",
     "note": "Grave Digger the Legend (FELD, 2011-2015) on the 1951 Ford Panel Van - this "
             "mesh IS the truck's real body. 2011 livery, baked into the shared Ford body."},
    {"id": "legend-2017", "key": "GraveDiggerTheLegend2017", "year": 2017,
     "name": "Grave Digger the Legend (2017)", "driver": "Adam Anderson"},
    {"id": "gd-grandma-2025", "key": "GraveDiggerGrandma2025", "year": 2025,
     "name": "Grave Digger Grandma (2025)", "driver": "K. Anderson",
     "note": "The Grandma paint scheme - a Grave Digger classic, on the Ford body."},

    # ---------------------------------------------------------------------- Megalodon
    {"id": "megalodon", "key": "Megalodon", "year": 0,
     "name": "Megalodon", "driver": "",
     "note": "FELD's custom shark body. Megalodon is a multi-driver truck, so the base "
             "livery claims no driver. Baked into the shared shark body."},
    {"id": "megalodon-sanford-2022", "key": "MegalodonSanford", "year": 2022,
     "name": "Megalodon (2022)", "driver": "A. Sanford"},
    {"id": "megalodon-neon-2023", "key": "MegalodonNeon", "year": 2023,
     "name": "Megalodon (2023 Neon)", "driver": "",
     "note": "The neon edition of the shark paint."},
    {"id": "megalodon-fire", "key": "MegalodonFire", "year": 0,
     "name": "Megalodon (Fire)", "driver": "",
     "note": "The fire edition of the shark paint."},

    # ------------------------------------------------------------------------- Dragon
    {"id": "dragon", "key": "Dragon", "year": 0,
     "name": "Dragon", "driver": "",
     "note": "The pack's Dragon livery (2018CustomDragon), baked into the shared dragon "
             "body."},
    {"id": "dragon-fire", "key": "DragonFire", "year": 0,
     "name": "Dragon Fire", "driver": ""},
    {"id": "dragon-ice", "key": "DragonIce", "year": 0,
     "name": "Dragon Ice", "driver": ""},

    # ------------------------------------------------------------------------- Zombie
    {"id": "zombie", "key": "Zombie", "year": 0,
     "name": "Zombie", "driver": "Bari Musawwir",
     "note": "Zombie: the livery paints two atlases (the body and its extras), so the "
             "catalog row carries a skinsByMaterial pair."},

    # ------------------------------- the pack's other body models (one truck per distinct shape)
    # Each of these is a body model the first roster never used, so it is a new SILHOUETTE rather
    # than another paint job on a van.  One truck each: the roster is capped (~25) and a second
    # year swap of a shape the garage already shows would be padding.
    {"id": "schoolbus", "key": "ClassroomCrusher", "year": 2025,
     "name": "Classroom Crusher", "driver": "",
     "note": ("Classroom Crusher on the 2025 Custom School Bus body - the pack's only school bus, "
              "and its only livery. Baked into the shared schoolbus body.")},
    {"id": "peterbilt", "key": "LucasOilStabilizer2026", "year": 2026,
     "name": "Lucas Oil Stabilizer", "driver": "",
     "note": ("Lucas Oil Stabilizer on the 2022 Custom Peterbilt semi-tractor body. The pack's "
              "own label gives the year but names no driver, so none is claimed.")},
    {"id": "digatron", "key": "Digatron", "year": 2025,
     "name": "JCB Digatron", "driver": "",
     "note": ("JCB Digatron on the 2024 Custom Backhoe body - the construction machine, not a "
              "pickup. Baked into the shared backhoe body.")},
    {"id": "eltoroloco", "key": "ElToroLoco2023", "year": 2023,
     "name": "El Toro Loco", "driver": "",
     "note": ("El Toro Loco on the 2008 Custom Bull body: the bull's head and horns are the "
              "hood and roof. Multi-driver truck and the pack's own label names no driver for "
              "the 2023 paint, so none is claimed.")},
    {"id": "alieninvasion", "key": "AlienInvasion2016", "year": 2016,
     "name": "Alien Invasion", "driver": "",
     "note": ("Alien Invasion on the 2016 Custom UFO body - a flying saucer with a glass dome. "
              "Baked into the shared ufo body.")},

    # --------------------------------------------------------------------- Scooby-Doo!
    {"id": "scoobydoo", "key": "ScoobyDoo", "year": 0,
     "name": "Scooby-Doo!", "driver": "",
     "note": "FELD's custom Scooby-Doo! body. Multi-driver truck (Nicole Johnson debuted it "
             "in 2013, Bailey Shea drove 2015-2017) and the pack's skin names no driver, so "
             "none is claimed. The livery paints the dog body and its tail - two atlases, "
             "two JPEGs, one skinsByMaterial pair."},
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
        bodydir = os.path.join(BODIES, fam["dir"])
        if not os.path.isdir(bodydir):
            continue
        skin_mats = set(fam["skinMats"])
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
                if m not in skin_mats:
                    continue
                real = by_lower.get(f.lower())
                if real:
                    sel[m] = real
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
        skins[mat] = os.path.join(BODIES, rel)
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


def convert(family_id):
    """Export one shared body GLB: public/assets/models/trucks/bodies/<family>/body.glb."""
    fam = FAMILY_BY_ID.get(family_id)
    if fam is None:
        raise SystemExit("unknown body family %r (have: %s)" %
                         (family_id, ", ".join(f["id"] for f in FAMILIES)))
    bodydir = os.path.join(BODIES, fam["dir"])
    dts_source = fam.get("dts")
    dae = None if dts_source else os.path.join(bodydir, fam["dae"])
    if dae and not os.path.isfile(dae):
        raise SystemExit("missing dae " + dae)
    if dts_source and not os.path.isfile(os.path.join(bodydir, dts_source)):
        raise SystemExit("missing dts " + os.path.join(bodydir, dts_source))
    skin_path = None
    if fam.get("skin"):
        skin_path = os.path.join(BODIES, fam["skin"])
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
    report["meshes"] = len(meshes)
    report["tris_raw"] = tri_count(meshes)

    rebuild_materials(fam, bodydir, skin_path, report)

    # ---- normalise orientation / scale / placement --------------------------
    bake_world_transforms(meshes)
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

    # ---- decimate to budget -------------------------------------------------
    if report["tris"] > MAX_TRIS:
        for _pass in range(3):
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
    roster_keys = set(s["key"] for s in ROSTER)
    livers = discover_liveries()
    print("[skins] %d candidate liveries in the pack" % len(livers))
    manifest = {"texSize": TEX_SIZE, "families": {}, "liveries": {}}
    for fam in FAMILIES:
        manifest["families"][fam["id"]] = {"label": fam["label"],
                                           "mainMat": fam["mainMat"],
                                           "skinMats": fam["skinMats"]}
    done = 0
    for key in sorted(livers):
        rec = livers[key]
        fam = FAMILY_BY_ID[rec["family"]]
        entry = {"key": key, "family": rec["family"], "name": rec["name"],
                 "presets": rec["presets"], "origin": rec["origin"], "materials": {}}
        for mat in sorted(rec["materials"]):
            rel = rec["materials"][mat]
            im = bpy.data.images.load(os.path.join(BODIES, rel), check_existing=False)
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
        fam = FAMILY_BY_ID[rec["family"]]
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
        main_mat = fam["mainMat"] if fam["mainMat"] in rec["materials"] \
            else next(iter(rec["materials"]))
        ent = {
            "id": spec["id"],
            "name": spec["name"],
            "driver": spec.get("driver", ""),
            "family": fam["id"],
            "familyName": fam["label"],
            "body": body_url,
            "bodyUrl": body_url,
            "bodyPath": body_path,
            "hash": rev,
            "skin": os.path.basename(rec["materials"][main_mat]["src"]),
            "skinId": rec["key"],
            "skinMapUrl": main_url,
            "skinsByMaterial": skins,
            "lengthM": glb_meta.get("lengthM", TARGET_LEN),
            "tris": glb_meta.get("tris", 0),
            "bytes": os.path.getsize(glb),
            "skinBytes": sum(row["bytesByMat"].values()),
        }
        if spec.get("year"):
            ent["year"] = int(spec["year"])
        if rec.get("presets") and rec["presets"][0] != rec["key"]:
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
