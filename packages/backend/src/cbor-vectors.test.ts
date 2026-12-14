import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { decodeCbor, encodeCbor } from './cbor.js';

interface WireVector {
  readonly id: string;
  readonly description: string;
  readonly value: unknown;
  readonly cborHex: string;
}

interface WireVectorFile {
  readonly version: number;
  readonly vectors: readonly WireVector[];
}

function hydrateVectorValue(raw: unknown): unknown {
  if (raw === null || typeof raw !== 'object') return raw;
  if (Array.isArray(raw)) return raw.map(hydrateVectorValue);
  const record = raw as Record<string, unknown>;
  if ('$undefined' in record) return undefined;
  if ('$bigint' in record) return BigInt(record.$bigint as string);
  if ('$u8' in record) return new Uint8Array(record.$u8 as number[]);
  if ('$u8c' in record) return new Uint8ClampedArray(record.$u8c as number[]);
  if ('$u16' in record) return new Uint16Array(record.$u16 as number[]);
  if ('$u32' in record) return new Uint32Array(record.$u32 as number[]);
  if ('$i8' in record) return new Int8Array(record.$i8 as number[]);
  if ('$i16' in record) return new Int16Array(record.$i16 as number[]);
  if ('$i32' in record) return new Int32Array(record.$i32 as number[]);
  if ('$f32' in record) return new Float32Array(record.$f32 as number[]);
  if ('$f64' in record) return new Float64Array(record.$f64 as number[]);

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(record)) {
    out[key] = hydrateVectorValue(val);
  }
  return out;
}

const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = resolve(here, '../fixtures/cbor-wire-vectors.json');
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as WireVectorFile;

describe('Cross-language CBOR wire golden vectors', () => {
  it('contains version 1 vectors', () => {
    expect(fixture.version).toBe(1);
    expect(fixture.vectors.length).toBeGreaterThanOrEqual(12);
  });

  for (const vector of fixture.vectors) {
    it(`matches golden vector "${vector.id}" (${vector.description})`, () => {
      const value = hydrateVectorValue(vector.value);
      const encoded = encodeCbor(value);
      expect(Buffer.from(encoded).toString('hex')).toBe(vector.cborHex);

      const decoded = decodeCbor(Buffer.from(vector.cborHex, 'hex'));
      expect(decoded).toEqual(value);

      if (vector.id === 'rpc-result-void') {
        expect(Object.hasOwn(decoded as object, 'value')).toBe(true);
        expect((decoded as { value: unknown }).value).toBeUndefined();
      }
      if (vector.id.startsWith('rpc-')) {
        const msg = decoded as Record<string, unknown>;
        expect(typeof msg.kind).toBe('string');
        if (msg.kind !== 'close') {
          expect(Number.isSafeInteger(msg.id)).toBe(true);
        }
      }
    });
  }
});
