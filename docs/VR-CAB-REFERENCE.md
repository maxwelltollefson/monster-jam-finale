# VR cab reference: what a real Monster Jam truck interior is made of

Research + build record for the diegetic cockpit in `src/xrCab.ts`. Every element below is tagged:

* **[PHOTO]** — read off a photograph that is reproduced in one of the sources (URL in §14), with the
  reading described; these are my own observations of the picture, not a quote.
* **[TEXT]** — published prose from a named source.
* **[RULE]** — a rulebook clause.
* **[DER]** — derived here by arithmetic from the numbers above it.
* **[ASSUMED]** — not shown by any source; chosen here, and the reason is stated.

Code references are read-only (`src/chassisDetail.ts`, the truck's own cockpit blockout; `src/main.ts`
CAM_EYE_*). Written against HEAD `4704fad`.

---

## 0. Summary: the driving position in one table

| what | the real truck | how solid |
|---|---|---|
| seat count | **one**, and it is in the **middle** of the chassis ("often sitting directly in the middle"; "MTRA recommends the drivers' seat is in the middle on all new vehicles") | [TEXT] ×2, [RULE] |
| seat type | aluminium **containment** seat ("aluminium seat"; roll-cage padding is no longer required *because* containment seats are) | [TEXT], [RULE 57] |
| harness | **5-point**, SFI 16.1, 3 in (75 mm) lap belts, 2 in (50 mm) shoulder belts with a HANS, mounted at shoulder height, ±75 mm | [RULE 44] |
| head & neck | HANS / SFI 38.1 restraint **required**; "large bolsters to the left and right of my head" | [RULE 45c], [TEXT] |
| helmet | full-face SFI 31.1 | [RULE 3], [PHOTO] |
| cage | 2 in (51 mm) × 0.120 in wall **4130 chromoly / D.O.M.**, main hoop behind the driver, A-pillars ahead, a lateral X brace in the hoop | [RULE 55], [TEXT] |
| door bars | **two** per side, parallel to the ground, ≥ 2 in (50 mm) tube: one at floor height and one **no more than 2 in (50 mm) below the window** | [RULE 58] |
| steering wheel | a small **quick-release racing wheel** (SFI 42.1 disconnect), ~350-380 mm, three flat spokes with lightening holes, thick wrapped rim | [RULE 54], [PHOTO] |
| front steer | the steering wheel. Hydraulic on a current truck, with a shock-bypass | [TEXT] |
| **rear steer** | **NOT** on the steering wheel: an **upright metal handle with a small left-right toggle on top**, at the driver's right hand — plus a second toggle for auto-recentre vs hold | [TEXT] ×4 |
| gear lever | a **dog-legged** lever, **low to the right**; a 2-speed Powerglide, manual valve body | [TEXT] ×2 |
| instruments | a **digital screen with a rev counter** (Holley EFI dash in the photos) + a 100 mm analogue **tachometer**, 0-10 k, chrome bezel, red needle | [TEXT], [PHOTO] |
| switches | a switch bank to the **right of the driver's head**: cut-off, ignition, starter, fans, fuel pump, lamps. Red master cut-off. | [TEXT], [PHOTO] |
| kill switch | in-cab, **push/pull**, reachable **with eyes closed while belted in** | [RULE 39] |
| fire | SFI 17.1 onboard system, pullable with eyes closed; a **2.5 lb handheld bottle within reach** | [RULE 40], [RULE 28.B], [TEXT] |
| pedals | **two**: a large brake and a floor-hinged throttle with a **hook over the top** so the foot cannot slide off | [TEXT] |
| floor | aluminium **diamond plate** in the footwell; the very bottom of the cockpit is open with plexiglass, so a driver can see the ground between his legs | [PHOTO], [TEXT] |
| glazing | **polycarbonate (Lexan)**, not glass — a "lightweight polycarbonate-clad door" | [TEXT], [PHOTO] |
| window net | **not on this truck**: the photos show a clear polycarbonate panel with dirt on it, and MTRA relies on the containment seat + H&N restraint instead. (Nets *are* the alternative to arm restraints in other series: "All drivers shall use arm restraints or window nets", NJ racetrack regs.) | [PHOTO], [RULE], [TEXT] |
| how you get in | from the **left** — "there's switchgear to the right" | [TEXT] |

---

## 1. The tube frame you see from the seat

