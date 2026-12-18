import {
  BACKEND_ERROR_CODES,
  BACKEND_PROTOCOL_VERSION,
  buildBackendClientOptions,
  createBackendClient,
  createBackendRunFromClient,
  type BackendAdvanceOptions,
  type BackendAdvanceResult,
  type BackendAdvanceStopReason,
  type BackendCapabilities,
  type BackendNetFrame,
  type BackendNetLinkEvent,
  type BackendRunState,
  type BackendRunStatus,
  type BackendSensorKind,
  type BackendSensorReadRequest,
  type BackendSensorSample,
  type BackendSnapshot,
  type BackendSnapshotQuery,
  type BackendTelemetryConfig,
  type Scene3DBackend,
  type Scene3DBackendRun,
  type Scene3DBackendRunInput,
} from '@mica-js/backend';
import { timePs, type TimePs } from '@mica-js/core';
import { Emitter } from '@mica-js/core/lifecycle';
import { createRpc, type RpcPort, type RpcProxy } from '@mica-js/core/rpc';
import type { DeviceLock, DeviceRegistry, PackageFile } from '@mica-js/document/fused';
import { DEFAULT_SCENE_3D_PHYSICS_ACCURACY } from '@mica-js/document/scene-3d';
import {
  FusedRuntimeError,
  type DebugContinueEvent,
  type DebugStopEvent,
  type DebugTargetDescriptor,
  type HeadlessRuntimeNetworkHooks,
  type ModelNetworkBridge,
  type ModelNetworkLinkEvent,
  type ModelNetworkLinkPatch,
  type ModelNetworkPort,
  type ModelNetworkPortSpec,
  type RuntimeDiagnostic,
  type RuntimeModelEvent,
} from '@mica-js/sdk/fused';
import {
  createHeadlessView3DRenderScene,
  createView3DSession,
  validateScene3DTimeLimit,
  type PhysicsSensorDebugRequest,
  type PhysicsSensorDebugSnapshot,
  type PhysicsWorld,
  type PhysicsWorldPoseFrame,
  type Scene3DElectricalSnapshot,
  type View3DPlacement,
} from '@mica-js/sdk/view3d';
import { createScene3DCoSimulation } from './cosim.js';
import { transferDebugResult, wrapDebugRpcCall } from './debug-wire.js';
import type { Scene3DElectricalWorkerConnection } from './electrical-coordinator.js';
import { connectElectricalWorker } from './electrical-worker.js';
import { createMujocoPhysicsEngine } from './engine.js';
import {
  scene3dCosimService,
  scene3dDebugService,
  scene3dNetworkHostService,
  scene3dPackageHostService,
  type IScene3DCosimService,
  type IScene3DNetworkHostService,
  type IScene3DPackageHostService,
  type Scene3DCosimWorkerFault,
  type Scene3DCosimWorkerStartRequest,
  type Scene3DCosimWorkerStartResult,
} from './worker-protocol.js';

export interface Scene3DCosimWorkerAttachOptions {
  readonly loadModule?: (source: Uint8Array) => Promise<unknown>;
  readonly spawnElectricalWorker?: () => Scene3DElectricalWorkerConnection;
}

export type Scene3DCosimWorkerClientOptions = Omit<
  import('@mica-js/backend').BackendClientOptions,
  'placements'
> & {
  readonly placements?: ReadonlyMap<string, View3DPlacement>;
  readonly wasmUrl?: string;
};

export type Scene3DCosimWorkerClient = import('@mica-js/backend').BackendClient;

const MIN_TIME_SCALE = 0.05;
const MAX_TIME_SCALE = 4;
const MAX_NET_QUEUE_LEN = 256;

function clampTimeScale(scale: number): number {
  if (!Number.isFinite(scale) || scale <= 0) return 1;
  return Math.max(MIN_TIME_SCALE, Math.min(MAX_TIME_SCALE, scale));
}

function makeCodedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function collectTransferableBuffer(view: ArrayBufferView | undefined, out: Transferable[]): void {
  if (view === undefined) return;
  const buf = view.buffer;
  if (view.byteOffset !== 0 || view.byteLength !== buf.byteLength) return;
  if (!out.includes(buf)) out.push(buf);
}

function collectPoseFrameTransfers(
  frame: PhysicsWorldPoseFrame | undefined,
  transfers: Transferable[],
): void {
  if (frame === undefined) return;
  collectTransferableBuffer(frame.bodyPoses, transfers);
  collectTransferableBuffer(frame.bodyFlags, transfers);
  collectTransferableBuffer(frame.bodyComs, transfers);
  collectTransferableBuffer(frame.contactForces, transfers);
}

function collectSensorDebugTransfers(
  snapshot: PhysicsSensorDebugSnapshot | undefined,
  transfers: Transferable[],
): void {
  if (snapshot === undefined) return;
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
}

function collectSensorSampleTransfers(
  sample: BackendSensorSample | undefined,
  transfers: Transferable[],
): void {
  if (sample === undefined || typeof sample !== 'object' || sample === null) return;
  if ('data' in sample) {
    collectTransferableBuffer(sample.data, transfers);
  }
  if ('distancesMm' in sample) {
    collectTransferableBuffer(sample.distancesMm, transfers);
    collectTransferableBuffer(sample.hits, transfers);
  }
}

function collectSnapshotTransfers(
  snapshot: BackendSnapshot | undefined,
  transfers: Transferable[],
): void {
  if (snapshot === undefined) return;
  collectPoseFrameTransfers(snapshot.pose, transfers);
  collectSensorDebugTransfers(snapshot.sensorDebug, transfers);
  for (const sample of snapshot.sensors ?? []) {
    collectSensorSampleTransfers(sample, transfers);
  }
}

