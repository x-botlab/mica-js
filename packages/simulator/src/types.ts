/** D5 宿主与器件 SDK 合同；声明附件不表示运行时已经实现。 */
import type { Disposable, Event } from '@mica-js/core/lifecycle';
import type {
  CpuAccessWidth,
  CpuEndianness,
  CpuFlagSpec,
  CpuIrBuilder,
  CpuRegSpec,
  CpuValue,
  DecodedCpuInstruction,
} from '@mica-js/compiler';
import type {
  BlockIR,
  DeclarationIR,
  DeviceIR,
  InputPath,
  SourceInfo,
  JitBlockBuilder,
} from '@mica-js/device-model';
export type { Disposable, Event } from '@mica-js/core/lifecycle';
export type {
  CpuAccessWidth,
  CpuEndianness,
  CpuFlagSpec,
  CpuIrBuilder,
  CpuRegRole,
  CpuRegSpec,
  CpuRegType,
  CpuValKind,
  CpuValue,
  DecodedCpuInstruction,
} from '@mica-js/compiler';

declare const snapshotTag: unique symbol;
declare const borrowedTag: unique symbol;
declare const libraryTag: unique symbol;

interface ByteReader extends Iterable<number> {
  readonly length: number;
  readonly byteLength: number;
  readonly [index: number]: number | undefined;
  [Symbol.iterator](): IterableIterator<number>;
  slice(start?: number, end?: number): Uint8Array;
}

/** 可跨推进和销毁留存的自有只读快照；slice 返回调用方拥有的可变副本。 */
export interface ReadonlyBytes extends ByteReader {
  readonly [snapshotTag]: true;
}
/** 句柄随所属板或本次翻译失效；内容稳定期与允许读取阶段由 memory 合同规定。 */
export interface BorrowedBytes extends ByteReader {
  readonly [borrowedTag]: true;
}

export interface InputChannel<T> {
  send(value: T): void;
}
export interface InputNotification {
  notify(): void;
}
export interface ChannelMessage<T> {
  readonly time: number;
  readonly value: T;
}
export interface Notification {
  readonly time: number;
}
export interface TopicMessage {
  readonly topic: string;
  readonly payload: unknown;
}
export interface TopicBridge {
  readonly onDidReceive: Event<TopicMessage>;
  publish(topic: string, payload: unknown): void;
}

/** 一段可执行代码区域；`base` 是逻辑 PC 基址，区域从对应 memory 的偏移 0 开始。 */
export interface JitCodeRegion {
  readonly memory: string;
  readonly base: number;
  readonly size: number;
}
/** 过程合批候选：本模型声明的 `start` 序号，或按名称匹配的已声明 `on` 过程。 */
export type ProcessBatchTarget =
  | { readonly kind: 'start'; readonly index: number }
  | { readonly kind: 'on'; readonly name: string };
/**
 * 一个实例的过程循环合批声明，由同步工厂初始化期间调用 `registerProcessBatch` 登记。
 *
 * `loop` 是该过程体直接包含的 `while` 按源码顺序从 0 起的序号。`stopBefore` 是可选的
 * 本实例 number 状态名，其值作为绝对仿真时间上限只收紧调度预算；省略时不增加模型上限。
 */
export interface ProcessBatchRegistration {
  readonly process: ProcessBatchTarget;
  readonly loop: number;
  readonly stopBefore?: string;
}
/**
 * JIT 循环头的合批标记，仅在本次同步 `translate` 回调内有效。
 *
 * `pc` 必须是返回块中唯一的有限数值指令入口；`stopBefore` 指向本实例的 number 状态，
 * 其当前值作为绝对仿真时间上限。非法或重复标记只取消该入口的优化。
 */
export interface JitBatchMark {
  readonly pc: number;
  readonly stopBefore?: string;
  /** Summary of complete rounds of a loop that fills contiguous little-endian words. */
  readonly fill16?: {
    readonly memory: string;
    readonly stepPs: number;
    /** Local pure fn `(windowPs: number) -> record?`. See the JIT throughput contract. */
    readonly summarize: string;
    /** Resources written and restored within a round, guarded alongside the final writes. */
    readonly transientWrites?: readonly string[];
  };
}
/**
 * Candidate for advancing a private register sequence inside Direct execution.
 *
 * `pc` is an entry in this translation, and `members` includes it and every instruction
 * the summary may replace. Members in other blocks must first be translated normally.
 * Re-report the mark whenever translating the entry, including translation cache hits.
 *
 * `summarize` names a synchronous pure IR function with number parameters
 * `(nowPs, endExclusivePs, entryPc)`. It may also take one number parameter for each
 * member PC (up to 64), in `members` order, from the current verified code generation.
 * Return none to run the original instruction, or a
 * record with number fields `nextAtPs`, `nextPc`, and `instructions`, followed by the
 * number or bool states to commit. The model is responsible for equivalence to the
 * original sequence, including instruction order, timing and the first unexecuted PC.
 * `nextAtPs` must be strictly between the supplied times. The host writes the JIT PC.
 *
 * List any states written and restored by the original instructions in `transientWrites`.
 * The host protects all original writes, including transient writes and the implicit PC.
 */
