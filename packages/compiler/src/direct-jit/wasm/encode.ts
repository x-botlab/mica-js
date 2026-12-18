/**
 * Zero-dependency WebAssembly MVP + sign-extension / saturating-truncation encoder.
 * Produces compact binary modules directly from the compiler without external toolchains.
 */

export const VAL_I32 = 0x7f;
export const VAL_I64 = 0x7e;
export const VAL_F32 = 0x7d;
export const VAL_F64 = 0x7c;
export const VAL_V128 = 0x7b;
export const BLOCK_VOID = 0x40;

export const OP_UNREACHABLE = 0x00;
export const OP_NOP = 0x01;
export const OP_BLOCK = 0x02;
export const OP_LOOP = 0x03;
export const OP_IF = 0x04;
export const OP_ELSE = 0x05;
export const OP_END = 0x0b;
export const OP_BR = 0x0c;
export const OP_BR_IF = 0x0d;
export const OP_BR_TABLE = 0x0e;
export const OP_RETURN = 0x0f;
export const OP_CALL = 0x10;
export const OP_CALL_INDIRECT = 0x11;
export const OP_RETURN_CALL = 0x12;
export const OP_RETURN_CALL_INDIRECT = 0x13;
export const OP_DROP = 0x1a;
export const OP_SELECT = 0x1b;

export const OP_LOCAL_GET = 0x20;
export const OP_LOCAL_SET = 0x21;
export const OP_LOCAL_TEE = 0x22;

export const OP_I32_LOAD = 0x28;
export const OP_I64_LOAD = 0x29;
export const OP_F32_LOAD = 0x2a;
export const OP_F64_LOAD = 0x2b;
export const OP_I32_LOAD8_S = 0x2c;
export const OP_I32_LOAD8_U = 0x2d;
export const OP_I32_LOAD16_S = 0x2e;
export const OP_I32_LOAD16_U = 0x2f;
export const OP_I64_LOAD8_S = 0x30;
export const OP_I64_LOAD8_U = 0x31;
export const OP_I64_LOAD16_S = 0x32;
export const OP_I64_LOAD16_U = 0x33;
export const OP_I64_LOAD32_S = 0x34;
export const OP_I64_LOAD32_U = 0x35;
export const OP_I32_STORE = 0x36;
export const OP_I64_STORE = 0x37;
export const OP_F32_STORE = 0x38;
export const OP_F64_STORE = 0x39;
export const OP_I32_STORE8 = 0x3a;
export const OP_I32_STORE16 = 0x3b;
export const OP_I64_STORE8 = 0x3c;
export const OP_I64_STORE16 = 0x3d;
export const OP_I64_STORE32 = 0x3e;

export const OP_I32_CONST = 0x41;
export const OP_I64_CONST = 0x42;
export const OP_F32_CONST = 0x43;
export const OP_F64_CONST = 0x44;

export const OP_I32_EQZ = 0x45;
export const OP_I32_EQ = 0x46;
export const OP_I32_NE = 0x47;
export const OP_I32_LT_S = 0x48;
export const OP_I32_LT_U = 0x49;
export const OP_I32_GT_S = 0x4a;
export const OP_I32_GT_U = 0x4b;
export const OP_I32_LE_S = 0x4c;
export const OP_I32_LE_U = 0x4d;
export const OP_I32_GE_S = 0x4e;
export const OP_I32_GE_U = 0x4f;
export const OP_I64_EQZ = 0x50;
export const OP_I64_EQ = 0x51;
export const OP_I64_NE = 0x52;
export const OP_I64_LT_S = 0x53;
export const OP_I64_LT_U = 0x54;
export const OP_I64_GT_S = 0x55;
export const OP_I64_GT_U = 0x56;
export const OP_I64_LE_S = 0x57;
export const OP_I64_LE_U = 0x58;
export const OP_I64_GE_S = 0x59;
export const OP_I64_GE_U = 0x5a;

