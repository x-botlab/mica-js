import { CpuOp, IR_STRIDE, VAL_KIND_I32, unpackMemSigned, unpackMemWidth } from '../opcodes.js';
import {
  createIdentityAlias,
  resolveAlias,
  rewriteOpValRefs,
  type CpuOptContext,
  type CpuOptimizationPass,
} from './context.js';

function ctz32(x: number): number {
  const u = x >>> 0;
  if (u === 0) return 32;
  return 31 - Math.clz32(u & -u);
}

function popcnt32(x: number): number {
  let u = x >>> 0;
  u -= (u >>> 1) & 0x55555555;
  u = (u & 0x33333333) + ((u >>> 2) & 0x33333333);
  return (Math.imul((u + (u >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24) | 0;
}

function signedMinFromKnownBits(kz: number, ko: number): number {
  return ko | (~kz & 0x8000_0000) | 0;
}

function signedMaxFromKnownBits(kz: number, ko: number): number {
  return (~kz & 0x7fff_ffff) | (ko & 0x8000_0000) | 0;
}

/**
 * Derives common KnownBits prefix for any unsigned interval [uMin, uMax] (0 <= uMin <= uMax <= 0xffff_ffff).
 */
function knownBitsFromUnsignedRange(uMin: number, uMax: number): [number, number] {
  const lo = uMin >>> 0;
  const hi = uMax >>> 0;
  if (lo === hi) return [~lo >>> 0, lo];
  const diff = (lo ^ hi) >>> 0;
  const lz = Math.clz32(diff);
  const unknownMask = (0xffff_ffff >>> lz) >>> 0;
  const knownMask = ~unknownMask >>> 0;
  return [(~lo & knownMask) >>> 0, (lo & knownMask) >>> 0];
}

/**
 * LLVM-style KnownBits transfer for 32-bit addition `lhs + rhs + carry` where carry in [cinMin, cinMax] subset {0, 1}.
 */
function computeAddCarryKnownBits(
  lhsZero: number,
  lhsOne: number,
  rhsZero: number,
  rhsOne: number,
  cinMin: 0 | 1,
  cinMax: 0 | 1,
): [number, number] {
  const lhsMax = ~lhsZero >>> 0;
  const lhsMin = lhsOne >>> 0;
  const rhsMax = ~rhsZero >>> 0;
  const rhsMin = rhsOne >>> 0;

  const sumMax = (lhsMax + rhsMax + cinMax) >>> 0;
  const sumMin = (lhsMin + rhsMin + cinMin) >>> 0;

  const carryKnownZero = ~(sumMax ^ lhsMax ^ rhsMax) >>> 0;
  const carryKnownOne = (sumMin ^ lhsMin ^ rhsMin) >>> 0;

  const abZero = ((lhsZero & rhsZero) | (lhsOne & rhsOne)) >>> 0;
  const abOne = ((lhsZero & rhsOne) | (lhsOne & rhsZero)) >>> 0;

  const resZero = ((abZero & carryKnownZero) | (abOne & carryKnownOne)) >>> 0;
  const resOne = ((abZero & carryKnownOne) | (abOne & carryKnownZero)) >>> 0;
  return [resZero, resOne];
}

function shiftLeftKnownBits(kz: number, ko: number, sh: number): [number, number] {
  if (sh === 0) return [kz >>> 0, ko >>> 0];
  const lowZeros = 0xffff_ffff >>> (32 - sh);
  return [(((kz << sh) >>> 0) | lowZeros) >>> 0, (ko << sh) >>> 0];
}

function shiftRightUnsignedKnownBits(kz: number, ko: number, sh: number): [number, number] {
  if (sh === 0) return [kz >>> 0, ko >>> 0];
  const topZeros = (0xffff_ffff << (32 - sh)) >>> 0;
  return [((kz >>> sh) | topZeros) >>> 0, (ko >>> sh) >>> 0];
}

function shiftRightSignedKnownBits(kz: number, ko: number, sh: number): [number, number] {
  if (sh === 0) return [kz >>> 0, ko >>> 0];
  const topMask = (0xffff_ffff << (32 - sh)) >>> 0;
  if ((kz & 0x8000_0000) !== 0) {
    return [((kz >>> sh) | topMask) >>> 0, (ko >>> sh) >>> 0];
  }
  if ((ko & 0x8000_0000) !== 0) {
    return [(kz >>> sh) >>> 0, ((ko >>> sh) | topMask) >>> 0];
  }
  return [(kz >>> sh) >>> 0, (ko >>> sh) >>> 0];
}

function rotlKnownBits(kz: number, ko: number, sh: number): [number, number] {
  if (sh === 0) return [kz >>> 0, ko >>> 0];
  return [((kz << sh) | (kz >>> (32 - sh))) >>> 0, ((ko << sh) | (ko >>> (32 - sh))) >>> 0];
}

function rotrKnownBits(kz: number, ko: number, sh: number): [number, number] {
  if (sh === 0) return [kz >>> 0, ko >>> 0];
  return [((kz >>> sh) | (kz << (32 - sh))) >>> 0, ((ko >>> sh) | (ko << (32 - sh))) >>> 0];
}

function computeVarShiftKnownBits(
  op: CpuOp,
  kzA: number,
  koA: number,
  kzB: number,
  koB: number,
): [number, number] {
  const kzB5 = kzB & 31;
  const koB5 = koB & 31;
  if ((kzB5 | koB5) === 31) {
    const sh = koB5;
    if (op === CpuOp.SHL_I32) return shiftLeftKnownBits(kzA, koA, sh);
    if (op === CpuOp.SHRU_I32) return shiftRightUnsignedKnownBits(kzA, koA, sh);
    if (op === CpuOp.SHRS_I32) return shiftRightSignedKnownBits(kzA, koA, sh);
    if (op === CpuOp.ROTL_I32) return rotlKnownBits(kzA, koA, sh);
    return rotrKnownBits(kzA, koA, sh);
  }

  let accZero = 0xffff_ffff;
  let accOne = 0xffff_ffff;
  for (let s = 0; s < 32; s++) {
    if ((s & kzB5) !== 0 || (~s & koB5) !== 0) continue;
    let sz: number;
    let so: number;
    if (op === CpuOp.SHL_I32) [sz, so] = shiftLeftKnownBits(kzA, koA, s);
    else if (op === CpuOp.SHRU_I32) [sz, so] = shiftRightUnsignedKnownBits(kzA, koA, s);
    else if (op === CpuOp.SHRS_I32) [sz, so] = shiftRightSignedKnownBits(kzA, koA, s);
    else if (op === CpuOp.ROTL_I32) [sz, so] = rotlKnownBits(kzA, koA, s);
    else [sz, so] = rotrKnownBits(kzA, koA, s);

    accZero = (accZero & sz) >>> 0;
    accOne = (accOne & so) >>> 0;
    if (accZero === 0 && accOne === 0) break;
  }
  return [accZero >>> 0, accOne >>> 0];
}

function isCompletelyKnown(kz: number, ko: number): boolean {
  return (kz | ko) >>> 0 === 0xffff_ffff;
}

function isAlwaysZero(kz: number): boolean {
  return kz >>> 0 === 0xffff_ffff;
}

function isAlwaysNonZero(ko: number): boolean {
  return ko !== 0;
}

function isKnownBool(kz: number): boolean {
  return kz >>> 0 === 0xffff_fffe || kz >>> 0 === 0xffff_ffff;
}

function countNonNop(tape: Int32Array, fromOp: number, toOp: number): number {
  let n = 0;
  for (let k = fromOp; k <= toOp; k++) {
    if (tape[k * IR_STRIDE] !== CpuOp.NOP) n++;
  }
  return n;
}

function rebuildTargets(tape: Int32Array, opCount: number): number[] {
  const targets: number[] = [];
  const addTarget = (pc: number) => {
    const u = pc >>> 0;
    if (!targets.includes(u)) targets.push(u);
  };
  let ifDepth = 0;
  for (let i = 0; i < opCount; i++) {
    const base = i * IR_STRIDE;
    const op = tape[base]! as CpuOp;
    if (op === CpuOp.NOP) continue;
    if (op === CpuOp.IF) {
      ifDepth++;
    } else if (op === CpuOp.END_IF) {
      ifDepth--;
    } else if (op === CpuOp.BRANCH) {
      addTarget(tape[base + 2]!);
    } else if (op === CpuOp.COND_BRANCH) {
      addTarget(tape[base + 3]!);
      addTarget(tape[base + 4]!);
    } else if (op === CpuOp.FALLTHROUGH && ifDepth === 0) {
      addTarget(tape[base + 2]!);
    }
  }
  return targets;
}

function findMatchingElseEnd(
  tape: Int32Array,
  ifIdx: number,
  opCount: number,
): { elseIdx: number; endIdx: number } {
  let depth = 0;
  let elseIdx = -1;
  let endIdx = -1;
  for (let k = ifIdx + 1; k < opCount; k++) {
    const kop = tape[k * IR_STRIDE]! as CpuOp;
    if (kop === CpuOp.IF) {
      depth++;
    } else if (kop === CpuOp.ELSE) {
      if (depth === 0) elseIdx = k;
    } else if (kop === CpuOp.END_IF) {
      if (depth === 0) {
        endIdx = k;
        break;
      }
      depth--;
    }
  }
  return { elseIdx, endIdx };
}

type IfFrame =
  | { kind: 'kept'; ifOutIdx: number; elseOutIdx: number }
  | { kind: 'true-then' }
  | { kind: 'false-else' };

/**
 * KnownBits + Unsigned/Signed Range Analysis + Bitfield & Shift Chain Combining Pass.
 *
 * Tracks per-SSA-value `knownZero` & `knownOne` bitmasks (with invariant `(kz & ko) === 0`),
 * derives `[uMin, uMax]` and `[sMin, sMax]` intervals, folds constant/redundant masks, extensions,
 * disjoint comparisons, interval comparisons, proven no-carry/no-borrow, static IF/COND_BRANCH,
 * and combines shift/bitwise/RMW-bitfield chains.
 */
export const knownBitsPass: CpuOptimizationPass = {
  name: 'known-bits',
  run(ctx: CpuOptContext): boolean {
    const { core, tape, opCount } = ctx;
    if (opCount === 0) return false;

    let valCount = ctx.valCount;
    let valKinds = ctx.valKinds;
    let alias = createIdentityAlias(valCount);
    let knownZero = new Uint32Array(valCount);
    let knownOne = new Uint32Array(valCount);
    let uMin = new Uint32Array(valCount);
    let uMax = new Uint32Array(valCount).fill(0xffff_ffff);
    // Maps SSA valId -> emitted outIdx in straight-line scope; cleared at IF/ELSE/END_IF.
    let defOutOp = new Int32Array(valCount).fill(-1);
    const constValByImm = new Map<number, number>();

    let outTape = new Int32Array(Math.max(tape.length, opCount * IR_STRIDE));
    let outCount = 0;
    const ifStack: IfFrame[] = [];
    let changed = false;
    let targetsDirty = false;

    const ensureValCapacity = (needed: number) => {
      if (needed <= knownZero.length) return;
      let cap = Math.max(16, knownZero.length);
      while (cap < needed) cap *= 2;

      const nextAlias = new Int32Array(cap);
      nextAlias.set(alias);
      for (let k = alias.length; k < cap; k++) nextAlias[k] = k;
      alias = nextAlias;

      const nextKz = new Uint32Array(cap);
      nextKz.set(knownZero);
      knownZero = nextKz;

      const nextKo = new Uint32Array(cap);
      nextKo.set(knownOne);
      knownOne = nextKo;

      const nextUMin = new Uint32Array(cap);
      nextUMin.set(uMin);
      uMin = nextUMin;

      const nextUMax = new Uint32Array(cap).fill(0xffff_ffff);
      nextUMax.set(uMax);
      uMax = nextUMax;

      const nextDef = new Int32Array(cap).fill(-1);
      nextDef.set(defOutOp);
      defOutOp = nextDef;

      if (cap > valKinds.length) {
        const nextKinds = new Uint8Array(cap);
        nextKinds.set(valKinds);
        valKinds = nextKinds;
      }
    };

    const setKnownAndRange = (
      v: number,
      kzIn: number,
      koIn: number,
      minIn = 0,
      maxIn = 0xffff_ffff,
    ) => {
      let kz = kzIn >>> 0;
      let ko = koIn >>> 0;
      let lo = Math.max(minIn >>> 0, ko) >>> 0;
      let hi = Math.min(maxIn >>> 0, ~kz >>> 0) >>> 0;
      if (lo > hi) {
        lo = ko;
        hi = ~kz >>> 0;
      }
      const [rkz, rko] = knownBitsFromUnsignedRange(lo, hi);
      kz = (kz | rkz) >>> 0;
      ko = (ko | rko) >>> 0;
      knownZero[v] = kz;
      knownOne[v] = ko;
      uMin[v] = lo;
      uMax[v] = hi;
    };

    const getSignedMin = (v: number): number => {
      const lo = uMin[v]!;
      const hi = uMax[v]!;
      if (hi <= 0x7fff_ffff || lo >= 0x8000_0000) return lo | 0;
      return signedMinFromKnownBits(knownZero[v]!, knownOne[v]!);
    };

    const getSignedMax = (v: number): number => {
      const lo = uMin[v]!;
      const hi = uMax[v]!;
      if (hi <= 0x7fff_ffff || lo >= 0x8000_0000) return hi | 0;
      return signedMaxFromKnownBits(knownZero[v]!, knownOne[v]!);
    };

    const isValAlwaysZero = (v: number): boolean => uMax[v] === 0 || isAlwaysZero(knownZero[v]!);
    const isValAlwaysNonZero = (v: number): boolean =>
      uMin[v]! > 0 || isAlwaysNonZero(knownOne[v]!);

    const ensureOutCapacity = (neededOps: number) => {
      const neededWords = neededOps * IR_STRIDE;
      if (neededWords <= outTape.length) return;
      let cap = Math.max(IR_STRIDE * 16, outTape.length);
      while (cap < neededWords) cap *= 2;
      const next = new Int32Array(cap);
      next.set(outTape.subarray(0, outCount * IR_STRIDE));
      outTape = next;
    };

    const emitRawOp = (op: CpuOp, r: number, a: number, b: number, c: number): number => {
      ensureOutCapacity(outCount + 1);
      const idx = outCount++;
      const base = idx * IR_STRIDE;
      outTape[base] = op;
      outTape[base + 1] = r;
      outTape[base + 2] = a;
      outTape[base + 3] = b;
      outTape[base + 4] = c;
      return idx;
    };

    const getOrEmitConstI32 = (imm: number): number => {
      const v = imm | 0;
      const existing = constValByImm.get(v);
      if (existing !== undefined) return existing;
      const id = valCount++;
      ensureValCapacity(valCount);
      valKinds[id] = VAL_KIND_I32;
      const u = v >>> 0;
      knownOne[id] = u;
      knownZero[id] = ~u >>> 0;
      uMin[id] = u;
      uMax[id] = u;
      const idx = emitRawOp(CpuOp.CONST_I32, id, v, 0, 0);
      defOutOp[id] = idx;
      constValByImm.set(v, id);
      return id;
    };

    const emitConstI32For = (r: number, imm: number): void => {
      const v = imm | 0;
      const u = v >>> 0;
      knownOne[r] = u;
      knownZero[r] = ~u >>> 0;
      uMin[r] = u;
      uMax[r] = u;
      const idx = emitRawOp(CpuOp.CONST_I32, r, v, 0, 0);
      defOutOp[r] = idx;
      if (!constValByImm.has(v)) constValByImm.set(v, r);
      changed = true;
    };

    const aliasTo = (r: number, target: number): void => {
      const resolved = resolveAlias(alias, target);
      alias[r] = resolved;
      knownZero[r] = knownZero[resolved]!;
      knownOne[r] = knownOne[resolved]!;
      uMin[r] = uMin[resolved]!;
      uMax[r] = uMax[resolved]!;
      ctx.prunedOps++;
      changed = true;
    };

    const getChainConst = (valId: number): number | undefined => {
      const kz = knownZero[valId]!;
      const ko = knownOne[valId]!;
      return isCompletelyKnown(kz, ko) ? ko | 0 : undefined;
    };

    const matchInnerBinaryConst = (
      innerValId: number,
      expectedOp: CpuOp,
    ): { x: number; imm: number; cValId: number } | undefined => {
      const idx = defOutOp[innerValId]!;
      if (idx < 0) return undefined;
      const ib = idx * IR_STRIDE;
      if (outTape[ib] !== expectedOp) return undefined;
      const ia = outTape[ib + 2]!;
      const ibArg = outTape[ib + 3]!;
      const bConst = getChainConst(ibArg);
      if (bConst !== undefined) return { x: ia, imm: bConst, cValId: ibArg };
      // Symmetric for commutative ops (AND/OR/XOR)
      if (
        expectedOp === CpuOp.AND_I32 ||
        expectedOp === CpuOp.OR_I32 ||
        expectedOp === CpuOp.XOR_I32
      ) {
        const aConst = getChainConst(ia);
        if (aConst !== undefined) return { x: ibArg, imm: aConst, cValId: ia };
      }
      return undefined;
    };

    const emitAndI32 = (r: number, lhs: number, rhs: number): void => {
      const kz = (knownZero[lhs]! | knownZero[rhs]!) >>> 0;
      const ko = (knownOne[lhs]! & knownOne[rhs]!) >>> 0;
      if (isCompletelyKnown(kz, ko)) {
        emitConstI32For(r, ko | 0);
        return;
      }
      if (lhs === rhs || isCompletelyKnown(knownZero[lhs]! | knownOne[rhs]!, 0)) {
        aliasTo(r, lhs);
        return;
      }
      if (isCompletelyKnown(knownZero[rhs]! | knownOne[lhs]!, 0)) {
        aliasTo(r, rhs);
        return;
      }

      // Try chain combine `(x & m1) & m2` or `(zext8(x)) & m2`
      let curLhs = lhs;
      let curRhs = rhs;
      const rhsConst = getChainConst(curRhs);
      const lhsConst = getChainConst(curLhs);
      const varArg = rhsConst !== undefined ? curLhs : lhsConst !== undefined ? curRhs : -1;
      const m2 = rhsConst !== undefined ? rhsConst : lhsConst;
      if (varArg >= 0 && m2 !== undefined) {
        const innerAnd = matchInnerBinaryConst(varArg, CpuOp.AND_I32);
        if (innerAnd !== undefined) {
          const combined = (innerAnd.imm & m2) | 0;
          if (combined === 0) {
            emitConstI32For(r, 0);
            return;
          }
          if (combined === m2) {
            curLhs = innerAnd.x;
            curRhs = rhsConst !== undefined ? rhs : lhs;
            changed = true;
          } else {
            curLhs = innerAnd.x;
            curRhs = getOrEmitConstI32(combined);
            changed = true;
          }
        } else {
          const innerIdx = defOutOp[varArg]!;
          if (innerIdx >= 0) {
            const innerBase = innerIdx * IR_STRIDE;
            const innerOp = outTape[innerBase]! as CpuOp;
            if (innerOp === CpuOp.ZEXT8_I32 || innerOp === CpuOp.ZEXT16_I32) {
              const mask = innerOp === CpuOp.ZEXT8_I32 ? 0xff : 0xffff;
              const combined = (mask & m2) | 0;
              curLhs = outTape[innerBase + 2]!;
              curRhs =
                combined === m2
                  ? rhsConst !== undefined
                    ? rhs
                    : lhs
                  : getOrEmitConstI32(combined);
              changed = true;
            }
          }
        }
      }

      // General RMW bitfield simplification: `(A | B) & M`
      for (let pass = 0; pass < 2; pass++) {
        const candOr = pass === 0 ? curLhs : curRhs;
        const candMask = pass === 0 ? curRhs : curLhs;
        const orIdx = defOutOp[candOr]!;
        if (orIdx < 0) continue;
        const orBase = orIdx * IR_STRIDE;
        const orOp = outTape[orBase]! as CpuOp;
        if (orOp !== CpuOp.OR_I32 && orOp !== CpuOp.XOR_I32) continue;

        const orA = outTape[orBase + 2]!;
        const orB = outTape[orBase + 3]!;
        const maskPossibleOne = ~knownZero[candMask]! >>> 0;

        let kept: number | undefined;
        if ((knownZero[orA]! & maskPossibleOne) === maskPossibleOne) {
          kept = orB;
        } else if ((knownZero[orB]! & maskPossibleOne) === maskPossibleOne) {
          kept = orA;
        }
        if (kept !== undefined) {
          if (isCompletelyKnown(knownZero[kept]! | knownOne[candMask]!, 0)) {
            aliasTo(r, kept);
            return;
          }
          // Replace `(A | B) & M` with `kept & M`, and recursively combine `kept & M` if possible
          changed = true;
          emitAndI32(r, kept, candMask);
          return;
        }
      }

      setKnownAndRange(r, kz, ko, 0, Math.min(uMax[curLhs]!, uMax[curRhs]!));
      defOutOp[r] = emitRawOp(CpuOp.AND_I32, r, curLhs, curRhs, 0);
    };

    for (let i = 0; i < opCount; i++) {
      const inBase = i * IR_STRIDE;
      const op = tape[inBase]! as CpuOp;
      if (op === CpuOp.NOP) continue;

      const rawR = tape[inBase + 1]!;
      const rawA = tape[inBase + 2]!;
      const rawB = tape[inBase + 3]!;
      const rawC = tape[inBase + 4]!;

      if (op === CpuOp.IF) {
        defOutOp.fill(-1);
        constValByImm.clear();
        const cond = resolveAlias(alias, rawA);
        if (isValAlwaysNonZero(cond)) {
          ifStack.push({ kind: 'true-then' });
          ctx.prunedOps++;
          targetsDirty = true;
          changed = true;
          continue;
        }
        if (isValAlwaysZero(cond)) {
          const { elseIdx, endIdx } = findMatchingElseEnd(tape, i, opCount);
          if (endIdx >= 0) {
            if (elseIdx >= 0) {
              ctx.prunedOps += countNonNop(tape, i, elseIdx);
              ifStack.push({ kind: 'false-else' });
              i = elseIdx;
            } else {
              ctx.prunedOps += countNonNop(tape, i, endIdx);
              i = endIdx;
            }
            targetsDirty = true;
            changed = true;
            continue;
          }
        }
        const ifOutIdx = emitRawOp(CpuOp.IF, rawR, cond, rawB, rawC);
        ifStack.push({ kind: 'kept', ifOutIdx, elseOutIdx: -1 });
        continue;
      }

      if (op === CpuOp.ELSE) {
        defOutOp.fill(-1);
        constValByImm.clear();
        const top = ifStack[ifStack.length - 1];
        if (top !== undefined && top.kind === 'true-then') {
          ifStack.pop();
          // Scan from matching IF? No, find matching END_IF at depth 0 starting from i + 1
          let depth = 0;
          let endIdx = -1;
          for (let k = i + 1; k < opCount; k++) {
            const kop = tape[k * IR_STRIDE]! as CpuOp;
            if (kop === CpuOp.IF) depth++;
            else if (kop === CpuOp.END_IF) {
              if (depth === 0) {
                endIdx = k;
                break;
              }
              depth--;
            }
          }
          if (endIdx >= 0) {
            ctx.prunedOps += countNonNop(tape, i, endIdx);
            i = endIdx;
            changed = true;
            continue;
          }
        }
        if (top !== undefined && top.kind === 'kept') {
          const elseOutIdx = emitRawOp(CpuOp.ELSE, 0, 0, 0, 0);
          top.elseOutIdx = elseOutIdx;
          outTape[top.ifOutIdx * IR_STRIDE + 3] = elseOutIdx;
        }
        continue;
      }

      if (op === CpuOp.END_IF) {
        defOutOp.fill(-1);
        constValByImm.clear();
        const top = ifStack.pop();
        if (top !== undefined && top.kind === 'kept') {
          const endOutIdx = emitRawOp(CpuOp.END_IF, 0, 0, 0, 0);
          outTape[top.ifOutIdx * IR_STRIDE + 4] = endOutIdx;
          if (top.elseOutIdx >= 0) {
            outTape[top.elseOutIdx * IR_STRIDE + 3] = endOutIdx;
          } else {
            outTape[top.ifOutIdx * IR_STRIDE + 3] = endOutIdx;
          }
        } else if (top !== undefined) {
          ctx.prunedOps++;
          changed = true;
        }
        continue;
      }

      // Emit provisionally and rewrite all valId references using alias
      const outIdx = emitRawOp(op, rawR, rawA, rawB, rawC);
      const outBase = outIdx * IR_STRIDE;
      rewriteOpValRefs(outTape, outBase, op, alias);

      const r = outTape[outBase + 1]!;
      const a = outTape[outBase + 2]!;
      const b = outTape[outBase + 3]!;
      const c = outTape[outBase + 4]!;

      if (op === CpuOp.COND_BRANCH) {
        if (isValAlwaysNonZero(a) || isValAlwaysZero(a)) {
          const takenPc = (isValAlwaysNonZero(a) ? b : c) >>> 0;
          outTape[outBase] = CpuOp.BRANCH;
          outTape[outBase + 1] = 0;
          outTape[outBase + 2] = takenPc | 0;
          outTape[outBase + 3] = 0;
          outTape[outBase + 4] = 0;
          targetsDirty = true;
          changed = true;
        }
        continue;
      }

      if (op === CpuOp.CONST_I32) {
        defOutOp[r] = outIdx;
        const u = a >>> 0;
        knownOne[r] = u;
        knownZero[r] = ~u >>> 0;
        uMin[r] = u;
        uMax[r] = u;
        if (!constValByImm.has(a | 0)) constValByImm.set(a | 0, r);
        continue;
      }

      if (op === CpuOp.COPY) {
        outCount--; // drop provisionally emitted COPY
        aliasTo(r, a);
        continue;
      }

      if (op === CpuOp.READ_REG) {
        defOutOp[r] = outIdx;
        const reg = core.registers[a]!;
        if (reg.constZero && reg.kind === 'i32') {
          outCount--;
          emitConstI32For(r, 0);
        } else if (reg.type === 'u8') {
          setKnownAndRange(r, 0xffff_ff00, 0, 0, 0xff);
        } else if (reg.type === 'u16') {
          setKnownAndRange(r, 0xffff_0000, 0, 0, 0xffff);
        }
        continue;
      }

      if (op === CpuOp.READ_FLAG) {
        defOutOp[r] = outIdx;
        setKnownAndRange(r, 0xffff_fffe, 0, 0, 1);
        continue;
      }

      if (op === CpuOp.LOAD) {
        defOutOp[r] = outIdx;
        if (valKinds[r] === VAL_KIND_I32 && !unpackMemSigned(c)) {
          const w = unpackMemWidth(c);
          if (w === 1) setKnownAndRange(r, 0xffff_ff00, 0, 0, 0xff);
          else if (w === 2) setKnownAndRange(r, 0xffff_0000, 0, 0, 0xffff);
        }
        continue;
      }

      if (op === CpuOp.SELECT) {
        if (isValAlwaysNonZero(a)) {
          outCount--;
          aliasTo(r, b);
          continue;
        }
        if (isValAlwaysZero(a)) {
          outCount--;
          aliasTo(r, c);
          continue;
        }
        if (b === c) {
          outCount--;
          aliasTo(r, b);
          continue;
        }
        if (valKinds[r] === VAL_KIND_I32) {
          const kz = (knownZero[b]! & knownZero[c]!) >>> 0;
          const ko = (knownOne[b]! & knownOne[c]!) >>> 0;
          const lo = Math.min(uMin[b]!, uMin[c]!) >>> 0;
          const hi = Math.max(uMax[b]!, uMax[c]!) >>> 0;
          if (isCompletelyKnown(kz, ko) || lo === hi) {
            outCount--;
            emitConstI32For(r, (lo === hi ? lo : ko) | 0);
            continue;
          }
          // SELECT(boolCond, 1, 0) === boolCond
          if (
            isKnownBool(knownZero[a]!) &&
            isValAlwaysNonZero(b) &&
            uMax[b] === 1 &&
            isValAlwaysZero(c)
          ) {
            outCount--;
            aliasTo(r, a);
            continue;
          }
          setKnownAndRange(r, kz, ko, lo, hi);
        }
        defOutOp[r] = outIdx;
        continue;
      }

      // i64/f32/f64 comparisons & STORE_COND produce i32 0 | 1
      if (
        op === CpuOp.EQZ_I64 ||
        (op >= CpuOp.EQ_I64 && op <= CpuOp.GEU_I64) ||
        (op >= CpuOp.EQ_F32 && op <= CpuOp.GE_F32) ||
        (op >= CpuOp.EQ_F64 && op <= CpuOp.GE_F64) ||
        op === CpuOp.STORE_COND
      ) {
        defOutOp[r] = outIdx;
        setKnownAndRange(r, 0xffff_fffe, 0, 0, 1);
        continue;
      }

      if (op < CpuOp.ADD_I32 || op > CpuOp.GEU_I32) {
        continue;
      }

      // ---- i32 Unary Ops ----
      if (op >= CpuOp.CLZ_I32 && op <= CpuOp.PARITY8) {
        const kzA = knownZero[a]!;
        const koA = knownOne[a]!;

        if (op === CpuOp.ZEXT8_I32) {
          const kz = (kzA | 0xffff_ff00) >>> 0;
          const ko = koA & 0xff;
          if (isCompletelyKnown(kz, ko)) {
            outCount--;
            emitConstI32For(r, ko | 0);
            continue;
          }
          if (uMax[a]! <= 0xff) {
            outCount--;
            aliasTo(r, a);
            continue;
          }
          setKnownAndRange(r, kz, ko, 0, 0xff);
          defOutOp[r] = outIdx;
          continue;
        }

        if (op === CpuOp.ZEXT16_I32) {
          const kz = (kzA | 0xffff_0000) >>> 0;
          const ko = koA & 0xffff;
          if (isCompletelyKnown(kz, ko)) {
            outCount--;
            emitConstI32For(r, ko | 0);
            continue;
          }
          if (uMax[a]! <= 0xffff) {
            outCount--;
            aliasTo(r, a);
            continue;
          }
          setKnownAndRange(r, kz, ko, 0, 0xffff);
          defOutOp[r] = outIdx;
          continue;
        }

        if (op === CpuOp.SEXT8_I32) {
          if ((kzA & 0x80) !== 0) {
            const kz = (kzA | 0xffff_ff00) >>> 0;
            const ko = koA & 0x7f;
            if (isCompletelyKnown(kz, ko)) {
              outCount--;
              emitConstI32For(r, ko | 0);
              continue;
            }
            if (uMax[a]! <= 0xff) {
              outCount--;
              aliasTo(r, a);
              continue;
            }
            // Sign bit known 0: SEXT8 -> ZEXT8
            outTape[outBase] = CpuOp.ZEXT8_I32;
            setKnownAndRange(r, kz, ko, 0, 0x7f);
            defOutOp[r] = outIdx;
            changed = true;
            continue;
          }
          if ((koA & 0x80) !== 0) {
            const kz = kzA & 0x7f;
            const ko = (koA | 0xffff_ff80) >>> 0;
            if (isCompletelyKnown(kz, ko)) {
              outCount--;
              emitConstI32For(r, ko | 0);
              continue;
            }
            if ((koA & 0xffff_ff00) >>> 0 === 0xffff_ff00) {
              outCount--;
              aliasTo(r, a);
              continue;
            }
            setKnownAndRange(r, kz, ko, 0xffff_ff80, 0xffff_ffff);
            defOutOp[r] = outIdx;
            continue;
          }
          const innerIdx = defOutOp[a]!;
          if (innerIdx >= 0 && outTape[innerIdx * IR_STRIDE] === CpuOp.SEXT8_I32) {
            outCount--;
            aliasTo(r, a);
            continue;
          }
          setKnownAndRange(r, kzA & 0x7f, koA & 0x7f);
          defOutOp[r] = outIdx;
          continue;
        }

        if (op === CpuOp.SEXT16_I32) {
          if ((kzA & 0x8000) !== 0) {
            const kz = (kzA | 0xffff_0000) >>> 0;
            const ko = koA & 0x7fff;
            if (isCompletelyKnown(kz, ko)) {
              outCount--;
              emitConstI32For(r, ko | 0);
              continue;
            }
            if (uMax[a]! <= 0xffff) {
              outCount--;
              aliasTo(r, a);
              continue;
            }
            outTape[outBase] = CpuOp.ZEXT16_I32;
            setKnownAndRange(r, kz, ko, 0, 0x7fff);
            defOutOp[r] = outIdx;
            changed = true;
            continue;
          }
          if ((koA & 0x8000) !== 0) {
            const kz = kzA & 0x7fff;
            const ko = (koA | 0xffff_8000) >>> 0;
            if (isCompletelyKnown(kz, ko)) {
              outCount--;
              emitConstI32For(r, ko | 0);
              continue;
            }
            if ((koA & 0xffff_0000) >>> 0 === 0xffff_0000) {
              outCount--;
              aliasTo(r, a);
              continue;
            }
            setKnownAndRange(r, kz, ko, 0xffff_8000, 0xffff_ffff);
            defOutOp[r] = outIdx;
            continue;
          }
          const innerIdx = defOutOp[a]!;
          if (
            innerIdx >= 0 &&
            (outTape[innerIdx * IR_STRIDE] === CpuOp.SEXT8_I32 ||
              outTape[innerIdx * IR_STRIDE] === CpuOp.SEXT16_I32)
          ) {
            outCount--;
            aliasTo(r, a);
            continue;
          }
          setKnownAndRange(r, kzA & 0x7fff, koA & 0x7fff);
          defOutOp[r] = outIdx;
          continue;
        }

        if (op === CpuOp.EQZ_I32) {
          if (isValAlwaysNonZero(a)) {
            outCount--;
            emitConstI32For(r, 0);
            continue;
          }
          if (isValAlwaysZero(a)) {
            outCount--;
            emitConstI32For(r, 1);
            continue;
          }
          setKnownAndRange(r, 0xffff_fffe, 0, 0, 1);
          defOutOp[r] = outIdx;
          continue;
        }

        if (op === CpuOp.PARITY8) {
          if (((kzA | koA) & 0xff) === 0xff) {
            outCount--;
            emitConstI32For(r, popcnt32(koA & 0xff) & 1);
            continue;
          }
          setKnownAndRange(r, 0xffff_fffe, 0, 0, 1);
          defOutOp[r] = outIdx;
          continue;
        }

        if (op === CpuOp.CLZ_I32) {
          const minClz = Math.max(Math.clz32(uMax[a]!), Math.clz32(~kzA >>> 0));
          const maxClz = Math.min(Math.clz32(uMin[a]!), Math.clz32(koA >>> 0));
          if (minClz === maxClz) {
            outCount--;
            emitConstI32For(r, minClz);
            continue;
          }
          setKnownAndRange(r, 0, 0, minClz, maxClz);
          defOutOp[r] = outIdx;
          continue;
        }

        if (op === CpuOp.CTZ_I32) {
          const minCtz = uMax[a] === 0 ? 32 : ctz32(~kzA >>> 0);
          const maxCtz = ctz32(koA >>> 0);
          if (minCtz === maxCtz) {
            outCount--;
            emitConstI32For(r, minCtz);
            continue;
          }
          setKnownAndRange(r, 0, 0, minCtz, maxCtz);
          defOutOp[r] = outIdx;
          continue;
        }

        if (op === CpuOp.POPCNT_I32) {
          const minPop = popcnt32(koA);
          const maxPop = 32 - popcnt32(kzA);
          if (minPop === maxPop) {
            outCount--;
            emitConstI32For(r, minPop);
            continue;
          }
          setKnownAndRange(r, 0, 0, minPop, maxPop);
          defOutOp[r] = outIdx;
          continue;
        }
      }

      // ---- Carry / Overflow Ops ----
      if (op >= CpuOp.UADD_CARRY_I32 && op <= CpuOp.SSUB_OVF_I32) {
        let cinMin: 0 | 1 = 0;
        let cinMax: 0 | 1 = 0;
        if (c >= 0) {
          if (isValAlwaysZero(c)) {
            cinMin = 0;
            cinMax = 0;
          } else if (isValAlwaysNonZero(c)) {
            cinMin = 1;
            cinMax = 1;
          } else {
            cinMin = 0;
            cinMax = 1;
          }
        }

        if (op === CpuOp.UADD_CARRY_I32) {
          const minSum = uMin[a]! + uMin[b]! + cinMin;
          const maxSum = uMax[a]! + uMax[b]! + cinMax;
          if (maxSum <= 0xffff_ffff) {
            outCount--;
            emitConstI32For(r, 0);
            continue;
          }
          if (minSum > 0xffff_ffff) {
            outCount--;
            emitConstI32For(r, 1);
            continue;
          }
        } else if (op === CpuOp.USUB_BORROW_I32) {
          if (a === b) {
            if (cinMax === 0) {
              outCount--;
              emitConstI32For(r, 0);
              continue;
            }
            if (cinMin === 1) {
              outCount--;
              emitConstI32For(r, 1);
              continue;
            }
          }
          const minA = uMin[a]!;
          const maxA = uMax[a]!;
          const minB = uMin[b]! + cinMin;
          const maxB = uMax[b]! + cinMax;
          if (minA >= maxB) {
            outCount--;
            emitConstI32For(r, 0);
            continue;
          }
          if (maxA < minB) {
            outCount--;
            emitConstI32For(r, 1);
            continue;
          }
        } else if (op === CpuOp.SADD_OVF_I32) {
          const minS = getSignedMin(a) + getSignedMin(b) + cinMin;
          const maxS = getSignedMax(a) + getSignedMax(b) + cinMax;
          if (minS >= -2147483648 && maxS <= 2147483647) {
            outCount--;
            emitConstI32For(r, 0);
            continue;
          }
          if (maxS < -2147483648 || minS > 2147483647) {
            outCount--;
            emitConstI32For(r, 1);
            continue;
          }
        } else if (op === CpuOp.SSUB_OVF_I32) {
          if (a === b) {
            outCount--;
            emitConstI32For(r, 0);
            continue;
          }
          const minS = getSignedMin(a) - getSignedMax(b) - cinMax;
          const maxS = getSignedMax(a) - getSignedMin(b) - cinMin;
          if (minS >= -2147483648 && maxS <= 2147483647) {
            outCount--;
            emitConstI32For(r, 0);
            continue;
          }
          if (maxS < -2147483648 || minS > 2147483647) {
            outCount--;
            emitConstI32For(r, 1);
            continue;
          }
        }

        setKnownAndRange(r, 0xffff_fffe, 0, 0, 1);
        defOutOp[r] = outIdx;
        continue;
      }

      // ---- i32 Comparisons ----
      if (op >= CpuOp.EQ_I32 && op <= CpuOp.GEU_I32) {
        const kzA = knownZero[a]!;
        const koA = knownOne[a]!;
        const kzB = knownZero[b]!;
        const koB = knownOne[b]!;
        const uMinA = uMin[a]!;
        const uMaxA = uMax[a]!;
        const uMinB = uMin[b]!;
        const uMaxB = uMax[b]!;

        let folded: 0 | 1 | undefined;
        if (a === b) {
          folded =
            op === CpuOp.EQ_I32 ||
            op === CpuOp.LES_I32 ||
            op === CpuOp.LEU_I32 ||
            op === CpuOp.GES_I32 ||
            op === CpuOp.GEU_I32
              ? 1
              : 0;
        } else if (op === CpuOp.EQ_I32 || op === CpuOp.NE_I32) {
          // Disjoint known bits or disjoint intervals prove inequality
          if (((kzA & koB) | (koA & kzB)) !== 0 || uMaxA < uMinB || uMaxB < uMinA) {
            folded = op === CpuOp.EQ_I32 ? 0 : 1;
          } else if (isCompletelyKnown(kzA, koA) && isCompletelyKnown(kzB, koB)) {
            const eq = koA >>> 0 === koB >>> 0;
            folded = op === CpuOp.EQ_I32 ? (eq ? 1 : 0) : eq ? 0 : 1;
          } else if (op === CpuOp.NE_I32 && isValAlwaysZero(b) && isKnownBool(kzA)) {
            outCount--;
            aliasTo(r, a);
            continue;
          } else if (op === CpuOp.NE_I32 && isValAlwaysZero(a) && isKnownBool(kzB)) {
            outCount--;
            aliasTo(r, b);
            continue;
          }
        } else if (
          op === CpuOp.LTU_I32 ||
          op === CpuOp.LEU_I32 ||
          op === CpuOp.GTU_I32 ||
          op === CpuOp.GEU_I32
        ) {
          if (op === CpuOp.LTU_I32) {
            if (uMaxA < uMinB) folded = 1;
            else if (uMinA >= uMaxB) folded = 0;
          } else if (op === CpuOp.LEU_I32) {
            if (uMaxA <= uMinB) folded = 1;
            else if (uMinA > uMaxB) folded = 0;
          } else if (op === CpuOp.GTU_I32) {
            if (uMinA > uMaxB) folded = 1;
            else if (uMaxA <= uMinB) folded = 0;
          } else {
            if (uMinA >= uMaxB) folded = 1;
            else if (uMaxA < uMinB) folded = 0;
          }
        } else {
          const sMinA = getSignedMin(a);
          const sMaxA = getSignedMax(a);
          const sMinB = getSignedMin(b);
          const sMaxB = getSignedMax(b);
          if (op === CpuOp.LTS_I32) {
            if (sMaxA < sMinB) folded = 1;
            else if (sMinA >= sMaxB) folded = 0;
          } else if (op === CpuOp.LES_I32) {
            if (sMaxA <= sMinB) folded = 1;
            else if (sMinA > sMaxB) folded = 0;
          } else if (op === CpuOp.GTS_I32) {
            if (sMinA > sMaxB) folded = 1;
            else if (sMaxA <= sMinB) folded = 0;
          } else {
            if (sMinA >= sMaxB) folded = 1;
            else if (sMaxA < sMinB) folded = 0;
          }
        }

        if (folded !== undefined) {
          outCount--;
          emitConstI32For(r, folded);
          continue;
        }
        setKnownAndRange(r, 0xffff_fffe, 0, 0, 1);
        defOutOp[r] = outIdx;
        continue;
      }

      // ---- i32 Bitwise & Shifts & Arithmetic ----
      const kzA = knownZero[a]!;
      const koA = knownOne[a]!;
      const kzB = knownZero[b]!;
      const koB = knownOne[b]!;

      if (op === CpuOp.AND_I32) {
        outCount--; // emitAndI32 handles emitting/aliasing/const-folding
        emitAndI32(r, a, b);
        continue;
      }

      if (op === CpuOp.OR_I32) {
        const kz = (kzA & kzB) >>> 0;
        const ko = (koA | koB) >>> 0;
        if (isCompletelyKnown(kz, ko)) {
          outCount--;
          emitConstI32For(r, ko | 0);
          continue;
        }
        if (a === b || isCompletelyKnown(koA | kzB, 0)) {
          outCount--;
          aliasTo(r, a);
          continue;
        }
        if (isCompletelyKnown(koB | kzA, 0)) {
          outCount--;
          aliasTo(r, b);
          continue;
        }

        const rhsConst = getChainConst(b);
        const lhsConst = getChainConst(a);
        const varArg = rhsConst !== undefined ? a : lhsConst !== undefined ? b : -1;
        const m2 = rhsConst !== undefined ? rhsConst : lhsConst;
        if (varArg >= 0 && m2 !== undefined) {
          const innerOr = matchInnerBinaryConst(varArg, CpuOp.OR_I32);
          if (innerOr !== undefined) {
            const combined = innerOr.imm | m2 | 0;
            if (combined === -1) {
              outCount--;
              emitConstI32For(r, -1);
              continue;
            }
            outCount--;
            const rhsId =
              combined === m2 ? (rhsConst !== undefined ? b : a) : getOrEmitConstI32(combined);
            setKnownAndRange(r, kz, ko, Math.max(ko >>> 0, uMin[a]!, uMin[b]!), ~kz >>> 0);
            defOutOp[r] = emitRawOp(CpuOp.OR_I32, r, innerOr.x, rhsId, 0);
            changed = true;
            continue;
          }
        }

        setKnownAndRange(r, kz, ko, Math.max(ko >>> 0, uMin[a]!, uMin[b]!), ~kz >>> 0);
        defOutOp[r] = outIdx;
        continue;
      }

      if (op === CpuOp.XOR_I32) {
        if (a === b) {
          outCount--;
          emitConstI32For(r, 0);
          continue;
        }
        const kz = ((kzA & kzB) | (koA & koB)) >>> 0;
        const ko = ((kzA & koB) | (koA & kzB)) >>> 0;
        if (isCompletelyKnown(kz, ko)) {
          outCount--;
          emitConstI32For(r, ko | 0);
          continue;
        }
        if (isValAlwaysZero(b)) {
          outCount--;
          aliasTo(r, a);
          continue;
        }
        if (isValAlwaysZero(a)) {
          outCount--;
          aliasTo(r, b);
          continue;
        }

        // `(x ^ y) ^ y -> x`
        for (let pass = 0; pass < 2; pass++) {
          const candInner = pass === 0 ? a : b;
          const candOther = pass === 0 ? b : a;
          const innerIdx = defOutOp[candInner]!;
          if (innerIdx >= 0 && outTape[innerIdx * IR_STRIDE] === CpuOp.XOR_I32) {
            const ix = outTape[innerIdx * IR_STRIDE + 2]!;
            const iy = outTape[innerIdx * IR_STRIDE + 3]!;
            if (ix === candOther) {
              outCount--;
              aliasTo(r, iy);
              break;
            }
            if (iy === candOther) {
              outCount--;
              aliasTo(r, ix);
              break;
            }
          }
        }
        if (alias[r] !== r) continue;

        const rhsConst = getChainConst(b);
        const lhsConst = getChainConst(a);
        const varArg = rhsConst !== undefined ? a : lhsConst !== undefined ? b : -1;
        const m2 = rhsConst !== undefined ? rhsConst : lhsConst;
        if (varArg >= 0 && m2 !== undefined) {
          const innerXor = matchInnerBinaryConst(varArg, CpuOp.XOR_I32);
          if (innerXor !== undefined) {
            const combined = (innerXor.imm ^ m2) | 0;
            if (combined === 0) {
              outCount--;
              aliasTo(r, innerXor.x);
              continue;
            }
            outCount--;
            const rhsId = getOrEmitConstI32(combined);
            setKnownAndRange(r, kz, ko);
            defOutOp[r] = emitRawOp(CpuOp.XOR_I32, r, innerXor.x, rhsId, 0);
            changed = true;
            continue;
          }
        }

        setKnownAndRange(r, kz, ko);
        defOutOp[r] = outIdx;
        continue;
      }

      if (
        op === CpuOp.SHL_I32 ||
        op === CpuOp.SHRU_I32 ||
        op === CpuOp.SHRS_I32 ||
        op === CpuOp.ROTL_I32 ||
        op === CpuOp.ROTR_I32
      ) {
        const [kz, ko] = computeVarShiftKnownBits(op, kzA, koA, kzB, koB);
        if (isCompletelyKnown(kz, ko)) {
          outCount--;
          emitConstI32For(r, ko | 0);
          continue;
        }
        const shKnown = ((kzB | koB) & 31) === 31;
        const sh = koB & 31;
        if (shKnown && sh === 0) {
          outCount--;
          aliasTo(r, a);
          continue;
        }

        let rMin = 0;
        let rMax = 0xffff_ffff;
        if (shKnown) {
          if (op === CpuOp.SHRU_I32 || (op === CpuOp.SHRS_I32 && (kzA & 0x8000_0000) !== 0)) {
            rMin = uMin[a]! >>> sh;
            rMax = uMax[a]! >>> sh;
          } else if (op === CpuOp.SHL_I32 && uMax[a]! * 2 ** sh <= 0xffff_ffff) {
            rMin = (uMin[a]! << sh) >>> 0;
            rMax = (uMax[a]! << sh) >>> 0;
          }
        }

        if (shKnown) {
          const innerIdx = defOutOp[a]!;
          if (innerIdx >= 0) {
            const innerBase = innerIdx * IR_STRIDE;
            const innerOp = outTape[innerBase]! as CpuOp;
            const innerX = outTape[innerBase + 2]!;
            const innerB = outTape[innerBase + 3]!;
            const innerBKnown = ((knownZero[innerB]! | knownOne[innerB]!) & 31) === 31;
            const s1 = knownOne[innerB]! & 31;

            if (innerBKnown && s1 > 0) {
              if (op === CpuOp.SHL_I32 && innerOp === CpuOp.SHL_I32) {
                if (s1 + sh >= 32) {
                  outCount--;
                  emitConstI32For(r, 0);
                  continue;
                }
                outCount--;
                const shId = getOrEmitConstI32(s1 + sh);
                setKnownAndRange(r, kz, ko, rMin, rMax);
                defOutOp[r] = emitRawOp(CpuOp.SHL_I32, r, innerX, shId, 0);
                changed = true;
                continue;
              }
              if (
                (op === CpuOp.SHRU_I32 || (op === CpuOp.SHRS_I32 && (kzA & 0x8000_0000) !== 0)) &&
                innerOp === CpuOp.SHRU_I32
              ) {
                if (s1 + sh >= 32) {
                  outCount--;
                  emitConstI32For(r, 0);
                  continue;
                }
                outCount--;
                const shId = getOrEmitConstI32(s1 + sh);
                setKnownAndRange(r, kz, ko, rMin, rMax);
                defOutOp[r] = emitRawOp(CpuOp.SHRU_I32, r, innerX, shId, 0);
                changed = true;
                continue;
              }
              if (op === CpuOp.SHRS_I32 && innerOp === CpuOp.SHRS_I32) {
                if (s1 === 31) {
                  outCount--;
                  aliasTo(r, a);
                  continue;
                }
                const combinedSh = Math.min(31, s1 + sh);
                outCount--;
                const shId = getOrEmitConstI32(combinedSh);
                setKnownAndRange(r, kz, ko, rMin, rMax);
                defOutOp[r] = emitRawOp(CpuOp.SHRS_I32, r, innerX, shId, 0);
                changed = true;
                continue;
              }
              if (op === CpuOp.SHRU_I32 && innerOp === CpuOp.SHL_I32 && s1 === sh) {
                outCount--;
                if (sh === 24) {
                  setKnownAndRange(r, kz, ko, 0, 0xff);
                  defOutOp[r] = emitRawOp(CpuOp.ZEXT8_I32, r, innerX, 0, 0);
                  changed = true;
                } else if (sh === 16) {
                  setKnownAndRange(r, kz, ko, 0, 0xffff);
                  defOutOp[r] = emitRawOp(CpuOp.ZEXT16_I32, r, innerX, 0, 0);
                  changed = true;
                } else {
                  const maskId = getOrEmitConstI32((0xffff_ffff >>> sh) | 0);
                  emitAndI32(r, innerX, maskId);
                  changed = true;
                }
                continue;
              }
              if (op === CpuOp.SHRS_I32 && innerOp === CpuOp.SHL_I32 && s1 === sh) {
                if (sh === 24) {
                  outTape[outBase] = CpuOp.SEXT8_I32;
                  outTape[outBase + 2] = innerX;
                  outTape[outBase + 3] = 0;
                  setKnownAndRange(r, kz, ko);
                  defOutOp[r] = outIdx;
                  changed = true;
                  continue;
                }
                if (sh === 16) {
                  outTape[outBase] = CpuOp.SEXT16_I32;
                  outTape[outBase + 2] = innerX;
                  outTape[outBase + 3] = 0;
                  setKnownAndRange(r, kz, ko);
                  defOutOp[r] = outIdx;
                  changed = true;
                  continue;
                }
              }
              if (
                op === CpuOp.SHL_I32 &&
                (innerOp === CpuOp.SHRU_I32 || innerOp === CpuOp.SHRS_I32) &&
                s1 === sh
              ) {
                outCount--;
                const maskId = getOrEmitConstI32((0xffff_ffff << sh) | 0);
                emitAndI32(r, innerX, maskId);
                changed = true;
                continue;
              }
              if (
                (op === CpuOp.ROTL_I32 || op === CpuOp.ROTR_I32) &&
                (innerOp === CpuOp.ROTL_I32 || innerOp === CpuOp.ROTR_I32)
              ) {
                const eff1 = innerOp === CpuOp.ROTL_I32 ? s1 : (32 - s1) & 31;
                const eff2 = op === CpuOp.ROTL_I32 ? sh : (32 - sh) & 31;
                const netRotl = (eff1 + eff2) & 31;
                if (netRotl === 0) {
                  outCount--;
                  aliasTo(r, innerX);
                  continue;
                }
                outCount--;
                const shId = getOrEmitConstI32(netRotl);
                setKnownAndRange(r, kz, ko, rMin, rMax);
                defOutOp[r] = emitRawOp(CpuOp.ROTL_I32, r, innerX, shId, 0);
                changed = true;
                continue;
              }
            }
          }
        }

        // Non-negative SHRS -> SHRU
        if (op === CpuOp.SHRS_I32 && (kzA & 0x8000_0000) !== 0) {
          outTape[outBase] = CpuOp.SHRU_I32;
          changed = true;
        }

        setKnownAndRange(r, kz, ko, rMin, rMax);
        defOutOp[r] = outIdx;
        continue;
      }

      if (op === CpuOp.ADD_I32) {
        if (isValAlwaysZero(b)) {
          outCount--;
          aliasTo(r, a);
          continue;
        }
        if (isValAlwaysZero(a)) {
          outCount--;
          aliasTo(r, b);
          continue;
        }
        const [kz, ko] = computeAddCarryKnownBits(kzA, koA, kzB, koB, 0, 0);
        if (isCompletelyKnown(kz, ko)) {
          outCount--;
          emitConstI32For(r, ko | 0);
          continue;
        }
        const sumMin = uMin[a]! + uMin[b]!;
        const sumMax = uMax[a]! + uMax[b]!;
        let rMin = 0;
        let rMax = 0xffff_ffff;
        if (sumMax <= 0xffff_ffff) {
          rMin = sumMin >>> 0;
          rMax = sumMax >>> 0;
        } else if (sumMin >= 0x1_0000_0000) {
          rMin = sumMin >>> 0;
          rMax = sumMax >>> 0;
        }
        setKnownAndRange(r, kz, ko, rMin, rMax);
        defOutOp[r] = outIdx;
        continue;
      }

      if (op === CpuOp.SUB_I32) {
        if (a === b) {
          outCount--;
          emitConstI32For(r, 0);
          continue;
        }
        if (isValAlwaysZero(b)) {
          outCount--;
          aliasTo(r, a);
          continue;
        }
        // A - B = A + (~B) + 1
        const [kz, ko] = computeAddCarryKnownBits(kzA, koA, koB, kzB, 1, 1);
        if (isCompletelyKnown(kz, ko)) {
          outCount--;
          emitConstI32For(r, ko | 0);
          continue;
        }
        let rMin = 0;
        let rMax = 0xffff_ffff;
        if (uMin[a]! >= uMax[b]!) {
          rMin = (uMin[a]! - uMax[b]!) >>> 0;
          rMax = (uMax[a]! - uMin[b]!) >>> 0;
        }
        setKnownAndRange(r, kz, ko, rMin, rMax);
        defOutOp[r] = outIdx;
        continue;
      }

      if (op === CpuOp.MUL_I32) {
        const tzA = ctz32(~kzA >>> 0);
        const tzB = ctz32(~kzB >>> 0);
        const tz = Math.min(32, tzA + tzB);
        if (tz >= 32) {
          outCount--;
          emitConstI32For(r, 0);
          continue;
        }
        if (uMin[b] === 1 && uMax[b] === 1) {
          outCount--;
          aliasTo(r, a);
          continue;
        }
        if (uMin[a] === 1 && uMax[a] === 1) {
          outCount--;
          aliasTo(r, b);
          continue;
        }
        const kz = tz === 0 ? 0 : (0xffff_ffff >>> (32 - tz)) >>> 0;
        const maxProd = uMax[a]! * uMax[b]!;
        let rMin = 0;
        let rMax = 0xffff_ffff;
        if (maxProd <= 0xffff_ffff) {
          rMin = (uMin[a]! * uMin[b]!) >>> 0;
          rMax = maxProd >>> 0;
        }
        setKnownAndRange(r, kz, 0, rMin, rMax);
        defOutOp[r] = outIdx;
        continue;
      }

      if (op === CpuOp.UDIV_I32) {
        if (isValAlwaysZero(a) || isValAlwaysZero(b)) {
          outCount--;
          emitConstI32For(r, 0);
          continue;
        }
        if (uMin[b] === 1 && uMax[b] === 1) {
          outCount--;
          aliasTo(r, a);
          continue;
        }
        const uMinB = uMin[b]!;
        const uMaxB = uMax[b]!;
        const uMinA = uMin[a]!;
        const uMaxA = uMax[a]!;
        const minQ = uMinB >= 1 ? Math.floor(uMinA / uMaxB) >>> 0 : 0;
        const maxQ = uMinB >= 1 ? Math.floor(uMaxA / uMinB) >>> 0 : uMaxA;
        if (minQ === maxQ) {
          outCount--;
          emitConstI32For(r, minQ | 0);
          continue;
        }
        setKnownAndRange(r, 0, 0, minQ, maxQ);
        defOutOp[r] = outIdx;
        continue;
      }

      if (op === CpuOp.UREM_I32) {
        if (isValAlwaysZero(a) || isValAlwaysZero(b) || (uMin[b] === 1 && uMax[b] === 1)) {
          outCount--;
          emitConstI32For(r, 0);
          continue;
        }
        const maxRem = uMax[b] === 0 ? 0 : Math.min(uMax[a]!, uMax[b]! - 1);
        setKnownAndRange(r, 0, 0, 0, maxRem);
        defOutOp[r] = outIdx;
        continue;
      }

      if (op === CpuOp.SDIV_I32) {
        if (isValAlwaysZero(a) || isValAlwaysZero(b)) {
          outCount--;
          emitConstI32For(r, 0);
          continue;
        }
        if (uMin[b] === 1 && uMax[b] === 1) {
          outCount--;
          aliasTo(r, a);
          continue;
        }
        defOutOp[r] = outIdx;
        continue;
      }

      if (op === CpuOp.SREM_I32) {
        if (
          isValAlwaysZero(a) ||
          isValAlwaysZero(b) ||
          (uMin[b] === 1 && uMax[b] === 1) ||
          (uMin[b] === 0xffff_ffff && uMax[b] === 0xffff_ffff)
        ) {
          outCount--;
          emitConstI32For(r, 0);
          continue;
        }
        defOutOp[r] = outIdx;
        continue;
      }
    }

    if (!changed) return false;

    ctx.tape = outTape.slice(0, outCount * IR_STRIDE);
    ctx.opCount = outCount;
    ctx.valCount = valCount;
    ctx.valKinds = valKinds.slice(0, valCount);
    if (targetsDirty) {
      ctx.targets = rebuildTargets(ctx.tape, outCount);
    }
    return true;
  },
};
