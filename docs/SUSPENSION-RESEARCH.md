# Monster Jam suspension: how it is really set up, and a parameter table for a 1:1 sim

**Status:** research + numbers. No source file, config or asset in this repo was touched.
**Written:** 24 Dec 2026. **Game context:** `src/truck.ts` / `src/tuning.ts` as they stand today (seeded suspension model).
**Reproduction:** every derived number below is computed in `corners.py` (scratch: `…\hermes\cache\scratch\mj\suspension-research\corners.py`).

## 0. Legend

| tag | meaning |
|---|---|
| **PUB** | published by someone with standing to know it (FELD/Monster Jam, a builder, a shock maker, a team, a magazine directly quoting one) — URL + date in §8 |
| **DER** | derived here by arithmetic from **PUB** numbers (the arithmetic is shown) |
| **EST** | my estimate — the basis is stated in the line or the paragraph above it |
| **UNV** | could not verify; treat as a rumour/forum-grade claim unless someone measures it |

Units are SI except where the trade uses imperial (psi, in, lb/in), which is given alongside because that
is how shocks are actually specced. Byte-for-byte quotes are in `"…"`.

---

## 1. The layout

### 1.1 Whole-vehicle numbers

| quantity | value | tag | source |
|---|---|---|---|
| height / width / length | 10.5 ft / 12.5 ft / 17 ft = 3.20 / 3.81 / 5.18 m | PUB | Monster Jam 101 (FELD) |
| weight | 12,000 lb = 5,443 kg | PUB | Monster Jam 101 (FELD) |
| minimum legal weight | 9,000 lb = 4,083 kg "includes driver, fuel, water & oil" | PUB | MTRA Safety Rules 26.0 (2018) r.34 |
| real measured example | 5.6 t (JCB Digatron) | PUB | Autocar 18 Dec 2024 |
| tyres | 66 in × 43 in × 25 in BKT, 23 psi, 645 lb with wheel | PUB | Monster Jam 101; Monster Jam Facts PDF |
| tyre pressure, older truck | "inflated to between five and 11 pounds per square inch … compress right to the rims on jumps" | PUB | Popular Mechanics (1992/2018) |
| wheelbase | 10 ft = 3.048 m | DER | 17 ft overall − 66 in tyre → ~18 in total overhang; matches the game's 3.048 m |
| track (centre to centre) | 12.5 ft − 43 in = 107 in = 2.718 m | DER | from the two **PUB** widths; matches the game's 2.7178 m |
| ride height (suspension attach plane) | 1.39–1.40 m in the game's own measurement | game | `TRUCK.originHeight`, `SUSP_DESIGN_LENGTH` comments |
| "more than six feet off the ground" at the cab step | 1.8 m+ | PUB | Autocar 18 Dec 2024 |
| engine / driveline | 540 in³ blown methanol big block, ~1,500 hp, 2-speed Powerglide, permanent 4WD | PUB | Motor Trend 2023; Monster Jam 101 |

### 1.2 Solid axles, planetaries, driveshafts

- **Solid front and rear live axles; both ends steer.** "Clark planetary axles at each end feature dropout Ford 9-inch-style third members with locked differentials and offer a gear reduction of 24:1. Both front and rear are steering axles." **PUB**, Motor Trend ("Why Monster Jam Is America's Most Underrated Motorsports Series", 2023).
- **Planetary hub reduction ~3.56:1** on the classic axle, with the housing from a school bus: "The new trucks run Rockwell F106 axle housings (normally used in school buses) … The axle itself comes with a planetary gear reduction on the end of the shaft. This setup allows additional **3.56:1** gear reduction to ease the torque load on the axle." **PUB**, Popular Mechanics (orig. Jan 1992, repr. 2018). This is the "~3.5:1" figure — it is real and it is the **hub** stage only.
- **A truck built from current components is not 3.56:1.** Bigfoot 18: "ZF model APL-B765, ZF 2-inch-diameter double-cardan axleshafts, ZF limited-slip differential, **2.37:1 center differential ratio, 6.4:1 planetary ratio, 16.192:1 final ratio**" **PUB**, Motor Trend "Anatomy of a Monster Truck", 1 Feb 2013. (Note the arithmetic does not close: 2.37 × 6.4 = 15.17, not 16.192; 16.192 / 6.4 = 2.53. Quote as printed, treat the exact ratios as **UNV**.)
- Driveshafts: 3.5 in × 0.093 in wall DOM, 1480-series U-joints, with a restraint loop ("a safety loop … encompasses the driveshaft") **PUB**, Motor Trend 2013 / FELD "Bumper To Bumper" 2007.
- Brakes: "a pair of driveline-mounted discs and calipers" (inboard, one ahead of each diff) **PUB**, Motor Trend 2023.

### 1.3 The 4-link and the "track bar"

- **Four bars, no coil spring on them.** "The truck utilizes a **four-link racing suspension with four main bars** that link the front and rear axles to the frame." **PUB**, Monster Jam 101 (FELD).
- **Materials are mandated in the sanctioning rules.** MTRA r.37: "Links must be constructed of minimum **2.5" (lower links) and 2.25" (upper links) diameter .250" wall DOM tubing**; minimum 1" spherical rod ends with 76,200 lbs. load rating (Aurora AM-16, FK KMX-16, or equivalent); 1" Grade 8 shouldered bolts mounted in double sheer." **PUB**, MTRA Safety Rules 26.0.
  Bigfoot 18 matches: "link bars made from 2.5-inch-diameter, 0.250-inch-wall material with Aurora spherical rod-ends" **PUB**, Motor Trend 2013.
- **Lateral location is by angled upper links, not a Panhard bar.** From the best history of the breed (Marty Garza, Overkill Racing, writing as an active builder): early 4-links used a **Panhard bar**, which "worked well but due to space limitations required rather short links … led to excessive lateral deflection as suspension travel increased. The solution came by angling the upper 4-link bars towards the center of the axle thereby placing one bar in compression and the other under tension while experiencing lateral loads." **PUB**, The Ranger Station, 1 Jan 2001. So a modern truck is a **triangulated 4-link**: the "track bar" is the *pair of angled uppers*; the two lowers are parallel. A Panhard/track bar appears only on parallel-link retrofits and on the panhard-era trucks.
- **Link length and angle: equal-length, parallel, in side view.** "Most early 4-link designs utilized unequal (shorter upper) link bars … This often made for undesirable pinion angle changes as well as 'Caster' changes … Eventually wider chassis designs incorporated **equal length links** which eliminated these problems. Equal length upper and lower links deflect equally and do not effect caster or pinion angle as long as they are **vertically parallel** to each other." **PUB**, Garza 2001. (Crawler-community numbers — uppers 70–85 % of lowers — are the *old* unequal arrangement and should not be copied to a Monster Jam truck.)
  No public link *length* for a Monster Jam truck was found — **UNV**. Reasonable bracket: long enough that the axle's arc is small over 25–30 in of travel; at 48 in links, 30 in of travel gives ±~9° of link angle, which is the order the crawler builders quote. Treat 36–48 in (0.9–1.2 m) as **EST**.
- **Teams tune traction with the link angles, from the truck itself.** "You've got little bolts right here that you can change the top and bottom four link where you can raise and lower the pinion on the rear end to give a better traction / less traction." **PUB**, FELD "Monster Jam — Bumper To Bumper" (Grave Digger walk-round), 8 Dec 2007. Mechanically that is the instant-centre / anti-squat change described in §6.5.
- The links hang off a central "cradle": "this is what we call the center of the truck … the cradle … right here is the nucleus of the truck, the four link system, which is where all the mechanical things that come out of the truck, the suspension, is all attached" **PUB**, FELD 2007.

### 1.4 Steering, front and rear

- **Full-hydro double-ended ram, one per axle, orbital valve in the cab.** MTRA r.32 mandates "an external crossover relief valve … on all vehicles equipped with orbital steering" **PUB**. Bigfoot 18: "Electric-over-hydraulic steering with a modified ZF third-member-mounted **double-ended ram** (ram and tie rods located behind axlehousing, high on the axle above driveshaft), tie rods made from 2.5-inch-diameter, 0.250-inch-wall DOM tubing, fitted with Aurora spherical rod-ends" **PUB**, Motor Trend 2013.
- **The ram is protected from spikes.** "Steering is hydraulically actuated and incorporates a **shock-bypass system** so that big hits aren't fed back to the steering wheel" **PUB**, Autocar 18 Dec 2024; the same feature in 1992 language: "The front-steering hydraulic system uses a **relief valve** to blow off excess pressure. Without the valve, a one-point front-wheel landing could generate enough back-force in the hydraulics to whip the steering wheel with such violence that it could break a driver's fingers and wrists." **PUB**, Popular Mechanics 1992/2018.
- **Rear steer is independent, driven from a thumb switch, same max angle as the front.** "There's also active rear steer … With the **same maximum steer angle as the front wheels**, they're turned independently via a switch beneath the driver's right thumb," with two modes: self-centre on release, or hold the angle (the donut mode). **PUB**, Autocar 18 Dec 2024. Also "a **tie rod**, front and rear, connects the steering knuckles to keep the wheels parallel" **PUB**, PM 1992.
- Ram bore/stroke for a monster truck: no published figure. Common full-hydro cylinders in this service are 2.0–3.0 in bore × 8–11 in stroke **EST** (catalogue examples: Mega Mud Truck Parts 2×8 / 2×10; PSC 2.75×8 and 3×11).

---

## 2. The springs — what actually holds the truck up

### 2.1 Eight shocks, two per corner, and no coil springs

