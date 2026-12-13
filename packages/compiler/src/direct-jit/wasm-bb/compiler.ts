import type { LoadKind, StoreKind } from '@mica-js/device-model';
import {
  BLOCK_VOID,
  ByteWriter,
  OP_ELSE,
  OP_END,
  OP_F32_DEMOTE_F64,
  OP_F64_ABS,
  OP_F64_ADD,
  OP_F64_CEIL,
  OP_F64_CONVERT_I32_S,
  OP_F64_CONVERT_I32_U,
  OP_F64_CONVERT_I64_S,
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
  OP_F64_NEG,
  OP_F64_PROMOTE_F32,
  OP_F64_SQRT,
  OP_F64_SUB,
  OP_F64_TRUNC,
  OP_FC_PREFIX,
  OP_I32_ADD,
  OP_I32_AND,
  OP_I32_EQ,
  OP_I32_EQZ,
  OP_I32_GE_S,
  OP_I32_GE_U,
  OP_I32_GT_S,
  OP_I32_GT_U,
  OP_I32_LE_S,
  OP_I32_LE_U,
  OP_I32_LT_S,
  OP_I32_LT_U,
  OP_I32_NE,
  OP_I32_OR,
  OP_I32_SHL,
  OP_I32_SHR_S,
  OP_I32_SHR_U,
  OP_I32_SUB,
  OP_I32_WRAP_I64,
  OP_I32_XOR,
  OP_I64_ADD,
  OP_I64_EQ,
  OP_I64_EXTEND_I32_S,
  OP_I64_EXTEND_I32_U,
  OP_I64_GE_S,
  OP_I64_GT_S,
  OP_I64_LE_S,
  OP_I64_LT_S,
  OP_I64_NE,
  OP_I64_TRUNC_SAT_F64_S,
  OP_IF,
  OP_LOCAL_GET,
  OP_LOCAL_SET,
  OP_LOCAL_TEE,
  OP_RETURN,
  OP_SELECT,
  VAL_F64,
  VAL_I32,
  VAL_I64,
  type ValType,
  WasmModuleBuilder,
} from '../wasm/encode.js';
import {
  BB_EXIT_DEADLINE,
  BB_EXIT_OK,
  BB_EXIT_QUANTUM_DONE,
  BB_EXIT_TRAP_FAULT,
  BB_EXIT_TRAP_MMIO,
  BB_EXIT_TRAP_SMC,
  BB_EXIT_TRAP_SYNC,
  CORE_BUDGET_CYCLES_OFFSET,
  CORE_EXECUTED_CYCLES_OFFSET,
  CORE_FLAGS_OFFSET,
  CORE_FLAG_RUNNABLE,
  CORE_LAST_PAGE_TAG_OFFSET,
  CORE_PC_OFFSET,
  CORE_TIME_PS_OFFSET,
  CORE_TRAP_ADDR_OFFSET,
  HEADER_DEADLINE_PS_OFFSET,
  HEADER_EXIT_PC_OFFSET,
  HEADER_EXIT_REASON_OFFSET,
  PAGE_SHIFT,
  PAGE_TAG_CODE_EXEC,
  PAGE_TAG_MMIO,
  PAGE_TAG_RW_RAM,
  PAGE_TAG_SHARED_SYNC,
  type WasmBlockMemoryLayout,
  type WasmBlockStateKind,
} from './abi.js';
import type { OptimizedWasmBasicBlock, WasmBbOp } from './optimize.js';

export interface CompiledWasmBasicBlock {
  readonly entryPc: number;
  readonly selfPc: number | null;
  readonly wasmBytes: Uint8Array;
  readonly stats: OptimizedWasmBasicBlock['stats'];
}

export type WasmBlockCompileResult =
  | { readonly ok: true; readonly block: CompiledWasmBasicBlock }
  | { readonly ok: false; readonly reason: string };

type ExprValKind = 'bool' | 'i32' | 'u32' | 'f64';

const CANONICAL_F32_NAN_BITS = 0x7fc00000;
const CANONICAL_F64_NAN_BITS = 0x7ff8000000000000n;

function is32BitIntKind(kind: ExprValKind): boolean {
  return kind === 'bool' || kind === 'i32' || kind === 'u32';
}

function isWrappingConsumer(
  consumer: WasmBbOp,
  valueId: number,
  stateByName: ReadonlyMap<string, { readonly kind: WasmBlockStateKind }>,
): boolean {
  switch (consumer.kind) {
    case 'unary':
      return consumer.operator === 'bitNot';
    case 'binary':
      return (
        consumer.operator === 'bitAnd' ||
        consumer.operator === 'bitOr' ||
        consumer.operator === 'bitXor' ||
        consumer.operator === 'shiftLeft' ||
        consumer.operator === 'shiftRight' ||
        consumer.operator === 'shiftRightUnsigned'
      );
    case 'writeState': {
      const slot = stateByName.get(consumer.state);
      return slot?.kind === 'u32' || slot?.kind === 'i32';
    }
    case 'store8':
    case 'store16le':
    case 'store16be':
    case 'store32le':
    case 'store32be':
      return consumer.value === valueId;
    default:
      return false;
  }
}