export const OP_F32_EQ = 0x5b;
export const OP_F32_NE = 0x5c;
export const OP_F32_LT = 0x5d;
export const OP_F32_GT = 0x5e;
export const OP_F32_LE = 0x5f;
export const OP_F32_GE = 0x60;

export const OP_F64_EQ = 0x61;
export const OP_F64_NE = 0x62;
export const OP_F64_LT = 0x63;
export const OP_F64_GT = 0x64;
export const OP_F64_LE = 0x65;
export const OP_F64_GE = 0x66;

export const OP_I32_CLZ = 0x67;
export const OP_I32_CTZ = 0x68;
export const OP_I32_POPCNT = 0x69;
export const OP_I32_ADD = 0x6a;
export const OP_I32_SUB = 0x6b;
export const OP_I32_MUL = 0x6c;
export const OP_I32_DIV_S = 0x6d;
export const OP_I32_DIV_U = 0x6e;
export const OP_I32_REM_S = 0x6f;
export const OP_I32_REM_U = 0x70;
export const OP_I32_AND = 0x71;
export const OP_I32_OR = 0x72;
export const OP_I32_XOR = 0x73;
export const OP_I32_SHL = 0x74;
export const OP_I32_SHR_S = 0x75;
export const OP_I32_SHR_U = 0x76;
export const OP_I32_ROTL = 0x77;
export const OP_I32_ROTR = 0x78;

export const OP_I64_CLZ = 0x79;
export const OP_I64_CTZ = 0x7a;
export const OP_I64_POPCNT = 0x7b;
export const OP_I64_ADD = 0x7c;
export const OP_I64_SUB = 0x7d;
export const OP_I64_MUL = 0x7e;
export const OP_I64_DIV_S = 0x7f;
export const OP_I64_DIV_U = 0x80;
export const OP_I64_REM_S = 0x81;
export const OP_I64_REM_U = 0x82;
export const OP_I64_AND = 0x83;
export const OP_I64_OR = 0x84;
export const OP_I64_XOR = 0x85;
export const OP_I64_SHL = 0x86;
export const OP_I64_SHR_S = 0x87;
export const OP_I64_SHR_U = 0x88;
export const OP_I64_ROTL = 0x89;
export const OP_I64_ROTR = 0x8a;

export const OP_F32_ABS = 0x8b;
export const OP_F32_NEG = 0x8c;
export const OP_F32_CEIL = 0x8d;
export const OP_F32_FLOOR = 0x8e;
export const OP_F32_TRUNC = 0x8f;
export const OP_F32_NEAREST = 0x90;
export const OP_F32_SQRT = 0x91;
export const OP_F32_ADD = 0x92;
export const OP_F32_SUB = 0x93;
export const OP_F32_MUL = 0x94;
export const OP_F32_DIV = 0x95;
export const OP_F32_MIN = 0x96;
export const OP_F32_MAX = 0x97;
export const OP_F32_COPYSIGN = 0x98;

export const OP_F64_ABS = 0x99;
export const OP_F64_NEG = 0x9a;
export const OP_F64_CEIL = 0x9b;
export const OP_F64_FLOOR = 0x9c;
export const OP_F64_TRUNC = 0x9d;
export const OP_F64_NEAREST = 0x9e;
export const OP_F64_SQRT = 0x9f;
export const OP_F64_ADD = 0xa0;
export const OP_F64_SUB = 0xa1;
export const OP_F64_MUL = 0xa2;
export const OP_F64_DIV = 0xa3;
export const OP_F64_MIN = 0xa4;
export const OP_F64_MAX = 0xa5;
export const OP_F64_COPYSIGN = 0xa6;

