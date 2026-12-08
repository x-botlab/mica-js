/**
 * Shared ABI constants and plan metadata between the Wasm hot-shard compiler and runtime bridge.
 */

export const HEADER_TIME_OFFSET = 0; // f64
export const HEADER_DUE_OFFSET = 8; // f64
export const HEADER_RET_PC_OFFSET = 16; // f64
export const HEADER_STATUS_OFFSET = 24; // i32
export const HEADER_FLAGS_OFFSET = 28; // i32
export const STATE_BASE_OFFSET = 64; // f64[stateSlots.length]

export const STATUS_PC = 0;
export const STATUS_DEADLINE = 1;
export const STATUS_FALLBACK = 2;
export const STATUS_STOPPED = 3;
export const STATUS_INVALIDATED = 4;
export const STATUS_RELOAD_FALLBACK = 5;

export const FLAG_PUBLISH_PENDING = 1 << 0;
export const FLAG_FUSED_PENDING = 1 << 1;
export const FLAG_STOP_AFTER = 1 << 2;
export const FLAG_CUSTOM_WRITE_INTENT = 1 << 3;
export const FLAG_HAS_WASM_BRIDGE = 1 << 4;

export const STATE_KIND_NUMBER = 1;
export const STATE_KIND_BOOL = 2;
export const STATE_KIND_U32 = 3;
export const STATE_KIND_I32 = 4;
export const STATE_KIND_BITS32 = 5;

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
  readonly writtenMemIndices: readonly number[];
}

export interface WasmResumeEntryMeta {
  readonly stop: boolean;
}

export interface WasmConstMemLoad {
  readonly memIdx: number;
  readonly offset: number;
  readonly size: 1 | 2 | 4;
  readonly little: boolean;
  readonly isCode?: boolean;
}

export interface WasmMemoryHandle {
  readonly buffer: ArrayBuffer;
}

export interface WasmModuleHandle {
  readonly __wasmModuleBrand?: never;
}

export interface WasmInstanceHandle {
  readonly exports: Record<string, unknown>;
}

export interface WasmHostApi {
  readonly Module: new (bytes: Uint8Array) => WasmModuleHandle;
  readonly Instance: new (
    module: WasmModuleHandle,
    imports?: Record<string, Record<string, (...args: number[]) => number | void>>,
  ) => WasmInstanceHandle;
}

export function getWasmHostApi(): WasmHostApi | undefined {
  const api = (globalThis as { readonly WebAssembly?: WasmHostApi }).WebAssembly;
  if (api !== undefined && typeof api.Module === 'function' && typeof api.Instance === 'function') {
    return api;
  }
  return undefined;
}

export interface WasmShardPlan {
  readonly wasmPcs: readonly number[];
  readonly allEntriesCovered: boolean;
  readonly pcIndex: number;
  readonly stateSlots: readonly number[];
  readonly stateKinds: readonly StateValueKind[];
  readonly readLocalIndices: readonly number[];
  readonly dirtyBaseOffset: number;
  readonly dirtyWords: number;
  readonly bsBaseOffset: number;
  readonly bsWords: number;
  readonly bmBaseOffset: number;
  readonly bmWords: number;
  readonly constMemBaseOffset: number;
  readonly constMemLoads: readonly WasmConstMemLoad[];
  readonly hostPinNames: readonly string[];
  readonly resistors: readonly WasmResistorEntry[];
  readonly helpers: readonly WasmHelperMeta[];
  readonly messages: readonly string[];
  readonly resumableSuffixFree: boolean;
  readonly resumeEntries: readonly (readonly [number, WasmResumeEntryMeta])[];
  readonly wasmBytes: number;
}
