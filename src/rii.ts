/**
 * src/rii.ts — THE REMOTE IGNITION INTERRUPTER (the official's kill switch).
 *
 * THE REAL THING. Every Monster Jam truck carries an RII receiver (Monster Jam 101: "The truck
 * includes a receiver for a Remote Ignition Interrupter (RII). A signal can be transmitted to the
 * truck by way of a special radio, which will shut off the engine"). A safety official holds the
 * transmitter and "with the simple press of a button ... can use the RII to instantly kill the
 * truck's ignition" (Birch's Communications, who make the units). There are three switches: the
 * handheld, one in the cab the driver flips after a crash, and one on the rear of the frame that
 * the official flips on reaching the truck. The MTRA safety manual (rules 16-22) is explicit about
 * what it is and is not:
 *
 *   - "RII's must be setup so the engine will not operate unless the RII is on."
 *   - "Anytime a vehicle moves above idle speed, a qualified operator must control the RII".
 *   - "Resetting of RII after being stopped, before the RII operator or official gives you
 *      permission to start, is the same as bypassing and is subject to suspension."
 *   - "Sometimes it is prudent for the RII operator not to stop (kill) a vehicle when it is in an
 *      awkward situation and let the driver try to power out of that bad situation. This can only
 *      be done when spectators and participants are not in danger."
 *
 * And the Monster Truck FAQ on what the kill does to a moving truck: the RII "attempts to shut off
 * the engine but it doesn't stop or 'brake the truck'". So: the ignition dies, the truck COASTS,
 * and the driver still has steering and brakes. He re-fires it himself (the ESPN pit walk-through
 * of Grave Digger: "The red knob is the power -- I pull that out to start the truck").
 *
 * WHAT THIS MODULE IMPLEMENTS — the four beats of the real procedure, in order:
 *   1. THE ZONE. The truck is in the stands or out of bounds. Derived from the track's own
 *      meta.json — `bounds` (the dirt footprint) and the `stadium` superellipse the arena's bowl
 *      is built from (falls back to `stadiumFit(bounds)` when the block is absent). No per-track
 *      numbers anywhere. See RII.margins below.
 *   2. THE CALL. GRACE (1.8 s) of audible + on-screen warning — the official has his thumb on the
 *      button and the driver can still "power out of that bad situation". Get back inside and
 *      nothing happens.
 *   3. THE KILL. The engine dies through the SAME path a stall takes (`DamageModel.killed` ->
 *      `effects.stalled`, which `truck.ts` already turns into "no fuel, crank wound down, idle
 *      floor 0"), except that the damage model's own starter is pinned off so it can NEVER
 *      re-fire itself. Throttle is ignored; the truck coasts.
 *   4. THE RE-FIRE. The driver holds the starter for FIRE_HOLD (0.6 s) — keyboard F, gamepad BACK
 *      (button 8), or a press-and-hold on the notice itself (any phone). The starter cranks for
 *      CRANK (0.42 s, the damage model's own crank window) and the engine catches.
 *
 * THE RUN RULE: the run KEEPS GOING and the clock keeps running — nothing is zeroed. That is what
 * the sport does: the RII is a spectator-safety device, not a penalty (MTRA: "The RII is required
 * first to protect the spectators, second to protect the participants, and third to protect the
 * driver"), and the truck is fired back up and the run continues once the official allows it. The
 * cost to the driver is the time he loses — and the notice says so ("CLOCK STILL RUNNING") so
 * nobody can think a score was silently taken away.
 *
 * COST. The whole per-step test is two Math.pow + one Math.hypot + a few compares — no allocation,
 * no raycast, no DOM. The notice is painted on the HUD's existing refresh tick (10 Hz), and the
 * gamepad poll is throttled to every 4th step. Nothing in here touches the physics world.
 */
import { stadiumFit } from './stadium';
import type { TrackBounds, TrackStadium } from './tracks';

