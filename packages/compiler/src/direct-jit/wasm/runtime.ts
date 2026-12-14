import type { DirectJitBinding, DirectJitFrame, DirectJitReason } from '../../types.js';
import { combineIntents } from '../../values.js';
import type { ResidentResume, ResidentStep } from '../artifacts.js';
import { helpers } from '../helpers.js';
import { compileNativeWasmHelperArtifact, type CompiledNativeWasmHelper } from './compiler.js';
import {
  ByteWriter,
  OP_CALL_INDIRECT,
  OP_END,
  OP_F64_EQ,
  OP_F64_GE,
  OP_FC_PREFIX,
  OP_I32_ADD,
  OP_I32_AND,
  OP_I32_GE_S,
  OP_I32_MUL,
  OP_I32_SHL,
  OP_I32_SHR_U,
  OP_I32_TRUNC_SAT_F64_U,
  OP_I32_XOR,
  OP_IF,
  OP_LOCAL_GET,
  OP_LOCAL_SET,
  OP_LOCAL_TEE,
  OP_LOOP,
  OP_RETURN,
  OP_BR,
  BLOCK_VOID,
  VAL_F64,
  VAL_I32,
  WasmModuleBuilder,
} from './encode.js';
import { PIN_LEVEL_UNKNOWN, pinLevelToCode } from './bridge-layout.js';
import {
  FLAG_CUSTOM_WRITE_INTENT,
  FLAG_FUSED_PENDING,
  FLAG_HAS_WASM_BRIDGE,
  FLAG_MIRRORS_VALID,
  FLAG_PUBLISH_PENDING,
  FLAG_STOP_AFTER,
  HEADER_DUE_OFFSET,
  HEADER_FLAGS_OFFSET,
  HEADER_LAST_SHARD_OFFSET,
  HEADER_MEM_ANY_DIRTY_OFFSET,
  HEADER_RET_PC_OFFSET,
  HEADER_STATUS_OFFSET,
  HEADER_TIME_OFFSET,
  SHARD_FLAG_EDGE_TRACK,
  SHARD_FLAG_HAS_TRACE,
  STATE_BASE_OFFSET,
  STATE_TAG_BOOL,
  STATE_TAG_INVALID,
  STATE_TAG_NUMBER,
  STATUS_DEADLINE,
  STATUS_ERROR,
  STATUS_FALLBACK,
  STATUS_INVALIDATED,
  STATUS_PC,
  STATUS_RELOAD_FALLBACK,
  STATUS_STOPPED,
  WASM_DISPATCH_CACHE_ENTRIES,
  WASM_DISPATCH_CACHE_MASK,
  WASM_MAX_TABLE_SLOTS,
  WASM_TRACE_MASK_WORDS,
  type WasmHostApi,
  type WasmImportValue,
  type WasmModuleHandle,
  type WasmResistorEntry,
  type WasmSessionMemoryLayout,
  type WasmShardPlan,
  computeWasmSessionLayout,
  getWasmHostApi,
} from './layout.js';

interface RuntimeFramePin {
  readonly sample: unknown;
  intent: unknown;
}

interface RuntimeDirectFrameExt extends DirectJitFrame {
  readonly pins?: readonly RuntimeFramePin[];
  readonly blockedStates?: readonly number[] | Int32Array;
  readonly blockedMemories?: readonly number[] | Int32Array;
  readonly customWriteIntent?: boolean;
}

const EMPTY_INTENT = combineIntents([]);
const CODE_STORE_KINDS = ['store8', 'store16le', 'store16be', 'store32le', 'store32be'] as const;

const HEADER_TIME_F64 = HEADER_TIME_OFFSET >>> 3;
const HEADER_DUE_F64 = HEADER_DUE_OFFSET >>> 3;
const HEADER_RET_PC_F64 = HEADER_RET_PC_OFFSET >>> 3;
const HEADER_STATUS_I32 = HEADER_STATUS_OFFSET >>> 2;
const HEADER_FLAGS_I32 = HEADER_FLAGS_OFFSET >>> 2;
const HEADER_MEM_ANY_DIRTY_I32 = HEADER_MEM_ANY_DIRTY_OFFSET >>> 2;
const HEADER_LAST_SHARD_I32 = HEADER_LAST_SHARD_OFFSET >>> 2;
const STATE_BASE_F64 = STATE_BASE_OFFSET >>> 3;

export interface WasmShardHandlers {
  readonly step: ResidentStep;
  readonly resume: ResidentResume | undefined;
  readonly registration: WasmRegisteredShard;
}

export interface WasmRegisteredShard {
  readonly tableIndex: number;
  readonly wasmPcSet: ReadonlySet<number>;
  readonly allEntriesCovered: boolean;
  readonly getFallbackStep: () => ResidentStep;
  setEdgeTrack(enabled: boolean): void;
  setTracePc(pc: number, active: boolean): void;
  clearTraces(): void;
  release(): void;
}

export interface WasmSessionRuntime {
  readonly layout: WasmSessionMemoryLayout;
  registerShard(
    module: WasmModuleHandle,
    plan: WasmShardPlan,
    hasResumable: boolean,
    getFallbackStep: () => ResidentStep,
    getFallbackResume: () => ResidentResume | undefined,
    edgeTrack: boolean,
  ): WasmShardHandlers | undefined;
  invalidateDispatchCache(): void;
  invalidateJsDirtyMemories(frame: DirectJitFrame): void;
  runChain(
    frame: DirectJitFrame,
    deadline: number,
    startPc: number,
    startReg: WasmRegisteredShard,
    constants: readonly unknown[],
    pcLookup?: (pc: number) => WasmRegisteredShard | undefined,
    onEdgeExit?: (tableIndex: number, targetPc: number) => boolean,
    onHotEdge?: (tableIndex: number, targetPc: number) => void,
  ): number | DirectJitReason;
}

type NativeHelperFn = (...args: number[]) => number | void;

const compiledNativeHelperCache = new WeakMap<
  DirectJitBinding,
  Map<string, CompiledNativeWasmHelper | null>
>();

const trampolineModules = new WeakMap<object, WasmModuleHandle>();

