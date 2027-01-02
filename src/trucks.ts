import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { mergeStaticByMaterial, mergeSummary, weldMirrorMaterials } from './truckMerge';
import { detectDevice } from './quality';
import type { EnginePlacement } from './chassisDetail';

/**
 * Truck catalog + hero-body loading.
 *
 * BODIES AND LIVERIES ARE SEPARATE ASSETS.  The Beam-Monsters pack paints ~300 liveries onto 41
 * body models; the roster is 25 DISTINCT trucks over 25 of those bodies (one truck per body, no
 * year/colour variants) in popularity order, so
 * `tools/convert_trucks.py` ships one shared GLB per body family
 * (`assets/models/trucks/bodies/<family>/body.glb`, carrying only the family's default paint)
 * plus a 1024 px JPEG per livery (`assets/tex/skins/<truck id>.jpg`).  A catalog row is
 * { bodyUrl, skinMapUrl, skinsByMaterial }; at runtime this module mounts the shared body and
 * swaps the livery onto the family's `BM_Body_*` material slots.  Everything else on the body
 * (bolts, lexan, fibreglass, lens/lights) keeps the maps baked into the GLB.
 *
 * MEMORY.  Clicking through 60 trucks must not load 60 meshes.  The parsed GLB is cached per
 * family as a prototype (geometry + baked textures), an instance is a clone that shares that
 * geometry and owns only its materials, and the livery JPEGs go through a small LRU.  Geometry
 * in flight is therefore bounded by the number of families touched, not by the roster size.
 *
 * CACHE BUSTING.  A body lives at a fixed path, so re-exporting it changes the bytes but not
 * the URL — and the service worker happily served the copy an installed PWA had cached on its
 * first visit (correct livery, wrong body, for ever).  `python tools/convert_trucks.py
 * --catalog` therefore writes every catalog URL as `...?v=<sha1 of the file>`, and public/sw.js
 * only serves a URL cache-first when it carries that `v=` stamp; anything else is network-first
 * with a cache fallback.  FALLBACK_TRUCKS below deliberately carries NO stamp: it is the path
 * used when the catalog itself could not be fetched, so its URLs must stay network-first rather
 * than risk pinning a stale hash.
 *
 * Everything in here degrades to a no-op when those files are absent: the catalog falls back to
 * FALLBACK_TRUCKS and loadTruckBody() returns null, so the procedural shell stays on the truck.
 */

/** Bumper-to-tailgate length (m) every hero body is normalised to — 17 ft Monster Jam shell. */
export const BODY_LENGTH_M = 5.18;

const CATALOG_URL = './assets/models/trucks/trucks.json';
/**
 * THE truck-pick key. One canonical key for the whole game: src/trucks.ts reads it, src/garage.ts
 * writes it, src/heroModel.ts loads the body it names.
 *
 * It used to be two: the garage wrote `mj-truck-id` while this module read `mj-truck`, so a probe
 * (or anything else) writing only the garage's key was ignored and a stale `mj-truck-id` could
 * disagree with `mj-truck`. LEGACY_STORAGE_KEY is read ONCE as a fallback and then migrated onto
 * the canonical key (and dropped), so a player who picked a truck before the fix keeps it.
 */
const STORAGE_KEY = 'mj-truck';
const LEGACY_STORAGE_KEY = 'mj-truck-id';

export interface TruckDef {
  id: string;
  name: string;
  driver: string;
  /** Path relative to the site root, e.g. `assets/models/trucks/bodies/chevy/body.glb?v=1b39c9fac6`. */
  body: string;
  /** Same as `body`; the catalog writes both so either name reads naturally. */
  bodyUrl?: string;
  /** Livery JPEG for the family's main skin material (`assets/tex/skins/gd42-aanderson-2026.jpg?v=…`). */
  skinMapUrl?: string;
  /** Livery JPEG per material slot — for bodies that paint more than one atlas. */
  skinsByMaterial?: Record<string, string>;
  /** Body family the truck is built on (`willys`, `chevy`, `ford`, `shark`, `dragon`, …). */
  family?: string;
  /** Display name of the family, used to group the garage list. */
  familyName?: string;
  /** Model year the livery depicts, when the pack's own label gives one. */
  year?: number;
  /** Popularity rank from the catalog (1 = the most famous truck).  The catalog is written in
   *  rank order, so the garage's list order already is this ranking; the field labels it. */
  rank?: number;
  /**
   * WHERE THE ENGINE SITS — `'front'` for the Willman pack's trucks (engine in the nose, gearbox
   * behind it, radiator in the grille) and `'mid'` (or absent) for everything else, which is the
   * kit's authored mid-engine truck. Written by tools/convert_trucks.py from the FAMILIES table
   * and WHITELISTED in toDef() below: a catalog field that toDef does not copy is invisible to the
   * whole game (the `rank` trap).
   */
  enginePlacement?: EnginePlacement;
  /** The pack's livery id (`GraveDigger42_AAnderson2026`) — provenance, never fetched. */
  skinId?: string;
  /** Source .dds the livery JPEG was decoded from. */
  skin?: string;
  /** Every livery atlas baked into the GLB (legacy rows only). */
  skins?: string[];
  /** Content hash of the body GLB, written by tools/convert_trucks.py --catalog. */
  hash?: string;
  lengthM?: number;
  tris?: number;
  bytes?: number;
  skinBytes?: number;
  note?: string;
}

export const DEFAULT_TRUCK_ID = 'sonuvadigger';

/**
 * Menu content before (or without) the generated catalog.  Mirrors trucks.json
 * (tools/convert_trucks.py); no `?v=` stamps on purpose — see the header.
 */