| claim | quote | source |
|---|---|---|
| 8 shocks, 2 per corner | "There are **eight total shocks per truck** with as much as 30 inches of travel" | **PUB** FELD "Monster Shocks" PDF (© 2020) |
| 2 per corner, on the truck | "this truck particularly has **two shocks per corner**, that is **8 shocks total** … they have an **accumulator** here which is where you put the **nitrogen gas charge** in it and it's **filled with oil with a valving system** in here" | **PUB** FELD "Bumper To Bumper", 8 Dec 2007 |
| they are the *springs* | "There are **eight nitrogen-filled spring/damper units, two on each corner**, offering **76 cm of travel**" | **PUB** Autocar, 18 Dec 2024 |
| charge | "Each shock is filled with **250-450 pounds of nitrogen pressure over hydraulic fluid** and weighs approximately **50 pounds**" | **PUB** FELD "Monster Shocks" PDF (© 2020) |
| no coils in the spec sheet | Bigfoot 18 suspension list = 4-link + bypass shocks + bump stops + antisway bars + limiting straps. **No springs.** | **PUB** Motor Trend 2013 |
| no coils in the team's spec | Toxic: "Suspension: 26" (front)/30" (rear) **PEI nitrogen-charged shocks**". Illuminator: same. Bigfoot 23/24/25: "**8 Custom Nitrogen Charged**" | **PUB** Warped Motor Sports; Bigfoot 4x4 |

So: on a current Monster Jam truck **the nitrogen charge is the spring and the valving is the damper** — there is no separate coil. The game's model is aimed at the right thing. What it currently gets wrong is *which area the gas pushes on* (§2.2) and the resulting charge pressure.

King's monster-truck catalogue page still lists **air springs, coil-overs and bypass shocks** for the class, so a coil-over-plus-bypass truck is not illegal — it is just not what the FELD fleet runs (**PUB**, King Shocks product catalogue, "Monster Truck Shocks" section).

### 2.2 How the nitrogen holds 5.4 t up: the shaft area is the spring

This is the single most important fact in the whole subject, and three independent sources say it in the same words:

- "…the trucks weight is actually **supported by the diameter of the shock shafts**. How much oil they displace directly relates to the spring rate. Likewise, the **volume of the reservoir dictates the Spring Curve** … as a gas is compressed its pressure rises exponentially. So with a given displacement, the **greater the volume of the air chamber, the more linear** the spring rate. Conversely, the smaller the volume of the air chamber, the steeper the spring rate. This rise in pressure (spring rate) is often referred to as **Ramping Up**." — **PUB**, Garza, The Ranger Station, 1 Jan 2001.
- "As you step in you displace water just as the shaft displaces oil … Inside that reservoir is a piston with nitrogen gas on the opposite side of the oil … **the oil acts as a lever** transferring the movement of the shaft to the piston." — **PUB**, same source. (This is the bath-tub analogy; it is exactly `F = P × A_shaft`.)
- "Multiplying the pressure (PSI) by the area of the piston (SI) yields a result in pounds, which is the weight of the vehicle that can be supported at that pressure." — **PUB**, BillaVista "Fox Airshox Tech" (quoting the Fox Airshox principle of operation).
- "The force is the pressure times the area of the shaft. **rod force = gas pressure × shaft area**" — **PUB**, Closed Loop Racing "Shock Math".

Formally, per shock: `F(x) = P0 · (V0 / (V0 − A_s·x))^n · A_s`, x = shaft travel in from full extension, `A_s` = shaft cross-section, `V0` = gas volume at full extension, `n` ≈ 1.3–1.4 for nitrogen. Fox prints an owner's-manual shorthand for it: "air shocks can be filled with Nitrogen from a range of 10 to 500 psi. **To calculate the spring rate, multiply the psi by 1.105** (example 200 psi × 1.105 = 221 lbs/in) … 3:1 is the standard compression ratio for our shocks — you can modify this by adding or subtracting oil" (**PUB**, Fox 2.0 Airshox owner's manual, via BillaVista; the 1.105 in² is that shock's effective gas area, i.e. a ~1.19 in shaft).

**The game currently pushes on the wrong area.** `GAS_BORE_AREA = 1.03e-2 m²` is a 4.5 in **bore**; a real shock's gas acts on the **shaft**, which on the biggest commercial nitrogen shocks is 1.5–1.625 in:
- Fox 2.5 Airshox: **1-5/8 in shaft** (**PUB**, Kartek/Mont Motorsports listings)
- Big Shocks 3.0" PRO NITRO: "**1.50"** hard chrome steel shafts … 3000 p.s.i. stainless high flow schrader valves", recommended charge "150-200 psi … at full extension" (**PUB**, bigshocks.com product page + FAQ)
- King air shock: "large diameter **1-1/4" or 1-5/8"** shafts" (**PUB**, kingshocks.com)

With the game's bore-area gas spring and a 13,350 N corner load, the implied charge is `13350 / 1.03e-2` = 1.30 MPa = **188 psi** — outside the published 250–450 psi band. With two shafts and the published band, the requirement is:

**DER — charge pressure at full extension needed to hold 3,000 lbf (13,344 N) per corner, gas volume 1.5× the swept volume:**

| shaft Ø | A per shock | 2 × A | charge at r=0.40 | r=0.45 | r=0.50 | r=0.55 |
|---|---|---|---|---|---|---|
| 1.50 in | 1.767 in² | 3.53 in² | 558 psi | 524 | 491 | 458 |
| 1.625 in | 2.074 in² | 4.15 in² | 476 | **447** | 418 | 390 |
| 1.75 in | 2.405 in² | 4.81 in² | 410 | 385 | 361 | 337 |
| **1.875 in** | **2.761 in²** | **5.52 in²** | 357 | **336** | 314 | 293 |
| 2.00 in | 3.142 in² | 6.28 in² | 314 | 295 | 276 | 258 |
| 2.25 in | 3.976 in² | 7.95 in² | 248 | 233 | 218 | 204 |

(r = how far into the stroke the truck sits, measured from full extension.)

**Reading:** to sit inside FELD's published **250–450 psi** the gas area per corner must be **≈ 3.6–5.5 in²**, i.e. **two shafts of 1.6–2.0 in** — slightly bigger than the largest catalogue shafts, which is consistent with these being **custom** shocks ("Each shock is made up of over 20 custom parts and takes 45 minutes to completely rebuild", FELD; Bigfoot 18's shocks are "Bigfoot 4x4 designed-and-built"). **No shock maker publishes a monster-truck shaft diameter — UNV.**

### 2.3 Travel, ride height, sag

| truck | travel | tag | source |
|---|---|---|---|
| Monster Jam fleet | "as much as **30 inches** of travel"; "five times the amount of travel of a passenger car" | PUB | FELD "Monster Shocks" © 2020 |
| Monster Jam fleet | "**30 inches** of travel in the suspension" | PUB | Monster Jam 101 |
| Monster Jam fleet | "shocks that travel up to **30 to 36 inches**" | PUB | FELD video 2007 |
| JCB Digatron (current) | "**76 cm** of travel" = 29.9 in | PUB | Autocar 18 Dec 2024 |
| Bigfoot 18 | "Wheeltravel is **25 inches front and 30 inches rear**"; limiting straps "31-inch-long front, 36-inch-long rear" | PUB | Motor Trend 1 Feb 2013 |
| PEI trucks (Toxic, Illuminator) | "**26" (front)/30" (rear)**" | PUB | Warped Motor Sports |
| Bounty Hunter (2008, race-biased) | "we run **twenty inch shocks on the front** of Bounty and **twenty-six** shocks on the rear … it races better" | PUB | AllMonster interview with Jimmy Creten, Jul 2008 |

So the fleet is **~30 in**, and the **front is shorter than the rear** (25–26 vs 30) on the trucks that publish a split. `TRUCK.suspMax/suspMin` today give 32.3 in all round, which is 8 % more than the class maximum, and symmetric.

**Where in the travel it sits.** Two published rules of thumb, both for bypass-shock trucks:
- "most off-the-shelf bypass shocks are designed to run with about **50 % of the shaft exposed at ride height**" — **PUB**, AccuTune Off-Road, 9 May 2021.
- Fox's set-up instruction for a nitrogen-sprung shock: "With suspension extended, charge shocks to 200 psi. Set vehicle on flat ground and check ride height. Add or subtract pressure to get the correct ride height. (**Usually 35-50 % shock compression**)" — **PUB**, Fox 2.0 Airshox owner's manual, via BillaVista.
- "the suspension compression travel from static ride height to full bump wheel travel should be around **two-thirds** of your total wheel travel" — **PUB**, Motor Trend / Dirt Sports University "Shock and Suspension 114", 15 Jan 2013.
- And the reason a *small-volume nitrogen* truck sits deep: "…trucks which in order to achieve full suspension travel must be **set very deep into the travel**, which does not make for much initial bump absorption." — **PUB**, Garza 2001.

**Recommendation for the sim: ride at 0.45 of the stroke measured from full extension** (i.e. 55 % of the travel left as bump travel, 45 % as droop). That satisfies both published rules of thumb and it is the number I use throughout. **EST**, with the two **PUB** rules as the bracket (0.33–0.50 from full extension).

**Static sag.** At ride, the corner is carrying 3,000 lbf (13,344 N). With the reference shock in §2.4 that puts the gas at 544 psi and the shock 11.25 in (0.286 m) in from full extension — so the "sag" from full droop is 11.25 in front / 13.5 in rear, and the remaining travel is 13.75 in (front) / 16.5 in (rear).

**Gas spring rate at ride — and the nice surprise.** With `F(x) = P(x)·A_c`, the local rate at the ride point works out to

```
k_ride = n · P_ride · A_c² / V_ride = n · W_corner / ( S · (k_vol − r) )
```

i.e. *independent of the shaft diameter and the pressure*. It depends only on corner load, stroke, the gas volume ratio `k_vol = V0/(A_c·S)` and the ride fraction `r`.

**DER, k_vol = 1.5:**

