# Backflip research: why a backflip is so hard on this game's flip ramps

**Scope.** A read-only investigation on `a15dec8` (the revert that put `src/main.ts`'s fading-torque
`applyAirPitch` back byte-for-byte) with the dev server on `:8777`. **No source file, no track data
and no prop data was touched.** Every number below was measured on that tree with the probe harness
in `%LOCALAPPDATA%\hermes\cache\scratch\mj\bf3\` (`harness.js` + `sweep.py` + `analyse.py`), driving
the game through `__MJ.place` / `__MJ.press` / `__MJ.stepAssisted` — the **live** step path
(`stepPhysics` → `applyAirPitch`), not `__MJ.stepSim` (which does not call `applyAirPitch` at all).
The levels were probed live while another agent was editing `src/trackPolish.ts`, `src/arena.ts`
(props), `src/propColliders.ts` and `props.json`, so the prop-collider numbers below are what the
dev server was serving at probe time (the air-pitch path itself is untouched by that work).

---

## TL;DR

* **The air-pitch model is not the reason a flip fails — it is the reason a flip needs so much
  air.** The model's ceiling is not the cap (229 deg/s), it is the 1.2 s time constant: from a
  standing start in the air it takes **2.6 s to rotate 354 deg**, from a nose-down hand-over
  **2.9 s**, from a nose-up hand-over **2.0-2.3 s**.
* **What the ramps actually give** (ballistic air time from the measured lip speed and launch
  pitch) is **1.5-2.0 s** on every flip ramp except two, which give **2.6-3.1 s** (las-vegas's
  cliff gives 2.36 s but from a 8.6 m drop, and the truck lands on its lid).
* **A backflip IS creditable today, with the reverted physics, on exactly two lines** (measured,
  `judgeDelta`): **Glendale's second container** (75.13, -163.07) at yaw 90 from an 80 m run-up
  (judges: *"632 deg back rotation off 6.6 m of air"*, 37 pts) and **Fargo's container**
  (32.67, 77.52) at yaw 0 from a 62-70 m run-up (*"527 deg back rotation off 8.1 m of air"*).
  Both leave the lip at **67-74 deg nose-up and 28-34 mph**.
* **The binding constraint is the launch, not the physics.** Ranked per ramp: **(c) lip speed lost
  on the kicker face** (Glendale's dirt mound eats 55 % of a 43 mph approach) and **(a) air time**
  first, **(e) the nose-down hand-over** second, the drag of the 1.2 s lag third. Detail in
  "Per-ramp verdicts".
* **Top two non-physics levers:** (1) give the kicker a **long gentle transition into a short steep
  lip** so the truck keeps 30+ mph and leaves nose-up — measured to be worth **+120 deg and -0.6 s
  of required air**; (2) make the **far side of the lip a drop, not a slope**, so the ramp hands
  the truck over nose-**up** — the two ramps that hand over nose-down do so at -27 to -74 deg/s,
  the credited glendale B line at +103 deg/s, and the sign is worth **+120 deg on the same 2.4 s
  flight**.
* **Raising `AIR_PITCH_RATE_CAP` would not fix it either** — τ = I·cap/T rises with the cap, so
  cap 229 → 344 deg/s only cuts the required air time from 2.94 s to 2.67 s. The lever inside the
  physics is the **torque**, not the cap (doubling it: 2.94 s → 2.29 s). Listed separately as
  physics, not recommended.

---

## PART 1 — How a real Monster Jam backflip is actually done

### 1.1 What the obstacle is

The sport's own description of the ramp is the single most useful fact here:

> **"Dirt: The typical backflip ramp. Built just like a regular dirt ramp, but significantly
> steeper, to a 90 degree angle straight up."**
> — *Backflip*, Monster Trucks Wiki, <https://monstertruck.fandom.com/wiki/Backflip>

The same page lists the other backflip-ramp types: a **shipping container** (sometimes two, raised
on "a few feet of dirt with ramps on either side" — used where the dirt is too loose for a proper
dirt ramp), the **wall** at World Finals, a **dumpster** on a dirt pad with its sides forming "the
90 degree portion", a **trailer**, a **car** ramp, and a **tire** ramp built out of the 8-pack
wheelie ramp.

So the real backflip obstacle is not a 40-50 deg mound. It is a **ramp whose face finishes vertical
(90 deg)** — the truck is still climbing when it leaves, and it leaves going **up and rotating
nose-up about its rear axle**.

The 8-pack variant is the arena "mini-flip": *"In 2019, Monster Jam incorporated the 8-pack into
the side of a stadium ramp to make the mini backflip ramp … Starting in 2020, it was used in all
Monster Jam Triple Threat Series events as an arena backflip ramp."*
(<https://monstertruck.fandom.com/wiki/8-Pack_Wheelie_Ramp>,
<https://monstertruck.fandom.com/wiki/Mini-Flip>). Real drivers land mini-flips off it — Brad
Allen's first US stadium mini-flip and the 4-ft racing-lane version are both listed on the Mini-Flip
page.

The steel-only arena format (Monster Jam Ramped Up, 2024) uses the **Monstergon**: *"a steel ramp
with five unique ramps, six ramps in total, that stands four feet high"*
(<https://www.monsterjam.com/en-us/news/introducing-monster-jam-ramped-up-with-the-new-monstergon/>).

### 1.2 The truck, the speed, the air

* Truck: about **10.5 ft (3.2 m) tall, 12.5 ft (3.8 m) wide, 17 ft (5.1 m) long, 12 000 lb
  (5.4 t)**, on 66-inch tyres (<https://www.monsterjam.com/en-gb/monster-jam-101/>,
  <https://www.bbc.com/news/articles/c2060lmepk3o>; the 66-inch tyre figure is also in
  *When Trucks Fly*, New Yorker, <https://www.newyorker.com/magazine/2023/08/21/when-trucks-fly>).
* Big air: Monster Jam's own glossary says trucks *"can launch up to 30 feet into the air and
  travel more than 130 feet"* (<https://www.monsterjam.com/en-us/monster-jam-lingo/>). A 30 ft
  (9.1 m) apex is **~2.7 s of hang time** in free flight — that is the real order of magnitude a
  backflip has to work with.
* The real records are not close calls: Tom Meents over-rotated his first public backflip at World
  Finals 10 and landed on the tail
  (<https://monstertruck.fandom.com/wiki/Backflip>); the first successful double backflip history
  is documented at
  <https://www.roadandtrack.com/motorsports/a26553529/a-brief-history-of-monster-trucks-doing-multiple-backflips/>.

### 1.3 How the driver rotates the truck in the air

Three mechanisms, in the order they matter:

1. **The ramp's own nose-up launch.** *"When a monster truck climbs a steep ramp, the front end is
   lifted, generating enough force for the front end to move backward as the truck rotates in the
   air. Meanwhile, the back wheels maintain traction on the ground longer than the front, so when
   the flip is initiated, they simply swing with the truck's rotation."*
   (<https://www.slashgear.com/1891772/monster-truck-backflips-explained/>). With a face that
   finishes vertical, most of the initial angular velocity is delivered **by the ramp**, in the
   right direction.
2. **Throttle/brake reaction torque from the wheels — the in-air control.** The driver's own
   coaching: *"you want to have the perfect amount of speed to the obstacle, get on the throttle
   when the front tires hit the obstacle and then you follow through to the rear tires are all the
   way in the air; you learn to give it more throttle or maybe apply the brakes early depending on
   …"* (Spin Master *Pro Driver Guide: How to Do a Perfect Backflip*,
   <https://www.youtube.com/watch?v=hDc-HF3NRgM>). Spinning the wheels up drives the chassis back
   (nose up); brake/reverse drops it. This is exactly the mechanism `applyAirPitch` models.
3. **The chassis attitude the ramp already gave it.** Bryce Kenny, on his own backflip container:
   *"If you hit our backflip container with some momentum and a little bit of power, it's easy to
   get the truck to rotate."* (<https://www.gtmotorsports.org/b-f-bryce-kenny/>) — "momentum and a
   little bit of power" at the container, then the rotation follows.

There is no aerodynamic or suspension control quoted anywhere; nobody talks about "holding" the
truck at a rotation rate. The sport's own framing is **ramp first, throttle second**.

### 1.4 What the sources do not give

No published drawings or footage telemetry exist for the pro backflip ramp's numbers (face height,
face length, run-in length, entry speed, hang time). What is published is the *shape* (a dirt ramp
that finishes at 90 deg), the *transports* (container / dumpster / wall / trailer / car / 8-pack /
4-ft steel Monstergon), and the *truck* (3.2 x 3.8 x 5.1 m, 5.4 t, 30 ft / 130 ft big-air, ~2.7 s
of air at 30 ft). Any numeric claim tighter than that about the real ramp would be invented, so
this report makes none.

Also: **"slobber knocker"** is an American-football term for a violent collision
(<https://wordhistories.net/2020/12/08/slobberknocker-slobberknock/>) and does not appear as a
Monster Jam move in any source found. It is not used below as if it were one.

---

## PART 2 — Why it is so hard in *this* game (measured)

### 2.1 The model, and its real ceiling

`src/main.ts` (`applyAirPitch`, restored at `a15dec8`):

```
AIR_PITCH_TORQUE    22000  N·m    (fades to 0 as the rate approaches the cap)
AIR_PITCH_RATE_CAP  4.0    rad/s  = 229.2 deg/s
AIR_PITCH_DEADZONE  0.05
```

With the body pitch inertia I ≈ 6 300-6 650 kg·m² the rate obeys
`w(t) = CAP - (CAP - w0)·e^(-t/τ)` with **τ = I·cap/T = 1.145 s**, and the rotation over a flight
of length `Tf` is

```
theta(Tf) = CAP·Tf - (CAP - w0)·τ·(1 - e^(-Tf/τ))
```

**Verified in flight**: fitting the measured rate trace of two real flights (WF25's 8-pack,
Fargo's container) to that form gives **τ = 1.215 s and 1.205 s** (rms 0.5 deg/s), i.e. the model
plus Jolt's ~0.05-0.1 /s angular damping is exactly what the game does. Using τ = 1.21 s:

| hand-over rate `w0` (deg/s, + = nose-up) | air time a 354 deg flip needs |
|---|---|
| -120 | 3.18 s |
| -60 (nose-down, what a fast run at a mound gives) | **2.94 s** |
| -30 | 2.78 s |
| 0 | 2.62 s |
| +30 | 2.46 s |
| +60 | **2.31 s** |
| +120 | 2.01 s |

354.3 deg is the judges' bar: `FLIP_TOL = 0.1 rad` in `src/judging.ts`, i.e. `pitchRot` must reach
2π − 0.1.

Rotation bought by a flight of `Tf` seconds:

| Tf | w0 = -60 | w0 = 0 | w0 = +60 | w0 = +120 | required avg rate |
|---|---|---|---|---|---|
| 1.25 s | 66 | 112 | 158 | 203 | 283 deg/s |
| 1.50 s | 102 | 152 | 202 | 252 | 236 deg/s |
| 2.00 s | 185 | 242 | 298 | 355 | 177 deg/s |
| 2.40 s | 260 | 320 | 380 | 440 | 148 deg/s |
| 2.80 s | 339 | 402 | 465 | 528 | 127 deg/s |

Read that table twice: **the cap (229 deg/s) is never the binding number.** A 2.8 s flight from
`w0 = -60` needs only 127 deg/s average, yet the model delivers 339 deg because it spends the first
second catching up from 60 deg/s behind. The lag is the whole story.

### 2.2 What geometry the flip ramps actually are

Read out of the live level (`__MJ.arena.dirt.heightAt` profiles + `__MJ.arena.props.placement`):

| track | flip ramp prop(s) | drawn? | collided? | the surface the truck actually rides |
|---|---|---|---|---|
| glendale-wf-freestyle | `atltrenchboxcolorb` @ (75.1605, -93.1542) yaw -105 and (75.1272, -163.0725) yaw -75 | yes | **no** (`noCollide`, `rampBuried` 0.93 / 0.91 — the prop's own `Trench_Box_Ramp_A/B` is 91-93 % underground) | the heightfield: a **2.13 m mound**, ~50 deg faces, 4-5 m flat top, far side falls at -50 deg |
| glendale-wf-freestyle | `backfliponesided` @ (74.05, -92.91) and (74.06, -163.47) | **no** (level-hidden) | no | same mound |
| las-vegas-fs-mania | 4 × `backflipdirt` @ (139.95, -143/-149/-155) and (-20.56, -116.36) | **no** (all level-hidden) | no | a **9.07 m deck** (x 138-148) with a 22-40 deg west face and a **6.4-9 m cliff** on the east; plus a 1.5 m mound on a 4.77 m platform |
| allegiant2026 | `miniflip` @ (20.07, 29.32) | yes | yes: `8Pack_Ramps_Red` **trimesh** 1.05 m rise / 0.98 m run, 4.06 m wide, + `8Pack_Tires` hull to 1.80 m | the prop (it is the only flip ramp in the game whose collider is its own kicker face) |
| world-finals-25-freestyle | 2 × `8packnew` @ (-65.78, -53.35) and (-65.82, -89.19) | yes | yes, but the sculpt buries them (`proud` 0.27 / 0.32 m) | the sculpt: ~2.5 m the truck climbs with a 2.53 m tyre-stack top |
| wmt-fargo-2026-freestyle | 3 overlapping `trenchbox` @ (32.67, 77.52) | yes | yes, to 4.92 m | the sculpt: a **symmetric mound, 2.02 m above a 1.50 m floor**, faces 40-44 deg |

Note the pattern: **four of the six flip obstacles are dirt mounds, and the mound is symmetric** —
the truck climbs a 40-50 deg face and then the surface falls away at -33 to -56 deg underneath it.

### 2.3 Measured, per ramp (best line found on each)

Method: sweep the approach heading in 15 deg steps, drop-run the truck from a set run-up distance,
press throttle (`applyAirPitch` gets +1 for the whole flight), and integrate the body's pitch rate
about its own X axis. "ballistic air" is the projectile time from the measured lip speed and launch
pitch over that lip height — the check that separates a real flight from a truck sitting on its
roof (`judging.ts` calls *any* no-wheel-contact state airborne, so the judge's air segment keeps
running while a truck rests on its lid).

| ramp | best line | launch pitch | lip mph | ballistic air | rotation | credited |
|---|---|---|---|---|---|---|
| glendale A (75.16, -93.15) | yaw 90, 75 m run-up | 62.2 deg | 21.7 | 1.97 s | **312 deg** | no |
| glendale B (75.13, -163.07) | yaw 90, 80 m run-up | 69.7 deg | 28.5 | 2.60 s | **512 deg** (judges: 632) | **YES** |
| las-vegas deck (139.95, -149.1) | yaw 75, 30 m | 42.2 deg | 26.5 | 2.36 s | 194 deg | no |
| las-vegas mound (-20.56, -116.36) | yaw 300, 30 m | 42.3 deg | 21.0 | 1.49 s | 116 deg | no |
| allegiant miniflip (20.07, 29.32) | yaw 270, 45 m | 59.8 deg | 17.8 | 1.63 s | 171 deg | no |
| allegiant miniflip (best rotation) | yaw 180, 45 m | 26.8 deg | 36.5 | 1.71 s | 194 deg | no |
| wf25 8packnew r1 (-65.78, -53.35) | yaw 180, 45 m | 65.5 deg | 18.8 | 1.84 s | 192 deg | no |
| wf25 8packnew r2 (-65.82, -89.19) | yaw 180, 65 m | 64.7 deg | 19.4 | 1.87 s | 198 deg | no |
| fargo container (32.67, 77.52) | yaw 0, 62-70 m | 69.9-74.5 deg | 29.7-34.3 | 2.69-3.14 s | **475-527 deg** | **YES** |

Required vs delivered (model at the measured ballistic air time):

| ramp | launch pitch | lip mph | air | needed air | needed lip mph | rotation | credited |
|---|---|---|---|---|---|---|---|
| glendale A (steep line) | 62.2 | 21.7 | 1.97 | 2.34 | **26.7** | 312 | no |
| glendale B | 69.7 | 28.5 | 2.60 | 2.09 | 22.1 | 512 | YES |
| las-vegas deck | 42.2 | 26.5 | 2.36 | 2.76 | **34.7** | 194 | no |
| las-vegas mound | 42.3 | 21.0 | 1.49 | 2.83 | **44.4** | 116 | no |
| allegiant miniflip | 59.8 | 17.8 | 1.63 | 2.61 | **31.3** | 171 | no |
| wf25 8packnew r1 | 65.5 | 18.8 | 1.84 | 2.31 | **25.1** | 192 | no |
| wf25 8packnew r2 | 64.7 | 19.4 | 1.87 | 2.31 | **25.3** | 198 | no |
| fargo container | 74.5 | 34.3 | 3.14 | 2.48 | 26.4 | 475 | YES |

### 2.4 Per-ramp verdicts

**Glendale A — the ATL container at (75.16, -93.15) (dirt mound, 2.13 m lip, no prop collider).**
Binding constraint: **(c) lip speed, then (a) air time.** The truck reaches 42.9 mph four metres
before the mound and leaves the lip at **18.5-21.7 mph**: 81 % of its kinetic energy is gone
(measured 42.9 → 18.5 mph across 6 m; the 2.13 m climb itself only accounts for ~11 % of it — the
other ~70 % is the front wheels hitting a 50 deg face at 43 mph). At 62 deg launch pitch and
21.7 mph the ballistic air is 1.97 s against the 2.34 s a flip needs from that hand-over; the
model turns 1.97 s into 281 deg and the truck measures 312 — **42 deg short, every run, on every
heading tried (24 headings × 10 run-ups)**. Terminal: 312 deg.

**Glendale B — the ATL container at (75.13, -163.07).** Binding constraint: **none on the best
line, and that is the problem — it is a knife edge.** Run-up 70 → 306 deg (no credit), run-up 80 →
**512 deg and a credited backflip** (judges' text: *"632 deg back rotation off 6.6 m of air"*,
37 pts), run-up 85 → 318 deg and a **barrel roll** instead. The difference between those three
lines is the entry speed, which decides whether the truck leaves the lip at 69.7 deg / 28.5 mph
(air 2.60 s — a flip) or at 58 deg / 20 mph (air 2.0 s — nothing). The ramp gives a creditable
backflip; it only gives it on one line.

**las-vegas-fs-mania — the destroyed `backflipdirt` props (a 9.07 m deck and a 1.5 m mound).**
Binding constraint: **(c) the approach face is unclimbable at speed, then (f) the landing
geometry.** The deck's west face steepens 22 → 40 deg; the truck is doing 34.1 mph at x 127.5 and
**stalls at x 135.7 (9.5 mph) four metres short of the lip, then rolls back down.** Only yaw 75
reaches the deck edge, at 26.5 mph — and then it drops 8.6 m off a vertical cliff and lands on its
lid: 194 deg of rotation, never credited. All four `backflipdirt` props on this level are
level-hidden, so there is no ramp face on them at all.

**Allegiant `miniflip` (20.07, 29.32) — the only flip ramp whose own kicker is collided.**
Binding constraint: **(a) air time / (b) launch pitch.** 1.79 m lip, 1.05 m × 0.98 m steel face:
the best flight is 1.63 s at a 59.8 deg launch and 17.8 mph (model 170 deg, measured 171 — the
model is exact here). The flip needs 2.61 s. To get 2.61 s off a 1.79 m lip at 55 deg the truck
would need **31 mph at the lip**, and the fastest it has ever crossed this prop is 18 mph. This is
the real sport's mini-flip obstacle (the 8-pack), and it behaves like one: a small air.

**world-finals-25-freestyle — the two `8packnew` ramps.** Binding constraint: **(a) air time, then
(e) the nose-down back face.** 2.53 m tyre-stack top, but the truck crosses the lip at 18.8-19.4 mph
and 65 deg, i.e. **1.84-1.87 s of ballistic air against 2.31 s needed** (needs 25.1 mph). What
happens next is the second half of the story: at 1.1 s into the flight the truck is inverted at
2.5 m above the dirt and its **roof hits the ground**, which arrests the rotation at 192-198 deg.
The model would have given 262-268 deg in that air time; the measured 192-198 is the roof impact.
The judge's air segment (no wheel contact) then keeps running, which is why an 8-pack "flight"
reports 2.5-2.7 s.

**wmt-fargo-2026-freestyle — the overlapping `trenchbox` containers at (32.67, 77.52).**
Binding constraint: **nothing — this is the ramp that works.** 2.02 m mound above a 1.50 m floor
with 40-44 deg faces; yaw 0 with a 62-70 m run-up the truck leaves at **67-74.5 deg nose-up and
28-34 mph**, gets **2.69-3.14 s of ballistic air** and rotates **475-527 deg**, and the judges
credit it (*"527 deg back rotation off 8.1 m of air"*, *"414 deg back rotation off 8.4 m of air"*,
*"383 deg back rotation off 11.0 m of air"*). Note what made it work: it is the tallest face that
is still climbable (40-44 deg) *and* it hands over at 70 deg, so `w0` is +26 to +62 deg/s (nose-up).
It is also the only ramp where the run-up is long enough to arrive at 30+ mph.

### 2.5 Ranked binding constraints (worst → best)

1. **las-vegas-fs-mania (deck + mound)** — (c) the face cannot be climbed at speed; the props that
   were the ramp are hidden, and the sculpt that replaced them is a cliff. Best rotation 194 deg.
2. **allegiant `miniflip`** — (a) the obstacle is simply too small: 1.63 s of air vs 2.61 s needed.
   Best 194 deg.
3. **wf25 `8packnew` ×2** — (a) 1.84 s of air vs 2.31 s needed, and the truck is still inverted when
   it comes down (roof impact at ~160 deg). Best 198 deg.
4. **glendale A** — (c) the mound eats 55 % of the approach speed, so (a) the air is 1.97 s vs
   2.34 s needed. Best 312 deg. Nothing else is wrong with this ramp: on all ten run-ups and all 24
   headings it handed over **nose-up** (+7 to +175 deg/s), and it only misses by 42 deg.
5. **fargo container** — works. 475-527 deg, credited.
6. **glendale B** — works, on one line (80 m run-up, yaw 90). 512 deg, credited.

Across all six, the ranking of causes is **(c)/(a) — lip speed and therefore air time** first,
**(e) the hand-over direction** a close second (it is worth +120 deg on the same air time, and the
ramps that hand over nose-down — the las-vegas deck at -27 to -59 deg/s and the allegiant mini-flip
at -26 to -74 deg/s — are the two worst), **(d) the pitch lag** third (it is what makes the
required air 2.3-2.9 s in the first place, but it is a constant, not a per-ramp difference), and
**(f) landing geometry** last — the two credited lines both land at 0.57 and 0.02-0.16 `upY`
(i.e. on their side); the judges take the rotation, not the landing.

---

## PART 3 — Levers that do **not** touch the physics

All effects below are computed from the measured numbers in Part 2 with the model held exactly as
it ships (τ = 1.21 s, cap 229.2 deg/s, torque 22 kN·m).

### L1 — Give the kicker a long transition into a short steep lip (recommended #1)

**What it changes:** track/prop data only. Today the mound is a 4-6 m 50 deg face: the truck hits
it at 43 mph and leaves at 19-22 mph (measured 42.9 → 18.5 mph on glendale A). A transition that
ramps 10-20 deg over the first 8-10 m and only steepens in the last 1-1.5 m keeps the speed and
still gives the steep lip.

**Effect:** every 5 mph of lip speed at a 65-70 deg launch is worth ~0.35-0.40 s of ballistic air
(20 → 30 mph: 1.88 → 2.64 s). At 30 mph / 65 deg / 2.13 m lip the air is 2.64 s, which the shipped
model turns into 300-420 deg depending on the hand-over — a flip. On glendale A that is the
difference between 312 deg and >430 deg.

**Risk:** low. It only edits the sculpt/prop placement; no truck, no judging, no air-pitch constant
moves. It must not raise the lip above what a 2-wheel-drive-hungry 5 t truck can climb at 30 mph
(the las-vegas 40 deg face shows exactly where that fails: stall at 9.5 mph).

**How to test:** `harness.js` `profile()` for the new face's local slope, `one()` for the lip speed
and launch pitch, `settle()` on the run-up start. Acceptance: lip speed ≥ 28 mph and launch pitch
≥ 62 deg from at least one approach line, `judgeDelta.bf ≥ 1` on 3 of 3 repeats.

### L2 — Make the far side of the lip a drop, not a slope (recommended #2)

**What it changes:** the back half of the same dirt mound. The measured hand-over rate ranges from
-74 to +175 deg/s across the six ramps and the sign tracks the far-side slope: the ramps whose
surface falls away under the truck (las-vegas -27 to -59, allegiant -26 to -74 deg/s) hand over
nose-down; the ones with a clean edge (glendale B +103, fargo +26 to +62, glendale A +7 to +175)
hand over nose-up.

**Effect:** `w0` from -60 → +60 deg/s moves the required air from 2.94 s to 2.31 s and the rotation
in a 2.4 s flight from 260 to 380 deg — **+120 deg for no change to the launch itself**. Signatures
already in the data: glendale B's credited line leaves at +103 deg/s; the las-vegas deck at -27.

**Risk:** low today (nothing collides on four of the six ramps) but note `trackPolish.ts`'s
BURIED_RAMP rule and the other agent's work in `arena.ts`/`propColliders.ts` — any change here has
to keep the "no collider on the buried container ramp" property that rule exists to protect.

**How to test:** the harness already reports `rateAtLaunchDps`; the target is a positive (nose-up)
value at the lip on the intended line.

### L3 — Raise the lip 0.5-1.0 m (small but free)

**Effect:** the height only buys the drop time: at 21.7 mph / 62 deg, 2.13 → 3.1 m of lip is
1.97 → 2.13 s (+0.16 s ≈ +35 deg). It is worth a fraction of L1/L2 but costs nothing else.

**Risk:** a taller mound means a longer face to climb (see L1).

### L4 — Run-in and placement

Two measured placement problems, both track data:

* **las-vegas**: the deck's lip is at x ≈ 148.5 while the arena's soft boundary limit is
  `xMax = 146.1` (`__MJ.arena.boundary.limit`), i.e. **the lip is outside the boundary** — the
  boundary buffer starts at x 142.6, 6 m before the lip. Move the deck inboard or the boundary out.
* **glendale**: the ramp sits 30-80 m from flat ground; the creditable line needs an 80 m run-up
  (glendale B) because the entry speed is the whole ballgame. A backflip ramp with less than ~40 m
  of clean run-in cannot be credited by this model at all (measured: 45-70 m on glendale B gives
  164-306 deg, 80 m gives 512).

### L5 — The judging bar (`FLIP_TOL`, `src/judging.ts` — not physics)

**What it changes:** how many degrees the judges demand. Today 2π − 0.1 rad = **354.3 deg**.

**Effect:** glendale A's best line (312 deg) would be credited at `FLIP_TOL ≥ 0.84 rad`; the
allegiant mini-flip (194 deg) at 2.90 rad; the wf25 8-pack (198 deg) at 2.83 rad. So a small change
(0.1 → 0.85 rad) buys exactly one ramp (glendale A) and nothing else — the other ramps are not
near.

**Risk:** the judge already credits a rotation without checking the landing (the two credited
flips land on their sides), so lowering the bar further would start crediting non-flips.

**Related finding — a real judging bug, not a tolerance question:** on wf25 ramp 1, yaw 0,
run-up 65, the judges awarded **"364 deg back rotation off 0.3 m of air"**. The air segment opened
on a hop while the truck was already tipping over a nose-up wheelie, and the angle-based `dThP`
integration carried the full turn across 0.3 m of air. Worth a separate look; do not use it as a
backflip route.

### L6 — Gearing / 1st-gear top speed

Measured: the truck **does** upshift (gear 1 → 2 at ~35 mph on glendale's straight) and reaches
**42.9 mph** on the flat before glendale A. So gearing is not the limit on the two ramps that
matter; the limit is what the face does to the speed once it gets there. On las-vegas the truck
stalls on a 40 deg face in 1st — more top speed would not help a 40 deg climb. **Low value; do not
start here.**

### L7 — Physics, NOT recommended: raising `AIR_PITCH_RATE_CAP`

Listed only because it is the obvious idea, with the arithmetic that says it does not work:

| cap (torque fixed at 22 kN·m) | τ = I·cap/T | air time for a 354 deg flip from `w0` = -60 | rotation in 2.0 s from `w0` = +60 |
|---|---|---|---|
| 229 deg/s (4.0 rad/s, ships) | 1.21 s | 2.94 s | 293 deg |
| 286 deg/s (5.0) | 1.51 s | 2.77 s | 322 deg |
| 344 deg/s (6.0) | 1.81 s | 2.67 s | 344 deg |
| 458 deg/s (8.0) | 2.42 s | 2.56 s | 375 deg |

The cap and the time constant are proportional (`τ = I·cap/T`), so **raising the cap buys almost
nothing**: +50 % cap removes only 0.27 s of the required air time. The constant that actually
governs the flip is the **torque**: doubling it (44 kN·m) takes the required air time from 2.94 s
to 2.29 s and makes a 2.0 s flight from `w0` = +60 a complete 360. That is physics, the user has
ruled it out, and this report recommends against it — but it is worth knowing that the cap is not
the knob people think it is.

### Recommendation

Do **L1 + L2** on the two ramps the player actually drives: re-cut the dirt kicker so its approach
face is a long transition and its last metre is a steep lip, with the far side a drop. That is
track data only — `applyAirPitch`, `AIR_PITCH_*`, `truck.ts` and `judging.ts` stay exactly as they
are at `a15dec8`. **L4** (glendale's run-in, las-vegas's lip outside the boundary) is a cheap
follow-up. **L5** alone buys one ramp; **L7** buys almost nothing.

---

## What could not be measured

* **The pro backflip ramp's real dimensions** (face height/length, run-in, entry speed, hang time):
  not published anywhere found. Sources confirm the *shape* ("90 degree angle straight up") and
  the transports, nothing numeric.
* **`glendale-wf-racing`**: it carries 11 `backfliponesided` + 12 `atltrenchboxcolorb` props, but
  the brief named the two freestyle containers and the probe budget went to those. The racing
  layout's flip ramps are **not measured** here.
* **`las-vegas-fs-mania` was measured only at its four `backflipdirt` sites**; the level has 444
  props and there may be other kickers that were not swept.
* **The judge's own `pitchRot` vs my rate integral** disagree on the two credited flips (632 vs
  512 deg on glendale B; 414-528 vs 451-527 on fargo). `judging.ts` integrates the *angle*
  (`atan2(sin pitch, upY)` deltas, gated by a `plausible` rate check) while the harness integrates
  the body's angular velocity about X; they part company when the truck is rotating about more than
  one axis (the fargo run-up 70 line was credited as a `barrel_roll` on one attempt and a
  `backflip` on another). Both numbers are reported as measured; which one the player "earned" is
  a question about the judge, not about the ramps.
* **Repeatability.** The other agent was editing `src/` while these probes ran, and Vite's HMR
  reloaded the page mid-sweep several times. Every measurement re-asserted `__MJ.track.id` and
  re-injected the harness; the credited lines were re-run (glendale B 3×, fargo 6× at 5 run-up
  distances). The non-credited maxima (312 / 198 / 194 / 194) reproduced across separate sessions.
* **The run-up start state is the one thing this harness disagrees with the previous pass about.**
  An earlier pass (different harness, truck already rolling when the throttle went on) measured
  glendale A leaving the lip at 37.8 deg / 37.1 mph and **rotating nose-down at -55 deg/s**. This
  harness zeroes the input state and the wheel speeds before the run-up, and on glendale A it
  never reproduces that: all 10 run-ups at yaw 90 and 24 headings give a nose-up hand-over
  (+7 to +175 deg/s) and 18-22 mph at the lip. A pre-roll test (0.15-1.0 s of throttle before the
  recording) also stayed nose-up, and was chaotic (5.4-19.7 mph at the lip from the same run-up).
  The nose-down hand-over is real on las-vegas and the mini-flip; **on glendale A it is a
  start-state effect, and which of the two states a player is in is not something this report can
  settle.**

---

## Reproducing this

```
%LOCALAPPDATA%\hermes\cache\scratch\mj\bf3\
  harness.js   __bf3.rec / .profile / .settle / .topSpeed  (stepAssisted = the live applyAirPitch path)
  sweep.py     ensure_track / harden / one / settle_at / line   (track-id assertion + HMR re-inject)
  analyse.py   the model: tau, t_need(w0), theta(Tf,w0), the required vs delivered table
  *.json       every raw sweep (glendale_verify, lasvegas_*, allegiant_flips, wf25_flips, fargo)
```

`docs/BACKFLIP-RESEARCH.md` is the only file this investigation wrote in the repository.
