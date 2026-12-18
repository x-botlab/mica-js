import type { View3DCameraLens } from '@mica-js/sdk/view3d';

export interface CompiledCameraTileCones {
  readonly tileSize: 8;
  readonly tileCols: number;
  readonly tileRows: number;
  readonly validCounts: Uint8Array;
  readonly axisX: Float32Array;
  readonly axisY: Float32Array;
  readonly axisZ: Float32Array;
  readonly cosHalfAngle: Float32Array;
  readonly sinHalfAngle: Float32Array;
  readonly minRz: Float32Array;
  readonly maxRz: Float32Array;
}

export interface CompiledCameraSuperTileCones {
  /** Number of 8x8 tiles per super-tile along each axis (4 => 32x32 pixels). */
  readonly tileSpan: 4;
  readonly superCols: number;
  readonly superRows: number;
  readonly validTileCounts: Uint8Array;
  readonly axisX: Float32Array;
  readonly axisY: Float32Array;
  readonly axisZ: Float32Array;
  readonly cosHalfAngle: Float32Array;
  readonly sinHalfAngle: Float32Array;
  readonly minRz: Float32Array;
  readonly maxRz: Float32Array;
}

export interface CompiledCameraRayTable {
  /** Per-pixel unit ray direction [rx, ry, rz] in camera-local frame (+rx right, +ry up, +rz forward). */
  readonly rayDirs: Float64Array;
  /** SoA unit ray X components in camera-local frame. */
  readonly rayX: Float32Array;
  /** SoA unit ray Y components in camera-local frame. */
  readonly rayY: Float32Array;
  /** SoA unit ray Z components in camera-local frame. */
  readonly rayZ: Float32Array;
  /** Precomputed 8x8 pixel tile bounding cones in camera-local space. */
  readonly tiles: CompiledCameraTileCones;
  /** Precomputed 32x32 pixel super-tile (4x4 child tiles) bounding cones for 2-level hierarchical BVH culling. */
  readonly superTiles: CompiledCameraSuperTileCones;
  /** Allocated only when at least one pixel is masked out (circularMask / max angle / non-monotone foldback). */
  readonly validMask?: Uint8Array;
  /** Allocated only when `vignette > 0`, gains in [0, 1]. */
  readonly vignetteGain?: Float32Array;
  /** True for fisheye (radial clipping & radial depth); false for pinhole/brown-conrady (planar Z). */
  readonly radialDepth: boolean;
  /** Minimum rz across all valid pixels (cos of maximum half-FOV cone angle). */
  readonly minRz: number;
  /** Maximum rz across all valid pixels. */
  readonly maxRz: number;
  readonly validPixelCount: number;
}

export interface CameraRayTableSpec {
  readonly width: number;
  readonly height: number;
  readonly fovDeg: number;
  readonly lens?: View3DCameraLens;
}

const THETA_HARD_MAX_RAD = (175 * Math.PI) / 180;
const NEWTON_TOL = 1e-7;
const NEWTON_TOL_SQ = NEWTON_TOL * NEWTON_TOL;
const BROWN_MAX_ITERS = 32;
const BROWN_MAX_RADIUS = 1e4;
const FISHEYE_MAX_ITERS = 32;

function kbThetaD(theta: number, k1: number, k2: number, k3: number, k4: number): number {
  const t2 = theta * theta;
  return theta * (1 + t2 * (k1 + t2 * (k2 + t2 * (k3 + t2 * k4))));
}

function kbThetaDPrime(theta: number, k1: number, k2: number, k3: number, k4: number): number {
  const t2 = theta * theta;
  return 1 + t2 * (3 * k1 + t2 * (5 * k2 + t2 * (7 * k3 + t2 * 9 * k4)));
}

function findFisheyeCriticalTheta(k1: number, k2: number, k3: number, k4: number): number {
  const steps = 512;
  let prevTheta = 0;
  for (let i = 1; i <= steps; i += 1) {
    const theta = (THETA_HARD_MAX_RAD * i) / steps;
    if (kbThetaDPrime(theta, k1, k2, k3, k4) <= 1e-7) {
      let lo = prevTheta;
      let hi = theta;
      for (let b = 0; b < 30; b += 1) {
        const mid = 0.5 * (lo + hi);
        if (kbThetaDPrime(mid, k1, k2, k3, k4) > 1e-7) {
          lo = mid;
        } else {
          hi = mid;
        }
      }
      return lo;
    }
    prevTheta = theta;
  }
  return THETA_HARD_MAX_RAD;
}

