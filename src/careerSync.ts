/**
 * src/careerSync.ts — CAREER COPY between two devices: one code, one retained broker message,
 * no accounts, and the SOURCE device's career is never touched.
 *
 * THE USER'S ASK: "Generate a code, enter it on the new machine, it sends all my progress."
 * It is a one-way COPY. The device that sends keeps its career exactly as it was — nothing is
 * deleted, cleared, marked transferred or rewritten — and it can send the same career again for a
 * fresh code at any time. Only the RECEIVING device's save is ever replaced, and only after the
 * player has seen a summary of what is coming and confirmed it.
 *
 * ---------------------------------------------------------------------------------------------
 * THE TRANSPORT (the multiplayer one, reused: src/netplay.ts speaks MQTT 3.1.1 over WSS to two
 * public brokers, and this module speaks the same protocol to the same brokers — but RETAINED)
 * ---------------------------------------------------------------------------------------------
 *   topic       `mj/career/<CODE>`   (CODE = 6 chars of the pairing alphabet, no I/O/0/1)
 *   retained    the sender publishes the save as a RETAINED message, so a device that subscribes
 *               LATER — the whole point of a copy code — is handed it by the broker on SUBSCRIBE.
 *               MQTT 3.1.1 has no message-expiry property, so the envelope carries its own
 *               `at` + `ttl` (24 h) and the receiver refuses a stale one plainly.
 *   ack         once the receiver has the copy it publishes a ZERO-LENGTH retained payload on the
 *               same topic, which is how MQTT clears a retained message: the code stops working
 *               and nothing of the career is left sitting on a public broker. The SENDER stays
 *               subscribed to its own topic so it sees that empty payload: its 6-second re-publish
 *               beat stops there (measured: without this, an acked code was fetchable again on the
 *               next beat) and its screen says the other device has taken the copy.
 *   both brokers  broker.emqx.io:8084 + broker.hivemq.com:8884, dialled together, exactly as
 *               netplay does. MEASURED (headless MQTT 3.1.1 probe, 9.5 kB payload): HiveMQ keeps
 *               and re-delivers the retained copy (a fresh subscriber got it in 1.0-1.1 s, retain
 *               flag 1, byte-identical) and a second fresh subscriber still got it before any ack;
 *               broker.emqx.io ACCEPTS the retained publish (PUBACK) but did NOT hand the retained
 *               message to a later subscriber (0 of 3 fresh subscribers in 12-14 s) — so the copy
 *               rides on HiveMQ, and EMQX still carries it live if the receiver is already
 *               listening, which is why the sender keeps re-publishing the retained copy while the
 *               code is on screen (`SYNC_REPUBLISH_MS`, for `SYNC_REPUBLISH_FOR_MS`).
 *
 * The payload is a JSON envelope (NOT the bare save) so the receiver can check what it is, who
 * sent it, how old it is and which schema it is BEFORE a single byte is written locally:
 *
 *   { "v": 1, "kind": "career-copy", "app": "monster-jam-finale",
 *     "at": 1765000000000, "ttl": 86400000, "bytes": 9472, "save": "<the save JSON, as text>" }
 *
 * `save` is the exact text `career.serialize()` produced, so installing it is byte-for-byte the
 * career the other device had — `localStorage['mj-career-v1']` is written with that string and
 * then the engine's own `load()` runs (revive + version check), i.e. the same path a normal page
 * load takes. A save from a NEWER schema (`v !== 1`) is refused, never written.
 *
 * ---------------------------------------------------------------------------------------------
 * WHAT THIS MODULE DOES NOT DO
 * ---------------------------------------------------------------------------------------------
 *   - it never writes the SOURCE's save: the send path is `career.serialize()` (a pure read) plus
 *     one retained publish. No `save()`, no `reset()`, no flag anywhere.
 *   - it never touches anything but `localStorage['mj-career-v1']` and the per-tab resume note
 *     `sessionStorage['mj-career-resume']` (which belongs to the career being replaced);
 *     tracks, tuning, graphics and the garage settings are not career data.
 *   - it plays no audio and needs no gesture: the transport is a WebSocket.
 *
 * DOM-free apart from `window.__CAREER_SYNC` (the debug handle, like `__NET` / `__CAREER`), so it
 * also runs headlessly (node) for probes.
 */