export const FALLBACK_TRUCKS: TruckDef[] = [
  // ONE ENTRY PER TRUCK, IN POPULARITY ORDER (mirrors trucks.json rows 1..25 exactly).  The
  // roster is capped at 25 distinct trucks over 25 body families - no year / colour / driver
  // variant of anything, so the garage can never show one silhouette twice - and the order is
  // a fan's ranking: Grave Digger, Son-uva Digger, Megalodon, El Toro Loco, Zombie, Scooby-Doo,
  // Monster Mutt, Grave Digger the Legend, Jurassic Attack, Kraken, ...  trucks.json carries the
  // same order plus an explicit `rank` per row.
  {
    id: 'gravedigger', name: 'Grave Digger', driver: 'Dennis Anderson', year: 2021,
    family: 'chevy', familyName: 'Grave Digger',
    body: 'assets/models/trucks/bodies/chevy/body.glb',
    skinMapUrl: 'assets/tex/skins/gravedigger.jpg',
    lengthM: 5.18,
  },
  {
    id: 'sonuvadigger', name: 'Son-uva Digger', driver: 'Ryan Anderson', year: 2024,
    family: 'willys', familyName: 'Son-uva Digger',
    body: 'assets/models/trucks/bodies/willys/body.glb',
    skinMapUrl: 'assets/tex/skins/sonuvadigger.jpg',
    lengthM: 5.18,
  },
  {
    id: 'megalodon', name: 'Megalodon', driver: '',
    family: 'shark', familyName: 'Megalodon',
    body: 'assets/models/trucks/bodies/shark/body.glb',
    skinMapUrl: 'assets/tex/skins/megalodon.jpg',
    lengthM: 5.18,
  },
  {
    id: 'eltoroloco', name: 'El Toro Loco', driver: '', year: 2023,
    family: 'bull', familyName: 'El Toro Loco',
    body: 'assets/models/trucks/bodies/bull/body.glb',
    skinMapUrl: 'assets/tex/skins/eltoroloco.jpg',
    lengthM: 5.18,
  },
  {
    id: 'zombie', name: 'Zombie', driver: 'Bari Musawwir',
    family: 'zombie', familyName: 'Zombie',
    body: 'assets/models/trucks/bodies/zombie/body.glb',
    skinMapUrl: 'assets/tex/skins/zombie.jpg',
    skinsByMaterial: {
      BM_Body_2008CustomZombie: 'assets/tex/skins/zombie.jpg',
      BM_Body_2008CustomZombie_Extras: 'assets/tex/skins/zombie.extras.jpg',
    },
    lengthM: 5.18,
  },
  {
    id: 'scoobydoo', name: 'Scooby-Doo!', driver: '',
    family: 'scooby', familyName: 'Scooby-Doo!',
    body: 'assets/models/trucks/bodies/scooby/body.glb',
    skinMapUrl: 'assets/tex/skins/scoobydoo.jpg',
    skinsByMaterial: {
      BM_Body_2013CustomScooby: 'assets/tex/skins/scoobydoo.jpg',
      BM_Body_2013CustomScooby_Tail: 'assets/tex/skins/scoobydoo.tail.jpg',
    },
    lengthM: 5.18,
  },
  {
    id: 'monstermutt', name: 'Monster Mutt', driver: '', year: 2016,
    family: 'mutt', familyName: 'Monster Mutt',
    body: 'assets/models/trucks/bodies/mutt/body.glb',
    skinMapUrl: 'assets/tex/skins/monstermutt.jpg',
    lengthM: 5.18,
  },
  {
    id: 'gravediggerlegend', name: 'Grave Digger the Legend', driver: 'Adam Anderson', year: 2011,
    family: 'ford', familyName: 'Grave Digger the Legend',
    body: 'assets/models/trucks/bodies/ford/body.glb',
    skinMapUrl: 'assets/tex/skins/gravediggerlegend.jpg',
    lengthM: 5.18,
  },
  {
    id: 'jurassicattack', name: 'Jurassic Attack', driver: 'D. Widner', year: 2025,
    family: 'jurassic', familyName: 'Jurassic Attack',
    body: 'assets/models/trucks/bodies/jurassic/body.glb',
    skinMapUrl: 'assets/tex/skins/jurassicattack.jpg',
    lengthM: 5.18,
  },
  {
    id: 'kraken', name: 'Kraken', driver: '', year: 2019,
    family: 'kraken', familyName: 'Kraken',
    body: 'assets/models/trucks/bodies/kraken/body.glb',
    skinMapUrl: 'assets/tex/skins/kraken.jpg',
    skinsByMaterial: {
      BM_body_2019CustomKraken: 'assets/tex/skins/kraken.jpg',
      BM_Body_2008CadillacEscalade: 'assets/tex/skins/kraken.cadillac-escalade.jpg',
    },
    lengthM: 5.18,
  },
  {
    id: 'thunderoarus', name: 'ThunderROARus', driver: '', year: 2023,
    family: 'robotdino', familyName: 'ThunderROARus',
    body: 'assets/models/trucks/bodies/robotdino/body.glb',
    skinMapUrl: 'assets/tex/skins/thunderoarus.jpg',
    lengthM: 5.18,
  },
  {
    id: 'dragon', name: 'Dragon', driver: '',
    family: 'dragon', familyName: 'Dragon',
    body: 'assets/models/trucks/bodies/dragon/body.glb',
    skinMapUrl: 'assets/tex/skins/dragon.jpg',
    lengthM: 5.18,
  },
  {
    id: 'soldierfortune', name: 'Soldier Fortune', driver: '', year: 2015,
    family: 'soldier', familyName: 'Soldier Fortune',
    body: 'assets/models/trucks/bodies/soldier/body.glb',
    skinMapUrl: 'assets/tex/skins/soldierfortune.jpg',
    lengthM: 5.18,
  },
  {
    id: 'bakugandragonoid', name: 'Bakugan Dragonoid', driver: '', year: 2019,
    family: 'dragonoid', familyName: 'Bakugan Dragonoid',
    body: 'assets/models/trucks/bodies/dragonoid/body.glb',
    skinMapUrl: 'assets/tex/skins/bakugandragonoid.jpg',
    lengthM: 5.18,
  },
  {
    id: 'mohawkwarrior', name: 'Mohawk Warrior', driver: '', year: 2016,
    family: 'mohawk', familyName: 'Mohawk Warrior',
    body: 'assets/models/trucks/bodies/mohawk/body.glb',
    skinMapUrl: 'assets/tex/skins/mohawkwarrior.jpg',
    lengthM: 5.18,
  },
  {
    id: 'earthshaker', name: 'EarthShaker', driver: '', year: 2017,
    family: 'earthshaker', familyName: 'EarthShaker',
    body: 'assets/models/trucks/bodies/earthshaker/body.glb',
    skinMapUrl: 'assets/tex/skins/earthshaker.jpg',
    lengthM: 5.18,
  },
  {
    id: 'knucklehead', name: 'KnuckleHead', driver: '', year: 2015,
    family: 'knucklehead', familyName: 'KnuckleHead',
    body: 'assets/models/trucks/bodies/knucklehead/body.glb',
    skinMapUrl: 'assets/tex/skins/knucklehead.jpg',
    lengthM: 5.18,
  },
  {
    id: 'piratescurse', name: 'Pirate\'s Curse', driver: '',
    family: 'pirate', familyName: 'Pirate\'s Curse',
    body: 'assets/models/trucks/bodies/pirate/body.glb',
    skinMapUrl: 'assets/tex/skins/piratescurse.jpg',
    lengthM: 5.18,
  },
  {
    id: 'tasmaniandevil', name: 'Tasmanian Devil', driver: '',
    family: 'taz', familyName: 'Tasmanian Devil',
    body: 'assets/models/trucks/bodies/taz/body.glb',
    skinMapUrl: 'assets/tex/skins/tasmaniandevil.jpg',
    lengthM: 5.18,
  },
  {
    id: 'velociraptor', name: 'Velociraptor', driver: 'D. Olfert', year: 2023,
    family: 'velociraptor', familyName: 'Velociraptor',
    body: 'assets/models/trucks/bodies/velociraptor/body.glb',
    skinMapUrl: 'assets/tex/skins/velociraptor.jpg',
    lengthM: 5.18,
  },
  {
    id: 'alieninvasion', name: 'Alien Invasion', driver: '', year: 2016,
    family: 'ufo', familyName: 'Alien Invasion',
    body: 'assets/models/trucks/bodies/ufo/body.glb',
    skinMapUrl: 'assets/tex/skins/alieninvasion.jpg',
    lengthM: 5.18,
  },
  {
    id: 'spiderman', name: 'Spider-Man', driver: '', year: 2023,
    family: 'spider', familyName: 'Spider-Man',
    body: 'assets/models/trucks/bodies/spider/body.glb',
    skinMapUrl: 'assets/tex/skins/spiderman.jpg',
    lengthM: 5.18,
  },
  {
    id: 'peterbilt', name: 'Lucas Oil Stabilizer', driver: '', year: 2026,
    family: 'peterbilt', familyName: 'Lucas Oil Stabilizer',
    body: 'assets/models/trucks/bodies/peterbilt/body.glb',
    skinMapUrl: 'assets/tex/skins/peterbilt.jpg',
    lengthM: 5.18,
  },
  {
    id: 'digatron', name: 'JCB Digatron', driver: '', year: 2025,
    family: 'backhoe', familyName: 'JCB Digatron',
    body: 'assets/models/trucks/bodies/backhoe/body.glb',
    skinMapUrl: 'assets/tex/skins/digatron.jpg',
    lengthM: 5.18,
  },
  {
    id: 'schoolbus', name: 'Classroom Crusher', driver: '', year: 2025,
    family: 'schoolbus', familyName: 'Classroom Crusher',
    body: 'assets/models/trucks/bodies/schoolbus/body.glb',
    skinMapUrl: 'assets/tex/skins/schoolbus.jpg',
    lengthM: 5.18,
  },
  // ---- the two chassis packs (Willman, CRC): one truck per NEW body silhouette -------
  // Appended after the 25: the catalog's `rank` 26..29 is the same order. One entry per
  // body model - the packs' second paints (Avenger's 45 Bel Air liveries, Hot Wheels
  // 2002/2004/2006 + High Roller + Bob & Tom, Monster Patrol's Taurus/NWO stablemates)
  // are deliberately NOT here: one truck per truck NAME and per body.
  {
    id: 'avenger', name: 'Avenger', driver: '',
    family: 'belair', familyName: 'Avenger',
    body: 'assets/models/trucks/bodies/belair/body.glb',
    skinMapUrl: 'assets/tex/skins/avenger.jpg',
    lengthM: 5.18,
  },
  {
    id: 'hotwheels', name: 'Hot Wheels', driver: '', year: 2001,
    family: 'f250', familyName: 'Hot Wheels',
    body: 'assets/models/trucks/bodies/f250/body.glb',
    skinMapUrl: 'assets/tex/skins/hotwheels.jpg',
    enginePlacement: 'front',
    lengthM: 5.18,
  },
  {
    id: 'brutus', name: 'Brutus', driver: '',
    family: 'k9', familyName: 'Brutus',
    body: 'assets/models/trucks/bodies/k9/body.glb',
    skinMapUrl: 'assets/tex/skins/brutus.jpg',
    lengthM: 5.18,
  },
  {
    id: 'monsterpatrol', name: 'Monster Patrol', driver: '', year: 1993,
    family: 'silverado', familyName: 'Monster Patrol',
    body: 'assets/models/trucks/bodies/silverado/body.glb',
    skinMapUrl: 'assets/tex/skins/monsterpatrol.jpg',
    enginePlacement: 'front',
    lengthM: 5.18,
  },
  // THE CAREER BLANK SHELLS, appended after the 25-truck roster (they ride on four of its body
  // families and ship no new GLB: only the generated flat grey livery is new).  Mirrors the last
  // four rows of trucks.json so a career start body still resolves when the catalog fetch fails —
  // without them `pickDef()` would quietly show the default Grave Digger-family truck instead of
  // the blank grey shell the career thinks the player is driving.
  {
    id: 'blankpanel', name: 'Plain Panel Van (1951 Ford)', driver: '',
    family: 'ford', familyName: '1951 Ford Panel Van',
    body: 'assets/models/trucks/bodies/ford/body.glb',
    skinMapUrl: 'assets/tex/skins/blankpanel.jpg',
    lengthM: 5.18,
  },
  {
    id: 'blankwillys', name: 'Plain Panel Van (1948 Willys)', driver: '',
    family: 'willys', familyName: '1948 Willys Panel Van',
    body: 'assets/models/trucks/bodies/willys/body.glb',
    skinMapUrl: 'assets/tex/skins/blankwillys.jpg',
    lengthM: 5.18,
  },
  {
    id: 'blankpeterbilt', name: 'Plain Long-Nose (Peterbilt)', driver: '',
    family: 'peterbilt', familyName: '2022 Custom Peterbilt',
    body: 'assets/models/trucks/bodies/peterbilt/body.glb',
    skinMapUrl: 'assets/tex/skins/blankpeterbilt.jpg',
    lengthM: 5.18,
  },
  {
    id: 'blankskull', name: 'Plain Skull Shell', driver: '',
    family: 'knucklehead', familyName: '2015 Custom Skull',
    body: 'assets/models/trucks/bodies/knucklehead/body.glb',
    skinMapUrl: 'assets/tex/skins/blankskull.jpg',
    lengthM: 5.18,
  },

  // ---- ranks 30..49 + the four career blank shells: the second-wave families, mirrored
  // from public/assets/models/trucks/trucks.json so a failed catalog fetch still lists them.
  {
    id: 'maxd', name: 'Max-D', driver: '', year: 2016, rank: 30, family: 'maxd', familyName: 'Max-D', body: 'assets/models/trucks/bodies/maxd/body.glb', skinMapUrl: 'assets/tex/skins/maxd.jpg', enginePlacement: 'front', lengthM: 5.18,
  },
  {
    id: 'outlaw', name: 'Outlaw', driver: '', year: 2011, rank: 31, family: 'outlaw', familyName: 'Outlaw', body: 'assets/models/trucks/bodies/outlaw/body.glb', skinMapUrl: 'assets/tex/skins/outlaw.jpg', enginePlacement: 'front', lengthM: 5.18,
  },
  {
    id: 'bigfoot', name: 'Bigfoot', driver: '', rank: 32, family: 'bigfoot', familyName: 'Bigfoot', body: 'assets/models/trucks/bodies/bigfoot/body.glb', skinMapUrl: 'assets/tex/skins/bigfoot.jpg', lengthM: 5.18,
  },
  {
    id: 'thor', name: 'Thor', driver: '', year: 2023, rank: 33, family: 'thor', familyName: 'Thor', body: 'assets/models/trucks/bodies/thor/body.glb', skinMapUrl: 'assets/tex/skins/thor.jpg', lengthM: 5.18,
  },
  {
    id: 'panther', name: 'Black Panther', driver: '', year: 2023, rank: 34, family: 'panther', familyName: 'Black Panther', body: 'assets/models/trucks/bodies/panther/body.glb', skinMapUrl: 'assets/tex/skins/panther.jpg', lengthM: 5.18,
  },
  {
    id: 'ironman', name: 'Iron Man', driver: '', year: 2023, rank: 35, family: 'ironman', familyName: 'Iron Man', body: 'assets/models/trucks/bodies/ironman/body.glb', skinMapUrl: 'assets/tex/skins/ironman.jpg', lengthM: 5.18,
  },
  {
    id: 'sparkle', name: 'Sparkle Smash', driver: '', year: 2024, rank: 36, family: 'sparkle', familyName: 'Sparkle Smash', body: 'assets/models/trucks/bodies/sparkle/body.glb', skinMapUrl: 'assets/tex/skins/sparkle.jpg', lengthM: 5.18,
  },
  {
    id: 'bluethunder', name: 'Blue Thunder', driver: '', year: 2014, rank: 37, family: 'bluethunder', familyName: 'Blue Thunder', body: 'assets/models/trucks/bodies/bluethunder/body.glb', skinMapUrl: 'assets/tex/skins/bluethunder.jpg', lengthM: 5.18,
  },
  {
    id: 'wreckingcrew', name: 'Wrecking Crew', driver: '', rank: 38, family: 'wreckingcrew', familyName: 'Wrecking Crew', body: 'assets/models/trucks/bodies/wreckingcrew/body.glb', skinMapUrl: 'assets/tex/skins/wreckingcrew.jpg', lengthM: 5.18,
  },
  {
    id: 'nea', name: 'N.E.A.', driver: '', year: 2014, rank: 39, family: 'nea', familyName: 'N.E.A.', body: 'assets/models/trucks/bodies/nea/body.glb', skinMapUrl: 'assets/tex/skins/nea.jpg', lengthM: 5.18,
  },
  {
    id: 'whiplash', name: 'Whiplash', driver: '', year: 2018, rank: 40, family: 'whiplash', familyName: 'Whiplash', body: 'assets/models/trucks/bodies/whiplash/body.glb', skinMapUrl: 'assets/tex/skins/whiplash.jpg', lengthM: 5.18,
  },
  {
    id: 'tmnt', name: 'Teenage Mutant Ninja Turtles', driver: '', rank: 41, family: 'tmnt', familyName: 'Teenage Mutant Ninja Turtles', body: 'assets/models/trucks/bodies/tmnt/body.glb', skinMapUrl: 'assets/tex/skins/tmnt.jpg', enginePlacement: 'front', lengthM: 5.18,
  },
  {
    id: 'shellshocked', name: 'Shell Shocked', driver: '', rank: 42, family: 'shellshocked', familyName: 'Shell Shocked', body: 'assets/models/trucks/bodies/shellshocked/body.glb', skinMapUrl: 'assets/tex/skins/shellshocked.jpg', lengthM: 5.18,
  },
  {
    id: 'sniper', name: 'Sniper', driver: '', rank: 43, family: 'sniper', familyName: 'Sniper', body: 'assets/models/trucks/bodies/sniper/body.glb', skinMapUrl: 'assets/tex/skins/sniper.jpg', enginePlacement: 'front', lengthM: 5.18,
  },
  {
    id: 'bearfoot', name: 'Bear Foot', driver: '', rank: 44, family: 'bearfoot', familyName: 'Bear Foot', body: 'assets/models/trucks/bodies/bearfoot/body.glb', skinMapUrl: 'assets/tex/skins/bearfoot.jpg', enginePlacement: 'front', lengthM: 5.18,
  },
  {
    id: 'firestorm', name: 'Team Hot Wheels Firestorm', driver: '', year: 2012, rank: 45, family: 'firestorm', familyName: 'Team Hot Wheels Firestorm', body: 'assets/models/trucks/bodies/firestorm/body.glb', skinMapUrl: 'assets/tex/skins/firestorm.jpg', enginePlacement: 'front', lengthM: 5.18,
  },
  {
    id: 'equalizer', name: 'Equalizer', driver: '', rank: 46, family: 'equalizer', familyName: 'Equalizer', body: 'assets/models/trucks/bodies/equalizer/body.glb', skinMapUrl: 'assets/tex/skins/equalizer.jpg', enginePlacement: 'front', lengthM: 5.18,
  },
  {
    id: 'wreckdeck', name: 'Wreck Deck', driver: '', rank: 47, family: 'wreckdeck', familyName: 'Wreck Deck', body: 'assets/models/trucks/bodies/wreckdeck/body.glb', skinMapUrl: 'assets/tex/skins/wreckdeck.jpg', lengthM: 5.18,
  },
  {
    id: 'axe', name: 'Axe', driver: '', rank: 48, family: 'axe', familyName: 'Axe', body: 'assets/models/trucks/bodies/axe/body.glb', skinMapUrl: 'assets/tex/skins/axe.jpg', lengthM: 5.18,
  },
  {
    id: 'nomad', name: 'Beam-Monsters Nomad', driver: '', rank: 49, family: 'nomad', familyName: 'Beam-Monsters Nomad', body: 'assets/models/trucks/bodies/nomad/body.glb', skinMapUrl: 'assets/tex/skins/nomad.jpg', lengthM: 5.18,
  },
];

