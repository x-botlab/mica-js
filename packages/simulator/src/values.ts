import type { DeclarationIR, ValueTypeIR } from '@mica-js/device-model';
import type { BorrowedBytes, ReadonlyBytes } from './types';

export function dataObject(
  value: unknown,
  fields?: readonly string[],
): asserts value is Record<string, unknown> {
  if (
    value === null ||
    typeof value !== 'object' ||
    (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
  )
    throw new TypeError('Expected a plain data object');
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (!('value' in descriptor)) throw new TypeError('Accessor properties are not allowed');
    if (typeof key !== 'string' || (fields && !fields.includes(key)))
      throw new TypeError(`Unknown field ${String(key)}`);
  }
}
export function finite(value: unknown, name = 'value'): number {
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new TypeError(`${name} must be finite`);
  return value;
}
export function integer(value: unknown, name = 'value'): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value))
    throw new TypeError(`${name} must be a safe integer`);
  return value;
}
export function nonnegative(value: unknown, name = 'value'): number {
  const n = integer(value, name);
  if (n < 0) throw new RangeError(`${name} must be nonnegative`);
  return n;
}
export function identity(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0)
    throw new TypeError('Expected a nonempty identifier');
  return value;
}
export function range(memory: Uint8Array, offset: unknown, length: unknown): number {
  const at = nonnegative(offset, 'offset');
  const size = nonnegative(length, 'length');
  if (at > memory.length || size > memory.length - at)
    throw new RangeError('Memory range is out of bounds');
  return at;
}
export function same(a: unknown, b: unknown): boolean {
  if (
    a === b ||
    (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b))
  )
    return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  const left = Object.keys(a),
    right = Object.keys(b);
  return (
    left.length === right.length &&
    left.every(
      (key) =>
        Object.hasOwn(b, key) &&
        same((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
    )
  );
}
export function snapshot(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Uint8Array) return value.slice();
  if (Array.isArray(value)) {
    const out = new Array<unknown>(value.length);
    for (let i = 0; i < value.length; i++) out[i] = snapshot(value[i]);
    return Object.freeze(out);
  }
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(value))
    copy[key] = snapshot((value as Record<string, unknown>)[key]);
  return Object.freeze(copy);
}
/** Proxies erase their nominal tags, so the factory records which objects it produced. */
const byteViews = new WeakSet<object>();

/** Whether `value` is a read-only byte view created by `bytesView`. */
export function isBytesView(value: unknown): value is ReadonlyBytes | BorrowedBytes {
  return typeof value === 'object' && value !== null && byteViews.has(value);
}

function parseByteIndex(key: string): number {
  const len = key.length;
  if (len === 0) return -1;
  const c0 = key.charCodeAt(0);
  if (c0 === 48) return len === 1 ? 0 : -1;
  if (c0 < 49 || c0 > 57) return -1;
  let index = c0 - 48;
  for (let i = 1; i < len; i++) {
    const c = key.charCodeAt(i);
    if (c < 48 || c > 57) return -1;
    index = index * 10 + (c - 48);
  }
  return index;
}

export interface RevocableBytesView {
  readonly view: BorrowedBytes;
  revoke(): void;
}

/**
 * Borrowed read-only byte view optimized for synchronous decode loops. Indexed reads resolve
 * directly down the prototype chain until `revoke()` swaps the backing prototype to an expired
 * trap, avoiding per-byte Proxy traps while preserving strict read-only and expiry semantics.
 */
export function borrowedBytesView(bytes: Uint8Array, check: () => void): RevocableBytesView {
  let revoked = false;
  const proto = Object.create(bytes) as Record<PropertyKey, unknown>;
  Object.defineProperties(proto, {
    length: { value: bytes.length, configurable: true },
    byteLength: { value: bytes.length, configurable: true },
    slice: {
      value(start?: number, end?: number) {
        check();
        return bytes.slice(start, end);
      },
      configurable: true,
    },
    [Symbol.iterator]: {
      value: function* () {
        for (let i = 0; i < bytes.length; i++) {
          check();
          yield bytes[i]!;
        }
        check();
      },
      configurable: true,
    },
  });
  const view = Object.create(proto) as BorrowedBytes;
  Object.preventExtensions(view);
  byteViews.add(view);
  return {
    view,
    revoke() {
      if (revoked) return;
      revoked = true;
      delete proto.length;
      delete proto.byteLength;
      delete proto.slice;
      delete proto[Symbol.iterator];
      const expiredProxy = new Proxy(Object.create(null) as object, {
        get() {
          check();
          return undefined;
        },
        set() {
          check();
          throw new TypeError('Bytes are read-only');
        },
        defineProperty() {
          check();
          throw new TypeError('Bytes are read-only');
        },
        has() {
          check();
          return false;
        },
      });
      Object.setPrototypeOf(proto, expiredProxy);
    },
  };
}

