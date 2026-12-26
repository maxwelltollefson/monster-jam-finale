# Netplay audit — the ghost stream, the lifecycle, the lobby

Scope: `src/netplay.ts`, `src/netplayUi.ts`, the netplay hooks in `src/main.ts`, and the netMode
branches of `src/racing.ts` (read only — no change was needed there). Transport, protocol
(`PROTO_VER` 3, unchanged: the new pose field is additive and optional) and pairing are as
documented in the skill's `references/netplay.md`.

Everything below was reproduced against the running dev server (`http://localhost:8777`) with two
live pages driven through `window.__NET` / `window.__RACE` / `window.__MJ`, plus a deterministic
bench that drives the real `PoseBuffer` (see §2). Where a number is measured it says HOW; where it
is a code-level finding it says so.

---

## 1. The audit table

| # | Case | Before | After |
|---|---|---|---|
| A1 | **Ghost interpolated on ARRIVAL times, not the sender's clock.** `onPose()` stamped each sample with the local receipt time, so the interpolation brackets were whatever the network produced: two poses 5 ms apart after a burst, or 200 ms apart after a reordered pair. | Brackets wrong on every burst/duplicate/jitter spike → the ghost steps across the burst then freezes (measured: per-frame step error 0.13–0.24 m mean, up to **1.5–2.5 m in one frame** where the truth moved 0.44–0.87 m). | Every pose carries `ts` (the sender's own monotonic ms). The receiver filters `arrival − ts` with a fast-down/slow-up minimum (the lowest-latency path seen) and stamps the sample on that de-jittered timeline, so the brackets are the sender's real 67 ms intervals. Step error **0.018–0.048 m** mean. |
| A2 | **A v3 peer sends no `ts`** | n/a | Falls back to the arrival stamp, byte-for-byte the old behaviour. No `PROTO_VER` bump, so an old build still pairs (a v2 build still gets the existing "wheels/engine will not sync" warning). |
| A3 | **Play-out delay jumped** with the jitter EMA (`delay` recomputed from the EMA every frame: 120 → 155 → 201 ms inside one second). Every change moves the play-out point, i.e. warps the ghost's time base. | Delay moved in 30–80 ms steps; the ghost visibly hitched when the estimator moved. | The delay is **slew-limited** (`POSE_DELAY_SLEW` = 220 ms of delay per second of wall clock → the ghost runs at 0.78×–1.22× for a moment instead of jumping). Target = peak recent interval + 1.25 × jitter, 120–400 ms. |
| A4 | **Sender quantised its own 15 Hz to its frame rate.** The send gate was `now − last >= 1000/15` exactly: a 30 fps page fired every 3 frames (100 ms = **10 Hz**, jitter ±33 ms), a 60 fps page every 4 or 5 frames. | Half the nominal rate on the phone and a 33 ms alternating interval the receiver had to cover. | `POSE_SEND_TOL_MS` (6 ms) takes the gate to 60.7 ms, so 30 fps lands on an exact 2-frame (15.0 Hz) cadence and 60 fps on an exact 4-frame cadence. |
| A5 | **A stalled-then-bursting sender** (a backgrounded phone: rAF stops, poses stop, then a burst on resume). | The arrival timeline *compressed* the burst into a few ms → the ghost smeared the whole hole into one frame or froze for seconds; the jitter EMA was polluted for seconds after. | The hole is a real hole on the sender's timeline. A hole ≤ 250 ms (`POSE_MAX_SPAN_MS`) is replayed at its real speed; anything longer **snaps once** to the truth and holds. Measured on a 400 ms hole: p99 step 2.50 → 1.28 m, mean misprediction 0.57 → 0.22 m. |
| A6 | **A dead stream left the ghost standing in the world** at its last pose for as long as the phase said "racing". | Ghost frozen mid-air, visible, forever (until the phase changed). | `applyGhost()` hides the truck when the newest pose is > 1.2 s old (`GHOST_STALE_HIDE_MS`) and shows it again when poses resume. |
| A7 | **Duplicate / out-of-order poses** | `dt <= 0` returned silently (no counter). | Same rule, now counted (`poses.dropped`, `stats().ghostDropped`) and stated as such in the header. Two brokers still dedupe at the envelope level. |
| A8 | **Per-frame allocations** | `view()` (a whole NetView object + `watch.moves.slice()` + a copied `wins`) was built for EVERY incoming message including 15 Hz poses and 2.5 Hz heartbeats. | `pose` and `hb` no longer trigger `changed()` (nothing in the view depends on them); `pong`/handshake messages still do. |
| B1 | **`leave()` mid-heat** — the big one. | `send({t:'bye'}, 3)` scheduled its repeats through timers that `close()` immediately cleared, and the socket was closed in the same tick: the peer usually got **nothing** and sat on a dead ghost until its 3 s heartbeat gave up. On the leaver's own page nothing was torn down: the ghost truck stayed **drawn and collidable-free in the world**, the local net heat kept timing, the race HUD stayed up, and the player was left staring at a dead track. | The bye is published 3× on the link that is still open (170 ms apart) and the link is stopped 620 ms later. `close()` now runs `teardownMatch()`: watch ends, the local heat stops, the watcher's own truck is un-parked, the ghost is parked via `releaseGhost()`, the menu comes back (`matchExit` hook in main.ts). Measured live: the peer flagged the leave in **< 1.5 s** and ended in `phase: lobby`. |
| B2 | **Peer disconnect / `peerLost`** during a race | The phase stayed `race` with a frozen ghost, the overlay stayed hidden (the UI hides itself while "driving"), so the player saw **nothing at all** — no message, no way out. | `abandon()`: the match in flight is voided (same teardown as B1), the room is kept, the overlay comes back with "X disconnected", and LEAVE / re-pair both work. |
| B3 | **Rejoin into a room that already finished** | The host was in `race-over`/`fs-done` while the new guest was in `lobby`; the host's START replayed into a room whose peer had never seen the match. | A fresh peer (`onJoin` with a new id, or a re-handshake) voids the host's match, sends `{t:'reset'}`, and both land in `lobby`. `onWelcome` also resets a guest that was not in the lobby. |
| B4 | **Leaving and immediately re-hosting on the same code** | The guest kept its stale host id (`onHostBeacon` ignores any host that is not `peerId`) and ignored the new host **for ever** — the room looked occupied and dead. Even a manual rejoin was refused. | A message from a different device after > 1.2 s of silence from the one we paired with drops the old pair and lets the handshake pick the new device up (`onText`). The guest re-joins; the host re-welcomes. |
| B5 | **Two joins to one room** | `busy` was sent and the second guest closed itself — that path was already right. | Unchanged (`busy` + `saveSession(null)` so the refused guest does not auto-resume into a full room). |
| B6 | **A wrong code** | "looking for MJ-XXXX…" for ever, no way to tell "wrong code" from "slow host". | After 9 s: `no host on MJ-XXXX yet — check the code`. Also: the join field used to `maxlength=4`, so typing `MJ-937F` silently produced the code `MJ93`; the `MJ-` prefix is now stripped before normalising, `maxlength` is 8, and `inputmode` is the valid `text` (it was the non-existent `latin`). |
| B7 | **A browser reload mid-match (the page-level rejoin path)** | `saveSession()` was only called by the guest's track-follow branch, so a plain reload had **no** saved session and never rejoined — the room was lost and the peer waited 3 s to notice. | The room is saved on `host()`/`join()` (and cleared on `leave()`/`busy`), so **any** reload resumes via `resume()`. If the peer was mid-match, the host sees the re-handshake (`onJoin` with its own peer id while `phase !== 'lobby'`), voids the match and both sides land in the lobby — instead of racing a ghost that cannot answer. |
| B8 | **The host's track changing while paired** | The host sent the new `trackId`, the guest followed only when `phase === 'lobby'` — and mid-match nobody followed, leaving the two pages on different tracks with a live match. | The host notices its own track change (`trackId` vs `hooks.track()`), voids the match and sends `reset`; the guest follows the host's track in **any** phase (its reload re-pairs it through B7). |
| B9 | **Mode switch after pairing** | `setMode()` only speaks on the host and only while `paired` — correct, but the guest's view could keep a stale mode after a re-pair. | Unchanged on the host (verified: `setMode` on the guest is refused); `onWelcome`/`onReady` still carry the mode, and a fresh pairing now always lands in the lobby with the host's mode. |
| B10 | **Starting before the peer is ready / pressing START twice** | `startMatch()` guarded on `state==='paired' && !peerLost`; a second call was stopped by the phase change, but nothing stopped a START while the link was down. | Added `!linkUp`. `fs/begin`, `fs/turn`, `fs/result`, `rc/round`, `rc/finish`, `rc/result`, `rc/over`, `bye` repeats moved from 130 ms to 200 ms spacing (a 300 ms relay RTT used to outrun the repeats). |
| B11 | **The guest pressing things it should not** | `start`/`next`/`setMode` refused server-side and hidden by the UI. | Verified live: `canStart` false, `next()` false, `setMode` ignored, `start()` returns `lobby`. |
| B12 | **A net match left running when the player exits** | `quitToMenu()` called `netplay.close()`, which only *hides the lobby overlay*: the room stayed paired, the ghost stayed drawn. | `quitToMenu()` now calls `session.leave()` when a room is live (and the pause sheet is still refused during a net match, which is correct — a second device would keep driving). |
| B13 | **The second truck (the ghost body) on exit and reload** | `parkAi()`/`releaseGhost()` were only reached when the phase happened to drive them; a reload rebuilt the ghost at boot and parked it (already correct). | Every exit path (B1/B2/B3/B8, quit) now ends in `releaseGhost()` → `visible = false`, body at (0,−600,0), gravity 0, deactivated. Verified live after a finished match: `{vis:false, net:false}`. |
| B14 | **A net heat that cannot start locally** (a race on a freestyle track) | The host held a round the guest could not drive, and waited out its **22 s** grace timer for a DNF. | The device reports `null` (DNF) as soon as `startNetHeat` refuses, so the round resolves in ~100 ms with the reason on screen. |
| B15 | **A guest that reloads comes back with a NEW id** while the host still holds the old one → the host answered `busy` and the guest **closed itself for good**, locked out of its own room while the host sat on the dead peer. Found in a live run (host `paired` + "GUEST disconnected", guest `closed` after 5 messages). | A guest that reloads was refused and never retried. | The host only refuses while the guest it has is really alive (`now - peerLastSeen < PEER_TIMEOUT_MS`), and a first `busy` is now a **soft** refusal: the guest says so, waits 2 s and knocks again (a second `busy` closes it). A returning guest needs 1.1–2.2 s to pair again. |
| B16 | **A different device after the paired one has gone quiet** | The rule that drops a dead pair compared the arrival time of *any* message, so the new host's own 700 ms beacons kept it looking fresh and the stale `peerId` was never dropped — the waiting guest stayed `paired` to a host that no longer existed (live: re-host on the same code left the guest stuck). | Track the last message from **the paired id** (`peerIdSeenAt`); another device after 1.2 s of silence from that id re-opens the handshake. Live: re-host on the same code re-pairs the waiting guest in ~2 s. |
| C1 | **Freestyle 2:00 + the 30 s qualification exchange** | Worked; the watcher's watch HUD could be covered by the still-open lobby overlay if a start message arrived without the overlay having been closed (both paths call `netplay.close()`, so in practice it was covered — but nothing enforced it). | Unchanged in substance: `netWatchBegin`/`netRunStart`/`netRaceRound` all close the overlay, and the pill (§D3) is the way back. |
| C2 | **Race best-of-3, both times, the round card** | Times and cards correct; a draw replayed with no point. | Unchanged (verified by code path + the same `applyRound`/`afterRound`); the peer's time now also reaches the racing HUD (`peerRaceTime` → `race.setNetPeerProgress`). |
| C3 | **A red light in a net race** | Not reachable: a net round holds `game.countdown` at 3.0 until the agreed GO, and `truck.drive` is gated on `game.phase === 'running'`, so nobody can leave the line early. The traffic-light tree (`checkRedLight`) only runs in the single-player branch. | Documented as a deliberate difference (a net race has a synchronised start, not a Christmas tree). No change. |
| C4 | **A 5 s penalty in a net race** | `playerTime = raw + penS` is what `onLocalRaceFinish` reports, so the penalised time is what crosses the wire — but if the local heat failed to start the round hung (B14). | Unchanged maths, B14 closed the hole. The penalty therefore lands on the peer as the official time (`hostTime` in the round card = raw + 5.0). |
| D1 | **The lobby's states / code display / close button** | CLOSE while paired hid the overlay and left the player **inside a live match with no way back** (the pause sheet is refused during a net match, and nothing opened the lobby again). | See D3. |
| D2 | **The overlay covering, or being covered by, other overlays** | z-order was right (lobby 56 < garage 60 < controls 130 < pause 100 — the pause is refused during a net match), and `closeOtherOverlays()` closed the garage and the track picker. | Unchanged; the watch HUD (24) and the toast (58) sit where they did. |
| D3 | **Reopening the lobby from inside a match** | Impossible. | A small pill `MJ-XXXX · IN MATCH` (top-left, 34 px, safe-area aware, z 30) appears whenever a room is live and the lobby is closed. Tap the code → the lobby opens **even while driving** (`forceLobby`) and offers LEAVE MATCH; tap ✕ → leave at once. That is also the only in-match exit a net race has. |
| D4 | **Touch vs controller layout** | Nothing in the lobby assumes both devices use the same input. The touch pad hides when a controller connects (`inputs.ts`) and the watch HUD hides `#touch` entirely. | Unchanged — no netplay code reads the input device, so a controller host + touch guest is symmetric. |
| D5 | **Portrait vs landscape** | The overlay is a flex column with a scrollable body and a `max-height: 560px` landscape block (code font, button heights, input height). | The pill is placed with the safe-area insets and is 34 px tall; it does not sit on the TRACKS pill (top-left, below the safe area). |

