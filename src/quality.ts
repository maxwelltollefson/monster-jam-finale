/**
 * Adaptive quality system for Monster Jam: The Real Finale.
 *
 * Self-contained: imports nothing at runtime (type-only `three` import), performs no
 * side effects at module load, and never throws at the renderer — every target is
 * optional and every call into three/parent objects is guarded.
 *
 * ---------------------------------------------------------------------------
 * Wiring (what the parent does, once, after the renderer + composer exist):
 *
 *   import { QualityManager, detectDevice, pickPreset, readQualityParam } from './quality';
 *
 *   // 1. cheapest: resolve the preset BEFORE the textures upload, so anisotropy
 *   //    never has to be patched on a live texture (see docs/PERF.md #8).
 *   const preset = pickPreset(detectDevice(), readQualityParam());
 *   const mats = await loadMaterials(renderer, scene, preset.anisotropy);
 *
 *   // 2. the manager itself:
 *   const quality = new QualityManager({
 *     renderer, composer, bloomPass, smaaPass,
 *     crowdInstances: [arena.crowd, clods],   // any InstancedMesh you want scaled
 *     dust,                                    // ignored unless it exposes a numeric cap
 *     shadowLights: [key],                     // lights whose shadow you own
 *     scene,                                   // optional: enables anisotropy + light discovery
 *   }, { urlParam: readQualityParam() });
 *
 *   // 3. once per frame, after render():
 *   quality.update(dt);
 *
 *   // 4. render funnel (optional but free perf: with bloom+smaa both off the composer
 *   //    is 2 fullscreen copies for nothing, so render straight to the canvas):
 *   if (quality.usePost && composer) composer.render(); else renderer.render(scene, camera);
 * ---------------------------------------------------------------------------
 */

import type * as THREE from 'three';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type DeviceClass = 'desktop' | 'iphone' | 'mobile';

export type QualityName = 'high' | 'balanced' | 'performance';

export interface QualityPreset {
  name: string;             // 'high' | 'balanced' | 'performance'
  pixelRatioCap: number;    // 2 desktop, 1.5 iphone, 1.0 mobile
  shadowMapSize: number;    // 4096 | 2048 | 1024
  shadowsEnabled: boolean;
  bloom: boolean;
  bloomScale: number;       // applied to the bloom render target size and its strength
  smaa: boolean;
  crowdFraction: number;    // 1 | 0.6 | 0.35 — applied to every InstancedMesh.count handed in
  anisotropy: number;       // 16 | 8 | 4
  dynamicResolution: boolean;
  minScale: number;         // dynamic-resolution range
  maxScale: number;
}

export interface QualityTargets {
  renderer: THREE.WebGLRenderer;
  composer?: any;
  bloomPass?: any;
  smaaPass?: any;
  crowdInstances?: THREE.InstancedMesh[];
  dust?: { max?: number; setCap?: (n: number) => void };
  shadowLights?: THREE.Light[];
  // ---- optional extras; safe to omit -------------------------------------
  /** Enables anisotropy capping (materials traversal) and shadow-light discovery. */
  scene?: THREE.Scene;
  /** Explicit anisotropy targets. Textures that exceed the preset cap are lowered. */
  textures?: THREE.Texture[];
  /** Explicit anisotropy targets (any material slot listed in TEXTURE_SLOTS). */
  materials?: THREE.Material[];
}

export interface QualityOptions {
  /** Value of `?q=` (or a full `?q=low` string, or a preset name). Omit to read location. */
  urlParam?: string | null;
  /**
   * True when the caller already passed `preset.anisotropy` into assets.ts at load time.
   * Then the live anisotropy pass is skipped entirely (it would otherwise force one
   * full texture re-upload per changed texture).
   */
  anisotropyAtLoad?: boolean;
  /** Set false to own resync() yourself instead of letting the manager listen for resize. */
  trackResize?: boolean;
}

// ---------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------

/** Tuned for an RTX-class desktop at 1440p-4K. */
const HIGH: QualityPreset = {
  name: 'high',
  pixelRatioCap: 2,
  shadowMapSize: 4096,
  shadowsEnabled: true,
  bloom: true,
  bloomScale: 1,
  smaa: true,
  crowdFraction: 1,
  anisotropy: 16,
  dynamicResolution: true,
  minScale: 0.75,
  maxScale: 1,
};

