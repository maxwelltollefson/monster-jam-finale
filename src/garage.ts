/**
 * Garage — truck selection overlay with a live 3D turntable preview.
 *
 * Owns nothing but `#garage` (index.html) and its own dedicated WebGLRenderer on
 * `#garagePreview`, so the main game renderer / scene / window.__MJ are untouched.  Everything
 * this module needs beyond the overlay markup (the search field, the family headers, the card
 * thumbnails) it creates itself, so index.html stays the other agents' file.
 *
 * THE ROSTER IS BIG NOW.  60 trucks ride on 7 shared body meshes (`tools/convert_trucks.py`
 * ships bodies/<family>/body.glb + assets/tex/skins/<id>.jpg), so:
 *   * the list is grouped by body family and searchable (name, driver, year, family, id);
 *   * exactly one truck is ever loaded for the turntable — clicking a card swaps the model and
 *     disposes the previous one (its materials and any livery it pulled in);
 *   * card thumbnails are rendered on demand, when a card scrolls into view, from the same
 *     renderer into an offscreen target — never 60 GLBs at boot;
 *   * src/trucks.ts keeps one cached prototype per body family, so re-picking a truck from a
 *     family already seen costs a clone and a JPEG, not a parse.
 *
 * The sibling `src/trucks.ts` catalog is optional: it is pulled in lazily (and defensively) so
 * this module builds and runs on its built-in list whether or not it exists yet.
 *
 * REPAIR SHELL. The truck's fibreglass shell takes its own damage during a run (a rollover
 * cracks the roof, punctures it and tears the panel off — src/shellDamage.ts) and it is put back
 * HERE: one button in the action bar, shown only while there is something to repair. It is a
 * separate model from the mechanical wear in src/damage.ts, so nothing about the career's
 * engine/trans rules moves when the shell is mended.
 *
 * Public API:
 *   openGarage(opts?: { onClose?: (id: string) => void }): Promise<void>
 *   closeGarage(): void
 *   window.__GARAGE = { open, close, state, select, lock, filter, stats }   (test handles)
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { repairShell, shellDamaged } from './shellDamage';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Structurally compatible with TruckDef from the sibling `src/trucks.ts`. */
export interface GarageTruckDef {
  id: string;
  name: string;
  driver: string;
  /** Shared family body: `assets/models/trucks/bodies/<family>/body.glb?v=<hash>`. */
  body: string;
  /** Same value, spelled the way the catalog writes it. */
  bodyUrl?: string;
  /** Livery JPEG for the main skin slot: `assets/tex/skins/<id>.jpg?v=<hash>`. */
  skinMapUrl?: string;
  /** Livery JPEG per material slot (bodies that paint more than one atlas). */
  skinsByMaterial?: Record<string, string>;
  /** Body family id + display name — what the list groups by. */
  family?: string;
  familyName?: string;
  /** Model year the livery depicts, when the pack's label gives one. */
  year?: number;
  /** Popularity rank from the catalog (1 = the most famous truck).  The catalog is written in
   *  rank order, so this only labels what the list order already says. */
  rank?: number;
  /**
   * WHERE THE ENGINE SITS — `'front'` for the Willman pack's trucks, absent/'mid' otherwise.
   * Mirrors src/trucks.ts TruckDef.enginePlacement: the garage needs it only so the card and the
   * selection carry the same layout the track builds (src/truck.ts reads it through
   * trucks.ts#selectedEnginePlacement()); the turntable itself draws NO chassis — see the preview
   * wheels block below — so there is no engine mesh in this module to swap.
   */
  enginePlacement?: 'mid' | 'front';
  /** Source livery id / .dds, provenance only. */
  skinId?: string;
  /** May already carry the catalog's `?v=<hash>` cache-bust stamp. */
  skin?: string;
  /** Content hash of the body GLB (catalog `hash`), used to stamp a URL left bare. */
  hash?: string;
  lengthM?: number;
  tris?: number;
  skinBytes?: number;
  note?: string;
}

/** Why the garage closed: LOCK IN (or START) commits the truck; BACK / Escape cancels. */
export type GarageCloseReason = 'commit' | 'cancel';

export interface OpenGarageOpts {
  /**
   * Fired on EVERY close with the truck the game should use AND the reason it closed.
   * `commit` = the player locked a truck in (the menu's START must then begin the run);
   * `cancel` = the player changed their mind (BACK / Escape / the track picker opening over it)
   * and the caller must NOT start anything. Before this argument existed BACK was
   * indistinguishable from LOCK IN, so the race started anyway — the user's report: "If I try
   * and start a race then click the back button it doesn't work."
   */
  onClose?: (id: string, reason: GarageCloseReason) => void;
  /**
   * HOT SEAT (the 4-driver event, src/main.ts `nextTurnFlow`): whose pick this is. The header
   * prints `Driver 2 of 4 · Sam` where the brand line sits, so a seat swap can never lock in a
   * truck for the wrong driver — the picker is the same overlay, it just says whose turn it is.
   * Absent = the plain menu GARAGE picker, exactly as before.
   */
  turn?: { name: string; index: number; total: number } | null;
  /**
   * Open the picker ON this truck instead of the one in the game right now. Used to hand a
   * returning driver their own last truck. An id this build does not ship is IGNORED (the picker
   * falls back to the normal selection), so a stale stored entry can never break an open.
   */
  initialId?: string;
}

interface TruckBodyInstance {
  root: THREE.Object3D;
  skin?: Array<{ material: string; url: string }>;
  family?: string;
  dispose?: () => void;
}

interface TrucksModule {
  loadTruckCatalog?: () => Promise<GarageTruckDef[]> | GarageTruckDef[];
  getSelectedTruckId?: () => string | null | undefined;
  setSelectedTruckId?: (id: string) => void;
  onTruckChange?: (cb: (t: unknown) => void) => void;
  loadTruckBody?: (def: GarageTruckDef) => unknown;
  /** Preferred: shared family body + livery, with its own dispose(). */
  loadTruckBodyInstance?: (def: GarageTruckDef) => Promise<TruckBodyInstance | null>;
  truckAssetStats?: () => Record<string, unknown>;
}

type ModelSource = 'module' | 'glb' | 'placeholder';

