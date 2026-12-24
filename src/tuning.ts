/**
 * tuning.ts — pure tuning model for the garage tuning menu (NO DOM, no three.js).
 *
 * The physics side of tuning lives in `src/truck.ts` (`TruckTuning`, `DEFAULT_TUNING`,
 * `tuningLimits()`, `sanitizeTuning()`). That file is owned by another agent and may not
 * be finished, so everything here is defensive:
 *
 *   - `TruckTuning` is re-declared locally with the exact field list of the truck contract.
 *     TypeScript is structural, so values from either module are interchangeable.
 *   - `src/truck.ts` is imported as a namespace and poked at through `any` inside try/catch,
 *     so a missing export (or a half-written module) degrades to FALLBACK_LIMITS /
 *     FALLBACK_TUNING instead of breaking the build or the panel.
 *
 * Consumers: `tuningUi.ts` (panel) and the wiring in `main.ts`
 * (`tuningStore.subscribe(t => truck.applyTuning(t))`, or just `attachTuning`).
 */
import * as TruckModule from './truck';

/** `src/truck.ts` seen through a permissive lens — see the header note. */
const TRUCK_MOD: any = TruckModule as any;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Mirror of the `TruckTuning` contract in `src/truck.ts` (all plain numbers). */
export interface TruckTuning {
  /** Spring rate AT RIDE, kN/m — the effective wheel rate of the gas spring at the ride point. */
  springRateFront: number;
  springRateRear: number;
  /** Damping RATIOS of critical on the sprung corner: base, compression tube, rebound tube. */
  damping: number;
  compressionDamping: number;
  reboundDamping: number;
  /** Sway bar torsional stiffness, kN·m/rad (stock 88.6 front / 70.9 rear). */
  antiRollFront: number;
  antiRollRear: number;
  rideHeight: number;
  travel: number;
  tirePressureFront: number;
  tirePressureRear: number;
  engineTorqueScale: number;
  finalDrive: number;
  /** CG height offset, m (negative = lower = harder to roll over). Stock -0.28 -> CG 1.271 m. */
  cgOffset: number;
  /** CG fore/aft, m (+ = forward). Splits the static weight: front share = 0.5 + cgZ / wheelbase. */
  cgZ: number;
  /**
   * TYRE GRIP ON THIS SURFACE — the tyre/dirt friction coefficient the tyres are scaled to, 1.00 =
   * the stock loose dry dirt (mu 1.05 longitudinal / 0.90 lateral on the ground).
   */
  surfaceGrip: number;
  massScale: number;
  /** Nitrogen charge at full extension, psi (published band 250–450; 336 = the real truck). */
  gasChargeFront: number;
  gasChargeRear: number;
  /** Per-corner ride-height trim, m — a charge offset on one corner. */
  rideTrimFL: number;
  rideTrimFR: number;
  rideTrimBL: number;
  rideTrimBR: number;
  /** Bypass tube clickers, 0–24 clicks (4 clicks x 6 turns); 10 = the nominal 1.00x setting. */
  bypassCompShort: number;
  bypassCompLong: number;
  bypassRebound: number;
  /** King's compression adjuster (0–20 positions) and rebound clicker (0–25 %). */
  compClicker: number;
  reboundClicker: number;
  /** Bypass zone marks, % of travel: the short and long compression tubes, and the end zones. */
  zone1EndPct: number;
  zone2EndPct: number;
  zoneTopPct: number;
  /** Zone damping multipliers relative to the ride zone (1.78 / 4.00 / 4.00). */
  zoneTransMult: number;
  zoneBumpMult: number;
  zoneTopMult: number;
  /** Hydraulic bump stop: engage point as % of travel, and its force at full bump, kN. */
  bumpEngageFrontPct: number;
  bumpEngageRearPct: number;
  bumpForceFrontKn: number;
  bumpForceRearKn: number;
}

export type TuningKey = keyof TruckTuning;
export type TuningGroupKey = 'chassis' | 'springs' | 'valving' | 'bumpstop' | 'tires' | 'drivetrain' | 'mass';

/** Slider contract for one parameter (mirrors `tuningLimits()` in `src/truck.ts`). */
export interface TuningLimit {
  min: number;
  max: number;
  step: number;
  unit: string;
  label: string;
  /** Which UI section the row belongs to. */
  group: TuningGroupKey;
  /** Tooltip / one-line explanation, shown as the row's `title`. */
  hint: string;
  /** Digits used by `formatValue()` (derived from step + min). */
  decimals: number;
}

export interface TuningPreset {
  id: string;
  name: string;
  blurb: string;
  tuning: Partial<TruckTuning>;
}

export interface TuningGroup {
  key: TuningGroupKey;
  title: string;
  keys: TuningKey[];
}

// ---------------------------------------------------------------------------
// Field order + grouping (single source of truth for the panel layout)
// ---------------------------------------------------------------------------

export const TUNING_KEYS: TuningKey[] = [
  'springRateFront', 'springRateRear', 'gasChargeFront', 'gasChargeRear',
  'rideTrimFL', 'rideTrimFR', 'rideTrimBL', 'rideTrimBR',
  'damping', 'compressionDamping', 'reboundDamping',
  'bypassCompShort', 'bypassCompLong', 'bypassRebound', 'compClicker', 'reboundClicker',
  'zone1EndPct', 'zone2EndPct', 'zoneTopPct', 'zoneTransMult', 'zoneBumpMult', 'zoneTopMult',
  'bumpEngageFrontPct', 'bumpEngageRearPct', 'bumpForceFrontKn', 'bumpForceRearKn',
  'antiRollFront', 'antiRollRear',
  'rideHeight', 'travel', 'cgOffset', 'cgZ',
  'tirePressureFront', 'tirePressureRear', 'surfaceGrip',
  'engineTorqueScale', 'finalDrive',
  'massScale',
];