---

## 2. The ghost stream, measured

### 2.1 The method

`PoseBuffer` is a pure class — no transport, no DOM — so it can be driven with a **known** trajectory
and a **known** arrival pattern. `scratch/mj/net-audit/ghost_bench.js` (run inside the game page via
`import('/src/netplay.ts')`) does exactly that:

* the "truck" is a slalom with hops at ~26 m/s (0.50 m of travel per 60 fps frame, 1.00 m per 30 fps
  frame);
* the sender emits one pose whenever its **own** 15 Hz gate fires, quantised to its own frames
  (60 fps → 67 ms, 30 fps → 67/100 ms alternating) — the real send loop, reproduced;
* each packet arrives after a fixed 110 ms plus uniform ±30 ms jitter (seeded, so before and after
  see the same arrivals), optionally with a **stall** in which the sender goes silent and everything
  it missed arrives in one burst;
* the receiver delivers arrivals and calls the real `sample()` once per rendered frame at its own
  rate, and records what it would DRAWN;
* the metrics are taken against the true pose: per-frame step, **step minus the truth's own step**
  (smoothness), and the **misprediction** — the distance between the drawn ghost and where the truck
  actually was, at the best possible play-out lag (which is also reported).

### 2.2 The numbers (before → after, same seeds, same stream)

