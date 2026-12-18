import type { Scene3DPose } from '@mica-js/document/scene-3d';
import type { ModelCameraFormat, ModelCameraFrame, ModelRayArraySample } from '@mica-js/sdk/fused';
import type { CompiledCameraRayTable } from './camera-optics.js';
import {
  sampleGroundSurfaceInto,
  sampleRasterTextureInto,
  sampleSceneTapesInto,
  type CompiledGroundOpticalTexture,
  type CompiledOpticalSampler,
  type CompiledSceneTape,
} from './optical.js';
import { readAttachmentWorldMicaM, rotateVecByXyzw } from './sensors.js';

export interface GroundCameraConfig {
  readonly enabled: boolean;
  readonly yM: number;
  readonly texture?: CompiledGroundOpticalTexture;
  readonly tapes?: readonly CompiledSceneTape[];
}

export interface LiveRayArrayEntry {
  readonly mjBodyId: number;
  readonly pose: Scene3DPose;
  readonly azimuthDeg: readonly number[];
  readonly elevationDeg: readonly number[];
  readonly maxRangeMm: number;
  readonly noiseStdMm: number;
  readonly seed: number;
  sampleNoise: () => number;
}

export type CompiledCameraGeomShape =
  | { readonly kind: 'box'; readonly halfExtentsJ: readonly [number, number, number] }
  | { readonly kind: 'sphere'; readonly radiusM: number }
  | { readonly kind: 'cylinder'; readonly radiusM: number; readonly halfLengthM: number }
  | { readonly kind: 'capsule'; readonly radiusM: number; readonly halfLengthM: number };

export interface CompiledCameraGeom {
  readonly mjGeomId: number;
  readonly mjBodyId: number;
  readonly shape: CompiledCameraGeomShape;
  readonly boundRadiusM: number;
  /** Offset in geom-local MuJoCo metres (non-zero for off-center convex hulls). */
  readonly centerOffsetJ: readonly [number, number, number];
  readonly sampler: CompiledOpticalSampler | undefined;
}

export interface LiveCameraEntry {
  readonly mjBodyId: number;
  readonly pose: Scene3DPose;
  readonly width: number;
  readonly height: number;
  readonly fovDeg: number;
  readonly nearMm: number;
  readonly farMm: number;
  readonly format: ModelCameraFormat;
  readonly rayTable: CompiledCameraRayTable;
  readonly noiseStd: number;
  readonly seed: number;
  sampleNoise: () => number;
}

interface GeomWorldSnapshot {
  readonly meta: CompiledCameraGeom;
  readonly pxJ: number;
  readonly pyJ: number;
  readonly pzJ: number;
  // Geom-local -> World MuJoCo 3x3 row-major matrix
  readonly r00: number;
  readonly r01: number;
  readonly r02: number;
  readonly r10: number;
  readonly r11: number;
  readonly r12: number;
  readonly r20: number;
  readonly r21: number;
  readonly r22: number;
  // Frame-level hoisted invariants relative to sensor origin (oxJ, oyJ, ozJ)
  readonly rx: number;
  readonly ry: number;
  readonly rz: number;
  readonly rSq: number;
  readonly boundRadiusM: number;
  readonly boundRadiusSq: number;
  readonly oxL: number;
  readonly oyL: number;
  readonly ozL: number;
}

const DEFAULT_ALBEDO_GRAY = 0.65;
const BG_R = 20;
const BG_G = 26;
const BG_B = 36;
// Sun direction in Mica world (+Y up, slightly tilted front-right-up)
const SUN_INV_LEN = 1 / Math.hypot(0.35, 0.85, 0.4);
const SUN_MICA: readonly [number, number, number] = [
  0.35 * SUN_INV_LEN,
  0.85 * SUN_INV_LEN,
  0.4 * SUN_INV_LEN,
];
const GROUND_SHADE = 0.35 + 0.65 * Math.max(0, SUN_MICA[1]);
const DEFAULT_GROUND_FALLBACK: readonly [number, number, number] = [0.24, 0.24, 0.24];

interface PrimHitResult {
  t: number;
  nx: number;
  ny: number;
  nz: number;
}

interface RayHitResult {
  bestT: number;
  hitGround: boolean;
  hitGeom: GeomWorldSnapshot | undefined;
  hitLocalNx: number;
  hitLocalNy: number;
  hitLocalNz: number;
  hitLocalX: number;
  hitLocalY: number;
  hitLocalZ: number;
}