export const TUNING_GROUPS: TuningGroup[] = [
  {
    key: 'chassis',
    title: 'CHASSIS',
    keys: ['rideHeight', 'travel', 'cgOffset', 'cgZ', 'antiRollFront', 'antiRollRear'],
  },
  {
    key: 'springs',
    title: 'SPRINGS — NITROGEN CHARGE + GAS VOLUME',
    keys: ['springRateFront', 'springRateRear', 'gasChargeFront', 'gasChargeRear',
           'rideTrimFL', 'rideTrimFR', 'rideTrimBL', 'rideTrimBR'],
  },
  {
    key: 'valving',
    title: 'SHOCK VALVING — TUBES, CLICKERS, BYPASS ZONES',
    keys: ['compressionDamping', 'reboundDamping', 'damping',
           'bypassCompShort', 'bypassCompLong', 'bypassRebound', 'compClicker', 'reboundClicker',
           'zone1EndPct', 'zone2EndPct', 'zoneTopPct', 'zoneTransMult', 'zoneBumpMult', 'zoneTopMult'],
  },
  {
    key: 'bumpstop',
    title: 'HYDRAULIC BUMP STOPS',
    keys: ['bumpEngageFrontPct', 'bumpEngageRearPct', 'bumpForceFrontKn', 'bumpForceRearKn'],
  },
  { key: 'tires', title: 'TIRES', keys: ['tirePressureFront', 'tirePressureRear', 'surfaceGrip'] },
  { key: 'drivetrain', title: 'DRIVETRAIN', keys: ['engineTorqueScale', 'finalDrive'] },
  { key: 'mass', title: 'MASS', keys: ['massScale'] },
];

// ---------------------------------------------------------------------------
// Local fallbacks — used until (or unless) src/truck.ts provides its own
// ---------------------------------------------------------------------------

/**
 * Stock baseline — a mirror of `DEFAULT_TUNING` in `src/truck.ts`: the REAL MONSTER JAM TRUCK, and
 * since the mid-engine pass a REAR-BIASED one. Every value here is the researched one
 * (docs/SUSPENSION-RESEARCH.md §6) SCALED BY THE CORNER LOAD that the mid-engine weight split puts
 * on that axle: the truck is 47.7 % front / 52.3 % rear (a blown 540 at 68 % of the wheelbase), so
 * the front corner holds 12.74 kN instead of 13.35 and the rear 13.96 kN, and the research's own
 * rule ("scale every force and rate on that axle by the actual corner load — k_ride is linear in
 * it") gives 25.8 / 23.6 kN/m at ride and 320 / 351 psi of nitrogen. 0.35 / 0.55 of critical
 * damping, 88.6 / 70.9 kN·m/rad sway bars, 30 in of rear travel (25 in front), the 65 % / 85 %
 * bypass zones and the 84 % / 80 % hydraulic bump stops are unchanged. Only used while the truck
 * module's own numbers are unavailable, so the sliders still have a sane domain and a reference.
 */
export const FALLBACK_TUNING: TruckTuning = {
  springRateFront: 25.8,
  springRateRear: 23.6,
  gasChargeFront: 320,
  gasChargeRear: 351,
  rideTrimFL: 0, rideTrimFR: 0, rideTrimBL: 0, rideTrimBR: 0,
  damping: 0.45,
  compressionDamping: 0.35,
  reboundDamping: 0.55,
  bypassCompShort: 10, bypassCompLong: 10, bypassRebound: 10,
  compClicker: 10, reboundClicker: 0,
  zone1EndPct: 65, zone2EndPct: 85, zoneTopPct: 15,
  zoneTransMult: 1.78, zoneBumpMult: 4.00, zoneTopMult: 4.00,
  bumpEngageFrontPct: 84, bumpEngageRearPct: 80,
  bumpForceFrontKn: 30, bumpForceRearKn: 30,
  antiRollFront: 88.6,
  antiRollRear: 70.9,
  rideHeight: 0,
  travel: 0.762,
  tirePressureFront: 8,
  tirePressureRear: 8,
  engineTorqueScale: 1,
  finalDrive: 21.82,
  cgOffset: -0.28,
  cgZ: -0.07,
  surfaceGrip: 1,
  massScale: 1,
};

type FallbackLimit = { min: number; max: number; step: number; unit: string; label: string; hint: string };

/**
 * Mirror of `tuningLimits()` in `src/truck.ts`, plus the UI-facing hint text. Every range is
 * chosen so that the REAL TRUCK sits INSIDE it, not at an end — a tuner can go softer and stiffer
 * than the real thing in both directions, and every hint quotes the researched reference so it is
 * obvious what a custom setting is deviating from.
 */