// ------------------------------------------------------------------ helpers ----

/** Resolve a catalog path to a URL that works from the page (dev server or a sub-path deploy). */
function assetUrl(p: string): string {
  const s = String(p ?? '').trim();
  if (!s) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith('//') || s.startsWith('/') || s.startsWith('./') || s.startsWith('../')) {
    return s;
  }
  return './' + s;
}

/**
 * URL of the truck's body GLB, stamped with a content hash whenever one is known.
 *
 * A stamped URL is immutable — the service worker answers it from the cache without asking, so a
 * truck loads instantly on the second visit and a re-exported body (new hash, new URL) can never
 * be confused with the cached one.  The catalog already stamps its own rows; a def that arrived
 * without a stamp (the built-in fallback list, or a hand-written catalog row) gets the hash from
 * `def.hash`, or failing that nothing at all — an unstamped URL is network-first in the worker,
 * which is slower but never stale.
 */
function bodyUrl(def: TruckDef): string {
  const url = assetUrl(def?.bodyUrl ?? def?.body ?? '');
  if (!url) return '';
  if (/[?&]v=/.test(url)) return url;
  const v = String(def.hash ?? '').trim();
  if (!v) return url;
  return url + (url.includes('?') ? '&' : '?') + 'v=' + encodeURIComponent(v);
}

/** Ids are compared slug-style: lowercase, no whitespace or punctuation. */
function slug(v: unknown): string {
  return String(v ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '');
}

/** Material slot name without the `.001` suffix three appends to duplicates. */
function baseMatName(m: any): string {
  return String(m?.name ?? '').replace(/\.\d+$/, '');
}

/** Validate one catalog row; returns null for anything unusable. */
function toDef(raw: any): TruckDef | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = slug(raw.id ?? raw.truckId ?? raw.slug);
  if (!id) return null;

  let body = String(raw.bodyUrl ?? raw.body ?? raw.glb ?? raw.model ?? '').trim();
  // a row that names the truck but omits `body` still resolves via the family convention
  if (!body && raw.family) body = `assets/models/trucks/bodies/${slug(raw.family)}/body.glb`;
  if (!body) return null;

  const def: TruckDef = {
    id,
    name: String(raw.name ?? raw.title ?? id).trim() || id,
    driver: String(raw.driver ?? '').trim(),
    body,
  };
  if (raw.bodyUrl != null) def.bodyUrl = String(raw.bodyUrl).trim();
  if (typeof raw.skin === 'string' && raw.skin.trim()) def.skin = raw.skin.trim();
  else if (Array.isArray(raw.skin)) {
    const list = raw.skin.map((s: unknown) => String(s ?? '').trim()).filter(Boolean);
    if (list.length) { def.skin = list[0]; def.skins = list; }
  }
  if (Array.isArray(raw.skins)) {
    const list = raw.skins.map((s: unknown) => String(s ?? '').trim()).filter(Boolean);
    if (list.length) { def.skins = list; if (!def.skin) def.skin = list[0]; }
  }
  if (typeof raw.skinMapUrl === 'string' && raw.skinMapUrl.trim()) def.skinMapUrl = raw.skinMapUrl.trim();
  const byMat = raw.skinsByMaterial;
  if (byMat && typeof byMat === 'object' && !Array.isArray(byMat)) {
    const map: Record<string, string> = {};
    for (const k of Object.keys(byMat)) {
      const url = String(byMat[k] ?? '').trim();
      if (url) map[k] = url;
    }
    if (Object.keys(map).length) def.skinsByMaterial = map;
  }
  if (raw.family != null) def.family = slug(raw.family);
  else {
    const m = /bodies\/([a-z0-9-]+)\//i.exec(body);
    if (m) def.family = slug(m[1]);
  }
  if (raw.familyName != null) def.familyName = String(raw.familyName).trim();
  if (raw.skinId != null) def.skinId = String(raw.skinId).trim();
  const year = Number(raw.year);
  if (Number.isFinite(year) && year > 0) def.year = year;
  const rank = Number(raw.rank);
  if (Number.isFinite(rank) && rank > 0) def.rank = Math.round(rank);
  // ENGINE LAYOUT — copied through the whitelist (see TruckDef.enginePlacement). Read from either
  // spelling the catalog may use; anything that is not exactly 'front' is the mid-engine default.
  const placement = String(raw.enginePlacement ?? raw.engine ?? '').trim().toLowerCase();
  if (placement === 'front' || placement === 'mid') def.enginePlacement = placement as EnginePlacement;
  const hash = raw.hash ?? raw.v ?? raw.rev;
  if (typeof hash === 'string' && hash.trim()) def.hash = hash.trim();
  const len = Number(raw.lengthM ?? raw.length);
  if (Number.isFinite(len) && len > 0) def.lengthM = len;
  const tris = Number(raw.tris);
  if (Number.isFinite(tris) && tris > 0) def.tris = tris;
  const bytes = Number(raw.bytes);
  if (Number.isFinite(bytes) && bytes > 0) def.bytes = bytes;
  const skinBytes = Number(raw.skinBytes);
  if (Number.isFinite(skinBytes) && skinBytes > 0) def.skinBytes = skinBytes;
  if (typeof raw.note === 'string' && raw.note.trim()) def.note = raw.note.trim();
  return def;
}

/** Catalog entries first (their order), then any built-in truck the catalog does not cover. */
function mergeWithFallback(catalog: TruckDef[]): TruckDef[] {
  const out: TruckDef[] = [];
  const seen = new Set<string>();
  for (const d of catalog) {
    if (!d || seen.has(d.id)) continue;
    seen.add(d.id);
    out.push(d);
  }
  for (const d of FALLBACK_TRUCKS) {
    if (seen.has(d.id)) continue;
    seen.add(d.id);
    out.push({ ...d });
  }
  return out;
}

// ------------------------------------------------------------------ catalog ----

let catalogPromise: Promise<TruckDef[]> | null = null;

async function fetchCatalog(): Promise<TruckDef[]> {
  let rows: TruckDef[] = [];
  try {
    const res = await fetch(CATALOG_URL, { cache: 'no-cache' });
    // a dev server SPA fallback answers 200 + index.html for a missing catalog: parse, don't trust res.ok
    const text = await res.text();
    const json: any = JSON.parse(text);
    const raw: any[] = Array.isArray(json) ? json
      : Array.isArray(json?.trucks) ? json.trucks
        : Array.isArray(json?.items) ? json.items
          : Array.isArray(json?.bodies) ? json.bodies
            : [];
    for (const r of raw) {
      const d = toDef(r);
      if (d) rows.push(d);
    }
  } catch (e) {
    console.info('[trucks] catalog not available yet — using the built-in list', e);
  }
  const merged = mergeWithFallback(rows);
  if (rows.length) console.info(`[trucks] catalog loaded: ${rows.length} generated, ${merged.length} in menu`);
  return merged;
}

/**
 * Fetch + validate `./assets/models/trucks/trucks.json` and merge it over FALLBACK_TRUCKS.
 * Never rejects and never returns an empty list; the result is cached for the page session
 * (callers get a private copy they may sort/mutate).
 */
export async function loadTruckCatalog(): Promise<TruckDef[]> {
  if (!catalogPromise) {
    catalogPromise = fetchCatalog().catch((e) => {
      console.info('[trucks] catalog failed — using the built-in list', e);
      return mergeWithFallback([]);
    });
  }
  const list = await catalogPromise;
  loadedRows = list;
  return list.slice();
}

// ---------------------------------------------------------------- selection ----

let cachedSelected: string | null = null;
const listeners: Array<(id: string) => void> = [];

/**
 * CAREER OVERRIDE — the truck the CAREER says is being driven, forced on top of the garage pick.
 *
 * The career owns the player's truck (src/career.ts `player.truckId`: the blank body he starts
 * in, then the team's truck once he signs) but the hero truck has always followed the GARAGE
 * selection (localStorage `mj-truck`), so a career run drove whatever was last picked in the
 * garage — the blank start body was never shown.  This is the hook that fixes it: while an
 * override is set, `getSelectedTruckId()` answers with it, so every consumer (src/heroModel.ts
 * `applySelectedTruck`, src/racing.ts `playerDef`, the garage's "in the game now" marker) sees
 * the career's truck, and clearing it drops straight back to the stored garage pick.
 *
 * It is NOT persisted: a reload re-derives it (the career's own save holds the truck), and the
 * garage keeps reading/writing `mj-truck` normally underneath.  If the garage is opened during a
 * career its picks are stored but do not steal the hero: the override wins while it is set.
 */
