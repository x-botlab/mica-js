import type { TimePs } from '@mica-js/core';
import { Emitter, type Event } from '@mica-js/core/lifecycle';
import { createRpc, type RpcPort, type RpcProxy } from '@mica-js/core/rpc';
import type { DeviceLock, DeviceRegistry, PackageFile, Value } from '@mica-js/document/fused';
import {
  DEFAULT_SCENE_3D_PHYSICS_ACCURACY,
  type Scene3DDocument,
} from '@mica-js/document/scene-3d';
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
  type RuntimeModelEvent,
} from '@mica-js/sdk/fused';
import type {
  PhysicsExternalWrench,
  PhysicsSensorDebugRequest,
  PhysicsSensorDebugSnapshot,
  PhysicsWorldPoseFrame,
  View3DPlacement,
} from '@mica-js/sdk/view3d';
import {
  createScene3DCoSimulation,
  validateTimeLimit,
  type Scene3DBodyRef,
  type Scene3DElectricalSnapshot,
  type Scene3DTimeLimitEvent,
} from './cosim.js';
import { transferDebugResult, unwrapDebugRpcCall, wrapDebugRpcCall } from './debug-wire.js';
import type { Scene3DElectricalWorkerConnection } from './electrical-coordinator.js';
import { connectElectricalWorker } from './electrical-worker.js';
import { createMujocoPhysicsEngine } from './engine.js';
import {
  scene3dCosimService,
  scene3dDebugService,
  scene3dPackageHostService,
  type IScene3DCosimService,
  type IScene3DPackageHostService,
  type Scene3DCosimWorkerFault,
  type Scene3DCosimWorkerStartRequest,
  type Scene3DCosimWorkerStartResult,
  type Scene3DWorkerBinaryOverride,
} from './worker-protocol.js';

export interface Scene3DCosimWorkerAttachOptions {
  readonly loadModule?: (source: Uint8Array) => Promise<unknown>;
  readonly spawnElectricalWorker?: () => Scene3DElectricalWorkerConnection;
}

export function attachScene3DElectricalWorker(
  port: RpcPort,
  options: Pick<Scene3DCosimWorkerAttachOptions, 'loadModule'> = {},
): () => void {
  return connectElectricalWorker(port, (host, request) => ({
    registry: createRpcRegistry(host),
    loadModule: async (files, path) =>
      (options.loadModule ?? defaultLoadModule)(await files.read(path)),
    ...(request.hasResolveResource ? { resolveResource: (req) => host.resolveResource(req) } : {}),
    ...(request.hasReadDisk ? { readDisk: (path) => host.readDisk(path) } : {}),
    ...(request.hasWriteDisk
      ? { writeDisk: (path, bytes) => host.writeDisk(path, Uint8Array.from(bytes)) }
      : {}),
    ...(request.hasProgramProjects
      ? {
          programs: {
            projects: { resolve: (projectId, target) => host.resolveProgram(projectId, target) },
          },
        }
      : {}),
  }));
}

export interface Scene3DCosimWorkerClientOptions {
  readonly document: Scene3DDocument;
  readonly placements?: ReadonlyMap<string, View3DPlacement>;
  readonly registry: DeviceRegistry;
  readonly wasmUrl?: string;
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
}

