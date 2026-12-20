import initJolt from 'jolt-physics';

export const LAYER_NON_MOVING = 0;
export const LAYER_MOVING = 1;
const NUM_LAYERS = 2;

export interface PhysicsCtx {
  Jolt: any;
  jolt: any;
  system: any;
  bodyInterface: any;
}

/**
 * Contact tuning written into PhysicsSystem.GetPhysicsSettings() right after boot.
 * Field names are exactly the ones the jolt-physics binding exposes on PhysicsSettings
 * (verified in node_modules/jolt-physics/dist/types.d.ts and probed at runtime).
 */
const CONTACT_TUNING: Record<string, number> = {
  // Tight slop (default 0.02): contacts are solved as soon as the shapes touch, so the
  // truck does not sink into one collider and then catch on the edge of its neighbour.
  mPenetrationSlop: 0.02,
  // Large speculative window (default 0.02): contacts are created before the shapes
  // actually touch, so seams between adjacent static boxes stay soft instead of
  // becoming a hard impact that stalls the wheels.
  mSpeculativeContactDistance: 0.08,
  // Faster penetration recovery than the 0.2 default, kept far from instability.
  mBaumgarte: 0.28,
  // Start linear casting earlier (default 0.75) so thin colliders are not tunnelled.
  mLinearCastThreshold: 0.5,
};

/** Reads a numeric field off a binding object, or undefined when the field is absent. */
function readNumber(settings: any, field: string): number | undefined {
  try {
    const value = settings[field];
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function getSettings(system: any): any {
  try {
    return typeof system.GetPhysicsSettings === 'function' ? system.GetPhysicsSettings() : null;
  } catch {
    return null;
  }
}

/**
 * Applies CONTACT_TUNING to the live PhysicsSettings. Every field is probed before it is
 * written, so a binding that lacks the field skips it instead of throwing at boot.
 */
function tuneContactSettings(system: any): void {
  const settings = getSettings(system);
  if (!settings) {
    console.warn('[physics] PhysicsSettings unavailable, contact tuning skipped');
    return;
  }

  const before: Record<string, number> = {};
  const applied: Record<string, number> = {};
  const skipped: string[] = [];

  for (const field of Object.keys(CONTACT_TUNING)) {
    const current = readNumber(settings, field);
    if (current === undefined) {
      skipped.push(field);
      continue;
    }
    before[field] = current;
    try {
      settings[field] = CONTACT_TUNING[field];
      const written = readNumber(settings, field);
      applied[field] = written === undefined ? CONTACT_TUNING[field] : written;
    } catch {
      skipped.push(field);
    }
  }

  if (Object.keys(applied).length === 0) {
    console.warn('[physics] no contact settings applied', { skipped });
    return;
  }

  try {
    system.SetPhysicsSettings(settings);
  } catch (err) {
    console.warn('[physics] SetPhysicsSettings failed', err);
  }

  // Read back from the system to confirm the engine kept the values.
  const live = getSettings(system);
  const liveValues: Record<string, number> = {};
  for (const field of Object.keys(applied)) {
    const value = live ? readNumber(live, field) : undefined;
    if (value !== undefined) liveValues[field] = value;
  }

  console.info('[physics] contact settings', {
    before,
    applied,
    live: liveValues,
    skipped,
  });
}

/** Boots the Jolt WASM module and the physics system with the two-layer filter. */
export async function initPhysics(): Promise<PhysicsCtx> {
  const Jolt: any = await initJolt();

  const settings = new Jolt.JoltSettings();
  settings.mMaxBodies = 4096;
  settings.mMaxBodyPairs = 16384;
  settings.mMaxContactConstraints = 16384;

  const objectFilter = new Jolt.ObjectLayerPairFilterTable(NUM_LAYERS);
  objectFilter.EnableCollision(LAYER_NON_MOVING, LAYER_MOVING);
  objectFilter.EnableCollision(LAYER_MOVING, LAYER_MOVING);

  const BP_NON = new Jolt.BroadPhaseLayer(0);
  const BP_MOV = new Jolt.BroadPhaseLayer(1);
  const bpInterface = new Jolt.BroadPhaseLayerInterfaceTable(NUM_LAYERS, 2);
  bpInterface.MapObjectToBroadPhaseLayer(LAYER_NON_MOVING, BP_NON);
  bpInterface.MapObjectToBroadPhaseLayer(LAYER_MOVING, BP_MOV);

  settings.mObjectLayerPairFilter = objectFilter;
  settings.mBroadPhaseLayerInterface = bpInterface;
  settings.mObjectVsBroadPhaseLayerFilter = new Jolt.ObjectVsBroadPhaseLayerFilterTable(
    settings.mBroadPhaseLayerInterface, 2, settings.mObjectLayerPairFilter, NUM_LAYERS,
  );

  const jolt = new Jolt.JoltInterface(settings);
  Jolt.destroy(settings);

  const system = jolt.GetPhysicsSystem();
  const bodyInterface = system.GetBodyInterface();

  // Gravity stays at the Jolt default (0, -9.81, 0) and the layer filtering is untouched.
  tuneContactSettings(system);

  return { Jolt, jolt, system, bodyInterface };
}