function getTrampolineModule(wasmApi: WasmHostApi): WasmModuleHandle {
  const cached = trampolineModules.get(wasmApi.Module);
  if (cached !== undefined) return cached;

  const builder = new WasmModuleBuilder();
  builder.importMemory('env', 'memory', 1);
  builder.importTable('env', 'table', 1);
  const shardStepTypeIdx = builder.addType([VAL_F64, VAL_F64], []);

  const code = new ByteWriter(256);
  // Params: 0=tableIdx(i32), 1=pc(f64), 2=deadline(f64), 3=cacheOff(i32), 4=cacheMask(i32), 5=shardFlagsOff(i32)
  // Locals: 6=nextPc(f64), 7=slotAddr(i32), 8=nextIdx(i32), 9=hash(i32)
  code.u8(OP_LOOP);
  code.u8(BLOCK_VOID);

  code.i32Const(HEADER_LAST_SHARD_OFFSET);
  code.u8(OP_LOCAL_GET);
  code.u32(0);
  code.i32Store(0, 2);

  code.u8(OP_LOCAL_GET);
  code.u32(1);
  code.u8(OP_LOCAL_GET);
  code.u32(2);
  code.u8(OP_LOCAL_GET);
  code.u32(0);
  code.u8(OP_CALL_INDIRECT);
  code.u32(shardStepTypeIdx);
  code.u8(0);

  code.i32Const(HEADER_STATUS_OFFSET);
  code.i32Load(0, 2);
  code.u8(OP_IF);
  code.u8(BLOCK_VOID);
  code.u8(OP_RETURN);
  code.u8(OP_END);

  code.u8(OP_LOCAL_GET);
  code.u32(5);
  code.u8(OP_LOCAL_GET);
  code.u32(0);
  code.u8(OP_I32_ADD);
  code.i32Load8U(0, 0);
  code.i32Const(SHARD_FLAG_EDGE_TRACK);
  code.u8(OP_I32_AND);
  code.u8(OP_IF);
  code.u8(BLOCK_VOID);
  code.u8(OP_RETURN);
  code.u8(OP_END);

  code.i32Const(HEADER_FLAGS_OFFSET);
  code.i32Load(0, 2);
  code.i32Const(FLAG_PUBLISH_PENDING | FLAG_FUSED_PENDING | FLAG_STOP_AFTER);
  code.u8(OP_I32_AND);
  code.u8(OP_IF);
  code.u8(BLOCK_VOID);
  code.u8(OP_RETURN);
  code.u8(OP_END);

  code.i32Const(HEADER_TIME_OFFSET);
  code.f64Load(0, 3);
  code.u8(OP_LOCAL_GET);
  code.u32(2);
  code.u8(OP_F64_GE);
  code.u8(OP_IF);
  code.u8(BLOCK_VOID);
  code.u8(OP_RETURN);
  code.u8(OP_END);

  code.i32Const(HEADER_RET_PC_OFFSET);
  code.f64Load(0, 3);
  code.u8(OP_LOCAL_TEE);
  code.u32(6); // nextPc

  code.u8(OP_FC_PREFIX);
  code.u32(OP_I32_TRUNC_SAT_F64_U);
  code.i32Const(0x9e3779b1 | 0);
  code.u8(OP_I32_MUL);
  code.u8(OP_LOCAL_TEE);
  code.u32(9);
  code.u8(OP_LOCAL_GET);
  code.u32(9);
  code.i32Const(11);
  code.u8(OP_I32_SHR_U);
  code.u8(OP_I32_XOR);
  code.u8(OP_LOCAL_GET);
  code.u32(4);
  code.u8(OP_I32_AND);
  code.i32Const(4);
  code.u8(OP_I32_SHL);
  code.u8(OP_LOCAL_GET);
  code.u32(3);
  code.u8(OP_I32_ADD);
  code.u8(OP_LOCAL_TEE);
  code.u32(7); // slotAddr

  code.f64Load(0, 3);
  code.u8(OP_LOCAL_GET);
  code.u32(6);
  code.u8(OP_F64_EQ);
  code.u8(OP_IF);
  code.u8(BLOCK_VOID);
  code.u8(OP_LOCAL_GET);
  code.u32(7);
  code.i32Load(8, 2);
  code.u8(OP_LOCAL_TEE);
  code.u32(8);
  code.i32Const(0);
  code.u8(OP_I32_GE_S);
  code.u8(OP_IF);
  code.u8(BLOCK_VOID);
  code.u8(OP_LOCAL_GET);
  code.u32(8);
  code.u8(OP_LOCAL_SET);
  code.u32(0);
  code.u8(OP_LOCAL_GET);
  code.u32(6);
  code.u8(OP_LOCAL_SET);
  code.u32(1);
  code.u8(OP_BR);
  code.u32(2);
  code.u8(OP_END);
  code.u8(OP_END);

  code.u8(OP_END);

  const fnIdx = builder.addFunction(
    [VAL_I32, VAL_F64, VAL_F64, VAL_I32, VAL_I32, VAL_I32],
    [],
    [VAL_F64, VAL_I32, VAL_I32, VAL_I32],
    code,
  );
  builder.exportFunction('runChain', fnIdx);
  const mod = new wasmApi.Module(builder.finish());
  trampolineModules.set(wasmApi.Module, mod);
  return mod;
}

function hashPcSlot(pc: number): number {
  const u = pc >= 0 ? (pc >= 4294967295 ? 0xffffffff : pc >>> 0) : 0;
  const h = Math.imul(u | 0, 0x9e3779b1 | 0);
  return (h ^ (h >>> 11)) & WASM_DISPATCH_CACHE_MASK;
}

function packFlags(F: RuntimeDirectFrameExt): number {
  return (
    (F.publishPending ? FLAG_PUBLISH_PENDING : 0) |
    (F.fusedPending ? FLAG_FUSED_PENDING : 0) |
    (F.stopAfterInstruction ? FLAG_STOP_AFTER : 0) |
    (F.customWriteIntent ? FLAG_CUSTOM_WRITE_INTENT : 0)
  );
}

function applyHeaderFlagsToFrame(F: RuntimeDirectFrameExt, flags: number): void {
  F.publishPending = (flags & FLAG_PUBLISH_PENDING) !== 0;
  F.fusedPending = (flags & FLAG_FUSED_PENDING) !== 0;
  F.stopAfterInstruction = (flags & FLAG_STOP_AFTER) !== 0;
}

/**
 * Create one shared WebAssembly session runtime owning the linear memory, indirect call table,
 * synchronized memory mirrors, and Wasm-to-Wasm dispatch trampoline for a session.
 */
