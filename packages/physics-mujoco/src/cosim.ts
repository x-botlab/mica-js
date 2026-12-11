import {
  createScene3DCoSimulation as createSdkScene3DCoSimulation,
  type Scene3DBodyRef,
  type Scene3DCoSimulation,
  type Scene3DCoSimulationOptions as SdkScene3DCoSimulationOptions,
  type Scene3DElectricalFault,
  type Scene3DElectricalPinState,
  type Scene3DElectricalSnapshot,
  type Scene3DImageDecoder,
  type Scene3DPhysicsStepEvent,
} from '@mica-js/sdk/view3d';
import { createMujocoPhysicsEngine } from './engine.js';

export type {
  Scene3DBodyRef,
  Scene3DCoSimulation,
  Scene3DElectricalFault,
  Scene3DElectricalPinState,
  Scene3DElectricalSnapshot,
  Scene3DImageDecoder,
  Scene3DPhysicsStepEvent,
};

export interface Scene3DCoSimulationOptions extends Omit<SdkScene3DCoSimulationOptions, 'engine'> {
  readonly engine?: SdkScene3DCoSimulationOptions['engine'];
}

/**
 * Prepares and runs a deterministic electrical + rigid-body physics co-simulation session
 * for a `.scene3d` v2 document (RFC 0032), defaulting to the MuJoCo WASM physics engine.
 */
export async function createScene3DCoSimulation(
  options: Scene3DCoSimulationOptions,
): Promise<Scene3DCoSimulation> {
  return createSdkScene3DCoSimulation({
    ...options,
    engine: options.engine ?? createMujocoPhysicsEngine(),
  });
}
