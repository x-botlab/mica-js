import { captureTraceHints } from './trace-policy';
import type { Disposable } from '@mica-js/core/lifecycle';
import { type DeclarationIR, type DeviceIR, validateJitFunctions } from '@mica-js/device-model';
import type { DirectResumableResources, ExecutionHost, ResourceHandle } from '@mica-js/compiler';
import type { ElectricalPin, ResistorBranch } from '../electrical';
import { Fifo } from '../queue';
import {
  bindBatch,
  type BatchDecline,
  type BatchKind,
  type BatchStage,
  type BoundBatch,
  type ProcessBatchRegistration,
} from './batch';
import { body, computation, resumable, resumableBatch, synchronousBody, time } from './execution';
import { acceptSync, electricalNumber, ElectricalParameterError } from './errors';
import {
  clearPromotions,
  createDeviceDebugAccess,
  createJitDebugState,
  disposeDirect,
  handleJitDebugTrap,
  invalidateDirect,
  requestJitAot,
  installJitTemplates,
  resolveDirectArtifactCache,
} from './jit';
import {
  addSlotSubscriber,
  deleteSlotSubscriber,
  type Channel,
  type Decl,
  type Dependencies,
  type DerivedEntry,
  type DirectJitLayout,
  type Entry,
  type Execution,
  type Jit,
  type JitMetadataRegion,
  type JitPollingBinding,
  type Observation,
  type Process,
  type Reaction,
  type ResourceSlot,
} from './state';
import {
  bytesView,
  captureValue,
  compileValueCapturer,
  dataObject,
  externalValue,
  finite,
  identity,
  integer,
  nonnegative,
  nextRandom,
  randomState,
  range,
  snapshot,
} from '../values';
import type {
  CpuCoreOptions,
  CpuRegistration,
  CpuAddressSpaceOptions,
  CpuClockDomainOptions,
  DeviceAdapter,
  DeviceBatch,
  DeviceContext,
  JitCodeChange,
  JitCodeRegion,
  JitTraceHints,
  JitDelay,
  JitOptions,
  JitPollingCheckpoint,
  JitRegistration,
  RuntimeDiagnosticCode,
  RuntimePhase,
  SimulationError,
  TopicBridge,
} from '../types';
import { prepareJitAot, registerJitTemplates, type JitTemplateDecoder } from '../types';
import type { EventQueue } from '../queue';
import { CpuInstanceRuntime, type CpuCoreImpl } from './cpu';

/** Canonicalize NaN to portable positive quiet NaN (0x7fc00000) for binary32 memory stores. */
function writeFloat32Le(view: DataView, at: number, value: number): void {
  if (value === value) view.setFloat32(at, value, true);
  else view.setUint32(at, 0x7fc00000, true);
}

/** Canonicalize NaN to portable positive quiet NaN (0x7ff80000_00000000) for binary64 memory stores. */
function writeFloat64Le(view: DataView, at: number, value: number): void {
  if (value === value) view.setFloat64(at, value, true);
  else {
    view.setUint32(at, 0, true);
    view.setUint32(at + 4, 0x7ff80000, true);
  }
}

/** Shared empty handle for immutable resources resolved via direct binding (`const`/`property`). */
const EMPTY_HANDLE: ResourceHandle = Object.freeze({});

/** Board capabilities used by an instance; the board owns scheduling and publication. */
export interface InstanceBoard {
  readonly time: number;
  readonly status: string;
  readonly phase: string;
  current: Instance | undefined;
  /** Effective batch admission: option enabled and execution mode is throughput. */
  readonly batchExecution: boolean;
  /** Effective board fusion admission; true in throughput mode unless opted out or blocked by hooks. */
  readonly boardFusion: boolean;
  recordBatch(kind: BatchKind, stage: BatchStage): void;
  declineBatch(kind: BatchKind, reason: BatchDecline): undefined;
  /** Monotonic count of resource-version mutations on the whole board. */
  readonly resourceEpoch: number;
  noteResourceVersion(slot: ResourceSlot): void;
  markElectricalDirty(slot: number): void;
  readonly markPin: (slot: number) => void;
  readonly jits: Jit[];
  readonly waitingJits: Set<Jit>;
  readonly cpuCores: CpuCoreImpl[];
  readonly events: EventQueue<(() => void) | Process>;
  readonly execution: 'throughput' | 'precise';
  readonly cpuQuantum: number;
  executionEnd: number;
  readonly constantPinSamples: readonly (ElectricalPin['sample'] | undefined)[];
  boundary(source?: 'other'): void;
  boundaryIsClean(): boolean;
  recordTrap(trap: import('../types').BoardTrapEvent): void;
  /** Wakes or drops a parked JIT and removes its dependency registrations. */
  unparkWaiter(jit: Jit): void;
  assertAlive(instance?: Instance): void;
  /** Admission for a call that may change board state or is visible to a device. */
  assertCallAllowed(instance?: Instance): void;
  /** Admission for a read-only entry point: a faulted board stays inspectable. */
  assertReadAllowed(instance?: Instance): void;
  /** Admission for idle debug state/memory inspection on ready or faulted boards. */
  assertDebugInspectAllowed(instance?: Instance): void;
  queueJit(jit: Jit): void;
  scheduleJitWake(jit: Jit, due: number): void;
  bumpWaiterEpoch(): void;
  error(
    code: RuntimeDiagnosticCode,
    message: string,
    instance?: Instance,
    cause?: unknown,
    phase?: RuntimePhase,
  ): SimulationError;
  wrap(
    cause: unknown,
    code: RuntimeDiagnosticCode,
    phase: RuntimePhase,
    instance?: Instance,
  ): SimulationError;
  fault(error: SimulationError): void;
  report(instance: Instance, cause: unknown): void;
  topicBridge(owner?: Instance): TopicBridge;
  electricalSlot(pin: ElectricalPin): number;
  readonly deadElectricalSlots: Uint8Array;
  readonly parkedPinMask: Uint32Array;
  readonly hasParkedOscillators: boolean;
  wakeParkedResource(slot: ResourceSlot, flush?: boolean): boolean;
  wakeAllParkedOscillators(now: number): boolean;
  touchPinIntent(slot: number, value: readonly ResistorBranch[], now?: number): boolean;
  ensureDependenciesFresh(dependencies: Dependencies): void;
  promoteDeadPin(slot: number): void;
  stageDeferredDeadWrite(pin: ElectricalPin, slot: number, value: readonly ResistorBranch[]): void;
  readonly deferredSampleMask: Uint8Array;
  readonly deferredElectricalCountBox?: Int32Array;
  ensurePinFresh(slot: number): void;
  flushDeferredElectrical(): void;
  readonly versionEpochBox?: Float64Array;
  bumpVersionEpoch(): void;
  noteDirectNonTargetBump(count?: number): void;
  invalidate(slot: ResourceSlot): void;
}

const EMPTY_MESSAGES: readonly never[] = Object.freeze([]);
type JitFunctions = readonly Decl<'function'>[];
const jitModels = new WeakMap<DeviceIR, WeakMap<JitFunctions, DeviceIR>>();

/** Retain the binding identity when adapters reuse the same immutable function table. */
function bindJitFunctions(base: DeviceIR, functions: JitFunctions): DeviceIR {
  if (functions.length === 0) return base;
  let models = jitModels.get(base);
  const cached = models?.get(functions);
  if (cached !== undefined) return cached;
  const model = validateJitFunctions(base, functions);
  for (const declaration of model.declarations.slice(base.declarations.length))
    if (declaration.kind !== 'function') throw new TypeError('Expected JIT function declaration');
  if (models === undefined) {
    models = new WeakMap();
    jitModels.set(base, models);
  }
  models.set(functions, model);
  return model;
}

/** Membership test without allocating: every key of `next` is already in `previous`. */
function hasEvery(
  previous: ReadonlyMap<ResourceSlot, number>,
  next: ReadonlyMap<ResourceSlot, number>,
): boolean {
  for (const slot of next.keys()) if (!previous.has(slot)) return false;
  return true;
}
function createContext(owner: Instance, board: InstanceBoard): DeviceContext {
  const debug = createDeviceDebugAccess(owner, board);
  return Object.freeze({
    get props() {
      board.assertReadAllowed(owner);
      return Object.freeze(
        Object.fromEntries([...owner.props].map(([key, value]) => [key, externalValue(value)])),
      );
    },
    get inputs() {
      owner.assertCallAllowed();
      return owner.inputs();
    },
    get memory() {
      board.assertReadAllowed(owner);
      return owner.publicMemory();
    },
    topics: board.topicBridge(owner),
    debug,
    reportError: (error: unknown) => board.report(owner, error),
    attachJit: (options: JitOptions) => owner.attach(options),
    createClockDomain: (options: CpuClockDomainOptions) => {
      owner.assertCallAllowed();
      return owner.ensureCpuRuntime().createClockDomain(options);
    },
    createAddressSpace: (options: CpuAddressSpaceOptions) => {
      owner.assertCallAllowed();
      return owner.ensureCpuRuntime().createAddressSpace(options);
    },
    attachCpu: (options: CpuCoreOptions): CpuRegistration => {
      owner.assertCallAllowed();
      const reg = owner.ensureCpuRuntime().attachCpu(options);
      const added = owner.cpuRuntime!.cores.at(-1)!;
      board.cpuCores.push(added);
      return reg;
    },
    readPinLevel: (pin: string) => {
      owner.ensureCpuRuntime().assertCpuCallbackAccess(true);
      return owner.ensureCpuRuntime().readPinLevelByName(pin);
    },
    writePinDrive: (pin: string, level: 0 | 1 | -1, resistanceOhms?: number) => {
      owner.ensureCpuRuntime().assertCpuCallbackAccess(false);
      owner.ensureCpuRuntime().writePinDriveByName(pin, level, resistanceOhms);
    },
    bindState: <T extends number | boolean = number>(name: string) => {
      owner.assertCallAllowed();
      return owner.ensureCpuRuntime().bindState<T>(name);
    },
    bindModelFunctions: (
      build?: (device: DeviceIR) => readonly Extract<DeclarationIR, { kind: 'function' }>[],
    ) => {
      owner.assertCallAllowed();
      return owner.ensureCpuRuntime().bindModelFunctions(build);
    },
    registerProcessBatch: (registration: ProcessBatchRegistration) =>
      owner.registerProcessBatch(registration),
    loadBytes: (name: string, bytes: Uint8Array, ...offset: unknown[]) =>
      owner.loadBytes(name, bytes, offset.length ? offset[0] : 0),
  });
}

/**
 * State map whose scalar direct-bank writes are synced lazily on read.
 *
 * Direct JIT writes update `stateValues` and invalidate `stateSlots` at every boundary,
 * while no observer or host reads `instance.states` until a reaction, observation,
 * fallback or external query accesses it. A keyed access settles the one state it
 * uses, while iteration settles the whole map.
 */
class StateMirrorMap extends Map<string, unknown> {
  private names: readonly string[] = [];
  private indices: ReadonlyMap<string, number> = new Map();
  private bankValues: unknown[] = [];
  private dirty = new Int32Array(0);
  private readonly pendingBox = new Int32Array(1);

  bindDirectBank(
    names: readonly string[],
    indices: ReadonlyMap<string, number>,
    values: unknown[],
  ): void {
    this.names = names;
    this.indices = indices;
    this.bankValues = values;
    this.dirty = new Int32Array(Math.ceil(names.length / 32));
  }

  directDirty(): { readonly mask: Int32Array; readonly pending: Int32Array } {
    return { mask: this.dirty, pending: this.pendingBox };
  }

  markDirectDirty(word: number, bits: number): void {
    if (this.dirty[word] === 0) this.pendingBox[0] = this.pendingBox[0]! + 1;
    this.dirty[word]! |= bits;
  }

  /** Take the pending mirror write for this key, if there is one. */
  private takeDirty(key: string): number | undefined {
    const index = this.indices.get(key);
    if (index === undefined) return;
    const word = index >>> 5;
    const mask = 1 << (index & 31);
    const bits = this.dirty[word]!;
    if (!(bits & mask)) return;
    const remaining = bits & ~mask;
    this.dirty[word] = remaining;
    if (remaining === 0) this.pendingBox[0] = this.pendingBox[0]! - 1;
    return index;
  }

  private flush(): void {
    this.pendingBox[0] = 0;
    const { names, bankValues, dirty } = this;
    for (let word = 0; word < dirty.length; word++) {
      let bits = dirty[word]!;
      if (bits === 0) continue;
      dirty[word] = 0;
      const base = word << 5;
      while (bits !== 0) {
        const index = base + 31 - Math.clz32(bits & -bits);
        super.set(names[index]!, bankValues[index]);
        bits &= bits - 1;
      }
    }
  }