export interface JitDirectBatchMark {
  readonly pc: number;
  readonly members: readonly number[];
  readonly summarize: string;
  readonly transientWrites?: readonly string[];
}
/** Direct 时间准入声明；`service` 引用本实例 number 状态，`blocked` 引用安静的 pure fn 且依赖 `service`。 */
export interface JitDirectTiming {
  /**
   * 定时服务状态名：`elapsed` 是自同一上次结算点起的已累计量，`deadline` 是该时点的期限，
   * 单位均为 ps；`deadline` 为 0 表示当前无定时服务。两项须在运行时为非负安全整数，
   * 否则候选使用普通指令路径。
   */
  readonly service?: {
    /** 自同一上次结算点起的已累计时间，单位 ps。 */
    readonly elapsed: string;
    /** 自同一上次结算点起的期限，单位 ps；0 表示无定时服务。 */
    readonly deadline: string;
  };
  /** 依赖 `service`；缺少 `service` 时注册被拒绝。同步、确定、不抛错且只读的无参 bool `pure fn`；为真时使用普通指令路径。 */
  readonly blocked?: string;
}
/** 循环计数地址：常量偏移，或由选择字节按 `(selectorByte & mask) | bits` 合成的字节偏移。 */
export type JitLoopAddress =
  | { readonly kind: 'constant'; readonly offset: number }
  | {
      readonly kind: 'maskedByte';
      readonly memory: string;
      readonly offset: number;
      /** 选择字节的位掩码。 */
      readonly mask: number;
      /** 合成地址中置位的位。 */
      readonly bits: number;
    };
/** 忙等循环候选：无计数器的自跳，或每轮递减一字节并按新值非零自跳。 */
export type JitLoopCandidate =
  | { readonly kind: 'spin' }
  | {
      readonly kind: 'decrement8';
      readonly memory: string;
      readonly address: JitLoopAddress;
    };
/** 同步翻译期提供的 Direct 时间候选标记；仅本次 `translate` 回调内有效。 */
export interface JitDirectTimingInput {
  /**
   * 标记返回块中从 `pc` 起、共 `instructionCount`（2–8）条连续指令组成的合块：纯定长
   * 前缀后接一条普通 GPIO/SFR 终结写。非法、重复或无法证明的标记只取消该优化。
   */
  readonly markDirectSpan?: (pc: number, instructionCount: number) => void;
  /** 标记以 `pc` 为环头的自回跳循环；非法或冲突的标记只取消该优化。 */
  readonly markDirectLoop?: (pc: number, candidate: JitLoopCandidate) => void;
}
/** 影响本次翻译 IR 的借用代码字节区间，单位为所属 region 内的偏移。 */
export interface JitTranslationDependency {
  readonly offset: number;
  readonly length: number;
}
export interface JitTranslateInput extends JitDirectTimingInput {
  readonly pc: number;
  /** 仅在本次同步 translate 回调内有效；长度最多为本 region 的 `size`。 */
  readonly code: BorrowedBytes;
  /** 本次翻译所属 region 的逻辑基址；未命中 region 的服务 PC 回退主 code 时为 0。 */
  readonly codeBase: number;
  /** 按实例 memory 维护的代码代际；代码区域内的成功写入即时递增。 */
  readonly codeVersion: number;
  /** During translate, load the named groups in order and use the returned builder for the block. */
  readonly withFunctions?: (...groups: string[]) => JitBlockBuilder;
  /**
   * 报告本次返回块中一个指令入口的连续取指字节范围，供 Direct JIT 判断不同逻辑
   * 窗口是否指向同一经验证的指令体。仅在同步 translate 回调期间有效；多次调用
   * 必须各自对应返回块中不同的指令入口。
   */
  readonly markDirectBodyShareable?: (pc: number, byteLength: number) => void;
  /**
   * 报告影响本次翻译 IR 的借用视图物理代码区间。运行时先确认偏移与长度均为非负安全
   * 整数且落在视图内；当前只校验，不保留借用视图。
   */
  readonly markTranslationDependencies?: (ranges: readonly JitTranslationDependency[]) => void;
  /**
   * 标记返回块中的通用合批循环头；仅在启用 `batchExecution` 的吞吐板同步翻译时提供。
   * 每次翻译都必须重新提交标记，即使复用已缓存块；非法或重复标记只取消该入口的优化。
   */
  readonly markBatchLoop?: (mark: JitBatchMark) => void;
  /**
   * Report a Direct register batch candidate during synchronous translation. Available
   * only for throughput execution with `batchExecution` and a single JIT.
   */
  readonly markDirectBatch?: (mark: JitDirectBatchMark) => void;
  readonly debug?: JitDebugTranslateHint;
}
export type JitTranslate = (input: JitTranslateInput, builder: JitBlockBuilder) => BlockIR;
export interface InstructionHook {
  readonly when: string;
  readonly call: string;
}
/**
 * 一条忙等延时环的声明：入口 `pc` 每轮把 number 状态 `counter` 减一，消耗 `cycles` ps。
 * 环内不得产生其他可观察效果，因此跳过多轮只推进时间、只留下最后一轮的效果。
 *
 * `pending` 给按累加器计时的外设（SysTick、USART 位时钟）：折算必须停在下一次服务边界，
 * 并把折叠掉的时间记进 `state`，否则跳过轮次会让这些外设永远等不到自己的节拍。
 */