| stroke | r | k_ride | ride frequency (m_s 943 kg) | full-bump / ride force |
|---|---|---|---|---|
| 25 in (front) | 0.45 | **27.0 kN/m** | **0.85 Hz** | 2.72× |
| 26 in | 0.45 | 26.0 kN/m | 0.84 Hz | 2.72× |
| 30 in (rear) | 0.45 | **22.5 kN/m** | **0.78 Hz** | 2.72× |
| 30 in | 0.50 | 23.6 kN/m | 0.80 Hz | 2.55× |

**27.0 kN/m at 25 in of stroke, from published corner load and stroke alone, is byte-for-byte the rate the game already runs at ride height** (`gasRideRate(1.09) = 27.0 kN/m`). Two independent routes have converged on the same number, which is the strongest confirmation available that the *stiffness* is already right.

**What the volume ratio buys (DER, 25 in stroke, r = 0.45):**

| k_vol | full-bump/ride force | full-bump corner rate |
|---|---|---|
| 1.3 | 4.08× | 232 kN/m |
| **1.5** | **2.72×** | **155 kN/m** |
| 1.8 | 2.03× | 86 kN/m |
| 2.0 | 1.81× | 64 kN/m |

A monster truck needs enough volume not to hit the "blow through the travel then ramp up like a wall" problem Garza describes; the class-standard 30 in of stroke with a 2.5–3× force rise wants **k_vol ≈ 1.5**. Use 1.3–1.7. **EST** (the ratio is not published; the force-rise range is bracketed by the game's own validated 2.76× and by Garza's qualitative warning).

### 2.4 The reference spring (all four corners)

| | front | rear | tag |
|---|---|---|---|
| stroke | 0.635 m (25 in) | 0.762 m (30 in) | PUB (Bigfoot 18 split) |
| ride position (from full extension) | 0.45 → 0.286 m | 0.45 → 0.343 m | EST (bracketed by 2 PUB rules) |
| bump travel | 0.349 m (13.75 in) | 0.419 m (16.5 in) | DER |
| droop | 0.286 m (11.25 in) | 0.343 m (13.5 in) | DER |
| shaft Ø, ×2 shocks | 1.875 in | 1.875 in | EST, fits the PUB pressure band (§2.2) |
| gas area per corner `A_c` | 3.56e-3 m² | 3.56e-3 m² | DER |
| gas volume at full extension `V0` | 3.39 L/corner (1.70 L/shock) | 4.07 L/corner (2.04 L/shock) | DER (`k_vol` 1.5) |
| charge pressure at full extension | 336 psi (2.32 MPa) | 336 psi | DER — inside the PUB 250–450 band |
| pressure at ride | 544 psi | 544 psi | DER |
| pressure at full bump | 1,481 psi | 1,481 psi | DER |
| corner force: full extension / ride / full bump | 8.25 / 13.36 / 36.37 kN | 8.25 / 13.36 / 36.37 kN | DER |
| corner rate: full extension / ride / full bump | 11.7 / **27.0** / 154.7 kN/m | 9.7 / **22.5** / 128.9 kN/m | DER |
| ride frequency | 0.852 Hz | 0.778 Hz | DER |

**Force-vs-travel curve, front (DER; 0 % = full droop, 100 % = full bump):**

| travel | shaft in | corner force | corner rate | gas pressure |
|---|---|---|---|---|
| 0 % | 0.00 in | 8.25 kN | 11.7 kN/m | 336 psi |
| 10 % | 2.50 in | 9.06 | 13.8 | 369 |
| 20 % | 5.00 in | 10.01 | 16.4 | 408 |
| 30 % | 7.50 in | 11.16 | 19.8 | 454 |
| 40 % | 10.00 in | 12.55 | 24.2 | 511 |
| **45 % (ride)** | **11.25 in** | **13.36** | **27.0** | **544** |
| 50 % | 12.50 in | 14.27 | 30.3 | 581 |
| 60 % | 15.00 in | 16.45 | 38.9 | 670 |
| 70 % | 17.50 in | 19.28 | 51.2 | 785 |
| 80 % | 20.00 in | 23.09 | 70.1 | 940 |
| 85 % | 21.25 in | 25.52 | 83.5 | 1,039 |
| 90 % | 22.50 in | 28.44 | 100.8 | 1,158 |
| 95 % | 23.75 in | 31.98 | 123.6 | 1,302 |
| 100 % | 25.00 in | 36.37 | 154.7 | 1,481 |

---

## 3. The dampers — the multi-tube bypass shocks

### 3.1 How many, and of what

- **Two per corner, and they are bypass shocks.** Bigfoot 18: "Bigfoot 4x4 designed-and-built **four-tube hydraulic-over-nitrogen bypass shocks (two per wheel, one compression, one rebound)**" — **PUB**, Motor Trend 1 Feb 2013.
  Two readings of that parenthesis both matter to an implementer:
  (a) the pair is **split-valved** — one unit biased to compression, one to rebound; or
  (b) each of the two units is a **four-tube** bypass with **two tubes of each direction**.
  (b) is the mechanically conventional reading (a 4-tube shock = 2 comp + 2 reb is the standard "four-tube bypass"), and it is what the era's shocks actually were: "Also designed by King, these shocks have **multiple tubes with one-way valves welded to the outside of their shock can**. These tubes can be **staged** and the valves can be adjusted externally to provide **position sensitivity for the shock in both compression and rebound**." **PUB**, Garza 2001. Treat the exact comp/reb tube split on a given truck as **UNV**; **2 comp + 2 reb tubes per shock** is the reference configuration.
- **Tube counts in the trade.** "For illustration purposes, images in this manual depict a 2.5" bypass shock with **one rebound and one compression tube**." (**PUB**, Fox Bypass Shock Technical Manual). King's catalogue sells monster-truck bypasses in 2-, 3- and 4-tube versions, and King's engineer on the limit: "Normally **seven is the limit** on the amount of tubes you can run effectively. We do have guys running eight and nine tube bypass shocks, but you don't really feel the difference after seven." (**PUB**, Trevor Stark, King Shocks, via DrivingLine 14 Oct 2016).
- Hydraulic bump stops are a **separate** device on the corners (§3.6), not part of the shock.

### 3.2 What a bypass tube does — the mechanism, in the makers' words

- "Bypass tubes are welded to the outside of the shock body that allow the shock fluid to **flow around the piston**. Each tube has a bypass valve that controls how much fluid can pass… They are **position sensitive**, which means they are able to individually control the amount of damping in several stages as the piston cycles up and down." **PUB**, King Shocks "Additional Info".
- "The check valve ensures that the particular bypass circuit is **only active in one direction: compression for blue units and rebound for red units**… A particular bypass circuit is **only active when the damping piston is between the inlet and outlet of the bypass unit** and travelling in the prescribed direction, and has no effect otherwise. **Typically more bypass units are active close to ride height**, reducing damping for that area. As the shock is compressed or extended from ride height, **less units are active until you reach the end zones where none are active**. The end zone regions are known as the **top-out and bottom-out zones**, and only the piston valving is active in these sections of the travel." **PUB**, Fox Bypass Shock Technical Manual.
- "You can modify the dampening coefficient within the range of each tube… you can also change it by adjusting the valve adjuster on each tube. So you can change the adjustment, and it will **only affect the dampening in the zone of the tube**… We have a **long tube, medium tube and short tube**, in which you will adjust each zone to how you like it one by one." **PUB**, King Shocks via DrivingLine 2016.
- Big landings: "the bypass shock also functions as a **bump shock in the last few inches of travel** when you are past the last bypass tube and are in the full-compression non-bypass zone. The larger the shock piston diameter, the higher the dampening force that can be generated to absorb the impact." **PUB**, Motor Trend/Dirt Sports 114, 15 Jan 2013.

**The single clearest published statement of zone extents** (a production 3-tube bypass, 2 compression + 1 rebound), from ICON's own installation guide for the 95005 3.0 Zeta Raptor secondary bypass (rev B, 5 Jan 2015):

| tube | function (quoted) | extent (quoted) |
|---|---|---|
| compression tube 1 (short) | "designed to tune the 'ride zone' specifically… **effective to 65 % of travel**" | 0 → **65 %** |
| compression tube 2 (long) | "slows down the wheel as it gets closer to the bump zone… **effective to 85 % of travel**" | 0 → **85 %** |
| rebound tube | "contributes most to the overall feeling of stability" | rebound side only |

Reading that as a fraction of **shaft travel measured from full extension**:

| zone | travel range | what is open | damping relative to ride zone |
|---|---|---|---|
| ride zone | 0 → **65 %** | both compression tubes | **1.00×** |
| transition | 65 % → **85 %** | long compression tube only | **1.78×** (EST, see below) |
| bottom-out / bump | 85 % → 100 % | **no bypass** — piston valving only | **4.00×** (EST) |
| top-out (rebound) | last ~15 % into droop | none | piston valving only |

The two multipliers are **EST**, derived from orifice scaling `F ∝ 1/A²` with the piston's effective flow area `A_p` and each bypass tube `A_t ≈ 0.5·A_p` (a 0.5–0.625 in ID tube against a 2.5–3 in piston's flow area): `(1+2×0.5)² : (1+0.5)² : 1 = 4.0 : 2.25 : 1`, normalised to the ride zone → **1.00 / 1.78 / 4.00**. This is the right *shape* (the last bypass closing is worth more than the first) and the right order of magnitude; it is not a dyno measurement. A adjuster can move each zone by the ratio quoted in §3.3.

### 3.3 Adjusters — how they are adjusted and how much they are worth