const primHit: PrimHitResult = { t: 0, nx: 0, ny: 0, nz: 0 };
const rayHit: RayHitResult = {
  bestT: 0,
  hitGround: false,
  hitGeom: undefined,
  hitLocalNx: 0,
  hitLocalNy: 0,
  hitLocalNz: 0,
  hitLocalX: 0,
  hitLocalY: 0,
  hitLocalZ: 0,
};
const shadeRgb: [number, number, number] = [0, 0, 0];

function intersectBox(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  hx: number,
  hy: number,
  hz: number,
  tMin: number,
  tMax: number,
): boolean {
  let enter = tMin;
  let exit = tMax;
  let hitNx = 0;
  let hitNy = 0;
  let hitNz = 0;

  // X slab
  if (Math.abs(dx) < 1e-12) {
    if (ox < -hx || ox > hx) return false;
  } else {
    const inv = 1 / dx;
    let t1 = (-hx - ox) * inv;
    let t2 = (hx - ox) * inv;
    let sign = -1;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
      sign = 1;
    }
    if (t1 > enter) {
      enter = t1;
      hitNx = sign;
      hitNy = 0;
      hitNz = 0;
    }
    if (t2 < exit) exit = t2;
    if (enter > exit) return false;
  }

  // Y slab
  if (Math.abs(dy) < 1e-12) {
    if (oy < -hy || oy > hy) return false;
  } else {
    const inv = 1 / dy;
    let t1 = (-hy - oy) * inv;
    let t2 = (hy - oy) * inv;
    let sign = -1;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
      sign = 1;
    }
    if (t1 > enter) {
      enter = t1;
      hitNx = 0;
      hitNy = sign;
      hitNz = 0;
    }
    if (t2 < exit) exit = t2;
    if (enter > exit) return false;
  }

  // Z slab
  if (Math.abs(dz) < 1e-12) {
    if (oz < -hz || oz > hz) return false;
  } else {
    const inv = 1 / dz;
    let t1 = (-hz - oz) * inv;
    let t2 = (hz - oz) * inv;
    let sign = -1;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
      sign = 1;
    }
    if (t1 > enter) {
      enter = t1;
      hitNx = 0;
      hitNy = 0;
      hitNz = sign;
    }
    if (t2 < exit) exit = t2;
    if (enter > exit) return false;
  }

  if (enter <= tMin || enter > tMax) return false;
  primHit.t = enter;
  primHit.nx = hitNx;
  primHit.ny = hitNy;
  primHit.nz = hitNz;
  return true;
}

function intersectSphere(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  r: number,
  tMin: number,
  tMax: number,
): boolean {
  const b = ox * dx + oy * dy + oz * dz;
  const c = ox * ox + oy * oy + oz * oz - r * r;
  const disc = b * b - c;
  if (disc < 0) return false;
  const s = Math.sqrt(disc);
  let t = -b - s;
  if (t <= tMin) t = -b + s;
  if (t <= tMin || t > tMax) return false;
  const invR = 1 / r;
  primHit.t = t;
  primHit.nx = (ox + t * dx) * invR;
  primHit.ny = (oy + t * dy) * invR;
  primHit.nz = (oz + t * dz) * invR;
  return true;
}

function intersectCylinderZ(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  r: number,
  halfZ: number,
  tMin: number,
  tMax: number,
): boolean {
  let bestT = tMax;
  let bestNx = 0;
  let bestNy = 0;
  let bestNz = 0;
  let hit = false;

  const a = dx * dx + dy * dy;
  if (a > 1e-12) {
    const b = ox * dx + oy * dy;
    const c = ox * ox + oy * oy - r * r;
    const disc = b * b - a * c;
    if (disc >= 0) {
      const s = Math.sqrt(disc);
      const invA = 1 / a;
      const t0 = (-b - s) * invA;
      if (t0 > tMin && t0 < bestT && Math.abs(oz + t0 * dz) <= halfZ) {
        bestT = t0;
        bestNx = (ox + t0 * dx) / r;
        bestNy = (oy + t0 * dy) / r;
        bestNz = 0;
        hit = true;
      } else {
        const t1 = (-b + s) * invA;
        if (t1 > tMin && t1 < bestT && Math.abs(oz + t1 * dz) <= halfZ) {
          bestT = t1;
          bestNx = (ox + t1 * dx) / r;
          bestNy = (oy + t1 * dy) / r;
          bestNz = 0;
          hit = true;
        }
      }
    }
  }

  if (Math.abs(dz) > 1e-12) {
    const invDz = 1 / dz;
    const rSq = r * r;
    const tCapNeg = (-halfZ - oz) * invDz;
    if (tCapNeg > tMin && tCapNeg < bestT) {
      const px = ox + tCapNeg * dx;
      const py = oy + tCapNeg * dy;
      if (px * px + py * py <= rSq) {
        bestT = tCapNeg;
        bestNx = 0;
        bestNy = 0;
        bestNz = -1;
        hit = true;
      }
    }
    const tCapPos = (halfZ - oz) * invDz;
    if (tCapPos > tMin && tCapPos < bestT) {
      const px = ox + tCapPos * dx;
      const py = oy + tCapPos * dy;
      if (px * px + py * py <= rSq) {
        bestT = tCapPos;
        bestNx = 0;
        bestNy = 0;
        bestNz = 1;
        hit = true;
      }
    }
  }

  if (!hit) return false;
  primHit.t = bestT;
  primHit.nx = bestNx;
  primHit.ny = bestNy;
  primHit.nz = bestNz;
  return true;
}