/** The one place every number of the RII rule lives. */
export const RII = {
  /**
   * THE MARGINS, in metres, measured the way the arena is built:
   *
   *  - `STANDS_INSET` is measured IN OFF THE BOWL LINE — the superellipse the stadium is built
   *    from (`meta.json["stadium"]`: cx/cz/a/b/n, with `margin` metres of apron between the dirt
   *    edge and the inner barrier; the importer writes margin 2.5 on every venue). Insetting the
   *    bowl line by 5.5 m therefore puts the keep-out 3.0 m inside the dirt edge on every venue
   *    that ships the stock apron, and it moves with the bowl when a future level has a different
   *    apron. 3.0 m of truck-centre clearance is where a 1.9 m wide Monster Jam truck's tyres are
   *    1.2 m off the barrier — close enough for an official to call it (measured: pinned against
   *    the barrier the truck's centre sits at bounds - 2.0 m, i.e. 1.0 m inside this line).
   *  - `OOB_INSET` is measured IN OFF THE DIRT BOUNDS: the truck's centre inside `TRUCK_REACH`
   *    (2.4 m = half wheelbase + tyre radius, the figure arena.ts's own soft boundary uses) means
   *    the truck's nose or tail has crossed the dirt edge. That is the arena's hard limit line, so
   *    this only ever fires when the truck is jammed against the barrier ("too far out").
   */
  STANDS_INSET: 5.5,
  OOB_INSET: 2.4,
  /** Seconds of warning (the official's call) before the ignition is cut. */
  GRACE: 1.8,
  /** Seconds the re-fire input must be held. Deliberate — it cannot be brushed by accident. */
  FIRE_HOLD: 0.6,
  /** Seconds the starter cranks before the engine catches (the damage model's crank window). */
  CRANK: 0.42,
  /** How far inside the line the truck must be before the RII re-arms after a kill (m). */
  REARM: 1.0,
  /**
   * HOW THE CALL IS CLEARED — measured the hard way.
   *
   * The arena's soft boundary holds a truck that rams the barrier at `bounds - 2.0 m` and throws it
   * 2-3.7 m back off the wall every couple of seconds (measured), so a truck held flat on the
   * throttle there crosses the 3.0 m keep-out line every step. Two simpler rules were tried on the
   * real sim and both failed: `warnT += dt` while inside the line (the bounces reset it — 12
   * warnings, 0 kills in 24 s of ramming) and a slow decay while out of it (still never reached
   * 1.8 s of bank). So the rule is: the call runs on WALL TIME for GRACE seconds and the verdict is
   * taken at the end of it — still within RELEASE metres of the line (or back on the ground after a
   * hop) and the ignition is cut; RELEASE metres clear and the official lets it go.
   *
   * 2.5 m off a line that already sits 3.0 m inside the dirt edge = 5.5 m from the dirt edge: a
   * driver who has genuinely taken it back out of the barrier zone, not one still bouncing on it.
   */
  RELEASE: 2.5,
  /** Height of the chassis origin above the dirt under which the truck counts as ON the ground.
   *  The origin rides 1.39 m up; 1.2 m on top of that is roughly a tyre's worth of air, so a
   *  truck flying over the corner line is never called — a landing is. */
  AIR_GATE: 1.2,
  /** HUD refresh: the notice is repainted at most this often (s), whatever the step rate is. */
  HUD_MIN_DT: 0.05,
} as const;

/** Where the truck is relative to the two keep-out lines. */
export interface RiiZone {
  /** Bowl centre + half axes + order, AT THE BOWL LINE (the superellipse the stadium is built from). */
  cx: number;
  cz: number;
  a: number;
  b: number;
  n: number;
  /** Metres between the dirt bounds and the bowl line (the apron). */
  margin: number;
  /** True when the bowl came from the level's own `stadium` block, false when it was fitted. */
  fromBlock: boolean;
  /** The dirt footprint (the arena floor). */
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  /** The keep-out superellipse: the bowl line inset by RII.STANDS_INSET. */
  A: number;
  B: number;
  /** The out-of-bounds rectangle: the dirt inset by RII.OOB_INSET. */
  oobMinX: number;
  oobMaxX: number;
  oobMinZ: number;
  oobMaxZ: number;
}

