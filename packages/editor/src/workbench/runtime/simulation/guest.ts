/**
 * Simulation guest of the fused editor runtime (RFC 0025).
 *
 * The guest owns the production headless runtime: the document snapshot, the verified package bytes,
 * the models and the electrical solve. The editor keeps no model code on its own thread; it reaches
 * this guest through typed RPC and receives model events, state changes and diagnostics as events.
 *
 * Package bytes, host resources and firmware artifacts are pulled from host services registered on
 * the same RPC endpoint, so verification, preparation and model execution all happen here.
 */
import { timePs, toTimePs } from '@mica-js/core';
import type { TimePs } from '@mica-js/core';
import { Emitter } from '@mica-js/core/lifecycle';
import { loggerService } from '@mica-js/core/logging';
import type { LogRecord } from '@mica-js/core/logging';
import type { Disposable } from '@mica-js/core/lifecycle';
import { createRpc } from '@mica-js/core/rpc';
import type { RpcEndpoint } from '@mica-js/core/rpc';
import { parseFusedDocument, parseGeometry2D, parseStrictJson } from '@mica-js/document/fused';
import type {
  DeviceLock,
  DevicePropertyDescriptor,
  DeviceRegistry,
  FusedDocument,
  FusedInstance,
  PackageFiles,
  Value,
} from '@mica-js/document/fused';
import {
  createHeadlessRuntime,
  FusedPreparationError,
  openDevicePackage,
  PreparationError,
  resolveInstanceProperties,
} from '@mica-js/sdk/fused';
import type {
  DebugExecutionState,
  DebugStepOptions,
  DebugStepResult,
  DebugStopEvent,
  DebugTargetDescriptor,
  DisassembledInstruction,
  DiskReader,
  MachineBreakpoint,
  ProgramSources,
  ProgramArtifact,
  ProgramFile,
  HeadlessRuntime,
  ResourceResolver,
  RuntimeDiagnostic,
  RuntimeModelEvent,
  VerifiedPackage,
} from '@mica-js/sdk/fused';
import {
  FUSED_PLACEMENT_PREVIEW_ID,
  fusedDebugService,
  fusedHostResourceService,
  fusedSimulationService,
} from '../protocol';
import type {
  FusedSimulationPacing,
  IFusedInstancePresentation,
  IFusedLoadRequest,
  IFusedModelEventWire,
  IFusedPrepareRequest,
  IFusedPrepareResult,
  IFusedSessionState,
  IFusedWarmupRequest,
} from '../protocol';
import { decodeSource, importCode, presentationProps } from '../values';
import {
  FusedBridgeError,
  messageOf,
  toWireFailure,
  transferDebugResult,
  transferPresentationBytes,
} from '../wire';
import { createHostPackageGateway, packageLockKey } from '../packages';
import { startSimulationModelChannel } from './model-channel';
import type { IFusedSimulationModelChannel } from './model-channel';
import { fusedHostPerformanceService, startStartupSpan } from '../observability';
import type {
  FusedStartupOutcome,
  FusedWarmupProgress,
  IFusedBootCompletion,
  IFusedObservation,
  IFusedStartupSample,
} from '../observability';

/** Replaceable guest dependencies, so the runtime can be exercised outside a browser worker. */
export interface IFusedSimulationGuestOptions {
  /** Creates the endpoint over the startup port; tests inject a fake. */
  readonly createEndpoint?: (port: MessagePort) => RpcEndpoint;
  /**
   * Startup ports after the RPC port. The first one is the model lane (RFC 0025), the display guest
   * holds the other end of the same channel.
   */
  readonly ports?: readonly MessagePort[];
  /** Evaluates one verified package module; defaults to a blob URL plus dynamic `import()`. */
  readonly importModule?: (code: string) => Promise<unknown>;
}

/** Guest runtime plus the RPC endpoint that serves it. */
export interface IFusedSimulationGuest {
  readonly rpc: RpcEndpoint;
  dispose(): Promise<void>;
}

const IDLE: IFusedSessionState = Object.freeze({ status: 'idle', simTime: timePs(0) });
const PS_PER_MS = toTimePs(1, 'ms');
const SLICE_MS = 4;
const MAX_CATCH_UP_MS = 50;
const MAX_STEPS_PER_SLICE = 2_048;
/**
 * 首个固定步要把整段启动路径翻译成 JS，可能要数秒。长步长的首步被切成这么多份，
 * 每份之间回到事件循环：宿主可以在启动期间停止，界面也能报告进度。
 */
const BOOT_SLICES = 16;
/** 低于这个步长时首步覆盖的代码太少，切片只增加开销。 */
const BOOT_SLICE_MIN_STEP = toTimePs(1, 'ms');
/** 预热同样切片，好让真实的准备与装载插进来并立即取消它。 */
const WARMUP_SLICES = 8;
/** 单次后台预热的墙钟上限；超出则放弃本次预热，避免异常文档长期占用仿真线程。 */
const MAX_WARMUP_MS = 30_000;
/** 单次预热切片的仿真时长上限，避免长步长（如 10 ms）下单片过重、无法及时让出或中断。 */
const WARMUP_MAX_SLICE_PS = toTimePs(250, 'us');

interface ContinuousRun {
  wallStartMs: number;
  simStartPs: TimePs;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Resolves the boot yield in flight, so a stop during boot does not wait for the timer. */
  waiting: (() => void) | undefined;
  finishBoot: ((outcome: FusedStartupOutcome) => IFusedBootCompletion | undefined) | undefined;
}

interface Session {
  readonly runtime: HeadlessRuntime;
  readonly maxVirtualTimePs: TimePs | undefined;
  readonly subscriptions: Disposable[];
  readonly step: TimePs;
  readonly pacing: FusedSimulationPacing;
  timeScale: number;
  warmup: FusedWarmupProgress;
  run: ContinuousRun | undefined;
  lastStop: DebugStopEvent | undefined;
  stepInFlight: boolean;
}