interface ModelInstance {
  /** Holder that is parented to the turntable (model bottom at holder y = 0). */
  root: THREE.Object3D;
  dispose: () => void;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * THE truck-pick key — the same canonical key src/trucks.ts owns (`mj-truck`).
 *
 * The garage used to write `mj-truck-id` while trucks.ts read `mj-truck`: a probe (or anything
 * else) writing only the garage's key was ignored, and a stale `mj-truck-id` could disagree with
 * `mj-truck`. There is ONE key now, written here and in src/trucks.ts, and read back with a
 * legacy fallback (`mj-truck-id`, migrated onto the canonical key on first read) so a player who
 * picked a truck before the fix keeps it.
 */
const LS_KEY = 'mj-truck';
const LS_KEY_LEGACY = 'mj-truck-id';
const DEFAULT_LENGTH_M = 5.18;
/** Deck height of the turntable platform: everything on it stands on y = DECK_Y. */
const DECK_Y = 0.18;
const PLATFORM_RADIUS = 3.05;
/** Yaw the turntable starts at so every truck enters on its hero 3/4 angle. */
const HERO_YAW = -0.62;
const TURNTABLE_RAD_PER_SEC = 0.42;
const MAX_MODEL_WAIT_MS = 6000;

// ---- preview wheels ---------------------------------------------------------
// The turntable shows the converted body, which is a shell with nothing under it. These four
// numbers are the real truck's geometry (mirrored from TRUCK in src/truck.ts — this module stays
// standalone on purpose, it must not drag the sim into its own renderer): track 2.7178 m,
// wheelbase 3.048 m, 66 in tire with its centre 0.8382 m off the ground, and the body's rocker
// lifted the same 1.80 m the game mounts it at. In holder space +Z is forward and y = 0 is the
// deck, so the tire that touches the deck is the tire the sim would roll on.
const PREVIEW_WHEEL = {
  halfTrack: 2.7178 / 2,   // 1.3589 m — wheel centres at x = ±1.3589
  halfBase: 3.048 / 2,     // 1.524 m  — wheel centres at z = ±1.524
  radius: 0.8382,          // wheel centre height above the deck
  width: 1.0922,
  rocker: 1.80,            // body bottom above the ground at ride height
};
/** The converted wheel: tire first (required), then the rim and the planetary hub. */
const PREVIEW_WHEEL_URLS = [
  './assets/models/tires/firestone.glb',
  './assets/models/tires/beadlock.glb',
  './assets/models/tires/hub.glb',
];

// Mirrors public/assets/models/trucks/trucks.json (tools/convert_trucks.py), used only when
// src/trucks.ts and the catalog are both unavailable.  One row per truck, one truck per body
// family: the shipped catalog is 25 DISTINCT trucks (no year/colour variants), in popularity
// order, so the garage still opens with the right shapes in the right order if the catalog
// fetch fails.
const FALLBACK_TRUCKS: GarageTruckDef[] = [
  // 1 Grave Digger ... 25 Classroom Crusher: the same ranking trucks.json carries in `rank`.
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

  // ---- ranks 30..49 + the four career blank shells: mirrored from
  // public/assets/models/trucks/trucks.json so the built-in list matches the catalog.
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
  {
    id: 'blankpanel', name: 'Plain Panel Van (1951 Ford)', driver: '', family: 'ford', familyName: '1951 Ford Panel Van', body: 'assets/models/trucks/bodies/ford/body.glb', skinMapUrl: 'assets/tex/skins/blankpanel.jpg', lengthM: 5.18,
  },
  {
    id: 'blankwillys', name: 'Plain Panel Van (1948 Willys)', driver: '', family: 'willys', familyName: '1948 Willys Panel Van', body: 'assets/models/trucks/bodies/willys/body.glb', skinMapUrl: 'assets/tex/skins/blankwillys.jpg', lengthM: 5.18,
  },
  {
    id: 'blankpeterbilt', name: 'Plain Long-Nose (Peterbilt)', driver: '', family: 'peterbilt', familyName: '2022 Custom Peterbilt', body: 'assets/models/trucks/bodies/peterbilt/body.glb', skinMapUrl: 'assets/tex/skins/blankpeterbilt.jpg', lengthM: 5.18,
  },
  {
    id: 'blankskull', name: 'Plain Skull Shell', driver: '', family: 'knucklehead', familyName: '2015 Custom Skull', body: 'assets/models/trucks/bodies/knucklehead/body.glb', skinMapUrl: 'assets/tex/skins/blankskull.jpg', lengthM: 5.18,
  },
];

const STAT_LABELS = ['POWER', 'GRIP', 'AIR', 'SPEED'];

// ---- list thumbnails ---------------------------------------------------------
// A 60-truck list needs pictures, and 60 GLBs at boot is not an option.  Each thumbnail is the
// truck rendered once by the garage's own renderer into an offscreen target, when its card
// scrolls into view, then kept as a data URL.  The body it needs comes from the shared family
// prototype in src/trucks.ts, so scrolling the whole list touches 7 meshes at most.
const THUMB_W = 176;
const THUMB_H = 120;
const THUMB_YAW = -0.62;          // same hero 3/4 angle the turntable starts on
const THUMB_BG = [13, 16, 24];    // the RT is transparent; composite over the card's dark tone
const THUMB_JPEG_Q = 0.82;

const TEXTURE_KEYS = [
  'map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap', 'alphaMap',
  'bumpMap', 'displacementMap', 'lightMap', 'specularMap', 'clearcoatMap', 'clearcoatNormalMap',
  'clearcoatRoughnessMap', 'sheenColorMap', 'transmissionMap', 'envMap',
];

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const byId = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
  document.getElementById(id) as T | null;

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

const delay = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

/** Escape text that comes from a catalog file before it goes into innerHTML. */
function esc(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Fold text for searching: lowercase, accents stripped, punctuation collapsed to spaces.
 * "Scooby-Doo!" and "scoobydoo" and "SCOOBY DOO" all fold to the same tokens, so a query for
 * "gd42" or "anderson 2026" or "scooby" finds what the user meant.
 */
function foldText(v: unknown): string {
  let s = String(v ?? '');
  try { s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch { /* old engine: skip */ }
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function readStoredId(): string {
  try {
    const canonical = localStorage.getItem(LS_KEY);
    if (canonical) return canonical;
    // LEGACY: a pick stored by a build that wrote only `mj-truck-id`. Migrate it onto the
    // canonical key so the game (src/trucks.ts) and the garage agree from now on.
    const legacy = localStorage.getItem(LS_KEY_LEGACY);
    if (legacy) {
      try { localStorage.setItem(LS_KEY, legacy); } catch { /* ignore */ }
      return legacy;
    }
    return '';
  } catch { return ''; }
}

function writeStoredId(id: string): void {
  try {
    localStorage.setItem(LS_KEY, id);
    // one key only: drop the legacy garage key so it can never disagree with the canonical one
    localStorage.removeItem(LS_KEY_LEGACY);
  } catch { /* private mode — selection still lives in memory */ }
}

function hash32(str: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/** Deterministic PRNG so a truck's stat bars never change between sessions. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Two accent hues derived from the truck id — used by the card strip and the placeholder. */
function accentHues(id: string): { h1: number; h2: number } {
  const h = hash32(id || 'truck');
  const h1 = h % 360;
  const h2 = (h1 + 28 + ((h >>> 9) % 54)) % 360;
  return { h1, h2 };
}

const cssHsl = (h: number, s: number, l: number) => `hsl(${h.toFixed(0)}, ${s}%, ${l}%)`;
const threeHsl = (h: number, s: number, l: number) => new THREE.Color().setHSL(h / 360, s, l);

function sanitizeDef(raw: any): GarageTruckDef | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id ?? raw.truckId ?? raw.slug ?? '').trim();
  if (!id) return null;
  const name = String(raw.name ?? raw.title ?? raw.label ?? id).trim();
  const driver = String(raw.driver ?? raw.driverName ?? '').trim();
  const body = String(raw.bodyUrl ?? raw.body ?? raw.bodyStyle ?? '').trim();
  if (!body && raw.family) {
    // a row that only names the family still resolves to the shared body
    return finishDef(raw, id, name, driver, `assets/models/trucks/bodies/${String(raw.family).trim()}/body.glb`);
  }
  return finishDef(raw, id, name, driver, body);
}

function finishDef(raw: any, id: string, name: string, driver: string, body: string): GarageTruckDef {
  const lenRaw = Number(raw.lengthM ?? raw.length ?? DEFAULT_LENGTH_M);
  const def: GarageTruckDef = {
    id,
    name: name || id,
    driver,
    body,
    skin: raw.skin != null ? String(raw.skin) : undefined,
    hash: raw.hash != null ? String(raw.hash) : undefined,
    lengthM: Number.isFinite(lenRaw) && lenRaw > 0 ? lenRaw : DEFAULT_LENGTH_M,
  };
  if (raw.bodyUrl != null) def.bodyUrl = String(raw.bodyUrl);
  if (raw.skinMapUrl != null) def.skinMapUrl = String(raw.skinMapUrl);
  const byMat = raw.skinsByMaterial;
  if (byMat && typeof byMat === 'object' && !Array.isArray(byMat)) {
    const map: Record<string, string> = {};
    for (const k of Object.keys(byMat)) {
      const u = String(byMat[k] ?? '').trim();
      if (u) map[k] = u;
    }
    if (Object.keys(map).length) def.skinsByMaterial = map;
  }
  if (raw.family != null) def.family = String(raw.family).trim();
  else {
    const m = /bodies\/([a-z0-9_-]+)\//i.exec(body);
    if (m) def.family = m[1].toLowerCase();
  }
  if (raw.familyName != null) def.familyName = String(raw.familyName).trim();
  if (raw.skinId != null) def.skinId = String(raw.skinId).trim();
  const rank = Number(raw.rank);
  if (Number.isFinite(rank) && rank > 0) def.rank = Math.round(rank);
  // engine layout: whitelisted like the truck catalog's own toDef() — a row that predates the
  // field, or anything that is not exactly 'front', is the mid-engine truck.
  const placement = String(raw.enginePlacement ?? raw.engine ?? '').trim().toLowerCase();
  if (placement === 'front' || placement === 'mid') def.enginePlacement = placement as 'mid' | 'front';
  if (raw.note != null) def.note = String(raw.note).trim();
  const year = Number(raw.year);
  if (Number.isFinite(year) && year > 0) def.year = year;
  const tris = Number(raw.tris);
  if (Number.isFinite(tris) && tris > 0) def.tris = tris;
  const skinBytes = Number(raw.skinBytes);
  if (Number.isFinite(skinBytes) && skinBytes > 0) def.skinBytes = skinBytes;
  return def;
}

/** POWER / GRIP / AIR / SPEED bars: stable per truck, nudged by its real wheelbase. */
function statsFor(def: GarageTruckDef): { label: string; v: number }[] {
  const rnd = mulberry32(hash32(`${def.id}|${def.body || ''}`));
  const len = Number.isFinite(def.lengthM) && def.lengthM ? (def.lengthM as number) : DEFAULT_LENGTH_M;
  const lenBias = clamp((len - DEFAULT_LENGTH_M) / 0.8, -1, 1) * 0.05; // long trucks carry speed, short ones turn
  const vals = [
    0.62 + rnd() * 0.36 - lenBias,
    0.56 + rnd() * 0.4 + lenBias * 0.7,
    0.58 + rnd() * 0.4,
    0.6 + rnd() * 0.38 + lenBias,
  ];
  return STAT_LABELS.map((label, i) => ({ label, v: clamp(vals[i], 0.34, 0.99) }));
}

// ---------------------------------------------------------------------------
// Thumbnail compositing + the module's own stylesheet
// ---------------------------------------------------------------------------

let thumbCanvas2d: HTMLCanvasElement | null = null;

/**
 * GL pixels (bottom-up rows, premultiplied-looking alpha) -> a JPEG data URL: rows flipped,
 * alpha composited over the card's dark tone so a transparent render target cannot punch holes.
 */
function compositeThumb(buf: Uint8Array, w: number, h: number): string | null {
  if (!thumbCanvas2d) {
    thumbCanvas2d = document.createElement('canvas');
    thumbCanvas2d.width = THUMB_W;
    thumbCanvas2d.height = THUMB_H;
  }
  const cv = thumbCanvas2d;
  const ctx = cv.getContext('2d');
  if (!ctx) return null;
  const img = ctx.createImageData(w, h);
  const dst = img.data;
  const [br, bg, bb] = THUMB_BG;
  for (let y = 0; y < h; y++) {
    const srow = (h - 1 - y) * w * 4;
    const drow = y * w * 4;
    for (let x = 0; x < w; x++) {
      const si = srow + x * 4;
      const di = drow + x * 4;
      const a = buf[si + 3] / 255;
      dst[di] = buf[si] * a + br * (1 - a);
      dst[di + 1] = buf[si + 1] * a + bg * (1 - a);
      dst[di + 2] = buf[si + 2] * a + bb * (1 - a);
      dst[di + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  try { return cv.toDataURL('image/jpeg', THUMB_JPEG_Q); } catch { return null; }
}

/**
 * Styles for the pieces this module adds to the overlay (search field, family headers, thumbnail
 * slots).  Appended to <head> once, so it lands after index.html's rules and wins the ties on
 * the classes it shares with them — the garage owns its own look without editing index.html.
 */
const GARAGE_CSS = `
  /* HOT SEAT turn line (main.ts nextTurnFlow passes OpenGarageOpts.turn): it replaces the brand
     line in the header and stays visible in BOTH orientations, because the landscape breakpoint
     hides .gBrand — the one place a "whose pick is this" line must not disappear. 12 px / 800
     weight, ellipsised, so a 14-character driver name cannot push the header around. */
  #garage .gTurn { display: none; margin: 3px 0 0; max-width: 100%; font-size: 12px; font-weight: 800;
    line-height: 1.15; letter-spacing: 1.3px; text-transform: uppercase; color: #ffd400;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #garage.mj-turn .gTurn { display: block; }
  #garage.mj-turn .gBrand { display: none; }
  @media (orientation: landscape) and (max-height: 560px) {
    #garage .gTurn { margin: 2px 0 0; font-size: 11px; letter-spacing: 1px; max-width: 46vw; }
  }
  /* REPAIR SHELL (src/shellDamage.ts): a repair the MECHANICAL damage model never needs — the
     fibreglass is a separate model and the garage is where it is mended. Accent when there is
     something to fix, dimmed when the shell is already whole. */
  #garageRepair { border-color: rgba(255,212,0,.55); color: #ffd400; }
  #garageRepair.gRepairOn { background: rgba(255,212,0,.16); box-shadow: 0 0 0 1px rgba(255,212,0,.35) inset; }
  #garageRepair[disabled] { opacity: .42; cursor: default; border-color: rgba(255,255,255,.18); color: #cfd3da; }
#garage .gSearchRow { position: sticky; top: -2px; z-index: 4; display: grid; align-items: center;
  grid-template-columns: minmax(0, 1fr) auto; gap: 8px; padding: 2px 0 8px;
  background: linear-gradient(180deg, rgba(7,9,13,.99) 58%, rgba(7,9,13,0)); }
/* top: -2px because .gList carries 2 px of top padding: the row has to stick flush to the
   scrollport edge or the scrolled card underneath peeks out above it */
#garage .gSearch { width: 100%; margin: 0; padding: 9px 12px; border-radius: 10px; font: inherit;
  font-size: 12px; letter-spacing: .3px; color: #fff; background: rgba(255,255,255,.06);
  border: 1px solid rgba(255,255,255,.14); outline: none;
  -webkit-appearance: none; appearance: none; }
#garage .gSearch::placeholder { color: rgba(255,255,255,.36); }
#garage .gSearch:focus { border-color: rgba(255,212,0,.6); background: rgba(255,255,255,.09); }
#garage .gSearch::-webkit-search-cancel-button { -webkit-appearance: none; appearance: none; }
#garage .gCount { font-size: 9px; letter-spacing: 1.8px; text-transform: uppercase; opacity: .45;
  white-space: nowrap; }
#garage .gGroup { display: flex; align-items: baseline; justify-content: space-between; gap: 8px;
  padding: 9px 2px 1px; border-bottom: 1px solid rgba(255,255,255,.07); }
#garage .gGroupName { font-size: 9.5px; font-weight: 900; letter-spacing: 2.2px;
  text-transform: uppercase; color: #ffd400; opacity: .92; }
#garage .gGroupCount { font-size: 9px; letter-spacing: 1.4px; opacity: .42; }
#garage .gEmpty { padding: 16px 2px; font-size: 11px; letter-spacing: 1.6px;
  text-transform: uppercase; opacity: .45; }
#garage .gCard { grid-template-columns: 76px minmax(0, 1fr); align-items: start;
  grid-template-areas: "thumb top" "thumb stats"; column-gap: 10px; }
#garage .gCard > .gCardTop { grid-area: top; min-width: 0; }
#garage .gCard > .gStats { grid-area: stats; }
#garage .gThumb { grid-area: thumb; position: relative; display: block; width: 76px; height: 52px;
  border-radius: 9px; overflow: hidden; border: 1px solid rgba(255,255,255,.09);
  background: linear-gradient(140deg, rgba(255,255,255,.09), rgba(255,255,255,.015)); }
#garage .gThumb img { width: 100%; height: 100%; object-fit: cover; display: block; opacity: 0;
  transition: opacity .28s ease; }
#garage .gThumb img.on { opacity: 1; }
/* the name now has a picture beside it, so it gets the full card width: the LOCKED IN badge
   rides on the thumbnail instead of eating 60 px of the title */
#garage .gCard .gName { padding-right: 4px; }
/* z-index so the badge paints ABOVE .gThumb (the thumb is position:relative and comes later in
   the DOM, so without it the thumbnail covered the badge and only "LO…" showed) */
#garage .gCard .gTag { left: 5px; right: auto; top: 5px; padding: 1px 5px; font-size: 8px;
  letter-spacing: .5px; z-index: 2; max-width: calc(100% - 8px); overflow: hidden;
  text-overflow: ellipsis; white-space: nowrap; }
#garage .gCard .gYear { display: inline-block; margin-left: 6px; padding: 1px 5px;
  border-radius: 5px; font-size: 8.5px; font-weight: 800; letter-spacing: 1.2px;
  background: rgba(255,255,255,.10); color: rgba(255,255,255,.72); }
/* popularity rank chip: the catalog is ordered 1..25 by fame, one truck per body family, so the
   chip is the only thing on the card that says "this is the order" */
#garage .gCard .gRank { display: inline-block; margin-right: 6px; padding: 1px 5px;
  border-radius: 5px; font-size: 8.5px; font-weight: 900; letter-spacing: .8px;
  background: rgba(255,212,0,.16); color: #ffd400; vertical-align: 1px; }
@media (max-width: 860px) {
  /* iOS zooms the whole page into an input below 16 px — keep the search field at 16 px on
     phones so focusing it cannot push the garage off-screen */
  #garage .gSearch { font-size: 16px; padding: 10px 12px; }
  #garage .gSearchRow { padding: 4px 0 8px; }
}
@media (max-width: 430px) {
  #garage .gCard { grid-template-columns: 68px minmax(0, 1fr); column-gap: 9px; }
  #garage .gThumb { width: 68px; height: 46px; }
}
/* Landscape phones (844x390, 667x375 …).  index.html lays the garage out as list | stage there
   with the action row under the stage, so the list column is ~320-340 px tall but only ~270-345
   px wide; this sheet owns the pieces inside it that were sized for a portrait column, so it
   trims the search row (a 16 px field at 10+10 padding was 55 px — a sixth of the list) and the
   card padding/thumbnail so more than two trucks show at once.  Injected after index.html's
   rules, so it wins the tie against the max-width: 860 px block above. */
@media (orientation: landscape) and (max-height: 560px) {
  /* solid to 86 % of the row so a scrolled card cannot ghost through the fade below the field
     (the portrait row is 55 px tall, this one is ~37 px, so the same 42 % fade zone was most of
     the input's lower edge); the fade now lands inside the row's own 6 px bottom padding */
  #garage .gSearchRow { padding: 0 0 6px;
    background: linear-gradient(180deg, rgba(7,9,13,.99) 0, rgba(7,9,13,.985) 86%, rgba(7,9,13,0) 100%); }
  #garage .gSearch { padding: 7px 12px; }
  #garage .gCard { grid-template-columns: 64px minmax(0, 1fr); column-gap: 9px;
    padding: 9px 11px 9px 14px; gap: 6px; }
  #garage .gThumb { width: 64px; height: 44px; }
  #garage .gStats { gap: 3px; }
  #garage .gGroup { padding: 7px 2px 1px; }
}
`;

function injectGarageCss(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById('mjGarageCss')) return;
  const style = document.createElement('style');
  style.id = 'mjGarageCss';
  style.textContent = GARAGE_CSS;
  document.head.appendChild(style);
}

// ---------------------------------------------------------------------------
// Optional sibling modules (never fatal when missing)
// ---------------------------------------------------------------------------

let trucksModule: TrucksModule | null = null;
let trucksProbed = false;
let trucksProbedAt = 0;

/**
 * Pull in `src/trucks.ts` if it exists. `import.meta.glob` keeps the reference
 * optional: tsc stays clean and a missing file just yields an empty map.
 */
async function loadTrucksModule(force = false): Promise<TrucksModule | null> {
  if (trucksModule || trucksProbed) {
    if (!force) return trucksModule;
    if (trucksProbedAt && Date.now() - trucksProbedAt < 10000) return trucksModule;
  }
  trucksProbed = true;
  trucksProbedAt = Date.now();

  const map = import.meta.glob('./trucks.ts') as Record<string, () => Promise<any>>;
  const key = Object.keys(map)[0];
  if (key) {
    try {
      const mod = (await map[key]()) as TrucksModule;
      if (mod && typeof mod.loadTruckCatalog === 'function') { trucksModule = mod; return trucksModule; }
    } catch (e) {
      console.warn('[garage] src/trucks.ts failed to load — using the built-in list', e);
    }
  }
  // Dev escape hatch: the glob map is captured when this file is transformed, so a
  // trucks.ts that appeared later is picked up through the dev server instead.
  try {
    const spec: string = '/src/trucks.ts'; // kept in a variable: tsc must not resolve it
    const mod = (await import(/* @vite-ignore */ spec)) as TrucksModule;
    if (mod && typeof mod.loadTruckCatalog === 'function') trucksModule = mod;
  } catch { /* not there yet */ }
  return trucksModule;
}

/** Lazy tuning panel (src/tuningUi.ts), optional like the catalog. */
async function openTuningPanelIfAvailable(): Promise<boolean> {
  const call = (mod: any): boolean => {
    if (mod && typeof mod.openTuningPanel === 'function') { mod.openTuningPanel(); return true; }
    if (mod && mod.default && typeof mod.default.openTuningPanel === 'function') {
      mod.default.openTuningPanel();
      return true;
    }
    return false;
  };
  const map = import.meta.glob('./tuningUi.ts') as Record<string, () => Promise<any>>;
  const key = Object.keys(map)[0];
  if (key) {
    try { if (call(await map[key]())) return true; } catch (e) { console.warn('[garage] tuning panel failed to load', e); }
  }
  try {
    const spec: string = '/src/tuningUi.ts'; // same reason as above
    return call(await import(/* @vite-ignore */ spec));
  } catch { return false; }
}

// ---------------------------------------------------------------------------
// Three.js helpers (all of them are private to the garage's own scene)
// ---------------------------------------------------------------------------

function toObject3D(v: any): THREE.Object3D | null {
  if (!v) return null;
  if (v.isObject3D) return v;
  if (v.scene && v.scene.isObject3D) return v.scene;
  if (v.object && v.object.isObject3D) return v.object;
  if (v.root && v.root.isObject3D) return v.root;
  return null;
}

/**
 * Clone a model that belongs to someone else (the sibling catalog may cache and
 * hand out live instances): geometry/textures stay shared, materials are cloned
 * so the studio rig can tune them — and dispose them — without touching the game.
 */
function cloneForGarage(obj: THREE.Object3D): THREE.Object3D {
  let copy: THREE.Object3D;
  try { copy = obj.clone(true); } catch { return obj; }
  copy.traverse((o: any) => {
    if (!o.isMesh || !o.material) return;
    const cloneMat = (m: any) => {
      try { return m && typeof m.clone === 'function' ? m.clone() : m; } catch { return m; }
    };
    if (Array.isArray(o.material)) o.material = o.material.map(cloneMat);
    else o.material = cloneMat(o.material);
  });
  return copy;
}

function disposeObject(obj: THREE.Object3D, opts: { geometry: boolean; material: boolean; textures: boolean }): void {
  obj.traverse((o: any) => {
    if (opts.geometry && o.geometry && typeof o.geometry.dispose === 'function') {
      try { o.geometry.dispose(); } catch { /* already gone */ }
    }
    if (!opts.material || !o.material) return;
    const mats: any[] = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (!m) continue;
      if (opts.textures) {
        for (const k of TEXTURE_KEYS) {
          const t = m[k];
          if (t && typeof t.dispose === 'function') { try { t.dispose(); } catch { /* ignore */ } }
        }
      }
      if (typeof m.dispose === 'function') { try { m.dispose(); } catch { /* ignore */ } }
    }
  });
}

/** Probe + parse a GLB, so a missing file is one quiet failure instead of a parse error. */
async function loadGLB(url: string): Promise<THREE.Object3D> {
  let head: Response;
  try { head = await fetch(url, { method: 'HEAD', cache: 'no-store' }); } catch { throw new Error(`fetch failed: ${url}`); }
  if (!head.ok) throw new Error(`HTTP ${head.status}: ${url}`);
  const ct = (head.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('text/html') || ct.includes('text/plain')) throw new Error(`not a model: ${url}`);
  const gltf = await new GLTFLoader().loadAsync(url);
  const root = (gltf as any).scene || (gltf as any).scenes?.[0];
  if (!root) throw new Error(`empty gltf: ${url}`);
  return root as THREE.Object3D;
}

// ---- preview wheels ---------------------------------------------------------
// The turntable shows the converted body, which is a shell with nothing under it: these add the
// four converted wheels at the truck's real track, wheelbase and ride height so the preview
// reads as a complete monster truck instead of a floating panel van.

let wheelProtoPromise: Promise<THREE.Object3D | null> | null = null;

/** The converted wheel, built once per page and cloned per corner. Null = the tire GLB is missing. */
function loadPreviewWheel(): Promise<THREE.Object3D | null> {
  if (!wheelProtoPromise) {
    wheelProtoPromise = (async () => {
      const proto = new THREE.Group();
      proto.name = 'garageWheelProto';
      let tire = false;
      for (const url of PREVIEW_WHEEL_URLS) {
        try {
          const part = await loadGLB(url);
          part.traverse((o: any) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = false; } });
          proto.add(part);
          if (/firestone/i.test(url)) tire = true;
        } catch { /* an optional dress part — the wheel is still a wheel without it */ }
      }
      return tire ? proto : null;
    })();
  }
  return wheelProtoPromise;
}

let fallbackWheelGeo: THREE.BufferGeometry | null = null;
let fallbackWheelMat: THREE.MeshStandardMaterial | null = null;

/** Fallback corner: one dark cylinder of the same size, axle on X like the GLB wheel. */
function makeFallbackWheel(): THREE.Object3D {
  if (!fallbackWheelGeo) {
    fallbackWheelGeo = new THREE.CylinderGeometry(
      PREVIEW_WHEEL.radius, PREVIEW_WHEEL.radius, PREVIEW_WHEEL.width, 28, 1,
    );
    fallbackWheelGeo.rotateZ(Math.PI / 2);   // cylinder Y axis -> X: the wheel space the GLB uses
    fallbackWheelMat = new THREE.MeshStandardMaterial({ color: 0x0b0c0f, metalness: 0.05, roughness: 0.92 });
  }
  const tire = new THREE.Mesh(fallbackWheelGeo, fallbackWheelMat as THREE.Material);
  tire.castShadow = true;
  return tire;
}

/**
 * Give a mounted body its wheels: four corners at x = ±1.3589, z = ±1.524, centres 0.8382 m above
 * the deck (so the tires stand on it), and the body lifted by the 1.80 m the game mounts its rocker
 * at. Shared geometry/materials, so this costs four object nodes, not four models.
 */
async function attachPreviewWheels(holder: THREE.Object3D): Promise<void> {
  if (holder.getObjectByName('garageWheels')) return;

  let proto: THREE.Object3D | null = null;
  try { proto = await loadPreviewWheel(); } catch { proto = null; }

  const wheels = new THREE.Group();
  wheels.name = 'garageWheels';
  const corners: [number, number][] = [[1, 1], [-1, 1], [1, -1], [-1, -1]];   // x, z signs
  for (const [sx, sz] of corners) {
    const wheel = proto ? proto.clone(true) : makeFallbackWheel();
    if (sx < 0) wheel.rotation.y = Math.PI;   // rim face + hub point outboard on both sides
    wheel.position.set(sx * PREVIEW_WHEEL.halfTrack, PREVIEW_WHEEL.radius, sz * PREVIEW_WHEEL.halfBase);
    wheels.add(wheel);
  }

  // Lift everything already in the holder (the body) to its in-game ride height before the
  // wheels go in, so the wheels are not lifted with it.
  for (const child of holder.children) child.position.y += PREVIEW_WHEEL.rocker;
  holder.add(wheels);
}

/** Shadow flags + studio tweaks. Only ever called on objects/materials we own. */
function prepareForStage(obj: THREE.Object3D): void {
  obj.traverse((o: any) => {
    if (!o.isMesh) return;
    o.castShadow = true;
    o.receiveShadow = false; // the deck catches the shadow; self-shadowing only adds acne
    const mats: any[] = Array.isArray(o.material) ? o.material : o.material ? [o.material] : [];
    let innerShell = false;
    for (const m of mats) {
      if (!m) continue;
      if (typeof m.envMapIntensity === 'number') m.envMapIntensity = 1.0;
      // Converted bodies are usually single-sided shells — but the Beam-Monsters bodies are
      // two-sided ON PURPOSE: the painted face and the fibreglass liner are one surface stored
      // twice, coincident to < 0.2 mm and facing opposite ways. Forcing DoubleSide on that pair
      // is the z-fighting the garage preview showed on every panel. The converter backface-culls
      // both slots and flags them through the material extras; honour that and only fall back to
      // DoubleSide for the parts it left alone.
      const shell = m.userData ? m.userData.mjTwoSidedShell : undefined;
      const role = typeof shell === 'string' ? shell
        : (/fib(?:er|re)glass/i.test(String(m.name ?? '')) ? 'inner' : '');
      if (m.side !== undefined) {
        m.side = role === 'outer' || role === 'inner' ? THREE.FrontSide : THREE.DoubleSide;
      }
      if (role === 'inner') {              // belt-and-braces if anything still draws both faces
        innerShell = true;
        m.polygonOffset = true;
        m.polygonOffsetFactor = 1;
        m.polygonOffsetUnits = 2;
      }
    }
    if (innerShell) o.renderOrder = Math.max(o.renderOrder ?? 0, 1);   // liner after the shell
  });
}

/**
 * Stand the model on the holder's floor, centred on the turntable axis, long axis
 * on +Z and scaled to the truck's real length. Same orientation heuristics the
 * game uses for converted bodies (src/heroModel.ts).
 */
function normalizeInto(obj: THREE.Object3D, holder: THREE.Group, def: GarageTruckDef): void {
  const len = Number.isFinite(def.lengthM) && def.lengthM && (def.lengthM as number) > 0
    ? (def.lengthM as number) : DEFAULT_LENGTH_M;
  const targetLen = clamp(len, 3.2, 9);

  obj.updateMatrixWorld(true);
  let box = new THREE.Box3().setFromObject(obj);
  let size = box.getSize(new THREE.Vector3());
  if (!Number.isFinite(size.x) || !Number.isFinite(size.y) || !Number.isFinite(size.z)) {
    holder.add(obj);
    return;
  }

  if (size.y > size.x * 1.35 && size.y > size.z * 1.35) {
    obj.rotation.x -= Math.PI / 2; // export arrived on its nose
    obj.updateMatrixWorld(true);
    box = new THREE.Box3().setFromObject(obj);
    size = box.getSize(new THREE.Vector3());
  }
  if (size.x > size.z) {
    obj.rotation.y += Math.PI / 2; // put the long axis on +Z
    obj.updateMatrixWorld(true);
    box = new THREE.Box3().setFromObject(obj);
    size = box.getSize(new THREE.Vector3());
  }

  const longAxis = size.z > 1e-3 ? size.z : Math.max(size.x, size.y, 1e-3);
  const scale = targetLen / longAxis;
  if (Number.isFinite(scale) && scale > 0 && scale < 1e6) {
    const centre = box.getCenter(new THREE.Vector3());
    obj.position.sub(new THREE.Vector3(centre.x, box.min.y, centre.z));
    obj.scale.multiplyScalar(scale);
    obj.position.multiplyScalar(scale);
  }
  holder.add(obj);
}

function makeModelInstance(obj: THREE.Object3D, def: GarageTruckDef, own: boolean): ModelInstance {
  const holder = new THREE.Group();
  holder.name = 'garageTruck';
  prepareForStage(obj);
  normalizeInto(obj, holder, def);
  return {
    root: holder,
    dispose: () => {
      holder.remove(obj);
      // Geometry/textures are only ours when we loaded or built them ourselves —
      // an external instance would otherwise lose its buffers out from under the game.
      disposeObject(obj, { geometry: own, material: true, textures: own });
    },
  };
}

/** Never leave the stage empty: a blocky monster truck in the truck's own accent colour. */
function makePlaceholder(def: GarageTruckDef): THREE.Object3D {
  const { h1, h2 } = accentHues(def.id);
  const g = new THREE.Group();
  g.name = 'placeholderTruck';

  const paint = new THREE.MeshStandardMaterial({ color: threeHsl(h1, 0.78, 0.46), metalness: 0.55, roughness: 0.3 });
  const stripe = new THREE.MeshStandardMaterial({ color: threeHsl(h2, 0.85, 0.52), metalness: 0.45, roughness: 0.35 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x14161c, metalness: 0.5, roughness: 0.55 });
  const glass = new THREE.MeshStandardMaterial({ color: 0x0a1220, metalness: 0.9, roughness: 0.16 });
  const rubber = new THREE.MeshStandardMaterial({ color: 0x0b0c0f, metalness: 0.05, roughness: 0.92 });
  const rim = new THREE.MeshStandardMaterial({ color: 0xb9c0cc, metalness: 0.95, roughness: 0.24 });

  const add = (geo: THREE.BufferGeometry, mat: THREE.Material, x: number, y: number, z: number) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    g.add(m);
    return m;
  };

  add(new THREE.BoxGeometry(1.7, 0.34, 4.3), dark, 0, 1.5, 0);              // chassis rails
  add(new THREE.BoxGeometry(2.15, 0.95, 3.5), paint, 0, 2.15, 0.1);         // body shell
  add(new THREE.BoxGeometry(2.2, 0.22, 3.3), stripe, 0, 2.3, 0.1);          // flank stripe
  add(new THREE.BoxGeometry(1.85, 0.75, 1.5), paint, 0, 2.9, -0.35);        // cab
  add(new THREE.BoxGeometry(2.0, 0.5, 1.2), paint, 0, 2.7, 1.2);            // bed
  add(new THREE.BoxGeometry(1.7, 0.5, 0.12), glass, 0, 2.95, 0.44);         // wind screen

  const wheels: [number, number][] = [[-1, -1], [1, -1], [-1, 1], [1, 1]];
  for (const [sx, sz] of wheels) {
    const tire = add(new THREE.CylinderGeometry(0.86, 0.86, 0.74, 26), rubber, sx * 1.2, 0.86, sz * 1.42);
    tire.rotation.z = Math.PI / 2;
    const hub = add(new THREE.CylinderGeometry(0.33, 0.33, 0.78, 18), rim, sx * 1.2, 0.86, sz * 1.42);
    hub.rotation.z = Math.PI / 2;
  }
  return g;
}

function makePlatformTexture(): THREE.Texture {
  const s = 512;
  const cv = document.createElement('canvas');
  cv.width = cv.height = s;
  const g = cv.getContext('2d')!;
  const r = s / 2;

  const base = g.createRadialGradient(r, r, r * 0.04, r, r, r);
  base.addColorStop(0, '#1d2130');
  base.addColorStop(0.68, '#13161f');
  base.addColorStop(0.92, '#0a0c12');
  base.addColorStop(1, '#05060a');
  g.fillStyle = base;
  g.fillRect(0, 0, s, s);

  // brushed rings
  for (let i = 1; i <= 7; i++) {
    g.beginPath();
    g.arc(r, r, r * (i / 7.9), 0, Math.PI * 2);
    g.strokeStyle = `rgba(255,255,255,${(0.06 - i * 0.005).toFixed(3)})`;
    g.lineWidth = 1.5;
    g.stroke();
  }

  // gold outer ring
  g.beginPath();
  g.arc(r, r, r * 0.945, 0, Math.PI * 2);
  g.strokeStyle = 'rgba(255,190,80,.55)';
  g.lineWidth = 5;
  g.stroke();

  // tick marks so the turntable spin reads
  g.save();
  g.translate(r, r);
  for (let i = 0; i < 48; i++) {
    g.rotate((Math.PI * 2) / 48);
    const long = i % 6 === 0;
    g.beginPath();
    g.moveTo(r * 0.79, 0);
    g.lineTo(r * (long ? 0.9 : 0.86), 0);
    g.strokeStyle = long ? 'rgba(255,205,95,.5)' : 'rgba(255,255,255,.15)';
    g.lineWidth = long ? 3 : 2;
    g.stroke();
  }
  g.restore();

  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/** Soft black radial blob that grounds the truck on the deck. */
function makeShadowBlobTexture(): THREE.Texture {
  const s = 256;
  const cv = document.createElement('canvas');
  cv.width = cv.height = s;
  const g = cv.getContext('2d')!;
  const r = s / 2;
  const grad = g.createRadialGradient(r, r, 0, r, r, r);
  grad.addColorStop(0, 'rgba(0,0,0,0.82)');
  grad.addColorStop(0.45, 'rgba(0,0,0,0.5)');
  grad.addColorStop(0.78, 'rgba(0,0,0,0.15)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, s, s);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Studio floor that fades to fully transparent at its edge (the canvas is alpha). */
function makeFloorTexture(): THREE.Texture {
  const s = 256;
  const cv = document.createElement('canvas');
  cv.width = cv.height = s;
  const g = cv.getContext('2d')!;
  const r = s / 2;
  const grad = g.createRadialGradient(r, r, r * 0.08, r, r, r);
  grad.addColorStop(0, 'rgba(38,45,64,0.92)');
  grad.addColorStop(0.34, 'rgba(24,29,43,0.6)');
  grad.addColorStop(0.62, 'rgba(13,16,25,0.26)');
  grad.addColorStop(1, 'rgba(6,8,12,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, s, s);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// ---------------------------------------------------------------------------
// Model acquisition
// ---------------------------------------------------------------------------

/** Wrap an already-normalised body (src/trucks.ts owns its geometry and textures). */
function wrapSharedInstance(obj: THREE.Object3D, def: GarageTruckDef, free: () => void): ModelInstance {
  const holder = new THREE.Group();
  holder.name = 'garageTruck';
  prepareForStage(obj);
  normalizeInto(obj, holder, def);          // a no-op on an already-normalised holder
  return {
    root: holder,
    dispose: () => {
      holder.remove(obj);
      // geometry + baked textures belong to the cached family prototype and the livery JPEG to
      // its LRU, so only the instance's own materials are freed here
      try { free(); } catch (e) { console.warn('[garage] shared body dispose failed', e); }
    },
  };
}

async function acquireModel(def: GarageTruckDef): Promise<{ instance: ModelInstance; source: ModelSource }> {
  const mod = trucksModule;

  // 1) the catalog's own loader: shared family body + this truck's livery, with its own dispose
  if (mod && typeof mod.loadTruckBodyInstance === 'function') {
    try {
      const inst = await mod.loadTruckBodyInstance(def);
      if (inst && inst.root) {
        return {
          instance: wrapSharedInstance(inst.root, def, () => {
            if (typeof inst.dispose === 'function') inst.dispose();
            else inst.root.removeFromParent();
          }),
          source: 'module',
        };
      }
    } catch (e) {
      console.warn('[garage] loadTruckBodyInstance failed — falling back to the GLB on disk', e);
    }
  }

  // 2) an older/src-less catalog module that only hands back a mounted body
  if (mod && typeof mod.loadTruckBody === 'function') {
    try {
      const got: any = await mod.loadTruckBody(def);
      if (typeof got === 'string' && got) {
        const scene = await loadGLB(got);
        return { instance: makeModelInstance(scene, def, true), source: 'glb' };
      }
      const obj = toObject3D(got);
      if (obj) {
        const free = (obj.userData && obj.userData.mjDispose) as (() => void) | undefined;
        const inst = wrapSharedInstance(obj, def, () => {
          if (typeof free === 'function') free();
        });
        return { instance: inst, source: 'module' };
      }
    } catch (e) {
      console.warn('[garage] loadTruckBody failed — falling back to the GLB on disk', e);
    }
  }

  // 2) the body on disk: the catalog's own path first, then the conventional location
  for (const url of bodyUrls(def)) {
    try {
      const scene = await loadGLB(url);
      return { instance: makeModelInstance(scene, def, true), source: 'glb' };
    } catch { /* try the next candidate */ }
  }

  // 3) never leave the stage empty
  return { instance: makeModelInstance(makePlaceholder(def), def, true), source: 'placeholder' };
}

/**
 * Candidate body URLs: the shared family body from the catalog first, then the two directory
 * conventions (bodies/<family>/, and the pre-split <id>/ for an old catalog).
 */
function bodyUrls(def: GarageTruckDef): string[] {
  const urls: string[] = [];
  const stamp = (u: string): string =>
    /[?&]v=/.test(u) || !def.hash ? u : u + (u.includes('?') ? '&' : '?') + 'v=' + encodeURIComponent(def.hash);
  const push = (u: string) => { if (u && !urls.includes(u)) urls.push(u); };
  const raw = String(def.bodyUrl ?? def.body ?? '').trim();
  if (raw && /\.(glb|gltf)(\?|#|$)/i.test(raw)) push(stamp(asUrl(raw)));
  const fam = String(def.family ?? '').trim();
  if (fam) push(stamp(`./assets/models/trucks/bodies/${fam}/body.glb`));
  const id = String(def.id ?? '').trim();
  if (id) push(stamp(`./assets/models/trucks/${id}/body.glb`));
  return urls;
}

/** A catalog path relative to the site root → a URL that works from the page. */
function asUrl(p: string): string {
  const s = p.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith('//') || s.startsWith('/') || s.startsWith('./') || s.startsWith('../')) return s;
  return './' + s;
}

// ---------------------------------------------------------------------------
// Garage
// ---------------------------------------------------------------------------

class Garage {
  // DOM
  private overlay: HTMLElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private listEl: HTMLElement | null = null;
  private spinEl: HTMLElement | null = null;
  private toastEl: HTMLElement | null = null;
  private mounted = false;
  private sizeHooked = false;

  // three (garage's own renderer — never touches window.__MJ)
  private renderer: THREE.WebGLRenderer | null = null;
  private scene: THREE.Scene | null = null;
  private camera: THREE.PerspectiveCamera | null = null;
  private turntable: THREE.Group | null = null;
  private envRT: THREE.WebGLRenderTarget | null = null;
  private model: THREE.Object3D | null = null;
  private modelDispose: (() => void) | null = null;
  private modelId = '';
  private modelSource: ModelSource = 'placeholder';
  private lastFamily = '';
  private resizeObs: ResizeObserver | null = null;

  // state
  private isOpen = false;
  private catalog: GarageTruckDef[] = [];
  private catalogSource: 'none' | 'module' | 'fallback' = 'none';
  private cards = new Map<string, HTMLElement>();
  private lockedId = '';
  private pendingId = '';
  private onCloseCb: ((id: string, reason: GarageCloseReason) => void) | null = null;
  /** HOT SEAT: the "Driver 2 of 4 · Sam" line shown in the header ('' = the plain GARAGE). */
  private turnEl: HTMLElement | null = null;
  private turnLabel = '';
  private loadToken = 0;
  private subscribed = false;
  private toastTimer = 0;
  /** Watches the track picker overlay so the two overlays can never be open at once. */
  private trackObserver: MutationObserver | null = null;

  // search + grouping (60 trucks is a list you filter, not one you scroll blind)
  private searchRow: HTMLElement | null = null;
  private searchEl: HTMLInputElement | null = null;
  private countEl: HTMLElement | null = null;
  private query = '';
  private filterTimer = 0;

  // thumbnails: rendered on demand into an offscreen target, kept as data URLs
  private thumbCache = new Map<string, string>();
  private thumbRT: THREE.WebGLRenderTarget | null = null;
  private thumbCam: THREE.PerspectiveCamera | null = null;
  private thumbQueue: string[] = [];
  private thumbBusy = false;
  private thumbIO: IntersectionObserver | null = null;
  private thumbRendered = 0;
  private thumbFailed = 0;
  /** The REPAIR SHELL button (created on mount: the shell damage is this build's own module). */
  private repairBtn: HTMLButtonElement | null = null;

  // loop
  private raf = 0;
  private running = false;
  private lastT = 0;
  private frames = 0;

  // ---------------------------------------------------------------- DOM wiring

  /** Idempotent: binds the overlay, the menu button and the hotkeys. */
  mount(): void {
    if (this.mounted) return;
    this.mounted = true;
    this.overlay = byId('garage');
    this.canvas = byId<HTMLCanvasElement>('garagePreview');
    this.listEl = byId('garageList');
    this.spinEl = byId('garageSpin');
    this.toastEl = byId('garageToast');

    byId('garageBtn')?.addEventListener('click', () => { void openGarage(); });
    this.mountRepairButton();
    this.mountTurnLabel();
    byId('garageBack')?.addEventListener('click', () => this.back());
    byId('garageSelect')?.addEventListener('click', () => this.commit());
    byId('garageTune')?.addEventListener('click', () => { void this.openTune(); });
    this.buildSearchRow();

    // The garage is modal: swallow hotkeys on the way down so W/S/A/D/C/V/R never
    // reach the sim underneath. keyup is deliberately NOT swallowed — a key held
    // when the garage opened still gets released in inputs.ts.
    window.addEventListener('keydown', this.onKeyDown, true);
  }

  /**
   * HOT SEAT turn line: `Driver 2 of 4 · Sam`, mounted as `#garageTurn` beside the GARAGE title.
   * Created here (not in index.html) for the same reason as REPAIR SHELL — the garage owns its own
   * chrome. Hidden until `open({ turn })` sets it; `close()` drops it again so a later plain
   * GARAGE pick can never show a stale seat.
   */
  private mountTurnLabel(): void {
    if (this.turnEl) return;
    const title = this.overlay?.querySelector('.gTitle');
    const holder = title?.parentElement;
    if (!holder) return;
    const el = document.createElement('div');
    el.id = 'garageTurn';
    el.className = 'gTurn';
    el.setAttribute('aria-live', 'polite');
    holder.appendChild(el);
    this.turnEl = el;
  }

  /** Write (or clear) the turn line and the `mj-turn` class the CSS keys on. */
  private setTurn(turn: OpenGarageOpts['turn']): void {
    this.mountTurnLabel();
    const name = String(turn?.name ?? '').trim();
    const index = Number(turn?.index ?? 0);
    const total = Number(turn?.total ?? 0);
    let label = '';
    if (name || index > 0) {
      const seat = (index > 0 && total > 0)
        ? `Driver ${index + 1} of ${total}`
        : `Driver ${index + 1}`;
      label = name ? `${seat} · ${name} — pick your truck` : `${seat} — pick your truck`;
    }
    this.turnLabel = label;
    if (this.turnEl) {
      this.turnEl.textContent = label;
      this.turnEl.classList.toggle('on', !!label);
    }
    this.overlay?.classList.toggle('mj-turn', !!label);
    // Back/Close semantics stay the picker's own; the label is the only thing that changes.
    const back = byId('garageBack');
    if (back) back.title = label ? 'Back to the scorecard — this driver keeps their seat' : '';
  }

  // ---------------------------------------------------------------- REPAIR SHELL

  /**
   * The REPAIR SHELL button. It is created here rather than in index.html because the shell
   * damage is this pass's own module (`src/shellDamage.ts`) and index.html is another agent's
   * file — the garage already injects its own search row and CSS the same way.
   */
  private mountRepairButton(): void {
    if (this.repairBtn) return;
    const row = byId('garageBack')?.parentElement;
    if (!row) return;
    const btn = document.createElement('button');
    btn.id = 'garageRepair';
    btn.type = 'button';
    btn.className = 'gBtn';
    btn.textContent = 'REPAIR SHELL';
    btn.title = 'Put the fibreglass panels back on the truck';
    btn.addEventListener('click', () => this.repairShellNow());
    row.insertBefore(btn, byId('garageBack'));
    this.repairBtn = btn;
    this.syncRepairButton();
  }

  /** Click: mend every panel and drop the debris (a no-op with a message when nothing is off). */
  private repairShellNow(): void {
    if (!shellDamaged()) { this.flash('the shell is already intact'); this.syncRepairButton(); return; }
    const ok = repairShell();
    this.flash(ok ? 'shell repaired — every panel is back on' : 'no fibreglass shell on this truck');
    this.syncRepairButton();
  }

  /** Label + state from the shell itself (nothing to repair -> the button says so and is dimmed). */
  private syncRepairButton(): void {
    const btn = this.repairBtn;
    if (!btn) return;
    const hurt = shellDamaged();
    btn.classList.toggle('gRepairOn', hurt);
    btn.disabled = !hurt;
    btn.textContent = hurt ? 'REPAIR SHELL' : 'SHELL OK';
    btn.setAttribute('aria-pressed', hurt ? 'true' : 'false');
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    if (!this.isOpen) return;
    // the sim must never see these keys, but the search field needs its arrows/typing
    e.stopPropagation();
    const typing = !!this.searchEl && e.target === this.searchEl;
    if (typing) {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (this.searchEl && this.searchEl.value) {
          this.searchEl.value = '';
          this.setQuery('');
        } else {
          this.back();
        }
      }
      return;                     // every other key belongs to the input
    }
    if (e.key === 'Escape') { e.preventDefault(); this.back(); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') { e.preventDefault(); this.step(1); return; }
    if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') { e.preventDefault(); this.step(-1); }
  };

  // ---------------------------------------------------------------- catalog

  private defOf(id: string): GarageTruckDef | undefined {
    for (const t of this.catalog) if (t.id === id) return t;
    return undefined;
  }

  private async ensureCatalog(): Promise<void> {
    if (this.catalogSource === 'module' && this.catalog.length) { this.syncUi(); return; }

    const mod = await loadTrucksModule(this.catalogSource !== 'module');
    let list: GarageTruckDef[] = [];
    let source: 'module' | 'fallback' = 'fallback';

    if (mod && typeof mod.loadTruckCatalog === 'function') {
      try {
        const got: any = await mod.loadTruckCatalog();
        const raw: any[] = Array.isArray(got) ? got : Array.isArray(got?.trucks) ? got.trucks : [];
        const seen = new Set<string>();
        for (const r of raw) {
          const d = sanitizeDef(r);
          if (!d || seen.has(d.id)) continue;
          seen.add(d.id);
          list.push(d);
        }
        if (list.length) source = 'module';
      } catch (e) {
        console.warn('[garage] loadTruckCatalog failed — using the built-in list', e);
      }
    }
    if (!list.length) {
      list = FALLBACK_TRUCKS.map(sanitizeDef).filter((d): d is GarageTruckDef => !!d);
      source = 'fallback';
    }

    this.catalog = list;
    this.catalogSource = source;

    // which truck is actually in the game right now?
    let sel = '';
    if (mod && typeof mod.getSelectedTruckId === 'function') {
      try { sel = String(mod.getSelectedTruckId() ?? ''); } catch { /* ignore */ }
    }
    if (!this.defOf(sel)) sel = readStoredId();
    if (!this.defOf(sel)) sel = this.catalog[0].id;
    this.lockedId = sel;
    this.pendingId = sel;

    this.subscribeModule(mod);
    this.renderList();
    this.syncUi();
  }

  private subscribeModule(mod: TrucksModule | null): void {
    if (this.subscribed || !mod || typeof mod.onTruckChange !== 'function') return;
    this.subscribed = true;
    try {
      mod.onTruckChange((t: unknown) => {
        const id = typeof t === 'string' ? t : (t as any)?.id;
        if (!id || !this.defOf(String(id))) return;
        this.lockedId = String(id);
        this.syncUi();
      });
    } catch (e) { console.warn('[garage] onTruckChange unavailable', e); }
  }

  // ---------------------------------------------------------------- list UI

  /** The search field + result count, kept as one element so re-rendering cannot blur it. */
  private buildSearchRow(): void {
    if (this.searchRow || !this.listEl) return;
    const row = document.createElement('div');
    row.className = 'gSearchRow';
    const input = document.createElement('input');
    input.type = 'search';
    input.id = 'garageSearch';
    input.className = 'gSearch';
    input.placeholder = 'Search trucks — name, year';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.setAttribute('aria-label', 'Search trucks');
    input.addEventListener('input', () => {
      if (this.filterTimer) clearTimeout(this.filterTimer);
      this.filterTimer = window.setTimeout(() => {
        this.filterTimer = 0;
        this.setQuery(input.value);
      }, 90);
    });
    const count = document.createElement('span');
    count.className = 'gCount';
    count.id = 'garageCount';
    row.appendChild(input);
    row.appendChild(count);
    this.searchRow = row;
    this.searchEl = input;
    this.countEl = count;
  }

  /** Everything a query token is matched against, folded to bare lowercase letters + digits. */
  private haystack(t: GarageTruckDef): string {
    return foldText([t.name, t.driver, t.familyName, t.family, t.year ? String(t.year) : '',
      t.id, t.skinId].filter(Boolean).join(' '));
  }

  /** The catalog rows the current query leaves visible, in catalog order. */
  private visibleCatalog(): GarageTruckDef[] {
    const tokens = foldText(this.query).split(/\s+/).filter(Boolean);
    if (!tokens.length) return this.catalog;
    return this.catalog.filter((t) => {
      const hay = this.haystack(t);
      return tokens.every((tok) => hay.includes(tok));
    });
  }

  private updateCount(shown: number): void {
    const el = this.countEl;
    if (!el) return;
    const total = this.catalog.length;
    el.textContent = shown === total ? `${total} trucks` : `${shown} of ${total}`;
  }

  /** Apply a filter query (from the search field or the __GARAGE test handle). */
  setQuery(q: string): void {
    const next = String(q ?? '');
    if (next === this.query) return;
    this.query = next;
    if (this.searchEl && this.searchEl.value !== next) this.searchEl.value = next;
    this.renderList();
    // keep the selection reachable: if the filter hid it, preview the first match instead
    const shown = this.visibleCatalog();
    if (shown.length && !shown.some((t) => t.id === this.pendingId)) {
      this.previewById(shown[0].id);
    }
  }

  private buildCard(t: GarageTruckDef): HTMLElement {
    const { h1, h2 } = accentHues(t.id);
    const stats = statsFor(t);
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'gCard';
    card.dataset.id = t.id;
    card.dataset.family = t.family || '';
    card.style.setProperty('--c1', cssHsl(h1, 85, 58));
    card.style.setProperty('--c2', cssHsl(h2, 92, 54));
    card.setAttribute('aria-pressed', 'false');
    card.innerHTML =
      `<span class="gTag">LOCKED IN</span>` +
      `<span class="gThumb"><img alt="" decoding="async"></span>` +
      `<span class="gCardTop">` +
        // "#N" = the truck's popularity rank. One truck per body family now, so the list order
        // IS the ranking; the chip labels it (and a probe can read it off the DOM).
        (t.rank ? `<span class="gRank">#${t.rank}</span>` : '') +
        `<span class="gName">${esc(t.name)}</span>` +
        `<span class="gDriver">${esc(t.driver || '—')}${t.year ? `<span class="gYear">${t.year}</span>` : ''}</span>` +
      `</span>` +
      `<span class="gStats">` +
        stats.map((st) =>
          `<span class="gStat"><span class="gStatL">${esc(st.label)}</span>` +
          `<span class="gStatBar"><i data-w="${(st.v * 100).toFixed(0)}"></i></span></span>`).join('') +
      `</span>`;
    card.addEventListener('click', () => { this.previewById(t.id); });
    return card;
  }

  private renderList(): void {
    const list = this.listEl;
    if (!list) return;
    // Clear the cards but keep the search row: re-inserting it would blur the field mid-typing.
    const keep = this.searchRow;
    for (const child of Array.from(list.children)) {
      if (child !== keep) child.remove();
    }
    if (keep && keep.parentElement !== list) list.insertBefore(keep, list.firstChild);
    this.cards.clear();
    if (this.thumbIO) { try { this.thumbIO.disconnect(); } catch { /* ignore */ } this.thumbIO = null; }

    const shown = this.visibleCatalog();
    this.updateCount(shown.length);

    if (!shown.length) {
      const empty = document.createElement('div');
      empty.className = 'gEmpty';
      empty.textContent = `no truck matches “${this.query}”`;
      list.appendChild(empty);
      return;
    }

    // Section per body family, in catalog order.  The catalog is now one truck per family (no
    // year/colour variants: 25 distinct trucks = 25 families), so a header would only repeat the
    // card's own name over a single card - it is dropped for that case and the list reads as a
    // straight ranking.  A family that ever carries more than one truck still gets its header.
    const groups: Array<{ key: string; label: string; rows: GarageTruckDef[] }> = [];
    const at = new Map<string, number>();
    for (const t of shown) {
      const family = t.family || 'other';
      const label = t.familyName || t.family || 'Trucks';
      // A SECTION PER TRUCK, NOT PER BODY.  A second truck can ride a body family that already
      // has its namesake in the roster (the career's plain shells: 1951 Ford ← Grave Digger the
      // Legend, 1948 Willys ← Son-uva Digger, KnuckleHead, Lucas Oil Stabilizer), so keying the
      // section by family alone filed the truck the player is DRIVING under the OTHER truck's
      // header, one card apart and on the same body — the picker read as Grave Digger and the
      // current truck sharing one Grave Digger slot (and the rank chips ran #8 → #26 → #9, out
      // of order).  Keying by family AND truck name keeps a section for a family that really
      // does carry variants of one truck, and leaves two different trucks as two cards in
      // catalog (rank) order with no header borrowed from either one.
      const key = `${family}|${label}`;
      let i = at.get(key);
      if (i === undefined) {
        i = groups.length;
        at.set(key, i);
        groups.push({ key: family, label, rows: [] });
      }
      groups[i].rows.push(t);
    }

    const frag = document.createDocumentFragment();
    for (const g of groups) {
      // ONE CARD = NO HEADER. The header only earns its space when it groups real variants of one
      // truck; a single card already says its own name, and for a row that is a different truck
      // than its family's namesake (the plain career shells) a header just labelled one truck
      // with the other truck's name.
      const solo = g.rows.length === 1;
      if (!solo) {
        const head = document.createElement('div');
        head.className = 'gGroup';
        head.dataset.family = g.key;
        head.innerHTML = `<span class="gGroupName">${esc(g.label)}</span>` +
          `<span class="gGroupCount">${g.rows.length}</span>`;
        frag.appendChild(head);
      }
      for (const t of g.rows) {
        const card = this.buildCard(t);
        frag.appendChild(card);
        this.cards.set(t.id, card);
      }
    }
    list.appendChild(frag);

    // let the bars grow in once the cards are in the layout
    requestAnimationFrame(() => {
      for (const [, card] of this.cards) {
        card.querySelectorAll<HTMLElement>('.gStatBar > i').forEach((bar) => {
          const w = bar.dataset.w;
          if (w) bar.style.width = `${w}%`;
        });
      }
      this.syncUi();
    });
    this.observeThumbs();
  }

  private syncUi(): void {
    for (const [id, card] of this.cards) {
      const on = id === this.pendingId;
      card.classList.toggle('on', on);
      card.classList.toggle('locked', id === this.lockedId);
      card.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    this.updateCount(this.cards.size);
    const pick = this.defOf(this.pendingId);
    const locked = this.defOf(this.lockedId);
    setText('garageTruckName', pick ? pick.name : '—');
    setText('garageTruckDriver', pick ? pick.driver || '—' : '—');
    setText('garageLockedName', locked ? locked.name : '—');
    setText('garagePickName', pick ? pick.name : '—');
    this.syncRepairButton();
  }

  /** Highlight a truck (and swap the preview when the garage is showing it). */
  previewById(id: string, load = true): boolean {
    if (!this.defOf(id)) return false;
    if (this.pendingId !== id) {
      this.pendingId = id;
      this.syncUi();
      const card = this.cards.get(id);
      if (card && typeof card.scrollIntoView === 'function') {
        try { card.scrollIntoView({ block: 'nearest' }); } catch { /* older browsers */ }
      }
    }
    if (load && this.isOpen && this.renderer) void this.loadAndShow(id);
    return true;
  }

  private step(dir: number): void {
    const list = this.visibleCatalog();          // arrows walk what the filter left on screen
    if (!list.length) return;
    const i = list.findIndex((t) => t.id === this.pendingId);
    const n = list.length;
    const next = list[((i < 0 ? 0 : i) + dir + n) % n];
    if (next) this.previewById(next.id);
  }

  private back(): void {
    this.pendingId = this.lockedId || this.pendingId;
    this.syncUi();
    this.close('cancel');
  }

  /** Lock in: persist the previewed truck and return to the menu. */
  private commit(): void {
    const id = this.pendingId || this.lockedId;
    if (!id) { this.close('commit'); return; }
    this.lockedId = id;
    writeStoredId(id);
    const mod = trucksModule;
    if (mod && typeof mod.setSelectedTruckId === 'function') {
      try { mod.setSelectedTruckId(id); } catch (e) { console.warn('[garage] setSelectedTruckId failed', e); }
    }
    this.syncUi();
    this.close('commit');
  }

  private async openTune(): Promise<void> {
    let ok = false;
    try { ok = await openTuningPanelIfAvailable(); } catch (e) { console.warn('[garage] tuning panel failed', e); }
    if (!ok) this.flash('tuning panel not available');
  }

  private setSpinner(on: boolean): void {
    this.spinEl?.classList.toggle('on', on);
  }

  private flash(msg: string): void {
    const el = this.toastEl;
    if (!el) return;
    el.textContent = msg;
    el.classList.add('on');
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toastTimer = 0;
      el.classList.remove('on');
    }, 1900);
  }

  // ---------------------------------------------------------------- open / close

  /**
   * The garage and the track picker (`src/trackPicker.ts`) are sibling full-screen overlays.
   * While the garage is open, `<body>` carries `.mj-garage-open`, which index.html uses to hide
   * the picker's floating button (#mj-track-btn, fixed bottom-right) and its overlay
   * (#mj-track-overlay) outright — otherwise the button sat right on top of TUNE / LOCK IN and
   * its overlay (z 48) covered the whole garage (z 45). The garage's own z-index is now higher
   * as well, and if the picker is opened while the garage is up (console, hotkey, a future
   * menu entry) the garage closes itself, so the two can never stack.
   */
  private setOverlayOpen(open: boolean): void {
    if (typeof document === 'undefined') return;
    document.body.classList.toggle('mj-garage-open', open);
    if (!open) return;
    const tracks = (window as any).__TRACKS;
    try {
      if (tracks && typeof tracks.close === 'function') tracks.close();
    } catch { /* the picker is optional */ }
    this.watchTrackPicker();
  }

  /** Close the garage the moment the track picker's overlay becomes visible. */
  private watchTrackPicker(): void {
    if (this.trackObserver || typeof MutationObserver === 'undefined') return;
    const ov = document.getElementById('mj-track-overlay');
    if (!ov) return;                     // not built yet — the CSS class still hides its button
    this.trackObserver = new MutationObserver(() => {
      if (this.isOpen && !ov.classList.contains('mj-tr-hidden')) this.close('cancel');
    });
    this.trackObserver.observe(ov, { attributes: true, attributeFilter: ['class'] });
  }

  async open(opts: OpenGarageOpts = {}): Promise<void> {
    this.mount();
    this.onCloseCb = typeof opts.onClose === 'function' ? opts.onClose : null;
    const overlay = this.overlay;
    if (!overlay) { console.warn('[garage] #garage overlay is missing from the document'); return; }
    // The turn line is set BEFORE the early return below: a second open on an already-open garage
    // (a probe, a re-entered picker) still has to show whose pick it is.
    this.setTurn(opts.turn ?? null);
    if (this.isOpen) { this.syncUi(); return; }

    this.isOpen = true;
    overlay.classList.remove('hidden');
    this.setOverlayOpen(true);

    await this.ensureCatalog();

    // HOT SEAT: open the picker ON a named truck (the driver's own last pick). The id has to be in
    // THIS build's catalog — a stale entry from an older roster is ignored, so it falls back to
    // the selection the menu would have shown instead of leaving the picker on a missing truck.
    const want = String(opts.initialId ?? '').trim().toLowerCase();
    if (want && want !== this.pendingId && this.defOf(want)) this.previewById(want, false);

    if (this.buildScene()) {
      this.hookSize();
      this.resize();
      this.start();
      this.observeThumbs();          // the list was built before there was a renderer to draw it
    } else {
      this.setSpinner(false);
      this.flash('3D preview unavailable');
    }

    // Await the first truck (bounded) so `await openGarage()` really has a model on
    // the turntable; a slow or missing body must not hang the caller.
    if (this.renderer) {
      await Promise.race([this.loadAndShow(this.pendingId), delay(MAX_MODEL_WAIT_MS)]);
    }
  }

  /**
   * How this close was asked for: a LOCK IN / START commits the truck, a BACK cancels. Set by
   * `commit()` and `back()`, and handed to the caller's `onClose(id, reason)`.
   */
  private closeReason: GarageCloseReason = 'commit';

  close(reason: GarageCloseReason = this.closeReason): void {
    this.closeReason = reason;
    this.stop();
    this.thumbQueue.length = 0;
    if (this.toastTimer) { clearTimeout(this.toastTimer); this.toastTimer = 0; }
    this.toastEl?.classList.remove('on');
    this.spinEl?.classList.remove('on');
    this.overlay?.classList.add('hidden');
    this.setOverlayOpen(false);
    // The seat line belongs to THAT open: a later plain GARAGE pick must never inherit it.
    this.setTurn(null);
    if (!this.isOpen) return;
    this.isOpen = false;
    const cb = this.onCloseCb;
    this.onCloseCb = null;
    if (cb) {
      try { cb(this.lockedId || this.pendingId, reason); } catch (e) { console.warn('[garage] onClose threw', e); }
    }
  }

  lockById(id: string): boolean {
    if (!this.previewById(id, false)) return false;
    this.commit();
    return true;
  }

  /** Which material slot of the mounted truck carries which map — what the probes read back. */
  private modelInfo(): Record<string, unknown> | null {
    if (!this.model) return null;
    const materials: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    this.model.traverse((o: any) => {
      if (!o.isMesh || !o.material) return;
      const list = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of list) {
        if (!m) continue;
        const name = String(m.name ?? '');
        if (seen.has(name)) continue;
        seen.add(name);
        materials.push({
          name,
          map: m.map ? String(m.map.name || '(unnamed)') : null,
          mapSize: m.map && m.map.image ? [m.map.image.width, m.map.image.height] : null,
        });
      }
    });
    return { id: this.modelId, source: this.modelSource, family: this.lastFamily, materials };
  }

  debugState(): Record<string, unknown> {
    const info = this.renderer ? this.renderer.info : null;
    const fams: Array<{ family: string; label: string; count: number }> = [];
    for (const t of this.catalog) {
      const key = t.family || 'other';
      const hit = fams.find((f) => f.family === key);
      if (hit) hit.count++;
      else fams.push({ family: key, label: t.familyName || key, count: 1 });
    }
    return {
      open: this.isOpen,
      /** HOT SEAT: the seat line shown in the header ('' = the plain menu GARAGE picker). The
       *  probes assert on this to prove the picker opened FOR a driver. */
      turn: this.turnLabel,
      selected: this.pendingId,
      locked: this.lockedId,
      truckOnTurntable: this.modelId,
      modelSource: this.modelSource,
      hasModel: !!this.model,
      catalogSource: this.catalogSource,
      trucks: this.catalog.map((t) => t.id),
      roster: this.catalog.length,
      families: fams,
      query: this.query,
      visible: this.visibleCatalog().map((t) => t.id),
      thumbs: {
        cached: this.thumbCache.size, rendered: this.thumbRendered,
        failed: this.thumbFailed, queued: this.thumbQueue.length,
      },
      memory: info ? {
        textures: info.memory.textures, geometries: info.memory.geometries,
        programs: info.programs ? info.programs.length : 0,
      } : null,
      model: this.modelInfo(),
      assets: trucksModule && typeof trucksModule.truckAssetStats === 'function'
        ? trucksModule.truckAssetStats() : null,
      webgl: !!this.renderer,
      rendering: this.running,
      frames: this.frames,
    };
  }

  // ---------------------------------------------------------------- thumbnails

  /** Watch the cards that are on screen and queue a thumbnail for each. */
  private observeThumbs(): void {
    if (!this.renderer || typeof IntersectionObserver === 'undefined') return;
    try {
      this.thumbIO = new IntersectionObserver((entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          const el = e.target as HTMLElement;
          const id = el.dataset.id || '';
          try { this.thumbIO?.unobserve(el); } catch { /* ignore */ }
          if (id) this.requestThumb(id);
        }
      }, { root: this.listEl ?? null, rootMargin: '140px 0px' });
      for (const [, card] of this.cards) this.thumbIO.observe(card);
    } catch (e) {
      console.info('[garage] thumbnails unavailable (no IntersectionObserver)', e);
    }
  }

  private requestThumb(id: string): void {
    if (this.thumbCache.has(id)) { this.paintThumb(id); return; }
    if (this.thumbQueue.includes(id)) return;
    this.thumbQueue.push(id);
    void this.pumpThumbs();
  }

  /** One thumbnail at a time: each is a full render + GPU read-back, so never a burst. */
  private async pumpThumbs(): Promise<void> {
    if (this.thumbBusy) return;
    this.thumbBusy = true;
    try {
      while (this.thumbQueue.length && this.isOpen) {
        const id = this.thumbQueue.shift() as string;
        if (this.thumbCache.has(id)) { this.paintThumb(id); continue; }
        try {
          const url = await this.renderThumb(id);
          if (url) {
            this.thumbCache.set(id, url);
            this.thumbRendered++;
            this.paintThumb(id);
          } else {
            this.thumbFailed++;
          }
        } catch (e) {
          this.thumbFailed++;
          console.info('[garage] thumbnail failed', id, e);
        }
      }
    } finally {
      this.thumbBusy = false;
    }
  }

  private paintThumb(id: string): void {
    const url = this.thumbCache.get(id);
    const card = this.cards.get(id);
    if (!url || !card) return;
    const img = card.querySelector('img');
    if (!img) return;
    img.src = url;
    img.classList.add('on');
  }

  private thumbTarget(w: number, h: number): THREE.WebGLRenderTarget {
    if (this.thumbRT && this.thumbRT.width === w && this.thumbRT.height === h) return this.thumbRT;
    if (this.thumbRT) { try { this.thumbRT.dispose(); } catch { /* ignore */ } }
    const rt = new THREE.WebGLRenderTarget(w, h, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: true,
      stencilBuffer: false,
    });
    rt.texture.colorSpace = THREE.SRGBColorSpace;
    this.thumbRT = rt;
    return rt;
  }

  /** Fixed 3/4 camera that frames any 5.18 m body standing on the deck. */
  private thumbCamera(): THREE.PerspectiveCamera {
    if (!this.thumbCam) {
      const cam = new THREE.PerspectiveCamera(30, THUMB_W / THUMB_H, 0.1, 60);
      cam.position.set(4.9, 3.35, 6.6);
      cam.lookAt(0, 1.45, 0);
      cam.updateMatrixWorld(true);
      this.thumbCam = cam;
    }
    return this.thumbCam;
  }

  /**
   * Render one truck to a data URL using the garage's own renderer and scene.
   *
   * Nothing is added to the page: the live turntable model is hidden, the thumbnail's instance
   * is stood on the deck for the length of one render into an offscreen target, then removed and
   * disposed.  The body comes from src/trucks.ts's per-family prototype, so a list of 60 trucks
   * costs at most 7 meshes and one livery JPEG per card.
   */
  private async renderThumb(id: string): Promise<string | null> {
    const def = this.defOf(id);
    const r = this.renderer;
    const scene = this.scene;
    const tt = this.turntable;
    if (!def || !r || !scene || !tt) return null;

    let instance: ModelInstance | null = null;
    let liveHidden = false;
    const saveYaw = tt.rotation.y;
    try {
      const res = await acquireModel(def);
      instance = res.instance;
      // the live truck must not sit in the shot, and must survive the render untouched
      const live = this.model;
      if (live) { live.visible = false; liveHidden = true; }
      if (res.source !== 'placeholder') {
        try { await attachPreviewWheels(instance.root); } catch { /* body only is fine */ }
      }
      instance.root.position.y = DECK_Y;
      tt.add(instance.root);
      tt.rotation.y = THUMB_YAW;

      const rt = this.thumbTarget(THUMB_W, THUMB_H);
      const cam = this.thumbCamera();
      const prevTarget = r.getRenderTarget();
      r.setRenderTarget(rt);
      r.render(scene, cam);
      const buf = new Uint8Array(THUMB_W * THUMB_H * 4);
      r.readRenderTargetPixels(rt, 0, 0, THUMB_W, THUMB_H, buf);
      r.setRenderTarget(prevTarget);
      return compositeThumb(buf, THUMB_W, THUMB_H);
    } finally {
      try { instance?.root.removeFromParent(); } catch { /* ignore */ }
      try { instance?.dispose(); } catch { /* ignore */ }
      tt.rotation.y = saveYaw;
      if (liveHidden && this.model) this.model.visible = true;
    }
  }

  // ---------------------------------------------------------------- three scene

  private buildScene(): boolean {
    if (this.renderer) return true;
    const canvas = this.canvas;
    if (!canvas) return false;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: true,
        alpha: true,
        powerPreference: 'high-performance',
      });
    } catch (e) {
      console.warn('[garage] could not create a preview renderer', e);
      return false;
    }

    try {
      renderer.setClearColor(0x000000, 0);
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.12;
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.shadowMap.enabled = true;
      // PCFShadowMap, not PCFSoftShadowMap: three r187 removed the soft variant and logs a
      // console warning when it is assigned ("PCFSoftShadowMap has been deprecated"). The studio
      // key light's own `shadow.radius = 3` still widens the PCF kernel, and main.ts has used
      // PCFShadowMap since the perf pass, so the preview matches the game.
      renderer.shadowMap.type = THREE.PCFShadowMap;
    } catch (e) { console.warn('[garage] renderer setup issue', e); }

    const scene = new THREE.Scene();

    // Studio IBL with no HDRI download: RoomEnvironment baked into a PMREM cubemap.
    try {
      const pmrem = new THREE.PMREMGenerator(renderer);
      const room = new RoomEnvironment();
      const rt = pmrem.fromScene(room, 0.04);
      this.envRT = rt;
      scene.environment = rt.texture;
      scene.environmentIntensity = 0.85;
      try { room.dispose(); } catch { /* r187 disposes its own materials */ }
      pmrem.dispose();
    } catch (e) { console.warn('[garage] studio environment unavailable', e); }

    const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 200);
    camera.position.set(0, 2.1, 9);

