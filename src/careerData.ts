/**
 * careerData.ts — the TABLES behind CAREER mode. The engine is `src/career.ts`.
 *
 * Pure data + pure helpers, no DOM, no side effects, no imports (so it compiles standalone and
 * can be walked headlessly).
 *
 * WHAT LIVES HERE
 *   - DRIVER_ROSTER  36 real Monster Jam drivers, two tours (arena 19 / stadium 17), each with the
 *                    truck they run, the team that owns it, a 0..1 skill rating and a plausible
 *                    2025 finishing order. Trucks are mapped onto the game's own 25-truck garage
 *                    catalogue (`public/assets/models/trucks/trucks.json`); where the real truck
 *                    has NO row in that catalogue the row carries `standIn` naming what it runs
 *                    instead and why.
 *   - POINTS         the real Monster Jam points scale per tier (see the table comment).
 *   - TIERS          field size, events per season, the World Finals qualification rule.
 *   - VENUES         arena / stadium / World Finals venues, each bound to the track ids in
 *                    `public/assets/tracks/index.json`. All three tiers now name the ids of levels
 *                    that exist on disk: the arena pool is Sunrise 2026 + the four Winter Mayhem
 *                    Tour 2026 city arenas (freestyle / racing / — Sunrise only — skills levels).
 *   - START_BODIES   the blank bodies a new career picks from (the player types his own TEAM NAME
 *                    — he has no truck name and no team).
 *   - TITLE_DEFS     the cosmetic titles the engine can award.
 *   - SCORE_MODEL    the AI score simulation parameters (0..30, the game's 3-judge scale).
 */

/**
 * The three kinds of competition in one day of an event — always run in this order:
 * 2-Wheel Skills, then Racing, then Freestyle. (Defined here so careerData has no imports at
 * all; `src/career.ts` re-exports it.)
 */
export type CompetitionKind = 'skills' | 'racing' | 'freestyle';

/** The three tiers a season or a single event can run at. */
export type CareerTier = 'arena' | 'stadium' | 'worldfinals';
/** A series season is one of the two tours; the World Finals is a one-off event on top of it. */
export type SeriesTier = 'arena' | 'stadium';

/**
 * The 25 truck ids in the garage catalogue, in `rank` order
 * (`public/assets/models/trucks/trucks.json`). Frame families in brackets.
 */
export const TRUCK_IDS = [
  'gravedigger',        // 1  1950 Chevy panel van
  'sonuvadigger',       // 2  1948 Willys panel van
  'megalodon',          // 3  shark
  'eltoroloco',         // 4  bull
  'zombie',             // 5  zombie
  'scoobydoo',          // 6  scooby
  'monstermutt',        // 7  mutt
  'gravediggerlegend',  // 8  1951 Ford panel van
  'jurassicattack',     // 9  triceratops
  'kraken',             // 10 kraken / Escalade
  'thunderoarus',       // 11 robot dinosaur
  'dragon',             // 12 dragon
  'soldierfortune',     // 13 military truck
  'bakugandragonoid',   // 14 dragonoid
  'mohawkwarrior',      // 15 mohawk / Escalade
  'earthshaker',        // 16 dump truck
  'knucklehead',        // 17 skull
  'piratescurse',       // 18 pirate ship
  'tasmaniandevil',     // 19 TAZ
  'velociraptor',       // 20 velociraptor
  'alieninvasion',      // 21 UFO
  'spiderman',          // 22 spider
  'peterbilt',          // 23 long-nose semi
  'digatron',           // 24 backhoe
  'schoolbus',          // 25 school bus
  // THE BLANK GREY SHELLS (rows 26..29 of the catalog).  Not roster trucks: four un-painted
  // bodies the career starts the player in (START_BODIES below).  They are catalogue ids all the
  // same — same shared GLB as a roster family, generated flat grey livery — so a save that
  // carries one passes `isTruckId()` like any other truck.
  'blankpanel',         // 26 1951 Ford panel van, plain grey
  'blankwillys',        // 27 1948 Willys panel van, plain grey
  'blankpeterbilt',     // 28 2022 Peterbilt long-nose, plain grey
  'blankskull',         // 29 2015 Custom Skull, plain grey
] as const;

export type TruckId = (typeof TRUCK_IDS)[number];

export interface CareerDriver {
  /** Stable id — the key used in the save, in standings and in the calendar's field. */
  id: string;
  /** The real driver's name. */
  driver: string;
  /** The real-world truck he runs — what the player reads on the scoreboard. */
  truckName: string;
  /** The garage catalogue id the career loads and paints for that truck. */
  truckId: TruckId;
  /** The team / owner that fields the truck (what a team offer comes from). */
  team: string;
  /** Which tour the driver runs: the arena group are the journeymen, the stadium group the names. */
  tour: SeriesTier;
  /** 0..1 skill — drives the simulated scores (see SCORE_MODEL) and the race bracket pace. */
  rating: number;
  /** Plausible 2025 finishing order inside his own tour (1 = the man to beat). */
  rank: number;
  /** Set when the real truck has no row in the 25-truck catalogue and this row runs a stand-in. */
  standIn?: string;
}