/** Starts the simulation guest on the startup port of a sandbox worker. */
export function startFusedSimulationGuest(
  port: MessagePort,
  options: IFusedSimulationGuestOptions = {},
): IFusedSimulationGuest {
  const endpoint = (options.createEndpoint ?? createRpc)(port);
  const importModule = options.importModule ?? importCode;
  const packages = createHostPackageGateway(endpoint);
  const logger = endpoint.getProxy(loggerService);
  const performanceSink = endpoint.getProxy(fusedHostPerformanceService);
  function log(context: IFusedObservation, record: Omit<LogRecord, 'data'>): void {
    void logger.write({ ...observationIds(context), ...record, data: [] }).catch(() => undefined);
  }
  function sample(context: IFusedObservation, value: IFusedStartupSample): void {
    if (context.performance)
      void performanceSink.record({ ...observationIds(context), ...value }).catch(() => undefined);
  }
  /** 已校验的器件包与已求值的模块都按发布身份缓存：同一 realm 里的下一次 load 直接复用。 */
  const openedPackages = new Map<
    string,
    { pending: Promise<VerifiedPackage>; verified: boolean }
  >();
  const openedModules = new Map<string, Promise<unknown>>();

  /**
   * 校验并缓存一个发布。
   *
   * 校验结论只取决于宿主交来的字节，而宿主按发布身份缓存字节，所以同一 lock 在
   * 一个 realm 里只需要校验一次。
   */
  function openVerifiedPackage(
    lock: DeviceLock,
    context?: IFusedObservation,
  ): Promise<VerifiedPackage> {
    const key = packageLockKey(lock);
    const cached = openedPackages.get(key);
    const fields = { packageId: lock.id, version: lock.version };
    if (cached !== undefined) {
      if (context?.debug)
        log(context, {
          level: 'debug',
          scope: 'package',
          code: 'device/package-cache',
          message: 'Reusing device package',
          fields: { ...fields, cache: cached.verified ? 'hit' : 'in-flight' },
        });
      return cached.pending;
    }
    const end =
      context?.debug || context?.performance
        ? startStartupSpan('device-package', context.performance)
        : undefined;
    const pending = openDevicePackage(packages, lock);
    const entry = { pending, verified: false };
    openedPackages.set(key, entry);
    void pending.then(
      () => {
        entry.verified = true;
        if (context === undefined || end === undefined) return;
        const durationMs = end();
        if (context.debug)
          log(context, {
            level: 'debug',
            scope: 'package',
            code: 'device/package-loaded',
            message: 'Device package opened and verified',
            fields: { ...fields, durationMs },
          });
        sample(context, { phase: 'device-package', outcome: 'success', durationMs, ...fields });
      },
      () => {
        if (openedPackages.get(key) === entry) openedPackages.delete(key);
        if (context !== undefined && end !== undefined)
          sample(context, {
            phase: 'device-package',
            outcome: 'failure',
            durationMs: end(),
            ...fields,
          });
      },
    );
    return pending;
  }

  /** 校验接口原样交给运行时，避免它把同一份发布再校验一遍。 */
  function verifiedRegistry(context: IFusedObservation | undefined): DeviceRegistry {
    return { open: (lock) => openVerifiedPackage(lock, context).then((entry) => entry.source) };
  }
  const resources = createResourceGateway(endpoint);
  let diskPreparation: { id: number; readDisk: DiskReader } | undefined;
  const diagnostics = new Emitter<RuntimeDiagnostic>();
  const states = new Emitter<{
    state: IFusedSessionState;
    boot: IFusedBootCompletion | undefined;
  }>();
  const events = new Emitter<IFusedModelEventWire>();
  const debugTargets = new Emitter<readonly DebugTargetDescriptor[]>();
  const debugStop = new Emitter<DebugStopEvent>();
  const debugContinue = new Emitter<{ readonly simTime: TimePs }>();
  const inFlightDebug = new Set<(error: Error) => void>();
  const modelPort = options.ports?.[0];
  const modelChannel: IFusedSimulationModelChannel | undefined =
    modelPort === undefined
      ? undefined
      : startSimulationModelChannel(modelPort, {
          call: (instanceId, method, params) => callModel(instanceId, method, params),
        });

  let state: IFusedSessionState = IDLE;
  let preparedDocument: FusedDocument | undefined;
  let session: Session | undefined;
  /** Identity of the live session, so events of a discarded candidate never reach a listener. */
  let sessionToken: object | undefined;
  /** Incremented by every session transition, so late results of a replaced session are dropped. */
  let sequence = 0;
  /** 递增即取消正在进行的预热；真实的准备与装载都会取消它。 */
  let warmupGeneration = 0;
  let warmupPending: Promise<void> | undefined;
  let warmupProgress: FusedWarmupProgress = 'not-started';
  let closing = false;
  let disposal: Promise<void> | undefined;
  let releasing: Promise<void> | undefined;

  endpoint.register(
    fusedSimulationService,
    {
      prepare,
      describePlacement,
      load: observedLoad,
      warmup,
      cancelWarmup,
      step,
      resume,
      pause: () => pause(),
      setTimeScale,
      reset,
      dispose: releaseModels,
      invalidatePrograms: async (projectId, fingerprint) => {
        resources.invalidatePrograms(projectId, fingerprint);
      },
      call: (instanceId, method, params) => callModel(instanceId, method, params),
      getState: () => state,
      onDidChangeState(listener) {
        const subscription = states.event(({ state, boot }) => listener(state, boot));
        return () => subscription.dispose();
      },
      onDidReportDiagnostic(listener) {
        const subscription = diagnostics.event((value) => listener(value));
        return () => subscription.dispose();
      },
      onDidModelEvent(listener) {
        const subscription = events.event((value) => listener(value));
        return () => subscription.dispose();
      },
    },
    // Presentation byte and firmware snapshots are handed over, never cloned.
    { transfer: transferPresentationBytes },
  );

  endpoint.register(
    fusedDebugService,
    {
      getTargets: () =>
        closing || session === undefined ? [] : session.runtime.debug.getTargets(),
      setBreakpoints: (instanceId: string, breakpoints: readonly MachineBreakpoint[]) => {
        const target = requireDebugSession();
        if (target.runtime.getState().status === 'faulted') {
          throw toWireFailure(
            new FusedBridgeError(
              'debug/unavailable-state',
              'setBreakpoints is not allowed while faulted; call reset first.',
              { instanceId },
            ),
          );
        }
        return trackDebugCall(() => target.runtime.debug.setBreakpoints(instanceId, breakpoints));
      },
      setExceptionBreakpoints: (instanceId: string, filters: readonly string[]) => {
        const target = requireDebugSession();
        if (target.runtime.getState().status === 'faulted') {
          throw toWireFailure(
            new FusedBridgeError(
              'debug/unavailable-state',
              'setExceptionBreakpoints is not allowed while faulted; call reset first.',
              { instanceId },
            ),
          );
        }
        return trackDebugCall(() =>
          target.runtime.debug.setExceptionBreakpoints(instanceId, filters),
        );
      },
      pause: async (): Promise<DebugStopEvent> => {
        const target = requireDebugSession();
        const current = target.runtime.getState();
        if (current.status === 'faulted') {
          throw toWireFailure(
            new FusedBridgeError(
              'debug/unavailable-state',
              'pause is not allowed while faulted; call reset first.',
            ),
          );
        }
        if (target.run !== undefined) {
          const boot = stopRun(target, 'cancelled');
          const stop = await trackDebugCall(() => target.runtime.debug.pause());
          if (target.lastStop === undefined) {
            target.lastStop = stop;
            setState({ status: 'paused', simTime: stop.simTime }, boot);
            debugStop.fire(stop);
          } else {
            setState({ status: 'paused', simTime: target.lastStop.simTime }, boot);
          }
          return target.lastStop;
        }
        if (target.stepInFlight) {
          const stop = await trackDebugCall(() => target.runtime.debug.pause());
          return target.lastStop ?? stop;
        }
        if (target.lastStop === undefined) {
          target.lastStop = Object.freeze({ reason: 'pause', simTime: current.simTime });
        }
        return target.lastStop;
      },
      continue: async (): Promise<void> => {
        const target = requireDebugSession();
        const current = target.runtime.getState();
        if (current.status === 'faulted') {
          throw toWireFailure(
            new FusedBridgeError(
              'debug/unavailable-state',
              'continue is not allowed while faulted; call reset first.',
            ),
          );
        }
        if (target.stepInFlight) {
          throw toWireFailure(
            new FusedBridgeError(
              'debug/unavailable-state',
              'continue is not allowed while stepInstruction is in progress.',
            ),
          );
        }
        if (target.run !== undefined) {
          return;
        }
        await trackDebugCall(() => resume());
      },
      stepInstruction: async (
        instanceId: string,
        stepOptions?: DebugStepOptions,
      ): Promise<DebugStepResult> => {
        const target = requireDebugSession();
        if (
          target.run !== undefined ||
          target.stepInFlight ||
          target.runtime.getState().status !== 'paused'
        ) {
          throw toWireFailure(
            new FusedBridgeError(
              'debug/unavailable-state',
              'stepInstruction requires the paused state.',
              { instanceId },
            ),
          );
        }
        target.lastStop = undefined;
        target.stepInFlight = true;
        try {
          const result = await trackDebugCall(() =>
            target.runtime.debug.stepInstruction(instanceId, stepOptions),
          );
          if (result.outcome === 'waiting') {
            setState({ status: 'paused', simTime: result.simTime });
          }
          return result;
        } finally {
          target.stepInFlight = false;
        }
      },
      finishReset: async (halt: boolean): Promise<DebugStopEvent | undefined> => {
        const target = requireDebugSession();
        const simTime = target.runtime.getState().simTime;
        if (halt) {
          const stop: DebugStopEvent = Object.freeze({ reason: 'reset', simTime });
          target.lastStop = stop;
          setState({ status: 'paused', simTime });
          debugStop.fire(stop);
          return stop;
        }
        target.lastStop = undefined;
        return undefined;
      },
      getExecutionState: (instanceId: string): Promise<DebugExecutionState> => {
        const target = requireInspectSession(instanceId);
        return trackDebugCall(() => target.runtime.debug.getExecutionState(instanceId));
      },
      readRegisters: (
        instanceId: string,
        groupId?: string,
      ): Promise<Readonly<Record<string, number>>> => {
        const target = requireInspectSession(instanceId);
        return trackDebugCall(() => target.runtime.debug.readRegisters(instanceId, groupId));
      },
      readMemory: (
        instanceId: string,
        addressSpace: string,
        address: number,
        length: number,
      ): Promise<Uint8Array> => {
        const target = requireInspectSession(instanceId);
        return trackDebugCall(() =>
          target.runtime.debug.readMemory(instanceId, addressSpace, address, length),
        );
      },
      disassemble: (
        instanceId: string,
        address: number,
        count: number,
      ): Promise<readonly DisassembledInstruction[]> => {
        const target = requireInspectSession(instanceId);
        return trackDebugCall(() => target.runtime.debug.disassemble(instanceId, address, count));
      },
      onDidChangeTargets(listener) {
        const subscription = debugTargets.event((value) => listener(value));
        return () => subscription.dispose();
      },
      onDidStop(listener) {
        const subscription = debugStop.event((value) => listener(value));
        return () => subscription.dispose();
      },
      onDidContinue(listener) {
        const subscription = debugContinue.event((value) => listener(value));
        return () => subscription.dispose();
      },
    },
    { transfer: transferDebugResult },
  );

  return {
    rpc: endpoint,
    dispose,
  };

  function report(entry: RuntimeDiagnostic): void {
    diagnostics.fire(entry);
  }

  function setState(next: IFusedSessionState, boot?: IFusedBootCompletion): void {
    const maxVirtualTimePs = session?.maxVirtualTimePs;
    if (
      boot === undefined &&
      next.status === state.status &&
      next.simTime === state.simTime &&
      state.maxVirtualTimePs === maxVirtualTimePs
    )
      return;
    state = maxVirtualTimePs === undefined ? next : { ...next, maxVirtualTimePs };
    states.fire({ state, boot });
  }

  function assertOpen(): void {
    if (closing) {
      throw toWireFailure(
        new FusedBridgeError(
          'runtime/unavailable-state',
          'The fused simulation guest is disposed.',
        ),
      );
    }
  }

  function requireSession(operation: string): Session {
    assertOpen();
    if (session === undefined) {
      throw toWireFailure(
        new FusedBridgeError(
          'runtime/unavailable-state',
          `${operation} requires mounted models; prepare a run session first.`,
        ),
      );
    }
    return session;
  }

  function requireDebugSession(): Session {
    if (closing || session === undefined) {
      throw toWireFailure(
        new FusedBridgeError(
          'debug/disconnected',
          closing ? 'The fused simulation guest is disposed.' : 'No active run session is mounted.',
        ),
      );
    }
    return session;
  }

  function requireInspectSession(instanceId: string): Session {
    const target = requireDebugSession();
    if (target.run !== undefined || target.stepInFlight) {
      throw toWireFailure(
        new FusedBridgeError(
          'debug/unavailable-state',
          'Inspection requires the paused or faulted state.',
          { instanceId },
        ),
      );
    }
    return target;
  }

  function cancelInFlightDebug(message: string): void {
    const err = toWireFailure(new FusedBridgeError('debug/disconnected', message));
    for (const abort of [...inFlightDebug]) abort(err);
    inFlightDebug.clear();
  }

  function trackDebugCall<T>(run: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const abort = (err: Error): void => {
        if (settled) return;
        settled = true;
        inFlightDebug.delete(abort);
        reject(err);
      };
      inFlightDebug.add(abort);
      mapGuestCall(run).then(
        (value) => {
          if (settled) return;
          settled = true;
          inFlightDebug.delete(abort);
          resolve(value);
        },
        (cause: unknown) => {
          if (settled) return;
          settled = true;
          inFlightDebug.delete(abort);
          reject(cause);
        },
      );
    });
  }

  async function prepare(request: IFusedPrepareRequest): Promise<IFusedPrepareResult> {
    assertOpen();
    cancelWarmup();
    const document = parseFusedDocument(request.document);
    preparedDocument = document;
    const resolveResource = resources.createScopedResolver();
    const readDisk = resources.createScopedDiskReader();
    diskPreparation =
      request.mode === 'run' && request.preparationId !== undefined
        ? { id: request.preparationId, readDisk }
        : undefined;
    const problems: RuntimeDiagnostic[] = [];
    const instances: IFusedInstancePresentation[] = [];
    const stateImages = new Map(request.deviceState?.map((image) => [image.instanceId, image]));
    const includePresentations = request.includePresentations !== false;
    const deviceState: NonNullable<IFusedPrepareResult['deviceState']>[number][] = [];
    for (const [index, instance] of document.instances.entries()) {
      try {
        const stateImage = stateImages.get(instance.id);
        const described = await describeInstance(
          index,
          document,
          instance,
          stateImage,
          deviceState,
          request.observation,
          resolveResource,
          readDisk,
          includePresentations,
        );
        if (described !== undefined) instances.push(described);
      } catch (cause) {
        // A presentation-only failure drops the view of that instance; the models of a run session
        // and every other presentation keep going (RFC 0025 `runtime/presentation-failed`).
        if (cause instanceof FusedBridgeError && cause.code === 'runtime/presentation-failed') {
          report({ code: cause.code, message: cause.message, instanceId: instance.id });
          continue;
        }
        problems.push({
          code: 'runtime/prepare-failed',
          message: `${instance.id}: ${messageOf(cause)}`,
          instanceId: instance.id,
        });
      }
    }
    for (const problem of problems) report(problem);
    if (problems.length > 0) {
      throw toWireFailure(
        new FusedBridgeError(
          'runtime/prepare-failed',
          `${problems.length} instance(s) cannot join the 2D scene.`,
        ),
      );
    }
    return { instances, ...(request.deviceState === undefined ? {} : { deviceState }) };
  }

  async function describePlacement(
    lock: DeviceLock,
  ): Promise<IFusedInstancePresentation | undefined> {
    assertOpen();
    cancelWarmup();
    const document = preparedDocument;
    if (document === undefined) {
      throw toWireFailure(
        new FusedBridgeError(
          'runtime/unavailable-state',
          'A placement preview requires a prepared document.',
        ),
      );
    }
    const previewDocument: FusedDocument = {
      ...document,
      dependencies: {
        ...document.dependencies,
        [lock.id]: { version: lock.version, integrity: lock.integrity },
      },
    };
    const instance: FusedInstance = {
      id: FUSED_PLACEMENT_PREVIEW_ID,
      device: lock.id,
      placement: { x: 0, y: 0, rotation: 0 },
    };
    try {
      return await describeInstance(
        0,
        previewDocument,
        instance,
        undefined,
        [],
        undefined,
        resources.createScopedResolver(),
        resources.createScopedDiskReader(),
        true,
      );
    } catch (cause) {
      throw toWireFailure(cause);
    }
  }

  async function describeInstance(
    index: number,
    document: FusedDocument,
    instance: FusedInstance,
    stateImage: NonNullable<IFusedPrepareRequest['deviceState']>[number] | undefined,
    deviceState: NonNullable<IFusedPrepareResult['deviceState']>[number][],
    observation: IFusedObservation | undefined,
    resolveResource: ResourceResolver,
    readDisk: DiskReader,
    includePresentations: boolean,
  ): Promise<IFusedInstancePresentation | undefined> {
    const dependency = document.dependencies[instance.device];
    if (dependency === undefined) {
      throw new FusedBridgeError(
        'document/unlocked-device',
        `Instance "${instance.id}" uses the unlocked device "${instance.device}".`,
        { instanceId: instance.id },
      );
    }
    const lock: DeviceLock = {
      id: instance.device,
      version: dependency.version,
      integrity: dependency.integrity,
    };
    const verified = await openVerifiedPackage(lock, observation);
    const descriptors = verified.manifest.properties ?? {};
    let props: Readonly<Record<string, unknown>> | undefined;
    if (stateImage !== undefined) {
      const method = verified.manifest.model?.methods?.[stateImage.method];
      const event = verified.manifest.model?.events?.[stateImage.event];
      if (
        descriptors[stateImage.property]?.type !== 'binary' ||
        method === undefined ||
        !('type' in method.params) ||
        method.params.type !== 'null' ||
        !('type' in method.returns) ||
        method.returns.type !== 'binary' ||
        event === undefined ||
        !('type' in event) ||
        event.type !== 'binary'
      ) {
        throw new Error(`Invalid device state binding for "${instance.id}".`);
      }
      const override = stateImage.image;
      try {
        props = await resolvePresentationProps(
          verified,
          descriptors,
          instance,
          index,
          resolveResource,
          readDisk,
          override === undefined ? undefined : new Map([[stateImage.property, override]]),
        );
      } catch (cause) {
        throw new Error(
          `Could not resolve the state seed for "${instance.id}": ${messageOf(cause)}`,
          { cause },
        );
      }
      const value = props[stateImage.property] as {
        readonly length: number;
        slice(): Uint8Array;
      } | null;
      const image = value === null ? new Uint8Array(stateImage.byteLength) : value.slice();
      if (image.length !== stateImage.byteLength) {
        throw new Error(`Invalid device state image length for "${instance.id}".`);
      }
      deviceState.push({ instanceId: instance.id, image });
    }
    if (!includePresentations) return undefined;
    const view = verified.manifest.view2d;
    if (view === undefined) {
      report({
        code: 'view2d/unsupported',
        message: `${instance.device} declares no 2D geometry; "${instance.id}" stays out of the 2D scene.`,
        instanceId: instance.id,
      });
      return undefined;
    }
    const pins = Object.keys(verified.manifest.pins ?? {});
    const geometryValue =
      typeof view.geometry === 'string'
        ? parseStrictJson(decodeSource(await verified.read(view.geometry)))
        : view.geometry;
    return {
      instanceId: instance.id,
      device: instance.device,
      lock,
      geometry: parseGeometry2D(geometryValue, pins),
      view: view.entry,
      props: presentationProps(
        props ??
          (await resolvePresentationProps(
            verified,
            descriptors,
            instance,
            index,
            resolveResource,
            readDisk,
          )),
        descriptors,
      ),
      methods: Object.keys(verified.manifest.model?.methods ?? {}),
      events: Object.keys(verified.manifest.model?.events ?? {}),
    };
  }

  /**
   * Resolves the declared properties a presentation reads through the SDK, so the projection is the
   * same snapshot the model receives: manifest defaults, document overrides, package and host
   * resources, and a loaded firmware image.
   *
   * @throws {FusedBridgeError} `runtime/presentation-failed` naming every property that failed.
   */
  async function resolvePresentationProps(
    verified: VerifiedPackage,
    descriptors: Readonly<Record<string, DevicePropertyDescriptor>>,
    instance: FusedInstance,
    index: number,
    resolveResource: ResourceResolver,
    readDisk: DiskReader,
    binaryOverrides?: ReadonlyMap<string, Uint8Array>,
  ): Promise<Readonly<Record<string, unknown>>> {
    try {
      const resolution = await resolveInstanceProperties({
        instanceId: instance.id,
        package: verified,
        descriptors,
        overrides: instance.properties ?? {},
        ...(binaryOverrides === undefined ? {} : { binaryOverrides }),
        // The model IR adds nothing to `props`: an empty map keeps this resolution identical to the
        // one the runtime performs while it builds the board, so edit mode needs no model module.
        irProperties: new Map<string, never>(),
        pointer: ['instances', String(index), 'properties'],
        resolveResource,
        readDisk,
        programs: resources.programs,
      });
      return resolution.props;
    } catch (cause) {
      throw new FusedBridgeError(
        'runtime/presentation-failed',
        `Presentation properties of "${instance.id}" cannot be resolved: ${describeProblems(
          cause,
          descriptors,
        )}`,
        { instanceId: instance.id },
      );
    }
  }

  /**
   * 在空闲时段先把启动路径翻译好。
   *
   * 首个固定步的翻译是廉价的生成代码 + 昂贵的 IR 处理，且生成的代码在同一 realm 内跨
   * JIT 注册复用；这里用一个临时会话把这段翻译做掉就释放，真实的运行随后只需重建模型。
   * 不发出状态与模型事件：预热不属于任何会话，用户看不到它。
   */
  async function warmup(request: IFusedWarmupRequest): Promise<void> {
    assertOpen();
    // 模型已经挂载（或正在装载）时没有可预热的对象。
    if (session !== undefined || warmupPending !== undefined) return await warmupPending;
    const step = request.step;
    if (!Number.isSafeInteger(step) || step <= 0) {
      throw toWireFailure(
        new FusedBridgeError(
          'runtime/invalid-time',
          `\`step\` must be a positive integer number of picoseconds, received ${String(step)}.`,
        ),
      );
    }
    const generation = ++warmupGeneration;
    const current = (): boolean => !closing && generation === warmupGeneration;
    const task = runWarmup(request, step, current)
      .then((outcome) => {
        if (outcome === 'timed-out') {
          log(request.observation ?? { debug: false, performance: false }, {
            level: 'warn',
            scope: 'startup',
            code: 'runtime/warmup-timed-out',
            message: 'Background warmup exceeded time budget and was abandoned',
            fields: { outcome },
          });
        } else if (request.observation?.debug) {
          log(request.observation, {
            level: 'debug',
            scope: 'startup',
            code: `runtime/warmup-${outcome}`,
            message: 'Background warmup finished',
            fields: { outcome },
          });
        }
      })
      .finally(() => {
        if (warmupPending === task) warmupPending = undefined;
      });
    warmupPending = task;
    return await task;
  }

  async function runWarmup(
    request: IFusedWarmupRequest,
    step: TimePs,
    current: () => boolean,
  ): Promise<'completed' | 'cancelled' | 'failed' | 'timed-out'> {
    let created: HeadlessRuntime | undefined;
    try {
      const startedAt = performance.now();
      created = await createHeadlessRuntime({
        document: parseFusedDocument(request.document),
        registry: verifiedRegistry(request.observation),
        loadModule,
        step,
        ...(request.batchExecution === undefined ? {} : { batchExecution: request.batchExecution }),
        ...(request.wasmShards === undefined ? {} : { wasmShards: request.wasmShards }),
        resolveResource: resources.createScopedResolver(),
        readDisk: resources.createScopedDiskReader(),
        writeDisk: async () => {},
        programs: resources.programs,
        // 预热没有任何界面：模型事件与诊断都不外发，真正的运行会重新报告一次。
        onModelEvent: () => {},
      });
      if (!current()) return 'cancelled';
      const slices = Math.min(step, Math.max(WARMUP_SLICES, Math.ceil(step / WARMUP_MAX_SLICE_PS)));
      const slice = Math.floor(step / slices);
      for (let index = 1; index <= slices; index++) {
        if (!current()) return 'cancelled';
        if (performance.now() - startedAt >= MAX_WARMUP_MS) return 'timed-out';
        const amount = index === slices ? step - slice * (slices - 1) : slice;
        await created.step(timePs(amount));
        if (!current()) return 'cancelled';
        warmupProgress = index === slices ? 'completed' : 'partial';
        // 回到宏任务：真实的准备与装载排在同一个消息队列里，能立刻取消这次预热。
        if (index < slices) {
          if (performance.now() - startedAt >= MAX_WARMUP_MS) return 'timed-out';
          await yieldToHost();
        }
      }
      return 'completed';
    } catch {
      // 预热失败不是错误：用户点运行时还会完整地再走一遍，并在那时报告真实原因。
      return current() ? 'failed' : 'cancelled';
    } finally {
      if (created !== undefined) await created.dispose({ saveDisks: false }).catch(() => undefined);
    }
  }

  /** 取消在途的预热；切片之间会立即停下，已翻译的代码留在共享缓存里。 */
  function cancelWarmup(): void {
    warmupGeneration += 1;
    warmupPending = undefined;
  }

  async function observedLoad(request: IFusedLoadRequest): Promise<IFusedSessionState> {
    const context = request.observation;
    if (context === undefined) return load(request);
    const end = startStartupSpan('simulation-load', context.performance);
    const finish = (outcome: FusedStartupOutcome): number => {
      const durationMs = end();
      sample(context, { phase: 'simulation-load', outcome, durationMs });
      return durationMs;
    };
    let loaded = false;
    try {
      const state = await load(request, (instanceCount) => {
        loaded = true;
        log(context, {
          level: 'info',
          scope: 'startup',
          code: 'runtime/load-completed',
          message: 'Models loaded',
          fields: { instanceCount, durationMs: finish('success') },
        });
      });
      if (!loaded) finish('cancelled');
      return state;
    } catch (cause) {
      finish('failure');
      throw cause;
    }
  }

  async function load(
    request: IFusedLoadRequest,
    onLoaded?: (instanceCount: number) => void,
  ): Promise<IFusedSessionState> {
    assertOpen();
    cancelWarmup();
    const step = request.step;
    if (!Number.isSafeInteger(step) || step <= 0) {
      throw toWireFailure(
        new FusedBridgeError(
          'runtime/invalid-time',
          `\`step\` must be a positive integer number of picoseconds, received ${String(step)}.`,
        ),
      );
    }
    const pacing = request.simulationPacing;
    if (pacing !== undefined && pacing !== 'realtime' && pacing !== 'unlimited') {
      throw toWireFailure(
        new FusedBridgeError('runtime/invalid-pacing', 'Expected realtime or unlimited pacing.'),
      );
    }
    const document = parseFusedDocument(request.document);
    const resolveResource = resources.createScopedResolver();
    const readDisk =
      diskPreparation !== undefined && diskPreparation.id === request.preparationId
        ? diskPreparation.readDisk
        : resources.createScopedDiskReader();
    if (diskPreparation?.id === request.preparationId) diskPreparation = undefined;
    const attempt = ++sequence;
    const token = {};
    const superseded = (): boolean => closing || attempt !== sequence;
    /** Events of the factory phase are queued and delivered once the session is adopted. */
    const pending: RuntimeModelEvent[] = [];
    let created: HeadlessRuntime;
    try {
      const binaryOverrides = new Map<string, ReadonlyMap<string, Uint8Array>>();
      for (const entry of request.deviceState ?? []) {
        if (entry.image !== undefined) {
          binaryOverrides.set(entry.instanceId, new Map([[entry.property, entry.image]]));
        }
      }
      created = await createHeadlessRuntime({
        document,
        registry: verifiedRegistry(request.observation),
        loadModule,
        step,
        maxVirtualTimePs: request.maxVirtualTimePs,
        ...(request.batchExecution === undefined ? {} : { batchExecution: request.batchExecution }),
        ...(request.wasmShards === undefined ? {} : { wasmShards: request.wasmShards }),
        resolveResource,
        readDisk,
        ...(binaryOverrides.size === 0 ? {} : { binaryOverrides }),
        ...(request.writableDisks === true ? { writeDisk: resources.writeDisk } : {}),
        programs: resources.programs,
        onModelEvent: (event) => {
          if (sessionToken === token) publishModelEvent(event, request.stateGeneration);
          else if (!superseded()) pending.push(event);
        },
        onDiagnostic: (entry) => {
          if (!superseded()) report(entry);
        },
      });
    } catch (cause) {
      if (cause instanceof FusedPreparationError) {
        for (const entry of cause.diagnostics) report(entry);
      }
      throw toWireFailure(cause);
    }
    if (superseded()) {
      await created.dispose({ saveDisks: false }).catch(() => undefined);
      return state;
    }
    const previous = session;
    session = undefined;
    sessionToken = undefined;
    if (previous !== undefined) {
      cancelInFlightDebug('Simulation session replaced.');
      // The candidate session exists before the running one is released, so a failed load keeps it.
      await releaseSession(previous, false);
    }
    // The model lane keeps the display subscriptions of the presentation prepared before this load.
    sessionToken = token;
    const adopted: Session = {
      runtime: created,
      maxVirtualTimePs: request.maxVirtualTimePs,
      step,
      pacing: pacing ?? 'unlimited',
      timeScale: 1,
      warmup: warmupProgress,
      run: undefined,
      lastStop: undefined,
      stepInFlight: false,
      subscriptions: [
        created.onDidChangeState((next) => {
          if (sessionToken !== token) return;
          // The SDK stays paused between explicit steps. A continuous run publishes once per slice.
          const reached = next.status === 'paused' && next.simTime === adopted.maxVirtualTimePs;
          if (next.status === 'paused' && adopted.run !== undefined && !reached) return;
          const boot = stopRun(
            adopted,
            reached ? 'success' : next.status === 'faulted' ? 'failure' : 'cancelled',
          );
          setState(next, boot);
        }),
        created.debug.onDidStop((stopEvent) => {
          if (sessionToken !== token) return;
          const boot = stopRun(adopted, stopEvent.reason === 'fault' ? 'failure' : 'cancelled');
          adopted.lastStop = stopEvent;
          setState(
            {
              status: stopEvent.reason === 'fault' ? 'faulted' : 'paused',
              simTime: stopEvent.simTime,
            },
            boot,
          );
          debugStop.fire(stopEvent);
        }),
        created.onDidReportDiagnostic((entry) => {
          if (sessionToken === token) report(entry);
        }),
      ],
    };
    session = adopted;
    for (const event of pending.splice(0)) publishModelEvent(event, request.stateGeneration);
    const initial = created.getState();
    setState({ status: initial.status, simTime: initial.simTime });
    debugTargets.fire(created.debug.getTargets());
    onLoaded?.(document.instances.length);
    return state;
  }

  async function step(): Promise<IFusedSessionState> {
    const target = requireSession('step');
    if (target.run !== undefined || target.stepInFlight) {
      throw toWireFailure(
        new FusedBridgeError(
          'runtime/unavailable-state',
          'step requires the paused state; pause the runtime first.',
        ),
      );
    }
    target.lastStop = undefined;
    await mapGuestCall(() => target.runtime.step());
    return state;
  }

  async function resume(context?: IFusedObservation): Promise<void> {
    const target = requireSession('resume');
    if (target.stepInFlight) {
      throw toWireFailure(
        new FusedBridgeError(
          'debug/unavailable-state',
          'resume is not allowed while stepInstruction is in progress.',
        ),
      );
    }
    if (target.run !== undefined) return;
    const current = target.runtime.getState();
    if (current.simTime === target.maxVirtualTimePs) return;
    if (current.status === 'faulted') {
      throw toWireFailure(
        new FusedBridgeError(
          'runtime/model-failed',
          'resume is not allowed while the runtime is faulted; call reset first.',
        ),
      );
    }
    target.lastStop = undefined;
    debugContinue.fire(Object.freeze({ simTime: current.simTime }));
    const startedAt = performance.now();
    const run: ContinuousRun = {
      wallStartMs: startedAt,
      simStartPs: current.simTime,
      timer: undefined,
      waiting: undefined,
      finishBoot: undefined,
    };
    if (context !== undefined) {
      const end = startStartupSpan('first-step', context.performance, startedAt);
      const warmup = context.kind === 'start' ? target.warmup : undefined;
      run.finishBoot = (outcome) => {
        run.finishBoot = undefined;
        const durationMs = end();
        const attributes = warmup === undefined ? {} : { warmup };
        sample(context, { phase: 'first-step', outcome, durationMs, ...attributes });
        if (outcome === 'success')
          log(context, {
            level: 'info',
            scope: 'startup',
            code: 'runtime/first-step-completed',
            message: 'First fixed step completed',
            fields: warmup === undefined ? { durationMs } : { durationMs, warmup },
          });
        return context.runId === undefined
          ? undefined
          : { runId: context.runId, outcome, ...attributes };
      };
    }
    target.run = run;
    // 首步覆盖整段启动代码的翻译，可能要几秒。这里只 ACK「已开始推进」：
    // 宿主据此结束准备界面，运行状态在首步落地后转为 running。
    setState({ status: 'starting', simTime: current.simTime });
    run.timer = setTimeout(() => {
      run.timer = undefined;
      void bootRun(target, run);
    }, 0);
  }

  /** 把首个固定步拆开执行，让启动期间的停止请求能在切片之间生效。 */
  async function bootRun(target: Session, run: ContinuousRun): Promise<void> {
    const slices = target.step >= BOOT_SLICE_MIN_STEP ? BOOT_SLICES : 1;
    const slice = Math.floor(target.step / slices);
    for (let index = 1; index <= slices; index++) {
      if (target.run !== run) return;
      const amount = index === slices ? target.step - slice * (slices - 1) : slice;
      try {
        await target.runtime.step(timePs(amount));
      } catch (cause) {
        // SDK faults stop the run through its state event. A rejected advance can also leave it paused.
        if (target.run === run) {
          report({ code: 'runtime/first-step-failed', message: messageOf(cause) });
          pause('failure');
        }
        return;
      }
      if (target.run !== run) return;
      if (index < slices) await yieldToSlice(run);
    }
    if (target.run !== run) return;
    // Start pacing after the first step so cold initialization does not build up lag.
    run.wallStartMs = performance.now();
    run.simStartPs = target.runtime.getState().simTime;
    const boot = run.finishBoot?.('success');
    setState({ status: 'running', simTime: run.simStartPs }, boot);
    scheduleSlice(target, run, run.wallStartMs);
  }

  /** Returns to the event loop; `stopRun` resolves the same promise so a stop is immediate. */
  function yieldToSlice(run: ContinuousRun): Promise<void> {
    return new Promise<void>((resolve) => {
      run.waiting = resolve;
      run.timer = setTimeout(() => {
        run.timer = undefined;
        run.waiting = undefined;
        resolve();
      }, 0);
    });
  }

  function setTimeScale(scale: number): void {
    if (session === undefined || !Number.isFinite(scale) || scale <= 0) return;
    session.timeScale = scale;
    if (session.run !== undefined) {
      session.run.wallStartMs = performance.now();
      session.run.simStartPs = session.runtime.getState().simTime;
    }
  }

  function scheduleSlice(target: Session, run: ContinuousRun, lastStartedAt: number): void {
    let delay = 0;
    if (target.pacing === 'realtime') {
      const psPerMs = PS_PER_MS * target.timeScale;
      const nextPs = Math.min(
        target.runtime.getState().simTime + target.step,
        target.maxVirtualTimePs ?? Infinity,
      );
      const due = run.wallStartMs + (nextPs - run.simStartPs) / psPerMs;
      // One browser timer can cover many fixed steps, including the default 10 µs steps.
      delay = Math.max(0, Math.ceil(Math.max(due, lastStartedAt + SLICE_MS) - performance.now()));
    }
    run.timer = setTimeout(() => {
      run.timer = undefined;
      void advanceSlice(target, run);
    }, delay);
  }

  async function advanceSlice(target: Session, run: ContinuousRun): Promise<void> {
    if (target.run !== run) return;
    const startedAt = performance.now();
    const from = target.runtime.getState().simTime;
    let limit = from + target.step;
    if (target.pacing === 'realtime') {
      const psPerMs = PS_PER_MS * target.timeScale;
      let elapsedMs = startedAt - run.wallStartMs;
      const maxLagMs = Math.max(MAX_CATCH_UP_MS, target.step / psPerMs);
      if (elapsedMs - (from - run.simStartPs) / psPerMs > maxLagMs) {
        // Rebase after a long stall, such as a throttled browser tab.
        run.wallStartMs = startedAt - maxLagMs;
        run.simStartPs = from;
        elapsedMs = maxLagMs;
      }
      limit = run.simStartPs + Math.floor(elapsedMs * psPerMs);
    }
    let simTime: number = from;
    try {
      for (
        let step = 0;
        step < MAX_STEPS_PER_SLICE &&
        Math.min(simTime + target.step, target.maxVirtualTimePs ?? Infinity) <= limit;
        step++
      ) {
        if (target.run !== run) return;
        await target.runtime.step();
        simTime = target.runtime.getState().simTime;
        if (performance.now() - startedAt >= SLICE_MS) break;
      }
    } catch {
      // The SDK already reported the diagnostic. A time-range error also ends this run.
      if (target.run === run) pause();
      return;
    }
    if (target.run !== run) return;
    setState({ status: 'running', simTime: target.runtime.getState().simTime });
    scheduleSlice(target, run, startedAt);
  }

  function stopRun(
    target: Session,
    outcome: FusedStartupOutcome = 'cancelled',
  ): IFusedBootCompletion | undefined {
    const run = target.run;
    target.run = undefined;
    if (run === undefined) return;
    const boot = run.finishBoot?.(outcome);
    clearTimeout(run.timer);
    run.timer = undefined;
    const waiting = run.waiting;
    run.waiting = undefined;
    waiting?.();
    return boot;
  }

  function observationIds(context: IFusedObservation) {
    return {
      ...(context.runId === undefined ? {} : { runId: context.runId }),
      ...(context.sessionId === undefined ? {} : { sessionId: context.sessionId }),
      ...(context.kind === undefined ? {} : { kind: context.kind }),
    };
  }

  function pause(outcome: 'failure' | 'cancelled' = 'cancelled'): void {
    if (session === undefined) return;
    if (session.stepInFlight) {
      session.runtime.pause();
      return;
    }
    const wasRunning = session.run !== undefined;
    const boot = stopRun(session, outcome);
    const nextState = session.runtime.getState();
    setState(nextState, boot);
    if (wasRunning && nextState.status === 'paused' && session.lastStop === undefined) {
      session.lastStop = Object.freeze({ reason: 'pause', simTime: nextState.simTime });
      debugStop.fire(session.lastStop);
    }
  }

  async function reset(): Promise<void> {
    const target = requireSession('reset');
    if (target.stepInFlight) target.runtime.pause();
    const boot = stopRun(target, 'cancelled');
    target.lastStop = undefined;
    setState(target.runtime.getState(), boot);
    await mapGuestCall(() => target.runtime.reset());
  }

  async function callModel(instanceId: string, method: string, params: Value): Promise<Value> {
    const target = session;
    if (closing || target === undefined) {
      throw toWireFailure(
        new FusedBridgeError(
          'model/disconnected',
          'No model is mounted; prepare a run session first.',
          {
            instanceId,
          },
        ),
      );
    }
    try {
      const client = target.runtime.getModel(instanceId);
      const invoke = client.methods[method];
      if (invoke === undefined) {
        throw new FusedBridgeError(
          'model/unknown-method',
          `The model of "${instanceId}" declares no method "${method}".`,
          { instanceId },
        );
      }
      return await invoke(params);
    } catch (cause) {
      throw toWireFailure(cause);
    }
  }

  async function releaseModels(): Promise<void> {
    assertOpen();
    cancelWarmup();
    await releaseCurrent(true);
  }

  async function releaseCurrent(strict: boolean): Promise<void> {
    const target = session;
    session = undefined;
    sessionToken = undefined;
    sequence += 1;
    diskPreparation = undefined;
    modelChannel?.reset();
    setState(IDLE);
    const hadTargets = (target?.runtime.debug.getTargets().length ?? 0) > 0;
    cancelInFlightDebug('Simulation session released.');
    if (hadTargets) debugTargets.fire(Object.freeze([]));
    if (target === undefined) return await releasing;
    const release = releaseSession(target, strict);
    releasing = release;
    try {
      await release;
    } finally {
      if (releasing === release) releasing = undefined;
    }
  }

  async function releaseSession(target: Session, strict: boolean): Promise<void> {
    stopRun(target);
    for (const subscription of target.subscriptions.splice(0)) subscription.dispose();
    try {
      await target.runtime.dispose();
    } catch (cause) {
      report({
        code: 'runtime/model-failed',
        message: `Releasing the models failed: ${messageOf(cause)}`,
      });
      if (strict) throw toWireFailure(cause);
    }
  }

  function publishModelEvent(event: RuntimeModelEvent, stateGeneration?: number): void {
    const wire: IFusedModelEventWire = {
      instanceId: event.instanceId,
      event: event.event,
      payload: event.payload,
      ...(stateGeneration === undefined ? {} : { stateGeneration }),
    };
    modelChannel?.deliver(wire);
    events.fire(wire);
  }

  /**
   * 求值一个器件包模块，并按发布身份缓存结果。
   *
   * 每个模块都是一次 blob + `import()`，V8 要重新解析整份源码；同一 realm 里重复求值
   * 同一个发布没有意义，模块命名空间按 URL 缓存本来就是 ESM 的常规行为。
   */
  async function loadModule(files: PackageFiles, path: string) {
    const key = `${packageLockKey(files.lock)}\u0000${path}`;
    const cached = openedModules.get(key);
    if (cached !== undefined) return await cached;
    const pending = files.read(path).then((bytes) => importModule(decodeSource(bytes)));
    openedModules.set(key, pending);
    void pending.catch(() => {
      if (openedModules.get(key) === pending) openedModules.delete(key);
    });
    return await pending;
  }

  function dispose(): Promise<void> {
    if (disposal !== undefined) return disposal;
    closing = true;
    cancelWarmup();
    disposal = (async () => {
      sequence += 1;
      modelChannel?.dispose();
      const target = session;
      session = undefined;
      sessionToken = undefined;
      const hadTargets = (target?.runtime.debug.getTargets().length ?? 0) > 0;
      cancelInFlightDebug('The fused simulation guest is disposed.');
      if (hadTargets) debugTargets.fire(Object.freeze([]));
      const problems: unknown[] = [];
      try {
        await releasing;
      } catch (cause) {
        problems.push(cause);
      }
      if (target !== undefined) {
        try {
          await releaseSession(target, true);
        } catch (cause) {
          problems.push(cause);
        }
      }
      endpoint.dispose();
      diagnostics.dispose();
      states.dispose();
      events.dispose();
      debugTargets.dispose();
      debugStop.dispose();
      debugContinue.dispose();
      if (problems.length > 0) throw problems[0];
    })();
    return disposal;
  }
}

