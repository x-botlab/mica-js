import type { TimePs } from '@mica-js/core';
import { sampleScene3DPathPoints, type Scene3DPath } from '@mica-js/document/scene-3d';

export type Vec3 = readonly [number, number, number];
export type QuatXyzw = readonly [number, number, number, number];

export interface Scene3DEulerAngles {
  readonly pitch: number;
  readonly yaw: number;
  readonly roll: number;
}

export interface Scene3DSamplePoint<T = number> {
  readonly simTime: TimePs;
  readonly value: T;
}

export interface Scene3DPathDeviation {
  readonly maxMm: number;
  readonly rmsMm: number;
  readonly meanMm: number;
}

const RAD_TO_DEG = 180 / Math.PI;
const DEG_TO_RAD = Math.PI / 180;

function clampUnit(value: number): number {
  return Math.max(-1, Math.min(1, value));
}

export function normalizeQuat(q: QuatXyzw): QuatXyzw {
  const norm = Math.hypot(q[0], q[1], q[2], q[3]);
  if (norm === 0 || !Number.isFinite(norm)) return [0, 0, 0, 1];
  return [q[0] / norm, q[1] / norm, q[2] / norm, q[3] / norm];
}

/** Hamilton product `a * b` for `[x, y, z, w]` unit quaternions. */
export function composeQuat(a: QuatXyzw, b: QuatXyzw): QuatXyzw {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return normalizeQuat([
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ]);
}

/** Builds a unit quaternion `[x, y, z, w]` from intrinsic YXZ Euler angles (radians) in Mica world (`+Y` up, `+Z` forward). */
export function quatFromEulerYxzRad(pitch: number, yaw: number, roll: number): QuatXyzw {
  const hy = yaw * 0.5;
  const hx = pitch * 0.5;
  const hz = roll * 0.5;
  const cy = Math.cos(hy);
  const sy = Math.sin(hy);
  const cx = Math.cos(hx);
  const sx = Math.sin(hx);
  const cz = Math.cos(hz);
  const sz = Math.sin(hz);
  return normalizeQuat([
    cy * sx * cz + sy * cx * sz,
    sy * cx * cz - cy * sx * sz,
    cy * cx * sz - sy * sx * cz,
    cy * cx * cz + sy * sx * sz,
  ]);
}

/** Builds a unit quaternion `[x, y, z, w]` from intrinsic YXZ Euler angles in degrees. */
export function quatFromEulerYxzDeg(pitchDeg: number, yawDeg: number, rollDeg: number): QuatXyzw {
  return quatFromEulerYxzRad(pitchDeg * DEG_TO_RAD, yawDeg * DEG_TO_RAD, rollDeg * DEG_TO_RAD);
}

/**
 * Decomposes a `[x, y, z, w]` quaternion into intrinsic YXZ Euler angles (radians):
 * `yaw` around `+Y`, `pitch` around `+X`, `roll` around `+Z`.
 */
export function quatToEulerRad(q: QuatXyzw): Scene3DEulerAngles {
  const [x, y, z, w] = normalizeQuat(q);
  const sinPitch = clampUnit(2 * (w * x - y * z));
  const pitch = Math.asin(sinPitch);
  if (Math.abs(sinPitch) >= 1 - 1e-6) {
    const sign = sinPitch >= 0 ? 1 : -1;
    const yaw = Math.atan2(sign * 2 * (x * y - w * z), 1 - 2 * (y * y + z * z));
    return { pitch, yaw, roll: 0 };
  }
  const yaw = Math.atan2(2 * (w * y + x * z), 1 - 2 * (x * x + y * y));
  const roll = Math.atan2(2 * (w * z + x * y), 1 - 2 * (x * x + z * z));
  return { pitch, yaw, roll };
}

/** Decomposes a `[x, y, z, w]` quaternion into intrinsic YXZ Euler angles in degrees. */
export function quatToEulerDeg(q: QuatXyzw): Scene3DEulerAngles {
  const rad = quatToEulerRad(q);
  return {
    pitch: rad.pitch * RAD_TO_DEG,
    yaw: rad.yaw * RAD_TO_DEG,
    roll: rad.roll * RAD_TO_DEG,
  };
}

/** Angle in `[0, pi]` between the body's local `+Y` axis and world `+Y`. */
export function tiltAngleRad(q: QuatXyzw): number {
  const [x, , z] = normalizeQuat(q);
  return Math.acos(clampUnit(1 - 2 * (x * x + z * z)));
}

export function distanceMm(a: Vec3, b: Vec3): number {
  return Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
}

export function distanceXZMm(a: Vec3, b: Vec3): number {
  return Math.hypot(b[0] - a[0], b[2] - a[2]);
}

export function peakAbs(series: readonly Scene3DSamplePoint<number>[]): number {
  if (series.length === 0) throw new RangeError('Cannot compute peakAbs of an empty series');
  let peak = 0;
  for (const point of series) {
    const abs = Math.abs(point.value);
    if (abs > peak) peak = abs;
  }
  return peak;
}

export function minValue(series: readonly Scene3DSamplePoint<number>[]): number {
  if (series.length === 0) throw new RangeError('Cannot compute minValue of an empty series');
  let min = Infinity;
  for (const point of series) {
    if (point.value < min) min = point.value;
  }
  return min;
}

