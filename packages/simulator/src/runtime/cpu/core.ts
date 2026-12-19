import {
  CCB_ATTENTION_OFF,
  CCB_BURST_END_PS_OFF,
  CCB_CLOCK_BASE_PS_OFF,
  CCB_CODE_EPOCH_OFF,
  CCB_CYCLES_LEFT_OFF,
  CCB_CYCLE_PS_OFF,
  CCB_DEFERRED_PIN_DIRTY_OFF,
  CCB_EXCL_VALID_OFF,
  CCB_INSN_COUNT_OFF,
  CCB_IRQ_ENABLED_OFF,
  CCB_IRQ_PENDING_OFF,
  CCB_PC_OFF,
  CCB_RUN_STATE_OFF,
  CPU_ATTN_DEBUG,
  CPU_ATTN_PIN_FLUSH,
  CPU_ATTN_RESCHED,
  CPU_DISPATCH_ENTRIES,
  CPU_DISPATCH_MASK,
  CPU_EXIT_ATTENTION,
  CPU_EXIT_HALT,
  CPU_EXIT_PIN_FLUSH,
  CPU_EXIT_QUANTUM_END,
  CPU_EXIT_SLEEP,
  CPU_EXIT_TRAP,
  CPU_RUN_ACTIVE,
  CPU_RUN_HALT,
  CPU_RUN_RESET,
  CPU_RUN_SLEEP,
  CPU_WASM_TIER2_BUDGET_SYNC,
  CpuIrSessionBuilder,
  CpuOp,
  CpuWasmArtifactCache,
  IR_STRIDE,
  PIN_CONNECTED_AND_LEVEL_OFF,
  PIN_DRIVE_CODE_OFF,
  Tier0Interpreter,
  buildCpuBlock,
  compileBody,
  compileCpuBlocksToWasm,
  compileCpuBlocksToWasmAsync,
  computeCpuArenaLayout,
  createCpuArenaViews,
  createCpuTrampoline,
  createSynchronousFunctionLibrary,
  detectCpuWasmSyncBudget,
  detectWasmTailCallSupport,
  getWasmHostApi,
  instantiateCpuArtifact,
  lookupCachedCpuWasm,
  optimizeCpuBlock,
  type CompileCpuWasmOptions,
  type CpuArenaLayout,
  type CpuArenaViews,
  type CpuBlock,
  type CpuCompiledArtifact,
  type CpuCompiledInstance,
  type CpuCoreSpec,
  type CpuMmioProfile,
  type CpuRegLayout,
  type CpuRuntimeCallbacks,
  type CpuSpaceLayout,
  type CpuTrampolineInstance,
  type DirectJitFrame,
  type SynchronousBoundLibrary,
  type SynchronousFunctionLibrary,
  type WasmMemoryHandle,
  type WasmSwitchedBridge,
  type WasmTableHandle,
} from '@mica-js/compiler';
import {
  validateJitFunctions,
  type DeclarationIR,
  type DeviceIR,
  type RegionIR,
} from '@mica-js/device-model';
import type {
  BoardTrapEvent,
  CpuAddressSpace,
  CpuAddressSpaceOptions,
  CpuBoundState,
  CpuClockDomain,
  CpuClockDomainOptions,
  CpuCoreHandle,
  CpuCoreOptions,
  CpuExecutionStats,
  CpuRegistration,
  Disposable,
} from '../../types';
import type { ElectricalPin, ResistorBranch } from '../../electrical';
import type { BoardFusionPlan, SwitchedNet } from '../board-fusion';
import type { DigitalNetBank } from '../digital-net-bank';
import type { Instance, InstanceBoard } from '../instance';
import type { JitRuntimeHost } from '../jit/stats';
import { ProfilerBucket, type RuntimeProfiler } from '../profiler';
import type { DirectJitLayout, ResourceSlot } from '../state';
import { createBoardWasmBridge } from '../wasm-bridge';
import { dataObject, identity } from '../../values';
import { CpuAddressSpaceImpl, type CpuSpaceSlowHost } from './address-space';
import { CpuClockDomainImpl, type ClockAttachedCore } from './clock';
import { CpuDebugControllerImpl, createCpuDebugState, type CpuDebugState } from './debug';

const SHARED_WASM_CACHE = new CpuWasmArtifactCache();
const SHARED_TIER0 = new Tier0Interpreter();
const SHARED_IR_BUILDER = new CpuIrSessionBuilder();

/** Returns the shared CPU JIT Wasm artifact cache (supports persistent store attachment and bundle serialization). */
export function getCpuWasmArtifactCache(): CpuWasmArtifactCache {
  return SHARED_WASM_CACHE;
}

interface CompiledModelFnBundle {
  readonly names: readonly string[];
  readonly allFns: ReadonlyMap<string, RegionIR>;
  readonly library: SynchronousFunctionLibrary;
}
const compiledModelFnCache = new WeakMap<DeviceIR, WeakMap<object, CompiledModelFnBundle>>();

const TIER1_THRESHOLD = 8;
const TIER2_THRESHOLD = 64;
const MAX_TIER2_BLOCKS = 96;
const INTERNAL_ATTENTION_MASK = CPU_ATTN_PIN_FLUSH | CPU_ATTN_RESCHED | CPU_ATTN_DEBUG;
const HIGH_RAIL_NAMES = ['VDD', 'VCC', 'VDD1', 'VDDD', 'VDDP3', 'VDDA', 'VREF'];
const LOW_RAIL_NAMES = ['VSS', 'GND', 'VSS1', 'VSSD', 'VSSP', 'VSSA'];

const EMPTY_BRANCHES: readonly ResistorBranch[] = Object.freeze([]);
const SCRATCH_RUNNABLE: CpuCoreImpl[] = [];
const SCRATCH_READY: CpuCoreImpl[] = [];
const ADAPTIVE_MULTI_CORE_QUANTUM = new WeakMap<CpuSchedulerBoardHost, number>();

interface CpuBridgeBoardHost extends CpuSchedulerBoardHost {
  readonly switchedNetBySlot: readonly (SwitchedNet | undefined)[];
  readonly constantPinSwitchedNets: readonly (readonly SwitchedNet[] | undefined)[];
  readonly sampleSlotsBySlot: readonly ResourceSlot[];
  readonly electricalSlots: ReadonlyMap<ElectricalPin, number>;
  readonly bridgeStructuralEpoch: number;
  readonly versionEpochBox: Float64Array;
  readonly fusionPlan: BoardFusionPlan;
  readonly digitalNetBank?: DigitalNetBank | undefined;
  readonly profiler?: RuntimeProfiler | undefined;
  hasSwitchedObservers(net: SwitchedNet): boolean;
  noteSwitchedSolve(): void;
  settleSwitchedNetInPlace(net: SwitchedNet): boolean;
  trySkipSingleWriteFusedEdge(
    net: SwitchedNet,
    writtenPin: ElectricalPin,
    writtenIntent: readonly ResistorBranch[],
    cachedSamples?: readonly ElectricalPin['sample'][],
  ): 0 | 1 | 2;
  stageFusedSwitched(net: SwitchedNet): boolean;
  settleFusedSwitched(time: number, callerInstance?: Instance): boolean;
}

function writeBurstEndPs(
  views: CpuArenaViews,
  ccb: number,
  startPs: number,
  fullCycles: number,
  cyclePs: number,
): number {
  if (startPs <= Number.MAX_SAFE_INTEGER) {
    const baseOff32 = (ccb + CCB_CLOCK_BASE_PS_OFF) >>> 2;
    views.u32[baseOff32] = startPs >>> 0;
    views.u32[baseOff32 + 1] = Math.floor(startPs / 4294967296) >>> 0;
  } else {
    views.i64[(ccb + CCB_CLOCK_BASE_PS_OFF) >>> 3] = BigInt(startPs);
  }
  const endPs = startPs + fullCycles * cyclePs;
  if (endPs <= Number.MAX_SAFE_INTEGER) {
    const off32 = (ccb + CCB_BURST_END_PS_OFF) >>> 2;
    views.u32[off32] = endPs >>> 0;
    views.u32[off32 + 1] = Math.floor(endPs / 4294967296) >>> 0;
    return endPs;
  }
  views.i64[(ccb + CCB_BURST_END_PS_OFF) >>> 3] =
    BigInt(startPs) + BigInt(fullCycles) * BigInt(cyclePs);
  return endPs;
}

interface CompiledBlockEntry {
  readonly block: CpuBlock;
  readonly codeMemory: string;
  readonly codeOffset: number;
  readonly codeEndOffset: number;
  readonly insnPcs: readonly { readonly cycleOff: number; readonly pc: number }[];
  readonly readsPins: readonly number[];
  readonly writesPins: boolean;
  readonly hasDynamicNonDirectMem: boolean;
  readonly constMmioAddrs: ReadonlySet<number> | undefined;
  execCount: number;
  tier1?: CpuCompiledInstance | undefined;
  tier2?: CpuCompiledInstance | undefined;
  tier1CodeEpoch?: number | undefined;
  tier2CodeEpoch?: number | undefined;
  tier1Attempted: boolean;
  tier2Attempted: boolean;
  tier2MemberPcs?: readonly number[] | undefined;
  asyncTier2Pending?: boolean | undefined;
  pendingTier2Artifact?: CpuCompiledArtifact | undefined;
  pendingTier2Members?: readonly number[] | undefined;
  pendingTier2CodeEpoch?: number | undefined;
  pendingTier2MmioVersion?: number | undefined;
  usedFlashMemories?: readonly string[] | undefined;
  dynamicTargets?: number[] | undefined;
  dynamicTargetHits?: Map<number, number> | undefined;
  tableSlot: number;
  tableSlotVersion: number;
}

const DEFAULT_MODEL_FN_BUILDER = (): readonly Extract<DeclarationIR, { kind: 'function' }>[] => [];

interface PinBinding {
  readonly index: number;
  readonly name: string;
  readonly pin: ElectricalPin;
  readonly electricalSlot: number;
  arenaOffset: number;
  lastSyncedDriveCode: number;
  lastSyncedIntent: readonly ResistorBranch[] | undefined;
}

function defaultResistance(ohms?: number): number {
  if (ohms === undefined) return 25;
  if (typeof ohms !== 'number' || !Number.isFinite(ohms) || ohms < 0.001 || ohms > 1_000_000_000) {
    throw new RangeError(`Invalid pin resistance ${String(ohms)}`);
  }
  return ohms;
}

function writeRegArena(views: CpuArenaViews, reg: CpuRegLayout, value: number | bigint): void {
  if (reg.constZero) return;
  const off = reg.byteOffset;
  switch (reg.type) {
    case 'u8':
      views.u8[off] = Number(value) & 0xff;
      break;
    case 'u16':
      views.dv.setUint16(off, Number(value) & 0xffff, true);
      break;
    case 'u32':
      views.u32[off >>> 2] = Number(value) >>> 0;
      break;
    case 'u64':
      views.u64[off >>> 3] =
        typeof value === 'bigint' ? BigInt.asUintN(64, value) : BigInt(Math.trunc(value));
      break;
    case 'f32':
      views.f32[off >>> 2] = Number(value);
      break;
    case 'f64':
      views.f64[off >>> 3] = Number(value);
      break;
  }
}

export function readRegArena(views: CpuArenaViews, reg: CpuRegLayout): number | bigint {
  if (reg.constZero) return reg.kind === 'i64' ? 0n : 0;
  const off = reg.byteOffset;
  switch (reg.type) {
    case 'u8':
      return views.u8[off]!;
    case 'u16':
      return views.dv.getUint16(off, true);
    case 'u32':
      return views.u32[off >>> 2]!;
    case 'u64':
      return views.u64[off >>> 3]!;
    case 'f32':
      return views.f32[off >>> 2]!;
    case 'f64':
      return views.f64[off >>> 3]!;
  }
}

function runStateCode(state: 'run' | 'sleep' | 'halt' | 'reset'): number {
  switch (state) {
    case 'run':
      return CPU_RUN_ACTIVE;
    case 'sleep':
      return CPU_RUN_SLEEP;
    case 'halt':
      return CPU_RUN_HALT;
    case 'reset':
      return CPU_RUN_RESET;
  }
}

function parseInsnPcs(
  block: CpuBlock,
): readonly { readonly cycleOff: number; readonly pc: number }[] {
  const out: { cycleOff: number; pc: number }[] = [];
  const { tape, opCount } = block;
  for (let i = 0; i < opCount; i++) {
    const base = i * IR_STRIDE;
    if (tape[base] === CpuOp.INSN_MARK) {
      out.push({ cycleOff: tape[base + 4]!, pc: tape[base + 1]! >>> 0 });
    }
  }
  return out;
}

function parsePinReads(block: CpuBlock): readonly number[] {
  const set = new Set<number>();
  const { tape, opCount } = block;
  for (let i = 0; i < opCount; i++) {
    const base = i * IR_STRIDE;
    if (tape[base] === CpuOp.READ_PIN) set.add(tape[base + 2]!);
  }
  return [...set];
}

function parsePinWrites(block: CpuBlock): boolean {
  const { tape, opCount } = block;
  for (let i = 0; i < opCount; i++) {
    if (tape[i * IR_STRIDE] === CpuOp.WRITE_PIN) return true;
  }
  return false;
}

function parseBlockMmioMetadata(
  layout: CpuArenaLayout,
  block: CpuBlock,
): {
  readonly hasDynamicNonDirectMem: boolean;
  readonly constMmioAddrs: ReadonlySet<number> | undefined;
} {
  const { tape, opCount } = block;
  const constVals = new Map<number, number>();
  let hasDynamicNonDirectMem = false;
  let constMmioAddrs: Set<number> | undefined;

  for (let i = 0; i < opCount; i++) {
    const base = i * IR_STRIDE;
    const op = tape[base]!;
    if (op === CpuOp.CONST_I32) {
      constVals.set(tape[base + 1]!, tape[base + 2]! | 0);
    } else if (op === CpuOp.COPY) {
      const cv = constVals.get(tape[base + 2]!);
      if (cv !== undefined) constVals.set(tape[base + 1]!, cv);
    } else if (
      op === CpuOp.LOAD ||
      op === CpuOp.LOAD_LINK ||
      op === CpuOp.STORE ||
      op === CpuOp.STORE_COND ||
      op === CpuOp.ATOMIC_CMPSWAP
    ) {
      const spaceIdx =
        op === CpuOp.LOAD || op === CpuOp.LOAD_LINK ? tape[base + 3]! : tape[base + 1]!;
      const space = layout.spaces[spaceIdx];
      if (space === undefined || space.directMode) continue;
      const addrCv = constVals.get(tape[base + 2]!);
      if (addrCv !== undefined) {
        const addr = (addrCv & space.addressMask) >>> 0;
        if (constMmioAddrs === undefined) constMmioAddrs = new Set();
        constMmioAddrs.add(addr);
      } else {
        hasDynamicNonDirectMem = true;
      }
    }
  }
  return { hasDynamicNonDirectMem, constMmioAddrs };
}

function entryContainsSitePc(entry: CompiledBlockEntry, sitePc: number): boolean {
  if (entry.block.entryPc >>> 0 === sitePc) return true;
  const insns = entry.insnPcs;
  for (let i = 0; i < insns.length; i++) {
    if (insns[i]!.pc === sitePc) return true;
  }
  return false;
}

export class CpuCoreImpl implements ClockAttachedCore {
  readonly id: string;
  readonly isaId: string;
  readonly clock: CpuClockDomainImpl;
  readonly codeSpace: CpuAddressSpaceImpl;
  readonly dataSpaces: ReadonlyMap<string, CpuAddressSpaceImpl>;
  readonly allSpaces: readonly CpuAddressSpaceImpl[];
  readonly endianness: 'little' | 'big';
  readonly regSpecs: readonly CpuCoreSpec['registers'][number][];
  readonly flagSpecs: readonly CpuCoreSpec['flags'][number][];
  readonly handle: CpuCoreHandle;
  readonly debugState: CpuDebugState;

  index = 0;
  ccbOffset = 0;
  active = true;
  disposed = false;
  localTimePs = 0;
  runState: 'run' | 'sleep' | 'halt' | 'reset' = 'run';
  attentionMask = 0;
  irqPendingMask = 0;
  irqEnabledMask = 0;

  private layout!: CpuArenaLayout;
  private coreLayout!: CpuArenaLayout['cores'][number];
  private views!: CpuArenaViews;
  private wasmMemory!: WasmMemoryHandle;
  private tier0DebugLayout: CpuArenaLayout | undefined;

  private readonly regCache = new Map<string, number | bigint>();
  private readonly flagCache = new Map<string, 0 | 1>();
  private pcName: string;
  private pcValue = 0;
  private resPool: number[] = [];

  private readonly blockCache = new Map<number, CompiledBlockEntry>();
  private readonly singleInsnCache = new Map<number, CompiledBlockEntry>();
  private readonly trackedCodeMemories = new Set<string>();
  private readonly fastDispatch = new Array<CompiledBlockEntry | undefined>(1024).fill(undefined);
  private readonly mmioProfiles = new Map<number, CpuMmioProfile>();
  private readonly mmioProfileKeys = new Set<string>();
  private readonly pendingTier2Heads = new Set<CompiledBlockEntry>();
  private mmioProfileVersion = 0;
  private codeWriteEpoch = 0;
  private hasFlashPeBlocks = false;
  private wasmCacheHits = 0;
  private wasmTable: WasmTableHandle | undefined;
  private trampoline: CpuTrampolineInstance | undefined;
  private tailCallEnabled = false;
  private nextTableSlot = 1;
  private dispatchTableVersion = 1;

  private activeBurstBlock: CompiledBlockEntry | undefined;
  private activeBurstStartPs = 0;
  private activeBurstFullCycles = 0;
  private activeBurstCyclePs = 0;
  private activeBurstCycleOff = 0;
  private activeBurstHorizonPs = 0;
  private activeBurstExternalEffect = false;
  private activeBurstInWasm = false;
  private activeBurstInTrampoline = false;
  private pendingTrap: BoardTrapEvent | undefined;
  private callbacks!: CpuRuntimeCallbacks;
  private debugController: CpuDebugControllerImpl | undefined;
  private readonly wasmAvailable = getWasmHostApi() !== undefined;

