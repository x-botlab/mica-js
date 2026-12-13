/**
 * Fused editor runtime bridge of one workbench (RFC 0025).
 *
 * One simulation worker runs the document, the packages and the models; one presentation worker runs
 * the declared 2D view modules. The editor schedules both and never imports model or author code.
 *
 * Every asynchronous transition is numbered: a preparation, reset or disposal that was superseded
 * never applies its result, and a frame produced for a replaced presentation is closed, not shown.
 */
import { timePs, type TimePs } from '@mica-js/core';
import { Emitter } from '@mica-js/core/lifecycle';
import { parseGeometry2D, parseStrictJson, type DeviceLock } from '@mica-js/document/fused';
import {
  openDevicePackage,
  PreparationError,
  resolveInstanceProperties,
  type DebugExecutionState,
  type DebugResetOptions,
  type DebugStepOptions,
  type DebugStepResult,
  type DebugStopEvent,
  type DebugTargetDescriptor,
  type DisassembledInstruction,
  type IWorkbenchDebugService,
  type MachineBreakpoint,
  type RuntimeDiagnostic,
  type VerifiedBreakpoint,
  type VerifiedPackage,
} from '@mica-js/sdk/fused';
import {
  FUSED_PLACEMENT_PREVIEW_ID,
  type IFusedInstancePresentation,
  type IFusedModelClient,
  type IFusedOverlayFrame,
  type IFusedSessionState,
} from '../protocol';
import { packageLockKey } from '../../../workbench/runtime/packages';
import { decodeSource, presentationProps } from '../../../workbench/runtime/values';
import { connectFusedWorkbench } from './connection';
import { createFusedDisplay } from './display';
import { createHostModelRouter } from '../../../workbench/runtime/host/model';
import { createDeviceState } from '../../../workbench/runtime/device-state';
import type { IFusedDisplayPrepareInput, IFusedRuntime, IFusedRuntimeOptions } from './types';
import type { IFusedWorkerFactories } from './types';
import { FusedBridgeError, mapWireFailure, messageOf } from '../wire';
import {
  loggedStartupFailures,
  startStartupSpan,
  writeFusedLog,
} from '../../../workbench/runtime/observability';
import type {
  FusedLogSource,
  FusedStartupKind,
  FusedStartupOutcome,
  IFusedBootCompletion,
  IFusedObservation,
  IFusedStartupSample,
} from '../../../workbench/runtime/observability';

const IDLE: IFusedSessionState = Object.freeze({ status: 'idle', simTime: timePs(0) });
let nextRun = 0;
let nextSession = 0;

interface IStartup {
  readonly context: IFusedObservation;
  readonly end: () => number;
  awaitingFirstStep: boolean;
  reportedError: boolean;
}