| case | hold % | max step (m) | p99 step (m) | step error vs truth, mean abs (m) | misprediction mean (m) | misprediction p95 (m) | best lag (ms) |
|---|---|---|---|---|---|---|---|
| 60 fps → 60 fps, ±30 ms | 1.1 → 1.0 | 2.113 → **0.784** | 1.155 → **0.612** | 0.1320 → **0.0185** | 0.388 → **0.109** | 0.892 → **0.280** | 230 → 210 |
| **60 fps → 30 fps**, ±30 ms | 0.8 → 0.8 | 2.542 → **1.451** | 2.161 → **1.223** | 0.2445 → **0.0335** | 0.389 → **0.107** | 0.893 → **0.281** | 230 → 210 |
| **30 fps → 60 fps**, ±30 ms | 1.1 → 1.1 | 2.062 → **1.186** | 1.239 → **0.678** | 0.1299 → **0.0263** | 0.441 → **0.270** | 0.969 → **0.430** | 240 → 220 |
| 30 fps → 30 fps, ±30 ms | 0.8 → 0.8 | 2.613 → **1.663** | 2.136 → **1.367** | 0.2322 → **0.0479** | 0.436 → **0.273** | 1.032 → **0.428** | 240 → 220 |
| 60 fps → 30 fps **+ a 400 ms stall** | 3.4 → 3.4 | 7.454 → 8.845 | 2.496 → **1.277** | 0.2879 → **0.0790** | 0.569 → **0.217** | 1.258 → **0.338** | 230 → 210 |
| 60 fps → 60 fps, ±80 ms | 2.0 → 3.5 | 4.405 → **2.803** | 2.284 → **1.337** | 0.3089 → **0.0859** | 1.026 → **0.640** | 2.332 → **1.412** | 260 → 220 |

