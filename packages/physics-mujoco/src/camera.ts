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

const BVH_LEAF_MAX = 4;

interface GeomPoolArrays {
  readonly totalCount: number;
  readonly staticCount: number;
  readonly dynamicCount: number;
  readonly metas: readonly CompiledCameraGeom[];
  readonly bodyIds: Int32Array;
  readonly geomIds: Int32Array;
  readonly centerOffX: Float64Array;
  readonly centerOffY: Float64Array;
  readonly centerOffZ: Float64Array;
  readonly pxJ: Float64Array;
  readonly pyJ: Float64Array;
  readonly pzJ: Float64Array;
  readonly rmat: Float64Array;
  readonly aabbMinX: Float64Array;
  readonly aabbMinY: Float64Array;
  readonly aabbMinZ: Float64Array;
  readonly aabbMaxX: Float64Array;
  readonly aabbMaxY: Float64Array;
  readonly aabbMaxZ: Float64Array;
  readonly boundRadiusM: Float64Array;
  readonly boundRadiusSq: Float64Array;
  // Per-frame camera-relative hoisted invariants (stamped to avoid redundant work across tiles)
  readonly preparedStamp: Int32Array;
  readonly rx: Float64Array;
  readonly ry: Float64Array;
  readonly rz: Float64Array;
  readonly rSq: Float64Array;
  readonly minT: Float64Array;
  readonly oxL: Float64Array;
  readonly oyL: Float64Array;
  readonly ozL: Float64Array;
}

interface BvhTree {
  readonly capacity: number;
  readonly startSlot: number;
  readonly count: number;
  readonly geomSlots: Int32Array;
  readonly nodeMinX: Float64Array;
  readonly nodeMinY: Float64Array;
  readonly nodeMinZ: Float64Array;
  readonly nodeMaxX: Float64Array;
  readonly nodeMaxY: Float64Array;
  readonly nodeMaxZ: Float64Array;
  readonly nodeLeft: Int32Array;
  readonly nodeRight: Int32Array;
  readonly nodeFirst: Int32Array;
  readonly nodeCount: Int32Array;
  nodeUsed: number;
}

interface CachedCameraFrame {
  poseVersion: number;
  baseData: Uint8Array | Float32Array | undefined;
}

export interface CameraSceneRuntime {
  readonly pool: GeomPoolArrays;
  readonly staticBvh: BvhTree;
  readonly dynamicBvh: BvhTree;
  readonly activeAllBodyIds: Int32Array;
  readonly activeDynGeomBodyIds: Int32Array;
  readonly lastAllPoseSnap: Float64Array;
  readonly lastDynGeomPoseSnap: Float64Array;
  readonly lastActiveSnap: Uint8Array;
  lastCheckedEpoch: number;
  poseVersion: number;
  dynamicBvhDirty: boolean;
  frameStamp: number;
  bvhStack: Int32Array;
  tileGeomOffsets: Int32Array;
  tileGeomIndices: Int32Array;
  readonly frameCache: Map<LiveCameraEntry, CachedCameraFrame>;
}

function allocGeomPool(
  staticGeoms: readonly CompiledCameraGeom[],
  dynamicGeoms: readonly CompiledCameraGeom[],
): GeomPoolArrays {
  const staticCount = staticGeoms.length;
  const dynamicCount = dynamicGeoms.length;
  const totalCount = staticCount + dynamicCount;
  const metas: CompiledCameraGeom[] = new Array(totalCount);
  const bodyIds = new Int32Array(totalCount);
  const geomIds = new Int32Array(totalCount);
  const centerOffX = new Float64Array(totalCount);
  const centerOffY = new Float64Array(totalCount);
  const centerOffZ = new Float64Array(totalCount);
  const boundRadiusM = new Float64Array(totalCount);
  const boundRadiusSq = new Float64Array(totalCount);

  for (let i = 0; i < staticCount; i += 1) {
    const g = staticGeoms[i]!;
    metas[i] = g;
    bodyIds[i] = g.mjBodyId;
    geomIds[i] = g.mjGeomId;
    centerOffX[i] = g.centerOffsetJ[0];
    centerOffY[i] = g.centerOffsetJ[1];
    centerOffZ[i] = g.centerOffsetJ[2];
    boundRadiusM[i] = g.boundRadiusM;
    boundRadiusSq[i] = g.boundRadiusM * g.boundRadiusM;
  }
  for (let i = 0; i < dynamicCount; i += 1) {
    const slot = staticCount + i;
    const g = dynamicGeoms[i]!;
    metas[slot] = g;
    bodyIds[slot] = g.mjBodyId;
    geomIds[slot] = g.mjGeomId;
    centerOffX[slot] = g.centerOffsetJ[0];
    centerOffY[slot] = g.centerOffsetJ[1];
    centerOffZ[slot] = g.centerOffsetJ[2];
    boundRadiusM[slot] = g.boundRadiusM;
    boundRadiusSq[slot] = g.boundRadiusM * g.boundRadiusM;
  }

  const preparedStamp = new Int32Array(totalCount);
  preparedStamp.fill(-1);

  return {
    totalCount,
    staticCount,
    dynamicCount,
    metas,
    bodyIds,
    geomIds,
    centerOffX,
    centerOffY,
    centerOffZ,
    pxJ: new Float64Array(totalCount),
    pyJ: new Float64Array(totalCount),
    pzJ: new Float64Array(totalCount),
    rmat: new Float64Array(totalCount * 9),
    aabbMinX: new Float64Array(totalCount),
    aabbMinY: new Float64Array(totalCount),
    aabbMinZ: new Float64Array(totalCount),
    aabbMaxX: new Float64Array(totalCount),
    aabbMaxY: new Float64Array(totalCount),
    aabbMaxZ: new Float64Array(totalCount),
    boundRadiusM,
    boundRadiusSq,
    preparedStamp,
    rx: new Float64Array(totalCount),
    ry: new Float64Array(totalCount),
    rz: new Float64Array(totalCount),
    rSq: new Float64Array(totalCount),
    minT: new Float64Array(totalCount),
    oxL: new Float64Array(totalCount),
    oyL: new Float64Array(totalCount),
    ozL: new Float64Array(totalCount),
  };
}

function allocBvhTree(startSlot: number, count: number): BvhTree {
  const maxNodes = Math.max(1, count * 2);
  const geomSlots = new Int32Array(count);
  for (let i = 0; i < count; i += 1) {
    geomSlots[i] = startSlot + i;
  }
  return {
    capacity: count,
    startSlot,
    count,
    geomSlots,
    nodeMinX: new Float64Array(maxNodes),
    nodeMinY: new Float64Array(maxNodes),
    nodeMinZ: new Float64Array(maxNodes),
    nodeMaxX: new Float64Array(maxNodes),
    nodeMaxY: new Float64Array(maxNodes),
    nodeMaxZ: new Float64Array(maxNodes),
    nodeLeft: new Int32Array(maxNodes),
    nodeRight: new Int32Array(maxNodes),
    nodeFirst: new Int32Array(maxNodes),
    nodeCount: new Int32Array(maxNodes),
    nodeUsed: 0,
  };
}

