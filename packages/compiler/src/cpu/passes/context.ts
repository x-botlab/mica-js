import { CpuOp, VAL_KIND_I32 } from '../opcodes.js';
import type { CpuArenaLayout, CpuBlock, CpuCoreLayout, CpuLoopFoldPlan } from '../types.js';

export interface CpuOptContext {
  readonly layout: CpuArenaLayout;
  readonly core: CpuCoreLayout;
  readonly entryPc: number;
  readonly exitPc: number;
  readonly byteLength: number;
  readonly instructionCount: number;
  readonly totalCycles: number;
  readonly codeHash: number;
  tape: Int32Array;
  opCount: number;
  valCount: number;
  valKinds: Uint8Array;
  f64Pool: Float64Array;
  f64Count: number;
  targets: number[];
  hasDynamicJump: boolean;
  hasExternalCalls: boolean;
  hasFaultingTrap: boolean;
  loopFold: CpuLoopFoldPlan | undefined;
  prunedOps: number;
  readonly passStats: Record<string, number>;
}

export interface CpuOptimizationPass {
  readonly name: string;
  run(ctx: CpuOptContext): boolean;
}

export interface PipelineOptions {
  readonly verify?: boolean;
  readonly verifyBlock?: (layout: CpuArenaLayout, block: CpuBlock) => void;
}

export function isValueOp(op: CpuOp): boolean {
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

export function isPureOp(op: CpuOp): boolean {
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

export function isBoolProducingOp(op: CpuOp): boolean {
  if (op === CpuOp.EQZ_I32 || op === CpuOp.PARITY8 || op === CpuOp.READ_FLAG) return true;
  if (op >= CpuOp.UADD_CARRY_I32 && op <= CpuOp.GEU_I32) return true;
  if (op === CpuOp.EQZ_I64 || (op >= CpuOp.EQ_I64 && op <= CpuOp.GEU_I64)) return true;
  if (op >= CpuOp.EQ_F32 && op <= CpuOp.GE_F32) return true;
  if (op >= CpuOp.EQ_F64 && op <= CpuOp.GE_F64) return true;
  if (op === CpuOp.STORE_COND) return true;
  return false;
}

export function hasValArgA(op: CpuOp): boolean {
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
    case CpuOp.MEM_COPY:
    case CpuOp.WRITE_PIN:
    case CpuOp.COND_BRANCH:
    case CpuOp.JUMP:
    case CpuOp.COPY:
      return true;
    default:
      return false;
  }
}

export function hasValArgB(op: CpuOp): boolean {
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
    case CpuOp.MEM_COPY:
      return true;
    default:
      return false;
  }
}

export function hasValArgC(op: CpuOp): boolean {
  switch (op) {
    case CpuOp.UADD_CARRY_I32:
    case CpuOp.SADD_OVF_I32:
    case CpuOp.USUB_BORROW_I32:
    case CpuOp.SSUB_OVF_I32:
    case CpuOp.FMA_F32:
    case CpuOp.FMA_F64:
    case CpuOp.SELECT:
    case CpuOp.MEM_COPY:
      return true;
    default:
      return false;
  }
}

export function createIdentityAlias(valCount: number): Int32Array {
  const alias = new Int32Array(valCount);
  for (let i = 0; i < valCount; i++) alias[i] = i;
  return alias;
}

export function resolveAlias(alias: Int32Array, id: number): number {
  let cur = id;
  while (cur >= 0 && alias[cur] !== cur) cur = alias[cur]!;
  return cur;
}

