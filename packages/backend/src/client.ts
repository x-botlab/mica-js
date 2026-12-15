import type { TimePs } from '@mica-js/core';
import { Emitter, type Event } from '@mica-js/core/lifecycle';
import { createRpc, type RpcPort } from '@mica-js/core/rpc';
import type { DeviceLock, DeviceRegistry, Value, VoltageReference } from '@mica-js/document/fused';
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
  type RuntimeDiagnostic,
  type RuntimeModelClient,
} from '@mica-js/sdk/fused';
import {
  validateScene3DTimeLimit,
  type PhysicsExternalWrench,
  type PhysicsSensorDebugSnapshot,
  type PhysicsWorldPoseFrame,
  type Scene3DBodyRef,
  type Scene3DElectricalSnapshot,
  type View3DPlacement,
  type View3DRasterTexture,
} from '@mica-js/sdk/view3d';
import {
  BACKEND_ERROR_CODES,
  BACKEND_PROTOCOL_VERSION,
  backendDebugService,
  backendHostService,
  backendNetHostService,
  backendSimService,
  type BackendAdvanceOptions,
  type BackendAdvanceResult,
  type BackendBinaryOverride,
  type BackendCapabilities,
  type BackendFault,
  type BackendNetFrame,
  type BackendNetPortInfo,
  type BackendRunState,
  type BackendSnapshot,
  type BackendSnapshotQuery,
  type BackendStartRequest,
  type BackendTelemetryConfig,
} from './protocol.js';
import type { BackendNetworkHost } from './types.js';

export interface BackendClientOptions {
  readonly document: Scene3DDocument;
  readonly placements: ReadonlyMap<string, View3DPlacement>;
  readonly registry: DeviceRegistry;
  readonly groundRaster?: View3DRasterTexture;
  readonly references?: readonly VoltageReference[];
  readonly simulationSeed?: number;
  readonly timeScale?: number;
  readonly maxVirtualTimePs?: TimePs | undefined;
  readonly telemetry?: BackendTelemetryConfig;
  readonly resolveResource?: ResourceResolver;
  readonly readDisk?: DiskReader;
  readonly writeDisk?: DiskWriter;
  readonly programs?: ProgramSources;
  readonly binaryOverrides?: ReadonlyMap<string, ReadonlyMap<string, Uint8Array>>;
  readonly network?: BackendNetworkHost;
  readonly engineOptions?: Readonly<Record<string, Value>>;
}

export interface BackendClient {
  readonly capabilities: BackendCapabilities;
  readonly state: BackendRunState;
  readonly debug?: IWorkbenchDebugService;
  readonly physics?: {
    readonly bodyOrder: readonly Scene3DBodyRef[];
  };
  readonly initialSnapshot: BackendSnapshot;
  readonly initialDiagnostics: readonly RuntimeDiagnostic[];
  readonly onDidStateChange: Event<BackendRunState>;
  readonly onDidPoseFrame: Event<PhysicsWorldPoseFrame>;
  readonly onDidElectricalSnapshot: Event<Scene3DElectricalSnapshot>;
  readonly onDidSensorDebugSnapshot: Event<PhysicsSensorDebugSnapshot>;
  readonly onDidDiagnostic: Event<RuntimeDiagnostic>;
  readonly onDidFault: Event<BackendFault>;
  getModel(instanceId: string): RuntimeModelClient | undefined;
  applyExternalWrench(wrench: PhysicsExternalWrench): Promise<void>;
  setTelemetry(config: BackendTelemetryConfig): Promise<void>;
  advance(steps: number, options?: BackendAdvanceOptions): Promise<BackendAdvanceResult>;
  getState(): Promise<BackendRunState>;
  readSnapshot(query: BackendSnapshotQuery): Promise<BackendSnapshot>;
  resume(): Promise<void>;
  pause(): Promise<void>;
  setTimeScale(scale: number): Promise<void>;
  reset(): Promise<BackendSnapshot>;
  stop(): Promise<void>;
  dispose(): Promise<void>;
}