export type RiiRule = 'stands' | 'oob';
export type RiiState = 'idle' | 'warn' | 'dead' | 'crank';

/**
 * Build the keep-out from the track's own data. `bounds` is always required (the dirt footprint);
 * the `stadium` block is optional — when a venue has none, the bowl the arena would build for it
 * (`stadiumFit`, the same call src/stadium.ts makes) is the bowl line, so the rule is identical on
 * both kinds of venue.
 */
export function buildZone(bounds: TrackBounds, stadium?: TrackStadium | null): RiiZone {
  const fromBlock = !!(stadium
    && Number.isFinite(Number(stadium.a)) && Number.isFinite(Number(stadium.b))
    && Number(stadium.a) > 1 && Number(stadium.b) > 1);
  const fit = fromBlock
    ? {
        cx: Number.isFinite(Number(stadium.cx)) ? Number(stadium.cx) : (bounds.minX + bounds.maxX) / 2,
        cz: Number.isFinite(Number(stadium.cz)) ? Number(stadium.cz) : (bounds.minZ + bounds.maxZ) / 2,
        a: Number(stadium!.a), b: Number(stadium!.b),
        n: Number.isFinite(Number(stadium!.n)) && Number(stadium!.n) >= 2 ? Number(stadium!.n) : 4,
        margin: Number.isFinite(Number(stadium!.margin)) ? Number(stadium!.margin) : 2.5,
      }
    : stadiumFit(bounds as any, 2.5);
  return {
    cx: fit.cx, cz: fit.cz, a: fit.a, b: fit.b, n: fit.n, margin: fit.margin,
    fromBlock,
    minX: bounds.minX, maxX: bounds.maxX, minZ: bounds.minZ, maxZ: bounds.maxZ,
    A: Math.max(1, fit.a - RII.STANDS_INSET),
    B: Math.max(1, fit.b - RII.STANDS_INSET),
    oobMinX: bounds.minX + RII.OOB_INSET, oobMaxX: bounds.maxX - RII.OOB_INSET,
    oobMinZ: bounds.minZ + RII.OOB_INSET, oobMaxZ: bounds.maxZ - RII.OOB_INSET,
  };
}

/**
 * The dirt footprint rebuilt from the arena's own soft-boundary limit (`arena.boundary.limit` is
 * the dirt pushed in by TRUCK_REACH 2.4 m). Only used when a track's meta.json carries no bounds.
 */
export function boundsFromLimit(limit: { xMin: number; xMax: number; zMin: number; zMax: number }): TrackBounds {
  const r = RII.OOB_INSET;
  return { minX: limit.xMin - r, maxX: limit.xMax + r, minZ: limit.zMin - r, maxZ: limit.zMax + r };
}

/** What the zone test found on one step. Reused — no allocation per step. */
export interface RiiClearance {
  /** Metres inside the keep-out (positive = legal, negative = in the zone). */
  d: number;
  /** Which line governs the notice: the one CROSSED MOST RECENTLY (the shallowest violation). */
  rule: RiiRule;
  /** The two lines separately, in metres (for the probes). */
  stands: number;
  oob: number;
}

/**
 * Signed distance (m) to the keep-out superellipse, positive INSIDE.
 *
 * F(p) = ((|x-cx|/A)^n + (|z-cz|/B)^n)^(1/n) is 1 on the line and is homogeneous of degree 1, so
 * p.grad(F) = F and (1 - F)/|grad F| is a first-order signed distance — and it stays right at the
 * corners of a 20th-order bowl, where a radial estimate is wrong by tens of metres on a long
 * narrow speedway level. Cheap: three Math.pow and one hypot, no allocation.
 */