export function rewriteOpValRefs(
  tape: Int32Array,
  base: number,
  op: CpuOp,
  alias: Int32Array,
): void {
  if (hasValArgA(op) && tape[base + 2]! >= 0) tape[base + 2] = resolveAlias(alias, tape[base + 2]!);
  if (hasValArgB(op) && tape[base + 3]! >= 0) tape[base + 3] = resolveAlias(alias, tape[base + 3]!);
  if (hasValArgC(op) && tape[base + 4]! >= 0) tape[base + 4] = resolveAlias(alias, tape[base + 4]!);
  if (op === CpuOp.TRAP) {
    if (tape[base + 3]! >= 0) tape[base + 3] = resolveAlias(alias, tape[base + 3]!);
    if (tape[base + 4]! >= 0) tape[base + 4] = resolveAlias(alias, tape[base + 4]!);
  } else if (op === CpuOp.ATOMIC_CMPSWAP) {
    const c = tape[base + 4]! >>> 0;
    const repl = resolveAlias(alias, c >>> 12);
    tape[base + 4] = (repl << 12) | (c & 0xfff) | 0;
  }
}

export function buildAliasGroups(core: CpuCoreLayout): number[][] {
  const regCount = core.registers.length;
  const groups: number[][] = Array.from({ length: regCount }, () => []);
  for (let r = 0; r < regCount; r++) {
    const reg = core.registers[r]!;
    const baseIdx = reg.aliasBaseIndex >= 0 ? reg.aliasBaseIndex : r;
    for (let o = 0; o < regCount; o++) {
      const other = core.registers[o]!;
      const oBase = other.aliasBaseIndex >= 0 ? other.aliasBaseIndex : o;
      if (oBase === baseIdx) {
        const regEnd = reg.byteOffset + reg.byteSize;
        const otherEnd = other.byteOffset + other.byteSize;
        if (reg.byteOffset < otherEnd && other.byteOffset < regEnd) {
          groups[r]!.push(o);
        }
      }
    }
  }
  return groups;
}

export function materializeBlock(ctx: CpuOptContext): CpuBlock {
  return {
    coreIndex: ctx.core.index,
    entryPc: ctx.entryPc,
    exitPc: ctx.exitPc,
    byteLength: ctx.byteLength,
    instructionCount: ctx.instructionCount,
    totalCycles: ctx.totalCycles,
    tape: ctx.tape,
    opCount: ctx.opCount,
    valKinds: ctx.valKinds,
    valCount: ctx.valCount,
    f64Pool: ctx.f64Pool,
    f64Count: ctx.f64Count,
    codeHash: ctx.codeHash,
    targets: ctx.targets,
    hasDynamicJump: ctx.hasDynamicJump,
    hasExternalCalls: ctx.hasExternalCalls,
    hasFaultingTrap: ctx.hasFaultingTrap,
    prunedOps: ctx.prunedOps,
    ...(ctx.loopFold !== undefined ? { loopFold: ctx.loopFold } : {}),
  };
}

export function runPassPipeline(
  layout: CpuArenaLayout,
  block: CpuBlock,
  passes: readonly CpuOptimizationPass[],
  options?: PipelineOptions,
): CpuBlock {
  const core = layout.cores[block.coreIndex]!;
  const ctx: CpuOptContext = {
    layout,
    core,
    entryPc: block.entryPc,
    exitPc: block.exitPc,
    byteLength: block.byteLength,
    instructionCount: block.instructionCount,
    totalCycles: block.totalCycles,
    codeHash: block.codeHash,
    tape: block.tape.slice(),
    opCount: block.opCount,
    valCount: block.valCount,
    valKinds: block.valKinds.slice(),
    f64Pool: block.f64Pool,
    f64Count: block.f64Count,
    targets: [...block.targets],
    hasDynamicJump: block.hasDynamicJump,
    hasExternalCalls: block.hasExternalCalls,
    hasFaultingTrap: block.hasFaultingTrap,
    loopFold: block.loopFold,
    prunedOps: block.prunedOps,
    passStats: Object.create(null) as Record<string, number>,
  };

  for (const pass of passes) {
    const beforePruned = ctx.prunedOps;
    const changed = pass.run(ctx);
    ctx.passStats[pass.name] =
      (ctx.passStats[pass.name] ?? 0) + (changed ? 1 : 0) + (ctx.prunedOps - beforePruned);
  }

  const out = materializeBlock(ctx);
  if (options?.verify === true && options.verifyBlock !== undefined) {
    options.verifyBlock(layout, out);
  }
  return out;
}

export { VAL_KIND_I32 };
