import * as THREE from 'three';

/**
 * Boot progress heartbeat — the contract between the boot in src/main.ts and the pre-module
 * watchdog inline in index.html.
 *
 * Why this file exists: the watchdog used to be a FIXED 15 s wall clock ("window.__MJ never
 * appeared in 15 s -> show the RETRY banner"). That is a race against the network and the
 * device, not a health check: a cold iPhone had to fetch and decode ~100 MB of GLBs, 2k
 * textures and the Jolt wasm, and when that took 16 s the player was told "the game did not
 * start (last step: loading wreck models…)" while the boot was in fact still working — and
 * pressing RETRY worked, because by then everything was in the HTTP cache.
 *
 * The watchdog is now a HEARTBEAT: it only fires when nothing has reported progress for
 * STALL_MS *and* the main thread was idle for that time (a blocked main thread is work being
 * done, not a hang — see the `busy` credit in index.html). Every boot stage calls bootStage(),
 * and so does every asset that finishes loading (installBootHeartbeat wraps three's
 * DefaultLoadingManager, which every GLTFLoader / TextureLoader in the game reports to), so a
 * slow boot keeps the watchdog fed while a dead one (a fetch that never settles, a wasm that
 * never instantiates) still raises the banner with the stage it died in.
 *
 * A finished asset is not the only evidence, though: a GLB that is still STREAMING reports
 * nothing until it lands, and `itemEnd` per asset left a phone with 20+ seconds of silence whose
 * last label was whichever small prop finished first ("boot stalled: no progress for 15 s while at
 * \"loaded track/trenchbox.glb\"" — the truck body and the prop GLBs were still coming in).
 * installBootHeartbeat therefore also beats on FileLoader's streamed chunks (see noteBytes), and
 * every stage that reports nothing of its own is instrumented where it lives (src/main.ts).
 */

/** [ms since this module was evaluated, stage label] */
export type BootStageEntry = [number, string];

const startedAt = (typeof performance !== 'undefined' ? performance.now() : 0);
const stages: BootStageEntry[] = [];
const MAX_STAGES = 400;   // the whole boot timeline survives for __MJ.boot() / the checks
/** Assets handed to the loading manager and not back yet (see installBootHeartbeat). */
const pending = new Set<string>();
let lastStageAt = 0;
let lastStageName = '';

// ---- bytes actually arriving (see noteBytes) ------------------------------------------------
const bytesByUrl = new Map<string, number>();
let bytesTotal = 0;
let lastByteAt = 0;
let lastByteBeatAt = 0;

/** ms since the boot module started (the watchdog's clock starts earlier, at page parse). */
export function bootElapsed(): number {
  return Math.round((typeof performance !== 'undefined' ? performance.now() : 0) - startedAt);
}

/** The inline watchdog from index.html (null on a stale cached page without it). */
function guard(): { progress?: (name: string) => void } | null {
  if (typeof window === 'undefined') return null;
  const g = (window as any).__MJBOOT;
  return g && typeof g === 'object' ? g : null;
}

/**
 * Report that the boot reached (or is working on) `name`. Two effects, both important:
 *   - the watchdog resets its stall clock (this is the fix for the false "boot too long");
 *   - the stage list is kept for the failure text and for the probes (`__MJ.bootStages()`),
 *     so a REAL failure names the stage it died in and how long nothing moved.
 * Cheap enough to call per asset: it only pushes a pair and calls one function.
 */
export function bootStage(name: string): void {
  const now = typeof performance !== 'undefined' ? performance.now() : 0;
  const at = Math.round(now - startedAt);
  const label = String(name == null ? '' : name).slice(0, 90);
  if (label) {
    stages.push([at, label]);
    if (stages.length > MAX_STAGES) stages.shift();
    lastStageName = label;
  }
  lastStageAt = Math.round(now);
  const g = guard();
  if (g && typeof g.progress === 'function') {
    try { g.progress(label || 'working'); } catch { /* the watchdog is not the game */ }
  }
}