export const OP_I32_WRAP_I64 = 0xa7;
export const OP_I32_TRUNC_F32_S = 0xa8;
export const OP_I32_TRUNC_F32_U = 0xa9;
export const OP_I32_TRUNC_F64_S = 0xaa;
export const OP_I32_TRUNC_F64_U = 0xab;
export const OP_I64_EXTEND_I32_S = 0xac;
export const OP_I64_EXTEND_I32_U = 0xad;
export const OP_I64_TRUNC_F32_S = 0xae;
export const OP_I64_TRUNC_F32_U = 0xaf;
export const OP_I64_TRUNC_F64_S = 0xb0;
export const OP_I64_TRUNC_F64_U = 0xb1;
export const OP_F32_CONVERT_I32_S = 0xb2;
export const OP_F32_CONVERT_I32_U = 0xb3;
export const OP_F32_CONVERT_I64_S = 0xb4;
export const OP_F32_CONVERT_I64_U = 0xb5;
export const OP_F32_DEMOTE_F64 = 0xb6;
export const OP_F64_CONVERT_I32_S = 0xb7;
export const OP_F64_CONVERT_I32_U = 0xb8;
export const OP_F64_CONVERT_I64_S = 0xb9;
export const OP_F64_CONVERT_I64_U = 0xba;
export const OP_F64_PROMOTE_F32 = 0xbb;
export const OP_I32_REINTERPRET_F32 = 0xbc;
export const OP_I64_REINTERPRET_F64 = 0xbd;
export const OP_F32_REINTERPRET_I32 = 0xbe;
export const OP_F64_REINTERPRET_I64 = 0xbf;
export const OP_I32_EXTEND8_S = 0xc0;
export const OP_I32_EXTEND16_S = 0xc1;
export const OP_I64_EXTEND8_S = 0xc2;
export const OP_I64_EXTEND16_S = 0xc3;
export const OP_I64_EXTEND32_S = 0xc4;

export const OP_FC_PREFIX = 0xfc;
export const OP_I32_TRUNC_SAT_F32_S = 0x00;
export const OP_I32_TRUNC_SAT_F32_U = 0x01;
export const OP_I32_TRUNC_SAT_F64_S = 0x02;
export const OP_I32_TRUNC_SAT_F64_U = 0x03;
export const OP_I64_TRUNC_SAT_F32_S = 0x04;
export const OP_I64_TRUNC_SAT_F32_U = 0x05;
export const OP_I64_TRUNC_SAT_F64_S = 0x06;
export const OP_I64_TRUNC_SAT_F64_U = 0x07;
export const OP_MEMORY_COPY = 0x0a;
export const OP_MEMORY_FILL = 0x0b;

