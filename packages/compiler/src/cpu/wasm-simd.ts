import {
  BLOCK_VOID,
  ByteWriter,
  OP_BR_IF,
  OP_ELSE,
  OP_END,
  OP_I32_ADD,
  OP_I32_AND,
  OP_I32_DIV_S,
  OP_I32_EQ,
  OP_I32_EQZ,
  OP_I32_GE_S,
  OP_I32_GT_U,
  OP_I32_LT_U,
  OP_I32_MUL,
  OP_I32_NE,
  OP_I32_OR,
  OP_I32_SHL,
  OP_I32_SHR_U,
  OP_I32_SUB,
  OP_I32_WRAP_I64,
  OP_I32_XOR,
  OP_I64_ADD,
  OP_I64_DIV_S,
  OP_I64_DIV_U,
  OP_I64_EXTEND_I32_S,
  OP_I64_EXTEND_I32_U,
  OP_I64_GE_S,
  OP_I64_GT_S,
  OP_I64_GT_U,
  OP_I64_LE_S,
  OP_I64_LE_U,
  OP_I64_LT_S,
  OP_I64_LT_U,
  OP_I64_SUB,
  OP_IF,
  OP_LOCAL_GET,
  OP_LOCAL_SET,
  OP_LOCAL_TEE,
  OP_LOOP,
  OP_SELECT,
  SIMD_I16X8_ADD,
  SIMD_I16X8_EQ,
  SIMD_I16X8_EXTADD_PAIRWISE_I8X16_U,
  SIMD_I16X8_EXTEND_LOW_I8X16_S,
  SIMD_I16X8_EXTEND_LOW_I8X16_U,
  SIMD_I16X8_GE_U,
  SIMD_I16X8_GT_U,
  SIMD_I16X8_LE_U,
  SIMD_I16X8_LT_U,
  SIMD_I16X8_NARROW_I32X4_U,
  SIMD_I16X8_NE,
  SIMD_I16X8_SHL,
  SIMD_I16X8_SHR_U,
  SIMD_I16X8_SPLAT,
  SIMD_I16X8_SUB,
  SIMD_I32X4_ADD,
  SIMD_I32X4_DOT_I16X8_S,
  SIMD_I32X4_EQ,
  SIMD_I32X4_EXTADD_PAIRWISE_I16X8_U,
  SIMD_I32X4_EXTEND_LOW_I16X8_S,
  SIMD_I32X4_EXTEND_LOW_I16X8_U,
  SIMD_I32X4_EXTRACT_LANE,
  SIMD_I32X4_GE_S,
  SIMD_I32X4_GE_U,
  SIMD_I32X4_GT_S,
  SIMD_I32X4_GT_U,
  SIMD_I32X4_LE_S,
  SIMD_I32X4_LE_U,
  SIMD_I32X4_LT_S,
  SIMD_I32X4_LT_U,
  SIMD_I32X4_MUL,
  SIMD_I32X4_NE,
  SIMD_I32X4_SHL,
  SIMD_I32X4_SHR_S,
  SIMD_I32X4_SHR_U,
  SIMD_I32X4_SPLAT,
  SIMD_I32X4_SUB,
  SIMD_I64X2_EXTRACT_LANE,
  SIMD_I8X16_ADD,
  SIMD_I8X16_EQ,
  SIMD_I8X16_GE_U,
  SIMD_I8X16_GT_U,
  SIMD_I8X16_LE_U,
  SIMD_I8X16_LT_U,
  SIMD_I8X16_NARROW_I16X8_U,
  SIMD_I8X16_NE,
  SIMD_I8X16_SHL,
  SIMD_I8X16_SHR_U,
  SIMD_I8X16_SPLAT,
  SIMD_I8X16_SUB,
  SIMD_V128_AND,
  SIMD_V128_BITSELECT,
  SIMD_V128_LOAD,
  SIMD_V128_LOAD16X4_S,
  SIMD_V128_LOAD16X4_U,
  SIMD_V128_LOAD32_ZERO,
  SIMD_V128_LOAD8X8_S,
  SIMD_V128_LOAD8X8_U,
  SIMD_V128_OR,
  SIMD_V128_XOR,
  VAL_I32,
  VAL_I64,
  VAL_V128,
  type ValType,
} from '../direct-jit/wasm/encode.js';
import { CpuOp, IR_STRIDE } from './opcodes.js';
import {
  CCB_EXCL_ADDR_OFF,
  CCB_EXCL_VALID_OFF,
  TLB_ARENA_DELTA_OFF,
  TLB_READ_TAG_OFF,
  TLB_WRITE_TAG_OFF,
  type CpuArenaLayout,
  type CpuBlock,
  type CpuCoreLayout,
  type CpuSimdLoopPlan,
  type CpuSimdMemAccess,
} from './types.js';

export interface SimdCodegenHost {
  readonly allocLocal: (type: ValType) => number;
  readonly emitReadReg: (regIdx: number) => void;
  readonly emitWriteReg: (regIdx: number, emitVal: () => void) => void;
  readonly lCyclesLeft: number;
  readonly lInsnCount: number;
}

function lGet(w: ByteWriter, idx: number): void {
  w.u8(OP_LOCAL_GET);
  w.u32(idx);
}
function lSet(w: ByteWriter, idx: number): void {
  w.u8(OP_LOCAL_SET);
  w.u32(idx);
}
function lTee(w: ByteWriter, idx: number): void {
  w.u8(OP_LOCAL_TEE);
  w.u32(idx);
}

interface StreamGroup {
  readonly key: string;
  readonly spaceIndex: number;
  readonly baseRegIndex: number;
  readonly idxRegIndex: number;
  readonly idxScale: number;
  readonly isInvariant: boolean;
  readonly width: 1 | 2 | 4;
  readonly hasStore: boolean;
  readonly hasLoad: boolean;
  readonly minOff: number;
  readonly maxOffEnd: number;
  readonly extraSpan: number;
  readonly taps: CpuSimdMemAccess[];
  readonly firstLoadOpIdx: number;
  readonly firstStoreOpIdx: number;
  lArena: number;
}

function ctzPow2(n: number): number {
  return 31 - Math.clz32(n >>> 0);
}

function mapCompareOpcode(op: CpuOp, laneMode: 'i8x16' | 'i16x8' | 'i32x4'): number {
  if (laneMode === 'i8x16') {
    switch (op) {
      case CpuOp.EQ_I32:
        return SIMD_I8X16_EQ;
      case CpuOp.NE_I32:
        return SIMD_I8X16_NE;
      case CpuOp.LTU_I32:
      case CpuOp.LTS_I32:
        return SIMD_I8X16_LT_U;
      case CpuOp.GTU_I32:
      case CpuOp.GTS_I32:
        return SIMD_I8X16_GT_U;
      case CpuOp.LEU_I32:
      case CpuOp.LES_I32:
        return SIMD_I8X16_LE_U;
      case CpuOp.GEU_I32:
      case CpuOp.GES_I32:
        return SIMD_I8X16_GE_U;
    }
  } else if (laneMode === 'i16x8') {
    switch (op) {
      case CpuOp.EQ_I32:
        return SIMD_I16X8_EQ;
      case CpuOp.NE_I32:
        return SIMD_I16X8_NE;
      case CpuOp.LTU_I32:
      case CpuOp.LTS_I32:
        return SIMD_I16X8_LT_U;
      case CpuOp.GTU_I32:
      case CpuOp.GTS_I32:
        return SIMD_I16X8_GT_U;
      case CpuOp.LEU_I32:
      case CpuOp.LES_I32:
        return SIMD_I16X8_LE_U;
      case CpuOp.GEU_I32:
      case CpuOp.GES_I32:
        return SIMD_I16X8_GE_U;
    }
  } else {
    switch (op) {
      case CpuOp.EQ_I32:
        return SIMD_I32X4_EQ;
      case CpuOp.NE_I32:
        return SIMD_I32X4_NE;
      case CpuOp.LTS_I32:
        return SIMD_I32X4_LT_S;
      case CpuOp.LTU_I32:
        return SIMD_I32X4_LT_U;
      case CpuOp.GTS_I32:
        return SIMD_I32X4_GT_S;
      case CpuOp.GTU_I32:
        return SIMD_I32X4_GT_U;
      case CpuOp.LES_I32:
        return SIMD_I32X4_LE_S;
      case CpuOp.LEU_I32:
        return SIMD_I32X4_LE_U;
      case CpuOp.GES_I32:
        return SIMD_I32X4_GE_S;
      case CpuOp.GEU_I32:
        return SIMD_I32X4_GE_U;
    }
  }
  throw new Error(`Unsupported SIMD compare op ${op} for ${laneMode}`);
}