let overrideSelected: string | null = null;

/**
 * The GARAGE pick: localStorage `mj-truck`, else the legacy `mj-truck-id` (read once and migrated
 * onto the canonical key, then dropped), else DEFAULT_TRUCK_ID. Ignores any override.
 */
function storedTruckId(): string {
  if (cachedSelected) return cachedSelected;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const id = slug(raw);
    if (id) {
      cachedSelected = id;
      return id;
    }
    // LEGACY (pre-unification builds): the garage stored its pick under `mj-truck-id` only.
    // Migrate it the first time we see it — a player mid-progress is not reset to the default,
    // and the old key cannot linger to disagree with the canonical one later.
    const legacy = slug(localStorage.getItem(LEGACY_STORAGE_KEY));
    if (legacy) {
      cachedSelected = legacy;
      try {
        localStorage.setItem(STORAGE_KEY, legacy);
        localStorage.removeItem(LEGACY_STORAGE_KEY);
      } catch { /* ignore: the pick still lives in memory for this session */ }
      return legacy;
    }
  } catch { /* storage blocked (private mode / sandboxed iframe): session default */ }
  return DEFAULT_TRUCK_ID;
}

/** Selected truck id: the career override when one is set, else localStorage `mj-truck`,
 *  else DEFAULT_TRUCK_ID. */
export function getSelectedTruckId(): string {
  if (overrideSelected) return overrideSelected;
  return storedTruckId();
}

/** Tell every listener (src/heroModel.ts hot-swaps the hero body on this). */
function notifySelection(id: string): void {
  for (const cb of listeners.slice()) {
    try { cb(id); } catch (e) { console.warn('[trucks] selection listener threw', e); }
  }
}

/** Persist the selection and notify listeners. No-op notify when the id did not change. */
export function setSelectedTruckId(id: string): void {
  const next = slug(id) || DEFAULT_TRUCK_ID;
  const prev = getSelectedTruckId();
  cachedSelected = next;
  try {
    localStorage.setItem(STORAGE_KEY, next);
    // one key only: drop the legacy garage key so it can never disagree with the canonical one
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch { /* ignore */ }
  if (next === prev) return;
  // The stored pick is already updated, so clearing the override later lands on THIS truck — but
  // while a career override is set the hero stays on the career's truck (the override wins).
  if (overrideSelected) return;
  notifySelection(next);
}

/**
 * Force the truck the hero shows, without touching the garage pick (`mj-truck`).
 *
 * `setSelectedTruckOverride('blankpanel')` mounts that body on the player truck immediately (the
 * same listener path a garage pick takes); `setSelectedTruckOverride(null)` drops back to the
 * stored garage pick and re-applies that.  Never persisted — see the block comment above.
 * Returns the override that is now in force (null = none).
 */
export function setSelectedTruckOverride(id: string | null | undefined): string | null {
  const next = id == null ? null : (slug(id) || null);
  if (next === overrideSelected) return overrideSelected;
  const prev = getSelectedTruckId();
  overrideSelected = next;
  const now = getSelectedTruckId();
  if (now !== prev) notifySelection(now);
  return overrideSelected;
}

/** The override currently in force (null = the garage pick is what the hero shows). */
export function getSelectedTruckOverride(): string | null {
  return overrideSelected;
}

/** The garage's own pick, ignoring any override (diagnostics / probes). */
export function getStoredTruckId(): string {
  return storedTruckId();
}

/**
 * The engine layout a def asks for. Absent / anything else = `'mid'`, the authored truck, so a
 * catalog that predates the field keeps building exactly what it always did.
 */
export function enginePlacementOf(def: TruckDef | null | undefined): EnginePlacement {
  return def && def.enginePlacement === 'front' ? 'front' : 'mid';
}

/** The catalog rows the game has actually loaded (null until loadTruckCatalog() resolves). */
let loadedRows: TruckDef[] | null = null;

/**
 * The engine layout of the truck the game is WEARING right now — the same selection the hero body
 * and the garage are on (career override included), so src/truck.ts builds the layout the garage
 * is showing. Sync on purpose: createTruck() runs at boot, possibly before the catalog fetch has
 * resolved, so it reads the built-in FALLBACK_TRUCKS (which mirrors trucks.json row for row) and
 * only prefers the fetched rows when they are already in hand.
 */
export function selectedEnginePlacement(): EnginePlacement {
  const id = getSelectedTruckId();
  const rows = loadedRows || FALLBACK_TRUCKS;
  const row = rows.find((t) => t.id === id) || FALLBACK_TRUCKS.find((t) => t.id === id);
  return enginePlacementOf(row);
}

/**
 * The catalog NAME (e.g. "Grave Digger") of a truck id. Same lookup as selectedEnginePlacement:
 * the fetched rows when they are in hand, the built-in FALLBACK_TRUCKS (which mirrors trucks.json
 * row for row) until then, so it is safe to call at boot before the catalog resolves.
 */
export function truckNameOf(id: string): string {
  const want = slug(id) || DEFAULT_TRUCK_ID;
  const rows = loadedRows || FALLBACK_TRUCKS;
  const row = rows.find((t) => t.id === want) || FALLBACK_TRUCKS.find((t) => t.id === want);
  return row?.name || want;
}

/**
 * The NAME of the truck the game is WEARING right now — the same selection the hero body, the
 * garage and the physics are on (career override included). This is what the HUD title must show;
 * the truck's scene-graph root name is a fixed authoring label and is NOT a source for it.
 */
export function selectedTruckName(): string {
  return truckNameOf(getSelectedTruckId());
}

/** Subscribe to selection changes (the truck id is passed). */
export function onTruckChange(cb: (id: string) => void): void {
  if (typeof cb !== 'function') return;
  if (!listeners.includes(cb)) listeners.push(cb);
}

// --------------------------------------------------------------- textures ----

/** Texture slots the normaliser touches (anisotropy 8 on every map the GLB ships). */
const TEX_SLOTS = [
  'map', 'alphaMap', 'aoMap', 'bumpMap', 'displacementMap', 'emissiveMap', 'envMap',
  'lightMap', 'metalnessMap', 'normalMap', 'roughnessMap', 'specularMap', 'specularIntensityMap',
  'specularColorMap', 'clearcoatMap', 'clearcoatNormalMap', 'clearcoatRoughnessMap',
  'sheenColorMap', 'sheenRoughnessMap', 'transmissionMap', 'thicknessMap',
  'iridescenceMap', 'iridescenceThicknessMap', 'anisotropyMap',
];

export interface TruckBodyOpts {
  /** Bumper-to-tailgate length in metres (default BODY_LENGTH_M = 5.18). */
  targetLength?: number;
  /** Extra yaw (rad) if a source model faces backwards. */
  yaw?: number;
  /** Anisotropy applied to every texture (default 8). */
  anisotropy?: number;
  /** Skip the livery JPEG and keep the body's baked base paint (thumbnails, diagnostics). */
  noSkin?: boolean;
}

const textureLoader = new THREE.TextureLoader();

/** Livery textures, LRU: a 1024² JPEG is ~5 MB of GPU memory, so only a handful stay resident. */
const SKIN_CACHE_MAX = 6;
const skinCache = new Map<string, Promise<THREE.Texture | null>>();
const skinOrder: string[] = [];

function evictSkins(): void {
  while (skinOrder.length > SKIN_CACHE_MAX) {
    const url = skinOrder.shift();
    if (!url) break;
    const p = skinCache.get(url);
    skinCache.delete(url);
    if (p) void p.then((t) => { try { t?.dispose(); } catch { /* ignore */ } }).catch(() => { /* ignore */ });
  }
}

/**
 * Load (or reuse) one livery JPEG as a texture in the GLB's own UV space.
 *
 * The GLB's baked maps come from GLTFLoader with `flipY = false` (glTF UVs are top-left
 * origin), so a TextureLoader JPEG — which defaults to `flipY = true` — would land the livery
 * upside down.  flipY/wrap are therefore copied off the map the material already carries, which
 * keeps the two in the same space whatever the exporter did.
 */
function loadSkinTexture(url: string, aniso: number, like?: any): Promise<THREE.Texture | null> {
  const hit = skinCache.get(url);
  if (hit) {
    return hit.then((t) => {
      if (t && aniso > 0) t.anisotropy = aniso;
      return t;
    });
  }

  const promise = new Promise<THREE.Texture | null>((resolve) => {
    textureLoader.load(
      url,
      (tex) => {
        tex.name = url;
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.flipY = like && typeof like.flipY === 'boolean' ? like.flipY : false;
        if (like) {
          tex.wrapS = like.wrapS;
          tex.wrapT = like.wrapT;
        } else {
          tex.wrapS = THREE.ClampToEdgeWrapping;
          tex.wrapT = THREE.ClampToEdgeWrapping;
        }
        tex.anisotropy = aniso > 0 ? aniso : 8;
        tex.needsUpdate = true;
        resolve(tex);
      },
      undefined,
      () => {
        console.info(`[trucks] livery ${url} is not available — keeping the body's base paint`);
        resolve(null);
      },
    );
  }).then((tex) => {
    if (!tex) { skinCache.delete(url); return null; }   // a miss must not poison the cache
    skinOrder.push(url);
    evictSkins();
    return tex;
  });

  skinCache.set(url, promise);
  return promise;
}

// ------------------------------------------------------------ PBR maps ----
/**
 * REAL PBR MAPS FOR THE BODY (tools/convert_truck_pbr.py).
 *
 * The Beam-Monsters pack ships a full 4096 px PBR set beside every body (`_n.normal.dds`,
 * `_r.data.dds`, `_m.data.dds`, `_o.data.dds`) wired per material in the pack's own
 * `main.materials.json` — with `clearCoatFactor: 1` on the painted gelcoat. `convert_trucks.py`
 * only ever exported the base colour, so until now a body was a lit JPEG: the one normal map in
 * the GLB is a 1024 px JPEG of a 4096 px BC5 normal, and there was no roughness, metalness or AO
 * at all.
 *
 * `convert_truck_pbr.py` writes, per family, `assets/tex/pbr/<family>/pbr.json` plus the maps
 * themselves in a content-addressed `assets/tex/pbr/_sets/<key>/`:
 *
 *   normal  tangent-space, 2048 desktop / 1024 phone
 *   ORM     R = AO, G = roughness, B = metalness (the glTF packing), 1024 both tiers
 *
 * TIERING is off `deviceClass` (src/quality.ts detectDevice()), never off the preset: a 2048
 * RGBA map is 21.3 MiB of VRAM and an iPhone tab is killed near 1.5 GB of whole-page
 * memory with WebGL textures charged to the page. `?pbr=desktop|phone` overrides it for probes.
 *
 * FIRST PAINT is always the phone-size set, even on desktop. The larger desktop maps (and the
 * wheel bead PNGs, which have no smaller sibling) start downloading only after the boot splash
 * is gone — a cold load must not wait on multi-megabyte 4K PNGs before the truck is on screen.
 * Other families are not touched here: a manifest is fetched only when THAT family's body is parsed.
 *
 * AO: three r187 samples `aoMap` on `texture.channel` (0 = `uv`, the default), so the pack's
 * occlusion channel works on the body's single UV set with no second UV attribute — the old
 * "aoMap is a no-op because there is no uv2" note describes pre-r151 three. The channel is set
 * explicitly on every map attached here so a future re-export cannot silently move it.
 *
 * CLEARCOAT: the pack authors `clearCoatFactor 1` on the painted gelcoat. A painted slot that
 * carries a real ORM/normal set is promoted from MeshStandardMaterial to MeshPhysicalMaterial
 * with a modest clearcoat lobe (CLEARCOAT 0.55 / CLEARCOAT_ROUGHNESS 0.22) — high enough
 * roughness that the highlight reads as a gelcoat sheen, not a showroom mirror under the arena's
 * 2.7 key + 4 spots. Lexan/glass gets the same treatment at a tighter roughness.
 */
export type PbrTier = 'desktop' | 'phone';

const PBR_BASE = 'assets/tex/pbr/';
const PBR_CLEARCOAT = 0.70;
const PBR_CLEARCOAT_ROUGHNESS = 0.16;
const PBR_AO_INTENSITY = 1.0;
/**
 * The pack's paint roughness sits near 0.07 (gelcoat under BeamNG's own clearcoat). Under this
 * arena's 2.7 key that is a mirror. Bias the sampled roughness up into gelcoat range
 * (0.07 → ~0.30) while keeping the map's variation, and keep it under the bolt/tyre floors.
 */
const PBR_PAINT_ROUGH_MUL = 0.35;
const PBR_PAINT_ROUGH_ADD = 0.28;
/** Textures the PBR cache will hold at once (2-6 per family; a phone family is ~11 MiB). */
const PBR_TEX_MAX = 14;

let pbrTierCache: PbrTier | null = null;
export function pbrTier(): PbrTier {
  if (pbrTierCache) return pbrTierCache;
  try {
    const m = /[?&]pbr=(desktop|phone)/i.exec(String(window.location?.search ?? ''));
    if (m) return (pbrTierCache = m[1].toLowerCase() as PbrTier);
  } catch { /* no window: default to the desktop tier */ }
  let dev = 'desktop';
  try { dev = detectDevice(); } catch { /* keep desktop */ }
  pbrTierCache = dev === 'desktop' ? 'desktop' : 'phone';
  return pbrTierCache;
}

/**
 * Run `fn` once the truck can already be on screen: the boot splash is down, then ~50 ms so the
 * phone-size maps have painted. Until then nothing in `fn` may touch the network — a fetch
 * started while the splash is up still finishes inside the cold-load budget.
 */
const afterShownQueue: Array<() => void> = [];
let afterShownWaiting = false;

function bootSplashDown(): boolean {
  try {
    if (typeof document === 'undefined') return true;
    const el = document.getElementById('boot');
    if (!el) return true;
    const st = getComputedStyle(el);
    return st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) < 0.05;
  } catch {
    return true;
  }
}