import * as C from './career';

// =====================================================================================
// The code
// =====================================================================================

/** The multiplayer pairing alphabet: no I/O/0/1, so a code read out loud cannot be misheard. */
export const SYNC_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
/** 6 characters (~1e9 codes) — a copy code is typed once, on a phone, and must not collide. */
export const SYNC_CODE_LEN = 6;
export const SYNC_PREFIX = 'MJ-';
/** Public brokers, dialled together — the two src/netplay.ts already uses. */
export const SYNC_BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
];
/** Everything for one copy goes through one topic: `mj/career/<CODE>`. */
export const SYNC_TOPIC_ROOT = 'mj/career';

/** How long a copy code is good for. MQTT 3.1.1 cannot expire a retained message, so the
 *  envelope carries the clock and the receiver refuses a stale one. */
export const SYNC_TTL_MS = 24 * 60 * 60 * 1000;
/** Envelope (transport) version, and the only save schema this build can load. */
export const SYNC_ENVELOPE_V = 1;
export const SYNC_SAVE_V = 1;
/** A career save is ~9.5 kB; anything wildly bigger off a public topic is refused unread. */
export const SYNC_MAX_PAYLOAD = 128 * 1024;
/** How long a RECEIVE waits for the retained copy before saying there is none. */
export const SYNC_FETCH_MS = 12000;
/** While the code is on screen the sender re-publishes the retained copy on this beat … */
export const SYNC_REPUBLISH_MS = 6000;
/** … for this long (then the broker's own retained copy is the only one left). */
export const SYNC_REPUBLISH_FOR_MS = 90000;

export function newCode(n = SYNC_CODE_LEN): string {
  let s = '';
  for (let i = 0; i < n; i++) s += SYNC_ALPHABET[Math.floor(Math.random() * SYNC_ALPHABET.length)];
  return s;
}

/** Uppercase, drop anything that is not in the alphabet, cap at the code length. */
export function normCode(raw: string): string {
  let out = '';
  for (const ch of String(raw || '').toUpperCase()) {
    if (out.length >= SYNC_CODE_LEN) break;
    if (SYNC_ALPHABET.indexOf(ch) >= 0) out += ch;
  }
  return out;
}

/** What the player reads and types: `MJ-9KQ4RT`. */
export function displayCode(code: string): string {
  return SYNC_PREFIX + normCode(code);
}

/**
 * A code as it comes off a keyboard or a paste: `MJ-9KQ4RT`, `mj 9kq4rt` and `9kq4rt` all land on
 * `9KQ4RT`. The prefix is only dropped when what is left still fills a whole code, so a code that
 * genuinely starts with the letters M and J is not eaten.
 */
export function normCodeInput(raw: string): string {
  const s = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const body = s.length > SYNC_CODE_LEN && s.startsWith('MJ') ? s.slice(2) : s;
  return normCode(body);
}

export function topicFor(code: string): string {
  return `${SYNC_TOPIC_ROOT}/${normCode(code)}`;
}

// =====================================================================================
// Wording — the UI and the probes read these, so the copy cannot drift apart
// =====================================================================================

export const SEND_LABEL = 'SEND A COPY';
export const SEND_HINT = 'Sends a copy of this career to your other device. This device keeps its career — nothing is removed, reset or marked as sent.';
export const RECEIVE_LABEL = 'RECEIVE CODE';
export const RECEIVE_TITLE = 'ENTER A CODE FROM YOUR OTHER DEVICE';
export const RECEIVE_HINT = 'A code sends the career FROM your other device TO this one. It replaces the career on THIS device — your other device keeps theirs.';
export const REPLACE_LABEL = "REPLACE THIS DEVICE'S CAREER";
export const REPLACE_BACK = 'KEEP THIS DEVICE AS IT IS';
export const REPLACE_NOTE = 'replaces the career on THIS device — your other device keeps theirs';
export const EXPIRED_NOTE = 'this code is too old — a copy code only lasts 24 hours, so ask your other device for a fresh one';