function standsClear(Z: RiiZone, x: number, z: number): number {
  const u = Math.abs(x - Z.cx) / Z.A;
  const v = Math.abs(z - Z.cz) / Z.B;
  const n = Z.n;
  const S = Math.pow(u, n) + Math.pow(v, n);
  if (!(S > 0) || !Number.isFinite(S)) return Math.min(Z.A, Z.B);   // dead centre: as far as it gets
  const F = Math.pow(S, 1 / n);
  const k = Math.pow(F, 1 - n);
  const gx = k * Math.pow(u, n - 1) / Z.A;
  const gz = k * Math.pow(v, n - 1) / Z.B;
  const g = Math.hypot(gx, gz);
  if (!(g > 1e-9) || !Number.isFinite(g)) return Math.min(Z.A, Z.B);
  const d = (1 - F) / g;
  return Number.isFinite(d) ? d : Math.min(Z.A, Z.B);
}

/** The zone test, allocation-free: write into `out` and return it. */
export function clearanceAt(Z: RiiZone, x: number, z: number, out: RiiClearance): RiiClearance {
  const stands = standsClear(Z, x, z);
  const oob = Math.min(x - Z.oobMinX, Z.oobMaxX - x, z - Z.oobMinZ, Z.oobMaxZ - z);
  out.stands = stands;
  out.oob = oob;
  out.d = stands < oob ? stands : oob;
  // The notice names the line the driver crossed LAST: while both are violated that is the
  // shallower one (he pushed the stands line first, then his tyres went over the dirt edge).
  out.rule = stands <= 0 && oob <= 0 ? (stands >= oob ? 'stands' : 'oob')
    : oob <= 0 ? 'oob'
      : 'stands';
  return out;
}

/** One physics step of input for the RII. */
export interface RiiStep {
  /** Chassis origin in world space. */
  x: number;
  y: number;
  z: number;
  /** Dirt height under the truck (m). */
  groundY: number;
  /** True when a tyre is touching the dirt. */
  contact: boolean;
  /** A freestyle / racing / skills RUN is live and this truck is the player's. False in the menu,
   *  the garage, the countdown, a replay, a net watcher, the boot. */
  active: boolean;
  /** The re-fire bind is held right now (keyboard F, pad BACK, or the notice itself). */
  hold: boolean;
  dt: number;
}

/** Live state for the probes. */
export interface RiiSnapshot {
  state: RiiState;
  killed: boolean;
  rule: RiiRule;
  /** Metres inside the keep-out (negative = in it). */
  d: number;
  stands: number;
  oob: number;
  /** Seconds of warning banked so far / seconds of hold banked so far. */
  warnT: number;
  holdT: number;
  /** Grace remaining before the kill, seconds (0 when not warning). */
  graceLeft: number;
  /** True once the truck has been back inside the keep-out (a new warning can start). */
  armed: boolean;
  /** Cumulative counters — the probes read these. */
  warns: number;
  kills: number;
  refires: number;
  /** True when the zone is built (a track with bounds). */
  ready: boolean;
  /** The two keep-out lines, for the report. */
  zone: RiiZone | null;
}

// ------------------------------------------------------------------- the machine

export class Rii {
  zone: RiiZone | null = null;
  state: RiiState = 'idle';
  warnT = 0;
  holdT = 0;
  crankT = 0;
  rule: RiiRule = 'stands';
  armed = true;
  warns = 0;
  kills = 0;
  refires = 0;

  /** Per-step event bits the caller drains (`takeEvents`): a cue for the audio. */
  private ev = 0;

  private clear: RiiClearance = { d: 0, rule: 'stands', stands: 0, oob: 0 };

  setZone(z: RiiZone | null): void { this.zone = z; this.reset(); }

  /** A new run / a respawn / the menu: everything back to armed and idle. */
  reset(): void {
    this.state = 'idle';
    this.warnT = 0; this.holdT = 0; this.crankT = 0;
    this.armed = true;
    this.ev = 0;
  }

  /** True while the ignition is cut and the driver has NOT re-fired: the truck is dead. */
  get killed(): boolean { return this.state === 'dead'; }