**Found.** The driver's compartment is "a steel safety structure, built from tubing and mounted to the
truck frame" [TEXT, monsterjam.com/monster-jam-101]. Modern chassis are "a custom tubular spaceframe
… built entirely from 4130 Chromoly" [TEXT, 2xmonstertrucks.com]. MTRA rule 55a fixes the size:
"Minimum 2" diameter .120 wall D.O.M. steel or chrome-moly fully welded rollcage", with the main hoop
behind the driver and A-pillars ahead; 55b requires a lateral X brace in the hoop; 55c(ii) caps the
A-pillar sweep at 45° from vertical. Rule 58 is the door: "at least one side bar no more than 2"
[50 mm] below the window and one side bar at floor height … parallel to the ground and at least 2"
[50 mm] in diameter." [RULE] The photos show satin-black tube, visibly 40-50 mm, scuffed and dusty,
with the roof rails and the front X brace crossing the view [PHOTO].

**Built.** The truck ALREADY has this cage: `src/chassisDetail.ts` builds ~90 named nodes and a tube
run table (main hoop at z = 0.30-0.32, hoop X brace, harness bar, A-pillar legs into the cowl at
z = 0.93, roof rails through `roofMid` and `header`, and door bars `doorH1`/`doorH2` at y = 0.96).
**Nothing was added for the cage** — duplicating it would have meant a second set of tubes 1 mm off
the first. The VR pass therefore inherits a cage that already satisfies rules 55 and 58 in shape.

The one thing I checked hard: whether the eye sits *inside* that cage properly (§11).

## 2. The seat and the head bolsters

**Found.** One seat, in the middle [TEXT ×2, RULE 45d]. "Specially constructed seats that mold to
the driver's shape" [TEXT, monsterjam.com]; the Digatron's is an aluminium seat and "the only Monster
Jam driver's seat with a red leather cushion, because JCB's diggers traditionally had them" [TEXT,
Autocar] — so: bare aluminium on every other truck. "There are also large bolsters to the left and
right of my head, essential for limiting movement when the cabin is subjected to 10g-plus impacts"
[TEXT, Autocar]. MTRA 57: roll-cage padding "no longer required due to the adoption of containment
seat requirement" [RULE].

**Built.** The blockout seat (cushion at y 0.92, back at z 0.28, **shoulder/head wings at x = ±0.20,
y 1.17-1.47**) is already a containment-seat shape and it *is* the head bolsters — measured, the
wings sit at exactly the height of a seated head (the VR eye is at 1.45) and 0.20 m either side of it.
Nothing was added. No padding was added either: MTRA 57 says a containment seat does not need it, and
padding in peripheral vision is a cost for nothing.

## 3. The harness

**Found.** 5-point, SFI 16.1, lap belts 3 in (75 mm), shoulder belts 2 in (50 mm) for use with a
HANS, "mounted at shoulder height to a maximum of 3" [75 mm] above shoulders" [RULE 44].
"Once I've tightened the shoulder straps down over a Hans device, my range of head movement is
extremely limited" [TEXT, Autocar]. "Once you're strapped into the harness and head restraint, you
can't see anything below your chin" [TEXT, Car and Driver]. The Digatron's lap belts are tightened
with **ratchet wrenches mounted each side** [TEXT, Autocar].

