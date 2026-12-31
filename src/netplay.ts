/**
 * src/netplay.ts — two-device multiplayer with a short pairing code and NO backend of ours.
 *
 * TRANSPORT
 *   A static GitHub Pages PWA cannot host a server, so the two devices meet on a PUBLIC MQTT
 *   broker spoken straight over a WebSocket (`wss://…/mqtt`, MQTT 3.1.1 packets built here —
 *   roughly 120 lines, zero npm dependencies, no keys, no account). The pairing code IS the
 *   topic: everything for one match goes through `mjnet/v1/<CODE>/m`, so two devices that type
 *   the same code are in the same room and nothing else on the broker can see the room without
 *   knowing the code.
 *
 *   Chosen after measuring the alternatives from this project's own machine:
 *     - PeerJS / WebRTC DataChannel: needs an npm dependency plus the free `0.peerjs.com`
 *       signalling broker, and a phone on carrier-grade NAT usually has to fall back to a TURN
 *       relay anyway (the free relays have no TURN). More moving parts, more ways to fail.
 *     - trystero (public BitTorrent trackers + Nostr relays): same WebRTC NAT problem, and the
 *       public trackers are rate-limited/blocked on several networks.
 *     - public MQTT-over-WSS relay: no dependency, no NAT problem (both peers dial out to the
 *       broker), TLS, works from a static HTTPS page on iPhone Safari and on desktop, and the
 *       round trip measured 104 ms (broker.emqx.io) / 132 ms (broker.hivemq.com) from here.
 *   Both brokers are dialled at the same time ("dual-homed"): every message is published on
 *   every broker that is up and duplicates are dropped by (sender, seq), so one broker going
 *   down (or a corporate firewall blocking one host) does not kill the match.
 *
 * WHAT IT CARRIES (nothing that needs authoritative physics):
 *   - 15 Hz truck pose (position + quaternion), interpolated with a ~120 ms playout buffer —
 *     a remote GHOST truck, never physics. Since protocol 2 it also carries the per-wheel block
 *     (suspension, steer, wheel spin) and since protocol 3 the ENGINE block (rpm, throttle, gear,
 *     damage, and one-shot counters), so the other device can HEAR this truck: the watcher's
 *     engine note is the runner's engine and the runner's landings/crushes/backfires are replayed
 *     as local one-shots (see PeerAudioV and main.ts's audio block).
 *   - freestyle: live score + move toasts, then the finished /30 scorecard.
 *   - race: a wall-clock start time (NTP-style offset from ping/pong), each side's own finish
 *     time, the host's authoritative round result.
 *   - heartbeat every 400 ms: 3 s of silence = "peer disconnected", surfaced in the UI.
 *
 * ROLES: the host owns the room (it names the track and the mode and decides every race round);
 * the guest joins with the code. Freestyle is turn-based and the HOST runs first.
 */
import * as THREE from 'three';
import { TRUCK, type Truck } from './truck';
import { createNetUi, NetUiApi, NetUiHooks } from './netplayUi';
import {
  PANEL_IDS, attachPeerShell, peerShellApply, peerDebrisApply, peerPanelByte,
  peerShellState, peerShellDebrisState, shellSummary, shellDebrisState,
} from './shellDamage';
import { liveCrush } from './crush';
import {
  LOBBY_CAP, LOBBY_MAX, LobbyModel, randomSeed, shuffleSeeded, seedFromText,
  type MemberV, type ScoreRowV,
} from './lobby';
// the pure lobby helpers are re-exported so a headless check (and `__NET`) can reach them without
// a second import path; src/lobby.ts owns them
export { LOBBY_CAP, LOBBY_MAX, shuffleSeeded, mulberry32, seedFromText } from './lobby';

// ------------------------------------------------------------------ code + consts ---

/** Pairing-code alphabet: no I/O/0/1, so a code read out loud cannot be misheard. */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const CODE_LEN = 4;
export const CODE_PREFIX = 'MJ-';
/** Public brokers, dialled together. Order only decides which is reported first. */
export const BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
];
export const TOPIC_ROOT = 'mjnet/v1';
/**
 * Protocol version, sent as `pv` in every handshake message and checked on receipt.
 *
 *   1 = pose streams position + quaternion only (the peer truck was a sliding box of wheels)
 *   2 = the pose also carries the per-wheel block: suspension travel, live steer angle and wheel
 *       angular velocity (so its tyres spin, its wheels steer and its suspension and axles move),
 *       and the handshake carries the peer's truck id (so the ghost wears the truck it picked)
 *   3 = the pose also carries the ENGINE block: rpm, throttle, gear, the two damage levels and
 *       four one-shot event counters (landings / bottom-outs / crushes / backfires), so the other
 *       device can HEAR this truck — the watcher's engine note is the runner's engine and the
 *       runner's landings, crushes and backfires are replayed as local one-shots
 *
 * A peer that speaks anything else is REPORTED (NetSession.protoMismatch, a toast, the lobby
 * status line) instead of half-syncing: an old build keeps working for position, but the wheels
 * stay still and its engine cannot be heard, and both screens say why.
 */
export const PROTO_VER = 3;

// ---- the per-wheel block that rides the pose (16 small ints, see NetSession.sendPose) --------
// 15 Hz JSON over a public broker, so every number is a quantised small int:
//   suspension  metres, 4 mm steps over 0.19..1.21 m   (measured travel: 0.194..1.020 m)
//   steer       degrees x 3 + 128, 1/3 deg over +-42 deg (measured full lock 29.79 deg)
//   spin rate   rad/s x 2, clamped +-250, 0.5 rad/s over +-125 rad/s (measured 0..27 rad/s)
const SUSP_Q0 = 0.19;
const SUSP_QSTEP = 0.004;
const STEER_QSCALE = 3;
const STEER_QBIAS = 128;
const OMEGA_QSCALE = 2;
const OMEGA_QMAX = 250;

// ---- the engine/audio block that rides the pose (9 small ints, see NetSession.sendPose) -------
// What the receiver needs to HEAR the peer's truck, quantised the same way as the wheel block:
//   rpm          rev/min / 32, 0..255    (32 rpm a step over 0..8160 — the limiter is 7600)
//   throttle     0..255
//   gear         gear + 1, 0..3          (0 reverse, 1 neutral, 2 first, 3 second)
//   damage       grind * 15 << 4 | sputter * 15   (one byte: the two audio damage levers)
//   counters     landings / bottom-outs / crushes / backfires, mod 256 — the receiver fires the
//                matching local one-shot on a counter DELTA, + the last landing's strength
const RPM_QSTEP = 32;
const THR_QSCALE = 255;
const DMG_QSCALE = 15;
const LAND_QSCALE = 255;
/** Newest a pose stream may be before the peer's engine counts as gone (ms). */
const PEER_AUDIO_STALE_MS = 1200;
// ---- WORLD SYNC: the arena the two players share (see NetSession.sendWorldState) ------------
// Freestyle is turn-based: one device drives, the other WATCHES. Until this existed only poses,
// moves and the score crossed the wire (the reference doc said so out loud: "not crushed cars, not
// the ruts"), so the watcher saw an intact truck in an untouched arena and then had it parked and
// hidden the moment it became the watcher's own turn — three separate ways of breaking "we are
// playing in the same arena". Two ADDITIVE message types carry the missing state:
//
//   ws/snap  the runner's truck damage + the wrecks it moved. 8 panel bytes (stage * 16 + wear)
//            plus, for each wreck that CHANGED, [index, crush, x, y, z, qx, qy, qz, qw]. Sent at
//            most every WS_SEND_MS and only when something is different from the last send, so a
//            clean run sends nothing at all and a wreck being flattened sends ~90 B at 5 Hz.
//   ws/deb   one debris piece: the panel index, its world position + orientation and whether it
//            has come to rest. DISCRETE (a piece appears, then it stops moving), ~85 B each, at
//            most ~6 per torn-off panel.
//
// Both are stamped with the freestyle round `r` and go through fsRoundOk() like every other fs
// message, so a snapshot from the run before a rematch is dropped instead of putting old damage
// on a fresh turn. An older build ignores unknown types (the `default: break` in onText) and plays
// exactly as it did — `PROTO_VER` stays 3 for that reason.
const WS_SEND_MS = 180;          // look for a change at ~5.5 Hz
const WS_WRECK_EPS_C = 0.02;     // crush delta that counts as a change
const WS_WRECK_EPS_P = 0.03;     // metres: wreck pose delta that counts as a change
const WS_WRECK_EPS_Q = 0.02;     // quaternion component delta
const WS_DEB_EPS = 0.20;         // a debris piece that moved further than this is re-sent

/** No pose for this long and the ghost is hidden (the peer's page was backgrounded or it is gone). */
const GHOST_STALE_HIDE_MS = 1200;
/** A counter delta bigger than this in one frame is a stall/reset, not a burst of events. */
const CNT_MAX_STEP = 3;
const TAU = Math.PI * 2;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

const qByte = (v: number): number => (!Number.isFinite(v) ? 0 : v < 0 ? 0 : v > 255 ? 255 : Math.round(v));
const qClamp = (v: number, lim: number): number => (!Number.isFinite(v) ? 0 : v < -lim ? -lim : v > lim ? lim : Math.round(v));
/** Play-out buffer for the remote ghost (ms): one pose interval (67 ms) of headroom + jitter. */
export const GHOST_DELAY_MS = 120;
/**
 * THE GHOST PLAYS ON THE SENDER'S CLOCK, NOT ON ARRIVAL TIMES.
 *
 * `ts` rides every pose (the sender's own performance.now(), ms). The receiver filters
 * `arrival - ts` with a fast-down / slow-up minimum (the lowest-latency path seen) and stamps the
 * sample `s + offset` on its OWN timeline, so the interpolation brackets are the sender's real
 * 67 ms intervals instead of two packets that happened to arrive 5 ms apart (a burst after a stall)
 * or 200 ms apart (a reordered pair). Nothing else changes when a peer sends no `ts`: the sample
 * keeps its arrival time, which is exactly what a v3 build did.
 */
export const POSE_DELAY_MAX_MS = 400;
/** The longest gap the receiver will INTERPOLATE across (ms). A hole of one or two dropped poses
 *  (≤ 250 ms) is replayed at real speed so the ghost rejoins without a jump; anything longer (a
 *  phone that backgrounded, a dead link) SNAPS once to the truth instead of smearing an invented
 *  straight line across the screen — measured on a 400 ms hole: one 10 m step, then exact. */
export const POSE_MAX_SPAN_MS = 250;
/** How fast the play-out delay may change (ms of delay per second of wall clock). 220 = the ghost
 *  runs at 0.78x..1.22x for a moment instead of teleporting when the jitter estimate moves. */
export const POSE_DELAY_SLEW = 220;
/**
 * Time constant (ms) of the rate-limited CATCH-UP that replaced the play-out hold.
 *
 * `sample` used to HOLD the newest packet whenever the play-out time had passed it, and hold on
 * `b` once a span was longer than POSE_MAX_SPAN_MS. A hold is a zero-order hold: the value sits
 * still and then steps a whole packet in one frame, and nothing downstream can undo a step — the
 * engine's two-pole 30 ms feed smoother only glazes a slope corner, so a starved buffer came out
 * as an audible rpm step. The catch-up instead keeps the pose moving at the rate the last two
 * packets established, with the offset saturating as (1 - e^(-t/tau)): 45 ms is 0.67 of a packet
 * interval, so by ~150 ms of starvation the offset has saturated (the ghost stops inventing
 * motion) and a packet that lands late is absorbed as a decaying residual over ~3 frames instead
 * of as a step.
 */
export const POSE_CATCH_TAU_MS = 45;
/** How long after a late stretch the residual ease keeps running (6 tau = 0.25 % left). */
const POSE_CATCH_EASE_MS = 6 * POSE_CATCH_TAU_MS;
/** Continuous fields a pose hands out (the ones the catch-up ease may touch). */
const POSE_FIELDS = 22;
/** The saturating catch-up fraction of one `span`-long packet interval after `dt` ms past it. */
function catchFrac(dt: number, span: number): number {
  if (!(dt > 0)) return 0;
  return (1 - Math.exp(-dt / POSE_CATCH_TAU_MS)) * POSE_CATCH_TAU_MS / Math.max(1, span);
}
/** The send gate fires a hair early so a 30 fps page lands on an exact 15 Hz (67 ms) cadence. */
export const POSE_SEND_TOL_MS = 6;
/** Pose stream rate (Hz). */
export const POSE_HZ = 15;
/** Heartbeat interval and the silence that counts as a dead peer (ms). */
export const HB_MS = 400;
export const PEER_TIMEOUT_MS = 3000;
/** Seconds the race lights are held back so both devices GO on the same wall clock. */
export const RACE_LEAD_MS = 4200;
/** The messages that carry `pv` + `tid` (protocol version and the sender's truck id). */
const HANDSHAKE_TYPES = ['host', 'join', 'welcome', 'ack', 'ready', 'hb', 'tid'];
/** Said out loud when the other device is an older build (see NetSession.notePeer). */
const OLD_BUILD_HINT =
  'the other device is on an older build: its truck will not spin its wheels, move its suspension or be heard. Update both devices.';
/**
 * Time constant (s) of the first-order follow the ghost's wheel rates run at. The peer's packets
 * are 67 ms apart; integrating the streamed angular velocity in between is what keeps the ghost's
 * tyres turning smoothly, and the lag keeps a late or reordered packet from making them jump.
 */
const GHOST_SPIN_LAG = 0.08;

export function randomCode(n = CODE_LEN): string {
  let s = '';
  for (let i = 0; i < n; i++) s += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  return s;
}

/** Uppercase, drop anything that is not in the alphabet, cap at CODE_LEN. */
export function normCode(raw: string): string {
  let out = '';
  for (const ch of String(raw || '').toUpperCase()) {
    if (out.length >= CODE_LEN) break;
    if (CODE_ALPHABET.indexOf(ch) >= 0) out += ch;
  }
  return out;
}

export function displayCode(code: string): string {
  return CODE_PREFIX + normCode(code);
}

// ============================================================ MQTT 3.1.1 over WSS ===

const TE = new TextEncoder();
const TD = new TextDecoder();

function encLen(n: number): number[] {
  const out: number[] = [];
  let v = n;
  do { let d = v % 128; v = Math.floor(v / 128); if (v > 0) d |= 128; out.push(d); } while (v > 0);
  return out;
}

function utfField(s: string): number[] {
  const b = TE.encode(s);
  return [b.length >> 8, b.length & 255, ...b];
}

function packet(type: number, flags: number, body: number[]): Uint8Array {
  return new Uint8Array([(type << 4) | flags, ...encLen(body.length), ...body]);
}

function connectPkt(clientId: string): Uint8Array {
  // protocol 'MQTT' level 4, clean session, keepalive 50 s
  return packet(1, 0, [...utfField('MQTT'), 4, 0x02, 0, 50, ...utfField(clientId)]);
}

function subscribePkt(pid: number, topic: string): Uint8Array {
  return packet(8, 2, [pid >> 8, pid & 255, ...utfField(topic), 0]);
}

function sendBytes(ws: WebSocket, data: Uint8Array): void {
  // the DOM lib types `send` against ArrayBufferView<ArrayBuffer>; the packets here are plain
  // Uint8Arrays over an ArrayBuffer, so the cast is a type-level no-op.
  ws.send(data as unknown as ArrayBuffer);
}

function publishPkt(topic: string, payload: string): Uint8Array {
  const p = TE.encode(payload);
  const body = [...utfField(topic), ...p];
  return packet(3, 0, body);
}

/** Payload text of an incoming PUBLISH packet (QoS 0 only — what we subscribe at). */
function parsePublish(buf: Uint8Array): string | null {
  if ((buf[0] >> 4) !== 3) return null;
  let i = 1;
  let mult = 1;
  let rem = 0;
  for (let k = 0; k < 4; k++) {
    const b = buf[i++];
    if (b === undefined) return null;
    rem += (b & 127) * mult;
    mult *= 128;
    if (!(b & 128)) break;
  }
  if (i + 2 > buf.length) return null;
  const tl = (buf[i] << 8) | buf[i + 1];
  const qos = (buf[0] >> 1) & 3;
  const start = i + 2 + tl + (qos > 0 ? 2 : 0);
  if (start > buf.length) return null;
  return TD.decode(buf.subarray(start, start + rem - tl - (qos > 0 ? 2 : 0) + 0 > buf.length ? buf.length : start + rem - tl));
}

interface Conn {
  url: string;
  ws: WebSocket | null;
  up: boolean;
  tries: number;
  timer: any;
}

export interface MqttOptions {
  brokers: string[];
  topic: string;
  clientId: string;
  onMessage: (payload: string) => void;
  onState?: () => void;
}

/**
 * One MQTT session per broker, all publishing/receiving the same topic. Connection state is the
 * OR of the sockets: the link is "up" as soon as ONE broker has accepted the subscribe.
 */
export class MqttLink {
  private conns: Conn[] = [];
  private pingTimer: any = null;
  private stopped = true;
  upCount = 0;
  msgsOut = 0;
  msgsIn = 0;
  lastError = '';

  constructor(private o: MqttOptions) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    for (const url of this.o.brokers) {
      const c: Conn = { url, ws: null, up: false, tries: 0, timer: 0 };
      this.conns.push(c);
      this.open(c);
    }
    this.pingTimer = setInterval(() => this.ping(), 20000);
  }

  stop(): void {
    this.stopped = true;
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    for (const c of this.conns) {
      if (c.timer) clearTimeout(c.timer);
      try { c.ws?.close(); } catch { /* already gone */ }
      c.ws = null;
      c.up = false;
    }
    this.conns = [];
    this.upCount = 0;
  }

  get up(): boolean { return this.upCount > 0; }

  publish(payload: string): number {
    if (!this.up) return 0;
    const data = publishPkt(this.o.topic, payload);
    let n = 0;
    for (const c of this.conns) {
      if (!c.up || !c.ws || c.ws.readyState !== 1) continue;
      try { sendBytes(c.ws, data); n++; } catch { /* socket died mid-send */ }
    }
    if (n) this.msgsOut++;
    return n;
  }

  private ping(): void {
    for (const c of this.conns) {
      if (c.up && c.ws && c.ws.readyState === 1) {
        try { sendBytes(c.ws, Uint8Array.from([0xc0, 0x00])); } catch { /* ignore */ }
      }
    }
  }

  private open(c: Conn): void {
    if (this.stopped) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(c.url, 'mqtt');
    } catch (e) {
      this.lastError = String(e);
      this.retry(c);
      return;
    }
    c.ws = ws;
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      try { sendBytes(ws, connectPkt(this.o.clientId)); } catch { /* ignore */ }
    };
    ws.onmessage = (ev) => {
      const buf = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : null;
      if (!buf || !buf.length) return;
      const type = buf[0] >> 4;
      if (type === 2) {                                  // CONNACK -> subscribe
        try { sendBytes(ws, subscribePkt(1, this.o.topic)); } catch { /* ignore */ }
      } else if (type === 9) {                           // SUBACK -> this broker is live
        if (!c.up) { c.up = true; c.tries = 0; this.recount(); }
      } else if (type === 3) {                           // PUBLISH
        const text = parsePublish(buf);
        if (text) { this.msgsIn++; this.o.onMessage(text); }
      }
    };
    ws.onerror = () => { /* onclose follows */ };
    ws.onclose = () => {
      if (c.ws !== ws) return;
      c.ws = null;
      if (c.up) { c.up = false; this.recount(); }
      this.retry(c);
    };
  }

  private retry(c: Conn): void {
    if (this.stopped) return;
    c.tries++;
    const wait = Math.min(8000, 1200 * c.tries);
    if (c.timer) clearTimeout(c.timer);
    c.timer = setTimeout(() => { c.timer = 0; this.open(c); }, wait);
  }

  private recount(): void {
    this.upCount = this.conns.filter((c) => c.up).length;
    try { this.o.onState?.(); } catch { /* never break the link */ }
  }
}

// ============================================================ ghost interpolation ===

export interface PoseSample {
  t: number;            // play-out timeline (ms, local): the sender's stamp onto the min-latency path
  s: number;            // the SENDER's own monotonic stamp (ms); 0 when the peer is an old build
  a: number;            // local arrival time (ms, performance.now()) — the offset filter's input
  x: number; y: number; z: number;
  qx: number; qy: number; qz: number; qw: number;
  v: number;            // speed (mph) as reported by the sender
  // ---- the per-wheel block (FL, FR, BL, BR) — see PROTO_VER 2 ----
  suspM: number[];      // suspension length, metres
  steer: number[];      // live steer angle, radians
  omega: number[];      // wheel angular velocity, rad/s
  mode: number;         // 0 FWD / 1 4WS / 2 CRAB
  flags: number;        // bit 0 handbrake, bits 1..4 wheel lost
  // ---- the engine/audio block (PROTO_VER 3) ----
  rpm: number;          // engine rpm
  thr: number;          // throttle 0..1
  gear: number;         // -1 reverse, 0 neutral, 1..2
  grind: number;        // 0..1 gear-mesh whine (damage)
  sputter: number;      // 0..1 misfire (damage)
  cnt: number[];        // [landings, bottom-outs, crushes, backfires], mod 256
  landS: number;        // strength of the last landing, 0..1
}

/** Where an interpolated sample is written (reused every frame: no allocation). */
export interface PoseOut {
  x: number; y: number; z: number;
  qx: number; qy: number; qz: number; qw: number;
  v: number;
  suspM: number[]; steer: number[]; omega: number[];
  mode: number; flags: number;
  // ---- the engine/audio block: filled by the buffer going IN, by the local truck going OUT ----
  rpm: number; thr: number; gear: number; grind: number; sputter: number;
  cnt: number[];        // [landings, bottom-outs, crushes, backfires], mod 256
  landS: number;
  // ---- filled by the LOCAL truck going out (never by the buffer) ----
  handbrake: number;
  wheelLost: number;
  steerMode: number;    // 0 FWD / 1 4WS / 2 CRAB
}

const _qa = new THREE.Quaternion();
const _qb = new THREE.Quaternion();

