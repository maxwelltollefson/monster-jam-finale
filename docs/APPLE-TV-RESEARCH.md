# Apple TV research: can "Monster Jam: The Real Finale" run on an Apple TV?

**Prepared:** 24 December 2026 · **Repo:** `C:\Users\Leon\monster-jam-finale` @ `38f2bc6`
**Scope:** research only. Nothing was implemented, no source/config/asset was touched. This file is the only
artifact.

Every platform claim below carries a URL and, where the page shows one, its date. Where a fact is community-
reported (forum, GitHub issue, Reddit) it says so. Where I could not verify something, it says
**UNVERIFIED** instead of guessing.

---

## 0. Bottom line

1. **There is no browser on the Apple TV, and a tvOS app cannot legally embed one.** tvOS ships no Safari,
   and Apple's SDK does not expose `WKWebView` on tvOS — confirmed in Apple's own docs (HIG: *"Not supported
   in tvOS or watchOS"*; the `WKWebView` reference page lists iOS, iPadOS, Mac Catalyst, macOS, visionOS —
   **no tvOS**). There is also no "Add to Home Screen" / PWA install path, because there is no browser to
   install from.
2. **Therefore the PWA route to the TV does not exist.** No App Store wrapper, no home-screen web app, no
   sideloaded web wrapper through public APIs.
3. **There is a 2026 loophole, and it is real but sideload-only.** Several open-source projects (the best
   documented is **AirSurf**, created 17 Nov 2026) prove that a WebKit engine *does* exist inside tvOS and
   can be driven through **private APIs** — which is exactly why none of them can ever be on the App Store.
   Separately, **Igalia has an upstreamed Chromium/Blink port for tvOS** ("Blink for Apple tvOS", 2026
   update: runs `content_shell` on real Apple TV hardware, WebAssembly in interpreted mode, no JIT).
4. **The unknown that gates everything:** nobody in the public record states whether tvOS's private WebKit
   build has **WebGL2, WebAssembly, WebAudio and the Gamepad API** enabled — the four things this game
   needs. That is a 1–2 day spike on real hardware, and it should be done before any UI work.
5. **Works today, zero code:** AirPlay/HDMI to the TV from the iPhone or Mac where the game already runs
   (with an Xbox controller paired to that device). Mirroring costs latency (community-measured ~100–250 ms
   extra) and caps at 1080p; wired HDMI from an iPhone 15-or-later is 4K60 with no added lag.
6. **Recommendation:** (1) demo on the TV this week via AirPlay or a USB-C→HDMI cable — 0 engineering days;
   (2) if a real Apple TV app is wanted, spend 1–2 days on a WebGL/Pad/WASM probe inside a private-API tvOS
   WebKit shell and only then commit to the ~14–22 day TV port; (3) do **not** plan an App Store release,
   a native rewrite, or cloud streaming around this game.

---

## 1. Platform facts: what tvOS actually gives you

### 1.1 No Safari, no browser, no PWA install

- tvOS ships no web browser. Apple's HIG for **Web views** states, under Platform considerations:
  *"No additional considerations for iOS, iPadOS, macOS, or visionOS. **Not supported in tvOS or watchOS.**"*
  — https://developer.apple.com/design/human-interface-guidelines/web-views (retrieved 24 Dec 2026).
- There is no browser app in the Apple TV App Store. Community/report sources agree: r/appletv —
  *"The tvOS store does not feature any web browsers due to App Store regulations"*
  (https://www.reddit.com/r/appletv/comments/1x2jui8/new_to_apple_ecosystem_does_appletv_has_safari/,
  retrieved 24 Dec 2026); and a vendor blog updated 10 Dec 2026:
  *"Apple TV has no Safari, and tvOS apps can't use WKWebView"* —
  https://appnative.io/blog/can-a-web-app-run-on-apple-tv.html (updated 10 Dec 2026).
- **PWA / home-screen web app: impossible.** Installing a PWA to the home screen requires a browser
  ("Add to Home Screen" is a Safari feature), and there is no browser. tvOS's Home Screen only shows apps
  installed from the App Store or signed development builds. I found no documented configuration-profile
  or web-clip mechanism that puts a web app on the tvOS Home Screen.
- **iOS/iPadOS web-app wrapper tooling does not carry over**: the tvOS App Store is a separate store with
  its own review; an iOS app is not installable on Apple TV.

### 1.2 No public `WKWebView` on tvOS

