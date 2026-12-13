/**
 * Simulation-only sandbox worker factory shared by fused and scene-3d workbenches.
 *
 * Imports only the simulation guest entry so callers that do not use 2D views never inline the
 * display guest bundle.
 */
import type { SandboxWorker } from '@mica-js/sandbox';
import SimulationEntry from './simulation/entry.ts?sandbox-worker';
import type { IFusedWorkerOptions } from './host/services';

export function createSimulationSandboxWorker(options: IFusedWorkerOptions = {}): SandboxWorker {
  return new SimulationEntry({ name: 'mica-simulation', ...options });
}
