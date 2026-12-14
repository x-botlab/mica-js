/**
 * Self-contained RFC 8949 CBOR codec with RFC 8746 little-endian TypedArray tags.
 *
 * Supported tags:
 * - 64: Uint8Array (also decoded directly from major type 2 byte strings)
 * - 68: Uint8ClampedArray
 * - 69: Uint16Array (LE)
 * - 70: Uint32Array (LE)
 * - 72: Int8Array
 * - 77: Int16Array (LE)
 * - 78: Int32Array (LE)
 * - 85: Float32Array (LE)
 * - 86: Float64Array (LE)
 */

const TAG_UINT8_ARRAY = 64;
const TAG_UINT8_CLAMPED_ARRAY = 68;
const TAG_UINT16_ARRAY_LE = 69;
const TAG_UINT32_ARRAY_LE = 70;
const TAG_INT8_ARRAY = 72;
const TAG_INT16_ARRAY_LE = 77;
const TAG_INT32_ARRAY_LE = 78;
const TAG_FLOAT32_ARRAY_LE = 85;
const TAG_FLOAT64_ARRAY_LE = 86;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

class ByteWriter {
  private buf = new Uint8Array(256);
  private view = new DataView(this.buf.buffer);
  private len = 0;

  private ensure(extra: number): void {
    const needed = this.len + extra;
    if (needed <= this.buf.byteLength) return;
    let nextCap = this.buf.byteLength * 2;
    while (nextCap < needed) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
    this.view = new DataView(this.buf.buffer);
  }

  writeU8(v: number): void {
    this.ensure(1);
    this.buf[this.len++] = v;
  }

  writeU16(v: number): void {
    this.ensure(2);
    this.view.setUint16(this.len, v, false);
    this.len += 2;
  }

  writeU32(v: number): void {
    this.ensure(4);
    this.view.setUint32(this.len, v, false);
    this.len += 4;
  }

  writeU64(v: bigint): void {
    this.ensure(8);
    this.view.setBigUint64(this.len, v, false);
    this.len += 8;
  }

  writeF64(v: number): void {
    this.ensure(8);
    this.view.setFloat64(this.len, v, false);
    this.len += 8;
  }

  writeBytes(bytes: Uint8Array): void {
    this.ensure(bytes.byteLength);
    this.buf.set(bytes, this.len);
    this.len += bytes.byteLength;
  }

  writeTypeAndLength(major: number, n: number): void {
    const base = major << 5;
    if (n < 24) {
      this.writeU8(base | n);
    } else if (n < 0x100) {
      this.writeU8(base | 24);
      this.writeU8(n);
    } else if (n < 0x10000) {
      this.writeU8(base | 25);
      this.writeU16(n);
    } else if (n < 0x100000000) {
      this.writeU8(base | 26);
      this.writeU32(n);
    } else {
      this.writeU8(base | 27);
      this.writeU64(BigInt(n));
    }
  }

