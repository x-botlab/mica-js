import { CpuOp, IR_STRIDE, VAL_KIND_I32, unpackMemSigned, unpackMemWidth } from '../opcodes.js';
import {
  createIdentityAlias,
  isBoolProducingOp,
  rewriteOpValRefs,
  type CpuOptContext,
  type CpuOptimizationPass,
} from './context.js';

const I64_MIN = -0x8000_0000_0000_0000n;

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

function hasDynamicJumpOp(tape: Int32Array, opCount: number): boolean {
  for (let i = 0; i < opCount; i++) {
    if (tape[i * IR_STRIDE] === CpuOp.JUMP) return true;
  }
  return false;
}

function sdiv32(a: number, b: number): number {
  if (b === 0) return 0;
  if (a === -2147483648 && b === -1) return -2147483648;
  return (a / b) | 0;
}

function udiv32(a: number, b: number): number {
  const ub = b >>> 0;
  if (ub === 0) return 0;
  return ((a >>> 0) / ub) | 0;
}

function srem32(a: number, b: number): number {
  if (b === 0) return 0;
  if (a === -2147483648 && b === -1) return 0;
  return (a % b) | 0;
}

function urem32(a: number, b: number): number {
  const ub = b >>> 0;
  if (ub === 0) return 0;
  return ((a >>> 0) % ub) | 0;
}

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

function rotl32(x: number, s: number): number {
  const sh = s & 31;
  return sh === 0 ? x | 0 : (x << sh) | (x >>> (32 - sh));
}

function rotr32(x: number, s: number): number {
  const sh = s & 31;
  return sh === 0 ? x | 0 : (x >>> sh) | (x << (32 - sh));
}

function imulh32(a: number, b: number): number {
  return Number((BigInt(a | 0) * BigInt(b | 0)) >> 32n) | 0;
}

function umulh32(a: number, b: number): number {
  return Number((BigInt(a >>> 0) * BigInt(b >>> 0)) >> 32n) | 0;
}