| adjuster | range | tag / source |
|---|---|---|
| Fox bypass, per tube | "Close the valve completely … counting rotations … Open the adjuster to the new setting by counting turns." Fox's own starting point: "**short tubes are set 6 turns from fully closed and long tubes are set 3 turns from fully closed**. This applies to both rebound and compression tubes. Increasing the number of turns will decrease the amount of damping… Adjustments are generally made in **increments of one turn** at a time." | **PUB** Fox Bypass Shock Technical Manual |
| Fox bypass (ICON's own spec for the same style) | "**4 clicks per turn** … BYPASS VALVE WILL STOP CLICKING AT **6 FULL TURNS OUT**, but will continue to turn one more revolution to fully open position" | **PUB** ICON 95005 guide, 5 Jan 2015 |
| King bypass, per tube | "The bypass tube valve is adjustable by the allen screw after loosening the lock nut… When you turn the allen in, you compress the spring that seats the valve, requiring more force to open it. Turning it out will produce the opposite effect… King offers **springs of different rates** for the bypass valves" | **PUB** DrivingLine/King 2016 |
| King rebound clicker (the classic monster-truck shock) | "external rebound adjustability via a clicker at the bottom of the shaft which could **effect the dampening factor by as much as 25 %**" | **PUB** Garza 2001 |
| King compression adjuster (piggyback/remote 2.0 & 2.5) | "**20 positions** of adjustability" | **PUB** King catalogue, "King Options" |
| What a adjuster is NOT for | "When the adjusters are set closed or almost closed, this is an indication that the **main valving is too soft**. Conversely if the adjusters are set nearly fully open, the main valving is too stiff. When this conclusion is reached, it is time to **re-valve**." | **PUB** Fox Bypass manual |

**For the sim:** model the adjuster as a **multiplier on that zone's force only**, spanning roughly **0.6×–1.6×** of the nominal zone force, in ~12–24 discrete steps (4 clicks × 6 turns = 24 positions per tube on a Fox/ICON-style adjuster). **EST** for the 0.6–1.6 span; the discrete count is **PUB**.

### 3.4 Valving: digressive, split, and what the numbers look like

- **Shape.** "Bypass tubes… allow less damping closer to ride height… Generally the shocks are tuned to **ramp up damping force as the shock travel increases**" (**PUB**, Fox manual — that is the position ramp). The **velocity** curve on top of that is **digressive** — from the shock-tuning literature: "digressive shock valving is a valving style where damping force climbs steeply at low shaft speeds, then flattens out once the shock passes a point called the knee" (**PUB**, Penske Shocks tech blog). King's definition of the boundary: "These holes are mainly effective at **low speeds, which we define as 0 to 10 inches/second** of shaft velocity … your UTV or tube-chassis race truck may have a shaft velocity of **50 to 65 in/s**. A Trophy Truck going through the whoops at 100 mph can be as high as **300 in/s**." (**PUB**, King via DrivingLine 2016). 10 in/s = **0.254 m/s** — that is where a real shock's "low speed" ends, and therefore where the knee belongs.
- **Compression vs rebound.** Rebound is the bigger job on a truck with no coil: "Control of rebound is especially important as it truly controls the **attitude of the truck while airborne**. The rate at which the shocks rebound (front shocks vs rear shocks) in large part dictates whether the truck will carry a **nose-high or nose-dive attitude**." (**PUB**, Garza 2001). "Bypass shocks are going to have **compression valving that is way more aggressive** than the coilover shocks use… you are going to be asking the bypass shock to do the major part of the total dampening control that will keep your vehicle from slamming into the ground" (**PUB**, Motor Trend 114). "The most common mistake is to close the rebound too much which causes the wheel to **'pack up'**" (**PUB**, ICON 2015).
- **Published shim stacks.** Fox prints its whole valving code table (**PUB**, Fox Bypass Shock Technical Manual p.10). Valve ODs are 1.35–2.00 in for 2.5"/3.0" bypasses, codes #30 → #90 (single shim, thickness 0.008 → 0.015 in) plus multi-shim stacks. Worked example from the 3.0" compression table, Ø 2.000" valve: #30 → 0.008 in, #50 → 0.010 in, #70 → 0.012 in, #90 → 0.015 in, `2,1` → 2 × .015, `3,2,1` → 3 × .015, `4,3,2,1` → 4 × .015. So a "4-3-2-1 stack" is four 0.015 in shims.
- **Dyno numbers in lbf at in/s for a monster-truck-class shock are not published anywhere I could find — UNV.** What exists publicly is the *shim* spec, not the force at speed. The damper table in §7.5 is therefore an **EST** anchored on two things: (i) the published knee (0.254 m/s, §3.4), and (ii) standard damping-ratio practice for a racing damper — "0.3–0.4 ideal for filtering out bumps, 0.5–1.0 for body control" (**PUB**, ChassisSim "The Damper Workbook"), and "most textbooks state the proper damping ratios are 0.2–0.3" for road cars (**PUB**, Kasprzak, FSAE damper chapter). Off-road race trucks sit at the upper end of that: **EST ζ = 0.35 compression, 0.55 rebound**.
- **High-speed slope.** The digressive law `F = c·v` below the knee, `F = c(v_k + h(v−v_k))` above it. From archetypal race-shock dyno shapes (350 lbf at 10 in/s → 1,300 lbf at 100 in/s, i.e. 20× the speed for 3.7× the force), **h ≈ 0.30** (**EST**). The game today uses **h = 0.50**, i.e. it is *less* digressive than a real bypass shock.

### 3.5 Bump stops

- **They are hydraulic/pneumatic, not rubber**, on a truck of this class. Bigfoot 18: "**Sway-A-Way bumpstops (four-inch-travel front, six-inch-travel rear)**" **PUB**, Motor Trend 1 Feb 2013.
- "**Air Bump Stops**. These are small pneumatic cylinders mounted to the chassis which are pressurized and **dampen the final 6" of wheel travel** as they come into contact with the axle and are compressed… charged with nitrogen and provide additional dampening to the final 6" of wheel travel before bottoming." **PUB**, Garza 2001.
- Sway-A-Way's product line is 2.0"/2.5" bore, 2" or 4" travel, hydraulic, rebuildable, with adjustable oil volume **PUB** (aFe/Sway-A-Way bump stop listings). The 6" rear stop on Bigfoot 18 is a longer custom unit.
- **Engage point.** With 25 in front / 30 in rear of stroke, ride at 45 %, and a 4 in / 6 in stop, the stop engages at **84 % (front) and 80 % (rear) of the stroke** — i.e. **the last 4 in front, last 6 in rear**, and *right where the last bypass compression tube ends* (85 %, §3.2). That is not a coincidence: the bypass shock and the bump stop are set to hand over to each other. **DER**
- **Rate.** No published force curve — **UNV**. **EST:** progressive, zero force at engage, roughly `F = F_max · (s/s_max)^2`, saturating near **F_max ≈ 30 kN per corner** (6,700 lbf) on the 4–6 in stops; that is ~2.2× the static corner load on top of the gas spring's own 2.7×.

### 3.6 Anti-roll bars

- "Sway-A-Way **2-inch-diameter antisway bars**, Bigfoot 4x4-designed link arms" **PUB**, Motor Trend 2013.
- "their sway bars are typically **1 1/4" to 1 3/4" in diameter**… Nearly all modern day Monster Trucks utilize Sway Bars to control body roll. The **long lever arms** of the sway bar are attached to the axle via **adjustable links**." **PUB**, Garza 2001. Why they are mandatory: "One drawback inherent in all nitrogen sprung suspension systems is their **lack of Body Roll control**." **PUB**, same.
- **DER roll stiffness** (torsion bar `K = G·J·t² / (L·a²)`, G = 79.3 GPa, bar length L = 1.0 m, track t = 2.718 m):

| bar Ø | 0.4 m arms | 0.6 m arms | 1.0 m arms |
|---|---|---|---|
| 1.25 in | 365 | 162 | 58 kN·m/rad |
| 1.50 in | 757 | 337 | 121 |
| 1.75 in | 1,403 | 624 | 224 |
| 2.00 in | 2,394 | 1,064 | 383 |

  For comparison, the game's `antiRollFront 12000 N/m` (force per metre of left-right length difference) equals **88.6 kN·m/rad**, and `antiRollRear 9600` = **70.9 kN·m/rad**. That is the same order as a **1.25–1.5 in bar on long (0.8–1.0 m) arms** — the game's bars are already in the real range (the arm length dominates, not the bar diameter). **DER**

---

## 4. Numbers from teams, drivers, builders

| who | what they said | tag |
|---|---|---|
| FELD (Monster Jam) | 8 shocks, 2/corner, 30 in travel, **250–450 psi** nitrogen over oil, ~50 lb/shock, "over 20 custom parts", 45 min rebuild | **PUB** "Monster Shocks" pdf, © 2020 |
| FELD (Grave Digger walk-round) | 2 shocks/corner = 8; accumulator = nitrogen charge; oil + valving; "shocks that travel up to 30 to 36 inches"; link bolts change the pinion angle for "better traction / less traction" | **PUB** video, 8 Dec 2007 |
| Bigfoot 18 (Bigfoot 4x4) | 4-link bars 2.5"×0.250"; **4-tube hydraulic-over-nitrogen bypass, 2 per wheel**; Sway-A-Way bump stops **4" front / 6" rear**; Sway-A-Way **2"** antisway bars; limiting straps **31" front / 36" rear**; **wheel travel 25" front / 30" rear**; ZF planetary axles, 6.4:1 planetary, 16.192:1 final; tyre/wheel 700 lb front, 800 lb rear | **PUB** Motor Trend, 1 Feb 2013 |
| Jimmy Creten (Bounty Hunter, 2Xtreme Racing) | "We run **twenty inch shocks on the front** of Bounty and **twenty-six** shocks on the rear. It works great in racing with that shock setup; **it works OK in freestyle**… The obstacles for freestyle are getting bigger. We can't seem to do the work we need to do with the shorter shocks. That's why we went with **longer shocks on Outlaw and Bandit**. I like the way Bounty rides; **it rides real low, it races better**." Also: "we run a lot of Patrick parts, a lot of Racesource parts, **Steve Combs parts**" | **PUB** AllMonster interview, Jul 2008 |
| Warped Motor Sports (Toxic, Illuminator) | "Suspension: **26" (front)/30" (rear) PEI nitrogen-charged shocks**"; 10,500 lb and 12,000 lb trucks | **PUB** team site |
| Bigfoot 23/24/25 | "Shocks: **8 Custom Nitrogen Charged**"; chassis & axles: Patrick Enterprises | **PUB** bigfoot-4x4 shop pages |
| Bigfoot (1992) | "Two huge nitrogen-charged shocks at each corner help maintain ride height and jounce and rebound characteristics. **Initially, the shocks move two inches for every inch of wheel movement. But as the shocks compress into their last stage, the damping ratio stiffens to 1:1.**" | **PUB** PM 1992/2018 — see the caveat below |
| Marty Garza (Overkill Racing, builder) | F = P × shaft area; volume sets the ramp; KS Nitro Shock (Steve Combs) "**the most commonly used shock on modern day racing Monster Trucks**", "in various lengths (currently **up to 30" stroke**)"; air bump stops last 6" of travel; sway bars 1.25–1.75" | **PUB** The Ranger Station, 1 Jan 2001 |
| King Shocks (Lance King / Trevor Stark) | Kuster/Lance King **18" stroke, 3" diameter coil-over on a 1" shaft** developed for monster trucks, because "existing Monster truck suspension designs … typically relied upon a **1:1 axle to spring movement ratio**"; "**only one was needed per corner**"; rebound clicker at the shaft end worth "as much as 25 %"; bypass tubes "long, medium, short" | **PUB** Garza 2001; DrivingLine 2016 |
| Autocar / JCB Digatron | 8 nitrogen spring/damper units, 2 per corner, **76 cm travel**, "leading and trailing arms", steering with a shock-bypass circuit, active rear steer at the same max angle | **PUB** Autocar, 18 Dec 2024 |
| Dirt Sports / Motor Trend | desert-truck rules of thumb: **wheel-travel-to-shock motion ratio ~1.6:1**, 3 in of frame clearance at full compression, **bump travel ≈ 2/3 of total travel**, "hopefully your shocks have **two rebound tubes**" | **PUB** Motor Trend 114, 15 Jan 2013 |
| AccuTune Off-Road | "most off-the-shelf bypass shocks are designed to run with about **50 % of the shaft exposed at ride height** (for example, 7" of shaft showing on a 14" travel shock)" | **PUB** AccuTune, 9 May 2021 |

