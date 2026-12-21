# Tracks: download, import, pick

Tracks are pluggable. Each one is a folder under `public/assets/tracks/<id>/` and the game picks
one at boot from `localStorage['mj-track-id']`.

## The 3 commands

```bash
# 1. drop the BeamNG level .zip in C:/Users/Leon/Downloads   (nothing else to do)

# 2. import every new level zip you have not imported yet
python tools/import_track.py --auto

# 3. reload the game (http://localhost:8777) and pick the track:
#    the TRACKS button, bottom-right  ->  click the track  -> the page reloads onto it
```

`--auto` scans `C:/Users/Leon/Downloads/*.zip`, keeps the ones that are BeamNG levels (a
`levels/<Level>/<Level>.ter` plus `levels/<Level>/main/MissionGroup/**/items.level.json`), skips
anything already in the index, and imports the rest. It is safe to re-run: an up-to-date track is
skipped, a new level is added, and nothing already imported is touched.

Other forms:

```bash
python tools/import_track.py <zip>                    # import all levels in one zip
python tools/import_track.py <zip> --levels Foo       # just one level of it
python tools/import_track.py <zip> --track-id my-id   # choose the folder/id yourself
python tools/import_track.py <zip> --force            # re-import + re-convert props
python tools/import_track.py --no-props               # skip the .dae -> .glb conversion
python tools/import_track.py --list                   # what is imported
python tools/import_track.py --adopt-legacy           # copy the baked Allegiant track (once)
```

## Picking a track

- The **TRACKS** button (bottom-right, gold dot) opens the picker. It lists
  `public/assets/tracks/index.json`: name, import date, field size, source zip.
- Clicking a track stores its id under `localStorage['mj-track-id']` and **reloads the page**. The
  arena, its height field, its paint, its prop colliders and the truck's spawn are all built once at
  boot, so a reload is the simplest thing that is always correct.
- The console handle is `window.__TRACKS`:
  `list()` (the index rows), `selected()` (the id this page loaded), `select(id)` (store + reload),
  `open()` / `close()` (the overlay), `active` (what the running arena built).
- `__MJ.track` is the resolved definition the arena used (`id`, `name`, grid shape, spawn).

`allegiant2026` is the default: with no stored choice the game boots into the baked Allegiant 2026
Freestyle arena, exactly as it did before tracks were pluggable.

## What the importer needs from a level

| needs | why |
| --- | --- |
| `levels/<Level>/<Level>.ter` | the heightmap: `u8 version`, `u32 size`, then `size²` uint16 heights |
| `levels/<Level>/main/MissionGroup/**/items.level.json` | placements (JSON-lines): `TSStatic`, `DecalRoad`, `BeamNGVehicle` |
| a `TerrainBlock` record in one of those groups | `squareSize` / `maxHeight` / `position` — the world mapping of the heightmap. A level without one is refused rather than guessed at |
| `levels/<Level>/art/decals/main.materials.json` | optional: which maps each decal material uses. Without it the track simply has no paint |
| the level's `.dae` shapes for its props | converted to GLB with Blender |

Everything else is measured, never assumed:

- **height scale** = `maxHeight / 65535` from the level's own TerrainBlock;
- **floor elevation** = the modal height of the heightmap (the flat floor the level is built on);
  props, decals and the truck's spawn are all levelled against it;
- **play area** = the densest cluster of the level's ground evidence (DecalRoad spline nodes,
  spawned vehicles, props sitting on the floor), on an 8 m grid, cells with fewer than 2 points
  dropped, plus 2 m of margin — so a stray template decal 40 m off the field cannot stretch the grid.
  A level that places nothing falls back to the bounding box of its terrain relief. The footprint is
  then grown, if needed, to contain every prop that will be placed in it;
- **cell size** = the smallest cell from `0.5, 0.625, 0.75, 1.0, 1.25, 1.5, 2.0 m` (all integer
  multiples of `squareSize`) whose grid stays under 60 000 vertices, so a small stadium keeps the
  shipped 0.5 m resolution and a level twice as wide does not double the mesh;
- **spawn** = the flattest node near the middle of the footprint.

## What it writes

```
public/assets/tracks/index.json               [{ id, name, date, bounds, source }]
public/assets/tracks/<id>/meta.json           id, name, source, bounds, floor, cell, cols, rows, spawn, counts, report
public/assets/tracks/<id>/terrain.json        same schema as the original public/assets/track/terrain.json
public/assets/tracks/<id>/props.json          prop placements + DecalRoad splines (parse_level.py schema)
public/assets/tracks/<id>/vehicles.json       spawned BeamNGVehicle placements (the crush cars)
public/assets/tracks/<id>/decals.json         atlas tiles + normalised DecalRoad ribbons
public/assets/tracks/<id>/tex/atlas_*.png     the decal atlases this track paints with
public/assets/tracks/<id>/props/*.glb         the level's own props, converted from .dae
```

`<id>` is the level name kebab-cased (`WorldFinals25Freestyle` + `WorldFinals25Racing` →
`world-finals-25-freestyle`, `world-finals-25-racing`; `GlendaleWFCustomSkills` →
`glendale-wf-custom-skills`). `--track-id` overrides it. The **display name** comes from the level
name as written (`World Finals 25 Freestyle`).