Two further "after" cases (no before run, they exist to bound the failure): a **3 s** stall (a phone
backgrounded mid-race) gives one 24 m jump — the distance the truck really covered while it was
blind — then exact tracking (misprediction mean over the whole 12 s 11.6 m, p99 step 1.10 m); a
400 ms stall at 30 fps → 30 fps gives p99 step 1.37 m and misprediction mean 0.43 m.

**What the numbers say.** The one the player feels is `step error`: with the old code the ghost's
per-frame movement was wrong by 0.13–0.24 m on average and by up to 1.5–2.5 m in a single frame
(the truth moves 0.44–0.87 m per frame) — that IS the "jittery/teleporty" report, and it is present
even at 60/60. After the fix it is 0.018–0.048 m mean, i.e. the ghost moves at the speed the truck
really moved, and the misprediction against the true pose drops 3–4× (0.39–0.44 m → 0.11–0.27 m).

The **stall** case is the honest one: a hole in the stream cannot be interpolated. Max step goes
from 7.5 to 8.8 m in that single frame (before: the ghost smeared it across several frames, which
shows up as a bad p99 — 2.50 m vs 1.28 m now), and everything else improves. That is a limit of the
transport (no prediction of a truck we cannot see), not a bug: the ghost freezes while the phone is
silent and rejoins in one step.

