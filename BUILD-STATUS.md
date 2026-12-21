# Build status

Live: https://maxwelltollefson.github.io/monster-jam-finale/

- Event flow: menu (Event 4-driver hot-seat / Practice) -> countdown -> 2:00 clock -> 30 s qualification -> judge cards /30 + fan line + breakdown -> leaderboard. The clock is the normal end: a rollover ends the run early only when the truck is genuinely finished (resting on its roof — upY < -0.5, no tyre down, not moving or rocking — for 1.4 s, or hung up off its wheels for 3 s). A wheelie, a two-wheel save and a roof touch the driver rocks back out of keep the clock running and earn a save instead (ROLLOVER_*/HANG_UP_* in src/game.ts)
- Physics: Jolt wheeled vehicle, 5,443 kg, 66x43 in tires, 3-speed auto, 4WD, 4WS/CRAB; measured 0-28 mph in 4.0 s
- World: Allegiant stand-in bowl (crowd stands, LED ribbon, videoboard, trusses, light banks), dirt ramps, dynamic crushable cars, deformable dirt ruts
- Frame pipeline: bloom + OutputPass + SMAA, with the bloom high-pass and SMAA's canvas blend scrubbed by `isnan`/`isinf` so one non-finite fragment can never be blurred across the frame (measured: a 7 px NaN quad blacked the whole frame, mean luminance 94.7 -> 0.00; scrubbed, 94.7 stays 94.7). A non-finite camera transform is rebuilt from the last good chase pose, and a throwing frame repaints instead of skipping its render
- Audio (procedural WebAudio), fireworks, 12 s replay, chase/onboard/free cameras, PWA service worker

Run locally: `npm run dev` -> http://localhost:8777