  constructor(
    readonly runtime: CpuInstanceRuntime,
    readonly options: CpuCoreOptions,
    clock: CpuClockDomainImpl,
    codeSpace: CpuAddressSpaceImpl,
    dataSpaces: ReadonlyMap<string, CpuAddressSpaceImpl>,
  ) {
    this.id = options.id;
    this.isaId = options.isaId;
    this.clock = clock;
    this.codeSpace = codeSpace;
    this.dataSpaces = dataSpaces;

    const seenSpaces = new Set<CpuAddressSpaceImpl>([codeSpace]);
    for (const s of dataSpaces.values()) seenSpaces.add(s);
    this.allSpaces = [...seenSpaces];

    this.endianness = options.endianness ?? 'little';
    this.regSpecs = options.registers;
    this.flagSpecs = options.flags ?? [];
    this.debugState = createCpuDebugState();

    let pcName = '';
    for (const reg of this.regSpecs) {
      const init = reg.constZero
        ? reg.type === 'u64'
          ? 0n
          : 0
        : (reg.initial ?? (reg.type === 'u64' ? 0n : 0));
      this.regCache.set(reg.name, init);
      if (reg.role === 'pc') {
        pcName = reg.name;
        this.pcValue = Number(init) >>> 0;
      }
    }
    this.pcName = pcName;
    for (const flag of this.flagSpecs) {
      this.flagCache.set(flag.name, flag.initial ?? 0);
    }

    const handleObj = {
      requestAttention: (mask: number): void => {
        this.assertUsable();
        this.markCallerCrossCoreEffect();
        const m = mask | 0;
        this.attentionMask |= m;
        if (this.views !== undefined) {
          this.views.u32[(this.ccbOffset + CCB_ATTENTION_OFF) >>> 2] = this.attentionMask >>> 0;
        }
        if ((m & ~INTERNAL_ATTENTION_MASK) !== 0 && this.runState === 'sleep') {
          this.setRunState('run');
          const wakeTime = this.resolveCallerTimePs();
          if (this.localTimePs < wakeTime) {
            this.localTimePs = wakeTime;
          }
          for (const peer of this.runtime.board.cpuCores) {
            if (peer !== this && peer.isActive() && peer.activeBurstBlock !== undefined) {
              peer.flagReschedule();
            }
          }
        }
      },
      clearAttention: (mask: number): void => {
        this.assertUsable();
        this.markCallerCrossCoreEffect();
        this.attentionMask &= ~(mask | 0);
        if (this.views !== undefined) {
          this.views.u32[(this.ccbOffset + CCB_ATTENTION_OFF) >>> 2] = this.attentionMask >>> 0;
        }
      },
      setIrqPending: (mask: number): void => {
        this.assertUsable();
        this.markCallerCrossCoreEffect();
        this.irqPendingMask = (this.irqPendingMask | (mask | 0)) >>> 0;
        if (this.views !== undefined) {
          this.views.u32[(this.ccbOffset + CCB_IRQ_PENDING_OFF) >>> 2] = this.irqPendingMask >>> 0;
        }
        if ((this.irqPendingMask & this.irqEnabledMask) !== 0 && this.runState === 'sleep') {
          this.setRunState('run');
          const wakeTime = this.resolveCallerTimePs();
          if (this.localTimePs < wakeTime) {
            this.localTimePs = wakeTime;
          }
          for (const peer of this.runtime.board.cpuCores) {
            if (peer !== this && peer.isActive() && peer.activeBurstBlock !== undefined) {
              peer.flagReschedule();
            }
          }
        }
      },
      clearIrqPending: (mask: number): void => {
        this.assertUsable();
        this.markCallerCrossCoreEffect();
        this.irqPendingMask = (this.irqPendingMask & ~(mask | 0)) >>> 0;
        if (this.views !== undefined) {
          this.views.u32[(this.ccbOffset + CCB_IRQ_PENDING_OFF) >>> 2] = this.irqPendingMask >>> 0;
        }
      },
      setIrqEnabled: (mask: number): void => {
        this.assertUsable();
        this.markCallerCrossCoreEffect();
        this.irqEnabledMask = (mask | 0) >>> 0;
        if (this.views !== undefined) {
          this.views.u32[(this.ccbOffset + CCB_IRQ_ENABLED_OFF) >>> 2] = this.irqEnabledMask >>> 0;
        }
        if ((this.irqPendingMask & this.irqEnabledMask) !== 0 && this.runState === 'sleep') {
          this.setRunState('run');
          const wakeTime = this.resolveCallerTimePs();
          if (this.localTimePs < wakeTime) {
            this.localTimePs = wakeTime;
          }
          for (const peer of this.runtime.board.cpuCores) {
            if (peer !== this && peer.isActive() && peer.activeBurstBlock !== undefined) {
              peer.flagReschedule();
            }
          }
        }
      },
      readReg: (name: string): number | bigint => {
        this.assertUsable();
        return this.readReg(name);
      },
      writeReg: (name: string, value: number | bigint): void => {
        this.assertUsable();
        this.markCallerCrossCoreEffect();
        this.writeReg(name, value);
      },
      readFlag: (name: string): 0 | 1 => {
        this.assertUsable();
        return this.readFlag(name);
      },
      writeFlag: (name: string, value: 0 | 1): void => {
        this.assertUsable();
        this.markCallerCrossCoreEffect();
        this.writeFlag(name, value);
      },
      sleep: (): void => {
        this.assertUsable();
        this.markCallerCrossCoreEffect();
        this.setRunState('sleep');
      },
      halt: (): void => {
        this.assertUsable();
        this.markCallerCrossCoreEffect();
        this.setRunState('halt');
      },
      resume: (): void => {
        this.assertUsable();
        this.markCallerCrossCoreEffect();
        if (this.runState === 'sleep' || this.runState === 'halt') {
          this.setRunState('run');
          const wakeTime = this.resolveCallerTimePs();
          if (this.localTimePs < wakeTime) {
            this.localTimePs = wakeTime;
          }
          for (const peer of this.runtime.board.cpuCores) {
            if (peer !== this && peer.isActive() && peer.activeBurstBlock !== undefined) {
              peer.flagReschedule();
            }
          }
        }
      },
      reset: (pc?: number): void => {
        this.assertUsable();
        this.markCallerCrossCoreEffect();
        this.resetState(pc);
      },
    };
    Object.defineProperties(handleObj, {
      id: { get: () => this.id, enumerable: true },
      pc: {
        get: () => {
          this.assertUsable();
          return this.readPc();
        },
        enumerable: true,
      },
      runState: {
        get: () => {
          this.assertUsable();
          return this.runState;
        },
        enumerable: true,
      },
    });
    this.handle = Object.freeze(handleObj as unknown as CpuCoreHandle);
  }

  get currentTimePs(): () => number {
    return () => this.currentInstructionTimePs();
  }

  getOrCreateDebugController(): CpuDebugControllerImpl {
    this.debugController ??= new CpuDebugControllerImpl(
      this.runtime.board,
      this.runtime.instance,
      this,
    );
    return this.debugController;
  }

  assertUsable(): void {
    this.runtime.board.assertAlive(this.runtime.instance);
    if (this.disposed || !this.active) {
      throw this.runtime.board.error(
        'OBJECT_DISPOSED',
        `CpuCore "${this.id}" is disposed`,
        this.runtime.instance,
      );
    }
  }

  isActive(): boolean {
    return this.active && !this.disposed && this.runtime.instance.valid;
  }

  toCoreSpec(): CpuCoreSpec {
    const dataSpaceNames: Record<string, string> = {};
    for (const [alias, space] of this.dataSpaces) {
      dataSpaceNames[alias] = space.name;
    }
    return {
      id: this.id,
      isaId: this.isaId,
      codeSpace: this.codeSpace.name,
      dataSpaces: dataSpaceNames,
      endianness: this.endianness,
      registers: this.regSpecs,
      flags: this.flagSpecs,
    };
  }

  bindArena(
    layout: CpuArenaLayout,
    coreIndex: number,
    views: CpuArenaViews,
    wasmMemory: WasmMemoryHandle,
  ): void {
    this.layout = layout;
    this.index = coreIndex;
    this.coreLayout = layout.cores[coreIndex]!;
    this.ccbOffset = this.coreLayout.ccbOffset;
    this.views = views;
    this.wasmMemory = wasmMemory;
    this.tier0DebugLayout = undefined;
    this.localTimePs = this.runtime.board.time;

    views.u32[(this.ccbOffset + CCB_CYCLE_PS_OFF) >>> 2] = this.clock.rawCyclePs >>> 0;
    views.u32[(this.ccbOffset + CCB_RUN_STATE_OFF) >>> 2] = runStateCode(this.runState);
    views.u32[(this.ccbOffset + CCB_ATTENTION_OFF) >>> 2] = this.attentionMask >>> 0;
    views.u32[(this.ccbOffset + CCB_IRQ_PENDING_OFF) >>> 2] = this.irqPendingMask >>> 0;
    views.u32[(this.ccbOffset + CCB_IRQ_ENABLED_OFF) >>> 2] = this.irqEnabledMask >>> 0;
    views.u32[(this.ccbOffset + CCB_CODE_EPOCH_OFF) >>> 2] = this.codeWriteEpoch >>> 0;
    views.u32[(this.ccbOffset + CCB_DEFERRED_PIN_DIRTY_OFF) >>> 2] = 0;
    views.u64[(this.ccbOffset + CCB_INSN_COUNT_OFF) >>> 3] = 0n;

    for (const reg of this.coreLayout.registers) {
      if (reg.constZero || reg.aliasBaseIndex >= 0) continue;
      const val = this.regCache.get(reg.name) ?? reg.initial;
      writeRegArena(views, reg, val);
    }
    for (const flag of this.coreLayout.flags) {
      views.u8[flag.byteOffset] = this.flagCache.get(flag.name) ?? flag.initial;
    }
    views.u32[(this.ccbOffset + CCB_PC_OFF) >>> 2] = this.readPc() >>> 0;

    if (this.wasmAvailable) {
      const wasmApi = getWasmHostApi();
      if (wasmApi !== undefined) {
        this.tailCallEnabled = detectWasmTailCallSupport();
        this.wasmTable = new wasmApi.Table({ initial: 256, element: 'anyfunc' });
        this.trampoline = createCpuTrampoline(
          wasmMemory,
          this.wasmTable,
          this.tailCallEnabled ? this.coreLayout : undefined,
        );
      }
    }
    this.clearDispatchTable();

    this.callbacks = this.createCallbacks();
  }

  private clearDispatchTable(): void {
    this.dispatchTableVersion++;
    this.nextTableSlot = 1;
    if (this.views === undefined || this.coreLayout === undefined) return;
    const baseOff32 = this.coreLayout.dispatchTableOffset >>> 2;
    const { u32, i32 } = this.views;
    for (let i = 0; i < CPU_DISPATCH_ENTRIES; i++) {
      const off32 = baseOff32 + i * 2;
      u32[off32] = 0xffff_ffff;
      i32[off32 + 1] = 0;
    }
  }

  private registerDispatchSlot(entry: CompiledBlockEntry, inst: CpuCompiledInstance): number {
    if (this.wasmTable === undefined || this.views === undefined || this.coreLayout === undefined) {
      return 0;
    }
    let slot = entry.tableSlot;
    if (slot <= 0 || entry.tableSlotVersion !== this.dispatchTableVersion) {
      slot = this.nextTableSlot++;
      if (slot >= 4096) {
        this.clearDispatchTable();
        slot = this.nextTableSlot++;
      }
      while (slot >= this.wasmTable.length) {
        this.wasmTable.grow(256);
      }
      entry.tableSlot = slot;
      entry.tableSlotVersion = this.dispatchTableVersion;
    }
    this.wasmTable.set(
      slot,
      this.tailCallEnabled && inst.rawRunTailFn !== undefined ? inst.rawRunTailFn : inst.rawRunFn,
    );
    const idx = (entry.block.entryPc >>> 1) & CPU_DISPATCH_MASK;
    const off32 = (this.coreLayout.dispatchTableOffset + idx * 8) >>> 2;
    this.views.u32[off32] = entry.block.entryPc >>> 0;
    this.views.i32[off32 + 1] = slot;
    return slot;
  }

  private unregisterDispatchSlot(entry: CompiledBlockEntry): void {
    if (this.views === undefined || this.coreLayout === undefined) return;
    const pc = entry.block.entryPc >>> 0;
    const idx = (pc >>> 1) & CPU_DISPATCH_MASK;
    const off32 = (this.coreLayout.dispatchTableOffset + idx * 8) >>> 2;
    if (this.views.u32[off32] === pc) {
      this.views.u32[off32] = 0xffff_ffff;
      this.views.i32[off32 + 1] = 0;
    }
  }

  private invalidateBlocksForMmioProfile(profile: CpuMmioProfile): boolean {
    const affectedEntryPcs = new Set<number>();
    const sitePc = profile.sitePc !== undefined ? profile.sitePc >>> 0 : undefined;
    const addr = profile.addr >>> 0;

    for (const entry of this.blockCache.values()) {
      const matchesSite =
        sitePc !== undefined ? entryContainsSitePc(entry, sitePc) : entry.hasDynamicNonDirectMem;
      const matchesConst = entry.constMmioAddrs !== undefined && entry.constMmioAddrs.has(addr);
      if (matchesSite || matchesConst) {
        affectedEntryPcs.add(entry.block.entryPc >>> 0);
      }
    }
    if (affectedEntryPcs.size === 0) return false;

    let invalidatedCompiled = false;
    for (const entry of this.blockCache.values()) {
      const entryPc = entry.block.entryPc >>> 0;
      let hit = affectedEntryPcs.has(entryPc);
      if (!hit && entry.tier2MemberPcs !== undefined) {
        const members = entry.tier2MemberPcs;
        for (let i = 0; i < members.length; i++) {
          if (affectedEntryPcs.has(members[i]!)) {
            hit = true;
            break;
          }
        }
      }
      if (hit) {
        if (entry.tier1 !== undefined || entry.tier2 !== undefined) {
          invalidatedCompiled = true;
        }
        entry.tier1 = undefined;
        entry.tier1CodeEpoch = undefined;
        entry.tier1Attempted = false;
        entry.tier2 = undefined;
        entry.tier2CodeEpoch = undefined;
        entry.tier2Attempted = false;
        entry.tier2MemberPcs = undefined;
        entry.asyncTier2Pending = false;
        entry.pendingTier2Artifact = undefined;
        entry.pendingTier2Members = undefined;
        this.pendingTier2Heads.delete(entry);
        this.unregisterDispatchSlot(entry);
      }
    }
    return invalidatedCompiled;
  }

  updateCyclePsInArena(cyclePs: number): void {
    if (this.views !== undefined) {
      this.views.u32[(this.ccbOffset + CCB_CYCLE_PS_OFF) >>> 2] = cyclePs >>> 0;
    }
    if (this.activeBurstBlock !== undefined) {
      // Raise an unmasked attention bit so mid-block INSN_MARK exits before the next instruction
      // executes with a stale activeBurstCyclePs.
      this.activeBurstExternalEffect = true;
      this.attentionMask |= CPU_ATTN_PIN_FLUSH | CPU_ATTN_RESCHED;
      if (this.views !== undefined) {
        this.views.u32[(this.ccbOffset + CCB_ATTENTION_OFF) >>> 2] = this.attentionMask >>> 0;
      }
    }
  }

  flagReschedule(): void {
    this.attentionMask |= CPU_ATTN_RESCHED;
    if (this.views !== undefined) {
      this.views.u32[(this.ccbOffset + CCB_ATTENTION_OFF) >>> 2] = this.attentionMask >>> 0;
    }
  }

  flagRescheduleIfBefore(duePs: number): void {
    if (this.activeBurstBlock === undefined || duePs < this.activeBurstHorizonPs) {
      this.flagReschedule();
    }
  }

  readPc(): number {
    if (this.views !== undefined && this.coreLayout !== undefined) {
      return (
        Number(readRegArena(this.views, this.coreLayout.registers[this.coreLayout.pcRegIndex]!)) >>>
        0
      );
    }
    return this.pcValue >>> 0;
  }

  writePc(pc: number): void {
    const u = (pc & this.codeSpace.addressMask) >>> 0;
    this.pcValue = u;
    if (this.views !== undefined && this.coreLayout !== undefined) {
      writeRegArena(this.views, this.coreLayout.registers[this.coreLayout.pcRegIndex]!, u);
      this.views.u32[(this.ccbOffset + CCB_PC_OFF) >>> 2] = u;
    } else {
      this.regCache.set(this.pcName, u);
    }
  }

  readReg(name: string): number | bigint {
    if (this.coreLayout !== undefined && this.views !== undefined) {
      const reg = this.coreLayout.regByName.get(name);
      if (reg === undefined) {
        throw this.runtime.board.error(
          'INVALID_BINDING',
          `Unknown register "${name}" on core "${this.id}"`,
          this.runtime.instance,
        );
      }
      return readRegArena(this.views, reg);
    }
    if (!this.regCache.has(name)) {
      throw this.runtime.board.error(
        'INVALID_BINDING',
        `Unknown register "${name}" on core "${this.id}"`,
        this.runtime.instance,
      );
    }
    return this.regCache.get(name)!;
  }

  writeReg(name: string, value: number | bigint): void {
    if (this.coreLayout !== undefined && this.views !== undefined) {
      const reg = this.coreLayout.regByName.get(name);
      if (reg === undefined) {
        throw this.runtime.board.error(
          'INVALID_BINDING',
          `Unknown register "${name}" on core "${this.id}"`,
          this.runtime.instance,
        );
      }
      writeRegArena(this.views, reg, value);
      if (reg.index === this.coreLayout.pcRegIndex) {
        this.views.u32[(this.ccbOffset + CCB_PC_OFF) >>> 2] = Number(value) >>> 0;
      }
      return;
    }
    if (!this.regCache.has(name)) {
      throw this.runtime.board.error(
        'INVALID_BINDING',
        `Unknown register "${name}" on core "${this.id}"`,
        this.runtime.instance,
      );
    }
    this.regCache.set(name, value);
    if (name === this.pcName) this.pcValue = Number(value) >>> 0;
  }

  readFlag(name: string): 0 | 1 {
    if (this.coreLayout !== undefined && this.views !== undefined) {
      const flag = this.coreLayout.flagByName.get(name);
      if (flag === undefined) {
        throw this.runtime.board.error(
          'INVALID_BINDING',
          `Unknown flag "${name}" on core "${this.id}"`,
          this.runtime.instance,
        );
      }
      return (this.views.u8[flag.byteOffset]! !== 0 ? 1 : 0) as 0 | 1;
    }
    const cached = this.flagCache.get(name);
    if (cached === undefined) {
      throw this.runtime.board.error(
        'INVALID_BINDING',
        `Unknown flag "${name}" on core "${this.id}"`,
        this.runtime.instance,
      );
    }
    return cached;
  }

  writeFlag(name: string, value: 0 | 1): void {
    const bit: 0 | 1 = value ? 1 : 0;
    if (this.coreLayout !== undefined && this.views !== undefined) {
      const flag = this.coreLayout.flagByName.get(name);
      if (flag === undefined) {
        throw this.runtime.board.error(
          'INVALID_BINDING',
          `Unknown flag "${name}" on core "${this.id}"`,
          this.runtime.instance,
        );
      }
      this.views.u8[flag.byteOffset] = bit;
      return;
    }
    if (!this.flagCache.has(name)) {
      throw this.runtime.board.error(
        'INVALID_BINDING',
        `Unknown flag "${name}" on core "${this.id}"`,
        this.runtime.instance,
      );
    }
    this.flagCache.set(name, bit);
  }

  private bumpCodeWriteEpoch(): void {
    this.codeWriteEpoch = (this.codeWriteEpoch + 1) | 0;
    if (this.views !== undefined) {
      this.views.u32[(this.ccbOffset + CCB_CODE_EPOCH_OFF) >>> 2] = this.codeWriteEpoch >>> 0;
    }
    if (this.hasFlashPeBlocks) {
      const epoch = this.codeWriteEpoch;
      let remainingFlashPe = false;
      let anyInvalidated = false;
      const scrubMap = (cache: Map<number, CompiledBlockEntry>) => {
        for (const entry of cache.values()) {
          if (entry.tier1CodeEpoch !== undefined && entry.tier1CodeEpoch !== epoch) {
            entry.tier1 = undefined;
            entry.tier1CodeEpoch = undefined;
            entry.tier1Attempted = false;
            this.unregisterDispatchSlot(entry);
            anyInvalidated = true;
          }
          if (entry.tier2CodeEpoch !== undefined && entry.tier2CodeEpoch !== epoch) {
            entry.tier2 = undefined;
            entry.tier2Attempted = false;
            entry.tier2MemberPcs = undefined;
            entry.tier2CodeEpoch = undefined;
            this.unregisterDispatchSlot(entry);
            anyInvalidated = true;
          }
          if (entry.tier1CodeEpoch !== undefined || entry.tier2CodeEpoch !== undefined) {
            remainingFlashPe = true;
          }
        }
      };
      scrubMap(this.blockCache);
      scrubMap(this.singleInsnCache);
      this.hasFlashPeBlocks = remainingFlashPe;
      if (anyInvalidated) {
        this.pendingTier2Heads.clear();
      }
    }
  }

