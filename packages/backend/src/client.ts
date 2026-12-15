import type { TimePs } from '@mica-js/core';
import { Emitter, type Event } from '@mica-js/core/lifecycle';
import { createRpc, type RpcPort } from '@mica-js/core/rpc';
import type { DeviceLock, DeviceRegistry, Value } from '@mica-js/document/fused';
import type { Scene3DDocument } from '@mica-js/document/scene-3d';
import {
  FusedRuntimeError,
  type DebugContinueEvent,
  type DebugStopEvent,
  type DebugTargetDescriptor,
  type DiskReader,
  type DiskWriter,
  type IWorkbenchDebugService,
  type ModelEvent,
  type ProgramArtifact,
  type ProgramSources,
  type ResourceResolver,
  type RuntimeModelClient,
} from '@mica-js/sdk/fused';
import {
  validateScene3DTimeLimit,
  type PhysicsExternalWrench,
  type PhysicsSensorDebugRequest,
  type PhysicsSensorDebugSnapshot,
  type PhysicsWorldPoseFrame,
  type Scene3DBodyRef,
  type Scene3DElectricalSnapshot,
  type Scene3DTimeLimitEvent,
  type View3DPlacement,
} from '@mica-js/sdk/view3d';
import {
  backendDebugService,
  backendHostService,
  backendSimService,
  type BackendBinaryOverride,
  type BackendCapabilities,
  type BackendFault,
  type BackendStartRequest,
} from './protocol.js';

export interface BackendClientOptions {
  readonly document: Scene3DDocument;
  readonly placements?: ReadonlyMap<string, View3DPlacement>;
  readonly registry: DeviceRegistry;
  readonly simulationSeed?: number;
  readonly poseThrottleMs?: number;
  readonly debugTelemetry?: boolean;
  readonly timeScale?: number;
  readonly maxVirtualTimePs?: TimePs | undefined;
  readonly resolveResource?: ResourceResolver;
  readonly readDisk?: DiskReader;
  readonly writeDisk?: DiskWriter;
  readonly programs?: ProgramSources;
  readonly binaryOverrides?: ReadonlyMap<string, ReadonlyMap<string, Uint8Array>>;
  readonly engineOptions?: Readonly<Record<string, Value>>;
}

export interface BackendClient {
  readonly capabilities?: BackendCapabilities;
  readonly debug?: IWorkbenchDebugService;
  readonly bodyOrder: readonly Scene3DBodyRef[];
  readonly initialFrame: PhysicsWorldPoseFrame;
  readonly onDidPoseFrame: Event<PhysicsWorldPoseFrame>;
  readonly onDidElectricalSnapshot: Event<Scene3DElectricalSnapshot>;
  readonly onDidSensorDebugSnapshot: Event<PhysicsSensorDebugSnapshot>;
  readonly onDidFault: Event<BackendFault>;
  /** Replays the current run's limit immediately to late subscribers, until reset. */
  readonly onDidReachTimeLimit: Event<Scene3DTimeLimitEvent>;
  getModel(instanceId: string): RuntimeModelClient | undefined;
  applyExternalWrench(wrench: PhysicsExternalWrench): void;
  setDebugTelemetry(enabled: boolean): void;
  setElectricalProbe(enabled: boolean): void;
  setSensorDebug(request: PhysicsSensorDebugRequest | undefined): void;
  step(steps?: number): Promise<void>;
  resume(): Promise<void>;
  pause(): Promise<void>;
  setTimeScale(scale: number): void;
  reset(): Promise<void>;
  dispose(): Promise<void>;
}

function collectProgramArtifactTransfers(artifact: ProgramArtifact | undefined): Transferable[] {
  if (artifact === undefined) return [];
  if (artifact.kind === 'memory') return [artifact.data.buffer as Transferable];
  const transfers: Transferable[] = [];
  for (const file of artifact.files) {
    const buf = file.data.buffer;
    if (!transfers.includes(buf)) transfers.push(buf);
  }
  return transfers;
}