**Built (static mesh).** Two shoulder straps and two lap belts as 50 mm × 20 mm webbing (the rule's
2 in shoulder / 3 in lap, scaled to the visible width) running down over the shoulders to a cam lock
at (0, 1.00, 0.578), drawn **over** the blockout's own thinner straps. Colour near-black rubber with
a 1.35 shading lift so the webbing reads at all. 4 boxes + 1 cam-lock box. The blockout's ratchet
detail was not modelled (it is below the belt line, out of the driver's own view).

## 4. The steering wheel and column

**Found.** "An approved SFI 42.1 **Quick Release Steering Wheel Disconnect**" is mandatory [RULE 54].
The photo shows a **three-spoke racing wheel**: flat metal spokes with circular lightening holes
drilled in them, painted black, and a thick pebbled/wrapped rim about 40-50 mm in section, of roughly
**350-380 mm** overall [PHOTO]. It "goes onto the steering column … it's got a quick release on the
back" [TEXT, Team Throttle Monster cab tour]. Steering is hydraulic and "incorporates a shock-bypass
system so that big hits aren't fed back to the steering wheel" [TEXT, Autocar]. Posture: "the
steering wheel is mounted deep into the cockpit, positioned high and very close to the driver's
chest" [PHOTO reading], and the driver "palms the steering wheel with his left hand, which steers the
front wheels" [TEXT, Autocar].

**Built (`cabWheel`, 612 tris, the one wheel mesh that turns).**
* rim — torus **r 0.165, tube 0.018** (a 0.330 m wheel) at the truck's own hub position
  (0, 1.24, 0.76), laid back **0.45 rad** (26°). Note the tube: the truck's blockout rim is
  0.165/0.016, so the VR rim **encloses** it with 2 mm of margin and the blockout wheel disappears
  inside — this is why the VR wheel is not a different size or angle.
* 3 spokes, 42 mm wide × 118 mm, at the blockout's own angles (90°/210°/330°), 30 mm thick over its
  12 mm, so at rest they cover the blockout's spokes exactly.
* hub r 0.058 × 62 mm + a chrome quick-release boss (rule 54).
* **the two gloved fists are merged into the same mesh** — they turn with the wheel, as a driver's
  hands do, so there is no IK and no extra draw call. Hands at **9 and 3** (measured: at 10-and-2 the
  fists sat over the instrument panel and hid it; at 9-and-3 they frame it at ±27°). Pale Nomex
  gloves (0x9aa1ab) because a dark glove on a dark rim does not read.
* cost: **612 triangles, 1 draw call per eye**.

## 5. The rear-steer control — the part that is NOT a wheel

**Found, four independent times.** "the rear steering, which is controlled by a **toggle switch to
the right of the steering wheel**" [TEXT, Car and Driver, riding at Monster Jam University]; "the rear
wheels are not hooked to the steering wheel. On most Monster Trucks there is a **toggle switch**
mounted where the driver can operate it with his free hand" [TEXT, stason.org monster-truck FAQ #17];
"you flick a little **switch on the door panel** to activate the rear-steer system. Pressing the
switch inward steers left, and outward, right" [TEXT, Road & Track, Bigfoot]. The most precise
description is the current truck: "they're turned independently via a **switch beneath the driver's
right thumb**" … "England advises that I palm the steering wheel with my left hand, which steers the
front wheels, while keeping my **right hand on an upright metal handle, topped with a small
left-right toggle switch**, which turns the rears. A finger stretch in front of that, a **second
toggle switch** has two positions: pushed forwards, the rear wheels automatically recentre when you
stop thumbing the switch; flicked backwards, the rear wheels retain whatever angle you've left them.
It's primarily used for doughnuts." [TEXT, Autocar, JCB Digatron]. The photo of the same cockpit
shows "two upright black rectangular housings, each fitted with a protruding metal lever/toggle with
a rounded or ball-like tip" under the dash screen [PHOTO].

**Built (`cabRear`, 116 tris).** An **upright metal handle**: a 14 mm post 150 mm tall on a steel
pivot block at (−0.255, 0.862, 0.840) — the driver's right hand — a 52 × 100 × 40 mm grip, a toggle
plate on top, and a small chrome toggle lever with a ball tip. The whole assembly **tilts ±0.24 rad
about the pivot** with the rear-axle command (`inputs.lastRearSteerOut`, the same number the truck
gets), so the control shows what it is doing. The second (recentre/hold) toggle is *not* modelled as
a separate switch — the game has no such state — and the steer **mode** (FWD / 4WS / CRAB) is shown
on the instrument panel instead, which is the honest place for it (§7).

## 6. The gear lever

**Found.** "Low to my right is the **dog-legged gearlever**" [TEXT, Autocar]. "Put your foot on the
brake, haul the transmission back to first gear" [TEXT, Autocar] — a lever you pull back for 1st.
The box is a 2-speed Powerglide, manual valve body (docs/SHIFT-POINT-RESEARCH.md §1). The C&D photo
of a driver in the seat shows "a tall metal control lever in the central console area to the
driver's right" [PHOTO].

**Built (`cabShifter`, 284 tris).** A two-segment lever (a vertical lower leg 105 mm, then a
dog-leg back 140 mm) with a 29 mm ball knob, a collar and a **reverse-lockout ring** under the knob,
on a steel gate plate with a rubber boot at (−0.30, 0.80, 0.640). It rotates about the gate's X axis
to four detents — R −0.30, N −0.12, 1st +0.02, 2nd +0.18 rad — and **eases** between them (a 110 ms
smoothstep) so a shift is a throw, not a teleport. The gear it draws is `src/shift.ts`'s own selected
gear in manual (zero lag) and the telemetry gear in auto (one 10 Hz tick).

## 7. The instrument panel: the screen, the tach, the switches

**Found — the two instruments.** "There is a push-to-talk radio button, a **screen with rev
counter** and, most importantly, a temperature gauge" [TEXT, Autocar]. The photos resolve that into
two separate things: a landscape **Holley EFI digital display**, ~7 in, in a thick matte black bezel
with corner fasteners, tilted toward the driver, whose face is "a large round RPM gauge with a red
needle … and a large blue numeral/gear indication" with small circular gauges flanking it; and, "just
right of and slightly higher, a round analogue **tachometer**, roughly 4 in / 100 mm across, with a
silver bezel and black face, numerals 1 through 10, a red needle" — an AutoMeter Sport-Comp, 0-10 ×
1000 rpm, mounted on a bracket on the roll bar **behind the steering wheel** [PHOTO ×2].

**Built (`cabPanel`, 2 tris, plus the panel's face furniture in the static mesh).** One 0.42 × 0.105 m
quad carrying a **1024 × 256 CanvasTexture**, repainted at **10 Hz** (measured 8.5 Hz over 2 s, 17
repaints in 61 frames — never per frame) with the reference's own split:
* **right:** the analogue tachometer, 0-8000 rpm, major numerals 0-8, 500 rpm ticks, a **red zone
  from 7,600 rpm** (the truck's limiter) that flashes with the limiter's own fuel cut, a "REDLINE
  7600" legend, and a **chrome bezel ring modelled in geometry** on the quad's face so the gauge has
  depth;
* **left:** the digital screen — GEAR (blue, as on the Holley), MPH, RPM (green, red at the limiter),
  TIME, the steer-mode **pill** (FWD / 4WS / CRAB, read from `truck.steerMode`) and a **rear-axle
  bar** that fills left or right from the command the truck actually got;
* **top strip:** the race banner — "5-SECOND PENALTY — MISSED RAMP" / "— OUT OF LANE" from
  `#mjRaceBanner`, the running penalty from `#rhYouPen`, or the rollover prompt from `#msg`.
The screen is a 10 Hz CanvasTexture, not a per-frame one, and it is the **only** thing in the VR
cockpit that touches the DOM (three `textContent` reads at 2.5 Hz).

**Where it is, and why:** §11. **What it replaced:** the flat game's blockout dash panel (0.52 × 0.22
× 0.03 at (0, 1.14, 0.95)) and its two chrome gauges are buried by the panel's bracket (0.46 × 0.135
× 0.05) and by a **lower dash plate** (0.56 × 0.36 at (0, 1.08, 0.955)), so only the real panel shows.

**Found — the switches.** "On a **bank of switches to the right of my head**, there are cut-off,
ignition and starter switches, plus those for fans, fuel pump and lamps" … "rotate the **big red
battery cut-off switch** clockwise, flick on the ignition locker and push the start button" [TEXT,
Autocar]. The photo shows a **slanted black sheet-metal console** on the right: a red rotary master
cut-off with a guard at the top, and a diagonal row of **five** rockers with white faces, some with
red centres, silk-screened ON/OFF — the labels read `STARTER`, `IGNITION/FUEL`, `LIGHTS ON`,
`ACCU ON`, `COOLING ON` [PHOTO]. Under the screen: two rectangular junction boxes with top-mounted
metal toggles (one a tall silver bat handle) and a small round **blue push button** [PHOTO].

