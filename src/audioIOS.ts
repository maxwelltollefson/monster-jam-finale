/**
 * iOS / mobile Web Audio unlock gate.
 *
 * The rules this module enforces (all of them are things iOS Safari actually requires):
 *
 *  1. No `new AudioContext()` before a user gesture. A context constructed at boot stays
 *     `suspended` for the life of the page on iOS, no matter how many times you call
 *     resume() later from a gesture — so the context is created *inside* the gesture
 *     handler, lazily, and reused from then on.
 *  2. The gesture has to be one iOS counts as activation: `touchend` / `pointerup` / `click`
 *     / `keydown`. `pointerdown` / `touchstart` alone do NOT hand back audio permission on
 *     iOS. (They are wired for *detection* only — they never resume.)
 *  3. Inside the same handler we `play()` a buffer of silence. Creating + resuming the
 *     context is not enough on iOS: the hardware output path is only opened by an actual
 *     playback start on a source node inside the gesture.
 *  4. The listeners are on `document` in the **capture** phase, so the unlock runs before the
 *     app's own click handler for the same event — the audio graph built by that handler is
 *     then already pointed at a running context.
 *  5. `visibilitychange` / `focus` / `pageshow` re-check the state and resume, because iOS
 *     suspends the context when the tab is backgrounded, on a phone call, or when the
 *     ring/silent switch is flipped — the latter reports the non-standard state
 *     `'interrupted'`, which is treated here like any other non-running state, so the next
 *     touch drives a fresh resume + silent-buffer play.
 *  6. `navigator.audioSession.type = 'playback'` (Safari 17+) is set when available, which is
 *     the only way to keep Web Audio audible with the hardware mute switch on.
 *
 * Everything in here is verifiable headlessly except the iOS hardware bits: the module
 * records `attempts`, `gestures`, `createdInGesture` and the live context state so a test
 * can assert "no context exists before the gesture, a context exists after it".
 */

/** Events iOS treats as a user activation that can start audio. */
export const GESTURE_UNLOCK_EVENTS = ['touchend', 'pointerup', 'click', 'keydown'] as const;

/** Events that prove a touch happened but cannot unlock audio — tracked for debugging only. */
export const GESTURE_HINT_EVENTS = ['touchstart', 'pointerdown'] as const;

export interface UnlockHost {
  /** Build the audio graph on the (already created) context. Called exactly once. */
  build?: (ctx: AudioContext) => void;
  /** The context reached 'running' — first time, or recovered after an interruption. */
  onRunning?: () => void;
  /** The context stopped running (suspend / interrupted / iOS call). */
  onStopped?: () => void;
}

export interface UnlockDebug {
  /** Raw AudioContext state, or 'none' when no context has been created yet. */
  state: string;
  /** True once the context has been observed running at least once. */
  everRunning: boolean;
  runningNow: boolean;
  /** Number of unlock attempts (gesture or programmatic). */
  attempts: number;
  /** Gesture event types seen so far, most recent last (capped at 24). */
  gestures: string[];
  /** True if the context was constructed inside a gesture handler (must always be true). */
  createdInGesture: boolean;
  /** How the last unlock attempt was triggered. */
  lastReason: string;
  sampleRate: number;
  baseLatency: number;
  hardwareUnlocked: boolean;
  hardwareSession: string;
}

const HINT_ID = 'audioTapHint';

export class AudioUnlock {
  ctx: AudioContext | null = null;
  /** Graph built flag — see build(). */
  built = false;
  /** True while the context is observed 'running'. */
  running = false;
  everRunning = false;
  attempts = 0;
  createdInGesture = false;
  lastReason = 'none';
  hardwareUnlocked = false;
  hardwareSession = 'audio-session' in (globalThis as any).navigator ? 'available' : 'n/a';
  gestures: string[] = [];

  private host: UnlockHost;
  private installed = false;
  private gestureDepth = 0;
  private lastGestureAt = -1e9;
  private lastAttemptAt = -1e9;
  private lastEvent: Event | null = null;
  private silentBuf: AudioBuffer | null = null;
  private hint: HTMLElement | null = null;
  private hintShown = false;
  private pollTimer: any = null;
  private resumePending = false;
  /** True once a silent buffer has been started inside a gesture (opened the hardware path). */
  private silentPlayed = false;

  constructor(host: UnlockHost = {}) {
    this.host = host;
  }

  // ------------------------------------------------------------------ wiring ---