/** iPhone 17 Pro / Pro Max on iOS 26: fast GPU, thin thermal budget, 460-460ppi screen. */
const BALANCED: QualityPreset = {
  name: 'balanced',
  pixelRatioCap: 1.5,
  shadowMapSize: 2048,
  shadowsEnabled: true,
  bloom: true,
  bloomScale: 0.5,
  smaa: true,
  crowdFraction: 0.6,
  anisotropy: 8,
  dynamicResolution: true,
  minScale: 0.6,
  maxScale: 1,
};

/** Weak Android / ?q=performance: no bloom, no SMAA, 1x pixels, a third of the crowd. */
const PERFORMANCE: QualityPreset = {
  name: 'performance',
  pixelRatioCap: 1,
  shadowMapSize: 1024,
  shadowsEnabled: true,
  bloom: false,
  bloomScale: 0.5,
  smaa: false,
  crowdFraction: 0.35,
  anisotropy: 4,
  dynamicResolution: true,
  minScale: 0.55,
  maxScale: 1,
};

/** Exported read-only table; pickPreset() returns copies so callers cannot mutate it. */
export const QUALITY_PRESETS: Record<QualityName, QualityPreset> = {
  high: HIGH,
  balanced: BALANCED,
  performance: PERFORMANCE,
};

const DEVICE_DEFAULT: Record<DeviceClass, QualityName> = {
  desktop: 'high',
  iphone: 'balanced',
  mobile: 'performance',
};

// ---------------------------------------------------------------------------
// Adaptive-resolution tuning
// ---------------------------------------------------------------------------

const DROP_MS = 22;        // smoothed frame time above this = we are missing frames
const RAISE_MS = 14;       // smoothed frame time below this = clear headroom
const DROP_HOLD = 0.35;    // s of sustained slowness before dropping
const RAISE_HOLD = 1.5;    // s of sustained headroom before raising
const PROBE_HOLD = 4.0;    // s pinned to the display cadence before probing upward
const MAX_PROBE_HOLD = 30; // s — backoff ceiling after a failed probe
const DROP_STEP = 0.1;
const DROP_STEP_BAD = 0.15; // per-step drop while the average is under 30 fps
const DROP_BAD_MS = 33;
const RAISE_STEP = 0.1;
const SCALE_GRID = 0.05;
const DROP_COOLDOWN = 0.5;
const RAISE_COOLDOWN = 0.8;
const EMA_ALPHA = 0.08;
const WARMUP = 1.2;        // s skipped after a preset change (shader/texture hitches)
const CAPPED_TOL = 1.03;   // "within 3% of the display cadence" = locked, no dropped frames

/** Material slots that can carry a texture worth capping. */
const TEXTURE_SLOTS = [
  'map', 'normalMap', 'bumpMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'envMap',
  'emissiveMap', 'alphaMap', 'lightMap', 'specularMap', 'specularColorMap',
  'specularIntensityMap', 'displacementMap', 'clearcoatMap', 'clearcoatRoughnessMap',
  'clearcoatNormalMap', 'sheenColorMap', 'sheenRoughnessMap', 'transmissionMap',
  'thicknessMap', 'iridescenceMap', 'iridescenceThicknessMap', 'anisotropyMap',
];

// ---------------------------------------------------------------------------
// Small helpers (pure)
// ---------------------------------------------------------------------------

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function num(v: any, fallback: number): number {
  return typeof v === 'number' && isFinite(v) ? v : fallback;
}

function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

// ---------------------------------------------------------------------------
// URL parameter
// ---------------------------------------------------------------------------

/** Read `?q=` (or `?quality=`) out of a query string, or out of `location.search`. */
export function readQualityParam(search?: string | null): string | null {
  let s: string | null = null;
  if (typeof search === 'string') s = search;
  else if (typeof location !== 'undefined' && typeof location.search === 'string') s = location.search;
  if (!s) return null;
  const q = s.indexOf('?');
  const body = q >= 0 ? s.slice(q + 1) : s;
  const parts = body.split('&');
  for (let i = 0; i < parts.length; i++) {
    const kv = parts[i].split('=');
    const k = safeDecode(kv[0] || '').trim().toLowerCase();
    if (k === 'q' || k === 'quality' || k === 'perf') {
      const v = safeDecode((kv[1] || '').replace(/\+/g, ' ')).trim();
      return v ? v : null;
    }
  }
  return null;
}

