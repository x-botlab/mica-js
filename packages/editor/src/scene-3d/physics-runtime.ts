/**
 * On-demand lazy-loaded MuJoCo co-simulation runner for the 3D workbench.
 *
 * `@mica-js/physics-mujoco` is loaded dynamically only when a document with `physics` runs, so
 * pure-electrical `.scene3d` scenes never pull or initialize MuJoCo WASM.
 */
import type { TimePs } from '@mica-js/core';
import { DisposableStore, Emitter } from '@mica-js/core/lifecycle';
import type { DeviceRegistry } from '@mica-js/document/fused';
import type { Scene3DDocument } from '@mica-js/document/scene-3d';
import type {
  createDefaultScene3DCosimWorker,
  createScene3DCosimWorkerClient,
  Scene3DCosimWorkerClient,
} from '@mica-js/physics-mujoco';
import type {
  DiskReader,
  DiskWriter,
  ProgramSources,
  ResourceResolver,
  RuntimeDiagnostic,
} from '@mica-js/sdk/fused';
import type { View3DPlacement } from '@mica-js/sdk/view3d';
import { createDeviceState, type IDeviceStateProvider } from '../workbench/runtime/device-state';
import type { Scene3DRun } from './types';

export interface Scene3DPhysicsWorkerConnection {
  readonly port: MessagePort;
  onError?(listener: (error: { readonly message?: string }) => void): () => void;
  dispose(): void | Promise<void>;
}

export interface Scene3DPhysicsRuntimeOptions {
  readonly wasmUrl?: string;
  readonly simulationSeed?: number;
  readonly poseThrottleMs?: number;
  readonly loadPhysics?: () => Promise<{
    readonly createScene3DCosimWorkerClient: typeof createScene3DCosimWorkerClient;
    readonly createDefaultScene3DCosimWorker?: typeof createDefaultScene3DCosimWorker;
  }>;
  readonly createWorker?: () =>
    Scene3DPhysicsWorkerConnection | Promise<Scene3DPhysicsWorkerConnection>;
}

export interface StartScene3DPhysicsRunOptions {
  readonly document: Scene3DDocument;
  readonly placements: ReadonlyMap<string, View3DPlacement>;
  readonly registry: DeviceRegistry;
  readonly physics?: Scene3DPhysicsRuntimeOptions;
  readonly resolveResource?: ResourceResolver;
  readonly readDisk?: DiskReader;
  readonly writeDisk?: DiskWriter;
  readonly programs?: ProgramSources;
  readonly deviceStateProvider?: IDeviceStateProvider;
  readonly resolveMaxVirtualTimePs?: (document: Scene3DDocument) => Promise<TimePs | undefined>;
  readonly onTimeLimitReached?: (event: {
    readonly nowPs: TimePs;
    readonly maxVirtualTimePs: TimePs;
  }) => void;
  readonly onDiagnostic?: (diagnostic: RuntimeDiagnostic) => void;
}

