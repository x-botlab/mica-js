import {
  CpuOp,
  IR_STRIDE,
  VAL_KIND_I32,
  unpackMemBigEndian,
  unpackMemSigned,
  unpackMemWidth,
} from '../opcodes.js';
import type { CpuSpaceLayout } from '../types.js';
import {
  buildAliasGroups,
  hasValArgA,
  hasValArgB,
  hasValArgC,
  resolveAlias,
  type CpuOptContext,
  type CpuOptimizationPass,
} from './context.js';

type TrackedEntry =
  | {
      readonly kind: 'store';
      readonly storeOutOpIdx: number;
      readonly addrId: number;
      readonly baseVal: number;
      readonly offset: number;
      readonly width: 1 | 2 | 4;
      readonly valId: number;
      readSinceStore: boolean;
    }
  | {
      readonly kind: 'load';
      readonly addrId: number;
      readonly baseVal: number;
      readonly offset: number;
      readonly width: 1 | 2 | 4 | 8;
      readonly signed: boolean;
      readonly bigEndian: boolean;
      readonly valId: number;
    };

function lowZeroMask(kz: number): number {
  const unknown = ~kz;
  return (((unknown & -unknown) >>> 0) - 1) >>> 0;
}

function mayAliasSym(
  baseA: number,
  offA: number,
  wA: number,
  baseB: number,
  offB: number,
  wB: number,
  mask: number,
): boolean {
  if (baseA === -1 && baseB === -1) {
    const addrA = (offA & mask) >>> 0;
    const addrB = (offB & mask) >>> 0;
    return addrA < addrB + wB && addrB < addrA + wA;
  }
  if (baseA >= 0 && baseA === baseB) {
    const d = (((offB | 0) - (offA | 0)) & mask) >>> 0;
    const dRev = (((offA | 0) - (offB | 0)) & mask) >>> 0;
    return !(d >= wA && dRev >= wB);
  }
  return true;
}

function isSameAddr(
  entry: TrackedEntry,
  addrId: number,
  baseVal: number,
  offset: number,
  mask: number,
): boolean {
  if (entry.addrId === addrId) return true;
  if (entry.baseVal === -1 && baseVal === -1) {
    return (entry.offset & mask) >>> 0 === (offset & mask) >>> 0;
  }
  if (entry.baseVal >= 0 && entry.baseVal === baseVal) {
    return (((offset | 0) - (entry.offset | 0)) & mask) >>> 0 === 0;
  }
  return false;
}

function matchForwardDelta(
  entry: TrackedEntry,
  baseL: number,
  offL: number,
  wL: number,
  mask: number,
  knownZero: Uint32Array,
): number {
  if (entry.baseVal === -1 && baseL === -1) {
    const addrS = (entry.offset & mask) >>> 0;
    const addrL = (offL & mask) >>> 0;
    const delta = addrL - addrS;
    if (delta >= 0 && delta + wL <= entry.width) {
      return delta;
    }
    return -1;
  }
  if (entry.baseVal >= 0 && entry.baseVal === baseL) {
    const delta = (((offL | 0) - (entry.offset | 0)) & mask) >>> 0;
    if (delta === 0) {
      return wL <= entry.width ? 0 : -1;
    }
    if (delta + wL <= entry.width) {
      // Cross-offset symbolic forwarding is safe when 32-bit linear addressing cannot wrap
      // or when alignment guarantees the multi-byte store stays within addressMask.
      if (mask === 0xffff_ffff) return delta;
      const alignMask = entry.width - 1;
      if (
        (mask & alignMask) === alignMask &&
        (knownZero[entry.addrId]! & alignMask) === alignMask
      ) {
        return delta;
      }
    }
  }
  return -1;
}