function updatePoolRangePoses(
  pool: GeomPoolArrays,
  startSlot: number,
  endSlot: number,
  geomXpos: Float64Array,
  geomXmat: Float64Array,
): void {
  const {
    metas,
    geomIds,
    centerOffX,
    centerOffY,
    centerOffZ,
    pxJ,
    pyJ,
    pzJ,
    rmat,
    aabbMinX,
    aabbMinY,
    aabbMinZ,
    aabbMaxX,
    aabbMaxY,
    aabbMaxZ,
  } = pool;

  for (let slot = startSlot; slot < endSlot; slot += 1) {
    const geomId = geomIds[slot]!;
    const g3 = geomId * 3;
    const g9 = geomId * 9;
    const s9 = slot * 9;

    const r00 = geomXmat[g9] ?? 1;
    const r01 = geomXmat[g9 + 1] ?? 0;
    const r02 = geomXmat[g9 + 2] ?? 0;
    const r10 = geomXmat[g9 + 3] ?? 0;
    const r11 = geomXmat[g9 + 4] ?? 1;
    const r12 = geomXmat[g9 + 5] ?? 0;
    const r20 = geomXmat[g9 + 6] ?? 0;
    const r21 = geomXmat[g9 + 7] ?? 0;
    const r22 = geomXmat[g9 + 8] ?? 1;

    rmat[s9] = r00;
    rmat[s9 + 1] = r01;
    rmat[s9 + 2] = r02;
    rmat[s9 + 3] = r10;
    rmat[s9 + 4] = r11;
    rmat[s9 + 5] = r12;
    rmat[s9 + 6] = r20;
    rmat[s9 + 7] = r21;
    rmat[s9 + 8] = r22;

    const cxOff = centerOffX[slot]!;
    const cyOff = centerOffY[slot]!;
    const czOff = centerOffZ[slot]!;
    const cx = (geomXpos[g3] ?? 0) + r00 * cxOff + r01 * cyOff + r02 * czOff;
    const cy = (geomXpos[g3 + 1] ?? 0) + r10 * cxOff + r11 * cyOff + r12 * czOff;
    const cz = (geomXpos[g3 + 2] ?? 0) + r20 * cxOff + r21 * cyOff + r22 * czOff;
    pxJ[slot] = cx;
    pyJ[slot] = cy;
    pzJ[slot] = cz;

    const shape = metas[slot]!.shape;
    let ex: number;
    let ey: number;
    let ez: number;
    if (shape.kind === 'box') {
      const [hx, hy, hz] = shape.halfExtentsJ;
      ex = Math.abs(r00) * hx + Math.abs(r01) * hy + Math.abs(r02) * hz;
      ey = Math.abs(r10) * hx + Math.abs(r11) * hy + Math.abs(r12) * hz;
      ez = Math.abs(r20) * hx + Math.abs(r21) * hy + Math.abs(r22) * hz;
    } else if (shape.kind === 'sphere') {
      ex = shape.radiusM;
      ey = shape.radiusM;
      ez = shape.radiusM;
    } else if (shape.kind === 'cylinder') {
      const r = shape.radiusM;
      const hz = shape.halfLengthM;
      ex = Math.abs(r02) * hz + r * Math.sqrt(Math.max(0, 1 - r02 * r02));
      ey = Math.abs(r12) * hz + r * Math.sqrt(Math.max(0, 1 - r12 * r12));
      ez = Math.abs(r22) * hz + r * Math.sqrt(Math.max(0, 1 - r22 * r22));
    } else {
      const r = shape.radiusM;
      const hz = shape.halfLengthM;
      ex = Math.abs(r02) * hz + r;
      ey = Math.abs(r12) * hz + r;
      ez = Math.abs(r22) * hz + r;
    }

    aabbMinX[slot] = cx - ex;
    aabbMinY[slot] = cy - ey;
    aabbMinZ[slot] = cz - ez;
    aabbMaxX[slot] = cx + ex;
    aabbMaxY[slot] = cy + ey;
    aabbMaxZ[slot] = cz + ez;
  }
}

function buildBvhSubtree(
  tree: BvhTree,
  pool: GeomPoolArrays,
  nodeIdx: number,
  first: number,
  end: number,
): void {
  const { geomSlots } = tree;
  const { aabbMinX, aabbMinY, aabbMinZ, aabbMaxX, aabbMaxY, aabbMaxZ, pxJ, pyJ, pzJ } = pool;

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let cMinX = Infinity;
  let cMinY = Infinity;
  let cMinZ = Infinity;
  let cMaxX = -Infinity;
  let cMaxY = -Infinity;
  let cMaxZ = -Infinity;

  for (let i = first; i < end; i += 1) {
    const s = geomSlots[i]!;
    if (aabbMinX[s]! < minX) minX = aabbMinX[s]!;
    if (aabbMinY[s]! < minY) minY = aabbMinY[s]!;
    if (aabbMinZ[s]! < minZ) minZ = aabbMinZ[s]!;
    if (aabbMaxX[s]! > maxX) maxX = aabbMaxX[s]!;
    if (aabbMaxY[s]! > maxY) maxY = aabbMaxY[s]!;
    if (aabbMaxZ[s]! > maxZ) maxZ = aabbMaxZ[s]!;

    const cx = pxJ[s]!;
    const cy = pyJ[s]!;
    const cz = pzJ[s]!;
    if (cx < cMinX) cMinX = cx;
    if (cy < cMinY) cMinY = cy;
    if (cz < cMinZ) cMinZ = cz;
    if (cx > cMaxX) cMaxX = cx;
    if (cy > cMaxY) cMaxY = cy;
    if (cz > cMaxZ) cMaxZ = cz;
  }

  tree.nodeMinX[nodeIdx] = minX;
  tree.nodeMinY[nodeIdx] = minY;
  tree.nodeMinZ[nodeIdx] = minZ;
  tree.nodeMaxX[nodeIdx] = maxX;
  tree.nodeMaxY[nodeIdx] = maxY;
  tree.nodeMaxZ[nodeIdx] = maxZ;

  const n = end - first;
  if (n <= BVH_LEAF_MAX) {
    tree.nodeFirst[nodeIdx] = first;
    tree.nodeCount[nodeIdx] = n;
    return;
  }

  const spanX = cMaxX - cMinX;
  const spanY = cMaxY - cMinY;
  const spanZ = cMaxZ - cMinZ;
  let mid = first;

  if (spanX >= spanY && spanX >= spanZ && spanX > 1e-9) {
    const split = 0.5 * (cMinX + cMaxX);
    for (let i = first; i < end; i += 1) {
      const s = geomSlots[i]!;
      if (pxJ[s]! < split) {
        geomSlots[i] = geomSlots[mid]!;
        geomSlots[mid] = s;
        mid += 1;
      }
    }
  } else if (spanY >= spanZ && spanY > 1e-9) {
    const split = 0.5 * (cMinY + cMaxY);
    for (let i = first; i < end; i += 1) {
      const s = geomSlots[i]!;
      if (pyJ[s]! < split) {
        geomSlots[i] = geomSlots[mid]!;
        geomSlots[mid] = s;
        mid += 1;
      }
    }
  } else if (spanZ > 1e-9) {
    const split = 0.5 * (cMinZ + cMaxZ);
    for (let i = first; i < end; i += 1) {
      const s = geomSlots[i]!;
      if (pzJ[s]! < split) {
        geomSlots[i] = geomSlots[mid]!;
        geomSlots[mid] = s;
        mid += 1;
      }
    }
  }

  if (mid === first || mid === end) {
    mid = (first + end) >> 1;
  }

  const leftIdx = tree.nodeUsed;
  const rightIdx = leftIdx + 1;
  tree.nodeUsed += 2;
  tree.nodeLeft[nodeIdx] = leftIdx;
  tree.nodeRight[nodeIdx] = rightIdx;
  tree.nodeCount[nodeIdx] = 0;

  buildBvhSubtree(tree, pool, leftIdx, first, mid);
  buildBvhSubtree(tree, pool, rightIdx, mid, end);
}

