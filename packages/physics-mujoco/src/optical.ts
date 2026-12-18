import { sampleScene3DPathPoints, type Scene3DPath } from '@mica-js/document/scene-3d';
import type { View3DOpticalSurface, View3DRasterTexture } from '@mica-js/sdk/view3d';

export interface CompiledOpticalSampler {
  readonly isZAligned: boolean;
  readonly map: View3DRasterTexture | undefined;
  readonly sizeMm: readonly [number, number] | undefined;
  readonly fallbackColor: readonly [number, number, number] | undefined;
  readonly fallbackReflectance: number | undefined;
}

export function parseHexRgb(hex: string): readonly [number, number, number] {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  const r = Number.parseInt(clean.slice(0, 2), 16) / 255;
  const g = Number.parseInt(clean.slice(2, 4), 16) / 255;
  const b = Number.parseInt(clean.slice(4, 6), 16) / 255;
  return [r, g, b];
}

export function luminance(r: number, g: number, b: number): number {
  return Math.min(1, Math.max(0, 0.2126 * r + 0.7152 * g + 0.0722 * b));
}

export function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value));
}

export function sampleRasterTexture(
  map: View3DRasterTexture,
  u: number,
  v: number,
  fallbackColor: readonly [number, number, number] | undefined,
  fallbackReflectance: number | undefined,
): { readonly reflectance: number; readonly color: readonly [number, number, number] } {
  if (u < 0 || u > 1 || v < 0 || v > 1) {
    if (fallbackColor !== undefined) {
      return {
        reflectance:
          fallbackReflectance ?? luminance(fallbackColor[0], fallbackColor[1], fallbackColor[2]),
        color: fallbackColor,
      };
    }
    if (fallbackReflectance !== undefined) {
      return {
        reflectance: fallbackReflectance,
        color: [fallbackReflectance, fallbackReflectance, fallbackReflectance],
      };
    }
  }
  const { width, height, format, data } = map;
  const cu = clampUnit(u);
  const cv = clampUnit(v);
  const fx = Math.min(width - 1, Math.max(0, cu * width - 0.5));
  const fy = Math.min(height - 1, Math.max(0, cv * height - 0.5));
  const x0 = Math.floor(fx);
  const x1 = Math.min(width - 1, x0 + 1);
  const tx = fx - x0;
  const y0 = Math.floor(fy);
  const y1 = Math.min(height - 1, y0 + 1);
  const ty = fy - y0;

  if (format === 'gray') {
    const g00 = (data[y0 * width + x0] ?? 0) / 255;
    const g10 = (data[y0 * width + x1] ?? 0) / 255;
    const g01 = (data[y1 * width + x0] ?? 0) / 255;
    const g11 = (data[y1 * width + x1] ?? 0) / 255;
    const g0 = g00 + (g10 - g00) * tx;
    const g1 = g01 + (g11 - g01) * tx;
    const g = clampUnit(g0 + (g1 - g0) * ty);
    return { reflectance: g, color: [g, g, g] };
  }

  const readChannel = (c: number) => {
    const c00 = (data[(y0 * width + x0) * 4 + c] ?? 0) / 255;
    const c10 = (data[(y0 * width + x1) * 4 + c] ?? 0) / 255;
    const c01 = (data[(y1 * width + x0) * 4 + c] ?? 0) / 255;
    const c11 = (data[(y1 * width + x1) * 4 + c] ?? 0) / 255;
    const c0 = c00 + (c10 - c00) * tx;
    const c1 = c01 + (c11 - c01) * tx;
    return clampUnit(c0 + (c1 - c0) * ty);
  };
  const r = readChannel(0);
  const g = readChannel(1);
  const b = readChannel(2);
  const a = readChannel(3);
  if (a < 1) {
    const bg =
      fallbackColor ??
      (fallbackReflectance === undefined
        ? ([0, 0, 0] as const)
        : ([fallbackReflectance, fallbackReflectance, fallbackReflectance] as const));
    const outR = r * a + bg[0] * (1 - a);
    const outG = g * a + bg[1] * (1 - a);
    const outB = b * a + bg[2] * (1 - a);
    return {
      reflectance: luminance(outR, outG, outB),
      color: [outR, outG, outB],
    };
  }
  return {
    reflectance: luminance(r, g, b),
    color: [r, g, b],
  };
}