/**
 * A small playout buffer for remote poses: snapshots arrive at ~15 Hz and jittered by the
 * network, and the ghost is drawn `delay` ms BEHIND the newest sample, interpolating between
 * the two that bracket that time. No extrapolation — a ghost that invents motion for a flipping
 * truck is worse than a ghost that holds still for 60 ms.
 */
export class PoseBuffer {
  private buf: PoseSample[] = [];
  behind = 0;          // ms the sampled time is behind the newest sample (diagnostics)
  holds = 0;           // frames where the buffer had to hold the newest sample
  samples = 0;
  dropped = 0;         // duplicate / out-of-order packets (two brokers, a reordered burst)
  /** Interval jitter, EMA of |gap - 1000/POSE_HZ| (ms) on the de-jittered timeline. */
  jitter = 40;
  /** Slow-decaying peak of the real pose interval (ms) — what the play-out must cover. */
  private peak = 1000 / POSE_HZ;
  /** arrival - senderStamp, fast down / slow up: the min-latency path offset (ms). */
  private off = 0;
  private offSet = false;
  private offJump = 0;
  /** The play-out delay actually in use (ms), slew-limited — see POSE_DELAY_SLEW. */
  private curDelay = GHOST_DELAY_MS;
  private lastSampleAt = 0;
  // ---- the rate-limited catch-up (see POSE_CATCH_TAU_MS) ----
  /** True while the last frame ran past the newest packet (the pose was catching up). */
  private wasLate = false;
  /** `now` until which the residual ease keeps running. */
  private catchUntil = 0;
  /** `now` of the last frame the residual was decayed at. */
  private corrAt = 0;
  /** The decaying residual between what was handed out and what the brackets say. */
  private readonly corr = new Float64Array(POSE_FIELDS);
  private readonly cur = new Float64Array(POSE_FIELDS);
  /** The last continuous pose handed out (the residual is seeded from it). */
  private readonly prevOut = new Float64Array(POSE_FIELDS);
  get delay(): number { return Math.round(this.curDelay); }
  /** The delay this buffer wants right now: the widest recent interval + a jitter margin. */
  private targetDelay(): number {
    const t = this.peak + 1.25 * this.jitter;
    return Math.max(GHOST_DELAY_MS, Math.min(POSE_DELAY_MAX_MS, t));
  }
  /** What the sender-clock filter currently believes (ms) — diagnostics. */
  get offsetMs(): number { return this.offSet ? Math.round(this.off) : 0; }

  push(s: PoseSample): void {
    // ---- 1. put the sample on the sender's clock, anchored to the lowest-latency path seen ----
    if (s.s > 0) {
      const a = s.a || s.t;
      if (a > 0) {
        const d = a - s.s;
        if (!this.offSet) { this.off = d; this.offSet = true; this.offJump = 0; }
        else if (d < this.off) { this.off += (d - this.off) * 0.5; this.offJump = 0; }
        else if (d - this.off > 1500) {
          // the peer's own clock restarted (its page reloaded): re-anchor, drop the old timeline
          if (++this.offJump >= 3) { this.off = d; this.offJump = 0; this.buf.length = 0; }
        } else {
          // slow UP, and rate-limited: a burst after a stall hands us one packet with a huge
          // arrival delta and that single packet must not drag the whole timeline with it
          this.off += Math.min((d - this.off) * 0.02, 1.5);
          this.offJump = 0;
        }
        s.t = s.s + this.off;
      }
    }
    const last = this.buf[this.buf.length - 1];
    if (last) {
      const dt = s.t - last.t;
      if (dt <= 0.5) { this.dropped++; return; }   // duplicate / out of order (two brokers, a burst)
      // a gap bigger than 400 ms is a stall, not jitter: do not let it inflate the buffer
      if (dt < 400) {
        this.jitter += (Math.abs(dt - 1000 / POSE_HZ) - this.jitter) * 0.12;
        if (dt > this.peak) this.peak = dt; else this.peak += (dt - this.peak) * 0.02;
      }
    }
    this.buf.push(s);
    this.samples++;
    if (this.buf.length > 40) this.buf.splice(0, this.buf.length - 40);
  }

  clear(): void {
    this.buf.length = 0;
    this.wasLate = false;
    this.catchUntil = 0;
    this.corrAt = 0;
    this.corr.fill(0);
  }

  /** Age (ms) of the newest sample at `now`. */
  newestAge(now: number): number {
    const last = this.buf[this.buf.length - 1];
    return last ? now - last.t : Infinity;
  }

  get hasData(): boolean { return this.buf.length > 0; }

  /** Interpolated pose at `now - delay`, or null when the buffer is empty. */
  sample(now: number, delay: number, out: PoseOut): boolean {
    const n = this.buf.length;
    if (n === 0) return false;
    // ---- slew the play-out delay so a jitter spike cannot warp the ghost's time base ----
    const dtS = this.lastSampleAt > 0 ? Math.max(0, Math.min(0.25, (now - this.lastSampleAt) / 1000)) : 0;
    this.lastSampleAt = now;
    const want = this.targetDelay();
    const maxStep = POSE_DELAY_SLEW * dtS;
    const dD = want - this.curDelay;
    this.curDelay += dD > maxStep ? maxStep : dD < -maxStep ? -maxStep : dD;
    const dl = delay > 0 ? delay : this.curDelay;
    const at = now - dl;
    this.behind = now - (this.buf[n - 1].t);
    if (n === 1 || at <= this.buf[0].t) {
      const a = this.buf[0];
      out.x = a.x; out.y = a.y; out.z = a.z;
      out.qx = a.qx; out.qy = a.qy; out.qz = a.qz; out.qw = a.qw; out.v = a.v;
      copyWheels(a, out);
      copyEngine(a, out);
      return true;
    }
    const last = this.buf[n - 1];
    let late = false;
    if (at >= last.t) {
      // ---- PAST THE NEWEST PACKET: no hold ----
      // The pose keeps moving at the rate the last two packets established, the offset saturating
      // (see POSE_CATCH_TAU_MS), so a rev that is mid-climb keeps climbing instead of freezing
      // and then stepping. `u > 1` is the extrapolation: the same interpolation, past `b`.
      const p = n >= 2 ? this.buf[n - 2] : last;
      const span = Math.max(1, last.t - p.t);
      this.interp(p, last, 1 + catchFrac(at - last.t, span), out);
      this.holds++;
      late = true;
    } else {
      // find the bracketing pair (the buffer is short: a reverse scan is cheaper than a search)
      let i = n - 2;
      while (i > 0 && this.buf[i].t > at) i--;
      const a = this.buf[i], b = this.buf[i + 1];
      const real = b.t - a.t;
      if (real <= POSE_MAX_SPAN_MS) {
        this.interp(a, b, Math.max(0, Math.min(1, (at - a.t) / Math.max(1e-3, real))), out);
      } else {
        // A HOLE WIDER THAN THE CLAMP (a stall, not jitter): the ghost covers the gap at real
        // speed for POSE_MAX_SPAN_MS and then CATCHES UP past `b` with the same saturating offset
        // instead of holding on it — the old hold was the same zero-order step by another route.
        const over = at - (a.t + POSE_MAX_SPAN_MS);
        if (over <= 0) {
          this.interp(a, b, Math.max(0, (at - a.t) / POSE_MAX_SPAN_MS), out);
        } else {
          this.interp(a, b, 1 + catchFrac(over, POSE_MAX_SPAN_MS), out);
          this.holds++;
          late = true;
        }
      }
    }
    // ---- the catch-up ease: a packet that comes back must never STEP the pose (or the note) ----
    const wasLate = this.wasLate;
    this.wasLate = late;
    if (late) this.catchUntil = now + POSE_CATCH_EASE_MS;
    if (late || wasLate || now < this.catchUntil) this.easeCatch(now, out, wasLate && !late);
    return true;
  }

  /** The continuous pose between two packets — or, with `u > 1`, past the second one. */
  private interp(a: PoseSample, b: PoseSample, u: number, out: PoseOut): void {
    out.x = a.x + (b.x - a.x) * u;
    out.y = a.y + (b.y - a.y) * u;
    out.z = a.z + (b.z - a.z) * u;
    _qa.set(a.qx, a.qy, a.qz, a.qw);
    _qb.set(b.qx, b.qy, b.qz, b.qw);
    _qa.slerp(_qb, u);
    out.qx = _qa.x; out.qy = _qa.y; out.qz = _qa.z; out.qw = _qa.w;
    out.v = a.v + (b.v - a.v) * u;
    // the wheels interpolate exactly like the body: 15 Hz samples bracketing the play-out time,
    // so the suspension travel and the steer angles move smoothly between packets
    for (let k = 0; k < 4; k++) {
      out.suspM[k] = a.suspM[k] + (b.suspM[k] - a.suspM[k]) * u;
      out.steer[k] = a.steer[k] + (b.steer[k] - a.steer[k]) * u;
      out.omega[k] = a.omega[k] + (b.omega[k] - a.omega[k]) * u;
    }
    const src = u < 0.5 ? a : b;
    out.mode = src.mode;
    out.flags = src.flags;
    // the engine note follows the same play-out clock as the body: rpm and throttle interpolate
    // between the two packets that bracket it (a 15 Hz stepped rpm reads as a chattering engine),
    // while gear, damage and the event counters are discrete — they come from the nearer packet
    out.rpm = a.rpm + (b.rpm - a.rpm) * u;
    out.thr = a.thr + (b.thr - a.thr) * u;
    out.gear = src.gear;
    out.grind = src.grind;
    out.sputter = src.sputter;
    out.landS = src.landS;
    const ca = a.cnt, cb = b.cnt, co = out.cnt;
    for (let k = 0; k < 4; k++) co[k] = (src === a ? ca : cb)[k];
  }

  /**
   * The no-jump ease: out = the bracket's value + a residual decaying with POSE_CATCH_TAU_MS.
   *
   * `seed` is true on the first frame the packets bracket the play-out time again after a late
   * stretch. The residual is then set to exactly (what was handed out last frame − the raw value
   * now), so that frame repeats the previous value and the catch-up to the new anchor happens
   * over the next ~3 frames. Without it the returned packet would step the pose (and the engine
   * note driven from it) by up to a whole packet in one frame.
   */
  private easeCatch(now: number, out: PoseOut, seed: boolean): void {
    let dt = this.corrAt > 0 ? now - this.corrAt : 0;
    if (!(dt > 0)) dt = 0; else if (dt > 120) dt = 120;
    this.corrAt = now;
    const k = dt > 0 ? Math.exp(-dt / POSE_CATCH_TAU_MS) : 1;
    const c = this.corr, p = this.cur, q = this.prevOut;
    this.pack(out, p);
    if (seed) { for (let i = 0; i < POSE_FIELDS; i++) c[i] = q[i] - p[i]; }
    else { for (let i = 0; i < POSE_FIELDS; i++) c[i] *= k; }
    for (let i = 0; i < POSE_FIELDS; i++) { p[i] += c[i]; q[i] = p[i]; }
    this.unpack(p, out);
  }

  /** Pack / unpack the continuous fields of a pose (the ones the catch-up ease may touch). */
  private pack(o: PoseOut, p: Float64Array): void {
    p[0] = o.x; p[1] = o.y; p[2] = o.z;
    p[3] = o.qx; p[4] = o.qy; p[5] = o.qz; p[6] = o.qw;
    p[7] = o.v; p[8] = o.rpm; p[9] = o.thr;
    for (let k = 0; k < 4; k++) { p[10 + k] = o.suspM[k]; p[14 + k] = o.steer[k]; p[18 + k] = o.omega[k]; }
  }

  private unpack(p: Float64Array, o: PoseOut): void {
    o.x = p[0]; o.y = p[1]; o.z = p[2];
    o.qx = p[3]; o.qy = p[4]; o.qz = p[5]; o.qw = p[6];
    o.v = p[7]; o.rpm = p[8]; o.thr = p[9];
    for (let k = 0; k < 4; k++) { o.suspM[k] = p[10 + k]; o.steer[k] = p[14 + k]; o.omega[k] = p[18 + k]; }
  }
}

/** Whole wheel block from one sample (the hold / single-sample paths). */
function copyWheels(s: PoseSample, out: PoseOut): void {
  for (let k = 0; k < 4; k++) { out.suspM[k] = s.suspM[k]; out.steer[k] = s.steer[k]; out.omega[k] = s.omega[k]; }
  out.mode = s.mode;
  out.flags = s.flags;
}

/** Whole engine block from one sample (the hold / single-sample paths). */
function copyEngine(s: PoseSample, out: PoseOut): void {
  out.rpm = s.rpm; out.thr = s.thr; out.gear = s.gear;
  out.grind = s.grind; out.sputter = s.sputter; out.landS = s.landS;
  for (let k = 0; k < 4; k++) out.cnt[k] = s.cnt[k];
}

// ============================================================ session types ===

export type NetRole = 'host' | 'guest';
/**
 * The three modes the room can play:
 *   'freestyle' — one 2:00 judged run each, one device at a time (host first), the other WATCHES.
 *   'race'      — best of 3, both trucks driving at once on the track's authored course.
 *   'skills'    — the 2-WHEEL SKILLS event (src/skills.ts): a 60 s section of TWO attempts each,
 *                 one device at a time with the other watching — the same turn/watch shape as
 *                 freestyle, so it reuses the `fs-*` phases, messages, round id and arming (see
 *                 the SKILLS section below). `mode` is the only thing that says which run it is.
 */
export type NetMode = 'freestyle' | 'race' | 'skills';

/** Seconds of the turn's run: the freestyle clock (EVENT_TIME) or the skills safety cap. */
const FREE_TURN_SEC = 120;
const SKILL_TURN_SEC = 60;

/**
 * The mode a handshake message is asking for, or null when it says nothing.
 *
 * ADDITIVE ON PURPOSE: `mode` on the wire stays 'freestyle' | 'race' so an older build reads the
 * message exactly as it always did, and skills rides as its own flag `sk: 1`. A new build reads
 * either (a peer that sends `mode: 'skills'` is understood too).
 */
function modeOf(env: any): NetMode | null {
  if (Number(env.sk) === 1 || env.mode === 'skills') return 'skills';
  if (env.mode === 'race') return 'race';
  if (env.mode === 'freestyle') return 'freestyle';
  return null;
}
/** What `mode` goes on the wire for this mode: skills rides as `sk`, never as a new `mode` word. */
function wireMode(m: NetMode): 'freestyle' | 'race' { return m === 'race' ? 'race' : 'freestyle'; }
function skillFlag(m: NetMode): number { return m === 'skills' ? 1 : 0; }
/** Is this a turn-based mode (one device runs, the other watches)? */
function isTurnMode(m: NetMode): boolean { return m === 'freestyle' || m === 'skills'; }
export type NetState = 'closed' | 'hosting' | 'joining' | 'paired';
export type MatchPhase = 'lobby' | 'fs-run' | 'fs-watch' | 'fs-done' | 'race' | 'race-round' | 'race-over';
export type RoundWinner = 'host' | 'guest' | 'draw';

export interface MoveV {
  /** Display name (the watch strip toast). */
  n: string;
  /** Points the judges credited. */
  p: number;
  /** Judges' family (flip / air / save / obstacle / finish / style) — what the crowd reacts to. */
  f?: string;
  /** Judges' move id (e.g. 'backflip', 'big_save') — the bigger reactions key off this. */
  i?: string;
  /** Air-move tier (>= 1.3 is monster air). */
  tr?: number;
}

/**
 * What the PEER's truck sounds like right now (PROTO_VER 3).
 *
 * Filled once per rendered frame by `tick()` from the same play-out buffer the ghost is drawn
 * from, and read by main.ts's audio block. Everything here is the peer's own streamed state — no
 * physics is invented: main.ts feeds it to `audio.update()` (watching) or to the peer engine voice
 * `audio.setPeer()` (racing), and turns the counter deltas into the matching local one-shots.
 */
export interface PeerAudioV {
  /** True while there is a peer truck to hear (watching their run / racing against them). */
  on: boolean;
  /** True = their engine IS the engine you hear: a freestyle watch, where our truck is parked. */
  takeover: boolean;
  rpm: number;
  throttle: number;
  speedMps: number;
  gear: number;
  grind: number;
  sputter: number;
  /** Run-telemetry shaped (audio.update's optional `extra`), filled from the wheel block. */
  extra: {
    gear: number;
    suspIn: number[];
    slipMax: number;
  };
  /** One-shots to fire this frame (counter deltas, clamped early — 0 when nothing is new). */
  land: number; landS: number; bottomOut: number; crush: number; backfire: number;
  /** Running totals of those events since the watch / heat began — none dropped, none doubled. */
  totals: { land: number; bottomOut: number; crush: number; backfire: number };
  /** Their credited moves this run, in the shape `audio.setRun()` reads (by length, per index). */
  run: { moves: Array<{ id: string; family: string; pts: number; tier?: number; name?: string }> };
  /** Seconds left on their run clock (freestyle watch), for the PA's time-up call. */
  clockLeft: number;
  /** One frame: the watched run just ended — main.ts hands the crowd its end-of-run reaction. */
  runEnded: boolean;
  endReason: string;
}

export interface FsResultV {
  total: number;
  cards: { name: string; score: number }[];
  driver: string;
  reason: string;
  detail: string;
  clockUsed: number;
  qualified: boolean;
  noScore: string;
  moves: MoveV[];
  /** Did the other device's own wall clock agree with the reported run time? */
  clockOk: boolean;
  /**
   * 2-WHEEL SKILLS only (ADDITIVE — a freestyle card has none and an older build ignores them):
   * the three skills judges' criteria in 0..1 (CREATIVITY / SKILL / EXECUTION), the two attempts
   * the tracker named, and how many of them landed. The result card reads these to show what
   * each driver actually did on the way to their /30.
   */
  cr?: { creativity: number; skill: number; execution: number };
  at?: { n: number; kind: string; pts: number; landed: boolean; detail: string }[];
  hits?: number;
}

/**
 * What main.ts hands to `onLocalRunEnd` when a local judged run ends — freestyle's /30 scorecard,
 * or the 2-WHEEL SKILLS section's card plus the three criteria and the two attempts it named.
 */
export interface FsRunEndV {
  total: number; cards: { name: string; score: number }[]; driver: string;
  reason: string; detail: string; clockUsed: number; qualified: boolean;
  noScore: string; moves: MoveV[];
  cr?: FsResultV['cr']; at?: FsResultV['at']; hits?: number;
}

export interface RaceRoundV {
  round: number;
  winner: RoundWinner;
  hostTime: number | null;
  guestTime: number | null;
}

/** One member of the room, as the lobby shows it. */
export interface LobbyMemberV {
  id: string; name: string; truckId: string; ready: boolean; seat: number;
  overflow: boolean; you: boolean; host: boolean; runner: boolean; score: number;
}

/**
 * THE N-PLAYER ROOM as the UI and `__NET.view()` see it. `isLobby` is the gate the whole feature
 * hangs on: FALSE for every 2-device match (today's behaviour, untouched), TRUE from three seats.
 */
export interface LobbyViewV {
  cap: number; max: number; seats: number; full: boolean; isLobby: boolean;
  members: LobbyMemberV[];
  queue: string[]; runnerId: string; runnerName: string;
  scores: ScoreRowV[];
  seed: number; order: string[]; bracket: any;
  heat: any; heatResult: any;
  spectating: boolean;
  over: boolean;
}

export interface NetView {
  open: boolean;
  state: NetState;
  code: string;
  role: NetRole | null;
  myName: string;
  peerName: string;
  linkUp: boolean;
  brokersUp: number;
  rttMs: number;
  mode: NetMode;
  trackId: string;
  trackName: string;
  status: string;
  hint: string;
  peerLost: boolean;
  /** The peer speaks a different protocol version (its wheels/suspension cannot sync). */
  protoMismatch: boolean;
  /** False when THIS track has no authored racing.json: the RACE mode is not selectable. */
  raceOk: boolean;
  /** The truck the peer is driving (its garage pick) — what the ghost is dressed as. */
  peerTruckId: string;
  /** The truck this device is driving. */
  myTruckId: string;
  canStart: boolean;
  canRematch: boolean;
  phase: MatchPhase;
  turn: NetRole | null;                  // whose freestyle run it is
  round: number;
  wins: { host: number; guest: number };
  watch: {
    peer: string; total: number; qualified: boolean; clock: number;
    speedMph: number; moves: MoveV[]; clockMax: number;
  } | null;
  fs: { host: FsResultV | null; guest: FsResultV | null; winner: RoundWinner | null } | null;
  raceRound: RaceRoundV | null;
  raceOver: { winner: RoundWinner; wins: { host: number; guest: number }; champ?: string; champName?: string } | null;
  /** THE N-PLAYER ROOM (additive): roster, freestyle queue, /30 leaderboard, race bracket. */
  lobby: LobbyViewV;
  /** The race HEAT in flight in an N-member room (null in a 2-device race). */
  heat: { i: number; a: string; b: string; laneA: 0 | 1; ta: number | null | undefined; tb: number | null | undefined; } | null;
  heatResult: { round: number; a: string; b: string; ta: number | null; tb: number | null; aw: string } | null;
}

/** What the net layer needs from the game (implemented in main.ts). */
export interface NetHooks {
  myName(): string;
  track(): { id: string; name: string };
  switchTrack(id: string): void;
  /** The local truck's live run numbers (freestyle judging while running). */
  liveRun(): { phase: string; clockUsed: number; total: number; qualified: boolean; moves: MoveV[]; speedMph: number };
  /**
   * Fill `out` with the local truck's pose that gets streamed: body transform + speed AND the
   * per-wheel block (suspension travel, steer angle, wheel spin rate) plus the steer mode.
   * 15 Hz, no allocation — `out` is reused.
   */
  poseOut(out: PoseOut): void;
  /** The truck this device is driving (the garage pick) — streamed so the peer's ghost wears it. */
  truckId(): string;
  /** Put the PEER's truck id on the ghost truck. Called once per change, never per packet. */
  ghostBody(id: string): void;
  /** Seconds on the local run clock (0 outside a run). Cheap: read at 15 Hz. */
  runClock(): number;
  /** Start the local judged run now: the 2:00 freestyle run, or the 60 s 2-WHEEL SKILLS section. */
  localRunStart(mode?: NetMode): void;
  localRunAbort(): void;
  /** Park/hide the local truck and point the camera at the ghost (watching the peer). */
  watchBegin(peerName: string): void;
  /** `hold` = leave the peer's truck standing in the arena (freestyle: his turn just ended). */
  watchEnd(hold?: boolean): void;
  /** Start one race heat on lane 0, with the 3-2-1 held until `startAtLocal` (perf.now ms). */
  localRaceRound(round: number, startAtLocal: number, peerName: string): void;
  localRaceStop(): void;
  /** The second truck, as the remote ghost. */
  ghostTruck(): Truck | null;
  /** False when the loaded track has no authored racing layout (RACE is gated on one). */
  raceOk?(): boolean;
  /** Where the ghost should be DRAWN for a peer position in race mode (its own lane). */
  ghostMap(x: number, z: number): { x: number; z: number } | null;
  onGhostHide(): void;
  /** Put the game screen back after a net match ends or is abandoned (menu up, heat stopped). */
  matchExit?(): void;
  /** The peer's finish time for the round in flight (the racing HUD prints it). */
  peerRaceTime?(t: number | null): void;
  toast(text: string, kind?: 'info' | 'win' | 'lose'): void;
}

