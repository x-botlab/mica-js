import { Emitter } from '@mica-js/core/lifecycle';
import { createRpc, defineRpcService, type RpcPort } from '@mica-js/core/rpc';
import type { BackendSensorKind } from '@mica-js/backend';
import type { FusedDocument, Value } from '@mica-js/document/fused';
import {
  createHeadlessRuntime,
  type DebugContinueEvent,
  type DebugStopEvent,
  type DebugTargetDescriptor,
  type HeadlessRuntimeOptions,
  type RuntimeDiagnostic,
  type RuntimeModelEvent,
  type RuntimePinSample,
} from '@mica-js/sdk/fused';
import {
  createInstancePhysicsBridge,
  type PhysicsWorld,
  type View3DPlacement,
} from '@mica-js/sdk/view3d';
import { transferDebugResult, wrapDebugRpcCall } from './debug-wire.js';
import { addImuNoise, createNormalSampler, hashSeed } from './sensor-noise.js';
import {
  scene3dDebugService,
  scene3dPackageHostService,
  type Scene3DWorkerModelDescriptor,
} from './worker-protocol.js';

type SensorKind = 'readImu' | 'readEncoder' | 'readSampleRay' | 'readContact';
type SensorFrame = { readonly [K in SensorKind]: ReadonlyMap<string, ReturnType<PhysicsWorld[K]>> };
type Commands = ReadonlyMap<string, ReadonlyMap<string, number>>;
type ElectricalResult = { readonly commands: Commands; readonly pins: readonly RuntimePinSample[] };
type Resources = Pick<
  HeadlessRuntimeOptions,
  'registry' | 'resolveResource' | 'readDisk' | 'writeDisk' | 'programs' | 'loadModule'
>;

export interface ElectricalWorkerStart {
  readonly document: FusedDocument;
  readonly placements: readonly View3DPlacement[];
  readonly step: HeadlessRuntimeOptions['step'];
  readonly seed: number;
  readonly sensors: SensorFrame;
  readonly hasResolveResource: boolean;
  readonly hasReadDisk: boolean;
  readonly hasWriteDisk: boolean;
  readonly hasProgramProjects: boolean;
  readonly binaryOverrides: HeadlessRuntimeOptions['binaryOverrides'];
  readonly batchExecution: HeadlessRuntimeOptions['batchExecution'];
}

export interface ElectricalWorkerStartResult {
  readonly models: readonly Scene3DWorkerModelDescriptor[];
  readonly debugTargets: readonly DebugTargetDescriptor[];
}

interface ElectricalService {
  start(request: ElectricalWorkerStart): Promise<ElectricalWorkerStartResult>;
  advance(by: HeadlessRuntimeOptions['step']): Promise<Commands>;
  feedback(sensors: SensorFrame, probe: boolean): Promise<ElectricalResult>;
  readPins(): readonly RuntimePinSample[];
  call(instanceId: string, method: string, params: Value): Promise<Value>;
  reset(sensors: SensorFrame): Promise<void>;
  dispose(): Promise<void>;
  onDidDiagnostic(listener: (event: RuntimeDiagnostic) => void): () => void;
  onDidModelEvent(listener: (event: RuntimeModelEvent) => void): () => void;
}

export const electricalService = defineRpcService<ElectricalService>('scene3d-electrical-worker');

const sensorKey = (instance: string, id: string) => `${instance}\u0000${id}`;

const WORKER_SENSOR_SUPPORT: Record<BackendSensorKind, (placement: View3DPlacement) => boolean> = {
  imu: () => true,
  encoder: () => true,
  sampleRay: () => true,
  contact: () => true,
  magneticField: (p) => !p.magneticSensors?.length,
  gnss: (p) => !p.gnssSensors?.length,
  camera: (p) => !p.cameras?.length,
  rayArray: (p) => !p.rayArrays?.length,
  forceTorque: (p) => !p.forceTorqueSensors?.length,
  weld: (p) => !p.dynamicWelds?.length,
  scalarField: (p) => !p.scalarSensors?.length,
  beacon: (p) => !p.beaconReceivers?.length,
};

export function supportsElectricalWorker(placement: View3DPlacement): boolean {
  if (placement.bodies.some((b) => b.initiallyActive === false || b.controllable === true)) {
    return false;
  }
  return Object.values(WORKER_SENSOR_SUPPORT).every((check) => check(placement));
}