/** Map a raw `?q=` value onto a preset name (tolerant of aliases and junk). */
export function normalizeQualityName(raw?: string | null): QualityName | null {
  if (!raw) return null;
  let v = String(raw).trim().toLowerCase();
  // tolerate a whole query string being passed in ("?q=low")
  if (v.indexOf('=') >= 0 || v.indexOf('?') >= 0) {
    const parsed = readQualityParam(v);
    if (!parsed) return null;
    v = parsed.trim().toLowerCase();
  }
  if (!v) return null;
  if (v === 'auto' || v === 'default' || v === 'detect' || v === 'on' || v === '1') return null;
  if (v === 'high' || v === 'ultra' || v === 'max' || v === 'best' || v === 'quality' || v === 'full' || v === '2') return 'high';
  if (v === 'balanced' || v === 'medium' || v === 'med' || v === 'mid' || v === 'normal' || v === 'meduim') return 'balanced';
  if (v === 'performance' || v === 'perf' || v === 'low' || v === 'lowest' || v === 'lite' || v === 'fast' || v === 'potato' || v === 'min' || v === 'verylow' || v === '0') return 'performance';
  return null;
}

// ---------------------------------------------------------------------------
// Device detection
// ---------------------------------------------------------------------------

/**
 * Classify the device for QUALITY purposes only — this never picks a rendering
 * engine (WebGL2 vs WebGPU is three's business) and never changes gameplay.
 *
 * Heuristics: iOS WebKit UA (iPhone/iPod/iPad, including iPadOS 13+ which reports a
 * Macintosh UA but has >1 touch point), then other mobile UAs / navigator.userAgentData
 * .mobile, then a coarse-pointer + small-screen fallback for browsers that hide
 * their UA (in-app WebViews, privacy browsers).
 */
export function detectDevice(): DeviceClass {
  const nav: any = typeof navigator !== 'undefined' ? navigator : null;
  if (!nav) return 'desktop';

  const ua = String(nav.userAgent || '');
  const platform = String(nav.platform || '');
  const touch = num(nav.maxTouchPoints, 0);

  // ---- iOS family (all WebKit, all Safari-capped, all share the quality profile) ----
  if (/iPhone|iPod/i.test(ua)) return 'iphone';
  if (/iPad/i.test(ua)) return 'iphone';
  // iPadOS 13+ reports "MacIntel"/"Macintosh" — no Mac has a touch screen
  if (/Mac/i.test(platform) && touch > 1) return 'iphone';

  // ---- other mobile ----
  const uaMobile = /Android|Mobile|Silk|Kindle|Opera Mini|IEMobile|BlackBerry|Windows Phone|webOS/i.test(ua);
  const dataMobile = nav.userAgentData && nav.userAgentData.mobile === true;
  if (uaMobile || dataMobile) return 'mobile';

  // ---- heuristic fallback: touch-first + small screen ----
  try {
    let shortSide = 0;
    if (typeof screen !== 'undefined') {
      const sw = num(screen.width, 0);
      const sh = num(screen.height, 0);
      if (sw > 0 && sh > 0) shortSide = Math.min(sw, sh);
    }
    if (shortSide <= 0 && typeof window !== 'undefined') {
      shortSide = Math.min(num(window.innerWidth, 0), num(window.innerHeight, 0));
    }
    if (touch > 1 && shortSide > 0 && shortSide <= 900) return 'mobile';
    // coarse pointer + no hover on a small viewport = phone/tablet
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      const coarse = window.matchMedia('(pointer: coarse)').matches;
      const hover = window.matchMedia('(hover: hover)').matches;
      if (coarse && !hover && shortSide > 0 && shortSide <= 900) return 'mobile';
    }
  } catch {
    /* ignore — fall through to desktop */
  }

  return 'desktop';
}

