/**
 * Flat Int32Array SSA opcode definitions for CpuIR.
 * Fixed stride = 5 int32 words per operation: [op, r, a, b, c].
 */

export const IR_STRIDE = 5;

export const VAL_KIND_I32 = 0;
export const VAL_KIND_I64 = 1;
export const VAL_KIND_F32 = 2;
export const VAL_KIND_F64 = 3;

export const enum CpuOp {
  NOP = 0,
  INSN_MARK = 1, // r=pc, a=size, b=cycles, c=cycleOffset

  CONST_I32 = 2, // r=valId, a=imm32
  CONST_I64 = 3, // r=valId, a=lo32, b=hi32
  CONST_F32 = 4, // r=valId, a=bits32
  CONST_F64 = 5, // r=valId, a=f64PoolIdx

  READ_REG = 6, // r=valId, a=regIdx
  WRITE_REG = 7, // r=regIdx, a=valId
  READ_FLAG = 8, // r=valId, a=flagIdx
  WRITE_FLAG = 9, // r=flagIdx, a=valId

  // i32 binary
  ADD_I32 = 10,
  SUB_I32 = 11,
  MUL_I32 = 12,
  SDIV_I32 = 13,
  UDIV_I32 = 14,
  SREM_I32 = 15,
  UREM_I32 = 16,
  IMULH_I32 = 17,
  UMULH_I32 = 18,
  AND_I32 = 19,
  OR_I32 = 20,
  XOR_I32 = 21,
  SHL_I32 = 22,
  SHRU_I32 = 23,
  SHRS_I32 = 24,
  ROTL_I32 = 25,
  ROTR_I32 = 26,

  // i32 unary
  CLZ_I32 = 27,
  CTZ_I32 = 28,
  POPCNT_I32 = 29,
  ZEXT8_I32 = 30,
  ZEXT16_I32 = 31,
  SEXT8_I32 = 32,
  SEXT16_I32 = 33,
  EQZ_I32 = 34,
  PARITY8 = 35,

  // i32 carry / overflow (a, b, c=cin/bin or -1)
  UADD_CARRY_I32 = 36,
  SADD_OVF_I32 = 37,
  USUB_BORROW_I32 = 38,
  SSUB_OVF_I32 = 39,

  // i32 cmp
  EQ_I32 = 40,
  NE_I32 = 41,
  LTS_I32 = 42,
  LTU_I32 = 43,
  GTS_I32 = 44,
  GTU_I32 = 45,
  LES_I32 = 46,
  LEU_I32 = 47,
  GES_I32 = 48,
  GEU_I32 = 49,

  // i64 binary / unary / cmp
  ADD_I64 = 50,
  SUB_I64 = 51,
  MUL_I64 = 52,
  SDIV_I64 = 53,
  UDIV_I64 = 54,
  SREM_I64 = 55,
  UREM_I64 = 56,
  AND_I64 = 57,
  OR_I64 = 58,
  XOR_I64 = 59,
  SHL_I64 = 60,
  SHRU_I64 = 61,
  SHRS_I64 = 62,
  ROTL_I64 = 63,
  ROTR_I64 = 64,
  CLZ_I64 = 65,
  CTZ_I64 = 66,
  POPCNT_I64 = 67,
  EQZ_I64 = 68,
  EQ_I64 = 69,
  NE_I64 = 70,
  LTS_I64 = 71,
  LTU_I64 = 72,
  GTS_I64 = 73,
  GTU_I64 = 74,
  LES_I64 = 75,
  LEU_I64 = 76,
  GES_I64 = 77,
  GEU_I64 = 78,

  // f32
  ADD_F32 = 80,
  SUB_F32 = 81,
  MUL_F32 = 82,
  DIV_F32 = 83,
  FMA_F32 = 84,
  SQRT_F32 = 85,
  ABS_F32 = 86,
  NEG_F32 = 87,
  MIN_F32 = 88,
  MAX_F32 = 89,
  FLOOR_F32 = 90,
  CEIL_F32 = 91,
  TRUNC_F32 = 92,
  NEAREST_F32 = 93,
  EQ_F32 = 94,
  NE_F32 = 95,
  LT_F32 = 96,
  GT_F32 = 97,
  LE_F32 = 98,
  GE_F32 = 99,

  // f64
  ADD_F64 = 100,
  SUB_F64 = 101,
  MUL_F64 = 102,
  DIV_F64 = 103,
  FMA_F64 = 104,
  SQRT_F64 = 105,
  ABS_F64 = 106,
  NEG_F64 = 107,
  MIN_F64 = 108,
  MAX_F64 = 109,
  FLOOR_F64 = 110,
  CEIL_F64 = 111,
  TRUNC_F64 = 112,
  NEAREST_F64 = 113,
  EQ_F64 = 114,
  NE_F64 = 115,
  LT_F64 = 116,
  GT_F64 = 117,
  LE_F64 = 118,
  GE_F64 = 119,

  // conversions
  WRAP_I64_TO_I32 = 120,
  EXTEND_I32S_TO_I64 = 121,
  EXTEND_I32U_TO_I64 = 122,
  PROMOTE_F32_TO_F64 = 123,
  DEMOTE_F64_TO_F32 = 124,
  TRUNC_F32_TO_I32S = 125,
  TRUNC_F32_TO_I32U = 126,
  TRUNC_F64_TO_I32S = 127,
  TRUNC_F64_TO_I32U = 128,
  TRUNC_F32_TO_I64S = 129,
  TRUNC_F32_TO_I64U = 130,
  TRUNC_F64_TO_I64S = 131,
  TRUNC_F64_TO_I64U = 132,
  CONVERT_I32S_TO_F32 = 133,
  CONVERT_I32U_TO_F32 = 134,
  CONVERT_I32S_TO_F64 = 135,
  CONVERT_I32U_TO_F64 = 136,
  CONVERT_I64S_TO_F32 = 137,
  CONVERT_I64U_TO_F32 = 138,
  CONVERT_I64S_TO_F64 = 139,
  CONVERT_I64U_TO_F64 = 140,
  BITCAST_I32_TO_F32 = 141,
  BITCAST_F32_TO_I32 = 142,
  BITCAST_I64_TO_F64 = 143,
  BITCAST_F64_TO_I64 = 144,

  // select & structured control
  SELECT = 145, // r=valId, a=condId, b=trueId, c=falseId
  IF = 146, // a=condId, b=elseOrEndOpIdx, c=endOpIdx
  ELSE = 147, // b=endOpIdx
  END_IF = 148,

  // memory & atomics
  LOAD = 150, // r=valId, a=addrId, b=spaceIdx, c=memFlags
  STORE = 151, // r=spaceIdx, a=addrId, b=valId, c=memFlags
  LOAD_LINK = 152, // r=valId, a=addrId, b=spaceIdx, c=memFlags
  STORE_COND = 153, // r=valId, a=addrId, b=valId, c=(spaceIdx<<8)|memFlags
  ATOMIC_CMPSWAP = 154, // r=valId, a=addrId, b=expectedId, c=auxIdx(pool) or packed
  MEM_COPY = 155, // r=(dstSpaceIdx<<8)|srcSpaceIdx, a=dstAddrId, b=srcAddrId, c=lenBytesId

  // pins & time
  READ_PIN = 160, // r=valId, a=pinIdx
  WRITE_PIN = 161, // r=pinIdx, a=levelId, b=f64PoolIdx(resistance)
  NOW_PS = 162, // r=valId, a=cycleOffset

  // terminators
  FALLTHROUGH = 170, // a=nextPc
  BRANCH = 171, // a=targetPc
  COND_BRANCH = 172, // a=condId, b=truePc, c=falsePc
  JUMP = 173, // a=targetPcId
  SLEEP = 174, // a=resumePc (or -1 to keep current)
  HALT = 175, // a=haltPc (or -1 to keep current)
  TRAP = 176, // a=trapId, b=arg0Id(-1), c=arg1Id(-1)

  // value copy (produced by constant/copy folding)
  COPY = 177, // r=valId, a=srcValId

  // closed-form loop fold (inserted by optimizer at block entry)
  LOOP_FOLD_SPIN = 180, // a=loopCycles
  LOOP_FOLD_AFFINE = 181, // a=regIdx, b=f64PoolIdx(step), c=f64PoolIdx(loopCycles, limit, mask)
  LOOP_FOLD_MEMFILL = 182, // a=ptrRegIdx, b=cntRegIdx, c=aux
}

export function packMemFlags(width: 1 | 2 | 4 | 8, signed: boolean, bigEndian: boolean): number {
  const wCode = width === 1 ? 0 : width === 2 ? 1 : width === 4 ? 2 : 3;
  return wCode | (signed ? 4 : 0) | (bigEndian ? 8 : 0);
}

export function unpackMemWidth(flags: number): 1 | 2 | 4 | 8 {
  const c = flags & 3;
  return c === 0 ? 1 : c === 1 ? 2 : c === 2 ? 4 : 8;
}

export function unpackMemSigned(flags: number): boolean {
  return (flags & 4) !== 0;
}

export function unpackMemBigEndian(flags: number): boolean {
  return (flags & 8) !== 0;
}