// WebAssembly 128-bit SIMD (0xfd prefix + unsigned LEB128 sub-opcode)
export const OP_FD_PREFIX = 0xfd;
export const SIMD_V128_LOAD = 0x00;
export const SIMD_V128_LOAD8X8_S = 0x01;
export const SIMD_V128_LOAD8X8_U = 0x02;
export const SIMD_V128_LOAD16X4_S = 0x03;
export const SIMD_V128_LOAD16X4_U = 0x04;
export const SIMD_V128_LOAD32X2_S = 0x05;
export const SIMD_V128_LOAD32X2_U = 0x06;
export const SIMD_V128_STORE = 0x0b;
export const SIMD_V128_CONST = 0x0c;
export const SIMD_I8X16_SHUFFLE = 0x0d;
export const SIMD_I8X16_SPLAT = 0x0f;
export const SIMD_I16X8_SPLAT = 0x10;
export const SIMD_I32X4_SPLAT = 0x11;
export const SIMD_I32X4_EXTRACT_LANE = 0x1b;
export const SIMD_I64X2_EXTRACT_LANE = 0x1d;
export const SIMD_I8X16_EQ = 0x23;
export const SIMD_I8X16_NE = 0x24;
export const SIMD_I8X16_LT_S = 0x25;
export const SIMD_I8X16_LT_U = 0x26;
export const SIMD_I8X16_GT_S = 0x27;
export const SIMD_I8X16_GT_U = 0x28;
export const SIMD_I8X16_LE_S = 0x29;
export const SIMD_I8X16_LE_U = 0x2a;
export const SIMD_I8X16_GE_S = 0x2b;
export const SIMD_I8X16_GE_U = 0x2c;
export const SIMD_I16X8_EQ = 0x2d;
export const SIMD_I16X8_NE = 0x2e;
export const SIMD_I16X8_LT_S = 0x2f;
export const SIMD_I16X8_LT_U = 0x30;
export const SIMD_I16X8_GT_S = 0x31;
export const SIMD_I16X8_GT_U = 0x32;
export const SIMD_I16X8_LE_S = 0x33;
export const SIMD_I16X8_LE_U = 0x34;
export const SIMD_I16X8_GE_S = 0x35;
export const SIMD_I16X8_GE_U = 0x36;
export const SIMD_I32X4_EQ = 0x37;
export const SIMD_I32X4_NE = 0x38;
export const SIMD_I32X4_LT_S = 0x39;
export const SIMD_I32X4_LT_U = 0x3a;
export const SIMD_I32X4_GT_S = 0x3b;
export const SIMD_I32X4_GT_U = 0x3c;
export const SIMD_I32X4_LE_S = 0x3d;
export const SIMD_I32X4_LE_U = 0x3e;
export const SIMD_I32X4_GE_S = 0x3f;
export const SIMD_I32X4_GE_U = 0x40;
export const SIMD_V128_NOT = 0x4d;
export const SIMD_V128_AND = 0x4e;
export const SIMD_V128_ANDNOT = 0x4f;
export const SIMD_V128_OR = 0x50;
export const SIMD_V128_XOR = 0x51;
export const SIMD_V128_BITSELECT = 0x52;
export const SIMD_V128_LOAD32_ZERO = 0x5c;
export const SIMD_V128_LOAD64_ZERO = 0x5d;
export const SIMD_I8X16_NEG = 0x61;
export const SIMD_I8X16_NARROW_I16X8_S = 0x65;
export const SIMD_I8X16_NARROW_I16X8_U = 0x66;
export const SIMD_I8X16_SHL = 0x6b;
export const SIMD_I8X16_SHR_S = 0x6c;
export const SIMD_I8X16_SHR_U = 0x6d;
export const SIMD_I8X16_ADD = 0x6e;
export const SIMD_I8X16_SUB = 0x71;
export const SIMD_I8X16_MIN_S = 0x76;
export const SIMD_I8X16_MIN_U = 0x77;
export const SIMD_I8X16_MAX_S = 0x78;
export const SIMD_I8X16_MAX_U = 0x79;
export const SIMD_I16X8_EXTADD_PAIRWISE_I8X16_S = 0x7c;
export const SIMD_I16X8_EXTADD_PAIRWISE_I8X16_U = 0x7d;
export const SIMD_I32X4_EXTADD_PAIRWISE_I16X8_S = 0x7e;
export const SIMD_I32X4_EXTADD_PAIRWISE_I16X8_U = 0x7f;
export const SIMD_I16X8_NEG = 0x81;
export const SIMD_I16X8_NARROW_I32X4_S = 0x85;
export const SIMD_I16X8_NARROW_I32X4_U = 0x86;
export const SIMD_I16X8_EXTEND_LOW_I8X16_S = 0x87;
export const SIMD_I16X8_EXTEND_HIGH_I8X16_S = 0x88;
export const SIMD_I16X8_EXTEND_LOW_I8X16_U = 0x89;
export const SIMD_I16X8_EXTEND_HIGH_I8X16_U = 0x8a;
export const SIMD_I16X8_SHL = 0x8b;
export const SIMD_I16X8_SHR_S = 0x8c;
export const SIMD_I16X8_SHR_U = 0x8d;
export const SIMD_I16X8_ADD = 0x8e;
export const SIMD_I16X8_SUB = 0x91;
export const SIMD_I16X8_MUL = 0x95;
export const SIMD_I16X8_MIN_S = 0x96;
export const SIMD_I16X8_MIN_U = 0x97;
export const SIMD_I16X8_MAX_S = 0x98;
export const SIMD_I16X8_MAX_U = 0x99;
export const SIMD_I32X4_NEG = 0xa1;
export const SIMD_I32X4_EXTEND_LOW_I16X8_S = 0xa7;
export const SIMD_I32X4_EXTEND_HIGH_I16X8_S = 0xa8;
export const SIMD_I32X4_EXTEND_LOW_I16X8_U = 0xa9;
export const SIMD_I32X4_EXTEND_HIGH_I16X8_U = 0xaa;
export const SIMD_I32X4_SHL = 0xab;
export const SIMD_I32X4_SHR_S = 0xac;
export const SIMD_I32X4_SHR_U = 0xad;
export const SIMD_I32X4_ADD = 0xae;
export const SIMD_I32X4_SUB = 0xb1;
export const SIMD_I32X4_MUL = 0xb5;
export const SIMD_I32X4_MIN_S = 0xb6;
export const SIMD_I32X4_MIN_U = 0xb7;
export const SIMD_I32X4_MAX_S = 0xb8;
export const SIMD_I32X4_MAX_U = 0xb9;
export const SIMD_I32X4_DOT_I16X8_S = 0xba;

