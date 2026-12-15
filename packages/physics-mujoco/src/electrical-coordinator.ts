import { timePs } from '@mica-js/core';
import { Emitter } from '@mica-js/core/lifecycle';
import { createRpc } from '@mica-js/core/rpc';
import type { FusedDocument, Value } from '@mica-js/document/fused';
import {
  FusedRuntimeError,
  type DebugContinueEvent,
  type DebugStepResult,
  type DebugStopEvent,
  type DebugTargetDescriptor,
  type HeadlessRuntimeOptions,
  type IWorkbenchDebugService,
  type RuntimeDiagnostic,
  type RuntimeModelClient,
  type RuntimePinSample,
} from '@mica-js/sdk/fused';
import type { PhysicsWorld, View3DPlacement } from '@mica-js/sdk/view3d';
import { unwrapDebugRpcCall } from './debug-wire.js';
import { electricalService, sampleSensors, supportsElectricalWorker } from './electrical-worker.js';
import {
  scene3dDebugService,
  scene3dPackageHostService,
  type IScene3DPackageHostService,
} from './worker-protocol.js';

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
  if (options.network !== undefined) {
    return undefined;
  }
  const docs = partitionSceneNetlist(options.document);
  if (
    docs.length < (fast ? 1 : 2) ||
    [...placements.values()].some((placement) => !supportsElectricalWorker(placement))
  ) {
    return undefined;
  }
  const diagnostics = new Emitter<RuntimeDiagnostic>();
  const debugTargetsEmitter = new Emitter<readonly DebugTargetDescriptor[]>();
  const debugStopEmitter = new Emitter<DebugStopEvent>();
  const debugContinueEmitter = new Emitter<DebugContinueEvent>();
  const models = new Map<string, RuntimeModelClient>();
  const workerByInstance = new Map<string, ReturnType<typeof spawn>>();
  const debugInstanceSet = new Set<string>();
  const targetsByWorker = new Map<object, readonly DebugTargetDescriptor[]>();
  const inFlightSteps = new Set<(err: Error) => void>();
  let allTargets: readonly DebugTargetDescriptor[] = Object.freeze([]);
  let disposed = false;
  let tail: Promise<unknown> = Promise.resolve();
  const atBoundary = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = tail.then(fn);
    tail = next.catch(() => undefined);
    return next;
  };
  const rebuildAllTargets = (): readonly DebugTargetDescriptor[] => {
    const combined: DebugTargetDescriptor[] = [];
    for (const worker of workers) {
      const slice = targetsByWorker.get(worker);
      if (slice !== undefined) combined.push(...slice);
    }
    allTargets = Object.freeze(combined);
    return allTargets;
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
        read: (lock, paths) => host.read(lock, paths),
        resolveResource: (request) => host.resolveResource(request),
        readDisk: (path) => host.readDisk(path),
        writeDisk: (path, bytes) => host.writeDisk(path, bytes),
        resolveProgram: (projectId, target) => host.resolveProgram(projectId, target),
      },
      {
        transfer: (member, result) => {
          if (member === 'read' && result !== null && typeof result === 'object') {
            return Object.values(result as Record<string, Uint8Array>).flatMap((bytes) =>
              bytes instanceof Uint8Array &&
              bytes.byteOffset === 0 &&
              bytes.byteLength === bytes.buffer.byteLength
                ? [bytes.buffer]
                : [],
            );
          }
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
    const debugProxy = rpc.getProxy(scene3dDebugService);
    const entry = {
      document,
      rpc,
      proxy,
      debugProxy,
      ownedPlacements,
      unsubs: [] as Array<() => void>,
      close() {
        for (const unsub of this.unsubs.splice(0)) {
          try {
            unsub();
          } catch {
            // Endpoint may already be closed.
          }
        }
        rpc.dispose();
        connection.dispose();
      },
    };
    entry.unsubs.push(
      proxy.onDidDiagnostic((diag) => diagnostics.fire(diag)),
      proxy.onDidModelEvent((ev) => options.onModelEvent?.(ev)),
      debugProxy.onDidStop((stop) => {
        if (!disposed) debugStopEmitter.fire(stop);
      }),
      debugProxy.onDidContinue((cont) => {
        if (!disposed) debugContinueEmitter.fire(cont);
      }),
      debugProxy.onDidChangeTargets((next) => {
        if (disposed) return;
        targetsByWorker.set(entry, next);
        debugTargetsEmitter.fire(rebuildAllTargets());
      }),
    );
    return entry;
  };
  const workers: ReturnType<typeof spawn>[] = [];
  try {
    for (const document of docs) workers.push(spawn(document));
    await Promise.all(
      workers.map(async (worker) => {
        const { document, proxy, ownedPlacements } = worker;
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
        const started = await proxy.start({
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
        for (const { id } of document.instances) {
          workerByInstance.set(id, worker);
        }
        targetsByWorker.set(worker, started.debugTargets);
        for (const target of started.debugTargets) {
          debugInstanceSet.add(target.instanceId);
        }
        for (const { instanceId, methods, events } of started.models) {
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
    rebuildAllTargets();
  } catch (cause) {
    for (const worker of workers) worker.close();
    diagnostics.dispose();
    debugTargetsEmitter.dispose();
    debugStopEmitter.dispose();
    debugContinueEmitter.dispose();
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
  const resolveDebugWorker = (instanceId: string) => {
    if (disposed) {
      throw new FusedRuntimeError('debug/disconnected', 'The runtime is disposed.', instanceId);
    }
    const worker = debugInstanceSet.has(instanceId) ? workerByInstance.get(instanceId) : undefined;
    if (worker === undefined) {
      throw new FusedRuntimeError(
        'debug/unknown-target',
        `Unknown debug target "${instanceId}".`,
        instanceId,
      );
    }
    return worker;
  };
  const routeDebugAtBoundary = <T>(
    instanceId: string,
    call: (worker: ReturnType<typeof spawn>) => Promise<T>,
  ): Promise<T> => {
    resolveDebugWorker(instanceId);
    return atBoundary(() => {
      const current = resolveDebugWorker(instanceId);
      return unwrapDebugRpcCall(() => call(current));
    });
  };
  const debugService: IWorkbenchDebugService = Object.freeze<IWorkbenchDebugService>({
    getTargets: () => (disposed ? [] : allTargets),
    onDidChangeTargets: debugTargetsEmitter.event,
    onDidStop: debugStopEmitter.event,
    onDidContinue: debugContinueEmitter.event,
    setBreakpoints: (instanceId, breakpoints) =>
      routeDebugAtBoundary(instanceId, (w) => w.debugProxy.setBreakpoints(instanceId, breakpoints)),
    setExceptionBreakpoints: (instanceId, filters) =>
      routeDebugAtBoundary(instanceId, (w) =>
        w.debugProxy.setExceptionBreakpoints(instanceId, filters),
      ),
    pause: (instanceId) => routeDebugAtBoundary(instanceId, (w) => w.debugProxy.pause(instanceId)),
    continue: (instanceId) =>
      routeDebugAtBoundary(instanceId, (w) => w.debugProxy.continue(instanceId)),
    stepInstruction: (instanceId, stepOptions) => {
      const worker = resolveDebugWorker(instanceId);
      return new Promise<DebugStepResult>((resolve, reject) => {
        let settled = false;
        const abort = (err: Error) => {
          if (settled) return;
          settled = true;
          inFlightSteps.delete(abort);
          reject(err);
        };
        inFlightSteps.add(abort);
        // Enter cleanly at a boundary, then release `atBoundary` so `coordinator.step` can advance.
        atBoundary(async () => undefined)
          .then(() => {
            if (disposed) {
              throw new FusedRuntimeError(
                'debug/disconnected',
                'The runtime is disposed.',
                instanceId,
              );
            }
            return unwrapDebugRpcCall(() =>
              worker.debugProxy.stepInstruction(instanceId, stepOptions),
            );
          })
          .then(
            (res) => {
              if (settled) return;
              settled = true;
              inFlightSteps.delete(abort);
              resolve(res);
            },
            (err) => {
              if (settled) return;
              settled = true;
              inFlightSteps.delete(abort);
              reject(err);
            },
          );
      });
    },
    reset: (instanceId, resetOptions) =>
      routeDebugAtBoundary(instanceId, (w) => w.debugProxy.reset(instanceId, resetOptions)),
    getExecutionState: (instanceId) =>
      routeDebugAtBoundary(instanceId, (w) => w.debugProxy.getExecutionState(instanceId)),
    readRegisters: (instanceId, groupId) =>
      routeDebugAtBoundary(instanceId, (w) => w.debugProxy.readRegisters(instanceId, groupId)),
    readMemory: (instanceId, addressSpace, address, length) =>
      routeDebugAtBoundary(instanceId, (w) =>
        w.debugProxy.readMemory(instanceId, addressSpace, address, length),
      ),
    disassemble: (instanceId, address, count) =>
      routeDebugAtBoundary(instanceId, (w) => w.debugProxy.disassemble(instanceId, address, count)),
  });
  return {
    onDidReportDiagnostic: diagnostics.event,
    debug: debugService,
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
    dispose: () => {
      const hadTargets = allTargets.length > 0;
      disposed = true;
      for (const abort of [...inFlightSteps]) {
        abort(new FusedRuntimeError('debug/disconnected', 'The runtime is disposed.'));
      }
      inFlightSteps.clear();
      return atBoundary(async () => {
        const results = await Promise.allSettled(workers.map(({ proxy }) => proxy.dispose()));
        for (const worker of workers) worker.close();
        if (hadTargets) {
          allTargets = Object.freeze([]);
          debugTargetsEmitter.fire(allTargets);
        }
        diagnostics.dispose();
        debugTargetsEmitter.dispose();
        debugStopEmitter.dispose();
        debugContinueEmitter.dispose();
        physics.dispose?.();
        const failed = results.find((result) => result.status === 'rejected');
        if (failed !== undefined) throw failed.reason;
      });
    },
  };
}