const FALLBACK_LIMITS: Record<TuningKey, FallbackLimit> = {
  springRateFront: {
    min: 5, max: 60, step: 0.1, unit: 'kN/m', label: 'Spring rate at ride — front',
    hint: 'Front wheel rate at ride height. Real truck: 25.8 kN/m — the researched 27.0 kN/m scaled by the corner load this axle actually carries on a MID-ENGINED truck (47.7 % of 12,000 lb = 12.74 kN, not 13.35). On a coil-less truck this is the GAS VOLUME: lower = more gas = softer and more linear.',
  },
  springRateRear: {
    min: 5, max: 60, step: 0.1, unit: 'kN/m', label: 'Spring rate at ride — rear',
    hint: 'Rear wheel rate at ride height. Real truck: 23.6 kN/m — 9 % softer than the front, with 20 % more bump travel (30 in vs 25), scaled by the 13.96 kN corner the rear carries (52.3 %).',
  },
  gasChargeFront: {
    min: 150, max: 500, step: 1, unit: 'psi', label: 'Nitrogen charge — front',
    hint: 'Nitrogen pressure in the front shocks at full extension. Real truck: 320 psi (FELD quote the class at 250-450 psi) — the charge that holds THIS axle\'s 12.74 kN corner at the 45 % ride point. The charge is the ride-height adjuster: Fox say "add or subtract pressure to get the correct ride height", and the front/rear pair is what levels a split truck.',
  },
  gasChargeRear: {
    min: 150, max: 500, step: 1, unit: 'psi', label: 'Nitrogen charge — rear',
    hint: 'Nitrogen pressure in the rear shocks at full extension. Real truck: 351 psi at full droop (519 front / 558 rear at ride, 1,410 / 1,516 at full bump) — heavier axle, more nitrogen.',
  },
  rideTrimFL: {
    min: -0.05, max: 0.05, step: 0.005, unit: 'm', label: 'Corner trim FL',
    hint: 'Corner weighting: a nitrogen-charge offset on the front-left corner only. Raising one corner is how a real team levels a truck (or loads a wheel).',
  },
  rideTrimFR: {
    min: -0.05, max: 0.05, step: 0.005, unit: 'm', label: 'Corner trim FR',
    hint: 'Corner weighting: a nitrogen-charge offset on the front-right corner only.',
  },
  rideTrimBL: {
    min: -0.05, max: 0.05, step: 0.005, unit: 'm', label: 'Corner trim BL',
    hint: 'Corner weighting: a nitrogen-charge offset on the rear-left corner only. Lower it to put more load on that tyre for a launch.',
  },
  rideTrimBR: {
    min: -0.05, max: 0.05, step: 0.005, unit: 'm', label: 'Corner trim BR',
    hint: 'Corner weighting: a nitrogen-charge offset on the rear-right corner only.',
  },
  damping: {
    min: 0.15, max: 0.9, step: 0.01, unit: 'ratio', label: 'Damping (base)',
    hint: 'Base damping ratio — the mean of the two valvings below, and the value an old save that only knows one damping number loads with.',
  },
  compressionDamping: {
    min: 0.05, max: 0.9, step: 0.01, unit: 'ratio', label: 'Compression damping',
    hint: 'Compression tube, as a damping ratio of critical (c = 2 zeta sqrt(k m)). Real truck: 0.35 = 3,536 N s/m. High = the wheel packs up over cars; low = it blows through the travel.',
  },
  reboundDamping: {
    min: 0.05, max: 0.9, step: 0.01, unit: 'ratio', label: 'Rebound damping',
    hint: 'Rebound tube. Real truck: 0.55 = 5,556 N s/m, a 1.57:1 bias over compression. This is what "controls the attitude of the truck while airborne" (Garza) — too little and it pogos, too much and the wheel packs up.',
  },
  bypassCompShort: {
    min: 0, max: 24, step: 1, unit: 'clicks', label: 'Bypass short tube (comp)',
    hint: 'The SHORT compression bypass tube — the ride zone (the first 65 % of travel). 24 clicks = 4 clicks x 6 turns, as on a Fox/ICON adjuster; 10 clicks is the nominal 1.00x, 0 is 0.60x, 24 is 1.56x. More clicks = stiffer in that zone only.',
  },
  bypassCompLong: {
    min: 0, max: 24, step: 1, unit: 'clicks', label: 'Bypass long tube (comp)',
    hint: 'The LONG compression bypass tube — the transition (65-85 % of travel), worth 1.78x the ride zone when open. Same 24-click adjuster; it only changes that zone.',
  },
  bypassRebound: {
    min: 0, max: 24, step: 1, unit: 'clicks', label: 'Bypass rebound tube',
    hint: 'The rebound bypass tube — active over the middle of the travel (both end zones have no bypass open). 10 clicks = nominal.',
  },
  compClicker: {
    min: 0, max: 20, step: 1, unit: 'pos', label: 'Compression clicker',
    hint: 'King\'s 20-position compression adjuster on the piston valving — it scales compression in EVERY zone, including the bottom-out zone where no bypass is open. 10 = nominal (1.00x); 0 = 0.80x, 20 = 1.20x.',
  },
  reboundClicker: {
    min: 0, max: 25, step: 1, unit: '%', label: 'Rebound clicker',
    hint: 'King\'s rebound clicker at the shaft end: "could effect the dampening factor by as much as 25 %". 0 = nominal, 25 = 1.25x the rebound force.',
  },
  zone1EndPct: {
    min: 30, max: 90, step: 1, unit: '%', label: 'Short tube ends at',
    hint: 'Where the short compression tube stops bypassing, as a % of travel from full droop. Real truck (ICON 95005): 65 %.',
  },
  zone2EndPct: {
    min: 45, max: 98, step: 1, unit: '%', label: 'Long tube ends at',
    hint: 'Where the long compression tube stops bypassing. Real truck (ICON 95005): 85 % — and the hydraulic bump stop engages at 84 % front / 80 % rear, so the two hand over to each other.',
  },
  zoneTopPct: {
    min: 5, max: 40, step: 1, unit: '%', label: 'End zones (top-out) span',
    hint: 'How much of the travel at each END of the stroke has no bypass open at all (Fox: "the top-out and bottom-out zones, and only the piston valving is active in these sections"). Real truck: the last 15 %.',
  },
  zoneTransMult: {
    min: 1, max: 3, step: 0.01, unit: 'x', label: 'Transition damping',
    hint: 'Damping in the transition zone (one compression tube left) relative to the ride zone. Researched: 1.78x (from orifice scaling 4.0 : 2.25 : 1).',
  },
  zoneBumpMult: {
    min: 1.5, max: 8, step: 0.01, unit: 'x', label: 'Bottom-out damping',
    hint: 'Damping in the last % of travel, where no bypass is open and only the piston valving works. Researched: 4.00x the ride zone — this is the "bump shock in the last few inches of travel".',
  },
  zoneTopMult: {
    min: 1, max: 8, step: 0.01, unit: 'x', label: 'Top-out damping',
    hint: 'Damping in the top-out end zone (and the bottom-out one, on the rebound side), where no bypass is open. Researched: 4.00x.',
  },
  bumpEngageFrontPct: {
    min: 60, max: 95, step: 1, unit: '%', label: 'Bump stop engages (front)',
    hint: 'Where the hydraulic bump stop starts working on the front, as a % of travel. Real truck: the last 4 in of a 25 in stroke = 84 %.',
  },
  bumpEngageRearPct: {
    min: 55, max: 95, step: 1, unit: '%', label: 'Bump stop engages (rear)',
    hint: 'Where the hydraulic bump stop starts working on the rear. Real truck: the last 6 in of a 30 in stroke = 80 %.',
  },
  bumpForceFrontKn: {
    min: 3, max: 80, step: 0.5, unit: 'kN', label: 'Bump stop force (front)',
    hint: 'What the front hydraulic stop is worth at the very end of its travel, on top of the gas spring (which is at 36.4 kN there). Researched: 30 kN, ramping as (s/s_max)^2.',
  },
  bumpForceRearKn: {
    min: 3, max: 80, step: 0.5, unit: 'kN', label: 'Bump stop force (rear)',
    hint: 'What the rear hydraulic stop is worth at the end of its travel. Researched: 30 kN over 6 in.',
  },
  antiRollFront: {
    min: 0, max: 400, step: 0.1, unit: 'kN·m/rad', label: 'Sway bar — front',
    hint: 'Front torsion bar roll stiffness. Real truck: 60-400 kN m/rad is the published span; 88.6 kN m/rad is a 1.25 in bar on long arms, which is what this truck runs. Sway bars are mandatory on a nitrogen-sprung truck.',
  },
  antiRollRear: {
    min: 0, max: 300, step: 0.1, unit: 'kN·m/rad', label: 'Sway bar — rear',
    hint: 'Rear torsion bar roll stiffness. Real truck: 70-110 kN m/rad; 70.9 is stock.',
  },
  rideHeight: {
    min: -0.13, max: 0.17, step: 0.005, unit: 'm', label: 'Ride height (charge trim)',
    hint: 'Ride height, set the way a real team sets it: by the nitrogen charge. The published band (250-450 psi) is -0.13 m to +0.17 m around stock, which is this slider\'s whole range.',
  },
  travel: {
    min: 0.45, max: 0.762, step: 0.002, unit: 'm', label: 'Rear travel (front = 25/30)',
    hint: 'Rear axle travel. Real truck: 30 in = 0.762 m (the class maximum), with 25 in = 0.635 m at the front. The ride sits at 45 % of the stroke from full droop, so more travel is more bump AND more droop.',
  },
  cgOffset: {
    min: -0.3, max: 0.1, step: 0.01, unit: 'm', label: 'CG offset',
    hint: 'Centre-of-gravity HEIGHT. Negative = lower and much harder to roll over. Stock -0.28 -> the CG sits 1.271 m above the dirt, 1.06 g static rollover threshold.',
  },
  cgZ: {
    min: -0.5, max: 0.5, step: 0.01, unit: 'm', label: 'CG fore / aft (- = rearward)',
    hint: 'Centre of gravity ALONG the truck — the mid-engine key. Negative = rearward = more load on the rear axle: front share = 50 % + cgZ / 3.048 m, so the stock -0.07 is 47.7 % front / 52.3 % rear (12.74 kN a front corner, 13.96 kN a rear). The springs, the charges and the critical damping all follow this load, so the truck stays level wherever you put it.',
  },
  tirePressureFront: {
    min: 6, max: 14, step: 0.5, unit: 'psi', label: 'Tire pressure — front',
    hint: 'Front tire pressure. Real truck: 23 psi in a 66x43x25 BKT; lower = more bite, more sidewall roll.',
  },
  tirePressureRear: {
    min: 6, max: 14, step: 0.5, unit: 'psi', label: 'Tire pressure — rear',
    hint: 'Rear tire pressure. Lower hooks up off the line, slower to steer.',
  },
  surfaceGrip: {
    min: 0.5, max: 1.3, step: 0.01, unit: 'μ', label: 'Tyre grip — surface (μ)',
    hint: 'The tyre-to-dirt friction coefficient: what the tyres can actually pull on the ground. Real loose dry dirt for a 66 in monster-truck tyre is μ 1.0-1.1 longitudinal and 0.85-0.95 lateral, and STOCK 1.00 IS THAT SURFACE (1.05 long / 0.90 lat on the ground, measured as the tyre\'s own longitudinal and lateral impulse over its load impulse). Below 1.0 is wet clay or slick hard-pack and the truck slides, spins up and stops riding the front on a launch; above 1.0 is hard packed dirt and it bites harder, lifts the nose further and rolls more in a corner. The curves keep their breakaway points and their post-peak fall-off, so this only changes how much the tyre is worth, not where it lets go.',
  },
  engineTorqueScale: {
    min: 0.6, max: 1.4, step: 0.01, unit: 'x', label: 'Engine torque',
    hint: 'Global torque multiplier. 1.00 = stock power.',
  },
  finalDrive: {
    min: 12, max: 24, step: 0.05, unit: ':1', label: 'Final drive',
    hint: 'Differential ratio. Higher = shorter gears: quicker launch, lower top speed.',
  },
  massScale: {
    min: 0.8, max: 1.25, step: 0.01, unit: 'x', label: 'Mass',
    hint: 'Global mass multiplier. 1.00 = 12,000 lb. The springs scale with it, so ride height does not change.',
  },
};