/**
 * Move the SPLASH's own bar (#bootBar / #bootTxt) from outside main.ts.
 *
 * The boot's `progress()` writes the bar and beats the watchdog in one call, but the two biggest
 * downloads of the boot — the track's paint atlas (src/trackDecals.ts) and the track's own dirt /
 * apron maps (src/trackTerrain.ts) — are started by the arena, which has no business knowing
 * about the DOM. They call this instead, so the splash keeps telling the truth while they
 * stream: the label names the asset, the bar moves with the bytes, and the watchdog gets a HARD
 * beat (real bytes landed, not a ticker — a stalled request still banners at STALL_MS).
 *
 * Callers pass the same 0..100 scale `progress()` uses, so the bar never jumps backwards.
 */
export function bootBar(pct: number, label: string): void {
  const want = Math.max(0, Math.min(100, Math.round(pct)));
  // MONOTONIC: several systems write the bar (the boot's own stage sequence and the texture
  // streams that report into it), so the one rule that keeps it honest is that it never goes
  // backwards. A late write from a download that started when the boot was at 24 % cannot pull
  // the bar back from 80 %.
  const p = Math.max(barPct, want);
  barPct = p;
  if (typeof document !== 'undefined') {
    const bar = document.getElementById('bootBar');
    if (bar) (bar as HTMLElement).style.width = `${p}%`;
    const txt = document.getElementById('bootTxt');
    if (txt && label && txt.textContent !== label) txt.textContent = label;
  }
  if (label && label !== lastBarLabel) {
    lastBarLabel = label;
    bootStage(label);
  }
}
let barPct = 0;
let stagePct = 0;
let lastBarLabel = '';

/** Where the splash's bar currently is (0..100) — what a streaming download maps its bytes onto. */
export function bootBarPct(): number {
  return barPct;
}

/**
 * A stage of the boot's own sequence (main.ts `progress()`): 8 %, 24 %, 56 % … The stage percent
 * is remembered separately from the bar because the streaming downloads map their byte progress
 * onto a window that STARTS at the boot's current stage (`bootStageBase`). Without that
 * separation a stream that read the bar back would chase its own last write and creep past the
 * stage it belongs to.
 */
export function bootStagePct(pct: number, label: string): void {
  stagePct = Math.max(stagePct, Math.max(0, Math.min(100, Math.round(pct))));
  bootBar(stagePct, label);
}

/** The boot's own stage percent — where a streaming download's progress window starts. */
export function bootStageBase(): number {
  return stagePct;
}

/**
 * Bytes of ONE streamed download arriving: the soft "a request is in flight" beat (rate limited
 * to 1/s) plus the running total that `bootState().bytes` reports. A request that never sends a
 * byte buys nothing here, so a hung fetch is still a stall.
 */
export function bootBytes(url: string, loaded: number): void {
  noteBytes(url, loaded);
}

/** Last reported stage, its age and the whole list — read by the probes. */
export function bootState(): {
  elapsedMs: number; sinceStageMs: number; stage: string; pending: number;
  bytes: number; lastByteAgoMs: number; stages: BootStageEntry[];
} {
  const now = typeof performance !== 'undefined' ? performance.now() : 0;
  return {
    elapsedMs: Math.round(now - startedAt),
    sinceStageMs: lastStageAt ? Math.round(now - lastStageAt) : -1,
    stage: lastStageName,
    pending: pending.size,
    bytes: bytesTotal,
    lastByteAgoMs: lastByteAt ? Math.round(now - lastByteAt) : -1,
    stages: stages.slice(),
  };
}

/** base name of a url, short enough for a stage label. */
function shortName(url: string): string {
  const s = String(url || '');
  const cut = s.indexOf('?');
  const clean = cut >= 0 ? s.slice(0, cut) : s;
  const parts = clean.split('/');
  const last = parts[parts.length - 1] || clean;
  const parent = parts.length > 1 ? parts[parts.length - 2] : '';
  // assets are grouped by folder (`crush-taxi/taxi.glb`), so keep the folder for context
  return (parent && /^[a-z0-9_.-]+$/i.test(parent) && parent !== 'assets' ? `${parent}/${last}` : last).slice(0, 60);
}

/**
 * Bytes on the wire are progress. three's loading manager only beats in `itemEnd`, so a GLB that
 * is still streaming reports NOTHING until it lands: a 3 MB body GLB on a cold phone link is 15+
 * seconds of silence whose last label is whatever small asset happened to finish before it —
 * "loaded track/trenchbox.glb" is what the player saw while the truck body was downloading.
 * FileLoader streams with fetch and fires a ProgressEvent per chunk, so its onProgress is a real
 * beat per chunk received. SOFT on purpose: bytes arriving says "a request is in flight" (the
 * watchdog's 45 s ceiling), and a request that never sends a byte buys nothing, so a hung
 * download still banners at STALL_MS. Rate limited to one beat a second.
 */