// =====================================================================================
// The envelope + the summary
// =====================================================================================

export interface CopyEnvelope {
  v: number;
  kind: 'career-copy';
  app: string;
  /** When the copy was published (epoch ms). */
  at: number;
  /** How long it stays good for (ms). */
  ttl: number;
  /** Bytes of the `save` text. */
  bytes: number;
  /** The exact `career.serialize()` text. */
  save: string;
}

/** What the player is shown BEFORE anything is replaced. */
export interface CopySummary {
  teamName: string;
  season: number;
  tier: string;
  tierLabel: string;
  truckLine: string;
  points: number;
  /** Events finished this season, of the drawn calendar. */
  eventsPlayed: number;
  eventsTotal: number;
  /** An event is under way in this save (a mid-event copy round-trips). */
  inEvent: boolean;
  /** A competition inside that event is open (a mid-competition copy round-trips). */
  inCompetition: boolean;
  titles: number;
  titleLabels: string[];
  seasonsDone: number;
  createdAt: number;
  updatedAt: number;
  /** When the copy was published, and how old it is now. */
  sentAt: number;
  ageMs: number;
  bytes: number;
}

export function buildEnvelope(saveJson: string, now = Date.now()): string {
  const env: CopyEnvelope = {
    v: SYNC_ENVELOPE_V,
    kind: 'career-copy',
    app: 'monster-jam-finale',
    at: now,
    ttl: SYNC_TTL_MS,
    bytes: saveJson.length,
    save: saveJson,
  };
  return JSON.stringify(env);
}

function tierLabelOf(tier: string): string {
  const t = (C.TIERS as Record<string, { label?: string }>)[tier];
  return (t && t.label) || String(tier || '');
}

/** A save this build can load? Returns '' when fine, else the reason in plain words. */
function saveProblem(save: unknown): string {
  if (!save || typeof save !== 'object') return 'that is not a career save';
  const s = save as Record<string, unknown>;
  if (typeof s.v !== 'number') return 'that is not a career save (no version)';
  if (s.v > SYNC_SAVE_V) {
    return `this copy comes from a NEWER version of the game (save version ${s.v}) — this build can only load version ${SYNC_SAVE_V}. Update the game on this device first.`;
  }
  if (s.v !== SYNC_SAVE_V) return `this copy is from an old save version (${s.v}) that this build cannot load`;
  if (typeof s.seed !== 'number' || typeof s.season !== 'number') return 'that save is missing its season';
  if (!s.player || typeof s.player !== 'object') return 'that save has no team on it';
  if (!Array.isArray(s.calendar)) return 'that save has no calendar on it';
  return '';
}

/**
 * Read the save text into the summary the player confirms against. `null` when the text is not a
 * save this build could load. Reads only — nothing is loaded, written or changed.
 */
export function summarizeSave(saveJson: string): CopySummary | null {
  let raw: unknown;
  try { raw = JSON.parse(saveJson); } catch { return null; }
  if (saveProblem(raw)) return null;
  const st = raw as Record<string, any>;
  const player = (st.player || {}) as Record<string, any>;
  const table = (st.table || {}) as Record<string, { points?: number }>;
  const row = table[C.PLAYER] || table['player'];
  const titles = Array.isArray(st.titles) ? (st.titles as Array<{ count?: number; label?: string }>) : [];
  const history = Array.isArray(st.history) ? st.history : [];
  const calendar = Array.isArray(st.calendar) ? st.calendar : [];
  const ev = st.event || null;
  const teamName = String(player.teamName || '').trim() || 'INDEPENDENT';
  const named = !!player.named;
  return {
    teamName,
    season: Number(st.season) || 0,
    tier: String(st.tier || ''),
    tierLabel: tierLabelOf(String(st.tier || '')),
    truckLine: named
      ? `${player.truckName || 'signed seat'} · ${player.teamOrg || 'a team'}`
      : 'blank body, no team',
    points: Number(row?.points) || 0,
    eventsPlayed: Math.max(0, Number(st.eventIndex) || 0),
    eventsTotal: calendar.length,
    inEvent: !!ev,
    inCompetition: !!(ev && ev.comp && !ev.comp.finished),
    titles: titles.reduce((a, t) => a + (Number(t.count) || 0), 0),
    titleLabels: titles.map((t) => String(t.label || '')).filter(Boolean).slice(0, 4),
    seasonsDone: history.length,
    createdAt: Number(st.createdAt) || 0,
    updatedAt: Number(st.updatedAt) || 0,
    sentAt: 0, ageMs: 0, bytes: saveJson.length,
  };
}