  writeTypeAndBigInt(major: number, n: bigint): void {
    const base = major << 5;
    if (n < 24n) {
      this.writeU8(base | Number(n));
    } else if (n < 0x100n) {
      this.writeU8(base | 24);
      this.writeU8(Number(n));
    } else if (n < 0x10000n) {
      this.writeU8(base | 25);
      this.writeU16(Number(n));
    } else if (n < 0x100000000n) {
      this.writeU8(base | 26);
      this.writeU32(Number(n));
    } else if (n <= 0xffffffffffffffffn) {
      this.writeU8(base | 27);
      this.writeU64(n);
    } else {
      throw new RangeError(`CBOR integer out of 64-bit range: ${n.toString()}`);
    }
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

function encodeTypedArray(writer: ByteWriter, tag: number, view: ArrayBufferView): void {
  writer.writeTypeAndLength(6, tag);
  const raw = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  writer.writeTypeAndLength(2, raw.byteLength);
  writer.writeBytes(raw);
}

function encodeValue(writer: ByteWriter, value: unknown): void {
  if (value === null) {
    writer.writeU8(0xf6);
    return;
  }
  if (value === undefined) {
    writer.writeU8(0xf7);
    return;
  }
  if (typeof value === 'boolean') {
    writer.writeU8(value ? 0xf5 : 0xf4);
    return;
  }
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value) && !Object.is(value, -0)) {
      if (value >= 0) {
        writer.writeTypeAndLength(0, value);
      } else {
        writer.writeTypeAndLength(1, -1 - value);
      }
    } else {
      writer.writeU8(0xfb);
      writer.writeF64(value);
    }
    return;
  }
  if (typeof value === 'bigint') {
    if (value >= 0n) {
      writer.writeTypeAndBigInt(0, value);
    } else {
      writer.writeTypeAndBigInt(1, -1n - value);
    }
    return;
  }
  if (typeof value === 'string') {
    const utf8 = textEncoder.encode(value);
    writer.writeTypeAndLength(3, utf8.byteLength);
    writer.writeBytes(utf8);
    return;
  }
  if (value instanceof Uint8Array) {
    writer.writeTypeAndLength(2, value.byteLength);
    writer.writeBytes(value);
    return;
  }
  if (value instanceof Uint8ClampedArray) {
    encodeTypedArray(writer, TAG_UINT8_CLAMPED_ARRAY, value);
    return;
  }
  if (value instanceof Uint16Array) {
    encodeTypedArray(writer, TAG_UINT16_ARRAY_LE, value);
    return;
  }
  if (value instanceof Uint32Array) {
    encodeTypedArray(writer, TAG_UINT32_ARRAY_LE, value);
    return;
  }
  if (value instanceof Int8Array) {
    encodeTypedArray(writer, TAG_INT8_ARRAY, value);
    return;
  }
  if (value instanceof Int16Array) {
    encodeTypedArray(writer, TAG_INT16_ARRAY_LE, value);
    return;
  }
  if (value instanceof Int32Array) {
    encodeTypedArray(writer, TAG_INT32_ARRAY_LE, value);
    return;
  }
  if (value instanceof Float32Array) {
    encodeTypedArray(writer, TAG_FLOAT32_ARRAY_LE, value);
    return;
  }
  if (value instanceof Float64Array) {
    encodeTypedArray(writer, TAG_FLOAT64_ARRAY_LE, value);
    return;
  }
  if (Array.isArray(value)) {
    writer.writeTypeAndLength(4, value.length);
    for (let i = 0; i < value.length; i++) {
      encodeValue(writer, value[i]);
    }
    return;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    writer.writeTypeAndLength(5, entries.length);
    for (const [key, entryValue] of entries) {
      const keyBytes = textEncoder.encode(key);
      writer.writeTypeAndLength(3, keyBytes.byteLength);
      writer.writeBytes(keyBytes);
      encodeValue(writer, entryValue);
    }
    return;
  }
  throw new TypeError(`Unsupported CBOR value type: ${typeof value}`);
}

export function encodeCbor(value: unknown): Uint8Array {
  const writer = new ByteWriter();
  encodeValue(writer, value);
  return writer.finish();
}

class ByteReader {
  private readonly view: DataView;
  offset = 0;

