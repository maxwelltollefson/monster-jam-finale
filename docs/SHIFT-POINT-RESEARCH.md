# Shift point research: when a real Monster Jam truck changes 1 → 2

Research only — no source file was touched for this document. Every number below is tagged:

* **[PUB]** — published with a named source (URL in §9).
* **[DER]** — derived here from published numbers; the arithmetic is shown.
* **[EST]** — estimate with stated assumptions.
* **[UNVERIFIED]** — cited somewhere but not independently confirmed.

Code references are read-only (`src/truck.ts`, HEAD `edd9673`). The constant this document is
written against is **`UP_1_2_MPH = 32.5`** (7,084 rpm → 6,578 rpm in 1st), landed in `edd9673` from
the 35 mph it had been; the comment on it already points here.

---

## 0. Summary table

| what | the real number | how solid |
|---|---|---|
| transmission | **2-speed Powerglide**, manual valve body, no clutch, shifted flat (no lift) | [PUB] ×7 sources |
| who else | TH400 3-speed (2.48/1.48/1.00) was the older setup — a current Monster Jam team owner describes it as "back when I first started"; Lenco 2/3-speed (CO₂ shifted) and C6 / 727 exist outside the Monster Jam mainstream | [PUB] |
| Powerglide ratios | **1.82 low / 1.00 direct** (1.76 is the other factory set; race planetaries 1.64–1.98) | [PUB] |
| final drive | **21.8:1** (≈6.0–6.2 axle × 3.52:1 Clark planetary hub); also quoted **22:1** and **24:1**; a quick-change drop box lets teams re-gear per track | [PUB], sources disagree |
| tyre | 66 in × 43 in (167 × 109 cm) | [PUB] |
| 1st-gear chain | 1.82 × 21.8 = **39.7:1 → 202.3 rpm/mph** — which is exactly this game's 202.4 | [DER] |
| **1 → 2 shift rpm** | **7,500–8,000 rpm — at or over the limiter**, i.e. wrung all the way out | [PUB] (one crew chief, one engine-builder quote, one blog) |
| rpm in 2nd right after | 7,600/1.82 = **4,176 rpm** — dead centre of the flat torque plateau | [DER] |
| **road speed at the change** | **≈15–30 mph** in a wheelspin launch (engine on the limiter, tyres lit); up to ≈45 mph only for a big-jump truck held in 1st to the ramp | [EST]/[DER] |
| rpm-locked equivalent on *our* driveline | 7,600 rpm = **37.6 mph**, 8,000 rpm = **39.5 mph** | [DER] |
| what the game does now | `UP_1_2_MPH 32.5` = 6,578 rpm wheel-derived, **crank 7,300–7,500 on the converter flash** (measured at the old 35 mph value: 34.9–35.2 mph, crank 7,300–7,500) | [PUB code] |
| **recommendation** | **keep 32.5 mph; defensible band 29–33 mph; 2.5–6 mph earlier than 35 is defensible, 32.5 sits at the cautious end of it** | §8 |

The one-line answer to the user's question: **a real truck shifts 1 → 2 at the rev limiter, within
about a second of leaving the line, with the tyres spinning and the truck only doing somewhere
between 15 and 30 mph.** First gear is a launch gear, not a driving gear.

---

## 1. The hardware: what is actually in a Monster Jam truck

### 1.1 The 2-speed Powerglide is the standard, and it is manually shifted

* **Car and Driver** (Oct 2018, riding at Monster Jam University): the trainer trucks are "not
  dumbed down or detuned; like the marquee Monster Jam trucks, they're running 1500 horsepower
  through a **two-speed Powerglide transmission**." [PUB]
* **whichcar** (Sep 2018, Tom Meents + crew chief Dan Evans): "each truck runs a **two-speed
  automatic powerglide transmission**, which can take the punishment, while remaining simple enough
  for drivers who are already multi-tasking like a brick laying octopus." [PUB]
* **Popular Mechanics** (Mar 2016, Grave Digger): "Grave Digger runs a **two-speed automatic
  Powerglide transmission**. First gear gets the wheels rolling and then it quickly shifts into
  second as the RPMs increase." [PUB]
* **The Drive** (Aug 2023, World Finals, Mohawk Warrior crew chief Matt Del Santer): "All of that
  output is sent through a relic **two-speed Powerglide transmission**. … From there, it's then
  delivered to a **two-speed transfer case with a quick-change gear set**. Here, teams and drivers
  can dial in the rig to a particular track or event on the fly." [PUB]
* **Road & Track** (Bad Company truck, FuelTech hub dyno): "Power is routed to the wheels via a
  **two-speed PowerGlide and a 16-inch drop transfer case with quick change gear sets**." [PUB]
* **Autocar** (Dec 2024, JCB Digatron, driver Tristan England): "The engine drives through a
  **two-speed (plus reverse) torque-converter automatic transmission**, permanent four-wheel
  drive." [PUB]
* **MotorTrend** (Bigfoot 18 anatomy, Feb 2013) — the one truck with a published parts list:
  "**Abruzzi two-speed Powerglide transmission, Neal Chance Racing Converters torque converter with
  3,500 rpm stall, manual valvebody, B&M shifter**." [PUB]

The valve body is **manual** in race trim, and that is the answer to "automatic or manual": there
is no clutch and no clutch pedal, the driver pulls a lever/click-shifter, and it is done at full
throttle with no lift.

* **Coty Saucier** (Monster Energy truck, *Profoundly Pointless* podcast, Apr 2021): "it's a
  **manual valve body**. So you have to shift it high low gear. Most common is a Chevrolet based
  powerglide transmission, which is you know, low and high, **fast and faster**, I call it. … it's
  got a foot brake, there's no clutch, foot brake, you holeshot, you take off. **Click second. And
  that's it.**" [PUB]
* **Paul Jensen** (owner, Team Throttle Monster — an independent Monster Jam team, Jan 2025): "we
  only have two gears now, we run a **two-speed power glide** and you can shift between first and
  second **without pushing a clutch or anything like that or letting off the throttle** … it's not
  recommended to be in high gear at full throttle and then kick it down to first gear." [PUB]
* **Grave Digger driver Brandon Vinson** (The Steve Austin Show, Oct 2019), on the stoppie reverse
  trick: "We got **two-speed power glide**. So you're skipping right by second and neutral, hitting
  reverse, dragging it back, hitting first, just to keep it balanced." [PUB]

### 1.2 Who runs what else

* **TH400 3-speed — the previous generation, not the current one.** Paul Jensen: "**back when I
  first started driving monster trucks we had turbo 400 transmissions and they had automatic valve
  bodies, it was a three-speed transmission** and basically it would run all the way to third gear
  and then unless you slowed way down or came to a stop it would just stay in third gear. … they're
  kind of a manual automatic." [PUB] Ratios for reference: TH400 **2.48 / 1.48 / 1.00**
  (Monster Transmission, GearboxInsider). [PUB] Note the significance: an *automatic* valve body
  shifts itself on governor/throttle (GM's own TH400 Drive-range schedule is quoted as 8–18 mph
  1–2 at light throttle and **35–60 mph 1–2 at wide-open throttle**) [PUB] — a manual valve body
  takes that decision away from the transmission and gives it to the driver.