  override get(key: string): unknown {
    if (this.pendingBox[0] !== 0) {
      const index = this.takeDirty(key);
      if (index !== undefined) {
        const value = this.bankValues[index];
        super.set(key, value);
        return value;
      }
    }
    return super.get(key);
  }

  override set(key: string, value: unknown): this {
    if (this.indices.size !== 0) {
      const index = this.indices.get(key);
      if (index !== undefined) {
        if (this.pendingBox[0] !== 0) {
          const word = index >>> 5;
          const mask = 1 << (index & 31);
          const bits = this.dirty[word]!;
          if (bits & mask) {
            const remaining = bits & ~mask;
            this.dirty[word] = remaining;
            if (remaining === 0) this.pendingBox[0] = this.pendingBox[0]! - 1;
          }
        }
        this.bankValues[index] = value;
      }
    }
    return super.set(key, value);
  }

  override entries(): MapIterator<[string, unknown]> {
    if (this.pendingBox[0] !== 0) this.flush();
    return super.entries();
  }

  override values(): MapIterator<unknown> {
    if (this.pendingBox[0] !== 0) this.flush();
    return super.values();
  }

  override forEach(
    callbackfn: (value: unknown, key: string, map: Map<string, unknown>) => void,
    thisArg?: unknown,
  ): void {
    if (this.pendingBox[0] !== 0) this.flush();
    super.forEach(callbackfn, thisArg);
  }

  override [Symbol.iterator](): MapIterator<[string, unknown]> {
    if (this.pendingBox[0] !== 0) this.flush();
    return super[Symbol.iterator]();
  }
}

