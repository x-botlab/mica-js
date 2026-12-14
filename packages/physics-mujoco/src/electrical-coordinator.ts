import { timePs } from '@mica-js/core';
import { Emitter } from '@mica-js/core/lifecycle';
import { createRpc } from '@mica-js/core/rpc';
import type { FusedDocument, Value } from '@mica-js/document/fused';
import type {
  HeadlessRuntimeOptions,
  RuntimeDiagnostic,
  RuntimeModelClient,
  RuntimePinSample,
} from '@mica-js/sdk/fused';
import type { PhysicsWorld, View3DPlacement } from '@mica-js/sdk/view3d';
import { electricalService, sampleSensors, supportsElectricalWorker } from './electrical-worker.js';
import { scene3dPackageHostService, type IScene3DPackageHostService } from './worker-protocol.js';

export interface Scene3DElectricalWorkerConnection {
  readonly port: MessagePort;
  onError?(listener: (event: ErrorEvent) => void): void;
  dispose(): void;
}

export interface ElectricalCoordinatorOptions {
  readonly spawn: () => Scene3DElectricalWorkerConnection;
  readonly host: IScene3DPackageHostService;
}

async function collectWorkerResults<T>(requests: readonly Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(requests);
  return results.map((result) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

/** Partition scene netlists; generic fused features retain the local backend. */
export function partitionSceneNetlist(document: FusedDocument): readonly FusedDocument[] {
  if (document.labels.length || document.nodes.length) return [document];
  const parent = new Map(document.instances.map(({ id }) => [id, id]));
  const root = (id: string) => {
    const initial = parent.get(id);
    if (initial === undefined) throw new Error(`Unknown electrical instance ${id}`);
    let next = initial;
    while (next !== id) {
      const grandparent = parent.get(next)!;
      parent.set(id, grandparent);
      id = next;
      next = grandparent;
    }
    return id;
  };
  for (const { from, to } of document.wires) {
    if (from.kind !== 'pin' || to.kind !== 'pin') return [document];
    parent.set(root(to.instance), root(from.instance));
  }
  const groups = new Map<
    string,
    {
      instances: FusedDocument['instances'][number][];
      wires: FusedDocument['wires'][number][];
      references: FusedDocument['references'][number][];
    }
  >();
  for (const instance of document.instances) {
    const key = root(instance.id);
    let group = groups.get(key);
    if (group === undefined)
      groups.set(key, (group = { instances: [], wires: [], references: [] }));
    group.instances.push(instance);
  }
  for (const wire of document.wires) {
    if (wire.from.kind === 'pin') groups.get(root(wire.from.instance))!.wires.push(wire);
  }
  for (const ref of document.references) {
    if (ref.target.kind !== 'pin' || ref.label !== undefined) return [document];
    groups.get(root(ref.target.instance))!.references.push(ref);
  }
  return [...groups.values()].map((group) => ({ ...document, ...group }));
}

export async function createElectricalCoordinator(
  transport: ElectricalCoordinatorOptions,
  options: HeadlessRuntimeOptions,
  world: PhysicsWorld,
  placements: ReadonlyMap<string, View3DPlacement>,
  seed: number,
  probeEnabled: () => boolean,
  fast: boolean,
) {
  const docs = partitionSceneNetlist(options.document);
  if (
    docs.length < (fast ? 1 : 2) ||
    [...placements.values()].some((placement) => !supportsElectricalWorker(placement))
  ) {
    return undefined;
  }
  const diagnostics = new Emitter<RuntimeDiagnostic>();
  const models = new Map<string, RuntimeModelClient>();
  let tail: Promise<unknown> = Promise.resolve();
  const atBoundary = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = tail.then(fn);
    tail = next.catch(() => undefined);
    return next;
  };
  const spawn = (document: FusedDocument) => {
    const connection = transport.spawn();
    const rpc = createRpc(connection.port);
    connection.onError?.(() => rpc.dispose());
    const ownedPlacements = document.instances.flatMap(({ id }) => {
      const placement = placements.get(id);
      return placement === undefined ? [] : [placement];
    });
    const host = transport.host;
    rpc.register(
      scene3dPackageHostService,
      {
        open: (lock) => host.open(lock),
        read: (lock, path) => host.read(lock, path),
        resolveResource: (request) => host.resolveResource(request),
        readDisk: (path) => host.readDisk(path),
        writeDisk: (path, bytes) => host.writeDisk(path, bytes),
        resolveProgram: (projectId, target) => host.resolveProgram(projectId, target),
      },
      {
        transfer: (member, result) => {
          if (result instanceof Uint8Array) return [result.buffer];
          if (member === 'resolveProgram') {
            const artifact = result as Awaited<
              ReturnType<IScene3DPackageHostService['resolveProgram']>
            >;
            if (artifact.kind === 'memory') return [artifact.data.buffer as ArrayBuffer];
            return [...new Set(artifact.files.map(({ data }) => data.buffer as ArrayBuffer))];
          }
          return [];
        },
      },
    );
    const proxy = rpc.getProxy(electricalService, {
      transfer: (member, args) =>
        member === 'start'
          ? [
              ...((
                args[0] as import('./electrical-worker.js').ElectricalWorkerStart
              ).binaryOverrides?.values() ?? []),
            ].flatMap((values) => [...values.values()].map((bytes) => bytes.buffer as ArrayBuffer))
          : [],
    });
    proxy.onDidDiagnostic((entry) => diagnostics.fire(entry));
    proxy.onDidModelEvent((entry) => options.onModelEvent?.(entry));
    return {
      document,
      rpc,
      proxy,
      ownedPlacements,
      close() {
        rpc.dispose();
        connection.dispose();
      },
    };
  };
  const workers: ReturnType<typeof spawn>[] = [];
  try {
    for (const document of docs) workers.push(spawn(document));
    await Promise.all(
      workers.map(async ({ document, proxy, ownedPlacements }) => {
        const overrides = new Map(
          document.instances.flatMap(({ id }) => {
            const values = options.binaryOverrides?.get(id);
            return values === undefined
              ? []
              : [
                  [
                    id,
                    new Map([...values].map(([name, bytes]) => [name, Uint8Array.from(bytes)])),
                  ] as const,
                ];
          }),
        );
        const descriptors = await proxy.start({
          document,
          placements: ownedPlacements,
          step: options.step,
          seed,
          sensors: sampleSensors(world, ownedPlacements),
          hasResolveResource: options.resolveResource !== undefined,
          hasReadDisk: options.readDisk !== undefined,
          hasWriteDisk: options.writeDisk !== undefined,
          hasProgramProjects: options.programs?.projects !== undefined,
          binaryOverrides: overrides.size ? overrides : undefined,
          batchExecution: options.batchExecution,
        });
        for (const { instanceId, methods, events } of descriptors) {
          models.set(instanceId, {
            methods: Object.fromEntries(
              methods.map((name) => [
                name,
                (params: Value) => atBoundary(() => proxy.call(instanceId, name, params)),
              ]),
            ),
            events: Object.fromEntries(events.map((name) => [name, undefined])),
          });
        }
      }),
    );
  } catch (cause) {
    for (const worker of workers) worker.close();
    diagnostics.dispose();
    throw cause;
  }

  const physics = options.physics!;
  const applyCommands = (
    commands: Awaited<ReturnType<(typeof workers)[number]['proxy']['advance']>>,
  ) => {
    for (const [instance, actuators] of commands) {
      for (const [actuator, value] of actuators) world.setActuator(instance, actuator, value);
    }
  };
  let pins: readonly RuntimePinSample[] = [];
  let faulted = false;
  let nowPs = 0;
  const collectFeedback = () => {
    const snapshots = workers.map(({ ownedPlacements }) => sampleSensors(world, ownedPlacements));
    const probe = probeEnabled();
    return collectWorkerResults(
      workers.map(({ proxy }, i) => proxy.feedback(snapshots[i]!, probe)),
    );
  };
  return {
    onDidReportDiagnostic: diagnostics.event,
    getModel(instanceId: string) {
      const model = models.get(instanceId);
      if (model === undefined) throw new Error(`No live model for instance "${instanceId}"`);
      return model;
    },
    readPinSamples: () => pins,
    refreshPins: () =>
      atBoundary(async () => {
        pins = (await Promise.all(workers.map(({ proxy }) => proxy.readPins()))).flat();
      }),
    step: (by = options.step) =>
      atBoundary(async () => {
        if (faulted) throw new Error('Electrical workers are faulted; reset the simulation first');
        const stepPhysics = () => physics.step(by / 1e12);
        try {
          const electricalStep = collectWorkerResults(
            workers.map(({ proxy }) => proxy.advance(by)),
          );
          let finished;
          if (fast) {
            // Send snapshots as soon as physics completes. Each board applies its feedback
            // after its own electrical step, while slower boards may still be advancing.
            const [electricalResult, feedbackResult] = await Promise.allSettled([
              electricalStep,
              Promise.resolve().then(() => {
                stepPhysics();
                return collectFeedback();
              }),
            ]);
            if (electricalResult.status === 'rejected') throw electricalResult.reason;
            if (feedbackResult.status === 'rejected') throw feedbackResult.reason;
            for (const commands of electricalResult.value) applyCommands(commands);
            finished = feedbackResult.value;
          } else {
            for (const commands of await electricalStep) applyCommands(commands);
            stepPhysics();
            finished = await collectFeedback();
          }
          for (const result of finished) applyCommands(result.commands);
          pins = finished.flatMap((result) => result.pins);
          nowPs += by;
          physics.afterSyncPhysics?.(timePs(nowPs), by / 1e12);
        } catch (cause) {
          faulted = true;
          throw cause;
        }
      }),
    reset: () =>
      atBoundary(async () => {
        faulted = true;
        pins = [];
        nowPs = 0;
        physics.reset?.();
        await Promise.all(
          workers.map(({ proxy, ownedPlacements }) =>
            proxy.reset(sampleSensors(world, ownedPlacements)),
          ),
        );
        faulted = false;
      }),
    dispose: () =>
      atBoundary(async () => {
        const results = await Promise.allSettled(workers.map(({ proxy }) => proxy.dispose()));
        for (const worker of workers) worker.close();
        diagnostics.dispose();
        physics.dispose?.();
        const failed = results.find((result) => result.status === 'rejected');
        if (failed !== undefined) throw failed.reason;
      }),
  };
}