/** Zero-allocation raster texture RGB sampler for hot rendering loops. */
export function sampleRasterTextureInto(
  map: View3DRasterTexture,
  u: number,
  v: number,
  fallbackColor: readonly [number, number, number] | undefined,
  fallbackReflectance: number | undefined,
  outRgb: [number, number, number],
): void {
  if (u < 0 || u > 1 || v < 0 || v > 1) {
    if (fallbackColor !== undefined) {
      outRgb[0] = fallbackColor[0];
      outRgb[1] = fallbackColor[1];
      outRgb[2] = fallbackColor[2];
      return;
    }
    if (fallbackReflectance !== undefined) {
      outRgb[0] = fallbackReflectance;
      outRgb[1] = fallbackReflectance;
      outRgb[2] = fallbackReflectance;
      return;
    }
  }
  const { width, height, format, data } = map;
  const cu = u < 0 ? 0 : u > 1 ? 1 : u;
  const cv = v < 0 ? 0 : v > 1 ? 1 : v;
  const fxRaw = cu * width - 0.5;
  const fyRaw = cv * height - 0.5;
  const fx = fxRaw < 0 ? 0 : fxRaw > width - 1 ? width - 1 : fxRaw;
  const fy = fyRaw < 0 ? 0 : fyRaw > height - 1 ? height - 1 : fyRaw;
  const x0 = Math.floor(fx);
  const x1 = x0 + 1 < width ? x0 + 1 : width - 1;
  const tx = fx - x0;
  const y0 = Math.floor(fy);
  const y1 = y0 + 1 < height ? y0 + 1 : height - 1;
  const ty = fy - y0;

  if (format === 'gray') {
    const row0 = y0 * width;
    const row1 = y1 * width;
    const g00 = (data[row0 + x0] ?? 0) / 255;
    const g10 = (data[row0 + x1] ?? 0) / 255;
    const g01 = (data[row1 + x0] ?? 0) / 255;
    const g11 = (data[row1 + x1] ?? 0) / 255;
    const g0 = g00 + (g10 - g00) * tx;
    const g1 = g01 + (g11 - g01) * tx;
    const g = clampUnit(g0 + (g1 - g0) * ty);
    outRgb[0] = g;
    outRgb[1] = g;
    outRgb[2] = g;
    return;
  }

  const i00 = (y0 * width + x0) * 4;
  const i10 = (y0 * width + x1) * 4;
  const i01 = (y1 * width + x0) * 4;
  const i11 = (y1 * width + x1) * 4;
  const inv255 = 1 / 255;

  const r00 = (data[i00] ?? 0) * inv255;
  const r10 = (data[i10] ?? 0) * inv255;
  const r01 = (data[i01] ?? 0) * inv255;
  const r11 = (data[i11] ?? 0) * inv255;
  const r0 = r00 + (r10 - r00) * tx;
  const r1 = r01 + (r11 - r01) * tx;
  const r = clampUnit(r0 + (r1 - r0) * ty);

  const g00 = (data[i00 + 1] ?? 0) * inv255;
  const g10 = (data[i10 + 1] ?? 0) * inv255;
  const g01 = (data[i01 + 1] ?? 0) * inv255;
  const g11 = (data[i11 + 1] ?? 0) * inv255;
  const g0 = g00 + (g10 - g00) * tx;
  const g1 = g01 + (g11 - g01) * tx;
  const g = clampUnit(g0 + (g1 - g0) * ty);

  const b00 = (data[i00 + 2] ?? 0) * inv255;
  const b10 = (data[i10 + 2] ?? 0) * inv255;
  const b01 = (data[i01 + 2] ?? 0) * inv255;
  const b11 = (data[i11 + 2] ?? 0) * inv255;
  const b0 = b00 + (b10 - b00) * tx;
  const b1 = b01 + (b11 - b01) * tx;
  const b = clampUnit(b0 + (b1 - b0) * ty);

  const a00 = data[i00 + 3] ?? 0;
  const a10 = data[i10 + 3] ?? 0;
  const a01 = data[i01 + 3] ?? 0;
  const a11 = data[i11 + 3] ?? 0;
  if ((a00 & a10 & a01 & a11) === 255) {
    outRgb[0] = r;
    outRgb[1] = g;
    outRgb[2] = b;
    return;
  }

  const fa00 = a00 * inv255;
  const fa10 = a10 * inv255;
  const fa01 = a01 * inv255;
  const fa11 = a11 * inv255;
  const a0 = fa00 + (fa10 - fa00) * tx;
  const a1 = fa01 + (fa11 - fa01) * tx;
  const a = clampUnit(a0 + (a1 - a0) * ty);

  if (a < 1) {
    const bgR = fallbackColor !== undefined ? fallbackColor[0] : (fallbackReflectance ?? 0);
    const bgG = fallbackColor !== undefined ? fallbackColor[1] : (fallbackReflectance ?? 0);
    const bgB = fallbackColor !== undefined ? fallbackColor[2] : (fallbackReflectance ?? 0);
    const invA = 1 - a;
    outRgb[0] = r * a + bgR * invA;
    outRgb[1] = g * a + bgG * invA;
    outRgb[2] = b * a + bgB * invA;
    return;
  }
  outRgb[0] = r;
  outRgb[1] = g;
  outRgb[2] = b;
}

