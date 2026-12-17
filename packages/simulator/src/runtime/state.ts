import type { DeclarationIR, DeviceIR, RegionIR } from '@mica-js/device-model';
import type {
  CompiledBody,
  DirectJitArtifactCache,
  DirectJitFrame,
  DirectJitSession,
  DirectJitShareCandidate,
  ExecutionSignal,
  ExecutionHost,
  ReactionFrame,
  ResumableFrame,
  ResumableProgram,
  SynchronousProgram,
  SynchronousRunner,
} from '@mica-js/compiler';
import type { Instance } from './instance';
import type { BoundBatch } from './batch';
import type { CompiledObservation } from '../observations';
import type { Fifo } from '../queue';
import type {
  DeviceLibraryEntry,
  JitCodeChange,
  JitCodeRegion,
  JitDelay,
  JitLoopCandidate,
  JitOptions,
  JitPolling,
  JitPollingCheckpoint,
} from '../types';

export type Decl<K extends DeclarationIR['kind']> = Extract<DeclarationIR, { kind: K }>;
export type Execution = Generator<ExecutionSignal, unknown, unknown>;
export type Dependencies = ReadonlyMap<ResourceSlot, number>;
export interface ResourceSlot {
  version: number;
  /** May be read or written by a process that can park. Use guarded state handles. */
  oscillatorState?: true;
  readonly subscribers: Set<Observation>;
  /** Sole subscriber when `subscribers.size === 1`; avoids iterating the Set on publish. */
  soleSubscriber?: Observation | undefined;
  /** External synchronous state listeners registered via `CpuHost.bindState`. */
  stateListeners?: Set<() => void> | undefined;
  /**
   * Parked JITs whose recorded dependency set names this slot. Every version bump flags
   * them, so the scheduler rescans only JITs whose inputs actually moved.
   */
  waiters?: Set<Jit> | undefined;
}
export function addSlotSubscriber(slot: ResourceSlot, observation: Observation): boolean {
  const subs = slot.subscribers;
  const size = subs.size;
  subs.add(observation);
  slot.soleSubscriber = subs.size === 1 ? observation : undefined;
  return size === 0;
}
export function deleteSlotSubscriber(slot: ResourceSlot, observation: Observation): boolean {
  const subs = slot.subscribers;
  if (!subs.delete(observation)) return false;
  slot.soleSubscriber = subs.size === 1 ? subs.values().next().value : undefined;
  return true;
}
/**
 * One validated derived value with the dependency versions it was computed from.
 *
 * `epoch` is the board resource epoch at which those versions were last proven current.
 * A later read that still sees the same epoch serves the value without touching
 * `dependencies`; only a moved epoch falls back to the per-slot version scan. That
 * distinction is worth keeping: mutations cluster inside publication while reads spread
 * between publications, so `camera-mcu` serves 99.93% of its 5638 derived reads per frame
 * from the epoch alone, with 2 scans and 2 recomputations behind it.
 */
export interface DerivedEntry {
  dependencies: Dependencies;
  value: unknown;
  epoch: number;
  singleSlot?: ResourceSlot | undefined;
  singleVersion?: number | undefined;
}
/**
 * All receivers of one compiled observation source. The chain is the queue entry and
 * the active resource subscriber, so a publication round evaluates one generated
 * reader instead of one generic source walk per receiver.
 */