export function bytesView(
  source: Uint8Array | (() => Uint8Array),
  check: () => void = () => {},
): ReadonlyBytes | BorrowedBytes {
  const resolve = (): Uint8Array => (typeof source === 'function' ? source() : source);
  const target = Object.freeze({
    get length() {
      check();
      return resolve().length;
    },
    get byteLength() {
      check();
      return resolve().length;
    },
    slice(start?: number, end?: number) {
      check();
      return resolve().slice(start, end);
    },
    *[Symbol.iterator]() {
      check();
      const bytes = resolve();
      for (let i = 0; i < bytes.length; i++) {
        check();
        yield bytes[i]!;
      }
      check();
    },
  });
  const view = new Proxy(target, {
    get(object, key, receiver) {
      check();
      if (typeof key === 'string') {
        const idx = parseByteIndex(key);
        if (idx >= 0) return resolve()[idx];
      }
      return Reflect.get(object, key, receiver);
    },
    set() {
      throw new TypeError('Bytes are read-only');
    },
    defineProperty() {
      throw new TypeError('Bytes are read-only');
    },
  }) as unknown as ReadonlyBytes;
  byteViews.add(view);
  return view;
}
const LOGIC_MEMBERS = new Set(['low', 'high', 'unknown']);
const SAMPLE_STATUS_MEMBERS = new Set(['valid', 'floating']);
const OVERFLOW_MEMBERS = new Set(['drop_new', 'drop_oldest', 'error']);

function enumMemberSet(
  name: string,
  declarations: ReadonlyMap<string, DeclarationIR>,
): ReadonlySet<string> | undefined {
  if (name === 'Logic') return LOGIC_MEMBERS;
  if (name === 'SampleStatus') return SAMPLE_STATUS_MEMBERS;
  if (name === 'Overflow') return OVERFLOW_MEMBERS;
  const members = (declarations.get(name) as Extract<DeclarationIR, { kind: 'enum' }>)?.members;
  return members === undefined ? undefined : new Set(members);
}

/** Compile a reusable value capturer for one fixed declaration type. */
export function compileValueCapturer(
  type: ValueTypeIR,
  declarations: ReadonlyMap<string, DeclarationIR>,
  property = false,
): (value: unknown) => unknown {
  if (type.kind === 'optional') {
    const inner = compileValueCapturer(type.inner, declarations, property);
    return (value: unknown) => (value === null ? null : inner(value));
  }
  switch (type.kind) {
    case 'number':
      return property
        ? (value: unknown) => {
            if (typeof value !== 'number') throw new TypeError('Expected number');
            if (!Number.isFinite(value)) throw new TypeError('Property must be finite');
            return value;
          }
        : (value: unknown) => {
            if (typeof value !== 'number') throw new TypeError('Expected number');
            return value;
          };
    case 'bool':
      return (value: unknown) => {
        if (typeof value !== 'boolean') throw new TypeError('Expected boolean');
        return value;
      };
    case 'string':
      return (value: unknown) => {
        if (typeof value !== 'string') throw new TypeError('Expected string');
        return value;
      };
    case 'bytes':
      return (value: unknown) => {
        if (!(value instanceof Uint8Array)) throw new TypeError('Expected Uint8Array');
        return value.slice();
      };
    case 'enum': {
      const members = enumMemberSet(type.name, declarations);
      const message = `Invalid ${type.name} member`;
      return (value: unknown) => {
        if (typeof value !== 'string' || !members?.has(value)) throw new TypeError(message);
        return value;
      };
    }
    case 'record': {
      const declaration = declarations.get(type.name) as Extract<DeclarationIR, { kind: 'record' }>;
      const fields = declaration.fields;
      const count = fields.length;
      const fieldNames = fields.map((field) => field.name);
      const fieldCapturers = fields.map((field) =>
        compileValueCapturer({ kind: field.type } as ValueTypeIR, declarations, false),
      );
      return (value: unknown) => {
        if (
          value === null ||
          typeof value !== 'object' ||
          (Object.getPrototypeOf(value) !== Object.prototype &&
            Object.getPrototypeOf(value) !== null)
        )
          throw new TypeError('Expected a plain data object');
        if (Object.getOwnPropertySymbols(value).length !== 0)
          throw new TypeError(`Unknown field ${String(Object.getOwnPropertySymbols(value)[0]!)}`);
        const own = Object.getOwnPropertyNames(value);
        for (let i = 0; i < own.length; i++) {
          const descriptor = Object.getOwnPropertyDescriptor(value, own[i]!);
          if (descriptor === undefined || !('value' in descriptor))
            throw new TypeError('Accessor properties are not allowed');
        }
        const record = value as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (let i = 0; i < count; i++) {
          const name = fieldNames[i]!;
          out[name] = fieldCapturers[i]!(record[name]);
        }
        return Object.freeze(out);
      };
    }
    case 'sample':
    case 'intent':
      return (value: unknown) => value;
  }
}