export interface CompiledGroundOpticalTexture {
  readonly raster: View3DRasterTexture;
  readonly sizeMm: readonly [number, number];
  readonly repeat: boolean;
}

export function sampleGroundSurface(
  ground: CompiledGroundOpticalTexture,
  xMm: number,
  zMm: number,
  fallbackColor: readonly [number, number, number] | undefined,
  fallbackReflectance: number | undefined,
): { readonly reflectance: number; readonly color: readonly [number, number, number] } | undefined {
  let u = xMm / ground.sizeMm[0] + 0.5;
  let v = zMm / ground.sizeMm[1] + 0.5;
  if (ground.repeat) {
    u = ((u % 1) + 1) % 1;
    v = ((v % 1) + 1) % 1;
  } else if (u < 0 || u > 1 || v < 0 || v > 1) {
    return undefined;
  }
  return sampleRasterTexture(ground.raster, u, v, fallbackColor, fallbackReflectance);
}

/** Zero-allocation ground surface RGB sampler for hot rendering loops. */
export function sampleGroundSurfaceInto(
  ground: CompiledGroundOpticalTexture,
  xMm: number,
  zMm: number,
  fallbackColor: readonly [number, number, number] | undefined,
  fallbackReflectance: number | undefined,
  outRgb: [number, number, number],
): boolean {
  let u = xMm / ground.sizeMm[0] + 0.5;
  let v = zMm / ground.sizeMm[1] + 0.5;
  if (ground.repeat) {
    u = ((u % 1) + 1) % 1;
    v = ((v % 1) + 1) % 1;
  } else if (u < 0 || u > 1 || v < 0 || v > 1) {
    return false;
  }
  sampleRasterTextureInto(ground.raster, u, v, fallbackColor, fallbackReflectance, outRgb);
  return true;
}

export interface CompiledSceneTapeSegment {
  readonly ax: number;
  readonly ay: number;
  readonly az: number;
  readonly bx: number;
  readonly by: number;
  readonly bz: number;
  readonly lenSq: number;
}

export interface CompiledTapeGrid2D {
  readonly minX: number;
  readonly minZ: number;
  readonly invCellX: number;
  readonly invCellZ: number;
  readonly nx: number;
  readonly nz: number;
  readonly cellOffsets: Int32Array;
  readonly cellSegIndices: Int32Array;
}

export interface CompiledSceneTape {
  readonly segments: readonly CompiledSceneTapeSegment[];
  readonly grid?: CompiledTapeGrid2D;
  readonly halfWidthMm: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly color: readonly [number, number, number];
  readonly reflectance: number;
}

function distSqPointToSegment2D(
  px: number,
  pz: number,
  ax: number,
  az: number,
  dx: number,
  dz: number,
  len2Sq: number,
): number {
  let t = 0;
  if (len2Sq > 1e-6) {
    t = ((px - ax) * dx + (pz - az) * dz) / len2Sq;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
  }
  const ex = px - (ax + t * dx);
  const ez = pz - (az + t * dz);
  return ex * ex + ez * ez;
}

