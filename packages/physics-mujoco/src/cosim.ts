import type { HeadlessRuntime } from '@mica-js/sdk/fused';
import {
  createScene3DCoSimulation as createSdkScene3DCoSimulation,
  validateScene3DTimeLimit as validateTimeLimit,
  type Scene3DTimeLimitEvent,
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
import {
  createElectricalCoordinator,
  type ElectricalCoordinatorOptions,
} from './electrical-coordinator.js';

type ElectricalCoordinator = NonNullable<Awaited<ReturnType<typeof createElectricalCoordinator>>>;

export { validateTimeLimit };
export type {
  Scene3DTimeLimitEvent,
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
export function createScene3DCoSimulation(
  options: Scene3DCoSimulationOptions,
): Promise<Scene3DCoSimulation>;
export function createScene3DCoSimulation(
  options: Scene3DCoSimulationOptions,
  electrical: ElectricalCoordinatorOptions | undefined,
): Promise<Scene3DCoSimulation<HeadlessRuntime | ElectricalCoordinator>>;
export function createScene3DCoSimulation(
  options: Scene3DCoSimulationOptions,
  electrical?: ElectricalCoordinatorOptions,
): Promise<Scene3DCoSimulation<HeadlessRuntime | ElectricalCoordinator>> {
  return createSdkScene3DCoSimulation(
    { ...options, engine: options.engine ?? createMujocoPhysicsEngine() },
    electrical === undefined ? undefined : createElectricalCoordinator.bind(null, electrical),
  );
}