export type ValType =
  typeof VAL_I32 | typeof VAL_I64 | typeof VAL_F32 | typeof VAL_F64 | typeof VAL_V128;

const f64ScratchBuf = new ArrayBuffer(8);
const f64ScratchView = new DataView(f64ScratchBuf);
const f64ScratchBytes = new Uint8Array(f64ScratchBuf);
const NEG_ZERO_LEB128 = new Uint8Array([
  0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x7f,
]);

/** Growable byte buffer with fast LEB128 and IEEE-754 f64 encoding. */
export class ByteWriter {
  private buf: Uint8Array;
  private len = 0;

  constructor(initialCapacity = 512) {
    this.buf = new Uint8Array(initialCapacity);
  }

  get length(): number {
    return this.len;
  }

  private ensure(extra: number): void {
    const needed = this.len + extra;
    if (needed <= this.buf.length) return;
    let nextCap = this.buf.length;
    while (nextCap < needed) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  u8(byte: number): void {
    this.ensure(1);
    this.buf[this.len++] = byte & 0xff;
  }

  bytes(src: Uint8Array): void {
    this.ensure(src.length);
    this.buf.set(src, this.len);
    this.len += src.length;
  }

  u32(value: number): void {
    let v = value >>> 0;
    this.ensure(5);
    while (true) {
      const byte = v & 0x7f;
      v >>>= 7;
      if (v === 0) {
        this.buf[this.len++] = byte;
        return;
      }
      this.buf[this.len++] = byte | 0x80;
    }
  }

  s32(value: number): void {
    let v = value | 0;
    this.ensure(5);
    while (true) {
      const byte = v & 0x7f;
      v >>= 7;
      const done = (v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0);
      if (done) {
        this.buf[this.len++] = byte;
        return;
      }
      this.buf[this.len++] = byte | 0x80;
    }
  }

  s64(value: bigint): void {
    let v = BigInt.asIntN(64, value);
    this.ensure(10);
    while (true) {
      const byte = Number(v & 0x7fn);
      v >>= 7n;
      const done = (v === 0n && (byte & 0x40) === 0) || (v === -1n && (byte & 0x40) !== 0);
      if (done) {
        this.buf[this.len++] = byte;
        return;
      }
      this.buf[this.len++] = byte | 0x80;
    }
  }

  f32(value: number): void {
    f64ScratchView.setFloat32(0, value, true);
    this.bytes(f64ScratchBytes.subarray(0, 4));
  }

  f64(value: number): void {
    f64ScratchView.setFloat64(0, value, true);
    this.bytes(f64ScratchBytes);
  }

  i32Const(value: number): void {
    this.u8(OP_I32_CONST);
    this.s32(value | 0);
  }

  i64Const(value: bigint): void {
    this.u8(OP_I64_CONST);
    this.s64(value);
  }

  i64ConstNegZeroBits(): void {
    this.u8(OP_I64_CONST);
    this.bytes(NEG_ZERO_LEB128);
  }

  f32Const(value: number): void {
    this.u8(OP_F32_CONST);
    this.f32(value);
  }

  f64Const(value: number): void {
    this.u8(OP_F64_CONST);
    this.f64(value);
  }

  brTable(targets: readonly number[], defaultTarget: number): void {
    this.u8(OP_BR_TABLE);
    this.u32(targets.length);
    for (const target of targets) this.u32(target);
    this.u32(defaultTarget);
  }

  memoryFill(): void {
    this.u8(OP_FC_PREFIX);
    this.u32(OP_MEMORY_FILL);
    this.u32(0);
  }

  memoryCopy(): void {
    this.u8(OP_FC_PREFIX);
    this.u32(OP_MEMORY_COPY);
    this.u32(0);
    this.u32(0);
  }

  callIndirect(typeIndex: number, tableIndex = 0): void {
    this.u8(OP_CALL_INDIRECT);
    this.u32(typeIndex);
    this.u32(tableIndex);
  }

  returnCall(funcIndex: number): void {
    this.u8(OP_RETURN_CALL);
    this.u32(funcIndex);
  }

  returnCallIndirect(typeIndex: number, tableIndex = 0): void {
    this.u8(OP_RETURN_CALL_INDIRECT);
    this.u32(typeIndex);
    this.u32(tableIndex);
  }

  simdOp(subcode: number): void {
    this.u8(OP_FD_PREFIX);
    this.u32(subcode);
  }

  simdLoad(subcode: number, offset = 0, alignLog2 = 0): void {
    this.u8(OP_FD_PREFIX);
    this.u32(subcode);
    this.memArg(alignLog2, offset);
  }

  simdStore(offset = 0, alignLog2 = 0): void {
    this.u8(OP_FD_PREFIX);
    this.u32(SIMD_V128_STORE);
    this.memArg(alignLog2, offset);
  }

  simdLaneOp(subcode: number, lane: number): void {
    this.u8(OP_FD_PREFIX);
    this.u32(subcode);
    this.u8(lane & 0xff);
  }

  memArg(alignLog2: number, offset: number): void {
    this.u32(alignLog2);
    this.u32(offset >>> 0);
  }

  i32Load(offset = 0, alignLog2 = 2): void {
    this.u8(OP_I32_LOAD);
    this.memArg(alignLog2, offset);
  }

  i64Load(offset = 0, alignLog2 = 3): void {
    this.u8(OP_I64_LOAD);
    this.memArg(alignLog2, offset);
  }

  f32Load(offset = 0, alignLog2 = 2): void {
    this.u8(OP_F32_LOAD);
    this.memArg(alignLog2, offset);
  }

  i32Load8S(offset = 0, alignLog2 = 0): void {
    this.u8(OP_I32_LOAD8_S);
    this.memArg(alignLog2, offset);
  }

  i32Load8U(offset = 0, alignLog2 = 0): void {
    this.u8(OP_I32_LOAD8_U);
    this.memArg(alignLog2, offset);
  }

  i32Load16S(offset = 0, alignLog2 = 0): void {
    this.u8(OP_I32_LOAD16_S);
    this.memArg(alignLog2, offset);
  }

  i32Load16U(offset = 0, alignLog2 = 0): void {
    this.u8(OP_I32_LOAD16_U);
    this.memArg(alignLog2, offset);
  }

  i32Store(offset = 0, alignLog2 = 2): void {
    this.u8(OP_I32_STORE);
    this.memArg(alignLog2, offset);
  }

  i64Store(offset = 0, alignLog2 = 3): void {
    this.u8(OP_I64_STORE);
    this.memArg(alignLog2, offset);
  }

  f32Store(offset = 0, alignLog2 = 2): void {
    this.u8(OP_F32_STORE);
    this.memArg(alignLog2, offset);
  }

  i32Store8(offset = 0, alignLog2 = 0): void {
    this.u8(OP_I32_STORE8);
    this.memArg(alignLog2, offset);
  }

  i32Store16(offset = 0, alignLog2 = 0): void {
    this.u8(OP_I32_STORE16);
    this.memArg(alignLog2, offset);
  }

  f64Load(offset = 0, alignLog2 = 3): void {
    this.u8(OP_F64_LOAD);
    this.memArg(alignLog2, offset);
  }

  f64Store(offset = 0, alignLog2 = 3): void {
    this.u8(OP_F64_STORE);
    this.memArg(alignLog2, offset);
  }

  name(text: string): void {
    this.u32(text.length);
    this.ensure(text.length);
    for (let i = 0; i < text.length; i++) {
      this.buf[this.len++] = text.charCodeAt(i) & 0x7f;
    }
  }

  section(id: number, body: ByteWriter): void {
    if (body.len === 0) return;
    this.u8(id);
    this.u32(body.len);
    this.bytes(body.toUint8Array());
  }

  toUint8Array(): Uint8Array {
    return this.buf.subarray(0, this.len);
  }
}

export interface FuncTypeSpec {
  readonly params: readonly ValType[];
  readonly results: readonly ValType[];
}

interface DefinedFunc {
  readonly typeIndex: number;
  readonly locals: readonly ValType[];
  readonly body: ByteWriter;
}

type ImportEntry =
  | {
      readonly kind: 0x00;
      readonly module: string;
      readonly name: string;
      readonly typeIndex: number;
    }
  | {
      readonly kind: 0x01;
      readonly module: string;
      readonly name: string;
      readonly minElements: number;
    }
  | {
      readonly kind: 0x02;
      readonly module: string;
      readonly name: string;
      readonly minPages: number;
    };

interface ExportEntry {
  readonly name: string;
  readonly kind: 0x00 | 0x02;
  readonly index: number;
}

/** Assembles WebAssembly MVP binary sections cleanly. */
export class WasmModuleBuilder {
  private readonly types: FuncTypeSpec[] = [];
  private readonly typeKeys = new Map<string, number>();
  private readonly imports: ImportEntry[] = [];
  private funcImportCount = 0;
  private hasImportedMemory = false;
  private readonly functions: DefinedFunc[] = [];
  private readonly exports: ExportEntry[] = [];
  private memoryMinPages = 1;