/**
 * The roster. Arena tours are real no-name/rookie crews running the famous trucks; the stadium
 * tour is the headline cast. Ratings are deliberately spread: arena 0.33-0.62, stadium 0.72-0.94,
 * so an arena field is beatable with a decent run and a stadium field is not.
 *
 * STAND-INS (real truck → catalogue id it runs here, because the 25-truck garage has no such body):
 *   Sparkle Smash (unicorn, `2023CustomUnicorn` exists in the Beam pack but is NOT in the
 *     catalogue) → `tasmaniandevil`, the nearest character body.
 *   Terminal Velocity (jet/grey) → `dragon`, a sleek body with a flame livery.
 *   Just Get-Er-Done II (blue/black pickup) → `soldierfortune`, a plain armoured truck body.
 *   Krazy Train → `kraken`, the creature body.
 *   Plane Krazy → `alieninvasion`, the flying-saucer body (it is a plane-themed truck).
 *   Rammunition → `knucklehead`, the black/chrome skull body.
 *   Raminator → `peterbilt`, the long-nose truck body.
 *   Stone Crusher (black/silver) → `gravediggerlegend`, the plain 1951 panel-van body.
 *   Monster Mutt Dalmatian → `monstermutt` (the catalogue ships ONE Mutt, the 2016 dog body, not
 *     the Dalmatian paint; the livery is a colour, not a different truck).
 */