function intersectCapsuleZ(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  r: number,
  halfZ: number,
  tMin: number,
  tMax: number,
): boolean {
  let bestT = tMax;
  let bestNx = 0;
  let bestNy = 0;
  let bestNz = 0;
  let hit = false;

  const a = dx * dx + dy * dy;
  if (a > 1e-12) {
    const b = ox * dx + oy * dy;
    const c = ox * ox + oy * oy - r * r;
    const disc = b * b - a * c;
    if (disc >= 0) {
      const s = Math.sqrt(disc);
      const tCand = (-b - s) / a;
      if (tCand > tMin && tCand < bestT) {
        const z = oz + tCand * dz;
        if (Math.abs(z) <= halfZ) {
          bestT = tCand;
          bestNx = (ox + tCand * dx) / r;
          bestNy = (oy + tCand * dy) / r;
          bestNz = 0;
          hit = true;
        }
      }
    }
  }

  if (intersectSphere(ox, oy, oz + halfZ, dx, dy, dz, r, tMin, bestT)) {
    bestT = primHit.t;
    bestNx = primHit.nx;
    bestNy = primHit.ny;
    bestNz = primHit.nz;
    hit = true;
  }
  if (intersectSphere(ox, oy, oz - halfZ, dx, dy, dz, r, tMin, bestT)) {
    bestT = primHit.t;
    bestNx = primHit.nx;
    bestNy = primHit.ny;
    bestNz = primHit.nz;
    hit = true;
  }

  if (!hit) return false;
  primHit.t = bestT;
  primHit.nx = bestNx;
  primHit.ny = bestNy;
  primHit.nz = bestNz;
  return true;
}

interface GeomCullSpec {
  readonly oxJ: number;
  readonly oyJ: number;
  readonly ozJ: number;
  readonly nearM: number;
  readonly farM: number;
  readonly radialDepth: boolean;
  readonly minRz?: number;
  readonly fwdX?: number;
  readonly fwdY?: number;
  readonly fwdZ?: number;
}

