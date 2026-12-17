import {
  BLOCK_VOID,
  ByteWriter,
  OP_BLOCK,
  OP_BR,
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
  getWasmHostApi,
  type WasmInstanceHandle,
  type WasmMemoryHandle,
  type WasmModuleHandle,
  type WasmTableHandle,
} from '../direct-jit/wasm/layout.js';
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
  CCB_CYCLES_LEFT_OFF,
  CCB_CYCLE_PS_OFF,
  CCB_EXIT_REASON_OFF,
  CCB_INSN_COUNT_OFF,
  CCB_PC_OFF,
  CCB_RUN_STATE_OFF,
  CCB_TRAP_ARG0_OFF,
  CCB_TRAP_ARG1_OFF,
  CCB_TRAP_ID_OFF,
  CCB_TRAP_PC_OFF,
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

export const CPU_WASM_MODULE_BUDGET = 3840;
export const CPU_WASM_TIER2_BUDGET_SYNC = 65536;
const MAX_CACHED_MODULES = 2048;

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

export interface CpuCompiledArtifact {
  readonly module: WasmModuleHandle;
  readonly wasmBytes: number;
  readonly blockCount: number;
  readonly tier: 1 | 2;
}

export interface CpuCompiledInstance {
  readonly run: () => number;
  readonly rawRunFn: unknown;
  readonly wasmBytes: number;
  readonly blockCount: number;
  readonly tier: 1 | 2;
}

export interface CpuTrampolineInstance {
  readonly runChain: (ccbOffset: number, dispatchTableOffset: number, startSlot: number) => number;
}

const cpuTrampolineModuleCache = new WeakMap<object, WasmModuleHandle>();

/**
 * Compiles and instantiates a tiny native WebAssembly trampoline (~180 B) that
 * chains across Tier-1/Tier-2 Wasm modules via `WebAssembly.Table` `call_indirect`
 * until budget exhaustion, attention, halt/sleep, or live pin flush.
 */
