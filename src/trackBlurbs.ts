/**
 * src/trackBlurbs.ts — the one-line "where is this place" copy on a track card.
 *
 * A card that only says "Atlanta 2009 Freestyle" is a file name; a card that says "the Georgia Dome
 * era, indoor dirt, 139 x 92 m" is a venue. This module is pure data + a lookup, so it costs
 * nothing at boot: it is imported by src/trackPicker.ts and read only when a card is built.
 *
 * HOUSE RULES FOR THE COPY (the player knows Monster Jam cold):
 *   - a claim about the real venue (city, opening year, tenants, roof) has to be verifiable;
 *   - a claim about Monster Jam history (which World Finals, which year, who won) has to be
 *     verified against Monster Jam's own record — never guessed;
 *   - where a level is a community/BeamNG-built floor rather than a real event floor, say so, and
 *     quote THIS level's own footprint (from `index.json` bounds) instead of inventing a size;
 *   - two or three short sentences. The card clamps them; the full text is the `title` tooltip.
 *
 * Verified facts used below (sources in the agent's report): Sam Boyd Stadium hosted the Monster
 * Jam World Finals for 19 years, 2000-2018; World Finals XXIII = May 18 2024, SoFi Stadium;
 * XXIV = July 4-5 2025 and XXV = July 2-4 2026, both at Rice-Eccles Stadium, Salt Lake City
 * (Utah's first World Finals in 2025; Tristan England won the BKT Freestyle title in 2026);
 * Monster Jam ran at State Farm Stadium in April 2024 and April 2026; Atlanta's 2025 rounds were
 * April 12-13 at Atlanta Motor Speedway; Detroit's return to Ford Field was Feb 26-27 2022 after a
 * two-year break; Freestyle Mania launched in 2018 as an all-freestyle event; Houston's Fall 2026
 * round was Oct 17 2026 at Reliant Stadium.
 */

export interface TrackBlurb {
  /** A short place line, e.g. 'Allegiant Stadium, Las Vegas'. */
  title?: string;
  /** 2-3 short sentences. */
  blurb: string;
}

