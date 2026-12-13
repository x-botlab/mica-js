import { getWasmHostApi, type WasmMemoryHandle } from '../wasm/layout.js';
import {
  CORE_CTX_STRIDE,
  CORE_DISPATCH_CACHE_OFFSET,
  CORE_SINGLE_STEP_CACHE_OFFSET,
  CORE_TRAP_MEMORY_OFFSET,
  DISPATCH_CACHE_BYTE_SIZE,
  DISPATCH_CACHE_ENTRIES,
  DISPATCH_CACHE_ENTRY_BYTES,
  HEADER_BYTE_SIZE,
  HEADER_DEADLINE_PS_OFFSET,
  HEADER_EXIT_CORE_OFFSET,
  HEADER_EXIT_PC_OFFSET,
  HEADER_EXIT_REASON_OFFSET,
  HEADER_LAST_CORE_OFFSET,
  HEADER_NEXT_EVENT_PS_OFFSET,
  HEADER_QUANTUM_PS_OFFSET,
  PAGE_SHIFT,
  PAGE_SIZE,
  PAGE_TAG_RO_FLASH,
  PAGE_TAG_RW_RAM,
  SINGLE_STEP_CACHE_BYTE_SIZE,
  SINGLE_STEP_CACHE_ENTRIES,
  type WasmBlockMemoryLayout,
  type WasmBlockMemoryRegionLayout,
  type WasmBlockMemorySpec,
  type WasmBlockStateKind,
  type WasmBlockStateSlot,
  type WasmBlockStateSpec,
} from './abi.js';

const WASM_PAGE_BYTES = 65536;

function alignUp(value: number, align: number): number {
  const mask = align - 1;
  return (value + mask) & ~mask;
}

function defaultMemoryTag(name: string): number {
  const lower = name.toLowerCase();
  if (lower.includes('flash') || lower.includes('rom')) {
    return PAGE_TAG_RO_FLASH;
  }
  return PAGE_TAG_RW_RAM;
}

export interface ComputeWasmBlockLayoutInput {
  readonly coreCount?: number;
  readonly states: readonly WasmBlockStateSpec[];
  readonly memories: readonly WasmBlockMemorySpec[];
}

/**
 * Computes aligned byte offsets inside a single shared `WebAssembly.Memory` for `wasm-bb`.
 * Contains no 512 KB mirror limit and keeps every section 64-byte aligned.
 */
