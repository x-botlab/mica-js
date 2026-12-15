/**
 * Production headless runtime of the fused device contract (RFC 0025).
 *
 * The runtime owns one document snapshot, one prepared set of package bytes and one simulator
 * board. It runs in the caller's thread, reuses the production simulator and its electrical solver,
 * loads models through the caller-supplied `loadModule` and serializes every state change at a safe
 * boundary: method calls, `step`, `resume`, `pause`, `reset` and `dispose` never interleave.
 */
import { MAX_TIME_PS, timePs } from '@mica-js/core';
import type { TimePs } from '@mica-js/core';
import { Emitter } from '@mica-js/core/lifecycle';
import type { Event } from '@mica-js/core/lifecycle';
import type { DeviceRegistry, FusedDocument, PackageFiles, Value } from '@mica-js/document/fused';
import { SimulationError, createBoard, createDeviceLibrary } from '@mica-js/simulator';
import type { Board, DeviceLibraryEntry } from '@mica-js/simulator';
import {
  CompositeFlattenError,
  buildFlattenedBoardPlan,
  type CompositeAttachment,
  type FlattenedBoardPlan,
} from './composite.js';
import { diagnostic, FusedRuntimeError } from './diagnostics.js';
import type { DiagnosticSink, RuntimeDiagnostic } from './diagnostics.js';
import {
  normalizeBreakpoints,
  normalizeExceptionFilters,
  snapshotDisassembly,
  snapshotExecutionState,
  snapshotRegisterGroups,
  snapshotRegisterValues,
  snapshotVerifiedBreakpoints,
  validateDisassembleArgs,
  validateMemoryRead,
  validateResetOptions,
  validateStepOptions,
  type DebugContinueEvent,
  type DebugExecutionState,
  type DebugResetOptions,
  type DebugStepOptions,
  type DebugStepResult,
  type DebugStopEvent,
  type DebugTargetDescriptor,
  type DisassembledInstruction,
  type IWorkbenchDebugService,
  type MachineBreakpoint,
  type ModelDebugTarget,
  type VerifiedBreakpoint,
} from './debug.js';
import type { BoardTrapEvent } from '@mica-js/simulator';
import type { Disposable } from '@mica-js/core/lifecycle';
import { ModelBinding, ModelDisconnectedError, ModelFault } from './models.js';
import {
  MethodError,
  isMethodError,
  type ModelNetworkBridge,
  type ModelPhysicsBridge,
} from './model.js';
import type { RuntimeModelClient, RuntimeModelEvent } from './models.js';
import { MICA_HOST_API_VERSION } from './package.js';
import { prepareFusedSession } from './prepare.js';
import type { PreparedSession } from './prepare.js';
import type { DiskReader, DiskWriter, ResourceResolver } from './properties.js';
import { snapshotValue } from './values.js';

export { FusedRuntimeError };

export interface HeadlessRuntimePhysicsHooks {
  /** Returns the per-instance synchronous physics bridge injected into `ModelContext.physics`. */
  getBridge(instanceId: string): ModelPhysicsBridge | undefined;
  /** Advances the physics world synchronously after each electrical step. */
  step(stepSec: number): void;
  /** Invoked synchronously after `syncPhysics()` completes for the current step. */
  afterSyncPhysics?(simTime: TimePs, stepSec: number): void;
  /** Hands the post-physics callback to a host that supplies physics feedback out of process. */
  deferFeedback?(sync: () => Promise<void>): void;
  /** Resets the physics world synchronously during `runtime.reset()`. */
  reset?(): void;
  /** Releases physics resources during `runtime.dispose()`. */
  dispose?(): void;
}

/** Synchronous L2 Ethernet II network hooks injected into `ModelContext.net` (RFC 0036). */
export interface HeadlessRuntimeNetworkHooks {
  /** Returns the per-instance network bridge injected into `ModelContext.net`. */
  getBridge(instanceId: string): ModelNetworkBridge | undefined;
  /** Delivers queued RX frames & link changes synchronously at each step boundary. */
  deliverRx?(): void;
  /** Flushes queued TX frames non-blockingly after each step settles. */
  flushTx?(): void;
  /** Resets L2 port state & rings during `runtime.reset()`. */
  reset?(): void;
  /** Releases network resources during `runtime.dispose()`. */
  dispose?(): void;
}

export interface HeadlessRuntimeOptions {
  /** Fused `.sch` version 2 document; snapshotted before anything runs. */
  readonly document: FusedDocument;
  /** Resolves the locked packages of this document. */
  readonly registry: DeviceRegistry;
  /** Loads one declared package entry; explicit and in-process, no implicit resolution. */
  readonly loadModule: (files: PackageFiles, path: string) => Promise<unknown>;
  /** Fixed positive step of every advance; constant for the whole session. */
  readonly step: TimePs;
  /** Absolute inclusive virtual-time ceiling, also applied to debugger advancement. */
  readonly maxVirtualTimePs?: TimePs | undefined;
  /** Explicit resolver of asset-library property resources. */
  readonly resolveResource?: ResourceResolver;
  /** Reads `deviceData/` images of the document sibling directory (RFC 0029). */
  readonly readDisk?: DiskReader;
  /** Per-instance resolved binary properties for this run. */
  readonly binaryOverrides?: ReadonlyMap<string, ReadonlyMap<string, Uint8Array>>;
  /** Saves changed writable `deviceData/` images when the session ends. */
  readonly writeDisk?: DiskWriter;
  /** Program project and template sources. */
  readonly programs?: import('./program.js').ProgramSources;
  /** Observer of every model event, installed before model initialization. */
  readonly onModelEvent?: (event: RuntimeModelEvent) => void;
  /** Receives preparation and runtime diagnostics that have no event subscriber yet. */
  readonly onDiagnostic?: DiagnosticSink;
  /**
   * Explicit simulator batch-execution switch; omitted uses the board default.
   * Validated before preparation, forwarded to every board this session creates and kept across reset.
   */
  readonly batchExecution?: boolean;
  /** Synchronous lockstep physics world hooks for 3D co-simulation (RFC 0032). */
  readonly physics?: HeadlessRuntimePhysicsHooks;
  /** Optional host-backed L2 Ethernet network hooks (RFC 0036). */
  readonly network?: HeadlessRuntimeNetworkHooks;
  /**
   * Explicit simulator Wasm hot-shard & switched-bridge switch; omitted uses the board default.
   * Validated before preparation, forwarded to every board this session creates and kept across reset.
   */
  readonly wasmShards?: boolean;
  /** Optional predicate returning true when an external driver continuously steps this runtime. */
  readonly isExternallyRunning?: () => boolean;
}

export interface RuntimeState {
  readonly status: 'running' | 'paused' | 'faulted' | 'disposed';
  readonly simTime: TimePs;
}

export interface RuntimePinSample {
  readonly instanceId: string;
  readonly pin: string;
  readonly voltage: number | null;
  readonly level: 'low' | 'high' | 'unknown';
  readonly status: 'valid' | 'floating';
}

export interface HeadlessRuntime {
  getState(): RuntimeState;
  readonly onDidChangeState: Event<RuntimeState>;
  readonly onDidReportDiagnostic: Event<RuntimeDiagnostic>;
  /** Host client of one modeled instance; the same instance id keeps one client per session. */
  getModel(instanceId: string): RuntimeModelClient;
  /** Snapshots the live voltage, digital level, and drive status of every board pin. */
  readPinSamples?(): readonly RuntimePinSample[];
  /** Machine-level debugging service for external IDE/DAP hosts (RFC 0034). */
  readonly debug: IWorkbenchDebugService;
  /**
   * Advances one fixed step; only valid while paused.
   *
   * `by` advances a fraction of the configured step instead of all of it, so a host can spread the
   * first step — which translates the whole boot path — across several turns of the event loop.
   * Repeated fractions must add up to exactly one step for the time base to stay on the grid.
   */
  step(by?: TimePs): Promise<void>;
  /** Starts continuous fixed-step advancement and resolves after the first step. */
  resume(): Promise<void>;
  /** Stops advancement synchronously, keeping models, listeners and view state. */
  pause(): void;
  /** Replaces the session with fresh models built from the same captured bytes and modules. */
  reset(): Promise<void>;
  /** Releases the board, models, listeners and emitters; safe to call more than once. */
  dispose(options?: { readonly saveDisks?: boolean }): Promise<void>;
}

const DISCONNECTED = 'model/disconnected';
const EMPTY_FILTERS: readonly [] = Object.freeze([]);

interface LiveDebugTarget {
  readonly descriptor: DebugTargetDescriptor;
  readonly target: ModelDebugTarget;
}

interface PendingStepTracker {
  readonly instanceId: string;
  readonly armedSession: Session;
  readonly deadline: number;
  readonly resolve: (result: DebugStepResult) => void;
  readonly reject: (reason: Error) => void;
  settled: boolean;
}

class Session {
  readonly board: Board;
  readonly #plan: FlattenedBoardPlan;
  readonly #bindings = new Map<string, ModelBinding>();
  readonly #compositeBindings: ModelBinding[] = [];
  readonly #compositeAttachments: readonly CompositeAttachment[];
  readonly #subInstanceToOuter: ReadonlyMap<string, string>;
  readonly #debugSimInstanceIds = new Map<string, readonly string[]>();
  readonly #debugTargets = new Map<string, LiveDebugTarget>();
  readonly #debugDescriptors: readonly DebugTargetDescriptor[];

