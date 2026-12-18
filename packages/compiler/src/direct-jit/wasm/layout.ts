import type { DirectJitBinding } from '../../types.js';

/**
 * Shared ABI constants and session memory layout between Wasm shards, helpers, and runtime trampoline.
 */

export const HEADER_TIME_OFFSET = 0; // f64
export const HEADER_DUE_OFFSET = 8; // f64
export const HEADER_RET_PC_OFFSET = 16; // f64
export const HEADER_STATUS_OFFSET = 24; // i32
export const HEADER_FLAGS_OFFSET = 28; // i32
export const HEADER_MEM_ANY_DIRTY_OFFSET = 32; // i32
export const HEADER_LAST_SHARD_OFFSET = 36; // i32
export const STATE_BASE_OFFSET = 64; // f64[stateCount]

export const STATUS_PC = 0;
export const STATUS_DEADLINE = 1;
export const STATUS_FALLBACK = 2;
export const STATUS_STOPPED = 3;
export const STATUS_INVALIDATED = 4;
export const STATUS_RELOAD_FALLBACK = 5;
export const STATUS_ERROR = 6;

export const FLAG_PUBLISH_PENDING = 1 << 0;
export const FLAG_FUSED_PENDING = 1 << 1;
export const FLAG_STOP_AFTER = 1 << 2;
export const FLAG_CUSTOM_WRITE_INTENT = 1 << 3;
export const FLAG_HAS_WASM_BRIDGE = 1 << 4;
export const FLAG_MIRRORS_VALID = 1 << 5;

export const STATE_TAG_INVALID = 0;
export const STATE_TAG_NUMBER = 1;
export const STATE_TAG_BOOL = 2;

export const STATE_KIND_NUMBER = 1;
export const STATE_KIND_BOOL = 2;
export const STATE_KIND_U32 = 3;
export const STATE_KIND_I32 = 4;
export const STATE_KIND_BITS32 = 5;

export const WASM_DISPATCH_CACHE_ENTRIES = 2048;
export const WASM_DISPATCH_CACHE_MASK = WASM_DISPATCH_CACHE_ENTRIES - 1;
export const WASM_MAX_TABLE_SLOTS = 4096;
export const WASM_SESSION_MAX_MIRROR_BYTES = 512 * 1024;
export const SHARD_FLAG_EDGE_TRACK = 1 << 0;
export const SHARD_FLAG_HAS_TRACE = 1 << 1;
export const WASM_TRACE_MASK_WORDS = 4;

export type StateValueKind =
  | typeof STATE_KIND_NUMBER
  | typeof STATE_KIND_BOOL
  | typeof STATE_KIND_U32
  | typeof STATE_KIND_I32
  | typeof STATE_KIND_BITS32;

export interface WasmResistorEntry {
  readonly slot: number;
  readonly pin: string;
  readonly resistance: number;
}

export interface WasmHelperMeta {
  readonly run: unknown;
  readonly paramKinds: readonly StateValueKind[];
  readonly returnKind: StateValueKind | undefined;
  readonly callsHost: boolean;
  readonly usesTime: boolean;
  readonly touchedLocalIndices: readonly number[];
  readonly writtenLocalIndices: readonly number[];
  readonly touchedStateSlots: readonly number[];
  readonly writtenMemIndices: readonly number[];
  readonly nativeImportName?: string;
}

export interface WasmResumeEntryMeta {
  readonly stop: boolean;
}

export interface WasmSessionMemoryLayout {
  readonly stateCount: number;
  readonly memCount: number;
  readonly stateTagsOffset: number;
  readonly dirtyBaseOffset: number;
  readonly dirtyWords: number;
  readonly bsBaseOffset: number;
  readonly bsWords: number;
  readonly bmBaseOffset: number;
  readonly bmWords: number;
  readonly memDirtyBaseOffset: number;
  readonly shardFlagsOffset: number;
  readonly traceMaskBaseOffset: number;
  readonly dispatchCacheOffset: number;
  readonly memMetaBaseOffset: number;
  readonly memDataOffsets: readonly number[];
  readonly memLengths: readonly number[];
  readonly mirroredMemIndices: readonly number[];
  readonly codeMemFlags: readonly boolean[];
  readonly totalBytes: number;
  readonly memoryPages: number;
}