/** Resolve a preset for a device, honouring `?q=high|balanced|performance` (and aliases). */
export function pickPreset(device: DeviceClass, urlParam?: string | null): QualityPreset {
  const wanted = normalizeQualityName(urlParam);
  if (wanted) return { ...QUALITY_PRESETS[wanted] };
  const name = DEVICE_DEFAULT[device] || 'high';
  return { ...QUALITY_PRESETS[name] };
}

// ---------------------------------------------------------------------------
// QualityManager
// ---------------------------------------------------------------------------

export class QualityManager {
  preset: QualityPreset;
  device: DeviceClass;

  private readonly t: QualityTargets;
  private readonly opts: QualityOptions;

  /** What the caller asked for (explicit name or URL value); null = device default. */
  private requested: string | null;

  // --- applied state -------------------------------------------------------
  private baseDpr = 1;
  private targetScale = 1;
  private appliedScale = 1;
  private appliedPr = 0;
  private appliedShadowSize = 0;

  // --- adaptive state -----------------------------------------------------
  private emaMs = 16.7;
  private vsyncMs = 16.7;
  private slowTime = 0;
  private fastTime = 0;
  private pinnedTime = 0;
  private cooldown = 0;
  private warmup = WARMUP;
  private probeHold = PROBE_HOLD;
  private clock = 0;
  private lastRaiseClock = -1e9;
  private frames = 0;

  // --- captured originals -------------------------------------------------
  private lights: THREE.Light[] | null = null;
  private lightOrig: boolean[] = [];
  private crowdOrig: number[] = [];
  private dustOrig: number | null = null;
  private bloomBaseStrength = NaN;

  // --- resize -------------------------------------------------------------
  private resizeHandler: (() => void) | null = null;
  private resyncQueued = false;

  constructor(targets: QualityTargets, opts: QualityOptions = {}) {
    this.t = (targets || ({} as QualityTargets));
    this.opts = opts || {};
    this.device = detectDevice();
    this.requested = opts && opts.urlParam !== undefined && opts.urlParam !== null
      ? String(opts.urlParam)
      : readQualityParam();
    this.preset = pickPreset(this.device, this.requested);
    this.applyPreset();
    this.attachResize();
  }

  // ------------------------------------------------------------------ apply

  /**
   * Apply a preset (by name) or re-apply the current one (no argument).
   * Resizes the pixel ratio, shadow maps, bloom/SMAA, crowd counts and anisotropy.
   */
  applyPreset(name?: string): void {
    if (name !== undefined && name !== null && String(name).trim() !== '') {
      this.requested = String(name);
    }
    this.preset = pickPreset(this.device, this.requested);
    const p = this.preset;

    // fresh adaptive state: a preset change always starts at the full scale
    this.targetScale = 1;
    this.slowTime = 0;
    this.fastTime = 0;
    this.pinnedTime = 0;
    this.cooldown = 0.5;
    this.warmup = WARMUP;
    this.probeHold = PROBE_HOLD;

    this.applyShadows();
    this.applyPost();
    this.applyCrowd();
    this.applyDust();
    this.applyAnisotropy();
    this.applyScale(true);
  }

  /** Shadow map size + castShadow + shadowMap.enabled. */
  private applyShadows(): void {
    const p = this.preset;
    const size = Math.max(256, Math.floor(num(p.shadowMapSize, 2048)));
    const lights = this.collectLights();
    const resize = this.appliedShadowSize !== size;

    for (let i = 0; i < lights.length; i++) {
      const l: any = lights[i];
      const sh: any = l && l.shadow;
      if (!sh) continue;

      if (this.lightOrig[i] === undefined) this.lightOrig[i] = l.castShadow === true;
      const wasCasting = this.lightOrig[i] === true;
      l.castShadow = p.shadowsEnabled !== false && wasCasting;

      if (!wasCasting) continue;
      if (sh.mapSize && typeof sh.mapSize.set === 'function') sh.mapSize.set(size, size);
      if (resize) {
        // three rebuilds the shadow render target at the new mapSize when map === null
        try {
          if (sh.map && typeof sh.map.dispose === 'function') sh.map.dispose();
        } catch { /* ignore */ }
        sh.map = null;
        sh.needsUpdate = true;
      }
    }
    if (lights.length > 0) this.appliedShadowSize = size;

    const r: any = this.t.renderer;
    if (r && r.shadowMap) {
      // only touch the global switch when we actually own a shadow light, or when the
      // preset wants shadows off (so a preset switch back on still works)
      if (lights.length > 0 || p.shadowsEnabled === false) {
        r.shadowMap.enabled = p.shadowsEnabled !== false;
      }
    }
  }