The old `public/assets/track/*.json` files are still on disk: `tools/parse_ter.py`,
`parse_level.py` and `convert_decals.py` keep writing them, and `--adopt-legacy` is how
`allegiant2026` got its copy.

## Props: what gets placed and what does not

A `TSStatic` becomes a placed prop if it passes four gates:

1. its `shapeName` resolves to a `.dae` inside the zip (case-insensitive, prefix-tolerant — levels
   are copied around with stale `levels/<Other>/` prefixes);
2. that `.dae` is under 12 MB (a 300 MB stadium shell is not a prop);
3. Blender converts it and the mesh is prop-sized: `<= 25 000` triangles and `<= 60 m` on its
   longest axis;
4. it stands on the track: not parked under the floor (`y < -1 m`), and within 8 m of the
   footprint.

A pile of four or more identical placements of one model (same position, rotation and scale) is
dropped as level leftovers rather than drawn as a heap: Allegiant 2026 Racing parks 36 drag-tree
light stands at (0, 0) that way.

Each placement keeps its own position, the level's rotation matrix (a pitched ramp is not a yaw —
`rot3` carries the full 3×3 in three.js axes) and its scale vector (`scaleVec`, because levels
stretch ramp pieces non-uniformly). Every placed prop gets a static Jolt collider built from the
mesh it is drawn with; `collide: false` marks a prop that is visual only.

**Anything that does not make it is reported, never silently dropped:** the run summary prints it
and `meta.json["report"]` keeps the full list under `art` — `missing from the archive`,
`skipped: too large to convert`, `parked 14.3 m under the floor`, `24 m outside the footprint (level
art, not placed)`, `level art (3084 tris, 167 m) - converted, not placed`, `conversion failed: …`.

Level art is deliberately not shipped: stadium shells, crowd meshes, mountain backdrops and the
250 m quarter-mile displays are the game's own job (`buildStadium`), and they are the reason a level
zip is 500-800 MB. What a track brings is its dirt, its paint, its ramps, its props and its wrecks.

## Limits worth knowing

- **A level without a `TerrainBlock` record cannot be imported** (no squareSize/maxHeight → no world
  mapping). The importer says so and moves on.
- **Decal splines whose material the level does not define are skipped.** BeamNG ships some decal
  materials in the base game (the `EdgeBlend_*` terrain-edge blends); they are counted and named in
  the run summary.
- **One zip can hold several levels.** `WorldFinals25.zip` has a Freestyle and a Racing level; both
  are imported as their own tracks.
- **The terrain is cropped to the level's play area**, so the grass/asphalt/stadium floor outside it
  is not shipped. A track gets a concrete apron around its grid instead of the game's Allegiant bowl
  (whose 42 × 68 m superellipse would stand in the middle of a 160 m field).
- **The banked/pitched props are placed with the level's own rotation and scale**, so a ramp that
  the level tilted 28° comes in tilted 28°.
- Re-running with no `--force` reuses the converted GLBs (in `tools/.cache/tracks/`) and only
  rebuilds the JSON.

## Verified imports

| id | name | grid | relief | props | wrecks | decal splines |
| --- | --- | --- | --- | --- | --- | --- |
| `allegiant2026` | Allegiant 2026 Freestyle | 161 × 261 @ 0.5 m | 3.4 m | 3 | 4 | 516 |
| `world-finals-25-freestyle` | World Finals 25 Freestyle | 330 × 165 @ 0.5 m | 10.2 m | 4 | 11 | 592 |
| `world-finals-25-racing` | World Finals 25 Racing | 318 × 155 @ 0.5 m | 10.2 m | 4 | 11 | 339 |
| `glendale-wf-custom-skills` | Glendale WF Custom Skills | 356 × 147 @ 0.625 m | 12.9 m | 159 | 0 | 470 |
| `allegiant-2026-racing` | Allegiant 2026 Racing | 180 × 280 @ 0.5 m | 3.4 m | 3 | 4 | 336 |

`allegiant2026` is the baked track the game shipped with (`--adopt-legacy`); the other four were
imported from the zips in Downloads. `WorldFinals25.zip` and `Allegiant2026Fall.zip` each hold two
levels, so each gives two tracks — the Racing layouts are two-lane courses built from the same
stadium.

## Tooling it reuses

The importer does not re-implement anything that was already measured and verified:

- `tools/parse_ter.py` — the `.ter` container decode, the box-mean downsample, the row flip
  (imported as a module; only the crop rectangle comes from the footprint rule above);
- `tools/parse_level.py` — placements, the Z-up → Y-up mapping, yaw from the rotation matrix
  (imported; its two Allegiant-specific knobs, the prop-pack tag and the decal-group list, are set
  per level at call time, and `jbeam`/`jBeam` is normalised because World Finals 25 spells it
  lowercase);
- `tools/convert_decals.py` — the DDS/BC3 decode and the atlas packer (imported; its paths, its
  material json and its map lookup are pointed at the level being imported, and the sheet rows are
  sized from the level's material table so a level with more than 16 tiles cannot overwrite a sheet);
- Blender (`C:/Program Files/Blender Foundation/Blender 4.5/blender.exe`, override with `BLENDER=`)
  for `.dae` → `.glb`, the same COLLADA → glTF Y-up path `convert_track.py` uses.