function buildTapeGrid2D(
  segments: readonly CompiledSceneTapeSegment[],
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  halfWidthMm: number,
): CompiledTapeGrid2D {
  const spanX = Math.max(1e-3, maxX - minX);
  const spanZ = Math.max(1e-3, maxZ - minZ);
  const targetCells = Math.min(2048, Math.max(16, segments.length * 4));
  const cellSize = Math.max(halfWidthMm * 2, Math.sqrt((spanX * spanZ) / targetCells), 1);
  const nx = Math.max(1, Math.min(64, Math.ceil(spanX / cellSize)));
  const nz = Math.max(1, Math.min(64, Math.ceil(spanZ / cellSize)));
  const cellW = spanX / nx;
  const cellH = spanZ / nz;
  const invCellX = nx / spanX;
  const invCellZ = nz / spanZ;
  const pad = halfWidthMm + Math.hypot(cellW * 0.5, cellH * 0.5) + 1e-3;
  const padSq = pad * pad;

  const cellCount = nx * nz;
  const counts = new Int32Array(cellCount);

  for (let si = 0; si < segments.length; si += 1) {
    const seg = segments[si]!;
    const sMinX = Math.min(seg.ax, seg.bx) - halfWidthMm - 1e-6;
    const sMaxX = Math.max(seg.ax, seg.bx) + halfWidthMm + 1e-6;
    const sMinZ = Math.min(seg.az, seg.bz) - halfWidthMm - 1e-6;
    const sMaxZ = Math.max(seg.az, seg.bz) + halfWidthMm + 1e-6;

    let ix0 = Math.floor((sMinX - minX) * invCellX);
    let ix1 = Math.floor((sMaxX - minX) * invCellX);
    let iz0 = Math.floor((sMinZ - minZ) * invCellZ);
    let iz1 = Math.floor((sMaxZ - minZ) * invCellZ);
    if (ix0 < 0) ix0 = 0;
    if (ix1 >= nx) ix1 = nx - 1;
    if (iz0 < 0) iz0 = 0;
    if (iz1 >= nz) iz1 = nz - 1;

    const dx2 = seg.bx - seg.ax;
    const dz2 = seg.bz - seg.az;
    const len2Sq = dx2 * dx2 + dz2 * dz2;

    for (let iz = iz0; iz <= iz1; iz += 1) {
      const cz = minZ + (iz + 0.5) * cellH;
      const row = iz * nx;
      for (let ix = ix0; ix <= ix1; ix += 1) {
        const cx = minX + (ix + 0.5) * cellW;
        if (distSqPointToSegment2D(cx, cz, seg.ax, seg.az, dx2, dz2, len2Sq) <= padSq) {
          counts[row + ix] = counts[row + ix]! + 1;
        }
      }
    }
  }

  const cellOffsets = new Int32Array(cellCount + 1);
  for (let i = 0; i < cellCount; i += 1) {
    cellOffsets[i + 1] = cellOffsets[i]! + counts[i]!;
  }
  const cellSegIndices = new Int32Array(cellOffsets[cellCount]!);
  const cursor = new Int32Array(cellCount);
  cursor.set(cellOffsets.subarray(0, cellCount));

  for (let si = 0; si < segments.length; si += 1) {
    const seg = segments[si]!;
    const sMinX = Math.min(seg.ax, seg.bx) - halfWidthMm - 1e-6;
    const sMaxX = Math.max(seg.ax, seg.bx) + halfWidthMm + 1e-6;
    const sMinZ = Math.min(seg.az, seg.bz) - halfWidthMm - 1e-6;
    const sMaxZ = Math.max(seg.az, seg.bz) + halfWidthMm + 1e-6;

    let ix0 = Math.floor((sMinX - minX) * invCellX);
    let ix1 = Math.floor((sMaxX - minX) * invCellX);
    let iz0 = Math.floor((sMinZ - minZ) * invCellZ);
    let iz1 = Math.floor((sMaxZ - minZ) * invCellZ);
    if (ix0 < 0) ix0 = 0;
    if (ix1 >= nx) ix1 = nx - 1;
    if (iz0 < 0) iz0 = 0;
    if (iz1 >= nz) iz1 = nz - 1;

    const dx2 = seg.bx - seg.ax;
    const dz2 = seg.bz - seg.az;
    const len2Sq = dx2 * dx2 + dz2 * dz2;

    for (let iz = iz0; iz <= iz1; iz += 1) {
      const cz = minZ + (iz + 0.5) * cellH;
      const row = iz * nx;
      for (let ix = ix0; ix <= ix1; ix += 1) {
        const cx = minX + (ix + 0.5) * cellW;
        if (distSqPointToSegment2D(cx, cz, seg.ax, seg.az, dx2, dz2, len2Sq) <= padSq) {
          const cell = row + ix;
          const pos = cursor[cell]!;
          cellSegIndices[pos] = si;
          cursor[cell] = pos + 1;
        }
      }
    }
  }

  return { minX, minZ, invCellX, invCellZ, nx, nz, cellOffsets, cellSegIndices };
}