export interface BackendConnection {
  readonly capabilities: BackendCapabilities;
  readonly onDidFault: Event<BackendFault>;
  startSession(options: BackendClientOptions): Promise<BackendClient>;
  dispose(): Promise<void>;
}

function addTransferable(view: ArrayBufferView | undefined, out: Transferable[]): void {
  if (view === undefined) return;
  const buf = view.buffer;
  if (view.byteOffset !== 0 || view.byteLength !== buf.byteLength) return;
  if (!out.includes(buf)) out.push(buf);
}

function collectProgramArtifactTransfers(artifact: ProgramArtifact | undefined): Transferable[] {
  if (artifact === undefined) return [];
  if (artifact.kind === 'memory') {
    const out: Transferable[] = [];
    addTransferable(artifact.data, out);
    return out;
  }
  const transfers: Transferable[] = [];
  for (const file of artifact.files) {
    addTransferable(file.data, transfers);
  }
  return transfers;
}

function collectReadMapTransfers(
  files: Readonly<Record<string, Uint8Array>> | undefined,
): Transferable[] {
  if (files === undefined) return [];
  const transfers: Transferable[] = [];
  for (const bytes of Object.values(files)) {
    addTransferable(bytes, transfers);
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

function makeCodedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/**
 * Connects to a backend over an abstract `RpcPort`, validates `handshake()` protocol compatibility,
 * and allows reusing the same connection across sequential `startSession()` / `stop()` runs.
 */
export async function createBackendConnection(port: RpcPort): Promise<BackendConnection> {
  const rpc = createRpc(port);
  const simProxy = rpc.getProxy(backendSimService, {
    transfer: (member, args) => {
      if (member !== 'start') return [];
      const req = args[0] as BackendStartRequest | undefined;
      if (req === undefined) return [];
      const transfers: Transferable[] = [];
      for (const entry of req.binaryOverrides ?? []) {
        addTransferable(entry.bytes, transfers);
      }
      addTransferable(req.scene.groundRaster?.data, transfers);
      return transfers;
    },
  });

  const connFaultEmitter = new Emitter<BackendFault>();
  let connDisposed = false;
  let activeStop: (() => Promise<void>) | undefined;
  let activeFaultSink: ((fault: BackendFault) => void) | undefined;

  const rpcErrorSub = rpc.onDidError((error) => {
    if (connDisposed) return;
    const fault = asFault(error);
    activeFaultSink?.(fault);
    connFaultEmitter.fire(fault);
  });

  const rpcCloseSub = rpc.onDidClose(() => {
    if (connDisposed) return;
    const fault: BackendFault = {
      code: BACKEND_ERROR_CODES.disconnected,
      message: 'Backend connection closed unexpectedly.',
    };
    activeFaultSink?.(fault);
    connFaultEmitter.fire(fault);
  });

  let capabilities: BackendCapabilities;
  try {
    capabilities = await simProxy.handshake();
    if (capabilities.protocolVersion !== BACKEND_PROTOCOL_VERSION) {
      throw makeCodedError(
        BACKEND_ERROR_CODES.unsupportedProtocol,
        `Unsupported backend protocol version: ${capabilities.protocolVersion}`,
      );
    }
  } catch (cause) {
    connDisposed = true;
    rpcErrorSub.dispose();
    rpcCloseSub.dispose();
    connFaultEmitter.dispose();
    rpc.dispose();
    throw cause;
  }

  const startSession = async (options: BackendClientOptions): Promise<BackendClient> => {
    if (connDisposed) {
      throw makeCodedError(
        BACKEND_ERROR_CODES.disconnected,
        'Backend connection is already disposed.',
      );
    }
    if (activeStop !== undefined) {
      throw makeCodedError(
        BACKEND_ERROR_CODES.invalidState,
        'An active backend session is already running on this connection; call stop() first.',
      );
    }
    validateScene3DTimeLimit(options.maxVirtualTimePs);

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
        async read(lock, paths) {
          const pkg = await openLocked(lock);
          const entries = await Promise.all(
            paths.map(async (path) => [path, Uint8Array.from(await pkg.read(path))] as const),
          );
          const result: Record<string, Uint8Array> = Object.create(null);
          for (const [path, bytes] of entries) {
            result[path] = bytes;
          }
          return result;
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
          if (member === 'read') {
            return collectReadMapTransfers(value as Readonly<Record<string, Uint8Array>>);
          }
          if (
            (member === 'resolveResource' || member === 'readDisk') &&
            value instanceof Uint8Array
          ) {
            const out: Transferable[] = [];
            addTransferable(value, out);
            return out;
          }
          if (member === 'resolveProgram') {
            return collectProgramArtifactTransfers(value as ProgramArtifact | undefined);
          }
          return [];
        },
      },
    );

    const netHost = options.network;
    const netReg =
      netHost === undefined
        ? undefined
        : rpc.register(
            backendNetHostService,
            {
              attachPort: (spec) => netHost.attachPort(spec),
              updatePort: (portId, patch) => netHost.updatePort(portId, patch),
              detachPort: (portId) => netHost.detachPort(portId),
              sendFrames: (frames) => netHost.sendFrames(frames),
              onDidReceiveFrames: (listener) => {
                const sub = netHost.onDidReceiveFrames(listener);
                return () => sub.dispose();
              },
              onDidLinkChange: (listener) => {
                const sub = netHost.onDidLinkChange(listener);
                return () => sub.dispose();
              },
            },
            {
              transfer: (member, value) => {
                if (member === 'attachPort') {
                  const info = value as BackendNetPortInfo | undefined;
                  const out: Transferable[] = [];
                  addTransferable(info?.mac, out);
                  return out;
                }
                if (member === 'onDidReceiveFrames') {
                  const args = value as readonly unknown[];
                  const frames = args[0] as readonly BackendNetFrame[] | undefined;
                  if (frames === undefined) return [];
                  const out: Transferable[] = [];
                  for (const entry of frames) addTransferable(entry.frame, out);
                  return out;
                }
                return [];
              },
            },
          );

    const stateEmitter = new Emitter<BackendRunState>();
    const poseEmitter = new Emitter<PhysicsWorldPoseFrame>();
    const electricalEmitter = new Emitter<Scene3DElectricalSnapshot>();
    const sensorDebugEmitter = new Emitter<PhysicsSensorDebugSnapshot>();
    const diagnosticEmitter = new Emitter<RuntimeDiagnostic>();
    const faultEmitter = new Emitter<BackendFault>();
    const eventEmitters = new Map<string, Map<string, Emitter<ModelEvent<Value>>>>();

    let sessionStopped = false;
    let currentState: BackendRunState | undefined;
    let latestPose: PhysicsWorldPoseFrame | undefined;

    activeFaultSink = (fault) => {
      if (!sessionStopped) faultEmitter.fire(fault);
    };

    const stateUnsub = simProxy.onDidStateChange((nextState) => {
      currentState = nextState;
      stateEmitter.fire(nextState);
    });
    const poseUnsub = simProxy.onDidPoseFrame((frame) => {
      latestPose = frame;
      poseEmitter.fire(frame);
    });
    const electricalUnsub = simProxy.onDidElectricalSnapshot((snap) =>
      electricalEmitter.fire(snap),
    );
    const sensorDebugUnsub = simProxy.onDidSensorDebugSnapshot((snap) =>
      sensorDebugEmitter.fire(snap),
    );
    const diagnosticUnsub = simProxy.onDidDiagnostic((diag) => diagnosticEmitter.fire(diag));
    const faultUnsub = simProxy.onDidFault((fault) => faultEmitter.fire(fault));
    const modelUnsub = simProxy.onDidModelEvent((entry) => {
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

    const hostCapabilities = {
      ...(options.resolveResource === undefined ? {} : { resolveResource: true }),
      ...(options.readDisk === undefined ? {} : { readDisk: true }),
      ...(options.writeDisk === undefined ? {} : { writeDisk: true }),
      ...(options.programs?.projects === undefined ? {} : { resolveProgram: true }),
      ...(options.network === undefined ? {} : { network: true }),
    };

    let debugCleanup: (() => void) | undefined;

    const cleanupLocal = () => {
      activeFaultSink = undefined;
      debugCleanup?.();
      debugCleanup = undefined;
      stateUnsub();
      poseUnsub();
      electricalUnsub();
      sensorDebugUnsub();
      diagnosticUnsub();
      faultUnsub();
      modelUnsub();
      hostReg.dispose();
      netReg?.dispose();
      for (const inst of eventEmitters.values()) {
        for (const emitter of inst.values()) emitter.dispose();
      }
      eventEmitters.clear();
      stateEmitter.dispose();
      poseEmitter.dispose();
      electricalEmitter.dispose();
      sensorDebugEmitter.dispose();
      diagnosticEmitter.dispose();
      faultEmitter.dispose();
    };

    try {
      const groundRaster =
        options.groundRaster === undefined
          ? undefined
          : {
              width: options.groundRaster.width,
              height: options.groundRaster.height,
              format: options.groundRaster.format,
              data: Uint8Array.from(options.groundRaster.data),
            };

      const started = await simProxy.start({
        scene: {
          kind: 'scene3d',
          document: options.document,
          placements: [...options.placements.values()],
          ...(groundRaster === undefined ? {} : { groundRaster }),
        },
        ...(options.simulationSeed === undefined ? {} : { simulationSeed: options.simulationSeed }),
        ...(options.timeScale === undefined ? {} : { timeScale: options.timeScale }),
        ...(options.maxVirtualTimePs === undefined
          ? {}
          : { maxVirtualTimePs: options.maxVirtualTimePs }),
        ...(options.references === undefined ? {} : { references: options.references }),
        ...(serializedBinaryOverrides.length === 0
          ? {}
          : { binaryOverrides: serializedBinaryOverrides }),
        ...(options.telemetry === undefined ? {} : { telemetry: options.telemetry }),
        ...(Object.keys(hostCapabilities).length === 0 ? {} : { host: hostCapabilities }),
        ...(options.engineOptions === undefined ? {} : { engineOptions: options.engineOptions }),
      });

      currentState = started.state;
      if (started.initialSnapshot.pose !== undefined) {
        latestPose = started.initialSnapshot.pose;
      }

      const models = new Map<string, RuntimeModelClient>();
      for (const descriptor of started.models) {
        const methods: Record<string, (params: Value) => Promise<Value>> = {};
        for (const name of descriptor.methods) {
          methods[name] = (params) => simProxy.callModelMethod(descriptor.instanceId, name, params);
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
      if (capabilities.debug || started.debugTargets !== undefined) {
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
              (code.startsWith('debug/') ||
                code.startsWith('runtime/') ||
                code.startsWith('model/'))
            ) {
              return new FusedRuntimeError(code, cause.message, instanceId);
            }
            return cause;
          }
          return new Error(String(cause));
        };

        const invokeDebug = async <T>(instanceId: string, call: () => Promise<T>): Promise<T> => {
          if (sessionStopped || connDisposed) {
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
          getTargets: () => (sessionStopped || connDisposed ? [] : cachedTargets),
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

      const stopSession = async () => {
        if (sessionStopped) return;
        sessionStopped = true;
        if (activeStop === stopSession) {
          activeStop = undefined;
        }
        try {
          if (!connDisposed) {
            await simProxy.stop();
          }
        } finally {
          cleanupLocal();
        }
      };
      activeStop = stopSession;

      const resolvedState = () => currentState ?? started.state;

      return {
        capabilities,
        get state() {
          return resolvedState();
        },
        ...(debugService === undefined ? {} : { debug: debugService }),
        ...(started.physics === undefined ? {} : { physics: started.physics }),
        initialSnapshot: started.initialSnapshot,
        initialDiagnostics: started.initialDiagnostics ?? [],
        onDidStateChange(listener, thisArgs, disposables) {
          const sub = stateEmitter.event(listener, thisArgs, disposables);
          const cur = resolvedState();
          if (!sessionStopped && cur.timeLimitReached) {
            listener.call(thisArgs, cur);
          }
          return sub;
        },
        onDidPoseFrame(listener, thisArgs, disposables) {
          const sub = poseEmitter.event(listener, thisArgs, disposables);
          if (!sessionStopped && resolvedState().timeLimitReached && latestPose !== undefined) {
            listener.call(thisArgs, latestPose);
          }
          return sub;
        },
        onDidElectricalSnapshot: electricalEmitter.event,
        onDidSensorDebugSnapshot: sensorDebugEmitter.event,
        onDidDiagnostic: diagnosticEmitter.event,
        onDidFault: faultEmitter.event,
        getModel: (instanceId) => models.get(instanceId),
        applyExternalWrench: (wrench) => simProxy.applyExternalWrench(wrench),
        setTelemetry: (config) => simProxy.setTelemetry(config),
        advance: async (steps, advOptions) => {
          const res = await simProxy.advance(steps, advOptions);
          if (currentState !== undefined) {
            currentState = {
              ...currentState,
              simTimePs: res.simTimePs,
              stepCount: res.stepCount,
              timeLimitReached: res.timeLimitReached,
              status: res.stopReason === 'faulted' ? 'faulted' : 'paused',
            };
          }
          if (res.snapshot?.pose !== undefined) {
            latestPose = res.snapshot.pose;
          }
          return res;
        },
        getState: async () => {
          const next = await simProxy.getState();
          currentState = next;
          return next;
        },
        readSnapshot: (query) => simProxy.readSnapshot(query),
        resume: () => simProxy.resume(),
        pause: () => simProxy.pause(),
        setTimeScale: (scale) => simProxy.setTimeScale(scale),
        reset: async () => {
          const snap = await simProxy.reset();
          if (snap.pose !== undefined) {
            latestPose = snap.pose;
          }
          if (currentState !== undefined) {
            currentState = {
              ...currentState,
              status: 'paused',
              simTimePs: snap.simTimePs,
              stepCount: snap.stepCount,
              timeLimitReached: false,
            };
          }
          return snap;
        },
        stop: stopSession,
        dispose: stopSession,
      };
    } catch (cause) {
      cleanupLocal();
      throw cause;
    }
  };

  return {
    capabilities,
    onDidFault: connFaultEmitter.event,
    startSession,
    async dispose() {
      if (connDisposed) return;
      connDisposed = true;
      try {
        await simProxy.stop().catch(() => undefined);
      } catch {
        /* Best-effort remote teardown before closing the RPC port. */
      } finally {
        await activeStop?.().catch(() => undefined);
        activeStop = undefined;
        rpcErrorSub.dispose();
        rpcCloseSub.dispose();
        connFaultEmitter.dispose();
        rpc.dispose();
      }
    },
  };
}

/**
 * Connects the unified Scene3D workbench to a single simulation session over an abstract
 * `RpcPort`, tearing down both the session and connection on `dispose()`.
 */
export async function createBackendClient(
  port: RpcPort,
  options: BackendClientOptions,
): Promise<BackendClient> {
  validateScene3DTimeLimit(options.maxVirtualTimePs);
  const conn = await createBackendConnection(port);
  try {
    const session = await conn.startSession(options);
    return {
      ...session,
      get state() {
        return session.state;
      },
      async dispose() {
        try {
          await session.stop();
        } finally {
          await conn.dispose();
        }
      },
    };
  } catch (cause) {
    await conn.dispose();
    throw cause;
  }
}