    // ---- 3-point rig -------------------------------------------------------
    const key = new THREE.DirectionalLight(0xfff1dc, 2.7);
    key.position.set(4.4, 6.6, 5.2);
    key.castShadow = true;
    key.shadow.mapSize.set(1024, 1024);
    const sc = key.shadow.camera;
    sc.left = -5.5; sc.right = 5.5; sc.top = 6.5; sc.bottom = -4.5; sc.near = 0.5; sc.far = 26;
    sc.updateProjectionMatrix();
    key.shadow.bias = -0.0006;
    key.shadow.normalBias = 0.028;
    key.shadow.radius = 3;
    key.target.position.set(0, 1.0, 0);
    scene.add(key);
    scene.add(key.target);

    const fill = new THREE.DirectionalLight(0xa8c6ff, 0.9);
    fill.position.set(-5.6, 2.8, 4.4);
    scene.add(fill);

    const rim = new THREE.DirectionalLight(0xffb066, 1.6);
    rim.position.set(-2.6, 3.6, -6.4);
    scene.add(rim);

    const hemi = new THREE.HemisphereLight(0x9fc0ff, 0x0a0c12, 0.42);
    scene.add(hemi);

    const spot = new THREE.SpotLight(0xfff4e4, 60, 30, 0.52, 0.72, 2);
    spot.position.set(0.6, 9.2, 1.6);
    spot.target.position.set(0, 1.0, 0);
    scene.add(spot);
    scene.add(spot.target);