function solveFisheyeTheta(
  rd: number,
  thetaCrit: number,
  k1: number,
  k2: number,
  k3: number,
  k4: number,
): number | undefined {
  if (rd <= 0) return 0;
  let lo = 0;
  let hi = thetaCrit;
  let theta = Math.min(thetaCrit, rd);
  for (let iter = 0; iter < FISHEYE_MAX_ITERS; iter += 1) {
    const f = kbThetaD(theta, k1, k2, k3, k4) - rd;
    if (Math.abs(f) <= 1e-10) {
      return theta;
    }
    if (f < 0) {
      lo = theta;
    } else {
      hi = theta;
    }
    const df = kbThetaDPrime(theta, k1, k2, k3, k4);
    let next = df > 1e-9 ? theta - f / df : 0.5 * (lo + hi);
    if (!(next > lo && next < hi)) {
      next = 0.5 * (lo + hi);
    }
    if (Math.abs(next - theta) <= 1e-11) {
      return next;
    }
    theta = next;
  }
  return Math.abs(kbThetaD(theta, k1, k2, k3, k4) - rd) <= 1e-6 ? theta : undefined;
}

interface BrownConradyState {
  xu: number;
  yu: number;
}

function evalBrownConradyResidualAndJac(
  xu: number,
  yu: number,
  xd: number,
  yd: number,
  k1: number,
  k2: number,
  k3: number,
  p1: number,
  p2: number,
): {
  ex: number;
  ey: number;
  errSq: number;
  j00: number;
  j01: number;
  j10: number;
  j11: number;
  det: number;
  trace: number;
} {
  const x2 = xu * xu;
  const y2 = yu * yu;
  const xy = xu * yu;
  const r2 = x2 + y2;
  const r4 = r2 * r2;
  const r6 = r4 * r2;
  const radial = 1 + k1 * r2 + k2 * r4 + k3 * r6;
  const dradialDr2 = k1 + 2 * k2 * r2 + 3 * k3 * r4;

  const fx = xu * radial + 2 * p1 * xy + p2 * (r2 + 2 * x2);
  const fy = yu * radial + p1 * (r2 + 2 * y2) + 2 * p2 * xy;
  const ex = fx - xd;
  const ey = fy - yd;

  const j00 = radial + 2 * x2 * dradialDr2 + 2 * p1 * yu + 6 * p2 * xu;
  const j01 = 2 * xy * dradialDr2 + 2 * p1 * xu + 2 * p2 * yu;
  const j10 = j01;
  const j11 = radial + 2 * y2 * dradialDr2 + 6 * p1 * yu + 2 * p2 * xu;

  return {
    ex,
    ey,
    errSq: ex * ex + ey * ey,
    j00,
    j01,
    j10,
    j11,
    det: j00 * j11 - j01 * j10,
    trace: j00 + j11,
  };
}

function isBrownOrientationPreserving(
  xu: number,
  yu: number,
  k1: number,
  k2: number,
  k3: number,
  p1: number,
  p2: number,
): boolean {
  const r = evalBrownConradyResidualAndJac(xu, yu, 0, 0, k1, k2, k3, p1, p2);
  return Number.isFinite(r.det) && Number.isFinite(r.trace) && r.det > 1e-6 && r.trace > 1e-6;
}