export const DRIVER_ROSTER: CareerDriver[] = [
  // ------------------------------------------------------------------ arena tour (19) ----
  { id: 'matt-cody',        driver: 'Matt Cody',        truckName: 'Grave Digger',             truckId: 'gravedigger',       team: 'FELD Motorsports',       tour: 'arena', rating: 0.62, rank: 1 },
  { id: 'weston-anderson',  driver: 'Weston Anderson',  truckName: 'Grave Digger',             truckId: 'gravedigger',       team: 'FELD Motorsports',       tour: 'arena', rating: 0.58, rank: 2 },
  { id: 'krysten-anderson', driver: 'Krysten Anderson', truckName: 'Grave Digger',             truckId: 'gravedigger',       team: 'FELD Motorsports',       tour: 'arena', rating: 0.57, rank: 3 },
  { id: 'mj-solorio',       driver: 'MJ Solorio',       truckName: 'El Toro Loco',             truckId: 'eltoroloco',        team: 'FELD Motorsports',       tour: 'arena', rating: 0.55, rank: 4 },
  { id: 'blake-granger',    driver: 'Blake Granger',    truckName: 'Monster Mutt Dalmatian',    truckId: 'monstermutt',       team: 'FELD Motorsports',       tour: 'arena', rating: 0.53, rank: 5 },
  { id: 'dalton-widner',    driver: 'Dalton Widner',    truckName: 'Jurassic Attack',          truckId: 'jurassicattack',    team: 'Jurassic Attack Racing', tour: 'arena', rating: 0.51, rank: 6 },
  { id: 'jon-zimmer-jr',    driver: 'Jon Zimmer Jr.',   truckName: 'Terminal Velocity',        truckId: 'dragon',            team: 'Terminal Velocity Racing', tour: 'arena', rating: 0.50, rank: 7, standIn: 'Terminal Velocity → dragon (no jet body in the catalogue)' },
  { id: 'tony-ochs',        driver: 'Tony Ochs',        truckName: 'ThunderROARus',            truckId: 'thunderoarus',      team: 'FELD Motorsports',       tour: 'arena', rating: 0.49, rank: 8 },
  { id: 'mark-hall',        driver: 'Mark Hall',        truckName: 'Raminator',                truckId: 'peterbilt',         team: 'Hall Brothers Racing',   tour: 'arena', rating: 0.47, rank: 9, standIn: 'Raminator → peterbilt (no Ram body in the catalogue)' },
  { id: 'angelina-nock',    driver: 'Angelina Nock',    truckName: 'Megalodon',                truckId: 'megalodon',         team: 'FELD Motorsports',       tour: 'arena', rating: 0.46, rank: 10 },
  { id: 'brandan-tulachka', driver: 'Brandan Tulachka', truckName: 'Just Get-Er-Done II',      truckId: 'soldierfortune',    team: 'Tulachka Motorsports',   tour: 'arena', rating: 0.45, rank: 11, standIn: 'Just Get-Er-Done II → soldierfortune (no pickup body in the catalogue)' },
  { id: 'jamie-sullivan',   driver: 'Jamie Sullivan',   truckName: 'Sparkle Smash',            truckId: 'tasmaniandevil',    team: 'FELD Motorsports',       tour: 'arena', rating: 0.44, rank: 12, standIn: 'Sparkle Smash → tasmaniandevil (the unicorn body is not in the catalogue)' },
  { id: 'tim-hall-jr',      driver: 'Tim Hall Jr.',     truckName: 'EarthShaker',              truckId: 'earthshaker',       team: 'EarthShaker Racing',     tour: 'arena', rating: 0.43, rank: 13 },
  { id: 'fernando-martinez', driver: 'Fernando Martinez', truckName: 'El Toro Loco',           truckId: 'eltoroloco',        team: 'FELD Motorsports',       tour: 'arena', rating: 0.41, rank: 14 },
  { id: 'kurt-kraehmer',    driver: 'Kurt Kraehmer',    truckName: 'Rammunition',              truckId: 'knucklehead',       team: 'Hall Brothers Racing',   tour: 'arena', rating: 0.40, rank: 15, standIn: 'Rammunition → knucklehead (no Ram body in the catalogue)' },
  { id: 'alex-bardin',      driver: 'Alex Bardin',      truckName: 'Stone Crusher',            truckId: 'gravediggerlegend', team: 'Bardin Motorsports',     tour: 'arena', rating: 0.39, rank: 16, standIn: 'Stone Crusher → gravediggerlegend (plain 1951 panel-van body)' },
  { id: 'chelsea-vancleave', driver: 'Chelsea VanCleave', truckName: 'El Toro Loco',           truckId: 'eltoroloco',        team: 'FELD Motorsports',       tour: 'arena', rating: 0.38, rank: 17 },
  { id: 'triton-robbins',   driver: 'Triton Robbins',   truckName: 'Krazy Train',              truckId: 'kraken',            team: 'Robbins Motorsports',    tour: 'arena', rating: 0.36, rank: 18, standIn: 'Krazy Train → kraken (no train body in the catalogue)' },
  { id: 'montana-robbins',  driver: 'Montana Robbins',  truckName: 'Plane Krazy',              truckId: 'alieninvasion',     team: 'Robbins Motorsports',    tour: 'arena', rating: 0.33, rank: 19, standIn: 'Plane Krazy → alieninvasion (no plane body in the catalogue)' },

  // ------------------------------------------------------------------ stadium tour (17) ----
  { id: 'tyler-menninga',   driver: 'Tyler Menninga',   truckName: 'Grave Digger',             truckId: 'gravedigger',       team: 'FELD Motorsports',       tour: 'stadium', rating: 0.94, rank: 1 },
  { id: 'tristan-england',  driver: 'Tristan England',  truckName: 'JCB Digatron',             truckId: 'digatron',          team: 'FELD Motorsports',       tour: 'stadium', rating: 0.92, rank: 2 },
  { id: 'camden-murphy',    driver: 'Camden Murphy',    truckName: 'Classroom Crusher',        truckId: 'schoolbus',         team: 'FELD Motorsports',       tour: 'stadium', rating: 0.90, rank: 3 },
  { id: 'armando-castro',   driver: 'Armando Castro',   truckName: 'El Toro Loco',             truckId: 'eltoroloco',        team: 'FELD Motorsports',       tour: 'stadium', rating: 0.88, rank: 4 },
  { id: 'preston-collins',  driver: 'Preston Collins',  truckName: 'ThunderROARus',            truckId: 'thunderoarus',      team: 'FELD Motorsports',       tour: 'stadium', rating: 0.87, rank: 5 },
  { id: 'bari-musawwir',    driver: 'Bari Musawwir',    truckName: 'Zombie',                   truckId: 'zombie',            team: 'FELD Motorsports',       tour: 'stadium', rating: 0.86, rank: 6 },
  { id: 'kayla-blood',      driver: 'Kayla Blood',      truckName: 'Sparkle Smash',            truckId: 'tasmaniandevil',    team: 'FELD Motorsports',       tour: 'stadium', rating: 0.85, rank: 7, standIn: 'Sparkle Smash → tasmaniandevil (the unicorn body is not in the catalogue)' },
  { id: 'carson-williams',  driver: 'Carson Williams',  truckName: 'Monster Mutt Dalmatian',    truckId: 'monstermutt',       team: 'FELD Motorsports',       tour: 'stadium', rating: 0.84, rank: 8 },
  { id: 'ray-noriega',      driver: 'Ray Noriega',      truckName: 'JCB Digatron',             truckId: 'digatron',          team: 'FELD Motorsports',       tour: 'stadium', rating: 0.83, rank: 9 },
  { id: 'devin-winfield',   driver: 'Devin Winfield',   truckName: 'El Toro Loco',             truckId: 'eltoroloco',        team: 'FELD Motorsports',       tour: 'stadium', rating: 0.82, rank: 10 },
  { id: 'drew-slaugh',      driver: 'Drew Slaugh',      truckName: 'Grave Digger',             truckId: 'gravedigger',       team: 'FELD Motorsports',       tour: 'stadium', rating: 0.80, rank: 11 },
  { id: 'dean-pate',        driver: 'Dean Pate',        truckName: 'Megalodon',                truckId: 'megalodon',         team: 'FELD Motorsports',       tour: 'stadium', rating: 0.79, rank: 12 },
  { id: 'gregg-duffy',      driver: 'Gregg Duffy',      truckName: 'Classroom Crusher',        truckId: 'schoolbus',         team: 'FELD Motorsports',       tour: 'stadium', rating: 0.78, rank: 13 },
  { id: 'caleb-delacy',     driver: 'Caleb Delacy',     truckName: 'El Toro Loco',             truckId: 'eltoroloco',        team: 'FELD Motorsports',       tour: 'stadium', rating: 0.76, rank: 14 },
  { id: 'braydin-anderson', driver: 'Braydin Anderson', truckName: 'ThunderROARus',            truckId: 'thunderoarus',      team: 'FELD Motorsports',       tour: 'stadium', rating: 0.75, rank: 15 },
  { id: 'jerad-larue',      driver: 'Jerad LaRue',      truckName: 'Monster Mutt Dalmatian',    truckId: 'monstermutt',       team: 'FELD Motorsports',       tour: 'stadium', rating: 0.74, rank: 16 },
  { id: 'billy-wilson',     driver: 'Billy Wilson',     truckName: 'Sparkle Smash',            truckId: 'tasmaniandevil',    team: 'FELD Motorsports',       tour: 'stadium', rating: 0.72, rank: 17 },
];

/** Roster indexed by id. */
export const DRIVERS: Record<string, CareerDriver> = Object.fromEntries(
  DRIVER_ROSTER.map((d) => [d.id, d]),
);

/** The driver id the PLAYER owns in the standings and in an event field (never a roster id). */
export const PLAYER_ID = 'player';

export function driversOfTour(tour: SeriesTier): CareerDriver[] {
  return DRIVER_ROSTER.filter((d) => d.tour === tour).sort((a, b) => a.rank - b.rank);
}

// --------------------------------------------------------------------- points tables ---