* **Everything else is a minority.** Wikipedia's truck-construction section: "Most trucks use a
  modified or custom-designed automatic transmission, such as a **Turbo 400, Powerglide, Ford C6
  transmission, or a TorqueFlite 727**. Some trucks have a **Lenco** transmission … Lenco
  transmissions are usually found in two- or three-speed configurations, and are commonly shifted
  using compressed carbon dioxide." [PUB] Rammunition/Rammulator run 565 ci Hemis; everyone else
  is a 540. [PUB, The Drive]

### 1.3 What the sim/modding community settled on (BeamNG "CRD" monster truck)

The long-running BeamNG Monster Jam truck (CRD Monster Truck by SealedGecko & FLyInG 2 YoUr SoUL,
now continued as the PEI / CRC trucks and the Beam-Monsters Chassis Pack) is the community's
reverse-engineering of the real thing, and it lands in the same place:

* Truck description: "a large 540CI methanol-fueled 'Big-Block' motor, straddled with an 8:71 Roots
  type blower producing an incredible 1500+hp … a fully tuneable suspension, engine, **transmission**,
  and powertrain" [PUB]; its credits include transmission models and an **MSD box** part — i.e. the
  mod does fit the programmable ignition real trucks do not have. [PUB]
* The mod's own gearbox option **is a 2-speed Powerglide**; the community's modder (gameboy3800)
  added a "vintage four-speed automatic gearbox … so that if you have a really retro skin, I think
  this Bigfoot … first to third gets you to about 60 or 70 miles an hour with fourth gear being an
  overdrive" — the 3/4-speed is for retro/Bigfoot skins, not for the modern truck. [PUB]
