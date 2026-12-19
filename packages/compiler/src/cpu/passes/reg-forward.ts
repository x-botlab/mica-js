import { CpuOp, IR_STRIDE, VAL_KIND_I32, unpackMemSigned, unpackMemWidth } from '../opcodes.js';
import {
  buildAliasGroups,
  createIdentityAlias,
  isBoolProducingOp,
  rewriteOpValRefs,
  type CpuOptContext,
  type CpuOptimizationPass,
} from './context.js';

/**
 * Forward straight-line register & flag value forwarding pass.
 * Eliminates redundant READ_REG / READ_FLAG after earlier reads or writes in the same segment,
 * strictly respecting register alias groups, u8/u16 truncation, flag boolean normalization,
 * and IF/ELSE/END_IF/TRAP dominance barriers.
 */
export const regForwardPass: CpuOptimizationPass = {
  name: 'reg-forward',
  run(ctx: CpuOptContext): boolean {
    const { core, tape, opCount, valCount } = ctx;
    if (opCount === 0) return false;

    const regCount = core.registers.length;
    const flagCount = core.flags.length;
    const aliasGroups = buildAliasGroups(core);

    const knownRegVal = new Int32Array(regCount).fill(-1);
    const knownFlagVal = new Int32Array(flagCount).fill(-1);
    const alias = createIdentityAlias(valCount);
    const valMask = new Uint32Array(valCount).fill(0xffff_ffff);

    let changed = false;

    for (let i = 0; i < opCount; i++) {
      const base = i * IR_STRIDE;
      const op = tape[base]! as CpuOp;
      if (op === CpuOp.NOP) continue;

      rewriteOpValRefs(tape, base, op, alias);

      if (op === CpuOp.IF || op === CpuOp.ELSE || op === CpuOp.END_IF || op === CpuOp.TRAP) {
        knownRegVal.fill(-1);
        knownFlagVal.fill(-1);
        continue;
      }

      const r = tape[base + 1]!;
      const a = tape[base + 2]!;
      const b = tape[base + 3]!;
      const c = tape[base + 4]!;

      if (op === CpuOp.CONST_I32) {
        valMask[r] = a >>> 0;
      } else if (op === CpuOp.COPY) {
        alias[r] = a;
        valMask[r] = valMask[a]!;
        tape[base] = CpuOp.NOP;
        ctx.prunedOps++;
        changed = true;
      } else if (op === CpuOp.ZEXT8_I32) {
        valMask[r] = valMask[a]! & 0xff;
      } else if (op === CpuOp.ZEXT16_I32) {
        valMask[r] = valMask[a]! & 0xffff;
      } else if (op === CpuOp.AND_I32) {
        valMask[r] = valMask[a]! & valMask[b]!;
      } else if (op === CpuOp.OR_I32 || op === CpuOp.XOR_I32) {
        valMask[r] = valMask[a]! | valMask[b]!;
      } else if (op !== CpuOp.READ_FLAG && isBoolProducingOp(op)) {
        valMask[r] = 1;
      } else if (op === CpuOp.LOAD) {
        const w = unpackMemWidth(c);
        const signed = unpackMemSigned(c);
        if (!signed && w === 1) valMask[r] = 0xff;
        else if (!signed && w === 2) valMask[r] = 0xffff;
        if (!ctx.layout.spaces[b]!.directMode) {
          knownRegVal.fill(-1);
          knownFlagVal.fill(-1);
        }
      } else if (op === CpuOp.STORE) {
        if (!ctx.layout.spaces[r]!.directMode) {
          knownRegVal.fill(-1);
          knownFlagVal.fill(-1);
        }
      } else if (
        op === CpuOp.LOAD_LINK ||
        op === CpuOp.STORE_COND ||
        op === CpuOp.ATOMIC_CMPSWAP ||
        op === CpuOp.MEM_COPY
      ) {
        knownRegVal.fill(-1);
        knownFlagVal.fill(-1);
      } else if (op === CpuOp.SELECT && ctx.valKinds[r] === VAL_KIND_I32) {
        valMask[r] = valMask[b]! | valMask[c]!;
      } else if (op === CpuOp.READ_REG) {
        const reg = core.registers[a]!;
        if (reg.constZero) {
          if (reg.kind === 'i32') {
            tape[base] = CpuOp.CONST_I32;
            tape[base + 2] = 0;
            valMask[r] = 0;
            changed = true;
          } else if (reg.kind === 'i64') {
            tape[base] = CpuOp.CONST_I64;
            tape[base + 2] = 0;
            tape[base + 3] = 0;
            changed = true;
          }
        } else {
          if (reg.type === 'u8') valMask[r] = 0xff;
          else if (reg.type === 'u16') valMask[r] = 0xffff;
          const prev = knownRegVal[a]!;
          if (prev >= 0) {
            alias[r] = prev;
            valMask[r] = valMask[prev]!;
            tape[base] = CpuOp.NOP;
            ctx.prunedOps++;
            changed = true;
          } else {
            knownRegVal[a] = r;
          }
        }
      } else if (op === CpuOp.WRITE_REG) {
        const reg = core.registers[r]!;
        if (reg.constZero) {
          tape[base] = CpuOp.NOP;
          ctx.prunedOps++;
          changed = true;
          continue;
        }
        const grp = aliasGroups[r]!;
        for (let k = 0; k < grp.length; k++) {
          knownRegVal[grp[k]!] = -1;
        }
        if (grp.length === 1) {
          if (reg.type === 'u8') {
            if ((valMask[a]! & ~0xff) >>> 0 === 0) knownRegVal[r] = a;
          } else if (reg.type === 'u16') {
            if ((valMask[a]! & ~0xffff) >>> 0 === 0) knownRegVal[r] = a;
          } else {
            knownRegVal[r] = a;
          }
        }
      } else if (op === CpuOp.READ_FLAG) {
        valMask[r] = 1;
        const prev = knownFlagVal[a]!;
        if (prev >= 0) {
          alias[r] = prev;
          tape[base] = CpuOp.NOP;
          ctx.prunedOps++;
          changed = true;
        } else {
          knownFlagVal[a] = r;
        }
      } else if (op === CpuOp.WRITE_FLAG) {
        if ((valMask[a]! & ~1) >>> 0 === 0) {
          knownFlagVal[r] = a;
        } else {
          knownFlagVal[r] = -1;
        }
      }
    }

    return changed;
  },
};