**Caveat on the 1992 Popular Mechanics "2 inches per inch of wheel movement" line.** Read literally that is a shock:wheel motion ratio of **2:1** (the shock travelling twice as far as the wheel), which is the *opposite* of what a cantilever is for and is not consistent with the 25–30 in wheel travel of a truck with 25–30 in shocks. Garza, writing as a builder, says the class "typically relied upon a **1:1** axle to spring movement ratio". Interpret the 1992 line as a popular-press slip (probably meant "the damping stiffens into the last stage"), and use **MR = 1.0** for a modern truck. **UNV** in its original wording.
The *deliberate* exception is documented: Bob Chandler's early nitrogen-sprung Bigfoot 8/9 used "a **Cantilever system** providing approximately 24" of wheel travel … the shocks were mounted up in the chassis and hinged on a lever … allow a **tailored ratio** of the axle to shock shaft movement", and "a very long travel cantilever system is still being used quite successfully by Dan Patrick on the rear of his Samson Monster Truck"; Overkill's swing-arm truck ran "**a 2:1 overall shaft travel to axle travel ratio**" with a **falling-rate** linkage, "from 1:1 (axle to shaft) at near full extension to 3:1 at near full compression". **PUB**, Garza 2001.

---

## 5. How it behaves

### 5.1 Ride frequency — soft for 5.4 t, and the reason it leans

`f = (1/2π)·√(k_wheel / m_sprung-corner)`.

- Corner mass 5,443/4 = **1,361 kg**. Unsprung: tyre+wheel 645 lb = **293 kg** (PUB) plus half an axle (550 lb axle **EST**) → **≈ 418 kg**. Sprung corner **≈ 943 kg**.
- Front: k = 27.0 kN/m → **f = 0.852 Hz**. Rear: 22.5 kN/m → **f = 0.778 Hz** (**DER**).
- So the real truck rides at **0.78–0.85 Hz** — *below* a passenger car (1.0–1.5 Hz). That is why "the trucks sit so high and still soak up landings": a 30 in stroke at 0.8 Hz has an enormous travel-to-stiffness ratio, and the wheel can move a long way before the force rises.
- It also predicts the observed vices exactly: at 0.8 Hz there is almost no roll stiffness from the springs, which is why Garza says nitrogen-sprung trucks "have a tendency of **leaning to one side or the other** while maneuvering" and why "nearly all modern day Monster Trucks utilize **Sway Bars**" (**PUB**). A 5.4 t truck leaning in a stadium turn is not a tuning error, it is the physics of the spring.
- **On the game's "1.09 Hz":** that number is Jolt's parameterisation against `SUSP_EFF_MASS = 575.7 kg`, not the physical ride frequency. The same 27.0 kN/m against a real 943 kg sprung corner is **0.85 Hz**. If a *published-fidelity* number is wanted, quote 0.85 Hz front / 0.78 Hz rear and note that the wheel **rate** (27.0 kN/m) is the invariant that matters.

### 5.2 Wheel rate vs spring rate, and the motion ratio

`k_wheel = k_shock · MR²` with `MR = d(shaft)/d(wheel)`; `c_wheel = c_shock · MR²`; `F_wheel = F_shock · MR`.

- Monster trucks are built at **MR ≈ 1.0** (Garza, "typically relied upon a 1:1 axle to spring movement ratio"), which is why the shaft travel equals the wheel travel (25–30 in shafts for 25–30 in of wheel travel) and why the valving can be comparatively soft. Dirt Sports' desert-truck rule of **1.6:1 wheel:shock** (MR = 0.625) would multiply the wheel rate by 0.39 and make the truck 1.6× softer — and it is *not* what monster trucks do. **PUB + DER**
- The one stated exception, Overkill's swing-arm, ran MR 1:1 → 3:1 *falling rate* (axle:shaft), deliberately, to compensate the gas spring's rising rate and cut shaft speeds (**PUB**).
- **Practical consequence for the sim:** at MR = 1.0 the numbers in §7 can be fed straight in with no ratio correction. Every published shock force is a *corner* force.

### 5.3 What a landing actually costs

**DER**, sprung corner 943 kg, the reference shock (front, 0.349 m of bump travel), digressive damper at the bump-zone (4×) setting:

| impact vertical speed | drop height equivalent | KE per corner | work by the gas spring, ride→bump | work by the damper | total absorbed |
|---|---|---|---|---|---|
| 3 m/s | 0.46 m | 4.2 kJ | 7.5 kJ | 3.5 kJ | 11.1 kJ |
| 5 m/s | 1.27 m | 11.8 kJ | 7.5 kJ | 5.3 kJ | 12.9 kJ |
| 7 m/s | 2.50 m | 23.1 kJ | 7.5 kJ | 7.1 kJ | 14.6 kJ |

Reading:
- **A ~1.3 m (4 ft) drop is about the limit of the suspension alone** (needs 11.8 kJ, has 12.9 kJ). That is a 5 m/s landing — a normal stadium jump.
- **A 2.5 m drop needs 23 kJ per corner and the suspension has 15 kJ.** The rest goes into the **bump stops, the tyres and the chassis**. That is historically consistent: at 5–11 psi the tyres "**compress right to the rims on jumps**" (**PUB**, PM 1992) — the tyre is the last spring in the chain, and at 23 psi a 66×43 tyre is still vastly stiffer than the suspension (a 66 in tyre at ~3,000 lbf deflecting ~2–3 in is **≈ 210 kN/m**, ~8× the suspension rate — **EST**).
- So **the mountain of travel is for the *arc*, not for the energy**: the 30 in exists so the truck can hit a car, a ramp or a crater at an angle and keep three tyres down (articulation), and so a big landing is spread over a long distance rather than a hard stop. Motor Trend's summary of the design intent: "The high-tech, long-travel suspension is designed to **quickly settle the truck down after mega big-air landings** … and to withstand the repeated abuse … sometimes the landings are equivalent to being dropped from a **three-storey building**." (**PUB**, Motor Trend 2013 — note that a three-storey drop is ~9 m ≈ 13 m/s, far beyond the 15 kJ above, which is exactly why the frame, the bump stops and the 645 lb tyres are in the load path.)
- **"How much of a landing the shocks absorb":** the dampers take a minority of the *energy* (damping force rises with speed, but the force acting over 0.35 m is only a few kJ) and a majority of the *peak*: at 5 m/s the compression force is **5.9 kN per corner in the ride zone, 10.5 kN in the transition and 23.7 kN in the bump zone** — the bump zone alone is 1.8× the static corner load, on top of the spring. That is what stops the truck "slamming into the ground" (**PUB**, Motor Trend 114).

### 5.4 Droop, rebound and flight attitude

- Over a jump the wheels **hang at full droop** and the gas force falls to its minimum: 8.25 kN per corner at full extension (**DER**, reference design) — the suspension is still pushing, and the droop is stopped by the **limiting straps** (31 in front / 36 in rear on Bigfoot 18, **PUB**) and the shock's own top-out washer, not by the gas going slack.
- The **top-out zone** damping: the last ~15 % into droop has no bypass, so rebound force ramps there (**PUB**, Fox manual).
- **Rebound valving sets the attitude in the air.** Garza: "Control of rebound is especially important as it truly controls the attitude of the truck while airborne. The rate at which the shocks rebound (front vs rear) in large part dictates whether the truck will carry a **nose-high or nose-dive** attitude." (**PUB**). Practical setup direction, stated by a driver: the *shorter* 20/26 in shock package "rides real low, it races better" but gives up freestyle landing capacity (**PUB**, Creten 2008).
- The rebound bypass must stay open over the ride zone or the wheel "packs up" (**PUB**, ICON 2015), which on a truck with 30 in of droop is what makes the wheels drop out fast enough to be down before touchdown.

