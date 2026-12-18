import { CpuOp, IR_STRIDE } from '../opcodes.js';
import {
  buildAliasGroups,
  hasValArgA,
  hasValArgB,
  hasValArgC,
  isPureOp,
  type CpuOptContext,
  type CpuOptimizationPass,
} from './context.js';

/**
 * Backward Dead-Flag, Dead-Register, and Dead-Pure-SSA Elimination pass.
 */
export const dcePass: CpuOptimizationPass = {
  name: 'dce',
  run(ctx: CpuOptContext): boolean {
    const { layout, core, tape, opCount, valCount } = ctx;
    if (opCount === 0) return false;

    const regCount = core.registers.length;
    const flagCount = core.flags.length;
    const aliasGroups = buildAliasGroups(core);

    const usedVal = new Uint8Array(valCount);
    const liveReg = new Uint8Array(regCount).fill(1);
    const liveFlag = new Uint8Array(flagCount).fill(1);
    const mayExitAtMark = new Uint8Array(opCount);
    let pendingExit = false;
    for (let i = 0; i < opCount; i++) {
      const base = i * IR_STRIDE;
      const op = tape[base]! as CpuOp;
      if (
        op === CpuOp.WRITE_PIN ||
        op === CpuOp.LOAD_LINK ||
        op === CpuOp.STORE_COND ||
        op === CpuOp.ATOMIC_CMPSWAP ||
        op === CpuOp.MEM_COPY
      ) {
        pendingExit = true;
      } else if (op === CpuOp.LOAD) {
        const sp = layout.spaces[tape[base + 3]!]!;
        if (!sp.directMode || sp.unmappedFault) pendingExit = true;
      } else if (op === CpuOp.STORE) {
        const sp = layout.spaces[tape[base + 1]!]!;
        if (!sp.directMode || sp.unmappedFault) pendingExit = true;
      } else if (op === CpuOp.INSN_MARK && pendingExit) {
        mayExitAtMark[i] = 1;
      }
    }

    const markAllLive = () => {
      liveReg.fill(1);
      liveFlag.fill(1);
    };

    let insideIfDepth = 0;
    let changed = false;

    for (let i = opCount - 1; i >= 0; i--) {
      const base = i * IR_STRIDE;
      const op = tape[base]! as CpuOp;
      const r = tape[base + 1]!;
      const a = tape[base + 2]!;
      const b = tape[base + 3]!;
      const c = tape[base + 4]!;

      if (op === CpuOp.NOP) continue;
      if (op === CpuOp.INSN_MARK) {
        if (mayExitAtMark[i] !== 0) markAllLive();
        continue;
      }

      if (op === CpuOp.END_IF) {
        insideIfDepth++;
        markAllLive();
        continue;
      }
      if (op === CpuOp.ELSE) {
        markAllLive();
        continue;
      }
      if (op === CpuOp.IF) {
        insideIfDepth--;
        markAllLive();
        if (a >= 0) usedVal[a] = 1;
        continue;
      }

      if (
        op === CpuOp.TRAP ||
        op === CpuOp.SLEEP ||
        op === CpuOp.HALT ||
        op === CpuOp.BRANCH ||
        op === CpuOp.COND_BRANCH ||
        op === CpuOp.JUMP ||
        op === CpuOp.FALLTHROUGH
      ) {
        markAllLive();
        if (op === CpuOp.COND_BRANCH || op === CpuOp.JUMP) usedVal[a] = 1;
        else if (op === CpuOp.TRAP) {
          if (b >= 0) usedVal[b] = 1;
          if (c >= 0) usedVal[c] = 1;
        }
        continue;
      }

      if (op === CpuOp.WRITE_FLAG) {
        if (insideIfDepth === 0 && liveFlag[r] === 0) {
          tape[base] = CpuOp.NOP;
          ctx.prunedOps++;
          changed = true;
          continue;
        }
        if (insideIfDepth === 0) liveFlag[r] = 0;
        usedVal[a] = 1;
        continue;
      }

      if (op === CpuOp.READ_FLAG) {
        if (usedVal[r] === 0) {
          tape[base] = CpuOp.NOP;
          ctx.prunedOps++;
          changed = true;
          continue;
        }
        liveFlag[a] = 1;
        continue;
      }

      if (op === CpuOp.WRITE_REG) {
        const grp = aliasGroups[r]!;
        let anyLive = false;
        for (let k = 0; k < grp.length; k++) {
          if (liveReg[grp[k]!] !== 0) {
            anyLive = true;
            break;
          }
        }
        if (insideIfDepth === 0 && !anyLive) {
          tape[base] = CpuOp.NOP;
          ctx.prunedOps++;
          changed = true;
          continue;
        }
        if (insideIfDepth === 0 && grp.length === 1) {
          liveReg[r] = 0;
        }
        usedVal[a] = 1;
        continue;
      }

      if (op === CpuOp.READ_REG) {
        if (usedVal[r] === 0) {
          tape[base] = CpuOp.NOP;
          ctx.prunedOps++;
          changed = true;
          continue;
        }
        const grp = aliasGroups[a]!;
        for (let k = 0; k < grp.length; k++) liveReg[grp[k]!] = 1;
        continue;
      }

      if (op === CpuOp.LOAD) {
        const sp = layout.spaces[b]!;
        if (!sp.directMode || sp.unmappedFault) markAllLive();
        usedVal[a] = 1;
        continue;
      }

      if (op === CpuOp.LOAD_LINK) {
        markAllLive();
        usedVal[a] = 1;
        continue;
      }

      if (op === CpuOp.STORE) {
        const sp = layout.spaces[r]!;
        if (!sp.directMode || sp.unmappedFault) markAllLive();
        usedVal[a] = 1;
        usedVal[b] = 1;
        continue;
      }

      if (op === CpuOp.STORE_COND || op === CpuOp.ATOMIC_CMPSWAP) {
        markAllLive();
        usedVal[a] = 1;
        usedVal[b] = 1;
        if (op === CpuOp.ATOMIC_CMPSWAP) usedVal[c >>> 12] = 1;
        continue;
      }

      if (op === CpuOp.MEM_COPY) {
        markAllLive();
        usedVal[a] = 1;
        usedVal[b] = 1;
        usedVal[c] = 1;
        continue;
      }

      if (op === CpuOp.WRITE_PIN) {
        usedVal[a] = 1;
        continue;
      }

      if (op === CpuOp.READ_PIN || op === CpuOp.NOW_PS) {
        if (usedVal[r] === 0 && isPureOp(op)) {
          tape[base] = CpuOp.NOP;
          ctx.prunedOps++;
          changed = true;
        }
        continue;
      }

      if (isPureOp(op)) {
        if (usedVal[r] === 0) {
          tape[base] = CpuOp.NOP;
          ctx.prunedOps++;
          changed = true;
          continue;
        }
        if (hasValArgA(op) && a >= 0) usedVal[a] = 1;
        if (hasValArgB(op) && b >= 0) usedVal[b] = 1;
        if (hasValArgC(op) && c >= 0) usedVal[c] = 1;
      }
    }

    return changed;
  },
};
