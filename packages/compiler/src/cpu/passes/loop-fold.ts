import {
  CpuOp,
  IR_STRIDE,
  unpackMemBigEndian,
  unpackMemSigned,
  unpackMemWidth,
} from '../opcodes.js';
import type {
  CpuAffineCondOp,
  CpuAffineFlagKind,
  CpuAffineFlagWrite,
  CpuLoopFoldPlan,
  CpuRegLayout,
} from '../types.js';
import { isValueOp, type CpuOptContext, type CpuOptimizationPass } from './context.js';
import { recognizeSimdLoop } from './loop-simd.js';

function isPow2Minus1Mask(mask: number): boolean {
  const u = mask >>> 0;
  if (u === 0) return false;
  if (u === 0xffff_ffff) return true;
  return (u & ((u + 1) >>> 0)) === 0;
}

function regNaturalMask(reg: CpuRegLayout): number {
  if (reg.type === 'u8') return 0xff;
  if (reg.type === 'u16') return 0xffff;
  return 0xffff_ffff;
}

function flipCondOp(op: CpuAffineCondOp | 'eq'): CpuAffineCondOp | 'eq' {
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

function invertCondOp(op: CpuAffineCondOp | 'eq'): CpuAffineCondOp | 'eq' {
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

function cpuOpToCondOp(op: CpuOp): CpuAffineCondOp | 'eq' | undefined {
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

function validateMonotoneInduction(
  condOp: CpuAffineCondOp,
  step: number,
  limit: number,
  mask: number,
): CpuAffineCondOp | undefined {
  const uMask = mask >>> 0;
  if (!isPow2Minus1Mask(uMask)) return undefined;
  if (step === 0 || (step & uMask) === 0) return undefined;

  if (condOp === 'ne') {
    if ((limit & ~uMask) >>> 0 !== 0) return undefined;
    return 'ne';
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

  // Signed 32-bit comparisons (uMask === 0xffff_ffff)
  const sLimit = limit | 0;
  if (effectiveOp === 'lts' || effectiveOp === 'les') {
    if (effectiveOp === 'les' && sLimit === 0x7fff_ffff) return undefined;
    if (effectiveOp === 'lts' && sLimit === -2147483648) return undefined;
    const effLimit = effectiveOp === 'les' ? sLimit + 1 : sLimit;
    const exitWidth = 0x7fff_ffff - effLimit + 1;
    return step > 0 && step <= exitWidth ? effectiveOp : undefined;
  }

  // 'gts' | 'ges'
  if (effectiveOp === 'ges' && sLimit === -2147483648) return undefined;
  if (effectiveOp === 'gts' && sLimit === 0x7fff_ffff) return undefined;
  const effLimit = effectiveOp === 'ges' ? sLimit - 1 : sLimit;
  const absStep = -step >>> 0;
  const exitWidth = effLimit - -2147483648 + 1;
  return step < 0 && absStep <= exitWidth ? effectiveOp : undefined;
}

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

  const regWrites: { opIdx: number; regIdx: number; valId: number }[] = [];
  const flagWrites: { opIdx: number; flagIdx: number; valId: number }[] = [];
  const memLoads: {
    opIdx: number;
    resId: number;
    spaceIdx: number;
    width: number;
    signed: boolean;
    bigEndian: boolean;
    addrId: number;
  }[] = [];
  const memStores: {
    opIdx: number;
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
      op === CpuOp.MEM_COPY ||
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
        opIdx: i,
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
        opIdx: i,
        spaceIdx: tape[base + 1]!,
        width: unpackMemWidth(flags),
        bigEndian: unpackMemBigEndian(flags),
        addrId: tape[base + 2]!,
        valId: tape[base + 3]!,
      });
    } else if (op === CpuOp.WRITE_REG) {
      regWrites.push({ opIdx: i, regIdx: tape[base + 1]!, valId: tape[base + 2]! });
    } else if (op === CpuOp.WRITE_FLAG) {
      flagWrites.push({ opIdx: i, flagIdx: tape[base + 1]!, valId: tape[base + 2]! });
    } else if (isValueOp(op)) {
      valDefOp.set(tape[base + 1]!, i);
    }
  }

  // Case 1: Pure Spin Loop (b . / SJMP $)
  if (
    termOp === CpuOp.BRANCH &&
    tape[lastBase + 2]! >>> 0 === entryPc &&
    regWrites.length === 0 &&
    flagWrites.length === 0 &&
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
  const loopOnTrue = truePc === entryPc && falsePc !== entryPc;
  const loopOnFalse = falsePc === entryPc && truePc !== entryPc;
  if (!loopOnTrue && !loopOnFalse) return undefined;

  const constOf = (valId: number): number | undefined => {
    const idx = valDefOp.get(valId);
    if (idx === undefined || tape[idx * IR_STRIDE] !== CpuOp.CONST_I32) return undefined;
    return tape[idx * IR_STRIDE + 2]!;
  };

  const matchCondExpr = ():
    | { readonly cmpLhs: number; readonly limit: number; readonly condOp: CpuAffineCondOp }
    | undefined => {
    const condIdx = valDefOp.get(condId);
    if (condIdx !== undefined) {
      const cBase = condIdx * IR_STRIDE;
      const cOp = tape[cBase]! as CpuOp;
      if (cOp === CpuOp.EQZ_I32) {
        const innerId = tape[cBase + 2]!;
        const innerIdx = valDefOp.get(innerId);
        if (innerIdx !== undefined && tape[innerIdx * IR_STRIDE] === CpuOp.EQZ_I32) {
          const effOp = loopOnTrue ? 'ne' : 'eq';
          if (effOp === 'eq') return undefined;
          return { cmpLhs: tape[innerIdx * IR_STRIDE + 2]!, limit: 0, condOp: effOp };
        }
        const effOp = loopOnTrue ? 'eq' : 'ne';
        if (effOp === 'eq') return undefined;
        return { cmpLhs: innerId, limit: 0, condOp: effOp };
      }
      const mappedOp = cpuOpToCondOp(cOp);
      if (mappedOp !== undefined) {
        const aId = tape[cBase + 2]!;
        const bId = tape[cBase + 3]!;
        const rhsImm = constOf(bId);
        let cmpLhs: number;
        let limit: number;
        let dirOp: CpuAffineCondOp | 'eq';
        if (rhsImm !== undefined) {
          cmpLhs = aId;
          limit = rhsImm >>> 0;
          dirOp = mappedOp;
        } else {
          const lhsImm = constOf(aId);
          if (lhsImm === undefined) return undefined;
          cmpLhs = bId;
          limit = lhsImm >>> 0;
          dirOp = flipCondOp(mappedOp);
        }
        const effOp = loopOnTrue ? dirOp : invertCondOp(dirOp);
        if (effOp === 'eq') return undefined;
        return { cmpLhs, limit, condOp: effOp };
      }
    }
    if (!loopOnTrue) return undefined;
    return { cmpLhs: condId, limit: 0, condOp: 'ne' };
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
    const lhsId = tape[base + 2]!;
    const rhsId = tape[base + 3]!;
    const lhsIdx = valDefOp.get(lhsId);
    const rhsImm = constOf(rhsId);
    if (
      lhsIdx !== undefined &&
      rhsImm !== undefined &&
      tape[lhsIdx * IR_STRIDE] === CpuOp.READ_REG
    ) {
      const regIdx = tape[lhsIdx * IR_STRIDE + 2]!;
      const step = op === CpuOp.ADD_I32 ? rhsImm | 0 : -rhsImm | 0;
      return { regIdx, step, mask: mask >>> 0 };
    }
    if (op === CpuOp.ADD_I32) {
      const lhsImm = constOf(lhsId);
      const rhsIdx = valDefOp.get(rhsId);
      if (
        lhsImm !== undefined &&
        rhsIdx !== undefined &&
        tape[rhsIdx * IR_STRIDE] === CpuOp.READ_REG
      ) {
        const regIdx = tape[rhsIdx * IR_STRIDE + 2]!;
        return { regIdx, step: lhsImm | 0, mask: mask >>> 0 };
      }
    }
    return undefined;
  };

  const matchSimplePtrReg = (valId: number, addressMask: number): number | undefined => {
    const idx = valDefOp.get(valId);
    if (idx === undefined) return undefined;
    const base = idx * IR_STRIDE;
    const op = tape[base]! as CpuOp;
    if (op === CpuOp.READ_REG) return tape[base + 2]!;
    if (op === CpuOp.AND_I32 || op === CpuOp.ZEXT8_I32 || op === CpuOp.ZEXT16_I32) {
      let mask: number | undefined;
      if (op === CpuOp.ZEXT8_I32) mask = 0xff;
      else if (op === CpuOp.ZEXT16_I32) mask = 0xffff;
      else mask = constOf(tape[base + 3]!);
      if (mask === undefined || (mask & addressMask) >>> 0 !== addressMask >>> 0) return undefined;
      const innerIdx = valDefOp.get(tape[base + 2]!);
      if (innerIdx !== undefined && tape[innerIdx * IR_STRIDE] === CpuOp.READ_REG) {
        return tape[innerIdx * IR_STRIDE + 2]!;
      }
    }
    return undefined;
  };

  const matchesLoadedValue = (valId: number, loadResId: number, width: number): boolean => {
    if (valId === loadResId) return true;
    const idx = valDefOp.get(valId);
    if (idx === undefined) return false;
    const base = idx * IR_STRIDE;
    const op = tape[base]! as CpuOp;
    const widthMask = width === 1 ? 0xff : width === 2 ? 0xffff : 0xffff_ffff;
    if (op === CpuOp.ZEXT8_I32) return width === 1 && tape[base + 2]! === loadResId;
    if (op === CpuOp.ZEXT16_I32) return width <= 2 && tape[base + 2]! === loadResId;
    if (op === CpuOp.AND_I32 && tape[base + 2]! === loadResId) {
      const m = constOf(tape[base + 3]!);
      return m !== undefined && (m & widthMask) >>> 0 === widthMask >>> 0;
    }
    return false;
  };

  const nonPcWrites = regWrites.filter((w) => w.regIdx !== core.pcRegIndex);
  const hasDistinctWrittenRegs = (): boolean => {
    if (nonPcWrites.length <= 1) return true;
    if (nonPcWrites.length === 2) return nonPcWrites[0]!.regIdx !== nonPcWrites[1]!.regIdx;
    if (nonPcWrites.length === 3) {
      return (
        nonPcWrites[0]!.regIdx !== nonPcWrites[1]!.regIdx &&
        nonPcWrites[0]!.regIdx !== nonPcWrites[2]!.regIdx &&
        nonPcWrites[1]!.regIdx !== nonPcWrites[2]!.regIdx
      );
    }
    return false;
  };

  // Case 4: 1 Load + 1 Store (mem_affine or memcopy)
  if (memLoads.length === 1) {
    if (hasReadFlag || flagWrites.length > 0) return undefined;
    const ld = memLoads[0]!;
    const st = memStores[0]!;

    // Case 4a: Direct-Memory Scalar Affine Loop (8051 DJNZ Rn / direct, ARM -O0 [sp, #k])
    if (nonPcWrites.length === 0) {
      if (!loopOnTrue) return undefined;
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
      if (!isPow2Minus1Mask(mask)) return undefined;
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

    // Case 4b: Memory Copy Loop (LOAD -> STORE + srcPtr/dstPtr bump + cnt induction)
    if ((nonPcWrites.length !== 2 && nonPcWrites.length !== 3) || !hasDistinctWrittenRegs()) {
      return undefined;
    }
    if (
      ld.width !== st.width ||
      (ld.width !== 1 && ld.width !== 2 && ld.width !== 4) ||
      ld.bigEndian !== st.bigEndian
    ) {
      return undefined;
    }
    if (!matchesLoadedValue(st.valId, ld.resId, ld.width)) return undefined;

    const srcSpace = layout.spaces[ld.spaceIdx]!;
    const dstSpace = layout.spaces[st.spaceIdx]!;
    if (dstSpace.directMode && (!dstSpace.directWritable || dstSpace.directExecutable)) {
      return undefined;
    }

    const srcRegIdx = matchSimplePtrReg(ld.addrId, srcSpace.addressMask);
    const dstRegIdx = matchSimplePtrReg(st.addrId, dstSpace.addressMask);
    if (srcRegIdx === undefined || dstRegIdx === undefined || srcRegIdx === dstRegIdx) {
      return undefined;
    }
    const srcReg = core.registers[srcRegIdx]!;
    const dstReg = core.registers[dstRegIdx]!;
    if (
      srcReg.kind !== 'i32' ||
      srcReg.aliasBaseIndex >= 0 ||
      srcReg.constZero ||
      dstReg.kind !== 'i32' ||
      dstReg.aliasBaseIndex >= 0 ||
      dstReg.constZero
    ) {
      return undefined;
    }

    const srcWriteRaw = nonPcWrites.find((w) => w.regIdx === srcRegIdx);
    const dstWriteRaw = nonPcWrites.find((w) => w.regIdx === dstRegIdx);
    if (srcWriteRaw === undefined || dstWriteRaw === undefined) return undefined;
    if (ld.opIdx >= srcWriteRaw.opIdx || st.opIdx >= dstWriteRaw.opIdx) return undefined;

    const srcUpd = matchAffineUpdate(srcWriteRaw.valId);
    const dstUpd = matchAffineUpdate(dstWriteRaw.valId);
    if (
      srcUpd === undefined ||
      dstUpd === undefined ||
      srcUpd.regIdx !== srcRegIdx ||
      dstUpd.regIdx !== dstRegIdx ||
      srcUpd.step !== dstUpd.step ||
      Math.abs(srcUpd.step) < ld.width
    ) {
      return undefined;
    }
    if (
      (srcUpd.mask & srcSpace.addressMask) >>> 0 !== srcSpace.addressMask >>> 0 ||
      (dstUpd.mask & dstSpace.addressMask) >>> 0 !== dstSpace.addressMask >>> 0 ||
      (srcUpd.mask & ~regNaturalMask(srcReg)) >>> 0 !== 0 ||
      (dstUpd.mask & ~regNaturalMask(dstReg)) >>> 0 !== 0
    ) {
      return undefined;
    }

    const condMatch = matchCondExpr();
    if (condMatch === undefined) return undefined;

    const cntRaw =
      nonPcWrites.length === 3
        ? nonPcWrites.find((w) => w.regIdx !== srcRegIdx && w.regIdx !== dstRegIdx)
        : nonPcWrites.find((w) => w.valId === condMatch.cmpLhs);
    if (cntRaw === undefined || cntRaw.valId !== condMatch.cmpLhs) return undefined;
    const cntReg = core.registers[cntRaw.regIdx]!;
    if (cntReg.kind !== 'i32' || cntReg.aliasBaseIndex >= 0 || cntReg.constZero) {
      return undefined;
    }
    const cntUpd = matchAffineUpdate(cntRaw.valId);
    if (
      cntUpd === undefined ||
      cntUpd.regIdx !== cntRaw.regIdx ||
      (cntUpd.mask & ~regNaturalMask(cntReg)) >>> 0 !== 0
    ) {
      return undefined;
    }
    const effCondOp = validateMonotoneInduction(
      condMatch.condOp,
      cntUpd.step,
      condMatch.limit,
      cntUpd.mask,
    );
    if (effCondOp === undefined) return undefined;

    return {
      kind: 'memcopy',
      srcRegIndex: srcRegIdx,
      dstRegIndex: dstRegIdx,
      cntRegIndex: cntRaw.regIdx,
      ptrStep: srcUpd.step,
      cntStep: cntUpd.step,
      cntLimit: condMatch.limit,
      cntMask: cntUpd.mask,
      cntCondOp: effCondOp,
      srcSpaceIndex: ld.spaceIdx,
      dstSpaceIndex: st.spaceIdx,
      width: ld.width as 1 | 2 | 4,
      srcMask: srcUpd.mask,
      dstMask: dstUpd.mask,
      loopCycles,
    };
  }

  if (hasReadFlag) return undefined;
  const condMatch = matchCondExpr();
  if (condMatch === undefined) return undefined;

  let cntWrite: { regIdx: number; step: number; mask: number; valId: number } | undefined;
  for (const w of nonPcWrites) {
    const reg = core.registers[w.regIdx]!;
    if (reg.kind !== 'i32' || reg.aliasBaseIndex >= 0 || reg.constZero) continue;
    if (w.valId === condMatch.cmpLhs) {
      const m = matchAffineUpdate(w.valId);
      if (m !== undefined && m.regIdx === w.regIdx) {
        if ((m.mask & ~regNaturalMask(reg)) >>> 0 !== 0) return undefined;
        cntWrite = { ...m, valId: w.valId };
        break;
      }
    }
  }
  if (cntWrite === undefined) return undefined;

  const matchAffineFlagWrites = ():
    | {
        readonly flagOp?: 'add' | 'sub' | undefined;
        readonly flagImm?: number | undefined;
        readonly flagWrites: readonly CpuAffineFlagWrite[];
      }
    | undefined => {
    const resId = cntWrite!.valId;
    let flagOp: 'add' | 'sub' | undefined;
    let lhsId = -1;
    let flagImm = 0;

    if (cntWrite!.mask === 0xffff_ffff) {
      const updIdx = valDefOp.get(resId);
      if (updIdx !== undefined) {
        const uBase = updIdx * IR_STRIDE;
        const uOp = tape[uBase]! as CpuOp;
        if (uOp === CpuOp.ADD_I32 || uOp === CpuOp.SUB_I32) {
          const aId = tape[uBase + 2]!;
          const bId = tape[uBase + 3]!;
          const aIdx = valDefOp.get(aId);
          const bImm = constOf(bId);
          if (
            aIdx !== undefined &&
            bImm !== undefined &&
            tape[aIdx * IR_STRIDE] === CpuOp.READ_REG &&
            tape[aIdx * IR_STRIDE + 2] === cntWrite!.regIdx
          ) {
            flagOp = uOp === CpuOp.ADD_I32 ? 'add' : 'sub';
            lhsId = aId;
            flagImm = bImm | 0;
          } else if (uOp === CpuOp.ADD_I32) {
            const aImm = constOf(aId);
            const bIdx = valDefOp.get(bId);
            if (
              aImm !== undefined &&
              bIdx !== undefined &&
              tape[bIdx * IR_STRIDE] === CpuOp.READ_REG &&
              tape[bIdx * IR_STRIDE + 2] === cntWrite!.regIdx
            ) {
              flagOp = 'add';
              lhsId = bId;
              flagImm = aImm | 0;
            }
          }
        }
      }
    }

    const matchesSubBorrow = (valId: number): boolean => {
      if (flagOp !== 'sub') return false;
      const idx = valDefOp.get(valId);
      if (idx === undefined) return false;
      const b = idx * IR_STRIDE;
      if (tape[b] !== CpuOp.USUB_BORROW_I32) return false;
      if (tape[b + 4]! >= 0) return false;
      return tape[b + 2]! === lhsId && constOf(tape[b + 3]!) === flagImm;
    };
    const matchesAddPair = (lhs: number, rhs: number): boolean =>
      (lhs === lhsId && constOf(rhs) === flagImm) || (constOf(lhs) === flagImm && rhs === lhsId);

    const classifyFlag = (valId: number): CpuAffineFlagKind | undefined => {
      const idx = valDefOp.get(valId);
      if (idx === undefined) return undefined;
      const b = idx * IR_STRIDE;
      const op = tape[b]! as CpuOp;
      if (op === CpuOp.CONST_I32) {
        return tape[b + 2]! !== 0 ? 'const1' : 'const0';
      }
      if (op === CpuOp.SHRU_I32) {
        if (tape[b + 2]! === resId && constOf(tape[b + 3]!) === 31) return 'n';
        return undefined;
      }
      if (op === CpuOp.EQZ_I32) {
        const inner = tape[b + 2]!;
        if (inner === resId) return 'z';
        if (matchesSubBorrow(inner)) return 'sub_c_not_borrow';
        return undefined;
      }
      if (op === CpuOp.USUB_BORROW_I32 && matchesSubBorrow(valId)) {
        return 'sub_borrow';
      }
      if (
        op === CpuOp.SSUB_OVF_I32 &&
        flagOp === 'sub' &&
        tape[b + 4]! < 0 &&
        tape[b + 2]! === lhsId &&
        constOf(tape[b + 3]!) === flagImm
      ) {
        return 'sub_ovf';
      }
      if (
        op === CpuOp.UADD_CARRY_I32 &&
        flagOp === 'add' &&
        tape[b + 4]! < 0 &&
        matchesAddPair(tape[b + 2]!, tape[b + 3]!)
      ) {
        return 'add_carry';
      }
      if (
        op === CpuOp.SADD_OVF_I32 &&
        flagOp === 'add' &&
        tape[b + 4]! < 0 &&
        matchesAddPair(tape[b + 2]!, tape[b + 3]!)
      ) {
        return 'add_ovf';
      }
      return undefined;
    };

    const byFlag = new Map<number, CpuAffineFlagKind>();
    for (const fw of flagWrites) {
      const kind = classifyFlag(fw.valId);
      if (kind === undefined) return undefined;
      byFlag.delete(fw.flagIdx);
      byFlag.set(fw.flagIdx, kind);
    }
    const out: CpuAffineFlagWrite[] = [];
    for (const [flagIndex, kind] of byFlag) {
      out.push({ flagIndex, kind });
    }
    return {
      ...(flagOp !== undefined ? { flagOp, flagImm } : {}),
      flagWrites: out,
    };
  };

  // Case 2: Generalized Affine Induction Loop (1 or 2 registers)
  if (memStores.length === 0) {
    if ((nonPcWrites.length !== 1 && nonPcWrites.length !== 2) || !hasDistinctWrittenRegs()) {
      return undefined;
    }
    const effCondOp = validateMonotoneInduction(
      condMatch.condOp,
      cntWrite.step,
      condMatch.limit,
      cntWrite.mask,
    );
    if (effCondOp === undefined) return undefined;

    let flagPlan:
      | {
          readonly flagOp?: 'add' | 'sub' | undefined;
          readonly flagImm?: number | undefined;
          readonly flagWrites: readonly CpuAffineFlagWrite[];
        }
      | undefined;
    if (flagWrites.length > 0) {
      flagPlan = matchAffineFlagWrites();
      if (flagPlan === undefined) return undefined;
    }

    let auxRegIndex = -1;
    let auxDelta = 0;
    let auxMask = 0xffff_ffff;
    if (nonPcWrites.length === 2) {
      const auxWriteRaw = nonPcWrites.find((w) => w.regIdx !== cntWrite!.regIdx);
      if (auxWriteRaw === undefined) return undefined;
      const auxReg = core.registers[auxWriteRaw.regIdx]!;
      if (auxReg.kind !== 'i32' || auxReg.aliasBaseIndex >= 0 || auxReg.constZero) {
        return undefined;
      }
      const auxUpd = matchAffineUpdate(auxWriteRaw.valId);
      if (
        auxUpd === undefined ||
        auxUpd.regIdx !== auxWriteRaw.regIdx ||
        !isPow2Minus1Mask(auxUpd.mask)
      ) {
        return undefined;
      }
      auxRegIndex = auxWriteRaw.regIdx;
      auxDelta = auxUpd.step | 0;
      auxMask = (auxUpd.mask & regNaturalMask(auxReg)) >>> 0;
    }

    return {
      kind: 'affine',
      regIndex: cntWrite.regIdx,
      step: cntWrite.step,
      limit: condMatch.limit,
      mask: cntWrite.mask,
      condOp: effCondOp,
      auxRegIndex,
      auxDelta,
      auxMask,
      ...(flagPlan !== undefined ? flagPlan : {}),
      loopCycles,
    };
  }

  // Case 3: Affine Linear Memory-Fill Loop (1 store + pointer update)
  let memfillFlagPlan:
    | {
        readonly flagOp?: 'add' | 'sub' | undefined;
        readonly flagImm?: number | undefined;
        readonly flagWrites: readonly CpuAffineFlagWrite[];
      }
    | undefined;
  if (flagWrites.length > 0) {
    memfillFlagPlan = matchAffineFlagWrites();
    if (memfillFlagPlan === undefined) return undefined;
  }
  if (condMatch.condOp !== 'ne') return undefined;
  if (cntWrite.step !== 1 && cntWrite.step !== -1) return undefined;
  if (!isPow2Minus1Mask(cntWrite.mask)) return undefined;
  if ((condMatch.limit & ~cntWrite.mask) >>> 0 !== 0) return undefined;

  const store = memStores[0]!;
  if (store.bigEndian || (store.width !== 1 && store.width !== 2 && store.width !== 4)) {
    return undefined;
  }
  if (nonPcWrites.length !== 2 || !hasDistinctWrittenRegs()) return undefined;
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
    cntLimit: condMatch.limit,
    cntMask: cntWrite.mask,
    spaceIndex: store.spaceIdx,
    width: store.width as 1 | 2 | 4,
    valueConst,
    valueIsConst,
    valueRegIndex,
    ...(memfillFlagPlan !== undefined ? memfillFlagPlan : {}),
    loopCycles,
  };
}

export const loopFoldPass: CpuOptimizationPass = {
  name: 'loop-fold',
  run(ctx: CpuOptContext): boolean {
    const fold = recognizeLoopFold(ctx) ?? recognizeSimdLoop(ctx);
    if (fold !== undefined) {
      ctx.loopFold = fold;
      return true;
    }
    return false;
  },
};