const SENSOR_READERS: Record<
  BackendSensorKind,
  (world: PhysicsWorld, req: BackendSensorReadRequest) => BackendSensorSample
> = {
  imu: (world, req) =>
    world.readImu(
      req.instanceId,
      req.sensorId,
      req.raw === undefined ? undefined : { raw: req.raw },
    ),
  encoder: (world, req) => world.readEncoder(req.instanceId, req.sensorId),
  sampleRay: (world, req) => world.readSampleRay(req.instanceId, req.sensorId),
  contact: (world, req) => world.readContact(req.instanceId, req.sensorId),
  magneticField: (world, req) => {
    if (world.readMagneticField === undefined) {
      throw makeCodedError(BACKEND_ERROR_CODES.unsupportedSensor, 'Unsupported magneticField');
    }
    return world.readMagneticField(req.instanceId, req.sensorId);
  },
  gnss: (world, req) => {
    if (world.readGnss === undefined) {
      throw makeCodedError(BACKEND_ERROR_CODES.unsupportedSensor, 'Unsupported gnss');
    }
    return world.readGnss(req.instanceId, req.sensorId);
  },
  camera: (world, req) => {
    if (world.readCamera === undefined) {
      throw makeCodedError(BACKEND_ERROR_CODES.unsupportedSensor, 'Unsupported camera');
    }
    return world.readCamera(req.instanceId, req.sensorId);
  },
  rayArray: (world, req) => {
    if (world.readRayArray === undefined) {
      throw makeCodedError(BACKEND_ERROR_CODES.unsupportedSensor, 'Unsupported rayArray');
    }
    return world.readRayArray(req.instanceId, req.sensorId);
  },
  forceTorque: (world, req) => {
    if (world.readForceTorque === undefined) {
      throw makeCodedError(BACKEND_ERROR_CODES.unsupportedSensor, 'Unsupported forceTorque');
    }
    return world.readForceTorque(req.instanceId, req.sensorId);
  },
  weld: (world, req) => {
    if (world.readWeld === undefined) {
      throw makeCodedError(BACKEND_ERROR_CODES.unsupportedSensor, 'Unsupported weld');
    }
    return world.readWeld(req.instanceId, req.sensorId);
  },
  scalarField: (world, req) => {
    if (world.readScalarField === undefined) {
      throw makeCodedError(BACKEND_ERROR_CODES.unsupportedSensor, 'Unsupported scalarField');
    }
    return world.readScalarField(req.instanceId, req.sensorId);
  },
  beacon: (world, req) => {
    if (world.readBeacon === undefined) {
      throw makeCodedError(BACKEND_ERROR_CODES.unsupportedSensor, 'Unsupported beacon');
    }
    return world.readBeacon(req.instanceId, req.sensorId);
  },
};

