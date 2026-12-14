/**
 * Built-in sandboxed pure-electrical runtime controller for the 3D workbench.
 *
 * Reuses the shared simulation guest (`workbench/runtime/simulation`) over a single RPC port
 * without starting a 2D display worker or loading MuJoCo WASM.
 */
import { timePs, type TimePs } from '@mica-js/core';
import { Emitter } from '@mica-js/core/lifecycle';
import { createRpc, type RpcEndpoint, type RpcProxy } from '@mica-js/core/rpc';
import { loggerService } from '@mica-js/core/logging';
import type { DeviceRegistry, UnifiedDeviceManifest } from '@mica-js/document/fused';
import type { Scene3DDocument } from '@mica-js/document/scene-3d';
import type {
  DebugContinueEvent,
  DebugStopEvent,
  DebugTargetDescriptor,
  DiskReader,
  DiskWriter,
  IWorkbenchDebugService,
  ProgramSources,
  ResourceResolver,
  RuntimeDiagnostic,
} from '@mica-js/sdk/fused';
import { assembleScene3DElectrical, type View3DPlacement } from '@mica-js/sdk/view3d';
import { createDeviceState, type IDeviceStateProvider } from '../workbench/runtime/device-state';
import { createHostModelRouter } from '../workbench/runtime/host/model';
import {
  registerSimulationHostServices,
  type IFusedWorker,
  type IFusedWorkerOptions,
} from '../workbench/runtime/host/services';
import {
  fusedHostPerformanceService,
  loggedStartupFailures,
  startStartupSpan,
  writeFusedLog,
  type FusedStartupKind,
  type FusedStartupOutcome,
  type IFusedBootCompletion,
  type IFusedObservation,
  type IFusedStartupSample,
} from '../workbench/runtime/observability';
import {
  fusedDebugService,
  fusedSimulationService,
  type FusedSimulationPacing,
  type IFusedDebugService,
  type IFusedDeviceStateImage,
  type IFusedModelEventWire,
  type IFusedSessionState,
  type IFusedSimulationService,
} from '../workbench/runtime/protocol';
import {
  FusedBridgeError,
  mapWireFailure,
  messageOf,
  transferDebugResult,
  transferDeviceState,
} from '../workbench/runtime/wire';
import type { Scene3DRun } from './types';

export interface Scene3DElectricalWorkerFactories {
  createSimulationWorker(options?: IFusedWorkerOptions): IFusedWorker;
}

export interface Scene3DElectricalControllerOptions {
  readonly registry: DeviceRegistry;
  readonly container?: HTMLElement;
  readonly step?: TimePs;
  readonly simulationPacing?: FusedSimulationPacing;
  readonly wasmShards?: boolean;
  readonly deviceStateProvider?: IDeviceStateProvider;
  readonly resolveResource?: ResourceResolver;
  readonly readDisk?: DiskReader;
  readonly writeDisk?: DiskWriter;
  readonly programs?: ProgramSources;
  readonly observability?: import('../workbench/runtime/observability').IFusedObservabilityOptions;
  readonly resolveMaxVirtualTimePs?: (document: Scene3DDocument) => Promise<TimePs | undefined>;
  readonly onTimeLimitReached?: (event: {
    readonly nowPs: TimePs;
    readonly maxVirtualTimePs: TimePs;
  }) => void;
  readonly onDiagnostic?: (diagnostic: RuntimeDiagnostic) => void;
  readonly workers?: Scene3DElectricalWorkerFactories;
}

export interface Scene3DElectricalController {
  warmup(
    document: Scene3DDocument,
    placements: ReadonlyMap<string, View3DPlacement>,
  ): Promise<void>;
  cancelWarmup(): void;
  startRun(
    document: Scene3DDocument,
    placements: ReadonlyMap<string, View3DPlacement>,
    manifests: ReadonlyMap<string, UnifiedDeviceManifest>,
    requestedAt?: number,
  ): Promise<Scene3DRun>;
  dispose(): Promise<void>;
}

const DEFAULT_STEP_PS = timePs(10_000_000);
const WARMUP_CANCEL_GRACE_MS = 250;

