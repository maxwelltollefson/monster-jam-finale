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
python tools/import_track.py <zip> --name "My Track"  # display name for a single-track import
python tools/import_track.py <zip> --force            # re-import + re-convert props
python tools/import_track.py --no-props               # skip the .dae -> .glb conversion
python tools/import_track.py --list                   # what is imported
python tools/import_track.py --adopt-legacy           # copy the baked Allegiant track (once)
```

`--name` is only for a zip that yields ONE track (ATL25FS's level name is `ATL25FS`, which the
kebab/pretty rules turn into "ATL 25"); a two-level zip takes its names from the level names, e.g.
`Atlanta2009freestyle`/`Atlanta2009racing` -> "Atlanta 2009 Freestyle" / "Atlanta 2009 Racing".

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
| `atlanta-2009-freestyle` | Atlanta 2009 Freestyle | 279 × 184 @ 0.5 m | 3.8 m | 39 | 28 | 288 |
| `atlanta-2009-racing` | Atlanta 2009 Racing | 279 × 184 @ 0.5 m | 3.8 m | 32 | 28 | 183 |
| `atlanta-25-freestyle` | Atlanta 2025 Freestyle | 598 × 71 @ 0.78 m | 2.7 m | 4 | 8 | 641 |
| `las-vegas-fs-mania` | Las Vegas Freestyle Mania | 352 × 138 @ 0.75 m | 9.5 m | 444 | 0 | 880 |
| `mj-detroit-2022-freestyle` | MJ Detroit 2022 Freestyle | 297 × 172 @ 0.5 m | 4.8 m | 0 | 2 | 627 |
| `mj-detroit-2022-racing` | MJ Detroit 2022 Racing | 297 × 172 @ 0.5 m | 4.8 m | 0 | 2 | 512 |

`allegiant2026` is the baked track the game shipped with (`--adopt-legacy`); the other ten were
imported from the zips in Downloads. `WorldFinals25.zip`, `Allegiant2026Fall.zip` and
`Atlanta2009.zip` each hold two levels, so each gives two tracks — the Racing layouts are two-lane
courses built from the same stadium. `MJ_Detroit_2022.zip` also holds two levels (`...F` /
`...R`) but NEITHER has a `DragTriggersL/R` group (no `startTrig`/`finishTrig` anywhere), so no
`racing.json` can be derived and both rows are freestyle arenas; authoring a race route for the R
layout would mean `tools/build_race_lanes.py`.

### Levels that trip the importer (all fixed generically, re-run `--auto` to reproduce)

- **squareSize other than 0.125 m.** Atlanta 25's TerrainBlock says `squareSize 0.129999995`, where
  no rung of the 0.125 m cell ladder is a whole number of heightmap samples (0.5 / 0.13 = 3.85).
  `cell_ladder(square)` now snaps each rung up to the next sample count (4 × 0.13 = 0.52 m) and
  `crop_terrain` compares the sample factor with a relative tolerance. 0.125 m levels are unchanged.
- **A decal material table split over several files.** Atlanta 2009 keeps the dirt marks in
  `art/decals/main.materials.json` and its paint in `art/decals/TrackPaint/main.materials.json`;
  reading only the first one dropped all 122 `BM_TrackPaint_*` splines as "not defined by the
  level". `convert_decals.convert_track()` now fills its table in from the level's other decal
  tables for the materials the splines actually use — and only those, so a level whose primary
  table is complete converts byte-identically.
- **A decal map the archive does not ship.** Both 2009-era and 2025-era levels reference decal art
  that only exists in the base game (`BM_TireTreads_a.color.dds`, `BM_DirtTop_b.color.dds`,
  the `ChaulkLine`/`trackasset*`/`DirtRoad_variation_*` families). One absent map used to raise and
  abort the whole paint layer; now that one tile degrades to its flat `baseColorFactor` (with a
  `note` in decals.json naming the missing file) and the rest of the level still paints. Splines
  whose *material* the level never defines are still dropped and counted, as before.
- **BC1 and BC4 DDS.** `decode_dds` only handled 16-byte blocks: a `DXT1` map or a `BC4U`/dxgi-80
  single-channel mask (Atlanta 2009's `t_dirt_road_flows_o.data.DDS`) crashed on the reshape. Both
  now decode with their 8-byte block layout, and a mip-chain payload is sliced to its top level.
- **A level that groups its leftovers in a SimGroup named `hidden`.** Vegas FS Mania sets no
  `hidden: true` on any TSStatic, yet its 361 concrete blocks sit correctly ON the sculpted dirt
  (measured: block bottom vs terrain under it, median −0.13 m) — so the group name is only
  organisation, not visibility, and the blocks are placed like any other prop. Honour the flag,
  never the folder name.
- **A level name that ends in a lone layout letter** (`MJ_Detroit_2022F` + `...R`). `TOKEN_RE` had
  no alternative for a short CAPS token that is not followed by lowercase, so the trailing letter
  was dropped and BOTH levels kebabed to `detroit-2022` — the second import silently overwrote the
  first and left one track on disk holding the other level's data. Now the token survives
  (`mj-detroit-2022-f`) and `layout_initials()` expands a lone `F`/`R` into
  `Freestyle`/`Racing` for the id and the display name when the same zip ships the sibling layout
  (`mj-detroit-2022-freestyle` / "MJ Detroit 2022 Freestyle"). `import_zip` also refuses to run
  when two levels of one zip resolve to the same id, instead of overwriting.
- **Wrecks parked in a group other than `SpawnedVehicles`.** Detroit has no `SpawnedVehicles`
  group at all: its two `CookiesCrushCars` sit in `Daes`, beside the prop stash. `parse_level.py`
  now reads the other groups ONLY when `SpawnedVehicles` is absent, so Atlanta 2009's 29 spare cars
  in `busstack` / `racingcars` stay ignored and every other track's `vehicles.json` is unchanged.
  `cookiescrushcars` is in `WRECK_JBEAMS` (it is the Cookies crush-car pack the game already
  ships) — without that the arena skips those placements as hero trucks.
- **A prop mesh that is really a parts stash.** `BMJ_Props.dae` (23,132 tris, 121.7 × 3.4 × 60.8 m)
  is rejected as level art, which is right: measured per material, only the `8Pack_Tires` stack is
  inside the field (x 8.4..9.6, z −26.3..−22.3), the pipes run 42 m past the east edge and the
  trench boxes / both BF ramps sit 8–16 m outside the cropped field, floating 1.2–3.7 m above the
  dirt (authored at the placement origin's height). Detroit therefore places 0 props and its course
  is the sculpted dirt plus 627 painted DecalRoads.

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
