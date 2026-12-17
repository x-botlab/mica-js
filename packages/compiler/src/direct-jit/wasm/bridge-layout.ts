import type { DeclarationIR, RegionIR, ValueRegionIR } from '@mica-js/device-model';
import type { WasmModuleHandle } from './layout.js';

/**
 * Shared linear-memory ABI constants and compilation descriptors for the Phase 3b
 * Wasm switched-net & fused-reaction bridge.
 */

export const BRIDGE_HDR_ANY_DIRTY = 0; // i32
export const BRIDGE_HDR_STAGED_PIN_IDX = 4; // i32 (-1 when none)
export const BRIDGE_HDR_STAGED_HANDLE = 8; // i32
export const BRIDGE_HDR_STAGED_SLOT = 12; // i32 (0 | 1)
export const BRIDGE_HDR_STAGED_NEXT_LEVEL = 16; // i32 (0 | 1 | 2)
export const BRIDGE_HDR_SWITCHED_SOLVES_DELTA = 20; // i32
export const BRIDGE_HDR_FUSED_DISPATCHES_DELTA = 24; // i32
export const BRIDGE_HDR_FUSED_SKIPS_DELTA = 28; // i32
export const BRIDGE_HDR_VERSION_EPOCH_DELTA = 32; // i32
export const BRIDGE_HDR_ERROR_CODE = 36; // i32 (0=ok, 1=RangeError OOB, 2=TypeError invalid int, 3=TypeError checkBoolean)
export const BRIDGE_HDR_MCU_PIN_COUNT = 40; // i32
export const BRIDGE_HDR_STAGED_OLD_PREV = 44; // i32
export const BRIDGE_HDR_NEED_PUBLISH = 48; // i32 (0 | 1)
export const BRIDGE_HDR_BAILOUT = 52; // i32 (0 | 1)

export const BRIDGE_PIN_TABLE_OFFSET = 64;
export const BRIDGE_PIN_STRIDE = 64;
export const BRIDGE_MEM_META_STRIDE = 16;

export const PIN_OFF_ENABLED = 0; // i32
export const PIN_OFF_IS_FUSED = 4; // i32
export const PIN_OFF_HANDLE0 = 8; // i32 (-1 if uncached)
export const PIN_OFF_HANDLE1 = 12; // i32 (-1 if uncached)
export const PIN_OFF_CUR_HANDLE = 16; // i32 (-1 if unknown)
export const PIN_OFF_CUR_SLOT = 20; // i32 (-1 if unknown, 0 | 1)
export const PIN_OFF_CUR_LEVEL0 = 24; // i32 (0=low, 1=high, 2=unknown)
export const PIN_OFF_CUR_LEVEL1 = 28; // i32
export const PIN_OFF_META = 32; // i32 packed bitfield
export const PIN_OFF_REACT_PREV = 36; // i32 (-1 if unknown, 0 | 1 | 2)
export const PIN_OFF_REACT_FN_IDX = 40; // i32 (-1 if none)
export const PIN_OFF_DIRTY = 44; // i32 (bit 0=intentDirty, bit 1=sampleDirty, bit 2=reactPrevDirty)
export const PIN_OFF_VER_DELTA0 = 48; // i32
export const PIN_OFF_VER_DELTA1 = 52; // i32
export const PIN_OFF_GUARD_ADDR = 56; // i32 (byte offset of tracked guard curLevel >= 64, 0 if none)
export const PIN_OFF_GUARD_UNBLOCK = 60; // i32 ((isForbid ? 4 : 0) | (levelCode & 3))

export const PIN_META_SLOT0_L0_SHIFT = 0;
export const PIN_META_SLOT0_L1_SHIFT = 2;
export const PIN_META_SLOT1_L0_SHIFT = 4;
export const PIN_META_SLOT1_L1_SHIFT = 6;
export const PIN_META_DIFF0_BIT = 1 << 8;
export const PIN_META_DIFF1_BIT = 1 << 9;
export const PIN_META_REACT_PIN_IN_NET_BIT = 1 << 10;
export const PIN_META_HAS_EDGE_GUARD_BIT = 1 << 11;
export const PIN_META_HAS_REQ_PREV_BIT = 1 << 12;
export const PIN_META_REQ_PREV_SHIFT = 13;
export const PIN_META_HAS_REQ_CURR_BIT = 1 << 15;
export const PIN_META_REQ_CURR_SHIFT = 16;
export const PIN_META_HAS_FORBID_CURR_BIT = 1 << 18;
export const PIN_META_FORBID_CURR_SHIFT = 19;
export const PIN_META_REACT_ENABLED_BIT = 1 << 21;

