import {
  CpuOp,
  IR_STRIDE,
  unpackMemBigEndian,
  unpackMemSigned,
  unpackMemWidth,
} from '../opcodes.js';
import {
  createIdentityAlias,
  rewriteOpValRefs,
  type CpuOptContext,
  type CpuOptimizationPass,
} from './context.js';

interface TrackedStore {
  readonly storeOpIdx: number;
  readonly addrId: number;
  readonly isConstAddr: boolean;
  readonly constAddr: number;
  readonly width: 1 | 2 | 4;
  readonly valId: number;
  readSinceStore: boolean;
}

function mayAliasAddr(
  aConst: boolean,
  aAddr: number,
  aWidth: number,
  bConst: boolean,
  bAddr: number,
  bWidth: number,
): boolean {
  if (aConst && bConst) {
    return aAddr < bAddr + bWidth && bAddr < aAddr + aWidth;
  }
  return true;
}

/**
 * Single-core direct-memory store-to-load forwarding & dead-store elimination.
 * Only operates on directMode && directWritable && !directExecutable address spaces
 * on single-core layouts, guaranteeing strict aliasing soundness.
 */
export const directMemForwardPass: CpuOptimizationPass = {
  name: 'direct-mem-forward',
  run(ctx: CpuOptContext): boolean {
    if (ctx.layout.cores.length !== 1) return false;
    const { layout, tape, opCount, valCount } = ctx;
    if (opCount === 0) return false;

    const alias = createIdentityAlias(valCount);
    const isConstI32 = new Uint8Array(valCount);
    const constI32 = new Int32Array(valCount);
    const trackedBySpace = new Map<number, TrackedStore[]>();
    let pendingPinExit = false;
    let changed = false;

    for (let i = 0; i < opCount; i++) {
      const base = i * IR_STRIDE;
      const op = tape[base]! as CpuOp;
      if (op === CpuOp.NOP) continue;

      rewriteOpValRefs(tape, base, op, alias);

      if (op === CpuOp.WRITE_PIN) {
        pendingPinExit = true;
        continue;
      }
      if (op === CpuOp.INSN_MARK) {
        if (pendingPinExit) {
          for (const list of trackedBySpace.values()) {
            for (let k = 0; k < list.length; k++) list[k]!.readSinceStore = true;
          }
        }
        continue;
      }
      if (
        op === CpuOp.LOAD_LINK ||
        op === CpuOp.STORE_COND ||
        op === CpuOp.ATOMIC_CMPSWAP ||
        op === CpuOp.MEM_COPY
      ) {
        trackedBySpace.clear();
        continue;
      }
      if (op === CpuOp.IF || op === CpuOp.ELSE || op === CpuOp.END_IF || op === CpuOp.TRAP) {
        trackedBySpace.clear();
        continue;
      }

      const r = tape[base + 1]!;
      const a = tape[base + 2]!;
      const b = tape[base + 3]!;
      const c = tape[base + 4]!;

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
        ctx.prunedOps++;
        changed = true;
      } else if (op === CpuOp.STORE) {
        const spaceIdx = r;
        const addrId = a;
        const valId = b;
        const space = layout.spaces[spaceIdx]!;
        if (!space.directMode) {
          trackedBySpace.clear();
          continue;
        }
        if (!space.directWritable || space.directExecutable) continue;

        const width = unpackMemWidth(c);
        const bigEndian = unpackMemBigEndian(c);
        if (bigEndian || width === 8) {
          trackedBySpace.delete(spaceIdx);
          continue;
        }

        const isConstAddr = isConstI32[addrId] === 1;
        const constAddr = isConstAddr ? (constI32[addrId]! & space.addressMask) >>> 0 : 0;

        let list = trackedBySpace.get(spaceIdx);
        if (list === undefined) {
          list = [];
          trackedBySpace.set(spaceIdx, list);
        } else {
          // Prune earlier aliasing entries and eliminate overwritten unread same-slot stores
          for (let j = list.length - 1; j >= 0; j--) {
            const entry = list[j]!;
            const sameAddr =
              entry.addrId === addrId ||
              (isConstAddr && entry.isConstAddr && entry.constAddr === constAddr);
            if (sameAddr && entry.width === width) {
              if (!entry.readSinceStore) {
                tape[entry.storeOpIdx * IR_STRIDE] = CpuOp.NOP;
                ctx.prunedOps++;
                changed = true;
              }
              list.splice(j, 1);
            } else if (
              sameAddr ||
              mayAliasAddr(
                isConstAddr,
                constAddr,
                width,
                entry.isConstAddr,
                entry.constAddr,
                entry.width,
              )
            ) {
              list.splice(j, 1);
            }
          }
        }

        list.push({
          storeOpIdx: i,
          addrId,
          isConstAddr,
          constAddr,
          width: width as 1 | 2 | 4,
          valId,
          readSinceStore: false,
        });
      } else if (op === CpuOp.LOAD) {
        const spaceIdx = b;
        const addrId = a;
        const space = layout.spaces[spaceIdx]!;
        if (!space.directMode) {
          trackedBySpace.clear();
          continue;
        }
        if (!space.directWritable || space.directExecutable) continue;

        const list = trackedBySpace.get(spaceIdx);
        if (list === undefined || list.length === 0) continue;

        const width = unpackMemWidth(c);
        const signed = unpackMemSigned(c);
        const bigEndian = unpackMemBigEndian(c);
        const isConstAddr = isConstI32[addrId] === 1;
        const constAddr = isConstAddr ? (constI32[addrId]! & space.addressMask) >>> 0 : 0;

        let matched: TrackedStore | undefined;
        if (!bigEndian && width !== 8) {
          for (let j = list.length - 1; j >= 0; j--) {
            const entry = list[j]!;
            const sameAddr =
              entry.addrId === addrId ||
              (isConstAddr && entry.isConstAddr && entry.constAddr === constAddr);
            if (sameAddr && entry.width === width) {
              matched = entry;
              break;
            }
          }
        }

        if (matched !== undefined) {
          matched.readSinceStore = true;
          if (width === 4) {
            alias[r] = matched.valId;
            if (isConstI32[matched.valId]) {
              isConstI32[r] = 1;
              constI32[r] = constI32[matched.valId]!;
            }
            tape[base] = CpuOp.NOP;
            ctx.prunedOps++;
            changed = true;
          } else if (width === 1) {
            tape[base] = signed ? CpuOp.SEXT8_I32 : CpuOp.ZEXT8_I32;
            tape[base + 1] = r;
            tape[base + 2] = matched.valId;
            tape[base + 3] = 0;
            tape[base + 4] = 0;
            changed = true;
          } else {
            tape[base] = signed ? CpuOp.SEXT16_I32 : CpuOp.ZEXT16_I32;
            tape[base + 1] = r;
            tape[base + 2] = matched.valId;
            tape[base + 3] = 0;
            tape[base + 4] = 0;
            changed = true;
          }
        } else {
          for (let j = 0; j < list.length; j++) {
            const entry = list[j]!;
            if (
              entry.addrId === addrId ||
              mayAliasAddr(
                isConstAddr,
                constAddr,
                width,
                entry.isConstAddr,
                entry.constAddr,
                entry.width,
              )
            ) {
              entry.readSinceStore = true;
            }
          }
        }
      }
    }

    return changed;
  },
};