export interface JitDelay {
  readonly counter: string;
  readonly cycles: number;
  readonly pending?: {
    /** 已累积的节拍时长（ps）。 */
    readonly state: string;
    /** 一次服务的粒度（ps）。 */
    readonly period: string;
    /** 是否需要按时间推进外设。 */
    readonly active: string;
  };
}

export interface JitPollingCheckpoint {
  /** Offset from the wait's start in ps. The first checkpoint starts at zero. */
  readonly at: number;
  /** The visible PC written at instruction entry, before the writeback call. */
  readonly nextPc: number;
  /** The PC after a block that transfers control during its writeback call. */
  readonly resumePc?: number;
  /** Optional synchronous, zero-argument model function for this block's writeback. */
  readonly call?: string;
}

/**
 * A throughput-only wait point. When `predicate` is false the JIT parks until a dependency
 * changes. If `wait` is present, `delay` supplies the picoseconds to the next device time
 * event and `advance` applies that elapsed interval before the JIT is re-queued.
 *
 * `consume` runs once after `predicate` becomes true, allowing a one-shot wake token to be
 * cleared before the guest instruction executes. These functions take zero or one
 * argument; only `predicate` and `delay` must be pure.
 */
export interface JitPolling {
  readonly pc: number;
  readonly predicate: string;
  readonly consume?: string;
  readonly wait?: {
    /** Pure zero-argument function returning the delay in picoseconds. */
    readonly delay: string;
    /** Function receiving the elapsed picoseconds and applying the device time event. */
    readonly advance: string;
    /**
     * Ordered instruction writebacks within the interval returned by `delay`, enabled
     * on throughput boards with `batchExecution`.
     * Each checkpoint runs at its original JIT boundary. Invalidation resumes at the
     * published PC after the current block's remaining time. `advance` runs only at the
     * reserved service time and receives the full interval.
     */
    readonly checkpoints?: readonly JitPollingCheckpoint[];
  };
}

/** 按 region 传给 codeMetadata provider 的只读代码视图；仅在本次同步回调内有效。 */
export interface JitCodeRegionView {
  readonly memory: string;
  readonly base: number;
  readonly size: number;
  readonly codeVersion: number;
  readonly code: BorrowedBytes;
}
/** 自上次该 region metadata 成功刷新以来的实际写入范围，单位为 memory offset；首次调用表示整区。 */
export interface JitCodeChange {
  readonly memory: string;
  readonly offset: number;
  readonly length: number;
}
export interface JitCodeMetadata {
  readonly polling: readonly JitPolling[];
  readonly delays: ReadonlyMap<number, JitDelay>;
}
export interface JitCodeMetadataInput {
  readonly region: JitCodeRegionView;
  readonly changes: readonly JitCodeChange[];
}
export type JitCodeMetadataProvider = (input: JitCodeMetadataInput) => JitCodeMetadata;

export interface JitDebugOptions {
  readonly isGuestPc?: (pc: number) => boolean;
}
export interface JitDebugTranslateHint {
  readonly singleInstruction: boolean;
  readonly breakpoints: ReadonlySet<number>;
}
export interface JitDebugController {
  readonly halted: boolean;
  setBreakpoints(pcs: ReadonlySet<number>): void;
  setTrapFilters(filters: ReadonlySet<string>): void;
  armStep(mode: 'continue' | 'instruction'): void;
  halt(): void;
  resume(): void;
}
export interface DeviceDebugAccess {
  readState(name: string): unknown;
  readMemory(name: string, offset: number, length: number): Uint8Array;
  getJitController(entry: string): JitDebugController;
  getCpuController(coreId: string): CpuDebugController;
}