export type EnvelopeProblem = 'malformed' | 'foreign' | 'newer' | 'expired' | 'toobig' | 'nosave';

/** A flat shape (this repo builds with `strict: false`, where a discriminated union is a nanny). */
export interface EnvelopeRead {
  ok: boolean;
  envelope?: CopyEnvelope;
  summary?: CopySummary;
  reason?: EnvelopeProblem | '';
  message?: string;
}

/** Check a payload off the topic: is it a career copy, from this game, fresh, loadable? */
export function openEnvelope(payload: string, now = Date.now()): EnvelopeRead {
  if (!payload || payload.length > SYNC_MAX_PAYLOAD) {
    return { ok: false, reason: 'toobig', message: 'that message is not a career copy' };
  }
  let raw: any;
  try { raw = JSON.parse(payload); } catch {
    return { ok: false, reason: 'malformed', message: 'that message on the code is not readable' };
  }
  if (!raw || typeof raw !== 'object' || raw.kind !== 'career-copy') {
    return { ok: false, reason: 'foreign', message: 'that code carries something that is not a career copy' };
  }
  if (typeof raw.v !== 'number' || raw.v > SYNC_ENVELOPE_V) {
    return {
      ok: false,
      reason: 'newer',
      message: `that copy was sent by a NEWER version of the game (copy format ${raw.v}) — this build reads format ${SYNC_ENVELOPE_V}. Update the game on this device first.`,
    };
  }
  const at = Number(raw.at) || 0;
  const ttl = Number(raw.ttl) || 0;
  if (!at) return { ok: false, reason: 'malformed', message: 'that copy has no send time on it' };
  const ageMs = Math.max(0, now - at);
  if (ttl > 0 && ageMs > ttl) {
    const h = Math.floor(ageMs / 3600000);
    return { ok: false, reason: 'expired', message: `${EXPIRED_NOTE} (sent ${h} h ago, codes last ${Math.round(ttl / 3600000)} h)` };
  }
  const save = typeof raw.save === 'string' ? raw.save : '';
  if (!save) return { ok: false, reason: 'nosave', message: 'that copy has no career in it' };
  let saveRaw: unknown;
  try { saveRaw = JSON.parse(save); } catch {
    return { ok: false, reason: 'malformed', message: 'the career inside that copy is not readable' };
  }
  const bad = saveProblem(saveRaw);
  if (bad) {
    // A save from a newer schema is the one case the player must not be able to wave through.
    return { ok: false, reason: /NEWER/.test(bad) ? 'newer' : 'nosave', message: bad };
  }
  const summary = summarizeSave(save);
  if (!summary) return { ok: false, reason: 'nosave', message: 'the career inside that copy is not readable' };
  summary.sentAt = at;
  summary.ageMs = ageMs;
  return {
    ok: true,
    envelope: { v: raw.v, kind: 'career-copy', app: String(raw.app || ''), at, ttl, bytes: Number(raw.bytes) || save.length, save },
    summary,
  };
}

// =====================================================================================
// MQTT 3.1.1 over WSS — retained publish + subscribe. Same packets as src/netplay.ts, plus the
// RETAIN flag on PUBLISH (netplay never retains: a match message is worthless a second later).
// =====================================================================================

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

/**
 * PUBLISH. `retain` sets the RETAIN bit (0x01) — the broker keeps this as the topic's retained
 * message and hands it to every later subscriber. QoS 1 adds a packet id and earns a PUBACK, which
 * is the only proof a public broker took the copy; QoS 0 is what we subscribe at.
 */