function rebuildBvhTree(tree: BvhTree, pool: GeomPoolArrays): void {
  if (tree.count === 0) {
    tree.nodeUsed = 0;
    return;
  }
  for (let i = 0; i < tree.count; i += 1) {
    tree.geomSlots[i] = tree.startSlot + i;
  }
  tree.nodeUsed = 1;
  buildBvhSubtree(tree, pool, 0, 0, tree.count);
}

export function createCameraSceneRuntime(
  geoms: readonly CompiledCameraGeom[],
  cameras: readonly LiveCameraEntry[],
  bodyXpos: Float64Array,
  bodyXquat: Float64Array,
  geomXpos: Float64Array,
  geomXmat: Float64Array,
): CameraSceneRuntime {
  const staticGeoms: CompiledCameraGeom[] = [];
  const dynamicGeoms: CompiledCameraGeom[] = [];
  const allBodySet = new Set<number>();
  const dynGeomBodySet = new Set<number>();

  for (let i = 0; i < geoms.length; i += 1) {
    const g = geoms[i]!;
    if (g.mjBodyId === 0) {
      staticGeoms.push(g);
    } else {
      dynamicGeoms.push(g);
      allBodySet.add(g.mjBodyId);
      dynGeomBodySet.add(g.mjBodyId);
    }
  }
  for (let i = 0; i < cameras.length; i += 1) {
    const c = cameras[i]!;
    if (c.mjBodyId !== 0) {
      allBodySet.add(c.mjBodyId);
    }
  }

  const activeAllBodyIds = Int32Array.from(Array.from(allBodySet).sort((a, b) => a - b));
  const activeDynGeomBodyIds = Int32Array.from(Array.from(dynGeomBodySet).sort((a, b) => a - b));
  const lastAllPoseSnap = new Float64Array(activeAllBodyIds.length * 7);
  const lastDynGeomPoseSnap = new Float64Array(activeDynGeomBodyIds.length * 7);

  snapshotBodyPoses(activeAllBodyIds, bodyXpos, bodyXquat, lastAllPoseSnap);
  snapshotBodyPoses(activeDynGeomBodyIds, bodyXpos, bodyXquat, lastDynGeomPoseSnap);

  const pool = allocGeomPool(staticGeoms, dynamicGeoms);
  const staticBvh = allocBvhTree(0, staticGeoms.length);
  const dynamicBvh = allocBvhTree(staticGeoms.length, dynamicGeoms.length);

  if (staticGeoms.length > 0) {
    updatePoolRangePoses(pool, 0, staticGeoms.length, geomXpos, geomXmat);
    rebuildBvhTree(staticBvh, pool);
  }
  if (dynamicGeoms.length > 0) {
    updatePoolRangePoses(pool, staticGeoms.length, pool.totalCount, geomXpos, geomXmat);
    rebuildBvhTree(dynamicBvh, pool);
  }

  return {
    pool,
    staticBvh,
    dynamicBvh,
    activeAllBodyIds,
    activeDynGeomBodyIds,
    lastAllPoseSnap,
    lastDynGeomPoseSnap,
    lastActiveSnap: new Uint8Array(activeAllBodyIds.length).fill(1),
    lastCheckedEpoch: 0,
    poseVersion: 0,
    dynamicBvhDirty: false,
    frameStamp: 0,
    bvhStack: new Int32Array(128),
    tileGeomOffsets: new Int32Array(2048),
    tileGeomIndices: new Int32Array(4096),
    frameCache: new Map(),
  };
}

function snapshotBodyPoses(
  bodyIds: Int32Array,
  bodyXpos: Float64Array,
  bodyXquat: Float64Array,
  outSnap: Float64Array,
): void {
  for (let i = 0; i < bodyIds.length; i += 1) {
    const b = bodyIds[i]!;
    const p = b * 3;
    const q = b * 4;
    const s = i * 7;
    outSnap[s] = bodyXpos[p] ?? 0;
    outSnap[s + 1] = bodyXpos[p + 1] ?? 0;
    outSnap[s + 2] = bodyXpos[p + 2] ?? 0;
    outSnap[s + 3] = bodyXquat[q] ?? 1;
    outSnap[s + 4] = bodyXquat[q + 1] ?? 0;
    outSnap[s + 5] = bodyXquat[q + 2] ?? 0;
    outSnap[s + 6] = bodyXquat[q + 3] ?? 0;
  }
}