  constructor(prepared: PreparedSession, hooks: SessionHooks) {
    const directBindings = new Map<string, ModelBinding>();
    const createBinding = (
      instance: PreparedSession['instances'][number],
      factory?: import('./models.js').FusedModelFactory,
    ): ModelBinding => {
      const device = prepared.devices.get(instance.deviceId);
      const definition = device?.package.manifest.model;
      if (definition === undefined) {
        throw new Error(`Missing model manifest for "${instance.deviceId}"`);
      }
      const physics = hooks.physics?.getBridge(instance.instanceId);
      const net = hooks.network?.getBridge(instance.instanceId);
      return new ModelBinding({
        instanceId: instance.instanceId,
        methods: definition.methods ?? {},
        events: definition.events ?? {},
        types: definition.types ?? {},
        ...(definition.debug === undefined ? {} : { debug: definition.debug }),
        props: instance.props,
        ...(factory === undefined ? {} : { factory }),
        report: hooks.report,
        blocked: hooks.blocked,
        now: hooks.now,
        ...(hooks.observer === undefined ? {} : { observer: hooks.observer }),
        ...(physics === undefined ? {} : { physics }),
        ...(net === undefined ? {} : { net }),
      });
    };

    for (const instance of prepared.instances) {
      const device = prepared.devices.get(instance.deviceId);
      const model = device?.model;
      if (model === undefined || model.kind !== 'device') {
        continue;
      }
      const binding = createBinding(instance, model.create);
      this.#bindings.set(instance.instanceId, binding);
      directBindings.set(instance.instanceId, binding);
    }

    const plan = buildFlattenedBoardPlan(prepared, directBindings, (instance) => {
      const binding = createBinding(instance);
      this.#bindings.set(instance.instanceId, binding);
      this.#compositeBindings.push(binding);
      return binding;
    });
    this.#subInstanceToOuter = plan.subInstanceToOuter;
    this.#compositeAttachments = plan.compositeAttachments;
    this.#plan = plan;

    try {
      this.board = createBoard(
        createDeviceLibrary(plan.entries as DeviceLibraryEntry[]),
        plan.description,
        {
          ...(hooks.batchExecution === undefined ? {} : { batchExecution: hooks.batchExecution }),
          ...(hooks.wasmShards === undefined ? {} : { wasmShards: hooks.wasmShards }),
        },
      );
    } catch (cause) {
      if (cause instanceof SimulationError && cause.diagnostic.instanceId !== undefined) {
        const mapped = plan.subInstanceToOuter.get(cause.diagnostic.instanceId);
        if (mapped !== undefined) {
          throw new SimulationError({ ...cause.diagnostic, instanceId: mapped });
        }
      }
      throw cause;
    }

    const descriptors: DebugTargetDescriptor[] = [];
    const compositeDebugSubIds = new Map<string, readonly string[]>();
    try {
      for (const attachment of plan.compositeAttachments as readonly CompositeAttachment[]) {
        attachment.binding.attachComposite((events) =>
          attachment.definition.bind({
            props: attachment.instance.props,
            events,
            subModels: attachment.subModels,
          }),
        );
        attachment.flushStartupEvents();
        compositeDebugSubIds.set(attachment.instance.instanceId, attachment.debugSimInstanceIds());
      }
      for (const instance of prepared.instances) {
        const device = prepared.devices.get(instance.deviceId);
        const debugDecl = device?.package.manifest.model?.debug;
        if (debugDecl === undefined) continue;
        const binding = this.#bindings.get(instance.instanceId);
        const initialTarget = binding?.debug;
        if (binding === undefined || initialTarget === undefined) {
          throw new ModelFault(
            'model/invalid-interface',
            `Model ${instance.instanceId} declares model.debug but exposes no debug target`,
          );
        }
        let registerGroups: ReturnType<typeof snapshotRegisterGroups>;
        try {
          registerGroups = snapshotRegisterGroups(
            instance.instanceId,
            initialTarget.describeRegisters(),
          );
        } catch (cause) {
          const message = `Debug target ${instance.instanceId} describeRegisters() failed: ${messageOf(cause)}`;
          hooks.report(diagnostic('model/invalid-interface', message, instance.instanceId));
          throw new ModelFault('model/invalid-interface', message);
        }
        const programMeta =
          debugDecl.programProperty === undefined
            ? undefined
            : instance.programs?.[debugDecl.programProperty];
        const descriptor: DebugTargetDescriptor = Object.freeze({
          instanceId: instance.instanceId,
          ...(instance.designator === undefined ? {} : { designator: instance.designator }),
          deviceId: instance.deviceId,
          kind: debugDecl.kind,
          architecture: debugDecl.architecture,
          ...(debugDecl.chip === undefined ? {} : { chip: debugDecl.chip }),
          endianness: debugDecl.endianness,
          addressBits: debugDecl.addressBits,
          ...(debugDecl.programProperty === undefined
            ? {}
            : { programProperty: debugDecl.programProperty }),
          ...(programMeta === undefined ? {} : { programRef: programMeta.reference }),
          ...(programMeta?.fingerprint === undefined
            ? {}
            : { programFingerprint: programMeta.fingerprint }),
          addressSpaces: debugDecl.addressSpaces,
          exceptionFilters: debugDecl.exceptionFilters ?? EMPTY_FILTERS,
          capabilities: debugDecl.capabilities,
          registerGroups,
        });
        descriptors.push(descriptor);
        this.#debugSimInstanceIds.set(
          instance.instanceId,
          Object.freeze(compositeDebugSubIds.get(instance.instanceId) ?? [instance.instanceId]),
        );
        this.#debugTargets.set(instance.instanceId, {
          descriptor,
          get target(): ModelDebugTarget {
            const current = binding.debug;
            if (current === undefined) {
              throw new ModelDisconnectedError();
            }
            return current;
          },
        });
      }
    } catch (cause) {
      try {
        this.disposeOuterBindings();
      } catch {
        /* Preserve the primary attachment error. */
      }
      try {
        this.board.dispose();
      } catch {
        /* Preserve the primary attachment error. */
      }
      this.invalidate();
      throw cause;
    }
    this.#debugDescriptors = Object.freeze(descriptors);
  }

  debugDescriptors(): readonly DebugTargetDescriptor[] {
    return this.#debugDescriptors;
  }

  debugTarget(instanceId: string): LiveDebugTarget | undefined {
    return this.#debugTargets.get(instanceId);
  }

  debugSimInstanceIds(outerId: string): readonly string[] {
    return this.#debugSimInstanceIds.get(outerId) ?? [];
  }

  resetSimInstance(simId: string): void {
    this.#plan.prepareInstanceReset(simId);
    try {
      this.board.resetInstance(simId);
    } finally {
      this.#plan.finishInstanceReset(simId);
    }
  }

  binding(instanceId: string): ModelBinding | undefined {
    return this.#bindings.get(instanceId);
  }

  syncPhysics(simTime: TimePs): void {
    for (const binding of this.#bindings.values()) {
      binding.syncPhysics(simTime);
    }
  }

  outerInstanceId(instanceId: string | undefined): string | undefined {
    if (instanceId === undefined) return undefined;
    return this.#subInstanceToOuter.get(instanceId) ?? instanceId;
  }

  disposeOuterBindings(): void {
    for (const attachment of this.#compositeAttachments) {
      attachment.release();
    }
    for (const binding of this.#compositeBindings) {
      binding.dispose();
    }
  }

  invalidate(): void {
    for (const binding of this.#bindings.values()) {
      binding.invalidate();
    }
    this.#debugTargets.clear();
    this.#debugSimInstanceIds.clear();
    this.#bindings.clear();
    this.#compositeBindings.length = 0;
  }
}

interface SessionHooks {
  readonly observer?: (event: RuntimeModelEvent) => void;
  readonly report: (entry: RuntimeDiagnostic) => void;
  readonly blocked: () => string | undefined;
  readonly now: () => TimePs;
  readonly batchExecution?: boolean;
  readonly physics?: HeadlessRuntimePhysicsHooks;
  readonly network?: HeadlessRuntimeNetworkHooks;
  readonly wasmShards?: boolean;
}

class HeadlessRuntimeImpl implements HeadlessRuntime {
  readonly #prepared: PreparedSession;
  readonly #step: number;
  readonly #maxVirtualTimePs: TimePs | undefined;
  readonly #batchExecution: boolean | undefined;
  readonly #physics: HeadlessRuntimePhysicsHooks | undefined;
  readonly #network: HeadlessRuntimeNetworkHooks | undefined;
  readonly #wasmShards: boolean | undefined;
  readonly #isExternallyRunning: (() => boolean) | undefined;
  readonly #onModelEvent: ((event: RuntimeModelEvent) => void) | undefined;
  readonly #onDiagnostic: DiagnosticSink | undefined;
  readonly #writeDisk: DiskWriter | undefined;
  readonly #stateEmitter = new Emitter<RuntimeState>();
  readonly #diagnosticEmitter = new Emitter<RuntimeDiagnostic>();
  readonly #debugTargetsEmitter = new Emitter<readonly DebugTargetDescriptor[]>();
  readonly #debugStopEmitter = new Emitter<DebugStopEvent>();
  readonly #debugContinueEmitter = new Emitter<DebugContinueEvent>();
  readonly #queue: (() => void)[] = [];
  readonly #savedBreakpoints = new Map<
    string,
    readonly (MachineBreakpoint & { readonly addressSpace: string })[]
  >();
  readonly #verifiedBreakpoints = new Map<string, readonly VerifiedBreakpoint[]>();
  readonly #savedExceptionFilters = new Map<string, readonly string[]>();
  readonly #lastStopByTarget = new Map<string, DebugStopEvent>();
  readonly #pendingSteps = new Map<string, PendingStepTracker>();
  readonly #pendingTraps: BoardTrapEvent[] = [];
  #trapSubscription: Disposable | undefined;
  #status: RuntimeState['status'] = 'paused';
  #session: Session | undefined;
  #pumping = false;
  #pumpDone: Promise<void> | undefined;
  #resetLock: Promise<void> = Promise.resolve();
  #modelInputAllowed = false;
  #disposal: Promise<void> | undefined;