let nextSession = 0;
let nextRun = 0;

interface WorkerConnection {
  readonly worker: IFusedWorker;
  readonly rpc: RpcEndpoint;
  readonly simulation: RpcProxy<IFusedSimulationService>;
  readonly debug: RpcProxy<IFusedDebugService>;
  dispose(reason: string): Promise<void>;
}

interface StartupAttempt {
  readonly context: IFusedObservation;
  readonly end: () => number;
  reportedError: boolean;
}

function copyStateImage(image: IFusedDeviceStateImage): IFusedDeviceStateImage {
  return image.image === undefined ? image : { ...image, image: image.image.slice() };
}

export function createScene3DElectricalController(
  options: Scene3DElectricalControllerOptions,
): Scene3DElectricalController {
  const step = options.step ?? DEFAULT_STEP_PS;
  const observer = options.observability;
  let connectionPromise: Promise<WorkerConnection> | undefined;
  let currentConnection: WorkerConnection | undefined;
  let warmupInFlight: Promise<void> | undefined;
  let preparation = 0;
  let sessionId: string | undefined;
  let runId: string | undefined;
  let startup: StartupAttempt | undefined;
  let activeRunToken: object | undefined;
  let activeStatus: IFusedSessionState['status'] = 'idle';
  let activeDiagnosticListener: ((entry: RuntimeDiagnostic) => void) | undefined;
  let activeStateListener:
    ((next: IFusedSessionState, boot?: IFusedBootCompletion) => void) | undefined;
  let activeModelEventListener: ((event: IFusedModelEventWire) => void) | undefined;
  let activeDebugTargetsListener: ((targets: readonly DebugTargetDescriptor[]) => void) | undefined;
  let activeDebugStopListener: ((event: DebugStopEvent) => void) | undefined;
  let activeDebugContinueListener: ((event: DebugContinueEvent) => void) | undefined;
  let disposed = false;

  function ids() {
    return {
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(runId === undefined ? {} : { runId }),
    };
  }

  function recordSample(sample: IFusedStartupSample): void {
    if (observer?.performance !== true) return;
    try {
      observer.onSample?.(sample);
    } catch (cause) {
      console.error('[mica] Workbench performance sink failed', cause);
    }
  }

  function observation(): IFusedObservation | undefined {
    if (observer === undefined) return undefined;
    return (
      startup?.context ?? {
        debug: observer.logLevel === 'debug',
        performance: observer.performance === true,
      }
    );
  }

  function beginStartup(kind: FusedStartupKind, requestedAt?: number): StartupAttempt | undefined {
    if (observer === undefined) return undefined;
    finishStartup('cancelled');
    if (kind !== 'resume' || sessionId === undefined) sessionId = `s${++nextSession}`;
    runId = `r${++nextRun}`;
    const context: IFusedObservation = {
      debug: observer.logLevel === 'debug',
      performance: observer.performance === true,
      runId,
      sessionId,
      kind,
    };
    startup = {
      context,
      end: startStartupSpan('workbench-startup', context.performance, requestedAt),
      reportedError: false,
    };
    writeFusedLog(observer, 'workbench', {
      ...ids(),
      level: 'info',
      scope: 'startup',
      code: 'runtime/start-requested',
      message: 'Simulation start requested',
      fields: { kind },
      data: [],
    });
    return startup;
  }

  function finishStartup(
    outcome: FusedStartupOutcome,
    cause?: unknown,
    warmupProgress?: IFusedBootCompletion['warmup'],
  ): void {
    if (startup === undefined) return;
    const { context, end, reportedError } = startup;
    const fields = ids();
    startup = undefined;
    const durationMs = end();
    recordSample({
      ...fields,
      phase: 'workbench-startup',
      outcome,
      durationMs,
      ...(context.kind === undefined ? {} : { kind: context.kind }),
      ...(warmupProgress === undefined ? {} : { warmup: warmupProgress }),
    });
    if (outcome === 'cancelled') {
      writeFusedLog(observer, 'workbench', {
        ...fields,
        level: 'info',
        scope: 'startup',
        code: 'runtime/start-cancelled',
        message: 'Simulation start cancelled',
        fields: { durationMs },
        data: [],
      });
    }
    if (outcome === 'failure' && cause !== undefined) {
      if (!reportedError) {
        writeFusedLog(observer, 'workbench', {
          ...fields,
          level: 'error',
          scope: 'startup',
          code: cause instanceof FusedBridgeError ? cause.code : 'runtime/start-failed',
          message: messageOf(cause),
          data: [],
        });
      }
      if (observer?.onLog !== undefined && typeof cause === 'object' && cause !== null) {
        loggedStartupFailures.add(cause);
      }
    }
  }

  function report(entry: RuntimeDiagnostic): void {
    if (startup !== undefined) {
      startup.reportedError = true;
      writeFusedLog(observer, 'workbench', {
        ...ids(),
        level: 'error',
        scope: 'startup',
        code: entry.code,
        message: entry.message,
        ...(entry.instanceId === undefined ? {} : { instanceId: entry.instanceId }),
        data: [],
      });
    }
    options.onDiagnostic?.(entry);
  }

  async function createConnection(): Promise<WorkerConnection> {
    const workerOptions = options.container === undefined ? {} : { container: options.container };
    const worker =
      options.workers !== undefined
        ? options.workers.createSimulationWorker(workerOptions)
        : await createDefaultWorker(workerOptions);
    const subscriptions: Array<() => void> = [];
    let rpc: RpcEndpoint | undefined;
    try {
      await worker.ready;
      if (disposed) {
        await worker.terminate('scene-3d electrical controller disposed');
        throw new Error('工作台已关闭');
      }
      const unsubErr = worker.onError?.(({ message }) => {
        report({ code: 'runtime/guest-error', message });
      });
      if (unsubErr !== undefined) subscriptions.push(unsubErr);

      const channel = new MessageChannel();
      // Display-less mode: pass only the RPC port so guest modelChannel stays disabled.
      worker.postMessage(null, [channel.port2]);
      rpc = createRpc(channel.port1);
      registerSimulationHostServices(rpc, {
        registry: options.registry,
        ...(options.resolveResource === undefined
          ? {}
          : { resolveResource: options.resolveResource }),
        ...(options.readDisk === undefined ? {} : { readDisk: options.readDisk }),
        ...(options.writeDisk === undefined ? {} : { writeDisk: options.writeDisk }),
        ...(options.programs === undefined ? {} : { programs: options.programs }),
      });
      rpc.register(loggerService, {
        write: (record) => writeFusedLog(observer, 'simulation', record),
      });
      rpc.register(fusedHostPerformanceService, {
        record: (sample) => recordSample(sample),
      });
      rpc.onDidClose(() => {
        if (currentConnection?.rpc === rpc) {
          currentConnection = undefined;
          connectionPromise = undefined;
        }
      });

      const simulation = rpc.getProxy(fusedSimulationService, {
        transfer: transferDeviceState,
      });
      const debug = rpc.getProxy(fusedDebugService, {
        transfer: transferDebugResult,
      });
      subscriptions.push(
        simulation.onDidReportDiagnostic((entry) => {
          activeDiagnosticListener?.(entry);
          report(entry);
        }),
        simulation.onDidChangeState((next, boot) => {
          activeStatus = next.status;
          if (boot !== undefined && startup?.context.runId === boot.runId) {
            finishStartup(boot.outcome, undefined, boot.warmup);
          }
          activeStateListener?.(next, boot);
        }),
        simulation.onDidModelEvent((event) => {
          activeModelEventListener?.(event);
        }),
        debug.onDidChangeTargets((targets) => {
          activeDebugTargetsListener?.(targets);
        }),
        debug.onDidStop((event) => {
          activeDebugStopListener?.(event);
        }),
        debug.onDidContinue((event) => {
          activeDebugContinueListener?.(event);
        }),
      );

      const ownedRpc = rpc;
      let connDisposal: Promise<void> | undefined;
      const conn: WorkerConnection = {
        worker,
        rpc: ownedRpc,
        simulation,
        debug,
        dispose(reason: string) {
          return (connDisposal ??= (async () => {
            for (const stop of subscriptions.splice(0)) {
              try {
                stop();
              } catch {
                // Endpoint may already be closed.
              }
            }
            ownedRpc.dispose();
            await worker.terminate(reason);
          })());
        },
      };
      currentConnection = conn;
      return conn;
    } catch (cause) {
      for (const stop of subscriptions.splice(0)) {
        try {
          stop();
        } catch {
          // Endpoint may already be closed.
        }
      }
      rpc?.dispose();
      await worker.terminate('scene-3d simulation worker failed to start').catch(() => undefined);
      throw cause;
    }
  }

  async function ensureConnection(): Promise<WorkerConnection> {
    if (disposed) throw new Error('工作台已关闭');
    if (currentConnection !== undefined) return currentConnection;
    if (connectionPromise === undefined) {
      connectionPromise = createConnection().catch((cause) => {
        connectionPromise = undefined;
        throw cause;
      });
    }
    return connectionPromise;
  }

  async function resetWorker(reason: string): Promise<void> {
    const conn = currentConnection;
    const pending = connectionPromise;
    currentConnection = undefined;
    connectionPromise = undefined;
    if (conn !== undefined) {
      await conn.dispose(reason).catch(() => undefined);
    } else if (pending !== undefined) {
      const resolved = await pending.catch(() => undefined);
      await resolved?.dispose(reason).catch(() => undefined);
    }
  }

  async function settleWarmupForRun(): Promise<void> {
    const active = warmupInFlight;
    if (active === undefined) return;
    cancelWarmup();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race([
      active.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), WARMUP_CANCEL_GRACE_MS);
      }),
    ]);
    clearTimeout(timer);
    if (!settled) {
      await resetWorker('warmup cancel timed out');
    }
  }

  return {
    async warmup(document, placements) {
      if (disposed || activeRunToken !== undefined) return;
      const assembled = assembleScene3DElectrical(document, placements);
      if (!assembled.ok) return;
      const conn = await ensureConnection();
      if (disposed || activeRunToken !== undefined) return;
      const context = observation();
      const pending = mapWireFailure(() =>
        conn.simulation.warmup({
          document: assembled.document,
          step,
          ...(context === undefined ? {} : { observation: context }),
          ...(options.wasmShards === undefined ? {} : { wasmShards: options.wasmShards }),
        }),
      )
        .catch(() => undefined)
        .finally(() => {
          if (warmupInFlight === pending) warmupInFlight = undefined;
        });
      warmupInFlight = pending;
      await pending;
    },

    cancelWarmup,

    async startRun(document, placements, manifests, requestedAt) {
      if (disposed) throw new Error('工作台已关闭');
      await settleWarmupForRun();
      if (disposed) throw new Error('工作台已关闭');

      const assembled = assembleScene3DElectrical(document, placements);
      if (!assembled.ok) {
        throw new Error(
          assembled.diagnostics.map(({ pointer, message }) => `${pointer}: ${message}`).join('\n'),
        );
      }

      const maxVirtualTimePs =
        options.resolveMaxVirtualTimePs !== undefined
          ? await options.resolveMaxVirtualTimePs(document)
          : undefined;
      if (maxVirtualTimePs !== undefined) timePs(maxVirtualTimePs);

      const attempt = ++preparation;
      const startupAttempt = beginStartup('start', requestedAt);
      const runToken = {};
      const conn = await ensureConnection();

      const deviceState =
        options.deviceStateProvider === undefined
          ? undefined
          : createDeviceState(options.deviceStateProvider, document, report);
      let rollbackState: (() => void) | undefined;
      let runDisposed = false;

      const simTimeEmitter = new Emitter<TimePs>();
      const limitEmitter = new Emitter<{
        readonly nowPs: TimePs;
        readonly maxVirtualTimePs: TimePs;
      }>();
      let reachedLimit: { readonly nowPs: TimePs; readonly maxVirtualTimePs: TimePs } | undefined;
      let activated = false;
      const bufferedEvents: IFusedModelEventWire[] = [];
      const modelEventListeners = new Set<(event: IFusedModelEventWire) => void>();

      const modelRouter = createHostModelRouter({
        call: (instanceId, method, params) => conn.simulation.call(instanceId, method, params),
        onDidModelEvent(listener) {
          modelEventListeners.add(listener);
          return () => {
            modelEventListeners.delete(listener);
          };
        },
      });

      const models = new Map<string, ReturnType<typeof modelRouter.client>>();
      for (const instance of document.instances) {
        const manifest = manifests.get(instance.id);
        models.set(
          instance.id,
          modelRouter.client({
            instanceId: instance.id,
            methods: Object.keys(manifest?.model?.methods ?? {}),
            events: Object.keys(manifest?.model?.events ?? {}),
          }),
        );
      }

      function emitTimeLimit(nowPs: TimePs, limitPs: TimePs): void {
        if (reachedLimit !== undefined) return;
        reachedLimit = { nowPs, maxVirtualTimePs: limitPs };
        limitEmitter.fire(reachedLimit);
        options.onTimeLimitReached?.(reachedLimit);
      }

      let currentDebugTargets: readonly DebugTargetDescriptor[] = [];
      const debugTargetsEmitter = new Emitter<readonly DebugTargetDescriptor[]>();
      const debugStopEmitter = new Emitter<DebugStopEvent>();
      const debugContinueEmitter = new Emitter<DebugContinueEvent>();

      try {
        if (options.writeDisk !== undefined) {
          await mapWireFailure(() => conn.simulation.dispose());
        }
        if (options.programs?.projects?.onDidChange === undefined) {
          await mapWireFailure(() => conn.simulation.invalidatePrograms());
        }

        const boot = await deviceState?.read();
        const context = observation();
        const described = await mapWireFailure(() =>
          conn.simulation.prepare({
            document: assembled.document,
            mode: 'run',
            includePresentations: false,
            preparationId: attempt,
            ...(context === undefined ? {} : { observation: context }),
            ...(boot === undefined ? {} : { deviceState: boot.requests.map(copyStateImage) }),
          }),
        );

        if (boot !== undefined && deviceState !== undefined) {
          rollbackState = deviceState.activate(attempt, boot.slots, described.deviceState ?? []);
        }

        activeRunToken = runToken;
        activeModelEventListener = (event) => {
          if (activeRunToken !== runToken || runDisposed) return;
          deviceState?.event(event);
          if (!activated) {
            bufferedEvents.push(event);
            return;
          }
          for (const listener of [...modelEventListeners]) {
            listener(event);
          }
        };
        activeStateListener = (next) => {
          if (activeRunToken !== runToken || runDisposed) return;
          simTimeEmitter.fire(next.simTime);
          if (
            next.status === 'paused' &&
            maxVirtualTimePs !== undefined &&
            next.simTime === maxVirtualTimePs
          ) {
            emitTimeLimit(next.simTime, maxVirtualTimePs);
          }
        };

        activeDebugTargetsListener = (targets) => {
          if (activeRunToken !== runToken || runDisposed) return;
          currentDebugTargets = targets;
          debugTargetsEmitter.fire(targets);
        };
        activeDebugStopListener = (event) => {
          if (activeRunToken !== runToken || runDisposed) return;
          debugStopEmitter.fire(event);
        };
        activeDebugContinueListener = (event) => {
          if (activeRunToken !== runToken || runDisposed) return;
          debugContinueEmitter.fire(event);
        };

        const loaded = await mapWireFailure(() =>
          conn.simulation.load({
            document: assembled.document,
            step,
            maxVirtualTimePs,
            preparationId: attempt,
            writableDisks: options.writeDisk !== undefined,
            ...(context === undefined ? {} : { observation: context }),
            ...(boot === undefined
              ? {}
              : {
                  deviceState: boot.requests.map(copyStateImage),
                  stateGeneration: attempt,
                }),
            ...(options.simulationPacing === undefined
              ? {}
              : { simulationPacing: options.simulationPacing }),
            ...(options.wasmShards === undefined ? {} : { wasmShards: options.wasmShards }),
          }),
        );
        activeStatus = loaded.status;
      } catch (cause) {
        if (activeRunToken === runToken) {
          activeRunToken = undefined;
          activeModelEventListener = undefined;
          activeStateListener = undefined;
          activeDebugTargetsListener = undefined;
          activeDebugStopListener = undefined;
          activeDebugContinueListener = undefined;
        }
        rollbackState?.();
        deviceState?.dispose();
        modelRouter.dispose();
        simTimeEmitter.dispose();
        limitEmitter.dispose();
        debugTargetsEmitter.dispose();
        debugStopEmitter.dispose();
        debugContinueEmitter.dispose();
        if (startup === startupAttempt) finishStartup('failure', cause);
        throw cause;
      }

      const callDebug = <T>(call: () => Promise<T>): Promise<T> => {
        if (disposed || runDisposed || activeRunToken !== runToken) {
          return Promise.reject(
            new FusedBridgeError('debug/disconnected', 'The Scene3D electrical run is disposed.'),
          );
        }
        return mapWireFailure(call);
      };

      const runDebugService: IWorkbenchDebugService = Object.freeze<IWorkbenchDebugService>({
        getTargets: () =>
          disposed || runDisposed || activeRunToken !== runToken ? [] : currentDebugTargets,
        onDidChangeTargets: debugTargetsEmitter.event,
        onDidStop: debugStopEmitter.event,
        onDidContinue: debugContinueEmitter.event,
        setBreakpoints: (instanceId, breakpoints) =>
          callDebug(() => conn.debug.setBreakpoints(instanceId, breakpoints)),
        setExceptionBreakpoints: (instanceId, filters) =>
          callDebug(() => conn.debug.setExceptionBreakpoints(instanceId, filters)),
        pause: (instanceId) => callDebug(() => conn.debug.pause(instanceId)),
        continue: (instanceId) => callDebug(() => conn.debug.continue(instanceId)),
        stepInstruction: (instanceId, stepOptions) =>
          callDebug(() => conn.debug.stepInstruction(instanceId, stepOptions)),
        reset: (instanceId, resetOptions) =>
          callDebug(() => conn.debug.reset(instanceId, resetOptions)),
        getExecutionState: (instanceId) =>
          callDebug(() => conn.debug.getExecutionState(instanceId)),
        readRegisters: (instanceId, groupId) =>
          callDebug(() => conn.debug.readRegisters(instanceId, groupId)),
        readMemory: (instanceId, addressSpace, address, length) =>
          callDebug(() => conn.debug.readMemory(instanceId, addressSpace, address, length)),
        disassemble: (instanceId, address, count) =>
          callDebug(() => conn.debug.disassemble(instanceId, address, count)),
      });

      let activationPromise: Promise<void> | undefined;
      let runDisposal: Promise<void> | undefined;

      const checkpointDeviceState = async () => {
        if (deviceState === undefined) return;
        await deviceState.checkpoint(
          activeStatus === 'faulted'
            ? undefined
            : (id, method) => mapWireFailure(() => conn.simulation.call(id, method, null)),
        );
      };

      return {
        getModel: (instanceId) => models.get(instanceId),
        debug: runDebugService,
        maxVirtualTimePs,
        onDidChangeSimTime: simTimeEmitter.event,
        onDidReachTimeLimit(listener, thisArgs, disposables) {
          const sub = limitEmitter.event(listener, thisArgs, disposables);
          if (!runDisposed && reachedLimit !== undefined) listener.call(thisArgs, reachedLimit);
          return sub;
        },
        activate() {
          if (runDisposed) return Promise.resolve();
          return (activationPromise ??= (async () => {
            activated = true;
            for (const event of bufferedEvents.splice(0)) {
              for (const listener of [...modelEventListeners]) {
                listener(event);
              }
            }
            if (maxVirtualTimePs === 0) {
              emitTimeLimit(timePs(0), timePs(0));
              finishStartup('success');
              return;
            }
            const context = observation();
            await mapWireFailure(() => conn.simulation.resume(context));
          })());
        },
        async pause() {
          if (runDisposed) return;
          await mapWireFailure(() => conn.simulation.pause());
          await checkpointDeviceState();
        },
        async resume() {
          if (runDisposed || reachedLimit !== undefined) return;
          const attemptResume = beginStartup('resume');
          try {
            await mapWireFailure(() => conn.simulation.resume(attemptResume?.context));
          } catch (cause) {
            if (startup === attemptResume) finishStartup('failure', cause);
            throw cause;
          }
        },
        async step(steps = 1) {
          if (runDisposed || reachedLimit !== undefined) return;
          const count = Math.max(1, Math.trunc(steps));
          await mapWireFailure(() => conn.simulation.pause());
          for (let index = 0; index < count; index++) {
            if (runDisposed || reachedLimit !== undefined) break;
            const next = await mapWireFailure(() => conn.simulation.step());
            activeStatus = next.status;
            simTimeEmitter.fire(next.simTime);
            if (maxVirtualTimePs !== undefined && next.simTime >= maxVirtualTimePs) {
              emitTimeLimit(next.simTime, maxVirtualTimePs);
              break;
            }
          }
        },
        setTimeScale(scale: number) {
          if (runDisposed) return;
          void conn.simulation.setTimeScale(scale);
        },
        async reset() {
          if (runDisposed) return;
          await mapWireFailure(() => conn.simulation.pause());
          await checkpointDeviceState();
          reachedLimit = undefined;
          const attemptReset = beginStartup('restart');
          try {
            await mapWireFailure(() => conn.simulation.reset());
            if (maxVirtualTimePs === 0) {
              emitTimeLimit(timePs(0), timePs(0));
              finishStartup('success');
              return;
            }
            await mapWireFailure(() => conn.simulation.resume(attemptReset?.context));
          } catch (cause) {
            if (startup === attemptReset) finishStartup('failure', cause);
            throw cause;
          }
        },
        dispose() {
          return (runDisposal ??= (async () => {
            if (runDisposed) return;
            runDisposed = true;
            if (startup === startupAttempt) finishStartup('cancelled');
            if (activeRunToken === runToken) {
              activeRunToken = undefined;
              activeModelEventListener = undefined;
              activeStateListener = undefined;
              activeDiagnosticListener = undefined;
              activeDebugTargetsListener = undefined;
              activeDebugStopListener = undefined;
              activeDebugContinueListener = undefined;
            }
            if (currentDebugTargets.length > 0) {
              currentDebugTargets = [];
              debugTargetsEmitter.fire([]);
            }
            try {
              if (deviceState !== undefined) {
                await mapWireFailure(() => conn.simulation.pause()).catch(() => undefined);
                await checkpointDeviceState().catch(() => undefined);
              }
              await mapWireFailure(() => conn.simulation.dispose()).catch(() => undefined);
            } finally {
              deviceState?.dispose();
              modelRouter.dispose();
              simTimeEmitter.dispose();
              limitEmitter.dispose();
              debugTargetsEmitter.dispose();
              debugStopEmitter.dispose();
              debugContinueEmitter.dispose();
            }
          })());
        },
      };
    },

    async dispose() {
      if (disposed) return;
      disposed = true;
      cancelWarmup();
      activeRunToken = undefined;
      activeModelEventListener = undefined;
      activeStateListener = undefined;
      activeDiagnosticListener = undefined;
      activeDebugTargetsListener = undefined;
      activeDebugStopListener = undefined;
      activeDebugContinueListener = undefined;
      finishStartup('cancelled');
      await resetWorker('scene-3d electrical controller disposed');
    },
  };

  function cancelWarmup(): void {
    if (disposed || currentConnection === undefined) return;
    void currentConnection.simulation.cancelWarmup().catch(() => undefined);
  }
}

async function createDefaultWorker(options?: IFusedWorkerOptions): Promise<IFusedWorker> {
  const { createSimulationSandboxWorker } = await import('../workbench/runtime/simulation-worker');
  return createSimulationSandboxWorker(options);
}