function publishPkt(topic: string, payload: string, retain: boolean, qos: 0 | 1, pid: number): Uint8Array {
  const p = [...TE.encode(payload)];
  const body = [...utfField(topic), ...(qos > 0 ? [pid >> 8, pid & 255] : []), ...p];
  return packet(3, (qos << 1) | (retain ? 1 : 0), body);
}

function sendBytes(ws: WebSocket, data: Uint8Array): void {
  ws.send(data as unknown as ArrayBuffer);
}

/** Payload text of an incoming PUBLISH (QoS 0 and QoS 1 — we only ever subscribe at QoS 0). */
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
  const end = Math.min(buf.length, start + rem - tl - (qos > 0 ? 2 : 0));
  return TD.decode(buf.subarray(start, end));
}

interface Conn {
  url: string;
  ws: WebSocket | null;
  up: boolean;
  tries: number;
  timer: any;
  acks: number;
}

export interface CopyLinkOptions {
  brokers: string[];
  topic: string;
  clientId: string;
  /** True = SUBSCRIBE to the topic (the receiver); false = publish-only (the sender). */
  subscribe: boolean;
  onPayload?: (payload: string, url: string) => void;
  onState?: () => void;
}

/**
 * One MQTT session per broker on ONE topic. The link is "up" as soon as one broker has taken the
 * subscribe (or, publish-only, as soon as one has accepted CONNECT) — the same dual-homed shape
 * `MqttLink` uses in src/netplay.ts.
 */
export class CopyLink {
  private conns: Conn[] = [];
  private pingTimer: any = null;
  private stopped = true;
  private pid = 1;
  lastError = '';

  constructor(private o: CopyLinkOptions) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    for (const url of this.o.brokers) {
      const c: Conn = { url, ws: null, up: false, tries: 0, timer: 0, acks: 0 };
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
  }

  /** How many brokers are live right now. */
  get upCount(): number { return this.conns.filter((c) => c.up).length; }

  /** PUBACKs received across all brokers (QoS 1 publishes this link has landed). */
  get ackCount(): number { return this.conns.reduce((a, c) => a + c.acks, 0); }