  readonly onDidChangeState: Event<RuntimeState> = this.#stateEmitter.event;
  readonly onDidReportDiagnostic: Event<RuntimeDiagnostic> = this.#diagnosticEmitter.event;
  readonly debug: IWorkbenchDebugService;

  constructor(
    prepared: PreparedSession,
    options: HeadlessRuntimeOptions,
    step: number,
    batchExecution: boolean | undefined,
    wasmShards: boolean | undefined,
  ) {
    this.#prepared = prepared;
    this.#step = step;
    this.#maxVirtualTimePs = options.maxVirtualTimePs;
    this.#batchExecution = batchExecution;
    this.#physics = options.physics;
    this.#network = options.network;
    this.#wasmShards = wasmShards;
    this.#isExternallyRunning = options.isExternallyRunning;
    this.#onModelEvent = options.onModelEvent;
    this.#onDiagnostic = options.onDiagnostic;
    this.#writeDisk = options.writeDisk;
    this.#mountSession(this.#createSession());
    this.debug = Object.freeze({
      getTargets: (): readonly DebugTargetDescriptor[] =>
        this.#status === 'disposed' ? [] : (this.#session?.debugDescriptors() ?? []),
      onDidChangeTargets: this.#debugTargetsEmitter.event,
      onDidStop: this.#debugStopEmitter.event,
      onDidContinue: this.#debugContinueEmitter.event,
      setBreakpoints: (instanceId: string, breakpoints: readonly MachineBreakpoint[]) =>
        this.#debugSetBreakpoints(instanceId, breakpoints),
      setExceptionBreakpoints: (instanceId: string, filters: readonly string[]) =>
        this.#debugSetExceptionBreakpoints(instanceId, filters),
      pause: (instanceId: string) => this.#debugPause(instanceId),
      continue: (instanceId: string) => this.#debugContinue(instanceId),
      stepInstruction: (instanceId: string, stepOptions?: DebugStepOptions) =>
        this.#debugStepInstruction(instanceId, stepOptions),
      reset: (instanceId: string, resetOptions?: DebugResetOptions) =>
        this.#debugReset(instanceId, resetOptions),
      getExecutionState: (instanceId: string) => this.#debugGetExecutionState(instanceId),
      readRegisters: (instanceId: string, groupId?: string) =>
        this.#debugReadRegisters(instanceId, groupId),
      readMemory: (instanceId: string, addressSpace: string, address: number, length: number) =>
        this.#debugReadMemory(instanceId, addressSpace, address, length),
      disassemble: (instanceId: string, address: number, count: number) =>
        this.#debugDisassemble(instanceId, address, count),
    });
  }

  getState(): RuntimeState {
    const simTime = timePs(this.#session?.board.time ?? 0);
    return Object.freeze({ status: this.#status, simTime });
  }

  readPinSamples(): readonly RuntimePinSample[] {
    return this.#session?.board.readPinSamples?.() ?? [];
  }

  getModel(instanceId: string): RuntimeModelClient {
    if (this.#status === 'disposed') {
      throw new FusedRuntimeError(
        DISCONNECTED,
        'The runtime is disposed; no model client is available.',
        instanceId,
      );
    }
    const binding = this.#session?.binding(instanceId);
    if (binding === undefined) {
      throw new FusedRuntimeError(
        'model/unknown-instance',
        `No live model for instance "${instanceId}"; modeled instance ids are declared by the document.`,
        instanceId,
      );
    }
    return binding.client((name, params) => this.#invokeFromClient(binding, name, params));
  }

  async step(by?: TimePs): Promise<void> {
    this.#assertAdvanceAllowed('step');
    if (this.#status === 'running') {
      throw new FusedRuntimeError(
        'runtime/unavailable-state',
        'step requires the paused state; pause the runtime first.',
      );
    }
    const amount = by === undefined ? this.#step : timePs(by);
    if (amount <= 0 || amount > this.#step) {
      throw new FusedRuntimeError(
        'runtime/invalid-time',
        `step(by) must advance between 1 and ${this.#step} ps, received ${amount}.`,
      );
    }
    await this.#schedule(() => {
      this.#advance(amount);
    });
  }

  async resume(): Promise<void> {
    this.#assertAdvanceAllowed('resume');
    if (this.#status === 'running' || this.getState().simTime === this.#maxVirtualTimePs) {
      return;
    }
    this.#setStatus('running');
    await this.#schedule(() => {
      if (this.#status === 'running') {
        this.#advance();
      }
    });
  }

  pause(): void {
    if (this.#status === 'running') {
      this.#setStatus('paused');
    }
  }