/** Creates the runtime bridge of one workbench from a document, a registry and a fixed step. */
export async function createFusedRuntime(options: IFusedRuntimeOptions): Promise<IFusedRuntime> {
  const workers: IFusedWorkerFactories =
    options.workers ?? (await import('../workers')).fusedWorkerFactories;
  const diagnostics = new Emitter<RuntimeDiagnostic>();
  const overlays = new Emitter<IFusedOverlayFrame>();
  const states = new Emitter<IFusedSessionState>();
  const observer = options.observability;
  let startup: IStartup | undefined;
  let sessionId: string | undefined;
  let runId: string | undefined;
  let armedForDisconnect = false;
  let closed = false;
  const report = (entry: RuntimeDiagnostic, source: FusedLogSource = 'workbench'): void => {
    const level =
      entry.code !== 'runtime/guest-error' &&
      (source === 'audio' || source === 'display' || entry.code === 'runtime/presentation-failed')
        ? 'warn'
        : 'error';
    if (level === 'error' && startup !== undefined) startup.reportedError = true;
    writeFusedLog(observer, source, { ...ids(), ...entry, level, scope: 'diagnostic', data: [] });
    diagnostics.fire(entry);
    options.onDiagnostic?.(entry);
  };
  const connection = await connectFusedWorkbench({
    workers,
    registry: options.registry,
    ...(options.audio === undefined ? {} : { audio: options.audio }),
    ...(options.container === undefined ? {} : { container: options.container }),
    ...(options.resolveResource === undefined ? {} : { resolveResource: options.resolveResource }),
    ...(options.readDisk === undefined ? {} : { readDisk: options.readDisk }),
    ...(options.writeDisk === undefined ? {} : { writeDisk: options.writeDisk }),
    ...(options.programs === undefined ? {} : { programs: options.programs }),
    onDiagnostic: report,
    ...(observer === undefined
      ? {}
      : {
          observability: { ...observer, onSample: recordSample },
        }),
    onDisconnect: (source) => {
      if (!armedForDisconnect || closed) return;
      writeFusedLog(observer, source, {
        ...ids(),
        level: 'error',
        scope: 'connection',
        code: 'runtime/guest-disconnected',
        message: 'Guest connection closed unexpectedly',
        data: [],
      });
      finishStartup('failure');
    },
  });
  armedForDisconnect = true;
  const models = createHostModelRouter(connection.simulation);
  const displayHost = createFusedDisplay({
    proxy: connection.display,
    onDiagnostic: (entry) => report(entry, 'display'),
    onOverlay: (frame) => {
      overlays.fire(frame);
      options.onOverlay?.(frame);
    },
    ...(options.measure === undefined ? {} : { measure: options.measure }),
  });

  let state: IFusedSessionState = IDLE;
  let prepared: readonly IFusedInstancePresentation[] = [];
  let mode: 'edit' | 'run' | undefined;
  let preparation = 0;
  let disposal: Promise<void> | undefined;
  const clients = new Map<string, IFusedModelClient>();
  const placementPackages = new Map<string, Promise<VerifiedPackage>>();
  const deviceState =
    options.deviceStateProvider === undefined
      ? undefined
      : createDeviceState(options.deviceStateProvider, options.document, report);
  const stopDeviceState =
    deviceState === undefined
      ? undefined
      : connection.simulation.onDidModelEvent(deviceState.event);
  let controls: Promise<unknown> = Promise.resolve();
  function control<T>(action: () => Promise<T>): Promise<T> {
    if (deviceState === undefined) return action();
    const next = controls.then(action);
    controls = next.catch(() => undefined);
    return next;
  }

  const stopState = connection.simulation.onDidChangeState(setState);
  /**
   * 宿主能主动报告产物变化时按通知作废缓存；没有这条通道时退回「每次进入运行前重新解析」，
   * 否则代码工程重新编译并发布的固件进不了下一次运行。
   */
  const stopProgramChanges = options.programs?.projects?.onDidChange?.((projectId, fingerprint) => {
    void connection.simulation.invalidatePrograms(projectId, fingerprint).catch(() => undefined);
  });

  const EMPTY_DEBUG_TARGETS: readonly DebugTargetDescriptor[] = Object.freeze([]);
  let guestDebugTargets: readonly DebugTargetDescriptor[] = EMPTY_DEBUG_TARGETS;
  let exposedDebugTargets: readonly DebugTargetDescriptor[] = EMPTY_DEBUG_TARGETS;
  let resetReloading = false;
  const debugTargetsEmitter = new Emitter<readonly DebugTargetDescriptor[]>();
  const debugStopEmitter = new Emitter<DebugStopEvent>();
  const debugContinueEmitter = new Emitter<{ readonly simTime: TimePs }>();
  const inFlightDebug = new Set<(err: Error) => void>();
  const savedBreakpoints = new Map<string, readonly MachineBreakpoint[]>();
  const savedExceptionFilters = new Map<string, readonly string[]>();

  function publishDebugTargets(next: readonly DebugTargetDescriptor[]): void {
    if (next === exposedDebugTargets) return;
    const hadExposed = exposedDebugTargets.length > 0;
    exposedDebugTargets = next;
    if (next.length > 0 || hadExposed) {
      debugTargetsEmitter.fire(next);
    }
  }

  function abortInFlightDebug(message: string): void {
    const err = new FusedBridgeError('debug/disconnected', message);
    for (const abort of [...inFlightDebug]) abort(err);
    inFlightDebug.clear();
  }

  function clearDebugSession(reason: string): void {
    guestDebugTargets = EMPTY_DEBUG_TARGETS;
    abortInFlightDebug(reason);
    savedBreakpoints.clear();
    savedExceptionFilters.clear();
    publishDebugTargets(EMPTY_DEBUG_TARGETS);
  }

  function trackHostDebugCall<T>(run: () => Promise<T>): Promise<T> {
    if (closed) {
      return Promise.reject(
        new FusedBridgeError('debug/disconnected', 'The fused runtime is disposed.'),
      );
    }
    if (mode !== 'run') {
      return Promise.reject(
        new FusedBridgeError('debug/unavailable-state', 'Debugging requires run mode.'),
      );
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const abort = (err: Error): void => {
        if (settled) return;
        settled = true;
        inFlightDebug.delete(abort);
        reject(err);
      };
      inFlightDebug.add(abort);
      Promise.resolve()
        .then(run)
        .then(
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

  function assertDebugRun(): void {
    if (closed) {
      throw new FusedBridgeError('debug/disconnected', 'The fused runtime is disposed.');
    }
    if (mode !== 'run') {
      throw new FusedBridgeError('debug/unavailable-state', 'Debugging requires run mode.');
    }
  }

  async function restoreSavedDebugConfig(): Promise<void> {
    for (const [instanceId, breakpoints] of savedBreakpoints) {
      await mapWireFailure(() => connection.debug.setBreakpoints(instanceId, breakpoints));
    }
    for (const [instanceId, filters] of savedExceptionFilters) {
      await mapWireFailure(() => connection.debug.setExceptionBreakpoints(instanceId, filters));
    }
  }

  const stopDebugTargets = connection.debug.onDidChangeTargets((targets) => {
    if (closed) return;
    guestDebugTargets = targets;
    if (mode === 'run' && !resetReloading) {
      publishDebugTargets(targets);
    }
  });
  const stopDebugStop = connection.debug.onDidStop((event) => {
    if (!closed && mode === 'run') {
      debugStopEmitter.fire(event);
    }
  });
  const stopDebugContinue = connection.debug.onDidContinue((event) => {
    if (!closed && mode === 'run') {
      debugContinueEmitter.fire(event);
    }
  });

  const debugService: IWorkbenchDebugService = {
    getTargets: () => (closed || mode !== 'run' ? EMPTY_DEBUG_TARGETS : exposedDebugTargets),
    onDidChangeTargets: debugTargetsEmitter.event,
    onDidStop: debugStopEmitter.event,
    onDidContinue: debugContinueEmitter.event,
    setBreakpoints: (
      instanceId: string,
      breakpoints: readonly MachineBreakpoint[],
    ): Promise<readonly VerifiedBreakpoint[]> =>
      trackHostDebugCall(async () => {
        const verified = await mapWireFailure(() =>
          connection.debug.setBreakpoints(instanceId, breakpoints),
        );
        savedBreakpoints.set(
          instanceId,
          breakpoints.map((bp) => ({ ...bp })),
        );
        return verified;
      }),
    setExceptionBreakpoints: (instanceId: string, filters: readonly string[]): Promise<void> =>
      trackHostDebugCall(async () => {
        await mapWireFailure(() => connection.debug.setExceptionBreakpoints(instanceId, filters));
        savedExceptionFilters.set(instanceId, [...filters]);
      }),
    pause: (): Promise<DebugStopEvent> =>
      trackHostDebugCall(() =>
        control(async () => {
          assertDebugRun();
          const stop = await mapWireFailure(() => connection.debug.pause());
          if (startup?.awaitingFirstStep) finishStartup('cancelled');
          await deviceState?.checkpoint(
            state.status === 'faulted'
              ? undefined
              : (id, method) => mapWireFailure(() => connection.simulation.call(id, method, null)),
          );
          return stop;
        }),
      ),
    continue: (): Promise<void> =>
      trackHostDebugCall(() =>
        control(async () => {
          assertDebugRun();
          if (state.status === 'faulted') {
            throw new FusedBridgeError(
              'debug/unavailable-state',
              'continue is not allowed while faulted; call reset first.',
            );
          }
          if (
            state.status === 'starting' ||
            state.status === 'running' ||
            startup?.awaitingFirstStep
          ) {
            return;
          }
          const attempt = beginStartup('resume');
          try {
            await startAdvancing(attempt);
          } catch (cause) {
            if (startup === attempt) finishStartup('failure', cause);
            throw cause;
          }
        }),
      ),
    stepInstruction: (
      instanceId: string,
      stepOptions?: DebugStepOptions,
    ): Promise<DebugStepResult> =>
      trackHostDebugCall(() =>
        mapWireFailure(() => connection.debug.stepInstruction(instanceId, stepOptions)),
      ),
    reset: (resetOptions?: DebugResetOptions): Promise<DebugStopEvent | undefined> =>
      trackHostDebugCall(() => {
        const halt = parseResetHalt(resetOptions);
        return control(async () => {
          assertDebugRun();
          if (deviceState !== undefined || options.resolveMaxVirtualTimePs !== undefined) {
            const startupAttempt = halt ? undefined : beginStartup('restart');
            try {
              await prepareMode({ mode: 'run' }, startupAttempt, {
                startPaused: halt,
                restoreDebug: true,
              });
              return await mapWireFailure(() => connection.debug.finishReset(halt));
            } catch (cause) {
              if (startupAttempt !== undefined && startup === startupAttempt) {
                finishStartup('failure', cause);
              }
              throw cause;
            }
          }
          const startupAttempt = halt ? undefined : beginStartup('restart');
          try {
            return await resetModels(startupAttempt, halt);
          } catch (cause) {
            if (startupAttempt !== undefined && startup === startupAttempt) {
              finishStartup('failure', cause);
            }
            throw cause;
          }
        });
      }),
    getExecutionState: (instanceId: string): Promise<DebugExecutionState> =>
      trackHostDebugCall(() =>
        mapWireFailure(() => connection.debug.getExecutionState(instanceId)),
      ),
    readRegisters: (
      instanceId: string,
      groupId?: string,
    ): Promise<Readonly<Record<string, number>>> =>
      trackHostDebugCall(() =>
        mapWireFailure(() => connection.debug.readRegisters(instanceId, groupId)),
      ),
    readMemory: (
      instanceId: string,
      addressSpace: string,
      address: number,
      length: number,
    ): Promise<Uint8Array> =>
      trackHostDebugCall(() =>
        mapWireFailure(() =>
          connection.debug.readMemory(instanceId, addressSpace, address, length),
        ),
      ),
    disassemble: (
      instanceId: string,
      address: number,
      count: number,
    ): Promise<readonly DisassembledInstruction[]> =>
      trackHostDebugCall(() =>
        mapWireFailure(() => connection.debug.disassemble(instanceId, address, count)),
      ),
  };

  const runtime: IFusedRuntime = {
    audio: connection.audio,
    getState: () => state,
    onDidChangeState: states.event,
    onDidReportDiagnostic: diagnostics.event,
    onDidRenderOverlay: overlays.event,
    getModel,
    debug: debugService,
    display: displayHost.display,
    preparePlacementPreview,
    renderPlacementPreview: () => displayHost.renderPreview(),
    releasePlacementPreview: () => displayHost.releasePreview(),
    prepareDisplay: (input) => control(() => prepareDisplay(input)),
    warmup,
    cancelWarmup,
    resume: () => control(resume),
    pause: () => control(pause),
    step: () => control(step),
    reset: () => control(reset),
    dispose,
  };
  try {
    await prepareDisplay({
      mode: options.mode ?? 'edit',
      ...(options.requestedAt === undefined ? {} : { requestedAt: options.requestedAt }),
    });
  } catch (cause) {
    await dispose().catch(() => undefined);
    throw cause;
  }
  return runtime;

  function setState(next: IFusedSessionState, boot?: IFusedBootCompletion): void {
    if (boot !== undefined && startup?.context.runId === boot.runId)
      finishStartup(boot.outcome, undefined, boot.warmup);
    if (next.status === 'running') connection.audio.resume();
    else connection.audio.suspend();
    if (
      next.status === state.status &&
      next.simTime === state.simTime &&
      next.maxVirtualTimePs === state.maxVirtualTimePs
    )
      return;
    state = next;
    states.fire(next);
    if (next.simTime > 0 && next.simTime === next.maxVirtualTimePs && next.status === 'paused') {
      options.onTimeLimitReached?.({
        nowPs: next.simTime,
        maxVirtualTimePs: next.maxVirtualTimePs,
      });
    }
  }

  function ids() {
    return {
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(runId === undefined ? {} : { runId }),
    };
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

  function recordSample(sample: IFusedStartupSample): void {
    if (observer?.performance !== true) return;
    try {
      observer.onSample?.(sample);
    } catch (cause) {
      console.error('[mica] Workbench performance sink failed', cause);
    }
  }

  function beginStartup(kind: FusedStartupKind, requestedAt?: number): IStartup | undefined {
    if (observer === undefined) return undefined;
    finishStartup('cancelled');
    if (kind !== 'resume' || sessionId === undefined) sessionId = `s${++nextSession}`;
    runId = `r${++nextRun}`;
    const context = {
      debug: observer.logLevel === 'debug',
      performance: observer.performance === true,
      runId,
      sessionId,
      kind,
    };
    startup = {
      context,
      end: startStartupSpan('workbench-startup', context.performance, requestedAt),
      awaitingFirstStep: false,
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
    warmup?: IFusedBootCompletion['warmup'],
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
      ...(warmup === undefined ? {} : { warmup }),
    });
    if (outcome === 'cancelled')
      writeFusedLog(observer, 'workbench', {
        ...fields,
        level: 'info',
        scope: 'startup',
        code: 'runtime/start-cancelled',
        message: 'Simulation start cancelled',
        fields: { durationMs },
        data: [],
      });
    if (outcome === 'failure' && cause !== undefined) {
      if (!reportedError)
        writeFusedLog(observer, 'workbench', {
          ...fields,
          level: 'error',
          scope: 'startup',
          code: cause instanceof FusedBridgeError ? cause.code : 'runtime/start-failed',
          message: messageOf(cause),
          data: [],
        });
      if (observer?.onLog !== undefined && typeof cause === 'object' && cause !== null)
        loggedStartupFailures.add(cause);
    }
  }

  async function startAdvancing(attempt: IStartup | undefined): Promise<void> {
    if (state.simTime === state.maxVirtualTimePs) {
      if (attempt !== undefined && startup === attempt) finishStartup('success');
      return;
    }
    if (attempt !== undefined && startup === attempt) attempt.awaitingFirstStep = true;
    await mapWireFailure(() => connection.simulation.resume(attempt?.context));
  }

  function assertOpen(): void {
    if (closed) {
      throw new FusedBridgeError('runtime/unavailable-state', 'The fused runtime is disposed.');
    }
  }

  function openPlacementPackage(lock: DeviceLock): Promise<VerifiedPackage> {
    const key = packageLockKey(lock);
    const cached = placementPackages.get(key);
    if (cached !== undefined) return cached;
    const pending = openDevicePackage(options.registry, lock);
    placementPackages.set(key, pending);
    void pending.catch(() => {
      if (placementPackages.get(key) === pending) placementPackages.delete(key);
    });
    return pending;
  }

  async function describePlacementPreview(
    lock: DeviceLock,
  ): Promise<IFusedInstancePresentation | undefined> {
    const verified = await openPlacementPackage(lock);
    const view = verified.manifest.view2d;
    if (view === undefined) {
      report({
        code: 'view2d/unsupported',
        message: `${lock.id} declares no 2D geometry; "${FUSED_PLACEMENT_PREVIEW_ID}" stays out of the 2D scene.`,
        instanceId: FUSED_PLACEMENT_PREVIEW_ID,
      });
      return undefined;
    }
    const pins = Object.keys(verified.manifest.pins ?? {});
    const geometryValue =
      typeof view.geometry === 'string'
        ? parseStrictJson(decodeSource(await verified.read(view.geometry)))
        : view.geometry;
    const geometry = parseGeometry2D(geometryValue, pins);
    const descriptors = verified.manifest.properties ?? {};
    let resolvedProps: Readonly<Record<string, unknown>>;
    try {
      const resolution = await resolveInstanceProperties({
        instanceId: FUSED_PLACEMENT_PREVIEW_ID,
        package: verified,
        descriptors,
        overrides: {},
        irProperties: new Map<string, never>(),
        pointer: ['instances', '0', 'properties'],
        ...(options.resolveResource === undefined
          ? {}
          : { resolveResource: options.resolveResource }),
        ...(options.readDisk === undefined ? {} : { readDisk: options.readDisk }),
        ...(options.programs === undefined ? {} : { programs: options.programs }),
      });
      resolvedProps = resolution.props;
    } catch (cause) {
      const detail =
        cause instanceof PreparationError
          ? cause.problems
              .map(
                (problem) =>
                  `${problem.code}${problem.pointer === '' ? '' : ` at ${problem.pointer}`}: ${problem.message}`,
              )
              .join('; ')
          : messageOf(cause);
      throw new FusedBridgeError(
        'runtime/presentation-failed',
        `Presentation properties of "${FUSED_PLACEMENT_PREVIEW_ID}" cannot be resolved: ${detail}`,
        { instanceId: FUSED_PLACEMENT_PREVIEW_ID },
      );
    }
    return {
      instanceId: FUSED_PLACEMENT_PREVIEW_ID,
      device: lock.id,
      lock,
      geometry,
      view: view.entry,
      props: presentationProps(resolvedProps, descriptors),
      methods: Object.keys(verified.manifest.model?.methods ?? {}),
      events: Object.keys(verified.manifest.model?.events ?? {}),
    };
  }

  async function preparePlacementPreview(lock: DeviceLock): Promise<void> {
    const activeEdit = (): boolean => !closed && mode !== 'run';
    assertOpen();
    if (mode === 'run') {
      throw new FusedBridgeError(
        'runtime/unavailable-state',
        'A placement preview requires an edit presentation.',
      );
    }
    cancelWarmup();
    const instance = await describePlacementPreview(lock);
    assertOpen();
    if (!activeEdit()) return;
    if (instance === undefined) {
      await displayHost.releasePreview();
      return;
    }
    await displayHost.preparePreview(instance);
    if (activeEdit()) {
      await displayHost.renderPreview();
    }
  }

  function assertRun(operation: string): void {
    assertOpen();
    if (mode !== 'run') {
      throw new FusedBridgeError(
        'runtime/unavailable-state',
        `${operation} requires a run session; prepare the run mode first.`,
      );
    }
  }

  function getModel(instanceId: string): IFusedModelClient {
    if (closed || mode !== 'run') {
      throw new FusedBridgeError(
        'model/disconnected',
        'No model is mounted: the fused runtime is not in run mode.',
        { instanceId },
      );
    }
    const instance = prepared.find((entry) => entry.instanceId === instanceId);
    if (instance === undefined) {
      throw new FusedBridgeError(
        'model/unknown-instance',
        `No live model for instance "${instanceId}".`,
        { instanceId },
      );
    }
    let client = clients.get(instanceId);
    if (client === undefined) {
      client = models.client(instance);
      clients.set(instanceId, client);
    }
    return client;
  }

  async function prepareDisplay(
    input: IFusedDisplayPrepareInput,
  ): Promise<readonly IFusedInstancePresentation[]> {
    assertOpen();
    if (input.mode === 'edit') finishStartup('cancelled');
    const startupAttempt =
      input.mode === 'run' ? beginStartup('start', input.requestedAt) : undefined;
    try {
      return await prepareMode(input, startupAttempt);
    } catch (cause) {
      if (startup === startupAttempt) finishStartup('failure', cause);
      throw cause;
    }
  }

  async function prepareMode(
    input: IFusedDisplayPrepareInput,
    startupAttempt: IStartup | undefined,
    modeOptions?: { readonly startPaused?: boolean; readonly restoreDebug?: boolean },
  ) {
    const attempt = ++preparation;
    const prevResetReloading = resetReloading;
    if (modeOptions?.restoreDebug) resetReloading = true;
    try {
      const current = (): boolean => !closed && attempt === preparation;
      const maxVirtualTimePs =
        input.mode === 'run' && options.resolveMaxVirtualTimePs
          ? await options.resolveMaxVirtualTimePs(options.document)
          : undefined;
      if (!current()) return prepared;
      if (maxVirtualTimePs !== undefined) timePs(maxVirtualTimePs);
      connection.audio.suspend();
      connection.audio.clear();
      if (mode === 'run' && deviceState !== undefined) await pause();
      if (!current()) return prepared;
      const releaseBeforePreparing = mode === 'run' && options.writeDisk !== undefined;
      if (releaseBeforePreparing) {
        // Finish the current session before a new preparation can read its deviceData images.
        await mapWireFailure(() => connection.simulation.dispose());
        if (!current()) return prepared;
      }
      if (input.mode === 'run' && stopProgramChanges === undefined) {
        // 没有变更通知：进入运行前先作废缓存的程序产物，下一次解析才拿得到新固件。
        await mapWireFailure(() => connection.simulation.invalidatePrograms());
      }
      const boot = input.mode === 'run' ? await deviceState?.read() : undefined;
      if (!current()) return prepared;
      const context = observation();
      const described = await mapWireFailure(() =>
        connection.simulation.prepare({
          document: options.document,
          mode: input.mode,
          preparationId: attempt,
          ...(context === undefined ? {} : { observation: context }),
          ...(boot === undefined ? {} : { deviceState: boot.requests.map(copyImage) }),
        }),
      );
      if (!current()) return prepared;
      if (input.mode === 'edit') {
        // Edit mode mounts presentation only: the models are released before any view is created.
        if (!releaseBeforePreparing) {
          await mapWireFailure(() => connection.simulation.dispose());
          if (!current()) return prepared;
        }
        deviceState?.clear();
        sessionId = undefined;
        runId = undefined;
        clearDebugSession('Exited run mode.');
      }
      // Factories run before the models exist, so their subscriptions observe the initial events.
      await displayHost.prepare({ mode: input.mode }, described.instances);
      if (!current()) return prepared;
      if (input.mode === 'run') {
        const rollback =
          boot === undefined
            ? undefined
            : deviceState?.activate(attempt, boot.slots, described.deviceState ?? []);
        try {
          const loaded = await mapWireFailure(() =>
            connection.simulation.load({
              document: options.document,
              step: options.step,
              maxVirtualTimePs,
              preparationId: attempt,
              writableDisks: options.writeDisk !== undefined,
              ...(context === undefined ? {} : { observation: context }),
              ...(boot === undefined
                ? {}
                : {
                    deviceState: boot.requests.map(copyImage),
                    stateGeneration: attempt,
                  }),
              ...(options.simulationPacing === undefined
                ? {}
                : { simulationPacing: options.simulationPacing }),
              ...(options.batchExecution === undefined
                ? {}
                : { batchExecution: options.batchExecution }),
              ...(options.wasmShards === undefined ? {} : { wasmShards: options.wasmShards }),
            }),
          );
          if (!current()) return prepared;
          setState(loaded);
        } catch (cause) {
          if (mode !== 'run') guestDebugTargets = EMPTY_DEBUG_TARGETS;
          if (current()) rollback?.();
          // The factories of a session that never mounted must not keep drawing a dead model lane.
          if (current()) {
            await displayHost
              .prepare({ mode: mode ?? input.mode }, prepared)
              .catch(() => undefined);
            if (mode === 'run') await displayHost.activate().catch(() => undefined);
          }
          throw cause;
        }
      }
      prepared = described.instances;
      mode = input.mode;
      clients.clear();
      // `initialize` runs after the models mounted and delivered their initial events.
      await displayHost.activate();
      if (!current()) return prepared;
      // Static views need an initial frame even when they never invalidate themselves.
      displayHost.display.invalidate();
      if (input.mode === 'run') {
        if (!resetReloading) {
          publishDebugTargets(guestDebugTargets);
        }
        if (modeOptions?.restoreDebug) {
          await restoreSavedDebugConfig();
          if (!current()) return prepared;
        }
        if (maxVirtualTimePs === 0) {
          options.onTimeLimitReached?.({ nowPs: maxVirtualTimePs, maxVirtualTimePs });
        }
        if (!modeOptions?.startPaused) {
          // A run session starts advancing once every presentation subscribed to its model.
          await startAdvancing(startupAttempt);
        }
      }
      return prepared;
    } finally {
      resetReloading = prevResetReloading;
    }
  }

  /**
   * Translates the boot path in the background, for a run the user has not started yet.
   *
   * Only meaningful in edit mode: a mounted run session is already translated. The guest releases
   * the throwaway session it builds, so nothing of it survives except the generated code.
   */
  async function warmup(): Promise<void> {
    assertOpen();
    if (mode !== 'edit') return;
    const context = observation();
    await mapWireFailure(() =>
      connection.simulation.warmup({
        document: options.document,
        step: options.step,
        ...(context === undefined ? {} : { observation: context }),
        ...(options.batchExecution === undefined ? {} : { batchExecution: options.batchExecution }),
        ...(options.wasmShards === undefined ? {} : { wasmShards: options.wasmShards }),
      }),
    );
  }

  function cancelWarmup(): void {
    if (closed) return;
    void connection.simulation.cancelWarmup().catch(() => undefined);
  }

  async function resume(): Promise<void> {
    assertRun('resume');
    if (state.status === 'starting' || state.status === 'running' || startup?.awaitingFirstStep)
      return;
    const attempt = beginStartup('resume');
    try {
      await startAdvancing(attempt);
    } catch (cause) {
      if (startup === attempt) finishStartup('failure', cause);
      throw cause;
    }
  }

  async function pause(): Promise<void> {
    if (closed || mode !== 'run') return;
    await mapWireFailure(() => connection.simulation.pause());
    if (startup?.awaitingFirstStep) finishStartup('cancelled');
    await deviceState?.checkpoint(
      state.status === 'faulted'
        ? undefined
        : (id, method) => mapWireFailure(() => connection.simulation.call(id, method, null)),
    );
  }

  async function step(): Promise<void> {
    assertRun('step');
    const next = await mapWireFailure(() => connection.simulation.step());
    setState(next);
  }

  async function reset(): Promise<void> {
    assertRun('reset');
    if (deviceState !== undefined || options.resolveMaxVirtualTimePs !== undefined) {
      await prepareDisplay({ mode: 'run' });
      return;
    }
    const startupAttempt = beginStartup('restart');
    try {
      await resetModels(startupAttempt);
    } catch (cause) {
      if (startup === startupAttempt) finishStartup('failure', cause);
      throw cause;
    }
  }

  async function resetModels(
    startupAttempt: IStartup | undefined,
    halt = false,
  ): Promise<DebugStopEvent | undefined> {
    connection.audio.suspend();
    connection.audio.clear();
    const attempt = ++preparation;
    const current = (): boolean => !closed && attempt === preparation;
    const instances = prepared;
    // The rebuilt presentation subscribes first; the replacement models then deliver initial events.
    await displayHost.prepare({ mode: 'run' }, instances);
    if (!current()) return undefined;
    clients.clear();
    await mapWireFailure(() => connection.simulation.reset());
    if (!current()) return undefined;
    await displayHost.activate();
    if (!current()) return undefined;
    displayHost.display.invalidate();
    if (halt) {
      return await mapWireFailure(() => connection.debug.finishReset(true));
    }
    await mapWireFailure(() => connection.debug.finishReset(false));
    await startAdvancing(startupAttempt);
    return undefined;
  }

  function dispose(): Promise<void> {
    if (disposal !== undefined) return disposal;
    disposal = control(async () => {
      const hadRunSession = mode === 'run';
      if (deviceState !== undefined) await pause();
      if (!hadRunSession) cancelWarmup();
      closed = true;
      finishStartup('cancelled');
      clearDebugSession('The fused runtime is disposed.');
      connection.audio.dispose();
      stopDeviceState?.();
      deviceState?.dispose();
      const problems: unknown[] = [];
      // Presentation first: input stops and views release before the models go away.
      try {
        await displayHost.dispose();
      } catch (cause) {
        problems.push(cause);
      }
      if (hadRunSession) {
        try {
          await mapWireFailure(() => connection.simulation.dispose());
        } catch (cause) {
          problems.push(cause);
        }
      }
      try {
        stopState();
      } catch (cause) {
        problems.push(cause);
      }
      try {
        stopProgramChanges?.();
      } catch (cause) {
        problems.push(cause);
      }
      try {
        stopDebugTargets();
      } catch (cause) {
        problems.push(cause);
      }
      try {
        stopDebugStop();
      } catch (cause) {
        problems.push(cause);
      }
      try {
        stopDebugContinue();
      } catch (cause) {
        problems.push(cause);
      }
      models.dispose();
      try {
        await connection.dispose();
      } catch (cause) {
        problems.push(cause);
      }
      debugTargetsEmitter.dispose();
      debugStopEmitter.dispose();
      debugContinueEmitter.dispose();
      states.dispose();
      diagnostics.dispose();
      overlays.dispose();
      if (problems.length > 0) {
        throw new AggregateError(problems, 'The fused runtime failed to release every resource.');
      }
    }).catch((cause: unknown) => {
      if (!closed) disposal = undefined;
      throw cause;
    });
    return disposal;
  }
}

function parseResetHalt(options: DebugResetOptions | undefined): boolean {
  if (options === undefined) return false;
  if (typeof options !== 'object' || options === null) {
    throw new FusedBridgeError('debug/invalid-options', 'reset options must be an object.');
  }
  if (options.halt !== undefined && typeof options.halt !== 'boolean') {
    throw new FusedBridgeError('debug/invalid-options', 'reset option "halt" must be a boolean.');
  }
  return options.halt ?? false;
}

function copyImage<T extends { readonly image?: Uint8Array }>(entry: T): T {
  return entry.image === undefined ? entry : { ...entry, image: entry.image.slice() };
}