interface Envelope {
  f: string;            // sender id (role + random)
  q: number;            // seq
  t: string;            // message type
  [k: string]: any;
}

// ============================================================ the session ===

export class NetSession {
  state: NetState = 'closed';
  role: NetRole | null = null;
  code = '';
  myId = '';
  myName = '';
  peerId = '';
  peerName = '';
  mode: NetMode = 'freestyle';
  trackId = '';
  trackName = '';
  phase: MatchPhase = 'lobby';
  peerLost = false;
  rttMs = 0;
  open = false;                 // lobby overlay visible (UI owns the actual element)

  // ---- THE N-PLAYER ROOM (additive — PROTO_VER stays 3, the roster/protocol lives in src/lobby.ts) --
  /** Host-authoritative roster + freestyle queue + /30 leaderboard + race bracket. */
  lobby = new LobbyModel();
  /**
   * Member id of the freestyle RUNNER in an N-member room ('' = a 2-device match, where the runner
   * is whichever ROLE the turn names — exactly as before). Every "am I the one driving?" test goes
   * through `amRunner()`, so the pairwise rule is untouched when this is ''.
   */
  runnerId = '';
  /**
   * Member id whose POSES this device accepts ('' = the pairwise rule: the other ROLE). ONE pose
   * stream is drawn at a time — the runner's while watching, the opponent's in a race heat — so a
   * 4-member room costs the same single ghost a 2-member room does.
   */
  poseFromId = '';
  /** The race HEAT in flight in an N-member room (null in a 2-device race). */
  heat: { i: number; a: string; b: string; laneA: 0 | 1 } | null = null;
  /** The two racers' finish times for the heat (undefined = not reported yet, null = DNF). */
  heatTime: { a: number | null | undefined; b: number | null | undefined } = { a: undefined, b: undefined };
  /** The heat's decided result (what the round card shows). */
  heatResult: { round: number; a: string; b: string; ta: number | null; tb: number | null; aw: string } | null = null;
  /** True once the host's roster contains this device (a guest's knock is over). */
  inRoster = false;
  /** performance.now() of the last message from the room's HOST device (dead-room detection). */
  hostSeenAt = 0;
  /** Counters for `__NET.stats()` / the headless checks. */
  lobbyJoinSent = 0; lobbyRosterSent = 0; lobbyRosterRecv = 0; lobbyTurnSent = 0; lobbyHeatSent = 0;
  private rosterAt = 0;
  /** Members that have already left (so a `lobby/leave` followed by its `bye` is ONE event). */
  private goneIds: string[] = [];

  // ---- protocol version + the two trucks (PROTO_VER 2) ----
  /** My own truck id (the garage pick): streamed with every handshake so the ghost wears it. */
  localTruckId = '';
  /** The peer's truck id as it last told us — what the ghost's body is swapped to. */
  peerTruckId = '';
  /** True when the peer speaks a different protocol version (see notePeer). */
  protoMismatch = false;
  /** The version the peer reported (0 = it never sent one: an older build). */
  protoPeerVer = 0;
  private protoWarned = false;
  /** True while `hintText` is the protocol warning, so it can be taken down again. */
  private protoHintShown = false;

  // ---- WORLD SYNC: the shared arena (freestyle / skills; additive, `ws/snap` + `ws/deb`) ----
  /** Counters for `__NET.stats()` and the headless checks. */
  wsSnapSent = 0; wsSnapRecv = 0; wsDebSent = 0; wsDebRecv = 0;
  wsPanelMoves = 0; wsWreckApplied = 0; wsDebrisPlaced = 0;
  /** The last 8 panel bytes the peer reported (PANEL_IDS order) — what the peer shell was given. */
  peerPanels: number[] = [0, 0, 0, 0, 0, 0, 0, 0];
  /** How many wrecks the peer's snapshots have driven so far (reads liveCrush().list). */
  wsWreckCount = 0;
  private wsAt = 0;
  private wsPanelsOut: number[] = [0, 0, 0, 0, 0, 0, 0, 0];
  private wsPanelsSent: number[] = [-1, -1, -1, -1, -1, -1, -1, -1];
  private wsDebSentRow: { [k: string]: number[] } = {};
  private wsWrecks: number[] = [];        // 8 numbers per wreck, NaN until primed
  private wsRead: number[] = [0, 0, 0, 0, 0, 0, 0, 0];
  private wsWreckPrimed = false;
  private wsShadowDirty = false;
  private peerShellBody: any = null;

  // freestyle
  turn: NetRole | null = null;
  fsHost: FsResultV | null = null;
  fsGuest: FsResultV | null = null;
  fsWinner: RoundWinner | null = null;
  watch = { peer: '', total: 0, qualified: false, clock: 0, speedMph: 0, moves: [] as MoveV[], clockMax: 120, lastMoveAt: 0 };
  turnStartLocal = 0;
  /**
   * FREESTYLE ROUND ID — the shared round state the rematch clock reset hangs on.
   *
   * The HOST is authoritative: every `startMatch()` (a start OR a rematch) bumps it and stamps it
   * on `fs/begin`, `fs/turn`, `fs/result`, `fs/score`, `fs/ev` and the runner's `pose`. The guest
   * adopts the host's id, so both devices agree which run they are in, and every stamped message
   * carrying an OLDER id is a leftover from the previous run (a 200/400 ms repeat, a broker
   * duplicate, a reordered packet) and is dropped instead of touching the round in flight.
   *
   * It never goes back to 0: the counter is monotonic for the life of the page, so a stale id can
   * never be mistaken for the current round after a re-host / re-join. 0 = no round yet.
   */
  fsRound = 0;
  /**
   * The round id this device has already armed its own judged run for (0 = none).
   *
   * This replaced `turnStartedByMe`, a one-way latch that was NEVER cleared: the guest set it on
   * the first run and then skipped `localRunStart()` on every rematch, so the second player's
   * clock never zeroed and its truck never ran. Arming is per ROUND now — a rematch bumps
   * `fsRound`, so `runArmedRound !== fsRound` and the clock is reset on both devices, every time.
   */
  runArmedRound = 0;
  /** The round id whose local run already ENDED (the re-arm safety net must not restart it). */
  runDoneRound = 0;

  // race
  round = 0;
  wins = { host: 0, guest: 0 };
  raceRound: RaceRoundV | null = null;
  raceOver: { winner: RoundWinner; wins: { host: number; guest: number }; champ?: string; champName?: string } | null = null;
  startAtLocal = 0;
  myFinish: number | null | undefined = undefined;      // undefined = not reported yet
  peerFinish: number | null | undefined = undefined;
  private graceTimer: any = null;

  // diagnostics
  sent = 0;
  got = 0;
  posesOut = 0;
  posesIn = 0;
  /** Poses received with no `w` block (a v1 peer): the wheels cannot be driven from those. */
  posesWithoutWheels = 0;
  /** Poses received with no `e` block (a v2 peer): its engine cannot be heard. */
  posesWithoutEngine = 0;
  lastPoseSentAt = 0;
  lastScoreSentAt = 0;
  /** When the freestyle re-arm safety net last looked (see tick). */
  private fsArmCheckAt = 0;
  peerLastSeen = 0;
  /** performance.now() of the last message from the device we are paired WITH (see onText). */
  peerIdSeenAt = 0;
  joinsSeen = 0;
  private lastMovesN = 0;

  readonly poses = new PoseBuffer();
  /**
   * The PEER's truck as sound (PROTO_VER 3): filled in applyGhost() every frame from the same
   * play-out sample the ghost is drawn from, read by main.ts's audio block. Reused object.
   */
  readonly peerAudio: PeerAudioV = {
    on: false, takeover: false, rpm: 0, throttle: 0, speedMps: 0, gear: 0,
    grind: 0, sputter: 0, extra: { gear: 1, suspIn: [0, 0, 0, 0], slipMax: 0 },
    land: 0, landS: 0, bottomOut: 0, crush: 0, backfire: 0,
    totals: { land: 0, bottomOut: 0, crush: 0, backfire: 0 },
    run: { moves: [] }, clockLeft: 0, runEnded: false, endReason: '',
  };
  /** The peer's credited moves THIS turn, in order — what the crowd reacts to while watching. */
  private peerMoveStats: Array<{ id: string; family: string; pts: number; tier?: number; name?: string }> = [];
  /** The peer's one-shot counters as last reported (the delta is what fires a local one-shot). */
  private peerCnt = [-1, -1, -1, -1];
  /** Set for one frame when a watched run ends, so the crowd gets its end-of-run reaction. */
  private peerEnded = false;
  private peerEndReason = '';
  private link: MqttLink | null = null;
  private seq = 0;
  private seen = new Set<string>();
  private seenOrder: string[] = [];
  private timers: any[] = [];
  private pending: { at: number; text: string }[] = [];
  private beaconAt = 0;
  private hbAt = 0;
  private pingAt = 0;
  private offsetEst = 0;          // hostClock - localClock (ms)
  private offsetRtt = Infinity;
  private hostNowSkew = 0;
  onChange: (() => void) | null = null;

  constructor(private h: NetHooks) {}

  // ---------------------------------------------------------------- lifecycle ---

  /** HOST: open a room with a fresh code and start advertising it. */
  host(code = randomCode(), keepId = ''): string {
    this.close(true);
    this.role = 'host';
    pairedRole = 'host';                 // lane 0: the regular player grid slot (see netRaceLane)
    this.code = normCode(code);
    this.myId = keepId || ('h' + Math.random().toString(36).slice(2, 8));
    // a device that never typed a driver name still needs a name the OTHER screen can label it
    // with — HOST / GUEST, so the two devices are never both called "YOU"
    this.myName = this.h.myName() || 'HOST';
    this.localTruckId = this.readTruckId();
    const t = this.h.track();
    this.trackId = t.id; this.trackName = t.name;
    this.openLink();
    this.state = 'hosting';
    this.beaconAt = 0;
    // THE ROOM'S FIRST MEMBER IS THE HOST: seat 0, always ready, never pruned (close() emptied it)
    this.lobby.addMember(this.myId, this.myName, this.localTruckId, performance.now());
    // the room outlives this document: a reload mid-match (or a track switch) resumes it
    saveSession({ role: 'host', code: this.code, mode: this.mode, id: this.myId });
    this.changed();
    return this.code;
  }

  /** GUEST: join the room `code` (dialling the same topic). */
  join(code: string, keepId = ''): boolean {
    const c = normCode(code);
    if (c.length < CODE_LEN) return false;
    this.close(true);
    this.role = 'guest';
    pairedRole = 'guest';                // lane 1: the grid slot the AI starts from
    this.code = c;
    this.myId = keepId || ('g' + Math.random().toString(36).slice(2, 8));
    this.myName = this.h.myName() || 'GUEST';
    this.localTruckId = this.readTruckId();
    this.openLink();
    this.state = 'joining';
    this.beaconAt = 0;
    this.joinAt = performance.now();
    this.joinHinted = false;
    this.busyN = 0;
    saveSession({ role: 'guest', code: this.code, mode: this.mode, id: this.myId });
    this.changed();
    return true;
  }

  /** Leave the room entirely (publishes a bye so the other side is not left hanging). */
  leave(): void {
    // THE BYE MUST ACTUALLY LEAVE. `send()` repeated it through timers that close() then cleared,
    // and the socket was closed in the same tick, so the other device got nothing and sat on a
    // dead ghost until its 3 s heartbeat gave up. Publish it three times on the link that is
    // still open, then stop that link 0.5 s later.
    const link = this.link;
    if (this.state !== 'closed' && link) {
      // `lobby/leave` is the roster half of the bye: an N-member room's host drops this member and
      // plays on, where a 2-device peer's `bye` ends the match (an older build ignores both)
      for (let i = 0; i < 3; i++) {
        const text = JSON.stringify({ f: this.myId, q: ++this.seq, t: i === 0 ? 'lobby/leave' : 'bye', name: this.myName });
        if (i === 0) link.publish(text);
        else setTimeout(() => { try { link.publish(text); } catch { /* gone */ } }, 170 * i);
      }
      setTimeout(() => { try { link.stop(); } catch { /* gone */ } }, 620);
    }
    this.link = null;
    this.close(true);
    this.peerLost = false;
    this.hint('');
    saveSession(null);
    this.changed();
  }

  /**
   * Stop whatever match is on screen: the ghost back in the park, the local heat stopped, the
   * watch ended, the watcher's own truck un-hidden. Every exit path (leave, a re-host, a join, a
   * new peer, a track change) runs through here — before this, leaving a race mid-heat left the
   * second truck DRAWN in the world and the local heat still timing a run nobody would ever hear.
   */
  private teardownMatch(): void {
    const ph = this.phase;
    if (ph === 'fs-watch') { try { this.h.watchEnd(); } catch { /* cosmetic */ } }
    else if (ph === 'fs-run') { try { this.h.localRunAbort(); } catch { /* cosmetic */ } }
    else if (ph === 'race' || ph === 'race-round' || ph === 'race-over') {
      try { this.h.localRaceStop(); } catch { /* cosmetic */ }
    }
    try { this.h.matchExit?.(); } catch { /* cosmetic */ }
    this.ghostHide();
    this.phase = 'lobby';
    this.turn = null;
    // the MATCH is gone, the ROOM is not: the roster (and the /30 leaderboard) survive a match
    // ending — a queue that finishes, a bracket that ends or a peer that left mid-run all come
    // back to the same people in the same lobby
    this.runnerId = ''; this.poseFromId = '';
    this.heat = null; this.heatTime = { a: undefined, b: undefined }; this.heatResult = null;
    pairedLane = null;
    for (let k = 0; k < 4; k++) this.peerCnt[k] = -1;
  }
  private close(silent = false): void {
    pairedRole = null;                    // no role, no lane: racing.ts falls back to lane 0
    pairedLane = null;
    // a NEW transport session is a new ROOM: the roster, the queue, the board and the bracket all
    // start empty (teardownMatch() — a match ending — keeps the people, see there)
    this.lobby.reset();
    this.runnerId = ''; this.poseFromId = '';
    this.heat = null; this.heatTime = { a: undefined, b: undefined }; this.heatResult = null;
    this.inRoster = false; this.hostSeenAt = 0; this.rosterAt = 0;
    if (this.phase !== 'lobby' || this.turn !== null) this.teardownMatch();
    for (const tm of this.timers) clearTimeout(tm);
    this.timers = [];
    if (this.graceTimer) { clearTimeout(this.graceTimer); this.graceTimer = null; }
    if (this.link) { this.link.stop(); this.link = null; }
    this.pending = [];
    this.poses.clear();
    this.seen.clear(); this.seenOrder = [];
    this.state = 'closed';
    this.peerId = ''; this.peerName = '';
    this.rttMs = 0; this.offsetEst = 0; this.offsetRtt = Infinity;
    this.mode = 'freestyle';
    this.fsHost = null; this.fsGuest = null; this.fsWinner = null;
    this.watch = { peer: '', total: 0, qualified: false, clock: 0, speedMph: 0, moves: [], clockMax: 120, lastMoveAt: 0 };
    this.round = 0; this.wins = { host: 0, guest: 0 };
    this.raceRound = null; this.raceOver = null;
    this.myFinish = undefined; this.peerFinish = undefined;
    this.startAtLocal = 0;
    // a new transport session starts from round 0 — the freestyle round id is monotonic for the
    // life of the PAIRING, so no message from the room we just left can be mistaken for a new one
    this.fsRound = 0;
    this.runArmedRound = 0;
    this.runDoneRound = 0;
    this.fsArmCheckAt = 0;
    this.peerLastSeen = 0;
    this.peerTruckId = '';
    this.protoMismatch = false;
    this.protoPeerVer = 0;
    this.protoWarned = false;
    this.protoHintShown = false;
    this.resetGhostWheels();
    this.resetPeerAudio();
    if (!silent) this.changed();
  }

  private openLink(): void {
    const link = new MqttLink({
      brokers: BROKERS,
      topic: `${TOPIC_ROOT}/${this.code}/m`,
      clientId: 'mj' + Math.random().toString(36).slice(2, 10),
      onMessage: (text) => this.onText(text),
      onState: () => this.changed(),
    });
    this.link = link;
    link.start();
  }

  get linkUp(): boolean { return !!this.link && this.link.up; }
  get brokersUp(): number { return this.link ? this.link.upCount : 0; }
  /** Best (lowest) client-to-client round trip seen — the clock-sync sample. */
  get rttMin(): number { return Number.isFinite(this.offsetRtt) ? Math.round(this.offsetRtt) : 0; }

  private changed(): void { try { this.onChange?.(); } catch { /* UI must never break net */ } }

  // ------------------------------------------------- protocol version + truck ids ---

  /** The local truck id, trimmed to something safe to put on the wire. */
  private readTruckId(): string {
    try { return String(this.h.truckId?.() || '').trim().toLowerCase().slice(0, 32); } catch { return ''; }
  }

  /** The two fields every handshake message carries: protocol version + my truck id. */
  private hs(): { pv: number; tid: string } {
    return { pv: PROTO_VER, tid: this.localTruckId };
  }

  /** main.ts tells us the local garage pick changed: re-announce it at once (not per beacon). */
  localTruckChanged(id?: string): void {
    const next = String(id ?? this.readTruckId()).trim().toLowerCase().slice(0, 32);
    if (next === this.localTruckId) return;
    this.localTruckId = next;
    if (this.state === 'paired' && !this.peerLost) this.send({ t: 'tid', ...this.hs() }, 2);
    this.changed();
  }

  /**
   * Every handshake message from the peer goes through here: check its protocol version and take
   * its truck id.
   *
   * A peer that does not send `pv` (or sends another one) is an older build: its pose stream has
   * no wheel block, so the ghost's tyres would sit still and its suspension would not move. That
   * is REPORTED (protoMismatch + a toast + the lobby status line) rather than left to look like a
   * physics bug — the match itself keeps working, positions still interpolate.
   */
  private notePeer(env: Envelope, role: NetRole): void {
    if (role === this.role) return;                 // another device claiming my role: ignore
    const pv = Number(env.pv);
    this.protoPeerVer = Number.isFinite(pv) ? pv : 0;
    if (this.protoPeerVer !== PROTO_VER) {
      this.protoMismatch = true;
      if (!this.protoWarned) {
        this.protoWarned = true;
        const msg = this.protoPeerVer === 0
          ? OLD_BUILD_HINT
          : `version mismatch: this build is v${PROTO_VER}, the other device is v${this.protoPeerVer}. ` +
            `Wheels, suspension and engine sound will not sync — update both devices.`;
        this.protoHintShown = true;
        this.hint(msg);
        this.h.toast?.(msg, 'lose');
      }
    } else if (this.protoMismatch) {
      // the peer is back on our protocol (or was only mis-heard once): take the warning down
      this.protoMismatch = false;
      if (this.protoHintShown) { this.protoHintShown = false; this.hintText = ''; }
    }
    this.setPeerTruck(String(env.tid ?? ''));
  }

  /** The peer's garage pick: swap the ghost's body once per change (never per pose packet). */
  private setPeerTruck(raw: string): void {
    const id = raw.trim().toLowerCase().slice(0, 32);
    if (id === this.peerTruckId) return;
    this.peerTruckId = id;
    if (!id) return;
    try { this.h.ghostBody?.(id); } catch (e) { console.warn('[net] could not put the peer truck on the ghost', e); }
    this.changed();
  }

  // ---------------------------------------------------------------- messaging ---

  private send(msg: { t: string; [k: string]: any }, repeat = 1): void {
    if (!this.link) return;
    const env: Envelope = { f: this.myId, q: ++this.seq, ...msg };
    const text = JSON.stringify(env);
    this.sent++;
    if (repeat <= 1) { this.link.publish(text); return; }
    // reliability without QoS: publish now, then again (idempotent, deduped on receipt)
    this.link.publish(text);
    for (let i = 1; i < repeat; i++) {
      const tm = setTimeout(() => { this.link?.publish(text); }, 200 * i);
      this.timers.push(tm);
    }
  }

  /** Outgoing payload (test/measurement hook). */
  rawSend(msg: { t: string; [k: string]: any }): void { this.send(msg, 1); }