export function sampleSensors(
  world: PhysicsWorld,
  placements: readonly View3DPlacement[],
): SensorFrame {
  const imus = new Map<string, ReturnType<PhysicsWorld['readImu']>>();
  const encoders = new Map<string, ReturnType<PhysicsWorld['readEncoder']>>();
  const rays = new Map<string, ReturnType<PhysicsWorld['readSampleRay']>>();
  const contacts = new Map<string, ReturnType<PhysicsWorld['readContact']>>();
  for (const p of placements) {
    const instance = p.instanceId;
    for (const { id } of p.imus)
      imus.set(sensorKey(instance, id), world.readImu(instance, id, { raw: true }));
    for (const { id } of p.encoders)
      encoders.set(sensorKey(instance, id), world.readEncoder(instance, id));
    for (const { id } of p.sampleRays)
      rays.set(sensorKey(instance, id), world.readSampleRay(instance, id));
    for (const { id } of p.contactSensors)
      contacts.set(sensorKey(instance, id), world.readContact(instance, id));
  }
  return { readImu: imus, readEncoder: encoders, readSampleRay: rays, readContact: contacts };
}

export function connectElectricalWorker(
  port: RpcPort,
  resources: (host: ReturnType<typeof packageProxy>, request: ElectricalWorkerStart) => Resources,
): () => void {
  const rpc = createRpc(port);
  const host = packageProxy(rpc);
  const diagnostics = new Emitter<RuntimeDiagnostic>();
  const events = new Emitter<RuntimeModelEvent>();
  const debugTargets = new Emitter<readonly DebugTargetDescriptor[]>();
  const debugStops = new Emitter<DebugStopEvent>();
  const debugContinues = new Emitter<DebugContinueEvent>();
  let runtime: Awaited<ReturnType<typeof createHeadlessRuntime>> | undefined;
  let debugSubs: Array<{ dispose(): void }> = [];
  let sensors: SensorFrame;
  let pending: (() => Promise<void>) | undefined;
  let advancing: Promise<Commands> | undefined;
  let commands = new Map<string, Map<string, number>>();
  const imuResetters: (() => void)[] = [];
  const takeCommands = () => {
    const current = commands;
    commands = new Map();
    return current;
  };
  const read = <K extends SensorKind>(kind: K, instance: string, id: string) => {
    const value = sensors[kind].get(sensorKey(instance, id));
    if (value === undefined) throw new Error(`Missing ${kind} sample for ${instance}/${id}`);
    return value;
  };
  const world: PhysicsWorld = {
    bodyCount: 0,
    bodyIndex: () => undefined,
    setActuator(instance, id, value) {
      let device = commands.get(instance);
      if (device === undefined) commands.set(instance, (device = new Map()));
      device.set(id, value);
    },
    readImu: (instance, id) => read('readImu', instance, id),
    readEncoder: (instance, id) => structuredClone(read('readEncoder', instance, id)),
    readSampleRay: (instance, id) => structuredClone(read('readSampleRay', instance, id)),
    readContact: (instance, id) => structuredClone(read('readContact', instance, id)),
    applyExternalWrench() {
      throw new Error('Physics world belongs to the coordinator');
    },
    step() {
      throw new Error('Physics world belongs to the coordinator');
    },
    snapshotPoses() {
      throw new Error('Physics world belongs to the coordinator');
    },
    reset() {
      throw new Error('Physics world belongs to the coordinator');
    },
    dispose() {},
  };
  const current = () => {
    if (runtime === undefined) throw new Error('Electrical worker has not started');
    return runtime;
  };
  const registration = rpc.register(electricalService, {
    async start(request) {
      sensors = request.sensors;
      const bridges = new Map(
        request.placements.map((placement) => {
          const instance = placement.instanceId;
          const imus = new Map(
            placement.imus.map(({ id, noise }) => {
              const seed = hashSeed(request.seed, instance, id);
              let sampler = createNormalSampler(seed);
              imuResetters.push(() => {
                sampler = createNormalSampler(seed);
              });
              return [
                id,
                (sample: ReturnType<PhysicsWorld['readImu']>) =>
                  addImuNoise(sample, noise, sampler),
              ];
            }),
          );
          return [
            instance,
            createInstancePhysicsBridge(
              {
                ...world,
                readImu(instance, id) {
                  const sample = structuredClone(world.readImu(instance, id));
                  return imus.get(id)?.(sample) ?? sample;
                },
              },
              instance,
              placement,
            ),
          ];
        }),
      );
      runtime = await createHeadlessRuntime({
        ...resources(host, request),
        document: request.document,
        step: request.step,
        isExternallyRunning: () => true,
        ...(request.batchExecution === undefined ? {} : { batchExecution: request.batchExecution }),
        ...(request.binaryOverrides === undefined
          ? {}
          : { binaryOverrides: request.binaryOverrides }),
        physics: {
          getBridge: (instance) => bridges.get(instance),
          step() {},
          deferFeedback(sync) {
            pending = sync;
          },
        },
        onDiagnostic: (event) => diagnostics.fire(event),
        onModelEvent: (event) => events.fire(event),
      });
      for (const sub of debugSubs.splice(0)) sub.dispose();
      debugSubs = [
        runtime.debug.onDidChangeTargets((targets) => debugTargets.fire(targets)),
        runtime.debug.onDidStop((stop) => debugStops.fire(stop)),
        runtime.debug.onDidContinue((cont) => debugContinues.fire(cont)),
      ];
      return {
        models: request.document.instances.map(({ id }) => {
          const model = current().getModel(id);
          return {
            instanceId: id,
            methods: Object.keys(model.methods),
            events: Object.keys(model.events),
          };
        }),
        debugTargets: runtime.debug.getTargets(),
      };
    },
    async advance(by) {
      if (advancing !== undefined || pending !== undefined) {
        throw new Error('Previous electrical step has not received physics feedback');
      }
      const step = current().step(by).then(takeCommands);
      advancing = step;
      try {
        return await step;
      } finally {
        advancing = undefined;
      }
    },
    async feedback(frame, probe) {
      // In fast mode the physics result can arrive while this board is still advancing.
      await advancing;
      sensors = frame;
      const sync = pending;
      pending = undefined;
      await sync?.();
      return { commands: takeCommands(), pins: probe ? (current().readPinSamples?.() ?? []) : [] };
    },
    readPins: () => current().readPinSamples?.() ?? [],
    call(instance, method, params) {
      const fn = current().getModel(instance).methods[method];
      if (fn === undefined) throw new Error(`Unknown method "${method}" on instance "${instance}"`);
      return fn(params);
    },
    async reset(frame) {
      sensors = frame;
      pending = undefined;
      takeCommands();
      for (const reset of imuResetters) reset();
      await current().reset();
    },
    async dispose() {
      for (const sub of debugSubs.splice(0)) sub.dispose();
      await runtime?.dispose();
      runtime = undefined;
    },
    onDidDiagnostic(listener) {
      const subscription = diagnostics.event(listener);
      return () => subscription.dispose();
    },
    onDidModelEvent(listener) {
      const subscription = events.event(listener);
      return () => subscription.dispose();
    },
  });
  const debugRegistration = rpc.register(
    scene3dDebugService,
    {
      getTargets: () => runtime?.debug.getTargets() ?? [],
      setBreakpoints: (instanceId, breakpoints) =>
        wrapDebugRpcCall(() => current().debug.setBreakpoints(instanceId, breakpoints)),
      setExceptionBreakpoints: (instanceId, filters) =>
        wrapDebugRpcCall(() => current().debug.setExceptionBreakpoints(instanceId, filters)),
      pause: (instanceId) => wrapDebugRpcCall(() => current().debug.pause(instanceId)),
      continue: (instanceId) => wrapDebugRpcCall(() => current().debug.continue(instanceId)),
      stepInstruction: (instanceId, options) =>
        wrapDebugRpcCall(() => current().debug.stepInstruction(instanceId, options)),
      reset: (instanceId, options) =>
        wrapDebugRpcCall(() => current().debug.reset(instanceId, options)),
      getExecutionState: (instanceId) =>
        wrapDebugRpcCall(() => current().debug.getExecutionState(instanceId)),
      readRegisters: (instanceId, groupId) =>
        wrapDebugRpcCall(() => current().debug.readRegisters(instanceId, groupId)),
      readMemory: (instanceId, addressSpace, address, length) =>
        wrapDebugRpcCall(() =>
          current().debug.readMemory(instanceId, addressSpace, address, length),
        ),
      disassemble: (instanceId, address, count) =>
        wrapDebugRpcCall(() => current().debug.disassemble(instanceId, address, count)),
      onDidChangeTargets(listener) {
        const sub = debugTargets.event(listener);
        return () => sub.dispose();
      },
      onDidStop(listener) {
        const sub = debugStops.event(listener);
        return () => sub.dispose();
      },
      onDidContinue(listener) {
        const sub = debugContinues.event(listener);
        return () => sub.dispose();
      },
    },
    { transfer: transferDebugResult },
  );
  return () => {
    for (const sub of debugSubs.splice(0)) sub.dispose();
    registration.dispose();
    debugRegistration.dispose();
    rpc.dispose();
    diagnostics.dispose();
    events.dispose();
    debugTargets.dispose();
    debugStops.dispose();
    debugContinues.dispose();
  };
}

function packageProxy(rpc: ReturnType<typeof createRpc>) {
  return rpc.getProxy(scene3dPackageHostService, {
    transfer: (member, args) =>
      member === 'writeDisk' && args[1] instanceof Uint8Array ? [args[1].buffer] : [],
  });
}