export function createWasmSessionRuntime(
  binding: DirectJitBinding,
): WasmSessionRuntime | undefined {
  const wasmApi = getWasmHostApi();
  if (wasmApi === undefined) return undefined;

  const layout = computeWasmSessionLayout(binding);
  const wasmBridge = binding.wasmBridge;
  const memory = new wasmApi.Memory({ initial: layout.memoryPages });
  const table = new wasmApi.Table({ initial: 64, element: 'anyfunc' });
  const memF64 = new Float64Array(memory.buffer);
  const memI32 = new Int32Array(memory.buffer);
  const memU8 = new Uint8Array(memory.buffer);

  const trampolineMod = getTrampolineModule(wasmApi);
  const trampolineInst = new wasmApi.Instance(trampolineMod, { env: { memory, table } });
  const trampolineRunChain = trampolineInst.exports.runChain as (
    tableIdx: number,
    pc: number,
    deadline: number,
    cacheOff: number,
    cacheMask: number,
    shardFlagsOff: number,
  ) => void;

  const stateCount = layout.stateCount;
  const stateTagsOffset = layout.stateTagsOffset;
  const dirtyBaseI32 = layout.dirtyBaseOffset >>> 2;
  const dirtyWords = layout.dirtyWords;
  const bsBaseI32 = layout.bsBaseOffset >>> 2;
  const bsWords = layout.bsWords;
  const bmBaseI32 = layout.bmBaseOffset >>> 2;
  const bmWords = layout.bmWords;
  const memDirtyBaseI32 = layout.memDirtyBaseOffset >>> 2;
  const shardFlagsOffset = layout.shardFlagsOffset;
  const traceMaskBaseI32 = layout.traceMaskBaseOffset >>> 2;
  const dispatchCacheBaseF64 = layout.dispatchCacheOffset >>> 3;
  const dispatchCacheBaseI32 = layout.dispatchCacheOffset >>> 2;
  const memMetaBaseI32 = layout.memMetaBaseOffset >>> 2;
  const mirroredMemIndices = Int32Array.from(layout.mirroredMemIndices);
  const pcIndex = binding.pc.index;

  const invalidateDispatchCache = (): void => {
    for (let i = 0; i < WASM_DISPATCH_CACHE_ENTRIES; i++) {
      memF64[dispatchCacheBaseF64 + (i << 1)] = Number.NaN;
      memI32[dispatchCacheBaseI32 + (i << 2) + 2] = -1;
    }
  };
  invalidateDispatchCache();

  for (let m = 0; m < layout.memCount; m++) {
    const base = memMetaBaseI32 + (m << 2);
    memI32[base] = 0x7fffffff;
    memI32[base + 1] = 0;
  }

  const syncedMemVersions = new Int32Array(layout.memCount);
  syncedMemVersions.fill(-1);
  const syncedMemRefs: (Uint8Array | undefined)[] = new Array(layout.memCount);
  let syncedFrame: RuntimeDirectFrameExt | undefined;
  let syncedStateFrame: RuntimeDirectFrameExt | undefined;

  let nextTableSlot = 0;
  const freeTableSlots: number[] = [];
  const registrations: (WasmRegisteredShard | undefined)[] = [];
  const shardKey = {};
  const bridgeKey = (F: DirectJitFrame): object => F.resistors ?? shardKey;

  let activeFrame: RuntimeDirectFrameExt | undefined;
  let inUse = false;
  let alreadyCommitted = false;
  let mirrorsValid = false;
  let pendingError: unknown;
  let hasPendingError = false;
  let bsNonZero = false;
  let bmNonZero = false;
  const dynIntents: unknown[] = [];
  let dynCombineBuffer: unknown[] = [];

  const syncAllStatesToWasm = (F: RuntimeDirectFrameExt): void => {
    const S = F.states;
    const len = Math.min(stateCount, S.length);
    for (let slot = 0; slot < len; slot++) {
      const v = S[slot];
      if (typeof v === 'number') {
        memF64[STATE_BASE_F64 + slot] = v;
        memU8[stateTagsOffset + slot] = STATE_TAG_NUMBER;
      } else if (typeof v === 'boolean') {
        memF64[STATE_BASE_F64 + slot] = v ? 1 : 0;
        memU8[stateTagsOffset + slot] = STATE_TAG_BOOL;
      } else {
        memU8[stateTagsOffset + slot] = STATE_TAG_INVALID;
      }
    }
    for (let slot = len; slot < stateCount; slot++) {
      memU8[stateTagsOffset + slot] = STATE_TAG_INVALID;
    }
    syncedStateFrame = F;
    F.wasmStatesValid = true;
  };

  const syncDirtyStatesToWasm = (F: RuntimeDirectFrameExt): void => {
    const S = F.states;
    const SD = F.stateDirty;
    for (let w = 0; w < SD.length; w++) {
      let word = SD[w]!;
      if (word === 0) continue;
      const baseSlot = w << 5;
      while (word !== 0) {
        const lsb = 31 - Math.clz32(word & -word);
        const slot = baseSlot + lsb;
        if (slot < stateCount) {
          const v = S[slot];
          if (typeof v === 'number') {
            memF64[STATE_BASE_F64 + slot] = v;
            memU8[stateTagsOffset + slot] = STATE_TAG_NUMBER;
          } else if (typeof v === 'boolean') {
            memF64[STATE_BASE_F64 + slot] = v ? 1 : 0;
            memU8[stateTagsOffset + slot] = STATE_TAG_BOOL;
          } else {
            memU8[stateTagsOffset + slot] = STATE_TAG_INVALID;
          }
        }
        word &= word - 1;
      }
    }
  };

  const syncSubsetStatesToWasm = (
    F: RuntimeDirectFrameExt,
    stateSlots: readonly number[],
  ): void => {
    const S = F.states;
    for (let i = 0; i < stateSlots.length; i++) {
      const slot = stateSlots[i]!;
      const v = S[slot];
      if (typeof v === 'number') {
        memF64[STATE_BASE_F64 + slot] = v;
        memU8[stateTagsOffset + slot] = STATE_TAG_NUMBER;
      } else if (typeof v === 'boolean') {
        memF64[STATE_BASE_F64 + slot] = v ? 1 : 0;
        memU8[stateTagsOffset + slot] = STATE_TAG_BOOL;
      } else {
        memU8[stateTagsOffset + slot] = STATE_TAG_INVALID;
      }
    }
  };

  const commitDirtyStates = (F: RuntimeDirectFrameExt): void => {
    const S = F.states;
    const SD = F.stateDirty;
    for (let w = 0; w < dirtyWords; w++) {
      let word = memI32[dirtyBaseI32 + w]!;
      if (word === 0) continue;
      memI32[dirtyBaseI32 + w] = 0;
      const baseSlot = w << 5;
      while (word !== 0) {
        const lsb = 31 - Math.clz32(word & -word);
        const slot = baseSlot + lsb;
        if (memU8[stateTagsOffset + slot] === STATE_TAG_BOOL) {
          S[slot] = memF64[STATE_BASE_F64 + slot]! !== 0;
        } else {
          S[slot] = memF64[STATE_BASE_F64 + slot]!;
        }
        SD[slot >>> 5]! |= 1 << (slot & 31);
        word &= word - 1;
      }
    }
  };

  const commitSubsetDirtySlots = (
    F: RuntimeDirectFrameExt,
    stateSlots: readonly number[],
  ): void => {
    const S = F.states;
    const SD = F.stateDirty;
    for (let i = 0; i < stateSlots.length; i++) {
      const slot = stateSlots[i]!;
      const wOff = dirtyBaseI32 + (slot >>> 5);
      const mask = 1 << (slot & 31);
      const word = memI32[wOff]!;
      if ((word & mask) === 0) continue;
      memI32[wOff] = word & ~mask;
      if (memU8[stateTagsOffset + slot] === STATE_TAG_BOOL) {
        S[slot] = memF64[STATE_BASE_F64 + slot]! !== 0;
      } else {
        S[slot] = memF64[STATE_BASE_F64 + slot]!;
      }
      SD[slot >>> 5]! |= 1 << (slot & 31);
    }
  };

  const syncMirroredMemories = (F: RuntimeDirectFrameExt): boolean => {
    if (mirroredMemIndices.length === 0) {
      mirrorsValid = true;
      F.wasmMirrorsValid = true;
      return true;
    }
    if (F !== syncedFrame) {
      syncedMemVersions.fill(-1);
      syncedMemRefs.fill(undefined);
      F.wasmSyncedMemVersions = syncedMemVersions;
      syncedFrame = F;
    }
    const M = F.memories;
    const vSlots = F.memoryVersionSlots;
    for (let i = 0; i < mirroredMemIndices.length; i++) {
      const memIdx = mirroredMemIndices[i]!;
      const src = M[memIdx];
      const expectedLen = layout.memLengths[memIdx]!;
      if (src === undefined || src.length !== expectedLen) {
        mirrorsValid = false;
        F.wasmMirrorsValid = false;
        return false;
      }
      const vSlot = vSlots?.[memIdx];
      if (
        vSlot === undefined ||
        syncedMemRefs[memIdx] !== src ||
        syncedMemVersions[memIdx] !== vSlot.version
      ) {
        memU8.set(src, layout.memDataOffsets[memIdx]!);
        syncedMemRefs[memIdx] = src;
        if (vSlot !== undefined) syncedMemVersions[memIdx] = vSlot.version;
      }
    }
    mirrorsValid = true;
    F.wasmMirrorsValid = true;
    return true;
  };

  const syncOneMirroredMemory = (F: RuntimeDirectFrameExt, memIdx: number): void => {
    const dataOff = layout.memDataOffsets[memIdx];
    const expectedLen = layout.memLengths[memIdx];
    if (dataOff === undefined || dataOff < 0 || expectedLen === undefined || expectedLen <= 0) {
      return;
    }
    const src = F.memories[memIdx];
    if (src === undefined || src.length !== expectedLen) {
      mirrorsValid = false;
      return;
    }
    memU8.set(src, dataOff);
    syncedMemRefs[memIdx] = src;
    const vSlot = F.memoryVersionSlots?.[memIdx];
    if (vSlot !== undefined) syncedMemVersions[memIdx] = vSlot.version;
  };

  const commitDirtyMemories = (F: RuntimeDirectFrameExt): void => {
    if (memI32[HEADER_MEM_ANY_DIRTY_I32] === 0) return;
    memI32[HEADER_MEM_ANY_DIRTY_I32] = 0;
    const M = F.memories;
    const MD = F.wasmMemoryDirty ?? F.memoryDirty;
    for (let w = 0; w < bmWords; w++) {
      let word = memI32[memDirtyBaseI32 + w]!;
      if (word === 0) continue;
      memI32[memDirtyBaseI32 + w] = 0;
      const baseMem = w << 5;
      while (word !== 0) {
        const lsb = 31 - Math.clz32(word & -word);
        const memIdx = baseMem + lsb;
        const metaI32 = memMetaBaseI32 + (memIdx << 2);
        const dMin = memI32[metaI32]!;
        const dMax = memI32[metaI32 + 1]!;
        memI32[metaI32] = 0x7fffffff;
        memI32[metaI32 + 1] = 0;
        const dst = M[memIdx];
        const dataOff = layout.memDataOffsets[memIdx]!;
        if (dst !== undefined && dataOff >= 0 && dMax > dMin) {
          dst.set(memU8.subarray(dataOff + dMin, dataOff + dMax), dMin);
          MD[memIdx >>> 5]! |= 1 << (memIdx & 31);
        }
        word &= word - 1;
      }
    }
  };

  const invalidateJsDirtyMemories = (F: DirectJitFrame): void => {
    if (F !== syncedFrame) return;
    const MD = F.memoryDirty;
    if (MD.length === 1) {
      let word = MD[0]!;
      while (word !== 0) {
        const idx = 31 - Math.clz32(word & -word);
        if (idx < syncedMemVersions.length) syncedMemVersions[idx] = -1;
        word &= word - 1;
      }
      return;
    }
    for (let w = 0; w < MD.length; w++) {
      let word = MD[w]!;
      if (word === 0) continue;
      const base = w << 5;
      while (word !== 0) {
        const idx = base + 31 - Math.clz32(word & -word);
        if (idx < syncedMemVersions.length) syncedMemVersions[idx] = -1;
        word &= word - 1;
      }
    }
  };

  const syncMirrorsAndPromoteJsDirty = (F: RuntimeDirectFrameExt): boolean => {
    if (F === syncedFrame && F.wasmMirrorsValid === true && mirrorsValid) {
      const MD = F.memoryDirty;
      if (MD.length === 1) {
        const bits = MD[0]!;
        if (bits === 0) return true;
        const wasmMD = F.wasmMemoryDirty;
        let rem = bits;
        MD[0] = 0;
        while (rem !== 0) {
          const idx = 31 - Math.clz32(rem & -rem);
          syncOneMirroredMemory(F, idx);
          rem &= rem - 1;
        }
        if (mirrorsValid && wasmMD !== undefined) {
          wasmMD[0] = (wasmMD[0] ?? 0) | bits;
        } else {
          MD[0] |= bits;
          if (!mirrorsValid) F.wasmMirrorsValid = false;
        }
        return mirrorsValid;
      }
      let anyDirty = false;
      for (let w = 0; w < MD.length; w++) {
        if (MD[w] !== 0) {
          anyDirty = true;
          break;
        }
      }
      if (!anyDirty) return true;
    }
    invalidateJsDirtyMemories(F);
    const mv = syncMirroredMemories(F);
    if (mv) {
      const wasmMD = F.wasmMemoryDirty;
      if (wasmMD !== undefined) {
        const MD = F.memoryDirty;
        if (MD.length === 1 && wasmMD.length >= 1) {
          const bits = MD[0]!;
          if (bits !== 0) {
            wasmMD[0] = (wasmMD[0] ?? 0) | bits;
            MD[0] = 0;
          }
        } else {
          const len = Math.min(MD.length, wasmMD.length);
          for (let w = 0; w < len; w++) {
            const bits = MD[w]!;
            if (bits !== 0) {
              wasmMD[w] = (wasmMD[w] ?? 0) | bits;
              MD[w] = 0;
            }
          }
        }
      }
    }
    return mv;
  };

  const syncBarriers = (F: RuntimeDirectFrameExt): void => {
    const BS = F.blockedStates;
    if (BS !== undefined) {
      if (bsWords === 1) {
        const w0 = BS.length > 0 ? BS[0]! : 0;
        memI32[bsBaseI32] = w0;
        bsNonZero = w0 !== 0;
      } else {
        const limit = Math.min(bsWords, BS.length);
        let any = false;
        for (let i = 0; i < limit; i++) {
          const v = BS[i]!;
          memI32[bsBaseI32 + i] = v;
          if (v !== 0) any = true;
        }
        if (bsNonZero) {
          for (let i = limit; i < bsWords; i++) memI32[bsBaseI32 + i] = 0;
        }
        bsNonZero = any;
      }
    } else if (bsNonZero) {
      if (bsWords === 1) memI32[bsBaseI32] = 0;
      else memI32.fill(0, bsBaseI32, bsBaseI32 + bsWords);
      bsNonZero = false;
    }

    const BM = F.blockedMemories;
    if (BM !== undefined) {
      if (bmWords === 1) {
        const w0 = BM.length > 0 ? BM[0]! : 0;
        memI32[bmBaseI32] = w0;
        bmNonZero = w0 !== 0;
      } else {
        const limit = Math.min(bmWords, BM.length);
        let any = false;
        for (let i = 0; i < limit; i++) {
          const v = BM[i]!;
          memI32[bmBaseI32 + i] = v;
          if (v !== 0) any = true;
        }
        if (bmNonZero) {
          for (let i = limit; i < bmWords; i++) memI32[bmBaseI32 + i] = 0;
        }
        bmNonZero = any;
      }
    } else if (bmNonZero) {
      if (bmWords === 1) memI32[bmBaseI32] = 0;
      else memI32.fill(0, bmBaseI32, bmBaseI32 + bmWords);
      bmNonZero = false;
    }
  };

  const sharedEnv: Record<string, WasmImportValue> = {
    memory,
    checkBoolean(value: number): number {
      return helpers.checkBoolean(value) ? 1 : 0;
    },
    mathRem(a: number, b: number): number {
      return a % b;
    },
    mathPow(a: number, b: number): number {
      return a ** b;
    },
    mathRound(a: number): number {
      return Math.round(a);
    },
    mathMin(a: number, b: number): number {
      return Math.min(a, b);
    },
    mathMax(a: number, b: number): number {
      return Math.max(a, b);
    },
    readPinLevel(pinIdx: number): number {
      const F = activeFrame!;
      if (F.readPinLevel !== undefined) return F.readPinLevel(pinIdx);
      const lv = wasmBridge?.readPinLevel?.(pinIdx) ?? -1;
      if (lv >= 0) return lv;
      const pin = F.pins?.[pinIdx] as
        { readonly sample?: { readonly level?: unknown } } | undefined;
      return pin?.sample === undefined ? PIN_LEVEL_UNKNOWN : pinLevelToCode(pin.sample.level);
    },
    memLoad(memIdx: number, off: number, size: number, little: number): number {
      try {
        const F = activeFrame!;
        commitDirtyMemories(F);
        const m = F.memories[memIdx]!;
        if (off >= 0 && (off | 0) === off && off + size <= m.length) {
          if (size === 1) return m[off]!;
          const view = F.memoryViews?.[memIdx];
          if (view !== undefined) {
            return size === 2
              ? view.getUint16(off, little !== 0)
              : view.getUint32(off, little !== 0);
          }
        }
        if (size === 1) return m[helpers.offset(m, off)]!;
        const view = F.memoryViews?.[memIdx];
        return size === 2
          ? helpers.load16(m, view, off, little !== 0)
          : helpers.load32(m, view, off, little !== 0);
      } catch (err) {
        pendingError = err;
        hasPendingError = true;
        return -1;
      }
    },
    memStore(memIdx: number, off: number, val: number, size: number, little: number): number {
      try {
        const F = activeFrame!;
        commitDirtyMemories(F);
        const m = F.memories[memIdx]!;
        const view = F.memoryViews?.[memIdx];
        if (off >= 0 && (off | 0) === off && off + size <= m.length && val >>> 0 === val) {
          if (size === 1) {
            m[off] = val & 0xff;
          } else if (view !== undefined) {
            if (size === 2) view.setUint16(off, val, little !== 0);
            else view.setUint32(off, val, little !== 0);
          } else if (size === 2) {
            helpers.store16(m, undefined, off, val, little !== 0);
          } else {
            helpers.store32(m, undefined, off, val, little !== 0);
          }
          (F.wasmMemoryDirty ?? F.memoryDirty)[memIdx >>> 5]! |= 1 << (memIdx & 31);
          if (mirrorsValid && layout.memDataOffsets[memIdx]! >= 0) {
            memU8.set(m.subarray(off, off + size), layout.memDataOffsets[memIdx]! + off);
          }
        } else {
          if (size === 1) {
            m[helpers.offset(m, off)] = helpers.byte(val);
          } else {
            if (size === 2) helpers.store16(m, view, off, val, little !== 0);
            else helpers.store32(m, view, off, val, little !== 0);
          }
          (F.wasmMemoryDirty ?? F.memoryDirty)[memIdx >>> 5]! |= 1 << (memIdx & 31);
          if (mirrorsValid && layout.memDataOffsets[memIdx]! >= 0) {
            syncOneMirroredMemory(F, memIdx);
          }
        }
        const BM = F.blockedMemories;
        return BM !== undefined && (BM[memIdx >>> 5]! & (1 << (memIdx & 31))) !== 0 ? 1 : 0;
      } catch (err) {
        pendingError = err;
        hasPendingError = true;
        return -1;
      }
    },
    writeCode(memIdx: number, kindIdx: number, off: number, val: number): number {
      try {
        const F = activeFrame!;
        wasmBridge?.flushOut(F, true);
        commitDirtyStates(F);
        commitDirtyMemories(F);
        F.time = memF64[HEADER_TIME_F64]!;
        applyHeaderFlagsToFrame(F, memI32[HEADER_FLAGS_I32]!);
        F.wasmStatesValid = false;
        F.wasmMirrorsValid = false;
        if (memIdx < syncedMemVersions.length) syncedMemVersions[memIdx] = -1;
        F.writeCode!(memIdx, CODE_STORE_KINDS[kindIdx]!, off, val);
        const mv = syncMirrorsAndPromoteJsDirty(F);
        const bridgeOn = wasmBridge !== undefined && wasmBridge.syncIn(F, bridgeKey(F));
        const flags =
          packFlags(F) | (bridgeOn ? FLAG_HAS_WASM_BRIDGE : 0) | (mv ? FLAG_MIRRORS_VALID : 0);
        memF64[HEADER_TIME_F64] = F.time;
        memI32[HEADER_FLAGS_I32] = flags;
        return flags;
      } catch (err) {
        pendingError = err;
        hasPendingError = true;
        return -1;
      }
    },
  };

  const nativeHelperInstances = new Map<string, NativeHelperFn | null>();
  let cachedNativeArtifacts = compiledNativeHelperCache.get(binding);
  if (cachedNativeArtifacts === undefined) {
    cachedNativeArtifacts = new Map();
    compiledNativeHelperCache.set(binding, cachedNativeArtifacts);
  }

  const ensureNativeHelper = (
    name: string,
    stack: Set<string> = new Set(),
  ): NativeHelperFn | undefined => {
    const existing = nativeHelperInstances.get(name);
    if (existing !== undefined) return existing ?? undefined;
    if (stack.has(name)) return undefined;

    let artifact = cachedNativeArtifacts!.get(name);
    if (artifact === undefined) {
      artifact = compileNativeWasmHelperArtifact(name, binding, layout) ?? null;
      cachedNativeArtifacts!.set(name, artifact);
    }
    if (artifact === null) {
      nativeHelperInstances.set(name, null);
      return undefined;
    }

    stack.add(name);
    try {
      const helperEnv: Record<string, WasmImportValue> = { ...sharedEnv };
      for (let i = 0; i < artifact.directCallees.length; i++) {
        const calleeName = artifact.directCallees[i]!;
        const calleeFn = ensureNativeHelper(calleeName, stack);
        if (calleeFn === undefined) {
          nativeHelperInstances.set(name, null);
          return undefined;
        }
        helperEnv[`nh:${calleeName}`] = calleeFn;
      }
      const instance = new wasmApi.Instance(artifact.module, { env: helperEnv });
      const fn = instance.exports.fn;
      if (typeof fn !== 'function') {
        nativeHelperInstances.set(name, null);
        return undefined;
      }
      const typedFn = fn as NativeHelperFn;
      nativeHelperInstances.set(name, typedFn);
      return typedFn;
    } catch {
      nativeHelperInstances.set(name, null);
      return undefined;
    } finally {
      stack.delete(name);
    }
  };

  const createShardEnv = (plan: WasmShardPlan): Record<string, WasmImportValue> => {
    const maxResistorSlot = plan.resistors.reduce((max, r) => Math.max(max, r.slot), -1);
    const resistorSpecs: (WasmResistorEntry | undefined)[] = new Array(maxResistorSlot + 1);
    for (const r of plan.resistors) resistorSpecs[r.slot] = r;

    const initResistor = (F: DirectJitFrame, rSlot: number): unknown => {
      const spec = resistorSpecs[rSlot]!;
      const created = F.host!.resistor(spec.pin, spec.resistance);
      F.resistors![rSlot] = created;
      return created;
    };

    const resolveIntent = (F: DirectJitFrame, handle: number): unknown => {
      if (handle === 0) return EMPTY_INTENT;
      if (handle > 0) {
        const rSlot = handle - 1;
        return F.resistors![rSlot] ?? initResistor(F, rSlot);
      }
      return dynIntents[-handle - 1];
    };

    return {
      ...sharedEnv,
      checkPc(pc: number): number {
        return helpers.checkPc(pc);
      },
      checkDuration(dur: number): number {
        return helpers.checkDuration(dur);
      },
      throwTimeRange(): void {
        throw new RangeError('Time out of range');
      },
      writePinWasm: wasmBridge ? wasmBridge.writePinWasm : () => 2,
      writePinFast(pinIdx: number, handle: number, singleWrite: number, time: number): number {
        try {
          const F = activeFrame!;
          wasmBridge?.flushOut(F, handle < 0);
          if (F.customWriteIntent) commitDirtyMemories(F);
          const val =
            handle > 0
              ? (F.resistors![handle - 1] ?? initResistor(F, handle - 1))
              : handle === 0
                ? EMPTY_INTENT
                : dynIntents[-handle - 1];
          const P = F.pins!;
          let mv = mirrorsValid;
          if (P[pinIdx]!.intent !== val || F.customWriteIntent) {
            F.time = time;
            if (F.customWriteIntent) {
              F.wasmStatesValid = false;
              F.wasmMirrorsValid = false;
              F.writePinIntent!(pinIdx, val, undefined, singleWrite !== 0);
              mv = syncMirrorsAndPromoteJsDirty(F);
            } else {
              F.writePinIntent!(pinIdx, val, undefined, singleWrite !== 0);
            }
          }
          if (!F.customWriteIntent && handle >= 0) {
            wasmBridge?.learnPinHandle(pinIdx, handle, val, bridgeKey(F));
          }
          const bridgeOn = wasmBridge !== undefined && wasmBridge.syncIn(F, bridgeKey(F));
          return (
            (F.publishPending ? FLAG_PUBLISH_PENDING : 0) |
            (F.fusedPending ? FLAG_FUSED_PENDING : 0) |
            (bridgeOn ? FLAG_HAS_WASM_BRIDGE : 0) |
            (mv ? FLAG_MIRRORS_VALID : 0)
          );
        } catch (err) {
          pendingError = err;
          hasPendingError = true;
          return -1;
        }
      },
      writePin(
        pinIdx: number,
        handle: number,
        defer: number,
        singleWrite: number,
        isDead: number,
        time: number,
      ): number {
        const F = activeFrame!;
        wasmBridge?.flushOut(F, true);
        commitDirtyMemories(F);
        const val = resolveIntent(F, handle);
        let mv = mirrorsValid;
        if (defer !== 0) {
          F.time = time;
          F.wasmStatesValid = false;
          F.wasmMirrorsValid = false;
          F.writePinIntent!(pinIdx, val, true, false);
          mv = syncMirrorsAndPromoteJsDirty(F);
        } else if (isDead !== 0 && !F.customWriteIntent) {
          F.pins![pinIdx]!.intent = val;
        } else {
          const P = F.pins!;
          if (P[pinIdx]!.intent !== val || F.customWriteIntent) {
            F.time = time;
            if (F.customWriteIntent) {
              F.wasmStatesValid = false;
              F.wasmMirrorsValid = false;
              F.writePinIntent!(pinIdx, val, undefined, singleWrite !== 0);
              mv = syncMirrorsAndPromoteJsDirty(F);
            } else {
              F.writePinIntent!(pinIdx, val, undefined, singleWrite !== 0);
            }
          }
        }
        const bridgeOn = wasmBridge !== undefined && wasmBridge.syncIn(F, bridgeKey(F));
        return (
          (F.publishPending ? FLAG_PUBLISH_PENDING : 0) |
          (F.fusedPending ? FLAG_FUSED_PENDING : 0) |
          (bridgeOn ? FLAG_HAS_WASM_BRIDGE : 0) |
          (mv ? FLAG_MIRRORS_VALID : 0)
        );
      },
      writeHostPin(pinNameIdx: number, handle: number, time: number): number {
        const F = activeFrame!;
        wasmBridge?.flushOut(F, true);
        commitDirtyMemories(F);
        F.time = time;
        const val = resolveIntent(F, handle);
        F.wasmStatesValid = false;
        F.wasmMirrorsValid = false;
        F.host!.intent(plan.hostPinNames[pinNameIdx]!, val);
        const mv = syncMirrorsAndPromoteJsDirty(F);
        const bridgeOn = wasmBridge !== undefined && wasmBridge.syncIn(F, bridgeKey(F));
        return (
          (F.publishPending ? FLAG_PUBLISH_PENDING : 0) |
          (bridgeOn ? FLAG_HAS_WASM_BRIDGE : 0) |
          (mv ? FLAG_MIRRORS_VALID : 0)
        );
      },
      hostAssert(msgIdx: number, time: number): void {
        const F = activeFrame!;
        wasmBridge?.flushOut(F, true);
        commitDirtyMemories(F);
        F.time = time;
        applyHeaderFlagsToFrame(F, memI32[HEADER_FLAGS_I32]!);
        F.wasmStatesValid = false;
        F.wasmMirrorsValid = false;
        F.host!.assert(false, msgIdx >= 0 ? plan.messages[msgIdx] : undefined);
        const mv = syncMirrorsAndPromoteJsDirty(F);
        const bridgeOn = wasmBridge !== undefined && wasmBridge.syncIn(F, bridgeKey(F));
        memF64[HEADER_TIME_F64] = F.time;
        memI32[HEADER_FLAGS_I32] =
          packFlags(F) | (bridgeOn ? FLAG_HAS_WASM_BRIDGE : 0) | (mv ? FLAG_MIRRORS_VALID : 0);
      },
      settleFusedWasm: wasmBridge ? wasmBridge.settleFusedWasm : () => 1,
      settleFusedFast(time: number, stopAfter: number): number {
        try {
          const F = activeFrame!;
          wasmBridge?.flushOut(F, true);
          commitDirtyMemories(F);
          F.time = time;
          F.fusedPending = true;
          F.publishPending = false;
          F.stopAfterInstruction = stopAfter !== 0;
          F.wasmMirrorsValid = false;
          const ok = F.settleFused?.(time) === true;
          let mv = false;
          if (ok) {
            mv = syncMirrorsAndPromoteJsDirty(F);
          } else {
            F.publishPending = true;
          }
          const bridgeOn = ok && wasmBridge !== undefined && wasmBridge.syncIn(F, bridgeKey(F));
          return (
            packFlags(F) | (bridgeOn ? FLAG_HAS_WASM_BRIDGE : 0) | (mv ? FLAG_MIRRORS_VALID : 0)
          );
        } catch (err) {
          pendingError = err;
          hasPendingError = true;
          return -1;
        }
      },
      settleFusedFull(time: number): number {
        const F = activeFrame!;
        wasmBridge?.flushOut(F, true);
        commitDirtyStates(F);
        commitDirtyMemories(F);
        applyHeaderFlagsToFrame(F, memI32[HEADER_FLAGS_I32]!);
        F.time = time;
        F.wasmMirrorsValid = false;
        if (!F.settleFused?.(time)) F.publishPending = true;
        const mv = syncMirrorsAndPromoteJsDirty(F);
        syncBarriers(F);
        memF64[HEADER_TIME_F64] = F.time;
        syncAllStatesToWasm(F);
        const bridgeOn = wasmBridge !== undefined && wasmBridge.syncIn(F, bridgeKey(F));
        const flags =
          packFlags(F) | (bridgeOn ? FLAG_HAS_WASM_BRIDGE : 0) | (mv ? FLAG_MIRRORS_VALID : 0);
        memI32[HEADER_FLAGS_I32] = flags;
        return flags;
      },
      finishCheckpoint(deadline: number, emptySuffix: number): number {
        const F = activeFrame!;
        wasmBridge?.flushOut(F);
        commitDirtyStates(F);
        commitDirtyMemories(F);
        applyHeaderFlagsToFrame(F, memI32[HEADER_FLAGS_I32]!);
        F.time = memF64[HEADER_TIME_F64]!;
        F.wasmMirrorsValid = false;
        const ok = F.finishCheckpoint?.(deadline, emptySuffix !== 0) === true;
        syncBarriers(F);
        memF64[HEADER_TIME_F64] = F.time;
        if (!ok) {
          F.wasmStatesValid = false;
          memI32[HEADER_FLAGS_I32] = packFlags(F);
          alreadyCommitted = true;
          return 0;
        }
        syncAllStatesToWasm(F);
        const mv = syncMirrorsAndPromoteJsDirty(F);
        const bridgeOn = wasmBridge !== undefined && wasmBridge.syncIn(F, bridgeKey(F));
        memI32[HEADER_FLAGS_I32] =
          packFlags(F) | (bridgeOn ? FLAG_HAS_WASM_BRIDGE : 0) | (mv ? FLAG_MIRRORS_VALID : 0);
        return 1;
      },
      pauseInline(deadline: number, resumeId: number, positive: number): number {
        const F = activeFrame!;
        applyHeaderFlagsToFrame(F, memI32[HEADER_FLAGS_I32]!);
        wasmBridge?.flushOut(F);
        commitDirtyStates(F);
        commitDirtyMemories(F);
        F.time = memF64[HEADER_TIME_F64]!;
        F.due = memF64[HEADER_DUE_F64]!;
        F.wasmMirrorsValid = false;
        const paused = helpers.pauseInline(F, deadline, resumeId, positive !== 0);
        if (paused !== undefined) {
          F.wasmStatesValid = false;
          alreadyCommitted = true;
          return paused === 'deadline' ? STATUS_DEADLINE : STATUS_INVALIDATED;
        }
        syncBarriers(F);
        memF64[HEADER_TIME_F64] = F.time;
        syncAllStatesToWasm(F);
        const mv = syncMirrorsAndPromoteJsDirty(F);
        const bridgeOn = wasmBridge !== undefined && wasmBridge.syncIn(F, bridgeKey(F));
        memI32[HEADER_FLAGS_I32] =
          packFlags(F) | (bridgeOn ? FLAG_HAS_WASM_BRIDGE : 0) | (mv ? FLAG_MIRRORS_VALID : 0);
        return 0;
      },
      resistorDyn(pinNameIdx: number, resistance: number, time: number): number {
        const F = activeFrame!;
        commitDirtyMemories(F);
        F.time = time;
        const intent = F.host!.resistor(plan.hostPinNames[pinNameIdx]!, resistance);
        dynIntents.push(intent);
        return -dynIntents.length;
      },
      combineDynReset(): void {
        dynCombineBuffer = [];
      },
      combineDynPush(handle: number): void {
        dynCombineBuffer.push(resolveIntent(activeFrame!, handle));
      },
      combineDynFinish(): number {
        const combined = combineIntents(dynCombineBuffer);
        dynCombineBuffer = [];
        if (combined === EMPTY_INTENT) return 0;
        dynIntents.push(combined);
        return -dynIntents.length;
      },
      callHelper(
        helperIdx: number,
        argc: number,
        a0: number,
        a1: number,
        a2: number,
        a3: number,
      ): number {
        const F = activeFrame!;
        const meta = plan.helpers[helperIdx]!;
        applyHeaderFlagsToFrame(F, memI32[HEADER_FLAGS_I32]!);
        commitDirtyMemories(F);
        if (meta.callsHost) {
          wasmBridge?.flushOut(F, true);
          commitDirtyStates(F);
          F.time = memF64[HEADER_TIME_F64]!;
          F.wasmStatesValid = false;
          F.wasmMirrorsValid = false;
        } else {
          commitSubsetDirtySlots(F, meta.touchedStateSlots);
          if (meta.usesTime) F.time = memF64[HEADER_TIME_F64]!;
        }
        const fn = meta.run as (...args: unknown[]) => unknown;
        let raw: unknown;
        const pk = meta.paramKinds;
        try {
          if (argc === 0) {
            raw = fn(F);
          } else if (argc === 1) {
            raw = fn(F, pk[0] === 2 ? a0 !== 0 : a0);
          } else if (argc === 2) {
            raw = fn(F, pk[0] === 2 ? a0 !== 0 : a0, pk[1] === 2 ? a1 !== 0 : a1);
          } else if (argc === 3) {
            raw = fn(
              F,
              pk[0] === 2 ? a0 !== 0 : a0,
              pk[1] === 2 ? a1 !== 0 : a1,
              pk[2] === 2 ? a2 !== 0 : a2,
            );
          } else {
            raw = fn(
              F,
              pk[0] === 2 ? a0 !== 0 : a0,
              pk[1] === 2 ? a1 !== 0 : a1,
              pk[2] === 2 ? a2 !== 0 : a2,
              pk[3] === 2 ? a3 !== 0 : a3,
            );
          }
        } catch (err) {
          if (meta.callsHost) throw err;
          F.wasmStatesValid = false;
          F.wasmMirrorsValid = false;
          invalidateJsDirtyMemories(F);
          pendingError = err;
          hasPendingError = true;
          memI32[HEADER_STATUS_I32] = STATUS_RELOAD_FALLBACK;
          return 0;
        }
        if (meta.callsHost) {
          memF64[HEADER_TIME_F64] = F.time;
          syncBarriers(F);
          syncAllStatesToWasm(F);
          const mv = syncMirrorsAndPromoteJsDirty(F);
          const bridgeOn = wasmBridge !== undefined && wasmBridge.syncIn(F, bridgeKey(F));
          memI32[HEADER_FLAGS_I32] =
            packFlags(F) | (bridgeOn ? FLAG_HAS_WASM_BRIDGE : 0) | (mv ? FLAG_MIRRORS_VALID : 0);
        } else {
          syncSubsetStatesToWasm(F, meta.touchedStateSlots);
          if (mirrorsValid && meta.writtenMemIndices.length > 0) {
            const MD = F.memoryDirty;
            const wasmMD = F.wasmMemoryDirty;
            if (wasmMD !== undefined) {
              for (let i = 0; i < meta.writtenMemIndices.length; i++) {
                const memIdx = meta.writtenMemIndices[i]!;
                const w = memIdx >>> 5;
                const bit = 1 << (memIdx & 31);
                if ((MD[w]! & bit) !== 0) {
                  syncOneMirroredMemory(F, memIdx);
                  if (mirrorsValid) {
                    MD[w]! &= ~bit;
                    wasmMD[w] = (wasmMD[w] ?? 0) | bit;
                  }
                }
              }
            } else {
              for (let i = 0; i < meta.writtenMemIndices.length; i++) {
                syncOneMirroredMemory(F, meta.writtenMemIndices[i]!);
              }
            }
          }
          memI32[HEADER_FLAGS_I32] =
            packFlags(F) |
            (memI32[HEADER_FLAGS_I32]! & FLAG_HAS_WASM_BRIDGE) |
            (mirrorsValid ? FLAG_MIRRORS_VALID : 0);
        }
        if (meta.returnKind === undefined) return 0;
        if (meta.returnKind === 2) return raw ? 1 : 0;
        return typeof raw === 'number' ? raw : 0;
      },
    };
  };

  const runChain = (
    rawFrame: DirectJitFrame,
    deadline: number,
    startPc: number,
    startReg: WasmRegisteredShard,
    C: readonly unknown[],
    pcLookup?: (pc: number) => WasmRegisteredShard | undefined,
    onEdgeExit?: (tableIndex: number, targetPc: number) => boolean,
    onHotEdge?: (tableIndex: number, targetPc: number) => void,
  ): number | DirectJitReason => {
    const F = rawFrame as RuntimeDirectFrameExt;
    if (!startReg.wasmPcSet.has(startPc) || inUse) {
      if (inUse) {
        wasmBridge?.flushOut(F, true);
        F.wasmStatesValid = false;
        F.wasmMirrorsValid = false;
      }
      try {
        const res = startReg.getFallbackStep()(F, deadline, startPc, C);
        invalidateJsDirtyMemories(F);
        return res;
      } catch (err) {
        wasmBridge?.flushOut(F, true);
        F.wasmStatesValid = false;
        F.wasmMirrorsValid = false;
        throw err;
      }
    }

    inUse = true;
    activeFrame = F;
    alreadyCommitted = false;
    hasPendingError = false;
    pendingError = undefined;
    dynIntents.length = 0;

    if (dirtyWords === 1) memI32[dirtyBaseI32] = 0;
    else if (dirtyWords === 2) {
      memI32[dirtyBaseI32] = 0;
      memI32[dirtyBaseI32 + 1] = 0;
    } else {
      memI32.fill(0, dirtyBaseI32, dirtyBaseI32 + dirtyWords);
    }
    memI32[HEADER_MEM_ANY_DIRTY_I32] = 0;
    if (F === syncedStateFrame && F.wasmStatesValid === true) {
      syncDirtyStatesToWasm(F);
    } else {
      syncAllStatesToWasm(F);
    }
    syncBarriers(F);
    const mv = syncMirrorsAndPromoteJsDirty(F);
    memF64[HEADER_TIME_F64] = F.time;
    const initialBridgeOn = wasmBridge !== undefined && wasmBridge.syncIn(F, bridgeKey(F));
    memI32[HEADER_FLAGS_I32] =
      packFlags(F) | (initialBridgeOn ? FLAG_HAS_WASM_BRIDGE : 0) | (mv ? FLAG_MIRRORS_VALID : 0);
    memI32[HEADER_STATUS_I32] = STATUS_PC;

    let status = STATUS_ERROR;
    let threw = false;
    let lastTableIdx: number;
    let curPc = startPc;
    let curTableIdx = startReg.tableIndex;
    let retPc = startPc;
    let pendingHotEdge = false;

    try {
      while (true) {
        trampolineRunChain(
          curTableIdx,
          curPc,
          deadline,
          layout.dispatchCacheOffset,
          WASM_DISPATCH_CACHE_MASK,
          shardFlagsOffset,
        );
        if (wasmBridge !== undefined) {
          const bridgeErr = wasmBridge.takePendingError();
          if (bridgeErr.hasError) throw bridgeErr.error;
        }
        if (hasPendingError) {
          const err = pendingError;
          hasPendingError = false;
          pendingError = undefined;
          throw err;
        }
        status = memI32[HEADER_STATUS_I32]!;
        lastTableIdx = memI32[HEADER_LAST_SHARD_I32]!;
        if (status !== STATUS_PC) break;

        retPc = memF64[HEADER_RET_PC_F64]!;
        if (
          (memU8[shardFlagsOffset + lastTableIdx]! & SHARD_FLAG_EDGE_TRACK) !== 0 &&
          onEdgeExit !== undefined
        ) {
          if (onEdgeExit(lastTableIdx, retPc)) {
            pendingHotEdge = true;
            break;
          }
        }
        if (
          (memI32[HEADER_FLAGS_I32]! &
            (FLAG_PUBLISH_PENDING | FLAG_FUSED_PENDING | FLAG_STOP_AFTER)) !==
            0 ||
          memF64[HEADER_TIME_F64]! >= deadline ||
          pcLookup === undefined
        ) {
          break;
        }
        const nextReg = pcLookup(retPc);
        if (nextReg === undefined || !nextReg.wasmPcSet.has(retPc)) break;

        const slot = hashPcSlot(retPc);
        memF64[dispatchCacheBaseF64 + (slot << 1)] = retPc;
        memI32[dispatchCacheBaseI32 + (slot << 2) + 2] = nextReg.tableIndex;
        curTableIdx = nextReg.tableIndex;
        curPc = retPc;
      }
    } catch (err) {
      threw = true;
      throw err;
    } finally {
      if (!alreadyCommitted) {
        F.time = memF64[HEADER_TIME_F64]!;
        commitDirtyStates(F);
        const flags = memI32[HEADER_FLAGS_I32]!;
        if (threw) {
          if ((flags & FLAG_PUBLISH_PENDING) !== 0) F.publishPending = true;
          if ((flags & FLAG_FUSED_PENDING) !== 0) F.fusedPending = true;
          if ((flags & FLAG_STOP_AFTER) !== 0) F.stopAfterInstruction = true;
        } else {
          applyHeaderFlagsToFrame(F, flags);
        }
      }
      if (threw) {
        F.wasmStatesValid = false;
        F.wasmMirrorsValid = false;
      }
      commitDirtyMemories(F);
      wasmBridge?.flushOut(F, threw || status === STATUS_ERROR);
      hasPendingError = false;
      pendingError = undefined;
      dynIntents.length = 0;
      activeFrame = undefined;
      inUse = false;
    }

    switch (status) {
      case STATUS_PC:
        if (pendingHotEdge && onHotEdge !== undefined) {
          onHotEdge(lastTableIdx, retPc);
        }
        return retPc;
      case STATUS_DEADLINE:
        return 'deadline' satisfies DirectJitReason;
      case STATUS_FALLBACK:
        return 'fallback' satisfies DirectJitReason;
      case STATUS_STOPPED:
        return 'stopped' satisfies DirectJitReason;
      case STATUS_INVALIDATED:
        return 'invalidated' satisfies DirectJitReason;
      case STATUS_RELOAD_FALLBACK: {
        const reg = registrations[lastTableIdx] ?? startReg;
        const fallbackPc = memF64[HEADER_RET_PC_F64]!;
        F.wasmStatesValid = false;
        F.wasmMirrorsValid = false;
        const res = reg.getFallbackStep()(F, deadline, fallbackPc, C);
        invalidateJsDirtyMemories(F);
        return res;
      }
      default:
        throw new TypeError(`Unknown Wasm shard status: ${status}`);
    }
  };

  const registerShard = (
    module: WasmModuleHandle,
    plan: WasmShardPlan,
    hasResumable: boolean,
    getFallbackStep: () => ResidentStep,
    getFallbackResume: () => ResidentResume | undefined,
    edgeTrack: boolean,
  ): WasmShardHandlers | undefined => {
    const env = createShardEnv(plan);
    for (let i = 0; i < plan.nativeHelperNames.length; i++) {
      const name = plan.nativeHelperNames[i]!;
      const fn = ensureNativeHelper(name);
      if (fn === undefined) return undefined;
      env[`nh:${name}`] = fn;
    }

    const slot = freeTableSlots.length > 0 ? freeTableSlots.pop()! : nextTableSlot++;
    if (slot >= WASM_MAX_TABLE_SLOTS) {
      if (slot === nextTableSlot - 1) nextTableSlot--;
      return undefined;
    }
    if (slot >= table.length) {
      table.grow(Math.max(64, slot - table.length + 1));
    }

    const instance = new wasmApi.Instance(module, { env });
    const wasmStep = instance.exports.step;
    table.set(slot, wasmStep);
    memU8[shardFlagsOffset + slot] = edgeTrack ? SHARD_FLAG_EDGE_TRACK : 0;
    const slotMaskBase = traceMaskBaseI32 + (slot << 2);
    for (let w = 0; w < WASM_TRACE_MASK_WORDS; w++) memI32[slotMaskBase + w] = 0;
    const pcToIndex = new Map<number, number>();
    for (let i = 0; i < plan.wasmPcs.length; i++) {
      pcToIndex.set(plan.wasmPcs[i]!, i);
    }

    let released = false;
    const reg: WasmRegisteredShard = {
      tableIndex: slot,
      wasmPcSet: new Set<number>(plan.wasmPcs),
      allEntriesCovered: plan.allEntriesCovered,
      getFallbackStep,
      setEdgeTrack(enabled: boolean): void {
        if (released) return;
        if (enabled) {
          memU8[shardFlagsOffset + slot] = memU8[shardFlagsOffset + slot]! | SHARD_FLAG_EDGE_TRACK;
        } else {
          memU8[shardFlagsOffset + slot] = memU8[shardFlagsOffset + slot]! & ~SHARD_FLAG_EDGE_TRACK;
        }
      },
      setTracePc(pc: number, active: boolean): void {
        if (released) return;
        const idx = pcToIndex.get(pc);
        if (idx === undefined || idx >= WASM_TRACE_MASK_WORDS * 32) return;
        const w = idx >>> 5;
        const bit = 1 << (idx & 31);
        if (active) {
          memI32[slotMaskBase + w] = memI32[slotMaskBase + w]! | bit;
          memU8[shardFlagsOffset + slot] = memU8[shardFlagsOffset + slot]! | SHARD_FLAG_HAS_TRACE;
        } else {
          memI32[slotMaskBase + w] = memI32[slotMaskBase + w]! & ~bit;
          let any = 0;
          for (let i = 0; i < WASM_TRACE_MASK_WORDS; i++) any |= memI32[slotMaskBase + i]!;
          if (any === 0) {
            memU8[shardFlagsOffset + slot] =
              memU8[shardFlagsOffset + slot]! & ~SHARD_FLAG_HAS_TRACE;
          }
        }
      },
      clearTraces(): void {
        if (released) return;
        for (let w = 0; w < WASM_TRACE_MASK_WORDS; w++) memI32[slotMaskBase + w] = 0;
        memU8[shardFlagsOffset + slot] = memU8[shardFlagsOffset + slot]! & ~SHARD_FLAG_HAS_TRACE;
      },
      release(): void {
        if (released) return;
        released = true;
        memU8[shardFlagsOffset + slot] = 0;
        for (let w = 0; w < WASM_TRACE_MASK_WORDS; w++) memI32[slotMaskBase + w] = 0;
        registrations[slot] = undefined;
        freeTableSlots.push(slot);
        invalidateDispatchCache();
      },
    };
    registrations[slot] = reg;

    const step: ResidentStep = (rawFrame, deadline, pc, C) =>
      runChain(rawFrame, deadline, pc, reg, C);

    let resume: ResidentResume | undefined;
    if (plan.resumableSuffixFree && plan.resumeEntries.length > 0) {
      const resumeMap = new Map(plan.resumeEntries);
      resume = (F, resumeId) => {
        const meta = resumeMap.get(resumeId);
        if (meta === undefined) throw new TypeError('Unknown direct JIT continuation');
        F.resume = 0;
        if (meta.stop) return 'stopped';
        if (F.stopAfterInstruction || F.publishPending || F.fusedPending) return 'invalidated';
        const nextPc = F.states[pcIndex] as number;
        if (!(typeof nextPc === 'number' && nextPc < Infinity && nextPc > -Infinity)) {
          helpers.checkPc(nextPc);
        }
        return nextPc;
      };
    } else if (hasResumable) {
      resume = (F, resumeId, C) => {
        const fn = getFallbackResume();
        if (fn === undefined) throw new TypeError('Unknown direct JIT continuation');
        return fn(F, resumeId, C);
      };
    }

    return { step, resume, registration: reg };
  };

  return {
    layout,
    registerShard,
    invalidateDispatchCache,
    invalidateJsDirtyMemories,
    runChain,
  };
}