function asFault(cause: unknown): BackendFault {
  if (cause instanceof Error) {
    const code = (cause as { code?: unknown }).code;
    return typeof code === 'string' ? { message: cause.message, code } : { message: cause.message };
  }
  return { message: String(cause) };
}

/**
 * Connects the unified Scene3D workbench to any backend (Web Worker or remote native backend)
 * over an abstract `RpcPort`.
 */
export async function createBackendClient(
  port: RpcPort,
  options: BackendClientOptions,
): Promise<BackendClient> {
  validateScene3DTimeLimit(options.maxVirtualTimePs);
  const rpc = createRpc(port);
  const openCache = new Map<string, Awaited<ReturnType<DeviceRegistry['open']>>>();
  const lockKey = (lock: DeviceLock) => `${lock.id}@${lock.version}:${lock.integrity}`;

  const openLocked = async (lock: DeviceLock) => {
    const key = lockKey(lock);
    let pkg = openCache.get(key);
    if (pkg === undefined) {
      pkg = await options.registry.open(lock);
      openCache.set(key, pkg);
    }
    return pkg;
  };

  const hostReg = rpc.register(
    backendHostService,
    {
      async open(lock) {
        return (await openLocked(lock)).files;
      },
      async read(lock, path) {
        const bytes = await (await openLocked(lock)).read(path);
        return Uint8Array.from(bytes);
      },
      async resolveResource(request) {
        if (options.resolveResource === undefined) {
          throw new Error(
            `Property "${request.property}" on instance "${request.instanceId}" needs resolveResource.`,
          );
        }
        return Uint8Array.from(await options.resolveResource(request));
      },
      async readDisk(path) {
        if (options.readDisk === undefined) {
          throw new Error(`Reading deviceData "${path}" requires readDisk.`);
        }
        return Uint8Array.from(await options.readDisk(path));
      },
      async writeDisk(path, bytes) {
        if (options.writeDisk === undefined) return;
        await options.writeDisk(path, Uint8Array.from(bytes));
      },
      async resolveProgram(projectId, target) {
        const provider = options.programs?.projects;
        if (provider === undefined) {
          throw new Error(`Resolving project program "${projectId}" requires programs.projects.`);
        }
        const artifact = await provider.resolve(projectId, target);
        if (artifact.kind === 'memory') {
          return { ...artifact, data: Uint8Array.from(artifact.data) };
        }
        return {
          ...artifact,
          files: artifact.files.map((file) => ({
            path: file.path,
            data: Uint8Array.from(file.data),
          })),
        };
      },
    },
    {
      transfer: (member, value) => {
        if (
          (member === 'read' || member === 'resolveResource' || member === 'readDisk') &&
          value instanceof Uint8Array
        ) {
          return [value.buffer];
        }
        if (member === 'resolveProgram') {
          return collectProgramArtifactTransfers(value as ProgramArtifact | undefined);
        }
        return [];
      },
    },
  );

  const proxy = rpc.getProxy(backendSimService, {
    transfer: (member, args) => {
      if (member !== 'start') return [];
      const req = args[0] as BackendStartRequest | undefined;
      if (req?.binaryOverrides === undefined) return [];
      const transfers: Transferable[] = [];
      for (const entry of req.binaryOverrides) {
        const buf = entry.bytes.buffer;
        if (!transfers.includes(buf)) transfers.push(buf);
      }
      return transfers;
    },
  });

  const poseEmitter = new Emitter<PhysicsWorldPoseFrame>();
  const electricalEmitter = new Emitter<Scene3DElectricalSnapshot>();
  const sensorDebugEmitter = new Emitter<PhysicsSensorDebugSnapshot>();
  const faultEmitter = new Emitter<BackendFault>();
  const eventEmitters = new Map<string, Map<string, Emitter<ModelEvent<Value>>>>();
  const limitEmitter = new Emitter<Scene3DTimeLimitEvent>();
  let disposed = false;
  const rpcErrorSub = rpc.onDidError((error) => {
    if (!disposed) faultEmitter.fire(asFault(error));
  });
  const rpcCloseSub = rpc.onDidClose(() => {
    if (!disposed) {
      faultEmitter.fire({
        code: 'backend/disconnected',
        message: 'Backend connection closed unexpectedly.',
      });
    }
  });
  let reachedLimit: Scene3DTimeLimitEvent | undefined;
  const limitUnsub = proxy.onDidReachTimeLimit((event) => {
    reachedLimit = event;
    limitEmitter.fire(event);
  });

  let latestPose: PhysicsWorldPoseFrame | undefined;
  const poseUnsub = proxy.onDidPoseFrame((frame) => {
    if (options.maxVirtualTimePs !== undefined) latestPose = frame;
    poseEmitter.fire(frame);
  });
  const electricalUnsub = proxy.onDidElectricalSnapshot((snap) => electricalEmitter.fire(snap));
  const sensorDebugUnsub = proxy.onDidSensorDebugSnapshot((snap) => sensorDebugEmitter.fire(snap));
  const faultUnsub = proxy.onDidFault((fault) => faultEmitter.fire(fault));
  const modelUnsub = proxy.onDidModelEvent((entry) => {
    eventEmitters.get(entry.instanceId)?.get(entry.event)?.fire(entry.payload);
  });

  const serializedBinaryOverrides: BackendBinaryOverride[] = [];
  if (options.binaryOverrides !== undefined) {
    for (const [instanceId, propMap] of options.binaryOverrides) {
      for (const [property, bytes] of propMap) {
        serializedBinaryOverrides.push({ instanceId, property, bytes: Uint8Array.from(bytes) });
      }
    }
  }

  let debugCleanup: (() => void) | undefined;

  try {
    const started = await proxy.start({
      document: options.document,
      maxVirtualTimePs: options.maxVirtualTimePs,
      ...(options.placements === undefined ? {} : { placements: [...options.placements.values()] }),
      ...(options.simulationSeed === undefined ? {} : { simulationSeed: options.simulationSeed }),
      ...(options.poseThrottleMs === undefined ? {} : { poseThrottleMs: options.poseThrottleMs }),
      ...(options.debugTelemetry === undefined ? {} : { debugTelemetry: options.debugTelemetry }),
      ...(options.timeScale === undefined ? {} : { timeScale: options.timeScale }),
      ...(options.resolveResource === undefined ? {} : { hasResolveResource: true }),
      ...(options.readDisk === undefined ? {} : { hasReadDisk: true }),
      ...(options.writeDisk === undefined ? {} : { hasWriteDisk: true }),
      ...(options.programs?.projects === undefined ? {} : { hasProgramProjects: true }),
      ...(serializedBinaryOverrides.length === 0
        ? {}
        : { binaryOverrides: serializedBinaryOverrides }),
      ...(options.engineOptions === undefined ? {} : { engineOptions: options.engineOptions }),
    });

    const models = new Map<string, RuntimeModelClient>();
    for (const descriptor of started.models) {
      const methods: Record<string, (params: Value) => Promise<Value>> = {};
      for (const name of descriptor.methods) {
        methods[name] = (params) => proxy.callModelMethod(descriptor.instanceId, name, params);
      }
      const instEvents = new Map<string, Emitter<ModelEvent<Value>>>();
      const events: Record<string, Event<ModelEvent<Value>>> = {};
      for (const name of descriptor.events) {
        const emitter = new Emitter<ModelEvent<Value>>();
        instEvents.set(name, emitter);
        events[name] = emitter.event;
      }
      eventEmitters.set(descriptor.instanceId, instEvents);
      models.set(descriptor.instanceId, { methods, events });
    }

    let debugService: IWorkbenchDebugService | undefined;
    if (started.capabilities?.debug === true || started.debugTargets !== undefined) {
      const debugProxy = rpc.getProxy(backendDebugService);
      let cachedTargets: readonly DebugTargetDescriptor[] =
        started.debugTargets ?? (await debugProxy.getTargets());
      const targetsEmitter = new Emitter<readonly DebugTargetDescriptor[]>();
      const stopEmitter = new Emitter<DebugStopEvent>();
      const continueEmitter = new Emitter<DebugContinueEvent>();

      const targetsUnsub = debugProxy.onDidChangeTargets((targets) => {
        cachedTargets = targets;
        targetsEmitter.fire(targets);
      });
      const stopUnsub = debugProxy.onDidStop((event) => stopEmitter.fire(event));
      const continueUnsub = debugProxy.onDidContinue((event) => continueEmitter.fire(event));

      debugCleanup = () => {
        const hadTargets = cachedTargets.length > 0;
        cachedTargets = Object.freeze([]);
        targetsUnsub();
        stopUnsub();
        continueUnsub();
        if (hadTargets) targetsEmitter.fire(cachedTargets);
        targetsEmitter.dispose();
        stopEmitter.dispose();
        continueEmitter.dispose();
      };

      const normalizeDebugError = (instanceId: string, cause: unknown): Error => {
        if (cause instanceof FusedRuntimeError) return cause;
        if (cause instanceof Error && cause.name === 'Scene3DDebugWireError') {
          try {
            const parsed = JSON.parse(cause.message) as {
              readonly code?: unknown;
              readonly message?: unknown;
              readonly instanceId?: unknown;
            };
            if (typeof parsed.code === 'string' && typeof parsed.message === 'string') {
              return new FusedRuntimeError(
                parsed.code,
                parsed.message,
                typeof parsed.instanceId === 'string' ? parsed.instanceId : instanceId,
              );
            }
          } catch {
            /* Fall through to generic handling. */
          }
        }
        if (cause instanceof Error && cause.name === 'RpcDisconnectedError') {
          return new FusedRuntimeError('debug/disconnected', cause.message, instanceId);
        }
        if (cause instanceof Error) {
          const code = (cause as { readonly code?: unknown }).code;
          if (
            typeof code === 'string' &&
            (code.startsWith('debug/') || code.startsWith('runtime/') || code.startsWith('model/'))
          ) {
            return new FusedRuntimeError(code, cause.message, instanceId);
          }
          return cause;
        }
        return new Error(String(cause));
      };

      const invokeDebug = async <T>(instanceId: string, call: () => Promise<T>): Promise<T> => {
        if (disposed) {
          throw new FusedRuntimeError(
            'debug/disconnected',
            'Debug session disconnected.',
            instanceId,
          );
        }
        try {
          return await call();
        } catch (cause) {
          throw normalizeDebugError(instanceId, cause);
        }
      };

      debugService = {
        getTargets: () => (disposed ? [] : cachedTargets),
        onDidChangeTargets: targetsEmitter.event,
        onDidStop: stopEmitter.event,
        onDidContinue: continueEmitter.event,
        setBreakpoints: (instanceId, breakpoints) =>
          invokeDebug(instanceId, () => debugProxy.setBreakpoints(instanceId, breakpoints)),
        setExceptionBreakpoints: (instanceId, filters) =>
          invokeDebug(instanceId, () => debugProxy.setExceptionBreakpoints(instanceId, filters)),
        pause: (instanceId) => invokeDebug(instanceId, () => debugProxy.pause(instanceId)),
        continue: (instanceId) => invokeDebug(instanceId, () => debugProxy.continue(instanceId)),
        stepInstruction: (instanceId, stepOptions) =>
          invokeDebug(instanceId, () => debugProxy.stepInstruction(instanceId, stepOptions)),
        reset: (instanceId, resetOptions) =>
          invokeDebug(instanceId, () => debugProxy.reset(instanceId, resetOptions)),
        getExecutionState: (instanceId) =>
          invokeDebug(instanceId, () => debugProxy.getExecutionState(instanceId)),
        readRegisters: (instanceId, groupId) =>
          invokeDebug(instanceId, () => debugProxy.readRegisters(instanceId, groupId)),
        readMemory: (instanceId, addressSpace, address, length) =>
          invokeDebug(instanceId, () =>
            debugProxy.readMemory(instanceId, addressSpace, address, length),
          ),
        disassemble: (instanceId, address, count) =>
          invokeDebug(instanceId, () => debugProxy.disassemble(instanceId, address, count)),
      };
    }

    return {
      ...(started.capabilities === undefined ? {} : { capabilities: started.capabilities }),
      ...(debugService === undefined ? {} : { debug: debugService }),
      bodyOrder: started.bodyOrder,
      initialFrame: started.initialFrame,
      onDidPoseFrame(listener, thisArgs, disposables) {
        const sub = poseEmitter.event(listener, thisArgs, disposables);
        if (!disposed && reachedLimit && latestPose) listener.call(thisArgs, latestPose);
        return sub;
      },
      onDidElectricalSnapshot: electricalEmitter.event,
      onDidSensorDebugSnapshot: sensorDebugEmitter.event,
      onDidFault: faultEmitter.event,
      onDidReachTimeLimit(listener, thisArgs, disposables) {
        const sub = limitEmitter.event(listener, thisArgs, disposables);
        if (!disposed && reachedLimit !== undefined) listener.call(thisArgs, reachedLimit);
        return sub;
      },
      getModel: (instanceId) => models.get(instanceId),
      applyExternalWrench(wrench) {
        if (disposed) return;
        void proxy.applyExternalWrench(wrench).catch((cause) => faultEmitter.fire(asFault(cause)));
      },
      setDebugTelemetry(enabled) {
        if (disposed) return;
        void proxy.setDebugTelemetry(enabled).catch((cause) => faultEmitter.fire(asFault(cause)));
      },
      setElectricalProbe(enabled) {
        if (disposed) return;
        void proxy.setElectricalProbe(enabled).catch((cause) => faultEmitter.fire(asFault(cause)));
      },
      setSensorDebug(request) {
        if (disposed) return;
        void proxy.setSensorDebug(request).catch((cause) => faultEmitter.fire(asFault(cause)));
      },
      step: (steps?: number) => proxy.step(steps),
      resume: () => proxy.resume(),
      pause: () => proxy.pause(),
      setTimeScale(scale) {
        if (disposed) return;
        void proxy.setTimeScale(scale).catch((cause) => faultEmitter.fire(asFault(cause)));
      },
      async reset() {
        await proxy.reset();
        reachedLimit = undefined;
      },
      async dispose() {
        if (disposed) return;
        disposed = true;
        try {
          await proxy.dispose();
        } catch {
          /* Best-effort remote teardown before closing the RPC port. */
        } finally {
          debugCleanup?.();
          rpcErrorSub.dispose();
          rpcCloseSub.dispose();
          poseUnsub();
          electricalUnsub();
          sensorDebugUnsub();
          faultUnsub();
          limitUnsub();
          limitEmitter.dispose();
          modelUnsub();
          hostReg.dispose();
          for (const inst of eventEmitters.values()) {
            for (const emitter of inst.values()) emitter.dispose();
          }
          eventEmitters.clear();
          poseEmitter.dispose();
          electricalEmitter.dispose();
          sensorDebugEmitter.dispose();
          faultEmitter.dispose();
          rpc.dispose();
        }
      },
    };
  } catch (cause) {
    disposed = true;
    debugCleanup?.();
    rpcErrorSub.dispose();
    rpcCloseSub.dispose();
    poseUnsub();
    electricalUnsub();
    sensorDebugUnsub();
    faultUnsub();
    limitUnsub();
    limitEmitter.dispose();
    modelUnsub();
    hostReg.dispose();
    poseEmitter.dispose();
    electricalEmitter.dispose();
    sensorDebugEmitter.dispose();
    faultEmitter.dispose();
    rpc.dispose();
    throw cause;
  }
}
