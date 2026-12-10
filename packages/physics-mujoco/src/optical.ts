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

export interface CompiledSceneTapeSegment {
  readonly ax: number;
  readonly ay: number;
  readonly az: number;
  readonly bx: number;
  readonly by: number;
  readonly bz: number;
  readonly lenSq: number;
}

export interface CompiledSceneTape {
  readonly segments: readonly CompiledSceneTapeSegment[];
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
    compiled.push({
      segments,
      halfWidthMm,
      minX: minX - halfWidthMm,
      maxX: maxX + halfWidthMm,
      minY: minY - 12,
      maxY: maxY + 12,
      minZ: minZ - halfWidthMm,
      maxZ: maxZ + halfWidthMm,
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
    const maxDistSq = tape.halfWidthMm * tape.halfWidthMm;
    for (const seg of tape.segments) {
      const dx = seg.bx - seg.ax;
      const dy = seg.by - seg.ay;
      const dz = seg.bz - seg.az;
      const t =
        seg.lenSq > 1e-6
          ? Math.min(
              1,
              Math.max(
                0,
                ((xMm - seg.ax) * dx + (yMm - seg.ay) * dy + (zMm - seg.az) * dz) / seg.lenSq,
              ),
            )
          : 0;
      const cx = seg.ax + t * dx;
      const cy = seg.ay + t * dy;
      const cz = seg.az + t * dz;
      if (Math.abs(yMm - cy) > 12) continue;
      const horizSq = (xMm - cx) * (xMm - cx) + (zMm - cz) * (zMm - cz);
      if (horizSq <= maxDistSq) {
        return { reflectance: tape.reflectance, color: tape.color };
      }
    }
  }
  return undefined;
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
