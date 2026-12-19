import {
  BLOCK_VOID,
  ByteWriter,
  OP_BLOCK,
  OP_BR,
  OP_BR_IF,
  OP_CALL,
  OP_CALL_INDIRECT,
  OP_DROP,
  OP_ELSE,
  OP_END,
  OP_F32_ABS,
  OP_F32_ADD,
  OP_F32_CEIL,
  OP_F32_CONVERT_I32_S,
  OP_F32_CONVERT_I32_U,
  OP_F32_CONVERT_I64_S,
  OP_F32_CONVERT_I64_U,
  OP_F32_DEMOTE_F64,
  OP_F32_DIV,
  OP_F32_EQ,
  OP_F32_FLOOR,
  OP_F32_GE,
  OP_F32_GT,
  OP_F32_LE,
  OP_F32_LT,
  OP_F32_MAX,
  OP_F32_MIN,
  OP_F32_MUL,
  OP_F32_NE,
  OP_F32_NEAREST,
  OP_F32_NEG,
  OP_F32_REINTERPRET_I32,
  OP_F32_SQRT,
  OP_F32_SUB,
  OP_F32_TRUNC,
  OP_F64_ABS,
  OP_F64_ADD,
  OP_F64_CEIL,
  OP_F64_CONVERT_I32_S,
  OP_F64_CONVERT_I32_U,
  OP_F64_CONVERT_I64_S,
  OP_F64_CONVERT_I64_U,
  OP_F64_DIV,
  OP_F64_EQ,
  OP_F64_FLOOR,
  OP_F64_GE,
  OP_F64_GT,
  OP_F64_LE,
  OP_F64_LT,
  OP_F64_MAX,
  OP_F64_MIN,
  OP_F64_MUL,
  OP_F64_NE,
  OP_F64_NEAREST,
  OP_F64_NEG,
  OP_F64_PROMOTE_F32,
  OP_F64_REINTERPRET_I64,
  OP_F64_SQRT,
  OP_F64_SUB,
  OP_F64_TRUNC,
  OP_FC_PREFIX,
  OP_I32_ADD,
  OP_I32_AND,
  OP_I32_CLZ,
  OP_I32_CTZ,
  OP_I32_DIV_S,
  OP_I32_DIV_U,
  OP_I32_EQ,
  OP_I32_EQZ,
  OP_I32_EXTEND16_S,
  OP_I32_EXTEND8_S,
  OP_I32_GE_S,
  OP_I32_GE_U,
  OP_I32_GT_S,
  OP_I32_GT_U,
  OP_I32_LE_S,
  OP_I32_LE_U,
  OP_I32_LT_S,
  OP_I32_LT_U,
  OP_I32_MUL,
  OP_I32_NE,
  OP_I32_OR,
  OP_I32_POPCNT,
  OP_I32_REINTERPRET_F32,
  OP_I32_REM_S,
  OP_I32_REM_U,
  OP_I32_ROTL,
  OP_I32_ROTR,
  OP_I32_SHL,
  OP_I32_SHR_S,
  OP_I32_SHR_U,
  OP_I32_SUB,
  OP_I32_TRUNC_SAT_F32_S,
  OP_I32_TRUNC_SAT_F32_U,
  OP_I32_TRUNC_SAT_F64_S,
  OP_I32_TRUNC_SAT_F64_U,
  OP_I32_WRAP_I64,
  OP_I32_XOR,
  OP_I64_ADD,
  OP_I64_AND,
  OP_I64_CLZ,
  OP_I64_CTZ,
  OP_I64_DIV_S,
  OP_I64_DIV_U,
  OP_I64_EQ,
  OP_I64_EQZ,
  OP_I64_EXTEND_I32_S,
  OP_I64_EXTEND_I32_U,
  OP_I64_GE_S,
  OP_I64_GE_U,
  OP_I64_GT_S,
  OP_I64_GT_U,
  OP_I64_LE_S,
  OP_I64_LE_U,
  OP_I64_LT_S,
  OP_I64_LT_U,
  OP_I64_MUL,
  OP_I64_NE,
  OP_I64_OR,
  OP_I64_POPCNT,
  OP_I64_REINTERPRET_F64,
  OP_I64_REM_S,
  OP_I64_REM_U,
  OP_I64_ROTL,
  OP_I64_ROTR,
  OP_I64_SHL,
  OP_I64_SHR_S,
  OP_I64_SHR_U,
  OP_I64_SUB,
  OP_I64_TRUNC_SAT_F32_S,
  OP_I64_TRUNC_SAT_F32_U,
  OP_I64_TRUNC_SAT_F64_S,
  OP_I64_TRUNC_SAT_F64_U,
  OP_I64_XOR,
  OP_IF,
  OP_LOCAL_GET,
  OP_LOCAL_SET,
  OP_LOCAL_TEE,
  OP_LOOP,
  OP_MEMORY_COPY,
  OP_RETURN,
  OP_SELECT,
  VAL_F32,
  VAL_F64,
  VAL_I32,
  VAL_I64,
  WasmModuleBuilder,
  type ValType,
} from '../direct-jit/wasm/encode.js';
import {
  detectWasmSimdSupport,
  detectWasmTailCallSupport,
  getWasmHostApi,
  type WasmInstanceHandle,
  type WasmMemoryHandle,
  type WasmModuleHandle,
  type WasmTableHandle,
} from '../direct-jit/wasm/layout.js';
import { emitSimdLoopPrologue } from './wasm-simd.js';
import { optimizeCpuBlock } from './optimize.js';
import {
  IR_STRIDE,
  CpuOp,
  VAL_KIND_F32,
  VAL_KIND_I32,
  VAL_KIND_I64,
  unpackMemBigEndian,
  unpackMemSigned,
  unpackMemWidth,
} from './opcodes.js';
import { hasValArgA, hasValArgB, hasValArgC, isValueOp } from './passes/context.js';
import {
  CCB_ATTENTION_OFF,
  CCB_BURST_END_PS_OFF,
  CCB_CODE_EPOCH_OFF,
  CCB_CYCLES_LEFT_OFF,
  CCB_CYCLE_PS_OFF,
  CCB_DEFERRED_PIN_DIRTY_OFF,
  CCB_EXCL_ADDR_OFF,
  CCB_EXCL_VALID_OFF,
  CCB_EXIT_REASON_OFF,
  CCB_INSN_COUNT_OFF,
  CCB_IRQ_ENABLED_OFF,
  CCB_IRQ_PENDING_OFF,
  CCB_PC_OFF,
  CCB_RUN_STATE_OFF,
  CCB_TRAP_ARG0_OFF,
  CCB_TRAP_ARG1_OFF,
  CCB_TRAP_ID_OFF,
  CCB_TRAP_PC_OFF,
  CPU_ATTN_RESCHED,
  CPU_DISPATCH_MASK,
  CPU_EXIT_ATTENTION,
  CPU_EXIT_HALT,
  CPU_EXIT_PIN_FLUSH,
  CPU_EXIT_QUANTUM_END,
  CPU_EXIT_SLEEP,
  CPU_EXIT_TRAP,
  CPU_RUN_HALT,
  CPU_RUN_SLEEP,
  PIN_CONNECTED_AND_LEVEL_OFF,
  PIN_DRIVE_CODE_OFF,
  TLB_ARENA_DELTA_OFF,
  TLB_READ_TAG_OFF,
  TLB_WRITE_TAG_OFF,
  type CpuAffineCondOp,
  type CpuArenaLayout,
  type CpuBlock,
  type CpuCoreLayout,
  type CpuLoopFoldPlan,
  type CpuMmioProfile,
  type CpuRuntimeCallbacks,
  type CpuSpaceLayout,
  type CpuValKind,
  type CpuWasmArtifactStats,
} from './types.js';

const CPU_WASM_MODULE_BUDGET = 3840;
export { CPU_WASM_MODULE_BUDGET };
export const CPU_WASM_TIER2_BUDGET_SYNC = 65536;
const MAX_CACHED_MODULES = 2048;
const STRIP_MINE_CHUNK = 16;

/**
 * Returns the maximum synchronous Wasm module byte budget allowed by the current JS host.
 * Browsers (Chrome) cap synchronous `new WebAssembly.Module()` on the main thread (~4-8 KB),
 * whereas Node.js and Web Workers allow >= 64 KB synchronously.
 */
export function detectCpuWasmSyncBudget(): number {
  const g = globalThis as { readonly window?: unknown; readonly document?: unknown };
  if (g.window === undefined || g.document === undefined) {
    return CPU_WASM_TIER2_BUDGET_SYNC;
  }
  return CPU_WASM_MODULE_BUDGET;
}

export const TAIL_CALL_REG_COUNT = 4;

/**
 * Deterministically selects up to `TAIL_CALL_REG_COUNT` (4) non-aliased `i32` GPRs
 * from `core` to pass directly in Wasm parameters across `return_call_indirect` / `return_call`
 * block transitions, avoiding Arena spills and reloads on cross-module loops.
 */
export function selectTailCallRegs(core: CpuCoreLayout): readonly number[] {
  const aliasedRoots = new Set<number>();
  for (const reg of core.registers) {
    if (reg.aliasBaseIndex >= 0) aliasedRoots.add(reg.aliasBaseIndex);
  }
  const selected: number[] = [];
  for (let i = 0; i < core.registers.length && selected.length < TAIL_CALL_REG_COUNT; i++) {
    const reg = core.registers[i]!;
    if (
      reg.role === 'gpr' &&
      reg.kind === 'i32' &&
      !reg.constZero &&
      reg.aliasBaseIndex < 0 &&
      !aliasedRoots.has(i)
    ) {
      selected.push(i);
    }
  }
  return selected;
}

export interface CpuFlashPeConfig {
  readonly arenaBytes: Uint8Array;
  readonly codeEpoch: number;
}

export interface CompileCpuWasmOptions {
  /** PGO top 2..4 dynamic targets per block `entryPc` for indirect-jump inline caches (PIC). */
  readonly picTargetsByBlock?: ReadonlyMap<number, readonly number[]> | undefined;
  /** Read-only executable Flash partial evaluation snapshot guarded by `CCB_CODE_EPOCH_OFF`. */
  readonly flashPe?: CpuFlashPeConfig | undefined;
  /** Enable Tier-3 hot-leaf callee inlining into caller blocks inside Tier-2+ regions. */
  readonly inlineHotLeaves?: boolean | undefined;
  /**
   * Writable+executable memories that currently hold zero decoded code blocks, allowing
   * direct Wasm RAM stores without SMC slow-path exits until code is fetched from them.
   */
  readonly safeExecutableWriteMemories?: ReadonlySet<string> | undefined;
}

let activeSafeExecWrites: ReadonlySet<string> | undefined;
let activeSafeExecKey = '';

function isDirectWritableRange(range: CpuSpaceLayout['staticRanges'][number] | undefined): boolean {
  if (range === undefined || !range.writable) return false;
  if (!range.executable) return true;
  return (
    activeSafeExecWrites !== undefined &&
    range.memory !== undefined &&
    activeSafeExecWrites.has(range.memory)
  );
}

function isDirectWritableSpace(space: CpuSpaceLayout): boolean {
  if (!space.directMode || !space.directWritable) return false;
  if (!space.directExecutable) return true;
  return (
    activeSafeExecWrites !== undefined &&
    space.directMemory !== undefined &&
    activeSafeExecWrites.has(space.directMemory)
  );
}

export interface CpuCompiledArtifact {
  readonly module: WasmModuleHandle;
  readonly wasmBytes: number;
  readonly blockCount: number;
  readonly tier: 1 | 2;
  readonly usesTailCall?: boolean | undefined;
  /** Required entry cycles for `blocks[0]` after any Tier-3 leaf fusion. */
  readonly entryCycles?: number | undefined;
  /** Code epoch baked into Flash PE guard (`CCB_CODE_EPOCH_OFF`), if any. */
  readonly codeEpoch?: number | undefined;
  /** Read-only Flash memories folded by partial evaluation (for selective code invalidation). */
  readonly usedFlashMemories?: readonly string[] | undefined;
}

export interface CpuCompiledInstance {
  readonly run: () => number;
  readonly rawRunFn: unknown;
  readonly rawRunTailFn?: unknown;
  readonly wasmBytes: number;
  readonly blockCount: number;
  readonly tier: 1 | 2;
  readonly entryCycles?: number | undefined;
}

export interface CpuCompiledClusterArtifact {
  readonly module: WasmModuleHandle;
  readonly wasmBytes: number;
  readonly entryPcs: readonly number[];
  readonly totalBlockCount: number;
  readonly usesTailCall: boolean;
}

export interface CpuCompiledClusterInstance {
  readonly entries: ReadonlyMap<number, CpuCompiledInstance>;
  readonly wasmBytes: number;
  readonly totalBlockCount: number;
}

export interface CpuTrampolineInstance {
  readonly runChain: (ccbOffset: number, dispatchTableOffset: number, startSlot: number) => number;
  readonly usesTailCall?: boolean | undefined;
}

const cpuTrampolineModuleCache = new WeakMap<object, WasmModuleHandle>();
const cpuTailTrampolineModuleCache = new WeakMap<object, Map<string, WasmModuleHandle>>();

/**
 * Compiles and instantiates a tiny native WebAssembly trampoline that chains across
 * Tier-1/Tier-2 Wasm modules via `WebAssembly.Table`.
 *
 * When `tailCallCore` is supplied and the host supports Wasm tail calls (`return_call_indirect`),
 * the trampoline loads `cyclesLeft` and up to 4 hot GPRs once and enters the target block via
 * `return_call_indirect`, eliminating Arena spills/reloads and trampoline round-trips across
 * module boundaries. Otherwise falls back cleanly to the standard `call_indirect` loop.
 */
export function createCpuTrampoline(
  memory: WasmMemoryHandle,
  table: WasmTableHandle,
  tailCallCore?: CpuCoreLayout,
): CpuTrampolineInstance | undefined {
  const wasmApi = getWasmHostApi();
  if (wasmApi === undefined) return undefined;

  if (tailCallCore !== undefined && detectWasmTailCallSupport()) {
    const abiRegs = selectTailCallRegs(tailCallCore);
    const key = abiRegs
      .map((r) => {
        const reg = tailCallCore.registers[r]!;
        return `${reg.type}:${reg.byteOffset}`;
      })
      .join(',');
    let map = cpuTailTrampolineModuleCache.get(wasmApi.Module);
    if (map === undefined) {
      map = new Map();
      cpuTailTrampolineModuleCache.set(wasmApi.Module, map);
    }
    let module = map.get(key);
    if (module === undefined) {
      const b = new WasmModuleBuilder();
      b.importMemory('env', 'memory', 1);
      b.importTable('env', 'table', 1);
      const tailTypeIdx = b.addType(
        [VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32],
        [VAL_I32],
      );
      const code = new ByteWriter(96);
      // Params: 0=ccbOff(i32), 1=dispatchOff(i32), 2=startSlot(i32)
      // Load cyclesLeft from ccbOff + CCB_CYCLES_LEFT_OFF
      emitLocalGet(code, 0);
      code.i32Load(CCB_CYCLES_LEFT_OFF);
      // insnCount = 0
      code.i32Const(0);
      // Load up to 4 hot ABI regs from Arena
      for (let s = 0; s < TAIL_CALL_REG_COUNT; s++) {
        if (s < abiRegs.length) {
          const reg = tailCallCore.registers[abiRegs[s]!]!;
          emitLoadFromArena(code, reg.type, reg.byteOffset);
        } else {
          code.i32Const(0);
        }
      }
      // Target slot
      emitLocalGet(code, 2);
      code.returnCallIndirect(tailTypeIdx, 0);

      const fnIdx = b.addFunction([VAL_I32, VAL_I32, VAL_I32], [VAL_I32], [], code);
      b.exportFunction('runChain', fnIdx);
      module = new wasmApi.Module(b.finish());
      map.set(key, module);
    }

    const inst = new wasmApi.Instance(module, { env: { memory, table } });
    return {
      runChain: inst.exports.runChain as (
        ccbOffset: number,
        dispatchTableOffset: number,
        startSlot: number,
      ) => number,
      usesTailCall: true,
    };
  }

  let module = cpuTrampolineModuleCache.get(wasmApi.Module);
  if (module === undefined) {
    const b = new WasmModuleBuilder();
    b.importMemory('env', 'memory', 1);
    b.importTable('env', 'table', 1);
    const runTypeIdx = b.addType([], [VAL_I32]);

    const code = new ByteWriter(160);
    // Params: 0=ccbOff(i32), 1=dispatchOff(i32), 2=slot(i32)
    // Locals: 3=exit(i32), 4=nextPc(i32), 5=entryOff(i32), 6=nextSlot(i32), 7=beforeCycles(i32), 8=afterCycles(i32)
    code.u8(OP_LOOP);
    code.u8(BLOCK_VOID);

    emitLocalGet(code, 0);
    code.i32Load(CCB_CYCLES_LEFT_OFF);
    emitLocalSet(code, 7);

    emitLocalGet(code, 2);
    code.u8(OP_CALL_INDIRECT);
    code.u32(runTypeIdx);
    code.u8(0);
    emitLocalTee(code, 3);
    code.u8(OP_IF);
    code.u8(BLOCK_VOID);
    emitLocalGet(code, 3);
    code.u8(OP_RETURN);
    code.u8(OP_END);

    emitLocalGet(code, 0);
    code.i32Load(CCB_CYCLES_LEFT_OFF);
    emitLocalTee(code, 8);
    code.i32Const(0);
    code.u8(OP_I32_LE_S);
    emitLocalGet(code, 8);
    emitLocalGet(code, 7);
    code.u8(OP_I32_GE_S);
    code.u8(OP_I32_OR);
    code.u8(OP_IF);
    code.u8(BLOCK_VOID);
    code.i32Const(CPU_EXIT_QUANTUM_END);
    code.u8(OP_RETURN);
    code.u8(OP_END);

    emitLocalGet(code, 0);
    code.i32Load(CCB_ATTENTION_OFF);
    emitLocalGet(code, 0);
    code.i32Load(CCB_IRQ_PENDING_OFF);
    emitLocalGet(code, 0);
    code.i32Load(CCB_IRQ_ENABLED_OFF);
    code.u8(OP_I32_AND);
    code.u8(OP_I32_OR);
    code.u8(OP_IF);
    code.u8(BLOCK_VOID);
    code.i32Const(CPU_EXIT_ATTENTION);
    code.u8(OP_RETURN);
    code.u8(OP_END);

    emitLocalGet(code, 0);
    code.i32Load(CCB_PC_OFF);
    emitLocalTee(code, 4);
    code.i32Const(1);
    code.u8(OP_I32_SHR_U);
    code.i32Const(CPU_DISPATCH_MASK);
    code.u8(OP_I32_AND);
    code.i32Const(3);
    code.u8(OP_I32_SHL);
    emitLocalGet(code, 1);
    code.u8(OP_I32_ADD);
    emitLocalTee(code, 5);
    code.i32Load(0);
    emitLocalGet(code, 4);
    code.u8(OP_I32_EQ);
    code.u8(OP_IF);
    code.u8(BLOCK_VOID);
    emitLocalGet(code, 5);
    code.i32Load(4);
    emitLocalTee(code, 6);
    code.i32Const(0);
    code.u8(OP_I32_GT_S);
    code.u8(OP_IF);
    code.u8(BLOCK_VOID);
    emitLocalGet(code, 6);
    emitLocalSet(code, 2);
    code.u8(OP_BR);
    code.u32(2);
    code.u8(OP_END);
    code.u8(OP_END);

    code.u8(OP_END); // end loop
    code.i32Const(CPU_EXIT_QUANTUM_END);
    code.u8(OP_RETURN);

    const fnIdx = b.addFunction(
      [VAL_I32, VAL_I32, VAL_I32],
      [VAL_I32],
      [VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32],
      code,
    );
    b.exportFunction('runChain', fnIdx);
    module = new wasmApi.Module(b.finish());
    cpuTrampolineModuleCache.set(wasmApi.Module, module);
  }

  const inst = new wasmApi.Instance(module, { env: { memory, table } });
  return {
    runChain: inst.exports.runChain as (
      ccbOffset: number,
      dispatchTableOffset: number,
      startSlot: number,
    ) => number,
  };
}

export interface CpuSerializedWasmArtifact {
  readonly key: string;
  readonly wasmBytes: Uint8Array;
  readonly blockCount: number;
  readonly tier: 1 | 2;
  readonly usesTailCall?: boolean | undefined;
  readonly entryCycles?: number | undefined;
  readonly usedFlashMemories?: readonly string[] | undefined;
}

export interface CpuPersistentArtifactStore {
  get(
    key: string,
  ): CpuSerializedWasmArtifact | undefined | Promise<CpuSerializedWasmArtifact | undefined>;
  set(key: string, entry: CpuSerializedWasmArtifact): void | Promise<void>;
  delete?(key: string): void | Promise<void>;
  keys?(): Iterable<string> | Promise<Iterable<string>>;
}

/** Creates an in-memory persistent store backed by a Map (for cross-session caching & tests). */
export function createMemoryPersistentArtifactStore(): CpuPersistentArtifactStore & {
  readonly size: number;
  clear(): void;
} {
  const entries = new Map<string, CpuSerializedWasmArtifact>();
  return {
    get size() {
      return entries.size;
    },
    get(key) {
      return entries.get(key);
    },
    set(key, entry) {
      entries.set(key, {
        key: entry.key,
        wasmBytes: entry.wasmBytes.slice(),
        blockCount: entry.blockCount,
        tier: entry.tier,
        ...(entry.usesTailCall !== undefined ? { usesTailCall: entry.usesTailCall } : {}),
        ...(entry.entryCycles !== undefined ? { entryCycles: entry.entryCycles } : {}),
        ...(entry.usedFlashMemories !== undefined
          ? { usedFlashMemories: [...entry.usedFlashMemories] }
          : {}),
      });
    },
    delete(key) {
      entries.delete(key);
    },
    keys() {
      return [...entries.keys()];
    },
    clear() {
      entries.clear();
    },
  };
}

const ARTIFACT_BUNDLE_MAGIC = 0x4d49_4341; // 'MICA'
const ARTIFACT_BUNDLE_VERSION = 1;

function encodeUtf8(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
      const lo = text.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
        i++;
      }
    }
    if (cp < 0x80) {
      bytes.push(cp);
    } else if (cp < 0x800) {
      bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return Uint8Array.from(bytes);
}

function decodeUtf8(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length;) {
    const b0 = bytes[i++]!;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
      const b1 = bytes[i++]!;
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      const b3 = bytes[i++]!;
      const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      const adj = cp - 0x10000;
      out += String.fromCharCode(0xd800 + (adj >> 10), 0xdc00 + (adj & 0x3ff));
    } else {
      out += '\ufffd';
    }
  }
  return out;
}

/** Encodes serialized Wasm artifacts into a compact binary bundle for persistent storage. */
export function encodeCpuArtifactBundle(entries: readonly CpuSerializedWasmArtifact[]): Uint8Array {
  const encodedEntries = entries.map((e) => {
    const metaJson = JSON.stringify({
      key: e.key,
      blockCount: e.blockCount,
      tier: e.tier,
      ...(e.usesTailCall !== undefined ? { usesTailCall: e.usesTailCall } : {}),
      ...(e.entryCycles !== undefined ? { entryCycles: e.entryCycles } : {}),
      ...(e.usedFlashMemories !== undefined ? { usedFlashMemories: e.usedFlashMemories } : {}),
    });
    return { meta: encodeUtf8(metaJson), wasm: e.wasmBytes };
  });

  let totalBytes = 12;
  for (const item of encodedEntries) {
    totalBytes += 8 + item.meta.byteLength + item.wasm.byteLength;
  }
  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, ARTIFACT_BUNDLE_MAGIC, true);
  dv.setUint32(4, ARTIFACT_BUNDLE_VERSION, true);
  dv.setUint32(8, encodedEntries.length, true);
  let off = 12;
  for (const item of encodedEntries) {
    dv.setUint32(off, item.meta.byteLength, true);
    dv.setUint32(off + 4, item.wasm.byteLength, true);
    off += 8;
    out.set(item.meta, off);
    off += item.meta.byteLength;
    out.set(item.wasm, off);
    off += item.wasm.byteLength;
  }
  return out;
}

/** Decodes a binary bundle created by `encodeCpuArtifactBundle`. Returns `[]` on invalid/stale blobs. */
export function decodeCpuArtifactBundle(blob: Uint8Array): readonly CpuSerializedWasmArtifact[] {
  if (blob.byteLength < 12) return [];
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  if (
    dv.getUint32(0, true) !== ARTIFACT_BUNDLE_MAGIC ||
    dv.getUint32(4, true) !== ARTIFACT_BUNDLE_VERSION
  ) {
    return [];
  }
  const count = dv.getUint32(8, true);
  const out: CpuSerializedWasmArtifact[] = [];
  let off = 12;
  for (let i = 0; i < count; i++) {
    if (off + 8 > blob.byteLength) return [];
    const metaLen = dv.getUint32(off, true);
    const wasmLen = dv.getUint32(off + 4, true);
    off += 8;
    if (off + metaLen + wasmLen > blob.byteLength) return [];
    const metaText = decodeUtf8(blob.subarray(off, off + metaLen));
    off += metaLen;
    const wasmBytes = blob.slice(off, off + wasmLen);
    off += wasmLen;
    try {
      const parsed = JSON.parse(metaText) as {
        key?: unknown;
        blockCount?: unknown;
        tier?: unknown;
        usesTailCall?: unknown;
        entryCycles?: unknown;
        usedFlashMemories?: unknown;
      };
      if (
        typeof parsed.key !== 'string' ||
        typeof parsed.blockCount !== 'number' ||
        (parsed.tier !== 1 && parsed.tier !== 2)
      ) {
        return [];
      }
      out.push({
        key: parsed.key,
        wasmBytes,
        blockCount: parsed.blockCount,
        tier: parsed.tier,
        ...(typeof parsed.usesTailCall === 'boolean' ? { usesTailCall: parsed.usesTailCall } : {}),
        ...(typeof parsed.entryCycles === 'number' ? { entryCycles: parsed.entryCycles } : {}),
        ...(Array.isArray(parsed.usedFlashMemories)
          ? {
              usedFlashMemories: parsed.usedFlashMemories.filter(
                (m): m is string => typeof m === 'string',
              ),
            }
          : {}),
      });
    } catch {
      return [];
    }
  }
  return out;
}

export class CpuWasmArtifactCache {
  private readonly modules = new Map<string, CpuCompiledArtifact>();
  private readonly snapshots = new Map<string, CpuSerializedWasmArtifact>();
  private readonly pendingAsync = new Map<string, Promise<CpuCompiledArtifact | undefined>>();
  private persistentStore: CpuPersistentArtifactStore | undefined;
  private compiledTier1 = 0;
  private compiledTier2 = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private asyncCompiles = 0;
  private persistentHits = 0;

  constructor(persistentStore?: CpuPersistentArtifactStore) {
    this.persistentStore = persistentStore;
  }

  attachPersistentStore(store: CpuPersistentArtifactStore | undefined): void {
    this.persistentStore = store;
  }

  get persistentStats(): { readonly asyncCompiles: number; readonly persistentHits: number } {
    return { asyncCompiles: this.asyncCompiles, persistentHits: this.persistentHits };
  }

  get(key: string): CpuCompiledArtifact | undefined {
    const hit = this.modules.get(key);
    if (hit !== undefined) {
      this.modules.delete(key);
      this.modules.set(key, hit);
      const snap = this.snapshots.get(key);
      if (snap !== undefined) {
        this.snapshots.delete(key);
        this.snapshots.set(key, snap);
      }
      this.hits++;
      return hit;
    }
    this.misses++;
    return undefined;
  }

  set(key: string, artifact: CpuCompiledArtifact, rawWasmBytes?: Uint8Array): void {
    if (this.modules.has(key)) {
      this.modules.delete(key);
      this.snapshots.delete(key);
    } else if (this.modules.size >= MAX_CACHED_MODULES) {
      const oldest = this.modules.keys().next().value;
      if (oldest !== undefined) {
        this.modules.delete(oldest);
        this.snapshots.delete(oldest);
        this.evictions++;
      }
    }
    this.modules.set(key, artifact);
    if (artifact.tier === 1) this.compiledTier1++;
    else this.compiledTier2++;

    if (rawWasmBytes !== undefined) {
      const snapshot: CpuSerializedWasmArtifact = {
        key,
        wasmBytes: rawWasmBytes,
        blockCount: artifact.blockCount,
        tier: artifact.tier,
        ...(artifact.usesTailCall !== undefined ? { usesTailCall: artifact.usesTailCall } : {}),
        ...(artifact.entryCycles !== undefined ? { entryCycles: artifact.entryCycles } : {}),
        ...(artifact.usedFlashMemories !== undefined
          ? { usedFlashMemories: artifact.usedFlashMemories }
          : {}),
      };
      this.snapshots.set(key, snapshot);
      if (this.persistentStore !== undefined) {
        try {
          const maybePromise = this.persistentStore.set(key, snapshot);
          if (
            maybePromise !== undefined &&
            typeof (maybePromise as Promise<void>).catch === 'function'
          ) {
            (maybePromise as Promise<void>).catch(() => {});
          }
        } catch {
          // Persistence errors must never abort execution
        }
      }
    }
  }

  /** Clears in-memory cached Wasm modules and snapshots without modifying any attached persistent store. */
  clear(): void {
    this.modules.clear();
    this.snapshots.clear();
    this.pendingAsync.clear();
  }

  /** Exports all captured raw WebAssembly artifacts currently resident in LRU order. */
  exportSnapshots(): readonly CpuSerializedWasmArtifact[] {
    return [...this.snapshots.values()];
  }

  /** Hydrates previously persisted Wasm binary snapshots into the live module cache. */
  async importSnapshots(
    entries: readonly CpuSerializedWasmArtifact[],
    compileAsync = true,
  ): Promise<number> {
    const wasmApi = getWasmHostApi();
    if (wasmApi === undefined) return 0;
    let loaded = 0;
    for (const snap of entries) {
      if (this.modules.has(snap.key)) continue;
      let modHandle: WasmModuleHandle;
      try {
        if (compileAsync && typeof wasmApi.compile === 'function') {
          modHandle = await wasmApi.compile(snap.wasmBytes);
        } else {
          modHandle = new wasmApi.Module(snap.wasmBytes);
        }
      } catch {
        continue;
      }
      const artifact: CpuCompiledArtifact = {
        module: modHandle,
        wasmBytes: snap.wasmBytes.byteLength,
        blockCount: snap.blockCount,
        tier: snap.tier,
        ...(snap.usesTailCall !== undefined ? { usesTailCall: snap.usesTailCall } : {}),
        ...(snap.entryCycles !== undefined ? { entryCycles: snap.entryCycles } : {}),
        ...(snap.usedFlashMemories !== undefined
          ? { usedFlashMemories: snap.usedFlashMemories }
          : {}),
      };
      if (this.modules.size >= MAX_CACHED_MODULES) {
        const oldest = this.modules.keys().next().value;
        if (oldest !== undefined) {
          this.modules.delete(oldest);
          this.snapshots.delete(oldest);
          this.evictions++;
        }
      }
      this.modules.set(snap.key, artifact);
      this.snapshots.set(snap.key, snap);
      this.persistentHits++;
      loaded++;
    }
    return loaded;
  }

  /** Preloads persisted modules from the attached `CpuPersistentArtifactStore`. */
  async preloadPersistentStore(): Promise<number> {
    const store = this.persistentStore;
    if (store === undefined || typeof store.keys !== 'function') return 0;
    const keys = await store.keys();
    const list: CpuSerializedWasmArtifact[] = [];
    for (const k of keys) {
      if (this.modules.has(k)) continue;
      const item = await store.get(k);
      if (item !== undefined) list.push(item);
    }
    return list.length > 0 ? this.importSnapshots(list, true) : 0;
  }

  /** Deduplicates and runs non-blocking async Wasm compilation + persistent hydration. */
  getOrStartAsync(
    key: string,
    defaultBudget: number,
    buildBytes: () => Uint8Array | undefined,
    meta: Omit<CpuCompiledArtifact, 'module' | 'wasmBytes'>,
  ): Promise<CpuCompiledArtifact | undefined> | undefined {
    const inflight = this.pendingAsync.get(key);
    if (inflight !== undefined) return inflight;
    const wasmApi = getWasmHostApi();
    if (wasmApi === undefined) return undefined;

    const promise = (async (): Promise<CpuCompiledArtifact | undefined> => {
      try {
        if (this.persistentStore !== undefined) {
          const persisted = await this.persistentStore.get(key);
          if (persisted !== undefined && persisted.wasmBytes.byteLength <= defaultBudget) {
            try {
              const modHandle =
                typeof wasmApi.compile === 'function'
                  ? await wasmApi.compile(persisted.wasmBytes)
                  : new wasmApi.Module(persisted.wasmBytes);
              const hydrated: CpuCompiledArtifact = {
                module: modHandle,
                wasmBytes: persisted.wasmBytes.byteLength,
                blockCount: persisted.blockCount,
                tier: persisted.tier,
                ...(persisted.usesTailCall !== undefined
                  ? { usesTailCall: persisted.usesTailCall }
                  : {}),
                ...(persisted.entryCycles !== undefined
                  ? { entryCycles: persisted.entryCycles }
                  : {}),
                ...(persisted.usedFlashMemories !== undefined
                  ? { usedFlashMemories: persisted.usedFlashMemories }
                  : {}),
              };
              if (!this.modules.has(key)) {
                if (this.modules.size >= MAX_CACHED_MODULES) {
                  const oldest = this.modules.keys().next().value;
                  if (oldest !== undefined) {
                    this.modules.delete(oldest);
                    this.snapshots.delete(oldest);
                    this.evictions++;
                  }
                }
                this.modules.set(key, hydrated);
                this.snapshots.set(key, persisted);
              }
              this.persistentHits++;
              return hydrated;
            } catch {
              // Corrupted persisted entry: recompile cleanly
            }
          }
        }

        const bytes = buildBytes();
        if (bytes === undefined || bytes.byteLength > defaultBudget) return undefined;
        const modHandle =
          typeof wasmApi.compile === 'function'
            ? await wasmApi.compile(bytes)
            : new wasmApi.Module(bytes);
        const compiled: CpuCompiledArtifact = {
          ...meta,
          module: modHandle,
          wasmBytes: bytes.byteLength,
        };
        this.asyncCompiles++;
        this.set(key, compiled, bytes);
        return compiled;
      } finally {
        this.pendingAsync.delete(key);
      }
    })();

    this.pendingAsync.set(key, promise);
    return promise;
  }

  stats(): CpuWasmArtifactStats {
    return {
      compiledTier1: this.compiledTier1,
      compiledTier2: this.compiledTier2,
      moduleCacheHits: this.hits,
      moduleCacheMisses: this.misses,
      moduleEntries: this.modules.size,
      evictions: this.evictions,
    };
  }
}

function wasmTypeOfKind(kind: CpuValKind | number): ValType {
  if (kind === 'i32' || kind === VAL_KIND_I32) return VAL_I32;
  if (kind === 'i64' || kind === VAL_KIND_I64) return VAL_I64;
  if (kind === 'f32' || kind === VAL_KIND_F32) return VAL_F32;
  return VAL_F64;
}

function emitLoadFromArena(w: ByteWriter, type: string, byteOffset: number): void {
  w.i32Const(0);
  switch (type) {
    case 'u8':
      w.i32Load8U(byteOffset);
      break;
    case 'u16':
      w.i32Load16U(byteOffset);
      break;
    case 'u32':
      w.i32Load(byteOffset);
      break;
    case 'u64':
      w.i64Load(byteOffset);
      break;
    case 'f32':
      w.f32Load(byteOffset);
      break;
    case 'f64':
      w.f64Load(byteOffset);
      break;
  }
}

function emitStoreToArena(
  w: ByteWriter,
  type: string,
  byteOffset: number,
  emitVal: () => void,
): void {
  w.i32Const(0);
  emitVal();
  switch (type) {
    case 'u8':
      w.i32Store8(byteOffset);
      break;
    case 'u16':
      w.i32Store16(byteOffset);
      break;
    case 'u32':
      w.i32Store(byteOffset);
      break;
    case 'u64':
      w.i64Store(byteOffset);
      break;
    case 'f32':
      w.f32Store(byteOffset);
      break;
    case 'f64':
      w.f64Store(byteOffset);
      break;
  }
}

function emitLocalGet(w: ByteWriter, idx: number): void {
  w.u8(OP_LOCAL_GET);
  w.u32(idx);
}
function emitLocalSet(w: ByteWriter, idx: number): void {
  w.u8(OP_LOCAL_SET);
  w.u32(idx);
}
function emitLocalTee(w: ByteWriter, idx: number): void {
  w.u8(OP_LOCAL_TEE);
  w.u32(idx);
}
function emitResultSet(w: ByteWriter, loc: number): void {
  if (loc >= 0) {
    emitLocalSet(w, loc);
  } else {
    w.u8(OP_DROP);
  }
}

/** Pushes `mem[ccb + CCB_ATTENTION_OFF] | (mem[ccb + CCB_IRQ_PENDING_OFF] & mem[ccb + CCB_IRQ_ENABLED_OFF])`. */
function emitLoadAttentionOrIrq(w: ByteWriter, ccb: number): void {
  w.i32Const(0);
  w.i32Load(ccb + CCB_ATTENTION_OFF);
  w.i32Const(0);
  w.i32Load(ccb + CCB_IRQ_PENDING_OFF);
  w.i32Const(0);
  w.i32Load(ccb + CCB_IRQ_ENABLED_OFF);
  w.u8(OP_I32_AND);
  w.u8(OP_I32_OR);
}

interface ImportSlots {
  mmioRead32: number;
  mmioRead64: number;
  mmioWrite32: number;
  mmioWrite64: number;
  writePin: number;
  trap: number;
  memFill: number;
  memCopy: number;
}

interface LocalAllocator {
  readonly locals: ValType[];
  alloc(type: ValType): number;
}

function createLocalAllocator(paramCount = 0): LocalAllocator {
  const locals: ValType[] = [];
  return {
    locals,
    alloc(type: ValType): number {
      const idx = paramCount + locals.length;
      locals.push(type);
      return idx;
    },
  };
}

interface LocalPool {
  readonly i32: number[];
  readonly i64: number[];
  readonly f32: number[];
  readonly f64: number[];
}

function createLocalPool(): LocalPool {
  return { i32: [], i64: [], f32: [], f64: [] };
}

interface DeferredFlagWrite {
  readonly flagIdx: number;
  readonly valId: number;
}

interface BlockFlagOptPlan {
  readonly deadFlagOp: Uint8Array;
  readonly sunkOp: Uint8Array;
  readonly deferredFlagWrites: readonly DeferredFlagWrite[];
  readonly deferredSunkOps: readonly number[];
}

interface RegionFlagLiveness {
  readonly words: number;
  readonly liveIn: readonly Uint32Array[];
  readonly blockPlans: readonly BlockFlagOptPlan[];
}

function makeFlagMask(words: number, flagCount: number, fillAll: boolean): Uint32Array {
  const m = new Uint32Array(words);
  if (fillAll && flagCount > 0) {
    for (let f = 0; f < flagCount; f++) {
      m[f >>> 5]! |= 1 << (f & 31);
    }
  }
  return m;
}

function hasFlagBit(mask: Uint32Array, f: number): boolean {
  return (mask[f >>> 5]! & (1 << (f & 31))) !== 0;
}

function setFlagBit(mask: Uint32Array, f: number): void {
  mask[f >>> 5]! |= 1 << (f & 31);
}

function clearFlagBit(mask: Uint32Array, f: number): void {
  mask[f >>> 5]! &= ~(1 << (f & 31));
}

function orFlagMask(dst: Uint32Array, src: Uint32Array): boolean {
  let changed = false;
  for (let w = 0; w < dst.length; w++) {
    const prev = dst[w]!;
    const next = (prev | src[w]!) >>> 0;
    if (next !== prev) {
      dst[w] = next;
      changed = true;
    }
  }
  return changed;
}

function computeMissingFlagMask(
  words: number,
  deferred: readonly DeferredFlagWrite[],
  alreadyLive: Uint32Array,
): Uint32Array | null {
  let anyMissing = false;
  const mask = new Uint32Array(words);
  for (const fw of deferred) {
    if (!hasFlagBit(alreadyLive, fw.flagIdx)) {
      setFlagBit(mask, fw.flagIdx);
      anyMissing = true;
    }
  }
  return anyMissing ? mask : null;
}

function isPureFlagFeedOp(op: CpuOp): boolean {
  return (
    (op >= CpuOp.ADD_I32 && op <= CpuOp.BITCAST_F64_TO_I64) ||
    op === CpuOp.SELECT ||
    op === CpuOp.COPY
  );
}

function isFlagBarrierLoadStore(
  layout: CpuArenaLayout,
  tape: Int32Array,
  base: number,
  op: CpuOp,
  constI32: ReadonlyMap<number, number>,
): boolean {
  if (op === CpuOp.LOAD) {
    const space = layout.spaces[tape[base + 3]!]!;
    if (space.unmappedFault) return true;
    if (space.directMode) return false;
    const addrCv = constI32.get(tape[base + 2]!);
    if (addrCv !== undefined) {
      const constAddr = (addrCv & space.addressMask) >>> 0;
      const width = unpackMemWidth(tape[base + 4]!);
      if (findStaticRange(space, constAddr, width) !== undefined) return false;
    }
    return true;
  }
  if (op === CpuOp.STORE) {
    const space = layout.spaces[tape[base + 1]!]!;
    if (space.unmappedFault) return true;
    if (space.directMode) {
      return !space.directWritable || space.directExecutable;
    }
    const addrCv = constI32.get(tape[base + 2]!);
    if (addrCv !== undefined) {
      const constAddr = (addrCv & space.addressMask) >>> 0;
      const width = unpackMemWidth(tape[base + 4]!);
      const range = findStaticRange(space, constAddr, width);
      if (isDirectWritableRange(range)) return false;
    }
    return true;
  }
  return false;
}

/**
 * Computes inter-block backward flag liveness over a Tier-2 region (or self-looping block)
 * and identifies redundant/deferred flag writes & pure flag-feeding SSA ops that can be
 * eliminated on hot intra-region edges and materialized only on architectural exits.
 */
function analyzeRegionFlagLiveness(
  layout: CpuArenaLayout,
  core: CpuCoreLayout,
  blocks: readonly CpuBlock[],
  blockIndexByPc: ReadonlyMap<number, number>,
): RegionFlagLiveness | undefined {
  const F = core.flags.length;
  const N = blocks.length;
  if (F === 0 || N === 0) return undefined;

  let hasInternalEdge = N >= 2;
  if (!hasInternalEdge) {
    const blk0 = blocks[0]!;
    for (const t of blk0.targets) {
      if (blockIndexByPc.has(t >>> 0)) {
        hasInternalEdge = true;
        break;
      }
    }
  }
  if (!hasInternalEdge) return undefined;

  const words = (F + 31) >>> 5;
  const allMask = makeFlagMask(words, F, true);
  const liveIn: Uint32Array[] = Array.from({ length: N }, () => new Uint32Array(words));

  // Precompute per-block constI32 maps and mayExitAtMark barriers
  const blockConstI32: Map<number, number>[] = new Array(N);
  const blockMayExitAtMark: Uint8Array[] = new Array(N);
  for (let bIdx = 0; bIdx < N; bIdx++) {
    const blk = blocks[bIdx]!;
    const { tape, opCount } = blk;
    const constMap = new Map<number, number>();
    const mayExit = new Uint8Array(opCount);
    let pendingExit = false;
    for (let i = 0; i < opCount; i++) {
      const base = i * IR_STRIDE;
      const op = tape[base]! as CpuOp;
      if (op === CpuOp.CONST_I32) {
        constMap.set(tape[base + 1]!, tape[base + 2]! | 0);
      } else if (op === CpuOp.COPY) {
        const v = constMap.get(tape[base + 2]!);
        if (v !== undefined) constMap.set(tape[base + 1]!, v);
      } else if (
        op === CpuOp.WRITE_PIN ||
        op === CpuOp.LOAD_LINK ||
        op === CpuOp.STORE_COND ||
        op === CpuOp.ATOMIC_CMPSWAP ||
        op === CpuOp.MEM_COPY
      ) {
        pendingExit = true;
      } else if (op === CpuOp.LOAD || op === CpuOp.STORE) {
        if (isFlagBarrierLoadStore(layout, tape, base, op, constMap)) pendingExit = true;
      } else if (op === CpuOp.INSN_MARK && pendingExit) {
        mayExit[i] = 1;
      }
    }
    blockConstI32[bIdx] = constMap;
    blockMayExitAtMark[bIdx] = mayExit;
  }

  // Backward fixed-point bitvector liveness across the region CFG
  const scratch = new Uint32Array(words);
  for (let iter = 0; iter < N * 4 + 4; iter++) {
    let anyChanged = false;
    for (let bIdx = N - 1; bIdx >= 0; bIdx--) {
      const blk = blocks[bIdx]!;
      const { tape, opCount } = blk;
      const constMap = blockConstI32[bIdx]!;
      const mayExit = blockMayExitAtMark[bIdx]!;
      scratch.fill(0);
      let insideIfDepth = 0;

      for (let i = opCount - 1; i >= 0; i--) {
        const base = i * IR_STRIDE;
        const op = tape[base]! as CpuOp;
        if (op === CpuOp.NOP) continue;
        if (op === CpuOp.INSN_MARK) {
          if (mayExit[i] !== 0) orFlagMask(scratch, allMask);
          continue;
        }
        if (op === CpuOp.END_IF) {
          insideIfDepth++;
          continue;
        }
        if (op === CpuOp.ELSE) continue;
        if (op === CpuOp.IF) {
          insideIfDepth--;
          continue;
        }
        if (op === CpuOp.TRAP || op === CpuOp.SLEEP || op === CpuOp.HALT || op === CpuOp.JUMP) {
          orFlagMask(scratch, allMask);
          continue;
        }
        if (op === CpuOp.BRANCH || op === CpuOp.FALLTHROUGH) {
          const tIdx = blockIndexByPc.get(tape[base + 2]! >>> 0);
          orFlagMask(scratch, tIdx !== undefined ? liveIn[tIdx]! : allMask);
          continue;
        }
        if (op === CpuOp.COND_BRANCH) {
          const tIdx = blockIndexByPc.get(tape[base + 3]! >>> 0);
          const fIdx = blockIndexByPc.get(tape[base + 4]! >>> 0);
          orFlagMask(scratch, tIdx !== undefined ? liveIn[tIdx]! : allMask);
          orFlagMask(scratch, fIdx !== undefined ? liveIn[fIdx]! : allMask);
          continue;
        }
        if (op === CpuOp.WRITE_FLAG) {
          if (insideIfDepth === 0) clearFlagBit(scratch, tape[base + 1]!);
          continue;
        }
        if (op === CpuOp.READ_FLAG) {
          setFlagBit(scratch, tape[base + 2]!);
          continue;
        }
        if (
          op === CpuOp.WRITE_PIN ||
          op === CpuOp.LOAD_LINK ||
          op === CpuOp.STORE_COND ||
          op === CpuOp.ATOMIC_CMPSWAP
        ) {
          orFlagMask(scratch, allMask);
          continue;
        }
        if (op === CpuOp.LOAD || op === CpuOp.STORE) {
          if (isFlagBarrierLoadStore(layout, tape, base, op, constMap)) {
            orFlagMask(scratch, allMask);
          }
        }
      }

      if (orFlagMask(liveIn[bIdx]!, scratch)) {
        anyChanged = true;
      }
    }
    if (!anyChanged) break;
  }

  // Per-block dead/deferred flag selection and pure-op sinking
  const blockPlans: BlockFlagOptPlan[] = new Array(N);
  for (let bIdx = 0; bIdx < N; bIdx++) {
    const blk = blocks[bIdx]!;
    const { tape, opCount, valCount } = blk;
    const deadFlagOp = new Uint8Array(opCount);
    const sunkOp = new Uint8Array(opCount);

    if (opCount === 0) {
      blockPlans[bIdx] = {
        deadFlagOp,
        sunkOp,
        deferredFlagWrites: [],
        deferredSunkOps: [],
      };
      continue;
    }

    const lastBase = (opCount - 1) * IR_STRIDE;
    const termOp = tape[lastBase]! as CpuOp;
    let canDeferToEnd = false;
    let termTargetsAllLive = true;
    if (termOp === CpuOp.BRANCH || termOp === CpuOp.FALLTHROUGH) {
      const tIdx = blockIndexByPc.get(tape[lastBase + 2]! >>> 0);
      if (tIdx !== undefined) {
        canDeferToEnd = true;
        const tLive = liveIn[tIdx]!;
        for (let f = 0; f < F; f++) {
          if (!hasFlagBit(tLive, f)) {
            termTargetsAllLive = false;
            break;
          }
        }
      }
    } else if (termOp === CpuOp.COND_BRANCH) {
      const tIdx = blockIndexByPc.get(tape[lastBase + 3]! >>> 0);
      const fIdx = blockIndexByPc.get(tape[lastBase + 4]! >>> 0);
      if (tIdx !== undefined || fIdx !== undefined) {
        canDeferToEnd = true;
        const tLive = tIdx !== undefined ? liveIn[tIdx]! : allMask;
        const fLive = fIdx !== undefined ? liveIn[fIdx]! : allMask;
        for (let f = 0; f < F; f++) {
          if (!hasFlagBit(tLive, f) || !hasFlagBit(fLive, f)) {
            termTargetsAllLive = false;
            break;
          }
        }
      }
    }

    const constMap = blockConstI32[bIdx]!;
    const mayExit = blockMayExitAtMark[bIdx]!;
    const blocked = makeFlagMask(words, F, !canDeferToEnd || termTargetsAllLive);
    const deferredByFlag = new Map<number, DeferredFlagWrite>();

    if (canDeferToEnd && !termTargetsAllLive) {
      let insideIfDepth = 0;
      const tLive =
        termOp === CpuOp.COND_BRANCH
          ? blockIndexByPc.get(tape[lastBase + 3]! >>> 0) !== undefined
            ? liveIn[blockIndexByPc.get(tape[lastBase + 3]! >>> 0)!]!
            : allMask
          : liveIn[blockIndexByPc.get(tape[lastBase + 2]! >>> 0)!]!;
      const fLive =
        termOp === CpuOp.COND_BRANCH
          ? blockIndexByPc.get(tape[lastBase + 4]! >>> 0) !== undefined
            ? liveIn[blockIndexByPc.get(tape[lastBase + 4]! >>> 0)!]!
            : allMask
          : tLive;

      for (let i = opCount - 2; i >= 0; i--) {
        const base = i * IR_STRIDE;
        const op = tape[base]! as CpuOp;
        if (op === CpuOp.NOP) continue;
        if (op === CpuOp.INSN_MARK) {
          if (mayExit[i] !== 0) orFlagMask(blocked, allMask);
          continue;
        }
        if (op === CpuOp.END_IF) {
          insideIfDepth++;
          continue;
        }
        if (op === CpuOp.ELSE) continue;
        if (op === CpuOp.IF) {
          insideIfDepth--;
          continue;
        }
        if (
          op === CpuOp.BRANCH ||
          op === CpuOp.FALLTHROUGH ||
          op === CpuOp.COND_BRANCH ||
          op === CpuOp.JUMP ||
          op === CpuOp.TRAP ||
          op === CpuOp.SLEEP ||
          op === CpuOp.HALT ||
          op === CpuOp.WRITE_PIN ||
          op === CpuOp.LOAD_LINK ||
          op === CpuOp.STORE_COND ||
          op === CpuOp.ATOMIC_CMPSWAP
        ) {
          orFlagMask(blocked, allMask);
          continue;
        }
        if (op === CpuOp.LOAD || op === CpuOp.STORE) {
          if (isFlagBarrierLoadStore(layout, tape, base, op, constMap)) {
            orFlagMask(blocked, allMask);
          }
          continue;
        }
        if (op === CpuOp.READ_FLAG) {
          setFlagBit(blocked, tape[base + 2]!);
          continue;
        }
        if (op === CpuOp.WRITE_FLAG) {
          const f = tape[base + 1]!;
          if (insideIfDepth === 0 && !hasFlagBit(blocked, f)) {
            if (deferredByFlag.has(f)) {
              // Overwritten later in the same block before any read or barrier
              deadFlagOp[i] = 1;
            } else if (!hasFlagBit(tLive, f) || !hasFlagBit(fLive, f)) {
              deferredByFlag.set(f, { flagIdx: f, valId: tape[base + 2]! });
              deadFlagOp[i] = 1;
            } else {
              setFlagBit(blocked, f);
            }
          } else {
            setFlagBit(blocked, f);
          }
        }
      }
    }

    const deferredFlagWrites = [...deferredByFlag.values()].sort((x, y) => x.flagIdx - y.flagIdx);
    const deferredSunkOps: number[] = [];

    if (deferredFlagWrites.length > 0) {
      const hotUseCount = new Int32Array(valCount);
      for (let i = 0; i < opCount; i++) {
        if (deadFlagOp[i] !== 0) continue;
        const base = i * IR_STRIDE;
        const op = tape[base]! as CpuOp;
        if (op === CpuOp.NOP || op === CpuOp.INSN_MARK) continue;
        if (hasValArgA(op) && tape[base + 2]! >= 0) hotUseCount[tape[base + 2]!]!++;
        if (hasValArgB(op) && tape[base + 3]! >= 0) hotUseCount[tape[base + 3]!]!++;
        if (hasValArgC(op) && tape[base + 4]! >= 0) hotUseCount[tape[base + 4]!]!++;
        if (op === CpuOp.TRAP) {
          if (tape[base + 3]! >= 0) hotUseCount[tape[base + 3]!]!++;
          if (tape[base + 4]! >= 0) hotUseCount[tape[base + 4]!]!++;
        } else if (op === CpuOp.ATOMIC_CMPSWAP) {
          hotUseCount[tape[base + 4]! >>> 12]!++;
        }
      }

      const neededForDeferred = new Uint8Array(valCount);
      for (const fw of deferredFlagWrites) neededForDeferred[fw.valId] = 1;

      for (let i = opCount - 2; i >= 0; i--) {
        if (deadFlagOp[i] !== 0) continue;
        const base = i * IR_STRIDE;
        const op = tape[base]! as CpuOp;
        const r = tape[base + 1]!;
        if (isPureFlagFeedOp(op) && hotUseCount[r]! === 0) {
          sunkOp[i] = 1;
          if (neededForDeferred[r] !== 0) {
            deferredSunkOps.push(i);
            if (hasValArgA(op) && tape[base + 2]! >= 0) neededForDeferred[tape[base + 2]!] = 1;
            if (hasValArgB(op) && tape[base + 3]! >= 0) neededForDeferred[tape[base + 3]!] = 1;
            if (hasValArgC(op) && tape[base + 4]! >= 0) neededForDeferred[tape[base + 4]!] = 1;
          }
        }
      }
      deferredSunkOps.reverse();
    }

    blockPlans[bIdx] = {
      deadFlagOp,
      sunkOp,
      deferredFlagWrites,
      deferredSunkOps,
    };
  }

  return { words, liveIn, blockPlans };
}

interface BlockSsaPlan {
  readonly vMap: Int32Array;
  readonly constDefOp: Int32Array;
}

/**
 * Computes per-block SSA constant definitions and liveness-driven local-slot
 * assignments pooled across all blocks in the module.
 *
 * Values defined before a structured `IF` and used inside `IF..END_IF` have
 * their last-use extended through the enclosing `END_IF` so neither arm can
 * clobber an outer value.
 */
function allocateBlockSsaLocals(
  block: CpuBlock,
  alloc: LocalAllocator,
  pool: LocalPool,
  flagPlan?: BlockFlagOptPlan,
): BlockSsaPlan {
  const { tape, opCount, valCount, valKinds } = block;
  const vMap = new Int32Array(valCount).fill(-1);
  const constDefOp = new Int32Array(valCount).fill(-1);
  if (valCount === 0 || opCount === 0) {
    return { vMap, constDefOp };
  }

  // Pass 0: match lexical IF .. END_IF pairs
  const endOfIf = new Int32Array(opCount).fill(-1);
  const matchStack: number[] = [];
  for (let i = 0; i < opCount; i++) {
    const op = tape[i * IR_STRIDE]! as CpuOp;
    if (op === CpuOp.IF) {
      matchStack.push(i);
    } else if (op === CpuOp.END_IF) {
      const openIdx = matchStack.pop();
      if (openIdx !== undefined) {
        endOfIf[openIdx] = i;
      }
    }
  }

  // Pass 1: identify constant SSA values, def depths, and conservative last-use indices
  const defOp = new Int32Array(valCount).fill(-1);
  const defDepth = new Int32Array(valCount).fill(-1);
  const lastUseOp = new Int32Array(valCount).fill(-1);
  const ifEndStack: number[] = [];

  const markUse = (valId: number, opIdx: number): void => {
    if (valId < 0 || valId >= valCount) return;
    if (constDefOp[valId]! >= 0) return;
    let u = opIdx;
    const dd = defDepth[valId]!;
    if (dd >= 0 && dd < ifEndStack.length) {
      const outerEnd = ifEndStack[dd]!;
      if (outerEnd > u) u = outerEnd;
    }
    if (u > lastUseOp[valId]!) {
      lastUseOp[valId] = u;
    }
  };

  for (let i = 0; i < opCount; i++) {
    const base = i * IR_STRIDE;
    const op = tape[base]! as CpuOp;
    const r = tape[base + 1]!;
    const a = tape[base + 2]!;
    const b = tape[base + 3]!;
    const c = tape[base + 4]!;

    if (op === CpuOp.NOP || op === CpuOp.INSN_MARK) continue;

    if (op === CpuOp.IF) {
      markUse(a, i);
      const endIdx = endOfIf[i]!;
      ifEndStack.push(endIdx >= 0 ? endIdx : opCount - 1);
      continue;
    }
    if (op === CpuOp.ELSE) continue;
    if (op === CpuOp.END_IF) {
      ifEndStack.pop();
      continue;
    }

    if (
      op === CpuOp.CONST_I32 ||
      op === CpuOp.CONST_I64 ||
      op === CpuOp.CONST_F32 ||
      op === CpuOp.CONST_F64
    ) {
      constDefOp[r] = i;
      continue;
    }

    if (op === CpuOp.COPY) {
      if (a >= 0 && a < valCount && constDefOp[a]! >= 0) {
        constDefOp[r] = constDefOp[a]!;
        continue;
      }
      if (flagPlan !== undefined && flagPlan.sunkOp[i] !== 0) {
        continue;
      }
      markUse(a, i);
      defOp[r] = i;
      defDepth[r] = ifEndStack.length;
      continue;
    }

    if (flagPlan !== undefined && (flagPlan.deadFlagOp[i] !== 0 || flagPlan.sunkOp[i] !== 0)) {
      continue;
    }

    if (hasValArgA(op)) markUse(a, i);
    if (hasValArgB(op)) markUse(b, i);
    if (hasValArgC(op) && c >= 0) markUse(c, i);
    if (op === CpuOp.TRAP) {
      if (b >= 0) markUse(b, i);
      if (c >= 0) markUse(c, i);
    } else if (op === CpuOp.ATOMIC_CMPSWAP) {
      markUse(c >>> 12, i);
    }

    if (isValueOp(op)) {
      defOp[r] = i;
      defDepth[r] = ifEndStack.length;
      if (op === CpuOp.ATOMIC_CMPSWAP && lastUseOp[r]! < i) {
        // ATOMIC_CMPSWAP reads vMap[r] internally right after emitSpaceLoad
        lastUseOp[r] = i;
      }
    }
  }

  if (flagPlan !== undefined && flagPlan.deferredFlagWrites.length > 0) {
    const exitIdx = opCount - 1;
    for (const opIdx of flagPlan.deferredSunkOps) {
      const base = opIdx * IR_STRIDE;
      const op = tape[base]! as CpuOp;
      const r = tape[base + 1]!;
      const a = tape[base + 2]!;
      const b = tape[base + 3]!;
      const c = tape[base + 4]!;
      if (hasValArgA(op)) markUse(a, exitIdx);
      if (hasValArgB(op)) markUse(b, exitIdx);
      if (hasValArgC(op) && c >= 0) markUse(c, exitIdx);
      if (constDefOp[r]! < 0) {
        defOp[r] = exitIdx;
        defDepth[r] = 0;
        lastUseOp[r] = exitIdx;
      }
    }
    for (const fw of flagPlan.deferredFlagWrites) {
      markUse(fw.valId, exitIdx);
    }
  }

  // Pass 2: linear scan over live intervals releasing dead slots to kind-specific free lists
  const expireHead = new Int32Array(opCount).fill(-1);
  const nextExpire = new Int32Array(valCount).fill(-1);
  for (let v = 0; v < valCount; v++) {
    if (constDefOp[v]! >= 0) continue;
    const d = defOp[v]!;
    const u = lastUseOp[v]!;
    if (d < 0 || u < d) continue;
    nextExpire[v] = expireHead[u]!;
    expireHead[u] = v;
  }

  const slotPoolIdx = new Int32Array(valCount).fill(-1);
  const freeI32: number[] = [];
  const freeI64: number[] = [];
  const freeF32: number[] = [];
  const freeF64: number[] = [];
  let usedI32 = 0;
  let usedI64 = 0;
  let usedF32 = 0;
  let usedF64 = 0;

  const allocSlot = (r: number) => {
    const k = valKinds[r]!;
    let poolIdx: number;
    if (k === VAL_KIND_I32) {
      poolIdx = freeI32.length > 0 ? freeI32.pop()! : usedI32++;
      if (poolIdx >= pool.i32.length) pool.i32.push(alloc.alloc(VAL_I32));
      vMap[r] = pool.i32[poolIdx]!;
    } else if (k === VAL_KIND_I64) {
      poolIdx = freeI64.length > 0 ? freeI64.pop()! : usedI64++;
      if (poolIdx >= pool.i64.length) pool.i64.push(alloc.alloc(VAL_I64));
      vMap[r] = pool.i64[poolIdx]!;
    } else if (k === VAL_KIND_F32) {
      poolIdx = freeF32.length > 0 ? freeF32.pop()! : usedF32++;
      if (poolIdx >= pool.f32.length) pool.f32.push(alloc.alloc(VAL_F32));
      vMap[r] = pool.f32[poolIdx]!;
    } else {
      poolIdx = freeF64.length > 0 ? freeF64.pop()! : usedF64++;
      if (poolIdx >= pool.f64.length) pool.f64.push(alloc.alloc(VAL_F64));
      vMap[r] = pool.f64[poolIdx]!;
    }
    slotPoolIdx[r] = poolIdx;
  };

  for (let i = 0; i < opCount; i++) {
    const base = i * IR_STRIDE;
    const op = tape[base]! as CpuOp;
    const r = tape[base + 1]!;

    if (
      op !== CpuOp.NOP &&
      op !== CpuOp.INSN_MARK &&
      op !== CpuOp.CONST_I32 &&
      op !== CpuOp.CONST_I64 &&
      op !== CpuOp.CONST_F32 &&
      op !== CpuOp.CONST_F64 &&
      (flagPlan === undefined || (flagPlan.deadFlagOp[i] === 0 && flagPlan.sunkOp[i] === 0)) &&
      isValueOp(op) &&
      constDefOp[r]! < 0 &&
      lastUseOp[r]! >= i
    ) {
      allocSlot(r);
    }

    if (i === opCount - 1 && flagPlan !== undefined && flagPlan.deferredSunkOps.length > 0) {
      for (const opIdx of flagPlan.deferredSunkOps) {
        const sr = tape[opIdx * IR_STRIDE + 1]!;
        if (constDefOp[sr]! < 0 && vMap[sr]! < 0) {
          allocSlot(sr);
        }
      }
    }

    let exp = expireHead[i]!;
    while (exp >= 0) {
      const poolIdx = slotPoolIdx[exp]!;
      const k = valKinds[exp]!;
      if (k === VAL_KIND_I32) freeI32.push(poolIdx);
      else if (k === VAL_KIND_I64) freeI64.push(poolIdx);
      else if (k === VAL_KIND_F32) freeF32.push(poolIdx);
      else freeF64.push(poolIdx);
      exp = nextExpire[exp]!;
    }
  }

  return { vMap, constDefOp };
}

/**
 * Greedily linearizes a multi-block Tier-2 region starting from `blocks[0]` along hot
 * fallthrough/branch chains so intra-region forward transitions fall straight through
 * or branch directly without `br_table` dispatch overhead.
 */
function linearizeRegionBlocks(blocks: readonly CpuBlock[]): readonly CpuBlock[] {
  if (blocks.length <= 2) return blocks;
  const byPc = new Map<number, number>();
  for (let i = 0; i < blocks.length; i++) byPc.set(blocks[i]!.entryPc >>> 0, i);
  const visited = new Uint8Array(blocks.length);
  const ordered: CpuBlock[] = [];

  const placeTraceFrom = (startIdx: number): void => {
    let cur = startIdx;
    while (cur >= 0 && visited[cur] === 0) {
      visited[cur] = 1;
      const blk = blocks[cur]!;
      ordered.push(blk);
      let nextIdx = -1;
      if (blk.opCount > 0) {
        const lastBase = (blk.opCount - 1) * IR_STRIDE;
        const termOp = blk.tape[lastBase]! as CpuOp;
        if (termOp === CpuOp.FALLTHROUGH || termOp === CpuOp.BRANCH) {
          const t = byPc.get(blk.tape[lastBase + 2]! >>> 0);
          if (t !== undefined && visited[t] === 0) nextIdx = t;
        } else if (termOp === CpuOp.COND_BRANCH) {
          // Prefer fallthrough/false or true unvisited successor to linearize diamonds
          const fTarget = byPc.get(blk.tape[lastBase + 4]! >>> 0);
          const tTarget = byPc.get(blk.tape[lastBase + 3]! >>> 0);
          if (fTarget !== undefined && visited[fTarget] === 0) nextIdx = fTarget;
          else if (tTarget !== undefined && visited[tTarget] === 0) nextIdx = tTarget;
        }
      }
      cur = nextIdx;
    }
  };

  placeTraceFrom(0);
  for (let i = 1; i < blocks.length; i++) {
    if (visited[i] === 0) placeTraceFrom(i);
  }
  return ordered;
}

/** Computes which registers & flags can be safely promoted to Wasm locals for the region. */
function analyzePromotedSlots(
  core: CpuCoreLayout,
  blocks: readonly CpuBlock[],
  mmioProfiles?: ReadonlyMap<number, CpuMmioProfile>,
): {
  readonly regLocals: ReadonlyMap<number, number>;
  readonly aliasRootLocals: ReadonlyMap<number, number>;
  readonly flagLocals: ReadonlyMap<number, number>;
  readonly writtenRegs: ReadonlySet<number>;
  readonly writtenAliasRoots: ReadonlySet<number>;
  readonly writtenFlags: ReadonlySet<number>;
} {
  const touchedRegs = new Set<number>();
  const touchedFlags = new Set<number>();
  const rawWrittenRegs = new Set<number>();
  const rawWrittenFlags = new Set<number>();

  for (const block of blocks) {
    const { tape, opCount } = block;
    for (let i = 0; i < opCount; i++) {
      const base = i * IR_STRIDE;
      const op = tape[base]! as CpuOp;
      if (op === CpuOp.READ_REG) touchedRegs.add(tape[base + 2]!);
      else if (op === CpuOp.WRITE_REG) {
        const r = tape[base + 1]!;
        touchedRegs.add(r);
        rawWrittenRegs.add(r);
      } else if (op === CpuOp.READ_FLAG) touchedFlags.add(tape[base + 2]!);
      else if (op === CpuOp.WRITE_FLAG) {
        const f = tape[base + 1]!;
        touchedFlags.add(f);
        rawWrittenFlags.add(f);
      }
    }
    if (block.loopFold?.kind === 'affine') {
      touchedRegs.add(block.loopFold.regIndex);
      rawWrittenRegs.add(block.loopFold.regIndex);
      if (block.loopFold.auxRegIndex >= 0) {
        touchedRegs.add(block.loopFold.auxRegIndex);
        rawWrittenRegs.add(block.loopFold.auxRegIndex);
      }
      if (block.loopFold.flagWrites !== undefined) {
        for (const fw of block.loopFold.flagWrites) {
          touchedFlags.add(fw.flagIndex);
          rawWrittenFlags.add(fw.flagIndex);
        }
      }
    } else if (block.loopFold?.kind === 'memfill') {
      touchedRegs.add(block.loopFold.cntRegIndex);
      touchedRegs.add(block.loopFold.ptrRegIndex);
      rawWrittenRegs.add(block.loopFold.cntRegIndex);
      rawWrittenRegs.add(block.loopFold.ptrRegIndex);
      if (!block.loopFold.valueIsConst) touchedRegs.add(block.loopFold.valueRegIndex);
      if (block.loopFold.flagWrites !== undefined) {
        for (const fw of block.loopFold.flagWrites) {
          touchedFlags.add(fw.flagIndex);
          rawWrittenFlags.add(fw.flagIndex);
        }
      }
    } else if (block.loopFold?.kind === 'memcopy') {
      touchedRegs.add(block.loopFold.srcRegIndex);
      touchedRegs.add(block.loopFold.dstRegIndex);
      touchedRegs.add(block.loopFold.cntRegIndex);
      rawWrittenRegs.add(block.loopFold.srcRegIndex);
      rawWrittenRegs.add(block.loopFold.dstRegIndex);
      rawWrittenRegs.add(block.loopFold.cntRegIndex);
    } else if (block.loopFold?.kind === 'mem_affine' && block.loopFold.addrMode !== 'const') {
      touchedRegs.add(block.loopFold.addrRegIndex);
    } else if (block.loopFold?.kind === 'simd') {
      const sf = block.loopFold;
      touchedRegs.add(sf.cntRegIndex);
      if (sf.cntLimitRegIndex >= 0) touchedRegs.add(sf.cntLimitRegIndex);
      for (const ind of sf.inductions) {
        touchedRegs.add(ind.regIndex);
        rawWrittenRegs.add(ind.regIndex);
      }
      for (const red of sf.reductions) {
        touchedRegs.add(red.regIndex);
        rawWrittenRegs.add(red.regIndex);
      }
      for (const inv of sf.invariantRegs) touchedRegs.add(inv.regIndex);
      for (const acc of sf.memAccesses) {
        if (acc.baseRegIndex >= 0) touchedRegs.add(acc.baseRegIndex);
        if (acc.idxRegIndex >= 0) touchedRegs.add(acc.idxRegIndex);
      }
    }
  }

  // Inline MMIO fragments can also write promoted registers/flags
  if (mmioProfiles !== undefined && mmioProfiles.size > 0) {
    for (const prof of mmioProfiles.values()) {
      const inline = prof.inline;
      if (inline === undefined) continue;
      const t = inline.tape;
      for (let i = 0; i < t.length; i += IR_STRIDE) {
        const op = t[i]! as CpuOp;
        if (op === CpuOp.WRITE_REG) rawWrittenRegs.add(t[i + 1]!);
        else if (op === CpuOp.WRITE_FLAG) rawWrittenFlags.add(t[i + 1]!);
      }
    }
  }

  // Group touched registers by alias root; single-member groups promote directly,
  // multi-member alias groups promote the shared root register to a single Wasm local.
  const regByAliasBase = new Map<number, number[]>();
  for (const r of touchedRegs) {
    const reg = core.registers[r]!;
    if (reg.constZero) continue;
    const base = reg.aliasBaseIndex >= 0 ? reg.aliasBaseIndex : r;
    let list = regByAliasBase.get(base);
    if (list === undefined) {
      list = [];
      regByAliasBase.set(base, list);
    }
    list.push(r);
  }

  const regLocals = new Map<number, number>();
  const aliasRootLocals = new Map<number, number>();
  const writtenRegs = new Set<number>();
  const writtenAliasRoots = new Set<number>();
  for (const [baseIdx, group] of regByAliasBase) {
    if (group.length === 1) {
      const regIdx = group[0]!;
      regLocals.set(regIdx, -1); // placeholder; assigned real local index below
      if (rawWrittenRegs.has(regIdx)) writtenRegs.add(regIdx);
    } else if (group.length > 1) {
      aliasRootLocals.set(baseIdx, -1); // promote root storage for bitfield shift+mask access
      if (group.some((r) => rawWrittenRegs.has(r))) writtenAliasRoots.add(baseIdx);
    }
  }

  const flagLocals = new Map<number, number>();
  const writtenFlags = new Set<number>();
  for (const f of touchedFlags) {
    flagLocals.set(f, -1);
    if (rawWrittenFlags.has(f)) writtenFlags.add(f);
  }

  return {
    regLocals,
    aliasRootLocals,
    flagLocals,
    writtenRegs,
    writtenAliasRoots,
    writtenFlags,
  };
}

function fnvMixU32(h: number, v: number): number {
  return Math.imul(h ^ (v >>> 0), 0x01000193) >>> 0;
}

function condOpHashCode(op: CpuAffineCondOp): number {
  switch (op) {
    case 'ne':
      return 1;
    case 'ltu':
      return 2;
    case 'leu':
      return 3;
    case 'gtu':
      return 4;
    case 'geu':
      return 5;
    case 'lts':
      return 6;
    case 'les':
      return 7;
    case 'gts':
      return 8;
    case 'ges':
      return 9;
  }
}

function hashAffineFlagWrites(
  h: number,
  flagOp: 'add' | 'sub' | undefined,
  flagImm: number | undefined,
  flagWrites: readonly { readonly flagIndex: number; readonly kind: string }[] | undefined,
): number {
  h = fnvMixU32(h, flagOp === 'add' ? 1 : flagOp === 'sub' ? 2 : 0);
  h = fnvMixU32(h, flagImm ?? 0);
  h = fnvMixU32(h, flagWrites?.length ?? 0);
  if (flagWrites !== undefined) {
    for (const fw of flagWrites) {
      h = fnvMixU32(h, fw.flagIndex);
      h = fnvMixU32(
        h,
        fw.kind === 'n'
          ? 1
          : fw.kind === 'z'
            ? 2
            : fw.kind === 'sub_c_not_borrow'
              ? 3
              : fw.kind === 'sub_borrow'
                ? 4
                : fw.kind === 'sub_ovf'
                  ? 5
                  : fw.kind === 'add_carry'
                    ? 6
                    : fw.kind === 'add_ovf'
                      ? 7
                      : fw.kind === 'const0'
                        ? 8
                        : 9,
      );
    }
  }
  return h;
}

function hashLoopFold(h: number, fold: CpuLoopFoldPlan | undefined): number {
  if (fold === undefined) return fnvMixU32(h, 0);
  h = fnvMixU32(
    h,
    fold.kind === 'spin'
      ? 1
      : fold.kind === 'affine'
        ? 2
        : fold.kind === 'memfill'
          ? 3
          : fold.kind === 'mem_affine'
            ? 4
            : fold.kind === 'memcopy'
              ? 5
              : 6,
  );
  h = fnvMixU32(h, fold.loopCycles);
  if (fold.kind === 'affine') {
    h = fnvMixU32(h, fold.regIndex);
    h = fnvMixU32(h, fold.step);
    h = fnvMixU32(h, fold.limit);
    h = fnvMixU32(h, fold.mask);
    h = fnvMixU32(h, condOpHashCode(fold.condOp));
    h = fnvMixU32(h, fold.auxRegIndex);
    h = fnvMixU32(h, fold.auxDelta);
    h = fnvMixU32(h, fold.auxMask);
    h = hashAffineFlagWrites(h, fold.flagOp, fold.flagImm, fold.flagWrites);
  } else if (fold.kind === 'memfill') {
    h = fnvMixU32(h, fold.ptrRegIndex);
    h = fnvMixU32(h, fold.cntRegIndex);
    h = fnvMixU32(h, fold.ptrStep);
    h = fnvMixU32(h, fold.cntStep);
    h = fnvMixU32(h, fold.cntLimit);
    h = fnvMixU32(h, fold.cntMask);
    h = fnvMixU32(h, fold.spaceIndex);
    h = fnvMixU32(h, fold.width);
    h = fnvMixU32(h, fold.valueConst);
    h = fnvMixU32(h, fold.valueIsConst ? 1 : 0);
    h = fnvMixU32(h, fold.valueRegIndex);
    h = hashAffineFlagWrites(h, fold.flagOp, fold.flagImm, fold.flagWrites);
  } else if (fold.kind === 'memcopy') {
    h = fnvMixU32(h, fold.srcRegIndex);
    h = fnvMixU32(h, fold.dstRegIndex);
    h = fnvMixU32(h, fold.cntRegIndex);
    h = fnvMixU32(h, fold.ptrStep);
    h = fnvMixU32(h, fold.cntStep);
    h = fnvMixU32(h, fold.cntLimit);
    h = fnvMixU32(h, fold.cntMask);
    h = fnvMixU32(h, condOpHashCode(fold.cntCondOp));
    h = fnvMixU32(h, fold.srcSpaceIndex);
    h = fnvMixU32(h, fold.dstSpaceIndex);
    h = fnvMixU32(h, fold.width);
    h = fnvMixU32(h, fold.srcMask);
    h = fnvMixU32(h, fold.dstMask);
  } else if (fold.kind === 'mem_affine') {
    h = fnvMixU32(h, fold.spaceIndex);
    h = fnvMixU32(h, fold.width);
    h = fnvMixU32(h, fold.addrMode === 'const' ? 1 : fold.addrMode === 'reg_mask_or' ? 2 : 3);
    h = fnvMixU32(h, fold.addrRegIndex);
    h = fnvMixU32(h, fold.addrMask);
    h = fnvMixU32(h, fold.addrImm);
    h = fnvMixU32(h, fold.step);
    h = fnvMixU32(h, fold.limit);
    h = fnvMixU32(h, fold.mask);
  } else if (fold.kind === 'simd') {
    h = fnvMixU32(h, fold.lanes);
    h = fnvMixU32(
      h,
      fold.laneMode === 'i8x16'
        ? 1
        : fold.laneMode === 'i16x8'
          ? 2
          : fold.laneMode === 'i16x8_dot'
            ? 3
            : 4,
    );
    h = fnvMixU32(h, fold.cntRegIndex);
    h = fnvMixU32(h, fold.cntStep);
    h = fnvMixU32(h, fold.cntLimit);
    h = fnvMixU32(h, fold.cntLimitRegIndex);
    h = fnvMixU32(h, fold.cntMask);
    h = fnvMixU32(h, condOpHashCode(fold.cntCondOp));
    h = fnvMixU32(h, fold.inductions.length);
    h = fnvMixU32(h, fold.reductions.length);
    h = fnvMixU32(h, fold.memAccesses.length);
  }
  return h;
}

const f64HashScratch = new Float64Array(1);
const f64HashU32 = new Uint32Array(f64HashScratch.buffer);

function hashBlockIr(block: CpuBlock): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const header = [
    block.entryPc,
    block.opCount,
    block.valCount,
    block.f64Count,
    block.totalCycles,
    block.instructionCount,
  ];
  for (let i = 0; i < header.length; i++) {
    const v = header[i]! >>> 0;
    h1 = fnvMixU32(h1, v);
    h2 = (Math.imul(h2 + v, 0x85ebca6b) ^ (h2 >>> 13)) >>> 0;
  }
  const tape = block.tape;
  const len = block.opCount * IR_STRIDE;
  for (let i = 0; i < len; i++) {
    const v = tape[i]! >>> 0;
    h1 = fnvMixU32(h1, v);
    h2 = (Math.imul(h2 + v, 0x85ebca6b) ^ (h2 >>> 13)) >>> 0;
  }
  for (let i = 0; i < block.f64Count; i++) {
    f64HashScratch[0] = block.f64Pool[i]!;
    const lo = f64HashU32[0]!;
    const hi = f64HashU32[1]!;
    h1 = fnvMixU32(fnvMixU32(h1, lo), hi);
    h2 = (Math.imul(h2 + lo + hi, 0x85ebca6b) ^ (h2 >>> 13)) >>> 0;
  }
  h1 = hashLoopFold(h1, block.loopFold);
  return `${h1.toString(16)}_${h2.toString(16)}`;
}

interface HoistedTlbAccess {
  readonly blockIdx: number;
  readonly opIdx: number;
  readonly isWrite: boolean;
  readonly width: 1 | 2 | 4 | 8;
  readonly effOff: number;
}

interface HoistedTlbGroup {
  readonly space: CpuSpaceLayout;
  readonly baseKind: 'const' | 'ptr' | 'idx';
  readonly baseReg: number;
  readonly constBase: number;
  readonly idxReg: number;
  readonly scale: number;
  readonly step: number;
  readonly idxStep: number;
  readonly minAccessOff: number;
  readonly spanMinus1: number;
  readonly needsRead: boolean;
  readonly needsWrite: boolean;
  readonly alignChecks: readonly { readonly width: number; readonly offMod: number }[];
  readonly accesses: readonly HoistedTlbAccess[];
}

interface StripMinedLoopPlan {
  readonly headerIdx: number;
  readonly loopBlockIndices: readonly number[]; // topological order starting at headerIdx
  readonly loopBlockSet: ReadonlySet<number>;
  readonly exitBlockK: number; // index inside loopBlockIndices
  readonly exitPc: number;
  readonly cntRegIndex: number;
  readonly cntStep: number;
  readonly cntMask: number;
  readonly condOp: CpuAffineCondOp;
  readonly isPreUpdateCmp: boolean;
  readonly limitIsReg: boolean;
  readonly cntLimit: number;
  readonly limitRegIndex: number;
  readonly uniformAccounting: boolean;
  readonly iterCycles: number;
  readonly maxIterCycles: number;
  readonly iterInsns: number;
  readonly hoistedGroups: readonly HoistedTlbGroup[];
  readonly accessGroupByOp: ReadonlyMap<string, number>; // `${blockIdx}:${opIdx}` -> groupIdx
}

function isPow2Minus1U32(mask: number): boolean {
  const u = mask >>> 0;
  if (u === 0) return false;
  if (u === 0xffff_ffff) return true;
  return (u & ((u + 1) >>> 0)) === 0;
}

function regNaturalMaskForLoop(reg: CpuCoreLayout['registers'][number]): number {
  if (reg.type === 'u8') return 0xff;
  if (reg.type === 'u16') return 0xffff;
  return 0xffff_ffff;
}

function flipLoopCondOp(op: CpuAffineCondOp | 'eq'): CpuAffineCondOp | 'eq' {
  switch (op) {
    case 'eq':
      return 'eq';
    case 'ne':
      return 'ne';
    case 'ltu':
      return 'gtu';
    case 'leu':
      return 'geu';
    case 'gtu':
      return 'ltu';
    case 'geu':
      return 'leu';
    case 'lts':
      return 'gts';
    case 'les':
      return 'ges';
    case 'gts':
      return 'lts';
    case 'ges':
      return 'les';
  }
}

function invertLoopCondOp(op: CpuAffineCondOp | 'eq'): CpuAffineCondOp | 'eq' {
  switch (op) {
    case 'eq':
      return 'ne';
    case 'ne':
      return 'eq';
    case 'ltu':
      return 'geu';
    case 'leu':
      return 'gtu';
    case 'gtu':
      return 'leu';
    case 'geu':
      return 'ltu';
    case 'lts':
      return 'ges';
    case 'les':
      return 'gts';
    case 'gts':
      return 'les';
    case 'ges':
      return 'lts';
  }
}

function cpuOpToLoopCondOp(op: CpuOp): CpuAffineCondOp | 'eq' | undefined {
  switch (op) {
    case CpuOp.EQ_I32:
      return 'eq';
    case CpuOp.NE_I32:
      return 'ne';
    case CpuOp.LTU_I32:
      return 'ltu';
    case CpuOp.LEU_I32:
      return 'leu';
    case CpuOp.GTU_I32:
      return 'gtu';
    case CpuOp.GEU_I32:
      return 'geu';
    case CpuOp.LTS_I32:
      return 'lts';
    case CpuOp.LES_I32:
      return 'les';
    case CpuOp.GTS_I32:
      return 'gts';
    case CpuOp.GES_I32:
      return 'ges';
    default:
      return undefined;
  }
}

function validateLoopMonotone(
  condOp: CpuAffineCondOp,
  step: number,
  limit: number,
  mask: number,
  limitIsReg: boolean,
): CpuAffineCondOp | undefined {
  const uMask = mask >>> 0;
  if (!isPow2Minus1U32(uMask)) return undefined;
  if (step === 0 || (step & uMask) === 0) return undefined;

  if (condOp === 'ne') {
    if (!limitIsReg && (limit & ~uMask) >>> 0 !== 0) return undefined;
    return 'ne';
  }

  if (limitIsReg) {
    if (uMask !== 0xffff_ffff) return undefined;
    if (condOp === 'ltu' || condOp === 'leu' || condOp === 'lts' || condOp === 'les') {
      return step > 0 ? condOp : undefined;
    }
    return step < 0 ? condOp : undefined;
  }

  let effectiveOp = condOp;
  if (uMask < 0xffff_ffff) {
    const sLimit = limit | 0;
    if (effectiveOp === 'lts') {
      if (sLimit <= 0) return undefined;
      effectiveOp = 'ltu';
    } else if (effectiveOp === 'les') {
      if (sLimit < 0) return undefined;
      effectiveOp = 'leu';
    } else if (effectiveOp === 'gts') {
      if (sLimit < 0) return undefined;
      effectiveOp = 'gtu';
    } else if (effectiveOp === 'ges') {
      if (sLimit <= 0) return undefined;
      effectiveOp = 'geu';
    }
  }

  const uLimit = limit >>> 0;
  if (effectiveOp === 'ltu' || effectiveOp === 'leu') {
    const effLimit = effectiveOp === 'leu' ? uLimit + 1 : uLimit;
    if (effLimit === 0 || effLimit > uMask) return undefined;
    const exitWidth = uMask - effLimit + 1;
    return step > 0 && step <= exitWidth ? effectiveOp : undefined;
  }
  if (effectiveOp === 'gtu' || effectiveOp === 'geu') {
    if (effectiveOp === 'geu' && uLimit === 0) return undefined;
    const effLimit = effectiveOp === 'geu' ? uLimit - 1 : uLimit;
    if (effLimit >= uMask) return undefined;
    const absStep = -step >>> 0;
    const exitWidth = effLimit + 1;
    return step < 0 && absStep <= exitWidth ? effectiveOp : undefined;
  }

  const sLimit = limit | 0;
  if (effectiveOp === 'lts' || effectiveOp === 'les') {
    if (effectiveOp === 'les' && sLimit === 0x7fff_ffff) return undefined;
    if (effectiveOp === 'lts' && sLimit === -2147483648) return undefined;
    const effLimit = effectiveOp === 'les' ? sLimit + 1 : sLimit;
    const exitWidth = 0x7fff_ffff - effLimit + 1;
    return step > 0 && step <= exitWidth ? effectiveOp : undefined;
  }
  if (effectiveOp === 'ges' && sLimit === -2147483648) return undefined;
  if (effectiveOp === 'gts' && sLimit === 0x7fff_ffff) return undefined;
  const effLimit = effectiveOp === 'ges' ? sLimit - 1 : sLimit;
  const absStep = -step >>> 0;
  const exitWidth = effLimit - -2147483648 + 1;
  return step < 0 && absStep <= exitWidth ? effectiveOp : undefined;
}

/**
 * Recognizes counted inner loops (single-block or multi-block Tier-2 natural loops)
 * eligible for 16-iteration strip-mining with coalesced cycle/attention accounting
 * and hoisted Soft-TLB page-span validation.
 */
function analyzeStripMinedLoops(
  layout: CpuArenaLayout,
  core: CpuCoreLayout,
  blocks: readonly CpuBlock[],
  blockIndexByPc: ReadonlyMap<number, number>,
  mmioProfiles?: ReadonlyMap<number, CpuMmioProfile>,
): ReadonlyMap<number, StripMinedLoopPlan> {
  const result = new Map<number, StripMinedLoopPlan>();
  const N = blocks.length;
  if (N === 0) return result;

  // Precompute block eligibility and CFG successors/predecessors
  const blockEligible = new Uint8Array(N);
  const succs: number[][] = Array.from({ length: N }, () => []);
  const preds: number[][] = Array.from({ length: N }, () => []);

  for (let bIdx = 0; bIdx < N; bIdx++) {
    const blk = blocks[bIdx]!;
    if (blk.loopFold !== undefined || blk.opCount === 0 || blk.hasDynamicJump) continue;
    const { tape, opCount } = blk;
    let ok = true;
    let ifDepth = 0;
    for (let i = 0; i < opCount; i++) {
      const base = i * IR_STRIDE;
      const op = tape[base]! as CpuOp;
      if (op === CpuOp.IF) ifDepth++;
      else if (op === CpuOp.END_IF) ifDepth--;
      if (
        op === CpuOp.WRITE_PIN ||
        op === CpuOp.TRAP ||
        op === CpuOp.SLEEP ||
        op === CpuOp.HALT ||
        op === CpuOp.JUMP ||
        op === CpuOp.READ_PIN ||
        op === CpuOp.NOW_PS ||
        op === CpuOp.LOAD_LINK ||
        op === CpuOp.STORE_COND ||
        op === CpuOp.ATOMIC_CMPSWAP ||
        op === CpuOp.MEM_COPY
      ) {
        ok = false;
        break;
      }
      if (
        i < opCount - 1 &&
        (op === CpuOp.BRANCH || op === CpuOp.FALLTHROUGH || op === CpuOp.COND_BRANCH)
      ) {
        ok = false;
        break;
      }
    }
    const lastOp = tape[(opCount - 1) * IR_STRIDE]! as CpuOp;
    if (
      !ok ||
      ifDepth !== 0 ||
      (lastOp !== CpuOp.BRANCH && lastOp !== CpuOp.FALLTHROUGH && lastOp !== CpuOp.COND_BRANCH)
    ) {
      continue;
    }
    blockEligible[bIdx] = 1;
  }

  for (let bIdx = 0; bIdx < N; bIdx++) {
    const blk = blocks[bIdx]!;
    if (blk.opCount === 0) continue;
    const lastBase = (blk.opCount - 1) * IR_STRIDE;
    const lastOp = blk.tape[lastBase]! as CpuOp;
    const addEdge = (tPc: number) => {
      const tIdx = blockIndexByPc.get(tPc >>> 0);
      if (tIdx !== undefined) {
        if (!succs[bIdx]!.includes(tIdx)) succs[bIdx]!.push(tIdx);
        if (!preds[tIdx]!.includes(bIdx)) preds[tIdx]!.push(bIdx);
      }
    };
    if (lastOp === CpuOp.BRANCH || lastOp === CpuOp.FALLTHROUGH) {
      addEdge(blk.tape[lastBase + 2]!);
    } else if (lastOp === CpuOp.COND_BRANCH) {
      addEdge(blk.tape[lastBase + 3]!);
      addEdge(blk.tape[lastBase + 4]!);
    }
  }

  // Build register overlap map (bitmask / list of overlapping registers per regIdx)
  const regCount = core.registers.length;
  const regOverlaps: number[][] = Array.from({ length: regCount }, () => []);
  for (let r = 0; r < regCount; r++) {
    const reg = core.registers[r]!;
    const rBase = reg.aliasBaseIndex >= 0 ? reg.aliasBaseIndex : r;
    for (let o = 0; o < regCount; o++) {
      const other = core.registers[o]!;
      const oBase = other.aliasBaseIndex >= 0 ? other.aliasBaseIndex : o;
      if (rBase === oBase) {
        const rEnd = reg.byteOffset + reg.byteSize;
        const oEnd = other.byteOffset + other.byteSize;
        if (reg.byteOffset < oEnd && other.byteOffset < rEnd) {
          regOverlaps[r]!.push(o);
        }
      }
    }
  }

  const assigned = new Uint8Array(N);

  for (let hIdx = 0; hIdx < N; hIdx++) {
    if (assigned[hIdx] !== 0 || blockEligible[hIdx] === 0) continue;

    // Collect backedge predecessors targeting hIdx
    const backPreds = preds[hIdx]!.filter((p) => p >= hIdx);
    if (backPreds.length === 0) continue;

    // Natural loop backward BFS from backPreds stopping at hIdx
    const loopSet = new Set<number>([hIdx]);
    const stack: number[] = [];
    for (const bp of backPreds) {
      if (!loopSet.has(bp)) {
        loopSet.add(bp);
        stack.push(bp);
      }
    }
    let validLoop = true;
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const p of preds[cur]!) {
        if (!loopSet.has(p)) {
          loopSet.add(p);
          stack.push(p);
        }
      }
    }

    if (loopSet.size > 8) continue;
    for (const b of loopSet) {
      if (assigned[b] !== 0 || blockEligible[b] === 0) {
        validLoop = false;
        break;
      }
      if (b !== hIdx) {
        if (b === 0) {
          validLoop = false;
          break;
        }
        for (const p of preds[b]!) {
          if (!loopSet.has(p)) {
            validLoop = false;
            break;
          }
        }
      }
      if (!validLoop) break;
    }
    if (!validLoop) continue;

    // Topological sort of loopSet with backedges to hIdx removed
    const inDeg = new Map<number, number>();
    for (const b of loopSet) inDeg.set(b, 0);
    for (const b of loopSet) {
      for (const s of succs[b]!) {
        if (loopSet.has(s) && s !== hIdx) {
          inDeg.set(s, inDeg.get(s)! + 1);
        }
      }
    }
    if (inDeg.get(hIdx)! !== 0) continue;

    const topo: number[] = [];
    const ready: number[] = [hIdx];
    while (ready.length > 0) {
      const u = ready.shift()!;
      topo.push(u);
      for (const s of succs[u]!) {
        if (loopSet.has(s) && s !== hIdx) {
          const d = inDeg.get(s)! - 1;
          inDeg.set(s, d);
          if (d === 0) ready.push(s);
        }
      }
    }
    if (topo.length !== loopSet.size) continue; // nested inner cycle

    const m = topo.length;
    const topoIdxOf = new Map<number, number>();
    topo.forEach((b, k) => topoIdxOf.set(b, k));

    // Check exits: must have exactly 1 COND_BRANCH leaving loopSet
    let exitBlockK = -1;
    let exitPc = 0;
    let stayPc = 0;
    let exitOnTrue = false;
    let exitCount = 0;
    const hasBackedgeToH = new Uint8Array(m);

    for (let k = 0; k < m; k++) {
      const blk = blocks[topo[k]!]!;
      const lastBase = (blk.opCount - 1) * IR_STRIDE;
      const lastOp = blk.tape[lastBase]! as CpuOp;
      if (lastOp === CpuOp.BRANCH || lastOp === CpuOp.FALLTHROUGH) {
        const tPc = blk.tape[lastBase + 2]! >>> 0;
        const tIdx = blockIndexByPc.get(tPc);
        if (tIdx === undefined || !loopSet.has(tIdx)) {
          exitCount += 2; // unconditional exit invalidates loop
        } else if (tIdx === hIdx) {
          hasBackedgeToH[k] = 1;
        }
      } else if (lastOp === CpuOp.COND_BRANCH) {
        const tPc = blk.tape[lastBase + 3]! >>> 0;
        const fPc = blk.tape[lastBase + 4]! >>> 0;
        const tIdx = blockIndexByPc.get(tPc);
        const fIdx = blockIndexByPc.get(fPc);
        const tIn = tIdx !== undefined && loopSet.has(tIdx);
        const fIn = fIdx !== undefined && loopSet.has(fIdx);
        if (!tIn && !fIn) {
          exitCount += 2;
        } else if (tIn && !fIn) {
          exitCount++;
          exitBlockK = k;
          exitPc = fPc;
          stayPc = tPc;
          exitOnTrue = false;
        } else if (!tIn && fIn) {
          exitCount++;
          exitBlockK = k;
          exitPc = tPc;
          stayPc = fPc;
          exitOnTrue = true;
        }
        if (tIdx === hIdx || fIdx === hIdx) hasBackedgeToH[k] = 1;
      }
    }
    if (exitCount !== 1 || exitBlockK < 0) continue;

    // Compute alwaysExec[k] (cut-vertex separating 0 from all backedges to H)
    const alwaysExec = new Uint8Array(m);
    alwaysExec[0] = 1;
    for (let k = 1; k < m; k++) {
      const seen = new Uint8Array(m);
      const dfs = [0];
      seen[0] = 1;
      let reachesBack = false;
      while (dfs.length > 0) {
        const cur = dfs.pop()!;
        if (hasBackedgeToH[cur] !== 0) {
          reachesBack = true;
          break;
        }
        for (const s of succs[topo[cur]!]!) {
          const sk = topoIdxOf.get(s);
          if (sk !== undefined && sk !== 0 && sk !== k && seen[sk] === 0) {
            seen[sk] = 1;
            dfs.push(sk);
          }
        }
      }
      if (!reachesBack) alwaysExec[k] = 1;
    }
    if (alwaysExec[exitBlockK] === 0) continue;

    // Compute min/max cycles & insns across DAG paths from 0 to backedges
    const minCyc = new Int32Array(m).fill(0x3fff_ffff);
    const maxCyc = new Int32Array(m).fill(0);
    const minIns = new Int32Array(m).fill(0x3fff_ffff);
    const maxIns = new Int32Array(m).fill(0);
    minCyc[0] = blocks[topo[0]!]!.totalCycles;
    maxCyc[0] = blocks[topo[0]!]!.totalCycles;
    minIns[0] = blocks[topo[0]!]!.instructionCount;
    maxIns[0] = blocks[topo[0]!]!.instructionCount;
    for (let k = 0; k < m; k++) {
      for (const s of succs[topo[k]!]!) {
        const sk = topoIdxOf.get(s);
        if (sk === undefined || sk <= k) continue;
        const sBlk = blocks[s]!;
        if (minCyc[k]! + sBlk.totalCycles < minCyc[sk]!) minCyc[sk] = minCyc[k]! + sBlk.totalCycles;
        if (maxCyc[k]! + sBlk.totalCycles > maxCyc[sk]!) maxCyc[sk] = maxCyc[k]! + sBlk.totalCycles;
        if (minIns[k]! + sBlk.instructionCount < minIns[sk]!)
          minIns[sk] = minIns[k]! + sBlk.instructionCount;
        if (maxIns[k]! + sBlk.instructionCount > maxIns[sk]!)
          maxIns[sk] = maxIns[k]! + sBlk.instructionCount;
      }
    }
    let minIterCycles = 0x3fff_ffff;
    let maxIterCycles = 0;
    let minIterInsns = 0x3fff_ffff;
    let maxIterInsns = 0;
    for (let k = 0; k < m; k++) {
      if (hasBackedgeToH[k] !== 0) {
        if (minCyc[k]! < minIterCycles) minIterCycles = minCyc[k]!;
        if (maxCyc[k]! > maxIterCycles) maxIterCycles = maxCyc[k]!;
        if (minIns[k]! < minIterInsns) minIterInsns = minIns[k]!;
        if (maxIns[k]! > maxIterInsns) maxIterInsns = maxIns[k]!;
      }
    }
    if (maxIterCycles <= 0 || STRIP_MINE_CHUNK * maxIterCycles > 0x3fff_ffff) continue;
    const uniformAccounting = minIterCycles === maxIterCycles && minIterInsns === maxIterInsns;

    // Build per-block valDefOp & constMap
    const blockValDef: Map<number, number>[] = new Array(m);
    const blockConstI32: Map<number, number>[] = new Array(m);
    for (let k = 0; k < m; k++) {
      const blk = blocks[topo[k]!]!;
      const defMap = new Map<number, number>();
      const cMap = new Map<number, number>();
      for (let i = 0; i < blk.opCount; i++) {
        const base = i * IR_STRIDE;
        const op = blk.tape[base]! as CpuOp;
        const r = blk.tape[base + 1]!;
        if (op === CpuOp.CONST_I32) {
          cMap.set(r, blk.tape[base + 2]! | 0);
          defMap.set(r, i);
        } else if (op === CpuOp.COPY) {
          const cv = cMap.get(blk.tape[base + 2]!);
          if (cv !== undefined) cMap.set(r, cv);
          defMap.set(r, i);
        } else if (isValueOp(op)) {
          defMap.set(r, i);
        }
      }
      blockValDef[k] = defMap;
      blockConstI32[k] = cMap;
    }

    // Track register writes across loopSet
    interface RegWriteRecord {
      readonly k: number;
      readonly opIdx: number;
      readonly valId: number;
      readonly uncond: boolean;
    }
    const writesByReg = new Map<number, RegWriteRecord[]>();
    for (let k = 0; k < m; k++) {
      const blk = blocks[topo[k]!]!;
      let ifDepth = 0;
      for (let i = 0; i < blk.opCount; i++) {
        const base = i * IR_STRIDE;
        const op = blk.tape[base]! as CpuOp;
        if (op === CpuOp.IF) ifDepth++;
        else if (op === CpuOp.END_IF) ifDepth--;
        else if (op === CpuOp.WRITE_REG) {
          const regIdx = blk.tape[base + 1]!;
          if (core.registers[regIdx]!.constZero) continue;
          let arr = writesByReg.get(regIdx);
          if (arr === undefined) {
            arr = [];
            writesByReg.set(regIdx, arr);
          }
          arr.push({
            k,
            opIdx: i,
            valId: blk.tape[base + 2]!,
            uncond: alwaysExec[k] !== 0 && ifDepth === 0,
          });
        }
      }
    }

    const resolveCopy = (k: number, valId: number): number => {
      const tape = blocks[topo[k]!]!.tape;
      const defMap = blockValDef[k]!;
      let cur = valId;
      for (let d = 0; d < 8; d++) {
        const idx = defMap.get(cur);
        if (idx === undefined || tape[idx * IR_STRIDE] !== CpuOp.COPY) break;
        cur = tape[idx * IR_STRIDE + 2]!;
      }
      return cur;
    };

    interface RegAffineInfo {
      readonly step: number;
      readonly mask: number;
      readonly writeK: number;
      readonly writeOpIdx: number;
      readonly valId: number;
    }
    const regAffine = new Map<number, RegAffineInfo>();
    const regInvariant = new Set<number>();

    for (let r = 0; r < regCount; r++) {
      const reg = core.registers[r]!;
      if (reg.constZero) continue;
      let anyOverlapWritten = false;
      for (const o of regOverlaps[r]!) {
        if (writesByReg.has(o)) {
          anyOverlapWritten = true;
          break;
        }
      }
      if (!anyOverlapWritten) {
        regInvariant.add(r);
        continue;
      }
      if (reg.kind !== 'i32') continue;
      const ws = writesByReg.get(r);
      if (ws === undefined || ws.length !== 1) continue;
      // Ensure no OTHER overlapping alias of r is written
      let otherAliasWritten = false;
      for (const o of regOverlaps[r]!) {
        if (o !== r && writesByReg.has(o)) {
          otherAliasWritten = true;
          break;
        }
      }
      if (otherAliasWritten) continue;
      const wr = ws[0]!;
      if (!wr.uncond) continue;
      // Check if wr.valId in block wr.k matches `(READ_REG(r) + step) & mask`
      const blk = blocks[topo[wr.k]!]!;
      const tape = blk.tape;
      const defMap = blockValDef[wr.k]!;
      const cMap = blockConstI32[wr.k]!;
      let cur = resolveCopy(wr.k, wr.valId);
      let mask = 0xffff_ffff;
      let opIdx = defMap.get(cur);
      if (opIdx === undefined) continue;
      let base = opIdx * IR_STRIDE;
      let op = tape[base]! as CpuOp;
      if (op === CpuOp.AND_I32 || op === CpuOp.ZEXT8_I32 || op === CpuOp.ZEXT16_I32) {
        if (op === CpuOp.ZEXT8_I32) {
          mask = 0xff;
          cur = resolveCopy(wr.k, tape[base + 2]!);
        } else if (op === CpuOp.ZEXT16_I32) {
          mask = 0xffff;
          cur = resolveCopy(wr.k, tape[base + 2]!);
        } else {
          const mImm = cMap.get(tape[base + 3]!);
          if (mImm === undefined) continue;
          mask = mImm >>> 0;
          cur = resolveCopy(wr.k, tape[base + 2]!);
        }
        opIdx = defMap.get(cur);
        if (opIdx === undefined) continue;
        base = opIdx * IR_STRIDE;
        op = tape[base]! as CpuOp;
      }
      if (op !== CpuOp.ADD_I32 && op !== CpuOp.SUB_I32) continue;
      const lhsId = resolveCopy(wr.k, tape[base + 2]!);
      const rhsId = resolveCopy(wr.k, tape[base + 3]!);
      const lhsIdx = defMap.get(lhsId);
      const rhsImm = cMap.get(rhsId);
      let step: number | undefined;
      let readOpIdx = -1;
      if (
        lhsIdx !== undefined &&
        rhsImm !== undefined &&
        tape[lhsIdx * IR_STRIDE] === CpuOp.READ_REG
      ) {
        if (tape[lhsIdx * IR_STRIDE + 2]! === r) {
          readOpIdx = lhsIdx;
          step = op === CpuOp.ADD_I32 ? rhsImm | 0 : -rhsImm | 0;
        }
      } else if (op === CpuOp.ADD_I32) {
        const lhsImm = cMap.get(lhsId);
        const rhsIdx = defMap.get(rhsId);
        if (
          lhsImm !== undefined &&
          rhsIdx !== undefined &&
          tape[rhsIdx * IR_STRIDE] === CpuOp.READ_REG
        ) {
          if (tape[rhsIdx * IR_STRIDE + 2]! === r) {
            readOpIdx = rhsIdx;
            step = lhsImm | 0;
          }
        }
      }
      if (step === undefined || readOpIdx < 0 || readOpIdx >= wr.opIdx) continue;
      // Ensure READ_REG(r) in wr.k actually reads loop-entry value (no write to r in earlier block k < wr.k, already guaranteed since ws.length === 1)
      if ((mask & ~regNaturalMaskForLoop(reg)) >>> 0 !== 0) continue;
      regAffine.set(r, {
        step,
        mask: mask >>> 0,
        writeK: wr.k,
        writeOpIdx: wr.opIdx,
        valId: wr.valId,
      });
    }

    // Match exit condition on exitBlockK
    const exitBlk = blocks[topo[exitBlockK]!]!;
    const exitTape = exitBlk.tape;
    const exitDefMap = blockValDef[exitBlockK]!;
    const exitConstMap = blockConstI32[exitBlockK]!;
    const exitLastBase = (exitBlk.opCount - 1) * IR_STRIDE;
    const exitCondId = resolveCopy(exitBlockK, exitTape[exitLastBase + 2]!);
    const loopOnTrue = !exitOnTrue;

    const matchExitCond = ():
      | {
          readonly cmpLhsK: number;
          readonly cmpLhs: number;
          readonly limitIsReg: boolean;
          readonly limit: number;
          readonly limitReg: number;
          readonly condOp: CpuAffineCondOp;
        }
      | undefined => {
      // Also allow tracing READ_FLAG in exitBlockK back to WRITE_FLAG in exitBlockK or its unique predecessor
      const resolveCondNode = (
        k: number,
        vId: number,
      ): { readonly k: number; readonly opIdx: number } | undefined => {
        const idx = blockValDef[k]!.get(resolveCopy(k, vId));
        if (idx === undefined) return undefined;
        const t = blocks[topo[k]!]!.tape;
        if (t[idx * IR_STRIDE] === CpuOp.READ_FLAG) {
          const flagIdx = t[idx * IR_STRIDE + 2]!;
          for (let j = idx - 1; j >= 0; j--) {
            const jOp = t[j * IR_STRIDE]!;
            if (jOp === CpuOp.WRITE_FLAG && t[j * IR_STRIDE + 1]! === flagIdx) {
              const innerIdx = blockValDef[k]!.get(resolveCopy(k, t[j * IR_STRIDE + 2]!));
              return innerIdx !== undefined ? { k, opIdx: innerIdx } : undefined;
            }
          }
          // Check unique predecessor inside topo if k > 0
          const inPreds = preds[topo[k]!]!.filter((p) => topoIdxOf.has(p) && topoIdxOf.get(p)! < k);
          if (inPreds.length === 1) {
            const pk = topoIdxOf.get(inPreds[0]!)!;
            const pt = blocks[topo[pk]!]!.tape;
            for (let j = blocks[topo[pk]!]!.opCount - 1; j >= 0; j--) {
              if (pt[j * IR_STRIDE] === CpuOp.WRITE_FLAG && pt[j * IR_STRIDE + 1]! === flagIdx) {
                const innerIdx = blockValDef[pk]!.get(resolveCopy(pk, pt[j * IR_STRIDE + 2]!));
                return innerIdx !== undefined ? { k: pk, opIdx: innerIdx } : undefined;
              }
            }
          }
          return undefined;
        }
        return { k, opIdx: idx };
      };

      const node = resolveCondNode(exitBlockK, exitCondId);
      if (node !== undefined) {
        const nt = blocks[topo[node.k]!]!.tape;
        const nc = blockConstI32[node.k]!;
        const nd = blockValDef[node.k]!;
        const cBase = node.opIdx * IR_STRIDE;
        const cOp = nt[cBase]! as CpuOp;
        if (cOp === CpuOp.EQZ_I32) {
          const effOp = loopOnTrue ? 'eq' : 'ne';
          if (effOp === 'eq') return undefined;
          return {
            cmpLhsK: node.k,
            cmpLhs: resolveCopy(node.k, nt[cBase + 2]!),
            limitIsReg: false,
            limit: 0,
            limitReg: -1,
            condOp: effOp,
          };
        }
        const mappedOp = cpuOpToLoopCondOp(cOp);
        if (mappedOp !== undefined) {
          const aId = resolveCopy(node.k, nt[cBase + 2]!);
          const bId = resolveCopy(node.k, nt[cBase + 3]!);
          const rhsImm = nc.get(bId);
          const lhsImm = nc.get(aId);
          if (rhsImm !== undefined) {
            const effOp = loopOnTrue ? mappedOp : invertLoopCondOp(mappedOp);
            if (effOp === 'eq') return undefined;
            return {
              cmpLhsK: node.k,
              cmpLhs: aId,
              limitIsReg: false,
              limit: rhsImm >>> 0,
              limitReg: -1,
              condOp: effOp,
            };
          }
          if (lhsImm !== undefined) {
            const dirOp = flipLoopCondOp(mappedOp);
            const effOp = loopOnTrue ? dirOp : invertLoopCondOp(dirOp);
            if (effOp === 'eq') return undefined;
            return {
              cmpLhsK: node.k,
              cmpLhs: bId,
              limitIsReg: false,
              limit: lhsImm >>> 0,
              limitReg: -1,
              condOp: effOp,
            };
          }
          // Check if either side is READ_REG of an invariant register
          const bIdxOp = nd.get(bId);
          const aIdxOp = nd.get(aId);
          if (
            bIdxOp !== undefined &&
            nt[bIdxOp * IR_STRIDE] === CpuOp.READ_REG &&
            regInvariant.has(nt[bIdxOp * IR_STRIDE + 2]!)
          ) {
            const effOp = loopOnTrue ? mappedOp : invertLoopCondOp(mappedOp);
            if (effOp !== 'eq') {
              return {
                cmpLhsK: node.k,
                cmpLhs: aId,
                limitIsReg: true,
                limit: 0,
                limitReg: nt[bIdxOp * IR_STRIDE + 2]!,
                condOp: effOp,
              };
            }
          }
          if (
            aIdxOp !== undefined &&
            nt[aIdxOp * IR_STRIDE] === CpuOp.READ_REG &&
            regInvariant.has(nt[aIdxOp * IR_STRIDE + 2]!)
          ) {
            const dirOp = flipLoopCondOp(mappedOp);
            const effOp = loopOnTrue ? dirOp : invertLoopCondOp(dirOp);
            if (effOp !== 'eq') {
              return {
                cmpLhsK: node.k,
                cmpLhs: bId,
                limitIsReg: true,
                limit: 0,
                limitReg: nt[aIdxOp * IR_STRIDE + 2]!,
                condOp: effOp,
              };
            }
          }
        }
      }
      if (!loopOnTrue) return undefined;
      return {
        cmpLhsK: exitBlockK,
        cmpLhs: exitCondId,
        limitIsReg: false,
        limit: 0,
        limitReg: -1,
        condOp: 'ne',
      };
    };

    const condMatch = matchExitCond();
    if (condMatch === undefined) continue;
    void exitDefMap;
    void exitConstMap;

    // Match cmpLhs against one of the affine registers (either post-update valId or pre-update READ_REG)
    let cntRegIndex = -1;
    let cntInfo: RegAffineInfo | undefined;
    let isPreUpdateCmp = false;

    const cmpDefIdx = blockValDef[condMatch.cmpLhsK]!.get(condMatch.cmpLhs);
    const cmpTape = blocks[topo[condMatch.cmpLhsK]!]!.tape;
    if (cmpDefIdx !== undefined && cmpTape[cmpDefIdx * IR_STRIDE] === CpuOp.READ_REG) {
      const rIdx = cmpTape[cmpDefIdx * IR_STRIDE + 2]!;
      const info = regAffine.get(rIdx);
      if (info !== undefined) {
        const isBeforeWrite =
          condMatch.cmpLhsK < info.writeK ||
          (condMatch.cmpLhsK === info.writeK && cmpDefIdx < info.writeOpIdx);
        if (isBeforeWrite) {
          cntRegIndex = rIdx;
          cntInfo = info;
          isPreUpdateCmp = true;
        }
      }
    }
    if (cntInfo === undefined) {
      for (const [rIdx, info] of regAffine) {
        if (
          condMatch.cmpLhsK === info.writeK &&
          condMatch.cmpLhs === resolveCopy(info.writeK, info.valId)
        ) {
          cntRegIndex = rIdx;
          cntInfo = info;
          isPreUpdateCmp = false;
          break;
        }
      }
    }
    if (cntInfo === undefined || cntRegIndex < 0) continue;

    const effCondOp = validateLoopMonotone(
      condMatch.condOp,
      cntInfo.step,
      condMatch.limit,
      cntInfo.mask,
      condMatch.limitIsReg,
    );
    if (effCondOp === undefined) continue;

    // Analyze ALL memory accesses in loopSet and build hoisted Soft-TLB groups
    interface LinearForm {
      readonly constTerm: number;
      readonly baseReg: number;
      readonly idxReg: number;
      readonly scale: number;
    }
    const parseLinear = (
      k: number,
      valId: number,
      space: CpuSpaceLayout,
      depth: number,
    ): LinearForm | undefined => {
      if (depth > 6) return undefined;
      const blk = blocks[topo[k]!]!;
      const tape = blk.tape;
      const defMap = blockValDef[k]!;
      const cMap = blockConstI32[k]!;
      const cur = resolveCopy(k, valId);
      const opIdx = defMap.get(cur);
      if (opIdx === undefined) return undefined;
      const base = opIdx * IR_STRIDE;
      const op = tape[base]! as CpuOp;
      const a = tape[base + 2]!;
      const b = tape[base + 3]!;

      if (op === CpuOp.CONST_I32) {
        return { constTerm: a | 0, baseReg: -1, idxReg: -1, scale: 0 };
      }
      if (op === CpuOp.READ_REG) {
        const regIdx = a;
        const reg = core.registers[regIdx]!;
        if (reg.constZero || reg.kind !== 'i32') return undefined;
        if (regInvariant.has(regIdx)) {
          return { constTerm: 0, baseReg: regIdx, idxReg: -1, scale: 0 };
        }
        const info = regAffine.get(regIdx);
        if (info === undefined) return undefined;
        if (
          (info.mask & space.addressMask) >>> 0 !== space.addressMask >>> 0 ||
          regNaturalMaskForLoop(reg) < space.addressMask
        ) {
          return undefined;
        }
        const afterWrite = k > info.writeK || (k === info.writeK && opIdx > info.writeOpIdx);
        return {
          constTerm: afterWrite ? info.step : 0,
          baseReg: regIdx,
          idxReg: -1,
          scale: 0,
        };
      }
      if (op === CpuOp.AND_I32 || op === CpuOp.ZEXT8_I32 || op === CpuOp.ZEXT16_I32) {
        let mask: number | undefined;
        if (op === CpuOp.ZEXT8_I32) mask = 0xff;
        else if (op === CpuOp.ZEXT16_I32) mask = 0xffff;
        else mask = cMap.get(b);
        if (mask !== undefined && (mask & space.addressMask) >>> 0 === space.addressMask >>> 0) {
          return parseLinear(k, a, space, depth + 1);
        }
        return undefined;
      }
      if (op === CpuOp.SHL_I32 || op === CpuOp.MUL_I32) {
        const rhsImm = cMap.get(b);
        let sh = -1;
        let innerId = a;
        if (op === CpuOp.SHL_I32 && rhsImm !== undefined && rhsImm >= 0 && rhsImm <= 3) {
          sh = rhsImm;
        } else if (op === CpuOp.MUL_I32) {
          const powVal = rhsImm ?? cMap.get(a);
          innerId = rhsImm !== undefined ? a : b;
          if (powVal === 1) sh = 0;
          else if (powVal === 2) sh = 1;
          else if (powVal === 4) sh = 2;
          else if (powVal === 8) sh = 3;
        }
        if (sh < 0) return undefined;
        const inner = parseLinear(k, innerId, space, depth + 1);
        if (inner === undefined || inner.idxReg >= 0) return undefined;
        if (inner.baseReg < 0) {
          return {
            constTerm: (inner.constTerm << sh) | 0,
            baseReg: -1,
            idxReg: -1,
            scale: 0,
          };
        }
        const bInfo = regAffine.get(inner.baseReg);
        if (bInfo === undefined || bInfo.mask !== 0xffff_ffff) return undefined;
        return {
          constTerm: (inner.constTerm << sh) | 0,
          baseReg: -1,
          idxReg: inner.baseReg,
          scale: sh,
        };
      }
      if (op === CpuOp.ADD_I32 || op === CpuOp.SUB_I32) {
        const lf = parseLinear(k, a, space, depth + 1);
        const rf = parseLinear(k, b, space, depth + 1);
        if (lf === undefined || rf === undefined) return undefined;
        if (op === CpuOp.SUB_I32) {
          if (rf.baseReg >= 0 || rf.idxReg >= 0) return undefined;
          return {
            constTerm: (lf.constTerm - rf.constTerm) | 0,
            baseReg: lf.baseReg,
            idxReg: lf.idxReg,
            scale: lf.scale,
          };
        }
        // Combine lf + rf
        const constTerm = (lf.constTerm + rf.constTerm) | 0;
        const baseReg = lf.baseReg >= 0 ? lf.baseReg : rf.baseReg;
        if (lf.baseReg >= 0 && rf.baseReg >= 0) {
          // One invariant + one affine -> promote affine to idxReg (scale 0)
          const lInv = regInvariant.has(lf.baseReg);
          const rInv = regInvariant.has(rf.baseReg);
          if (lf.idxReg >= 0 || rf.idxReg >= 0) return undefined;
          if (lInv && !rInv) {
            return { constTerm, baseReg: lf.baseReg, idxReg: rf.baseReg, scale: 0 };
          }
          if (!lInv && rInv) {
            return { constTerm, baseReg: rf.baseReg, idxReg: lf.baseReg, scale: 0 };
          }
          return undefined;
        }
        const idxReg = lf.idxReg >= 0 ? lf.idxReg : rf.idxReg;
        if (lf.idxReg >= 0 && rf.idxReg >= 0) return undefined;
        const scale = lf.idxReg >= 0 ? lf.scale : rf.scale;
        if (baseReg >= 0 && idxReg >= 0 && !regInvariant.has(baseReg)) return undefined;
        return { constTerm, baseReg, idxReg, scale };
      }
      return undefined;
    };

    interface GroupBuilder {
      readonly space: CpuSpaceLayout;
      readonly baseKind: 'const' | 'ptr' | 'idx';
      readonly baseReg: number;
      readonly constBase: number;
      readonly idxReg: number;
      readonly scale: number;
      readonly step: number;
      readonly idxStep: number;
      readonly accesses: HoistedTlbAccess[];
      needsRead: boolean;
      needsWrite: boolean;
    }
    const groupsByKey = new Map<string, GroupBuilder>();
    let allMemOk = true;

    for (let k = 0; k < m && allMemOk; k++) {
      const bIdx = topo[k]!;
      const blk = blocks[bIdx]!;
      const tape = blk.tape;
      const cMap = blockConstI32[k]!;
      let curInsnPc = blk.entryPc >>> 0;

      for (let i = 0; i < blk.opCount; i++) {
        const base = i * IR_STRIDE;
        const op = tape[base]! as CpuOp;
        if (op === CpuOp.INSN_MARK) {
          curInsnPc = tape[base + 1]! >>> 0;
          continue;
        }
        if (op !== CpuOp.LOAD && op !== CpuOp.STORE) continue;
        const isWrite = op === CpuOp.STORE;
        const spaceIdx = isWrite ? tape[base + 1]! : tape[base + 3]!;
        const space = layout.spaces[spaceIdx]!;
        const width = unpackMemWidth(tape[base + 4]!);
        const addrId = tape[base + 2]!;

        if (space.directMode) {
          if (
            space.unmappedFault ||
            (isWrite && (!space.directWritable || space.directExecutable))
          ) {
            allMemOk = false;
            break;
          }
          continue;
        }

        const constCv = cMap.get(addrId);
        if (constCv !== undefined) {
          const cAddr = (constCv & space.addressMask) >>> 0;
          const range = findStaticRange(space, cAddr, width);
          if (range !== undefined) {
            if (isWrite && !isDirectWritableRange(range)) {
              allMemOk = false;
              break;
            }
            continue;
          }
          if (
            findExactMmioProfile(
              layout,
              mmioProfiles,
              spaceIdx,
              cAddr,
              width,
              isWrite,
              curInsnPc,
            ) !== undefined
          ) {
            allMemOk = false;
            break;
          }
          const pageBase = (cAddr & ~(space.pageSize - 1)) >>> 0;
          const key = `const:${spaceIdx}:${pageBase}`;
          let grp = groupsByKey.get(key);
          if (grp === undefined) {
            grp = {
              space,
              baseKind: 'const',
              baseReg: -1,
              constBase: pageBase,
              idxReg: -1,
              scale: 0,
              step: 0,
              idxStep: 0,
              accesses: [],
              needsRead: false,
              needsWrite: false,
            };
            groupsByKey.set(key, grp);
          }
          grp.accesses.push({
            blockIdx: bIdx,
            opIdx: i,
            isWrite,
            width,
            effOff: (cAddr - pageBase) | 0,
          });
          if (isWrite) grp.needsWrite = true;
          else grp.needsRead = true;
          continue;
        }

        const lf = parseLinear(k, addrId, space, 0);
        if (lf === undefined) {
          allMemOk = false;
          break;
        }
        if (lf.baseReg < 0 && lf.idxReg < 0) {
          const cAddr = (lf.constTerm & space.addressMask) >>> 0;
          const pageBase = (cAddr & ~(space.pageSize - 1)) >>> 0;
          const key = `const:${spaceIdx}:${pageBase}`;
          let grp = groupsByKey.get(key);
          if (grp === undefined) {
            grp = {
              space,
              baseKind: 'const',
              baseReg: -1,
              constBase: pageBase,
              idxReg: -1,
              scale: 0,
              step: 0,
              idxStep: 0,
              accesses: [],
              needsRead: false,
              needsWrite: false,
            };
            groupsByKey.set(key, grp);
          }
          grp.accesses.push({
            blockIdx: bIdx,
            opIdx: i,
            isWrite,
            width,
            effOff: (cAddr - pageBase) | 0,
          });
          if (isWrite) grp.needsWrite = true;
          else grp.needsRead = true;
        } else if (lf.idxReg < 0) {
          const step = regInvariant.has(lf.baseReg) ? 0 : regAffine.get(lf.baseReg)!.step;
          const key = `ptr:${spaceIdx}:${lf.baseReg}`;
          let grp = groupsByKey.get(key);
          if (grp === undefined) {
            grp = {
              space,
              baseKind: 'ptr',
              baseReg: lf.baseReg,
              constBase: 0,
              idxReg: -1,
              scale: 0,
              step,
              idxStep: 0,
              accesses: [],
              needsRead: false,
              needsWrite: false,
            };
            groupsByKey.set(key, grp);
          }
          grp.accesses.push({
            blockIdx: bIdx,
            opIdx: i,
            isWrite,
            width,
            effOff: lf.constTerm,
          });
          if (isWrite) grp.needsWrite = true;
          else grp.needsRead = true;
        } else {
          const idxStep = regAffine.get(lf.idxReg)!.step;
          const step = (idxStep << lf.scale) | 0;
          const key = `idx:${spaceIdx}:${lf.baseReg}:${lf.idxReg}:${lf.scale}`;
          let grp = groupsByKey.get(key);
          if (grp === undefined) {
            grp = {
              space,
              baseKind: 'idx',
              baseReg: lf.baseReg,
              constBase: 0,
              idxReg: lf.idxReg,
              scale: lf.scale,
              step,
              idxStep,
              accesses: [],
              needsRead: false,
              needsWrite: false,
            };
            groupsByKey.set(key, grp);
          }
          grp.accesses.push({
            blockIdx: bIdx,
            opIdx: i,
            isWrite,
            width,
            effOff: lf.constTerm,
          });
          if (isWrite) grp.needsWrite = true;
          else grp.needsRead = true;
        }
      }
    }

    if (!allMemOk || groupsByKey.size > 8) continue;

    // Validate page-span & alignment compatibility per hoisted group
    const hoistedGroups: HoistedTlbGroup[] = [];
    const accessGroupByOp = new Map<string, number>();
    let groupsOk = true;
    for (const gb of groupsByKey.values()) {
      let minAccessOff = 0x7fff_ffff;
      let maxAccessEnd = -0x8000_0000;
      const alignSet = new Set<string>();
      const alignChecks: { width: number; offMod: number }[] = [];
      for (const acc of gb.accesses) {
        if (acc.effOff < minAccessOff) minAccessOff = acc.effOff;
        if (acc.effOff + acc.width - 1 > maxAccessEnd) maxAccessEnd = acc.effOff + acc.width - 1;
        if (acc.width > 1) {
          if (gb.step % acc.width !== 0) {
            groupsOk = false;
            break;
          }
          const offMod = ((acc.effOff % acc.width) + acc.width) % acc.width;
          const ak = `${acc.width}:${offMod}`;
          if (!alignSet.has(ak)) {
            alignSet.add(ak);
            alignChecks.push({ width: acc.width, offMod });
          }
        }
      }
      if (!groupsOk) break;
      if (gb.step < 0) minAccessOff += (STRIP_MINE_CHUNK - 1) * gb.step;
      else if (gb.step > 0) maxAccessEnd += (STRIP_MINE_CHUNK - 1) * gb.step;
      const spanMinus1 = maxAccessEnd - minAccessOff;
      if (spanMinus1 < 0 || spanMinus1 >= gb.space.pageSize) {
        groupsOk = false;
        break;
      }
      const gIdx = hoistedGroups.length;
      hoistedGroups.push({
        space: gb.space,
        baseKind: gb.baseKind,
        baseReg: gb.baseReg,
        constBase: gb.constBase,
        idxReg: gb.idxReg,
        scale: gb.scale,
        step: gb.step,
        idxStep: gb.idxStep,
        minAccessOff,
        spanMinus1,
        needsRead: gb.needsRead,
        needsWrite: gb.needsWrite,
        alignChecks,
        accesses: gb.accesses,
      });
      for (const acc of gb.accesses) {
        accessGroupByOp.set(`${acc.blockIdx}:${acc.opIdx}`, gIdx);
      }
    }
    if (!groupsOk) continue;

    // Require either at least 1 hoisted Soft-TLB group OR multi-iter cycles/insns coalescing benefit
    for (const b of loopSet) assigned[b] = 1;
    result.set(hIdx, {
      headerIdx: hIdx,
      loopBlockIndices: topo,
      loopBlockSet: loopSet,
      exitBlockK,
      exitPc,
      cntRegIndex,
      cntStep: cntInfo.step,
      cntMask: cntInfo.mask,
      condOp: effCondOp,
      isPreUpdateCmp,
      limitIsReg: condMatch.limitIsReg,
      cntLimit: condMatch.limit,
      limitRegIndex: condMatch.limitReg,
      uniformAccounting,
      iterCycles: maxIterCycles,
      maxIterCycles,
      iterInsns: maxIterInsns,
      hoistedGroups,
      accessGroupByOp,
    });
    void stayPc;
  }

  return result;
}

interface PollWarpLoopPlan {
  readonly headerIdx: number;
  readonly headerId: number;
  readonly loopBlockSet: ReadonlySet<number>;
}

function inlineFragmentIsPollPure(inline: NonNullable<CpuMmioProfile['inline']>): boolean {
  const tape = inline.tape;
  for (let i = 0; i < tape.length; i += IR_STRIDE) {
    const op = tape[i]! as CpuOp;
    if (
      op === CpuOp.STORE ||
      op === CpuOp.MEM_COPY ||
      op === CpuOp.WRITE_PIN ||
      op === CpuOp.NOW_PS ||
      op === CpuOp.WRITE_REG ||
      op === CpuOp.WRITE_FLAG
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Identifies single-block and multi-block SCC polling loops that have zero side effects
 * and satisfy architectural state invariance (`W_reg ∩ LiveIn_reg(header) = ∅` and
 * `W_flag ∩ LiveIn_flag(header) = ∅`), allowing O(1) horizon warp once a clean iteration
 * repeats back to the loop header.
 */
function analyzePollWarpLoops(
  layout: CpuArenaLayout,
  core: CpuCoreLayout,
  blocks: readonly CpuBlock[],
  blockIndexByPc: ReadonlyMap<number, number>,
  activeLoops: ReadonlyMap<number, StripMinedLoopPlan>,
  mmioProfiles?: ReadonlyMap<number, CpuMmioProfile>,
): {
  readonly plans: ReadonlyMap<number, PollWarpLoopPlan>;
  readonly blockOwner: Int32Array;
} {
  const N = blocks.length;
  const plans = new Map<number, PollWarpLoopPlan>();
  const blockOwner = new Int32Array(N);
  if (N === 0) return { plans, blockOwner };

  const activeLoopBlocks = new Set<number>();
  for (const lp of activeLoops.values()) {
    for (const b of lp.loopBlockSet) activeLoopBlocks.add(b);
  }

  const blockEligible = new Uint8Array(N);
  const succs: number[][] = Array.from({ length: N }, () => []);
  const preds: number[][] = Array.from({ length: N }, () => []);

  for (let bIdx = 0; bIdx < N; bIdx++) {
    const blk = blocks[bIdx]!;
    if (
      activeLoopBlocks.has(bIdx) ||
      blk.loopFold !== undefined ||
      blk.opCount === 0 ||
      blk.hasDynamicJump
    ) {
      continue;
    }
    const { tape, opCount } = blk;
    let ok = true;
    let ifDepth = 0;
    let curInsnPc = blk.entryPc >>> 0;
    const constVals = new Map<number, number>();
    for (let i = 0; i < opCount; i++) {
      const base = i * IR_STRIDE;
      const op = tape[base]! as CpuOp;
      if (op === CpuOp.INSN_MARK) {
        curInsnPc = tape[base + 1]! >>> 0;
        continue;
      }
      if (op === CpuOp.CONST_I32) {
        constVals.set(tape[base + 1]!, tape[base + 2]! | 0);
        continue;
      }
      if (op === CpuOp.COPY) {
        const v = constVals.get(tape[base + 2]!);
        if (v !== undefined) constVals.set(tape[base + 1]!, v);
        continue;
      }
      if (op === CpuOp.IF) ifDepth++;
      else if (op === CpuOp.END_IF) ifDepth--;
      if (
        op === CpuOp.STORE ||
        op === CpuOp.STORE_COND ||
        op === CpuOp.ATOMIC_CMPSWAP ||
        op === CpuOp.MEM_COPY ||
        op === CpuOp.WRITE_PIN ||
        op === CpuOp.TRAP ||
        op === CpuOp.SLEEP ||
        op === CpuOp.HALT ||
        op === CpuOp.NOW_PS ||
        op === CpuOp.JUMP
      ) {
        ok = false;
        break;
      }
      if (
        (op === CpuOp.LOAD || op === CpuOp.LOAD_LINK) &&
        mmioProfiles !== undefined &&
        mmioProfiles.size > 0
      ) {
        const spaceIdx = tape[base + 3]!;
        const space = layout.spaces[spaceIdx]!;
        const width = unpackMemWidth(tape[base + 4]!);
        if (!space.directMode && width !== 8) {
          const addrCv = constVals.get(tape[base + 2]!);
          const constAddr = addrCv !== undefined ? (addrCv & space.addressMask) >>> 0 : undefined;
          if (constAddr !== undefined) {
            const exact = findExactMmioProfile(
              layout,
              mmioProfiles,
              spaceIdx,
              constAddr,
              width,
              false,
              curInsnPc,
            );
            if (exact !== undefined && !inlineFragmentIsPollPure(exact.inline!)) {
              ok = false;
              break;
            }
          } else {
            for (const prof of collectMatchingProfiles(
              layout,
              mmioProfiles,
              spaceIdx,
              width,
              false,
              curInsnPc,
            )) {
              if (!inlineFragmentIsPollPure(prof.inline!)) {
                ok = false;
                break;
              }
            }
            if (!ok) break;
          }
        }
      }
      if (
        i < opCount - 1 &&
        (op === CpuOp.BRANCH || op === CpuOp.FALLTHROUGH || op === CpuOp.COND_BRANCH)
      ) {
        ok = false;
        break;
      }
    }
    const lastOp = tape[(opCount - 1) * IR_STRIDE]! as CpuOp;
    if (
      !ok ||
      ifDepth !== 0 ||
      (lastOp !== CpuOp.BRANCH && lastOp !== CpuOp.FALLTHROUGH && lastOp !== CpuOp.COND_BRANCH)
    ) {
      continue;
    }
    blockEligible[bIdx] = 1;
  }

  for (let bIdx = 0; bIdx < N; bIdx++) {
    const blk = blocks[bIdx]!;
    if (blk.opCount === 0) continue;
    const lastBase = (blk.opCount - 1) * IR_STRIDE;
    const lastOp = blk.tape[lastBase]! as CpuOp;
    const addEdge = (tPc: number) => {
      const tIdx = blockIndexByPc.get(tPc >>> 0);
      if (tIdx !== undefined) {
        if (!succs[bIdx]!.includes(tIdx)) succs[bIdx]!.push(tIdx);
        if (!preds[tIdx]!.includes(bIdx)) preds[tIdx]!.push(bIdx);
      }
    };
    if (lastOp === CpuOp.BRANCH || lastOp === CpuOp.FALLTHROUGH) {
      addEdge(blk.tape[lastBase + 2]!);
    } else if (lastOp === CpuOp.COND_BRANCH) {
      addEdge(blk.tape[lastBase + 3]!);
      addEdge(blk.tape[lastBase + 4]!);
    }
  }

  const regCount = core.registers.length;
  const regOverlaps: number[][] = Array.from({ length: regCount }, () => []);
  for (let r = 0; r < regCount; r++) {
    const reg = core.registers[r]!;
    const rBase = reg.aliasBaseIndex >= 0 ? reg.aliasBaseIndex : r;
    for (let o = 0; o < regCount; o++) {
      const other = core.registers[o]!;
      const oBase = other.aliasBaseIndex >= 0 ? other.aliasBaseIndex : o;
      if (rBase === oBase) {
        const rEnd = reg.byteOffset + reg.byteSize;
        const oEnd = other.byteOffset + other.byteSize;
        if (reg.byteOffset < oEnd && other.byteOffset < rEnd) {
          regOverlaps[r]!.push(o);
        }
      }
    }
  }

  const assigned = new Uint8Array(N);

  for (let hIdx = 0; hIdx < N; hIdx++) {
    if (assigned[hIdx] !== 0 || blockEligible[hIdx] === 0) continue;

    // Find blocks reachable from hIdx within eligible unassigned blocks
    const reachFromH = new Set<number>([hIdx]);
    const fwdStack: number[] = [hIdx];
    while (fwdStack.length > 0) {
      const cur = fwdStack.pop()!;
      for (const s of succs[cur]!) {
        if (blockEligible[s] !== 0 && assigned[s] === 0 && !reachFromH.has(s)) {
          reachFromH.add(s);
          fwdStack.push(s);
        }
      }
    }

    const backPreds = preds[hIdx]!.filter((p) => reachFromH.has(p));
    if (backPreds.length === 0) continue;

    // Collect natural loop body: nodes that can reach hIdx within reachFromH
    const loopSet = new Set<number>([hIdx]);
    const bwdStack: number[] = [];
    for (const bp of backPreds) {
      if (!loopSet.has(bp)) {
        loopSet.add(bp);
        bwdStack.push(bp);
      }
    }
    while (bwdStack.length > 0) {
      const cur = bwdStack.pop()!;
      for (const p of preds[cur]!) {
        if (reachFromH.has(p) && !loopSet.has(p)) {
          loopSet.add(p);
          bwdStack.push(p);
        }
      }
    }
    if (loopSet.size < 1 || loopSet.size > 8) continue;

    // Require single-entry natural loop (all external entries go through hIdx)
    let singleEntry = true;
    for (const b of loopSet) {
      if (b === hIdx) continue;
      if (b === 0) {
        singleEntry = false;
        break;
      }
      for (const p of preds[b]!) {
        if (!loopSet.has(p)) {
          singleEntry = false;
          break;
        }
      }
      if (!singleEntry) break;
    }
    if (!singleEntry) continue;

    // Collect W_reg(S) (alias-expanded) and W_flag(S)
    const writtenRegs = new Set<number>();
    const writtenFlags = new Set<number>();
    for (const b of loopSet) {
      const blk = blocks[b]!;
      for (let i = 0; i < blk.opCount; i++) {
        const base = i * IR_STRIDE;
        const op = blk.tape[base]! as CpuOp;
        if (op === CpuOp.WRITE_REG) {
          const r = blk.tape[base + 1]!;
          if (!core.registers[r]!.constZero) {
            for (const o of regOverlaps[r]!) writtenRegs.add(o);
          }
        } else if (op === CpuOp.WRITE_FLAG) {
          writtenFlags.add(blk.tape[base + 1]!);
        }
      }
    }

    // Backward intra-loop liveness for LiveIn_reg(hIdx) and LiveIn_flag(hIdx)
    const loopList = [...loopSet];
    const liveInReg = new Map<number, Set<number>>();
    const liveInFlag = new Map<number, Set<number>>();
    for (const b of loopList) {
      liveInReg.set(b, new Set());
      liveInFlag.set(b, new Set());
    }

    for (let iter = 0; iter < loopList.length * 4 + 4; iter++) {
      let changed = false;
      for (const b of loopList) {
        const curReg = new Set<number>();
        const curFlag = new Set<number>();
        for (const s of succs[b]!) {
          if (!loopSet.has(s)) continue;
          for (const r of liveInReg.get(s)!) curReg.add(r);
          for (const f of liveInFlag.get(s)!) curFlag.add(f);
        }
        const blk = blocks[b]!;
        let insideIf = 0;
        for (let i = blk.opCount - 1; i >= 0; i--) {
          const base = i * IR_STRIDE;
          const op = blk.tape[base]! as CpuOp;
          if (op === CpuOp.END_IF) {
            insideIf++;
          } else if (op === CpuOp.IF) {
            insideIf--;
          } else if (op === CpuOp.WRITE_REG) {
            const r = blk.tape[base + 1]!;
            if (insideIf === 0 && regOverlaps[r]!.length === 1) {
              curReg.delete(r);
            }
          } else if (op === CpuOp.READ_REG) {
            const r = blk.tape[base + 2]!;
            if (!core.registers[r]!.constZero) {
              for (const o of regOverlaps[r]!) curReg.add(o);
            }
          } else if (op === CpuOp.WRITE_FLAG) {
            if (insideIf === 0) curFlag.delete(blk.tape[base + 1]!);
          } else if (op === CpuOp.READ_FLAG) {
            curFlag.add(blk.tape[base + 2]!);
          }
        }
        const prevReg = liveInReg.get(b)!;
        for (const r of curReg) {
          if (!prevReg.has(r)) {
            prevReg.add(r);
            changed = true;
          }
        }
        const prevFlag = liveInFlag.get(b)!;
        for (const f of curFlag) {
          if (!prevFlag.has(f)) {
            prevFlag.add(f);
            changed = true;
          }
        }
      }
      if (!changed) break;
    }

    // Verify architectural state invariance at header: W ∩ LiveIn(header) == ∅
    const headerLiveReg = liveInReg.get(hIdx)!;
    const headerLiveFlag = liveInFlag.get(hIdx)!;
    let invariant = true;
    for (const r of writtenRegs) {
      if (headerLiveReg.has(r)) {
        invariant = false;
        break;
      }
    }
    if (invariant) {
      for (const f of writtenFlags) {
        if (headerLiveFlag.has(f)) {
          invariant = false;
          break;
        }
      }
    }
    if (!invariant) continue;

    const headerId = plans.size + 1;
    for (const b of loopSet) {
      assigned[b] = 1;
      blockOwner[b] = headerId;
    }
    plans.set(hIdx, { headerIdx: hIdx, headerId, loopBlockSet: loopSet });
  }

  return { plans, blockOwner };
}

interface TailCallEmitConfig {
  readonly enabled: boolean;
  readonly tailTypeIdx: number;
  readonly abiRegs: readonly number[];
  /** Optional map from entry PC -> direct Wasm function index in the same cluster module (for direct `return_call`). */
  readonly clusterFuncByPc?: ReadonlyMap<number, number> | undefined;
  /** PGO top 2..4 indirect-jump targets per block entryPc. */
  readonly picTargetsByBlock?: ReadonlyMap<number, readonly number[]> | undefined;
  /** Expected `CCB_CODE_EPOCH_OFF` value when Flash constant PE folded read-only code loads. */
  readonly expectedCodeEpoch?: number | undefined;
}

interface ShadowRasLocals {
  readonly pcLocals: readonly number[];
  readonly idxLocals: readonly number[];
}

function readStaticFlashConstant(
  bytes: Uint8Array,
  offset: number,
  width: 1 | 2 | 4 | 8,
  signed: boolean,
  bigEndian: boolean,
  coreEndian: 'little' | 'big',
): number | bigint | undefined {
  if (offset < 0 || offset + width > bytes.length) return undefined;
  const be = coreEndian === 'big' ? !bigEndian : bigEndian;
  if (width === 1) {
    const v = bytes[offset]!;
    return signed ? (v << 24) >> 24 : v;
  }
  if (width === 2) {
    const v = be
      ? ((bytes[offset]! << 8) | bytes[offset + 1]!) >>> 0
      : (bytes[offset]! | (bytes[offset + 1]! << 8)) >>> 0;
    return signed ? (v << 16) >> 16 : v;
  }
  if (width === 4) {
    const v = be
      ? (bytes[offset]! << 24) |
        (bytes[offset + 1]! << 16) |
        (bytes[offset + 2]! << 8) |
        bytes[offset + 3]! |
        0
      : bytes[offset]! |
        (bytes[offset + 1]! << 8) |
        (bytes[offset + 2]! << 16) |
        (bytes[offset + 3]! << 24) |
        0;
    return v;
  }
  const loU =
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0;
  const hiU =
    (bytes[offset + 4]! |
      (bytes[offset + 5]! << 8) |
      (bytes[offset + 6]! << 16) |
      (bytes[offset + 7]! << 24)) >>>
    0;
  if (be) {
    const bHi =
      ((bytes[offset]! << 24) |
        (bytes[offset + 1]! << 16) |
        (bytes[offset + 2]! << 8) |
        bytes[offset + 3]!) >>>
      0;
    const bLo =
      ((bytes[offset + 4]! << 24) |
        (bytes[offset + 5]! << 16) |
        (bytes[offset + 6]! << 8) |
        bytes[offset + 7]!) >>>
      0;
    return BigInt.asIntN(64, (BigInt(bHi) << 32n) | BigInt(bLo));
  }
  return BigInt.asIntN(64, (BigInt(hiU) << 32n) | BigInt(loU));
}

function memoryNameForArenaOffset(layout: CpuArenaLayout, arenaOffset: number): string | undefined {
  for (let i = 0; i < layout.memories.length; i++) {
    const m = layout.memories[i]!;
    if (arenaOffset >= m.arenaOffset && arenaOffset < m.arenaOffset + m.size) {
      return m.name;
    }
  }
  return undefined;
}

function partiallyEvaluateReadOnlyFlash(
  layout: CpuArenaLayout,
  coreIndex: number,
  blocks: readonly CpuBlock[],
  arenaBytes: Uint8Array,
): {
  readonly blocks: readonly CpuBlock[];
  readonly foldedFlashHash: number;
  readonly usedMemories: readonly string[];
} {
  const core = layout.cores[coreIndex]!;
  const outBlocks: CpuBlock[] = [];
  let foldedFlashHash = 0;
  const usedMemSet = new Set<string>();

  for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
    const block = blocks[bIdx]!;
    const { tape, opCount } = block;
    const constVals = new Map<number, number>();
    let patchedTape: Int32Array | undefined;

    for (let i = 0; i < opCount; i++) {
      const base = i * IR_STRIDE;
      const op = tape[base]! as CpuOp;
      const r = tape[base + 1]!;
      const a = tape[base + 2]!;
      const b = tape[base + 3]!;
      const c = tape[base + 4]!;
      if (op === CpuOp.CONST_I32) {
        constVals.set(r, a | 0);
      } else if (op === CpuOp.COPY) {
        const cv = constVals.get(a);
        if (cv !== undefined) constVals.set(r, cv);
      } else if (
        op === CpuOp.ADD_I32 ||
        op === CpuOp.SUB_I32 ||
        op === CpuOp.OR_I32 ||
        op === CpuOp.AND_I32
      ) {
        const av = constVals.get(a);
        const bv = constVals.get(b);
        if (av !== undefined && bv !== undefined) {
          const res =
            op === CpuOp.ADD_I32
              ? (av + bv) | 0
              : op === CpuOp.SUB_I32
                ? (av - bv) | 0
                : op === CpuOp.OR_I32
                  ? av | bv
                  : av & bv;
          constVals.set(r, res);
        }
      } else if (op === CpuOp.LOAD || op === CpuOp.LOAD_LINK) {
        const space = layout.spaces[b];
        if (space === undefined || space.directMode) continue;
        const addrCv = constVals.get(a);
        if (addrCv === undefined) continue;
        const constAddr = (addrCv & space.addressMask) >>> 0;
        const width = unpackMemWidth(c);
        const range = findStaticRange(space, constAddr, width);
        if (range === undefined || range.writable || !range.executable) continue;
        const signed = unpackMemSigned(c);
        const bigEndian = unpackMemBigEndian(c);
        const val = readStaticFlashConstant(
          arenaBytes,
          range.arenaOffset + (constAddr - range.base),
          width,
          signed,
          bigEndian,
          core.endianness,
        );
        if (val === undefined) continue;
        patchedTape ??= tape.slice();
        if (width === 8) {
          const bi = val as bigint;
          const lo = Number(BigInt.asUintN(32, bi)) | 0;
          const hi = Number(BigInt.asUintN(32, bi >> 32n)) | 0;
          patchedTape[base] = CpuOp.CONST_I64;
          patchedTape[base + 2] = lo;
          patchedTape[base + 3] = hi;
          patchedTape[base + 4] = 0;
          foldedFlashHash = fnvMixU32(
            fnvMixU32(fnvMixU32(foldedFlashHash || 0x811c9dc5, constAddr), lo),
            hi,
          );
        } else {
          const v32 = val as number;
          patchedTape[base] = CpuOp.CONST_I32;
          patchedTape[base + 2] = v32 | 0;
          patchedTape[base + 3] = 0;
          patchedTape[base + 4] = 0;
          constVals.set(r, v32 | 0);
          foldedFlashHash = fnvMixU32(fnvMixU32(foldedFlashHash || 0x811c9dc5, constAddr), v32);
        }
        const memName = memoryNameForArenaOffset(layout, range.arenaOffset);
        if (memName !== undefined) usedMemSet.add(memName);
      }
    }

    if (patchedTape !== undefined) {
      outBlocks.push(optimizeCpuBlock(layout, { ...block, tape: patchedTape }));
    } else {
      outBlocks.push(block);
    }
  }

  return {
    blocks: outBlocks,
    foldedFlashHash: foldedFlashHash >>> 0,
    usedMemories: [...usedMemSet],
  };
}

function isBlockInReadOnlyStaticCode(
  layout: CpuArenaLayout,
  coreIndex: number,
  block: CpuBlock,
): boolean {
  const core = layout.cores[coreIndex]!;
  const space = layout.spaces[core.codeSpaceIndex]!;
  if (space.directMode) return false;
  const addr = block.entryPc >>> 0;
  const r = findStaticRange(space, addr, 1);
  return (
    r !== undefined && !r.writable && r.executable && addr + block.byteLength <= r.base + r.size
  );
}

function isLeafCalleeEligible(block: CpuBlock): boolean {
  if (
    block.opCount === 0 ||
    block.opCount > 80 ||
    block.hasExternalCalls ||
    block.hasFaultingTrap ||
    block.loopFold !== undefined ||
    !block.hasDynamicJump
  ) {
    return false;
  }
  const { tape, opCount } = block;
  let lastTopOp = CpuOp.NOP;
  let ifDepth = 0;
  for (let i = 0; i < opCount; i++) {
    const base = i * IR_STRIDE;
    const op = tape[base]! as CpuOp;
    if (op === CpuOp.NOP) continue;
    if (op === CpuOp.IF) ifDepth++;
    else if (op === CpuOp.END_IF) ifDepth--;
    if (
      op === CpuOp.WRITE_PIN ||
      op === CpuOp.NOW_PS ||
      op === CpuOp.SLEEP ||
      op === CpuOp.HALT ||
      op === CpuOp.TRAP ||
      op === CpuOp.BRANCH ||
      op === CpuOp.COND_BRANCH ||
      op === CpuOp.FALLTHROUGH ||
      op === CpuOp.MEM_COPY ||
      op >= CpuOp.LOOP_FOLD_SPIN
    ) {
      return false;
    }
    if (ifDepth === 0) lastTopOp = op;
  }
  return ifDepth === 0 && lastTopOp === CpuOp.JUMP;
}

function callerBranchCalleePc(
  layout: CpuArenaLayout,
  caller: CpuBlock,
  calleeInReadOnlyCode: boolean,
): number | undefined {
  if (
    caller.opCount === 0 ||
    caller.opCount > 512 ||
    caller.hasExternalCalls ||
    caller.hasFaultingTrap ||
    caller.loopFold !== undefined
  ) {
    return undefined;
  }
  const { tape, opCount } = caller;
  let ifDepth = 0;
  let lastIdx = -1;
  let hasUnsafeWrite = false;
  for (let i = 0; i < opCount; i++) {
    const base = i * IR_STRIDE;
    const op = tape[base]! as CpuOp;
    if (op === CpuOp.NOP) continue;
    if (op === CpuOp.IF) ifDepth++;
    else if (op === CpuOp.END_IF) ifDepth--;
    if (op === CpuOp.MEM_COPY || op >= CpuOp.LOOP_FOLD_SPIN) return undefined;
    if (
      !calleeInReadOnlyCode &&
      (op === CpuOp.STORE || op === CpuOp.STORE_COND || op === CpuOp.ATOMIC_CMPSWAP)
    ) {
      hasUnsafeWrite = true;
    }
    if (ifDepth === 0) lastIdx = i;
  }
  if (hasUnsafeWrite || ifDepth !== 0 || lastIdx < 0) return undefined;
  const lastBase = lastIdx * IR_STRIDE;
  if (tape[lastBase] !== CpuOp.BRANCH) return undefined;
  const targetPc = tape[lastBase + 2]! >>> 0;
  if (targetPc === caller.entryPc >>> 0) return undefined;
  return targetPc;
}

function fuseCallerAndLeafCallee(
  layout: CpuArenaLayout,
  caller: CpuBlock,
  callee: CpuBlock,
): CpuBlock | undefined {
  // Replace caller's trailing BRANCH with callee's remapped operations
  const callerOps = caller.opCount;
  const calleeOps = callee.opCount;
  const totalOps = callerOps + calleeOps;
  if (totalOps > 768) return undefined;

  const valOff = caller.valCount;
  const f64Off = caller.f64Count;
  const opOff = callerOps;

  const tape = new Int32Array(totalOps * IR_STRIDE);
  tape.set(caller.tape.subarray(0, callerOps * IR_STRIDE), 0);
  // NOP caller's final BRANCH
  for (let i = callerOps - 1; i >= 0; i--) {
    const b = i * IR_STRIDE;
    if (tape[b] === CpuOp.NOP) continue;
    if (tape[b] !== CpuOp.BRANCH) return undefined;
    tape[b] = CpuOp.NOP;
    tape[b + 1] = 0;
    tape[b + 2] = 0;
    tape[b + 3] = 0;
    tape[b + 4] = 0;
    break;
  }

  const cTape = callee.tape;
  for (let i = 0; i < calleeOps; i++) {
    const srcBase = i * IR_STRIDE;
    const dstBase = (opOff + i) * IR_STRIDE;
    const op = cTape[srcBase]! as CpuOp;
    let r = cTape[srcBase + 1]!;
    let a = cTape[srcBase + 2]!;
    let b = cTape[srcBase + 3]!;
    let c = cTape[srcBase + 4]!;

    if (isValueOp(op)) r += valOff;
    if (hasValArgA(op) && a >= 0) a += valOff;
    if (hasValArgB(op) && b >= 0) b += valOff;
    if (hasValArgC(op) && c >= 0) c += valOff;

    if (op === CpuOp.CONST_F64) {
      a += f64Off;
    } else if (op === CpuOp.INSN_MARK) {
      c += caller.totalCycles;
    } else if (op === CpuOp.IF) {
      if (b >= 0) b += opOff;
      if (c >= 0) c += opOff;
    } else if (op === CpuOp.ELSE) {
      if (b >= 0) b += opOff;
    } else if (op === CpuOp.ATOMIC_CMPSWAP) {
      const valHi = (c >>> 12) + valOff;
      c = (valHi << 12) | (c & 0xfff) | 0;
    }

    tape[dstBase] = op;
    tape[dstBase + 1] = r;
    tape[dstBase + 2] = a;
    tape[dstBase + 3] = b;
    tape[dstBase + 4] = c;
  }

  const valKinds = new Uint8Array(caller.valCount + callee.valCount);
  valKinds.set(caller.valKinds.subarray(0, caller.valCount), 0);
  valKinds.set(callee.valKinds.subarray(0, callee.valCount), valOff);

  const f64Pool = new Float64Array(caller.f64Count + callee.f64Count);
  f64Pool.set(caller.f64Pool.subarray(0, caller.f64Count), 0);
  f64Pool.set(callee.f64Pool.subarray(0, callee.f64Count), f64Off);

  const fusedRaw: CpuBlock = {
    coreIndex: caller.coreIndex,
    entryPc: caller.entryPc,
    exitPc: callee.exitPc,
    byteLength: caller.byteLength,
    instructionCount: caller.instructionCount + callee.instructionCount,
    totalCycles: caller.totalCycles + callee.totalCycles,
    tape,
    opCount: totalOps,
    valKinds,
    valCount: caller.valCount + callee.valCount,
    f64Pool,
    f64Count: caller.f64Count + callee.f64Count,
    codeHash: caller.codeHash ^ callee.codeHash,
    targets: [],
    hasDynamicJump: callee.hasDynamicJump,
    hasExternalCalls: false,
    hasFaultingTrap: false,
    prunedOps: caller.prunedOps + callee.prunedOps,
  };
  const optimized = optimizeCpuBlock(layout, fusedRaw);
  // Only keep the fusion when constant/register forwarding turned indirect JUMP into direct BRANCH
  if (optimized.hasDynamicJump) return undefined;
  return optimized;
}

function inlineHotLeafBlocks(
  layout: CpuArenaLayout,
  coreIndex: number,
  blocks: readonly CpuBlock[],
): readonly CpuBlock[] {
  if (blocks.length < 2) return blocks;
  const leafByPc = new Map<number, CpuBlock>();
  const leafReadOnly = new Map<number, boolean>();
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    if (isLeafCalleeEligible(b)) {
      const pc = b.entryPc >>> 0;
      leafByPc.set(pc, b);
      leafReadOnly.set(pc, isBlockInReadOnlyStaticCode(layout, coreIndex, b));
    }
  }
  if (leafByPc.size === 0) return blocks;

  const out: CpuBlock[] = [];
  let inlinedCount = 0;
  for (let i = 0; i < blocks.length; i++) {
    const blk = blocks[i]!;
    if (inlinedCount < 4) {
      // Quick scan for trailing BRANCH into any leaf
      const lastBranchPc = callerBranchCalleePc(layout, blk, true);
      if (lastBranchPc !== undefined) {
        const callee = leafByPc.get(lastBranchPc);
        if (callee !== undefined) {
          const safe =
            leafReadOnly.get(lastBranchPc) === true ||
            callerBranchCalleePc(layout, blk, false) !== undefined;
          if (safe) {
            const fused = fuseCallerAndLeafCallee(layout, blk, callee);
            if (fused !== undefined) {
              out.push(fused);
              inlinedCount++;
              continue;
            }
          }
        }
      }
    }
    out.push(blk);
  }
  return inlinedCount > 0 ? out : blocks;
}

/**
 * Detects a generic call-site pattern on `block`'s final instruction:
 * trailing BRANCH (to a distinct PC) or JUMP whose preceding ops in that final instruction
 * write the constant return PC `lastInsnPc + lastInsnSize` into a register or memory slot.
 */
function detectBlockCallReturnPc(block: CpuBlock): number | undefined {
  const { tape, opCount } = block;
  if (opCount === 0) return undefined;
  let lastMarkIdx = -1;
  let lastInsnPc = block.entryPc >>> 0;
  let lastInsnSize = 0;
  let terminatorOp = CpuOp.NOP;
  let terminatorTarget = 0;
  let ifDepth = 0;

  for (let i = 0; i < opCount; i++) {
    const base = i * IR_STRIDE;
    const op = tape[base]! as CpuOp;
    if (op === CpuOp.NOP) continue;
    if (op === CpuOp.INSN_MARK) {
      lastMarkIdx = i;
      lastInsnPc = tape[base + 1]! >>> 0;
      lastInsnSize = tape[base + 2]! >>> 0;
    } else if (op === CpuOp.IF) {
      ifDepth++;
    } else if (op === CpuOp.END_IF) {
      ifDepth--;
    } else if (ifDepth === 0) {
      terminatorOp = op;
      terminatorTarget = tape[base + 2]! >>> 0;
    }
  }
  if (lastMarkIdx < 0 || lastInsnSize <= 0) return undefined;
  if (terminatorOp !== CpuOp.BRANCH && terminatorOp !== CpuOp.JUMP) return undefined;
  const retPc = (lastInsnPc + lastInsnSize) >>> 0;
  if (terminatorOp === CpuOp.BRANCH && terminatorTarget === retPc) return undefined;
  if (terminatorOp === CpuOp.BRANCH && terminatorTarget === block.entryPc >>> 0) return undefined;

  const constVals = new Map<number, number>();
  for (let i = 0; i < opCount; i++) {
    const base = i * IR_STRIDE;
    const op = tape[base]! as CpuOp;
    if (op === CpuOp.CONST_I32) {
      constVals.set(tape[base + 1]!, tape[base + 2]! >>> 0);
    } else if (op === CpuOp.COPY) {
      const cv = constVals.get(tape[base + 2]!);
      if (cv !== undefined) constVals.set(tape[base + 1]!, cv);
    } else if (i > lastMarkIdx) {
      if (op === CpuOp.WRITE_REG && constVals.get(tape[base + 2]!) === retPc) {
        return retPc;
      }
      if (op === CpuOp.STORE && constVals.get(tape[base + 3]!) === retPc) {
        return retPc;
      }
    }
  }
  return undefined;
}

function emitRegionFunction(
  mod: WasmModuleBuilder,
  imports: ImportSlots,
  layout: CpuArenaLayout,
  core: CpuCoreLayout,
  rawBlocks: readonly CpuBlock[],
  enableStripMine: boolean,
  mmioProfiles: ReadonlyMap<number, CpuMmioProfile> | undefined,
  tailCfg: TailCallEmitConfig,
  maxByteBudget?: number,
): {
  readonly runFuncIdx: number;
  readonly runTailFuncIdx: number;
  readonly hasStripMine: boolean;
  readonly exceededBudget?: boolean;
} {
  const blocks = linearizeRegionBlocks(rawBlocks);
  const blockIndexByPc = new Map<number, number>();
  blocks.forEach((b, idx) => blockIndexByPc.set(b.entryPc >>> 0, idx));

  const regionLiveness = analyzeRegionFlagLiveness(layout, core, blocks, blockIndexByPc);
  const activeLoops = enableStripMine
    ? analyzeStripMinedLoops(layout, core, blocks, blockIndexByPc, mmioProfiles)
    : new Map<number, StripMinedLoopPlan>();
  const { plans: pollWarpPlans, blockOwner: pollLoopOwner } = analyzePollWarpLoops(
    layout,
    core,
    blocks,
    blockIndexByPc,
    activeLoops,
    mmioProfiles,
  );
  const hasPollWarp = pollWarpPlans.size > 0;

  const w = new ByteWriter(2048);
  const useTail = tailCfg.enabled;
  // In tail-call mode, params are: 0=cyclesLeft, 1=insnCount, 2..5=abiReg0..3
  const paramCount = useTail ? 2 + TAIL_CALL_REG_COUNT : 0;
  const alloc = createLocalAllocator(paramCount);

  // Determine per-block & region whether WRITE_PIN can ever execute (elide dead lPinExit checks)
  const blockHasWritePinList: boolean[] = new Array<boolean>(blocks.length);
  let anyWritePin = false;
  for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
    const blk = blocks[bIdx]!;
    let hasPin = false;
    const { tape, opCount } = blk;
    const constVals = new Map<number, number>();
    let curInsnPc = blk.entryPc >>> 0;
    for (let i = 0; i < opCount; i++) {
      const base = i * IR_STRIDE;
      const op = tape[base]! as CpuOp;
      if (op === CpuOp.INSN_MARK) {
        curInsnPc = tape[base + 1]! >>> 0;
        continue;
      }
      if (op === CpuOp.CONST_I32) {
        constVals.set(tape[base + 1]!, tape[base + 2]! | 0);
        continue;
      }
      if (op === CpuOp.COPY) {
        const v = constVals.get(tape[base + 2]!);
        if (v !== undefined) constVals.set(tape[base + 1]!, v);
        continue;
      }
      if (op === CpuOp.WRITE_PIN) {
        hasPin = true;
        break;
      }
      if (
        mmioProfiles !== undefined &&
        mmioProfiles.size > 0 &&
        (op === CpuOp.LOAD ||
          op === CpuOp.LOAD_LINK ||
          op === CpuOp.STORE ||
          op === CpuOp.STORE_COND ||
          op === CpuOp.ATOMIC_CMPSWAP)
      ) {
        const spaceIdx =
          op === CpuOp.LOAD_LINK || op === CpuOp.LOAD
            ? tape[base + 3]!
            : op === CpuOp.STORE
              ? tape[base + 1]!
              : (tape[base + 4]! >>> 4) & 0xff;
        const space = layout.spaces[spaceIdx]!;
        const addrVal = constVals.get(tape[base + 2]!);
        const constAddr = addrVal !== undefined ? (addrVal & space.addressMask) >>> 0 : undefined;
        const flags =
          op === CpuOp.STORE_COND || op === CpuOp.ATOMIC_CMPSWAP
            ? tape[base + 4]! & 0xf
            : tape[base + 4]!;
        const width = unpackMemWidth(flags);
        const canHitMmioIc =
          !space.directMode ||
          ((op === CpuOp.STORE || op === CpuOp.STORE_COND) &&
            (!space.directWritable || space.directExecutable));
        if (canHitMmioIc && width !== 8) {
          const checkRead =
            op === CpuOp.LOAD || op === CpuOp.LOAD_LINK || op === CpuOp.ATOMIC_CMPSWAP;
          const checkWrite =
            op === CpuOp.STORE || op === CpuOp.STORE_COND || op === CpuOp.ATOMIC_CMPSWAP;
          if (checkRead) {
            if (constAddr !== undefined && !space.directMode) {
              const exact = findExactMmioProfile(
                layout,
                mmioProfiles,
                spaceIdx,
                constAddr,
                width,
                false,
                curInsnPc,
              );
              if (exact !== undefined && inlineHasWritePin(exact.inline!)) {
                hasPin = true;
                break;
              }
            } else {
              for (const prof of collectMatchingProfiles(
                layout,
                mmioProfiles,
                spaceIdx,
                width,
                false,
                curInsnPc,
              )) {
                if (inlineHasWritePin(prof.inline!)) {
                  hasPin = true;
                  break;
                }
              }
            }
          }
          if (!hasPin && checkWrite) {
            if (constAddr !== undefined && !space.directMode) {
              const exact = findExactMmioProfile(
                layout,
                mmioProfiles,
                spaceIdx,
                constAddr,
                width,
                true,
                curInsnPc,
              );
              if (exact !== undefined && inlineHasWritePin(exact.inline!)) {
                hasPin = true;
                break;
              }
            } else {
              for (const prof of collectMatchingProfiles(
                layout,
                mmioProfiles,
                spaceIdx,
                width,
                true,
                curInsnPc,
              )) {
                if (inlineHasWritePin(prof.inline!)) {
                  hasPin = true;
                  break;
                }
              }
            }
          }
          if (hasPin) break;
        }
      }
    }
    blockHasWritePinList[bIdx] = hasPin;
    if (hasPin) anyWritePin = true;
  }

  // Fixed control locals
  const lCyclesLeft = useTail ? 0 : alloc.alloc(VAL_I32);
  const lInsnCount = useTail ? 1 : alloc.alloc(VAL_I32);
  const lEntryCyclesLeft = useTail ? alloc.alloc(VAL_I32) : -1;
  const lNextPc = alloc.alloc(VAL_I32);
  const lExitReason = alloc.alloc(VAL_I32);
  const lBlockIdx = alloc.alloc(VAL_I32);
  const lPinExit = anyWritePin ? alloc.alloc(VAL_I32) : -1;
  const lTmpA = alloc.alloc(VAL_I32);
  const lTmpB = alloc.alloc(VAL_I32);
  const lTmpAddr = alloc.alloc(VAL_I32);
  const lTmpTlb = alloc.alloc(VAL_I32);
  const lTmpI64 = alloc.alloc(VAL_I64);
  const lTmpI64B = alloc.alloc(VAL_I64);
  const lPollActive = hasPollWarp ? alloc.alloc(VAL_I32) : -1;
  const lPollStartCycles = hasPollWarp ? alloc.alloc(VAL_I32) : -1;
  const lPollStartInsns = hasPollWarp ? alloc.alloc(VAL_I32) : -1;
  const lPollDirty = hasPollWarp ? alloc.alloc(VAL_I32) : -1;

  let maxHoistDeltas = 0;
  for (const lp of activeLoops.values()) {
    if (lp.hoistedGroups.length > maxHoistDeltas) maxHoistDeltas = lp.hoistedGroups.length;
  }
  const lChunkRem = activeLoops.size > 0 ? alloc.alloc(VAL_I32) : -1;
  const lHoistDeltas: number[] = [];
  for (let k = 0; k < maxHoistDeltas; k++) {
    lHoistDeltas.push(alloc.alloc(VAL_I32));
  }

  // Promoted architectural register, alias-root, & flag locals (with dead write-back tracking)
  const {
    regLocals: rawRegLocals,
    aliasRootLocals: rawAliasRootLocals,
    flagLocals: rawFlagLocals,
    writtenRegs,
    writtenAliasRoots,
    writtenFlags,
  } = analyzePromotedSlots(core, blocks, mmioProfiles);
  const regLocals = new Map<number, number>();
  const aliasRootLocals = new Map<number, number>();
  const flagLocals = new Map<number, number>();

  // Map ABI tail-call regs directly to params 2..5 (zero Arena load/spill across tail calls!)
  const abiParamByReg = new Map<number, number>();
  if (useTail) {
    for (let s = 0; s < tailCfg.abiRegs.length; s++) {
      abiParamByReg.set(tailCfg.abiRegs[s]!, 2 + s);
    }
  }

  for (const regIdx of rawRegLocals.keys()) {
    const abiParam = abiParamByReg.get(regIdx);
    if (abiParam !== undefined) {
      regLocals.set(regIdx, abiParam);
    } else {
      const reg = core.registers[regIdx]!;
      regLocals.set(regIdx, alloc.alloc(wasmTypeOfKind(reg.kind)));
    }
  }
  for (const baseIdx of rawAliasRootLocals.keys()) {
    const baseReg = core.registers[baseIdx]!;
    aliasRootLocals.set(baseIdx, alloc.alloc(baseReg.byteSize === 8 ? VAL_I64 : VAL_I32));
  }
  for (const flagIdx of rawFlagLocals.keys()) {
    flagLocals.set(flagIdx, alloc.alloc(VAL_I32));
  }

  // Pooled SSA value locals across blocks with intra-block liveness recycling & constant inlining
  const ssaPlans: BlockSsaPlan[] = [];
  const ssaPool = createLocalPool();
  const mmioPool = createLocalPool();

  for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
    ssaPlans.push(
      allocateBlockSsaLocals(blocks[bIdx]!, alloc, ssaPool, regionLiveness?.blockPlans[bIdx]),
    );
  }

  const ccb = core.ccbOffset;
  const pcReg = core.registers[core.pcRegIndex]!;

  // Helper: load non-ABI promoted regs, alias roots, & flags from Arena
  const emitLoadPromoted = () => {
    for (const [regIdx, loc] of regLocals) {
      if (abiParamByReg.has(regIdx)) continue;
      const reg = core.registers[regIdx]!;
      emitLoadFromArena(w, reg.type, reg.byteOffset);
      emitLocalSet(w, loc);
    }
    for (const [baseIdx, loc] of aliasRootLocals) {
      const baseReg = core.registers[baseIdx]!;
      w.i32Const(0);
      if (baseReg.byteSize === 1) w.i32Load8U(baseReg.byteOffset);
      else if (baseReg.byteSize === 2) w.i32Load16U(baseReg.byteOffset);
      else if (baseReg.byteSize === 4) w.i32Load(baseReg.byteOffset);
      else w.i64Load(baseReg.byteOffset);
      emitLocalSet(w, loc);
    }
    for (const [flagIdx, loc] of flagLocals) {
      const flag = core.flags[flagIdx]!;
      w.i32Const(0);
      w.i32Load8U(flag.byteOffset);
      emitLocalSet(w, loc);
    }
  };

  // Helper: spill ONLY written non-ABI promoted regs, alias roots, & flags back to Arena
  const emitSpillNonAbiWritten = () => {
    for (const [regIdx, loc] of regLocals) {
      if (abiParamByReg.has(regIdx) || !writtenRegs.has(regIdx)) continue;
      const reg = core.registers[regIdx]!;
      emitStoreToArena(w, reg.type, reg.byteOffset, () => emitLocalGet(w, loc));
    }
    for (const [baseIdx, loc] of aliasRootLocals) {
      if (!writtenAliasRoots.has(baseIdx)) continue;
      const baseReg = core.registers[baseIdx]!;
      w.i32Const(0);
      emitLocalGet(w, loc);
      if (baseReg.byteSize === 1) w.i32Store8(baseReg.byteOffset);
      else if (baseReg.byteSize === 2) w.i32Store16(baseReg.byteOffset);
      else if (baseReg.byteSize === 4) w.i32Store(baseReg.byteOffset);
      else w.i64Store(baseReg.byteOffset);
    }
    for (const [flagIdx, loc] of flagLocals) {
      if (!writtenFlags.has(flagIdx)) continue;
      const flag = core.flags[flagIdx]!;
      w.i32Const(0);
      emitLocalGet(w, loc);
      w.i32Store8(flag.byteOffset);
    }
  };

  const emitSpillAbiRegs = () => {
    if (!useTail) return;
    for (let s = 0; s < tailCfg.abiRegs.length; s++) {
      const reg = core.registers[tailCfg.abiRegs[s]!]!;
      emitStoreToArena(w, reg.type, reg.byteOffset, () => emitLocalGet(w, 2 + s));
    }
  };

  const emitReloadAbiRegs = () => {
    if (!useTail) return;
    for (let s = 0; s < tailCfg.abiRegs.length; s++) {
      const reg = core.registers[tailCfg.abiRegs[s]!]!;
      emitLoadFromArena(w, reg.type, reg.byteOffset);
      emitLocalSet(w, 2 + s);
    }
  };

  const emitSpillAllForExit = () => {
    emitSpillAbiRegs();
    emitSpillNonAbiWritten();
  };

  // Prologue: initialize CCB control & load non-ABI promoted regs
  if (useTail) {
    emitLocalGet(w, lCyclesLeft);
    emitLocalSet(w, lEntryCyclesLeft);
  } else {
    w.i32Const(0);
    w.i32Load(ccb + CCB_CYCLES_LEFT_OFF);
    emitLocalSet(w, lCyclesLeft);

    w.i32Const(0);
    emitLocalSet(w, lInsnCount);
  }

  w.i32Const(blocks[0]!.entryPc | 0);
  emitLocalSet(w, lNextPc);

  w.i32Const(CPU_EXIT_QUANTUM_END);
  emitLocalSet(w, lExitReason);

  w.i32Const(0);
  emitLocalSet(w, lBlockIdx);

  if (anyWritePin) {
    w.i32Const(0);
    emitLocalSet(w, lPinExit);
  }
  if (hasPollWarp) {
    w.i32Const(0);
    emitLocalSet(w, lPollActive);
    w.i32Const(0);
    emitLocalSet(w, lPollDirty);
  }

  emitLoadPromoted();

  const N = blocks.length;
  const callRetByBlock: (number | undefined)[] = blocks.map((b) => detectBlockCallReturnPc(b));
  let anyCallSite = false;
  let anyNonCallJump = false;
  for (let bIdx = 0; bIdx < N; bIdx++) {
    if (callRetByBlock[bIdx] !== undefined) anyCallSite = true;
    else if (blocks[bIdx]!.hasDynamicJump) anyNonCallJump = true;
  }
  const hasShadowRas = N > 1 && anyCallSite && anyNonCallJump;
  let rasLocals: ShadowRasLocals | undefined;
  if (hasShadowRas) {
    const pcLocals = [
      alloc.alloc(VAL_I32),
      alloc.alloc(VAL_I32),
      alloc.alloc(VAL_I32),
      alloc.alloc(VAL_I32),
    ];
    const idxLocals = [
      alloc.alloc(VAL_I32),
      alloc.alloc(VAL_I32),
      alloc.alloc(VAL_I32),
      alloc.alloc(VAL_I32),
    ];
    for (let s = 0; s < 4; s++) {
      w.i32Const(0);
      emitLocalSet(w, pcLocals[s]!);
      w.i32Const(-1);
      emitLocalSet(w, idxLocals[s]!);
    }
    rasLocals = { pcLocals, idxLocals };
  }

  // Outer structure:
  // (block $exit
  //   (loop $dispatch
  //     (block $default
  //       (block $b_{N-1} ... (block $b_0 (br_table 0..N-1 $default)) ... )
  //     )
  //     (br $exit)
  //   )
  // )
  w.u8(OP_BLOCK);
  w.u8(BLOCK_VOID); // $exit

  if (tailCfg.expectedCodeEpoch !== undefined) {
    w.i32Const(0);
    w.i32Load(ccb + CCB_CODE_EPOCH_OFF);
    w.i32Const(tailCfg.expectedCodeEpoch | 0);
    w.u8(OP_I32_NE);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);
    w.i32Const(CPU_EXIT_ATTENTION);
    emitLocalSet(w, lExitReason);
    w.u8(OP_BR);
    w.u32(1); // $exit
    w.u8(OP_END);
  }

  w.u8(OP_LOOP);
  w.u8(BLOCK_VOID); // $dispatch

  if (N > 1) {
    w.u8(OP_BLOCK);
    w.u8(BLOCK_VOID); // $default
    for (let k = N - 1; k >= 0; k--) {
      w.u8(OP_BLOCK);
      w.u8(BLOCK_VOID); // $b_k
    }
    emitLocalGet(w, lBlockIdx);
    const targets: number[] = [];
    for (let k = 0; k <= N; k++) targets.push(k);
    w.brTable(targets.slice(0, N), N);
    w.u8(OP_END); // end $b_0 -> body of block 0
  }

  const mmioHelpers: MmioHelperContext = {
    mod,
    funcs: new Map(),
    emittedBytes: 0,
  };

  const scratchL: ScratchLocals = {
    lCyclesLeft,
    lInsnCount,
    lNextPc,
    lExitReason,
    lBlockIdx,
    lPinExit,
    lTmpA,
    lTmpB,
    lTmpAddr,
    lTmpTlb,
    lTmpI64,
    lTmpI64B,
    lPollDirty,
    mmioHelpers,
    spillAbiRegs: useTail ? emitSpillAbiRegs : undefined,
    reloadAbiRegs: useTail ? emitReloadAbiRegs : undefined,
    spillHostCycles: (cycleAdd: number) => {
      w.i32Const(0);
      emitLocalGet(w, lCyclesLeft);
      if (cycleAdd !== 0) {
        w.i32Const(cycleAdd | 0);
        w.u8(OP_I32_ADD);
      }
      w.i32Store(ccb + CCB_CYCLES_LEFT_OFF);
    },
  };

  for (let bIdx = 0; bIdx < N; bIdx++) {
    const block = blocks[bIdx]!;
    const ssaPlan = ssaPlans[bIdx]!;
    const depthToDispatch = N === 1 ? 0 : N - bIdx;
    const depthToExit = N === 1 ? 1 : N - bIdx + 1;

    const loopPlan = activeLoops.get(bIdx);
    if (loopPlan !== undefined) {
      emitStripMinedLoopPreheaderAndChunk(
        w,
        layout,
        core,
        loopPlan,
        blocks,
        ssaPlans,
        regLocals,
        aliasRootLocals,
        flagLocals,
        imports,
        scratchL,
        lChunkRem,
        lHoistDeltas,
        alloc,
        mmioPool,
        mmioProfiles,
        regionLiveness,
      );
    }

    if (hasPollWarp) {
      const pollPlan = pollWarpPlans.get(bIdx);
      if (pollPlan !== undefined) {
        // Generic Poll-Loop Horizon Warp: if a clean iteration just completed back to this header,
        // warp cyclesLeft in O(1) directly to the burst/timer horizon!
        emitLocalGet(w, lPollActive);
        w.i32Const(pollPlan.headerId);
        w.u8(OP_I32_EQ);
        emitLocalGet(w, lPollDirty);
        w.u8(OP_I32_EQZ);
        w.u8(OP_I32_AND);
        w.u8(OP_IF);
        w.u8(BLOCK_VOID);
        emitLoadAttentionOrIrq(w, ccb);
        w.i32Const(0);
        w.i32Load(ccb + CCB_RUN_STATE_OFF);
        w.u8(OP_I32_OR);
        w.u8(OP_I32_EQZ);
        w.u8(OP_IF);
        w.u8(BLOCK_VOID);
        // iterCycles = lPollStartCycles - lCyclesLeft -> lTmpA
        emitLocalGet(w, lPollStartCycles);
        emitLocalGet(w, lCyclesLeft);
        w.u8(OP_I32_SUB);
        emitLocalTee(w, lTmpA);
        w.i32Const(0);
        w.u8(OP_I32_GT_S);
        emitLocalGet(w, lCyclesLeft);
        emitLocalGet(w, lTmpA);
        w.u8(OP_I32_GE_S);
        w.u8(OP_I32_AND);
        w.u8(OP_IF);
        w.u8(BLOCK_VOID);
        // trips = lCyclesLeft /_u iterCycles -> lTmpB
        emitLocalGet(w, lCyclesLeft);
        emitLocalGet(w, lTmpA);
        w.u8(OP_I32_DIV_U);
        emitLocalTee(w, lTmpB);
        emitLocalGet(w, lTmpA);
        w.u8(OP_I32_MUL);
        emitLocalSet(w, lTmpAddr); // trips * iterCycles
        emitLocalGet(w, lCyclesLeft);
        emitLocalGet(w, lTmpAddr);
        w.u8(OP_I32_SUB);
        emitLocalSet(w, lCyclesLeft);
        // CCB_INSN_COUNT_OFF += i64(trips) * i64(lInsnCount - lPollStartInsns)
        w.i32Const(0);
        w.i32Const(0);
        w.i64Load(ccb + CCB_INSN_COUNT_OFF);
        emitLocalGet(w, lTmpB);
        w.u8(OP_I64_EXTEND_I32_U);
        emitLocalGet(w, lInsnCount);
        emitLocalGet(w, lPollStartInsns);
        w.u8(OP_I32_SUB);
        w.u8(OP_I64_EXTEND_I32_U);
        w.u8(OP_I64_MUL);
        w.u8(OP_I64_ADD);
        w.i64Store(ccb + CCB_INSN_COUNT_OFF);
        w.u8(OP_END);
        w.u8(OP_END);
        w.u8(OP_END);

        w.i32Const(pollPlan.headerId);
        emitLocalSet(w, lPollActive);
        emitLocalGet(w, lCyclesLeft);
        emitLocalSet(w, lPollStartCycles);
        emitLocalGet(w, lInsnCount);
        emitLocalSet(w, lPollStartInsns);
        w.i32Const(0);
        emitLocalSet(w, lPollDirty);
      } else {
        const owner = pollLoopOwner[bIdx]!;
        if (owner === 0) {
          w.i32Const(0);
          emitLocalSet(w, lPollActive);
        } else {
          emitLocalGet(w, lPollActive);
          w.i32Const(owner);
          w.u8(OP_I32_NE);
          w.u8(OP_IF);
          w.u8(BLOCK_VOID);
          w.i32Const(0);
          emitLocalSet(w, lPollActive);
          w.u8(OP_END);
        }
      }
    }

    emitBlockBody(
      w,
      layout,
      core,
      block,
      bIdx,
      blockIndexByPc,
      ssaPlan,
      regLocals,
      aliasRootLocals,
      flagLocals,
      imports,
      scratchL,
      depthToDispatch,
      depthToExit,
      blockHasWritePinList[bIdx]!,
      emitLoadPromoted,
      emitSpillAllForExit,
      alloc,
      mmioPool,
      mmioProfiles,
      blocks,
      regionLiveness,
      pollWarpPlans,
      rasLocals,
      callRetByBlock[bIdx],
      tailCfg.picTargetsByBlock?.get(block.entryPc >>> 0),
    );

    if (N > 1) {
      w.u8(OP_END); // end $b_{bIdx+1} or $default
    }
    if (maxByteBudget !== undefined && w.length + mmioHelpers.emittedBytes > maxByteBudget) {
      return {
        runFuncIdx: -1,
        runTailFuncIdx: -1,
        hasStripMine: activeLoops.size > 0,
        exceededBudget: true,
      };
    }
  }

  if (N > 1) {
    // Fell into $default -> exit
    w.u8(OP_BR);
    w.u32(1); // $exit
    w.u8(OP_END); // end $dispatch
  } else {
    w.u8(OP_END); // end $dispatch
  }
  w.u8(OP_END); // end $exit

  // Fast Tail-Call Chaining on normal block exit: pass (cyclesLeft, insnCount, r0..r3) in Wasm params!
  if (useTail) {
    // Eligible iff exitReason == QUANTUM_END && cyclesLeft > 0 && cyclesLeft < entryCyclesLeft
    // && insnCount < 0x4000_0000 && mem[ccb + CCB_ATTENTION_OFF] == 0
    emitLocalGet(w, lExitReason);
    w.u8(OP_I32_EQZ); // CPU_EXIT_QUANTUM_END === 0
    emitLocalGet(w, lCyclesLeft);
    w.i32Const(0);
    w.u8(OP_I32_GT_S);
    w.u8(OP_I32_AND);
    emitLocalGet(w, lCyclesLeft);
    emitLocalGet(w, lEntryCyclesLeft);
    w.u8(OP_I32_LT_S);
    w.u8(OP_I32_AND);
    emitLocalGet(w, lInsnCount);
    w.i32Const(0x4000_0000);
    w.u8(OP_I32_LT_U);
    w.u8(OP_I32_AND);
    emitLoadAttentionOrIrq(w, ccb);
    w.u8(OP_I32_EQZ);
    w.u8(OP_I32_AND);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);

    // 1. Direct intra-cluster `return_call` targets (zero table / dispatchTable overhead!)
    if (tailCfg.clusterFuncByPc !== undefined && tailCfg.clusterFuncByPc.size > 0) {
      const selfPc = blocks[0]!.entryPc >>> 0;
      const directTargets = new Set<number>();
      for (const blk of blocks) {
        for (const tPc of blk.targets) {
          const uPc = tPc >>> 0;
          if (uPc !== selfPc && !blockIndexByPc.has(uPc) && tailCfg.clusterFuncByPc.has(uPc)) {
            directTargets.add(uPc);
          }
        }
      }
      for (const tPc of directTargets) {
        const fnIdx = tailCfg.clusterFuncByPc.get(tPc)!;
        emitLocalGet(w, lNextPc);
        w.i32Const(tPc | 0);
        w.u8(OP_I32_EQ);
        w.u8(OP_IF);
        w.u8(BLOCK_VOID);
        emitSpillNonAbiWritten();
        emitLocalGet(w, lCyclesLeft);
        emitLocalGet(w, lInsnCount);
        for (let s = 0; s < TAIL_CALL_REG_COUNT; s++) emitLocalGet(w, 2 + s);
        w.returnCall(fnIdx);
        w.u8(OP_END);
      }
    }

    // 2. Cross-module `return_call_indirect` via per-core dispatchTable in Arena
    emitLocalGet(w, lNextPc);
    w.i32Const(1);
    w.u8(OP_I32_SHR_U);
    w.i32Const(CPU_DISPATCH_MASK);
    w.u8(OP_I32_AND);
    w.i32Const(3);
    w.u8(OP_I32_SHL);
    emitLocalTee(w, lTmpA); // slotByteOff
    w.i32Load(core.dispatchTableOffset);
    emitLocalGet(w, lNextPc);
    w.u8(OP_I32_EQ);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);
    emitLocalGet(w, lTmpA);
    w.i32Load(core.dispatchTableOffset + 4);
    emitLocalTee(w, lTmpB); // nextSlot
    w.i32Const(0);
    w.u8(OP_I32_GT_S);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);
    emitSpillNonAbiWritten();
    emitLocalGet(w, lCyclesLeft);
    emitLocalGet(w, lInsnCount);
    for (let s = 0; s < TAIL_CALL_REG_COUNT; s++) emitLocalGet(w, 2 + s);
    emitLocalGet(w, lTmpB);
    w.returnCallIndirect(tailCfg.tailTypeIdx, 0);
    w.u8(OP_END);
    w.u8(OP_END);

    w.u8(OP_END);
  }

  // Epilogue: flush ABI + written promoted regs, PC, cyclesLeft, insnCount, exitReason
  emitSpillAllForExit();

  emitStoreToArena(w, pcReg.type, pcReg.byteOffset, () => emitLocalGet(w, lNextPc));
  w.i32Const(0);
  emitLocalGet(w, lNextPc);
  w.i32Store(ccb + CCB_PC_OFF);

  w.i32Const(0);
  emitLocalGet(w, lCyclesLeft);
  w.i32Store(ccb + CCB_CYCLES_LEFT_OFF);

  w.i32Const(0);
  w.i32Const(0);
  w.i64Load(ccb + CCB_INSN_COUNT_OFF);
  emitLocalGet(w, lInsnCount);
  w.u8(OP_I64_EXTEND_I32_U);
  w.u8(OP_I64_ADD);
  w.i64Store(ccb + CCB_INSN_COUNT_OFF);

  w.i32Const(0);
  emitLocalGet(w, lExitReason);
  w.i32Store(ccb + CCB_EXIT_REASON_OFF);

  emitLocalGet(w, lExitReason);
  w.u8(OP_RETURN);

  if (useTail) {
    const runTailFuncIdx = mod.addFunction(
      [VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32],
      [VAL_I32],
      alloc.locals,
      w,
    );
    // Tiny backwards-compatible `run() -> i32` wrapper that loads cyclesLeft + ABI regs and tail-calls `runTail`
    const wrap = new ByteWriter(64);
    wrap.i32Const(0);
    wrap.i32Load(ccb + CCB_CYCLES_LEFT_OFF);
    wrap.i32Const(0);
    for (let s = 0; s < TAIL_CALL_REG_COUNT; s++) {
      if (s < tailCfg.abiRegs.length) {
        const reg = core.registers[tailCfg.abiRegs[s]!]!;
        emitLoadFromArena(wrap, reg.type, reg.byteOffset);
      } else {
        wrap.i32Const(0);
      }
    }
    wrap.returnCall(runTailFuncIdx);
    const runFuncIdx = mod.addFunction([], [VAL_I32], [], wrap);
    return { runFuncIdx, runTailFuncIdx, hasStripMine: activeLoops.size > 0 };
  }

  const runFuncIdx = mod.addFunction([], [VAL_I32], alloc.locals, w);
  return { runFuncIdx, runTailFuncIdx: -1, hasStripMine: activeLoops.size > 0 };
}

function addStandardCpuImports(
  mod: WasmModuleBuilder,
  layout: CpuArenaLayout,
  importTable: boolean,
): ImportSlots {
  mod.importMemory('env', 'memory', layout.pageCount);
  if (importTable) mod.importTable('env', 'table', 1);
  return {
    mmioRead32: mod.addImport(
      'env',
      'mmioRead32',
      [VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32],
      [VAL_I32],
    ),
    mmioRead64: mod.addImport('env', 'mmioRead64', [VAL_I32, VAL_I32, VAL_I32, VAL_I32], [VAL_I64]),
    mmioWrite32: mod.addImport(
      'env',
      'mmioWrite32',
      [VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32],
      [],
    ),
    mmioWrite64: mod.addImport(
      'env',
      'mmioWrite64',
      [VAL_I32, VAL_I32, VAL_I64, VAL_I32, VAL_I32],
      [],
    ),
    writePin: mod.addImport('env', 'writePin', [VAL_I32, VAL_I32, VAL_I32, VAL_I32], []),
    trap: mod.addImport('env', 'trap', [VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32], [VAL_I32]),
    memFill: mod.addImport(
      'env',
      'memFill',
      [VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32],
      [VAL_I32],
    ),
    memCopy: mod.addImport(
      'env',
      'memCopy',
      [VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32],
      [VAL_I32],
    ),
  };
}

interface PreparedCpuWasmBuild {
  readonly cacheKey: string;
  readonly effectiveBudget: number;
  readonly buildBytes: () => Uint8Array | undefined;
  readonly meta: Omit<CpuCompiledArtifact, 'module' | 'wasmBytes'>;
}

function prepareCpuWasmBuild(
  layout: CpuArenaLayout,
  coreIndex: number,
  blocks: readonly CpuBlock[],
  tier: 1 | 2,
  mmioProfiles: ReadonlyMap<number, CpuMmioProfile> | undefined,
  effectiveBudget: number,
  enableTailCalls: boolean,
  options: CompileCpuWasmOptions | undefined,
): PreparedCpuWasmBuild {
  const core = layout.cores[coreIndex]!;
  const useTail = enableTailCalls && detectWasmTailCallSupport();
  const abiRegs = useTail ? selectTailCallRegs(core) : [];

  let workBlocks = blocks;
  let foldedFlashHash = 0;
  let usedFlashMemories: readonly string[] = [];
  let expectedCodeEpoch: number | undefined;
  if (options?.flashPe !== undefined) {
    const pe = partiallyEvaluateReadOnlyFlash(
      layout,
      coreIndex,
      workBlocks,
      options.flashPe.arenaBytes,
    );
    workBlocks = pe.blocks;
    foldedFlashHash = pe.foldedFlashHash;
    usedFlashMemories = pe.usedMemories;
    if (foldedFlashHash !== 0) {
      expectedCodeEpoch = options.flashPe.codeEpoch;
    }
  }
  if (tier === 2 && options?.inlineHotLeaves !== false) {
    workBlocks = inlineHotLeafBlocks(layout, coreIndex, workBlocks);
  }

  const safeExecWrites = options?.safeExecutableWriteMemories;
  const safeExecKey =
    safeExecWrites !== undefined && safeExecWrites.size > 0
      ? [...safeExecWrites].sort().join(',')
      : '';
  const prevSafeExec = activeSafeExecWrites;
  const prevSafeExecKey = activeSafeExecKey;
  activeSafeExecWrites = safeExecWrites;
  activeSafeExecKey = safeExecKey;
  let relevantMmioProfiles: ReadonlyMap<number, CpuMmioProfile> | undefined;
  try {
    relevantMmioProfiles = filterRelevantMmioProfiles(layout, workBlocks, mmioProfiles);
  } finally {
    activeSafeExecWrites = prevSafeExec;
    activeSafeExecKey = prevSafeExecKey;
  }

  let icKey = '0';
  if (relevantMmioProfiles !== undefined && relevantMmioProfiles.size > 0) {
    const parts: string[] = [];
    for (const [k, p] of relevantMmioProfiles) {
      if (p.inline !== undefined) {
        const ih = hashInlineMmioFragment(p.inline);
        parts.push(
          `${k}:${p.sitePc ?? -1}:${p.spaceIndex}:${p.addr >>> 0}:${p.width}:${p.isWrite ? 1 : 0}:${p.inline.tape.length}:${ih.toString(16)}`,
        );
      }
    }
    if (parts.length > 0) {
      parts.sort();
      icKey = parts.join(';');
    }
  }
  let picKey = '0';
  const picMap = options?.picTargetsByBlock;
  if (picMap !== undefined && picMap.size > 0) {
    const picParts: string[] = [];
    for (let i = 0; i < workBlocks.length; i++) {
      const ep = workBlocks[i]!.entryPc >>> 0;
      const targets = picMap.get(ep);
      if (targets !== undefined && targets.length > 0) {
        picParts.push(`${ep.toString(16)}:${targets.map((t) => (t >>> 0).toString(16)).join(',')}`);
      }
    }
    if (picParts.length > 0) picKey = picParts.join(';');
  }
  const flashKey =
    foldedFlashHash !== 0 ? `|fp=${foldedFlashHash.toString(16)}@${expectedCodeEpoch ?? 0}` : '';
  const picKeySeg = picKey !== '0' ? `|pic=${picKey}` : '';
  const safeExecSeg = safeExecKey.length > 0 ? `|se=${safeExecKey}` : '';
  const cacheKey = `${tier}|tc=${useTail ? 1 : 0}|b=${effectiveBudget}|${layout.signature}|c${coreIndex}|${workBlocks
    .map((b) => `${b.entryPc.toString(16)}:${b.codeHash}:${b.opCount}:${hashBlockIr(b)}`)
    .join(',')}|ic=${icKey}${flashKey}${picKeySeg}${safeExecSeg}`;

  const buildModuleBytes = (
    enableStripMine: boolean,
  ): { readonly bytes: Uint8Array | undefined; readonly hasStripMine: boolean } => {
    const savedWrites = activeSafeExecWrites;
    const savedKey = activeSafeExecKey;
    activeSafeExecWrites = safeExecWrites;
    activeSafeExecKey = safeExecKey;
    try {
      const mod = new WasmModuleBuilder();
      const imports = addStandardCpuImports(mod, layout, useTail);
      const tailTypeIdx = useTail
        ? mod.addType([VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32], [VAL_I32])
        : -1;
      const { runFuncIdx, runTailFuncIdx, hasStripMine, exceededBudget } = emitRegionFunction(
        mod,
        imports,
        layout,
        core,
        workBlocks,
        enableStripMine,
        relevantMmioProfiles,
        {
          enabled: useTail,
          tailTypeIdx,
          abiRegs,
          picTargetsByBlock: picMap,
          expectedCodeEpoch,
        },
        effectiveBudget,
      );
      if (exceededBudget) {
        return { bytes: undefined, hasStripMine };
      }
      mod.exportFunction('run', runFuncIdx);
      if (useTail && runTailFuncIdx >= 0) {
        mod.exportFunction('runTail', runTailFuncIdx);
      }
      return { bytes: mod.finish(), hasStripMine };
    } finally {
      activeSafeExecWrites = savedWrites;
      activeSafeExecKey = savedKey;
    }
  };

  const buildBytes = (): Uint8Array | undefined => {
    const first = buildModuleBytes(true);
    if (first.bytes !== undefined && first.bytes.byteLength <= effectiveBudget) {
      return first.bytes;
    }
    if (!first.hasStripMine) {
      return undefined;
    }
    const second = buildModuleBytes(false);
    return second.bytes !== undefined && second.bytes.byteLength <= effectiveBudget
      ? second.bytes
      : undefined;
  };

  const headCycles = workBlocks[0]!.totalCycles;
  return {
    cacheKey,
    effectiveBudget,
    buildBytes,
    meta: {
      blockCount: workBlocks.length,
      tier,
      ...(useTail ? { usesTailCall: true } : {}),
      ...(headCycles !== blocks[0]!.totalCycles ? { entryCycles: headCycles } : {}),
      ...(expectedCodeEpoch !== undefined ? { codeEpoch: expectedCodeEpoch } : {}),
      ...(usedFlashMemories.length > 0 ? { usedFlashMemories } : {}),
    },
  };
}

/**
 * Checks whether an already-compiled Wasm artifact for the given region & options is present in
 * `cache` without invoking synchronous `new WebAssembly.Module()`.
 */
export function lookupCachedCpuWasm(
  layout: CpuArenaLayout,
  coreIndex: number,
  blocks: readonly CpuBlock[],
  tier: 1 | 2,
  cache: CpuWasmArtifactCache,
  mmioProfiles?: ReadonlyMap<number, CpuMmioProfile>,
  maxModuleBytes?: number,
  enableTailCalls = false,
  options?: CompileCpuWasmOptions,
): CpuCompiledArtifact | undefined {
  if (blocks.length === 0) return undefined;
  const effectiveBudget =
    maxModuleBytes ?? (tier === 2 ? CPU_WASM_TIER2_BUDGET_SYNC : CPU_WASM_MODULE_BUDGET);
  const prep = prepareCpuWasmBuild(
    layout,
    coreIndex,
    blocks,
    tier,
    mmioProfiles,
    effectiveBudget,
    enableTailCalls,
    options,
  );
  return cache.get(prep.cacheKey);
}

/**
 * Compiles one or more connected CpuBlocks into a standalone WebAssembly.Module
 * executing directly against the shared CpuArena memory.
 */
export function compileCpuBlocksToWasm(
  layout: CpuArenaLayout,
  coreIndex: number,
  blocks: readonly CpuBlock[],
  tier: 1 | 2,
  cache?: CpuWasmArtifactCache,
  mmioProfiles?: ReadonlyMap<number, CpuMmioProfile>,
  maxModuleBytes?: number,
  enableTailCalls = false,
  options?: CompileCpuWasmOptions,
): CpuCompiledArtifact | undefined {
  const wasmApi = getWasmHostApi();
  if (wasmApi === undefined || blocks.length === 0) return undefined;

  const effectiveBudget =
    maxModuleBytes ?? (tier === 2 ? detectCpuWasmSyncBudget() : CPU_WASM_MODULE_BUDGET);
  if (
    cache !== undefined &&
    maxModuleBytes === undefined &&
    tier === 2 &&
    effectiveBudget !== CPU_WASM_TIER2_BUDGET_SYNC
  ) {
    const fullPrep = prepareCpuWasmBuild(
      layout,
      coreIndex,
      blocks,
      tier,
      mmioProfiles,
      CPU_WASM_TIER2_BUDGET_SYNC,
      enableTailCalls,
      options,
    );
    const cachedFull = cache.get(fullPrep.cacheKey);
    if (cachedFull !== undefined) return cachedFull;
  }
  const prep = prepareCpuWasmBuild(
    layout,
    coreIndex,
    blocks,
    tier,
    mmioProfiles,
    effectiveBudget,
    enableTailCalls,
    options,
  );

  if (cache !== undefined) {
    const cached = cache.get(prep.cacheKey);
    if (cached !== undefined) return cached;
  }

  const bytes = prep.buildBytes();
  if (bytes === undefined) return undefined;

  let modHandle: WasmModuleHandle;
  try {
    modHandle = new wasmApi.Module(bytes);
  } catch (err) {
    if (bytes.byteLength > CPU_WASM_MODULE_BUDGET) {
      return undefined;
    }
    throw err;
  }

  const compiled: CpuCompiledArtifact = {
    ...prep.meta,
    module: modHandle,
    wasmBytes: bytes.byteLength,
  };
  cache?.set(prep.cacheKey, compiled, bytes);
  return compiled;
}

/**
 * Non-blocking asynchronous compilation via `WebAssembly.compile()`. Unblocks browser main-thread
 * synchronous size caps (`CPU_WASM_MODULE_BUDGET = 3840`) by compiling full `CPU_WASM_TIER2_BUDGET_SYNC`
 * (64 KB) regions in background worker threads and hydrating any attached `CpuPersistentArtifactStore`.
 */
export async function compileCpuBlocksToWasmAsync(
  layout: CpuArenaLayout,
  coreIndex: number,
  blocks: readonly CpuBlock[],
  tier: 1 | 2,
  cache?: CpuWasmArtifactCache,
  mmioProfiles?: ReadonlyMap<number, CpuMmioProfile>,
  maxModuleBytes?: number,
  enableTailCalls = false,
  options?: CompileCpuWasmOptions,
): Promise<CpuCompiledArtifact | undefined> {
  const wasmApi = getWasmHostApi();
  if (wasmApi === undefined || blocks.length === 0) return undefined;

  const effectiveBudget = maxModuleBytes ?? CPU_WASM_TIER2_BUDGET_SYNC;
  const prep = prepareCpuWasmBuild(
    layout,
    coreIndex,
    blocks,
    tier,
    mmioProfiles,
    effectiveBudget,
    enableTailCalls,
    options,
  );

  if (cache !== undefined) {
    const cached = cache.get(prep.cacheKey);
    if (cached !== undefined) return cached;
    return cache.getOrStartAsync(prep.cacheKey, effectiveBudget, prep.buildBytes, prep.meta);
  }

  const bytes = prep.buildBytes();
  if (bytes === undefined) return undefined;
  const modHandle =
    typeof wasmApi.compile === 'function'
      ? await wasmApi.compile(bytes)
      : new wasmApi.Module(bytes);
  return {
    ...prep.meta,
    module: modHandle,
    wasmBytes: bytes.byteLength,
  };
}

/**
 * Multi-function Wasm module batching: compiles a cluster of hot block groups (e.g. a hot page
 * or call-graph neighborhood) into a SINGLE `WebAssembly.Module` where intra-cluster transitions
 * use direct `return_call` (zero `WebAssembly.Table` / `dispatchTable` overhead) and cross-cluster
 * transitions use `return_call_indirect`, keeping hot GPRs in Wasm parameters throughout.
 */
export function compileCpuClusterToWasm(
  layout: CpuArenaLayout,
  coreIndex: number,
  blockGroups: readonly (readonly CpuBlock[])[],
  mmioProfiles?: ReadonlyMap<number, CpuMmioProfile>,
  maxModuleBytes?: number,
): CpuCompiledClusterArtifact | undefined {
  const wasmApi = getWasmHostApi();
  if (wasmApi === undefined || blockGroups.length === 0) return undefined;
  for (const g of blockGroups) {
    if (g.length === 0) return undefined;
  }

  const core = layout.cores[coreIndex]!;
  const useTail = detectWasmTailCallSupport();
  const abiRegs = useTail ? selectTailCallRegs(core) : [];
  const effectiveBudget = maxModuleBytes ?? detectCpuWasmSyncBudget();

  const buildClusterBytes = (enableStripMine: boolean): Uint8Array => {
    const mod = new WasmModuleBuilder();
    const imports = addStandardCpuImports(mod, layout, useTail);
    const tailTypeIdx = useTail
      ? mod.addType([VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32], [VAL_I32])
      : -1;

    // Precompute deterministic function indices: each group emits (runTail, run) = 2 funcs in tail mode
    const baseFnIdx = mod.reserveFunctionIndex();
    const clusterFuncByPc = new Map<number, number>();
    if (useTail) {
      for (let g = 0; g < blockGroups.length; g++) {
        clusterFuncByPc.set(blockGroups[g]![0]!.entryPc >>> 0, baseFnIdx + g * 2);
      }
    }

    for (let g = 0; g < blockGroups.length; g++) {
      const { runFuncIdx, runTailFuncIdx } = emitRegionFunction(
        mod,
        imports,
        layout,
        core,
        blockGroups[g]!,
        enableStripMine,
        mmioProfiles,
        { enabled: useTail, tailTypeIdx, abiRegs, clusterFuncByPc },
      );
      mod.exportFunction(`run_${g}`, runFuncIdx);
      if (useTail && runTailFuncIdx >= 0) {
        mod.exportFunction(`runTail_${g}`, runTailFuncIdx);
      }
    }
    return mod.finish();
  };

  let bytes = buildClusterBytes(true);
  if (bytes.byteLength > effectiveBudget) {
    bytes = buildClusterBytes(false);
  }
  if (bytes.byteLength > effectiveBudget) {
    return undefined;
  }

  let modHandle: WasmModuleHandle;
  try {
    modHandle = new wasmApi.Module(bytes);
  } catch (err) {
    if (bytes.byteLength > CPU_WASM_MODULE_BUDGET) {
      return undefined;
    }
    throw err;
  }

  let totalBlockCount = 0;
  const entryPcs: number[] = [];
  for (const g of blockGroups) {
    totalBlockCount += g.length;
    entryPcs.push(g[0]!.entryPc >>> 0);
  }
  return {
    module: modHandle,
    wasmBytes: bytes.byteLength,
    entryPcs,
    totalBlockCount,
    usesTailCall: useTail,
  };
}

export function instantiateCpuClusterArtifact(
  artifact: CpuCompiledClusterArtifact,
  memory: WasmMemoryHandle,
  callbacks: CpuRuntimeCallbacks,
  table?: WasmTableHandle,
): CpuCompiledClusterInstance {
  const wasmApi = getWasmHostApi();
  if (wasmApi === undefined) {
    throw new Error('WebAssembly is unavailable in this environment');
  }
  const envImports: Record<
    string,
    WasmMemoryHandle | WasmTableHandle | ((...args: number[]) => number | void)
  > = {
    memory,
    mmioRead32: callbacks.mmioRead32,
    mmioRead64: callbacks.mmioRead64 as unknown as (...args: number[]) => number | void,
    mmioWrite32: callbacks.mmioWrite32,
    mmioWrite64: callbacks.mmioWrite64 as unknown as (...args: number[]) => number | void,
    writePin: callbacks.writePinDrive,
    trap: callbacks.trap,
    memFill: callbacks.memFill,
    memCopy: callbacks.memCopy ?? (() => 0),
  };
  if (artifact.usesTailCall) {
    envImports.table = table ?? new wasmApi.Table({ initial: 1, element: 'anyfunc' });
  }
  const inst: WasmInstanceHandle = new wasmApi.Instance(artifact.module, { env: envImports });
  const entries = new Map<number, CpuCompiledInstance>();
  for (let g = 0; g < artifact.entryPcs.length; g++) {
    const pc = artifact.entryPcs[g]!;
    const rawRun = inst.exports[`run_${g}`];
    const rawRunTail = artifact.usesTailCall ? inst.exports[`runTail_${g}`] : undefined;
    entries.set(pc, {
      run: rawRun as () => number,
      rawRunFn: rawRun,
      ...(rawRunTail !== undefined ? { rawRunTailFn: rawRunTail } : {}),
      wasmBytes: artifact.wasmBytes,
      blockCount: 1,
      tier: 2,
    });
  }
  return {
    entries,
    wasmBytes: artifact.wasmBytes,
    totalBlockCount: artifact.totalBlockCount,
  };
}

export function instantiateCpuArtifact(
  artifact: CpuCompiledArtifact,
  memory: WasmMemoryHandle,
  callbacks: CpuRuntimeCallbacks,
  table?: WasmTableHandle,
): CpuCompiledInstance {
  const wasmApi = getWasmHostApi();
  if (wasmApi === undefined) {
    throw new Error('WebAssembly is unavailable in this environment');
  }
  const envImports: Record<
    string,
    WasmMemoryHandle | WasmTableHandle | ((...args: number[]) => number | void)
  > = {
    memory,
    mmioRead32: callbacks.mmioRead32,
    mmioRead64: callbacks.mmioRead64 as unknown as (...args: number[]) => number | void,
    mmioWrite32: callbacks.mmioWrite32,
    mmioWrite64: callbacks.mmioWrite64 as unknown as (...args: number[]) => number | void,
    writePin: callbacks.writePinDrive,
    trap: callbacks.trap,
    memFill: callbacks.memFill,
    memCopy: callbacks.memCopy ?? (() => 0),
  };
  if (artifact.usesTailCall) {
    envImports.table = table ?? new wasmApi.Table({ initial: 1, element: 'anyfunc' });
  }
  const inst: WasmInstanceHandle = new wasmApi.Instance(artifact.module, { env: envImports });
  return {
    run: inst.exports.run as () => number,
    rawRunFn: inst.exports.run,
    ...(artifact.usesTailCall ? { rawRunTailFn: inst.exports.runTail } : {}),
    wasmBytes: artifact.wasmBytes,
    blockCount: artifact.blockCount,
    tier: artifact.tier,
    ...(artifact.entryCycles !== undefined ? { entryCycles: artifact.entryCycles } : {}),
  };
}

interface MmioHelperContext {
  readonly mod: WasmModuleBuilder;
  readonly funcs: Map<string, number>;
  emittedBytes: number;
}

interface ScratchLocals {
  readonly lCyclesLeft: number;
  readonly lInsnCount: number;
  readonly lNextPc: number;
  readonly lExitReason: number;
  readonly lBlockIdx: number;
  readonly lPinExit: number;
  readonly lTmpA: number;
  readonly lTmpB: number;
  readonly lTmpAddr: number;
  readonly lTmpTlb: number;
  readonly lTmpI64: number;
  readonly lTmpI64B: number;
  readonly lPollDirty: number;
  readonly mmioHelpers?: MmioHelperContext | undefined;
  readonly spillAbiRegs?: (() => void) | undefined;
  readonly reloadAbiRegs?: (() => void) | undefined;
  readonly spillHostCycles?: ((cycleAdd: number) => void) | undefined;
}

function emitStripMinedLoopPreheaderAndChunk(
  w: ByteWriter,
  layout: CpuArenaLayout,
  core: CpuCoreLayout,
  loop: StripMinedLoopPlan,
  allBlocks: readonly CpuBlock[],
  ssaPlans: readonly BlockSsaPlan[],
  regLocals: ReadonlyMap<number, number>,
  aliasRootLocals: ReadonlyMap<number, number>,
  flagLocals: ReadonlyMap<number, number>,
  imports: ImportSlots,
  L: ScratchLocals,
  lChunkRem: number,
  lHoistDeltas: readonly number[],
  alloc: LocalAllocator,
  mmioPool: LocalPool,
  mmioProfiles?: ReadonlyMap<number, CpuMmioProfile>,
  regionLiveness?: RegionFlagLiveness,
): void {
  const ccb = core.ccbOffset;
  const m = loop.loopBlockIndices.length;
  const topoIdxOf = new Map<number, number>();
  loop.loopBlockIndices.forEach((b, k) => topoIdxOf.set(b, k));
  const headerEntryPc = allBlocks[loop.headerIdx]!.entryPc >>> 0;

  // (block $chunk_exit (loop $chunk_outer ... (loop $chunk_inner ...) br $chunk_outer))
  w.u8(OP_BLOCK);
  w.u8(BLOCK_VOID); // $chunk_exit
  w.u8(OP_LOOP);
  w.u8(BLOCK_VOID); // $chunk_outer

  // 1. Coalesced budget check: lCyclesLeft >= 16 * maxIterCycles
  emitLocalGet(w, L.lCyclesLeft);
  w.i32Const(STRIP_MINE_CHUNK * loop.maxIterCycles);
  w.u8(OP_I32_LT_S);
  w.u8(OP_BR_IF);
  w.u32(1);

  // 2. Coalesced attention / IRQ / run-state check
  emitLoadAttentionOrIrq(w, ccb);
  w.u8(OP_BR_IF);
  w.u32(1);

  // 3. Dynamic limit monotonicity guard (if limitIsReg && |step| > 1)
  const absStep = loop.cntStep < 0 ? -loop.cntStep >>> 0 : loop.cntStep >>> 0;
  if (loop.limitIsReg && loop.condOp !== 'ne' && absStep > 1) {
    emitReadPromotedOrArenaReg(w, core, loop.limitRegIndex, regLocals, aliasRootLocals);
    if (loop.condOp === 'ltu' || loop.condOp === 'leu') {
      w.i32Const(((loop.cntMask >>> 0) - absStep) | 0);
      w.u8(OP_I32_GT_U);
    } else if (loop.condOp === 'gtu' || loop.condOp === 'geu') {
      w.i32Const((absStep - 1) | 0);
      w.u8(OP_I32_LT_U);
    } else if (loop.condOp === 'lts' || loop.condOp === 'les') {
      w.i32Const((0x7fff_ffff - absStep) | 0);
      w.u8(OP_I32_GT_S);
    } else {
      w.i32Const((-2147483648 + absStep - 1) | 0);
      w.u8(OP_I32_LT_S);
    }
    w.u8(OP_BR_IF);
    w.u32(1);
  }

  // 4. Counted trip bound check: distMinus1(cur) >= 16
  emitReadPromotedOrArenaReg(w, core, loop.cntRegIndex, regLocals, aliasRootLocals);
  if (loop.isPreUpdateCmp) {
    w.i32Const(-loop.cntStep | 0);
    w.u8(OP_I32_ADD);
  }
  if (loop.cntMask !== 0xffff_ffff) {
    w.i32Const(loop.cntMask | 0);
    w.u8(OP_I32_AND);
  }
  emitLocalSet(w, L.lTmpB);
  emitComputeDistMinus1(
    w,
    L,
    loop.cntStep,
    loop.cntLimit,
    loop.cntMask,
    loop.condOp,
    loop.limitIsReg
      ? () => emitReadPromotedOrArenaReg(w, core, loop.limitRegIndex, regLocals, aliasRootLocals)
      : undefined,
  );
  w.i32Const(STRIP_MINE_CHUNK);
  w.u8(OP_I32_LT_U);
  w.u8(OP_BR_IF);
  w.u32(1);

  // 5. Hoisted Soft-TLB checks (1 page-span + alignment + 1 TLB tag check per pointer group)
  for (let gIdx = 0; gIdx < loop.hoistedGroups.length; gIdx++) {
    const G = loop.hoistedGroups[gIdx]!;
    const sp = G.space;
    const pageMask = ~(sp.pageSize - 1) | 0;

    // basePtr0 -> L.lTmpAddr
    if (G.baseKind === 'const') {
      w.i32Const(G.constBase | 0);
    } else if (G.baseKind === 'ptr') {
      emitReadPromotedOrArenaReg(w, core, G.baseReg, regLocals, aliasRootLocals);
    } else {
      if (G.baseReg >= 0) {
        emitReadPromotedOrArenaReg(w, core, G.baseReg, regLocals, aliasRootLocals);
      } else {
        w.i32Const(G.constBase | 0);
      }
      emitReadPromotedOrArenaReg(w, core, G.idxReg, regLocals, aliasRootLocals);
      if (G.scale > 0) {
        w.i32Const(G.scale);
        w.u8(OP_I32_SHL);
      }
      w.u8(OP_I32_ADD);
    }
    if (sp.addressMask !== 0xffff_ffff) {
      w.i32Const(sp.addressMask | 0);
      w.u8(OP_I32_AND);
    }
    emitLocalSet(w, L.lTmpAddr);

    // firstAddr -> L.lTmpA, lastAddr -> L.lTmpB
    emitLocalGet(w, L.lTmpAddr);
    if (G.minAccessOff !== 0) {
      w.i32Const(G.minAccessOff | 0);
      w.u8(OP_I32_ADD);
    }
    emitLocalTee(w, L.lTmpA);
    if (G.spanMinus1 !== 0) {
      w.i32Const(G.spanMinus1 | 0);
      w.u8(OP_I32_ADD);
    }
    emitLocalSet(w, L.lTmpB);

    // Wraparound check: firstAddr >_u lastAddr -> bail
    emitLocalGet(w, L.lTmpA);
    emitLocalGet(w, L.lTmpB);
    w.u8(OP_I32_GT_U);
    w.u8(OP_BR_IF);
    w.u32(1);

    // Page-span check: ((firstAddr ^ lastAddr) & pageMask) != 0 -> bail
    emitLocalGet(w, L.lTmpA);
    emitLocalGet(w, L.lTmpB);
    w.u8(OP_I32_XOR);
    w.i32Const(pageMask);
    w.u8(OP_I32_AND);
    w.u8(OP_BR_IF);
    w.u32(1);

    if (sp.addressBits < 32) {
      emitLocalGet(w, L.lTmpB);
      w.i32Const(sp.addressMask | 0);
      w.u8(OP_I32_GT_U);
      w.u8(OP_BR_IF);
      w.u32(1);
    }

    for (const ac of G.alignChecks) {
      emitLocalGet(w, L.lTmpAddr);
      if (ac.offMod !== 0) {
        w.i32Const(ac.offMod);
        w.u8(OP_I32_ADD);
      }
      w.i32Const(ac.width - 1);
      w.u8(OP_I32_AND);
      w.u8(OP_BR_IF);
      w.u32(1);
    }

    // Soft-TLB lookup for firstAddr
    emitLocalGet(w, L.lTmpA);
    w.i32Const(sp.pageBits);
    w.u8(OP_I32_SHR_U);
    w.i32Const(sp.tlbEntries - 1);
    w.u8(OP_I32_AND);
    w.i32Const(4);
    w.u8(OP_I32_SHL);
    w.i32Const(sp.tlbOffset);
    w.u8(OP_I32_ADD);
    emitLocalSet(w, L.lTmpTlb);

    emitLocalGet(w, L.lTmpA);
    w.i32Const(pageMask);
    w.u8(OP_I32_AND);
    emitLocalSet(w, L.lTmpB); // pageBase

    if (G.needsRead) {
      emitLocalGet(w, L.lTmpTlb);
      w.i32Load(TLB_READ_TAG_OFF);
      emitLocalGet(w, L.lTmpB);
      w.u8(OP_I32_NE);
      w.u8(OP_BR_IF);
      w.u32(1);
    }
    if (G.needsWrite) {
      emitLocalGet(w, L.lTmpTlb);
      w.i32Load(TLB_WRITE_TAG_OFF);
      emitLocalGet(w, L.lTmpB);
      w.u8(OP_I32_NE);
      w.u8(OP_BR_IF);
      w.u32(1);
    }

    emitLocalGet(w, L.lTmpTlb);
    w.i32Load(TLB_ARENA_DELTA_OFF);
    emitLocalSet(w, lHoistDeltas[gIdx]!);
  }

  // All preheader checks passed!
  if (loop.uniformAccounting) {
    emitLocalGet(w, L.lCyclesLeft);
    w.i32Const(STRIP_MINE_CHUNK * loop.iterCycles);
    w.u8(OP_I32_SUB);
    emitLocalSet(w, L.lCyclesLeft);

    if (loop.iterInsns > 0) {
      emitLocalGet(w, L.lInsnCount);
      w.i32Const(STRIP_MINE_CHUNK * loop.iterInsns);
      w.u8(OP_I32_ADD);
      emitLocalSet(w, L.lInsnCount);
    }
  }

  w.i32Const(STRIP_MINE_CHUNK);
  emitLocalSet(w, lChunkRem);

  w.u8(OP_LOOP);
  w.u8(BLOCK_VOID); // $chunk_inner

  w.u8(OP_BLOCK);
  w.u8(BLOCK_VOID); // $iter_done
  for (let j = m - 1; j >= 1; j--) {
    w.u8(OP_BLOCK);
    w.u8(BLOCK_VOID); // $b_j
  }

  for (let k = 0; k < m; k++) {
    const bIdx = loop.loopBlockIndices[k]!;
    const blk = allBlocks[bIdx]!;
    const { vMap, constDefOp } = ssaPlans[bIdx]!;
    const { tape, opCount, f64Pool } = blk;
    const flagPlan = regionLiveness?.blockPlans[bIdx];

    if (!loop.uniformAccounting) {
      emitLocalGet(w, L.lCyclesLeft);
      w.i32Const(blk.totalCycles);
      w.u8(OP_I32_SUB);
      emitLocalSet(w, L.lCyclesLeft);
      if (blk.instructionCount > 0) {
        emitLocalGet(w, L.lInsnCount);
        w.i32Const(blk.instructionCount);
        w.u8(OP_I32_ADD);
        emitLocalSet(w, L.lInsnCount);
      }
    }

    const constI32Vals = new Map<number, number>();
    const emitValGet = (valId: number): void => {
      const constIdx = constDefOp[valId]!;
      if (constIdx >= 0) {
        const cBase = constIdx * IR_STRIDE;
        const cOp = tape[cBase]! as CpuOp;
        const ca = tape[cBase + 2]!;
        if (cOp === CpuOp.CONST_I32) {
          w.i32Const(ca);
        } else if (cOp === CpuOp.CONST_I64) {
          const cb = tape[cBase + 3]!;
          w.i64Const((BigInt(cb) << 32n) | BigInt(ca >>> 0));
        } else if (cOp === CpuOp.CONST_F32) {
          w.i32Const(ca);
          w.u8(OP_F32_REINTERPRET_I32);
        } else {
          w.f64Const(f64Pool[ca]!);
        }
        return;
      }
      const loc = vMap[valId]!;
      if (loc < 0) {
        throw new Error(`Internal Wasm codegen error: unallocated SSA valId ${valId}`);
      }
      emitLocalGet(w, loc);
    };

    const emitChunkMaterializeFlags = (mask: Uint32Array | null): void => {
      if (flagPlan === undefined || flagPlan.deferredFlagWrites.length === 0) return;
      const activeFlags =
        mask === null
          ? flagPlan.deferredFlagWrites
          : flagPlan.deferredFlagWrites.filter((fw) => hasFlagBit(mask, fw.flagIdx));
      if (activeFlags.length === 0) return;

      if (flagPlan.deferredSunkOps.length > 0) {
        const needed = new Uint8Array(blk.valCount);
        for (const fw of activeFlags) needed[fw.valId] = 1;
        const emitSunk = new Uint8Array(flagPlan.deferredSunkOps.length);
        for (let s = flagPlan.deferredSunkOps.length - 1; s >= 0; s--) {
          const opIdx: number = flagPlan.deferredSunkOps[s]!;
          const sBase: number = opIdx * IR_STRIDE;
          const sOp = tape[sBase]! as CpuOp;
          const sr = tape[sBase + 1]!;
          if (needed[sr] === 0) continue;
          emitSunk[s] = 1;
          if (hasValArgA(sOp) && tape[sBase + 2]! >= 0) needed[tape[sBase + 2]!] = 1;
          if (hasValArgB(sOp) && tape[sBase + 3]! >= 0) needed[tape[sBase + 3]!] = 1;
          if (hasValArgC(sOp) && tape[sBase + 4]! >= 0) needed[tape[sBase + 4]!] = 1;
        }
        for (let s = 0; s < flagPlan.deferredSunkOps.length; s++) {
          if (emitSunk[s] === 0) continue;
          const opIdx: number = flagPlan.deferredSunkOps[s]!;
          const sBase: number = opIdx * IR_STRIDE;
          const sOp = tape[sBase]! as CpuOp;
          const sr = tape[sBase + 1]!;
          const sa = tape[sBase + 2]!;
          const sb = tape[sBase + 3]!;
          const sc = tape[sBase + 4]!;
          if (constDefOp[sr]! >= 0) continue;
          emitPureCpuOp(w, sOp, sr, sa, sb, sc, emitValGet, vMap[sr]!, L);
        }
      }

      for (const fw of activeFlags) {
        const loc = flagLocals.get(fw.flagIdx);
        emitValGet(fw.valId);
        w.i32Const(0);
        w.u8(OP_I32_NE);
        if (loc !== undefined) {
          emitLocalSet(w, loc);
        } else {
          emitLocalSet(w, L.lTmpA);
          w.i32Const(0);
          emitLocalGet(w, L.lTmpA);
          w.i32Store8(core.flags[fw.flagIdx]!.byteOffset);
        }
      }
    };

    let pendingIfDepth = 0;
    let insnPc = blk.entryPc >>> 0;
    let insnCycles = blk.totalCycles;
    let insnCycleOff = 0;

    const emitChunkJump = (targetPc: number): void => {
      const uTarget = targetPc >>> 0;
      const targetIdx =
        uTarget === headerEntryPc
          ? loop.headerIdx
          : loop.loopBlockIndices.find((idx) => allBlocks[idx]!.entryPc >>> 0 === uTarget);
      if (targetIdx === undefined) {
        throw new Error(`Strip-mine jump target 0x${uTarget.toString(16)} outside loop`);
      }
      if (regionLiveness !== undefined) {
        emitChunkMaterializeFlags(regionLiveness.liveIn[targetIdx]!);
      } else {
        emitChunkMaterializeFlags(null);
      }
      if (uTarget === headerEntryPc) {
        if (!(k === m - 1 && pendingIfDepth === 0)) {
          w.u8(OP_BR);
          w.u32(m - 1 - k + pendingIfDepth); // $iter_done
        }
      } else {
        const j = topoIdxOf.get(targetIdx)!;
        if (!(j === k + 1 && pendingIfDepth === 0)) {
          w.u8(OP_BR);
          w.u32(j - k - 1 + pendingIfDepth); // $b_j
        }
      }
    };

    for (let i = 0; i < opCount; i++) {
      if (flagPlan !== undefined && (flagPlan.deadFlagOp[i] !== 0 || flagPlan.sunkOp[i] !== 0)) {
        continue;
      }
      const base = i * IR_STRIDE;
      const op = tape[base]! as CpuOp;
      const r = tape[base + 1]!;
      const a = tape[base + 2]!;
      const b = tape[base + 3]!;
      const c = tape[base + 4]!;

      switch (op) {
        case CpuOp.NOP:
          break;
        case CpuOp.INSN_MARK:
          insnPc = r >>> 0;
          insnCycles = b;
          insnCycleOff = c;
          break;
        case CpuOp.CONST_I32:
          constI32Vals.set(r, a | 0);
          break;
        case CpuOp.COPY: {
          const cv = constI32Vals.get(a);
          if (cv !== undefined) constI32Vals.set(r, cv);
          if (constDefOp[r]! >= 0) break;
          const dst = vMap[r]!;
          if (dst >= 0) {
            emitValGet(a);
            emitLocalSet(w, dst);
          }
          break;
        }
        case CpuOp.CONST_I64:
        case CpuOp.CONST_F32:
        case CpuOp.CONST_F64:
          break;
        case CpuOp.READ_REG: {
          const dst = vMap[r]!;
          if (dst < 0) break;
          emitReadPromotedOrArenaReg(w, core, a, regLocals, aliasRootLocals);
          emitLocalSet(w, dst);
          break;
        }
        case CpuOp.WRITE_REG:
          emitWritePromotedOrArenaReg(w, core, r, regLocals, aliasRootLocals, () => emitValGet(a));
          break;
        case CpuOp.READ_FLAG: {
          const dst = vMap[r]!;
          if (dst < 0) break;
          const loc = flagLocals.get(a);
          if (loc !== undefined) {
            emitLocalGet(w, loc);
          } else {
            w.i32Const(0);
            w.i32Load8U(core.flags[a]!.byteOffset);
          }
          emitLocalSet(w, dst);
          break;
        }
        case CpuOp.WRITE_FLAG: {
          const loc = flagLocals.get(r);
          emitValGet(a);
          w.i32Const(0);
          w.u8(OP_I32_NE);
          if (loc !== undefined) {
            emitLocalSet(w, loc);
          } else {
            emitLocalSet(w, L.lTmpA);
            w.i32Const(0);
            emitLocalGet(w, L.lTmpA);
            w.i32Store8(core.flags[r]!.byteOffset);
          }
          break;
        }
        case CpuOp.IF:
          emitValGet(a);
          w.u8(OP_IF);
          w.u8(BLOCK_VOID);
          pendingIfDepth++;
          break;
        case CpuOp.ELSE:
          w.u8(OP_ELSE);
          break;
        case CpuOp.END_IF:
          w.u8(OP_END);
          pendingIfDepth--;
          break;
        case CpuOp.LOAD: {
          const gIdx = loop.accessGroupByOp.get(`${bIdx}:${i}`);
          if (gIdx !== undefined) {
            const sp = layout.spaces[b]!;
            const width = unpackMemWidth(c);
            const signed = unpackMemSigned(c);
            const bigEndian = unpackMemBigEndian(c);
            const deltaLoc = lHoistDeltas[gIdx]!;
            emitRamLoad(
              w,
              width,
              signed,
              bigEndian,
              () => {
                emitValGet(a);
                if (sp.addressMask !== 0xffff_ffff) {
                  w.i32Const(sp.addressMask | 0);
                  w.u8(OP_I32_AND);
                }
                emitLocalGet(w, deltaLoc);
                w.u8(OP_I32_ADD);
              },
              0,
              L,
            );
            emitResultSet(w, vMap[r]!);
          } else {
            const sp = layout.spaces[b]!;
            const width = unpackMemWidth(c);
            const signed = unpackMemSigned(c);
            const bigEndian = unpackMemBigEndian(c);
            const addrCv = constI32Vals.get(a);
            const constAddr = addrCv !== undefined ? (addrCv & sp.addressMask) >>> 0 : undefined;
            emitSpaceLoad(
              w,
              layout,
              core,
              sp,
              width,
              signed,
              bigEndian,
              () => emitValGet(a),
              vMap[r]!,
              insnCycleOff,
              insnCycles,
              blk.totalCycles,
              imports,
              L,
              alloc,
              mmioPool,
              regLocals,
              aliasRootLocals,
              flagLocals,
              mmioProfiles,
              constAddr,
              insnPc,
            );
          }
          break;
        }
        case CpuOp.STORE: {
          const gIdx = loop.accessGroupByOp.get(`${bIdx}:${i}`);
          if (gIdx !== undefined) {
            const sp = layout.spaces[r]!;
            const width = unpackMemWidth(c);
            const bigEndian = unpackMemBigEndian(c);
            const deltaLoc = lHoistDeltas[gIdx]!;
            if (layout.cores.length > 1) {
              emitValGet(a);
              if (sp.addressMask !== 0xffff_ffff) {
                w.i32Const(sp.addressMask | 0);
                w.u8(OP_I32_AND);
              }
              emitLocalSet(w, L.lTmpAddr);
              emitRamStore(
                w,
                width,
                bigEndian,
                () => {
                  emitLocalGet(w, L.lTmpAddr);
                  emitLocalGet(w, deltaLoc);
                  w.u8(OP_I32_ADD);
                },
                () => emitValGet(b),
                0,
                L,
              );
              emitPeerReservationInvalidation(w, layout, core, sp.index, L);
            } else {
              emitRamStore(
                w,
                width,
                bigEndian,
                () => {
                  emitValGet(a);
                  if (sp.addressMask !== 0xffff_ffff) {
                    w.i32Const(sp.addressMask | 0);
                    w.u8(OP_I32_AND);
                  }
                  emitLocalGet(w, deltaLoc);
                  w.u8(OP_I32_ADD);
                },
                () => emitValGet(b),
                0,
                L,
              );
            }
          } else {
            const sp = layout.spaces[r]!;
            const width = unpackMemWidth(c);
            const bigEndian = unpackMemBigEndian(c);
            const addrCv = constI32Vals.get(a);
            const constAddr = addrCv !== undefined ? (addrCv & sp.addressMask) >>> 0 : undefined;
            emitSpaceStore(
              w,
              layout,
              core,
              sp,
              width,
              bigEndian,
              () => emitValGet(a),
              () => emitValGet(b),
              insnCycleOff,
              insnCycles,
              blk.totalCycles,
              imports,
              L,
              alloc,
              mmioPool,
              regLocals,
              aliasRootLocals,
              flagLocals,
              mmioProfiles,
              constAddr,
              insnPc,
            );
          }
          break;
        }
        case CpuOp.FALLTHROUGH:
        case CpuOp.BRANCH:
          emitChunkJump(a >>> 0);
          break;
        case CpuOp.COND_BRANCH: {
          const tPc = b >>> 0;
          const fPc = c >>> 0;
          if (k === loop.exitBlockK) {
            const stayTarget = tPc === loop.exitPc >>> 0 ? fPc : tPc;
            emitChunkJump(stayTarget);
          } else {
            emitValGet(a);
            w.u8(OP_IF);
            w.u8(BLOCK_VOID);
            pendingIfDepth++;
            emitChunkJump(tPc);
            w.u8(OP_ELSE);
            emitChunkJump(fPc);
            w.u8(OP_END);
            pendingIfDepth--;
          }
          break;
        }
        default:
          emitPureCpuOp(w, op, r, a, b, c, emitValGet, vMap[r]!, L);
          break;
      }
    }

    if (k < m - 1) {
      w.u8(OP_END); // end $b_{k+1}
    }
  }

  w.u8(OP_END); // end $iter_done

  emitLocalGet(w, lChunkRem);
  w.i32Const(1);
  w.u8(OP_I32_SUB);
  emitLocalTee(w, lChunkRem);
  w.u8(OP_BR_IF);
  w.u32(0); // $chunk_inner

  w.u8(OP_END); // end $chunk_inner

  w.u8(OP_BR);
  w.u32(0); // $chunk_outer
  w.u8(OP_END); // end $chunk_outer
  w.u8(OP_END); // end $chunk_exit
}

function emitBlockBody(
  w: ByteWriter,
  layout: CpuArenaLayout,
  core: CpuCoreLayout,
  block: CpuBlock,
  _blockIdx: number,
  blockIndexByPc: ReadonlyMap<number, number>,
  ssaPlan: BlockSsaPlan,
  regLocals: ReadonlyMap<number, number>,
  aliasRootLocals: ReadonlyMap<number, number>,
  flagLocals: ReadonlyMap<number, number>,
  imports: ImportSlots,
  L: ScratchLocals,
  depthToDispatch: number,
  depthToExit: number,
  blockHasWritePin: boolean,
  emitLoadPromoted: () => void,
  emitSpillPromoted: () => void,
  alloc: LocalAllocator,
  mmioPool: LocalPool,
  mmioProfiles?: ReadonlyMap<number, CpuMmioProfile>,
  allBlocks?: readonly CpuBlock[],
  regionLiveness?: RegionFlagLiveness,
  pollWarpPlans?: ReadonlyMap<number, PollWarpLoopPlan>,
  rasLocals?: ShadowRasLocals,
  callReturnPc?: number,
  picTargets?: readonly number[],
): void {
  const { vMap, constDefOp } = ssaPlan;
  const ccb = core.ccbOffset;
  const flagPlan = regionLiveness?.blockPlans[_blockIdx];

  // 1. Optional closed-form loop fold / Auto-SIMD prologue
  if (block.loopFold !== undefined) {
    if (block.loopFold.kind === 'simd') {
      if (detectWasmSimdSupport()) {
        emitSimdLoopPrologue(w, layout, core, block, block.loopFold, {
          allocLocal: (t) => alloc.alloc(t),
          emitReadReg: (r) => emitReadPromotedOrArenaReg(w, core, r, regLocals, aliasRootLocals),
          emitWriteReg: (r, emitVal) =>
            emitWritePromotedOrArenaReg(w, core, r, regLocals, aliasRootLocals, emitVal),
          lCyclesLeft: L.lCyclesLeft,
          lInsnCount: L.lInsnCount,
        });
      }
    } else {
      emitLoopFoldPrologue(
        w,
        layout,
        core,
        block.loopFold,
        block.instructionCount,
        regLocals,
        aliasRootLocals,
        flagLocals,
        imports,
        L,
      );
    }
  }

  // 2. Quantum check: if (cyclesLeft < block.totalCycles) exit(QUANTUM_END)
  emitLocalGet(w, L.lCyclesLeft);
  w.i32Const(block.totalCycles);
  w.u8(OP_I32_LT_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  w.i32Const(block.entryPc | 0);
  emitLocalSet(w, L.lNextPc);
  w.i32Const(CPU_EXIT_QUANTUM_END);
  emitLocalSet(w, L.lExitReason);
  w.u8(OP_BR);
  w.u32(depthToExit + 1);
  w.u8(OP_END);

  emitLocalGet(w, L.lCyclesLeft);
  w.i32Const(block.totalCycles);
  w.u8(OP_I32_SUB);
  emitLocalSet(w, L.lCyclesLeft);

  if (block.instructionCount > 0) {
    emitLocalGet(w, L.lInsnCount);
    w.i32Const(block.instructionCount);
    w.u8(OP_I32_ADD);
    emitLocalSet(w, L.lInsnCount);
  }

  let insnPc = block.entryPc;
  let insnCycles = block.totalCycles;
  let insnCycleOff = 0;
  let insnsSeen = 0;
  let pendingExitDepth = 0; // tracks IF nesting depth inside this block!
  let sawExternalMmio = false;
  let sawMmioInThisInsn = false;

  const emitRefund = (afterThisInsn: boolean) => {
    const consumed = afterThisInsn ? insnCycleOff + insnCycles : insnCycleOff;
    const refund = block.totalCycles - consumed;
    if (refund !== 0) {
      emitLocalGet(w, L.lCyclesLeft);
      w.i32Const(refund);
      w.u8(OP_I32_ADD);
      emitLocalSet(w, L.lCyclesLeft);
    }
  };

  const emitRefundInsns = (completedCount: number) => {
    const missed = block.instructionCount - completedCount;
    if (missed > 0) {
      emitLocalGet(w, L.lInsnCount);
      w.i32Const(missed);
      w.u8(OP_I32_SUB);
      emitLocalSet(w, L.lInsnCount);
    }
  };

  const { tape, opCount, f64Pool } = block;
  const constI32Vals = new Map<number, number>();

  const emitValGet = (valId: number): void => {
    const constIdx = constDefOp[valId]!;
    if (constIdx >= 0) {
      const cBase = constIdx * IR_STRIDE;
      const cOp = tape[cBase]! as CpuOp;
      const ca = tape[cBase + 2]!;
      if (cOp === CpuOp.CONST_I32) {
        w.i32Const(ca);
      } else if (cOp === CpuOp.CONST_I64) {
        const cb = tape[cBase + 3]!;
        w.i64Const((BigInt(cb) << 32n) | BigInt(ca >>> 0));
      } else if (cOp === CpuOp.CONST_F32) {
        w.i32Const(ca);
        w.u8(OP_F32_REINTERPRET_I32);
      } else {
        w.f64Const(f64Pool[ca]!);
      }
      return;
    }
    const loc = vMap[valId]!;
    if (loc < 0) {
      throw new Error(`Internal Wasm codegen error: unallocated SSA valId ${valId}`);
    }
    emitLocalGet(w, loc);
  };

  const emitMaterializeFlags = (mask: Uint32Array | null): void => {
    if (flagPlan === undefined || flagPlan.deferredFlagWrites.length === 0) return;
    const activeFlags =
      mask === null
        ? flagPlan.deferredFlagWrites
        : flagPlan.deferredFlagWrites.filter((fw) => hasFlagBit(mask, fw.flagIdx));
    if (activeFlags.length === 0) return;

    if (flagPlan.deferredSunkOps.length > 0) {
      const needed = new Uint8Array(block.valCount);
      for (const fw of activeFlags) needed[fw.valId] = 1;
      const emitSunk = new Uint8Array(flagPlan.deferredSunkOps.length);
      for (let k = flagPlan.deferredSunkOps.length - 1; k >= 0; k--) {
        const opIdx: number = flagPlan.deferredSunkOps[k]!;
        const sBase: number = opIdx * IR_STRIDE;
        const sOp = tape[sBase]! as CpuOp;
        const sr = tape[sBase + 1]!;
        if (needed[sr] === 0) continue;
        emitSunk[k] = 1;
        if (hasValArgA(sOp) && tape[sBase + 2]! >= 0) needed[tape[sBase + 2]!] = 1;
        if (hasValArgB(sOp) && tape[sBase + 3]! >= 0) needed[tape[sBase + 3]!] = 1;
        if (hasValArgC(sOp) && tape[sBase + 4]! >= 0) needed[tape[sBase + 4]!] = 1;
      }
      for (let k = 0; k < flagPlan.deferredSunkOps.length; k++) {
        if (emitSunk[k] === 0) continue;
        const opIdx: number = flagPlan.deferredSunkOps[k]!;
        const sBase: number = opIdx * IR_STRIDE;
        const sOp = tape[sBase]! as CpuOp;
        const sr = tape[sBase + 1]!;
        const sa = tape[sBase + 2]!;
        const sb = tape[sBase + 3]!;
        const sc = tape[sBase + 4]!;
        if (constDefOp[sr]! >= 0) continue;
        emitPureCpuOp(w, sOp, sr, sa, sb, sc, emitValGet, vMap[sr]!, L);
      }
    }

    for (const fw of activeFlags) {
      const loc = flagLocals.get(fw.flagIdx);
      emitValGet(fw.valId);
      w.i32Const(0);
      w.u8(OP_I32_NE);
      if (loc !== undefined) {
        emitLocalSet(w, loc);
      } else {
        emitLocalSet(w, L.lTmpA);
        w.i32Const(0);
        emitLocalGet(w, L.lTmpA);
        w.i32Store8(core.flags[fw.flagIdx]!.byteOffset);
      }
    }
  };

  const emitPushShadowRas = () => {
    if (rasLocals === undefined || callReturnPc === undefined) return;
    const { pcLocals, idxLocals } = rasLocals;
    for (let s = 3; s >= 1; s--) {
      emitLocalGet(w, pcLocals[s - 1]!);
      emitLocalSet(w, pcLocals[s]!);
      emitLocalGet(w, idxLocals[s - 1]!);
      emitLocalSet(w, idxLocals[s]!);
    }
    w.i32Const(callReturnPc | 0);
    emitLocalSet(w, pcLocals[0]!);
    const retIdx = blockIndexByPc.get(callReturnPc >>> 0) ?? -1;
    w.i32Const(retIdx);
    emitLocalSet(w, idxLocals[0]!);
  };

  const emitPopShadowRas = () => {
    if (rasLocals === undefined) return;
    const { pcLocals, idxLocals } = rasLocals;
    for (let s = 0; s < 3; s++) {
      emitLocalGet(w, pcLocals[s + 1]!);
      emitLocalSet(w, pcLocals[s]!);
      emitLocalGet(w, idxLocals[s + 1]!);
      emitLocalSet(w, idxLocals[s]!);
    }
    w.i32Const(0);
    emitLocalSet(w, pcLocals[3]!);
    w.i32Const(-1);
    emitLocalSet(w, idxLocals[3]!);
  };

  const emitJumpToPc = (pc: number, exitIfNoPin: boolean) => {
    const targetIdx = blockIndexByPc.get(pc >>> 0);
    if (blockHasWritePin) {
      // If a pin write flagged exit, always exit cleanly at the boundary
      emitLocalGet(w, L.lPinExit);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);
      emitMaterializeFlags(null);
      w.i32Const(pc | 0);
      emitLocalSet(w, L.lNextPc);
      w.i32Const(CPU_EXIT_PIN_FLUSH);
      emitLocalSet(w, L.lExitReason);
      w.u8(OP_BR);
      w.u32(depthToExit + pendingExitDepth + 1);
      w.u8(OP_END);
    }

    if (sawExternalMmio) {
      // Check if MMIO mutated attentionMask, enabled pending IRQ bitmap, or runState
      emitLoadAttentionOrIrq(w, ccb);
      w.i32Const(0);
      w.i32Load(ccb + CCB_RUN_STATE_OFF);
      w.u8(OP_I32_OR);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);
      emitMaterializeFlags(null);
      w.i32Const(pc | 0);
      emitLocalSet(w, L.lNextPc);
      w.i32Const(CPU_EXIT_ATTENTION);
      emitLocalSet(w, L.lExitReason);
      w.u8(OP_BR);
      w.u32(depthToExit + pendingExitDepth + 1);
      w.u8(OP_END);
    }

    if (targetIdx !== undefined && !exitIfNoPin) {
      if (
        regionLiveness !== undefined &&
        allBlocks !== undefined &&
        flagPlan !== undefined &&
        flagPlan.deferredFlagWrites.length > 0 &&
        !(pollWarpPlans !== undefined && pollWarpPlans.has(targetIdx))
      ) {
        const targetLive = regionLiveness.liveIn[targetIdx]!;
        emitMaterializeFlags(targetLive);
        const coldMask = computeMissingFlagMask(
          regionLiveness.words,
          flagPlan.deferredFlagWrites,
          targetLive,
        );
        if (coldMask !== null) {
          emitLocalGet(w, L.lCyclesLeft);
          w.i32Const(allBlocks[targetIdx]!.totalCycles);
          w.u8(OP_I32_LT_S);
          w.u8(OP_IF);
          w.u8(BLOCK_VOID);
          emitMaterializeFlags(coldMask);
          w.i32Const(pc | 0);
          emitLocalSet(w, L.lNextPc);
          w.i32Const(CPU_EXIT_QUANTUM_END);
          emitLocalSet(w, L.lExitReason);
          w.u8(OP_BR);
          w.u32(depthToExit + pendingExitDepth + 1);
          w.u8(OP_END);
        }
      } else {
        emitMaterializeFlags(null);
      }
      if (allBlocks !== undefined && allBlocks.length > 1 && targetIdx > _blockIdx) {
        // Superblock linearization: direct forward branch / fallthrough bypassing br_table!
        if (!(targetIdx === _blockIdx + 1 && pendingExitDepth === 0)) {
          w.u8(OP_BR);
          w.u32(targetIdx - _blockIdx - 1 + pendingExitDepth);
        }
      } else {
        w.i32Const(targetIdx);
        emitLocalSet(w, L.lBlockIdx);
        w.u8(OP_BR);
        w.u32(depthToDispatch + pendingExitDepth);
      }
    } else {
      emitMaterializeFlags(null);
      w.i32Const(pc | 0);
      emitLocalSet(w, L.lNextPc);
      w.i32Const(CPU_EXIT_QUANTUM_END);
      emitLocalSet(w, L.lExitReason);
      w.u8(OP_BR);
      w.u32(depthToExit + pendingExitDepth);
    }
  };

  for (let i = 0; i < opCount; i++) {
    if (flagPlan !== undefined && (flagPlan.deadFlagOp[i] !== 0 || flagPlan.sunkOp[i] !== 0)) {
      continue;
    }
    const base = i * IR_STRIDE;
    const op = tape[base]! as CpuOp;
    const r = tape[base + 1]!;
    const a = tape[base + 2]!;
    const b = tape[base + 3]!;
    const c = tape[base + 4]!;

    switch (op) {
      case CpuOp.NOP:
        break;
      case CpuOp.INSN_MARK:
        if (i > 0 && blockHasWritePin) {
          // If prior instruction wrote a live connected pin, stop right at this instruction boundary
          emitLocalGet(w, L.lPinExit);
          w.u8(OP_IF);
          w.u8(BLOCK_VOID);
          emitRefund(true);
          emitRefundInsns(insnsSeen);
          w.i32Const(r | 0);
          emitLocalSet(w, L.lNextPc);
          w.i32Const(CPU_EXIT_PIN_FLUSH);
          emitLocalSet(w, L.lExitReason);
          w.u8(OP_BR);
          w.u32(depthToExit + pendingExitDepth + 1);
          w.u8(OP_END);
        }
        if (i > 0 && sawMmioInThisInsn) {
          // If prior instruction ran an external MMIO op that raised pin-flush/IRQ/debug/runState
          // (excluding bare CPU_ATTN_RESCHED such as SMC/IC-promotion which take effect at block end),
          // exit right at this instruction boundary so board.solve() runs before the next instruction.
          w.i32Const(0);
          w.i32Load(ccb + CCB_ATTENTION_OFF);
          w.i32Const(~CPU_ATTN_RESCHED);
          w.u8(OP_I32_AND);
          w.i32Const(0);
          w.i32Load(ccb + CCB_IRQ_PENDING_OFF);
          w.i32Const(0);
          w.i32Load(ccb + CCB_IRQ_ENABLED_OFF);
          w.u8(OP_I32_AND);
          w.u8(OP_I32_OR);
          w.i32Const(0);
          w.i32Load(ccb + CCB_RUN_STATE_OFF);
          w.u8(OP_I32_OR);
          w.u8(OP_IF);
          w.u8(BLOCK_VOID);
          emitRefund(true);
          emitRefundInsns(insnsSeen);
          w.i32Const(r | 0);
          emitLocalSet(w, L.lNextPc);
          w.i32Const(CPU_EXIT_ATTENTION);
          emitLocalSet(w, L.lExitReason);
          w.u8(OP_BR);
          w.u32(depthToExit + pendingExitDepth + 1);
          w.u8(OP_END);
          sawMmioInThisInsn = false;
        }
        insnPc = r >>> 0;
        insnCycles = b;
        insnCycleOff = c;
        insnsSeen++;
        break;

      case CpuOp.CONST_I32:
        constI32Vals.set(r, a | 0);
        break;
      case CpuOp.COPY: {
        const cv = constI32Vals.get(a);
        if (cv !== undefined) constI32Vals.set(r, cv);
        if (constDefOp[r]! >= 0) break;
        const dst = vMap[r]!;
        if (dst >= 0) {
          emitValGet(a);
          emitLocalSet(w, dst);
        }
        break;
      }
      case CpuOp.CONST_I64:
      case CpuOp.CONST_F32:
      case CpuOp.CONST_F64:
        break;

      case CpuOp.READ_REG: {
        const dst = vMap[r]!;
        if (dst < 0) break;
        emitReadPromotedOrArenaReg(w, core, a, regLocals, aliasRootLocals);
        emitLocalSet(w, dst);
        break;
      }
      case CpuOp.WRITE_REG: {
        emitWritePromotedOrArenaReg(w, core, r, regLocals, aliasRootLocals, () => emitValGet(a));
        break;
      }
      case CpuOp.READ_FLAG: {
        const dst = vMap[r]!;
        if (dst < 0) break;
        const loc = flagLocals.get(a);
        if (loc !== undefined) {
          emitLocalGet(w, loc);
        } else {
          w.i32Const(0);
          w.i32Load8U(core.flags[a]!.byteOffset);
        }
        emitLocalSet(w, dst);
        break;
      }
      case CpuOp.WRITE_FLAG: {
        const loc = flagLocals.get(r);
        emitValGet(a);
        w.i32Const(0);
        w.u8(OP_I32_NE);
        if (loc !== undefined) {
          emitLocalSet(w, loc);
        } else {
          emitLocalSet(w, L.lTmpA);
          w.i32Const(0);
          emitLocalGet(w, L.lTmpA);
          w.i32Store8(core.flags[r]!.byteOffset);
        }
        break;
      }

      // Integer / Float ALU, comparisons, conversions, COPY, SELECT
      case CpuOp.ADD_I32:
      case CpuOp.SUB_I32:
      case CpuOp.MUL_I32:
      case CpuOp.AND_I32:
      case CpuOp.OR_I32:
      case CpuOp.XOR_I32:
      case CpuOp.SHL_I32:
      case CpuOp.SHRU_I32:
      case CpuOp.SHRS_I32:
      case CpuOp.ROTL_I32:
      case CpuOp.ROTR_I32:
      case CpuOp.EQ_I32:
      case CpuOp.NE_I32:
      case CpuOp.LTS_I32:
      case CpuOp.LTU_I32:
      case CpuOp.GTS_I32:
      case CpuOp.GTU_I32:
      case CpuOp.LES_I32:
      case CpuOp.LEU_I32:
      case CpuOp.GES_I32:
      case CpuOp.GEU_I32:
      case CpuOp.SDIV_I32:
      case CpuOp.SREM_I32:
      case CpuOp.UDIV_I32:
      case CpuOp.UREM_I32:
      case CpuOp.IMULH_I32:
      case CpuOp.UMULH_I32:
      case CpuOp.CLZ_I32:
      case CpuOp.CTZ_I32:
      case CpuOp.POPCNT_I32:
      case CpuOp.ZEXT8_I32:
      case CpuOp.ZEXT16_I32:
      case CpuOp.SEXT8_I32:
      case CpuOp.SEXT16_I32:
      case CpuOp.EQZ_I32:
      case CpuOp.PARITY8:
      case CpuOp.UADD_CARRY_I32:
      case CpuOp.SADD_OVF_I32:
      case CpuOp.USUB_BORROW_I32:
      case CpuOp.SSUB_OVF_I32:
      case CpuOp.ADD_I64:
      case CpuOp.SUB_I64:
      case CpuOp.MUL_I64:
      case CpuOp.AND_I64:
      case CpuOp.OR_I64:
      case CpuOp.XOR_I64:
      case CpuOp.SHL_I64:
      case CpuOp.SHRU_I64:
      case CpuOp.SHRS_I64:
      case CpuOp.ROTL_I64:
      case CpuOp.ROTR_I64:
      case CpuOp.EQ_I64:
      case CpuOp.NE_I64:
      case CpuOp.LTS_I64:
      case CpuOp.LTU_I64:
      case CpuOp.GTS_I64:
      case CpuOp.GTU_I64:
      case CpuOp.LES_I64:
      case CpuOp.LEU_I64:
      case CpuOp.GES_I64:
      case CpuOp.GEU_I64:
      case CpuOp.SDIV_I64:
      case CpuOp.SREM_I64:
      case CpuOp.UDIV_I64:
      case CpuOp.UREM_I64:
      case CpuOp.CLZ_I64:
      case CpuOp.CTZ_I64:
      case CpuOp.POPCNT_I64:
      case CpuOp.EQZ_I64:
      case CpuOp.ADD_F32:
      case CpuOp.SUB_F32:
      case CpuOp.MUL_F32:
      case CpuOp.DIV_F32:
      case CpuOp.MIN_F32:
      case CpuOp.MAX_F32:
      case CpuOp.EQ_F32:
      case CpuOp.NE_F32:
      case CpuOp.LT_F32:
      case CpuOp.GT_F32:
      case CpuOp.LE_F32:
      case CpuOp.GE_F32:
      case CpuOp.FMA_F32:
      case CpuOp.SQRT_F32:
      case CpuOp.ABS_F32:
      case CpuOp.NEG_F32:
      case CpuOp.FLOOR_F32:
      case CpuOp.CEIL_F32:
      case CpuOp.TRUNC_F32:
      case CpuOp.NEAREST_F32:
      case CpuOp.ADD_F64:
      case CpuOp.SUB_F64:
      case CpuOp.MUL_F64:
      case CpuOp.DIV_F64:
      case CpuOp.MIN_F64:
      case CpuOp.MAX_F64:
      case CpuOp.EQ_F64:
      case CpuOp.NE_F64:
      case CpuOp.LT_F64:
      case CpuOp.GT_F64:
      case CpuOp.LE_F64:
      case CpuOp.GE_F64:
      case CpuOp.FMA_F64:
      case CpuOp.SQRT_F64:
      case CpuOp.ABS_F64:
      case CpuOp.NEG_F64:
      case CpuOp.FLOOR_F64:
      case CpuOp.CEIL_F64:
      case CpuOp.TRUNC_F64:
      case CpuOp.NEAREST_F64:
      case CpuOp.WRAP_I64_TO_I32:
      case CpuOp.EXTEND_I32S_TO_I64:
      case CpuOp.EXTEND_I32U_TO_I64:
      case CpuOp.PROMOTE_F32_TO_F64:
      case CpuOp.DEMOTE_F64_TO_F32:
      case CpuOp.CONVERT_I32S_TO_F32:
      case CpuOp.CONVERT_I32U_TO_F32:
      case CpuOp.CONVERT_I32S_TO_F64:
      case CpuOp.CONVERT_I32U_TO_F64:
      case CpuOp.CONVERT_I64S_TO_F32:
      case CpuOp.CONVERT_I64U_TO_F32:
      case CpuOp.CONVERT_I64S_TO_F64:
      case CpuOp.CONVERT_I64U_TO_F64:
      case CpuOp.BITCAST_I32_TO_F32:
      case CpuOp.BITCAST_F32_TO_I32:
      case CpuOp.BITCAST_I64_TO_F64:
      case CpuOp.BITCAST_F64_TO_I64:
      case CpuOp.TRUNC_F32_TO_I32S:
      case CpuOp.TRUNC_F32_TO_I32U:
      case CpuOp.TRUNC_F64_TO_I32S:
      case CpuOp.TRUNC_F64_TO_I32U:
      case CpuOp.TRUNC_F32_TO_I64S:
      case CpuOp.TRUNC_F32_TO_I64U:
      case CpuOp.TRUNC_F64_TO_I64S:
      case CpuOp.TRUNC_F64_TO_I64U:
      case CpuOp.SELECT:
        emitPureCpuOp(w, op, r, a, b, c, emitValGet, vMap[r]!, L);
        break;

      case CpuOp.IF:
        emitValGet(a);
        w.u8(OP_IF);
        w.u8(BLOCK_VOID);
        pendingExitDepth++;
        break;
      case CpuOp.ELSE:
        w.u8(OP_ELSE);
        break;
      case CpuOp.END_IF:
        w.u8(OP_END);
        pendingExitDepth--;
        break;

      case CpuOp.LOAD: {
        const space = layout.spaces[b]!;
        const width = unpackMemWidth(c);
        const signed = unpackMemSigned(c);
        const bigEndian = unpackMemBigEndian(c);
        const addrCv = constI32Vals.get(a);
        const constAddr = addrCv !== undefined ? (addrCv & space.addressMask) >>> 0 : undefined;
        if (
          !space.directMode &&
          (constAddr === undefined || findStaticRange(space, constAddr, width) === undefined)
        ) {
          sawExternalMmio = true;
          sawMmioInThisInsn = true;
        }
        emitSpaceLoad(
          w,
          layout,
          core,
          space,
          width,
          signed,
          bigEndian,
          () => emitValGet(a),
          vMap[r]!,
          insnCycleOff,
          insnCycles,
          block.totalCycles,
          imports,
          L,
          alloc,
          mmioPool,
          regLocals,
          aliasRootLocals,
          flagLocals,
          mmioProfiles,
          constAddr,
          insnPc,
        );
        break;
      }
      case CpuOp.STORE: {
        const space = layout.spaces[r]!;
        const width = unpackMemWidth(c);
        const bigEndian = unpackMemBigEndian(c);
        const addrCv = constI32Vals.get(a);
        const constAddr = addrCv !== undefined ? (addrCv & space.addressMask) >>> 0 : undefined;
        const staticRange =
          !space.directMode && constAddr !== undefined
            ? findStaticRange(space, constAddr, width)
            : undefined;
        const directFast = isDirectWritableSpace(space);
        const staticFast = isDirectWritableRange(staticRange);
        if (!directFast && !staticFast) {
          sawExternalMmio = true;
          sawMmioInThisInsn = true;
        }
        emitSpaceStore(
          w,
          layout,
          core,
          space,
          width,
          bigEndian,
          () => emitValGet(a),
          () => emitValGet(b),
          insnCycleOff,
          insnCycles,
          block.totalCycles,
          imports,
          L,
          alloc,
          mmioPool,
          regLocals,
          aliasRootLocals,
          flagLocals,
          mmioProfiles,
          constAddr,
          insnPc,
        );
        break;
      }
      case CpuOp.LOAD_LINK: {
        const space = layout.spaces[b]!;
        const width = unpackMemWidth(c);
        const signed = unpackMemSigned(c);
        const bigEndian = unpackMemBigEndian(c);
        if (!space.directMode) {
          sawExternalMmio = true;
          sawMmioInThisInsn = true;
        }
        emitSpaceLoad(
          w,
          layout,
          core,
          space,
          width,
          signed,
          bigEndian,
          () => emitValGet(a),
          vMap[r]!,
          insnCycleOff,
          insnCycles,
          block.totalCycles,
          imports,
          L,
          alloc,
          mmioPool,
          regLocals,
          aliasRootLocals,
          flagLocals,
          mmioProfiles,
        );
        w.i32Const(0);
        emitValGet(a);
        if (space.addressMask !== 0xffff_ffff) {
          w.i32Const(space.addressMask);
          w.u8(OP_I32_AND);
        }
        w.u8(OP_I64_EXTEND_I32_U);
        w.i64Const(BigInt(space.index) << 32n);
        w.u8(OP_I64_OR);
        w.i64Store(ccb + CCB_EXCL_ADDR_OFF);
        w.i32Const(0);
        w.i32Const(1);
        w.i32Store(ccb + CCB_EXCL_VALID_OFF);
        break;
      }
      case CpuOp.STORE_COND: {
        const spaceIdx = (c >>> 4) & 0xff;
        const flags = c & 0xf;
        const space = layout.spaces[spaceIdx]!;
        const width = unpackMemWidth(flags);
        const bigEndian = unpackMemBigEndian(flags);
        if (!space.directMode || !space.directWritable || space.directExecutable) {
          sawExternalMmio = true;
          sawMmioInThisInsn = true;
        }
        w.i32Const(0);
        w.i32Load(ccb + CCB_EXCL_VALID_OFF);
        w.i32Const(1);
        w.u8(OP_I32_EQ);
        w.i32Const(0);
        w.i64Load(ccb + CCB_EXCL_ADDR_OFF);
        emitValGet(a);
        if (space.addressMask !== 0xffff_ffff) {
          w.i32Const(space.addressMask);
          w.u8(OP_I32_AND);
        }
        w.u8(OP_I64_EXTEND_I32_U);
        w.i64Const(BigInt(space.index) << 32n);
        w.u8(OP_I64_OR);
        w.u8(OP_I64_EQ);
        w.u8(OP_I32_AND);
        w.u8(OP_IF);
        w.u8(VAL_I32);
        emitSpaceStore(
          w,
          layout,
          core,
          space,
          width,
          bigEndian,
          () => emitValGet(a),
          () => emitValGet(b),
          insnCycleOff,
          insnCycles,
          block.totalCycles,
          imports,
          L,
          alloc,
          mmioPool,
          regLocals,
          aliasRootLocals,
          flagLocals,
          mmioProfiles,
        );
        w.i32Const(0);
        w.i32Const(0);
        w.i32Store(ccb + CCB_EXCL_VALID_OFF);
        w.i32Const(1);
        w.u8(OP_ELSE);
        w.i32Const(0);
        w.u8(OP_END);
        emitResultSet(w, vMap[r]!);
        break;
      }
      case CpuOp.ATOMIC_CMPSWAP: {
        const replId = c >>> 12;
        const spaceIdx = (c >>> 4) & 0xff;
        const flags = c & 0xf;
        const space = layout.spaces[spaceIdx]!;
        const width = unpackMemWidth(flags);
        const bigEndian = unpackMemBigEndian(flags);
        if (!space.directMode) {
          sawExternalMmio = true;
          sawMmioInThisInsn = true;
        }
        emitSpaceLoad(
          w,
          layout,
          core,
          space,
          width,
          false,
          bigEndian,
          () => emitValGet(a),
          vMap[r]!,
          insnCycleOff,
          insnCycles,
          block.totalCycles,
          imports,
          L,
          alloc,
          mmioPool,
          regLocals,
          aliasRootLocals,
          flagLocals,
          mmioProfiles,
        );
        emitLocalGet(w, vMap[r]!);
        emitValGet(b);
        w.u8(width === 8 ? OP_I64_EQ : OP_I32_EQ);
        w.u8(OP_IF);
        w.u8(BLOCK_VOID);
        emitSpaceStore(
          w,
          layout,
          core,
          space,
          width,
          bigEndian,
          () => emitValGet(a),
          () => emitValGet(replId),
          insnCycleOff,
          insnCycles,
          block.totalCycles,
          imports,
          L,
          alloc,
          mmioPool,
          regLocals,
          aliasRootLocals,
          flagLocals,
          mmioProfiles,
        );
        w.u8(OP_END);
        break;
      }
      case CpuOp.MEM_COPY: {
        const srcSpace = layout.spaces[r & 0xff]!;
        const dstSpace = layout.spaces[(r >>> 8) & 0xff]!;
        if (!srcSpace.directMode || !dstSpace.directMode) {
          sawExternalMmio = true;
          sawMmioInThisInsn = true;
        }
        emitCpuMemCopy(
          w,
          layout,
          core,
          dstSpace,
          srcSpace,
          () => emitValGet(a),
          () => emitValGet(b),
          () => emitValGet(c),
          imports,
          L,
          alloc,
        );
        break;
      }

      case CpuOp.READ_PIN: {
        const pin = layout.pins[a]!;
        w.i32Const(0);
        w.i32Load(pin.arenaOffset + PIN_CONNECTED_AND_LEVEL_OFF);
        w.i32Const(3);
        w.u8(OP_I32_AND);
        emitLocalTee(w, L.lTmpA);
        w.i32Const(2);
        w.u8(OP_I32_LT_U);
        w.u8(OP_IF);
        w.u8(VAL_I32);
        emitLocalGet(w, L.lTmpA);
        w.u8(OP_ELSE);
        w.i32Const(-1);
        w.u8(OP_END);
        emitResultSet(w, vMap[r]!);
        break;
      }
      case CpuOp.WRITE_PIN: {
        const pin = layout.pins[r]!;
        const resOhms = b >= 0 && b < block.f64Count ? block.f64Pool[b]! : 25;
        const resCode =
          Math.min(0x3fff_ffff, Math.max(1, Math.round(resOhms * 1000))) & 0x3fff_ffff;
        // Normalize level: <0 => -1, !=0 => 1, 0 => 0
        emitValGet(a);
        w.i32Const(0);
        w.u8(OP_I32_LT_S);
        w.u8(OP_IF);
        w.u8(VAL_I32);
        w.i32Const(-1);
        w.u8(OP_ELSE);
        emitValGet(a);
        w.i32Const(0);
        w.u8(OP_I32_NE);
        w.u8(OP_END);
        emitLocalSet(w, L.lTmpA); // normLvl (-1, 0, 1)

        // driveCode = normLvl < 0 ? -1 : (normLvl << 30) | resCode
        emitLocalGet(w, L.lTmpA);
        w.i32Const(0);
        w.u8(OP_I32_LT_S);
        w.u8(OP_IF);
        w.u8(VAL_I32);
        w.i32Const(-1);
        w.u8(OP_ELSE);
        emitLocalGet(w, L.lTmpA);
        w.i32Const(30);
        w.u8(OP_I32_SHL);
        w.i32Const(resCode);
        w.u8(OP_I32_OR);
        w.u8(OP_END);
        emitLocalSet(w, L.lTmpB); // driveCode

        // Compare against cached driveCode in Arena
        w.i32Const(0);
        w.i32Load(pin.arenaOffset + PIN_DRIVE_CODE_OFF);
        emitLocalGet(w, L.lTmpB);
        w.u8(OP_I32_NE);
        w.u8(OP_IF);
        w.u8(BLOCK_VOID);
        w.i32Const(0);
        emitLocalGet(w, L.lTmpB);
        w.i32Store(pin.arenaOffset + PIN_DRIVE_CODE_OFF);
        // Check bit 31 (connected)
        w.i32Const(0);
        w.i32Load(pin.arenaOffset + PIN_CONNECTED_AND_LEVEL_OFF);
        w.i32Const(0x8000_0000 | 0);
        w.u8(OP_I32_AND);
        w.u8(OP_IF);
        w.u8(BLOCK_VOID);
        w.i32Const(pin.index);
        emitLocalGet(w, L.lTmpA);
        w.i32Const(resCode);
        w.i32Const(insnCycleOff + insnCycles);
        w.u8(OP_CALL);
        w.u32(imports.writePin);
        w.i32Const(1);
        emitLocalSet(w, L.lPinExit);
        w.u8(OP_ELSE);
        w.i32Const(0);
        w.i32Const(1);
        w.i32Store(core.ccbOffset + CCB_DEFERRED_PIN_DIRTY_OFF);
        w.u8(OP_END);
        w.u8(OP_END);
        break;
      }
      case CpuOp.NOW_PS: {
        const dst = vMap[r]!;
        if (dst < 0) break;
        // endPs - (cyclesLeft + (totalCycles - a)) * cyclePs
        w.i32Const(0);
        w.i64Load(ccb + CCB_BURST_END_PS_OFF);
        emitLocalGet(w, L.lCyclesLeft);
        w.i32Const(block.totalCycles - a);
        w.u8(OP_I32_ADD);
        w.u8(OP_I64_EXTEND_I32_S);
        w.i32Const(0);
        w.i32Load(ccb + CCB_CYCLE_PS_OFF);
        w.u8(OP_I64_EXTEND_I32_U);
        w.u8(OP_I64_MUL);
        w.u8(OP_I64_SUB);
        emitLocalSet(w, dst);
        break;
      }

      case CpuOp.FALLTHROUGH:
        emitJumpToPc(a >>> 0, false);
        break;
      case CpuOp.BRANCH: {
        const bPc = a >>> 0;
        if (rasLocals !== undefined && callReturnPc !== undefined && blockIndexByPc.has(bPc)) {
          emitPushShadowRas();
        }
        emitJumpToPc(bPc, false);
        break;
      }
      case CpuOp.COND_BRANCH:
        emitValGet(a);
        w.u8(OP_IF);
        w.u8(BLOCK_VOID);
        pendingExitDepth++;
        emitJumpToPc(b >>> 0, false);
        w.u8(OP_ELSE);
        emitJumpToPc(c >>> 0, false);
        w.u8(OP_END);
        pendingExitDepth--;
        break;
      case CpuOp.JUMP: {
        emitValGet(a);
        emitLocalSet(w, L.lNextPc);
        emitMaterializeFlags(null);
        if (blockHasWritePin) {
          emitLocalGet(w, L.lPinExit);
          w.u8(OP_IF);
          w.u8(BLOCK_VOID);
          w.i32Const(CPU_EXIT_PIN_FLUSH);
          emitLocalSet(w, L.lExitReason);
          w.u8(OP_BR);
          w.u32(depthToExit + pendingExitDepth + 1);
          w.u8(OP_END);
        }
        if (sawExternalMmio) {
          emitLoadAttentionOrIrq(w, ccb);
          w.i32Const(0);
          w.i32Load(ccb + CCB_RUN_STATE_OFF);
          w.u8(OP_I32_OR);
          w.u8(OP_IF);
          w.u8(BLOCK_VOID);
          w.i32Const(CPU_EXIT_ATTENTION);
          emitLocalSet(w, L.lExitReason);
          w.u8(OP_BR);
          w.u32(depthToExit + pendingExitDepth + 1);
          w.u8(OP_END);
        }
        if (rasLocals !== undefined) {
          if (callReturnPc !== undefined) {
            // Indirect CALL: push predicted return address before checking targets
            emitPushShadowRas();
          } else {
            // Indirect RET: 1-compare O(1) Shadow RAS prediction into caller continuation
            emitLocalGet(w, rasLocals.idxLocals[0]!);
            w.i32Const(0);
            w.u8(OP_I32_GE_S);
            emitLocalGet(w, L.lNextPc);
            emitLocalGet(w, rasLocals.pcLocals[0]!);
            w.u8(OP_I32_EQ);
            w.u8(OP_I32_AND);
            w.u8(OP_IF);
            w.u8(BLOCK_VOID);
            emitLocalGet(w, rasLocals.idxLocals[0]!);
            emitLocalSet(w, L.lBlockIdx);
            emitPopShadowRas();
            w.u8(OP_BR);
            w.u32(depthToDispatch + pendingExitDepth + 1);
            w.u8(OP_END);
          }
        }
        // 2-4 slot PGO Polymorphic Inline Cache (PIC) for indirect branches / switch tables
        const emittedPicTargets = new Set<number>();
        const emitDirectBlockJump = (tIdx: number) => {
          if (allBlocks !== undefined && allBlocks.length > 1 && tIdx > _blockIdx) {
            w.u8(OP_BR);
            w.u32(tIdx - _blockIdx - 1 + pendingExitDepth + 1);
          } else {
            w.i32Const(tIdx);
            emitLocalSet(w, L.lBlockIdx);
            w.u8(OP_BR);
            w.u32(depthToDispatch + pendingExitDepth + 1);
          }
        };
        if (picTargets !== undefined && picTargets.length > 0 && blockIndexByPc.size > 1) {
          for (let p = 0; p < picTargets.length && emittedPicTargets.size < 4; p++) {
            const pcKey = picTargets[p]! >>> 0;
            if (emittedPicTargets.has(pcKey)) continue;
            const tIdx = blockIndexByPc.get(pcKey);
            if (tIdx === undefined) continue;
            emittedPicTargets.add(pcKey);
            emitLocalGet(w, L.lNextPc);
            w.i32Const(pcKey | 0);
            w.u8(OP_I32_EQ);
            w.u8(OP_IF);
            w.u8(BLOCK_VOID);
            emitDirectBlockJump(tIdx);
            w.u8(OP_END);
          }
        }
        // Small-region fallback check for unprofiled intra-region targets
        if (blockIndexByPc.size > 1 && blockIndexByPc.size <= 32) {
          let extraChecks = 0;
          for (const [pcKey, tIdx] of blockIndexByPc) {
            if (emittedPicTargets.has(pcKey)) continue;
            if (emittedPicTargets.size + extraChecks >= 16) break;
            extraChecks++;
            emitLocalGet(w, L.lNextPc);
            w.i32Const(pcKey | 0);
            w.u8(OP_I32_EQ);
            w.u8(OP_IF);
            w.u8(BLOCK_VOID);
            emitDirectBlockJump(tIdx);
            w.u8(OP_END);
          }
        }
        w.i32Const(CPU_EXIT_QUANTUM_END);
        emitLocalSet(w, L.lExitReason);
        w.u8(OP_BR);
        w.u32(depthToExit + pendingExitDepth);
        break;
      }
      case CpuOp.SLEEP:
        w.i32Const(0);
        w.i32Const(CPU_RUN_SLEEP);
        w.i32Store(ccb + CCB_RUN_STATE_OFF);
        w.i32Const((r !== 0 ? a : insnPc) | 0);
        emitLocalSet(w, L.lNextPc);
        w.i32Const(CPU_EXIT_SLEEP);
        emitLocalSet(w, L.lExitReason);
        w.u8(OP_BR);
        w.u32(depthToExit + pendingExitDepth);
        break;
      case CpuOp.HALT:
        w.i32Const(0);
        w.i32Const(CPU_RUN_HALT);
        w.i32Store(ccb + CCB_RUN_STATE_OFF);
        w.i32Const((r !== 0 ? a : insnPc) | 0);
        emitLocalSet(w, L.lNextPc);
        w.i32Const(CPU_EXIT_HALT);
        emitLocalSet(w, L.lExitReason);
        w.u8(OP_BR);
        w.u32(depthToExit + pendingExitDepth);
        break;
      case CpuOp.TRAP: {
        emitSpillPromoted();
        emitRefund(true);
        emitRefundInsns(insnsSeen > 0 ? insnsSeen : block.instructionCount);
        L.spillHostCycles?.(insnCycleOff + insnCycles);
        w.i32Const(0);
        w.i32Const(a | 0);
        w.i32Store(ccb + CCB_TRAP_ID_OFF);
        w.i32Const(0);
        if (b >= 0) emitValGet(b);
        else w.i32Const(0);
        w.i32Store(ccb + CCB_TRAP_ARG0_OFF);
        w.i32Const(0);
        if (c >= 0) emitValGet(c);
        else w.i32Const(0);
        w.i32Store(ccb + CCB_TRAP_ARG1_OFF);
        w.i32Const(0);
        w.i32Const(insnPc | 0);
        w.i32Store(ccb + CCB_TRAP_PC_OFF);

        w.i32Const(a | 0);
        if (b >= 0) emitValGet(b);
        else w.i32Const(0);
        if (c >= 0) emitValGet(c);
        else w.i32Const(0);
        w.i32Const(insnPc | 0);
        w.i32Const(insnCycleOff + insnCycles);
        w.u8(OP_CALL);
        w.u32(imports.trap);
        emitLocalSet(w, L.lTmpA); // extra cycles

        // cyclesLeft -= extra
        emitLocalGet(w, L.lCyclesLeft);
        emitLocalGet(w, L.lTmpA);
        w.u8(OP_I32_SUB);
        emitLocalSet(w, L.lCyclesLeft);

        // Return directly without re-spilling promoted locals so onTrap edits persist
        const pcReg = core.registers[core.pcRegIndex]!;
        w.i32Const(0);
        emitLoadFromArena(w, pcReg.type, pcReg.byteOffset);
        w.i32Store(ccb + CCB_PC_OFF);

        w.i32Const(0);
        emitLocalGet(w, L.lCyclesLeft);
        w.i32Store(ccb + CCB_CYCLES_LEFT_OFF);

        w.i32Const(0);
        w.i32Const(0);
        w.i64Load(ccb + CCB_INSN_COUNT_OFF);
        emitLocalGet(w, L.lInsnCount);
        w.u8(OP_I64_EXTEND_I32_U);
        w.u8(OP_I64_ADD);
        w.i64Store(ccb + CCB_INSN_COUNT_OFF);

        w.i32Const(0);
        w.i32Const(CPU_EXIT_TRAP);
        w.i32Store(ccb + CCB_EXIT_REASON_OFF);

        w.i32Const(CPU_EXIT_TRAP);
        w.u8(OP_RETURN);
        break;
      }
      default:
        throw new Error(`Unsupported CpuOp in Wasm compiler: ${op}`);
    }
  }
  void emitLoadPromoted;
}

function emitPureCpuOp(
  w: ByteWriter,
  op: CpuOp,
  _r: number,
  a: number,
  b: number,
  c: number,
  emitValGet: (valId: number) => void,
  dstLoc: number,
  L: ScratchLocals,
): void {
  switch (op) {
    case CpuOp.ADD_I32:
    case CpuOp.SUB_I32:
    case CpuOp.MUL_I32:
    case CpuOp.AND_I32:
    case CpuOp.OR_I32:
    case CpuOp.XOR_I32:
    case CpuOp.SHL_I32:
    case CpuOp.SHRU_I32:
    case CpuOp.SHRS_I32:
    case CpuOp.ROTL_I32:
    case CpuOp.ROTR_I32:
    case CpuOp.EQ_I32:
    case CpuOp.NE_I32:
    case CpuOp.LTS_I32:
    case CpuOp.LTU_I32:
    case CpuOp.GTS_I32:
    case CpuOp.GTU_I32:
    case CpuOp.LES_I32:
    case CpuOp.LEU_I32:
    case CpuOp.GES_I32:
    case CpuOp.GEU_I32:
      emitValGet(a);
      emitValGet(b);
      w.u8(mapBinaryI32Opcode(op));
      emitResultSet(w, dstLoc);
      return;

    case CpuOp.SDIV_I32:
    case CpuOp.SREM_I32:
      emitValGet(b);
      w.u8(OP_I32_EQZ);
      w.u8(OP_IF);
      w.u8(VAL_I32);
      w.i32Const(0);
      w.u8(OP_ELSE);
      emitValGet(a);
      w.i32Const(-2147483648);
      w.u8(OP_I32_EQ);
      emitValGet(b);
      w.i32Const(-1);
      w.u8(OP_I32_EQ);
      w.u8(OP_I32_AND);
      w.u8(OP_IF);
      w.u8(VAL_I32);
      w.i32Const(op === CpuOp.SDIV_I32 ? -2147483648 : 0);
      w.u8(OP_ELSE);
      emitValGet(a);
      emitValGet(b);
      w.u8(op === CpuOp.SDIV_I32 ? OP_I32_DIV_S : OP_I32_REM_S);
      w.u8(OP_END);
      w.u8(OP_END);
      emitResultSet(w, dstLoc);
      return;

    case CpuOp.UDIV_I32:
    case CpuOp.UREM_I32:
      emitValGet(b);
      w.u8(OP_I32_EQZ);
      w.u8(OP_IF);
      w.u8(VAL_I32);
      w.i32Const(0);
      w.u8(OP_ELSE);
      emitValGet(a);
      emitValGet(b);
      w.u8(op === CpuOp.UDIV_I32 ? OP_I32_DIV_U : OP_I32_REM_U);
      w.u8(OP_END);
      emitResultSet(w, dstLoc);
      return;

    case CpuOp.IMULH_I32:
      emitValGet(a);
      w.u8(OP_I64_EXTEND_I32_S);
      emitValGet(b);
      w.u8(OP_I64_EXTEND_I32_S);
      w.u8(OP_I64_MUL);
      w.i64Const(32n);
      w.u8(OP_I64_SHR_S);
      w.u8(OP_I32_WRAP_I64);
      emitResultSet(w, dstLoc);
      return;

    case CpuOp.UMULH_I32:
      emitValGet(a);
      w.u8(OP_I64_EXTEND_I32_U);
      emitValGet(b);
      w.u8(OP_I64_EXTEND_I32_U);
      w.u8(OP_I64_MUL);
      w.i64Const(32n);
      w.u8(OP_I64_SHR_U);
      w.u8(OP_I32_WRAP_I64);
      emitResultSet(w, dstLoc);
      return;

    case CpuOp.CLZ_I32:
      emitValGet(a);
      w.u8(OP_I32_CLZ);
      emitResultSet(w, dstLoc);
      return;
    case CpuOp.CTZ_I32:
      emitValGet(a);
      w.u8(OP_I32_CTZ);
      emitResultSet(w, dstLoc);
      return;
    case CpuOp.POPCNT_I32:
      emitValGet(a);
      w.u8(OP_I32_POPCNT);
      emitResultSet(w, dstLoc);
      return;
    case CpuOp.ZEXT8_I32:
      emitValGet(a);
      w.i32Const(0xff);
      w.u8(OP_I32_AND);
      emitResultSet(w, dstLoc);
      return;
    case CpuOp.ZEXT16_I32:
      emitValGet(a);
      w.i32Const(0xffff);
      w.u8(OP_I32_AND);
      emitResultSet(w, dstLoc);
      return;
    case CpuOp.SEXT8_I32:
      emitValGet(a);
      w.u8(OP_I32_EXTEND8_S);
      emitResultSet(w, dstLoc);
      return;
    case CpuOp.SEXT16_I32:
      emitValGet(a);
      w.u8(OP_I32_EXTEND16_S);
      emitResultSet(w, dstLoc);
      return;
    case CpuOp.EQZ_I32:
      emitValGet(a);
      w.u8(OP_I32_EQZ);
      emitResultSet(w, dstLoc);
      return;
    case CpuOp.PARITY8:
      emitValGet(a);
      w.i32Const(0xff);
      w.u8(OP_I32_AND);
      w.u8(OP_I32_POPCNT);
      w.i32Const(1);
      w.u8(OP_I32_AND);
      emitResultSet(w, dstLoc);
      return;

    case CpuOp.UADD_CARRY_I32:
      emitValGet(a);
      w.u8(OP_I64_EXTEND_I32_U);
      emitValGet(b);
      w.u8(OP_I64_EXTEND_I32_U);
      w.u8(OP_I64_ADD);
      if (c >= 0) {
        emitValGet(c);
        w.i32Const(0);
        w.u8(OP_I32_NE);
        w.u8(OP_I64_EXTEND_I32_U);
        w.u8(OP_I64_ADD);
      }
      w.i64Const(32n);
      w.u8(OP_I64_SHR_U);
      w.u8(OP_I32_WRAP_I64);
      emitResultSet(w, dstLoc);
      return;

    case CpuOp.SADD_OVF_I32:
      emitValGet(a);
      emitValGet(b);
      w.u8(OP_I32_ADD);
      if (c >= 0) {
        emitValGet(c);
        w.i32Const(0);
        w.u8(OP_I32_NE);
        w.u8(OP_I32_ADD);
      }
      emitLocalSet(w, L.lTmpA);
      emitValGet(a);
      emitValGet(b);
      w.u8(OP_I32_XOR);
      w.i32Const(-1);
      w.u8(OP_I32_XOR);
      emitValGet(a);
      emitLocalGet(w, L.lTmpA);
      w.u8(OP_I32_XOR);
      w.u8(OP_I32_AND);
      w.i32Const(31);
      w.u8(OP_I32_SHR_U);
      emitResultSet(w, dstLoc);
      return;

    case CpuOp.USUB_BORROW_I32:
      if (c < 0) {
        emitValGet(a);
        emitValGet(b);
        w.u8(OP_I32_LT_U);
      } else {
        emitValGet(a);
        w.u8(OP_I64_EXTEND_I32_U);
        emitValGet(b);
        w.u8(OP_I64_EXTEND_I32_U);
        emitValGet(c);
        w.i32Const(0);
        w.u8(OP_I32_NE);
        w.u8(OP_I64_EXTEND_I32_U);
        w.u8(OP_I64_ADD);
        w.u8(OP_I64_LT_U);
      }
      emitResultSet(w, dstLoc);
      return;

    case CpuOp.SSUB_OVF_I32:
      emitValGet(a);
      emitValGet(b);
      w.u8(OP_I32_SUB);
      if (c >= 0) {
        emitValGet(c);
        w.i32Const(0);
        w.u8(OP_I32_NE);
        w.u8(OP_I32_SUB);
      }
      emitLocalSet(w, L.lTmpA);
      emitValGet(a);
      emitValGet(b);
      w.u8(OP_I32_XOR);
      emitValGet(a);
      emitLocalGet(w, L.lTmpA);
      w.u8(OP_I32_XOR);
      w.u8(OP_I32_AND);
      w.i32Const(31);
      w.u8(OP_I32_SHR_U);
      emitResultSet(w, dstLoc);
      return;

    case CpuOp.ADD_I64:
    case CpuOp.SUB_I64:
    case CpuOp.MUL_I64:
    case CpuOp.AND_I64:
    case CpuOp.OR_I64:
    case CpuOp.XOR_I64:
    case CpuOp.SHL_I64:
    case CpuOp.SHRU_I64:
    case CpuOp.SHRS_I64:
    case CpuOp.ROTL_I64:
    case CpuOp.ROTR_I64:
    case CpuOp.EQ_I64:
    case CpuOp.NE_I64:
    case CpuOp.LTS_I64:
    case CpuOp.LTU_I64:
    case CpuOp.GTS_I64:
    case CpuOp.GTU_I64:
    case CpuOp.LES_I64:
    case CpuOp.LEU_I64:
    case CpuOp.GES_I64:
    case CpuOp.GEU_I64:
      emitValGet(a);
      emitValGet(b);
      w.u8(mapBinaryI64Opcode(op));
      emitResultSet(w, dstLoc);
      return;

    case CpuOp.SDIV_I64:
    case CpuOp.SREM_I64:
      emitValGet(b);
      w.u8(OP_I64_EQZ);
      w.u8(OP_IF);
      w.u8(VAL_I64);
      w.i64Const(0n);
      w.u8(OP_ELSE);
      emitValGet(a);
      w.i64Const(-0x8000_0000_0000_0000n);
      w.u8(OP_I64_EQ);
      emitValGet(b);
      w.i64Const(-1n);
      w.u8(OP_I64_EQ);
      w.u8(OP_I32_AND);
      w.u8(OP_IF);
      w.u8(VAL_I64);
      w.i64Const(op === CpuOp.SDIV_I64 ? -0x8000_0000_0000_0000n : 0n);
      w.u8(OP_ELSE);
      emitValGet(a);
      emitValGet(b);
      w.u8(op === CpuOp.SDIV_I64 ? OP_I64_DIV_S : OP_I64_REM_S);
      w.u8(OP_END);
      w.u8(OP_END);
      emitResultSet(w, dstLoc);
      return;

    case CpuOp.UDIV_I64:
    case CpuOp.UREM_I64:
      emitValGet(b);
      w.u8(OP_I64_EQZ);
      w.u8(OP_IF);
      w.u8(VAL_I64);
      w.i64Const(0n);
      w.u8(OP_ELSE);
      emitValGet(a);
      emitValGet(b);
      w.u8(op === CpuOp.UDIV_I64 ? OP_I64_DIV_U : OP_I64_REM_U);
      w.u8(OP_END);
      emitResultSet(w, dstLoc);
      return;

    case CpuOp.CLZ_I64:
      emitValGet(a);
      w.u8(OP_I64_CLZ);
      emitResultSet(w, dstLoc);
      return;
    case CpuOp.CTZ_I64:
      emitValGet(a);
      w.u8(OP_I64_CTZ);
      emitResultSet(w, dstLoc);
      return;
    case CpuOp.POPCNT_I64:
      emitValGet(a);
      w.u8(OP_I64_POPCNT);
      emitResultSet(w, dstLoc);
      return;
    case CpuOp.EQZ_I64:
      emitValGet(a);
      w.u8(OP_I64_EQZ);
      emitResultSet(w, dstLoc);
      return;

    case CpuOp.ADD_F32:
    case CpuOp.SUB_F32:
    case CpuOp.MUL_F32:
    case CpuOp.DIV_F32:
    case CpuOp.MIN_F32:
    case CpuOp.MAX_F32:
    case CpuOp.EQ_F32:
    case CpuOp.NE_F32:
    case CpuOp.LT_F32:
    case CpuOp.GT_F32:
    case CpuOp.LE_F32:
    case CpuOp.GE_F32:
      emitValGet(a);
      emitValGet(b);
      w.u8(mapBinaryF32Opcode(op));
      emitResultSet(w, dstLoc);
      return;
    case CpuOp.FMA_F32:
      emitValGet(a);
      emitValGet(b);
      w.u8(OP_F32_MUL);
      emitValGet(c);
      w.u8(OP_F32_ADD);
      emitResultSet(w, dstLoc);
      return;
    case CpuOp.SQRT_F32:
    case CpuOp.ABS_F32:
    case CpuOp.NEG_F32:
    case CpuOp.FLOOR_F32:
    case CpuOp.CEIL_F32:
    case CpuOp.TRUNC_F32:
    case CpuOp.NEAREST_F32:
      emitValGet(a);
      w.u8(mapUnaryF32Opcode(op));
      emitResultSet(w, dstLoc);
      return;

    case CpuOp.ADD_F64:
    case CpuOp.SUB_F64:
    case CpuOp.MUL_F64:
    case CpuOp.DIV_F64:
    case CpuOp.MIN_F64:
    case CpuOp.MAX_F64:
    case CpuOp.EQ_F64:
    case CpuOp.NE_F64:
    case CpuOp.LT_F64:
    case CpuOp.GT_F64:
    case CpuOp.LE_F64:
    case CpuOp.GE_F64:
      emitValGet(a);
      emitValGet(b);
      w.u8(mapBinaryF64Opcode(op));
      emitResultSet(w, dstLoc);
      return;
    case CpuOp.FMA_F64:
      emitValGet(a);
      emitValGet(b);
      w.u8(OP_F64_MUL);
      emitValGet(c);
      w.u8(OP_F64_ADD);
      emitResultSet(w, dstLoc);
      return;
    case CpuOp.SQRT_F64:
    case CpuOp.ABS_F64:
    case CpuOp.NEG_F64:
    case CpuOp.FLOOR_F64:
    case CpuOp.CEIL_F64:
    case CpuOp.TRUNC_F64:
    case CpuOp.NEAREST_F64:
      emitValGet(a);
      w.u8(mapUnaryF64Opcode(op));
      emitResultSet(w, dstLoc);
      return;

    case CpuOp.WRAP_I64_TO_I32:
    case CpuOp.EXTEND_I32S_TO_I64:
    case CpuOp.EXTEND_I32U_TO_I64:
    case CpuOp.PROMOTE_F32_TO_F64:
    case CpuOp.DEMOTE_F64_TO_F32:
    case CpuOp.CONVERT_I32S_TO_F32:
    case CpuOp.CONVERT_I32U_TO_F32:
    case CpuOp.CONVERT_I32S_TO_F64:
    case CpuOp.CONVERT_I32U_TO_F64:
    case CpuOp.CONVERT_I64S_TO_F32:
    case CpuOp.CONVERT_I64U_TO_F32:
    case CpuOp.CONVERT_I64S_TO_F64:
    case CpuOp.CONVERT_I64U_TO_F64:
    case CpuOp.BITCAST_I32_TO_F32:
    case CpuOp.BITCAST_F32_TO_I32:
    case CpuOp.BITCAST_I64_TO_F64:
    case CpuOp.BITCAST_F64_TO_I64:
      emitValGet(a);
      w.u8(mapConvOpcode(op));
      emitResultSet(w, dstLoc);
      return;

    case CpuOp.TRUNC_F32_TO_I32S:
    case CpuOp.TRUNC_F32_TO_I32U:
    case CpuOp.TRUNC_F64_TO_I32S:
    case CpuOp.TRUNC_F64_TO_I32U:
    case CpuOp.TRUNC_F32_TO_I64S:
    case CpuOp.TRUNC_F32_TO_I64U:
    case CpuOp.TRUNC_F64_TO_I64S:
    case CpuOp.TRUNC_F64_TO_I64U:
      emitValGet(a);
      w.u8(OP_FC_PREFIX);
      w.u32(mapSatTruncSubcode(op));
      emitResultSet(w, dstLoc);
      return;

    case CpuOp.SELECT:
      emitValGet(b);
      emitValGet(c);
      emitValGet(a);
      w.u8(OP_SELECT);
      emitResultSet(w, dstLoc);
      return;

    case CpuOp.COPY:
      emitValGet(a);
      emitResultSet(w, dstLoc);
      return;
  }
}

function ctz32Const(x: number): number {
  const u = x >>> 0;
  if (u === 0) return 32;
  return 31 - Math.clz32(u & -u);
}

function modInverseOdd32Const(a: number): number {
  let x = 1;
  for (let i = 0; i < 5; i++) {
    x = Math.imul(x, (2 - Math.imul(a, x)) | 0);
  }
  return x >>> 0;
}

function emitComputeDistMinus1(
  w: ByteWriter,
  L: ScratchLocals,
  cntStep: number,
  cntLimit: number,
  cntMask: number,
  condOp: CpuAffineCondOp,
  emitLimit?: () => void,
): void {
  const uMask = cntMask >>> 0;
  if (condOp === 'ne') {
    const effStep = (cntStep & uMask) >>> 0;
    const tz = ctz32Const(effStep);
    const dMask = tz === 0 ? 0 : ((1 << tz) - 1) >>> 0;
    const sOdd = effStep >>> tz;
    const inv = sOdd === 1 ? 1 : modInverseOdd32Const(sOdd);
    const subMask = (uMask >>> tz) >>> 0;

    if (emitLimit !== undefined) emitLimit();
    else w.i32Const(cntLimit | 0);
    emitLocalGet(w, L.lTmpB);
    w.u8(OP_I32_SUB);
    if (uMask !== 0xffff_ffff) {
      w.i32Const(uMask | 0);
      w.u8(OP_I32_AND);
    }
    if (tz === 0) {
      if (inv !== 1) {
        w.i32Const(inv | 0);
        w.u8(OP_I32_MUL);
      }
      w.i32Const(1);
      w.u8(OP_I32_SUB);
      if (subMask !== 0xffff_ffff) {
        w.i32Const(subMask | 0);
        w.u8(OP_I32_AND);
      }
    } else {
      emitLocalTee(w, L.lTmpAddr);
      w.i32Const(dMask | 0);
      w.u8(OP_I32_AND);
      w.u8(OP_IF);
      w.u8(VAL_I32);
      w.i32Const(0);
      w.u8(OP_ELSE);
      emitLocalGet(w, L.lTmpAddr);
      w.i32Const(tz);
      w.u8(OP_I32_SHR_U);
      if (inv !== 1) {
        w.i32Const(inv | 0);
        w.u8(OP_I32_MUL);
      }
      w.i32Const(1);
      w.u8(OP_I32_SUB);
      if (subMask !== 0xffff_ffff) {
        w.i32Const(subMask | 0);
        w.u8(OP_I32_AND);
      }
      w.u8(OP_END);
    }
    return;
  }

  // v1 = (cur + step) & mask -> L.lTmpAddr
  emitLocalGet(w, L.lTmpB);
  w.i32Const(cntStep | 0);
  w.u8(OP_I32_ADD);
  if (uMask !== 0xffff_ffff) {
    w.i32Const(uMask | 0);
    w.u8(OP_I32_AND);
  }
  emitLocalTee(w, L.lTmpAddr);

  if (emitLimit !== undefined) {
    const absStep = cntStep < 0 ? -cntStep >>> 0 : cntStep >>> 0;
    if (condOp === 'ltu' || condOp === 'leu') {
      emitLimit();
      w.u8(condOp === 'leu' ? OP_I32_LE_U : OP_I32_LT_U);
      w.u8(OP_IF);
      w.u8(VAL_I32);
      emitLimit();
      if (condOp === 'ltu') {
        w.i32Const(1);
        w.u8(OP_I32_SUB);
      }
      emitLocalGet(w, L.lTmpAddr);
      w.u8(OP_I32_SUB);
      if (cntStep !== 1) {
        w.i32Const(cntStep | 0);
        w.u8(OP_I32_DIV_U);
      }
      w.i32Const(1);
      w.u8(OP_I32_ADD);
      w.u8(OP_ELSE);
      w.i32Const(0);
      w.u8(OP_END);
      return;
    }
    if (condOp === 'gtu' || condOp === 'geu') {
      emitLimit();
      w.u8(condOp === 'geu' ? OP_I32_GE_U : OP_I32_GT_U);
      w.u8(OP_IF);
      w.u8(VAL_I32);
      emitLocalGet(w, L.lTmpAddr);
      emitLimit();
      if (condOp === 'gtu') {
        w.i32Const(1);
        w.u8(OP_I32_ADD);
      }
      w.u8(OP_I32_SUB);
      if (absStep !== 1) {
        w.i32Const(absStep | 0);
        w.u8(OP_I32_DIV_U);
      }
      w.i32Const(1);
      w.u8(OP_I32_ADD);
      w.u8(OP_ELSE);
      w.i32Const(0);
      w.u8(OP_END);
      return;
    }
    if (condOp === 'lts' || condOp === 'les') {
      emitLimit();
      w.u8(condOp === 'les' ? OP_I32_LE_S : OP_I32_LT_S);
      w.u8(OP_IF);
      w.u8(VAL_I32);
      emitLimit();
      if (condOp === 'lts') {
        w.i32Const(1);
        w.u8(OP_I32_SUB);
      }
      emitLocalGet(w, L.lTmpAddr);
      w.u8(OP_I32_SUB);
      if (cntStep !== 1) {
        w.i32Const(cntStep | 0);
        w.u8(OP_I32_DIV_U);
      }
      w.i32Const(1);
      w.u8(OP_I32_ADD);
      w.u8(OP_ELSE);
      w.i32Const(0);
      w.u8(OP_END);
      return;
    }
    // 'gts' | 'ges'
    emitLimit();
    w.u8(condOp === 'ges' ? OP_I32_GE_S : OP_I32_GT_S);
    w.u8(OP_IF);
    w.u8(VAL_I32);
    emitLocalGet(w, L.lTmpAddr);
    emitLimit();
    if (condOp === 'gts') {
      w.i32Const(1);
      w.u8(OP_I32_ADD);
    }
    w.u8(OP_I32_SUB);
    if (absStep !== 1) {
      w.i32Const(absStep | 0);
      w.u8(OP_I32_DIV_U);
    }
    w.i32Const(1);
    w.u8(OP_I32_ADD);
    w.u8(OP_ELSE);
    w.i32Const(0);
    w.u8(OP_END);
    return;
  }

  if (condOp === 'ltu' || condOp === 'leu') {
    const effLimit = condOp === 'leu' ? (cntLimit >>> 0) + 1 : cntLimit >>> 0;
    w.i32Const(effLimit | 0);
    w.u8(OP_I32_LT_U);
    w.u8(OP_IF);
    w.u8(VAL_I32);
    w.i32Const((effLimit - 1) | 0);
    emitLocalGet(w, L.lTmpAddr);
    w.u8(OP_I32_SUB);
    if (cntStep !== 1) {
      w.i32Const(cntStep | 0);
      w.u8(OP_I32_DIV_U);
    }
    w.i32Const(1);
    w.u8(OP_I32_ADD);
    w.u8(OP_ELSE);
    w.i32Const(0);
    w.u8(OP_END);
    return;
  }

  if (condOp === 'gtu' || condOp === 'geu') {
    const effLimit = condOp === 'geu' ? (cntLimit >>> 0) - 1 : cntLimit >>> 0;
    const absStep = -cntStep >>> 0;
    w.i32Const(effLimit | 0);
    w.u8(OP_I32_GT_U);
    w.u8(OP_IF);
    w.u8(VAL_I32);
    emitLocalGet(w, L.lTmpAddr);
    w.i32Const((effLimit + 1) | 0);
    w.u8(OP_I32_SUB);
    if (absStep !== 1) {
      w.i32Const(absStep | 0);
      w.u8(OP_I32_DIV_U);
    }
    w.i32Const(1);
    w.u8(OP_I32_ADD);
    w.u8(OP_ELSE);
    w.i32Const(0);
    w.u8(OP_END);
    return;
  }

  if (condOp === 'lts' || condOp === 'les') {
    const effLimit = condOp === 'les' ? (cntLimit | 0) + 1 : cntLimit | 0;
    w.i32Const(effLimit | 0);
    w.u8(OP_I32_LT_S);
    w.u8(OP_IF);
    w.u8(VAL_I32);
    w.i32Const((effLimit - 1) | 0);
    emitLocalGet(w, L.lTmpAddr);
    w.u8(OP_I32_SUB);
    if (cntStep !== 1) {
      w.i32Const(cntStep | 0);
      w.u8(OP_I32_DIV_U);
    }
    w.i32Const(1);
    w.u8(OP_I32_ADD);
    w.u8(OP_ELSE);
    w.i32Const(0);
    w.u8(OP_END);
    return;
  }

  // 'gts' | 'ges'
  const effLimit = condOp === 'ges' ? (cntLimit | 0) - 1 : cntLimit | 0;
  const absStep = -cntStep >>> 0;
  w.i32Const(effLimit | 0);
  w.u8(OP_I32_GT_S);
  w.u8(OP_IF);
  w.u8(VAL_I32);
  emitLocalGet(w, L.lTmpAddr);
  w.i32Const((effLimit + 1) | 0);
  w.u8(OP_I32_SUB);
  if (absStep !== 1) {
    w.i32Const(absStep | 0);
    w.u8(OP_I32_DIV_U);
  }
  w.i32Const(1);
  w.u8(OP_I32_ADD);
  w.u8(OP_ELSE);
  w.i32Const(0);
  w.u8(OP_END);
}

function emitReadPromotedOrArenaReg(
  w: ByteWriter,
  core: CpuCoreLayout,
  regIdx: number,
  regLocals: ReadonlyMap<number, number>,
  aliasRootLocals: ReadonlyMap<number, number>,
): void {
  const reg = core.registers[regIdx]!;
  if (reg.constZero) {
    if (reg.kind === 'i32') w.i32Const(0);
    else if (reg.kind === 'i64') w.i64Const(0n);
    else if (reg.kind === 'f32') w.f32Const(0);
    else w.f64Const(0);
    return;
  }
  const loc = regLocals.get(regIdx);
  if (loc !== undefined) {
    emitLocalGet(w, loc);
    return;
  }
  const baseIdx = reg.aliasBaseIndex >= 0 ? reg.aliasBaseIndex : regIdx;
  const rootLoc = aliasRootLocals.get(baseIdx);
  if (rootLoc !== undefined) {
    const baseReg = core.registers[baseIdx]!;
    const bitOff = (reg.byteOffset - baseReg.byteOffset) * 8;
    if (baseReg.byteSize <= 4) {
      emitLocalGet(w, rootLoc);
      if (bitOff > 0) {
        w.i32Const(bitOff);
        w.u8(OP_I32_SHR_U);
      }
      if (reg.type === 'u8' && bitOff < 24) {
        w.i32Const(0xff);
        w.u8(OP_I32_AND);
      } else if (reg.type === 'u16' && bitOff < 16) {
        w.i32Const(0xffff);
        w.u8(OP_I32_AND);
      } else if (reg.type === 'f32') {
        w.u8(OP_F32_REINTERPRET_I32);
      }
      return;
    }
    emitLocalGet(w, rootLoc);
    if (bitOff > 0) {
      w.i64Const(BigInt(bitOff));
      w.u8(OP_I64_SHR_U);
    }
    if (reg.type === 'u64') return;
    if (reg.type === 'f64') {
      w.u8(OP_F64_REINTERPRET_I64);
      return;
    }
    w.u8(OP_I32_WRAP_I64);
    if (reg.type === 'u8' && bitOff < 56) {
      w.i32Const(0xff);
      w.u8(OP_I32_AND);
    } else if (reg.type === 'u16' && bitOff < 48) {
      w.i32Const(0xffff);
      w.u8(OP_I32_AND);
    } else if (reg.type === 'f32') {
      w.u8(OP_F32_REINTERPRET_I32);
    }
    return;
  }
  emitLoadFromArena(w, reg.type, reg.byteOffset);
}

function emitWritePromotedOrArenaReg(
  w: ByteWriter,
  core: CpuCoreLayout,
  regIdx: number,
  regLocals: ReadonlyMap<number, number>,
  aliasRootLocals: ReadonlyMap<number, number>,
  emitValue: () => void,
): void {
  const reg = core.registers[regIdx]!;
  if (reg.constZero) return;
  const regLoc = regLocals.get(regIdx);
  if (regLoc !== undefined) {
    emitValue();
    if (reg.type === 'u8') {
      w.i32Const(0xff);
      w.u8(OP_I32_AND);
    } else if (reg.type === 'u16') {
      w.i32Const(0xffff);
      w.u8(OP_I32_AND);
    }
    emitLocalSet(w, regLoc);
    return;
  }
  const baseIdx = reg.aliasBaseIndex >= 0 ? reg.aliasBaseIndex : regIdx;
  const rootLoc = aliasRootLocals.get(baseIdx);
  if (rootLoc !== undefined) {
    const baseReg = core.registers[baseIdx]!;
    const bitOff = (reg.byteOffset - baseReg.byteOffset) * 8;
    if (baseReg.byteSize <= 4) {
      if (reg.byteSize === baseReg.byteSize) {
        emitValue();
        if (reg.type === 'f32') w.u8(OP_I32_REINTERPRET_F32);
        else if (reg.type === 'u8') {
          w.i32Const(0xff);
          w.u8(OP_I32_AND);
        } else if (reg.type === 'u16') {
          w.i32Const(0xffff);
          w.u8(OP_I32_AND);
        }
        emitLocalSet(w, rootLoc);
        return;
      }
      const widthMask = (1 << (reg.byteSize * 8)) - 1;
      const clearMask = ~(widthMask << bitOff) | 0;
      emitLocalGet(w, rootLoc);
      w.i32Const(clearMask);
      w.u8(OP_I32_AND);
      emitValue();
      if (reg.type === 'f32') w.u8(OP_I32_REINTERPRET_F32);
      w.i32Const(widthMask);
      w.u8(OP_I32_AND);
      if (bitOff > 0) {
        w.i32Const(bitOff);
        w.u8(OP_I32_SHL);
      }
      w.u8(OP_I32_OR);
      emitLocalSet(w, rootLoc);
      return;
    }
    if (reg.byteSize === 8) {
      emitValue();
      if (reg.type === 'f64') w.u8(OP_I64_REINTERPRET_F64);
      emitLocalSet(w, rootLoc);
      return;
    }
    const fieldMask = (1n << BigInt(reg.byteSize * 8)) - 1n;
    const clearMask = BigInt.asIntN(64, ~(fieldMask << BigInt(bitOff)));
    emitLocalGet(w, rootLoc);
    w.i64Const(clearMask);
    w.u8(OP_I64_AND);
    emitValue();
    if (reg.type === 'f32') w.u8(OP_I32_REINTERPRET_F32);
    w.u8(OP_I64_EXTEND_I32_U);
    if (reg.byteSize < 4) {
      w.i64Const(fieldMask);
      w.u8(OP_I64_AND);
    }
    if (bitOff > 0) {
      w.i64Const(BigInt(bitOff));
      w.u8(OP_I64_SHL);
    }
    w.u8(OP_I64_OR);
    emitLocalSet(w, rootLoc);
    return;
  }
  emitStoreToArena(w, reg.type, reg.byteOffset, emitValue);
}

function emitAddFoldInsns(w: ByteWriter, L: ScratchLocals, insnCount: number): void {
  emitLocalGet(w, L.lInsnCount);
  emitLocalGet(w, L.lTmpA);
  if (insnCount > 1) {
    w.i32Const(insnCount);
    w.u8(OP_I32_MUL);
  }
  w.u8(OP_I32_ADD);
  emitLocalSet(w, L.lInsnCount);
}

function emitFoldCounterAndFlags(
  w: ByteWriter,
  core: CpuCoreLayout,
  cntIdx: number,
  cntStep: number,
  cntMask: number,
  flagImm: number | undefined,
  flagWrites: readonly { readonly flagIndex: number; readonly kind: string }[] | undefined,
  regLocals: ReadonlyMap<number, number>,
  aliasRootLocals: ReadonlyMap<number, number>,
  flagLocals: ReadonlyMap<number, number>,
  L: ScratchLocals,
): void {
  if (flagWrites !== undefined && flagWrites.length > 0) {
    // L.lTmpAddr = next, L.lTmpB = prev = next - cntStep
    emitLocalGet(w, L.lTmpB); // cur
    emitLocalGet(w, L.lTmpA); // k / done
    if (cntStep !== 1) {
      w.i32Const(cntStep | 0);
      w.u8(OP_I32_MUL);
    }
    w.u8(OP_I32_ADD);
    if (cntMask !== 0xffff_ffff) {
      w.i32Const(cntMask | 0);
      w.u8(OP_I32_AND);
    }
    emitLocalTee(w, L.lTmpAddr);
    w.i32Const(cntStep | 0);
    w.u8(OP_I32_SUB);
    emitLocalSet(w, L.lTmpB);

    emitWritePromotedOrArenaReg(w, core, cntIdx, regLocals, aliasRootLocals, () => {
      emitLocalGet(w, L.lTmpAddr);
    });

    const imm = (flagImm ?? 0) | 0;
    for (const fw of flagWrites) {
      const emitVal = () => {
        switch (fw.kind) {
          case 'n':
            emitLocalGet(w, L.lTmpAddr);
            w.i32Const(31);
            w.u8(OP_I32_SHR_U);
            break;
          case 'z':
            emitLocalGet(w, L.lTmpAddr);
            w.u8(OP_I32_EQZ);
            break;
          case 'sub_c_not_borrow':
            emitLocalGet(w, L.lTmpB);
            w.i32Const(imm);
            w.u8(OP_I32_GE_U);
            break;
          case 'sub_borrow':
            emitLocalGet(w, L.lTmpB);
            w.i32Const(imm);
            w.u8(OP_I32_LT_U);
            break;
          case 'sub_ovf':
            emitLocalGet(w, L.lTmpB);
            w.i32Const(imm);
            w.u8(OP_I32_XOR);
            emitLocalGet(w, L.lTmpB);
            emitLocalGet(w, L.lTmpAddr);
            w.u8(OP_I32_XOR);
            w.u8(OP_I32_AND);
            w.i32Const(31);
            w.u8(OP_I32_SHR_U);
            break;
          case 'add_carry':
            emitLocalGet(w, L.lTmpAddr);
            emitLocalGet(w, L.lTmpB);
            w.u8(OP_I32_LT_U);
            break;
          case 'add_ovf':
            emitLocalGet(w, L.lTmpB);
            w.i32Const(imm);
            w.u8(OP_I32_XOR);
            w.i32Const(-1);
            w.u8(OP_I32_XOR);
            emitLocalGet(w, L.lTmpB);
            emitLocalGet(w, L.lTmpAddr);
            w.u8(OP_I32_XOR);
            w.u8(OP_I32_AND);
            w.i32Const(31);
            w.u8(OP_I32_SHR_U);
            break;
          case 'const0':
            w.i32Const(0);
            break;
          case 'const1':
            w.i32Const(1);
            break;
        }
      };
      const loc = flagLocals.get(fw.flagIndex);
      if (loc !== undefined) {
        emitVal();
        emitLocalSet(w, loc);
      } else {
        w.i32Const(0);
        emitVal();
        w.i32Store8(core.flags[fw.flagIndex]!.byteOffset);
      }
    }
    return;
  }

  emitWritePromotedOrArenaReg(w, core, cntIdx, regLocals, aliasRootLocals, () => {
    emitLocalGet(w, L.lTmpB);
    emitLocalGet(w, L.lTmpA);
    if (cntStep !== 1) {
      w.i32Const(cntStep | 0);
      w.u8(OP_I32_MUL);
    }
    w.u8(OP_I32_ADD);
    if (cntMask !== 0xffff_ffff) {
      w.i32Const(cntMask | 0);
      w.u8(OP_I32_AND);
    }
  });
}

function emitLoopFoldPrologue(
  w: ByteWriter,
  layout: CpuArenaLayout,
  core: CpuCoreLayout,
  fold: Exclude<CpuLoopFoldPlan, { readonly kind: 'simd' }>,
  insnCount: number,
  regLocals: ReadonlyMap<number, number>,
  aliasRootLocals: ReadonlyMap<number, number>,
  flagLocals: ReadonlyMap<number, number>,
  imports: ImportSlots,
  L: ScratchLocals,
): void {
  if (fold.kind === 'spin') {
    emitLocalGet(w, L.lCyclesLeft);
    w.i32Const(fold.loopCycles);
    w.u8(OP_I32_GE_S);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);
    emitLocalGet(w, L.lCyclesLeft);
    w.i32Const(fold.loopCycles);
    w.u8(OP_I32_DIV_S);
    emitLocalTee(w, L.lTmpA); // trips
    w.i32Const(fold.loopCycles);
    w.u8(OP_I32_MUL);
    emitLocalSet(w, L.lTmpB); // consumed
    emitLocalGet(w, L.lCyclesLeft);
    emitLocalGet(w, L.lTmpB);
    w.u8(OP_I32_SUB);
    emitLocalSet(w, L.lCyclesLeft);
    emitAddFoldInsns(w, L, insnCount);
    w.u8(OP_END);
    return;
  }

  // Need at least 2 * loopCycles so final boundary iteration still executes normally
  emitLocalGet(w, L.lCyclesLeft);
  w.i32Const(fold.loopCycles * 2);
  w.u8(OP_I32_GE_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);

  if (fold.kind === 'mem_affine') {
    const space = layout.spaces[fold.spaceIndex]!;
    // Compute byte address in L.lTmpAddr first so L.lTmpA/L.lTmpB remain free below
    if (fold.addrMode === 'const') {
      w.i32Const(fold.addrImm | 0);
    } else {
      emitReadPromotedOrArenaReg(w, core, fold.addrRegIndex, regLocals, aliasRootLocals);
      if (fold.addrMode === 'reg_mask_or') {
        if (fold.addrMask !== 0xffff_ffff) {
          w.i32Const(fold.addrMask | 0);
          w.u8(OP_I32_AND);
        }
        if (fold.addrImm !== 0) {
          w.i32Const(fold.addrImm | 0);
          w.u8(OP_I32_OR);
        }
      } else if (fold.addrImm !== 0) {
        w.i32Const(fold.addrImm | 0);
        w.u8(OP_I32_ADD);
      }
    }
    if (space.addressMask !== 0xffff_ffff) {
      w.i32Const(space.addressMask | 0);
      w.u8(OP_I32_AND);
    }
    emitLocalSet(w, L.lTmpAddr);

    const emitMemAffineBody = () => {
      // maxBudgetTrips = (cyclesLeft / loopCycles) - 1
      emitLocalGet(w, L.lCyclesLeft);
      w.i32Const(fold.loopCycles);
      w.u8(OP_I32_DIV_S);
      w.i32Const(1);
      w.u8(OP_I32_SUB);
      emitLocalSet(w, L.lTmpA); // maxBudgetTrips

      // cur = load(space, lTmpAddr) & fold.mask
      emitLocalGet(w, L.lTmpAddr);
      if (fold.width === 1) w.i32Load8U(space.directArenaBase);
      else if (fold.width === 2) w.i32Load16U(space.directArenaBase);
      else w.i32Load(space.directArenaBase);
      const widthMask = fold.width === 1 ? 0xff : fold.width === 2 ? 0xffff : 0xffff_ffff;
      if (fold.mask !== widthMask) {
        w.i32Const(fold.mask | 0);
        w.u8(OP_I32_AND);
      }
      emitLocalSet(w, L.lTmpB); // cur

      // distMinus1 = ((step < 0 ? cur - limit : limit - cur) - 1) & mask
      if (fold.step < 0) {
        emitLocalGet(w, L.lTmpB);
        w.i32Const(fold.limit | 0);
        w.u8(OP_I32_SUB);
      } else {
        w.i32Const(fold.limit | 0);
        emitLocalGet(w, L.lTmpB);
        w.u8(OP_I32_SUB);
      }
      w.i32Const(1);
      w.u8(OP_I32_SUB);
      if (fold.mask !== 0xffff_ffff) {
        w.i32Const(fold.mask | 0);
        w.u8(OP_I32_AND);
      }
      w.u8(OP_I64_EXTEND_I32_U);
      emitLocalSet(w, L.lTmpI64);
      emitLocalGet(w, L.lTmpA);
      w.u8(OP_I64_EXTEND_I32_U);
      emitLocalSet(w, L.lTmpI64B);

      emitLocalGet(w, L.lTmpI64);
      emitLocalGet(w, L.lTmpI64B);
      emitLocalGet(w, L.lTmpI64);
      emitLocalGet(w, L.lTmpI64B);
      w.u8(OP_I64_LT_U);
      w.u8(OP_SELECT);
      w.u8(OP_I32_WRAP_I64);
      emitLocalTee(w, L.lTmpA); // k

      w.i32Const(0);
      w.u8(OP_I32_GT_S);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);

      emitLocalGet(w, L.lTmpAddr);
      emitLocalGet(w, L.lTmpB);
      emitLocalGet(w, L.lTmpA);
      if (fold.step !== 1) {
        w.i32Const(fold.step | 0);
        w.u8(OP_I32_MUL);
      }
      w.u8(OP_I32_ADD);
      if (fold.mask !== 0xffff_ffff) {
        w.i32Const(fold.mask | 0);
        w.u8(OP_I32_AND);
      }
      if (fold.width === 1) w.i32Store8(space.directArenaBase);
      else if (fold.width === 2) w.i32Store16(space.directArenaBase);
      else w.i32Store(space.directArenaBase);

      emitLocalGet(w, L.lCyclesLeft);
      emitLocalGet(w, L.lTmpA);
      w.i32Const(fold.loopCycles);
      w.u8(OP_I32_MUL);
      w.u8(OP_I32_SUB);
      emitLocalSet(w, L.lCyclesLeft);

      emitAddFoldInsns(w, L, insnCount);
      w.u8(OP_END);
    };

    if (fold.width > 1) {
      const maxSafeAddr = (space.addressMask + 1 - fold.width) | 0;
      emitLocalGet(w, L.lTmpAddr);
      w.i32Const(maxSafeAddr);
      w.u8(OP_I32_LE_U);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);
      emitMemAffineBody();
      w.u8(OP_END);
    } else {
      emitMemAffineBody();
    }

    w.u8(OP_END);
    return;
  }

  // maxBudgetTrips = (cyclesLeft / loopCycles) - 1
  emitLocalGet(w, L.lCyclesLeft);
  w.i32Const(fold.loopCycles);
  w.u8(OP_I32_DIV_S);
  w.i32Const(1);
  w.u8(OP_I32_SUB);
  emitLocalSet(w, L.lTmpA); // maxBudgetTrips

  const cntIdx = fold.kind === 'affine' ? fold.regIndex : fold.cntRegIndex;
  const cntStep = fold.kind === 'affine' ? fold.step : fold.cntStep;
  const cntLimit = fold.kind === 'affine' ? fold.limit : fold.cntLimit;
  const cntMask = fold.kind === 'affine' ? fold.mask : fold.cntMask;
  const condOp: CpuAffineCondOp =
    fold.kind === 'affine' ? fold.condOp : fold.kind === 'memcopy' ? fold.cntCondOp : 'ne';

  // cur = cntReg & cntMask
  emitReadPromotedOrArenaReg(w, core, cntIdx, regLocals, aliasRootLocals);
  if (cntMask !== 0xffff_ffff) {
    w.i32Const(cntMask | 0);
    w.u8(OP_I32_AND);
  }
  emitLocalSet(w, L.lTmpB); // cur

  emitComputeDistMinus1(w, L, cntStep, cntLimit, cntMask, condOp);
  // u64 min(u64(distMinus1), u64(maxBudgetTrips))
  w.u8(OP_I64_EXTEND_I32_U);
  emitLocalSet(w, L.lTmpI64);
  emitLocalGet(w, L.lTmpA);
  w.u8(OP_I64_EXTEND_I32_U);
  emitLocalSet(w, L.lTmpI64B);

  emitLocalGet(w, L.lTmpI64);
  emitLocalGet(w, L.lTmpI64B);
  emitLocalGet(w, L.lTmpI64);
  emitLocalGet(w, L.lTmpI64B);
  w.u8(OP_I64_LT_U);
  w.u8(OP_SELECT);
  w.u8(OP_I32_WRAP_I64);
  emitLocalSet(w, L.lTmpA); // k (trips to fold)

  if (fold.kind === 'affine') {
    emitLocalGet(w, L.lTmpA);
    w.i32Const(0);
    w.u8(OP_I32_GT_S);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);

    emitFoldCounterAndFlags(
      w,
      core,
      cntIdx,
      cntStep,
      cntMask,
      fold.flagImm,
      fold.flagWrites,
      regLocals,
      aliasRootLocals,
      flagLocals,
      L,
    );

    if (fold.auxRegIndex >= 0) {
      emitWritePromotedOrArenaReg(w, core, fold.auxRegIndex, regLocals, aliasRootLocals, () => {
        emitReadPromotedOrArenaReg(w, core, fold.auxRegIndex, regLocals, aliasRootLocals);
        if (fold.auxDelta !== 0) {
          emitLocalGet(w, L.lTmpA);
          if (fold.auxDelta !== 1) {
            w.i32Const(fold.auxDelta | 0);
            w.u8(OP_I32_MUL);
          }
          w.u8(OP_I32_ADD);
        }
        if (fold.auxMask !== 0xffff_ffff) {
          w.i32Const(fold.auxMask | 0);
          w.u8(OP_I32_AND);
        }
      });
    }

    emitLocalGet(w, L.lCyclesLeft);
    emitLocalGet(w, L.lTmpA);
    w.i32Const(fold.loopCycles);
    w.u8(OP_I32_MUL);
    w.u8(OP_I32_SUB);
    emitLocalSet(w, L.lCyclesLeft);

    emitAddFoldInsns(w, L, insnCount);
    w.u8(OP_END);
  } else if (fold.kind === 'memfill') {
    // memfill: if (k >= 4)
    emitLocalGet(w, L.lTmpA);
    w.i32Const(4);
    w.u8(OP_I32_GE_S);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);

    w.i32Const(fold.spaceIndex);
    emitReadPromotedOrArenaReg(w, core, fold.ptrRegIndex, regLocals, aliasRootLocals);
    w.i32Const(fold.width);
    emitLocalGet(w, L.lTmpA);
    if (fold.valueIsConst) w.i32Const(fold.valueConst | 0);
    else emitReadPromotedOrArenaReg(w, core, fold.valueRegIndex, regLocals, aliasRootLocals);
    w.u8(OP_CALL);
    w.u32(imports.memFill);
    emitLocalTee(w, L.lTmpA); // done count

    w.i32Const(0);
    w.u8(OP_I32_GT_S);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);

    emitWritePromotedOrArenaReg(w, core, fold.ptrRegIndex, regLocals, aliasRootLocals, () => {
      emitReadPromotedOrArenaReg(w, core, fold.ptrRegIndex, regLocals, aliasRootLocals);
      emitLocalGet(w, L.lTmpA);
      w.i32Const(fold.ptrStep);
      w.u8(OP_I32_MUL);
      w.u8(OP_I32_ADD);
    });

    emitFoldCounterAndFlags(
      w,
      core,
      cntIdx,
      cntStep,
      cntMask,
      fold.flagImm,
      fold.flagWrites,
      regLocals,
      aliasRootLocals,
      flagLocals,
      L,
    );

    emitLocalGet(w, L.lCyclesLeft);
    emitLocalGet(w, L.lTmpA);
    w.i32Const(fold.loopCycles);
    w.u8(OP_I32_MUL);
    w.u8(OP_I32_SUB);
    emitLocalSet(w, L.lCyclesLeft);

    emitAddFoldInsns(w, L, insnCount);

    w.u8(OP_END);
    w.u8(OP_END);
  } else {
    // memcopy: if (k >= 4)
    emitLocalGet(w, L.lTmpA);
    w.i32Const(4);
    w.u8(OP_I32_GE_S);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);

    w.i32Const(fold.srcSpaceIndex);
    emitReadPromotedOrArenaReg(w, core, fold.srcRegIndex, regLocals, aliasRootLocals);
    w.i32Const(fold.dstSpaceIndex);
    emitReadPromotedOrArenaReg(w, core, fold.dstRegIndex, regLocals, aliasRootLocals);
    w.i32Const(fold.width);
    emitLocalGet(w, L.lTmpA);
    w.i32Const(fold.ptrStep | 0);
    w.u8(OP_CALL);
    w.u32(imports.memCopy);
    emitLocalTee(w, L.lTmpA); // done count

    w.i32Const(0);
    w.u8(OP_I32_GT_S);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);

    emitWritePromotedOrArenaReg(w, core, fold.srcRegIndex, regLocals, aliasRootLocals, () => {
      emitReadPromotedOrArenaReg(w, core, fold.srcRegIndex, regLocals, aliasRootLocals);
      emitLocalGet(w, L.lTmpA);
      w.i32Const(fold.ptrStep | 0);
      w.u8(OP_I32_MUL);
      w.u8(OP_I32_ADD);
      if (fold.srcMask !== 0xffff_ffff) {
        w.i32Const(fold.srcMask | 0);
        w.u8(OP_I32_AND);
      }
    });

    emitWritePromotedOrArenaReg(w, core, fold.dstRegIndex, regLocals, aliasRootLocals, () => {
      emitReadPromotedOrArenaReg(w, core, fold.dstRegIndex, regLocals, aliasRootLocals);
      emitLocalGet(w, L.lTmpA);
      w.i32Const(fold.ptrStep | 0);
      w.u8(OP_I32_MUL);
      w.u8(OP_I32_ADD);
      if (fold.dstMask !== 0xffff_ffff) {
        w.i32Const(fold.dstMask | 0);
        w.u8(OP_I32_AND);
      }
    });

    if (fold.cntRegIndex !== fold.srcRegIndex && fold.cntRegIndex !== fold.dstRegIndex) {
      emitWritePromotedOrArenaReg(w, core, cntIdx, regLocals, aliasRootLocals, () => {
        emitLocalGet(w, L.lTmpB);
        emitLocalGet(w, L.lTmpA);
        if (cntStep !== 1) {
          w.i32Const(cntStep | 0);
          w.u8(OP_I32_MUL);
        }
        w.u8(OP_I32_ADD);
        if (cntMask !== 0xffff_ffff) {
          w.i32Const(cntMask | 0);
          w.u8(OP_I32_AND);
        }
      });
    }

    emitLocalGet(w, L.lCyclesLeft);
    emitLocalGet(w, L.lTmpA);
    w.i32Const(fold.loopCycles);
    w.u8(OP_I32_MUL);
    w.u8(OP_I32_SUB);
    emitLocalSet(w, L.lCyclesLeft);

    emitAddFoldInsns(w, L, insnCount);

    w.u8(OP_END);
    w.u8(OP_END);
  }

  w.u8(OP_END);
  void layout;
}

function inlineHasWritePin(inline: NonNullable<CpuMmioProfile['inline']>): boolean {
  const { tape } = inline;
  for (let i = 0; i < tape.length; i += IR_STRIDE) {
    if (tape[i] === CpuOp.WRITE_PIN) return true;
  }
  return false;
}

function findStaticRange(
  space: CpuSpaceLayout,
  addr: number,
  width: 1 | 2 | 4 | 8,
): CpuSpaceLayout['staticRanges'][number] | undefined {
  const ranges = space.staticRanges;
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i]!;
    if (addr >= r.base && addr + width <= r.base + r.size) {
      return r;
    }
  }
  return undefined;
}

function isSupportedPureInlineOp(op: CpuOp): boolean {
  return (
    (op >= CpuOp.ADD_I32 && op <= CpuOp.GEU_I32) ||
    (op >= CpuOp.ADD_I64 && op <= CpuOp.GEU_I64) ||
    (op >= CpuOp.ADD_F32 && op <= CpuOp.GE_F32) ||
    (op >= CpuOp.ADD_F64 && op <= CpuOp.GE_F64) ||
    (op >= CpuOp.WRAP_I64_TO_I32 && op <= CpuOp.SELECT) ||
    op === CpuOp.COPY
  );
}

const inlineSupportCache = new WeakMap<
  NonNullable<CpuMmioProfile['inline']>,
  WeakMap<CpuArenaLayout, Map<string, number>>
>();

const inlineHashCache = new WeakMap<NonNullable<CpuMmioProfile['inline']>, number>();

function hashInlineMmioFragment(inline: NonNullable<CpuMmioProfile['inline']>): number {
  const cached = inlineHashCache.get(inline);
  if (cached !== undefined) return cached;
  let ih = 0x811c9dc5;
  const inlineTape = inline.tape;
  for (let i = 0; i < inlineTape.length; i++) ih = fnvMixU32(ih, inlineTape[i]!);
  for (let i = 0; i < inline.f64Pool.length; i++) {
    f64HashScratch[0] = inline.f64Pool[i]!;
    ih = fnvMixU32(fnvMixU32(ih, f64HashU32[0]!), f64HashU32[1]!);
  }
  const h = ih >>> 0;
  inlineHashCache.set(inline, h);
  return h;
}

/**
 * Filters a core's full `mmioProfiles` map down to only the validated entries that can
 * actually match an instruction in `blocks` (exact `sitePc`, exact constant address, or
 * wildcard `sitePc === undefined`). Prevents unrelated blocks from hashing or scanning
 * global MMIO profiles.
 */
function filterRelevantMmioProfiles(
  layout: CpuArenaLayout,
  blocks: readonly CpuBlock[],
  mmioProfiles: ReadonlyMap<number, CpuMmioProfile> | undefined,
): ReadonlyMap<number, CpuMmioProfile> | undefined {
  if (mmioProfiles === undefined || mmioProfiles.size === 0) return undefined;
  const dynamicSitePcs = new Set<number>();
  const constKeys = new Set<string>();
  const constVals = new Map<number, number>();

  for (let bi = 0; bi < blocks.length; bi++) {
    const block = blocks[bi]!;
    const { tape, opCount } = block;
    constVals.clear();
    let curInsnPc = block.entryPc >>> 0;
    for (let i = 0; i < opCount; i++) {
      const base = i * IR_STRIDE;
      const op = tape[base]! as CpuOp;
      if (op === CpuOp.INSN_MARK) {
        curInsnPc = tape[base + 1]! >>> 0;
      } else if (op === CpuOp.CONST_I32) {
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
        const width = unpackMemWidth(tape[base + 4]!);
        if (width === 8) continue;
        const addrCv = constVals.get(tape[base + 2]!);
        if (addrCv !== undefined) {
          const constAddr = (addrCv & space.addressMask) >>> 0;
          if (op === CpuOp.LOAD || op === CpuOp.LOAD_LINK) {
            constKeys.add(`${spaceIdx}:${constAddr}:${width}:0`);
          } else if (op === CpuOp.STORE || op === CpuOp.STORE_COND) {
            constKeys.add(`${spaceIdx}:${constAddr}:${width}:1`);
          } else {
            constKeys.add(`${spaceIdx}:${constAddr}:${width}:0`);
            constKeys.add(`${spaceIdx}:${constAddr}:${width}:1`);
          }
        } else {
          dynamicSitePcs.add(curInsnPc);
        }
      }
    }
  }

  if (dynamicSitePcs.size === 0 && constKeys.size === 0) return undefined;

  let filtered: Map<number, CpuMmioProfile> | undefined;
  for (const [k, prof] of mmioProfiles) {
    if (prof.inline === undefined || prof.width === 8) continue;
    const matchesDynamic =
      prof.sitePc === undefined ? dynamicSitePcs.size > 0 : dynamicSitePcs.has(prof.sitePc >>> 0);
    const matchesConst =
      constKeys.size > 0 &&
      constKeys.has(`${prof.spaceIndex}:${prof.addr >>> 0}:${prof.width}:${prof.isWrite ? 1 : 0}`);
    if (!matchesDynamic && !matchesConst) continue;
    if (!isSupportedInlineMmioFragment(layout, prof.inline, prof.isWrite)) continue;
    if (filtered === undefined) filtered = new Map();
    filtered.set(k, prof);
  }
  return filtered;
}

/**
 * Validates that every operation in an inline MMIO fragment is supported by
 * `emitInlineMmioFragment` without silent drops or slow-path re-entry.
 */
export function isSupportedInlineMmioFragment(
  layout: CpuArenaLayout,
  inline: NonNullable<CpuMmioProfile['inline']>,
  isWrite: boolean,
): boolean {
  let byLayout = inlineSupportCache.get(inline);
  let bySafeExec = byLayout?.get(layout);
  const bit = isWrite ? 2 : 1;
  const valBit = isWrite ? 8 : 4;
  if (bySafeExec !== undefined) {
    const flags = bySafeExec.get(activeSafeExecKey) ?? 0;
    if ((flags & bit) !== 0) return (flags & valBit) !== 0;
  }
  const ok = checkSupportedInlineMmioFragment(layout, inline, isWrite);
  if (byLayout === undefined) {
    byLayout = new WeakMap();
    inlineSupportCache.set(inline, byLayout);
  }
  if (bySafeExec === undefined) {
    bySafeExec = new Map();
    byLayout.set(layout, bySafeExec);
  }
  const prev = bySafeExec.get(activeSafeExecKey) ?? 0;
  bySafeExec.set(activeSafeExecKey, prev | bit | (ok ? valBit : 0));
  return ok;
}

function checkSupportedInlineMmioFragment(
  layout: CpuArenaLayout,
  inline: NonNullable<CpuMmioProfile['inline']>,
  isWrite: boolean,
): boolean {
  const { tape, valKinds, f64Pool } = inline;
  if (tape.length % IR_STRIDE !== 0) return false;
  if (!isWrite) {
    if (
      inline.resultValId < 0 ||
      inline.resultValId >= valKinds.length ||
      valKinds[inline.resultValId] !== VAL_KIND_I32
    ) {
      return false;
    }
  }
  const constI32Vals = new Map<number, number>();
  let ifDepth = 0;
  const opCount = Math.floor(tape.length / IR_STRIDE);
  for (let i = 0; i < opCount; i++) {
    const base = i * IR_STRIDE;
    const op = tape[base]! as CpuOp;
    const r = tape[base + 1]!;
    const a = tape[base + 2]!;
    const b = tape[base + 3]!;
    const c = tape[base + 4]!;
    switch (op) {
      case CpuOp.NOP:
      case CpuOp.CONST_I64:
      case CpuOp.CONST_F32:
      case CpuOp.READ_REG:
      case CpuOp.WRITE_REG:
      case CpuOp.READ_FLAG:
      case CpuOp.WRITE_FLAG:
      case CpuOp.NOW_PS:
        break;
      case CpuOp.CONST_I32:
        if (r !== inline.addrValId && (!isWrite || r !== inline.dataValId)) {
          constI32Vals.set(r, a | 0);
        }
        break;
      case CpuOp.CONST_F64:
        if (a < 0 || a >= f64Pool.length) return false;
        break;
      case CpuOp.COPY: {
        const cv = constI32Vals.get(a);
        if (cv !== undefined) constI32Vals.set(r, cv);
        break;
      }
      case CpuOp.IF:
        ifDepth++;
        break;
      case CpuOp.ELSE:
        if (ifDepth <= 0) return false;
        break;
      case CpuOp.END_IF:
        if (ifDepth <= 0) return false;
        ifDepth--;
        break;
      case CpuOp.READ_PIN:
        if (a < 0 || a >= layout.pins.length) return false;
        break;
      case CpuOp.WRITE_PIN:
        if (r < 0 || r >= layout.pins.length) return false;
        break;
      case CpuOp.LOAD: {
        const space = layout.spaces[b];
        if (space === undefined) return false;
        const width = unpackMemWidth(c);
        if (r < 0 || r >= valKinds.length) return false;
        if (width === 8 ? valKinds[r] !== VAL_KIND_I64 : valKinds[r] !== VAL_KIND_I32) {
          return false;
        }
        if (space.directMode) break;
        const rawConst = constI32Vals.get(a);
        if (rawConst === undefined) return false;
        const constAddr = (rawConst & space.addressMask) >>> 0;
        if (findStaticRange(space, constAddr, width) === undefined) return false;
        break;
      }
      case CpuOp.STORE: {
        const space = layout.spaces[r];
        if (space === undefined) return false;
        const width = unpackMemWidth(c);
        if (space.directMode) {
          if (!space.directWritable || space.directExecutable) return false;
          break;
        }
        const rawConst = constI32Vals.get(a);
        if (rawConst === undefined) return false;
        const constAddr = (rawConst & space.addressMask) >>> 0;
        const range = findStaticRange(space, constAddr, width);
        if (!isDirectWritableRange(range)) return false;
        break;
      }
      case CpuOp.MEM_COPY: {
        const srcSpace = layout.spaces[r & 0xff];
        const dstSpace = layout.spaces[(r >>> 8) & 0xff];
        if (srcSpace === undefined || dstSpace === undefined) return false;
        const srcOk = srcSpace.directMode || srcSpace.staticRanges.length > 0;
        const dstOk =
          isDirectWritableSpace(dstSpace) ||
          dstSpace.staticRanges.some((rng) => isDirectWritableRange(rng));
        if (!srcOk || !dstOk) return false;
        break;
      }
      default:
        if (!isSupportedPureInlineOp(op)) return false;
        break;
    }
  }
  return ifDepth === 0;
}

function findExactMmioProfile(
  layout: CpuArenaLayout,
  mmioProfiles: ReadonlyMap<number, CpuMmioProfile> | undefined,
  spaceIndex: number,
  addr: number,
  width: 1 | 2 | 4 | 8,
  isWrite: boolean,
  sitePc?: number,
): CpuMmioProfile | undefined {
  if (mmioProfiles === undefined || mmioProfiles.size === 0 || width === 8) return undefined;
  let fallback: CpuMmioProfile | undefined;
  for (const prof of mmioProfiles.values()) {
    if (
      prof.spaceIndex === spaceIndex &&
      prof.addr >>> 0 === addr >>> 0 &&
      prof.width === width &&
      prof.isWrite === isWrite &&
      prof.inline !== undefined &&
      isSupportedInlineMmioFragment(layout, prof.inline, isWrite)
    ) {
      if (sitePc !== undefined && prof.sitePc === sitePc) return prof;
      fallback ??= prof;
    }
  }
  return fallback;
}

const MAX_SITE_INLINE_OPS = 2560;
const MAX_WILDCARD_INLINE_OPS = 256;

function collectMatchingProfiles(
  layout: CpuArenaLayout,
  mmioProfiles: ReadonlyMap<number, CpuMmioProfile> | undefined,
  spaceIndex: number,
  width: 1 | 2 | 4 | 8,
  isWrite: boolean,
  sitePc?: number,
): readonly CpuMmioProfile[] {
  if (mmioProfiles === undefined || mmioProfiles.size === 0 || width === 8) return [];
  const siteMatches: CpuMmioProfile[] = [];
  const wildcardMatches: CpuMmioProfile[] = [];
  const seenAddr = new Set<number>();
  let totalOps = 0;

  for (const prof of mmioProfiles.values()) {
    if (
      prof.spaceIndex !== spaceIndex ||
      prof.width !== width ||
      prof.isWrite !== isWrite ||
      prof.inline === undefined
    ) {
      continue;
    }
    const isExactSite = sitePc !== undefined && prof.sitePc !== undefined && prof.sitePc === sitePc;
    const isWildcard = prof.sitePc === undefined;
    // Never inline a profile recorded at some other instruction PC into an unrelated dynamic site!
    if (!isExactSite && !isWildcard) continue;
    if (!isSupportedInlineMmioFragment(layout, prof.inline, isWrite)) continue;

    if (isExactSite) {
      const uAddr = prof.addr >>> 0;
      if (seenAddr.has(uAddr)) continue;
      const ops = Math.floor(prof.inline.tape.length / IR_STRIDE);
      if (siteMatches.length > 0 && totalOps + ops > MAX_SITE_INLINE_OPS) continue;
      seenAddr.add(uAddr);
      siteMatches.push(prof);
      totalOps += ops;
      if (siteMatches.length >= 4) return siteMatches;
    } else {
      wildcardMatches.push(prof);
    }
  }

  for (const prof of wildcardMatches) {
    if (siteMatches.length >= 4) break;
    const uAddr = prof.addr >>> 0;
    if (seenAddr.has(uAddr)) continue;
    const ops = Math.floor(prof.inline!.tape.length / IR_STRIDE);
    if (siteMatches.length > 0 && totalOps + ops > MAX_WILDCARD_INLINE_OPS) continue;
    seenAddr.add(uAddr);
    siteMatches.push(prof);
    totalOps += ops;
  }
  return siteMatches;
}

interface InlineMmioHelperMode {
  readonly pinCycleOffLocal: number;
  readonly remCyclesLocal: number;
}

function scanInlineMmioMeta(inline: NonNullable<CpuMmioProfile['inline']>): {
  readonly usesRegsOrFlags: boolean;
  readonly hasWritePin: boolean;
} {
  const { tape } = inline;
  const opCount = Math.floor(tape.length / IR_STRIDE);
  let usesRegsOrFlags = false;
  let hasWritePin = false;
  for (let i = 0; i < opCount; i++) {
    const op = tape[i * IR_STRIDE]! as CpuOp;
    if (
      op === CpuOp.READ_REG ||
      op === CpuOp.WRITE_REG ||
      op === CpuOp.READ_FLAG ||
      op === CpuOp.WRITE_FLAG
    ) {
      usesRegsOrFlags = true;
    } else if (op === CpuOp.WRITE_PIN) {
      hasWritePin = true;
    }
  }
  return { usesRegsOrFlags, hasWritePin };
}

function emitInlineMmioFragmentBody(
  w: ByteWriter,
  layout: CpuArenaLayout,
  core: CpuCoreLayout,
  inline: NonNullable<CpuMmioProfile['inline']>,
  emitAddr: () => void,
  emitData: (() => void) | undefined,
  cycleOff: number,
  insnCycles: number,
  blockTotalCycles: number,
  imports: ImportSlots,
  L: ScratchLocals,
  alloc: LocalAllocator,
  mmioPool: LocalPool,
  regLocals: ReadonlyMap<number, number>,
  aliasRootLocals: ReadonlyMap<number, number>,
  flagLocals: ReadonlyMap<number, number>,
  helperMode?: InlineMmioHelperMode,
): void {
  const { tape, f64Pool } = inline;
  const opCount = Math.floor(tape.length / IR_STRIDE);
  // Pre-collect SSA CONST_I32 values so we fold them directly as i32.const without allocating locals.
  const constI32Vals = new Map<number, number>();
  for (let i = 0; i < opCount; i++) {
    const base = i * IR_STRIDE;
    const op = tape[base]! as CpuOp;
    if (op === CpuOp.CONST_I32) {
      const r = tape[base + 1]!;
      if (r !== inline.addrValId && (emitData === undefined || r !== inline.dataValId)) {
        constI32Vals.set(r, tape[base + 2]! | 0);
      }
    } else if (op === CpuOp.COPY) {
      const cv = constI32Vals.get(tape[base + 2]!);
      if (cv !== undefined) {
        const r = tape[base + 1]!;
        if (r !== inline.addrValId && (emitData === undefined || r !== inline.dataValId)) {
          constI32Vals.set(r, cv);
        }
      }
    }
  }

  const fMap = new Array<number>(inline.valKinds.length).fill(-1);
  let n32 = 0;
  let n64 = 0;
  let nf32 = 0;
  let nf64 = 0;
  for (let i = 0; i < inline.valKinds.length; i++) {
    if (constI32Vals.has(i)) continue;
    const k = inline.valKinds[i]!;
    if (k === VAL_KIND_I32) {
      if (n32 >= mmioPool.i32.length) mmioPool.i32.push(alloc.alloc(VAL_I32));
      fMap[i] = mmioPool.i32[n32++]!;
    } else if (k === VAL_KIND_I64) {
      if (n64 >= mmioPool.i64.length) mmioPool.i64.push(alloc.alloc(VAL_I64));
      fMap[i] = mmioPool.i64[n64++]!;
    } else if (k === VAL_KIND_F32) {
      if (nf32 >= mmioPool.f32.length) mmioPool.f32.push(alloc.alloc(VAL_F32));
      fMap[i] = mmioPool.f32[nf32++]!;
    } else {
      if (nf64 >= mmioPool.f64.length) mmioPool.f64.push(alloc.alloc(VAL_F64));
      fMap[i] = mmioPool.f64[nf64++]!;
    }
  }
  const emitFragValGet = (id: number) => {
    const cv = constI32Vals.get(id);
    if (cv !== undefined) {
      w.i32Const(cv);
    } else {
      emitLocalGet(w, fMap[id]!);
    }
  };
  if (inline.addrValId >= 0) {
    emitAddr();
    emitLocalSet(w, fMap[inline.addrValId]!);
  }
  if (emitData !== undefined && inline.dataValId >= 0) {
    emitData();
    emitLocalSet(w, fMap[inline.dataValId]!);
  }
  let touchedTmpAddr = false;
  for (let i = 0; i < opCount; i++) {
    const base = i * IR_STRIDE;
    const op = tape[base]! as CpuOp;
    const r = tape[base + 1]!;
    const a = tape[base + 2]!;
    const b = tape[base + 3]!;
    const c = tape[base + 4]!;
    switch (op) {
      case CpuOp.NOP:
        break;
      case CpuOp.CONST_I32:
        // Constant folded into emitFragValGet; addrValId/dataValId already populated from arguments.
        break;
      case CpuOp.CONST_I64:
        w.i64Const((BigInt(b) << 32n) | BigInt(a >>> 0));
        emitLocalSet(w, fMap[r]!);
        break;
      case CpuOp.CONST_F32:
        w.i32Const(a);
        w.u8(OP_F32_REINTERPRET_I32);
        emitLocalSet(w, fMap[r]!);
        break;
      case CpuOp.CONST_F64:
        w.f64Const(f64Pool[a]!);
        emitLocalSet(w, fMap[r]!);
        break;
      case CpuOp.READ_REG: {
        emitReadPromotedOrArenaReg(w, core, a, regLocals, aliasRootLocals);
        emitLocalSet(w, fMap[r]!);
        break;
      }
      case CpuOp.WRITE_REG: {
        emitWritePromotedOrArenaReg(w, core, r, regLocals, aliasRootLocals, () =>
          emitFragValGet(a),
        );
        break;
      }
      case CpuOp.READ_FLAG: {
        const loc = flagLocals.get(a);
        if (loc !== undefined) {
          emitLocalGet(w, loc);
        } else {
          w.i32Const(0);
          w.i32Load8U(core.flags[a]!.byteOffset);
        }
        emitLocalSet(w, fMap[r]!);
        break;
      }
      case CpuOp.WRITE_FLAG: {
        const loc = flagLocals.get(r);
        if (loc !== undefined) {
          emitFragValGet(a);
          w.i32Const(1);
          w.u8(OP_I32_AND);
          emitLocalSet(w, loc);
        } else {
          w.i32Const(0);
          emitFragValGet(a);
          w.i32Const(1);
          w.u8(OP_I32_AND);
          w.i32Store8(core.flags[r]!.byteOffset);
        }
        break;
      }
      case CpuOp.COPY: {
        if (!constI32Vals.has(r)) {
          emitFragValGet(a);
          emitLocalSet(w, fMap[r]!);
        }
        break;
      }
      case CpuOp.IF:
        emitFragValGet(a);
        w.u8(OP_IF);
        w.u8(BLOCK_VOID);
        break;
      case CpuOp.ELSE:
        w.u8(OP_ELSE);
        break;
      case CpuOp.END_IF:
        w.u8(OP_END);
        break;
      case CpuOp.READ_PIN: {
        const pin = layout.pins[a]!;
        w.i32Const(0);
        w.i32Load(pin.arenaOffset + PIN_CONNECTED_AND_LEVEL_OFF);
        w.i32Const(3);
        w.u8(OP_I32_AND);
        emitLocalTee(w, L.lTmpA);
        w.i32Const(2);
        w.u8(OP_I32_LT_U);
        w.u8(OP_IF);
        w.u8(VAL_I32);
        emitLocalGet(w, L.lTmpA);
        w.u8(OP_ELSE);
        w.i32Const(-1);
        w.u8(OP_END);
        emitLocalSet(w, fMap[r]!);
        break;
      }
      case CpuOp.WRITE_PIN: {
        const pin = layout.pins[r]!;
        const resOhms = b >= 0 && b < inline.f64Pool.length ? inline.f64Pool[b]! : 25;
        const resCode =
          Math.min(0x3fff_ffff, Math.max(1, Math.round(resOhms * 1000))) & 0x3fff_ffff;
        const constLvl = constI32Vals.get(a);
        if (constLvl !== undefined) {
          const normLvl = constLvl < 0 ? -1 : constLvl !== 0 ? 1 : 0;
          const driveCode = normLvl < 0 ? -1 : (normLvl << 30) | resCode;
          w.i32Const(0);
          w.i32Load(pin.arenaOffset + PIN_DRIVE_CODE_OFF);
          w.i32Const(driveCode);
          w.u8(OP_I32_NE);
          w.u8(OP_IF);
          w.u8(BLOCK_VOID);
          w.i32Const(0);
          w.i32Const(driveCode);
          w.i32Store(pin.arenaOffset + PIN_DRIVE_CODE_OFF);
          w.i32Const(0);
          w.i32Load(pin.arenaOffset + PIN_CONNECTED_AND_LEVEL_OFF);
          w.i32Const(0x8000_0000 | 0);
          w.u8(OP_I32_AND);
          w.u8(OP_IF);
          w.u8(BLOCK_VOID);
          w.i32Const(pin.index);
          w.i32Const(normLvl);
          w.i32Const(resCode);
          if (helperMode !== undefined) emitLocalGet(w, helperMode.pinCycleOffLocal);
          else w.i32Const(cycleOff + insnCycles);
          w.u8(OP_CALL);
          w.u32(imports.writePin);
          w.i32Const(1);
          emitLocalSet(w, L.lPinExit);
          w.u8(OP_ELSE);
          w.i32Const(0);
          w.i32Const(1);
          w.i32Store(core.ccbOffset + CCB_DEFERRED_PIN_DIRTY_OFF);
          w.u8(OP_END);
          w.u8(OP_END);
          break;
        }
        emitFragValGet(a);
        w.i32Const(0);
        w.u8(OP_I32_LT_S);
        w.u8(OP_IF);
        w.u8(VAL_I32);
        w.i32Const(-1);
        w.u8(OP_ELSE);
        emitFragValGet(a);
        w.i32Const(0);
        w.u8(OP_I32_NE);
        w.u8(OP_END);
        emitLocalSet(w, L.lTmpA);

        emitLocalGet(w, L.lTmpA);
        w.i32Const(0);
        w.u8(OP_I32_LT_S);
        w.u8(OP_IF);
        w.u8(VAL_I32);
        w.i32Const(-1);
        w.u8(OP_ELSE);
        emitLocalGet(w, L.lTmpA);
        w.i32Const(30);
        w.u8(OP_I32_SHL);
        w.i32Const(resCode);
        w.u8(OP_I32_OR);
        w.u8(OP_END);
        emitLocalSet(w, L.lTmpB);

        w.i32Const(0);
        w.i32Load(pin.arenaOffset + PIN_DRIVE_CODE_OFF);
        emitLocalGet(w, L.lTmpB);
        w.u8(OP_I32_NE);
        w.u8(OP_IF);
        w.u8(BLOCK_VOID);
        w.i32Const(0);
        emitLocalGet(w, L.lTmpB);
        w.i32Store(pin.arenaOffset + PIN_DRIVE_CODE_OFF);
        w.i32Const(0);
        w.i32Load(pin.arenaOffset + PIN_CONNECTED_AND_LEVEL_OFF);
        w.i32Const(0x8000_0000 | 0);
        w.u8(OP_I32_AND);
        w.u8(OP_IF);
        w.u8(BLOCK_VOID);
        w.i32Const(pin.index);
        emitLocalGet(w, L.lTmpA);
        w.i32Const(resCode);
        if (helperMode !== undefined) emitLocalGet(w, helperMode.pinCycleOffLocal);
        else w.i32Const(cycleOff + insnCycles);
        w.u8(OP_CALL);
        w.u32(imports.writePin);
        w.i32Const(1);
        emitLocalSet(w, L.lPinExit);
        w.u8(OP_ELSE);
        w.i32Const(0);
        w.i32Const(1);
        w.i32Store(core.ccbOffset + CCB_DEFERRED_PIN_DIRTY_OFF);
        w.u8(OP_END);
        w.u8(OP_END);
        break;
      }
      case CpuOp.LOAD: {
        const space = layout.spaces[b]!;
        const width = unpackMemWidth(c);
        const signed = unpackMemSigned(c);
        const bigEndian = unpackMemBigEndian(c);
        const rawConst = constI32Vals.get(a);
        const constAddr = rawConst !== undefined ? (rawConst & space.addressMask) >>> 0 : undefined;
        if (space.directMode) {
          if (constAddr !== undefined) {
            emitRamLoad(
              w,
              width,
              signed,
              bigEndian,
              () => w.i32Const(0),
              space.directArenaBase + constAddr,
              L,
            );
          } else {
            emitRamLoad(
              w,
              width,
              signed,
              bigEndian,
              () => {
                emitFragValGet(a);
                if (space.addressMask !== 0xffff_ffff) {
                  w.i32Const(space.addressMask | 0);
                  w.u8(OP_I32_AND);
                }
              },
              space.directArenaBase,
              L,
            );
          }
          emitLocalSet(w, fMap[r]!);
          break;
        }
        const range =
          constAddr !== undefined ? findStaticRange(space, constAddr, width) : undefined;
        if (range === undefined) {
          throw new Error(`Unsupported inline MMIO LOAD in space "${space.name}"`);
        }
        emitRamLoad(
          w,
          width,
          signed,
          bigEndian,
          () => w.i32Const(0),
          range.arenaOffset + (constAddr! - range.base),
          L,
        );
        emitLocalSet(w, fMap[r]!);
        break;
      }
      case CpuOp.STORE: {
        const space = layout.spaces[r]!;
        const width = unpackMemWidth(c);
        const bigEndian = unpackMemBigEndian(c);
        const rawConst = constI32Vals.get(a);
        const constAddr = rawConst !== undefined ? (rawConst & space.addressMask) >>> 0 : undefined;
        if (space.directMode && space.directWritable && !space.directExecutable) {
          if (constAddr !== undefined) {
            emitRamStore(
              w,
              width,
              bigEndian,
              () => w.i32Const(0),
              () => emitFragValGet(b),
              space.directArenaBase + constAddr,
              L,
            );
            if (layout.cores.length > 1) {
              w.i32Const(constAddr | 0);
              emitLocalSet(w, L.lTmpAddr);
              emitPeerReservationInvalidation(w, layout, core, space.index, L);
              touchedTmpAddr = true;
            }
          } else {
            emitFragValGet(a);
            if (space.addressMask !== 0xffff_ffff) {
              w.i32Const(space.addressMask | 0);
              w.u8(OP_I32_AND);
            }
            emitLocalSet(w, L.lTmpAddr);
            touchedTmpAddr = true;
            emitRamStore(
              w,
              width,
              bigEndian,
              () => emitLocalGet(w, L.lTmpAddr),
              () => emitFragValGet(b),
              space.directArenaBase,
              L,
            );
            emitPeerReservationInvalidation(w, layout, core, space.index, L);
          }
          break;
        }
        const range =
          constAddr !== undefined ? findStaticRange(space, constAddr, width) : undefined;
        if (!isDirectWritableRange(range)) {
          throw new Error(`Unsupported inline MMIO STORE in space "${space.name}"`);
        }
        emitRamStore(
          w,
          width,
          bigEndian,
          () => w.i32Const(0),
          () => emitFragValGet(b),
          range!.arenaOffset + (constAddr! - range!.base),
          L,
        );
        if (layout.cores.length > 1) {
          w.i32Const(constAddr! | 0);
          emitLocalSet(w, L.lTmpAddr);
          emitPeerReservationInvalidation(w, layout, core, space.index, L);
          touchedTmpAddr = true;
        }
        break;
      }
      case CpuOp.MEM_COPY: {
        const srcSpace = layout.spaces[r & 0xff]!;
        const dstSpace = layout.spaces[(r >>> 8) & 0xff]!;
        emitCpuMemCopy(
          w,
          layout,
          core,
          dstSpace,
          srcSpace,
          () => emitFragValGet(a),
          () => emitFragValGet(b),
          () => emitFragValGet(c),
          imports,
          L,
          alloc,
        );
        touchedTmpAddr = true;
        break;
      }
      case CpuOp.NOW_PS: {
        const ccb = core.ccbOffset;
        w.i32Const(0);
        w.i64Load(ccb + CCB_BURST_END_PS_OFF);
        if (helperMode !== undefined) {
          emitLocalGet(w, helperMode.remCyclesLocal);
          if (a !== 0) {
            w.i32Const(a | 0);
            w.u8(OP_I32_SUB);
          }
        } else {
          emitLocalGet(w, L.lCyclesLeft);
          w.i32Const(blockTotalCycles - (cycleOff + a));
          w.u8(OP_I32_ADD);
        }
        w.u8(OP_I64_EXTEND_I32_S);
        w.i32Const(0);
        w.i32Load(ccb + CCB_CYCLE_PS_OFF);
        w.u8(OP_I64_EXTEND_I32_U);
        w.u8(OP_I64_MUL);
        w.u8(OP_I64_SUB);
        emitLocalSet(w, fMap[r]!);
        break;
      }
      default:
        if (!isSupportedPureInlineOp(op)) {
          throw new Error(`Unsupported CpuOp (${op}) in inline MMIO fragment`);
        }
        emitPureCpuOp(w, op, r, a, b, c, emitFragValGet, fMap[r]!, L);
        break;
    }
  }
  if (helperMode === undefined && touchedTmpAddr && inline.addrValId >= 0) {
    emitLocalGet(w, fMap[inline.addrValId]!);
    emitLocalSet(w, L.lTmpAddr);
  }
  if (emitData === undefined && inline.resultValId >= 0) {
    emitFragValGet(inline.resultValId);
  }
}

const OUTLINE_MMIO_MIN_OPS = 24;

function emitInlineMmioFragment(
  w: ByteWriter,
  layout: CpuArenaLayout,
  core: CpuCoreLayout,
  inline: NonNullable<CpuMmioProfile['inline']>,
  emitAddr: () => void,
  emitData: (() => void) | undefined,
  cycleOff: number,
  insnCycles: number,
  blockTotalCycles: number,
  imports: ImportSlots,
  L: ScratchLocals,
  alloc: LocalAllocator,
  mmioPool: LocalPool,
  regLocals: ReadonlyMap<number, number>,
  aliasRootLocals: ReadonlyMap<number, number>,
  flagLocals: ReadonlyMap<number, number>,
): void {
  const helpers = L.mmioHelpers;
  const opCount = Math.floor(inline.tape.length / IR_STRIDE);
  if (helpers !== undefined && opCount >= OUTLINE_MMIO_MIN_OPS) {
    const isWrite = emitData !== undefined;
    const meta = scanInlineMmioMeta(inline);
    if (!meta.usesRegsOrFlags && (isWrite || !meta.hasWritePin)) {
      const hKey = `${isWrite ? 'W' : 'R'}:${inline.tape.length}:${hashInlineMmioFragment(inline).toString(16)}:${inline.addrValId}:${inline.dataValId}:${inline.resultValId}`;
      let fnIdx = helpers.funcs.get(hKey);
      if (fnIdx === undefined) {
        const hw = new ByteWriter(512);
        const hParamCount = isWrite ? 4 : 2;
        const hAlloc = createLocalAllocator(hParamCount);
        const hPinExit = hAlloc.alloc(VAL_I32);
        const hTmpA = hAlloc.alloc(VAL_I32);
        const hTmpB = hAlloc.alloc(VAL_I32);
        const hTmpAddr = hAlloc.alloc(VAL_I32);
        const hTmpI64 = hAlloc.alloc(VAL_I64);
        const hTmpI64B = hAlloc.alloc(VAL_I64);
        const hL: ScratchLocals = {
          lCyclesLeft: -1,
          lInsnCount: -1,
          lNextPc: -1,
          lExitReason: -1,
          lBlockIdx: -1,
          lPinExit: hPinExit,
          lTmpA: hTmpA,
          lTmpB: hTmpB,
          lTmpAddr: hTmpAddr,
          lTmpTlb: -1,
          lTmpI64: hTmpI64,
          lTmpI64B: hTmpI64B,
          lPollDirty: -1,
        };
        const hPool: LocalPool = { i32: [], i64: [], f32: [], f64: [] };
        if (isWrite) {
          hw.i32Const(0);
          emitLocalSet(hw, hPinExit);
        }
        emitInlineMmioFragmentBody(
          hw,
          layout,
          core,
          inline,
          () => emitLocalGet(hw, 0),
          isWrite ? () => emitLocalGet(hw, 1) : undefined,
          0,
          0,
          0,
          imports,
          hL,
          hAlloc,
          hPool,
          regLocals,
          aliasRootLocals,
          flagLocals,
          isWrite
            ? { pinCycleOffLocal: 2, remCyclesLocal: 3 }
            : { pinCycleOffLocal: -1, remCyclesLocal: 1 },
        );
        if (isWrite) {
          emitLocalGet(hw, hPinExit);
        }
        fnIdx = helpers.mod.addFunction(
          isWrite ? [VAL_I32, VAL_I32, VAL_I32, VAL_I32] : [VAL_I32, VAL_I32],
          [VAL_I32],
          hAlloc.locals,
          hw,
        );
        helpers.funcs.set(hKey, fnIdx);
        helpers.emittedBytes += hw.length;
      }

      if (isWrite) {
        emitAddr();
        emitData();
        w.i32Const(cycleOff + insnCycles);
        emitLocalGet(w, L.lCyclesLeft);
        if (blockTotalCycles - cycleOff !== 0) {
          w.i32Const(blockTotalCycles - cycleOff);
          w.u8(OP_I32_ADD);
        }
        w.u8(OP_CALL);
        w.u32(fnIdx);
        if (L.lPinExit >= 0) {
          w.u8(OP_IF);
          w.u8(BLOCK_VOID);
          w.i32Const(1);
          emitLocalSet(w, L.lPinExit);
          w.u8(OP_END);
        } else {
          w.u8(OP_DROP);
        }
      } else {
        emitAddr();
        emitLocalGet(w, L.lCyclesLeft);
        if (blockTotalCycles - cycleOff !== 0) {
          w.i32Const(blockTotalCycles - cycleOff);
          w.u8(OP_I32_ADD);
        }
        w.u8(OP_CALL);
        w.u32(fnIdx);
      }
      return;
    }
  }

  emitInlineMmioFragmentBody(
    w,
    layout,
    core,
    inline,
    emitAddr,
    emitData,
    cycleOff,
    insnCycles,
    blockTotalCycles,
    imports,
    L,
    alloc,
    mmioPool,
    regLocals,
    aliasRootLocals,
    flagLocals,
  );
}

function emitRamLoad(
  w: ByteWriter,
  width: 1 | 2 | 4 | 8,
  signed: boolean,
  bigEndian: boolean,
  arenaOffExpr: () => void,
  staticOffset: number,
  L: ScratchLocals,
): void {
  arenaOffExpr();
  if (width === 1) {
    if (signed) w.i32Load8S(staticOffset);
    else w.i32Load8U(staticOffset);
  } else if (width === 2) {
    if (bigEndian) {
      w.i32Load16U(staticOffset);
      emitLocalTee(w, L.lTmpA);
      w.i32Const(8);
      w.u8(OP_I32_SHR_U);
      emitLocalGet(w, L.lTmpA);
      w.i32Const(0xff);
      w.u8(OP_I32_AND);
      w.i32Const(8);
      w.u8(OP_I32_SHL);
      w.u8(OP_I32_OR);
      if (signed) w.u8(OP_I32_EXTEND16_S);
    } else if (signed) {
      w.i32Load16S(staticOffset);
    } else {
      w.i32Load16U(staticOffset);
    }
  } else if (width === 4) {
    w.i32Load(staticOffset);
    if (bigEndian) emitSwap32(w, L);
  } else {
    w.i64Load(staticOffset);
    if (bigEndian) emitSwap64(w, L);
  }
}

function emitSpaceLoad(
  w: ByteWriter,
  layout: CpuArenaLayout,
  core: CpuCoreLayout,
  space: CpuSpaceLayout,
  width: 1 | 2 | 4 | 8,
  signed: boolean,
  bigEndian: boolean,
  emitAddr: () => void,
  dstLoc: number,
  cycleOff: number,
  insnCycles: number,
  blockTotalCycles: number,
  imports: ImportSlots,
  L: ScratchLocals,
  alloc: LocalAllocator,
  mmioPool: LocalPool,
  regLocals: ReadonlyMap<number, number>,
  aliasRootLocals: ReadonlyMap<number, number>,
  flagLocals: ReadonlyMap<number, number>,
  mmioProfiles?: ReadonlyMap<number, CpuMmioProfile>,
  constAddr?: number,
  sitePc?: number,
): void {
  const emitDirectRamLoad = (arenaOffExpr: () => void, staticOffset = 0) =>
    emitRamLoad(w, width, signed, bigEndian, arenaOffExpr, staticOffset, L);

  const emitSlowRead = () => {
    if (L.lPollDirty >= 0) {
      w.i32Const(1);
      emitLocalSet(w, L.lPollDirty);
    }
    L.spillAbiRegs?.();
    L.spillHostCycles?.(blockTotalCycles);
    w.i32Const(space.index);
    emitLocalGet(w, L.lTmpAddr);
    if (width === 8) {
      w.i32Const(cycleOff);
      w.i32Const(sitePc !== undefined ? sitePc | 0 : -1);
      w.u8(OP_CALL);
      w.u32(imports.mmioRead64);
    } else {
      w.i32Const(width);
      w.i32Const(signed ? 1 : 0);
      w.i32Const(cycleOff);
      w.i32Const(sitePc !== undefined ? sitePc | 0 : -1);
      w.u8(OP_CALL);
      w.u32(imports.mmioRead32);
    }
    L.reloadAbiRegs?.();
  };

  if (constAddr !== undefined) {
    if (space.directMode) {
      emitDirectRamLoad(() => w.i32Const(0), space.directArenaBase + constAddr);
      emitResultSet(w, dstLoc);
      return;
    }
    const range = findStaticRange(space, constAddr, width);
    if (range !== undefined) {
      emitDirectRamLoad(() => w.i32Const(0), range.arenaOffset + (constAddr - range.base));
      emitResultSet(w, dstLoc);
      return;
    }
    w.i32Const(constAddr | 0);
    emitLocalSet(w, L.lTmpAddr);
    const exactProf = findExactMmioProfile(
      layout,
      mmioProfiles,
      space.index,
      constAddr,
      width,
      false,
      sitePc,
    );
    if (exactProf !== undefined && width !== 8) {
      emitInlineMmioFragment(
        w,
        layout,
        core,
        exactProf.inline!,
        () => emitLocalGet(w, L.lTmpAddr),
        undefined,
        cycleOff,
        insnCycles,
        blockTotalCycles,
        imports,
        L,
        alloc,
        mmioPool,
        regLocals,
        aliasRootLocals,
        flagLocals,
      );
      if (width === 1) {
        if (signed) {
          w.u8(OP_I32_EXTEND8_S);
        } else {
          w.i32Const(0xff);
          w.u8(OP_I32_AND);
        }
      } else if (width === 2) {
        if (signed) {
          w.u8(OP_I32_EXTEND16_S);
        } else {
          w.i32Const(0xffff);
          w.u8(OP_I32_AND);
        }
      }
      emitResultSet(w, dstLoc);
      return;
    }
    // Compile-time Soft-TLB slot lookup for manually mapped / dynamically mapped pages
    const staticTlbOff =
      space.tlbOffset + (((constAddr >>> space.pageBits) & (space.tlbEntries - 1)) << 4);
    const tagCheckMask = ~(space.pageSize - 1) | (width - 1) | 0;
    w.i32Const(0);
    w.i32Load(staticTlbOff + TLB_READ_TAG_OFF);
    w.i32Const((constAddr & tagCheckMask) | 0);
    w.u8(OP_I32_EQ);
    w.u8(OP_IF);
    w.u8(width === 8 ? VAL_I64 : VAL_I32);
    emitDirectRamLoad(() => {
      w.i32Const(constAddr | 0);
      w.i32Const(0);
      w.i32Load(staticTlbOff + TLB_ARENA_DELTA_OFF);
      w.u8(OP_I32_ADD);
    });
    w.u8(OP_ELSE);
    emitSlowRead();
    w.u8(OP_END);
    emitResultSet(w, dstLoc);
    return;
  }

  emitAddr();
  if (space.addressMask !== 0xffff_ffff) {
    w.i32Const(space.addressMask | 0);
    w.u8(OP_I32_AND);
  }
  emitLocalSet(w, L.lTmpAddr);

  if (space.directMode) {
    emitDirectRamLoad(() => emitLocalGet(w, L.lTmpAddr), space.directArenaBase);
    emitResultSet(w, dstLoc);
    return;
  }

  // Embedded Linear-Memory Soft-TLB fast path: 2-op byte-offset hash + static tlbOffset memArg
  emitLocalGet(w, L.lTmpAddr);
  w.i32Const(space.pageBits - 4);
  w.u8(OP_I32_SHR_U);
  w.i32Const(((space.tlbEntries - 1) << 4) | 0);
  w.u8(OP_I32_AND);
  emitLocalTee(w, L.lTmpTlb);
  w.i32Load(space.tlbOffset + TLB_READ_TAG_OFF);

  emitLocalGet(w, L.lTmpAddr);
  const tagCheckMask = ~(space.pageSize - 1) | (width - 1) | 0;
  w.i32Const(tagCheckMask);
  w.u8(OP_I32_AND);
  w.u8(OP_I32_EQ);

  w.u8(OP_IF);
  w.u8(width === 8 ? VAL_I64 : VAL_I32);
  emitDirectRamLoad(() => {
    emitLocalGet(w, L.lTmpAddr);
    emitLocalGet(w, L.lTmpTlb);
    w.i32Load(space.tlbOffset + TLB_ARENA_DELTA_OFF);
    w.u8(OP_I32_ADD);
  });
  w.u8(OP_ELSE);

  const icMatches = collectMatchingProfiles(
    layout,
    mmioProfiles,
    space.index,
    width,
    false,
    sitePc,
  );
  if (icMatches.length > 0 && width !== 8) {
    for (const prof of icMatches) {
      emitLocalGet(w, L.lTmpAddr);
      w.i32Const(prof.addr | 0);
      w.u8(OP_I32_EQ);
      w.u8(OP_IF);
      w.u8(VAL_I32);
      emitInlineMmioFragment(
        w,
        layout,
        core,
        prof.inline!,
        () => emitLocalGet(w, L.lTmpAddr),
        undefined,
        cycleOff,
        insnCycles,
        blockTotalCycles,
        imports,
        L,
        alloc,
        mmioPool,
        regLocals,
        aliasRootLocals,
        flagLocals,
      );
      if (width === 1) {
        if (signed) {
          w.u8(OP_I32_EXTEND8_S);
        } else {
          w.i32Const(0xff);
          w.u8(OP_I32_AND);
        }
      } else if (width === 2) {
        if (signed) {
          w.u8(OP_I32_EXTEND16_S);
        } else {
          w.i32Const(0xffff);
          w.u8(OP_I32_AND);
        }
      }
      w.u8(OP_ELSE);
    }
    emitSlowRead();
    for (let k = 0; k < icMatches.length; k++) w.u8(OP_END);
  } else {
    emitSlowRead();
  }

  w.u8(OP_END);
  emitResultSet(w, dstLoc);
}

function emitCpuMemCopy(
  w: ByteWriter,
  layout: CpuArenaLayout,
  core: CpuCoreLayout,
  dstSpace: CpuSpaceLayout,
  srcSpace: CpuSpaceLayout,
  emitDstAddr: () => void,
  emitSrcAddr: () => void,
  emitLen: () => void,
  imports: ImportSlots,
  L: ScratchLocals,
  alloc: LocalAllocator,
): void {
  const lSrcOff = alloc.alloc(VAL_I32);

  emitLen();
  emitLocalTee(w, L.lTmpB);
  w.i32Const(0);
  w.u8(OP_I32_GT_U);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);

  // dstAddr -> L.lTmpAddr
  emitDstAddr();
  if (dstSpace.addressMask !== 0xffff_ffff) {
    w.i32Const(dstSpace.addressMask | 0);
    w.u8(OP_I32_AND);
  }
  emitLocalSet(w, L.lTmpAddr);

  // srcAddr -> L.lTmpA
  emitSrcAddr();
  if (srcSpace.addressMask !== 0xffff_ffff) {
    w.i32Const(srcSpace.addressMask | 0);
    w.u8(OP_I32_AND);
  }
  emitLocalSet(w, L.lTmpA);

  const emitResolveSpaceOff = (
    sp: CpuSpaceLayout,
    addrLoc: number,
    outLoc: number,
    needWrite: boolean,
  ): void => {
    w.i32Const(-1);
    emitLocalSet(w, outLoc);
    if (sp.directMode) {
      if (!needWrite || (sp.directWritable && !sp.directExecutable)) {
        const lim = (sp.directSize ?? sp.addressMask + 1) >>> 0;
        if (lim > 0) {
          // addr <=_u lim && len <=_u (lim - addr)
          emitLocalGet(w, addrLoc);
          w.i32Const(lim | 0);
          w.u8(OP_I32_LE_U);
          w.u8(OP_IF);
          w.u8(BLOCK_VOID);
          emitLocalGet(w, L.lTmpB);
          w.i32Const(lim | 0);
          emitLocalGet(w, addrLoc);
          w.u8(OP_I32_SUB);
          w.u8(OP_I32_LE_U);
          w.u8(OP_IF);
          w.u8(BLOCK_VOID);
          emitLocalGet(w, addrLoc);
          w.i32Const(sp.directArenaBase | 0);
          w.u8(OP_I32_ADD);
          emitLocalSet(w, outLoc);
          w.u8(OP_END);
          w.u8(OP_END);
        }
      }
      return;
    }
    for (const rng of sp.staticRanges) {
      if (needWrite && !isDirectWritableRange(rng)) continue;
      if (rng.size === 0) continue;
      emitLocalGet(w, outLoc);
      w.i32Const(0);
      w.u8(OP_I32_LT_S);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);
      // addr >=_u rng.base && (addr - rng.base) <=_u rng.size && len <=_u (rng.size - (addr - rng.base))
      emitLocalGet(w, addrLoc);
      w.i32Const(rng.base | 0);
      w.u8(OP_I32_GE_U);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);
      emitLocalGet(w, addrLoc);
      w.i32Const(rng.base | 0);
      w.u8(OP_I32_SUB);
      w.i32Const(rng.size | 0);
      w.u8(OP_I32_LE_U);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);
      emitLocalGet(w, L.lTmpB);
      w.i32Const(rng.size | 0);
      emitLocalGet(w, addrLoc);
      w.i32Const(rng.base | 0);
      w.u8(OP_I32_SUB);
      w.u8(OP_I32_SUB);
      w.u8(OP_I32_LE_U);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);
      emitLocalGet(w, addrLoc);
      w.i32Const((rng.arenaOffset - rng.base) | 0);
      w.u8(OP_I32_ADD);
      emitLocalSet(w, outLoc);
      w.u8(OP_END);
      w.u8(OP_END);
      w.u8(OP_END);
      w.u8(OP_END);
    }
  };

  // Resolve dstArenaOff -> L.lTmpTlb, srcArenaOff -> lSrcOff
  emitResolveSpaceOff(dstSpace, L.lTmpAddr, L.lTmpTlb, true);
  emitResolveSpaceOff(srcSpace, L.lTmpA, lSrcOff, false);

  emitLocalGet(w, L.lTmpTlb);
  w.i32Const(0);
  w.u8(OP_I32_GE_S);
  emitLocalGet(w, lSrcOff);
  w.i32Const(0);
  w.u8(OP_I32_GE_S);
  w.u8(OP_I32_AND);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  // Zero-exit native Wasm `memory.copy(dstOff, srcOff, len)`!
  emitLocalGet(w, L.lTmpTlb);
  emitLocalGet(w, lSrcOff);
  emitLocalGet(w, L.lTmpB);
  w.u8(OP_FC_PREFIX);
  w.u32(OP_MEMORY_COPY);
  w.u8(0);
  w.u8(0);
  // Invalidate any overlapping peer LL/SC reservation in multi-core mode
  if (layout.cores.length > 1) {
    for (const peer of layout.cores) {
      if (peer.index === core.index) continue;
      w.i32Const(0);
      w.i32Load(peer.ccbOffset + CCB_EXCL_VALID_OFF);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);
      w.i32Const(0);
      w.i32Load(peer.ccbOffset + CCB_EXCL_ADDR_OFF + 4);
      w.i32Const(dstSpace.index);
      w.u8(OP_I32_EQ);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);
      // Conservatively clear reservation if exclAddr >= dstAddr - 15 and exclAddr < dstAddr + len + 16
      w.i32Const(0);
      w.i32Load(peer.ccbOffset + CCB_EXCL_ADDR_OFF);
      w.i32Const(-16);
      w.u8(OP_I32_AND);
      emitLocalGet(w, L.lTmpAddr);
      w.i32Const(-16);
      w.u8(OP_I32_AND);
      w.u8(OP_I32_GE_U);
      w.i32Const(0);
      w.i32Load(peer.ccbOffset + CCB_EXCL_ADDR_OFF);
      w.i32Const(-16);
      w.u8(OP_I32_AND);
      emitLocalGet(w, L.lTmpAddr);
      emitLocalGet(w, L.lTmpB);
      w.u8(OP_I32_ADD);
      w.u8(OP_I32_LT_U);
      w.u8(OP_I32_AND);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);
      w.i32Const(0);
      w.i32Const(0);
      w.i32Store(peer.ccbOffset + CCB_EXCL_VALID_OFF);
      w.u8(OP_END);
      w.u8(OP_END);
      w.u8(OP_END);
    }
  }
  w.u8(OP_ELSE);
  // Slow fallback via host memCopy import
  L.spillAbiRegs?.();
  L.spillHostCycles?.(0);
  w.i32Const(srcSpace.index);
  emitLocalGet(w, L.lTmpA);
  w.i32Const(dstSpace.index);
  emitLocalGet(w, L.lTmpAddr);
  w.i32Const(1);
  emitLocalGet(w, L.lTmpB);
  w.i32Const(1);
  w.u8(OP_CALL);
  w.u32(imports.memCopy);
  w.u8(OP_DROP);
  L.reloadAbiRegs?.();
  w.u8(OP_END);

  w.u8(OP_END);
}

function emitPeerReservationInvalidation(
  w: ByteWriter,
  layout: CpuArenaLayout,
  core: CpuCoreLayout,
  spaceIndex: number,
  L: ScratchLocals,
): void {
  if (layout.cores.length <= 1) return;
  for (const peer of layout.cores) {
    if (peer.index === core.index) continue;
    w.i32Const(0);
    w.i32Load(peer.ccbOffset + CCB_EXCL_VALID_OFF);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);
    w.i32Const(0);
    w.i32Load(peer.ccbOffset + CCB_EXCL_ADDR_OFF + 4);
    w.i32Const(spaceIndex);
    w.u8(OP_I32_EQ);
    w.i32Const(0);
    w.i32Load(peer.ccbOffset + CCB_EXCL_ADDR_OFF);
    w.i32Const(-16);
    w.u8(OP_I32_AND);
    emitLocalGet(w, L.lTmpAddr);
    w.i32Const(-16);
    w.u8(OP_I32_AND);
    w.u8(OP_I32_EQ);
    w.u8(OP_I32_AND);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);
    w.i32Const(0);
    w.i32Const(0);
    w.i32Store(peer.ccbOffset + CCB_EXCL_VALID_OFF);
    w.u8(OP_END);
    w.u8(OP_END);
  }
}

function emitRamStore(
  w: ByteWriter,
  width: 1 | 2 | 4 | 8,
  bigEndian: boolean,
  arenaOffExpr: () => void,
  emitVal: () => void,
  staticOffset: number,
  L: ScratchLocals,
): void {
  arenaOffExpr();
  if (width === 1) {
    emitVal();
    w.i32Store8(staticOffset);
  } else if (width === 2) {
    emitVal();
    if (bigEndian) {
      emitLocalTee(w, L.lTmpA);
      w.i32Const(8);
      w.u8(OP_I32_SHR_U);
      w.i32Const(0xff);
      w.u8(OP_I32_AND);
      emitLocalGet(w, L.lTmpA);
      w.i32Const(0xff);
      w.u8(OP_I32_AND);
      w.i32Const(8);
      w.u8(OP_I32_SHL);
      w.u8(OP_I32_OR);
    }
    w.i32Store16(staticOffset);
  } else if (width === 4) {
    emitVal();
    if (bigEndian) emitSwap32(w, L);
    w.i32Store(staticOffset);
  } else {
    emitVal();
    if (bigEndian) emitSwap64(w, L);
    w.i64Store(staticOffset);
  }
}

function emitSpaceStore(
  w: ByteWriter,
  layout: CpuArenaLayout,
  core: CpuCoreLayout,
  space: CpuSpaceLayout,
  width: 1 | 2 | 4 | 8,
  bigEndian: boolean,
  emitAddr: () => void,
  emitVal: () => void,
  cycleOff: number,
  insnCycles: number,
  blockTotalCycles: number,
  imports: ImportSlots,
  L: ScratchLocals,
  alloc: LocalAllocator,
  mmioPool: LocalPool,
  regLocals: ReadonlyMap<number, number>,
  aliasRootLocals: ReadonlyMap<number, number>,
  flagLocals: ReadonlyMap<number, number>,
  mmioProfiles?: ReadonlyMap<number, CpuMmioProfile>,
  constAddr?: number,
  sitePc?: number,
): void {
  const emitDirectRamStore = (arenaOffExpr: () => void, staticOffset = 0) =>
    emitRamStore(w, width, bigEndian, arenaOffExpr, emitVal, staticOffset, L);

  const emitSlowWrite = () => {
    L.spillAbiRegs?.();
    L.spillHostCycles?.(blockTotalCycles);
    w.i32Const(space.index);
    emitLocalGet(w, L.lTmpAddr);
    if (width === 8) {
      emitVal();
      w.i32Const(cycleOff);
      w.i32Const(sitePc !== undefined ? sitePc | 0 : -1);
      w.u8(OP_CALL);
      w.u32(imports.mmioWrite64);
    } else {
      w.i32Const(width);
      emitVal();
      w.i32Const(cycleOff);
      w.i32Const(sitePc !== undefined ? sitePc | 0 : -1);
      w.u8(OP_CALL);
      w.u32(imports.mmioWrite32);
    }
    L.reloadAbiRegs?.();
  };

  if (constAddr !== undefined) {
    if (space.directMode) {
      if (isDirectWritableSpace(space)) {
        emitDirectRamStore(() => w.i32Const(0), space.directArenaBase + constAddr);
        if (layout.cores.length > 1) {
          w.i32Const(constAddr | 0);
          emitLocalSet(w, L.lTmpAddr);
          emitPeerReservationInvalidation(w, layout, core, space.index, L);
        }
        return;
      }
      w.i32Const(constAddr | 0);
      emitLocalSet(w, L.lTmpAddr);
      emitSlowWrite();
      emitPeerReservationInvalidation(w, layout, core, space.index, L);
      return;
    }

    const range = findStaticRange(space, constAddr, width);
    if (range !== undefined) {
      if (isDirectWritableRange(range)) {
        emitDirectRamStore(() => w.i32Const(0), range.arenaOffset + (constAddr - range.base));
        if (layout.cores.length > 1) {
          w.i32Const(constAddr | 0);
          emitLocalSet(w, L.lTmpAddr);
          emitPeerReservationInvalidation(w, layout, core, space.index, L);
        }
        return;
      }
      if (!range.writable) {
        w.i32Const(constAddr | 0);
        emitLocalSet(w, L.lTmpAddr);
        emitSlowWrite();
        emitPeerReservationInvalidation(w, layout, core, space.index, L);
        return;
      }
      // Writable+executable range with active code elsewhere: fall through to Soft-TLB so
      // non-executed pages still fast-write while executed pages trap into slowWrite (SMC).
    }

    w.i32Const(constAddr | 0);
    emitLocalSet(w, L.lTmpAddr);
    const exactProf = findExactMmioProfile(
      layout,
      mmioProfiles,
      space.index,
      constAddr,
      width,
      true,
      sitePc,
    );
    if (exactProf !== undefined && width !== 8) {
      emitInlineMmioFragment(
        w,
        layout,
        core,
        exactProf.inline!,
        () => emitLocalGet(w, L.lTmpAddr),
        emitVal,
        cycleOff,
        insnCycles,
        blockTotalCycles,
        imports,
        L,
        alloc,
        mmioPool,
        regLocals,
        aliasRootLocals,
        flagLocals,
      );
      return;
    }
    // Compile-time Soft-TLB slot lookup for manually mapped / dynamically mapped pages
    const staticTlbOff =
      space.tlbOffset + (((constAddr >>> space.pageBits) & (space.tlbEntries - 1)) << 4);
    const tagCheckMask = ~(space.pageSize - 1) | (width - 1) | 0;
    w.i32Const(0);
    w.i32Load(staticTlbOff + TLB_WRITE_TAG_OFF);
    w.i32Const((constAddr & tagCheckMask) | 0);
    w.u8(OP_I32_EQ);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);
    emitDirectRamStore(() => {
      w.i32Const(constAddr | 0);
      w.i32Const(0);
      w.i32Load(staticTlbOff + TLB_ARENA_DELTA_OFF);
      w.u8(OP_I32_ADD);
    });
    w.u8(OP_ELSE);
    emitSlowWrite();
    w.u8(OP_END);
    emitPeerReservationInvalidation(w, layout, core, space.index, L);
    return;
  }

  emitAddr();
  if (space.addressMask !== 0xffff_ffff) {
    w.i32Const(space.addressMask | 0);
    w.u8(OP_I32_AND);
  }
  emitLocalSet(w, L.lTmpAddr);

  if (isDirectWritableSpace(space)) {
    emitDirectRamStore(() => emitLocalGet(w, L.lTmpAddr), space.directArenaBase);
    emitPeerReservationInvalidation(w, layout, core, space.index, L);
    return;
  }

  if (space.directMode) {
    emitSlowWrite();
    return;
  }

  // Embedded Linear-Memory Soft-TLB fast path: 2-op byte-offset hash + static tlbOffset memArg
  emitLocalGet(w, L.lTmpAddr);
  w.i32Const(space.pageBits - 4);
  w.u8(OP_I32_SHR_U);
  w.i32Const(((space.tlbEntries - 1) << 4) | 0);
  w.u8(OP_I32_AND);
  emitLocalTee(w, L.lTmpTlb);
  w.i32Load(space.tlbOffset + TLB_WRITE_TAG_OFF);

  emitLocalGet(w, L.lTmpAddr);
  const tagCheckMask = ~(space.pageSize - 1) | (width - 1) | 0;
  w.i32Const(tagCheckMask);
  w.u8(OP_I32_AND);
  w.u8(OP_I32_EQ);

  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  emitDirectRamStore(() => {
    emitLocalGet(w, L.lTmpAddr);
    emitLocalGet(w, L.lTmpTlb);
    w.i32Load(space.tlbOffset + TLB_ARENA_DELTA_OFF);
    w.u8(OP_I32_ADD);
  });
  w.u8(OP_ELSE);

  const icMatches = collectMatchingProfiles(layout, mmioProfiles, space.index, width, true, sitePc);
  if (icMatches.length > 0 && width !== 8) {
    for (const prof of icMatches) {
      emitLocalGet(w, L.lTmpAddr);
      w.i32Const(prof.addr | 0);
      w.u8(OP_I32_EQ);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);
      emitInlineMmioFragment(
        w,
        layout,
        core,
        prof.inline!,
        () => emitLocalGet(w, L.lTmpAddr),
        emitVal,
        cycleOff,
        insnCycles,
        blockTotalCycles,
        imports,
        L,
        alloc,
        mmioPool,
        regLocals,
        aliasRootLocals,
        flagLocals,
      );
      w.u8(OP_ELSE);
    }
    emitSlowWrite();
    for (let k = 0; k < icMatches.length; k++) w.u8(OP_END);
  } else {
    emitSlowWrite();
  }

  w.u8(OP_END);
  emitPeerReservationInvalidation(w, layout, core, space.index, L);
}

function emitSwap32(w: ByteWriter, L: ScratchLocals): void {
  // Input on stack -> swapped i32 on stack
  emitLocalTee(w, L.lTmpA);
  w.i32Const(24);
  w.u8(OP_I32_SHR_U);
  emitLocalGet(w, L.lTmpA);
  w.i32Const(8);
  w.u8(OP_I32_SHR_U);
  w.i32Const(0xff00);
  w.u8(OP_I32_AND);
  w.u8(OP_I32_OR);
  emitLocalGet(w, L.lTmpA);
  w.i32Const(0xff00);
  w.u8(OP_I32_AND);
  w.i32Const(8);
  w.u8(OP_I32_SHL);
  w.u8(OP_I32_OR);
  emitLocalGet(w, L.lTmpA);
  w.i32Const(24);
  w.u8(OP_I32_SHL);
  w.u8(OP_I32_OR);
}

function emitSwap64(w: ByteWriter, L: ScratchLocals): void {
  emitLocalSet(w, L.lTmpI64);
  let first = true;
  for (let i = 0; i < 8; i++) {
    emitLocalGet(w, L.lTmpI64);
    const srcShift = i * 8;
    const dstShift = (7 - i) * 8;
    if (srcShift > 0) {
      w.i64Const(BigInt(srcShift));
      w.u8(OP_I64_SHR_U);
    }
    w.i64Const(0xffn);
    w.u8(OP_I64_AND);
    if (dstShift > 0) {
      w.i64Const(BigInt(dstShift));
      w.u8(OP_I64_SHL);
    }
    if (!first) w.u8(OP_I64_OR);
    first = false;
  }
}

function mapBinaryI32Opcode(op: CpuOp): number {
  switch (op) {
    case CpuOp.ADD_I32:
      return OP_I32_ADD;
    case CpuOp.SUB_I32:
      return OP_I32_SUB;
    case CpuOp.MUL_I32:
      return OP_I32_MUL;
    case CpuOp.AND_I32:
      return OP_I32_AND;
    case CpuOp.OR_I32:
      return OP_I32_OR;
    case CpuOp.XOR_I32:
      return OP_I32_XOR;
    case CpuOp.SHL_I32:
      return OP_I32_SHL;
    case CpuOp.SHRU_I32:
      return OP_I32_SHR_U;
    case CpuOp.SHRS_I32:
      return OP_I32_SHR_S;
    case CpuOp.ROTL_I32:
      return OP_I32_ROTL;
    case CpuOp.ROTR_I32:
      return OP_I32_ROTR;
    case CpuOp.EQ_I32:
      return OP_I32_EQ;
    case CpuOp.NE_I32:
      return OP_I32_NE;
    case CpuOp.LTS_I32:
      return OP_I32_LT_S;
    case CpuOp.LTU_I32:
      return OP_I32_LT_U;
    case CpuOp.GTS_I32:
      return OP_I32_GT_S;
    case CpuOp.GTU_I32:
      return OP_I32_GT_U;
    case CpuOp.LES_I32:
      return OP_I32_LE_S;
    case CpuOp.LEU_I32:
      return OP_I32_LE_U;
    case CpuOp.GES_I32:
      return OP_I32_GE_S;
    case CpuOp.GEU_I32:
      return OP_I32_GE_U;
    default:
      throw new Error(`Unexpected binary i32 op ${op}`);
  }
}

function mapBinaryI64Opcode(op: CpuOp): number {
  switch (op) {
    case CpuOp.ADD_I64:
      return OP_I64_ADD;
    case CpuOp.SUB_I64:
      return OP_I64_SUB;
    case CpuOp.MUL_I64:
      return OP_I64_MUL;
    case CpuOp.AND_I64:
      return OP_I64_AND;
    case CpuOp.OR_I64:
      return OP_I64_OR;
    case CpuOp.XOR_I64:
      return OP_I64_XOR;
    case CpuOp.SHL_I64:
      return OP_I64_SHL;
    case CpuOp.SHRU_I64:
      return OP_I64_SHR_U;
    case CpuOp.SHRS_I64:
      return OP_I64_SHR_S;
    case CpuOp.ROTL_I64:
      return OP_I64_ROTL;
    case CpuOp.ROTR_I64:
      return OP_I64_ROTR;
    case CpuOp.EQ_I64:
      return OP_I64_EQ;
    case CpuOp.NE_I64:
      return OP_I64_NE;
    case CpuOp.LTS_I64:
      return OP_I64_LT_S;
    case CpuOp.LTU_I64:
      return OP_I64_LT_U;
    case CpuOp.GTS_I64:
      return OP_I64_GT_S;
    case CpuOp.GTU_I64:
      return OP_I64_GT_U;
    case CpuOp.LES_I64:
      return OP_I64_LE_S;
    case CpuOp.LEU_I64:
      return OP_I64_LE_U;
    case CpuOp.GES_I64:
      return OP_I64_GE_S;
    case CpuOp.GEU_I64:
      return OP_I64_GE_U;
    default:
      throw new Error(`Unexpected binary i64 op ${op}`);
  }
}

function mapBinaryF32Opcode(op: CpuOp): number {
  switch (op) {
    case CpuOp.ADD_F32:
      return OP_F32_ADD;
    case CpuOp.SUB_F32:
      return OP_F32_SUB;
    case CpuOp.MUL_F32:
      return OP_F32_MUL;
    case CpuOp.DIV_F32:
      return OP_F32_DIV;
    case CpuOp.MIN_F32:
      return OP_F32_MIN;
    case CpuOp.MAX_F32:
      return OP_F32_MAX;
    case CpuOp.EQ_F32:
      return OP_F32_EQ;
    case CpuOp.NE_F32:
      return OP_F32_NE;
    case CpuOp.LT_F32:
      return OP_F32_LT;
    case CpuOp.GT_F32:
      return OP_F32_GT;
    case CpuOp.LE_F32:
      return OP_F32_LE;
    case CpuOp.GE_F32:
      return OP_F32_GE;
    default:
      throw new Error(`Unexpected binary f32 op ${op}`);
  }
}

function mapUnaryF32Opcode(op: CpuOp): number {
  switch (op) {
    case CpuOp.SQRT_F32:
      return OP_F32_SQRT;
    case CpuOp.ABS_F32:
      return OP_F32_ABS;
    case CpuOp.NEG_F32:
      return OP_F32_NEG;
    case CpuOp.FLOOR_F32:
      return OP_F32_FLOOR;
    case CpuOp.CEIL_F32:
      return OP_F32_CEIL;
    case CpuOp.TRUNC_F32:
      return OP_F32_TRUNC;
    case CpuOp.NEAREST_F32:
      return OP_F32_NEAREST;
    default:
      throw new Error(`Unexpected unary f32 op ${op}`);
  }
}

function mapBinaryF64Opcode(op: CpuOp): number {
  switch (op) {
    case CpuOp.ADD_F64:
      return OP_F64_ADD;
    case CpuOp.SUB_F64:
      return OP_F64_SUB;
    case CpuOp.MUL_F64:
      return OP_F64_MUL;
    case CpuOp.DIV_F64:
      return OP_F64_DIV;
    case CpuOp.MIN_F64:
      return OP_F64_MIN;
    case CpuOp.MAX_F64:
      return OP_F64_MAX;
    case CpuOp.EQ_F64:
      return OP_F64_EQ;
    case CpuOp.NE_F64:
      return OP_F64_NE;
    case CpuOp.LT_F64:
      return OP_F64_LT;
    case CpuOp.GT_F64:
      return OP_F64_GT;
    case CpuOp.LE_F64:
      return OP_F64_LE;
    case CpuOp.GE_F64:
      return OP_F64_GE;
    default:
      throw new Error(`Unexpected binary f64 op ${op}`);
  }
}

function mapUnaryF64Opcode(op: CpuOp): number {
  switch (op) {
    case CpuOp.SQRT_F64:
      return OP_F64_SQRT;
    case CpuOp.ABS_F64:
      return OP_F64_ABS;
    case CpuOp.NEG_F64:
      return OP_F64_NEG;
    case CpuOp.FLOOR_F64:
      return OP_F64_FLOOR;
    case CpuOp.CEIL_F64:
      return OP_F64_CEIL;
    case CpuOp.TRUNC_F64:
      return OP_F64_TRUNC;
    case CpuOp.NEAREST_F64:
      return OP_F64_NEAREST;
    default:
      throw new Error(`Unexpected unary f64 op ${op}`);
  }
}

function mapConvOpcode(op: CpuOp): number {
  switch (op) {
    case CpuOp.WRAP_I64_TO_I32:
      return OP_I32_WRAP_I64;
    case CpuOp.EXTEND_I32S_TO_I64:
      return OP_I64_EXTEND_I32_S;
    case CpuOp.EXTEND_I32U_TO_I64:
      return OP_I64_EXTEND_I32_U;
    case CpuOp.PROMOTE_F32_TO_F64:
      return OP_F64_PROMOTE_F32;
    case CpuOp.DEMOTE_F64_TO_F32:
      return OP_F32_DEMOTE_F64;
    case CpuOp.CONVERT_I32S_TO_F32:
      return OP_F32_CONVERT_I32_S;
    case CpuOp.CONVERT_I32U_TO_F32:
      return OP_F32_CONVERT_I32_U;
    case CpuOp.CONVERT_I32S_TO_F64:
      return OP_F64_CONVERT_I32_S;
    case CpuOp.CONVERT_I32U_TO_F64:
      return OP_F64_CONVERT_I32_U;
    case CpuOp.CONVERT_I64S_TO_F32:
      return OP_F32_CONVERT_I64_S;
    case CpuOp.CONVERT_I64U_TO_F32:
      return OP_F32_CONVERT_I64_U;
    case CpuOp.CONVERT_I64S_TO_F64:
      return OP_F64_CONVERT_I64_S;
    case CpuOp.CONVERT_I64U_TO_F64:
      return OP_F64_CONVERT_I64_U;
    case CpuOp.BITCAST_I32_TO_F32:
      return OP_F32_REINTERPRET_I32;
    case CpuOp.BITCAST_F32_TO_I32:
      return OP_I32_REINTERPRET_F32;
    case CpuOp.BITCAST_I64_TO_F64:
      return OP_F64_REINTERPRET_I64;
    case CpuOp.BITCAST_F64_TO_I64:
      return OP_I64_REINTERPRET_F64;
    default:
      throw new Error(`Unexpected conversion op ${op}`);
  }
}

function mapSatTruncSubcode(op: CpuOp): number {
  switch (op) {
    case CpuOp.TRUNC_F32_TO_I32S:
      return OP_I32_TRUNC_SAT_F32_S;
    case CpuOp.TRUNC_F32_TO_I32U:
      return OP_I32_TRUNC_SAT_F32_U;
    case CpuOp.TRUNC_F64_TO_I32S:
      return OP_I32_TRUNC_SAT_F64_S;
    case CpuOp.TRUNC_F64_TO_I32U:
      return OP_I32_TRUNC_SAT_F64_U;
    case CpuOp.TRUNC_F32_TO_I64S:
      return OP_I64_TRUNC_SAT_F32_S;
    case CpuOp.TRUNC_F32_TO_I64U:
      return OP_I64_TRUNC_SAT_F32_U;
    case CpuOp.TRUNC_F64_TO_I64S:
      return OP_I64_TRUNC_SAT_F64_S;
    case CpuOp.TRUNC_F64_TO_I64U:
      return OP_I64_TRUNC_SAT_F64_U;
    default:
      throw new Error(`Unexpected trunc sat op ${op}`);
  }
}

// Re-export unused constants if needed externally
export { OP_DROP };