    // ---- studio floor + turntable -----------------------------------------
    const floorMat = new THREE.MeshStandardMaterial({
      map: makeFloorTexture(),
      transparent: true,
      depthWrite: false,
      roughness: 0.9,
      metalness: 0.0,
    });
    const floor = new THREE.Mesh(new THREE.CircleGeometry(11, 64), floorMat);
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -0.002;
    floor.renderOrder = -1;
    scene.add(floor);

    const turntable = new THREE.Group();
    turntable.name = 'turntable';
    scene.add(turntable);

    // deck (spins) — the top cap is textured, the rim stays dark metal
    const deckTex = makePlatformTexture();
    const deckSide = new THREE.MeshStandardMaterial({ color: 0x0d1016, roughness: 0.42, metalness: 0.75 });
    const deckTop = new THREE.MeshStandardMaterial({ map: deckTex, color: 0xffffff, roughness: 0.46, metalness: 0.6 });
    const deckBottom = new THREE.MeshStandardMaterial({ color: 0x080a0e, roughness: 0.9, metalness: 0.2 });
    const deck = new THREE.Mesh(
      new THREE.CylinderGeometry(PLATFORM_RADIUS, PLATFORM_RADIUS, DECK_Y, 64, 1),
      [deckSide, deckTop, deckBottom],
    );
    deck.position.y = DECK_Y / 2;
    deck.receiveShadow = true;
    deck.castShadow = false;
    turntable.add(deck);

    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(PLATFORM_RADIUS - 0.02, 0.028, 8, 120),
      new THREE.MeshStandardMaterial({ color: 0x120d05, emissive: 0xffab3d, emissiveIntensity: 1.5, roughness: 0.3, metalness: 0.5 }),
    );
    ring.rotation.x = Math.PI / 2;
    ring.position.y = DECK_Y - 0.01;
    turntable.add(ring);

    // soft contact blob under the truck (static, so the spin reads against it)
    const blob = new THREE.Mesh(
      new THREE.PlaneGeometry(7.6, 7.6),
      new THREE.MeshBasicMaterial({
        map: makeShadowBlobTexture(),
        transparent: true,
        depthWrite: false,
        opacity: 0.85,
      }),
    );
    blob.rotation.x = -Math.PI / 2;
    blob.position.y = DECK_Y + 0.004;
    blob.renderOrder = 1;
    scene.add(blob);

    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.turntable = turntable;
    return true;
  }

  private hookSize(): void {
    if (this.sizeHooked) return;
    this.sizeHooked = true;
    const host = this.canvas?.parentElement ?? this.canvas;
    if (host && typeof ResizeObserver !== 'undefined') {
      this.resizeObs = new ResizeObserver(() => { if (this.isOpen) this.resize(); });
      try { this.resizeObs.observe(host); } catch { /* ignore */ }
    }
    window.addEventListener('resize', () => { if (this.isOpen) this.resize(); }, { passive: true });
    window.addEventListener('orientationchange', () => { if (this.isOpen) this.resize(); }, { passive: true });
  }

  private resize(): void {
    const r = this.renderer;
    const cam = this.camera;
    const canvas = this.canvas;
    if (!r || !cam || !canvas) return;
    const host = canvas.parentElement ?? canvas;
    const w = Math.max(1, Math.round(host.clientWidth || canvas.clientWidth || 640));
    const h = Math.max(1, Math.round(host.clientHeight || canvas.clientHeight || 420));
    r.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    r.setSize(w, h, false); // CSS keeps the canvas filling the stage
    cam.aspect = w / h;
    cam.updateProjectionMatrix();
    if (this.model) this.frameModel(this.model);
    if (this.isOpen && !this.running) this.start();
  }

  /** Pull the camera back just far enough that the truck fits at any aspect ratio. */
  private frameModel(root: THREE.Object3D): void {
    const cam = this.camera;
    if (!cam) return;
    root.updateMatrixWorld(true);
    let box: THREE.Box3;
    try { box = new THREE.Box3().setFromObject(root); } catch { return; }
    if (!Number.isFinite(box.max.y) || box.isEmpty()) return;

    const topY = Math.max(box.max.y, 1.4);
    const halfH = Math.max(-box.min.x, box.max.x, -box.min.z, box.max.z, 1.0);
    const centerY = topY * 0.5;
    const pad = 1.18;

    const vFov = THREE.MathUtils.degToRad(cam.fov);
    const aspect = Math.max(cam.aspect || 1, 0.25);
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * aspect);
    const distV = (topY * 0.5 * pad) / Math.tan(vFov / 2);
    const distH = (halfH * pad) / Math.tan(hFov / 2);
    const dist = Math.max(distV, distH, 5.4);

    const elev = 0.17;
    cam.position.set(0, centerY + Math.sin(elev) * dist, Math.cos(elev) * dist);
    cam.lookAt(0, centerY, 0);
    cam.near = Math.max(0.1, dist * 0.05);
    cam.far = Math.max(60, dist * 14);
    cam.updateProjectionMatrix();
  }

  // ---------------------------------------------------------------- model swap

  private async loadAndShow(id: string): Promise<void> {
    const def = this.defOf(id);
    if (!def || !this.turntable) return;
    if (this.model && this.modelId === id) { this.setSpinner(false); return; }

    const token = ++this.loadToken;
    this.setSpinner(true);

    let instance: ModelInstance | null = null;
    let source: ModelSource = 'placeholder';
    try {
      const res = await acquireModel(def);
      instance = res.instance;
      source = res.source;
    } catch (e) {
      console.warn('[garage] truck model failed — the placeholder stands in', e);
    }
    if (token !== this.loadToken) { instance?.dispose(); return; } // a newer pick won
    if (!instance) {
      instance = makeModelInstance(makePlaceholder(def), def, true);
      source = 'placeholder';
    }
    // The placeholder already has its own blocky wheels; a real body gets the converted ones.
    if (source !== 'placeholder' && instance) {
      try {
        await attachPreviewWheels(instance.root);
      } catch (e) { console.warn('[garage] wheels failed — showing the body on its own', e); }
      if (token !== this.loadToken) { instance.dispose(); return; }
    }
    this.swapModel(instance, def, source);
    this.setSpinner(false);
  }

  private swapModel(instance: ModelInstance, def: GarageTruckDef, source: ModelSource): void {
    const tt = this.turntable;
    if (!tt) { instance.dispose(); return; }
    if (this.model) {
      tt.remove(this.model);
      try { this.modelDispose?.(); } catch (e) { console.warn('[garage] model dispose failed', e); }
      this.model = null;
      this.modelDispose = null;
      this.modelId = '';
    }
    instance.root.position.y = DECK_Y; // holder floor sits on the deck
    this.model = instance.root;
    this.modelDispose = instance.dispose;
    this.modelId = def.id;
    this.modelSource = source;
    this.lastFamily = def.family || '';
    tt.add(instance.root);
    tt.rotation.y = HERO_YAW; // every truck enters on the same hero angle
    this.frameModel(instance.root);
  }

  // ---------------------------------------------------------------- render loop

  private start(): void {
    if (this.running || !this.renderer) return;
    this.running = true;
    this.lastT = performance.now();
    const loop = (t: number): void => {
      if (!this.running) return;
      this.raf = requestAnimationFrame(loop);
      const now = typeof t === 'number' && t > 0 ? t : performance.now();
      let dt = (now - this.lastT) / 1000;
      this.lastT = now;
      if (!(dt > 0)) dt = 0.016;
      dt = Math.min(dt, 0.05);
      this.advance(dt);
      this.draw();
    };
    this.raf = requestAnimationFrame(loop);
  }

  private stop(): void {
    this.running = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  private advance(dt: number): void {
    if (this.turntable) this.turntable.rotation.y += TURNTABLE_RAD_PER_SEC * dt;
  }

  private draw(): void {
    if (!this.renderer || !this.scene || !this.camera) return;
    this.renderer.render(this.scene, this.camera);
    this.frames++;
  }
}