### 2.3 Two-device clock basis

There is no shared clock. Two different mechanisms are used and neither is new:

* the **pose stream** no longer needs one: the receiver only ever compares the sender's *interval*
  (the minimum of `arrival − ts` removes the offset itself).
* the **race start** still uses `Date.now()` + the NTP-lite offset from `ping/pong`, anchored to the
  lowest-RTT sample. Measured live with a 274 ms broker RTT: the two pages computed GO instants
  **39 ms apart** (`goB − goA = −39.1 ms`). The residual is ±(RTT/2) worst case by construction —
  a relay with no NTP cannot do better. 4.2 s of lead (`RACE_LEAD_MS`) absorbs it; a phone on a
  slower broker would see up to ~±150 ms, which is a **known limit** (documented, not fixed).

### 2.4 Cost

`scratch/mj/net-audit/perf_bench.js` runs the old and the new `push()`/`sample()` over the same
20 000-frame 15 Hz stream in the page:

| | µs per frame |
|---|---|
| old buffer | 0.305 |
| new buffer (sender clock + offset filter + slew + span clamp) | **0.510** |

+0.2 µs per frame — 0.0002 ms, against a netplay section the game already measures at ~0.01 ms.
No allocation is added on the per-frame path: `push()` reuses the incoming sample object, `sample()`
writes into the existing `PoseOut`, and the offset filter is three scalars. `queueMicrotask`/`Map`/
spread are not used anywhere on that path.