export interface CpuClockDomainOptions {
  readonly cyclePs: number;
}
export interface CpuTimer extends Disposable {
  armAtPs(targetTimePs: number): void;
  armAfterCycles(cycles: number): void;
  cancel(): void;
}
export interface CpuLazyPeriodicTimerOptions {
  /** Period in clock cycles (positive safe integer). */
  readonly periodCycles: number;
  /** Initial IRQ-enabled state (default `false`: holds 0 scheduler heap events). */
  readonly irqEnabled?: boolean | undefined;
  /** Invoked on overflow boundaries only while `irqEnabled` is `true`. */
  readonly onOverflow?: (() => void) | undefined;
}
export interface CpuLazyPeriodicTimer extends Disposable {
  readonly periodCycles: number;
  readonly irqEnabled: boolean;
  /** Current counter value in `[0, periodCycles)` computed O(1) from clock time. */
  readCount(): number;
  /** Number of overflows elapsed since the previous `consumeOverflows()` or `reset()`. */
  consumeOverflows(): number;
  /** Update period in cycles while preserving exact elapsed progress up to now. */
  setPeriodCycles(periodCycles: number): void;
  /** Enable or disable overflow interrupts; disabling removes all scheduler heap entries. */
  setIrqEnabled(enabled: boolean): void;
  /** Reset counter and pending overflows at current time. */
  reset(initialCount?: number): void;
}
export interface CpuClockDomain extends Disposable {
  readonly cyclePs: number;
  setCyclePs(cyclePs: number): void;
  createTimer(onExpire: () => void): CpuTimer;
  createLazyPeriodicTimer?(options: CpuLazyPeriodicTimerOptions): CpuLazyPeriodicTimer;
}
export interface CpuAddressSpaceOptions {
  readonly name: string;
  readonly addressBits: 8 | 16 | 24 | 32;
  readonly pageBits?: number | undefined;
  readonly unmapped?: 'zero' | 'fault' | undefined;
}
export interface CpuMemoryMapRange {
  readonly base: number;
  readonly size: number;
  readonly memory: string;
  readonly offset?: number | undefined;
  readonly writable?: boolean | undefined;
  readonly executable?: boolean | undefined;
  /** Optional write intercept for `writable: false` ranges (e.g. Flash programming controllers). */
  readonly onWrite?: ((address: number, value: number, width: 1 | 2 | 4) => void) | undefined;
}
export interface CpuMmioMapRange {
  readonly base: number;
  readonly size: number;
  readonly read: (addr: number, width: CpuAccessWidth) => number;
  readonly write: (addr: number, width: CpuAccessWidth, value: number) => void;
  readonly emitReadStatic?:
    ((b: CpuIrBuilder, addr: number, width: CpuAccessWidth) => CpuValue | undefined) | undefined;
  readonly emitWriteStatic?:
    | ((b: CpuIrBuilder, addr: number, width: CpuAccessWidth, value: CpuValue) => boolean)
    | undefined;
}
export interface CpuAddressSpace extends Disposable {
  mapMemory(range: CpuMemoryMapRange): void;
  mapMmio(range: CpuMmioMapRange): void;
}
export type CpuRegDecl = CpuRegSpec;
export type CpuFlagDecl = CpuFlagSpec;
export interface CpuCoreHandle {
  readonly id: string;
  readonly pc: number;
  readonly runState: 'run' | 'sleep' | 'halt' | 'reset';
  requestAttention(mask: number): void;
  clearAttention(mask: number): void;
  /** Sets pending IRQ bit(s) in the CCB bitmap; wakes SLEEP only when `(pending & enabled) !== 0`. */
  setIrqPending?(mask: number): void;
  /** Clears pending IRQ bit(s) in the CCB bitmap. */
  clearIrqPending?(mask: number): void;
  /** Replaces the enabled IRQ mask in the CCB bitmap; wakes SLEEP if any enabled IRQ is pending. */
  setIrqEnabled?(mask: number): void;
  readReg(name: string): number | bigint;
  writeReg(name: string, value: number | bigint): void;
  readFlag(name: string): 0 | 1;
  writeFlag(name: string, value: 0 | 1): void;
  sleep(): void;
  halt(): void;
  resume(): void;
  reset(pc?: number): void;
}
export interface CpuCoreOptions {
  readonly id: string;
  readonly isaId: string;
  readonly clock: CpuClockDomain;
  readonly codeSpace: CpuAddressSpace;
  readonly dataSpaces?: Readonly<Record<string, CpuAddressSpace>> | undefined;
  readonly endianness?: CpuEndianness | undefined;
  readonly powerPins?: { readonly high: string; readonly low: string } | undefined;
  readonly registers: readonly CpuRegDecl[];
  readonly flags?: readonly CpuFlagDecl[] | undefined;
  readonly decodeInstruction: (
    pc: number,
    code: Uint8Array,
    codeBase: number,
    b: CpuIrBuilder,
  ) => DecodedCpuInstruction;
  readonly checkInterrupt?:
    ((core: CpuCoreHandle) => { readonly taken: boolean; readonly cycles: number }) | undefined;
  readonly onTrap?:
    ((core: CpuCoreHandle, trapId: number, arg0: number, arg1: number) => number) | undefined;
  /** Optional architectural handler for fetch at an unmapped or non-executable PC; returns elapsed cycles. */
  readonly onFetchFault?: ((core: CpuCoreHandle, pc: number) => number) | undefined;
  readonly disassemble?:
    | ((pc: number, bytes: Uint8Array) => { readonly text: string; readonly byteLength: number })
    | undefined;
  /** Optional synchronous Tier-2 Wasm byte budget override; `0` defers Tier-2 compilation to non-blocking `WebAssembly.compile`. */
  readonly syncWasmBudgetBytes?: number | undefined;
}
export interface CpuBoundState<T = number | boolean> {
  read(): T;
  write(value: T): void;
  onDidChange(listener: (value: T) => void): Disposable;
}
export interface CpuExecutionStats {
  readonly cachedBlocks: number;
  readonly tier1Blocks: number;
  readonly tier2Regions: number;
  readonly wasmCacheHits: number;
}
export interface CpuRegistration extends Disposable {
  readonly handle: CpuCoreHandle;
  stats(): CpuExecutionStats;
}
export interface CpuHost {
  createClockDomain(options: CpuClockDomainOptions): CpuClockDomain;
  createAddressSpace(options: CpuAddressSpaceOptions): CpuAddressSpace;
  attachCpu(options: CpuCoreOptions): CpuRegistration;
  readPinLevel(pin: string): 0 | 1 | -1;
  writePinDrive(pin: string, level: 0 | 1 | -1, resistanceOhms?: number): void;
  bindState<T extends number | boolean = number>(name: string): CpuBoundState<T>;
  bindModelFunctions(
    build?: (device: DeviceIR) => readonly Extract<DeclarationIR, { kind: 'function' }>[],
  ): Readonly<Record<string, (...args: (number | boolean)[]) => unknown>>;
}
export interface CpuWatchpoint {
  readonly space: string;
  readonly base: number;
  readonly size: number;
  readonly access: 'read' | 'write' | 'read-write';
}
export interface CpuDisassembledInstruction {
  readonly pc: number;
  readonly byteLength: number;
  readonly text: string;
}
export interface CpuDebugController {
  readonly halted: boolean;
  readonly pc: number;
  setBreakpoints(pcs: ReadonlySet<number>): void;
  setWatchpoints(watchpoints: readonly CpuWatchpoint[]): void;
  setTrapFilters(filters: ReadonlySet<string>): void;
  armStep(mode: 'continue' | 'instruction'): void;
  halt(): void;
  resume(): void;
  readRegisters(): Readonly<Record<string, number | bigint>>;
  writeRegister(name: string, value: number | bigint): void;
  readFlags(): Readonly<Record<string, 0 | 1>>;
  writeFlag(name: string, value: 0 | 1): void;
  readAddressSpace(space: string, address: number, length: number): Uint8Array;
  disassemble(pc: number, count: number): readonly CpuDisassembledInstruction[];
}
export type BoardTrapReason = 'breakpoint' | 'step' | 'software-breakpoint' | 'exception';
export interface BoardTrapEvent {
  readonly instanceId: string;
  readonly entry: string;
  readonly reason: BoardTrapReason;
  readonly pc: number;
  readonly time: number;
  readonly detail?: string;
}