function noteBytes(url: string, loaded: number): void {
  const now = typeof performance !== 'undefined' ? performance.now() : 0;
  const key = shortName(url);
  const prev = bytesByUrl.get(key) || 0;
  if (loaded > prev) {
    bytesByUrl.set(key, loaded);
    bytesTotal += loaded - prev;
  }
  lastByteAt = now;
  if (now - lastByteBeatAt >= 1000) {
    lastByteBeatAt = now;
    bootSoftBeat();
  }
}

/**
 * Feed the watchdog from three's DefaultLoadingManager: every texture, GLB and buffer the game
 * loads through GLTFLoader / TextureLoader / FileLoader reports itemEnd() here, so the stall
 * clock resets once per finished asset — without touching a single loader call site. The
 * pending set is the honest "something is still in flight" signal for the probes.
 */
export function installBootHeartbeat(): void {
  try {
    const mgr: any = THREE.DefaultLoadingManager as any;
    if (!mgr || mgr.__mjBootHooked === true) return;
    mgr.__mjBootHooked = true;
    const prevStart = typeof mgr.itemStart === 'function' ? mgr.itemStart.bind(mgr) : null;
    const prevEnd = typeof mgr.itemEnd === 'function' ? mgr.itemEnd.bind(mgr) : null;
    const prevError = typeof mgr.itemError === 'function' ? mgr.itemError.bind(mgr) : null;
    mgr.itemStart = (url: string) => {
      pending.add(String(url));
      return prevStart ? prevStart(url) : undefined;
    };
    mgr.itemEnd = (url: string) => {
      pending.delete(String(url));
      bootStage(`loaded ${shortName(url)}`);
      return prevEnd ? prevEnd(url) : undefined;
    };
    mgr.itemError = (url: string) => {
      pending.delete(String(url));
      bootStage(`failed ${shortName(url)}`);
      return prevError ? prevError(url) : undefined;
    };
    // ...and the in-flight half of it: a chunk of a download is progress too (see noteBytes).
    // GLTFLoader / FileLoader requests pass the caller's onProgress straight through to the
    // streaming fetch, and the game never passes one, so this wraps every GLB / .bin / .gltf
    // download in the boot without a single loader call site changing.
    const FL: any = (THREE as any).FileLoader ? (THREE as any).FileLoader.prototype : null;
    if (FL && typeof FL.load === 'function' && FL.__mjBootBytes !== true) {
      FL.__mjBootBytes = true;
      const prevLoad = FL.load;
      FL.load = function (this: any, url: string, onLoad?: any, onProgress?: any, onError?: any) {
        const beat = function (ev: any) {
          try {
            if (ev && typeof ev.loaded === 'number') noteBytes(String(url || ''), ev.loaded);
          } catch { /* never break a load for a heartbeat */ }
          if (typeof onProgress === 'function') onProgress(ev);
        };
        return prevLoad.call(this, url, onLoad, beat, onError);
      };
    }
  } catch (e) {
    // never let instrumentation break the boot
    console.warn('[boot] loading-manager heartbeat unavailable', e);
  }
}

/**
 * A SOFT beat: "a request is in flight, nothing has finished yet". The watchdog lets a soft beat
 * hold the stall clock off for SOFT_CAP_MS (45 s) and no longer — a boot that is only sending
 * keep-alives with nothing arriving still fails, a 3 MB GLB that takes 20 s on a cold phone does
 * not. Use it around any single awaited download, never as a blanket ticker for the whole boot.
 */
export function bootSoftBeat(): void {
  const g = guard() as { progress?: (name: string, soft?: boolean) => void } | null;
  if (g && typeof g.progress === 'function') {
    try { g.progress('', true); } catch { /* the watchdog is not the game */ }
  }
}

/** Send a soft beat every `everyMs` until stop() — wraps one long awaited download. */
export function keepAlive(everyMs = 3000): { stop(): void } {
  const timer = (typeof setInterval === 'function' ? setInterval(bootSoftBeat, everyMs) : 0) as unknown as number;
  return { stop() { if (timer) clearInterval(timer); } };
}