  async reset(): Promise<void> {
    if (this.#status === 'disposed') {
      throw new FusedRuntimeError('runtime/unavailable-state', 'The runtime is disposed.');
    }
    await this.#runResetLocked(async () => {
      if (this.#status === 'disposed') {
        throw new FusedRuntimeError('runtime/unavailable-state', 'The runtime is disposed.');
      }
      this.#cancelAllPendingSteps('debug/disconnected', 'Debug step invalidated by reset.');
      this.#setStatus('paused');
      await this.#settle();
      if (this.#isDisposed()) {
        throw new FusedRuntimeError('runtime/unavailable-state', 'The runtime is disposed.');
      }
      const resumedIds = this.#rebuildSession();
      this.#emitState();
      const simTime = timePs(this.#session?.board.time ?? 0);
      for (const instanceId of resumedIds) {
        this.#debugContinueEmitter.fire(Object.freeze({ instanceId, simTime }));
      }
    });
  }

  #isDisposed(): boolean {
    return this.#status === 'disposed';
  }

  #runResetLocked<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#resetLock.then(fn, fn);
    this.#resetLock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  #mountSession(session: Session): void {
    this.#trapSubscription?.dispose();
    this.#trapSubscription = session.board.onDidTrap((trap) => {
      if (this.#session === session) {
        this.#pendingTraps.push(trap);
      }
    });
    this.#session = session;
  }

  #cancelAllPendingSteps(
    code: 'debug/disconnected' | 'debug/execution-failed',
    reason: string,
  ): void {
    for (const [instanceId, tracker] of [...this.#pendingSteps]) {
      this.#pendingSteps.delete(instanceId);
      if (tracker.settled) continue;
      tracker.settled = true;
      tracker.reject(new FusedRuntimeError(code, reason, instanceId));
    }
  }

  #rebuildSession(): readonly string[] {
    const previous = this.#session;
    const previouslyHalted: string[] = [];
    if (previous !== undefined) {
      for (const descriptor of previous.debugDescriptors()) {
        const live = previous.debugTarget(descriptor.instanceId);
        if (live === undefined) continue;
        try {
          if (
            live.target.getExecutionState().halted ||
            this.#lastStopByTarget.has(descriptor.instanceId)
          ) {
            previouslyHalted.push(descriptor.instanceId);
          }
        } catch {
          if (this.#lastStopByTarget.has(descriptor.instanceId)) {
            previouslyHalted.push(descriptor.instanceId);
          }
        }
      }
    }
    this.#trapSubscription?.dispose();
    this.#trapSubscription = undefined;
    this.#pendingTraps.length = 0;
    this.#lastStopByTarget.clear();
    this.#session = undefined;
    if (previous !== undefined) {
      // The board owns the adapters, so it disposes the models before the clients go stale.
      let cleanup: FusedRuntimeError | undefined;
      try {
        previous.disposeOuterBindings();
        previous.board.dispose();
      } catch (cause) {
        const rawInstanceId =
          cause instanceof SimulationError ? cause.diagnostic.instanceId : undefined;
        cleanup = new FusedRuntimeError(
          'runtime/model-failed',
          `Board cleanup failed during reset: ${messageOf(cause)}`,
          previous.outerInstanceId(rawInstanceId),
        );
      } finally {
        previous.invalidate();
      }
      if (cleanup !== undefined) {
        // A half-released session must not be reported as a successful reset.
        this.#fault(cleanup, true);
        throw cleanup;
      }
    }
    if (this.#physics?.reset !== undefined) {
      try {
        this.#physics.reset();
      } catch (cause) {
        const failure = new FusedRuntimeError(
          physicsErrorCode(cause) ?? 'runtime/model-failed',
          `Physics reset failed: ${messageOf(cause)}`,
        );
        this.#fault(failure, true);
        throw failure;
      }
    }
    if (this.#network?.reset !== undefined) {
      try {
        this.#network.reset();
      } catch (cause) {
        const failure = new FusedRuntimeError(
          'runtime/model-failed',
          `Network reset failed: ${messageOf(cause)}`,
        );
        this.#fault(failure, true);
        throw failure;
      }
    }
    const nextSession = this.#createSession();
    this.#mountSession(nextSession);
    this.#reinstallDebugConfig(nextSession);
    return previouslyHalted.filter((id) => nextSession.debugTarget(id) !== undefined);
  }

  #reinstallDebugConfig(session: Session): void {
    this.#modelInputAllowed = true;
    try {
      for (const [instanceId, breakpoints] of this.#savedBreakpoints) {
        const live = session.debugTarget(instanceId);
        if (live === undefined || !live.descriptor.capabilities.breakpoints) continue;
        try {
          const verified = snapshotVerifiedBreakpoints(
            instanceId,
            breakpoints,
            live.target.setBreakpoints(breakpoints),
          );
          this.#verifiedBreakpoints.set(instanceId, verified);
        } catch (cause) {
          const failure = new FusedRuntimeError(
            'debug/execution-failed',
            `Failed to restore breakpoints on "${instanceId}" during reset: ${messageOf(cause)}`,
            instanceId,
          );
          this.#fault(failure, true);
          throw failure;
        }
      }
      for (const [instanceId, filters] of this.#savedExceptionFilters) {
        const live = session.debugTarget(instanceId);
        if (live === undefined || !live.descriptor.capabilities.exceptionBreakpoints) continue;
        try {
          live.target.setExceptionBreakpoints(filters);
        } catch (cause) {
          const failure = new FusedRuntimeError(
            'debug/execution-failed',
            `Failed to restore exception filters on "${instanceId}" during reset: ${messageOf(cause)}`,
            instanceId,
          );
          this.#fault(failure, true);
          throw failure;
        }
      }
    } finally {
      this.#modelInputAllowed = false;
    }
  }

  dispose(options?: { readonly saveDisks?: boolean }): Promise<void> {
    const saveDisks = options?.saveDisks !== false;
    return (this.#disposal ??= Promise.resolve().then(() => this.#dispose(saveDisks)));
  }

  async #dispose(saveDisks: boolean): Promise<void> {
    this.#cancelAllPendingSteps('debug/disconnected', 'The runtime is disposed.');
    this.#trapSubscription?.dispose();
    this.#trapSubscription = undefined;
    this.#pendingTraps.length = 0;
    this.#setStatus('disposed');
    await this.#settle();
    const session = this.#session;
    this.#session = undefined;
    const hadDebugTargets = (session?.debugDescriptors().length ?? 0) > 0;
    const problems: RuntimeDiagnostic[] = [];
    if (session !== undefined) {
      try {
        session.disposeOuterBindings();
        session.board.dispose();
      } catch (cause) {
        const fault = modelFaultOf(cause);
        const rawInstanceId =
          cause instanceof SimulationError ? cause.diagnostic.instanceId : undefined;
        problems.push(
          diagnostic(
            fault?.code ?? 'runtime/model-failed',
            `Board cleanup failed: ${messageOf(cause)}`,
            session.outerInstanceId(rawInstanceId),
          ),
        );
      }
      session.invalidate();
    }
    if (this.#physics?.dispose !== undefined) {
      try {
        this.#physics.dispose();
      } catch (cause) {
        problems.push(
          diagnostic(
            physicsErrorCode(cause) ?? 'runtime/model-failed',
            `Physics cleanup failed: ${messageOf(cause)}`,
          ),
        );
      }
    }
    if (this.#network?.dispose !== undefined) {
      try {
        this.#network.dispose();
      } catch (cause) {
        problems.push(
          diagnostic('runtime/model-failed', `Network cleanup failed: ${messageOf(cause)}`),
        );
      }
    }
    const write = this.#writeDisk;
    if (saveDisks && write !== undefined) {
      const writes = [];
      for (const instance of this.#prepared.instances) {
        for (const { path, property, initial, bytes } of instance.writableDisks) {
          if (bytes.byteLength !== initial.byteLength) {
            problems.push(
              diagnostic(
                'disk/write-failed',
                `Disk "${property}" is no longer writable.`,
                instance.instanceId,
              ),
            );
          } else if (bytes.some((byte, index) => byte !== initial[index])) {
            writes.push({
              instanceId: instance.instanceId,
              path,
              property,
              bytes: bytes.slice(),
            });
          }
        }
      }
      for (const { instanceId, path, property, bytes } of writes) {
        try {
          await write(path, bytes);
        } catch (cause) {
          problems.push(
            diagnostic(
              'disk/write-failed',
              `Could not save disk "${property}": ${messageOf(cause)}`,
              instanceId,
            ),
          );
        }
      }
    }
    if (hadDebugTargets) {
      try {
        this.#debugTargetsEmitter.fire(Object.freeze([]));
      } catch (cause) {
        this.#report(
          diagnostic(
            'runtime/presentation-failed',
            `A debug target listener failed: ${messageOf(cause)}`,
          ),
        );
      }
    }
    this.#savedBreakpoints.clear();
    this.#verifiedBreakpoints.clear();
    this.#savedExceptionFilters.clear();
    this.#lastStopByTarget.clear();
    for (const entry of problems) this.#diagnosticEmitter.fire(entry);
    this.#debugTargetsEmitter.dispose();
    this.#debugStopEmitter.dispose();
    this.#debugContinueEmitter.dispose();
    this.#stateEmitter.dispose();
    this.#diagnosticEmitter.dispose();
    for (const entry of problems) {
      this.#onDiagnostic?.(entry);
    }
    if (problems.length > 0) {
      throw new FusedRuntimeError(
        problems[0]!.code,
        problems.map((entry) => entry.message).join('; '),
      );
    }
  }

  #createSession(): Session {
    // Factories and their initial events run inside the board initialization phase.
    this.#modelInputAllowed = true;
    try {
      return new Session(this.#prepared, {
        report: (entry) => this.#report(entry),
        blocked: () =>
          this.#modelInputAllowed && (this.#status === 'paused' || this.#status === 'running')
            ? undefined
            : 'model input is only allowed during initialization, method calls, sync and advance',
        now: () => timePs(this.#session?.board.time ?? 0),
        ...(this.#batchExecution === undefined ? {} : { batchExecution: this.#batchExecution }),
        ...(this.#physics === undefined ? {} : { physics: this.#physics }),
        ...(this.#network === undefined ? {} : { network: this.#network }),
        ...(this.#wasmShards === undefined ? {} : { wasmShards: this.#wasmShards }),
        ...(this.#onModelEvent === undefined ? {} : { observer: this.#onModelEvent }),
      });
    } catch (cause) {
      if (cause instanceof CompositeFlattenError) {
        const error = new FusedRuntimeError(cause.code, cause.message, cause.instanceId);
        this.#report(diagnostic(error.code, error.message, error.instanceId));
        throw error;
      }
      const fault = modelFaultOf(cause);
      if (fault !== undefined) {
        throw fault;
      }
      throw cause;
    } finally {
      this.#modelInputAllowed = false;
    }
  }

  #assertAdvanceAllowed(operation: string): void {
    if (this.#status === 'disposed') {
      throw new FusedRuntimeError(
        'runtime/unavailable-state',
        `${operation} is not allowed after dispose.`,
      );
    }
    if (this.#status === 'faulted') {
      throw new FusedRuntimeError(
        'runtime/model-failed',
        `${operation} is not allowed while the runtime is faulted; call reset first.`,
      );
    }
  }

  #advance(amount: number = this.#step): void {
    const session = this.#session;
    if (session === undefined) {
      throw new FusedRuntimeError('runtime/unavailable-state', 'No session is prepared.');
    }
    const from = session.board.time;
    const target = Math.min(from + amount, this.#maxVirtualTimePs ?? Infinity);
    if (target <= from) return;
    if (target > MAX_TIME_PS) {
      const error = new FusedRuntimeError(
        'runtime/invalid-time',
        `Advancing ${amount} ps from ${from} ps exceeds the supported simulation time range.`,
      );
      this.#report(diagnostic(error.code, error.message));
      if (this.#status === 'running') {
        this.#setStatus('paused');
      }
      throw error;
    }
    this.#pendingTraps.length = 0;
    this.#modelInputAllowed = true;
    try {
      this.#network?.deliverRx?.();
      session.board.runUntil(target);
      if (this.#physics !== undefined) {
        const elapsed = session.board.time - from;
        if (elapsed > 0) {
          const physics = this.#physics;
          physics.step(elapsed / 1e12);
          const at = timePs(session.board.time);
          const sync = () => {
            session.syncPhysics(at);
            physics.afterSyncPhysics?.(at, elapsed / 1e12);
          };
          if (physics.deferFeedback === undefined) {
            sync();
            this.#network?.flushTx?.();
          } else {
            physics.deferFeedback(() =>
              this.#schedule(() => {
                this.#assertAdvanceAllowed('syncPhysics');
                if (this.#session !== session || session.board.time !== at) {
                  throw new FusedRuntimeError(
                    'runtime/unavailable-state',
                    'Physics feedback is stale.',
                  );
                }
                this.#modelInputAllowed = true;
                try {
                  sync();
                  this.#network?.flushTx?.();
                } catch (cause) {
                  throw this.#faultFrom(cause);
                } finally {
                  this.#modelInputAllowed = false;
                }
              }),
            );
          }
        } else {
          this.#network?.flushTx?.();
        }
      } else {
        this.#network?.flushTx?.();
      }
    } catch (cause) {
      this.#pendingTraps.length = 0;
      throw this.#faultFrom(cause);
    } finally {
      this.#modelInputAllowed = false;
    }

    const traps = this.#pendingTraps.splice(0);
    for (const trap of traps) {
      const outerId = session.outerInstanceId(trap.instanceId) ?? trap.instanceId;
      const simTime = timePs(trap.time);
      let hitBreakpointIds: readonly string[] | undefined;
      if (trap.reason === 'breakpoint') {
        const verified = this.#verifiedBreakpoints.get(outerId) ?? [];
        hitBreakpointIds = Object.freeze(
          verified.filter((bp) => bp.verified && bp.address === trap.pc).map((bp) => bp.id),
        );
      }
      const stopEvent: DebugStopEvent = Object.freeze({
        reason: trap.reason,
        simTime,
        instanceId: outerId,
        pc: trap.pc,
        ...(hitBreakpointIds === undefined ? {} : { hitBreakpointIds }),
        ...(trap.detail === undefined ? {} : { detail: trap.detail }),
      });
      this.#lastStopByTarget.set(outerId, stopEvent);
      const pending = this.#pendingSteps.get(outerId);
      if (pending !== undefined && pending.armedSession === session && !pending.settled) {
        this.#pendingSteps.delete(outerId);
        pending.settled = true;
        this.#disarmStepAtBoundary(session, outerId);
        this.#debugStopEmitter.fire(stopEvent);
        pending.resolve(Object.freeze({ outcome: 'stopped' as const, simTime, stop: stopEvent }));
      } else {
        this.#debugStopEmitter.fire(stopEvent);
      }
    }

    const nowTime = timePs(session.board.time);
    const atLimit = this.#maxVirtualTimePs !== undefined && nowTime === this.#maxVirtualTimePs;
    for (const [stepId, pending] of [...this.#pendingSteps]) {
      if (pending.armedSession !== session || pending.settled) continue;
      if (atLimit) {
        this.#pendingSteps.delete(stepId);
        pending.settled = true;
        const pc = this.#haltAndReadPc(session, stepId);
        const stopEvent: DebugStopEvent = Object.freeze({
          reason: 'pause',
          simTime: nowTime,
          instanceId: stepId,
          ...(pc === undefined ? {} : { pc }),
        });
        this.#lastStopByTarget.set(stepId, stopEvent);
        this.#debugStopEmitter.fire(stopEvent);
        pending.resolve(
          Object.freeze({ outcome: 'stopped' as const, simTime: nowTime, stop: stopEvent }),
        );
      } else if (nowTime >= pending.deadline) {
        this.#pendingSteps.delete(stepId);
        pending.settled = true;
        this.#haltAtBoundary(session, stepId);
        pending.resolve(Object.freeze({ outcome: 'waiting' as const, simTime: nowTime }));
      }
    }

    if (atLimit) {
      this.#status = 'paused';
    }
    this.#emitState();
  }

  #disarmStepAtBoundary(session: Session, instanceId: string): void {
    const live = session.debugTarget(instanceId);
    if (live === undefined) return;
    this.#modelInputAllowed = true;
    try {
      live.target.armStep('continue');
    } catch {
      /* Disarm best-effort on cleanup. */
    } finally {
      this.#modelInputAllowed = false;
    }
  }

  #haltAtBoundary(session: Session, instanceId: string): void {
    const live = session.debugTarget(instanceId);
    if (live === undefined) return;
    this.#modelInputAllowed = true;
    try {
      live.target.armStep('continue');
      live.target.halt();
    } catch {
      /* Halt best-effort on step timeout. */
    } finally {
      this.#modelInputAllowed = false;
    }
  }

  #haltAndReadPc(session: Session, instanceId: string): number | undefined {
    const live = session.debugTarget(instanceId);
    if (live === undefined) return undefined;
    this.#modelInputAllowed = true;
    try {
      live.target.armStep('continue');
      live.target.halt();
    } catch {
      /* Best-effort halt at limit. */
    } finally {
      this.#modelInputAllowed = false;
    }
    try {
      return snapshotExecutionState(instanceId, live.target.getExecutionState()).pc;
    } catch {
      return undefined;
    }
  }

  #requireLiveDebugTarget(instanceId: string): LiveDebugTarget {
    if (this.#status === 'disposed') {
      throw new FusedRuntimeError('debug/disconnected', 'The runtime is disposed.', instanceId);
    }
    const live = this.#session?.debugTarget(instanceId);
    if (live === undefined) {
      throw new FusedRuntimeError(
        'debug/unknown-target',
        `Unknown debug target "${instanceId}".`,
        instanceId,
      );
    }
    return live;
  }

  async #debugSetBreakpoints(
    instanceId: string,
    breakpoints: readonly MachineBreakpoint[],
  ): Promise<readonly VerifiedBreakpoint[]> {
    const initial = this.#requireLiveDebugTarget(instanceId);
    if (!initial.descriptor.capabilities.breakpoints) {
      throw new FusedRuntimeError(
        'debug/unsupported-capability',
        `Target "${instanceId}" does not support breakpoints.`,
        instanceId,
      );
    }
    if (this.#status === 'faulted') {
      throw new FusedRuntimeError(
        'debug/unavailable-state',
        'setBreakpoints is not allowed while faulted; call reset first.',
        instanceId,
      );
    }
    const normalized = normalizeBreakpoints(initial.descriptor, breakpoints);
    return this.#scheduleDebug(() => {
      const live = this.#requireLiveDebugTarget(instanceId);
      if (this.#status === 'faulted') {
        throw new FusedRuntimeError(
          'debug/unavailable-state',
          'setBreakpoints is not allowed while faulted; call reset first.',
          instanceId,
        );
      }
      this.#modelInputAllowed = true;
      try {
        const verified = snapshotVerifiedBreakpoints(
          instanceId,
          normalized,
          live.target.setBreakpoints(normalized),
        );
        this.#savedBreakpoints.set(instanceId, normalized);
        this.#verifiedBreakpoints.set(instanceId, verified);
        return verified;
      } catch (cause) {
        if (cause instanceof FusedRuntimeError) throw cause;
        const err = new FusedRuntimeError(
          'debug/execution-failed',
          `setBreakpoints failed on "${instanceId}": ${messageOf(cause)}`,
          instanceId,
        );
        this.#report(diagnostic(err.code, err.message, instanceId));
        throw err;
      } finally {
        this.#modelInputAllowed = false;
      }
    });
  }

  async #debugSetExceptionBreakpoints(
    instanceId: string,
    filters: readonly string[],
  ): Promise<void> {
    const initial = this.#requireLiveDebugTarget(instanceId);
    if (!initial.descriptor.capabilities.exceptionBreakpoints) {
      throw new FusedRuntimeError(
        'debug/unsupported-capability',
        `Target "${instanceId}" does not support exception breakpoints.`,
        instanceId,
      );
    }
    if (this.#status === 'faulted') {
      throw new FusedRuntimeError(
        'debug/unavailable-state',
        'setExceptionBreakpoints is not allowed while faulted; call reset first.',
        instanceId,
      );
    }
    const normalized = normalizeExceptionFilters(initial.descriptor, filters);
    await this.#scheduleDebug(() => {
      const live = this.#requireLiveDebugTarget(instanceId);
      if (this.#status === 'faulted') {
        throw new FusedRuntimeError(
          'debug/unavailable-state',
          'setExceptionBreakpoints is not allowed while faulted; call reset first.',
          instanceId,
        );
      }
      this.#modelInputAllowed = true;
      try {
        live.target.setExceptionBreakpoints(normalized);
        this.#savedExceptionFilters.set(instanceId, normalized);
      } catch (cause) {
        if (cause instanceof FusedRuntimeError) throw cause;
        const err = new FusedRuntimeError(
          'debug/execution-failed',
          `setExceptionBreakpoints failed on "${instanceId}": ${messageOf(cause)}`,
          instanceId,
        );
        this.#report(diagnostic(err.code, err.message, instanceId));
        throw err;
      } finally {
        this.#modelInputAllowed = false;
      }
    });
  }

  async #debugPause(instanceId: string): Promise<DebugStopEvent> {
    this.#requireLiveDebugTarget(instanceId);
    if (this.#status === 'faulted') {
      throw new FusedRuntimeError(
        'debug/unavailable-state',
        'pause is not allowed while faulted; call reset first.',
        instanceId,
      );
    }
    return this.#scheduleDebug(() => {
      const live = this.#requireLiveDebugTarget(instanceId);
      if (this.#status === 'faulted') {
        throw new FusedRuntimeError(
          'debug/unavailable-state',
          'pause is not allowed while faulted; call reset first.',
          instanceId,
        );
      }
      const simTime = timePs(this.#session?.board.time ?? 0);
      const pending = this.#pendingSteps.get(instanceId);
      if (pending !== undefined && !pending.settled) {
        this.#pendingSteps.delete(instanceId);
        pending.settled = true;
        this.#modelInputAllowed = true;
        try {
          live.target.armStep('continue');
          live.target.halt();
        } catch (cause) {
          const err = new FusedRuntimeError(
            'debug/execution-failed',
            `pause failed on "${instanceId}": ${messageOf(cause)}`,
            instanceId,
          );
          pending.reject(err);
          throw err;
        } finally {
          this.#modelInputAllowed = false;
        }
        const execState = snapshotExecutionState(instanceId, live.target.getExecutionState());
        const stop: DebugStopEvent = Object.freeze({
          reason: 'pause',
          simTime,
          instanceId,
          pc: execState.pc,
        });
        this.#lastStopByTarget.set(instanceId, stop);
        this.#debugStopEmitter.fire(stop);
        pending.resolve(Object.freeze({ outcome: 'stopped' as const, simTime, stop }));
        return stop;
      }

      const execState = snapshotExecutionState(instanceId, live.target.getExecutionState());
      if (execState.halted) {
        let existing = this.#lastStopByTarget.get(instanceId);
        if (existing === undefined) {
          existing = Object.freeze({
            reason: 'pause',
            simTime,
            instanceId,
            pc: execState.pc,
          });
          this.#lastStopByTarget.set(instanceId, existing);
        }
        return existing;
      }

      this.#modelInputAllowed = true;
      try {
        live.target.halt();
      } catch (cause) {
        const err = new FusedRuntimeError(
          'debug/execution-failed',
          `pause failed on "${instanceId}": ${messageOf(cause)}`,
          instanceId,
        );
        this.#report(diagnostic(err.code, err.message, instanceId));
        throw err;
      } finally {
        this.#modelInputAllowed = false;
      }
      const haltedState = snapshotExecutionState(instanceId, live.target.getExecutionState());
      const stop: DebugStopEvent = Object.freeze({
        reason: 'pause',
        simTime,
        instanceId,
        pc: haltedState.pc,
      });
      this.#lastStopByTarget.set(instanceId, stop);
      this.#debugStopEmitter.fire(stop);
      return stop;
    });
  }

  async #debugContinue(instanceId: string): Promise<void> {
    this.#requireLiveDebugTarget(instanceId);
    if (this.#status === 'faulted') {
      throw new FusedRuntimeError(
        'debug/unavailable-state',
        'continue is not allowed while faulted; call reset first.',
        instanceId,
      );
    }
    if (this.#pendingSteps.has(instanceId)) {
      throw new FusedRuntimeError(
        'debug/unavailable-state',
        'continue is not allowed while stepInstruction is in progress.',
        instanceId,
      );
    }
    await this.#scheduleDebug(() => {
      const live = this.#requireLiveDebugTarget(instanceId);
      if (this.#status === 'faulted') {
        throw new FusedRuntimeError(
          'debug/unavailable-state',
          'continue is not allowed while faulted; call reset first.',
          instanceId,
        );
      }
      if (this.#pendingSteps.has(instanceId)) {
        throw new FusedRuntimeError(
          'debug/unavailable-state',
          'continue is not allowed while stepInstruction is in progress.',
          instanceId,
        );
      }
      const execState = snapshotExecutionState(instanceId, live.target.getExecutionState());
      if (!execState.halted) {
        return;
      }
      this.#lastStopByTarget.delete(instanceId);
      this.#modelInputAllowed = true;
      try {
        live.target.resume();
      } catch (cause) {
        const err = new FusedRuntimeError(
          'debug/execution-failed',
          `continue failed on "${instanceId}": ${messageOf(cause)}`,
          instanceId,
        );
        this.#report(diagnostic(err.code, err.message, instanceId));
        throw err;
      } finally {
        this.#modelInputAllowed = false;
      }
      const simTime = timePs(this.#session?.board.time ?? 0);
      this.#debugContinueEmitter.fire(Object.freeze({ instanceId, simTime }));
    });
  }

  async #debugStepInstruction(
    instanceId: string,
    options?: DebugStepOptions,
  ): Promise<DebugStepResult> {
    const initial = this.#requireLiveDebugTarget(instanceId);
    if (!initial.descriptor.capabilities.stepInstruction) {
      throw new FusedRuntimeError(
        'debug/unsupported-capability',
        `Target "${instanceId}" does not support stepInstruction.`,
        instanceId,
      );
    }
    if (this.#status === 'faulted') {
      throw new FusedRuntimeError(
        'debug/unavailable-state',
        'stepInstruction is not allowed while faulted; call reset first.',
        instanceId,
      );
    }
    if (this.#pendingSteps.has(instanceId)) {
      throw new FusedRuntimeError(
        'debug/unavailable-state',
        'stepInstruction is already in progress for this target.',
        instanceId,
      );
    }
    const maxWaitPs = validateStepOptions(options);

    let tracker!: PendingStepTracker;
    const stepPromise = new Promise<DebugStepResult>((resolve, reject) => {
      tracker = {
        instanceId,
        armedSession: undefined as unknown as Session,
        deadline: 0,
        resolve,
        reject,
        settled: false,
      };
    });

    const runWindowSlice = (): void => {
      const session = this.#session;
      if (
        tracker.settled ||
        session === undefined ||
        session !== tracker.armedSession ||
        this.#status !== 'paused'
      ) {
        return;
      }
      const wallStart = performance.now();
      while (!tracker.settled && session.board.time < tracker.deadline) {
        const remaining = tracker.deadline - session.board.time;
        const chunk = Math.min(this.#step, remaining);
        try {
          this.#advance(chunk);
        } catch (cause) {
          if (!tracker.settled) {
            this.#pendingSteps.delete(instanceId);
            tracker.settled = true;
            tracker.reject(
              new FusedRuntimeError('debug/execution-failed', messageOf(cause), instanceId),
            );
          }
          return;
        }
        if (tracker.settled || this.#status !== 'paused') return;
        if (performance.now() - wallStart >= 4) break;
      }
    };

    let externallyDriven = false;
    await this.#scheduleDebug(() => {
      const live = this.#requireLiveDebugTarget(instanceId);
      if (this.#status === 'faulted') {
        throw new FusedRuntimeError(
          'debug/unavailable-state',
          'stepInstruction is not allowed while faulted; call reset first.',
          instanceId,
        );
      }
      if (this.#pendingSteps.has(instanceId)) {
        throw new FusedRuntimeError(
          'debug/unavailable-state',
          'stepInstruction is already in progress for this target.',
          instanceId,
        );
      }
      const execState = snapshotExecutionState(instanceId, live.target.getExecutionState());
      if (!execState.halted) {
        throw new FusedRuntimeError(
          'debug/unavailable-state',
          'stepInstruction requires the target core to be halted.',
          instanceId,
        );
      }
      const session = this.#session!;
      const startTime = timePs(session.board.time);
      if (startTime === this.#maxVirtualTimePs) {
        throw new FusedRuntimeError(
          'debug/unavailable-state',
          'Virtual time limit reached.',
          instanceId,
        );
      }
      const deadline = Math.min(startTime + maxWaitPs, this.#maxVirtualTimePs ?? Infinity);
      if (deadline > MAX_TIME_PS) {
        throw new FusedRuntimeError(
          'debug/invalid-options',
          `stepInstruction window from ${startTime} ps exceeds supported simulation time range.`,
          instanceId,
        );
      }
      (tracker as { armedSession: Session }).armedSession = session;
      (tracker as { deadline: number }).deadline = deadline;
      this.#pendingSteps.set(instanceId, tracker);
      this.#lastStopByTarget.delete(instanceId);
      this.#modelInputAllowed = true;
      try {
        live.target.armStep('instruction');
        live.target.resume();
      } catch (cause) {
        this.#pendingSteps.delete(instanceId);
        tracker.settled = true;
        const err = new FusedRuntimeError(
          'debug/execution-failed',
          `armStep failed on "${instanceId}": ${messageOf(cause)}`,
          instanceId,
        );
        this.#report(diagnostic(err.code, err.message, instanceId));
        throw err;
      } finally {
        this.#modelInputAllowed = false;
      }
      externallyDriven = this.#status === 'running' || this.#isExternallyRunning?.() === true;
      if (!externallyDriven) {
        runWindowSlice();
      }
    }).catch((cause) => {
      if (!tracker.settled) {
        this.#pendingSteps.delete(instanceId);
        tracker.settled = true;
      }
      throw cause;
    });

    if (tracker.settled || externallyDriven) {
      return stepPromise;
    }

    while (!tracker.settled) {
      await yieldToHost();
      if (tracker.settled) break;
      if (this.#isDisposed()) {
        if (!tracker.settled) {
          this.#pendingSteps.delete(instanceId);
          tracker.settled = true;
          tracker.reject(
            new FusedRuntimeError('debug/disconnected', 'The runtime is disposed.', instanceId),
          );
        }
        break;
      }
      if (this.#status === 'running' || this.#isExternallyRunning?.() === true) {
        break;
      }
      await this.#scheduleDebug(() => {
        runWindowSlice();
      }).catch((cause) => {
        if (!tracker.settled) {
          this.#pendingSteps.delete(instanceId);
          tracker.settled = true;
          tracker.reject(
            cause instanceof Error
              ? cause
              : new FusedRuntimeError('debug/execution-failed', String(cause), instanceId),
          );
        }
      });
    }
    return stepPromise;
  }

  async #debugReset(
    instanceId: string,
    options?: DebugResetOptions,
  ): Promise<DebugStopEvent | undefined> {
    this.#requireLiveDebugTarget(instanceId);
    const { halt } = validateResetOptions(options);
    if (this.#status === 'faulted') {
      throw new FusedRuntimeError(
        'debug/unavailable-state',
        'reset is not allowed while faulted; call runtime reset first.',
        instanceId,
      );
    }
    return this.#scheduleDebug(() => {
      const live = this.#requireLiveDebugTarget(instanceId);
      if (this.#status === 'faulted') {
        throw new FusedRuntimeError(
          'debug/unavailable-state',
          'reset is not allowed while faulted; call runtime reset first.',
          instanceId,
        );
      }
      const session = this.#session!;
      const pending = this.#pendingSteps.get(instanceId);
      if (pending !== undefined) {
        this.#pendingSteps.delete(instanceId);
        if (!pending.settled) {
          pending.settled = true;
          pending.reject(
            new FusedRuntimeError(
              'debug/disconnected',
              'Debug step interrupted by chip reset.',
              instanceId,
            ),
          );
        }
      }
      const simIds = session.debugSimInstanceIds(instanceId);
      const bindingsToReset = simIds
        .map((id) => session.binding(id))
        .filter((b): b is ModelBinding => b !== undefined);
      this.#modelInputAllowed = true;
      for (const binding of bindingsToReset) binding.setResetting(true);
      try {
        for (const simId of simIds) {
          session.resetSimInstance(simId);
        }
        this.#reinstallTargetDebugConfig(instanceId, live);
        const simTime = timePs(session.board.time);
        if (halt) {
          live.target.halt();
          const execState = snapshotExecutionState(instanceId, live.target.getExecutionState());
          const stop: DebugStopEvent = Object.freeze({
            reason: 'reset',
            simTime,
            instanceId,
            pc: execState.pc,
          });
          this.#lastStopByTarget.set(instanceId, stop);
          this.#debugStopEmitter.fire(stop);
          return stop;
        }
        this.#lastStopByTarget.delete(instanceId);
        this.#debugContinueEmitter.fire(Object.freeze({ instanceId, simTime }));
        return undefined;
      } catch (cause) {
        if (cause instanceof FusedRuntimeError) throw cause;
        const err = new FusedRuntimeError(
          'debug/execution-failed',
          `reset failed on "${instanceId}": ${messageOf(cause)}`,
          instanceId,
        );
        this.#report(diagnostic(err.code, err.message, instanceId));
        throw err;
      } finally {
        for (const binding of bindingsToReset) binding.setResetting(false);
        this.#modelInputAllowed = false;
      }
    });
  }

  #reinstallTargetDebugConfig(instanceId: string, live: LiveDebugTarget): void {
    const breakpoints = this.#savedBreakpoints.get(instanceId);
    if (breakpoints !== undefined && live.descriptor.capabilities.breakpoints) {
      const verified = snapshotVerifiedBreakpoints(
        instanceId,
        breakpoints,
        live.target.setBreakpoints(breakpoints),
      );
      this.#verifiedBreakpoints.set(instanceId, verified);
    }
    const filters = this.#savedExceptionFilters.get(instanceId);
    if (filters !== undefined && live.descriptor.capabilities.exceptionBreakpoints) {
      live.target.setExceptionBreakpoints(filters);
    }
  }

  async #debugGetExecutionState(instanceId: string): Promise<DebugExecutionState> {
    this.#requireLiveDebugTarget(instanceId);
    return this.#scheduleDebug(() => {
      const live = this.#requireLiveDebugTarget(instanceId);
      try {
        return snapshotExecutionState(instanceId, live.target.getExecutionState());
      } catch (cause) {
        const err = new FusedRuntimeError(
          'debug/execution-failed',
          `getExecutionState failed on "${instanceId}": ${messageOf(cause)}`,
          instanceId,
        );
        this.#report(diagnostic(err.code, err.message, instanceId));
        throw err;
      }
    });
  }

  async #debugReadRegisters(
    instanceId: string,
    groupId?: string,
  ): Promise<Readonly<Record<string, number>>> {
    const initial = this.#requireLiveDebugTarget(instanceId);
    if (
      groupId !== undefined &&
      (typeof groupId !== 'string' ||
        !initial.descriptor.registerGroups.some((group) => group.id === groupId))
    ) {
      throw new FusedRuntimeError(
        'debug/invalid-filter',
        `Unknown register group ${JSON.stringify(groupId)} on "${instanceId}".`,
        instanceId,
      );
    }
    if (this.#pendingSteps.has(instanceId)) {
      throw new FusedRuntimeError(
        'debug/unavailable-state',
        'readRegisters is not allowed while stepInstruction is in progress.',
        instanceId,
      );
    }
    return this.#scheduleDebug(() => {
      const live = this.#requireInspectHalted(instanceId);
      try {
        const raw =
          groupId === undefined ? live.target.readRegisters() : live.target.readRegisters(groupId);
        return snapshotRegisterValues(instanceId, raw);
      } catch (cause) {
        const err = new FusedRuntimeError(
          'debug/execution-failed',
          `readRegisters failed on "${instanceId}": ${messageOf(cause)}`,
          instanceId,
        );
        this.#report(diagnostic(err.code, err.message, instanceId));
        throw err;
      }
    });
  }

  async #debugReadMemory(
    instanceId: string,
    addressSpace: string,
    address: number,
    length: number,
  ): Promise<Uint8Array> {
    const initial = this.#requireLiveDebugTarget(instanceId);
    validateMemoryRead(initial.descriptor, addressSpace, address, length);
    return this.#scheduleDebug(() => {
      const live = this.#requireLiveDebugTarget(instanceId);
      try {
        const raw = live.target.readMemory(addressSpace, address, length);
        if (!(raw instanceof Uint8Array) || raw.byteLength !== length) {
          throw new Error(
            `Expected Uint8Array of length ${length}, received ${
              raw instanceof Uint8Array ? `length ${raw.byteLength}` : typeof raw
            }.`,
          );
        }
        return raw.slice();
      } catch (cause) {
        const err = new FusedRuntimeError(
          'debug/execution-failed',
          `readMemory failed on "${instanceId}": ${messageOf(cause)}`,
          instanceId,
        );
        this.#report(diagnostic(err.code, err.message, instanceId));
        throw err;
      }
    });
  }

  async #debugDisassemble(
    instanceId: string,
    address: number,
    count: number,
  ): Promise<readonly DisassembledInstruction[]> {
    const initial = this.#requireLiveDebugTarget(instanceId);
    if (!initial.descriptor.capabilities.disassembly) {
      throw new FusedRuntimeError(
        'debug/unsupported-capability',
        `Target "${instanceId}" does not support disassembly.`,
        instanceId,
      );
    }
    if (this.#pendingSteps.has(instanceId)) {
      throw new FusedRuntimeError(
        'debug/unavailable-state',
        'disassemble is not allowed while stepInstruction is in progress.',
        instanceId,
      );
    }
    validateDisassembleArgs(initial.descriptor, address, count);
    return this.#scheduleDebug(() => {
      const live = this.#requireInspectHalted(instanceId);
      try {
        return snapshotDisassembly(instanceId, count, live.target.disassemble(address, count));
      } catch (cause) {
        const err = new FusedRuntimeError(
          'debug/execution-failed',
          `disassemble failed on "${instanceId}": ${messageOf(cause)}`,
          instanceId,
        );
        this.#report(diagnostic(err.code, err.message, instanceId));
        throw err;
      }
    });
  }

  #requireInspectHalted(instanceId: string): LiveDebugTarget {
    const live = this.#requireLiveDebugTarget(instanceId);
    if (this.#pendingSteps.has(instanceId)) {
      throw new FusedRuntimeError(
        'debug/unavailable-state',
        'Inspection is not allowed while stepInstruction is in progress.',
        instanceId,
      );
    }
    if (this.#status !== 'faulted') {
      const execState = snapshotExecutionState(instanceId, live.target.getExecutionState());
      if (!execState.halted) {
        throw new FusedRuntimeError(
          'debug/unavailable-state',
          'Inspection requires the target core to be halted or the runtime to be faulted.',
          instanceId,
        );
      }
    }
    return live;
  }

  #scheduleDebug<T>(task: () => T): Promise<T> {
    if (this.#status === 'disposed') {
      return Promise.reject(
        new FusedRuntimeError('debug/disconnected', 'The runtime is disposed.'),
      );
    }
    return new Promise<T>((resolve, reject) => {
      this.#queue.push(() => {
        try {
          resolve(task());
        } catch (cause) {
          reject(cause instanceof Error ? cause : new Error(String(cause)));
        }
      });
      this.#start();
    });
  }

  #invokeFromClient(binding: ModelBinding, name: string, params: Value): Promise<Value> {
    if (!binding.live) {
      return Promise.reject(new ModelDisconnectedError());
    }
    let captured: Value;
    try {
      captured = binding.prepareParams(name, params);
    } catch (cause) {
      return Promise.reject(cause instanceof Error ? cause : new Error(String(cause)));
    }
    if (this.#status === 'disposed') {
      return Promise.reject(
        new FusedRuntimeError(DISCONNECTED, 'The runtime is disposed.', binding.instanceId),
      );
    }
    return this.#schedule(() => this.#execute(binding, name, captured));
  }

  #execute(binding: ModelBinding, name: string, params: Value): Value {
    if (!binding.live) {
      throw new ModelDisconnectedError();
    }
    if (this.#status === 'faulted') {
      throw new FusedRuntimeError(
        'runtime/model-failed',
        'The runtime is faulted; method calls are rejected until reset.',
        binding.instanceId,
      );
    }
    this.#modelInputAllowed = true;
    try {
      const result = binding.invoke(name, params);
      return binding.captureResult(name, result);
    } catch (cause) {
      throw this.#callFailure(binding, name, cause);
    } finally {
      this.#modelInputAllowed = false;
    }
  }

  #callFailure(binding: ModelBinding, name: string, cause: unknown): unknown {
    if (isMethodError(cause)) {
      // Declared business rejection: the model keeps running and only this call rejects.
      return this.#businessRejection(binding, name, cause);
    }
    if (cause instanceof ModelDisconnectedError || cause instanceof FusedRuntimeError) {
      return cause;
    }
    if (cause instanceof ModelFault) {
      const error = new FusedRuntimeError(cause.code, cause.message, binding.instanceId);
      this.#fault(error, false);
      return error;
    }
    const error = new FusedRuntimeError(
      physicsErrorCode(cause) ?? 'model/execution-failed',
      `Method "${name}" failed: ${messageOf(cause)}`,
      binding.instanceId,
    );
    this.#fault(error, true);
    return error;
  }

  /**
   * Rebuilds a business rejection as this SDK's `MethodError`.
   *
   * A bundled model artifact constructs its own copy of the class, so the fields are carried over
   * and `details` is captured as an independent value; the caller always sees a class of this
   * runtime and the model keeps running.
   */
  #businessRejection(binding: ModelBinding, name: string, cause: MethodError): MethodError {
    const details = cause.details;
    if (details === undefined) {
      return new MethodError(cause.code, cause.message);
    }
    try {
      return new MethodError(cause.code, cause.message, snapshotValue(details));
    } catch (failure) {
      this.#report(
        diagnostic(
          'model/invalid-result',
          `Details of the rejection "${cause.code}" of method "${name}" are not a model value: ${messageOf(failure)}`,
          binding.instanceId,
        ),
      );
      return new MethodError(cause.code, cause.message);
    }
  }

  #faultFrom(cause: unknown): FusedRuntimeError {
    const fault = modelFaultOf(cause);
    const board = cause instanceof SimulationError ? cause.diagnostic : undefined;
    const physicsCode =
      fault !== undefined && fault.code.startsWith('physics/')
        ? fault.code
        : physicsErrorCode(cause);
    const rawInstanceId =
      board?.instanceId ??
      (typeof (cause as { instanceId?: unknown })?.instanceId === 'string'
        ? (cause as { instanceId: string }).instanceId
        : undefined);
    const instanceId = this.#session?.outerInstanceId(rawInstanceId) ?? rawInstanceId;
    const detail =
      board === undefined
        ? messageOf(cause)
        : `${board.code} at ${String(board.time)} ps: ${board.message}`;
    const error = new FusedRuntimeError(physicsCode ?? 'runtime/model-failed', detail, instanceId);
    // A model fault already reported itself with its own contract code.
    this.#fault(error, fault === undefined);
    return error;
  }

  #fault(error: FusedRuntimeError, report: boolean): void {
    if (report) {
      this.#report(diagnostic(error.code, error.message, error.instanceId));
    }
    if (this.#status === 'running' || this.#status === 'paused') {
      this.#cancelAllPendingSteps('debug/execution-failed', error.message);
      const session = this.#session;
      const simTime = timePs(session?.board.time ?? 0);
      this.#setStatus('faulted');
      if (session === undefined) return;
      const mappedId =
        error.instanceId === undefined
          ? undefined
          : (session.outerInstanceId(error.instanceId) ?? error.instanceId);
      const attributed = mappedId === undefined ? undefined : session.debugTarget(mappedId);
      const targets =
        attributed !== undefined
          ? [attributed]
          : session.debugDescriptors().flatMap((d) => {
              const live = session.debugTarget(d.instanceId);
              return live === undefined ? [] : [live];
            });
      for (const live of targets) {
        const instanceId = live.descriptor.instanceId;
        let pc: number | undefined;
        try {
          pc = snapshotExecutionState(instanceId, live.target.getExecutionState()).pc;
        } catch {
          /* Target cannot inspect state on fault; omit pc if unreadable. */
        }
        const stopEvent: DebugStopEvent = Object.freeze({
          reason: 'fault',
          simTime,
          instanceId,
          ...(pc === undefined ? {} : { pc }),
          detail: error.message,
        });
        this.#lastStopByTarget.set(instanceId, stopEvent);
        this.#debugStopEmitter.fire(stopEvent);
      }
    }
  }

  /**
   * Delivers one diagnostic.
   *
   * Delivery problems are surfaced instead of swallowed: a failing sink or listener is logged as a
   * secondary host failure, and a failing listener is additionally reported to the sink.
   */
  #report(entry: RuntimeDiagnostic): void {
    const sink = this.#onDiagnostic;
    if (sink !== undefined) {
      try {
        sink(entry);
      } catch (cause) {
        this.#fallback('the onDiagnostic sink', cause);
      }
    }
    try {
      this.#diagnosticEmitter.fire(entry);
    } catch (cause) {
      const secondary = diagnostic(
        'runtime/presentation-failed',
        `A diagnostic listener failed: ${messageOf(cause)}`,
        entry.instanceId,
      );
      if (sink === undefined) {
        this.#fallback('a diagnostic listener', cause);
        return;
      }
      try {
        sink(secondary);
      } catch (nested) {
        this.#fallback('the onDiagnostic sink', nested);
      }
    }
  }

  /** Last resort of reporting: a failure must never silently disappear. */
  #fallback(what: string, cause: unknown): void {
    try {
      console.error(`[mica fused] ${what} failed:`, cause);
    } catch {
      /* Nothing else can carry the failure at this point. */
    }
  }

  #setStatus(status: RuntimeState['status']): void {
    if (this.#status === status) {
      return;
    }
    this.#status = status;
    this.#emitState();
  }

  #emitState(): void {
    const state = this.getState();
    try {
      this.#stateEmitter.fire(state);
    } catch (cause) {
      this.#report(
        diagnostic('runtime/presentation-failed', `A state listener failed: ${messageOf(cause)}`),
      );
    }
  }

  #schedule<T>(task: () => T): Promise<T> {
    if (this.#status === 'disposed') {
      return Promise.reject(new FusedRuntimeError(DISCONNECTED, 'The runtime is disposed.'));
    }
    return new Promise<T>((resolve, reject) => {
      this.#queue.push(() => {
        try {
          resolve(task());
        } catch (cause) {
          reject(cause instanceof Error ? cause : new Error(String(cause)));
        }
      });
      this.#start();
    });
  }

  #start(): void {
    if (this.#pumping || this.#status === 'disposed') {
      return;
    }
    this.#pumping = true;
    let settle: () => void = () => {};
    this.#pumpDone = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const done = settle;
    void this.#pump(done);
  }

  async #pump(done: () => void): Promise<void> {
    try {
      for (;;) {
        const command = this.#queue.shift();
        if (command !== undefined) {
          command();
          // Let the settled promise of this command run its continuations before the next
          // command (and therefore its events) is produced: a query response is applied before
          // an event caused by a later call, as RFC 0021 requires.
          await nextMicrotaskBoundary();
          continue;
        }
        if (this.#status !== 'running' || this.#session === undefined) {
          break;
        }
        try {
          this.#advance();
        } catch {
          if (this.#status !== 'running') {
            break;
          }
        }
        await yieldToHost();
      }
    } finally {
      this.#pumping = false;
      this.#pumpDone = undefined;
      done();
    }
  }

  async #settle(): Promise<void> {
    while (this.#pumping) {
      const done = this.#pumpDone;
      if (done === undefined) {
        break;
      }
      await done;
    }
  }
}