/**
 * THE REAL MONSTER JAM POINTS SCALE, per tier, indexed by finishing position (index 0 = 1st).
 *
 * ARENA (8-truck field)
 *   Skills   8,7,6,5,4,3,2,1        the arena scale is 8 for a win down to 1 for last
 *   Freestyle 8,7,6,5,4,3,2,1
 *   Racing   8,6,4,4,2,2,2,2        the bracket pays: winner 8, runner-up 6, the two semifinal
 *                                    losers 4 each, the four first-round losers 2 each
 * STADIUM (12-truck field)
 *   Skills   12,11,10,9,8,7,6,5,4,3,2,1
 *   Freestyle 12,11,10,9,8,7,6,5,4,3,2,1
 *   Racing   12,11,10,9,8,7,6,5,4,3,2,1
 *            the stadium racing ladder IS the linear one: winner 12, runner-up 11, semifinal
 *            losers 10 and 9, quarterfinal losers 8/7/6/5, first-round losers 4/3/2/1
 * WORLD FINALS (16-truck field)
 *   all three 16..1 (winner 16, runner-up 15, semifinal losers 14/13, and so on down to 1)
 *
 * NO SCORE = NO POINTS = LAST. A truck that does not post a score (DNS, DNF, broke, didn't take
 * the green) is placed behind every scored truck and takes the last position's points (1 in an
 * arena, so the table always pays the full ladder).
 */
export interface PointsTable {
  /** Trucks in the field (the ladder length). */
  field: number;
  skills: number[];
  freestyle: number[];
  racing: number[];
}

export const POINTS: Record<CareerTier, PointsTable> = {
  arena: {
    field: 8,
    skills: [8, 7, 6, 5, 4, 3, 2, 1],
    freestyle: [8, 7, 6, 5, 4, 3, 2, 1],
    racing: [8, 6, 4, 4, 2, 2, 2, 2],
  },
  stadium: {
    field: 12,
    skills: [12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1],
    freestyle: [12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1],
    racing: [12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1],
  },
  worldfinals: {
    field: 16,
    skills: [16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1],
    freestyle: [16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1],
    racing: [16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1],
  },
};

/** Points for a finishing position (1-based) in one competition of one tier. */
export function pointsFor(tier: CareerTier, kind: CompetitionKind, position: number): number {
  const table = POINTS[tier][kind];
  if (!table || table.length === 0) return 0;
  const i = Math.max(0, Math.min(table.length - 1, Math.round(position) - 1));
  return table[i];
}

/** The most points one truck can score in one event (3 skills + 3 racing + 3 freestyle wins). */
export function maxEventPoints(tier: CareerTier): number {
  const t = POINTS[tier];
  return 3 * (t.skills[0] + t.racing[0] + t.freestyle[0]);
}

// ------------------------------------------------------------------------- tiers ----

export interface TierConfig {
  key: CareerTier;
  label: string;
  /** Trucks in every event field. */
  field: number;
  /** Series events in a season (the World Finals is one extra event, not a season). */
  events: number;
  /** Days per event and competitions per day. */
  days: number;
  compsPerDay: number;
  /** How many drivers the tour group is drawn from (the season's whole cast). */
  poolSize: number;
  /** Top N of the season standings are invited to the World Finals. */
  qualifyTopN: number;
  /**
   * The other way in: score at least this many points over the season. Set as a FRACTION of the
   * perfect season (maxEventPoints × events) so it scales with the points table.
   */
  qualifyFraction: number;
  /** A team releases you after this many consecutive events finishing outside the top N. */
  releaseAfterOutside: number;
  releaseOutsideTop: number;
}

export const TIERS: Record<CareerTier, TierConfig> = {
  arena: {
    key: 'arena',
    label: 'Arena Series',
    field: 8,
    events: 8,
    days: 3,
    compsPerDay: 3,
    poolSize: 10,
    qualifyTopN: 4,
    qualifyFraction: 0.55,
    releaseAfterOutside: 3,
    releaseOutsideTop: 5,
  },
  stadium: {
    key: 'stadium',
    label: 'Stadium Series',
    field: 12,
    events: 8,
    days: 3,
    compsPerDay: 3,
    poolSize: 15,
    qualifyTopN: 6,
    qualifyFraction: 0.55,
    releaseAfterOutside: 3,
    releaseOutsideTop: 5,
  },
  worldfinals: {
    key: 'worldfinals',
    label: 'World Finals',
    field: 16,
    events: 1,
    days: 3,
    compsPerDay: 3,
    poolSize: 16,
    qualifyTopN: 0,
    qualifyFraction: 0,
    releaseAfterOutside: 3,
    releaseOutsideTop: 5,
  },
};

/** Days in every event, and the three competitions of a day in the real running order. */
export const EVENT_DAYS = 3;
export const DAY_COMPS: CompetitionKind[] = ['skills', 'racing', 'freestyle'];
/** Nine competitions per event (3 days × 3). */
export const COMPS_PER_EVENT = EVENT_DAYS * DAY_COMPS.length;

/** Points a season must reach to qualify on the points threshold alone. */
export function qualifyThreshold(tier: SeriesTier): number {
  const cfg = TIERS[tier];
  return Math.round(maxEventPoints(tier) * cfg.events * cfg.qualifyFraction);
}

// ----------------------------------------------------------------------- venues ----