/** Keyed by track id (`assets/tracks/index.json`). */
export const TRACK_BLURBS: Record<string, TrackBlurb> = {
  // ---- Las Vegas, Allegiant Stadium (2026 import)
  allegiant2026: {
    title: 'Allegiant Stadium · Las Vegas',
    blurb: 'The Raiders\' domed NFL home, opened 2020, a short hop off the Strip. Las Vegas is '
      + 'Monster Jam\'s spiritual home: the World Finals ran here 19 straight years at Sam Boyd '
      + 'Stadium (2000-2018). This is a 2026 community floor: 80 x 130 m of sculpted dirt indoors.',
  },
  'allegiant-2026-racing': {
    title: 'Allegiant Stadium · Las Vegas (racing)',
    blurb: 'The same Las Vegas roof, cut into a two-lane course. Short chutes between the turns '
      + 'under a dome that keeps every engine note in the building.',
  },

  // ---- World Finals 25 (Rice-Eccles Stadium, Salt Lake City)
  'world-finals-25-freestyle': {
    title: 'World Finals XXV · Rice-Eccles Stadium, Salt Lake City',
    blurb: 'The 25th Monster Jam World Finals: July 2-4, 2026 at Rice-Eccles Stadium, the '
      + 'University of Utah\'s home. Salt Lake City took the event for the first time in 2025 (XXIV) '
      + 'and kept it. Tristan England won the BKT Freestyle World Championship here in 2026.',
  },
  'world-finals-25-racing': {
    title: 'World Finals XXV · racing course',
    blurb: 'The World Finals racing bracket runs on the same Salt Lake City dirt, laid out as a '
      + 'two-lane course. Racing is decided on the clock at World Finals weekend: July 2-4, 2026.',
  },

  // ---- Glendale, State Farm Stadium
  'glendale-wf-custom-skills': {
    title: 'State Farm Stadium · Glendale, Arizona',
    blurb: 'The Cardinals\' retractable-roof stadium, opened 2006, host of two Super Bowls and the '
      + '2017 Final Four. Monster Jam\'s Arizona rounds run here (April 2024 and April 2026 on the '
      + 'calendar). This is a custom skills layout: precision ramps, a clock and no room for error.',
  },
  'glendale-wf-freestyle': {
    title: 'State Farm Stadium · Glendale, Arizona',
    blurb: 'Arizona under the retractable roof: 219 x 88 m of floor, wide enough for a full '
      + 'freestyle with every big hit spread out.',
  },
  'glendale-wf-racing': {
    title: 'State Farm Stadium · Glendale, Arizona (racing)',
    blurb: 'The Glendale floor set out as a race course. Two lanes, wide turns, and the roof is '
      + 'shut so the place holds the noise.',
  },

  // ---- Atlanta 2009 (Georgia Dome era)
  'atlanta-2009-freestyle': {
    title: 'Atlanta · the Georgia Dome era',
    blurb: 'Atlanta\'s Monster Jam of that era ran indoors: the Georgia Dome opened in 1992 and '
      + 'housed the Falcons until Mercedes-Benz Stadium opened in 2017, then came down the same '
      + 'year. Indoor dirt in a dome is a tight 139 x 92 m floor with the walls right there.',
  },
  'atlanta-2009-racing': {
    title: 'Atlanta · Georgia Dome racing',
    blurb: 'The same dome-era floor laid out to race. Indoor racing is won on the launch out of '
      + 'the turns, not on top speed.',
  },

  // ---- Atlanta 2025 (Atlanta Motor Speedway)
  'atlanta-25-freestyle': {
    title: 'Atlanta Motor Speedway · Hampton, Georgia',
    blurb: 'Monster Jam\'s April 12-13, 2025 weekend at Atlanta Motor Speedway, the 1960 quad-oval '
      + 'in Hampton, Georgia. Speedway infields make long, narrow floors - this one is 466 x 55 m, '
      + 'a drag strip of a track with one huge straight to launch off.',
  },
  'atlanta-2025-racing': {
    title: 'Atlanta Motor Speedway · racing',
    blurb: 'The speedway floor set out as a long sprint course. 466 x 55 m means the racing is a '
      + 'drag race with corners bolted on either end.',
  },

  // ---- Las Vegas, Freestyle Mania
  'las-vegas-fs-mania': {
    title: 'Las Vegas · Freestyle Mania',
    blurb: 'Monster Jam\'s all-freestyle format, introduced in 2018: no racing, just one long run '
      + 'and a judge\'s scorecard. Las Vegas is where the World Finals lived for 19 years at Sam '
      + 'Boyd Stadium (2000-2018), so the freestyle-only show belongs here.',
  },

  // ---- Detroit, Ford Field
  'mj-detroit-2022-freestyle': {
    title: 'Ford Field · Detroit',
    blurb: 'The Lions\' downtown dome, opened 2002. Monster Jam returned to Ford Field on '
      + 'February 26-27, 2022 after a two-year break. 148 x 86 m indoors: short run-ups, hard '
      + 'landings and a wall of crush cars.',
  },
  'mj-detroit-2022-racing': {
    title: 'Ford Field · Detroit (racing)',
    blurb: 'The Ford Field floor built as a race course. Indoors, the lane that lands first owns '
      + 'the bracket.',
  },

  // ---- Houston (Fall 2026)
  'houston-26-fall-freestyle': {
    title: 'Reliant Stadium · Houston',
    blurb: 'Reliant Stadium (NRG Stadium), the Texans\' retractable-roof home, opened 2002. '
      + 'Monster Jam\'s Houston rounds are stadium-sized, and the Fall 2026 one ran on October 17.',
  },
  'houston-26-fall-racing': {
    title: 'Reliant Stadium · Houston (racing)',
    blurb: 'The Houston floor as a two-lane course, with the roof open or shut depending on the '
      + 'Houston sky.',
  },

  // ---- Sunrise, FL (arena)
  'sunrise-2026-freestyle': {
    title: 'Sunrise, Florida · arena',
    blurb: 'A South Florida arena stop. Arena floors are small and tight: the whole run is three '
      + 'or four big hits and a save you had to make yourself.',
  },

  // ---- Indianapolis, 2008 (arena)
  'indy-2008-freestyle': {
    title: 'Indianapolis · 2008 arena round',
    blurb: 'An indoor arena round from the 2008 season: short run-ups, a low roof and dirt packed '
      + 'into a floor built for one big move at a time.',
  },
};

/** A last-resort line for a level nobody has written copy for yet (a fresh import). */
export function fallbackBlurb(id: string, name?: string, size?: string): TrackBlurb {
  const label = name && name.trim() ? name.trim() : id;
  const dims = size ? ` ${size}` : '';
  return {
    title: label,
    blurb: `An imported level.${dims ? `${dims} of dirt.` : ''} No notes on file for it yet - the `
      + 'preview above is its own terrain.',
  };
}

/**
 * Look a level up. `name` and `size` (e.g. '80 x 130 m') come from the index row, so a level that
 * was imported after this file was written still reads as a venue instead of a blank card.
 */
export function blurbFor(id: string, name?: string, size?: string): TrackBlurb {
  const hit = TRACK_BLURBS[id];
  if (hit && hit.blurb) return hit;
  return fallbackBlurb(id, name, size);
}
