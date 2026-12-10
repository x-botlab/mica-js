import type { Scene3DPose } from '@mica-js/document/scene-3d';
import type { ModelCameraFormat, ModelCameraFrame, ModelRayArraySample } from '@mica-js/sdk/fused';
import { mujocoPointToMica } from '@mica-js/sdk/view3d';
import {
  sampleGroundSurface,
  sampleRasterTexture,
  sampleSceneTapes,
  type CompiledGroundOpticalTexture,
  type CompiledOpticalSampler,
  type CompiledSceneTape,
} from './optical.js';

export interface GroundCameraConfig {
  readonly enabled: boolean;
  readonly yM: number;
  readonly texture?: CompiledGroundOpticalTexture;
  readonly tapes?: readonly CompiledSceneTape[];
}
import { readAttachmentWorldMicaM, rotateVecByXyzw } from './sensors.js';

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
):
  | { readonly t: number; readonly nx: number; readonly ny: number; readonly nz: number }
  | undefined {
  let enter = tMin;
  let exit = tMax;
  let hitNx = 0;
  let hitNy = 0;
  let hitNz = 0;

  const slabs: readonly [number, number, number, number, number, number][] = [
    [ox, dx, hx, 1, 0, 0],
    [oy, dy, hy, 0, 1, 0],
    [oz, dz, hz, 0, 0, 1],
  ];
  for (const [o, d, h, ax, ay, az] of slabs) {
    if (Math.abs(d) < 1e-12) {
      if (o < -h || o > h) return undefined;
      continue;
    }
    const inv = 1 / d;
    let t1 = (-h - o) * inv;
    let t2 = (h - o) * inv;
    let sign = -1;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
      sign = 1;
    }
    if (t1 > enter) {
      enter = t1;
      hitNx = ax * sign;
      hitNy = ay * sign;
      hitNz = az * sign;
    }
    if (t2 < exit) exit = t2;
    if (enter > exit) return undefined;
  }
  if (enter <= tMin || enter > tMax) return undefined;
  return { t: enter, nx: hitNx, ny: hitNy, nz: hitNz };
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
):
  | { readonly t: number; readonly nx: number; readonly ny: number; readonly nz: number }
  | undefined {
  const b = ox * dx + oy * dy + oz * dz;
  const c = ox * ox + oy * oy + oz * oz - r * r;
  const disc = b * b - c;
  if (disc < 0) return undefined;
  const s = Math.sqrt(disc);
  let t = -b - s;
  if (t <= tMin) t = -b + s;
  if (t <= tMin || t > tMax) return undefined;
  const invR = 1 / r;
  return {
    t,
    nx: (ox + t * dx) * invR,
    ny: (oy + t * dy) * invR,
    nz: (oz + t * dz) * invR,
  };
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
):
  | { readonly t: number; readonly nx: number; readonly ny: number; readonly nz: number }
  | undefined {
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
      for (const tCand of [(-b - s) / a, (-b + s) / a]) {
        if (tCand > tMin && tCand < bestT) {
          const z = oz + tCand * dz;
          if (Math.abs(z) <= halfZ) {
            bestT = tCand;
            bestNx = (ox + tCand * dx) / r;
            bestNy = (oy + tCand * dy) / r;
            bestNz = 0;
            hit = true;
            break;
          }
        }
      }
    }
  }

  if (Math.abs(dz) > 1e-12) {
    for (const sign of [-1, 1] as const) {
      const tCap = (sign * halfZ - oz) / dz;
      if (tCap > tMin && tCap < bestT) {
        const px = ox + tCap * dx;
        const py = oy + tCap * dy;
        if (px * px + py * py <= r * r) {
          bestT = tCap;
          bestNx = 0;
          bestNy = 0;
          bestNz = sign;
          hit = true;
        }
      }
    }
  }

  return hit ? { t: bestT, nx: bestNx, ny: bestNy, nz: bestNz } : undefined;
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
):
  | { readonly t: number; readonly nx: number; readonly ny: number; readonly nz: number }
  | undefined {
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

  for (const cz of [-halfZ, halfZ] as const) {
    const cap = intersectSphere(ox, oy, oz - cz, dx, dy, dz, r, tMin, bestT);
    if (cap !== undefined) {
      bestT = cap.t;
      bestNx = cap.nx;
      bestNy = cap.ny;
      bestNz = cap.nz;
      hit = true;
    }
  }

  return hit ? { t: bestT, nx: bestNx, ny: bestNy, nz: bestNz } : undefined;
}

