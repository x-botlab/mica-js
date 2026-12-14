import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import type {
  DeviceLock,
  DeviceRegistry,
  PackageFiles,
  UnifiedDeviceManifest,
} from '@mica-js/document/fused';
import type { Scene3DDocument } from '@mica-js/document/scene-3d';
import { createScene3DCoSimulation, type CompiledPhysicsScene } from '@mica-js/sdk/view3d';
import { describe, expect, it } from 'vitest';
import { createMockPhysicsEngine } from './mock-physics';
import { createNodeImageDecoder, decodePngToRaster } from './png';

function crc32(bytes: Uint8Array): number {
  let c = 0xffff_ffff;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    c ^= bytes[i]!;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb8_8320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffff_ffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.byteLength, false);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.byteLength, crc32(out.subarray(4, 8 + data.byteLength)), false);
  return out;
}

function encodePng(options: {
  readonly width: number;
  readonly height: number;
  readonly bitDepth: number;
  readonly colorType: 0 | 2 | 3 | 4 | 6;
  readonly rows: readonly { readonly filter: 0 | 1 | 2 | 3 | 4; readonly bytes: Uint8Array }[];
  readonly palette?: Uint8Array;
  readonly trns?: Uint8Array;
}): Uint8Array {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, options.width, false);
  ihdrView.setUint32(4, options.height, false);
  ihdr[8] = options.bitDepth;
  ihdr[9] = options.colorType;

  const rowLen = options.rows[0]!.bytes.byteLength;
  const raw = new Uint8Array(options.height * (1 + rowLen));
  for (let y = 0; y < options.height; y += 1) {
    raw[y * (1 + rowLen)] = options.rows[y]!.filter;
    raw.set(options.rows[y]!.bytes, y * (1 + rowLen) + 1);
  }

  const chunks: Uint8Array[] = [sig, pngChunk('IHDR', ihdr)];
  if (options.palette !== undefined) chunks.push(pngChunk('PLTE', options.palette));
  if (options.trns !== undefined) chunks.push(pngChunk('tRNS', options.trns));
  chunks.push(pngChunk('IDAT', deflateSync(raw)));
  chunks.push(pngChunk('IEND', new Uint8Array(0)));

  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

function sha256(bytes: Uint8Array | string): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}