function readWorldSensor(
  world: PhysicsWorld,
  request: BackendSensorReadRequest,
): BackendSensorSample {
  const reader = SENSOR_READERS[request.kind];
  if (reader === undefined) {
    throw makeCodedError(
      BACKEND_ERROR_CODES.unsupportedSensor,
      `Unknown sensor kind "${String(request.kind)}".`,
    );
  }
  return reader(world, request);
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

interface PackageRegistryCache {
  readonly manifests: Map<string, Promise<Readonly<Record<string, PackageFile>>>>;
  readonly files: Map<string, Promise<Uint8Array>>;
}

function createRpcRegistry(
  host: RpcProxy<IScene3DPackageHostService>,
  cache: PackageRegistryCache = { manifests: new Map(), files: new Map() },
): DeviceRegistry {
  const keyOf = (lock: DeviceLock) => `${lock.id}@${lock.version}:${lock.integrity}`;
  const pendingBatches = new Map<
    string,
    {
      readonly lock: DeviceLock;
      readonly paths: Set<string>;
      promise: Promise<Readonly<Record<string, Uint8Array>>>;
    }
  >();

  const readBatch = (lock: DeviceLock, path: string): Promise<Uint8Array> => {
    const pkgKey = keyOf(lock);
    const cacheKey = `${pkgKey}\u0000${path}`;
    let filePromise = cache.files.get(cacheKey);
    if (filePromise !== undefined) {
      return filePromise.then((bytes) => Uint8Array.from(bytes));
    }

    let batch = pendingBatches.get(pkgKey);
    if (batch === undefined) {
      const paths = new Set<string>([path]);
      let resolveBatch!: (map: Readonly<Record<string, Uint8Array>>) => void;
      let rejectBatch!: (reason: unknown) => void;
      const promise = new Promise<Readonly<Record<string, Uint8Array>>>((resolve, reject) => {
        resolveBatch = resolve;
        rejectBatch = reject;
      });
      batch = { lock, paths, promise };
      pendingBatches.set(pkgKey, batch);
      queueMicrotask(() => {
        const current = pendingBatches.get(pkgKey);
        if (current === batch) pendingBatches.delete(pkgKey);
        host.read(lock, [...paths]).then(resolveBatch, rejectBatch);
      });
    } else {
      batch.paths.add(path);
    }

    filePromise = batch.promise.then((map) => {
      const bytes = map[path];
      if (bytes === undefined) {
        throw new Error(`Missing package file "${path}" in "${lock.id}".`);
      }
      return bytes;
    });
    cache.files.set(cacheKey, filePromise);
    return filePromise.then((bytes) => Uint8Array.from(bytes));
  };

  return {
    async open(lock) {
      const key = keyOf(lock);
      let filesPromise = cache.manifests.get(key);
      if (filesPromise === undefined) {
        filesPromise = host.open(lock);
        cache.manifests.set(key, filesPromise);
      }
      const files = await filesPromise;
      return {
        lock,
        files,
        read: (path) => readBatch(lock, path),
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

function deterministicMac(seed: string): Uint8Array {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < seed.length; i += 1) {
    const c = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x85ebca6b);
  }
  return new Uint8Array([
    0x02,
    (h1 >>> 24) & 0xff,
    (h1 >>> 16) & 0xff,
    (h1 >>> 8) & 0xff,
    (h2 >>> 16) & 0xff,
    (h2 >>> 8) & 0xff,
  ]);
}

interface WorkerNetController {
  readonly hooks: HeadlessRuntimeNetworkHooks;
  attachPendingPorts(): Promise<void>;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}

function createWorkerNetController(
  netProxy: RpcProxy<IScene3DNetworkHostService>,
): WorkerNetController {
  interface PortRecord {
    readonly spec: ModelNetworkPortSpec & { readonly portId: string; readonly instanceId: string };
    mac: Uint8Array;
    mtu: number;
    linkUp: boolean;
    attached: boolean;
    closed: boolean;
    readonly txQueue: BackendNetFrame[];
    readonly rxQueue: BackendNetFrame[];
    readonly linkEvents: BackendNetLinkEvent[];
    readonly frameEmitter: Emitter<Uint8Array>;
    readonly linkEmitter: Emitter<ModelNetworkLinkEvent>;
  }

  const ports = new Map<string, PortRecord>();
  const pendingAttach: PortRecord[] = [];
  const pendingOps = new Set<Promise<unknown>>();
  let active = true;

  const track = <T>(p: Promise<T>): Promise<T> => {
    const settled = p.finally(() => {
      pendingOps.delete(settled);
    });
    pendingOps.add(settled);
    return settled;
  };

  const rxUnsub = netProxy.onDidReceiveFrames((frames) => {
    if (!active) return;
    for (const entry of frames) {
      const port = ports.get(entry.portId);
      if (port === undefined || port.closed || !port.linkUp) continue;
      if (port.rxQueue.length >= MAX_NET_QUEUE_LEN) {
        port.rxQueue.shift();
      }
      port.rxQueue.push({ portId: entry.portId, frame: Uint8Array.from(entry.frame) });
    }
  });

  const linkUnsub = netProxy.onDidLinkChange((event) => {
    if (!active) return;
    const port = ports.get(event.portId);
    if (port === undefined || port.closed) return;
    port.linkEvents.push(event);
  });

  const attachPortRecord = async (record: PortRecord): Promise<void> => {
    if (record.closed || !active) return;
    const info = await netProxy.attachPort({
      portId: record.spec.portId,
      instanceId: record.spec.instanceId,
      interfaceId: record.spec.interfaceId,
      ...(record.spec.mac === undefined ? {} : { mac: Uint8Array.from(record.spec.mac) }),
      ...(record.spec.mtu === undefined ? {} : { mtu: record.spec.mtu }),
      ...(record.spec.segment === undefined ? {} : { segment: record.spec.segment }),
    });
    if (record.closed) return;
    record.mac = Uint8Array.from(info.mac);
    record.mtu = info.mtu;
    record.linkUp = info.linkUp;
    record.attached = true;
  };

  const createBridge = (instanceId: string): ModelNetworkBridge => ({
    openPort(spec: ModelNetworkPortSpec): ModelNetworkPort {
      const portId = `${instanceId}:${spec.interfaceId}`;
      if (ports.has(portId)) {
        throw new Error(`Duplicate network port "${portId}"`);
      }
      const record: PortRecord = {
        spec: { ...spec, portId, instanceId },
        mac: spec.mac ? Uint8Array.from(spec.mac) : deterministicMac(portId),
        mtu: spec.mtu ?? 1500,
        linkUp: false,
        attached: false,
        closed: false,
        txQueue: [],
        rxQueue: [],
        linkEvents: [],
        frameEmitter: new Emitter<Uint8Array>(),
        linkEmitter: new Emitter<ModelNetworkLinkEvent>(),
      };
      ports.set(portId, record);
      if (pendingAttach.includes(record) === false) {
        pendingAttach.push(record);
      }

      return {
        get mac() {
          return Uint8Array.from(record.mac);
        },
        get mtu() {
          return record.mtu;
        },
        get linkUp() {
          return record.linkUp;
        },
        sendFrame(frame: Uint8Array): boolean {
          if (record.closed || !record.linkUp) return false;
          if (frame.byteLength < 14 || frame.byteLength > record.mtu + 18) return false;
          if (record.txQueue.length >= MAX_NET_QUEUE_LEN) return false;
          record.txQueue.push({ portId, frame: Uint8Array.from(frame) });
          return true;
        },
        onFrame: (listener) => record.frameEmitter.event(listener),
        onLinkChange: (listener) => record.linkEmitter.event(listener),
        setLink(patch: ModelNetworkLinkPatch) {
          if (record.closed) return;
          if (patch.linkUp !== undefined) record.linkUp = patch.linkUp;
          track(netProxy.updatePort(portId, patch).catch(() => undefined));
        },
        close() {
          if (record.closed) return;
          record.closed = true;
          record.txQueue.length = 0;
          record.rxQueue.length = 0;
          record.linkEvents.length = 0;
          ports.delete(portId);
          record.frameEmitter.dispose();
          record.linkEmitter.dispose();
          if (record.attached) {
            record.attached = false;
            track(netProxy.detachPort(portId).catch(() => undefined));
          }
        },
      };
    },
  });

  const attachPendingPorts = async (): Promise<void> => {
    const batch = pendingAttach.splice(0);
    if (batch.length === 0) return;
    await Promise.all(batch.map((record) => attachPortRecord(record)));
  };

  const hooks: HeadlessRuntimeNetworkHooks = {
    getBridge: (instanceId) => createBridge(instanceId),
    deliverRx() {
      for (const record of ports.values()) {
        if (record.closed) continue;
        while (record.linkEvents.length > 0) {
          const evt = record.linkEvents.shift()!;
          record.linkUp = evt.linkUp;
          record.linkEmitter.fire({
            linkUp: evt.linkUp,
            ...(evt.segment === undefined ? {} : { segment: evt.segment }),
          });
        }
        while (record.rxQueue.length > 0) {
          const pkt = record.rxQueue.shift()!;
          record.frameEmitter.fire(Uint8Array.from(pkt.frame));
        }
      }
    },
    flushTx() {
      const batch: BackendNetFrame[] = [];
      for (const record of ports.values()) {
        if (record.closed || record.txQueue.length === 0) continue;
        batch.push(...record.txQueue.splice(0));
      }
      if (batch.length > 0) {
        track(netProxy.sendFrames(batch).catch(() => undefined));
      }
    },
    reset() {
      for (const record of ports.values()) {
        record.txQueue.length = 0;
        record.rxQueue.length = 0;
        record.linkEvents.length = 0;
      }
    },
    dispose() {
      for (const [id, record] of [...ports]) {
        if (record.closed) continue;
        record.closed = true;
        ports.delete(id);
        record.frameEmitter.dispose();
        record.linkEmitter.dispose();
        if (record.attached) {
          record.attached = false;
          track(netProxy.detachPort(id).catch(() => undefined));
        }
      }
    },
  };

  return {
    hooks,
    attachPendingPorts,
    async flush() {
      await attachPendingPorts();
      if (pendingOps.size > 0) {
        await Promise.allSettled([...pendingOps]);
      }
    },
    async shutdown() {
      active = false;
      rxUnsub();
      linkUnsub();
      for (const [id, record] of [...ports]) {
        record.closed = true;
        ports.delete(id);
        record.frameEmitter.dispose();
        record.linkEmitter.dispose();
        if (record.attached) {
          record.attached = false;
          track(netProxy.detachPort(id).catch(() => undefined));
        }
      }
      if (pendingOps.size > 0) {
        await Promise.allSettled([...pendingOps]);
      }
    },
  };
}

export function attachScene3DElectricalWorker(
  port: RpcPort,
  options: Pick<Scene3DCosimWorkerAttachOptions, 'loadModule'> = {},
): () => void {
  const pkgCache: PackageRegistryCache = { manifests: new Map(), files: new Map() };
  return connectElectricalWorker(port, (host, request) => ({
    registry: createRpcRegistry(host, pkgCache),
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

/**
 * Attaches the Scene3D co-simulation RFC 0036 v1 RPC service to a worker-side `MessagePort`.
 * Supports reusable `start()` / `stop()` lifecycles on one connection and zero-copy `Transferable`
 * buffer delivery.
 */
export function attachScene3DCosimWorker(
  port: RpcPort,
  options: Scene3DCosimWorkerAttachOptions = {},
): () => void {
  const rpc = createRpc(port);
  const hostProxy = rpc.getProxy<IScene3DPackageHostService>(scene3dPackageHostService, {
    transfer: (member, args) => {
      if (member === 'writeDisk' && args[1] instanceof Uint8Array) {
        const out: Transferable[] = [];
        collectTransferableBuffer(args[1], out);
        return out;
      }
      return [];
    },
  });
  const netProxy = rpc.getProxy<IScene3DNetworkHostService>(scene3dNetworkHostService, {
    transfer: (member, args) => {
      if (member === 'sendFrames') {
        const frames = args[0] as readonly BackendNetFrame[] | undefined;
        if (frames === undefined) return [];
        const out: Transferable[] = [];
        for (const f of frames) collectTransferableBuffer(f.frame, out);
        return out;
      }
      return [];
    },
  });

  const pkgCache: PackageRegistryCache = { manifests: new Map(), files: new Map() };
  const loadModule = options.loadModule ?? defaultLoadModule;
  const stateEmitter = new Emitter<BackendRunState>();
  const poseEmitter = new Emitter<PhysicsWorldPoseFrame>();
  const electricalEmitter = new Emitter<Scene3DElectricalSnapshot>();
  const sensorDebugEmitter = new Emitter<PhysicsSensorDebugSnapshot>();
  const modelEventEmitter = new Emitter<RuntimeModelEvent>();
  const diagnosticEmitter = new Emitter<RuntimeDiagnostic>();
  const faultEmitter = new Emitter<Scene3DCosimWorkerFault>();
  const debugTargetsEmitter = new Emitter<readonly DebugTargetDescriptor[]>();
  const debugStopEmitter = new Emitter<DebugStopEvent>();
  const debugContinueEmitter = new Emitter<DebugContinueEvent>();

  let cosim: Awaited<ReturnType<typeof createScene3DCoSimulation>> | undefined;
  let netController: WorkerNetController | undefined;
  let poseSub: { dispose(): void } | undefined;
  let electricalSub: { dispose(): void } | undefined;
  let sensorDebugSub: { dispose(): void } | undefined;
  let limitSub: { dispose(): void } | undefined;
  let debugSubs: Array<{ dispose(): void }> = [];
  let status: BackendRunStatus = 'idle';
  let stepMs = 1;
  let fast = false;
  let timeScale = 1;
  let maxVirtualTimePs: TimePs | undefined;
  let telemetry: {
    poseThrottleMs: number;
    physicsDebug: boolean;
    electrical: boolean;
    sensorDebug: PhysicsSensorDebugRequest | null;
  } = { poseThrottleMs: 8, physicsDebug: false, electrical: false, sensorDebug: null };
  let running = false;
  let stepping = false;
  let advanceCancelRequested = false;
  let activeAdvance: Promise<void> | undefined;
  let stepPumpCount = 0;
  let stepPumpCancelled = false;
  const stepPumps = new Set<Promise<void>>();
  let pumpPromise: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let accumulatorMs = 0;
  let lastNow = 0;
  let disposed = false;

  const getStateSnapshot = (): BackendRunState => ({
    status,
    simTimePs: cosim?.simTimePs ?? timePs(0),
    stepCount: cosim?.stepCount ?? 0,
    stepPs: cosim?.stepPs ?? timePs(0),
    timeScale,
    ...(maxVirtualTimePs === undefined ? {} : { maxVirtualTimePs }),
    timeLimitReached: cosim?.timeLimitReached ?? false,
  });

  const emitState = () => {
    if (!disposed) stateEmitter.fire(getStateSnapshot());
  };

  const captureSnapshot = async (
    query: BackendSnapshotQuery,
    includeDebugDefault = telemetry.physicsDebug,
  ): Promise<BackendSnapshot> => {
    if (cosim === undefined) {
      throw makeCodedError(BACKEND_ERROR_CODES.invalidState, 'Co-simulation has not started.');
    }
    const simTimePs = cosim.simTimePs;
    const simTimeMs = simTimePs / 1e9;
    const stepCount = cosim.stepCount;
    const electrical = query.electrical ? await cosim.refreshElectricalSnapshot() : undefined;
    const pose = query.pose
      ? {
          ...cosim.world.snapshotPoses(undefined, {
            includeDebug: query.physicsDebug ?? includeDebugDefault,
          }),
          simTimeMs,
        }
      : undefined;
    const sensors =
      query.sensors === undefined
        ? undefined
        : query.sensors.map((req) => readWorldSensor(cosim!.world, req));
    const sensorDebug =
      query.sensorDebug === undefined
        ? undefined
        : cosim.readSensorDebugSnapshot(query.sensorDebug);
    return {
      simTimePs,
      stepCount,
      ...(pose === undefined ? {} : { pose }),
      ...(electrical === undefined ? {} : { electrical }),
      ...(sensors === undefined ? {} : { sensors }),
      ...(sensorDebug === undefined ? {} : { sensorDebug }),
    };
  };

  const stopLoop = async () => {
    running = false;
    stepPumpCancelled = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (pumpPromise !== undefined) await pumpPromise;
    if (stepPumps.size > 0) await Promise.all([...stepPumps]);
  };

  const applyTelemetryPatch = async (patch: BackendTelemetryConfig | undefined): Promise<void> => {
    if (patch === undefined) return;
    if (patch.poseThrottleMs !== undefined) {
      telemetry.poseThrottleMs = patch.poseThrottleMs;
    }
    if (patch.physicsDebug !== undefined) {
      telemetry.physicsDebug = Boolean(patch.physicsDebug);
      cosim?.setDebugTelemetry(telemetry.physicsDebug);
    }
    if (patch.electrical !== undefined) {
      telemetry.electrical = Boolean(patch.electrical);
      await cosim?.setElectricalProbe(telemetry.electrical);
    }
    if (patch.sensorDebug !== undefined) {
      telemetry.sensorDebug = patch.sensorDebug;
      cosim?.setSensorDebug(patch.sensorDebug ?? undefined);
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
        await netController?.flush();
      } catch (cause) {
        running = false;
        status = 'faulted';
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        faultEmitter.fire(asFault(cause));
        emitState();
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
    advanceCancelRequested = true;
    await stopLoop();
    if (activeAdvance !== undefined) await activeAdvance;
    poseSub?.dispose();
    poseSub = undefined;
    electricalSub?.dispose();
    electricalSub = undefined;
    sensorDebugSub?.dispose();
    sensorDebugSub = undefined;
    limitSub?.dispose();
    limitSub = undefined;
    for (const sub of debugSubs.splice(0)) sub.dispose();
    const current = cosim;
    const currentNet = netController;
    cosim = undefined;
    netController = undefined;
    await current?.dispose();
    await currentNet?.shutdown();
  };

  const capabilities: BackendCapabilities = {
    protocolVersion: BACKEND_PROTOCOL_VERSION,
    backendId: 'web-mujoco',
    backendVersion: '0.2.0',
    supportedScenes: ['scene3d'],
    parallelPartitions: options.spawnElectricalWorker !== undefined,
    debug: true,
    hardwareBridge: false,
    maxTimeScale: MAX_TIME_SCALE,
  };

  const implementation: IScene3DCosimService = {
    async handshake(): Promise<BackendCapabilities> {
      return capabilities;
    },
    async start(request: Scene3DCosimWorkerStartRequest): Promise<Scene3DCosimWorkerStartResult> {
      if (request.scene.kind !== 'scene3d') {
        throw makeCodedError(
          BACKEND_ERROR_CODES.unsupportedCapability,
          `Unsupported scene kind "${String((request.scene as { kind?: unknown }).kind)}".`,
        );
      }
      await teardownCosim();

      const placements = new Map(request.scene.placements.map((item) => [item.instanceId, item]));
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

      telemetry = {
        poseThrottleMs: request.telemetry?.poseThrottleMs ?? 8,
        physicsDebug: Boolean(request.telemetry?.physicsDebug),
        electrical: Boolean(request.telemetry?.electrical),
        sensorDebug: request.telemetry?.sensorDebug ?? null,
      };
      maxVirtualTimePs = request.maxVirtualTimePs;

      const net = request.host?.network === true ? createWorkerNetController(netProxy) : undefined;
      netController = net;

      const startupDiagnostics: RuntimeDiagnostic[] = [];
      let startupCapturing = true;

      try {
        const next = await createScene3DCoSimulation(
          {
            document: request.scene.document,
            maxVirtualTimePs: request.maxVirtualTimePs,
            registry: createRpcRegistry(hostProxy, pkgCache),
            loadModule,
            placements,
            ...(request.scene.groundRaster === undefined
              ? {}
              : { groundRaster: request.scene.groundRaster }),
            ...(request.references === undefined ? {} : { references: request.references }),
            engine: createMujocoPhysicsEngine(
              (() => {
                const url =
                  typeof request.engineOptions?.wasmUrl === 'string'
                    ? request.engineOptions.wasmUrl
                    : undefined;
                return url === undefined ? undefined : { wasmUrl: url };
              })(),
            ),
            ...(request.simulationSeed === undefined
              ? {}
              : { simulationSeed: request.simulationSeed }),
            poseThrottleMs: telemetry.poseThrottleMs,
            debugTelemetry: telemetry.physicsDebug,
            ...(request.host?.resolveResource
              ? { resolveResource: (req) => hostProxy.resolveResource(req) }
              : {}),
            ...(request.host?.readDisk ? { readDisk: (path) => hostProxy.readDisk(path) } : {}),
            ...(request.host?.writeDisk
              ? { writeDisk: (path, bytes) => hostProxy.writeDisk(path, Uint8Array.from(bytes)) }
              : {}),
            ...(request.host?.resolveProgram
              ? {
                  programs: {
                    projects: {
                      resolve: (projectId, target) => hostProxy.resolveProgram(projectId, target),
                    },
                  },
                }
              : {}),
            ...(binaryOverrides === undefined ? {} : { binaryOverrides }),
            ...(net === undefined ? {} : { network: net.hooks }),
            isExternallyRunning: () => running || stepPumpCount > 0,
            onModelEvent: (event) => modelEventEmitter.fire(event),
            onDiagnostic: (diag) => {
              if (startupCapturing) startupDiagnostics.push(diag);
              diagnosticEmitter.fire(diag);
            },
          },
          options.spawnElectricalWorker === undefined
            ? undefined
            : {
                spawn: options.spawnElectricalWorker,
                host: hostProxy,
              },
        );
        startupCapturing = false;
        cosim = next;
        stepMs = next.stepMs;
        fast =
          (request.scene.document.physics?.accuracy ?? DEFAULT_SCENE_3D_PHYSICS_ACCURACY) ===
          'fast';
        timeScale = clampTimeScale(request.timeScale ?? 1);
        status = 'paused';

        if (net !== undefined) {
          await net.attachPendingPorts();
        }
        if (telemetry.electrical) await next.setElectricalProbe(true);
        if (telemetry.sensorDebug !== null) next.setSensorDebug(telemetry.sensorDebug);

        limitSub = next.onDidReachTimeLimit(() => {
          running = false;
          if (cosim === next) {
            status = 'paused';
            if (activeAdvance === undefined) emitState();
          }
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

        const models = request.scene.document.instances.map(({ id }) => {
          const client = next.getModel(id);
          return {
            instanceId: id,
            methods: Object.keys(client.methods),
            events: Object.keys(client.events),
          };
        });

        const initialSnapshot = await captureSnapshot({ pose: true }, telemetry.physicsDebug);
        const state = getStateSnapshot();
        emitState();

        return {
          state,
          models,
          debugTargets: next.debug.getTargets(),
          physics: { bodyOrder: next.bodyOrder },
          initialSnapshot,
          ...(startupDiagnostics.length === 0 ? {} : { initialDiagnostics: startupDiagnostics }),
        };
      } catch (cause) {
        startupCapturing = false;
        status = 'idle';
        await teardownCosim();
        throw cause;
      }
    },
    async reset(): Promise<BackendSnapshot> {
      if (cosim === undefined || status === 'idle') {
        throw makeCodedError(BACKEND_ERROR_CODES.invalidState, 'Co-simulation has not started.');
      }
      advanceCancelRequested = true;
      await stopLoop();
      if (activeAdvance !== undefined) await activeAdvance;
      await cosim.reset();
      await netController?.flush();
      status = 'paused';
      const snap = await captureSnapshot({ pose: true }, telemetry.physicsDebug);
      emitState();
      return snap;
    },
    async stop(): Promise<void> {
      advanceCancelRequested = true;
      await teardownCosim();
      maxVirtualTimePs = undefined;
      if (status !== 'idle') {
        status = 'idle';
        emitState();
      }
    },
    async advance(
      steps: number,
      advOptions?: BackendAdvanceOptions,
    ): Promise<BackendAdvanceResult> {
      if (!Number.isInteger(steps) || steps < 1) {
        throw new RangeError('advance steps must be a positive integer.');
      }
      if (
        advOptions?.sampleEverySteps !== undefined &&
        (!Number.isInteger(advOptions.sampleEverySteps) || advOptions.sampleEverySteps < 1)
      ) {
        throw new RangeError('advance sampleEverySteps must be a positive integer.');
      }
      if (cosim === undefined || status === 'idle') {
        throw makeCodedError(BACKEND_ERROR_CODES.invalidState, 'Co-simulation has not started.');
      }
      await stopLoop();
      advanceCancelRequested = false;

      let stepsExecuted = 0;
      let stopReason: BackendAdvanceStopReason = 'completed';
      const samples: BackendSnapshot[] = [];
      const sampleStride = advOptions?.sampleEverySteps;
      const sampleQuery: BackendSnapshotQuery = advOptions?.snapshot ?? { pose: true };
      const emitTel = advOptions?.emitTelemetry === true;
      let lastYieldAt = performance.now();

      const prevSimTime = cosim.simTimePs;
      const prevLimit = cosim.timeLimitReached;
      const prevStatus = status;

      const runAdvance = (async () => {
        for (let i = 0; i < steps; i += 1) {
          if (advanceCancelRequested) {
            stopReason = 'paused';
            break;
          }
          if (cosim!.timeLimitReached) {
            stopReason = 'time-limit';
            break;
          }
          try {
            await cosim!.step(emitTel);
          } catch (cause) {
            status = 'faulted';
            stopReason = 'faulted';
            faultEmitter.fire(asFault(cause));
            emitState();
            break;
          }
          stepsExecuted += 1;
          if (sampleStride !== undefined && stepsExecuted % sampleStride === 0) {
            samples.push(await captureSnapshot(sampleQuery));
          }
          if (cosim!.timeLimitReached) {
            stopReason = 'time-limit';
            break;
          }
          if (i + 1 < steps) {
            const now = performance.now();
            if (now - lastYieldAt >= 4) {
              lastYieldAt = now;
              await new Promise<void>((resolve) => setTimeout(resolve, 0));
            }
          }
        }
        await netController?.flush();
        return stopReason;
      })();

      activeAdvance = runAdvance.then(
        () => undefined,
        () => undefined,
      );
      let finalStopReason: BackendAdvanceStopReason;
      try {
        finalStopReason = await runAdvance;
      } finally {
        activeAdvance = undefined;
      }

      if (
        finalStopReason !== 'faulted' &&
        (cosim.simTimePs !== prevSimTime ||
          cosim.timeLimitReached !== prevLimit ||
          prevStatus !== 'paused')
      ) {
        status = 'paused';
        emitState();
      } else if (finalStopReason !== 'faulted') {
        status = 'paused';
      }
      const snapshot =
        advOptions?.snapshot !== undefined ? await captureSnapshot(advOptions.snapshot) : undefined;
      return {
        stepsExecuted,
        stepCount: cosim.stepCount,
        simTimePs: cosim.simTimePs,
        timeLimitReached: cosim.timeLimitReached,
        stopReason: finalStopReason,
        ...(snapshot === undefined ? {} : { snapshot }),
        ...(sampleStride === undefined ? {} : { samples }),
      };
    },
    async resume(): Promise<void> {
      if (cosim === undefined || status === 'idle') {
        throw makeCodedError(BACKEND_ERROR_CODES.invalidState, 'Co-simulation has not started.');
      }
      if (running || cosim.timeLimitReached) return;
      running = true;
      status = 'running';
      accumulatorMs = stepMs;
      lastNow = performance.now();
      emitState();
      await pump();
    },
    async pause(): Promise<void> {
      advanceCancelRequested = true;
      await stopLoop();
      if (activeAdvance !== undefined) await activeAdvance;
      if (cosim !== undefined && status === 'running') {
        status = 'paused';
        emitState();
      }
    },
    async setTimeScale(scale: number): Promise<void> {
      timeScale = clampTimeScale(scale);
      accumulatorMs = Math.min(accumulatorMs, stepMs);
      if (cosim !== undefined && status !== 'idle') emitState();
    },
    async getState(): Promise<BackendRunState> {
      return getStateSnapshot();
    },
    async readSnapshot(query: BackendSnapshotQuery): Promise<BackendSnapshot> {
      return captureSnapshot(query);
    },
    async callModelMethod(instanceId, method, params) {
      if (cosim === undefined || status === 'idle') {
        throw makeCodedError(BACKEND_ERROR_CODES.invalidState, 'Co-simulation has not started.');
      }
      const fn = cosim.getModel(instanceId).methods[method];
      if (fn === undefined) {
        throw new Error(`Unknown method "${method}" on instance "${instanceId}".`);
      }
      const res = await fn(params);
      await netController?.flush();
      return res;
    },
    async applyExternalWrench(wrench) {
      if (cosim === undefined || status === 'idle') {
        throw makeCodedError(BACKEND_ERROR_CODES.invalidState, 'Co-simulation has not started.');
      }
      cosim.applyExternalWrench(wrench);
    },
    async setTelemetry(config: BackendTelemetryConfig) {
      await applyTelemetryPatch(config);
    },
    onDidStateChange: (listener) => {
      const sub = stateEmitter.event(listener);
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
    onDidDiagnostic: (listener) => {
      const sub = diagnosticEmitter.event(listener);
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
      reset: serialize(implementation.reset),
      stop: (...args) => {
        advanceCancelRequested = true;
        running = false;
        stepPumpCancelled = true;
        return serialize(implementation.stop)(...args);
      },
      advance: serialize(implementation.advance),
      resume: serialize(implementation.resume),
      pause: implementation.pause,
      setTimeScale: serialize(implementation.setTimeScale),
      getState: serialize(implementation.getState),
      readSnapshot: serialize(implementation.readSnapshot),
      callModelMethod: serialize(implementation.callModelMethod),
      applyExternalWrench: serialize(implementation.applyExternalWrench),
      setTelemetry: serialize(implementation.setTelemetry),
    },
    {
      transfer: (member, value) => {
        const transfers: Transferable[] = [];
        if (member === 'start') {
          const result = value as Scene3DCosimWorkerStartResult | undefined;
          collectSnapshotTransfers(result?.initialSnapshot, transfers);
        } else if (member === 'reset' || member === 'readSnapshot') {
          collectSnapshotTransfers(value as BackendSnapshot | undefined, transfers);
        } else if (member === 'advance') {
          const result = value as BackendAdvanceResult | undefined;
          collectSnapshotTransfers(result?.snapshot, transfers);
          for (const sample of result?.samples ?? []) {
            collectSnapshotTransfers(sample, transfers);
          }
        } else if (member === 'onDidPoseFrame') {
          const args = value as readonly unknown[];
          collectPoseFrameTransfers(args[0] as PhysicsWorldPoseFrame | undefined, transfers);
        } else if (member === 'onDidSensorDebugSnapshot') {
          const args = value as readonly unknown[];
          collectSensorDebugTransfers(args[0] as PhysicsSensorDebugSnapshot | undefined, transfers);
        }
        return transfers;
      },
    },
  );

  const requireCosimDebug = () => {
    if (disposed || cosim === undefined || status === 'idle') {
      throw new FusedRuntimeError('debug/disconnected', 'Co-simulation is not active.');
    }
    return cosim.debug;
  };
  const debugReg = rpc.register(
    scene3dDebugService,
    {
      getTargets: () =>
        disposed || cosim === undefined || status === 'idle' ? [] : cosim.debug.getTargets(),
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
          const result = await pending;
          emitState();
          return result;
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
    advanceCancelRequested = true;
    void serialize(teardownCosim)().catch((cause) =>
      console.error('Scene3D teardown failed', cause),
    );
    reg.dispose();
    debugReg.dispose();
    stateEmitter.dispose();
    poseEmitter.dispose();
    electricalEmitter.dispose();
    sensorDebugEmitter.dispose();
    modelEventEmitter.dispose();
    diagnosticEmitter.dispose();
    faultEmitter.dispose();
    debugTargetsEmitter.dispose();
    debugStopEmitter.dispose();
    debugContinueEmitter.dispose();
    rpc.dispose();
  };
}

/**
 * Connects to a worker-side Scene3D co-simulation over a `MessagePort` using typed RFC 0036 v1 RPC.
 * When `options.placements` is omitted, extracts pure `View3DPlacement[]` data on the host first.
 */
export async function createScene3DCosimWorkerClient(
  port: RpcPort,
  options: Scene3DCosimWorkerClientOptions,
): Promise<Scene3DCosimWorkerClient> {
  validateScene3DTimeLimit(options.maxVirtualTimePs);
  let placements = options.placements;
  if (placements === undefined) {
    const session = await createView3DSession({
      document: options.document,
      registry: options.registry,
      loadModule: async (bytes) => defaultLoadModule(bytes),
      createRenderScene: createHeadlessView3DRenderScene,
      ...(options.resolveResource === undefined
        ? {}
        : { resolveResource: options.resolveResource }),
      ...(options.readDisk === undefined ? {} : { readDisk: options.readDisk }),
      ...(options.programs === undefined ? {} : { programs: options.programs }),
    });
    placements = new Map(session.placements);
    session.dispose();
  }

  const engineOptions =
    options.wasmUrl === undefined
      ? options.engineOptions
      : { ...options.engineOptions, wasmUrl: options.wasmUrl };

  return createBackendClient(port, {
    ...options,
    placements,
    ...(engineOptions === undefined ? {} : { engineOptions }),
  });
}

export interface WebMujocoBackendOptions {
  /** Backend identifier shown by the workbench, e.g. `'web-mujoco'`. */
  readonly id?: string;
  /** Factory that spawns the co-simulation Web Worker hosting `attachScene3DCosimWorker`. */
  readonly createWorker: () => Worker;
  /** Optional MuJoCo WASM asset URL forwarded via `engineOptions.wasmUrl`. */
  readonly wasmUrl?: string;
  /** Default telemetry settings merged before per-run `input.telemetry`. */
  readonly telemetry?: BackendTelemetryConfig;
  /** Whether to automatically resume the run right after `start()` (default `true`). */
  readonly autoResume?: boolean;
}

/**
 * Creates a `Scene3DBackend` backed by the in-browser MuJoCo WASM Web Worker.
 */
export function createWebMujocoBackend(options: WebMujocoBackendOptions): Scene3DBackend {
  const id = options.id ?? 'web-mujoco';
  const autoResume = options.autoResume ?? true;

  return {
    id,
    async handshake(): Promise<BackendCapabilities> {
      const worker = options.createWorker();
      const channel = new MessageChannel();
      worker.postMessage({ port: channel.port2 }, [channel.port2]);
      const rpc = createRpc(channel.port1);
      try {
        const proxy = rpc.getProxy(scene3dCosimService);
        return await proxy.handshake();
      } finally {
        rpc.dispose();
        channel.port1.close();
        worker.terminate();
      }
    },
    async startRun(input: Scene3DBackendRunInput): Promise<Scene3DBackendRun> {
      const worker = options.createWorker();
      const channel = new MessageChannel();
      worker.postMessage({ port: channel.port2 }, [channel.port2]);

      let client: Awaited<ReturnType<typeof createBackendClient>>;
      try {
        client = await createBackendClient(
          channel.port1,
          buildBackendClientOptions(input, {
            ...(options.telemetry === undefined ? {} : { telemetry: options.telemetry }),
            ...(options.wasmUrl === undefined
              ? {}
              : { engineOptions: { wasmUrl: options.wasmUrl } }),
          }),
        );
      } catch (cause) {
        channel.port1.close();
        worker.terminate();
        throw cause;
      }

      if (autoResume) {
        try {
          await client.resume();
        } catch (cause) {
          await client.dispose();
          channel.port1.close();
          worker.terminate();
          throw cause;
        }
      }

      return createBackendRunFromClient(client, () => {
        channel.port1.close();
        worker.terminate();
      });
    },
  };
}