export interface CareerVenue {
  /** Stable slug. The calendar stores this, so renames never break a save. */
  id: string;
  /** What the player reads: 'Allegiant Stadium — Las Vegas, NV'. */
  name: string;
  city: string;
  tier: CareerTier;
  /** Freestyle level id in `public/assets/tracks/index.json` (the freestyle layout). */
  fsTrackId: string | null;
  /** Racing level id — the track that carries an authored `racing.json` course. */
  raceTrackId: string | null;
  /** Skills level id; falls back to the freestyle track when the venue has no dedicated one. */
  skillsTrackId?: string | null;
  /** True when the ids above exist in the tracks index TODAY (verified against the file). */
  onDisk: boolean;
  /**
   * Substrings matched against the live index (`id` / `name`, case-insensitive) to BIND a venue
   * whose track ids are not known yet: `setTrackIndex()` falls back to these tokens for an arena
   * venue with `onDisk: false`. No venue in the table needs them today — every arena venue names
   * its ids outright — so they are the hook a future uploaded arena would use.
   */
  match?: string[];
  note?: string;
}

/**
 * ARENA VENUES — the small arenas (a few jumps, 8-truck field), bound to the levels the user
 * uploaded: the Sunrise 2026 arena (racing / freestyle / TWS layouts) and the four Winter Mayhem
 * Tour 2026 city arenas (Fargo, Nashville, Albuquerque, Tacoma), each with a freestyle level and
 * a separate racing level that carries its own `racing.json`. Every id below is in
 * `public/assets/tracks/index.json`, so the arena calendar runs on real levels and never reaches
 * the ARENA_FALLBACK_TRACK bridge.
 */
export const ARENA_VENUES: CareerVenue[] = [
  {
    id: 'sunrise-2026',
    name: 'Sunrise 2026 — Amerant Bank Arena, Sunrise, FL',
    city: 'Sunrise, FL',
    tier: 'arena',
    fsTrackId: 'sunrise-2026-freestyle',
    raceTrackId: 'sunrise-2026-racing',
    skillsTrackId: 'sunrise-2026-skills',
    onDisk: true,
    note: 'the only arena venue with its own Two-Wheel Skills level',
  },
  {
    id: 'wmt-fargo-2026',
    name: 'WMT Fargo 2026 — Fargodome, Fargo, ND',
    city: 'Fargo, ND',
    tier: 'arena',
    fsTrackId: 'wmt-fargo-2026-freestyle',
    raceTrackId: 'wmt-fargo-2026-racing',
    onDisk: true,
  },
  {
    id: 'wmt-nashville-2026',
    name: 'WMT Nashville 2026 — Nashville, TN',
    city: 'Nashville, TN',
    tier: 'arena',
    fsTrackId: 'wmt-nashville-2026-freestyle',
    raceTrackId: 'wmt-nashville-2026-racing',
    onDisk: true,
  },
  {
    id: 'wmt-albuquerque-2026',
    name: 'WMT Albuquerque 2026 — Tingley Coliseum, Albuquerque, NM',
    city: 'Albuquerque, NM',
    tier: 'arena',
    fsTrackId: 'wmt-albuquerque-2026-freestyle',
    raceTrackId: 'wmt-albuquerque-2026-racing',
    onDisk: true,
  },
  {
    id: 'wmt-tacoma-2026',
    name: 'WMT Tacoma 2026 — Tacoma Dome, Tacoma, WA',
    city: 'Tacoma, WA',
    tier: 'arena',
    fsTrackId: 'wmt-tacoma-2026-freestyle',
    raceTrackId: 'wmt-tacoma-2026-racing',
    onDisk: true,
  },
  // THE TWO 2026-12 IMPORTED FREESTYLE-ONLY ARENAS, appended to the pool the calendar is drawn
  // from. Neither ships a racing layout of its own (the importer found no racing course in the
  // zip), so `raceTrackId` is null: `setTrackIndex()` leaves racing to fall back to the level the
  // event is already running on, exactly like any venue whose racing id is missing. Both are
  // arena-sized dirt — Royal Farms 55.8 x 33 m, Hampton 87 x 40.5 m — so they belong to the
  // 8-truck arena tour, not the stadiums.
  {
    id: 'royal-farms-arena-2015',
    name: 'Royal Farms Arena 2015 — Baltimore, MD',
    city: 'Baltimore, MD',
    tier: 'arena',
    fsTrackId: 'royal-farms-arena-2015',
    raceTrackId: null,
    skillsTrackId: null,
    onDisk: true,
    note: 'the 2015 arena (55.8 x 33 m of dirt); the level ships NO racing build, so its racing '
        + 'competition is resolved by careerCompLevel() to a race-capable level (measured: '
        + '__CAREER_HOOKS.compTrack("racing") -> allegiant-2026-racing), never a derived sprint',
  },
  {
    id: 'hampton-2010',
    name: 'Hampton 2010 — Atlanta Motor Speedway infield, Hampton, GA',
    city: 'Hampton, GA',
    tier: 'arena',
    fsTrackId: 'hampton-2010',
    raceTrackId: null,
    skillsTrackId: null,
    onDisk: true,
    note: 'the 2010 infield layout (87 x 40.5 m of dirt); the level ships NO racing build, so its '
        + 'racing competition is resolved by careerCompLevel() to a race-capable level '
        + '(measured: allegiant-2026-racing), never a derived sprint',
  },
];

/**
 * STADIUM VENUES — the big stadiums, 12-truck field, bound to the tracks already on disk
 * (`public/assets/tracks/index.json`). A venue's racing id is the track that actually carries an
 * authored race course; `allegiant-2026-racing`, `world-finals-25-racing`, `atlanta-2009-racing`
 * and `mj-detroit-2022-racing` are separate levels, while `las-vegas-fs-mania` and
 * `atlanta-25-freestyle` hold their course inside the same level (`racing: true` in the index).
 */