function solveBrownConradyUndistort(
  xd: number,
  yd: number,
  k1: number,
  k2: number,
  k3: number,
  p1: number,
  p2: number,
  out: BrownConradyState,
): boolean {
  // Start at (xd, yd) only if both it and midpoint lie in the orientation-preserving main branch;
  // otherwise continue safely from the optical center (0, 0).
  let xu = 0;
  let yu = 0;
  if (
    isBrownOrientationPreserving(0.5 * xd, 0.5 * yd, k1, k2, k3, p1, p2) &&
    isBrownOrientationPreserving(xd, yd, k1, k2, k3, p1, p2)
  ) {
    xu = xd;
    yu = yd;
  }

  let cur = evalBrownConradyResidualAndJac(xu, yu, xd, yd, k1, k2, k3, p1, p2);
  if (cur.det <= 1e-6 || cur.trace <= 1e-6) {
    return false;
  }

  for (let iter = 0; iter < BROWN_MAX_ITERS; iter += 1) {
    if (cur.errSq <= NEWTON_TOL_SQ) {
      break;
    }
    const invDet = 1 / cur.det;
    const stepX = (cur.j11 * cur.ex - cur.j01 * cur.ey) * invDet;
    const stepY = (-cur.j10 * cur.ex + cur.j00 * cur.ey) * invDet;
    if (!Number.isFinite(stepX) || !Number.isFinite(stepY)) {
      return false;
    }

    let accepted = false;
    let alpha = 1;
    for (let ls = 0; ls < 12; ls += 1) {
      const candX = xu - alpha * stepX;
      const candY = yu - alpha * stepY;
      if (candX * candX + candY * candY <= BROWN_MAX_RADIUS * BROWN_MAX_RADIUS) {
        const cand = evalBrownConradyResidualAndJac(candX, candY, xd, yd, k1, k2, k3, p1, p2);
        if (cand.det > 1e-6 && cand.trace > 1e-6 && cand.errSq < cur.errSq) {
          xu = candX;
          yu = candY;
          cur = cand;
          accepted = true;
          break;
        }
      }
      alpha *= 0.5;
    }
    if (!accepted) {
      return false;
    }
  }

  if (cur.errSq > 1e-10) {
    return false;
  }
  if (xu * xu + yu * yu > BROWN_MAX_RADIUS * BROWN_MAX_RADIUS) {
    return false;
  }

  // Verify the entire ray from center to (xu, yu) remains in the orientation-preserving branch.
  for (const t of [0.25, 0.5, 0.75, 1.0]) {
    if (!isBrownOrientationPreserving(t * xu, t * yu, k1, k2, k3, p1, p2)) {
      return false;
    }
  }

  out.xu = xu;
  out.yu = yu;
  return true;
}

const RAY_TABLE_CACHE_LIMIT = 64;
const rayTableCache = new Map<string, CompiledCameraRayTable>();

function buildRayTableCacheKey(spec: CameraRayTableSpec): string {
  const { width, height, fovDeg, lens } = spec;
  const model = lens?.model ?? 'pinhole';
  const fovAxis = lens?.fovAxis ?? 'vertical';
  const k1 = lens?.k1 ?? 0;
  const k2 = lens?.k2 ?? 0;
  const k3 = lens?.k3 ?? 0;
  const k4 = lens?.k4 ?? 0;
  const p1 = lens?.p1 ?? 0;
  const p2 = lens?.p2 ?? 0;
  const dxOff = lens?.principalOffset?.[0] ?? 0;
  const dyOff = lens?.principalOffset?.[1] ?? 0;
  const vignette = lens?.vignette ?? 0;
  const circularMask = lens?.circularMask ?? false;
  return `${width}|${height}|${fovDeg}|${model}|${fovAxis}|${k1}|${k2}|${k3}|${k4}|${p1}|${p2}|${dxOff}|${dyOff}|${vignette}|${circularMask ? 1 : 0}`;
}

