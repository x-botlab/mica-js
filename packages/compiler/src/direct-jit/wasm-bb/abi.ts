/**
 * Step 0 minimal ABI contract for the decoupled multi-core basic-block Wasm JIT (`wasm-bb`).
 *
 * Shared `WebAssembly.Memory` layout (64-byte aligned sections):
 *   [Header (64 B)]
 *   [CoreContexts[N] (N * 128 B)]
 *   [TypedStates (i32/f64 slots)]
 *   [4 KB Software Page Table (u32 entries)]
 *   [GuestMemories (zero-copy Uint8Array subarrays)]
 */

export const HEADER_DEADLINE_PS_OFFSET = 0; // i64
export const HEADER_NEXT_EVENT_PS_OFFSET = 8; // i64
export const HEADER_EXIT_REASON_OFFSET = 16; // i32
export const HEADER_EXIT_CORE_OFFSET = 20; // i32
export const HEADER_EXIT_PC_OFFSET = 24; // i32
export const HEADER_ACTIVE_CORES_OFFSET = 28; // i32
export const HEADER_QUANTUM_PS_OFFSET = 32; // i32
export const HEADER_BYTE_SIZE = 64;

export const CORE_CTX_STRIDE = 128;
export const CORE_TIME_PS_OFFSET = 0; // i64
export const CORE_CYCLE_PS_OFFSET = 8; // i32
export const CORE_PC_OFFSET = 12; // i32
export const CORE_FLAGS_OFFSET = 16; // i32
export const CORE_BUDGET_CYCLES_OFFSET = 20; // i32
export const CORE_DISPATCH_CACHE_OFFSET = 24; // i32
export const CORE_EXECUTED_CYCLES_OFFSET = 32; // i64

export const CORE_FLAG_RUNNABLE = 1 << 0;
export const CORE_FLAG_SLEEP = 1 << 1;
export const CORE_FLAG_IRQ_DIRTY = 1 << 2;

export const BB_EXIT_OK = 0;
export const BB_EXIT_QUANTUM_DONE = 1;
export const BB_EXIT_DEADLINE = 2;
export const BB_EXIT_MISS = 3;
export const BB_EXIT_TRAP_MMIO = 4;
export const BB_EXIT_TRAP_SMC = 5;
export const BB_EXIT_TRAP_SYNC = 6;
export const BB_EXIT_TRAP_WFI = 7;
export const BB_EXIT_TRAP_FAULT = 8;

export const PAGE_SHIFT = 12;
export const PAGE_SIZE = 4096;

export const PAGE_TAG_UNMAPPED = 0;
export const PAGE_TAG_RO_FLASH = 1;
export const PAGE_TAG_RW_RAM = 2;
export const PAGE_TAG_CODE_EXEC = 3;
export const PAGE_TAG_MMIO = 4;
export const PAGE_TAG_SHARED_SYNC = 5;
export const PAGE_TAG_WATCHED = 6;

export interface WasmBlockJitOptions {
  readonly wasmBlockJit?: boolean;
  readonly wasmBlockSelfLoop?: boolean;
  readonly wasmBlockQuantumPs?: number;
}

export interface WasmBlockCoreDescriptor {
  readonly id: string;
  readonly index: number;
  readonly pcState: string;
  readonly cyclePsState: string;
  readonly runnableMaskBit: number;
}

export interface WasmBlockMemoryLayout {
  readonly coreCount: number;
  readonly headerOffset: number;
  readonly coreContextsOffset: number;
  readonly typedStatesOffset: number;
  readonly pageTableOffset: number;
  readonly guestMemoriesOffset: number;
  readonly totalBytes: number;
}
