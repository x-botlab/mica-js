import { captureTracePolicy } from './runtime/trace-policy';
import { Emitter, type Event, type Disposable } from '@mica-js/core/lifecycle';
import { BuildError, validateDeviceIR, type DeviceIR } from '@mica-js/device-model';
import {
  RESUMABLE_RECEIVE,
  RESUMABLE_TICKS,
  type ResumableProgram,
  type SynchronousRunner,
} from '@mica-js/compiler';
import {
  createElectricalNetwork,
  ELECTRICAL_DEFERRAL,
  ElectricalError,
  type ElectricalDeferral,
  type ElectricalPin,
  type ElectricalNetwork,
  type PinSample,
  type ResistorBranch,
} from './electrical';
import { ActivationQueue, EventQueue, Fifo } from './queue';
import { compileObservation, detectEdgeGuard } from './observations';
import { Instance } from './runtime/instance';
import { analyzeOscillatorProcess, OscillatorParking } from './runtime/oscillator-parking';
import { registerPublishGate } from './runtime/publish-gate';
import {
  batchStats,
  getBurstProcessLookup,
  type BatchDecline,
  type BatchKind,
  type BatchStage,
  type BatchStats,
  type BoundBatch,
  type PreparedBatch,
} from './runtime/batch';
import {
  cancelPollingReservation,
  invalidateJitForFusion,
  prepareJitStartup,
  snapshotDirectBatchStats,
  readDirectCheckpointStats,
  runJit,
  syncJitCall,
  type BoundarySource,
} from './runtime/jit';
import { releaseDirectSession } from './runtime/jit/marks';
import {
  analyzeBoardFusion,
  buildFusionReport,
  buildSyncPropagationPlan,
  FUSION_PROBE,
  lastDemoteCoupledNetIdx,
  resolveSwitchedNetSamplesFast,
  type BoardFusionPlan,
  type FusedSyncTarget,
  type ReactionEdgeGuard,
  type SwitchedNet,
} from './runtime/board-fusion';
import { DigitalNetBank } from './runtime/digital-net-bank';
import {
  createDisabledProfilerReport,
  ProfilerBucket,
  RUNTIME_PROFILER_PROBE,
  RuntimeProfiler,
  runtimeProfilerOptInEnabled,
} from './runtime/profiler';
import {
  isCpuOwnerEvent,
  nextRunnableCpuCoreTime,
  runCpuCoresThroughput,
  stepCpuCoresPrecise,
  type CpuCoreImpl,
} from './runtime/cpu';
import { body, computation, frame, MAX_TIME, synchronousBody, time } from './runtime/execution';
import {
  acceptSync,
  AsyncHookError,
  ElectricalParameterError,
  modelLocation,
  standalone,
} from './runtime/errors';
import {
  addSlotSubscriber,
  deleteSlotSubscriber,
  type Entry,
  type Jit,
  type Observation,
  type ObservationChain,
  type Process,
  type Reaction,
  type Receiver,
  type ResourceSlot,
} from './runtime/state';
import { dataObject, finite, identity, integer, same, snapshot } from './values';
import {
  SimulationError,
  type Board,
  type BoardDescription,
  type BoardOptions,
  type BoardPinSample,
  type BoardStatus,
  type BoardTrapEvent,
  type DirectBatchStats,
  type DeviceAdapter,
  type DeviceLibrary,
  type DeviceLibraryEntry,
  type RuntimeDiagnostic,
  type RuntimeDiagnosticCode,
  type RuntimePhase,
  type TopicBridge,
  type TopicMessage,
} from './types';

const OBSERVATION_PROBE = Symbol.for('mica-js.simulator/observations');
const DIGITAL_NET_BANK_PROBE = Symbol.for('mica-js.simulator/digital-net-bank');
const EMPTY_BRANCHES: readonly ResistorBranch[] = Object.freeze([]);
const PROCESS_PROBE = Symbol.for('mica-js.simulator/processes');
const CHECKPOINT_PROBE = Symbol.for('mica-js.simulator/checkpoints');

function fastSame(a: unknown, b: unknown): boolean {
  if (a === b) return a !== 0 || 1 / (a as number) === 1 / (b as number);
  return typeof a === 'object' && a !== null && typeof b === 'object' && b !== null
    ? same(a, b)
    : a !== a && b !== b;
}

function matchesEdgeGuard(guard: ReactionEdgeGuard, previous: unknown, current: unknown): boolean {
  if (guard.hasRequirePrevious && !fastSame(previous, guard.requirePrevious)) return false;
  if (guard.hasRequireCurrent && !fastSame(current, guard.requireCurrent)) return false;
  if (guard.hasForbidCurrent && fastSame(current, guard.forbidCurrent)) return false;
  return true;
}
/**
 * Internal diagnostics opt-in. It stays a `globalThis` symbol so the runtime remains
 * browser-compatible and the public SDK surface does not grow:
 *
 * `globalThis[Symbol.for('mica-js.simulator/checkpoint-experiment')]?.diagnostics`
 *
 * Counters default to off; they classify boundary sources without changing runtime behavior.
 */
const CHECKPOINT_EXPERIMENT = Symbol.for('mica-js.simulator/checkpoint-experiment');

const EMPTY_BOUNDARY_SOURCES: Readonly<Record<BoundarySource, number>> = Object.freeze({
  checkpointPublish: 0,
  checkpointFinish: 0,
  jitSignal: 0,
  runJit: 0,
  runDirect: 0,
  polling: 0,
  process: 0,
  other: 0,
});

interface BoundaryStats {
  /** Every boundary() entry. */
  calls: number;
  /** Calls that neither published an electrical change nor drained observations. */
  empty: number;
  /** Electrical publish passes driven by a boundary. */
  publishes: number;
  /** Observation batches drained by a boundary. */
  batches: number;
  /** Reaction bodies executed by boundaries. */
  reactions: number;
  /** Capture values frozen by the reaction capture barrier. */
  captures: number;
  /** Boundary entries grouped by the call site that requested the settlement. */
  sources: Record<BoundarySource, number>;
}

function createBoundaryStats(): BoundaryStats {
  return {
    calls: 0,
    empty: 0,
    publishes: 0,
    batches: 0,
    reactions: 0,
    captures: 0,
    sources: { ...EMPTY_BOUNDARY_SOURCES },
  };
}

function checkpointDiagnosticsEnabled(): boolean {
  const value = (globalThis as unknown as Record<PropertyKey, unknown>)[CHECKPOINT_EXPERIMENT];
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { diagnostics?: unknown }).diagnostics === true
  );
}

const EMPTY_QUEUE_ENTRY = Object.freeze({}) as unknown as Observation;
const libraries = new WeakMap<object, readonly Entry[]>();

export function createDeviceLibrary(entries: readonly DeviceLibraryEntry[]): DeviceLibrary {
  try {
    if (!Array.isArray(entries)) throw new TypeError('Expected device entries');
    const seen = new Set<string>();
    const captured = entries.map((entry) => {
      dataObject(entry, ['id', 'model', 'create']);
      const id = identity(entry.id);
      if (seen.has(id)) throw new TypeError(`Duplicate device type ${id}`);
      seen.add(id);
      if (typeof entry.create !== 'function') throw new TypeError('Expected device factory');
      let model: DeviceIR;
      try {
        model = validateDeviceIR(entry.model);
      } catch (cause) {
        const conflict =
          cause instanceof BuildError &&
          Object.getOwnPropertyDescriptor(cause, 'code')?.value === 'CHANNEL_CONSUMER_CONFLICT';
        throw standalone(
          conflict ? 'CHANNEL_CONSUMER_CONFLICT' : 'MODEL_VALIDATION_FAILED',
          cause,
          'library',
        );
      }
      return Object.freeze({ id, model, create: entry.create as DeviceLibraryEntry['create'] });
    });
    const library = Object.freeze({}) as DeviceLibrary;
    libraries.set(library, captured);
    return library;
  } catch (cause) {
    if (cause instanceof SimulationError) throw cause;
    throw standalone('INVALID_CONFIGURATION', cause, 'library');
  }
}
interface TopicListener {
  readonly owner?: Instance;
  readonly call: (message: TopicMessage) => unknown;
}

/** Mutable view of the compiler's readonly reaction frame, reused across boundaries. */
interface MutableReactionFrame {
  previous: unknown;
  current: unknown;
  captures: unknown[];
}

