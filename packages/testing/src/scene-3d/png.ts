import { inflateSync } from 'node:zlib';
import type { Scene3DImageDecoder, View3DRasterTexture } from '@mica-js/sdk/view3d';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

export function isPngBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 8) return false;
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function scaleSampleToByte(sample: number, bitDepth: number): number {
  if (bitDepth === 8) return sample;
  if (bitDepth === 16) return sample >> 8;
  const max = (1 << bitDepth) - 1;
  return Math.round((sample * 255) / max);
}

function readSubByteSample(row: Uint8Array, pixelIndex: number, bitDepth: number): number {
  const samplesPerByte = 8 / bitDepth;
  const byteIndex = Math.floor(pixelIndex / samplesPerByte);
  const shift = 8 - bitDepth * ((pixelIndex % samplesPerByte) + 1);
  return (row[byteIndex]! >> shift) & ((1 << bitDepth) - 1);
}

function resizeRgbaBilinear(
  src: Uint8Array,
  srcWidth: number,
  srcHeight: number,
  dstWidth: number,
  dstHeight: number,
): Uint8Array {
  const dst = new Uint8Array(dstWidth * dstHeight * 4);
  for (let y = 0; y < dstHeight; y += 1) {
    const sy = dstHeight === 1 ? 0 : (y * (srcHeight - 1)) / (dstHeight - 1);
    const y0 = Math.floor(sy);
    const y1 = Math.min(srcHeight - 1, y0 + 1);
    const fy = sy - y0;
    for (let x = 0; x < dstWidth; x += 1) {
      const sx = dstWidth === 1 ? 0 : (x * (srcWidth - 1)) / (dstWidth - 1);
      const x0 = Math.floor(sx);
      const x1 = Math.min(srcWidth - 1, x0 + 1);
      const fx = sx - x0;

      const i00 = (y0 * srcWidth + x0) * 4;
      const i10 = (y0 * srcWidth + x1) * 4;
      const i01 = (y1 * srcWidth + x0) * 4;
      const i11 = (y1 * srcWidth + x1) * 4;
      const dstIdx = (y * dstWidth + x) * 4;

      for (let c = 0; c < 4; c += 1) {
        const top = src[i00 + c]! * (1 - fx) + src[i10 + c]! * fx;
        const bot = src[i01 + c]! * (1 - fx) + src[i11 + c]! * fx;
        dst[dstIdx + c] = Math.round(top * (1 - fy) + bot * fy);
      }
    }
  }
  return dst;
}

export interface DecodePngOptions {
  readonly maxEdge?: number;
}

/**
 * Decodes a non-interlaced PNG image into an RGBA `View3DRasterTexture` in Node.js without
 * requiring browser `createImageBitmap` or `OffscreenCanvas` APIs.
 */
