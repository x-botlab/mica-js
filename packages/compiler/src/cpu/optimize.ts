import { IR_STRIDE, CpuOp, unpackMemBigEndian, unpackMemWidth } from './opcodes.js';
import type { CpuArenaLayout, CpuBlock, CpuLoopFoldPlan } from './types.js';

function isValueOp(op: CpuOp): boolean {
  switch (op) {
    case CpuOp.CONST_I32:
    case CpuOp.CONST_I64:
    case CpuOp.CONST_F32:
    case CpuOp.CONST_F64:
    case CpuOp.READ_REG:
    case CpuOp.READ_FLAG:
    case CpuOp.LOAD:
    case CpuOp.LOAD_LINK:
    case CpuOp.STORE_COND:
    case CpuOp.ATOMIC_CMPSWAP:
    case CpuOp.READ_PIN:
    case CpuOp.NOW_PS:
    case CpuOp.SELECT:
    case CpuOp.COPY:
      return true;
    default:
      return op >= CpuOp.ADD_I32 && op <= CpuOp.BITCAST_F64_TO_I64;
  }
}

function isPureOp(op: CpuOp): boolean {
  switch (op) {
    case CpuOp.LOAD:
    case CpuOp.LOAD_LINK:
    case CpuOp.STORE_COND:
    case CpuOp.ATOMIC_CMPSWAP:
    case CpuOp.READ_PIN:
      return false;
    default:
      return isValueOp(op);
  }
}

function hasValArgA(op: CpuOp): boolean {
  if (op >= CpuOp.ADD_I32 && op <= CpuOp.BITCAST_F64_TO_I64) return true;
  switch (op) {
    case CpuOp.WRITE_REG:
    case CpuOp.WRITE_FLAG:
    case CpuOp.SELECT:
    case CpuOp.IF:
    case CpuOp.LOAD:
    case CpuOp.STORE:
    case CpuOp.LOAD_LINK:
    case CpuOp.STORE_COND:
    case CpuOp.ATOMIC_CMPSWAP:
    case CpuOp.WRITE_PIN:
    case CpuOp.COND_BRANCH:
    case CpuOp.JUMP:
    case CpuOp.COPY:
      return true;
    default:
      return false;
  }
}

function hasValArgB(op: CpuOp): boolean {
  if (op >= CpuOp.ADD_I32 && op <= CpuOp.ROTR_I32) return true;
  if (op >= CpuOp.UADD_CARRY_I32 && op <= CpuOp.GEU_I32) return true;
  if (op >= CpuOp.ADD_I64 && op <= CpuOp.ROTR_I64) return true;
  if (op >= CpuOp.EQ_I64 && op <= CpuOp.GEU_I64) return true;
  if (op >= CpuOp.ADD_F32 && op <= CpuOp.DIV_F32) return true;
  if (op === CpuOp.FMA_F32 || op === CpuOp.MIN_F32 || op === CpuOp.MAX_F32) return true;
  if (op >= CpuOp.EQ_F32 && op <= CpuOp.GE_F32) return true;
  if (op >= CpuOp.ADD_F64 && op <= CpuOp.DIV_F64) return true;
  if (op === CpuOp.FMA_F64 || op === CpuOp.MIN_F64 || op === CpuOp.MAX_F64) return true;
  if (op >= CpuOp.EQ_F64 && op <= CpuOp.GE_F64) return true;
  switch (op) {
    case CpuOp.SELECT:
    case CpuOp.STORE:
    case CpuOp.STORE_COND:
    case CpuOp.ATOMIC_CMPSWAP:
      return true;
    default:
      return false;
  }
}

function hasValArgC(op: CpuOp): boolean {
  switch (op) {
    case CpuOp.UADD_CARRY_I32:
    case CpuOp.SADD_OVF_I32:
    case CpuOp.USUB_BORROW_I32:
    case CpuOp.SSUB_OVF_I32:
    case CpuOp.FMA_F32:
    case CpuOp.FMA_F64:
    case CpuOp.SELECT:
      return true;
    default:
      return false;
  }
}