function afterTruckOnScreen(fn: () => void): void {
  afterShownQueue.push(fn);
  if (afterShownWaiting) return;
  afterShownWaiting = true;
  const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const started = now();
  // setTimeout, not rAF. A hidden tab freezes requestAnimationFrame, which would leave the
  // desktop maps unloaded for the whole session; a timer still fires (clamped, but it fires).
  const wait = (): void => {
    if (!bootSplashDown() && now() - started < 8000) {
      setTimeout(wait, 100);
      return;
    }
    setTimeout(() => {
      const q = afterShownQueue.splice(0);
      afterShownWaiting = false;
      for (const f of q) {
        try { f(); } catch (e) { console.warn('[trucks] deferred map upgrade failed', e); }
      }
      if (afterShownQueue.length) {
        const more = afterShownQueue.splice(0);
        for (const f of more) afterTruckOnScreen(f);
      }
    }, 50);
  };
  setTimeout(wait, 50);
}

const upgradeImage = new Map<string, Promise<HTMLImageElement | null>>();

function loadUpgradeImage(url: string): Promise<HTMLImageElement | null> {
  const hit = upgradeImage.get(url);
  if (hit) return hit;
  const pending = fetch(url).then(async (res): Promise<HTMLImageElement | null> => {
    if (!res.ok) return null;
    const blob = await res.blob();
    const obj = URL.createObjectURL(blob);
    return await new Promise((resolve) => {
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(obj); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(obj); resolve(null); };
      img.src = obj;
    });
  }).catch(() => null);
  upgradeImage.set(url, pending);
  return pending;
}

/** Replace a live texture's pixels with a larger file. One download per URL, shared by every
 *  material that holds a texture we upgrade. Image, not ImageBitmap: this layer's UVs depend on
 *  three's flipY upload, which ImageBitmap ignores. A 404 leaves the phone-size map in place. */
function upgradeTexture(tex: THREE.Texture, url: string): Promise<boolean> {
  if (tex.name === url) return Promise.resolve(true);
  return loadUpgradeImage(url).then((img) => {
    if (!img) return false;
    try {
      tex.image = img;
      tex.needsUpdate = true;
      tex.name = url;
      return true;
    } catch {
      return false;
    }
  });
}

/** Family directory of a body URL (`.../bodies/chevy/body.glb?v=…` -> `chevy`). */
export function familyOfBodyUrl(url: string): string {
  const m = /bodies\/([a-z0-9-]+)\//i.exec(String(url ?? ''));
  return m ? m[1].toLowerCase() : '';
}

interface PbrSlot {
  maps?: Record<string, Partial<Record<PbrTier, { url: string; size: number }>>>;
  flat?: Record<string, number>;
  clearcoat?: number;
  clearcoatRoughness?: number;
}
interface PbrManifest {
  family?: string;
  materials?: Record<string, PbrSlot>;
}

const pbrManifestCache = new Map<string, Promise<PbrManifest | null>>();
const pbrTexCache = new Map<string, Promise<THREE.Texture | null>>();
const pbrTexOrder: string[] = [];

function evictPbrTextures(): void {
  while (pbrTexOrder.length > PBR_TEX_MAX) {
    const url = pbrTexOrder.shift();
    if (!url) break;
    const p = pbrTexCache.get(url);
    pbrTexCache.delete(url);
    if (p) void p.then((t) => { try { t?.dispose(); } catch { /* ignore */ } }).catch(() => { /* ignore */ });
  }
}

/** Data map (normal / ORM / AO): linear, clamped, no colour-space conversion. */
function loadDataTexture(url: string, aniso: number, like?: any): Promise<THREE.Texture | null> {
  const hit = pbrTexCache.get(url);
  if (hit) {
    return hit.then((t) => {
      if (t && aniso > 0) t.anisotropy = aniso;
      return t;
    });
  }
  const promise = new Promise<THREE.Texture | null>((resolve) => {
    textureLoader.load(
      url,
      (tex) => {
        tex.name = url;
        tex.colorSpace = THREE.NoColorSpace;          // linear data, never sRGB
        tex.flipY = like && typeof like.flipY === 'boolean' ? like.flipY : false;
        tex.wrapS = like ? like.wrapS : THREE.ClampToEdgeWrapping;
        tex.wrapT = like ? like.wrapT : THREE.ClampToEdgeWrapping;
        tex.channel = 0;                              // uv set 0 — see the AO note above
        tex.anisotropy = aniso > 0 ? aniso : 8;
        tex.needsUpdate = true;
        resolve(tex);
      },
      undefined,
      () => resolve(null),
    );
  }).then((tex) => {
    if (!tex) { pbrTexCache.delete(url); return null; }
    pbrTexOrder.push(url);
    evictPbrTextures();
    return tex;
  });
  pbrTexCache.set(url, promise);
  return promise;
}

async function loadPbrManifest(family: string): Promise<PbrManifest | null> {
  if (!family) return null;
  const hit = pbrManifestCache.get(family);
  if (hit) return hit;
  const promise = (async (): Promise<PbrManifest | null> => {
    try {
      const res = await fetch(`./${PBR_BASE}${family}/pbr.json`, { cache: 'no-cache' });
      const text = await res.text();
      const json = JSON.parse(text);
      if (!json || typeof json !== 'object' || !json.materials) return null;
      return json as PbrManifest;
    } catch {
      return null;     // no manifest: the body keeps its baked maps (a 404 is not an error)
    }
  })();
  pbrManifestCache.set(family, promise);
  return promise;
}

/** Copy a MeshStandardMaterial into a MeshPhysicalMaterial, keeping name + userData.
 *  r187's physical copy() reads clearcoatNormalScale / sheenColor / attenuationColor /
 *  specularColor. A GLB MeshStandardMaterial does not have them, and `.copy` throws
 *  `reading 'x'` — which used to abort the whole PBR attach and leave the flat JPEG. */
function asPhysical(m: any): any {
  const pm: any = new THREE.MeshPhysicalMaterial();
  if (!m.clearcoatNormalScale) m.clearcoatNormalScale = new THREE.Vector2(1, 1);
  if (!m.sheenColor) m.sheenColor = new THREE.Color(0x000000);
  if (!m.attenuationColor) m.attenuationColor = new THREE.Color(0xffffff);
  if (!m.specularColor) m.specularColor = new THREE.Color(0xffffff);
  pm.copy(m);
  return pm;
}

/**
 * Attach the pack's real normal / ORM maps to a parsed body and give painted slots a gelcoat
 * clearcoat lobe. Returns the material names it touched (probes read this back).
 */