function diffAndUpdatePoseSnap(
  bodyIds: Int32Array,
  bodyXpos: Float64Array,
  bodyXquat: Float64Array,
  snap: Float64Array,
): boolean {
  const n = bodyIds.length;
  for (let i = 0; i < n; i += 1) {
    const b = bodyIds[i]!;
    const p = b * 3;
    const q = b * 4;
    const s = i * 7;
    if (
      snap[s] !== (bodyXpos[p] ?? 0) ||
      snap[s + 1] !== (bodyXpos[p + 1] ?? 0) ||
      snap[s + 2] !== (bodyXpos[p + 2] ?? 0) ||
      snap[s + 3] !== (bodyXquat[q] ?? 1) ||
      snap[s + 4] !== (bodyXquat[q + 1] ?? 0) ||
      snap[s + 5] !== (bodyXquat[q + 2] ?? 0) ||
      snap[s + 6] !== (bodyXquat[q + 3] ?? 0)
    ) {
      for (let k = i; k < n; k += 1) {
        const kb = bodyIds[k]!;
        const kp = kb * 3;
        const kq = kb * 4;
        const ks = k * 7;
        snap[ks] = bodyXpos[kp] ?? 0;
        snap[ks + 1] = bodyXpos[kp + 1] ?? 0;
        snap[ks + 2] = bodyXpos[kp + 2] ?? 0;
        snap[ks + 3] = bodyXquat[kq] ?? 1;
        snap[ks + 4] = bodyXquat[kq + 1] ?? 0;
        snap[ks + 5] = bodyXquat[kq + 2] ?? 0;
        snap[ks + 6] = bodyXquat[kq + 3] ?? 0;
      }
      return true;
    }
  }
  return false;
}

function syncCameraSceneRuntime(
  runtime: CameraSceneRuntime,
  worldStepEpoch: number,
  bodyXpos: Float64Array,
  bodyXquat: Float64Array,
  isBodyActive?: (mjBodyId: number) => boolean,
): void {
  let activeChanged = false;
  if (isBodyActive !== undefined) {
    const ids = runtime.activeAllBodyIds;
    const snap = runtime.lastActiveSnap;
    for (let i = 0; i < ids.length; i += 1) {
      const next = isBodyActive(ids[i]!) ? 1 : 0;
      if (snap[i] !== next) {
        snap[i] = next;
        activeChanged = true;
      }
    }
  }
  if (activeChanged) {
    runtime.poseVersion += 1;
  }
  if (worldStepEpoch === runtime.lastCheckedEpoch) return;
  runtime.lastCheckedEpoch = worldStepEpoch;
  if (
    diffAndUpdatePoseSnap(runtime.activeAllBodyIds, bodyXpos, bodyXquat, runtime.lastAllPoseSnap)
  ) {
    if (!activeChanged) runtime.poseVersion += 1;
    if (
      runtime.activeDynGeomBodyIds.length > 0 &&
      diffAndUpdatePoseSnap(
        runtime.activeDynGeomBodyIds,
        bodyXpos,
        bodyXquat,
        runtime.lastDynGeomPoseSnap,
      )
    ) {
      runtime.dynamicBvhDirty = true;
    }
  }
}

function aabbIntersectsTileCone(
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
  ox: number,
  oy: number,
  oz: number,
  fwdX: number,
  fwdY: number,
  fwdZ: number,
  wAx: number,
  wAy: number,
  wAz: number,
  cosA: number,
  sinA: number,
  radialDepth: boolean,
  nearM: number,
  farM: number,
  nearTileM: number,
  farTileM: number,
): boolean {
  const hx = (maxX - minX) * 0.5;
  const hy = (maxY - minY) * 0.5;
  const hz = (maxZ - minZ) * 0.5;
  const rcx = minX + hx - ox;
  const rcy = minY + hy - oy;
  const rcz = minZ + hz - oz;

  if (!radialDepth) {
    const projFwd = rcx * fwdX + rcy * fwdY + rcz * fwdZ;
    const radFwd = Math.abs(fwdX) * hx + Math.abs(fwdY) * hy + Math.abs(fwdZ) * hz;
    if (projFwd + radFwd < nearM || projFwd - radFwd > farM) return false;
  }

  const dx = rcx < -hx ? rcx + hx : rcx > hx ? rcx - hx : 0;
  const dy = rcy < -hy ? rcy + hy : rcy > hy ? rcy - hy : 0;
  const dz = rcz < -hz ? rcz + hz : rcz > hz ? rcz - hz : 0;
  const minDistSq = dx * dx + dy * dy + dz * dz;
  if (minDistSq > farTileM * farTileM) return false;

  if (nearTileM > 0) {
    const fx = Math.abs(rcx) + hx;
    const fy = Math.abs(rcy) + hy;
    const fz = Math.abs(rcz) + hz;
    if (fx * fx + fy * fy + fz * fz < nearTileM * nearTileM) return false;
  }

  if (minDistSq === 0) return true;

  if (cosA >= 0) {
    const projA = rcx * wAx + rcy * wAy + rcz * wAz;
    const radA = Math.abs(wAx) * hx + Math.abs(wAy) * hy + Math.abs(wAz) * hz;
    if (projA + radA < 0 || projA - radA > farTileM) return false;

    const px = rcx - projA * wAx;
    const py = rcy - projA * wAy;
    const pz = rcz - projA * wAz;
    const pLenSq = px * px + py * py + pz * pz;
    if (pLenSq > 1e-18) {
      const invPLen = 1 / Math.sqrt(pLenSq);
      const vx = px * invPLen;
      const vy = py * invPLen;
      const vz = pz * invPLen;
      const nx = vx * cosA - wAx * sinA;
      const ny = vy * cosA - wAy * sinA;
      const nz = vz * cosA - wAz * sinA;
      const centerDotN = rcx * nx + rcy * ny + rcz * nz;
      const radN = Math.abs(nx) * hx + Math.abs(ny) * hy + Math.abs(nz) * hz;
      if (centerDotN - radN > 0) return false;
    }
  }

  return true;
}