  private recordDynamicTarget(entry: CompiledBlockEntry, targetPc: number): void {
    const u = targetPc >>> 0;
    let hits = entry.dynamicTargetHits;
    if (hits === undefined) {
      hits = new Map();
      entry.dynamicTargetHits = hits;
    }
    hits.set(u, (hits.get(u) ?? 0) + 1);
    const list = entry.dynamicTargets ?? [];
    if (!list.includes(u)) {
      if (list.length < 4) {
        list.push(u);
      } else {
        // Evict coldest slot if this target became hotter than the 4th entry
        let minIdx = 0;
        let minCount = hits.get(list[0]!) ?? 0;
        for (let i = 1; i < list.length; i++) {
          const c = hits.get(list[i]!) ?? 0;
          if (c < minCount) {
            minCount = c;
            minIdx = i;
          }
        }
        if ((hits.get(u) ?? 0) > minCount) {
          list[minIdx] = u;
        }
      }
    }
    if (list.length > 1) {
      list.sort((a, b) => (hits!.get(b) ?? 0) - (hits!.get(a) ?? 0));
    }
    entry.dynamicTargets = list;
  }

  setRunState(state: 'run' | 'sleep' | 'halt' | 'reset'): void {
    this.runState = state;
    if (this.views !== undefined) {
      this.views.u32[(this.ccbOffset + CCB_RUN_STATE_OFF) >>> 2] = runStateCode(state);
    }
  }

  resetState(pc?: number): void {
    if (this.views !== undefined && this.coreLayout !== undefined) {
      for (const reg of this.coreLayout.registers) {
        if (reg.constZero || reg.aliasBaseIndex >= 0) continue;
        writeRegArena(this.views, reg, reg.initial);
      }
      for (const flag of this.coreLayout.flags) {
        this.views.u8[flag.byteOffset] = flag.initial;
      }
      if (pc !== undefined) this.writePc(pc);
      this.views.u32[(this.ccbOffset + CCB_PC_OFF) >>> 2] = this.readPc() >>> 0;
      this.views.u32[(this.ccbOffset + CCB_EXCL_VALID_OFF) >>> 2] = 0; // clear exclusive reservation
    } else {
      for (const reg of this.regSpecs) {
        const init = reg.constZero
          ? reg.type === 'u64'
            ? 0n
            : 0
          : (reg.initial ?? (reg.type === 'u64' ? 0n : 0));
        this.regCache.set(reg.name, init);
      }
      for (const flag of this.flagSpecs) this.flagCache.set(flag.name, flag.initial ?? 0);
      if (pc !== undefined) this.writePc(pc);
    }
    this.attentionMask = 0;
    this.irqPendingMask = 0;
    this.irqEnabledMask = 0;
    if (this.views !== undefined) {
      this.views.u32[(this.ccbOffset + CCB_ATTENTION_OFF) >>> 2] = 0;
      this.views.u32[(this.ccbOffset + CCB_IRQ_PENDING_OFF) >>> 2] = 0;
      this.views.u32[(this.ccbOffset + CCB_IRQ_ENABLED_OFF) >>> 2] = 0;
    }
    this.setRunState('run');
    this.bumpCodeWriteEpoch();
    this.pendingTier2Heads.clear();
    this.localTimePs = Math.max(this.localTimePs, this.runtime.board.time);
    this.clearDispatchTable();
  }

  invalidateCodeRange(memoryName: string, startOffset?: number, size?: number): boolean {
    if (!this.trackedCodeMemories.has(memoryName)) {
      return false;
    }
    if (startOffset === undefined || size === undefined) {
      this.bumpCodeWriteEpoch();
      this.blockCache.clear();
      this.singleInsnCache.clear();
      this.trackedCodeMemories.clear();
      this.pendingTier2Heads.clear();
      this.fastDispatch.fill(undefined);
      this.clearDispatchTable();
      return true;
    }
    const endOffset = startOffset + size;
    let deletedAny = false;
    const purgeMap = (cache: Map<number, CompiledBlockEntry>) => {
      for (const [pc, entry] of cache) {
        const overlapsCode =
          entry.codeMemory === memoryName &&
          entry.codeOffset < endOffset &&
          startOffset < entry.codeEndOffset;
        const usesFoldedFlash =
          entry.usedFlashMemories !== undefined && entry.usedFlashMemories.includes(memoryName);
        if (overlapsCode || usesFoldedFlash) {
          cache.delete(pc);
          this.fastDispatch[(pc >>> 1) & 1023] = undefined;
          deletedAny = true;
        }
      }
    };
    purgeMap(this.blockCache);
    purgeMap(this.singleInsnCache);
    // Any Tier-2 region whose member list touched the invalidated range must drop its artifact too.
    for (const entry of this.blockCache.values()) {
      if (entry.tier2 !== undefined) {
        const members = entry.tier2MemberPcs ?? entry.block.targets;
        if (members.some((t) => !this.blockCache.has(t >>> 0))) {
          entry.tier2 = undefined;
          entry.tier2Attempted = false;
          entry.tier2MemberPcs = undefined;
          entry.usedFlashMemories = undefined;
          entry.asyncTier2Pending = false;
          entry.pendingTier2Artifact = undefined;
          entry.pendingTier2Members = undefined;
          this.pendingTier2Heads.delete(entry);
          deletedAny = true;
        }
      }
    }
    if (deletedAny) {
      this.bumpCodeWriteEpoch();
      this.clearDispatchTable();
    }
    return deletedAny;
  }

  invalidateCompiledModulesForWritableExecTransition(): void {
    let anyDropped = false;
    const dropCompiled = (cache: Map<number, CompiledBlockEntry>) => {
      for (const entry of cache.values()) {
        if (
          entry.tier1 !== undefined ||
          entry.tier2 !== undefined ||
          entry.asyncTier2Pending ||
          entry.pendingTier2Artifact !== undefined
        ) {
          entry.tier1 = undefined;
          entry.tier1CodeEpoch = undefined;
          entry.tier1Attempted = false;
          entry.tier2 = undefined;
          entry.tier2CodeEpoch = undefined;
          entry.tier2Attempted = false;
          entry.tier2MemberPcs = undefined;
          entry.usedFlashMemories = undefined;
          entry.asyncTier2Pending = false;
          entry.pendingTier2Artifact = undefined;
          entry.pendingTier2Members = undefined;
          anyDropped = true;
        }
      }
    };
    dropCompiled(this.blockCache);
    dropCompiled(this.singleInsnCache);
    this.pendingTier2Heads.clear();
    if (anyDropped) {
      this.bumpCodeWriteEpoch();
      this.clearDispatchTable();
    }
  }

  invalidateBreakpointsOrDebug(): void {
    this.bumpCodeWriteEpoch();
    this.blockCache.clear();
    this.singleInsnCache.clear();
    this.trackedCodeMemories.clear();
    this.pendingTier2Heads.clear();
    this.fastDispatch.fill(undefined);
    this.clearDispatchTable();
    this.tier0DebugLayout = undefined;
  }

  private resolveActiveInstructionPc(cycleOff: number): number {
    let entry = this.activeBurstBlock;
    if (entry === undefined) return this.readPc();
    if (this.views !== undefined) {
      const activeHeadPc = this.views.u32[(this.ccbOffset + CCB_PC_OFF) >>> 2]! >>> 0;
      if (activeHeadPc !== entry.block.entryPc) {
        const chained = this.blockCache.get(activeHeadPc);
        if (chained !== undefined) entry = chained;
      }
    }
    const list = entry.insnPcs;
    let resolved = entry.block.entryPc;
    for (let i = 0; i < list.length; i++) {
      if (list[i]!.cycleOff <= cycleOff) resolved = list[i]!.pc;
      else break;
    }
    return resolved;
  }

  resolveCallerTimePs(): number {
    let t = this.runtime.board.time;
    for (const peer of this.runtime.board.cpuCores) {
      if (peer.activeBurstBlock !== undefined) {
        const pt = peer.currentInstructionTimePs(peer.activeBurstCycleOff);
        if (pt > t) t = pt;
      }
    }
    return t;
  }

  currentInstructionTimePs(cycleOff = 0): number {
    if (this.activeBurstBlock !== undefined) {
      return this.activeBurstStartPs + cycleOff * this.activeBurstCyclePs;
    }
    return this.localTimePs;
  }