export interface JitOptions {
  readonly entry: string;
  readonly code: string;
  /**
   * 主 `code` 内存仍隐式提供 0 基址 region；这里追加 Flash alias、SRAM、CCM 等
   * 可执行区域。区域不得与隐式主区域或彼此重叠。
   */
  readonly codeRegions?: readonly JitCodeRegion[];
  /**
   * 按 region、按 codeVersion 懒加载的代码派生 metadata。与静态
   * `polling`/`delays` 互斥；省略时完全保持旧静态路径。
   */
  readonly codeMetadata?: JitCodeMetadataProvider;
  readonly pc: string;
  /** Return immutable synchronous function IR scoped to this JIT. Reuse its array to reuse binding. */
  readonly functions?: (
    device: DeviceIR,
  ) => readonly Extract<DeclarationIR, { kind: 'function' }>[];
  /** JIT-local helper groups loaded on the first translate callback that requests them. */
  readonly functionGroups?: Readonly<Record<string, NonNullable<JitOptions['functions']>>>;
  readonly beforeInstruction?: InstructionHook;
  readonly polling?: readonly JitPolling[];
  readonly delays?: ReadonlyMap<number, JitDelay>;
  /**
   * Direct 时间准入：`service` 指向本实例的定时服务 number 状态，`blocked` 指向安静条件。
   * 省略时同步翻译不提供 `markDirectSpan`/`markDirectLoop`，不做时间候选登记；普通 Direct
   * 仍按宿主上限和其余准入条件执行。
   */
  readonly directTiming?: JitDirectTiming;
  /**
   * 启用 Direct 指令体共享：同步翻译期间提供 `markDirectBodyShareable`，并只把通过
   * 运行时校验的等价候选交给 Direct 会话。仅省略时为 false；关闭时所有入口独立执行。
   */
  readonly shareDirectBodies?: boolean;
  /**
   * 启用跨实例 Direct 编译工件共享：显式 `true` 时，同进程中的注册共享有界的指令模板与
   * 分片工厂缓存。省略或 `false` 时，每个注册使用独立工件缓存，只在本注册内复用，
   * 保持原生产默认。
   */
  readonly shareDirectArtifacts?: boolean;
  /**
   * 跨实例翻译工件身份：`abi` 标识生成器与融合规则，`configuration` 标识时钟及特化配置。
   * 省略时翻译结果只用于当前实例。
   */
  readonly translationIdentity?: { readonly abi: string; readonly configuration: string };
  /**
   * 两级 Direct 执行。省略时保持即时 Direct；设置后每个本地路由从共享通用级开始，
   * 成功完成的真实指令达到正安全整数 `promoteAfter` 后晋升。
   */
  readonly directTier?: { readonly promoteAfter: number };
  readonly debug?: JitDebugOptions;
  readonly translate: JitTranslate;
}
/** Host operations available only while a decoded template is running. */
export interface JitTemplateHost {
  read(name: string): unknown;
  write(name: string, value: number | boolean): void;
  call(name: string, args: readonly (number | boolean)[]): unknown;
}