function evalConstBinaryI32(op: CpuOp, a: number, b: number): number | undefined {
  const ia = a | 0;
  const ib = b | 0;
  const ua = a >>> 0;
  const ub = b >>> 0;
  switch (op) {
    case CpuOp.ADD_I32:
      return (ia + ib) | 0;
    case CpuOp.SUB_I32:
      return (ia - ib) | 0;
    case CpuOp.MUL_I32:
      return Math.imul(ia, ib);
    case CpuOp.AND_I32:
      return ia & ib;
    case CpuOp.OR_I32:
      return ia | ib;
    case CpuOp.XOR_I32:
      return ia ^ ib;
    case CpuOp.SHL_I32:
      return ia << (ib & 31);
    case CpuOp.SHRU_I32:
      return (ua >>> (ib & 31)) | 0;
    case CpuOp.SHRS_I32:
      return ia >> (ib & 31);
    case CpuOp.EQ_I32:
      return ia === ib ? 1 : 0;
    case CpuOp.NE_I32:
      return ia !== ib ? 1 : 0;
    case CpuOp.LTS_I32:
      return ia < ib ? 1 : 0;
    case CpuOp.LTU_I32:
      return ua < ub ? 1 : 0;
    case CpuOp.GTS_I32:
      return ia > ib ? 1 : 0;
    case CpuOp.GTU_I32:
      return ua > ub ? 1 : 0;
    case CpuOp.LES_I32:
      return ia <= ib ? 1 : 0;
    case CpuOp.LEU_I32:
      return ua <= ub ? 1 : 0;
    case CpuOp.GES_I32:
      return ia >= ib ? 1 : 0;
    case CpuOp.GEU_I32:
      return ua >= ub ? 1 : 0;
    default:
      return undefined;
  }
}

/**
 * Optimizes a decoded CpuBlock in place (producing a fresh pruned block):
 * 1. Forward constant folding, constZero folding & copy propagation
 * 2. Backward Dead-Flag & Dead-Register Elimination (DFE) + dead pure SSA pruning
 * 3. Closed-form self-loop & linear memory-fill recognition
 */