  /** bloom / SMAA toggles and the bloom strength + target-size scale. */
  private applyPost(): void {
    const p = this.preset;
    const bloom: any = this.t.bloomPass;
    if (bloom && typeof bloom === 'object') {
      if (isNaN(this.bloomBaseStrength)) {
        this.bloomBaseStrength = num(bloom.strength, NaN);
      }
      const scale = num(p.bloomScale, 1) > 0 ? num(p.bloomScale, 1) : 1;
      if (!isNaN(this.bloomBaseStrength)) {
        bloom.strength = this.bloomBaseStrength * scale;
      }
      bloom.enabled = p.bloom !== false;
    }
    const smaa: any = this.t.smaaPass;
    if (smaa && typeof smaa === 'object') {
      smaa.enabled = p.smaa !== false;
    }
  }

  /** InstancedMesh.count = floor(original * crowdFraction), original captured once. */
  private applyCrowd(): void {
    const list = this.t.crowdInstances;
    if (!Array.isArray(list)) return;
    const f = clamp(num(this.preset.crowdFraction, 1), 0, 1);
    for (let i = 0; i < list.length; i++) {
      const m: any = list[i];
      if (!m || m.isInstancedMesh !== true) continue;
      const c = Math.floor(num(m.count, 0));
      if (this.crowdOrig[i] === undefined) this.crowdOrig[i] = c;
      const orig = this.crowdOrig[i];
      const next = Math.max(0, Math.min(orig, Math.floor(orig * f)));
      if (m.count !== next) m.count = next;
    }
  }

  /** Dust pool cap, when the object exposes one (dust.ts currently does not — see PERF.md). */
  private applyDust(): void {
    const d: any = this.t.dust;
    if (!d || typeof d !== 'object') return;
    const f = clamp(num(this.preset.crowdFraction, 1), 0, 1);
    const cur = num(d.max, NaN);
    if (this.dustOrig === null && !isNaN(cur)) this.dustOrig = cur;
    const cap = this.dustOrig === null ? NaN : Math.max(0, Math.round(this.dustOrig * f));
    if (typeof d.setCap === 'function') {
      if (!isNaN(cap)) {
        try { d.setCap(cap); } catch { /* ignore */ }
      }
      return;
    }
    if (!isNaN(cap) && d.max !== cap) {
      try { d.max = cap; } catch { /* readonly in practice: ignore */ }
    }
  }

  /** Cap texture anisotropy at preset.anisotropy (never raises it). */
  private applyAnisotropy(): void {
    if (this.opts.anisotropyAtLoad === true) return;
    let cap = Math.max(1, Math.floor(num(this.preset.anisotropy, 16)));
    const r: any = this.t.renderer;
    try {
      if (r && r.capabilities && typeof r.capabilities.getMaxAnisotropy === 'function') {
        const maxA = r.capabilities.getMaxAnisotropy();
        if (typeof maxA === 'number' && maxA >= 1) cap = Math.min(cap, Math.floor(maxA));
      }
    } catch { /* ignore */ }

    const textures = this.collectTextures();
    for (let i = 0; i < textures.length; i++) {
      const t: any = textures[i];
      if (!t || typeof t.anisotropy !== 'number') continue;
      if (t.anisotropy <= cap) continue;
      t.anisotropy = cap;
      // three only re-applies TEXTURE_MAX_ANISOTROPY_EXT on upload; render-target
      // textures ignore the version bump, so this is safe for the PMREM env map too.
      if (t.isRenderTargetTexture !== true) t.needsUpdate = true;
    }
  }

  // ------------------------------------------------------------------ scale