export async function attachPbrMaps(
  root: THREE.Object3D, family: string, aniso = 8,
): Promise<Array<{ material: string; normal: string | null; orm: string | null; clearcoat: number }>> {
  const manifest = await loadPbrManifest(family);
  const out: Array<{ material: string; normal: string | null; orm: string | null; clearcoat: number }> = [];
  if (!manifest?.materials) return out;
  const deviceTier = pbrTier();
  // First paint waits on the phone-size file. Desktop's larger file is the same slot, started
  // only after the splash is down. A missing phone file falls through to the other tier.
  const paintTier: PbrTier = 'phone';
  const choose = (slot: PbrSlot, kind: string, want: PbrTier): { url: string; size: number } | null => {
    const t = slot.maps?.[kind];
    if (!t) return null;
    const other: PbrTier = want === 'phone' ? 'desktop' : 'phone';
    return t[want] ?? t[other] ?? null;
  };
  const upgrades: Array<{ tex: THREE.Texture; from: string; to: string }> = [];
  const queueHi = (
    tex: THREE.Texture | null,
    lo: { url: string } | null,
    hi: { url: string } | null,
  ): void => {
    if (!tex || !lo || !hi || deviceTier === paintTier) return;
    if (hi.url === lo.url) return;
    if (upgrades.some((u) => u.tex === tex)) return;
    upgrades.push({ tex, from: lo.url, to: hi.url });
  };

  const remap = new Map<any, any>();
  const targets: any[] = [];
  root.traverse((o: any) => {
    if (!o.isMesh || !o.material) return;
    const mats: any[] = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) if (m) targets.push(m);
  });
  // one pass over the unique materials; the clone (instantiateProto) inherits everything
  const seen = new Set<any>();
  for (const m of targets) {
    if (seen.has(m)) continue;
    seen.add(m);
    const name = baseMatName(m);
    const slot = manifest.materials[name]
      ?? Object.entries(manifest.materials).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
    if (!slot) {
      applyRoleDefaults(m, name);
      continue;
    }
    const like = m.map ?? m.normalMap ?? null;
    const nrm = choose(slot, 'normal', paintTier);
    const orm = choose(slot, 'orm', paintTier);
    const nrmHi = choose(slot, 'normal', deviceTier);
    const ormHi = choose(slot, 'orm', deviceTier);
    const normalTex = nrm ? await loadDataTexture(assetUrl(nrm.url), aniso, like) : null;
    const ormTex = orm ? await loadDataTexture(assetUrl(orm.url), aniso, like) : null;
    queueHi(normalTex, nrm, nrmHi);
    queueHi(ormTex, orm, ormHi);
    if (!normalTex && !ormTex && !slot.flat) {
      applyRoleDefaults(m, name);
      continue;
    }

    // --- clearcoat: promote the painted gelcoat / glass slots to MeshPhysicalMaterial ---
    const isGlass = /lexan|glass|window/i.test(name) && !/fib(?:er|re)glass/i.test(name);
    const isPaint = /^BM_Body_/i.test(name) && !/lens|light|led|eye|bulb/i.test(name);
    const packClearcoat = Number(slot.clearcoat) > 0;
    const wantClearcoat = packClearcoat || isPaint || isGlass;
    let mat: any = m;
    if (wantClearcoat && !(m as any).isMeshPhysicalMaterial) {
      mat = asPhysical(m);
      mat.name = m.name;
      mat.userData = { ...(m.userData ?? {}) };
      remap.set(m, mat);
    }
    if (wantClearcoat) {
      mat.clearcoat = isGlass ? 1.0 : PBR_CLEARCOAT;
      mat.clearcoatRoughness = isGlass ? 0.06 : PBR_CLEARCOAT_ROUGHNESS;
    }
    if (normalTex) {
      mat.normalMap = normalTex;
      mat.normalScale = new THREE.Vector2(1.0, 1.0);
    }
    if (ormTex) {
      // glTF ORM packing: R = AO, G = roughness, B = metalness. The factors multiply the map,
      // so they go to 1.0 where the map speaks — a factor left at the flat-colour value would
      // scale the whole map down (0.05 metalness on the body would mute the metal channel).
      mat.roughnessMap = ormTex;
      mat.metalnessMap = ormTex;
      mat.aoMap = ormTex;
      mat.aoMapIntensity = PBR_AO_INTENSITY;
      if (typeof mat.roughness === 'number') mat.roughness = 1.0;
      if (typeof mat.metalness === 'number') mat.metalness = 1.0;
    } else if (slot.flat) {
      // A flat channel was not written as a map. The scalar is 8-bit (255 = white / rough / metal).
      const fr = Number(slot.flat.rough);
      const fm = Number(slot.flat.metal);
      if (Number.isFinite(fr)) mat.roughness = fr / 255;
      if (Number.isFinite(fm)) mat.metalness = fm / 255;
    }
    // mjPbr marks the slot. mjRoughBias is applied on the CLONE (instantiateProto): tuneHero
    // clamps the roughness FACTOR, which stays 1.0 here so the map still speaks, and the bias
    // lifts the sampled value into gelcoat range. Bolts carry mjMetalFloor so the same pass
    // cannot knock their metalness down to 0.05.
    const ud: any = { ...(mat.userData ?? {}), mjPbr: true };
    if (isPaint && ormTex) ud.mjRoughBias = { mul: PBR_PAINT_ROUGH_MUL, add: PBR_PAINT_ROUGH_ADD };
    // tuneHeroMaterials (heroModel) does metalness = min(m, 0.05) after the clone.
    // That scales the ORM's metal channel to nothing, so the in-game body loses the
    // variation the garage clone still has. Pin the factor at 1 on the phone only;
    // desktop keeps the 0.05 clamp and its current un-blown grade.
    if (isPaint && ormTex && deviceTier === 'phone') ud.mjMetalFloor = 1;
    mat.userData = ud;
    applyRoleDefaults(mat, name);
    mat.needsUpdate = true;
    out.push({ material: name, normal: nrm?.url ?? null, orm: orm?.url ?? null,
               clearcoat: wantClearcoat ? (isGlass ? 1.0 : PBR_CLEARCOAT) : 0 });
  }
  if (remap.size) {
    root.traverse((o: any) => {
      if (!o.isMesh || !o.material) return;
      if (Array.isArray(o.material)) o.material = o.material.map((m: any) => remap.get(m) ?? m);
      else o.material = remap.get(o.material) ?? o.material;
    });
  }
  if (out.length) {
    console.info(`[trucks] PBR ${family} (${paintTier} set, device ${deviceTier}): ` +
      out.map((p) => `${p.material}[${p.normal ? 'N' : '-'}${p.orm ? 'O' : '-'}` +
        `${p.clearcoat ? 'C' : ''}]`).join(' '));
  }
  if (upgrades.length) {
    const familyUpgrades = upgrades.slice();
    afterTruckOnScreen(() => {
      console.info(`[trucks] PBR ${family}: ${familyUpgrades.length} larger map(s) after first paint`);
      for (const u of familyUpgrades) {
        void upgradeTexture(u.tex, assetUrl(u.to)).then((ok) => {
          if (!ok) return;
          for (const row of out) {
            if (row.normal === u.from) row.normal = u.to;
            if (row.orm === u.from) row.orm = u.to;
          }
        });
      }
    });
  }
  return out;
}

/**
 * Bolts / cage hardware read as metal. Paint is handled by the ORM bias, not here.
 * The floors live on userData so the clone can pin them AFTER tuneHeroMaterials assigns
 * roughness = max(r, 0.55) and metalness = min(m, 0.05) — that pass does not know about PBR.
 */
function applyRoleDefaults(mat: any, name: string): void {
  const n = String(name ?? '');
  const metal = /bolt|cage|chromoly|beadlock|hardware/i.test(n) && !/^BM_Body_/i.test(n);
  if (!metal) return;
  mat.metalness = 0.90;
  mat.roughness = 0.38;
  mat.userData = { ...(mat.userData ?? {}), mjMetalFloor: 0.86, mjRoughCeil: 0.42 };
  mat.needsUpdate = true;
}

/** Stop a later readability pass from flattening a PBR slot. Installed on the clone, not the proto. */
function pinScalar(mat: any, key: string, floor: number | null, ceil: number | null): void {
  let v = Number(mat[key]);
  if (!Number.isFinite(v)) v = 0;
  const clamp = (n: number) => {
    if (!Number.isFinite(n)) return v;
    if (floor != null) n = Math.max(n, floor);
    if (ceil != null) n = Math.min(n, ceil);
    return n;
  };
  v = clamp(v);
  Object.defineProperty(mat, key, {
    configurable: true,
    enumerable: true,
    get() { return v; },
    set(n: number) { v = clamp(Number(n)); },
  });
}

function installClonePbr(mat: any): void {
  const ud = mat?.userData ?? {};
  if (typeof ud.mjMetalFloor === 'number') pinScalar(mat, 'metalness', ud.mjMetalFloor, null);
  if (typeof ud.mjRoughCeil === 'number' || typeof ud.mjRoughFloor === 'number') {
    pinScalar(
      mat, 'roughness',
      typeof ud.mjRoughFloor === 'number' ? ud.mjRoughFloor : null,
      typeof ud.mjRoughCeil === 'number' ? ud.mjRoughCeil : null,
    );
  }
  const bias = ud.mjRoughBias;
  if (!bias || typeof bias.mul !== 'number') return;
  const mul = bias.mul;
  const add = Number(bias.add) || 0;
  const prev = mat.onBeforeCompile;
  mat.onBeforeCompile = (shader: any, renderer: any) => {
    if (typeof prev === 'function') prev(shader, renderer);
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <roughnessmap_fragment>',
      '#include <roughnessmap_fragment>\n\troughnessFactor = clamp(roughnessFactor * '
        + mul.toFixed(4) + ' + ' + add.toFixed(4) + ', 0.0, 1.0);',
    );
  };
}

const WHEEL_BEAD_N = 'assets/tex/pbr/wheels/bead-n-2048.png';
const WHEEL_BEAD_ORM = 'assets/tex/pbr/wheels/bead-orm-2048.png';

function tireAlbedoUrl(size: 2048 | 4096): string {
  return 'assets/tex/pbr/wheels/tire-b-' + size + '.jpg';
}

/**
 * The converted Firestone wheel GLBs are loaded by src/truck.ts, which this module must not edit.
 * Patching GLTFLoader.loadAsync (truck.ts constructs that class) dresses the three wheel files
 * as they arrive: tyre rubber rough and dark, beadlock ring metal with its real normal, hub metal.
 */
const wheelColorCache = new Map<string, Promise<THREE.Texture | null>>();
function loadWheelColor(url: string, like: any): Promise<THREE.Texture | null> {
  const hit = wheelColorCache.get(url);
  if (hit) return hit;
  // Not the livery LRU: evicting this would dispose a map the tyre is still drawing.
  const p = new Promise<THREE.Texture | null>((resolve) => {
    textureLoader.load(url, (tex) => {
      tex.name = url;
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.flipY = like && typeof like.flipY === 'boolean' ? like.flipY : false;
      tex.wrapS = like ? like.wrapS : THREE.ClampToEdgeWrapping;
      tex.wrapT = like ? like.wrapT : THREE.ClampToEdgeWrapping;
      tex.anisotropy = 8;
      tex.needsUpdate = true;
      resolve(tex);
    }, undefined, () => resolve(null));
  });
  wheelColorCache.set(url, p);
  return p;
}

async function dressWheelGltf(gltf: any, url: string): Promise<any> {
  const scene = gltf?.scene ?? gltf?.scenes?.[0];
  if (!scene) return gltf;
  const tire = /firestone\.glb/i.test(url);
  const bead = /beadlock\.glb/i.test(url);
  const hub = /hub\.glb/i.test(url);
  const mats: any[] = [];
  scene.traverse((o: any) => {
    if (!o.isMesh || !o.material) return;
    const list: any[] = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of list) if (m) mats.push(m);
  });
  const seen = new Set<any>();
  let tireTex: THREE.Texture | null = null;
  for (const m of mats) {
    if (seen.has(m)) continue;
    seen.add(m);
    const name = String(m.name ?? '');
    if (tire) {
      // 2048 on the critical path. Desktop's 4096 arrives after the truck is on screen.
      const tex = await loadWheelColor(assetUrl(tireAlbedoUrl(2048)), m.map ?? null);
      if (tex) { m.map = tex; tireTex = tex; }
      const ao = m.metalnessMap || m.roughnessMap;
      if (ao?.isTexture) {
        ao.channel = 0;
        m.aoMap = ao;
        m.aoMapIntensity = 1;
      }
      m.metalnessMap = null;
      m.roughnessMap = null;
      m.metalness = 0;
      m.roughness = 0.94;
      if (m.color && typeof m.color.setRGB === 'function') m.color.setRGB(0.72, 0.72, 0.72);
      m.userData = { ...(m.userData ?? {}), mjRubber: true };
    } else if (bead) {
      // Scalars now, so the ring reads as metal on the first frame. The 2048 PNGs are
      // multi-megabyte and have no smaller sibling — they download after the splash.
      m.metalness = Math.max(Number(m.metalness) || 0, 0.85);
      m.roughness = Math.min(Number(m.roughness) || 1, 0.45);
    } else if (hub) {
      const chrome = /chrome/i.test(name);
      m.metalness = chrome ? 1 : 0.82;
      m.roughness = chrome ? 0.18 : 0.36;
    }
    m.needsUpdate = true;
  }
  if (tire && tireTex && pbrTier() === 'desktop') {
    const live = tireTex;
    afterTruckOnScreen(() => { void upgradeTexture(live, assetUrl(tireAlbedoUrl(4096))); });
  }
  if (bead) {
    const beadMats = [...seen];
    afterTruckOnScreen(() => {
      void (async () => {
        const beadN = await loadDataTexture(assetUrl(WHEEL_BEAD_N), 8);
        const beadOrm = await loadDataTexture(assetUrl(WHEEL_BEAD_ORM), 8);
        for (const m of beadMats) {
          if (beadN) {
            beadN.flipY = m.normalMap ? !!m.normalMap.flipY : false;
            m.normalMap = beadN;
            m.normalScale = new THREE.Vector2(1, 1);
          }
          if (beadOrm) {
            beadOrm.channel = 0;
            beadOrm.flipY = m.roughnessMap ? !!m.roughnessMap.flipY : false;
            m.roughnessMap = beadOrm;
            m.metalnessMap = beadOrm;
            m.aoMap = beadOrm;
            m.aoMapIntensity = 1;
            m.roughness = 1;
            m.metalness = 1;
          }
          m.needsUpdate = true;
        }
      })();
    });
  }
  return gltf;
}