export function decodePngToRaster(
  bytes: Uint8Array,
  options: DecodePngOptions = {},
): View3DRasterTexture {
  if (!isPngBytes(bytes)) {
    throw new Error('Invalid PNG signature');
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let compression = 0;
  let filterMethod = 0;
  let interlace = 0;
  let sawIhdr = false;
  let palette: Uint8Array | undefined;
  let trns: Uint8Array | undefined;
  const idatChunks: Uint8Array[] = [];

  let offset = 8;
  while (offset + 8 <= bytes.byteLength) {
    const length = readUint32BE(bytes, offset);
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.byteLength) {
      throw new Error(`Truncated PNG chunk ${type}`);
    }
    const data = bytes.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      if (length !== 13) throw new Error('Invalid PNG IHDR chunk length');
      sawIhdr = true;
      width = readUint32BE(data, 0);
      height = readUint32BE(data, 4);
      bitDepth = data[8]!;
      colorType = data[9]!;
      compression = data[10]!;
      filterMethod = data[11]!;
      interlace = data[12]!;
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (!sawIhdr || width <= 0 || height <= 0) {
    throw new Error('Missing or invalid PNG IHDR chunk');
  }
  if (compression !== 0 || filterMethod !== 0) {
    throw new Error(`Unsupported PNG compression/filter method (${compression}/${filterMethod})`);
  }
  if (interlace !== 0) {
    throw new Error('Interlaced PNG images are not supported');
  }
  if (idatChunks.length === 0) {
    throw new Error('PNG image contains no IDAT chunks');
  }

  let channels: number;
  if (colorType === 0) channels = 1;
  else if (colorType === 2) channels = 3;
  else if (colorType === 3) channels = 1;
  else if (colorType === 4) channels = 2;
  else if (colorType === 6) channels = 4;
  else throw new Error(`Unsupported PNG color type ${colorType}`);

  if (colorType === 3 && palette === undefined) {
    throw new Error('Indexed PNG image is missing PLTE chunk');
  }
  if (
    (colorType === 0 && ![1, 2, 4, 8, 16].includes(bitDepth)) ||
    (colorType === 3 && ![1, 2, 4, 8].includes(bitDepth)) ||
    ((colorType === 2 || colorType === 4 || colorType === 6) && ![8, 16].includes(bitDepth))
  ) {
    throw new Error(`Unsupported PNG bitDepth ${bitDepth} for colorType ${colorType}`);
  }

  const totalIdatBytes = idatChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const compressed = new Uint8Array(totalIdatBytes);
  let writePos = 0;
  for (const chunk of idatChunks) {
    compressed.set(chunk, writePos);
    writePos += chunk.byteLength;
  }
  const inflated = new Uint8Array(inflateSync(compressed));

  const bitsPerPixel = channels * bitDepth;
  const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
  const expectedLength = height * (1 + rowBytes);
  if (inflated.byteLength < expectedLength) {
    throw new Error(
      `PNG decompressed data length ${inflated.byteLength} is smaller than expected ${expectedLength}`,
    );
  }

  const rgba = new Uint8Array(width * height * 4);
  let prevRow = new Uint8Array(rowBytes);
  const curRow = new Uint8Array(rowBytes);

  const grayTrns =
    colorType === 0 && trns !== undefined && trns.byteLength >= 2
      ? readUint16BE(trns, 0)
      : undefined;
  const rgbTrns =
    colorType === 2 && trns !== undefined && trns.byteLength >= 6
      ? ([readUint16BE(trns, 0), readUint16BE(trns, 2), readUint16BE(trns, 4)] as const)
      : undefined;

  for (let y = 0; y < height; y += 1) {
    const scanStart = y * (1 + rowBytes);
    const filter = inflated[scanStart]!;
    for (let i = 0; i < rowBytes; i += 1) {
      const raw = inflated[scanStart + 1 + i]!;
      const a = i >= bpp ? curRow[i - bpp]! : 0;
      const b = prevRow[i]!;
      const c = i >= bpp ? prevRow[i - bpp]! : 0;
      let val: number;
      if (filter === 0) val = raw;
      else if (filter === 1) val = raw + a;
      else if (filter === 2) val = raw + b;
      else if (filter === 3) val = raw + ((a + b) >> 1);
      else if (filter === 4) val = raw + paethPredictor(a, b, c);
      else throw new Error(`Invalid PNG scanline filter type ${filter}`);
      curRow[i] = val & 0xff;
    }

    for (let x = 0; x < width; x += 1) {
      const outIdx = (y * width + x) * 4;
      if (colorType === 0) {
        const raw =
          bitDepth === 16
            ? readUint16BE(curRow, x * 2)
            : bitDepth === 8
              ? curRow[x]!
              : readSubByteSample(curRow, x, bitDepth);
        const gray = scaleSampleToByte(raw, bitDepth);
        rgba[outIdx + 0] = gray;
        rgba[outIdx + 1] = gray;
        rgba[outIdx + 2] = gray;
        rgba[outIdx + 3] = grayTrns !== undefined && raw === grayTrns ? 0 : 255;
      } else if (colorType === 2) {
        if (bitDepth === 16) {
          const base = x * 6;
          const r16 = readUint16BE(curRow, base);
          const g16 = readUint16BE(curRow, base + 2);
          const b16 = readUint16BE(curRow, base + 4);
          rgba[outIdx + 0] = r16 >> 8;
          rgba[outIdx + 1] = g16 >> 8;
          rgba[outIdx + 2] = b16 >> 8;
          rgba[outIdx + 3] =
            rgbTrns !== undefined && r16 === rgbTrns[0] && g16 === rgbTrns[1] && b16 === rgbTrns[2]
              ? 0
              : 255;
        } else {
          const base = x * 3;
          const r = curRow[base]!;
          const g = curRow[base + 1]!;
          const b = curRow[base + 2]!;
          rgba[outIdx + 0] = r;
          rgba[outIdx + 1] = g;
          rgba[outIdx + 2] = b;
          rgba[outIdx + 3] =
            rgbTrns !== undefined && r === rgbTrns[0] && g === rgbTrns[1] && b === rgbTrns[2]
              ? 0
              : 255;
        }
      } else if (colorType === 3) {
        const idx = bitDepth === 8 ? curRow[x]! : readSubByteSample(curRow, x, bitDepth);
        const pBase = idx * 3;
        if (pBase + 2 >= palette!.byteLength) {
          throw new Error(`PNG palette index ${idx} out of bounds`);
        }
        rgba[outIdx + 0] = palette![pBase]!;
        rgba[outIdx + 1] = palette![pBase + 1]!;
        rgba[outIdx + 2] = palette![pBase + 2]!;
        rgba[outIdx + 3] = trns !== undefined && idx < trns.byteLength ? trns[idx]! : 255;
      } else if (colorType === 4) {
        if (bitDepth === 16) {
          const base = x * 4;
          const gray = curRow[base]!;
          const alpha = curRow[base + 2]!;
          rgba[outIdx + 0] = gray;
          rgba[outIdx + 1] = gray;
          rgba[outIdx + 2] = gray;
          rgba[outIdx + 3] = alpha;
        } else {
          const base = x * 2;
          const gray = curRow[base]!;
          rgba[outIdx + 0] = gray;
          rgba[outIdx + 1] = gray;
          rgba[outIdx + 2] = gray;
          rgba[outIdx + 3] = curRow[base + 1]!;
        }
      } else {
        if (bitDepth === 16) {
          const base = x * 8;
          rgba[outIdx + 0] = curRow[base]!;
          rgba[outIdx + 1] = curRow[base + 2]!;
          rgba[outIdx + 2] = curRow[base + 4]!;
          rgba[outIdx + 3] = curRow[base + 6]!;
        } else {
          const base = x * 4;
          rgba[outIdx + 0] = curRow[base]!;
          rgba[outIdx + 1] = curRow[base + 1]!;
          rgba[outIdx + 2] = curRow[base + 2]!;
          rgba[outIdx + 3] = curRow[base + 3]!;
        }
      }
    }

    prevRow = Uint8Array.from(curRow);
  }

  const maxEdge = options.maxEdge ?? 512;
  const scale = maxEdge > 0 ? Math.min(1, maxEdge / Math.max(width, height)) : 1;
  if (scale < 1) {
    const scaledWidth = Math.max(1, Math.round(width * scale));
    const scaledHeight = Math.max(1, Math.round(height * scale));
    return {
      width: scaledWidth,
      height: scaledHeight,
      format: 'rgba',
      data: resizeRgbaBilinear(rgba, width, height, scaledWidth, scaledHeight),
    };
  }

  return { width, height, format: 'rgba', data: rgba };
}

/** Creates a Node `Scene3DImageDecoder` supporting PNG ground textures. */
export function createNodeImageDecoder(options: DecodePngOptions = {}): Scene3DImageDecoder {
  return async (bytes, mime) => {
    if (isPngBytes(bytes) || mime === 'image/png') {
      return decodePngToRaster(bytes, options);
    }
    return undefined;
  };
}