/**
 * Emits a self-contained WebAssembly `v128` SIMD loop prologue before a regular self-looping
 * `CpuBlock`, executing `floor(k / lanes) * lanes` iterations at 4x/8x/16x width while always
 * leaving >= 1 trailing scalar iteration for exact tail elements, scratch registers, and flags.
 */
export function emitSimdLoopPrologue(
  w: ByteWriter,
  layout: CpuArenaLayout,
  core: CpuCoreLayout,
  block: CpuBlock,
  plan: CpuSimdLoopPlan,
  host: SimdCodegenHost,
): void {
  const { lanes, laneMode, loopCycles } = plan;
  const minCyclesNeeded = (lanes + 1) * loopCycles;

  // Need at least (lanes + 1) * loopCycles so at least 1 vector chunk + 1 scalar tail iteration remain
  lGet(w, host.lCyclesLeft);
  w.i32Const(minCyclesNeeded);
  w.u8(OP_I32_GE_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);

  const lTrips = host.allocLocal(VAL_I32);
  const lCur = host.allocLocal(VAL_I32);
  const lLim = host.allocLocal(VAL_I32);
  const lTmpA = host.allocLocal(VAL_I32);
  const lTmpB = host.allocLocal(VAL_I32);
  const lTmp64A = host.allocLocal(VAL_I64);
  const lTmp64B = host.allocLocal(VAL_I64);

  // maxBudgetTrips = (cyclesLeft / loopCycles) - 1
  lGet(w, host.lCyclesLeft);
  w.i32Const(loopCycles);
  w.u8(OP_I32_DIV_S);
  w.i32Const(1);
  w.u8(OP_I32_SUB);
  lSet(w, lTrips);

  // Check invariant register bounds (e.g. threshold <= 255 for i8x16)
  for (const inv of plan.invariantRegs) {
    if (inv.maxUnsigned !== undefined) {
      host.emitReadReg(inv.regIndex);
      w.i32Const(inv.maxUnsigned | 0);
      w.u8(OP_I32_GT_U);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);
      w.i32Const(0);
      lSet(w, lTrips);
      w.u8(OP_END);
    }
  }

  // Compute remaining trip bound distMinus1 from induction counter & limit
  host.emitReadReg(plan.cntRegIndex);
  if (plan.cntMask !== 0xffff_ffff) {
    w.i32Const(plan.cntMask | 0);
    w.u8(OP_I32_AND);
  }
  lSet(w, lCur);

  if (plan.cntLimitRegIndex >= 0) {
    host.emitReadReg(plan.cntLimitRegIndex);
    lSet(w, lLim);
    if (plan.cntMask !== 0xffff_ffff) {
      lGet(w, lLim);
      w.i32Const(~plan.cntMask | 0);
      w.u8(OP_I32_AND);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);
      w.i32Const(0);
      lSet(w, lTrips);
      w.u8(OP_END);
    }
  } else {
    w.i32Const(plan.cntLimit | 0);
    lSet(w, lLim);
  }

  // Compute distMinus1 -> lTmpA, clamped into lTrips (or 0 if invalid/done)
  const clampTripsWithTmpA = () => {
    // lTrips = min_u(lTrips, lTmpA)
    lGet(w, lTmpA);
    lGet(w, lTrips);
    lGet(w, lTmpA);
    lGet(w, lTrips);
    w.u8(OP_I32_LT_U);
    w.u8(OP_SELECT);
    lSet(w, lTrips);
  };

  if (plan.cntCondOp === 'ne') {
    const step = plan.cntStep;
    if (step > 0) {
      lGet(w, lLim);
      lGet(w, lCur);
      w.u8(OP_I32_SUB);
    } else {
      lGet(w, lCur);
      lGet(w, lLim);
      w.u8(OP_I32_SUB);
    }
    if (plan.cntMask !== 0xffff_ffff) {
      w.i32Const(plan.cntMask | 0);
      w.u8(OP_I32_AND);
    }
    lTee(w, lTmpA); // diff
    const absStep = Math.abs(step);
    if (absStep === 1) {
      w.u8(OP_I32_EQZ);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);
      w.i32Const(0);
      lSet(w, lTrips);
      w.u8(OP_ELSE);
      lGet(w, lTmpA);
      w.i32Const(1);
      w.u8(OP_I32_SUB);
      lSet(w, lTmpA);
      clampTripsWithTmpA();
      w.u8(OP_END);
    } else {
      // absStep is power of 2
      w.u8(OP_I32_EQZ);
      lGet(w, lTmpA);
      w.i32Const(absStep - 1);
      w.u8(OP_I32_AND);
      w.u8(OP_I32_OR);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);
      w.i32Const(0);
      lSet(w, lTrips);
      w.u8(OP_ELSE);
      lGet(w, lTmpA);
      w.i32Const(ctzPow2(absStep));
      w.u8(OP_I32_SHR_U);
      w.i32Const(1);
      w.u8(OP_I32_SUB);
      lSet(w, lTmpA);
      clampTripsWithTmpA();
      w.u8(OP_END);
    }
  } else if (plan.cntCondOp === 'ltu' || plan.cntCondOp === 'leu') {
    const step = BigInt(plan.cntStep);
    const maxSafeEffLimit = BigInt(plan.cntMask >>> 0) + 1n - step;
    lGet(w, lLim);
    w.u8(OP_I64_EXTEND_I32_U);
    if (plan.cntCondOp === 'leu') {
      w.i64Const(1n);
      w.u8(OP_I64_ADD);
    }
    lSet(w, lTmp64A); // effLimit
    lGet(w, lCur);
    w.u8(OP_I64_EXTEND_I32_U);
    lSet(w, lTmp64B); // cur64

    lGet(w, lTmp64A);
    lGet(w, lTmp64B);
    w.u8(OP_I64_GT_U);
    lGet(w, lTmp64A);
    w.i64Const(maxSafeEffLimit);
    w.u8(OP_I64_LE_U);
    w.u8(OP_I32_AND);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);
    lGet(w, lTmp64A);
    w.i64Const(1n);
    w.u8(OP_I64_SUB);
    lGet(w, lTmp64B);
    w.u8(OP_I64_SUB);
    if (step !== 1n) {
      w.i64Const(step);
      w.u8(OP_I64_DIV_U);
    }
    w.u8(OP_I32_WRAP_I64);
    lSet(w, lTmpA);
    clampTripsWithTmpA();
    w.u8(OP_ELSE);
    w.i32Const(0);
    lSet(w, lTrips);
    w.u8(OP_END);
  } else if (plan.cntCondOp === 'gtu' || plan.cntCondOp === 'geu') {
    const absStep = BigInt(-plan.cntStep);
    const minSafeEffLimit = absStep - 1n;
    lGet(w, lLim);
    w.u8(OP_I64_EXTEND_I32_U);
    if (plan.cntCondOp === 'geu') {
      w.i64Const(1n);
      w.u8(OP_I64_SUB);
    }
    lSet(w, lTmp64A); // effLimit (signed i64, may be -1)
    lGet(w, lCur);
    w.u8(OP_I64_EXTEND_I32_U);
    lSet(w, lTmp64B); // cur64

    lGet(w, lTmp64B);
    lGet(w, lTmp64A);
    w.u8(OP_I64_GT_S);
    lGet(w, lTmp64A);
    w.i64Const(minSafeEffLimit);
    w.u8(OP_I64_GE_S);
    w.u8(OP_I32_AND);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);
    lGet(w, lTmp64B);
    w.i64Const(1n);
    w.u8(OP_I64_SUB);
    lGet(w, lTmp64A);
    w.u8(OP_I64_SUB);
    if (absStep !== 1n) {
      w.i64Const(absStep);
      w.u8(OP_I64_DIV_S);
    }
    w.u8(OP_I32_WRAP_I64);
    lSet(w, lTmpA);
    clampTripsWithTmpA();
    w.u8(OP_ELSE);
    w.i32Const(0);
    lSet(w, lTrips);
    w.u8(OP_END);
  } else if (plan.cntCondOp === 'lts' || plan.cntCondOp === 'les') {
    const step = BigInt(plan.cntStep);
    const maxSafeEffLimit = 0x7fff_ffffn + 1n - step;
    lGet(w, lLim);
    w.u8(OP_I64_EXTEND_I32_S);
    if (plan.cntCondOp === 'les') {
      w.i64Const(1n);
      w.u8(OP_I64_ADD);
    }
    lSet(w, lTmp64A);
    lGet(w, lCur);
    w.u8(OP_I64_EXTEND_I32_S);
    lSet(w, lTmp64B);

    lGet(w, lTmp64B);
    lGet(w, lTmp64A);
    w.u8(OP_I64_LT_S);
    lGet(w, lTmp64A);
    w.i64Const(maxSafeEffLimit);
    w.u8(OP_I64_LE_S);
    w.u8(OP_I32_AND);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);
    lGet(w, lTmp64A);
    w.i64Const(1n);
    w.u8(OP_I64_SUB);
    lGet(w, lTmp64B);
    w.u8(OP_I64_SUB);
    if (step !== 1n) {
      w.i64Const(step);
      w.u8(OP_I64_DIV_S);
    }
    w.u8(OP_I32_WRAP_I64);
    lSet(w, lTmpA);
    clampTripsWithTmpA();
    w.u8(OP_ELSE);
    w.i32Const(0);
    lSet(w, lTrips);
    w.u8(OP_END);
  } else {
    // gts / ges
    const absStep = BigInt(-plan.cntStep);
    const minSafeEffLimit = -2147483648n + absStep - 1n;
    lGet(w, lLim);
    w.u8(OP_I64_EXTEND_I32_S);
    if (plan.cntCondOp === 'ges') {
      w.i64Const(1n);
      w.u8(OP_I64_SUB);
    }
    lSet(w, lTmp64A);
    lGet(w, lCur);
    w.u8(OP_I64_EXTEND_I32_S);
    lSet(w, lTmp64B);

    lGet(w, lTmp64B);
    lGet(w, lTmp64A);
    w.u8(OP_I64_GT_S);
    lGet(w, lTmp64A);
    w.i64Const(minSafeEffLimit);
    w.u8(OP_I64_GE_S);
    w.u8(OP_I32_AND);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);
    lGet(w, lTmp64B);
    w.i64Const(1n);
    w.u8(OP_I64_SUB);
    lGet(w, lTmp64A);
    w.u8(OP_I64_SUB);
    if (absStep !== 1n) {
      w.i64Const(absStep);
      w.u8(OP_I64_DIV_S);
    }
    w.u8(OP_I32_WRAP_I64);
    lSet(w, lTmpA);
    clampTripsWithTmpA();
    w.u8(OP_ELSE);
    w.i32Const(0);
    lSet(w, lTrips);
    w.u8(OP_END);
  }

  // Only proceed if lTrips >= lanes
  lGet(w, lTrips);
  w.i32Const(lanes);
  w.u8(OP_I32_GE_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);

  // Group memory accesses into contiguous streams
  const groupMap = new Map<string, StreamGroup>();
  const tapToGroup = new Map<number, StreamGroup>();
  for (const acc of plan.memAccesses) {
    const isInvariant = acc.byteStride === 0;
    const key = `${acc.spaceIndex}:${acc.baseRegIndex}:${acc.idxRegIndex}:${acc.idxScale}:${isInvariant ? `inv:${acc.constOffset}:${acc.width}` : `vec:${acc.width}`}`;
    let grp = groupMap.get(key);
    if (grp === undefined) {
      grp = {
        key,
        spaceIndex: acc.spaceIndex,
        baseRegIndex: acc.baseRegIndex,
        idxRegIndex: acc.idxRegIndex,
        idxScale: acc.idxScale,
        isInvariant,
        width: acc.width,
        hasStore: acc.isStore,
        hasLoad: !acc.isStore,
        minOff: acc.constOffset,
        maxOffEnd: acc.constOffset + acc.width,
        extraSpan: 0,
        taps: [acc],
        firstLoadOpIdx: acc.isStore ? 0x7fff_ffff : acc.opIdx,
        firstStoreOpIdx: acc.isStore ? acc.opIdx : 0x7fff_ffff,
        lArena: host.allocLocal(VAL_I32),
      };
      groupMap.set(key, grp);
    } else {
      grp.taps.push(acc);
      const nextMin = Math.min(grp.minOff, acc.constOffset);
      const nextMaxEnd = Math.max(grp.maxOffEnd, acc.constOffset + acc.width);
      const updated: StreamGroup = {
        ...grp,
        hasStore: grp.hasStore || acc.isStore,
        hasLoad: grp.hasLoad || !acc.isStore,
        minOff: nextMin,
        maxOffEnd: nextMaxEnd,
        extraSpan: nextMaxEnd - nextMin - grp.width,
        firstLoadOpIdx: acc.isStore ? grp.firstLoadOpIdx : Math.min(grp.firstLoadOpIdx, acc.opIdx),
        firstStoreOpIdx: acc.isStore
          ? Math.min(grp.firstStoreOpIdx, acc.opIdx)
          : grp.firstStoreOpIdx,
      };
      groupMap.set(key, updated);
      grp = updated;
    }
    tapToGroup.set(acc.opIdx, grp);
  }
  const streams = [...groupMap.values()];
  // Re-point tapToGroup to final StreamGroup references
  for (const s of streams) {
    for (const t of s.taps) tapToGroup.set(t.opIdx, s);
  }

  // Resolve Arena start pointers and clamp lTrips to safe contiguous bounds for every stream
  for (const s of streams) {
    const space = layout.spaces[s.spaceIndex]!;
    // Compute base guest addr (before constOffset) into lTmpA
    let hasTerm = false;
    if (s.baseRegIndex >= 0) {
      host.emitReadReg(s.baseRegIndex);
      hasTerm = true;
    }
    if (s.idxRegIndex >= 0) {
      host.emitReadReg(s.idxRegIndex);
      if (s.idxScale === 2) {
        w.i32Const(1);
        w.u8(OP_I32_SHL);
      } else if (s.idxScale === 4) {
        w.i32Const(2);
        w.u8(OP_I32_SHL);
      }
      if (hasTerm) w.u8(OP_I32_ADD);
      hasTerm = true;
    }
    if (!hasTerm) w.i32Const(0);
    // Compute minAddr64 = u64(base & mask) + s64(minOff)
    if (space.addressMask !== 0xffff_ffff) {
      w.i32Const(space.addressMask | 0);
      w.u8(OP_I32_AND);
    }
    w.u8(OP_I64_EXTEND_I32_U);
    if (s.minOff !== 0) {
      w.i64Const(BigInt(s.minOff));
      w.u8(OP_I64_ADD);
    }
    lSet(w, lTmp64A); // minAddr64

    const spaceLimit64 = BigInt(space.addressMask >>> 0) + 1n;
    const minNeededBytes = BigInt(s.maxOffEnd - s.minOff);

    // Check 0 <= minAddr64 && minAddr64 + minNeededBytes <= spaceLimit64
    lGet(w, lTmp64A);
    w.i64Const(0n);
    w.u8(OP_I64_GE_S);
    lGet(w, lTmp64A);
    w.i64Const(minNeededBytes);
    w.u8(OP_I64_ADD);
    w.i64Const(spaceLimit64);
    w.u8(OP_I64_LE_S);
    w.u8(OP_I32_AND);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);

    lGet(w, lTmp64A);
    w.u8(OP_I32_WRAP_I64);
    lSet(w, lTmpA); // minAddr (u32)

    const clampAvailBytes64 = (availBytesLocal64: number) => {
      if (s.isInvariant) {
        lGet(w, availBytesLocal64);
        w.i64Const(BigInt(s.width));
        w.u8(OP_I64_LT_S);
        w.u8(OP_IF);
        w.u8(BLOCK_VOID);
        w.i32Const(0);
        lSet(w, lTrips);
        w.u8(OP_END);
        return;
      }
      lGet(w, availBytesLocal64);
      w.i64Const(BigInt(s.extraSpan));
      w.u8(OP_I64_SUB);
      lSet(w, availBytesLocal64);
      lGet(w, availBytesLocal64);
      w.i64Const(BigInt(s.width));
      w.u8(OP_I64_LT_S);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);
      w.i32Const(0);
      lSet(w, lTrips);
      w.u8(OP_ELSE);
      lGet(w, availBytesLocal64);
      if (s.width === 2) {
        w.i64Const(2n);
        w.u8(OP_I64_DIV_U);
      } else if (s.width === 4) {
        w.i64Const(4n);
        w.u8(OP_I64_DIV_U);
      }
      // Clamp to i32 max before wrapping
      lTee(w, availBytesLocal64);
      lGet(w, lTrips);
      w.u8(OP_I64_EXTEND_I32_U);
      w.u8(OP_I64_LT_U);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);
      lGet(w, availBytesLocal64);
      w.u8(OP_I32_WRAP_I64);
      lSet(w, lTrips);
      w.u8(OP_END);
      w.u8(OP_END);
    };

    if (space.directMode) {
      // Direct mode: arena = directArenaBase + minAddr; availBytes = spaceLimit64 - minAddr64
      lGet(w, lTmpA);
      w.i32Const(space.directArenaBase);
      w.u8(OP_I32_ADD);
      lSet(w, s.lArena);

      w.i64Const(spaceLimit64);
      lGet(w, lTmp64A);
      w.u8(OP_I64_SUB);
      lSet(w, lTmp64B);
      clampAvailBytes64(lTmp64B);
    } else {
      // Check staticRanges first (spans multiple pages in a single SIMD loop!), then Soft-TLB single-page fallback
      const eligibleRanges = space.staticRanges.filter(
        (r) => !s.hasStore || (r.writable && !r.executable),
      );
      let openElses = 0;
      for (const r of eligibleRanges) {
        const rBase64 = BigInt(r.base >>> 0);
        const rEnd64 = rBase64 + BigInt(r.size >>> 0);
        lGet(w, lTmp64A);
        w.i64Const(rBase64);
        w.u8(OP_I64_GE_S);
        lGet(w, lTmp64A);
        w.i64Const(minNeededBytes);
        w.u8(OP_I64_ADD);
        w.i64Const(rEnd64);
        w.u8(OP_I64_LE_S);
        w.u8(OP_I32_AND);
        w.u8(OP_IF);
        w.u8(BLOCK_VOID);

        lGet(w, lTmpA);
        w.i32Const((r.arenaOffset - (r.base >>> 0)) | 0);
        w.u8(OP_I32_ADD);
        lSet(w, s.lArena);

        w.i64Const(rEnd64);
        lGet(w, lTmp64A);
        w.u8(OP_I64_SUB);
        lSet(w, lTmp64B);
        clampAvailBytes64(lTmp64B);

        w.u8(OP_ELSE);
        openElses++;
      }

      // Soft-TLB single-page fast path
      lGet(w, lTmpA);
      w.i32Const(space.pageBits);
      w.u8(OP_I32_SHR_U);
      w.i32Const(space.tlbEntries - 1);
      w.u8(OP_I32_AND);
      w.i32Const(4);
      w.u8(OP_I32_SHL);
      w.i32Const(space.tlbOffset);
      w.u8(OP_I32_ADD);
      lTee(w, lTmpB); // tlbEntryOff
      w.i32Load(s.hasStore ? TLB_WRITE_TAG_OFF : TLB_READ_TAG_OFF);
      lGet(w, lTmpA);
      w.i32Const(~(space.pageSize - 1) | 0);
      w.u8(OP_I32_AND);
      w.u8(OP_I32_EQ);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);

      lGet(w, lTmpA);
      lGet(w, lTmpB);
      w.i32Load(TLB_ARENA_DELTA_OFF);
      w.u8(OP_I32_ADD);
      lSet(w, s.lArena);

      // availBytes in page = pageSize - (minAddr & (pageSize - 1))
      w.i32Const(space.pageSize);
      lGet(w, lTmpA);
      w.i32Const(space.pageSize - 1);
      w.u8(OP_I32_AND);
      w.u8(OP_I32_SUB);
      w.u8(OP_I64_EXTEND_I32_U);
      lSet(w, lTmp64B);
      clampAvailBytes64(lTmp64B);

      w.u8(OP_ELSE);
      w.i32Const(0);
      lSet(w, lTrips);
      w.u8(OP_END);

      for (let e = 0; e < openElses; e++) w.u8(OP_END);
    }

    w.u8(OP_ELSE);
    w.i32Const(0);
    lSet(w, lTrips);
    w.u8(OP_END);
  }

  // Round lTrips down to multiple of lanes: vTrips = lTrips & ~(lanes - 1)
  lGet(w, lTrips);
  w.i32Const(~(lanes - 1) | 0);
  w.u8(OP_I32_AND);
  lSet(w, lTrips);

  // Runtime alias / overlap guard across all store streams vs every other stream
  const storeStreams = streams.filter((s) => s.hasStore);
  if (storeStreams.length > 0) {
    lGet(w, lTrips);
    w.i32Const(lanes);
    w.u8(OP_I32_GE_S);
    w.u8(OP_IF);
    w.u8(BLOCK_VOID);

    const emitSpan = (s: StreamGroup) => {
      if (s.isInvariant) {
        w.i32Const(s.width);
      } else {
        lGet(w, lTrips);
        if (s.width === 2) {
          w.i32Const(1);
          w.u8(OP_I32_SHL);
        } else if (s.width === 4) {
          w.i32Const(2);
          w.u8(OP_I32_SHL);
        }
        if (s.extraSpan > 0) {
          w.i32Const(s.extraSpan);
          w.u8(OP_I32_ADD);
        }
      }
    };

    for (let i = 0; i < storeStreams.length; i++) {
      const st = storeStreams[i]!;
      for (const other of streams) {
        if (other === st) continue;
        // Skip duplicate store-store pair checks
        if (other.hasStore && storeStreams.indexOf(other) < i) continue;

        const allowExactInPlace =
          !other.hasStore &&
          !other.isInvariant &&
          st.taps.length === 1 &&
          other.taps.length === 1 &&
          st.width === other.width &&
          other.firstLoadOpIdx < st.firstStoreOpIdx;

        // Overlap iff (st.lArena < other.lArena + otherSpan) && (other.lArena < st.lArena + stSpan)
        // AND (!allowExactInPlace || st.lArena != other.lArena)
        lGet(w, st.lArena);
        lGet(w, other.lArena);
        emitSpan(other);
        w.u8(OP_I32_ADD);
        w.u8(OP_I32_LT_U);

        lGet(w, other.lArena);
        lGet(w, st.lArena);
        emitSpan(st);
        w.u8(OP_I32_ADD);
        w.u8(OP_I32_LT_U);
        w.u8(OP_I32_AND);

        if (allowExactInPlace) {
          lGet(w, st.lArena);
          lGet(w, other.lArena);
          w.u8(OP_I32_NE);
          w.u8(OP_I32_AND);
        }

        w.u8(OP_IF);
        w.u8(BLOCK_VOID);
        w.i32Const(0);
        lSet(w, lTrips);
        w.u8(OP_END);
      }
    }

    w.u8(OP_END);
  }

  // Execute the SIMD loop if lTrips >= lanes!
  lGet(w, lTrips);
  w.i32Const(lanes);
  w.u8(OP_I32_GE_S);
  w.u8(OP_IF);
  w.u8(BLOCK_VOID);

  const tape = block.tape;
  const lVecIters = host.allocLocal(VAL_I32);
  lGet(w, lTrips);
  w.i32Const(ctzPow2(lanes));
  w.u8(OP_I32_SHR_U);
  lSet(w, lVecIters);

  // Allocate reduction vector accumulators (always i32x4, initialized to 0)
  const redVecLocals = new Map<number, number>();
  for (const red of plan.reductions) {
    const loc = host.allocLocal(VAL_V128);
    w.i32Const(0);
    w.simdOp(SIMD_I32X4_SPLAT);
    lSet(w, loc);
    redVecLocals.set(red.regIndex, loc);
  }

  // Track which compare outputs are consumed ONLY by SELECT condition (skip mask->0/1 normalization)
  const bodyValUsers = new Map<number, { op: CpuOp; argPos: 'a' | 'b' | 'c' }[]>();
  const recordUse = (vId: number, op: CpuOp, argPos: 'a' | 'b' | 'c') => {
    let list = bodyValUsers.get(vId);
    if (list === undefined) {
      list = [];
      bodyValUsers.set(vId, list);
    }
    list.push({ op, argPos });
  };
  for (const opIdx of plan.bodyOps) {
    const base = opIdx * IR_STRIDE;
    const op = tape[base]! as CpuOp;
    const a = tape[base + 2]!;
    const b = tape[base + 3]!;
    const c = tape[base + 4]!;
    if (op === CpuOp.STORE) {
      recordUse(b, op, 'b');
    } else if (op === CpuOp.SELECT) {
      recordUse(a, op, 'a');
      recordUse(b, op, 'b');
      recordUse(c, op, 'c');
    } else if (op !== CpuOp.LOAD && op !== CpuOp.READ_REG && op !== CpuOp.CONST_I32) {
      recordUse(a, op, 'a');
      if (
        op !== CpuOp.COPY &&
        op !== CpuOp.ZEXT8_I32 &&
        op !== CpuOp.ZEXT16_I32 &&
        op !== CpuOp.SEXT8_I32 &&
        op !== CpuOp.SEXT16_I32 &&
        op !== CpuOp.EQZ_I32
      ) {
        recordUse(b, op, 'b');
      }
    }
  }
  for (const red of plan.reductions) {
    recordUse(red.deltaValId, CpuOp.ADD_I32, 'a');
  }

  const rawMaskVals = new Set<number>();
  for (const opIdx of plan.bodyOps) {
    const base = opIdx * IR_STRIDE;
    const op = tape[base]! as CpuOp;
    if ((op >= CpuOp.EQ_I32 && op <= CpuOp.GEU_I32) || op === CpuOp.EQZ_I32) {
      const r = tape[base + 1]!;
      const users = bodyValUsers.get(r) ?? [];
      if (users.length > 0 && users.every((u) => u.op === CpuOp.SELECT && u.argPos === 'a')) {
        rawMaskVals.add(r);
      }
    }
  }

  // Allocate locals for body SSA values and hoist constants, invariant regs, and invariant loads
  const vecLocals = new Map<number, number>();
  const scalarLocals = new Map<number, number>(); // for scalar shift counts
  const splatOp =
    laneMode === 'i8x16'
      ? SIMD_I8X16_SPLAT
      : laneMode === 'i16x8' || laneMode === 'i16x8_dot'
        ? SIMD_I16X8_SPLAT
        : SIMD_I32X4_SPLAT;

  const hoistedOps = new Set<number>();
  const constValMap = new Map<number, number>();
  const loadAccessByOp = new Map<number, CpuSimdMemAccess>();
  for (const acc of plan.memAccesses) loadAccessByOp.set(acc.opIdx, acc);

  // Hoisted helper vectors (zero, one, 0xff, 0xffff) allocated lazily
  let lVecZero = -1;
  let lVecOne = -1;
  let lVecFF = -1;
  let lVecFFFF = -1;
  let lVecTmp = -1;
  const getVecZero = () => {
    if (lVecZero < 0) {
      lVecZero = host.allocLocal(VAL_V128);
    }
    return lVecZero;
  };
  const getVecOne = () => {
    if (lVecOne < 0) {
      lVecOne = host.allocLocal(VAL_V128);
    }
    return lVecOne;
  };
  const getVecFF = () => {
    if (lVecFF < 0) {
      lVecFF = host.allocLocal(VAL_V128);
    }
    return lVecFF;
  };
  const getVecFFFF = () => {
    if (lVecFFFF < 0) {
      lVecFFFF = host.allocLocal(VAL_V128);
    }
    return lVecFFFF;
  };
  const getVecTmp = () => {
    if (lVecTmp < 0) {
      lVecTmp = host.allocLocal(VAL_V128);
    }
    return lVecTmp;
  };

  // Identify scratch registers written inside bodyOps (intra-iteration WRITE_REG -> READ_REG, e.g. post if-convert)
  const bodyWrittenRegs = new Set<number>();
  for (const opIdx of plan.bodyOps) {
    if (tape[opIdx * IR_STRIDE] === CpuOp.WRITE_REG) {
      bodyWrittenRegs.add(tape[opIdx * IR_STRIDE + 1]!);
    }
  }

  // Pre-emit hoisted constants, invariant READ_REGs, and invariant LOADs outside the loop
  for (const opIdx of plan.bodyOps) {
    const base = opIdx * IR_STRIDE;
    const op = tape[base]! as CpuOp;
    const r = tape[base + 1]!;
    const a = tape[base + 2]!;
    if (op === CpuOp.WRITE_REG) {
      continue;
    } else if (op === CpuOp.CONST_I32) {
      constValMap.set(r, a | 0);
      const loc = host.allocLocal(VAL_V128);
      w.i32Const(a | 0);
      w.simdOp(splatOp);
      lSet(w, loc);
      vecLocals.set(r, loc);
      hoistedOps.add(opIdx);
    } else if (op === CpuOp.READ_REG) {
      if (bodyWrittenRegs.has(a)) {
        // Intra-iteration forwarded scratch register read (evaluated inside loop)
        vecLocals.set(r, host.allocLocal(VAL_V128));
      } else {
        const sLoc = host.allocLocal(VAL_I32);
        host.emitReadReg(a);
        lTee(w, sLoc);
        w.simdOp(splatOp);
        const vLoc = host.allocLocal(VAL_V128);
        lSet(w, vLoc);
        scalarLocals.set(r, sLoc);
        vecLocals.set(r, vLoc);
        hoistedOps.add(opIdx);
      }
    } else if (op === CpuOp.LOAD) {
      const acc = loadAccessByOp.get(opIdx)!;
      if (acc.byteStride === 0) {
        const grp = tapToGroup.get(opIdx)!;
        const relOff = acc.constOffset - grp.minOff;
        lGet(w, grp.lArena);
        if (acc.width === 1) {
          if (acc.signed) w.i32Load8S(relOff);
          else w.i32Load8U(relOff);
        } else if (acc.width === 2) {
          if (acc.signed) w.i32Load16S(relOff);
          else w.i32Load16U(relOff);
        } else {
          w.i32Load(relOff);
        }
        w.simdOp(splatOp);
        const vLoc = host.allocLocal(VAL_V128);
        lSet(w, vLoc);
        vecLocals.set(r, vLoc);
        hoistedOps.add(opIdx);
      } else {
        vecLocals.set(r, host.allocLocal(VAL_V128));
      }
    } else if (op !== CpuOp.STORE) {
      vecLocals.set(r, host.allocLocal(VAL_V128));
    }
  }

  // Pre-scan to see which constant helper vectors are needed so we initialize them outside the loop
  const needsZero = plan.bodyOps.some((idx) => {
    const op = tape[idx * IR_STRIDE]! as CpuOp;
    return op === CpuOp.EQZ_I32 || op === CpuOp.SELECT;
  });
  const needsOne =
    laneMode === 'i32x4' &&
    plan.bodyOps.some((idx) => {
      const op = tape[idx * IR_STRIDE]! as CpuOp;
      const r = tape[idx * IR_STRIDE + 1]!;
      return (
        ((op >= CpuOp.EQ_I32 && op <= CpuOp.GEU_I32) || op === CpuOp.EQZ_I32) && !rawMaskVals.has(r)
      );
    });
  const needsFF =
    laneMode === 'i32x4' &&
    plan.bodyOps.some((idx) => {
      const op = tape[idx * IR_STRIDE]! as CpuOp;
      if (op === CpuOp.ZEXT8_I32) return true;
      if (op === CpuOp.STORE) return loadAccessByOp.get(idx)!.width === 1;
      return false;
    });
  const needsFFFF =
    laneMode === 'i32x4' &&
    plan.bodyOps.some((idx) => {
      const op = tape[idx * IR_STRIDE]! as CpuOp;
      if (op === CpuOp.ZEXT16_I32) return true;
      if (op === CpuOp.STORE) return loadAccessByOp.get(idx)!.width === 2;
      return false;
    });

  if (needsZero) {
    w.i32Const(0);
    w.simdOp(splatOp);
    lSet(w, getVecZero());
  }
  if (needsOne) {
    w.i32Const(1);
    w.simdOp(SIMD_I32X4_SPLAT);
    lSet(w, getVecOne());
  }
  if (needsFF) {
    w.i32Const(0xff);
    w.simdOp(SIMD_I32X4_SPLAT);
    lSet(w, getVecFF());
  }
  if (needsFFFF) {
    w.i32Const(0xffff);
    w.simdOp(SIMD_I32X4_SPLAT);
    lSet(w, getVecFFFF());
  }

  const emitShiftAmount = (valId: number) => {
    const cv = constValMap.get(valId);
    if (cv !== undefined) {
      w.i32Const(cv & 31);
      return;
    }
    const sl = scalarLocals.get(valId);
    if (sl !== undefined) {
      lGet(w, sl);
      return;
    }
    // Follow COPY chain to scalar/const
    let cur = valId;
    for (const idx of plan.bodyOps) {
      if (tape[idx * IR_STRIDE] === CpuOp.COPY && tape[idx * IR_STRIDE + 1] === cur) {
        cur = tape[idx * IR_STRIDE + 2]!;
      }
    }
    const cv2 = constValMap.get(cur);
    if (cv2 !== undefined) w.i32Const(cv2 & 31);
    else lGet(w, scalarLocals.get(cur)!);
  };

  // === Tight SIMD Inner Loop ===
  w.u8(OP_LOOP);
  w.u8(BLOCK_VOID);

  if (laneMode === 'i16x8_dot') {
    // 8-wide FIR / dot-product: load 8 x (u8/s8/s16) -> i32x4.dot_i16x8_s -> i32x4.add
    const red = plan.reductions[0]!;
    const stripBodyCopy = (valId: number): number => {
      let cur = valId;
      for (let d = 0; d < 8; d++) {
        let next = cur;
        for (const idx of plan.bodyOps) {
          if (tape[idx * IR_STRIDE] === CpuOp.COPY && tape[idx * IR_STRIDE + 1] === cur) {
            next = tape[idx * IR_STRIDE + 2]!;
            break;
          }
        }
        if (next === cur) break;
        cur = next;
      }
      return cur;
    };
    const mulResId = stripBodyCopy(red.deltaValId);
    const mulOpIdx = plan.bodyOps.find(
      (idx) => tape[idx * IR_STRIDE] === CpuOp.MUL_I32 && tape[idx * IR_STRIDE + 1] === mulResId,
    )!;
    const lhsId = stripBodyCopy(tape[mulOpIdx * IR_STRIDE + 2]!);
    const rhsId = stripBodyCopy(tape[mulOpIdx * IR_STRIDE + 3]!);
    const loadByRes = new Map<number, CpuSimdMemAccess>();
    for (const acc of plan.memAccesses) {
      if (!acc.isStore) loadByRes.set(acc.valId, acc);
    }
    const emitDotOperand = (valId: number) => {
      const acc = loadByRes.get(valId);
      if (acc !== undefined && acc.byteStride > 0) {
        const grp = tapToGroup.get(acc.opIdx)!;
        const relOff = acc.constOffset - grp.minOff;
        lGet(w, grp.lArena);
        if (acc.width === 1) {
          w.simdLoad(acc.signed ? SIMD_V128_LOAD8X8_S : SIMD_V128_LOAD8X8_U, relOff, 0);
        } else {
          w.simdLoad(SIMD_V128_LOAD, relOff, 0);
        }
      } else {
        lGet(w, vecLocals.get(valId)!);
      }
    };
    const accLoc = redVecLocals.get(red.regIndex)!;
    lGet(w, accLoc);
    emitDotOperand(lhsId);
    emitDotOperand(rhsId);
    w.simdOp(SIMD_I32X4_DOT_I16X8_S);
    w.simdOp(SIMD_I32X4_ADD);
    lSet(w, accLoc);
  } else {
    // General i8x16 (16-wide), i16x8 (8-wide), or i32x4 (4-wide) SSA body emission
    const scratchRegVec = new Map<number, number>();
    for (const opIdx of plan.bodyOps) {
      if (hoistedOps.has(opIdx)) continue;
      const base = opIdx * IR_STRIDE;
      const op = tape[base]! as CpuOp;
      const r = tape[base + 1]!;
      const a = tape[base + 2]!;
      const b = tape[base + 3]!;
      const c = tape[base + 4]!;

      if (op === CpuOp.WRITE_REG) {
        scratchRegVec.set(r, vecLocals.get(a)!);
      } else if (op === CpuOp.READ_REG) {
        lGet(w, scratchRegVec.get(a)!);
        lSet(w, vecLocals.get(r)!);
      } else if (op === CpuOp.LOAD) {
        const acc = loadAccessByOp.get(opIdx)!;
        const grp = tapToGroup.get(opIdx)!;
        const relOff = acc.constOffset - grp.minOff;
        lGet(w, grp.lArena);
        if (laneMode === 'i8x16' || laneMode === 'i16x8') {
          w.simdLoad(SIMD_V128_LOAD, relOff, 0);
        } else {
          // i32x4 exact-byte loads
          if (acc.width === 1) {
            w.simdLoad(SIMD_V128_LOAD32_ZERO, relOff, 0);
            w.simdOp(acc.signed ? SIMD_I16X8_EXTEND_LOW_I8X16_S : SIMD_I16X8_EXTEND_LOW_I8X16_U);
            w.simdOp(acc.signed ? SIMD_I32X4_EXTEND_LOW_I16X8_S : SIMD_I32X4_EXTEND_LOW_I16X8_U);
          } else if (acc.width === 2) {
            w.simdLoad(acc.signed ? SIMD_V128_LOAD16X4_S : SIMD_V128_LOAD16X4_U, relOff, 0);
          } else {
            w.simdLoad(SIMD_V128_LOAD, relOff, 0);
          }
        }
        lSet(w, vecLocals.get(r)!);
      } else if (op === CpuOp.STORE) {
        const acc = loadAccessByOp.get(opIdx)!;
        const grp = tapToGroup.get(opIdx)!;
        const relOff = acc.constOffset - grp.minOff;
        if (laneMode === 'i8x16' || laneMode === 'i16x8') {
          lGet(w, grp.lArena);
          lGet(w, vecLocals.get(b)!);
          w.simdStore(relOff, 0);
        } else {
          if (acc.width === 4) {
            lGet(w, grp.lArena);
            lGet(w, vecLocals.get(b)!);
            w.simdStore(relOff, 0);
          } else if (acc.width === 2) {
            // Pack 4 x i32 -> 4 x u16 -> 1 x i64.store (exact 8 bytes)
            lGet(w, grp.lArena);
            lGet(w, vecLocals.get(b)!);
            lGet(w, getVecFFFF());
            w.simdOp(SIMD_V128_AND);
            lTee(w, getVecTmp());
            lGet(w, getVecTmp());
            w.simdOp(SIMD_I16X8_NARROW_I32X4_U);
            w.simdLaneOp(SIMD_I64X2_EXTRACT_LANE, 0);
            w.i64Store(relOff, 0);
          } else {
            // Pack 4 x i32 -> 4 x u8 -> 1 x i32.store (exact 4 bytes)
            lGet(w, grp.lArena);
            lGet(w, vecLocals.get(b)!);
            lGet(w, getVecFF());
            w.simdOp(SIMD_V128_AND);
            lTee(w, getVecTmp());
            lGet(w, getVecTmp());
            w.simdOp(SIMD_I16X8_NARROW_I32X4_U);
            lTee(w, getVecTmp());
            lGet(w, getVecTmp());
            w.simdOp(SIMD_I8X16_NARROW_I16X8_U);
            w.simdLaneOp(SIMD_I32X4_EXTRACT_LANE, 0);
            w.i32Store(relOff, 0);
          }
        }
      } else if (op === CpuOp.COPY) {
        lGet(w, vecLocals.get(a)!);
        lSet(w, vecLocals.get(r)!);
      } else if (op === CpuOp.ZEXT8_I32) {
        lGet(w, vecLocals.get(a)!);
        if (laneMode === 'i32x4') {
          lGet(w, getVecFF());
          w.simdOp(SIMD_V128_AND);
        }
        lSet(w, vecLocals.get(r)!);
      } else if (op === CpuOp.ZEXT16_I32) {
        lGet(w, vecLocals.get(a)!);
        if (laneMode === 'i32x4') {
          lGet(w, getVecFFFF());
          w.simdOp(SIMD_V128_AND);
        }
        lSet(w, vecLocals.get(r)!);
      } else if (op === CpuOp.SEXT8_I32) {
        lGet(w, vecLocals.get(a)!);
        w.i32Const(24);
        w.simdOp(SIMD_I32X4_SHL);
        w.i32Const(24);
        w.simdOp(SIMD_I32X4_SHR_S);
        lSet(w, vecLocals.get(r)!);
      } else if (op === CpuOp.SEXT16_I32) {
        lGet(w, vecLocals.get(a)!);
        w.i32Const(16);
        w.simdOp(SIMD_I32X4_SHL);
        w.i32Const(16);
        w.simdOp(SIMD_I32X4_SHR_S);
        lSet(w, vecLocals.get(r)!);
      } else if (op === CpuOp.ADD_I32) {
        lGet(w, vecLocals.get(a)!);
        lGet(w, vecLocals.get(b)!);
        w.simdOp(
          laneMode === 'i8x16'
            ? SIMD_I8X16_ADD
            : laneMode === 'i16x8'
              ? SIMD_I16X8_ADD
              : SIMD_I32X4_ADD,
        );
        lSet(w, vecLocals.get(r)!);
      } else if (op === CpuOp.SUB_I32) {
        lGet(w, vecLocals.get(a)!);
        lGet(w, vecLocals.get(b)!);
        w.simdOp(
          laneMode === 'i8x16'
            ? SIMD_I8X16_SUB
            : laneMode === 'i16x8'
              ? SIMD_I16X8_SUB
              : SIMD_I32X4_SUB,
        );
        lSet(w, vecLocals.get(r)!);
      } else if (op === CpuOp.MUL_I32) {
        lGet(w, vecLocals.get(a)!);
        lGet(w, vecLocals.get(b)!);
        w.simdOp(SIMD_I32X4_MUL);
        lSet(w, vecLocals.get(r)!);
      } else if (op === CpuOp.AND_I32) {
        lGet(w, vecLocals.get(a)!);
        lGet(w, vecLocals.get(b)!);
        w.simdOp(SIMD_V128_AND);
        lSet(w, vecLocals.get(r)!);
      } else if (op === CpuOp.OR_I32) {
        lGet(w, vecLocals.get(a)!);
        lGet(w, vecLocals.get(b)!);
        w.simdOp(SIMD_V128_OR);
        lSet(w, vecLocals.get(r)!);
      } else if (op === CpuOp.XOR_I32) {
        lGet(w, vecLocals.get(a)!);
        lGet(w, vecLocals.get(b)!);
        w.simdOp(SIMD_V128_XOR);
        lSet(w, vecLocals.get(r)!);
      } else if (op === CpuOp.SHL_I32) {
        lGet(w, vecLocals.get(a)!);
        emitShiftAmount(b);
        w.simdOp(
          laneMode === 'i8x16'
            ? SIMD_I8X16_SHL
            : laneMode === 'i16x8'
              ? SIMD_I16X8_SHL
              : SIMD_I32X4_SHL,
        );
        lSet(w, vecLocals.get(r)!);
      } else if (op === CpuOp.SHRU_I32) {
        lGet(w, vecLocals.get(a)!);
        emitShiftAmount(b);
        w.simdOp(
          laneMode === 'i8x16'
            ? SIMD_I8X16_SHR_U
            : laneMode === 'i16x8'
              ? SIMD_I16X8_SHR_U
              : SIMD_I32X4_SHR_U,
        );
        lSet(w, vecLocals.get(r)!);
      } else if (op === CpuOp.SHRS_I32) {
        lGet(w, vecLocals.get(a)!);
        emitShiftAmount(b);
        w.simdOp(SIMD_I32X4_SHR_S);
        lSet(w, vecLocals.get(r)!);
      } else if (op === CpuOp.EQZ_I32) {
        lGet(w, vecLocals.get(a)!);
        lGet(w, getVecZero());
        w.simdOp(
          laneMode === 'i8x16'
            ? SIMD_I8X16_EQ
            : laneMode === 'i16x8'
              ? SIMD_I16X8_EQ
              : SIMD_I32X4_EQ,
        );
        if (!rawMaskVals.has(r)) {
          lGet(w, getVecOne());
          w.simdOp(SIMD_V128_AND);
        }
        lSet(w, vecLocals.get(r)!);
      } else if (op >= CpuOp.EQ_I32 && op <= CpuOp.GEU_I32) {
        lGet(w, vecLocals.get(a)!);
        lGet(w, vecLocals.get(b)!);
        w.simdOp(mapCompareOpcode(op, laneMode));
        if (!rawMaskVals.has(r)) {
          lGet(w, getVecOne());
          w.simdOp(SIMD_V128_AND);
        }
        lSet(w, vecLocals.get(r)!);
      } else if (op === CpuOp.SELECT) {
        // v128.bitselect(trueVal, falseVal, mask)
        lGet(w, vecLocals.get(b)!);
        lGet(w, vecLocals.get(c)!);
        lGet(w, vecLocals.get(a)!);
        if (!rawMaskVals.has(a)) {
          lGet(w, getVecZero());
          w.simdOp(
            laneMode === 'i8x16'
              ? SIMD_I8X16_NE
              : laneMode === 'i16x8'
                ? SIMD_I16X8_NE
                : SIMD_I32X4_NE,
          );
        }
        w.simdOp(SIMD_V128_BITSELECT);
        lSet(w, vecLocals.get(r)!);
      } else {
        throw new Error(`Unsupported CpuOp (${op}) in emitSimdLoopPrologue`);
      }
    }

    // Accumulate reductions
    for (const red of plan.reductions) {
      const accLoc = redVecLocals.get(red.regIndex)!;
      lGet(w, accLoc);
      lGet(w, vecLocals.get(red.deltaValId)!);
      if (laneMode === 'i8x16') {
        w.simdOp(SIMD_I16X8_EXTADD_PAIRWISE_I8X16_U);
        w.simdOp(SIMD_I32X4_EXTADD_PAIRWISE_I16X8_U);
        w.simdOp(SIMD_I32X4_ADD);
      } else if (red.op === 'add') {
        w.simdOp(SIMD_I32X4_ADD);
      } else if (red.op === 'or') {
        w.simdOp(SIMD_V128_OR);
      } else {
        w.simdOp(SIMD_V128_XOR);
      }
      lSet(w, accLoc);
    }
  }

  // Advance every contiguous stream's Arena pointer by lanes * width
  for (const s of streams) {
    if (s.isInvariant) continue;
    lGet(w, s.lArena);
    w.i32Const(lanes * s.width);
    w.u8(OP_I32_ADD);
    lSet(w, s.lArena);
  }

  // Loop back while --lVecIters != 0
  lGet(w, lVecIters);
  w.i32Const(1);
  w.u8(OP_I32_SUB);
  lTee(w, lVecIters);
  w.u8(OP_BR_IF);
  w.u32(0);

  w.u8(OP_END); // end SIMD loop

  // Commit all induction registers: reg = (reg + lTrips * step) & mask
  for (const ind of plan.inductions) {
    host.emitWriteReg(ind.regIndex, () => {
      host.emitReadReg(ind.regIndex);
      lGet(w, lTrips);
      if (ind.step !== 1) {
        w.i32Const(ind.step | 0);
        w.u8(OP_I32_MUL);
      }
      w.u8(OP_I32_ADD);
      if (ind.mask !== 0xffff_ffff) {
        w.i32Const(ind.mask | 0);
        w.u8(OP_I32_AND);
      }
    });
  }

  // Horizontally reduce vector accumulators into architectural reduction registers
  for (const red of plan.reductions) {
    const accLoc = redVecLocals.get(red.regIndex)!;
    const combineOp = red.op === 'add' ? OP_I32_ADD : red.op === 'or' ? OP_I32_OR : OP_I32_XOR;
    host.emitWriteReg(red.regIndex, () => {
      host.emitReadReg(red.regIndex);
      for (let lane = 0; lane < 4; lane++) {
        lGet(w, accLoc);
        w.simdLaneOp(SIMD_I32X4_EXTRACT_LANE, lane);
        w.u8(combineOp);
      }
    });
  }

  // Multi-core LL/SC peer reservation invalidation for written spaces
  if (layout.cores.length > 1 && storeStreams.length > 0) {
    const writtenSpaces = new Set(storeStreams.map((s) => s.spaceIndex));
    for (const peer of layout.cores) {
      if (peer.index === core.index) continue;
      w.i32Const(0);
      w.i32Load(peer.ccbOffset + CCB_EXCL_VALID_OFF);
      w.u8(OP_IF);
      w.u8(BLOCK_VOID);
      for (const spaceIdx of writtenSpaces) {
        w.i32Const(0);
        w.i32Load(peer.ccbOffset + CCB_EXCL_ADDR_OFF + 4);
        w.i32Const(spaceIdx);
        w.u8(OP_I32_EQ);
        w.u8(OP_IF);
        w.u8(BLOCK_VOID);
        w.i32Const(0);
        w.i32Const(0);
        w.i32Store(peer.ccbOffset + CCB_EXCL_VALID_OFF);
        w.u8(OP_END);
      }
      w.u8(OP_END);
    }
  }

  // Deduct cycles & add instruction count
  lGet(w, host.lCyclesLeft);
  lGet(w, lTrips);
  w.i32Const(loopCycles);
  w.u8(OP_I32_MUL);
  w.u8(OP_I32_SUB);
  lSet(w, host.lCyclesLeft);

  lGet(w, host.lInsnCount);
  lGet(w, lTrips);
  if (block.instructionCount > 1) {
    w.i32Const(block.instructionCount);
    w.u8(OP_I32_MUL);
  }
  w.u8(OP_I32_ADD);
  lSet(w, host.lInsnCount);

  w.u8(OP_END); // end if lTrips >= lanes (exec)
  w.u8(OP_END); // end if lTrips >= lanes (setup)
  w.u8(OP_END); // end if lCyclesLeft >= minCyclesNeeded
}