  private onText(text: string): void {
    let env: Envelope;
    try { env = JSON.parse(text) as Envelope; } catch { return; }
    if (!env || typeof env.t !== 'string' || !env.f) return;
    if (env.f === this.myId) return;                       // the broker echoes our own publishes
    const key = env.f + ':' + env.q;
    if (this.seen.has(key)) return;                        // duplicate from the second broker
    this.seen.add(key); this.seenOrder.push(key);
    if (this.seenOrder.length > 400) { this.seen.delete(this.seenOrder.shift() as string); }
    this.got++;
    const nowP = performance.now();
    // a message from a HOST-prefixed device is the room's host (only a host has an `h` id): the
    // guest's dead-room test watches this, not the single peer's lastSeen
    if (env.f[0] === 'h') this.hostSeenAt = nowP;
    // THE HOST'S ROSTER: any message from a member refreshes it (hb is every 400 ms), and a
    // handshake message carries its name + truck id, so a garage pick shows up in the lobby at once
    const hsMsg = HANDSHAKE_TYPES.indexOf(env.t) >= 0;
    const isMember = this.role === 'host' && this.lobby.has(env.f);
    let dirty = false;
    if (isMember) {
      const m0 = this.lobby.get(env.f) as MemberV;
      const n0 = m0.name, t0 = m0.truckId;
      this.lobby.touch(env.f, nowP, hsMsg ? String(env.name || '') : '', hsMsg ? String(env.tid || '') : '');
      if (m0.name !== n0 || m0.truckId !== t0) { dirty = true; this.publishRoster(true); }
    }
    // the paired peer's own clock — the 2-device match's dead-peer timer reads THIS, so a second
    // member's heartbeat must not keep a dead peer alive
    if (!isMember || env.f === this.peerId) this.peerLastSeen = nowP;
    if (this.peerLost) { this.peerLost = false; this.hint(`reconnected`); dirty = true; }
    // pose + heartbeat arrive ~18 times a second and change nothing the lobby shows: re-rendering
    // the overlay (and building a whole NetView) for them was ~20 wasted view() allocations a second
    const quiet = env.t === 'pose' || env.t === 'hb' || env.t === 'ws/snap' || env.t === 'ws/deb';

    const role = env.f[0] === 'h' ? 'host' : 'guest';
    // Whoever we were paired with has gone quiet and a DIFFERENT device is talking in the room (the
    // host re-hosted on the same code, or a new guest turned up after the old one left): the old
    // pair is dead, so drop it and let the handshake pick up the new device. Before this the guest
    // kept its stale host id and ignored the new host for ever — the room looked occupied and dead.
    if (this.peerId && env.f !== this.peerId && nowP - this.peerIdSeenAt > 1200 && !this.lobby.has(env.f)) {
      this.peerId = '';
      this.peerName = '';
      this.peerLost = false;
      if (this.state === 'paired') this.state = this.role === 'guest' ? 'joining' : 'hosting';
      if (this.phase !== 'lobby') this.teardownMatch();
      this.hint('');
      dirty = true;
    }
    else if (this.peerId && env.f === this.peerId) this.peerIdSeenAt = nowP;
    // protocol version + the peer's truck id ride on every handshake message (PROTO_VER 2).
    // In an N-member room only the PAIRED peer speaks for the version and for the ghost's body:
    // every other member's truck id belongs in the ROSTER (the ghost wears the RUNNER's truck).
    if (hsMsg) {
      if (!this.peerId || env.f === this.peerId) this.notePeer(env, role);
    }
    switch (env.t) {
      case 'host':    this.onHostBeacon(env, role); break;
      case 'join':    this.onJoin(env, role); break;
      case 'welcome': this.onWelcome(env, role); break;
      case 'ack':     this.onAck(env, role); break;
      case 'ready':   this.onReady(env, role); break;
      case 'busy':    this.onBusy(); break;
      case 'hb':      break;
      case 'ping':    this.send({ t: 'pong', t0: env.t0, t1: Date.now() }); break;
      case 'pong':    this.onPong(env); break;
      case 'bye':     this.onBye(role, env.f); break;
      // ---- THE N-PLAYER ROOM (additive: an older build hits `default: break` and plays the
      //      2-device match it always played; PROTO_VER stays 3) ----
      case 'lobby/join':   this.onLobbyJoin(env); break;
      case 'lobby/roster': this.onLobbyRoster(env); break;
      case 'lobby/ready':  this.onLobbyReady(env); break;
      case 'lobby/leave':  this.onLobbyLeave(env, role); break;
      case 'lobby/turn':   this.onLobbyTurn(env, role); break;
      case 'lobby/score':  this.onLobbyScore(env, role); break;
      case 'lobby/seed':   this.onLobbySeed(env, role); break;
      case 'lobby/heat':   this.onLobbyHeat(env, role); break;
      case 'pose':    this.onPose(env); break;
      case 'fs/score': this.onScore(env); break;
      case 'fs/ev':   this.onMove(env); break;
      case 'fs/begin': this.onFsBegin(env, role); break;
      case 'fs/turn': this.onFsTurn(env, role); break;
      case 'fs/result': this.onFsResult(env, role); break;
      case 'ws/snap': this.onWorldSnap(env); break;
      case 'ws/deb':  this.onWorldDebris(env); break;
      case 'rc/round': this.onRaceRound(env, role); break;
      case 'rc/finish': this.onRaceFinish(env, role); break;
      case 'rc/result': this.onRaceResult(env, role); break;
      case 'rc/over': this.onRaceOver(env, role); break;
      case 'rc/rematch': this.onRematchReq(); break;
      case 'tid':     break;                  // handled by notePeer() above
      case 'reset':   this.onReset(role); break;
      default: break;
    }
    if (!quiet || dirty) this.changed();
  }

  // ---------------------------------------------------------------- pairing ---

  private onHostBeacon(env: Envelope, role: NetRole): void {
    if (this.role !== 'guest' || role !== 'host') return;
    if (this.state === 'paired' && this.peerId && this.peerId !== env.f) return;
    // keep asking to join until the host welcomes us
    if (this.state === 'joining') this.send({ t: 'join', name: this.myName, ...this.hs() }, 1);
    this.joinsSeen++;
  }

  /**
   * SEAT A DEVICE IN THE ROOM (host). Returns false when the room is past LOBBY_MAX, which is now
   * the ONLY thing `busy` means: a second device asking for the code used to be refused outright
   * (that WAS the two-player cap), and it is now seated — up to LOBBY_CAP seats, then as a
   * spectator. Idempotent: a member that knocks again only refreshes its lastSeen / name / truck.
   */
  private seatMember(env: Envelope, name: string, truckId: string, now: number): boolean {
    const gi = this.goneIds.indexOf(env.f);
    if (gi >= 0) this.goneIds.splice(gi, 1);          // it came back: forget the old bye
    const had = this.lobby.get(env.f);
    if (had) {
      const n0 = had.name, t0 = had.truckId;
      this.lobby.touch(env.f, now, name, truckId);
      if (had.name !== n0 || had.truckId !== t0) this.publishRoster(true);
      return true;
    }
    const added = this.lobby.addMember(env.f, name, truckId, now);
    if (!added) return false;
    this.h.toast?.(`${added.name} joined${added.overflow ? ` · spectating (${LOBBY_CAP} seats taken)` : ''}`, 'info');
    this.publishRoster(true);
    return true;
  }

  private onJoin(env: Envelope, role: NetRole): void {
    if (this.role !== 'host' || role !== 'guest') return;
    this.joinsSeen++;
    const nowJ = performance.now();
    const nm = String(env.name || 'BROTHER').slice(0, 14).toUpperCase();
    const tid = String(env.tid || '').trim().toLowerCase().slice(0, 32);
    // the ROOM'S CAP lives in the roster now (`busy` = past LOBBY_MAX, seats + spectators)
    if (!this.seatMember(env, nm, tid, nowJ)) {
      this.send({ t: 'busy', full: 1, cap: LOBBY_CAP }, 1);
      return;
    }
    // THE PAIRED PEER is the FIRST seated guest. Every pairwise flow (a 2-device match, the
    // rematch handshake, an older build that only knows `join`) still runs through it, untouched.
    const first = !this.peerId || this.peerId === env.f || !this.lobby.has(this.peerId);
    if (first) {
      // a `join` from the peer we are ALREADY paired with means it restarted (a reload): the match
      // it was in is gone, so void it here too instead of racing against a ghost that cannot answer
      const reHandshake = this.state === 'paired' && this.peerId === env.f && this.phase !== 'lobby';
      const freshPeer = this.state !== 'paired' || this.peerId !== env.f || reHandshake;
      this.peerId = env.f;
      this.peerIdSeenAt = nowJ;
      this.peerName = nm;
      if (freshPeer && this.phase !== 'lobby') {
      // a room that is mid-match (or showing a result card from the last one) starts clean:
      // the new peer has never seen this match, so the host voids it and says so
        this.teardownMatch();
        this.send({ t: 'reset', reason: 'new peer' }, 2);
        this.hint(reHandshake ? `${this.peerName} reconnected — the match was reset` : '');
      }
      if (this.state !== 'paired') {
        this.state = 'paired';
        this.peerLost = false;
        this.h.toast?.(`${this.peerName} joined`, 'info');
      }
    }
    this.sendWelcome();
    this.changed();
  }

  private sendWelcome(): void {
    const t = this.h.track();
    this.trackId = t.id; this.trackName = t.name;
    this.send({ t: 'welcome', name: this.myName, mode: wireMode(this.mode), sk: skillFlag(this.mode), trackId: this.trackId, trackName: this.trackName, ...this.hs() }, 2);
  }

  private onWelcome(env: Envelope, role: NetRole): void {
    if (this.role !== 'guest' || role !== 'host') return;
    if (this.peerId && this.peerId !== env.f) return;
    this.peerId = env.f;
    this.peerIdSeenAt = performance.now();
    this.peerName = String(env.name || 'HOST').slice(0, 14).toUpperCase();
    this.mode = modeOf(env) ?? 'freestyle';
    this.trackId = String(env.trackId || '');
    this.trackName = String(env.trackName || '');
    if (this.state !== 'paired') {
      if (this.phase !== 'lobby') this.teardownMatch();
      this.state = 'paired';
      this.peerLost = false;
      this.hint('');
      this.send({ t: 'ack', name: this.myName, ...this.hs() }, 2);
      this.h.toast?.(`joined ${this.peerName}`, 'info');
    }
    this.changed();
  }

  private onAck(env: Envelope, _role: NetRole): void {
    if (this.role !== 'host') return;
    if (!this.peerId) this.peerId = env.f;
    if (this.peerId !== env.f) return;
    this.peerName = String(env.name || this.peerName || 'BROTHER').slice(0, 14).toUpperCase();
    this.send({ t: 'ready', mode: wireMode(this.mode), sk: skillFlag(this.mode), trackId: this.trackId, trackName: this.trackName, ...this.hs() }, 1);
  }

  private onReady(env: Envelope, role: NetRole): void {
    if (this.role !== 'guest' || role !== 'host') return;
    this.mode = modeOf(env) ?? this.mode;
    this.trackId = String(env.trackId || this.trackId);
    this.trackName = String(env.trackName || this.trackName);
  }

  /**
   * A `busy` is a SOFT refusal the first time: the device holding the other seat may be the one
   * that just reloaded (it comes back with a new id), so the guest keeps its place in the queue and
   * knocks again a moment later. A second `busy` means the room really is full and it closes.
   */
  private onBusy(): void {
    if (this.role !== 'guest') return;
    this.busyN++;
    if (this.busyN === 1) {
      this.hint('that room already has two trucks — knocking again');
      this.beaconAt = performance.now() + 2000;
      this.changed();
      return;
    }
    this.hint('that room already has two trucks');
    saveSession(null);
    this.close(true);
    this.state = 'closed';
    this.busyN = 0;
    this.open = true;
    this.changed();
  }

  /**
   * The match in flight is VOID (the peer left, the link died, the track changed, a new peer
   * arrived): stop it cleanly and stay in the room so a re-pair can start a fresh one. Before
   * this the phase stayed at 'race' with a frozen ghost and no way back except closing the tab.
   */
  private abandon(reason: string): void {
    if (this.phase !== 'lobby') this.teardownMatch();
    this.open = true;
    this.hint(reason);
    this.changed();
  }
  private onBye(role: NetRole, id = ''): void {
    if (role === this.role) return;
    // a member that ALREADY left with `lobby/leave` (the same leave publishes both, 170 ms apart):
    // nothing more to do — without this the trailing bye tore down a match that had just lost one
    // of four drivers
    if (id && this.goneIds.indexOf(id) >= 0) return;
    // IN AN N-MEMBER ROOM a bye is ONE member gone, not the room: it leaves the roster and the
    // others play on (a 2-device room keeps the behaviour it always had — the peer is gone)
    if (this.role === 'host' && id && (this.lobby.isLobby() || this.lobby.has(id))) {
      const nm = this.memberName(id);
      if (this.lobby.has(id)) { this.lobby.remove(id); this.noteGone(id); this.afterMemberGone(id); }
      this.hint(`${nm} left the room`);
      this.changed();
      return;
    }
    this.peerLost = true;
    this.peerName = this.peerName || 'PEER';
    this.abandon(`${this.peerName} left the match`);
  }
  private onReset(role: NetRole): void {
    if (role === this.role) return;
    if (this.phase !== 'lobby') { this.teardownMatch(); this.hint('the match was reset'); }
    this.open = true;
    this.changed();
  }

  private hint(s: string): void { this.hintText = s; }
  hintText = '';
  private joinAt = 0;
  private joinHinted = false;
  /** Consecutive `busy` answers for this room (see onBusy). */
  private busyN = 0;

  // ============================================================ THE N-PLAYER ROOM ===
  //
  // Everything below is ADDITIVE: a 2-device room (roster of two, or a peer that never sent a
  // `lobby/*` message at all) takes exactly the code paths it took before, and an OLDER build
  // breaks on the unknown message TYPES in onText's `default:` — `PROTO_VER` stays 3.
  //
  //   lobby/join    guest -> room    "seat me" (repeated every beacon until it is in a roster)
  //   lobby/roster  host -> all      the WHOLE roster on any change + a 1.5 s slow tick
  //   lobby/ready   member -> host   READY to be scheduled (the host is always ready)
  //   lobby/leave   member -> host   leave the room (the roster shrinks, no orphan ghost)
  //   lobby/turn    host -> all      the FREESTYLE queue: who runs now, and the rest of the queue
  //   lobby/score   host -> all      the /30 leaderboard for the session, best first
  //   lobby/seed    host -> all      racing: the random seed, the pool and the shuffled order
  //   lobby/heat    host -> all      racing: which two drivers race, on which lane, and the GO time
  //
  // HOST-AUTHORITATIVE: only the host mutates the roster, the queue, the board or the bracket.
  // Every other device replaces its copy from those messages, so two devices can never disagree.

  /** Is this device driving? The runner's id in an N-room, the ROLE in a 2-device match. */
  private amRunner(): boolean {
    return this.runnerId ? this.runnerId === this.myId : this.turn === this.role;
  }
  /** Public for the controller's run-end guard (main.ts's hook). */
  isLocalRunner(): boolean { return this.amRunner(); }

  memberName(id: string): string {
    const m = this.lobby.get(id);
    return m ? m.name : (id ? id.slice(0, 6).toUpperCase() : 'PEER');
  }
  private runnerName(): string {
    if (!this.runnerId) return '';
    const m = this.lobby.get(this.runnerId);
    return m ? m.name : '';
  }
  /** Am I one of the two drivers in the race heat in flight? */
  private heatRacer(): boolean {
    const h = this.heat;
    return !!h && (this.myId === h.a || this.myId === h.b);
  }
  /** Am I WATCHING a race heat (the 3rd and 4th member of a 4-player room)? */
  heatWatch(): boolean { return !!this.heat && !this.heatRacer(); }

  /** HOST: publish the whole roster (on any change, and every 1.5 s so a dropped one heals). */
  private publishRoster(force = false): void {
    if (this.role !== 'host' || this.state === 'closed') return;
    const now = performance.now();
    if (!force && now - this.rosterAt < 1500) return;
    this.rosterAt = now;
    this.lobbyRosterSent++;
    this.send({
      t: 'lobby/roster',
      m: this.lobby.wireMembers(),
      cap: LOBBY_CAP, max: LOBBY_MAX,
      qu: this.lobby.queue.slice(), rn: this.lobby.runner,
    });
  }

  /** HOST: a guest knocking for a seat (its `join` beacon may be lost; this one is cheaper). */
  private onLobbyJoin(env: Envelope): void {
    if (this.role !== 'host') return;
    const now = performance.now();
    const nm = String(env.name || 'DRIVER').slice(0, 14).toUpperCase();
    const tid = String(env.tid || '').trim().toLowerCase().slice(0, 32);
    if (!this.seatMember(env, nm, tid, now)) { this.send({ t: 'busy', full: 1, cap: LOBBY_CAP }, 1); return; }
    // the FIRST seated device is the PAIRED peer, and a room with a guest in it is PAIRED (a
    // guest that only ever knocks with `lobby/join` must still be able to start a match)
    if (!this.peerId || !this.lobby.has(this.peerId)) {
      this.peerId = env.f;
      this.peerIdSeenAt = now;
      this.peerName = this.memberName(env.f);
    }
    if (this.state !== 'paired') {
      this.state = 'paired';
      this.peerLost = false;
      this.sendWelcome();
    }
    this.changed();
  }

  /** GUEST: the host's roster is the truth — replace ours with it. */
  private onLobbyRoster(env: Envelope): void {
    if (this.role === 'host') return;             // the host owns the roster
    if (env.f[0] !== 'h') return;                 // only the room's host speaks for it
    const now = performance.now();
    this.lobbyRosterRecv++;
    this.lobby.fromWire(env.m, now);
    if (Array.isArray(env.qu)) this.lobby.queue = env.qu.map((x: any) => String(x));
    this.lobby.runner = String(env.rn || '');
    if (this.lobby.has(this.myId)) {
      if (!this.inRoster) { this.inRoster = true; this.hint(''); }
      if (this.state !== 'paired') { this.state = 'paired'; this.peerLost = false; }
    }
    const hid = this.lobby.hostId();
    if (hid && !this.peerId) { this.peerId = hid; this.peerIdSeenAt = now; this.peerName = this.memberName(hid); }
    this.changed();
  }

  private onLobbyReady(env: Envelope): void {
    if (this.role !== 'host') return;
    if (!this.lobby.has(env.f)) return;
    if (this.lobby.setReady(env.f, !!env.rd)) this.publishRoster(true);
  }

  private onLobbyLeave(env: Envelope, _role: NetRole): void {
    if (this.role !== 'host') return;
    const id = env.f;
    const nm = this.memberName(id);
    if (!this.lobby.remove(id)) { if (this.lobby.isLobby()) this.noteGone(id); return; }
    this.noteGone(id);
    this.afterMemberGone(id);
    this.hint(`${nm} left the room`);
    this.publishRoster(true);
    this.changed();
  }

  /** Remember an id that has left, so its trailing `bye` is not read as a second departure. */
  private noteGone(id: string): void {
    if (!id || this.goneIds.indexOf(id) >= 0) return;
    this.goneIds.push(id);
    if (this.goneIds.length > 12) this.goneIds.shift();
  }

  /**
   * HOST: one member is gone (a `bye`, a `lobby/leave`, or it went silent past the heartbeat).
   * The room carries on: the roster shrinks, the paired peer moves to another seated member, a run
   * or a heat it was in the middle of is VOIDED (a DNF for a racer — never an orphan ghost: the
   * ghost is hidden by teardownMatch()/endWatch()).
   */
  private afterMemberGone(id: string): void {
    const now = performance.now();
    if (this.peerId === id) {
      const next = this.lobby.seated().find((m) => m.id !== this.myId);
      this.peerId = next ? next.id : '';
      this.peerName = next ? next.name : '';
      this.peerIdSeenAt = now;
      this.peerLastSeen = now;
    }
    if (this.runnerId === id && (this.phase === 'fs-run' || this.phase === 'fs-watch' || this.phase === 'fs-done')) {
      // THE RUNNER LEFT: the run is void — the host goes back to the lobby with the queue intact
      this.teardownMatch();
      this.lobby.runner = '';
      this.lobby.queue = this.lobby.queue.filter((q) => q !== id);
      this.open = true;
      this.publishRoster(true);
      this.publishScores();
      return;
    }
    if (this.heat && (this.heat.a === id || this.heat.b === id)) {
      // A RACER LEFT MID-HEAT: it is a DNF and the heat is decided on the other driver's time
      if (this.heat.a === id) this.heatTime.a = null; else this.heatTime.b = null;
      this.decideHeatIfHost();
      return;
    }
    this.publishRoster(true);
  }

  /** HOST: drop the members that have gone quiet (a closed tab, a lost phone, a plane). */
  private pruneLobby(now: number): void {
    if (this.role !== 'host') return;
    const gone = this.lobby.prune(now, PEER_TIMEOUT_MS);
    if (!gone.length) return;
    for (const id of gone) { this.noteGone(id); this.afterMemberGone(id); }
    this.publishRoster(true);
    this.changed();
  }

  /** Point the pose filter AND the ghost's body at the runner (once per turn, never per packet). */
  private syncRunnerPose(): void {
    if (!this.runnerId) { this.poseFromId = ''; return; }
    this.poseFromId = this.runnerId;
    const m = this.lobby.get(this.runnerId);
    // THE GHOST WEARS THE RUNNER'S TRUCK: the same one-shot body swap a 2-device match uses
    // (race.applyGhostBody through the ghostBody hook) — the roster is where the id comes from
    if (m && m.truckId) this.setPeerTruck(m.truckId);
  }

  /** GUEST: the host handed the freestyle queue on (or ended it). */
  private onLobbyTurn(env: Envelope, role: NetRole): void {
    if (role !== 'host' || this.role === 'host') return;
    const r = Math.round(Number(env.r) || 0);
    const rid = String(env.rid || '');
    if (Array.isArray(env.qu)) this.lobby.queue = env.qu.map((x: any) => String(x));
    this.lobby.runner = rid;
    this.lobbyTurnSent++;
    if (env.done) {
      // THE QUEUE IS FINISHED: the leaderboard is the result card
      this.runnerId = ''; this.turn = null;
      if (this.phase === 'fs-watch') this.endWatch();
      this.phase = 'fs-done';
      this.open = true;
      this.changed();
      return;
    }
    if (r > 0) this.fsRound = Math.max(this.fsRound, r);
    this.resetMatch();
    this.runnerId = rid;
    this.turn = rid[0] === 'h' ? 'host' : 'guest';
    this.phase = 'fs-run';
    this.turnStartLocal = performance.now();
    if (this.amRunner()) this.armLocalRun();
    else this.beginWatching();
    this.changed();
  }

  private onLobbyScore(env: Envelope, role: NetRole): void {
    if (role !== 'host' || this.role === 'host') return;
    this.lobby.fromWireScores(env.rows);
    this.changed();
  }