  /** Publish on every live broker. Returns how many sockets it went out on. */
  publish(payload: string, retain: boolean, qos: 0 | 1 = 1): number {
    if (this.upCount <= 0) return 0;
    const pid = (this.pid = (this.pid % 60000) + 1);
    const data = publishPkt(this.o.topic, payload, retain, qos, pid);
    let n = 0;
    for (const c of this.conns) {
      if (!c.up || !c.ws || c.ws.readyState !== 1) continue;
      try { sendBytes(c.ws, data); n++; } catch { /* socket died mid-send */ }
    }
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
      if (type === 2) {                                   // CONNACK -> subscribe (or we are up)
        if (this.o.subscribe) {
          try { sendBytes(ws, subscribePkt(1, this.o.topic)); } catch { /* ignore */ }
        } else if (!c.up) { c.up = true; c.tries = 0; this.recount(); }
      } else if (type === 9) {                            // SUBACK -> this broker is live
        if (!c.up) { c.up = true; c.tries = 0; this.recount(); }
      } else if (type === 4) {                            // PUBACK -> the broker took the copy
        c.acks++;
        this.recount();
      } else if (type === 3) {                            // PUBLISH
        const text = parsePublish(buf);
        if (text !== null) {
          try { this.o.onPayload?.(text, c.url); } catch { /* never break the link */ }
        }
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
    if (c.tries > 6) return;                              // give up: a copy code is not worth a loop
    const wait = Math.min(6000, 900 * c.tries);
    if (c.timer) clearTimeout(c.timer);
    c.timer = setTimeout(() => { c.timer = 0; this.open(c); }, wait);
  }

  private recount(): void {
    try { this.o.onState?.(); } catch { /* never break the link */ }
  }
}

function clientId(tag: string): string {
  return `mjcareer-${tag}-${Math.random().toString(36).slice(2, 10)}`;
}

// =====================================================================================
// SEND — read the career, publish it RETAINED, hand back the code. Nothing local changes.
// =====================================================================================

export interface SendSession {
  code: string;
  topic: string;
  /** Bytes of the save that is on the brokers. */
  bytes: number;
  /** Brokers connected right now (0..2). */
  brokers(): number;
  /** PUBACKs so far — at least one means a broker has the retained copy. */
  acks(): number;
  /** How many times the retained copy has been handed to the brokers. */
  rounds(): number;
  landed(): boolean;
  /**
   * True once the other device has taken the copy: its ACK cleared the retained topic (an empty
   * retained publish), which this session is subscribed for. The re-publish beat stops there — a
   * code that has been used must not be put back on the broker.
   */
  taken(): boolean;
  /** Publish the retained copy again now. */
  republish(): number;
  stop(): void;
  error(): string;
}

export interface SendStart {
  session: SendSession | null;
  /** '' when the session started; the reason otherwise (no career on this device, no broker…). */
  error: string;
}

/**
 * The save this device has, as text — the ENGINE'S OWN path, never a poke at storage:
 * `career.serialize()` when the career is in memory, else the engine's `load()` (a read) first.
 * Returns null when this device has no career. Pure read: it writes nothing.
 */
export function readSave(): string | null {
  try {
    return C.serialize();
  } catch { /* no career in memory yet — the save may still be on disk */ }
  try {
    if (C.load()) return C.serialize();
  } catch { /* corrupt / absent save */ }
  return null;
}

/**
 * START A COPY: take this device's career (`readSave()`), publish it as a RETAINED message on
 * `mj/career/<CODE>` on both brokers, and return the code to read out.
 *
 * The source career is NOT touched: no save, no reset, no flag. The same career can be sent again
 * for a fresh code as often as the player likes.
 */
export function startSend(onState?: () => void): SendStart {
  const save = readSave();
  if (!save) return { session: null, error: 'there is no career on this device to send' };
  const payload = buildEnvelope(save);
  if (payload.length > SYNC_MAX_PAYLOAD) return { session: null, error: 'that career is too big to send' };
  const code = newCode();
  const topic = topicFor(code);
  // A fresh code every time: a new topic, so an old (maybe still retained) copy can never be
  // mistaken for this one, and this one can never be cleared by an old ack.
  let rounds = 0;
  let stopped = false;
  let taken = false;
  let beat = 0 as any;
  const link = new CopyLink({
    brokers: SYNC_BROKERS,
    topic,
    clientId: clientId('send'),
    // SUBSCRIBED as well as publishing, for one reason: the receiver's ACK is a zero-length
    // retained publish on this topic, and if the sender is still warming the copy every 6 s it
    // would put the code straight back on the broker after the device that has the career said it
    // was done (measured: an acked code was fetchable again 6 s later while the sender was still
    // inside its re-publish window). Seeing the empty payload stops the beat for good.
    subscribe: true,
    onState: () => onState?.(),
    onPayload: (payload) => {
      if (stopped || payload !== '') return;      // our own copy echoing back: nothing to do
      taken = true;
      if (beat) { clearInterval(beat); beat = 0; }
      onState?.();
    },
  });
  const bump = () => { rounds++; link.publish(payload, true, 1); };
  link.start();
  const firstTimer = setInterval(() => {
    if (stopped) return;
    if (link.upCount > 0) { bump(); clearInterval(firstTimer); }
  }, 120);
  beat = setInterval(() => {
    if (stopped || taken) { clearInterval(beat); return; }
    bump();
  }, SYNC_REPUBLISH_MS);
  const endTimer = setTimeout(() => {
    clearInterval(beat);
    // The retained copy is the broker's from here on: the sockets go (a copy code is not worth an
    // open connection for ever), and the code keeps working until its 24 h are up.
    if (!stopped) { stopped = true; clearInterval(firstTimer); link.stop(); }
  }, SYNC_REPUBLISH_FOR_MS);
  const session: SendSession = {
    code,
    topic,
    bytes: save.length,
    brokers: () => link.upCount,
    acks: () => link.ackCount,
    rounds: () => rounds,
    landed: () => link.ackCount > 0,
    taken: () => taken,
    republish: () => { bump(); return rounds; },
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearInterval(firstTimer);
      clearInterval(beat);
      clearTimeout(endTimer);
      link.stop();
    },
    error: () => link.lastError,
  };
  return { session, error: '' };
}