export const PIN_DIRTY_INTENT_BIT = 1 << 0;
export const PIN_DIRTY_SAMPLE_BIT = 1 << 1;
export const PIN_DIRTY_REACT_PREV_BIT = 1 << 2;

export const BRIDGE_ERR_NONE = 0;
export const BRIDGE_ERR_RANGE_OOB = 1;
export const BRIDGE_ERR_INVALID_INT = 2;
export const BRIDGE_ERR_INVALID_BOOL = 3;

export const PIN_LEVEL_LOW = 0;
export const PIN_LEVEL_HIGH = 1;
export const PIN_LEVEL_UNKNOWN = 2;

export const BRIDGE_MAX_TARGET_MEMORY_BYTES = 2 * 1024 * 1024;
export const BRIDGE_MAX_TOTAL_MEMORY_BYTES = 4 * 1024 * 1024;

export function pinLevelToCode(level: unknown): number {
  if (level === 'low') return PIN_LEVEL_LOW;
  if (level === 'high') return PIN_LEVEL_HIGH;
  return PIN_LEVEL_UNKNOWN;
}

export function codeToPinLevel(code: number): 'low' | 'high' | 'unknown' {
  if (code === PIN_LEVEL_LOW) return 'low';
  if (code === PIN_LEVEL_HIGH) return 'high';
  return 'unknown';
}

export type WasmBridgePinSource =
  | { readonly kind: 'const'; readonly levelCode: number }
  | { readonly kind: 'mcuPin'; readonly mcuPinIdx: number; readonly side: 0 | 1 }
  | { readonly kind: 'ext'; readonly extIdx: number };

export interface WasmBridgeTargetSpec {
  readonly stateNames: readonly string[];
  readonly stateKinds: readonly ('number' | 'bool')[];
  readonly constValues: ReadonlyMap<string, number | boolean>;
  readonly memoryNames: readonly string[];
  readonly memoryLengths: readonly number[];
  readonly functions: ReadonlyMap<string, Extract<DeclarationIR, { kind: 'function' }>>;
  readonly derived?: ReadonlyMap<string, Extract<DeclarationIR, { kind: 'derived' }>>;
}

export interface WasmBridgeReactionSpec {
  readonly mcuPinIdx: number;
  readonly targetIdx: number;
  readonly body: RegionIR;
  readonly captures?: readonly ValueRegionIR[] | undefined;
  readonly pinSources: ReadonlyMap<string, WasmBridgePinSource>;
}

export interface WasmBoardBridgeSpec {
  readonly mcuPinCount: number;
  readonly extPinCount: number;
  readonly targets: readonly WasmBridgeTargetSpec[];
  readonly reactions: readonly WasmBridgeReactionSpec[];
}

export interface CompiledWasmBridgeTargetLayout {
  readonly admitted: boolean;
  readonly statesOffset: number;
  readonly stateCount: number;
  readonly stateKinds: readonly ('number' | 'bool')[];
  readonly stateDirtyOffset: number;
  readonly stateDirtyWords: number;
  readonly stateBlockedOffset: number;
  readonly stateVerDeltaOffset: number;
  readonly memMetaOffset: number;
  readonly memBlockedOffset: number;
  readonly memoryCount: number;
  readonly memDataOffsets: readonly number[];
  readonly memoryLengths: readonly number[];
}

export interface CompiledWasmBoardBridge {
  readonly module: WasmModuleHandle;
  readonly extLevelsOffset: number;
  readonly targets: readonly CompiledWasmBridgeTargetLayout[];
  /** Per spec.reactions entry: compiled `$react_k` table index (`0..n-1`) or `-1` if declined. */
  readonly compiledReactionIndices: readonly number[];
  readonly totalBytes: number;
  readonly minPages: number;
  readonly wasmBytes: number;
}