  addType(params: readonly ValType[], results: readonly ValType[]): number {
    const key = `${params.join(',')}->${results.join(',')}`;
    const existing = this.typeKeys.get(key);
    if (existing !== undefined) return existing;
    const index = this.types.length;
    this.types.push({ params, results });
    this.typeKeys.set(key, index);
    return index;
  }

  addImport(
    module: string,
    name: string,
    params: readonly ValType[],
    results: readonly ValType[],
  ): number {
    const index = this.funcImportCount++;
    this.imports.push({ kind: 0x00, module, name, typeIndex: this.addType(params, results) });
    return index;
  }

  importMemory(module: string, name: string, minPages: number): void {
    this.hasImportedMemory = true;
    this.imports.push({ kind: 0x02, module, name, minPages: Math.max(1, minPages) });
  }

  importTable(module: string, name: string, minElements: number): void {
    this.imports.push({ kind: 0x01, module, name, minElements: Math.max(0, minElements) });
  }

  reserveFunctionIndex(): number {
    return this.funcImportCount + this.functions.length;
  }

  addFunction(
    params: readonly ValType[],
    results: readonly ValType[],
    locals: readonly ValType[],
    body: ByteWriter,
  ): number {
    const index = this.funcImportCount + this.functions.length;
    this.functions.push({
      typeIndex: this.addType(params, results),
      locals,
      body,
    });
    return index;
  }