export function computeWasmBlockMemoryLayout(
  input: ComputeWasmBlockLayoutInput,
): WasmBlockMemoryLayout {
  const coreCount = Math.max(1, input.coreCount ?? 1);
  const headerOffset = 0;
  const coreContextsOffset = alignUp(HEADER_BYTE_SIZE, 64);
  const dispatchCachesOffset = alignUp(coreContextsOffset + coreCount * CORE_CTX_STRIDE, 64);
  const singleStepCachesOffset = alignUp(
    dispatchCachesOffset + coreCount * DISPATCH_CACHE_BYTE_SIZE,
    64,
  );
  const typedStatesOffset = alignUp(
    singleStepCachesOffset + coreCount * SINGLE_STEP_CACHE_BYTE_SIZE,
    64,
  );

  // Place 8-byte f64 slots before 4-byte slots so every typed view access stays aligned.
  const f64States: WasmBlockStateSpec[] = [];
  const wordStates: WasmBlockStateSpec[] = [];
  for (const state of input.states) {
    if (state.kind === 'f64') f64States.push(state);
    else wordStates.push(state);
  }

  const states: WasmBlockStateSlot[] = [];
  const stateByName = new Map<string, WasmBlockStateSlot>();
  let stateCursor = typedStatesOffset;

  for (const state of f64States) {
    stateCursor = alignUp(stateCursor, 8);
    const slot: WasmBlockStateSlot = {
      name: state.name,
      kind: state.kind,
      offset: stateCursor,
      byteSize: 8,
    };
    states.push(slot);
    stateByName.set(slot.name, slot);
    stateCursor += 8;
  }

  for (const state of wordStates) {
    stateCursor = alignUp(stateCursor, 4);
    const slot: WasmBlockStateSlot = {
      name: state.name,
      kind: state.kind,
      offset: stateCursor,
      byteSize: 4,
    };
    states.push(slot);
    stateByName.set(slot.name, slot);
    stateCursor += 4;
  }

  const typedStatesByteLength = stateCursor - typedStatesOffset;
  const pageTableOffset = alignUp(stateCursor, 64);
  let pageTableCursor = pageTableOffset;

  const pageMeta: {
    name: string;
    byteLength: number;
    pageTableOffset: number;
    pageCount: number;
    initialTag: number;
  }[] = [];

  for (const mem of input.memories) {
    const byteLength = Math.max(0, Math.trunc(mem.byteLength));
    const pageCount = Math.max(1, Math.ceil(byteLength / PAGE_SIZE));
    pageMeta.push({
      name: mem.name,
      byteLength,
      pageTableOffset: pageTableCursor,
      pageCount,
      initialTag: mem.initialTag ?? defaultMemoryTag(mem.name),
    });
    pageTableCursor += pageCount;
  }

  const pageTableByteLength = pageTableCursor - pageTableOffset;
  const guestMemoriesOffset = alignUp(pageTableCursor, 64);
  let memCursor = guestMemoriesOffset;

  const memories: WasmBlockMemoryRegionLayout[] = [];
  const memoryByName = new Map<string, WasmBlockMemoryRegionLayout>();

  for (const meta of pageMeta) {
    memCursor = alignUp(memCursor, 64);
    const region: WasmBlockMemoryRegionLayout = {
      index: memories.length,
      name: meta.name,
      byteLength: meta.byteLength,
      dataOffset: memCursor,
      pageTableOffset: meta.pageTableOffset,
      pageCount: meta.pageCount,
      initialTag: meta.initialTag,
    };
    memories.push(region);
    memoryByName.set(region.name, region);
    memCursor += meta.byteLength;
  }

  const guestMemoriesByteLength = memCursor - guestMemoriesOffset;
  const totalBytes = alignUp(memCursor, 64);
  const wasmPages = Math.max(1, Math.ceil(totalBytes / WASM_PAGE_BYTES));

  return {
    coreCount,
    headerOffset,
    coreContextsOffset,
    dispatchCachesOffset,
    singleStepCachesOffset,
    typedStatesOffset,
    typedStatesByteLength,
    pageTableOffset,
    pageTableByteLength,
    guestMemoriesOffset,
    guestMemoriesByteLength,
    totalBytes,
    wasmPages,
    states,
    stateByName,
    memories,
    memoryByName,
  };
}

export interface WasmBlockMemoryBacking {
  readonly layout: WasmBlockMemoryLayout;
  readonly memory: WasmMemoryHandle;
  readonly bytes: Uint8Array;
  readonly view: DataView;
  readonly i32: Int32Array;
  readonly u32: Uint32Array;
  readonly f64: Float64Array;
  readonly guestMemories: ReadonlyMap<string, Uint8Array>;
  coreContextOffset(coreIndex: number): number;
  setHeaderDeadlinePs(value: bigint): void;
  getHeaderDeadlinePs(): bigint;
  setHeaderNextEventPs(value: bigint): void;
  getHeaderNextEventPs(): bigint;
  setHeaderQuantumPs(value: bigint): void;
  getHeaderQuantumPs(): bigint;
  getHeaderExitReason(): number;
  getHeaderExitCore(): number;
  getHeaderExitPc(): number;
  getHeaderLastCore(): number;
  setHeaderLastCore(value: number): void;
  readState(name: string): number | boolean;
  writeState(name: string, value: number | boolean): void;
  reclassifyStates(kinds: ReadonlyMap<string, WasmBlockStateKind>): void;
  setPageTag(memoryName: string, offset: number, byteLength: number, tag: number): void;
  getPageTag(memoryName: string, offset: number): number;
  resetDispatchCache(coreIndex?: number): void;
}