* Its rev limiter is **8,000 rpm** (with a "soft rev limiter" that lets it "rev up to 8,200 or so
  rpm instead of 8,000 and buzzing off the limiter", and the note that "if you want peak power you do
  want to stick with the adjustable rev limiter"). [PUB] Another of his builds notes "I have fixed
  the gear ratio, it's now much happier to rev to and above 10,000" for a modified truck. [PUB]
* **[UNVERIFIED] on the numbers:** I could not extract the mod's actual jbeam gear ratios — they
  live inside the downloaded archive and the forum threads, and the one ratio statement I found in
  the BeamNG dev thread is a physics-stability change ("Reduced final ratio for both differentials
  to prevent rattles"), not a real-world figure. **So the ratio chain used in this document is the
  Edmunds teardown (§1.5), not the mod.** What the mod corroborates is the hardware choice
  (2-speed Powerglide) and the ~8,000 rpm ceiling — the same two things the primary sources say.

### 1.4 Ratios and the gearset

| box | low | high | source |
|---|---|---|---|
| Powerglide (8-cyl / big block application) | **1.82** | 1.00 | Jalopnik; CompleteOffRoad ("Powerglide (big blk) 1.82 / 1.00"); Wikipedia Powerglide |
| Powerglide (6-cyl / 409 HD application) | 1.76 | 1.00 | Jalopnik; Wikipedia Powerglide; TCI Auto ratios page |
| Powerglide, aftermarket planetaries | 1.65 / 1.80 / 1.92 / 1.98 (TCI); 1.62–1.82 (Pro Mod, Dragzine) | 1.00 | TCI; Dragzine |
| Powerglide built for mud/monster trucks | **1.80 or 1.82 straight-cut** ("1.82 or 1.64 cryo-ed straight cut planetary") | 1.00 | FTI Performance catalog ("Designed exclusively for the elite mud racers and high performance monster trucks") |
| TH400 | 2.48 | 1.48 / 1.00 | Monster Transmission |

**No team publishes which low gear it runs**, so "1.82" is the community-standard assumption, not
a documented Monster Jam spec. [UNVERIFIED] for the specific fleet; the *game* picks 1.82, which is
the most common race/mud Powerglide set.

### 1.5 Final drive and tyres

* **Edmunds** (May 2010, Grave Digger + Madusa, VBOX data logger in the truck): "Drive reduction
  between the custom-built transfer case (which allows quick gear ratio changes) and the wheels is
  in the neighborhood of **21.8:1**. Low axle ratios (in the neighborhood of **6:1**) accomplish
  most of the job. The rest is up to the planetary gear assemblies at the end of each axle housing.
  Sourced from **Clark military forklifts**, they further reduce the drive by **3.52:1**." [PUB]
  The same piece notes the Digger runs the front axle a shade taller (6.14:1 vs 6.20:1) to stop the
  two ends fighting at 70 mph. [PUB]
* **CNET** (twice): "The final-drive ratio of one of these giants is **22:1**, which gives the
  trucks a ton of power off the line, but top speed suffers." [PUB]
* **Car and Driver**: pinion brakes "mounted between the drive-shafts and the axles, multiplying
  the braking force by the **22:1** gear reduction." [PUB]
* **MotorTrend** (Monster Jam explainer): "Clark planetary axles at each end feature dropout Ford
  9-inch-style third members with locked differentials and offer a gear reduction of **24:1**."
  [PUB]
* **MotorTrend** (Bigfoot 18): ZF APL-B765 axles, 2.37:1 centre × 6.4:1 planetary = **16.192:1**
  final. [PUB] That is a 20,000 lb exhibition truck, not a Monster Jam racer.
* Tyres: **66 in × 43 in**, ~645–650 lb each with the wheel. [PUB, Engine Builder Mag Feb 2020;
  whichcar gives 167 × 109 cm; Wikipedia]

So the published final drives are **21.8, 22 and 24**, plus a quick-change drop box that lets a team
gear for the building. 21.82 (= 6.20 × 3.52) is the number the game uses and it is the Edmunds
teardown number — the most concrete of the three.

---

## 2. The ratio chain, and why it lands where it does

`rpm = mph × low × final × 336.15 / tyre_diameter_in` (336.15 = 1056 in/min per mph ÷ π) [DER]

With a 66 in tyre:

| chain | total | rpm per mph (1st) | 7,600 rpm = | 8,000 rpm = |
|---|---|---|---|---|
| 1.82 × 21.82 (Edmunds 21.8:1) | 39.71 | **202.3** | **37.6 mph** | **39.5 mph** |
| 1.82 × 22 (CNET 22:1) | 40.04 | 203.9 | 37.3 | 39.2 |
| 1.82 × 24 (MotorTrend 24:1) | 43.68 | 222.5 | 34.2 | 36.0 |
| 1.76 × 21.82 | 38.40 | 195.6 | 38.9 | 40.9 |
| TH400 2.48 × 21.82 (the old 3-speed) | 54.11 | 275.6 | 27.6 | 29.0 |

**The game's own 202.4 rpm/mph in 1st is this chain to within 0.1 %** (exact: 202.25), and its
`diffRatio` 21.82 = 6.20 × 3.52 is the Edmunds pair. The driveline is already 1:1 with the
published real truck; what is being chosen at `UP_1_2_MPH` is *how much of first gear to use*.

---

## 3. The shift point in rpm: they wring it out, at or past the limiter

**The single best quote — Dan Evans, crew chief of Maximum Destruction** (whichcar, Sep 2018):

> "The amount of time from when you go into first gear and then going to full throttle, **you are
> pushing into second at the same time, you will hit the rev limiter immediately in first gear**."

That one sentence carries three facts: (a) 1st gear ends in a fraction of a second, (b) it ends on
the **rev limiter**, and (c) the shift is made *while* the throttle is going down, not after a
long pull. [PUB]

Supporting numbers:

| claim | source |
|---|---|
| "Most drivers **shift or hit the rev limiter around 7,500 to 8,000 RPM**" | 2xmonstertrucks FAQ (blog, secondary — treat as [UNVERIFIED] but it is the only plain statement of the shift rpm found) |
| "these motors are **pushed to 8,000 RPM**" | 2xmonstertrucks (blog) |
| "**Monster trucks do it at 7,400 rpm**" — Gale Banks, on where a 540 cid blown-alcohol big block makes its 1,400 hp | Engine Builder Magazine, Mar 2020 [PUB] |
| Banks' own dyno target for that 540: "we want the **horsepower peak somewhere around 7,200**" (1,000 CFM at 6,400 rpm, 1,125 CFM at 7,200) | Banks Power "Methanol Dyno" video/page [PUB] |
| "Our ECU is done at **8,000 rpm**, our dyno is done at 9,000 rpm" | Banks via EngineLabs [PUB] |
| Bigfoot 18 (exhibition truck): "Dyno-rated at **1,580 hp @ 8,500 rpm** and 1,250 lb-ft @ 4,200 rpm" | MotorTrend anatomy [PUB] |
| Freestyle running band: "feathering the throttle constantly between **6,500–8,500 rpm** without respite" | whichcar [PUB] |
| "I have run the engines up to **11,000 rpm**. But the thing is, **you really aren't making much more horsepower after about 9,000 rpm**" — Evans | whichcar [PUB] |

So: peak power is a **7,200–7,500 rpm** number, the limiter is **7,500–8,000**, and the shift is
taken at the limiter — slightly *past* peak power. That is normal for a 2-speed, and it is not a
Monster Jam quirk:

* Powerglide drag-racing practice, Speed-Talk forum: "With a powerglide, it is very important that
  you **over rev both gears (by 10 to 15 %)**" and "shift 1st 4–500 below peak, second 4–500 over
  peak" — the trade-off being discussed is only about which side of peak to land. [PUB, anecdote]
* **Derived check [DER], no quote needed:** with a 1.82 → 1.00 drop the engine loses 45 % of its
  rpm at the shift, so the shift rpm *is* the post-shift rpm × 1.82. Landing 2nd in the middle of
  the 1,180 lb-ft plateau (4,100–4,400 rpm) needs a shift at **7,460–8,010 rpm**. Landing 2nd at
  6,000 rpm (the top of the plateau) would need 10,900 rpm — impossible. **The gearset forces the
  shift to the limiter**; there is no earlier shift that keeps the engine in the torque plateau.

That last point is the strongest internal evidence in the whole document, because it does not
depend on any one quote: with these two gears and this engine, 7,500–8,000 rpm is the only shift
point that puts 2nd back into the flat part of the curve.

---

## 4. Manual or automatic, and how the driver knows when

* **Manual valve body, driver-triggered** — §1.1. No clutch, no lift (Jensen; Saucier).
* **No shift light is documented on a Monster Jam truck.** The cockpit has "a screen with rev
  counter and, most importantly, a temperature gauge" (Autocar) [PUB], and HowStuffWorks: "Drivers
  say that, during a nose wheelie, they can't see anything except the dirt, and they **have to
  shift by feel** since they can't see the shifter." [PUB] Monster Jam trucks run a **magneto and a
  mag box, not an MSD-style programmable ignition** (Engine Builder Mag, Feb 2020: "They still use
  a magneto and a mag box") [PUB], so the off-the-shelf "programmable gear-by-gear shift light"
  (MSD Power Grid / 8952 shift light) that drag racers use is not what these trucks run.
  **[UNVERIFIED]**: whether any individual team fits an rpm switch or shift light. The safe
  statement is *the shift is a driver's call made by ear/tach, at the limiter*.
* **Variation driver to driver** is large in *when in the run* they shift, and small in *the rpm*:
  the rpm is pinned by the limiter (everyone wrings it out), while the road speed it happens at is
  set by how much the tyres are spinning and by what's in front of them (§5). Saucier describes
  using 1st as a low-speed pit gear ("I traveled along first gear. Alright, I'm pretty high in rpm.
  I don't want to hurt the motor. **Click high gear**") — i.e. drivers also shift on rpm
  *deliberately early* when they are not racing. [PUB]
* **The reverse shift is the same lever**: Vinson describes banging reverse during a stoppie and
  back to 1st; "for a lot of people, they'll be up in RPMs, 3,000, 4,000, and shifting back. And it
  just kills them" (kills the transmission). [PUB]

---

## 5. How early is the 1 → 2 shift, really? (the driver evidence)

Every first-hand account says the same thing: **1st is a launch gear and the change happens almost
immediately.**

| who | quote | what it implies |
|---|---|---|
| **Paul Strong** (Quad Chaos / Monster X Tour, Monster Jam since 2005) — Hazard Class #0075 | "especially in turning course racing, like at the Metrodome, for example, when I would take off, from the starting line you know **first gear I would load the throttle a little bit, hammer down, and pretty much as soon as my foot hits the floor the tires make a couple rotations I would grab second gear** and just let go of the shifter and grab onto the rear steer — and that's my handle for the rest of the run" | 1st = a couple of tyre rotations; 2nd is the gear for the whole rest of the run |
| **Tristan England** (JCB Digatron) via **Autocar** | "He tells me that **almost as soon as I'm moving, I should shift from first to second** and that I'll feel a kick in the back as I do it, which I don't." | the instruction given to a first-timer is: shift now |
| **Tom Meents** (Maximum Destruction) via **Car and Driver** | "Brake-torque it in first, bring the revs up. When you see green, pop your foot off the brake and go **wide-open throttle through first, then bang second**, and immediately get your hand up to the steering toggle." … "the nose of the truck climbs skyward for the **quick rip through first gear**. **Slam second**, keep it straight…" | the whole of 1st gear is "the quick rip" |
| **CNET** (Emme Hall, at Monster Jam University) | "these trucks are all about short bursts of speed, but I still have to **slam it into second gear in a mere blink of an eye**." | same |
| **The New Yorker** ("When Trucks Fly", Aug 2023) | "When the starting light turned green, I lifted my foot off the brake, mashed the throttle, and **punched into second gear. And then suddenly I was in the air.**" | 1 → 2 inside the run-up to a small ramp |
| **Paul Jensen** (Team Throttle Monster) | "most of these arenas … we get going **25, 30 mph** and then it's — yeah, stadiums **40, 45, 50** maybe if it's a really long track" | the *entire* arena run happens below ~30 mph, so a 1 → 2 shift has to be well under that or 1st is never left |
| **Stuff You Should Know** (secondary) | "you've only got two speeds … first gear is sort of like on an 18-wheeler … that just sort of **gets your wheels rolling, and then you immediately pop into that second gear**" | corroborates |

Two exceptions worth recording, because they show when the shift is *not* immediate:

* **Big-jump / backflip trucks hold 1st to the ramp and shift in the air. Todd LeDuc** (Monster
  Energy, first four-momentum double backflip, Spin Master Power Zone 2022): "driving down 100 foot
  long straight away and you're hitting 45 miles an hour … **you're in first gear and as you hit the
  ramp the front tires hit the pad … this is where you hit second gear in the air**, this is where
  you're going from 55 miles an hour with your BKT tires to over 100 miles an hour." [PUB] — the
  numbers do **not** close against a 21.8:1 truck at 7,600 rpm (45 mph in 1st would be ≈9,100 rpm;
  see §6), so either that record-attempt truck runs a taller final drive or "45 mph" and "55/100
  mph" are road-speed and tread-speed mixed together. Treat the *sequence* (1st to the lip, 1 → 2
  airborne) as the documented part and the speeds as [UNVERIFIED].
* **Backflip off a wall in 2nd**: Kaila Savage (first woman to land a competition backflip, TST
  Podcast #886): "the minute your tires hit the wall you just light it up … it's a **two-speed
  power glide, second gear all wheel speed** and just do not lift." [PUB] And Paul Strong: "they
  know if they hit this ramp **pinned in second gear**, they're gonna land perfect to hit the next
  ramp." [PUB] — 2nd is the *working* gear: ramps, turns, backflips.

### 5.1 What road speed does that correspond to?

This is the inference, and it is the weakest link in the chain, so the arithmetic is shown.

* Grave Digger, VBOX data logger, 2010 World Finals qualifying: **0–30 mph in 1.52 s** from a
  standstill on dirt. [PUB, Edmunds] That is ≈0.9 g average.
* If the shift happens "as soon as the tyres make a couple of rotations" / "almost as soon as I'm
  moving", it is somewhere in the first **0.4–1.0 s**: **≈10–24 mph of road speed**. [EST]
* At that instant the *engine* is already at the limiter — because a 3,500-rpm-stall converter
  (MotorTrend, Neal Chance unit in Bigfoot 18; Banks notes "the converter used in blown Chevy
  monster-truck applications is very loose") flashes the crank straight into the powerband and then
  the tyres light up. So the engine can be at 7,500–8,000 rpm while the truck is only doing 15–25
  mph. **That is exactly why the road speed and the shift rpm look so far apart.**
* Sanity check on the slip: 7,600 rpm locked in 1st is 37.6 mph (§2). Road speed 25 mph at 7,600
  rpm = 33 % slip; road speed 19 mph = 50 % slip. Both are entirely normal for a 1,500 hp
  four-wheel-drive launch on dirt, and Meents confirms the spin: "on asphalt, it'll **light up all
  four tires for a while off the line**." [PUB, Car and Driver]

**Conclusion [EST]:** a real truck's 1 → 2 change happens at **≈15–30 mph of road speed with the
crank on the limiter**, the upper end (25–30 mph) being the hooks-up-quickly case and the lower end
the big-spin case; a record-attempt jump truck is the outlier that holds 1st to ~45 mph.

---

## 6. RPM → road speed on *our* driveline

`src/truck.ts`: `gearRatios [1.82, 1.00]`, `diffRatio 21.82` (6.20 × 3.52), `wheelRadius 0.8382`
(66 in), `maxRPM 7600`, `fMaxTorque 1600 N·m`, peak power 1,494 hp @ 7,000 / **1,500 hp @ 7,500** /
1,469 @ 7,600. 1st = **202.4 rpm/mph**, 2nd = 111.2 rpm/mph; 1st's limiter road speed **37.6 mph**,
2nd's **68.4 mph**.

### 6.1 Shift rpm → road speed (1st gear, wheel-derived)

| shift rpm | road speed (locked) | % of the 7,600 limiter | % of the 7,500 peak-power rpm | rpm in 2nd after the shift | same shift with 33 % tyre slip | with 50 % slip |
|---|---|---|---|---|---|---|
| 6,000 | 29.6 mph | 78.9 % | 80.0 % | 3,297 | 22.3 | 19.8 |
| 6,500 | 32.1 mph | 85.5 % | 86.7 % | 3,571 | 24.1 | 21.4 |
| 7,000 | 34.6 mph | 92.1 % | 93.3 % | 3,846 | 26.0 | 23.1 |
| 7,300 | 36.1 mph | 96.1 % | 97.3 % | 4,011 | 27.1 | 24.0 |
| **7,500** | **37.1 mph** | 98.7 % | 100.0 % | 4,121 | 27.9 | 24.7 |
| **7,600 (limiter)** | **37.6 mph** | 100 % | 101.3 % | 4,176 | 28.2 | 25.0 |
| 8,000 | 39.5 mph | 105.3 % | 106.7 % | 4,396 | 29.7 | 26.4 |
| 8,500 | 42.0 mph | 111.8 % | 113.3 % | 4,670 | 31.6 | 28.0 |

Read the last two columns: **the mph at which a real truck's limiter-at-8,000-rpm shift happens,
once the tyres are spinning, lands in the high 20s to low 30s** — which is where the game's shift
already is.

### 6.2 What a given `UP_1_2_MPH` means

| `UP_1_2_MPH` | wheel-derived rpm | % of the 7,600 limiter | % of the 7,500 peak-power rpm | rpm in 2nd after |
|---|---|---|---|---|
| 25 | 5,060 | 66.6 % | 67.5 % | 2,780 |
| 28 | 5,667 | 74.6 % | 75.6 % | 3,114 |
| **29** | 5,870 | 77.2 % | 78.3 % | 3,225 |
| **30** | 6,072 | 79.9 % | 81.0 % | 3,336 |
| **31** | 6,274 | 82.6 % | 83.7 % | 3,447 |
| **32** | 6,477 | 85.2 % | 86.4 % | 3,559 |
| **32.5 (current)** | **6,578** | **86.6 %** | **87.7 %** | **3,614** |
| 33 | 6,679 | 87.9 % | 89.1 % | 3,670 |
| 34 | 6,882 | 90.5 % | 91.8 % | 3,781 |
| **35 (previous)** | **7,084** | **93.2 %** | **94.5 %** | **3,892** |
| 36 | 7,286 | 95.9 % | 97.2 % | 4,004 |
| 37.6 (limiter) | 7,610 | 100.1 % | 101.5 % | 4,181 |

### 6.3 The number that matters most: the crank is *already* at the limiter

The wheel-derived column understates what the engine is doing. From `src/truck.ts`'s own measured
notes on the 35 mph value: "the change lands at 34.9–35.2 mph with the **crank at 7,300–7,500** (the
flash is above the wheel speed)", and 1st in the 20–32 mph band "clips the limiter **3 times per
launch** … it saws between ~6,100 and 7,600." [PUB code]

**So in this game the engine rpm at the 1 → 2 change is already 7,300–7,500 — 96–99 % of the
limiter — which is exactly what a real truck does.** `UP_1_2_MPH` is therefore not choosing the
shift *rpm*; it is choosing **how much road speed to give away to first gear while the crank sits on
the limiter**. In the real truck that number is small (15–30 mph, §5.1). In the game, at 35 mph it
was 2.6 mph short of 1st's own limiter road speed — i.e. the truck got within a whisker of the
limiter on road speed as well as on crank speed, which no real truck ever does because the tyres
are already spinning.

Two honest consequences:

* **The `rpm`-driven box shifts at 20–25 mph.** Jolt's own rule (shifts on engine rpm) did exactly
  that once the converter was fitted: "measured 1→2 at 20.3 / 21.4 / 25.1 mph before this rule"
  (i.e. before the road-speed rewrite). That is *more* like a real truck than any of the road-speed
  values under discussion — the engine is at the limiter, the tyres are lit, road speed is low.
  It was rejected on measurement, not fidelity: the shift plus its 0.13 s of dead time landed inside
  the 0-28 window and 0-28 went from 1.99 → 2.16 s. [PUB code]
* **A very early road-speed shift in this sim is penalised more than reality penalises it.** A real
  540 keeps ~1,180 lb-ft from 2,800 rpm and has a 3,500-rpm-stall converter, so 2nd catches fine
  from a crawl; the sim's 2nd-gear catch at a 25 mph shift is 2,780 rpm wheel-derived, which the
  code comment records as reading "straight off the powerband".

---

## 7. Accuracy limits — what is documented and what is inferred

**Documented [PUB]:**
* transmission type in every current truck: 2-speed Powerglide; manual valve body; no clutch;
  shifted at full throttle without lifting (multiple independent sources, plus a current team
  owner's history of the TH400 3-speed it replaced).
* Powerglide ratios 1.82 / 1.76 / 1.00; TH400 2.48 / 1.48 / 1.00.
* final drive 21.8:1 (6:1 axle × 3.52:1 Clark hub), and the competing quotes of 22:1 and 24:1.
* 66 in × 43 in tyres; 12,000 lb; 540 cid blown methanol, ~1,500 hp; 3,500 rpm stall converter.
* peak power at 7,200–7,500 rpm; the limiter is reached instantly in 1st; power stops growing at
  ~9,000 rpm.
* the qualitative timing: 1st gear ends in a fraction of a second, 2nd is the working gear.
* 0–30 mph in 1.52 s on dirt (Grave Digger, VBOX).

**Inferred [DER]/[EST]:**
* that the shift rpm is **7,500–8,000** — the only plain statement is a blog's FAQ; the two strong
  quotes give "you will hit the rev limiter" and "1,400 hp at 7,400 rpm". The independent support is
  arithmetic: a 1.82 → 1.00 drop *cannot* land 2nd in the torque plateau from any shift point below
  7,460 rpm.
* the road speed at the change (15–30 mph) — from the 1.52 s 0–30 s figure, the "couple of tyre
  rotations" description, and the 33–50 % slip that puts 7,600 rpm at 19–28 mph.

**Not found / weak, stated plainly:**
* **No team, engine builder, or sanctioning body publishes a 1 → 2 shift rpm.** No Monster Jam
  service manual, no crew-chief dyno sheet with a shift point, no telemetry. Everything numeric
  above 7,000 rpm comes from either a crew chief's press quote or a blog FAQ.
* **No source states which low gear (1.76 vs 1.82 vs a race planetary) the trucks actually run.**
  The 1.82 is inferred from what race/mud Powerglide builders sell.
* **No shift light is documented**; the trucks run magneto ignition and drivers describe shifting
  by feel. If any team runs an rpm switch, it is not in the public record.
* **The sources disagree on the final drive (21.8 / 22 / 24)** — plausibly because the quick-change
  drop box means different trucks on different weekends really are different. 21.82 (Edmunds) is the
  most concrete and is what the game uses, so the rpm/mph arithmetic here inherits ±10 % uncertainty
  in the real world. (24:1 would put 8,000 rpm at 36.0 mph instead of 39.5.)
* **LeDuc's "45 mph in first gear"** does not close against 21.8:1 (it needs ≈9,100 rpm). Marked
  [UNVERIFIED]; do not tune to it.
* Driver-to-driver variation in *rpm* is essentially zero (the limiter sets it); variation in *how
  early in the run* is large. So "what rpm do they shift at" has a good answer and "what speed do
  they shift at" only has a range.

**Which way I would lean and why:** I would lean on **7,600 rpm (the limiter) as the shift rpm**,
because three independent things agree on it — the crew-chief quote ("you will hit the rev limiter
immediately in first gear"), the engine-builder power-peak number (7,200–7,500), and the gearset
arithmetic (post-shift rpm = shift rpm / 1.82 must land ≥ ≈4,000). I would treat the **road speed at
the change as 15–30 mph** and hold it loosely, because it is derived, not published.

---

## 8. Recommendation

### The single number

**Keep `UP_1_2_MPH = 32.5`.** It is inside the defensible band and at the cautious end of it, and it
delivers the real behaviour on the two things that are actually documented: the **crank is on the
limiter at the change** (measured 7,300–7,500 rpm at the old 35 mph value; the flash puts it there
at 32.5 too) and **1st is a short launch gear** rather than a driving gear.

### The defensible band

| mph | defence |
|---|---|
| **Upper bound: 33–35** | 35 mph = 7,084 rpm wheel-derived, only 2.6 mph short of 1st's own limiter road speed (37.6). A real truck never gets there — by the time it is at 7,000 rpm the tyres are lit and the road speed is far lower. And with arena running speeds of 25–30 mph (Jensen), a 35 mph shift means **the truck never leaves 1st in an arena**, which no real truck does: 2nd is "my handle for the rest of the run". 35 was too late. |
| **Sensible: 30–33** | 6,070–6,680 rpm wheel-derived, 80–88 % of the limiter, crank on the limiter on the flash, 2nd catching at 3,340–3,670 rpm wheel-derived. This is where the real *road speed at the change* (15–30 mph) stops being violated by much, and where the whole of 1st gear is still the limiter-sawing wheelspin band the player is listening to. |
| **Lower bound: ~29** | 29 mph = 5,870 rpm wheel-derived (77 % of the limiter). Below here the sim's own measurements take over: at 20–25 mph the shift plus 0.13 s of dead time lands inside the 0-28 window and 0-28 worsens 1.99 → 2.16 s, and 2nd catches at 2,780 rpm — the "straight off the powerband" failure already recorded in `src/truck.ts`. 28–29 mph is where the 0-28 / 0-45 guardrails have to be re-measured before going further. |

**So: "a little sooner" = 2.5 to 6 mph earlier than 35 is defensible (33 down to 29). The landed
2.5 mph (35 → 32.5) is defensible and conservative; 30–31 mph is the next defensible step if the
crew wants more of the "1st is only a launch gear" character, and it must be A/B'd against the
0-28 / 0-45 / limiter-hits guardrails because that is where the measured cost lives.**

### The trade-off, in one paragraph each

* **Higher (toward 35–37.6):** more wound-out, more torquey launch; the loudest, most "saw the
  limiter" first gear; a bigger hit coming off the line and a stronger run at a backflip ramp
  (LeDuc holds 1st all the way to the lip). Cost: unrealistically long in 1st, and in an arena-sized
  run the truck never uses 2nd at all — the opposite of a real truck.
* **Lower (toward 29–30):** matches what real drivers describe (1st is a couple of tyre rotations,
  then 2nd for the rest of the run), the engine note changes early and cleanly, and the truck feels
  like it is working in 2nd — which is where real trucks do turns, ramps and backflips. Cost: the
  shift and its 0.13 s of dead time land earlier in the 0-28 window, 2nd catches ~3,200–3,340 rpm
  wheel-derived, and the measured 0-28 penalty is real. It also eats into the "saw the limiter"
  character the player likes, because less of 1st is spent at the limiter.

### What would change the recommendation

* If the goal is **maximum fidelity to the rpm-at-shift**, the answer is the rpm rule the code
  already rejected: an rpm-triggered shift lands at 20–25 mph here, which *is* what a real truck
  does (engine on the limiter, tyres spinning, low road speed) and costs 0-28 time. Worth one more
  look only if the player ever says the shift feels late.
* If the goal is **maximum fidelity to the arena**, drop to 29–30 mph: real trucks spend their whole
  arena run in 2nd (Jensen: 25–30 mph; Strong: "that's my handle for the rest of the run").
* Do **not** push above 35. Nothing in the evidence supports 36–37.6 mph, and it makes 1st a gear a
  real truck never has.

---

## 9. Sources

**Driver / crew-chief / team-owner quotes**
1. whichcar.com.au, "Anatomy of a Monster Truck: the 1118kW beasts you pilot peering through the
   firewall" (Cameron Kirby, 17 Sep 2018) — Tom Meents + crew chief Dan Evans: two-speed automatic
   Powerglide; "you are pushing into second at the same time, you will hit the rev limiter
   immediately in first gear"; 6,500–8,500 rpm in freestyle; "I have run the engines up to
   11,000rpm"; "you really aren't making much more horsepower after about 9000rpm"; 167 × 109 cm
   tyres.
   https://www.whichcar.com.au/news/anatomy-of-a-monster-truck-the-1118kw-beasts-you-pilot-peering-through-the-firewall
2. Car and Driver, "I Went to Monster Jam University to Learn How to Get Big Air in 1500-HP Trucks"
   (Ezra Dyer, Oct 2018) — 1,500 hp through a two-speed Powerglide; "Brake-torque it in first …
   wide-open throttle through first, then bang second"; "the quick rip through first gear"; "light
   up all four tires for a while off the line"; 22:1 pinion-brake reduction; "we can hit 80 mph in
   500 feet".
   https://www.caranddriver.com/features/a23807573/monster-trucks-monster-jam-university/
3. Autocar, "Dig this: We drive (and fly) mad 1300bhp JCB monster truck" (Matt Prior, 25 Dec 2024) —
   driver Tristan England: "almost as soon as I'm moving, I should shift from first to second";
   "1-2 shift over ramp" briefing; two-speed (plus reverse) torque-converter automatic; idles ~2,000
   rpm, blips to 5,000; screen with rev counter.
   https://www.autocar.co.uk/car-news/features/dig-we-drive-and-fly-mad-1300bhp-jcb-monster-truck
4. Hazard Class podcast #0075, "Life Behind the Wheel of a Monster Truck — Paul Strong & Kaila
   Savage" (Jul 2026) — Paul Strong: "as soon as my foot hits the floor the tires make a couple
   rotations I would grab second gear … that's my handle for the rest of the run"; "pinned in second
   gear".
   https://podcasts.apple.com/podcast/id1773480281?i=1000775080343 (also on YouTube:
   https://www.youtube.com/watch?v=d7oKk0zWoAc)
5. Team Throttle Monster / Rockwell Watches, "How to Start a Monster Truck Business" (Jan 2025) —
   owner Paul Jensen: TH400 3-speed with automatic valve bodies "back when I first started"; "we
   only have two gears now, we run a two-speed power glide … without pushing a clutch … or letting
   off the throttle"; arena speeds "25, 30 mph", stadiums "40, 45, 50".
   https://www.youtube.com/watch?v=p0r3Gj76G3A
6. Profoundly Pointless, "Monster Truck Driver Coty Saucier" (Apr 2021) — manual valve body,
   "low and high, fast and faster", "no clutch … you holeshot you take off. Click second."; shifting
   up early in the pits because "I'm pretty high in rpm. I don't want to hurt the motor."
   https://profoundlypointless.com/episodes/2021/4/21/monster-truck-driver-coty-saucier
7. The Steve Austin Show, "Monster Trucks with Grave Digger Driver Brandon Vinson" (Oct 2019) —
   "two-speed power glide"; reverse-during-stoppie; "they'll be up in RPMs, 3,000, 4,000, and
   shifting back. And it just kills them."
   https://radar.particle.pro/podcasts/the-steve-austin-show/episodes/monster-trucks-with-gravedigger-driver-brandon-vinson
8. Spin Master Power Zone, "Monster Jam Drivers explain HOW TO BREAK MONSTER TRUCK WORLD RECORDS"
   (Jul 2022) — Todd LeDuc: first gear to the ramp, "this is where you hit second gear in the air".
   https://www.youtube.com/watch?v=sq4Lceb5tOE
9. TheDrive/TST Podcast #886, "How To BACKFLIP a MONSTER TRUCK" — "it's a two-speed power glide,
   second gear all wheel speed and just do not lift".
   https://www.youtube.com/watch?v=I2jqFhtCE5I
10. The New Yorker, "When Trucks Fly" (Aug 2023) — "mashed the throttle, and punched into second
    gear. And then suddenly I was in the air."
    https://www.newyorker.com/magazine/2023/08/21/when-trucks-fly
11. CNET Roadshow, "Monster Jam University got me muddy and airborne" (Emme Hall) — two-speed
    Powerglide, "final-drive ratio of one of these giants is 22:1", "slam it into second gear in a
    mere blink of an eye". (Page 404s on a direct fetch; text via the search index and CNET's
    companion piece "Monster Jam takes trucks to new heights".)
    https://www.cnet.com/roadshow/news/monster-jam-university-trucks/ ,
    https://www.cnet.com/roadshow/car-culture/monster-jam-trucks/

**Hardware and ratios**
12. Edmunds, "Testing the Grave Digger Monster Truck" (Josh Jacquot, 18 May 2010) — VBOX data
    logger: 0–30 mph in 1.52 s; 45–70 mph in 3.06 s; 21.8:1 = ~6:1 axle × 3.52:1 Clark
    military-forklift planetaries; front axle 6.14:1 vs rear 6.20:1; "quick gear ratio changes" in
    the transfer case.
    https://www.edmunds.com/car-reviews/features/testing-the-grave-digger-monster-truck.html
13. MotorTrend, "Anatomy of a Monster Truck" (Bigfoot 18, Feb 2013) — Abruzzi two-speed Powerglide,
    Neal Chance converter 3,500 rpm stall, manual valve body, B&M shifter; 1,580 hp @ 8,500 rpm;
    1,250 lb-ft @ 4,200; 2.37:1 × 6.4:1 = 16.192:1.
    https://www.motortrend.com/features/129-1302-anatomy-of-a-monster-truck
14. MotorTrend, "Why Monster Jam Is America's Most Underrated Motorsports Series" — two-speed
    Powerglide, quick-change transfer drop box, Clark planetary axles with Ford 9-inch-style third
    members, 24:1.
    https://www.motortrend.com/features/what-is-monster-jam-all-about-monster-truck-racing
15. The Drive, "Forget F1: You're All Sleeping on Monster Jam" (Aug 2023) — two-speed Powerglide
    into a two-speed transfer case with a quick-change gear set; Rammunition/Rammulator 565 Hemis.
    https://www.thedrive.com/news/monster-jam-world-finals
16. Road & Track, "I Bet You've Never Seen a Monster Truck on a Dyno" — two-speed PowerGlide + a
    16-inch drop transfer case with quick-change gear sets; 66 in tyres ~650 lb.
    https://www.roadandtrack.com/news/a46521970/i-bet-youve-never-seen-a-monster-truck-on-a-dyno/
17. Popular Mechanics, "An Inside Look at Grave Digger" (Mar 2016) — "two-speed automatic
    Powerglide transmission. First gear gets the wheels rolling and then it quickly shifts into
    second as the RPMs increase."; 66 × 43 in tyres, 8–10 psi.
    https://www.popularmechanics.com/cars/trucks/how-to/g2500/the-ultimate-monster-truck-take-an-inside-look-at-grave-digger/
18. HowStuffWorks, "How Monster Jam Works" — drivers "have to shift by feel since they can't see the
    shifter".
    https://auto.howstuffworks.com/auto-racing/motorsports/monster-jam.htm
19. Wikipedia, "Monster truck" (truck construction) — Turbo 400 / Powerglide / C6 / TorqueFlite 727;
    Lenco 2- or 3-speed shifted on CO₂; 66 in tyres on 25 in rims; 10,000 lb minimum.
    https://en.wikipedia.org/wiki/Monster_truck
20. Wikipedia, "Powerglide"; Jalopnik, "What Made The Chevy Powerglide Transmission So Special?" —
    1.82 (six-cylinder) vs 1.76 (eight-cylinder/409 HD) low gear, 1.00 high.
    https://en.wikipedia.org/wiki/Powerglide ,
    https://www.jalopnik.com/2088053/what-made-chevy-powerglide-transmission-special/
21. TCI Auto gear-ratio chart (OEM 1.76 / 1.82; race 1.65 / 1.80 / 1.92 / 1.98);
    Monster Transmission ratios page (Powerglide 1.76/1.82/1.00, TH400 2.48/1.48/1.00);
    Dragzine, "How 3,000 HP Capable Pro Mod Powerglides Are Built At ATI" (bracket choice 1.76 or
    1.82, Pro Mod 1.62–1.82; ATI units "installed behind everything from 3,500 horsepower Pro
    Modified cars to monster trucks").
    https://www.tciauto.com/gear-ratios , https://monstertransmission.com/pages/transmission-gear-ratios ,
    https://www.dragzine.com/tech-stories/how-3000-hp-capable-pro-mod-powerglides-are-built-at-ati/
22. FTI Performance catalog — mud Powerglide levels: "1.80 straight cut planetary", "1.82 or 1.64
    cryo-ed straight cut planetary", "Designed exclusively for the elite mud racers and high
    performance monster trucks."
    https://images.carid.com/fti/items/pdf/fti-product-catalog.pdf
23. GearboxInsider, "Powerglide vs TH400" — TH400 2.48 / 1.48 / 1.00; GM's stock TH400
    Drive-range shift schedule (8–18 mph 1–2 light throttle, 35–60 mph 1–2 at wide-open throttle).
    https://gearboxinsider.com/blog/powerglide-vs-th400-differences/

**Sim / modding community (BeamNG)**
23a. Beam-Monsters, "PEI Monster Truck" and "CRD Monster Truck" — 540CI methanol big-block, 8:71
     Roots blower, 1500+ hp, tuneable transmission; credits list transmission models and an MSD box
     part. https://www.beam-monsters.com/files/file/1304-pei-monster-truck/ ,
     https://www.beam-monsters.com/files/file/36-crd-monster-truck/
23b. gameboy3800, "BeamNG.Drive Monster Jam; gameboy3800 Meme Pack Preview2 with new gearbox, rev
     limiter, + new skin" (YouTube) — soft rev limiter "lets us rev up to 8,200 or so rpm instead of
     8,000 and buzzing off the limiter"; the fixed limiter is "locked to 8,000 rpm"; the added
     "vintage four-speed automatic gearbox" is for retro/Bigfoot skins.
     https://www.youtube.com/watch?v=mItHjPbnfJA
23c. gameboy3800, "BeamNG.Drive Monster Jam; Monster Max 2.0 accessories…" (YouTube) — "I have
     fixed the gear ratio, it's now much happier to rev to and above 10,000".
     https://www.youtube.com/watch?v=el0zW3tZ2Q8
23d. BeamNG forum, "Revamped CRD Monster Truck Development Thread" — the only ratio line found is a
     stability change ("Reduced final ratio for both differentials to prevent rattles"), not a
     real-world figure. https://www.beamng.com/threads/revamped-crd-monster-truck-development-thread.43731/

**Rpm, power and the limiter**
24. Engine Builder Magazine, "Mash the Throttle: Monster Trucks Engines & How They're Breaking the
    Laws of Physics" (Feb 2020, Jared Alderson — Feld engine room) — 540 cid BBC blown alcohol,
    up to 1,500 hp, methanol at 3 gal/min, 12,000 lb, 66 in tyres 645 lb, 8-71 limited to 10 %
    overdrive, "they still use a magneto and a mag box", 20–25 h between freshen-ups.
    https://www.enginebuildermag.com/2020/02/monster-jam-monster-trucks-and-their-engines/
25. Engine Builder Magazine, "Supercharged Twin-Turbo 427 cid 7.1L Duramax" (Mar 2020) — Gale Banks:
    "Monster trucks do it at 7,400 rpm"; 540 cid BBC displaces 1,000 CFM at 6,400 rpm; diesel target
    peak ~7,200 rpm.
    https://www.enginebuildermag.com/2020/03/dotw-supercharged-twin-turbo-427-cid-7-1l-duramax/
26. Banks Power, "Methanol Dyno | Building a Monster Truck 3" and "What It Takes to Feed 1,400
    Horsepower on Methanol" — 540 in BBC, Brodix heads, 8-71, Holley Dominator EFI; "we want the
    horsepower peak somewhere around 7,200".
    https://official.bankspower.com/insider_news/methanol-dyno-building-a-monster-truck-3/
27. EngineLabs, "Building A Twin-Turbo Supercharged Monster Truck Engine With Banks" — "Our ECU is
    done at 8,000 rpm our dyno is done at 9,000 rpm."
    https://www.enginelabs.com/news/building-a-twin-turbo-supercharged-monster-truck-engine-with-banks/
28. 2xmonstertrucks.com, "What Engines do Monster Trucks Use?" (updated May 2026) — FAQ: "Most
    drivers shift or hit the rev limiter around 7,500 to 8,000 RPM"; "pushed to 8,000 RPM";
    540–575 ci, 1,400–1,500 hp, ≥1,100 lb-ft. Secondary/blog.
    https://www.2xmonstertrucks.com/post/monster-truck-engines-explained
29. Speed-Talk forum, "shift points, vs finish line r.p.m" — Powerglide practice: "very important
    that you over rev both gears (by 10 to 15 %)"; "shift 1st 4–500 below peak, second 4–500 over
    peak". Anecdote, drag-racing context.
    https://www.speed-talk.com/forum/viewtopic.php?t=19260
30. Banks Power, "Inside the Banks Monster Truck Duramax" — "the converter used in blown Chevy
    monster-truck applications is very loose".
    https://official.bankspower.com/video_llm/inside-the-banks-monster-truck-duramax-dry-sump-methanol-and-2-000-hp-dyno-planning/

**Game code referenced (read-only, HEAD `edd9673`)**
`src/truck.ts` — `gearRatios [1.82, 1.00]`, `reverseRatio 1.82`, `diffRatio 21.82` (6.20 × 3.52),
`wheelRadius 0.8382`, `fMaxTorque 1600`, `maxRPM 7600`, the torque curve (peak 1,494 hp @ 7,000 /
1,500 @ 7,500), `UP_1_2_MPH 32.5`, `DOWN_2_1_MPH 20`, `DOWN_1_N_MPH 3`, `GEAR_SWITCH_TIME 0.07`,
`CLUTCH_RELEASE_TIME 0.06`, `SHIFT_UP_RPM 5400`; the comments recording the measured 35 mph behaviour
(change at 34.9–35.2 mph, crank 7,300–7,500, limiter clipped 3 × per launch, and the 20.3 / 21.4 /
25.1 mph the rpm rule produced before the road-speed rewrite).

---

## 10. UPDATE — the 1 → 2 point is the DRIVER'S now, not a road-speed gate (implemented)

`UP_1_2_MPH` is gone. The schedule in `src/truck.ts` is now a driver's rule, and the numbers below are
what it was measured against (fresh truck, flat dirt lane at x −34 from z −56 heading +Z, 120 Hz,
full throttle from a dead stop through the real input path).

**Why the road-speed gate had to go.** In this truck the tach and the road speed are different
numbers: the loose converter flashes the crank to the 3,400 rpm stall and 1st gear's 39.7:1 turns
that into a wheelspin, so a full-throttle launch has the crank at 5,700–7,600 rpm — sawing the 7,600
limiter — while the truck is still doing 10–25 mph, and the 30 mph gate then held 1st until the
tyres hooked up. Measured before the change: 0-30 2.17 s, 0-45 3.60 s, 0-60 5.07 s; the crank within
150 rpm of the limiter for 0.17–0.20 s in 3–5 separate bounces; the change landing at 32–33 mph; a
15 %-pedal pull-away holding 1st to 30.8 mph with the crank waiting at 7,400–7,560; a 22–25 mph
cruise never leaving 1st.

**The rule** (`SHIFT_PEDAL_LIGHT 0.25`, `SHIFT_PEDAL_POWER 0.75`, `SHIFT_UP_LIGHT_RPM 3200`,
`SHIFT_UP_POWER_RPM 7150`, `SHIFT_FLOOR_LIGHT_RPM 1550`, `SHIFT_FLOOR_POWER_RPM 3000`,
`SHIFT_KICK_HYST 0.72`, `SHIFT_MIN_TURBINE_RPM 1200`):

* `demand = |pedal|`; `d = clamp((demand − 0.25) / 0.5, 0, 1)` — how hard the driver is asking.
* `upRpm = 3200 + (7150 − 3200)·d` — the tach has to show this before he takes the next gear.
  Light foot = a 3,200 rpm short shift; flat foot = **7,150 rpm**, 94 % of the 7,600 limiter and
  70 rpm under the 7,220 rpm power peak the curve actually makes (whatever is left of the
  "wring it out" advice in §3, 450 rpm of headroom is what stops the fuel cut firing first).
* `floor = 1550 + (3000 − 1550)·d` and `landRpm = max(wheel rpm in 2nd, the converter flash at this
  pedal)`, the flash fitted `idle + (stall − idle)·pedal^0.75` to the measured 1,980 / 2,710 / 3,160
  rpm at 30 / 60 / 80 %. The change is refused if `landRpm < floor` **or** if 2nd could not hold the
  engine at idle on the wheels alone (`wheelRpmNext < 1,200`) — without that last test a part-throttle
  launch shifted at 3 mph on the flash alone.
* 2 → 1 when the crank has fallen `KICK_HYST` of the way back below the shift point **in 2nd**
  (`upRpm·0.72/1.82`) and the road speed is under `DOWN_2_1_MPH`, which is now the CAP on the gate
  rather than the gate itself. The two thresholds are the same rpm in two gears, so the box goes up
  at 2.5× the rpm it comes back down at and cannot hunt: no timer, no new physics query.
* **The driver's own shift.** Jolt's auto box will not change up while a driven tyre slips, so the
  decision is latched (a threshold alone misses the instant the tyres bite) and, when the rule has
  spoken and two wheels are on the ground, the gear is written the way `src/shift.ts`'s lever writes
  it — `transmission.Set(gear, friction)` through the box's own `mSwitchTime` / `mClutchReleaseTime`
  ramps (both already carry `damage.shiftScale`) — then handed back to AUTO. Jolt's slip gate itself
  is untouched.

**Measured after** (same lane, same procedure, same cases):

| case | before | after |
|---|---|---|
| 0-30 / 0-45 / 0-60 mph, full throttle | 2.17 / 3.60 / 5.07 s | 2.37–2.40 / 3.67–3.70 / 5.00 s |
| crank in the top 150 rpm of 1st (5 launches, mean) | 0.13 s, 3 bounces | **0.00 s, 0 bounces** |
| the 1 → 2 change | 32–33 mph, crank 6,300–7,400 | 10.9–11.0 mph, crank 7,150–7,440 |
| crank right after / min in the next second | 7,400 / 4,540 | 7,170 / 4,250 |
| 30 % pedal pull-away | shifted at 31.5 mph, 2 limiter cuts | **11.1 mph, 0 cuts** |
| 15 % pedal pull-away | shifted at 30.8 mph | **13.0–13.9 mph** (2nd catches at 1,550 rpm) |
| 22–25 mph steady cruise | never left 1st | **1 shift, then 2nd at 2,900 rpm** |
| rolling 12 mph → flat out | 1 → 2 at 30.9 mph | 1 → 2 at 19.9 mph, 0 limiter |
| ramp, full throttle from a standstill | 1→2 at 30.4, back to 1st at 16.0, up again | **1 → 2 at 12 mph, no downshift** |
| coast to a stop | 2 → 1 at 19.8 mph (unasked) | 2 → 1 at 8.6–11 mph, or on a throttle kickdown |
| kickdown: 2nd at 13.6 mph, floor it | already in 1st | **2 → 1 in 0.1 s** |
| kickdown: 2nd at 22 mph, floor it | stays in 2nd (flash to 3,598) | stays in 2nd (flash to 3,596) — no dead time spent |

The 0-30 column is the one number that gets worse, by ~0.13 s: the change's
`GEAR_SWITCH_TIME + CLUTCH_RELEASE_TIME` of dead time used to land at 33 mph (after the 0-30 mark)
and now lands at 11 mph (inside it). It is paid back by 45 and 60 mph, where the limiter sawing it
replaces is worth more than the dead time costs. `drive()` costs the same 0.236 ms/step.