  /** True while the driver's throttle must be ignored (dead, or the starter is still cranking). */
  get cutsThrottle(): boolean { return this.state === 'dead' || this.state === 'crank'; }

  /** 1 = a warning started, 2 = the ignition was cut, 4 = the starter is cranking. */
  takeEvents(): number { const e = this.ev; this.ev = 0; return e; }

  /** One fixed physics step. Call AFTER the damage model's step; the caller copies `killed` back. */
  step(s: RiiStep): RiiState {
    const Z = this.zone;
    if (!Z) return this.state;
    const dt = s.dt;

    // ---- never outside a run: menu, garage, previews, countdown, replay, the boot ----
    if (!s.active) {
      if (this.state !== 'idle' || this.warnT > 0 || this.holdT > 0) this.reset();
      return this.state;
    }

    // ---- the starter: the engine is catching, the player gets his pedals back at the end ----
    if (this.state === 'crank') {
      this.crankT -= dt;
      if (this.crankT <= 0) { this.crankT = 0; this.state = 'idle'; }
      return this.state;
    }

    // ---- DEAD: nothing but the driver's own hand on the starter brings it back ----
    if (this.state === 'dead') {
      this.holdT = s.hold ? this.holdT + dt : 0;
      if (this.holdT >= RII.FIRE_HOLD) {
        this.holdT = 0;
        this.state = 'crank';
        this.crankT = RII.CRANK;
        this.warnT = 0;
        this.armed = false;          // must be back inside the line before the RII re-arms
        this.refires++;
        this.ev |= 4;
      }
      return this.state;
    }

    // ---- idle / warn: the zone test ----
    const c = clearanceAt(Z, s.x, s.z, this.clear);
    this.rule = c.rule;
    // On the ground means a tyre on the dirt, or the chassis within a tyre's worth of air of it:
    // a truck flying over the corner line is not "in the stands", a truck that lands there is.
    const onGround = s.contact || (s.y - s.groundY) < RII.AIR_GATE + 1.39;

    if (!this.armed) {
      if (c.d > RII.REARM) this.armed = true;
      else { this.warnT = 0; this.state = 'idle'; return this.state; }
    }

    if (c.d <= 0 && onGround) {
      // THE CALL. The official has his thumb on the button: GRACE seconds of warning, then the
      // verdict (below).
      if (this.state === 'idle') { this.state = 'warn'; this.warnT = 0; this.warns++; this.ev |= 1; }
    }
    if (this.state !== 'warn') return this.state;

    // ---- THE VERDICT: GRACE seconds of wall time, taken at the end of it ----
    this.warnT += dt;
    if (this.warnT < RII.GRACE) return this.state;

    if (c.d > RII.RELEASE || !onGround) {
      // He got it out of the barrier zone (or it is in the air, where nothing is in danger): the
      // official lets it go. That is the MTRA note about letting a driver power out of a bad
      // situation when the spectators are safe.
      this.warnT = 0;
      this.state = 'idle';
      return this.state;
    }
    // THE KILL: the ignition is cut and the damage model's own starter is pinned off, so nothing
    // in the sim can ever re-fire this truck but the driver.
    this.state = 'dead';
    this.holdT = 0;
    this.kills++;
    this.ev |= 2;
    return this.state;
  }

  /** The HUD's view of the world (reused by src/main.ts on the HUD tick). */
  view(): { state: RiiState; rule: RiiRule; graceLeft: number; holdT: number } {
    return {
      state: this.state,
      rule: this.rule,
      graceLeft: Math.max(0, RII.GRACE - this.warnT),
      holdT: this.holdT,
    };
  }

  snapshot(): RiiSnapshot {
    const Z = this.zone;
    return {
      state: this.state,
      killed: this.killed,
      rule: this.rule,
      d: +this.clear.d.toFixed(3),
      stands: +this.clear.stands.toFixed(3),
      oob: +this.clear.oob.toFixed(3),
      warnT: +this.warnT.toFixed(3),
      holdT: +this.holdT.toFixed(3),
      graceLeft: +Math.max(0, RII.GRACE - this.warnT).toFixed(3),
      armed: this.armed,
      warns: this.warns,
      kills: this.kills,
      refires: this.refires,
      ready: !!Z,
      zone: Z ? { ...Z } : null,
    };
  }
}