function buildGeomSnapshots(
  geoms: readonly CompiledCameraGeom[],
  excludeBodyId: number,
  geomXpos: Float64Array,
  geomXmat: Float64Array,
  cull: GeomCullSpec,
  isBodyActive?: (mjBodyId: number) => boolean,
): GeomWorldSnapshot[] {
  const activeGeoms: GeomWorldSnapshot[] = [];
  const { oxJ, oyJ, ozJ, nearM, farM, radialDepth, minRz, fwdX, fwdY, fwdZ } = cull;
  const hasConeCull =
    minRz !== undefined && fwdX !== undefined && fwdY !== undefined && fwdZ !== undefined;
  const sinMax = hasConeCull ? Math.sqrt(Math.max(0, 1 - minRz * minRz)) : 0;
  const invMinRz = !radialDepth && hasConeCull ? 1 / Math.max(1e-4, minRz) : 1;

  for (let i = 0; i < geoms.length; i += 1) {
    const meta = geoms[i]!;
    if (meta.mjBodyId === excludeBodyId) continue;
    if (isBodyActive !== undefined && !isBodyActive(meta.mjBodyId)) continue;
    const g3 = meta.mjGeomId * 3;
    const g9 = meta.mjGeomId * 9;
    const r00 = geomXmat[g9] ?? 1;
    const r01 = geomXmat[g9 + 1] ?? 0;
    const r02 = geomXmat[g9 + 2] ?? 0;
    const r10 = geomXmat[g9 + 3] ?? 0;
    const r11 = geomXmat[g9 + 4] ?? 1;
    const r12 = geomXmat[g9 + 5] ?? 0;
    const r20 = geomXmat[g9 + 6] ?? 0;
    const r21 = geomXmat[g9 + 7] ?? 0;
    const r22 = geomXmat[g9 + 8] ?? 1;
    const [cxOff, cyOff, czOff] = meta.centerOffsetJ;
    const pxJ = (geomXpos[g3] ?? 0) + r00 * cxOff + r01 * cyOff + r02 * czOff;
    const pyJ = (geomXpos[g3 + 1] ?? 0) + r10 * cxOff + r11 * cyOff + r12 * czOff;
    const pzJ = (geomXpos[g3 + 2] ?? 0) + r20 * cxOff + r21 * cyOff + r22 * czOff;

    const rx = pxJ - oxJ;
    const ry = pyJ - oyJ;
    const rz = pzJ - ozJ;
    const rSq = rx * rx + ry * ry + rz * rz;
    const boundRadiusM = meta.boundRadiusM;
    const boundRadiusSq = boundRadiusM * boundRadiusM;

    if (radialDepth) {
      const maxReach = farM + boundRadiusM;
      if (rSq > maxReach * maxReach) continue;
      if (nearM > boundRadiusM) {
        const minReach = nearM - boundRadiusM;
        if (rSq < minReach * minReach) continue;
      }
    } else if (hasConeCull) {
      const projFwd = rx * fwdX + ry * fwdY + rz * fwdZ;
      if (projFwd > farM + boundRadiusM || projFwd < nearM - boundRadiusM) continue;
      const maxReach = farM * invMinRz + boundRadiusM;
      if (rSq > maxReach * maxReach) continue;
    }

    if (hasConeCull) {
      const projFwd = rx * fwdX + ry * fwdY + rz * fwdZ;
      const perpFwd = Math.sqrt(Math.max(0, rSq - projFwd * projFwd));
      const distCone = perpFwd * minRz - projFwd * sinMax;
      if (distCone > boundRadiusM) continue;
      if (distCone > 0 && projFwd * minRz + perpFwd * sinMax < 0 && rSq > boundRadiusSq) continue;
    }

    const oxL = -r00 * rx - r10 * ry - r20 * rz;
    const oyL = -r01 * rx - r11 * ry - r21 * rz;
    const ozL = -r02 * rx - r12 * ry - r22 * rz;

    activeGeoms.push({
      meta,
      pxJ,
      pyJ,
      pzJ,
      r00,
      r01,
      r02,
      r10,
      r11,
      r12,
      r20,
      r21,
      r22,
      rx,
      ry,
      rz,
      rSq,
      boundRadiusM,
      boundRadiusSq,
      oxL,
      oyL,
      ozL,
    });
  }

  if (activeGeoms.length > 1) {
    activeGeoms.sort((a, b) => a.rSq - b.rSq);
  }
  return activeGeoms;
}