  /** GUEST: the race seeding. The bracket is REBUILT from (pool, seed), never trusted off the wire. */
  private onLobbySeed(env: Envelope, role: NetRole): void {
    if (role !== 'host' || this.role === 'host') return;
    const seed = Number(env.seed) >>> 0;
    const pool = Array.isArray(env.ids) ? env.ids.map((x: any) => String(x)) : [];
    const order = Array.isArray(env.order) ? env.order.map((x: any) => String(x)) : [];
    // the shuffle is a pure function of the pool and the seed (src/lobby.ts), so a client can
    // CHECK the seeding instead of believing it — same seed, same bracket, on every device
    const want = shuffleSeeded(pool, seed);
    const ok = want.length === order.length && want.every((v, i) => v === order[i]);
    this.lobby.installBracket(ok ? order : want, seed);
    this.changed();
  }

  /** GUEST: the host announced a race HEAT (two drivers, a lane each, and the GO wall clock). */
  private onLobbyHeat(env: Envelope, role: NetRole): void {
    if (role !== 'host' || this.role === 'host') return;
    const a = String(env.a || ''), b = String(env.b || '');
    if (!a || !b) return;
    const laneA = Number(env.laneA) === 1 ? 1 : 0;
    this.resetMatchKeepMode();
    this.heat = { i: Number(env.i) | 0, a, b, laneA };
    this.heatTime = { a: undefined, b: undefined };
    this.heatResult = null;
    this.round = Math.max(1, Math.round(Number(env.hn) || 1));
    this.lobby.heatI = this.heat.i;
    this.raceRound = null; this.raceOver = null;
    this.myFinish = undefined; this.peerFinish = undefined;
    this.poses.clear();
    this.resetGhostWheels();
    this.resetPeerAudio();
    this.phase = 'race';
    this.open = false;
    const hostMs = Number(env.startAt) || (Date.now() + RACE_LEAD_MS);
    const local = this.hostToLocal(hostMs);
    this.startAtLocal = performance.now() + (local - Date.now());
    this.enterHeat();
    this.changed();
  }

  /**
   * Put THIS device into the heat: the two racers start their own heat on the lane the host gave
   * them (lane 0 is the player's grid slot, lane 1 the one the AI starts from — netRaceLane() now
   * honours the assignment, so two GUESTS can be paired); everybody else WATCHES the first
   * racer's ghost from the side of the arena.
   */
  private enterHeat(): void {
    const h = this.heat;
    if (!h) return;
    if (this.heatRacer()) {
      const mineA = this.myId === h.a;
      pairedLane = (mineA ? h.laneA : (1 - h.laneA)) as 0 | 1;
      this.poseFromId = mineA ? h.b : h.a;
      const other = this.lobby.get(this.poseFromId);
      if (other && other.truckId) this.setPeerTruck(other.truckId);
      this.h.localRaceRound(this.round, this.startAtLocal, this.memberName(this.poseFromId));
    } else {
      // A WATCHER: no heat of its own — its truck is parked and it follows the FIRST racer's
      // ghost, at that truck's real pose on its own lane (the ghost is NOT lane-projected here)
      pairedLane = 0;
      this.poseFromId = h.a;
      const ga = this.lobby.get(h.a);
      if (ga && ga.truckId) this.setPeerTruck(ga.truckId);
      this.h.watchBegin(this.memberName(h.a));
      // the overlay STAYS UP for a heat watcher: there is no /30 watch strip in a race, so this
      // slim card ("HEAT n — A vs B — you are watching" + LEAVE) is the only thing on screen
      this.open = true;
    }
  }

  /** HOST: start the freestyle QUEUE (the ready seated members, host first, then seat order). */
  private startLobbyFreestyle(): void {
    const q = this.lobby.buildQueue();
    this.lobby.queue = q.slice();
    const rid = q[0] || this.myId;
    this.lobby.runner = rid;
    this.runnerId = rid;
    this.fsRound++;
    this.phase = 'fs-run';
    this.turn = rid[0] === 'h' ? 'host' : 'guest';
    this.turnStartLocal = performance.now();
    this.lobbyTurnSent++;
    this.send({ t: 'lobby/turn', rid, r: this.fsRound, qu: q.slice() }, 3);
    if (this.amRunner()) this.armLocalRun();
    else this.beginWatching();
    this.changed();
  }

  /** HOST: the run is over — the board takes the score and the queue moves on by itself. */
  private lobbyAfterRun(): void {
    if (this.role !== 'host') return;
    this.runnerId = '';
    this.turn = null;
    const next = this.lobby.shiftRunner();
    if (next) {
      this.resetMatch();
      this.runnerId = next;
      this.lobby.runner = next;
      this.fsRound++;
      this.phase = 'fs-run';
      this.turn = next[0] === 'h' ? 'host' : 'guest';
      this.turnStartLocal = performance.now();
      this.lobbyTurnSent++;
      this.send({ t: 'lobby/turn', rid: next, r: this.fsRound, qu: this.lobby.queue.slice() }, 3);
      if (this.amRunner()) this.armLocalRun();
      else this.beginWatching();
    } else {
      // THE QUEUE IS DONE: the /30 leaderboard is the result card
      this.phase = 'fs-done';
      this.turn = null;
      this.open = true;
      this.send({ t: 'lobby/turn', rid: '', done: 1, r: this.fsRound }, 2);
    }
    this.changed();
  }

  private publishScores(): void {
    if (this.role !== 'host') return;
    this.send({ t: 'lobby/score', rows: this.lobby.wireScores() }, 2);
  }

  /** HOST: seed a BRACKET (a 4-player race is two 2-lane heats, then a final). */
  private startLobbyBracket(): void {
    const ids = this.lobby.buildQueue();
    if (ids.length < 2) { this.hint('two ready drivers are needed to seed a bracket'); this.changed(); return; }
    const seed = randomSeed();
    this.lobby.seedBracket(ids, seed);
    this.send({ t: 'lobby/seed', seed, ids: ids.slice(), order: this.lobby.order.slice() }, 3);
    this.startLobbyHeat();
  }

  /** HOST: run the bracket's next heat, or crown the champion when there is none left. */
  private startLobbyHeat(): void {
    const h = this.lobby.currentHeat();
    if (!h || this.lobby.over) { this.lobbyRaceOver(); return; }
    const hn = this.lobby.nextHeatNo();
    this.resetMatchKeepMode();
    this.heat = { i: h.i, a: h.a, b: h.b, laneA: h.laneA };
    this.heatTime = { a: undefined, b: undefined };
    this.heatResult = null;
    this.round = hn;
    this.raceRound = null; this.raceOver = null;
    this.myFinish = undefined; this.peerFinish = undefined;
    this.poses.clear();
    this.resetGhostWheels();
    this.resetPeerAudio();
    this.phase = 'race';
    this.open = false;
    const startAt = Date.now() + RACE_LEAD_MS;
    this.startAtLocal = performance.now() + RACE_LEAD_MS;
    this.lobbyHeatSent++;
    heatLabelText = h.round <= 1 ? `SEMIFINAL ${h.i + 1} · HEAT ${hn}` : `FINAL · HEAT ${hn}`;
    this.send({ t: 'lobby/heat', i: h.i, rnd: h.round, hn, a: h.a, b: h.b, laneA: h.laneA, startAt }, 3);
    this.enterHeat();
    this.changed();
  }

  /** HOST: both racers have reported (or went quiet) — decide the heat. A dead heat is replayed. */
  private decideHeatIfHost(): void {
    if (this.role !== 'host' || !this.heat || this.phase !== 'race') return;
    const ta = this.heatTime.a, tb = this.heatTime.b;
    if (ta === undefined || tb === undefined) {
      // one has not reported: the same 22 s grace window a 2-device round uses, then a DNF
      if (!this.graceTimer) {
        this.graceTimer = setTimeout(() => {
          this.graceTimer = null;
          if (this.heatTime.a === undefined) this.heatTime.a = null;
          if (this.heatTime.b === undefined) this.heatTime.b = null;
          this.decideHeatIfHost();
          this.changed();
        }, 22000);
      }
      return;
    }
    if (this.graceTimer) { clearTimeout(this.graceTimer); this.graceTimer = null; }
    const h = this.heat;
    let win = '';
    if (ta !== null && tb !== null) win = ta === tb ? '' : (ta < tb ? h.a : h.b);   // a TIE is replayed
    else if (ta !== null) win = h.a;
    else if (tb !== null) win = h.b;
    const rec = {
      round: this.round, a: h.a, b: h.b, ta, tb, aw: win,
      winner: (win ? (win[0] === 'h' ? 'host' : 'guest') : 'draw') as RoundWinner,
    };
    this.heatResult = { round: this.round, a: h.a, b: h.b, ta, tb, aw: win };
    this.phase = 'race-round';
    this.open = true;
    this.lobby.recordHeat(win, ta, tb);
    try { this.h.localRaceStop(); } catch { /* cosmetic */ }
    this.send({ t: 'rc/result', ...rec }, 3);
    this.changed();
  }

  /** HOST: the bracket is decided — crown the champion and show the bracket. */
  private lobbyRaceOver(): void {
    const champ = this.lobby.champ();
    const wins = { host: 0, guest: 0 };
    if (champ) { if (champ[0] === 'h') wins.host = 1; else wins.guest = 1; }
    this.raceOver = {
      winner: champ ? ((champ[0] === 'h' ? 'host' : 'guest') as RoundWinner) : 'draw',
      wins, champ, champName: this.memberName(champ),
    };
    this.phase = 'race-over';
    this.open = true;
    try { this.h.localRaceStop(); } catch { /* cosmetic */ }
    this.send({ t: 'rc/over', winner: this.raceOver.winner, wins, champ }, 3);
    this.changed();
  }

  /** The lobby's state, for the UI and for `__NET.view()` / `__NET.stats()`. */
  lobbyView(): LobbyViewV {
    const host = this.lobby.hostId();
    const members: LobbyMemberV[] = this.lobby.members.map((m) => ({
      id: m.id, name: m.name, truckId: m.truckId, ready: m.ready, seat: m.seat,
      overflow: m.overflow, you: m.id === this.myId, host: m.id === host,
      runner: m.id === this.runnerId, score: this.lobby.scoreOf(m.id),
    }));
    const me = this.lobby.get(this.myId);
    return {
      cap: LOBBY_CAP, max: LOBBY_MAX, seats: this.lobby.seatsUsed(), full: this.lobby.isFull(),
      isLobby: this.lobby.isLobby(),
      members,
      queue: this.lobby.queue.slice(),
      runnerId: this.runnerId || this.lobby.runner,
      runnerName: this.runnerName(),
      scores: this.lobby.scores.map((s) => ({ ...s })),
      seed: this.lobby.seed, order: this.lobby.order.slice(),
      bracket: this.lobby.wireBracket(),
      heat: this.heat ? { ...this.heat, ta: this.heatTime.a, tb: this.heatTime.b } : null,
      heatResult: this.heatResult ? { ...this.heatResult } : null,
      spectating: !!me && me.overflow,
      over: this.lobby.over,
    };
  }

  // ---------------------------------------------------------------- clock sync ---

  private onPong(env: Envelope): void {
    const now = Date.now();
    const t0 = Number(env.t0) || 0;
    const t1 = Number(env.t1) || 0;
    const rtt = Math.max(0, now - t0);
    this.rttMs = Math.round(rtt);
    if (rtt <= this.offsetRtt + 4) {
      this.offsetRtt = rtt;
      this.offsetEst = t1 - (t0 + rtt / 2);      // hostClock - localClock
    }
  }

  /** Convert a host wall-clock stamp into this device's Date.now() scale. */
  hostToLocal(hostMs: number): number { return hostMs - this.offsetEst; }
  localToHost(localMs: number): number { return localMs + this.offsetEst; }

  // ---------------------------------------------------------------- per-frame ---

  /**
   * Called once per rendered frame. Drives beacons, heartbeats, the pose stream (15 Hz), the
   * score tick (2 Hz) and the ghost interpolation. Allocation-free.
   */
  tick(now: number, dt: number): void {
    // ---- queued critical repeats ----
    if (this.pending.length) {
      for (let i = this.pending.length - 1; i >= 0; i--) {
        if (this.pending[i].at <= now) { this.link?.publish(this.pending[i].text); this.pending.splice(i, 1); }
      }
    }
    if (this.state === 'closed') return;
    if (!this.linkUp) { this.changed(); return; }

    // ---- pairing beacons ----
    if (now >= this.beaconAt) {
      this.beaconAt = now + 700;
      if (this.role === 'host') {
        const t = this.h.track();
        if (this.trackId && t.id !== this.trackId && this.state === 'paired' && this.phase !== 'lobby') {
          // the host is authoritative for the track: changing it voids the match in flight, and the
          // guest is told so it follows onto the new track (its reload re-pairs it)
          this.trackId = t.id; this.trackName = t.name;
          this.teardownMatch();
          this.send({ t: 'reset', reason: 'track' }, 2);
          this.changed();
        }
        this.trackId = t.id; this.trackName = t.name;
        this.send({ t: 'host', name: this.myName, mode: this.mode, trackId: this.trackId, trackName: this.trackName, ver: 1, ...this.hs() });
      } else if (this.role === 'guest' && this.state === 'joining') {
        this.send({ t: 'join', name: this.myName, ...this.hs() });
      } else if (this.role === 'guest' && this.state === 'paired') {
        // keep the host's view of us fresh (and recover from a lost ack)
        this.send({ t: 'ack', name: this.myName, ...this.hs() });
      }
      // ---- THE N-PLAYER ROOM, per beacon ----
      // a guest knocks for a seat until the host's roster contains it (an unknown message TYPE to
      // an older host, which simply never answers — the 2-device match still works)
      if (this.role === 'guest' && !this.inRoster) {
        this.lobbyJoinSent++;
        this.send({ t: 'lobby/join', name: this.myName, ...this.hs() });
      }
      // the host republishes the roster on change and, here, whenever 1.5 s have gone by
      if (this.role === 'host' && this.lobby.members.length > 1) this.publishRoster(false);
    }

    // ---- a code nobody is hosting: say so instead of "looking for MJ-XXXX…" for ever ----
    if (this.state === 'joining' && !this.joinHinted && this.joinAt > 0 && now - this.joinAt > 9000) {
      this.joinHinted = true;
      this.hint(`no host on ${displayCode(this.code)} yet — check the code`);
      this.changed();
    }
    if (this.state !== 'paired') return;

    // ---- heartbeat + dead-peer detection ----
    if (now >= this.hbAt) {
      this.hbAt = now + HB_MS;
      this.send({ t: 'hb', ...this.hs() });
      if (this.lobby.isLobby()) {
        // AN N-MEMBER ROOM: silence is per MEMBER. The host prunes the silent ones and voids only
        // what they were in the middle of; a guest watches the HOST (the room is gone without it).
        if (this.role === 'host') this.pruneLobby(now);
        else if (this.hostSeenAt && now - this.hostSeenAt > PEER_TIMEOUT_MS && !this.peerLost) {
          this.peerLost = true;
          this.abandon('the host disconnected');
        }
      } else if (this.peerLastSeen && now - this.peerLastSeen > PEER_TIMEOUT_MS && !this.peerLost) {
        this.peerLost = true;
        this.abandon(`${this.peerName || 'PEER'} disconnected`);
      }
    }
    // ---- RTT / clock offset ----
    if (now >= this.pingAt) {
      this.pingAt = now + 1500;
      this.send({ t: 'ping', t0: Date.now() });
    }

    // ---- outgoing pose (only while I am the one driving) ----
    if (this.amDriving()) {
      if (now - this.lastPoseSentAt >= 1000 / POSE_HZ - POSE_SEND_TOL_MS) {
        this.lastPoseSentAt = now;
        this.sendPose();
      }
    }
    // ---- outgoing live score (freestyle runner, 2 Hz) ----
    if (this.amRunningFreestyle() && now - this.lastScoreSentAt >= 450) {
      this.lastScoreSentAt = now;
      const live = this.h.liveRun();
      this.send({ t: 'fs/score', r: this.fsRound, sc: Math.round(live.total * 10) / 10, q: live.qualified ? 1 : 0, c: Math.round(live.clockUsed * 10) / 10 });
      this.emitNewMoves(live.moves);
    }
    // ---- freestyle: my run must be armed for THIS round ----
    // The arm normally comes from fs/begin (the host) or fs/turn (the guest). If a turn message is
    // lost or reordered, this device would sit in fs-run with the PREVIOUS run's clock and no way
    // to drive — the "the clock will not reset so the other player cannot run" report. Arming is
    // cheap and per round, so check a few times a second and re-arm if the round was not armed.
    if (this.phase === 'fs-run' && this.amRunner() && !this.peerLost
      && this.runArmedRound !== this.fsRound && this.runDoneRound !== this.fsRound
      && now - this.fsArmCheckAt >= 250) {
      this.fsArmCheckAt = now;
      if (this.h.liveRun().phase !== 'running') {
        this.armLocalRun();
        this.changed();
      }
    }
  }

  /** Am I the runner (freestyle) / a racer right now — i.e. should I stream my pose? */
  private amDriving(): boolean {
    if (this.peerLost) return false;
    if (this.phase === 'fs-run') return this.amRunner();
    // A RACE HEAT: only the two drivers stream. In a 2-device race `heat` is null (both drive);
    // in an N-member bracket the two watching members stream NOTHING, so a 4-member room sends
    // the same ONE pose stream a 2-member room does.
    if (this.phase === 'race') return this.heat ? this.heatRacer() : true;
    return false;
  }

  private amRunningFreestyle(): boolean {
    if (this.phase !== 'fs-run' || !this.amRunner() || this.peerLost) return false;
    return this.h.liveRun().phase === 'running';
  }

  /** Pose of the LOCAL truck, straight from the Jolt body (what the renderer interpolates). */
  private poseOut: PoseOut = {
    x: 0, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1, v: 0,
    suspM: [0, 0, 0, 0], steer: [0, 0, 0, 0], omega: [0, 0, 0, 0], mode: 0, flags: 0,
    rpm: 0, thr: 0, gear: 0, grind: 0, sputter: 0, cnt: [0, 0, 0, 0], landS: 0,
    handbrake: 0, wheelLost: 0, steerMode: 0,
  };
  /**
   * The `w` block, reused so the 15 Hz encode allocates nothing: send() serialises it immediately
   * and only publishes the resulting text.
   */
  private wBlock: number[] = [0, 0, 0, 0, 128, 128, 128, 128, 0, 0, 0, 0, 0, 0];
  /** The `e` block (PROTO_VER 3), reused the same way. */
  private eBlock: number[] = [0, 0, 1, 0, 0, 0, 0, 0, 0];

  /**
   * Stream one pose at 15 Hz.
   *
   * `p` is the body transform (mm / 3 dp), `v` the speed and `c` the run clock — unchanged since
   * protocol 1. `w` is the per-wheel block added in protocol 2, 16 small ints:
   *
   *   w[0..3]   suspension length, (m - 0.19) / 0.004          -> 0..255, 4 mm per step
   *   w[4..7]   live steer angle, deg * 3 + 128                 -> 0..255, 1/3 deg per step
   *   w[8..11]  wheel angular velocity, rad/s * 2, +-250        -> 0.5 rad/s per step
   *   w[12]     steer mode: 0 FWD, 1 4WS, 2 CRAB
   *   w[13]     flags: bit 0 handbrake, bits 1..4 wheel lost
   *
   * That is ~55 bytes of the ~200-byte message: the ghost's tyres spin, its wheels steer (rear
   * ones too, in 4WS/CRAB) and its suspension and axles move, from 15 Hz samples interpolated and
   * extrapolated on the receiving side.
   *
   * `e` is the ENGINE block added in protocol 3, 9 small ints (~30 bytes) — everything the other
   * device needs to HEAR this truck:
   *
   *   e[0]      rpm / 32                                        -> 0..255, 32 rpm a step
   *   e[1]      throttle * 255                                  -> 0..255
   *   e[2]      gear + 1                                        -> 0 reverse, 1 N, 2 first, 3 second
   *   e[3]      grind * 15 << 4 | sputter * 15                  -> the two damage audio levers
   *   e[4]      landings (mod 256)      e[5]  last landing strength * 255
   *   e[6]      bottom-outs (mod 256)   e[7]  crushes (mod 256)     e[8]  backfires (mod 256)
   *
   * The counters are what make the peer's hits audible on the other device: the receiver keeps
   * the last value and fires the matching local one-shot (impact / bottomOut / crush / backfire)
   * on a delta, so an event can never be missed twice and a dropped packet costs nothing.
   */
  private sendPose(): void {
    if (!this.h.poseOut) return;
    this.h.poseOut(this.poseOut);
    const o = this.poseOut;
    if (!Number.isFinite(o.x)) return;
    this.posesOut++;
    const w = this.wBlock;
    for (let i = 0; i < 4; i++) {
      w[i] = qByte((o.suspM[i] - SUSP_Q0) / SUSP_QSTEP);
      w[4 + i] = qByte(o.steer[i] * RAD2DEG * STEER_QSCALE + STEER_QBIAS);
      w[8 + i] = qClamp(o.omega[i] * OMEGA_QSCALE, OMEGA_QMAX);
    }
    w[12] = qByte(o.steerMode);
    w[13] = qByte((o.handbrake > 0.5 ? 1 : 0) | ((o.wheelLost & 15) << 1));
    const e = this.eBlock;
    e[0] = qByte(o.rpm / RPM_QSTEP);
    e[1] = qByte((o.thr > 0 ? o.thr : 0) * THR_QSCALE);
    e[2] = qByte(o.gear + 1);
    e[3] = qByte((qByte((o.grind > 0 ? o.grind : 0) * DMG_QSCALE) << 4) | qByte((o.sputter > 0 ? o.sputter : 0) * DMG_QSCALE));
    e[4] = o.cnt[0] & 255;
    e[5] = qByte((o.landS > 0 ? o.landS : 0) * LAND_QSCALE);
    e[6] = o.cnt[1] & 255;
    e[7] = o.cnt[2] & 255;
    e[8] = o.cnt[3] & 255;
    this.send({
      t: 'pose',
      ts: Math.round(performance.now()),
      p: [
        Math.round(o.x * 1000) / 1000, Math.round(o.y * 1000) / 1000, Math.round(o.z * 1000) / 1000,
        Math.round(o.qx * 1000) / 1000, Math.round(o.qy * 1000) / 1000,
        Math.round(o.qz * 1000) / 1000, Math.round(o.qw * 1000) / 1000,
      ],
      v: Math.round(o.v * 10) / 10,
      c: Math.round(this.h.runClock() * 100) / 100,
      w,
      e,
      r: this.phase === 'fs-run' ? this.fsRound : 0,   // 0 = a race pose: no freestyle round to stamp
    });
  }

