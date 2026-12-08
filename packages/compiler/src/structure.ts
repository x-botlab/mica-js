/**
 * Deterministic structural digest for artifact-cache candidates.
 *
 * The digest only filters candidates; every instruction-cache hit still confirms structural
 * equality before reusing an emission. Numbers use `Object.is` semantics (`-0` differs from
 * `0`, `NaN` equals itself), array order is preserved and object keys are sorted so a
 * structurally equal object with a different property insertion order has the same digest.
 * Cycles, functions and symbols cannot be digested and return undefined.
 *
 * The walker reads own enumerable plain data directly instead of building Reflect descriptors:
 * artifact keys run on the compilation path, and validated IR contains no accessors or symbol
 * keys. Arrays with holes or extra properties decline the digest so a caller falls back to an
 * identity key.
 */

export interface StructuralDigestResult {
  readonly digest: string;
  readonly deepFrozen: boolean;
}

export function structuralDigest(input: unknown): string | undefined {
  return structuralDigestWithFrozen(input)?.digest;
}

export function structuralDigestWithFrozen(input: unknown): StructuralDigestResult | undefined {
  try {
    const digest = new StructuralDigest();
    return digest.visit(input, new Set<object>())
      ? { digest: digest.value(), deepFrozen: digest.deepFrozen }
      : undefined;
  } catch {
    return undefined;
  }
}

const bits = new DataView(new ArrayBuffer(8));

class StructuralDigest {
  private first = 0x811c9dc5;
  private second = 0x9e3779b9;
  private fields = 0;
  deepFrozen = true;

  value(): string {
    return `${this.first >>> 0}:${this.second >>> 0}:${this.fields}`;
  }

  private code(value: number): void {
    this.first = Math.imul(this.first ^ value, 0x01000193);
    this.second = Math.imul(this.second ^ value, 0x85ebca6b);
    this.second = (this.second << 13) | (this.second >>> 19);
    this.fields++;
  }

  /** Fixed-width length prefix, so adjacent markers and string content stay unambiguous. */
  private length(value: number): void {
    this.code(value);
  }

  private text(value: string): void {
    this.code(0x01);
    const len = value.length;
    this.code(len);
    let i = 0;
    for (; i + 1 < len; i += 2) {
      this.code((value.charCodeAt(i) << 16) | value.charCodeAt(i + 1));
    }
    if (i < len) this.code(value.charCodeAt(i));
  }

  private number(value: number): void {
    if (Object.is(value, -0)) return this.code(0x02);
    if ((value | 0) === value) {
      this.code(0x05);
      this.code(value);
      return;
    }
    if (Number.isNaN(value)) return this.code(0x03);
    this.code(0x04);
    bits.setFloat64(0, value);
    this.code(bits.getInt32(0, true));
    this.code(bits.getInt32(4, true));
  }

  visit(value: unknown, ancestors: Set<object>): boolean {
    switch (typeof value) {
      case 'undefined':
        this.code(0x10);
        return true;
      case 'boolean':
        this.code(value ? 0x11 : 0x12);
        return true;
      case 'number':
        this.number(value);
        return true;
      case 'string':
        this.text(value);
        return true;
      case 'bigint':
        this.code(0x13);
        this.text(value.toString());
        return true;
      case 'function':
      case 'symbol':
        return false;
      case 'object':
        break;
    }
    if (value === null) {
      this.code(0x14);
      return true;
    }
    if (ancestors.has(value)) return false;
    ancestors.add(value);
    if (this.deepFrozen && !Object.isFrozen(value)) this.deepFrozen = false;
    let valid: boolean;
    if (Array.isArray(value)) {
      if (this.deepFrozen && Object.getPrototypeOf(value) !== Array.prototype) {
        this.deepFrozen = false;
      }
      this.code(0x15);
      this.length(value.length);
      // Dense arrays are the common IR shape. A hole or extra property declines the digest
      // instead of silently hashing a different structure.
      const keys = Object.keys(value);
      valid = keys.length === value.length;
      for (let index = 0; valid && index < value.length; index++) {
        if (!(index in value) || !this.visit(value[index], ancestors)) valid = false;
      }
    } else {
      if (this.deepFrozen) {
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) this.deepFrozen = false;
      }
      this.code(0x16);
      const keys = Object.keys(value);
      const len = keys.length;
      if (len === 2) {
        if (keys[0]! > keys[1]!) {
          const tmp = keys[0]!;
          keys[0] = keys[1]!;
          keys[1] = tmp;
        }
      } else if (len > 2) {
        let sorted = true;
        for (let i = 1; i < len; i++) {
          if (keys[i - 1]! > keys[i]!) {
            sorted = false;
            break;
          }
        }
        if (!sorted) {
          if (len <= 8) {
            for (let i = 1; i < len; i++) {
              const cur = keys[i]!;
              let j = i - 1;
              while (j >= 0 && keys[j]! > cur) {
                keys[j + 1] = keys[j]!;
                j--;
              }
              keys[j + 1] = cur;
            }
          } else {
            keys.sort();
          }
        }
      }
      this.length(len);
      valid = true;
      for (let index = 0; index < len; index++) {
        const key = keys[index]!;
        this.text(key);
        if (!this.visit((value as Readonly<Record<string, unknown>>)[key], ancestors)) {
          valid = false;
          break;
        }
      }
    }
    ancestors.delete(value);
    return valid;
  }
}