  private createCallbacks(): CpuRuntimeCallbacks {
    const board = this.runtime.board;
    const instance = this.runtime.instance;
    let activeCycleOff = 0;
    let activeSitePc = -1;

    const slowHostBase = {
      layout: this.layout,
      views: this.views,
      coreIndex: this.index,
      endianness: this.endianness,
      checkWatchpoint: (spaceName: string, addr: number, width: number, isWrite: boolean) => {
        if (!this.debugState.active || this.debugState.watchpoints.length === 0) return;
        const pc = this.resolveActiveInstructionPc(activeCycleOff);
        for (const wp of this.debugState.watchpoints) {
          if (wp.space !== spaceName) continue;
          if (isWrite && wp.access === 'read') continue;
          if (!isWrite && wp.access === 'write') continue;
          if (addr < wp.base + wp.size && wp.base < addr + width) {
            if (this.debugState.bypass?.kind === 'watchpoint' && this.debugState.bypass.pc === pc) {
              return;
            }
            this.debugState.halted = true;
            this.debugState.bypass = { kind: 'watchpoint', pc };
            this.attentionMask |= CPU_ATTN_DEBUG;
            this.views.u32[(this.ccbOffset + CCB_ATTENTION_OFF) >>> 2] = this.attentionMask >>> 0;
            this.pendingTrap = {
              instanceId: instance.id,
              entry: this.id,
              reason: 'breakpoint',
              pc,
              time: Math.min(board.executionEnd, this.currentInstructionTimePs(activeCycleOff)),
              detail: `watchpoint:${spaceName}:0x${addr.toString(16)}`,
            };
          }
        }
      },
      onExecutableWrite: (memoryName: string, offset: number, size: number) => {
        const anyInvalidated = this.runtime.onMemoryChanged(memoryName, offset, size);
        if (anyInvalidated) {
          const slot = instance.memoryResources.get(memoryName);
          if (slot !== undefined) board.invalidate(slot);
          this.activeBurstExternalEffect = true;
          this.flagReschedule();
        }
      },
      onMmioICPromoted: (_pc: number, profile: CpuMmioProfile) => {
        const dedupKey = `${profile.sitePc ?? -1}:${profile.spaceIndex}:${profile.addr >>> 0}:${profile.width}:${profile.isWrite ? 1 : 0}`;
        if (this.mmioProfileKeys.has(dedupKey)) return;
        this.mmioProfileKeys.add(dedupKey);
        this.mmioProfiles.set(this.mmioProfileVersion++, profile);
        if (profile.inline !== undefined) {
          const inlinePins: number[] = [];
          const t = profile.inline.tape;
          for (let i = 0; i < t.length; i += IR_STRIDE) {
            const op = t[i]! as CpuOp;
            if (op === CpuOp.READ_PIN) inlinePins.push(t[i + 2]!);
            else if (op === CpuOp.WRITE_PIN) inlinePins.push(t[i + 1]!);
          }
          if (inlinePins.length > 0) {
            this.runtime.ensurePinsPromoted(inlinePins);
          }
        }
        if (this.invalidateBlocksForMmioProfile(profile)) {
          this.activeBurstExternalEffect = true;
          this.flagReschedule();
        }
      },
      onExternalMmioEffect: () => {
        if (!board.boundaryIsClean()) {
          this.runtime.invalidateWasmBridgeSync();
          this.activeBurstExternalEffect = true;
          this.attentionMask |= CPU_ATTN_PIN_FLUSH | CPU_ATTN_RESCHED;
          if (this.views !== undefined) {
            this.views.u32[(this.ccbOffset + CCB_ATTENTION_OFF) >>> 2] = this.attentionMask >>> 0;
          }
        }
      },
    };
    Object.defineProperty(slowHostBase, 'pc', {
      get: () =>
        activeSitePc >= 0 ? activeSitePc : this.resolveActiveInstructionPc(activeCycleOff),
      enumerable: true,
    });
    const slowHost = slowHostBase as unknown as CpuSpaceSlowHost;

    const clock = this.clock;
    const runtime = this.runtime;
    const prof = (board as unknown as CpuBridgeBoardHost).profiler;

    const enterCallbackTime = (
      cycleOff: number,
    ): { readonly prevTime: number; readonly prevCore: CpuCoreImpl | undefined } => {
      activeCycleOff = cycleOff;
      const elapsedBeforeModule =
        this.activeBurstInWasm && this.views !== undefined
          ? Math.max(
              0,
              this.activeBurstFullCycles -
                this.views.i32[(this.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2]!,
            )
          : 0;
      const totalCycleOff = elapsedBeforeModule + cycleOff;
      this.activeBurstCycleOff = totalCycleOff;
      const insnTime = this.activeBurstStartPs + totalCycleOff * this.activeBurstCyclePs;
      if (insnTime > board.time && runtime.boardCanExposeCpuTime(this, insnTime)) {
        (board as unknown as CpuSchedulerBoardHost).setBoardTimeFromCpu(insnTime);
      }
      const prevTime = clock.activeTimePs;
      const prevCore = runtime.activeCallbackCore;
      clock.activeTimePs = insnTime;
      runtime.activeCallbackCore = this;
      return { prevTime, prevCore };
    };

    return {
      mmioRead32: (spaceIdx, addr, width, signed, cycleOff, sitePc) => {
        const space = runtime.spaces[spaceIdx]!;
        activeCycleOff = cycleOff;
        activeSitePc = sitePc !== undefined && sitePc !== -1 ? sitePc >>> 0 : -1;
        const elapsedBeforeModule = this.activeBurstInWasm
          ? Math.max(
              0,
              this.activeBurstFullCycles -
                this.views.i32[(this.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2]!,
            )
          : 0;
        const totalCycleOff = elapsedBeforeModule + cycleOff;
        this.activeBurstCycleOff = totalCycleOff;
        const insnTime = this.activeBurstStartPs + totalCycleOff * this.activeBurstCyclePs;
        if (insnTime > board.time && runtime.boardCanExposeCpuTime(this, insnTime)) {
          (board as unknown as CpuSchedulerBoardHost).setBoardTimeFromCpu(insnTime);
        }
        const prevTime = clock.activeTimePs;
        const prevCore = runtime.activeCallbackCore;
        clock.activeTimePs = insnTime;
        runtime.activeCallbackCore = this;
        const prevProf = prof !== undefined ? prof.enter(ProfilerBucket.MmioBus) : -1;
        runtime.flushBeforeExternalCallback();
        try {
          return Number(space.slowRead(addr >>> 0, width as 1 | 2 | 4, signed !== 0, slowHost)) | 0;
        } finally {
          activeSitePc = -1;
          if (prof !== undefined) prof.leave(prevProf);
          clock.activeTimePs = prevTime;
          runtime.activeCallbackCore = prevCore;
        }
      },
      mmioRead64: (spaceIdx, addr, cycleOff, sitePc) => {
        const space = runtime.spaces[spaceIdx]!;
        activeSitePc = sitePc !== undefined && sitePc !== -1 ? sitePc >>> 0 : -1;
        const { prevTime, prevCore } = enterCallbackTime(cycleOff);
        const prevProf = prof !== undefined ? prof.enter(ProfilerBucket.MmioBus) : -1;
        runtime.flushBeforeExternalCallback();
        try {
          return space.slowRead(addr >>> 0, 8, false, slowHost) as bigint;
        } finally {
          activeSitePc = -1;
          if (prof !== undefined) prof.leave(prevProf);
          clock.activeTimePs = prevTime;
          runtime.activeCallbackCore = prevCore;
        }
      },
      mmioWrite32: (spaceIdx, addr, width, value, cycleOff, sitePc) => {
        const space = runtime.spaces[spaceIdx]!;
        activeCycleOff = cycleOff;
        activeSitePc = sitePc !== undefined && sitePc !== -1 ? sitePc >>> 0 : -1;
        const elapsedBeforeModule = this.activeBurstInWasm
          ? Math.max(
              0,
              this.activeBurstFullCycles -
                this.views.i32[(this.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2]!,
            )
          : 0;
        const totalCycleOff = elapsedBeforeModule + cycleOff;
        this.activeBurstCycleOff = totalCycleOff;
        const insnTime = this.activeBurstStartPs + totalCycleOff * this.activeBurstCyclePs;
        if (insnTime > board.time && runtime.boardCanExposeCpuTime(this, insnTime)) {
          (board as unknown as CpuSchedulerBoardHost).setBoardTimeFromCpu(insnTime);
        }
        const prevTime = clock.activeTimePs;
        const prevCore = runtime.activeCallbackCore;
        clock.activeTimePs = insnTime;
        runtime.activeCallbackCore = this;
        const prevProf = prof !== undefined ? prof.enter(ProfilerBucket.MmioBus) : -1;
        runtime.flushBeforeExternalCallback();
        try {
          space.slowWrite(addr >>> 0, width as 1 | 2 | 4, value >>> 0, slowHost);
        } finally {
          activeSitePc = -1;
          if (prof !== undefined) prof.leave(prevProf);
          clock.activeTimePs = prevTime;
          runtime.activeCallbackCore = prevCore;
        }
      },
      mmioWrite64: (spaceIdx, addr, value, cycleOff, sitePc) => {
        const space = runtime.spaces[spaceIdx]!;
        activeSitePc = sitePc !== undefined && sitePc !== -1 ? sitePc >>> 0 : -1;
        const { prevTime, prevCore } = enterCallbackTime(cycleOff);
        const prevProf = prof !== undefined ? prof.enter(ProfilerBucket.MmioBus) : -1;
        runtime.flushBeforeExternalCallback();
        try {
          space.slowWrite(addr >>> 0, 8, value, slowHost);
        } finally {
          activeSitePc = -1;
          if (prof !== undefined) prof.leave(prevProf);
          clock.activeTimePs = prevTime;
          runtime.activeCallbackCore = prevCore;
        }
      },
      writePinDrive: (pinIdx, level, resMilliohms) => {
        const r = resMilliohms > 0 ? resMilliohms / 1000 : 25;
        runtime.queuePendingLivePinWrite(pinIdx, level, r);
      },
      readPinLevel: (pinIdx) => runtime.readPinLevelByIndex(pinIdx),
      trap: (trapId, arg0, arg1, pc, cycleOff) => {
        const { prevTime, prevCore } = enterCallbackTime(cycleOff);
        runtime.flushBeforeExternalCallback();
        try {
          const filterName = `trap:${trapId}`;
          if (this.debugState.active && this.debugState.trapFilters.has(filterName)) {
            if (!(
              this.debugState.bypass?.kind === 'exception' &&
              this.debugState.bypass.pc === pc &&
              this.debugState.bypass.filter === filterName
            )) {
              this.debugState.halted = true;
              this.debugState.bypass = { kind: 'exception', pc, filter: filterName };
              this.pendingTrap = {
                instanceId: instance.id,
                entry: this.id,
                reason: 'exception',
                pc,
                time: Math.min(
                  board.executionEnd,
                  this.activeBurstStartPs + this.activeBurstCycleOff * this.activeBurstCyclePs,
                ),
                detail: filterName,
              };
              return 0;
            }
            this.debugState.bypass = undefined;
          }
          if (this.options.onTrap !== undefined) {
            this.activeBurstExternalEffect = true;
            const extra = this.options.onTrap(this.handle, trapId >>> 0, arg0 >>> 0, arg1 >>> 0);
            return typeof extra === 'number' && Number.isSafeInteger(extra) && extra > 0
              ? extra
              : 0;
          }
          throw board.error(
            'MODEL_EXECUTION_FAILED',
            `Unhandled CPU trap #${trapId >>> 0} at PC 0x${(pc >>> 0).toString(16)}`,
            instance,
          );
        } finally {
          clock.activeTimePs = prevTime;
          runtime.activeCallbackCore = prevCore;
        }
      },
      memFill: (spaceIdx, startAddr, width, count, value) => {
        const space = runtime.spaces[spaceIdx]!;
        return space.memFill(startAddr >>> 0, width, count, value >>> 0, slowHost);
      },
      memCopy: (srcSpaceIdx, srcAddr, dstSpaceIdx, dstAddr, width, count, step) => {
        const srcSpace = runtime.spaces[srcSpaceIdx];
        const dstSpace = runtime.spaces[dstSpaceIdx];
        if (srcSpace === undefined || dstSpace === undefined) return 0;
        return srcSpace.memCopy(
          srcAddr >>> 0,
          dstSpace,
          dstAddr >>> 0,
          width,
          count,
          step | 0,
          slowHost,
        );
      },
    };
  }

  private mustRunSingleInstruction(): boolean {
    if (this.runtime.board.execution === 'precise') return true;
    const d = this.debugState;
    return d.active && (d.stepMode === 'instruction' || d.watchpoints.length > 0);
  }

  private getTier0Layout(): CpuArenaLayout {
    if (this.debugState.watchpoints.length === 0) return this.layout;
    if (this.tier0DebugLayout === undefined) {
      // Force directMode off for watched spaces during Tier-0 debug so every read/write hits watchpoints
      const watched = new Set(this.debugState.watchpoints.map((w) => w.space));
      const spaces: CpuSpaceLayout[] = this.layout.spaces.map((s) =>
        s.directMode && watched.has(s.name) ? { ...s, directMode: false } : s,
      );
      this.tier0DebugLayout = { ...this.layout, spaces };
    }
    return this.tier0DebugLayout;
  }

  private getOrDecodeBlock(pc: number, singleInstruction: boolean): CompiledBlockEntry {
    const uPc = (pc & this.codeSpace.addressMask) >>> 0;
    if (!singleInstruction) {
      const slot = this.fastDispatch[(uPc >>> 1) & 1023];
      if (slot !== undefined && slot.block.entryPc === uPc) return slot;
      const existing = this.blockCache.get(uPc);
      if (existing !== undefined) {
        this.fastDispatch[(uPc >>> 1) & 1023] = existing;
        return existing;
      }
    } else {
      const existing = this.singleInsnCache.get(uPc);
      if (existing !== undefined) return existing;
    }

    const win = this.codeSpace.resolveCodeWindow(uPc);
    if (win === undefined) {
      throw this.runtime.board.error(
        'MODEL_EXECUTION_FAILED',
        `Instruction fetch at unmapped or non-executable PC 0x${uPc.toString(16)}`,
        this.runtime.instance,
      );
    }

    const maxInstructions = singleInstruction ? 1 : 24;
    const isBreakpoint =
      this.debugState.breakpoints.size > 0
        ? (targetPc: number) => this.debugState.breakpoints.has(targetPc >>> 0)
        : undefined;

    let rawBlock: CpuBlock;
    try {
      rawBlock = buildCpuBlock(SHARED_IR_BUILDER, {
        layout: this.layout,
        coreIndex: this.index,
        entryPc: uPc,
        code: win.bytes,
        codeBase: win.base,
        codeLimit: win.limit,
        decodeInstruction: (p, code, base, b) => this.options.decodeInstruction(p, code, base, b),
        maxInstructions,
        ...(isBreakpoint !== undefined ? { isBreakpoint } : {}),
      });
    } catch (cause) {
      throw this.runtime.board.wrap(cause, 'JIT_FAILED', 'translate', this.runtime.instance);
    }

    const optBlock = optimizeCpuBlock(this.layout, rawBlock);
    const mmioMeta = parseBlockMmioMetadata(this.layout, optBlock);
    const entry: CompiledBlockEntry = {
      block: optBlock,
      codeMemory: win.range.memory,
      codeOffset: win.range.offset + (uPc - win.base),
      codeEndOffset: win.range.offset + (uPc - win.base) + optBlock.byteLength,
      insnPcs: parseInsnPcs(optBlock),
      readsPins: parsePinReads(optBlock),
      writesPins: parsePinWrites(optBlock),
      hasDynamicNonDirectMem: mmioMeta.hasDynamicNonDirectMem,
      constMmioAddrs: mmioMeta.constMmioAddrs,
      execCount: 0,
      tier1Attempted: false,
      tier2Attempted: false,
      tableSlot: 0,
      tableSlotVersion: 0,
    };

    if (entry.readsPins.length > 0) {
      this.runtime.ensurePinsPromoted(entry.readsPins);
    }

    if (win.range.writable && win.range.executable) {
      this.runtime.markExecutableWritableRange(
        entry.codeMemory,
        entry.codeOffset,
        optBlock.byteLength,
      );
    }

    this.trackedCodeMemories.add(entry.codeMemory);
    if (singleInstruction) {
      this.singleInsnCache.set(uPc, entry);
    } else {
      this.blockCache.set(uPc, entry);
      this.fastDispatch[(uPc >>> 1) & 1023] = entry;
    }
    return entry;
  }

  private tryBuildTier2Region(head: CompiledBlockEntry): CpuCompiledInstance | undefined {
    const region: CpuBlock[] = [head.block];
    const visited = new Set<number>([head.block.entryPc >>> 0]);
    const frontier = new Set<number>();

    const enqueueTargets = (entry: CompiledBlockEntry) => {
      for (const next of entry.block.targets) {
        const u = next >>> 0;
        if (!visited.has(u)) frontier.add(u);
      }
      if (entry.dynamicTargets !== undefined) {
        for (const dyn of entry.dynamicTargets) {
          const u = dyn >>> 0;
          if (!visited.has(u)) frontier.add(u);
        }
      }
    };
    enqueueTargets(head);

    // PGO-guided greedy expansion: always pull the hottest connected candidate block first
    while (frontier.size > 0 && region.length < MAX_TIER2_BLOCKS) {
      let bestPc = -1;
      let bestEntry: CompiledBlockEntry | undefined;
      let bestCount = 1; // minimum execCount >= 2
      for (const candidatePc of frontier) {
        const candidate = this.blockCache.get(candidatePc);
        if (candidate !== undefined && candidate.execCount > bestCount && !candidate.writesPins) {
          bestCount = candidate.execCount;
          bestPc = candidatePc;
          bestEntry = candidate;
        }
      }
      if (bestEntry === undefined) break;
      frontier.delete(bestPc);
      if (visited.has(bestPc)) continue;
      visited.add(bestPc);
      region.push(bestEntry.block);
      enqueueTargets(bestEntry);
    }

    if (region.length < 2) return undefined;

    const picTargetsByBlock = new Map<number, readonly number[]>();
    if (head.dynamicTargets !== undefined && head.dynamicTargets.length > 0) {
      picTargetsByBlock.set(head.block.entryPc >>> 0, head.dynamicTargets);
    }
    for (let i = 1; i < region.length; i++) {
      const m = this.blockCache.get(region[i]!.entryPc >>> 0);
      if (m?.dynamicTargets !== undefined && m.dynamicTargets.length > 0) {
        picTargetsByBlock.set(m.block.entryPc >>> 0, m.dynamicTargets);
      }
    }
    const flashPe =
      !this.debugState.active && this.views !== undefined
        ? { arenaBytes: this.views.u8, codeEpoch: this.codeWriteEpoch }
        : undefined;
    const safeExecWrites = this.runtime.getSafeExecutableWriteMemories();
    const tier2Opts: CompileCpuWasmOptions = {
      ...(picTargetsByBlock.size > 0 ? { picTargetsByBlock } : {}),
      ...(flashPe !== undefined ? { flashPe } : {}),
      ...(safeExecWrites.size > 0 ? { safeExecutableWriteMemories: safeExecWrites } : {}),
      inlineHotLeaves: true,
    };

    // Fast synchronous lookup against already-compiled 64KB artifacts (persistent/async cache hits)
    const beforeFullHits = SHARED_WASM_CACHE.stats().moduleCacheHits;
    const cachedFull = lookupCachedCpuWasm(
      this.layout,
      this.index,
      region,
      2,
      SHARED_WASM_CACHE,
      this.mmioProfiles,
      CPU_WASM_TIER2_BUDGET_SYNC,
      this.tailCallEnabled,
      tier2Opts,
    );
    if (cachedFull !== undefined) {
      if (SHARED_WASM_CACHE.stats().moduleCacheHits > beforeFullHits) {
        this.wasmCacheHits++;
      }
      head.tier2MemberPcs = region.map((b) => b.entryPc >>> 0);
      if (cachedFull.usedFlashMemories !== undefined && cachedFull.usedFlashMemories.length > 0) {
        head.usedFlashMemories = cachedFull.usedFlashMemories;
        for (const mem of cachedFull.usedFlashMemories) this.trackedCodeMemories.add(mem);
      }
      if (cachedFull.codeEpoch !== undefined) {
        head.tier2CodeEpoch = cachedFull.codeEpoch;
        this.hasFlashPeBlocks = true;
      }
      return instantiateCpuArtifact(cachedFull, this.wasmMemory, this.callbacks, this.wasmTable);
    }

    const syncBudget = this.options.syncWasmBudgetBytes ?? detectCpuWasmSyncBudget();
    if (syncBudget <= 0) {
      this.scheduleAsyncTier2Region(head, region, tier2Opts);
      return undefined;
    }

    // Shrink by half until within current JS host's Tier-2 synchronous Wasm budget;
    // if capped below full region on a tight sync host (e.g. browser main thread),
    // schedule non-blocking async WebAssembly.compile for the full region.
    const canAsyncGrow = syncBudget < CPU_WASM_TIER2_BUDGET_SYNC;
    let count = region.length;
    let scheduledAsync = false;
    while (count >= 2) {
      const slice = region.slice(0, count);
      const beforeHits = SHARED_WASM_CACHE.stats().moduleCacheHits;
      const art = compileCpuBlocksToWasm(
        this.layout,
        this.index,
        slice,
        2,
        SHARED_WASM_CACHE,
        this.mmioProfiles,
        syncBudget,
        this.tailCallEnabled,
        tier2Opts,
      );
      if (SHARED_WASM_CACHE.stats().moduleCacheHits > beforeHits) {
        this.wasmCacheHits++;
      }
      if (art !== undefined) {
        if (canAsyncGrow && count < region.length && !scheduledAsync) {
          this.scheduleAsyncTier2Region(head, region, tier2Opts);
        }
        head.tier2MemberPcs = slice.map((b) => b.entryPc >>> 0);
        if (art.usedFlashMemories !== undefined && art.usedFlashMemories.length > 0) {
          head.usedFlashMemories = art.usedFlashMemories;
          for (const mem of art.usedFlashMemories) this.trackedCodeMemories.add(mem);
        }
        if (art.codeEpoch !== undefined) {
          head.tier2CodeEpoch = art.codeEpoch;
          this.hasFlashPeBlocks = true;
        }
        return instantiateCpuArtifact(art, this.wasmMemory, this.callbacks, this.wasmTable);
      }
      if (canAsyncGrow && !scheduledAsync) {
        scheduledAsync = true;
        this.scheduleAsyncTier2Region(head, region, tier2Opts);
      }
      count = Math.floor(count / 2);
    }
    return undefined;
  }

  private scheduleAsyncTier2Region(
    head: CompiledBlockEntry,
    region: readonly CpuBlock[],
    tier2Opts: CompileCpuWasmOptions,
  ): void {
    if (head.asyncTier2Pending) return;
    head.asyncTier2Pending = true;
    const expectedCodeEpoch = this.codeWriteEpoch;
    const expectedMmioVersion = this.mmioProfileVersion;
    const memberPcs = region.map((b) => b.entryPc >>> 0);
    const pending = compileCpuBlocksToWasmAsync(
      this.layout,
      this.index,
      region,
      2,
      SHARED_WASM_CACHE,
      this.mmioProfiles,
      CPU_WASM_TIER2_BUDGET_SYNC,
      this.tailCallEnabled,
      tier2Opts,
    );
    pending.then(
      (art) => {
        head.asyncTier2Pending = false;
        if (
          art === undefined ||
          this.disposed ||
          this.codeWriteEpoch !== expectedCodeEpoch ||
          this.mmioProfileVersion !== expectedMmioVersion
        ) {
          return;
        }
        head.pendingTier2Artifact = art;
        head.pendingTier2Members = memberPcs;
        head.pendingTier2CodeEpoch = expectedCodeEpoch;
        head.pendingTier2MmioVersion = expectedMmioVersion;
        this.pendingTier2Heads.add(head);
      },
      () => {
        head.asyncTier2Pending = false;
      },
    );
  }

  private promotePendingTier2Heads(): void {
    if (this.pendingTier2Heads.size === 0) return;
    for (const head of this.pendingTier2Heads) {
      const art = head.pendingTier2Artifact;
      const members = head.pendingTier2Members;
      const epoch = head.pendingTier2CodeEpoch;
      const mmioVer = head.pendingTier2MmioVersion;
      head.pendingTier2Artifact = undefined;
      head.pendingTier2Members = undefined;
      head.pendingTier2CodeEpoch = undefined;
      head.pendingTier2MmioVersion = undefined;
      if (
        art === undefined ||
        this.disposed ||
        epoch !== this.codeWriteEpoch ||
        mmioVer !== this.mmioProfileVersion
      ) {
        continue;
      }
      if (members !== undefined) {
        let allValid = true;
        for (let i = 0; i < members.length; i++) {
          if (!this.blockCache.has(members[i]!)) {
            allValid = false;
            break;
          }
        }
        if (!allValid) continue;
      }
      if (art.usedFlashMemories !== undefined && art.usedFlashMemories.length > 0) {
        head.usedFlashMemories = art.usedFlashMemories;
        for (const mem of art.usedFlashMemories) this.trackedCodeMemories.add(mem);
      }
      if (art.codeEpoch !== undefined) {
        head.tier2CodeEpoch = art.codeEpoch;
        this.hasFlashPeBlocks = true;
      }
      head.tier2MemberPcs = members;
      head.tier2 = instantiateCpuArtifact(art, this.wasmMemory, this.callbacks, this.wasmTable);
      this.registerDispatchSlot(head, head.tier2);
    }
    this.pendingTier2Heads.clear();
  }

  private handleUnmappedFetch(pc: number): boolean {
    const uPc = (pc & this.codeSpace.addressMask) >>> 0;
    if (this.codeSpace.resolveCodeWindow(uPc) !== undefined) return false;
    if (this.options.onFetchFault === undefined) return false;
    const cycles = this.runtime.runWithCallbackCore(this, () =>
      this.clock.withCurrentTimeReader(
        () => this.localTimePs,
        () => this.options.onFetchFault!(this.handle, uPc),
      ),
    );
    const c = typeof cycles === 'number' && Number.isSafeInteger(cycles) && cycles > 0 ? cycles : 1;
    this.localTimePs += c * this.clock.rawCyclePs;
    this.activeBurstExternalEffect = true;
    return true;
  }

  markExternalMmioEffect(): void {
    this.activeBurstExternalEffect = true;
    if (!this.runtime.board.boundaryIsClean()) {
      this.attentionMask |= CPU_ATTN_PIN_FLUSH | CPU_ATTN_RESCHED;
      if (this.views !== undefined) {
        this.views.u32[(this.ccbOffset + CCB_ATTENTION_OFF) >>> 2] = this.attentionMask >>> 0;
      }
    }
  }

  private markCallerCrossCoreEffect(): void {
    const caller = this.runtime.activeCallbackCore;
    if (caller !== undefined && caller !== this) {
      caller.activeBurstExternalEffect = true;
      caller.flagReschedule();
    }
  }

  getCurrentInstructionTimePs(): number {
    return this.currentInstructionTimePs(this.activeBurstCycleOff);
  }

  getStats(): CpuExecutionStats {
    let tier1Blocks = 0;
    let tier2Regions = 0;
    for (const entry of this.blockCache.values()) {
      if (entry.tier1 !== undefined) tier1Blocks++;
      if (entry.tier2 !== undefined) tier2Regions++;
    }
    return {
      cachedBlocks: this.blockCache.size + this.singleInsnCache.size,
      tier1Blocks,
      tier2Regions,
      wasmCacheHits: this.wasmCacheHits,
    };
  }

  needsFineInterleaving(): boolean {
    if (
      (this.attentionMask & ~INTERNAL_ATTENTION_MASK) !== 0 ||
      (this.irqPendingMask & this.irqEnabledMask) !== 0
    ) {
      return true;
    }
    if (this.views !== undefined) {
      return this.views.u32[(this.ccbOffset + CCB_EXCL_VALID_OFF) >>> 2]! !== 0;
    }
    return false;
  }

  private checkInterruptAtBoundary(): boolean {
    if (
      (this.attentionMask & ~INTERNAL_ATTENTION_MASK) === 0 &&
      (this.irqPendingMask & this.irqEnabledMask) === 0
    ) {
      return false;
    }
    if (this.options.checkInterrupt === undefined) return false;
    this.runtime.flushBeforeExternalCallback();
    const res = this.runtime.runWithCallbackCore(this, () =>
      this.clock.withCurrentTimeReader(
        () => this.localTimePs,
        () => this.options.checkInterrupt!(this.handle),
      ),
    );
    if (res.taken) {
      if (res.cycles > 0) {
        this.localTimePs += res.cycles * this.clock.rawCyclePs;
      }
      this.activeBurstExternalEffect = true;
      return true;
    }
    return false;
  }

  private checkPreInsnDebugTrap(pc: number, boundaryTime: number): boolean {
    const d = this.debugState;
    if (!d.active) return false;

    if (d.stepMode === 'instruction' && d.stepArmed) {
      d.stepArmed = false;
      d.stepMode = 'continue';
      d.halted = true;
      if (d.breakpoints.has(pc)) d.bypass = { kind: 'breakpoint', pc };
      this.runtime.board.recordTrap({
        instanceId: this.runtime.instance.id,
        entry: this.id,
        reason: 'step',
        pc,
        time: boundaryTime,
      });
      return true;
    }

    if (d.breakpoints.has(pc)) {
      if (d.bypass?.kind === 'breakpoint' && d.bypass.pc === pc) {
        d.bypass = undefined;
      } else {
        d.stepArmed = false;
        d.stepMode = 'continue';
        d.halted = true;
        d.bypass = { kind: 'breakpoint', pc };
        this.runtime.board.recordTrap({
          instanceId: this.runtime.instance.id,
          entry: this.id,
          reason: 'breakpoint',
          pc,
          time: boundaryTime,
        });
        return true;
      }
    } else if (d.bypass?.kind === 'breakpoint' || d.bypass?.kind === 'watchpoint') {
      d.bypass = undefined;
    }

    if (d.stepMode === 'instruction') {
      d.stepArmed = true;
    }
    return false;
  }

  private postStepDebugCheck(): boolean {
    const d = this.debugState;
    if (this.pendingTrap !== undefined) {
      const trap = this.pendingTrap;
      this.pendingTrap = undefined;
      this.runtime.board.recordTrap(trap);
      return true;
    }
    if (d.active && d.stepMode === 'instruction' && d.stepArmed) {
      const nextPc = this.readPc();
      d.stepArmed = false;
      d.stepMode = 'continue';
      d.halted = true;
      if (d.breakpoints.has(nextPc)) d.bypass = { kind: 'breakpoint', pc: nextPc };
      this.runtime.board.recordTrap({
        instanceId: this.runtime.instance.id,
        entry: this.id,
        reason: 'step',
        pc: nextPc,
        time: Math.min(this.runtime.board.executionEnd, this.localTimePs),
      });
      return true;
    }
    return false;
  }

  stepOnePrecise(): boolean {
    if (!this.active || this.runState !== 'run' || this.debugState.halted) return false;
    this.runtime.flushBeforeExternalCallback();
    const pc = this.readPc();
    if (
      this.checkPreInsnDebugTrap(pc, Math.min(this.runtime.board.executionEnd, this.localTimePs))
    ) {
      return false;
    }
    this.checkInterruptAtBoundary();
    if (this.runState !== 'run' || this.debugState.halted) return false;

    const currentPc = this.readPc();
    if (this.handleUnmappedFetch(currentPc)) {
      return true;
    }
    const entry = this.getOrDecodeBlock(currentPc, true);
    this.runtime.syncPinsBeforeBurst(entry.readsPins);

    const cyclePs = this.clock.rawCyclePs;
    const startPs = this.localTimePs;
    const views = this.views;
    const ccb = this.ccbOffset;
    const startCycles = Math.max(1, entry.block.totalCycles);

    this.activeBurstBlock = entry;
    this.activeBurstStartPs = startPs;
    this.activeBurstFullCycles = startCycles;
    this.activeBurstCyclePs = cyclePs;
    this.activeBurstHorizonPs = writeBurstEndPs(views, ccb, startPs, startCycles, cyclePs);
    this.activeBurstExternalEffect = false;

    views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2] = startCycles;
    views.u32[(ccb + CCB_ATTENTION_OFF) >>> 2] = this.attentionMask & ~CPU_ATTN_RESCHED;

    let exitReason: number;
    try {
      exitReason = SHARED_TIER0.runBlock(
        this.getTier0Layout(),
        views,
        entry.block,
        this.callbacks,
        false,
        true,
      );
    } finally {
      this.activeBurstBlock = undefined;
      this.activeBurstCycleOff = 0;
      this.activeBurstHorizonPs = 0;
    }

    const remCycles = views.i32[(ccb + CCB_CYCLES_LEFT_OFF) >>> 2]!;
    const consumed = Math.max(0, startCycles - remCycles);
    this.localTimePs = startPs + consumed * cyclePs;
    this.attentionMask = views.u32[(ccb + CCB_ATTENTION_OFF) >>> 2]!;
    if (this.runtime.hasPendingLivePinWrites) {
      const outcome = this.runtime.flushPendingLivePinWrites(this.localTimePs, this);
      if (outcome === 'need-boundary') {
        this.activeBurstExternalEffect = true;
        if (!this.runtime.board.boundaryIsClean()) {
          this.flagReschedule();
        }
      }
    }

    if (exitReason === CPU_EXIT_SLEEP) this.runState = 'sleep';
    else if (exitReason === CPU_EXIT_HALT) this.runState = 'halt';

    this.postStepDebugCheck();
    return (
      this.activeBurstExternalEffect ||
      exitReason === CPU_EXIT_PIN_FLUSH ||
      exitReason === CPU_EXIT_TRAP
    );
  }

  runThroughputBurst(horizonPs: number, allowFold: boolean, isSoftQuantumCap = false): boolean {
    if (!this.active || this.runState !== 'run' || this.debugState.halted) return false;
    if (this.mustRunSingleInstruction()) {
      return this.stepOnePrecise();
    }

    if (this.pendingTier2Heads.size > 0) {
      this.promotePendingTier2Heads();
    }

    let anyExternalEffect = false;
    const wasmAvailable = this.wasmAvailable;
    const cyclePs = this.clock.rawCyclePs;
    const views = this.views;
    const ccb = this.ccbOffset;
    const ccbCyclesOff32 = (ccb + CCB_CYCLES_LEFT_OFF) >>> 2;
    const ccbAttnOff32 = (ccb + CCB_ATTENTION_OFF) >>> 2;
    views.u32[(ccb + CCB_CYCLE_PS_OFF) >>> 2] = cyclePs >>> 0;

    while (
      this.localTimePs < horizonPs &&
      this.active &&
      this.runState === 'run' &&
      !this.debugState.halted
    ) {
      if (
        (this.attentionMask & ~INTERNAL_ATTENTION_MASK) !== 0 ||
        (this.irqPendingMask & this.irqEnabledMask) !== 0
      ) {
        this.checkInterruptAtBoundary();
        if (this.runState !== 'run' || this.debugState.halted || this.localTimePs >= horizonPs) {
          break;
        }
      }

      const pc = this.readPc();
      if (
        this.debugState.active &&
        this.checkPreInsnDebugTrap(pc, Math.min(this.runtime.board.executionEnd, this.localTimePs))
      ) {
        break;
      }

      if (this.handleUnmappedFetch(pc)) {
        anyExternalEffect = true;
        break;
      }

      let entry = this.getOrDecodeBlock(pc, false);
      const availPs = horizonPs - this.localTimePs;
      let fullCycles = Math.min(0x3fff_ffff, Math.floor(availPs / cyclePs));

      const neededCycles =
        entry.execCount >= TIER2_THRESHOLD && entry.tier2?.entryCycles !== undefined
          ? entry.tier2.entryCycles
          : entry.block.totalCycles;

      // If remaining time before horizon is smaller than the multi-insn block, step a single insn cleanly.
      let partialStep = false;
      if (fullCycles < neededCycles) {
        entry = this.getOrDecodeBlock(pc, true);
        if (fullCycles < entry.block.totalCycles) {
          fullCycles = Math.max(1, entry.block.totalCycles);
          partialStep = true;
        }
      }

      if (
        entry.readsPins.length !== 0 ||
        entry.writesPins ||
        this.mmioProfiles.size !== 0 ||
        (this.trampoline !== undefined && this.runtime.promotedPinIndices.length !== 0)
      ) {
        const pinList =
          this.trampoline !== undefined &&
          this.runtime.promotedPinIndices.length > entry.readsPins.length
            ? this.runtime.promotedPinIndices
            : entry.readsPins;
        this.runtime.syncPinsBeforeBurst(pinList);
      }
      entry.execCount++;

      // Select execution tier (allow Tier-1 Wasm even on partialStep so short slices never fall back to JS!)
      let compiled: CpuCompiledInstance | undefined;
      if (wasmAvailable) {
        if (!partialStep && entry.execCount >= TIER2_THRESHOLD) {
          if (!entry.tier2Attempted) {
            entry.tier2Attempted = true;
            entry.tier2 = this.tryBuildTier2Region(entry);
            if (entry.tier2 !== undefined) {
              this.registerDispatchSlot(entry, entry.tier2);
            }
          }
          compiled = entry.tier2;
          if (compiled?.entryCycles !== undefined && fullCycles < compiled.entryCycles) {
            // Newly promoted Tier-2 region has fused entryCycles exceeding remaining burst cycles:
            // run Tier-1 (or Tier-0) for this tail slice without discarding the Tier-2 region.
            compiled = undefined;
          }
        }
        if (compiled === undefined && entry.execCount >= TIER1_THRESHOLD) {
          if (entry.tier1 === undefined && !entry.tier1Attempted) {
            entry.tier1Attempted = true;
            const beforeHits = SHARED_WASM_CACHE.stats().moduleCacheHits;
            const safeExecWrites = this.runtime.getSafeExecutableWriteMemories();
            const tier1Opts: CompileCpuWasmOptions | undefined =
              !this.debugState.active || safeExecWrites.size > 0
                ? {
                    ...(!this.debugState.active
                      ? { flashPe: { arenaBytes: views.u8, codeEpoch: this.codeWriteEpoch } }
                      : {}),
                    ...(safeExecWrites.size > 0
                      ? { safeExecutableWriteMemories: safeExecWrites }
                      : {}),
                  }
                : undefined;
            const syncBudget = this.options.syncWasmBudgetBytes ?? detectCpuWasmSyncBudget();
            let art =
              syncBudget > 0
                ? compileCpuBlocksToWasm(
                    this.layout,
                    this.index,
                    [entry.block],
                    1,
                    SHARED_WASM_CACHE,
                    this.mmioProfiles,
                    syncBudget,
                    this.tailCallEnabled,
                    tier1Opts,
                  )
                : undefined;
            if (art === undefined && syncBudget > 0 && this.mmioProfiles.size > 0) {
              // If inline MMIO fragments pushed a single Tier-1 block past a tight sync budget,
              // compile Tier-1 without inline MMIO so the block still executes in Wasm instead of Tier-0.
              art = compileCpuBlocksToWasm(
                this.layout,
                this.index,
                [entry.block],
                1,
                SHARED_WASM_CACHE,
                undefined,
                syncBudget,
                this.tailCallEnabled,
                tier1Opts,
              );
            }
            if (SHARED_WASM_CACHE.stats().moduleCacheHits > beforeHits) {
              this.wasmCacheHits++;
            }
            if (art !== undefined) {
              if (art.usedFlashMemories !== undefined && art.usedFlashMemories.length > 0) {
                entry.usedFlashMemories = art.usedFlashMemories;
                for (const mem of art.usedFlashMemories) this.trackedCodeMemories.add(mem);
              }
              if (art.codeEpoch !== undefined) {
                entry.tier1CodeEpoch = art.codeEpoch;
                this.hasFlashPeBlocks = true;
              }
              entry.tier1 = instantiateCpuArtifact(
                art,
                this.wasmMemory,
                this.callbacks,
                this.wasmTable,
              );
            }
          }
          compiled = entry.tier1;
          if (
            !partialStep &&
            compiled !== undefined &&
            entry.tier2Attempted &&
            entry.tier2 === undefined
          ) {
            if (entry.tableSlot <= 0 || entry.tableSlotVersion !== this.dispatchTableVersion) {
              this.registerDispatchSlot(entry, compiled);
            }
          }
        } else if (
          !partialStep &&
          compiled !== undefined &&
          (entry.tableSlot <= 0 || entry.tableSlotVersion !== this.dispatchTableVersion)
        ) {
          this.registerDispatchSlot(entry, compiled);
        }
      }

      const startPs = this.localTimePs;
      this.activeBurstBlock = entry;
      this.activeBurstStartPs = startPs;
      this.activeBurstFullCycles = fullCycles;
      this.activeBurstCyclePs = cyclePs;
      this.activeBurstHorizonPs = writeBurstEndPs(views, ccb, startPs, fullCycles, cyclePs);
      this.activeBurstExternalEffect = false;

      views.i32[ccbCyclesOff32] = fullCycles;
      this.attentionMask &= ~(CPU_ATTN_RESCHED | CPU_ATTN_PIN_FLUSH | CPU_ATTN_DEBUG);
      views.u32[ccbAttnOff32] = this.attentionMask >>> 0;

      let exitReason: number;
      try {
        if (
          !partialStep &&
          !this.debugState.active &&
          this.trampoline !== undefined &&
          entry.tableSlot > 0 &&
          entry.tableSlotVersion === this.dispatchTableVersion &&
          compiled !== undefined
        ) {
          this.activeBurstInWasm = true;
          this.activeBurstInTrampoline = true;
          exitReason = this.trampoline.runChain(
            ccb,
            this.coreLayout.dispatchTableOffset,
            entry.tableSlot,
          );
        } else if (compiled !== undefined) {
          this.activeBurstInWasm = true;
          exitReason = compiled.run();
        } else {
          exitReason = SHARED_TIER0.runBlock(
            this.layout,
            views,
            entry.block,
            this.callbacks,
            allowFold && !partialStep,
            partialStep,
          );
        }
      } finally {
        this.activeBurstInWasm = false;
        this.activeBurstInTrampoline = false;
        this.activeBurstBlock = undefined;
        this.activeBurstCycleOff = 0;
        this.activeBurstHorizonPs = 0;
      }

      const remCycles = views.i32[ccbCyclesOff32]!;
      let consumed = Math.max(0, fullCycles - remCycles);
      if (
        consumed === 0 &&
        compiled !== undefined &&
        !partialStep &&
        this.runState === 'run' &&
        !this.debugState.halted &&
        !this.activeBurstExternalEffect &&
        (this.attentionMask & ~INTERNAL_ATTENTION_MASK) === 0 &&
        (this.irqPendingMask & this.irqEnabledMask) === 0
      ) {
        // Defensive recovery if a compiled Wasm block exited at cycle 0 (e.g., stale epoch / mismatched quantum):
        // drop compiled artifact on that PC and execute 1 instruction via Tier-0 so forward progress is guaranteed.
        const stuckPc = this.readPc();
        const stuckEntry = this.blockCache.get(stuckPc) ?? entry;
        stuckEntry.tier1 = undefined;
        stuckEntry.tier1CodeEpoch = undefined;
        stuckEntry.tier1Attempted = true;
        stuckEntry.tier2 = undefined;
        stuckEntry.tier2CodeEpoch = undefined;
        // Keep tier1Attempted / tier2Attempted = true so a pathological zero-consumed exit
        // never thrashes Tier-1 / tryBuildTier2Region -> SHARED_WASM_CACHE in an infinite loop.
        stuckEntry.tier2Attempted = true;
        this.unregisterDispatchSlot(stuckEntry);
        const stepEntry = this.getOrDecodeBlock(stuckPc, true);
        const stepCycles = Math.max(1, stepEntry.block.totalCycles);
        views.i32[ccbCyclesOff32] = stepCycles;
        this.activeBurstBlock = stepEntry;
        this.activeBurstStartPs = startPs;
        this.activeBurstFullCycles = stepCycles;
        this.activeBurstCyclePs = cyclePs;
        this.activeBurstHorizonPs = writeBurstEndPs(views, ccb, startPs, stepCycles, cyclePs);
        try {
          exitReason = SHARED_TIER0.runBlock(
            this.layout,
            views,
            stepEntry.block,
            this.callbacks,
            false,
            true,
          );
        } finally {
          this.activeBurstBlock = undefined;
          this.activeBurstCycleOff = 0;
          this.activeBurstHorizonPs = 0;
        }
        consumed = Math.max(0, stepCycles - views.i32[ccbCyclesOff32]!);
      }
      this.localTimePs = startPs + consumed * cyclePs;
      this.attentionMask = views.u32[ccbAttnOff32]!;
      this.irqPendingMask = views.u32[(ccb + CCB_IRQ_PENDING_OFF) >>> 2]!;
      this.irqEnabledMask = views.u32[(ccb + CCB_IRQ_ENABLED_OFF) >>> 2]!;

      if (this.runtime.hasPendingLivePinWrites) {
        if (
          this.localTimePs > this.runtime.board.time &&
          this.runtime.boardCanExposeCpuTime(this, this.localTimePs)
        ) {
          (this.runtime.board as unknown as CpuSchedulerBoardHost).setBoardTimeFromCpu(
            this.localTimePs,
          );
        }
        const outcome = this.runtime.flushPendingLivePinWrites(this.localTimePs, this);
        if (outcome === 'need-boundary') {
          this.activeBurstExternalEffect = true;
          if (!this.runtime.board.boundaryIsClean()) {
            this.flagReschedule();
          }
        }
      }

      if (
        entry.block.hasDynamicJump &&
        !partialStep &&
        exitReason === CPU_EXIT_QUANTUM_END &&
        this.runState === 'run'
      ) {
        this.recordDynamicTarget(entry, this.readPc());
      }

      if (exitReason === CPU_EXIT_SLEEP) this.runState = 'sleep';
      else if (exitReason === CPU_EXIT_HALT) this.runState = 'halt';

      const trapped = this.debugState.active && this.postStepDebugCheck();
      if (this.activeBurstExternalEffect) anyExternalEffect = true;

      const pinFlushCanContinue =
        exitReason === CPU_EXIT_PIN_FLUSH &&
        !partialStep &&
        !trapped &&
        !anyExternalEffect &&
        consumed > 0 &&
        this.localTimePs < horizonPs &&
        (this.attentionMask & ~CPU_ATTN_PIN_FLUSH) === 0 &&
        this.runtime.board.boundaryIsClean();

      if (
        partialStep ||
        trapped ||
        anyExternalEffect ||
        (exitReason === CPU_EXIT_PIN_FLUSH && !pinFlushCanContinue) ||
        exitReason === CPU_EXIT_SLEEP ||
        exitReason === CPU_EXIT_HALT ||
        exitReason === CPU_EXIT_TRAP ||
        exitReason === CPU_EXIT_ATTENTION ||
        (this.attentionMask & CPU_ATTN_RESCHED) !== 0 ||
        consumed === 0 ||
        (isSoftQuantumCap && exitReason === CPU_EXIT_QUANTUM_END)
      ) {
        break;
      }
    }

    this.runtime.flushDeferredArenaPins();
    this.runtime.flushWasmBridge(false);
    return anyExternalEffect;
  }

  get totalInsnCount(): bigint {
    if (this.views === undefined) return 0n;
    return this.views.u64[(this.ccbOffset + CCB_INSN_COUNT_OFF) >>> 3]!;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.active = false;
    this.clock.detachCore(this);
    this.blockCache.clear();
    this.singleInsnCache.clear();
    this.trackedCodeMemories.clear();
    this.pendingTier2Heads.clear();
    this.fastDispatch.fill(undefined);
    this.mmioProfiles.clear();
    this.mmioProfileKeys.clear();
  }
}

export class CpuInstanceRuntime {
  readonly clocks = new Set<CpuClockDomainImpl>();
  readonly spaces: CpuAddressSpaceImpl[] = [];
  readonly spaceByName = new Map<string, CpuAddressSpaceImpl>();
  readonly cores: CpuCoreImpl[] = [];
  readonly coreById = new Map<string, CpuCoreImpl>();

  private layout: CpuArenaLayout | undefined;
  private views: CpuArenaViews | undefined;
  private wasmMemory: WasmMemoryHandle | undefined;
  private pinBindings: PinBinding[] = [];
  private pinBindingByName = new Map<string, PinBinding>();
  private highRailPin: ElectricalPin | undefined;
  private lowRailPin: ElectricalPin | undefined;
  private lastSyncedPinEpoch = -1;
  private lastSyncedStructEpoch = -1;
  private lastHasParked = false;
  private finalized = false;
  activeCallbackCore: CpuCoreImpl | undefined;
  private readonly boundStateCleanups: (() => void)[] = [];
  private readonly modelRunnerGroups: (() => void)[] = [];
  private stateResourceRegistered = false;
  readonly promotedPinIndices: number[] = [];
  private readonly promotedPinSet = new Set<number>();

  private wasmBridge: WasmSwitchedBridge | undefined;
  private wasmBridgeChecked = false;
  private wasmBridgeDirty = false;
  private readonly bridgeFrame = {
    publishPending: false,
    fusedPending: false,
  } as unknown as DirectJitFrame & { publishPending: boolean; fusedPending: boolean };
  private deferrablePinIndices: number[] = [];
  private deferrablePinMask = new Uint8Array(0);
  private readonly lowIntentCache = new Map<number, readonly ResistorBranch[]>();
  private readonly highIntentCache = new Map<number, readonly ResistorBranch[]>();
  private pinHandle0Code = new Int32Array(0);
  private pinHandle0Id = new Int32Array(0);
  private pinHandle1Code = new Int32Array(0);
  private pinHandle1Id = new Int32Array(0);
  private pinNextHandle = new Int32Array(0);
  private batchPinIndices = new Int32Array(0);
  private batchSlots = new Int32Array(0);
  private batchLevels = new Int32Array(0);
  private batchRailVs: (number | undefined)[] = [];
  private batchResistances = new Float64Array(0);
  private batchIntents: (readonly ResistorBranch[])[] = [];
  private batchFallbackIdx = new Int32Array(0);
  private readonly pendingLivePinIdx: number[] = [];
  private readonly pendingLiveLevel: number[] = [];
  private readonly pendingLiveRes: number[] = [];
  private pendingLivePinCount = 0;

  get hasPendingLivePinWrites(): boolean {
    return this.pendingLivePinCount > 0;
  }

  queuePendingLivePinWrite(pinIdx: number, level: number, resistanceOhms: number): void {
    const i = this.pendingLivePinCount++;
    this.pendingLivePinIdx[i] = pinIdx;
    this.pendingLiveLevel[i] = level;
    this.pendingLiveRes[i] = resistanceOhms;
  }

  flushPendingLivePinWrites(
    insnTime: number,
    core: CpuCoreImpl | undefined,
  ): 'fused-clean' | 'need-boundary' {
    const count = this.pendingLivePinCount;
    if (count === 0) return 'fused-clean';
    this.pendingLivePinCount = 0;
    const prof = (this.board as unknown as CpuBridgeBoardHost).profiler;
    const prevProf = prof !== undefined ? prof.enter(ProfilerBucket.MmioBus) : -1;
    let needBoundary = false;
    try {
      for (let i = 0; i < count; i++) {
        const outcome = this.handlePinWriteFromArena(
          this.pendingLivePinIdx[i]!,
          this.pendingLiveLevel[i]!,
          this.pendingLiveRes[i]!,
          insnTime,
          core,
        );
        if (outcome === 'need-boundary') needBoundary = true;
      }
    } finally {
      if (prof !== undefined) prof.leave(prevProf);
    }
    return needBoundary ? 'need-boundary' : 'fused-clean';
  }

  constructor(
    readonly instance: Instance,
    readonly board: InstanceBoard,
  ) {}

  createClockDomain(options: CpuClockDomainOptions): CpuClockDomain {
    if (this.board.phase !== 'initialize' || this.board.current !== this.instance) {
      throw this.board.error(
        'INVALID_CALL_STATE',
        'createClockDomain is initialization-only',
        this.instance,
      );
    }
    const domain = new CpuClockDomainImpl(this.instance, this.board, options);
    this.clocks.add(domain);
    this.instance.resources.push(domain);
    return domain;
  }

  createAddressSpace(options: CpuAddressSpaceOptions): CpuAddressSpace {
    if (this.board.phase !== 'initialize' || this.board.current !== this.instance) {
      throw this.board.error(
        'INVALID_CALL_STATE',
        'createAddressSpace is initialization-only',
        this.instance,
      );
    }
    const space = new CpuAddressSpaceImpl(this.instance, this.board, options);
    if (this.spaceByName.has(space.name)) {
      throw this.board.error(
        'INVALID_CONFIGURATION',
        `Duplicate address space "${space.name}"`,
        this.instance,
      );
    }
    this.spaces.push(space);
    this.spaceByName.set(space.name, space);
    this.instance.resources.push(space);
    return space;
  }

  attachCpu(options: CpuCoreOptions): CpuRegistration {
    if (this.board.phase !== 'initialize' || this.board.current !== this.instance) {
      throw this.board.error(
        'INVALID_CALL_STATE',
        'attachCpu is initialization-only',
        this.instance,
      );
    }
    try {
      dataObject(options, [
        'id',
        'isaId',
        'clock',
        'codeSpace',
        'dataSpaces',
        'endianness',
        'powerPins',
        'registers',
        'flags',
        'decodeInstruction',
        'checkInterrupt',
        'onTrap',
        'onFetchFault',
        'disassemble',
        'syncWasmBudgetBytes',
      ]);
    } catch (cause) {
      throw this.board.error('INVALID_BINDING', 'Invalid CpuCoreOptions', this.instance, cause);
    }
    const id = identity(options.id);
    const isaId = identity(options.isaId);
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(isaId)) {
      throw this.board.error('INVALID_CONFIGURATION', `Invalid isaId "${isaId}"`, this.instance);
    }
    if (this.coreById.has(id)) {
      throw this.board.error('INVALID_BINDING', `Duplicate CPU core id "${id}"`, this.instance);
    }
    if (
      options.syncWasmBudgetBytes !== undefined &&
      (typeof options.syncWasmBudgetBytes !== 'number' ||
        !Number.isFinite(options.syncWasmBudgetBytes) ||
        options.syncWasmBudgetBytes < 0)
    ) {
      throw this.board.error('INVALID_CONFIGURATION', 'Invalid syncWasmBudgetBytes', this.instance);
    }
    if (!(options.clock instanceof CpuClockDomainImpl) || !this.clocks.has(options.clock)) {
      throw this.board.error(
        'INVALID_BINDING',
        'CpuCore clock must belong to this instance',
        this.instance,
      );
    }
    if (
      !(options.codeSpace instanceof CpuAddressSpaceImpl) ||
      !this.spaceByName.has(options.codeSpace.name)
    ) {
      throw this.board.error(
        'INVALID_BINDING',
        'CpuCore codeSpace must belong to this instance',
        this.instance,
      );
    }
    const dataSpaces = new Map<string, CpuAddressSpaceImpl>();
    if (options.dataSpaces !== undefined) {
      dataObject(options.dataSpaces);
      for (const [alias, space] of Object.entries(options.dataSpaces)) {
        if (!(space instanceof CpuAddressSpaceImpl) || !this.spaceByName.has(space.name)) {
          throw this.board.error(
            'INVALID_BINDING',
            `dataSpaces["${alias}"] must belong to this instance`,
            this.instance,
          );
        }
        dataSpaces.set(alias, space);
      }
    }
    const endianness = options.endianness ?? 'little';
    if (endianness !== 'little' && endianness !== 'big') {
      throw this.board.error(
        'INVALID_CONFIGURATION',
        `Invalid endianness "${String(endianness)}"`,
        this.instance,
      );
    }
    if (!Array.isArray(options.registers) || options.registers.length === 0) {
      throw this.board.error(
        'INVALID_BINDING',
        'CpuCore requires a non-empty registers array',
        this.instance,
      );
    }
    const regNames = new Set<string>();
    let pcCount = 0;
    for (const r of options.registers) {
      if (regNames.has(r.name)) {
        throw this.board.error('INVALID_BINDING', `Duplicate register "${r.name}"`, this.instance);
      }
      regNames.add(r.name);
      if (r.role === 'pc') pcCount++;
    }
    if (pcCount !== 1) {
      throw this.board.error(
        'INVALID_BINDING',
        'CpuCore registers must contain exactly one role="pc" register',
        this.instance,
      );
    }
    if (typeof options.decodeInstruction !== 'function') {
      throw this.board.error(
        'INVALID_BINDING',
        'CpuCore requires decodeInstruction callback',
        this.instance,
      );
    }
    if (options.powerPins !== undefined) {
      dataObject(options.powerPins, ['high', 'low']);
      this.highRailPin = this.instance.pin(options.powerPins.high);
      this.lowRailPin = this.instance.pin(options.powerPins.low);
    }

    const core = new CpuCoreImpl(this, options, options.clock, options.codeSpace, dataSpaces);
    this.cores.push(core);
    this.coreById.set(id, core);
    options.clock.attachCore(core);
    this.instance.resources.push(core);

    const registration: CpuRegistration = {
      handle: core.handle,
      stats: () => core.getStats(),
      dispose: () => {
        core.dispose();
      },
    };
    return registration;
  }

  runWithCallbackCore<T>(core: CpuCoreImpl, fn: () => T): T {
    const prev = this.activeCallbackCore;
    this.activeCallbackCore = core;
    try {
      return fn();
    } finally {
      this.activeCallbackCore = prev;
    }
  }

  resolveActiveTimePs(): number {
    if (this.activeCallbackCore !== undefined) {
      return Math.max(this.board.time, this.activeCallbackCore.getCurrentInstructionTimePs());
    }
    return this.board.time;
  }

  resolveCanonicalSendTimePs(): number {
    if (this.activeCallbackCore !== undefined) {
      const t = Math.max(this.board.time, this.activeCallbackCore.getCurrentInstructionTimePs());
      if (t > this.board.time && this.boardCanExposeCpuTime(this.activeCallbackCore, t)) {
        (this.board as unknown as CpuSchedulerBoardHost).setBoardTimeFromCpu(t);
        return t;
      }
      if (t > this.board.time) {
        return this.board.time;
      }
      return t;
    }
    return this.board.time;
  }

  invalidateBoundModelRunners(): void {
    for (const reset of this.modelRunnerGroups) reset();
  }

  assertCpuCallbackAccess(allowFaulted: boolean): void {
    this.board.assertAlive(this.instance);
    if (
      this.board.phase === 'translate' ||
      this.board.phase === 'dispose' ||
      this.board.phase === 'assembly'
    ) {
      throw this.board.error(
        'INVALID_CALL_STATE',
        'Operation is not allowed in this phase',
        this.instance,
      );
    }
    if (!allowFaulted && this.board.status === 'faulted') {
      throw this.board.error('BOARD_FAULTED', 'Board is faulted', this.instance);
    }
  }

  bindState<T extends number | boolean = number>(name: string): CpuBoundState<T> {
    if (typeof name !== 'string' || this.instance.declarations.get(name)?.kind !== 'state') {
      throw this.board.error(
        'INVALID_BINDING',
        `Unknown state "${String(name)}" on instance "${this.instance.id}"`,
        this.instance,
      );
    }
    const slot: ResourceSlot = this.instance.stateResources.get(name)!;
    const instance = this.instance;
    const board = this.board;
    if (!this.stateResourceRegistered) {
      this.stateResourceRegistered = true;
      instance.resources.push({
        dispose: () => {
          for (const cleanup of this.boundStateCleanups.splice(0)) cleanup();
        },
      });
    }
    return {
      read: () => {
        this.assertCpuCallbackAccess(true);
        return instance.states.get(name) as T;
      },
      write: (value: T) => {
        this.assertCpuCallbackAccess(false);
        instance.host.write(name, value);
        if (this.activeCallbackCore !== undefined && !board.boundaryIsClean()) {
          this.activeCallbackCore.markExternalMmioEffect();
        }
      },
      onDidChange: (listener: (value: T) => void): Disposable => {
        if (typeof listener !== 'function') {
          throw board.error(
            'INVALID_CONFIGURATION',
            'onDidChange requires a listener function',
            instance,
          );
        }
        slot.stateListeners ??= new Set();
        const wrapped = () => {
          listener(instance.states.get(name) as T);
        };
        slot.stateListeners.add(wrapped);
        const cleanup = () => {
          slot.stateListeners?.delete(wrapped);
        };
        this.boundStateCleanups.push(cleanup);
        let disposed = false;
        return {
          dispose: () => {
            if (disposed) return;
            disposed = true;
            cleanup();
          },
        };
      },
    };
  }

  bindModelFunctions(
    build?: (device: DeviceIR) => readonly Extract<DeclarationIR, { kind: 'function' }>[],
  ): Readonly<Record<string, (...args: (number | boolean)[]) => unknown>> {
    const resolver = build ?? DEFAULT_MODEL_FN_BUILDER;
    if (typeof resolver !== 'function') {
      throw this.board.error(
        'INVALID_CONFIGURATION',
        'bindModelFunctions requires a builder function',
        this.instance,
      );
    }
    const baseModel = this.instance.entry.model;
    let perModel = compiledModelFnCache.get(baseModel);
    if (perModel === undefined) {
      perModel = new WeakMap();
      compiledModelFnCache.set(baseModel, perModel);
    }
    let bundle = perModel.get(resolver);
    if (bundle === undefined) {
      const built = resolver(baseModel);
      if (!Array.isArray(built)) {
        throw this.board.error(
          'INVALID_BINDING',
          'bindModelFunctions callback must return function declarations',
          this.instance,
        );
      }
      const tableKey: object = built.length > 0 ? built : DEFAULT_MODEL_FN_BUILDER;
      bundle = perModel.get(tableKey);
      if (bundle === undefined) {
        const nextModel = built.length > 0 ? validateJitFunctions(baseModel, built) : baseModel;
        const builtNames = new Set(built.map((d) => d.name));
        const allFns = new Map<string, RegionIR>();
        const names: string[] = [];
        for (const decl of nextModel.declarations) {
          if (decl.kind !== 'function') continue;
          allFns.set(decl.name, decl.body);
          if (built.length === 0 || builtNames.has(decl.name)) {
            names.push(decl.name);
          }
        }
        const library = createSynchronousFunctionLibrary((name) => allFns.get(name), {
          bindResources: true,
          directResources: true,
          hoistConstResistors: true,
        });
        bundle = { names, allFns, library };
        perModel.set(tableKey, bundle);
      }
      perModel.set(resolver, bundle);
    }

    const instance = this.instance;
    const board = this.board;
    const allFns = bundle.allFns;
    const library = bundle.library;
    let boundLib: SynchronousBoundLibrary | undefined;
    let genHost: typeof instance.host | undefined;

    const getGenHost = () => {
      if (genHost === undefined) {
        genHost = {
          ...instance.host,
          call: (name, args) => {
            const extra = allFns.get(name);
            return extra !== undefined
              ? compileBody(extra)(genHost!, args)
              : instance.invoke(name, args, genHost!);
          },
        };
      }
      return genHost;
    };

    const createRunner = (name: string): ((...args: (number | boolean)[]) => unknown) => {
      boundLib ??= library.bind(instance.host);
      const syncPos = boundLib.getPositionalRunner(name);
      if (syncPos !== undefined) {
        return (...args: (number | boolean)[]) => {
          this.assertCpuCallbackAccess(false);
          const result = syncPos(...args);
          if (!board.boundaryIsClean()) {
            this.reconcileExternalPinIntents();
            if (this.activeCallbackCore !== undefined) {
              this.activeCallbackCore.markExternalMmioEffect();
            }
          }
          return result;
        };
      }
      const body = allFns.get(name)!;
      const genFn = compileBody(body);
      return (...args: (number | boolean)[]) => {
        this.assertCpuCallbackAccess(false);
        const step = genFn(getGenHost(), args).next();
        if (!step.done) {
          throw board.error(
            'MODEL_EXECUTION_FAILED',
            `Unexpected suspension in model function "${name}"`,
            instance,
          );
        }
        if (!board.boundaryIsClean()) {
          this.reconcileExternalPinIntents();
          if (this.activeCallbackCore !== undefined) {
            this.activeCallbackCore.markExternalMmioEffect();
          }
        }
        return step.value;
      };
    };

    let runnerEpoch = 0;
    this.modelRunnerGroups.push(() => {
      boundLib = undefined;
      runnerEpoch++;
    });

    const facade: Record<string, (...args: (number | boolean)[]) => unknown> = Object.create(null);
    for (const name of bundle.names) {
      let cached: ((...args: (number | boolean)[]) => unknown) | undefined;
      let cachedEpoch = -1;
      facade[name] = (...args: (number | boolean)[]) => {
        if (cachedEpoch !== runnerEpoch) {
          cached = createRunner(name);
          cachedEpoch = runnerEpoch;
        }
        return cached!(...args);
      };
    }
    return Object.freeze(facade);
  }

  hasExecutableMemory(name: string): boolean {
    if (this.board.phase === 'initialize') {
      return this.spaces.some((s) => !s.disposed && s.hasExecutableMemory(name));
    }
    return this.cores.some(
      (c) => c.isActive() && c.allSpaces.some((s) => !s.disposed && s.hasExecutableMemory(name)),
    );
  }

  private readonly executedWritableMemories = new Set<string>();
  private safeExecWriteCache: ReadonlySet<string> | undefined;

  getSafeExecutableWriteMemories(): ReadonlySet<string> {
    if (this.safeExecWriteCache !== undefined) return this.safeExecWriteCache;
    const safe = new Set<string>();
    for (const sp of this.spaces) {
      if (sp.disposed) continue;
      for (const r of sp.memRanges) {
        if (r.writable && r.executable && !this.executedWritableMemories.has(r.memory)) {
          safe.add(r.memory);
        }
      }
    }
    this.safeExecWriteCache = safe;
    return safe;
  }

  markExecutableWritableRange(memoryName: string, memOffset: number, byteLength: number): void {
    let newlyExecuted = !this.executedWritableMemories.has(memoryName);
    for (const sp of this.spaces) {
      if (!sp.disposed) {
        if (sp.markExecutedMemoryRange(memoryName, memOffset, byteLength)) {
          newlyExecuted = true;
        }
      }
    }
    if (newlyExecuted && !this.executedWritableMemories.has(memoryName)) {
      this.executedWritableMemories.add(memoryName);
      this.safeExecWriteCache = undefined;
      for (const core of this.cores) {
        core.invalidateCompiledModulesForWritableExecTransition();
      }
    }
  }

  onMemoryChanged(name: string, offset?: number, size?: number): boolean {
    let anyInvalidated = false;
    for (const core of this.cores) {
      if (core.invalidateCodeRange(name, offset, size)) {
        anyInvalidated = true;
      }
    }
    return anyInvalidated;
  }

  finalizeArena(): void {
    if (this.finalized || this.cores.length === 0) return;
    this.finalized = true;

    const wasmApi = getWasmHostApi();
    if (wasmApi === undefined) {
      throw new Error('WebAssembly is unavailable in this environment');
    }

    // Collect deduplicated mapped memories across all declared CPU address spaces
    const mappedMemNames = new Set<string>();
    for (const space of this.spaces) {
      for (const r of space.memRanges) mappedMemNames.add(r.memory);
    }
    const memSpecs = [...mappedMemNames].map((name) => ({
      name,
      size: this.instance.memories.get(name)!.length,
    }));

    // Index all pins of this instance
    this.pinBindings = [];
    this.pinBindingByName.clear();
    let pinIdx = 0;
    for (const [name, pin] of this.instance.pins) {
      const binding: PinBinding = {
        index: pinIdx++,
        name,
        pin,
        electricalSlot: this.board.electricalSlot(pin),
        arenaOffset: -1,
        lastSyncedDriveCode: -2,
        lastSyncedIntent: undefined,
      };
      this.pinBindings.push(binding);
      this.pinBindingByName.set(name, binding);
    }

    // Resolve default VDD / VSS rails if explicit powerPins not provided
    if (this.highRailPin === undefined) {
      for (const candidate of HIGH_RAIL_NAMES) {
        const p = this.instance.pins.get(candidate);
        if (p !== undefined) {
          this.highRailPin = p;
          break;
        }
      }
      if (this.highRailPin === undefined) {
        for (const p of this.instance.pins.values()) {
          const netV = this.board.constantPinSamples?.[this.board.electricalSlot(p)]?.voltage;
          if (netV !== null && netV !== undefined && netV > 0) {
            this.highRailPin = p;
            break;
          }
        }
      }
    }
    if (this.lowRailPin === undefined) {
      for (const candidate of LOW_RAIL_NAMES) {
        const p = this.instance.pins.get(candidate);
        if (p !== undefined) {
          this.lowRailPin = p;
          break;
        }
      }
      if (this.lowRailPin === undefined) {
        for (const p of this.instance.pins.values()) {
          const netV = this.board.constantPinSamples?.[this.board.electricalSlot(p)]?.voltage;
          if (netV === 0) {
            this.lowRailPin = p;
            break;
          }
        }
      }
    }

    let layout: CpuArenaLayout;
    try {
      layout = computeCpuArenaLayout(
        this.cores.map((c) => c.toCoreSpec()),
        this.spaces.map((s) => s.toSpaceSpec()),
        memSpecs,
        this.pinBindings.map((p) => p.name),
      );
    } catch (cause) {
      throw this.board.error(
        'INVALID_BINDING',
        cause instanceof Error ? cause.message : String(cause),
        this.instance,
        cause,
      );
    }

    const wasmMemory = new wasmApi.Memory({
      initial: layout.pageCount,
    });
    const views = createCpuArenaViews(wasmMemory.buffer);

    this.layout = layout;
    this.wasmMemory = wasmMemory;
    this.views = views;

    // Move mapped memory backing buffers zero-copy into the non-detachable CpuArena
    for (const memLayout of layout.memories) {
      const existing = this.instance.memories.get(memLayout.name)!;
      const arenaSlice = new Uint8Array(wasmMemory.buffer, memLayout.arenaOffset, memLayout.size);
      arenaSlice.set(existing);
      const arenaView = new DataView(wasmMemory.buffer, memLayout.arenaOffset, memLayout.size);
      this.instance.rebindMemoryBuffer(memLayout.name, arenaSlice, arenaView);
    }

    // Bind pin arena offsets
    for (const binding of this.pinBindings) {
      binding.arenaOffset = layout.pinByName.get(binding.name)!.arenaOffset;
      views.i32[(binding.arenaOffset + PIN_DRIVE_CODE_OFF) >>> 2] = -2;
    }
    const pinCount = this.pinBindings.length;
    this.deferrablePinMask = new Uint8Array(pinCount);
    this.pinHandle0Code = new Int32Array(pinCount).fill(-2);
    this.pinHandle0Id = new Int32Array(pinCount).fill(-1);
    this.pinHandle1Code = new Int32Array(pinCount).fill(-2);
    this.pinHandle1Id = new Int32Array(pinCount).fill(-1);
    this.pinNextHandle = new Int32Array(pinCount);
    this.batchPinIndices = new Int32Array(pinCount);
    this.batchSlots = new Int32Array(pinCount);
    this.batchLevels = new Int32Array(pinCount);
    this.batchRailVs = new Array(pinCount).fill(undefined);
    this.batchResistances = new Float64Array(pinCount);
    this.batchIntents = new Array(pinCount).fill(EMPTY_BRANCHES);
    this.batchFallbackIdx = new Int32Array(pinCount);

    // Bind spaces & cores
    for (const space of this.spaces) space.bindArena(layout, views);
    for (let i = 0; i < this.cores.length; i++) {
      this.cores[i]!.bindArena(layout, i, views, wasmMemory);
    }
    this.lastSyncedPinEpoch = -1;
    this.lastSyncedStructEpoch = -1;
    this.syncPinsBeforeBurst();
  }

  private ensureWasmBridge(): WasmSwitchedBridge | undefined {
    if (this.wasmBridgeChecked) return this.wasmBridge;
    const host = this.board as unknown as CpuBridgeBoardHost;
    if (this.board.phase !== 'execute') return undefined;
    this.wasmBridgeChecked = true;
    if (
      !host.boardFusion ||
      host.execution !== 'throughput' ||
      Object.hasOwn(this.instance, 'writeIntent') ||
      this.pinBindings.length === 0
    ) {
      return undefined;
    }
    const pinNames = this.pinBindings.map((b) => b.name);
    const pinObjects = this.pinBindings.map((b) => b.pin);
    const pinElectricalSlots = Int32Array.from(this.pinBindings, (b) => b.electricalSlot);
    const bank = this.instance.directStateBank();
    const layout: DirectJitLayout = {
      stateNames: bank.stateNames,
      stateSlots: bank.stateSlots,
      memoryNames: [],
      states: new Map(),
      stateValues: bank.stateValues,
      memories: new Map(),
      memoryBanks: [],
      memoryViews: [],
      memoryVersionSlots: [],
      pinNames,
      pins: new Map(pinNames.map((n, idx) => [n, idx])),
      pinObjects,
      pinElectricalSlots,
    };
    this.wasmBridge = createBoardWasmBridge(
      host as unknown as JitRuntimeHost,
      this.instance,
      layout,
    );
    return this.wasmBridge;
  }

  private resolveCachedIntent(
    level: number,
    resCode: number,
    resistanceOhms: number,
  ): readonly ResistorBranch[] | undefined {
    if (level < 0) return EMPTY_BRANCHES;
    if (level === 0) {
      if (this.lowRailPin === undefined) return undefined;
      let cached = this.lowIntentCache.get(resCode);
      if (cached === undefined) {
        cached = this.instance.resistorIntent(this.lowRailPin.name, resistanceOhms);
        if (this.lowIntentCache.size < 32) this.lowIntentCache.set(resCode, cached);
      }
      return cached;
    }
    if (this.highRailPin === undefined) return undefined;
    let cached = this.highIntentCache.get(resCode);
    if (cached === undefined) {
      cached = this.instance.resistorIntent(this.highRailPin.name, resistanceOhms);
      if (this.highIntentCache.size < 32) this.highIntentCache.set(resCode, cached);
    }
    return cached;
  }

  private railVoltageForLevel(level: number): number | undefined {
    if (level < 0) return undefined;
    const rail = level === 0 ? this.lowRailPin : this.highRailPin;
    if (rail === undefined) return undefined;
    const slot = this.board.electricalSlot(rail);
    return this.board.constantPinSamples[slot]?.voltage ?? undefined;
  }

  private lookupLearnedHandle(pinIdx: number, driveCode: number): number {
    if (this.pinHandle0Code[pinIdx] === driveCode) return this.pinHandle0Id[pinIdx]!;
    if (this.pinHandle1Code[pinIdx] === driveCode) return this.pinHandle1Id[pinIdx]!;
    return -1;
  }

  private learnHandleInBridge(
    bridge: WasmSwitchedBridge,
    pinIdx: number,
    driveCode: number,
    intent: readonly ResistorBranch[],
  ): void {
    let handle = this.lookupLearnedHandle(pinIdx, driveCode);
    if (handle < 0) {
      handle = this.pinNextHandle[pinIdx]!;
      this.pinNextHandle[pinIdx] = handle + 1;
      // Rotate into the 2-slot cache so the two hottest drive codes stay resident.
      this.pinHandle1Code[pinIdx] = this.pinHandle0Code[pinIdx]!;
      this.pinHandle1Id[pinIdx] = this.pinHandle0Id[pinIdx]!;
      this.pinHandle0Code[pinIdx] = driveCode;
      this.pinHandle0Id[pinIdx] = handle;
    }
    bridge.learnPinHandle(pinIdx, handle, intent, this);
  }

  private refreshPromotedPinLevels(): void {
    if (this.views === undefined || this.promotedPinIndices.length === 0) return;
    const views = this.views;
    const bridge = this.wasmBridge;
    for (let i = 0; i < this.promotedPinIndices.length; i++) {
      const pIdx = this.promotedPinIndices[i]!;
      const b = this.pinBindings[pIdx];
      if (b === undefined) continue;
      let lvlCode: number;
      if (bridge !== undefined && this.wasmBridgeDirty) {
        const bLvl = bridge.readPinLevel?.(pIdx) ?? -1;
        if (bLvl >= 0) {
          lvlCode = bLvl;
        } else {
          const lvl = b.pin.sample.level;
          lvlCode = lvl === 'low' ? 0 : lvl === 'high' ? 1 : 2;
        }
      } else {
        const lvl = b.pin.sample.level;
        lvlCode = lvl === 'low' ? 0 : lvl === 'high' ? 1 : 2;
      }
      views.i32[(b.arenaOffset + PIN_CONNECTED_AND_LEVEL_OFF) >>> 2] = 0x8000_0000 | lvlCode | 0;
    }
  }

  flushWasmBridge(invalidateSync = false): void {
    if (this.wasmBridge === undefined) return;
    if (!this.wasmBridgeDirty && !invalidateSync) return;
    const prof = (this.board as unknown as CpuBridgeBoardHost).profiler;
    const prevBucket = prof !== undefined ? prof.enter(ProfilerBucket.JsBridge) : -1;
    try {
      this.wasmBridgeDirty = false;
      this.bridgeFrame.publishPending = false;
      this.bridgeFrame.fusedPending = false;
      this.wasmBridge.flushOut(this.bridgeFrame, invalidateSync);
    } finally {
      if (prof !== undefined) prof.leave(prevBucket);
    }
  }

  invalidateWasmBridgeSync(): void {
    if (this.wasmBridge !== undefined) {
      this.flushWasmBridge(true);
    }
  }

  /**
   * Reconcile CpuArena `PIN_DRIVE_CODE_OFF` caches after a bound DDL model function mutates
   * `pin.intent` directly (bypassing `writePinDriveByName` / `WRITE_PIN`), so subsequent inline
   * Wasm `WRITE_PIN` guards never skip a drive change against a stale arena drive code.
   */
  reconcileExternalPinIntents(): void {
    this.invalidateWasmBridgeSync();
    const views = this.views;
    if (views === undefined) return;
    const bindings = this.pinBindings;
    for (let i = 0; i < bindings.length; i++) {
      const b = bindings[i]!;
      if (b.arenaOffset < 0) continue;
      if (b.pin.intent !== b.lastSyncedIntent) {
        views.i32[(b.arenaOffset + PIN_DRIVE_CODE_OFF) >>> 2] = -2;
        b.lastSyncedDriveCode = -2;
        b.lastSyncedIntent = b.pin.intent;
      }
    }
  }

  flushBeforeExternalCallback(): void {
    this.flushDeferredArenaPins();
    if (this.pendingLivePinCount > 0) {
      const t =
        this.activeCallbackCore !== undefined
          ? this.activeCallbackCore.getCurrentInstructionTimePs()
          : this.board.time;
      const outcome = this.flushPendingLivePinWrites(t, this.activeCallbackCore);
      if (outcome === 'need-boundary' && this.activeCallbackCore !== undefined) {
        this.activeCallbackCore.markExternalMmioEffect();
      }
    }
    this.flushWasmBridge(false);
  }

  readPinLevelByName(pinName: string): 0 | 1 | -1 {
    this.flushBeforeExternalCallback();
    const binding = this.pinBindingByName.get(pinName);
    const pin = binding?.pin ?? this.instance.pin(pinName);
    const eSlot = binding?.electricalSlot ?? this.board.electricalSlot(pin);
    if (this.board.deadElectricalSlots[eSlot] !== 0) {
      this.board.promoteDeadPin(eSlot);
    }
    if (this.board.deferredSampleMask[eSlot] !== 0 || this.board.parkedPinMask[eSlot] !== 0) {
      this.board.ensurePinFresh(eSlot);
    }
    const lvl = pin.sample.level;
    return lvl === 'low' ? 0 : lvl === 'high' ? 1 : -1;
  }

  readPinLevelByIndex(pinIdx: number): 0 | 1 | -1 {
    const binding = this.pinBindings[pinIdx];
    if (binding === undefined) return -1;
    if (this.wasmBridge !== undefined && this.wasmBridgeDirty) {
      const bLvl = this.wasmBridge.readPinLevel?.(pinIdx) ?? -1;
      if (bLvl >= 0) return bLvl === 0 ? 0 : bLvl === 1 ? 1 : -1;
    }
    return this.readPinLevelByName(binding.name);
  }

  writePinDriveByName(pinName: string, level: 0 | 1 | -1, resistanceOhms?: number): void {
    this.flushBeforeExternalCallback();
    const r = defaultResistance(resistanceOhms);
    const binding = this.pinBindingByName.get(pinName);
    if (binding !== undefined && this.views !== undefined && binding.arenaOffset >= 0) {
      const norm = level < 0 ? -1 : level !== 0 ? 1 : 0;
      const resCode = Math.min(0x3fff_ffff, Math.round(r * 1000)) & 0x3fff_ffff;
      const code = norm < 0 ? -1 : (norm << 30) | resCode;
      this.views.i32[(binding.arenaOffset + PIN_DRIVE_CODE_OFF) >>> 2] = code;
      binding.lastSyncedDriveCode = code;
    }
    let intent: readonly ResistorBranch[];
    if (level < 0) {
      intent = [];
    } else if (level === 0) {
      if (this.lowRailPin === undefined) {
        if (binding !== undefined && this.board.deadElectricalSlots[binding.electricalSlot] !== 0) {
          return;
        }
        throw this.board.error(
          'INVALID_BINDING',
          `Cannot drive pin "${pinName}" low without a low/ground power rail`,
          this.instance,
        );
      }
      intent = this.instance.resistorIntent(this.lowRailPin.name, r);
    } else {
      if (this.highRailPin === undefined) {
        if (binding !== undefined && this.board.deadElectricalSlots[binding.electricalSlot] !== 0) {
          return;
        }
        throw this.board.error(
          'INVALID_BINDING',
          `Cannot drive pin "${pinName}" high without a VDD/VCC power rail`,
          this.instance,
        );
      }
      intent = this.instance.resistorIntent(this.highRailPin.name, r);
    }
    if (this.instance.writeIntent(pinName, intent)) {
      this.invalidateWasmBridgeSync();
    }
    if (binding !== undefined) {
      binding.lastSyncedIntent = binding.pin.intent;
    }
    if (this.activeCallbackCore !== undefined && !this.board.boundaryIsClean()) {
      this.activeCallbackCore.markExternalMmioEffect();
    }
  }

  applyPinDriveFromArena(pinIdx: number, level: number, resistanceOhms: number): void {
    const binding = this.pinBindings[pinIdx];
    if (binding === undefined) return;
    const resCode =
      Math.min(0x3fff_ffff, Math.max(1, Math.round(resistanceOhms * 1000))) & 0x3fff_ffff;
    const intent = this.resolveCachedIntent(level, resCode, resistanceOhms);
    if (intent === undefined) return;
    if (this.views !== undefined && binding.arenaOffset >= 0) {
      binding.lastSyncedDriveCode =
        this.views.i32[(binding.arenaOffset + PIN_DRIVE_CODE_OFF) >>> 2]!;
    }
    this.instance.writeIntent(binding.name, intent);
    binding.lastSyncedIntent = binding.pin.intent;
  }

  handlePinWriteFromArena(
    pinIdx: number,
    level: number,
    resistanceOhms: number,
    insnTime: number,
    core: CpuCoreImpl | undefined,
  ): 'fused-clean' | 'need-boundary' {
    const binding = this.pinBindings[pinIdx];
    if (binding === undefined) return 'fused-clean';

    // Coalesce any deferred digital bus pins (e.g. D0..D15) before evaluating this edge.
    this.flushDeferredArenaPins();

    const host = this.board as unknown as CpuBridgeBoardHost;
    const resCode =
      Math.min(0x3fff_ffff, Math.max(1, Math.round(resistanceOhms * 1000))) & 0x3fff_ffff;
    const normLvl = level < 0 ? -1 : level !== 0 ? 1 : 0;
    const driveCode = normLvl < 0 ? -1 : (normLvl << 30) | resCode;

    if (
      host.cpuCores.length !== 1 ||
      !host.boardFusion ||
      host.execution !== 'throughput' ||
      Object.hasOwn(this.instance, 'writeIntent')
    ) {
      this.flushWasmBridge(true);
      this.applyPinDriveFromArena(pinIdx, level, resistanceOhms);
      return this.board.boundaryIsClean() ? 'fused-clean' : 'need-boundary';
    }

    const intent = this.resolveCachedIntent(normLvl, resCode, resistanceOhms);
    if (intent === undefined) return 'fused-clean';

    const eSlot = binding.electricalSlot;
    const switched = host.switchedNetBySlot[eSlot];
    const bank = host.digitalNetBank;
    const bridge = this.ensureWasmBridge();

    // Path 1: WasmSwitchedBridge direct Wasm-to-Wasm pin edge + reaction execution.
    if (bridge !== undefined) {
      const prevBridgeProf =
        host.profiler !== undefined ? host.profiler.enter(ProfilerBucket.ElectricalSwitched) : -1;
      try {
        if (bridge.syncIn(this.bridgeFrame, this)) {
          const handle = this.lookupLearnedHandle(pinIdx, driveCode);
          if (handle >= 0) {
            const rc = bridge.writePinWasm(pinIdx, handle, 1);
            if (rc === 0) {
              this.wasmBridgeDirty = true;
              binding.lastSyncedDriveCode = driveCode;
              binding.lastSyncedIntent = intent;
              if (bank !== undefined && switched !== undefined) {
                const lvlCode = bridge.readPinLevel?.(pinIdx) ?? -1;
                if (lvlCode >= 0 && bank.eligible[switched.netIdx] === 1) {
                  bank.setNetCode(switched.netIdx, lvlCode as 0 | 1 | 2);
                }
              }
              this.refreshPromotedPinLevels();
              return 'fused-clean';
            }
            if (rc === 1) {
              this.wasmBridgeDirty = true;
              binding.lastSyncedDriveCode = driveCode;
              binding.lastSyncedIntent = intent;
              const sRc = bridge.settleFusedWasm(insnTime);
              if (bank !== undefined && switched !== undefined) {
                const lvlCode = bridge.readPinLevel?.(pinIdx) ?? -1;
                if (lvlCode >= 0 && bank.eligible[switched.netIdx] === 1) {
                  bank.setNetCode(switched.netIdx, lvlCode as 0 | 1 | 2);
                }
              }
              if (sRc === 0) {
                this.refreshPromotedPinLevels();
                return 'fused-clean';
              }
              this.flushWasmBridge(true);
              if (sRc === -1) {
                const err = bridge.takePendingError();
                if (err.hasError) throw err.error;
              }
              if (sRc === 1 && this.bridgeFrame.fusedPending) {
                this.bridgeFrame.fusedPending = false;
                const prevNextEvent = this.board.events.nextTime;
                const settled = host.settleFusedSwitched(insnTime, this.instance);
                if (
                  settled &&
                  this.board.boundaryIsClean() &&
                  this.board.events.nextTime >= prevNextEvent &&
                  (core === undefined || (core.attentionMask & ~INTERNAL_ATTENTION_MASK) === 0)
                ) {
                  this.refreshPromotedPinLevels();
                  return 'fused-clean';
                }
              }
              return 'need-boundary';
            }
          }
          // rc === 2 (declined or unlearned handle): flush any dirty bridge state before JS fallback.
          this.flushWasmBridge(true);
        }
      } finally {
        if (host.profiler !== undefined) host.profiler.leave(prevBridgeProf);
      }
    }

    // Path 2: SwitchedNet / DigitalNetBank / Synchronous Fused Reaction in JS + bridge handle learning.
    if (this.views !== undefined && binding.arenaOffset >= 0) {
      binding.lastSyncedDriveCode = driveCode;
      binding.lastSyncedIntent = intent;
    }

    if (
      switched !== undefined &&
      switched.active &&
      !switched.cyclic &&
      !switched.pending &&
      !switched.fusedPending &&
      !host.hasParkedOscillators &&
      host.constantPinSwitchedNets[eSlot] === undefined
    ) {
      const prevElecProf =
        host.profiler !== undefined ? host.profiler.enter(ProfilerBucket.ElectricalSwitched) : -1;
      try {
        if (switched.directSync === undefined && !host.hasSwitchedObservers(switched)) {
          if (bank !== undefined && bank.eligible[switched.netIdx] === 1) {
            const res = bank.applyPinDrive(
              eSlot,
              normLvl,
              this.railVoltageForLevel(normLvl),
              resistanceOhms,
              intent,
              false,
            );
            if (res >= 0) {
              if (res === 1) host.versionEpochBox[0]!++;
              host.noteSwitchedSolve();
              if (bridge !== undefined) this.learnHandleInBridge(bridge, pinIdx, driveCode, intent);
              this.refreshPromotedPinLevels();
              return 'fused-clean';
            }
          }
          binding.pin.intent = intent;
          if (host.settleSwitchedNetInPlace(switched)) {
            if (bridge !== undefined) this.learnHandleInBridge(bridge, pinIdx, driveCode, intent);
            this.refreshPromotedPinLevels();
            return 'fused-clean';
          }
        } else if (switched.directSync !== undefined && this.board.boundaryIsClean()) {
          binding.pin.intent = intent;
          const skipRes = host.trySkipSingleWriteFusedEdge(switched, binding.pin, intent);
          if (skipRes === 1) {
            if (bridge !== undefined) this.learnHandleInBridge(bridge, pinIdx, driveCode, intent);
            this.refreshPromotedPinLevels();
            return 'fused-clean';
          }
          if (skipRes === 2 || host.stageFusedSwitched(switched)) {
            const prevNextEvent = this.board.events.nextTime;
            const settled = host.settleFusedSwitched(insnTime, this.instance);
            if (bridge !== undefined) this.learnHandleInBridge(bridge, pinIdx, driveCode, intent);
            if (
              settled &&
              this.board.boundaryIsClean() &&
              this.board.events.nextTime >= prevNextEvent &&
              (core === undefined || (core.attentionMask & ~INTERNAL_ATTENTION_MASK) === 0)
            ) {
              this.refreshPromotedPinLevels();
              return 'fused-clean';
            }
            return 'need-boundary';
          }
        }
      } finally {
        if (host.profiler !== undefined) host.profiler.leave(prevElecProf);
      }
    }

    // Path 3: Generic residual / observer / fallback path.
    this.instance.writeIntent(binding.name, intent);
    return this.board.boundaryIsClean() ? 'fused-clean' : 'need-boundary';
  }

  ensurePinsPromoted(pinIndices: readonly number[]): void {
    let promotedNew = false;
    for (const idx of pinIndices) {
      if (!this.promotedPinSet.has(idx)) {
        if (!promotedNew) {
          this.flushDeferredArenaPins();
          promotedNew = true;
        }
        this.promotedPinSet.add(idx);
        this.promotedPinIndices.push(idx);
      }
      const binding = this.pinBindings[idx];
      if (binding === undefined) continue;
      if (this.board.deadElectricalSlots[binding.electricalSlot] !== 0) {
        this.board.promoteDeadPin(binding.electricalSlot);
        this.lastSyncedPinEpoch = -1;
        this.lastSyncedStructEpoch = -1;
      }
    }
    if (promotedNew) {
      this.lastSyncedPinEpoch = -1;
      this.lastSyncedStructEpoch = -1;
    }
  }

  resetPinSyncEpoch(): void {
    this.lastSyncedPinEpoch = -1;
    this.lastSyncedStructEpoch = -1;
  }

  syncPinsBeforeBurst(readsPins: readonly number[] = []): void {
    if (this.views === undefined || this.pinBindings.length === 0) return;
    if (
      this.wasmBridge === undefined &&
      !this.wasmBridgeChecked &&
      this.board.phase === 'execute'
    ) {
      this.ensureWasmBridge();
      this.lastSyncedStructEpoch = -1;
    }
    const pinList = this.promotedPinIndices;
    for (let i = 0; i < pinList.length; i++) {
      const b = this.pinBindings[pinList[i]!];
      if (
        b !== undefined &&
        (this.board.deferredSampleMask[b.electricalSlot] !== 0 ||
          this.board.parkedPinMask[b.electricalSlot] !== 0)
      ) {
        this.board.ensurePinFresh(b.electricalSlot);
      }
    }
    if (readsPins.length > 0 && readsPins !== pinList) {
      for (let i = 0; i < readsPins.length; i++) {
        const b = this.pinBindings[readsPins[i]!];
        if (
          b !== undefined &&
          (this.board.deferredSampleMask[b.electricalSlot] !== 0 ||
            this.board.parkedPinMask[b.electricalSlot] !== 0)
        ) {
          this.board.ensurePinFresh(b.electricalSlot);
        }
      }
    }
    const host = this.board as unknown as CpuBridgeBoardHost;
    const epoch = this.board.resourceEpoch;
    const structEpoch = host.bridgeStructuralEpoch;
    const hasParked = this.board.hasParkedOscillators;
    const structChanged =
      structEpoch !== this.lastSyncedStructEpoch ||
      hasParked !== this.lastHasParked ||
      this.lastSyncedPinEpoch === -1;

    if (!structChanged) {
      if (this.promotedPinIndices.length > 0) {
        this.lastSyncedPinEpoch = epoch;
        this.refreshPromotedPinLevels();
      } else if (epoch !== this.lastSyncedPinEpoch) {
        this.lastSyncedPinEpoch = epoch;
      }
      return;
    }

    this.flushDeferredArenaPins();
    this.lastSyncedStructEpoch = structEpoch;
    this.lastHasParked = hasParked;
    this.lastSyncedPinEpoch = epoch;

    const highConst =
      this.highRailPin === undefined ||
      this.board.constantPinSamples[this.board.electricalSlot(this.highRailPin)] !== undefined;
    const lowConst =
      this.lowRailPin === undefined ||
      this.board.constantPinSamples[this.board.electricalSlot(this.lowRailPin)] !== undefined;
    const canDeferDigital =
      host.boardFusion &&
      host.execution === 'throughput' &&
      host.cpuCores.length === 1 &&
      !hasParked &&
      highConst &&
      lowConst &&
      !Object.hasOwn(this.instance, 'writeIntent') &&
      !this.cores.some((c) => c.debugState.active);

    const views = this.views;
    const deferIndices: number[] = [];
    for (const b of this.pinBindings) {
      const eSlot = b.electricalSlot;
      const isDead = this.board.deadElectricalSlots[eSlot] !== 0;
      let defer = isDead;
      if (!isDead && canDeferDigital && !this.promotedPinSet.has(b.index)) {
        const switched = host.switchedNetBySlot[eSlot];
        if (
          switched !== undefined &&
          switched.active &&
          !switched.cyclic &&
          !switched.pending &&
          !switched.fusedPending &&
          switched.directSync === undefined &&
          host.constantPinSwitchedNets[eSlot] === undefined &&
          !host.hasSwitchedObservers(switched)
        ) {
          defer = true;
        }
      }
      this.deferrablePinMask[b.index] = defer ? 1 : 0;
      if (defer) deferIndices.push(b.index);
      const connected = defer ? 0 : 0x8000_0000;
      const lvl = b.pin.sample.level;
      const lvlCode = lvl === 'low' ? 0 : lvl === 'high' ? 1 : 2;
      views.i32[(b.arenaOffset + PIN_CONNECTED_AND_LEVEL_OFF) >>> 2] = connected | lvlCode | 0;
    }
    this.deferrablePinIndices = deferIndices;
  }

  flushDeferredArenaPins(): void {
    if (this.views === undefined || this.deferrablePinIndices.length === 0) return;
    const views = this.views;
    let anyDirty = false;
    for (let c = 0; c < this.cores.length; c++) {
      const off32 = (this.cores[c]!.ccbOffset + CCB_DEFERRED_PIN_DIRTY_OFF) >>> 2;
      if (views.u32[off32]! !== 0) {
        views.u32[off32] = 0;
        anyDirty = true;
      }
    }
    if (!anyDirty) return;
    const host = this.board as unknown as CpuBridgeBoardHost;
    const bank = host.digitalNetBank;
    const bridge = this.wasmBridge;
    const prof = host.profiler;
    const prevBucket = prof !== undefined ? prof.enter(ProfilerBucket.ElectricalSwitched) : -1;
    try {
      const indices = this.deferrablePinIndices;
      let batchCount = 0;
      let bridgeSynced = false;
      let bridgeOk = bridge !== undefined;

      for (let i = 0; i < indices.length; i++) {
        const pinIdx = indices[i]!;
        const b = this.pinBindings[pinIdx]!;
        const code = views.i32[(b.arenaOffset + PIN_DRIVE_CODE_OFF) >>> 2]!;
        if (code === -2 || code === b.lastSyncedDriveCode) continue;
        b.lastSyncedDriveCode = code;

        const lvl = code === -1 ? -1 : (code >>> 30) & 1;
        const resCode = code === -1 ? 0 : code & 0x3fff_ffff;
        const resistance = resCode > 0 ? resCode / 1000 : 25;
        const intent = this.resolveCachedIntent(lvl, resCode, resistance);
        if (intent === undefined) continue;
        b.lastSyncedIntent = intent;

        if (this.board.deadElectricalSlots[b.electricalSlot] !== 0) {
          this.instance.writeIntent(b.name, intent);
          continue;
        }

        if (bridgeOk && bridge !== undefined) {
          const handle = this.lookupLearnedHandle(pinIdx, code);
          if (handle >= 0) {
            if (!bridgeSynced) {
              bridgeSynced = true;
              bridgeOk = bridge.syncIn(this.bridgeFrame, this);
            }
            if (bridgeOk) {
              const rc = bridge.writePinWasm(pinIdx, handle, 1);
              if (rc === 0) {
                this.wasmBridgeDirty = true;
                if (bank !== undefined) {
                  const switched = host.switchedNetBySlot[b.electricalSlot];
                  const bLvl = bridge.readPinLevel?.(pinIdx) ?? -1;
                  if (switched !== undefined && bLvl >= 0 && bank.eligible[switched.netIdx] === 1) {
                    bank.setNetCode(switched.netIdx, bLvl as 0 | 1 | 2);
                  }
                }
                continue;
              }
            }
          }
        }

        const idx = batchCount++;
        this.batchPinIndices[idx] = pinIdx;
        this.batchSlots[idx] = b.electricalSlot;
        this.batchLevels[idx] = lvl;
        this.batchRailVs[idx] = this.railVoltageForLevel(lvl);
        this.batchResistances[idx] = resistance;
        this.batchIntents[idx] = intent;
      }

      if (batchCount > 0) {
        if (bridge !== undefined && this.wasmBridgeDirty) {
          this.flushWasmBridge(true);
        }
        let fallbackCount = batchCount;
        if (bank !== undefined) {
          fallbackCount = bank.commitCoalescedBatch(
            this.batchSlots,
            this.batchLevels,
            this.batchRailVs,
            this.batchResistances,
            this.batchIntents,
            batchCount,
            host.versionEpochBox,
            host.fusionPlan,
            this.batchFallbackIdx,
            (res) => this.board.wakeParkedResource(res),
          );
          if (bridge !== undefined) {
            let fCursor = 0;
            for (let i = 0; i < batchCount; i++) {
              if (fCursor < fallbackCount && this.batchFallbackIdx[fCursor] === i) {
                fCursor++;
                continue;
              }
              const pinIdx = this.batchPinIndices[i]!;
              const b = this.pinBindings[pinIdx]!;
              this.learnHandleInBridge(
                bridge,
                pinIdx,
                b.lastSyncedDriveCode,
                this.batchIntents[i]!,
              );
            }
          }
        } else {
          for (let i = 0; i < batchCount; i++) this.batchFallbackIdx[i] = i;
        }
        for (let k = 0; k < fallbackCount; k++) {
          const i = this.batchFallbackIdx[k]!;
          const pinIdx = this.batchPinIndices[i]!;
          const b = this.pinBindings[pinIdx]!;
          const intent = this.batchIntents[i]!;
          const switched = host.switchedNetBySlot[b.electricalSlot];
          if (
            switched !== undefined &&
            switched.active &&
            !switched.cyclic &&
            !switched.pending &&
            !switched.fusedPending &&
            switched.directSync === undefined &&
            !host.hasParkedOscillators &&
            host.constantPinSwitchedNets[b.electricalSlot] === undefined &&
            !host.hasSwitchedObservers(switched)
          ) {
            b.pin.intent = intent;
            if (host.settleSwitchedNetInPlace(switched)) {
              if (bridge !== undefined) {
                this.learnHandleInBridge(bridge, pinIdx, b.lastSyncedDriveCode, intent);
              }
              continue;
            }
          }
          this.instance.writeIntent(b.name, intent);
          if (bridge !== undefined && switched?.active) {
            this.learnHandleInBridge(bridge, pinIdx, b.lastSyncedDriveCode, intent);
          }
        }
      }
    } finally {
      if (prof !== undefined) prof.leave(prevBucket);
    }
  }

  flushDeferredDeadArenaPins(): void {
    this.flushDeferredArenaPins();
  }

  boardCanExposeCpuTime(activeCore: CpuCoreImpl, candidateTime: number): boolean {
    if (candidateTime < this.board.time || candidateTime > this.board.executionEnd) return false;
    for (const peer of this.board.cpuCores) {
      if (peer === activeCore) continue;
      if (peer.active && peer.runState === 'run' && !peer.debugState.halted) {
        if (peer.localTimePs < candidateTime) return false;
      }
    }
    return true;
  }
}

export interface CpuSchedulerBoardHost extends InstanceBoard {
  executionEnd: number;
  readonly cpuQuantum: number;
  readonly execution: 'throughput' | 'precise';
  readonly cpuCores: CpuCoreImpl[];
  setBoardTimeFromCpu(nextTime: number): void;
  boundary(source?: 'other'): void;
  boundaryIsClean(): boolean;
}

export function stepCpuCoresPrecise(
  board: CpuSchedulerBoardHost,
  nextEventTime = Infinity,
): boolean {
  let progressed = false;
  for (let i = 0; i < board.cpuCores.length; i++) {
    const core = board.cpuCores[i]!;
    if (!core.active || core.runState !== 'run' || core.debugState.halted) continue;
    if (core.localTimePs > board.time) continue;
    board.current = core.runtime.instance;
    const hadEffect = core.stepOnePrecise();
    progressed = true;
    if (hadEffect || !board.boundaryIsClean()) {
      const candidateTime = Math.min(board.executionEnd, nextEventTime, core.localTimePs);
      if (candidateTime > board.time && core.runtime.boardCanExposeCpuTime(core, candidateTime)) {
        board.setBoardTimeFromCpu(candidateTime);
      }
      board.boundary('other');
    }
  }
  return progressed;
}

export function runCpuCoresThroughput(
  board: CpuSchedulerBoardHost,
  end: number,
  pollingBoundary: number,
  nextEventTime: number,
): boolean {
  const coreCount = board.cpuCores.length;
  if (coreCount === 0) return false;

  // Fast path: 1-core board with zero array allocations
  if (coreCount === 1) {
    const core = board.cpuCores[0]!;
    if (
      !core.active ||
      core.runState !== 'run' ||
      core.debugState.halted ||
      core.localTimePs >= end ||
      core.localTimePs > board.time
    ) {
      return false;
    }
    const hardLimit = Math.min(end, nextEventTime, pollingBoundary);
    if (board.time >= hardLimit) return false;
    if (!board.boundaryIsClean()) {
      board.boundary('other');
    }

    if (!board.boundaryIsClean()) {
      board.boundary('other');
    }
    board.current = core.runtime.instance;
    if (board.jits.length === 0) {
      const maxBurstPs = Math.min(
        1_000_000_000_000,
        Math.floor(0x3fff_ffff * core.clock.rawCyclePs),
      );
      const horizon = Math.min(hardLimit, board.time + maxBurstPs);
      core.runThroughputBurst(horizon, true, horizon < hardLimit);
    } else {
      const horizon = Math.min(hardLimit, board.time + board.cpuQuantum);
      core.runThroughputBurst(horizon, true, horizon < hardLimit);
    }
    const nextBoardTime = Math.min(end, hardLimit, core.localTimePs);
    if (nextBoardTime > board.time) {
      board.setBoardTimeFromCpu(nextBoardTime);
    }
    if (!board.boundaryIsClean()) {
      board.boundary('other');
    }
    return true;
  }

  SCRATCH_RUNNABLE.length = 0;
  SCRATCH_READY.length = 0;
  try {
    for (let i = 0; i < coreCount; i++) {
      const core = board.cpuCores[i]!;
      if (
        core.active &&
        core.runState === 'run' &&
        !core.debugState.halted &&
        core.localTimePs < end
      ) {
        SCRATCH_RUNNABLE.push(core);
        if (core.localTimePs <= board.time) {
          SCRATCH_READY.push(core);
        }
      }
    }
    if (SCRATCH_READY.length === 0) return false;

    const hardLimit = Math.min(end, nextEventTime, pollingBoundary);
    if (board.time >= hardLimit) return false;
    if (!board.boundaryIsClean()) {
      board.boundary('other');
    }

    // Single active core while peer cores are sleeping/halted: full-horizon Wasm fast path
    if (SCRATCH_RUNNABLE.length === 1 && SCRATCH_READY.length === 1) {
      ADAPTIVE_MULTI_CORE_QUANTUM.delete(board);
      const core = SCRATCH_READY[0]!;
      board.current = core.runtime.instance;
      if (board.jits.length === 0) {
        const maxBurstPs = Math.min(
          1_000_000_000_000,
          Math.floor(0x3fff_ffff * core.clock.rawCyclePs),
        );
        const horizon = Math.min(hardLimit, board.time + maxBurstPs);
        core.runThroughputBurst(horizon, true, horizon < hardLimit);
      } else {
        const horizon = Math.min(hardLimit, board.time + board.cpuQuantum);
        core.runThroughputBurst(horizon, true, horizon < hardLimit);
      }
      const nextBoardTime = Math.min(end, hardLimit, core.localTimePs);
      if (nextBoardTime > board.time) {
        board.setBoardTimeFromCpu(nextBoardTime);
      }
      if (!board.boundaryIsClean()) {
        board.boundary('other');
      }
      return true;
    }

    // Multi-core SoC or multi-MCU board: adaptive interleaved Wasm slices.
    // Starts at fine granularity (16 cycles / 100 ns) for tight LL/SC, IPC, and MMIO ordering,
    // doubling up to board.cpuQuantum across clean compute-only slices and snapping back
    // immediately on any external effect, dirty boundary, pending IRQ/attention, or active LL/SC.
    let minCyclePs = SCRATCH_RUNNABLE[0]!.clock.rawCyclePs;
    let needsFineBefore = false;
    for (let i = 0; i < SCRATCH_RUNNABLE.length; i++) {
      const c = SCRATCH_RUNNABLE[i]!;
      if (c.clock.rawCyclePs < minCyclePs) {
        minCyclePs = c.clock.rawCyclePs;
      }
      if (c.needsFineInterleaving()) {
        needsFineBefore = true;
      }
    }
    const baseQuantum = Math.min(board.cpuQuantum, Math.max(minCyclePs * 16, 100_000));
    const maxQuantum = board.cpuQuantum >= 10_000_000 ? 100_000_000 : board.cpuQuantum;
    const prevQuantum = ADAPTIVE_MULTI_CORE_QUANTUM.get(board) ?? baseQuantum;
    const interCoreQuantum = needsFineBefore
      ? baseQuantum
      : Math.max(baseQuantum, Math.min(maxQuantum, prevQuantum));
    const sliceStart = board.time;
    let sliceHorizon = Math.min(hardLimit, sliceStart + interCoreQuantum);
    let hadAnyExternal = false;

    // Run cores at/behind board.time first so lagging cores never sprint past an earlier
    // external effect. Do NOT clamp sliceHorizon to a leading peer's localTimePs: heterogeneous
    // clocks or multi-cycle instructions routinely overshoot sliceStart by 1 cycle, and clamping
    // traps lagging cores into 1-instruction fallback ping-pong.
    for (let i = 0; i < SCRATCH_READY.length; i++) {
      const core = SCRATCH_READY[i]!;
      if (core.localTimePs >= sliceHorizon) continue;
      board.current = core.runtime.instance;
      const ext = core.runThroughputBurst(sliceHorizon, true, sliceHorizon < hardLimit);
      if (ext) {
        hadAnyExternal = true;
        if (core.localTimePs < sliceHorizon && core.localTimePs > sliceStart) {
          sliceHorizon = core.localTimePs;
        }
      }
    }

    // Advance any runnable peer that started slightly ahead of sliceStart (still < sliceHorizon)
    // so all runnable cores converge on the same adaptive horizon instead of stalling on minTime.
    if (SCRATCH_READY.length < SCRATCH_RUNNABLE.length) {
      for (let i = 0; i < SCRATCH_RUNNABLE.length; i++) {
        const core = SCRATCH_RUNNABLE[i]!;
        if (core.localTimePs <= sliceStart || core.localTimePs >= sliceHorizon) continue;
        board.current = core.runtime.instance;
        const ext = core.runThroughputBurst(sliceHorizon, true, sliceHorizon < hardLimit);
        if (ext) {
          hadAnyExternal = true;
          if (core.localTimePs < sliceHorizon && core.localTimePs > sliceStart) {
            sliceHorizon = core.localTimePs;
          }
        }
      }
    }

    // Advance monotonic board.time to min(localTimePs) among active runnable cores still behind sliceHorizon
    let minTime = sliceHorizon;
    let needsFineAfter = hadAnyExternal || !board.boundaryIsClean();
    for (let i = 0; i < SCRATCH_RUNNABLE.length; i++) {
      const c = SCRATCH_RUNNABLE[i]!;
      if (c.active && c.runState === 'run' && !c.debugState.halted && c.localTimePs < minTime) {
        minTime = c.localTimePs;
      }
      if (!needsFineAfter && (!c.active || c.runState !== 'run' || c.needsFineInterleaving())) {
        needsFineAfter = true;
      }
    }
    if (needsFineAfter) {
      ADAPTIVE_MULTI_CORE_QUANTUM.set(board, baseQuantum);
    } else if (sliceHorizon - sliceStart >= interCoreQuantum && minTime > sliceStart) {
      ADAPTIVE_MULTI_CORE_QUANTUM.set(board, Math.min(maxQuantum, interCoreQuantum * 2));
    }
    const clampedTime = Math.min(end, Math.max(board.time, minTime));
    if (clampedTime > board.time) {
      board.setBoardTimeFromCpu(clampedTime);
    }
    if (hadAnyExternal || !board.boundaryIsClean()) {
      board.boundary('other');
    }
    return true;
  } finally {
    SCRATCH_RUNNABLE.length = 0;
    SCRATCH_READY.length = 0;
  }
}

export function nextRunnableCpuCoreTime(board: CpuSchedulerBoardHost): number {
  let minT = Infinity;
  for (let i = 0; i < board.cpuCores.length; i++) {
    const core = board.cpuCores[i]!;
    if (core.active && core.runState === 'run' && !core.debugState.halted) {
      if (core.localTimePs > board.time && core.localTimePs < minT) {
        minT = core.localTimePs;
      }
    }
  }
  return minT;
}