  /**
   * Push the current scale to the renderer and keep the composer (and its bloom
   * render targets) in sync. Cheap and idempotent when nothing changed.
   */
  private applyScale(force = false): void {
    const r: any = this.t.renderer;
    if (!r) return;
    const p = this.preset;

    const lo = Math.min(num(p.minScale, 0.5), num(p.maxScale, 1));
    const hi = Math.max(num(p.minScale, 0.5), num(p.maxScale, 1));
    const scale = clamp(this.targetScale, lo, hi);
    this.targetScale = scale;
    this.appliedScale = scale;

    const raw = this.deviceDpr();
    this.baseDpr = Math.min(raw, Math.max(0.5, num(p.pixelRatioCap, 1)));
    const pr = Math.max(0.35, this.baseDpr * scale);

    if (!force && Math.abs(pr - this.appliedPr) < 0.005) return;
    this.appliedPr = pr;

    try {
      if (typeof r.setPixelRatio === 'function') r.setPixelRatio(pr);
    } catch { /* ignore */ }

    const c: any = this.t.composer;
    if (!c) return;
    const vp = this.viewport(r);
    try {
      // EffectComposer.setPixelRatio() resizes its buffers and pushes the effective
      // size to every pass; setSize() then re-affirms the logical size.
      if (typeof c.setPixelRatio === 'function') c.setPixelRatio(pr);
      if (typeof c.setSize === 'function' && vp.w > 0 && vp.h > 0) c.setSize(vp.w, vp.h);
    } catch { /* ignore */ }
    this.syncBloomSize(vp.w, vp.h, pr);
  }

  /** Re-apply the bloom target scale (composer.setSize resets it to full size). */
  private syncBloomSize(w: number, h: number, pr: number): void {
    const bloom: any = this.t.bloomPass;
    if (!bloom || typeof bloom.setSize !== 'function') return;
    const s = num(this.preset.bloomScale, 1);
    if (!(s > 0) || s >= 0.999) return;
    if (!(w > 0 && h > 0 && pr > 0)) return;
    const ew = Math.max(2, Math.round(w * pr * s));
    const eh = Math.max(2, Math.round(h * pr * s));
    try { bloom.setSize(ew, eh); } catch { /* ignore */ }
  }

  /**
   * Adaptive resolution. Feed it the same dt the frame loop uses (once per frame,
   * after render()).
   *
   *  - smoothed frame time > 22 ms  -> scale -= 0.1 (0.15 while under 30 fps)
   *  - smoothed frame time < 14 ms  -> scale += 0.1
   *  - locked to the display cadence (a 60 Hz vsync never reports <14 ms) -> slow probe
   *    upward every 4 s, backing off when a probe is followed by a drop.
   */
  update(dt: number): void {
    if (typeof dt !== 'number' || !isFinite(dt) || dt <= 0) return;
    const ms = dt * 1000;
    this.frames++;
    this.clock += Math.min(dt, 1);

    // tab switch / breakpoint / giant stall: do not let it poison the average
    if (ms > 250) {
      this.slowTime = 0;
      this.fastTime = 0;
      this.pinnedTime = 0;
      return;
    }

    if (this.frames === 1) this.emaMs = ms;
    else this.emaMs += (ms - this.emaMs) * EMA_ALPHA;

    // estimate the display cadence from the fastest intervals we see
    if (this.frames === 1) this.vsyncMs = ms;
    else if (ms < this.vsyncMs) this.vsyncMs += (ms - this.vsyncMs) * 0.25;
    else this.vsyncMs += (ms - this.vsyncMs) * 0.0015;
    this.vsyncMs = clamp(this.vsyncMs, 4, 40);

    if (this.warmup > 0) { this.warmup -= dt; return; }

    const p = this.preset;
    if (p.dynamicResolution === false) { this.slowTime = 0; this.fastTime = 0; this.pinnedTime = 0; return; }

    if (this.cooldown > 0) {
      this.cooldown -= dt;
      this.slowTime = 0;
      this.fastTime = 0;
      this.pinnedTime = 0;
      return;
    }

    const locked = this.emaMs <= this.vsyncMs * CAPPED_TOL;   // no missed frames at the refresh cap

    if (this.emaMs > DROP_MS) {
      this.slowTime += dt;
      this.fastTime = Math.max(0, this.fastTime - dt);
      this.pinnedTime = 0;
    } else if (this.emaMs < RAISE_MS) {
      this.fastTime += dt;
      this.slowTime = Math.max(0, this.slowTime - dt);
      this.pinnedTime += dt;
    } else if (locked) {
      this.pinnedTime += dt;
      this.slowTime = Math.max(0, this.slowTime - dt * 0.5);
      this.fastTime = Math.max(0, this.fastTime - dt * 0.5);
    } else {
      this.slowTime = Math.max(0, this.slowTime - dt * 0.5);
      this.fastTime = Math.max(0, this.fastTime - dt * 0.5);
      this.pinnedTime = 0;
    }

    if (this.slowTime >= DROP_HOLD) {
      const step = this.emaMs > DROP_BAD_MS ? DROP_STEP_BAD : DROP_STEP;
      this.setScale(this.targetScale - step, DROP_COOLDOWN, false);
      return;
    }
    if (this.fastTime >= RAISE_HOLD) {
      this.setScale(this.targetScale + RAISE_STEP, RAISE_COOLDOWN, true);
      return;
    }
    if (locked && this.pinnedTime >= this.probeHold) {
      this.setScale(this.targetScale + RAISE_STEP, RAISE_COOLDOWN, true);
    }
  }