/**
 * Allocates a shared `WebAssembly.Memory` for `layout` and builds zero-copy guest slices,
 * page tables, and dispatch caches.
 */
export function createWasmBlockMemoryBacking(
  layout: WasmBlockMemoryLayout,
): WasmBlockMemoryBacking {
  const wasmApi = getWasmHostApi();
  if (!wasmApi) {
    throw new Error('WebAssembly runtime is unavailable in this environment');
  }
  const memory = new wasmApi.Memory({ initial: layout.wasmPages });
  const buffer = memory.buffer;
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const i32 = new Int32Array(buffer);
  const u32 = new Uint32Array(buffer);
  const f64 = new Float64Array(buffer);

  const guestMemories = new Map<string, Uint8Array>();
  for (const region of layout.memories) {
    guestMemories.set(
      region.name,
      bytes.subarray(region.dataOffset, region.dataOffset + region.byteLength),
    );
    bytes.fill(
      region.initialTag & 0xff,
      region.pageTableOffset,
      region.pageTableOffset + region.pageCount,
    );
  }

  for (let core = 0; core < layout.coreCount; core++) {
    const ctxOffset = layout.coreContextsOffset + core * CORE_CTX_STRIDE;
    const cacheOffset = layout.dispatchCachesOffset + core * DISPATCH_CACHE_BYTE_SIZE;
    const singleStepCacheOffset =
      layout.singleStepCachesOffset + core * SINGLE_STEP_CACHE_BYTE_SIZE;
    view.setInt32(ctxOffset + CORE_DISPATCH_CACHE_OFFSET, cacheOffset, true);
    view.setInt32(ctxOffset + CORE_SINGLE_STEP_CACHE_OFFSET, singleStepCacheOffset, true);
    view.setInt32(ctxOffset + CORE_TRAP_MEMORY_OFFSET, -1, true);
  }

  const resetDispatchCache = (coreIndex?: number): void => {
    const start = coreIndex === undefined ? 0 : coreIndex;
    const end = coreIndex === undefined ? layout.coreCount : coreIndex + 1;
    const totalWords = (DISPATCH_CACHE_ENTRIES * DISPATCH_CACHE_ENTRY_BYTES) >> 2;
    const totalSingleStepWords = (SINGLE_STEP_CACHE_ENTRIES * DISPATCH_CACHE_ENTRY_BYTES) >> 2;
    for (let core = start; core < end; core++) {
      const base = (layout.dispatchCachesOffset + core * DISPATCH_CACHE_BYTE_SIZE) >> 2;
      i32.fill(-1, base, base + totalWords);
      const ssBase = (layout.singleStepCachesOffset + core * SINGLE_STEP_CACHE_BYTE_SIZE) >> 2;
      i32.fill(-1, ssBase, ssBase + totalSingleStepWords);
    }
  };
  resetDispatchCache();

  const readState = (name: string): number | boolean => {
    const slot = layout.stateByName.get(name);
    if (!slot) throw new RangeError(`Unknown wasm-bb state: ${name}`);
    switch (slot.kind) {
      case 'bool':
        return i32[slot.offset >> 2] !== 0;
      case 'i32':
        return i32[slot.offset >> 2]!;
      case 'u32':
        return u32[slot.offset >> 2]!;
      case 'f64':
        return f64[slot.offset >> 3]!;
    }
  };
  const writeState = (name: string, value: number | boolean): void => {
    const slot = layout.stateByName.get(name);
    if (!slot) throw new RangeError(`Unknown wasm-bb state: ${name}`);
    switch (slot.kind) {
      case 'bool':
        i32[slot.offset >> 2] = value ? 1 : 0;
        return;
      case 'i32':
        i32[slot.offset >> 2] = Number(value) | 0;
        return;
      case 'u32':
        u32[slot.offset >> 2] = Number(value) >>> 0;
        return;
      case 'f64':
        f64[slot.offset >> 3] = Number(value);
        return;
    }
  };

  return {
    layout,
    memory,
    bytes,
    view,
    i32,
    u32,
    f64,
    guestMemories,
    coreContextOffset(coreIndex: number): number {
      if (coreIndex < 0 || coreIndex >= layout.coreCount) {
        throw new RangeError(`Core index out of range: ${coreIndex}`);
      }
      return layout.coreContextsOffset + coreIndex * CORE_CTX_STRIDE;
    },
    setHeaderDeadlinePs(value: bigint): void {
      view.setBigInt64(layout.headerOffset + HEADER_DEADLINE_PS_OFFSET, value, true);
    },
    getHeaderDeadlinePs(): bigint {
      return view.getBigInt64(layout.headerOffset + HEADER_DEADLINE_PS_OFFSET, true);
    },
    setHeaderNextEventPs(value: bigint): void {
      view.setBigInt64(layout.headerOffset + HEADER_NEXT_EVENT_PS_OFFSET, value, true);
    },
    getHeaderNextEventPs(): bigint {
      return view.getBigInt64(layout.headerOffset + HEADER_NEXT_EVENT_PS_OFFSET, true);
    },
    setHeaderQuantumPs(value: bigint): void {
      view.setBigInt64(layout.headerOffset + HEADER_QUANTUM_PS_OFFSET, value, true);
    },
    getHeaderQuantumPs(): bigint {
      return view.getBigInt64(layout.headerOffset + HEADER_QUANTUM_PS_OFFSET, true);
    },
    getHeaderExitReason(): number {
      return view.getInt32(layout.headerOffset + HEADER_EXIT_REASON_OFFSET, true);
    },
    getHeaderExitCore(): number {
      return view.getInt32(layout.headerOffset + HEADER_EXIT_CORE_OFFSET, true);
    },
    getHeaderExitPc(): number {
      return view.getInt32(layout.headerOffset + HEADER_EXIT_PC_OFFSET, true);
    },
    getHeaderLastCore(): number {
      return view.getInt32(layout.headerOffset + HEADER_LAST_CORE_OFFSET, true);
    },
    setHeaderLastCore(value: number): void {
      view.setInt32(layout.headerOffset + HEADER_LAST_CORE_OFFSET, value | 0, true);
    },
    readState,
    writeState,
    reclassifyStates(kinds: ReadonlyMap<string, WasmBlockStateKind>): void {
      for (const [name, nextKind] of kinds) {
        const slot = layout.stateByName.get(name) as
          { kind: WasmBlockStateKind; readonly byteSize: number } | undefined;
        if (!slot || slot.kind === nextKind) continue;
        if (nextKind === 'f64' && slot.byteSize < 8) {
          throw new RangeError(`Cannot reclassify 4-byte wasm-bb state '${name}' to f64`);
        }
        const current = readState(name);
        slot.kind = nextKind;
        writeState(name, current);
      }
    },
    setPageTag(memoryName: string, offset: number, byteLength: number, tag: number): void {
      const region = layout.memoryByName.get(memoryName);
      if (!region) throw new RangeError(`Unknown wasm-bb memory: ${memoryName}`);
      if (byteLength <= 0) return;
      const startPage = Math.max(0, offset >>> PAGE_SHIFT);
      const endPage = Math.min(region.pageCount - 1, (offset + byteLength - 1) >>> PAGE_SHIFT);
      if (endPage < startPage) return;
      bytes.fill(
        tag & 0xff,
        region.pageTableOffset + startPage,
        region.pageTableOffset + endPage + 1,
      );
    },
    getPageTag(memoryName: string, offset: number): number {
      const region = layout.memoryByName.get(memoryName);
      if (!region) throw new RangeError(`Unknown wasm-bb memory: ${memoryName}`);
      const page = offset >>> PAGE_SHIFT;
      if (page < 0 || page >= region.pageCount) return 0;
      return bytes[region.pageTableOffset + page]!;
    },
    resetDispatchCache,
  };
}
