import type { Scene3DPath } from './types';

export type Scene3DPoint3 = readonly [number, number, number];

function dist3(a: Scene3DPoint3, b: Scene3DPoint3): number {
  return Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
}

function catmullRomCoord(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
}

/**
 * Evaluates a smoothed polyline along `pointsMm` using centripetal-style uniform Catmull-Rom
 * segments spaced roughly every `stepMm`. Returns a copy of `pointsMm` when fewer than 3 points.
 */
export function smoothScene3DPathPoints(
  pointsMm: readonly Scene3DPoint3[],
  closed = false,
  stepMm = 20,
): readonly Scene3DPoint3[] {
  const n = pointsMm.length;
  if (n < 2) return pointsMm;
  if (n === 2) {
    const a = pointsMm[0]!;
    const b = pointsMm[1]!;
    const segLen = dist3(a, b);
    const steps = Math.max(1, Math.ceil(segLen / Math.max(2, stepMm)));
    if (steps <= 1) return pointsMm;
    const out: Scene3DPoint3[] = [a];
    for (let s = 1; s < steps; s += 1) {
      const t = s / steps;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]);
    }
    out.push(b);
    return out;
  }

  const out: Scene3DPoint3[] = [];
  const segCount = closed ? n : n - 1;
  const clampedStep = Math.max(2, stepMm);

  for (let i = 0; i < segCount; i += 1) {
    const p1 = pointsMm[i % n]!;
    const p2 = pointsMm[(i + 1) % n]!;
    const p0 = closed
      ? pointsMm[(i - 1 + n) % n]!
      : i === 0
        ? ([2 * p1[0] - p2[0], 2 * p1[1] - p2[1], 2 * p1[2] - p2[2]] as const)
        : pointsMm[i - 1]!;
    const p3 = closed
      ? pointsMm[(i + 2) % n]!
      : i + 2 < n
        ? pointsMm[i + 2]!
        : ([2 * p2[0] - p1[0], 2 * p2[1] - p1[1], 2 * p2[2] - p1[2]] as const);

    const chord = dist3(p1, p2);
    const steps = Math.max(2, Math.min(48, Math.ceil(chord / clampedStep)));
    if (i === 0) out.push(p1);
    for (let s = 1; s <= steps; s += 1) {
      if (closed && i === segCount - 1 && s === steps) break;
      const t = s / steps;
      out.push([
        catmullRomCoord(p0[0], p1[0], p2[0], p3[0], t),
        catmullRomCoord(p0[1], p1[1], p2[1], p3[1], t),
        catmullRomCoord(p0[2], p1[2], p2[2], p3[2], t),
      ]);
    }
  }
  return out;
}

/**
 * Returns the dense 3D polyline used for rendering and simulation: prefers editor-draped
 * `sampledPointsMm` when present, otherwise smooths `pointsMm` when curve smoothing applies.
 */
export function sampleScene3DPathPoints(path: Scene3DPath, stepMm = 20): readonly Scene3DPoint3[] {
  if (path.sampledPointsMm !== undefined && path.sampledPointsMm.length >= 2) {
    return path.sampledPointsMm;
  }
  const smooth = path.smooth ?? path.kind !== 'wall';
  return smooth
    ? smoothScene3DPathPoints(path.pointsMm, Boolean(path.closed), stepMm)
    : path.pointsMm;
}
