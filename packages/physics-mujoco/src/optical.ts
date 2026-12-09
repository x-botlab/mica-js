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