function matchTapeSegmentsLinear(
  segs: readonly CompiledSceneTapeSegment[],
  xMm: number,
  yMm: number,
  zMm: number,
  maxDistSq: number,
): boolean {
  for (let si = 0; si < segs.length; si += 1) {
    const seg = segs[si]!;
    const dx = seg.bx - seg.ax;
    const dy = seg.by - seg.ay;
    const dz = seg.bz - seg.az;
    let t = 0;
    if (seg.lenSq > 1e-6) {
      t = ((xMm - seg.ax) * dx + (yMm - seg.ay) * dy + (zMm - seg.az) * dz) / seg.lenSq;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
    }
    const cx = seg.ax + t * dx;
    const cy = seg.ay + t * dy;
    const cz = seg.az + t * dz;
    if (Math.abs(yMm - cy) > 12) continue;
    const dxH = xMm - cx;
    const dzH = zMm - cz;
    if (dxH * dxH + dzH * dzH <= maxDistSq) {
      return true;
    }
  }
  return false;
}

function pointHitsTape(tape: CompiledSceneTape, xMm: number, yMm: number, zMm: number): boolean {
  const maxDistSq = tape.halfWidthMm * tape.halfWidthMm;
  const segs = tape.segments;
  const grid = tape.grid;
  if (grid === undefined) {
    return matchTapeSegmentsLinear(segs, xMm, yMm, zMm, maxDistSq);
  }
  let ix = Math.floor((xMm - grid.minX) * grid.invCellX);
  let iz = Math.floor((zMm - grid.minZ) * grid.invCellZ);
  if (ix < 0) ix = 0;
  else if (ix >= grid.nx) ix = grid.nx - 1;
  if (iz < 0) iz = 0;
  else if (iz >= grid.nz) iz = grid.nz - 1;
  const cell = iz * grid.nx + ix;
  const start = grid.cellOffsets[cell]!;
  const end = grid.cellOffsets[cell + 1]!;
  const indices = grid.cellSegIndices;
  for (let k = start; k < end; k += 1) {
    const seg = segs[indices[k]!]!;
    const dx = seg.bx - seg.ax;
    const dy = seg.by - seg.ay;
    const dz = seg.bz - seg.az;
    let t = 0;
    if (seg.lenSq > 1e-6) {
      t = ((xMm - seg.ax) * dx + (yMm - seg.ay) * dy + (zMm - seg.az) * dz) / seg.lenSq;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
    }
    const cx = seg.ax + t * dx;
    const cy = seg.ay + t * dy;
    const cz = seg.az + t * dz;
    if (Math.abs(yMm - cy) > 12) continue;
    const dxH = xMm - cx;
    const dzH = zMm - cz;
    if (dxH * dxH + dzH * dzH <= maxDistSq) {
      return true;
    }
  }
  return false;
}

