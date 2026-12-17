import {
  CCB_ATTENTION_OFF,
  CCB_BURST_END_PS_OFF,
  CCB_CYCLES_LEFT_OFF,
  CCB_CYCLE_PS_OFF,
  CCB_EXCL_VALID_OFF,
  CCB_INSN_COUNT_OFF,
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
  compileSynchronousFunction,
  computeCpuArenaLayout,
  createCpuArenaViews,
  createCpuTrampoline,
  getWasmHostApi,
  instantiateCpuArtifact,
  optimizeCpuBlock,
  type CpuArenaLayout,
  type CpuArenaViews,
  type CpuBlock,
  type CpuCompiledInstance,
  type CpuCoreSpec,
  type CpuMmioProfile,
  type CpuRegLayout,
  type CpuRuntimeCallbacks,
  type CpuSpaceLayout,
  type CpuTrampolineInstance,
  type SynchronousProgram,
  type SynchronousRunner,
  type WasmMemoryHandle,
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
import type { Instance, InstanceBoard } from '../instance';
import type { ResourceSlot } from '../state';
import { dataObject, identity } from '../../values';
import { CpuAddressSpaceImpl, type CpuSpaceSlowHost } from './address-space';
import { CpuClockDomainImpl, type ClockAttachedCore } from './clock';
import { CpuDebugControllerImpl, createCpuDebugState, type CpuDebugState } from './debug';

const SHARED_WASM_CACHE = new CpuWasmArtifactCache();
const SHARED_TIER0 = new Tier0Interpreter();
const SHARED_IR_BUILDER = new CpuIrSessionBuilder();

interface CompiledModelFnSpec {
  readonly name: string;
  readonly body: RegionIR;
  readonly syncProgram: SynchronousProgram | undefined;
}
const compiledModelFnCache = new WeakMap<
  DeviceIR,
  WeakMap<object, readonly CompiledModelFnSpec[]>
>();

const TIER1_THRESHOLD = 8;
const TIER2_THRESHOLD = 64;
const MAX_TIER2_BLOCKS = 96;
const INTERNAL_ATTENTION_MASK = CPU_ATTN_PIN_FLUSH | CPU_ATTN_RESCHED | CPU_ATTN_DEBUG;
const HIGH_RAIL_NAMES = ['VDD', 'VCC', 'VDD1', 'VDDD', 'VDDP3', 'VDDA', 'VREF'];
const LOW_RAIL_NAMES = ['VSS', 'GND', 'VSS1', 'VSSD', 'VSSP', 'VSSA'];

const SCRATCH_RUNNABLE: CpuCoreImpl[] = [];
const SCRATCH_READY: CpuCoreImpl[] = [];

function writeBurstEndPs(
  views: CpuArenaViews,
  ccb: number,
  startPs: number,
  fullCycles: number,
  cyclePs: number,
): number {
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
  execCount: number;
  tier1?: CpuCompiledInstance | undefined;
  tier2?: CpuCompiledInstance | undefined;
  tier2Attempted: boolean;
  tier2MemberPcs?: readonly number[] | undefined;
  dynamicTargets?: number[] | undefined;
  tableSlot: number;
  tableSlotVersion: number;
  compiledIcVersion: number;
}

const DEFAULT_MODEL_FN_BUILDER = (): readonly Extract<DeclarationIR, { kind: 'function' }>[] => [];

interface PinBinding {
  readonly index: number;
  readonly name: string;
  readonly pin: ElectricalPin;
  readonly electricalSlot: number;
  arenaOffset: number;
  lastSyncedDriveCode: number;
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
  private readonly fastDispatch = new Array<CompiledBlockEntry | undefined>(1024).fill(undefined);
  private readonly mmioProfiles = new Map<number, CpuMmioProfile>();
  private mmioProfileVersion = 0;
  private wasmCacheHits = 0;
  private wasmTable: WasmTableHandle | undefined;
  private trampoline: CpuTrampolineInstance | undefined;
  private nextTableSlot = 1;
  private dispatchTableVersion = 1;

  private activeBurstBlock: CompiledBlockEntry | undefined;
  private activeBurstStartPs = 0;
  private activeBurstFullCycles = 0;
  private activeBurstCyclePs = 0;
  private activeBurstCycleOff = 0;
  private activeBurstHorizonPs = 0;
  private activeBurstExternalEffect = false;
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
        this.attentionMask &= ~(mask | 0);
        if (this.views !== undefined) {
          this.views.u32[(this.ccbOffset + CCB_ATTENTION_OFF) >>> 2] = this.attentionMask >>> 0;
        }
      },
      readReg: (name: string): number | bigint => {
        this.assertUsable();
        return this.readReg(name);
      },
      writeReg: (name: string, value: number | bigint): void => {
        this.assertUsable();
        this.writeReg(name, value);
      },
      readFlag: (name: string): 0 | 1 => {
        this.assertUsable();
        return this.readFlag(name);
      },
      writeFlag: (name: string, value: 0 | 1): void => {
        this.assertUsable();
        this.writeFlag(name, value);
      },
      sleep: (): void => {
        this.assertUsable();
        this.setRunState('sleep');
      },
      halt: (): void => {
        this.assertUsable();
        this.setRunState('halt');
      },
      resume: (): void => {
        this.assertUsable();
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
        this.wasmTable = new wasmApi.Table({ initial: 256, element: 'anyfunc' });
        this.trampoline = createCpuTrampoline(wasmMemory, this.wasmTable);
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
    this.wasmTable.set(slot, inst.rawRunFn);
    const idx = (entry.block.entryPc >>> 1) & CPU_DISPATCH_MASK;
    const off32 = (this.coreLayout.dispatchTableOffset + idx * 8) >>> 2;
    this.views.u32[off32] = entry.block.entryPc >>> 0;
    this.views.i32[off32 + 1] = slot;
    return slot;
  }

  updateCyclePsInArena(cyclePs: number): void {
    if (this.views !== undefined) {
      this.views.u32[(this.ccbOffset + CCB_CYCLE_PS_OFF) >>> 2] = cyclePs >>> 0;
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
    if (this.views !== undefined) this.views.u32[(this.ccbOffset + CCB_ATTENTION_OFF) >>> 2] = 0;
    this.setRunState('run');
    this.localTimePs = Math.max(this.localTimePs, this.runtime.board.time);
    this.clearDispatchTable();
  }

  invalidateCodeRange(memoryName: string, startOffset?: number, size?: number): void {
    if (startOffset === undefined || size === undefined) {
      this.blockCache.clear();
      this.singleInsnCache.clear();
      this.fastDispatch.fill(undefined);
      this.clearDispatchTable();
      return;
    }
    const endOffset = startOffset + size;
    let deletedAny = false;
    const purgeMap = (cache: Map<number, CompiledBlockEntry>) => {
      for (const [pc, entry] of cache) {
        if (
          entry.codeMemory === memoryName &&
          entry.codeOffset < endOffset &&
          startOffset < entry.codeEndOffset
        ) {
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
          deletedAny = true;
        }
      }
    }
    if (deletedAny) this.clearDispatchTable();
  }

  invalidateBreakpointsOrDebug(): void {
    this.blockCache.clear();
    this.singleInsnCache.clear();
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
        const slot = instance.memoryResources.get(memoryName);
        if (slot !== undefined) board.invalidate(slot);
        this.runtime.onMemoryChanged(memoryName, offset, size);
        this.activeBurstExternalEffect = true;
        this.flagReschedule();
      },
      onMmioICPromoted: (_pc: number, profile: CpuMmioProfile) => {
        for (const existing of this.mmioProfiles.values()) {
          if (
            (existing.sitePc ?? -1) === (profile.sitePc ?? -1) &&
            existing.spaceIndex === profile.spaceIndex &&
            existing.addr >>> 0 === profile.addr >>> 0 &&
            existing.width === profile.width &&
            existing.isWrite === profile.isWrite
          ) {
            return;
          }
        }
        this.mmioProfiles.set(this.mmioProfileVersion++, profile);
        this.clearDispatchTable();
        this.activeBurstExternalEffect = true;
        this.flagReschedule();
      },
      onExternalMmioEffect: (isWrite: boolean) => {
        if (!board.boundaryIsClean()) {
          this.activeBurstExternalEffect = true;
          this.flagReschedule();
        } else if (isWrite && board.cpuCores.length > 1) {
          this.activeBurstExternalEffect = true;
        }
      },
    };
    Object.defineProperty(slowHostBase, 'pc', {
      get: () => this.resolveActiveInstructionPc(activeCycleOff),
      enumerable: true,
    });
    const slowHost = slowHostBase as unknown as CpuSpaceSlowHost;

    const clock = this.clock;
    const runtime = this.runtime;

    const enterCallbackTime = (
      cycleOff: number,
    ): { readonly prevTime: number; readonly prevCore: CpuCoreImpl | undefined } => {
      activeCycleOff = cycleOff;
      const elapsedBeforeModule =
        this.activeBurstInTrampoline && this.views !== undefined
          ? this.activeBurstFullCycles -
            this.views.i32[(this.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2]!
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
      mmioRead32: (spaceIdx, addr, width, signed, cycleOff) => {
        const space = runtime.spaces[spaceIdx]!;
        activeCycleOff = cycleOff;
        const elapsedBeforeModule = this.activeBurstInTrampoline
          ? this.activeBurstFullCycles -
            this.views.i32[(this.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2]!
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
        try {
          return Number(space.slowRead(addr >>> 0, width as 1 | 2 | 4, signed !== 0, slowHost)) | 0;
        } finally {
          clock.activeTimePs = prevTime;
          runtime.activeCallbackCore = prevCore;
        }
      },
      mmioRead64: (spaceIdx, addr, cycleOff) => {
        const space = runtime.spaces[spaceIdx]!;
        const { prevTime, prevCore } = enterCallbackTime(cycleOff);
        try {
          return space.slowRead(addr >>> 0, 8, false, slowHost) as bigint;
        } finally {
          clock.activeTimePs = prevTime;
          runtime.activeCallbackCore = prevCore;
        }
      },
      mmioWrite32: (spaceIdx, addr, width, value, cycleOff) => {
        const space = runtime.spaces[spaceIdx]!;
        activeCycleOff = cycleOff;
        const elapsedBeforeModule = this.activeBurstInTrampoline
          ? this.activeBurstFullCycles -
            this.views.i32[(this.ccbOffset + CCB_CYCLES_LEFT_OFF) >>> 2]!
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
        try {
          space.slowWrite(addr >>> 0, width as 1 | 2 | 4, value >>> 0, slowHost);
        } finally {
          clock.activeTimePs = prevTime;
          runtime.activeCallbackCore = prevCore;
        }
      },
      mmioWrite64: (spaceIdx, addr, value, cycleOff) => {
        const space = runtime.spaces[spaceIdx]!;
        const { prevTime, prevCore } = enterCallbackTime(cycleOff);
        try {
          space.slowWrite(addr >>> 0, 8, value, slowHost);
        } finally {
          clock.activeTimePs = prevTime;
          runtime.activeCallbackCore = prevCore;
        }
      },
      writePinDrive: (pinIdx, level, resMilliohms, cycleOff) => {
        const r = resMilliohms > 0 ? resMilliohms / 1000 : 25;
        const { prevTime, prevCore } = enterCallbackTime(cycleOff);
        try {
          runtime.applyPinDriveFromArena(pinIdx, level, r);
          this.activeBurstExternalEffect = true;
          if (!board.boundaryIsClean()) {
            this.flagReschedule();
          }
        } finally {
          clock.activeTimePs = prevTime;
          runtime.activeCallbackCore = prevCore;
        }
      },
      readPinLevel: (pinIdx) => runtime.readPinLevelByIndex(pinIdx),
      trap: (trapId, arg0, arg1, pc, cycleOff) => {
        const { prevTime, prevCore } = enterCallbackTime(cycleOff);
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
    const entry: CompiledBlockEntry = {
      block: optBlock,
      codeMemory: win.range.memory,
      codeOffset: win.range.offset + (uPc - win.base),
      codeEndOffset: win.range.offset + (uPc - win.base) + optBlock.byteLength,
      insnPcs: parseInsnPcs(optBlock),
      readsPins: parsePinReads(optBlock),
      writesPins: parsePinWrites(optBlock),
      execCount: 0,
      tier2Attempted: false,
      tableSlot: 0,
      tableSlotVersion: 0,
      compiledIcVersion: -1,
    };

    if (entry.readsPins.length > 0) {
      this.runtime.ensurePinsPromoted(entry.readsPins);
    }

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
        if (candidate !== undefined && candidate.execCount > bestCount) {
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

    // Shrink by half until within current JS host's Tier-2 synchronous Wasm budget
    let count = region.length;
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
      );
      if (SHARED_WASM_CACHE.stats().moduleCacheHits > beforeHits) {
        this.wasmCacheHits++;
      }
      if (art !== undefined) {
        head.tier2MemberPcs = slice.map((b) => b.entryPc >>> 0);
        return instantiateCpuArtifact(art, this.wasmMemory, this.callbacks);
      }
      count = Math.floor(count / 2);
    }
    return undefined;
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
      this.flagReschedule();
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

  private checkInterruptAtBoundary(): boolean {
    if ((this.attentionMask & ~INTERNAL_ATTENTION_MASK) === 0) return false;
    if (this.options.checkInterrupt === undefined) return false;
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
      if ((this.attentionMask & ~INTERNAL_ATTENTION_MASK) !== 0) {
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

      // If remaining time before horizon is smaller than the multi-insn block, step a single insn cleanly.
      let partialStep = false;
      if (fullCycles < entry.block.totalCycles) {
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
        if (entry.compiledIcVersion !== this.mmioProfileVersion) {
          entry.tier1 = undefined;
          entry.tier2 = undefined;
          entry.tier2Attempted = false;
          entry.tier2MemberPcs = undefined;
          entry.tableSlot = 0;
        }
        if (!partialStep && entry.execCount >= TIER2_THRESHOLD) {
          if (!entry.tier2Attempted) {
            entry.tier2Attempted = true;
            entry.tier2 = this.tryBuildTier2Region(entry);
            entry.compiledIcVersion = this.mmioProfileVersion;
            if (entry.tier2 !== undefined) {
              this.registerDispatchSlot(entry, entry.tier2);
            }
          }
          compiled = entry.tier2;
        }
        if (compiled === undefined && entry.execCount >= TIER1_THRESHOLD) {
          if (entry.tier1 === undefined) {
            const beforeHits = SHARED_WASM_CACHE.stats().moduleCacheHits;
            const art = compileCpuBlocksToWasm(
              this.layout,
              this.index,
              [entry.block],
              1,
              SHARED_WASM_CACHE,
              this.mmioProfiles,
            );
            if (SHARED_WASM_CACHE.stats().moduleCacheHits > beforeHits) {
              this.wasmCacheHits++;
            }
            if (art !== undefined) {
              entry.tier1 = instantiateCpuArtifact(art, this.wasmMemory, this.callbacks);
              entry.compiledIcVersion = this.mmioProfileVersion;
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
          this.activeBurstInTrampoline = true;
          exitReason = this.trampoline.runChain(
            ccb,
            this.coreLayout.dispatchTableOffset,
            entry.tableSlot,
          );
        } else if (compiled !== undefined) {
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
        this.activeBurstInTrampoline = false;
        this.activeBurstBlock = undefined;
        this.activeBurstCycleOff = 0;
        this.activeBurstHorizonPs = 0;
      }

      const remCycles = views.i32[ccbCyclesOff32]!;
      const consumed = Math.max(0, fullCycles - remCycles);
      this.localTimePs = startPs + consumed * cyclePs;
      this.attentionMask = views.u32[ccbAttnOff32]!;

      if (
        entry.block.hasDynamicJump &&
        !partialStep &&
        exitReason === CPU_EXIT_QUANTUM_END &&
        this.runState === 'run'
      ) {
        const nextPc = this.readPc();
        entry.dynamicTargets ??= [];
        if (entry.dynamicTargets.length < 4 && !entry.dynamicTargets.includes(nextPc)) {
          entry.dynamicTargets.push(nextPc);
        }
      }

      if (exitReason === CPU_EXIT_SLEEP) this.runState = 'sleep';
      else if (exitReason === CPU_EXIT_HALT) this.runState = 'halt';

      const trapped = this.debugState.active && this.postStepDebugCheck();
      if (this.activeBurstExternalEffect) anyExternalEffect = true;

      if (
        partialStep ||
        trapped ||
        anyExternalEffect ||
        exitReason === CPU_EXIT_PIN_FLUSH ||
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
    this.fastDispatch.fill(undefined);
    this.mmioProfiles.clear();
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
  private finalized = false;
  activeCallbackCore: CpuCoreImpl | undefined;
  private readonly boundStateCleanups: (() => void)[] = [];
  private readonly modelRunnerGroups: (() => void)[] = [];
  private stateResourceRegistered = false;
  readonly promotedPinIndices: number[] = [];
  private readonly promotedPinSet = new Set<number>();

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
    let specs = perModel.get(resolver);
    if (specs === undefined) {
      const built = resolver(baseModel);
      if (!Array.isArray(built)) {
        throw this.board.error(
          'INVALID_BINDING',
          'bindModelFunctions callback must return function declarations',
          this.instance,
        );
      }
      const nextModel = built.length > 0 ? validateJitFunctions(baseModel, built) : baseModel;
      const builtNames = new Set(built.map((d) => d.name));
      const allFns = new Map<string, RegionIR>();
      for (const decl of nextModel.declarations) {
        if (decl.kind === 'function') allFns.set(decl.name, decl.body);
      }
      const resolveFunction = (name: string): RegionIR | undefined => allFns.get(name);
      const compiled: CompiledModelFnSpec[] = [];
      for (const decl of nextModel.declarations) {
        if (decl.kind !== 'function') continue;
        if (built.length > 0 && !builtNames.has(decl.name)) continue;
        const syncProgram = compileSynchronousFunction(decl.body, {
          bindResources: true,
          directResources: true,
          hoistConstResistors: true,
          resolveFunction,
        });
        compiled.push({ name: decl.name, body: decl.body, syncProgram });
      }
      specs = compiled;
      perModel.set(resolver, specs);
    }

    const instance = this.instance;
    const board = this.board;
    const bodyMap = new Map<string, RegionIR>();
    for (const s of specs) bodyMap.set(s.name, s.body);
    let runners = new Map<string, (...args: (number | boolean)[]) => unknown>();
    let genHost: typeof instance.host | undefined;

    const getGenHost = () => {
      if (genHost === undefined) {
        genHost = {
          ...instance.host,
          call: (name, args) => {
            const extra = bodyMap.get(name);
            return extra !== undefined
              ? compileBody(extra)(genHost!, args)
              : instance.invoke(name, args, genHost!);
          },
        };
      }
      return genHost;
    };

    const getRunner = (spec: CompiledModelFnSpec): ((...args: (number | boolean)[]) => unknown) => {
      let runner = runners.get(spec.name);
      if (runner !== undefined) return runner;
      if (spec.syncProgram !== undefined) {
        const bound: SynchronousRunner = spec.syncProgram.bind(instance.host);
        runner = (...args: (number | boolean)[]) => {
          this.assertCpuCallbackAccess(false);
          const result = bound(args);
          if (this.activeCallbackCore !== undefined && !board.boundaryIsClean()) {
            this.activeCallbackCore.markExternalMmioEffect();
          }
          return result;
        };
      } else {
        const genFn = compileBody(spec.body);
        runner = (...args: (number | boolean)[]) => {
          this.assertCpuCallbackAccess(false);
          const step = genFn(getGenHost(), args).next();
          if (!step.done) {
            throw board.error(
              'MODEL_EXECUTION_FAILED',
              `Unexpected suspension in model function "${spec.name}"`,
              instance,
            );
          }
          if (this.activeCallbackCore !== undefined && !board.boundaryIsClean()) {
            this.activeCallbackCore.markExternalMmioEffect();
          }
          return step.value;
        };
      }
      runners.set(spec.name, runner);
      return runner;
    };

    this.modelRunnerGroups.push(() => {
      runners = new Map();
    });

    const facade: Record<string, (...args: (number | boolean)[]) => unknown> = Object.create(null);
    for (const spec of specs) {
      facade[spec.name] = (...args: (number | boolean)[]) => getRunner(spec)(...args);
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

  onMemoryChanged(name: string, offset?: number, size?: number): void {
    for (const core of this.cores) {
      core.invalidateCodeRange(name, offset, size);
    }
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

    // Bind spaces & cores
    for (const space of this.spaces) space.bindArena(layout, views);
    for (let i = 0; i < this.cores.length; i++) {
      this.cores[i]!.bindArena(layout, i, views, wasmMemory);
    }
    this.lastSyncedPinEpoch = -1;
    this.syncPinsBeforeBurst();
  }

  readPinLevelByName(pinName: string): 0 | 1 | -1 {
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
    return this.readPinLevelByName(binding.name);
  }

  writePinDriveByName(pinName: string, level: 0 | 1 | -1, resistanceOhms?: number): void {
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
    this.instance.writeIntent(pinName, intent);
    if (this.activeCallbackCore !== undefined && !this.board.boundaryIsClean()) {
      this.activeCallbackCore.markExternalMmioEffect();
    }
  }

  applyPinDriveFromArena(pinIdx: number, level: number, resistanceOhms: number): void {
    const binding = this.pinBindings[pinIdx];
    if (binding === undefined) return;
    let intent: readonly ResistorBranch[];
    if (level < 0) {
      intent = [];
    } else if (level === 0) {
      if (this.lowRailPin === undefined) return;
      intent = this.instance.resistorIntent(this.lowRailPin.name, resistanceOhms);
    } else {
      if (this.highRailPin === undefined) return;
      intent = this.instance.resistorIntent(this.highRailPin.name, resistanceOhms);
    }
    if (this.views !== undefined && binding.arenaOffset >= 0) {
      binding.lastSyncedDriveCode =
        this.views.i32[(binding.arenaOffset + PIN_DRIVE_CODE_OFF) >>> 2]!;
    }
    this.instance.writeIntent(binding.name, intent);
  }

  ensurePinsPromoted(pinIndices: readonly number[]): void {
    for (const idx of pinIndices) {
      if (!this.promotedPinSet.has(idx)) {
        this.promotedPinSet.add(idx);
        this.promotedPinIndices.push(idx);
      }
      const binding = this.pinBindings[idx];
      if (binding === undefined) continue;
      if (this.board.deadElectricalSlots[binding.electricalSlot] !== 0) {
        this.board.promoteDeadPin(binding.electricalSlot);
        this.lastSyncedPinEpoch = -1;
      }
    }
  }

  resetPinSyncEpoch(): void {
    this.lastSyncedPinEpoch = -1;
  }

  syncPinsBeforeBurst(readsPins: readonly number[] = []): void {
    if (this.views === undefined || this.pinBindings.length === 0) return;
    for (const idx of readsPins) {
      const b = this.pinBindings[idx];
      if (
        b !== undefined &&
        (this.board.deferredSampleMask[b.electricalSlot] !== 0 ||
          this.board.parkedPinMask[b.electricalSlot] !== 0)
      ) {
        this.board.ensurePinFresh(b.electricalSlot);
      }
    }
    const epoch = this.board.resourceEpoch;
    if (epoch === this.lastSyncedPinEpoch) return;
    this.lastSyncedPinEpoch = epoch;
    const views = this.views;
    for (const b of this.pinBindings) {
      const eSlot = b.electricalSlot;
      const connected = this.board.deadElectricalSlots[eSlot] === 0 ? 0x8000_0000 : 0;
      const lvl = b.pin.sample.level;
      const lvlCode = lvl === 'low' ? 0 : lvl === 'high' ? 1 : 2;
      views.i32[(b.arenaOffset + PIN_CONNECTED_AND_LEVEL_OFF) >>> 2] = connected | lvlCode | 0;
    }
  }

  flushDeferredDeadArenaPins(): void {
    if (this.views === undefined) return;
    for (const b of this.pinBindings) {
      const code = this.views.i32[(b.arenaOffset + PIN_DRIVE_CODE_OFF) >>> 2]!;
      if (code === -2 || code === b.lastSyncedDriveCode) continue;
      b.lastSyncedDriveCode = code;
      if (this.board.deadElectricalSlots[b.electricalSlot] === 0) continue;
      if (code === -1) {
        this.instance.writeIntent(b.name, []);
      } else {
        const lvl = (code >>> 30) & 1;
        const resCode = code & 0x3fff_ffff;
        const resistance = resCode > 0 ? resCode / 1000 : 25;
        const rail = lvl === 0 ? this.lowRailPin : this.highRailPin;
        if (rail !== undefined) {
          this.instance.writeIntent(b.name, this.instance.resistorIntent(rail.name, resistance));
        }
      }
    }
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

    // Single active core while peer cores are sleeping/halted: full-horizon Wasm fast path
    if (SCRATCH_RUNNABLE.length === 1 && SCRATCH_READY.length === 1) {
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

    // Multi-core SoC or multi-MCU board: fine-grained interleaved Wasm slices with earliest-effect alignment
    let minCyclePs = SCRATCH_READY[0]!.clock.rawCyclePs;
    for (let i = 1; i < SCRATCH_READY.length; i++) {
      if (SCRATCH_READY[i]!.clock.rawCyclePs < minCyclePs) {
        minCyclePs = SCRATCH_READY[i]!.clock.rawCyclePs;
      }
    }
    const interCoreQuantum = Math.min(board.cpuQuantum, Math.max(minCyclePs * 16, 100_000));
    let sliceHorizon = Math.min(hardLimit, board.time + interCoreQuantum);
    let hadAnyExternal = false;

    for (let i = 0; i < SCRATCH_READY.length; i++) {
      const core = SCRATCH_READY[i]!;
      if (core.localTimePs >= sliceHorizon) continue;
      board.current = core.runtime.instance;
      const ext = core.runThroughputBurst(sliceHorizon, true, sliceHorizon < hardLimit);
      if (ext) {
        hadAnyExternal = true;
        if (core.localTimePs < sliceHorizon && core.localTimePs > board.time) {
          sliceHorizon = core.localTimePs;
        }
      }
    }

    // Advance monotonic board.time to min(localTimePs) among active cores still behind sliceHorizon
    let minTime = sliceHorizon;
    for (let i = 0; i < SCRATCH_READY.length; i++) {
      const c = SCRATCH_READY[i]!;
      if (c.active && c.localTimePs < minTime) minTime = c.localTimePs;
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