function installWheelPbrHook(): void {
  const proto = GLTFLoader.prototype as any;
  if (proto.__mjWheelPbr) return;
  const orig = proto.loadAsync;
  if (typeof orig !== 'function') return;
  proto.loadAsync = function (this: any, url: string, onProgress?: any) {
    const pending = orig.call(this, url, onProgress);
    if (!/\/tires\/(firestone|beadlock|hub)\.glb/i.test(String(url))) return pending;
    return pending.then((gltf: any) => dressWheelGltf(gltf, String(url)));
  };
  proto.__mjWheelPbr = true;
}
installWheelPbrHook();

/**
 * A livery URL at a given size. `assets/tex/skins/gravedigger.jpg?v=…` →
 * `…/gravedigger-2k.jpg` or `-4k.jpg`.
 *
 * The `?v=` stamp is deliberately dropped: it is the 1024 px file's hash, and public/sw.js
 * answers an unstamped `/assets/` URL network-first with a cache fallback — correct (never
 * stale) and still instant on a repeat load.
 *
 * First paint uses `-2k` (the phone set). Desktop's `-4k` is fetched only after the truck is
 * on screen. A missing file falls through; it never blanks the truck.
 */
function skinSizedUrl(url: string, suffix: '-2k' | '-4k'): string {
  const m = /^(.*)\.jpg(\?.*)?$/i.exec(url);
  if (!m) return url;
  return m[1] + suffix + '.jpg';
}

// ---------------------------------------------------------------- skin swap ----

/** Material slot -> livery URL for a catalog row (main material first). */
export function skinTargets(def: TruckDef): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const seen = new Set<string>();
  const add = (mat: string, url: string) => {
    const u = assetUrl(url);
    if (!mat || !u || seen.has(mat)) return;
    seen.add(mat);
    out.push([mat, u]);
  };
  const byMat = def?.skinsByMaterial;
  if (byMat) for (const mat of Object.keys(byMat)) add(mat, byMat[mat]);
  if (!out.length && def?.skinMapUrl) {
    // a row that names only the livery: the body's own BM_Body_* slot is found at apply time
    add('*', def.skinMapUrl);
  }
  return out;
}

/** Every material of a body that belongs to this instance (never the cached prototype's). */
function materialsOf(root: THREE.Object3D): any[] {
  const out: any[] = [];
  const seen = new Set<any>();
  root.traverse((o: any) => {
    if (!o.isMesh) return;
    const mats: any[] = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (m && !seen.has(m)) { seen.add(m); out.push(m); }
    }
  });
  return out;
}

/**
 * Paint a livery onto an already-loaded body.
 *
 * Matches `def.skinsByMaterial` keys against the body's material slots by name and leaves every
 * other slot (bolts, lexan, fibreglass, lens/lights) alone.  A row with only `skinMapUrl` paints
 * the first `BM_Body_*` slot.  Returns what it applied, so callers and probes can see which
 * material carries which livery.
 */
export async function applyTruckSkin(
  root: THREE.Object3D, def: TruckDef, opts: TruckBodyOpts = {},
): Promise<Array<{ material: string; url: string }>> {
  const aniso = Number(opts.anisotropy) > 0 ? Number(opts.anisotropy) : 8;
  const mats = materialsOf(root);
  if (!mats.length) return [];
  const targets = skinTargets(def);
  const applied: Array<{ material: string; url: string }> = [];

  for (const [want, url] of targets) {
    // Name match is case-INSENSITIVE: BeamNG material names are (its skin presets address a
    // body by `BM_Body_2008CadillacEscalade` while the .dts calls the same slot
    // `BM_body_2008CadillacEscalade` — Kraken, Spider-Man and Mohawk Warrior all differ only in
    // case between the pack's skin table and the compiled shape).  An exact match silently left
    // those liveries on the baked base paint.
    const wantLow = want.toLowerCase();
    const hit = want === '*'
      ? mats.find((m) => /^BM_Body_/i.test(baseMatName(m)) && m.map) ?? null
      : mats.find((m) => baseMatName(m).toLowerCase() === wantLow) ?? null;
    if (!hit) {
      console.info(`[trucks] ${def?.id ?? '?'}: no material slot '${want}' on this body — livery skipped`);
      continue;
    }
    const like = hit.map ?? null;
    // First paint is the 2K JPEG (phone set). Desktop's 4K file, when one exists, replaces
    // those pixels only after the truck is on screen. A missing 2K falls back to the 1024.
    let tex = await loadSkinTexture(skinSizedUrl(url, '-2k'), aniso, like);
    if (!tex) tex = await loadSkinTexture(url, aniso, like);
    if (!tex) continue;
    hit.map = tex;
    if (hit.color && typeof hit.color.setRGB === 'function') hit.color.setRGB(1, 1, 1);  // the livery IS the colour
    hit.needsUpdate = true;
    applied.push({ material: baseMatName(hit), url });
    if (pbrTier() === 'desktop') {
      const hi = skinSizedUrl(url, '-4k');
      const lo = skinSizedUrl(url, '-2k');
      if (hi !== lo && hi !== url) {
        const live = tex;
        afterTruckOnScreen(() => { void upgradeTexture(live, hi); });
      }
    }
  }
  if (applied.length && root.userData) root.userData.mjSkin = applied.map((a) => a.url);
  return applied;
}

// --------------------------------------------------------------- body models ----

/** Shadows on, two-sided, crisp textures. */
function dressMaterials(root: THREE.Object3D, anisotropy: number): void {
  root.traverse((o: any) => {
    if (!o.isMesh) return;
    o.castShadow = true;
    o.receiveShadow = true;
    const mats: any[] = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (!m) continue;
      // A two-sided shell (outer skin + inner liner coincident in the source) must stay single-sided per
      // face or the two surfaces z-fight in the same pixels — the converter tags each material slot.
      const shell = m.userData && m.userData.mjTwoSidedShell;
      if ('side' in m) m.side = shell ? THREE.FrontSide : THREE.DoubleSide;
      for (const k of TEX_SLOTS) {
        const t = m[k];
        if (t && t.isTexture) t.anisotropy = anisotropy;
      }
      m.needsUpdate = true;
    }
  });
}

/**
 * The shared body mesh for one family: geometry, materials and baked maps, parsed once.
 *
 * Instances are clones of `scene`; they share the geometry and the baked textures and get their
 * own material copies.  `sharedGeometry` records what an instance must never dispose, and `live`
 * keeps the LRU from evicting a family that is still mounted (the game's hero body lives for the
 * whole session while the garage clicks through families).
 */
interface BodyProto {
  key: string;
  scene: THREE.Object3D;
  geometries: Set<THREE.BufferGeometry>;
  textures: Set<THREE.Texture>;
  materials: Set<THREE.Material>;
  live: number;
}

const protoCache = new Map<string, Promise<BodyProto | null>>();
/** What attachPbrMaps() put on each loaded body (probes read this: `__TRUCKS.pbr()`). */
const pbrSummary = new Map<string, Array<{ material: string; normal: string | null; orm: string | null; clearcoat: number }>>();
const protoList: BodyProto[] = [];
const sharedGeometry = new WeakSet<THREE.BufferGeometry>();
const MAX_PROTOS = 4;
/**
 * Families kept resident.  A phone-tier family now carries its own PBR maps too (~11 MiB with
 * the ORM set), so the phone keeps two body prototypes instead of four: the player's truck and
 * the garage preview are all that is ever on screen at once.
 */
function maxProtos(): number { return pbrTier() === 'phone' ? 2 : MAX_PROTOS; }

function disposeProto(p: BodyProto): void {
  for (const g of p.geometries) { try { g.dispose(); } catch { /* ignore */ } }
  for (const t of p.textures) { try { t.dispose(); } catch { /* ignore */ } }
  for (const m of p.materials) { try { m.dispose(); } catch { /* ignore */ } }
  p.geometries.clear();
  p.textures.clear();
  p.materials.clear();
  const i = protoList.indexOf(p);
  if (i >= 0) protoList.splice(i, 1);
}

function trimProtos(): void {
  while (protoList.length > maxProtos()) {
    const idle = protoList.find((p) => p.live === 0);
    if (!idle) break;                 // everything is on screen: keep them, they are bounded anyway
    protoCache.delete(idle.key);
    disposeProto(idle);
  }
}

async function loadBodyProto(url: string): Promise<BodyProto | null> {
  const hit = protoCache.get(url);
  if (hit) return hit;

  const promise = (async (): Promise<BodyProto | null> => {
    let model: THREE.Object3D | null = null;
    try {
      const loader = new GLTFLoader();
      const gltf = await loader.loadAsync(url);
      model = gltf.scene ?? gltf.scenes?.[0] ?? null;
    } catch (e) {
      console.info(`[trucks] body ${url} is not available — keeping the procedural shell`);
      return null;
    }
    if (!model) return null;

    // ---- draw-call pass: one mesh per material slot, in the PROTOTYPE -------------------
    // The Beam-Monsters body is 28 meshes (8 painted panels, 6 fibreglass liners, 7 bolt
    // clusters, lexan, two lenses, two bulb sets) sharing 10 materials, all at identity
    // transforms — 28 draw calls in the colour pass and 28 more in the shadow pass for 60 k
    // triangles. Merging by material here, once per family, means every clone inherits the
    // 10-mesh tree: geometry is shared and the per-instance livery swap (applyTruckSkin)
    // still finds its BM_Body_* slot by name, because the material objects are untouched.
    // Transparent slots (lexan) are left alone — see src/truckMerge.ts.
    const preMerge = new Set<THREE.BufferGeometry>();
    model.traverse((o: any) => { if (o.isMesh && o.geometry) preMerge.add(o.geometry); });
    let mergeStats = { meshesIn: 0, meshesOut: 0, groups: 0, saved: 0, skipped: 0 };
    try {
      // Mirror pairs (BM_Body_*_Lens_L / _Lens_R, BM_Body_*_Lights_L / _Lights_R) are identical
      // materials with two uuids: weld them so the merge below folds each pair into ONE draw.
      const weld = weldMirrorMaterials(model);
      if (weld.groups) {
        console.info(`[trucks] body mirror materials: ${weld.groups} pair(s) welded, ` +
          `${weld.merged} meshes re-pointed, ${weld.kept} left alone`);
      }
      mergeStats = mergeStaticByMaterial(model);
    } catch (e) {
      console.warn(`[trucks] body merge skipped for ${url}`, e);
    }

    // ---- real PBR maps: phone-size set now, desktop-size after the splash is down ----
    // Only THIS family's manifest is fetched. The catalog is never walked, so the other
    // families' normals, ORMs and skins stay on disk until that truck is actually shown.
    try {
      const applied = await attachPbrMaps(model, familyOfBodyUrl(url), 8);
      if (applied.length) pbrSummary.set(url, applied);
    } catch (e) {
      const msg = e instanceof Error ? (e.stack || e.message) : String(e);
      console.warn(`[trucks] PBR maps for ${url} skipped: ${msg}`);
    }

    const geometries = new Set<THREE.BufferGeometry>();
    const textures = new Set<THREE.Texture>();
    const materials = new Set<THREE.Material>();
    model.traverse((o: any) => {
      if (!o.isMesh) return;
      if (o.geometry) {
        geometries.add(o.geometry);
        sharedGeometry.add(o.geometry);
      }
      const mats: any[] = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) {
        if (!m) continue;
        materials.add(m);
        for (const k of TEX_SLOTS) {
          const t = m[k];
          if (t && t.isTexture) textures.add(t);
        }
      }
    });
    // the source panels' buffers are referenced by nothing now that the merged parts replaced
    // them: upload no orphans (the merged geometry carries its own copy of the vertices)
    for (const g of preMerge) {
      if (!geometries.has(g)) { try { g.dispose(); } catch { /* ignore */ } }
    }
    if (mergeStats.groups) console.info(mergeSummary(`body ${url.split('/').slice(-2).join('/')}`, mergeStats));

    const proto: BodyProto = { key: url, scene: model, geometries, textures, materials, live: 0 };
    protoList.push(proto);
    trimProtos();
    console.info(
      `[trucks] body cached: ${url} (${geometries.size} geometries, ${textures.size} textures, ` +
      `${protoList.length}/${maxProtos()} families resident)`,
    );
    return proto;
  })();

  protoCache.set(url, promise);
  const resolved = await promise;
  if (!resolved) protoCache.delete(url);
  return resolved;
}