// ------------------------------------------------------------------- the notice

/** The re-fire binds, as the player reads them. One place, so the notice and the docs agree. */
export const RII_BINDS = {
  key: 'F',
  keyLabel: 'HOLD F',
  pad: 8,
  padLabel: 'PAD BACK',
  touchLabel: 'OR HOLD THIS BOX',
} as const;

/** True when the pad's re-fire button is down (a plain read: the caller throttles it). */
export function padRefire(): boolean {
  try {
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    for (const p of pads) {
      if (!p || !p.connected) continue;
      const b = p.buttons[RII_BINDS.pad];
      if (b && (b.pressed || b.value > 0.5)) return true;
    }
  } catch { /* no pad API */ }
  return false;
}

let riiBox: HTMLElement | null = null;
let riiChip: HTMLElement | null = null;
let riiTitle: HTMLElement | null = null;
let riiSub: HTMLElement | null = null;
let riiNote: HTMLElement | null = null;
let riiBar: HTMLElement | null = null;
let riiShown = '';
/** True while a finger (or the mouse) is holding the notice itself — the touch re-fire. */
let riiHolding = false;
/** True once the player has actually touched the box, so the label can name it. */
let riiTouchSeen = false;

/**
 * Install the notice. Its markup and CSS are injected from here (index.html is shared with other
 * work), it is `pointer-events: auto` so the box IS the touch starter, and every measurement below
 * is in px so it reads the same at 390x844 and 844x390: 17 px title / 13 px sub at the portrait
 * size, 15 px / 12 px in phone landscape, a 46 px tall box (over the 44 px hit-target floor).
 */
export function mountRiiHud(): void {
  if (riiBox || typeof document === 'undefined') return;
  const style = document.createElement('style');
  style.textContent = `
#rii { position: absolute; left: 50%; top: 26%; transform: translateX(-50%);
  display: none; flex-direction: column; align-items: center; gap: 4px;
  width: min(92vw, 420px); min-height: 46px; padding: 9px 14px 8px;
  box-sizing: border-box; border-radius: 10px; text-align: center;
  background: rgba(8,10,14,.86); border: 1px solid #e8a13a; color: #fff;
  pointer-events: auto; -webkit-user-select: none; user-select: none; touch-action: none;
  font-family: inherit; z-index: 24; }
#rii.on { display: flex; }
#rii.dead { border-color: #ff3b30; box-shadow: 0 0 0 1px rgba(255,59,48,.35), 0 6px 22px rgba(0,0,0,.5); }
#rii.crank { border-color: #7bd66a; }
#riiChip { font-size: 11px; font-weight: 800; letter-spacing: .12em; opacity: .95;
  padding: 1px 7px; border-radius: 4px; background: #e8a13a; color: #14171c; }
#rii.dead #riiChip { background: #ff3b30; color: #fff; }
#rii.crank #riiChip { background: #7bd66a; color: #14171c; }
#riiTitle { font-size: 17px; font-weight: 800; letter-spacing: .03em; line-height: 1.16; }
#riiSub { font-size: 13px; font-weight: 700; letter-spacing: .04em; line-height: 1.2; opacity: .96; }
#riiNote { font-size: 11px; font-weight: 700; letter-spacing: .1em; opacity: .68; }
#riiBar { display: block; width: 100%; height: 4px; border-radius: 2px; background: rgba(255,255,255,.18); margin-top: 3px; }
#riiBar i { display: block; height: 100%; width: 0%; border-radius: 2px; background: #e8a13a; transition: width .08s linear; }
#rii.dead #riiBar i { background: #ff3b30; }
#rii.crank #riiBar i { background: #7bd66a; }
@media (orientation: landscape) and (max-height: 560px) {
  #rii { top: 22%; max-width: min(70vw, 420px); padding: 7px 12px 6px; gap: 3px; }
  #riiTitle { font-size: 15px; }
  #riiSub { font-size: 12px; }
  #riiNote { font-size: 10px; }
}`;
  document.head.appendChild(style);
  const box = document.createElement('div');
  box.id = 'rii';
  box.innerHTML = '<span id="riiChip"></span><div id="riiTitle"></div><div id="riiSub"></div>'
    + '<div id="riiNote"></div><span id="riiBar"><i></i></span>';
  document.body.appendChild(box);
  riiBox = box;
  riiChip = box.querySelector('#riiChip');
  riiTitle = box.querySelector('#riiTitle');
  riiSub = box.querySelector('#riiSub');
  riiNote = box.querySelector('#riiNote');
  riiBar = box.querySelector('#riiBar i');
  // THE TOUCH STARTER: hold the notice itself. Same FIRE_HOLD, same re-fire path — a phone has
  // neither a keyboard nor a pad, and the driver still has to do something deliberate.
  const down = (e: Event) => { e.preventDefault(); riiHolding = true; riiTouchSeen = true; };
  const up = (e: Event) => { e.preventDefault(); riiHolding = false; };
  box.addEventListener('pointerdown', down);
  box.addEventListener('pointerup', up);
  box.addEventListener('pointercancel', up);
  box.addEventListener('pointerleave', up);
}