export function compileSceneTapes(
  paths: readonly Scene3DPath[] | undefined,
): readonly CompiledSceneTape[] {
  if (paths === undefined || paths.length === 0) return [];
  const compiled: CompiledSceneTape[] = [];
  for (const path of paths) {
    if (path.kind !== 'tape') continue;
    const pts = sampleScene3DPathPoints(path);
    if (pts.length < 2) continue;
    const halfWidthMm = (path.widthMm ?? 20) * 0.5;
    const color = parseHexRgb(path.color ?? '#18181b');
    const reflectance = path.reflectance ?? luminance(color[0], color[1], color[2]);
    const segments: CompiledSceneTapeSegment[] = [];
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    const segCount = path.closed ? pts.length : pts.length - 1;
    for (let i = 0; i < segCount; i += 1) {
      const a = pts[i]!;
      const b = pts[(i + 1) % pts.length]!;
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const dz = b[2] - a[2];
      const lenSq = dx * dx + dy * dy + dz * dz;
      segments.push({ ax: a[0], ay: a[1], az: a[2], bx: b[0], by: b[1], bz: b[2], lenSq });
      minX = Math.min(minX, a[0], b[0]);
      maxX = Math.max(maxX, a[0], b[0]);
      minY = Math.min(minY, a[1], b[1]);
      maxY = Math.max(maxY, a[1], b[1]);
      minZ = Math.min(minZ, a[2], b[2]);
      maxZ = Math.max(maxZ, a[2], b[2]);
    }
    if (segments.length === 0) continue;
    const tapeMinX = minX - halfWidthMm;
    const tapeMaxX = maxX + halfWidthMm;
    const tapeMinZ = minZ - halfWidthMm;
    const tapeMaxZ = maxZ + halfWidthMm;
    const grid =
      segments.length > 4
        ? buildTapeGrid2D(segments, tapeMinX, tapeMaxX, tapeMinZ, tapeMaxZ, halfWidthMm)
        : undefined;
    compiled.push({
      segments,
      ...(grid === undefined ? {} : { grid }),
      halfWidthMm,
      minX: tapeMinX,
      maxX: tapeMaxX,
      minY: minY - 12,
      maxY: maxY + 12,
      minZ: tapeMinZ,
      maxZ: tapeMaxZ,
      color,
      reflectance,
    });
  }
  return compiled;
}

export function sampleSceneTapes(
  tapes: readonly CompiledSceneTape[],
  xMm: number,
  yMm: number,
  zMm: number,
): { readonly reflectance: number; readonly color: readonly [number, number, number] } | undefined {
  for (let ti = tapes.length - 1; ti >= 0; ti -= 1) {
    const tape = tapes[ti]!;
    if (
      xMm < tape.minX ||
      xMm > tape.maxX ||
      yMm < tape.minY ||
      yMm > tape.maxY ||
      zMm < tape.minZ ||
      zMm > tape.maxZ
    ) {
      continue;
    }
    if (pointHitsTape(tape, xMm, yMm, zMm)) {
      return { reflectance: tape.reflectance, color: tape.color };
    }
  }
  return undefined;
}

/** Zero-allocation scene tape RGB sampler for hot rendering loops. */
export function sampleSceneTapesInto(
  tapes: readonly CompiledSceneTape[],
  xMm: number,
  yMm: number,
  zMm: number,
  outRgb: [number, number, number],
): boolean {
  for (let ti = tapes.length - 1; ti >= 0; ti -= 1) {
    const tape = tapes[ti]!;
    if (
      xMm < tape.minX ||
      xMm > tape.maxX ||
      yMm < tape.minY ||
      yMm > tape.maxY ||
      zMm < tape.minZ ||
      zMm > tape.maxZ
    ) {
      continue;
    }
    if (pointHitsTape(tape, xMm, yMm, zMm)) {
      outRgb[0] = tape.color[0];
      outRgb[1] = tape.color[1];
      outRgb[2] = tape.color[2];
      return true;
    }
  }
  return false;
}

export function buildOpticalSampler(
  isZAligned: boolean,
  surface: View3DOpticalSurface,
  sizeMm: readonly [number, number] | undefined,
): CompiledOpticalSampler {
  const { color, reflectance, map } = surface;
  const fallbackColor = color === undefined ? undefined : parseHexRgb(color);
  const fallbackReflectance =
    reflectance !== undefined
      ? reflectance
      : fallbackColor !== undefined
        ? luminance(fallbackColor[0], fallbackColor[1], fallbackColor[2])
        : undefined;
  return {
    isZAligned,
    map,
    sizeMm,
    fallbackColor,
    fallbackReflectance,
  };
}