### 5.5 Bottom-out behaviour

Three things act in the last ~20 % of travel, in this order (all **PUB** mechanisms):

1. The last bypass compression tube ends at **85 %** → the damper's force jumps (to ~4× the ride-zone force in the EST scaling of §3.2). The shock is now its own "bump shock".
2. At **80–84 %** the **hydraulic bump stop** engages, and ramps over the last **4 in (front) / 6 in (rear)**.
3. Past that, the gas law itself is at 1,481 psi and 36.4 kN per corner — a **hard** wall, because the gas volume is at half its full-extension value.

The game's `BUMP_ZONE 0.08 m / BUMP_FORCE 14 kN` engages over 3.15 in for 14 kN; the real front stop is ~4 in and worth ~2× that. The game's `BUMP_DEEP_FORCE 220 kN` has no published counterpart (it is a guard) — keep it as a guard.

### 5.6 Interaction with the solid axle and the links

- **Anti-squat / anti-dive comes from the 4-link, and on a monster truck it is meant to be very high.** With **equal-length, vertically parallel** upper and lower links (Garza's description of the modern arrangement) the side-view instant centre is at infinity: the axle cannot rotate about its own centre, the housing is held in a parallelogram, and **pinion angle does not change with travel** — the drive torque is reacted as a couple by the links rather than by wrapping the springs. The textbook relation is
  `AS % = (h_IC / h_CG) · (L_wheelbase / L_IC) · 100`
  and with `L_IC → ∞` the limit is `AS → 100 %`: no squat, no wrap. (**DER** on the geometry from **PUB** description.)
  With the IC a finite distance ahead — e.g. h_IC = 1.0 m, L_IC = 1.0 m, h_CG ≈ 1.9 m, wheelbase 3.05 m — the formula gives **160 %**, i.e. the axle would be *jacking* the truck up under power. That is exactly the lever teams play with: FELD's own walk-round says the link bolts "raise and lower the pinion on the rear end to give **better traction / less traction**" (**PUB** 2007). **The sim's lever is the link-angle geometry, not a spring rate.**
- **Sway bars also locate the axle.** Garza: "An additional benefit of sway bars is the **reduction of deflection** … as sway bars inhibit axle articulation, this keeps the left and right side 4-link bars in a limited range in relation to each other minimizing deflection." (**PUB**) — so the roll stiffness is doing double duty: roll control *and* keeping the 1" rod ends from being the compliance.
- **Rod ends are the compliance.** 1" spherical rod ends rated 76,200 lb (MTRA r.37) with 1.25" male threads on the classic links (Garza). At a 3,000 lbf corner, a genuine 1" spherical bearing is a near-rigid joint — the sim should not add link compliance.
- **The ram feeds back into the axle.** A one-wheel landing loads the steering hydraulics; that is why the crossover relief / shock-bypass circuit exists (**PUB**, PM 1992; MTRA r.32; Autocar 2024). In the sim this is the reason a single-corner hit must not be able to steer the truck.

---

## 6. The parameter table — what a 1:1 model needs

Everything here is **per corner**, **MR = 1.0**, **2 shocks per corner**, and everything marked DER/EST traces to §2–§5.

### 6.1 Baseline (both axles)

| parameter | value | tag |
|---|---|---|
| total mass | 5,443 kg (12,000 lb) | PUB |
| corner mass | 1,361 kg | DER |
| unsprung per corner | 418 kg (tyre+wheel 293 PUB; half axle 125 EST) | DER/EST |
| sprung per corner | 943 kg | DER |
| **corner static load** | **13,344 N** (3,000 lbf) — the game uses **13,350 N** | DER (matches game) |
| load per shock at rest | 6,672 N (1,500 lbf) | DER |
| wheelbase / track | 3.048 m / 2.718 m | DER (matches game) |
| tyre | 66×43×25 in, 645 lb, 23 psi; vertical rate ≈ 210 kN/m | PUB / EST |
| ride height | suspension attach plane 1.39–1.40 m above ground | game |
| front / rear weight split | assumed 50/50; not published — **UNV**. If the real truck is rear-biased, scale every force and rate on that axle by the actual corner load (k_ride is linear in it) | — |

### 6.2 Springs (front / rear)

| parameter | front | rear | tag |
|---|---|---|---|
| shocks per corner | 2 | 2 | PUB |
| type | nitrogen-charged monotube bypass, oil + gas accumulator, gas is the spring | same | PUB |
| **total travel** | **0.635 m (25 in)** | **0.762 m (30 in)** | PUB (Bigfoot 18); fleet max 30 in PUB |
| bump travel from ride | **0.349 m (13.75 in)** | **0.419 m (16.5 in)** | DER |
| droop from ride | **0.286 m (11.25 in)** | **0.343 m (13.5 in)** | DER |
| ride position, fraction of stroke from full extension | **0.45** | **0.45** | EST (PUB bracket 0.33–0.50) |
| free length / installed length at ride | not a published quantity — a gas spring has no free length. Express it as **gas volume** instead (below). For a ray-length encoding that keeps the game's ride height of 0.553 m: `suspMax 0.839 m, suspMin 0.204 m` (front) and `suspMax 0.896 m, suspMin 0.134 m` (rear) | DER |
| shaft Ø (×2 shocks) | 1.875 in = 47.6 mm | same | EST (bounded by the PUB 250–450 psi band, §2.2) |
| **gas area per corner** `A_c` | **3.56e-3 m²** (2 × 2.761 in²) | same | DER |
| **gas volume at full extension** `V0` | **3.39 L/corner** | **4.07 L/corner** | DER (k_vol 1.5) |
| **charge pressure at full extension** | **336 psi = 2.32 MPa** | **336 psi** | DER — inside PUB 250–450 |
| pressure at ride | 544 psi | 544 psi | DER |
| pressure at full bump | 1,481 psi | 1,481 psi | DER |
| gas exponent n | 1.35 | 1.35 | PUB-ish (adiabatic nitrogen); game uses 1.35 |
| gas law | `F(x) = P0·(V0/(V0 − A_c·x))^n·A_c`, `x` = travel in from full extension | same | DER |
| **force: full ext / ride / full bump** | 8.25 / 13.36 / 36.37 kN | 8.25 / 13.36 / 36.37 kN | DER |
| **rate at ride** | **27.0 kN/m** | **22.5 kN/m** | DER |
| rate at full extension | 11.7 kN/m | 9.7 kN/m | DER |
| rate at full bump | 154.7 kN/m | 128.9 kN/m | DER |
| bump/ride force ratio | 2.72 | 2.72 | DER |
| **ride frequency** (943 kg sprung corner) | **0.852 Hz** | **0.778 Hz** | DER |
| dual rate / tender spring | **none** — there is no second spring. The "dual rate" behaviour is the gas law's own rising rate plus the bypass zones. (Dual-rate coil-overs existed in the coil-over era; the modern truck has no coils.) | — | PUB |
| equivalent to the game's `springRateFront/Rear` (Hz, via `gasRideRate`) | **1.09 Hz** (= 27.0 kN/m) | **0.995 Hz** (= 22.5 kN/m) | DER |

**Gas-volume ratio family**, if a different ramp is wanted (25 in stroke, ride at 0.45) — see the §2.3 table. `k_vol` 1.5 → 2.72×; 1.3 → 4.08×; 1.8 → 2.03×; 2.0 → 1.81×.

### 6.3 Travel endpoints and end-stops

| parameter | front | rear | tag |
|---|---|---|---|
| **limiting strap / top-out** | hard stop at full droop (0 m of compression); on Bigfoot 18 the straps are 31 in (front) / 36 in (rear) long | same idea, 36 in straps | PUB (strap length), DER (travel) |
| gas force still pushing at full droop | **8.25 kN per corner** — the top-out is a *hard* stop with the spring still loaded, not a fade to zero | same | DER |
| **bump stop type** | hydraulic (Sway-A-Way), nitrogen-charged, on the chassis; hits the axle | same | PUB |
| **bump stop travel** | **0.102 m (4 in)** | **0.152 m (6 in)** | PUB (Bigfoot 18) |
| **bump stop engage point** | **84 % of stroke** (last 4 in) | **80 % of stroke** (last 6 in) | DER |
| **bump stop rate** | progressive ≈ `F = F_max·(s/s_max)²`, **F_max ≈ 30 kN/corner** → secant 294 kN/m over the 4 in, terminal (tangent) slope ≈ 590 kN/m | same, over 6 in (secant 200 kN/m, terminal ≈ 400 kN/m) | EST |
| total corner force at full bump, spring + stop | ≈ 36.4 + 30 = **66 kN** (5× static) | same | DER+EST |

### 6.4 Bypass zones (position-sensitive damping)

Fractions measured as **compression from full extension** (0 % = full droop, 100 % = full bump); ride sits at 45 %.

| zone | travel range | front (m) | rear (m) | open tubes | **force multiplier** | tag |
|---|---|---|---|---|---|---|
| ride zone | 0 – 65 % | x = 0.286 → 0.413 | 0.343 → 0.495 | 2 compression tubes | **1.00×** | PUB extents (ICON) |
| transition | 65 – 85 % | 0.413 → 0.540 | 0.495 → 0.648 | long comp tube only | **1.78×** | EST (orifice scaling) |
| bottom-out | 85 – 100 % | 0.540 → 0.635 | 0.648 → 0.762 | none — piston valving only | **4.00×** | EST |
| top-out (rebound) | last 15 % into droop | x = 0 → 0.095 | x = 0 → 0.114 | none | **4.00×** on rebound | EST (PUB: "top-out zone, only piston valving") |

Per-tube adjuster: a multiplier on **that zone only**, spanning **0.6×–1.6×**, in ~24 positions (4 clicks × 6 turns on a Fox/ICON-style adjuster, **PUB** count). Adding a tube half of the way down splits a zone; King's practical ceiling is **7 tubes** (**PUB**).

### 6.5 Dampers

**Ride-zone curve per corner (2 shocks summed), N at shaft m/s.** Derived from `c_low = 2ζ√(k_ride·m_s)`, ζ = 0.35 compression / 0.55 rebound, knee **0.254 m/s** (King's 10 in/s, PUB), digressive slope **h = 0.30** above the knee; then multiply by the §6.4 zone factor.

| shaft speed | in/s | comp, ride zone | reb, ride zone | comp, transition | reb, transition | comp, bump | reb, bump |
|---|---|---|---|---|---|---|---|
| 0.05 | 2.0 | 177 | 278 | 315 | 494 | 707 | 1,111 |
| 0.10 | 3.9 | 354 | 556 | 629 | 989 | 1,414 | 2,222 |
| 0.25 | 9.8 | 884 | 1,389 | 1,573 | 2,472 | 3,536 | 5,556 |
| 0.50 | 19.7 | 1,149 | 1,806 | 2,045 | 3,214 | 4,596 | 7,223 |
| 1.00 | 39.4 | 1,679 | 2,639 | 2,989 | 4,698 | 6,718 | 10,556 |
| 2.00 | 78.7 | 2,740 | 4,306 | 4,877 | 7,664 | 10,960 | 17,223 |
| 3.00 | 118.1 | 3,801 | 5,973 | 6,765 | 10,631 | 15,203 | 23,891 |
| 5.00 | 196.9 | 5,922 | 9,306 | 10,541 | 16,565 | 23,689 | 37,225 |
| 7.00 | 275.6 | 8,044 | 12,640 | 14,317 | 22,499 | 32,174 | 50,559 |

| parameter | value | tag |
|---|---|---|
| **low-speed coefficient, ride zone** | **compression 3,536 N·s/m; rebound 5,556 N·s/m** | DER from EST ζ |
| critical damping at the wheel | 10,102 N·s/m | DER |
| damping ratio | 0.35 compression / 0.55 rebound | EST (PUB band 0.3–0.4 / 0.5–1.0) |
| **knee (low-speed / high-speed split)** | **0.254 m/s (10 in/s)** | PUB (King) |
| high-speed slope ratio `h` | **0.30** (0.25–0.40) | EST |
| rebound : compression at the knee | **1.57 : 1** | EST |
| **force cap** | 40 kN per corner (above that the bump stop / stop is the limiter); keep a numeric guard as the game does | EST |
| shaft speed clamp | 7 m/s covers every landing in §5.3 | EST |
| adjuster range | zone multiplier 0.6×–1.6×, ~24 detents | EST/PUB |
| what is **not** published | any lbf-at-in/s dyno table for a monster-truck shock — **UNV** |

### 6.6 Anti-roll

| parameter | value | tag |
|---|---|---|
| bar | torsion bar 1.25–2.0 in Ø, long lever arms (0.6–1.0 m), adjustable links to the axle | PUB |
| front roll stiffness | **≈ 90–160 kN·m/rad** (1.25 in bar / 0.8–1.0 m arms, or 1.5 in / 1.0–1.2 m) | DER |
| rear roll stiffness | 70–110 kN·m/rad | DER |
| in the game's `antiRollFront/Rear` units (N/m of L−R length difference, at track 2.718 m: `K_roll = K_diff·t²`) | front **K_diff ≈ 12,000–22,000 N/m**; rear 9,600–15,000 N/m | DER |
| note | the game's current 12,000 / 9,600 = 88.6 / 70.9 kN·m/rad, i.e. **already inside the real range** | DER |

### 6.7 How the game's model expresses this today (capability, not a change request)

Describing the existing hooks so the implementer knows which number lands where:

| what the real truck has | the existing hook that carries it | value to dial |
|---|---|---|
| gas spring `F(x)` | `gasSpringForce(lenM, hz, staticCornerLoad, rideOffsetM)`, `gasVolumeAtRide(hz)`, `gasChargePressure(load)` — currently `GAS_BORE_AREA = 1.03e-2` (a 4.5 in **bore**) with **one** gas spring per corner | the *force curve* is already right (2.72× ramp, 27.0 kN/m); the *area* is not the real quantity. Real basis: `A_c = 3.56e-3 m²` (2 shafts × 2.761 in²), `V0 = 3.39 L` front / `4.07 L` rear, charge **336 psi** at full extension, 8.25 kN at full droop |
| ride-height adjuster | `tuning.rideHeight` (a charge offset, ±) — the real adjuster **is** the nitrogen charge. Fox's own instruction is "charge shocks to 200 psi. Set vehicle on flat ground and check ride height. **Add or subtract pressure to get the correct ride height**" (**PUB**). FELD's 250–450 psi band is −26 %/+34 % around the 336 psi reference, which is **−0.13 m / +0.17 m** of ride height at 27 kN/m (Δx = (ΔP0/P0)·F_ride/k_ride) — i.e. the real adjuster is a *wider* authority than the game's −0.08…+0.12 m slider | slider −0.08…+0.12 m; the published band is −0.13…+0.17 m |
| a single stiffness number | `gasRideRate(hz) = 575.7·(2πf)²` | front **1.09 Hz** (27.0 kN/m), rear **0.995 Hz** (22.5 kN/m) |
| travel | `TRUCK.suspMin/suspMax` + `tuning.travel` — **one** travel for all four corners today | 0.635 m front / 0.762 m rear (or 0.762 all round if the front/rear split is unwanted) |
| top-out | `DROOP_RAMP_FRAC` fades the gas force to zero over the last 15 % — real top-out is a **hard** strap stop with **8.25 kN** still pushing | ramp fraction fine; the residual force is the fidelity item |
| digressive valving | `damperForce(v, hz, zeta)` / `damperCoeff`, `DAMPER_KNEE 0.35`, `DAMPER_HIGH_SLOPE 0.50`, `DAMPER_VMAX 6`, `DAMPER_FORCE_CAP 30000`, `suspCompressionDamping 0.46 / suspReboundDamping 0.64` | knee **0.254 m/s**; slope **0.30**; ζ **0.448 / 0.705** (in `damperCoeff`'s own normalisation this gives 3,536 / 5,556 N·s/m); cap 40 kN; vmax 7 |
| **position-sensitive bypass zones** | **no hook exists** — the damper is a pure function of shaft speed | zone factors 1.00 / 1.78 / 4.00 at 65 % and 85 % of travel, plus the top-out zone |
| bump stop | `BUMP_ZONE 0.08 m`, `BUMP_FORCE 14 kN`, `BUMP_DEEP_FORCE 220 kN`, `BUMP_SOFT 0.03` | engage at 84 % (front) / 80 % (rear); ~30 kN over 4 / 6 in |
| anti-roll | `antiRollFront 12000 / antiRollRear 9600` N/m | keep; 12,000–22,000 front is the real range |
| tyre vertical compliance | not modelled (Jolt wheel) | real ≈ 210 kN/m, the last spring on a big landing — a known gap, not a suspension one |

### 6.8 The delta list — what is already 1:1 and what is not

**Already right (independently re-derived from published data):**
- 27.0 kN/m at ride — the published corner load and a 25 in stroke give exactly the game's number.
- The bump/ride force ratio 2.72× — the game's gas law already produces 36.9 kN at the stop vs 13.35 kN at ride.
- The digressive + split compression/rebound *structure*, and the force-on-the-body implementation.
- Damping magnitudes to within +2.6 % (compression) and −9 % (rebound) of the reference.
- The anti-roll bar order of magnitude.
- 8 shocks, 2 per corner (the game's gas law is a per-corner sum of two, whether it says so or not).

**Not 1:1 (in rough order of how much it changes the feel):**
1. **No position sensitivity.** The real damper's force rises 1.78× then 4.0× as the bypass tubes close over the last 35 % of travel. Today the same shaft speed gives the same force anywhere in the stroke. This is the single biggest behavioural gap, and it is what makes a real truck "soft in the middle, immovable at the bottom".
2. **The gas acts on a bore, not on a shaft.** 188 psi implied vs the published 250–450 psi; 6.88 L of gas per corner vs ~3.4 L. The *curve* survives (the ratio is set by `k_vol`), the *numbers* do not — and the charge pressure is the thing teams quote and adjust.
3. **Front and rear are identical.** The real truck is 25–26 in front / 30 in rear, so the rear is **17 % softer** (22.5 vs 27.0 kN/m) and has 20 % more bump travel. Pitch behaviour, and how the truck floats out of a landing, changes when the two ends are split.
4. **32.3 in of travel** — more than the class's published 30 in maximum, and the ride sits at 43 % bump / 57 % droop where a real truck sits at ~55 % bump / 45 % droop. The game currently has **more droop than bump**; the real truck has **more bump than droop** (also the desert rule: 2/3 bump).
5. **The damper is not digressive enough** (high-speed slope 0.50 vs ~0.30) and the knee is a bit high (0.35 vs 0.254 m/s). Net effect at a 5 m/s landing: the game's compression force is `2·575.7·(2π·1.09)·0.46 × (0.35 + 0.50·4.65)` = **9.7 kN per corner**, against 23.7 kN for the reference bump-zone stack.
6. **The bump stop is small** (14 kN over 3.15 in vs ~30 kN over 4–6 in), and it should be the *hydraulic* stop that follows the last bypass tube closing, not a single tanh.
7. **Top-out**: fading the spring to zero over the last 15 % vs a hard strap with 8.25 kN still loaded.

### 6.9 What is not available and would need measurement

- Any monster-truck shock's **shaft diameter, bore, oil volume or gas volume** — **UNV** (all custom: FELD "over 20 custom parts", Bigfoot "designed-and-built", PEI/KS customs).
- **Dyno curves** for a monster-truck bypass shock (lbf at in/s) — **UNV**. §6.5 is a modelled curve with the reasoning shown, not a measurement.
- **Front/rear weight distribution** of a Monster Jam truck — **UNV** (5,443 kg / 4 is the assumption).
- **Link lengths and angles** — **UNV** (materials are in MTRA r.37; geometry is not).
- **Per-tube zone positions on a Monster Jam truck specifically** — only the ICON production-shock values (65 % / 85 %) are published; treat those as the class-typical pattern.
- **Bump-stop force curves** — **UNV**.
- **Sway bar arm lengths** — **UNV** (which is why §6.6 is a range, not a number).

---

## 7. What "1:1" means in the sim — one paragraph

A 1:1 monster truck is a 5.44 t truck on two solid, planetary-hub, four-link axles and **eight nitrogen-charged bypass shocks, two per corner, with no coil springs anywhere: the gas charge is the spring and the shims are the damper**. The spring is `F = P·A_shaft` — the truck's weight hangs on the cross-section of a shock shaft, so ~336 psi of nitrogen at full droop becomes 544 psi at ride and 1,481 psi at full bump, giving 13.3 kN → 36.4 kN per corner and 27 kN/m at ride over a 25 in front / 30 in rear stroke, which is a **0.85 Hz / 0.78 Hz** ride frequency — softer in frequency than a family car, and the reason the class needs big torsion sway bars to stop it leaning. The damper is **position-sensitive as well as speed-digressive**: two compression bypass tubes keep the ride zone soft (1.00×) to **65 %** of travel, the last tube carries the transition (1.78×) to **85 %**, and in the last 15 % — where the hydraulic bump stop is also ramping over the final 4–6 in — only the piston valving is left and the force is ~**4×** what it was at ride, which is what turns a 30 in stroke into something that can take a landing without a hard stop. In the model that means a per-corner gas spring on the **shaft** area with a ~1.5× volume ratio, an explicit-body digressive damper with a **0.254 m/s** knee and a **1.57:1** rebound bias, **zone multipliers on travel** at the 65 % and 85 % marks, a progressive stop from 80–84 %, a hard strap top-out still carrying 8.3 kN, and anti-roll worth ~90–160 kN·m/rad. Today's sim has the stiffness, the ramp ratio, the digressiveness and the damping magnitudes right; what it is missing is that the force is a function of **where** in the stroke the wheel is, that the two ends differ by 17 %, and that the ride sits above the mid-point with more bump travel than droop.

---

## 8. Sources (URL + date)

**FELD / Monster Jam (official)**
- Monster Jam 101 — https://www.monsterjam.com/en-us/monster-jam-101/ (accessed 24 Dec 2026)
- "Monster Shocks" fact sheet, © 2020 Feld Motor Sports — https://www.monsterjam.com/wp-content/uploads/2023/12/Monster-Jam-Monster-Shocks-ENGLISH.pdf
- "Monster Jam Facts" (truck body) — https://www.monsterjam.com/wp-content/uploads/2023/12/Monster-Jam-Truck-Body-Facts-ENGLISH.pdf
- "Monster Jam — Bumper To Bumper" (Grave Digger walk-round), Feld Motor Sports, 8 Dec 2007 — https://www.youtube.com/watch?v=9K1qvJs2sAI

**Magazine / book**
- Ken Brubaker, "Anatomy of a Monster Truck: An Inside Look at Bigfoot 18", Motor Trend, 1 Feb 2013 — https://www.motortrend.com/features/129-1302-anatomy-of-a-monster-truck
- Cliff Gromer, "Crushing Cars for Fun and Profit", Popular Mechanics (orig. Jan 1992; repr. 13 Feb 2018) — https://www.popularmechanics.com/cars/trucks/a14416140/bigfoot-monster-truck-breakdown/
- Marty Garza (Overkill Racing), "Monster Truck Suspension Evolution", The Ranger Station, 1 Jan 2001 (republished 11/2007) — https://www.therangerstation.com/tech/monster-truck-suspension-evolution/
- "Why Monster Jam Is America's Most Underrated Motorsports Series", Motor Trend, 2023 — https://www.motortrend.com/features/what-is-monster-jam-all-about-monster-truck-racing
- Autocar, "Dig this: We drive (and fly) mad 1300bhp JCB monster truck" (Christmas road test), 18 Dec 2024 — https://www.autocar.co.uk/car-news/features/dig-we-drive-and-fly-mad-1300bhp-jcb-monster-truck
- Shaun Ochsner, "Shock and Suspension 114: Position-Sensitive Bypass Shocks", Motor Trend / Dirt Sports University, 15 Jan 2013 — https://www.motortrend.com/how-to/shock-and-suspension-114
- Justin Banner, "Suspension Theory With King Shocks" (interview with Trevor Stark), DrivingLine, 14 Oct 2016 — https://www.drivingline.com/articles/suspension-theory-with-king-shocks/
- Josh Rhodes, "Monster Profile: Jimmy Creten", AllMonster.com, Jul 2008 — https://www.allmonster.com/2008/07/monster-profile-jimmy-creten/

**Sanctioning body**
- Monster Truck Racing Association, "MTRA Safety Rules 26.0" (2018) — https://www.eventsafetyinstitute.nl/wp-content/uploads/2014/10/MTRA_Safety-Rules_26.0.pdf
  (r.32 steering crossover relief, r.33 tyres 66×43×25 or 66×44×25, r.34 9,000 lb minimum, r.35 shock mounting/accumulators/cap restrictors, r.37 4-link bar materials & rod ends)

**Shock makers / tuners**
- Fox Factory, "Bypass Shock Technical Manual" — https://www.kartek.com/mm5/graphics/00000001/fox-bypass-shock-technical-manual.pdf (zone logic, adjuster procedure, valving-code tables, 200 psi charge on assembly)
- BillaVista, "Fox Airshox Tech Article" (includes the Fox 2.0 Airshox owner's-manual quote and the gas-spring model) — http://www.billavista.com/tech/Articles/Fox_Airshox/index.html
- AccuTune Off-Road, "Bypass Shock Tech Part 3" (tube height, 50 % shaft at ride), 9 May 2021 — https://accutuneoffroad.com/blogs/tech-articles/bypass-shock-tech-part-iii
- ICON Vehicle Dynamics, "95005 Raptor Front Secondary 3.0 Zeta Bypass Shocks" installation guide, rev B, 5 Jan 2015 — https://bucks4x4.com/pdf/237780 (zone extents 65 % / 85 %, 220 psi N2, 4 clicks/turn, 6 turns)
- King Shocks, "Additional Info" (product-line definitions, bypass tubes, air shocks) — https://kingshocks.com/n-29-https-www-kingshocks-com-products-performance-additional-info.html
- King Shocks, "Monster Truck Shocks" section of the product catalogue — https://images.carid.com/king-shocks/info/pdf/catalog-complete.pdf (air springs / bypass 2-, 3-, 4-tube / coil-over; "20 positions" compression adjuster)
- Big Shocks, FAQ (charge pressures by shock type) — https://www.bigshocks.com/faq ; "3.0" PRO NITRO Series – 20" Travel" (1.50" shafts, 3000 psi Schraders) — https://www.bigshocks.com/30-pro-nitro-series---20-travel-4-packages.html
- Closed Loop Racing, "Shock Math: Shaft Speed, Dyno Curves and Rod Force" — https://www.closedloopracing.com/tools/shock-math
- Team Throttle Monster, "Building a Monster Truck (Part 2) — Axles, Shocks & Suspension Explained", 30 Aug 2025 — https://www.youtube.com/watch?v=qHzxtAzIf4w (video; the "top accumulator shock" passage is in the audio, transcript not retrievable programmatically — **UNV** beyond the summary)
- ChassisSim, "The Damper Workbook" (damping-ratio bands) — https://www.chassissim.com/wp-content/uploads/DN_Damper_Work_Book-1.pdf
- Jim Kasprzak, "Understanding your Dampers" (FSAE) — https://www.kaztechnologies.com/wp-content/uploads/A-Guide-To-Your-Dampers-Chapter-from-FSAE-Book-by-Jim-Kasprzak-Updated.pdf

**Teams / builders / vendors**
- Warped Motor Sports, "About Us / Truck Specs" (Toxic, Illuminator: 26"/30" PEI nitrogen-charged shocks) — https://warpedmotorsports.shop/blogs/news/about-us (accessed 24 Dec 2026)
- Bigfoot 4x4 truck pages (Bigfoot 23/24/25: "8 Custom Nitrogen Charged", Patrick Enterprises chassis & axles) — https://bigfoot-4x4.myshopify.com/pages/bigfoot-24
- aFe Control / Sway-A-Way bump stop listings (2.0"/2.5" bore, 2"/4" travel, hydraulic, rebuildable) — https://afepower.com/afe-power-56600-0402-afe-control-sway-a-way-bump-stop-2-5in-x-2in

**Game (read-only, for the mapping in §6.7)**
- `C:\Users\Leon\monster-jam-finale\src\truck.ts` — `TRUCK`, the "GAS SHOCK" block (lines ~840–1030), `gasRideRate`, `gasChargePressure`, `gasVolumeAtRide`, `gasSpringForce`, `damperCoeff`, `damperForce`, `suspensionForceAt`, `suspensionModel`
- `C:\Users\Leon\monster-jam-finale\src\tuning.ts` — `TruckTuning` defaults (`springRateFront/Rear 1.09`, `compressionDamping 0.46`, `reboundDamping 0.64`)
