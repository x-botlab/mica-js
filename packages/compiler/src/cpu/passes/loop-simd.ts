import {
  CpuOp,
  IR_STRIDE,
  VAL_KIND_I32,
  unpackMemBigEndian,
  unpackMemSigned,
  unpackMemWidth,
} from '../opcodes.js';
import type {
  CpuAffineCondOp,
  CpuRegLayout,
  CpuSimdInduction,
  CpuSimdInvariantRegGuard,
  CpuSimdLoopPlan,
  CpuSimdMemAccess,
  CpuSimdReduction,
} from '../types.js';
import { hasValArgA, hasValArgB, hasValArgC, isValueOp, type CpuOptContext } from './context.js';

function isPow2Minus1Mask(mask: number): boolean {
  const u = mask >>> 0;
  if (u === 0) return false;
  if (u === 0xffff_ffff) return true;
  return (u & ((u + 1) >>> 0)) === 0;
}

function isPow2(n: number): boolean {
  return n > 0 && (n & (n - 1)) === 0;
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

function validateConstMonotoneInduction(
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
    // Allow step === +-1 or power-of-2 positive step (exact divisibility checked at runtime)
    if (step !== 1 && step !== -1 && !isPow2(step)) return undefined;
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

function validateDynamicMonotoneInduction(
  condOp: CpuAffineCondOp,
  step: number,
  mask: number,
): CpuAffineCondOp | undefined {
  const uMask = mask >>> 0;
  if (!isPow2Minus1Mask(uMask)) return undefined;
  if (step === 0 || (step & uMask) === 0) return undefined;
  if (condOp === 'ne') {
    if (step !== 1 && step !== -1 && !isPow2(step)) return undefined;
    return 'ne';
  }
  if (condOp === 'ltu' || condOp === 'leu') return step > 0 ? condOp : undefined;
  if (condOp === 'gtu' || condOp === 'geu') return step < 0 ? condOp : undefined;
  if (uMask !== 0xffff_ffff) return undefined;
  if (condOp === 'lts' || condOp === 'les') return step > 0 ? condOp : undefined;
  if (condOp === 'gts' || condOp === 'ges') return step < 0 ? condOp : undefined;
  return undefined;
}

function isSimdVectorizablePureOp(op: CpuOp): boolean {
  switch (op) {
    case CpuOp.CONST_I32:
    case CpuOp.COPY:
    case CpuOp.ADD_I32:
    case CpuOp.SUB_I32:
    case CpuOp.MUL_I32:
    case CpuOp.AND_I32:
    case CpuOp.OR_I32:
    case CpuOp.XOR_I32:
    case CpuOp.SHL_I32:
    case CpuOp.SHRU_I32:
    case CpuOp.SHRS_I32:
    case CpuOp.ZEXT8_I32:
    case CpuOp.ZEXT16_I32:
    case CpuOp.SEXT8_I32:
    case CpuOp.SEXT16_I32:
    case CpuOp.EQZ_I32:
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
    case CpuOp.SELECT:
      return true;
    default:
      return false;
  }
}

function isCompareOp(op: CpuOp): boolean {
  return (op >= CpuOp.EQ_I32 && op <= CpuOp.GEU_I32) || op === CpuOp.EQZ_I32;
}

interface LinearAddr {
  terms: Map<number, number>; // regIndex -> scale
  constOffset: number;
}

/**
 * Generic SSA Auto-SIMD loop recognizer.
 * Detects regular single-block self-loops over contiguous memory (elementwise maps,
 * if-converted `SELECT` thresholds, 1D/2D stencils/convolutions/mean filters, RGB pixel
 * format conversions, and FIR / dot-product / sum reductions) with zero ISA/device hardcoding.
 */
export function recognizeSimdLoop(ctx: CpuOptContext): CpuSimdLoopPlan | undefined {
  const { layout, core, tape, valKinds, opCount, entryPc, totalCycles: loopCycles } = ctx;
  if (
    layout.cores.length !== 1 ||
    ctx.hasDynamicJump ||
    ctx.hasExternalCalls ||
    ctx.hasFaultingTrap ||
    loopCycles <= 0 ||
    opCount < 4
  ) {
    return undefined;
  }

  const lastBase = (opCount - 1) * IR_STRIDE;
  if (tape[lastBase] !== CpuOp.COND_BRANCH) return undefined;

  const condId = tape[lastBase + 2]!;
  const truePc = tape[lastBase + 3]! >>> 0;
  const falsePc = tape[lastBase + 4]! >>> 0;
  const loopOnTrue = truePc === entryPc && falsePc !== entryPc;
  const loopOnFalse = falsePc === entryPc && truePc !== entryPc;
  if (!loopOnTrue && !loopOnFalse) return undefined;

  interface RawLoad {
    readonly opIdx: number;
    readonly resId: number;
    readonly addrId: number;
    readonly spaceIdx: number;
    readonly width: 1 | 2 | 4;
    readonly signed: boolean;
  }
  interface RawStore {
    readonly opIdx: number;
    readonly spaceIdx: number;
    readonly addrId: number;
    readonly valId: number;
    readonly width: 1 | 2 | 4;
  }

  const regWrites: { opIdx: number; regIdx: number; valId: number }[] = [];
  const firstRegReadOp = new Map<number, number>();
  const regReadValIds = new Map<number, number[]>();
  const memLoads: RawLoad[] = [];
  const memStores: RawStore[] = [];
  const valDefOp = new Map<number, number>();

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
      op === CpuOp.TRAP ||
      op === CpuOp.READ_FLAG
    ) {
      return undefined;
    }
    if (op === CpuOp.WRITE_FLAG) continue;
    if (op === CpuOp.READ_REG) {
      const resId = tape[base + 1]!;
      const regIdx = tape[base + 2]!;
      valDefOp.set(resId, i);
      if (!firstRegReadOp.has(regIdx)) firstRegReadOp.set(regIdx, i);
      let list = regReadValIds.get(regIdx);
      if (list === undefined) {
        list = [];
        regReadValIds.set(regIdx, list);
      }
      list.push(resId);
    } else if (op === CpuOp.WRITE_REG) {
      regWrites.push({ opIdx: i, regIdx: tape[base + 1]!, valId: tape[base + 2]! });
    } else if (op === CpuOp.LOAD) {
      const flags = tape[base + 4]!;
      const width = unpackMemWidth(flags);
      if (width === 8 || unpackMemBigEndian(flags)) return undefined;
      const resId = tape[base + 1]!;
      valDefOp.set(resId, i);
      memLoads.push({
        opIdx: i,
        resId,
        addrId: tape[base + 2]!,
        spaceIdx: tape[base + 3]!,
        width,
        signed: unpackMemSigned(flags),
      });
    } else if (op === CpuOp.STORE) {
      const flags = tape[base + 4]!;
      const width = unpackMemWidth(flags);
      if (width === 8 || unpackMemBigEndian(flags)) return undefined;
      const spaceIdx = tape[base + 1]!;
      const space = layout.spaces[spaceIdx]!;
      if (space.directMode && (!space.directWritable || space.directExecutable)) return undefined;
      memStores.push({
        opIdx: i,
        spaceIdx,
        addrId: tape[base + 2]!,
        valId: tape[base + 3]!,
        width,
      });
    } else if (isValueOp(op)) {
      valDefOp.set(tape[base + 1]!, i);
    }
  }

  if (memLoads.length === 0 && memStores.length === 0) return undefined;
  if (memLoads.length > 12 || memStores.length > 4) return undefined;

  const nonPcWrites = regWrites.filter((w) => w.regIdx !== core.pcRegIndex);
  if (nonPcWrites.length === 0) return undefined;

  // Reject duplicate writes to the same non-PC register (dcePass normally eliminates these)
  const writeByReg = new Map<number, { opIdx: number; regIdx: number; valId: number }>();
  for (const w of nonPcWrites) {
    if (writeByReg.has(w.regIdx)) return undefined;
    const reg = core.registers[w.regIdx]!;
    if (reg.kind !== 'i32' || reg.aliasBaseIndex >= 0 || reg.constZero) return undefined;
    writeByReg.set(w.regIdx, w);
  }

  const constOf = (valId: number): number | undefined => {
    let cur = valId;
    for (let depth = 0; depth < 8; depth++) {
      const idx = valDefOp.get(cur);
      if (idx === undefined) return undefined;
      const base = idx * IR_STRIDE;
      const op = tape[base]! as CpuOp;
      if (op === CpuOp.CONST_I32) return tape[base + 2]!;
      if (op === CpuOp.COPY) {
        cur = tape[base + 2]!;
        continue;
      }
      return undefined;
    }
    return undefined;
  };

  const stripCopy = (valId: number): number => {
    let cur = valId;
    for (let depth = 0; depth < 8; depth++) {
      const idx = valDefOp.get(cur);
      if (idx === undefined || tape[idx * IR_STRIDE] !== CpuOp.COPY) return cur;
      cur = tape[idx * IR_STRIDE + 2]!;
    }
    return cur;
  };

  const matchAffineUpdate = (
    valId: number,
  ): { regIdx: number; step: number; mask: number } | undefined => {
    let cur = stripCopy(valId);
    let mask = 0xffff_ffff;
    let opIdx = valDefOp.get(cur);
    if (opIdx === undefined) return undefined;
    let base = opIdx * IR_STRIDE;
    let op = tape[base]! as CpuOp;

    if (op === CpuOp.AND_I32 || op === CpuOp.ZEXT8_I32 || op === CpuOp.ZEXT16_I32) {
      if (op === CpuOp.ZEXT8_I32) {
        mask = 0xff;
        cur = stripCopy(tape[base + 2]!);
      } else if (op === CpuOp.ZEXT16_I32) {
        mask = 0xffff;
        cur = stripCopy(tape[base + 2]!);
      } else {
        const rhsImm = constOf(tape[base + 3]!);
        const lhsImm = constOf(tape[base + 2]!);
        if (rhsImm !== undefined) {
          mask = rhsImm >>> 0;
          cur = stripCopy(tape[base + 2]!);
        } else if (lhsImm !== undefined) {
          mask = lhsImm >>> 0;
          cur = stripCopy(tape[base + 3]!);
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
    const aId = stripCopy(tape[base + 2]!);
    const bId = stripCopy(tape[base + 3]!);
    let regReadIdx = valDefOp.get(aId);
    let stepImm = constOf(bId);
    let stepSign = op === CpuOp.ADD_I32 ? 1 : -1;
    if (
      op === CpuOp.ADD_I32 &&
      (stepImm === undefined ||
        regReadIdx === undefined ||
        tape[regReadIdx * IR_STRIDE] !== CpuOp.READ_REG)
    ) {
      stepImm = constOf(aId);
      regReadIdx = valDefOp.get(bId);
      stepSign = 1;
    }
    if (
      stepImm === undefined ||
      regReadIdx === undefined ||
      tape[regReadIdx * IR_STRIDE] !== CpuOp.READ_REG
    ) {
      return undefined;
    }
    const step = (stepSign * stepImm) | 0;
    if (step === 0) return undefined;
    return { regIdx: tape[regReadIdx * IR_STRIDE + 2]!, step, mask: mask >>> 0 };
  };

  // Count how many times each value ID is used across the whole block (to verify single-use reduction reg reads)
  const valUseCount = new Int32Array(ctx.valCount);
  for (let i = 0; i < opCount; i++) {
    const base = i * IR_STRIDE;
    const op = tape[base]! as CpuOp;
    if (op === CpuOp.NOP || op === CpuOp.INSN_MARK) continue;
    if (hasValArgA(op)) {
      const a = tape[base + 2]!;
      if (a >= 0) valUseCount[a]!++;
    }
    if (hasValArgB(op)) {
      const b = tape[base + 3]!;
      if (b >= 0) valUseCount[b]!++;
    }
    if (hasValArgC(op)) {
      const c = tape[base + 4]!;
      if (c >= 0) valUseCount[c]!++;
    }
  }

  // Classify every written register into Induction, Reduction, or Scratch
  const inductionMap = new Map<number, CpuSimdInduction>();
  const inductionWriteValId = new Map<number, number>(); // valId -> regIdx
  const reductionMap = new Map<number, CpuSimdReduction>();
  const scratchRegs = new Set<number>();
  // Intra-iteration forwarded READ_REG valueId -> preceding WRITE_REG valueId (e.g. post if-convert)
  const forwardedRegRead = new Map<number, number>();

  for (const w of nonPcWrites) {
    const reg = core.registers[w.regIdx]!;
    const firstRead = firstRegReadOp.get(w.regIdx);

    // 1. Check induction
    const aff = matchAffineUpdate(w.valId);
    if (
      aff !== undefined &&
      aff.regIdx === w.regIdx &&
      isPow2Minus1Mask(aff.mask) &&
      (aff.mask & ~regNaturalMask(reg)) >>> 0 === 0
    ) {
      inductionMap.set(w.regIdx, { regIndex: w.regIdx, step: aff.step, mask: aff.mask });
      inductionWriteValId.set(stripCopy(w.valId), w.regIdx);
      continue;
    }

    // 2. Check reduction: reg' = reg (+ | ^) delta, where reg is u32 and read ONCE only by this op
    if (reg.type === 'u32') {
      const defIdx = valDefOp.get(stripCopy(w.valId));
      if (defIdx !== undefined) {
        const dBase = defIdx * IR_STRIDE;
        const dOp = tape[dBase]! as CpuOp;
        if (dOp === CpuOp.ADD_I32 || dOp === CpuOp.OR_I32 || dOp === CpuOp.XOR_I32) {
          const aId = stripCopy(tape[dBase + 2]!);
          const bId = stripCopy(tape[dBase + 3]!);
          const aDef = valDefOp.get(aId);
          const bDef = valDefOp.get(bId);
          const readsList = regReadValIds.get(w.regIdx);
          if (readsList !== undefined && readsList.length === 1) {
            const readId = readsList[0]!;
            let deltaValId = -1;
            if (aDef !== undefined && aId === readId && valUseCount[readId] === 1) {
              deltaValId = bId;
            } else if (bDef !== undefined && bId === readId && valUseCount[readId] === 1) {
              deltaValId = aId;
            }
            if (deltaValId >= 0) {
              const redOp = dOp === CpuOp.ADD_I32 ? 'add' : dOp === CpuOp.OR_I32 ? 'or' : 'xor';
              reductionMap.set(w.regIdx, {
                regIndex: w.regIdx,
                op: redOp,
                deltaValId,
              });
              continue;
            }
          }
        }
      }
    }

    // 3. Check dead/scratch register (never read before its write in the block — overwritten every iteration)
    if (firstRead === undefined || firstRead > w.opIdx) {
      scratchRegs.add(w.regIdx);
      const readsList = regReadValIds.get(w.regIdx);
      if (readsList !== undefined) {
        for (const rId of readsList) {
          forwardedRegRead.set(rId, w.valId);
        }
      }
      continue;
    }

    // Unrecognized loop-carried register dependence -> cannot vectorize
    return undefined;
  }

  if (inductionMap.size === 0) return undefined;

  // Match loop exit condition against one of the induction registers
  const matchCond = ():
    | {
        readonly cntRegIndex: number;
        readonly cntStep: number;
        readonly cntMask: number;
        readonly cntLimit: number;
        readonly cntLimitRegIndex: number;
        readonly cntCondOp: CpuAffineCondOp;
      }
    | undefined => {
    const condIdx = valDefOp.get(stripCopy(condId));
    let cmpLhs = -1;
    let limitConst: number | undefined;
    let limitRegIdx = -1;
    let rawOp: CpuAffineCondOp | 'eq' | undefined;

    if (condIdx !== undefined) {
      const cBase = condIdx * IR_STRIDE;
      const cOp = tape[cBase]! as CpuOp;
      if (cOp === CpuOp.EQZ_I32) {
        cmpLhs = stripCopy(tape[cBase + 2]!);
        limitConst = 0;
        rawOp = loopOnTrue ? 'eq' : 'ne';
      } else {
        const mapped = cpuOpToCondOp(cOp);
        if (mapped !== undefined) {
          const aId = stripCopy(tape[cBase + 2]!);
          const bId = stripCopy(tape[cBase + 3]!);
          const rhsImm = constOf(bId);
          const lhsImm = constOf(aId);
          if (rhsImm !== undefined) {
            cmpLhs = aId;
            limitConst = rhsImm >>> 0;
            rawOp = loopOnTrue ? mapped : invertCondOp(mapped);
          } else if (lhsImm !== undefined) {
            cmpLhs = bId;
            limitConst = lhsImm >>> 0;
            const flipped = flipCondOp(mapped);
            rawOp = loopOnTrue ? flipped : invertCondOp(flipped);
          } else {
            // Check dynamic loop-invariant register limit on either side
            const aInd = inductionWriteValId.get(aId);
            const bInd = inductionWriteValId.get(bId);
            const aDef = valDefOp.get(aId);
            const bDef = valDefOp.get(bId);
            if (
              aInd !== undefined &&
              bDef !== undefined &&
              tape[bDef * IR_STRIDE] === CpuOp.READ_REG
            ) {
              const rLim = tape[bDef * IR_STRIDE + 2]!;
              if (!writeByReg.has(rLim)) {
                const reg = core.registers[rLim]!;
                if (reg.kind === 'i32' && reg.aliasBaseIndex < 0 && !reg.constZero) {
                  cmpLhs = aId;
                  limitRegIdx = rLim;
                  rawOp = loopOnTrue ? mapped : invertCondOp(mapped);
                }
              }
            } else if (
              bInd !== undefined &&
              aDef !== undefined &&
              tape[aDef * IR_STRIDE] === CpuOp.READ_REG
            ) {
              const rLim = tape[aDef * IR_STRIDE + 2]!;
              if (!writeByReg.has(rLim)) {
                const reg = core.registers[rLim]!;
                if (reg.kind === 'i32' && reg.aliasBaseIndex < 0 && !reg.constZero) {
                  cmpLhs = bId;
                  limitRegIdx = rLim;
                  const flipped = flipCondOp(mapped);
                  rawOp = loopOnTrue ? flipped : invertCondOp(flipped);
                }
              }
            }
          }
        }
      }
    } else if (loopOnTrue) {
      cmpLhs = stripCopy(condId);
      limitConst = 0;
      rawOp = 'ne';
    }

    if (rawOp === undefined || rawOp === 'eq') return undefined;
    const cntRegIndex = inductionWriteValId.get(cmpLhs);
    if (cntRegIndex === undefined) return undefined;
    const ind = inductionMap.get(cntRegIndex)!;

    if (limitRegIdx >= 0) {
      const effOp = validateDynamicMonotoneInduction(rawOp, ind.step, ind.mask);
      if (effOp === undefined) return undefined;
      return {
        cntRegIndex,
        cntStep: ind.step,
        cntMask: ind.mask,
        cntLimit: 0,
        cntLimitRegIndex: limitRegIdx,
        cntCondOp: effOp,
      };
    }

    if (limitConst === undefined) return undefined;
    const effOp = validateConstMonotoneInduction(rawOp, ind.step, limitConst, ind.mask);
    if (effOp === undefined) return undefined;
    return {
      cntRegIndex,
      cntStep: ind.step,
      cntMask: ind.mask,
      cntLimit: limitConst,
      cntLimitRegIndex: -1,
      cntCondOp: effOp,
    };
  };

  const cntMatch = matchCond();
  if (cntMatch === undefined) return undefined;

  // Parse affine address expressions: sum(reg * scale) + constOffset
  const parseLinearAddr = (valId: number, depth = 0): LinearAddr | undefined => {
    if (depth > 8) return undefined;
    const id = stripCopy(valId);
    const imm = constOf(id);
    if (imm !== undefined) {
      return { terms: new Map(), constOffset: imm | 0 };
    }
    const indReg = inductionWriteValId.get(id);
    if (indReg !== undefined) {
      const ind = inductionMap.get(indReg)!;
      if (ind.mask !== 0xffff_ffff) return undefined;
      return { terms: new Map([[indReg, 1]]), constOffset: ind.step | 0 };
    }
    const opIdx = valDefOp.get(id);
    if (opIdx === undefined) return undefined;
    const base = opIdx * IR_STRIDE;
    const op = tape[base]! as CpuOp;
    const a = tape[base + 2]!;
    const b = tape[base + 3]!;
    if (op === CpuOp.READ_REG) {
      const regIdx = a;
      const reg = core.registers[regIdx]!;
      if (reg.kind !== 'i32' || reg.aliasBaseIndex >= 0 || reg.constZero) return undefined;
      if (writeByReg.has(regIdx) && !inductionMap.has(regIdx)) return undefined;
      return { terms: new Map([[regIdx, 1]]), constOffset: 0 };
    }
    if (op === CpuOp.ADD_I32 || op === CpuOp.SUB_I32) {
      const l = parseLinearAddr(a, depth + 1);
      const r = parseLinearAddr(b, depth + 1);
      if (l === undefined || r === undefined) return undefined;
      const sign = op === CpuOp.ADD_I32 ? 1 : -1;
      const merged = new Map(l.terms);
      for (const [k, s] of r.terms) {
        const next = (merged.get(k) ?? 0) + sign * s;
        if (next === 0) merged.delete(k);
        else merged.set(k, next);
      }
      return { terms: merged, constOffset: (l.constOffset + sign * r.constOffset) | 0 };
    }
    if (op === CpuOp.SHL_I32) {
      const sh = constOf(b);
      if (sh === undefined || sh < 0 || sh > 3) return undefined;
      const inner = parseLinearAddr(a, depth + 1);
      if (inner === undefined) return undefined;
      const factor = 1 << sh;
      const scaled = new Map<number, number>();
      for (const [k, s] of inner.terms) scaled.set(k, s * factor);
      return { terms: scaled, constOffset: (inner.constOffset * factor) | 0 };
    }
    if (op === CpuOp.MUL_I32) {
      const cR = constOf(b);
      const cL = constOf(a);
      const factor = cR ?? cL;
      const other = cR !== undefined ? a : b;
      if (factor === undefined || (factor !== 1 && factor !== 2 && factor !== 4)) return undefined;
      const inner = parseLinearAddr(other, depth + 1);
      if (inner === undefined) return undefined;
      const scaled = new Map<number, number>();
      for (const [k, s] of inner.terms) scaled.set(k, s * factor);
      return { terms: scaled, constOffset: (inner.constOffset * factor) | 0 };
    }
    return undefined;
  };

  const memAccesses: CpuSimdMemAccess[] = [];
  const loadByResId = new Map<number, CpuSimdMemAccess>();
  let hasUnitStrideAccess = false;

  const parseMemAccess = (
    opIdx: number,
    isStore: boolean,
    spaceIndex: number,
    width: 1 | 2 | 4,
    signed: boolean,
    addrId: number,
    valId: number,
  ): CpuSimdMemAccess | undefined => {
    const space = layout.spaces[spaceIndex]!;
    const lin = parseLinearAddr(addrId);
    if (lin === undefined) return undefined;

    let baseRegIndex = -1;
    let idxRegIndex = -1;
    let idxScale = 0;
    let byteStride = 0;

    for (const [regIdx, scale] of lin.terms) {
      const ind = inductionMap.get(regIdx);
      if (ind !== undefined) {
        if ((ind.mask & space.addressMask) >>> 0 !== space.addressMask >>> 0) return undefined;
        byteStride += ind.step * scale;
      }
      if (scale === 1 && baseRegIndex === -1) {
        baseRegIndex = regIdx;
      } else if (idxRegIndex === -1 && (scale === 1 || scale === 2 || scale === 4)) {
        idxRegIndex = regIdx;
        idxScale = scale;
      } else {
        return undefined;
      }
    }

    if (byteStride === width) {
      hasUnitStrideAccess = true;
    } else if (byteStride === 0 && !isStore) {
      // Loop-invariant scalar load broadcast into lanes
    } else {
      return undefined;
    }

    return {
      opIdx,
      isStore,
      spaceIndex,
      width,
      signed,
      baseRegIndex,
      idxRegIndex,
      idxScale,
      byteStride,
      constOffset: lin.constOffset,
      valId,
    };
  };

  for (const ld of memLoads) {
    const acc = parseMemAccess(
      ld.opIdx,
      false,
      ld.spaceIdx,
      ld.width,
      ld.signed,
      ld.addrId,
      ld.resId,
    );
    if (acc === undefined) return undefined;
    memAccesses.push(acc);
    loadByResId.set(ld.resId, acc);
  }
  for (const st of memStores) {
    const acc = parseMemAccess(st.opIdx, true, st.spaceIdx, st.width, false, st.addrId, st.valId);
    if (acc === undefined) return undefined;
    memAccesses.push(acc);
  }
  if (!hasUnitStrideAccess) return undefined;

  // Reject in-place stencil self-overlap on the exact same (space, baseReg, idxReg, idxScale) stream
  for (const st of memAccesses) {
    if (!st.isStore) continue;
    for (const other of memAccesses) {
      if (other === st) continue;
      if (
        other.spaceIndex === st.spaceIndex &&
        other.baseRegIndex === st.baseRegIndex &&
        other.idxRegIndex === st.idxRegIndex &&
        other.idxScale === st.idxScale
      ) {
        // Same pointer stream: safe ONLY if it's a load at the exact same offset & width (in-place elementwise)
        if (other.isStore || other.constOffset !== st.constOffset || other.width !== st.width) {
          return undefined;
        }
      }
    }
  }

  // Collect all SSA ops required to evaluate stores & reduction deltas
  const neededOpSet = new Set<number>();
  const invariantRegSet = new Set<number>();
  const visitedVals = new Set<number>();

  const isLoopInvariantVal = (valId: number): boolean => {
    const id = stripCopy(valId);
    if (constOf(id) !== undefined) return true;
    const defIdx = valDefOp.get(id);
    if (defIdx === undefined) return false;
    const base = defIdx * IR_STRIDE;
    const op = tape[base]! as CpuOp;
    if (op === CpuOp.READ_REG) {
      const regIdx = tape[base + 2]!;
      return !writeByReg.has(regIdx);
    }
    return false;
  };

  const traceValue = (valId: number): boolean => {
    if (visitedVals.has(valId)) return true;
    visitedVals.add(valId);
    if (valKinds[valId] !== VAL_KIND_I32) return false;
    const opIdx = valDefOp.get(valId);
    if (opIdx === undefined) return false;
    const base = opIdx * IR_STRIDE;
    const op = tape[base]! as CpuOp;
    const a = tape[base + 2]!;
    const b = tape[base + 3]!;
    const c = tape[base + 4]!;

    if (op === CpuOp.LOAD) {
      if (!loadByResId.has(valId)) return false;
      neededOpSet.add(opIdx);
      return true;
    }
    if (op === CpuOp.READ_REG) {
      const fwd = forwardedRegRead.get(valId);
      if (fwd !== undefined) {
        // Intra-iteration scratch register write -> read (e.g. post if-convert SELECT)
        if (!traceValue(fwd)) return false;
        neededOpSet.add(writeByReg.get(a)!.opIdx);
        neededOpSet.add(opIdx);
        return true;
      }
      const regIdx = a;
      if (writeByReg.has(regIdx)) return false; // must be loop-invariant
      const reg = core.registers[regIdx]!;
      if (reg.kind !== 'i32' || reg.aliasBaseIndex >= 0 || reg.constZero) return false;
      invariantRegSet.add(regIdx);
      neededOpSet.add(opIdx);
      return true;
    }
    if (!isSimdVectorizablePureOp(op)) return false;

    if (op === CpuOp.SHL_I32 || op === CpuOp.SHRU_I32 || op === CpuOp.SHRS_I32) {
      // Wasm SIMD shifts require a scalar (loop-invariant) shift count
      if (!isLoopInvariantVal(b)) return false;
      if (!traceValue(a)) return false;
      if (!traceValue(b)) return false;
      neededOpSet.add(opIdx);
      return true;
    }

    if (hasValArgA(op) && a >= 0 && !traceValue(a)) return false;
    if (hasValArgB(op) && b >= 0 && !traceValue(b)) return false;
    if (hasValArgC(op) && c >= 0 && !traceValue(c)) return false;
    neededOpSet.add(opIdx);
    return true;
  };

  for (const st of memAccesses) {
    if (st.isStore) {
      if (!traceValue(st.valId)) return undefined;
      neededOpSet.add(st.opIdx);
    }
  }
  for (const red of reductionMap.values()) {
    if (!traceValue(red.deltaValId)) return undefined;
  }

  const bodyOps = [...neededOpSet].sort((x, y) => x - y);
  if (bodyOps.length === 0) return undefined;

  // Require real compute, multi-tap access, or reduction (plain 1:1 copy/fill belongs to memcopy/memfill)
  const hasComputeOrReduction =
    reductionMap.size > 0 ||
    memLoads.length > 1 ||
    memStores.length > 1 ||
    bodyOps.some((idx) => {
      const op = tape[idx * IR_STRIDE]! as CpuOp;
      return (
        op !== CpuOp.LOAD &&
        op !== CpuOp.STORE &&
        op !== CpuOp.CONST_I32 &&
        op !== CpuOp.READ_REG &&
        op !== CpuOp.COPY
      );
    });
  if (!hasComputeOrReduction) return undefined;

  // Determine optimal lane mode: i8x16 (16-wide), i16x8_dot (8-wide FIR), i16x8 (8-wide), or i32x4 (4-wide)
  const reductions = [...reductionMap.values()];
  const invariantRegGuards = new Map<number, number | undefined>();
  for (const r of invariantRegSet) invariantRegGuards.set(r, undefined);

  // Check if all value uses of compare ops are only SELECT conditions (for i8x16/i16x8)
  const bodyValUsers = new Map<number, { op: CpuOp; argPos: 'a' | 'b' | 'c' }[]>();
  const addUser = (vId: number, op: CpuOp, argPos: 'a' | 'b' | 'c') => {
    let list = bodyValUsers.get(vId);
    if (list === undefined) {
      list = [];
      bodyValUsers.set(vId, list);
    }
    list.push({ op, argPos });
  };
  for (const opIdx of bodyOps) {
    const base = opIdx * IR_STRIDE;
    const op = tape[base]! as CpuOp;
    const a = tape[base + 2]!;
    const b = tape[base + 3]!;
    const c = tape[base + 4]!;
    if (op === CpuOp.STORE) {
      addUser(b, op, 'b');
    } else if (op === CpuOp.WRITE_REG) {
      addUser(a, op, 'a');
    } else if (op !== CpuOp.LOAD && op !== CpuOp.READ_REG) {
      if (hasValArgA(op) && a >= 0) addUser(a, op, 'a');
      if (hasValArgB(op) && b >= 0) addUser(b, op, 'b');
      if (hasValArgC(op) && c >= 0) addUser(c, op, 'c');
    }
  }
  for (const red of reductions) {
    addUser(red.deltaValId, CpuOp.ADD_I32, 'a');
  }

  const tryNarrowMode = (
    width: 1 | 2,
  ): { ok: boolean; guards: Map<number, number | undefined> } => {
    const maxU = width === 1 ? 0xff : 0xffff;
    const maxShift = width === 1 ? 7 : 15;
    if (memAccesses.some((m) => m.width !== width || m.signed))
      return { ok: false, guards: new Map() };
    if (reductions.length > 1) return { ok: false, guards: new Map() };
    if (reductions.length === 1 && (width !== 1 || reductions[0]!.op !== 'add')) {
      return { ok: false, guards: new Map() };
    }

    // Track exact range class: 'u' (proven in [0, maxU]), 'mod' (valid only mod (maxU+1)), 'mask' (boolean mask)
    const rangeOf = new Map<number, 'u' | 'mod' | 'mask'>();
    const guards = new Map<number, number | undefined>();
    for (const r of invariantRegSet) guards.set(r, undefined);

    for (const opIdx of bodyOps) {
      const base = opIdx * IR_STRIDE;
      const op = tape[base]! as CpuOp;
      const r = tape[base + 1]!;
      const a = tape[base + 2]!;
      const b = tape[base + 3]!;
      const c = tape[base + 4]!;

      if (op === CpuOp.LOAD) {
        rangeOf.set(r, 'u');
      } else if (op === CpuOp.WRITE_REG) {
        // Scratch register intra-iteration write: track written value's range
      } else if (op === CpuOp.CONST_I32) {
        rangeOf.set(r, a >>> 0 <= maxU ? 'u' : 'mod');
      } else if (op === CpuOp.READ_REG) {
        const fwd = forwardedRegRead.get(r);
        if (fwd !== undefined) {
          const rf = rangeOf.get(fwd);
          if (rf === 'mask') return { ok: false, guards };
          rangeOf.set(r, rf ?? 'mod');
        } else {
          // Guard runtime value <= maxU if this reg feeds any compare or shift
          const users = bodyValUsers.get(r) ?? [];
          const needsBound = users.some(
            (u) =>
              isCompareOp(u.op) ||
              u.op === CpuOp.SHRU_I32 ||
              (u.op === CpuOp.SELECT && u.argPos === 'a'),
          );
          if (needsBound) {
            guards.set(a, maxU);
            rangeOf.set(r, 'u');
          } else {
            rangeOf.set(r, 'mod');
          }
        }
      } else if (op === CpuOp.COPY) {
        rangeOf.set(r, rangeOf.get(a) ?? 'mod');
      } else if (op === CpuOp.ZEXT8_I32) {
        if (width === 1) rangeOf.set(r, 'u');
        else return { ok: false, guards };
      } else if (op === CpuOp.ZEXT16_I32) {
        if (width === 2) rangeOf.set(r, 'u');
        else return { ok: false, guards };
      } else if (op === CpuOp.AND_I32) {
        const ra = rangeOf.get(a);
        const rb = rangeOf.get(b);
        if (ra === 'mask' || rb === 'mask') return { ok: false, guards };
        rangeOf.set(r, ra === 'u' || rb === 'u' ? 'u' : 'mod');
      } else if (op === CpuOp.OR_I32 || op === CpuOp.XOR_I32) {
        const ra = rangeOf.get(a);
        const rb = rangeOf.get(b);
        if (ra === 'mask' || rb === 'mask') return { ok: false, guards };
        rangeOf.set(r, ra === 'u' && rb === 'u' ? 'u' : 'mod');
      } else if (op === CpuOp.ADD_I32 || op === CpuOp.SUB_I32) {
        const ra = rangeOf.get(a);
        const rb = rangeOf.get(b);
        if (ra === 'mask' || rb === 'mask') return { ok: false, guards };
        rangeOf.set(r, 'mod');
      } else if (op === CpuOp.SHRU_I32) {
        const sh = constOf(b);
        if (sh === undefined || sh < 0 || sh > maxShift || rangeOf.get(a) !== 'u') {
          return { ok: false, guards };
        }
        rangeOf.set(r, 'u');
      } else if (op === CpuOp.SHL_I32) {
        const sh = constOf(b);
        if (sh === undefined || sh < 0 || sh > maxShift || rangeOf.get(a) === 'mask') {
          return { ok: false, guards };
        }
        rangeOf.set(r, 'mod');
      } else if (op === CpuOp.EQZ_I32) {
        if (rangeOf.get(a) !== 'u') return { ok: false, guards };
        const users = bodyValUsers.get(r) ?? [];
        if (users.some((u) => u.op !== CpuOp.SELECT || u.argPos !== 'a')) {
          return { ok: false, guards };
        }
        rangeOf.set(r, 'mask');
      } else if (op >= CpuOp.EQ_I32 && op <= CpuOp.GEU_I32) {
        if (rangeOf.get(a) !== 'u' || rangeOf.get(b) !== 'u') return { ok: false, guards };
        const users = bodyValUsers.get(r) ?? [];
        if (users.some((u) => u.op !== CpuOp.SELECT || u.argPos !== 'a')) {
          return { ok: false, guards };
        }
        rangeOf.set(r, 'mask');
      } else if (op === CpuOp.SELECT) {
        const rc = rangeOf.get(a);
        const rt = rangeOf.get(b);
        const rf = rangeOf.get(c);
        if ((rc !== 'mask' && rc !== 'u') || rt === 'mask' || rf === 'mask') {
          return { ok: false, guards };
        }
        rangeOf.set(r, rt === 'u' && rf === 'u' ? 'u' : 'mod');
      } else if (op === CpuOp.STORE) {
        if (rangeOf.get(b) === 'mask') return { ok: false, guards };
      } else {
        return { ok: false, guards };
      }
    }

    if (reductions.length === 1) {
      if (rangeOf.get(reductions[0]!.deltaValId) !== 'u') return { ok: false, guards };
    }
    return { ok: true, guards };
  };

  // Check 8-wide i16x8 dot-product fast path for FIR / dot-product (u8/s8/s16 * u8/s8/s16 -> i32 add reduction)
  const isDot16FastPath = (): boolean => {
    if (memStores.length !== 0 || reductions.length !== 1 || reductions[0]!.op !== 'add') {
      return false;
    }
    const deltaId = stripCopy(reductions[0]!.deltaValId);
    const dIdx = valDefOp.get(deltaId);
    if (dIdx === undefined || tape[dIdx * IR_STRIDE] !== CpuOp.MUL_I32) return false;
    const lhsId = stripCopy(tape[dIdx * IR_STRIDE + 2]!);
    const rhsId = stripCopy(tape[dIdx * IR_STRIDE + 3]!);
    const okOperand = (id: number): boolean => {
      const ld = loadByResId.get(id);
      if (ld !== undefined) {
        return ld.width === 1 || (ld.width === 2 && ld.signed);
      }
      const cv = constOf(id);
      if (cv !== undefined) return cv >= -32768 && cv <= 32767;
      return false;
    };
    return okOperand(lhsId) && okOperand(rhsId);
  };

  let laneMode: 'i8x16' | 'i16x8' | 'i16x8_dot' | 'i32x4' = 'i32x4';
  let lanes: 4 | 8 | 16 = 4;
  let finalGuards = invariantRegGuards;

  const try8 = tryNarrowMode(1);
  if (try8.ok) {
    laneMode = 'i8x16';
    lanes = 16;
    finalGuards = try8.guards;
  } else if (isDot16FastPath()) {
    laneMode = 'i16x8_dot';
    lanes = 8;
  } else {
    const try16 = tryNarrowMode(2);
    if (try16.ok) {
      laneMode = 'i16x8';
      lanes = 8;
      finalGuards = try16.guards;
    }
  }

  const invariantRegs: CpuSimdInvariantRegGuard[] = [];
  for (const [regIndex, maxUnsigned] of finalGuards) {
    invariantRegs.push(maxUnsigned !== undefined ? { regIndex, maxUnsigned } : { regIndex });
  }

  return {
    kind: 'simd',
    lanes,
    laneMode,
    cntRegIndex: cntMatch.cntRegIndex,
    cntStep: cntMatch.cntStep,
    cntLimit: cntMatch.cntLimit,
    cntLimitRegIndex: cntMatch.cntLimitRegIndex,
    cntMask: cntMatch.cntMask,
    cntCondOp: cntMatch.cntCondOp,
    inductions: [...inductionMap.values()],
    reductions,
    memAccesses,
    invariantRegs,
    bodyOps,
    loopCycles,
  };
}