function collectConsumers(
  ops: readonly WasmBbOp[],
  deferredWrites: readonly { readonly valueOpId: number }[],
  exitTarget: OptimizedWasmBasicBlock['exitTarget'],
): Map<number, { ops: WasmBbOp[]; usedInExitOrDeferred: boolean }> {
  const consumers = new Map<number, { ops: WasmBbOp[]; usedInExitOrDeferred: boolean }>();
  const touch = (id: number): { ops: WasmBbOp[]; usedInExitOrDeferred: boolean } => {
    let entry = consumers.get(id);
    if (!entry) {
      entry = { ops: [], usedInExitOrDeferred: false };
      consumers.set(id, entry);
    }
    return entry;
  };
  const scan = (list: readonly WasmBbOp[]): void => {
    for (const op of list) {
      switch (op.kind) {
        case 'unary':
          touch(op.value).ops.push(op);
          break;
        case 'binary':
          touch(op.left).ops.push(op);
          touch(op.right).ops.push(op);
          break;
        case 'numeric':
          for (const a of op.args) touch(a).ops.push(op);
          break;
        case 'select':
          touch(op.condition).ops.push(op);
          touch(op.yes).ops.push(op);
          touch(op.no).ops.push(op);
          break;
        case 'writeState':
          touch(op.value).ops.push(op);
          break;
        case 'load8':
        case 'load16le':
        case 'load16be':
        case 'load32le':
        case 'load32be':
        case 'loadF32le':
        case 'loadF64le':
          touch(op.offset).ops.push(op);
          break;
        case 'store8':
        case 'store16le':
        case 'store16be':
        case 'store32le':
        case 'store32be':
        case 'storeF32le':
        case 'storeF64le':
          touch(op.offset).ops.push(op);
          touch(op.value).ops.push(op);
          break;
        case 'elapse':
          touch(op.duration).ops.push(op);
          break;
        case 'redirect':
          touch(op.target).ops.push(op);
          touch(op.delay).ops.push(op);
          break;
        case 'if':
          touch(op.condition).ops.push(op);
          scan(op.yes);
          scan(op.no);
          break;
      }
    }
  };
  scan(ops);
  for (const dw of deferredWrites) {
    touch(dw.valueOpId).usedInExitOrDeferred = true;
  }
  if (exitTarget.kind === 'conditional') {
    touch(exitTarget.condition).usedInExitOrDeferred = true;
  } else if (exitTarget.kind === 'dynamic') {
    touch(exitTarget.targetOpId).usedInExitOrDeferred = true;
  }
  return consumers;
}

class BlockCodegen {
  private readonly w = new ByteWriter(1024);
  private readonly locals: ValType[] = [];
  private readonly valLocal = new Map<number, number>();
  private readonly valKind = new Map<number, ExprValKind>();
  private readonly opById = new Map<number, WasmBbOp>();
  private readonly consumers: Map<number, { ops: WasmBbOp[]; usedInExitOrDeferred: boolean }>;

  // Parameter 0 is coreCtxOffset: i32
  private readonly coreCtxLocal = 0;
  private readonly tmpI32A: number;
  private readonly tmpI32B: number;
  private readonly tmpI32C: number;
  private readonly tmpF64A: number;
  private readonly elapsedPsLocal: number;
  private readonly nextPcLocal: number;
  private readonly budgetLocal: number;
  private readonly newTimePsLocal: number;

  constructor(
    private readonly block: OptimizedWasmBasicBlock,
    private readonly layout: WasmBlockMemoryLayout,
  ) {
    this.tmpI32A = this.allocLocal(VAL_I32);
    this.tmpI32B = this.allocLocal(VAL_I32);
    this.tmpI32C = this.allocLocal(VAL_I32);
    this.tmpF64A = this.allocLocal(VAL_F64);
    this.elapsedPsLocal = this.allocLocal(VAL_I64);
    this.nextPcLocal = this.allocLocal(VAL_I32);
    this.budgetLocal = this.allocLocal(VAL_I32);
    this.newTimePsLocal = this.allocLocal(VAL_I64);

    const allOps = [...block.hotOps, ...block.deferredOps];
    const indexOps = (list: readonly WasmBbOp[]): void => {
      for (const op of list) {
        this.opById.set(op.id, op);
        if (op.kind === 'if') {
          indexOps(op.yes);
          indexOps(op.no);
        }
      }
    };
    indexOps(allOps);
    this.consumers = collectConsumers(allOps, block.deferredWrites, block.exitTarget);
  }

  private allocLocal(type: ValType): number {
    const idx = 1 + this.locals.length;
    this.locals.push(type);
    return idx;
  }

  private inferKind(op: WasmBbOp): ExprValKind {
    const cached = this.valKind.get(op.id);
    if (cached !== undefined) return cached;

    let kind: ExprValKind;
    switch (op.kind) {
      case 'constNum': {
        const v = op.value;
        if (Number.isInteger(v) && !Object.is(v, -0)) {
          if (v >= 0 && v <= 0xffffffff) kind = 'u32';
          else if (v >= -2147483648 && v <= 2147483647) kind = 'i32';
          else kind = 'f64';
        } else {
          kind = 'f64';
        }
        break;
      }
      case 'constBool':
        kind = 'bool';
        break;
      case 'readState': {
        const slot = this.layout.stateByName.get(op.state);
        if (!slot) throw new Error(`Unknown state in wasm-bb compiler: ${op.state}`);
        kind = slot.kind;
        break;
      }
      case 'now':
        kind = 'f64';
        break;
      case 'memoryLength':
      case 'load8':
      case 'load16le':
      case 'load16be':
      case 'load32le':
      case 'load32be':
        kind = 'u32';
        break;
      case 'loadF32le':
      case 'loadF64le':
        kind = 'f64';
        break;
      case 'unary':
        if (op.operator === 'not') kind = 'bool';
        else if (op.operator === 'bitNot') kind = 'i32';
        else if (op.operator === 'positive') {
          const inner = this.kindOf(op.value);
          kind = inner === 'bool' ? 'u32' : inner;
        } else {
          kind = 'f64';
        }
        break;
      case 'binary':
        switch (op.operator) {
          case 'equal':
          case 'notEqual':
          case 'lessThan':
          case 'lessThanOrEqual':
          case 'greaterThan':
          case 'greaterThanOrEqual':
            kind = 'bool';
            break;
          case 'bitAnd': {
            const lk = this.kindOf(op.left);
            const rk = this.kindOf(op.right);
            const lo = this.opById.get(op.left);
            const ro = this.opById.get(op.right);
            // Unsigned masks like (x & 0x40000000) stay in [0, 0x7fffffff], fitting u32/i32 equivalently.
            if (
              (lo?.kind === 'constNum' && lo.value >= 0 && lo.value <= 0x7fffffff) ||
              (ro?.kind === 'constNum' && ro.value >= 0 && ro.value <= 0x7fffffff)
            ) {
              kind = lk === 'u32' || rk === 'u32' ? 'u32' : 'i32';
            } else {
              kind = 'i32';
            }
            break;
          }
          case 'bitOr':
          case 'bitXor':
          case 'shiftLeft':
          case 'shiftRight':
            kind = 'i32';
            break;
          case 'shiftRightUnsigned':
            kind = 'u32';
            break;
          case 'add':
          case 'subtract': {
            const lk = this.kindOf(op.left);
            const rk = this.kindOf(op.right);
            if (is32BitIntKind(lk) && is32BitIntKind(rk)) {
              const info = this.consumers.get(op.id);
              const allWrap32 =
                info !== undefined &&
                !info.usedInExitOrDeferred &&
                info.ops.length > 0 &&
                info.ops.every((c) => isWrappingConsumer(c, op.id, this.layout.stateByName));
              kind = allWrap32 ? 'i32' : 'f64';
            } else {
              kind = 'f64';
            }
            break;
          }
          default:
            kind = 'f64';
            break;
        }
        break;
      case 'select': {
        const yk = this.kindOf(op.yes);
        const nk = this.kindOf(op.no);
        if (yk === nk) kind = yk;
        else if (is32BitIntKind(yk) && is32BitIntKind(nk)) {
          kind = yk === 'u32' && nk === 'u32' ? 'u32' : 'i32';
        } else {
          kind = 'f64';
        }
        break;
      }
      case 'numeric':
        if (
          op.builtin === 'isNaN' ||
          op.builtin === 'isFinite' ||
          op.builtin === 'isInteger' ||
          op.builtin === 'isSafeInteger'
        ) {
          kind = 'bool';
        } else {
          kind = 'f64';
        }
        break;
      default:
        kind = 'f64';
        break;
    }

    this.valKind.set(op.id, kind);
    return kind;
  }