/** One guest call whose rejection is rebuilt on the host. */
async function mapGuestCall<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (cause) {
    throw toWireFailure(cause);
  }
}

/** Returns to the event loop so a queued RPC request can run before the next slice. */
function yieldToHost(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

/** Host resources the runtime pulls while it resolves instance properties. */
function createResourceGateway(endpoint: RpcEndpoint): {
  createScopedResolver(): ResourceResolver;
  createScopedDiskReader(): DiskReader;
  readonly writeDisk: import('@mica-js/sdk/fused').DiskWriter;
  readonly programs: ProgramSources;
  /** 丢掉已缓存的程序产物；`projectId` 缺省表示全部，指纹相同则保留。 */
  invalidatePrograms(projectId?: string, fingerprint?: string): void;
} {
  const host = endpoint.getProxy(fusedHostResourceService, {
    transfer: (member, args) =>
      member === 'writeDisk' && args[1] instanceof Uint8Array ? [args[1].buffer] : [],
  });
  // The presentation snapshot and the model snapshot resolve the same properties; the cache keeps
  // one host round trip per resource and one artifact fetch per project, and hands out copies.
  const resources = new Map<string, Uint8Array>();
  const programs = new Map<string, CachedProgram>();
  const copyFiles = (files: readonly ProgramFile[]) =>
    files.map((file) => ({ path: file.path, data: file.data.slice() }));
  const copyArtifact = (artifact: ProgramArtifact): ProgramArtifact =>
    artifact.kind === 'memory'
      ? { ...artifact, data: artifact.data.slice() }
      : { ...artifact, files: copyFiles(artifact.files) };
  return {
    programs: {
      projects: {
        resolve: async (id, target) => {
          const key = JSON.stringify([target.deviceId, target.property, target.loader, id]);
          const cached = programs.get(key);
          if (cached !== undefined) return copyArtifact(cached.artifact);
          const fetched = await host.resolveProgramProject(id, target);
          const artifact = copyArtifact(fetched);
          programs.set(key, { projectId: id, artifact });
          return copyArtifact(artifact);
        },
      },
    },
    createScopedResolver() {
      return async (request) => {
        const key = `${request.instanceId}\u0000${request.property}`;
        const cached = resources.get(key);
        if (cached !== undefined) return cached.slice();
        const bytes = await host.readResource(request);
        resources.set(key, bytes.slice());
        return bytes;
      };
    },
    createScopedDiskReader() {
      const disks = new Map<string, Promise<Uint8Array>>();
      return async (path) => {
        let pending = disks.get(path);
        if (pending === undefined) {
          pending = host.readDisk(path);
          disks.set(path, pending);
        }
        return (await pending).slice();
      };
    },
    writeDisk: (path, bytes) => host.writeDisk(path, bytes),
    invalidatePrograms(projectId, fingerprint) {
      for (const [key, cached] of programs) {
        if (projectId !== undefined && cached.projectId !== projectId) continue;
        if (fingerprint !== undefined && cached.artifact.fingerprint === fingerprint) continue;
        programs.delete(key);
      }
    },
  };
}

/** 一个已解析的程序产物；`projectId` 用于按工程作废缓存。 */
interface CachedProgram {
  readonly projectId: string;
  readonly artifact: ProgramArtifact;
}

/** Flattens preparation problems, naming the property and its declared type. */
function describeProblems(
  cause: unknown,
  descriptors: Readonly<Record<string, DevicePropertyDescriptor>>,
): string {
  if (cause instanceof PreparationError) {
    return cause.problems
      .map((problem) => {
        const property = propertyOfPointer(problem.pointer, descriptors);
        const where = problem.pointer === '' ? '' : ` at ${problem.pointer}`;
        return `${problem.code}${where}${property === undefined ? '' : ` (${property})`}: ${problem.message}`;
      })
      .join('; ');
  }
  return messageOf(cause);
}

/** Names one property and its declared type from a JSON Pointer into the instance properties. */
function propertyOfPointer(
  pointer: string,
  descriptors: Readonly<Record<string, DevicePropertyDescriptor>>,
): string | undefined {
  const segments = pointer.split('/');
  const at = segments.indexOf('properties');
  const name = at < 0 ? undefined : segments[at + 1];
  if (name === undefined) return undefined;
  const type = descriptors[name]?.type;
  return type === undefined ? `property "${name}"` : `property "${name}", type ${type}`;
}