/** Deterministic shared linear memory map keyed solely by `DirectJitBinding` layout. */
export function computeWasmSessionLayout(binding: DirectJitBinding): WasmSessionMemoryLayout {
  let maxStateIndex = binding.pc.index;
  for (const idx of binding.states.values()) {
    if (idx > maxStateIndex) maxStateIndex = idx;
  }
  const stateCount = Math.max(1, maxStateIndex + 1);

  let maxMemIndex = -1;
  for (const idx of binding.memories.values()) {
    if (idx > maxMemIndex) maxMemIndex = idx;
  }
  const memCount = Math.max(0, maxMemIndex + 1);
  const memNames: (string | undefined)[] = new Array(memCount);
  for (const [name, idx] of binding.memories) {
    if (idx >= 0) memNames[idx] = name;
  }

  const stateTagsOffset = STATE_BASE_OFFSET + stateCount * 8;
  const dirtyBaseOffset = stateTagsOffset + ((stateCount + 3) & ~3);
  const dirtyWords = Math.max(1, Math.ceil(stateCount / 32));
  const bsWords = dirtyWords;
  const bsBaseOffset = dirtyBaseOffset + dirtyWords * 4;
  const bmWords = Math.max(1, Math.ceil(Math.max(1, memCount) / 32));
  const bmBaseOffset = bsBaseOffset + bsWords * 4;
  const memDirtyBaseOffset = bmBaseOffset + bmWords * 4;
  const shardFlagsOffset = memDirtyBaseOffset + bmWords * 4;
  const traceMaskBaseOffset = (shardFlagsOffset + WASM_MAX_TABLE_SLOTS + 3) & ~3;
  const dispatchCacheOffset =
    (traceMaskBaseOffset + WASM_MAX_TABLE_SLOTS * WASM_TRACE_MASK_WORDS * 4 + 7) & ~7;
  const memMetaBaseOffset = dispatchCacheOffset + WASM_DISPATCH_CACHE_ENTRIES * 16;

  let cursor = memMetaBaseOffset + memCount * 16;
  let mirroredBytes = 0;
  const memDataOffsets = new Array<number>(memCount).fill(-1);
  const memLengths = new Array<number>(memCount).fill(0);
  const mirroredMemIndices: number[] = [];
  const codeMemFlags = new Array<boolean>(memCount).fill(false);

  for (let memIdx = 0; memIdx < memCount; memIdx++) {
    const name = memNames[memIdx];
    const isCode = name !== undefined && binding.codeMemories?.has(name) === true;
    codeMemFlags[memIdx] = isCode;
    const len = name !== undefined ? binding.memoryLengths?.get(name) : undefined;
    if (typeof len === 'number' && Number.isSafeInteger(len) && len > 0) {
      const aligned = (len + 7) & ~7;
      if (mirroredBytes + aligned <= WASM_SESSION_MAX_MIRROR_BYTES) {
        memDataOffsets[memIdx] = cursor;
        memLengths[memIdx] = len;
        mirroredMemIndices.push(memIdx);
        cursor += aligned;
        mirroredBytes += aligned;
      }
    }
  }

  const totalBytes = cursor;
  const memoryPages = Math.max(1, Math.ceil(totalBytes / 65536));

  return {
    stateCount,
    memCount,
    stateTagsOffset,
    dirtyBaseOffset,
    dirtyWords,
    bsBaseOffset,
    bsWords,
    bmBaseOffset,
    bmWords,
    memDirtyBaseOffset,
    shardFlagsOffset,
    traceMaskBaseOffset,
    dispatchCacheOffset,
    memMetaBaseOffset,
    memDataOffsets,
    memLengths,
    mirroredMemIndices,
    codeMemFlags,
    totalBytes,
    memoryPages,
  };
}

export interface WasmMemoryHandle {
  readonly buffer: ArrayBuffer;
}

export interface WasmTableHandle {
  readonly length: number;
  grow(delta: number): number;
  set(index: number, value: unknown): void;
}