  setMemoryPages(minPages: number): void {
    this.memoryMinPages = Math.max(1, minPages);
  }

  exportMemory(name: string): void {
    this.exports.push({ name, kind: 0x02, index: 0 });
  }

  exportFunction(name: string, funcIndex: number): void {
    this.exports.push({ name, kind: 0x00, index: funcIndex });
  }

  finish(): Uint8Array {
    const out = new ByteWriter(2048);
    // Magic + Version
    out.u8(0x00);
    out.u8(0x61);
    out.u8(0x73);
    out.u8(0x6d);
    out.u8(0x01);
    out.u8(0x00);
    out.u8(0x00);
    out.u8(0x00);

    // 1: Type section
    if (this.types.length > 0) {
      const sec = new ByteWriter();
      sec.u32(this.types.length);
      for (const spec of this.types) {
        sec.u8(0x60);
        sec.u32(spec.params.length);
        for (const p of spec.params) sec.u8(p);
        sec.u32(spec.results.length);
        for (const r of spec.results) sec.u8(r);
      }
      out.section(1, sec);
    }

    // 2: Import section
    if (this.imports.length > 0) {
      const sec = new ByteWriter();
      sec.u32(this.imports.length);
      for (const imp of this.imports) {
        sec.name(imp.module);
        sec.name(imp.name);
        sec.u8(imp.kind);
        if (imp.kind === 0x00) {
          sec.u32(imp.typeIndex);
        } else if (imp.kind === 0x01) {
          sec.u8(0x70); // funcref
          sec.u8(0x00); // min only
          sec.u32(imp.minElements);
        } else {
          sec.u8(0x00); // min only
          sec.u32(imp.minPages);
        }
      }
      out.section(2, sec);
    }

    // 3: Function section
    if (this.functions.length > 0) {
      const sec = new ByteWriter();
      sec.u32(this.functions.length);
      for (const fn of this.functions) sec.u32(fn.typeIndex);
      out.section(3, sec);
    }

    // 5: Memory section (omitted when importing shared session memory)
    if (!this.hasImportedMemory) {
      const sec = new ByteWriter();
      sec.u32(1);
      sec.u8(0x00);
      sec.u32(this.memoryMinPages);
      out.section(5, sec);
    }

    // 7: Export section
    if (this.exports.length > 0) {
      const sec = new ByteWriter();
      sec.u32(this.exports.length);
      for (const exp of this.exports) {
        sec.name(exp.name);
        sec.u8(exp.kind);
        sec.u32(exp.index);
      }
      out.section(7, sec);
    }

    // 10: Code section
    if (this.functions.length > 0) {
      const sec = new ByteWriter();
      sec.u32(this.functions.length);
      for (const fn of this.functions) {
        const bodySec = new ByteWriter(fn.body.length + 32);
        // RLE-compressed locals
        const runs: [number, ValType][] = [];
        for (const t of fn.locals) {
          const prev = runs[runs.length - 1];
          if (prev !== undefined && prev[1] === t) prev[0]++;
          else runs.push([1, t]);
        }
        bodySec.u32(runs.length);
        for (const [count, t] of runs) {
          bodySec.u32(count);
          bodySec.u8(t);
        }
        bodySec.bytes(fn.body.toUint8Array());
        bodySec.u8(OP_END);
        sec.u32(bodySec.length);
        sec.bytes(bodySec.toUint8Array());
      }
      out.section(10, sec);
    }

    return new Uint8Array(out.toUint8Array());
  }
}