export const STADIUM_VENUES: CareerVenue[] = [
  { id: 'allegiant-stadium',  name: 'Allegiant Stadium — Las Vegas, NV',        city: 'Las Vegas, NV', tier: 'stadium', fsTrackId: 'allegiant2026',           raceTrackId: 'allegiant-2026-racing',    onDisk: true },
  { id: 'las-vegas-mania',    name: 'Las Vegas Freestyle Mania — Las Vegas, NV', city: 'Las Vegas, NV', tier: 'stadium', fsTrackId: 'las-vegas-fs-mania',     raceTrackId: 'las-vegas-fs-mania',       onDisk: true },
  { id: 'atlanta-georgia-dome', name: 'Atlanta — Georgia Dome',                  city: 'Atlanta, GA',   tier: 'stadium', fsTrackId: 'atlanta-2009-freestyle',  raceTrackId: 'atlanta-2009-racing',      onDisk: true },
  { id: 'atlanta-speedway',   name: 'Atlanta Motor Speedway — Hampton, GA',     city: 'Hampton, GA',   tier: 'stadium', fsTrackId: 'atlanta-25-freestyle',    raceTrackId: 'atlanta-25-freestyle',     onDisk: true },
  { id: 'ford-field-detroit', name: 'Ford Field — Detroit, MI',                 city: 'Detroit, MI',   tier: 'stadium', fsTrackId: 'mj-detroit-2022-freestyle', raceTrackId: 'mj-detroit-2022-racing', onDisk: true },
  // THE 2026 IMPORT BATCH: two full stadium venues, each with its own freestyle AND racing level
  // (the racing levels carry the authored racing.json that tools/build_race_lanes.py writes).
  { id: 'us-bank-minneapolis-2026', name: 'US Bank Stadium — Minneapolis, MN',  city: 'Minneapolis, MN', tier: 'stadium', fsTrackId: 'us-bank-minneapolis-2026-freestyle', raceTrackId: 'us-bank-minneapolis-2026-racing', onDisk: true },
  { id: 'birmingham-2027',          name: 'Birmingham 2027 — Birmingham, AL',     city: 'Birmingham, AL',  tier: 'stadium', fsTrackId: 'birmingham-2027-freestyle',          raceTrackId: 'birmingham-2027-racing',          onDisk: true },
];

/**
 * WORLD FINALS VENUES — the one event the season is built towards, and the venue ALTERNATES by
 * Finals year (`worldFinalsVenue()`): the FIRST World Finals a career reaches runs on
 * `world-finals-25`, the second on `glendale-wf`, the third on `world-finals-25` again.
 *
 * Both are open on the tracks index today, with one deliberate gap: `world-finals-25` has no
 * 2-Wheel Skills level of its own, so its skills competition falls back to its FREESTYLE level
 * (`trackForKind()` — the same rule the four WMT city arenas use). `glendale-wf` carries all three
 * (freestyle, racing and `glendale-wf-custom-skills`), so its skills competition keeps its own
 * level. Never mix the two venues' levels inside one Finals: whichever venue the year picks, all
 * nine competitions of that Finals run on THAT venue's ids.
 */
export const WORLDFINALS_VENUES: CareerVenue[] = [
  {
    id: 'world-finals-25',
    name: 'World Finals 25 — Camping World Stadium, Orlando, FL',
    city: 'Orlando, FL',
    tier: 'worldfinals',
    fsTrackId: 'world-finals-25-freestyle',
    raceTrackId: 'world-finals-25-racing',
    skillsTrackId: null,
    onDisk: true,
    note: 'no skills level on disk: 2-Wheel Skills runs the world-finals-25-freestyle level',
  },
  {
    id: 'glendale-wf',
    name: 'Glendale WF — Glendale, AZ',
    city: 'Glendale, AZ',
    tier: 'worldfinals',
    fsTrackId: 'glendale-wf-freestyle',
    raceTrackId: 'glendale-wf-racing',
    skillsTrackId: 'glendale-wf-custom-skills',
    onDisk: true,
    note: 'all three levels: freestyle, racing and its own 2-Wheel Skills layout',
  },
  // THE THREE OLDER WORLD FINALS, imported 2026-12. Each is a full Finals venue with its own
  // freestyle AND racing level; none has a dedicated Two-Wheel Skills layout, so their skills
  // competition falls back to the freestyle level (the world-finals-25 / WMT-city rule).
  // `world-finals-18` is the one with a SECOND freestyle build on disk - the crush-heavy
  // `world-finals-18-freestyle-crush` - which is the level its skills competition runs, so both of
  // that level's layouts are part of the career.
  {
    id: 'world-finals-24',
    name: 'World Finals 24 — Orlando, FL',
    city: 'Orlando, FL',
    tier: 'worldfinals',
    fsTrackId: 'world-finals-24-freestyle',
    raceTrackId: 'world-finals-24-racing',
    skillsTrackId: null,
    onDisk: true,
    note: 'no skills level on disk: 2-Wheel Skills runs the world-finals-24-freestyle level',
  },
  {
    id: 'world-finals-20',
    name: 'World Finals 20 — Orlando, FL',
    city: 'Orlando, FL',
    tier: 'worldfinals',
    fsTrackId: 'world-finals-20-freestyle',
    raceTrackId: 'world-finals-20-racing',
    skillsTrackId: null,
    onDisk: true,
    note: 'no skills level on disk: 2-Wheel Skills runs the world-finals-20-freestyle level',
  },
  {
    id: 'world-finals-18',
    name: 'World Finals 18 — Orlando, FL',
    city: 'Orlando, FL',
    tier: 'worldfinals',
    fsTrackId: 'world-finals-18-freestyle',
    raceTrackId: 'world-finals-18-racing',
    skillsTrackId: 'world-finals-18-freestyle-crush',
    onDisk: true,
    note: 'the level ships two freestyle builds: the plain one for Freestyle, the crush-heavy one ' +
          'for the judged 2-Wheel Skills competition',
  },
];

