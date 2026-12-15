import type { Value } from '@mica-js/document/fused';
import type { BackendClient, BackendClientOptions } from './client.js';
import type { BackendTelemetryConfig } from './protocol.js';
import type { Scene3DBackendRun, Scene3DBackendRunInput } from './types.js';

function mergeTelemetry(
  base: BackendTelemetryConfig | undefined,
  override: BackendTelemetryConfig | undefined,
): BackendTelemetryConfig | undefined {
  if (base === undefined && override === undefined) return undefined;
  const poseThrottleMs = override?.poseThrottleMs ?? base?.poseThrottleMs;
  const physicsDebug = override?.physicsDebug ?? base?.physicsDebug;
  const electrical = override?.electrical ?? base?.electrical;
  const sensorDebug =
    override?.sensorDebug !== undefined ? override.sensorDebug : base?.sensorDebug;
  return {
    ...(poseThrottleMs === undefined ? {} : { poseThrottleMs }),
    ...(physicsDebug === undefined ? {} : { physicsDebug }),
    ...(electrical === undefined ? {} : { electrical }),
    ...(sensorDebug === undefined ? {} : { sensorDebug }),
  };
}

export function buildBackendClientOptions(
  input: Scene3DBackendRunInput,
  defaults?: {
    readonly telemetry?: BackendTelemetryConfig;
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
  const mergedTelemetry = mergeTelemetry(defaults?.telemetry, input.telemetry);

  return {
    document: input.document,
    placements: input.placements,
    registry: input.registry,
    ...(input.groundRaster === undefined ? {} : { groundRaster: input.groundRaster }),
    ...(input.references === undefined ? {} : { references: input.references }),
    ...(input.simulationSeed === undefined ? {} : { simulationSeed: input.simulationSeed }),
    ...(input.timeScale === undefined ? {} : { timeScale: input.timeScale }),
    ...(input.maxVirtualTimePs === undefined ? {} : { maxVirtualTimePs: input.maxVirtualTimePs }),
    ...(mergedTelemetry === undefined ? {} : { telemetry: mergedTelemetry }),
    ...(input.resolveResource === undefined ? {} : { resolveResource: input.resolveResource }),
    ...(input.readDisk === undefined ? {} : { readDisk: input.readDisk }),
    ...(input.writeDisk === undefined ? {} : { writeDisk: input.writeDisk }),
    ...(input.programs === undefined ? {} : { programs: input.programs }),
    ...(input.binaryOverrides === undefined ? {} : { binaryOverrides: input.binaryOverrides }),
    ...(input.network === undefined ? {} : { network: input.network }),
    ...(mergedEngineOptions === undefined ? {} : { engineOptions: mergedEngineOptions }),
  };
}

export function createBackendRunFromClient(
  client: BackendClient,
  onDispose: () => void | Promise<void>,
): Scene3DBackendRun {
  return {
    capabilities: client.capabilities,
    get state() {
      return client.state;
    },
    ...(client.debug === undefined ? {} : { debug: client.debug }),
    ...(client.physics === undefined ? {} : { physics: client.physics }),
    initialSnapshot: client.initialSnapshot,
    initialDiagnostics: client.initialDiagnostics,
    onDidStateChange: client.onDidStateChange,
    onDidPoseFrame: client.onDidPoseFrame,
    onDidElectricalSnapshot: client.onDidElectricalSnapshot,
    onDidSensorDebugSnapshot: client.onDidSensorDebugSnapshot,
    onDidDiagnostic: client.onDidDiagnostic,
    onDidFault: client.onDidFault,
    getModel: (instanceId) => client.getModel(instanceId),
    applyExternalWrench: (wrench) => client.applyExternalWrench(wrench),
    setTelemetry: (config) => client.setTelemetry(config),
    advance: (steps, options) => client.advance(steps, options),
    getState: () => client.getState(),
    readSnapshot: (query) => client.readSnapshot(query),
    pause: () => client.pause(),
    resume: () => client.resume(),
    setTimeScale: (scale) => client.setTimeScale(scale),
    reset: () => client.reset(),
    stop: () => client.stop(),
    async dispose() {
      try {
        await client.dispose();
      } finally {
        await onDispose();
      }
    },
  };
}
