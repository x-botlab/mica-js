import { describe, expect, it } from 'vitest';
import { decodeCbor, encodeCbor } from './cbor.js';

describe('CBOR RFC 8949 + RFC 8746 codec', () => {
  it('round-trips primitives, safe integers, 64-bit bigints, floats, strings, arrays, and maps', () => {
    const payload = {
      nil: null,
      t: true,
      f: false,
      zero: 0,
      smallPos: 23,
      u8: 200,
      u16: 65000,
      u32: 0xdeadbeef,
      safeMax: Number.MAX_SAFE_INTEGER,
      negSmall: -1,
      negMed: -1000,
      negLarge: -100_000_000,
      bigPicoseconds: 9_007_199_254_740_995n,
      negBig: -9_007_199_254_740_995n,
      pi: 3.141592653589793,
      inf: Infinity,
      negInf: -Infinity,
      text: 'mica-backend 联仿协议 🚀',
      list: [1, 'two', { nested: true }],
    };

    const decoded = decodeCbor(encodeCbor(payload)) as typeof payload;
    expect(decoded).toEqual(payload);
  });

  it('preserves NaN and undefined object properties (needed for RPC void results)', () => {
    const encoded = encodeCbor({ a: 1, b: undefined, c: Number.NaN });
    const decoded = decodeCbor(encoded) as Record<string, unknown>;
    expect(decoded.a).toBe(1);
    expect(Object.hasOwn(decoded, 'b')).toBe(true);
    expect(decoded.b).toBeUndefined();
    expect(Number.isNaN(decoded.c)).toBe(true);
  });

  it('preserves TypedArray types via RFC 8746 tags', () => {
    const frame = {
      bytes: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
      clamped: new Uint8ClampedArray([0, 128, 255]),
      u16: new Uint16Array([0, 1024, 65535]),
      u32: new Uint32Array([0, 100_000, 0xffffffff]),
      i8: new Int8Array([-128, 0, 127]),
      i16: new Int16Array([-32768, 0, 32767]),
      i32: new Int32Array([-2_000_000_000, 0, 2_000_000_000]),
      bodyPoses: new Float32Array([1.5, -2.25, 34.0, 0, 0, 0, 1]),
      f64: new Float64Array([Math.PI, -Math.E]),
    };

    const encoded = encodeCbor(frame);
    const decoded = decodeCbor(encoded) as typeof frame;

    expect(decoded.bytes).toBeInstanceOf(Uint8Array);
    expect(Array.from(decoded.bytes)).toEqual([0xde, 0xad, 0xbe, 0xef]);

    expect(decoded.clamped).toBeInstanceOf(Uint8ClampedArray);
    expect(Array.from(decoded.clamped)).toEqual([0, 128, 255]);

    expect(decoded.u16).toBeInstanceOf(Uint16Array);
    expect(Array.from(decoded.u16)).toEqual([0, 1024, 65535]);

    expect(decoded.u32).toBeInstanceOf(Uint32Array);
    expect(Array.from(decoded.u32)).toEqual([0, 100_000, 0xffffffff]);

    expect(decoded.i8).toBeInstanceOf(Int8Array);
    expect(Array.from(decoded.i8)).toEqual([-128, 0, 127]);

    expect(decoded.i16).toBeInstanceOf(Int16Array);
    expect(Array.from(decoded.i16)).toEqual([-32768, 0, 32767]);

    expect(decoded.i32).toBeInstanceOf(Int32Array);
    expect(Array.from(decoded.i32)).toEqual([-2_000_000_000, 0, 2_000_000_000]);

    expect(decoded.bodyPoses).toBeInstanceOf(Float32Array);
    expect(Array.from(decoded.bodyPoses)).toEqual(Array.from(frame.bodyPoses));

    expect(decoded.f64).toBeInstanceOf(Float64Array);
    expect(Array.from(decoded.f64)).toEqual(Array.from(frame.f64));
  });

  it('handles TypedArray subviews with non-zero byteOffset', () => {
    const backing = new Float32Array([99, 1.25, 2.5, 3.75, 88]);
    const subview = backing.subarray(1, 4);
    const decoded = decodeCbor(encodeCbor(subview));
    expect(decoded).toBeInstanceOf(Float32Array);
    expect(Array.from(decoded as Float32Array)).toEqual([1.25, 2.5, 3.75]);
  });

  it('preserves -0 and 64-bit integer boundaries', () => {
    const negZero = decodeCbor(encodeCbor(-0));
    expect(Object.is(negZero, -0)).toBe(true);

    const minSafe = decodeCbor(encodeCbor(Number.MIN_SAFE_INTEGER));
    expect(minSafe).toBe(Number.MIN_SAFE_INTEGER);

    const belowMinSafe = BigInt(Number.MIN_SAFE_INTEGER) - 1n;
    expect(decodeCbor(encodeCbor(belowMinSafe))).toBe(belowMinSafe);

    const maxU64 = 0xffffffffffffffffn;
    expect(decodeCbor(encodeCbor(maxU64))).toBe(maxU64);

    const minI64Cbor = -0x10000000000000000n;
    expect(decodeCbor(encodeCbor(minI64Cbor))).toBe(minI64Cbor);

    expect(() => encodeCbor(0x10000000000000000n)).toThrow(RangeError);
    expect(() => encodeCbor(-0x10000000000000001n)).toThrow(RangeError);
  });

  it('rejects misaligned TypedArray byte payloads and trailing bytes', () => {
    // Tag 85 (Float32Array) with 3-byte payload: 0xd8 0x55 0x43 0x01 0x02 0x03
    const misaligned = new Uint8Array([0xd8, 85, 0x43, 1, 2, 3]);
    expect(() => decodeCbor(misaligned)).toThrow(RangeError);

    // Tag 69 (Uint16Array) with 1-byte payload and Tag 86 (Float64Array) with 4-byte payload
    expect(() => decodeCbor(new Uint8Array([0xd8, 69, 0x41, 1]))).toThrow(RangeError);
    expect(() => decodeCbor(new Uint8Array([0xd8, 86, 0x44, 1, 2, 3, 4]))).toThrow(RangeError);

    const valid = encodeCbor({ ok: true });
    const withTrailing = new Uint8Array(valid.byteLength + 1);
    withTrailing.set(valid, 0);
    withTrailing[valid.byteLength] = 0x00;
    expect(() => decodeCbor(withTrailing)).toThrow(RangeError);
  });

  it('decodes pooled Node Buffers with non-zero byteOffset into plain Uint8Array and TypedArrays', () => {
    const payload = {
      bytes: new Uint8Array([1, 2, 3, 4]),
      poses: new Float32Array([1.5, -2.25, 34]),
    };
    const buf = Buffer.from(encodeCbor(payload));
    const decoded = decodeCbor(buf) as typeof payload;
    expect(decoded.bytes).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(decoded.bytes)).toBe(false);
    expect(Array.from(decoded.bytes)).toEqual([1, 2, 3, 4]);
    expect(decoded.poses).toBeInstanceOf(Float32Array);
    expect(Array.from(decoded.poses)).toEqual([1.5, -2.25, 34]);
  });

  it('round-trips PhysicsWorldPoseFrame with bodyPoses and bodyFlags Uint8Array', () => {
    const poseFrame = {
      bodyPoses: new Float32Array([0, 10, 0, 0, 0, 0, 1, 100, 20, -50, 0, 0, 0, 1]),
      bodyFlags: new Uint8Array([1, 3]),
      simTimeMs: 12.5,
    };
    const decoded = decodeCbor(encodeCbor(poseFrame)) as typeof poseFrame;
    expect(decoded.bodyPoses).toBeInstanceOf(Float32Array);
    expect(Array.from(decoded.bodyPoses)).toEqual(Array.from(poseFrame.bodyPoses));
    expect(decoded.bodyFlags).toBeInstanceOf(Uint8Array);
    expect(Array.from(decoded.bodyFlags)).toEqual([1, 3]);
    expect(decoded.simTimeMs).toBe(12.5);
  });
});