  private emitNewMoves(moves: MoveV[]): void {
    if (moves.length <= this.lastMovesN) return;
    for (let i = this.lastMovesN; i < moves.length; i++) {
      const m = moves[i];
      // f / i / tr ride along so the watcher's crowd can react to the move the way the judges did
      this.send({ t: 'fs/ev', r: this.fsRound, n: m.n, p: m.p, f: m.f, i: m.i, tr: m.tr });
    }
    this.lastMovesN = moves.length;
  }

  private onPose(env: Envelope): void {
    const p = env.p;
    if (!Array.isArray(p) || p.length < 7) return;
    if (this.phase !== 'fs-watch' && this.phase !== 'race' && this.phase !== 'race-round') return;
    // WHO MAY POSE US: in an N-member room exactly ONE member — the runner while watching, the
    // opponent in a heat, the first racer for a watcher (poseFromId). A 2-device match leaves
    // poseFromId empty and keeps the rule it always had: the pose belongs to the other ROLE.
    if (this.poseFromId) {
      if (env.f !== this.poseFromId) return;
    } else if (this.phase === 'fs-watch' && (env.f[0] === 'h' ? 'host' : 'guest') === this.role) return;
    if (this.phase === 'fs-watch' && !this.fsRoundOk(env)) return;   // a pose from the run before: drop it
    this.posesIn++;
    const now = performance.now();
    // the per-wheel block (PROTO_VER 2). A peer that does not send one is an old build: its wheels
    // stay still, and notePeer() has already said so out loud.
    const w = Array.isArray(env.w) ? env.w : null;
    const suspM = [0, 0, 0, 0], steer = [0, 0, 0, 0], omega = [0, 0, 0, 0];
    let mode = 0, flags = 0;
    if (w && w.length >= 14) {
      for (let i = 0; i < 4; i++) {
        suspM[i] = SUSP_Q0 + (Number(w[i]) || 0) * SUSP_QSTEP;
        steer[i] = ((Number(w[4 + i]) || 0) - STEER_QBIAS) / STEER_QSCALE * DEG2RAD;
        omega[i] = (Number(w[8 + i]) || 0) / OMEGA_QSCALE;
      }
      mode = Math.max(0, Math.min(2, Number(w[12]) | 0));
      flags = Number(w[13]) | 0;
    }
    if (!w) this.posesWithoutWheels++;
    // the engine block (PROTO_VER 3): a v2 peer sends none, so its engine stays silent and
    // notePeer() has already said why
    const e = Array.isArray(env.e) ? env.e : null;
    let rpm = 0, thr = 0, gear = 0, grind = 0, sputter = 0, landS = 0;
    const cnt = [0, 0, 0, 0];
    if (e && e.length >= 9) {
      rpm = (Number(e[0]) || 0) * RPM_QSTEP;
      thr = (Number(e[1]) || 0) / THR_QSCALE;
      gear = (Number(e[2]) || 0) - 1;
      const dmg = Number(e[3]) | 0;
      grind = (dmg >> 4) / DMG_QSCALE;
      sputter = (dmg & 15) / DMG_QSCALE;
      cnt[0] = Number(e[4]) & 255;
      landS = (Number(e[5]) || 0) / LAND_QSCALE;
      cnt[1] = Number(e[6]) & 255;
      cnt[2] = Number(e[7]) & 255;
      cnt[3] = Number(e[8]) & 255;
    } else {
      this.posesWithoutEngine++;
    }
    // `ts` is the sender's own monotonic clock (ms). The buffer turns it into a play-out time on
    // THIS device's timeline; a peer that sends no `ts` (an older build) keeps its arrival time.
    const sentAt = Number(env.ts) || 0;
    this.poses.push({
      t: now, s: sentAt, a: now,
      x: +p[0], y: +p[1], z: +p[2],
      qx: +p[3], qy: +p[4], qz: +p[5], qw: +p[6],
      v: Number(env.v) || 0,
      suspM, steer, omega, mode, flags,
      rpm, thr, gear, grind, sputter, cnt, landS,
    });
    if (this.phase === 'fs-watch') {
      this.watch.clock = Number(env.c) || 0;
      this.watch.speedMph = Number(env.v) || 0;
    }
  }

  private onScore(env: Envelope): void {
    if (this.phase !== 'fs-watch') return;
    if (this.poseFromId && env.f !== this.poseFromId) return;   // only the runner I am watching
    if (!this.fsRoundOk(env)) return;         // the previous run's score: drop it (never re-write the clock)
    this.watch.total = Number(env.sc) || 0;
    this.watch.qualified = !!env.q;
    this.watch.clock = Number(env.c) || this.watch.clock;
  }

  private onMove(env: Envelope): void {
    if (this.phase !== 'fs-watch') return;
    if (this.poseFromId && env.f !== this.poseFromId) return;   // only the runner I am watching
    if (!this.fsRoundOk(env)) return;
    const n = String(env.n || '').slice(0, 28);
    const p = Number(env.p) || 0;
    if (!n) return;
    // the judges' family / id / tier ride with the name: the watcher's crowd reacts to the move
    // the way the scoring did (a backflip is an air horn, a crush chain is a PA call)
    const f = String(env.f || '').slice(0, 16);
    const i = String(env.i || '').slice(0, 24);
    const tr = Number(env.tr) || 0;
    const rec: MoveV = { n, p };
    if (f) rec.f = f;
    if (i) rec.i = i;
    if (tr) rec.tr = tr;
    this.watch.moves.push(rec);
    if (this.watch.moves.length > 14) this.watch.moves.shift();
    // the audio cursor needs the WHOLE log (audio.setRun reads it by index), so it keeps its own
    // uncapped list, reset with the turn
    if (this.peerMoveStats.length < 400) {
      this.peerMoveStats.push({ id: i || n, family: f || 'style', pts: p, tier: tr, name: n });
    }
    this.watch.lastMoveAt = performance.now();
    this.changed();
  }

  /**
   * Apply the interpolated remote pose to the ghost truck (once per rendered frame).
   *
   * The body transform comes straight out of the play-out buffer; the WHEELS come from the `w`
   * block of the same sample:
   *   - suspension travel  -> the hub's local y, so the tyres, the axle rig and the shock shafts
   *     travel exactly as the peer's do;
   *   - steer angle        -> per wheel, so the fronts steer (and the rears in 4WS / CRAB);
   *   - wheel spin         -> the streamed RATE is integrated here, every frame, so the tyres turn
   *     continuously instead of stepping once per 67 ms packet. A first-order follow (80 ms) on
   *     the rate is what stops a late packet from making them jump.
   * All of it goes through Truck.ghostWheels(), the same chassis code updateWheels() runs.
   */
  applyGhost(now: number): boolean {
    const ghost = this.h.ghostTruck();
    if (!ghost) return false;
    if (this.phase !== 'fs-watch' && this.phase !== 'race' && this.phase !== 'race-round') return false;
    if (this.peerLost && this.poses.newestAge(now) > 5000) return false;
    if (!this.poses.hasData) return false;
    // a stream that has gone quiet (a backgrounded phone, a dropped link) must not leave the second
    // truck standing in the world at its last pose — hide it until poses come back
    if (this.poses.newestAge(now) > GHOST_STALE_HIDE_MS) {
      if (ghost.root.visible) ghost.root.visible = false;
      return false;
    }
    const out = this.ghostOut;
    const ok = this.poses.sample(now, this.poses.delay, out);
    if (!ok) return false;
    let gx = out.x, gz = out.z;
    // a 2-device race projects the peer onto the OTHER LANE; a member WATCHING a heat does not
    // project at all (there is no heat of its own, and the racer is drawn where it really is)
    if (this.phase !== 'fs-watch' && !this.heatWatch()) {
      const mapped = this.h.ghostMap(gx, gz);
      if (mapped) { gx = mapped.x; gz = mapped.z; }
    }
    ghost.root.position.set(gx, out.y, gz);
    ghost.root.quaternion.set(out.qx, out.qy, out.qz, out.qw);
    ghost.root.visible = true;

    // ---- the wheels ----
    const dt = this.ghostAt > 0 ? Math.max(0, Math.min(0.1, (now - this.ghostAt) / 1000)) : 0;
    this.ghostAt = now;
    const k = dt > 0 ? 1 - Math.exp(-dt / GHOST_SPIN_LAG) : 0;
    for (let i = 0; i < 4; i++) {
      this.ghostOmega[i] += (out.omega[i] - this.ghostOmega[i]) * k;
      let a = this.ghostSpin[i] + this.ghostOmega[i] * dt;
      // Jolt wraps its own wheel rotation angle modulo 2 pi and only its sine/cosine reach the
      // drawing, so wrap here too: the numbers never grow and the wheel never rewinds.
      if (a > TAU) a -= TAU; else if (a < -TAU) a += TAU;
      this.ghostSpin[i] = a;
    }
    if (out.mode !== this.ghostMode) {          // 4WS / CRAB: keep the ghost's own mode honest
      this.ghostMode = out.mode;
      try { ghost.setSteerMode(out.mode === 1 ? '4WS' : out.mode === 2 ? 'CRAB' : 'FWD'); } catch { /* cosmetic */ }
    }
    this.ghostPose.wheelLost = (out.flags >> 1) & 15;
    this.ghostHandbrake = (out.flags & 1) === 1;
    try { ghost.ghostWheels(this.ghostPose); } catch { /* cosmetic only */ }
    this.ghostSampleAt = now;
    return true;
  }

  /** Last frame the ghost was actually posed from the play-out buffer (ms). */
  private ghostSampleAt = 0;

  /**
   * The peer's truck as SOUND, once per rendered frame (main.ts reads this in its audio block).
   *
   * Everything is taken from the SAME play-out sample the ghost is drawn from, so the engine note
   * is on the same clock as the truck you can see: rpm and throttle are interpolated between the
   * two packets that bracket the play-out time, the damage levers and gear are the nearer packet's,
   * and the four one-shot counters are read as DELTAS — a landing on the other device becomes one
   * `impact` here, a bottom-out one `bottomOut`, a crushed car one `crush`, a backfire one
   * `backfire`. A dropped packet costs nothing (the counters are absolute, not edges) and the
   * play-out buffer already absorbs the jitter, so the hit lands in step with the drawn truck.
   *
   * Nothing here allocates: the exported `peerAudio` object and its arrays are reused.
   */
  updatePeerAudio(now: number): void {
    const pa = this.peerAudio;
    // one-frame fields are cleared every frame — main.ts reads them exactly once
    pa.land = 0; pa.bottomOut = 0; pa.crush = 0; pa.backfire = 0;
    const ended = this.peerEnded, why = this.peerEndReason;
    this.peerEnded = false;
    pa.runEnded = ended;
    pa.endReason = ended ? why : '';
    const watching = this.phase === 'fs-watch';
    const racing = this.phase === 'race' || this.phase === 'race-round';
    const age = this.poses.newestAge(now);
    const live = (watching || racing) && this.poses.hasData
      && this.ghostSampleAt > 0 && now - this.ghostSampleAt < 250
      && age < PEER_AUDIO_STALE_MS
      && !(this.peerLost && age > 2000);
    if (!live) {
      // no stream (or the peer is gone): the audio fades the peer voice out on its own
      pa.on = false; pa.takeover = false;
      for (let k = 0; k < 4; k++) this.peerCnt[k] = -1;
      return;
    }
    const o = this.ghostOut;
    pa.on = true;
    pa.takeover = watching;
    pa.rpm = o.rpm;
    pa.throttle = o.thr;
    pa.speedMps = o.v > 0 ? o.v * 0.44704 : 0;
    pa.gear = o.gear;
    pa.grind = o.grind;
    pa.sputter = o.sputter;

    // ---- the world layer's inputs, derived from the same sample ----
    // suspension travel in inches for the clunk/knock detectors, and the tyre slip ratio the way
    // the game computes it (|omega * R - v| / max(3, |v|), worst wheel) from the streamed wheel
    // rate and road speed — no new numbers on the wire for either.
    const ex = pa.extra;
    ex.gear = Math.max(-1, Math.round(o.gear));
    for (let i = 0; i < 4; i++) ex.suspIn[i] = o.suspM[i] / 0.0254;
    let slip = 0;
    const v = pa.speedMps;
    for (let i = 0; i < 4; i++) {
      const s = Math.abs(o.omega[i] * TRUCK.wheelRadius - v) / Math.max(3, Math.abs(v));
      if (s > slip) slip = s;
    }
    ex.slipMax = slip > 1 ? 1 : slip;

    // ---- their hits, as counter deltas (the first frame only latches) ----
    const c = o.cnt;
    if (this.peerCnt[0] < 0) {
      for (let k = 0; k < 4; k++) this.peerCnt[k] = c[k];
    } else {
      for (let k = 0; k < 4; k++) {
        const d = (c[k] - this.peerCnt[k]) & 255;
        this.peerCnt[k] = c[k];
        const n = d > CNT_MAX_STEP ? CNT_MAX_STEP : d;
        if (n <= 0) continue;
        if (k === 0) { pa.land = n; pa.landS = o.landS; pa.totals.land += n; }
        else if (k === 1) { pa.bottomOut = n; pa.totals.bottomOut += n; }
        else if (k === 2) { pa.crush = n; pa.totals.crush += n; }
        else { pa.backfire = n; pa.totals.backfire += n; }
      }
    }

    // ---- the crowd: their credited moves (audio.setRun reads the list by index) + the clock ----
    pa.run.moves = this.peerMoveStats;
    pa.clockLeft = watching ? Math.max(0, this.watch.clockMax - this.watch.clock) : 0;
  }

  private ghostOut: PoseOut = {
    x: 0, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1, v: 0,
    suspM: [0, 0, 0, 0], steer: [0, 0, 0, 0], omega: [0, 0, 0, 0], mode: 0, flags: 0,
    rpm: 0, thr: 0, gear: 0, grind: 0, sputter: 0, cnt: [0, 0, 0, 0], landS: 0,
    handbrake: 0, wheelLost: 0, steerMode: 0,
  };
  /** Spin angles (rad, wrapped) and the followed rate the ghost's wheels are drawn at. */
  private ghostSpin = [0, 0, 0, 0];
  private ghostOmega = [0, 0, 0, 0];
  private ghostMode = -1;
  private ghostAt = 0;
  /** The peer's handbrake as last streamed (diagnostics only — nothing is simulated here). */
  ghostHandbrake = false;
  private ghostPose = { suspM: this.ghostOut.suspM, steer: this.ghostOut.steer, spin: this.ghostSpin, wheelLost: 0 };
  /**
   * The ghost's wheel state as it is being drawn right now — the numbers the verified runs read:
   * the streamed suspension travel and steer angles (from the newest sample) and the spin angles
   * and rates this device is integrating.
   */
  ghostWheelStats(): any {
    const last = this.ghostOut;
    return {
      suspM: last.suspM.map((v) => +v.toFixed(4)),
      suspIn: last.suspM.map((v) => +(v / 0.0254).toFixed(2)),
      steerDeg: last.steer.map((v) => +(v * RAD2DEG).toFixed(2)),
      omegaRad: last.omega.map((v) => +v.toFixed(2)),
      spinRad: this.ghostSpin.map((v) => +v.toFixed(3)),
      spinOmega: this.ghostOmega.map((v) => +v.toFixed(2)),
      mode: ['FWD', '4WS', 'CRAB'][Math.max(0, Math.min(2, last.mode))],
      handbrake: this.ghostHandbrake,
      wheelLost: (last.flags >> 1) & 15,
      active: this.ghostActive,
    };
  }

  /** Clear the ghost's wheel state (a new watch / a new round starts from rest). */
  private resetGhostWheels(): void {
    for (let i = 0; i < 4; i++) { this.ghostSpin[i] = 0; this.ghostOmega[i] = 0; }
    this.ghostAt = 0;
  }

  /** Speed (mph) of the ghost, for the camera's FOV while watching. */
  get ghostSpeedMph(): number { return this.ghostOut.v; }
  get ghostActive(): boolean {
    return (this.phase === 'fs-watch' || this.phase === 'race' || this.phase === 'race-round') && this.poses.hasData;
  }

  // ---------------------------------------------------------------- mode / start ---

  /**
   * READY: put this device in (or out of) the freestyle queue and the race seeding. The HOST is
   * always ready; a guest's READY is a request the host records in the roster and re-publishes.
   */
  setReady(on: boolean): void {
    if (this.role === 'host') return;
    if (this.state === 'closed') return;
    this.send({ t: 'lobby/ready', rd: on ? 1 : 0 }, 2);
    const m = this.lobby.get(this.myId);
    if (m) { m.ready = !!on; }        // an optimistic local echo; the roster corrects it
    this.changed();
  }

  /** HOST: choose the mode (and re-announce it so the guest switches with us). */
  setMode(mode: NetMode): void {
    if (this.role !== 'host') return;
    if (mode !== 'freestyle' && mode !== 'race' && mode !== 'skills') return;
    if (mode === 'race' && this.h.raceOk && !this.h.raceOk()) return;   // no authored course here
    this.mode = mode;
    if (this.state === 'paired') this.send({ t: 'ready', mode: wireMode(this.mode), sk: skillFlag(this.mode), trackId: this.trackId, trackName: this.trackName, ...this.hs() }, 2);
    this.changed();
  }

  startAt: number = 0;   // scheduled start of the next round (local perf.now ms)

  /** HOST: begin the match (freestyle: the host runs first). */
  startMatch(): boolean {
    if (this.role !== 'host' || this.state !== 'paired' || this.peerLost || !this.linkUp) return false;
    if (this.phase !== 'lobby' && this.phase !== 'fs-done' && this.phase !== 'race-over' && this.phase !== 'race-round') return false;
    this.resetMatch();
    if (isTurnMode(this.mode)) {
      // A REMATCH IS A NEW ROUND: bump the shared id first, so every message the previous run
      // still has in flight is stale by the time it lands (see fsRoundOk) and the guest's clock is
      // reset by this round's fs/turn rather than by anything the previous run left behind.
      // SKILLS IS THE SAME SHAPE as freestyle (one device runs, the other watches, host first):
      // the same round id, the same arming, the same messages — `sk` is what tells the other
      // device it is the 2-WHEEL SKILLS event and not a freestyle run.
      this.fsRound++;
      this.phase = 'fs-run';
      this.turn = 'host';
      if (this.lobby.isLobby()) {
        // THE N-PLAYER QUEUE replaces the "host runs, then the guest runs" turn swap — the host
        // publishes `lobby/turn` instead of `fs/begin` (2-device matches never reach this line)
        this.startLobbyFreestyle();
        return true;
      }
      this.send({ t: 'fs/begin', turn: 'host', mode: wireMode(this.mode), sk: skillFlag(this.mode), r: this.fsRound }, 3);
      this.armLocalRun();
    } else if (this.lobby.isLobby()) {
      // RACING WITH N PLAYERS: a BRACKET of 2-lane heats (a 2-device race keeps best-of-3)
      this.startLobbyBracket();
      return true;
    } else {
      this.startRaceRound(1);
    }
    this.changed();
    return true;
  }

  private resetMatch(): void {
    this.fsHost = null; this.fsGuest = null; this.fsWinner = null;
    this.watch = { peer: '', total: 0, qualified: false, clock: 0, speedMph: 0, moves: [], clockMax: this.turnSec(), lastMoveAt: 0 };
    this.round = 0; this.wins = { host: 0, guest: 0 };
    this.raceRound = null; this.raceOver = null;
    this.myFinish = undefined; this.peerFinish = undefined;
    this.lastMovesN = 0;
    // the run is armed per ROUND, so a new round always re-arms (this is what makes a rematch
    // zero the clock on both devices — see runArmedRound)
    this.runArmedRound = 0;
    this.runDoneRound = 0;
    this.poses.clear();
    this.resetPeerAudio();
    if (this.graceTimer) { clearTimeout(this.graceTimer); this.graceTimer = null; }
  }

  /**
   * Is this freestyle message part of the round THIS device is in?
   *
   * Every freestyle message carries `r` = the shared round id (see fsRound). An id OLDER than ours
   * is a leftover from the previous run — the 200/400 ms repeat of an `fs/turn`, a broker
   * duplicate, a reordered pose — and is dropped: a late `fs/turn` used to put the second player
   * into a 'run' the host never started, and a late `fs/score` / pose re-wrote the zeroed clock.
   * An id NEWER than ours means we missed this round's `fs/begin`: adopt it (and reset for it)
   * rather than sit on the last round's result. No id at all = an older build: accept, it cannot
   * be told apart.
   */
  private fsRoundOk(env: Envelope): boolean {
    const r = Math.round(Number(env.r) || 0);
    if (r <= 0 || r === this.fsRound) return true;
    // a NEWER round than ours: we missed its fs/begin — take it, but only while a round is on
    // screen. In the lobby (a fresh pair, a re-pair after a reload) only fs/begin may open one.
    if (r > this.fsRound && this.phase !== 'lobby') { this.fsRound = r; this.resetMatch(); return true; }
    return false;
  }

  /**
   * Arm THIS device's own judged 2:00 run for the current round — once per round, never on a
   * one-way latch. This is the clock reset: the hook runs main's netRunStart(), which calls
   * game.beginEvent() and zeroes the run clock, the scorecard and the move log.
   */
  private armLocalRun(): boolean {
    if (this.runArmedRound === this.fsRound) return false;      // already running this round
    this.runArmedRound = this.fsRound;
    this.runDoneRound = 0;
    this.turnStartLocal = performance.now();
    this.lastMovesN = 0;
    // the MODE decides which run the hook starts: the 2:00 freestyle run or the 60 s 2-WHEEL
    // SKILLS section (main.ts's netRunStart branches on it — game.startSkills vs game.beginEvent)
    try { this.h.localRunStart(this.mode); } catch (e) { console.warn('[net] could not start the local run', e); }
    return true;
  }

  // ---------------------------------------------------------------- freestyle ---