function castSingleRayWorldJ(
  ozJ: number,
  dxJ: number,
  dyJ: number,
  dzJ: number,
  tMin: number,
  maxT: number,
  activeGeoms: readonly GeomWorldSnapshot[],
  ground: GroundCameraConfig,
): void {
  let bestT = maxT;
  let hitGeom: GeomWorldSnapshot | undefined;
  let hitLocalNx = 0;
  let hitLocalNy = 0;
  let hitLocalNz = 0;
  let hitLocalX = 0;
  let hitLocalY = 0;
  let hitLocalZ = 0;
  let hitGround = false;

  if (ground.enabled && Math.abs(dzJ) > 1e-12) {
    const tGround = (ground.yM - ozJ) / dzJ;
    if (tGround > tMin && tGround < bestT) {
      bestT = tGround;
      hitGround = true;
    }
  }

  for (let gi = 0; gi < activeGeoms.length; gi += 1) {
    const g = activeGeoms[gi]!;
    const proj = g.rx * dxJ + g.ry * dyJ + g.rz * dzJ;
    const rad = g.boundRadiusM;
    if (proj < -rad || proj > bestT + rad) continue;
    const perpSq = g.rSq - proj * proj;
    if (perpSq > g.boundRadiusSq) continue;

    const dxL = g.r00 * dxJ + g.r10 * dyJ + g.r20 * dzJ;
    const dyL = g.r01 * dxJ + g.r11 * dyJ + g.r21 * dzJ;
    const dzL = g.r02 * dxJ + g.r12 * dyJ + g.r22 * dzJ;

    const shape = g.meta.shape;
    let didHit: boolean;
    if (shape.kind === 'box') {
      didHit = intersectBox(
        g.oxL,
        g.oyL,
        g.ozL,
        dxL,
        dyL,
        dzL,
        shape.halfExtentsJ[0],
        shape.halfExtentsJ[1],
        shape.halfExtentsJ[2],
        tMin,
        bestT,
      );
    } else if (shape.kind === 'sphere') {
      didHit = intersectSphere(g.oxL, g.oyL, g.ozL, dxL, dyL, dzL, shape.radiusM, tMin, bestT);
    } else if (shape.kind === 'cylinder') {
      didHit = intersectCylinderZ(
        g.oxL,
        g.oyL,
        g.ozL,
        dxL,
        dyL,
        dzL,
        shape.radiusM,
        shape.halfLengthM,
        tMin,
        bestT,
      );
    } else {
      didHit = intersectCapsuleZ(
        g.oxL,
        g.oyL,
        g.ozL,
        dxL,
        dyL,
        dzL,
        shape.radiusM,
        shape.halfLengthM,
        tMin,
        bestT,
      );
    }

    if (didHit && primHit.t < bestT) {
      bestT = primHit.t;
      hitGround = false;
      hitGeom = g;
      hitLocalNx = primHit.nx;
      hitLocalNy = primHit.ny;
      hitLocalNz = primHit.nz;
      hitLocalX = g.oxL + primHit.t * dxL + g.meta.centerOffsetJ[0];
      hitLocalY = g.oyL + primHit.t * dyL + g.meta.centerOffsetJ[1];
      hitLocalZ = g.ozL + primHit.t * dzL + g.meta.centerOffsetJ[2];
    }
  }

  rayHit.bestT = bestT;
  rayHit.hitGround = hitGround;
  rayHit.hitGeom = hitGeom;
  rayHit.hitLocalNx = hitLocalNx;
  rayHit.hitLocalNy = hitLocalNy;
  rayHit.hitLocalNz = hitLocalNz;
  rayHit.hitLocalX = hitLocalX;
  rayHit.hitLocalY = hitLocalY;
  rayHit.hitLocalZ = hitLocalZ;
}

function castRayArrayRays(
  array: LiveRayArrayEntry,
  geoms: readonly CompiledCameraGeom[],
  ground: GroundCameraConfig,
  bodyXpos: Float64Array,
  bodyXquat: Float64Array,
  geomXpos: Float64Array,
  geomXmat: Float64Array,
  applyNoise: boolean,
  endpointsOut?: Float32Array,
  isBodyActive?: (mjBodyId: number) => boolean,
): {
  readonly originMm: readonly [number, number, number];
  readonly distancesMm: Float32Array;
  readonly hits: Uint8Array;
  readonly azimuthCount: number;
  readonly elevationCount: number;
} {
  const sensorWorld = readAttachmentWorldMicaM(bodyXpos, bodyXquat, array.mjBodyId, array.pose);
  const originMm: readonly [number, number, number] = [
    sensorWorld.posM[0] * 1000,
    sensorWorld.posM[1] * 1000,
    sensorWorld.posM[2] * 1000,
  ];
  const oxJ = sensorWorld.posM[0];
  const oyJ = -sensorWorld.posM[2];
  const ozJ = sensorWorld.posM[1];
  const maxRangeM = array.maxRangeMm / 1000;
  const activeGeoms = buildGeomSnapshots(
    geoms,
    array.mjBodyId,
    geomXpos,
    geomXmat,
    {
      oxJ,
      oyJ,
      ozJ,
      nearM: 0,
      farM: maxRangeM,
      radialDepth: true,
    },
    isBodyActive,
  );

  const azimuthCount = array.azimuthDeg.length;
  const elevationCount = array.elevationDeg.length;
  const total = azimuthCount * elevationCount;
  const distancesMm = new Float32Array(total);
  const hits = new Uint8Array(total);
  const degToRad = Math.PI / 180;

  let outIdx = 0;
  for (let ei = 0; ei < elevationCount; ei += 1) {
    const elRad = array.elevationDeg[ei]! * degToRad;
    const cosEl = Math.cos(elRad);
    const sinEl = Math.sin(elRad);
    for (let ai = 0; ai < azimuthCount; ai += 1) {
      const azRad = array.azimuthDeg[ai]! * degToRad;
      const localDirMica: readonly [number, number, number] = [
        cosEl * Math.sin(azRad),
        sinEl,
        cosEl * Math.cos(azRad),
      ];
      const worldDirMica = rotateVecByXyzw(sensorWorld.quat, localDirMica);
      const dxJ = worldDirMica[0];
      const dyJ = -worldDirMica[2];
      const dzJ = worldDirMica[1];

      castSingleRayWorldJ(ozJ, dxJ, dyJ, dzJ, 0, maxRangeM, activeGeoms, ground);
      let distMm: number;
      if (rayHit.hitGround || rayHit.hitGeom !== undefined) {
        const rawMm =
          rayHit.bestT * 1000 +
          (applyNoise && array.noiseStdMm > 0 ? array.sampleNoise() * array.noiseStdMm : 0);
        distMm = Math.max(0, Math.min(array.maxRangeMm, rawMm));
        hits[outIdx] = 1;
      } else {
        distMm = array.maxRangeMm;
        hits[outIdx] = 0;
      }
      distancesMm[outIdx] = distMm;
      if (endpointsOut !== undefined) {
        const base = outIdx * 3;
        endpointsOut[base] = originMm[0] + worldDirMica[0] * distMm;
        endpointsOut[base + 1] = originMm[1] + worldDirMica[1] * distMm;
        endpointsOut[base + 2] = originMm[2] + worldDirMica[2] * distMm;
      }
      outIdx += 1;
    }
  }

  return { originMm, distancesMm, hits, azimuthCount, elevationCount };
}