  private kindOf(id: number): ExprValKind {
    const cached = this.valKind.get(id);
    if (cached !== undefined) return cached;
    const op = this.opById.get(id);
    if (!op) throw new Error(`Missing op id ${id}`);
    return this.inferKind(op);
  }

  private localFor(id: number): number {
    let idx = this.valLocal.get(id);
    if (idx !== undefined) return idx;
    const kind = this.kindOf(id);
    idx = this.allocLocal(kind === 'f64' ? VAL_F64 : VAL_I32);
    this.valLocal.set(id, idx);
    return idx;
  }

  private emitGet(id: number): void {
    this.w.u8(OP_LOCAL_GET);
    this.w.u32(this.localFor(id));
  }

  private emitAsI32(id: number): void {
    const kind = this.kindOf(id);
    this.emitGet(id);
    if (kind === 'f64') {
      // Exact JS ToInt32 semantics modulo 2^32 for all values up to +/- 2^63.
      this.w.u8(OP_FC_PREFIX);
      this.w.u32(OP_I64_TRUNC_SAT_F64_S);
      this.w.u8(OP_I32_WRAP_I64);
    }
  }

  private emitAsI64(id: number): void {
    const kind = this.kindOf(id);
    this.emitGet(id);
    if (kind === 'u32') {
      this.w.u8(OP_I64_EXTEND_I32_U);
    } else if (kind === 'i32' || kind === 'bool') {
      this.w.u8(OP_I64_EXTEND_I32_S);
    } else {
      this.w.u8(OP_FC_PREFIX);
      this.w.u32(OP_I64_TRUNC_SAT_F64_S);
    }
  }

  private emitAsF64(id: number): void {
    const kind = this.kindOf(id);
    this.emitGet(id);
    if (kind === 'u32') {
      this.w.u8(OP_F64_CONVERT_I32_U);
    } else if (kind === 'i32' || kind === 'bool') {
      this.w.u8(OP_F64_CONVERT_I32_S);
    }
  }

  private emitAsBool(id: number): void {
    const kind = this.kindOf(id);
    this.emitGet(id);
    if (kind === 'bool') return;
    if (kind === 'f64') {
      this.w.f64Const(0);
      this.w.u8(OP_F64_NE);
    } else {
      this.w.i32Const(0);
      this.w.u8(OP_I32_NE);
    }
  }

  private emitTrapReturn(trapCodeExpr: () => void): void {
    // Store diagnostic tag / addr, entryPc, and exit reason, then return trapCode.
    this.w.i32Const(this.layout.headerOffset);
    trapCodeExpr();
    this.w.i32Store(HEADER_EXIT_REASON_OFFSET);

    this.w.i32Const(this.layout.headerOffset);
    this.w.i32Const(this.block.entryPc);
    this.w.i32Store(HEADER_EXIT_PC_OFFSET);

    this.w.u8(OP_LOCAL_GET);
    this.w.u32(this.coreCtxLocal);
    this.w.i32Const(this.block.entryPc);
    this.w.i32Store(CORE_PC_OFFSET);

    const pcSlot = this.layout.stateByName.get(this.block.pcState);
    if (pcSlot) {
      this.emitStoreSlotConst(pcSlot.offset, pcSlot.kind, this.block.entryPc);
    }

    trapCodeExpr();
    this.w.u8(OP_RETURN);
  }

  private emitStoreSlotConst(offset: number, kind: WasmBlockStateKind, value: number): void {
    if (kind === 'f64') {
      this.w.i32Const(offset);
      this.w.f64Const(value);
      this.w.f64Store(0);
    } else {
      this.w.i32Const(offset);
      this.w.i32Const(value | 0);
      this.w.i32Store(0);
    }
  }

  private emitPageAndBoundsCheck(
    memoryName: string,
    offsetId: number,
    accessBytes: number,
    isWrite: boolean,
  ): number {
    const region = this.layout.memoryByName.get(memoryName);
    if (!region) {
      throw new Error(`Unknown memory '${memoryName}' in wasm-bb compiler`);
    }
    const maxStart = region.byteLength - accessBytes;
    if (maxStart < 0) {
      // Static out-of-bounds always faults
      this.w.i32Const(BB_EXIT_TRAP_FAULT);
      this.w.u8(OP_LOCAL_SET);
      this.w.u32(this.tmpI32C);
      this.emitTrapReturn(() => {
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpI32C);
      });
      return region.dataOffset;
    }

    // Store addr -> tmpI32A
    this.emitAsI32(offsetId);
    this.w.u8(OP_LOCAL_TEE);
    this.w.u32(this.tmpI32A);

    // Check unsigned bounds: (u32)addr > maxStart
    this.w.i32Const(maxStart);
    this.w.u8(OP_I32_GT_U);
    this.w.u8(OP_IF);
    this.w.u8(BLOCK_VOID);
    this.w.u8(OP_LOCAL_GET);
    this.w.u32(this.coreCtxLocal);
    this.w.i32Const(0);
    this.w.i32Store(CORE_LAST_PAGE_TAG_OFFSET);
    this.w.u8(OP_LOCAL_GET);
    this.w.u32(this.coreCtxLocal);
    this.w.u8(OP_LOCAL_GET);
    this.w.u32(this.tmpI32A);
    this.w.i32Store(CORE_TRAP_ADDR_OFFSET);
    this.emitTrapReturn(() => this.w.i32Const(BB_EXIT_TRAP_FAULT));
    this.w.u8(OP_END);