function collectBvhGeomsForTile(
  tree: BvhTree,
  runtime: CameraSceneRuntime,
  excludeBodyId: number,
  oxJ: number,
  oyJ: number,
  ozJ: number,
  fwdX: number,
  fwdY: number,
  fwdZ: number,
  wAx: number,
  wAy: number,
  wAz: number,
  cosA: number,
  sinA: number,
  cosASq: number,
  radialDepth: boolean,
  nearM: number,
  farM: number,
  nearTileM: number,
  farTileM: number,
  writePos: number,
  isBodyActive?: (mjBodyId: number) => boolean,
): number {
  if (tree.nodeUsed === 0) return writePos;

  const pool = runtime.pool;
  const frameStamp = runtime.frameStamp;
  const {
    nodeMinX,
    nodeMinY,
    nodeMinZ,
    nodeMaxX,
    nodeMaxY,
    nodeMaxZ,
    nodeLeft,
    nodeRight,
    nodeFirst,
    nodeCount,
    geomSlots,
  } = tree;
  const {
    bodyIds,
    pxJ,
    pyJ,
    pzJ,
    rmat,
    aabbMinX,
    aabbMinY,
    aabbMinZ,
    aabbMaxX,
    aabbMaxY,
    aabbMaxZ,
    boundRadiusM,
    boundRadiusSq,
    preparedStamp,
    rx,
    ry,
    rz,
    rSq,
    minT,
    oxL,
    oyL,
    ozL,
  } = pool;

  let stack = runtime.bvhStack;
  let sp = 1;
  stack[0] = 0;

  while (sp > 0) {
    sp -= 1;
    const nodeIdx = stack[sp]!;
    if (
      !aabbIntersectsTileCone(
        nodeMinX[nodeIdx]!,
        nodeMinY[nodeIdx]!,
        nodeMinZ[nodeIdx]!,
        nodeMaxX[nodeIdx]!,
        nodeMaxY[nodeIdx]!,
        nodeMaxZ[nodeIdx]!,
        oxJ,
        oyJ,
        ozJ,
        fwdX,
        fwdY,
        fwdZ,
        wAx,
        wAy,
        wAz,
        cosA,
        sinA,
        radialDepth,
        nearM,
        farM,
        nearTileM,
        farTileM,
      )
    ) {
      continue;
    }

    const leafCount = nodeCount[nodeIdx]!;
    if (leafCount > 0) {
      const first = nodeFirst[nodeIdx]!;
      const end = first + leafCount;
      for (let i = first; i < end; i += 1) {
        const slot = geomSlots[i]!;
        const bodyId = bodyIds[slot]!;
        if (bodyId === excludeBodyId || (isBodyActive !== undefined && !isBodyActive(bodyId))) {
          continue;
        }
        if (
          !aabbIntersectsTileCone(
            aabbMinX[slot]!,
            aabbMinY[slot]!,
            aabbMinZ[slot]!,
            aabbMaxX[slot]!,
            aabbMaxY[slot]!,
            aabbMaxZ[slot]!,
            oxJ,
            oyJ,
            ozJ,
            fwdX,
            fwdY,
            fwdZ,
            wAx,
            wAy,
            wAz,
            cosA,
            sinA,
            radialDepth,
            nearM,
            farM,
            nearTileM,
            farTileM,
          )
        ) {
          continue;
        }

        let grx: number;
        let gry: number;
        let grz: number;
        let grSq: number;
        if (preparedStamp[slot] === frameStamp) {
          grx = rx[slot]!;
          gry = ry[slot]!;
          grz = rz[slot]!;
          grSq = rSq[slot]!;
        } else {
          grx = pxJ[slot]! - oxJ;
          gry = pyJ[slot]! - oyJ;
          grz = pzJ[slot]! - ozJ;
          grSq = grx * grx + gry * gry + grz * grz;
          const rad = boundRadiusM[slot]!;
          const mt = Math.sqrt(grSq) - rad - 1e-9;
          rx[slot] = grx;
          ry[slot] = gry;
          rz[slot] = grz;
          rSq[slot] = grSq;
          minT[slot] = mt > 0 ? mt : 0;
          const s9 = slot * 9;
          const r00 = rmat[s9]!;
          const r01 = rmat[s9 + 1]!;
          const r02 = rmat[s9 + 2]!;
          const r10 = rmat[s9 + 3]!;
          const r11 = rmat[s9 + 4]!;
          const r12 = rmat[s9 + 5]!;
          const r20 = rmat[s9 + 6]!;
          const r21 = rmat[s9 + 7]!;
          const r22 = rmat[s9 + 8]!;
          oxL[slot] = -r00 * grx - r10 * gry - r20 * grz;
          oyL[slot] = -r01 * grx - r11 * gry - r21 * grz;
          ozL[slot] = -r02 * grx - r12 * gry - r22 * grz;
          preparedStamp[slot] = frameStamp;
        }

        const rad = boundRadiusM[slot]!;
        const radSq = boundRadiusSq[slot]!;
        const maxReach = farTileM + rad;
        if (grSq > maxReach * maxReach) continue;
        if (nearTileM > rad) {
          const minReach = nearTileM - rad;
          if (grSq < minReach * minReach) continue;
        }
        if (!radialDepth) {
          const projFwd = grx * fwdX + gry * fwdY + grz * fwdZ;
          if (projFwd > farM + rad || projFwd < nearM - rad) continue;
        }

        const rem = grSq - radSq;
        if (cosA >= 0 && rem > 0) {
          const proj = grx * wAx + gry * wAy + grz * wAz;
          const lhs = proj + rad * sinA;
          if (lhs < 0 || lhs * lhs < cosASq * rem) continue;
        }

        if (writePos >= runtime.tileGeomIndices.length) {
          const grown = new Int32Array(runtime.tileGeomIndices.length * 2);
          grown.set(runtime.tileGeomIndices);
          runtime.tileGeomIndices = grown;
        }
        runtime.tileGeomIndices[writePos] = slot;
        writePos += 1;
      }
      continue;
    }

    if (sp + 2 > stack.length) {
      const grown = new Int32Array(stack.length * 2);
      grown.set(stack);
      stack = grown;
      runtime.bvhStack = grown;
    }
    stack[sp] = nodeRight[nodeIdx]!;
    stack[sp + 1] = nodeLeft[nodeIdx]!;
    sp += 2;
  }

  return writePos;
}

function sortTileGeomSliceByMinT(
  indices: Int32Array,
  minT: Float64Array,
  start: number,
  end: number,
): void {
  for (let i = start + 1; i < end; i += 1) {
    const keySlot = indices[i]!;
    const keyDist = minT[keySlot]!;
    let j = i - 1;
    while (j >= start && minT[indices[j]!]! > keyDist) {
      indices[j + 1] = indices[j]!;
      j -= 1;
    }
    indices[j + 1] = keySlot;
  }
}