function setText(id: string, text: string): void {
  const el = byId(id);
  if (el) el.textContent = text;
}

// ---------------------------------------------------------------------------
// Public API + self-wiring
// ---------------------------------------------------------------------------

const garage = new Garage();
let booted = false;

export async function openGarage(opts: OpenGarageOpts = {}): Promise<void> {
  boot();
  await garage.open(opts);
}

export function closeGarage(): void {
  boot();
  garage.close();
}

function boot(): void {
  if (booted || typeof document === 'undefined') return;
  booted = true;
  injectGarageCss();
  garage.mount();
  (window as any).__GARAGE = {
    open: openGarage,
    close: closeGarage,
    state: () => garage.debugState(),
    select: (id: string) => garage.previewById(id),
    lock: (id: string) => garage.lockById(id),
    /** Filter the list from a probe: `__GARAGE.filter('anderson 2026')`. */
    filter: (q: string) => { garage.setQuery(q); return garage.debugState(); },
    /** Which material slot of the truck on the turntable carries which map. */
    model: () => garage.debugState().model,
    /** Shared-body / livery cache state, straight from src/trucks.ts. */
    stats: () => (trucksModule && typeof trucksModule.truckAssetStats === 'function'
      ? trucksModule.truckAssetStats() : null),
  };
}

// index.html loads this module directly, so wire the menu button here.
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => boot(), { once: true });
  } else {
    boot();
  }
}