  /** Attach the document-level listeners. Idempotent, and safe to call at import time. */
  install(): void {
    if (this.installed) return;
    if (typeof document === 'undefined') return;
    this.installed = true;

    const onGesture = (ev: Event) => this.onGesture(ev.type, ev);
    // document (capture) sees the event before any app handler for the same event runs.
    for (const t of GESTURE_UNLOCK_EVENTS) {
      document.addEventListener(t, onGesture, { capture: true, passive: true } as AddEventListenerOptions);
    }
    for (const t of GESTURE_HINT_EVENTS) {
      document.addEventListener(t, (ev: Event) => this.noteGesture(ev.type, ev), { capture: true, passive: true } as AddEventListenerOptions);
    }
    // window as a backstop for events dispatched straight at window (keyboard, synthetic tests).
    for (const t of GESTURE_UNLOCK_EVENTS) {
      window.addEventListener(t, onGesture, { capture: true, passive: true } as AddEventListenerOptions);
    }

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') return;
      this.recheck('visibility');
    });
    window.addEventListener('focus', () => this.recheck('focus'));
    window.addEventListener('pageshow', () => this.recheck('pageshow'));

    // Show the pill straight away: at boot the context does not exist yet, so sound is off and
    // the player needs to know a tap is what turns it on.
    this.updateHint();
  }

  private noteGesture(type: string, ev: Event | null): void {
    this.lastGestureAt = performance.now();
    if (ev && ev === this.lastEvent) return; // one tap emits touchstart+pointerdown+touchend+click
    this.lastEvent = ev;
    if (this.gestures.length > 24) this.gestures.shift();
    this.gestures.push(type);
  }

  private onGesture(type: string, ev: Event): void {
    this.noteGesture(type, ev);
    this.gestureDepth++;
    try {
      // 90 ms is longer than one tap's event fan-out (touchstart → touchend → click) but
      // short enough that a stale tap can never resume a later surprise suspension.
      if (performance.now() - this.lastAttemptAt < 90 && this.ctx) return;
      this.lastAttemptAt = performance.now();
      this.unlock(type, true);
    } finally {
      this.gestureDepth--;
    }
  }

  /** True while we are inside a real gesture handler (or within 1 s of one). */
  canCreate(): boolean {
    return this.gestureDepth > 0 || performance.now() - this.lastGestureAt < 1000;
  }

  // ----------------------------------------------------------------- context ---

  /**
   * The one and only place an AudioContext is constructed. Refuses to create one outside a
   * gesture: an iOS context born at boot is dead for the lifetime of the page.
   */
  ensure(): AudioContext | null {
    if (this.ctx) return this.ctx;
    if (typeof window === 'undefined') return null;
    const Ctor: any = (window as any).AudioContext || (window as any).webkitAudioContext;
    if (!Ctor) return null;
    const inGesture = this.canCreate();
    if (!inGesture) return null; // never create early — that is the original iOS bug
    let ctx: AudioContext | null = null;
    try {
      // No `sampleRate` override: iOS ignores/refuses rates it cannot match to hardware.
      ctx = new Ctor({ latencyHint: 'interactive' });
    } catch {
      try { ctx = new Ctor(); } catch { return null; }
    }
    if (!ctx) return null;
    this.ctx = ctx;
    this.createdInGesture = this.gestureDepth > 0;
    this.optOutOfMuteSwitch();
    try {
      (ctx as any).onstatechange = () => this.syncState();
    } catch { /* ignore */ }
    if (!this.built) {
      this.built = true;
      try { this.host.build?.(ctx); } catch (e) { console.warn('[audio] graph build failed', e); }
    }
    this.syncState();
    return ctx;
  }

  /**
   * Safari 17+: without this, Web Audio is silenced by the hardware ring/silent switch and the
   * game looks broken on a muted phone. Feature-detected, never throws.
   */
  private optOutOfMuteSwitch(): void {
    try {
      const nav: any = navigator;
      if (nav && nav.audioSession) {
        nav.audioSession.type = 'playback';
        this.hardwareSession = String(nav.audioSession.type);
      }
    } catch { /* ignore */ }
  }

  /** Play a buffer of silence — the only thing that actually opens the iOS output path. */
  private hardwareUnlock(ctx: AudioContext): void {
    try {
      if (!this.silentBuf) {
        const sr = ctx.sampleRate || 44100;
        // 1 frame is enough for the unlock; 64 frames is the value Safari's own docs use.
        this.silentBuf = ctx.createBuffer(1, 64, sr);
      }
      const src = ctx.createBufferSource();
      src.buffer = this.silentBuf;
      src.connect(ctx.destination);
      src.onended = () => { try { src.disconnect(); } catch { /* ignore */ } };
      src.start(0);
      this.hardwareUnlocked = true;
    } catch { /* ignore */ }
  }

  /**
   * Unlock / resume. Must be called from a gesture handler when no context exists yet;
   * once a context exists it is safe to call from anywhere (e.g. a visibility change).
   * @param reason label for the debug record
   * @param fromGesture true when called synchronously from a gesture listener
   */
  unlock(reason = 'programmatic', fromGesture = false): boolean {
    this.attempts++;
    this.lastReason = reason;
    const existed = this.ctx !== null;
    // Creating the context is only legal from a gesture; syncing it afterwards is not.
    const ctx = existed ? this.ctx : (fromGesture || this.canCreate() ? this.ensure() : null);
    if (!ctx) { this.updateHint(); return false; }

    // The silent buffer is played on the FIRST gesture even when a freshly created context
    // already reports 'running': on iOS the hardware output path is only opened by an actual
    // playback start inside the gesture, so a context that merely says 'running' can still be
    // silent until a source has been started in the handler.
    if (!this.silentPlayed || ctx.state !== 'running') {
      // Order matters on iOS: start a real source inside the gesture, THEN resume.
      this.hardwareUnlock(ctx);
      this.silentPlayed = true;
    }

    if (ctx.state !== 'running') {
      try {
        const p: any = (ctx as any).resume?.();
        if (p && typeof p.then === 'function') {
          this.resumePending = true;
          p.then(() => { this.resumePending = false; this.syncState(); })
            .catch(() => { this.resumePending = false; });
        }
      } catch { /* ignore */ }
    }
    this.syncState();
    return ctx.state === 'running';
  }

  /** Cheap: resume only if a context already exists (visibility/focus/pageshow path). */
  recheck(reason: string): void {
    if (!this.ctx) return;
    if (this.ctx.state === 'running') { this.syncState(); return; }
    this.unlock(reason, false);
  }

  /** Bring the running flag, hint visibility and host callbacks in line with ctx.state. */
  syncState(): void {
    const state = this.ctx ? this.ctx.state : 'none';
    const isRunning = state === 'running';
    if (isRunning) {
      if (!this.running) {
        this.running = true;
        this.everRunning = true;
        try { this.host.onRunning?.(); } catch { /* ignore */ }
      }
    } else if (this.running || !this.everRunning) {
      const was = this.running;
      this.running = false;
      if (was) { try { this.host.onStopped?.(); } catch { /* ignore */ } }
    }
    this.updateHint(state);
  }

  // -------------------------------------------------------------------- hint ---

  /** A tiny "TAP TO ENABLE SOUND" pill, shown only while the context is not running. */
  private updateHint(state?: string): void {
    const s = state ?? (this.ctx ? this.ctx.state : 'none');
    const want = s !== 'running';
    // Before <body> exists there is nowhere to put the pill: leave the state alone so the next
    // call (after the DOM is there) still creates and shows it.
    if (typeof document === 'undefined' || !document.body) return;
    if (want === this.hintShown) return;
    this.hintShown = want;

    if (!this.hint) {
      const el = document.createElement('div');
      el.id = HINT_ID;
      el.textContent = 'TAP TO ENABLE SOUND';
      el.setAttribute('role', 'status');
      el.style.cssText = [
        'position:fixed', 'left:50%', 'bottom:calc(14px + env(safe-area-inset-bottom, 0px))',
        'transform:translateX(-50%)', 'padding:7px 14px', 'border-radius:999px',
        'background:rgba(8,10,14,0.62)', 'border:1px solid rgba(255,255,255,0.22)',
        'color:#f4f6fa', 'font:600 11px/1.2 system-ui,-apple-system,Segoe UI,sans-serif',
        'letter-spacing:0.12em', 'white-space:nowrap', 'pointer-events:none',
        'z-index:9999', 'transition:opacity 160ms linear', 'opacity:0',
        'backdrop-filter:blur(6px)', '-webkit-backdrop-filter:blur(6px)',
        'text-shadow:0 1px 2px rgba(0,0,0,0.6)',
      ].join(';');
      try { document.body?.appendChild(el); } catch { return; }
      this.hint = el;
      // The pill is decorative: it must never take a tap away from the game.
      el.style.pointerEvents = 'none';
    }
    this.hint.style.opacity = want ? '1' : '0';
    if (want && this.pollTimer == null) this.startPoll();
    if (!want && this.pollTimer != null) { this.stopPoll(); }
  }

  /**
   * A slow state poll only while the context is not running: on iOS the statechange event is
   * not always delivered after a phone call / mute-switch flip, but the property is correct.
   */
  private startPoll(): void {
    if (this.pollTimer != null) return;
    this.pollTimer = setInterval(() => {
      if (!this.ctx) return;
      const st = this.ctx.state;
      if (st === 'running') { this.syncState(); return; }
      this.updateHint(st);
      // 'interrupted' (iOS) is repaired like 'suspended' but only on the next tap, never
      // by a timer: a resume outside a gesture is ignored on iOS and can wedge Safari.
    }, 500);
  }

  private stopPoll(): void {
    if (this.pollTimer == null) return;
    try { clearInterval(this.pollTimer); } catch { /* ignore */ }
    this.pollTimer = null;
  }

  // ------------------------------------------------------------------- debug ---

  debug(): UnlockDebug {
    const ctx = this.ctx;
    return {
      state: ctx ? ctx.state : 'none',
      everRunning: this.everRunning,
      runningNow: this.running,
      attempts: this.attempts,
      gestures: this.gestures.slice(),
      createdInGesture: this.createdInGesture,
      lastReason: this.lastReason,
      sampleRate: ctx ? ctx.sampleRate : 0,
      baseLatency: ctx ? ((ctx as any).baseLatency || 0) : 0,
      hardwareUnlocked: this.hardwareUnlocked,
      hardwareSession: this.hardwareSession,
    };
  }
}