// ---------------------------------------------------------------------------
// Small numeric helpers
// ---------------------------------------------------------------------------

function finite(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function decimalsOf(n: number): number {
  if (!Number.isFinite(n)) return 0;
  const s = String(n);
  if (s.indexOf('e') >= 0 || s.indexOf('E') >= 0) return 6;
  const dot = s.indexOf('.');
  return dot < 0 ? 0 : Math.min(6, s.length - dot - 1);
}

function roundTo(n: number, decimals: number): number {
  const f = Math.pow(10, Math.max(0, Math.min(9, decimals)));
  return Math.round((n + Number.EPSILON) * f) / f;
}

function clampToLimit(v: number, l: TuningLimit): number {
  let x = finite(v, l.min);
  if (x < l.min) x = l.min;
  if (x > l.max) x = l.max;
  if (l.step > 0) {
    const steps = Math.round((x - l.min) / l.step);
    x = l.min + steps * l.step;
    if (x > l.max) x = l.min + Math.floor((l.max - l.min) / l.step) * l.step;
    if (x < l.min) x = l.min;
  }
  return roundTo(x, l.decimals + 2);
}

// ---------------------------------------------------------------------------
// Limits — truck.ts when available, fallbacks otherwise
// ---------------------------------------------------------------------------

function groupOf(key: TuningKey): TuningGroupKey {
  for (const g of TUNING_GROUPS) if (g.keys.indexOf(key) >= 0) return g.key;
  return 'chassis';
}

let limitsCache: Record<TuningKey, TuningLimit> | null = null;

/** Merged limits table: `src/truck.ts#tuningLimits()` overlaid on FALLBACK_LIMITS. */
export function limits(): Record<TuningKey, TuningLimit> {
  if (limitsCache) return limitsCache;
  let theirs: any = null;
  try {
    theirs = typeof TRUCK_MOD.tuningLimits === 'function' ? TRUCK_MOD.tuningLimits() : null;
  } catch {
    theirs = null;
  }

  const out = {} as Record<TuningKey, TuningLimit>;
  for (const key of TUNING_KEYS) {
    const fb = FALLBACK_LIMITS[key];
    const t = theirs && typeof theirs === 'object' ? theirs[key] : null;
    let min = finite(t && t.min, fb.min);
    let max = finite(t && t.max, fb.max);
    let step = finite(t && t.step, fb.step);
    if (!(max > min)) { min = fb.min; max = fb.max; }
    if (!(step > 0)) step = fb.step > 0 ? fb.step : (max - min) / 100;
    const unit = t && typeof t.unit === 'string' && t.unit ? t.unit : fb.unit;
    const label = t && typeof t.label === 'string' && t.label ? t.label : fb.label;
    out[key] = {
      min, max, step, unit, label,
      group: groupOf(key),
      hint: fb.hint,
      decimals: Math.min(4, Math.max(decimalsOf(step), decimalsOf(min))),
    };
  }
  limitsCache = out;
  return out;
}

/** Limits for one parameter. */
export function limitsFor(key: TuningKey): TuningLimit {
  return limits()[key] || {
    min: 0, max: 1, step: 0.01, unit: '', label: String(key),
    group: 'chassis', hint: '', decimals: 2,
  };
}

/** Readout formatting used by the panel (e.g. `0.62`, `62000`, `5.29`). */
export function formatValue(key: TuningKey, value: number): string {
  const l = limitsFor(key);
  return finite(value, l.min).toFixed(l.decimals);
}

// ---------------------------------------------------------------------------
// Defaults + sanitising
// ---------------------------------------------------------------------------

let defaultCache: TruckTuning | null = null;

/** Stock tuning: `src/truck.ts#DEFAULT_TUNING` when it exists, else FALLBACK_TUNING. */
export function defaultTuning(): TruckTuning {
  if (defaultCache) return { ...defaultCache };
  const out = { ...FALLBACK_TUNING };
  try {
    const theirs = TRUCK_MOD.DEFAULT_TUNING;
    if (theirs && typeof theirs === 'object') {
      for (const key of TUNING_KEYS) {
        const v = theirs[key];
        if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
      }
    }
  } catch {
    /* truck.ts not ready — fallbacks stand */
  }
  defaultCache = out;
  return { ...out };
}

/**
 * Merge a partial tuning over a base (default: stock), clamp every field to its limits,
 * snap to the slider grid and drop NaN/garbage. Cross-field rules from
 * `src/truck.ts#sanitizeTuning()` are applied last when that function exists.
 */
export function sanitizeTuning(partial?: Partial<TruckTuning> | null, base?: Partial<TruckTuning> | null): TruckTuning {
  const lim = limits();
  const def = defaultTuning();
  const seed: any = base && typeof base === 'object' ? base : def;
  const src: any = partial && typeof partial === 'object' ? { ...partial } : {};
  const out = {} as any;

  // Legacy valving: a save from before the compression/rebound split carries only `damping`.
  // Both tubes take it, so an old save loads with the shock it was saved with (truck.ts does the
  // same in its own sanitizeTuning, which runs at the end of this function too).
  const hasSrc = (k: string) => typeof src[k] === 'number' && Number.isFinite(src[k]);
  if (hasSrc('damping') && !hasSrc('compressionDamping') && !hasSrc('reboundDamping')) {
    src.compressionDamping = src.damping;
    src.reboundDamping = src.damping;
  }

  for (const key of TUNING_KEYS) {
    const fallbackValue = finite(seed[key], def[key]);
    const raw = src[key];
    const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : fallbackValue;
    out[key] = clampToLimit(value, lim[key]);
  }

  try {
    if (typeof TRUCK_MOD.sanitizeTuning === 'function') {
      const theirs = TRUCK_MOD.sanitizeTuning(out);
      if (theirs && typeof theirs === 'object') {
        for (const key of TUNING_KEYS) {
          const v = theirs[key];
          if (typeof v === 'number' && Number.isFinite(v)) out[key] = clampToLimit(v, lim[key]);
        }
      }
    }
  } catch {
    /* truck.ts not ready — our own sanitising stands */
  }

  return out as TruckTuning;
}

// ---------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------

/**
 * Presets are authored as multipliers (`mul`) and/or offsets (`add`) of the stock tuning rather
 * than as absolute numbers, so they stay meaningful whatever units/scale `src/truck.ts` uses.
 * `add` is what the offset-shaped fields need: `rideHeight` defaults to 0, `cgOffset` to -0.28 and
 * `cgZ` to -0.07, where "x0.8" would do nothing (or, for the negative CG, move the wrong way).
 * They are expanded to concrete `Partial<TruckTuning>` once, at module load.
 */
type PresetSpec = {
  id: string;
  name: string;
  blurb: string;
  mul: Partial<Record<TuningKey, number>>;
  add?: Partial<Record<TuningKey, number>>;
};

const PRESET_SPECS: PresetSpec[] = [
  {
    id: 'stock',
    name: 'STOCK',
    blurb: 'Factory baseline — everything the truck was built with.',
    mul: {},
  },
  {
    id: 'race',
    name: 'RACE',
    blurb: 'Stiff springs, tied-down ride height, big bars. Short-course grip.',
    mul: {
      springRateFront: 1.32, springRateRear: 1.28, damping: 1.25,
      compressionDamping: 1.25, reboundDamping: 1.2,
      antiRollFront: 1.6, antiRollRear: 1.5,
      travel: 0.9,
      tirePressureFront: 1.15, tirePressureRear: 1.12,
      engineTorqueScale: 1.06, finalDrive: 1.1, massScale: 0.96,
    },
    add: { rideHeight: -0.05, cgOffset: -0.06 },
  },
  {
    id: 'freestyle',
    name: 'FREESTYLE',
    blurb: 'Soft and loose — soaks the big hits, leans on the bars in the turns.',
    mul: {
      springRateFront: 0.86, springRateRear: 0.84, damping: 0.9,
      compressionDamping: 0.85, reboundDamping: 0.95,
      antiRollFront: 0.7, antiRollRear: 0.7,
      travel: 1.15,
      tirePressureFront: 0.9, tirePressureRear: 0.86,
      engineTorqueScale: 1.04, finalDrive: 0.96, massScale: 1,
    },
    add: { rideHeight: 0.03, cgOffset: -0.02 },
  },
  {
    id: 'wheelie',
    name: 'WHEELIE',
    blurb: 'Stiff rear, dead-soft front, short gears, CG back. Stand it straight up.',
    mul: {
      springRateFront: 0.72, springRateRear: 1.35, damping: 1.05,
      compressionDamping: 1.0, reboundDamping: 1.1,
      antiRollFront: 0.55, antiRollRear: 1.15,
      travel: 1,
      tirePressureFront: 0.88, tirePressureRear: 1.1,
      engineTorqueScale: 1.24, finalDrive: 1.18, massScale: 1,
    },
    // cgZ -0.12 on top of the stock -0.07 = -0.19 m: 43.8 % front, i.e. 9.3 kN less on the nose.
    add: { rideHeight: 0.02, cgOffset: 0.08, cgZ: -0.12 },
  },
  {
    id: 'monster-climb',
    name: 'CLIMB',
    blurb: 'Max travel, low gears, air-down tires. Walks over anything in the way.',
    mul: {
      springRateFront: 0.8, springRateRear: 0.82, damping: 0.8,
      compressionDamping: 0.78, reboundDamping: 0.85,
      antiRollFront: 0.45, antiRollRear: 0.45,
      travel: 1.35,
      tirePressureFront: 0.72, tirePressureRear: 0.72,
      engineTorqueScale: 1.1, finalDrive: 1.3, massScale: 0.97,
    },
    add: { rideHeight: 0.04, cgOffset: -0.04 },
  },
];

function expandPreset(spec: PresetSpec): TuningPreset {
  const lim = limits();
  let base: TruckTuning;
  try {
    base = defaultTuning();
  } catch {
    base = { ...FALLBACK_TUNING };
  }
  const tuning: Partial<TruckTuning> = {};
  for (const key of TUNING_KEYS) {
    const mul = finite(spec.mul[key], 1);
    const add = finite(spec.add ? spec.add[key] : undefined, 0);
    tuning[key] = clampToLimit(base[key] * mul + add, lim[key]);
  }
  return { id: spec.id, name: spec.name, blurb: spec.blurb, tuning };
}

/** Ready-to-apply presets (expanded from the multiplier specs above). */
export const TUNING_PRESETS: TuningPreset[] = PRESET_SPECS.map(expandPreset);

export const TUNING_PRESET_IDS: string[] = TUNING_PRESETS.map((p) => p.id);

export function findPreset(id: string): TuningPreset | null {
  for (const p of TUNING_PRESETS) if (p.id === id) return p;
  return null;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export const TUNING_STORAGE_KEY = 'mj-tuning-v2';

/**
 * A SAVED SETUP FROM BEFORE THE 1:1 SUSPENSION STILL LOADS — it is CONVERTED, not reset.
 *
 * The keys are the same ones the old model used; what changed is the units two of them are in:
 *   springRateFront/Rear  was a ride frequency on Jolt's 575.7 kg *effective* mass (k = m_eff
 *                         (2 pi f)^2); it is now the wheel rate at ride in kN/m on the real 943 kg
 *                         sprung corner. f = 1.09 Hz was 27.0 kN/m — the same spring, written the
 *                         physical way.
 *   compressionDamping /  was a ratio against the same effective mass; it is now a ratio against
 *   reboundDamping /      the real critical damping (2 sqrt(k m_sprung)). A save keeps the same
 *   damping               COEFFICIENT, i.e. the same shock: zeta_new = zeta_old x 575.7/736.8.
 *   antiRollFront/Rear    was N/m of left-right length difference; it is now kN m/rad, i.e. the
 *                         same bar: K_roll = K_diff x track^2.
 *   travel                was the stroke of all four corners; it is the rear's now (the front is
 *                         25/30 of it), so a saved travel is kept as the rear stroke.
 *   rideHeight            was a charge offset in newtons per metre; it is a charge trim. Same knob.
 * Everything else (tire pressure, gearing, CG, mass, and every new shock knob) defaults to the
 * real truck's numbers.
 */
const LEGACY_EFF_MASS = 575.7;      // kg — Jolt's old local effective mass
const LEGACY_SPRUNG_MASS = 942.75;  // kg — the real sprung corner (5443/4 - 418)
/** The ratio the two units differ by: 575.7 / sqrt(575.7 x 942.75) = sqrt(575.7/942.75). */
const LEGACY_ZETA_SCALE = Math.sqrt(LEGACY_EFF_MASS / LEGACY_SPRUNG_MASS);

/** Convert a pre-1:1 saved tuning in place. Returns true if it converted anything. */
export function migrateLegacyTuning(saved: any): boolean {
  if (!saved || typeof saved !== 'object') return false;
  // Every 1:1 save carries the nitrogen charge; a legacy one cannot have it.
  if (typeof saved.gasChargeFront === 'number') return false;
  let changed = false;
  const hz = (v: any): number | null =>
    (typeof v === 'number' && Number.isFinite(v) && v > 0.1 && v < 4) ? v : null;
  const fF = hz(saved.springRateFront);
  const fR = hz(saved.springRateRear);
  if (fF !== null) {
    saved.springRateFront = +(LEGACY_EFF_MASS * Math.pow(2 * Math.PI * fF, 2) / 1000).toFixed(1);
    changed = true;
  }
  if (fR !== null) {
    saved.springRateRear = +(LEGACY_EFF_MASS * Math.pow(2 * Math.PI * fR, 2) / 1000).toFixed(1);
    changed = true;
  }
  for (const k of ['damping', 'compressionDamping', 'reboundDamping']) {
    const z = saved[k];
    if (typeof z === 'number' && Number.isFinite(z) && z > 0) {
      saved[k] = +(z * LEGACY_ZETA_SCALE).toFixed(2);
      changed = true;
    }
  }
  // N/m of length difference -> kN m/rad of roll stiffness. Track 2.7178 m, so / 7.3865.
  for (const k of ['antiRollFront', 'antiRollRear']) {
    const nm = saved[k];
    if (typeof nm === 'number' && Number.isFinite(nm) && nm > 5) {
      saved[k] = +(nm * 2.7178 * 2.7178 / 1000).toFixed(1);
      changed = true;
    }
  }
  return changed;
}

/**
 * A SAVED SETUP FROM BEFORE THE MID-ENGINE SPLIT STILL LOADS — converted, not reset.
 *
 * A pre-split save has no `cgZ`, and its spring rates and nitrogen charges were authored against a
 * 50/50 truck (13,350 N a corner). The stock truck is now 47.7 % front / 52.3 % rear, so the SAME
 * SHOCK (same shafts, same 1.5x gas volume, same ride height) gives a different rate and needs a
 * different charge on each axle — the research's own rule, k_ride linear in the corner load. So
 * the saved rates and charges are scaled by the axle's new share, which keeps the set-up the
 * player tuned the same shock. A custom CG (cgOffset) and everything else are left alone.
 */
export function migrateMidEngineTuning(saved: any): boolean {
  if (!saved || typeof saved !== 'object') return false;
  if (typeof saved.cgZ === 'number' && Number.isFinite(saved.cgZ)) return false;  // already split
  let cgZ = FALLBACK_TUNING.cgZ;
  let wheelbase = 3.048;
  try {
    const d = TRUCK_MOD.DEFAULT_TUNING;
    if (d && typeof d.cgZ === 'number' && Number.isFinite(d.cgZ)) cgZ = d.cgZ;
    const wb = TRUCK_MOD.TRUCK && TRUCK_MOD.TRUCK.wheelbase;
    if (typeof wb === 'number' && Number.isFinite(wb) && wb > 1) wheelbase = wb;
  } catch { /* the fallbacks stand */ }
  const share = Math.max(0.05, Math.min(0.95, 0.5 + cgZ / wheelbase));
  const rF = share / 0.5;
  const rR = (1 - share) / 0.5;
  const scale = (key: string, r: number) => {
    const v = saved[key];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) saved[key] = +(v * r).toFixed(3);
  };
  scale('springRateFront', rF); scale('springRateRear', rR);
  scale('gasChargeFront', rF); scale('gasChargeRear', rR);
  saved.cgZ = cgZ;
  return true;
}

/** The suspension readout for the panel: `suspensionModel()` from src/truck.ts, or null. */
export function suspensionReadout(t?: Partial<TruckTuning>): any {
  try {
    if (typeof TRUCK_MOD.suspensionModel !== 'function') return null;
    return TRUCK_MOD.suspensionModel(t ? sanitizeTuning(t) : undefined);
  } catch {
    return null;
  }
}


/** localStorage that never throws (private mode, sandboxed iframes, node tests). */
function storage(): Storage | null {
  try {
    if (typeof localStorage === 'undefined' || !localStorage) return null;
    return localStorage;
  } catch {
    return null;
  }
}

/**
 * Holds the live tuning, notifies subscribers on every change and persists to
 * localStorage under `mj-tuning-v1`. Writes are debounced; `save()` writes now.
 */
export class TuningStore {
  /** The current, always-sanitised tuning. */
  current: TruckTuning;

  private subs: ((t: TruckTuning) => void)[] = [];
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(initial?: Partial<TruckTuning> | null) {
    this.current = sanitizeTuning(initial || null);
  }

  get(): TruckTuning {
    return this.current;
  }

  /** Merge `patch` into the live tuning (live tuning — subscribers fire immediately). */
  set(patch: Partial<TruckTuning>): TruckTuning {
    if (!patch || typeof patch !== 'object') return this.current;
    // Valving is two tubes with `damping` as their base, so the three sliders stay consistent:
    //   moving the BASE      -> both tubes follow it (a wheel with one damping number)
    //   moving a TUBE        -> the base becomes the mean of the two (what it reports)
    const p: any = { ...(patch as any) };
    const num = (v: any) => typeof v === 'number' && Number.isFinite(v);
    if (num(p.damping) && !num(p.compressionDamping) && !num(p.reboundDamping)) {
      p.compressionDamping = p.damping;
      p.reboundDamping = p.damping;
    } else if ((num(p.compressionDamping) || num(p.reboundDamping)) && !num(p.damping)) {
      const c = num(p.compressionDamping) ? p.compressionDamping : this.current.compressionDamping;
      const r = num(p.reboundDamping) ? p.reboundDamping : this.current.reboundDamping;
      p.damping = (c + r) * 0.5;
    }
    const next = sanitizeTuning(p, this.current);
    this.current = next;
    this.scheduleSave();
    this.emit();
    return next;
  }

  /** Replace everything with a named preset (falls back to the first preset). */
  applyPreset(id: string): TruckTuning {
    const preset = findPreset(id) || TUNING_PRESETS[0];
    if (!preset) return this.reset();
    const patch: Partial<TruckTuning> = {};
    for (const key of TUNING_KEYS) {
      const v = preset.tuning[key];
      if (typeof v === 'number' && Number.isFinite(v)) (patch as any)[key] = v;
    }
    return this.set(patch);
  }

  /** Back to stock (also persists, so the reset survives a reload). */
  reset(): TruckTuning {
    this.current = sanitizeTuning(defaultTuning());
    this.scheduleSave();
    this.emit();
    return this.current;
  }

  /** Write the current tuning to localStorage now. */
  save(): void {
    const s = storage();
    if (!s) return;
    try {
      s.setItem(TUNING_STORAGE_KEY, JSON.stringify(this.current));
    } catch {
      /* quota / private mode — tuning simply won't persist */
    }
  }

  /** Read localStorage and adopt it (missing / corrupt data is ignored). */
  load(): void {
    const s = storage();
    if (!s) return;
    let raw: string | null = null;
    try {
      raw = s.getItem(TUNING_STORAGE_KEY);
    } catch {
      raw = null;
    }
    if (!raw) return;
    let parsed: any = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    if (!parsed || typeof parsed !== 'object') return;
    try { migrateLegacyTuning(parsed); } catch { /* a weird save still gets sanitised below */ }
    try { migrateMidEngineTuning(parsed); } catch { /* ditto */ }
    this.current = sanitizeTuning(parsed);
    this.emit();
  }

  /** Forget the persisted tuning without touching `current`. */
  clearSaved(): void {
    const s = storage();
    if (!s) return;
    try {
      s.removeItem(TUNING_STORAGE_KEY);
    } catch {
      /* ignore */
    }
  }

  subscribe(cb: (t: TruckTuning) => void): void {
    if (typeof cb !== 'function') return;
    this.subs.push(cb);
  }

  unsubscribe(cb: (t: TruckTuning) => void): void {
    const i = this.subs.indexOf(cb);
    if (i >= 0) this.subs.splice(i, 1);
  }

  /** Same tuning as stock? (within half a slider step, to shrug off float dust) */
  isStock(t: TruckTuning = this.current): boolean {
    const lim = limits();
    const def = defaultTuning();
    for (const key of TUNING_KEYS) {
      const tol = Math.max(lim[key].step * 0.51, 1e-9);
      if (Math.abs(finite((t as any)[key], def[key]) - def[key]) > tol) return false;
    }
    return true;
  }

  /** Per-key flags: does this key differ from stock? */
  dirtyKeys(t: TruckTuning = this.current): Record<TuningKey, boolean> {
    const lim = limits();
    const def = defaultTuning();
    const out = {} as Record<TuningKey, boolean>;
    for (const key of TUNING_KEYS) {
      const tol = Math.max(lim[key].step * 0.51, 1e-9);
      out[key] = Math.abs(finite((t as any)[key], def[key]) - def[key]) > tol;
    }
    return out;
  }

  /** Id of the preset this tuning matches, else null. */
  matchingPreset(t: TruckTuning = this.current): string | null {
    const lim = limits();
    for (const preset of TUNING_PRESETS) {
      let ok = true;
      for (const key of TUNING_KEYS) {
        const want = preset.tuning[key];
        if (typeof want !== 'number') continue;
        const tol = Math.max(lim[key].step * 0.51, 1e-9);
        if (Math.abs(finite((t as any)[key], want) - want) > tol) { ok = false; break; }
      }
      if (ok) return preset.id;
    }
    return null;
  }

  private emit(): void {
    for (const cb of this.subs.slice()) {
      try {
        cb(this.current);
      } catch (err) {
        // A broken subscriber must not stop the others (or the panel).
        try { console.warn('[tuning] subscriber failed', err); } catch { /* ignore */ }
      }
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer !== null) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, 250);
  }
}

/** Process-wide tuning. Persisted values are adopted at import. */
export const tuningStore = new TuningStore();
try {
  tuningStore.load();
} catch {
  /* keep stock tuning */
}

/**
 * Glue for `main.ts`: push the current tuning into the physics and keep it in sync.
 * Returns a detach function.
 *
 *   const detach = attachTuning(t => truck.applyTuning(t));
 */
export function attachTuning(apply: (t: TruckTuning) => void): () => void {
  if (typeof apply !== 'function') return () => undefined;
  let alive = true;
  const push = (t: TruckTuning) => {
    if (!alive) return;
    try { apply(t); } catch (err) { try { console.warn('[tuning] apply failed', err); } catch { /* ignore */ } }
  };
  tuningStore.subscribe(push);
  push(tuningStore.get());
  return () => {
    alive = false;
    tuningStore.unsubscribe(push);
  };
}