    // Check 4KB page tag for page containing start byte (and end byte for multi-byte access)
    const checkPageTag = (pageAddrEmit: () => void): void => {
      pageAddrEmit();
      this.w.i32Const(PAGE_SHIFT);
      this.w.u8(OP_I32_SHR_U);
      this.w.i32Load8U(region.pageTableOffset);
      this.w.u8(OP_LOCAL_TEE);
      this.w.u32(this.tmpI32B);

      if (isWrite) {
        this.w.i32Const(PAGE_TAG_RW_RAM);
        this.w.u8(OP_I32_NE);
      } else {
        // Allowed load tags are 1 (RO_FLASH), 2 (RW_RAM), 3 (CODE_EXEC) => (tag - 1) <=u 2
        this.w.i32Const(1);
        this.w.u8(OP_I32_SUB);
        this.w.i32Const(2);
        this.w.u8(OP_I32_GT_U);
      }
      this.w.u8(OP_IF);
      this.w.u8(BLOCK_VOID);
      this.w.u8(OP_LOCAL_GET);
      this.w.u32(this.coreCtxLocal);
      this.w.u8(OP_LOCAL_GET);
      this.w.u32(this.tmpI32B);
      this.w.i32Store(CORE_LAST_PAGE_TAG_OFFSET);
      this.w.u8(OP_LOCAL_GET);
      this.w.u32(this.coreCtxLocal);
      this.w.u8(OP_LOCAL_GET);
      this.w.u32(this.tmpI32A);
      this.w.i32Store(CORE_TRAP_ADDR_OFFSET);

      // Dispatch trap exit code by page tag
      // tag === MMIO (4) -> BB_EXIT_TRAP_MMIO
      // tag === SHARED_SYNC (5) -> BB_EXIT_TRAP_SYNC
      // isWrite && tag === CODE_EXEC (3) -> BB_EXIT_TRAP_SMC
      // default -> BB_EXIT_TRAP_FAULT
      this.w.u8(OP_LOCAL_GET);
      this.w.u32(this.tmpI32B);
      this.w.i32Const(PAGE_TAG_MMIO);
      this.w.u8(OP_I32_EQ);
      this.w.u8(OP_IF);
      this.w.u8(BLOCK_VOID);
      this.emitTrapReturn(() => this.w.i32Const(BB_EXIT_TRAP_MMIO));
      this.w.u8(OP_END);

      this.w.u8(OP_LOCAL_GET);
      this.w.u32(this.tmpI32B);
      this.w.i32Const(PAGE_TAG_SHARED_SYNC);
      this.w.u8(OP_I32_EQ);
      this.w.u8(OP_IF);
      this.w.u8(BLOCK_VOID);
      this.emitTrapReturn(() => this.w.i32Const(BB_EXIT_TRAP_SYNC));
      this.w.u8(OP_END);

      if (isWrite) {
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpI32B);
        this.w.i32Const(PAGE_TAG_CODE_EXEC);
        this.w.u8(OP_I32_EQ);
        this.w.u8(OP_IF);
        this.w.u8(BLOCK_VOID);
        this.emitTrapReturn(() => this.w.i32Const(BB_EXIT_TRAP_SMC));
        this.w.u8(OP_END);
      }

