import { CpuOp, IR_STRIDE } from '../opcodes.js';
import {
  hasValArgA,
  hasValArgB,
  hasValArgC,
  isValueOp,
  type CpuOptContext,
  type CpuOptimizationPass,
} from './context.js';

/**
 * Compacts out NOP operations, densely renumbers live SSA ValueIDs (0..newValCount-1),
 * and patches structured IF / ELSE op-index jump targets cleanly.
 */
export const compactPass: CpuOptimizationPass = {
  name: 'compact',
  run(ctx: CpuOptContext): boolean {
    const { tape, opCount, valCount, valKinds } = ctx;
    if (opCount === 0) return false;

    let liveOps = 0;
    for (let i = 0; i < opCount; i++) {
      if (tape[i * IR_STRIDE] !== CpuOp.NOP) liveOps++;
    }

    // Even when liveOps === opCount, renumber if there are dead valIds (unlikely, check quickly)
    const valMap = new Int32Array(valCount).fill(-1);
    const newValKinds = new Uint8Array(valCount);
    let newValCount = 0;
    let valsNeedRenumber = false;

    for (let i = 0; i < opCount; i++) {
      const base = i * IR_STRIDE;
      const op = tape[base]! as CpuOp;
      if (op === CpuOp.NOP) continue;
      if (isValueOp(op)) {
        const oldR = tape[base + 1]!;
        const mapped = newValCount++;
        valMap[oldR] = mapped;
        newValKinds[mapped] = valKinds[oldR]!;
        if (mapped !== oldR) valsNeedRenumber = true;
      }
    }

    if (liveOps === opCount && !valsNeedRenumber) {
      return false;
    }

    const newTape = new Int32Array(liveOps * IR_STRIDE);
    const ifStack: { ifOpIdx: number; elseOpIdx: number }[] = [];
    let outIdx = 0;

    for (let i = 0; i < opCount; i++) {
      const inBase = i * IR_STRIDE;
      const op = tape[inBase]! as CpuOp;
      if (op === CpuOp.NOP) continue;

      const outBase = outIdx * IR_STRIDE;
      let r = tape[inBase + 1]!;
      let a = tape[inBase + 2]!;
      let b = tape[inBase + 3]!;
      let c = tape[inBase + 4]!;

      if (isValueOp(op)) r = valMap[r]!;
      if (hasValArgA(op) && a >= 0) a = valMap[a]!;
      if (hasValArgB(op) && b >= 0) b = valMap[b]!;
      if (hasValArgC(op) && c >= 0) c = valMap[c]!;

      if (op === CpuOp.TRAP) {
        if (b >= 0) b = valMap[b]!;
        if (c >= 0) c = valMap[c]!;
      } else if (op === CpuOp.ATOMIC_CMPSWAP) {
        const cu = c >>> 0;
        const repl = valMap[cu >>> 12]!;
        c = (repl << 12) | (cu & 0xfff) | 0;
      }

      newTape[outBase] = op;
      newTape[outBase + 1] = r;
      newTape[outBase + 2] = a;
      newTape[outBase + 3] = b;
      newTape[outBase + 4] = c;

      if (op === CpuOp.IF) {
        ifStack.push({ ifOpIdx: outIdx, elseOpIdx: -1 });
      } else if (op === CpuOp.ELSE) {
        const top = ifStack[ifStack.length - 1]!;
        top.elseOpIdx = outIdx;
        newTape[top.ifOpIdx * IR_STRIDE + 3] = outIdx;
      } else if (op === CpuOp.END_IF) {
        const top = ifStack.pop()!;
        newTape[top.ifOpIdx * IR_STRIDE + 4] = outIdx;
        if (top.elseOpIdx >= 0) {
          newTape[top.elseOpIdx * IR_STRIDE + 3] = outIdx;
        } else {
          newTape[top.ifOpIdx * IR_STRIDE + 3] = outIdx;
        }
      }

      outIdx++;
    }

    ctx.tape = newTape;
    ctx.opCount = liveOps;
    ctx.valCount = newValCount;
    ctx.valKinds = newValKinds.subarray(0, newValCount);
    return true;
  },
};
