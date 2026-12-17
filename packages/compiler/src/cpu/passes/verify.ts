import { CpuOp, IR_STRIDE } from '../opcodes.js';
import type { CpuArenaLayout, CpuBlock } from '../types.js';
import { hasValArgA, hasValArgB, hasValArgC, isValueOp } from './context.js';

function isTerminatorOp(op: CpuOp): boolean {
  return (
    op === CpuOp.FALLTHROUGH ||
    op === CpuOp.BRANCH ||
    op === CpuOp.COND_BRANCH ||
    op === CpuOp.JUMP ||
    op === CpuOp.SLEEP ||
    op === CpuOp.HALT ||
    op === CpuOp.TRAP
  );
}

/**
 * Structural & SSA integrity verifier for CpuBlock IR.
 * Catches invalid value indices, cross-branch IF/ELSE scope leaks, unbalanced control flow,
 * out-of-range reg/flag/space/pin/f64Pool indices, and missing terminators.
 */
export function verifyCpuBlock(layout: CpuArenaLayout, block: CpuBlock): void {
  const core = layout.cores[block.coreIndex];
  if (core === undefined) {
    throw new Error(`verifyCpuBlock: invalid coreIndex ${block.coreIndex}`);
  }
  if (!Number.isInteger(block.totalCycles) || block.totalCycles <= 0) {
    throw new Error(`verifyCpuBlock: invalid totalCycles ${block.totalCycles}`);
  }
  if (!Number.isInteger(block.instructionCount) || block.instructionCount <= 0) {
    throw new Error(`verifyCpuBlock: invalid instructionCount ${block.instructionCount}`);
  }
  if (block.opCount * IR_STRIDE > block.tape.length) {
    throw new Error(
      `verifyCpuBlock: opCount ${block.opCount} exceeds tape length ${block.tape.length}`,
    );
  }
  if (block.valCount > block.valKinds.length) {
    throw new Error(
      `verifyCpuBlock: valCount ${block.valCount} exceeds valKinds length ${block.valKinds.length}`,
    );
  }

  const defScope = new Int32Array(block.valCount).fill(-1);
  let nextScopeId = 1;
  const activeScopes = new Set<number>([0]);
  const ifStack: {
    readonly ifOpIdx: number;
    readonly elseOrEndOpIdx: number;
    readonly endOpIdx: number;
    branchScopeId: number;
    sawElse: boolean;
  }[] = [];

  const checkValUse = (valId: number, opIdx: number, slot: string) => {
    if (valId < 0 || valId >= block.valCount) {
      throw new Error(`verifyCpuBlock: op#${opIdx} ${slot} valId ${valId} out of bounds`);
    }
    const scope = defScope[valId]!;
    if (scope < 0 || !activeScopes.has(scope)) {
      throw new Error(
        `verifyCpuBlock: op#${opIdx} ${slot} valId ${valId} used before def or leaked across IF/ELSE`,
      );
    }
  };

  let lastNonNopOp = CpuOp.NOP;

  for (let i = 0; i < block.opCount; i++) {
    const base = i * IR_STRIDE;
    const op = block.tape[base]! as CpuOp;
    const r = block.tape[base + 1]!;
    const a = block.tape[base + 2]!;
    const b = block.tape[base + 3]!;
    const c = block.tape[base + 4]!;

    if (op === CpuOp.NOP) continue;
    lastNonNopOp = op;

    if (op === CpuOp.IF) {
      checkValUse(a, i, 'IF.cond');
      const scopeId = nextScopeId++;
      activeScopes.add(scopeId);
      ifStack.push({
        ifOpIdx: i,
        elseOrEndOpIdx: b,
        endOpIdx: c,
        branchScopeId: scopeId,
        sawElse: false,
      });
      continue;
    }

    if (op === CpuOp.ELSE) {
      const top = ifStack[ifStack.length - 1];
      if (top === undefined || top.sawElse) {
        throw new Error(`verifyCpuBlock: unexpected ELSE at op#${i}`);
      }
      if (top.elseOrEndOpIdx !== i) {
        throw new Error(
          `verifyCpuBlock: IF#${top.ifOpIdx} elseOrEndOpIdx (${top.elseOrEndOpIdx}) !== ELSE#${i}`,
        );
      }
      if (b !== top.endOpIdx) {
        throw new Error(`verifyCpuBlock: ELSE#${i} endOpIdx (${b}) !== ${top.endOpIdx}`);
      }
      activeScopes.delete(top.branchScopeId);
      const elseScopeId = nextScopeId++;
      activeScopes.add(elseScopeId);
      top.branchScopeId = elseScopeId;
      top.sawElse = true;
      continue;
    }

    if (op === CpuOp.END_IF) {
      const top = ifStack.pop();
      if (top === undefined) {
        throw new Error(`verifyCpuBlock: unmatched END_IF at op#${i}`);
      }
      if (top.endOpIdx !== i || (!top.sawElse && top.elseOrEndOpIdx !== i)) {
        throw new Error(`verifyCpuBlock: IF#${top.ifOpIdx} jump targets mismatch END_IF#${i}`);
      }
      activeScopes.delete(top.branchScopeId);
      continue;
    }

    if (hasValArgA(op) && a >= 0) checkValUse(a, i, 'argA');
    if (hasValArgB(op) && b >= 0) checkValUse(b, i, 'argB');
    if (hasValArgC(op) && c >= 0) checkValUse(c, i, 'argC');

    if (op === CpuOp.TRAP) {
      if (b >= 0) checkValUse(b, i, 'trap.arg0');
      if (c >= 0) checkValUse(c, i, 'trap.arg1');
    } else if (op === CpuOp.ATOMIC_CMPSWAP) {
      checkValUse(c >>> 12, i, 'cmpswap.repl');
    }

    if (op === CpuOp.READ_REG && (a < 0 || a >= core.registers.length)) {
      throw new Error(`verifyCpuBlock: op#${i} invalid READ_REG index ${a}`);
    }
    if (op === CpuOp.WRITE_REG && (r < 0 || r >= core.registers.length)) {
      throw new Error(`verifyCpuBlock: op#${i} invalid WRITE_REG index ${r}`);
    }
    if (op === CpuOp.READ_FLAG && (a < 0 || a >= core.flags.length)) {
      throw new Error(`verifyCpuBlock: op#${i} invalid READ_FLAG index ${a}`);
    }
    if (op === CpuOp.WRITE_FLAG && (r < 0 || r >= core.flags.length)) {
      throw new Error(`verifyCpuBlock: op#${i} invalid WRITE_FLAG index ${r}`);
    }
    if ((op === CpuOp.LOAD || op === CpuOp.LOAD_LINK) && (b < 0 || b >= layout.spaces.length)) {
      throw new Error(`verifyCpuBlock: op#${i} invalid load spaceIndex ${b}`);
    }
    if (op === CpuOp.STORE && (r < 0 || r >= layout.spaces.length)) {
      throw new Error(`verifyCpuBlock: op#${i} invalid store spaceIndex ${r}`);
    }
    if (op === CpuOp.STORE_COND || op === CpuOp.ATOMIC_CMPSWAP) {
      const sIdx = (c >>> 4) & 0xff;
      if (sIdx < 0 || sIdx >= layout.spaces.length) {
        throw new Error(`verifyCpuBlock: op#${i} invalid atomic spaceIndex ${sIdx}`);
      }
    }
    if (op === CpuOp.MEM_COPY) {
      const srcIdx = r & 0xff;
      const dstIdx = (r >>> 8) & 0xff;
      if (srcIdx < 0 || srcIdx >= layout.spaces.length) {
        throw new Error(`verifyCpuBlock: op#${i} invalid memCopy srcSpaceIndex ${srcIdx}`);
      }
      if (dstIdx < 0 || dstIdx >= layout.spaces.length) {
        throw new Error(`verifyCpuBlock: op#${i} invalid memCopy dstSpaceIndex ${dstIdx}`);
      }
    }
    if (op === CpuOp.READ_PIN && (a < 0 || a >= layout.pins.length)) {
      throw new Error(`verifyCpuBlock: op#${i} invalid READ_PIN index ${a}`);
    }
    if (op === CpuOp.WRITE_PIN) {
      if (r < 0 || r >= layout.pins.length) {
        throw new Error(`verifyCpuBlock: op#${i} invalid WRITE_PIN index ${r}`);
      }
      if (b >= block.f64Count) {
        throw new Error(`verifyCpuBlock: op#${i} WRITE_PIN f64Pool index ${b} out of bounds`);
      }
    }
    if (op === CpuOp.CONST_F64 && (a < 0 || a >= block.f64Count)) {
      throw new Error(`verifyCpuBlock: op#${i} CONST_F64 f64Pool index ${a} out of bounds`);
    }

    if (isValueOp(op)) {
      if (r < 0 || r >= block.valCount) {
        throw new Error(`verifyCpuBlock: op#${i} def valId ${r} out of bounds`);
      }
      const curScope = ifStack.length > 0 ? ifStack[ifStack.length - 1]!.branchScopeId : 0;
      defScope[r] = curScope;
    }
  }

  if (ifStack.length !== 0) {
    throw new Error(`verifyCpuBlock: unclosed IF blocks (${ifStack.length})`);
  }
  if (!isTerminatorOp(lastNonNopOp)) {
    throw new Error(`verifyCpuBlock: missing terminator op (last op=${lastNonNopOp})`);
  }
}