function modelFaultOf(cause: unknown): ModelFault | undefined {
  if (cause instanceof ModelFault) {
    return cause;
  }
  if (cause instanceof SimulationError) {
    return modelFaultOf(cause.diagnostic.cause);
  }
  return undefined;
}

/**
 * One queued microtask boundary.
 *
 * The resolution callback is enqueued with `queueMicrotask`, so it sits *behind* the reaction a
 * caller attached to the settled command promise in the same job: that reaction applies the result
 * before the pump resumes with the next command and its events. Handlers chained later or behind an
 * `await` are the receiver's ordering responsibility, as RFC 0021 states.
 */
function nextMicrotaskBoundary(): Promise<void> {
  return new Promise<void>((resolve) => {
    queueMicrotask(resolve);
  });
}

function yieldToHost(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function physicsErrorCode(cause: unknown): string | undefined {
  if (
    typeof cause === 'object' &&
    cause !== null &&
    'code' in cause &&
    typeof cause.code === 'string' &&
    cause.code.startsWith('physics/')
  ) {
    return cause.code;
  }
  return undefined;
}

/**
 * Creates one headless runtime.
 *
 * Resolves paused, at simulation time zero, with models initialized and their initial events
 * already delivered to `onModelEvent`. Rejects with {@link FusedPreparationError} without running
 * any model factory when the document, a package, the topology, a resource or a model interface is
 * invalid.
 */
function readOptionalBooleanOption(
  options: HeadlessRuntimeOptions,
  key: 'batchExecution' | 'wasmShards',
): boolean | undefined {
  if (!Object.hasOwn(options, key)) return undefined;
  const value = options[key];
  if (typeof value !== 'boolean') {
    const entry = diagnostic('INVALID_CONFIGURATION', `options.${key} must be a boolean`);
    options.onDiagnostic?.(entry);
    throw new FusedRuntimeError(entry.code, entry.message);
  }
  return value;
}

export async function createHeadlessRuntime(
  options: HeadlessRuntimeOptions,
): Promise<HeadlessRuntime> {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('createHeadlessRuntime expects an options object');
  }
  const batchExecution = readOptionalBooleanOption(options, 'batchExecution');
  const wasmShards = readOptionalBooleanOption(options, 'wasmShards');
  if (typeof options.loadModule !== 'function') {
    throw new TypeError('options.loadModule must be a function');
  }
  if (options.registry === null || typeof options.registry?.open !== 'function') {
    throw new TypeError('options.registry must open locked device packages');
  }
  let step: number;
  try {
    step = timePs(options.step);
    if (options.maxVirtualTimePs !== undefined) timePs(options.maxVirtualTimePs);
  } catch (cause) {
    const entry = diagnostic('runtime/invalid-time', messageOf(cause));
    options.onDiagnostic?.(entry);
    throw new FusedRuntimeError(entry.code, entry.message);
  }
  if (step <= 0) {
    const entry = diagnostic(
      'runtime/invalid-time',
      'options.step must be a positive TimePs value',
    );
    options.onDiagnostic?.(entry);
    throw new FusedRuntimeError(entry.code, entry.message);
  }

  const prepared = await prepareFusedSession({
    document: options.document,
    registry: options.registry,
    loadModule: options.loadModule,
    hostApiVersion: MICA_HOST_API_VERSION,
    ...(options.resolveResource === undefined ? {} : { resolveResource: options.resolveResource }),
    ...(options.readDisk === undefined ? {} : { readDisk: options.readDisk }),
    ...(options.binaryOverrides === undefined ? {} : { binaryOverrides: options.binaryOverrides }),
    writableDisks: options.writeDisk !== undefined,
    ...(options.programs === undefined ? {} : { programs: options.programs }),
    ...(options.onDiagnostic === undefined ? {} : { onDiagnostic: options.onDiagnostic }),
  });
  return new HeadlessRuntimeImpl(prepared, options, step, batchExecution, wasmShards);
}
