# Monster Jam RACING rules: the real start lights, the missed-obstacle penalty, and what to implement

Research + spec only. **No source file was touched for this document** — no `src/`, no
`public/assets/`, no `tools/`, no other doc. One new file: this one.

Every claim below carries a confidence tag:

* **CONFIRMED** — a primary source: Monster Jam's own site/glossary/results, Feld Entertainment
  staff on the record, or Monster Jam's own broadcast feed saying the rule out loud.
* **REPORTED** — a secondary source: press coverage, an eyewitness account, a wiki, another
  sanctioning body's rulebook. Named, with the URL.
* **UNCLEAR** — could not be established. Stated plainly; where a number was still needed, the
  reasoning for the number chosen is in the row.

Two things are deliberately **not** treated as Monster Jam rules and are flagged wherever they
appear: the **NR/CTPA** and **RCMTRS/NorCal/Bigfoot-TriggerKing** rulebooks are
**radio-control** monster-truck rulebooks. They are useful because they copy the full-scale
language, but their penalty numbers (1 s, +2 s, "time disallowed") are not Monster Jam's. The
full-scale number is **5 seconds**.

Code references are read-only, read at `HEAD` of `src/racing.ts`, `src/raceHud.ts`,
`src/game.ts`, `src/main.ts`, `tools/build_race_lanes.py` and the 15
`public/assets/tracks/*/racing.json`. Names are quoted rather than line numbers, because a
sibling agent is editing the end-of-heat flow in `src/racing.ts` right now.

---

## 0. Summary table