export function scanRayArray(
  array: LiveRayArrayEntry,
  geoms: readonly CompiledCameraGeom[],
  ground: GroundCameraConfig,
  bodyXpos: Float64Array,
  bodyXquat: Float64Array,
  geomXpos: Float64Array,
  geomXmat: Float64Array,
  isBodyActive?: (mjBodyId: number) => boolean,
): ModelRayArraySample {
  const { distancesMm, hits, azimuthCount, elevationCount } = castRayArrayRays(
    array,
    geoms,
    ground,
    bodyXpos,
    bodyXquat,
    geomXpos,
    geomXmat,
    true,
    undefined,
    isBodyActive,
  );
  return { distancesMm, hits, azimuthCount, elevationCount };
}

/** Noiseless ray-array scan returning world endpoints in mm for 3D debug visualization. */
export function scanRayArrayDebug(
  array: LiveRayArrayEntry,
  geoms: readonly CompiledCameraGeom[],
  ground: GroundCameraConfig,
  bodyXpos: Float64Array,
  bodyXquat: Float64Array,
  geomXpos: Float64Array,
  geomXmat: Float64Array,
  isBodyActive?: (mjBodyId: number) => boolean,
): {
  readonly originMm: readonly [number, number, number];
  readonly endpointsMm: Float32Array;
  readonly hits: Uint8Array;
} {
  const total = array.azimuthDeg.length * array.elevationDeg.length;
  const endpointsMm = new Float32Array(total * 3);
  const { originMm, hits } = castRayArrayRays(
    array,
    geoms,
    ground,
    bodyXpos,
    bodyXquat,
    geomXpos,
    geomXmat,
    false,
    endpointsMm,
    isBodyActive,
  );
  return { originMm, endpointsMm, hits };
}