class BoardRuntime implements Board {
  time = 0;
  status: BoardStatus = 'ready';
  phase = 'assembly';
  current: Instance | undefined;
  /** -1: clean; -2: initial solve or multiple dirty slots; otherwise the only dirty slot. */
  private pendingElectricalSlot = -2;
  /** Flat dirty batch for the multi-slot publication path, stamped to drop repetitions. */
  private dirtyElectricalSlots = new Int32Array(0);
  private dirtyElectricalStamps = new Int32Array(0);
  private dirtyElectricalLength = 0;
  private dirtyElectricalEpoch = 1;
  private deferredElectricalSlots = new Int32Array(0);
  private deferredElectricalMask = new Uint8Array(0);
  deferredSampleMask = new Uint8Array(0);
  readonly deferredElectricalCountBox = new Int32Array(1);
  private deferredElectricalLength = 0;
  private deferredDeadPins: ElectricalPin[] = [];
  private deferredDeadSlots: number[] = [];
  private deferredDeadValues: (readonly ResistorBranch[])[] = [];
  private deferredDeadLength = 0;
  private electricalDeferral!: ElectricalDeferral;
  private readonly observations = new ActivationQueue<Observation>();
  private readonly reactionBatch: Reaction[] = [];
  private readonly changeObservations: Receiver[] = [];
  private readonly changePrevious: unknown[] = [];
  private readonly changeCurrent: unknown[] = [];
  private readonly plans: ObservationChain[] = [];
  private readonly skippedPlans: { readonly key: string; readonly reason: string }[] = [];
  private readonly sampleSlots = new Map<ElectricalPin, ResourceSlot>();
  /** Electrical slot → published sample slot, bound once so publishing needs no lookup. */
  readonly sampleSlotsBySlot: ResourceSlot[] = [];
  private oscillatorParking?: OscillatorParking;
  readonly parkedPinMask: Uint32Array = new Uint32Array(0);
  /** Electrical endpoint → its board slot, used to record dirty pins by slot. */
  readonly electricalSlots = new Map<ElectricalPin, number>();
  deadElectricalSlots: Uint8Array = new Uint8Array(0);
  constantPinSamples: readonly (ElectricalPin['sample'] | undefined)[] = [];
  readonly constantPinSwitchedNets: readonly (readonly SwitchedNet[] | undefined)[] = [];
  switchedNetBySlot: (SwitchedNet | undefined)[] = [];
  fusionSlotNet: Int32Array = new Int32Array(0);
  private pendingSwitchedNets: SwitchedNet[] = [];
  private pendingSwitchedLength = 0;
  private pendingSwitchedDemoteIndices: number[] = [];
  private pendingSwitchedDemoteCoupled: number[] = [];
  private pendingFusedNets: SwitchedNet[] = [];
  private pendingFusedLength = 0;
  private pendingFusedFastNet: SwitchedNet | undefined = undefined;
  private pendingFusedFastSamples: readonly PinSample[] | undefined = undefined;
  private pendingFusedFastVal: unknown = undefined;
  private fusedWaveNets: SwitchedNet[] = [];
  private fusedWaveSamples: (readonly PinSample[])[] = [];
  private fusedTargets: FusedSyncTarget[] = [];
  private fusedReactions: Reaction[] = [];
  private inFusedSettle = false;
  bridgeStructuralEpoch = 0;
  readonly fusionPlan!: BoardFusionPlan;
  readonly digitalNetBank!: DigitalNetBank;
  readonly profiler: RuntimeProfiler | undefined;
  pinsBySlot: readonly ElectricalPin[] = [];
  private pinIdsBySlot: readonly string[] = [];
  private readonly byId = new Map<string, Instance>();
  private dispatchDepth = 0;
  private initialized = false;
  private readonly errors = new Emitter<RuntimeDiagnostic>();
  private readonly diagnostics = new Emitter<RuntimeDiagnostic>();
  private readonly trapEmitter = new Emitter<BoardTrapEvent>();
  private readonly pendingTraps: BoardTrapEvent[] = [];
  private readonly listeners = new Set<TopicListener>();
  /** Owner-less listeners of the shared set: the host's direct subscriptions on `topics`. */
  private hostListeners = 0;
  private readonly models = new Fifo<Process>();
  readonly events = new EventQueue<(() => void) | Process>();
  private readonly readyJits = new Fifo<Jit>();
  /**
   * Bumped on every resource-version mutation board wide. The value is bare arithmetic: a
   * difference proves *some* resource moved, never which one, so it only ever guards
   * "nothing changed at all" conclusions.
   *
   * Mutations cluster inside `publish()` while derived reads spread across the gaps
   * between publications, so a checkpoint compared against this counter hits far more
   * often than the raw mutation-to-read ratio suggests: `camera-mcu` sees 8514 bumps and
   * 5638 derived reads per frame, yet 99.93% of those reads find the epoch unchanged.
   */
  public readonly versionEpochBox = new Float64Array(1);
  public directNonTargetVersionBumps = 0;
  readonly waitingJits = new Set<Jit>();
  /**
   * Advances whenever a parked JIT is flagged or parks. The global `versionEpoch` cannot
   * gate the scan: every electrical publish bumps it even when no JIT waits on the slot.
   */
  private waiterEpoch = 0;
  /** `waiterEpoch` at the last parked-JIT scan; equal means no parked JIT can have woken. */
  private waitingScanEpoch = 0;
  /** Automatic periodic polls whose time boundary needs recomputing each round. */
  private pollingWaiterCount = 0;
  readonly jits: Jit[] = [];
  readonly cpuCores: CpuCoreImpl[] = [];
  readonly instances: Instance[] = [];
  /** Aggregate counters are disabled by default so formal runs avoid per-checkpoint writes. */
  readonly checkpointDiagnostics: boolean;
  private readonly batchPublications: Map<Instance, Record<BatchKind, number>> | undefined;
  private readonly batchStats: Readonly<Record<BatchKind, BatchStats>> | undefined;
  private readonly boundaryStats: BoundaryStats | undefined;
  private network!: ElectricalNetwork;
  private primary: SimulationError | undefined;
  readonly execution: 'throughput' | 'precise';
  /** Effective process/JIT batch admission; false in precise mode even if requested. */
  readonly batchExecution: boolean;
  readonly directBatchDiagnostics: boolean;
  /** Effective board fusion admission; true in throughput mode unless opted out or blocked by hooks. */
  readonly boardFusion: boolean;
  /** Opt-in WebAssembly compilation for eligible looping resident shards. */
  readonly wasmShards: boolean;
  /** CPU execution quantum in integer picoseconds, also used as a JIT batch ceiling. */
  readonly directTracePolicy: ReturnType<typeof captureTracePolicy>;
  readonly cpuQuantum: number;
  executionEnd = 0;
  private burstProcessEntries = 0;
  private burstProcessSteps = 0;
  readonly onDidError: Event<RuntimeDiagnostic> = (listener, thisArgs, disposables) =>
    this.errors.event(
      (diagnostic) => {
        try {
          listener.call(thisArgs, diagnostic);
        } catch (cause) {
          this.diagnostic('HOST_LISTENER_FAILED', cause);
        }
      },
      undefined,
      disposables,
    );
  readonly onDidDiagnostic: Event<RuntimeDiagnostic> = (listener, thisArgs, disposables) =>
    this.diagnostics.event(
      (diagnostic) => {
        try {
          listener.call(thisArgs, diagnostic);
        } catch (cause) {
          this.fallback(cause);
        }
      },
      undefined,
      disposables,
    );
  readonly onDidTrap: Event<BoardTrapEvent> = (listener, thisArgs, disposables) =>
    this.trapEmitter.event(
      (trap) => {
        try {
          listener.call(thisArgs, trap);
        } catch (cause) {
          this.diagnostic('HOST_LISTENER_FAILED', cause);
        }
      },
      undefined,
      disposables,
    );
  readonly topics: TopicBridge = this.topicBridge();
  constructor(entries: readonly Entry[], description: BoardDescription, options: BoardOptions) {
    try {
      dataObject(description, ['instances', 'nets']);
      dataObject(options, [
        'seed',
        'execution',
        'cpuQuantum',
        'batchExecution',
        'directBatchDiagnostics',
        'boardFusion',
        'wasmShards',
        'directTracePolicy',
      ]);
      this.checkpointDiagnostics = checkpointDiagnosticsEnabled();
      this.boundaryStats = this.checkpointDiagnostics ? createBoundaryStats() : undefined;
      this.profiler = runtimeProfilerOptInEnabled() ? new RuntimeProfiler() : undefined;
      const execution = Object.hasOwn(options, 'execution') ? options.execution : 'throughput';
      if (execution !== 'throughput' && execution !== 'precise')
        throw new TypeError('Invalid execution mode');
      this.execution = execution;
      const requestedBatchExecution = Object.hasOwn(options, 'batchExecution')
        ? options.batchExecution
        : false;
      if (typeof requestedBatchExecution !== 'boolean')
        throw new TypeError('batchExecution must be a boolean');
      this.batchExecution = requestedBatchExecution && execution === 'throughput';
      const requestedDirectBatchDiagnostics = Object.hasOwn(options, 'directBatchDiagnostics')
        ? options.directBatchDiagnostics
        : false;
      if (typeof requestedDirectBatchDiagnostics !== 'boolean')
        throw new TypeError('directBatchDiagnostics must be a boolean');
      this.directBatchDiagnostics = requestedDirectBatchDiagnostics;
      const requestedBoardFusion = Object.hasOwn(options, 'boardFusion')
        ? options.boardFusion
        : true;
      if (typeof requestedBoardFusion !== 'boolean')
        throw new TypeError('boardFusion must be a boolean');
      let fusionEnabled = requestedBoardFusion && execution === 'throughput';
      this.boardFusion = fusionEnabled;
      const requestedWasmShards = Object.hasOwn(options, 'wasmShards') ? options.wasmShards : false;
      if (typeof requestedWasmShards !== 'boolean')
        throw new TypeError('wasmShards must be a boolean');
      this.wasmShards = requestedWasmShards && execution === 'throughput';
      this.batchPublications = this.checkpointDiagnostics ? new Map() : undefined;
      this.batchStats = this.checkpointDiagnostics
        ? { process: batchStats(), jit: batchStats() }
        : undefined;
      const cpuQuantum = Object.hasOwn(options, 'cpuQuantum')
        ? integer(options.cpuQuantum, 'cpuQuantum')
        : 10_000_000;
      if (cpuQuantum < 1 || cpuQuantum > 10_000_000)
        throw new RangeError('cpuQuantum outside [1, 10000000]');
      this.cpuQuantum = cpuQuantum;
      // Prime picosecond timestamps with HeapNumber representation so >2^30 ps doesn't deprecate maps / deopt.
      this.time = 0.5;
      this.time = 0;
      this.executionEnd = 0.5;
      this.executionEnd = 0;
      this.directTracePolicy = captureTracePolicy(
        Object.hasOwn(options, 'directTracePolicy') ? options.directTracePolicy : undefined,
      );
      if (!Array.isArray(description.instances) || !Array.isArray(description.nets))
        throw new TypeError('instances and nets are required arrays');
      const seed = Object.hasOwn(options, 'seed') ? integer(options.seed, 'seed') : 0;
      if (seed < 0 || seed > 0xffffffff) throw new RangeError('seed out of uint32 range');
      const library = new Map(entries.map((entry) => [entry.id, entry]));
      const ids = new Set<string>();
      for (const input of description.instances) {
        dataObject(input, ['id', 'type', 'props', 'randomState']);
        const id = identity(input.id),
          type = identity(input.type);
        if (ids.has(id)) throw new TypeError(`Duplicate instance ${id}`);
        ids.add(id);
        const entry = library.get(type);
        if (!entry) throw new TypeError(`Unknown device type ${type}`);
        const props = Object.hasOwn(input, 'props') ? input.props : {};
        if (Object.hasOwn(input, 'randomState') && input.randomState === undefined)
          throw new TypeError('Invalid randomState');
        this.instances.push(
          new Instance(
            this,
            entry,
            id,
            props,
            seed,
            input.randomState as readonly number[] | undefined,
          ),
        );
      }
      for (const instance of this.instances) this.byId.set(instance.id, instance);
      const byId = this.byId;
      const netIds = new Set<string>(),
        connected = new Set<string>();
      for (const net of description.nets) {
        dataObject(net, ['id', 'pins', 'voltage']);
        const id = identity(net.id);
        if (netIds.has(id)) throw new TypeError(`Duplicate network ${id}`);
        netIds.add(id);
        if (!Array.isArray(net.pins)) throw new TypeError('Network pins must be an array');
        if (Object.hasOwn(net, 'voltage')) finite(net.voltage, 'voltage');
        for (const endpoint of net.pins) {
          dataObject(endpoint, ['instance', 'pin']);
          const instanceName = identity(endpoint.instance),
            pinName = identity(endpoint.pin);
          const instance = byId.get(instanceName);
          if (instance?.declarations.get(pinName)?.kind !== 'pin')
            throw new TypeError('Unknown pin endpoint');
          const key = `${instanceName}\0${pinName}`;
          if (connected.has(key)) throw new TypeError('Duplicate connected endpoint');
          connected.add(key);
        }
      }
      try {
        for (const instance of this.instances) {
          this.current = instance;
          instance.prepare();
        }
        for (const instance of this.instances) {
          this.current = instance;
          instance.assertCreation();
        }
        for (const instance of this.instances) {
          this.current = instance;
          instance.allocate();
        }
      } catch (cause) {
        throw this.wrap(cause, 'MODEL_EXECUTION_FAILED', 'assembly', this.current);
      }
      const nets = description.nets.map((net) => ({
        id: net.id,
        pins: net.pins.map((p: import('./types').PinEndpoint) => byId.get(p.instance)!.pin(p.pin)),
        ...(Object.hasOwn(net, 'voltage') ? { voltage: net.voltage! } : {}),
      }));
      const pins: ElectricalPin[] = [];
      for (const instance of this.instances)
        for (const pin of instance.pins.values()) {
          // The electrical slot is the position in this board-ordered pin list, so the
          // publish plan resolves a changed slot without a map lookup.
          const slot = instance.sampleResources.get(pin.name)!;
          pins.push(pin);
          this.sampleSlots.set(pin, slot);
          this.electricalSlots.set(pin, this.sampleSlotsBySlot.length);
          this.sampleSlotsBySlot.push(slot);
        }
      this.network = createElectricalNetwork(pins, nets);
      // One dirty list and one stamp per board pin: publication never allocates.
      this.dirtyElectricalSlots = new Int32Array(pins.length);
      this.dirtyElectricalStamps = new Int32Array(pins.length);
      this.deferredElectricalSlots = new Int32Array(pins.length);
      this.deferredElectricalMask = new Uint8Array(pins.length);
      this.deferredSampleMask = new Uint8Array(pins.length);
      this.parkedPinMask = new Uint32Array(pins.length);
      this.electricalDeferral = (this.network as unknown as Record<symbol, ElectricalDeferral>)[
        ELECTRICAL_DEFERRAL
      ]!;
      this.deadElectricalSlots = new Uint8Array(pins.length);
      this.pinsBySlot = pins;
      this.pinIdsBySlot = pins.map((pin) => pin.id);
      this.phase = 'initialize';
      for (const instance of this.instances) {
        this.current = instance;
        let adapter: unknown;
        try {
          adapter = instance.entry.create(instance.context);
          acceptSync(adapter);
          if (
            adapter === null ||
            typeof adapter !== 'object' ||
            typeof (adapter as DeviceAdapter).sync !== 'function' ||
            typeof (adapter as DeviceAdapter).dispose !== 'function'
          )
            throw new TypeError('Invalid device adapter');
        } catch (cause) {
          throw this.wrap(cause, 'DEVICE_CALLBACK_FAILED', 'initialize', instance);
        }
        instance.adapter = adapter as unknown as DeviceAdapter;
        if (this.isFaulted) throw this.primary!;
      }
      fusionEnabled &&= this.jits.every((jit) => jit.options.beforeInstruction === undefined);
      (this as { boardFusion: boolean }).boardFusion = fusionEnabled;
      this.electricalDeferral.configure(
        this.publishSlot,
        this.canDeferAffected,
        this.deferElectricalSlot,
        this.flushDeferredElectrical,
        fusionEnabled,
      );
      this.fusionPlan = analyzeBoardFusion(
        this.instances,
        description.nets,
        (pin) => this.electricalSlot(pin),
        fusionEnabled,
      );
      this.deadElectricalSlots = this.fusionPlan.deadSlots;
      this.constantPinSamples = this.fusionPlan.constantSamples;
      this.constantPinSwitchedNets = this.fusionPlan.constantPinSwitchedNets;
      this.switchedNetBySlot = this.fusionPlan.switchedNetBySlot;
      this.fusionSlotNet = this.fusionPlan.slotNet;
      this.digitalNetBank = new DigitalNetBank(
        this.fusionPlan,
        this.pinsBySlot,
        this.sampleSlotsBySlot,
      );
      for (const instance of this.instances) instance.finalizeCpuArena();
      if (fusionEnabled) {
        for (const instance of this.instances)
          for (const process of instance.processes) {
            const descriptor = analyzeOscillatorProcess(instance, process, (pin) =>
              this.electricalSlot(pin),
            );
            if (descriptor === undefined) continue;
            const parking = (this.oscillatorParking ??= new OscillatorParking(
              this,
              this.parkedPinMask,
            ));
            parking.register(process, descriptor);
          }
      }
      if (this.execution === 'throughput' && this.jits.length === 1 && this.cpuCores.length === 0)
        prepareJitStartup(this, this.jits[0]!);
      this.current = undefined;
      this.phase = 'idle';
      Object.defineProperty(this, OBSERVATION_PROBE, {
        value: () => this.observationReport(),
        enumerable: false,
      });
      Object.defineProperty(this, PROCESS_PROBE, {
        value: () => this.processReport(),
        enumerable: false,
      });
      Object.defineProperty(this, CHECKPOINT_PROBE, {
        value: () => this.checkpointReport(),
        enumerable: false,
      });
      Object.defineProperty(this, FUSION_PROBE, {
        value: () => buildFusionReport(this.fusionPlan, this.pinIdsBySlot),
        enumerable: false,
      });
      Object.defineProperty(this, DIGITAL_NET_BANK_PROBE, {
        value: () => this.digitalNetBank.stats(),
        enumerable: false,
      });
      Object.defineProperty(this, RUNTIME_PROFILER_PROBE, {
        value: () =>
          this.profiler !== undefined ? this.profiler.report() : createDisabledProfilerReport(),
        enumerable: false,
      });
    } catch (cause) {
      const error =
        cause instanceof SimulationError
          ? cause
          : this.wrap(cause, 'INVALID_CONFIGURATION', 'assembly', this.current);
      this.primary = error;
      const cleanupErrors = this.cleanup();
      throw cleanupErrors.length ? this.aggregate(error, cleanupErrors) : error;
    }
  }
  private get isFaulted(): boolean {
    return this.status === 'faulted';
  }
  /**
   * Read-only diagnostic view of generated observation chains. It is reachable only via
   * `Symbol.for('mica-js.simulator/observations')` and is not part of the public SDK.
   */
  private observationReport(): unknown {
    return Object.freeze({
      plans: Object.freeze(
        this.plans.map((chain) =>
          Object.freeze({
            key: chain.plan.key,
            path: Object.freeze([...chain.plan.path]),
            receivers: chain.members.length,
            slots: chain.plan.slots.length,
            activeSlots: chain.dependencies.size,
            source: chain.plan.source,
            comparison: chain.plan.comparison,
          }),
        ),
      ),
      skipped: Object.freeze(this.skippedPlans.map((entry) => Object.freeze({ ...entry }))),
      reactions: Object.freeze(
        this.instances.flatMap((instance) =>
          instance.reactions.map((reaction) =>
            Object.freeze({
              instance: instance.id,
              name: reaction.declaration.name,
              mode:
                reaction.synchronousProgram === undefined
                  ? 'pending'
                  : reaction.synchronousProgram === null
                    ? 'generic'
                    : reaction.synchronous !== undefined && reaction.synchronous !== null
                      ? 'sync'
                      : 'ready',
              functions: reaction.synchronousProgram?.functions.length ?? 0,
            }),
          ),
        ),
      ),
    });
  }
  /**
   * Read-only diagnostic view of process execution: bodies admitted as resumable blocks
   * versus bodies kept on the generator path. Reachable only via
   * `Symbol.for('mica-js.simulator/processes')`; not part of the public SDK.
   */
  private processReport(): unknown {
    const resumable: string[] = [];
    const generic: string[] = [];
    const programs: { readonly key: string; readonly blocks: number }[] = [];
    for (const instance of this.instances)
      for (const process of instance.processes) {
        const key = `${instance.id}/${process.declaration.kind === 'on' ? process.declaration.name : 'start'}`;
        (process.resumable ? resumable : generic).push(key);
        // Blocks stay zero for generator bodies: they have no machine to measure.
        programs.push(Object.freeze({ key, blocks: process.resumable?.blocks ?? 0 }));
      }
    return Object.freeze({
      resumable: Object.freeze(resumable),
      generic: Object.freeze(generic),
      programs: Object.freeze(programs),
      bindings: Object.freeze(this.instances.map((instance) => instance.bindingReport())),
      oscillatorParks: this.oscillatorParking?.parks ?? 0,
      oscillatorWakes: this.oscillatorParking?.wakes ?? 0,
      burstEntries: this.burstProcessEntries,
      burstSteps: this.burstProcessSteps,
    });
  }
  /**
   * Read-only diagnostic view of boundary and Direct-checkpoint counters. Reachable only via
   * `Symbol.for('mica-js.simulator/checkpoints')`; zero counters mean diagnostics were off.
   */
  private checkpointReport(): unknown {
    const boundary = this.boundaryStats;
    return Object.freeze({
      diagnostics: this.checkpointDiagnostics,
      batchExecution:
        this.batchStats === undefined
          ? undefined
          : Object.freeze({
              process: Object.freeze({
                ...this.batchStats.process,
                declines: Object.freeze({ ...this.batchStats.process.declines }),
              }),
              jit: Object.freeze({
                ...this.batchStats.jit,
                declines: Object.freeze({ ...this.batchStats.jit.declines }),
              }),
            }),
      boundary: Object.freeze({
        calls: boundary?.calls ?? 0,
        empty: boundary?.empty ?? 0,
        publishes: boundary?.publishes ?? 0,
        batches: boundary?.batches ?? 0,
        reactions: boundary?.reactions ?? 0,
        captures: boundary?.captures ?? 0,
        sources: Object.freeze({ ...(boundary?.sources ?? EMPTY_BOUNDARY_SOURCES) }),
      }),
      checkpoints: Object.freeze(
        this.instances.flatMap((instance) =>
          instance.jits.map((jit) => {
            const stats = this.checkpointDiagnostics ? readDirectCheckpointStats(jit) : undefined;
            return Object.freeze({
              instance: instance.id,
              publications: stats?.publications ?? 0,
              finishes: stats?.finishes ?? 0,
              emptySuffixes: stats?.emptySuffixes ?? 0,
              boundaryCalls: stats?.boundaryCalls ?? 0,
              continues: stats?.continues ?? 0,
              exits: stats?.exits ?? 0,
            });
          }),
        ),
      ),
    });
  }
  assertAlive(instance?: Instance): void {
    if (this.status === 'disposed' || (instance && !instance.valid))
      throw this.error('OBJECT_DISPOSED', 'Object is disposed', instance);
  }
  /** Admission for a call that may change board state or is visible to a device. */
  assertCallAllowed(instance?: Instance): void {
    this.admit(instance, false);
  }
  /** Admission for a read-only entry point: a faulted board stays inspectable. */
  assertReadAllowed(instance?: Instance): void {
    this.admit(instance, true);
  }
  /** Debug state/memory inspection is allowed only while the board is idle (ready or faulted). */
  assertDebugInspectAllowed(instance?: Instance): void {
    this.assertAlive(instance);
    if (this.phase !== 'idle')
      throw this.error('INVALID_CALL_STATE', 'Debug inspection requires idle phase', instance);
  }
  private admit(instance: Instance | undefined, allowFaulted: boolean): void {
    this.assertAlive(instance);
    if (instance && ['execute', 'translate', 'dispose', 'assembly'].includes(this.phase))
      throw this.error('INVALID_CALL_STATE', 'Operation is not allowed in this phase', instance);
    if (!allowFaulted && this.status === 'faulted')
      throw this.error('BOARD_FAULTED', 'Board is faulted', instance);
  }
  error(
    code: RuntimeDiagnosticCode,
    message: string,
    instance?: Instance,
    cause?: unknown,
    phase?: RuntimePhase,
  ): SimulationError {
    const electrical = cause instanceof ElectricalError ? cause : undefined;
    return new SimulationError(
      Object.freeze({
        code,
        message,
        phase: phase ?? (this.phase === 'idle' ? 'host' : (this.phase as RuntimePhase)),
        time: this.time,
        ...(electrical?.instanceId !== undefined
          ? { instanceId: electrical.instanceId }
          : instance
            ? { instanceId: instance.id }
            : {}),
        ...(electrical?.resource !== undefined ? { resource: electrical.resource } : {}),
        ...modelLocation(cause),
        ...(cause === undefined ? {} : { cause }),
        related: Object.freeze([]),
      }),
    );
  }
  wrap(
    cause: unknown,
    code: RuntimeDiagnosticCode,
    phase: RuntimePhase,
    instance?: Instance,
  ): SimulationError {
    if (
      cause instanceof SimulationError &&
      !['DEVICE_CALLBACK_FAILED', 'JIT_FAILED', 'CLEANUP_FAILED'].includes(code)
    )
      return cause;
    const ownCode =
      cause instanceof ElectricalError ||
      cause instanceof ElectricalParameterError ||
      cause instanceof AsyncHookError
        ? cause.code
        : undefined;
    return this.error(
      phase !== 'dispose' && ownCode ? ownCode : code,
      cause instanceof Error ? cause.message : String(cause),
      instance,
      cause,
      phase,
    );
  }
  fault(error: SimulationError): void {
    if (this.status !== 'ready') return;
    this.status = 'faulted';
    this.primary = error;
    this.dispatchDepth++;
    try {
      this.errors.fire(error.diagnostic);
    } finally {
      this.dispatchDepth--;
    }
  }
  private diagnostic(code: RuntimeDiagnosticCode, cause: unknown, instance?: Instance): void {
    const diagnostic = this.error(
      code,
      cause instanceof Error ? cause.message : String(cause),
      instance,
      cause,
    ).diagnostic;
    this.dispatchDepth++;
    try {
      this.diagnostics.fire(diagnostic);
    } finally {
      this.dispatchDepth--;
    }
  }
  private fallback(cause: unknown): void {
    try {
      console.error(cause);
    } catch {
      /* Reporting cannot replace the primary failure. */
    }
  }
  report(instance: Instance, cause: unknown): void {
    if (this.status === 'disposed') {
      this.fallback(cause);
      return;
    }
    if (!instance.valid) {
      this.diagnostic('STALE_REPORT', cause, instance);
      return;
    }
    if (this.status === 'faulted') {
      this.diagnostic('REPORTED_ERROR', cause, instance);
      return;
    }
    this.fault(
      this.error(
        'REPORTED_ERROR',
        cause instanceof Error ? cause.message : String(cause),
        instance,
        cause,
        'report',
      ),
    );
  }
  topicBridge(owner?: Instance): TopicBridge {
    const facade = Object.freeze({
      onDidReceive: ((
        listener: (message: TopicMessage) => unknown,
        thisArgs?: unknown,
        disposables?: Disposable[],
      ) => {
        this.assertCallAllowed(owner);
        const entry: TopicListener = {
          ...(owner ? { owner } : {}),
          call: (message) => listener.call(thisArgs, message),
        };
        this.listeners.add(entry);
        if (!owner) this.hostListeners++;
        let active = true;
        const disposable = {
          dispose: () => {
            if (active) {
              active = false;
              // Deleting decides the decrement, so a cleared set cannot drive the count negative.
              if (this.listeners.delete(entry) && !owner) this.hostListeners--;
            }
          },
        };
        disposables?.push(disposable);
        owner?.resources.push(disposable);
        return disposable;
      }) as Event<TopicMessage>,
      publish: (topic: string, payload: unknown) => {
        this.assertCallAllowed(owner);
        if (typeof topic !== 'string') throw new TypeError('Topic must be a string');
        this.dispatchDepth++;
        const prof = this.profiler;
        const prevBucket = prof !== undefined ? prof.enter(ProfilerBucket.JsBridge) : -1;
        try {
          const message = Object.freeze({ topic, payload });
          for (const entry of [...this.listeners]) {
            if (entry.owner && this.status !== 'ready') continue;
            try {
              const result = entry.call(message);
              if (entry.owner) acceptSync(result);
            } catch (cause) {
              if (entry.owner)
                this.fault(this.wrap(cause, 'DEVICE_CALLBACK_FAILED', 'topic', entry.owner));
              else this.diagnostic('HOST_LISTENER_FAILED', cause);
            }
          }
        } finally {
          if (prof !== undefined) prof.leave(prevBucket);
          this.dispatchDepth--;
        }
      },
    });
    // The admission check and the owner-less listener count stay off the public contract: they
    // exist for the adapter layer, which decides whether anyone would receive a message.
    registerPublishGate(facade, {
      assertPublishAllowed: () => this.assertCallAllowed(owner),
      hostListeners: () => this.hostListeners,
    });
    return facade;
  }
  private enqueue(process: Process): void {
    if (this.oscillatorParking?.parkedCount) {
      this.oscillatorParking.wakeForProcess(process, this.time);
    }
    if (process.state === 'idle') {
      process.state = 'queued';
      this.models.push(process);
    } else if (process.state !== 'queued') process.pending = true;
  }
  queueJit(jit: Jit): void {
    if (jit.active && !jit.stopped && !jit.queued && !jit.debug.halted) {
      jit.queued = true;
      this.readyJits.push(jit);
    }
  }
  scheduleJitWake(jit: Jit, due: number): void {
    const token = ++jit.wakeToken;
    jit.wakeDue = due;
    this.events.push(due, () => {
      if (token !== jit.wakeToken || !jit.active || jit.stopped || jit.debug.halted) return;
      jit.wakeDue = undefined;
      this.queueJit(jit);
    });
  }
  bumpWaiterEpoch(): void {
    this.waiterEpoch++;
  }
  recordTrap(trap: BoardTrapEvent): void {
    this.pendingTraps.push(Object.freeze(trap));
  }
  /**
   * Fail-closed admission for resuming generated code without a scheduler round trip.
   * The JIT must be the only direct owner, all same-time scheduler stages must be empty,
   * and no event may be due through the requested horizon. The target time is exclusive:
   * code must not resume at `executionEnd`.
   */
  canContinueDirect(jit: Jit, horizon: number): boolean {
    return (
      this.status === 'ready' &&
      this.phase === 'execute' &&
      !this.isFaulted &&
      this.execution === 'throughput' &&
      this.jits.length === 1 &&
      this.cpuCores.length === 0 &&
      this.jits[0] === jit &&
      jit.active &&
      !jit.stopped &&
      !jit.queued &&
      !jit.debug.halted &&
      this.readyJits.length === 0 &&
      this.models.length === 0 &&
      this.waitingJits.size === 0 &&
      this.time < this.executionEnd &&
      horizon >= this.time &&
      horizon < this.executionEnd &&
      this.events.nextTime > horizon
    );
  }
  private hasBatchOwner(instance: Instance): boolean {
    return (
      this.batchExecution && this.dispatchDepth === 0 && this.current === instance && instance.valid
    );
  }
  get hasBoundaryStats(): boolean {
    return this.boundaryStats !== undefined;
  }
  directBatchLimit(jit: Jit, now: number, deadline: number): number | undefined {
    const instance = jit.instance;
    if (
      !Number.isSafeInteger(now) ||
      !this.batchExecution ||
      this.dispatchDepth !== 0 ||
      this.current !== instance ||
      !instance.valid ||
      this.status !== 'ready' ||
      this.phase !== 'execute' ||
      this.isFaulted ||
      this.execution !== 'throughput' ||
      this.jits.length !== 1 ||
      this.cpuCores.length !== 0 ||
      this.jits[0] !== jit ||
      !jit.active ||
      jit.stopped ||
      jit.queued ||
      this.readyJits.length !== 0 ||
      this.models.length !== 0 ||
      this.waitingJits.size !== 0 ||
      this.time >= this.executionEnd ||
      now < this.time ||
      this.events.nextTime <= now ||
      this.pendingElectricalSlot !== -1 ||
      this.pendingSwitchedLength !== 0 ||
      this.pendingFusedLength !== 0 ||
      this.deferredDeadLength !== 0 ||
      this.observations.size !== 0
    )
      return undefined;
    const end = Math.min(deadline, this.executionEnd, this.events.nextTime);
    return Number.isSafeInteger(end) && end > now ? end : undefined;
  }
  recordBatch(kind: BatchKind, stage: BatchStage): void {
    const stats = this.batchStats?.[kind];
    if (stats !== undefined) stats[stage]++;
  }
  stageBatchPublication(instance: Instance, kind: BatchKind): void {
    const publications = this.batchPublications;
    if (publications === undefined) return;
    let counts = publications.get(instance);
    if (counts === undefined) publications.set(instance, (counts = { process: 0, jit: 0 }));
    counts[kind]++;
  }
  declineBatch(kind: BatchKind, reason: BatchDecline): undefined {
    const counts = this.batchStats?.[kind].declines;
    if (counts !== undefined) counts[reason] = (counts[reason] ?? 0) + 1;
    return undefined;
  }
  /**
   * Scheduler admission for one already-bound batch. A decline leaves the caller's
   * original position untouched, even if a dependency wakes an oscillator.
   */
  prepareBatch(batch: BoundBatch, schedulerYieldAt?: number): PreparedBatch | undefined {
    const kind = batch.resumeBlock === undefined ? 'jit' : 'process';
    if (kind === 'process') this.recordBatch(kind, 'attempts');
    if (this.status !== 'ready' || this.phase !== 'execute' || !this.hasBatchOwner(batch.instance))
      return this.declineBatch(kind, 'scheduler');
    if (this.models.length !== 0 || this.readyJits.length !== 0)
      return this.declineBatch(kind, 'ready');
    // A sleeping JIT owns no dispatch before its next timer or dependency write. The
    // timer is part of events.time and the bound plan guards every written slot.
    // Automatically folded polls also have a scheduler-computed boundary.
    for (const waiter of this.waitingJits) {
      if (waiter.debug.halted) continue;
      if (
        (waiter.pollingWait && waiter.pollingPeriod > 0) ||
        !waiter.instance.dependenciesCurrent(waiter.dependencies)
      )
        return this.declineBatch(kind, 'waiter');
    }
    if (!this.boundaryIsClean()) return this.declineBatch(kind, 'publication');
    if (
      this.oscillatorParking?.parkedCount &&
      this.oscillatorParking.wakeForBatch(batch.instance, batch.writes, this.time)
    )
      return this.declineBatch(kind, 'publication');
    const nextEventAt = this.events.nextTime;
    if (!(nextEventAt > this.time)) return this.declineBatch(kind, 'window');
    const prepared = batch.prepare(this.time, this.executionEnd, nextEventAt, schedulerYieldAt);
    if (typeof prepared === 'string') return this.declineBatch(kind, prepared);
    this.recordBatch(kind, 'admitted');
    return prepared;
  }
  public bumpVersionEpoch(): void {
    this.versionEpochBox[0]!++;
  }
  setBoardTimeFromCpu(nextTime: number): void {
    if (nextTime > this.time) this.time = nextTime;
  }
  public noteDirectNonTargetBump(count = 1): void {
    this.directNonTargetVersionBumps += count;
  }
  noteFastSwitchedCommit(changed: boolean): void {
    if (changed) this.versionEpochBox[0]!++;
    this.fusionPlan.switchedSolves++;
  }
  invalidate(slot: ResourceSlot): void {
    if (slot.oscillatorState) this.wakeParkedResource(slot);
    slot.version++;
    this.versionEpochBox[0]!++;
    this.flagWaiters(slot);
    const stateListeners = slot.stateListeners;
    if (stateListeners !== undefined && stateListeners.size > 0) {
      for (const listener of [...stateListeners]) listener();
    }
    const subs = slot.subscribers;
    const count = subs.size;
    if (count === 0) return;
    const sole = count === 1 ? slot.soleSubscriber : undefined;
    if (sole !== undefined) this.observations.add(sole.order!);
    else for (const observation of subs) this.observations.add(observation.order!);
  }
  /** Records a resource version bumped outside :func:`invalidate` (direct JIT writes). */
  noteResourceVersion(slot: ResourceSlot): void {
    if (slot.oscillatorState) this.wakeParkedResource(slot);
    this.versionEpochBox[0]!++;
    this.flagWaiters(slot);
  }
  /** Flags every parked JIT that recorded `slot`, so the next round rescans it exactly once. */
  private flagWaiters(slot: ResourceSlot): void {
    const waiters = slot.waiters;
    if (waiters === undefined || waiters.size === 0) return;
    for (const jit of waiters) jit.dependencyDirty = true;
    this.waiterEpoch++;
  }
  /**
   * Registers a parked JIT on the slots its predicate recorded. A later version bump then
   * flags that JIT directly, so a scheduler round rescans dependencies only when the
   * evidence it would read has actually moved.
   */
  private watchWaiter(jit: Jit): void {
    const dependencies = jit.dependencies;
    if (jit.waiterSlots === dependencies) return;
    if (this.oscillatorParking?.parkedCount && dependencies !== undefined) {
      let woke = false;
      for (const slot of dependencies.keys())
        if (this.oscillatorParking.wakeForResource(slot, this.time)) woke = true;
      if (woke) {
        this.publish();
        this.flushDeferredElectrical();
      }
    }
    const previous = jit.waiterSlots;
    if (previous !== undefined) for (const slot of previous.keys()) slot.waiters?.delete(jit);
    if (dependencies !== undefined)
      for (const slot of dependencies.keys()) (slot.waiters ??= new Set()).add(jit);
    jit.waiterSlots = dependencies;
    this.bridgeStructuralEpoch++;
    // The recorded versions are only proven current by a scan after this registration, so
    // a write in the same round cannot be missed.
    jit.dependencyDirty = true;
  }
  /**
   * Parks a JIT on the versions it just recorded. Registering here instead of in the scan
   * makes `waiterEpoch` a complete wake source: the scan can then be skipped whenever no
   * parked JIT was flagged or registered since the last scan, and no poll is due.
   */
  parkWaiter(jit: Jit): void {
    if (!this.waitingJits.has(jit)) {
      this.waitingJits.add(jit);
      if (jit.pollingWait && jit.pollingPeriod > 0) this.pollingWaiterCount++;
    }
    this.watchWaiter(jit);
    jit.dependencyDirty = true;
    this.waiterEpoch++;
  }
  /** Wakes or drops a parked JIT and removes the registrations that would flag it later. */
  unparkWaiter(jit: Jit): void {
    if (this.waitingJits.delete(jit) && jit.pollingWait) {
      if (jit.pollingPeriod > 0) this.pollingWaiterCount--;
      jit.pollingWait = false;
    }
    const slots = jit.waiterSlots;
    if (slots !== undefined) {
      for (const slot of slots.keys()) slot.waiters?.delete(jit);
      jit.waiterSlots = undefined;
      this.bridgeStructuralEpoch++;
    }
  }
  /**
   * Checkpoint source for cached dependency evidence. An unchanged value since a previous
   * checkpoint proves no resource version moved in between, which is enough to reuse that
   * evidence without scanning it.
   */
  get resourceEpoch(): number {
    return this.versionEpochBox[0]!;
  }
  /** Pin slot of an electrical endpoint; bound once because the board order is fixed. */
  electricalSlot(pin: ElectricalPin): number {
    return this.electricalSlots.get(pin)!;
  }
  /** Entry for compiled resource bindings where `pin.intent` is written before marking dirty. */
  readonly markPin = (slot: number): void => {
    const parking = this.oscillatorParking;
    if (parking?.parkedCount) {
      const pin = this.pinsBySlot[slot]!;
      if (this.parkedPinMask[slot] !== 0) {
        // Compiled writers assign `pin.intent` before calling `markPin`.
        const intent = pin.intent;
        parking.wakeForPin(slot, this.time);
        pin.intent = intent;
      }
      if (parking.parkedCount) {
        parking.touchPinIntent(slot, EMPTY_BRANCHES, pin.intent, this.time);
      }
    }
    this.markElectricalDirty(slot);
  };
  markElectricalDirty(slot: number): void {
    if (this.constantPinSwitchedNets[slot] !== undefined)
      this.demoteConstantPinSwitchedNets(slot, false);
    if (this.deadElectricalSlots[slot] !== 0) return;
    const switched = this.switchedNetBySlot[slot];
    if (switched !== undefined) {
      if (this.inFusedSettle) {
        if (switched.directSync !== undefined && this.stageFusedSwitched(switched)) return;
        if (
          !switched.cyclic &&
          switched.active &&
          !switched.pending &&
          !this.hasSwitchedObservers(switched) &&
          this.settleSwitchedNetInPlace(switched)
        ) {
          return;
        }
      }
      if (!switched.pending) {
        switched.pending = true;
        this.pendingSwitchedNets[this.pendingSwitchedLength++] = switched;
      }
      return;
    }
    const pending = this.pendingElectricalSlot;
    if (pending === slot) return;
    const stamps = this.dirtyElectricalStamps;
    if (slot >= stamps.length) throw new RangeError('Electrical slot is outside the board');
    const epoch = this.dirtyElectricalEpoch;
    if (stamps[slot] === epoch) return;
    stamps[slot] = epoch;
    if (pending >= 0) {
      // The promoted batch holds the single pending slot first, then this one.
      const list = this.dirtyElectricalSlots;
      list[0] = pending;
      list[1] = slot;
      stamps[pending] = epoch;
      this.dirtyElectricalLength = 2;
      this.pendingElectricalSlot = -2;
      return;
    }
    if (pending === -1) {
      this.pendingElectricalSlot = slot;
      return;
    }
    this.dirtyElectricalSlots[this.dirtyElectricalLength++] = slot;
  }
  private clearPendingFusedFast(): void {
    this.pendingFusedFastNet = undefined;
    this.pendingFusedFastSamples = undefined;
    this.pendingFusedFastVal = undefined;
  }
  /** Dynamically promote a statically dead net and its coupled dead closure to live. */
  promoteDeadPin(slot: number): void {
    const prof = this.profiler;
    const prevBucket = prof !== undefined ? prof.enter(ProfilerBucket.ElectricalSwitched) : -1;
    try {
      if (this.cpuCores.length > 0) {
        const seenRuntimes = new Set<object>();
        for (let i = 0; i < this.cpuCores.length; i++) {
          const rt = this.cpuCores[i]!.runtime;
          if (!seenRuntimes.has(rt)) {
            seenRuntimes.add(rt);
            rt.flushDeferredDeadArenaPins();
          }
        }
        this.commitDeferredDeadWrites();
      }
      if (this.parkedPinMask[slot] !== 0) this.oscillatorParking?.wakeForPin(slot, this.time);
      this.clearPendingFusedFast();
      if (this.deadElectricalSlots[slot] === 0) return;
      const { slotNet, netSlots, netKinds, netVoltages, netCoupling } = this.fusionPlan;
      const netCount = netKinds.length;
      const startNet = slotNet[slot]!;
      const queued = new Uint8Array(netCount);
      const promotedNets: number[] = [];
      const demoteSet = new Set<number>();

      const enqueue = (netIdx: number): void => {
        if (
          queued[netIdx] !== 0 ||
          netVoltages[netIdx] !== undefined ||
          netKinds[netIdx] !== 'dead'
        ) {
          return;
        }
        queued[netIdx] = 1;
        promotedNets.push(netIdx);
      };

      const expandFrom = (startIndex: number): void => {
        for (let head = startIndex; head < promotedNets.length; head++) {
          const curNet = promotedNets[head]!;
          const staticNeighbors = netCoupling[curNet]!;
          for (let i = 0; i < staticNeighbors.length; i++) {
            enqueue(staticNeighbors[i]!);
          }
          const curSlots = netSlots[curNet]!;
          for (let i = 0; i < curSlots.length; i++) {
            const pin = this.pinsBySlot[curSlots[i]!];
            if (pin === undefined) continue;
            const intent = pin.intent;
            for (let j = 0; j < intent.length; j++) {
              const toSlot = this.electricalSlots.get(intent[j]!.to);
              if (toSlot === undefined) continue;
              const dstNet = slotNet[toSlot]!;
              if (dstNet === curNet || netVoltages[dstNet] !== undefined) continue;
              const kind = netKinds[dstNet];
              if (kind === 'dead') enqueue(dstNet);
              else if (kind === 'single-node-switched') demoteSet.add(dstNet);
            }
          }
        }
      };

      enqueue(startNet);
      expandFrom(0);

      // Reverse dynamic coupling: any remaining dead net whose current intent targets a queued
      // net must also be promoted until reaching a fixed point.
      while (true) {
        const prevLen = promotedNets.length;
        for (let netIdx = 0; netIdx < netCount; netIdx++) {
          if (queued[netIdx] !== 0 || netKinds[netIdx] !== 'dead') continue;
          const slots = netSlots[netIdx]!;
          let coupledToPromoted = false;
          for (let i = 0; i < slots.length && !coupledToPromoted; i++) {
            const pin = this.pinsBySlot[slots[i]!];
            if (pin === undefined) continue;
            const intent = pin.intent;
            for (let j = 0; j < intent.length; j++) {
              const toSlot = this.electricalSlots.get(intent[j]!.to);
              if (toSlot === undefined) continue;
              const dstNet = slotNet[toSlot]!;
              if (dstNet !== netIdx && queued[dstNet] !== 0) {
                coupledToPromoted = true;
                break;
              }
            }
          }
          if (coupledToPromoted) enqueue(netIdx);
        }
        if (promotedNets.length === prevLen) break;
        expandFrom(prevLen);
      }

      const promotedSlots: number[] = [];
      if (this.oscillatorParking?.parkedCount)
        for (const netIdx of promotedNets)
          for (const pinSlot of netSlots[netIdx]!)
            if (this.parkedPinMask[pinSlot] !== 0)
              this.oscillatorParking.wakeForPin(pinSlot, this.time);
      for (let i = 0; i < promotedNets.length; i++) {
        const netIdx = promotedNets[i]!;
        const slots = netSlots[netIdx]!;
        for (let j = 0; j < slots.length; j++) {
          const s = slots[j]!;
          this.deadElectricalSlots[s] = 0;
          promotedSlots.push(s);
        }
        if (netKinds[netIdx] === 'dead') {
          netKinds[netIdx] = 'residual';
          this.fusionPlan.counts.dead--;
          this.fusionPlan.counts.residual++;
          this.fusionPlan.promotions++;
        }
      }

      for (const switchedNetIdx of demoteSet) {
        this.demoteSwitchedNet(switchedNetIdx, undefined, true);
      }

      this.bridgeStructuralEpoch++;
      this.flushDeferredElectrical();
      if (promotedSlots.length === 1) {
        this.network.solveSlotInto(promotedSlots[0]!, this.publishSlot);
      } else if (promotedSlots.length > 1) {
        this.network.solveSlotBatchInto(promotedSlots, promotedSlots.length, this.publishSlot);
      }
      for (let i = 0; i < promotedSlots.length; i++) this.markElectricalDirty(promotedSlots[i]!);
      for (const jit of this.jits) invalidateJitForFusion(jit);
      for (let i = 0; i < promotedNets.length; i++) {
        this.invalidateDirectSyncDependents(promotedNets[i]!);
      }
      if (this.cpuCores.length > 0) {
        for (let i = 0; i < this.cpuCores.length; i++) {
          this.cpuCores[i]!.runtime.resetPinSyncEpoch();
        }
      }
    } finally {
      if (prof !== undefined) prof.leave(prevBucket);
    }
  }
  private invalidateDirectSyncDependents(netIdx: number): void {
    this.clearPendingFusedFast();
    const slots = this.fusionPlan.netSlots[netIdx];
    const nets = this.fusionPlan.switchedNetsByNet;
    for (let i = 0; i < nets.length; i++) {
      const other = nets[i];
      const sync = other?.directSync;
      if (sync === undefined) continue;
      if (sync.writesSwitchedNets.includes(netIdx)) {
        other!.directSync = undefined;
        other!.fastReaction = undefined;
        this.bridgeStructuralEpoch++;
        continue;
      }
      if (slots !== undefined) {
        let matched = false;
        for (const target of sync.targets) {
          if (target.kind !== 'chain') continue;
          for (const slot of slots) {
            const sampleSlot = this.sampleSlotsBySlot[slot];
            if (sampleSlot !== undefined && target.chain.dependencies.has(sampleSlot)) {
              matched = true;
              break;
            }
          }
          if (matched) break;
        }
        if (matched) {
          other!.directSync = undefined;
          other!.fastReaction = undefined;
          this.bridgeStructuralEpoch++;
        }
      }
    }
  }
  private demoteOrPromoteNet(netIdx: number, syncImmediate: boolean): void {
    const kind = this.fusionPlan.netKinds[netIdx];
    if (kind === 'dead') {
      const targetSlot = this.fusionPlan.netSlots[netIdx]?.[0];
      if (targetSlot !== undefined) this.promoteDeadPin(targetSlot);
    } else if (kind === 'single-node-switched') {
      this.demoteSwitchedNet(netIdx, undefined, syncImmediate);
    }
  }
  demoteConstantPinSwitchedNets(slot: number, syncImmediate: boolean): void {
    const deps = this.constantPinSwitchedNets[slot];
    if (deps === undefined) return;
    for (const net of deps) {
      if (net.active) this.demoteSwitchedNet(net.netIdx, undefined, syncImmediate);
    }
  }
  /** Demote a `single-node-switched` net back to residual `ElectricalNetwork` solving. */
  demoteSwitchedNet(netIdx: number, coupledNetIdx?: number, syncImmediate = false): void {
    const prof = this.profiler;
    const prevBucket = prof !== undefined ? prof.enter(ProfilerBucket.ElectricalSwitched) : -1;
    try {
      this.clearPendingFusedFast();
      this.digitalNetBank.invalidateNet(netIdx);
      const net = this.fusionPlan.switchedNetsByNet[netIdx];
      if (net !== undefined && net.active) {
        if (this.oscillatorParking?.parkedCount)
          for (const slot of net.slots)
            if (this.parkedPinMask[slot] !== 0) this.oscillatorParking.wakeForPin(slot, this.time);
        net.active = false;
        net.pending = false;
        net.fusedPending = false;
        net.directSync = undefined;
        net.fastReaction = undefined;
        for (let i = 0; i < net.slots.length; i++) {
          this.switchedNetBySlot[net.slots[i]!] = undefined;
        }
        this.fusionPlan.netKinds[netIdx] = 'residual';
        this.fusionPlan.counts.singleNodeSwitched--;
        this.fusionPlan.counts.residual++;
        this.fusionPlan.demotions++;
        this.bridgeStructuralEpoch++;
        this.flushDeferredElectrical();
        if (syncImmediate) {
          if (net.slots.length === 1) {
            this.network.solveSlotInto(net.slots[0]!, this.publishSlot);
          } else {
            this.network.solveSlotBatchInto(net.slots, net.slots.length, this.publishSlot);
          }
        } else {
          for (let i = 0; i < net.slots.length; i++) this.markElectricalDirty(net.slots[i]!);
        }
        for (const jit of this.jits) invalidateJitForFusion(jit);
        this.invalidateDirectSyncDependents(netIdx);
      }
      if (coupledNetIdx !== undefined && coupledNetIdx >= 0 && coupledNetIdx !== netIdx) {
        this.demoteOrPromoteNet(coupledNetIdx, syncImmediate);
      }
      if (net !== undefined) {
        for (const pin of net.pins) {
          for (const branch of pin.intent) {
            const toSlot = this.electricalSlots.get(branch.to);
            if (toSlot === undefined) continue;
            const dstNet = this.fusionPlan.slotNet[toSlot]!;
            if (dstNet !== netIdx && this.fusionPlan.netVoltages[dstNet] === undefined) {
              this.demoteOrPromoteNet(dstNet, syncImmediate);
            }
          }
        }
      }
    } finally {
      if (prof !== undefined) prof.leave(prevBucket);
    }
  }
  hasSwitchedObservers(net: SwitchedNet): boolean {
    const slots = net.slots;
    for (let i = 0; i < slots.length; i++) {
      const resource = this.sampleSlotsBySlot[slots[i]!]!;
      if (
        resource.subscribers.size !== 0 ||
        (resource.waiters !== undefined && resource.waiters.size !== 0)
      )
        return true;
    }
    return false;
  }
  private commitSwitchedSamples(
    net: SwitchedNet,
    samples: readonly PinSample[],
    notifyObservers: boolean,
  ): boolean {
    const pins = net.pins;
    const slots = net.slots;
    let changed = false;
    for (let i = 0; i < pins.length; i++) {
      const pin = pins[i]!;
      const next = samples[i]!;
      const prev = pin.sample;
      if (
        prev === next ||
        (prev.voltage === next.voltage && prev.level === next.level && prev.status === next.status)
      )
        continue;
      pin.sample = next;
      changed = true;
      if (notifyObservers) {
        this.publishSlot(slots[i]!);
      } else {
        const resource = this.sampleSlotsBySlot[slots[i]!]!;
        if (resource.oscillatorState) this.wakeParkedResource(resource);
        resource.version++;
        this.versionEpochBox[0]!++;
      }
    }
    if (changed) this.digitalNetBank.syncNetFromCurrentState(net.netIdx);
    return changed;
  }
  noteSwitchedSolve(): void {
    this.fusionPlan.switchedSolves++;
  }
  /** Settle an unsubscribed `single-node-switched` net in place without boundary scheduling. */
  settleSwitchedNetInPlace(net: SwitchedNet): boolean {
    if (
      !net.active ||
      net.pending ||
      net.directSync !== undefined ||
      this.hasSwitchedObservers(net)
    ) {
      return false;
    }
    const samples = resolveSwitchedNetSamplesFast(
      net,
      this.electricalSlots,
      this.fusionPlan.slotNet,
      this.fusionPlan.constantVoltages,
    );
    if (samples === null) {
      this.demoteSwitchedNet(net.netIdx, lastDemoteCoupledNetIdx(), false);
      return false;
    }
    this.fusionPlan.switchedSolves++;
    this.commitSwitchedSamples(net, samples, false);
    return true;
  }
  /**
   * Inline skip for a proven single-write pin intent on a 2-pin `edgeGuard` net:
   * returns `1` when skipped/unchanged (committing samples inline), `2` when an edge matches
   * and was staged directly into `pendingFusedNets`, or `0` to fall back.
   */
  trySkipSingleWriteFusedEdge(
    net: SwitchedNet,
    writtenPin: ElectricalPin,
    writtenIntent: readonly ResistorBranch[],
    cachedSamples?: readonly PinSample[],
  ): 0 | 1 | 2 {
    const fast = net.fastReaction;
    if (
      fast === undefined ||
      !net.active ||
      net.pending ||
      net.fusedPending ||
      fast.edgeGuard === undefined ||
      this.boundaryStats !== undefined
    ) {
      return 0;
    }
    const other = fast.pin0 === writtenPin ? fast.pin1 : fast.pin0;
    if (other.intent.length !== 0) return 0;
    const w0 = fast.sampleSlot0.waiters;
    if (w0 !== undefined && w0.size !== 0) return 0;
    const w1 = fast.sampleSlot1.waiters;
    if (w1 !== undefined && w1.size !== 0) return 0;

    let samples: readonly PinSample[] | null;
    if (cachedSamples !== undefined) samples = cachedSamples;
    else if (writtenIntent === net.cachedIntent0) samples = net.cachedSamples0!;
    else if (writtenIntent === net.cachedIntent1) samples = net.cachedSamples1!;
    else {
      samples = resolveSwitchedNetSamplesFast(
        net,
        this.electricalSlots,
        this.fusionPlan.slotNet,
        this.fusionPlan.constantVoltages,
      );
      if (samples === null) {
        this.demoteSwitchedNet(net.netIdx, lastDemoteCoupledNetIdx(), false);
        return 0;
      }
    }
    const nextSample = samples[fast.pinIndexInNet]!;
    const field = fast.field;
    const reaction = fast.reaction;
    const previous = reaction.previous;
    let nextVal: unknown;
    let changed: boolean;
    if (field === 'level') {
      const level = nextSample.level;
      nextVal = level;
      changed = previous !== level;
      const guard = fast.edgeGuard;
      if (
        changed &&
        (!guard.hasRequirePrevious || previous === guard.requirePrevious) &&
        (!guard.hasRequireCurrent || level === guard.requireCurrent) &&
        (!guard.hasForbidCurrent || level !== guard.forbidCurrent)
      ) {
        if (!net.cyclic) {
          if (this.pendingFusedLength === 0) {
            this.pendingFusedFastNet = net;
            this.pendingFusedFastSamples = samples;
            this.pendingFusedFastVal = level;
          } else {
            this.clearPendingFusedFast();
          }
          net.fusedPending = true;
          this.pendingFusedNets[this.pendingFusedLength++] = net;
          return 2;
        }
        return 0;
      }
    } else {
      nextVal =
        field === undefined || field === 'sample'
          ? nextSample
          : field === 'voltage'
            ? nextSample.voltage
            : nextSample.status;
      changed = !fastSame(previous, nextVal);
      if (changed && matchesEdgeGuard(fast.edgeGuard, previous, nextVal)) {
        if (!net.cyclic) {
          if (this.pendingFusedLength === 0) {
            this.pendingFusedFastNet = net;
            this.pendingFusedFastSamples = samples;
            this.pendingFusedFastVal = nextVal;
          } else {
            this.clearPendingFusedFast();
          }
          net.fusedPending = true;
          this.pendingFusedNets[this.pendingFusedLength++] = net;
          return 2;
        }
        return 0;
      }
    }

    let bumped = false;
    const s0 = samples[0]!;
    const p0 = fast.pin0;
    const prev0 = p0.sample;
    if (
      prev0 !== s0 &&
      !(prev0.level === s0.level && prev0.voltage === s0.voltage && prev0.status === s0.status)
    ) {
      p0.sample = s0;
      if (fast.sampleSlot0.oscillatorState) this.wakeParkedResource(fast.sampleSlot0, true);
      fast.sampleSlot0.version++;
      bumped = true;
    }
    const s1 = samples[1]!;
    const p1 = fast.pin1;
    const prev1 = p1.sample;
    if (
      prev1 !== s1 &&
      !(prev1.level === s1.level && prev1.voltage === s1.voltage && prev1.status === s1.status)
    ) {
      p1.sample = s1;
      if (fast.sampleSlot1.oscillatorState) this.wakeParkedResource(fast.sampleSlot1, true);
      fast.sampleSlot1.version++;
      bumped = true;
    }
    if (bumped) this.versionEpochBox[0]!++;
    this.fusionPlan.switchedSolves++;
    if (changed) {
      reaction.previous = nextVal;
      this.fusionPlan.fusedSyncDispatches++;
      this.fusionPlan.fusedEdgeSkips++;
    }
    return 1;
  }
  isWasmBridgeClean(): boolean {
    return (
      this.pendingElectricalSlot === -1 &&
      this.pendingSwitchedLength === 0 &&
      this.deferredDeadLength === 0 &&
      this.pendingFusedLength === 0 &&
      this.observations.size === 0 &&
      this.models.length === 0 &&
      this.boundaryStats === undefined &&
      !this.isFaulted
    );
  }
  stagePendingFromWasmBridge(
    net: SwitchedNet,
    samples: readonly PinSample[],
    preVal: unknown,
  ): void {
    if (!net.active || net.fusedPending) return;
    net.fusedPending = true;
    this.pendingFusedNets[this.pendingFusedLength++] = net;
    if (this.pendingFusedLength === 1) {
      this.pendingFusedFastNet = net;
      this.pendingFusedFastSamples = samples;
      this.pendingFusedFastVal = preVal;
    } else {
      this.clearPendingFusedFast();
    }
  }
  /** Enqueue a `directSync` switched net for zero-boundary DAG settlement at the next pause/boundary. */
  stageFusedSwitched(net: SwitchedNet): boolean {
    if (!net.active || net.pending || net.cyclic || net.directSync === undefined) return false;
    if (net.sampleSlot0 !== undefined && net.sampleSlot1 !== undefined) {
      const w0 = net.sampleSlot0.waiters;
      if (w0 !== undefined && w0.size !== 0) return false;
      const w1 = net.sampleSlot1.waiters;
      if (w1 !== undefined && w1.size !== 0) return false;
    } else {
      const slots = net.slots;
      for (let i = 0; i < slots.length; i++) {
        const waiters = this.sampleSlotsBySlot[slots[i]!]!.waiters;
        if (waiters !== undefined && waiters.size !== 0) return false;
      }
    }
    this.clearPendingFusedFast();
    if (!net.fusedPending) {
      net.fusedPending = true;
      this.pendingFusedNets[this.pendingFusedLength++] = net;
    }
    return true;
  }
  private flushPendingFusedToSwitched(): void {
    this.clearPendingFusedFast();
    const count = this.pendingFusedLength;
    this.pendingFusedLength = 0;
    for (let i = 0; i < count; i++) {
      const net = this.pendingFusedNets[i]!;
      this.pendingFusedNets[i] = undefined!;
      net.fusedPending = false;
      if (net.active && !net.pending) {
        net.pending = true;
        this.pendingSwitchedNets[this.pendingSwitchedLength++] = net;
      }
    }
  }
  private requeueFusedWaveToSwitched(nets: SwitchedNet[], start: number, end: number): void {
    this.clearPendingFusedFast();
    for (let i = start; i < end; i++) {
      const net = nets[i]!;
      nets[i] = undefined!;
      if (net.active && !net.pending) {
        net.pending = true;
        this.pendingSwitchedNets[this.pendingSwitchedLength++] = net;
      }
    }
    this.flushPendingFusedToSwitched();
  }
  /**
   * Synchronously propagate pending `directSync` switched nets across acyclic cross-device
   * waves without returning to `boundary()`. Returns `false` whenever any target or wave must
   * hand back to the generic publication/scheduler path.
   */
  settleFusedSwitched(time: number, callerInstance?: Instance): boolean {
    if (this.pendingFusedLength === 0) return true;
    const fastNet = this.pendingFusedFastNet;
    const preSamples = this.pendingFusedFastSamples;
    const preVal = this.pendingFusedFastVal;
    this.pendingFusedFastNet = undefined;
    this.pendingFusedFastSamples = undefined;
    this.pendingFusedFastVal = undefined;
    if (this.pendingFusedLength === 1) {
      const net = this.pendingFusedNets[0]!;
      const fast = net.fastReaction;
      if (
        fast !== undefined &&
        net.active &&
        !net.cyclic &&
        fast.targetInstance !== callerInstance &&
        this.boundaryStats === undefined
      ) {
        const w0 = fast.sampleSlot0.waiters;
        const w1 = fast.sampleSlot1.waiters;
        if ((w0 === undefined || w0.size === 0) && (w1 === undefined || w1.size === 0)) {
          this.pendingFusedNets[0] = undefined!;
          this.pendingFusedLength = 0;
          net.fusedPending = false;
          const p0 = fast.pin0;
          const p1 = fast.pin1;
          const fastPre = fastNet === net && preSamples !== undefined;
          let samples: readonly PinSample[] | null | undefined = fastPre ? preSamples : undefined;
          if (samples === undefined) {
            if (p1.intent.length === 0) {
              const i0 = p0.intent;
              if (i0 === net.cachedIntent0) samples = net.cachedSamples0;
              else if (i0 === net.cachedIntent1) samples = net.cachedSamples1;
            } else if (p0.intent.length === 0) {
              const i1 = p1.intent;
              if (i1 === net.cachedIntent0) samples = net.cachedSamples0;
              else if (i1 === net.cachedIntent1) samples = net.cachedSamples1;
            }
            if (samples === undefined) {
              samples = resolveSwitchedNetSamplesFast(
                net,
                this.electricalSlots,
                this.fusionPlan.slotNet,
                this.fusionPlan.constantVoltages,
              );
            }
            if (samples === null) {
              this.demoteSwitchedNet(net.netIdx, lastDemoteCoupledNetIdx(), false);
              return false;
            }
          }
          let bumped = false;
          const s0 = samples[0]!;
          const prev0 = p0.sample;
          if (
            prev0 !== s0 &&
            !(
              prev0.level === s0.level &&
              prev0.voltage === s0.voltage &&
              prev0.status === s0.status
            )
          ) {
            p0.sample = s0;
            if (fast.sampleSlot0.oscillatorState) this.wakeParkedResource(fast.sampleSlot0, true);
            fast.sampleSlot0.version++;
            bumped = true;
          }
          const s1 = samples[1]!;
          const prev1 = p1.sample;
          if (
            prev1 !== s1 &&
            !(
              prev1.level === s1.level &&
              prev1.voltage === s1.voltage &&
              prev1.status === s1.status
            )
          ) {
            p1.sample = s1;
            if (fast.sampleSlot1.oscillatorState) this.wakeParkedResource(fast.sampleSlot1, true);
            fast.sampleSlot1.version++;
            bumped = true;
          }
          if (bumped) this.versionEpochBox[0]!++;
          this.fusionPlan.switchedSolves++;
          if (fastPre) {
            const previous = fast.reaction.previous;
            fast.reaction.previous = preVal;
            this.fusionPlan.fusedSyncDispatches++;
            this.time = time;
            const prevCurrent = this.current;
            const rf = fast.frame;
            rf.previous = previous;
            rf.current = preVal;
            if (fast.captures !== undefined) {
              const out = rf.captures;
              out.length = fast.captures.length;
              for (let c = 0; c < fast.captures.length; c++) {
                const capSpec = fast.captures[c]!;
                out[c] =
                  capSpec.kind === 'pinLevel' ? capSpec.pin.sample.level : capSpec.pin.sample;
              }
            }
            this.inFusedSettle = true;
            try {
              this.current = fast.targetInstance;
              fast.runReaction(rf);
            } catch (cause) {
              rf.previous = undefined;
              rf.current = undefined;
              rf.captures.length = 0;
              this.inFusedSettle = false;
              throw cause;
            }
            rf.previous = undefined;
            rf.current = undefined;
            rf.captures.length = 0;
            this.inFusedSettle = false;
            this.current = prevCurrent;
            if (this.pendingFusedLength !== 0) {
              return this.settleFusedSwitched(time, callerInstance);
            }
          } else {
            const field = fast.field;
            const sample = fast.pinIndexInNet === 0 ? s0 : s1;
            const reaction = fast.reaction;
            const previous = reaction.previous;
            let current: unknown;
            let changed: boolean;
            if (field === 'level') {
              current = sample.level;
              changed = previous !== current;
            } else {
              current =
                field === undefined || field === 'sample'
                  ? sample
                  : field === 'voltage'
                    ? sample.voltage
                    : sample.status;
              changed = !fastSame(previous, current);
            }
            if (changed) {
              reaction.previous = current;
              this.fusionPlan.fusedSyncDispatches++;
              const guard = fast.edgeGuard;
              const guardMatched =
                guard === undefined
                  ? true
                  : field === 'level'
                    ? (!guard.hasRequirePrevious || previous === guard.requirePrevious) &&
                      (!guard.hasRequireCurrent || current === guard.requireCurrent) &&
                      (!guard.hasForbidCurrent || current !== guard.forbidCurrent)
                    : matchesEdgeGuard(guard, previous, current);
              if (!guardMatched) {
                this.fusionPlan.fusedEdgeSkips++;
              } else {
                this.time = time;
                const prevCurrent = this.current;
                const rf = fast.frame;
                rf.previous = previous;
                rf.current = current;
                if (fast.captures !== undefined) {
                  const out = rf.captures;
                  out.length = fast.captures.length;
                  for (let c = 0; c < fast.captures.length; c++) {
                    const capSpec = fast.captures[c]!;
                    out[c] =
                      capSpec.kind === 'pinLevel' ? capSpec.pin.sample.level : capSpec.pin.sample;
                  }
                }
                this.inFusedSettle = true;
                try {
                  this.current = fast.targetInstance;
                  fast.runReaction(rf);
                } catch (cause) {
                  rf.previous = undefined;
                  rf.current = undefined;
                  rf.captures.length = 0;
                  this.inFusedSettle = false;
                  throw cause;
                }
                rf.previous = undefined;
                rf.current = undefined;
                rf.captures.length = 0;
                this.inFusedSettle = false;
                this.current = prevCurrent;
                if (this.pendingFusedLength !== 0) {
                  return this.settleFusedSwitched(time, callerInstance);
                }
              }
            }
          }
          return (
            this.pendingElectricalSlot === -1 &&
            this.pendingSwitchedLength === 0 &&
            this.deferredDeadLength === 0 &&
            this.observations.size === 0 &&
            this.models.length === 0 &&
            !this.isFaulted
          );
        }
      }
    }
    if (callerInstance !== undefined) {
      for (let i = 0; i < this.pendingFusedLength; i++) {
        const sync = this.pendingFusedNets[i]!.directSync;
        if (sync === undefined || sync.touchedInstances.has(callerInstance)) return false;
      }
    }
    this.time = time;
    const prevCurrent = this.current;
    let clearCurrentOnExit = true;
    this.inFusedSettle = true;
    try {
      const maxWaves = this.fusionPlan.netIds.length + 2;
      let wave = 0;
      while (this.pendingFusedLength !== 0) {
        if (++wave > maxWaves) {
          this.flushPendingFusedToSwitched();
          return false;
        }
        const waveLen = this.pendingFusedLength;
        this.pendingFusedLength = 0;
        const waveNets = this.fusedWaveNets;
        const waveSamples = this.fusedWaveSamples;
        for (let i = 0; i < waveLen; i++) {
          const net = this.pendingFusedNets[i]!;
          this.pendingFusedNets[i] = undefined!;
          net.fusedPending = false;
          waveNets[i] = net;
        }
        // Validate eligibility, waiters, and resolve samples for the full wave before mutating pins.
        for (let i = 0; i < waveLen; i++) {
          const net = waveNets[i]!;
          const sync = net.directSync;
          if (
            !net.active ||
            net.cyclic ||
            sync === undefined ||
            (callerInstance !== undefined && sync.touchedInstances.has(callerInstance))
          ) {
            this.requeueFusedWaveToSwitched(waveNets, i, waveLen);
            return false;
          }
          for (let s = 0; s < net.slots.length; s++) {
            const waiters = this.sampleSlotsBySlot[net.slots[s]!]!.waiters;
            if (waiters !== undefined && waiters.size !== 0) {
              this.requeueFusedWaveToSwitched(waveNets, i, waveLen);
              return false;
            }
          }
          const resolved = resolveSwitchedNetSamplesFast(
            net,
            this.electricalSlots,
            this.fusionPlan.slotNet,
            this.fusionPlan.constantVoltages,
          );
          if (resolved === null) {
            this.requeueFusedWaveToSwitched(waveNets, i + 1, waveLen);
            for (let k = 0; k < i; k++) waveNets[k] = undefined!;
            this.demoteSwitchedNet(net.netIdx, lastDemoteCoupledNetIdx(), false);
            return false;
          }
          waveSamples[i] = resolved;
        }
        // Step A: commit wave pin samples atomically and gather affected synchronous targets.
        const targets = this.fusedTargets;
        targets.length = 0;
        for (let i = 0; i < waveLen; i++) {
          const net = waveNets[i]!;
          const samples = waveSamples[i]!;
          waveNets[i] = undefined!;
          waveSamples[i] = undefined!;
          this.fusionPlan.switchedSolves++;
          if (!this.commitSwitchedSamples(net, samples, false)) continue;
          const netTargets = net.directSync!.targets;
          for (let j = 0; j < netTargets.length; j++) {
            const target = netTargets[j]!;
            if (waveLen === 1 || !targets.includes(target)) targets.push(target);
          }
        }
        if (targets.length === 0) continue;
        if (targets.length > 1) targets.sort((a, b) => a.order - b.order);

        // Step B: evaluate observations, skip proven edge guards, and prepare reaction frames.
        const batch = this.fusedReactions;
        batch.length = 0;
        let hasCaptures = false;
        for (let t = 0; t < targets.length; t++) {
          const target = targets[t]!;
          if (target.kind === 'reaction') {
            const sample = target.pin.sample;
            const current =
              target.field === undefined || target.field === 'sample'
                ? sample
                : target.field === 'level'
                  ? sample.level
                  : target.field === 'voltage'
                    ? sample.voltage
                    : sample.status;
            const reaction = target.reaction;
            const previous = reaction.previous;
            if (same(previous, current)) continue;
            reaction.previous = current;
            this.fusionPlan.fusedSyncDispatches++;
            const pinGuard = target.pinLevelGuard;
            if (
              (target.edgeGuard !== undefined &&
                !matchesEdgeGuard(target.edgeGuard, previous, current)) ||
              (pinGuard !== undefined &&
                ((pinGuard.requireLevel !== undefined &&
                  pinGuard.pin.sample.level !== pinGuard.requireLevel) ||
                  (pinGuard.forbidLevel !== undefined &&
                    pinGuard.pin.sample.level === pinGuard.forbidLevel)))
            ) {
              this.fusionPlan.fusedEdgeSkips++;
              continue;
            }
            const frame = reaction.frame as MutableReactionFrame | undefined;
            if (frame === undefined) reaction.frame = { previous, current, captures: [] };
            else {
              frame.previous = previous;
              frame.current = current;
              frame.captures.length = 0;
            }
            batch.push(reaction);
            if (reaction.declaration.captures.length !== 0) hasCaptures = true;
          } else {
            const chain = target.chain;
            const value = this.evaluateChain(chain);
            const current = chain.plan.needsSnapshot ? snapshot(value) : value;
            if (chain.plan.equals(chain.previous, current)) continue;
            const previous = chain.previous;
            chain.previous = current;
            const members = target.reactions;
            for (let m = 0; m < members.length; m++) {
              const entry = members[m]!;
              const reaction = entry.reaction;
              reaction.previous = current;
              this.fusionPlan.fusedSyncDispatches++;
              if (
                entry.edgeGuard !== undefined &&
                !matchesEdgeGuard(entry.edgeGuard, previous, current)
              ) {
                this.fusionPlan.fusedEdgeSkips++;
                continue;
              }
              const frame = reaction.frame as MutableReactionFrame | undefined;
              if (frame === undefined) reaction.frame = { previous, current, captures: [] };
              else {
                frame.previous = previous;
                frame.current = current;
                frame.captures.length = 0;
              }
              batch.push(reaction);
              if (reaction.declaration.captures.length !== 0) hasCaptures = true;
            }
          }
        }
        if (batch.length === 0) continue;

        // Step C: capture barrier + execute reaction bodies in order.
        const stats = this.boundaryStats;
        if (stats !== undefined) stats.reactions += batch.length;
        try {
          if (hasCaptures) {
            for (let i = 0; i < batch.length; i++) {
              const reaction = batch[i]!;
              const declCaptures = reaction.declaration.captures;
              if (declCaptures.length) {
                if (stats !== undefined) stats.captures += declCaptures.length;
                const frame = reaction.frame as MutableReactionFrame;
                const out = frame.captures;
                out.length = declCaptures.length;
                for (let c = 0; c < declCaptures.length; c++) {
                  out[c] = snapshot(computation(declCaptures[c]!.value, reaction.instance.host));
                }
              }
            }
          }
          for (let i = 0; i < batch.length; i++) {
            const reaction = batch[i]!;
            this.current = reaction.instance;
            reaction.synchronous!(undefined, reaction.frame);
          }
        } catch (cause) {
          // Preserve `this.current = reaction.instance` so `advance` / `runUntil` attributes the error to the faulting device.
          clearCurrentOnExit = false;
          throw cause;
        } finally {
          this.clearReactionFrames(batch);
          batch.length = 0;
        }
      }
      return (
        this.pendingElectricalSlot === -1 &&
        this.pendingSwitchedLength === 0 &&
        this.deferredDeadLength === 0 &&
        this.observations.size === 0 &&
        this.models.length === 0 &&
        !this.isFaulted
      );
    } finally {
      this.inFusedSettle = false;
      if (clearCurrentOnExit) this.current = prevCurrent;
    }
  }
  private publishSwitchedNets(): void {
    const count = this.pendingSwitchedLength;
    if (count === 0) return;
    this.pendingSwitchedLength = 0;
    const nets = this.pendingSwitchedNets;
    if (count === 1) {
      const net = nets[0]!;
      net.pending = false;
      if (!net.active) return;
      const samples = resolveSwitchedNetSamplesFast(
        net,
        this.electricalSlots,
        this.fusionPlan.slotNet,
        this.fusionPlan.constantVoltages,
      );
      if (samples === null) {
        this.demoteSwitchedNet(net.netIdx, lastDemoteCoupledNetIdx(), false);
        return;
      }
      this.fusionPlan.switchedSolves++;
      this.commitSwitchedSamples(net, samples, true);
      return;
    }
    for (let i = 0; i < count; i++) nets[i]!.pending = false;
    const samplesBatch = this.fusedWaveSamples;
    const demoteIndices = this.pendingSwitchedDemoteIndices;
    const demoteCoupled = this.pendingSwitchedDemoteCoupled;
    demoteIndices.length = 0;
    demoteCoupled.length = 0;
    for (let i = 0; i < count; i++) {
      const net = nets[i]!;
      if (!net.active) {
        samplesBatch[i] = undefined!;
        continue;
      }
      const samples = resolveSwitchedNetSamplesFast(
        net,
        this.electricalSlots,
        this.fusionPlan.slotNet,
        this.fusionPlan.constantVoltages,
      );
      if (samples === null) {
        samplesBatch[i] = undefined!;
        demoteIndices.push(net.netIdx);
        demoteCoupled.push(lastDemoteCoupledNetIdx());
      } else {
        samplesBatch[i] = samples;
      }
    }
    for (let i = 0; i < demoteIndices.length; i++) {
      this.demoteSwitchedNet(demoteIndices[i]!, demoteCoupled[i], false);
    }
    for (let i = 0; i < count; i++) {
      const samples = samplesBatch[i];
      if (samples === undefined) continue;
      samplesBatch[i] = undefined!;
      const net = nets[i]!;
      this.fusionPlan.switchedSolves++;
      this.commitSwitchedSamples(net, samples, true);
    }
  }
  /** Dirty slot count for diagnostics, not used by the publication path. */
  get dirtyElectricalCount(): number {
    return (
      (this.pendingElectricalSlot >= 0 ? 1 : this.dirtyElectricalLength) +
      this.pendingSwitchedLength +
      this.pendingFusedLength
    );
  }
  readonly canDeferAffected = (affected: readonly number[]): boolean => {
    for (let i = 0; i < affected.length; i++) {
      const slot = this.sampleSlotsBySlot[affected[i]!]!;
      if (slot.subscribers.size !== 0 || (slot.waiters !== undefined && slot.waiters.size !== 0))
        return false;
    }
    return true;
  };
  affectedOscillatorSlots(slot: number): readonly number[] | undefined {
    if (this.deadElectricalSlots[slot] !== 0)
      return this.fusionPlan.netSlots[this.fusionSlotNet[slot]!] ?? [slot];
    const net = this.switchedNetBySlot[slot];
    if (net === undefined) return this.electricalDeferral.affectedSlots(slot);
    if (
      this.wasmShards &&
      this.jits.some(
        (jit) =>
          jit.direct !== undefined &&
          net.pins.some((pin) => jit.instance.pins.get(pin.name) === pin),
      )
    )
      return undefined;
    return net.slots;
  }
  wakeAllParkedOscillators(now: number): boolean {
    if (!this.oscillatorParking?.wakeAll(now)) return false;
    this.publish();
    this.flushDeferredElectrical();
    return true;
  }
  markOscillatorPin(slot: number): void {
    // A deferred entry already publishes the latest intent for the slot.
    if (this.deferredElectricalMask[slot] === 0) this.markElectricalDirty(slot);
  }
  wakeParkedResource(slot: ResourceSlot, flush = false): boolean {
    const woke = this.oscillatorParking?.wakeForResource(slot, this.time) ?? false;
    if (woke && flush) {
      this.publish();
      this.flushDeferredElectrical();
    }
    return woke;
  }
  ensureDependenciesFresh(dependencies: ReadonlyMap<ResourceSlot, number>): void {
    if (!this.oscillatorParking?.parkedCount) return;
    let woke = false;
    for (const slot of dependencies.keys()) if (this.wakeParkedResource(slot)) woke = true;
    if (woke) {
      this.publish();
      this.flushDeferredElectrical();
    }
  }
  get hasParkedOscillators(): boolean {
    return (this.oscillatorParking?.parkedCount ?? 0) !== 0;
  }
  touchPinIntent(slot: number, value: readonly ResistorBranch[], now = this.time): boolean {
    return (
      this.oscillatorParking?.touchPinIntent(slot, this.pinsBySlot[slot]!.intent, value, now) ??
      false
    );
  }
  private readonly deferElectricalSlot = (slot: number, affected: readonly number[]): void => {
    if (this.deferredElectricalMask[slot] === 0) {
      this.deferredElectricalMask[slot] = 1;
      this.deferredElectricalSlots[this.deferredElectricalLength++] = slot;
      this.deferredElectricalCountBox[0] = this.deferredElectricalLength;
    }
    for (let i = 0; i < affected.length; i++) {
      const p = affected[i]!;
      this.deferredSampleMask[p] = 1;
      const resource = this.sampleSlotsBySlot[p]!;
      if (resource.oscillatorState) this.wakeParkedResource(resource);
      resource.version++;
      this.versionEpochBox[0]!++;
    }
  };
  ensurePinFresh(slot: number): void {
    if (this.parkedPinMask[slot] !== 0 && this.oscillatorParking?.wakeForPin(slot, this.time))
      this.publish();
    if (this.deferredElectricalLength !== 0 && this.deferredSampleMask[slot] !== 0)
      this.flushDeferredElectrical();
  }
  flushDeferredElectricalForSlots(slots: readonly number[] | undefined, unknown: boolean): void {
    if (this.deferredElectricalLength === 0) return;
    if (unknown) {
      this.flushDeferredElectrical();
      return;
    }
    if (slots === undefined) return;
    const mask = this.deferredSampleMask;
    for (let i = 0; i < slots.length; i++) {
      if (mask[slots[i]!] !== 0) {
        this.flushDeferredElectrical();
        return;
      }
    }
  }
  readonly flushDeferredElectrical = (): void => {
    const count = this.deferredElectricalLength;
    if (count === 0) return;
    this.deferredElectricalLength = 0;
    this.deferredElectricalCountBox[0] = 0;
    for (let i = 0; i < count; i++)
      this.deferredElectricalMask[this.deferredElectricalSlots[i]!] = 0;
    this.deferredSampleMask.fill(0);
    this.electricalDeferral.flushDeferredSlots(this.deferredElectricalSlots, count);
  };
  private readonly publishDeferredSlot = (slot: number): void => {
    const resource = this.sampleSlotsBySlot[slot]!;
    if (
      resource.subscribers.size !== 0 ||
      (resource.waiters !== undefined && resource.waiters.size !== 0)
    )
      this.invalidate(resource);
  };
  private flushOverlappingDeferred(pending: number): void {
    if (pending >= 0) {
      if (this.deferredSampleMask[pending] !== 0) this.flushDeferredElectrical();
      return;
    }
    const len = this.dirtyElectricalLength;
    const dirty = this.dirtyElectricalSlots;
    for (let i = 0; i < len; i++) {
      if (this.deferredSampleMask[dirty[i]!] !== 0) {
        this.flushDeferredElectrical();
        return;
      }
    }
  }
  stageDeferredDeadWrite(pin: ElectricalPin, slot: number, value: readonly ResistorBranch[]): void {
    const idx = this.deferredDeadLength++;
    this.deferredDeadPins[idx] = pin;
    this.deferredDeadSlots[idx] = slot;
    this.deferredDeadValues[idx] = value;
  }
  private commitDeferredDeadWrites(): void {
    const len = this.deferredDeadLength;
    if (len === 0) return;
    this.deferredDeadLength = 0;
    const pins = this.deferredDeadPins;
    const slots = this.deferredDeadSlots;
    const values = this.deferredDeadValues;
    for (let i = 0; i < len; i++) {
      const pin = pins[i]!;
      const value = values[i]!;
      pins[i] = undefined!;
      values[i] = undefined!;
      if (pin.intent === value) continue;
      pin.intent = value;
      const slot = slots[i]!;
      if (this.deadElectricalSlots[slot] === 0) this.markElectricalDirty(slot);
    }
  }
  private reDeferPendingSlot(pending: number): boolean {
    if (pending < 0 || this.deferredElectricalMask[pending] === 0) return false;
    const affected = this.electricalDeferral.affectedSlots(pending);
    if (affected === undefined || !this.canDeferAffected(affected)) return false;
    const count = this.deferredElectricalLength;
    // The existing entry can absorb the new intent unless it affects another deferred slot.
    if (count > 1) {
      for (let i = 0; i < count; i++) {
        const slot = this.deferredElectricalSlots[i]!;
        if (slot !== pending && affected.includes(slot)) return false;
      }
    }
    this.deferElectricalSlot(pending, affected);
    return true;
  }
  private publish(): void {
    const prof = this.profiler;
    const prevBucket = prof !== undefined ? prof.enter(ProfilerBucket.ElectricalSwitched) : -1;
    try {
      if (this.deferredDeadLength !== 0) this.commitDeferredDeadWrites();
      if (this.pendingFusedLength !== 0) this.flushPendingFusedToSwitched();
      if (this.pendingSwitchedLength !== 0) this.publishSwitchedNets();
      while (this.pendingElectricalSlot !== -1) {
        const pending = this.pendingElectricalSlot;
        const dirtyLength = this.dirtyElectricalLength;
        this.pendingElectricalSlot = -1;
        this.dirtyElectricalLength = 0;
        // A new epoch retires every stamp, including the single pending slot's own mark,
        // before solving so callbacks like publishSlot can re-dirty newly woken oscillator pins.
        if (++this.dirtyElectricalEpoch === 0x7fffffff) {
          this.dirtyElectricalStamps.fill(0);
          this.dirtyElectricalEpoch = 1;
        }
        if (!this.reDeferPendingSlot(pending)) {
          if (this.deferredElectricalLength !== 0) this.flushOverlappingDeferred(pending);
          if (pending >= 0) {
            this.electricalDeferral.solveSlotOrDefer(pending);
          } else {
            this.electricalDeferral.solveBatchOrDefer(this.dirtyElectricalSlots, dirtyLength);
          }
        }
      }
    } finally {
      if (prof !== undefined) prof.leave(prevBucket);
    }
  }
  /** Publication sink: enter the observation queue for one published board slot. */
  private readonly publishSlot = (slot: number): void => {
    const resource = this.sampleSlotsBySlot[slot]!;
    if (resource.oscillatorState) this.wakeParkedResource(resource);
    resource.version++;
    this.versionEpochBox[0]!++;
    const waiters = resource.waiters;
    if (waiters !== undefined && waiters.size !== 0) {
      for (const jit of waiters) jit.dependencyDirty = true;
      this.waiterEpoch++;
    }
    const subs = resource.subscribers;
    const count = subs.size;
    if (count !== 0) {
      const sole = count === 1 ? resource.soleSubscriber : undefined;
      if (sole !== undefined) this.observations.add(sole.order!);
      else for (const observation of subs) this.observations.add(observation.order!);
    }
  };
  private bindObservation(observation: Receiver, path: readonly string[]): void {
    const instance = observation.instance;
    observation.previous = instance.observe(observation, path);
    observation.readSource = instance.observationReader(observation, path);
    observation.order = this.observations.register(observation);
  }
  /**
   * Static sources whose root is a derived declaration are grouped into one generated
   * chain per (instance, path): the reader, the stable comparator and the dependency
   * slots are shared by every receiver. Conditional readers subscribe to their active path.
   * Every other source keeps the generic path.
   */
  private baseline(): void {
    this.publish();
    const entries: {
      observation: Receiver;
      path: readonly string[];
      key: string;
      instance: Instance;
    }[] = [];
    for (const instance of this.instances) {
      const prefix = `${instance.id}\0`;
      for (const process of instance.processes)
        if (
          process.source &&
          instance.declarations.get(process.source[0]!)?.kind !== 'notification'
        )
          entries.push({
            observation: process,
            path: process.source,
            key: prefix + process.source.join('\0'),
            instance,
          });
      for (const reaction of instance.reactions) {
        const path = reaction.declaration.sourcePath;
        entries.push({
          observation: reaction,
          path,
          key: prefix + path.join('\0'),
          instance,
        });
      }
    }
    const groups = new Map<string, ObservationChain | undefined>();
    for (const entry of entries) {
      if (groups.has(entry.key)) continue;
      const compilation = compileObservation(entry.instance, entry.key, entry.path);
      if (!compilation.ok) {
        this.skippedPlans.push({ key: entry.key, reason: compilation.reason });
        groups.set(entry.key, undefined);
        continue;
      }
      const plan = compilation.plan;
      const dependencies = new Map<ResourceSlot, number>();
      const singleSlot =
        !plan.readMask && plan.slots.length === 1 ? (plan.slots[0] as ResourceSlot) : undefined;
      const chain: ObservationChain = {
        plan,
        instance: entry.instance,
        members: [],
        dependencies,
        entry: {
          dependencies,
          value: undefined,
          epoch: -1,
          ...(singleSlot !== undefined ? { singleSlot, singleVersion: -1 } : {}),
        },
        order: 0,
        previous: undefined,
        bound: false,
      };
      groups.set(entry.key, chain);
      this.plans.push(chain);
    }
    for (const entry of entries) {
      const chain = groups.get(entry.key);
      if (chain === undefined) {
        this.bindObservation(entry.observation, entry.path);
        continue;
      }
      if (chain.bound) {
        // One queue slot per collapsed receiver keeps unrelated observation indices and
        // the original relative order intact.
        entry.observation.order = this.observations.register(EMPTY_QUEUE_ENTRY);
      } else {
        chain.bound = true;
        chain.order = this.observations.register(chain);
        entry.observation.order = chain.order;
        const value = this.evaluateChain(chain, true);
        chain.previous = chain.plan.needsSnapshot ? snapshot(value) : value;
      }
      chain.members.push(entry.observation);
      entry.observation.previous = chain.previous;
      if (entry.observation.declaration.kind === 'on' && entry.path.length === 1) {
        const decl = entry.instance.declarations.get(entry.path[0]!);
        if (decl?.kind === 'derived' && decl.type.kind === 'bool') {
          (entry.observation as Process).edgeFilter = detectEdgeGuard(
            entry.observation.declaration,
            decl.name,
          );
        }
      }
    }
    if (this.fusionPlan.enabled) {
      buildSyncPropagationPlan(
        this.fusionPlan,
        this.instances,
        this.sampleSlotsBySlot,
        (pin) => this.electricalSlots.get(pin)!,
        (reaction) => this.ensureSynchronousReaction(reaction),
      );
    }
  }
  private evaluateChain(chain: ObservationChain, initial = false): unknown {
    const { plan, instance, dependencies } = chain;
    const slots = plan.slots as readonly ResourceSlot[];
    if (!initial && plan.readMask && this.deferredElectricalLength !== 0)
      this.flushDeferredElectrical();
    let value = plan.evaluate();
    // The read mask also drops hoisted reads on the inactive side of a gate. Catch
    // up only the slots the evaluation actually used, then recompute with fresh values.
    while (!initial && this.oscillatorParking?.parkedCount) {
      let woke = false;
      for (let index = 0; index < slots.length; index++)
        if (
          (!plan.readMask || plan.readMask[index >>> 5]! & (1 << (index & 31))) &&
          this.wakeParkedResource(slots[index]!)
        )
          woke = true;
      if (!woke) break;
      this.publish();
      this.flushDeferredElectrical();
      value = plan.evaluate();
    }
    // A fixed field projection has neither subscriptions to update nor a root value to cache.
    if (!initial && !plan.readMask && plan.path.length > 1) return value;
    if (!initial && !plan.readMask && slots.length === 1) {
      chain.entry.singleVersion = slots[0]!.version;
    } else {
      for (let index = 0; index < slots.length; index++) {
        const slot = slots[index]!;
        if (plan.readMask && !(plan.readMask[index >>> 5]! & (1 << (index & 31)))) {
          if (
            dependencies.delete(slot) &&
            deleteSlotSubscriber(slot, chain) &&
            !slot.subscribers.size
          ) {
            instance.observerRevision++;
          }
          continue;
        }
        if (initial || (plan.readMask && !dependencies.has(slot))) {
          if (addSlotSubscriber(slot, chain)) {
            instance.observerRevision++;
            this.wakeParkedResource(slot);
          }
        }
        dependencies.set(slot, slot.version);
      }
      if (initial && chain.entry.singleSlot !== undefined) {
        chain.entry.singleVersion = slots[0]!.version;
      }
    }
    // Rebind even when the value is equal, including for field projections.
    // Only a whole-source evaluation can populate the derived value cache.
    if (plan.path.length === 1) {
      const entry = chain.entry;
      entry.value = value;
      entry.epoch = this.versionEpochBox[0]!;
      instance.setDerived(plan.path[0]!, entry);
    }
    return value;
  }
  private collectChain(chain: ObservationChain): void {
    const value = this.evaluateChain(chain);
    const current = chain.plan.needsSnapshot ? snapshot(value) : value;
    if (chain.plan.equals(chain.previous, current)) return;
    const previous = chain.previous;
    chain.previous = current;
    const members = chain.members;
    const member = members[0]!;
    if (members.length === 1 && !this.changeObservations.length) {
      // A single receiver has the chain's own queue slot, so its order is already the
      // batch position and the effect can be applied without the reordering table.
      member.previous = current;
      this.applyChange(member, previous, current);
      return;
    }
    for (const entry of members) {
      entry.previous = current;
      this.recordChange(entry, previous, current);
    }
  }
  private applyChange(observation: Receiver, previous: unknown, current: unknown): void {
    if (observation.declaration.kind === 'reaction') {
      const reaction = observation as Reaction;
      const frame = reaction.frame as MutableReactionFrame | undefined;
      if (frame === undefined) reaction.frame = { previous, current, captures: [] };
      else {
        frame.previous = previous;
        frame.current = current;
        frame.captures.length = 0;
      }
      this.reactionBatch.push(reaction);
    } else {
      const process = observation as Process;
      if (
        process.edgeFilter !== undefined &&
        current !== process.edgeFilter &&
        (this.execution === 'throughput' ||
          (process.state === 'idle' &&
            this.models.length === 0 &&
            this.reactionBatch.length === 0 &&
            this.changeObservations.length === 0))
      ) {
        return;
      }
      this.enqueue(process);
    }
  }
  private recordChange(observation: Receiver, previous: unknown, current: unknown): void {
    this.insertOrderedChange(
      this.changeObservations,
      this.changePrevious,
      this.changeCurrent,
      observation,
      previous,
      current,
    );
  }
  /** Shared stable insertion; receivers are few, so in-place insertion beats a sort. */
  private insertOrderedChange(
    receivers: Receiver[],
    previous: unknown[],
    current: unknown[],
    observation: Receiver,
    before: unknown,
    after: unknown,
  ): void {
    let at = receivers.length;
    const order = observation.order!;
    while (at > 0 && receivers[at - 1]!.order! > order) at--;
    if (at === receivers.length) {
      receivers.push(observation);
      previous.push(before);
      current.push(after);
    } else {
      receivers.splice(at, 0, observation);
      previous.splice(at, 0, before);
      current.splice(at, 0, after);
    }
  }
  boundaryIsClean(): boolean {
    return (
      this.pendingElectricalSlot === -1 &&
      this.pendingSwitchedLength === 0 &&
      this.pendingFusedLength === 0 &&
      this.deferredDeadLength === 0 &&
      this.observations.size === 0
    );
  }
  boundary(source: BoundarySource = 'other'): void {
    const stats = this.boundaryStats;
    if (stats !== undefined) {
      stats.calls++;
      stats.sources[source]++;
    }
    let worked = false;
    for (;;) {
      if (
        this.pendingElectricalSlot !== -1 ||
        this.pendingSwitchedLength !== 0 ||
        this.pendingFusedLength !== 0 ||
        this.deferredDeadLength !== 0
      ) {
        if (stats !== undefined) stats.publishes++;
        this.publish();
        worked = true;
      }
      if (!this.observations.size) {
        if (stats !== undefined && !worked) stats.empty++;
        return;
      }
      if (stats !== undefined) stats.batches++;
      worked = true;
      // Truncating a non-empty array clears its elements; an already-empty buffer needs
      // no store at all, which is the common case for the ordering tables.
      const reactions = this.reactionBatch;
      if (reactions.length) reactions.length = 0;
      const changes = this.changeObservations;
      if (changes.length) changes.length = 0;
      if (this.changePrevious.length) this.changePrevious.length = 0;
      if (this.changeCurrent.length) this.changeCurrent.length = 0;
      const single = this.observations.takeSingle();
      if (single !== undefined) {
        if ('plan' in single) this.collectChain(single);
        else this.consumeObservation(single);
      } else {
        this.observations.drain(this.consumeObservation);
      }
      const count = changes.length;
      if (count) {
        for (let index = 0; index < count; index++)
          this.applyChange(changes[index]!, this.changePrevious[index], this.changeCurrent[index]);
        changes.length = 0;
        this.changePrevious.length = 0;
        this.changeCurrent.length = 0;
      }
      if (reactions.length) {
        if (stats !== undefined) stats.reactions += reactions.length;
        const prof = this.profiler;
        const prevBucket = prof !== undefined ? prof.enter(ProfilerBucket.JsBridge) : -1;
        try {
          this.runBoundaryReactions(reactions);
        } finally {
          if (prof !== undefined) prof.leave(prevBucket);
        }
      } else return;
    }
  }
  /** One due receiver: chains collapse their members, plain sources apply inline. */
  private readonly consumeObservation = (observation: Observation): void => {
    if ('plan' in observation) {
      this.collectChain(observation);
      return;
    }
    const current = observation.readSource!();
    if (same(observation.previous, current)) return;
    const previous = observation.previous;
    observation.previous = current;
    // Once a collapsed chain buffered its receivers, later effects must wait for the
    // ordered table; otherwise the original inline application is kept.
    if (this.changeObservations.length) this.recordChange(observation, previous, current);
    else this.applyChange(observation, previous, current);
  };
  /** Shared capture barrier and ordered body runner for generic and static boundaries. */
  private runBoundaryReactions(reactions: Reaction[]): void {
    try {
      const stats = this.boundaryStats;
      // Every instance completes observation and capture before any reaction body runs.
      for (const reaction of reactions) {
        const declCaptures = reaction.declaration.captures;
        if (declCaptures.length) {
          if (stats !== undefined) stats.captures += declCaptures.length;
          const frame = reaction.frame as MutableReactionFrame;
          const out = frame.captures;
          out.length = declCaptures.length;
          for (let i = 0; i < declCaptures.length; i++)
            out[i] = snapshot(computation(declCaptures[i]!.value, reaction.instance.host));
        }
      }
      for (const reaction of reactions) {
        this.current = reaction.instance;
        this.runReaction(reaction);
      }
    } finally {
      this.clearReactionFrames(reactions);
    }
  }
  private clearReactionFrames(reactions: Reaction[]): void {
    for (const reaction of reactions) {
      const frame = reaction.frame as MutableReactionFrame | undefined;
      if (frame === undefined) continue;
      frame.previous = undefined;
      frame.current = undefined;
      frame.captures.length = 0;
    }
  }
  /**
   * Execute one synchronous boundary reaction. The capture barrier already froze every
   * frame before this method runs. Admission is whole-body: a compiler decline selects
   * the generator path before any effect, while bind/execution errors propagate without
   * a catch-and-replay fallback.
   */
  private ensureSynchronousReaction(reaction: Reaction): SynchronousRunner | null {
    const instance = reaction.instance;
    let program = reaction.synchronousProgram;
    if (program === undefined) {
      program = synchronousBody(instance, reaction.declaration.body) ?? null;
      reaction.synchronousProgram = program;
    }
    if (program === null) return null;
    let runner = reaction.synchronous;
    if (runner === undefined || runner === null) {
      runner = program.bind(instance.host);
      reaction.synchronous = runner;
    }
    return runner;
  }
  private runReaction(reaction: Reaction): void {
    const runner = this.ensureSynchronousReaction(reaction);
    if (runner !== null) {
      runner(undefined, reaction.frame);
      return;
    }
    reaction.execute ??= body(reaction.declaration.body);
    const step = reaction.execute(reaction.instance.host, [], reaction.frame).next();
    if (!step.done) throw new TypeError('Reaction cannot suspend');
  }
  private drive(process: Process, value?: unknown): void {
    const program = process.resumable;
    if (program) {
      const batch = process.batch;
      if (batch !== undefined) {
        // Set the current instance at the same point the ordinary resumable path does,
        // so a decline can fall through without restoring any scheduler state.
        this.current = process.instance;
        if (this.tryProcessBatch(process, program, batch)) return;
      }
      this.driveResumable(process, program, value);
      return;
    }
    this.current = process.instance;
    process.state = 'running';
    process.execution ??= body(process.declaration.body)(process.instance.host);
    for (;;) {
      const step = process.execution.next(value);
      if (step.done) {
        this.boundary('process');
        process.execution = undefined;
        process.state = 'idle';
        this.oscillatorParking?.resetHistory(process);
        if (process.pending) {
          process.pending = false;
          this.enqueue(process);
        }
        return;
      }
      const signal = step.value;
      if (signal.kind === 'receive') {
        const channel = process.instance.channels.get(signal.channel)!;
        if (channel.incoming.length) {
          value = channel.incoming.shift().value;
          continue;
        }
        process.state = 'waiting';
        channel.receiver = process;
        this.boundary('process');
        return;
      }
      if (signal.kind !== 'ticks') throw new TypeError('Invalid process suspension');
      const duration = time(signal.duration),
        due = time(this.time + duration);
      process.state = 'waiting';
      this.boundary('process');
      if (duration === 0) {
        process.state = 'queued';
        this.models.push(process);
      } else {
        this.events.push(due, process);
      }
      return;
    }
  }
  /**
   * Try the optional per-process binding before running the machine. A process without a
   * registration only pays one missing-property check; a decline never touches its frame,
   * pc, time or queues.
   */
  private tryProcessBatch(
    process: Process,
    program: ResumableProgram,
    bindings: readonly BoundBatch[],
  ): boolean {
    const frame = process.frame;
    if (frame === undefined || frame.pc === program.start || frame.kind !== RESUMABLE_TICKS)
      return false;
    let prepared: PreparedBatch | undefined;
    for (const batch of bindings) {
      if (batch.resumeBlock !== frame.pc) continue;
      prepared = this.prepareBatch(batch);
      if (prepared !== undefined) break;
    }
    if (prepared === undefined) return false;
    this.time = prepared.lastAt;
    this.recordBatch('process', 'executed');
    prepared.apply();
    this.recordBatch('process', 'committed');
    // A folded ticks resume behaves like the ordinary path's transient frame state; live
    // slots stay exact because the resume block reloads them itself.
    frame.value = undefined;
    process.state = 'waiting';
    this.boundary('process');
    this.stageBatchPublication(process.instance, 'process');
    this.events.push(prepared.due, process);
    return true;
  }
  private hasRunnableCpuAtOrBefore(limitPs: number): boolean {
    const cores = this.cpuCores;
    const end = this.executionEnd;
    for (let i = 0; i < cores.length; i++) {
      const c = cores[i]!;
      if (
        c.active &&
        c.runState === 'run' &&
        !c.debugState.halted &&
        c.localTimePs <= limitPs &&
        c.localTimePs < end
      ) {
        return true;
      }
    }
    return false;
  }
  /**
   * Same suspension contract as `drive`, driven by the body's own pc and reused frame:
   * the body reports ticks/receive through the frame and returns whether it suspended.
   * For proven fixed-cadence `BurstProcessPlan` loops in throughput mode, executes
   * consecutive phases inline without event-heap push/pop churn until a competing event,
   * runnable CPU/JIT, enqueued process, or horizon forces preemption.
   */
  private driveResumable(process: Process, program: ResumableProgram, value?: unknown): void {
    const parking = this.oscillatorParking;
    parking?.beforeResume(process);
    const instance = process.instance;
    const state = (process.frame ??= frame(program));
    const host = instance.host;
    const burstLookup =
      this.execution === 'throughput' && !parking?.tracks(process)
        ? getBurstProcessLookup(program)
        : undefined;
    let input = value;
    let burstSteps = 0;
    const BURST_MAX_STEPS = 1_000_000;
    for (;;) {
      this.current = instance;
      process.state = 'running';
      state.value = input;
      if (!program.run(host, undefined, undefined, state)) {
        if (
          this.boundaryStats !== undefined ||
          this.pendingElectricalSlot !== -1 ||
          this.pendingSwitchedLength !== 0 ||
          this.pendingFusedLength !== 0 ||
          this.deferredDeadLength !== 0 ||
          this.observations.size !== 0
        )
          this.boundary('process');
        process.state = 'idle';
        parking?.resetHistory(process);
        if (process.pending) {
          process.pending = false;
          this.enqueue(process);
        }
        return;
      }
      if (state.kind === RESUMABLE_RECEIVE) {
        const channel = instance.channels.get(state.channel)!;
        if (channel.incoming.length) {
          input = channel.incoming.shift().value;
          continue;
        }
        process.state = 'waiting';
        channel.receiver = process;
        if (
          this.boundaryStats !== undefined ||
          this.pendingElectricalSlot !== -1 ||
          this.pendingSwitchedLength !== 0 ||
          this.pendingFusedLength !== 0 ||
          this.deferredDeadLength !== 0 ||
          this.observations.size !== 0
        )
          this.boundary('process');
        return;
      }
      // The body already validated the duration with H.checkDuration; only the sum needs
      // the shared range check.
      const duration = state.duration;
      const due = this.time + duration;
      if (!(due <= MAX_TIME)) time(due);
      process.state = 'waiting';

      const burstPlan =
        burstLookup !== undefined && duration > 0
          ? burstLookup.byResumeBlock.get(state.pc)
          : undefined;
      const burstAdmitted =
        burstPlan !== undefined && burstPlan.writtenPins.length > 0 && this.boardFusion;

      if (burstAdmitted) {
        if (
          this.boundaryStats === undefined &&
          this.pendingElectricalSlot === -1 &&
          this.observations.size === 0
        ) {
          if (this.pendingSwitchedLength !== 0) {
            this.publishSwitchedNets();
          }
          let settledClean = true;
          if (
            this.pendingElectricalSlot === -1 &&
            this.observations.size === 0 &&
            this.pendingFusedLength !== 0
          ) {
            settledClean = this.settleFusedSwitched(this.time, instance);
          }
          if (
            !settledClean ||
            this.pendingElectricalSlot !== -1 ||
            this.pendingSwitchedLength !== 0 ||
            this.pendingFusedLength !== 0 ||
            this.observations.size !== 0 ||
            (this.deferredDeadLength !== 0 && burstPlan.readsPins)
          ) {
            this.boundary('process');
          }
        } else if (
          this.boundaryStats !== undefined ||
          this.pendingElectricalSlot !== -1 ||
          this.pendingSwitchedLength !== 0 ||
          this.pendingFusedLength !== 0 ||
          this.deferredDeadLength !== 0 ||
          this.observations.size !== 0
        ) {
          this.boundary('process');
        }

        if (
          !this.isFaulted &&
          this.status === 'ready' &&
          this.phase === 'execute' &&
          burstSteps < BURST_MAX_STEPS &&
          due <= this.executionEnd &&
          due < this.events.nextTime &&
          this.models.length === 0 &&
          this.readyJits.length === 0 &&
          (this.waitingJits.size === 0 ||
            (this.waiterEpoch === this.waitingScanEpoch && this.pollingWaiterCount === 0)) &&
          (this.cpuCores.length === 0 || !this.hasRunnableCpuAtOrBefore(due))
        ) {
          if (burstSteps === 0) this.burstProcessEntries++;
          burstSteps++;
          this.burstProcessSteps++;
          this.time = due;
          input = undefined;
          continue;
        }

        if (this.deferredDeadLength !== 0) {
          this.commitDeferredDeadWrites();
        }
        if (this.isFaulted) return;
        this.events.push(due, process);
        return;
      }

      // The ticks suspension includes the process's own writes, including staged dead pins.
      if (this.deferredDeadLength !== 0 && parking?.tracks(process))
        this.commitDeferredDeadWrites();
      const suspended = parking?.capturePhase(process, duration);
      if (
        this.boundaryStats !== undefined ||
        this.pendingElectricalSlot !== -1 ||
        this.pendingSwitchedLength !== 0 ||
        this.pendingFusedLength !== 0 ||
        this.deferredDeadLength !== 0 ||
        this.observations.size !== 0
      )
        this.boundary('process');
      const parked = suspended !== undefined && parking!.recordPhase(process, suspended, due);
      if (duration === 0) {
        process.state = 'queued';
        this.models.push(process);
      } else if (!parked) {
        this.events.push(due, process);
      }
      return;
    }
  }
  runUntil(target: number): void {
    this.assertAlive();
    if (this.phase !== 'idle' || this.dispatchDepth)
      throw this.error('INVALID_CALL_STATE', 'Board is busy');
    if (this.status === 'faulted') throw this.error('BOARD_FAULTED', 'Board is faulted');
    const end = time(target);
    if (end < this.time) throw new RangeError('Cannot run backwards');
    const from = this.time;
    this.phase = 'execute';
    this.executionEnd = end;
    this.pendingTraps.length = 0;
    const prof = this.profiler;
    const prevOuterBucket = prof !== undefined ? prof.enter(ProfilerBucket.Other) : -1;
    try {
      if (!this.initialized) {
        this.baseline();
        this.initialized = true;
        for (const instance of this.instances)
          for (const process of instance.processes)
            if (process.declaration.kind === 'start') this.enqueue(process);
        for (const jit of this.jits) this.queueJit(jit);
        for (const core of this.cpuCores) core.localTimePs = this.time;
      }
      for (const instance of this.instances) {
        for (const channel of instance.channels.values()) {
          if (channel.pending.length)
            for (const message of channel.pending.drain()) channel.incoming.push(message);
          if (channel.receiver && channel.incoming.length) {
            const process = channel.receiver;
            channel.receiver = undefined;
            const received = channel.incoming.shift()!.value;
            this.events.push(this.time, () => {
              process.state = 'queued';
              process.resumeValue = received;
              this.models.push(process);
            });
          }
        }
        for (const notification of instance.notificationInputs)
          for (const process of instance.processes)
            if (process.source?.[0] === notification) this.enqueue(process);
        instance.notificationInputs.clear();
      }
      // A parked JIT records the versions it read, so it can only become runnable once one
      // of those slots is invalidated; the wait set binds exactly that dependency set, and a
      // periodic poll still needs its boundary recomputed on every round. Both facts are
      // counted in `waiterEpoch` / `pollingWaiterCount`, so a round where neither moved
      // skips the scan entirely with `pollingBoundary` left at Infinity.
      const prevLoopBucket = prof !== undefined ? prof.enter(ProfilerBucket.FrameEvent) : -1;
      try {
        for (;;) {
          while (this.events.nextTime === this.time) {
            const event = this.events.pop();
            if (typeof event === 'function') event();
            else {
              event.state = 'queued';
              this.models.push(event);
            }
          }
          if (this.models.length !== 0) {
            do {
              const process = this.models.shift()!;
              const value = process.resumeValue;
              process.resumeValue = undefined;
              const program = process.resumable;
              if (program !== undefined && process.batch === undefined)
                this.driveResumable(process, program, value);
              else this.drive(process, value);
              if (this.isFaulted) throw this.primary!;
            } while (this.models.length !== 0 && this.events.nextTime !== this.time);
            continue;
          }
          let pollingBoundary = Infinity;
          if (
            this.waitingJits.size &&
            (this.waiterEpoch !== this.waitingScanEpoch || this.pollingWaiterCount !== 0)
          ) {
            this.waitingScanEpoch = this.waiterEpoch;
            for (let index = 0; index < this.jits.length; index++) {
              const jit = this.jits[index]!;
              if (!jit.active || jit.stopped || jit.debug.halted || !this.waitingJits.has(jit))
                continue;
              this.watchWaiter(jit);
              const periodic = jit.pollingWait && jit.pollingPeriod > 0;
              if (!jit.dependencyDirty && !periodic) continue;
              if (jit.instance.dependenciesCurrent(jit.dependencies)) {
                jit.dependencyDirty = false;
                if (periodic) {
                  const lastStart = MAX_TIME - ((MAX_TIME - jit.pollingOrigin) % jit.pollingPeriod);
                  if (lastStart < MAX_TIME && lastStart < end) {
                    if (lastStart === this.time) {
                      jit.pollingToken++;
                      delete jit.dependencies;
                      this.unparkWaiter(jit);
                      this.queueJit(jit);
                    } else pollingBoundary = Math.min(pollingBoundary, lastStart);
                  }
                }
                continue;
              }
              jit.dependencyDirty = false;
              if (jit.pollingReservation !== undefined) {
                cancelPollingReservation(this, jit);
              } else if (jit.pollingWait) {
                jit.pollingToken++;
                delete jit.dependencies;
                this.unparkWaiter(jit);
                const remainder =
                  jit.pollingPeriod > 0 ? (this.time - jit.pollingOrigin) % jit.pollingPeriod : 0;
                if (remainder)
                  this.events.push(time(this.time + (jit.pollingPeriod - remainder)), () =>
                    this.queueJit(jit),
                  );
                else this.queueJit(jit);
              } else if (jit.predicate) {
                const checked = jit.instance.evaluate(() => syncJitCall(jit, jit.predicate!));
                jit.dependencies = checked.dependencies;
                if (checked.value === true) {
                  delete jit.predicate;
                  delete jit.dependencies;
                  this.unparkWaiter(jit);
                  this.queueJit(jit);
                } else {
                  // The replaced dependency set is re-registered and needs its own scan.
                  this.watchWaiter(jit);
                  this.waiterEpoch++;
                }
              }
            }
          }
          if (this.time < end && this.readyJits.length) {
            runJit(this, this.readyJits.shift());
            if (this.isFaulted) throw this.primary!;
            continue;
          }
          if (this.time < end && this.cpuCores.length !== 0) {
            const prevCpuBucket = prof !== undefined ? prof.enter(ProfilerBucket.CpuJit) : -1;
            let ranCpu: boolean;
            try {
              ranCpu =
                this.execution === 'precise'
                  ? stepCpuCoresPrecise(this, this.events.nextTime)
                  : runCpuCoresThroughput(this, end, pollingBoundary, this.events.nextTime);
            } finally {
              if (prof !== undefined) prof.leave(prevCpuBucket);
            }
            if (ranCpu) {
              if (this.isFaulted) throw this.primary!;
              continue;
            }
            if (this.isFaulted) throw this.primary!;
          }
          const nextCpu = this.cpuCores.length !== 0 ? nextRunnableCpuCoreTime(this) : Infinity;
          if (nextCpu < pollingBoundary && nextCpu < this.events.nextTime && nextCpu < end) {
            this.time = nextCpu;
            continue;
          }
          if (pollingBoundary < this.events.nextTime && pollingBoundary <= end) {
            this.time = pollingBoundary;
            continue;
          }
          const next = this.events.nextTime;
          if (next <= end) {
            this.time = next;
            const first = this.events.pop();
            if (typeof first === 'function') first();
            else if (this.events.nextTime !== next && this.models.length === 0) {
              const program = first.resumable;
              if (program !== undefined && first.batch === undefined)
                this.driveResumable(first, program, undefined);
              else this.drive(first, undefined);
              if (this.isFaulted) throw this.primary!;
              continue;
            } else {
              first.state = 'queued';
              this.models.push(first);
            }
            // The next round would only drain remaining due events at the top of the loop; doing
            // it here saves one scheduler round per due event and observes the same order.
            while (this.events.nextTime === next) {
              const event = this.events.pop();
              if (typeof event === 'function') event();
              else {
                event.state = 'queued';
                this.models.push(event);
              }
            }
            continue;
          }
          this.time = end;
          break;
        }
      } finally {
        if (prof !== undefined) prof.leave(prevLoopBucket);
      }
      for (const inst of this.instances) inst.cpuRuntime?.flushDeferredDeadArenaPins();
      this.wakeAllParkedOscillators(this.time);
      if (this.deferredDeadLength !== 0) this.commitDeferredDeadWrites();
      if (this.deferredElectricalLength !== 0) this.flushDeferredElectrical();
      const stopTime = this.time;
      const prevBatchBucket = prof !== undefined ? prof.enter(ProfilerBucket.FrameEvent) : -1;
      let batches: ReturnType<Instance['captureBatch']>[];
      try {
        batches = this.instances.map((instance) => instance.captureBatch(from, stopTime));
      } finally {
        if (prof !== undefined) prof.leave(prevBatchBucket);
      }
      this.phase = 'sync';
      const prevSyncBucket = prof !== undefined ? prof.enter(ProfilerBucket.JsBridge) : -1;
      try {
        for (let i = 0; i < this.instances.length; i++) {
          const instance = this.instances[i]!;
          this.current = instance;
          try {
            acceptSync(instance.adapter!.sync(batches[i]!));
          } catch (cause) {
            throw this.wrap(cause, 'DEVICE_CALLBACK_FAILED', 'sync', instance);
          }
          if (this.isFaulted) throw this.primary!;
          const published = this.batchPublications?.get(instance);
          if (published !== undefined) {
            this.batchStats!.process.published += published.process;
            this.batchStats!.jit.published += published.jit;
            this.batchPublications!.delete(instance);
          }
        }
      } finally {
        if (prof !== undefined) prof.leave(prevSyncBucket);
      }
    } catch (cause) {
      this.pendingTraps.length = 0;
      const error = this.wrap(
        cause,
        'MODEL_EXECUTION_FAILED',
        this.phase === 'sync' ? 'sync' : 'execute',
        this.current,
      );
      this.fault(error);
      throw error;
    } finally {
      if (prof !== undefined) prof.leave(prevOuterBucket);
      this.current = undefined;
      this.phase = 'idle';
    }
    if (this.pendingTraps.length !== 0) {
      const traps = this.pendingTraps.splice(0);
      for (const trap of traps) this.trapEmitter.fire(trap);
    }
  }
  private rebaselineInstanceObservations(instance: Instance): void {
    for (const chain of this.plans) {
      if (chain.instance !== instance) continue;
      const value = this.evaluateChain(chain, false);
      const current = chain.plan.needsSnapshot ? snapshot(value) : value;
      chain.previous = current;
      for (const member of chain.members) member.previous = current;
    }
    for (const process of instance.processes) {
      if (process.readSource !== undefined && process.source !== undefined) {
        process.previous = instance.observe(process, process.source);
      }
    }
    for (const reaction of instance.reactions) {
      if (reaction.readSource !== undefined) {
        reaction.previous = instance.observe(reaction, reaction.declaration.sourcePath);
      }
    }
  }
  resetInstance(instanceId: string): void {
    this.assertAlive();
    if (this.phase !== 'idle' || this.dispatchDepth)
      throw this.error('INVALID_CALL_STATE', 'Board is busy');
    if (this.status === 'faulted') throw this.error('BOARD_FAULTED', 'Board is faulted');
    const instance = this.byId.get(instanceId);
    if (!instance) throw this.error('INVALID_BINDING', `Unknown instance ${String(instanceId)}`);
    try {
      this.wakeAllParkedOscillators(this.time);
      if (this.deferredDeadLength !== 0) this.commitDeferredDeadWrites();
      if (this.deferredElectricalLength !== 0) this.flushDeferredElectrical();
      this.phase = 'dispose';
      this.current = instance;
      if (instance.adapter) {
        acceptSync(instance.adapter.dispose());
        delete instance.adapter;
      }
      for (const resource of [...instance.resources].reverse()) resource.dispose();
      instance.resources.length = 0;
      for (let i = this.jits.length - 1; i >= 0; i--) {
        const jit = this.jits[i]!;
        if (jit.instance !== instance) continue;
        jit.active = false;
        jit.wakeToken++;
        jit.pollingToken++;
        if (jit.pollingReservation !== undefined) {
          jit.pollingReservation.cancelled = true;
          jit.pollingReservation = undefined;
        }
        this.unparkWaiter(jit);
        releaseDirectSession(jit);
        this.jits.splice(i, 1);
      }
      this.readyJits.removeIf((jit) => jit.instance === instance);
      for (let i = this.cpuCores.length - 1; i >= 0; i--) {
        if (this.cpuCores[i]!.runtime.instance === instance) {
          this.cpuCores[i]!.dispose();
          this.cpuCores.splice(i, 1);
        }
      }
      instance.jits.length = 0;
      instance.codeMemories.clear();
      this.events.removeIf(
        (event) =>
          (typeof event !== 'function' && event.instance === instance) ||
          isCpuOwnerEvent(event, instance),
      );
      this.models.removeIf((process) => process.instance === instance);
      if (this.oscillatorParking !== undefined) {
        for (const process of instance.processes) this.oscillatorParking.resetHistory(process);
      }
      this.phase = 'assembly';
      instance.resetInPlace();
      for (const pin of instance.pins.values()) {
        const slot = this.electricalSlot(pin);
        if (this.deadElectricalSlots[slot] !== 0 && pin.intent.length !== 0)
          this.promoteDeadPin(slot);
        this.markElectricalDirty(slot);
      }
      this.publish();
      this.flushDeferredElectrical();
      this.rebaselineInstanceObservations(instance);
      this.phase = 'initialize';
      const adapter = instance.entry.create(instance.context);
      acceptSync(adapter);
      if (
        adapter === null ||
        typeof adapter !== 'object' ||
        typeof (adapter as DeviceAdapter).sync !== 'function' ||
        typeof (adapter as DeviceAdapter).dispose !== 'function'
      )
        throw new TypeError('Invalid device adapter');
      instance.adapter = adapter as DeviceAdapter;
      instance.finalizeCpuArena();
      if (this.isFaulted) throw this.primary!;
      this.phase = 'idle';
      this.current = undefined;
      this.boundary('other');
      if (this.initialized) {
        for (const process of instance.processes)
          if (process.declaration.kind === 'start') this.enqueue(process);
        for (const jit of instance.jits) this.queueJit(jit);
      }
    } catch (cause) {
      const error = this.wrap(cause, 'MODEL_EXECUTION_FAILED', 'execute', instance);
      this.fault(error);
      throw error;
    } finally {
      this.current = undefined;
      this.phase = 'idle';
    }
  }
  readDirectBatchStats(): readonly DirectBatchStats[] | undefined {
    this.assertDebugInspectAllowed();
    if (!this.directBatchDiagnostics) return undefined;
    const snapshots: DirectBatchStats[] = [];
    for (const jit of this.jits) if (jit.active) snapshots.push(snapshotDirectBatchStats(jit));
    return Object.freeze(snapshots);
  }
  readPinSamples(): readonly BoardPinSample[] {
    if (this.status === 'disposed') return [];
    if (this.status === 'ready') {
      for (const inst of this.instances) inst.cpuRuntime?.flushDeferredDeadArenaPins();
      this.wakeAllParkedOscillators(this.time);
      if (this.deferredDeadLength !== 0) this.commitDeferredDeadWrites();
      if (this.deferredElectricalLength !== 0) this.flushDeferredElectrical();
    }
    const pinBySlot = this.pinsBySlot;
    const deadNetVoltages = new Map<number, number | null>();
    const visiting = new Set<number>();
    const resolveDeadNetVoltage = (netIdx: number): number | null => {
      if (deadNetVoltages.has(netIdx)) return deadNetVoltages.get(netIdx)!;
      if (visiting.has(netIdx)) return null;
      visiting.add(netIdx);
      let directV: number | null = null;
      let sumG = 0;
      let sumGV = 0;
      const netSlots = this.fusionPlan?.netSlots[netIdx] ?? [];
      for (let i = 0; i < netSlots.length; i++) {
        const netSlot = netSlots[i]!;
        const p = pinBySlot[netSlot];
        if (p === undefined) continue;
        const intent = p.intent;
        for (let j = 0; j < intent.length; j++) {
          const branch = intent[j]!;
          const toSlot = this.electricalSlots.get(branch.to);
          if (toSlot === undefined) continue;
          const toNet = this.fusionPlan.slotNet[toSlot]!;
          if (toNet === netIdx) continue;
          const constSample = this.constantPinSamples[toSlot];
          const toV =
            constSample !== undefined
              ? constSample.voltage
              : this.deadElectricalSlots[toSlot] === 0
                ? branch.to.sample.voltage
                : resolveDeadNetVoltage(toNet);
          if (toV === null) continue;
          if (branch.resistance <= 0) {
            directV = toV;
            break;
          }
          const g = 1 / branch.resistance;
          sumG += g;
          sumGV += toV * g;
        }
        if (directV !== null) break;
      }
      visiting.delete(netIdx);
      const resolved = directV !== null ? directV : sumG > 0 ? sumGV / sumG : null;
      deadNetVoltages.set(netIdx, resolved);
      return resolved;
    };

    const out: BoardPinSample[] = [];
    for (const instance of this.instances) {
      for (const pin of instance.pins.values()) {
        const slot = this.electricalSlots.get(pin);
        if (
          slot !== undefined &&
          this.deadElectricalSlots[slot] !== 0 &&
          this.fusionPlan !== undefined
        ) {
          const netIdx = this.fusionPlan.slotNet[slot]!;
          const v = resolveDeadNetVoltage(netIdx);
          const cleanV = v === null ? null : v === 0 ? 0 : v;
          const level: BoardPinSample['level'] =
            cleanV === null || pin.low === undefined || pin.high === undefined
              ? 'unknown'
              : cleanV <= pin.low
                ? 'low'
                : cleanV >= pin.high
                  ? 'high'
                  : 'unknown';
          out.push({
            instanceId: pin.instance,
            pin: pin.name,
            voltage: cleanV,
            level,
            status: cleanV === null ? 'floating' : 'valid',
          });
          continue;
        }
        const sample =
          (slot !== undefined ? this.constantPinSamples[slot] : undefined) ?? pin.sample;
        out.push({
          instanceId: pin.instance,
          pin: pin.name,
          voltage: sample.voltage,
          level: sample.level,
          status: sample.status,
        });
      }
    }
    return out;
  }
  dispose(): void {
    if (this.status === 'disposed') return;
    if (this.phase !== 'idle' || this.dispatchDepth)
      throw this.error('INVALID_CALL_STATE', 'Board is busy');
    const errors = this.cleanup();
    if (errors.length)
      throw this.primary
        ? this.aggregate(this.primary, errors)
        : this.aggregate(errors[0]!, errors.slice(1));
  }
  private aggregate(primary: SimulationError, errors: readonly SimulationError[]): SimulationError {
    return new SimulationError(
      Object.freeze({
        ...primary.diagnostic,
        related: Object.freeze([...primary.related, ...errors.map((error) => error.diagnostic)]),
      }),
    );
  }
  private cleanup(): SimulationError[] {
    this.phase = 'dispose';
    for (const instance of this.instances) instance.valid = false;
    const errors: SimulationError[] = [];
    for (const instance of [...this.instances].reverse()) {
      if (instance.adapter) {
        try {
          acceptSync(instance.adapter.dispose());
        } catch (cause) {
          errors.push(this.wrap(cause, 'CLEANUP_FAILED', 'dispose', instance));
        }
      }
      for (const resource of [...instance.resources].reverse()) {
        try {
          resource.dispose();
        } catch (cause) {
          errors.push(this.wrap(cause, 'CLEANUP_FAILED', 'dispose', instance));
        }
      }
      instance.resources.length = 0;
    }
    this.events.clear();
    this.clearPendingFusedFast();
    this.deferredElectricalLength = 0;
    this.deferredElectricalCountBox[0] = 0;
    this.deferredElectricalMask.fill(0);
    this.deferredSampleMask.fill(0);
    this.batchPublications?.clear();
    this.models.clear();
    this.readyJits.clear();
    this.cpuCores.length = 0;
    this.observations.clear();
    this.reactionBatch.length = 0;
    this.plans.length = 0;
    this.skippedPlans.length = 0;
    this.changeObservations.length = 0;
    this.changePrevious.length = 0;
    this.changeCurrent.length = 0;
    this.sampleSlots.clear();
    this.listeners.clear();
    this.hostListeners = 0;
    this.errors.dispose();
    this.diagnostics.dispose();
    this.trapEmitter.dispose();
    this.pendingTraps.length = 0;
    this.status = 'disposed';
    this.phase = 'idle';
    return errors;
  }
}
export function createBoard(
  library: DeviceLibrary,
  description: BoardDescription,
  options?: BoardOptions,
): Board {
  const entries = libraries.get(library);
  if (!entries)
    throw standalone('INVALID_CONFIGURATION', new TypeError('Unknown device library'), 'assembly');
  if (arguments.length >= 3 && options === undefined)
    throw standalone(
      'INVALID_CONFIGURATION',
      new TypeError('Explicit undefined options'),
      'assembly',
    );
  return new BoardRuntime(entries, description, options ?? {});
}