/**
 * WORLDFINALS_ORDER — the run of Finals venues, in the order the Finals are PLAYED: appearance 1
 * goes to `world-finals-25`, appearance 2 to `glendale-wf` (UNCHANGED, so a career that has
 * already been to one or two Finals keeps the venue it earned), then the three older Finals that
 * were imported in 2026-12 - 24, then 20, then 18 - and round again from the top. Adding them at
 * the END is what keeps `worldFinalsVenue(n)` identical for the appearances a player has already
 * played; a save mid-Finals is pinned by the event's own copy of the three ids either way.
 */
export const WORLDFINALS_ORDER: readonly string[] = [
  'world-finals-25', 'glendale-wf', 'world-finals-24', 'world-finals-20', 'world-finals-18',
];

/**
 * The venue one World Finals APPEARANCE runs on. `appearance` is 1 for the first World Finals the
 * career ever reaches, 2 for the second, and so on — ODD appearances go to `world-finals-25`, EVEN
 * ones to `glendale-wf`. Pure function of the count, so all nine competitions of one Finals are at
 * the same place and a save/reload cannot move it.
 */
export function worldFinalsVenue(appearance: number): CareerVenue {
  const picked = WORLDFINALS_ORDER
    .map((id) => WORLDFINALS_VENUES.find((v) => v.id === id))
    .filter((v): v is CareerVenue => !!v);
  const list = picked.length ? picked : WORLDFINALS_VENUES;
  const n = Number.isFinite(appearance) ? Math.max(1, Math.trunc(appearance)) : 1;
  return list[(n - 1) % list.length];
}

export const VENUES: CareerVenue[] = [...ARENA_VENUES, ...STADIUM_VENUES, ...WORLDFINALS_VENUES];

export function venuesOfTier(tier: CareerTier): CareerVenue[] {
  if (tier === 'arena') return ARENA_VENUES;
  if (tier === 'stadium') return STADIUM_VENUES;
  return WORLDFINALS_VENUES;
}

/**
 * What the UI should load when an arena venue's own track is NOT in the tracks index: the smallest
 * stadium layout on disk. Since the 2026 arena levels landed (Sunrise + the four WMT city arenas)
 * every arena venue names its ids outright, so this bridge is unreachable for a live venue — it
 * stays for a save whose calendar was drawn before those levels existed (`onDisk: false` entry).
 */
export const ARENA_FALLBACK_TRACK = 'atlanta-2009-freestyle';

/** The track id to load for one competition of one venue (skills / racing / freestyle). */
export function trackForKind(venue: CareerVenue, kind: CompetitionKind): string | null {
  if (kind === 'racing') return venue.raceTrackId ?? venue.fsTrackId;
  if (kind === 'skills') return venue.skillsTrackId ?? venue.fsTrackId;
  return venue.fsTrackId;
}

// ------------------------------------------------------------------ start bodies ----

export interface StartBody {
  /** Garage catalogue id. */
  id: TruckId;
  name: string;
  /** What body it actually is — the player is told it is a plain, un-named shell. */
  body: string;
  note: string;
  /** True: no livery is claimed, the body is meant to be painted later. */
  plain: boolean;
}

/**
 * THE BLANK BODIES a new career picks from. The player has NO truck name and NO team — he types
 * his own TEAM NAME and these are unmarked shells. Every id here is the catalogue's OWN blank
 * shell (catalog rows 26..29, `blank*`): the roster family's shared GLB with a generated flat
 * mid-grey livery and no truck name, sponsor or number, so the truck the career says he drives
 * is a genuinely blank grey truck rather than a famous truck wearing its own paint.
 *
 * These used to point at the roster entries the shells were built from (`gravediggerlegend`,
 * `sonuvadigger`, `peterbilt`, `knucklehead`) and PLAIN_LIVERY_PENDING flagged the mismatch;
 * the blank rows exist now, so nothing is pending. Old saves that still carry one of the roster
 * ids keep loading: they are still catalogue trucks and still pass isTruckId().
 */
export const START_BODIES: StartBody[] = [
  { id: 'blankpanel',     name: 'Plain Panel Van (1951 Ford)',   body: '1951 Ford Panel Van',  note: 'plain grey panel van shell', plain: true },
  { id: 'blankwillys',    name: 'Plain Panel Van (1948 Willys)', body: '1948 Willys Panel Van', note: 'plain grey panel van shell', plain: true },
  { id: 'blankpeterbilt', name: 'Plain Long-Nose (Peterbilt)',   body: '2022 Custom Peterbilt', note: 'plain long-nose tractor shell', plain: true },
  { id: 'blankskull',     name: 'Plain Skull Shell',             body: '2015 Custom Skull',     note: 'plain skull shell', plain: true },
];

/**
 * Start bodies whose catalogue livery is still the truck's own paint. EMPTY: the blank shells are
 * real catalogue rows with a generated grey livery now, so every START_BODIES id already renders
 * blank. Kept (as an empty list) because the career UI and probes read it as a status flag.
 */
export const PLAIN_LIVERY_PENDING: TruckId[] = [];

// ------------------------------------------------------------------- score model ----