export function maxValue(series: readonly Scene3DSamplePoint<number>[]): number {
  if (series.length === 0) throw new RangeError('Cannot compute maxValue of an empty series');
  let max = -Infinity;
  for (const point of series) {
    if (point.value > max) max = point.value;
  }
  return max;
}

export function overshoot(
  series: readonly Scene3DSamplePoint<number>[],
  target: number,
  options: { readonly initial?: number; readonly after?: TimePs } = {},
): number {
  const filtered =
    options.after === undefined
      ? series
      : series.filter((point) => point.simTime >= options.after!);
  if (filtered.length === 0) {
    throw new RangeError('Cannot compute overshoot of an empty series');
  }
  const initial = options.initial ?? filtered[0]!.value;
  const direction = Math.sign(target - initial);
  let best = 0;
  for (const point of filtered) {
    const signedExcursion =
      direction === 0 ? Math.abs(point.value - target) : (point.value - target) * direction;
    if (signedExcursion > best) best = signedExcursion;
  }
  return best;
}

/**
 * Returns the earliest `simTime` at or after `options.after` from which every remaining sample
 * stays within `|value - target| <= options.band`, or `undefined` if never settled.
 */
export function settlingTime(
  series: readonly Scene3DSamplePoint<number>[],
  target: number,
  options: { readonly band: number; readonly after?: TimePs },
): TimePs | undefined {
  if (!Number.isFinite(options.band) || options.band < 0) {
    throw new RangeError('Settling band must be a finite non-negative number');
  }
  const filtered =
    options.after === undefined
      ? series
      : series.filter((point) => point.simTime >= options.after!);
  if (filtered.length === 0) return undefined;
  let lastOutsideIndex = -1;
  for (let i = filtered.length - 1; i >= 0; i -= 1) {
    if (Math.abs(filtered[i]!.value - target) > options.band) {
      lastOutsideIndex = i;
      break;
    }
  }
  const settledIndex = lastOutsideIndex + 1;
  return settledIndex < filtered.length ? filtered[settledIndex]!.simTime : undefined;
}

export function steadyStateError(
  series: readonly Scene3DSamplePoint<number>[],
  target: number,
  options: { readonly window?: TimePs } = {},
): number {
  if (series.length === 0) {
    throw new RangeError('Cannot compute steadyStateError of an empty series');
  }
  const windowPs = options.window;
  const endTime = series[series.length - 1]!.simTime;
  const subset =
    windowPs === undefined ? series : series.filter((point) => point.simTime >= endTime - windowPs);
  const samples = subset.length > 0 ? subset : [series[series.length - 1]!];
  let sum = 0;
  for (const point of samples) {
    sum += Math.abs(point.value - target);
  }
  return sum / samples.length;
}

function pointToSegmentDistSq(
  px: number,
  py: number,
  pz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const dz = bz - az;
  const lenSq = dx * dx + dy * dy + dz * dz;
  if (lenSq <= 1e-12) {
    const ex = px - ax;
    const ey = py - ay;
    const ez = pz - az;
    return ex * ex + ey * ey + ez * ez;
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy + (pz - az) * dz) / lenSq));
  const cx = ax + dx * t - px;
  const cy = ay + dy * t - py;
  const cz = az + dz * t - pz;
  return cx * cx + cy * cy + cz * cz;
}

/** Computes max, RMS, and mean Euclidean deviation (mm) from sampled 3D points to a `Scene3DPath`. */
export function deviationFromPath(
  points: readonly Vec3[],
  path: Scene3DPath,
  options: { readonly plane?: 'xz' | '3d'; readonly stepMm?: number } = {},
): Scene3DPathDeviation {
  if (points.length === 0) {
    throw new RangeError('Cannot compute deviationFromPath of an empty point list');
  }
  const polyline = sampleScene3DPathPoints(path, options.stepMm);
  if (polyline.length === 0) {
    throw new RangeError('Scene3DPath has no sampleable points');
  }
  const xzOnly = (options.plane ?? 'xz') === 'xz';
  const segCount = polyline.length === 1 ? 1 : polyline.length - 1;
  let maxMm = 0;
  let sumMm = 0;
  let sumSq = 0;
  for (const point of points) {
    const px = point[0];
    const py = xzOnly ? 0 : point[1];
    const pz = point[2];
    let minSq = Infinity;
    for (let i = 0; i < segCount; i += 1) {
      const a = polyline[i]!;
      const b = polyline.length === 1 ? a : polyline[i + 1]!;
      const sq = pointToSegmentDistSq(
        px,
        py,
        pz,
        a[0],
        xzOnly ? 0 : a[1],
        a[2],
        b[0],
        xzOnly ? 0 : b[1],
        b[2],
      );
      if (sq < minSq) minSq = sq;
    }
    const dist = Math.sqrt(minSq);
    if (dist > maxMm) maxMm = dist;
    sumMm += dist;
    sumSq += minSq;
  }
  return {
    maxMm,
    meanMm: sumMm / points.length,
    rmsMm: Math.sqrt(sumSq / points.length),
  };
}