  private onFsBegin(env: Envelope, role: NetRole): void {
    if (role === this.role) return;
    if (this.role !== 'guest') return;
    // fs/begin DEFINES the round (a start OR a rematch): adopt the host's id as-is. A round we
    // already finished cannot come back — the repeats of one fs/begin share a seq and are deduped.
    const r = Math.round(Number(env.r) || 0);
    // a round already in flight here is not re-opened by a second fs/begin for the same id
    if (r > 0 && r <= this.fsRound && (this.phase === 'fs-run' || this.phase === 'fs-watch')) return;
    this.fsRound = r > 0 ? r : this.fsRound + 1;
    // the host is authoritative for WHICH event this is: a 2-WHEEL SKILLS begin says so (`sk: 1`,
    // additive — an older host sends `mode: 'freestyle'` and this stays a freestyle match)
    const m = modeOf(env);
    if (m) this.mode = m;
    this.resetMatch();
    this.phase = 'fs-run';
    // `rid` (N-player rooms, additive): the member id of the runner. Without it this is the
    // 2-device rule — whoever the `turn` names runs.
    this.runnerId = String(env.rid || '');
    this.turn = env.turn === 'guest' ? 'guest' : 'host';
    this.turnStartLocal = performance.now();
    if (this.amRunner()) this.armLocalRun();   // I run first: zero the clock and drive
    else this.beginWatching();          // the host runs first: the guest watches
    this.changed();
  }

  private beginWatching(): void {
    if (this.amRunner()) return;
    this.phase = 'fs-watch';
    this.poses.clear();
    this.resetGhostWheels();
    this.resetPeerAudio();
    // IN AN N-MEMBER ROOM the name on the watch strip is the RUNNER's, and the one pose stream we
    // take is theirs (and their truck is what the ghost is dressed as) — see syncRunnerPose()
    this.syncRunnerPose();
    this.watch.peer = this.runnerName() || this.peerName || 'PEER';
    this.watch.total = 0; this.watch.qualified = false; this.watch.clock = 0; this.watch.speedMph = 0;
    this.watch.moves = [];
    this.watch.clockMax = this.turnSec();     // 60 s for the skills section, 2:00 freestyle
    this.watch.lastMoveAt = 0;
    this.turnStartLocal = this.turnStartLocal || performance.now();
    this.h.watchBegin(this.peerName || 'PEER');
  }

  /** The length of the turn's run on this device (the watch strip's clock, and nothing else). */
  private turnSec(): number { return this.mode === 'skills' ? SKILL_TURN_SEC : FREE_TURN_SEC; }

  private endWatch(): void {
    // the watched run is over: the crowd gets its end-of-run reaction (the runner's own result is
    // what says whether the clock ran out or the truck went over — 'clock' is the default). This
    // is called BEFORE the phase moves on, so `phase === 'fs-watch'` is the test for "we were
    // watching", and the flag is read by updatePeerAudio() on the next frame.
    if (this.phase === 'fs-watch') {
      const peerRes = this.role === 'guest' ? this.fsHost : this.fsGuest;
      this.peerEnded = true;
      this.peerEndReason = String(peerRes?.reason || 'clock');
    }
    // ...and if the stale-stream rule hid it (his poses stopped a moment before his turn message
    // arrived) bring it back: from here on it is a PARKED truck standing in the arena, not a ghost
    // pretending to move, so hiding it would take the other player's truck off the track exactly
    // when the player asked for it to still be there.
    if (this.mode !== 'race' && this.ghostSampleAt > 0) {
      const g = this.h.ghostTruck();
      if (g && g.root && !g.root.visible) g.root.visible = true;
    }
    // The peer's truck STAYS in the arena when the watch ends (freestyle: his damage, his debris
    // and the cars he flattened are still on the track when it becomes our turn — "his body still
    // on the track"). Only a race releases the ghost, and a match exit does it through
    // teardownMatch() → ghostHide().
    this.h.watchEnd(this.mode !== 'race');
  }

  /** Clear the peer's audio state (a new watch / a new heat starts from silence, no stale hits). */
  private resetPeerAudio(): void {
    this.peerMoveStats.length = 0;
    for (let k = 0; k < 4; k++) this.peerCnt[k] = -1;
    this.peerEnded = false;
    this.peerEndReason = '';
    const pa = this.peerAudio;
    pa.on = false; pa.takeover = false;
    pa.land = 0; pa.landS = 0; pa.bottomOut = 0; pa.crush = 0; pa.backfire = 0;
    pa.totals.land = 0; pa.totals.bottomOut = 0; pa.totals.crush = 0; pa.totals.backfire = 0;
    pa.rpm = 0; pa.throttle = 0; pa.speedMps = 0; pa.gear = 0;
    pa.grind = 0; pa.sputter = 0; pa.clockLeft = 0;
    pa.runEnded = false; pa.endReason = '';
    pa.run.moves = this.peerMoveStats;
  }

  /** The local run finished (main.ts calls this from its run-end hook). */
  onLocalRunEnd(result: FsRunEndV): boolean {
    if (this.phase !== 'fs-run' || !this.amRunner()) return false;
    const rec: FsResultV = { ...result, clockOk: true };
    this.storeResult(this.role as NetRole, rec);
    this.runDoneRound = this.fsRound;       // this round's run is over: the safety net must not re-arm it
    this.send({ t: 'fs/result', r: this.fsRound, ...rec }, 3);
    if (this.peerLost) {
      // the other device is gone: the run still counts locally, there is simply no turn to pass
      // (and no reason to park our truck and "watch" a peer that is not there)
      this.turn = null;
      this.phase = 'fs-done';
      this.open = true;
      this.changed();
      return true;
    }
    // THE N-PLAYER QUEUE: the card goes on the host's /30 board and the queue advances by itself
    // when the host sees it (`lobby/turn` for the next runner, or `done` when the queue is out).
    // A 2-device match has `lobby.isLobby` false and takes the turn swap below, exactly as before.
    if (this.lobby.isLobby()) {
      if (this.role === 'host') {
        this.lobby.addScore({
          id: this.myId, name: this.myName, truckId: this.localTruckId,
          total: rec.total, qualified: rec.qualified, reason: rec.reason,
          clockUsed: rec.clockUsed, round: this.fsRound,
        });
        this.publishScores();
        this.lobbyAfterRun();
      } else {
        // a guest runner: the host's `lobby/turn` (or `done`) is what moves the room on
        this.runnerId = '';
        this.turn = null;
      }
      this.changed();
      return true;
    }
    // A freestyle match is ONE run each: the turn passes to the other device only while it has
    // not run yet. (Sending fs/turn after the second run put the first device into a second run.)
    const other: NetRole = this.role === 'host' ? 'guest' : 'host';
    const otherDone = !!(other === 'host' ? this.fsHost : this.fsGuest);
    if (!otherDone) {
      this.turn = other;
      this.send({ t: 'fs/turn', turn: other, r: this.fsRound }, 3);
      this.beginWatching();
    } else {
      this.turn = null;
      this.ghostHide();
    }
    this.maybeFinishFs();
    this.changed();
    return true;
  }

  private onFsTurn(env: Envelope, role: NetRole): void {
    if (role === this.role) return;
    const rr = Math.round(Number(env.r) || 0);
    const adopted = rr > this.fsRound;
    if (!this.fsRoundOk(env)) return;                  // a leftover from the previous run: drop it
    if (!adopted && (this.phase === 'fs-done' || (this.fsHost && this.fsGuest))) return;   // the match is decided
    const next: NetRole = env.turn === 'guest' ? 'guest' : 'host';
    this.runnerId = String(env.rid || '');
    this.turn = next;
    if (this.amRunner()) {
      // my turn: stop watching, run — and ARM the run for THIS round, so the clock is zeroed on
      // every rematch (the old one-way `turnStartedByMe` latch is what left the second player
      // staring at the previous run's clock after a rematch)
      if (this.phase === 'fs-watch') this.endWatch();
      this.phase = 'fs-run';
      this.armLocalRun();
    } else {
      this.beginWatching();
    }
    this.changed();
  }

  private onFsResult(env: Envelope, role: NetRole): void {
    if (role === this.role) return;
    if (!this.fsRoundOk(env)) return;         // the previous run's card, arriving late: drop it
    const rec: FsResultV = {
      total: Number(env.total) || 0,
      cards: Array.isArray(env.cards) ? env.cards : [],
      driver: String(env.driver || this.peerName || 'PEER'),
      reason: String(env.reason || 'clock'),
      detail: String(env.detail || ''),
      clockUsed: Number(env.clockUsed) || 0,
      qualified: !!env.qualified,
      noScore: String(env.noScore || ''),
      moves: Array.isArray(env.moves) ? env.moves : [],
      // did the run take at least as long as it claims? (turn started when this device saw
      // fs/turn for the peer, +3 s countdown, so a run may not report more time than elapsed)
      clockOk: true,
    };
    // 2-WHEEL SKILLS (additive): the criteria and the two attempts, when the peer sent them
    if (env.cr && typeof env.cr === 'object') {
      const cr = env.cr;
      rec.cr = {
        creativity: Number(cr.creativity) || 0,
        skill: Number(cr.skill) || 0,
        execution: Number(cr.execution) || 0,
      };
    }
    if (Array.isArray(env.at)) {
      rec.at = env.at.slice(0, 4).map((a: any) => ({
        n: Number(a?.n) || 0,
        kind: String(a?.kind || ''),
        pts: Number(a?.pts) || 0,
        landed: !!a?.landed,
        detail: String(a?.detail || '').slice(0, 120),
      }));
    }
    if (env.hits != null) rec.hits = Number(env.hits) || 0;
    const wall = (performance.now() - this.turnStartLocal) / 1000 - 3.0;
    rec.clockOk = rec.clockUsed <= Math.max(1.5, wall + 2.0);
    this.storeResult(role, rec);
    // THE N-PLAYER BOARD (host): a member's card lands here — record the /30 and hand the queue on
    if (this.role === 'host' && this.lobby.isLobby()) {
      const m = this.lobby.get(env.f);
      this.lobby.addScore({
        id: env.f, name: m ? m.name : rec.driver, truckId: m ? m.truckId : '',
        total: rec.total, qualified: rec.qualified, reason: rec.reason,
        clockUsed: rec.clockUsed, round: this.fsRound,
      });
      this.publishScores();
      this.lobbyAfterRun();
      this.changed();
      return;
    }
    this.maybeFinishFs();
    this.changed();
  }

  private storeResult(role: NetRole, rec: FsResultV): void {
    if (role === 'host') this.fsHost = rec; else this.fsGuest = rec;
  }

  private maybeFinishFs(): void {
    if (this.lobby.isLobby()) return;      // an N-member room ends a round on the QUEUE, not on 2 cards
    if (!this.fsHost || !this.fsGuest) return;
    this.fsWinner = this.fsHost.total === this.fsGuest.total ? 'draw'
      : this.fsHost.total > this.fsGuest.total ? 'host' : 'guest';
    if (this.phase !== 'fs-done') {
      this.endWatch();              // still fs-watch here, so the run-end reaction is marked
      this.phase = 'fs-done';
      this.turn = null;
      this.open = true;              // the result card is the overlay: bring it up
      this.changed();
    }
  }

  private ghostHide(): void { try { this.h.onGhostHide(); } catch { /* cosmetic */ } }

  // ------------------------------------------------------------- world sync (the shared arena) ---

  /**
   * Per frame (Netplay.tick): keep the ghost truck wearing a real shell and, while THIS device is
   * the runner, stream the arena's state to the watcher.
   */
  worldTick(now: number): void {
    this.syncPeerShell();
    if (this.peerLost || this.state !== 'paired') return;
    if (this.phase !== 'fs-run' || this.turn !== this.role) return;
    if (now - this.wsAt < WS_SEND_MS) return;
    this.wsAt = now;
    this.sendWorldState();
  }

  /** Did a synced snapshot change what the shadow map has to draw (peer panels, debris, wrecks)? */
  takeWorldDirty(): boolean {
    const d = this.wsShadowDirty;
    this.wsShadowDirty = false;
    return d;
  }

  /**
   * Give the ghost truck its OWN damageable shell (src/shellDamage.ts `attachPeerShell`).
   *
   * The ghost's body is swapped asynchronously to the truck the peer picked (applyGhostBody), so
   * this runs once a frame and does nothing until that body is there. When it arrives, the last
   * synced damage is re-applied — a body swap must not wipe the damage the watcher was told about.
   */
  private syncPeerShell(): void {
    const ghost = this.h.ghostTruck();
    if (!ghost || !ghost.root) return;
    const kids: any[] = ghost.root.children as any[];
    let body: any = null;
    for (let i = 0; i < kids.length; i++) if (kids[i] && kids[i].name === 'heroBody') { body = kids[i]; break; }
    if (!body || body === this.peerShellBody) return;
    let ok = false;
    try { ok = attachPeerShell(body, ghost.root); } catch (e) { return; }
    if (!ok) return;
    this.peerShellBody = body;
    let any = false;
    for (let i = 0; i < 8; i++) if (this.peerPanels[i] > 0) { any = true; break; }
    if (any) { this.wsPanelMoves += peerShellApply(this.peerPanels); this.wsShadowDirty = true; }
  }

  /**
   * The runner's side: send what changed in the arena (~5.5 Hz, delta-gated, nothing at all while
   * the truck is intact and the wrecks are untouched).
   */
  private sendWorldState(): void {
    // ---- the runner's own truck damage: 8 panel bytes ----
    const sum = shellSummary();
    const bytes = this.wsPanelsOut;
    for (let i = 0; i < 8; i++) bytes[i] = 0;
    if (sum && sum.panels) {
      for (let k = 0; k < sum.panels.length; k++) {
        const p = sum.panels[k];
        const i = PANEL_IDS.indexOf(p.id as any);
        if (i < 0) continue;
        bytes[i] = peerPanelByte(p.stage, p.wear);
      }
    }
    let dirty = false;
    for (let i = 0; i < 8; i++) if (bytes[i] !== this.wsPanelsSent[i]) { dirty = true; break; }

    // ---- the wrecks: only the ones whose crush or pose changed ----
    const rows: number[][] = [];
    const cars = liveCrush();
    if (cars && cars.list && cars.list.length) {
      const n = Math.min(64, cars.list.length);
      if (this.wsWrecks.length < n * 8) this.wsWrecks.length = n * 8;
      const out = this.wsRead;
      for (let i = 0; i < n; i++) {
        if (!cars.netRead(i, out)) continue;
        const b = i * 8;
        let moved = false;
        if (!this.wsWreckPrimed) {
          for (let k = 0; k < 8; k++) this.wsWrecks[b + k] = out[k];
          continue;                            // both arenas start from the same track data
        }
        if (Math.abs(out[0] - this.wsWrecks[b]) > WS_WRECK_EPS_C) moved = true;
        for (let k = 1; k <= 3 && !moved; k++) if (Math.abs(out[k] - this.wsWrecks[b + k]) > WS_WRECK_EPS_P) moved = true;
        for (let k = 4; k <= 7 && !moved; k++) if (Math.abs(out[k] - this.wsWrecks[b + k]) > WS_WRECK_EPS_Q) moved = true;
        if (!moved) continue;
        for (let k = 0; k < 8; k++) this.wsWrecks[b + k] = out[k];
        dirty = true;
        rows.push([i, Math.round(out[0] * 100) / 100,
          Math.round(out[1] * 100) / 100, Math.round(out[2] * 100) / 100, Math.round(out[3] * 100) / 100,
          Math.round(out[4] * 1000) / 1000, Math.round(out[5] * 1000) / 1000,
          Math.round(out[6] * 1000) / 1000, Math.round(out[7] * 1000) / 1000]);
      }
      this.wsWreckPrimed = true;
      this.wsWreckCount = n;
    }

    // ---- the debris: a piece that appeared, moved, or came to rest (discrete) ----
    const deb = shellDebrisState();
    for (let i = 0; i < deb.length; i++) {
      const d = deb[i];
      const prev = this.wsDebSentRow[d.panel];
      const settled = d.settled ? 1 : 0;
      if (prev && Math.abs(d.x - prev[0]) <= WS_DEB_EPS && Math.abs(d.y - prev[1]) <= WS_DEB_EPS
        && Math.abs(d.z - prev[2]) <= WS_DEB_EPS && settled === prev[7]) continue;
      this.wsDebSentRow[d.panel] = [d.x, d.y, d.z, d.qx, d.qy, d.qz, d.qw, settled];
      this.wsDebSent++;
      const idx = PANEL_IDS.indexOf(d.panel as any);
      this.send({
        t: 'ws/deb', r: this.fsRound, p: idx < 0 ? 0 : idx,
        x: Math.round(d.x * 100) / 100, y: Math.round(d.y * 100) / 100, z: Math.round(d.z * 100) / 100,
        q: [d.qx, d.qy, d.qz, d.qw], s: settled,
      });
    }

    if (!dirty) return;
    for (let i = 0; i < 8; i++) this.wsPanelsSent[i] = bytes[i];
    this.wsSnapSent++;
    this.send({ t: 'ws/snap', r: this.fsRound, d: bytes.slice(), c: rows });
  }

  /** The watcher's side: the peer's truck damage + the wrecks he flattened. */
  private onWorldSnap(env: Envelope): void {
    if (!this.fsRoundOk(env)) return;         // a snapshot from the run before: drop it
    this.wsSnapRecv++;
    const d = env.d;
    if (Array.isArray(d) && d.length >= 8) {
      let changed = false;
      for (let i = 0; i < 8; i++) {
        const b = Math.max(0, Math.min(127, Number(d[i]) || 0));
        if (b !== this.peerPanels[i]) { this.peerPanels[i] = b; changed = true; }
      }
      if (changed) {
        const moved = peerShellApply(this.peerPanels);
        this.wsPanelMoves += moved;
        if (moved > 0) this.wsShadowDirty = true;
      }
    }
    const c = env.c;
    const cars = liveCrush();
    if (cars && Array.isArray(c) && c.length) {
      for (let i = 0; i < c.length; i++) {
        const row = c[i];
        if (!Array.isArray(row) || row.length < 9) continue;
        const ok = cars.netApply(Number(row[0]) | 0, Number(row[1]) || 0,
          Number(row[2]) || 0, Number(row[3]) || 0, Number(row[4]) || 0,
          Number(row[5]) || 0, Number(row[6]) || 0, Number(row[7]) || 0, Number(row[8]) || 0);
        if (ok) { this.wsWreckApplied++; this.wsShadowDirty = true; }
      }
    }
  }

  /** The watcher's side: a panel that tore off the peer's truck, at the pose HIS device has it. */
  private onWorldDebris(env: Envelope): void {
    if (!this.fsRoundOk(env)) return;
    this.wsDebRecv++;
    const q = Array.isArray(env.q) ? env.q : [0, 0, 0, 1];
    const ok = peerDebrisApply(Number(env.p) | 0,
      Number(env.x) || 0, Number(env.y) || 0, Number(env.z) || 0,
      Number(q[0]) || 0, Number(q[1]) || 0, Number(q[2]) || 0, Number(q[3]) || 1, !!env.s);
    if (ok) { this.wsDebrisPlaced++; this.wsShadowDirty = true; }
  }

  /** What the peer's shell looks like right now (probes / `__NET.stats()`). */
  peerWorld(): any {
    const st = peerShellState();
    return {
      shell: !!st, body: st ? st.body : '', panels: this.peerPanels.slice(),
      stages: st ? st.panels.map((p) => p.stage) : [],
      debris: peerShellDebrisState().map((d) => ({ panel: d.panel, x: d.x, y: d.y, z: d.z, settled: d.settled })),
    };
  }

  // ---------------------------------------------------------------- race ---

  private startRaceRound(round: number): void {
    heatLabelText = '';                 // a 2-device duel: racing.ts's own "ROUND n · BEST OF 3"
    this.round = round;
    this.raceRound = null;
    this.myFinish = undefined;
    this.peerFinish = undefined;
    this.raceOver = null;
    this.poses.clear();
    this.resetGhostWheels();
    this.resetPeerAudio();
    const now = performance.now();
    // the lights are held so both devices GO at the same wall clock: host now + lead
    const startAtLocal = now + RACE_LEAD_MS;
    this.startAtLocal = startAtLocal;
    this.phase = 'race';
    // the host announces the start in ITS clock; the guest converts with the measured offset
    if (this.role === 'host') {
      this.send({ t: 'rc/round', round, startAt: Date.now() + RACE_LEAD_MS, mode: 'race' }, 3);
    }
    this.h.localRaceRound(round, startAtLocal, this.peerName || 'PEER');
    this.changed();
  }

  private onRaceRound(env: Envelope, role: NetRole): void {
    if (role !== 'host' || this.role !== 'guest') return;
    this.resetMatchKeepMode();
    this.round = Math.max(1, Math.round(Number(env.round) || 1));
    this.phase = 'race';
    this.raceRound = null;
    this.raceOver = null;
    this.myFinish = undefined; this.peerFinish = undefined;
    this.poses.clear();
    this.resetGhostWheels();
    this.resetPeerAudio();
    const hostMs = Number(env.startAt) || (Date.now() + RACE_LEAD_MS);
    const local = this.hostToLocal(hostMs);
    // convert host Date.now() scale into performance.now() scale
    const startAtLocal = performance.now() + (local - Date.now());
    this.startAtLocal = startAtLocal;
    this.h.localRaceRound(this.round, startAtLocal, this.peerName || 'PEER');
    this.changed();
  }

  private resetMatchKeepMode(): void {
    const mode = this.mode;
    this.fsHost = null; this.fsGuest = null; this.fsWinner = null;
    this.mode = mode;
    if (this.graceTimer) { clearTimeout(this.graceTimer); this.graceTimer = null; }
  }

  /** main.ts calls this when the local truck crosses the finish line (null = DNF/timeout). */
  onLocalRaceFinish(time: number | null): void {
    if (this.phase !== 'race') return;
    if (this.myFinish !== undefined) return;
    this.myFinish = time;
    this.send({ t: 'rc/finish', round: this.round, time }, 3);
    // AN N-MEMBER HEAT: the host may not be one of the two drivers, so the times are kept per
    // DRIVER (a/b) rather than "mine" and "the peer's"
    if (this.heat) {
      if (this.myId === this.heat.a) this.heatTime.a = time;
      else if (this.myId === this.heat.b) this.heatTime.b = time;
    }
    if (this.heat) this.decideHeatIfHost(); else this.decideRoundIfHost();
    this.changed();
  }