**Built (static mesh).** The slanted console at (−0.32, 1.10, 0.92), yawed 0.5 rad toward the driver
with a 0.22 rad back-tilt: a fabricated box, a bracket back to the dash, a face frame, the **red
rotary cut-off** (dark-red boss + red lever + an ON/OFF mark) and **five rockers** in a column, the
first red (the starter), the rest white, each on a black base. Two junction boxes under the dash with
**chrome bat handles** and the **blue button** on the right-hand one. Also the exposed wiring loom:
six short coloured cables (red / yellow / blue) between the dash and the console, as in the photo.

## 8. Kill switch, fire pull, extinguisher

**Found.** MTRA 39: "All vehicles must have an in-cab kill switch, within easy reach of the driver …
Driver must be able to activate it with his or her eyes closed in his or her seat-belted driving
position. It must be a **push/pull** type with push to turn off" [RULE]. MTRA 40: an SFI 17.1 onboard
system, "Driver must be able to activate the system with his or her eyes closed in his or her
seat-belted position" [RULE]. And a handheld: "a minimum size **2-1/2 lb** Halon or ABC type fire
extinguisher **within the driver's reach**, with a working gauge" [RULE 28.B]; Motor Trend's Bigfoot
18 has a "cable-activated 10-pound halon fire suppression system with multiple ports, **cockpit-mounted
2.5-pound handheld fire extinguisher**" [TEXT]; Grave Digger carries "three fire extinguishers … two
that Anderson can engage simultaneously, pointed directly at the engine, and one in the cockpit"
[TEXT, Boston Globe].

**Built (static mesh).** A **red T-handle** on a stem at (−0.215, 1.175, 0.921), on the lower dash
plate to the driver's right of centre, with its cable dropping into the dash — the fire system's
pull. The kill switch is the **red rotary cut-off** on the console (§7): the sources describe the
battery cut-off as a rotary on the Digatron, and the push/pull in-cab kill as a separate rule; the
console's red master is the one the driver can hit without looking. A **2.5 lb handheld bottle**
(r 0.036 × 240 mm, red, with a valve, a squeeze lever, a gauge and two clamp brackets) is mounted
vertically at (−0.34, 0.82, 0.62), low on the driver's right inside reach.

## 9. Pedals and floor