// =====================================================================================
// RECEIVE — subscribe to the code, read what is on it, report. Writes nothing.
// =====================================================================================

export interface FetchOutcome {
  ok: boolean;
  envelope?: CopyEnvelope;
  summary?: CopySummary;
  /** Which broker handed the copy over (`SYNC_BROKERS` entry), and how long it took. */
  broker?: string;
  ms?: number;
  reason?: 'bad-code' | EnvelopeProblem | 'not-found' | '';
  message?: string;
}

/**
 * LOOK UP A CODE: subscribe to `mj/career/<CODE>` on both brokers and take the retained copy the
 * other device published. Resolves with the envelope + summary to CONFIRM against — nothing is
 * written here, and no ack is sent (a code stays usable until a device actually installs it).
 */
export function fetchCopy(code: string, opts: { timeoutMs?: number; now?: number; onState?: () => void } = {}): Promise<FetchOutcome> {
  const c = normCode(code);
  if (c.length !== SYNC_CODE_LEN) {
    return Promise.resolve({ ok: false, reason: 'bad-code', message: `a code is ${SYNC_CODE_LEN} letters and numbers` });
  }
  const topic = topicFor(c);
  const timeoutMs = Math.max(2000, opts.timeoutMs ?? SYNC_FETCH_MS);
  const started = Date.now();
  return new Promise<FetchOutcome>((resolve) => {
    let done = false;
    let lastProblem: FetchOutcome | null = null;
    let link: CopyLink | null = null;
    const finish = (out: FetchOutcome) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { link?.stop(); } catch { /* ignore */ }
      resolve(out);
    };
    const timer = setTimeout(() => {
      if (done) return;
      // A payload we could not use is worth reporting as itself; silence means "no code here".
      if (lastProblem) { finish(lastProblem); return; }
      finish({
        ok: false,
        reason: 'not-found',
        message: `no career found for ${displayCode(c)} — the code has expired (a copy code lasts 24 hours) or the other device has not sent it yet`,
      });
    }, timeoutMs);
    link = new CopyLink({
      brokers: SYNC_BROKERS,
      topic,
      clientId: clientId('recv'),
      subscribe: true,
      onState: () => opts.onState?.(),
      onPayload: (payload, url) => {
        if (done) return;
        if (!payload) return;                       // a zero-length retained payload = a cleared code
        const read = openEnvelope(payload, opts.now ?? Date.now());
        if (!read.ok) { lastProblem = { ok: false, reason: read.reason, message: read.message }; return; }
        finish({ ok: true, envelope: read.envelope, summary: read.summary, broker: url, ms: Date.now() - started });
      },
    });
    link.start();
  });
}

/**
 * ACK: the receiver has the copy, so clear the retained message (a zero-length retained publish
 * on both brokers — how MQTT deletes a retained message). Best effort, fire and forget: the code
 * simply stops working, and nothing of the career is left sitting on a public broker.
 */
export function ackCopy(code: string): Promise<number> {
  const c = normCode(code);
  if (c.length !== SYNC_CODE_LEN) return Promise.resolve(0);
  return new Promise<number>((resolve) => {
    const link = new CopyLink({
      brokers: SYNC_BROKERS,
      topic: topicFor(c),
      clientId: clientId('ack'),
      subscribe: false,
    });
    link.start();
    let sent = 0;
    const timer = setInterval(() => {
      if (link.upCount <= 0) return;
      sent += link.publish('', true, 1);
      clearInterval(timer);
      setTimeout(() => { const n = sent; link.stop(); resolve(n); }, 900);
    }, 120);
    setTimeout(() => { clearInterval(timer); link.stop(); resolve(sent); }, 6000);
  });
}

// =====================================================================================
// INSTALL — write the copied save to THIS device and hand it to the career engine's own loader
// =====================================================================================

