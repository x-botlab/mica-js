import { CpuOp, IR_STRIDE } from '../opcodes.js';
import {
  createIdentityAlias,
  isPureOp,
  rewriteOpValRefs,
  type CpuOptContext,
  type CpuOptimizationPass,
} from './context.js';

function isCommutativePureOp(op: CpuOp): boolean {
  switch (op) {
    case CpuOp.ADD_I32:
    case CpuOp.MUL_I32:
    case CpuOp.AND_I32:
    case CpuOp.OR_I32:
    case CpuOp.XOR_I32:
    case CpuOp.EQ_I32:
    case CpuOp.NE_I32:
    case CpuOp.ADD_I64:
    case CpuOp.MUL_I64:
    case CpuOp.AND_I64:
    case CpuOp.OR_I64:
    case CpuOp.XOR_I64:
    case CpuOp.EQ_I64:
    case CpuOp.NE_I64:
      return true;
    default:
      return false;
  }
}

function isOneArgValueOp(op: CpuOp): boolean {
  return (
    op === CpuOp.CONST_I32 ||
    op === CpuOp.CONST_F32 ||
    op === CpuOp.CONST_F64 ||
    (op >= CpuOp.CLZ_I32 && op <= CpuOp.PARITY8) ||
    (op >= CpuOp.CLZ_I64 && op <= CpuOp.EQZ_I64) ||
    op === CpuOp.SQRT_F32 ||
    op === CpuOp.ABS_F32 ||
    op === CpuOp.NEG_F32 ||
    (op >= CpuOp.FLOOR_F32 && op <= CpuOp.NEAREST_F32) ||
    op === CpuOp.SQRT_F64 ||
    op === CpuOp.ABS_F64 ||
    op === CpuOp.NEG_F64 ||
    (op >= CpuOp.FLOOR_F64 && op <= CpuOp.NEAREST_F64) ||
    (op >= CpuOp.WRAP_I64_TO_I32 && op <= CpuOp.BITCAST_F64_TO_I64)
  );
}

/**
 * Straight-line Global Value Numbering / Local Common Subexpression Elimination.
 * Deduplicates pure deterministic SSA expressions (including canonicalized commutative ops),
 * flushing across IF / ELSE / END_IF boundaries so branch-local definitions never leak.
 */
export const localCsePass: CpuOptimizationPass = {
  name: 'local-cse',
  run(ctx: CpuOptContext): boolean {
    const { tape, opCount, valCount } = ctx;
    if (opCount === 0) return false;

    const exprTable = new Map<string, number>();
    const alias = createIdentityAlias(valCount);
    let changed = false;

    for (let i = 0; i < opCount; i++) {
      const base = i * IR_STRIDE;
      const op = tape[base]! as CpuOp;
      if (op === CpuOp.NOP) continue;

      rewriteOpValRefs(tape, base, op, alias);

      if (op === CpuOp.IF || op === CpuOp.ELSE || op === CpuOp.END_IF) {
        exprTable.clear();
        continue;
      }

      const r = tape[base + 1]!;
      const a = tape[base + 2]!;
      const b = tape[base + 3]!;
      const c = tape[base + 4]!;

      if (op === CpuOp.COPY) {
        alias[r] = a;
        tape[base] = CpuOp.NOP;
        ctx.prunedOps++;
        changed = true;
        continue;
      }

      // Skip stateful / non-deterministic / register ops (handled by regForward / directMemForward)
      if (!isPureOp(op) || op === CpuOp.READ_REG || op === CpuOp.READ_FLAG || op === CpuOp.NOW_PS) {
        continue;
      }

      let ka = a;
      let kb = b;
      let kc = c;
      if (isOneArgValueOp(op)) {
        kb = 0;
        kc = 0;
      } else if (op === CpuOp.CONST_I64) {
        kc = 0;
      } else if (isCommutativePureOp(op) && ka > kb) {
        const tmp = ka;
        ka = kb;
        kb = tmp;
      } else if (
        op !== CpuOp.SELECT &&
        op !== CpuOp.FMA_F32 &&
        op !== CpuOp.FMA_F64 &&
        !(op >= CpuOp.UADD_CARRY_I32 && op <= CpuOp.SSUB_OVF_I32)
      ) {
        kc = 0;
      }

      const key = `${op}:${ka}:${kb}:${kc}`;
      const existing = exprTable.get(key);
      if (existing !== undefined) {
        alias[r] = existing;
        tape[base] = CpuOp.NOP;
        ctx.prunedOps++;
        changed = true;
      } else {
        exprTable.set(key, r);
      }
    }

    return changed;
  },
};