**Found.** "two pedals in front of me — a large brake and **floor-hinged throttle, which has a hook
over the top of it** so one's foot doesn't slip off the pedal during manoeuvres" [TEXT, Autocar].
Floor: "**aluminium diamond plate**" in the footwell [PHOTO]; "the bottom of the cockpit is open but
fitted with plexiglass for protection", so "drivers can see the track … or down at the ground"
[TEXT, HowStuffWorks]. MTRA 42 requires a firewall "a minimum (.063) 1/16" [1.5 mm] Steel or
Aluminum … Floor protection is always required" [RULE].

**Built (static mesh).** A **diamond-plate footwell panel** (0.56 × 0.42 at y 0.725, with six raised
tread lozenges at 45°) and a **firewall plate** (0.58 × 0.34 at z 1.005) — the plate reads as the
footwell bulkhead and, as a bonus, occludes everything below the dash. The **pedals are the blockout's
own** (two pad-and-arm boxes at x 0.11 / −0.03, y 0.86, z 0.86); the throttle hook was not modelled
(3 mm of wire, invisible from the seat).

## 10. The glazing, the door opening, and the helmet

**Found.** Polycarbonate, not glass: "haul myself up and through the **lightweight polycarbonate-clad
door**" [TEXT, Autocar]; the photo shows a clear panel in the side opening with "glare and white
dirt/water streaks over it" and **no net** [PHOTO]. The windscreen in the same photo is clear Lexan
with dirt specks and dried mud. MTRA requires a front firewall and "Windshields are always required"
[RULE 42, RULE 4]. In other series a net is the alternative to arm restraints (NJ 13:62-4.28: "All
drivers shall use arm restraints or window nets") — Monster Jam's rules lean on the containment seat
and the SFI 38.1 H&N restraint instead [RULE 45c/57].
Helmet: SFI 31.1 full-face mandatory [RULE 3]; the photos show a **gloss-black full-face helmet**,
driver upright and centred [PHOTO]; "MTRA recommends helmet restraints (straps from underarms to
sides of helmet)" [RULE 3].

**Built.** Nothing was added for the glazing or the net — the truck's own shell and door bars are
what a driver sees, and modelling a net the reference does not have would have been an invention.
For the **helmet**, first person means you cannot see your own helmet: what you do see is the inside
of it. So the VR cockpit carries a **head-locked visor overlay** (a camera-child quad with a canvas
alpha mask: a dark frame round the eye port, a soft inner shadow, a faint visor tint, and a **chin
bar** across the bottom). It costs 2 draw calls (one quad per eye), has no stereo parallax (correct —
it *is* on your face), and is switchable (`?vrvisor=0`, or the pause sheet).

## 11. Sightlines: where the eye has to be, and where the panel has to be

This is the part the sources forced, and it overrules the number the previous pass shipped.

**The problem with CAM_EYE_Y 1.63 / CAM_EYE_Z 0.80.** That eye was tuned as a camera ("the deepest
eye position the body allows without the cowl/roll-bar cutting the frame in half"). Measured against
the truck's own cockpit geometry it is not a driving position [DER, all in the body frame]:

| against | the blockout's own number | an eye at (0, 1.63, 0.80) | a real driver |
|---|---|---|---|
| seat back face | z = 0.34 | 0.46 m **in front** of it | 0.20-0.28 m |
| steering wheel hub | (0, 1.24, 0.76) | **0.04 m behind** the eye plane | 0.35-0.45 m ahead |
| roll-cage roof rails | y = 1.50-1.62 | **below** the eye → they cross the screen at eye level | 0.10-0.20 m **above** the eye |
| cage roof above the seat | 1.58 over a 0.98 cushion = **0.60 m of headroom** | a 0.90 m seated height needs 1.88 | ~0.95-1.05 m |

So the *cage*, not the eye height, was the thing "cutting the frame in half".

**The eye this pass uses: (0, 1.45, 0.42)** [DER]. Checked against the same geometry:

| what | angle / distance under the eye |
|---|---|
| seat back face (z 0.34) | 0.08 m behind the eye — the back of the helmet is **on** the seat back |
| roof rails (1.57-1.58) | 0.12-0.13 m **above** the eye |
| windscreen header (0.42, 1.50, 0.90) | **+6°** above the horizon |
| cowl top (0.50, 1.28, 0.93) | −18° |
| steering wheel hub | **0.40 m**, 31.7° below |
| rim's top tube | 9.2°-16.7° below (a 36 mm tube at 0.27 m) |
| dash / panel | 0.48 m, ~3° below the horizon |
| pedals | 0.66 m, 59° below |
| door bars (y 0.96) | 0.49 m below — chest height |

**Where the panel has to be.** Measured with a raycast grid over the panel's face (40 × 14 rays;
`cabPanel` clear = the panel is the first thing hit):