/** Clone a prototype into an instance that shares geometry and owns its materials. */
function instantiateProto(proto: BodyProto): { root: THREE.Object3D; materials: any[] } {
  const root = proto.scene.clone(true);
  const clones = new Map<any, any>();
  root.traverse((o: any) => {
    if (!o.isMesh || !o.material) return;
    const swap = (m: any) => {
      if (!m) return m;
      let c = clones.get(m);
      if (!c) {
        c = m.clone();     // keeps the prototype's texture references (shared, freed with the proto)
        installClonePbr(c);
        clones.set(m, c);
      }
      return c;
    };
    o.material = Array.isArray(o.material) ? o.material.map(swap) : swap(o.material);
  });
  return { root, materials: [...clones.values()] };
}

/**
 * Longest horizontal axis → +Z (body space: +Z is forward), length → 5.18 m,
 * centred on X/Z, bottom face on y = 0. Returns a holder at identity transform.
 */
function normaliseBody(model: THREE.Object3D, def: TruckDef, opts: TruckBodyOpts): THREE.Object3D | null {
  const target = Math.max(0.5, Number(opts.targetLength) > 0 ? Number(opts.targetLength) : BODY_LENGTH_M);

  let meshes = 0;
  model.traverse((o: any) => { if (o.isMesh) meshes++; });
  if (!meshes) return null;                       // empty GLB: never hide the procedural shell for it

  model.updateMatrixWorld(true);
  let box = new THREE.Box3().setFromObject(model);
  if (box.isEmpty()) return null;
  let size = box.getSize(new THREE.Vector3());

  // some exports arrive standing on the nose (length on +Y): lay them down first
  if (size.y > size.x * 1.35 && size.y > size.z * 1.35 && size.y > 2.0) {
    model.rotation.x -= Math.PI / 2;
    model.updateMatrixWorld(true);
    box = new THREE.Box3().setFromObject(model);
    size = box.getSize(new THREE.Vector3());
  }

  // put the long horizontal axis on +Z
  if (size.x > size.z) {
    model.rotation.y += Math.PI / 2;
    model.updateMatrixWorld(true);
    box = new THREE.Box3().setFromObject(model);
    size = box.getSize(new THREE.Vector3());
  }
  if (opts.yaw) {
    model.rotation.y += opts.yaw;
    model.updateMatrixWorld(true);
    box = new THREE.Box3().setFromObject(model);
    size = box.getSize(new THREE.Vector3());
  }

  const span = size.z;
  if (!Number.isFinite(span) || span < 1e-4) return null;
  const scale = target / span;
  if (!Number.isFinite(scale) || scale <= 0) return null;

  // rotate/scale live on the model, so the sort-out offset is applied in parent space and scaled with it
  const centre = box.getCenter(new THREE.Vector3());
  model.position.sub(new THREE.Vector3(centre.x, box.min.y, centre.z));
  model.scale.multiplyScalar(scale);
  model.position.multiplyScalar(scale);
  model.updateMatrixWorld(true);

  const holder = new THREE.Group();
  holder.name = `truckBody:${def?.id ?? ''}`;
  holder.userData = {
    truckId: def?.id ?? '', family: def?.family ?? '', lengthM: target,
    sourceLengthM: span, sourceScale: scale, bodyUrl: bodyUrl(def),
  };
  holder.add(model);
  dressMaterials(holder, Number(opts.anisotropy) > 0 ? Number(opts.anisotropy) : 8);
  return holder;
}

/** A mounted truck body: the normalised holder plus the one call that frees it. */
export interface TruckBodyInstance {
  root: THREE.Group;
  /** Which material slot got which livery URL. */
  skin: Array<{ material: string; url: string }>;
  /** Family the shared mesh belongs to. */
  family: string;
  /** Frees this instance only — the family prototype and the livery LRU outlive it. */
  dispose: () => void;
}

/**
 * Load a truck = shared family body + this truck's livery.
 *
 * The family's GLB is parsed once and cached; each call clones it (geometry shared, materials
 * private), normalises it to hero-body space and paints `def.skinsByMaterial` on.  Returns null
 * on any failure (missing file, bad GLB, empty scene) so callers keep the procedural shell.
 */
export async function loadTruckBodyInstance(
  def: TruckDef, opts: TruckBodyOpts = {},
): Promise<TruckBodyInstance | null> {
  if (!def) return null;
  const url = bodyUrl(def);
  if (!url) return null;

  const proto = await loadBodyProto(url);
  if (!proto) return null;

  const inst = instantiateProto(proto);
  proto.live++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    proto.live = Math.max(0, proto.live - 1);
    trimProtos();
  };

  let holder: THREE.Group | null = null;
  try {
    holder = normaliseBody(inst.root, def, opts) as THREE.Group | null;
  } catch (e) {
    console.warn(`[trucks] could not normalise ${url}`, e);
  }
  if (!holder) {
    for (const m of inst.materials) { try { m.dispose(); } catch { /* ignore */ } }
    release();
    console.info(`[trucks] body for ${def?.id ?? '?'} has no usable geometry — keeping the procedural shell`);
    return null;
  }

  let skin: Array<{ material: string; url: string }> = [];
  if (!opts.noSkin) {
    try {
      skin = await applyTruckSkin(holder, def, opts);
    } catch (e) {
      console.warn(`[trucks] livery for ${def?.id ?? '?'} failed`, e);
    }
  }

  const dispose = () => {
    try { holder?.removeFromParent(); } catch { /* ignore */ }
    for (const m of inst.materials) { try { m.dispose(); } catch { /* ignore */ } }
    release();
  };
  return { root: holder, skin, family: def.family ?? '', dispose };
}

/**
 * Load one truck body (shared family mesh + livery) and normalise it to hero-body space.
 * Returns null on any failure (missing file, bad GLB, empty scene) so callers keep the procedural shell.
 */
export async function loadTruckBody(def: TruckDef, opts: TruckBodyOpts = {}): Promise<THREE.Object3D | null> {
  const inst = await loadTruckBodyInstance(def, opts);
  if (!inst) return null;
  // disposeTruckBody() runs this, so the prototype reference is always released
  if (inst.root.userData) inst.root.userData.mjDispose = inst.dispose;
  return inst.root;
}

/**
 * Free a body returned by loadTruckBody(): its materials, its holder, and the prototype
 * reference it held.  Geometry and baked textures belong to the cached family prototype and are
 * only freed when that prototype is evicted, so disposing one truck never breaks the next.
 */
export function disposeTruckBody(obj: THREE.Object3D | null | undefined): void {
  if (!obj) return;
  const custom = (obj as any).userData?.mjDispose;
  if (typeof custom === 'function') {
    try { custom(); } catch { /* ignore */ }
    return;
  }
  obj.traverse((o: any) => {
    if (o.isMesh) {
      const g = o.geometry;
      if (g && !sharedGeometry.has(g)) { try { g.dispose?.(); } catch { /* ignore */ } }
      const mats: any[] = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) { try { m?.dispose?.(); } catch { /* ignore */ } }
    }
    if (o.isSkinnedMesh && o.skeleton) { try { o.skeleton.dispose?.(); } catch { /* ignore */ } }
  });
  try { obj.removeFromParent(); } catch { /* ignore */ }
}

/** Diagnostics for probes: what is resident, and how big. */
export function truckAssetStats(): Record<string, unknown> {
  let geoms = 0;
  let texs = 0;
  for (const p of protoList) { geoms += p.geometries.size; texs += p.textures.size; }
  return {
    protos: protoList.map((p) => ({
      key: p.key, live: p.live, geometries: p.geometries.size, textures: p.textures.size,
    })),
    protoCount: protoList.length,
    maxProtos: MAX_PROTOS,
    prototypeGeometries: geoms,
    prototypeTextures: texs,
    skinCache: [...skinCache.keys()],
    skinCacheMax: SKIN_CACHE_MAX,
  };
}

/** Drop every cached prototype and livery texture (tests, teardown). */
export function clearTruckAssetCache(): void {
  for (const p of protoList.slice()) disposeProto(p);
  protoList.length = 0;
  protoCache.clear();
  for (const p of skinCache.values()) {
    void p.then((t) => { try { t?.dispose(); } catch { /* ignore */ } }).catch(() => { /* ignore */ });
  }
  skinCache.clear();
  skinOrder.length = 0;
}

// ------------------------------------------------------------------ test handle ----

/**
 * `window.__TRUCKS` — what the headless checks read and drive (selection, the career override,
 * the catalog and the body/livery cache).  Nothing here runs per frame: the object is a bag of
 * function references created once at module load.
 */
if (typeof window !== 'undefined') {
  (window as any).__TRUCKS = {
    /** The truck the hero shows: the override when set, else the garage pick. */
    get: () => getSelectedTruckId(),
    /** Persist a garage pick (same as tapping LOCK IN in the garage). */
    set: (id: string) => { setSelectedTruckId(id); return getSelectedTruckId(); },
    /** The career override: force a body on the hero without touching the garage pick. */
    setOverride: (id: string | null | undefined) => setSelectedTruckOverride(id),
    getOverride: () => getSelectedTruckOverride(),
    /** The garage's own pick, ignoring any override. */
    stored: () => getStoredTruckId(),
    storageKey: STORAGE_KEY,
    defaultId: DEFAULT_TRUCK_ID,
    catalog: () => loadTruckCatalog(),
    stats: () => truckAssetStats(),
    /** Which body slots got real normal/ORM maps + clearcoat, and at which tier. */
    pbr: () => ({ tier: pbrTier(), bodies: [...pbrSummary.entries()].map(([k, v]) => ({ url: k, materials: v })) }),
  };
}