      this.emitTrapReturn(() => this.w.i32Const(BB_EXIT_TRAP_FAULT));
      this.w.u8(OP_END);
    };

    checkPageTag(() => {
      this.w.u8(OP_LOCAL_GET);
      this.w.u32(this.tmpI32A);
    });
    if (accessBytes > 1) {
      checkPageTag(() => {
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpI32A);
        this.w.i32Const(accessBytes - 1);
        this.w.u8(OP_I32_ADD);
      });
    }

    return region.dataOffset;
  }

  private emitOps(ops: readonly WasmBbOp[]): void {
    for (const op of ops) {
      this.emitOp(op);
    }
  }

  private emitOp(op: WasmBbOp): void {
    switch (op.kind) {
      case 'constNum': {
        const dst = this.localFor(op.id);
        const kind = this.kindOf(op.id);
        if (kind === 'f64') this.w.f64Const(op.value);
        else this.w.i32Const(op.value | 0);
        this.w.u8(OP_LOCAL_SET);
        this.w.u32(dst);
        break;
      }
      case 'constBool': {
        const dst = this.localFor(op.id);
        this.w.i32Const(op.value ? 1 : 0);
        this.w.u8(OP_LOCAL_SET);
        this.w.u32(dst);
        break;
      }
      case 'readState': {
        const slot = this.layout.stateByName.get(op.state);
        if (!slot) throw new Error(`Unknown state ${op.state}`);
        const dst = this.localFor(op.id);
        this.w.i32Const(slot.offset);
        if (slot.kind === 'f64') {
          this.w.f64Load(0);
        } else {
          this.w.i32Load(0);
        }
        this.w.u8(OP_LOCAL_SET);
        this.w.u32(dst);
        break;
      }
      case 'writeState': {
        const slot = this.layout.stateByName.get(op.state);
        if (!slot) throw new Error(`Unknown state ${op.state}`);
        this.emitWriteStateSlot(slot.offset, slot.kind, op.value);
        break;
      }
      case 'now': {
        const dst = this.localFor(op.id);
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.coreCtxLocal);
        this.w.i64Load(CORE_TIME_PS_OFFSET);
        this.w.u8(OP_F64_CONVERT_I64_S);
        this.w.u8(OP_LOCAL_SET);
        this.w.u32(dst);
        break;
      }
      case 'memoryLength': {
        const region = this.layout.memoryByName.get(op.memory);
        if (!region) throw new Error(`Unknown memory ${op.memory}`);
        const dst = this.localFor(op.id);
        this.w.i32Const(region.byteLength | 0);
        this.w.u8(OP_LOCAL_SET);
        this.w.u32(dst);
        break;
      }
      case 'unary': {
        const dst = this.localFor(op.id);
        const kind = this.kindOf(op.id);
        switch (op.operator) {
          case 'not':
            this.emitAsBool(op.value);
            this.w.u8(OP_I32_EQZ);
            break;
          case 'bitNot':
            this.emitAsI32(op.value);
            this.w.i32Const(-1);
            this.w.u8(OP_I32_XOR);
            break;
          case 'positive':
            if (kind === 'f64') this.emitAsF64(op.value);
            else this.emitGet(op.value);
            break;
          case 'negate':
            this.emitAsF64(op.value);
            this.w.u8(OP_F64_NEG);
            break;
        }
        this.w.u8(OP_LOCAL_SET);
        this.w.u32(dst);
        break;
      }
      case 'binary': {
        this.emitBinary(op);
        break;
      }
      case 'numeric': {
        this.emitNumeric(op);
        break;
      }
      case 'select': {
        const dst = this.localFor(op.id);
        const kind = this.kindOf(op.id);
        if (kind === 'f64') {
          this.emitAsF64(op.yes);
          this.emitAsF64(op.no);
        } else {
          this.emitAsI32(op.yes);
          this.emitAsI32(op.no);
        }
        this.emitAsBool(op.condition);
        this.w.u8(OP_SELECT);
        this.w.u8(OP_LOCAL_SET);
        this.w.u32(dst);
        break;
      }
      case 'load8':
      case 'load16le':
      case 'load16be':
      case 'load32le':
      case 'load32be':
      case 'loadF32le':
      case 'loadF64le': {
        this.emitLoad(op);
        break;
      }
      case 'store8':
      case 'store16le':
      case 'store16be':
      case 'store32le':
      case 'store32be':
      case 'storeF32le':
      case 'storeF64le': {
        this.emitStore(op);
        break;
      }
      case 'elapse': {
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.elapsedPsLocal);
        this.emitAsI64(op.duration);
        this.w.u8(OP_I64_ADD);
        this.w.u8(OP_LOCAL_SET);
        this.w.u32(this.elapsedPsLocal);
        break;
      }
      case 'redirect': {
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.elapsedPsLocal);
        this.emitAsI64(op.delay);
        this.w.u8(OP_I64_ADD);
        this.w.u8(OP_LOCAL_SET);
        this.w.u32(this.elapsedPsLocal);
        break;
      }
      case 'if': {
        this.emitAsBool(op.condition);
        this.w.u8(OP_IF);
        this.w.u8(BLOCK_VOID);
        this.emitOps(op.yes);
        if (op.no.length > 0) {
          this.w.u8(OP_ELSE);
          this.emitOps(op.no);
        }
        this.w.u8(OP_END);
        break;
      }
      case 'stop': {
        // Clear RUNNABLE flag and exit quantum cleanly
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.coreCtxLocal);
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.coreCtxLocal);
        this.w.i32Load(CORE_FLAGS_OFFSET);
        this.w.i32Const(~CORE_FLAG_RUNNABLE);
        this.w.u8(OP_I32_AND);
        this.w.i32Store(CORE_FLAGS_OFFSET);

        this.w.i32Const(BB_EXIT_QUANTUM_DONE);
        this.w.u8(OP_RETURN);
        break;
      }
    }
  }

  private emitWriteStateSlot(offset: number, kind: WasmBlockStateKind, valueId: number): void {
    this.w.i32Const(offset);
    if (kind === 'f64') {
      this.emitAsF64(valueId);
      this.w.f64Store(0);
    } else if (kind === 'bool') {
      this.emitAsBool(valueId);
      this.w.i32Store(0);
    } else {
      this.emitAsI32(valueId);
      this.w.i32Store(0);
    }
  }

  private emitBinary(op: Extract<WasmBbOp, { kind: 'binary' }>): void {
    const dst = this.localFor(op.id);
    const kind = this.kindOf(op.id);

    switch (op.operator) {
      case 'bitAnd':
      case 'bitOr':
      case 'bitXor':
      case 'shiftLeft':
      case 'shiftRight':
      case 'shiftRightUnsigned': {
        this.emitAsI32(op.left);
        this.emitAsI32(op.right);
        const code =
          op.operator === 'bitAnd'
            ? OP_I32_AND
            : op.operator === 'bitOr'
              ? OP_I32_OR
              : op.operator === 'bitXor'
                ? OP_I32_XOR
                : op.operator === 'shiftLeft'
                  ? OP_I32_SHL
                  : op.operator === 'shiftRight'
                    ? OP_I32_SHR_S
                    : OP_I32_SHR_U;
        this.w.u8(code);
        break;
      }
      case 'add':
      case 'subtract':
        if (kind === 'i32' || kind === 'u32') {
          this.emitAsI32(op.left);
          this.emitAsI32(op.right);
          this.w.u8(op.operator === 'add' ? OP_I32_ADD : OP_I32_SUB);
        } else {
          this.emitAsF64(op.left);
          this.emitAsF64(op.right);
          this.w.u8(op.operator === 'add' ? OP_F64_ADD : OP_F64_SUB);
        }
        break;
      case 'multiply':
        this.emitAsF64(op.left);
        this.emitAsF64(op.right);
        this.w.u8(OP_F64_MUL);
        break;
      case 'divide':
        this.emitAsF64(op.left);
        this.emitAsF64(op.right);
        this.w.u8(OP_F64_DIV);
        break;
      case 'remainder': {
        // IEEE f64 remainder: a - trunc(a / b) * b
        this.emitAsF64(op.left);
        this.w.u8(OP_LOCAL_TEE);
        this.w.u32(this.tmpF64A);
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpF64A);
        this.emitAsF64(op.right);
        this.w.u8(OP_F64_DIV);
        this.w.u8(OP_F64_TRUNC);
        this.emitAsF64(op.right);
        this.w.u8(OP_F64_MUL);
        this.w.u8(OP_F64_SUB);
        break;
      }
      case 'equal':
      case 'notEqual':
      case 'lessThan':
      case 'lessThanOrEqual':
      case 'greaterThan':
      case 'greaterThanOrEqual': {
        const lk = this.kindOf(op.left);
        const rk = this.kindOf(op.right);
        if (lk === 'f64' || rk === 'f64') {
          this.emitAsF64(op.left);
          this.emitAsF64(op.right);
          const fCode =
            op.operator === 'equal'
              ? OP_F64_EQ
              : op.operator === 'notEqual'
                ? OP_F64_NE
                : op.operator === 'lessThan'
                  ? OP_F64_LT
                  : op.operator === 'lessThanOrEqual'
                    ? OP_F64_LE
                    : op.operator === 'greaterThan'
                      ? OP_F64_GT
                      : OP_F64_GE;
          this.w.u8(fCode);
        } else if (lk === rk) {
          this.emitGet(op.left);
          this.emitGet(op.right);
          const unsigned = lk === 'u32';
          const iCode =
            op.operator === 'equal'
              ? OP_I32_EQ
              : op.operator === 'notEqual'
                ? OP_I32_NE
                : op.operator === 'lessThan'
                  ? unsigned
                    ? OP_I32_LT_U
                    : OP_I32_LT_S
                  : op.operator === 'lessThanOrEqual'
                    ? unsigned
                      ? OP_I32_LE_U
                      : OP_I32_LE_S
                    : op.operator === 'greaterThan'
                      ? unsigned
                        ? OP_I32_GT_U
                        : OP_I32_GT_S
                      : unsigned
                        ? OP_I32_GE_U
                        : OP_I32_GE_S;
          this.w.u8(iCode);
        } else {
          // Mixed signed i32/bool vs unsigned u32: compare accurately via i64 extension
          this.emitAsI64(op.left);
          this.emitAsI64(op.right);
          const i64Code =
            op.operator === 'equal'
              ? OP_I64_EQ
              : op.operator === 'notEqual'
                ? OP_I64_NE
                : op.operator === 'lessThan'
                  ? OP_I64_LT_S
                  : op.operator === 'lessThanOrEqual'
                    ? OP_I64_LE_S
                    : op.operator === 'greaterThan'
                      ? OP_I64_GT_S
                      : OP_I64_GE_S;
          this.w.u8(i64Code);
        }
        break;
      }
      default:
        throw new Error(`Unsupported binary operator in wasm-bb compiler: ${op.operator}`);
    }

    this.w.u8(OP_LOCAL_SET);
    this.w.u32(dst);
  }

  private emitNumeric(op: Extract<WasmBbOp, { kind: 'numeric' }>): void {
    const dst = this.localFor(op.id);
    const a0 = op.args[0];
    if (a0 === undefined) throw new Error(`Missing argument for numeric builtin ${op.builtin}`);

    switch (op.builtin) {
      case 'isNaN':
        this.emitAsF64(a0);
        this.w.u8(OP_LOCAL_TEE);
        this.w.u32(this.tmpF64A);
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpF64A);
        this.w.u8(OP_F64_NE);
        break;
      case 'isFinite':
        // (x - x) == 0 is true iff x is finite
        this.emitAsF64(a0);
        this.w.u8(OP_LOCAL_TEE);
        this.w.u32(this.tmpF64A);
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpF64A);
        this.w.u8(OP_F64_SUB);
        this.w.f64Const(0);
        this.w.u8(OP_F64_EQ);
        break;
      case 'isInteger':
        // isFinite(x) && trunc(x) == x
        this.emitAsF64(a0);
        this.w.u8(OP_LOCAL_TEE);
        this.w.u32(this.tmpF64A);
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpF64A);
        this.w.u8(OP_F64_SUB);
        this.w.f64Const(0);
        this.w.u8(OP_F64_EQ);
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpF64A);
        this.w.u8(OP_F64_TRUNC);
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpF64A);
        this.w.u8(OP_F64_EQ);
        this.w.u8(OP_I32_AND);
        break;
      case 'isSafeInteger':
        // isInteger(x) && abs(x) <= 9007199254740991
        this.emitAsF64(a0);
        this.w.u8(OP_LOCAL_TEE);
        this.w.u32(this.tmpF64A);
        this.w.u8(OP_F64_TRUNC);
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpF64A);
        this.w.u8(OP_F64_EQ);
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpF64A);
        this.w.u8(OP_F64_ABS);
        this.w.f64Const(9007199254740991);
        this.w.u8(OP_F64_LE);
        this.w.u8(OP_I32_AND);
        break;
      case 'abs':
      case 'floor':
      case 'ceil':
      case 'trunc':
      case 'sqrt': {
        this.emitAsF64(a0);
        const code =
          op.builtin === 'abs'
            ? OP_F64_ABS
            : op.builtin === 'floor'
              ? OP_F64_FLOOR
              : op.builtin === 'ceil'
                ? OP_F64_CEIL
                : op.builtin === 'trunc'
                  ? OP_F64_TRUNC
                  : OP_F64_SQRT;
        this.w.u8(code);
        break;
      }
      case 'round': {
        // JS Math.round: floor(x + 0.5) for finite x when x < 0 or x >= 0 (preserves -0 for [-0.5, -0])
        this.emitAsF64(a0);
        this.w.u8(OP_LOCAL_TEE);
        this.w.u32(this.tmpF64A);
        this.w.f64Const(0.5);
        this.w.u8(OP_F64_ADD);
        this.w.u8(OP_F64_FLOOR);
        break;
      }
      case 'min':
      case 'max': {
        if (op.args.length === 0) {
          this.w.f64Const(op.builtin === 'min' ? Infinity : -Infinity);
        } else {
          this.emitAsF64(a0);
          for (let i = 1; i < op.args.length; i++) {
            this.emitAsF64(op.args[i]!);
            this.w.u8(op.builtin === 'min' ? OP_F64_MIN : OP_F64_MAX);
          }
        }
        break;
      }
      default:
        throw new Error(`Unsupported numeric builtin in wasm-bb compiler: ${op.builtin}`);
    }

    this.w.u8(OP_LOCAL_SET);
    this.w.u32(dst);
  }

  private emitLoad(op: Extract<WasmBbOp, { kind: LoadKind }>): void {
    const size =
      op.kind === 'load8'
        ? 1
        : op.kind === 'load16le' || op.kind === 'load16be'
          ? 2
          : op.kind === 'loadF64le'
            ? 8
            : 4;
    const dataOffset = this.emitPageAndBoundsCheck(op.memory, op.offset, size, false);
    const dst = this.localFor(op.id);

    this.w.u8(OP_LOCAL_GET);
    this.w.u32(this.tmpI32A);
    switch (op.kind) {
      case 'load8':
        this.w.i32Load8U(dataOffset, 0);
        break;
      case 'load16le':
        this.w.i32Load16U(dataOffset, 0);
        break;
      case 'load16be':
        this.w.i32Load16U(dataOffset, 0);
        this.w.u8(OP_LOCAL_TEE);
        this.w.u32(this.tmpI32B);
        this.w.i32Const(0xff);
        this.w.u8(OP_I32_AND);
        this.w.i32Const(8);
        this.w.u8(OP_I32_SHL);
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpI32B);
        this.w.i32Const(8);
        this.w.u8(OP_I32_SHR_U);
        this.w.u8(OP_I32_OR);
        break;
      case 'load32le':
        this.w.i32Load(dataOffset, 0);
        break;
      case 'load32be':
        this.w.i32Load(dataOffset, 0);
        this.w.u8(OP_LOCAL_SET);
        this.w.u32(this.tmpI32B);
        // Byte swap tmpI32B
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpI32B);
        this.w.i32Const(24);
        this.w.u8(OP_I32_SHL);

        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpI32B);
        this.w.i32Const(0xff00);
        this.w.u8(OP_I32_AND);
        this.w.i32Const(8);
        this.w.u8(OP_I32_SHL);
        this.w.u8(OP_I32_OR);

        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpI32B);
        this.w.i32Const(8);
        this.w.u8(OP_I32_SHR_U);
        this.w.i32Const(0xff00);
        this.w.u8(OP_I32_AND);
        this.w.u8(OP_I32_OR);

        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpI32B);
        this.w.i32Const(24);
        this.w.u8(OP_I32_SHR_U);
        this.w.u8(OP_I32_OR);
        break;
      case 'loadF32le':
        this.w.f32Load(dataOffset, 0);
        this.w.u8(OP_F64_PROMOTE_F32);
        break;
      case 'loadF64le':
        this.w.f64Load(dataOffset, 0);
        break;
    }

    this.w.u8(OP_LOCAL_SET);
    this.w.u32(dst);
  }

  private emitStore(op: Extract<WasmBbOp, { kind: StoreKind }>): void {
    const size =
      op.kind === 'store8'
        ? 1
        : op.kind === 'store16le' || op.kind === 'store16be'
          ? 2
          : op.kind === 'storeF64le'
            ? 8
            : 4;
    const dataOffset = this.emitPageAndBoundsCheck(op.memory, op.offset, size, true);

    switch (op.kind) {
      case 'store8':
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpI32A);
        this.emitAsI32(op.value);
        this.w.i32Store8(dataOffset, 0);
        break;
      case 'store16le':
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpI32A);
        this.emitAsI32(op.value);
        this.w.i32Store16(dataOffset, 0);
        break;
      case 'store16be':
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpI32A);
        this.emitAsI32(op.value);
        this.w.u8(OP_LOCAL_TEE);
        this.w.u32(this.tmpI32B);
        this.w.i32Const(0xff);
        this.w.u8(OP_I32_AND);
        this.w.i32Const(8);
        this.w.u8(OP_I32_SHL);
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpI32B);
        this.w.i32Const(8);
        this.w.u8(OP_I32_SHR_U);
        this.w.i32Const(0xff);
        this.w.u8(OP_I32_AND);
        this.w.u8(OP_I32_OR);
        this.w.i32Store16(dataOffset, 0);
        break;
      case 'store32le':
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpI32A);
        this.emitAsI32(op.value);
        this.w.i32Store(dataOffset, 0);
        break;
      case 'store32be':
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpI32A);
        this.emitAsI32(op.value);
        this.w.u8(OP_LOCAL_SET);
        this.w.u32(this.tmpI32B);

        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpI32B);
        this.w.i32Const(24);
        this.w.u8(OP_I32_SHL);
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpI32B);
        this.w.i32Const(0xff00);
        this.w.u8(OP_I32_AND);
        this.w.i32Const(8);
        this.w.u8(OP_I32_SHL);
        this.w.u8(OP_I32_OR);
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpI32B);
        this.w.i32Const(8);
        this.w.u8(OP_I32_SHR_U);
        this.w.i32Const(0xff00);
        this.w.u8(OP_I32_AND);
        this.w.u8(OP_I32_OR);
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpI32B);
        this.w.i32Const(24);
        this.w.u8(OP_I32_SHR_U);
        this.w.u8(OP_I32_OR);

        this.w.i32Store(dataOffset, 0);
        break;
      case 'storeF32le':
        this.emitAsF64(op.value);
        this.w.u8(OP_LOCAL_TEE);
        this.w.u32(this.tmpF64A);
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpF64A);
        this.w.u8(OP_F64_NE);
        this.w.u8(OP_IF);
        this.w.u8(BLOCK_VOID);
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpI32A);
        this.w.i32Const(CANONICAL_F32_NAN_BITS | 0);
        this.w.i32Store(dataOffset, 0);
        this.w.u8(OP_ELSE);
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpI32A);
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpF64A);
        this.w.u8(OP_F32_DEMOTE_F64);
        this.w.f32Store(dataOffset, 0);
        this.w.u8(OP_END);
        break;
      case 'storeF64le':
        this.emitAsF64(op.value);
        this.w.u8(OP_LOCAL_TEE);
        this.w.u32(this.tmpF64A);
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpF64A);
        this.w.u8(OP_F64_NE);
        this.w.u8(OP_IF);
        this.w.u8(BLOCK_VOID);
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpI32A);
        this.w.i64Const(CANONICAL_F64_NAN_BITS);
        this.w.i64Store(dataOffset, 0);
        this.w.u8(OP_ELSE);
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpI32A);
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.tmpF64A);
        this.w.f64Store(dataOffset, 0);
        this.w.u8(OP_END);
        break;
    }
  }

  compile(): Uint8Array {
    // elapsedPs starts at 0
    this.w.i64Const(0n);
    this.w.u8(OP_LOCAL_SET);
    this.w.u32(this.elapsedPsLocal);

    // 1. Hot basic block body
    this.emitOps(this.block.hotOps);

    // 2. Update timePs, executedCycles, budgetCycles
    this.w.u8(OP_LOCAL_GET);
    this.w.u32(this.coreCtxLocal);
    this.w.u8(OP_LOCAL_GET);
    this.w.u32(this.coreCtxLocal);
    this.w.i64Load(CORE_TIME_PS_OFFSET);
    this.w.u8(OP_LOCAL_GET);
    this.w.u32(this.elapsedPsLocal);
    this.w.u8(OP_I64_ADD);
    this.w.u8(OP_LOCAL_TEE);
    this.w.u32(this.newTimePsLocal);
    this.w.i64Store(CORE_TIME_PS_OFFSET);

    this.w.u8(OP_LOCAL_GET);
    this.w.u32(this.coreCtxLocal);
    this.w.u8(OP_LOCAL_GET);
    this.w.u32(this.coreCtxLocal);
    this.w.i64Load(CORE_EXECUTED_CYCLES_OFFSET);
    this.w.i64Const(BigInt(this.block.stepCount));
    this.w.u8(OP_I64_ADD);
    this.w.i64Store(CORE_EXECUTED_CYCLES_OFFSET);

    this.w.u8(OP_LOCAL_GET);
    this.w.u32(this.coreCtxLocal);
    this.w.u8(OP_LOCAL_GET);
    this.w.u32(this.coreCtxLocal);
    this.w.i32Load(CORE_BUDGET_CYCLES_OFFSET);
    this.w.i32Const(this.block.stepCount);
    this.w.u8(OP_I32_SUB);
    this.w.u8(OP_LOCAL_TEE);
    this.w.u32(this.budgetLocal);
    this.w.i32Store(CORE_BUDGET_CYCLES_OFFSET);

    // 3. Resolve & store nextPc in CORE_PC_OFFSET + pcState slot
    if (this.block.exitTarget.kind === 'constant') {
      this.w.i32Const(this.block.exitTarget.targetPc | 0);
    } else if (this.block.exitTarget.kind === 'conditional') {
      this.w.i32Const(this.block.exitTarget.truePc | 0);
      this.w.i32Const(this.block.exitTarget.falsePc | 0);
      this.emitAsBool(this.block.exitTarget.condition);
      this.w.u8(OP_SELECT);
    } else {
      this.emitAsI32(this.block.exitTarget.targetOpId);
    }
    this.w.u8(OP_LOCAL_SET);
    this.w.u32(this.nextPcLocal);

    this.w.u8(OP_LOCAL_GET);
    this.w.u32(this.coreCtxLocal);
    this.w.u8(OP_LOCAL_GET);
    this.w.u32(this.nextPcLocal);
    this.w.i32Store(CORE_PC_OFFSET);

    const pcSlot = this.layout.stateByName.get(this.block.pcState);
    if (pcSlot) {
      this.w.i32Const(pcSlot.offset);
      if (pcSlot.kind === 'f64') {
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.nextPcLocal);
        this.w.u8(OP_F64_CONVERT_I32_U);
        this.w.f64Store(0);
      } else {
        this.w.u8(OP_LOCAL_GET);
        this.w.u32(this.nextPcLocal);
        this.w.i32Store(0);
      }
    }

    // 4. Cold exit materialization for self-edge sunk flag writes
    if (this.block.deferredWrites.length > 0 && this.block.selfPc !== null) {
      this.w.u8(OP_LOCAL_GET);
      this.w.u32(this.nextPcLocal);
      this.w.i32Const(this.block.selfPc | 0);
      this.w.u8(OP_I32_EQ);
      this.w.u8(OP_IF);
      this.w.u8(BLOCK_VOID);
      this.w.u8(OP_LOCAL_GET);
      this.w.u32(this.budgetLocal);
      this.w.i32Const(0);
      this.w.u8(OP_I32_GT_S);
      this.w.u8(OP_IF);
      this.w.u8(BLOCK_VOID);
      this.w.u8(OP_LOCAL_GET);
      this.w.u32(this.newTimePsLocal);
      this.w.i32Const(this.layout.headerOffset);
      this.w.i64Load(HEADER_DEADLINE_PS_OFFSET);
      this.w.u8(OP_I64_LT_S);
      this.w.u8(OP_IF);
      this.w.u8(BLOCK_VOID);
      this.w.i32Const(BB_EXIT_OK);
      this.w.u8(OP_RETURN);
      this.w.u8(OP_END);
      this.w.u8(OP_END);
      this.w.u8(OP_END);

      this.emitOps(this.block.deferredOps);
      for (const dw of this.block.deferredWrites) {
        const slot = this.layout.stateByName.get(dw.state);
        if (!slot) throw new Error(`Unknown deferred state ${dw.state}`);
        this.emitWriteStateSlot(slot.offset, slot.kind, dw.valueOpId);
      }
    }

    // 5. Return deadline / quantum / ok status
    this.w.u8(OP_LOCAL_GET);
    this.w.u32(this.newTimePsLocal);
    this.w.i32Const(this.layout.headerOffset);
    this.w.i64Load(HEADER_DEADLINE_PS_OFFSET);
    this.w.u8(OP_I64_GE_S);
    this.w.u8(OP_IF);
    this.w.u8(BLOCK_VOID);
    this.w.i32Const(BB_EXIT_DEADLINE);
    this.w.u8(OP_RETURN);
    this.w.u8(OP_END);

    this.w.u8(OP_LOCAL_GET);
    this.w.u32(this.budgetLocal);
    this.w.i32Const(0);
    this.w.u8(OP_I32_LE_S);
    this.w.u8(OP_IF);
    this.w.u8(BLOCK_VOID);
    this.w.i32Const(BB_EXIT_QUANTUM_DONE);
    this.w.u8(OP_RETURN);
    this.w.u8(OP_END);

    this.w.i32Const(BB_EXIT_OK);
    // WasmModuleBuilder appends final OP_END

    const builder = new WasmModuleBuilder();
    builder.importMemory('env', 'mem', this.layout.wasmPages);
    const fnIdx = builder.addFunction([VAL_I32], [VAL_I32], this.locals, this.w);
    builder.exportFunction('step', fnIdx);
    return builder.finish();
  }
}

/**
 * Compiles an optimized `wasm-bb` basic block into a standalone Wasm module exporting `step(coreCtxOffset: i32) -> i32`.
 */
export function compileWasmBasicBlock(
  block: OptimizedWasmBasicBlock,
  layout: WasmBlockMemoryLayout,
): WasmBlockCompileResult {
  try {
    for (const stateName of block.usedStates) {
      if (!layout.stateByName.has(stateName)) {
        return {
          ok: false,
          reason: `State '${stateName}' missing from WasmBlockMemoryLayout`,
        };
      }
    }
    const gen = new BlockCodegen(block, layout);
    const wasmBytes = gen.compile();
    return {
      ok: true,
      block: {
        entryPc: block.entryPc,
        selfPc: block.selfPc,
        wasmBytes,
        stats: block.stats,
      },
    };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}
