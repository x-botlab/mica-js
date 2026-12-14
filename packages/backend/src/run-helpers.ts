import type { Value } from '@mica-js/document/fused';
import type { BackendClient, BackendClientOptions } from './client.js';
import type { Scene3DBackendRun, Scene3DBackendRunInput } from './types.js';

export function buildBackendClientOptions(
  input: Scene3DBackendRunInput,
  defaults?: {
    readonly poseThrottleMs?: number;
    readonly engineOptions?: Readonly<Record<string, Value>>;
  },
): BackendClientOptions {
  const mergedEngineOptions =
    defaults?.engineOptions === undefined && input.engineOptions === undefined
      ? undefined
      : {
          ...defaults?.engineOptions,
          ...input.engineOptions,
        };

  return {
    document: input.document,
    placements: input.placements,
    registry: input.registry,
    poseThrottleMs: input.poseThrottleMs ?? defaults?.poseThrottleMs ?? 8,
    ...(input.simulationSeed === undefined ? {} : { simulationSeed: input.simulationSeed }),
    ...(input.debugTelemetry === undefined ? {} : { debugTelemetry: input.debugTelemetry }),
    ...(input.timeScale === undefined ? {} : { timeScale: input.timeScale }),
    ...(input.maxVirtualTimePs === undefined ? {} : { maxVirtualTimePs: input.maxVirtualTimePs }),
    ...(input.resolveResource === undefined ? {} : { resolveResource: input.resolveResource }),
    ...(input.readDisk === undefined ? {} : { readDisk: input.readDisk }),
    ...(input.writeDisk === undefined ? {} : { writeDisk: input.writeDisk }),
    ...(input.programs === undefined ? {} : { programs: input.programs }),
    ...(input.binaryOverrides === undefined ? {} : { binaryOverrides: input.binaryOverrides }),
    ...(mergedEngineOptions === undefined ? {} : { engineOptions: mergedEngineOptions }),
  };
}

export function createBackendRunFromClient(
  client: BackendClient,
  input: Scene3DBackendRunInput,
  autoResume: boolean,
  onDispose: () => void | Promise<void>,
): Scene3DBackendRun {
  return {
    getModel: (instanceId) => client.getModel(instanceId),
    ...(client.capabilities === undefined ? {} : { capabilities: client.capabilities }),
    ...(client.debug === undefined ? {} : { debug: client.debug }),
    bodyOrder: client.bodyOrder,
    initialFrame: client.initialFrame,
    onDidPoseFrame: client.onDidPoseFrame,
    ...(autoResume ? {} : { paused: true }),
    ...(input.maxVirtualTimePs === undefined
      ? {}
      : {
          maxVirtualTimePs: input.maxVirtualTimePs,
          onDidReachTimeLimit: client.onDidReachTimeLimit,
        }),
    onDidElectricalSnapshot: client.onDidElectricalSnapshot,
    onDidSensorDebugSnapshot: client.onDidSensorDebugSnapshot,
    onDidFault: client.onDidFault,
    applyExternalWrench: (wrench) => client.applyExternalWrench(wrench),
    setDebugTelemetry: (enabled) => client.setDebugTelemetry(enabled),
    setElectricalProbe: (enabled) => client.setElectricalProbe(enabled),
    setSensorDebug: (request) => client.setSensorDebug(request),
    pause: () => client.pause(),
    resume: () => client.resume(),
    step: (steps) => client.step(steps),
    setTimeScale: (scale) => client.setTimeScale(scale),
    async reset() {
      await client.reset();
      if (autoResume) await client.resume();
    },
    async dispose() {
      try {
        await client.dispose();
      } finally {
        await onDispose();
      }
    },
  };
}