export class Instance {
  readonly declarations = new Map<string, DeclarationIR>();
  readonly props = new Map<string, unknown>();
  readonly constants = new Map<string, unknown>();
  readonly states = new StateMirrorMap();
  isWasmBridgeTarget = false;
  private directBank?: Pick<
    DirectJitLayout,
    'stateNames' | 'stateSlots' | 'states' | 'stateValues'
  >;
  readonly memories = new Map<string, Uint8Array>();
  private readonly memoryViews = new Map<string, DataView>();
  private readonly memorySizes = new Map<string, number>();
  readonly pins = new Map<string, ElectricalPin>();
  readonly channels = new Map<string, Channel>();
  readonly notificationInputs = new Set<string>();
  readonly notificationOutputs = new Map<string, number | null>();
  private readonly batchInputs: Channel[] = [];
  private readonly batchOutputs: (readonly [string, Channel])[] = [];
  private readonly batchNotifications: string[] = [];
  private readonly emptyOutputs: Record<string, unknown> = Object.create(null);
  readonly resources: Disposable[] = [];
  readonly jits: Jit[] = [];
  cpuRuntime?: CpuInstanceRuntime | undefined;
  readonly processes: Process[] = [];
  readonly reactions: Reaction[] = [];
  readonly derived = new Map<string, DerivedEntry>();
  /** One-entry memo for repeated `read('derived', name)` calls inside a body. */
  private derivedName: string | undefined;
  private derivedEntry: DerivedEntry | undefined;
  private readonly derivedBuffers = new Map<string, Map<ResourceSlot, number>>();
  readonly stateResources = new Map<string, ResourceSlot>();
  readonly memoryResources = new Map<string, ResourceSlot>();
  readonly sampleResources = new Map<string, ResourceSlot>();
  observerRevision = 0;
  private readonly dependencyStack: Map<ResourceSlot, number>[] = [];
  private readonly observations = new WeakMap<Observation, Dependencies>();
  private readonly staticObservations = new WeakMap<Observation, () => unknown>();
  private readonly resistorIntents = new Map<string, Map<number, readonly ResistorBranch[]>>();
  private readonly sampleEntries = new Map<
    string,
    { pin: ElectricalPin; slot: ResourceSlot; electricalSlot: number }
  >();
  private readonly intentEntries = new Map<string, { pin: ElectricalPin; slot: number }>();
  private readonly stateSlots = new Map<string, ResourceSlot>();
  /** Per-instance handles for the fixed resources a resumable process body binds. */
  private readonly resourceHandles = new Map<string, ResourceHandle>();
  /** Active process batch registrations, allocated on the first real registration. */
  private processBatchRegistrations:
    Map<Process, Map<number, { readonly bound: BoundBatch | undefined }>> | undefined;
  private readonly memoryPlans = new Map<
    string,
    { name: string; bytes: Uint8Array; view: DataView; slot: ResourceSlot }
  >();
  /** 按 memory 维护的代码代际；只有 code region 内写入才递增。 */
  private readonly codeVersionBoxes = new Map<string, { value: number }>();
  /** Registered JITs per code memory, in attachment order, with their widest physical range. */
  readonly codeMemories = new Map<string, { readonly jit: Jit; readonly size: number }[]>();
  private readonly directMemoryMasks: {
    readonly names: readonly string[];
    readonly mask: Uint8Array;
  }[] = [];
  private readonly observationFrames = new WeakMap<
    Observation,
    { first: Map<ResourceSlot, number>; second: Map<ResourceSlot, number>; alternate: boolean }
  >();
  readonly evaluating = new Set<string>();
  readonly initialSeed: number;
  readonly initialRandomOverride: readonly number[] | undefined;
  readonly random: Uint32Array;
  readonly host: ExecutionHost;
  readonly context: DeviceContext;
  adapter?: DeviceAdapter;
  valid = true;
  rawProps: Record<string, unknown>;
  constructor(
    readonly board: InstanceBoard,
    readonly entry: Entry,
    readonly id: string,
    props: unknown,
    seed: number,
    override?: readonly number[],
  ) {
    this.initialSeed = seed;
    this.initialRandomOverride = override === undefined ? undefined : [...override];
    for (const declaration of entry.model.declarations) {
      if ('name' in declaration) this.declarations.set(declaration.name, declaration);
      if (
        declaration.kind === 'state' ||
        declaration.kind === 'memory' ||
        declaration.kind === 'pin'
      ) {
        const resources =
          declaration.kind === 'state'
            ? this.stateResources
            : declaration.kind === 'memory'
              ? this.memoryResources
              : this.sampleResources;
        resources.set(declaration.name, {
          version: 0,
          subscribers: new Set(),
          waiters: undefined,
        });
      }
    }
    dataObject(props);
    this.rawProps = props;
    for (const key of Object.keys(props))
      if (this.declarations.get(key)?.kind !== 'property')
        throw new TypeError(`Unknown property ${key}`);
    this.random = randomState(seed, id, override);
    this.host = {
      read: (kind, name) => this.read(kind, name),
      write: (name, value) => this.writeState(name, value, this.stateSlot(name)),
      sample: (ref) => {
        return this.readSample(ref);
      },
      intent: (pin, value) => {
        this.writeIntent(pin, value);
      },
      resistor: (pin, resistance) => {
        const r = electricalNumber(resistance);
        if (r < 0.001 || r > 1e9)
          throw new ElectricalParameterError('Resistance outside [0.001, 1e9]');
        return this.resistorIntent(pin, r);
      },
      memoryLength: (memory) => this.memory(memory).length,
      load: (kind, memory, offset) => {
        const plan = this.memoryPlan(memory);
        const size = kind.startsWith('load8')
          ? 1
          : kind.startsWith('load16')
            ? 2
            : kind === 'loadF64le'
              ? 8
              : 4;
        const at = range(plan.bytes, offset, size);
        const dependencies = this.dependencies();
        if (dependencies) dependencies.set(plan.slot, plan.slot.version);
        if (size === 1) return plan.bytes[at]!;
        if (kind === 'loadF32le') return plan.view.getFloat32(at, true);
        if (kind === 'loadF64le') return plan.view.getFloat64(at, true);
        return size === 2
          ? plan.view.getUint16(at, kind.endsWith('le'))
          : plan.view.getUint32(at, kind.endsWith('le'));
      },
      store: (kind, memory, offset, value) => {
        const plan = this.memoryPlan(memory);
        const isFloat = kind === 'storeF32le' || kind === 'storeF64le';
        const size = kind.startsWith('store8')
          ? 1
          : kind.startsWith('store16')
            ? 2
            : kind === 'storeF64le'
              ? 8
              : 4;
        const at = range(plan.bytes, offset, size);
        if (isFloat) {
          if (typeof value !== 'number') throw new TypeError('stored value must be a number');
          if (kind === 'storeF32le') writeFloat32Le(plan.view, at, value);
          else writeFloat64Le(plan.view, at, value);
        } else {
          const n = integer(value, 'stored value');
          if (size === 1) plan.bytes[at] = n;
          else if (size === 2) plan.view.setUint16(at, n, kind.endsWith('le'));
          else plan.view.setUint32(at, n, kind.endsWith('le'));
        }
        this.memoryChangedPlan(plan, at, size);
      },
      copyBytes: (memory, offset, length) => {
        this.track(this.memoryResources, String(memory));
        const bytes = this.memory(memory),
          at = range(bytes, offset, length);
        return bytes.slice(at, at + Number(length));
      },
      send: (name, value) => this.send(name, value, false),
      notify: (name) => {
        if (!this.notificationOutputs.has(name))
          throw new TypeError(`Unknown notification ${name}`);
        this.notificationOutputs.set(name, this.cpuRuntime?.resolveActiveTimePs() ?? board.time);
      },
      now: () => this.cpuRuntime?.resolveActiveTimePs() ?? board.time,
      random: () => nextRandom(this.random),
      call: (name, args) => this.invoke(name, args),
      assert: (condition, message) => {
        if (condition !== true)
          throw new Error(message === undefined ? 'Assertion failed' : String(message));
      },
      bind: (specs) => this.bindResources(specs),
      bindDirect: (specs) => this.bindDirectResources(specs),
    };
    this.context = createContext(this, board);
  }
  private track(resources: ReadonlyMap<string, ResourceSlot>, name: string): void {
    this.trackSlot(resources.get(name)!);
  }
  /** Innermost dependency sink, or `undefined` outside an evaluation. */
  private dependencies(): Map<ResourceSlot, number> | undefined {
    const stack = this.dependencyStack;
    return stack.length === 0 ? undefined : stack[stack.length - 1];
  }
  private trackSlot(slot: ResourceSlot): void {
    const dependencies = this.dependencies();
    if (dependencies) dependencies.set(slot, slot.version);
  }
  /** Read-only evidence that a process frame bound per-instance resource handles. */
  bindingReport(): unknown {
    return Object.freeze({
      instance: this.id,
      handles: this.resourceHandles.size,
      bound: Object.freeze([...this.resourceHandles.keys()].sort()),
      processes: Object.freeze(
        this.processes.map((process) =>
          Object.freeze({
            name: process.declaration.kind === 'on' ? process.declaration.name : 'start',
            bound: process.frame?.resources?.length ?? 0,
          }),
        ),
      ),
    });
  }
  /** Whether any attached JIT owns this memory as code, including retired regions. */
  isCodeMemory(name: string): boolean {
    return this.codeMemories.has(name);
  }
  /**
   * Active JIT registrations that read or write `name` as their PC state. Process batches
   * reject any write to such a state; JIT batches accept only their own unshared PC.
   */
  activeJitPcCount(name: string): number {
    let count = 0;
    for (const jit of this.jits) if (jit.active && !jit.stopped && jit.options.pc === name) count++;
    return count;
  }
  private syncProcessBatches(process: Process): void {
    const registrations = this.processBatchRegistrations?.get(process);
    if (registrations === undefined || registrations.size === 0) {
      process.batch = undefined;
      return;
    }
    const bounds: BoundBatch[] = [];
    for (const registration of registrations.values())
      if (registration.bound !== undefined) bounds.push(registration.bound);
    process.batch = bounds.length === 0 ? undefined : bounds;
  }
  private invalidBatchBinding(message: string, cause?: unknown): SimulationError {
    return this.board.error('INVALID_BINDING', message, this, cause);
  }
  /**
   * Register one compiler-proven process loop for this instance. The registration is a
   * synchronous factory-time action; its configuration is snapshotted, and only the
   * optional binding attached to the process object is consulted per dispatch.
   */
  registerProcessBatch(registration: ProcessBatchRegistration): Disposable {
    this.assertCallAllowed();
    const board = this.board;
    if (board.phase !== 'initialize' || board.current !== this)
      throw board.error(
        'INVALID_CALL_STATE',
        'Process batch registration is initialization-only',
        this,
      );
    let input: Record<string, unknown>;
    try {
      dataObject(registration, ['process', 'loop', 'stopBefore']);
      input = registration as unknown as Record<string, unknown>;
    } catch (cause) {
      throw this.invalidBatchBinding('Invalid process batch registration', cause);
    }
    if (Object.hasOwn(input, 'stopBefore') && input.stopBefore === undefined)
      throw this.invalidBatchBinding('Explicit undefined stopBefore');

    let selector: Record<string, unknown>;
    try {
      dataObject(input.process, ['kind', 'index', 'name']);
      selector = input.process as Record<string, unknown>;
    } catch (cause) {
      throw this.invalidBatchBinding('Invalid process batch selector', cause);
    }
    let process: Process | undefined;
    if (selector.kind === 'start') {
      if (Object.hasOwn(selector, 'name'))
        throw this.invalidBatchBinding('Invalid process batch selector');
      const index = selector.index;
      if (!Number.isSafeInteger(index) || (index as number) < 0)
        throw this.invalidBatchBinding('Invalid process batch index');
      process = this.processes.filter((entry) => entry.declaration.kind === 'start')[
        index as number
      ];
    } else if (selector.kind === 'on') {
      if (Object.hasOwn(selector, 'index'))
        throw this.invalidBatchBinding('Invalid process batch selector');
      const name = selector.name;
      if (typeof name !== 'string' || name.length === 0)
        throw this.invalidBatchBinding('Invalid process batch name');
      process = this.processes.find(
        (entry) => entry.declaration.kind === 'on' && entry.declaration.name === name,
      );
    } else throw this.invalidBatchBinding('Invalid process batch selector');
    if (process === undefined) throw this.invalidBatchBinding('Unknown process batch target');

    const loop = input.loop;
    if (!Number.isSafeInteger(loop) || (loop as number) < 0)
      throw this.invalidBatchBinding('Invalid process batch loop');
    const loopCount = process.declaration.body.operations.filter(
      (operation) => operation.kind === 'while',
    ).length;
    if ((loop as number) >= loopCount)
      throw this.invalidBatchBinding('Process batch loop is not declared');

    let stopBefore: string | undefined;
    if (Object.hasOwn(input, 'stopBefore')) {
      const name = input.stopBefore;
      if (typeof name !== 'string' || name.length === 0)
        throw this.invalidBatchBinding('Invalid process batch stopBefore');
      const declaration = this.declarations.get(name);
      if (declaration?.kind !== 'state' || declaration.type.kind !== 'number')
        throw this.invalidBatchBinding('stopBefore must name a number state');
      stopBefore = name;
    }

    const registrations =
      this.processBatchRegistrations?.get(process) ??
      new Map<number, { readonly bound: BoundBatch | undefined }>();
    if (registrations.has(loop as number))
      throw this.invalidBatchBinding('Duplicate process batch registration');

    board.recordBatch('process', 'candidates');
    let bound: BoundBatch | undefined;
    if (board.batchExecution && process.resumable !== undefined) {
      const compilation = resumableBatch(process.declaration.body);
      if (compilation !== undefined) {
        const plan = compilation.loops[loop as number];
        if (plan !== undefined) {
          bound = bindBatch(this, plan, stopBefore);
          if (bound !== undefined) {
            // The plans must describe the exact machine that runs. Adopt the opt-in
            // program only after a real admission; every other process keeps its ordinary
            // compiled program and the baseline dispatch shape.
            process.resumable = compilation.program;
          }
        }
      }
    }
    if (bound !== undefined) board.recordBatch('process', 'registered');
    else if (board.batchExecution) board.declineBatch('process', 'proof');
    registrations.set(loop as number, { bound });
    (this.processBatchRegistrations ??= new Map()).set(process, registrations);
    this.syncProcessBatches(process);

    let active = true;
    const disposable: Disposable = {
      dispose: () => {
        if (!active) return;
        active = false;
        const current = this.processBatchRegistrations?.get(process);
        if (current?.delete(loop as number) && current.size === 0)
          this.processBatchRegistrations!.delete(process);
        if (this.processBatchRegistrations?.size === 0) this.processBatchRegistrations = undefined;
        this.syncProcessBatches(process);
      },
    };
    this.resources.push(disposable);
    return disposable;
  }
  dependenciesCurrent(dependencies: Dependencies | undefined): boolean {
    if (!dependencies) return false;
    for (const [slot, version] of dependencies) if (slot.version !== version) return false;
    return true;
  }
  /** Publishes a derived cache entry; the memo must follow every table write. */
  setDerived(name: string, entry: DerivedEntry): void {
    // Observation chains republish the same entry on every boundary they observe; the
    // memo already proves `derived` maps this name to this entry, so the map write is
    // skipped. Every other writer still replaces the map entry below.
    if (this.derivedName === name && this.derivedEntry === entry) return;
    this.derived.set(name, entry);
    this.derivedName = name;
    this.derivedEntry = entry;
  }
  evaluate<T>(
    compute: () => T,
    target?: Map<ResourceSlot, number>,
  ): { value: T; dependencies: Dependencies } {
    const dependencies = target ?? new Map<ResourceSlot, number>();
    this.dependencyStack.push(dependencies);
    try {
      return { value: compute(), dependencies };
    } finally {
      this.dependencyStack.pop();
      const parent = this.dependencies();
      if (parent) for (const [key, version] of dependencies) parent.set(key, version);
    }
  }
  /** Leaf form of :func:`evaluate` for a source walk: no closure and no result wrapper. */
  private evaluateSource(
    path: readonly string[],
    dependencies: Map<ResourceSlot, number>,
  ): unknown {
    this.dependencyStack.push(dependencies);
    try {
      return snapshot(this.source(path));
    } finally {
      this.dependencyStack.pop();
      const parent = this.dependencies();
      if (parent) for (const [key, version] of dependencies) parent.set(key, version);
    }
  }
  observe(observation: Observation, path: readonly string[]): unknown {
    const read = this.staticObservations.get(observation);
    if (read) return read();
    const declaration = this.declarations.get(path[0]!);
    if (declaration?.kind === 'pin' || declaration?.kind === 'state') {
      const resources = declaration.kind === 'pin' ? this.sampleResources : this.stateResources;
      const pin = declaration.kind === 'pin' ? this.pin(declaration.name) : undefined;
      if (pin && path[1] !== 'sample') throw new TypeError(`Invalid source ${path.join('.')}`);
      const pinSlot = pin ? this.board.electricalSlot(pin) : -1;
      const slot = resources.get(declaration.name)!;
      // Published samples are immutable; state values may contain byte snapshots.
      const read = () => {
        if (pin) this.board.ensurePinFresh(pinSlot);
        else if (slot.oscillatorState) this.board.wakeParkedResource(slot, true);
        let value: unknown = pin ? pin.sample : this.states.get(declaration.name);
        for (let index = pin ? 2 : 1; index < path.length; index++)
          value = (value as Record<string, unknown>)[path[index]!];
        return pin ? value : snapshot(value);
      };
      const value = read();
      if (addSlotSubscriber(slot, observation)) {
        this.observerRevision++;
        this.board.wakeParkedResource(slot);
      }
      this.staticObservations.set(observation, read);
      return value;
    }
    // Dynamic sources alternate between two reusable dependency buffers, so one round can
    // be diffed against the other without allocating a map per publication boundary.
    const frames = this.observationFrames.get(observation);
    let target: Map<ResourceSlot, number>;
    if (frames === undefined) {
      target = new Map();
      this.observationFrames.set(observation, {
        first: target,
        second: new Map(),
        alternate: true,
      });
    } else {
      target = frames.alternate ? frames.second : frames.first;
      frames.alternate = !frames.alternate;
      target.clear();
    }
    const observed = this.evaluateSource(path, target);
    const previous = this.observations.get(observation);
    // A stable network re-derives the same slots every round; only membership changes
    // touch subscriber bookkeeping.
    if (previous === undefined || previous.size !== target.size || !hasEvery(previous, target)) {
      if (previous)
        for (const slot of previous.keys())
          if (
            !target.has(slot) &&
            deleteSlotSubscriber(slot, observation) &&
            !slot.subscribers.size
          ) {
            this.observerRevision++;
          }
      for (const slot of target.keys())
        if (!previous?.has(slot)) {
          if (addSlotSubscriber(slot, observation)) {
            this.observerRevision++;
            this.board.wakeParkedResource(slot);
          }
        }
    }
    this.observations.set(observation, target);
    return observed;
  }
  observationReader(observation: Observation, path: readonly string[]): () => unknown {
    return this.staticObservations.get(observation) ?? (() => this.observe(observation, path));
  }
  read(kind: string, name: string): unknown {
    if (kind === 'state') {
      const slot = this.stateSlot(name);
      if (slot.oscillatorState) this.board.wakeParkedResource(slot, true);
      this.trackSlot(slot);
      return this.states.get(name);
    }
    if (kind === 'derived') {
      // A body re-reads the same derived value between boundaries; one memoized name
      // saves the string-keyed lookup. Every writer of `derived` goes through `setDerived`,
      // so the memo can never disagree with the table.
      let cached = name === this.derivedName ? this.derivedEntry : this.derived.get(name);
      if (cached !== undefined && this.board.hasParkedOscillators)
        this.board.ensureDependenciesFresh(cached.dependencies);
      const epoch = this.board.resourceEpoch;
      if (
        cached === undefined ||
        (cached.epoch !== epoch &&
          (cached.singleSlot !== undefined
            ? cached.singleSlot.version !== cached.singleVersion
            : !this.dependenciesCurrent(cached.dependencies)))
      ) {
        const declaration = this.declarations.get(name);
        if (declaration?.kind !== 'derived') throw new TypeError(`Unknown derived ${name}`);
        // The previous dependency set is only used by the staleness check above, so this
        // name's buffer can be cleared and refilled in place for the new evaluation.
        let buffer = this.derivedBuffers.get(name);
        if (buffer === undefined) {
          buffer = new Map();
          this.derivedBuffers.set(name, buffer);
        } else buffer.clear();
        const evaluated = this.evaluate(() => computation(declaration.value, this.host), buffer);
        let singleSlot: ResourceSlot | undefined;
        let singleVersion: number | undefined;
        if (evaluated.dependencies.size === 1) {
          const first = evaluated.dependencies.entries().next().value!;
          singleSlot = first[0];
          singleVersion = first[1];
        }
        cached = {
          value: evaluated.value,
          dependencies: evaluated.dependencies,
          epoch: this.board.resourceEpoch,
          ...(singleSlot !== undefined ? { singleSlot, singleVersion } : {}),
        };
        this.setDerived(name, cached);
      } else if (cached.epoch !== epoch) {
        // The versions still match, so the value holds while later mutations keep
        // advancing the epoch: record the checkpoint and skip the scan until then.
        cached.epoch = epoch;
      }
      if (this.dependencyStack.length !== 0) {
        const parent = this.dependencyStack[this.dependencyStack.length - 1]!;
        if (cached.singleSlot !== undefined) {
          parent.set(cached.singleSlot, cached.singleVersion!);
        } else {
          for (const [key, version] of cached.dependencies) parent.set(key, version);
        }
      }
      return cached.value;
    }
    const values = kind === 'property' ? this.props : this.constants;
    if (values.has(name)) return values.get(name);
    if (this.evaluating.has(name)) throw new TypeError(`Circular creation dependency ${name}`);
    this.evaluating.add(name);
    try {
      const declaration = this.declarations.get(name);
      if (declaration?.kind !== 'property' && declaration?.kind !== 'const')
        throw new TypeError(`Invalid creation reference ${name}`);
      let value: unknown;
      if (declaration.kind === 'property') {
        if (Object.hasOwn(this.rawProps, name))
          value = captureValue(declaration.type, this.rawProps[name], this.declarations, true);
        else if (declaration.default)
          value = captureValue(
            declaration.type,
            computation(declaration.default, this.host),
            this.declarations,
            true,
          );
        else throw new TypeError(`Missing property ${name}`);
      } else value = computation(declaration.value, this.host);
      values.set(name, value);
      return value;
    } finally {
      this.evaluating.delete(name);
    }
  }
  invoke(name: string, args: readonly unknown[] = [], host: ExecutionHost = this.host): Execution {
    const fn = this.declarations.get(name);
    if (fn?.kind !== 'function') throw new TypeError(`Unknown function ${name}`);
    return body(fn.body)(host, args);
  }
  syncCall(name: string, args: readonly unknown[] = []): unknown {
    const step = this.invoke(name, args).next();
    if (!step.done) throw new TypeError('Unexpected suspension in synchronous function');
    return step.value;
  }
  pin(ref: unknown): ElectricalPin {
    const pin = this.pins.get(String(ref));
    if (!pin) throw new TypeError(`Unknown pin ${String(ref)}`);
    return pin;
  }
  /** Shared by the generic host and direct JIT, which needs to know whether to publish. */
  writeIntent(ref: unknown, value: unknown, skipParkingTouch = false): boolean {
    const name = typeof ref === 'string' ? ref : String(ref);
    const board = this.board;
    let entry = this.intentEntries.get(name);
    if (entry === undefined) {
      const pin = this.pin(name);
      entry = { pin, slot: board.electricalSlot(pin) };
      this.intentEntries.set(name, entry);
    }
    if (board.deadElectricalSlots[entry.slot] !== 0) {
      if (!skipParkingTouch && board.hasParkedOscillators)
        board.touchPinIntent(entry.slot, value as readonly ResistorBranch[]);
      board.stageDeferredDeadWrite(entry.pin, entry.slot, value as readonly ResistorBranch[]);
      return false;
    }
    if (entry.pin.intent === value) return false;
    if (!skipParkingTouch && board.hasParkedOscillators)
      board.touchPinIntent(entry.slot, value as readonly ResistorBranch[]);
    entry.pin.intent = value as readonly ResistorBranch[];
    board.markElectricalDirty(entry.slot);
    return true;
  }
  /**
   * One frozen, reusable intent value per (pin, resistance); intents are immutable. The
   * outer map is keyed by pin name and the inner one by resistance, so the hot path builds
   * no key string. Bounds: at most 64 names, and at most 8 resistances per name; a full
   * level is cleared wholesale (no least-recently-used eviction), so identity is only
   * reused while both levels stay under their limits.
   */
  resistorIntent(pin: unknown, resistance: number): readonly ResistorBranch[] {
    const name = typeof pin === 'string' ? pin : String(pin);
    let byResistance = this.resistorIntents.get(name);
    if (byResistance === undefined) {
      if (this.resistorIntents.size >= 64) this.resistorIntents.clear();
      byResistance = new Map();
      this.resistorIntents.set(name, byResistance);
    }
    let intent = byResistance.get(resistance);
    if (intent === undefined) {
      if (byResistance.size >= 8) byResistance.clear();
      intent = Object.freeze([Object.freeze({ to: this.pin(name), resistance })]);
      byResistance.set(resistance, intent);
    }
    return intent;
  }
  private readSample(ref: unknown): ElectricalPin['sample'] {
    const name = typeof ref === 'string' ? ref : String(ref);
    let entry = this.sampleEntries.get(name);
    if (entry === undefined) {
      const pin = this.pin(name);
      entry = {
        pin,
        slot: this.sampleResources.get(pin.name)!,
        electricalSlot: this.board.electricalSlot(pin),
      };
      if (this.sampleEntries.size >= 512) this.sampleEntries.clear();
      this.sampleEntries.set(name, entry);
    }
    if (this.board.deadElectricalSlots[entry.electricalSlot] !== 0)
      this.board.promoteDeadPin(entry.electricalSlot);
    if (
      this.board.parkedPinMask[entry.electricalSlot] !== 0 ||
      this.board.deferredSampleMask[entry.electricalSlot] !== 0
    )
      this.board.ensurePinFresh(entry.electricalSlot);
    const dependencies = this.dependencies();
    if (dependencies) dependencies.set(entry.slot, entry.slot.version);
    return entry.pin.sample;
  }
  memory(ref: unknown): Uint8Array {
    const bytes = this.memories.get(String(ref));
    if (!bytes) throw new TypeError(`Unknown memory ${String(ref)}`);
    return bytes;
  }
  /** Instance-owned numeric bank, mirrored by every non-direct state write. */
  directStateBank(): NonNullable<Instance['directBank']> {
    if (this.directBank === undefined) {
      const stateNames = [...this.states.keys()].filter((name) => {
        const declaration = this.declarations.get(name) as Decl<'state'>;
        return declaration.type.kind === 'number' || declaration.type.kind === 'bool';
      });
      const frozenNames = Object.freeze(stateNames);
      const stateValues = stateNames.map((name) => this.states.get(name));
      const states = new Map(stateNames.map((name, index) => [name, index]));
      this.states.bindDirectBank(frozenNames, states, stateValues);
      this.directBank = {
        stateNames: frozenNames,
        stateSlots: Object.freeze(stateNames.map((name) => this.stateResources.get(name)!)),
        states,
        stateValues,
      };
    }
    return this.directBank;
  }
  /** Direct scalar writes are already in the numeric bank. Commit the mirror and version. */
  commitDirectStates(dirty: number[] | Int32Array): boolean {
    const { stateSlots } = this.directBank!;
    const states = this.states;
    const board = this.board;
    let wrote = false;
    let fastBumps = 0;
    for (let word = 0; word < dirty.length; word++) {
      let bits = dirty[word]!;
      if (bits === 0) continue;
      dirty[word] = 0;
      wrote = true;
      states.markDirectDirty(word, bits);
      const base = word << 5;
      while (bits !== 0) {
        const index = base + 31 - Math.clz32(bits & -bits);
        const slot = stateSlots[index]!;
        if (slot.subscribers.size === 0) {
          slot.version++;
          if (slot.stateListeners !== undefined && slot.stateListeners.size > 0) {
            for (const listener of [...slot.stateListeners]) listener();
          }
          if (slot.oscillatorState || (slot.waiters !== undefined && slot.waiters.size !== 0)) {
            board.noteResourceVersion(slot);
            if (!this.isWasmBridgeTarget) board.noteDirectNonTargetBump();
          } else {
            fastBumps++;
          }
        } else board.invalidate(slot);
        bits &= bits - 1;
      }
    }
    if (fastBumps !== 0) {
      const box = board.versionEpochBox;
      if (box !== undefined) box[0]! += fastBumps;
      else for (let i = 0; i < fastBumps; i++) board.bumpVersionEpoch();
      if (!this.isWasmBridgeTarget) board.noteDirectNonTargetBump(fastBumps);
    }
    return wrote;
  }
  private writeState(name: string, value: unknown, slot: ResourceSlot): void {
    const captured = snapshot(value);
    if (slot.oscillatorState) this.board.wakeParkedResource(slot);
    this.states.set(name, captured);
    this.board.invalidate(slot);
  }
  private stateSlot(name: string): ResourceSlot {
    let slot = this.stateSlots.get(name);
    if (slot === undefined) {
      if (!this.states.has(name)) throw new TypeError(`Unknown state ${name}`);
      slot = this.stateResources.get(name)!;
      this.stateSlots.set(name, slot);
    }
    return slot;
  }
  memoryPlan(ref: unknown): {
    name: string;
    bytes: Uint8Array;
    view: DataView;
    slot: ResourceSlot;
  } {
    const name = typeof ref === 'string' ? ref : String(ref);
    let plan = this.memoryPlans.get(name);
    if (plan === undefined) {
      const bytes = this.memories.get(name);
      if (!bytes) throw new TypeError(`Unknown memory ${name}`);
      plan = {
        name,
        bytes,
        view: this.memoryViews.get(name)!,
        slot: this.memoryResources.get(name)!,
      };
      this.memoryPlans.set(name, plan);
    }
    return plan;
  }
  codeVersion(name: string): number {
    return this.codeVersionBoxes.get(name)?.value ?? 0;
  }
  codeVersionBox(name: string): { readonly value: number } {
    return this.mutableCodeVersionBox(name);
  }
  mutableCodeVersionBox(name: string): { value: number } {
    let box = this.codeVersionBoxes.get(name);
    if (box === undefined) {
      box = { value: 0 };
      this.codeVersionBoxes.set(name, box);
    }
    return box;
  }
  private intersectsCodeRegion(
    regionSize: number,
    offset: number | undefined,
    size: number | undefined,
  ): boolean {
    if (offset === undefined || size === undefined) return true;
    return offset < regionSize && offset + size > 0;
  }
  private addMetadataChange(state: JitMetadataRegion, change: JitCodeChange): void {
    const pending = state.pending;
    let end = change.offset + change.length;
    let start = change.offset;
    for (let index = 0; index < pending.length;) {
      const current = pending[index]!;
      const currentEnd = current.offset + current.length;
      if (change.offset <= currentEnd && current.offset <= end) {
        start = Math.min(start, current.offset);
        end = Math.max(end, currentEnd);
        pending.splice(index, 1);
      } else index++;
    }
    pending.push({ memory: change.memory, offset: start, length: end - start });
  }
  private markMetadataChanged(
    jit: Jit,
    name: string,
    offset: number | undefined,
    size: number | undefined,
  ): void {
    if (!jit.metadata) return;
    for (const state of jit.metadata.regions.values()) {
      const region = state.region;
      if (region.memory !== name) continue;
      // The first successful callback receives the whole region; no pending range is
      // needed before that (and none is available to merge into).
      if (state.appliedVersion === -1) continue;
      if (name === jit.options.code) {
        // Primary aliases may jump to each other in one direct program. Every primary
        // alias is revalidated before a direct build, even if the write did not intersect
        // that alias's logical window; changes still carry only the actual write range.
        state.dirty = true;
      }
      if (!this.intersectsCodeRegion(region.size, offset, size)) continue;
      state.dirty = true;
      const start = offset === undefined ? 0 : Math.max(0, offset);
      const end = offset === undefined ? region.size : Math.min(region.size, offset + (size ?? 0));
      if (end > start)
        this.addMetadataChange(state, { memory: name, offset: start, length: end - start });
    }
  }
  memoryChanged(name: string, offset?: number, size?: number): void {
    this.memoryChangedSlot(name, this.memoryPlan(name).slot, offset, size);
  }
  private memoryChangedPlan(
    plan: { name: string; slot: ResourceSlot },
    offset?: number,
    size?: number,
  ): void {
    this.memoryChangedSlot(plan.name, plan.slot, offset, size);
  }
  private memoryChangedSlot(
    name: string,
    slot: ResourceSlot,
    offset?: number,
    size?: number,
  ): void {
    const bindings = this.codeMemories.get(name);
    this.memoryChangedDirect(
      name,
      slot,
      offset,
      size,
      bindings,
      bindings === undefined ? undefined : this.mutableCodeVersionBox(name),
    );
  }
  memoryChangedSlotDirect(name: string, slot: ResourceSlot): void {
    const bindings = this.codeMemories.get(name);
    this.memoryChangedDirect(
      name,
      slot,
      undefined,
      undefined,
      bindings,
      bindings === undefined ? undefined : this.mutableCodeVersionBox(name),
    );
  }
  memoryChangedDirect(
    name: string,
    slot: ResourceSlot,
    offset: number | undefined,
    size: number | undefined,
    bindings: readonly { readonly jit: Jit; readonly size: number }[] | undefined,
    versionBox: { value: number } | undefined,
  ): boolean {
    if (this.cpuRuntime !== undefined) {
      this.cpuRuntime.onMemoryChanged(name, offset, size);
    }
    if (
      slot.subscribers.size === 0 &&
      (slot.waiters === undefined || slot.waiters.size === 0) &&
      !slot.oscillatorState
    ) {
      slot.version++;
      this.board.bumpVersionEpoch();
      if (bindings === undefined) {
        if (!this.isWasmBridgeTarget) this.board.noteDirectNonTargetBump();
        return false;
      }
    } else {
      this.board.invalidate(slot);
      if (bindings === undefined) return false;
    }
    // Bump once for live code before invalidating registrations in attachment order.
    let codeInvalidated = false;
    for (let index = 0; index < bindings.length; index++) {
      const binding = bindings[index]!;
      if (binding.jit.active && this.intersectsCodeRegion(binding.size, offset, size)) {
        const box = versionBox ?? this.mutableCodeVersionBox(name);
        box.value++;
        break;
      }
    }
    for (let index = 0; index < bindings.length; index++) {
      const binding = bindings[index]!;
      if (!this.intersectsCodeRegion(binding.size, offset, size)) continue;
      const { jit } = binding;
      this.markMetadataChanged(jit, name, offset, size);
      if (jit.options.code === name) {
        // Primary code keeps the exact legacy invalidation and active-instruction contract.
        jit.cache.clear();
        jit.cacheMemories.clear();
        jit.hasInstructionBatch = false;
        jit.hasSecondaryCodeCache = false;
        jit.revision++;
        // Promotion counts and routes belong to the replaced code generation.
        clearPromotions(jit);
        // Bodies in the shared compiler cache were emitted from the replaced bytes.
        invalidateDirect(jit, true);
        codeInvalidated = true;
      } else if (jit.cacheMemories.has(name)) {
        // Additional regions are conservatively invalidated as a whole. Direct admission
        // only covers the primary memory today; a future admitted entry from here still
        // invalidates the session instead of leaving a route over replaced bytes.
        for (const [pc, instruction] of jit.cache)
          if (instruction.codeRegion?.memory === name) jit.cache.delete(pc);
        jit.cacheMemories.delete(name);
        let hasSecondary = false;
        for (const cachedMem of jit.cacheMemories) {
          if (cachedMem !== jit.options.code) {
            hasSecondary = true;
            break;
          }
        }
        jit.hasSecondaryCodeCache = hasSecondary;
        if (jit.directMemories.has(name)) invalidateDirect(jit, false);
        jit.directMemories.delete(name);
        codeInvalidated = true;
      }
    }
    return codeInvalidated;
  }
  /**
   * Handles for the fixed names a resumable process body uses. They live on the instance,
   * so a shared program text binds each instance (and each process frame) separately, and
   * every read still resolves the current sample or state value.
   */
  private bindResources(specs: readonly (readonly [string, string])[]): readonly ResourceHandle[] {
    const handles = new Array<ResourceHandle>(specs.length);
    for (let index = 0; index < specs.length; index++) {
      const spec = specs[index]!;
      if (spec[0] === 'const' || spec[0] === 'property') {
        handles[index] = EMPTY_HANDLE;
        continue;
      }
      const key = `${spec[0]}\0${spec[1]}`;
      let handle = this.resourceHandles.get(key);
      if (handle === undefined) {
        handle = this.resourceHandle(spec[0], spec[1]);
        this.resourceHandles.set(key, handle);
      }
      handles[index] = handle;
    }
    return handles;
  }
  private bindDirectResources(
    specs: readonly (readonly [string, string])[],
  ): DirectResumableResources {
    const bank = this.directStateBank();
    const stateIndices = new Int32Array(specs.length).fill(-1);
    const stateSlots = new Array<ResourceSlot | undefined>(specs.length);
    const pins = new Array<ElectricalPin | undefined>(specs.length);
    const pinSlots = new Int32Array(specs.length).fill(-1);
    const memoryBytes = new Array<Uint8Array | undefined>(specs.length);
    const memoryViews = new Array<DataView | undefined>(specs.length);
    const memoryLengths = new Int32Array(specs.length);
    const memorySlots = new Array<ResourceSlot | undefined>(specs.length);
    const memoryCodeMask = new Uint8Array(specs.length);
    const memoryNames = new Array<string>(specs.length);
    const constants = new Array<unknown>(specs.length);
    const constantMask = new Uint8Array(specs.length);
    let hasMemory = false;
    const board = this.board;
    for (let index = 0; index < specs.length; index++) {
      const [kind, name] = specs[index]!;
      if (kind === 'state') {
        const declaration = this.declarations.get(name);
        if (
          declaration?.kind === 'state' &&
          (declaration.type.kind === 'number' || declaration.type.kind === 'bool')
        ) {
          const stateIndex = bank.states.get(name);
          const slot = this.stateResources.get(name)!;
          if (stateIndex !== undefined && !slot.oscillatorState) {
            stateIndices[index] = stateIndex;
            stateSlots[index] = slot;
          }
        }
      } else if (kind === 'pin') {
        const pin = this.pins.get(name);
        if (pin !== undefined) {
          pins[index] = pin;
          pinSlots[index] = board.electricalSlot(pin);
        }
      } else if (kind === 'memory' && this.memories.has(name)) {
        const plan = this.memoryPlan(name);
        memoryBytes[index] = plan.bytes;
        memoryViews[index] = plan.view;
        memoryLengths[index] = plan.bytes.length;
        memorySlots[index] = plan.slot;
        memoryCodeMask[index] =
          this.codeMemories.has(name) || this.cpuRuntime?.hasExecutableMemory(name) === true
            ? 1
            : 0;
        memoryNames[index] = name;
        hasMemory = true;
      } else if (kind === 'const' || kind === 'property') {
        if (this.declarations.get(name)?.kind === kind) {
          try {
            const val = this.read(kind, name);
            if (
              val === null ||
              typeof val === 'number' ||
              typeof val === 'boolean' ||
              typeof val === 'string'
            ) {
              constants[index] = val;
              constantMask[index] = 1;
            }
          } catch {
            // Preserve lazy evaluation semantics when creation-time read fails.
          }
        }
      }
    }
    if (hasMemory) {
      this.directMemoryMasks.push({ names: memoryNames, mask: memoryCodeMask });
    }
    const states = this.states;
    const dirty = states.directDirty();
    return Object.freeze({
      states: bank.stateValues,
      stateIndices,
      stateSlots,
      stateDirty: dirty.mask,
      stateDirtyPending: dirty.pending,
      ...(board.versionEpochBox !== undefined ? { versionEpoch: board.versionEpochBox } : {}),
      markStateDirty: (word: number, bit: number) => states.markDirectDirty(word, bit),
      bumpVersionEpoch: () => board.bumpVersionEpoch(),
      pins,
      pinSlots,
      deferred: board.deferredSampleMask,
      dead: board.deadElectricalSlots,
      ...(board.deferredElectricalCountBox !== undefined
        ? { deferredCount: board.deferredElectricalCountBox }
        : {}),
      markPin: board.markPin,
      memoryBytes,
      memoryViews,
      memoryLengths,
      memorySlots,
      memoryCodeMask,
      constants,
      constantMask,
    });
  }
  /**
   * Each method repeats the generic host operation exactly: dependency slots are still
   * recorded, state writes still snapshot, and memory stores still run the code-memory
   * invalidation that clears JIT caches. Every resource a declaration already provides is
   * resolved here, at bind time; a name that does not exist yet keeps resolving lazily so
   * it still fails at its first real use, not while binding.
   */
  private resourceHandle(kind: string, name: string): ResourceHandle {
    if (kind === 'pin') {
      let pin = this.pins.get(name);
      let slot = pin === undefined ? -1 : this.board.electricalSlot(pin);
      let sample = pin === undefined ? undefined : this.sampleResources.get(name)!;
      // One-entry cache for the constant resistance a body repeats on every execution.
      let lastResistance: unknown;
      let lastIntent: readonly ResistorBranch[] | undefined;
      const deferredMask = this.board.deferredSampleMask;
      const depStack = this.dependencyStack;
      const board = this.board;
      const resistorFn = (resistance: unknown): unknown => {
        if (lastIntent !== undefined && resistance === lastResistance) return lastIntent;
        const r = electricalNumber(resistance);
        if (r < 0.001 || r > 1e9)
          throw new ElectricalParameterError('Resistance outside [0.001, 1e9]');
        const intent = this.resistorIntent(name, r);
        lastResistance = resistance;
        lastIntent = intent;
        return intent;
      };
      if (pin !== undefined) {
        const boundPin = pin;
        const boundSlot = slot;
        const boundSample = sample!;
        return Object.freeze({
          sample: () => {
            if (
              deferredMask[boundSlot] !== 0 ||
              board.parkedPinMask[boundSlot] !== 0 ||
              board.deadElectricalSlots[boundSlot] !== 0
            )
              return this.readSample(name);
            if (depStack.length !== 0)
              depStack[depStack.length - 1]!.set(boundSample, boundSample.version);
            return boundPin.sample;
          },
          intent: (value: unknown) => {
            if (boundPin.intent === value) return;
            if (board.hasParkedOscillators)
              board.touchPinIntent(boundSlot, value as readonly ResistorBranch[]);
            boundPin.intent = value as readonly ResistorBranch[];
            board.markElectricalDirty(boundSlot);
          },
          resistor: resistorFn,
        });
      }
      const resolve = (): ElectricalPin => {
        if (pin === undefined) {
          pin = this.pin(name);
          slot = board.electricalSlot(pin);
          sample = this.sampleResources.get(name)!;
        }
        return pin;
      };
      return Object.freeze({
        sample: () => {
          const current = resolve();
          if (
            deferredMask[slot] !== 0 ||
            board.parkedPinMask[slot] !== 0 ||
            board.deadElectricalSlots[slot] !== 0
          )
            return this.readSample(name);
          const dependencies = this.dependencies();
          if (dependencies) dependencies.set(sample!, sample!.version);
          return current.sample;
        },
        intent: (value: unknown) => {
          const current = resolve();
          if (current.intent === value) return;
          if (board.hasParkedOscillators)
            board.touchPinIntent(slot, value as readonly ResistorBranch[]);
          current.intent = value as readonly ResistorBranch[];
          board.markElectricalDirty(slot);
        },
        resistor: resistorFn,
      });
    }
    if (kind === 'state') {
      if (this.states.has(name)) {
        const slot = this.stateResources.get(name)!;
        const declaration = this.declarations.get(name) as Decl<'state'>;
        if (
          !slot.oscillatorState &&
          (declaration.type.kind === 'number' || declaration.type.kind === 'bool')
        ) {
          const bank = this.directStateBank();
          const index = bank.states.get(name)!;
          const values = bank.stateValues;
          const word = index >>> 5;
          const bit = 1 << (index & 31);
          const states = this.states;
          const depStack = this.dependencyStack;
          const board = this.board;
          return Object.freeze({
            read: () => {
              if (depStack.length !== 0) depStack[depStack.length - 1]!.set(slot, slot.version);
              return values[index];
            },
            write: (value: unknown) => {
              if (typeof value === 'object' && value !== null) {
                this.writeState(name, value, slot);
                return;
              }
              values[index] = value;
              states.markDirectDirty(word, bit);
              if (
                slot.subscribers.size === 0 &&
                (slot.waiters === undefined || slot.waiters.size === 0) &&
                (slot.stateListeners === undefined || slot.stateListeners.size === 0)
              ) {
                slot.version++;
                board.bumpVersionEpoch();
                if (!this.isWasmBridgeTarget) board.noteDirectNonTargetBump();
              } else {
                board.invalidate(slot);
              }
            },
          });
        }
        const states = this.states;
        const depStack = this.dependencyStack;
        return Object.freeze({
          read: () => {
            if (slot.oscillatorState) this.board.wakeParkedResource(slot, true);
            if (depStack.length !== 0) depStack[depStack.length - 1]!.set(slot, slot.version);
            return states.get(name);
          },
          write: (value: unknown) => {
            this.writeState(name, value, slot);
          },
        });
      }
      let slot: ResourceSlot | undefined;
      const resolve = (): ResourceSlot => (slot ??= this.stateSlot(name));
      const states = this.states;
      return Object.freeze({
        read: () => {
          const current = resolve();
          const dependencies = this.dependencies();
          if (dependencies) dependencies.set(current, current.version);
          return states.get(name);
        },
        write: (value: unknown) => {
          const current = resolve();
          this.writeState(name, value, current);
        },
      });
    }
    let plan: { name: string; bytes: Uint8Array; view: DataView; slot: ResourceSlot } | undefined =
      this.memories.has(name) ? this.memoryPlan(name) : undefined;
    if (plan !== undefined) {
      const boundPlan = plan;
      const { bytes, view, slot } = boundPlan;
      const len = bytes.length;
      const depStack = this.dependencyStack;
      const board = this.board;
      const codeMemories = this.codeMemories;
      const checkOffset = (offset: unknown, size: number): number =>
        typeof offset === 'number' && (offset | 0) === offset && offset >= 0 && offset <= len - size
          ? offset
          : range(bytes, offset, size);
      const checkStored = (value: unknown): number =>
        typeof value === 'number' && (value | 0) === value ? value : integer(value, 'stored value');
      const checkFloatStored = (value: unknown): number => {
        if (typeof value !== 'number') throw new TypeError('stored value must be a number');
        return value;
      };
      const trackRead = (): void => {
        if (depStack.length !== 0) depStack[depStack.length - 1]!.set(slot, slot.version);
      };
      const notifyWrite = (at: number, size: number): void => {
        if (
          slot.subscribers.size === 0 &&
          (slot.waiters === undefined || slot.waiters.size === 0) &&
          !codeMemories.has(name) &&
          this.cpuRuntime?.hasExecutableMemory(name) !== true
        ) {
          slot.version++;
          board.bumpVersionEpoch();
          if (!this.isWasmBridgeTarget) board.noteDirectNonTargetBump();
          return;
        }
        this.memoryChangedSlot(name, slot, at, size);
      };
      return Object.freeze({
        load8: (offset: unknown) => {
          const at = checkOffset(offset, 1);
          trackRead();
          return bytes[at]!;
        },
        load16le: (offset: unknown) => {
          const at = checkOffset(offset, 2);
          trackRead();
          return view.getUint16(at, true);
        },
        load16be: (offset: unknown) => {
          const at = checkOffset(offset, 2);
          trackRead();
          return view.getUint16(at, false);
        },
        load32le: (offset: unknown) => {
          const at = checkOffset(offset, 4);
          trackRead();
          return view.getUint32(at, true);
        },
        load32be: (offset: unknown) => {
          const at = checkOffset(offset, 4);
          trackRead();
          return view.getUint32(at, false);
        },
        loadF32le: (offset: unknown) => {
          const at = checkOffset(offset, 4);
          trackRead();
          return view.getFloat32(at, true);
        },
        loadF64le: (offset: unknown) => {
          const at = checkOffset(offset, 8);
          trackRead();
          return view.getFloat64(at, true);
        },
        store8: (offset: unknown, value: unknown) => {
          const at = checkOffset(offset, 1);
          bytes[at] = checkStored(value);
          notifyWrite(at, 1);
        },
        store16le: (offset: unknown, value: unknown) => {
          const at = checkOffset(offset, 2);
          view.setUint16(at, checkStored(value), true);
          notifyWrite(at, 2);
        },
        store16be: (offset: unknown, value: unknown) => {
          const at = checkOffset(offset, 2);
          view.setUint16(at, checkStored(value), false);
          notifyWrite(at, 2);
        },
        store32le: (offset: unknown, value: unknown) => {
          const at = checkOffset(offset, 4);
          view.setUint32(at, checkStored(value), true);
          notifyWrite(at, 4);
        },
        store32be: (offset: unknown, value: unknown) => {
          const at = checkOffset(offset, 4);
          view.setUint32(at, checkStored(value), false);
          notifyWrite(at, 4);
        },
        storeF32le: (offset: unknown, value: unknown) => {
          const at = checkOffset(offset, 4);
          writeFloat32Le(view, at, checkFloatStored(value));
          notifyWrite(at, 4);
        },
        storeF64le: (offset: unknown, value: unknown) => {
          const at = checkOffset(offset, 8);
          writeFloat64Le(view, at, checkFloatStored(value));
          notifyWrite(at, 8);
        },
        length: () => len,
        copy: (offset: unknown, length: unknown) => {
          trackRead();
          const at = range(bytes, offset, length);
          return bytes.slice(at, at + Number(length));
        },
      });
    }
    const resolve = (): NonNullable<typeof plan> => (plan ??= this.memoryPlan(name));
    const read = (size: number, little: boolean, offset: unknown): number => {
      const current = resolve();
      const at = range(current.bytes, offset, size);
      const dependencies = this.dependencies();
      if (dependencies) dependencies.set(current.slot, current.slot.version);
      return size === 1
        ? current.bytes[at]!
        : size === 2
          ? current.view.getUint16(at, little)
          : current.view.getUint32(at, little);
    };
    const write = (size: number, little: boolean, offset: unknown, value: unknown): void => {
      const current = resolve();
      const at = range(current.bytes, offset, size);
      const n = integer(value, 'stored value');
      if (size === 1) current.bytes[at] = n;
      else if (size === 2) current.view.setUint16(at, n, little);
      else current.view.setUint32(at, n, little);
      this.memoryChangedSlot(name, current.slot, at, size);
    };
    const readFloat = (size: 4 | 8, offset: unknown): number => {
      const current = resolve();
      const at = range(current.bytes, offset, size);
      const dependencies = this.dependencies();
      if (dependencies) dependencies.set(current.slot, current.slot.version);
      return size === 4 ? current.view.getFloat32(at, true) : current.view.getFloat64(at, true);
    };
    const writeFloat = (size: 4 | 8, offset: unknown, value: unknown): void => {
      const current = resolve();
      const at = range(current.bytes, offset, size);
      if (typeof value !== 'number') throw new TypeError('stored value must be a number');
      if (size === 4) writeFloat32Le(current.view, at, value);
      else writeFloat64Le(current.view, at, value);
      this.memoryChangedSlot(name, current.slot, at, size);
    };
    return Object.freeze({
      load8: (offset: unknown) => read(1, false, offset),
      load16le: (offset: unknown) => read(2, true, offset),
      load16be: (offset: unknown) => read(2, false, offset),
      load32le: (offset: unknown) => read(4, true, offset),
      load32be: (offset: unknown) => read(4, false, offset),
      loadF32le: (offset: unknown) => readFloat(4, offset),
      loadF64le: (offset: unknown) => readFloat(8, offset),
      store8: (offset: unknown, value: unknown) => write(1, false, offset, value),
      store16le: (offset: unknown, value: unknown) => write(2, true, offset, value),
      store16be: (offset: unknown, value: unknown) => write(2, false, offset, value),
      store32le: (offset: unknown, value: unknown) => write(4, true, offset, value),
      store32be: (offset: unknown, value: unknown) => write(4, false, offset, value),
      storeF32le: (offset: unknown, value: unknown) => writeFloat(4, offset, value),
      storeF64le: (offset: unknown, value: unknown) => writeFloat(8, offset, value),
      length: () => this.memory(name).length,
      copy: (offset: unknown, length: unknown) => {
        this.track(this.memoryResources, name);
        const bytes = this.memory(name),
          at = range(bytes, offset, length);
        return bytes.slice(at, at + Number(length));
      },
    });
  }
  prepare(): void {
    for (const declaration of this.entry.model.declarations)
      if (declaration.kind === 'pin')
        this.pins.set(declaration.name, {
          id: `${this.id}\0${declaration.name}`,
          instance: this.id,
          name: declaration.name,
          intent: [],
          sample: { voltage: null, level: 'unknown', status: 'floating' },
        });
    for (const declaration of this.entry.model.declarations) {
      switch (declaration.kind) {
        case 'property':
        case 'const':
          this.read(declaration.kind, declaration.name);
          break;
        case 'state':
          this.states.set(declaration.name, snapshot(computation(declaration.initial, this.host)));
          break;
        case 'memory': {
          const length = nonnegative(computation(declaration.length, this.host), 'memory length');
          this.memorySizes.set(declaration.name, length);
          break;
        }
        case 'pin': {
          const pin = this.pins.get(declaration.name)!;
          if (declaration.low && declaration.high) {
            const low = electricalNumber(computation(declaration.low, this.host)),
              high = electricalNumber(computation(declaration.high, this.host));
            if (low >= high)
              throw new ElectricalParameterError('Pin thresholds must satisfy low < high');
            Object.assign(pin, { low, high });
          }
          if (declaration.initial)
            pin.intent = computation(declaration.initial, this.host) as readonly ResistorBranch[];
          break;
        }
        case 'channel': {
          const capacity = nonnegative(computation(declaration.capacity, this.host), 'capacity');
          if (capacity === 0) throw new RangeError('Capacity must be positive');
          let maxLength: number | undefined;
          if (declaration.maxLength) {
            maxLength = nonnegative(computation(declaration.maxLength, this.host), 'maxLength');
            if (maxLength === 0) throw new RangeError('maxLength must be positive');
          }
          this.channels.set(declaration.name, {
            declaration,
            capacity,
            ...(maxLength === undefined ? {} : { maxLength }),
            overflow: declaration.overflow
              ? String(computation(declaration.overflow, this.host))
              : 'drop_new',
            capture: compileValueCapturer(declaration.type, this.declarations),
            incoming: new Fifo(),
            pending: new Fifo(),
            outgoing: new Fifo(),
          });
          break;
        }
        case 'notification':
          if (declaration.direction === 'output')
            this.notificationOutputs.set(declaration.name, null);
          break;
        case 'start':
        case 'on':
          this.processes.push({
            instance: this,
            declaration,
            resumable: resumable(this, declaration.body),
            batch: undefined,
            ...(declaration.kind === 'on' ? { source: declaration.sourcePath } : {}),
            state: 'idle',
            pending: false,
          });
          break;
        case 'reaction':
          this.reactions.push({
            instance: this,
            declaration,
            previous: undefined,
            synchronousProgram: synchronousBody(this, declaration.body) ?? null,
            frame: undefined,
          });
          break;
      }
    }
    // Preserve the batch key order: output channels, then output notifications.
    for (const [name, channel] of this.channels) {
      if (channel.declaration.direction === 'input') this.batchInputs.push(channel);
      else {
        this.batchOutputs.push([name, channel]);
        this.emptyOutputs[name] = EMPTY_MESSAGES;
      }
    }
    for (const name of this.notificationOutputs.keys()) {
      this.batchNotifications.push(name);
      this.emptyOutputs[name] = null;
    }
    Object.freeze(this.emptyOutputs);
  }
  captureBatch(from: number, to: number): DeviceBatch {
    for (const channel of this.batchInputs) if (channel.incoming.length) channel.incoming.clear();
    let outputs = this.emptyOutputs;
    for (const [name, channel] of this.batchOutputs) {
      if (!channel.outgoing.length) continue;
      if (outputs === this.emptyOutputs)
        outputs = Object.assign(Object.create(null), this.emptyOutputs);
      outputs[name] = Object.freeze(
        channel.outgoing
          .drain()
          .map((message) =>
            Object.freeze({ time: message.time, value: externalValue(message.value) }),
          ),
      );
    }
    for (const name of this.batchNotifications) {
      const notified = this.notificationOutputs.get(name)!;
      if (notified === null) continue;
      if (outputs === this.emptyOutputs)
        outputs = Object.assign(Object.create(null), this.emptyOutputs);
      outputs[name] = Object.freeze({ time: notified });
      this.notificationOutputs.set(name, null);
    }
    return Object.freeze({
      from,
      to,
      outputs: outputs === this.emptyOutputs ? outputs : Object.freeze(outputs),
    });
  }
  assertCreation(): void {
    for (const declaration of this.entry.model.declarations) {
      if (declaration.kind !== 'assert') continue;
      const step = body(declaration.body)(this.host).next();
      if (!step.done) throw new TypeError('Creation assertion suspended');
    }
  }
  allocate(): void {
    for (const [name, length] of this.memorySizes) {
      const bytes = new Uint8Array(length);
      this.memories.set(name, bytes);
      this.memoryViews.set(name, new DataView(bytes.buffer));
    }
    this.memorySizes.clear();
  }
  assertCallAllowed(): void {
    this.board.assertCallAllowed(this);
  }
  inputs(): Record<string, unknown> {
    const result: Record<string, unknown> = Object.create(null);
    for (const declaration of this.entry.model.declarations) {
      if (declaration.kind === 'channel' && declaration.direction === 'input')
        result[declaration.name] = Object.freeze({
          send: (value: unknown) => {
            this.assertCallAllowed();
            this.send(declaration.name, value, true);
          },
        });
      if (declaration.kind === 'notification' && declaration.direction === 'input')
        result[declaration.name] = Object.freeze({
          notify: () => {
            this.assertCallAllowed();
            this.notificationInputs.add(declaration.name);
          },
        });
    }
    return Object.freeze(result);
  }
  publicMemory(): Record<string, unknown> {
    const result: Record<string, unknown> = Object.create(null);
    for (const declaration of this.entry.model.declarations)
      if (declaration.kind === 'memory' && declaration.public)
        result[declaration.name] = bytesView(
          () => this.memory(declaration.name),
          () => {
            this.board.assertAlive(this);
            if (!['idle', 'initialize', 'sync'].includes(this.board.phase))
              throw this.board.error(
                'INVALID_CALL_STATE',
                'Memory cannot be borrowed in this phase',
                this,
              );
            if (this.board.phase === 'initialize' && this.board.current !== this)
              throw this.board.error('INVALID_CALL_STATE', 'Another factory is initializing', this);
          },
        );
    return Object.freeze(result);
  }
  send(
    name: string,
    value: unknown,
    input: boolean,
    at = this.cpuRuntime?.resolveCanonicalSendTimePs() ?? this.board.time,
  ): void {
    const channel = this.channels.get(name);
    if (!channel || channel.declaration.direction !== (input ? 'input' : 'output'))
      throw new TypeError(`Unknown channel ${name}`);
    const captured = channel.capture(value);
    if (channel.maxLength !== undefined && (captured as Uint8Array).length > channel.maxLength)
      throw new RangeError('Message exceeds maxLength');
    const queue = input ? channel.pending : channel.outgoing;
    if (queue.length === channel.capacity) {
      if (channel.overflow === 'drop_new') return;
      if (channel.overflow === 'error') {
        const error = this.board.error('CHANNEL_OVERFLOW', `Channel ${name} overflow`, this);
        this.board.fault(error);
        throw error;
      }
      queue.shift();
    }
    queue.push({ time: at, value: captured });
  }
  private bindingObject(
    value: unknown,
    fields: readonly string[],
    message: string,
  ): Record<string, unknown> {
    try {
      dataObject(value, fields);
    } catch {
      throw this.board.error('INVALID_BINDING', message, this);
    }
    return value as Record<string, unknown>;
  }
  private captureDirectTiming(
    value: unknown,
    functions?: ReadonlyMap<string, Decl<'function'>>,
  ): NonNullable<JitOptions['directTiming']> {
    const input = this.bindingObject(value, ['service', 'blocked'], 'Invalid directTiming');
    let service: { readonly elapsed: string; readonly deadline: string } | undefined;
    if (Object.hasOwn(input, 'service')) {
      const raw = this.bindingObject(
        input.service,
        ['elapsed', 'deadline'],
        'Invalid directTiming service',
      );
      if (!Object.hasOwn(raw, 'elapsed') || !Object.hasOwn(raw, 'deadline'))
        throw this.board.error('INVALID_BINDING', 'directTiming service is incomplete', this);
      const elapsed = raw.elapsed;
      const deadline = raw.deadline;
      if (
        typeof elapsed !== 'string' ||
        elapsed.length === 0 ||
        typeof deadline !== 'string' ||
        deadline.length === 0
      )
        throw this.board.error('INVALID_BINDING', 'Invalid directTiming service states', this);
      for (const name of [elapsed, deadline]) {
        const declaration = this.declarations.get(name);
        if (declaration?.kind !== 'state' || declaration.type.kind !== 'number')
          throw this.board.error(
            'INVALID_BINDING',
            'directTiming service must name number states',
            this,
          );
      }
      service = Object.freeze({ elapsed, deadline });
    }
    if (Object.hasOwn(input, 'blocked') && service === undefined)
      throw this.board.error('INVALID_BINDING', 'directTiming blocked requires service', this);
    let blocked: string | undefined;
    if (Object.hasOwn(input, 'blocked')) {
      const name = input.blocked;
      if (typeof name !== 'string' || name.length === 0)
        throw this.board.error('INVALID_BINDING', 'Invalid directTiming blocked function', this);
      const declaration = functions?.get(name) ?? this.declarations.get(name);
      if (
        declaration?.kind !== 'function' ||
        declaration.pure !== true ||
        declaration.params.length !== 0 ||
        declaration.returns?.kind !== 'bool'
      )
        throw this.board.error('INVALID_BINDING', 'Invalid directTiming blocked function', this);
      blocked = name;
    }
    return Object.freeze({
      ...(service === undefined ? {} : { service }),
      ...(blocked === undefined ? {} : { blocked }),
    });
  }
  private captureTranslationIdentity(
    value: unknown,
  ): NonNullable<JitOptions['translationIdentity']> {
    const input = this.bindingObject(
      value,
      ['abi', 'configuration'],
      'Invalid translationIdentity',
    );
    if (
      !Object.hasOwn(input, 'abi') ||
      !Object.hasOwn(input, 'configuration') ||
      typeof input.abi !== 'string' ||
      input.abi.length === 0 ||
      typeof input.configuration !== 'string' ||
      input.configuration.length === 0
    )
      throw this.board.error('INVALID_BINDING', 'Invalid translationIdentity', this);
    return Object.freeze({ abi: input.abi, configuration: input.configuration });
  }
  private captureDirectTier(value: unknown): NonNullable<JitOptions['directTier']> {
    const input = this.bindingObject(value, ['promoteAfter'], 'Invalid directTier');
    if (
      !Object.hasOwn(input, 'promoteAfter') ||
      !Number.isSafeInteger(input.promoteAfter) ||
      (input.promoteAfter as number) <= 0
    )
      throw this.board.error('INVALID_BINDING', 'Invalid directTier promoteAfter', this);
    return Object.freeze({ promoteAfter: input.promoteAfter as number });
  }
  private captureCodeRegions(options: JitOptions): {
    readonly all: readonly JitCodeRegion[];
    readonly additional: readonly JitCodeRegion[];
  } {
    const primaryMemory = this.memories.get(options.code)!;
    const primary = Object.freeze({
      memory: options.code,
      base: 0,
      size: primaryMemory.length,
    });
    const additional: JitCodeRegion[] = [];
    if (Object.hasOwn(options, 'codeRegions')) {
      if (!Array.isArray(options.codeRegions)) throw new TypeError('codeRegions must be an array');
      for (const item of options.codeRegions) {
        dataObject(item, ['memory', 'base', 'size']);
        const memory = identity(item.memory);
        const base = nonnegative(item.base, 'code region base');
        const size = nonnegative(item.size, 'code region size');
        if (size === 0) throw new RangeError('Code region size must be positive');
        const length = this.memories.get(memory)?.length;
        if (length === undefined)
          throw this.board.error('INVALID_BINDING', 'Unknown code region memory', this);
        if (size > length)
          throw this.board.error('INVALID_BINDING', 'Code region exceeds memory', this);
        if (base > Number.MAX_SAFE_INTEGER - size)
          throw this.board.error(
            'INVALID_BINDING',
            'Code region range is not a safe integer',
            this,
          );
        const region = Object.freeze({ memory, base, size });
        for (const existing of [primary, ...additional]) {
          if (
            region.base < existing.base + existing.size &&
            existing.base < region.base + region.size
          )
            throw this.board.error('INVALID_BINDING', 'Code regions overlap', this);
        }
        additional.push(region);
      }
    }
    return {
      all: Object.freeze([primary, ...additional]),
      additional: Object.freeze(additional),
    };
  }
  private capturePolling(items: unknown, region?: JitCodeRegion): Map<number, JitPollingBinding> {
    const polling = new Map<number, JitPollingBinding>();
    if (!Array.isArray(items)) throw new TypeError('polling must be an array');
    for (const item of items) {
      dataObject(item, ['pc', 'predicate', 'consume', 'wait']);
      const pc = finite(item.pc, 'polling pc');
      if (region !== undefined && (pc < region.base || pc >= region.base + region.size))
        throw this.board.error('INVALID_BINDING', 'Polling pc is outside its code region', this);
      const predicate = identity(item.predicate);
      const declaration = this.declarations.get(predicate);
      if (
        polling.has(pc) ||
        declaration?.kind !== 'function' ||
        !declaration.pure ||
        declaration.params.length ||
        declaration.returns?.kind !== 'bool'
      )
        throw this.board.error('INVALID_BINDING', 'Invalid polling declaration', this);
      let consume: string | undefined;
      if (Object.hasOwn(item, 'consume')) {
        consume = identity(item.consume);
        const fn = this.declarations.get(consume);
        if (fn?.kind !== 'function' || fn.params.length !== 0 || fn.returns !== undefined)
          throw this.board.error('INVALID_BINDING', 'Invalid polling consume function', this);
      }
      let wait: JitPollingBinding['wait'];
      if (Object.hasOwn(item, 'wait')) {
        dataObject(item.wait, ['delay', 'advance', 'checkpoints']);
        const delay = identity(item.wait.delay);
        const advance = identity(item.wait.advance);
        const delayFn = this.declarations.get(delay);
        const advanceFn = this.declarations.get(advance);
        if (
          delayFn?.kind !== 'function' ||
          !delayFn.pure ||
          delayFn.params.length !== 0 ||
          delayFn.returns?.kind !== 'number' ||
          advanceFn?.kind !== 'function' ||
          advanceFn.params.length !== 1 ||
          advanceFn.params[0]!.type.kind !== 'number' ||
          advanceFn.returns !== undefined
        )
          throw this.board.error('INVALID_BINDING', 'Invalid polling wait functions', this);
        const raw = item.wait.checkpoints;
        let checkpoints: readonly JitPollingCheckpoint[] | undefined;
        if (Object.hasOwn(item.wait, 'checkpoints')) {
          if (!Array.isArray(raw) || raw.length === 0)
            throw this.board.error('INVALID_BINDING', 'Invalid polling checkpoints', this);
          let previous = -1;
          checkpoints = Object.freeze(
            Array.from(raw, (checkpoint) => {
              dataObject(checkpoint, ['at', 'nextPc', 'resumePc', 'call']);
              const at = time(checkpoint.at);
              if (at <= previous || (previous === -1 && at !== 0))
                throw this.board.error('INVALID_BINDING', 'Invalid polling checkpoint order', this);
              previous = at;
              const nextPc = finite(checkpoint.nextPc, 'polling next pc');
              const position = {
                at,
                nextPc,
                ...(Object.hasOwn(checkpoint, 'resumePc')
                  ? { resumePc: finite(checkpoint.resumePc, 'polling resume pc') }
                  : {}),
              };
              if (!Object.hasOwn(checkpoint, 'call')) {
                if (position.resumePc !== undefined)
                  throw this.board.error(
                    'INVALID_BINDING',
                    'Polling resume pc requires a call',
                    this,
                  );
                return Object.freeze(position);
              }
              const call = identity(checkpoint.call);
              const fn = this.declarations.get(call);
              if (fn?.kind !== 'function' || fn.params.length !== 0 || fn.returns !== undefined)
                throw this.board.error(
                  'INVALID_BINDING',
                  'Invalid polling checkpoint function',
                  this,
                );
              return Object.freeze({ ...position, call });
            }),
          );
        }
        wait = Object.freeze({
          delay,
          advance,
          ...(checkpoints === undefined ? {} : { checkpoints }),
        });
      }
      polling.set(
        pc,
        Object.freeze({
          predicate,
          ...(consume === undefined ? {} : { consume }),
          ...(wait === undefined ? {} : { wait }),
        }),
      );
    }
    return polling;
  }
  private captureMetadataDelays(value: unknown, region: JitCodeRegion): Map<number, JitDelay> {
    if (!(value instanceof Map)) throw new TypeError('codeMetadata delays must be a Map');
    const delays = new Map<number, JitDelay>();
    for (const [key, item] of value) {
      const pc = finite(key, 'delay pc');
      if (pc < region.base || pc >= region.base + region.size)
        throw this.board.error('INVALID_BINDING', 'Delay pc is outside its code region', this);
      dataObject(item, ['counter', 'cycles', 'pending']);
      const counter = identity(item.counter);
      const cycles = integer(item.cycles, 'delay cycles');
      if (cycles <= 0) throw new RangeError('Delay cycles must be positive');
      let pending:
        | {
            readonly state: string;
            readonly period: string;
            readonly active: string;
          }
        | undefined;
      if (Object.hasOwn(item, 'pending')) {
        dataObject(item.pending, ['state', 'period', 'active']);
        pending = Object.freeze({
          state: identity(item.pending.state),
          period: identity(item.pending.period),
          active: identity(item.pending.active),
        });
      }
      delays.set(pc, Object.freeze({ counter, cycles, ...(pending ? { pending } : {}) }));
    }
    return delays;
  }
  /** Validate and copy provider output; caller applies it atomically. */
  captureCodeMetadata(
    region: JitCodeRegion,
    value: unknown,
  ): {
    readonly polling: Map<number, JitPollingBinding>;
    readonly delays: Map<number, JitDelay>;
  } {
    dataObject(value, ['polling', 'delays']);
    if (!Object.hasOwn(value, 'polling') || !Object.hasOwn(value, 'delays'))
      throw new TypeError('codeMetadata must contain polling and delays');
    return {
      polling: this.capturePolling(value.polling, region),
      delays: this.captureMetadataDelays(value.delays, region),
    };
  }
  attach(options: JitOptions): JitRegistration {
    this.assertCallAllowed();
    if (this.board.phase !== 'initialize' || this.board.current !== this)
      throw this.board.error('INVALID_CALL_STATE', 'attachJit is initialization-only', this);
    dataObject(options, [
      'entry',
      'code',
      'codeRegions',
      'codeMetadata',
      'pc',
      'functions',
      'functionGroups',
      'beforeInstruction',
      'polling',
      'delays',
      'directTiming',
      'shareDirectBodies',
      'shareDirectArtifacts',
      'translationIdentity',
      'directTier',
      'debug',
      'translate',
    ]);
    identity(options.entry);
    identity(options.code);
    identity(options.pc);
    if (this.jits.some((jit) => jit.active && jit.options.entry === options.entry))
      throw this.board.error('INVALID_BINDING', 'Duplicate JIT entry', this);
    if (
      !this.memories.has(options.code) ||
      this.declarations.get(options.pc)?.kind !== 'state' ||
      (this.declarations.get(options.pc) as Decl<'state'>).type.kind !== 'number' ||
      typeof options.translate !== 'function'
    )
      throw this.board.error('INVALID_BINDING', 'Invalid JIT binding', this);
    if (Object.hasOwn(options, 'debug')) {
      dataObject(options.debug, ['isGuestPc']);
      if (
        Object.hasOwn(options.debug!, 'isGuestPc') &&
        typeof options.debug!.isGuestPc !== 'function'
      )
        throw new TypeError('debug.isGuestPc must be a function');
    }
    const codeRegions = this.captureCodeRegions(options);
    if (Object.hasOwn(options, 'codeMetadata')) {
      if (typeof options.codeMetadata !== 'function')
        throw this.board.error('INVALID_BINDING', 'Invalid codeMetadata provider', this);
      if (Object.hasOwn(options, 'polling') || Object.hasOwn(options, 'delays'))
        throw this.board.error(
          'INVALID_BINDING',
          'codeMetadata is mutually exclusive with static polling/delays',
          this,
        );
    }
    if (options.beforeInstruction !== undefined) {
      dataObject(options.beforeInstruction, ['when', 'call']);
      const condition = this.declarations.get(options.beforeInstruction.when),
        fn = this.declarations.get(options.beforeInstruction.call);
      if (
        !condition ||
        !['state', 'derived'].includes(condition.kind) ||
        !('type' in condition) ||
        condition.type.kind !== 'bool' ||
        fn?.kind !== 'function' ||
        fn.params.length ||
        fn.returns
      )
        throw this.board.error('INVALID_BINDING', 'Invalid instruction hook', this);
    } else if (Object.hasOwn(options, 'beforeInstruction'))
      throw new TypeError('Invalid beforeInstruction');
    const polling = Object.hasOwn(options, 'polling')
      ? this.capturePolling(options.polling)
      : new Map<number, JitPollingBinding>();
    if (Object.hasOwn(options, 'delays') && !(options.delays instanceof Map))
      throw new TypeError('delays must be a Map');
    if (
      Object.hasOwn(options, 'shareDirectBodies') &&
      typeof options.shareDirectBodies !== 'boolean'
    )
      throw new TypeError('shareDirectBodies must be a boolean');
    if (
      Object.hasOwn(options, 'shareDirectArtifacts') &&
      typeof options.shareDirectArtifacts !== 'boolean'
    )
      throw new TypeError('shareDirectArtifacts must be a boolean');
    const metadata = Object.hasOwn(options, 'codeMetadata')
      ? {
          regions: new Map(
            codeRegions.all.map((region) => [
              region,
              {
                region,
                appliedVersion: -1,
                dirty: false,
                pending: [] as JitCodeChange[],
                polling: new Map<number, JitPollingBinding>(),
                delays: new Map<number, JitDelay>(),
              },
            ]),
          ),
          primaryRegions: codeRegions.all.filter((region) => region.memory === options.code),
          primaryVersion: -1,
          polling: new Map<number, JitPollingBinding>(),
          delays: new Map<number, JitDelay>(),
        }
      : undefined;
    const base = this.entry.model;
    const emit = options.functions;
    if (Object.hasOwn(options, 'functions') && typeof emit !== 'function')
      throw new TypeError('functions must be a JIT function builder callback');
    const groups = new Map<string, NonNullable<JitOptions['functions']>>();
    if (Object.hasOwn(options, 'functionGroups')) {
      const input = options.functionGroups;
      dataObject(input);
      for (const [name, factory] of Object.entries(input)) {
        if (typeof factory !== 'function')
          throw new TypeError(`Invalid JIT function group: ${name}`);
        groups.set(name, factory);
      }
    }
    let model = base;
    let functions: Map<string, Decl<'function'>> | undefined;
    const append = (factory: NonNullable<JitOptions['functions']>) => {
      const declarations = factory(model);
      acceptSync(declarations);
      if (!Array.isArray(declarations)) throw new TypeError('Expected JIT function declarations');
      const next = bindJitFunctions(model, declarations);
      if (next === model) return;
      const local = new Map(functions);
      for (const declaration of next.declarations.slice(model.declarations.length))
        if (declaration.kind === 'function') local.set(declaration.name, declaration);
      model = next;
      functions = local;
      return local;
    };
    if (emit) append(emit);
    const jitRef: { current?: Jit } = {};
    const host: ExecutionHost = {
      ...this.host,
      call: (name, args) => {
        const fn = functions?.get(name);
        return fn ? body(fn.body)(host, args) : this.invoke(name, args, host);
      },
      debugTrap: (filter, reason, detail, pc) => {
        handleJitDebugTrap(this.board, jitRef.current!, filter, reason, detail, pc);
      },
    };
    const directTiming = Object.hasOwn(options, 'directTiming')
      ? this.captureDirectTiming(options.directTiming, functions)
      : undefined;
    const translationIdentity = Object.hasOwn(options, 'translationIdentity')
      ? this.captureTranslationIdentity(options.translationIdentity)
      : undefined;
    const directTier = Object.hasOwn(options, 'directTier')
      ? this.captureDirectTier(options.directTier)
      : undefined;
    const artifactCache = resolveDirectArtifactCache(options.shareDirectArtifacts);
    const loadedGroups = new Set<string>();
    const jit: Jit = {
      instance: this,
      model,
      host,
      ...(functions === undefined ? {} : { functions }),
      ...(groups.size === 0
        ? {}
        : {
            loadFunctionGroups: (names: readonly string[]) => {
              for (const name of names) {
                if (loadedGroups.has(name)) continue;
                const factory = groups.get(name);
                if (!factory) throw new TypeError(`Unknown JIT function group: ${name}`);
                try {
                  const appended = append(factory);
                  if (appended !== undefined) {
                    jit.model = model;
                    jit.functions = appended;
                    invalidateDirect(jit);
                  }
                } catch (cause) {
                  throw new Error(`Failed to load JIT function group ${name}`, { cause });
                }
                loadedGroups.add(name);
              }
            },
          }),
      options: Object.freeze({
        ...options,
        ...(options.codeRegions === undefined ? {} : { codeRegions: codeRegions.additional }),
        ...(options.beforeInstruction
          ? { beforeInstruction: Object.freeze({ ...options.beforeInstruction }) }
          : {}),
        ...(directTiming === undefined ? {} : { directTiming }),
        ...(translationIdentity === undefined ? {} : { translationIdentity }),
        ...(directTier === undefined ? {} : { directTier }),
        ...(options.debug === undefined ? {} : { debug: Object.freeze({ ...options.debug }) }),
      }),
      debug: createJitDebugState(options.debug),
      codeRegions: codeRegions.all,
      cache: new Map(),
      cacheMemories: new Set(),
      promotions: new Map(),
      metadata,
      polling,
      delays: options.delays ?? new Map(),
      hasInstructionBatch: false,
      hasSecondaryCodeCache: false,
      revision: 0,
      directObserverRevision: -1,
      directPcObserved: false,
      directStateGuards: new Set(),
      directMemoryGuards: new Set(),
      directHookReads: new Set(),
      directMemories: new Set(),
      artifactCache,
      direct: undefined,
      directSkip: undefined,
      directStale: false,
      directCacheInvalid: false,
      pollReads: undefined,
      currentPc: undefined,
      automaticPolling: false,
      pollingWait: false,
      pollingPeriod: 0,
      pollingOrigin: 0,
      pollingToken: 0,
      pollingReservation: undefined,
      dependencyDirty: true,
      waiterSlots: undefined,
      active: true,
      stopped: false,
      queued: false,
      wakeToken: 0,
      wakeDue: undefined,
      execution: undefined,
      genericInstruction: undefined,
    };
    jitRef.current = jit;
    this.jits.push(jit);
    this.board.jits.push(jit);
    // Every alias starts at physical offset zero, so their union is the widest range.
    const codeSizes = new Map<string, number>();
    for (const { memory, size } of jit.codeRegions)
      codeSizes.set(memory, Math.max(codeSizes.get(memory) ?? 0, size));
    for (const [memory, size] of codeSizes) {
      const bindings = this.codeMemories.get(memory);
      const binding = { jit, size };
      if (bindings === undefined) this.codeMemories.set(memory, [binding]);
      else bindings.push(binding);
    }
    for (const entry of this.directMemoryMasks) {
      for (let i = 0; i < entry.names.length; i++) {
        const mem = entry.names[i];
        if (mem !== undefined && this.codeMemories.has(mem)) entry.mask[i] = 1;
      }
    }
    const disposable = {
      dispose: () => {
        if (!jit.active) return;
        jit.active = false;
        jit.execution = undefined;
        delete jit.predicate;
        jit.pollingToken++;
        jit.pollingReservation = undefined;
        this.board.unparkWaiter(jit);
        jit.cache.clear();
        jit.cacheMemories.clear();
        jit.hasInstructionBatch = false;
        jit.hasSecondaryCodeCache = false;
        disposeDirect(jit);
        jit.pollReads = undefined;
      },
    };
    Object.defineProperty(disposable, 'configureTraces', {
      value: (hints: JitTraceHints) => {
        if (!jit.active || this.board.phase !== 'initialize' || this.board.current !== this)
          throw this.board.error('INVALID_CALL_STATE', 'Trace hints are initialization-only', this);
        jit.traceHints = captureTraceHints(hints, this.declarations);
      },
    });
    Object.defineProperty(disposable, prepareJitAot, {
      value: (pcs: readonly number[]): void => {
        if (!jit.active || this.board.phase !== 'initialize' || this.board.current !== this)
          throw this.board.error('INVALID_CALL_STATE', 'JIT AOT is initialization-only', this);
        requestJitAot(jit, pcs);
      },
    });
    Object.defineProperty(disposable, registerJitTemplates, {
      value: (decode: JitTemplateDecoder): void => {
        if (!jit.active || this.board.phase !== 'initialize' || this.board.current !== this)
          throw this.board.error(
            'INVALID_CALL_STATE',
            'JIT templates are initialization-only',
            this,
          );
        installJitTemplates(jit, decode);
      },
    });
    this.resources.push(disposable);
    return disposable;
  }
  loadBytes(name: string, bytes: Uint8Array, offset: unknown): void {
    this.assertCallAllowed();
    if (
      this.board.phase !== 'idle' &&
      !(this.board.phase === 'initialize' && this.board.current === this)
    )
      throw this.board.error(
        'INVALID_CALL_STATE',
        'Code loading is not allowed in this phase',
        this,
      );
    const canLoadJit = this.jits.some(
      (jit) => jit.active && jit.codeRegions.some((region) => region.memory === name),
    );
    const canLoadCpu = this.cpuRuntime?.hasExecutableMemory(name) === true;
    if (typeof name !== 'string' || (!canLoadJit && !canLoadCpu))
      throw this.board.error('INVALID_BINDING', 'Memory is not bound as code', this);
    if (!(bytes instanceof Uint8Array)) throw new TypeError('Code must be Uint8Array');
    const memory = this.memory(name),
      at = range(memory, offset, bytes.length);
    if (bytes.length) {
      memory.set(bytes.slice(), at);
      this.memoryChanged(name, at, bytes.length);
    }
  }
  ensureCpuRuntime(): CpuInstanceRuntime {
    this.cpuRuntime ??= new CpuInstanceRuntime(this, this.board);
    return this.cpuRuntime;
  }
  finalizeCpuArena(): void {
    this.cpuRuntime?.finalizeArena();
    if (this.cpuRuntime !== undefined) {
      for (const entry of this.directMemoryMasks) {
        for (let i = 0; i < entry.names.length; i++) {
          const mem = entry.names[i];
          if (mem !== undefined && this.cpuRuntime.hasExecutableMemory(mem)) {
            entry.mask[i] = 1;
          }
        }
      }
    }
  }
  rebindMemoryBuffer(name: string, bytes: Uint8Array, view: DataView): void {
    this.memories.set(name, bytes);
    this.memoryViews.set(name, view);
    const plan = this.memoryPlans.get(name);
    if (plan !== undefined) {
      plan.bytes = bytes;
      plan.view = view;
    }
    this.resourceHandles.clear();
    this.cpuRuntime?.invalidateBoundModelRunners();
  }
  resetInPlace(): void {
    this.cpuRuntime = undefined;
    this.resourceHandles.clear();
    this.derived.clear();
    this.derivedName = undefined;
    this.derivedEntry = undefined;
    this.derivedBuffers.clear();
    this.resistorIntents.clear();
    // Bump instead of resetting so any translation cached against an older version is never reused.
    for (const box of this.codeVersionBoxes.values()) box.value++;
    this.notificationInputs.clear();
    for (const key of this.notificationOutputs.keys()) this.notificationOutputs.set(key, null);
    for (const channel of this.channels.values()) {
      channel.incoming.clear();
      channel.pending.clear();
      channel.outgoing.clear();
      channel.receiver = undefined;
    }
    this.random.set(randomState(this.initialSeed, this.id, this.initialRandomOverride));
    this.processBatchRegistrations?.clear();
    for (const declaration of this.entry.model.declarations) {
      if (declaration.kind === 'state') {
        this.states.set(declaration.name, snapshot(computation(declaration.initial, this.host)));
        this.board.invalidate(this.stateResources.get(declaration.name)!);
      } else if (declaration.kind === 'pin') {
        const pin = this.pins.get(declaration.name)!;
        pin.intent = declaration.initial
          ? (computation(declaration.initial, this.host) as readonly ResistorBranch[])
          : [];
      }
    }
    for (const [name, bytes] of this.memories) {
      bytes.fill(0);
      this.board.invalidate(this.memoryResources.get(name)!);
    }
    for (const process of this.processes) {
      process.state = 'idle';
      process.pending = false;
      process.execution = undefined;
      process.frame = undefined;
      process.resumeValue = undefined;
      process.batch = undefined;
    }
    for (const reaction of this.reactions) {
      reaction.frame = undefined;
    }
  }
  source(path: readonly string[]): unknown {
    const declaration = this.declarations.get(path[0]!);
    let value: unknown;
    let firstField = 1;
    if (declaration?.kind === 'pin') {
      if (path[1] !== 'sample') throw new TypeError(`Invalid source ${path.join('.')}`);
      const pin = this.pin(declaration.name);
      this.board.ensurePinFresh(this.board.electricalSlot(pin));
      this.track(this.sampleResources, declaration.name);
      value = pin.sample;
      firstField = 2;
    } else if (declaration?.kind === 'state' || declaration?.kind === 'derived')
      value = this.read(declaration.kind, declaration.name);
    else throw new TypeError(`Invalid source ${path.join('.')}`);
    for (let index = firstField; index < path.length; index++)
      value = (value as Record<string, unknown>)[path[index]!];
    return value;
  }
}