function buildCameraTileCones(
  width: number,
  height: number,
  rayX: Float32Array,
  rayY: Float32Array,
  rayZ: Float32Array,
  validMask: Uint8Array | undefined,
  radialDepth: boolean,
): CompiledCameraTileCones {
  const tileSize = 8 as const;
  const tileCols = Math.ceil(width / tileSize);
  const tileRows = Math.ceil(height / tileSize);
  const tileCount = tileCols * tileRows;

  const validCounts = new Uint8Array(tileCount);
  const axisX = new Float32Array(tileCount);
  const axisY = new Float32Array(tileCount);
  const axisZ = new Float32Array(tileCount);
  const cosHalfAngle = new Float32Array(tileCount);
  const sinHalfAngle = new Float32Array(tileCount);
  const minRz = new Float32Array(tileCount);
  const maxRz = new Float32Array(tileCount);

  for (let ty = 0; ty < tileRows; ty += 1) {
    const y0 = ty * tileSize;
    const y1 = Math.min(height, y0 + tileSize);
    for (let tx = 0; tx < tileCols; tx += 1) {
      const x0 = tx * tileSize;
      const x1 = Math.min(width, x0 + tileSize);
      const ti = ty * tileCols + tx;

      let count = 0;
      let sx = 0;
      let sy = 0;
      let sz = 0;
      let tMinRz = 1;
      let tMaxRz = -1;
      let firstRx = 0;
      let firstRy = 0;
      let firstRz = 1;

      for (let py = y0; py < y1; py += 1) {
        const row = py * width;
        for (let px = x0; px < x1; px += 1) {
          const idx = row + px;
          if (validMask !== undefined && validMask[idx] === 0) continue;
          const rx = rayX[idx]!;
          const ry = rayY[idx]!;
          const rz = rayZ[idx]!;
          if (count === 0) {
            firstRx = rx;
            firstRy = ry;
            firstRz = rz;
          }
          count += 1;
          sx += rx;
          sy += ry;
          sz += rz;
          if (rz < tMinRz) tMinRz = rz;
          if (rz > tMaxRz) tMaxRz = rz;
        }
      }

      validCounts[ti] = count;
      if (count === 0) {
        axisZ[ti] = 1;
        cosHalfAngle[ti] = 1;
        sinHalfAngle[ti] = 0;
        minRz[ti] = 1;
        maxRz[ti] = 1;
        continue;
      }

      const len = Math.hypot(sx, sy, sz);
      let ax = firstRx;
      let ay = firstRy;
      let az = firstRz;
      if (len > 1e-12) {
        const inv = 1 / len;
        ax = sx * inv;
        ay = sy * inv;
        az = sz * inv;
      }

      // Store quantized f32 axis, then measure minDot against the exact f32 axis + rays.
      axisX[ti] = ax;
      axisY[ti] = ay;
      axisZ[ti] = az;
      const qax = axisX[ti]!;
      const qay = axisY[ti]!;
      const qaz = axisZ[ti]!;

      let minDot = 1;
      for (let py = y0; py < y1; py += 1) {
        const row = py * width;
        for (let px = x0; px < x1; px += 1) {
          const idx = row + px;
          if (validMask !== undefined && validMask[idx] === 0) continue;
          const dot = rayX[idx]! * qax + rayY[idx]! * qay + rayZ[idx]! * qaz;
          if (dot < minDot) minDot = dot;
        }
      }

      const cosA = Math.max(-1, Math.min(1, minDot - 1e-4));
      cosHalfAngle[ti] = cosA;
      sinHalfAngle[ti] = Math.sqrt(Math.max(0, 1 - cosA * cosA));
      minRz[ti] = radialDepth ? tMinRz - 1e-5 : Math.max(1e-6, tMinRz - 1e-5);
      maxRz[ti] = tMaxRz + 1e-5;
    }
  }

  return {
    tileSize,
    tileCols,
    tileRows,
    validCounts,
    axisX,
    axisY,
    axisZ,
    cosHalfAngle,
    sinHalfAngle,
    minRz,
    maxRz,
  };
}

function buildCameraSuperTileCones(
  tiles: CompiledCameraTileCones,
  radialDepth: boolean,
): CompiledCameraSuperTileCones {
  const tileSpan = 4 as const;
  const { tileCols, tileRows } = tiles;
  const superCols = Math.ceil(tileCols / tileSpan);
  const superRows = Math.ceil(tileRows / tileSpan);
  const superCount = superCols * superRows;

  const validTileCounts = new Uint8Array(superCount);
  const axisX = new Float32Array(superCount);
  const axisY = new Float32Array(superCount);
  const axisZ = new Float32Array(superCount);
  const cosHalfAngle = new Float32Array(superCount);
  const sinHalfAngle = new Float32Array(superCount);
  const minRz = new Float32Array(superCount);
  const maxRz = new Float32Array(superCount);

  for (let sty = 0; sty < superRows; sty += 1) {
    const ty0 = sty * tileSpan;
    const ty1 = Math.min(tileRows, ty0 + tileSpan);
    for (let stx = 0; stx < superCols; stx += 1) {
      const tx0 = stx * tileSpan;
      const tx1 = Math.min(tileCols, tx0 + tileSpan);
      const si = sty * superCols + stx;

      let count = 0;
      let sx = 0;
      let sy = 0;
      let sz = 0;
      let sMinRz = 1;
      let sMaxRz = -1;
      let firstAx = 0;
      let firstAy = 0;
      let firstAz = 1;

      for (let ty = ty0; ty < ty1; ty += 1) {
        const row = ty * tileCols;
        for (let tx = tx0; tx < tx1; tx += 1) {
          const ti = row + tx;
          if (tiles.validCounts[ti] === 0) continue;
          const ax = tiles.axisX[ti]!;
          const ay = tiles.axisY[ti]!;
          const az = tiles.axisZ[ti]!;
          if (count === 0) {
            firstAx = ax;
            firstAy = ay;
            firstAz = az;
          }
          count += 1;
          sx += ax;
          sy += ay;
          sz += az;
          const cMin = tiles.minRz[ti]!;
          const cMax = tiles.maxRz[ti]!;
          if (cMin < sMinRz) sMinRz = cMin;
          if (cMax > sMaxRz) sMaxRz = cMax;
        }
      }

      validTileCounts[si] = count;
      if (count === 0) {
        axisZ[si] = 1;
        cosHalfAngle[si] = 1;
        sinHalfAngle[si] = 0;
        minRz[si] = 1;
        maxRz[si] = 1;
        continue;
      }

      const len = Math.hypot(sx, sy, sz);
      let ax = firstAx;
      let ay = firstAy;
      let az = firstAz;
      if (len > 1e-12) {
        const inv = 1 / len;
        ax = sx * inv;
        ay = sy * inv;
        az = sz * inv;
      }
      axisX[si] = ax;
      axisY[si] = ay;
      axisZ[si] = az;
      const qax = axisX[si]!;
      const qay = axisY[si]!;
      const qaz = axisZ[si]!;

      let maxAngle = 0;
      for (let ty = ty0; ty < ty1; ty += 1) {
        const row = ty * tileCols;
        for (let tx = tx0; tx < tx1; tx += 1) {
          const ti = row + tx;
          if (tiles.validCounts[ti] === 0) continue;
          const dot = Math.max(
            -1,
            Math.min(1, tiles.axisX[ti]! * qax + tiles.axisY[ti]! * qay + tiles.axisZ[ti]! * qaz),
          );
          const childCos = Math.max(-1, Math.min(1, tiles.cosHalfAngle[ti]!));
          const ang = Math.acos(dot) + Math.acos(childCos);
          if (ang > maxAngle) maxAngle = ang;
        }
      }

      const padded = Math.min(Math.PI, maxAngle + 2e-4);
      cosHalfAngle[si] = Math.cos(padded);
      sinHalfAngle[si] = Math.sin(padded);
      minRz[si] = radialDepth ? sMinRz : Math.max(1e-6, sMinRz);
      maxRz[si] = sMaxRz;
    }
  }

  return {
    tileSpan,
    superCols,
    superRows,
    validTileCounts,
    axisX,
    axisY,
    axisZ,
    cosHalfAngle,
    sinHalfAngle,
    minRz,
    maxRz,
  };
}