  constructor(private readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  private need(n: number): void {
    if (this.offset + n > this.bytes.byteLength) {
      throw new RangeError('Unexpected end of CBOR buffer');
    }
  }

  readU8(): number {
    this.need(1);
    const v = this.bytes[this.offset++]!;
    return v;
  }

  readU16(): number {
    this.need(2);
    const v = this.view.getUint16(this.offset, false);
    this.offset += 2;
    return v;
  }

  readU32(): number {
    this.need(4);
    const v = this.view.getUint32(this.offset, false);
    this.offset += 4;
    return v;
  }

  readU64(): bigint {
    this.need(8);
    const v = this.view.getBigUint64(this.offset, false);
    this.offset += 8;
    return v;
  }

  readF32(): number {
    this.need(4);
    const v = this.view.getFloat32(this.offset, false);
    this.offset += 4;
    return v;
  }

  readF64(): number {
    this.need(8);
    const v = this.view.getFloat64(this.offset, false);
    this.offset += 8;
    return v;
  }

  readBytesCopy(len: number): Uint8Array {
    this.need(len);
    // Allocate a plain Uint8Array copy because Node Buffers override `.slice()` with a non-copying view.
    const copy = new Uint8Array(len);
    copy.set(this.bytes.subarray(this.offset, this.offset + len));
    this.offset += len;
    return copy;
  }

  readUintArgument(additional: number): number | bigint {
    if (additional < 24) return additional;
    if (additional === 24) return this.readU8();
    if (additional === 25) return this.readU16();
    if (additional === 26) return this.readU32();
    if (additional === 27) {
      const v = this.readU64();
      return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
    }
    throw new RangeError(`Unsupported CBOR additional info: ${additional}`);
  }

  readLength(additional: number): number {
    const len = this.readUintArgument(additional);
    if (typeof len === 'bigint') {
      throw new RangeError(`CBOR length exceeds safe integer range: ${len.toString()}`);
    }
    return len;
  }
}

function decodeFloat16(bits: number): number {
  const sign = (bits & 0x8000) !== 0 ? -1 : 1;
  const exp = (bits >> 10) & 0x1f;
  const frac = bits & 0x03ff;
  if (exp === 0) return sign * Math.pow(2, -14) * (frac / 1024);
  if (exp === 31) return frac === 0 ? sign * Infinity : NaN;
  return sign * Math.pow(2, exp - 15) * (1 + frac / 1024);
}

function assertByteLengthMultiple(tag: number, byteLength: number, elementBytes: number): void {
  if (byteLength % elementBytes !== 0) {
    throw new RangeError(
      `CBOR tag ${tag} byte length ${byteLength} is not a multiple of ${elementBytes}`,
    );
  }
}

function decodeTaggedTypedArray(tag: number, inner: unknown): unknown {
  if (!(inner instanceof Uint8Array)) {
    throw new TypeError(`CBOR tag ${tag} expects a byte string payload`);
  }
  // Ensure fresh aligned ArrayBuffer for multi-byte views.
  const aligned =
    inner.byteOffset === 0 && inner.byteLength === inner.buffer.byteLength
      ? inner.buffer
      : Uint8Array.from(inner).buffer;
  const byteLength = inner.byteLength;
  switch (tag) {
    case TAG_UINT8_ARRAY:
      return new Uint8Array(aligned, 0, byteLength);
    case TAG_UINT8_CLAMPED_ARRAY:
      return new Uint8ClampedArray(aligned, 0, byteLength);
    case TAG_INT8_ARRAY:
      return new Int8Array(aligned, 0, byteLength);
    case TAG_UINT16_ARRAY_LE:
      assertByteLengthMultiple(tag, byteLength, 2);
      return new Uint16Array(aligned, 0, byteLength / 2);
    case TAG_UINT32_ARRAY_LE:
      assertByteLengthMultiple(tag, byteLength, 4);
      return new Uint32Array(aligned, 0, byteLength / 4);
    case TAG_INT16_ARRAY_LE:
      assertByteLengthMultiple(tag, byteLength, 2);
      return new Int16Array(aligned, 0, byteLength / 2);
    case TAG_INT32_ARRAY_LE:
      assertByteLengthMultiple(tag, byteLength, 4);
      return new Int32Array(aligned, 0, byteLength / 4);
    case TAG_FLOAT32_ARRAY_LE:
      assertByteLengthMultiple(tag, byteLength, 4);
      return new Float32Array(aligned, 0, byteLength / 4);
    case TAG_FLOAT64_ARRAY_LE:
      assertByteLengthMultiple(tag, byteLength, 8);
      return new Float64Array(aligned, 0, byteLength / 8);
    default:
      return inner;
  }
}

function decodeValue(reader: ByteReader): unknown {
  const head = reader.readU8();
  const major = head >> 5;
  const additional = head & 0x1f;

  switch (major) {
    case 0:
      return reader.readUintArgument(additional);
    case 1: {
      const arg = reader.readUintArgument(additional);
      if (typeof arg === 'bigint') return -1n - arg;
      const neg = -1 - arg;
      return neg >= Number.MIN_SAFE_INTEGER ? neg : -1n - BigInt(arg);
    }
    case 2: {
      const len = reader.readLength(additional);
      return reader.readBytesCopy(len);
    }
    case 3: {
      const len = reader.readLength(additional);
      const bytes = reader.readBytesCopy(len);
      return textDecoder.decode(bytes);
    }
    case 4: {
      const len = reader.readLength(additional);
      const result: unknown[] = new Array(len);
      for (let i = 0; i < len; i++) {
        result[i] = decodeValue(reader);
      }
      return result;
    }
    case 5: {
      const len = reader.readLength(additional);
      const result: Record<string, unknown> = {};
      for (let i = 0; i < len; i++) {
        const key = decodeValue(reader);
        if (typeof key !== 'string') {
          throw new TypeError(`CBOR map key must be a string, got ${typeof key}`);
        }
        result[key] = decodeValue(reader);
      }
      return result;
    }
    case 6: {
      const tag = reader.readLength(additional);
      const inner = decodeValue(reader);
      return decodeTaggedTypedArray(tag, inner);
    }
    case 7: {
      if (additional === 20) return false;
      if (additional === 21) return true;
      if (additional === 22) return null;
      if (additional === 23) return undefined;
      if (additional === 25) return decodeFloat16(reader.readU16());
      if (additional === 26) return reader.readF32();
      if (additional === 27) return reader.readF64();
      throw new RangeError(`Unsupported CBOR simple/float value: ${additional}`);
    }
    default:
      throw new RangeError(`Invalid CBOR major type: ${major}`);
  }
}

export function decodeCbor(bytes: Uint8Array): unknown {
  const reader = new ByteReader(bytes);
  const value = decodeValue(reader);
  if (reader.offset !== bytes.byteLength) {
    throw new RangeError('Unexpected trailing bytes in CBOR buffer');
  }
  return value;
}