export interface WasmModuleHandle {
  readonly __wasmModuleBrand?: never;
}

export interface WasmInstanceHandle {
  readonly exports: Record<string, unknown>;
}

export type WasmImportValue =
  WasmMemoryHandle | WasmTableHandle | ((...args: number[]) => number | void);

export interface WasmHostApi {
  readonly Module: new (bytes: Uint8Array) => WasmModuleHandle;
  readonly compile?: ((bytes: Uint8Array) => Promise<WasmModuleHandle>) | undefined;
  readonly Memory: new (descriptor: { initial: number }) => WasmMemoryHandle;
  readonly Table: new (descriptor: { initial: number; element: 'anyfunc' }) => WasmTableHandle;
  readonly Instance: new (
    module: WasmModuleHandle,
    imports?: Record<string, Record<string, WasmImportValue>>,
  ) => WasmInstanceHandle;
}

export function getWasmHostApi(): WasmHostApi | undefined {
  const api = (globalThis as { readonly WebAssembly?: WasmHostApi }).WebAssembly;
  if (
    api !== undefined &&
    typeof api.Module === 'function' &&
    typeof api.Memory === 'function' &&
    typeof api.Table === 'function' &&
    typeof api.Instance === 'function'
  ) {
    return api;
  }
  return undefined;
}

const simdSupportCache = new WeakMap<object, boolean>();
const tailCallSupportCache = new WeakMap<object, boolean>();

const WASM_SIMD_PROBE = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7f, 0x03,
  0x02, 0x01, 0x00, 0x0a, 0x19, 0x01, 0x17, 0x00, 0xfd, 0x0c, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xfd, 0x1b, 0x00, 0x0b,
]);

const WASM_TAIL_CALL_PROBE = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7f, 0x03,
  0x03, 0x02, 0x00, 0x00, 0x04, 0x04, 0x01, 0x70, 0x00, 0x01, 0x09, 0x07, 0x01, 0x00, 0x41, 0x00,
  0x0b, 0x01, 0x00, 0x0a, 0x0e, 0x02, 0x04, 0x00, 0x41, 0x01, 0x0b, 0x07, 0x00, 0x41, 0x00, 0x13,
  0x00, 0x00, 0x0b,
]);

/** Returns true when the current WebAssembly engine supports fixed-width 128-bit SIMD (`v128`). */
export function detectWasmSimdSupport(): boolean {
  const api = getWasmHostApi();
  if (api === undefined) return false;
  const cached = simdSupportCache.get(api.Module);
  if (cached !== undefined) return cached;
  let supported: boolean;
  try {
    new api.Module(WASM_SIMD_PROBE);
    supported = true;
  } catch {
    supported = false;
  }
  simdSupportCache.set(api.Module, supported);
  return supported;
}

/** Returns true when the current WebAssembly engine supports tail calls (`return_call_indirect`). */
export function detectWasmTailCallSupport(): boolean {
  const api = getWasmHostApi();
  if (api === undefined) return false;
  const cached = tailCallSupportCache.get(api.Module);
  if (cached !== undefined) return cached;
  let supported: boolean;
  try {
    new api.Module(WASM_TAIL_CALL_PROBE);
    supported = true;
  } catch {
    supported = false;
  }
  tailCallSupportCache.set(api.Module, supported);
  return supported;
}

export interface WasmShardPlan {
  readonly wasmPcs: readonly number[];
  readonly allEntriesCovered: boolean;
  readonly pcIndex: number;
  readonly sessionLayout: WasmSessionMemoryLayout;
  readonly stateSlots: readonly number[];
  readonly stateKinds: readonly StateValueKind[];
  readonly readLocalIndices: readonly number[];
  readonly hostPinNames: readonly string[];
  readonly resistors: readonly WasmResistorEntry[];
  readonly helpers: readonly WasmHelperMeta[];
  readonly nativeHelperNames: readonly string[];
  readonly messages: readonly string[];
  readonly resumableSuffixFree: boolean;
  readonly resumeEntries: readonly (readonly [number, WasmResumeEntryMeta])[];
  readonly wasmBytes: number;
}
