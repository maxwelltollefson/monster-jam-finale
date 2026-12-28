# Engine layout is baked once at boot — the chassis never follows a garage pick

Player report: *"sometimes the truck will load up in the front engine, and sometimes the truck will
load up in the mid engine, even though the truck should be a front engine. It seems to be kind of
random and or track dependent."*

## Root cause (code path, no measurement needed)

- `src/main.ts:1086` — the physics truck is created **once, at boot**:
  `const truck = createTruck(scene, ctx, mats, undefined, { spawn: arena.spawn });`
  and there is no other `createTruck` call for the player anywhere in `main.ts`. The truck is never
  rebuilt (the `rebuild` hits in main.ts are comments about *not* rebuilding geometry).
- `src/truck.ts:2889-2893` — the layout is decided at that moment and frozen into the build:
  `const enginePlacement = opts?.enginePlacement ?? selectedEnginePlacement();`
  `tuning = { ...tuning, cgBiasZ: enginePlacement === 'front' ? FRONT_ENGINE_CG_BIAS : 0 };`
- `src/truck.ts:5593-5603` — the tube frame / engine / gearbox / radiator are built once by
  `buildChassisDetail(mats, { …, enginePlacement })`. `buildChassisDetail` is called from nowhere
  else in the tree.
- `src/trucks.ts:727-732` — `selectedEnginePlacement()` reads the CURRENT selection
  (`getSelectedTruckId()`, `FALLBACK_TRUCKS` until the catalog resolves).
- Every `onTruckChange` handler (`src/main.ts:2188, 2190`) only updates text and netplay — and the
  hero body/skin swap is a visual swap. Nothing touches the chassis, the weight split or the axle
  trim.

So the physical layout is **whatever was selected when the page booted**:

| what the player does | what he sees |
|---|---|
| boots with a mid truck, picks Max-D (front) in the garage | Max-D's body on a MID-engine chassis |
| boots with Max-D selected, picks Grave Digger | Grave Digger on a FRONT-engine chassis |
| career / per-track override (`setSelectedTruckOverride`, `src/main.ts:4894`, released at `:5122`) | the selection changes for the event, the chassis does not — the layout therefore differs **by track / by career round**, which is exactly the "track dependent" part of the report |

Nothing is random: it is boot-order × which truck the event overrides to.

## Fix (for the implementation pass)

Apply the layout live instead of only at build time:

1. `src/truck.ts` — expose an `applyEnginePlacement(placement)` on the Truck: rebuild only
   `buildChassisDetail(...)` (dispose the old group first — the same pattern `chassisDetail` already
   follows) and re-apply the two physics consequences that were baked with it:
   `tuning.cgBiasZ = placement === 'front' ? FRONT_ENGINE_CG_BIAS : 0` and the front-engine axle
   length trim (`FRONT_ENGINE_TRIM_FRONT +0.085` / `FRONT_ENGINE_TRIM_REAR -0.100`, gated on
   `cgBiasZ` in `axleShock`).
2. `src/main.ts` — call it from the `onTruckChange` handler(s) (`:2188-2190`) so a garage pick
   re-lays the chassis, and from the career override sites (`:4894`) so an event override does too.
3. Verify (must be *seen*, not inferred): boot with a mid truck selected, pick Max-D, and confirm the
   engine is in the nose (`__TRUCK`/probe: chassis detail group children, `cgBiasZ`,
   `FRONT_ENGINE_TRIM`), the weight split reports 53.2 % front, and static pitch ~+0.39 deg as the
   front build measured at boot; then the reverse case (boot front, pick mid) and a career round.
   Also confirm a rebuild does not leak or hitch (chassis detail is ~thousands of tris; measure the
   frame time of the swap and that no material/texture is re-uploaded).
4. Guard the ghost/AI path: `racing.ts:3078` builds the AI truck with `selectedEnginePlacement()`
   too, so the AI truck's layout follows the *player's* pick. It should take the AI truck's own
   catalog row instead (same `enginePlacementOf(def)` lookup) — otherwise an AI Max-D drives a
   mid-engine chassis.