export interface Scene3DCosimWorkerClient {
  readonly bodyOrder: readonly Scene3DBodyRef[];
  readonly initialFrame: PhysicsWorldPoseFrame;
  readonly debug: IWorkbenchDebugService;
  readonly onDidPoseFrame: Event<PhysicsWorldPoseFrame>;
  readonly onDidElectricalSnapshot: Event<Scene3DElectricalSnapshot>;
  readonly onDidSensorDebugSnapshot: Event<PhysicsSensorDebugSnapshot>;
  readonly onDidFault: Event<Scene3DCosimWorkerFault>;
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

const MIN_TIME_SCALE = 0.05;
const MAX_TIME_SCALE = 4;

function clampTimeScale(scale: number): number {
  if (!Number.isFinite(scale) || scale <= 0) return 1;
  return Math.max(MIN_TIME_SCALE, Math.min(MAX_TIME_SCALE, scale));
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

function collectTransferableBuffer(view: ArrayBufferView | undefined, out: Transferable[]): void {
  if (view === undefined) return;
  const buf = view.buffer;
  if (view.byteOffset !== 0 || view.byteLength !== buf.byteLength) return;
  if (!out.includes(buf)) out.push(buf);
}

function collectPoseFrameTransfers(frame: PhysicsWorldPoseFrame | undefined): Transferable[] {
  if (frame === undefined) return [];
  const transfers: Transferable[] = [];
  collectTransferableBuffer(frame.bodyPoses, transfers);
  collectTransferableBuffer(frame.bodyComs, transfers);
  collectTransferableBuffer(frame.contactForces, transfers);
  return transfers;
}

function collectSensorDebugTransfers(
  snapshot: PhysicsSensorDebugSnapshot | undefined,
): Transferable[] {
  if (snapshot === undefined) return [];
  const transfers: Transferable[] = [];
  if (snapshot.rayArrays !== undefined) {
    for (const arr of snapshot.rayArrays) {
      collectTransferableBuffer(arr.endpointsMm, transfers);
      collectTransferableBuffer(arr.hits, transfers);
    }
  }
  if (snapshot.cameras !== undefined) {
    for (const cam of snapshot.cameras) {
      collectTransferableBuffer(cam.data, transfers);
    }
  }
  return transfers;
}

async function defaultLoadModule(source: Uint8Array): Promise<unknown> {
  const nodeGlobal = globalThis as {
    readonly process?: unknown;
    readonly Buffer?: {
      from(input: Uint8Array): { toString(encoding: 'base64'): string };
    };
  };
  if (
    typeof globalThis.Blob === 'function' &&
    typeof globalThis.URL?.createObjectURL === 'function' &&
    nodeGlobal.process === undefined
  ) {
    const url = URL.createObjectURL(
      new Blob([Uint8Array.from(source)], { type: 'text/javascript' }),
    );
    try {
      return await import(/* @vite-ignore */ url);
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  const encoded = nodeGlobal.Buffer?.from(source).toString('base64');
  if (encoded === undefined) {
    throw new Error('Cannot dynamically load device module in this runtime.');
  }
  return import(/* @vite-ignore */ `data:text/javascript;base64,${encoded}`);
}

function createRpcRegistry(host: RpcProxy<IScene3DPackageHostService>): DeviceRegistry {
  const manifestCache = new Map<string, Promise<Readonly<Record<string, PackageFile>>>>();
  const byteCache = new Map<string, Promise<Uint8Array>>();

  const lockKey = (lock: DeviceLock) => `${lock.id}@${lock.version}:${lock.integrity}`;

  return {
    async open(lock) {
      const key = lockKey(lock);
      let filesPromise = manifestCache.get(key);
      if (filesPromise === undefined) {
        filesPromise = host.open(lock);
        manifestCache.set(key, filesPromise);
      }
      const files = await filesPromise;
      return {
        lock,
        files,
        read(path) {
          const cacheKey = `${key}\u0000${path}`;
          let bytesPromise = byteCache.get(cacheKey);
          if (bytesPromise === undefined) {
            bytesPromise = host.read(lock, path);
            byteCache.set(cacheKey, bytesPromise);
          }
          return bytesPromise.then((bytes) => Uint8Array.from(bytes));
        },
      };
    },
  };
}

function asFault(error: unknown): Scene3DCosimWorkerFault {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? { message: error.message, code } : { message: error.message };
  }
  return { message: String(error) };
}

/**
 * Attaches the Scene3D co-simulation RPC service to a worker-side `MessagePort`.
 * All simulation stepping runs in the worker and pose frames transfer zero-copy over `createRpc`.
 */
export function attachScene3DCosimWorker(
  port: RpcPort,
  options: Scene3DCosimWorkerAttachOptions = {},
): () => void {
  const rpc = createRpc(port);
  const hostProxy = rpc.getProxy<IScene3DPackageHostService>(scene3dPackageHostService, {
    transfer: (member, args) => {
      if (member === 'writeDisk' && args[1] instanceof Uint8Array) {
        return [args[1].buffer];
      }
      return [];
    },
  });
  const loadModule = options.loadModule ?? defaultLoadModule;
  const poseEmitter = new Emitter<PhysicsWorldPoseFrame>();
  const electricalEmitter = new Emitter<Scene3DElectricalSnapshot>();
  const sensorDebugEmitter = new Emitter<PhysicsSensorDebugSnapshot>();
  const modelEventEmitter = new Emitter<RuntimeModelEvent>();
  const limitEmitter = new Emitter<Scene3DTimeLimitEvent>();
  const faultEmitter = new Emitter<Scene3DCosimWorkerFault>();
  const debugTargetsEmitter = new Emitter<readonly DebugTargetDescriptor[]>();
  const debugStopEmitter = new Emitter<DebugStopEvent>();
  const debugContinueEmitter = new Emitter<DebugContinueEvent>();

  let cosim: Awaited<ReturnType<typeof createScene3DCoSimulation>> | undefined;
  let poseSub: { dispose(): void } | undefined;
  let electricalSub: { dispose(): void } | undefined;
  let sensorDebugSub: { dispose(): void } | undefined;
  let debugSubs: Array<{ dispose(): void }> = [];
  let stepMs = 1;
  let fast = false;
  let timeScale = 1;
  let running = false;
  let stepping = false;
  let stepPumpCount = 0;
  let stepPumpCancelled = false;
  const stepPumps = new Set<Promise<void>>();
  let pumpPromise: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let accumulatorMs = 0;
  let lastNow = 0;
  let disposed = false;

  const stopLoop = async () => {
    running = false;
    stepPumpCancelled = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (pumpPromise !== undefined) {
      await pumpPromise;
    }
    if (stepPumps.size > 0) {
      await Promise.all([...stepPumps]);
    }
  };

  const pump = async () => {
    if (!running || cosim === undefined || stepping) return;
    stepping = true;
    const work = (async () => {
      try {
        const now = performance.now();
        const elapsed = Math.min(32, Math.max(0, now - lastNow));
        lastNow = now;
        accumulatorMs += elapsed * timeScale;
        const maxSteps = Math.max(1, Math.min(32, Math.ceil(16 * Math.max(1, timeScale))));
        if (fast) accumulatorMs = Math.min(accumulatorMs, maxSteps * stepMs);
        let ran = 0;
        while (running && cosim !== undefined && accumulatorMs >= stepMs && ran < maxSteps) {
          await cosim.step(false);
          accumulatorMs -= stepMs;
          ran += 1;
        }
      } catch (cause) {
        running = false;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        faultEmitter.fire(asFault(cause));
        return;
      } finally {
        stepping = false;
        pumpPromise = undefined;
      }
      if (running && !disposed) {
        timer = setTimeout(() => void pump(), 4);
      }
    })();
    pumpPromise = work;
    await work;
  };

  const teardownCosim = async () => {
    await stopLoop();
    poseSub?.dispose();
    poseSub = undefined;
    electricalSub?.dispose();
    electricalSub = undefined;
    sensorDebugSub?.dispose();
    sensorDebugSub = undefined;
    for (const sub of debugSubs.splice(0)) sub.dispose();
    const current = cosim;
    cosim = undefined;
    await current?.dispose();
  };

  const implementation: IScene3DCosimService = {
    async start(request: Scene3DCosimWorkerStartRequest): Promise<Scene3DCosimWorkerStartResult> {
      await teardownCosim();
      const placements =
        request.placements === undefined
          ? undefined
          : new Map(request.placements.map((item) => [item.instanceId, item]));
      let binaryOverrides: Map<string, Map<string, Uint8Array>> | undefined;
      if (request.binaryOverrides !== undefined && request.binaryOverrides.length > 0) {
        binaryOverrides = new Map();
        for (const entry of request.binaryOverrides) {
          let props = binaryOverrides.get(entry.instanceId);
          if (props === undefined) {
            props = new Map();
            binaryOverrides.set(entry.instanceId, props);
          }
          props.set(entry.property, Uint8Array.from(entry.bytes));
        }
      }
      const next = await createScene3DCoSimulation(
        {
          document: request.document,
          maxVirtualTimePs: request.maxVirtualTimePs,
          registry: createRpcRegistry(hostProxy),
          loadModule,
          ...(placements === undefined ? {} : { placements }),
          engine: createMujocoPhysicsEngine(
            request.wasmUrl === undefined ? undefined : { wasmUrl: request.wasmUrl },
          ),
          ...(request.simulationSeed === undefined
            ? {}
            : { simulationSeed: request.simulationSeed }),
          ...(request.poseThrottleMs === undefined
            ? {}
            : { poseThrottleMs: request.poseThrottleMs }),
          ...(request.debugTelemetry === undefined
            ? {}
            : { debugTelemetry: request.debugTelemetry }),
          ...(request.hasResolveResource
            ? { resolveResource: (req) => hostProxy.resolveResource(req) }
            : {}),
          ...(request.hasReadDisk ? { readDisk: (path) => hostProxy.readDisk(path) } : {}),
          ...(request.hasWriteDisk
            ? { writeDisk: (path, bytes) => hostProxy.writeDisk(path, Uint8Array.from(bytes)) }
            : {}),
          ...(request.hasProgramProjects
            ? {
                programs: {
                  projects: {
                    resolve: (projectId, target) => hostProxy.resolveProgram(projectId, target),
                  },
                },
              }
            : {}),
          ...(binaryOverrides === undefined ? {} : { binaryOverrides }),
          isExternallyRunning: () => running || stepPumpCount > 0,
          onModelEvent: (event) => modelEventEmitter.fire(event),
        },
        options.spawnElectricalWorker === undefined
          ? undefined
          : {
              spawn: options.spawnElectricalWorker,
              host: hostProxy,
            },
      );
      cosim = next;
      stepMs = next.stepMs;
      fast = (request.document.physics?.accuracy ?? DEFAULT_SCENE_3D_PHYSICS_ACCURACY) === 'fast';
      timeScale = clampTimeScale(request.timeScale ?? 1);
      next.onDidReachTimeLimit((event) => {
        running = false;
        limitEmitter.fire(event);
      });
      poseSub = next.onDidPoseFrame((frame) => poseEmitter.fire(frame));
      electricalSub = next.onDidElectricalSnapshot((snap) => electricalEmitter.fire(snap));
      sensorDebugSub = next.onDidSensorDebugSnapshot((snap) => sensorDebugEmitter.fire(snap));
      for (const sub of debugSubs.splice(0)) sub.dispose();
      debugSubs = [
        next.debug.onDidChangeTargets((targets) => debugTargetsEmitter.fire(targets)),
        next.debug.onDidStop((stop) => debugStopEmitter.fire(stop)),
        next.debug.onDidContinue((cont) => debugContinueEmitter.fire(cont)),
      ];

      const models = request.document.instances.map(({ id }) => {
        const client = next.getModel(id);
        return {
          instanceId: id,
          methods: Object.keys(client.methods),
          events: Object.keys(client.events),
        };
      });

      const initialFrame: PhysicsWorldPoseFrame = {
        ...next.world.snapshotPoses(undefined, {
          includeDebug: Boolean(request.debugTelemetry),
        }),
        simTimeMs: 0,
      };
      return {
        bodyOrder: next.bodyOrder,
        models,
        debugTargets: next.debug.getTargets(),
        initialFrame,
      };
    },
    callModelMethod(instanceId, method, params) {
      if (cosim === undefined) throw new Error('Co-simulation has not started.');
      const fn = cosim.getModel(instanceId).methods[method];
      if (fn === undefined) {
        throw new Error(`Unknown method "${method}" on instance "${instanceId}".`);
      }
      return fn(params);
    },
    applyExternalWrench(wrench) {
      cosim?.applyExternalWrench(wrench);
    },
    setDebugTelemetry(enabled) {
      cosim?.setDebugTelemetry(enabled);
    },
    setElectricalProbe(enabled) {
      return cosim?.setElectricalProbe(enabled);
    },
    setSensorDebug(request) {
      cosim?.setSensorDebug(request);
    },
    async step(steps = 1) {
      if (cosim === undefined) throw new Error('Co-simulation has not started.');
      await stopLoop();
      const count = Math.max(1, Math.min(200, Math.round(Number.isFinite(steps) ? steps : 1)));
      for (let i = 0; i < count && !cosim.timeLimitReached; i += 1) {
        await cosim.step();
      }
    },
    async resume() {
      if (cosim === undefined) throw new Error('Co-simulation has not started.');
      if (running || cosim.timeLimitReached) return;
      running = true;
      accumulatorMs = stepMs;
      lastNow = performance.now();
      await pump();
    },
    async pause() {
      await stopLoop();
    },
    setTimeScale(scale) {
      timeScale = clampTimeScale(scale);
      accumulatorMs = Math.min(accumulatorMs, stepMs);
    },
    async reset() {
      if (cosim === undefined) throw new Error('Co-simulation has not started.');
      await stopLoop();
      await cosim.reset();
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      await teardownCosim();
      poseEmitter.dispose();
      electricalEmitter.dispose();
      sensorDebugEmitter.dispose();
      modelEventEmitter.dispose();
      limitEmitter.dispose();
      faultEmitter.dispose();
      debugTargetsEmitter.dispose();
      debugStopEmitter.dispose();
      debugContinueEmitter.dispose();
    },
    onDidReachTimeLimit: (listener) => {
      const sub = limitEmitter.event(listener);
      return () => sub.dispose();
    },
    onDidPoseFrame: (listener) => {
      const sub = poseEmitter.event(listener);
      return () => sub.dispose();
    },
    onDidElectricalSnapshot: (listener) => {
      const sub = electricalEmitter.event(listener);
      return () => sub.dispose();
    },
    onDidSensorDebugSnapshot: (listener) => {
      const sub = sensorDebugEmitter.event(listener);
      return () => sub.dispose();
    },
    onDidModelEvent: (listener) => {
      const sub = modelEventEmitter.event(listener);
      return () => sub.dispose();
    },
    onDidFault: (listener) => {
      const sub = faultEmitter.event(listener);
      return () => sub.dispose();
    },
  };

  let control: Promise<unknown> = Promise.resolve();
  const serialize =
    <Args extends unknown[], Result>(fn: (...args: Args) => Promise<Result>) =>
    (...args: Args) => {
      const next = control.then(() => fn(...args));
      control = next.catch(() => undefined);
      return next;
    };
  const reg = rpc.register(
    scene3dCosimService,
    {
      ...implementation,
      start: serialize(implementation.start),
      step: serialize(implementation.step),
      resume: serialize(implementation.resume),
      pause: serialize(implementation.pause),
      reset: serialize(implementation.reset),
      dispose: serialize(implementation.dispose),
    },
    {
      transfer: (member, value) => {
        if (member === 'start') {
          const result = value as Scene3DCosimWorkerStartResult | undefined;
          return collectPoseFrameTransfers(result?.initialFrame);
        }
        if (member === 'onDidPoseFrame') {
          const args = value as readonly unknown[];
          return collectPoseFrameTransfers(args[0] as PhysicsWorldPoseFrame | undefined);
        }
        if (member === 'onDidSensorDebugSnapshot') {
          const args = value as readonly unknown[];
          return collectSensorDebugTransfers(args[0] as PhysicsSensorDebugSnapshot | undefined);
        }
        return [];
      },
    },
  );

  const requireCosimDebug = (): IWorkbenchDebugService => {
    if (disposed || cosim === undefined) {
      throw new FusedRuntimeError('debug/disconnected', 'Co-simulation is not active.');
    }
    return cosim.debug;
  };
  const debugReg = rpc.register(
    scene3dDebugService,
    {
      getTargets: () => (disposed || cosim === undefined ? [] : cosim.debug.getTargets()),
      setBreakpoints: (instanceId, breakpoints) =>
        wrapDebugRpcCall(() => requireCosimDebug().setBreakpoints(instanceId, breakpoints)),
      setExceptionBreakpoints: (instanceId, filters) =>
        wrapDebugRpcCall(() => requireCosimDebug().setExceptionBreakpoints(instanceId, filters)),
      pause: (instanceId) => wrapDebugRpcCall(() => requireCosimDebug().pause(instanceId)),
      continue: (instanceId) => wrapDebugRpcCall(() => requireCosimDebug().continue(instanceId)),
      stepInstruction: (instanceId, stepOptions) =>
        wrapDebugRpcCall(async () => {
          const current = requireCosimDebug();
          const activeCosim = cosim;
          const driveWhilePaused =
            !running && activeCosim !== undefined && !activeCosim.timeLimitReached;
          if (driveWhilePaused) {
            stepPumpCancelled = false;
          }
          stepPumpCount += 1;
          let settled = false;
          const pending = current.stepInstruction(instanceId, stepOptions).finally(() => {
            settled = true;
            stepPumpCount = Math.max(0, stepPumpCount - 1);
          });
          if (driveWhilePaused) {
            const drive = (async () => {
              await Promise.resolve();
              while (
                !settled &&
                !stepPumpCancelled &&
                !running &&
                !disposed &&
                cosim === activeCosim &&
                !activeCosim.timeLimitReached
              ) {
                await activeCosim.step(false);
                if (
                  !settled &&
                  !stepPumpCancelled &&
                  !running &&
                  !disposed &&
                  cosim === activeCosim &&
                  !activeCosim.timeLimitReached
                ) {
                  await new Promise<void>((resolve) => setTimeout(resolve, 0));
                }
              }
            })();
            const trackedDrive = drive.finally(() => {
              stepPumps.delete(trackedDrive);
            });
            stepPumps.add(trackedDrive);
          }
          return await pending;
        }),
      reset: (instanceId, resetOptions) =>
        wrapDebugRpcCall(() => requireCosimDebug().reset(instanceId, resetOptions)),
      getExecutionState: (instanceId) =>
        wrapDebugRpcCall(() => requireCosimDebug().getExecutionState(instanceId)),
      readRegisters: (instanceId, groupId) =>
        wrapDebugRpcCall(() => requireCosimDebug().readRegisters(instanceId, groupId)),
      readMemory: (instanceId, addressSpace, address, length) =>
        wrapDebugRpcCall(() =>
          requireCosimDebug().readMemory(instanceId, addressSpace, address, length),
        ),
      disassemble: (instanceId, address, count) =>
        wrapDebugRpcCall(() => requireCosimDebug().disassemble(instanceId, address, count)),
      onDidChangeTargets: (listener) => {
        const sub = debugTargetsEmitter.event(listener);
        return () => sub.dispose();
      },
      onDidStop: (listener) => {
        const sub = debugStopEmitter.event(listener);
        return () => sub.dispose();
      },
      onDidContinue: (listener) => {
        const sub = debugContinueEmitter.event(listener);
        return () => sub.dispose();
      },
    },
    { transfer: transferDebugResult },
  );

  return () => {
    disposed = true;
    void serialize(teardownCosim)().catch((cause) =>
      console.error('Scene3D teardown failed', cause),
    );
    reg.dispose();
    debugReg.dispose();
    poseEmitter.dispose();
    electricalEmitter.dispose();
    sensorDebugEmitter.dispose();
    modelEventEmitter.dispose();
    limitEmitter.dispose();
    faultEmitter.dispose();
    debugTargetsEmitter.dispose();
    debugStopEmitter.dispose();
    debugContinueEmitter.dispose();
    rpc.dispose();
  };
}

/**
 * Connects to a worker-side Scene3D co-simulation over a `MessagePort` using typed RPC.
 */
export async function createScene3DCosimWorkerClient(
  port: RpcPort,
  options: Scene3DCosimWorkerClientOptions,
): Promise<Scene3DCosimWorkerClient> {
  validateTimeLimit(options.maxVirtualTimePs);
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
    scene3dPackageHostService,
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

  const proxy = rpc.getProxy(scene3dCosimService, {
    transfer: (member, args) => {
      if (member !== 'start') return [];
      const req = args[0] as Scene3DCosimWorkerStartRequest | undefined;
      if (req?.binaryOverrides === undefined) return [];
      const transfers: Transferable[] = [];
      for (const entry of req.binaryOverrides) {
        const buf = entry.bytes.buffer;
        if (!transfers.includes(buf)) transfers.push(buf);
      }
      return transfers;
    },
  });
  const debugProxy = rpc.getProxy(scene3dDebugService);
  const poseEmitter = new Emitter<PhysicsWorldPoseFrame>();
  const electricalEmitter = new Emitter<Scene3DElectricalSnapshot>();
  const sensorDebugEmitter = new Emitter<PhysicsSensorDebugSnapshot>();
  const faultEmitter = new Emitter<Scene3DCosimWorkerFault>();
  const debugTargetsEmitter = new Emitter<readonly DebugTargetDescriptor[]>();
  const debugStopEmitter = new Emitter<DebugStopEvent>();
  const debugContinueEmitter = new Emitter<DebugContinueEvent>();
  let currentDebugTargets: readonly DebugTargetDescriptor[] = Object.freeze([]);
  const eventEmitters = new Map<string, Map<string, Emitter<ModelEvent<Value>>>>();
  const limitEmitter = new Emitter<Scene3DTimeLimitEvent>();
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
  const debugTargetsUnsub = debugProxy.onDidChangeTargets((targets) => {
    currentDebugTargets = targets;
    debugTargetsEmitter.fire(targets);
  });
  const debugStopUnsub = debugProxy.onDidStop((stop) => debugStopEmitter.fire(stop));
  const debugContinueUnsub = debugProxy.onDidContinue((cont) => debugContinueEmitter.fire(cont));

  const serializedBinaryOverrides: Scene3DWorkerBinaryOverride[] = [];
  if (options.binaryOverrides !== undefined) {
    for (const [instanceId, propMap] of options.binaryOverrides) {
      for (const [property, bytes] of propMap) {
        serializedBinaryOverrides.push({ instanceId, property, bytes: Uint8Array.from(bytes) });
      }
    }
  }

  try {
    const started = await proxy.start({
      document: options.document,
      maxVirtualTimePs: options.maxVirtualTimePs,
      ...(options.placements === undefined ? {} : { placements: [...options.placements.values()] }),
      ...(options.wasmUrl === undefined ? {} : { wasmUrl: options.wasmUrl }),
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

    currentDebugTargets = started.debugTargets;
    let disposed = false;

    const callDebug = <T>(instanceId: string | undefined, fn: () => Promise<T>): Promise<T> => {
      if (disposed) {
        return Promise.reject(
          new FusedRuntimeError('debug/disconnected', 'The runtime is disposed.', instanceId),
        );
      }
      return unwrapDebugRpcCall(fn);
    };

    const debugService: IWorkbenchDebugService = Object.freeze<IWorkbenchDebugService>({
      getTargets: () => (disposed ? [] : currentDebugTargets),
      onDidChangeTargets: debugTargetsEmitter.event,
      onDidStop: debugStopEmitter.event,
      onDidContinue: debugContinueEmitter.event,
      setBreakpoints: (instanceId, breakpoints) =>
        callDebug(instanceId, () => debugProxy.setBreakpoints(instanceId, breakpoints)),
      setExceptionBreakpoints: (instanceId, filters) =>
        callDebug(instanceId, () => debugProxy.setExceptionBreakpoints(instanceId, filters)),
      pause: (instanceId) => callDebug(instanceId, () => debugProxy.pause(instanceId)),
      continue: (instanceId) => callDebug(instanceId, () => debugProxy.continue(instanceId)),
      stepInstruction: (instanceId, stepOptions) =>
        callDebug(instanceId, () => debugProxy.stepInstruction(instanceId, stepOptions)),
      reset: (instanceId, resetOptions) =>
        callDebug(instanceId, () => debugProxy.reset(instanceId, resetOptions)),
      getExecutionState: (instanceId) =>
        callDebug(instanceId, () => debugProxy.getExecutionState(instanceId)),
      readRegisters: (instanceId, groupId) =>
        callDebug(instanceId, () => debugProxy.readRegisters(instanceId, groupId)),
      readMemory: (instanceId, addressSpace, address, length) =>
        callDebug(instanceId, () =>
          debugProxy.readMemory(instanceId, addressSpace, address, length),
        ),
      disassemble: (instanceId, address, count) =>
        callDebug(instanceId, () => debugProxy.disassemble(instanceId, address, count)),
    });

    return {
      bodyOrder: started.bodyOrder,
      initialFrame: started.initialFrame,
      debug: debugService,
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
        const hadTargets = currentDebugTargets.length > 0;
        disposed = true;
        currentDebugTargets = Object.freeze([]);
        try {
          await proxy.dispose();
        } catch {
          /* Best-effort remote teardown before closing MessagePort. */
        } finally {
          poseUnsub();
          electricalUnsub();
          sensorDebugUnsub();
          faultUnsub();
          limitUnsub();
          debugTargetsUnsub();
          debugStopUnsub();
          debugContinueUnsub();
          if (hadTargets) debugTargetsEmitter.fire(currentDebugTargets);
          debugTargetsEmitter.dispose();
          debugStopEmitter.dispose();
          debugContinueEmitter.dispose();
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
    poseUnsub();
    electricalUnsub();
    sensorDebugUnsub();
    faultUnsub();
    limitUnsub();
    debugTargetsUnsub();
    debugStopUnsub();
    debugContinueUnsub();
    debugTargetsEmitter.dispose();
    debugStopEmitter.dispose();
    debugContinueEmitter.dispose();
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

export interface Scene3DCosimWorkerConnection {
  readonly port: MessagePort;
  onError?(listener: (error: { readonly message?: string }) => void): () => void;
  dispose(): void | Promise<void>;
}

export function createDefaultScene3DCosimWorker(): Scene3DCosimWorkerConnection {
  if (typeof Worker !== 'function') {
    throw new Error(
      '当前运行环境不支持 Web Worker，请通过 physics.createWorker 或 startRun 提供物理联仿运行器',
    );
  }
  const worker = new Worker(new URL('./cosim-worker-entry.js', import.meta.url), {
    type: 'module',
  });
  const channel = new MessageChannel();
  worker.postMessage({ port: channel.port2 }, [channel.port2]);
  return {
    port: channel.port1,
    onError(listener) {
      const handler = (event: ErrorEvent) => listener({ message: event.message });
      worker.addEventListener('error', handler);
      return () => worker.removeEventListener('error', handler);
    },
    dispose() {
      channel.port1.close();
      worker.terminate();
    },
  };
}