function evalConstUnaryI32(op: CpuOp, av: number): number | undefined {
  switch (op) {
    case CpuOp.CLZ_I32:
      return Math.clz32(av);
    case CpuOp.CTZ_I32:
      return ctz32(av);
    case CpuOp.POPCNT_I32:
      return popcnt32(av);
    case CpuOp.ZEXT8_I32:
      return av & 0xff;
    case CpuOp.ZEXT16_I32:
      return av & 0xffff;
    case CpuOp.SEXT8_I32:
      return (av << 24) >> 24;
    case CpuOp.SEXT16_I32:
      return (av << 16) >> 16;
    case CpuOp.EQZ_I32:
      return (av | 0) === 0 ? 1 : 0;
    case CpuOp.PARITY8:
      return popcnt32(av & 0xff) & 1;
    default:
      return undefined;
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
    case CpuOp.SDIV_I32:
      return sdiv32(ia, ib);
    case CpuOp.UDIV_I32:
      return udiv32(ia, ib);
    case CpuOp.SREM_I32:
      return srem32(ia, ib);
    case CpuOp.UREM_I32:
      return urem32(ia, ib);
    case CpuOp.IMULH_I32:
      return imulh32(ia, ib);
    case CpuOp.UMULH_I32:
      return umulh32(ia, ib);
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
    case CpuOp.ROTL_I32:
      return rotl32(ia, ib);
    case CpuOp.ROTR_I32:
      return rotr32(ia, ib);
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

function clz64(x: bigint): bigint {
  const hi = Number(BigInt.asUintN(32, x >> 32n));
  if (hi !== 0) return BigInt(Math.clz32(hi));
  const lo = Number(BigInt.asUintN(32, x));
  return BigInt(32 + Math.clz32(lo));
}

function ctz64(x: bigint): bigint {
  const lo = Number(BigInt.asUintN(32, x));
  if (lo !== 0) return BigInt(ctz32(lo));
  const hi = Number(BigInt.asUintN(32, x >> 32n));
  return BigInt(32 + ctz32(hi));
}

function popcnt64(x: bigint): bigint {
  const lo = Number(BigInt.asUintN(32, x));
  const hi = Number(BigInt.asUintN(32, x >> 32n));
  return BigInt(popcnt32(lo) + popcnt32(hi));
}

function evalConstBinaryI64(op: CpuOp, sa: bigint, sb: bigint): bigint | undefined {
  const ua = BigInt.asUintN(64, sa);
  const ub = BigInt.asUintN(64, sb);
  switch (op) {
    case CpuOp.ADD_I64:
      return BigInt.asIntN(64, sa + sb);
    case CpuOp.SUB_I64:
      return BigInt.asIntN(64, sa - sb);
    case CpuOp.MUL_I64:
      return BigInt.asIntN(64, sa * sb);
    case CpuOp.SDIV_I64:
      if (sb === 0n) return 0n;
      if (sa === I64_MIN && sb === -1n) return I64_MIN;
      return BigInt.asIntN(64, sa / sb);
    case CpuOp.UDIV_I64:
      return ub === 0n ? 0n : BigInt.asIntN(64, ua / ub);
    case CpuOp.SREM_I64:
      if (sb === 0n) return 0n;
      if (sa === I64_MIN && sb === -1n) return 0n;
      return BigInt.asIntN(64, sa % sb);
    case CpuOp.UREM_I64:
      return ub === 0n ? 0n : BigInt.asIntN(64, ua % ub);
    case CpuOp.AND_I64:
      return BigInt.asIntN(64, sa & sb);
    case CpuOp.OR_I64:
      return BigInt.asIntN(64, sa | sb);
    case CpuOp.XOR_I64:
      return BigInt.asIntN(64, sa ^ sb);
    case CpuOp.SHL_I64:
      return BigInt.asIntN(64, ua << (ub & 63n));
    case CpuOp.SHRU_I64:
      return BigInt.asIntN(64, ua >> (ub & 63n));
    case CpuOp.SHRS_I64:
      return BigInt.asIntN(64, sa >> (ub & 63n));
    case CpuOp.ROTL_I64: {
      const s = ub & 63n;
      return s === 0n ? sa : BigInt.asIntN(64, (ua << s) | (ua >> (64n - s)));
    }
    case CpuOp.ROTR_I64: {
      const s = ub & 63n;
      return s === 0n ? sa : BigInt.asIntN(64, (ua >> s) | (ua << (64n - s)));
    }
    default:
      return undefined;
  }
}

function exactPow2Log2(n: number): number {
  if (n <= 1) return -1;
  if ((n & (n - 1)) !== 0) return -1;
  return 31 - Math.clz32(n);
}

/**
 * Constant folding (i32 & i64), algebraic simplification, bit-mask pruning,
 * boolean simplification, strength reduction, and static IF / COND_BRANCH folding.
 */
export const constPeepholePass: CpuOptimizationPass = {
  name: 'const-peephole',
  run(ctx: CpuOptContext): boolean {
    const { core, tape, opCount, valCount } = ctx;
    if (opCount === 0) return false;

    const alias = createIdentityAlias(valCount);
    const isConstI32 = new Uint8Array(valCount);
    const constI32 = new Int32Array(valCount);
    const isConstI64 = new Uint8Array(valCount);
    const constI64 = new BigInt64Array(valCount);
    const isBool = new Uint8Array(valCount);
    const knownMask = new Uint32Array(valCount).fill(0xffff_ffff);
    const defOp = new Int32Array(valCount).fill(-1);
    const constValByImm = new Map<number, number>();

    let changed = false;
    let targetsDirty = false;

    const setConstI32 = (base: number, r: number, val: number) => {
      const v = val | 0;
      tape[base] = CpuOp.CONST_I32;
      tape[base + 2] = v;
      tape[base + 3] = 0;
      tape[base + 4] = 0;
      isConstI32[r] = 1;
      constI32[r] = v;
      knownMask[r] = v >>> 0;
      isBool[r] = v === 0 || v === 1 ? 1 : 0;
      changed = true;
    };

    const setConstI64 = (base: number, r: number, val: bigint) => {
      const lo = Number(BigInt.asUintN(32, val)) | 0;
      const hi = Number(BigInt.asUintN(32, val >> 32n)) | 0;
      tape[base] = CpuOp.CONST_I64;
      tape[base + 2] = lo;
      tape[base + 3] = hi;
      tape[base + 4] = 0;
      isConstI64[r] = 1;
      constI64[r] = BigInt.asIntN(64, val);
      changed = true;
    };

    const setAlias = (base: number, r: number, target: number) => {
      alias[r] = target;
      if (isConstI32[target]) {
        isConstI32[r] = 1;
        constI32[r] = constI32[target]!;
      }
      if (isConstI64[target]) {
        isConstI64[r] = 1;
        constI64[r] = constI64[target]!;
      }
      knownMask[r] = knownMask[target]!;
      isBool[r] = isBool[target]!;
      tape[base] = CpuOp.NOP;
      ctx.prunedOps++;
      changed = true;
    };

    const nopRange = (fromOp: number, toOp: number) => {
      for (let k = fromOp; k <= toOp; k++) {
        const kb = k * IR_STRIDE;
        if (tape[kb] !== CpuOp.NOP) {
          tape[kb] = CpuOp.NOP;
          ctx.prunedOps++;
          changed = true;
        }
      }
    };

    for (let i = 0; i < opCount; i++) {
      const base = i * IR_STRIDE;
      const op = tape[base]! as CpuOp;
      if (op === CpuOp.NOP) continue;

      if (op === CpuOp.ELSE || op === CpuOp.END_IF) {
        constValByImm.clear();
        continue;
      }

      rewriteOpValRefs(tape, base, op, alias);

      const r = tape[base + 1]!;
      const a = tape[base + 2]!;
      const b = tape[base + 3]!;
      const c = tape[base + 4]!;

      if (op === CpuOp.IF) {
        constValByImm.clear();
        if (isConstI32[a]) {
          // Locate matching ELSE (at depth 0) and END_IF (at depth 0)
          let depth = 0;
          let elseIdx = -1;
          let endIdx = -1;
          for (let k = i + 1; k < opCount; k++) {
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
          if (endIdx >= 0) {
            if (constI32[a]! !== 0) {
              tape[base] = CpuOp.NOP;
              ctx.prunedOps++;
              changed = true;
              if (elseIdx >= 0) {
                nopRange(elseIdx, endIdx);
              } else {
                tape[endIdx * IR_STRIDE] = CpuOp.NOP;
                ctx.prunedOps++;
              }
            } else {
              if (elseIdx >= 0) {
                nopRange(i, elseIdx);
                tape[endIdx * IR_STRIDE] = CpuOp.NOP;
                ctx.prunedOps++;
              } else {
                nopRange(i, endIdx);
              }
            }
            targetsDirty = true;
          }
        }
        continue;
      }

      if (op === CpuOp.COND_BRANCH && isConstI32[a]) {
        const takenPc = (constI32[a]! !== 0 ? b : c) >>> 0;
        tape[base] = CpuOp.BRANCH;
        tape[base + 1] = 0;
        tape[base + 2] = takenPc | 0;
        tape[base + 3] = 0;
        tape[base + 4] = 0;
        targetsDirty = true;
        changed = true;
        continue;
      }

      if (op === CpuOp.JUMP && isConstI32[a]) {
        const takenPc = constI32[a]! >>> 0;
        tape[base] = CpuOp.BRANCH;
        tape[base + 1] = 0;
        tape[base + 2] = takenPc | 0;
        tape[base + 3] = 0;
        tape[base + 4] = 0;
        targetsDirty = true;
        changed = true;
        continue;
      }

      if (op === CpuOp.CONST_I32) {
        defOp[r] = i;
        isConstI32[r] = 1;
        constI32[r] = a | 0;
        knownMask[r] = a >>> 0;
        isBool[r] = a === 0 || a === 1 ? 1 : 0;
        if (!constValByImm.has(a | 0)) constValByImm.set(a | 0, r);
        continue;
      }

      if (op === CpuOp.CONST_I64) {
        defOp[r] = i;
        isConstI64[r] = 1;
        constI64[r] = BigInt.asIntN(64, (BigInt(b) << 32n) | BigInt(a >>> 0));
        continue;
      }

      if (op === CpuOp.COPY) {
        setAlias(base, r, a);
        continue;
      }

      if (op === CpuOp.READ_REG) {
        defOp[r] = i;
        const reg = core.registers[a]!;
        if (reg.constZero) {
          if (reg.kind === 'i32') {
            setConstI32(base, r, 0);
            if (!constValByImm.has(0)) constValByImm.set(0, r);
          } else if (reg.kind === 'i64') {
            setConstI64(base, r, 0n);
          }
        } else if (reg.type === 'u8') {
          knownMask[r] = 0xff;
        } else if (reg.type === 'u16') {
          knownMask[r] = 0xffff;
        }
        continue;
      }

      if (op === CpuOp.WRITE_REG) {
        if (core.registers[r]!.constZero) {
          tape[base] = CpuOp.NOP;
          ctx.prunedOps++;
          changed = true;
        }
        continue;
      }

      if (op === CpuOp.LOAD) {
        defOp[r] = i;
        const w = unpackMemWidth(c);
        if (!unpackMemSigned(c)) {
          if (w === 1) knownMask[r] = 0xff;
          else if (w === 2) knownMask[r] = 0xffff;
        }
        continue;
      }

      if (op === CpuOp.READ_FLAG) {
        defOp[r] = i;
        isBool[r] = 1;
        knownMask[r] = 1;
        continue;
      }

      if (op === CpuOp.READ_PIN) {
        defOp[r] = i;
        continue;
      }

      if (op === CpuOp.SELECT) {
        defOp[r] = i;
        if (isConstI32[a]) {
          setAlias(base, r, constI32[a]! !== 0 ? b : c);
        } else if (b === c) {
          setAlias(base, r, b);
        } else if (ctx.valKinds[r] === VAL_KIND_I32) {
          knownMask[r] = knownMask[b]! | knownMask[c]!;
          if (isBool[b] && isBool[c]) isBool[r] = 1;
        }
        continue;
      }

      // ---- i32 Unary / Binary / Carry-Overflow ----
      if (op >= CpuOp.ADD_I32 && op <= CpuOp.GEU_I32) {
        defOp[r] = i;

        if (op >= CpuOp.CLZ_I32 && op <= CpuOp.PARITY8) {
          if (isConstI32[a]) {
            const res = evalConstUnaryI32(op, constI32[a]!);
            if (res !== undefined) {
              setConstI32(base, r, res);
              continue;
            }
          }
          if (op === CpuOp.ZEXT8_I32) {
            if ((knownMask[a]! & ~0xff) >>> 0 === 0) {
              setAlias(base, r, a);
              continue;
            }
            knownMask[r] = knownMask[a]! & 0xff;
          } else if (op === CpuOp.ZEXT16_I32) {
            if ((knownMask[a]! & ~0xffff) >>> 0 === 0) {
              setAlias(base, r, a);
              continue;
            }
            knownMask[r] = knownMask[a]! & 0xffff;
          } else if (op === CpuOp.EQZ_I32) {
            const innerIdx = defOp[a]!;
            if (innerIdx >= 0 && tape[innerIdx * IR_STRIDE] === CpuOp.EQZ_I32) {
              const innerX = tape[innerIdx * IR_STRIDE + 2]!;
              if (isBool[innerX]) {
                setAlias(base, r, innerX);
                continue;
              }
              const zeroId = constValByImm.get(0);
              if (zeroId !== undefined) {
                tape[base] = CpuOp.NE_I32;
                tape[base + 2] = innerX;
                tape[base + 3] = zeroId;
                knownMask[r] = 1;
                isBool[r] = 1;
                changed = true;
                continue;
              }
            }
            knownMask[r] = 1;
            isBool[r] = 1;
          } else if (op === CpuOp.PARITY8) {
            knownMask[r] = 1;
            isBool[r] = 1;
          } else if (op === CpuOp.CLZ_I32 || op === CpuOp.CTZ_I32 || op === CpuOp.POPCNT_I32) {
            knownMask[r] = 0x3f;
          }
          continue;
        }

        if (op >= CpuOp.UADD_CARRY_I32 && op <= CpuOp.SSUB_OVF_I32) {
          knownMask[r] = 1;
          isBool[r] = 1;
          if (isConstI32[a] && isConstI32[b] && (c < 0 || isConstI32[c])) {
            const av = constI32[a]!;
            const bv = constI32[b]!;
            const cv = c >= 0 && constI32[c]! !== 0 ? 1 : 0;
            let res: number;
            if (op === CpuOp.UADD_CARRY_I32) {
              const sum = (av >>> 0) + (bv >>> 0) + cv;
              res = sum > 0xffff_ffff ? 1 : 0;
            } else if (op === CpuOp.SADD_OVF_I32) {
              const sum = ((av | 0) + (bv | 0) + cv) | 0;
              res = (((~(av ^ bv) & (av ^ sum)) >>> 31) & 1) | 0;
            } else if (op === CpuOp.USUB_BORROW_I32) {
              res = av >>> 0 < (bv >>> 0) + cv ? 1 : 0;
            } else {
              const diff = ((av | 0) - (bv | 0) - cv) | 0;
              res = ((((av ^ bv) & (av ^ diff)) >>> 31) & 1) | 0;
            }
            setConstI32(base, r, res);
          }
          continue;
        }

        if (isBoolProducingOp(op)) {
          knownMask[r] = 1;
          isBool[r] = 1;
        } else if (op === CpuOp.AND_I32) {
          knownMask[r] = knownMask[a]! & knownMask[b]!;
          if (isBool[a] && isBool[b]) isBool[r] = 1;
        } else if (op === CpuOp.OR_I32 || op === CpuOp.XOR_I32) {
          knownMask[r] = knownMask[a]! | knownMask[b]!;
          if (isBool[a] && isBool[b]) isBool[r] = 1;
        }

        // Both constants
        if (isConstI32[a] && isConstI32[b]) {
          const res = evalConstBinaryI32(op, constI32[a]!, constI32[b]!);
          if (res !== undefined) {
            setConstI32(base, r, res);
            continue;
          }
        }

        // Self-identity: x op x
        if (a === b) {
          if (op === CpuOp.SUB_I32 || op === CpuOp.XOR_I32) {
            setConstI32(base, r, 0);
            continue;
          }
          if (op === CpuOp.AND_I32 || op === CpuOp.OR_I32) {
            setAlias(base, r, a);
            continue;
          }
          if (
            op === CpuOp.EQ_I32 ||
            op === CpuOp.LES_I32 ||
            op === CpuOp.LEU_I32 ||
            op === CpuOp.GES_I32 ||
            op === CpuOp.GEU_I32
          ) {
            setConstI32(base, r, 1);
            continue;
          }
          if (
            op === CpuOp.NE_I32 ||
            op === CpuOp.LTS_I32 ||
            op === CpuOp.LTU_I32 ||
            op === CpuOp.GTS_I32 ||
            op === CpuOp.GTU_I32
          ) {
            setConstI32(base, r, 0);
            continue;
          }
        }

        // RHS constant identities, mask checks, reassociation & strength reduction
        if (isConstI32[b]) {
          const bv = constI32[b]!;
          const ubv = bv >>> 0;
          if (
            ((op === CpuOp.ADD_I32 ||
              op === CpuOp.SUB_I32 ||
              op === CpuOp.OR_I32 ||
              op === CpuOp.XOR_I32) &&
              bv === 0) ||
            ((op === CpuOp.SHL_I32 ||
              op === CpuOp.SHRU_I32 ||
              op === CpuOp.SHRS_I32 ||
              op === CpuOp.ROTL_I32 ||
              op === CpuOp.ROTR_I32) &&
              (bv & 31) === 0) ||
            (op === CpuOp.AND_I32 && (bv === -1 || (knownMask[a]! & ~ubv) >>> 0 === 0)) ||
            (op === CpuOp.MUL_I32 && bv === 1) ||
            (op === CpuOp.UDIV_I32 && bv === 1) ||
            (op === CpuOp.SDIV_I32 && bv === 1)
          ) {
            setAlias(base, r, a);
            continue;
          }
          if (
            ((op === CpuOp.AND_I32 || op === CpuOp.MUL_I32) && bv === 0) ||
            ((op === CpuOp.UREM_I32 || op === CpuOp.SREM_I32) && bv === 1)
          ) {
            setConstI32(base, r, 0);
            continue;
          }
          if (op === CpuOp.OR_I32 && bv === -1) {
            setConstI32(base, r, -1);
            continue;
          }
          if (op === CpuOp.NE_I32 && bv === 0 && isBool[a]) {
            setAlias(base, r, a);
            continue;
          }
          if (op === CpuOp.EQ_I32 && bv === 0) {
            tape[base] = CpuOp.EQZ_I32;
            tape[base + 3] = 0;
            changed = true;
            continue;
          }

          // Reassociate `(x op c1) op c2` when `const(combined)` is already in scope
          const innerOpIdx = defOp[a]!;
          if (innerOpIdx >= 0) {
            const innerBase = innerOpIdx * IR_STRIDE;
            const innerOp = tape[innerBase]! as CpuOp;
            const innerX = tape[innerBase + 2]!;
            const innerCId = tape[innerBase + 3]!;
            if (isConstI32[innerCId]) {
              const c1 = constI32[innerCId]!;
              let combinedImm: number | undefined;
              let nextOp: CpuOp = op;
              if (op === CpuOp.AND_I32 && innerOp === CpuOp.AND_I32) {
                combinedImm = c1 & bv;
              } else if (op === CpuOp.OR_I32 && innerOp === CpuOp.OR_I32) {
                combinedImm = c1 | bv;
              } else if (op === CpuOp.XOR_I32 && innerOp === CpuOp.XOR_I32) {
                combinedImm = c1 ^ bv;
              } else if (op === CpuOp.ADD_I32 && innerOp === CpuOp.ADD_I32) {
                combinedImm = (c1 + bv) | 0;
              } else if (op === CpuOp.SUB_I32 && innerOp === CpuOp.SUB_I32) {
                combinedImm = (c1 + bv) | 0;
              } else if (op === CpuOp.SUB_I32 && innerOp === CpuOp.ADD_I32) {
                combinedImm = (c1 - bv) | 0;
                nextOp = CpuOp.ADD_I32;
              } else if (op === CpuOp.ADD_I32 && innerOp === CpuOp.SUB_I32) {
                combinedImm = (bv - c1) | 0;
                nextOp = CpuOp.ADD_I32;
              }
              if (combinedImm !== undefined) {
                if (
                  combinedImm === 0 &&
                  (nextOp === CpuOp.ADD_I32 ||
                    nextOp === CpuOp.SUB_I32 ||
                    nextOp === CpuOp.OR_I32 ||
                    nextOp === CpuOp.XOR_I32)
                ) {
                  setAlias(base, r, innerX);
                  continue;
                }
                const combId = constValByImm.get(combinedImm | 0);
                if (combId !== undefined) {
                  tape[base] = nextOp;
                  tape[base + 2] = innerX;
                  tape[base + 3] = combId;
                  knownMask[r] =
                    nextOp === CpuOp.AND_I32
                      ? knownMask[innerX]! & (combinedImm >>> 0)
                      : 0xffff_ffff;
                  changed = true;
                  continue;
                }
              }
            }
          }

          // Power-of-2 strength reduction when shift/mask constant exists in scope
          const sh = exactPow2Log2(ubv);
          if (sh > 0 && (op === CpuOp.MUL_I32 || op === CpuOp.UDIV_I32 || op === CpuOp.UREM_I32)) {
            const targetImm = op === CpuOp.UREM_I32 ? (ubv - 1) | 0 : sh;
            const repConstId = constValByImm.get(targetImm);
            if (repConstId !== undefined) {
              tape[base] =
                op === CpuOp.MUL_I32
                  ? CpuOp.SHL_I32
                  : op === CpuOp.UDIV_I32
                    ? CpuOp.SHRU_I32
                    : CpuOp.AND_I32;
              tape[base + 3] = repConstId;
              if (op === CpuOp.UREM_I32) knownMask[r] = knownMask[a]! & (ubv - 1);
              changed = true;
              continue;
            }
          }
        } else if (isConstI32[a]) {
          const av = constI32[a]!;
          const uav = av >>> 0;
          if (
            ((op === CpuOp.ADD_I32 || op === CpuOp.OR_I32 || op === CpuOp.XOR_I32) && av === 0) ||
            (op === CpuOp.AND_I32 && (av === -1 || (knownMask[b]! & ~uav) >>> 0 === 0)) ||
            (op === CpuOp.MUL_I32 && av === 1)
          ) {
            setAlias(base, r, b);
            continue;
          }
          if ((op === CpuOp.AND_I32 || op === CpuOp.MUL_I32) && av === 0) {
            setConstI32(base, r, 0);
            continue;
          }
          if (op === CpuOp.OR_I32 && av === -1) {
            setConstI32(base, r, -1);
            continue;
          }
          if (op === CpuOp.NE_I32 && av === 0 && isBool[b]) {
            setAlias(base, r, b);
            continue;
          }
          if (op === CpuOp.EQ_I32 && av === 0) {
            tape[base] = CpuOp.EQZ_I32;
            tape[base + 2] = b;
            tape[base + 3] = 0;
            changed = true;
            continue;
          }
        }
        continue;
      }

      // ---- i64 folding & conversions ----
      if (op >= CpuOp.ADD_I64 && op <= CpuOp.GEU_I64) {
        defOp[r] = i;
        if (op === CpuOp.CLZ_I64 || op === CpuOp.CTZ_I64 || op === CpuOp.POPCNT_I64) {
          if (isConstI64[a]) {
            const av = constI64[a]!;
            const res =
              op === CpuOp.CLZ_I64 ? clz64(av) : op === CpuOp.CTZ_I64 ? ctz64(av) : popcnt64(av);
            setConstI64(base, r, res);
          }
        } else if (op === CpuOp.EQZ_I64) {
          knownMask[r] = 1;
          isBool[r] = 1;
          if (isConstI64[a]) {
            setConstI32(base, r, constI64[a]! === 0n ? 1 : 0);
          }
        } else if (op >= CpuOp.EQ_I64 && op <= CpuOp.GEU_I64) {
          knownMask[r] = 1;
          isBool[r] = 1;
          if (isConstI64[a] && isConstI64[b]) {
            const sa = constI64[a]!;
            const sb = constI64[b]!;
            const ua = BigInt.asUintN(64, sa);
            const ub = BigInt.asUintN(64, sb);
            const cond =
              op === CpuOp.EQ_I64
                ? sa === sb
                : op === CpuOp.NE_I64
                  ? sa !== sb
                  : op === CpuOp.LTS_I64
                    ? sa < sb
                    : op === CpuOp.LTU_I64
                      ? ua < ub
                      : op === CpuOp.GTS_I64
                        ? sa > sb
                        : op === CpuOp.GTU_I64
                          ? ua > ub
                          : op === CpuOp.LES_I64
                            ? sa <= sb
                            : op === CpuOp.LEU_I64
                              ? ua <= ub
                              : op === CpuOp.GES_I64
                                ? sa >= sb
                                : ua >= ub;
            setConstI32(base, r, cond ? 1 : 0);
          }
        } else if (isConstI64[a] && isConstI64[b]) {
          const res = evalConstBinaryI64(op, constI64[a]!, constI64[b]!);
          if (res !== undefined) setConstI64(base, r, res);
        }
        continue;
      }

      if (op === CpuOp.WRAP_I64_TO_I32 && isConstI64[a]) {
        defOp[r] = i;
        setConstI32(base, r, Number(BigInt.asIntN(32, constI64[a]!)));
        continue;
      }
      if (op === CpuOp.EXTEND_I32S_TO_I64 && isConstI32[a]) {
        defOp[r] = i;
        setConstI64(base, r, BigInt(constI32[a]!));
        continue;
      }
      if (op === CpuOp.EXTEND_I32U_TO_I64 && isConstI32[a]) {
        defOp[r] = i;
        setConstI64(base, r, BigInt(constI32[a]! >>> 0));
        continue;
      }

      if (op >= CpuOp.EQ_F32 && op <= CpuOp.GE_F32) {
        defOp[r] = i;
        knownMask[r] = 1;
        isBool[r] = 1;
      } else if (op >= CpuOp.EQ_F64 && op <= CpuOp.GE_F64) {
        defOp[r] = i;
        knownMask[r] = 1;
        isBool[r] = 1;
      }
    }

    if (targetsDirty) {
      ctx.targets = rebuildTargets(tape, opCount);
      ctx.hasDynamicJump = hasDynamicJumpOp(tape, opCount);
    }

    return changed;
  },
};