function applyNoiseIntoBytes(camera: LiveCameraEntry, src: Uint8Array, dst: Uint8Array): void {
  const { width, height, format, rayTable, noiseStd, sampleNoise } = camera;
  const pixelCount = width * height;
  const validMask = rayTable.validMask;

  if (format === 'rgb') {
    for (let pixelIndex = 0; pixelIndex < pixelCount; pixelIndex += 1) {
      const idx3 = pixelIndex * 3;
      if (validMask !== undefined && validMask[pixelIndex] === 0) {
        dst[idx3] = 0;
        dst[idx3 + 1] = 0;
        dst[idx3 + 2] = 0;
        continue;
      }
      const r = Math.round(src[idx3]! + sampleNoise() * noiseStd);
      const g = Math.round(src[idx3 + 1]! + sampleNoise() * noiseStd);
      const b = Math.round(src[idx3 + 2]! + sampleNoise() * noiseStd);
      dst[idx3] = r < 0 ? 0 : r > 255 ? 255 : r;
      dst[idx3 + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
      dst[idx3 + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
    }
  } else {
    for (let pixelIndex = 0; pixelIndex < pixelCount; pixelIndex += 1) {
      if (validMask !== undefined && validMask[pixelIndex] === 0) {
        dst[pixelIndex] = 0;
        continue;
      }
      const luma = Math.round(src[pixelIndex]! + sampleNoise() * noiseStd);
      dst[pixelIndex] = luma < 0 ? 0 : luma > 255 ? 255 : luma;
    }
  }
}

function emitCameraOutput(
  camera: LiveCameraEntry,
  baseData: Uint8Array | Float32Array,
  applyNoise: boolean,
): ModelCameraFrame {
  const { width, height, format } = camera;
  if (format === 'depth') {
    return {
      width,
      height,
      format,
      data: (baseData as Float32Array).slice(),
    };
  }

  const baseBytes = baseData as Uint8Array;
  const noiseStd = applyNoise && camera.noiseStd > 0 ? camera.noiseStd : 0;
  if (noiseStd === 0) {
    return {
      width,
      height,
      format,
      data: baseBytes.slice(),
    };
  }

  const out = new Uint8Array(baseBytes.length);
  applyNoiseIntoBytes(camera, baseBytes, out);
  return {
    width,
    height,
    format,
    data: out,
  };
}

let transientRuntime: CameraSceneRuntime | undefined;

function getOrBuildTransientRuntime(
  geoms: readonly CompiledCameraGeom[],
  geomXpos: Float64Array,
  geomXmat: Float64Array,
): CameraSceneRuntime {
  const count = geoms.length;
  if (
    transientRuntime === undefined ||
    transientRuntime.pool.totalCount < count ||
    transientRuntime.staticBvh.capacity < count ||
    transientRuntime.dynamicBvh.capacity < count
  ) {
    const cap = Math.max(16, count);
    const dummyMetas = new Array<CompiledCameraGeom>(cap);
    transientRuntime = {
      pool: {
        totalCount: cap,
        staticCount: 0,
        dynamicCount: cap,
        metas: dummyMetas,
        bodyIds: new Int32Array(cap),
        geomIds: new Int32Array(cap),
        centerOffX: new Float64Array(cap),
        centerOffY: new Float64Array(cap),
        centerOffZ: new Float64Array(cap),
        pxJ: new Float64Array(cap),
        pyJ: new Float64Array(cap),
        pzJ: new Float64Array(cap),
        rmat: new Float64Array(cap * 9),
        aabbMinX: new Float64Array(cap),
        aabbMinY: new Float64Array(cap),
        aabbMinZ: new Float64Array(cap),
        aabbMaxX: new Float64Array(cap),
        aabbMaxY: new Float64Array(cap),
        aabbMaxZ: new Float64Array(cap),
        boundRadiusM: new Float64Array(cap),
        boundRadiusSq: new Float64Array(cap),
        preparedStamp: new Int32Array(cap).fill(-1),
        rx: new Float64Array(cap),
        ry: new Float64Array(cap),
        rz: new Float64Array(cap),
        rSq: new Float64Array(cap),
        minT: new Float64Array(cap),
        oxL: new Float64Array(cap),
        oyL: new Float64Array(cap),
        ozL: new Float64Array(cap),
      },
      staticBvh: allocBvhTree(0, 0),
      dynamicBvh: allocBvhTree(0, cap),
      activeAllBodyIds: new Int32Array(0),
      activeDynGeomBodyIds: new Int32Array(0),
      lastAllPoseSnap: new Float64Array(0),
      lastDynGeomPoseSnap: new Float64Array(0),
      lastActiveSnap: new Uint8Array(0),
      lastCheckedEpoch: -1,
      poseVersion: 0,
      dynamicBvhDirty: false,
      frameStamp: 0,
      bvhStack: new Int32Array(128),
      tileGeomOffsets: new Int32Array(2048),
      tileGeomIndices: new Int32Array(4096),
      frameCache: new Map(),
    };
  }

  const pool = transientRuntime.pool;
  const metas = pool.metas as CompiledCameraGeom[];
  for (let i = 0; i < count; i += 1) {
    const g = geoms[i]!;
    metas[i] = g;
    pool.bodyIds[i] = g.mjBodyId;
    pool.geomIds[i] = g.mjGeomId;
    pool.centerOffX[i] = g.centerOffsetJ[0];
    pool.centerOffY[i] = g.centerOffsetJ[1];
    pool.centerOffZ[i] = g.centerOffsetJ[2];
    pool.boundRadiusM[i] = g.boundRadiusM;
    pool.boundRadiusSq[i] = g.boundRadiusM * g.boundRadiusM;
  }
  transientRuntime.staticBvh.nodeUsed = 0;
  if (count > 0) {
    updatePoolRangePoses(pool, 0, count, geomXpos, geomXmat);
    for (let i = 0; i < count; i += 1) {
      transientRuntime.dynamicBvh.geomSlots[i] = i;
    }
    transientRuntime.dynamicBvh.nodeUsed = 1;
    buildBvhSubtree(transientRuntime.dynamicBvh, pool, 0, 0, count);
  } else {
    transientRuntime.dynamicBvh.nodeUsed = 0;
  }
  return transientRuntime;
}

function renderBaseFrameInto(
  camera: LiveCameraEntry,
  ground: GroundCameraConfig,
  bodyXpos: Float64Array,
  bodyXquat: Float64Array,
  runtime: CameraSceneRuntime,
  outDepth: Float32Array | undefined,
  outBytes: Uint8Array | undefined,
  isBodyActive?: (mjBodyId: number) => boolean,
): void {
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

  const { rayDirs, tiles, validMask, vignetteGain, radialDepth } = rayTable;
  const {
    tileSize,
    tileCols,
    tileRows,
    validCounts,
    axisX,
    axisY,
    axisZ,
    cosHalfAngle,
    sinHalfAngle,
    minRz: tileMinRzArr,
    maxRz: tileMaxRzArr,
  } = tiles;
  const tileCount = tileCols * tileRows;

  if (runtime.tileGeomOffsets.length < tileCount + 1) {
    runtime.tileGeomOffsets = new Int32Array(tileCount + 1);
  }
  const tileGeomOffsets = runtime.tileGeomOffsets;

  runtime.frameStamp += 1;
  const hasStatic = camera.mjBodyId !== 0 && runtime.staticBvh.nodeUsed > 0;
  const hasDynamic = runtime.dynamicBvh.nodeUsed > 0;
  let writePos = 0;

  for (let ti = 0; ti < tileCount; ti += 1) {
    tileGeomOffsets[ti] = writePos;
    if (validCounts[ti] === 0 || (!hasStatic && !hasDynamic)) continue;

    const lax = axisX[ti]!;
    const lay = axisY[ti]!;
    const laz = axisZ[ti]!;
    const wAx = fwdX * laz + rightX * lax + upX * lay;
    const wAy = fwdY * laz + rightY * lax + upY * lay;
    const wAz = fwdZ * laz + rightZ * lax + upZ * lay;
    const cosA = cosHalfAngle[ti]!;
    const sinA = sinHalfAngle[ti]!;
    const cosASq = cosA * cosA;
    const farTileM = radialDepth ? farM : farM / Math.max(1e-6, tileMinRzArr[ti]!);
    const nearTileM = radialDepth ? nearM : nearM / Math.max(1e-6, tileMaxRzArr[ti]!);
    const tileStart = writePos;

    if (hasStatic) {
      writePos = collectBvhGeomsForTile(
        runtime.staticBvh,
        runtime,
        camera.mjBodyId,
        camOxJ,
        camOyJ,
        camOzJ,
        fwdX,
        fwdY,
        fwdZ,
        wAx,
        wAy,
        wAz,
        cosA,
        sinA,
        cosASq,
        radialDepth,
        nearM,
        farM,
        nearTileM,
        farTileM,
        writePos,
        isBodyActive,
      );
    }
    if (hasDynamic) {
      writePos = collectBvhGeomsForTile(
        runtime.dynamicBvh,
        runtime,
        camera.mjBodyId,
        camOxJ,
        camOyJ,
        camOzJ,
        fwdX,
        fwdY,
        fwdZ,
        wAx,
        wAy,
        wAz,
        cosA,
        sinA,
        cosASq,
        radialDepth,
        nearM,
        farM,
        nearTileM,
        farTileM,
        writePos,
        isBodyActive,
      );
    }

    if (writePos - tileStart > 1) {
      sortTileGeomSliceByMinT(runtime.tileGeomIndices, runtime.pool.minT, tileStart, writePos);
    }
  }
  tileGeomOffsets[tileCount] = writePos;

  const pool = runtime.pool;
  const {
    metas,
    rmat,
    centerOffX,
    centerOffY,
    centerOffZ,
    rx: gRxArr,
    ry: gRyArr,
    rz: gRzArr,
    rSq: gRSqArr,
    minT: gMinTArr,
    oxL: gOxLArr,
    oyL: gOyLArr,
    ozL: gOzLArr,
    boundRadiusM: gRadArr,
    boundRadiusSq: gRadSqArr,
  } = pool;
  const tileGeomIndices = runtime.tileGeomIndices;

  const isDepth = format === 'depth';
  const isRgb = format === 'rgb';
  const groundEnabled = ground.enabled;
  const groundYM = ground.yM;
  const hasTapes = ground.tapes !== undefined && ground.tapes.length > 0;
  const tapes = ground.tapes;
  const groundTex = ground.texture;

  for (let ty = 0; ty < tileRows; ty += 1) {
    const y0 = ty * tileSize;
    const y1 = Math.min(height, y0 + tileSize);
    for (let tx = 0; tx < tileCols; tx += 1) {
      const x0 = tx * tileSize;
      const x1 = Math.min(width, x0 + tileSize);
      const ti = ty * tileCols + tx;

      if (validCounts[ti] === 0) {
        for (let py = y0; py < y1; py += 1) {
          const row = py * width;
          for (let px = x0; px < x1; px += 1) {
            const pixelIndex = row + px;
            if (isDepth) {
              outDepth![pixelIndex] = farMm;
            } else if (isRgb) {
              const idx3 = pixelIndex * 3;
              outBytes![idx3] = 0;
              outBytes![idx3 + 1] = 0;
              outBytes![idx3 + 2] = 0;
            } else {
              outBytes![pixelIndex] = 0;
            }
          }
        }
        continue;
      }

      const gStart = tileGeomOffsets[ti]!;
      const gEnd = tileGeomOffsets[ti + 1]!;

      for (let py = y0; py < y1; py += 1) {
        const row = py * width;
        for (let px = x0; px < x1; px += 1) {
          const pixelIndex = row + px;
          if (validMask !== undefined && validMask[pixelIndex] === 0) {
            if (isDepth) {
              outDepth![pixelIndex] = farMm;
            } else if (isRgb) {
              const idx3 = pixelIndex * 3;
              outBytes![idx3] = 0;
              outBytes![idx3 + 1] = 0;
              outBytes![idx3 + 2] = 0;
            } else {
              outBytes![pixelIndex] = 0;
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
          let bestT = radialDepth ? farM : farM / rz;
          let hitGround = false;
          let hitSlot = -1;
          let hitLocalNx = 0;
          let hitLocalNy = 0;
          let hitLocalNz = 0;
          let hitLocalX = 0;
          let hitLocalY = 0;
          let hitLocalZ = 0;

          if (groundEnabled && Math.abs(dzJ) > 1e-12) {
            const tGround = (groundYM - camOzJ) / dzJ;
            if (tGround > tMin && tGround < bestT) {
              bestT = tGround;
              hitGround = true;
            }
          }

          for (let gi = gStart; gi < gEnd; gi += 1) {
            const slot = tileGeomIndices[gi]!;
            if (gMinTArr[slot]! >= bestT) break;

            const grx = gRxArr[slot]!;
            const gry = gRyArr[slot]!;
            const grz = gRzArr[slot]!;
            const proj = grx * dxJ + gry * dyJ + grz * dzJ;
            const rad = gRadArr[slot]!;
            if (proj < -rad || proj > bestT + rad) continue;
            if (gRSqArr[slot]! - proj * proj > gRadSqArr[slot]!) continue;

            const s9 = slot * 9;
            const r00 = rmat[s9]!;
            const r01 = rmat[s9 + 1]!;
            const r02 = rmat[s9 + 2]!;
            const r10 = rmat[s9 + 3]!;
            const r11 = rmat[s9 + 4]!;
            const r12 = rmat[s9 + 5]!;
            const r20 = rmat[s9 + 6]!;
            const r21 = rmat[s9 + 7]!;
            const r22 = rmat[s9 + 8]!;

            const oxL = gOxLArr[slot]!;
            const oyL = gOyLArr[slot]!;
            const ozL = gOzLArr[slot]!;
            const dxL = r00 * dxJ + r10 * dyJ + r20 * dzJ;
            const dyL = r01 * dxJ + r11 * dyJ + r21 * dzJ;
            const dzL = r02 * dxJ + r12 * dyJ + r22 * dzJ;

            const shape = metas[slot]!.shape;
            let didHit: boolean;
            if (shape.kind === 'box') {
              didHit = intersectBox(
                oxL,
                oyL,
                ozL,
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
              didHit = intersectSphere(oxL, oyL, ozL, dxL, dyL, dzL, shape.radiusM, tMin, bestT);
            } else if (shape.kind === 'cylinder') {
              didHit = intersectCylinderZ(
                oxL,
                oyL,
                ozL,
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
                oxL,
                oyL,
                ozL,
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
              hitSlot = slot;
              hitLocalNx = primHit.nx;
              hitLocalNy = primHit.ny;
              hitLocalNz = primHit.nz;
              hitLocalX = oxL + primHit.t * dxL + centerOffX[slot]!;
              hitLocalY = oyL + primHit.t * dyL + centerOffY[slot]!;
              hitLocalZ = ozL + primHit.t * dzL + centerOffZ[slot]!;
            }
          }

          if (isDepth) {
            if (!hitGround && hitSlot < 0) {
              outDepth![pixelIndex] = farMm;
            } else {
              outDepth![pixelIndex] = radialDepth ? bestT * 1000 : bestT * rz * 1000;
            }
            continue;
          }

          let outR = BG_R;
          let outG = BG_G;
          let outB = BG_B;

          if (hitGround) {
            const hitXM = camOxJ + bestT * dxJ;
            const hitZMica = -(camOyJ + bestT * dyJ);
            let hitSampled = false;
            if (hasTapes) {
              hitSampled = sampleSceneTapesInto(
                tapes!,
                hitXM * 1000,
                groundYM * 1000,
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
          } else if (hitSlot >= 0) {
            const s9 = hitSlot * 9;
            const nJx =
              rmat[s9]! * hitLocalNx + rmat[s9 + 1]! * hitLocalNy + rmat[s9 + 2]! * hitLocalNz;
            const nJy =
              rmat[s9 + 3]! * hitLocalNx + rmat[s9 + 4]! * hitLocalNy + rmat[s9 + 5]! * hitLocalNz;
            const nJz =
              rmat[s9 + 6]! * hitLocalNx + rmat[s9 + 7]! * hitLocalNy + rmat[s9 + 8]! * hitLocalNz;
            const ndotlRaw = nJx * SUN_MICA[0] + nJz * SUN_MICA[1] - nJy * SUN_MICA[2];
            const ndotl = ndotlRaw > 0 ? ndotlRaw : 0;
            const shade = 0.35 + 0.65 * ndotl;

            let baseR = DEFAULT_ALBEDO_GRAY;
            let baseG = DEFAULT_ALBEDO_GRAY;
            let baseB = DEFAULT_ALBEDO_GRAY;

            let tapeHit = false;
            if (hasTapes) {
              const hitXMicaMm = (camOxJ + bestT * dxJ) * 1000;
              const hitYMicaMm = (camOzJ + bestT * dzJ) * 1000;
              const hitZMicaMm = -(camOyJ + bestT * dyJ) * 1000;
              tapeHit = sampleSceneTapesInto(tapes!, hitXMicaMm, hitYMicaMm, hitZMicaMm, shadeRgb);
            }

            if (tapeHit) {
              baseR = shadeRgb[0];
              baseG = shadeRgb[1];
              baseB = shadeRgb[2];
            } else {
              const sampler = metas[hitSlot]!.sampler;
              if (sampler !== undefined) {
                if (sampler.map !== undefined && sampler.sizeMm !== undefined) {
                  const lxMm = hitLocalX * 1000;
                  const lzMm = (sampler.isZAligned ? hitLocalZ : -hitLocalY) * 1000;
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
            const idx3 = pixelIndex * 3;
            outBytes![idx3] = outR;
            outBytes![idx3 + 1] = outG;
            outBytes![idx3 + 2] = outB;
          } else {
            outBytes![pixelIndex] = Math.round(0.2126 * outR + 0.7152 * outG + 0.0722 * outB);
          }
        }
      }
    }
  }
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
  sceneRuntime?: CameraSceneRuntime,
  worldStepEpoch = 0,
  isBodyActive?: (mjBodyId: number) => boolean,
): ModelCameraFrame {
  const { width, height, format } = camera;
  const pixelCount = width * height;
  const isDepth = format === 'depth';
  const expectedLen = isDepth ? pixelCount : pixelCount * (format === 'rgb' ? 3 : 1);

  if (sceneRuntime !== undefined) {
    syncCameraSceneRuntime(sceneRuntime, worldStepEpoch, bodyXpos, bodyXquat, isBodyActive);
    let cached = sceneRuntime.frameCache.get(camera);
    if (cached === undefined) {
      cached = { poseVersion: -1, baseData: undefined };
      sceneRuntime.frameCache.set(camera, cached);
    }

    if (cached.poseVersion === sceneRuntime.poseVersion && cached.baseData !== undefined) {
      return emitCameraOutput(camera, cached.baseData, applyNoise);
    }

    if (sceneRuntime.dynamicBvhDirty) {
      if (sceneRuntime.pool.dynamicCount > 0) {
        updatePoolRangePoses(
          sceneRuntime.pool,
          sceneRuntime.pool.staticCount,
          sceneRuntime.pool.totalCount,
          geomXpos,
          geomXmat,
        );
        rebuildBvhTree(sceneRuntime.dynamicBvh, sceneRuntime.pool);
      }
      sceneRuntime.dynamicBvhDirty = false;
    }

    if (cached.baseData === undefined || cached.baseData.length !== expectedLen) {
      cached.baseData = isDepth ? new Float32Array(expectedLen) : new Uint8Array(expectedLen);
    }
    renderBaseFrameInto(
      camera,
      ground,
      bodyXpos,
      bodyXquat,
      sceneRuntime,
      isDepth ? (cached.baseData as Float32Array) : undefined,
      isDepth ? undefined : (cached.baseData as Uint8Array),
      isBodyActive,
    );
    cached.poseVersion = sceneRuntime.poseVersion;
    return emitCameraOutput(camera, cached.baseData, applyNoise);
  }

  // Uncached direct render path (used by standalone unit tests / micro-benchmarks)
  const runtime = getOrBuildTransientRuntime(geoms, geomXpos, geomXmat);
  const depthData = isDepth ? new Float32Array(expectedLen) : undefined;
  const byteData = isDepth ? undefined : new Uint8Array(expectedLen);
  renderBaseFrameInto(
    camera,
    ground,
    bodyXpos,
    bodyXquat,
    runtime,
    depthData,
    byteData,
    isBodyActive,
  );
  const baseData = depthData ?? byteData!;
  if (applyNoise && !isDepth && camera.noiseStd > 0) {
    applyNoiseIntoBytes(camera, byteData!, byteData!);
  }
  return { width, height, format, data: baseData };
}