export interface ObservationChain {
  readonly plan: CompiledObservation;
  readonly instance: Instance;
  readonly members: Receiver[];
  readonly dependencies: Map<ResourceSlot, number>;
  readonly entry: DerivedEntry;
  order: number;
  previous: unknown;
  bound: boolean;
}
export type Receiver = Process | Reaction;
export type Observation = Receiver | ObservationChain;
export interface Entry {
  readonly id: string;
  readonly model: DeviceIR;
  readonly create: DeviceLibraryEntry['create'];
}
export interface Message {
  readonly time: number;
  readonly value: unknown;
}
export interface Channel {
  readonly declaration: Decl<'channel'>;
  readonly capacity: number;
  readonly maxLength?: number;
  readonly overflow: string;
  readonly capture: (value: unknown) => unknown;
  readonly incoming: Fifo<Message>;
  readonly pending: Fifo<Message>;
  readonly outgoing: Fifo<Message>;
  receiver?: Process | undefined;
}
export interface Process {
  readonly instance: Instance;
  readonly declaration: Decl<'start'> | Decl<'on'>;
  readonly source?: readonly string[];
  /** Edge polarity filter (`true` = rising only, `false` = falling only) for guarded `on` processes. */
  edgeFilter?: boolean | undefined;
  /**
   * Whole-body admission. It may be replaced by the opt-in batch-enabled machine before
   * the first run when a registration actually admits a loop.
   */
  resumable: ResumableProgram | undefined;
  /** Admitted batch bindings; `undefined` when no registration currently admits one. */
  batch: readonly BoundBatch[] | undefined;
  readSource?: () => unknown;
  previous?: unknown;
  order?: number;
  state: 'idle' | 'queued' | 'running' | 'waiting';
  pending: boolean;
  execution?: Execution | undefined;
  frame?: ResumableFrame | undefined;
  resumeValue?: unknown;
  /** Bound once: a process has at most one pending timed continuation at a time. */
  wake?: () => void;
}
export interface Reaction {
  readonly instance: Instance;
  readonly declaration: Decl<'reaction'>;
  readSource?: () => unknown;
  previous: unknown;
  order?: number;
  execute?: CompiledBody;
  /**
   * Static whole-body admission. `undefined` means not compiled yet; `null` records a
   * compiler decline and selects the generator fallback.
   */
  synchronousProgram?: SynchronousProgram | null;
  /** Bound synchronous runner for this instance; `undefined` until first run. */
  synchronous?: SynchronousRunner | null;
  frame: ReactionFrame | undefined;
}
export interface JitInstruction {
  readonly pc: number;
  readonly nextPc: number;
  readonly body: RegionIR;
  readonly polling: boolean;
  /** 该 instruction 的代码 region；服务 PC 回退主 code 时为 undefined。 */
  readonly codeRegion: JitCodeRegion | undefined;
  /** 按该 entry 的代码 memory 在翻译时读取的版本。 */
  readonly codeVersion: number;
  /** This instruction was translated using its own view of the primary code. */
  readonly directBatchPrimary?: true;
  /** 通过运行时校验的 Direct 指令体共享候选。 */
  readonly share?: DirectJitShareCandidate;
  /** 通过运行时校验的 Direct 合块候选。 */
  readonly span?: {
    readonly pcs: readonly number[];
  };
  /** 通过运行时校验的 Direct 折叠循环候选。 */
  readonly loop?: JitLoopCandidate;
  /**
   * 已证明且绑定到本实例的 JIT 合批路由。仅当本次翻译提交了有效标记且编译器证明
   * 成功时存在；拥有该路由的入口不进入 Direct 会话。
   */
  readonly batch?: BoundBatch;
  /** 首次通用执行时编译并缓存的共享体；Direct 路径不读取。 */
  execute?: CompiledBody;
}
/**
 * Per-PC two-tier promotion record. It belongs to one JIT (and therefore one instance):
 * counts only successful generic completions and remembers the exact translation identity.
 */
export interface DirectPromotion {
  count: number;
  state: 'generic' | 'promoted';
  body: RegionIR;
  nextPc: number;
  codeVersion: number;
}
/** Validated polling declaration minus its PC key. */
export type JitPollingBinding = Omit<JitPolling, 'pc'>;
export interface JitPollingReservation {
  readonly start: number;
  readonly due: number;
  readonly advance: string;
  readonly checkpoints: readonly JitPollingCheckpoint[];
  readonly dependencies: Map<ResourceSlot, number>;
  index: number;
  nextAt: number;
  cancelled: boolean;
}
export interface DirectExecution {
  /** Fixed dispatcher plus incrementally installed instruction routes. */
  readonly session: DirectJitSession;
  readonly pollLoops: import('./poll-loops').PollLoops | undefined;
  readonly hotLoops: import('./hot-loops').HotLoops | undefined;
  /** Dormant until a translated flash instruction can actually write LCD chip select. */
  readonly writeLoopSelector: ReturnType<typeof import('./write-loops').writeLoopsFor>;
  writeLoops: DirectExecution['writeLoopSelector'];
  lastRunElapsedPs: number;
  readonly frame: DirectJitFrame;
  /** Current session routes; rebuilt per access, so use it only for diagnostics. */
  readonly pcs: ReadonlySet<number>;
}
/** Immutable bank layout shared by every direct program built for one JIT. */
export interface DirectJitLayout {
  readonly stateNames: readonly string[];
  readonly stateSlots: readonly ResourceSlot[];
  readonly memoryNames: readonly string[];
  readonly states: ReadonlyMap<string, number>;
  /** Instance-owned bank, mirrored by every interpreted/process/reaction state write. */
  readonly stateValues: unknown[];
  readonly memories: ReadonlyMap<string, number>;
  readonly memoryBanks: readonly Uint8Array[];
  readonly memoryViews: readonly DataView[];
  readonly memoryVersionSlots: readonly ResourceSlot[];
  readonly pinNames: readonly string[];
  readonly pins: ReadonlyMap<string, number>;
  readonly pinObjects: readonly import('../electrical').ElectricalPin[];
  readonly pinElectricalSlots: Int32Array;
}
export type DirectJitCache = ReturnType<
  typeof import('@mica-js/compiler').compileDirectJit.createCache