export function renderCameraFrame(
  camera: LiveCameraEntry,
  geoms: readonly CompiledCameraGeom[],
  ground: GroundCameraConfig,
  bodyXpos: Float64Array,
  bodyXquat: Float64Array,
  geomXpos: Float64Array,
  geomXmat: Float64Array,
  applyNoise = true,
  isBodyActive?: (mjBodyId: number) => boolean,
): ModelCameraFrame {
  const { width, height, nearMm, farMm, format, rayTable } = camera;
  const nearM = nearMm / 1000;
  const farM = farMm / 1000;

  const camWorld = readAttachmentWorldMicaM(bodyXpos, bodyXquat, camera.mjBodyId, camera.pose);
  // Mica camera coordinates: +Z forward, +Y up, -X image right.
  const forwardMica = rotateVecByXyzw(camWorld.quat, [0, 0, 1]);
  const upMica = rotateVecByXyzw(camWorld.quat, [0, 1, 0]);
  const rightMica = rotateVecByXyzw(camWorld.quat, [-1, 0, 0]);

  const camOxJ = camWorld.posM[0];
  const camOyJ = -camWorld.posM[2];
  const camOzJ = camWorld.posM[1];

  const fwdX = forwardMica[0];
  const fwdY = -forwardMica[2];
  const fwdZ = forwardMica[1];
  const upX = upMica[0];
  const upY = -upMica[2];
  const upZ = upMica[1];
  const rightX = rightMica[0];
  const rightY = -rightMica[2];
  const rightZ = rightMica[1];

  const { rayDirs, validMask, vignetteGain, radialDepth, minRz } = rayTable;

  const activeGeoms = buildGeomSnapshots(
    geoms,
    camera.mjBodyId,
    geomXpos,
    geomXmat,
    {
      oxJ: camOxJ,
      oyJ: camOyJ,
      ozJ: camOzJ,
      nearM,
      farM,
      radialDepth,
      minRz,
      fwdX,
      fwdY,
      fwdZ,
    },
    isBodyActive,
  );

  const pixelCount = width * height;
  const isDepth = format === 'depth';
  const isRgb = format === 'rgb';
  const depthData = isDepth ? new Float32Array(pixelCount) : undefined;
  const byteData = isDepth ? undefined : new Uint8Array(pixelCount * (isRgb ? 3 : 1));
  const noiseStd = applyNoise && camera.noiseStd > 0 ? camera.noiseStd : 0;
  const sampleNoise = camera.sampleNoise;
  const hasTapes = ground.tapes !== undefined && ground.tapes.length > 0;
  const tapes = ground.tapes;
  const groundTex = ground.texture;

  for (let pixelIndex = 0; pixelIndex < pixelCount; pixelIndex += 1) {
    if (validMask !== undefined && validMask[pixelIndex] === 0) {
      if (isDepth) {
        depthData![pixelIndex] = farMm;
      } else if (isRgb) {
        const idx3 = pixelIndex * 3;
        byteData![idx3] = 0;
        byteData![idx3 + 1] = 0;
        byteData![idx3 + 2] = 0;
      } else {
        byteData![pixelIndex] = 0;
      }
      continue;
    }

    const base = pixelIndex * 3;
    const rx = rayDirs[base]!;
    const ry = rayDirs[base + 1]!;
    const rz = rayDirs[base + 2]!;

    const dxJ = fwdX * rz + rightX * rx + upX * ry;
    const dyJ = fwdY * rz + rightY * rx + upY * ry;
    const dzJ = fwdZ * rz + rightZ * rx + upZ * ry;

    const tMin = radialDepth ? nearM : nearM / rz;
    const tMax = radialDepth ? farM : farM / rz;

    castSingleRayWorldJ(camOzJ, dxJ, dyJ, dzJ, tMin, tMax, activeGeoms, ground);

    if (isDepth) {
      if (!rayHit.hitGround && rayHit.hitGeom === undefined) {
        depthData![pixelIndex] = farMm;
      } else {
        depthData![pixelIndex] = radialDepth ? rayHit.bestT * 1000 : rayHit.bestT * rz * 1000;
      }
      continue;
    }

    let outR = BG_R;
    let outG = BG_G;
    let outB = BG_B;

    if (rayHit.hitGround) {
      const hitXM = camOxJ + rayHit.bestT * dxJ;
      const hitZMica = -(camOyJ + rayHit.bestT * dyJ);
      let hitSampled = false;
      if (hasTapes) {
        hitSampled = sampleSceneTapesInto(
          tapes!,
          hitXM * 1000,
          ground.yM * 1000,
          hitZMica * 1000,
          shadeRgb,
        );
      }
      if (!hitSampled && groundTex !== undefined) {
        hitSampled = sampleGroundSurfaceInto(
          groundTex,
          hitXM * 1000,
          hitZMica * 1000,
          DEFAULT_GROUND_FALLBACK,
          0.24,
          shadeRgb,
        );
      }
      if (hitSampled) {
        const scale = GROUND_SHADE * 255;
        const r = Math.round(shadeRgb[0] * scale);
        const g = Math.round(shadeRgb[1] * scale);
        const b = Math.round(shadeRgb[2] * scale);
        outR = r < 0 ? 0 : r > 255 ? 255 : r;
        outG = g < 0 ? 0 : g > 255 ? 255 : g;
        outB = b < 0 ? 0 : b > 255 ? 255 : b;
      } else {
        const cx = Math.floor(hitXM * 5); // 200 mm tiles
        const cz = Math.floor(hitZMica * 5);
        const checker = ((cx + cz) & 1) === 0 ? 0.28 : 0.2;
        const vRaw = Math.round(checker * GROUND_SHADE * 255);
        const v = vRaw > 255 ? 255 : vRaw;
        outR = v;
        outG = v;
        outB = v;
      }
    } else if (rayHit.hitGeom !== undefined) {
      const gHit = rayHit.hitGeom;
      const lnx = rayHit.hitLocalNx;
      const lny = rayHit.hitLocalNy;
      const lnz = rayHit.hitLocalNz;
      const nJx = gHit.r00 * lnx + gHit.r01 * lny + gHit.r02 * lnz;
      const nJy = gHit.r10 * lnx + gHit.r11 * lny + gHit.r12 * lnz;
      const nJz = gHit.r20 * lnx + gHit.r21 * lny + gHit.r22 * lnz;
      const ndotlRaw = nJx * SUN_MICA[0] + nJz * SUN_MICA[1] - nJy * SUN_MICA[2];
      const ndotl = ndotlRaw > 0 ? ndotlRaw : 0;
      const shade = 0.35 + 0.65 * ndotl;

      let baseR = DEFAULT_ALBEDO_GRAY;
      let baseG = DEFAULT_ALBEDO_GRAY;
      let baseB = DEFAULT_ALBEDO_GRAY;

      let tapeHit = false;
      if (hasTapes) {
        const hitXMicaMm = (camOxJ + rayHit.bestT * dxJ) * 1000;
        const hitYMicaMm = (camOzJ + rayHit.bestT * dzJ) * 1000;
        const hitZMicaMm = -(camOyJ + rayHit.bestT * dyJ) * 1000;
        tapeHit = sampleSceneTapesInto(tapes!, hitXMicaMm, hitYMicaMm, hitZMicaMm, shadeRgb);
      }

      if (tapeHit) {
        baseR = shadeRgb[0];
        baseG = shadeRgb[1];
        baseB = shadeRgb[2];
      } else {
        const sampler = gHit.meta.sampler;
        if (sampler !== undefined) {
          if (sampler.map !== undefined && sampler.sizeMm !== undefined) {
            const lxMm = rayHit.hitLocalX * 1000;
            const lzMm = (sampler.isZAligned ? rayHit.hitLocalZ : -rayHit.hitLocalY) * 1000;
            const u = lxMm / sampler.sizeMm[0] + 0.5;
            const v = lzMm / sampler.sizeMm[1] + 0.5;
            sampleRasterTextureInto(
              sampler.map,
              u,
              v,
              sampler.fallbackColor,
              sampler.fallbackReflectance,
              shadeRgb,
            );
            baseR = shadeRgb[0];
            baseG = shadeRgb[1];
            baseB = shadeRgb[2];
          } else if (sampler.fallbackColor !== undefined) {
            baseR = sampler.fallbackColor[0];
            baseG = sampler.fallbackColor[1];
            baseB = sampler.fallbackColor[2];
          } else if (sampler.fallbackReflectance !== undefined) {
            baseR = sampler.fallbackReflectance;
            baseG = sampler.fallbackReflectance;
            baseB = sampler.fallbackReflectance;
          }
        }
      }

      const scale = shade * 255;
      const r = Math.round(baseR * scale);
      const g = Math.round(baseG * scale);
      const b = Math.round(baseB * scale);
      outR = r < 0 ? 0 : r > 255 ? 255 : r;
      outG = g < 0 ? 0 : g > 255 ? 255 : g;
      outB = b < 0 ? 0 : b > 255 ? 255 : b;
    }

    if (vignetteGain !== undefined) {
      const gain = vignetteGain[pixelIndex]!;
      outR = Math.round(outR * gain);
      outG = Math.round(outG * gain);
      outB = Math.round(outB * gain);
    }

    if (isRgb) {
      if (noiseStd > 0) {
        const r = Math.round(outR + sampleNoise() * noiseStd);
        const g = Math.round(outG + sampleNoise() * noiseStd);
        const b = Math.round(outB + sampleNoise() * noiseStd);
        outR = r < 0 ? 0 : r > 255 ? 255 : r;
        outG = g < 0 ? 0 : g > 255 ? 255 : g;
        outB = b < 0 ? 0 : b > 255 ? 255 : b;
      }
      const idx3 = pixelIndex * 3;
      byteData![idx3] = outR;
      byteData![idx3 + 1] = outG;
      byteData![idx3 + 2] = outB;
    } else {
      let luma = Math.round(0.2126 * outR + 0.7152 * outG + 0.0722 * outB);
      if (noiseStd > 0) {
        luma = Math.round(luma + sampleNoise() * noiseStd);
        luma = luma < 0 ? 0 : luma > 255 ? 255 : luma;
      }
      byteData![pixelIndex] = luma;
    }
  }

  return {
    width,
    height,
    format,
    data: depthData ?? byteData!,
  };
}