---

## 3. What was changed (files)

**`src/netplay.ts`**
* `PoseSample` gains `s` (sender stamp) and `a` (arrival); `t` is now the de-jittered play-out time.
* `PoseBuffer`: minimum-latency offset filter (fast down, rate-limited up, re-anchor after 3
  out-of-range packets = a peer whose clock restarted), `peak`/`jitter` drive the delay target,
  **slew-limited** delay, **clamped interpolation span**, `dropped` counter, `offsetMs`.
* New constants: `POSE_DELAY_MAX_MS` 400, `POSE_MAX_SPAN_MS` 250, `POSE_DELAY_SLEW` 220,
  `POSE_SEND_TOL_MS` 6, `GHOST_STALE_HIDE_MS` 1200.
* `sendPose()` sends `ts`; the send gate fires 6 ms early.
* `onPose()` passes `ts`/arrival; `applyGhost()` hides a ghost whose stream is > 1.2 s stale.
* `teardownMatch()` + `abandon()` + `onReset()`; `close()` tears a live match down; `leave()`
  flushes the bye and stops the link 620 ms later; `onJoin`/`onWelcome` reset a room that is
  mid-match; a new device after 1.2 s of silence re-pairs (`onText`); the host voids a match when
  its own track changed.
* `saveSession()` on host/join, cleared on leave/busy → any reload resumes.
* `startMatch()` requires `linkUp`; critical repeats 200 ms apart; joining timeout hint; `reset`
  message; `matchExit`/`peerRaceTime` hooks; `pose`/`hb` no longer churn `changed()`.
* `onJoin` refuses only while the existing guest is really alive and a first `busy` is soft (the
  guest retries once); `peerIdSeenAt` tracks the paired id so a device that has gone quiet can be
  replaced; the host voids its match when its own track changed.

**`src/netplayUi.ts`**
* The in-match pill (`#mjNetPill`) with open/leave; `forceLobby` so the lobby can be opened while
  driving; the join field (prefix strip, `maxlength` 8, `inputmode="text"`).

**`src/main.ts`**
* `matchExit` hook (full teardown incl. the menu), `peerRaceTime` hook, the DNF report when a net
  heat cannot start, `quitToMenu` leaves a live room instead of hiding the lobby.

**`src/racing.ts`** — not modified.

---

## 4. Verification

### 4.1 A live two-page run — 26/26 checks

Two tabs of one browser on `http://localhost:8777`, driven through `window.__NET` / `window.__RACE`
(the log is `scratch/mj/net-audit/audit_log.txt`, run `F6`). `FAILED: []`.

| # | check | result |
|---|---|---|
| 0 | two tabs live on the racing track | PASS |
| 1 | paired over the public broker | PASS, **1.1 s**, RTT 255–345 ms |
| 2 | guest cannot start / host can | PASS |
| 3 | guest `setMode` refused | PASS |
| 4 | guest `next()` refused | PASS |
| 5 | mode switch reaches the guest | PASS (race/race) |
| 6 | a double START arms exactly ONE round | PASS — **GO skew 2.7 ms** |
| 7 | both in phase race with the net heat live | PASS |
| 8 | the host books a 5 s out-of-lane penalty | PASS — `penS 5`, 1 entry |
| 9 | both heats finished | PASS — host raw **13.36 s**, guest raw 11.93 s |
| 10 | the round card is up on both | PASS — identical on both (`hostTime 18.36`, `guestTime 16.93`) |
| 11 | **the penalised time crossed the wire** | PASS — card **18.36 s = raw 13.36 + 5.0**, the peer's card shows the same 18.36 |
| 12 | guest wins on the penalised time (both sides) | PASS |
| 13 | wins tally on the guest | PASS 0–1 |
| 14 | NEXT ROUND starts round 2 on both | PASS |
| 15 | round 2: host wins, 1–1 on both | PASS (10.88 vs 12.41) |
| 16 | race over, same winner both sides | PASS — host 2–1 |
| 17 | ghost parked + net heat stopped after the match | PASS `{vis:false, net:false}` |
| 18 | a guest REMATCH starts a fresh match | PASS |
| 19 | wins reset | PASS |
| 20 | **a LEAVE reaches the peer via bye** | PASS — **0.19 s** (was: nothing, the peer waited ~3 s for the heartbeat) |
| 21 | the survivor's match is abandoned, not stuck | PASS — `lobby`, hint "HOST left the match" |
| 22 | no orphan ghost on the survivor | PASS |
| 23 | the leaver's match is torn down | PASS — ghost hidden, net heat off, `game.phase menu`, room closed |
| 24 | re-host on the same code re-pairs the waiting guest | PASS (~2 s) |
| 25 | both back in the lobby | PASS |
| — | console errors/warnings on both pages | **0** |