function invalidateOverlappingSpaces(
  trackedBySpace: Map<number, TrackedEntry[]>,
  layout: CpuOptContext['layout'],
  writtenSpace: CpuSpaceLayout,
): void {
  if (trackedBySpace.size === 0) return;
  const wStart = writtenSpace.directArenaBase;
  const wEnd = wStart + (writtenSpace.addressMask >>> 0) + 1;
  for (const otherIdx of Array.from(trackedBySpace.keys())) {
    if (otherIdx === writtenSpace.index) continue;
    const other = layout.spaces[otherIdx]!;
    if (!other.directMode) {
      trackedBySpace.delete(otherIdx);
      continue;
    }
    const oStart = other.directArenaBase;
    const oEnd = oStart + (other.addressMask >>> 0) + 1;
    if (wStart < oEnd && oStart < wEnd) {
      trackedBySpace.delete(otherIdx);
    }
  }
}

/**
 * Symbolic Base+Offset Memory GVN, Cross-Width Little-Endian Store-to-Load Forwarding,
 * Duplicate Load Elimination, Dead-Store Elimination, and ADD/SUB Constant Reassociation.
 */
export const memGvnPass: CpuOptimizationPass = {
  name: 'mem-gvn',
  run(ctx: CpuOptContext): boolean {
    if (ctx.layout.cores.length !== 1) return false;
    const { layout, core, tape: inTape, opCount: inOpCount } = ctx;
    if (inOpCount === 0) return false;

    let valCount = ctx.valCount;
    let valKinds = ctx.valKinds;
    let valCap = Math.max(valCount * 2, valKinds.length, 64);

    let alias = new Int32Array(valCap);
    let symBase = new Int32Array(valCap);
    let symOff = new Int32Array(valCap);
    let knownZero = new Uint32Array(valCap);
    for (let i = 0; i < valCount; i++) {
      alias[i] = i;
      symBase[i] = i;
    }

    let outTape = new Int32Array(Math.max(inTape.length, inOpCount * IR_STRIDE * 2));
    let outOpCount = 0;
    const ifStack: { ifOutIdx: number; elseOutIdx: number }[] = [];

    const constValByImm = new Map<number, number>();
    const aliasGroups = buildAliasGroups(core);
    const knownRegVal = new Int32Array(core.registers.length).fill(-1);
    const trackedBySpace = new Map<number, TrackedEntry[]>();

    let pendingPinExit = false;
    let changed = false;

    const ensureOutTape = (extraOps = 1) => {
      const needed = (outOpCount + extraOps) * IR_STRIDE;
      if (needed <= outTape.length) return;
      let cap = outTape.length;
      while (cap < needed) cap *= 2;
      const next = new Int32Array(cap);
      next.set(outTape.subarray(0, outOpCount * IR_STRIDE));
      outTape = next;
    };

    const emitOp = (op: CpuOp, r: number, a: number, b: number, c: number): number => {
      ensureOutTape(1);
      const idx = outOpCount++;
      const base = idx * IR_STRIDE;
      outTape[base] = op;
      outTape[base + 1] = r;
      outTape[base + 2] = a;
      outTape[base + 3] = b;
      outTape[base + 4] = c;
      return idx;
    };

    const allocVal = (kind: number): number => {
      const id = valCount++;
      if (id >= valKinds.length) {
        const nextKinds = new Uint8Array(Math.max(valKinds.length * 2, id + 16));
        nextKinds.set(valKinds);
        valKinds = nextKinds;
      }
      valKinds[id] = kind;
      if (id >= valCap) {
        const newCap = Math.max(valCap * 2, id + 16);
        const nextAlias = new Int32Array(newCap);
        nextAlias.set(alias);
        alias = nextAlias;
        const nextBase = new Int32Array(newCap);
        nextBase.set(symBase);
        symBase = nextBase;
        const nextOff = new Int32Array(newCap);
        nextOff.set(symOff);
        symOff = nextOff;
        const nextKz = new Uint32Array(newCap);
        nextKz.set(knownZero);
        knownZero = nextKz;
        valCap = newCap;
      }
      alias[id] = id;
      symBase[id] = id;
      symOff[id] = 0;
      knownZero[id] = 0;
      return id;
    };

    const getOrEmitConstI32 = (imm: number): number => {
      const k = imm | 0;
      const existing = constValByImm.get(k);
      if (existing !== undefined) return existing;
      const id = allocVal(VAL_KIND_I32);
      symBase[id] = -1;
      symOff[id] = k;
      knownZero[id] = ~k >>> 0;
      emitOp(CpuOp.CONST_I32, id, k, 0, 0);
      constValByImm.set(k, id);
      return id;
    };

    const emitForwardedValue = (
      dstId: number,
      srcValId: number,
      srcWidth: 1 | 2 | 4,
      delta: number,
      loadWidth: 1 | 2 | 4,
      loadSigned: boolean,
    ): void => {
      if (symBase[srcValId] === -1) {
        const shifted = symOff[srcValId]! >>> (delta * 8);
        let res: number;
        if (loadWidth === 4) {
          res = symOff[srcValId]! | 0;
        } else if (loadWidth === 2) {
          res = loadSigned ? (shifted << 16) >> 16 : shifted & 0xffff;
        } else {
          res = loadSigned ? (shifted << 24) >> 24 : shifted & 0xff;
        }
        emitOp(CpuOp.CONST_I32, dstId, res | 0, 0, 0);
        symBase[dstId] = -1;
        symOff[dstId] = res | 0;
        knownZero[dstId] = ~res >>> 0;
        if (!constValByImm.has(res | 0)) constValByImm.set(res | 0, dstId);
        changed = true;
        return;
      }

      if (delta === 0) {
        if (loadWidth === 4) {
          alias[dstId] = srcValId;
          symBase[dstId] = symBase[srcValId]!;
          symOff[dstId] = symOff[srcValId]!;
          knownZero[dstId] = knownZero[srcValId]!;
          ctx.prunedOps++;
          changed = true;
          return;
        }
        const extOp =
          loadWidth === 1
            ? loadSigned
              ? CpuOp.SEXT8_I32
              : CpuOp.ZEXT8_I32
            : loadSigned
              ? CpuOp.SEXT16_I32
              : CpuOp.ZEXT16_I32;
        emitOp(extOp, dstId, srcValId, 0, 0);
        if (!loadSigned) {
          knownZero[dstId] = knownZero[srcValId]! | (loadWidth === 1 ? 0xffff_ff00 : 0xffff_0000);
        }
        changed = true;
        return;
      }

      const shiftBits = delta * 8;
      const cShift = getOrEmitConstI32(shiftBits);
      if (
        (srcWidth === 4 && loadWidth === 1 && delta === 3) ||
        (srcWidth === 4 && loadWidth === 2 && delta === 2)
      ) {
        emitOp(loadSigned ? CpuOp.SHRS_I32 : CpuOp.SHRU_I32, dstId, srcValId, cShift, 0);
        if (!loadSigned) {
          knownZero[dstId] = loadWidth === 1 ? 0xffff_ff00 : 0xffff_0000;
        }
        changed = true;
        return;
      }

      const tmp = allocVal(VAL_KIND_I32);
      emitOp(CpuOp.SHRU_I32, tmp, srcValId, cShift, 0);
      const extOp =
        loadWidth === 1
          ? loadSigned
            ? CpuOp.SEXT8_I32
            : CpuOp.ZEXT8_I32
          : loadSigned
            ? CpuOp.SEXT16_I32
            : CpuOp.ZEXT16_I32;
      emitOp(extOp, dstId, tmp, 0, 0);
      if (!loadSigned) {
        knownZero[dstId] = loadWidth === 1 ? 0xffff_ff00 : 0xffff_0000;
      }
      changed = true;
    };

    const emitReassocAddSub = (
      dstId: number,
      baseId: number,
      newOff: number,
      origA: number,
      origB: number,
      origOp: CpuOp,
      origBaseArg: number,
      otherOx: number,
      k: number,
    ): void => {
      symBase[dstId] = baseId;
      symOff[dstId] = newOff;
      knownZero[dstId] = lowZeroMask(knownZero[origA]!) & lowZeroMask(knownZero[origB]!);

      if (k === 0) {
        alias[dstId] = origBaseArg;
        symBase[dstId] = symBase[origBaseArg]!;
        symOff[dstId] = symOff[origBaseArg]!;
        knownZero[dstId] = knownZero[origBaseArg]!;
        ctx.prunedOps++;
        changed = true;
        return;
      }
      if (otherOx !== 0) {
        if (newOff === 0) {
          alias[dstId] = baseId;
          knownZero[dstId] = knownZero[baseId]!;
          ctx.prunedOps++;
          changed = true;
          return;
        }
        const cVal = getOrEmitConstI32(newOff);
        emitOp(CpuOp.ADD_I32, dstId, baseId, cVal, 0);
        knownZero[dstId] = lowZeroMask(knownZero[baseId]!) & lowZeroMask(knownZero[cVal]!);
        changed = true;
        return;
      }
      emitOp(origOp, dstId, origA, origB, 0);
    };

    const clearSegmentState = () => {
      trackedBySpace.clear();
      constValByImm.clear();
      knownRegVal.fill(-1);
    };

    for (let i = 0; i < inOpCount; i++) {
      const inBase = i * IR_STRIDE;
      const op = inTape[inBase]! as CpuOp;
      if (op === CpuOp.NOP) continue;

      const r = inTape[inBase + 1]!;
      let a = inTape[inBase + 2]!;
      let b = inTape[inBase + 3]!;
      let c = inTape[inBase + 4]!;

      if (hasValArgA(op) && a >= 0) a = resolveAlias(alias, a);
      if (hasValArgB(op) && b >= 0) b = resolveAlias(alias, b);
      if (hasValArgC(op) && c >= 0) c = resolveAlias(alias, c);
      if (op === CpuOp.TRAP) {
        if (b >= 0) b = resolveAlias(alias, b);
        if (c >= 0) c = resolveAlias(alias, c);
      } else if (op === CpuOp.ATOMIC_CMPSWAP) {
        const cu = c >>> 0;
        const repl = resolveAlias(alias, cu >>> 12);
        c = (repl << 12) | (cu & 0xfff) | 0;
      }

      if (op === CpuOp.IF) {
        const idx = emitOp(CpuOp.IF, r, a, b, c);
        ifStack.push({ ifOutIdx: idx, elseOutIdx: -1 });
        clearSegmentState();
        continue;
      }
      if (op === CpuOp.ELSE) {
        const idx = emitOp(CpuOp.ELSE, r, a, b, c);
        const top = ifStack[ifStack.length - 1]!;
        top.elseOutIdx = idx;
        outTape[top.ifOutIdx * IR_STRIDE + 3] = idx;
        clearSegmentState();
        continue;
      }
      if (op === CpuOp.END_IF) {
        const idx = emitOp(CpuOp.END_IF, r, a, b, c);
        const top = ifStack.pop()!;
        outTape[top.ifOutIdx * IR_STRIDE + 4] = idx;
        if (top.elseOutIdx >= 0) {
          outTape[top.elseOutIdx * IR_STRIDE + 3] = idx;
        } else {
          outTape[top.ifOutIdx * IR_STRIDE + 3] = idx;
        }
        clearSegmentState();
        continue;
      }

      if (op === CpuOp.WRITE_PIN) {
        pendingPinExit = true;
        emitOp(op, r, a, b, c);
        continue;
      }
      if (op === CpuOp.INSN_MARK) {
        if (pendingPinExit) {
          for (const list of trackedBySpace.values()) {
            for (let k = 0; k < list.length; k++) {
              const entry = list[k]!;
              if (entry.kind === 'store') entry.readSinceStore = true;
            }
          }
        }
        emitOp(op, r, a, b, c);
        continue;
      }
      if (
        op === CpuOp.LOAD_LINK ||
        op === CpuOp.STORE_COND ||
        op === CpuOp.ATOMIC_CMPSWAP ||
        op === CpuOp.MEM_COPY ||
        op === CpuOp.TRAP
      ) {
        trackedBySpace.clear();
        knownRegVal.fill(-1);
        emitOp(op, r, a, b, c);
        continue;
      }

      if (op === CpuOp.CONST_I32) {
        symBase[r] = -1;
        symOff[r] = a | 0;
        knownZero[r] = ~a >>> 0;
        if (!constValByImm.has(a | 0)) constValByImm.set(a | 0, r);
        emitOp(op, r, a, b, c);
        continue;
      }

      if (op === CpuOp.COPY) {
        alias[r] = a;
        symBase[r] = symBase[a]!;
        symOff[r] = symOff[a]!;
        knownZero[r] = knownZero[a]!;
        ctx.prunedOps++;
        changed = true;
        continue;
      }

      if (op === CpuOp.READ_REG) {
        const reg = core.registers[a]!;
        if (reg.constZero) {
          if (reg.kind === 'i32') {
            symBase[r] = -1;
            symOff[r] = 0;
            knownZero[r] = 0xffff_ffff;
          }
        } else {
          if (reg.type === 'u8') knownZero[r] = 0xffff_ff00;
          else if (reg.type === 'u16') knownZero[r] = 0xffff_0000;
          const prev = knownRegVal[a]!;
          if (prev >= 0) {
            symBase[r] = symBase[prev]!;
            symOff[r] = symOff[prev]!;
            knownZero[r] = knownZero[prev]!;
          } else {
            knownRegVal[a] = r;
          }
        }
        emitOp(op, r, a, b, c);
        continue;
      }

      if (op === CpuOp.WRITE_REG) {
        const reg = core.registers[r]!;
        if (!reg.constZero) {
          const grp = aliasGroups[r]!;
          for (let k = 0; k < grp.length; k++) {
            knownRegVal[grp[k]!] = -1;
          }
          if (reg.type === 'u32') {
            knownRegVal[r] = a;
          }
        }
        emitOp(op, r, a, b, c);
        continue;
      }

      if (op === CpuOp.READ_FLAG) {
        knownZero[r] = 0xffff_fffe;
        emitOp(op, r, a, b, c);
        continue;
      }

      if (op === CpuOp.ZEXT8_I32) {
        knownZero[r] = knownZero[a]! | 0xffff_ff00;
        emitOp(op, r, a, b, c);
        continue;
      }
      if (op === CpuOp.ZEXT16_I32) {
        knownZero[r] = knownZero[a]! | 0xffff_0000;
        emitOp(op, r, a, b, c);
        continue;
      }
      if (op === CpuOp.AND_I32) {
        knownZero[r] = knownZero[a]! | knownZero[b]!;
        emitOp(op, r, a, b, c);
        continue;
      }
      if (op === CpuOp.SHL_I32) {
        if (symBase[b] === -1) {
          const sh = symOff[b]! & 31;
          knownZero[r] = ((knownZero[a]! << sh) | ((1 << sh) - 1)) >>> 0;
        }
        emitOp(op, r, a, b, c);
        continue;
      }

      if (op === CpuOp.ADD_I32) {
        if (symBase[a] === -1 && symBase[b] === -1) {
          const imm = (symOff[a]! + symOff[b]!) | 0;
          emitOp(CpuOp.CONST_I32, r, imm, 0, 0);
          symBase[r] = -1;
          symOff[r] = imm;
          knownZero[r] = ~imm >>> 0;
          if (!constValByImm.has(imm)) constValByImm.set(imm, r);
          changed = true;
        } else if (symBase[b] === -1) {
          const k = symOff[b]!;
          const bx = symBase[a]!;
          const ox = symOff[a]!;
          emitReassocAddSub(r, bx, (ox + k) | 0, a, b, op, a, ox, k);
        } else if (symBase[a] === -1) {
          const k = symOff[a]!;
          const bx = symBase[b]!;
          const ox = symOff[b]!;
          emitReassocAddSub(r, bx, (ox + k) | 0, a, b, op, b, ox, k);
        } else {
          symBase[r] = r;
          symOff[r] = 0;
          knownZero[r] = lowZeroMask(knownZero[a]!) & lowZeroMask(knownZero[b]!);
          emitOp(op, r, a, b, c);
        }
        continue;
      }

      if (op === CpuOp.SUB_I32) {
        if (symBase[a] === -1 && symBase[b] === -1) {
          const imm = (symOff[a]! - symOff[b]!) | 0;
          emitOp(CpuOp.CONST_I32, r, imm, 0, 0);
          symBase[r] = -1;
          symOff[r] = imm;
          knownZero[r] = ~imm >>> 0;
          if (!constValByImm.has(imm)) constValByImm.set(imm, r);
          changed = true;
        } else if (a === b) {
          emitOp(CpuOp.CONST_I32, r, 0, 0, 0);
          symBase[r] = -1;
          symOff[r] = 0;
          knownZero[r] = 0xffff_ffff;
          if (!constValByImm.has(0)) constValByImm.set(0, r);
          changed = true;
        } else if (symBase[b] === -1) {
          const k = symOff[b]!;
          const bx = symBase[a]!;
          const ox = symOff[a]!;
          emitReassocAddSub(r, bx, (ox - k) | 0, a, b, op, a, ox, k);
        } else {
          symBase[r] = r;
          symOff[r] = 0;
          knownZero[r] = lowZeroMask(knownZero[a]!) & lowZeroMask(knownZero[b]!);
          emitOp(op, r, a, b, c);
        }
        continue;
      }

      if (op === CpuOp.STORE) {
        const spaceIdx = r;
        const addrId = a;
        const valId = b;
        const space = layout.spaces[spaceIdx]!;
        if (!space.directMode || !space.directWritable || space.directExecutable) {
          trackedBySpace.clear();
          knownRegVal.fill(-1);
          emitOp(op, r, a, b, c);
          continue;
        }

        invalidateOverlappingSpaces(trackedBySpace, layout, space);

        const width = unpackMemWidth(c);
        const bigEndian = unpackMemBigEndian(c);
        if (bigEndian || width === 8) {
          trackedBySpace.delete(spaceIdx);
          emitOp(op, r, a, b, c);
          continue;
        }

        const baseVal = symBase[addrId]!;
        const offset = symOff[addrId]!;
        const mask = space.addressMask >>> 0;

        let list = trackedBySpace.get(spaceIdx);
        if (list === undefined) {
          list = [];
          trackedBySpace.set(spaceIdx, list);
        } else {
          for (let j = list.length - 1; j >= 0; j--) {
            const entry = list[j]!;
            const same = isSameAddr(entry, addrId, baseVal, offset, mask);
            if (entry.kind === 'store' && same && entry.width === width) {
              if (!entry.readSinceStore) {
                outTape[entry.storeOutOpIdx * IR_STRIDE] = CpuOp.NOP;
                ctx.prunedOps++;
                changed = true;
              }
              list.splice(j, 1);
            } else if (
              same ||
              mayAliasSym(baseVal, offset, width, entry.baseVal, entry.offset, entry.width, mask)
            ) {
              list.splice(j, 1);
            }
          }
        }

        const storeOutOpIdx = emitOp(op, r, a, b, c);
        list.push({
          kind: 'store',
          storeOutOpIdx,
          addrId,
          baseVal,
          offset,
          width: width as 1 | 2 | 4,
          valId,
          readSinceStore: false,
        });
        continue;
      }

      if (op === CpuOp.LOAD) {
        const spaceIdx = b;
        const addrId = a;
        const space = layout.spaces[spaceIdx]!;
        if (!space.directMode) {
          trackedBySpace.clear();
          knownRegVal.fill(-1);
          emitOp(op, r, a, b, c);
          continue;
        }

        const width = unpackMemWidth(c);
        const signed = unpackMemSigned(c);
        const bigEndian = unpackMemBigEndian(c);
        if (!signed && width === 1) knownZero[r] = 0xffff_ff00;
        else if (!signed && width === 2) knownZero[r] = 0xffff_0000;

        const baseVal = symBase[addrId]!;
        const offset = symOff[addrId]!;
        const mask = space.addressMask >>> 0;

        let list = trackedBySpace.get(spaceIdx);
        let matchedEntry: TrackedEntry | undefined;
        let matchedDelta = -1;

        if (list !== undefined) {
          for (let j = list.length - 1; j >= 0; j--) {
            const entry = list[j]!;
            if (entry.kind === 'load') {
              if (
                isSameAddr(entry, addrId, baseVal, offset, mask) &&
                entry.width === width &&
                entry.bigEndian === bigEndian &&
                (width === 4 || width === 8 || entry.signed === signed)
              ) {
                matchedEntry = entry;
                matchedDelta = 0;
                break;
              }
              if (!bigEndian && !entry.bigEndian && width !== 8 && entry.width !== 8) {
                const delta = matchForwardDelta(entry, baseVal, offset, width, mask, knownZero);
                if (delta >= 0) {
                  matchedEntry = entry;
                  matchedDelta = delta;
                  break;
                }
              }
            } else {
              // Tracked store (always !bigEndian, width 1|2|4)
              if (!bigEndian && width !== 8) {
                const delta = matchForwardDelta(entry, baseVal, offset, width, mask, knownZero);
                if (delta >= 0) {
                  matchedEntry = entry;
                  matchedDelta = delta;
                  break;
                }
              }
            }
          }
        }

        if (matchedEntry !== undefined) {
          if (
            matchedEntry.kind === 'load' &&
            matchedDelta === 0 &&
            matchedEntry.width === width &&
            matchedEntry.bigEndian === bigEndian &&
            (width === 4 || width === 8 || matchedEntry.signed === signed)
          ) {
            alias[r] = matchedEntry.valId;
            symBase[r] = symBase[matchedEntry.valId]!;
            symOff[r] = symOff[matchedEntry.valId]!;
            knownZero[r] = knownZero[matchedEntry.valId]!;
            ctx.prunedOps++;
            changed = true;
            continue;
          }

          if (
            !bigEndian &&
            width !== 8 &&
            matchedEntry.width !== 8 &&
            valKinds[matchedEntry.valId] === VAL_KIND_I32
          ) {
            emitForwardedValue(
              r,
              matchedEntry.valId,
              matchedEntry.width as 1 | 2 | 4,
              matchedDelta,
              width as 1 | 2 | 4,
              signed,
            );
            continue;
          }
        }

        // Not forwarded: mark aliasing prior stores as observed before emitting the real LOAD
        if (list !== undefined) {
          for (let j = 0; j < list.length; j++) {
            const entry = list[j]!;
            if (
              entry.kind === 'store' &&
              (isSameAddr(entry, addrId, baseVal, offset, mask) ||
                mayAliasSym(baseVal, offset, width, entry.baseVal, entry.offset, entry.width, mask))
            ) {
              entry.readSinceStore = true;
            }
          }
        } else {
          list = [];
          trackedBySpace.set(spaceIdx, list);
        }

        emitOp(op, r, a, b, c);
        list.push({
          kind: 'load',
          addrId,
          baseVal,
          offset,
          width,
          signed,
          bigEndian,
          valId: r,
        });
        continue;
      }

      emitOp(op, r, a, b, c);
    }

    if (!changed) return false;

    ctx.tape = outTape.subarray(0, outOpCount * IR_STRIDE);
    ctx.opCount = outOpCount;
    ctx.valCount = valCount;
    ctx.valKinds = valKinds;
    return true;
  },
};