export interface JitTemplate {
  /** Keep an existing fast service template eligible alongside its ordinary fallback. */
  readonly resident?: boolean;
  /** Return the ordinary block's elapsed time, in ps. Decline before any write. */
  readonly run: (host: JitTemplateHost) => number | undefined;
}

/** Decode using the current Flash view. The returned template cannot retain that view. */
export type JitTemplateDecoder = (
  input: Pick<JitTranslateInput, 'pc' | 'code' | 'codeBase' | 'codeVersion'>,
) => JitTemplate | undefined;

export const registerJitTemplates = Symbol.for('mica-js.simulator/register-jit-templates');

export const prepareJitAot = Symbol.for('mica-js.simulator/prepare-jit-aot');

/** Optional model declarations used to discover loops in the translated IR. */
export interface JitTraceHints {
  readonly timing?: {
    readonly elapsed: string;
    readonly deadline: string;
    readonly active?: string;
    readonly blocked?: string;
    readonly cycle?: string;
  };
  readonly writes?: {
    readonly entryState: string;
    readonly activity: string;
    readonly destination: string;
    readonly when?: { readonly state: string; readonly equals: number | boolean };
  };
}

export interface JitRegistration extends Disposable {
  /** Initialization-only. Older hosts simply omit this optional optimization. */
  readonly configureTraces?: (hints: JitTraceHints) => void;
  /** Install one optional template decoder during device initialization. */
  readonly [registerJitTemplates]?: (decode: JitTemplateDecoder) => void;
  /**
   * During factory initialization, after code has been loaded, request Direct compilation
   * for up to 256 nonnegative safe-integer PCs. The host may decline this hint. The
   * preparation phase does not execute instructions or advance virtual time.
   */
  readonly [prepareJitAot]?: (pcs: readonly number[]) => void;
}

export interface JitHost {
  attachJit(options: JitOptions): JitRegistration;
  loadBytes(memory: string, bytes: Uint8Array, offset?: number): void;
}

/** 具体字段由生成模块或工厂泛型注解投影；这里不重复声明资源名称。 */
export interface DeviceContext<
  Props extends object = object,
  Inputs extends object = object,
  Memory extends object = object,
>
  extends JitHost, CpuHost {
  readonly props: Readonly<Props>;
  readonly inputs: Readonly<Inputs>;
  readonly memory: Readonly<Memory>;
  readonly topics: TopicBridge;
  readonly debug?: DeviceDebugAccess;
  reportError(error: unknown): void;
  /**
   * 登记本实例过程循环的合批候选；仅在该器件的同步工厂初始化期间调用。
   *
   * 返回现有 `Disposable`，重复释放安全；释放后下一次调度走普通路径。同一实例的同一
   * 过程与循环序号至多有一个活动注册。关闭合批的板仍校验配置形状与绑定。
   */
  registerProcessBatch(registration: ProcessBatchRegistration): Disposable;
}
export interface DeviceBatch<Outputs extends object = object> {
  readonly from: number;
  readonly to: number;
  readonly outputs: Readonly<Outputs>;
}
export interface DeviceAdapter<Batch extends DeviceBatch = DeviceBatch> extends Disposable {
  sync(batch: Batch): void;
}
export type DeviceFactory<
  Context extends DeviceContext = DeviceContext,
  Batch extends DeviceBatch = DeviceBatch,
