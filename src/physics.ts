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

  return { Jolt, jolt, system, bodyInterface };
}
