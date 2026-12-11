/**
 * Zero-dependency WebAssembly MVP + sign-extension / saturating-truncation encoder.
 * Produces compact binary modules directly from the compiler without external toolchains.
 */

export const VAL_I32 = 0x7f;
export const VAL_I64 = 0x7e;
export const VAL_F32 = 0x7d;
export const VAL_F64 = 0x7c;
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
export const OP_DROP = 0x1a;
export const OP_SELECT = 0x1b;

export const OP_LOCAL_GET = 0x20;
export const OP_LOCAL_SET = 0x21;
export const OP_LOCAL_TEE = 0x22;

export const OP_I32_LOAD = 0x28;
export const OP_I32_LOAD8_U = 0x2d;
export const OP_I32_LOAD16_U = 0x2f;
export const OP_F64_LOAD = 0x2b;
export const OP_I32_STORE = 0x36;
export const OP_I32_STORE8 = 0x3a;
export const OP_I32_STORE16 = 0x3b;
export const OP_F64_STORE = 0x39;

export const OP_I32_CONST = 0x41;
export const OP_I64_CONST = 0x42;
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
export const OP_I64_NE = 0x52;

export const OP_F64_EQ = 0x61;
export const OP_F64_NE = 0x62;
export const OP_F64_LT = 0x63;
export const OP_F64_GT = 0x64;
export const OP_F64_LE = 0x65;
export const OP_F64_GE = 0x66;

export const OP_I32_ADD = 0x6a;
export const OP_I32_SUB = 0x6b;
export const OP_I32_MUL = 0x6c;
export const OP_I32_AND = 0x71;
export const OP_I32_OR = 0x72;
export const OP_I32_XOR = 0x73;
export const OP_I32_SHL = 0x74;
export const OP_I32_SHR_S = 0x75;
export const OP_I32_SHR_U = 0x76;

export const OP_F64_ABS = 0x99;
export const OP_F64_NEG = 0x9a;
export const OP_F64_CEIL = 0x9b;
export const OP_F64_FLOOR = 0x9c;
export const OP_F64_TRUNC = 0x9d;
export const OP_F64_SQRT = 0x9f;
export const OP_F64_ADD = 0xa0;
export const OP_F64_SUB = 0xa1;
export const OP_F64_MUL = 0xa2;
export const OP_F64_DIV = 0xa3;
export const OP_F64_MIN = 0xa4;
export const OP_F64_MAX = 0xa5;

export const OP_I32_WRAP_I64 = 0xa7;
export const OP_I32_TRUNC_F64_S = 0xaa;
export const OP_I32_TRUNC_F64_U = 0xab;
export const OP_F64_CONVERT_I32_S = 0xb7;
export const OP_F64_CONVERT_I32_U = 0xb8;
export const OP_I64_REINTERPRET_F64 = 0xbd;

export const OP_FC_PREFIX = 0xfc;
export const OP_I32_TRUNC_SAT_F64_S = 0x02;
export const OP_I32_TRUNC_SAT_F64_U = 0x03;
export const OP_I64_TRUNC_SAT_F64_S = 0x06;
export const OP_I64_TRUNC_SAT_F64_U = 0x07;

export type ValType = typeof VAL_I32 | typeof VAL_I64 | typeof VAL_F32 | typeof VAL_F64;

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

  f64(value: number): void {
    f64ScratchView.setFloat64(0, value, true);
    this.bytes(f64ScratchBytes);
  }

  i32Const(value: number): void {
    this.u8(OP_I32_CONST);
    this.s32(value | 0);
  }

  i64ConstNegZeroBits(): void {
    this.u8(OP_I64_CONST);
    this.bytes(NEG_ZERO_LEB128);
  }

  f64Const(value: number): void {
    this.u8(OP_F64_CONST);
    this.f64(value);
  }

  memArg(alignLog2: number, offset: number): void {
    this.u32(alignLog2);
    this.u32(offset >>> 0);
  }

  i32Load(offset = 0, alignLog2 = 2): void {
    this.u8(OP_I32_LOAD);
    this.memArg(alignLog2, offset);
  }

  i32Load8U(offset = 0, alignLog2 = 0): void {
    this.u8(OP_I32_LOAD8_U);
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