> = (context: Context) => DeviceAdapter<Batch>;

/** 异构登记在库边界擦除器件泛型；工厂使用生成类型或精确的 SDK 泛型注解。 */
export interface DeviceLibraryEntry {
  readonly id: string;
  readonly model: DeviceIR;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 库边界有意擦除异构工厂的类型。
  readonly create: DeviceFactory<any, any>;
}
/** 已校验并捕获模型和登记关系的可复用库；没有运行中资源。 */
export interface DeviceLibrary {
  readonly [libraryTag]: true;
}
export declare function createDeviceLibrary(entries: readonly DeviceLibraryEntry[]): DeviceLibrary;

/** 四个 uint32，不能全零；精确数值合法性在创建前校验。 */
export type RandomState = readonly [number, number, number, number];
export type PropertyInput = number | boolean | string | null | Uint8Array;
export interface InstanceDescription {
  readonly id: string;
  readonly type: string;
  readonly props?: Readonly<Record<string, PropertyInput>>;
  readonly randomState?: RandomState;
}
export interface PinEndpoint {
  readonly instance: string;
  readonly pin: string;
}
export interface NetDescription {
  readonly id: string;
  readonly pins: readonly PinEndpoint[];
  /** 有限对地电压，0 表示地；省略时不建立理想参考。 */
  readonly voltage?: number;
}
export interface BoardDescription {
  readonly instances: readonly InstanceDescription[];
  readonly nets: readonly NetDescription[];
}
/** Guest-time sampling periods (ps) and work limits for speculative trace recording. */
export interface DirectTracePolicy {
  readonly samplePs?: number;
  readonly reviewPs?: number;
  readonly retryPs?: number;
  readonly activeWrites?: number;
  readonly activeWindows?: number;
  readonly hotVisits?: number;
  readonly maxPollingHeads?: number;
  readonly missLimit?: number;
  readonly reviewCalls?: number;
  readonly refillPs?: number;
  readonly recordingBudget?: number;
  readonly maxRecordings?: number;
  readonly maxRetryVisits?: number;
  readonly retireAfterRecordings?: number;
  readonly callsPerRound?: number;
  readonly minRoundsPerHit?: number;
  readonly maxPaths?: number;
  readonly maxBlocks?: number;
  readonly maxOperations?: number;
  readonly maxCallDepth?: number;
}

export interface BoardOptions {
  readonly directTracePolicy?: DirectTracePolicy;
  /** uint32，省略为 0；实例派生算法见 execution/random。 */
  readonly seed?: number;
  readonly execution?: 'throughput' | 'precise';
  /**
   * @deprecated Execution quantum in integer picoseconds for legacy `attachJit` and DDL process scheduling (default `10_000_000`). Single-core native `attachCpu` execution is purely event-driven and does not slice by `cpuQuantum`.
   */
  readonly cpuQuantum?: number;
  /**
   * 显式启用受调度边界约束的合批执行；省略为 `false`，存在时必须为布尔值。
   * 仅在 `execution: 'throughput'` 时生效，创建期配置错误使用 `INVALID_CONFIGURATION`。
   */
  readonly batchExecution?: boolean;
  /** Collect Direct batch diagnostics. Defaults to false, independently of batchExecution. */
  readonly directBatchDiagnostics?: boolean;
  /**
   * 启用静态网表自动板级融合；省略为 `true`，存在时必须为布尔值。
   * 仅在 `execution: 'throughput'` 时生效，创建期配置错误使用 `INVALID_CONFIGURATION`。
   */
  readonly boardFusion?: boolean;
  /**
   * 启用实验性 WebAssembly 热分片后端；省略为 `false`，存在时必须为布尔值。
   * 仅在 `execution: 'throughput'` 时生效，创建期配置错误使用 `INVALID_CONFIGURATION`。
   */
  readonly wasmShards?: boolean;
}
export type BoardStatus = 'ready' | 'faulted' | 'disposed';
export type RuntimePhase =
  | 'library'
  | 'assembly'
  | 'initialize'
  | 'execute'
  | 'translate'
  | 'sync'
  | 'topic'
  | 'dispose'
  | 'host'
  | 'report';