  private onRaceFinish(env: Envelope, role: NetRole): void {
    if (role === this.role) return;
    if (Math.round(Number(env.round) || 0) !== this.round) return;
    this.peerFinish = env.time === null || env.time === undefined ? null : Number(env.time);
    try { this.h.peerRaceTime?.(this.peerFinish as number | null); } catch { /* cosmetic */ }
    if (this.heat) {
      // attribute by SENDER: in a bracket the two racers may both be guests
      const t = env.time === null || env.time === undefined ? null : Number(env.time);
      if (env.f === this.heat.a) this.heatTime.a = t;
      else if (env.f === this.heat.b) this.heatTime.b = t;
    }
    if (this.role === 'host') { if (this.heat) this.decideHeatIfHost(); else this.decideRoundIfHost(); }
  }

  private decideRoundIfHost(): void {
    if (this.role !== 'host' || this.phase !== 'race') return;
    if (this.myFinish === undefined) return;
    if (this.peerFinish === undefined) {
      // the peer has not reported yet: give it a grace window, then call it a DNF
      if (!this.graceTimer) {
        this.graceTimer = setTimeout(() => {
          this.graceTimer = null;
          if (this.peerFinish === undefined) this.peerFinish = null;
          this.decideRoundIfHost();
          this.changed();
        }, 22000);
      }
      return;
    }
    if (this.graceTimer) { clearTimeout(this.graceTimer); this.graceTimer = null; }
    const a = this.myFinish, b = this.peerFinish;
    let winner: RoundWinner;
    if (a === null && b === null) winner = 'draw';
    else if (a === null) winner = 'guest';
    else if (b === null) winner = 'host';
    else if (a === b) winner = 'draw';
    else winner = a < b ? 'host' : 'guest';
    const rec: RaceRoundV = { round: this.round, winner, hostTime: a, guestTime: b };
    this.applyRound(rec);
    this.send({ t: 'rc/result', ...rec }, 3);
    this.afterRound(rec);
    this.changed();
  }

  private onRaceResult(env: Envelope, role: NetRole): void {
    if (role !== 'host' || this.role !== 'guest') return;
    // AN N-MEMBER HEAT's result (`aw` = the winner's member id, '' for a dead heat): the bracket
    // is rebuilt from the same data the host recorded, so both devices show the same tree
    if (env.aw !== undefined && Array.isArray([env.a, env.b])) {
      const ta = env.ta === null || env.ta === undefined ? null : Number(env.ta);
      const tb = env.tb === null || env.tb === undefined ? null : Number(env.tb);
      const aw = String(env.aw || '');
      this.heatResult = {
        round: Math.round(Number(env.round) || this.round),
        a: String(env.a || ''), b: String(env.b || ''), ta, tb, aw,
      };
      this.lobby.recordHeat(aw, ta, tb);
      this.phase = 'race-round';
      this.open = true;
      try { this.h.localRaceStop(); } catch { /* cosmetic */ }
      this.changed();
      return;
    }
    const rec: RaceRoundV = {
      round: Math.round(Number(env.round) || this.round),
      winner: (env.winner === 'host' || env.winner === 'guest') ? env.winner : 'draw',
      hostTime: env.hostTime === null || env.hostTime === undefined ? null : Number(env.hostTime),
      guestTime: env.guestTime === null || env.guestTime === undefined ? null : Number(env.guestTime),
    };
    this.applyRound(rec);
    this.afterRound(rec);
    this.changed();
  }

  private applyRound(rec: RaceRoundV): void {
    this.raceRound = rec;
    try { this.h.peerRaceTime?.(this.role === 'host' ? rec.guestTime : rec.hostTime); } catch { /* cosmetic */ }
    this.phase = 'race-round';
    this.open = true;                 // the round result card is the overlay
    if (rec.winner === 'host') this.wins.host++;
    else if (rec.winner === 'guest') this.wins.guest++;
    else { /* draw: no point either way, the round is replayed */ }
    this.h.localRaceStop();
  }

  private afterRound(rec: RaceRoundV): void {
    if (this.wins.host >= 2 || this.wins.guest >= 2) {
      this.raceOver = { winner: this.wins.host >= 2 ? 'host' : 'guest', wins: { ...this.wins } };
      this.phase = 'race-over';
      this.open = true;
      if (this.role === 'host') this.send({ t: 'rc/over', winner: this.raceOver.winner, wins: this.wins }, 3);
    }
  }

  private onRaceOver(env: Envelope, role: NetRole): void {
    if (role !== 'host' || this.role === 'host') return;
    const w: RoundWinner = env.winner === 'guest' ? 'guest' : 'host';
    this.wins = { host: Number(env.wins?.host) || 0, guest: Number(env.wins?.guest) || 0 };
    this.raceOver = { winner: w, wins: { ...this.wins } };
    this.phase = 'race-over';
    this.h.localRaceStop();
  }

  /** Host: run the next round (called by the round-result card's NEXT ROUND button). */
  nextRound(): boolean {
    if (this.role !== 'host' || this.phase !== 'race-round' || this.raceOver) return false;
    // AN N-MEMBER BRACKET: the next heat of this round, the next round, or the champion
    if (this.heat && this.lobby.isLobby()) { this.startLobbyHeat(); return true; }
    const w = this.raceRound;
    // a draw replays the same round number
    const next = w && w.winner === 'draw' ? this.round : this.round + 1;
    this.startRaceRound(next);
    return true;
  }

  /** Either side: ask for a rematch (the host starts it; a host press starts it directly). */
  rematch(): void {
    if (this.role === 'host') { this.startMatch(); return; }
    this.send({ t: 'rc/rematch' }, 2);
    this.hint('asked the host for a rematch');
    this.changed();
  }

  private onRematchReq(): void {
    if (this.role !== 'host') return;
    if (this.phase === 'race-over' || this.phase === 'fs-done' || this.phase === 'lobby') this.startMatch();
  }

  // ---------------------------------------------------------------- view ---

  view(): NetView {
    const status = this.statusText();
    return {
      open: this.open,
      state: this.state,
      code: this.code,
      role: this.role,
      myName: this.myName || this.h.myName(),
      peerName: this.peerName,
      linkUp: this.linkUp,
      brokersUp: this.brokersUp,
      rttMs: this.rttMs,
      mode: this.mode,
      trackId: this.trackId,
      trackName: this.trackName,
      status,
      hint: this.hintText,
      peerLost: this.peerLost,
      protoMismatch: this.protoMismatch,
      raceOk: this.h.raceOk ? !!this.h.raceOk() : true,
      peerTruckId: this.peerTruckId,
      myTruckId: this.localTruckId,
      // `linkUp` IS part of both guards below (startMatch/rematch refuse without it): a button that
      // is enabled while the tunnel is still dialling is a silent no-op — measured: START pressed
      // 0.5 s after pairing did nothing, no toast, no phase change (the third skills mode made
      // this visible because the host could pick a mode before the link came up).
      canStart: this.role === 'host' && this.state === 'paired' && !this.peerLost && this.linkUp
        && (this.phase === 'lobby' || this.phase === 'fs-done' || this.phase === 'race-over' || this.phase === 'race-round'),
      canRematch: this.state === 'paired' && !this.peerLost && this.linkUp && (this.phase === 'fs-done' || this.phase === 'race-over'),
      phase: this.phase,
      turn: this.turn,
      round: this.round,
      wins: { ...this.wins },
      watch: this.phase === 'fs-watch' ? {
        peer: this.watch.peer, total: this.watch.total, qualified: this.watch.qualified,
        clock: this.watch.clock, speedMph: this.watch.speedMph,
        moves: this.watch.moves.slice(), clockMax: this.watch.clockMax,
      } : null,
      fs: (this.fsHost || this.fsGuest) ? { host: this.fsHost, guest: this.fsGuest, winner: this.fsWinner } : null,
      raceRound: this.raceRound,
      raceOver: this.raceOver,
      // THE N-PLAYER ROOM (additive): empty-but-present in a 2-device match, where `lobby.isLobby`
      // is false and the UI shows exactly the panels it showed before
      lobby: this.lobbyView(),
      heat: this.heat ? { ...this.heat, ta: this.heatTime.a, tb: this.heatTime.b } : null,
      heatResult: this.heatResult ? { ...this.heatResult } : null,
    };
  }

  private statusText(): string {
    if (this.state === 'closed') return 'not in a room';
    if (!this.linkUp) return 'connecting…';
    if (this.state === 'hosting') return 'waiting for your brother to join';
    if (this.state === 'joining') return `looking for ${displayCode(this.code)}…`;
    if (this.peerLost) return `${this.peerName || 'PEER'} disconnected`;
    if (this.protoMismatch) {
      return `connected · ${this.peerName || 'PEER'} · VERSION MISMATCH (v${this.protoPeerVer || 1} vs v${PROTO_VER}): wheels, suspension and engine sound will not sync`;
    }
    return `connected · ${this.peerName || 'PEER'}`;
  }
}

/** The key the pairing is remembered under, so a reload (or a tab restore) rejoins the room. */
export const SESSION_KEY = 'mj-net-session-v1';

interface SavedSession { role: NetRole; code: string; mode: NetMode; id?: string }

function saveSession(s: SavedSession | null): void {
  try {
    if (!s) sessionStorage.removeItem(SESSION_KEY);
    else sessionStorage.setItem(SESSION_KEY, JSON.stringify(s));
  } catch { /* private mode */ }
}

function loadSession(): SavedSession | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const o = JSON.parse(raw) as SavedSession;
    if (!o || (o.role !== 'host' && o.role !== 'guest') || !o.code) return null;
    return { role: o.role, code: normCode(o.code), mode: modeOf(o) ?? 'freestyle', id: String(o.id || '') };
  } catch { return null; }
}

// ============================================================ controller ===

export interface NetplayHooks extends NetHooks {
  /** The garage / track picker are fixed overlays too: the lobby closes them. */
  closeOtherOverlays(): void;
}

export interface NetplayApi {
  session: NetSession;
  ui: NetUiApi;
  /** Open the lobby (from the menu's MULTIPLAYER button). */
  open(): void;
  close(): void;
  /** Per rendered frame: beacons, heartbeats, pose out, ghost in. */
  tick(now: number): void;
  /**
   * The peer's truck as sound for this frame (PROTO_VER 3): rpm / throttle / road speed / gear /
   * damage and the one-shot counter deltas, all from the same play-out sample the ghost is drawn
   * from. main.ts reads it once per frame in its audio block; the object is reused, never copied.
   */
  audio(): PeerAudioV;
  /** Did the ghost move this frame (the shadow map asks)? */
  castsMoved(): boolean;
  /** The ghost's speed (mph) for the camera's FOV while watching, or undefined. */
  followSpeed(): number | undefined;
  /** True while the local device is the one being watched (own truck parked). */
  isWatching(): boolean;
  /** True while a net run / net race is live (main must not show the normal scorecard). */
  isRunning(): boolean;
  /** main.ts's run-end hook: returns true when netplay consumed the result. */
  onLocalRunEnd(result: FsRunEndV): boolean;
  /** main.ts's race finish hook. */
  onLocalRaceFinish(time: number | null): void;
  /** Rejoin the room saved in sessionStorage (a reload / a track switch). */
  resume(): boolean;
  /**
   * The local garage pick changed: re-announce my truck id so the peer's ghost re-dresses at
   * once instead of waiting for the next beacon (wire it to trucks.ts onTruckChange).
   */
  truckChanged(id?: string): void;
  view(): NetView;
  /** Diagnostics for `__NET` and the headless checks. */
  stats(): any;
}

/**
 * WHICH LANE THIS DEVICE RACES ON — the one thing src/racing.ts needs from the session to put the
 * two humans on the two grid slots a single-player heat uses (`startNetHeat()`).
 *
 * It used to be lane 0 for BOTH devices: each side placed its own truck on the player's grid slot
 * and drew the peer as a ghost projected onto lane 1. On the arena ovals lane 0's start lies ON
 * lane 1's path (measured 0.00 m on sunrise / albuquerque / nashville, 4.2-7.0 m on the others),
 * so at the start each player saw the two trucks stacked in the SAME place instead of the two
 * grids a normal race shows. The HOST takes lane 0 — the regular player spot — and the GUEST lane
 * 1, the spot the AI starts from, so the two humans start where the two trucks start in a bracket
 * heat and both devices agree on who is where (a pure function of the role, no negotiation).
 */
let pairedRole: NetRole | null = null;

/**
 * THE LANE A BRACKET HEAT ASSIGNED TO THIS DEVICE (N-player racing only — see lobby/heat).
 *
 * A 2-device race derives the lane from the ROLE (host 0, guest 1) and needs no negotiation. In a
 * 4-player bracket two GUESTS can be paired, and they cannot both be lane 1: the host of the room
 * publishes `laneA` with the heat (the first-listed driver takes lane 0 on even heats and lane 1 on
 * odd ones, so the two unequal lanes are shared out across the session) and each racer writes its
 * own lane here. `null` — every pairwise match, single-player, the bracket, the career — falls back
 * to the role rule, so nothing else changes.
 */
let pairedLane: 0 | 1 | null = null;

/**
 * THE RACING HUD's label for the heat in flight, when it is a BRACKET heat rather than a
 * best-of-3 duel ("ROUND 2 · BEST OF 3" on a 4-player bracket heat is simply wrong). '' — every
 * 2-device race — leaves racing.ts's own label alone.
 */
let heatLabelText = '';
export function netHeatLabel(): string { return heatLabelText; }

/** 0 for the host (the player's own grid slot), 1 for the guest (the AI's grid slot). */
export function netRaceLane(): 0 | 1 {
  if (pairedLane === 0 || pairedLane === 1) return pairedLane;
  return pairedRole === 'guest' ? 1 : 0;
}

export function createNetplay(hooks: NetplayHooks): NetplayApi {
  const session = new NetSession(hooks);
  const ui: NetUiApi = createNetUi(session, {
    closeOtherOverlays: () => { try { hooks.closeOtherOverlays(); } catch { /* ignore */ } },
  } as NetUiHooks);
  session.onChange = () => { ui.render(); };

  let ghostMark = { x: NaN, y: NaN, z: NaN, qx: NaN, qy: NaN, qz: NaN, qw: NaN };
  let trackSwitchAt = 0;

  const api: NetplayApi = {
    session,
    ui,
    open() {
      session.open = true;
      try { hooks.closeOtherOverlays(); } catch { /* ignore */ }
      ui.render();
    },
    close() {
      session.open = false;
      ui.render();
    },
    tick(now: number) {
      session.tick(now, 0);
      // a guest follows the host's track: switch (which reloads) and remember the room
      if (session.role === 'guest' && session.state === 'paired' && session.trackId
        && session.trackId !== hooks.track().id && now - trackSwitchAt > 4000) {
        trackSwitchAt = now;
        // the id rides along: after the reload the host must recognise this as the SAME guest
        saveSession({ role: 'guest', code: session.code, mode: session.mode, id: session.myId });
        hooks.switchTrack(session.trackId);
        return;
      }
      session.applyGhost(now);
      // the peer's truck as sound: filled from the sample applyGhost just took, so the engine note
      // and the one-shot counters are on the same play-out clock as the ghost that is drawn
      session.updatePeerAudio(now);
      // the shared arena: the peer's shell on the ghost, and (as the runner) the world snapshot
      session.worldTick(now);
      ui.tick();
    },
    audio(): PeerAudioV {
      return session.peerAudio;
    },
    castsMoved(): boolean {
      // a synced panel, a piece of debris or a wreck that moved: the depth map has to follow it
      if (session.takeWorldDirty()) return true;
      const ghost = hooks.ghostTruck();
      if (!ghost || !ghost.root.visible || !session.ghostActive) return false;
      const p = ghost.root.position, q = ghost.root.quaternion;
      const m = ghostMark;
      if (Math.abs(p.x - m.x) < 0.01 && Math.abs(p.y - m.y) < 0.01 && Math.abs(p.z - m.z) < 0.01
        && Math.abs(q.x - m.qx) < 0.002 && Math.abs(q.y - m.qy) < 0.002
        && Math.abs(q.z - m.qz) < 0.002 && Math.abs(q.w - m.qw) < 0.002) return false;
      m.x = p.x; m.y = p.y; m.z = p.z;
      m.qx = q.x; m.qy = q.y; m.qz = q.z; m.qw = q.w;
      return true;
    },
    followSpeed(): number | undefined {
      return session.ghostActive ? session.ghostSpeedMph : undefined;
    },
    isWatching(): boolean { return session.phase === 'fs-watch'; },
    isRunning(): boolean {
      return session.phase === 'fs-run' || session.phase === 'race' || session.phase === 'fs-watch';
    },
    onLocalRunEnd(result): boolean {
      // the RUNNER is the one who may report a run: the `turn` role in a 2-device match, the
      // runner member id in an N-member queue (see NetSession.amRunner)
      if (session.phase !== 'fs-run' || !session.isLocalRunner()) return false;
      return session.onLocalRunEnd(result);
    },
    onLocalRaceFinish(time: number | null): void {
      session.onLocalRaceFinish(time);
    },
    resume(): boolean {
      const saved = loadSession();
      if (!saved) return false;
      if (saved.role === 'host') session.host(saved.code, saved.id || '');
      else session.join(saved.code, saved.id || '');
      if (saved.role === 'host') session.mode = saved.mode;
      session.open = true;
      ui.render();
      return true;
    },
    truckChanged(id?: string): void { session.localTruckChanged(id); },
    view(): NetView { return session.view(); },
    stats() {
      const pa = session.peerAudio;
      return {
        state: session.state, role: session.role, code: session.code, peer: session.peerName,
        linkUp: session.linkUp, brokersUp: session.brokersUp, rttMs: session.rttMs, rttMin: session.rttMin,
        ghostDelay: session.poses.delay, ghostJitter: Math.round(session.poses.jitter),
        ghostOffsetMs: session.poses.offsetMs, ghostDropped: session.poses.dropped,
        sent: session.sent, got: session.got, posesOut: session.posesOut, posesIn: session.posesIn,
        poseHold: session.poses.holds, ghostSamples: session.poses.samples, ghostBehind: Math.round(session.poses.behind),
        peerLost: session.peerLost, phase: session.phase, mode: session.mode, round: session.round,
        // freestyle round state (the rematch clock reset): the shared round id, the round this
        // device armed its own run for, and the round whose run already ended
        fsRound: session.fsRound, runArmedRound: session.runArmedRound, runDoneRound: session.runDoneRound,
        // the turn's run length (60 s for the 2-WHEEL SKILLS section, 2:00 freestyle) and whether
        // the room is on the skills event (the mode is the only thing that tells them apart)
        turnSec: session.mode === 'skills' ? SKILL_TURN_SEC : FREE_TURN_SEC,
        skills: session.mode === 'skills' ? 1 : 0,
        watchClockMax: session.watch.clockMax,
        wins: { ...session.wins }, trackId: session.trackId, trackName: session.trackName,
        watch: session.watch.total, ghostActive: session.ghostActive, offsetMs: Math.round(session.hostToLocal(0)),
        proto: PROTO_VER, protoPeer: session.protoPeerVer, protoMismatch: session.protoMismatch,
        // WORLD SYNC (additive): the shared arena — what crossed the wire and the peer's shell as
        // the watcher is drawing it (0/0 with an old build: it neither sends nor understands it)
        world: {
          snapSent: session.wsSnapSent, snapRecv: session.wsSnapRecv,
          debSent: session.wsDebSent, debRecv: session.wsDebRecv,
          panelMoves: session.wsPanelMoves, wreckApplied: session.wsWreckApplied,
          debrisPlaced: session.wsDebrisPlaced, wrecks: session.wsWreckCount,
          peer: session.peerWorld(),
        },
        myTruckId: session.localTruckId, peerTruckId: session.peerTruckId,
        posesWithoutWheels: session.posesWithoutWheels,
        posesWithoutEngine: session.posesWithoutEngine,
        // PROTO_VER 3: what the peer's truck sounds like right now, and what has been replayed
        peerAudio: {
          on: pa.on, takeover: pa.takeover,
          rpm: Math.round(pa.rpm), throttle: +pa.throttle.toFixed(2),
          speedMps: +pa.speedMps.toFixed(2), gear: pa.gear,
          grind: +pa.grind.toFixed(2), sputter: +pa.sputter.toFixed(2),
          slipMax: +pa.extra.slipMax.toFixed(2), moves: pa.run.moves.length,
          clockLeft: +pa.clockLeft.toFixed(1),
          land: pa.land, bottomOut: pa.bottomOut, crush: pa.crush, backfire: pa.backfire,
          totals: { ...pa.totals },
        },
        ghostWheels: session.ghostWheelStats(),
        // THE N-PLAYER ROOM (additive): the roster, the queue, the board and the bracket. In a
        // 2-device match `isLobby` is false, `members` is the two devices and everything else is
        // empty — the 2-device numbers above are unchanged.
        lobby: {
          cap: LOBBY_CAP, max: LOBBY_MAX, seats: session.lobby.seatsUsed(),
          isLobby: session.lobby.isLobby(), full: session.lobby.isFull(),
          members: session.lobby.members.map((m) => `${m.name}:${m.id}:${m.truckId}:${m.ready ? 'R' : '-'}:s${m.seat}${m.overflow ? ':spectator' : ''}`),
          names: session.lobby.members.map((m) => m.name),
          trucks: session.lobby.members.map((m) => m.truckId),
          seatOrder: session.lobby.seated().map((m) => m.seat),
          queue: session.lobby.queue.slice(),
          runnerId: session.runnerId, poseFrom: session.poseFromId, inRoster: session.inRoster,
          scores: session.lobby.scores.map((s) => `${s.name} ${s.total.toFixed(1)}${s.qualified ? '' : '*'}`),
          seed: session.lobby.seed, order: session.lobby.order.slice(),
          bracket: session.lobby.wireBracket(),
          heat: session.heat, heatTime: { ...session.heatTime }, heatResult: session.heatResult,
          sent: { join: session.lobbyJoinSent, roster: session.lobbyRosterSent, turn: session.lobbyTurnSent, heat: session.lobbyHeatSent },
          recv: { roster: session.lobbyRosterRecv },
        },
      };
    },
  };
  return api;
}