  /** Move the render scale onto the quantised grid, clamp it, and push it to the GPU. */
  private setScale(next: number, cooldown: number, raise: boolean): void {
    const p = this.preset;
    const lo = Math.min(num(p.minScale, 0.5), num(p.maxScale, 1));
    const hi = Math.max(num(p.minScale, 0.5), num(p.maxScale, 1));
    let s = Math.round(clamp(next, lo, hi) / SCALE_GRID) * SCALE_GRID;
    s = clamp(s, lo, hi);

    this.slowTime = 0;
    this.fastTime = 0;
    this.pinnedTime = 0;
    this.cooldown = Math.max(this.cooldown, cooldown);

    if (Math.abs(s - this.targetScale) < 1e-4) return;

    if (raise) {
      this.lastRaiseClock = this.clock;
    } else if (this.clock - this.lastRaiseClock < 6) {
      // dropping right after a raise means the probe was wrong: wait longer next time
      this.probeHold = Math.min(MAX_PROBE_HOLD, Math.max(PROBE_HOLD, this.probeHold * 2));
    } else {
      this.probeHold = PROBE_HOLD;
    }

    this.targetScale = s;
    try { this.applyScale(); } catch { /* never let quality scaling break the frame */ }
  }

  /** Re-apply everything after the parent changed the canvas size or pixel ratio. */
  resync(): void {
    try { this.applyScale(true); } catch { /* ignore */ }
  }

  get scale(): number {
    return this.appliedScale > 0 ? this.appliedScale : this.targetScale;
  }

  get fps(): number {
    return this.emaMs > 0 ? 1000 / this.emaMs : 0;
  }

  /** Effective pixel ratio currently on the renderer. */
  get pixelRatio(): number {
    return this.appliedPr > 0 ? this.appliedPr : this.baseDpr;
  }

  /**
   * True when at least one fullscreen post effect is still enabled. When it is false
   * the parent can render straight to the canvas and skip the composer round trip.
   */
  get usePost(): boolean {
    return this.preset.bloom !== false || this.preset.smaa !== false;
  }

  stats(): { device: DeviceClass; preset: string; scale: number; fps: number; drawMs: number } {
    return {
      device: this.device,
      preset: this.preset.name,
      scale: Math.round(this.scale * 1000) / 1000,
      fps: Math.round(this.fps * 10) / 10,
      // smoothed frame interval: the CPU+GPU cost of one frame as observed at the
      // requestAnimationFrame cadence (there is no GPU timer without EXT_disjoint_timer_query)
      drawMs: Math.round(this.emaMs * 100) / 100,
    };
  }

  /** Drop the resize listener. Call before discarding the manager. */
  dispose(): void {
    const w: any = typeof window !== 'undefined' ? window : null;
    if (this.resizeHandler && w && typeof w.removeEventListener === 'function') {
      try { w.removeEventListener('resize', this.resizeHandler); } catch { /* ignore */ }
    }
    this.resizeHandler = null;
  }