Apple's `WKWebView` reference page lists availability as **"iOS 8.0+, iPadOS 8.0+, Mac Catalyst 13.1+,
macOS 10.10+, visionOS 1.0+"** — tvOS is absent
(https://developer.apple.com/documentation/webkit/wkwebview, retrieved 24 Dec 2026).

Corroborated by a browser-engine vendor who had to work around it: *"tvOS does not provide a WebKit WebView
for third-party applications. This limitation has significant implications, as applications that need web
functionality must embed their own web engine."* — Igalia, **9 May 2026**,
https://blogs.igalia.com/gyuyoung/2026/05/09/introduce-blink-for-apple-tvos/

Stack Overflow has carried this answer for years, e.g. "Apple TV and WKWebView" (2021):
https://stackoverflow.com/questions/68950202/apple-tv-and-wkwebview and "How to display webpages in tvos
using webkit" (2022): https://stackoverflow.com/questions/73633076/how-to-display-webpages-in-tvos-using-webkit.

Practical consequence for this project: **the three.js build cannot be loaded into a tvOS app through any
public API.**

### 1.3 What Apple *did* offer for JS on tvOS, and its status

Apple's tvOS web-ish stack was **TVMLKit** (XML templates + JavaScript, no DOM, no WebGL, no canvas):

- *"TVMLKit is deprecated in tvOS 18 and later. Instead, develop apps for tvOS with SwiftUI or UIKit."* —
  https://developer.apple.com/documentation/tvmlkit (retrieved 24 Dec 2026).
- Same deprecation notice on **TVMLKit JS** (https://developer.apple.com/documentation/tvmljs) and **TVML**
  (https://developer.apple.com/documentation/tvml).
- TVMLKit JS was never a browser: it is JavaScriptCore plus Apple's own media templates. There is no
  `document`, no canvas, no `canvas.getContext('webgl')`, no DOM layout. It could not host three.js even in
  principle.

### 1.4 Remote inspecting / debugging

There is no Safari Web Inspector path for tvOS web content, because there is no tvOS web content in a
public-API app. (Community private-API projects debug by logging and simulator launch arguments rather
than Web Inspector — e.g. AirSurf's `-DebugEval`, §5.1.) I found no Apple documentation of a Web Inspector
workflow for Apple TV; treat "you can just inspect it" as **UNVERIFIED / not documented**.

### 1.5 Hardware generations and current tvOS

| Model | Year | Chip | RAM | Storage | Runs tvOS 27? |
|---|---|---|---|---|---|
| Apple TV HD | 2015 | A8 | – | 32/64 GB | **No** — dropped by tvOS 27 |
| Apple TV 4K (1st gen) | 2017 | A10X | – | 32/64 GB | **No** — dropped by tvOS 27 |
| Apple TV 4K (2nd gen) | 2021 | A12 Bionic | 3 GB* | 32/64 GB | Yes |
| Apple TV 4K (3rd gen) | 2022 | A15 Bionic (5-core CPU, 5-core GPU) | 4 GB* | 64/128 GB | Yes |
| Apple TV 4K (4th gen) | 2026 | **A19** (5-core CPU, 5-core GPU) | 8 GB* | 128 GB | Yes (ships with tvOS 27) |

\* RAM and core counts are **third-party** (Apple does not publish Apple TV RAM): EveryMac
(https://everymac.com/systems/apple/apple-tv/index-appletv.html, retrieved 24 Dec 2026) for RAM;
Wikipedia "Apple TV (device)" (https://en.wikipedia.org/wiki/Apple_TV_(device), retrieved 24 Dec 2026) for
the A15/A19 core counts.

- **tvOS 27 released 14 Sept 2026 and drops Apple TV HD + Apple TV 4K 1st gen** — MacRumors,
  14 Sep 2026: https://www.macrumors.com/2026/09/14/tvos-27-drops-support-for-two-apple-tv-models/ and
  https://www.macrumors.com/2026/09/14/apple-releases-tvos-27/. Wikipedia agrees ("tvOS 27 drops support for
  the Apple TV HD and Apple TV 4K (1st generation) due to hardware limitations").
  → Anything built today targets **A12-class hardware and newer**.
- **tvOS 27.3 is the current release** on Apple's own "What's new" page
  (https://support.apple.com/en-us/106336, retrieved 24 Dec 2026).
- **Apple TV 4K (4th gen)**: announced **13 Oct 2026**, pre-orders that day, **available 13 Nov 2026** —
  Apple Newsroom, 13 Oct 2026: https://www.apple.com/newsroom/2026/10/apple-unveils-the-new-apple-tv-4k/;
  Apple tech specs (A19, Wi-Fi 7, Bluetooth 6, HDMI 2.1, 128 GB, USB-C only on the remote):
  https://support.apple.com/en-us/149359.
- **No USB data port on any Apple TV 4K**: *"Apple TV 4K models dropped the USB-C port"* — Wikipedia,
  Apple TV (device). This matters for sideloading (§4.5).

### 1.6 tvOS 26/27 features — nothing web-related

- tvOS 26 (announced 9 Jun 2025, released 15 Sep 2025): Liquid Glass redesign, profiles, Control Center,
  Apple Music Sing with iPhone mic, FaceTime — Apple Newsroom 9 Jun 2025
  (https://www.apple.com/newsroom/2025/06/apple-tv-brings-a-beautiful-redesign-and-enhanced-home-entertainment-experience/)
  and https://www.apple.com/newsroom/2025/09/new-versions-of-apples-software-platforms-are-available-today/
  (15 Sep 2025).
- tvOS 27 (Sept 2026) and 27.2/27.3: Siri AI, FaceTime links, Find My on the remote, Hi-Res Lossless,
  Peruan/Apple-TV aerial screen savers, HomePod surround — Apple Support 106336 (retrieved 24 Dec 2026).
- **Neither release adds a web view, a browser, or web-app install.** tvOS 26's Liquid Glass and tvOS 27's
  Siri AI are the headline features.

---

## 2. Input

### 2.1 The model: a focus engine, not a pointer

- *"People can use a remote, a game controller, their voice, and apps running on their other devices to
  interact with Apple TV."* — HIG, Designing for tvOS
  (https://developer.apple.com/design/human-interface-guidelines/designing-for-tvos).
- HIG, **Focus and selection**, tvOS section: *"Avoid displaying a pointer. People expect to navigate a
  fixed number of items by changing focus, not by trying to drag a tiny pointer around a huge screen. While
  free-form movement might make sense during gameplay … use the focus model when people navigate menus and
  other interface elements."* And: *"In a full-screen experience, let people use gestures to interact with
  the content, not to move focus."*
  (https://developer.apple.com/design/human-interface-guidelines/focus-and-selection)
- **Siri Remote mapping** (HIG, Remotes — button table, https://developer.apple.com/design/human-interface-guidelines/remotes):
  touch surface swipe → *"Performs directional pad behavior"* in a game; press → *"primary button"*;
  Back → pauses/resumes or exits; Play/Pause → *"secondary button behavior"*.

### 2.2 The remote *is* a game controller

- Apple's `GCMicroGamepad` profile is the Siri Remote: *"Two digital face buttons (A and X)"* and *"One
  analog directional pad (D-pad) that functions as a touchpad"* —
  https://developer.apple.com/documentation/gamecontroller/gcmicrogamepad (retrieved 24 Dec 2026).
  Note this profile is marked deprecated in the current docs; the modern equivalent is
  `GCController`/`GCPhysicalInputProfile` (https://developer.apple.com/documentation/gamecontroller).
- Full controllers are read through the same **GameController** framework, which on Apple TV is what
  `navigator.getGamepads()` would have to be backed by.

### 2.3 Which controllers Apple TV supports (tvOS 27)

Apple's tvOS 27 user guide, "Use a game controller on Apple TV 4K"
(https://support.apple.com/en-ca/guide/tv/atvbc9f8f810/27/tvos/27, retrieved 24 Dec 2026):

> *"You can use the Sony PlayStation DualShock 4, PlayStation DualSense, Microsoft Xbox Wireless Controller
> with Bluetooth, Xbox Elite Wireless Controller Series 2, Xbox Adaptive Controllers, and MFi-compatible
> game controllers to play games."*

Plus system-level remapping and a "Buddy Controller" mode. Pairing instructions: Apple Support
https://support.apple.com/en-us/111099.

**This is the good news for this game:** an Xbox Wireless Controller on tvOS presents the same XInput-style
button layout that `src/inputs.ts` already reads (`buttons[7]` = RT, `buttons[6]` = LT, `axes[0]` = left
stick, `axes[2]` = right stick, `buttons[0]` = A). The analog trigger path the game depends on exists in
hardware on tvOS.

### 2.4 Does a tvOS web view get Gamepad API events? — **UNVERIFIED**

- There is no *public* tvOS web view, so the question only applies to the private-API WebKit inside tvOS
  (§5). **I found no source, Apple or third-party, that confirms whether `navigator.getGamepads()` exists or
  fires in tvOS's WebKit build.**
- The only community statement I found is a 2023 r/appletv thread about cloud gaming on Apple TV:
  *"the web browser would need to have gamepad support. And I could imagine that Apple has not enabled
  WebKit's gamepad API on tvOS"*
  (https://www.reddit.com/r/appletv/comments/175n6tp/has_anyone_tried_playing_cloud_gaming_services/ —
  community speculation, not a measurement).
- The author of AirSurf (Nov 2026) says *"WebKit on tvOS doesn't have [Media Source Extensions]"* and
  *"WebKit on tvOS has no system for [extensions]"* — i.e. the tvOS WebKit build is a **stripped** build, so
  feature-presence assumptions from iOS Safari are unsafe. Read as: assume nothing, measure everything.

**Plan implication:** the first thing the tvOS spike must print on screen is
`!!navigator.getGamepads`, `!!window.WebGL2RenderingContext`, `!!window.WebAssembly`, `!!window.AudioContext`,
plus one real `getContext('webgl2')` and a Jolt WASM instantiate.

### 2.5 What this game already does, and the exact gap for TV

Read from the repo at `38f2bc6`:

- **Input layer is already unified and remappable.** `src/inputs.ts` samples keyboard + gamepad + touch into
  one `DriveInput`. `src/controlMap.ts` + `src/controlSettings.ts` provide a full binding store
  (`localStorage['mj-controls-v1']`) with button/axis kinds, deadzones, invert, and a mapping screen; the
  gamepad reader now reads its bindings from that store. Defaults (Xbox layout): throttle `button 7` (RT),
  brake/reverse `button 6` (LT), steer `axis 0` (±, dz 0.08), rear steer `axis 2` (±, dz 0.18), handbrake
  `button 0` (A), camera `button 3` (Y), reset `button 2` (X), steer mode `button 1` (B), **`start` =
  `button 0` (A)**.
  **None of that needs re-engineering for a controller-first TV build** — the Xbox controller button numbers
  are already the defaults.
- **Driving works with a pad; the menus do not.** `readGamepad()` emits the `'start'` action on button 0, but
  the only `inputs.onAction` consumer in `main.ts` (line ~1871) handles `camera`, `steerMode`, `reset` —
  **there is no consumer for `'start'`**, and no code path that moves a menu selection. Menus are DOM
  buttons with `click` listeners: 17 `<button>` elements in `index.html` (`#startBtn`, `#modeEvent`,
  `#modePractice`, `#modeRace`, `#careerBtn`, `#garageBtn`, `#multiBtn`, `#tracksTile`, `#tuneTile`,
  `#garageSelect`, …) plus overlay code in `ui.ts`, `menuUi.ts`, `careerUi.ts`, `garage.ts`,
  `trackPicker.ts`, `tuningUi.ts`, `netplayUi.ts` (39 click/focus handlers across those files).
- Only `ui.ts:529` calls `$('startBtn')?.focus()` when the menu appears, so a browser with a keyboard can
  press Enter on it — that is the whole of the existing "non-pointer" menu support.
- **Conclusion:** a TV build needs a *focus/confirm layer* over the existing DOM menus, not new input
  plumbing. That is the single biggest piece of game-side work (§7).

---

## 3. Rendering & performance

### 3.1 Hardware class vs the iPhone the game already targets

- The current box is **A19 (5-core CPU/GPU, 8 GB RAM reported by EveryMac)** — the same chip family as
  iPhone 17 — and the previous one is **A15 (5-core, 4 GB)**. The game already runs on iPhones; the
  Apple TV is the same GPU class with a wall plug instead of a battery and no thermal throttling to speak of.
- The one hardware difference that hurts: **no touch screen, and a fixed 16:9 output at 1080p/4K instead of
  a ~390×844 portrait canvas at DPR 2–3**. That is a *lower* pixel load than the phone in absolute terms if
  you render at 1080p and let the TV scale, which is why the TV is unlikely to be the bottleneck.
- Older in-support hardware (A12, 3 GB) is a real floor: the game's own `iphone` preset was profiled on an
  iPhone 17 Pro (see `src/quality.ts` header comments: *"iPhone 17 Pro / Pro Max on iOS 26 — the phone
  preset"*), so A12 with 3 GB is *below* the tested floor. If a TV build ships, gate it to A14-and-up or
  default A12 to the `performance` preset.

### 3.2 WASM / JIT — the part that actually matters

This is the hard platform constraint, and it is well documented:

- **Apple (DTS), on JIT for third-party apps:** *"Access to JIT is controlled by the
  `com.apple.security.cs.allow-jit` entitlement. This entitlement is unrestricted on macOS, but not on iOS.
  Thus, on iOS it must be authorised by a provisioning profile. And unless you're building an alternative
  browser engine there's no way to create a profile that authorises its use. **This is also true for all of
  iOS's child platforms.**"* — Quinn "The Eskimo!", Apple Developer Technical Support, Apple Developer
  Forums thread 858626 (https://developer.apple.com/forums/thread/858626, retrieved 24 Dec 2026; thread date
  not shown to me — the forums blocked a date read, so treat the *date* as unknown and the *content* as
  Apple-staff-authored). tvOS is an iOS child platform, so this applies to Apple TV.
- **The alternative-browser-engine escape hatch does not exist on tvOS:** the Web Browser Engine
  entitlements are `iOS 17.4+ / iPadOS 17.4+` only —
  https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.web-browser-engine.host
  and Apple's EU explainer https://developer.apple.com/support/alternative-browser-engines/ (EU-only,
  iPhone/iPad).
- **What that means in practice for a web engine on tvOS**, stated by the people building one: *"tvOS does
  not allow JIT compilation due to platform restrictions, which directly affects the execution model of
  V8... **JIT was disabled in V8**."* (Igalia, 9 May 2026) and *"**WebAssembly now works in interpreted
  mode**, which allows execution within the constraints of the platform."* (Igalia, 15 May 2026,
  https://blogs.igalia.com/gyuyoung/2026/05/15/blink-for-apple-tvos-2026-update/).

**Read this carefully for our game:** Jolt physics is WebAssembly and is the frame-rate-critical hot loop,
and the whole game is JavaScript. On a platform where JS has no JIT and WASM runs in an interpreter, a
three.js + Jolt title is exactly the worst-case workload. The saving grace is that we do not yet know
whether tvOS's *own* WebKit (used through private API, §5) runs JS in a JIT-less mode the way a third-party
embedded V8 must — WebKit on iOS/iPadOS runs its JavaScriptCore in a separate, system-signed WebContent
process that *does* get JIT (that is why every iOS browser is fast; the "no JIT on iOS" folklore applies to
in-process `JavaScriptCore.framework`, not to `WKWebView`). **Whether that holds on tvOS is UNVERIFIED** and
is spike item #1.

### 3.3 WebGL2 in a tvOS web view — **UNVERIFIED**

- Nothing in the public record I found says whether `WebGL`/`WebGL2` is compiled into tvOS's WebKit build or
  enabled at runtime. What *is* documented is that the private-API browser projects render real pages
  (content blockers, video, iframes) and that Igalia built **ANGLE** for tvOS and reported
  *"support for hardware-accelerated graphics"* (9 May 2026) — i.e. GPU-backed web rendering on tvOS is
  possible.
- The same ANGLE-on-tvOS work is the reason a WebGL2 answer is plausible-but-unproven. **No one has
  published "three.js runs on Apple TV".**

### 3.4 This game's perf profile — what a TV build would inherit

From the repo (`src/quality.ts`, `docs/PERF*.md`):

- Three presets — `high` / `balanced` / `performance` — selected from a device class
  (`desktop` → `high`, `iphone` → `balanced`, `mobile` → `performance`) with an adaptive ladder
  (`LADDER = ['performance','balanced','high']`), plus user-facing `auto|low|medium|high` and a `?q=` URL
  override. Pixel-ratio caps are `min(devicePixelRatio, 2)` (main), `1.5` (garage).
- On a TV this is already almost the right machinery: a TV build would pin a preset (A15/A19 → `high` or
  `balanced`, A12 → `performance`), set a **render scale** target (1080p internal, output 1080p/4K), and let
  the existing adaptive ladder do its job. `?q=high` would be the debug lever.
- **Asset weight:** `dist/` is **69 MB** (measured on this checkout, `du -sh dist`), the imported BeamNG
  track data is ~11 MB per the brief, and `public/` (source assets) is 533 MB. A tvOS app bundling `dist/`
  is a ~70 MB app — fine locally; on the App Store you would want on-demand resources, but that is moot
  (§4).
- Service worker (`dist/sw.js`) provides the offline cache today. **A WKWebView wrapper would not get that
  for free** — see §5.4.

---

## 4. Distribution routes, costs, and reality

### 4.1 App Store (moot for a web wrapper, but the rules matter)

- **Apple Developer Program: 99 USD per membership year** —
  https://developer.apple.com/programs/enroll/ ("Terms and payment", retrieved 24 Dec 2026).
- **Guideline 4.2 Minimum Functionality** (App Review Guidelines, *Last Updated: 16 October 2026* — I read
  the live page): *"Your app should include features, content, and UI that elevate it beyond a repackaged
  website. If your app is not particularly useful, unique, or 'app-like,' it doesn't belong on the App
  Store."* That is the standard web-wrapper rejection.
- **Guideline 2.5.2** (same page, same date): *"Apps should be self-contained in their bundles, and may not
  read or write data outside the designated container area, nor may they download, install, or execute code
  which introduces or changes features or functionality of the app, including other apps."* A wrapper that
  loads its JavaScript from a remote origin is on the wrong side of this line, and even a local wrapper that
  pulls updates over the air is at risk.
- **Guideline 2.4.3** (same page, same date): *"People should be able to use your Apple TV app without the
  need for hardware inputs beyond the Siri remote or third-party game controllers, but feel free to provide
  enhanced functionality when other peripherals are connected. **If you require a game controller, make sure
  you clearly explain that in your metadata** so customers know they need additional equipment to play."*
  → A controller-only driving game is *allowed* on the tvOS App Store **if** the metadata says a controller
  is required. That is one problem solved — the missing one is that there is no way to build the thing.
- **SDK deadline:** from **April 2027** tvOS submissions must be built with the tvOS 27 SDK — Apple
  "Upcoming Requirements" (https://developer.apple.com/news/upcoming-requirements/; current text: *"Since
  April 28, 2026 apps uploaded to App Store Connect must be built with Xcode 26 or later using an SDK for
  iOS 26, iPadOS 26, tvOS 26…"*), reported 9 Sep 2026 by Apple (developer news) and summarised by
  MacObserver (https://www.macobserver.com/news/april-2027-sdk-requirement-five-platforms). Not a blocker,
  just a reason a tvOS target must be built with current Xcode.
- **Blunt verdict:** an App Store release of this game is not blocked by review policy — it is blocked by
  *engineering*: no public WebKit on tvOS means no public-API wrapper exists to submit, and a private-API
  wrapper would be rejected on sight (and the AirSurf author says exactly that: *"That's why it can only be
  installed from Xcode, never through the App Store."*).

### 4.2 TestFlight

- TestFlight supports tvOS: App Store Connect help, "TestFlight Overview" lists iOS, macOS, visionOS,
  **tvOS**, watchOS; external testers up to **10,000**, internal up to 100 —
  https://developer.apple.com/help/app-store-connect/test-a-beta-version/testflight-overview/ (retrieved
  24 Dec 2026). TestFlight itself is on the Apple TV App Store: https://testflight.apple.com/.
- Builds are testable for **90 days** from upload (TestFlight join pages, e.g.
  https://testflight.apple.com/join/hRBzuHxC, retrieved 24 Dec 2026).
- Requires the paid membership. Useful for the *internal* testers here, useless for a private-API app
  (you cannot upload a private-API binary; App Store Connect rejects it and it would fail review).

### 4.3 Ad hoc (registered devices)

- *"Members of the Apple Developer Program and Apple Developer Enterprise Program can register up to **100**
  of the following devices, per product family, per membership year: **Apple TV**, Apple Vision Pro, Apple
  Watch, iPad, iPhone, iPod touch, Mac."* —
  https://developer.apple.com/help/account/devices/devices-overview/ (retrieved 24 Dec 2026).
- Practical meaning: with a paid membership you can put a build on up to 100 Apple TVs a year, and
  provisioning profiles last the membership year rather than a week. For a personal/friends-and-family
  "living room build" that is plenty, but you still cannot use a private API and expect anyone else to
  install it without their own signing.

### 4.4 Free personal team (no $99)

- Free (Personal Team) provisioning profiles **expire after 7 days** — Apple Developer Forums, e.g.
  https://developer.apple.com/forums/thread/712540 ("free (Personal Team) provisioning profiles expire
  after 7 days") and https://developer.apple.com/forums/thread/94034 ("The profile will be valid for 1
  week…"), both community/DTS forum answers (thread dates not shown to me; content stable since 2015).
- Real-world confirmation on Apple TV from a 2026 project README: building **AirSurf** for your own Apple TV
  *"takes about ten minutes the first time, and **a free Apple ID is enough**"* —
  https://github.com/vlad-chibisov/AirSurf (repo created 17 Nov 2026).
- So the cheap path is: **free Apple ID → 7-day builds → re-deploy weekly from a Mac.** Annoying, workable,
  and only for a personal TV.

### 4.5 Getting a build onto the TV at all

- **You need a Mac with Xcode.** Xcode installs to Apple TV over the local network; the Apple TV has no USB
  data port any more (*"Apple TV 4K models dropped the USB-C port"* — Wikipedia). AirSurf's instructions:
  *"on the Apple TV, Settings › Remotes and Devices › Remote App and Devices; in Xcode, Window › Devices and
  Simulators. Select the Apple TV as the run destination and press Run"* — https://github.com/vlad-chibisov/AirSurf.
- **Sideloadly** does support Apple TV, but the portless caveat is explicit: *"If you have an Apple TV with a
  USB port, simply plug it in… If you have a portless Apple TV, **sideloading will only work on macOS**. A
  virtual macOS should also work as long as you are on the same network."* — https://sideloadly.io/faq.html
  (and https://www.sideloadly.io/ advertises "Apple TV Sideloading"). So on current hardware it is a
  Mac-side tool.
- **AltStore does not support Apple TV** (iOS/iPadOS only) — AltStore's own issue tracker and FAQ; a
  community answer: *"Altstore is exclusively available for iPhones and, in certain regions, iPads, but it
  has not been made accessible on tvOS" (r/Stremio, retrieved 24 Dec 2026 —
  https://www.reddit.com/r/Stremio/comments/1x9lppg/current_status_on_stremio_on_appletv_aus/), and
  https://github.com/altstoreio/AltStore/issues/1037 ("Apple TV 4K", where the
  answer is AltServer/Windows paths, not an AltStore tvOS client).
- **TrollStore** (permanent signing via a CoreTrust bug) is used on **tvOS 15.6–16.x only**, per the
  community TV-safari project: *"A full WebKit browser for Apple TV, built to run on **tvOS 15.6 – 16.x** and
  installed with **TrollStore**"* — https://github.com/sojubada/TV-safari (retrieved 24 Dec 2026). Not
  available on tvOS 26/27, and those are the releases that have WebKit at all (§5). Treat TrollStore as
  irrelevant to current hardware.

---

## 5. The 2026 twist: WebKit *is* inside tvOS, behind private API

This is the single most useful thing I found, and it is recent.

### 5.1 The open-source private-API tvOS browser family

All of these are self-build, sideload-only, and all say the same thing about why:

| Project | What it is | Dated evidence |
|---|---|---|
| **AirSurf** — https://github.com/vlad-chibisov/AirSurf | Full tvOS browser with a Siri-Remote pointer, tabs, ad blocking, AVPlayer hand-off | Repo created **17 Nov 2026**. *"WebKit is not public on tvOS, so AirSurf uses private APIs. That's why it can only be installed from Xcode, never through the App Store."* |
| **appletv-browser** — https://github.com/emindeniz99/appletv-browser | Browser on the tvOS-shipped WebKit loaded at runtime | *"It runs on the WebKit that ships with tvOS, loaded at run time, because the tvOS SDK has no WebKit headers. That is private API, so the App Store would not take it… It needs tvOS 26 or later. All testing so far ran on tvOS 27.2."* |
| **Orbrisa** — https://github.com/fdm96/Orbrisa | Tabs, cursor, native player, VLCKit, Reader, RSS | *"Orbrisa uses private Apple APIs (tvOS has no public WebKit). It can never be on the App Store and is meant for sideloading onto your own Apple TV."* (referenced as commit `e6a6db1`, 5 Nov 2026, in TV-safari's lineage table) |
| **Webby** — https://github.com/soitswxlfee/Webby | tvOS 17+; drives tvOS's embedded WebKit; **uses the legacy `UIWebView` private protocol** with synchronous-only JS | *"App Store: Not viable as built (private API)"*; notes JS is called via `stringByEvaluatingJavaScriptFromString:` |
| **TV-safari / tvOSBrowser lineage** — https://github.com/sojubada/TV-safari, https://github.com/jvanakker/tvOSBrowser (fork of steventroughtonsmith/tvOSBrowser) | Backports the above to tvOS 15.6–16 via TrollStore | Lineage table with dates (Oct 2026 fork; v1–v4.22 of TV-safari) |

**What this proves:** a real WebKit engine is present in tvOS, it can render modern pages, and a
self-signed build can drive it. **What it does not prove:** anything about WebGL, WASM, gamepads, or
performance in that engine — none of these projects needed those.

### 5.2 What these authors document about the tvOS WebKit build

From AirSurf's `DEVELOPMENT.md` (read 24 Dec 2026):

- *"WebKit on tvOS doesn't have [Media Source Extensions]"* and *"WebKit on tvOS has no system for
  [extensions]"* → **a stripped WebKit**.
- *"Apps on Apple TV may only write to their **Caches** folder, and their **settings are capped at about
  500 KB**. Compiled ad-block rules, open tabs, thumbnails, cookies and **what sites save in the browser
  (local storage, IndexedDB)** therefore live in Caches, with small copies of tabs and cookies in settings
  in case tvOS clears Caches."*
  → **This is a direct risk to this game's save.** `localStorage['mj-career-v1']` (see `src/career.ts`)
  could be wiped when tvOS clears Caches. Mitigation is already in the product: the **career copy-by-code**
  feature (`src/careerSync.ts`) — plus a wrapper-level mirror of the save into settings storage (§7, G4).
- The app can inject a page script (`BrowserAgent.js`), which implies normal JS execution works.

### 5.3 Igalia's Blink for Apple tvOS (the serious long-term option)

- **9 May 2026** — "Introduce Blink for Apple tvOS", Gyuyoung Kim (Igalia):
  https://blogs.igalia.com/gyuyoung/2026/05/09/introduce-blink-for-apple-tvos/.
  Key facts: tvOS lacks `fork()`, `mach_msg()`, `posix_spawn_*()` → **single-process only**; no
  **BrowserEngineKit**; **no JIT** (V8 JIT disabled); ANGLE, V8 and Dawn adapted for tvOS; *"support for
  hardware-accelerated graphics, media codecs"*; `content_shell` running.
- **15 May 2026** — "Blink for Apple tvOS: 2026 Update":
  https://blogs.igalia.com/gyuyoung/2026/05/15/blink-for-apple-tvos-2026-update/. Key facts: the tvOS
  implementation is **upstreamed into Chromium**; `content_shell` runs on the **simulator and real Apple TV
  devices** (demo at BlinkOn 21, 2026, playing a YouTube video and navigating it with the remote);
  **"WebAssembly now works in interpreted mode"**; VP9 software decode + HW H.264/H.265; **limitations:**
  build instability, no web-platform tests in single-process mode, no accessibility, no file/colour
  pickers, *"we do not aim to build a full-featured browser."*
- Context on why Apple itself does this the hard way: Igalia notes the **YouTube app on Apple TV embeds its
  own web engine, "Cobalt"** (a Chromium fork) — i.e. even Apple's platform partners cannot use a system web
  view on tvOS.
- **Verdict:** interesting to watch, not a distribution path. `content_shell` is not an app you can ship,
  and interpreted WASM would be the wrong engine for Jolt.

### 5.4 Two web-platform features a tvOS wrapper would *not* have

1. **Service Workers**: *"Service Workers are not available for WKWebView, except if your app has web browser
   entitlement"* — Apple Developer Forums thread 745615 (created Jan '24, reply Feb '24), and thread 773539
   ("ServiceWorker Support in iOS WKWebView", created Jan '25): SW registers only with app-bound domains /
   the browser entitlement. → **`dist/sw.js` would not register in a wrapper**; the app would need its
   files bundled locally (69 MB) or fetched from GitHub Pages each launch.
2. **Durable local storage**: Apple forum reports of `localStorage` vanishing in WKWebView
   (https://developer.apple.com/forums/thread/770747 and https://developer.apple.com/forums/thread/751820,
   retrieved 24 Dec 2026) plus AirSurf's Caches-only finding above. Save data must be treated as
   non-durable.

---

## 6. The options, ranked

Ranking is by "chance of actually playing this game on an Apple TV, per unit of effort".

### (1) AirPlay / Screen Mirroring from the iPhone or Mac — **works today, 0 code**

- **What it involves:** open the PWA on the iPhone (already supported), connect an Xbox controller to the
  **iPhone** via Bluetooth (Apple: https://support.apple.com/en-us/111099), then Screen Mirror to the Apple
  TV. Nothing to build, nothing to install on the TV.
- **What the player sees:** the phone's picture, letterboxed/aspect-fit on the TV. Apple's own guidance for
  Mac→Apple TV mirroring is *"up to 1080p HD"*
  (https://support.apple.com/en-lb/guide/mac-studio/apdb8aa4c9cb/2023/mac/14 — Apple support, 2023), and the
  general instructions are https://support.apple.com/en-us/102661 (published 12 Nov 2026).
- **Cost:** $0 (controller).
- **Latency:** this is the problem for a driving game. Apple publishes no figures (so the officially
  *known* number is: unknown). Community measurements: a Moonlight-on-Apple-TV issue measured
  **"about 100–150 ms extra input lag when running Moonlight on AppleTV"**, with **"AppleTV ethernet:
  200+ ms (usually 230–260 ms)"** end-to-end versus ~100 ms on other clients, and *"I did the same test with
  the SteamLink app and found similar latency"* — https://github.com/moonlight-stream/moonlight-ios/issues/643,
  **created 21 July 2024**, still open (read via GitHub API 24 Dec 2026). A separate tool (tvpipe) documents
  *"About 250 to 270 ms on an Apple TV 4K over Wi-Fi"* — https://mitsuhiko.github.io/tvpipe/manual/latency/
  (community). Reddit anecdotes describe mirroring lag as "noticeable… under one second"
  (r/AppleArcade, 2020). Treat 100–250 ms of *added* latency as the realistic band: fine for a menu, painful
  for a truck landing a backflip.
- **Also:** notifications/calls can interrupt mirroring; the phone is the renderer, so the phone also heats
  up; you cannot use the phone as a second screen.
- **Verdict:** the fastest way to watch this game on the living-room TV tonight. Not the way to *ship* it.

### (2) Wired HDMI from the iPhone/iPad/Mac — **works today, 0 code, no added lag**

- Not an Apple TV at all, but it is the honest "big screen with a gamepad today" answer: Apple's own doc —
  *"The Apple USB-C Digital AV Multiport Adapter is compatible with iPhone. This adapter can output video
  from iPhone at up to 4K resolution and 60Hz"* —
  https://support.apple.com/en-us/105099 ("Charge and connect with the USB-C connector on your iPhone",
  retrieved 24 Dec 2026), which also notes *"iPhone models that don't support connecting to external
  displays using the USB-C connector can mirror and play content using AirPlay"* (so check the specific
  model — per third-party collation the iPhone 16e/17e/Air do not output video over USB-C:
  https://screencommand.app/guides/iphone-to-monitor).
- **Verdict:** best picture and zero wireless latency; the cable is the whole product. Worth recommending as
  the interim answer even though it does not answer the Apple TV question.

### (3) A private-API tvOS app wrapping the web build — **possible, sideload only, gated on a spike**

- **What it involves:** a small SwiftUI/Swift app that (a) loads WebKit from tvOS at runtime (the pattern the
  five projects in §5.1 all use), (b) serves the built game from the app bundle (or a local HTTP server so
  `sw.js`/`fetch` behave normally), (c) forwards Siri Remote/controller input, (d) adds a focus layer for
  menus.
- **Cost:** free Apple ID (7-day builds) or $99/yr (1-year profiles, up to 100 Apple TVs via ad hoc, plus
  TestFlight *for non-private builds only*). A **Mac with Xcode** is mandatory; the Apple TV has no USB port.
- **What would have to change in this game:** §7 — a controller-only UI mode and focus navigation over ~17
  buttons/overlays, a 10-foot HUD pass, a pinned quality preset, and save hardening.
- **The gates:** WebGL2 + WASM + WebAudio + Gamepad API inside tvOS's private WebKit are all **UNVERIFIED**
  (§2.4, §3.3). If any of the four is missing, this option dies and the work stops.
- **Verdict:** the only route that ends in "an app on the Apple TV that is this game". Sideload-only, no App
  Store, no sharing with the public. **Do the spike before anything else.**

### (4) Stream the web build from a host machine to the Apple TV — **works today with a PC, costs latency**

- Two shipping tvOS apps do this:
  - **Moonlight Game Streaming** — App Store listing shows **Apple TV, iPad, iPhone**; free;
    *"Up to 4K 120 FPS with HDR"*, *"Local co-op with up to 4 connected controllers"*
    (https://apps.apple.com/us/app/moonlight-game-streaming/id1000551566?platform=tv, retrieved 24 Dec 2026).
    Needs a host (NVIDIA GameStream or **Sunshine**, which works on any GPU).
  - **Steam Link** (Valve) — *"The Steam Link app brings desktop gaming to your Apple TV. Just pair an MFI or
    Steam controller to your Apple TV, connect to a computer running Steam on the same local network"*;
    requires tvOS 11+
    (https://apps.apple.com/us/app/steam-link/id1246969117?platform=tv, retrieved 24 Dec 2026).
  - **Shadow PC** — a cloud Windows PC with a **native tvOS app (tvOS 15+)**
    (https://shadow.tech/us/shadowpc/play-on-tv/apple-tv/, retrieved 24 Dec 2026) — the "no PC at home"
    variant, subscription.
- **What it involves for this game:** run the existing web build in Chrome on the host PC, stream the whole
  desktop. Zero game changes. Controller pairs to the **Apple TV** (Moonlight/Steam Link forward it).
- **The cost:** the same latency evidence as §6(1) — Moonlight on Apple TV measured 200–260 ms end-to-end
  versus ~100 ms on other clients (issue #643, 21 Jul 2024, open), and Steam Link was reported similar in the
  same thread. A second datapoint: tvpipe's 250–270 ms on an Apple TV 4K over Wi-Fi.
- **Verdict:** genuinely works, no code, and gives 4K/HDR/120fps in principle. It is ~1–2 extra frames of
  input lag over a wired controller on the phone, plus a PC that must stay awake. Good for "show the game on
  the big telly", mediocre for a 120 Hz physics driving game.

### (5) A third-party browser app from the tvOS App Store — **does not exist**

- The Apple TV App Store has no browsers (see §1.1). The apps that articles call "an Apple TV web browser"
  are **iPhone/iPad apps that AirPlay to the Apple TV** — read AirWeb's own listing: *"AirWeb runs on any
  iPhone, iPod Touch and iPad that support AirPlay Mirroring and uses AirPlay to show the webpages directly
  on your [TV]"*, platform line **"iPhone, iPad"** (not Apple TV) —
  https://apps.apple.com/us/app/airweb-tv-web-browser/id770893993 (retrieved 24 Dec 2026). Same for
  ScreenCommand/PigeonCast-style tools (vendor sites, retrieved 24 Dec 2026).
- And even if one existed, it would be built on the same stripped tvOS WebKit, so the WebGL/Gamepad question
  would still be unanswered — you would gain nothing over route (3), minus the ability to change anything.
- **Verdict:** dead end.

### (6) A native tvOS port — **no**

- **What it would involve:** a SwiftUI/Metal app with a Metal renderer replacing three.js (SceneKit vs
  RealityKit vs raw Metal), re-authoring the 530-mesh/1.1k-draw-call/2.5M-triangle scene
  (`docs/PERF.md` measurements), re-implementing ~58,500 lines of TypeScript game logic (`src/` totals
  measured on this checkout: 58,511 lines), re-creating the DOM HUD/menus (index.html is 1,315 lines and
  17 buttons plus a dozen overlays), and re-porting the damage/crush/judging/racing/AI/netplay systems.
- **The one thing that would carry over:** **Jolt** is a C++ physics engine (the npm `jolt-physics@1.1.2`
  package is that engine compiled to WASM), so a native build could link Jolt directly — which removes the
  wasm risk but none of the other 90 % of the work.
- **Cost:** months, not weeks. My estimate: **6–12+ engineering months** for parity (the physics tuning
  alone — `src/truck.ts` is 4,027 lines of measured vehicle behaviour, `src/damage.ts` 1,173 lines of crush
  models — is the crown jewel of this project and would have to be re-derived against a new renderer).
- **Verdict:** no. Not for a game whose whole value is 5 years of accumulated feel tuning in JS.

### (7) Ejecta (JavaScriptCore + Canvas + WebGL, no DOM) on tvOS — **no**

- https://github.com/phoboslab/Ejecta — *"a fast, open source JavaScript, Canvas & Audio implementation for
  iOS … and **tvOS** (Apple TV). Think of it as a Browser that can only display a Canvas element."* It
  supports WebGL and even documents hand-feeding three.js a canvas: *"Ejecta always creates the screen Canvas
  element for you… `renderer = new THREE.WebGLRenderer( {canvas: document.getElementById('canvas')} )`"*.
- Why no: it is **unmaintained** (last push **22 June 2021**, per GitHub API, 2,804 stars); it has **no
  DOM** (this game's entire UI is DOM) and **no WebAssembly** for Jolt; and it uses the system JSC, which on
  tvOS is the JIT-less in-process case Apple's DTS describes ("this is also true for all of iOS's child
  platforms"). *"reading/writing Typed Arrays is much slower"* once Ejecta stopped bundling its own JSC
  (its own README).
- **Verdict:** an interesting 2015-era answer to a 2026 problem. No.

### (8) Wait for Blink-for-tvOS (Igalia) — **watch, do not plan**

`content_shell` is upstream but is not a shippable app, has no accessibility/pickers, breaks frequently, and
runs WASM interpreted (Igalia, 15 May 2026). If Chromium's tvOS port matures into an embeddable engine with
a usable API, this game's *existing* web build would become portable to tvOS by whoever ships a browser —
but that is a "revisit in 12 months" line item, not a plan.

---

## 7. What it would take: the minimal TV change set, in this codebase

Assumes the private-API WebKit shell (route 3) passes the spike. Everything below **reuses** what exists.

### G0 — the spike (must be first, blocks everything)

| Item | How | Why |
|---|---|---|
| WebGL2 present? | `canvas.getContext('webgl2')` in the tvOS WebKit host, log the string | §3.3 — unknown |
| WASM + Jolt | `WebAssembly.instantiateStreaming` of the built wasm; time N physics steps | §3.2 — JIT-less risk |
| WebAudio | `new AudioContext()` + a sample | audio path must exist or the game is silent |
| Gamepad API | `navigator.getGamepads()` with a paired Xbox pad; print `axes[0]`, `buttons[7].value` | §2.4 — unknown |
| Save durability | write `localStorage`, relaunch, force a Caches purge | §5.2 |
| Frame rate | run the real build at 1080p with `?q=high` | §3.1 |
Estimated **1–2 engineering days** (needs a Mac + an Apple TV 4K, ideally A15 and A19).

### G1 — Input and focus (the big one)

- **Controller-only UI mode:** a `tvMode` flag (auto-detected when the game is hosted in the tvOS shell, or
  `?tv=1`) that (a) turns the touch UI off, (b) routes a spatial focus ring over the existing menu DOM,
  (c) makes gamepad `A` = confirm and `B` = back.
- **Concrete pieces:** consume the currently-unused `'start'` action (`src/inputs.ts` already emits it;
  `src/main.ts:1871` ignores it) as *confirm*; add D-pad/stick navigation over the 17 `<button>` elements and
  the overlays in `ui.ts`, `menuUi.ts`, `careerUi.ts`, `garage.ts`, `trackPicker.ts`, `tuningUi.ts`,
  `netplayUi.ts`; render a focus state (tvOS focus states are a *design* requirement: HIG "Focus and
  selection" says focused items scale and can have up to five distinct states).
- **Siri-Remote fallback:** the remote presents as `GCMicroGamepad` (D-pad + A/X only). Either support
  "drive with the remote's touch surface as a D-pad" (bad but sometimes required) or declare the controller
  requirement in metadata — guideline 2.4.3 explicitly permits the latter.
- **Mapping:** the existing `controlMap.ts` store already defaults to Xbox indices; nothing to change, but
  the mapping screen (`controlSettings.ts`) needs focus nav too.
- **Effort: 5–8 days.**

### G2 — 10-foot HUD and menus

- Scale type and hit targets for a 1080p/4K viewing distance; the game currently uses `@media` breakpoints
  tuned to phones (`index.html` has ~14 media queries, `orientation: landscape and max-height: 560px` etc.)
  and DPR-2 rendering assumptions (`quality.ts`, `main.ts:621` pixel-ratio cap).
- Confirm/back affordances on every overlay; remove pointer-only affordances (tuningUi, garage spin, damage
  map).
- **Effort: 2–3 days.**

### G3 — Performance profile

- Pin a preset by host class off the tvOS shell (`?q=high` on A15/A19, `?q=performance` on A12) — the
  existing `pickPreset()` + `LADDER` do the rest.
- Add a TV-explicit branch so the device UA/detect does not fall through to `mobile` (the current detection
  keys on iOS/Android UA strings; a tvOS WebView UA is **unknown** — another spike output).
- Render scale: 1080p internal is the safe target; 4K only if the frame budget holds (remember bloom + SMAA
  + a 2.5M-triangle scene per `docs/PERF.md`).
- **Effort: 1–2 days.**

### G4 — Save durability

- Mirror `localStorage['mj-career-v1']` (and `mj-controls-v1`, `mj-mute-v1`, `mj-names`) into the host app's
  settings storage (tvOS apps get ~500 KB there, per AirSurf) and restore on launch.
- Keep the **career copy-by-code** feature as the user-facing escape hatch (`src/careerSync.ts`).
- **Effort: 1–2 days.**

### G5 — Loading and offline

- Bundle `dist/` (69 MB) inside the app, or run a loopback HTTP server in the shell — because **service
  workers are unavailable in WKWebView** (§5.4) and the Caches folder is purgeable.
- Decide the netplay story: MQTT-over-WebSocket to `broker.emqx.io:8084` / `broker.hivemq.com:8884` needs no
  change, but confirm outbound WSS works from the tvOS shell (spike item).
- **Effort: 1–2 days.**

### G6 — Build and signing

- Xcode target, bundle id, team, ad-hoc or free personal team; pair the Apple TV once
  (Settings › Remotes and Devices › Remote App and Devices).
- Free personal team = **7-day** re-deploy cadence; $99/yr = 1-year profiles and up to 100 Apple TVs.
- **Effort: 0.5–1 day** the first time, then minutes per deploy.

### Total

| Block | Days |
|---|---|
| G0 spike | 1–2 |
| G1 focus/controller UI | 5–8 |
| G2 10-foot HUD | 2–3 |
| G3 perf profile | 1–2 |
| G4 save | 1–2 |
| G5 loading/offline | 1–2 |
| G6 build/sign | 0.5–1 |
| **Total** | **≈ 12–20 engineering days**, *gated on the spike* |

For comparison: route (1) AirPlay and route (2) HDMI are **0 days**; route (4) streaming is **0–0.5 days**
(just set up Sunshine/Moonlight on a PC); a native port is **6–12 months**.

---

## 8. Risks and unknowns

**Unknowns that must be measured, not assumed:**

1. Does tvOS's private WebKit expose **WebGL2**? (No public statement either way. ANGLE exists for the tvOS
   Blink port, so it is plausible.)
2. Does its JavaScriptCore run with **JIT** in the WebContent process, or interpreted (as Igalia had to do
   for V8)? A Jolt-WASM physics step in an interpreter is the most likely way this whole route fails.
3. Does **WebAssembly** even instantiate in tvOS WebKit? (§3.2 documents WASM in the *Blink* port only.)
4. Does **`navigator.getGamepads()`** return a paired Xbox controller? If not, the shell must forward
   GameController events into the page by synthesising input — a real but contained amount of Swift plus a
   JS bridge, and it needs the game's input layer to accept injected values.
5. Does **WebAudio** work (needed for `src/audio*.ts`) and is the audio latency acceptable?
6. What UA does a tvOS WebView present? `src/quality.ts` `detectDevice()` keys on iPhone/iPad/Android UA
   strings; an unknown UA could fall into the wrong preset.
7. **Save loss**: tvOS apps may only write Caches and get ~500 KB of settings (§5.2). Career progress could
   be wiped by the OS.

**Risks even if the spike passes:**

- **Private API = no App Store, no TestFlight, no sharing.** Anyone else needs their own Xcode build. Apple
  can change the private surface in any tvOS update (the AirSurf/Webby lineage shows this already happened:
  Webby still uses a `UIWebView`-era private protocol while appletv-browser targets tvOS 26+).
- **Legal/ToS**: using private APIs to ship to third parties is against the Apple Developer Program terms;
  fine for a personal TV, not fine as a distribution plan.
- **7-day expiry** on free accounts (or $99/yr for a year's profiles).
- **Mac required** for every build and every re-deploy (portless Apple TV).
- **Two UIs to maintain** (pointer/touch and focus), unless the game is made focus-first for all platforms.

---

## 9. Recommendation

1. **Now, no code:** put the game on the TV this week via **AirPlay mirroring from the iPhone** (controller
   paired to the phone) or a **USB-C → HDMI** cable from an iPhone 15-or-later/iPad. This is the honest
   answer to "can I play this on the Apple TV" today, and it costs nothing. Expect ~100–250 ms of extra lag
   over mirroring; the cable removes that entirely.
2. **If the Apple TV app is really wanted:** spend **1–2 days** on the §7-G0 spike — a minimal private-API
   WebKit shell (copy the pattern from `emindeniz99/appletv-browser` or `vlad-chibisov/AirSurf`, both of
   which load tvOS's WebKit at runtime) pointed at the built `dist/`, printing WebGL2/WASM/WebAudio/Gamepad
   support and a frame time. **Gate everything on that**: if WebGL2 or WASM is missing, stop and tell the
   user; if they are there, the remaining work is the ~12–20 day TV port in §7.
3. **Do not** plan an App Store release of a web wrapper: there is no public tvOS web view to build it on,
   and guidelines 4.2 (beyond a repackaged website) and 2.5.2 (self-contained bundles, no downloaded code)
   would be aimed straight at it. If a native tvOS app ever ships, note guideline **2.4.3** already allows a
   controller-required game *provided the metadata says so* — that is the one policy question that is
   already answered in our favour.
4. **Do not** start a native rewrite (6–12 months), an Ejecta port (unmaintained, no DOM, no WASM), or a
   "find a browser on the tvOS App Store" search (there is none; AirWeb and friends are iPhone apps that
   AirPlay).
5. **Nice-to-have:** if a TV-mode focus UI is built for this route, it also improves the game on a laptop
   with a controller and on an iPad with a keyboard — so the UI work is not Apple-TV-only work.

---

## 10. Sources (all retrieved 24 December 2026 unless dated)

**Apple — platform & docs**
- HIG, Web views — *"Not supported in tvOS or watchOS"* — https://developer.apple.com/design/human-interface-guidelines/web-views
- `WKWebView` availability (no tvOS) — https://developer.apple.com/documentation/webkit/wkwebview
- HIG, Designing for tvOS — https://developer.apple.com/design/human-interface-guidelines/designing-for-tvos
- HIG, Remotes (Siri Remote button behaviour; touch surface = D-pad in a game) — https://developer.apple.com/design/human-interface-guidelines/remotes
- HIG, Focus and selection (no pointer; focus model for menus) — https://developer.apple.com/design/human-interface-guidelines/focus-and-selection
- HIG, Game controls — https://developer.apple.com/design/human-interface-guidelines/game-controls
- `GCMicroGamepad` (Siri Remote as a gamepad) — https://developer.apple.com/documentation/gamecontroller/gcmicrogamepad
- TVMLKit deprecated in tvOS 18+ — https://developer.apple.com/documentation/tvmlkit (also `…/tvmljs`, `…/tvml`)
- Apple Support 106336 — tvOS 27.3 current, "What's new" — https://support.apple.com/en-us/106336
- Apple Newsroom, 13 Oct 2026 — new Apple TV 4K — https://www.apple.com/newsroom/2026/10/apple-unveils-the-new-apple-tv-4k/
- Apple tech specs: 4K 4th gen (A19) — https://support.apple.com/en-us/149359 · 4K 3rd gen (A15) — https://support.apple.com/en-us/111839
- Apple Support, use a game controller on Apple TV 4K (tvOS 27) — https://support.apple.com/en-ca/guide/tv/atvbc9f8f810/27/tvos/27
- Apple Support, connect a wireless game controller to your Apple device — https://support.apple.com/en-us/111099
- Apple Support 102661 (published 12 Nov 2026) — AirPlay streaming/mirroring — https://support.apple.com/en-us/102661
- Apple Support 105099 — USB-C: connect to displays/monitors (up to 4K60 via AV adapter) — https://support.apple.com/en-us/105099
- Apple Support (Mac Studio guide, 2023) — *"use AirPlay to mirror your screen in up to 1080p HD"* — https://support.apple.com/en-lb/guide/mac-studio/apdb8aa4c9cb/2023/mac/14

**Apple — policy, distribution, entitlements**
- App Review Guidelines, **Last Updated 16 October 2026** — 4.2, 2.5.2, 2.4.3 quoted — https://developer.apple.com/app-store/review/guidelines/
- Apple Developer Program, 99 USD/membership year — https://developer.apple.com/programs/enroll/
- Registered devices: 100 per product family per membership year (Apple TV listed) — https://developer.apple.com/help/account/devices/devices-overview/
- TestFlight Overview (tvOS supported; 10,000 external testers) — https://developer.apple.com/help/app-store-connect/test-a-beta-version/testflight-overview/ · https://testflight.apple.com/
- Upcoming Requirements (SDK minimums) — https://developer.apple.com/news/upcoming-requirements/
- Web Browser Engine entitlement — iOS 17.4+/iPadOS 17.4+ only — https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.web-browser-engine.host · https://developer.apple.com/support/alternative-browser-engines/
- Apple Developer Forums 858626 — Apple DTS (Quinn) on JIT and "all of iOS's child platforms" — https://developer.apple.com/forums/thread/858626 *(date not readable — page blocked a date fetch)*
- Apple Developer Forums 745615 (created Jan '24) / 773539 (created Jan '25) — Service Workers in WKWebView — https://developer.apple.com/forums/thread/745615 · https://developer.apple.com/forums/thread/773539
- Apple Developer Forums 770747 — localStorage disappearing in WKWebView — https://developer.apple.com/forums/thread/770747
- Apple Developer Forums 712540 / 94034 — free (Personal Team) profiles expire after 7 days — https://developer.apple.com/forums/thread/712540 · https://developer.apple.com/forums/thread/94034 *(community/DTS, dates not shown)*

**Igalia — Blink for Apple tvOS**
- 9 May 2026 — "Introduce Blink for Apple tvOS" — https://blogs.igalia.com/gyuyoung/2026/05/09/introduce-blink-for-apple-tvos/
- 15 May 2026 — "Blink for Apple tvOS: 2026 Update" (upstreamed; WASM in interpreted mode; no JIT; content_shell on device) — https://blogs.igalia.com/gyuyoung/2026/05/15/blink-for-apple-tvos-2026-update/
- Igalia blog index — https://blogs.igalia.com/gyuyoung/

**Private-API tvOS WebKit projects (community, 2026)**
- AirSurf (repo created 17 Nov 2026) — https://github.com/vlad-chibisov/AirSurf · `DEVELOPMENT.md` (private API; MSE missing; Caches-only + ~500 KB settings)
- appletv-browser (tvOS 26+, tested on tvOS 27.2) — https://github.com/emindeniz99/appletv-browser
- Orbrisa — https://github.com/fdm96/Orbrisa
- Webby (UIWebView-era private protocol) — https://github.com/soitswxlfee/Webby
- TV-safari (tvOS 15.6–16 + TrollStore) — https://github.com/sojubada/TV-safari · tvOSBrowser fork — https://github.com/jvanakker/tvOSBrowser

**Streaming / TV apps**
- Moonlight Game Streaming (Apple TV listed; free; 4K120 HDR) — https://apps.apple.com/us/app/moonlight-game-streaming/id1000551566?platform=tv
- Steam Link (Apple TV listed; tvOS 11+) — https://apps.apple.com/us/app/steam-link/id1246969117?platform=tv
- Shadow PC on Apple TV (native tvOS app, tvOS 15+) — https://shadow.tech/us/shadowpc/play-on-tv/apple-tv/
- Moonlight issue #643, **created 21 Jul 2024, open** — Apple TV +100–150 ms extra lag; 200+ ms end-to-end — https://github.com/moonlight-stream/moonlight-ios/issues/643
- tvpipe latency notes (community) — ~250–270 ms Apple TV 4K over Wi-Fi — https://mitsuhiko.github.io/tvpipe/manual/latency/
- AirWeb — the commonly cited "Apple TV browser" is an **iPhone/iPad** AirPlay app — https://apps.apple.com/us/app/airweb-tv-web-browser/id770893993

**Sideloading**
- Sideloadly FAQ (Apple TV support; portless Apple TV = macOS only) — https://sideloadly.io/faq.html · https://www.sideloadly.io/
- AltStore (no tvOS client) — https://faq.altstore.io/ · https://github.com/altstoreio/AltStore/issues/1037
- Ejecta (tvOS + WebGL, no DOM; last push 22 Jun 2021) — https://github.com/phoboslab/Ejecta

**Hardware reference (third-party)**
- EveryMac, all Apple TV specs (RAM: 3 GB A12 / 4 GB A15 / 8 GB A19) — https://everymac.com/systems/apple/apple-tv/index-appletv.html
- Wikipedia, "Apple TV (device)" (A10X, A12, A15 5-core, A19 5-core; 4K models dropped the USB-C port; tvOS 27 drops HD + 1st gen) — https://en.wikipedia.org/wiki/Apple_TV_(device)
- MacRumors, 14 Sep 2026 — tvOS 27 released; drops two models — https://www.macrumors.com/2026/09/14/apple-releases-tvos-27/

**Secondary / press (used only where no primary source exists)**
- appnative.io, "Can a web app run on Apple TV?" (updated 10 Dec 2026) — https://appnative.io/blog/can-a-web-app-run-on-apple-tv.html
- r/appletv threads (community) — https://www.reddit.com/r/appletv/comments/1x2jui8/ · https://www.reddit.com/r/appletv/comments/175n6tp/

---

## Appendix: repo facts relied on (read at `38f2bc6`)

- `src/inputs.ts` — unified keyboard/gamepad/touch sampling; the gamepad reader resolves its bindings from
  `src/controlMap.ts` (defaults: throttle button 7/RT, brake button 6/LT, axes 0 and 2, handbrake button 0)
  and emits `steerMode`/`camera`/`reset`/`start`.
  *Note: `src/inputs.ts`, `src/controlMap.ts` and `src/controlSettings.ts` were being edited in the working
  tree while this report was written (file mtimes 09:24–09:26, 24 Dec 2026), so line numbers here may drift;
  the behaviour described above was re-checked against the tree at that time.*
- `src/main.ts:1871` — `inputs.onAction` handles only `camera`, `steerMode`, `reset` (**no `'start'`
  consumer**).
- `src/controlMap.ts` + `src/controlSettings.ts` — remappable binding store (`mj-controls-v1`) with Xbox
  defaults; keyboard/pointer UI.
- `src/ui.ts:529` — `$('startBtn')?.focus()` on menu open; `src/ui.ts:234` — click handler.
- `index.html` — 1,315 lines, 17 `<button>` elements, ~14 `@media` queries, touch controls only when
  `pointer: coarse`; `manifest.webmanifest` + `src`-generated `dist/sw.js` (PWA).
- `src/career.ts` — `localStorage['mj-career-v1']` (+ `sessionStorage` resume note); `src/careerSync.ts` —
  career copy-by-code (the save's escape hatch).
- `src/quality.ts` — presets `high|balanced|performance`, device classes `desktop|iphone|mobile`,
  `LADDER`, `?q=` override, adaptive resolution; header notes profiling on "iPhone 17 Pro / Pro Max on
  iOS 26".
- `dist/` = 69 MB (`du -sh dist`), `public/` = 533 MB, `src/` = 58,511 lines of TypeScript.