function buildGeomSnapshots(
  geoms: readonly CompiledCameraGeom[],
  excludeBodyId: number,
  geomXpos: Float64Array,
  geomXmat: Float64Array,
): GeomWorldSnapshot[] {
  const activeGeoms: GeomWorldSnapshot[] = [];
  for (const meta of geoms) {
    if (meta.mjBodyId === excludeBodyId) continue;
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
    activeGeoms.push({ meta, pxJ, pyJ, pzJ, r00, r01, r02, r10, r11, r12, r20, r21, r22 });
  }
  return activeGeoms;
}

function castSingleRayWorldJ(
  oxJ: number,
  oyJ: number,
  ozJ: number,
  dxJ: number,
  dyJ: number,
  dzJ: number,
  tMin: number,
  maxT: number,
  activeGeoms: readonly GeomWorldSnapshot[],
  ground: GroundCameraConfig,
): {
  readonly bestT: number;
  readonly hitGround: boolean;
  readonly hitGeom: GeomWorldSnapshot | undefined;
  readonly hitLocalNormal: readonly [number, number, number] | undefined;
  readonly hitLocalX: number;
  readonly hitLocalY: number;
  readonly hitLocalZ: number;
} {
  let bestT = maxT;
  let hitGeom: GeomWorldSnapshot | undefined;
  let hitLocalNormal: readonly [number, number, number] | undefined;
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
    const rx = g.pxJ - oxJ;
    const ry = g.pyJ - oyJ;
    const rz = g.pzJ - ozJ;
    const proj = rx * dxJ + ry * dyJ + rz * dzJ;
    const maxDist = bestT + g.meta.boundRadiusM;
    if (proj < -g.meta.boundRadiusM || proj > maxDist) continue;
    const perpSq = rx * rx + ry * ry + rz * rz - proj * proj;
    if (perpSq > g.meta.boundRadiusM * g.meta.boundRadiusM) continue;

    const oxL = -g.r00 * rx - g.r10 * ry - g.r20 * rz;
    const oyL = -g.r01 * rx - g.r11 * ry - g.r21 * rz;
    const ozL = -g.r02 * rx - g.r12 * ry - g.r22 * rz;
    const dxL = g.r00 * dxJ + g.r10 * dyJ + g.r20 * dzJ;
    const dyL = g.r01 * dxJ + g.r11 * dyJ + g.r21 * dzJ;
    const dzL = g.r02 * dxJ + g.r12 * dyJ + g.r22 * dzJ;

    const shape = g.meta.shape;
    let hit:
      | { readonly t: number; readonly nx: number; readonly ny: number; readonly nz: number }
      | undefined;
    if (shape.kind === 'box') {
      hit = intersectBox(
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
      hit = intersectSphere(oxL, oyL, ozL, dxL, dyL, dzL, shape.radiusM, tMin, bestT);
    } else if (shape.kind === 'cylinder') {
      hit = intersectCylinderZ(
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
      hit = intersectCapsuleZ(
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

    if (hit !== undefined && hit.t < bestT) {
      bestT = hit.t;
      hitGround = false;
      hitGeom = g;
      hitLocalNormal = [hit.nx, hit.ny, hit.nz];
      hitLocalX = oxL + hit.t * dxL + g.meta.centerOffsetJ[0];
      hitLocalY = oyL + hit.t * dyL + g.meta.centerOffsetJ[1];
      hitLocalZ = ozL + hit.t * dzL + g.meta.centerOffsetJ[2];
    }
  }

  return { bestT, hitGround, hitGeom, hitLocalNormal, hitLocalX, hitLocalY, hitLocalZ };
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
  const activeGeoms = buildGeomSnapshots(geoms, array.mjBodyId, geomXpos, geomXmat);

  const azimuthCount = array.azimuthDeg.length;
  const elevationCount = array.elevationDeg.length;
  const total = azimuthCount * elevationCount;
  const distancesMm = new Float32Array(total);
  const hits = new Uint8Array(total);
  const maxRangeM = array.maxRangeMm / 1000;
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

      const res = castSingleRayWorldJ(
        oxJ,
        oyJ,
        ozJ,
        dxJ,
        dyJ,
        dzJ,
        0,
        maxRangeM,
        activeGeoms,
        ground,
      );
      let distMm: number;
      if (res.hitGround || res.hitGeom !== undefined) {
        const rawMm =
          res.bestT * 1000 +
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
): ModelCameraFrame {
  const { width, height, fovDeg, nearMm, farMm, format } = camera;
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

  const forwardJ = [forwardMica[0], -forwardMica[2], forwardMica[1]] as const;
  const upJ = [upMica[0], -upMica[2], upMica[1]] as const;
  const rightJ = [rightMica[0], -rightMica[2], rightMica[1]] as const;

  const activeGeoms = buildGeomSnapshots(geoms, camera.mjBodyId, geomXpos, geomXmat);

  const tanHalfY = Math.tan(((fovDeg * Math.PI) / 180) * 0.5);
  const tanHalfX = tanHalfY * (width / height);

  const depthData = format === 'depth' ? new Float32Array(width * height) : undefined;
  const byteData =
    format === 'depth' ? undefined : new Uint8Array(width * height * (format === 'rgb' ? 3 : 1));

  for (let py = 0; py < height; py += 1) {
    const ny = 1 - ((py + 0.5) / height) * 2;
    const vy = ny * tanHalfY;
    for (let px = 0; px < width; px += 1) {
      const nx = ((px + 0.5) / width) * 2 - 1;
      const vx = nx * tanHalfX;

      const rawDxJ = forwardJ[0] + rightJ[0] * vx + upJ[0] * vy;
      const rawDyJ = forwardJ[1] + rightJ[1] * vx + upJ[1] * vy;
      const rawDzJ = forwardJ[2] + rightJ[2] * vx + upJ[2] * vy;
      const dirLen = Math.hypot(rawDxJ, rawDyJ, rawDzJ);
      const invLen = 1 / dirLen;
      const dxJ = rawDxJ * invLen;
      const dyJ = rawDyJ * invLen;
      const dzJ = rawDzJ * invLen;

      const { bestT, hitGround, hitGeom, hitLocalNormal, hitLocalX, hitLocalY, hitLocalZ } =
        castSingleRayWorldJ(
          camOxJ,
          camOyJ,
          camOzJ,
          dxJ,
          dyJ,
          dzJ,
          nearM * dirLen,
          farM * dirLen,
          activeGeoms,
          ground,
        );

      const pixelIndex = py * width + px;
      if (depthData !== undefined) {
        if (!hitGround && hitGeom === undefined) {
          depthData[pixelIndex] = farMm;
        } else {
          // Perspective Z-depth along optical axis (+Z camera)
          depthData[pixelIndex] = (bestT / dirLen) * 1000;
        }
        continue;
      }

      let outR = BG_R;
      let outG = BG_G;
      let outB = BG_B;

      if (hitGround) {
        const hitXM = camOxJ + bestT * dxJ;
        const hitZMica = -(camOyJ + bestT * dyJ);
        const shade = 0.35 + 0.65 * Math.max(0, SUN_MICA[1]);
        const tapeSample =
          ground.tapes === undefined
            ? undefined
            : sampleSceneTapes(ground.tapes, hitXM * 1000, ground.yM * 1000, hitZMica * 1000);
        const sampled =
          tapeSample ??
          (ground.texture === undefined
            ? undefined
            : sampleGroundSurface(
                ground.texture,
                hitXM * 1000,
                hitZMica * 1000,
                [0.24, 0.24, 0.24],
                0.24,
              ));
        if (sampled !== undefined) {
          outR = Math.round(Math.min(255, Math.max(0, sampled.color[0] * shade * 255)));
          outG = Math.round(Math.min(255, Math.max(0, sampled.color[1] * shade * 255)));
          outB = Math.round(Math.min(255, Math.max(0, sampled.color[2] * shade * 255)));
        } else {
          const cx = Math.floor(hitXM * 5); // 200 mm tiles
          const cz = Math.floor(hitZMica * 5);
          const checker = ((cx + cz) & 1) === 0 ? 0.28 : 0.2;
          const v = Math.round(Math.min(255, checker * shade * 255));
          outR = v;
          outG = v;
          outB = v;
        }
      } else if (hitGeom !== undefined && hitLocalNormal !== undefined) {
        const nJx =
          hitGeom.r00 * hitLocalNormal[0] +
          hitGeom.r01 * hitLocalNormal[1] +
          hitGeom.r02 * hitLocalNormal[2];
        const nJy =
          hitGeom.r10 * hitLocalNormal[0] +
          hitGeom.r11 * hitLocalNormal[1] +
          hitGeom.r12 * hitLocalNormal[2];
        const nJz =
          hitGeom.r20 * hitLocalNormal[0] +
          hitGeom.r21 * hitLocalNormal[1] +
          hitGeom.r22 * hitLocalNormal[2];
        const nMicaX = nJx;
        const nMicaY = nJz;
        const nMicaZ = -nJy;
        const ndotl = Math.max(
          0,
          nMicaX * SUN_MICA[0] + nMicaY * SUN_MICA[1] + nMicaZ * SUN_MICA[2],
        );
        const shade = 0.35 + 0.65 * ndotl;

        let baseColor: readonly [number, number, number] = [
          DEFAULT_ALBEDO_GRAY,
          DEFAULT_ALBEDO_GRAY,
          DEFAULT_ALBEDO_GRAY,
        ];
        const hitXMicaMm = (camOxJ + bestT * dxJ) * 1000;
        const hitYMicaMm = (camOzJ + bestT * dzJ) * 1000;
        const hitZMicaMm = -(camOyJ + bestT * dyJ) * 1000;
        const tapeSample =
          ground.tapes === undefined
            ? undefined
            : sampleSceneTapes(ground.tapes, hitXMicaMm, hitYMicaMm, hitZMicaMm);
        const sampler = hitGeom.meta.sampler;
        if (tapeSample !== undefined) {
          baseColor = tapeSample.color;
        } else if (sampler !== undefined) {
          if (sampler.map !== undefined && sampler.sizeMm !== undefined) {
            const localJ: readonly [number, number, number] = sampler.isZAligned
              ? [hitLocalX, -hitLocalZ, hitLocalY]
              : [hitLocalX, hitLocalY, hitLocalZ];
            const [lxMm, , lzMm] = mujocoPointToMica(localJ);
            const u = lxMm / sampler.sizeMm[0] + 0.5;
            const v = lzMm / sampler.sizeMm[1] + 0.5;
            baseColor = sampleRasterTexture(
              sampler.map,
              u,
              v,
              sampler.fallbackColor,
              sampler.fallbackReflectance,
            ).color;
          } else if (sampler.fallbackColor !== undefined) {
            baseColor = sampler.fallbackColor;
          } else if (sampler.fallbackReflectance !== undefined) {
            baseColor = [
              sampler.fallbackReflectance,
              sampler.fallbackReflectance,
              sampler.fallbackReflectance,
            ];
          }
        }
        outR = Math.round(Math.min(255, Math.max(0, baseColor[0] * shade * 255)));
        outG = Math.round(Math.min(255, Math.max(0, baseColor[1] * shade * 255)));
        outB = Math.round(Math.min(255, Math.max(0, baseColor[2] * shade * 255)));
      }

      if (format === 'rgb') {
        const idx3 = pixelIndex * 3;
        byteData![idx3] = outR;
        byteData![idx3 + 1] = outG;
        byteData![idx3 + 2] = outB;
      } else {
        byteData![pixelIndex] = Math.round(0.2126 * outR + 0.7152 * outG + 0.0722 * outB);
      }
    }
  }

  return {
    width,
    height,
    format,
    data: depthData ?? byteData!,
  };
}
