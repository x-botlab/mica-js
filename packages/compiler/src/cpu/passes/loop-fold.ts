import {
  CpuOp,
  IR_STRIDE,
  unpackMemBigEndian,
  unpackMemSigned,
  unpackMemWidth,
} from '../opcodes.js';
import type { CpuLoopFoldPlan } from '../types.js';
import { isValueOp, type CpuOptContext, type CpuOptimizationPass } from './context.js';

export function recognizeLoopFold(ctx: CpuOptContext): CpuLoopFoldPlan | undefined {
  const { layout, core, tape, opCount, entryPc, totalCycles: loopCycles } = ctx;
  if (
    ctx.hasDynamicJump ||
    ctx.hasExternalCalls ||
    ctx.hasFaultingTrap ||
    loopCycles <= 0 ||
    opCount === 0
  ) {
    return undefined;
  }

  const lastBase = (opCount - 1) * IR_STRIDE;
  const termOp = tape[lastBase]! as CpuOp;

  const regWrites: { regIdx: number; valId: number }[] = [];
  const memLoads: {
    resId: number;
    spaceIdx: number;
    width: number;
    signed: boolean;
    bigEndian: boolean;
    addrId: number;
  }[] = [];
  const memStores: {
    spaceIdx: number;
    width: number;
    bigEndian: boolean;
    addrId: number;
    valId: number;
  }[] = [];
  const valDefOp = new Map<number, number>();
  let hasReadFlag = false;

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
    if (op === CpuOp.READ_FLAG) {
      hasReadFlag = true;
      valDefOp.set(tape[base + 1]!, i);
    } else if (op === CpuOp.LOAD) {
      const flags = tape[base + 4]!;
      memLoads.push({
        resId: tape[base + 1]!,
        addrId: tape[base + 2]!,
        spaceIdx: tape[base + 3]!,
        width: unpackMemWidth(flags),
        signed: unpackMemSigned(flags),
        bigEndian: unpackMemBigEndian(flags),
      });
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

  // Case 1: Pure Spin Loop (b . / SJMP $)
  if (
    termOp === CpuOp.BRANCH &&
    tape[lastBase + 2]! >>> 0 === entryPc &&
    regWrites.length === 0 &&
    memLoads.length === 0 &&
    memStores.length === 0
  ) {
    return { kind: 'spin', loopCycles };
  }

  if (memLoads.length > 1 || memStores.length > 1) return undefined;
  if (memLoads.length > 0 && (memStores.length !== 1 || layout.cores.length !== 1))
    return undefined;
  if (termOp !== CpuOp.COND_BRANCH) return undefined;

  const condId = tape[lastBase + 2]!;
  const truePc = tape[lastBase + 3]! >>> 0;
  const falsePc = tape[lastBase + 4]! >>> 0;
  if (truePc !== entryPc || falsePc === entryPc) return undefined;

  const constOf = (valId: number): number | undefined => {
    const idx = valDefOp.get(valId);
    if (idx === undefined || tape[idx * IR_STRIDE] !== CpuOp.CONST_I32) return undefined;
    return tape[idx * IR_STRIDE + 2]!;
  };

  interface ParsedAddr {
    readonly addrMode: 'const' | 'reg_mask_or' | 'reg_add_const';
    readonly addrRegIndex: number;
    readonly addrMask: number;
    readonly addrImm: number;
  }

  const matchAddrExpr = (valId: number): ParsedAddr | undefined => {
    const opIdx = valDefOp.get(valId);
    if (opIdx === undefined) return undefined;
    const base = opIdx * IR_STRIDE;
    const op = tape[base]! as CpuOp;
    const a = tape[base + 2]!;
    const b = tape[base + 3]!;
    if (op === CpuOp.CONST_I32) {
      return { addrMode: 'const', addrRegIndex: -1, addrMask: 0, addrImm: a >>> 0 };
    }
    if (op === CpuOp.READ_REG) {
      return { addrMode: 'reg_add_const', addrRegIndex: a, addrMask: 0xffff_ffff, addrImm: 0 };
    }
    if (op === CpuOp.ADD_I32 || op === CpuOp.SUB_I32) {
      const regIdx = valDefOp.get(a);
      const imm = constOf(b);
      if (
        regIdx !== undefined &&
        imm !== undefined &&
        tape[regIdx * IR_STRIDE] === CpuOp.READ_REG
      ) {
        const delta = op === CpuOp.ADD_I32 ? imm | 0 : -imm | 0;
        return {
          addrMode: 'reg_add_const',
          addrRegIndex: tape[regIdx * IR_STRIDE + 2]!,
          addrMask: 0xffff_ffff,
          addrImm: delta,
        };
      }
      if (op === CpuOp.ADD_I32) {
        const immL = constOf(a);
        const regIdxR = valDefOp.get(b);
        if (
          immL !== undefined &&
          regIdxR !== undefined &&
          tape[regIdxR * IR_STRIDE] === CpuOp.READ_REG
        ) {
          return {
            addrMode: 'reg_add_const',
            addrRegIndex: tape[regIdxR * IR_STRIDE + 2]!,
            addrMask: 0xffff_ffff,
            addrImm: immL | 0,
          };
        }
      }
      return undefined;
    }
    if (op === CpuOp.AND_I32 || op === CpuOp.ZEXT8_I32 || op === CpuOp.ZEXT16_I32) {
      const regIdx = valDefOp.get(a);
      if (regIdx === undefined || tape[regIdx * IR_STRIDE] !== CpuOp.READ_REG) return undefined;
      let mask: number | undefined;
      if (op === CpuOp.ZEXT8_I32) mask = 0xff;
      else if (op === CpuOp.ZEXT16_I32) mask = 0xffff;
      else mask = constOf(b);
      if (mask === undefined) return undefined;
      return {
        addrMode: 'reg_mask_or',
        addrRegIndex: tape[regIdx * IR_STRIDE + 2]!,
        addrMask: mask >>> 0,
        addrImm: 0,
      };
    }
    if (op === CpuOp.OR_I32) {
      let exprId = a;
      let imm = constOf(b);
      if (imm === undefined) {
        imm = constOf(a);
        exprId = b;
      }
      if (imm === undefined) return undefined;
      const innerIdx = valDefOp.get(exprId);
      if (innerIdx === undefined) return undefined;
      const iBase = innerIdx * IR_STRIDE;
      const iOp = tape[iBase]! as CpuOp;
      if (iOp === CpuOp.READ_REG) {
        return {
          addrMode: 'reg_mask_or',
          addrRegIndex: tape[iBase + 2]!,
          addrMask: 0xffff_ffff,
          addrImm: imm >>> 0,
        };
      }
      if (iOp === CpuOp.AND_I32) {
        const regIdx = valDefOp.get(tape[iBase + 2]!);
        const mask = constOf(tape[iBase + 3]!);
        if (
          regIdx !== undefined &&
          mask !== undefined &&
          tape[regIdx * IR_STRIDE] === CpuOp.READ_REG
        ) {
          return {
            addrMode: 'reg_mask_or',
            addrRegIndex: tape[regIdx * IR_STRIDE + 2]!,
            addrMask: mask >>> 0,
            addrImm: imm >>> 0,
          };
        }
      }
    }
    return undefined;
  };

  // Case 4: Direct-Memory Scalar Affine Loop (8051 DJNZ Rn / direct, ARM -O0 [sp, #k])
  if (memLoads.length === 1) {
    if (hasReadFlag) return undefined;
    const nonPcWrites = regWrites.filter((w) => w.regIdx !== core.pcRegIndex);
    if (nonPcWrites.length !== 0) return undefined;
    const ld = memLoads[0]!;
    const st = memStores[0]!;
    if (
      ld.spaceIdx !== st.spaceIdx ||
      ld.width !== st.width ||
      (ld.width !== 1 && ld.width !== 2 && ld.width !== 4) ||
      ld.bigEndian ||
      st.bigEndian ||
      (ld.signed && ld.width < 4)
    ) {
      return undefined;
    }
    const space = layout.spaces[st.spaceIdx]!;
    if (!space.directMode || !space.directWritable || space.directExecutable) {
      return undefined;
    }
    const ldAddr = matchAddrExpr(ld.addrId);
    const stAddr = matchAddrExpr(st.addrId);
    if (
      ldAddr === undefined ||
      stAddr === undefined ||
      ldAddr.addrMode !== stAddr.addrMode ||
      ldAddr.addrRegIndex !== stAddr.addrRegIndex ||
      ldAddr.addrMask !== stAddr.addrMask ||
      ldAddr.addrImm !== stAddr.addrImm
    ) {
      return undefined;
    }
    if (ldAddr.addrMode !== 'const') {
      const addrReg = core.registers[ldAddr.addrRegIndex]!;
      if (addrReg.kind !== 'i32' || addrReg.aliasBaseIndex >= 0 || addrReg.constZero) {
        return undefined;
      }
    }

    let cmpLhs = condId;
    let limit = 0;
    const condIdx = valDefOp.get(condId);
    if (condIdx !== undefined && tape[condIdx * IR_STRIDE] === CpuOp.NE_I32) {
      const rhsImm = constOf(tape[condIdx * IR_STRIDE + 3]!);
      if (rhsImm === undefined) return undefined;
      cmpLhs = tape[condIdx * IR_STRIDE + 2]!;
      limit = rhsImm >>> 0;
    }
    if (st.valId !== cmpLhs) return undefined;

    let cur = st.valId;
    let mask = ld.width === 1 ? 0xff : ld.width === 2 ? 0xffff : 0xffff_ffff;
    let updIdx = valDefOp.get(cur);
    if (updIdx === undefined) return undefined;
    let uBase = updIdx * IR_STRIDE;
    let uOp = tape[uBase]! as CpuOp;
    if (uOp === CpuOp.AND_I32 || uOp === CpuOp.ZEXT8_I32 || uOp === CpuOp.ZEXT16_I32) {
      if (uOp === CpuOp.ZEXT8_I32) {
        mask &= 0xff;
        cur = tape[uBase + 2]!;
      } else if (uOp === CpuOp.ZEXT16_I32) {
        mask &= 0xffff;
        cur = tape[uBase + 2]!;
      } else {
        const rhsImm = constOf(tape[uBase + 3]!);
        if (rhsImm === undefined) return undefined;
        mask = (mask & (rhsImm >>> 0)) >>> 0;
        cur = tape[uBase + 2]!;
      }
      updIdx = valDefOp.get(cur);
      if (updIdx === undefined) return undefined;
      uBase = updIdx * IR_STRIDE;
      uOp = tape[uBase]! as CpuOp;
    }
    if (uOp !== CpuOp.ADD_I32 && uOp !== CpuOp.SUB_I32) return undefined;
    if (tape[uBase + 2]! !== ld.resId) return undefined;
    const stepImm = constOf(tape[uBase + 3]!);
    if (stepImm === undefined) return undefined;
    const step = uOp === CpuOp.ADD_I32 ? stepImm | 0 : -stepImm | 0;
    if (step !== 1 && step !== -1) return undefined;
    const maskPlus1 = (mask + 1) >>> 0;
    if ((mask & maskPlus1) !== 0 && mask !== 0xffff_ffff) return undefined;
    if ((limit & ~mask) >>> 0 !== 0) return undefined;

    return {
      kind: 'mem_affine',
      spaceIndex: st.spaceIdx,
      width: st.width as 1 | 2 | 4,
      addrMode: ldAddr.addrMode,
      addrRegIndex: ldAddr.addrRegIndex,
      addrMask: ldAddr.addrMask,
      addrImm: ldAddr.addrImm,
      step,
      limit,
      mask: mask >>> 0,
      loopCycles,
    };
  }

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
        const rhsImm = constOf(tape[base + 3]!);
        if (rhsImm !== undefined) {
          mask = rhsImm >>> 0;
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
    const imm = constOf(tape[base + 3]!);
    if (lhsIdx === undefined || imm === undefined) return undefined;
    if (tape[lhsIdx * IR_STRIDE] !== CpuOp.READ_REG) return undefined;
    const regIdx = tape[lhsIdx * IR_STRIDE + 2]!;
    const step = op === CpuOp.ADD_I32 ? imm | 0 : -imm | 0;
    if (step !== 1 && step !== -1 && memStores.length === 0) return undefined;
    return { regIdx, step, mask: mask >>> 0 };
  };

  // Match exit condition `NE_I32(counterVal, CONST_I32(limit))` OR bare truthy `counterVal` (limit = 0)
  let cmpLhs = condId;
  let limit = 0;
  const condIdx = valDefOp.get(condId);
  if (condIdx !== undefined && tape[condIdx * IR_STRIDE] === CpuOp.NE_I32) {
    const rhsImm = constOf(tape[condIdx * IR_STRIDE + 3]!);
    if (rhsImm === undefined) return undefined;
    cmpLhs = tape[condIdx * IR_STRIDE + 2]!;
    limit = rhsImm >>> 0;
  }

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
  if (cntWrite.step !== 1 && cntWrite.step !== -1) return undefined;
  const maskPlus1 = (cntWrite.mask + 1) >>> 0;
  if ((cntWrite.mask & maskPlus1) !== 0 && cntWrite.mask !== 0xffff_ffff) return undefined;

  // Case 2: Pure Affine Register Countdown/Countup Loop
  if (memStores.length === 0) {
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

  // Case 3: Affine Linear Memory-Fill Loop (1 store + pointer update)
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

export const loopFoldPass: CpuOptimizationPass = {
  name: 'loop-fold',
  run(ctx: CpuOptContext): boolean {
    const fold = recognizeLoopFold(ctx);
    if (fold !== undefined) {
      ctx.loopFold = fold;
      return true;
    }
    return false;
  },
};