export type RuntimeDiagnosticCode =
  | 'INVALID_CONFIGURATION'
  | 'MODEL_VALIDATION_FAILED'
  | 'RESOURCE_ALLOCATION_FAILED'
  | 'INVALID_ELECTRICAL_PARAMETER'
  | 'CONFLICTING_REFERENCE'
  | 'ELECTRICAL_SOLVE_FAILED'
  | 'CHANNEL_CONSUMER_CONFLICT'
  | 'INVALID_CALL_STATE'
  | 'OBJECT_DISPOSED'
  | 'BOARD_FAULTED'
  | 'INVALID_BINDING'
  | 'MODEL_EXECUTION_FAILED'
  | 'JIT_FAILED'
  | 'DEVICE_CALLBACK_FAILED'
  | 'ASYNC_HOOK_RESULT'
  | 'CHANNEL_OVERFLOW'
  | 'REPORTED_ERROR'
  | 'CLEANUP_FAILED'
  | 'STALE_REPORT'
  | 'HOST_LISTENER_FAILED';

/** cause 保留原异常引用；只读约束不要求冻结宿主异常对象。 */
export interface RuntimeDiagnostic {
  readonly code: RuntimeDiagnosticCode;
  readonly message: string;
  readonly phase: RuntimePhase;
  readonly time: number | null;
  readonly instanceId?: string;
  readonly resource?: string;
  readonly path?: InputPath;
  readonly source?: SourceInfo;
  readonly cause?: unknown;
  readonly related: readonly RuntimeDiagnostic[];
}
export class SimulationError extends Error {
  readonly code: RuntimeDiagnosticCode;
  readonly diagnostic: RuntimeDiagnostic;
  readonly related: readonly RuntimeDiagnostic[];
  constructor(diagnostic: RuntimeDiagnostic) {
    super(diagnostic.message);
    this.name = 'SimulationError';
    this.code = diagnostic.code;
    this.diagnostic = diagnostic;
    this.related = diagnostic.related;
  }
}

export interface BoardPinSample {
  readonly instanceId: string;
  readonly pin: string;
  readonly voltage: number | null;
  readonly level: 'low' | 'high' | 'unknown';
  readonly status: 'valid' | 'floating';
}

export type DirectBatchBindingDeclineReason =
  | 'invalidMark'
  | 'missingMember'
  | 'unsupportedMember'
  | 'unsupportedSummary'
  | 'writeSet'
  | 'conflict'
  | 'stale';

export type DirectBatchRuntimeDeclineReason =
  'scheduler' | 'resource' | 'stale' | 'none' | 'result';

export interface DirectBatchDeclines {
  /** Rejected marks or bindings; may include repeated checks of the same entry. */
  readonly binding: Readonly<Partial<Record<DirectBatchBindingDeclineReason, number>>>;
  /** Declines after reaching an installed candidate. Does not count skipped cooldown entries. */
  readonly runtime: Readonly<Partial<Record<DirectBatchRuntimeDeclineReason, number>>>;
}

export interface DirectBatchEntryStats {
  readonly pc: number;
  /** Trials of installed candidates, including trials that declined. */
  readonly attempts: number;
  readonly hits: number;
  /** Equivalent original instructions reported by successful summaries. */
  readonly instructions: number;
  readonly advancedPs: number;
  readonly declined: DirectBatchDeclines;
  /** First successful batch after one or more Direct checkpoint publications for this JIT. */
  readonly reentries: number;
}

/** Cumulative diagnostics for one JIT registration, including PCs omitted from entries. */
export interface DirectBatchStats extends Omit<DirectBatchEntryStats, 'pc'> {
  readonly instanceId: string;
  readonly entry: string;
  readonly directCompiles: number;
  readonly directCalls: number;
  readonly directFallbacks: number;
  /** Generic JIT instructions started, including precise execution and boards with multiple JITs. */
  readonly directGenericInstructions: number;
  /** Entries into the Direct publish checkpoint, including checkpoints that yielded. */
  readonly publications: number;
  /** Up to the first 64 candidate PCs observed, in encounter order. */
  readonly entries: readonly DirectBatchEntryStats[];
}

export interface Board extends Disposable {
  readonly time: number;
  readonly status: BoardStatus;
  readonly topics: TopicBridge;
  readonly onDidError: Event<RuntimeDiagnostic>;
  readonly onDidDiagnostic: Event<RuntimeDiagnostic>;
  readonly onDidTrap: Event<BoardTrapEvent>;
  runUntil(target: number): void;
  resetInstance(instanceId: string): void;
  /** An independent frozen snapshot of active registrations while idle; undefined unless diagnostics were enabled. */
  readDirectBatchStats(): readonly DirectBatchStats[] | undefined;
  readPinSamples?(): readonly BoardPinSample[];
}
/** 同步捕获配置、建立资源与调用工厂；成功后才返回 ready 板。 */
export declare function createBoard(
  library: DeviceLibrary,
  description: BoardDescription,
  options?: BoardOptions,
): Board;