export function captureValue(
  type: ValueTypeIR,
  value: unknown,
  declarations: ReadonlyMap<string, DeclarationIR>,
  property = false,
): unknown {
  if (type.kind === 'optional') {
    if (value === null) return null;
    return captureValue(type.inner, value, declarations, property);
  }
  switch (type.kind) {
    case 'number':
      if (typeof value !== 'number') throw new TypeError('Expected number');
      if (property && !Number.isFinite(value)) throw new TypeError('Property must be finite');
      return value;
    case 'bool':
      if (typeof value !== 'boolean') throw new TypeError('Expected boolean');
      return value;
    case 'string':
      if (typeof value !== 'string') throw new TypeError('Expected string');
      return value;
    case 'bytes':
      if (!(value instanceof Uint8Array)) throw new TypeError('Expected Uint8Array');
      return value.slice();
    case 'enum': {
      const members = enumMemberSet(type.name, declarations);
      if (typeof value !== 'string' || !members?.has(value))
        throw new TypeError(`Invalid ${type.name} member`);
      return value;
    }
    case 'record': {
      dataObject(value);
      const declaration = declarations.get(type.name) as Extract<DeclarationIR, { kind: 'record' }>;
      const copy: Record<string, unknown> = {};
      for (const field of declaration.fields) {
        copy[field.name] = captureValue(
          { kind: field.type } as ValueTypeIR,
          value[field.name],
          declarations,
        );
      }
      return Object.freeze(copy);
    }
    case 'sample':
    case 'intent':
      return value;
  }
}
export function externalValue(value: unknown): unknown {
  if (value instanceof Uint8Array) return bytesView(value.slice());
  return snapshot(value);
}
export function randomState(seed: number, id: string, override?: readonly number[]): Uint32Array {
  if (override !== undefined) {
    if (!Array.isArray(override) || override.length !== 4)
      throw new TypeError('randomState must contain four words');
    for (const word of override) {
      integer(word);
      if (word < 0 || word > 0xffffffff) throw new RangeError('randomState word out of range');
    }
    if (!override.some(Boolean)) throw new RangeError('randomState cannot be zero');
    return Uint32Array.from(override);
  }
  let h = 2166136261;
  const encoded = new TextEncoder().encode(id);
  const source = new Uint8Array(4 + encoded.length);
  new DataView(source.buffer).setUint32(0, seed, true);
  source.set(encoded, 4);
  for (const byte of source) h = Math.imul(h ^ byte, 16777619) >>> 0;
  const result = new Uint32Array(4);
  for (let i = 0; i < 4; i++) {
    h = (h + 0x9e3779b9) >>> 0;
    let z = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    result[i] = (z ^ (z >>> 16)) >>> 0;
  }
  if (!result.some(Boolean)) result[0] = 1;
  return result;
}
export function nextRandom(s: Uint32Array): number {
  const rot = (x: number, k: number) => ((x << k) | (x >>> (32 - k))) >>> 0;
  const result = Math.imul(rot(Math.imul(s[1]!, 5), 7), 9) >>> 0;
  const t = s[1]! << 9;
  s[2] = s[2]! ^ s[0]!;
  s[3] = s[3]! ^ s[1]!;
  s[1] = s[1]! ^ s[2]!;
  s[0] = s[0]! ^ s[3]!;
  s[2] = s[2]! ^ t;
  s[3] = rot(s[3]!, 11);
  return result / 4294967296;
}