export interface InstallResult {
  ok: boolean;
  reason?: 'newer' | 'bad-save' | 'no-storage' | 'load-refused' | '';
  message?: string;
  /** What this device had before (so the UI can say what was replaced) — null when it had none. */
  replacedTeam?: string | null;
  /** The career the engine loaded, as text, when it landed. */
  loaded?: string | null;
}

function storage(): Storage | null {
  try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch { return null; }
}

/**
 * REPLACE THIS DEVICE'S CAREER with `saveJson`.
 *
 * The only write in this whole feature, and it only ever touches THIS device:
 *   1. the save is checked (schema version first — a save from a NEWER build is refused outright
 *      and the local save is left exactly as it was);
 *   2. `localStorage['mj-career-v1']` is set to the copied text;
 *   3. `sessionStorage['mj-career-resume']` (this tab's "a career track switch reloaded me" note)
 *      is dropped — it belongs to the career that just went away;
 *   4. the engine's own `load()` runs, so the copied save goes through the SAME revive + version
 *      path a normal page load takes.
 * If the engine refuses it, the previous save is put back and the refusal is reported.
 */
export function installSave(saveJson: string): InstallResult {
  const ls = storage();
  if (!ls) return { ok: false, reason: 'no-storage', message: 'this browser is not keeping saves' };
  let parsed: unknown;
  try { parsed = JSON.parse(saveJson); } catch { parsed = null; }
  const bad = saveProblem(parsed);
  if (bad) {
    const newer = (parsed as { v?: number } | null)?.v;
    return { ok: false, reason: (typeof newer === 'number' && newer > SYNC_SAVE_V) ? 'newer' : 'bad-save', message: bad };
  }
  let before: string | null = null;
  try { before = ls.getItem(C.SAVE_KEY); } catch { before = null; }
  let replacedTeam: string | null = null;
  try {
    const prev = before ? summarizeSave(before) : null;
    replacedTeam = prev ? prev.teamName : null;
  } catch { replacedTeam = null; }
  try {
    ls.setItem(C.SAVE_KEY, saveJson);
  } catch {
    return { ok: false, reason: 'no-storage', message: 'this browser refused to store the career' };
  }
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(C.RESUME_KEY);
  } catch { /* private mode: nothing to drop */ }
  let loaded: string | null = null;
  try {
    loaded = C.load() ? C.serialize() : null;
  } catch { loaded = null; }
  if (!loaded) {
    // The engine would not take it: put the old save back rather than leave this device with a
    // career nothing can load.
    try {
      if (before === null) ls.removeItem(C.SAVE_KEY);
      else ls.setItem(C.SAVE_KEY, before);
    } catch { /* nothing more we can do */ }
    try { C.load(); } catch { /* the old save is back on disk either way */ }
    return { ok: false, reason: 'load-refused', message: 'the game would not load that career — this device is unchanged' };
  }
  return { ok: true, reason: '', replacedTeam, loaded };
}

// =====================================================================================
// Debug handle (window.__CAREER_SYNC) — the same shape as __NET / __CAREER
// =====================================================================================

try {
  const w = typeof window !== 'undefined' ? (window as unknown as Record<string, unknown>) : null;
  if (w) {
    w.__CAREER_SYNC = {
      alphabet: SYNC_ALPHABET, codeLen: SYNC_CODE_LEN, prefix: SYNC_PREFIX, brokers: SYNC_BROKERS,
      topicRoot: SYNC_TOPIC_ROOT, ttlMs: SYNC_TTL_MS, fetchMs: SYNC_FETCH_MS,
      newCode, normCode, normCodeInput, displayCode, topicFor,
      buildEnvelope, openEnvelope, summarizeSave,
      readSave, startSend, fetchCopy, ackCopy, installSave,
      labels: {
        SEND_LABEL, SEND_HINT, RECEIVE_LABEL, RECEIVE_TITLE, RECEIVE_HINT,
        REPLACE_LABEL, REPLACE_BACK, REPLACE_NOTE, EXPIRED_NOTE,
      },
    };
  }
} catch { /* a locked-down window is not a reason to break the module */ }