* with the panel **in the wheel's opening** (0.44 × 0.151 m at 20° below the eye): **28 % clear** —
  the wheel's hub (16° wide at 0.40 m) and its upright spoke (9°) sit dead centre on it. A map of the
  grid showed a vertical band of wheel across the panel's middle, the left 30 % and the right 15 %
  clear.
* with the panel **above the rim's top tube** (0.42 × 0.105 m at (0, 1.425, 0.900), tilted 0.052 rad
  so it faces the eye): **85 % clear** — the remaining 15 % is its own bezel and bracket. That is
  where the reference says the screen goes ("mounted above and behind the rim, clamped onto the
  horizontal roll bar") and it is where it now is.

**The trade, stated plainly:** the panel hides a 12° band of the world in the centre ±21° of the view
(+3.3° above the horizon to −9.2° below it). Below it the lower dash plate, above it the windscreen
and the cage. A dash-top screen costs that.

**And the wheel's thickness matters more than anything else in the cab** [DER]: at 0.27 m from the
eye, the first pass's 60 mm rim tube covered **13°** of the view and its 55 mm hub disc another
**16°**. The rim is now the blockout's own 36 mm (still enclosing it) and the hub disc is gone
entirely (the hub cylinder already hides the blockout's).

## 12. What was built, in numbers

`src/xrCab.ts`, `VrCab`. Authored in the **truck's body space** (+Z the nose, **+X the driver's
LEFT** — `.L` in `src/chassisDetail.ts` is at +x), parented under the VR rig with the body→rig flip.

| mesh | what | triangles | moves? |
|---|---|---|---|
| `cabStatic` | dash bracket + hood, lower dash plate, console + red cut-off + 5 rockers, 2 junction boxes + bat handles + blue button, fire T-handle, extinguisher, diamond-plate footwell + firewall, harness (4 straps + cam lock), 6 loom cables, shifter gate plate + boot, rear-handle pivot block, handbrake pivot, tach bezel ring, screen bezel, column lower half | **1 464** | no |
| `cabWheel` | rim, 3 spokes, hub, quick-release boss, **2 gloved fists** | **612** | about its own axis, ±126° with the front steer |
| `cabShifter` | dog-legged lever + ball knob + lockout ring | **284** | 4 gate detents, eased |
| `cabRear` | upright rear-steer handle + toggle | **116** | ±0.24 rad with the rear-axle command |
| `cabHandbrake` | line-lock lever + red release | **76** | 0.42 rad with the handbrake |
| `cabPanel` | the instrument quad (CanvasTexture) | **2** | no (repainted at 10 Hz) |
| **total** | **6 meshes** | **2 554** | |

Plus, as camera children: the **visor** quad (2 tris) and the **comfort vignette** quad (2 tris, only
drawn when the truck is on its side).

**Measured cost in the XR frame** (`renderer.info` after one pumped frame, 2 eyes): **+8 draw calls**
and **+4 388 triangles** over the same frame with the cab hidden (302 calls / 1 535 000 tris → 294 /
1 530 612). Seven of the 6 meshes' 12 possible draws are frustum-culled per eye at a steady head pose,
so the honest steady-state figure is **8 calls / 4.4 k tris per stereo frame**, and **+2 calls** for
the visor.

**Material.** One `MeshLambertMaterial` with **vertex colours** for all five solid meshes (so the
cockpit takes the stadium light like the rest of the truck), a small emissive (0x1b1e22) so a face
turned away from the lights is still a face, and one `MeshBasicMaterial` (toneMapped:false,
depthWrite:false) for the panel. The palette is ~2.2× brighter than a literal albedo: the first pass
used a 0x14 dash and a 0x0e rim and the harness showed the whole cockpit crushing to black.

**VR only.** The cab group lives under the rig; the rig is added to the scene when a session starts
and removed when it ends; the overlays are children of the camera, which has no parent in the flat
game. Measured after `vrExit()`: cab meshes in the scene **0**, overlay meshes **0**.

## 13. Comfort, and what the options do (all switchable, all persisted in `mj-vr-comfort-v1`)

| option | default | what it actually does |
|---|---|---|
| `shake` | **0.5** | scales the **cab's rattle** on a landing or a crush hit (≤ 4 mm + 1.2°, decaying at 6.5/s). The EYE never gets artificial jitter: the rig copies the truck's pose and nothing else, at any value. That is the comfort rule and it is a measurement, not a promise. |
| `vignette` | **on** | a head-locked quad that fades in only on a real rollover: measured target 0 at upright / 20° / 44°, 0.26 at 50°, 0.76 at 60°, 1.0 at 71°+ roll; 0 at 30° pitch, 0.51 at 60°, 1.0 at 80°. Hidden (0 draw calls) whenever it is 0. |
| `lean` | **on** | the harness G-lean: the cab pitches up to **3°** (0.052 rad) under sustained acceleration and tips forward under braking, 5 m/s² = full. Measured −0.051 rad at full throttle in 1st. The eye does not move. |
| `seat` | **0** | ±0.12 m of eye height (the pause sheet steps it in 4 cm). Moves the eye AND the cab together, so the 1:1 relationship with the truck is preserved. |
| `haptics` | **on** | the controller actuators (§13a). |
| `handSteer` | **off** | hold a grip and roll the controller: the roll from the moment of the grab is the steering angle, ±100° = full lock. Measured: a 40° roll gives `inputs.xr.steer` −0.40 (left, i.e. counter-clockwise as the driver sees it), through the same Inputs channel the stick uses. OFF by default: it needs the controller's grip POSE (`XrFrame.getPose(gripSource, ref)`), which a runtime may not answer, and the thumbstick already steers. |
| `visor` | **on** | the helmet overlay (§10). |

URL overrides: `?vrshake= ?vrvig= ?vrlean= ?vrseat= ?vrhaptics= ?vrsteer= ?vrvisor=` (URL beats the
store, the store beats the defaults). Pause sheet: a **VR COMFORT** section with a row per option
plus RECENTRE and RESET, hidden unless `isSessionSupported('immersive-vr')` is true.

### 13a. Haptics — the map and the measured rates

`XRInputSource.gamepad.hapticActuators[0].pulse(intensity, duration)`. Never called without an
actuator present. **One pulse per hand per 90 ms** (hard gate), so the rate cannot exceed 11.1 Hz per
hand whatever asks.

| channel | trigger | pulse | measured |
|---|---|---|---|
| **rpm buzz** | continuous: intensity 0.06 at idle → 0.34 on the limiter; tempo 5 Hz below ~3 400 rpm, 10 Hz above | 90 ms | 12 pulses / 2.5 s, **max 5 Hz per hand**, min gap **116 ms** |
| **gear kick** | the tick that first sees a new gear (the 0.13 s shift window of GEAR_SWITCH_TIME 0.07 + CLUTCH_RELEASE_TIME 0.06) | 0.85, 60 ms, both hands | 2 kicks per 1→2 shift measured |
| **impact** | a touchdown (`contact` 0 → ≥3) with the vertical speed measured from the truck's own pose, or a road-speed loss > 4 mph with the wheels down and **not** on the brakes | 0.30-1.0, 40-90 ms | 2 during a hard turn; 4 by the end of the run |
| **wreck rumble** | a contacting wheel on wreck sheet metal (`surfaceMask == 2`) | 0.16, 90 ms | 10 during the run |
| **tyre-spin tickle** | `slipMax` > 0.45 with the throttle > 0.25 | 0.10-0.20, 70 ms, left hand | 13 during a launch, 20 by the end |

Peak measured rate overall: **5 Hz per hand** (the gate allows 11.1).

### 13b. Adaptive resolution — what works live and what does not

**Measured, and it decides the design: three.js r187 cannot change the eye swapchain inside a
session.** `renderer.xr.setFramebufferScaleFactor()` warns "Cannot change framebuffer scale while
presenting" and returns (`node_modules/three/src/renderers/webxr/WebXRManager.js:290-294`), and the
manager caches its layer in closure variables that `getBaseLayer()` returns — so a fresh
`session.updateRenderState({ baseLayer: new XRWebGLLayer(...) })` is seen by the runtime and not by
three. `src/xr.ts` **probes** this instead of trusting the note: it swaps, checks whether
`renderer.xr.getBaseLayer()` followed, and reverts in the same frame if it did not. Result in the
harness: **`liveSwap: "unsupported"`**, reverted, marked, never retried.

So the live levers are, in order: **fixed foveation** (0.80 default, 0.60-1.00, written straight to
the layer's `fixedFoveation`, which the runtime reads every frame), then the **VR preset** (crowd
0.15 → 0.08, dust 0.30 → 0.15, propCull 40 → 25 m through `quality.setPresetOverride`), and last the
**next session's framebuffer scale**, learned: −0.10 after a session that ran over budget, +0.05 with
headroom, clamped 0.60-1.00, persisted in `mj-vr-fs-v1` and read by `enter()`.

Hysteresis: a decision no more than every **900 ms**, only after 2 consecutive over-budget windows
(work > 0.82 × the frame period) or 3 headroom windows (work < 0.55 ×), evaluated on a 700 ms window.
Measured in the harness: with the frame work at 4.15 ms against a 20.1 ms period it walked foveation
0.80 → 0.60 in 4 steps and left the tier alone; with the work at 5.77 ms against a 4.1 ms period it
drove foveation to 1.00, the tier to `vr-tight`, and `nextScale` down to 0.60, then **started the
next session at 0.6** from the learned value.

## 14. Sources

1. **Monster Jam 101** — monsterjam.com/en-us/monster-jam-101/ (driver's compartment, five-point
   harness, centre seat, RII receiver).
2. **Autocar, "Dig this: we drive (and fly) mad 1300bhp JCB monster truck"** —
   autocar.co.uk/car-news/features/dig-we-drive-and-fly-mad-1300bhp-jcb-monster-truck (the cockpit
   description quoted in §2, §4, §5, §6, §7, §8, §9, §10; its two interior photographs).
3. **Photographs of the JCB Digatron cockpit** —
   autocar.co.uk/…/legacy/digatron_interior_full.jpg and …/digatron_interior_full_0.jpg (the Holley
   EFI screen, the AutoMeter tach, the slanted console and its labelled rockers, the red master
   cut-off, the junction boxes and blue button, the loom, the diamond plate, the polycarbonate door
   with dirt and no net).
4. **Car and Driver, "I Went to Monster Jam University"** —
   caranddriver.com/features/a23807573/monster-trucks-monster-jam-university/ (rear steer by a toggle
   switch to the right of the wheel; 2-speed Powerglide; the strapped-in head movement; its
   photographs of a helmeted driver upright and centred).
5. **stason.org monster-truck FAQ #17** — "How does the driver steer the rear wheels?" (the toggle).
6. **Road & Track, "Bigfoot: partying with the world's raddest pickup"** (the rear-steer switch on the
   door panel, in = left, out = right).
7. **MTRA Safety Rules 26.0** —
   eventsafetyinstitute.nl/wp-content/uploads/2014/10/MTRA_Safety-Rules_26.0.pdf (rules 3, 4, 39,
   40, 42, 44, 45c, 45d, 54, 55, 57, 58, 28.B; tube sizes, harness sizes, seat position).
8. **Motor Trend, "Anatomy of a Monster Truck"** (Bigfoot 18's 10 lb halon system and cockpit-mounted
   2.5 lb handheld).
9. **Boston Globe, "Monster trucks for everyone"** (Grave Digger's three extinguishers, one in the
   cockpit).
10. **HowStuffWorks, "How Monster Jam Works"** (the open bottom with plexiglass; the gauge list and
    the power/fuel kill switches).
11. **2xmonstertrucks.com, "How Monster Trucks Are Built"** (4130 chromoly spaceframe, centre-drive).
12. **Team Throttle Monster, "Monster Truck All Access"** (YouTube; the quick release on the back of
    the wheel, the pedals).
13. **New Jersey racetrack regulations 13:62-4.28** (arm restraints *or* window nets — the other
    series' answer).
14. **docs/SHIFT-POINT-RESEARCH.md** in this repo (the Powerglide, its ratios and its shift points).

## 15. What this pass did NOT do, and why

* **No window net** — the photo evidence is a polycarbonate door (§10) and MTRA relies on the
  containment seat and the H&N restraint. Adding one would have been an invention.
* **No separate recentre/hold toggle** for the rear steer (Autocar describes a second toggle for
  auto-recentre vs hold). The game has no such state; inventing the geometry without the function
  would be a dead switch. The steer MODE is on the panel instead.
* **No handbrake lever in the sources.** The driveline brake is foot-actuated; no Monster Jam interior
  photo shows a handbrake. The game has a handbrake input, so a **line-lock lever** is modelled on the
  tunnel at (0.12, 0.78, 0.56) and moves with the input — flagged **[ASSUMED]** here and in the code:
  it is a gameplay affordance, not a claim about the truck.
* **No ratchet wrenches on the harness, no throttle hook, no temperature gauge** — 3 mm details that
  are below the belt line or out of the seating sightline.
* **The cage is not rebuilt** — the truck already has a rule-55/58-shaped cage (chassisDetail.ts) and
  duplicating it would have put a second set of tubes 1 mm off the first.
* **The blockout wheel's spokes are still there**, inside the VR wheel: at rest the VR spokes cover
  them exactly, and at full lock a 28 mm dark sliver of the blockout's spoke can show in the gaps
  between the VR spokes. They cannot be hidden (the truck's static meshes are merged), and the cheap
  fix — the truck's own cockpit — is `src/chassisDetail.ts`, which this pass does not own.
* **The one-line change this pass would like in `src/main.ts`**: pass the cockpit eye to the VR
  module — `eyeY: CAB_EYE_Y, eyeZ: CAB_EYE_Z` (imported from `src/xrCab.ts`) instead of `CAM_EYE_Y /
  CAM_EYE_Z` in `new VrMode({...})`. Until then `src/xr.ts` applies the same offsets itself
  (`CAB_EYE_Y - 1.63`, `CAB_EYE_Z - 0.80`) and self-cancels if main.ts ever passes them; the flat
  camera keeps 1.63 / 0.80 untouched, as it must.