describe('Node PNG ground texture decoder', () => {
  it('decodes RGB PNG scanlines across Sub, Up, Average, and Paeth filters', () => {
    // 2x4 RGB image:
    // row 0: [10, 20, 30], [40, 50, 60] (Filter 1 Sub -> delta [30, 30, 30])
    // row 1: [15, 25, 35], [55, 70, 90] (Filter 2 Up -> delta [5,5,5], [15,20,30])
    // row 2: [20, 30, 40], [70, 80, 100] (Filter 3 Avg -> ...)
    // row 3: [25, 35, 45], [90, 100, 110] (Filter 4 Paeth -> ...)
    const png = encodePng({
      width: 2,
      height: 4,
      bitDepth: 8,
      colorType: 2,
      rows: [
        { filter: 1, bytes: new Uint8Array([10, 20, 30, 30, 30, 30]) },
        { filter: 2, bytes: new Uint8Array([5, 5, 5, 15, 20, 30]) },
        {
          filter: 3,
          bytes: new Uint8Array([
            (20 - Math.floor((0 + 15) / 2)) & 0xff,
            (30 - Math.floor((0 + 25) / 2)) & 0xff,
            (40 - Math.floor((0 + 35) / 2)) & 0xff,
            (70 - Math.floor((20 + 55) / 2)) & 0xff,
            (80 - Math.floor((30 + 70) / 2)) & 0xff,
            (100 - Math.floor((40 + 90) / 2)) & 0xff,
          ]),
        },
        {
          // Paeth: col0 has a=0,b=prev[c],c=0 -> pred=prev[c]; col1 has a=cur[c], b=prev[c+3], c=prev[c]
          filter: 4,
          bytes: new Uint8Array([
            5,
            5,
            5, // 25-20, 35-30, 45-40
            // For x=1 R: a=25, b=70, c=20 -> p=75 -> pa=50, pb=5, pc=55 -> pred=70 -> 90-70=20
            20,
            // G: a=35, b=80, c=30 -> p=85 -> pred=80 -> 100-80=20
            20,
            // B: a=45, b=100, c=40 -> p=105 -> pred=100 -> 110-100=10
            10,
          ]),
        },
      ],
    });

    const raster = decodePngToRaster(png);
    expect(raster.width).toBe(2);
    expect(raster.height).toBe(4);
    expect(raster.format).toBe('rgba');
    expect(Array.from(raster.data)).toEqual([
      10, 20, 30, 255, 40, 50, 60, 255, 15, 25, 35, 255, 55, 70, 90, 255, 20, 30, 40, 255, 70, 80,
      100, 255, 25, 35, 45, 255, 90, 100, 110, 255,
    ]);
  });

  it('decodes indexed PLTE+tRNS, grayscale, RGBA, and downscales beyond maxEdge', () => {
    const indexed = encodePng({
      width: 2,
      height: 1,
      bitDepth: 8,
      colorType: 3,
      palette: new Uint8Array([255, 0, 0, 0, 255, 0]),
      trns: new Uint8Array([128]),
      rows: [{ filter: 0, bytes: new Uint8Array([0, 1]) }],
    });
    expect(Array.from(decodePngToRaster(indexed).data)).toEqual([255, 0, 0, 128, 0, 255, 0, 255]);

    const gray = encodePng({
      width: 2,
      height: 1,
      bitDepth: 8,
      colorType: 0,
      trns: new Uint8Array([0, 10]),
      rows: [{ filter: 0, bytes: new Uint8Array([10, 200]) }],
    });
    expect(Array.from(decodePngToRaster(gray).data)).toEqual([10, 10, 10, 0, 200, 200, 200, 255]);

    const largeRgba = encodePng({
      width: 4,
      height: 2,
      bitDepth: 8,
      colorType: 6,
      rows: [
        { filter: 0, bytes: new Uint8Array(16).fill(255) },
        { filter: 0, bytes: new Uint8Array(16).fill(0) },
      ],
    });
    const scaled = decodePngToRaster(largeRgba, { maxEdge: 2 });
    expect(scaled.width).toBe(2);
    expect(scaled.height).toBe(1);
  });

  it('decodes ground texture PNG into groundRaster during createScene3DCoSimulation', async () => {
    const pngBytes = encodePng({
      width: 2,
      height: 2,
      bitDepth: 8,
      colorType: 6,
      rows: [
        { filter: 0, bytes: new Uint8Array([20, 20, 20, 255, 240, 240, 240, 255]) },
        { filter: 0, bytes: new Uint8Array([20, 20, 20, 255, 240, 240, 240, 255]) },
      ],
    });
    const deviceId = 'test:rover';
    const manifest: UnifiedDeviceManifest = {
      publisher: 'test',
      name: 'rover',
      version: '1.0.0',
      engines: { mica: '^1.0.0' },
      displayName: 'Rover',
      entries: { view3d: 'view3d.js' },
    };
    const files: Record<string, Uint8Array> = {
      'package.json': new TextEncoder().encode(JSON.stringify(manifest)),
      'view3d.js': new TextEncoder().encode(
        `export function create(ctx) { ctx.addBody({ id: 'base', kind: 'dynamic', massKg: 1 }); return {}; }`,
      ),
    };
    const table: Record<string, { size: number; integrity: string }> = {};
    for (const [k, v] of Object.entries(files)) table[k] = { size: v.length, integrity: sha256(v) };
    const lock: DeviceLock = {
      id: deviceId,
      version: '1.0.0',
      integrity: sha256(canonicalJson({ id: deviceId, version: '1.0.0', files: table })),
    };
    const registry: DeviceRegistry = {
      async open(): Promise<PackageFiles> {
        return {
          lock,
          files: table,
          async read(p) {
            return files[p]!.slice();
          },
        };
      },
    };
    const doc: Scene3DDocument = {
      version: 2,
      physics: {
        ground: {
          enabled: true,
          texture: {
            assetId: '22222222-2222-4222-8222-222222222222',
            name: 'track.png',
            sizeMm: [1000, 1000],
          },
        },
      },
      dependencies: { [deviceId]: { version: lock.version, integrity: lock.integrity } },
      instances: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          device: deviceId,
          pose: { positionMm: [0, 10, 0], orientation: [0, 0, 0, 1] },
        },
      ],
      mounts: [],
      connections: [],
    };
    let compiled: CompiledPhysicsScene | undefined;
    const cosim = await createScene3DCoSimulation({
      document: doc,
      registry,
      loadModule: (src) =>
        import(
          /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(src).toString('base64')}`
        ),
      engine: createMockPhysicsEngine({
        onCompile(_world, scene) {
          compiled = scene;
        },
      }),
      resolveResource: async () => pngBytes,
      decodeImage: createNodeImageDecoder(),
    });
    try {
      expect(compiled?.groundRaster?.width).toBe(2);
      expect(compiled?.groundRaster?.height).toBe(2);
      expect(compiled?.groundRaster?.data[0]).toBe(20);
      expect(compiled?.groundRaster?.data[4]).toBe(240);
    } finally {
      await cosim.dispose();
    }
  });
});