/**
 * HOW THE AI'S 0..30 SCORES ARE SIMULATED (the game's own scale: three judge cards out of 10;
 * `src/judging.ts` `Judgement.total` is /30, and the 2-Wheel Skills mode scores on the same card).
 *
 *   base + slope × rating, then gaussian noise (sigma falls slightly with rating: the good guys
 *   are more consistent), clamped to 1..30 and rounded to one decimal.
 *   skills:    rating 0.33 → 16.8 μ, 0.62 → 21.9 μ, 0.85 → 25.9 μ, 0.94 → 27.4 μ
 *   freestyle: rating 0.33 → 16.6 μ, 0.62 → 22.0 μ, 0.85 → 26.2 μ, 0.94 → 27.9 μ
 * so a headline driver lands in the 20s-30s, a journeyman in the 14s-24s, and an upset is a
 * journeyman banging a 28 while the champion breaks something.
 *
 * dnfChance: the odds the truck breaks before it scores (null score → last place, no points).
 * Freestyle is harder on a truck than skills, so it is a little higher.
 */
export interface ScoreModel {
  base: number;
  slope: number;
  sigma: number;
  sigmaSlope: number;
  minSigma: number;
  dnfChance: number;
  min: number;
  max: number;
}

export const SCORE_MODEL: Record<'skills' | 'freestyle', ScoreModel> = {
  skills: { base: 11.0, slope: 17.5, sigma: 2.40, sigmaSlope: -0.55, minSigma: 1.40, dnfChance: 0.030, min: 1, max: 30 },
  freestyle: { base: 10.5, slope: 18.5, sigma: 2.70, sigmaSlope: -0.55, minSigma: 1.50, dnfChance: 0.055, min: 1, max: 30 },
};

/**
 * RACING PACE: the pace number the bracket uses to order two trucks eliminated in the SAME round
 * (a stadium ladder pays 10 and 9 to the two semifinal losers, so they have to be ordered). It is
 * a relative time in seconds — lower is faster — and it is relative to the truck's own form, so
 * the two sides of a heat are comparable.
 */
export const RACE_PACE = { base: 31.0, slope: -9.5, sigma: 0.9, heatJitter: 0.35 };

// ------------------------------------------------------------------------ titles ----

export type TitleId =
  | 'arena-series-champion'
  | 'stadium-series-champion'
  | 'world-finals-champion'
  | 'world-finals-invite'
  | 'event-champion'
  | 'perfect-day'
  | 'perfect-event'
  | 'skills-ace'
  | 'racing-ace'
  | 'freestyle-king'
  | 'giant-killer'
  | 'ironman'
  | 'team-driver'
  | 'blank-to-best';

export interface TitleDef {
  id: TitleId;
  label: string;
  blurb: string;
  /** true = it can be earned more than once (the save keeps a count). */
  repeatable: boolean;
}

export const TITLE_DEFS: TitleDef[] = [
  { id: 'arena-series-champion',  label: 'Arena Series Champion',  blurb: 'Finished an Arena Series season #1 in points.', repeatable: false },
  { id: 'stadium-series-champion', label: 'Stadium Series Champion', blurb: 'Finished a Stadium Series season #1 in points.', repeatable: false },
  { id: 'world-finals-champion',  label: 'World Finals Champion',  blurb: 'Won the Monster Jam World Finals.', repeatable: false },
  { id: 'world-finals-invite',    label: 'World Finals Qualifier', blurb: 'Earned an invitation to the Monster Jam World Finals.', repeatable: true },
  { id: 'event-champion',         label: 'Event Champion',         blurb: 'Won an event overall (most points over the 3 days).', repeatable: true },
  { id: 'perfect-day',            label: 'Perfect Day',            blurb: 'Swept all three competitions on one day.', repeatable: true },
  { id: 'perfect-event',          label: 'Perfect Weekend',        blurb: 'Won all nine competitions of one event.', repeatable: true },
  { id: 'skills-ace',             label: 'Skills Ace',             blurb: 'Scored the most 2-Wheel Skills points of any driver in a season.', repeatable: true },
  { id: 'racing-ace',             label: 'Racing Ace',             blurb: 'Scored the most Racing points of any driver in a season.', repeatable: true },
  { id: 'freestyle-king',         label: 'Freestyle King',         blurb: 'Scored the most Freestyle points of any driver in a season.', repeatable: true },
  { id: 'giant-killer',           label: 'Giant Killer',           blurb: 'Beat a stadium headline driver (rated 0.85+) at an event.', repeatable: true },
  { id: 'ironman',                label: 'Ironman',                blurb: 'Ran all nine competitions of an event without missing one.', repeatable: true },
  { id: 'team-driver',            label: 'Signed With A Team',     blurb: 'Accepted a team offer and got out of the blank body.', repeatable: true },
  { id: 'blank-to-best',          label: 'Blank Body To World Finals', blurb: 'Made the World Finals in a blank-body independent truck.', repeatable: true },
];

export const TITLE_BY_ID: Record<TitleId, TitleDef> = Object.fromEntries(
  TITLE_DEFS.map((t) => [t.id, t]),
) as Record<TitleId, TitleDef>;

/** The `!TRUCK_IDS.includes(id)` guard for saves that carry a truck the catalogue dropped. */
export function isTruckId(id: string): boolean {
  return (TRUCK_IDS as readonly string[]).includes(id);
}

/** The catalogue truck a driver's name implies, for the UI's truck card. */
export function driverTruckLabel(d: CareerDriver): string {
  return d.standIn ? `${d.truckName} → ${d.truckId}` : `${d.truckName} (${d.truckId})`;
}