export function buildCameraRayTable(spec: CameraRayTableSpec): CompiledCameraRayTable {
  const cacheKey = buildRayTableCacheKey(spec);
  const cached = rayTableCache.get(cacheKey);
  if (cached !== undefined) {
    // Refresh LRU order
    rayTableCache.delete(cacheKey);
    rayTableCache.set(cacheKey, cached);
    return cached;
  }

  const { width, height, fovDeg, lens } = spec;
  const model = lens?.model ?? 'pinhole';
  const fovAxis = lens?.fovAxis ?? 'vertical';
  const k1 = lens?.k1 ?? 0;
  const k2 = lens?.k2 ?? 0;
  const k3 = lens?.k3 ?? 0;
  const k4 = lens?.k4 ?? 0;
  const p1 = lens?.p1 ?? 0;
  const p2 = lens?.p2 ?? 0;
  const dxOff = lens?.principalOffset?.[0] ?? 0;
  const dyOff = lens?.principalOffset?.[1] ?? 0;
  const vignette = lens?.vignette ?? 0;
  const circularMask = lens?.circularMask ?? false;

  const cx = width * (0.5 + dxOff);
  const cy = height * (0.5 + dyOff);
  const halfRef =
    fovAxis === 'horizontal'
      ? width * 0.5
      : fovAxis === 'diagonal'
        ? Math.hypot(width, height) * 0.5
        : height * 0.5;

  const halfFovRad = (fovDeg * Math.PI) / 360;
  const radialDepth = model === 'fisheye';
  let focalPx: number;
  if (radialDepth) {
    const s = kbThetaD(halfFovRad, k1, k2, k3, k4);
    if (!Number.isFinite(s) || s <= 1e-9) {
      throw new Error(`Invalid fisheye focal scale at fovDeg=${fovDeg}`);
    }
    focalPx = halfRef / s;
  } else {
    focalPx = halfRef / Math.tan(halfFovRad);
  }
  const invFocal = 1 / focalPx;

  const totalPixels = width * height;
  const rayDirs = new Float64Array(totalPixels * 3);
  const rayX = new Float32Array(totalPixels);
  const rayY = new Float32Array(totalPixels);
  const rayZ = new Float32Array(totalPixels);
  const maskBuf = new Uint8Array(totalPixels);
  let hasInvalid = false;

  const vignetteGain = vignette > 0 ? new Float32Array(totalPixels) : undefined;
  const vignetteNormSq = 1 / (width * 0.5 * (width * 0.5) + height * 0.5 * (height * 0.5));
  const circleRadius = Math.min(width, height) * 0.5;
  const circleRadiusSq = circleRadius * circleRadius;

  const hasBrownDistortion =
    model === 'brown-conrady' && (k1 !== 0 || k2 !== 0 || k3 !== 0 || p1 !== 0 || p2 !== 0);
  const thetaCrit = radialDepth ? findFisheyeCriticalTheta(k1, k2, k3, k4) : 0;
  const rdMax = radialDepth ? kbThetaD(thetaCrit, k1, k2, k3, k4) : 0;
  const brownState: BrownConradyState = { xu: 0, yu: 0 };

  let minRz = 1;
  let maxRz = -1;
  let validPixelCount = 0;

  for (let py = 0; py < height; py += 1) {
    const dyPx = py + 0.5 - cy;
    const dyPxSq = dyPx * dyPx;
    const yd = dyPx * invFocal;
    for (let px = 0; px < width; px += 1) {
      const pixelIndex = py * width + px;
      const dxPx = px + 0.5 - cx;
      const rPxSq = dxPx * dxPx + dyPxSq;

      if (vignetteGain !== undefined) {
        const gain = 1 - vignette * (rPxSq * vignetteNormSq);
        vignetteGain[pixelIndex] = gain > 0 ? gain : 0;
      }

      if (circularMask && rPxSq > circleRadiusSq) {
        maskBuf[pixelIndex] = 0;
        hasInvalid = true;
        continue;
      }

      const xd = dxPx * invFocal;
      let rx = 0;
      let ry = 0;
      let rz = 1;
      let valid = true;

      if (radialDepth) {
        const rd = Math.hypot(xd, yd);
        if (rd < 1e-12) {
          rx = 0;
          ry = 0;
          rz = 1;
        } else if (rd > rdMax) {
          valid = false;
        } else {
          const theta = solveFisheyeTheta(rd, thetaCrit, k1, k2, k3, k4);
          if (theta === undefined) {
            valid = false;
          } else {
            const sinT = Math.sin(theta);
            const invRd = 1 / rd;
            rx = sinT * xd * invRd;
            ry = -sinT * yd * invRd;
            rz = Math.cos(theta);
          }
        }
      } else if (hasBrownDistortion) {
        if (!solveBrownConradyUndistort(xd, yd, k1, k2, k3, p1, p2, brownState)) {
          valid = false;
        } else {
          const invLen = 1 / Math.hypot(brownState.xu, brownState.yu, 1);
          rx = brownState.xu * invLen;
          ry = -brownState.yu * invLen;
          rz = invLen;
        }
      } else {
        const invLen = 1 / Math.hypot(xd, yd, 1);
        rx = xd * invLen;
        ry = -yd * invLen;
        rz = invLen;
      }

      if (!valid) {
        maskBuf[pixelIndex] = 0;
        hasInvalid = true;
        continue;
      }

      maskBuf[pixelIndex] = 1;
      validPixelCount += 1;
      const base = pixelIndex * 3;
      rayDirs[base] = rx;
      rayDirs[base + 1] = ry;
      rayDirs[base + 2] = rz;
      rayX[pixelIndex] = rx;
      rayY[pixelIndex] = ry;
      rayZ[pixelIndex] = rz;
      if (rz < minRz) minRz = rz;
      if (rz > maxRz) maxRz = rz;
    }
  }

  if (validPixelCount === 0) {
    minRz = 1;
    maxRz = 1;
  }

  const validMask = hasInvalid ? maskBuf : undefined;
  const tiles = buildCameraTileCones(width, height, rayX, rayY, rayZ, validMask, radialDepth);
  const superTiles = buildCameraSuperTileCones(tiles, radialDepth);

  const table: CompiledCameraRayTable = {
    rayDirs,
    rayX,
    rayY,
    rayZ,
    tiles,
    superTiles,
    ...(validMask !== undefined ? { validMask } : {}),
    ...(vignetteGain !== undefined ? { vignetteGain } : {}),
    radialDepth,
    minRz,
    maxRz,
    validPixelCount,
  };

  if (rayTableCache.size >= RAY_TABLE_CACHE_LIMIT) {
    const oldestKey = rayTableCache.keys().next().value;
    if (oldestKey !== undefined) {
      rayTableCache.delete(oldestKey);
    }
  }
  rayTableCache.set(cacheKey, table);
  return table;
}