>;
export interface JitMetadataRegion {
  readonly region: JitCodeRegion;
  /** -1 until the first successful provider call for this region. */
  appliedVersion: number;
  /** Force a provider revalidation even when the write range is outside this region. */
  dirty: boolean;
  readonly pending: JitCodeChange[];
  readonly polling: Map<number, JitPollingBinding>;
  readonly delays: Map<number, JitDelay>;
}
export interface JitMetadataState {
  readonly regions: Map<JitCodeRegion, JitMetadataRegion>;
  readonly primaryRegions: readonly JitCodeRegion[];
  /** Last generation validated together for every primary alias. */
  primaryVersion: number;
  /** Aggregated declarations from all refreshed regions. Rebuilt atomically. */
  readonly polling: Map<number, JitPollingBinding>;
  readonly delays: Map<number, JitDelay>;
}
export type JitDebugBypass =
  | { readonly kind: 'breakpoint'; readonly pc: number }
  | { readonly kind: 'software-breakpoint'; readonly pc: number; readonly filter: string }
  | { readonly kind: 'exception'; readonly pc: number; readonly filter: string };
export interface JitDebugState {
  readonly isGuestPc?: (pc: number) => boolean;
  breakpoints: ReadonlySet<number>;
  trapFilters: ReadonlySet<string>;
  stepMode: 'continue' | 'instruction';
  bypass: JitDebugBypass | undefined;
  stepArmed: boolean;
  halted: boolean;
  active: boolean;
}
export interface Jit {
  readonly instance: Instance;
  traceHints?: import('../types').JitTraceHints;
  readonly options: JitOptions;
  readonly debug: JitDebugState;
  model: DeviceIR;
  readonly host: ExecutionHost;
  functions?: ReadonlyMap<string, Decl<'function'>>;
  readonly loadFunctionGroups?: (groups: readonly string[]) => void;
  /** 规范化后的不可变 region 列表；第一项永远是主 `code` 的隐式 0 基址 region。 */
  readonly codeRegions: readonly JitCodeRegion[];
  readonly cache: Map<number, JitInstruction>;
  /** 当前 cache 中拥有 instruction 的代码 memory；用于跳过无关数据写。 */
  readonly cacheMemories: Set<string>;
  /**
   * 两级 Direct 晋升记录，按逻辑 PC 保存；未设置 `directTier` 时始终为空。
   * 计数和身份只在当前实例内有效，不进入共享工件缓存。
   */
  readonly promotions: Map<number, DirectPromotion>;
  readonly polling: ReadonlyMap<number, JitPollingBinding>;
  /** 仅 codeMetadata provider 模式存在；静态路径为 undefined。 */
  readonly metadata: JitMetadataState | undefined;
  /** Validated delay-loop descriptors, keyed by loop-head PC. */
  readonly delays: ReadonlyMap<number, JitDelay>;
  /** True once any cached instruction carries a legacy per-instruction `batch`. */
  hasInstructionBatch: boolean;
  /** True when `cacheMemories` contains any non-primary code memory. */
  hasSecondaryCodeCache: boolean;
  revision: number;
  directObserverRevision: number;
  directPcObserved: boolean;
  readonly directStateGuards: Set<string>;
  readonly directMemoryGuards: Set<string>;
  readonly directHookReads: Set<ResourceSlot>;
  /** Memories that currently supply at least one direct-admitted instruction. */
  readonly directMemories: Set<string>;
  /** Direct 编译器工件缓存。初始化期间可以将独立缓存切换为进程级缓存。 */
  artifactCache: DirectJitArtifactCache;
  /** Opaque compiler-owned incremental body cache; initialized on the first build. */
  directCache?: DirectJitCache;
  /** Only created when a translation reports a Direct batch candidate. */
  directBatches?: import('./jit/direct-batch').DirectBatchRegistry;
  /** Bank names and maps are stable for the lifetime of a JIT. */
  directLayout?: DirectJitLayout;
  direct: DirectExecution | undefined;
  readElectricalSlots?: number[];
  readElectricalSlotSet?: Set<number>;
  readsUnknownSample?: boolean;
  directSkip: number | undefined;
  /**
   * The active session must not accept new routes or start another instruction. A
   * suspended old suffix still owns its frame until it completes once.
   */
  directStale: boolean;
  /** The compiler body cache belongs to replaced code bytes and must be dropped first. */
  directCacheInvalid: boolean;
  pollReads: Dependencies | undefined;
  currentPc: number | undefined;
  automaticPolling: boolean;
  pollingWait: boolean;
  pollingPeriod: number;
  pollingOrigin: number;
  /** Invalidates a previously scheduled polling time event after any other wake. */
  pollingToken: number;
  pollingReservation: JitPollingReservation | undefined;
  /** A dependency slot was invalidated after this JIT parked; its predicate may now hold. */
  dependencyDirty: boolean;
  /** The dependency set already registered in `ResourceSlot.waiters`. */
  waiterSlots: Dependencies | undefined;
  active: boolean;
  stopped: boolean;
  queued: boolean;
  wakeToken: number;
  wakeDue: number | undefined;
  execution: Execution | undefined;
  /** 拥有 `execution` 的通用指令；`beforeInstruction` 钩子执行时为 undefined。 */
  genericInstruction: JitInstruction | undefined;
  predicate?: string;
  dependencies?: Dependencies;
}