Timings: 7 s per boot, 1.1 s to pair, 2.7 ms GO skew (2.3 ms on a second run, 39 ms on a third with
a 274 ms RTT — the spread is the relay's, see §5.2).

### 4.2 Per-frame cost on the live page (`__T.bench(20000)`)

| call | µs per call |
|---|---|
| `session.tick()` (beacons/heartbeat/pose-out gate) | 0.76 |
| `applyGhost()` | 0.27 |
| `updatePeerAudio()` | 0.25 |
| `view()` | 0.45 |

and the buffer itself, old vs new, over the same 20 000-frame stream: 0.305 → 0.510 µs (§2.4). The
whole netplay section stays well under the 0.01 ms the game's own perf probe reports for it, and no
allocation was added to the per-frame path.

### 4.3 What was NOT re-measured live

* **The mixed-rate ghost numbers are bench numbers** (§2.2), not a live two-page rate pair. The
  bench drives the real `PoseBuffer` with the sender's real cadence and a seeded arrival pattern;
  a live 60 fps/30 fps pair kept losing a tab to the dev server's HMR reload (below) inside the
  9–12 s measurement window. The live runs that did complete show the stream working in both
  directions (poses counted both ways, `ghostOffsetMs`/`ghostDelay` sane, the ghost parked at the
  end of the match in #17).
* **Freestyle end to end** (fs-run → fs-watch → swap → fs-done, the 30 s qualification exchange)
  was not re-run in this session; the code path is unchanged except for the overlay-open handling
  of §D and the teardown of §B.
* **A browser reload mid-match** was not exercised live either; the save/resume path it now takes is
  covered by #24 (a re-handshake re-pairs a returning device) and by `saveSession()` on
  `host()`/`join()`.

Why, plainly: the dev server is shared with another pass that is editing `src/`, and Vite's HMR
client calls `location.reload()` — an unforgeable method a page cannot neutralise — on every file
save, so a two-page measurement loses its tabs at random (three of the live attempts died that
way: one at the GO, one mid-pairing). On top of that this machine ran at ~41 GB of commit charge
with the boot watchdog firing ("game did not start") ~15 s before the app finished booting, and the
browser harness restarted between calls. The 26 checks above are from a run where nothing
interfered.

## 5. Known limits (stated, not fixed)

1. **A stalled sender cannot be interpolated.** A hole > 250 ms is one jump of the distance the
   truck covered. A backgrounded phone is a 1–10 s hole: the ghost hides after 1.2 s and rejoins in
   one step.
2. **No shared clock.** The race start is ±(RTT/2) worst case (39 ms measured at 274 ms RTT).
3. **No prediction.** The ghost is drawn 120–400 ms behind the peer by design; the delay adapts but
   never extrapolates.
4. **A public broker.** QoS 0, no delivery guarantee, duplicates dropped by (sender, seq) and
   out-of-order poses dropped by timeline. Critical messages repeat 3× at 200 ms; a peer that loses
   all of them still converges through the 700 ms beacons / 400 ms heartbeat.
5. **A net race has no red light** (a synchronised GO, not a traffic tree) — the 5 s out-of-lane and
   missed-ramp penalties do apply and do cross the wire.