/** Is the player holding the notice itself? (the touch / mouse re-fire) */
export function riiHoldPointer(): boolean { return riiHolding; } 

/**
 * Paint the notice from the RII's live view. Called on the HUD tick; writes the DOM only when the
 * text actually changes, and the bar is the one thing that moves.
 */
export function paintRiiHud(v: { state: RiiState; rule: RiiRule; graceLeft: number; holdT: number }): void {
  if (!riiBox || !riiChip || !riiTitle || !riiSub || !riiNote || !riiBar) return;
  let chip = '', title = '', line = '', note = '', cls = 'on', pct = 0;
  if (v.state === 'warn') {
    chip = 'RII WARNING';
    title = v.rule === 'oob' ? 'OUT OF BOUNDS' : 'TOO CLOSE TO THE STANDS';
    line = `OFFICIAL'S CALL — GET IT BACK INSIDE  ${v.graceLeft.toFixed(1)}s`;
    note = 'RUN CLOCK STILL RUNNING';
    pct = 100 * Math.min(1, 1 - v.graceLeft / RII.GRACE);
  } else if (v.state === 'dead') {
    cls = 'on dead';
    chip = 'ENGINE OFF';
    title = 'RII — ENGINE SHUT DOWN';
    line = riiTouchSeen
      ? `${RII_BINDS.keyLabel} · ${RII_BINDS.touchLabel} — TO RE-FIRE`
      : `${RII_BINDS.keyLabel} · ${RII_BINDS.padLabel} — TO RE-FIRE`;
    note = 'IGNITION CUT BY THE OFFICIAL · CLOCK STILL RUNNING';
    pct = 100 * Math.min(1, v.holdT / RII.FIRE_HOLD);
  } else if (v.state === 'crank') {
    cls = 'on crank';
    chip = 'STARTER';
    title = 'CRANKING IT BACK UP';
    line = 'RII RELEASED — HANDS ON THE WHEEL';
    note = 'RUN CLOCK STILL RUNNING';
    pct = 100;
  } else {
    // idle: the notice is off. One class write, and nothing else touched.
    if (riiShown !== '') { riiShown = ''; riiBox.className = ''; }
    return;
  }
  if (riiShown !== cls) { riiShown = cls; riiBox.className = cls; }
  if (riiChip.textContent !== chip) riiChip.textContent = chip;
  if (riiTitle.textContent !== title) riiTitle.textContent = title;
  if (riiSub.textContent !== line) riiSub.textContent = line;
  if (riiNote.textContent !== note) riiNote.textContent = note;
  riiBar.style.width = pct.toFixed(0) + '%';
}
