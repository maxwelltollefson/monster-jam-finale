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
  springRateFront: number;
  springRateRear: number;
  damping: number;
  /** Shock compression (bump) valving ratio — the gas shock's compression tube. */
  compressionDamping: number;
  /** Shock rebound valving ratio — the gas shock's rebound tube. */
  reboundDamping: number;
  antiRollFront: number;
  antiRollRear: number;
  rideHeight: number;
  travel: number;
  tirePressureFront: number;
  tirePressureRear: number;
  engineTorqueScale: number;
  finalDrive: number;
  cgOffset: number;
  massScale: number;
}

export type TuningKey = keyof TruckTuning;
export type TuningGroupKey = 'chassis' | 'tires' | 'drivetrain' | 'mass';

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
  'springRateFront', 'springRateRear', 'damping', 'compressionDamping', 'reboundDamping',
  'antiRollFront', 'antiRollRear',
  'rideHeight', 'travel', 'cgOffset',
  'tirePressureFront', 'tirePressureRear',
  'engineTorqueScale', 'finalDrive',
  'massScale',
];

export const TUNING_GROUPS: TuningGroup[] = [
  {
    key: 'chassis',
    title: 'CHASSIS',
    keys: ['springRateFront', 'springRateRear', 'damping', 'compressionDamping', 'reboundDamping',
           'antiRollFront', 'antiRollRear', 'rideHeight', 'travel', 'cgOffset'],
  },
  { key: 'tires', title: 'TIRES', keys: ['tirePressureFront', 'tirePressureRear'] },
  { key: 'drivetrain', title: 'DRIVETRAIN', keys: ['engineTorqueScale', 'finalDrive'] },
  { key: 'mass', title: 'MASS', keys: ['massScale'] },
];

// ---------------------------------------------------------------------------
// Local fallbacks — used until (or unless) src/truck.ts provides its own
// ---------------------------------------------------------------------------

/**
 * Stock baseline — a mirror of `DEFAULT_TUNING` in `src/truck.ts` (Hz ride frequency for the
 * springs, damping *ratio*, N/m sway bars, psi tires, metres for preload / travel / CG offset,
 * multipliers for torque and mass, a 12–24 diff ratio). Only used while the truck module's own
 * numbers are unavailable, so the sliders still have a sane domain.
 */
export const FALLBACK_TUNING: TruckTuning = {
  springRateFront: 1.09,
  springRateRear: 1.09,
  damping: 0.55,
  compressionDamping: 0.46,
  reboundDamping: 0.64,
  antiRollFront: 7600,
  antiRollRear: 5200,
  rideHeight: 0,
  travel: 0.82,
  tirePressureFront: 8,
  tirePressureRear: 8,
  engineTorqueScale: 1,
  finalDrive: 18.65,
  cgOffset: -0.14,
  massScale: 1,
};

type FallbackLimit = { min: number; max: number; step: number; unit: string; label: string; hint: string };

/** Mirror of `tuningLimits()` in `src/truck.ts`, plus the UI-facing hint text. */
const FALLBACK_LIMITS: Record<TuningKey, FallbackLimit> = {
  springRateFront: {
    min: 0.7, max: 1.8, step: 0.01, unit: 'Hz', label: 'Spring rate — front',
    hint: 'Front coil-over stiffness as ride frequency. Higher = stiffer, less nose dive.',
  },
  springRateRear: {
    min: 0.7, max: 1.8, step: 0.01, unit: 'Hz', label: 'Spring rate — rear',
    hint: 'Rear coil-over stiffness as ride frequency. Higher = launches harder, less squat.',
  },
  damping: {
    min: 0.15, max: 0.6, step: 0.01, unit: 'ratio', label: 'Damping (base)',
    hint: 'Base shock valving ratio. The compression and rebound sliders below are what the shocks actually run; this is their mean, and the value an old save that only knows one damping number loads with.',
  },
  compressionDamping: {
    min: 0.05, max: 0.9, step: 0.01, unit: 'ratio', label: 'Compression damping',
    hint: 'Compression (bump) tube of the nitrogen shock. Low = the wheel eats cars and ramp lips, high = it packs up and deflects the truck.',
  },
  reboundDamping: {
    min: 0.05, max: 0.9, step: 0.03, unit: 'ratio', label: 'Rebound damping',
    hint: 'Rebound tube. Higher than compression keeps a coil-less (gas-spring) truck from pogo-ing after a landing.',
  },
  antiRollFront: {
    min: 0, max: 12000, step: 100, unit: 'N/m', label: 'Anti-roll — front',
    hint: 'Front sway bar. More = flatter cornering, more understeer.',
  },
  antiRollRear: {
    min: 0, max: 12000, step: 100, unit: 'N/m', label: 'Anti-roll — rear',
    hint: 'Rear sway bar. More = tighter rotation, lifts the inside tire.',
  },
  rideHeight: {
    min: -0.08, max: 0.12, step: 0.005, unit: 'm', label: 'Ride height',
    hint: 'Preload offset on the chassis: − drops it, + raises it. Keep it low to stay off the roof.',
  },
  travel: {
    min: 0.5, max: 0.95, step: 0.01, unit: 'm', label: 'Suspension travel',
    hint: 'Usable shock stroke. More travel soaks crushes and landings.',
  },
  cgOffset: {
    min: -0.3, max: 0.1, step: 0.01, unit: 'm', label: 'CG offset',
    hint: 'Centre-of-gravity height. Negative = lower and much harder to roll over.',
  },
  tirePressureFront: {
    min: 6, max: 14, step: 0.5, unit: 'psi', label: 'Tire pressure — front',
    hint: 'Front tire pressure. Lower = more bite, more sidewall roll.',
  },
  tirePressureRear: {
    min: 6, max: 14, step: 0.5, unit: 'psi', label: 'Tire pressure — rear',
    hint: 'Rear tire pressure. Lower hooks up off the line, slower to steer.',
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
    hint: 'Global mass multiplier. 1.00 = stock weight.',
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
 * `add` is what the offset-shaped fields need: `rideHeight` defaults to 0 and `cgOffset` to
 * -0.14, where "x0.8" would do nothing (or, for the negative CG, move the wrong way).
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
    blurb: 'Stiff rear, dead-soft front, short gears. Stand it straight up.',
    mul: {
      springRateFront: 0.72, springRateRear: 1.35, damping: 1.05,
      compressionDamping: 1.0, reboundDamping: 1.1,
      antiRollFront: 0.55, antiRollRear: 1.15,
      travel: 1,
      tirePressureFront: 0.88, tirePressureRear: 1.1,
      engineTorqueScale: 1.24, finalDrive: 1.18, massScale: 1,
    },
    add: { rideHeight: 0.02, cgOffset: 0.08 },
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