export function optimizeCpuBlock(layout: CpuArenaLayout, block: CpuBlock): CpuBlock {
  const core = layout.cores[block.coreIndex]!;
  const opCount = block.opCount;
  const valCount = block.valCount;
  const tape = block.tape.slice();

  const alias = new Int32Array(valCount);
  for (let i = 0; i < valCount; i++) alias[i] = i;
  const isConstI32 = new Uint8Array(valCount);
  const constI32 = new Int32Array(valCount);

  const resolve = (id: number): number => {
    let cur = id;
    while (cur >= 0 && alias[cur] !== cur) cur = alias[cur]!;
    return cur;
  };

  let prunedOps = 0;
  let insideIfDepth = 0;

  // ---- Pass 1: Forward Constant Folding & Copy Propagation ----
  for (let i = 0; i < opCount; i++) {
    const base = i * IR_STRIDE;
    const op = tape[base]! as CpuOp;

    if (op === CpuOp.IF) insideIfDepth++;
    else if (op === CpuOp.END_IF) insideIfDepth--;

    if (hasValArgA(op) && tape[base + 2]! >= 0) tape[base + 2] = resolve(tape[base + 2]!);
    if (hasValArgB(op) && tape[base + 3]! >= 0) tape[base + 3] = resolve(tape[base + 3]!);
    if (hasValArgC(op) && tape[base + 4]! >= 0) tape[base + 4] = resolve(tape[base + 4]!);
    if (op === CpuOp.TRAP) {
      if (tape[base + 3]! >= 0) tape[base + 3] = resolve(tape[base + 3]!);
      if (tape[base + 4]! >= 0) tape[base + 4] = resolve(tape[base + 4]!);
    } else if (op === CpuOp.ATOMIC_CMPSWAP) {
      const c = tape[base + 4]! >>> 0;
      const repl = resolve(c >>> 12);
      tape[base + 4] = (repl << 12) | (c & 0xfff) | 0;
    }

    const r = tape[base + 1]!;
    const a = tape[base + 2]!;
    const b = tape[base + 3]!;

    if (op === CpuOp.CONST_I32) {
      isConstI32[r] = 1;
      constI32[r] = a;
    } else if (op === CpuOp.COPY) {
      alias[r] = a;
      if (isConstI32[a]) {
        isConstI32[r] = 1;
        constI32[r] = constI32[a]!;
      }
      tape[base] = CpuOp.NOP;
      prunedOps++;
    } else if (op === CpuOp.READ_REG) {
      const reg = core.registers[a]!;
      if (reg.constZero) {
        if (reg.kind === 'i32') {
          tape[base] = CpuOp.CONST_I32;
          tape[base + 2] = 0;
          isConstI32[r] = 1;
          constI32[r] = 0;
        } else if (reg.kind === 'i64') {
          tape[base] = CpuOp.CONST_I64;
          tape[base + 2] = 0;
          tape[base + 3] = 0;
        }
      }
    } else if (op === CpuOp.WRITE_REG) {
      if (core.registers[r]!.constZero) {
        tape[base] = CpuOp.NOP;
        prunedOps++;
      }
    } else if (op >= CpuOp.ADD_I32 && op <= CpuOp.GEU_I32) {
      if (op >= CpuOp.CLZ_I32 && op <= CpuOp.PARITY8) {
        if (isConstI32[a]) {
          const av = constI32[a]!;
          let res: number | undefined;
          if (op === CpuOp.ZEXT8_I32) res = av & 0xff;
          else if (op === CpuOp.ZEXT16_I32) res = av & 0xffff;
          else if (op === CpuOp.SEXT8_I32) res = (av << 24) >> 24;
          else if (op === CpuOp.SEXT16_I32) res = (av << 16) >> 16;
          else if (op === CpuOp.EQZ_I32) res = av === 0 ? 1 : 0;
          else if (op === CpuOp.CLZ_I32) res = Math.clz32(av);
          if (res !== undefined) {
            tape[base] = CpuOp.CONST_I32;
            tape[base + 2] = res | 0;
            tape[base + 3] = 0;
            isConstI32[r] = 1;
            constI32[r] = res | 0;
          }
        }
      } else if (op >= CpuOp.UADD_CARRY_I32 && op <= CpuOp.SSUB_OVF_I32) {
        // Leave carry/overflow ops unless all inputs constant
      } else if (isConstI32[a] && isConstI32[b]) {
        const res = evalConstBinaryI32(op, constI32[a]!, constI32[b]!);
        if (res !== undefined) {
          tape[base] = CpuOp.CONST_I32;
          tape[base + 2] = res;
          tape[base + 3] = 0;
          isConstI32[r] = 1;
          constI32[r] = res;
        }
      } else if (isConstI32[b]) {
        const bv = constI32[b]!;
        if (
          ((op === CpuOp.ADD_I32 ||
            op === CpuOp.SUB_I32 ||
            op === CpuOp.OR_I32 ||
            op === CpuOp.XOR_I32 ||
            op === CpuOp.SHL_I32 ||
            op === CpuOp.SHRU_I32 ||
            op === CpuOp.SHRS_I32) &&
            bv === 0) ||
          (op === CpuOp.AND_I32 && bv === -1) ||
          (op === CpuOp.MUL_I32 && bv === 1)
        ) {
          alias[r] = a;
          tape[base] = CpuOp.NOP;
          prunedOps++;
        } else if ((op === CpuOp.AND_I32 || op === CpuOp.MUL_I32) && bv === 0) {
          tape[base] = CpuOp.CONST_I32;
          tape[base + 2] = 0;
          tape[base + 3] = 0;
          isConstI32[r] = 1;
          constI32[r] = 0;
        }
      } else if (isConstI32[a]) {
        const av = constI32[a]!;
        if (
          ((op === CpuOp.ADD_I32 || op === CpuOp.OR_I32 || op === CpuOp.XOR_I32) && av === 0) ||
          (op === CpuOp.AND_I32 && av === -1) ||
          (op === CpuOp.MUL_I32 && av === 1)
        ) {
          alias[r] = b;
          tape[base] = CpuOp.NOP;
          prunedOps++;
        } else if ((op === CpuOp.AND_I32 || op === CpuOp.MUL_I32) && av === 0) {
          tape[base] = CpuOp.CONST_I32;
          tape[base + 2] = 0;
          tape[base + 3] = 0;
          isConstI32[r] = 1;
          constI32[r] = 0;
        }
      }
    } else if (op === CpuOp.SELECT && isConstI32[a]) {
      const chosen = constI32[a]! !== 0 ? b : tape[base + 4]!;
      alias[r] = chosen;
      if (isConstI32[chosen]) {
        isConstI32[r] = 1;
        constI32[r] = constI32[chosen]!;
      }
      tape[base] = CpuOp.NOP;
      prunedOps++;
    }
  }

  // ---- Pass 2: Backward Dead-Flag & Dead-Register Elimination + Dead SSA Pruning ----
  const regCount = core.registers.length;
  const flagCount = core.flags.length;
  const liveReg = new Uint8Array(regCount);
  const liveFlag = new Uint8Array(flagCount);
  liveReg.fill(1);
  liveFlag.fill(1);

  // Build register alias-group adjacency so writing/reading an alias marks base + siblings live
  const aliasGroup: number[][] = Array.from({ length: regCount }, (_, i) => [i]);
  for (let i = 0; i < regCount; i++) {
    const reg = core.registers[i]!;
    if (reg.aliasBaseIndex >= 0) {
      const baseIdx = reg.aliasBaseIndex;
      aliasGroup[baseIdx]!.push(i);
      aliasGroup[i] = aliasGroup[baseIdx]!;
    }
  }

  const markAllLive = () => {
    liveReg.fill(1);
    liveFlag.fill(1);
  };

  // Track if-depth conservatively: any reg/flag read inside an IF stays live across IF entry
  const regUsedInIf: Uint8Array[] = [];
  const flagUsedInIf: Uint8Array[] = [];
  const usedVal = new Uint8Array(valCount);

  const hasFaultingSpace = layout.spaces.some((s) => s.unmappedFault);
  insideIfDepth = 0;

  for (let i = opCount - 1; i >= 0; i--) {
    const base = i * IR_STRIDE;
    const op = tape[base]! as CpuOp;
    const r = tape[base + 1]!;
    const a = tape[base + 2]!;
    const b = tape[base + 3]!;
    const c = tape[base + 4]!;

    if (op === CpuOp.NOP || op === CpuOp.INSN_MARK) continue;

    if (op === CpuOp.END_IF) {
      // Entering an IF block backwards: keep current outer liveness conservatively
      insideIfDepth++;
      regUsedInIf.push(liveReg.slice());
      flagUsedInIf.push(liveFlag.slice());
      markAllLive();
      continue;
    }
    if (op === CpuOp.ELSE) {
      // Between ELSE and IF: re-seed conservative outer liveness
      markAllLive();
      continue;
    }
    if (op === CpuOp.IF) {
      insideIfDepth--;
      const savedReg = regUsedInIf.pop();
      const savedFlag = flagUsedInIf.pop();
      if (savedReg !== undefined && savedFlag !== undefined) {
        // Union any read observed inside IF with outer saved liveness? Since we marked all live inside IF,
        // wait: conservative safe approach is markAllLive() across IF unless we track per-branch;
        // marking all live on IF entry is 100% sound and zero-risk while straight-line blocks get full DFE!
        markAllLive();
      }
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
        prunedOps++;
        continue;
      }
      if (insideIfDepth === 0) liveFlag[r] = 0;
      usedVal[a] = 1;
      continue;
    }

    if (op === CpuOp.READ_FLAG) {
      if (usedVal[r] === 0) {
        tape[base] = CpuOp.NOP;
        prunedOps++;
        continue;
      }
      liveFlag[a] = 1;
      continue;
    }

    if (op === CpuOp.WRITE_REG) {
      const grp = aliasGroup[r]!;
      const anyLive = grp.some((idx) => liveReg[idx] !== 0);
      if (insideIfDepth === 0 && !anyLive) {
        tape[base] = CpuOp.NOP;
        prunedOps++;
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
        prunedOps++;
        continue;
      }
      for (const idx of aliasGroup[a]!) liveReg[idx] = 1;
      continue;
    }

    if (op === CpuOp.LOAD || op === CpuOp.LOAD_LINK) {
      // Preserve LOAD even if result unused when unmappedFault could trap; mark operands used.
      if (hasFaultingSpace) markAllLive();
      usedVal[a] = 1;
      continue;
    }

    if (op === CpuOp.STORE || op === CpuOp.STORE_COND || op === CpuOp.ATOMIC_CMPSWAP) {
      if (hasFaultingSpace) markAllLive();
      usedVal[a] = 1;
      usedVal[b] = 1;
      if (op === CpuOp.ATOMIC_CMPSWAP) usedVal[c >>> 12] = 1;
      continue;
    }

    if (op === CpuOp.WRITE_PIN) {
      usedVal[a] = 1;
      continue;
    }

    if (op === CpuOp.READ_PIN || op === CpuOp.NOW_PS) {
      if (usedVal[r] === 0 && isPureOp(op)) {
        tape[base] = CpuOp.NOP;
        prunedOps++;
      }
      continue;
    }

    if (isPureOp(op)) {
      if (usedVal[r] === 0) {
        tape[base] = CpuOp.NOP;
        prunedOps++;
        continue;
      }
      if (hasValArgA(op) && a >= 0) usedVal[a] = 1;
      if (hasValArgB(op) && b >= 0) usedVal[b] = 1;
      if (hasValArgC(op) && c >= 0) usedVal[c] = 1;
    }
  }

  // ---- Pass 3: Closed-Form Self-Loop & Linear Memory-Fill Recognizer ----
  const loopFold = recognizeLoopFold(
    layout,
    core,
    tape,
    opCount,
    block.entryPc,
    block.totalCycles,
    block,
  );

  return {
    ...block,
    tape,
    prunedOps: block.prunedOps + prunedOps,
    ...(loopFold !== undefined ? { loopFold } : {}),
  };
}