export function createCpuTrampoline(
  memory: WasmMemoryHandle,
  table: WasmTableHandle,
): CpuTrampolineInstance | undefined {
  const wasmApi = getWasmHostApi();
  if (wasmApi === undefined) return undefined;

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

export class CpuWasmArtifactCache {
  private readonly modules = new Map<string, CpuCompiledArtifact>();
  private compiledTier1 = 0;
  private compiledTier2 = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  get(key: string): CpuCompiledArtifact | undefined {
    const hit = this.modules.get(key);
    if (hit !== undefined) {
      this.modules.delete(key);
      this.modules.set(key, hit);
      this.hits++;
      return hit;
    }
    this.misses++;
    return undefined;
  }

  set(key: string, artifact: CpuCompiledArtifact): void {
    if (this.modules.has(key)) {
      this.modules.delete(key);
    } else if (this.modules.size >= MAX_CACHED_MODULES) {
      const oldest = this.modules.keys().next().value;
      if (oldest !== undefined) {
        this.modules.delete(oldest);
        this.evictions++;
      }
    }
    this.modules.set(key, artifact);
    if (artifact.tier === 1) this.compiledTier1++;
    else this.compiledTier2++;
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

function createLocalAllocator(): LocalAllocator {
  const locals: ValType[] = [];
  return {
    locals,
    alloc(type: ValType): number {
      const idx = locals.length;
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
      markUse(a, i);
      defOp[r] = i;
      defDepth[r] = ifEndStack.length;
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
      isValueOp(op) &&
      constDefOp[r]! < 0 &&
      lastUseOp[r]! >= i
    ) {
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

/** Computes which registers & flags can be safely promoted to Wasm locals for the region. */
function analyzePromotedSlots(
  core: CpuCoreLayout,
  blocks: readonly CpuBlock[],
): {
  readonly regLocals: ReadonlyMap<number, number>;
  readonly flagLocals: ReadonlyMap<number, number>;
} {
  const touchedRegs = new Set<number>();
  const touchedFlags = new Set<number>();

  for (const block of blocks) {
    const { tape, opCount } = block;
    for (let i = 0; i < opCount; i++) {
      const base = i * IR_STRIDE;
      const op = tape[base]! as CpuOp;
      if (op === CpuOp.READ_REG) touchedRegs.add(tape[base + 2]!);
      else if (op === CpuOp.WRITE_REG) touchedRegs.add(tape[base + 1]!);
      else if (op === CpuOp.READ_FLAG) touchedFlags.add(tape[base + 2]!);
      else if (op === CpuOp.WRITE_FLAG) touchedFlags.add(tape[base + 1]!);
    }
    if (block.loopFold?.kind === 'affine') {
      touchedRegs.add(block.loopFold.regIndex);
      if (block.loopFold.auxRegIndex >= 0) touchedRegs.add(block.loopFold.auxRegIndex);
    } else if (block.loopFold?.kind === 'memfill') {
      touchedRegs.add(block.loopFold.cntRegIndex);
      touchedRegs.add(block.loopFold.ptrRegIndex);
      if (!block.loopFold.valueIsConst) touchedRegs.add(block.loopFold.valueRegIndex);
    } else if (block.loopFold?.kind === 'memcopy') {
      touchedRegs.add(block.loopFold.srcRegIndex);
      touchedRegs.add(block.loopFold.dstRegIndex);
      touchedRegs.add(block.loopFold.cntRegIndex);
    } else if (block.loopFold?.kind === 'mem_affine' && block.loopFold.addrMode !== 'const') {
      touchedRegs.add(block.loopFold.addrRegIndex);
    }
  }

  // Exclude registers that share storage with another touched alias in this region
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
  for (const group of regByAliasBase.values()) {
    if (group.length === 1) {
      regLocals.set(group[0]!, -1); // placeholder; assigned real local index below
    }
  }

  const flagLocals = new Map<number, number>();
  for (const f of touchedFlags) {
    flagLocals.set(f, -1);
  }

  return { regLocals, flagLocals };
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
            : 5,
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
): CpuCompiledArtifact | undefined {
  const wasmApi = getWasmHostApi();
  if (wasmApi === undefined || blocks.length === 0) return undefined;

  const core = layout.cores[coreIndex]!;
  let icKey = '0';
  if (mmioProfiles !== undefined && mmioProfiles.size > 0) {
    const parts: string[] = [];
    for (const [k, p] of mmioProfiles) {
      if (p.inline !== undefined) {
        let ih = 0x811c9dc5;
        const inlineTape = p.inline.tape;
        for (let i = 0; i < inlineTape.length; i++) ih = fnvMixU32(ih, inlineTape[i]!);
        for (let i = 0; i < p.inline.f64Pool.length; i++) {
          f64HashScratch[0] = p.inline.f64Pool[i]!;
          ih = fnvMixU32(fnvMixU32(ih, f64HashU32[0]!), f64HashU32[1]!);
        }
        parts.push(
          `${k}:${p.sitePc ?? -1}:${p.spaceIndex}:${p.addr >>> 0}:${p.width}:${p.isWrite ? 1 : 0}:${inlineTape.length}:${ih.toString(16)}`,
        );
      }
    }
    if (parts.length > 0) {
      parts.sort();
      icKey = parts.join(';');
    }
  }
  const effectiveBudget =
    maxModuleBytes ?? (tier === 2 ? detectCpuWasmSyncBudget() : CPU_WASM_MODULE_BUDGET);
  const cacheKey = `${tier}|b=${effectiveBudget}|${layout.signature}|c${coreIndex}|${blocks
    .map((b) => `${b.entryPc.toString(16)}:${b.codeHash}:${b.opCount}:${hashBlockIr(b)}`)
    .join(',')}|ic=${icKey}`;

  if (cache !== undefined) {
    const cached = cache.get(cacheKey);
    if (cached !== undefined) return cached;
  }

  const mod = new WasmModuleBuilder();
  mod.importMemory('env', 'memory', layout.pageCount);

  // Import fixed 8 runtime callbacks (tiny import section ~135B, deterministic indices 0..7)
  const imports: ImportSlots = {
    mmioRead32: mod.addImport(
      'env',
      'mmioRead32',
      [VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32],
      [VAL_I32],
    ),
    mmioRead64: mod.addImport('env', 'mmioRead64', [VAL_I32, VAL_I32, VAL_I32], [VAL_I64]),
    mmioWrite32: mod.addImport(
      'env',
      'mmioWrite32',
      [VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I32],
      [],
    ),
    mmioWrite64: mod.addImport('env', 'mmioWrite64', [VAL_I32, VAL_I32, VAL_I64, VAL_I32], []),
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

  const w = new ByteWriter(2048);
  const alloc = createLocalAllocator();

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
  const lCyclesLeft = alloc.alloc(VAL_I32);
  const lInsnCount = alloc.alloc(VAL_I32);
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

  // Promoted architectural register & flag locals
  const { regLocals: rawRegLocals, flagLocals: rawFlagLocals } = analyzePromotedSlots(core, blocks);
  const regLocals = new Map<number, number>();
  const flagLocals = new Map<number, number>();

  for (const regIdx of rawRegLocals.keys()) {
    const reg = core.registers[regIdx]!;
    regLocals.set(regIdx, alloc.alloc(wasmTypeOfKind(reg.kind)));
  }
  for (const flagIdx of rawFlagLocals.keys()) {
    flagLocals.set(flagIdx, alloc.alloc(VAL_I32));
  }

  // Pooled SSA value locals across blocks with intra-block liveness recycling & constant inlining
  const ssaPlans: BlockSsaPlan[] = [];
  const ssaPool = createLocalPool();
  const mmioPool = createLocalPool();

  for (const block of blocks) {
    ssaPlans.push(allocateBlockSsaLocals(block, alloc, ssaPool));
  }

  const ccb = core.ccbOffset;
  const pcReg = core.registers[core.pcRegIndex]!;

  // Helper: load promoted regs/flags from Arena
  const emitLoadPromoted = () => {
    for (const [regIdx, loc] of regLocals) {
      const reg = core.registers[regIdx]!;
      emitLoadFromArena(w, reg.type, reg.byteOffset);
      emitLocalSet(w, loc);
    }
    for (const [flagIdx, loc] of flagLocals) {
      const flag = core.flags[flagIdx]!;
      w.i32Const(0);
      w.i32Load8U(flag.byteOffset);
      emitLocalSet(w, loc);
    }
  };

  // Helper: spill promoted regs/flags back to Arena
  const emitSpillPromoted = () => {
    for (const [regIdx, loc] of regLocals) {
      const reg = core.registers[regIdx]!;
      emitStoreToArena(w, reg.type, reg.byteOffset, () => emitLocalGet(w, loc));
    }
    for (const [flagIdx, loc] of flagLocals) {
      const flag = core.flags[flagIdx]!;
      w.i32Const(0);
      emitLocalGet(w, loc);
      w.i32Store8(flag.byteOffset);
    }
  };

  // Prologue: load CCB control & promoted regs
  w.i32Const(0);
  w.i32Load(ccb + CCB_CYCLES_LEFT_OFF);
  emitLocalSet(w, lCyclesLeft);

  w.i32Const(0);
  emitLocalSet(w, lInsnCount);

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

  emitLoadPromoted();

  const blockIndexByPc = new Map<number, number>();
  blocks.forEach((b, idx) => blockIndexByPc.set(b.entryPc >>> 0, idx));

  const N = blocks.length;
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

  for (let bIdx = 0; bIdx < N; bIdx++) {
    const block = blocks[bIdx]!;
    const ssaPlan = ssaPlans[bIdx]!;
    const depthToDispatch = N === 1 ? 0 : N - bIdx;
    const depthToExit = N === 1 ? 1 : N - bIdx + 1;

    emitBlockBody(
      w,
      layout,
      core,
      block,
      bIdx,
      blockIndexByPc,
      ssaPlan,
      regLocals,
      flagLocals,
      imports,
      {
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
      },
      depthToDispatch,
      depthToExit,
      blockHasWritePinList[bIdx]!,
      emitLoadPromoted,
      emitSpillPromoted,
      alloc,
      mmioPool,
      mmioProfiles,
    );

    if (N > 1) {
      w.u8(OP_END); // end $b_{bIdx+1} or $default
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

  // Epilogue: flush promoted regs, PC, cyclesLeft, insnCount, exitReason (unless TRAP already returned)
  emitSpillPromoted();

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

  const runFuncIdx = mod.addFunction([], [VAL_I32], alloc.locals, w);
  mod.exportFunction('run', runFuncIdx);

  const bytes = mod.finish();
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

  const compiled: CpuCompiledArtifact = {
    module: modHandle,
    wasmBytes: bytes.byteLength,
    blockCount: blocks.length,
    tier,
  };
  cache?.set(cacheKey, compiled);
  return compiled;
}

export function instantiateCpuArtifact(
  artifact: CpuCompiledArtifact,
  memory: WasmMemoryHandle,
  callbacks: CpuRuntimeCallbacks,
): CpuCompiledInstance {
  const wasmApi = getWasmHostApi();
  if (wasmApi === undefined) {
    throw new Error('WebAssembly is unavailable in this environment');
  }
  const inst: WasmInstanceHandle = new wasmApi.Instance(artifact.module, {
    env: {
      memory,
      mmioRead32: callbacks.mmioRead32,
      mmioRead64: callbacks.mmioRead64 as unknown as (...args: number[]) => number | void,
      mmioWrite32: callbacks.mmioWrite32,
      mmioWrite64: callbacks.mmioWrite64 as unknown as (...args: number[]) => number | void,
      writePin: callbacks.writePinDrive,
      trap: callbacks.trap,
      memFill: callbacks.memFill,
      memCopy: callbacks.memCopy ?? (() => 0),
    },
  });
  return {
    run: inst.exports.run as () => number,
    rawRunFn: inst.exports.run,
    wasmBytes: artifact.wasmBytes,
    blockCount: artifact.blockCount,
    tier: artifact.tier,
  };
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
): void {
  const { vMap, constDefOp } = ssaPlan;
  const ccb = core.ccbOffset;

  // 1. Optional closed-form loop fold prologue
  if (block.loopFold !== undefined) {
    emitLoopFoldPrologue(
      w,
      layout,
      core,
      block.loopFold,
      block.instructionCount,
      regLocals,
      imports,
      L,
    );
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

  const emitJumpToPc = (pc: number, exitIfNoPin: boolean) => {
    const targetIdx = blockIndexByPc.get(pc >>> 0);
    if (blockHasWritePin) {
      // If a pin write flagged exit, always exit cleanly at the boundary
      emitLocalGet(w, L.lPinExit);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);
      w.i32Const(pc | 0);
      emitLocalSet(w, L.lNextPc);
      w.i32Const(CPU_EXIT_PIN_FLUSH);
      emitLocalSet(w, L.lExitReason);
      w.u8(OP_BR);
      w.u32(depthToExit + pendingExitDepth + 1);
      w.u8(OP_END);
    }

    if (sawExternalMmio) {
      // Check if MMIO mutated attentionMask or runState
      w.i32Const(0);
      w.i32Load(ccb + CCB_ATTENTION_OFF);
      w.i32Const(0);
      w.i32Load(ccb + CCB_RUN_STATE_OFF);
      w.u8(OP_I32_OR);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);
      w.i32Const(pc | 0);
      emitLocalSet(w, L.lNextPc);
      w.i32Const(CPU_EXIT_ATTENTION);
      emitLocalSet(w, L.lExitReason);
      w.u8(OP_BR);
      w.u32(depthToExit + pendingExitDepth + 1);
      w.u8(OP_END);
    }

    if (targetIdx !== undefined && !exitIfNoPin) {
      w.i32Const(targetIdx);
      emitLocalSet(w, L.lBlockIdx);
      w.u8(OP_BR);
      w.u32(depthToDispatch + pendingExitDepth);
    } else {
      w.i32Const(pc | 0);
      emitLocalSet(w, L.lNextPc);
      w.i32Const(CPU_EXIT_QUANTUM_END);
      emitLocalSet(w, L.lExitReason);
      w.u8(OP_BR);
      w.u32(depthToExit + pendingExitDepth);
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
        const loc = regLocals.get(a);
        if (loc !== undefined) {
          emitLocalGet(w, loc);
        } else {
          const reg = core.registers[a]!;
          if (reg.constZero) {
            if (reg.kind === 'i32') w.i32Const(0);
            else if (reg.kind === 'i64') w.i64Const(0n);
            else if (reg.kind === 'f32') w.f32Const(0);
            else w.f64Const(0);
          } else {
            emitLoadFromArena(w, reg.type, reg.byteOffset);
          }
        }
        emitLocalSet(w, dst);
        break;
      }
      case CpuOp.WRITE_REG: {
        const reg = core.registers[r]!;
        if (reg.constZero) break;
        const loc = regLocals.get(r);
        if (loc !== undefined) {
          emitValGet(a);
          if (reg.type === 'u8') {
            w.i32Const(0xff);
            w.u8(OP_I32_AND);
          } else if (reg.type === 'u16') {
            w.i32Const(0xffff);
            w.u8(OP_I32_AND);
          }
          emitLocalSet(w, loc);
        } else {
          emitStoreToArena(w, reg.type, reg.byteOffset, () => emitValGet(a));
        }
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
        const directFast = space.directMode && space.directWritable && !space.directExecutable;
        const staticFast =
          staticRange !== undefined && staticRange.writable && !staticRange.executable;
        if (!directFast && !staticFast) {
          sawExternalMmio = true;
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
        if (!space.directMode) sawExternalMmio = true;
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
        w.i64Store(ccb + 0x30);
        w.i32Const(0);
        w.i32Const(1);
        w.i32Store(ccb + 0x3c);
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
        }
        w.i32Const(0);
        w.i32Load(ccb + 0x3c);
        w.i32Const(1);
        w.u8(OP_I32_EQ);
        w.i32Const(0);
        w.i64Load(ccb + 0x30);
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
          flagLocals,
          mmioProfiles,
        );
        w.i32Const(0);
        w.i32Const(0);
        w.i32Store(ccb + 0x3c);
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
        if (!space.directMode) sawExternalMmio = true;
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
          flagLocals,
          mmioProfiles,
        );
        w.u8(OP_END);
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
      case CpuOp.BRANCH:
        emitJumpToPc(a >>> 0, false);
        break;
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
          w.i32Const(0);
          w.i32Load(ccb + CCB_ATTENTION_OFF);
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
        // Intra-region fast jump check for hot call/return targets
        if (blockIndexByPc.size > 1 && blockIndexByPc.size <= 32) {
          for (const [pcKey, tIdx] of blockIndexByPc) {
            emitLocalGet(w, L.lNextPc);
            w.i32Const(pcKey | 0);
            w.u8(OP_I32_EQ);
            w.u8(OP_IF);
            w.u8(BLOCK_VOID);
            w.i32Const(tIdx);
            emitLocalSet(w, L.lBlockIdx);
            w.u8(OP_BR);
            w.u32(depthToDispatch + pendingExitDepth + 1);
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
): void {
  const uMask = cntMask >>> 0;
  if (condOp === 'ne') {
    const effStep = (cntStep & uMask) >>> 0;
    const tz = ctz32Const(effStep);
    const dMask = tz === 0 ? 0 : ((1 << tz) - 1) >>> 0;
    const sOdd = effStep >>> tz;
    const inv = sOdd === 1 ? 1 : modInverseOdd32Const(sOdd);
    const subMask = (uMask >>> tz) >>> 0;

    w.i32Const(cntLimit | 0);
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

function emitUpdatePromotedOrArenaReg(
  w: ByteWriter,
  reg: CpuCoreLayout['registers'][number],
  regLoc: number | undefined,
  emitValue: () => void,
): void {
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
  } else {
    emitStoreToArena(w, reg.type, reg.byteOffset, emitValue);
  }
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

function emitLoopFoldPrologue(
  w: ByteWriter,
  layout: CpuArenaLayout,
  core: CpuCoreLayout,
  fold: CpuLoopFoldPlan,
  insnCount: number,
  regLocals: ReadonlyMap<number, number>,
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
      const addrReg = core.registers[fold.addrRegIndex]!;
      const addrLoc = regLocals.get(fold.addrRegIndex);
      if (addrLoc !== undefined) emitLocalGet(w, addrLoc);
      else emitLoadFromArena(w, addrReg.type, addrReg.byteOffset);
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
  const cntReg = core.registers[cntIdx]!;
  const cntLoc = regLocals.get(cntIdx);

  // cur = cntReg & cntMask
  if (cntLoc !== undefined) emitLocalGet(w, cntLoc);
  else emitLoadFromArena(w, cntReg.type, cntReg.byteOffset);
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

    emitUpdatePromotedOrArenaReg(w, cntReg, cntLoc, () => {
      emitLocalGet(w, L.lTmpB); // cur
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

    if (fold.auxRegIndex >= 0) {
      const auxReg = core.registers[fold.auxRegIndex]!;
      const auxLoc = regLocals.get(fold.auxRegIndex);
      emitUpdatePromotedOrArenaReg(w, auxReg, auxLoc, () => {
        if (auxLoc !== undefined) emitLocalGet(w, auxLoc);
        else emitLoadFromArena(w, auxReg.type, auxReg.byteOffset);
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

    const ptrReg = core.registers[fold.ptrRegIndex]!;
    const ptrLoc = regLocals.get(fold.ptrRegIndex);
    const valReg = fold.valueIsConst ? undefined : core.registers[fold.valueRegIndex]!;
    const valLoc = fold.valueIsConst ? undefined : regLocals.get(fold.valueRegIndex);

    w.i32Const(fold.spaceIndex);
    if (ptrLoc !== undefined) emitLocalGet(w, ptrLoc);
    else emitLoadFromArena(w, ptrReg.type, ptrReg.byteOffset);
    w.i32Const(fold.width);
    emitLocalGet(w, L.lTmpA);
    if (fold.valueIsConst) w.i32Const(fold.valueConst | 0);
    else if (valLoc !== undefined) emitLocalGet(w, valLoc);
    else emitLoadFromArena(w, valReg!.type, valReg!.byteOffset);
    w.u8(OP_CALL);
    w.u32(imports.memFill);
    emitLocalTee(w, L.lTmpA); // done count

    w.i32Const(0);
    w.u8(OP_I32_GT_S);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);

    emitUpdatePromotedOrArenaReg(w, ptrReg, ptrLoc, () => {
      if (ptrLoc !== undefined) emitLocalGet(w, ptrLoc);
      else emitLoadFromArena(w, ptrReg.type, ptrReg.byteOffset);
      emitLocalGet(w, L.lTmpA);
      w.i32Const(fold.ptrStep);
      w.u8(OP_I32_MUL);
      w.u8(OP_I32_ADD);
    });

    emitUpdatePromotedOrArenaReg(w, cntReg, cntLoc, () => {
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

    const srcReg = core.registers[fold.srcRegIndex]!;
    const srcLoc = regLocals.get(fold.srcRegIndex);
    const dstReg = core.registers[fold.dstRegIndex]!;
    const dstLoc = regLocals.get(fold.dstRegIndex);

    w.i32Const(fold.srcSpaceIndex);
    if (srcLoc !== undefined) emitLocalGet(w, srcLoc);
    else emitLoadFromArena(w, srcReg.type, srcReg.byteOffset);
    w.i32Const(fold.dstSpaceIndex);
    if (dstLoc !== undefined) emitLocalGet(w, dstLoc);
    else emitLoadFromArena(w, dstReg.type, dstReg.byteOffset);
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

    emitUpdatePromotedOrArenaReg(w, srcReg, srcLoc, () => {
      if (srcLoc !== undefined) emitLocalGet(w, srcLoc);
      else emitLoadFromArena(w, srcReg.type, srcReg.byteOffset);
      emitLocalGet(w, L.lTmpA);
      w.i32Const(fold.ptrStep | 0);
      w.u8(OP_I32_MUL);
      w.u8(OP_I32_ADD);
      if (fold.srcMask !== 0xffff_ffff) {
        w.i32Const(fold.srcMask | 0);
        w.u8(OP_I32_AND);
      }
    });

    emitUpdatePromotedOrArenaReg(w, dstReg, dstLoc, () => {
      if (dstLoc !== undefined) emitLocalGet(w, dstLoc);
      else emitLoadFromArena(w, dstReg.type, dstReg.byteOffset);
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
      emitUpdatePromotedOrArenaReg(w, cntReg, cntLoc, () => {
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

function findExactMmioProfile(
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
      prof.inline !== undefined
    ) {
      if (sitePc !== undefined && prof.sitePc === sitePc) return prof;
      fallback ??= prof;
    }
  }
  return fallback;
}

function collectMatchingProfiles(
  mmioProfiles: ReadonlyMap<number, CpuMmioProfile> | undefined,
  spaceIndex: number,
  width: 1 | 2 | 4 | 8,
  isWrite: boolean,
  sitePc?: number,
): readonly CpuMmioProfile[] {
  if (mmioProfiles === undefined || mmioProfiles.size === 0 || width === 8) return [];
  const siteMatches: CpuMmioProfile[] = [];
  const genericMatches: CpuMmioProfile[] = [];
  const seenAddr = new Set<number>();
  for (const prof of mmioProfiles.values()) {
    if (
      prof.spaceIndex === spaceIndex &&
      prof.width === width &&
      prof.isWrite === isWrite &&
      prof.inline !== undefined
    ) {
      if (sitePc !== undefined && prof.sitePc === sitePc) {
        siteMatches.push(prof);
        seenAddr.add(prof.addr >>> 0);
        if (siteMatches.length >= 4) return siteMatches;
      } else {
        genericMatches.push(prof);
      }
    }
  }
  for (const prof of genericMatches) {
    if (siteMatches.length >= 4) break;
    const uAddr = prof.addr >>> 0;
    if (seenAddr.has(uAddr)) continue;
    seenAddr.add(uAddr);
    siteMatches.push(prof);
  }
  return siteMatches;
}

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
  flagLocals: ReadonlyMap<number, number>,
): void {
  const fMap = new Array<number>(inline.valKinds.length);
  let n32 = 0;
  let n64 = 0;
  let nf32 = 0;
  let nf64 = 0;
  for (let i = 0; i < inline.valKinds.length; i++) {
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
  const emitFragValGet = (id: number) => emitLocalGet(w, fMap[id]!);
  if (inline.addrValId >= 0) {
    emitAddr();
    emitLocalSet(w, fMap[inline.addrValId]!);
  }
  if (emitData !== undefined && inline.dataValId >= 0) {
    emitData();
    emitLocalSet(w, fMap[inline.dataValId]!);
  }
  const { tape, f64Pool } = inline;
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
        break;
      case CpuOp.CONST_I32:
        if (r === inline.addrValId || (emitData !== undefined && r === inline.dataValId)) {
          break;
        }
        w.i32Const(a);
        emitLocalSet(w, fMap[r]!);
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
        const loc = regLocals.get(a);
        if (loc !== undefined) {
          emitLocalGet(w, loc);
        } else {
          const reg = core.registers[a]!;
          if (reg.constZero) {
            if (reg.kind === 'i32') w.i32Const(0);
            else if (reg.kind === 'i64') w.i64Const(0n);
            else if (reg.kind === 'f32') w.f32Const(0);
            else w.f64Const(0);
          } else {
            emitLoadFromArena(w, reg.type, reg.byteOffset);
          }
        }
        emitLocalSet(w, fMap[r]!);
        break;
      }
      case CpuOp.WRITE_REG: {
        const reg = core.registers[r]!;
        if (reg.constZero) break;
        const loc = regLocals.get(r);
        if (loc !== undefined) {
          emitLocalGet(w, fMap[a]!);
          if (reg.type === 'u8') {
            w.i32Const(0xff);
            w.u8(OP_I32_AND);
          } else if (reg.type === 'u16') {
            w.i32Const(0xffff);
            w.u8(OP_I32_AND);
          }
          emitLocalSet(w, loc);
        } else {
          emitStoreToArena(w, reg.type, reg.byteOffset, () => emitLocalGet(w, fMap[a]!));
        }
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
          emitLocalGet(w, fMap[a]!);
          w.i32Const(1);
          w.u8(OP_I32_AND);
          emitLocalSet(w, loc);
        } else {
          w.i32Const(0);
          emitLocalGet(w, fMap[a]!);
          w.i32Const(1);
          w.u8(OP_I32_AND);
          w.i32Store8(core.flags[r]!.byteOffset);
        }
        break;
      }
      case CpuOp.COPY:
        emitLocalGet(w, fMap[a]!);
        emitLocalSet(w, fMap[r]!);
        break;
      case CpuOp.IF:
        emitLocalGet(w, fMap[a]!);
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
        emitLocalGet(w, fMap[a]!);
        w.i32Const(0);
        w.u8(OP_I32_LT_S);
        w.u8(OP_IF);
        w.u8(VAL_I32);
        w.i32Const(-1);
        w.u8(OP_ELSE);
        emitLocalGet(w, fMap[a]!);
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
        w.i32Const(cycleOff + insnCycles);
        w.u8(OP_CALL);
        w.u32(imports.writePin);
        w.i32Const(1);
        emitLocalSet(w, L.lPinExit);
        w.u8(OP_END);
        w.u8(OP_END);
        break;
      }
      case CpuOp.NOW_PS: {
        const ccb = core.ccbOffset;
        w.i32Const(0);
        w.i64Load(ccb + CCB_BURST_END_PS_OFF);
        emitLocalGet(w, L.lCyclesLeft);
        w.i32Const(blockTotalCycles - (cycleOff + a));
        w.u8(OP_I32_ADD);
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
        emitPureCpuOp(w, op, r, a, b, c, emitFragValGet, fMap[r]!, L);
        break;
    }
  }
  if (emitData === undefined && inline.resultValId >= 0) {
    emitLocalGet(w, fMap[inline.resultValId]!);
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
  flagLocals: ReadonlyMap<number, number>,
  mmioProfiles?: ReadonlyMap<number, CpuMmioProfile>,
  constAddr?: number,
  sitePc?: number,
): void {
  const emitRamLoad = (arenaOffExpr: () => void, staticOffset = 0) => {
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
  };

  const emitSlowRead = () => {
    w.i32Const(space.index);
    emitLocalGet(w, L.lTmpAddr);
    if (width === 8) {
      w.i32Const(cycleOff);
      w.u8(OP_CALL);
      w.u32(imports.mmioRead64);
    } else {
      w.i32Const(width);
      w.i32Const(signed ? 1 : 0);
      w.i32Const(cycleOff);
      w.u8(OP_CALL);
      w.u32(imports.mmioRead32);
    }
  };

  if (constAddr !== undefined) {
    if (space.directMode) {
      emitRamLoad(() => w.i32Const(0), space.directArenaBase + constAddr);
      emitResultSet(w, dstLoc);
      return;
    }
    const range = findStaticRange(space, constAddr, width);
    if (range !== undefined) {
      emitRamLoad(() => w.i32Const(0), range.arenaOffset + (constAddr - range.base));
      emitResultSet(w, dstLoc);
      return;
    }
    w.i32Const(constAddr | 0);
    emitLocalSet(w, L.lTmpAddr);
    const exactProf = findExactMmioProfile(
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
        flagLocals,
      );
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
    emitRamLoad(() => {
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
    emitRamLoad(() => emitLocalGet(w, L.lTmpAddr), space.directArenaBase);
    emitResultSet(w, dstLoc);
    return;
  }

  // Soft-TLB fast path: 1-xor tag+alignment check
  emitLocalGet(w, L.lTmpAddr);
  w.i32Const(space.pageBits);
  w.u8(OP_I32_SHR_U);
  w.i32Const(space.tlbEntries - 1);
  w.u8(OP_I32_AND);
  w.i32Const(4); // * 16 bytes per TLB entry
  w.u8(OP_I32_SHL);
  w.i32Const(space.tlbOffset);
  w.u8(OP_I32_ADD);
  emitLocalTee(w, L.lTmpTlb);
  w.i32Load(TLB_READ_TAG_OFF);

  emitLocalGet(w, L.lTmpAddr);
  const tagCheckMask = ~(space.pageSize - 1) | (width - 1) | 0;
  w.i32Const(tagCheckMask);
  w.u8(OP_I32_AND);
  w.u8(OP_I32_EQ);

  w.u8(OP_IF);
  w.u8(width === 8 ? VAL_I64 : VAL_I32);
  emitRamLoad(() => {
    emitLocalGet(w, L.lTmpAddr);
    emitLocalGet(w, L.lTmpTlb);
    w.i32Load(TLB_ARENA_DELTA_OFF);
    w.u8(OP_I32_ADD);
  });
  w.u8(OP_ELSE);

  const icMatches = collectMatchingProfiles(mmioProfiles, space.index, width, false, sitePc);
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
        flagLocals,
      );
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
    w.i32Load(peer.ccbOffset + 0x3c);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);
    w.i32Const(0);
    w.i32Load(peer.ccbOffset + 0x34);
    w.i32Const(spaceIndex);
    w.u8(OP_I32_EQ);
    w.i32Const(0);
    w.i32Load(peer.ccbOffset + 0x30);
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
    w.i32Store(peer.ccbOffset + 0x3c);
    w.u8(OP_END);
    w.u8(OP_END);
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
  flagLocals: ReadonlyMap<number, number>,
  mmioProfiles?: ReadonlyMap<number, CpuMmioProfile>,
  constAddr?: number,
  sitePc?: number,
): void {
  const emitRamStore = (arenaOffExpr: () => void, staticOffset = 0) => {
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
  };

  const emitSlowWrite = () => {
    w.i32Const(space.index);
    emitLocalGet(w, L.lTmpAddr);
    if (width === 8) {
      emitVal();
      w.i32Const(cycleOff);
      w.u8(OP_CALL);
      w.u32(imports.mmioWrite64);
    } else {
      w.i32Const(width);
      emitVal();
      w.i32Const(cycleOff);
      w.u8(OP_CALL);
      w.u32(imports.mmioWrite32);
    }
  };

  if (constAddr !== undefined) {
    if (space.directMode) {
      if (space.directWritable && !space.directExecutable) {
        emitRamStore(() => w.i32Const(0), space.directArenaBase + constAddr);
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
      if (range.writable && !range.executable) {
        emitRamStore(() => w.i32Const(0), range.arenaOffset + (constAddr - range.base));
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

    w.i32Const(constAddr | 0);
    emitLocalSet(w, L.lTmpAddr);
    const exactProf = findExactMmioProfile(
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
    emitRamStore(() => {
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

  if (space.directMode && space.directWritable && !space.directExecutable) {
    emitRamStore(() => emitLocalGet(w, L.lTmpAddr), space.directArenaBase);
    emitPeerReservationInvalidation(w, layout, core, space.index, L);
    return;
  }

  if (space.directMode) {
    emitSlowWrite();
    return;
  }

  // Soft-TLB fast path
  emitLocalGet(w, L.lTmpAddr);
  w.i32Const(space.pageBits);
  w.u8(OP_I32_SHR_U);
  w.i32Const(space.tlbEntries - 1);
  w.u8(OP_I32_AND);
  w.i32Const(4);
  w.u8(OP_I32_SHL);
  w.i32Const(space.tlbOffset);
  w.u8(OP_I32_ADD);
  emitLocalTee(w, L.lTmpTlb);
  w.i32Load(TLB_WRITE_TAG_OFF);

  emitLocalGet(w, L.lTmpAddr);
  const tagCheckMask = ~(space.pageSize - 1) | (width - 1) | 0;
  w.i32Const(tagCheckMask);
  w.u8(OP_I32_AND);
  w.u8(OP_I32_EQ);

  w.u8(OP_IF);
  w.u8(BLOCK_VOID);
  emitRamStore(() => {
    emitLocalGet(w, L.lTmpAddr);
    emitLocalGet(w, L.lTmpTlb);
    w.i32Load(TLB_ARENA_DELTA_OFF);
    w.u8(OP_I32_ADD);
  });
  w.u8(OP_ELSE);

  const icMatches = collectMatchingProfiles(mmioProfiles, space.index, width, true, sitePc);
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