| question | the real answer | how solid |
|---|---|---|
| is there a 3-2-1 countdown? | **No.** The start is a **light sequence**, never a number | **CONFIRMED** (Feld's lighting ops manager + every broadcast) |
| what are the lights? | **Yellow #1** = start your engines · **Yellow #2** = you are on the starting line (staged) · **Green** = go | **CONFIRMED** (Feld Entertainment, Senior Manager of Lighting Operations, on the record) |
| anything else on the tree? | **Red** = nobody may fire · **purple / blank** = re-stage · the green tree is the go | **REPORTED** (Monster Jam's own event feeds, ~12 events) |
| who trips the staging light? | a **track official in the stands** presses a remote, a relay fires the yellow | **CONFIRMED** (Feld) |
| red light / jumping the start | **DISQUALIFICATION** — not a time penalty | **CONFIRMED** (monsterjam.com glossary) + **REPORTED** (two independent accounts of the same World Finals final) |
| how is a red light actually caused? | in the famous case, the truck **rolled back out of the staging beam** | **REPORTED** (the driver, on Monster Jam's own podcast) |
| reaction time | Monster Jam publishes **none** | **UNCLEAR** — defensible number picked in §3, reasoning shown |
| lane choice | **fastest qualifier / fastest time of the two advancing trucks** picks the lane; the left/blue lane is often genuinely faster | **CONFIRMED** (monsterjam.com news) + **REPORTED** (broadcast, Monster Jam's own podcast) |
| **penalty for a missed ramp** | **5 SECONDS**, once per offence | **CONFIRMED** (Monster Jam's own broadcast feed, ~12 events, 2022–2026) |
| what exactly must happen on the ramp | **both FRONT tyres up the face, inside the two white lines** | **CONFIRMED** (same) |
| can penalties stack? | yes — "you could be assessed **10 seconds** worth of penalties out here" | **REPORTED** (broadcast) |
| barrier / prop contact | **brushing = no penalty**; knocking it out of its perimeter **or running over it** = **5 s** | **REPORTED** (broadcast, 4 events) |
| driving out of the race lane | **5 s**, once per offence | **REPORTED** (broadcast) |
| impeding the other truck's lane | **RII shut-off** — the truck is killed, run over | **REPORTED** (broadcast) + RII is **CONFIRMED** (monsterjam.com) |
| all-four-wheels rule? | **There is no all-four-wheels rule.** It is the **two front tyres** | **CONFIRMED** |
| rollover in racing | out — disqualified / DNF; the other truck takes the win | **REPORTED** (MotorTrend; Monster Jam's own results pages carry DNF) |
| does the other truck still have to finish? | **UNCLEAR** for Monster Jam. Practically: the truck still running gets the win | **UNCLEAR** |
| winner | the **lower PENALISED time**, not first across the line | **REPORTED** (broadcast, consistent) |
| timing resolution | **1/1000 s** | **REPORTED** (broadcast) |
| ties | no published tie rule | **UNCLEAR** |
| bracket | 8-truck random-draw bracket (fastest four advance) in the arena; 12-truck with 2–4 **byes** in the stadium; 24–32 at World Finals; qualifying sets the seeds | **CONFIRMED** (monsterjam.com results + 101) |
| fastest loser | a winner who cannot return is replaced by the **fastest loser** of that round | **CONFIRMED** (monsterjam.com World Finals history) |
| re-runs | a **timing / light FAULT** re-runs a race; a driver error does not | **REPORTED** |
| flags? | Monster Jam does not signal with flags — the **light tree and the RII** are the signals | **REPORTED** / **CONFIRMED** for the lights |

---

## 1. THE START — what a real Monster Jam race start actually is

### 1.1 There is no countdown. There is a traffic-light tree.

The single best source is a Feld Entertainment staff statement, republished by USITT — the
United States Institute for Theatre Technology — about the lighting control system Feld
installed for Monster Jam (Visual Productions CueCore3 + Kiosc). Chuck Weber, **Senior Manager
of Lighting Operations for Feld Entertainment**, on the record:

> "For years, Monster Jam drivers relied on a simple three-light system to signal race starts and
> stops. … The original system basically worked like a traffic light. **The first yellow light
> tells the drivers to start their engines, and a second yellow tells them they've reached the
> starting line**, because from inside the Monster Jam trucks it's hard to see where that line
> actually is. **Then, a green light signals the start of the race.**"
> — <https://www.usitt.org/news/visual-productions-cuecore3-and-kiosc-app-power-lighting-control-for-feld-entertainments-monster-jam> **[CONFIRMED]**

Two more facts from the same source, both load-bearing for a game:

> "**Each Monster Jam truck has track officials watching from the stands. They press a remote
> trigger that activates a relay** tied into the CueCore3 inputs, **which fires the yellow light
> that tells the driver they're at the starting line.**"
> **[CONFIRMED]**

> "If a truck rolls over and we need equipment and technicians on the field, **the lighting
> system can indicate that recovery is happening, so drivers know to stay put.**"
> **[CONFIRMED]**

So the tree is not decoration. It is the drivers' only forward-facing instruction, and it says
exactly three things in order: **fire → you are on the line → go.**

### 1.2 The state machine, as Monster Jam's own event feed calls it

Monster Jam's official full-event YouTube feeds walk the commentary through the lights before
every race, and the wording is stable across at least twelve events and four years. The states,
in order:

| state | what the announcer says | confidence |
|---|---|---|
| **red** | "they are on red. That means that **none of our drivers would be able to fire their engines**" (Glasgow Ramped Up, Sep 2024) | REPORTED |
| **one outside yellow** | "the **outside yellow lights means our drivers need to fire their engines and head to the starting line**" (San Antonio Jan 2025, Foxborough Jul 2026) | REPORTED |
| **two yellow** | "when you see those **two yellow lights, that means they're staged** and ready to go and then we will see that green light" (Glasgow; Foxborough; WF 2025 qualifying) | REPORTED |
| **green** | "we got the green light" / "four green lights for our competitors and there we got it" (Foxborough) | REPORTED |
| **purple** | "those **purple lights meaning they need to restage**" (WF 2025 Qualifying, Jul 2025); "purple lights mean that both of our drivers need to re-stage themselves" (Hampton 2026) | REPORTED |
| **lights blank** | "if they are staged and they **completely wipe clear, that means they need to restage**" (Glasgow); "those staging lights have gone blank — we're going to have to restage both of these competitors" (San Antonio) | REPORTED |

Sources (all Monster Jam's own channel; transcripts quoted above):
[Glasgow Ramped Up 2024](https://www.youtube.com/watch?v=mdTLqYAw9Go) ·
[WF 2025 Qualifying](https://www.youtube.com/watch?v=JusS1bupN6s) ·
[Foxborough Jul 2026](https://www.youtube.com/watch?v=OaIdT1_X3Zk) ·
[San Antonio Jan 2025](https://www.youtube.com/watch?v=uu9EieN0Rco) ·
[Austin Jun 2024](https://www.youtube.com/watch?v=-T-x3KH7-vE) ·
[Hampton VA 2026](https://www.youtube.com/watch?v=QjL4a5WpuoY)

**There are no numbers anywhere in that sequence.** A 3-2-1 is a game invention. **[CONFIRMED]**

One more honest datum: the tree is at the **far end of each race lane** — the end zone in a
stadium, the far end of the lanes in an arena — so both drivers look at a tree that is theirs
alone. And the lights being lit is the announcement: Foxborough's feed says
"**We are waiting for both of our competitors to hit the starting line. Racing lights at the far
end of our race lanes**", and then names the truck that reaches the line first. **[REPORTED]**

### 1.3 The red light is a DISQUALIFICATION

Monster Jam publishes this itself, on its own site, in its own glossary:

> "**RED LIGHT:** Leave the starting line before the light turns green, **resulting in
> disqualification.**"
> — <https://www.monsterjam.com/en-us/monster-jam-lingo/> **[CONFIRMED]**
> (also served at /en-gb/ and /en-au/, same wording)

That is the whole rule, and it is not a time penalty. Two independent secondary sources describe
the same real incident — the 2019 World Finals XX final, Bari Musawwir (Zombie) against Jimmy
Creten (Bounty Hunter), the single most-cited example of the rule:

> "As the racing lights fell, it appeared that Bari had made a perfect start and the much better
> racing pass. Zombie crossed the finals an apparent winner on the track. **After further review,
> it appeared the truck had rolled back slightly on the staging beam and was given a red-light**,
> much to the depressing moan of the crowd. Creten was declared the winner…"
> — JConcepts event report, <https://blog.jconcepts.net/2019/05/jconcepts-at-the-monster-jam-world-finals-xx/> **[REPORTED]**

> "Musawwir's final round **ended with a disqualification for starting before the green light**."
> — Andscape, <https://andscape.com/features/bari-musawwir-is-racing-to-fame-in-monster-jam-competition/> **[REPORTED]**

And Musawwir's own account, quoted from Monster Jam's *Inside Monster Jam* podcast in the
"Monster Jam's Most Controversial Moments" compilation:

> "I staged the truck and the truck actually **rocked back after I stopped and it rolled out of
> the staging beam**, so at that moment when the starter tripped the Christmas tree like start it
> **automatically kind of fouled me out because I wasn't in the staging beam**."
> — <https://www.youtube.com/watch?v=N8pnXBFpw7w> **[REPORTED]**

**The mechanic worth copying from that account is not the human twitch — it is that the truck has
to BE IN the beam.** Rolling out of it is the foul. That is also why the lights can go purple and
the driver has to re-stage. It is a position rule as much as a timing rule.

Corroboration from the general press, weaker but consistent:

> "**Trucks that false-start (by taking off before the light) or that break down on the course
> automatically lose.**"
> — HowStuffWorks, <https://auto.howstuffworks.com/auto-racing/motorsports/monster-jam.htm> **[REPORTED]**

> "a Driver was penalized for red-lighting, which replays later showed to be false … Dennis was
> called for red-lighting and Jack would move on."
> — AllMonster, on Grave Digger / Bigfoot history,
> <http://www.allmonster.com/2013/09/grave-digger-vs-bigfoot-full-circle-part-1/> **[REPORTED]**

For contrast, and **explicitly NOT Monster Jam**: the NR/CTPA *radio-control* rulebook says red
lighting "will count as a disqualification and no pass will be recorded", and a double red light
in elimination is a re-run
(<http://nrctpa.org/wp/wp-content/uploads/2026/02/2026-NRCTPA-Monster-Truck-Racing-Rule-Book.pdf>).
The disqualification agrees; the "double red = re-run" is RC, and this document does not import
it.

### 1.4 Reaction time: Monster Jam publishes none

**This could not be answered from the web.** There is no published Monster Jam reaction time, no
split between a driver's reaction and the elapsed time, and no published launch threshold. What
exists:

* Monster Jam's own glossary defines the **vocabulary** of the start, which is the only
  official acknowledgement that the launch is a contested moment:
  > "**HOLESHOT:** being the first vehicle off the starting line; getting an immediate advantage
  > over an opponent."
  > — <https://www.monsterjam.com/en-us/monster-jam-lingo/> **[CONFIRMED]**
* Monster Jam's published times are **total elapsed** from the green, to three decimals — "an
  official time of 16.044", "27.309", "34.234", "the fastest qualifying time of a 27.059"
  (monsterjam.com, <https://www.monsterjam.com/en-us/news/triton-robbins-advances-his-way-into-monster-jam-world-finals-xxv/>). **[CONFIRMED]**
* The timing system resolves to a thousandth: "**Finishlinks Timing System which goes down to
  1/1,000th of a second** as they both hit that race ramp at the end" (Anaheim, Jan 2025 feed). **[REPORTED]**

A defensible number is therefore an estimate, and the reasoning matters more than the number:

* Human **simple visual reaction time is ~0.15–0.25 s**, and drag racing's scale is anchored at
  `.000` = "left exactly on the green". Pro-class drag drivers run .020–.080; sportsman
  .100–.200. (<https://www.racingjunk.com/news/staging-basics-for-beginners/> — note that guide's
  "if you leave on the green your reaction time will be at least a full second" describes a
  driver waiting for the *green bulb* rather than anticipating, which is exactly the difference
  between a drag racer and someone reacting.)
* A monster truck has an extra penalty a dragster does not: the driver is on a **foot brake**
  holding 12,000 lb against a torque converter, so the truck's first movement lags the driver's
  decision by a further few hundredths. The tyre is 66 in tall and the driveline is 21.8:1
  (see `docs/SHIFT-POINT-RESEARCH.md`), which is a lot of rotating mass to start.
* **So: 0.05–0.45 s is the plausible band, 0.15–0.30 s the realistic centre, and the game should
  not judge the player's reaction at all — only display it.** See §3.

### 1.5 Lane choice: the fastest qualifier picks the lane

**CONFIRMED** from Monster Jam's own news copy, on the World Finals XXV Last Chance Qualifier:

> "Robbins continued to run solid times despite not having rear steer, **giving him lane
> preference throughout the night. The left/blue lane proved fastest throughout the night**, and
> Robbins used that to run a 34.234, which defeated Bardin in the final round."
> — <https://www.monsterjam.com/en-us/news/triton-robbins-advances-his-way-into-monster-jam-world-finals-xxv/> **[CONFIRMED]**

**REPORTED**, from Monster Jam's own *Inside Monster Jam* podcast (World Finals XXV preview):

> "It's really gonna be about **lane choice** and how everything pans out. … we saw last year
> lane choice was I think more of an advantage than I'd seen in years past. We saw Todd LeDuc …
> had lane choice in every single race he was in. … **the key to it is going to be fast in
> qualifying so that way you get the lane choice early and then you can pick again**."
> — <https://podcast.monsterjam.com/2047446/episodes/19436643-season-5-episode-10-world-finals-xxv-preview> **[REPORTED]**

And the working rule inside a head-to-head round, stated on the broadcast repeatedly:

> "the **fastest time between the two head matchups will have lane choice**"
> "the winner of this race **must get a time faster than 16.693** for a lane choice" (Anaheim, Jan 2026)
> "**every driver with lane choice today pick that left lane**" (El Paso, Mar 2026)
> **[REPORTED]**

Lanes are named **left / right**, and also **blue / red** or **green / grey** depending on the
event's paint. **[REPORTED]** — so "lane 0 / lane 1" in this game is the honest abstraction.

---

## 2. MANDATORY OBSTACLES — the penalty is FIVE SECONDS

### 2.1 The rule, in Monster Jam's own words

This is the best-attested rule in Monster Jam racing. The commentary states it, and then states
it again when it fires, in event after event and year after year.

> "If you look at the ramp where the drivers ride up, **there's two white lines on either side of
> the ramp. They have to keep both of their front tires in between those lines** in order to not be
> assessed a penalty."
> — Edmonton, Aug 2026 feed, <https://www.youtube.com/watch?v=K6xHzDUVT_w> **[CONFIRMED — it is
> Monster Jam's own feed quoting its own rulebook]**

> "**in our rule book, those BKT tires have to go up those ramps into those two white lines.** He
> goes outside of the perimeter. Assess a 5-second penalty as well."
> — Edmonton, Aug 2026 feed, <https://www.youtube.com/watch?v=_oqD8PHuH1k> **[CONFIRMED]**

> "**if the drivers do not make it between those white lines with both of their front tires, then
> they will receive a 5-second penalty.**"
> — Syracuse, Oct 2026, <https://www.youtube.com/watch?v=EpWQj7g2ax4> **[CONFIRMED]**

The same sentence, independently, at many other events:

* "so that you don't get a **five second penalty** … **he did not hit it** … that five-second
  penalty in the beginning when he doesn't get both tyres across the race lane is what cost him
  that race" — **World Finals XXI, 2022**, <https://www.youtube.com/watch?v=0etgGA_rKOo> **[CONFIRMED]**
* "Megalodon does get a **5-second penalty** for not having both front two BKT tires across the
  ramp on the finish line" — Atlanta, Apr 2026, <https://www.youtube.com/watch?v=bbQyyXwnjkI>
* "The penalty that was caused by Earthshaker, **he did not get both front tires on the ramp** …
  You got to get both front two BKT tires up that pod … That will be a **5-second penalty**" —
  San Jose, Aug 2024, <https://www.youtube.com/watch?v=EaBzoh1Af9M>
* "**Both of those front tires have to traverse the face of the ramp.** And he was off there …
  outside of the boundary … And that assessed a **5-second penalty**" — Houston, Oct 2026,
  <https://www.youtube.com/watch?v=fRM_TIR339s>
* "those two front two BKT tires when you cross the start finish line, both of those have to be
  across … and that added **5 seconds**" — Hamilton, Apr 2026, <https://www.youtube.com/watch?v=p4nENdgcF6M>
* "both of his tires and including the entire Monster Jam truck did not make the face of the
  takeoff ramp so he was assessed a **5-second penalty**" — Cleveland, Feb 2025,
  <https://www.youtube.com/watch?v=wx6QY-K7w2Y>
* "if you don't get both front BKT tires up that race ramp then it's going to be a **5-second
  penalty**" — Belmont Park, Feb 2025, <https://www.youtube.com/watch?v=9Z0yijrup6s>
* "we had a **5-second penalty** assessed to Wildside as he did not get both tires coming down the
  racing ramp" — Anaheim, Jan 2025, <https://www.youtube.com/watch?v=a6q0FCppbws>

**Every one of those is 5 seconds. Not one of them is a re-run, a waved-back, or a
disqualification.** The driver keeps the run and the time is penalised.

### 2.2 It stacks — two offences is ten seconds

> "**you could be assessed 10 seconds worth of penalties out here this afternoon**"
> — Cleveland, Feb 2025 **[REPORTED]**

> "**Two 5-second penalties** for Jester impeding the racing twice. So, **getting both those front
> tires out of the race lane gets two 5-second penalties**"
> — Atlanta, Apr 2026, <https://www.youtube.com/watch?v=n8r2ecV643c> **[REPORTED]**

So a run's penalty is a **sum of 5-second increments**, not a boolean. In practice the observed
total is 5 or 10.

### 2.3 The other 5-second offence: out of the race lane

> "**Five-second penalty will be assessed on El Toro Loco for getting out of the race lane.** You
> saw it coming out of the straightaway." — Atlanta, Apr 2026 **[REPORTED]**

This is the "driving around an obstacle" rule as it actually operates: on a Monster Jam race
course the lane *is* the obstacle course, and leaving it costs 5 s.

### 2.4 Props: brushing is free, knocking out or running over is 5 s

The mid-course prop at the apex of the turn is called the **turnpod** (also "gray turnpod",
"great turnpod", "turn cone", depending on the event's paint). The rule, as called live:

| what happened | call | source |
|---|---|---|
| "Although he **brushed up against the turnpod, he did not knock it out or run over it. So, there is no penalty.**" | **no penalty** | Edmonton-2, Aug 2026 **[REPORTED]** |
| "he does hit the turnpod, runs over it. **Although, since it didn't pop, he still ran over the turnpod. Was a 5-second penalty.**" | **5 s** | Edmonton-2 **[REPORTED]** |
| "if our drivers **hit that great turn pod, they will be assessed a 5-second penalty**" | **5 s** | Las Vegas, Jul 2026; St. Paul, Jul 2025; Orlando, Aug 2025 **[REPORTED]** |
| "a **5-second penalty** whenever they **knock it outside of that flower barrier**" | **5 s** | Hamilton, Apr 2026 **[REPORTED]** |
| "if our drivers **momentum moves the gray turnpod, that is not a disqualification**" | **not a DQ** | Lexington, Jun 2024 **[REPORTED]** |

Note the one outlier worth recording honestly: at **Lexington, Jun 2024** the announcer opened
with "if our drivers knock the gray turnpod out of its perimeter, it will be a **disqualification**"
and then in the same event only ever called 5-second penalties. And at **Pensacola, May 2025** the
same sentence contains both — "they will be disqualified from the competition, they'll receive
that 5-second penalty". The consistent, repeated, ten-event call is **5 seconds**; the "DQ" word
appears only in pre-race boilerplate. **[REPORTED, with the conflict stated]**

Also: "**Fans, you might have noticed he kicked that gray turn cone down there on the track,
which means a 5-second penalty is added to his time**" — Manchester, May 2026. And the prop is
physically reset by safety staff between runs ("our USA drive safety officials coming out to
assess the turnpod, making sure that there's no air leakage out there") — it is an inflatable, and
"pop" is the tell. **[REPORTED]**

### 2.5 Barrier and wall contact: no published penalty

**This could not be answered.** No Monster Jam penalty for touching a wall, barrier or jersey
barrier was found anywhere. What the record shows instead is that a wall hard enough is a
*mechanical* end, not a penalty: the fandom incident log has trucks hitting jersey barriers,
losing wheels and not returning
(<https://monstertruck.fandom.com/wiki/Unusual_Monster_Truck_Incidents>) **[REPORTED]** — and
Monster Jam's own results pages carry the retirement as a **DNF** or **DNS**, not as a penalty
(<https://www.monsterjam.com/en-us/results/monster-jam-world-finals-thursday-july-3-2025/> shows
"28.029/**DNF**"). **[CONFIRMED as a document format]**

The one hard-object 5 s that IS documented is the timing system/prop case above. For contrast,
the RC rulebooks make wall contact a DQ (NR/CTPA rule 4: "Hitting any part of the timing
system, the timing table, **crossing all four full tires off the track boundary** or intentionally
missing obstacles will result in a disqualification for that run") — **RC, not Monster Jam**.

### 2.6 There is no all-four-wheels rule

The real rule is **two front tyres**. It says "both front", "both front two", "both front BKT
tires", "the two front BKT tires" in every one of the twelve quotations in §2.1 — and nowhere,
in any event, "all four". **[CONFIRMED]**

The older NR/CTPA *radio-control* rulebook has a different, weaker test — "at least two wheels
from the same side of the vehicle must pass over obstacle" — and even the current RC series has
moved to "both front tires". Do not port the "same side" test. **[REPORTED, other body]**

### 2.7 The finish line IS a ramp, and you must cross it properly

The last obstacle and the finish are the same thing. The finish is a ramp, the two white lines
apply to it, and both front tyres must be across it:

> "those front two BKT tires **when you cross the start finish line**, both of those have to be
> across … " — Hamilton, Apr 2026 **[REPORTED]**
> "not having both front two BKT tires **across the ramp on the finish line**" — Atlanta, Apr 2026
> "as they **both hit that race ramp at the end**" — Anaheim, Jan 2025 **[REPORTED]**

So "the finish line rule" in Monster Jam is: *you cross it on your wheels, through the ramp,
with both front tyres inside the lines* — and if you do not, the time still stands but it is a
`+5`. **[REPORTED]**

### 2.8 How the penalty is applied in time: at the END, added to the time

Every call in the record is "the time plus five", announced and applied after the run:

> "It is an original time of 10.533, but she will also be assessed a 5-second penalty for hitting
> the gray turn cone, and it'll be a **15.533**. **Had she not hit the great turnpod, she would
> have been our new fast time**" — Edmonton, Aug 2026 **[REPORTED]**
> "he will be assessed a 5-second penalty, **which will clock him at 16.850**" — Edmonton, Aug 2026
> "**her initial time was a 12.345, but she just accrued a 5-second penalty on that run**" — Hamilton, Apr 2026

There is no in-race "serve it" mechanic, no waved-back, no re-run of the jump. **[CONFIRMED as
the consistent practice]**

### 2.9 And the penalty DECIDES the heat

This is the part that matters most for a game:

> "I am hearing there was a **5-second penalty on Over Bored, which means your winner is Mike
> Christensen, Vendetta**" — Houston, Oct 2026 **[REPORTED]**
> "officials: **bad company gets to win — he did get a five second penalty but it still wasn't**
> [enough]" — Detroit, 2022 **[REPORTED]**
> "**unfortunately that five-second penalty in the beginning … is what cost him that race**" —
> World Finals XXI, 2022 **[CONFIRMED]**
> "**clipping that turnpod cost him the race**" — Detroit, 2022 **[REPORTED]**
> "**it's gonna cost him the race**" — World Finals XXI, 2022

So the head-to-head winner is the **lower penalised time**. Not the first truck across the line.
In a real heat those usually coincide — the penalty is small next to a 10–20 s run — but the
penalty is what the officials compare.

---

## 3. ROLLOVERS AND STOPS in racing

**Rolling a truck in racing takes you out.** MotorTrend, in a feature written from the World
Finals with Monster Jam's senior director of global operations:

> "Miss a turn or jump, and the time penalties are steep. … However, **roll the truck over, and
> you're disqualified.**"
> — <https://www.motortrend.com/features/what-is-monster-jam-all-about-monster-truck-racing> **[REPORTED]**

Note the same article's contrast with freestyle, where a rollover is not a disqualification —
"Drivers must fill 30 seconds of their time to receive a score; crashing out before then results
in disqualification." So the "roll over = out" sentence sits inside the **racing** paragraph.
**[REPORTED]**

Supporting evidence:

* Monster Jam's own result sheets mark retirements as **DNF** / **DNS**, never as a penalty — e.g.
  <https://www.monsterjam.com/en-us/results/monster-jam-world-finals-thursday-july-3-2025/>
  ("28.029/**DNF**") and the World Finals XXIII history page ("Blake Granger … was a **DNS**").
  **[CONFIRMED]**
* The RII: "**Any time a truck impedes a race lane, no matter where they're at, you get shut
  off**" — World Finals 2024 feed, in a freestyle segment but stated as the rule that also governs
  racing: "Brianna Mahon goes over and she's going to make Tristan England slow down and they are
  going to shut him off. **She is in the race lane. That is a rule.**"
  <https://www.youtube.com/watch?v=kl2WJwmqd-A> **[REPORTED]**
  The RII itself is **CONFIRMED** on monsterjam.com:
  > "The truck includes a receiver for a **Remote Ignition Interrupter (RII)**. A signal can be
  > transmitted to the truck by way of a special radio, **which will shut off the engine**."
  > — <https://www.monsterjam.com/en-us/monster-jam-101/>
* And in a head-to-head race, the consequence is explicit: "**Lucas Stabilizer unable to finish
  the race as Excalibur has impeded that red finish line on the race lane. So Cynthia Gauthier
  being close to the finish line will take the win**" — Atlanta, Apr 2026 **[REPORTED]**

### Does the other truck still have to finish? — UNCLEAR

**No Monster Jam source answers this.** The transcript evidence above is a truck that was *close
to* the line and took the win when its opponent was shut off — which tells us the win is awarded,
but not whether a truck stopped 30 m short would also be awarded it. Other sanctioning bodies
answer it, and their answers differ, which is exactly why it is flagged:

* NR/CTPA (RC): "During elimination racing **not finishing will result in a loss if the other
  lane is able to finish**. If both vehicles wreck and get disqualified during eliminations **the
  vehicle that got further** will move on." **[REPORTED, other body]**
* NorCal RC: "If a truck rolls over, it cannot be touched until the race is over. **If both
  trucks roll over and neither cross the finish line, race will be re-run** with racers
  switching lanes." **[REPORTED, other body]**
* Bigfoot / Trigger King (RC): "**If both trucks DNF or DQ then the race will be rerun until
  there is a winner.** If a driver cannot restart the race after a dual DQ, the win will be
  awarded to the truck that is still running."
  <https://bigfoot-4x4.myshopify.com/pages/tk-rules> **[REPORTED, other body]**

**The one thing that IS confirmed on this subject** is what Monster Jam does when a *winner* cannot
come back for the next round — from Monster Jam's own World Finals XXIII history page:

> "*Blake Granger (Max-D) was meant to compete against Coty Saucier (Dragon) in Round 2 but was a
> DNS, so **Brianna Mahon (Scooby-Doo) came back as the fastest loser from Round 1**.*"
> — <https://www.monsterjam.com/en-us/world_finals_history/monster-jam-world-finals-xxiii/> **[CONFIRMED]**

Same pattern at the 2024 World Finals on the fandom wiki: "**Scooby-Doo advances in round 2 as
fast loser due to Max-D suffering mechanical issues**"; "**ThunderROARus and El Toro Loco (Foley)
were unable to return for round 2 due to mechanical issues, resulting in Raminator advancing as
the fast loser from round 1**". **[REPORTED]**

---

## 4. TIMING, WINNING, AND THE BRACKET

### 4.1 What Monster Jam itself says the competition is

> "**RACING COMPETITION** — The trucks race along a **prescribed course** with the **first
> advancing** in the competition. Winners advance until **only two trucks remain** with the
> **finals** determining the racing champion. **Racing may be preceded by qualifying to establish
> brackets.**"
> — <https://www.monsterjam.com/en-us/monster-jam-101/> **[CONFIRMED]**

That is the entire published rule text for racing on the official site. Three load-bearing words:
**prescribed course** (the route is mandatory), **first advancing**, and **qualifying to establish
brackets**.

The event FAQ adds only: "Each Monster Jam event will always include Racing, 2 Wheel Skills and
Freestyle." (<https://www.monsterjam.com/en-us/faq/>) **[CONFIRMED]**

### 4.2 Two racing formats, and only one of them is a head-to-head bracket

* **Head-to-head bracket** (the stadium format, and what this game implements).
  > "Racing is traditional heads-up tournament racing, where **the first truck to cross the finish
  > line moves onto the next round**; the final race of the night is for that particular event's
  > championship."
  > — <https://en.wikipedia.org/wiki/Monster_Jam> **[REPORTED]**
  > "Head-to-head bracket racing leads off each tour stop, when **trucks line up either side by
  > side or at opposite ends of an arena**. When the lights turn green, they launch full throttle
  > into timed racing." — MotorTrend **[REPORTED]**
  Note that MotorTrend sentence independently confirms this game's **opposite-side grid** rule for
  ovals.
* **Driver against the clock** (the arena format).
  > "At very small arenas, '**time trial**' racing is instead used, where each truck must complete
  > a short obstacle course in the shortest amount of time, and the truck with the fastest time
  > wins." — Wikipedia **[REPORTED]**
  And from the arena feeds, verbatim, and identically at event after event:
  > "All eight trucks have been seated into the bracket based on a random draw. So, coming up
  > first, **it's driver against the clock, which means the driver with the fastest time will take
  > the first eight points of the event and the racing win.**"
  > — Wilkes-Barre, Mar 2026, <https://www.youtube.com/watch?v=emXZDGUW-ro> **[REPORTED]**
  In this format the tree still runs, the 5-second penalties still apply, and the display is a
  **leaderboard with a "time to beat"** ("That will be the official time to beat…"). **[REPORTED]**

In *both* formats the penalty is added to the time and the time decides. That is why §2.9 is
format-independent.

### 4.3 Bracket structure — what a real event runs

| event size | structure | source |
|---|---|---|
| 8 trucks, arena | all eight seated into the bracket **on a random draw**; head-to-head; "**the fastest four winners advancing to the semi-final round**"; semi-finals; final | CONFIRMED-format, REPORTED-detail: Hampton VA 2026, <https://www.youtube.com/watch?v=OTe0-ajt3is>; Rosemont 2026; Green Bay 2026 |
| 12 trucks, stadium | "12 drivers are randomly seated into the bracket, but **four drivers have an automatic buy-in into round two**. But first up, eight trucks, they're going head-to-head." | REPORTED: Arlington Oct 2026, <https://www.youtube.com/watch?v=5xllImNVPJE>; Anaheim Jan 2026 |
| 12 trucks, World Finals LCQ | **2 byes** + 6 Round-01 heats → Round 02 (4 heats) → SF (2) → Final | **CONFIRMED**: <https://www.monsterjam.com/en-us/results/monster-jam-world-finals-july-3-2026/> |
| 12 trucks, World Finals (2025) | **4 byes** ("1st ROUND BYE – El Toro Loco Stars & Stripes, Black Pearl, Grave Digger Stars & Stripes, Krazy Train") → SF → Final | **CONFIRMED**: <https://www.monsterjam.com/en-us/results/monster-jam-world-finals-thursday-july-3-2025/> |
| 24 trucks, World Finals XXII | 24 in the bracket, "the fastest eight in the bracket the quarterfinals begin" | REPORTED: <https://www.youtube.com/watch?v=1szKRS42Wi0> |
| 32 trucks, World Finals XV | first 32-truck bracket | REPORTED: Monster Jam's Most Controversial Moments |
| qualifying | "Fast qualifier: Son-uva Digger (Ryan Anderson) – **33.544**"; "the fastest qualifying time of a **27.059**"; "**Fastest qualifier** … watch out" | **CONFIRMED**: <https://www.monsterjam.com/en-us/results/monster-jam-world-finals-july-2-2026/>; <https://www.monsterjam.com/en-us/news/qualifying-recap-blake-granger-fastest-cole-venard-and-matt-cody-race-their-way-in/> |

So the **8-truck random-draw single-elimination bracket is a real Monster Jam format**, and it is
exactly what `newBracket()` in `src/racing.ts` already builds (`ROUND_NAMES`: QUARTERFINALS 4
heats, SEMIFINALS 2, FINAL 1) — note one honest difference: the real one seeds on a **random
draw**, whereas `newBracket()` seeds by `truckRating()` and pairs `1v8, 4v5, 3v6, 2v7`
(`const order = [0, 7, 3, 4, 2, 5, 1, 6]`). That is a defensible game choice (it makes the field
mean something) and is *not* a rule violation — real events also seed on points from the previous
event at the stadium level.

### 4.4 Ties and photo finishes

* **Photo finishes are real and common**: "**Photo finishes are common in the racing events**, and
  the track is equipped with **the same cameras used for photo finishes in the Olympics**."
  — HowStuffWorks **[REPORTED]**
* Timing to **1/1000 s** (see §1.4) is the tiebreaker in practice. **[REPORTED]**
* **No published tie rule. UNCLEAR.** With thousandths available, a genuine tie is not a thing
  that happens.

### 4.5 Both times stay on the board

Yes. In the time-trial format the whole display is a leaderboard and the retained number is the
"**time to beat**"; in the head-to-head format both official times are announced and both appear
in the published results. **[CONFIRMED]** for the published results (the World Finals results
pages list per-round winners), **[REPORTED]** for the live display.

---

## 5. ANY OTHER RULE THAT CHANGES WHAT A GAME SHOULD DO

### 5.1 Re-runs come from a FAULT, not from a driver

Three documented cases, and in none of them did a driver's mistake trigger the re-run:

* **A truck shut off for unclear reasons → the race was re-run.**
  "Tom Meents was shut off for seemingly unknown reasons … the race was then **promptly reran**"
  (World Finals 15) — <https://www.youtube.com/watch?v=N8pnXBFpw7w> **[REPORTED]**
* **A driver could not see the green → the race was re-run.**
  "they didn't bother to check if he could see the flags … causing [him] to **miss the green light
  and [not] get a fair start** in the race. Fortunately for him his pleas would be answered and a
  **rerun of the race would occur**." (same source) **[REPORTED]**
* **The starting lights themselves failed, mid-event.**
  > "Wildside either **did not see his green light or it did not turn green** … something that we
  > saw yesterday with the starting light … what's going to happen now is those lights will go
  > yellow and then they might flash red actually and then they will **flash green when they are to
  > go**, so that way **it's an even field on both the sides**"
  > — Anaheim, Feb 2025, <https://www.youtube.com/watch?v=NpGRek-QE3A> **[REPORTED]**

The pattern: a **production fault** buys a re-run; a **driver fault** buys a disqualification.
Also note the fairness concern in that last quote — the sport cares that both drivers see the
same start signal, which is the one thing a game has to get right for free.

### 5.2 Lane discipline and contact with the other truck

* **Out of your own race lane**: 5 s (§2.3). **[REPORTED]**
* **In the other truck's lane, impeding it**: the offending truck is **shut off** via the RII, and
  the other truck takes the win (§3). **[REPORTED]**
* **Contact between the two trucks**: **UNCLEAR** — no Monster Jam penalty for truck-to-truck
  contact was found. This is very likely because the two lanes are physically separated by a
  channel and a turnpod, so contact is a crash rather than a foul. Other bodies make it a DQ
  (NR/CTPA: "Crossing the center line with more than two full tires will result in a
  disqualification"; NorCal: "If a truck goes off/cuts the course and/or **impedes/collides with
  the opponent**, that truck is disqualified"; Bigfoot/TK: "Leaving your lane and causing another
  driver to adjust course, in any fashion, in their respective lane, will result in **immediate
  disqualification** from the round, thus awarding the win to the other vehicle"). **[REPORTED,
  other bodies]**
* **There is no centre-line-crossing rule stated for Monster Jam.** Do not invent one and label it
  a Monster Jam rule. **[UNCLEAR]**

### 5.3 Signals: the tree is the marshal, and the RII is the black flag

Monster Jam does not signal with flags. The published accounts describe only two channels:

* the **light tree** — red / one yellow / two yellow / green / purple / blank, at the far end of
  each lane, tripped by a track official's remote (§1.2), **[CONFIRMED]**
* the **RII** — a radio-triggered engine kill, on every truck, held by tech officials. **[CONFIRMED]**
  "Monster Jam tech officials act as the drivers' eyes in the back of their head. They're the ones
  who are also **holding the RII, a remote ignition interrupter, which means they are able to shut
  the truck off** if they see that it's in a bad situation." — ESPN,
  <http://www.espn.com/espn/feature/story/_/page/180425-espnW/experience-monster-jam-world-finals-female-driver-krysten-anderson> **[REPORTED]**
* Plus the recovery signal described by Feld: the lighting system indicates "**that recovery is
  happening, so drivers know to stay put**". **[CONFIRMED]**

### 5.4 The ramp is painted, so the line is visible

Twice in the record the announcer explains the penalty by *pointing at the paint*: "if you take a
look behind me, if you look at the **race ramps on either side of the race ramp, you see the
white lines**" (Syracuse 2026), and "you can see that on the super glue [glue-to] the action
replay" (repeatedly). The video board also shows the route: "if you check out the video board,
that is **the route that they're going over the pod crossing the finish line**" (Edmonton-2).
**[REPORTED]** — the sport makes the judged line visible, and this matters for §8.

### 5.5 The lane you take is a real performance difference

"the left/blue lane proved fastest throughout the night" (monsterjam.com, §1.5) and "**every
driver with lane choice today pick that left lane**" (El Paso 2026). Monster Jam does not equalise
lane speed — it gives the faster truck the better lane. Something for a game to be honest about.

---

## 6. WHAT COULD NOT BE ANSWERED

Stated plainly, because the parent asked for it:

1. **Reaction time.** No Monster Jam reaction time is published anywhere. §1.4 gives the band and
   the reasoning; the number chosen in §7 is an **estimate**, not a rule.
2. **A tie rule.** None published. The game's existing "tie goes to the player" is as good as
   anything.
3. **Whether the other truck must still finish** when one is out. No Monster Jam source says. The
   transcripts show a *near* truck taking the win; they never show a stopped one.
4. **A wall / barrier penalty.** None found. Wall contact in the record ends runs through damage,
   and Monster Jam's own results call that a **DNF/DNS**, not a penalty.
5. **Truck-to-truck contact.** No rule found, probably because the lanes are separated.
6. **What triggers the staging-beam foul electronically.** The Musawwir account proves a truck
   that rolls out of the beam is fouled; the sensor arrangement (beam, roll-out distance, whether
   it is a position check or a reaction check) is not published.
7. **Whether the 5 s is a Monster Jam rulebook article number.** A broadcast says "in our rule
   book" and quotes the rule, but no public rulebook page was found with numbered articles the way
   the RC bodies publish theirs. The 5 s itself is CONFIRMED by testimony, not by citation.

---

# 7. THE SPEC — for this game

Everything below is written against the code as it is now. Function and field names are quoted;
no line numbers, because `src/racing.ts` is being edited concurrently.

## 7.0 The two things the user asked for, in one line each

* **A real light start instead of 3-2-1, that the player can red-light.** The real sequence has no
  numbers: hold → fire → staged → green, with the **green** being the only thing that starts the
  clock. Leaving before it is a **disqualification**, not a penalty. Reaction time is measured and
  shown; being late is shown; the AI has its own reaction time so a red light is the player's
  choice and not a free win.
* **A missed-obstacle penalty, enforced against each lane's own jump list.** **5 seconds** per
  missed ramp, judged on **both front tyres inside the lane's ramp lines**, accrued during the run
  and **added to the time at the finish** — because Monster Jam's own penalty is announced as
  "an 11.850, but he was assessed a 5-second penalty, which puts him at a 16.850".

---

## 7.1 (a) THE START — replace the 3-2-1 with a light sequence

### A1 — the state machine lives in `Race`, not in `Game`

Today the race borrows freestyle's countdown. The borrow is visible in three places:

* `src/main.ts`, the comment where `race` is constructed: *"borrows the Game's countdown for the
  3-2-1 lights (game.raceMode -> the freestyle run rules stand down for the round)"*;
* `src/main.ts` `startFlow()`: `if (raceMode) { void race.startBracket(); return; }`;
* `src/racing.ts` `postStep()`: the `if (this.phase === 'grid')` block flips `this.phase =
  'racing'` the instant `this.h.game.phase === 'running'`.

**The trap, stated precisely:** `Game.update()` (`src/game.ts`) handles the countdown **before**
the race-mode guard —

```ts
if (this.phase === 'countdown') { this.countdown -= dt; … if (this.countdown <= 0) { this.phase = 'running'; … } return; }
if (this.phase !== 'running') return;
// RACE mode … the freestyle rules below must not touch it
if (this.raceMode) return;
```

— so `raceMode` does **not** protect the countdown. `startCountdown()` hard-sets `this.countdown =
3.0`, and `Game.update` is what flips the phase to `'running'`. Any new light machine in `Race`
must stop depending on that flip.

**Change `Race.postStep()`'s `'grid'` branch** to drive its own start state. Suggested shape:

```ts
// in Race
private startLight: 'dark' | 'hold' | 'fire' | 'staged' | 'green' | 'foul' = 'dark';
private startT = 0;          // seconds in the current state
private holdT = 0;           // how long 'staged' holds
private staged0: [number, number] = [0, 0];   // each runner's s at the instant of green
```

* `armHeat()` resets `startLight = 'hold'`, `startT = 0`, and draws `holdT` (see A3).
* `postStep(dt)` advances `startT += dt` while `phase === 'grid'`, and transitions:
  `hold` (0.8 s) → `fire` (0.6 s) → `staged` (`holdT`) → `green`.
* **On `green`:** `this.phase = 'racing'; this.elapsed = 0; this.goFlash = 1.6;
  this.assertUpright('lights-out');` — i.e. **exactly what the current block already does**, moved
  to be triggered by the state machine instead of by `game.phase`. Record the two runners' `s`
  here as the reaction baseline, and set the AI's hold.
* `Game.startCountdown()` must not fire for a race: set `this.countdown = 0` when `this.raceMode`
  (one line in `startCountdown`), or call `race.armHeat`-side only. **Do not remove the countdown
  from freestyle** — it is the freestyle start and `ui.setCountdown(game.countdown)` at
  `src/main.ts` still feeds the free-play HUD.

**Budget the total.** `__RACE.finishForTest()` burns the start lights itself:

```ts
for (let i = 0; i < 420 && race.phase === 'grid'; i++) helpers.stepSim(1, { forward: 0, right: 0, brake: 1, handbrake: 1 });
```

420 steps is ~7.0 s at 60 Hz, and the old countdown was 3.0 s. **Keep `hold + fire + staged` ≤ 4.0 s
worst case** (e.g. `hold 0.8 + fire 0.6 + staged 0.5..1.5`) so `finishForTest` and the docs' own
"step ~150 sim frames first if you do not want the GO! flash over the shot" recipe still work.
That recipe will need its frame count bumped — say so in the change.

### A2 — the HUD tree becomes the real tree

`src/raceHud.ts`, inside `createRaceHud()`:

```ts
const tree = el('span', 'rhTree');
const bulbs: HTMLElement[] = [];
for (let i = 0; i < 3; i++) { const b = el('b'); tree.appendChild(b); bulbs.push(b); }
```

and the update:

```ts
const counting = v.countdown > 0;
const lit = counting ? clampInt(3 - Math.ceil(v.countdown) + 1, 0, 3) : 0;
for (let i = 0; i < 3; i++) bulbs[i].className = counting ? (i < lit ? 'on' : '') : (v.phase === 'racing' || v.phase === 'done' ? 'go' : '');
```

That arithmetic **is** the 3-2-1 and it has to go. Keep the three `<b>` elements and re-purpose them
as the real three-lamp column, **one lamp lit at a time**:

| `startLight` | `bulbs[0]` | `bulbs[1]` | `bulbs[2]` |
|---|---|---|---|
| `hold` | `on` (red) | | |
| `fire` | | `on` (amber) | |
| `staged` | | `on amber` (amber, and blink if you like) | |
| `green` | | | `go` |
| `foul` | `on foul` (red) | | |

Two CSS classes are all that is needed (`'on'` exists; add `'amber'`, `'foul'`). Do **not** light
bulbs cumulatively — a real tree shows a state, not a countdown.

`RaceHudView` (`src/raceHud.ts`) needs:

```ts
/** Replaces the 3-2-1 numeric countdown. 'dark' before armHeat / after the heat. */
startLight: 'dark' | 'hold' | 'fire' | 'staged' | 'green' | 'foul';
/** Seconds spent in the current start state (for a blink or a fade, never a number on screen). */
startLightT: number;
/** Reaction times, seconds from green to first forward motion. null until measured. */
playerReact: number | null;
aiReact: number | null;
/** Penalties, in seconds, accrued this run and applied at the finish. */
playerPenaltyS: number;
aiPenaltyS: number;
/** Times BEFORE the penalty, so the HUD can show "11.85 +5 = 16.85" like the real call. */
playerRawTime: number | null;
aiRawTime: number | null;
```

Keep `countdown: number` on `RaceHudView` but have `view()` return `0` for it, and annotate it
`@deprecated — the race start is a light sequence, not a countdown`. That keeps any probe or test
that reads `.countdown` compiling and reading a harmless zero. `view()` currently sets it as
`countdown: this.h.game.phase === 'countdown' ? this.h.game.countdown : 0` — replace that
expression, do not delete the field.

### A3 — the player CAN leave before green → RED LIGHT → disqualified

**Penalty to apply: disqualification.** That is Monster Jam's own glossary entry and the World
Finals XX precedent. Not a time penalty, not a re-run.

**Where to detect it.** In `Race.postStep(dt)`, in the `'grid'` branch that today only calls
`syncRunner(0, false, dt)` and `readBodyTransform(ai)` — `detect` is `false` there, so no
finish/checkpoint logic runs, but `syncRunner` still computes `r.s` from `projectOnPath`. So the
player's progress along the lane is already available **for free** during the lights.

**The measurement, and the trap that will bite.** The naive test `if (runners[0].s > 0) redLight()`
is wrong, because the truck **settles onto its springs** during the lights. The docs already
measure this: on the Glendale slope grid "the trucks settle 0.81-0.86 m from the spawn pose in the
first 1.2 s (the ride drop onto a 0.35 grade) and then hold on the brakes — measured drift after
1.5 s is 0.013 m (player) / 0.046 m (AI)". So:

* **Take the baseline at the `staged` → `green` transition**, not at arm. Better: take it when the
  tree reaches `'staged'` and the truck has stopped moving, i.e. record `s0 = runners[0].s` on the
  first frame where `|Δs| < 0.01` inside `'staged'`. If no such frame occurs, use the `staged`
  entry value.
* **Threshold: `runners[0].s - s0 > 0.35` (m).** That is comfortably above the measured 0.013 m
  settle drift and well inside a real launch (the truck does 5.2 m/s² from rest; 0.35 m is ~0.37 s
  of travel, which is a deliberate jump-the-start, not a twitch). Record the number and its
  reasoning in the code comment.
* A **0.15 s debounce** after `'green'` is not needed — after green nothing is a foul.

**What happens on the foul.** Reuse the existing end-of-heat path, because it already handles
"the player has no time":

```ts
// red light: no pass is recorded, the opponent advances
this.playerTime = null;
this.winner = 'ai';
this.phase = 'done';
this.endHeat();     // -> finishHeat(null, aiTime) -> decideHeat -> heat.winner = heat.b
```

Verified: `decideHeat()` in `src/racing.ts` already has `if (timeA == null) { heat.winner = heat.b;
return; }`, so a null player time advances the AI with **no bracket change at all**. The career
report in `endHeat()` already reads `dnf: pt == null` — a red light therefore reports as a DNF to
the career engine, which is the right shape for "you lost the round".

Set `this.startLight = 'foul'` first and hold it for ~1.0 s before `endHeat()` so the HUD can
show the red lamp and the banner. Use `this.hud.banner('RED LIGHT — DISQUALIFIED', 'lose')` —
`banner()` already takes `'win' | 'lose' | 'go' | 'info'`.

**Do not** let the AI win a heat on a red light without a time for itself: the AI should still get
its own time (or be left to run out under `HEAT_GRACE`), otherwise the bracket's `basePace`
anchoring ("the player's measured pace anchors EVERY simulated heat in the bracket") is left
without a number. In practice the AI keeps running after the foul — see A5.

### A4 — reaction time, measured, shown, and never judged

**Definition to implement and to document in the code:** *reaction time = seconds from the green
light to the first forward motion of that truck*, i.e. the first frame after green where
`runners[i].s` exceeds its green-instant value by more than a small epsilon. This is the drag-racing
definition and it is the only measurable one here. Monster Jam publishes none (§1.4) — so the
comment must say so.

* Add to the `Runner` interface (`src/racing.ts`): `react: number | null;` and
  `penalties: Array<{ kind: string; s: number; at: number; sec: number }>;`, and initialise both in
  `newRunner(lane, checkpoints)`.
* Add to `Race`: `private playerReact: number | null = null; private aiReact: number | null = null;`
  reset in `armHeat()` (right beside `this.playerTime = null; this.aiTime = null;`).
* In `postStep()`'s `'racing'` branch, before `this.elapsed += dt` is too early — measure on the
  frame where `r.s > s0 + 0.05` and `r.react === null`: `r.react = this.elapsed`.
* **Show it** as a new HUD row. The existing rows are `youTime` (`#rhYouTime`) and `aiTime`
  (`#rhAiTime`) with `gapEl` (`#rhGap`) between them; add `#rhReact`. Format to three decimals —
  the sport's own resolution is 1/1000 s — e.g. `RT 0.213`. Show `—` until measured.
* **Show being late.** Reuse the exact idiom `gapEl.className = 'rhGap' + (v.gapS >= 0 ? ' ahead' :
  ' behind')`: when both reactions are known, print `OFF THE LINE +0.32` when the player's RT is
  worse by more than 0.10 s, and `HOLESHOT` when the player's is better. `HOLESHOT` is the right
  word because it is Monster Jam's own glossary term for exactly this.
* **Do not** convert the reaction into a time penalty or a bonus. The real reaction is inside the
  elapsed time already (the clock starts at green); a holeshot only wins a race when the ET
  difference is smaller than the RT difference — which is exactly what the reported-time model in
  §7.2 C2 does automatically.

### A5 — the AI needs its own reaction time, or a red light is a free win

* **Where:** the same branch of `Race.preStep()` that already holds the AI on the line during the
  lights —

  ```ts
  if (this.phase === 'grid') { ai.drive(0, 0, 1, 1); return; }
  ```

  Extend it to a hold that persists into the start of `'racing'`:

  ```ts
  if (this.phase === 'grid' || this.elapsed < this.aiHoldS) { ai.drive(0, 0, 1, 1); return; }
  ```

  with `aiHoldS` set on the `staged` → `green` transition. That is the smallest possible change
  and it reuses held-on-the-brakes code that is already measured to hold to 0.046 m of drift.
* **The number.** `BracketTruck.rating` already exists and `armHeat()` already computes
  `const rating = opp && !opp.isPlayer ? clamp(opp.rating, 0.7, 1.3) : 1;`. Derive the AI's
  reaction from it:

  ```ts
  const AI_REACT_BASE = 0.18, AI_REACT_SPREAD = 0.30;
  this.aiHoldS = clamp(AI_REACT_BASE + (1 - rating) * AI_REACT_SPREAD, 0.05, 0.45);
  ```

  so a 1.14-rated truck leaves in ~0.14 s and a 0.88-rated one in ~0.21 s, both inside the
  plausible band from §1.4. Tag it `[EST]` in the comment — no Monster Jam RT is published.
  Add a small per-heat random term if you want the AI not to be metronomic, but keep it inside the
  clamp and derive it from `bracket.seed` rather than `Math.random()` if you care about the
  determinism the docs rely on ("the sim IS deterministic").
* **The AI never red-lights.** State this as a deliberate difference: the real dominant foul is a
  truck rolling out of the staging beam (§1.3), not a human twitch, and an AI that randomly fouls
  out is an unfair free win. Record it in the code comment and in the doc.
* Keep `this.aiBand` and the `laneBalance` clamp untouched — a lane-length mismatch is already the
  AI's own compensation.

### A6 — what NOT to do on the start

* **Do not keep a numeric countdown anywhere in racing.** Confirmed against: there is no number in
  the real sequence. The `clampInt(3 - Math.ceil(v.countdown) + 1, 0, 3)` in `src/raceHud.ts` must
  go, as must the *"3 bulbs for the 3-2-1"* comment above it.
* **Do not leave `Game.startCountdown()` setting `this.countdown = 3.0` for a race.** It is
  `Game.update` that flips `phase = 'running'`, and that flip is the thing the race now owns.
* **Do not delete the countdown from freestyle.** `ui.setCountdown(game.countdown)` in
  `src/main.ts` is the free-play HUD and the pause/menu paths still assume it.
* **Do not add a pre-stage / roll-up phase the player has to seek with the throttle.** The trucks
  are placed by `placeOnGrid()` and `gridSlot()` walks each slot up to 20 m to flat dirt
  (`GRID_FLAT_RELIEF 0.35`) and `assertUpright()` asserts them at every arm and at lights-out. A
  free roll-up would fight all three. The real sequence's *states* are what matters; the staging
  *beam* is not reproducible in a game where the truck can be teleported to the flat spot.
* **Do not give the player a re-run for a red light.** Monster Jam disqualifies (glossary). Re-runs
  belong to a production fault (§5.1, C3).
* **Do not make the lights pausable.** `src/main.ts`'s pausable check reads
  `if (game.phase !== 'running' && game.phase !== 'countdown') return false;` — which means a race
  heat is *not* currently pausable. That is right; keep it. A `'staged'` hold paused mid-wait
  would let a player freeze the tree and rethink.

---

## 7.2 (b) MISSED OBSTACLES — 5 seconds, against the lane's own jump list

### B1 — the rule being implemented, exactly

* Every ramp the lane's authored line crosses is a **mandatory obstacle**.
* The judge is **both front tyres inside the lane's ramp lines** — not the truck's centre, not all
  four wheels. **[CONFIRMED]**
* Missing one costs **5 seconds**, once per obstacle per lap. **[CONFIRMED]**
* Penalties **stack**. **[REPORTED]**
* The penalty is **accrued during the run and added to the time at the finish** — never a re-run,
  never a waved-back. **[CONFIRMED as practice]**
* A truck that brushes a prop and stays in its lane gets **nothing**. **[REPORTED]**
* Driving outside the lane costs **5 seconds** — that is the "driving around an obstacle" case. **[REPORTED]**
* The winner is the **lower penalised time**. **[REPORTED, consistent]**

### B2 — where the data comes from, and what the lanes do not carry yet

**What exists today.** Each `racing.json` lane carries
`{index, side, waypoints, start, gateHeadingDeg, finish, length, closed, width}`. There is **no
jump list on the lane**. `verify.laneJumps` exists on **4 of the 15 layouts only** —
`houston-26-fall-racing`, `indy-2008-racing`, `mj-detroit-2022-racing`, `world-finals-25-racing` —
and it is a *verify* block, not runtime data:

```json
"laneJumps": {
  "note": "dirt under the lane centreline, m above the modal floor (0.35 m here): every contiguous run of the lane at or above 0.30 m, with its apex height, the waypoint the apex sits on, the run's own length and the metres of it above 0.5 m. A line that passes BESIDE a jump shows no run; one that drives over it shows the apex it climbed.",
  "thresholdM": 0.3,
  "lane0": [ {"apexAboveFloorM": 5.93, "apexAt": [-80.0,-55.85], "runM": 57.9,
              "metresAbove0p5M": 55.9, "from": [-57.87,-42.0], "to": [-59.89,-66.0]} ],
  "lane1": [ … ]
}
```

`verify.rampClimb` exists on several more, but it is a per-straight **max**, not a list, so it
cannot drive a per-obstacle test.

`RaceLayout` (`src/racing.ts`) has `lanes, startLine, finishLine, lapLength, laps, source, method,
derived?, gridSlopeOk?, ai?` — **no jumps**, and `RaceLaneDef` (`index, waypoints, start, finish,
closed?`) has none either.

**The trap that has already cost this repo two passes**, quoted from the skill's race-lanes notes:
*"adding a field to racing.json is not enough — `sanitizeLayout()` in `src/racing.ts` rebuilds the
layout from a fixed field list and DROPS the rest"* (and the same class of bug in
`loadTrackIndex()` in `src/tracks.ts`). So a new lane field **must** be added in three places: the
JSON (via `tools/build_race_lanes.py`), the `RaceLaneDef` interface, **and** `sanitizeLayout()`.

**The new contract, per lane:**

```json
"jumps": [
  { "s0": 41.0, "s1": 63.5, "apexS": 52.0, "apexM": 1.60,
    "halfWidthM": 2.60, "from": [-57.87, -42.0], "to": [-59.89, -66.0], "apexAt": [-80.0, -55.85] }
]
```

* `s0`/`s1`/`apexS` in **lane arc-length metres**, so the runtime tests `runners[i].s` directly and
  needs **no new 3-D geometry in `src/racing.ts`** — this is the whole point of the `s`-space
  contract. `projectOnPath(lane.path, x, z, r.s, 45)` already yields `s` every step.
* `halfWidthM` — the half-width of the drivable face. Two defensible sources, both already in the
  file: the lane's own `width: 6.0` (so 3.0), or the measured crest from `lane_ramp_turns()`'s
  `crestRollM` / the plateau span from `scripts/floor_topdown_map.py`'s table-top classifier.
  **Prefer the measured face** and fall back to `lane.width/2`.
* `apexM` = apex height above the modal floor, taken straight from the existing
  `apexAboveFloorM`.

**How `tools/build_race_lanes.py` computes it.** It already does the hard part:

* `lane_ramp_turns()` is a 0.25 m scan along the lane with per-crossing `apex`, `arc s`,
  `inTurn`, `straightBeforeM/AfterM`, `crestRollM` — i.e. **it already produces the arc-length `s`
  of every ramp crossing**.
* `jump_report` already writes `verify.laneJumps` from a 0.30 m threshold on the dirt under the
  centreline.
* So: **reuse the existing scan, emit it on the lane instead of only under `verify`.** Add a
  `jumps_report` (or fold it into the existing `jump_report`) that writes `lanes[i].jumps`, run it
  for all 15 layouts, and keep the `verify.laneJumps` block as-is so any existing audit still
  reads what it read. Byte-stability: `wmt-fargo-2026-racing` is user-APPROVED ("Fargo is good for
  racing. Do not change it") and `indy-2008-racing` is user-APPROVED — **a new field changes the
  sha256 of both.** That is expected and must be said out loud in the commit; the *geometry*
  (waypoints, start, finish, laps) must stay byte-identical and the `build` hash check should be
  narrowed to those fields, not dropped.
* A layout whose lane crosses **no** ramp (a flat sprint, e.g. `atlanta-25-freestyle`) ships
  `"jumps": []` — the rule is then inert for free, with no special case in the runtime.

### B3 — how the runtime detects a missed ramp

In `Race.syncRunner(which, detect, _dt)` — the `detect` branch, next to the existing checkpoint
loop:

```ts
for (let i = 0; i < lane.checkpoints.length; i++) { … if (crossPlane(cp.plane, …)) r.checkpoints[i] = true; }
```

Add, in the same block:

```ts
for (let i = 0; i < lane.jumps.length; i++) {
  const j = lane.jumps[i];
  if (r.jumps[i] || r.s < j.s1) continue;          // not reached yet, or already judged
  r.jumps[i] = true;                                // judged once per lap
  const lat = lateralOffsetAt(lane, r.s);           // || from lane.path
  const halfTrack = TRUCK.track / 2;                // 1.3589 m, the wheel line the docs already use
  if (Math.abs(lat) + halfTrack > j.halfWidthM) {
    r.penalties.push({ kind: 'missedRamp', s: j.s1, at: this.elapsed, sec: 5 });
  }
}
```

Three things to get right:

1. **Judge on the FRONT TYRES, not the truck centre.** The truck is 12 ft wide with a track of
   `2 × 1.3589 m` — the docs already measure "the WHEEL LINES (±1.3589 m, `TRUCK.track/2`)" for
   exactly this kind of lateral check. Both front contact patches inside the lines means
   `|lat| ± TRUCK.track/2` inside `halfWidthM`. Tag the derivation: the real line spacing is not
   published, so modelling the paint as the lane-wide face and requiring both front tyres on it is
   the *analytical equivalent* of the confirmed rule. **[EST, derived from CONFIRMED rule]**
2. **Judge once per ramp per lap, at `r.s` passing `j.s1`** — the far edge of the run, so a truck
   that clips the toe and slides off the side is still caught, and a truck that lands past the
   ramp and drives on is caught too (that is the real "missed the ramp" case: "Misses the ramp.
   Gets the 5-second penalty"). On a `laps > 1` lane, re-arm the flags at each lap boundary —
   `r.laps` is already computed in `syncRunner`; key on `laps * lane.jumps.length` or reset when
   `r.laps` increments.
3. **Do not use a collider or a trigger volume.** No physics, no new geometry, no per-track tuning.
   The lane's own list in `s`-space is the source of truth — that is what makes the rule survive
   the next lane re-author, which the docs show happens constantly (twelve rounds of it).

### B4 — when the penalty is applied: at the FINISH, to the time

**Change `syncRunner`'s finish block**, which today reads:

```ts
r.finished = true;
r.time = this.elapsed;
if (which === 0) { this.playerTime = r.time; this.diag.playerChecked++; }
else { this.aiTime = r.time; this.diag.aiChecked++; }
```

to record the raw time and the penalised time separately:

```ts
r.finished = true;
r.time = this.elapsed;                                   // raw, before penalties
const pen = r.penalties.reduce((a, p) => a + p.sec, 0);
if (which === 0) { this.playerRawTime = r.time; this.playerTime = r.time + pen; … }
else             { this.aiRawTime = r.time;     this.aiTime = r.time + pen; … }
```

Add `playerRawTime` / `aiRawTime` on `Race`, cleared in `armHeat()` alongside `playerTime`.

**Why this needs no other change:** `endHeat()` already decides on `pt <= at`
(`this.winner = pt != null && (at == null || pt <= at) ? 'player' : 'ai'`) and `decideHeat()`
already decides on `timeA < timeB`. A penalised time flows through the whole bracket untouched.
**Do not touch `endHeat()` or `decideHeat()`** — and especially do not touch the end-of-heat block
while the sibling agent is in it. The one thing to check after that agent lands: that the finish
test still assigns `r.time` in `syncRunner` and that nothing else writes `this.playerTime` directly.

**The traps in this area:**

* `HEAT_GRACE = 25` and `HEAT_TIMEOUT = 150` are compared against the **raw** `this.elapsed` and
  the raw `first = playerTime !== null ? playerTime : aiTime`. If `playerTime` becomes penalised, a
  5 s penalty would make the grace clock start 5 s "late". Either keep using `first` from the raw
  time, or accept the shift — but say which, in a comment. (`HEAT_GRACE` is 25 s against a 5 s
  penalty, so it is not a correctness bug either way; the honest thing is a comment.)
* A truck that never reaches a ramp gets **no** penalty for it — a DNF is a loss already, and the
  real sport does not post a +5 on a truck that never arrived.
* The **finish-line ramp**, when it is one, is just another entry in `jumps[]` with `s1 ==
  lane.length` — the confirmed rule is the same rule ("those front two BKT tires when you cross the
  start finish line"). Because the finish test uses `lane.length * FINISH_PROGRESS_MIN` (0.90) and
  a plane crossing, a jump whose `s1` is the lane end will be judged on the same frame. Verify
  ordering: judge jumps **before** the finish block so the penalty is in `r.penalties` when
  `r.time` is written.

### B5 — the HUD: raw time, penalty, official time

The real call is a sentence, and the HUD should be that sentence:

> "an 11.850, but he was assessed a 5-second penalty, which puts him at a **16.850**"

* `#rhYouTime` / `#rhAiTime` keep showing the **live raw** time while the run is on.
* When the penalty lands, `view()` sets `playerPenaltyS > 0`; the HUD prints the delta next to the
  time, e.g. `16.85` with a `+5.00` sub-label, and the `banner()` fires
  `'5-SECOND PENALTY — MISSED RAMP'` with kind `'lose'` (there is no `'penalty'` kind; `banner()`
  accepts `'win' | 'lose' | 'go' | 'info'` — `'info'` is the honest one for the player and `'lose'`
  reads wrong for a penalty the opponent got. Use `'info'`.
* Both times stay displayed after `phase === 'done'` — the existing code does this already
  (`if (v.playerTime != null) { youTime.classList.add('done'); }`). Keep it; it is the confirmed
  "both times stay on the board" behaviour.
* **The single most important presentation item in this whole spec: paint the lines.** The real
  sport makes the judged line visible — "if you look at the race ramps on either side of the race
  ramp, **you see the white lines**" — and a 5-second penalty judged against an invisible line
  reads as random. `src/raceGuidance.ts` already builds the on-track guidance (the START/FINISH
  panels, `raceLaneRibbon`, `raceLaneArrows`, the beacon, the checkpoint posts) and `Race`'s
  `buildGuidance()` / `syncGuidance()` gate it. **Add two short white quads per `jumps[]` entry at
  `±halfWidthM` either side of the lane centreline across the ramp face**, in the same vertex
  style as the checkpoint posts. This is the one change that makes the rule legible.

### B6 — what NOT to do on obstacles

* **Do not wave the truck back or re-run the jump.** The real sport prices the miss at 5 s and the
  run continues.
* **Do not use "all four wheels".** The rule is both **front** tyres — confirmed a dozen times.
  The "at least two wheels from the same side" phrasing is the NR/CTPA **radio-control** 2017
  rulebook; do not port it.
* **Do not use the NR/CTPA 1-second penalty, or Bigfoot/Trigger King's +2 s.** Those are other
  bodies. Monster Jam is 5 s.
* **Do not apply the penalty as an immediate time splice mid-run** (i.e. do not add 5 s to
  `this.elapsed` while the truck is still driving). The real penalty is added to the *finished
  time*, and splicing `elapsed` would also corrupt `HEAT_GRACE` and the live gap display.
* **Do not disqualify on a missed ramp.** Only the red light disqualifies in Monster Jam racing;
  the RC series that DQs a missed ramp is a different sport.
* **Do not implement a turnpod.** A turnpod is a real prop at the apex of the arena time-trial
  course; there is no turnpod collider or prop in any of the 15 `racing.json` files, and the lanes
  are circuited around the levels' own props. Record the rule (§2.4), implement the **equivalent
  that the game can actually judge** — the out-of-lane rule below — and say so.
* **Do not add the field to `racing.json` only.** `sanitizeLayout()` drops it silently. Two passes
  have already been lost to that exact trap in this repo.
* **Do not re-measure the approved layouts.** `wmt-fargo-2026-racing` and `indy-2008-racing` are
  user-APPROVED and must not be re-authored. Emitting `jumps[]` changes the file hash but not the
  geometry — check the geometry fields (waypoints / start / finish / laps) are unchanged, and say
  so.

### B7 — the out-of-lane rule (the "driving around an obstacle" case the game CAN judge)

**CONFIRMED by broadcast as a real 5-second offence** ("Five-second penalty will be assessed on
El Toro Loco for getting out of the race lane"), and the game already has the data:

* each lane declares `width: 6.0` (m) in `racing.json`;
* `projectOnPath(lane.path, x, z, r.s, 45)` gives `s` and the lane point, so the perpendicular
  offset is one subtraction away — the docs already use exactly this measurement
  (`dist(lane0.start, lane1 path)`, and "the true perpendicular distance is what rejects a
  projection that snapped to the wrong part of a loop").

**Threshold, and the measured reason for it.** The docs record the AI's honest deviation floor
after the competitive-AI pass: **2.3–3.7 m** ("Deviation 2.3-3.7 m is the honest floor — it
accumulates inside corners at the plan's own corner speed"), and the per-track `ai.cornerGScale`
block exists precisely because some layouts make the AI run wide. So a threshold of
`width/2 = 3.0 m` would penalise the **shipped AI on every lap of every track**. Recommend:

* **threshold `lane.width/2 + 2.0` m (5.0 m)** and a **minimum excursion of 0.5 s**;
* **one penalty per excursion**, with a reset only after the truck is back inside for ~1 s (the
  same shape as the AI driver's own `AVOIDANCE` detour hysteresis);
* applied **at the finish** with the missed-ramp penalties, in the same `r.penalties` array.

Tag the 2.0 m margin `[EST]` and put the measured 2.3–3.7 m AI deviation in the comment — that
number is the reason the margin is 2 m and not 0. If a benchmark shows it firing on a clean AI
heat, raise it; it must be **0 fires on the 15-layout audit** before it ships.

---

## 7.3 (c) the other rules worth implementing

### C1 — race-lane impeding → the RII shut-off (small, AI-side only)

**The rule** (REPORTED, World Finals 2024): "Any time a truck impedes a race lane, no matter where
they're at, you get shut off." The RII is **CONFIRMED** on monsterjam.com as an engine kill on
every truck.

**Why this game has the problem already.** The docs record it in detail: on an arena oval "lane 1
is lane 0 shifted ALONG the straight and rotated half a lap, so **the AI's own racing line runs
through the PLAYER's grid slot once a lap**. A parked player therefore puts a stopped truck exactly
on the AI's line" — measured on Nashville as a 13.2 m/s square hit that threw **both** trucks over.
`AVOIDANCE` in `src/aiDriver.ts` already handles a stopped truck (it takes `opponentHint()`), and
`Race.aiSafety(dt)` is the existing per-step guard in `postStep()`'s `'racing'` branch.

**Implement:** inside `Race.aiSafety(dt)`, if the AI has been **stopped or inverted inside the
other lane's corridor for more than ~3 s**, treat it as shut off — kill its pedals permanently for
the heat (`ai.drive(0, 0, 1, 1)`) and record a DNF. That is the AI's own version of being shut off
for impeding, and it is a few lines next to code that already knows where the trucks are.

**What NOT to do:** do **not** shut the **player** off for parking in the AI's lane. The game's
answer to that is the AI's avoidance detour, which is measured and tuned (7.0 m/s pass speed, 8/8
clean). Adding a player shut-off would introduce a new and very frustrating way to lose a heat for
an act the player cannot easily see coming. Record the difference: the real sport has a human
official with a radio and a referee's judgement; this game does not.

### C2 — the winner is the lower penalised time, both times stay up

Already the code's behaviour: `endHeat()`'s `pt <= at` and `decideHeat()`'s `timeA < timeB`. **No
change to either function** — the only change is that the times they compare become penalised
times (B4). What to add is display: `playerRawTime` / `aiRawTime` in `RaceHudView` so the HUD can
show the real "11.85 +5 = 16.85".

**Tie rule:** none published (**UNCLEAR**). `decideHeat()` currently gives an exact tie to the
player (`if (timeA === timeB) heat.winner = A?.isPlayer ? heat.a : …`). Leave it and comment that
it is a game convention, not a rule.

### C3 — re-runs belong to a fault, and the game's only fault is a dropped start

**The rule** (§5.1): a production fault buys a re-run; a driver fault buys a disqualification.

**What to implement — almost nothing.** One guard: if the race's own light state is ever advanced
across a discontinuity (a resume from pause, a tab-out during the lights), **re-enter `'staged'`
rather than skipping to green**. That is the game's equivalent of the real mid-event fallback to
the video-board ribbons in the Anaheim 2025 case ("those lights will go yellow and then … flash
green when they are to go, so that way it's an even field on both the sides"): both drivers get the
same signal.

**What NOT to do:** no driver-caused re-run; no "double red light = re-run" (that is the NR/CTPA
radio-control rule, §1.3); do not make the start pausable (A6).

### C4 — lane choice: record it, do NOT build it

**The rule** (§1.5): the fastest qualifier / the faster of the two advancing trucks picks the lane,
and the left/blue lane is often genuinely faster.

**Why not to build it now.** The game has no qualifying round at all, and the player's lane is not
even a free choice — `sanitizeLayout()` sorts lanes so lane 0 is the player's, and the docs record
that the player's bracket slot "VARIES per track: 4 on detroit/atlanta, 2 on las-vegas". A lane
choice needs (a) a timed qualifying pass, (b) a per-round comparison of the two advancing trucks'
times, and (c) a lane swap that re-runs `placeOnGrid()` / `gridSlot()` / `assertUpright()`. That is
a bigger change than the ask.

**What the game already has that is fair.** `armHeat()` scales the AI's top speed by the lane-length
ratio and clamps it: `laneBalance = clamp(aiLaneLen / Math.max(1, playerLaneLen), 0.85, 1.15)`.
That handles lane **length**. It does not handle lane **speed** — and the real sport does not
either; it hands the faster lane to the faster truck. Say that in the doc rather than pretending
the game is symmetric.

**What NOT to do:** do not add a fake "lane choice" that swaps the two lanes when the lanes are
mirror images (they are, on most layouts, so the choice would be a no-op); do not re-author any
lane to equalise its speed — several layouts are user-APPROVED.

### C5 — the bracket: 8 trucks is real; two things are missing and should be named, not built

**What is already right.** `ROUND_NAMES` in `src/racing.ts` — QUARTERFINALS (4 heats), SEMIFINALS
(2), FINAL (1) — is an 8-truck single-elimination bracket, and 8 trucks drawn into a bracket with
"the fastest four winners advancing to the semi-final round" is a real Monster Jam arena format
(§4.3, Hampton/Rosemont/Green Bay 2026). **Do not change it.**

**One honest difference to name, not fix:** real 8-truck brackets seed on a **random draw**; this
one seeds by `truckRating()` with the pair order `[0, 7, 3, 4, 2, 5, 1, 6]` (1v8, 4v5, 3v6, 2v7).
Stadium-level Monster Jam does seed on points from the previous event, so a seeded bracket is a
real thing; the difference is that a real arena draw is random. Comment it; do not change it.

**Two rules the game does NOT have, both real, both deliberately deferred:**

* **The fastest loser** — CONFIRMED primary: "*Blake Granger (Max-D) was meant to compete against
  Coty Saucier (Dragon) in Round 2 but was a DNS, so **Brianna Mahon (Scooby-Doo) came back as the
  fastest loser from Round 1**.*" To implement it the bracket must be able to **un-eliminate** a
  loser of the previous round, which the current structure has no field for. `resolveRound()`
  already simulates every heat of a round (`simHeatTime`), so the times exist — but it also
  changes the player's experience of losing ("you lost, you're out") into "you lost, you might be
  back", which is a design decision, not a fix. **Recommend: record it, do not build it.**
* **Byes** — CONFIRMED primary in the World Finals results pages ("1st ROUND BYE – …"), and
  REPORTED repeatedly in the stadium format ("12 drivers … four drivers have an automatic buy-in
  into round two… first up, eight trucks"). `BracketHeat` has no bye representation. Same
  recommendation.

**What NOT to do:** do not grow the bracket to 12 or 24 to match the stadium/World Finals formats.
The 8-truck bracket is real *and* it is the right size for a game where the player drives their own
heat; the 12- and 24-truck brackets exist because a real event has 20+ trucks in the building.

### C6 — the time-trial format is a real Monster Jam format this game does not have

"it's driver against the clock, which means **the driver with the fastest time** will take the
first eight points of the event and the racing win" — the arena format, verbatim, at a dozen
events, and Wikipedia's "at very small arenas, 'time trial' racing is instead used". In that
format **the 5-second penalty is the entire game** (every run is compared on its penalised time),
and the display is a leaderboard with a "**time to beat**".

Out of scope for this change, but worth recording because the implementation in §7.2 is
format-independent: **a time-trial mode would need no new rule code at all** — the same
`jumps[]` + `r.penalties` + penalised-time-at-finish model produces "official time 16.850, time to
beat 16.044" directly.

---

## 7.4 (d) the change list, item by item

| # | item | existing function / field touched (file + name) | data the lanes do not carry yet, and how `build_race_lanes.py` gets it | what NOT to do |
|---|---|---|---|---|
| **A1** | start light state machine owns the go | `src/racing.ts`: `Race.postStep` (the `if (this.phase === 'grid')` branch), `Race.armHeat` (resets), new fields `startLight` / `startT` / `holdT`. `src/game.ts`: `Game.startCountdown` (do not set `countdown = 3.0` when `raceMode`) | none — this is timing only | do not keep `Game.update`'s countdown as the race start; `raceMode` does **not** guard it (the guard sits after the countdown branch) |
| **A2** | HUD tree is a 3-lamp state, not a 3-2-1 | `src/raceHud.ts`: `createRaceHud`'s `tree` / `bulbs` loop and the `clampInt(3 - Math.ceil(v.countdown) + 1, 0, 3)` update line; `RaceHudView.countdown` → deprecated, add `startLight` / `startLightT`; `Race.view()` | none | do not light the bulbs cumulatively; do not keep any `3 - Math.ceil(...)` arithmetic |
| **A3** | red light = disqualification | `src/racing.ts`: `Race.postStep` `'grid'` branch (detect), `Race.endHeat` / `Race.finishHeat` (reuse as-is), `this.playerTime = null` → `decideHeat`'s `timeA == null` path. `this.hud.banner('RED LIGHT — DISQUALIFIED', 'lose')` | none — but the reaction baseline must be taken at `'staged'`, because the trucks settle 0.81–0.86 m on a slope grid before the lights | do not apply a time penalty; do not re-run; do not test `s > 0` against the **spawn** pose |
| **A4** | reaction time shown, never judged | `src/racing.ts`: `Runner` interface + `newRunner` (add `react`, `penalties`), `Race` (add `playerReact` / `aiReact`, reset in `armHeat`), `postStep` `'racing'` branch (measure), `Race.view()` | none | do not turn RT into a penalty or a bonus; do not print a number the sport does not publish as if it were one |
| **A5** | the AI has its own RT | `src/racing.ts`: `Race.preStep` (the `if (this.phase === 'grid') { ai.drive(0,0,1,1); return; }` hold), `Race.armHeat` (derive from `opp.rating` next to the existing `const rating = …`); new `aiHoldS` | none | do not let the AI red-light; do not touch `aiBand` / `laneBalance` |
| **A6** | (guard rails) | `src/main.ts` `startFlow` (race branch), `ui.setCountdown`, the pause check `game.phase !== 'running' && game.phase !== 'countdown'` | none | do not make the lights pausable; do not remove freestyle's countdown |
| **B1** | 5 s per missed ramp | new rule code only | — | — |
| **B2** | the lane carries its jump list | `src/racing.ts`: `RaceLaneDef` (add `jumps?`), **`sanitizeLayout()` (must carry it — the sanitiser trap)**, `buildLaneRuns` (`LaneRun` needs the jumps, or read `def.jumps`) | `lanes[i].jumps[] = {s0,s1,apexS,apexM,halfWidthM,from,to,apexAt}` — from the **existing** 0.25 m `lane_ramp_turns()` scan (it already yields `arc s` + `apex` + `crestRollM`) and the existing `jump_report` 0.30 m threshold; emit on the lane, keep `verify.laneJumps` | do not add it to `racing.json` only; do not re-author fargo/indy; do not use a collider |
| **B3** | detect the miss | `src/racing.ts`: `Race.syncRunner` `detect` branch, beside the `lane.checkpoints` loop; needs a lateral offset (available from `projectOnPath`), and `TRUCK.track/2` = 1.3589 m | `halfWidthM` per jump (measured face, fallback `lane.width/2`) | do not judge the truck's centre — judge **both front tyres**; do not use "all four wheels"; do not use 1 s or 2 s |
| **B4** | apply at the finish | `src/racing.ts`: `Race.syncRunner` finish block (`r.time = this.elapsed;` → raw + penalised), new `playerRawTime` / `aiRawTime` on `Race`, cleared in `armHeat` | — | do not splice `this.elapsed` mid-run; do not touch `endHeat` / `decideHeat` (and especially not while the sibling agent is in them); watch the `HEAT_GRACE` comparison |
| **B5** | the HUD says the sentence | `src/raceHud.ts`: `#rhYouTime` / `#rhAiTime` / add `#rhReact`; `RaceHudView` add `playerPenaltyS` / `aiPenaltyS` / `playerRawTime` / `aiRawTime`; `Race.view()`; `banner(…, 'info')` | — | do not use `'lose'` for a penalty; do not hide the raw time |
| **B5b** | **paint the ramp lines** | `src/racing.ts`: `Race.buildGuidance()` / `syncGuidance()`; `src/raceGuidance.ts` (two quads per jump at `±halfWidthM`) | the same `jumps[]` + `halfWidthM` | do this — a 5 s penalty judged against an invisible line reads as random |
| **B7** | out-of-lane = 5 s | `src/racing.ts`: `Race.syncRunner` (lateral offset), `r.penalties`, applied in the B4 finish block | `lane.width` already exists (6.0 m) | do not use `width/2` — the shipped AI's measured deviation floor is 2.3–3.7 m; use `width/2 + 2.0` m and demand **0 fires** on the 15-layout audit. **Corner leniency added in §9.9**: the threshold is a precomputed per-lane table (`halfWidth + 2 + swing(R)`), 5.00 m on a straight → 6.0–7.5 m in the corners |
| **C1** | AI shut off for impeding | `src/racing.ts`: `Race.aiSafety` | none | do not add a player shut-off |
| **C2** | penalised time decides, both shown | no change to `endHeat` / `decideHeat`; display only | — | do not invent a tie rule and call it Monster Jam |
| **C3** | re-enter `'staged'` on a resume | `Race.postStep` start state machine | — | no driver-caused re-run; no double-red re-run |
| **C4** | lane choice | — | — | do not build it; do not re-author a lane to equalise speed |
| **C5** | bracket | — (already correct) | — | do not grow the bracket; do not build fastest-loser or byes |

---

## 7.5 Verification — how to prove it, with the probes that already exist

The `__RACE` handle (`installRaceHandle` in `src/racing.ts`) already exposes everything needed.
Per the skill's own verify recipe, one fresh page per run (the sim is deterministic, but the arena
is not — "props stay wrecked between heats inside ONE page"), and mute with
`localStorage['mj-mute-v1'] = '1'` **before** boot.

1. **The tree, per state.** Arm a heat and step the sim in ~6-frame slices; log
   `__RACE.state().startLight` (add it to `state()`) and confirm the order
   `hold → fire → staged → green`, that the total is ≤ 4.0 s, and that `phase` stays `'grid'`
   until `green`.
2. **Red light.** `__MJ.place()` the truck 0.5 m ahead of its grid slot during `'staged'` → expect
   `phase === 'done'`, `playerTime === null`, `winner === 'ai'`, `bracket().rounds[0].heats[playerHeat].winner === heat.b`,
   and the career hook reporting `dnf: true`. Then repeat on a **slope grid** (`glendale-wf-racing`,
   `grid: { slope: true }`) with the truck NOT moved → expect **no** red light (this is the
   settle-drift trap; the docs measure 0.81–0.86 m of settle in the first 1.2 s there).
3. **Reaction time.** Step a heat and read `state().player.react` / `state().ai.react`; confirm the
   AI's is inside the clamp and correlates with `opp.rating`; confirm the player's is ~0 when the
   player is on the throttle from the green.
4. **A missed ramp.** With a `jumps[]` entry at `s1 = x` on lane 0, `__MJ.place()` the truck
   3 m **beside** its lane at `s = x` and drive it across the far edge → expect exactly one
   `missedRamp` penalty and `playerTime === playerRawTime + 5`. Then drive it **on** the lane and
   expect zero.
5. **Penalty in the bracket.** Run a heat where the player is 2 s faster raw but takes two missed
   ramps → expect `winner === 'ai'` with `+10` on the player's time, and the bracket to advance the
   AI. That is the §2.9 rule end to end.
6. **`__RACE.finishForTest(seconds)` still works.** It burns 420 physics steps waiting for
   `race.phase !== 'grid'`; if the start sequence were longer than ~7 s the helper would silently
   time out and report a lap that never started. Keep the sequence ≤ 4 s and re-run
   `finishForTest` on one open layout and one oval layout.
7. **The AI is not a free win.** With the player parked (brake+handbrake from arm) and hitting the
   throttle 0.3 s after green, measure the RT difference over 5 heats; the player should win the
   start roughly half the time on a mid-rating opponent and never on a 1.14 one.
8. **The 15-layout audit.** Per the skill: `__TRACKS.select(id)` → wait `__MJBOOT.state.done` →
   `__RACE.clear(); await __RACE.start()` → step with the player parked AND off-lane
   (`harness4.js` `parkAway: true` — "an audit with the player parked measures the lane
   COLLINEARITY, not the AI's driving") → confirm **0 missed-ramp penalties and 0 out-of-lane
   penalties** for the AI on every layout, and report the `jumps[]` count per lane. A rule that
   fires on the shipped AI is a rule with a wrong threshold, not a rule.
9. **The approved files did not move.** `sha256` `wmt-fargo-2026-racing` and `indy-2008-racing`
   before/after; confirm the *geometry* (waypoints, start, finish, laps, lapLength) is byte-identical
   and that only the new `jumps` key differs. Say which in the commit message.

---

## 8. Sources

**Primary — Monster Jam / Feld Entertainment / USHRA**

1. Monster Jam 101 — "RACING COMPETITION … prescribed course … first advancing … only two trucks
   remain … finals … may be preceded by qualifying to establish brackets." —
   <https://www.monsterjam.com/en-us/monster-jam-101/>
2. Monster Jam Lingo — "**RED LIGHT:** Leave the starting line before the light turns green,
   resulting in disqualification."; "**STAGED:** Ready to start an event."; "**HOLESHOT:** being
   the first vehicle off the starting line; getting an immediate advantage over an opponent." —
   <https://www.monsterjam.com/en-us/monster-jam-lingo/>
3. Monster Jam FAQ — "Each Monster Jam event will always include Racing, 2 Wheel Skills and
   Freestyle." — <https://www.monsterjam.com/en-us/faq/>
4. USITT / Visual Productions — Chuck Weber, **Senior Manager of Lighting Operations, Feld
   Entertainment**, on the three-light driver-signalling system, the stand officials' remote
   triggers, and the recovery indication —
   <https://www.usitt.org/news/visual-productions-cuecore3-and-kiosc-app-power-lighting-control-for-feld-entertainments-monster-jam>
5. World Finals XXV news — fastest qualifier / lane preference / "the left/blue lane proved
   fastest" —
   <https://www.monsterjam.com/en-us/news/triton-robbins-advances-his-way-into-monster-jam-world-finals-xxv/>
6. World Finals XXV qualifying recap — qualifying times, LCQ byes —
   <https://www.monsterjam.com/en-us/news/qualifying-recap-blake-granger-fastest-cole-venard-and-matt-cody-race-their-way-in/>
7. World Finals results, 3 Jul 2026 — "1st ROUND BYE –", Round 01 (6 heats), Round 02, SF, Final —
   <https://www.monsterjam.com/en-us/results/monster-jam-world-finals-july-3-2026/>
8. World Finals results, 2 Jul 2026 — "Fast qualifier: Son-uva Digger … 33.544" —
   <https://www.monsterjam.com/en-us/results/monster-jam-world-finals-july-2-2026/>
9. World Finals results, 3 Jul 2025 — "1st ROUND BYE – …" (four of them); "**/DNF**" as the
   retirement format —
   <https://www.monsterjam.com/en-us/results/monster-jam-world-finals-thursday-july-3-2025/>
10. World Finals XXIII history — "**came back as the fastest loser from Round 1**" —
    <https://www.monsterjam.com/en-us/world_finals_history/monster-jam-world-finals-xxiii/>
11. *Inside Monster Jam* podcast, World Finals XXV preview — lane choice, "the key to it is going
    to be fast in qualifying so that way you get the lane choice early" —
    <https://podcast.monsterjam.com/2047446/episodes/19436643-season-5-episode-10-world-finals-xxv-preview>
12. Monster Jam's own full-event broadcasts (the 5-second rule, the turnpod rule, the white lines,
    the light sequence, the penalised-time winner). The ones quoted above:
    [WF XXI 2022](https://www.youtube.com/watch?v=0etgGA_rKOo) ·
    [Atlanta Apr 2026 #1](https://www.youtube.com/watch?v=bbQyyXwnjkI) ·
    [Atlanta Apr 2026 #2](https://www.youtube.com/watch?v=n8r2ecV643c) ·
    [Edmonton Aug 2026 #1](https://www.youtube.com/watch?v=K6xHzDUVT_w) ·
    [Edmonton Aug 2026 #2](https://www.youtube.com/watch?v=_oqD8PHuH1k) ·
    [Syracuse Oct 2026](https://www.youtube.com/watch?v=EpWQj7g2ax4) ·
    [Houston Oct 2026](https://www.youtube.com/watch?v=fRM_TIR339s) ·
    [Hamilton Apr 2026](https://www.youtube.com/watch?v=p4nENdgcF6M) ·
    [Cleveland Feb 2025](https://www.youtube.com/watch?v=wx6QY-K7w2Y) ·
    [San Jose Aug 2024](https://www.youtube.com/watch?v=EaBzoh1Af9M) ·
    [Belmont Park Feb 2025](https://www.youtube.com/watch?v=9Z0yijrup6s) ·
    [Anaheim Jan 2025](https://www.youtube.com/watch?v=a6q0FCppbws) ·
    [Las Vegas Jul 2026](https://www.youtube.com/watch?v=brenQJ4oeF0) ·
    [St. Paul Jul 2025](https://www.youtube.com/watch?v=P5TkcFRaGWM) ·
    [Lexington Jun 2024](https://www.youtube.com/watch?v=_xikgqCh1gU) ·
    [Pensacola May 2025](https://www.youtube.com/watch?v=TeIsIhnFrx8) ·
    [Detroit 2022](https://www.youtube.com/watch?v=c5iabVRPA04) ·
    [Orlando Aug 2025](https://www.youtube.com/watch?v=v3jhwzyLqdE) ·
    [Manchester May 2026](https://www.youtube.com/watch?v=taalKgWXwo8) ·
    [WF 2024 (race-lane impeding / RII)](https://www.youtube.com/watch?v=kl2WJwmqd-A) ·
    [Anaheim Feb 2025 (light fault / ribbons)](https://www.youtube.com/watch?v=NpGRek-QE3A) ·
    [Glasgow Sep 2024](https://www.youtube.com/watch?v=mdTLqYAw9Go) ·
    [WF 2025 Qualifying](https://www.youtube.com/watch?v=JusS1bupN6s) ·
    [Foxborough Jul 2026](https://www.youtube.com/watch?v=OaIdT1_X3Zk) ·
    [San Antonio Jan 2025](https://www.youtube.com/watch?v=uu9EieN0Rco) ·
    [Austin Jun 2024](https://www.youtube.com/watch?v=-T-x3KH7-vE) ·
    [Hampton VA 2026](https://www.youtube.com/watch?v=QjL4a5WpuoY) ·
    [El Paso Mar 2026](https://www.youtube.com/watch?v=ojsHOFdD-0k) ·
    [Arlington Oct 2026](https://www.youtube.com/watch?v=5xllImNVPJE) ·
    [Wilkes-Barre Mar 2026](https://www.youtube.com/watch?v=emXZDGUW-ro) ·
    [WF XXII 2023](https://www.youtube.com/watch?v=1szKRS42Wi0)

**Secondary**

13. MotorTrend, "Why Monster Jam Is America's Most Underrated Motorsports Series" — "trucks line up
    either side by side or at opposite ends of an arena"; "When the lights turn green, they launch
    full throttle into timed racing"; "Miss a turn or jump, and the time penalties are steep";
    "**roll the truck over, and you're disqualified**"; USHRA as the sanctioning body —
    <https://www.motortrend.com/features/what-is-monster-jam-all-about-monster-truck-racing>
14. HowStuffWorks, "How Monster Jam Works" — "**The two drivers are positioned in the 'Thunder
    Alley' staging area and take off on a light**"; "Trucks that false-start (by taking off before
    the light) or that break down on the course automatically lose"; "the tracks generally
    **require drivers to complete at least one jump**"; "**Photo finishes are common** … the same
    cameras used for photo finishes in the Olympics" —
    <https://auto.howstuffworks.com/auto-racing/motorsports/monster-jam.htm>
15. Wikipedia, "Monster Jam" — "traditional heads-up tournament racing, where the first truck to
    cross the finish line moves onto the next round"; "**At very small arenas, 'time trial' racing
    is instead used**" — <https://en.wikipedia.org/wiki/Monster_Jam>
16. JConcepts, World Finals XX event report — the red light that decided the 2019 final —
    <https://blog.jconcepts.net/2019/05/jconcepts-at-the-monster-jam-world-finals-xx/>
17. Andscape — "Musawwir's final round ended with **a disqualification for starting before the
    green light**" —
    <https://andscape.com/features/bari-musawwir-is-racing-to-fame-in-monster-jam-competition/>
18. "Monster Jam's Most Controversial Moments" — Musawwir on rolling out of the staging beam; the
    World Finals 15 shut-off and re-run; the missed-green re-run —
    <https://www.youtube.com/watch?v=N8pnXBFpw7w>
19. ESPN — "tech officials … are the ones who are also **holding the RII, a remote ignition
    interrupter**" —
    <http://www.espn.com/espn/feature/story/_/page/180425-espnW/experience-monster-jam-world-finals-female-driver-krysten-anderson>
20. AllMonster — red-lighting calls in Grave Digger / Bigfoot history —
    <http://www.allmonster.com/2013/09/grave-digger-vs-bigfoot-full-circle-part-1/>
21. Monster Trucks Wiki — the incident log (missed the ramp and lost the race; the turnpod penalty
    deciding a race; barriers and retirements) —
    <https://monstertruck.fandom.com/wiki/Unusual_Monster_Truck_Incidents>
22. Monster Trucks Wiki, World Finals XXII / XXIII — round-by-round results, byes, fastest losers —
    <https://monstertruck.fandom.com/wiki/Monster_Jam_World_Finals_XXIII>
23. RacingJunk, "Staging Basics for Beginners" — the Christmas-tree sequence, pre-stage/stage,
    and the reaction-time scale used as the analogue in §1.4 —
    <https://www.racingjunk.com/news/staging-basics-for-beginners/>

**Other sanctioning bodies — cited for contrast, NOT Monster Jam rules.** All three are
**radio-control**; their penalty numbers are different on purpose.

24. NR/CTPA *Official Monster Truck Racing Rulebook* (2026) — "Failure to properly enter the
    leading edge ramp will result in a **1 second penalty**"; "intentionally missing obstacles will
    result in a **disqualification**"; "Crossing the center line with more than two full tires will
    result in a disqualification"; "Red lighting the tree … will count as a disqualification …
    In elimination a double red light will result in a rerun"; "During elimination racing not
    finishing will result in a loss if the other lane is able to finish" —
    <http://nrctpa.org/wp/wp-content/uploads/2026/02/2026-NRCTPA-Monster-Truck-Racing-Rule-Book.pdf>
    (2017 edition: "**at least two wheels from the same side** of the vehicle must pass over
    obstacle … a 1 second penalty … In elimination racing a missed obstacle or knocked over pylon
    will result in a disqualification" —
    <http://nrctpa.org/wp/wp-content/uploads/2013/06/2017rulebook.pdf>)
25. RCMTRS rules package — "**Both front tires do not contact ramp – 5 second penalty per
    instance**" (note: the same 5 s as Monster Jam); "**False Start/Red Light – Time disallowed**"
    (a different penalty from Monster Jam's disqualification) —
    <https://teamcpe.com/index.php?route=product/product&product_id=2081>
26. NorCal RC Monster Truck Racing Series — "Truck must have **both front tires** up the ramp or a
    **5 second penalty** is assessed for each violation"; "If a truck misses a ramp in their lane
    completely or goes off opponent lane's ramp, truck is disqualified"; "Leaving before the green
    light/go signal will result in disqualification. **If both trucks jump, race will be re-run**";
    "If both trucks roll over and neither cross the finish line, race will be re-run with racers
    switching lanes"; "If both trucks are assessed a penalty for failing to get both tires up the
    ramp, the penalties offset. If multiple penalties occur, **the truck with the least amount will
    be declared the winner**" —
    <https://californiarcmonstertrucks.wordpress.com/event-rules-points/>
27. Bigfoot 4x4 / Trigger King R/C Open House rules — "**+2 seconds** added to a run time for
    hitting a turning pole … or failing to put two front tires on a ramp"; "Leaving your lane and
    causing another driver to adjust course, in any fashion … will result in immediate
    disqualification from the round, thus awarding the win to the other vehicle"; "If both trucks
    DNF or DQ then the race will be rerun until there is a winner" — the **clearest full statement
    of the lane/pairing logic** found anywhere, which is why it is quoted, and it is still RC —
    <https://bigfoot-4x4.myshopify.com/pages/tk-rules>

**In-repo references**

28. `docs/SHIFT-POINT-RESEARCH.md` — the house style for a research doc (tags, summary table,
    numbers, "say what is unverified").
29. `docs/QUEUED-WORK.md` — the running in-flight / queued list.
30. The `monster-jam-finale` skill's `references/race-lanes.md` — the measured facts this spec
    leans on: the sanitiser trap in `sanitizeLayout()`, the `loadTrackIndex()` field-list trap,
    the 0.81–0.86 m grid settle on a slope grid, the 2.3–3.7 m AI deviation floor, the
    `laneBalance` 0.85–1.15 clamp, the `AVOIDANCE` detour, the approved-layout sign-offs
    (`wmt-fargo-2026-racing`, `indy-2008-racing`), the `finishForTest` 420-step light burn, and
    the "player parked measures lane collinearity, not the AI's driving" audit rule.

---

# 9. WHAT WAS IMPLEMENTED (this pass)

Everything in §7 was implemented except the items listed in §9.7. Every number below was measured
live on the dev server, one fresh page per track, muted (`mj-mute-v1`), through
`__RACE` / `__MJ.stepSim`; the scratch probes are in
`<scratch>/mj/race-rules/` (`lib.py`, `audit.js`, `jump_lap.js`, `jump_probe.js`,
`check_geometry.py`, `inject_jumps.py`, `measure_faces.py`).

## 9.1 (A) The light start

* `src/racing.ts` owns the tree now: `startLight: 'dark'|'hold'|'fire'|'staged'|'green'|'foul'`,
  driven by `startSeqT` in `postStep`'s `'grid'` branch, and it sets `game.phase = 'running'` **at
  the green** (that assignment is what opens the player's pedals, main.ts gates `truck.drive` on
  `game.phase === 'running'`).
* `LIGHT_HOLD_S` 0.8 + `LIGHT_FIRE_S` 0.6 + a per-heat `staged` hold of 0.5–1.5 s drawn from the
  bracket seed → a total of **1.98–2.81 s** across the 15 layouts (measured), comfortably inside the
  4.0 s budget `__RACE.finishForTest`'s 420-step burn needs. Houston: `hold@0.01 → fire@0.81 →
  staged@1.41 → green@2.34`.
* `src/game.ts`: the countdown branch of `Game.update` is guarded with
  `!(this.raceMode && !this.raceCountdown)` and `startCountdown()` sets `countdown = 0` for a race
  heat — **the trap in §7.1 is fixed at the right place**. Freestyle and skills are untouched
  (verified: 3.0 s countdown → `running`; skills still 60 s). **NET RACE keeps the Game's countdown**
  (`Game.raceCountdown`, set by `startNetHeat`): it holds 3.0 at 3.0 until `netStartAt` and uses the
  flip as its starting gun — without that flag the guard would have hung a net match in `'grid'`.
* `src/raceHud.ts`: the `3 - Math.ceil(v.countdown) + 1` arithmetic and `clampInt()` are gone. The
  three `<b>` are a one-lamp-at-a-time column (hold = red, fire = amber, staged = amber blinking,
  green = green, foul = red blinking). `RaceHudView.countdown` is `@deprecated` and `view()` returns
  0. Added `startLight`, `startLightT`, `playerReact`, `aiReact`, `playerPenaltyS`, `aiPenaltyS`,
  `playerRawTime`, `aiRawTime`.

## 9.2 (B) Red light, and the reaction time

* Red light = **disqualification**, Monster Jam's own glossary rule. It is judged in
  `Race.checkRedLight()` from `runners[0].s` (already computed for free on every grid frame), with
  **two** tests, because one is not enough (both were needed; the first cut red-lit a parked truck):
  * **(a) the line** — from `'staged'` on, the truck's first STILL frame locks the baseline and it is
    never re-based; 0.35 m of travel after that is a launch.
  * **(b) the slot** — at any time before the green, `s` may not exceed
    `gridShift + grid slot relief + 0.35 m`. The relief is the measured height range under the tyre
    envelope of that slot (glendale 1.697 m, flat grids 0.00–0.05 m) and it is the bound on the
    settle. This is also what closes the "launch, then re-park 3 m up the lane" loophole in (a).
  * **THE SETTLE, MEASURED (the trap):** on `glendale-wf-racing`'s slope grid the truck settles
    **1.13 m FORWARD** in the first 0.8 s at a peak of ~2.4 m/s — as fast as a gentle launch — and
    is then at rest to the millimetre. A velocity threshold cannot separate the two; only timing
    can, which is why the lock is taken at `'staged'` (1.4 s) and not earlier.
* On the foul: `startLight = 'foul'`, `playerTime = null`, `r.time = null`, banner
  **RED LIGHT — DISQUALIFIED**, and the tree still runs to its green (the other driver is entitled to
  the same signal). The heat ends the moment the AI posts a time, so the bracket gets a real time for
  the other truck. Measured on Houston: foul at `seqT` 1.775 (0.37 s after `staged`) at 0.35 m;
  end state `playerTime null`, `playerRawTime null`, `aiTime 16.375`, `winner 'ai'`, the bracket heat
  `{a: 4, b: 5, timeA: 16.375, timeB: null, winner: 4}` — **no bracket change was needed**.
* **The pedals have to be live on the lights for a red light to exist** — see §9.6 (one `main.ts`
  change). A driver who touches nothing stays held, so a slope grid does not roll away.
* Reaction time = seconds from green to the first 0.05 m of forward travel (`REACT_EPS_M`), measured
  for both trucks, **shown and never judged**, with Monster Jam's own glossary word:
  `RT 0.192 / OPP RT 0.333 / HOLESHOT` for a launch on the green and
  `RT 0.633 / OPP RT 0.333 / OFF THE LINE +0.30` for a 0.45 s late one (measured).

## 9.3 (C) The AI's own reaction

`aiHoldS = clamp(0.18 + (1 - rating) * 0.30, 0.05, 0.45)` from `BracketTruck.rating`, used by the
existing `'grid'` hold in `preStep`, which now also covers `elapsed < aiHoldS`. Measured across the
15 layouts: **0.144–0.197 s** of hold (e.g. KnuckleHead at 1.1203 → 0.144, 0.18 + (1 - 1.1203) *
0.30 = 0.1439) and a recorded reaction of **0.275–0.425 s** (hold + the truck's own launch lag).
**The AI never red-lights** — a deliberate difference, in the code comment and here.

## 9.4 (D) The 5-second missed-obstacle penalty

* **The data.** `tools/build_race_lanes.py` gained `lane_jump_rules()` (the same 0.30 m threshold and
  0.25 m walk as `verify.laneJumps`, re-expressed in arc length) and writes `lanes[].jumps`. It
  emits `s0, s1, apexS, apexM, halfWidthM, faceM, runM, from, to, apexAt`. `RaceLaneDef` and
  **`sanitizeLayout()`** both carry `jumps` (and `width`) — the sanitiser trap.
* **Three kinds of run are NOT an obstacle** (each would otherwise fire on a truck that did nothing
  wrong): the grid pad (`s0 < 6 m`: allegiant 0–2.5, nashville 0–5.25, tacoma 2.75–7.75), the arena
  pad (a run over half the lap: las-vegas's lane is one 122.2 m run on the level's own pad), and a
  whoop/ripple (`< 4 m` long or `< 0.60 m` high).
  **That last filter is where the measurement earned its place:** indy's six runs per lane are its
  rim whoops (0.48–0.59 m high, 2.5–3.2 m long) and atlanta-2009's is a 0.68 m ridge 2.2 m long.
  Judged as ramps, indy fired **FOUR 5-second penalties on the shipped AI** in one clean heat — it
  runs 1.65–1.86 m off its own centreline through the last two whoops, putting its outer front tyre
  0.01–0.22 m outside a lane-edge line. Both tracks' racing lines cross no ramp at all, so they ship
  `jumps: []` and the rule is inert there.
* **`halfWidthM` is the lane's own `width / 2`** (3.0 m on 14 layouts, 3.585 m on world-finals-25).
  `faceM` is what the dirt measures at the apex and is reported only: it reads 0.25–14 m on the same
  tracks (an apex on a hillside measures 0.75 m on one side), so it is not a line anybody can judge.
* **The judge is BOTH FRONT TYRES**: `|lat| + TRUCK.track / 2 > halfWidthM`, where `lat` is
  `projectOnPath`'s own `dist` (no extra geometry, no allocation) and `TRUCK.track / 2` = 1.3589 m.
  Measured boundary on houston's 3.0 m face: 1.50 m off → outer tyre at 2.859 m → **no penalty**;
  1.65 m off → 3.009 m → **penalty**. (A centre-line judge would need 3.0 m, so the two rules are
  1.64 m apart and the front-tyre one is the rule.)
* **Once per ramp per lap, at the far edge**, walking the laps explicitly (`jumpLap[i]`), which is
  what catches nashville's second ramp: its `s1` is 0.02 m before the lap boundary and a 15 m/s truck
  steps 0.125 m a frame. Nashville driven 3.2 m off-lane over 65–250 m booked exactly **three**
  penalties (81.5 lap 0, 148.25 lap 0 boundary, 229.77 lap 1) = +15 s.
* **Applied at the finish**: `r.time` is the raw clock, `playerTime`/`aiTime` are `raw + sum(penalties)`
  and those are what `endHeat()`/`decideHeat()` compare — no change to either function. Houston: a
  clean lap `3.267 → 3.267`; around one ramp `3.267 → 8.267` (+5.0) with the HUD showing `8.27` and
  `3.27 +5` and the banner `5-SECOND PENALTY — MISSED RAMP`; around both → `+10`.
  **The bracket records the penalised time**: QF heat `{timeA 16.375, timeB 13.267, winner player}`.
* **Nothing is judged after the run is decided** — a truck that coasts past the end of the lane has
  an unbounded offset. Before that guard a clean lap booked a third 5 s for coasting (HUD `3.27 +15`
  under an official 13.27).
* `__RACE.state().lanes[].jumps` and `state().player/ai.penalties` expose all of it.
* The penalty is a `banner(..., 'info')`, one per offence, and the 0.25 s/0.5 s out-of-lane latch is
  unchanged by it.

## 9.5 (E) The white lines are painted, and (F) the out-of-lane rule

* `src/raceGuidance.ts` draws **two white strips per ramp at ±`halfWidthM`** from `s0` to `s1`,
  draped on the dirt, on every lap — one static mesh (`raceRampLines`), +1 draw call on the 7 layouts
  that have ramps and **nothing per frame** (no code in `update()` touches it). Guidance stats:
  drawCalls **4 → 5**, tris 316 → 408 (houston), 354 → 422 (allegiant), 820 → 820 (indy, 0 ramps).
  A screenshot from the driver's seat confirms the two bright white lines run up the ramp face and
  over the crest at the lane's edges.
* Out-of-lane: `lane.halfWidthM + 2.0 m` = 5.0 m on a 6 m lane, 0.5 s minimum, one per excursion,
  re-armed after 1.0 s back inside. Measured: 4.9 m off for 75 m → **no penalty**; 6.5 m off → one
  (+5.0); 8.0 m off → still one. **SUPERSEDED IN CORNERS by §9.9** — the 5.0 m constant is now the
  STRAIGHT value and the corner value is 6.0–7.5 m depending on how tight the corner is.
* **The 15-layout AI audit (player parked AWAY, the AI's own driving): 0 missed-ramp penalties,
  0 out-of-lane penalties, 0 s over the limit, 0 respawns, on every layout.** Worst AI offset
  2.59–4.76 m (fargo 3.89, atlanta-25-freestyle 4.76) against the 5.0 m line.

## 9.9 THE TURN ALLOWANCE — the out-of-lane rule follows the corner

The user: *"Give more leniency on the turns as you kinda have to go wide on them, or sometimes you
can cut them a little short. There can be some more leniency on the turns."* The rule was one
constant measured from the lane CENTRELINE, and a racing line is not the centreline: you run wide
at the exit and you cut the apex on the inside. So the threshold is now a function of the lane.

### The formula (derived, not tuned)

    allowance(s) = halfWidth + OUT_OF_LANE_MARGIN_M (2.0) + swing(R(s))
    swing(R)     = min(halfWidth, halfWidth * Rv / R)          Rv = TURN_LOCK_RADIUS_M

`Rv` is the truck's own turn-in limit: `TRUCK.wheelbase / tan(TRUCK.frontSteer)` =
3.048 / tan(0.52 rad) = **5.32 m** (the "5.32 m lock" the lane audits quote). A vehicle whose
achievable curvature is bounded by 1/Rv cannot follow a lane arc of radius R: the curvature error
(1/Rv − 1/R) integrates twice into lateral offset over the corner's own arc, and the fraction of
the lane half-width that has to be absorbed outside the lane to do it is `halfWidth × Rv / R` —
a whole half-width at the truck's own lock radius, half of it in a corner twice the lock radius,
**zero on a straight**. The `min(halfWidth, …)` cap stops a curvature spike buying more than one
lane half-width. Every corner on all 15 layouts is taken below 11.2 m/s (`steerSpeedScale` is 1.0
there — the AI's own plan puts corner speeds at 6.2–9.8 m/s), so the full-lock radius is the right
Rv; a truck at 14 m/s has less lock and needs MORE room, so this is the conservative end.

`R(s)` is the curvature the AI's lane model already computes — 0.5 m samples, a 4 m Menger stencil
over ±`AI_TUNING.curvSpan` (2.0 m), a moving average over ±`AI_TUNING.curvSmooth` (1.0 m), two
passes, clamped to 1/`minRadius` (2.6 m). That is the corner the TRUCK is asked to hold, measured
on the same polyline `projectOnPath()` measures `lat` against (the tool's own `min_radius()` 2.5 m
stencil reads 9–12 % tighter; it is the `verify.minRadiusM` number, not the judge's).

**PRECOMPUTED ONCE PER HEAT** in `buildLaneRuns()` (`buildTurnAllowance()`), stored on the lane as
`turnAllow: Float32Array` at 0.5 m spacing (410 samples on allegiant's 204 m lane, 1 022 on
tacoma's 510 m). The judge in `syncRunner` is **one array read** — no curvature maths, no
allocation, nothing per step. Kept unchanged: the 5-second penalty, the 0.5 s hold, one penalty
per excursion, the 1.0 s re-arm, and "nothing is judged after the finish".

### The numbers, all 15 layouts (`python tools/build_race_lanes.py allowance`)

Straight value 5.00 m everywhere except world-finals-25 (7.17 m lane → 5.58 m). Corner values:

| track | tightest R | old | new | s ranges (allowance @ R) |
|---|---|---|---|---|
| allegiant-2026-racing | 8.86 | 5.00 | **6.80** | 58–91, 164–198 (both R8.9) |
| las-vegas-fs-mania | 8.45 / 13.25 | 5.00 | **6.89** / 6.21 | lane 0: 15–35, 63–103 (R8.4) |
| sunrise-2026-racing | 9.29 | 5.00 | **6.72** | 4 corners, 16–58 … 236–278 (R9.3) |
| wmt-albuquerque-2026-racing | 9.80 | 5.00 | **6.63** | 4–8 corners (R9.8) |
| world-finals-25-racing | 9.83 | 5.58 | **7.53** | 122–164 (R9.8) |
| mj-detroit-2022-racing | 10.26 | 5.00 | **6.56** | 4 corners, 16–39 … 178–202 (R10.3) |
| houston-26-fall-racing | 11.31 | 5.00 | **6.41** | 70–111 — the west hairpin (R11.3) |
| wmt-fargo-2026-racing | 10.99 | 5.00 | **6.45** | 52–92, 145–185 (R11.0) |
| wmt-tacoma-2026-racing | 11.81 | 5.00 | **6.35** | 8 corners, 16–41 … 432–456 (R11.8) |
| wmt-nashville-2026-racing | 11.79 | 5.00 | **6.35** | 4 corners, 24–68 … 246–290 (R11.8) |
| indy-2008-racing | 11.62 | 5.00 | **6.37** | 8 corners, 33–58 … 512–538 (R11.6) |
| glendale-wf-racing | 11.76 | 5.00 | **6.36** | 168–212 (R11.8) + two R22 shoulders @ 5.72 |
| atlanta-2025-racing | 11.80 | 5.00 | **6.35** | 214–256 (R11.8) |
| atlanta-2009-racing | 15.70 | 5.00 | **6.02** | 4 broad corners, 7–36 … 232–262 (R15.7) |
| atlanta-25-freestyle | straight | 5.00 | **5.00** | none — the drag strip is unchanged |

**NO CLIFF**: the swing ramps in over 6–10 m of arc before a corner (allegiant lane 0 measured at
s 55 → 5.00, s 60 → 5.87, s 70 → 6.78, s 88.5 → 5.80, s 95 → 5.00) because the curvature is the
lane model's own smoothed stencil, not a step at the corner's edge.

### Verification, with the numbers

| check | result |
|---|---|
| live table vs the Python tool | allegiant / houston / tacoma **0 cm** difference over every sample; world-finals-25 1 cm (Float32 rounding), 410/364/1 022/549 samples, same length |
| the shipped AI, 15 layouts, player parked away | **0 penalties, 0 respawns** on every layout |
| worst AI offset vs the new allowance | atlanta-25-freestyle 4.76 m vs 5.00 (**0.24 m** of margin — a straight, so unchanged); then atlanta-2025 4.47 vs 5.00 (0.895 of the limit, at s 209.8, a straight); indy 4.06 vs 5.00; the CORNERS are the roomy ones now: allegiant 3.14 vs 6.77 (0.62), houston 2.59 vs 6.39 (0.41), tacoma 2.95 vs 6.34 (0.47) |
| AI lap times (official = its own lap, 0 penalties) | houston 16.375, allegiant 17.150, indy 44.600, tacoma 44.017 — **bit-identical to before the change** |
| the judge's exact boundary, corner s75 (allowance 6.78) | 4.9 → none, 6.0 → none, 6.5 → none, **6.7 → none**, **7.2 → +5.0** |
| ... second corner s180 (allowance 6.78) | 6.5 → none, 7.2 → +5.0 |
| the judge's exact boundary, STRAIGHT s120 (allowance 5.00) | 4.9 → none, **5.2 → +5.0**, 6.5 → +5.0; also s30 and s150 at 6.5 → +5.0 |
| a driven WIDE line (`__TL.scriptedLine`: `cornerG 9.5`, `lookM 13` — a hot entry and a late turn-in, **5.58 m** of run-wide in allegiant's first corner) | OLD rule replayed over the SAME measured series: **1 penalty at s 86.2** (0.57 s beyond 5.0). NEW rule, the game's own judge: **0 penalties** — and the offline replay of the new table on that series also reads 0, so the replay and the game agree |
| a big plow-wide (`cornerG 10.5`, 7.52 m off) | OLD 2 penalties (s 85.8, 196.1) → NEW **1**, at s 198.6, which is the STRAIGHT after the corner's exit (corner allowance ran out at s 198) |
| a genuine off-course excursion (`cornerG 11.5`, 9.28 m off) | OLD 3, NEW 3 — the rule has not been disabled |
| the INSIDE, same allowance (`__TL.holdOffset`, pinned 1.5 s) | corner s75 (allowance 6.78): **6.0 m inside → none, 6.5 m inside → none, 7.2 m inside → +5.0**; straight s120 (5.00): 6.0 m inside → **+5.0** |
| a straight-line excursion | aimed 7 m outside on allegiant's s 105–140 straight → **6.0 m measured → +5.0 s at s 114.2** |
| a driven CUT line | a cut apex itself only ever reaches 2–3 m (inside the lane, never near any threshold): `offsetM +2.0` measured 5.18 m at most and booked NO out-of-lane; what a cut costs is the EXIT swing (the wide-line rows above) and, on allegiant, the ramp it genuinely misses at s 38.75 (`|lat| + 1.3589 > 3.0`) |
| race-step cost (600 steps × 3, medians) | before 0.327 / 0.312 / 0.396 ms vs after 0.333 / 0.298 / 0.395 ms (allegiant / houston / indy) — identical inside the ±0.05 spread |
| `npx tsc --noEmit -p tsconfig.json` | passes |
| racing.json files | **not touched at all** — 0 of the 15 modified; the allowance is derived from the waypoints at lane load, so it can never drift from the lane the AI drives |

### The missed-ramp white lines: MEASURED, NOT WEAKENED

Asked to check whether a ramp that sits in a corner should have its judged face widened. Measured
on the 7 layouts that have ramps (`ramp_corners.json`, `ramp_approach.json`):

* **No judged ramp edge is in a corner.** All 26 `lanes[].jumps` entries have |k| = 0 at `s1` (the
  point the judge waits for); the nearest corner is 12–17 m BEHIND `s1` on three of them
  (nashville's two, world-finals-25's west-bank ramp at s 173.42, detroit lane 1).
* **The AI's own lat at every `s1` is inside the face** with 0.24–1.5 m to spare: detroit lane 1
  −1.404 m of the 1.641 m the front-tyre test allows (86 %), nashville −1.262 (77 %),
  world-finals-25 −1.635 of 2.226 (73 %), everything else ≤ 1.12 m.
* **A deliberately CUT line** (pure pursuit aimed 2.0 m inside, 6 m look) reads 2.05 m at
  world-finals-25's corner ramp — inside the 2.226 m limit by 0.18 m — and MISSES the straight
  ramps (3.81 m at s 198.41), which is the rule working: you have to take the ramp between the
  lines. Widening that face would let a truck drive off the 7.17 m wide bank ramp entirely.

So the jump faces are **unchanged**. The one thin margin (0.18 m for a forced cut through
world-finals-25's bank) is reported rather than papered over.

## 9.6 The one `src/main.ts` change (two lines of logic)

`stepPhysics`: `const raceLights = game.raceMode && game.phase === 'countdown';` and
`const pedalsLive = game.phase === 'running' || (raceLights && inp.forward > 0.05);` — the pedals
are live on the lights **only when the driver asks for throttle**. A red light is a driver's act; with
dead pedals nobody could ever commit one. A driver who touches nothing keeps the old brake hold, so a
truck on a slope grid does not roll off the line on its own (measured: glendale, no input, drift
0.00 m). Freestyle and skills never set `raceMode`, so they are untouched.

## 9.7 What was NOT done, and why

* **No turnpod** — no prop exists in any of the 15 `racing.json` files. The out-of-lane rule is the
  equivalent this game can judge, and that is what shipped.
* **No 1 s / 2 s penalties** (NR/CTPA, Bigfoot/Trigger King are radio-control rulebooks).
* **No re-run for anything a driver did**; no "double red = re-run"; **no disqualification for a
  missed ramp**; **no RII shut-off of the PLAYER** for impeding (the AI's avoidance detour is the
  answer to a parked player, and it is measured).
* **Deferred, with the reasons in §7.3 C4–C6**: lane choice, byes, the fastest loser, and the
  time-trial format. The 8-truck bracket is already a real Monster Jam arena format.
* **Rolling backward out of the beam is not judged** as a red light: the grid is not a staging beam,
  and on a slope a truck off the brakes rolls back by itself.
* **`b.basePace` is anchored on the penalised time** (`finishHeat`: `b.basePace = playerTime`), so a
  penalty in the player's heat makes every *simulated* heat in that bracket slightly slower. Left as
  it is: the bracket's anchor is "what the player scored", and changing it is a balance decision, not
  a rule.
* **A full `tools/build_race_lanes.py build` is NOT byte-stable for 10 of the 15 layouts** — those
  files carry hand-measured values the tool's spec table is behind on (houston's
  `ai.cornerGScale` 0.52 with its own note, the verify `minClearanceM`/`minCrushCarM`/`minLowPropM`
  blocks, three `startLine.note`s). The build was therefore run for the jump lists and **only the
  `jumps` key** was spliced into the shipped files; the geometry of all 15 is byte-identical
  (proved by stripping `jumps` and diffing the rest, `check_geometry.py`), `index.json` is unchanged.
  A later re-author should reconcile the drift.

## 9.8 Verification, with the numbers

| check | result |
|---|---|
| the tree, per state (15 layouts) | 1.98–2.81 s total; `phase` stays `'grid'` until green; `game.phase` `'countdown'` → `'running'` at green |
| red light, flat grid (houston) | foul at 1.775 s (0.37 s into `staged`), `playerTime null`, `winner 'ai'`, AI still got 16.375 s |
| no false red light, slope grid (glendale) | settle 1.13 m vs 1.697 m relief → **no foul**; throttle on the second yellow → foul at 1.658 s |
| no false red light, all 15 layouts | **0 fouls** (settle 0.03–1.13 m) |
| reaction displayed | `RT 0.192 / OPP RT 0.333 / HOLESHOT`; late: `RT 0.633 / OPP RT 0.333 / OFF THE LINE +0.30` |
| AI hold per rating | 0.144–0.197 s over the 15 layouts; reaction 0.275–0.425 s |
| missed ramp, clean lap | 0 penalties, raw = official = 3.267 s (houston, scripted lap) |
| missed ramp, around one | exactly +5.0 s (raw 3.267 → official 8.267), HUD `8.27` / `3.27 +5` |
| missed ramp, around both | +10.0 s |
| front-tyre boundary | 1.50 m off → 2.859 m → no penalty; 1.65 m off → 3.009 m → penalty |
| once per ramp per lap | nashville 2 laps, 3 penalties over 65–250 m (+15 s) |
| out of lane | 4.9 m off → none; 6.5 m → +5.0; 8.0 m → one only |
| the 15-layout audit | 0 penalties for the AI on every layout; worst offset 4.76 m |
| bracket | penalised time recorded (`timeB 13.267`), player advances, full bracket plays to a champion |
| AI laps (official / its own lap) | houston 16.225 → 16.375 / **16.225**; allegiant 17.033 → 17.150 / 16.967; indy 44.517 → 44.600 / 44.433 (0 respawns, 0 penalties) |
| freestyle | 3-2-1 countdown 3.0 → `running` at 3.0 s, untouched; skills untouched; net countdown preserved |
| `npx tsc --noEmit -p tsconfig.json` | passes |
| race-step cost (600 steps, medians of 5) | before 0.278 / 0.279 / 0.422 ms, after 0.239 / 0.298 / 0.335 ms (houston/allegiant/indy) — inside the run-to-run spread of ±0.05 |
| guidance draw calls | 4 → 5 on the 7 ramp layouts, 4 → 4 on the other 8; +68/+92 tris |

An honest wart, same class as §4.5's: **indy with the player parked ON the grid** (the oval
collinearity stress case, not a real heat) now books the AI a **genuine** out-of-lane 5 s — the
parked truck shoves it 5+ m off its lane for over half a second. Before this pass that same heat read
52.858 s with 2 respawns; it now reads 63.875 s with 0 respawns and one penalty.