function recognizeLoopFold(
  layout: CpuArenaLayout,
  core: CpuArenaLayout['cores'][number],
  tape: Int32Array,
  opCount: number,
  entryPc: number,
  loopCycles: number,
  block: CpuBlock,
): CpuLoopFoldPlan | undefined {
  if (
    block.hasDynamicJump ||
    block.hasExternalCalls ||
    block.hasFaultingTrap ||
    loopCycles <= 0 ||
    opCount === 0
  ) {
    return undefined;
  }

  const lastBase = (opCount - 1) * IR_STRIDE;
  const termOp = tape[lastBase]! as CpuOp;

  // Scan straight-line body for structural eligibility
  const regWrites: { regIdx: number; valId: number }[] = [];
  const memLoads: number[] = [];
  const memStores: {
    spaceIdx: number;
    width: number;
    bigEndian: boolean;
    addrId: number;
    valId: number;
  }[] = [];
  const valDefOp = new Map<number, number>(); // valId -> opIdx

  for (let i = 0; i < opCount - 1; i++) {
    const base = i * IR_STRIDE;
    const op = tape[base]! as CpuOp;
    if (op === CpuOp.NOP || op === CpuOp.INSN_MARK) continue;
    if (
      op === CpuOp.IF ||
      op === CpuOp.ELSE ||
      op === CpuOp.END_IF ||
      op === CpuOp.WRITE_PIN ||
      op === CpuOp.READ_PIN ||
      op === CpuOp.NOW_PS ||
      op === CpuOp.LOAD_LINK ||
      op === CpuOp.STORE_COND ||
      op === CpuOp.ATOMIC_CMPSWAP ||
      op === CpuOp.BRANCH ||
      op === CpuOp.COND_BRANCH ||
      op === CpuOp.JUMP ||
      op === CpuOp.SLEEP ||
      op === CpuOp.HALT ||
      op === CpuOp.TRAP
    ) {
      return undefined;
    }
    if (op === CpuOp.LOAD) {
      memLoads.push(i);
    } else if (op === CpuOp.STORE) {
      const flags = tape[base + 4]!;
      memStores.push({
        spaceIdx: tape[base + 1]!,
        width: unpackMemWidth(flags),
        bigEndian: unpackMemBigEndian(flags),
        addrId: tape[base + 2]!,
        valId: tape[base + 3]!,
      });
    } else if (op === CpuOp.WRITE_REG) {
      regWrites.push({ regIdx: tape[base + 1]!, valId: tape[base + 2]! });
    } else if (isValueOp(op)) {
      valDefOp.set(tape[base + 1]!, i);
    }
  }

  // Case 1: Pure Spin Loop (b .)
  if (
    termOp === CpuOp.BRANCH &&
    tape[lastBase + 2]! >>> 0 === entryPc &&
    regWrites.length === 0 &&
    memLoads.length === 0 &&
    memStores.length === 0
  ) {
    return { kind: 'spin', loopCycles };
  }

  if (memLoads.length > 0 || memStores.length > 1) return undefined;
  if (termOp !== CpuOp.COND_BRANCH) return undefined;

  const condId = tape[lastBase + 2]!;
  const truePc = tape[lastBase + 3]! >>> 0;
  const falsePc = tape[lastBase + 4]! >>> 0;
  if (truePc !== entryPc || falsePc === entryPc) return undefined;

  // Helper: check if valId represents `(READ_REG(regIdx) + step) & mask`
  const matchAffineUpdate = (
    valId: number,
  ): { regIdx: number; step: number; mask: number } | undefined => {
    let cur = valId;
    let mask = 0xffff_ffff;
    let opIdx = valDefOp.get(cur);
    if (opIdx === undefined) return undefined;
    let base = opIdx * IR_STRIDE;
    let op = tape[base]! as CpuOp;

    if (op === CpuOp.AND_I32 || op === CpuOp.ZEXT8_I32 || op === CpuOp.ZEXT16_I32) {
      if (op === CpuOp.ZEXT8_I32) {
        mask = 0xff;
        cur = tape[base + 2]!;
      } else if (op === CpuOp.ZEXT16_I32) {
        mask = 0xffff;
        cur = tape[base + 2]!;
      } else {
        const rhsIdx = valDefOp.get(tape[base + 3]!);
        if (rhsIdx !== undefined && tape[rhsIdx * IR_STRIDE] === CpuOp.CONST_I32) {
          mask = tape[rhsIdx * IR_STRIDE + 2]! >>> 0;
          cur = tape[base + 2]!;
        } else {
          return undefined;
        }
      }
      opIdx = valDefOp.get(cur);
      if (opIdx === undefined) return undefined;
      base = opIdx * IR_STRIDE;
      op = tape[base]! as CpuOp;
    }

    if (op !== CpuOp.ADD_I32 && op !== CpuOp.SUB_I32) return undefined;
    const lhsIdx = valDefOp.get(tape[base + 2]!);
    const rhsIdx = valDefOp.get(tape[base + 3]!);
    if (lhsIdx === undefined || rhsIdx === undefined) return undefined;
    if (tape[lhsIdx * IR_STRIDE] !== CpuOp.READ_REG) return undefined;
    if (tape[rhsIdx * IR_STRIDE] !== CpuOp.CONST_I32) return undefined;
    const regIdx = tape[lhsIdx * IR_STRIDE + 2]!;
    const imm = tape[rhsIdx * IR_STRIDE + 2]! | 0;
    const step = op === CpuOp.ADD_I32 ? imm : -imm | 0;
    if (step !== 1 && step !== -1 && memStores.length === 0) return undefined;
    return { regIdx, step, mask: mask >>> 0 };
  };

  // Match exit condition `NE_I32(counterVal, CONST_I32(limit))`
  const condIdx = valDefOp.get(condId);
  if (condIdx === undefined) return undefined;
  const condBase = condIdx * IR_STRIDE;
  if (tape[condBase] !== CpuOp.NE_I32) return undefined;
  const cmpLhs = tape[condBase + 2]!;
  const cmpRhsIdx = valDefOp.get(tape[condBase + 3]!);
  if (cmpRhsIdx === undefined || tape[cmpRhsIdx * IR_STRIDE] !== CpuOp.CONST_I32) return undefined;
  const limit = tape[cmpRhsIdx * IR_STRIDE + 2]! >>> 0;

  // Locate counter register write
  let cntWrite: { regIdx: number; step: number; mask: number } | undefined;
  for (const w of regWrites) {
    if (w.regIdx === core.pcRegIndex) continue;
    const reg = core.registers[w.regIdx]!;
    if (reg.kind !== 'i32' || reg.aliasBaseIndex >= 0 || reg.constZero) continue;
    if (w.valId === cmpLhs) {
      const m = matchAffineUpdate(w.valId);
      if (m !== undefined && m.regIdx === w.regIdx) {
        cntWrite = m;
        break;
      }
    }
  }
  if (cntWrite === undefined) return undefined;
  // Currently closed-form supports unit counter steps (+1 / -1) with power-of-2 mask
  if (cntWrite.step !== 1 && cntWrite.step !== -1) return undefined;
  const maskPlus1 = cntWrite.mask + 1;
  if ((cntWrite.mask & maskPlus1) !== 0 && cntWrite.mask !== 0xffff_ffff) return undefined;

  // Case 2: Pure Affine Register Countdown/Countup Loop
  if (memStores.length === 0) {
    // Allow only the single counter write (other non-PC writes disallowed)
    const nonPcWrites = regWrites.filter((w) => w.regIdx !== core.pcRegIndex);
    if (nonPcWrites.length !== 1) return undefined;
    return {
      kind: 'affine',
      regIndex: cntWrite.regIdx,
      step: cntWrite.step,
      limit,
      mask: cntWrite.mask,
      loopCycles,
    };
  }

  // Case 3: Affine Linear Memory-Fill Loop (1 store + optional pointer update)
  const store = memStores[0]!;
  if (store.bigEndian || (store.width !== 1 && store.width !== 2 && store.width !== 4)) {
    return undefined;
  }
  const nonPcWrites = regWrites.filter((w) => w.regIdx !== core.pcRegIndex);
  if (nonPcWrites.length !== 2) return undefined;
  const ptrWriteRaw = nonPcWrites.find((w) => w.regIdx !== cntWrite!.regIdx);
  if (ptrWriteRaw === undefined) return undefined;
  const ptrReg = core.registers[ptrWriteRaw.regIdx]!;
  if (ptrReg.kind !== 'i32' || ptrReg.aliasBaseIndex >= 0 || ptrReg.constZero) return undefined;

  // Pointer must advance by +width per iteration (`store` uses pre-increment READ_REG(ptrReg))
  const ptrUpd = matchAffineUpdate(ptrWriteRaw.valId);
  if (ptrUpd === undefined || ptrUpd.regIdx !== ptrWriteRaw.regIdx || ptrUpd.mask !== 0xffff_ffff) {
    return undefined;
  }
  if (ptrUpd.step !== store.width) return undefined;

  const addrDefIdx = valDefOp.get(store.addrId);
  if (
    addrDefIdx === undefined ||
    tape[addrDefIdx * IR_STRIDE] !== CpuOp.READ_REG ||
    tape[addrDefIdx * IR_STRIDE + 2] !== ptrWriteRaw.regIdx
  ) {
    return undefined;
  }

  // Stored value must be a loop-invariant constant or unmodified register
  const valDefIdx = valDefOp.get(store.valId);
  if (valDefIdx === undefined) return undefined;
  const valOp = tape[valDefIdx * IR_STRIDE]!;
  let valueIsConst = false;
  let valueConst = 0;
  let valueRegIndex = -1;
  if (valOp === CpuOp.CONST_I32) {
    valueIsConst = true;
    valueConst = tape[valDefIdx * IR_STRIDE + 2]! >>> 0;
  } else if (valOp === CpuOp.READ_REG) {
    valueRegIndex = tape[valDefIdx * IR_STRIDE + 2]!;
    if (
      valueRegIndex === cntWrite.regIdx ||
      valueRegIndex === ptrWriteRaw.regIdx ||
      core.registers[valueRegIndex]!.kind !== 'i32'
    ) {
      return undefined;
    }
  } else {
    return undefined;
  }

  return {
    kind: 'memfill',
    ptrRegIndex: ptrWriteRaw.regIdx,
    cntRegIndex: cntWrite.regIdx,
    ptrStep: store.width,
    cntStep: cntWrite.step,
    cntLimit: limit,
    cntMask: cntWrite.mask,
    spaceIndex: store.spaceIdx,
    width: store.width as 1 | 2 | 4,
    valueConst,
    valueIsConst,
    valueRegIndex,
    loopCycles,
  };
}