  // ------------------------------------------------------------------ helpers

  private deviceDpr(): number {
    const w: any = typeof window !== 'undefined' ? window : null;
    const d = w ? num(w.devicePixelRatio, 1) : 1;
    return d > 0 ? d : 1;
  }

  /** Logical (CSS pixel) viewport, matching what main.ts passes to setSize(). */
  private viewport(r: any): { w: number; h: number } {
    const w: any = typeof window !== 'undefined' ? window : null;
    let lw = w ? num(w.innerWidth, 0) : 0;
    let lh = w ? num(w.innerHeight, 0) : 0;
    const el: any = r && r.domElement;
    if ((lw <= 0 || lh <= 0) && el && num(el.width, 0) > 0 && num(el.height, 0) > 0) {
      const pr = r && typeof r.getPixelRatio === 'function' ? num(r.getPixelRatio(), 1) : 1;
      lw = num(el.width, 0) / (pr > 0 ? pr : 1);
      lh = num(el.height, 0) / (pr > 0 ? pr : 1);
    }
    return { w: Math.round(lw), h: Math.round(lh) };
  }

  /** Lights we may adjust: the explicit list, else any shadow-casting light in the scene. */
  private collectLights(): THREE.Light[] {
    if (this.lights) return this.lights;
    const out: THREE.Light[] = [];
    const given = this.t.shadowLights;
    if (Array.isArray(given)) {
      for (let i = 0; i < given.length; i++) {
        const l: any = given[i];
        if (l && l.isLight === true && l.shadow) out.push(l as THREE.Light);
      }
    }
    const scene: any = this.t.scene;
    if (out.length === 0 && scene && typeof scene.traverse === 'function') {
      scene.traverse((o: any) => {
        if (o && o.isLight === true && o.shadow && o.castShadow === true) out.push(o as THREE.Light);
      });
    }
    this.lights = out;
    return out;
  }

  /** Every texture reachable from the explicit lists and/or the scene graph. */
  private collectTextures(): THREE.Texture[] {
    const seen = new Set<any>();
    const out: any[] = [];
    const add = (t: any) => {
      if (t && t.isTexture === true && !seen.has(t)) { seen.add(t); out.push(t); }
    };
    const addMaterial = (m: any) => {
      if (!m || typeof m !== 'object') return;
      if (Array.isArray(m)) { for (let i = 0; i < m.length; i++) addMaterial(m[i]); return; }
      for (let i = 0; i < TEXTURE_SLOTS.length; i++) add(m[TEXTURE_SLOTS[i]]);
    };

    if (Array.isArray(this.t.textures)) {
      for (let i = 0; i < this.t.textures.length; i++) add(this.t.textures[i]);
    }
    if (Array.isArray(this.t.materials)) addMaterial(this.t.materials);

    const scene: any = this.t.scene;
    if (scene && typeof scene.traverse === 'function') {
      scene.traverse((o: any) => {
        if (o && o.isMesh === true && o.material) addMaterial(o.material);
      });
      if (scene.background && scene.background.isTexture === true) add(scene.background);
      if (scene.environment && scene.environment.isTexture === true) add(scene.environment);
    }
    return out as THREE.Texture[];
  }

  private attachResize(): void {
    if (this.opts.trackResize === false) return;
    const w: any = typeof window !== 'undefined' ? window : null;
    if (!w || typeof w.addEventListener !== 'function') return;
    const handler = () => {
      if (this.resyncQueued) return;
      this.resyncQueued = true;
      const run = () => {
        this.resyncQueued = false;
        try { this.applyScale(true); } catch { /* ignore */ }
      };
      // run after every other resize listener (main.ts re-syncs the composer itself)
      try {
        if (typeof w.requestAnimationFrame === 'function') w.requestAnimationFrame(() => run());
        else setTimeout(run, 0);
      } catch {
        run();
      }
    };
    this.resizeHandler = handler;
    try { w.addEventListener('resize', handler, { passive: true } as any); }
    catch { try { w.addEventListener('resize', handler); } catch { /* ignore */ } }
  }
}