export async function startScene3DPhysicsRun(
  options: StartScene3DPhysicsRunOptions,
): Promise<Scene3DRun> {
  const mujoco = await (options.physics?.loadPhysics?.() ?? import('@mica-js/physics-mujoco'));

  const maxVirtualTimePs =
    options.resolveMaxVirtualTimePs !== undefined
      ? await options.resolveMaxVirtualTimePs(options.document)
      : undefined;

  const deviceState =
    options.deviceStateProvider === undefined
      ? undefined
      : createDeviceState(options.deviceStateProvider, options.document, (diag) =>
          options.onDiagnostic?.(diag),
        );
  const bootState = await deviceState?.read();
  const binaryOverrides = new Map<string, Map<string, Uint8Array>>();
  for (const request of bootState?.requests ?? []) {
    if (request.image === undefined) continue;
    let perInstance = binaryOverrides.get(request.instanceId);
    if (perInstance === undefined) {
      perInstance = new Map();
      binaryOverrides.set(request.instanceId, perInstance);
    }
    perInstance.set(request.property, request.image.slice());
  }

  const workerConnection = await (options.physics?.createWorker?.() ??
    mujoco.createDefaultScene3DCosimWorker?.());
  if (workerConnection === undefined) {
    deviceState?.dispose();
    throw new Error(
      '缺少物理联仿 Worker 工厂，请提供 physics.createWorker 或使用默认 @mica-js/physics-mujoco 实现',
    );
  }

  let client: Scene3DCosimWorkerClient;
  try {
    client = await mujoco.createScene3DCosimWorkerClient(workerConnection.port, {
      document: options.document,
      placements: options.placements,
      registry: options.registry,
      maxVirtualTimePs,
      ...(options.physics?.wasmUrl === undefined ? {} : { wasmUrl: options.physics.wasmUrl }),
      ...(options.physics?.simulationSeed === undefined
        ? {}
        : { simulationSeed: options.physics.simulationSeed }),
      ...(options.physics?.poseThrottleMs === undefined
        ? {}
        : { telemetry: { poseThrottleMs: options.physics.poseThrottleMs } }),
      ...(options.resolveResource === undefined
        ? {}
        : { resolveResource: options.resolveResource }),
      ...(options.readDisk === undefined ? {} : { readDisk: options.readDisk }),
      ...(options.writeDisk === undefined ? {} : { writeDisk: options.writeDisk }),
      ...(options.programs === undefined ? {} : { programs: options.programs }),
      ...(binaryOverrides.size === 0 ? {} : { binaryOverrides }),
    });
  } catch (cause) {
    deviceState?.dispose();
    await Promise.resolve(workerConnection.dispose()).catch(() => undefined);
    throw cause;
  }

  const disposables = new DisposableStore();
  let rollbackState: (() => void) | undefined;
  let unsubWorkerError: (() => void) | undefined;
  let disposed = false;

  if (bootState !== undefined && deviceState !== undefined) {
    const baselines: { readonly instanceId: string; readonly image: Uint8Array }[] = [];
    for (const request of bootState.requests) {
      const model = client.getModel(request.instanceId);
      if (model !== undefined) {
        const sub = model.events[request.event]?.((payload) => {
          deviceState.event({
            instanceId: request.instanceId,
            event: request.event,
            payload,
            stateGeneration: 1,
          });
        });
        if (sub !== undefined) disposables.add(sub);
      }
      if (request.image !== undefined) {
        baselines.push({ instanceId: request.instanceId, image: request.image });
      }
    }
    rollbackState = deviceState.activate(1, bootState.slots, baselines);
  }

  unsubWorkerError = workerConnection.onError?.((event) => {
    options.onDiagnostic?.({
      code: 'physics/worker-error',
      message: event.message || 'MuJoCo Worker 运行异常',
    });
  });

  disposables.add(
    client.onDidFault((fault) => {
      options.onDiagnostic?.({
        code: fault.code ?? 'physics/fault',
        message: fault.message,
      });
    }),
  );

  const timeLimitEmitter = new Emitter<{
    readonly nowPs: TimePs;
    readonly maxVirtualTimePs: TimePs;
  }>();
  const pausedEmitter = new Emitter<boolean>();
  let currentPaused = client.state.status === 'paused';
  let notifiedTimeLimit = client.state.timeLimitReached;
  const emitTimeLimit = (state: {
    readonly simTimePs: TimePs;
    readonly maxVirtualTimePs?: TimePs;
    readonly timeLimitReached: boolean;
  }) => {
    if (state.timeLimitReached && state.maxVirtualTimePs !== undefined) {
      timeLimitEmitter.fire({ nowPs: state.simTimePs, maxVirtualTimePs: state.maxVirtualTimePs });
      options.onTimeLimitReached?.({
        nowPs: state.simTimePs,
        maxVirtualTimePs: state.maxVirtualTimePs,
      });
    }
  };
  if (notifiedTimeLimit) {
    emitTimeLimit(client.state);
  }
  disposables.add(timeLimitEmitter);
  disposables.add(pausedEmitter);
  disposables.add(
    client.onDidStateChange((state) => {
      const nextPaused = state.status === 'paused';
      if (nextPaused !== currentPaused) {
        currentPaused = nextPaused;
        pausedEmitter.fire(nextPaused);
      }
      if (state.timeLimitReached && !notifiedTimeLimit) {
        notifiedTimeLimit = true;
        emitTimeLimit(state);
      } else if (!state.timeLimitReached) {
        notifiedTimeLimit = false;
      }
    }),
  );

  const onDidReachTimeLimit = (
    listener: (event: { readonly nowPs: TimePs; readonly maxVirtualTimePs: TimePs }) => void,
  ) => {
    if (client.state.timeLimitReached && client.state.maxVirtualTimePs !== undefined) {
      listener({
        nowPs: client.state.simTimePs,
        maxVirtualTimePs: client.state.maxVirtualTimePs,
      });
    }
    return timeLimitEmitter.event(listener);
  };

  const reportAsyncFailure = (code: string, cause: unknown) => {
    options.onDiagnostic?.({
      code,
      message: cause instanceof Error ? cause.message : String(cause),
    });
  };

  const checkpointState = async () => {
    if (deviceState === undefined) return;
    await deviceState.checkpoint(async (instanceId, method) => {
      const fn = client.getModel(instanceId)?.methods[method];
      if (fn === undefined) throw new Error(`Missing state method "${method}" on "${instanceId}".`);
      return fn(null);
    });
  };

  try {
    await client.resume();
  } catch (cause) {
    unsubWorkerError?.();
    disposables.dispose();
    rollbackState?.();
    deviceState?.dispose();
    await client.dispose().catch(() => undefined);
    await Promise.resolve(workerConnection.dispose()).catch(() => undefined);
    throw cause;
  }

  let disposal: Promise<void> | undefined;

  return {
    getModel: (id) => client.getModel(id),
    capabilities: client.capabilities,
    ...(client.debug === undefined ? {} : { debug: client.debug }),
    ...(client.physics?.bodyOrder === undefined ? {} : { bodyOrder: client.physics.bodyOrder }),
    ...(client.initialSnapshot.pose === undefined
      ? {}
      : { initialFrame: client.initialSnapshot.pose }),
    maxVirtualTimePs,
    get paused() {
      return currentPaused;
    },
    onDidChangePaused: pausedEmitter.event,
    onDidPoseFrame: client.onDidPoseFrame,
    onDidReachTimeLimit,
    onDidElectricalSnapshot: client.onDidElectricalSnapshot,
    onDidSensorDebugSnapshot: client.onDidSensorDebugSnapshot,
    onDidFault: client.onDidFault,
    applyExternalWrench: (wrench) => {
      void client
        .applyExternalWrench(wrench)
        .catch((err) => reportAsyncFailure('physics/wrench', err));
    },
    setDebugTelemetry: (enabled) => {
      void client
        .setTelemetry({ physicsDebug: enabled })
        .catch((err) => reportAsyncFailure('physics/telemetry', err));
    },
    setElectricalProbe: (enabled) => {
      void client
        .setTelemetry({ electrical: enabled })
        .catch((err) => reportAsyncFailure('physics/telemetry', err));
    },
    setSensorDebug: (request) => {
      void client
        .setTelemetry({ sensorDebug: request ?? null })
        .catch((err) => reportAsyncFailure('physics/telemetry', err));
    },
    async pause() {
      if (disposed) return;
      await client.pause();
      await checkpointState();
    },
    resume: () => client.resume(),
    step: (steps = 1) => client.advance(steps, { emitTelemetry: true }).then(() => undefined),
    setTimeScale: (scale) => {
      void client.setTimeScale(scale).catch((err) => reportAsyncFailure('physics/time-scale', err));
    },
    async reset() {
      if (disposed) return;
      await client.pause();
      await checkpointState();
      await client.reset();
      await client.resume();
    },
    dispose() {
      return (disposal ??= (async () => {
        if (disposed) return;
        disposed = true;
        try {
          if (deviceState !== undefined) {
            await client.pause().catch(() => undefined);
            await checkpointState().catch(() => undefined);
          }
          await client.dispose().catch(() => undefined);
        } finally {
          unsubWorkerError?.();
          unsubWorkerError = undefined;
          disposables.dispose();
          deviceState?.dispose();
          await Promise.resolve(workerConnection.dispose()).catch(() => undefined);
        }
      })());
    },
  };
}
