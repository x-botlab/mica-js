import {
  CpuOp,
  IR_STRIDE,
  VAL_KIND_F32,
  VAL_KIND_F64,
  VAL_KIND_I32,
  VAL_KIND_I64,
} from '../opcodes.js';
import type { CpuValKind } from '../types.js';
import {
  buildAliasGroups,
  createIdentityAlias,
  hasValArgA,
  hasValArgB,
  hasValArgC,
  isBoolProducingOp,
  isPureOp,
  isValueOp,
  resolveAlias,
  type CpuOptContext,
  type CpuOptimizationPass,
} from './context.js';

const MAX_DIAMOND_BODY_OPS = 16;

function kindCode(kind: CpuValKind): number {
  switch (kind) {
    case 'i32':
      return VAL_KIND_I32;
    case 'i64':
      return VAL_KIND_I64;
    case 'f32':
      return VAL_KIND_F32;
    case 'f64':
      return VAL_KIND_F64;
  }
}

function isRangeEmpty(tape: Int32Array, start: number, end: number): boolean {
  for (let i = start; i <= end; i++) {
    if (tape[i * IR_STRIDE] !== CpuOp.NOP) return false;
  }
  return true;
}

function areArmsIdentical(
  tape: Int32Array,
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
  valKinds: Uint8Array,
  alias: Int32Array,
): boolean {
  const opsA: number[] = [];
  for (let i = aStart; i <= aEnd; i++) {
    if (tape[i * IR_STRIDE] !== CpuOp.NOP) opsA.push(i);
  }
  const opsB: number[] = [];
  for (let i = bStart; i <= bEnd; i++) {
    if (tape[i * IR_STRIDE] !== CpuOp.NOP) opsB.push(i);
  }
  if (opsA.length !== opsB.length) return false;
  if (opsA.length === 0) return true;

  const mapAtoB = new Map<number, number>();
  const defsA = new Set<number>();
  const defsB = new Set<number>();

  const matchVal = (vaRaw: number, vbRaw: number): boolean => {
    const va = resolveAlias(alias, vaRaw);
    const vb = resolveAlias(alias, vbRaw);
    if (defsA.has(va)) return mapAtoB.get(va) === vb;
    if (defsB.has(vb)) return false;
    return va === vb;
  };

  for (let k = 0; k < opsA.length; k++) {
    const ba = opsA[k]! * IR_STRIDE;
    const bb = opsB[k]! * IR_STRIDE;
    const op = tape[ba]! as CpuOp;
    if (op !== tape[bb]!) return false;

    const ra = tape[ba + 1]!;
    const rb = tape[bb + 1]!;
    const aa = tape[ba + 2]!;
    const ab = tape[bb + 2]!;
    const bva = tape[ba + 3]!;
    const bvb = tape[bb + 3]!;
    const ca = tape[ba + 4]!;
    const cb = tape[bb + 4]!;

    if (op === CpuOp.IF) {
      if (!matchVal(aa, ab)) return false;
      continue;
    }
    if (op === CpuOp.ELSE || op === CpuOp.END_IF) {
      continue;
    }
    if (op === CpuOp.INSN_MARK) {
      if (ra !== rb || aa !== ab || bva !== bvb || ca !== cb) return false;
      continue;
    }

    if (
      !isPureOp(op) &&
      op !== CpuOp.LOAD &&
      op !== CpuOp.LOAD_LINK &&
      op !== CpuOp.STORE_COND &&
      op !== CpuOp.ATOMIC_CMPSWAP &&
      op !== CpuOp.READ_PIN &&
      op !== CpuOp.NOW_PS
    ) {
      if (ra !== rb) return false;
    }

    if (hasValArgA(op)) {
      if (aa < 0 || ab < 0) {
        if (aa !== ab) return false;
      } else if (!matchVal(aa, ab)) {
        return false;
      }
    } else if (aa !== ab) {
      return false;
    }

    if (op === CpuOp.TRAP) {
      if (bva < 0 || bvb < 0) {
        if (bva !== bvb) return false;
      } else if (!matchVal(bva, bvb)) {
        return false;
      }
      if (ca < 0 || cb < 0) {
        if (ca !== cb) return false;
      } else if (!matchVal(ca, cb)) {
        return false;
      }
    } else if (op === CpuOp.ATOMIC_CMPSWAP) {
      if ((ca & 0xfff) !== (cb & 0xfff)) return false;
      if (!matchVal(bva, bvb)) return false;
      if (!matchVal(ca >>> 12, cb >>> 12)) return false;
    } else {
      if (hasValArgB(op)) {
        if (bva < 0 || bvb < 0) {
          if (bva !== bvb) return false;
        } else if (!matchVal(bva, bvb)) {
          return false;
        }
      } else if (bva !== bvb) {
        return false;
      }

      if (hasValArgC(op)) {
        if (ca < 0 || cb < 0) {
          if (ca !== cb) return false;
        } else if (!matchVal(ca, cb)) {
          return false;
        }
      } else if (ca !== cb) {
        return false;
      }
    }

    if (isValueOp(op)) {
      if (valKinds[ra] !== valKinds[rb]) return false;
      defsA.add(ra);
      defsB.add(rb);
      mapAtoB.set(ra, rb);
    }
  }

  return true;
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

/**
 * V8 TurboFan-style Select-Lowering, Branch/Select Canonicalization,
 * and Intra-Branch Condition Dominance pass.
 *
 * 1. Lowers pure small IF/ELSE diamonds (inner-to-outer) into branchless SELECT +
 *    unconditional WRITE_REG / WRITE_FLAG, handling u8/u16 masking, flag 0/1
 *    normalization, and alias-group hazard detection.
 * 2. Canonicalizes empty IFs, identical-arm IFs, negated IF(EQZ)/COND_BRANCH(EQZ)/SELECT(EQZ),
 *    same-target COND_BRANCH(c, T, T) -> BRANCH(T), and boolean SELECTs.
 * 3. Propagates intra-branch condition dominance inside IF/ELSE arms.
 */
export const ifConvertPass: CpuOptimizationPass = {
  name: 'if-convert',
  run(ctx: CpuOptContext): boolean {
    const { core } = ctx;
    const inTape = ctx.tape;
    const inOpCount = ctx.opCount;
    if (inOpCount === 0) return false;

    const aliasGroups = buildAliasGroups(core);

    // Precompute matching ELSE and END_IF indices on input tape.
    const elseOfIf = new Int32Array(inOpCount).fill(-1);
    const endOfIf = new Int32Array(inOpCount).fill(-1);
    const inIfStack: number[] = [];
    for (let i = 0; i < inOpCount; i++) {
      const op = inTape[i * IR_STRIDE]! as CpuOp;
      if (op === CpuOp.IF) {
        inIfStack.push(i);
      } else if (op === CpuOp.ELSE) {
        if (inIfStack.length > 0) {
          elseOfIf[inIfStack[inIfStack.length - 1]!] = i;
        }
      } else if (op === CpuOp.END_IF) {
        const ifIdx = inIfStack.pop();
        if (ifIdx !== undefined) {
          endOfIf[ifIdx] = i;
        }
      }
    }

    // Growable output tape and per-value metadata tables.
    let valCount = ctx.valCount;
    let valKinds = ctx.valKinds;
    let valCap = Math.max(valKinds.length, valCount, 16);
    if (valKinds.length < valCap) {
      const grown = new Uint8Array(valCap);
      grown.set(valKinds);
      valKinds = grown;
    }

    let alias = createIdentityAlias(valCap);
    let isConstI32 = new Uint8Array(valCap);
    let constI32 = new Int32Array(valCap);
    let isBool = new Uint8Array(valCap);
    let knownMask = new Uint32Array(valCap).fill(0xffff_ffff);
    let eqzSource = new Int32Array(valCap).fill(-1);

    const ensureValCapacity = (needed: number) => {
      if (needed <= valCap) return;
      let nextCap = valCap;
      while (nextCap < needed) nextCap *= 2;

      const nextKinds = new Uint8Array(nextCap);
      nextKinds.set(valKinds);
      valKinds = nextKinds;

      const nextAlias = new Int32Array(nextCap);
      nextAlias.set(alias);
      for (let k = valCap; k < nextCap; k++) nextAlias[k] = k;
      alias = nextAlias;

      const nextIsConst = new Uint8Array(nextCap);
      nextIsConst.set(isConstI32);
      isConstI32 = nextIsConst;

      const nextConst = new Int32Array(nextCap);
      nextConst.set(constI32);
      constI32 = nextConst;

      const nextIsBool = new Uint8Array(nextCap);
      nextIsBool.set(isBool);
      isBool = nextIsBool;

      const nextMask = new Uint32Array(nextCap).fill(0xffff_ffff);
      nextMask.set(knownMask);
      knownMask = nextMask;

      const nextEqz = new Int32Array(nextCap).fill(-1);
      nextEqz.set(eqzSource);
      eqzSource = nextEqz;

      valCap = nextCap;
    };

    const allocVal = (kind: number): number => {
      const id = valCount++;
      ensureValCapacity(valCount);
      valKinds[id] = kind;
      alias[id] = id;
      knownMask[id] = 0xffff_ffff;
      eqzSource[id] = -1;
      return id;
    };

    let outTape = new Int32Array(Math.max(inTape.length, inOpCount * IR_STRIDE, 32 * IR_STRIDE));
    let outOpCount = 0;

    const ensureOutOps = (neededOps: number) => {
      const neededWords = neededOps * IR_STRIDE;
      if (neededWords <= outTape.length) return;
      let nextWords = outTape.length;
      while (nextWords < neededWords) nextWords *= 2;
      const grown = new Int32Array(nextWords);
      grown.set(outTape.subarray(0, outOpCount * IR_STRIDE));
      outTape = grown;
    };

    const emitOp = (op: CpuOp, r: number, a: number, b: number, c: number): number => {
      const idx = outOpCount++;
      ensureOutOps(outOpCount);
      const base = idx * IR_STRIDE;
      outTape[base] = op;
      outTape[base + 1] = r;
      outTape[base + 2] = a;
      outTape[base + 3] = b;
      outTape[base + 4] = c;
      return idx;
    };

    // Scoped dominance & constant reuse tables.
    let constValByImm = new Map<number, number>();
    let domConstVal = new Map<number, number>();
    let knownNonZero = new Set<number>();

    let changed = false;
    let targetsDirty = false;
    let inLiveOps = 0;
    for (let i = 0; i < inOpCount; i++) {
      if (inTape[i * IR_STRIDE] !== CpuOp.NOP) inLiveOps++;
    }

    const isBoolVal = (v: number): boolean => isBool[v] === 1 || (knownMask[v]! & ~1) >>> 0 === 0;

    const getOrEmitConstI32 = (imm: number): number => {
      const k = imm | 0;
      const existing = constValByImm.get(k);
      if (existing !== undefined) return existing;
      const id = allocVal(VAL_KIND_I32);
      emitOp(CpuOp.CONST_I32, id, k, 0, 0);
      isConstI32[id] = 1;
      constI32[id] = k;
      knownMask[id] = k >>> 0;
      isBool[id] = k === 0 || k === 1 ? 1 : 0;
      constValByImm.set(k, id);
      return id;
    };

    const tryEvalDomConst = (rawId: number): number | undefined => {
      const v = resolveAlias(alias, rawId);
      if (isConstI32[v] === 1) return constI32[v]!;
      const dv = domConstVal.get(v);
      if (dv !== undefined) return dv;
      const eqSrc = eqzSource[v]!;
      if (eqSrc >= 0) {
        if (isConstI32[eqSrc] === 1) return constI32[eqSrc]! === 0 ? 1 : 0;
        const sd = domConstVal.get(eqSrc);
        if (sd !== undefined) return sd === 0 ? 1 : 0;
        if (knownNonZero.has(eqSrc)) return 0;
      }
      return undefined;
    };

    const resolveArg = (rawId: number): number => {
      if (rawId < 0) return rawId;
      const v = resolveAlias(alias, rawId);
      const dv = domConstVal.get(v);
      if (dv !== undefined) {
        changed = true;
        return getOrEmitConstI32(dv);
      }
      const eqSrc = eqzSource[v]!;
      if (eqSrc >= 0) {
        const sd = domConstVal.get(eqSrc);
        if (sd !== undefined) {
          changed = true;
          return getOrEmitConstI32(sd === 0 ? 1 : 0);
        }
        if (knownNonZero.has(eqSrc)) {
          changed = true;
          return getOrEmitConstI32(0);
        }
      }
      return v;
    };

    const emitCanonicalSelect = (
      condId: number,
      trueId: number,
      falseId: number,
      kind: number,
      reuseValId?: number,
    ): { valId: number; simplified: boolean } => {
      let cond = resolveAlias(alias, condId);
      let tVal = trueId;
      let fVal = falseId;
      let simplified = false;

      // SELECT(EQZ(c), a, b) -> SELECT(c, b, a)
      while (eqzSource[cond]! >= 0) {
        cond = eqzSource[cond]!;
        const tmp = tVal;
        tVal = fVal;
        fVal = tmp;
        simplified = true;
      }

      const domCond = tryEvalDomConst(cond);
      if (domCond !== undefined) {
        const chosen = domCond !== 0 ? tVal : fVal;
        if (reuseValId !== undefined) {
          emitOp(CpuOp.COPY, reuseValId, chosen, 0, 0);
          copyValMeta(reuseValId, chosen);
          return { valId: reuseValId, simplified: true };
        }
        return { valId: chosen, simplified: true };
      }

      if (knownNonZero.has(cond)) {
        if (reuseValId !== undefined) {
          emitOp(CpuOp.COPY, reuseValId, tVal, 0, 0);
          copyValMeta(reuseValId, tVal);
          return { valId: reuseValId, simplified: true };
        }
        return { valId: tVal, simplified: true };
      }

      // SELECT(c, x, x) -> COPY x
      if (
        tVal === fVal ||
        (kind === VAL_KIND_I32 &&
          isConstI32[tVal] === 1 &&
          isConstI32[fVal] === 1 &&
          constI32[tVal]! === constI32[fVal]!)
      ) {
        if (reuseValId !== undefined) {
          emitOp(CpuOp.COPY, reuseValId, tVal, 0, 0);
          copyValMeta(reuseValId, tVal);
          return { valId: reuseValId, simplified: true };
        }
        return { valId: tVal, simplified: true };
      }

      // Boolean result canonicalization: SELECT(c, 1, 0) / SELECT(c, 0, 1)
      if (kind === VAL_KIND_I32 && isConstI32[tVal] === 1 && isConstI32[fVal] === 1) {
        const tv = constI32[tVal]!;
        const fv = constI32[fVal]!;
        if (tv === 1 && fv === 0) {
          if (isBoolVal(cond)) {
            if (reuseValId !== undefined) {
              emitOp(CpuOp.COPY, reuseValId, cond, 0, 0);
              copyValMeta(reuseValId, cond);
              return { valId: reuseValId, simplified: true };
            }
            return { valId: cond, simplified: true };
          }
          const c0 = getOrEmitConstI32(0);
          const outId = reuseValId ?? allocVal(VAL_KIND_I32);
          emitOp(CpuOp.NE_I32, outId, cond, c0, 0);
          isBool[outId] = 1;
          knownMask[outId] = 1;
          return { valId: outId, simplified: true };
        }
        if (tv === 0 && fv === 1) {
          const outId = reuseValId ?? allocVal(VAL_KIND_I32);
          emitOp(CpuOp.EQZ_I32, outId, cond, 0, 0);
          isBool[outId] = 1;
          knownMask[outId] = 1;
          eqzSource[outId] = cond;
          return { valId: outId, simplified: true };
        }
      }

      const outId = reuseValId ?? allocVal(kind);
      emitOp(CpuOp.SELECT, outId, cond, tVal, fVal);
      if (kind === VAL_KIND_I32) {
        knownMask[outId] = knownMask[tVal]! | knownMask[fVal]!;
        if (isBoolVal(tVal) && isBoolVal(fVal)) isBool[outId] = 1;
      }
      return { valId: outId, simplified };
    };

    const copyValMeta = (dst: number, src: number) => {
      isConstI32[dst] = isConstI32[src]!;
      constI32[dst] = constI32[src]!;
      knownMask[dst] = knownMask[src]!;
      isBool[dst] = isBool[src]!;
      eqzSource[dst] = eqzSource[src]!;
    };

    const tryLowerDiamond = (outIfIdx: number, outElseIdx: number, outEndIdx: number): boolean => {
      const condId = outTape[outIfIdx * IR_STRIDE + 2]!;
      const armAStart = outIfIdx + 1;
      const armAEnd = (outElseIdx >= 0 ? outElseIdx : outEndIdx) - 1;
      const armBStart = outElseIdx >= 0 ? outElseIdx + 1 : 0;
      const armBEnd = outElseIdx >= 0 ? outEndIdx - 1 : -1;

      const writtenRegs = new Set<number>();
      const readRegs = new Set<number>();
      const writtenFlags = new Set<number>();
      const writtenInARegs = new Set<number>();
      const writtenInBRegs = new Set<number>();
      const writtenInAFlags = new Set<number>();
      const writtenInBFlags = new Set<number>();
      let bodyOps = 0;

      const scanArm = (
        start: number,
        end: number,
        armRegs: Set<number>,
        armFlags: Set<number>,
      ): boolean => {
        for (let i = start; i <= end; i++) {
          const base = i * IR_STRIDE;
          const op = outTape[base]! as CpuOp;
          if (op === CpuOp.NOP) continue;
          bodyOps++;
          if (bodyOps > MAX_DIAMOND_BODY_OPS) return false;

          if (op === CpuOp.WRITE_REG) {
            const regIdx = outTape[base + 1]!;
            if (!core.registers[regIdx]!.constZero) {
              writtenRegs.add(regIdx);
              armRegs.add(regIdx);
            }
          } else if (op === CpuOp.WRITE_FLAG) {
            const flagIdx = outTape[base + 1]!;
            writtenFlags.add(flagIdx);
            armFlags.add(flagIdx);
          } else if (op === CpuOp.READ_REG) {
            readRegs.add(outTape[base + 2]!);
          } else if (op === CpuOp.READ_FLAG) {
            // Safe to hoist; intra-arm RAW handled via armFlagVal.
          } else if (!isPureOp(op) || op === CpuOp.NOW_PS) {
            // Reject LOAD, STORE, atomics, READ_PIN, WRITE_PIN, NOW_PS, TRAP, terminators, nested IF/ELSE/END_IF
            return false;
          }
        }
        return true;
      };

      if (!scanArm(armAStart, armAEnd, writtenInARegs, writtenInAFlags)) return false;
      if (outElseIdx >= 0 && !scanArm(armBStart, armBEnd, writtenInBRegs, writtenInBFlags)) {
        return false;
      }

      // Check alias-group hazards for every written register.
      for (const r of writtenRegs) {
        const grp = aliasGroups[r]!;
        if (grp.length > 1) {
          for (let k = 0; k < grp.length; k++) {
            const o = grp[k]!;
            if (o !== r && (writtenRegs.has(o) || readRegs.has(o))) {
              return false;
            }
          }
        }
      }

      // Pure diamond with zero observable writes can be dropped completely.
      if (writtenRegs.size === 0 && writtenFlags.size === 0) {
        outOpCount = outIfIdx;
        return true;
      }

      // Snapshot non-NOP ops from both arms before overwriting outTape[outIfIdx..].
      const copyArmOps = (start: number, end: number): number[] => {
        const words: number[] = [];
        for (let i = start; i <= end; i++) {
          const base = i * IR_STRIDE;
          if (outTape[base] === CpuOp.NOP) continue;
          words.push(
            outTape[base]!,
            outTape[base + 1]!,
            outTape[base + 2]!,
            outTape[base + 3]!,
            outTape[base + 4]!,
          );
        }
        return words;
      };

      const armAWords = copyArmOps(armAStart, armAEnd);
      const armBWords = outElseIdx >= 0 ? copyArmOps(armBStart, armBEnd) : [];

      outOpCount = outIfIdx;

      // Read pre-IF values for regs/flags written in only one arm (must precede any WRITE_*).
      const preRegVal = new Map<number, number>();
      for (const r of writtenRegs) {
        if (!(writtenInARegs.has(r) && writtenInBRegs.has(r))) {
          const reg = core.registers[r]!;
          const preId = allocVal(kindCode(reg.kind));
          emitOp(CpuOp.READ_REG, preId, r, 0, 0);
          if (reg.type === 'u8') knownMask[preId] = 0xff;
          else if (reg.type === 'u16') knownMask[preId] = 0xffff;
          preRegVal.set(r, preId);
        }
      }

      const preFlagVal = new Map<number, number>();
      for (const f of writtenFlags) {
        if (!(writtenInAFlags.has(f) && writtenInBFlags.has(f))) {
          const preId = allocVal(VAL_KIND_I32);
          emitOp(CpuOp.READ_FLAG, preId, f, 0, 0);
          isBool[preId] = 1;
          knownMask[preId] = 1;
          preFlagVal.set(f, preId);
        }
      }

      const emitArm = (words: number[]) => {
        const regVal = new Map<number, number>();
        const flagVal = new Map<number, number>();
        for (let idx = 0; idx < words.length; idx += IR_STRIDE) {
          const op = words[idx]! as CpuOp;
          const r = words[idx + 1]!;
          const a = words[idx + 2]!;
          const b = words[idx + 3]!;
          const c = words[idx + 4]!;

          if (op === CpuOp.WRITE_REG) {
            const reg = core.registers[r]!;
            if (reg.constZero) continue;
            let val = a;
            if (reg.type === 'u8' && (knownMask[val]! & ~0xff) >>> 0 !== 0) {
              const masked = allocVal(VAL_KIND_I32);
              emitOp(CpuOp.ZEXT8_I32, masked, val, 0, 0);
              knownMask[masked] = knownMask[val]! & 0xff;
              val = masked;
            } else if (reg.type === 'u16' && (knownMask[val]! & ~0xffff) >>> 0 !== 0) {
              const masked = allocVal(VAL_KIND_I32);
              emitOp(CpuOp.ZEXT16_I32, masked, val, 0, 0);
              knownMask[masked] = knownMask[val]! & 0xffff;
              val = masked;
            }
            regVal.set(r, val);
            continue;
          }

          if (op === CpuOp.WRITE_FLAG) {
            let val = a;
            if (!isBoolVal(val)) {
              const c0 = getOrEmitConstI32(0);
              const norm = allocVal(VAL_KIND_I32);
              emitOp(CpuOp.NE_I32, norm, val, c0, 0);
              isBool[norm] = 1;
              knownMask[norm] = 1;
              val = norm;
            }
            flagVal.set(r, val);
            continue;
          }

          if (op === CpuOp.READ_REG) {
            const forwarded = regVal.get(a) ?? preRegVal.get(a);
            if (forwarded !== undefined) {
              emitOp(CpuOp.COPY, r, forwarded, 0, 0);
              copyValMeta(r, forwarded);
            } else {
              emitOp(op, r, a, b, c);
            }
            continue;
          }

          if (op === CpuOp.READ_FLAG) {
            const forwarded = flagVal.get(a) ?? preFlagVal.get(a);
            if (forwarded !== undefined) {
              emitOp(CpuOp.COPY, r, forwarded, 0, 0);
              copyValMeta(r, forwarded);
            } else {
              emitOp(op, r, a, b, c);
            }
            continue;
          }

          emitOp(op, r, a, b, c);
        }
        return { regVal, flagVal };
      };

      const armAState = emitArm(armAWords);
      const armBState = emitArm(armBWords);

      // Emit all SELECTs before any WRITE_REG / WRITE_FLAG so no architectural state is clobbered early.
      const pendingRegWrites: { regIdx: number; valId: number }[] = [];
      for (const r of writtenRegs) {
        const tVal = armAState.regVal.get(r) ?? preRegVal.get(r)!;
        const fVal = armBState.regVal.get(r) ?? preRegVal.get(r)!;
        const kind = kindCode(core.registers[r]!.kind);
        const sel = emitCanonicalSelect(condId, tVal, fVal, kind);
        pendingRegWrites.push({ regIdx: r, valId: sel.valId });
      }

      const pendingFlagWrites: { flagIdx: number; valId: number }[] = [];
      for (const f of writtenFlags) {
        const tVal = armAState.flagVal.get(f) ?? preFlagVal.get(f)!;
        const fVal = armBState.flagVal.get(f) ?? preFlagVal.get(f)!;
        const sel = emitCanonicalSelect(condId, tVal, fVal, VAL_KIND_I32);
        pendingFlagWrites.push({ flagIdx: f, valId: sel.valId });
      }

      for (const w of pendingRegWrites) {
        emitOp(CpuOp.WRITE_REG, w.regIdx, w.valId, 0, 0);
      }
      for (const w of pendingFlagWrites) {
        emitOp(CpuOp.WRITE_FLAG, w.flagIdx, w.valId, 0, 0);
      }

      return true;
    };

    const processRange = (startIdx: number, endIdx: number) => {
      for (let i = startIdx; i <= endIdx; i++) {
        const base = i * IR_STRIDE;
        const op = inTape[base]! as CpuOp;
        if (op === CpuOp.NOP) continue;

        if (op === CpuOp.IF) {
          const elseIdx = elseOfIf[i]!;
          const endIfIdx = endOfIf[i]!;
          if (endIfIdx < 0) {
            // Malformed unbalanced IF; emit verbatim.
            emitOp(
              op,
              inTape[base + 1]!,
              resolveArg(inTape[base + 2]!),
              inTape[base + 3]!,
              inTape[base + 4]!,
            );
            continue;
          }

          const rawAStart = i + 1;
          const rawAEnd = (elseIdx >= 0 ? elseIdx : endIfIdx) - 1;
          const rawBStart = elseIdx >= 0 ? elseIdx + 1 : 0;
          const rawBEnd = elseIdx >= 0 ? endIfIdx - 1 : -1;

          // Rule 2b: Empty IF(cond) {} [ELSE {}] END_IF -> NOP out.
          const emptyA = isRangeEmpty(inTape, rawAStart, rawAEnd);
          const emptyB = elseIdx < 0 || isRangeEmpty(inTape, rawBStart, rawBEnd);
          if (emptyA && emptyB) {
            changed = true;
            i = endIfIdx;
            continue;
          }

          const condRaw = resolveAlias(alias, inTape[base + 2]!);

          // Static condition from constant or intra-branch dominance.
          const domCond = tryEvalDomConst(condRaw);
          if (domCond !== undefined) {
            changed = true;
            if (domCond !== 0) {
              processRange(rawAStart, rawAEnd);
            } else if (elseIdx >= 0) {
              processRange(rawBStart, rawBEnd);
            }
            i = endIfIdx;
            continue;
          }
          if (knownNonZero.has(condRaw)) {
            changed = true;
            processRange(rawAStart, rawAEnd);
            i = endIfIdx;
            continue;
          }

          // Rule 2a: IF(cond) { identical } ELSE { identical } END_IF -> keep one arm.
          if (
            elseIdx >= 0 &&
            areArmsIdentical(inTape, rawAStart, rawAEnd, rawBStart, rawBEnd, valKinds, alias)
          ) {
            changed = true;
            processRange(rawAStart, rawAEnd);
            i = endIfIdx;
            continue;
          }

          // Rule 2c: IF(EQZ(c)) { A } ELSE { B } END_IF -> swap arms cleanly.
          let curCond = condRaw;
          let thenStart = rawAStart;
          let thenEnd = rawAEnd;
          let elseStart = elseIdx >= 0 ? rawBStart : 0;
          let elseEnd = elseIdx >= 0 ? rawBEnd : -1;
          let hasElse = elseIdx >= 0;

          if (hasElse && eqzSource[curCond]! >= 0) {
            curCond = eqzSource[curCond]!;
            const tmpS = thenStart;
            const tmpE = thenEnd;
            thenStart = elseStart;
            thenEnd = elseEnd;
            elseStart = tmpS;
            elseEnd = tmpE;
            // If the original THEN arm (now ELSE) was empty, drop the ELSE branch.
            if (isRangeEmpty(inTape, elseStart, elseEnd)) {
              hasElse = false;
            }
            changed = true;
          }

          curCond = resolveArg(curCond);
          const outIfIdx = emitOp(CpuOp.IF, 0, curCond, -1, -1);

          // Process true arm with intra-branch condition dominance.
          const savedConstMap = new Map(constValByImm);
          const savedDomConst = new Map(domConstVal);
          const savedNonZero = new Set(knownNonZero);

          knownNonZero.add(curCond);
          if (isBoolVal(curCond)) domConstVal.set(curCond, 1);
          if (eqzSource[curCond]! >= 0) domConstVal.set(eqzSource[curCond]!, 0);

          processRange(thenStart, thenEnd);

          constValByImm = savedConstMap;
          domConstVal = savedDomConst;
          knownNonZero = savedNonZero;

          let outElseIdx = -1;
          if (hasElse) {
            const thenBodyCount = outOpCount - (outIfIdx + 1);
            outElseIdx = emitOp(CpuOp.ELSE, 0, 0, -1, 0);

            const savedConstMapElse = new Map(constValByImm);
            const savedDomConstElse = new Map(domConstVal);
            const savedNonZeroElse = new Set(knownNonZero);

            domConstVal.set(curCond, 0);
            if (eqzSource[curCond]! >= 0) {
              const inner = eqzSource[curCond]!;
              knownNonZero.add(inner);
              if (isBoolVal(inner)) domConstVal.set(inner, 1);
            }

            processRange(elseStart, elseEnd);

            constValByImm = savedConstMapElse;
            domConstVal = savedDomConstElse;
            knownNonZero = savedNonZeroElse;

            // Drop empty ELSE if nothing was emitted in the else arm.
            if (outOpCount === outElseIdx + 1) {
              outOpCount = outElseIdx;
              outElseIdx = -1;
              changed = true;
            }
            void thenBodyCount;
          }

          const outEndIdx = emitOp(CpuOp.END_IF, 0, 0, 0, 0);
          outTape[outIfIdx * IR_STRIDE + 4] = outEndIdx;
          if (outElseIdx >= 0) {
            outTape[outIfIdx * IR_STRIDE + 3] = outElseIdx;
            outTape[outElseIdx * IR_STRIDE + 3] = outEndIdx;
          } else {
            outTape[outIfIdx * IR_STRIDE + 3] = outEndIdx;
          }

          // Check post-dominance empty / identical arms in outTape.
          const outAStart = outIfIdx + 1;
          const outAEnd = (outElseIdx >= 0 ? outElseIdx : outEndIdx) - 1;
          const outBStart = outElseIdx >= 0 ? outElseIdx + 1 : 0;
          const outBEnd = outElseIdx >= 0 ? outEndIdx - 1 : -1;

          if (outAStart > outAEnd && (outElseIdx < 0 || outBStart > outBEnd)) {
            outOpCount = outIfIdx;
            changed = true;
          } else if (tryLowerDiamond(outIfIdx, outElseIdx, outEndIdx)) {
            changed = true;
          } else if (
            outElseIdx >= 0 &&
            areArmsIdentical(outTape, outAStart, outAEnd, outBStart, outBEnd, valKinds, alias)
          ) {
            // Strip IF, shift any nested IF/ELSE/END_IF indices by -1, keep armA, drop ELSE..END_IF.
            for (let k = outAStart; k <= outAEnd; k++) {
              const kb = k * IR_STRIDE;
              const kop = outTape[kb]! as CpuOp;
              if (kop === CpuOp.IF) {
                outTape[kb + 3] = outTape[kb + 3]! - 1;
                outTape[kb + 4] = outTape[kb + 4]! - 1;
              } else if (kop === CpuOp.ELSE) {
                outTape[kb + 3] = outTape[kb + 3]! - 1;
              }
            }
            const armWords = outAEnd - outAStart + 1;
            outTape.copyWithin(
              outIfIdx * IR_STRIDE,
              outAStart * IR_STRIDE,
              (outAEnd + 1) * IR_STRIDE,
            );
            outOpCount = outIfIdx + armWords;
            changed = true;
          }

          i = endIfIdx;
          continue;
        }

        const r = inTape[base + 1]!;
        let a = inTape[base + 2]!;
        let b = inTape[base + 3]!;
        let c = inTape[base + 4]!;

        if (op === CpuOp.COND_BRANCH) {
          const rawCond = resolveAlias(alias, a);
          let tPc = b;
          let fPc = c;
          if (tPc === fPc) {
            emitOp(CpuOp.BRANCH, 0, tPc, 0, 0);
            targetsDirty = true;
            changed = true;
            continue;
          }
          const domCond = tryEvalDomConst(rawCond);
          if (domCond !== undefined) {
            emitOp(CpuOp.BRANCH, 0, domCond !== 0 ? tPc : fPc, 0, 0);
            targetsDirty = true;
            changed = true;
            continue;
          }
          if (knownNonZero.has(rawCond)) {
            emitOp(CpuOp.BRANCH, 0, tPc, 0, 0);
            targetsDirty = true;
            changed = true;
            continue;
          }
          let cond = rawCond;
          let swapped = false;
          while (eqzSource[cond]! >= 0) {
            cond = eqzSource[cond]!;
            const tmp = tPc;
            tPc = fPc;
            fPc = tmp;
            swapped = true;
          }
          cond = resolveArg(cond);
          emitOp(CpuOp.COND_BRANCH, 0, cond, tPc, fPc);
          if (swapped) changed = true;
          continue;
        }

        if (op === CpuOp.SELECT) {
          const tVal = resolveArg(b);
          const fVal = resolveArg(c);
          const sel = emitCanonicalSelect(a, tVal, fVal, valKinds[r]!, r);
          if (sel.simplified) changed = true;
          continue;
        }

        if (op === CpuOp.EQZ_I32) {
          const src = resolveAlias(alias, a);
          const domSrc = tryEvalDomConst(src);
          if (domSrc !== undefined) {
            const res = domSrc === 0 ? 1 : 0;
            emitOp(CpuOp.CONST_I32, r, res, 0, 0);
            isConstI32[r] = 1;
            constI32[r] = res;
            knownMask[r] = res;
            isBool[r] = 1;
            changed = true;
            continue;
          }
          if (knownNonZero.has(src)) {
            emitOp(CpuOp.CONST_I32, r, 0, 0, 0);
            isConstI32[r] = 1;
            constI32[r] = 0;
            knownMask[r] = 0;
            isBool[r] = 1;
            changed = true;
            continue;
          }
          const resolvedSrc = resolveArg(src);
          emitOp(CpuOp.EQZ_I32, r, resolvedSrc, 0, 0);
          eqzSource[r] = resolvedSrc;
          isBool[r] = 1;
          knownMask[r] = 1;
          continue;
        }

        // Resolve value arguments for all remaining ops.
        if (hasValArgA(op) && a >= 0) a = resolveArg(a);
        if (hasValArgB(op) && b >= 0) b = resolveArg(b);
        if (hasValArgC(op) && c >= 0) c = resolveArg(c);

        if (op === CpuOp.TRAP) {
          if (b >= 0) b = resolveArg(b);
          if (c >= 0) c = resolveArg(c);
        } else if (op === CpuOp.ATOMIC_CMPSWAP) {
          const cu = c >>> 0;
          const repl = resolveArg(cu >>> 12);
          c = (repl << 12) | (cu & 0xfff) | 0;
        }

        emitOp(op, r, a, b, c);

        // Update metadata for produced value ops.
        if (op === CpuOp.CONST_I32) {
          isConstI32[r] = 1;
          constI32[r] = a | 0;
          knownMask[r] = a >>> 0;
          isBool[r] = a === 0 || a === 1 ? 1 : 0;
          if (!constValByImm.has(a | 0)) constValByImm.set(a | 0, r);
        } else if (op === CpuOp.COPY) {
          copyValMeta(r, a);
        } else if (op === CpuOp.READ_REG) {
          const reg = core.registers[a]!;
          if (reg.constZero && reg.kind === 'i32') {
            isConstI32[r] = 1;
            constI32[r] = 0;
            knownMask[r] = 0;
            isBool[r] = 1;
          } else if (reg.type === 'u8') {
            knownMask[r] = 0xff;
          } else if (reg.type === 'u16') {
            knownMask[r] = 0xffff;
          }
        } else if (op === CpuOp.READ_FLAG || isBoolProducingOp(op)) {
          isBool[r] = 1;
          knownMask[r] = 1;
        } else if (op === CpuOp.ZEXT8_I32) {
          knownMask[r] = knownMask[a]! & 0xff;
          if (isBoolVal(a)) isBool[r] = 1;
        } else if (op === CpuOp.ZEXT16_I32) {
          knownMask[r] = knownMask[a]! & 0xffff;
          if (isBoolVal(a)) isBool[r] = 1;
        } else if (op === CpuOp.AND_I32) {
          knownMask[r] = knownMask[a]! & knownMask[b]!;
          if (isBoolVal(a) && isBoolVal(b)) isBool[r] = 1;
        } else if (op === CpuOp.OR_I32 || op === CpuOp.XOR_I32) {
          knownMask[r] = knownMask[a]! | knownMask[b]!;
          if (isBoolVal(a) && isBoolVal(b)) isBool[r] = 1;
        }
      }
    };

    processRange(0, inOpCount - 1);

    if (!changed) return false;

    ctx.tape = outTape.subarray(0, outOpCount * IR_STRIDE);
    ctx.opCount = outOpCount;
    ctx.valCount = valCount;
    ctx.valKinds = valKinds.subarray(0, valCount);
    if (outOpCount < inLiveOps) {
      ctx.prunedOps += inLiveOps - outOpCount;
    }
    if (targetsDirty) {
      ctx.targets = rebuildTargets(outTape, outOpCount);
    }

    return true;
  },
};
