import type { DirectJitFrame, DirectJitReason, WasmSwitchedBridge } from '../../types.js';
import { combineIntents } from '../../values.js';
import type { ResidentResume, ResidentStep } from '../artifacts.js';
import { helpers } from '../helpers.js';
import {
  FLAG_CUSTOM_WRITE_INTENT,
  FLAG_FUSED_PENDING,
  FLAG_HAS_WASM_BRIDGE,
  FLAG_PUBLISH_PENDING,
  FLAG_STOP_AFTER,
  HEADER_DUE_OFFSET,
  HEADER_FLAGS_OFFSET,
  HEADER_RET_PC_OFFSET,
  HEADER_STATUS_OFFSET,
  HEADER_TIME_OFFSET,
  STATE_BASE_OFFSET,
  STATE_KIND_BITS32,
  STATE_KIND_BOOL,
  STATE_KIND_I32,
  STATE_KIND_U32,
  STATUS_DEADLINE,
  STATUS_FALLBACK,
  STATUS_INVALIDATED,
  STATUS_PC,
  STATUS_RELOAD_FALLBACK,
  STATUS_STOPPED,
  type WasmMemoryHandle,
  type WasmModuleHandle,
  type WasmResistorEntry,
  type WasmShardPlan,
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
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

const HEADER_TIME_F64 = HEADER_TIME_OFFSET >>> 3;
const HEADER_DUE_F64 = HEADER_DUE_OFFSET >>> 3;
const HEADER_RET_PC_F64 = HEADER_RET_PC_OFFSET >>> 3;
const HEADER_STATUS_I32 = HEADER_STATUS_OFFSET >>> 2;
const HEADER_FLAGS_I32 = HEADER_FLAGS_OFFSET >>> 2;
const STATE_BASE_F64 = STATE_BASE_OFFSET >>> 3;
const STATE_BASE_I32 = STATE_BASE_OFFSET >>> 2;

export interface WasmShardHandlers {
  readonly step: ResidentStep;
  readonly resume: ResidentResume | undefined;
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
 * Instantiate one compiled Wasm module and bind typed host imports to execute resident shard loops.
 */
export function instantiateWasmShard(
  module: WasmModuleHandle,
  plan: WasmShardPlan,
  hasResumable: boolean,
  getFallbackStep: () => ResidentStep,
  getFallbackResume: () => ResidentResume | undefined,
  wasmBridge?: WasmSwitchedBridge,
  isWasmPc?: (pc: number) => boolean,
): WasmShardHandlers {
  const stateSlots = Int32Array.from(plan.stateSlots);
  const stateKinds = Uint8Array.from(plan.stateKinds);
  const readLocals = Int32Array.from(plan.readLocalIndices);
  const wasmPcSet = new Set<number>(plan.wasmPcs);
  const shardKey = {};
  const bridgeKey = (F: DirectJitFrame): object => F.resistors ?? shardKey;

  const maxResistorSlot = plan.resistors.reduce((max, r) => Math.max(max, r.slot), -1);
  const resistorSpecs: (WasmResistorEntry | undefined)[] = new Array(maxResistorSlot + 1);
  for (const r of plan.resistors) resistorSpecs[r.slot] = r;

  const dirtyBaseI32 = plan.dirtyBaseOffset >>> 2;
  const dirtyWords = plan.dirtyWords;
  const bsBaseI32 = plan.bsBaseOffset >>> 2;
  const bsWords = plan.bsWords;
  const bmBaseI32 = plan.bmBaseOffset >>> 2;
  const bmWords = plan.bmWords;
  const constMemBaseI32 = plan.constMemBaseOffset >>> 2;
  const constMemLoads = plan.constMemLoads;
  const constMemByMemIdx = new Map<number, number[]>();
  const codeConstMemIndices: number[] = [];
  const mutConstMemIndices: number[] = [];
  for (let i = 0; i < constMemLoads.length; i++) {
    const spec = constMemLoads[i]!;
    const memIdx = spec.memIdx;
    let slots = constMemByMemIdx.get(memIdx);
    if (slots === undefined) {
      slots = [];
      constMemByMemIdx.set(memIdx, slots);
    }
    slots.push(i);
    if (spec.isCode === true) codeConstMemIndices.push(i);
    else mutConstMemIndices.push(i);
  }

  // Partition readLocals by StateValueKind once so loadReadStates runs tight branchless loops.
  const f64S: number[] = [];
  const f64D: number[] = [];
  const u32S: number[] = [];
  const u32D: number[] = [];
  const i32S: number[] = [];
  const i32D: number[] = [];
  const b32S: number[] = [];
  const b32D: number[] = [];
  const boolS: number[] = [];
  const boolD: number[] = [];
  for (let i = 0; i < readLocals.length; i++) {
    const localIdx = readLocals[i]!;
    const slot = stateSlots[localIdx]!;
    const kind = stateKinds[localIdx]!;
    if (kind === STATE_KIND_BOOL) {
      boolS.push(slot);
      boolD.push(STATE_BASE_F64 + localIdx);
    } else if (kind === STATE_KIND_U32) {
      u32S.push(slot);
      u32D.push(STATE_BASE_I32 + (localIdx << 1));
    } else if (kind === STATE_KIND_I32) {
      i32S.push(slot);
      i32D.push(STATE_BASE_I32 + (localIdx << 1));
    } else if (kind === STATE_KIND_BITS32) {
      b32S.push(slot);
      b32D.push(STATE_BASE_I32 + (localIdx << 1));
    } else {
      f64S.push(slot);
      f64D.push(STATE_BASE_F64 + localIdx);
    }
  }
  const readF64Slots = Int32Array.from(f64S);
  const readF64Dests = Int32Array.from(f64D);
  const readU32Slots = Int32Array.from(u32S);
  const readU32Dests = Int32Array.from(u32D);
  const readI32Slots = Int32Array.from(i32S);
  const readI32Dests = Int32Array.from(i32D);
  const readBits32Slots = Int32Array.from(b32S);
  const readBits32Dests = Int32Array.from(b32D);
  const readBoolSlots = Int32Array.from(boolS);
  const readBoolDests = Int32Array.from(boolD);

  interface MutConstGroup {
    readonly memIdx: number;
    readonly maxEnd: number;
    readonly alignedWords: Int32Array;
    readonly alignedDests: Int32Array;
    readonly alignedAllIndices: Int32Array;
    readonly otherIndices: Int32Array;
    lastMem: Uint8Array | undefined;
    lastI32: Int32Array | undefined;
  }
  const mutConstGroupMap = new Map<number, number[]>();
  for (let i = 0; i < mutConstMemIndices.length; i++) {
    const idx = mutConstMemIndices[i]!;
    const memIdx = constMemLoads[idx]!.memIdx;
    let list = mutConstGroupMap.get(memIdx);
    if (list === undefined) {
      list = [];
      mutConstGroupMap.set(memIdx, list);
    }
    list.push(idx);
  }
  const mutConstGroups: MutConstGroup[] = [];
  for (const [memIdx, indices] of mutConstGroupMap) {
    let maxEnd = 0;
    const alignedWords: number[] = [];
    const alignedDests: number[] = [];
    const alignedAllIndices: number[] = [];
    const otherIndices: number[] = [];
    for (let j = 0; j < indices.length; j++) {
      const idx = indices[j]!;
      const spec = constMemLoads[idx]!;
      const end = spec.offset + spec.size;
      if (end > maxEnd) maxEnd = end;
      if (IS_LITTLE_ENDIAN && spec.size === 4 && spec.little && (spec.offset & 3) === 0) {
        alignedWords.push(spec.offset >>> 2);
        alignedDests.push(constMemBaseI32 + idx);
        alignedAllIndices.push(idx);
      } else {
        otherIndices.push(idx);
      }
    }
    mutConstGroups.push({
      memIdx,
      maxEnd,
      alignedWords: Int32Array.from(alignedWords),
      alignedDests: Int32Array.from(alignedDests),
      alignedAllIndices: Int32Array.from(alignedAllIndices),
      otherIndices: Int32Array.from(otherIndices),
      lastMem: undefined,
      lastI32: undefined,
    });
  }

  let activeFrame: RuntimeDirectFrameExt | undefined;
  let loadedCodeConstMemFrame: RuntimeDirectFrameExt | undefined;
  let inUse = false;
  let alreadyCommitted = false;
  let pendingError: unknown;
  let hasPendingError = false;
  let bsNonZero = false;
  let bmNonZero = false;
  const dynIntents: unknown[] = [];
  let dynCombineBuffer: unknown[] = [];
  let memF64 = new Float64Array(0);
  let memI32 = new Int32Array(0);

  const commitDirtyStates = (F: RuntimeDirectFrameExt): void => {
    const S = F.states;
    const SD = F.stateDirty;
    for (let w = 0; w < dirtyWords; w++) {
      let word = memI32[dirtyBaseI32 + w]!;
      if (word === 0) continue;
      memI32[dirtyBaseI32 + w] = 0;
      const baseLocal = w << 5;
      while (word !== 0) {
        const lsb = 31 - Math.clz32(word & -word);
        const localIdx = baseLocal + lsb;
        const slot = stateSlots[localIdx]!;
        const kind = stateKinds[localIdx]!;
        if (kind === STATE_KIND_BOOL) {
          S[slot] = memF64[STATE_BASE_F64 + localIdx]! !== 0;
        } else if (kind === STATE_KIND_U32) {
          S[slot] = memI32[STATE_BASE_I32 + (localIdx << 1)]! >>> 0;
        } else if (kind === STATE_KIND_I32) {
          S[slot] = memI32[STATE_BASE_I32 + (localIdx << 1)]!;
        } else {
          S[slot] = memF64[STATE_BASE_F64 + localIdx]!;
        }
        SD[slot >>> 5]! |= 1 << (slot & 31);
        word &= word - 1;
      }
    }
  };

  const commitSubsetDirtyStates = (
    F: RuntimeDirectFrameExt,
    localIndices: readonly number[],
  ): void => {
    const S = F.states;
    const SD = F.stateDirty;
    for (let i = 0; i < localIndices.length; i++) {
      const localIdx = localIndices[i]!;
      const wOff = dirtyBaseI32 + (localIdx >>> 5);
      const mask = 1 << (localIdx & 31);
      const word = memI32[wOff]!;
      if ((word & mask) === 0) continue;
      memI32[wOff] = word & ~mask;
      const slot = stateSlots[localIdx]!;
      const kind = stateKinds[localIdx]!;
      if (kind === STATE_KIND_BOOL) {
        S[slot] = memF64[STATE_BASE_F64 + localIdx]! !== 0;
      } else if (kind === STATE_KIND_U32) {
        S[slot] = memI32[STATE_BASE_I32 + (localIdx << 1)]! >>> 0;
      } else if (kind === STATE_KIND_I32) {
        S[slot] = memI32[STATE_BASE_I32 + (localIdx << 1)]!;
      } else {
        S[slot] = memF64[STATE_BASE_F64 + localIdx]!;
      }
      SD[slot >>> 5]! |= 1 << (slot & 31);
    }
  };

  const loadReadStates = (F: RuntimeDirectFrameExt): boolean => {
    const S = F.states;
    for (let i = 0; i < readU32Slots.length; i++) {
      const v = S[readU32Slots[i]!];
      if (typeof v !== 'number' || v >>> 0 !== v || (v === 0 && 1 / v < 0)) return false;
      memI32[readU32Dests[i]!] = v | 0;
    }
    for (let i = 0; i < readI32Slots.length; i++) {
      const v = S[readI32Slots[i]!];
      if (typeof v !== 'number' || (v | 0) !== v || (v === 0 && 1 / v < 0)) return false;
      memI32[readI32Dests[i]!] = v | 0;
    }
    for (let i = 0; i < readBits32Slots.length; i++) {
      const v = S[readBits32Slots[i]!];
      if (typeof v !== 'number' || ((v | 0) !== v && v >>> 0 !== v)) return false;
      memI32[readBits32Dests[i]!] = v | 0;
    }
    for (let i = 0; i < readF64Slots.length; i++) {
      const v = S[readF64Slots[i]!];
      if (typeof v !== 'number') return false;
      memF64[readF64Dests[i]!] = v;
    }
    for (let i = 0; i < readBoolSlots.length; i++) {
      const v = S[readBoolSlots[i]!];
      if (typeof v !== 'boolean') return false;
      memF64[readBoolDests[i]!] = v ? 1 : 0;
    }
    return true;
  };

  const loadSubsetStates = (F: RuntimeDirectFrameExt, localIndices: readonly number[]): boolean => {
    const S = F.states;
    for (let i = 0; i < localIndices.length; i++) {
      const localIdx = localIndices[i]!;
      const slot = stateSlots[localIdx]!;
      const v = S[slot];
      const kind = stateKinds[localIdx]!;
      if (kind === STATE_KIND_BOOL) {
        if (typeof v !== 'boolean') return false;
        memF64[STATE_BASE_F64 + localIdx] = v ? 1 : 0;
      } else if (kind === STATE_KIND_U32) {
        if (typeof v !== 'number' || v >>> 0 !== v || (v === 0 && 1 / v < 0)) return false;
        memI32[STATE_BASE_I32 + (localIdx << 1)] = v | 0;
      } else if (kind === STATE_KIND_I32) {
        if (typeof v !== 'number' || (v | 0) !== v || (v === 0 && 1 / v < 0)) return false;
        memI32[STATE_BASE_I32 + (localIdx << 1)] = v | 0;
      } else if (kind === STATE_KIND_BITS32) {
        if (typeof v !== 'number' || ((v | 0) !== v && v >>> 0 !== v)) return false;
        memI32[STATE_BASE_I32 + (localIdx << 1)] = v | 0;
      } else {
        if (typeof v !== 'number') return false;
        memF64[STATE_BASE_F64 + localIdx] = v;
      }
    }
    return true;
  };

  const loadConstMemRange = (F: RuntimeDirectFrameExt, indices: readonly number[]): boolean => {
    const M = F.memories;
    const MV = F.memoryViews;
    for (let k = 0; k < indices.length; k++) {
      const i = indices[k]!;
      const spec = constMemLoads[i]!;
      const memory = M[spec.memIdx];
      if (memory === undefined || spec.offset + spec.size > memory.length) return false;
      if (spec.size === 1) {
        memI32[constMemBaseI32 + i] = memory[spec.offset]!;
      } else {
        const view = MV?.[spec.memIdx];
        memI32[constMemBaseI32 + i] =
          spec.size === 2
            ? view !== undefined
              ? view.getUint16(spec.offset, spec.little)
              : helpers.load16(memory, undefined, spec.offset, spec.little)
            : view !== undefined
              ? view.getUint32(spec.offset, spec.little)
              : helpers.load32(memory, undefined, spec.offset, spec.little);
      }
    }
    return true;
  };

  const loadCodeConstMemIfNeeded = (F: RuntimeDirectFrameExt): boolean => {
    if (codeConstMemIndices.length === 0 || loadedCodeConstMemFrame === F) return true;
    if (!loadConstMemRange(F, codeConstMemIndices)) return false;
    loadedCodeConstMemFrame = F;
    return true;
  };

  const loadMutConstMem = (F: RuntimeDirectFrameExt): boolean => {
    if (mutConstGroups.length === 0) return true;
    const M = F.memories;
    const MV = F.memoryViews;
    for (let g = 0; g < mutConstGroups.length; g++) {
      const group = mutConstGroups[g]!;
      const memory = M[group.memIdx];
      if (memory === undefined || memory.length < group.maxEnd) return false;
      const view = MV?.[group.memIdx];
      const alignedWords = group.alignedWords;
      if (alignedWords.length > 0) {
        if ((memory.byteOffset & 3) === 0) {
          let i32 = group.lastMem === memory ? group.lastI32 : undefined;
          if (i32 === undefined || i32.length << 2 < group.maxEnd) {
            i32 = new Int32Array(memory.buffer, memory.byteOffset, memory.byteLength >>> 2);
            group.lastMem = memory;
            group.lastI32 = i32;
          }
          const alignedDests = group.alignedDests;
          for (let j = 0; j < alignedWords.length; j++) {
            memI32[alignedDests[j]!] = i32[alignedWords[j]!]!;
          }
        } else {
          const allIdx = group.alignedAllIndices;
          for (let j = 0; j < allIdx.length; j++) {
            const i = allIdx[j]!;
            const spec = constMemLoads[i]!;
            memI32[constMemBaseI32 + i] =
              view !== undefined
                ? view.getUint32(spec.offset, true)
                : helpers.load32(memory, undefined, spec.offset, true);
          }
        }
      }
      const other = group.otherIndices;
      for (let j = 0; j < other.length; j++) {
        const i = other[j]!;
        const spec = constMemLoads[i]!;
        if (spec.size === 1) {
          memI32[constMemBaseI32 + i] = memory[spec.offset]!;
        } else {
          memI32[constMemBaseI32 + i] =
            spec.size === 2
              ? view !== undefined
                ? view.getUint16(spec.offset, spec.little)
                : helpers.load16(memory, undefined, spec.offset, spec.little)
              : view !== undefined
                ? view.getUint32(spec.offset, spec.little)
                : helpers.load32(memory, undefined, spec.offset, spec.little);
        }
      }
    }
    return true;
  };

  const loadConstMem = (F: RuntimeDirectFrameExt): boolean =>
    loadCodeConstMemIfNeeded(F) && loadMutConstMem(F);

  const loadConstMemForMemory = (F: RuntimeDirectFrameExt, memIdx: number): boolean => {
    const slots = constMemByMemIdx.get(memIdx);
    if (slots === undefined) return true;
    const memory = F.memories[memIdx];
    if (memory === undefined) {
      loadedCodeConstMemFrame = undefined;
      return false;
    }
    const view = F.memoryViews?.[memIdx];
    for (let i = 0; i < slots.length; i++) {
      const slotIdx = slots[i]!;
      const spec = constMemLoads[slotIdx]!;
      if (spec.offset + spec.size > memory.length) {
        loadedCodeConstMemFrame = undefined;
        return false;
      }
      memI32[constMemBaseI32 + slotIdx] =
        spec.size === 1
          ? memory[spec.offset]!
          : spec.size === 2
            ? view !== undefined
              ? view.getUint16(spec.offset, spec.little)
              : helpers.load16(memory, undefined, spec.offset, spec.little)
            : view !== undefined
              ? view.getUint32(spec.offset, spec.little)
              : helpers.load32(memory, undefined, spec.offset, spec.little);
    }
    return true;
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

  const env = {
    checkPc(pc: number): number {
      return helpers.checkPc(pc);
    },
    checkDuration(dur: number): number {
      return helpers.checkDuration(dur);
    },
    throwTimeRange(): void {
      throw new RangeError('Time out of range');
    },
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
    memLoad(memIdx: number, off: number, size: number, little: number): number {
      try {
        const F = activeFrame!;
        const memory = F.memories[memIdx]!;
        if (off >= 0 && (off | 0) === off && off + size <= memory.length) {
          if (size === 1) return memory[off]!;
          const view = F.memoryViews?.[memIdx];
          if (view !== undefined) {
            return size === 2
              ? view.getUint16(off, little !== 0)
              : view.getUint32(off, little !== 0);
          }
        }
        if (size === 1) return memory[helpers.offset(memory, off)]!;
        const view = F.memoryViews?.[memIdx];
        return size === 2
          ? helpers.load16(memory, view, off, little !== 0)
          : helpers.load32(memory, view, off, little !== 0);
      } catch (err) {
        pendingError = err;
        hasPendingError = true;
        return -1;
      }
    },
    memStore(memIdx: number, off: number, val: number, size: number, little: number): number {
      try {
        const F = activeFrame!;
        const memory = F.memories[memIdx]!;
        const view = F.memoryViews?.[memIdx];
        if (off >= 0 && (off | 0) === off && off + size <= memory.length && val >>> 0 === val) {
          if (size === 1) {
            memory[off] = val & 0xff;
          } else if (view !== undefined) {
            if (size === 2) view.setUint16(off, val, little !== 0);
            else view.setUint32(off, val, little !== 0);
          } else if (size === 2) {
            helpers.store16(memory, undefined, off, val, little !== 0);
          } else {
            helpers.store32(memory, undefined, off, val, little !== 0);
          }
        } else if (size === 1) {
          memory[helpers.offset(memory, off)] = helpers.byte(val);
        } else {
          if (size === 2) helpers.store16(memory, view, off, val, little !== 0);
          else helpers.store32(memory, view, off, val, little !== 0);
        }
        F.memoryDirty[memIdx >>> 5]! |= 1 << (memIdx & 31);
        if (constMemByMemIdx.has(memIdx)) loadConstMemForMemory(F, memIdx);
        const BM = F.blockedMemories;
        return BM !== undefined && (BM[memIdx >>> 5]! & (1 << (memIdx & 31))) !== 0 ? 1 : 0;
      } catch (err) {
        pendingError = err;
        hasPendingError = true;
        return -1;
      }
    },
    writeCode(memIdx: number, kindIdx: number, off: number, val: number): number {
      const F = activeFrame!;
      wasmBridge?.flushOut(F, true);
      F.time = memF64[HEADER_TIME_F64]!;
      applyHeaderFlagsToFrame(F, memI32[HEADER_FLAGS_I32]!);
      F.writeCode!(memIdx, CODE_STORE_KINDS[kindIdx]!, off, val);
      if (constMemByMemIdx.has(memIdx)) loadConstMemForMemory(F, memIdx);
      const bridgeOn = wasmBridge !== undefined && wasmBridge.syncIn(F, bridgeKey(F));
      const flags = packFlags(F) | (bridgeOn ? FLAG_HAS_WASM_BRIDGE : 0);
      memF64[HEADER_TIME_F64] = F.time;
      memI32[HEADER_FLAGS_I32] = flags;
      return flags;
    },
    writePinWasm: wasmBridge ? wasmBridge.writePinWasm : () => 2,
    writePinFast(pinIdx: number, handle: number, singleWrite: number, time: number): number {
      try {
        const F = activeFrame!;
        wasmBridge?.flushOut(F, handle < 0);
        const val =
          handle > 0
            ? (F.resistors![handle - 1] ?? initResistor(F, handle - 1))
            : handle === 0
              ? EMPTY_INTENT
              : dynIntents[-handle - 1];
        const P = F.pins!;
        if (P[pinIdx]!.intent !== val || F.customWriteIntent) {
          F.time = time;
          F.writePinIntent!(pinIdx, val, undefined, singleWrite !== 0);
          if (F.customWriteIntent && constMemLoads.length > 0) loadConstMem(F);
        }
        if (!F.customWriteIntent && handle >= 0) {
          wasmBridge?.learnPinHandle(pinIdx, handle, val, bridgeKey(F));
        }
        const bridgeOn = wasmBridge !== undefined && wasmBridge.syncIn(F, bridgeKey(F));
        return (
          (F.publishPending ? FLAG_PUBLISH_PENDING : 0) |
          (F.fusedPending ? FLAG_FUSED_PENDING : 0) |
          (bridgeOn ? FLAG_HAS_WASM_BRIDGE : 0)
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
      const val = resolveIntent(F, handle);
      if (defer !== 0) {
        F.time = time;
        F.writePinIntent!(pinIdx, val, true, false);
      } else if (isDead !== 0 && !F.customWriteIntent) {
        F.pins![pinIdx]!.intent = val;
      } else {
        const P = F.pins!;
        if (P[pinIdx]!.intent !== val || F.customWriteIntent) {
          F.time = time;
          F.writePinIntent!(pinIdx, val, undefined, singleWrite !== 0);
        }
      }
      if (F.customWriteIntent && constMemLoads.length > 0) loadConstMem(F);
      const bridgeOn = wasmBridge !== undefined && wasmBridge.syncIn(F, bridgeKey(F));
      return (
        (F.publishPending ? FLAG_PUBLISH_PENDING : 0) |
        (F.fusedPending ? FLAG_FUSED_PENDING : 0) |
        (bridgeOn ? FLAG_HAS_WASM_BRIDGE : 0)
      );
    },
    writeHostPin(pinNameIdx: number, handle: number, time: number): number {
      const F = activeFrame!;
      wasmBridge?.flushOut(F, true);
      F.time = time;
      const val = resolveIntent(F, handle);
      F.host!.intent(plan.hostPinNames[pinNameIdx]!, val);
      if (constMemLoads.length > 0) loadConstMem(F);
      const bridgeOn = wasmBridge !== undefined && wasmBridge.syncIn(F, bridgeKey(F));
      return (F.publishPending ? FLAG_PUBLISH_PENDING : 0) | (bridgeOn ? FLAG_HAS_WASM_BRIDGE : 0);
    },
    hostAssert(msgIdx: number, time: number): void {
      const F = activeFrame!;
      wasmBridge?.flushOut(F, true);
      F.time = time;
      applyHeaderFlagsToFrame(F, memI32[HEADER_FLAGS_I32]!);
      F.host!.assert(false, msgIdx >= 0 ? plan.messages[msgIdx] : undefined);
      if (constMemLoads.length > 0) loadConstMem(F);
      const bridgeOn = wasmBridge !== undefined && wasmBridge.syncIn(F, bridgeKey(F));
      memF64[HEADER_TIME_F64] = F.time;
      memI32[HEADER_FLAGS_I32] = packFlags(F) | (bridgeOn ? FLAG_HAS_WASM_BRIDGE : 0);
    },
    settleFusedWasm: wasmBridge ? wasmBridge.settleFusedWasm : () => 1,
    settleFusedFast(time: number, stopAfter: number): number {
      try {
        const F = activeFrame!;
        wasmBridge?.flushOut(F, true);
        F.time = time;
        F.fusedPending = true;
        F.publishPending = false;
        F.stopAfterInstruction = stopAfter !== 0;
        const ok = F.settleFused?.(time) === true;
        if (ok) {
          if (constMemLoads.length > 0) loadConstMem(F);
        } else {
          F.publishPending = true;
        }
        const bridgeOn = ok && wasmBridge !== undefined && wasmBridge.syncIn(F, bridgeKey(F));
        return packFlags(F) | (bridgeOn ? FLAG_HAS_WASM_BRIDGE : 0);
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
      applyHeaderFlagsToFrame(F, memI32[HEADER_FLAGS_I32]!);
      F.time = time;
      if (!F.settleFused?.(time)) F.publishPending = true;
      syncBarriers(F);
      memF64[HEADER_TIME_F64] = F.time;
      const bridgeOn = wasmBridge !== undefined && wasmBridge.syncIn(F, bridgeKey(F));
      const flags = packFlags(F) | (bridgeOn ? FLAG_HAS_WASM_BRIDGE : 0);
      memI32[HEADER_FLAGS_I32] = flags;
      if (!loadReadStates(F) || !loadConstMem(F)) {
        alreadyCommitted = true;
        return -1;
      }
      return flags;
    },
    finishCheckpoint(deadline: number, emptySuffix: number): number {
      const F = activeFrame!;
      wasmBridge?.flushOut(F);
      commitDirtyStates(F);
      applyHeaderFlagsToFrame(F, memI32[HEADER_FLAGS_I32]!);
      F.time = memF64[HEADER_TIME_F64]!;
      const ok = F.finishCheckpoint?.(deadline, emptySuffix !== 0) === true;
      syncBarriers(F);
      memF64[HEADER_TIME_F64] = F.time;
      if (!ok) {
        memI32[HEADER_FLAGS_I32] = packFlags(F);
        alreadyCommitted = true;
        return 0;
      }
      const bridgeOn = wasmBridge !== undefined && wasmBridge.syncIn(F, bridgeKey(F));
      memI32[HEADER_FLAGS_I32] = packFlags(F) | (bridgeOn ? FLAG_HAS_WASM_BRIDGE : 0);
      if (!loadReadStates(F) || !loadConstMem(F)) {
        alreadyCommitted = true;
        return -1;
      }
      return 1;
    },
    pauseInline(deadline: number, resumeId: number, positive: number): number {
      const F = activeFrame!;
      applyHeaderFlagsToFrame(F, memI32[HEADER_FLAGS_I32]!);
      wasmBridge?.flushOut(F);
      commitDirtyStates(F);
      F.time = memF64[HEADER_TIME_F64]!;
      F.due = memF64[HEADER_DUE_F64]!;
      const paused = helpers.pauseInline(F, deadline, resumeId, positive !== 0);
      if (paused !== undefined) {
        alreadyCommitted = true;
        return paused === 'deadline' ? STATUS_DEADLINE : STATUS_INVALIDATED;
      }
      syncBarriers(F);
      memF64[HEADER_TIME_F64] = F.time;
      const bridgeOn = wasmBridge !== undefined && wasmBridge.syncIn(F, bridgeKey(F));
      memI32[HEADER_FLAGS_I32] = packFlags(F) | (bridgeOn ? FLAG_HAS_WASM_BRIDGE : 0);
      if (!loadReadStates(F) || !loadConstMem(F)) {
        alreadyCommitted = true;
        return STATUS_RELOAD_FALLBACK;
      }
      return 0;
    },
    resistorDyn(pinNameIdx: number, resistance: number, time: number): number {
      const F = activeFrame!;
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
      if (meta.callsHost) {
        wasmBridge?.flushOut(F, true);
        commitDirtyStates(F);
        F.time = memF64[HEADER_TIME_F64]!;
      } else {
        commitSubsetDirtyStates(F, meta.touchedLocalIndices);
        if (meta.usesTime) F.time = memF64[HEADER_TIME_F64]!;
      }
      const fn = meta.run as (...args: unknown[]) => unknown;
      let raw: unknown;
      const pk = meta.paramKinds;
      try {
        if (argc === 0) {
          raw = fn(F);
        } else if (argc === 1) {
          raw = fn(F, pk[0] === STATE_KIND_BOOL ? a0 !== 0 : a0);
        } else if (argc === 2) {
          raw = fn(
            F,
            pk[0] === STATE_KIND_BOOL ? a0 !== 0 : a0,
            pk[1] === STATE_KIND_BOOL ? a1 !== 0 : a1,
          );
        } else if (argc === 3) {
          raw = fn(
            F,
            pk[0] === STATE_KIND_BOOL ? a0 !== 0 : a0,
            pk[1] === STATE_KIND_BOOL ? a1 !== 0 : a1,
            pk[2] === STATE_KIND_BOOL ? a2 !== 0 : a2,
          );
        } else {
          raw = fn(
            F,
            pk[0] === STATE_KIND_BOOL ? a0 !== 0 : a0,
            pk[1] === STATE_KIND_BOOL ? a1 !== 0 : a1,
            pk[2] === STATE_KIND_BOOL ? a2 !== 0 : a2,
            pk[3] === STATE_KIND_BOOL ? a3 !== 0 : a3,
          );
        }
      } catch (err) {
        if (meta.callsHost) throw err;
        pendingError = err;
        hasPendingError = true;
        memI32[HEADER_STATUS_I32] = STATUS_RELOAD_FALLBACK;
        return 0;
      }
      if (meta.callsHost) {
        memF64[HEADER_TIME_F64] = F.time;
        syncBarriers(F);
        const bridgeOn = wasmBridge !== undefined && wasmBridge.syncIn(F, bridgeKey(F));
        memI32[HEADER_FLAGS_I32] = packFlags(F) | (bridgeOn ? FLAG_HAS_WASM_BRIDGE : 0);
        if (!loadReadStates(F) || !loadConstMem(F)) {
          alreadyCommitted = true;
          memI32[HEADER_STATUS_I32] = STATUS_RELOAD_FALLBACK;
          return 0;
        }
      } else {
        memI32[HEADER_FLAGS_I32] =
          packFlags(F) | (memI32[HEADER_FLAGS_I32]! & FLAG_HAS_WASM_BRIDGE);
        for (let i = 0; i < meta.writtenMemIndices.length; i++) {
          const memIdx = meta.writtenMemIndices[i]!;
          if (constMemByMemIdx.has(memIdx)) loadConstMemForMemory(F, memIdx);
        }
        if (meta.touchedLocalIndices.length > 0 && !loadSubsetStates(F, meta.touchedLocalIndices)) {
          memI32[HEADER_STATUS_I32] = STATUS_RELOAD_FALLBACK;
          return 0;
        }
      }
      if (meta.returnKind === undefined) return 0;
      if (meta.returnKind === STATE_KIND_BOOL) return raw ? 1 : 0;
      return typeof raw === 'number' ? raw : 0;
    },
  };

  const wasmApi = getWasmHostApi()!;
  const instance = new wasmApi.Instance(module, { env });
  const memory = instance.exports.memory as WasmMemoryHandle;
  const wasmStep = instance.exports.step as (pc: number, deadline: number) => void;
  memF64 = new Float64Array(memory.buffer);
  memI32 = new Int32Array(memory.buffer);

  const step: ResidentStep = (rawFrame, deadline, pc, C) => {
    const F = rawFrame as RuntimeDirectFrameExt;
    if (!wasmPcSet.has(pc) || inUse || !loadReadStates(F) || !loadConstMem(F)) {
      wasmBridge?.flushOut(F, true);
      return getFallbackStep()(F, deadline, pc, C);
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
    } else memI32.fill(0, dirtyBaseI32, dirtyBaseI32 + dirtyWords);
    syncBarriers(F);
    memF64[HEADER_TIME_F64] = F.time;
    const initialBridgeOn = wasmBridge !== undefined && wasmBridge.syncIn(F, bridgeKey(F));
    memI32[HEADER_FLAGS_I32] = packFlags(F) | (initialBridgeOn ? FLAG_HAS_WASM_BRIDGE : 0);
    memI32[HEADER_STATUS_I32] = STATUS_PC;

    let status = STATUS_FALLBACK;
    let threw = false;
    let deferBridgeFlush = false;
    try {
      wasmStep(pc, deadline);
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
      const exitFlags = memI32[HEADER_FLAGS_I32]!;
      deferBridgeFlush =
        wasmBridge !== undefined &&
        status === STATUS_PC &&
        isWasmPc !== undefined &&
        (exitFlags & (FLAG_PUBLISH_PENDING | FLAG_FUSED_PENDING | FLAG_STOP_AFTER)) === 0 &&
        memF64[HEADER_TIME_F64]! < deadline &&
        isWasmPc(memF64[HEADER_RET_PC_F64]!);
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
      if (!deferBridgeFlush) {
        wasmBridge?.flushOut(
          F,
          threw ||
            status === STATUS_PC ||
            status === STATUS_FALLBACK ||
            status === STATUS_RELOAD_FALLBACK,
        );
      }
      hasPendingError = false;
      pendingError = undefined;
      dynIntents.length = 0;
      activeFrame = undefined;
      inUse = false;
    }

    switch (status) {
      case STATUS_PC:
        return memF64[HEADER_RET_PC_F64]!;
      case STATUS_DEADLINE:
        return 'deadline' satisfies DirectJitReason;
      case STATUS_FALLBACK:
        return 'fallback' satisfies DirectJitReason;
      case STATUS_STOPPED:
        return 'stopped' satisfies DirectJitReason;
      case STATUS_INVALIDATED:
        return 'invalidated' satisfies DirectJitReason;
      case STATUS_RELOAD_FALLBACK:
        wasmBridge?.flushOut(F, true);
        return getFallbackStep()(F, deadline, F.states[plan.pcIndex] as number, C);
      default:
        throw new TypeError(`Unknown Wasm shard status: ${status}`);
    }
  };

  let resume: ResidentResume | undefined;
  if (plan.resumableSuffixFree && plan.resumeEntries.length > 0) {
    const resumeMap = new Map(plan.resumeEntries);
    const pcIndex = plan.pcIndex;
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
    // Mixed suffix-bearing resume falls back lazily to JS resumeShard.
    resume = (F, resumeId, C) => {
      const fn = getFallbackResume();
      if (fn === undefined) throw new TypeError('Unknown direct JIT continuation');
      return fn(F, resumeId, C);
    };
  }

  return { step, resume };
}
