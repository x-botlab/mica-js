import type { Scene3DPose } from '@mica-js/document/scene-3d';
import type { ModelCameraFormat, ModelCameraFrame, ModelRayArraySample } from '@mica-js/sdk/fused';
import type { CompiledCameraRayTable } from './camera-optics.js';
import {
  shouldUseGpuCameraRasterizer,
  tryRenderCameraFrameWithWebgl2Pbo,
  type GpuGeomSamplerInput,
} from './camera-gpu-webgl2.js';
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

const SHAPE_BOX = 0;
const SHAPE_SPHERE = 1;
const SHAPE_CYLINDER = 2;
const SHAPE_CAPSULE = 3;
const PACKET4_BVH_THRESHOLD = 24;

// Preallocated 4-wide (2x2) SoA ray packet scratch buffers (zero GC in hot loops)
const pktPixelIdx = new Int32Array(4);
const pktRz = new Float64Array(4);
const pktDx = new Float64Array(4);
const pktDy = new Float64Array(4);
const pktDz = new Float64Array(4);
const pktInvDx = new Float64Array(4);
const pktInvDy = new Float64Array(4);
const pktInvDz = new Float64Array(4);
const pktTMin = new Float64Array(4);
const pktBestT = new Float64Array(4);
const pktHitGround = new Uint8Array(4);
const pktHitSlot = new Int32Array(4);
const pktHitNx = new Float64Array(4);
const pktHitNy = new Float64Array(4);
const pktHitNz = new Float64Array(4);
const pktHitLx = new Float64Array(4);
const pktHitLy = new Float64Array(4);
const pktHitLz = new Float64Array(4);
const pktWmx = new Float64Array(4);
const pktWmy = new Float64Array(4);
const pktWmz = new Float64Array(4);
let pktBvhEnterStack = new Float64Array(128);
let pktBvhMaskStack = new Uint8Array(128);
let pktAabbMinEnter = Infinity;

// Reusable azimuth trig LUT scratch for ray-array scans
let rayArrCosAz = new Float64Array(64);
let rayArrSinAz = new Float64Array(64);
// Reusable hierarchical 32x32 super-tile & 8x8 child-tile candidate buffers (zero GC)
let superTileGeomBuf = new Int32Array(256);
const childTileGeomBuf = new Int32Array(PACKET4_BVH_THRESHOLD + 2);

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
const GROUND_SCALE = GROUND_SHADE * 255;
const CHECKER_LIGHT = Math.min(255, Math.round(0.28 * GROUND_SCALE));
const CHECKER_DARK = Math.min(255, Math.round(0.2 * GROUND_SCALE));
const DEFAULT_GROUND_FALLBACK: readonly [number, number, number] = [0.24, 0.24, 0.24];

interface PrimHitResult {
  t: number;
  nx: number;
  ny: number;
  nz: number;
}

const primHit: PrimHitResult = { t: 0, nx: 0, ny: 0, nz: 0 };
const shadeRgb: [number, number, number] = [0, 0, 0];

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
  sceneRuntime?: CameraSceneRuntime,
  worldStepEpoch = 0,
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
  let runtime: CameraSceneRuntime;
  if (sceneRuntime !== undefined) {
    syncCameraSceneRuntime(sceneRuntime, worldStepEpoch, bodyXpos, bodyXquat, isBodyActive);
    rebuildDynamicBvhIfDirty(sceneRuntime, geomXpos, geomXmat);
    runtime = sceneRuntime;
  } else {
    runtime = getOrBuildTransientRuntime(geoms, geomXpos, geomXmat);
  }
  runtime.frameStamp += 1;

  const hasStatic = array.mjBodyId !== 0 && runtime.staticBvh.nodeUsed > 0;
  const hasDynamic = runtime.dynamicBvh.nodeUsed > 0;
  const groundEnabled = ground.enabled;
  const groundYM = ground.yM;

  const azimuthCount = array.azimuthDeg.length;
  const elevationCount = array.elevationDeg.length;
  const total = azimuthCount * elevationCount;
  const distancesMm = new Float32Array(total);
  const hits = new Uint8Array(total);
  const degToRad = Math.PI / 180;

  if (rayArrCosAz.length < azimuthCount) {
    rayArrCosAz = new Float64Array(azimuthCount);
    rayArrSinAz = new Float64Array(azimuthCount);
  }
  for (let ai = 0; ai < azimuthCount; ai += 1) {
    const azRad = array.azimuthDeg[ai]! * degToRad;
    rayArrCosAz[ai] = Math.cos(azRad);
    rayArrSinAz[ai] = Math.sin(azRad);
  }

  const [qx, qy, qz, qw] = sensorWorld.quat;
  const useNoise = applyNoise && array.noiseStdMm > 0;
  const noiseStdMm = array.noiseStdMm;
  const maxRangeMm = array.maxRangeMm;

  let outIdx = 0;
  for (let ei = 0; ei < elevationCount; ei += 1) {
    const elRad = array.elevationDeg[ei]! * degToRad;
    const cosEl = Math.cos(elRad);
    const sinEl = Math.sin(elRad);

    for (let ai = 0; ai < azimuthCount; ai += 4) {
      const count = azimuthCount - ai < 4 ? azimuthCount - ai : 4;
      for (let lane = 0; lane < count; lane += 1) {
        const idxAz = ai + lane;
        const vx = cosEl * rayArrSinAz[idxAz]!;
        const vy = sinEl;
        const vz = cosEl * rayArrCosAz[idxAz]!;

        // Inline rotateVecByXyzw(sensorWorld.quat, [vx, vy, vz]) for zero-alloc bit parity
        const tx = 2 * (qy * vz - qz * vy);
        const ty = 2 * (qz * vx - qx * vz);
        const tz = 2 * (qx * vy - qy * vx);
        const wmx = vx + qw * tx + (qy * tz - qz * ty);
        const wmy = vy + qw * ty + (qz * tx - qx * tz);
        const wmz = vz + qw * tz + (qx * ty - qy * tx);

        if (endpointsOut !== undefined) {
          pktWmx[lane] = wmx;
          pktWmy[lane] = wmy;
          pktWmz[lane] = wmz;
        }

        const dxJ = wmx;
        const dyJ = -wmz;
        const dzJ = wmy;
        pktDx[lane] = dxJ;
        pktDy[lane] = dyJ;
        pktDz[lane] = dzJ;
        pktInvDx[lane] = 1 / dxJ;
        pktInvDy[lane] = 1 / dyJ;
        pktInvDz[lane] = 1 / dzJ;
        pktTMin[lane] = 0;
        pktHitSlot[lane] = -1;

        let bestT = maxRangeM;
        let hitG = 0;
        if (groundEnabled && Math.abs(dzJ) > 1e-12) {
          const tGround = (groundYM - ozJ) / dzJ;
          if (tGround > 0 && tGround < bestT) {
            bestT = tGround;
            hitG = 1;
          }
        }
        pktBestT[lane] = bestT;
        pktHitGround[lane] = hitG;
      }

      const laneMask = (1 << count) - 1;
      if (hasStatic) {
        tracePacket4Bvh(
          runtime.staticBvh,
          runtime,
          array.mjBodyId,
          oxJ,
          oyJ,
          ozJ,
          laneMask,
          false,
          isBodyActive,
        );
      }
      if (hasDynamic) {
        tracePacket4Bvh(
          runtime.dynamicBvh,
          runtime,
          array.mjBodyId,
          oxJ,
          oyJ,
          ozJ,
          laneMask,
          false,
          isBodyActive,
        );
      }

      for (let lane = 0; lane < count; lane += 1) {
        let distMm: number;
        if (pktHitGround[lane] !== 0 || pktHitSlot[lane]! >= 0) {
          const rawMm = pktBestT[lane]! * 1000 + (useNoise ? array.sampleNoise() * noiseStdMm : 0);
          distMm = Math.max(0, Math.min(maxRangeMm, rawMm));
          hits[outIdx] = 1;
        } else {
          distMm = maxRangeMm;
          hits[outIdx] = 0;
        }
        distancesMm[outIdx] = distMm;
        if (endpointsOut !== undefined) {
          const base = outIdx * 3;
          endpointsOut[base] = originMm[0] + pktWmx[lane]! * distMm;
          endpointsOut[base + 1] = originMm[1] + pktWmy[lane]! * distMm;
          endpointsOut[base + 2] = originMm[2] + pktWmz[lane]! * distMm;
        }
        outIdx += 1;
      }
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
  sceneRuntime?: CameraSceneRuntime,
  worldStepEpoch = 0,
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
    sceneRuntime,
    worldStepEpoch,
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
  sceneRuntime?: CameraSceneRuntime,
  worldStepEpoch = 0,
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
    sceneRuntime,
    worldStepEpoch,
    isBodyActive,
  );
  return { originMm, endpointsMm, hits };
}

const BVH_LEAF_MAX = 4;

interface GeomPoolArrays {
  readonly totalCount: number;
  activeCount: number;
  readonly staticCount: number;
  readonly dynamicCount: number;
  readonly metas: readonly CompiledCameraGeom[];
  readonly gpuSamplerMeta: GpuGeomSamplerInput[];
  readonly bodyIds: Int32Array;
  readonly geomIds: Int32Array;
  readonly shapeKind: Uint8Array;
  readonly shapeP0: Float64Array;
  readonly shapeP1: Float64Array;
  readonly shapeP2: Float64Array;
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

function packGeomShape(
  shapeKind: Uint8Array,
  shapeP0: Float64Array,
  shapeP1: Float64Array,
  shapeP2: Float64Array,
  slot: number,
  shape: CompiledCameraGeomShape,
): void {
  if (shape.kind === 'box') {
    shapeKind[slot] = SHAPE_BOX;
    shapeP0[slot] = shape.halfExtentsJ[0];
    shapeP1[slot] = shape.halfExtentsJ[1];
    shapeP2[slot] = shape.halfExtentsJ[2];
  } else if (shape.kind === 'sphere') {
    shapeKind[slot] = SHAPE_SPHERE;
    shapeP0[slot] = shape.radiusM;
    shapeP1[slot] = 0;
    shapeP2[slot] = 0;
  } else if (shape.kind === 'cylinder') {
    shapeKind[slot] = SHAPE_CYLINDER;
    shapeP0[slot] = shape.radiusM;
    shapeP1[slot] = shape.halfLengthM;
    shapeP2[slot] = 0;
  } else {
    shapeKind[slot] = SHAPE_CAPSULE;
    shapeP0[slot] = shape.radiusM;
    shapeP1[slot] = shape.halfLengthM;
    shapeP2[slot] = 0;
  }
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
  const gpuSamplerMeta: GpuGeomSamplerInput[] = new Array(totalCount);
  const bodyIds = new Int32Array(totalCount);
  const geomIds = new Int32Array(totalCount);
  const shapeKind = new Uint8Array(totalCount);
  const shapeP0 = new Float64Array(totalCount);
  const shapeP1 = new Float64Array(totalCount);
  const shapeP2 = new Float64Array(totalCount);
  const centerOffX = new Float64Array(totalCount);
  const centerOffY = new Float64Array(totalCount);
  const centerOffZ = new Float64Array(totalCount);
  const boundRadiusM = new Float64Array(totalCount);
  const boundRadiusSq = new Float64Array(totalCount);

  for (let i = 0; i < staticCount; i += 1) {
    const g = staticGeoms[i]!;
    metas[i] = g;
    gpuSamplerMeta[i] = {
      isZAligned: g.sampler?.isZAligned ?? false,
      fallbackColor: g.sampler?.fallbackColor,
      fallbackReflectance: g.sampler?.fallbackReflectance,
      hasRasterMap: g.sampler?.map !== undefined && g.sampler?.sizeMm !== undefined,
    };
    bodyIds[i] = g.mjBodyId;
    geomIds[i] = g.mjGeomId;
    packGeomShape(shapeKind, shapeP0, shapeP1, shapeP2, i, g.shape);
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
    gpuSamplerMeta[slot] = {
      isZAligned: g.sampler?.isZAligned ?? false,
      fallbackColor: g.sampler?.fallbackColor,
      fallbackReflectance: g.sampler?.fallbackReflectance,
      hasRasterMap: g.sampler?.map !== undefined && g.sampler?.sizeMm !== undefined,
    };
    bodyIds[slot] = g.mjBodyId;
    geomIds[slot] = g.mjGeomId;
    packGeomShape(shapeKind, shapeP0, shapeP1, shapeP2, slot, g.shape);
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
    activeCount: totalCount,
    staticCount,
    dynamicCount,
    metas,
    gpuSamplerMeta,
    bodyIds,
    geomIds,
    shapeKind,
    shapeP0,
    shapeP1,
    shapeP2,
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
    geomIds,
    shapeKind,
    shapeP0,
    shapeP1,
    shapeP2,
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

    const kind = shapeKind[slot]!;
    let ex: number;
    let ey: number;
    let ez: number;
    if (kind === SHAPE_BOX) {
      const hx = shapeP0[slot]!;
      const hy = shapeP1[slot]!;
      const hz = shapeP2[slot]!;
      ex = Math.abs(r00) * hx + Math.abs(r01) * hy + Math.abs(r02) * hz;
      ey = Math.abs(r10) * hx + Math.abs(r11) * hy + Math.abs(r12) * hz;
      ez = Math.abs(r20) * hx + Math.abs(r21) * hy + Math.abs(r22) * hz;
    } else if (kind === SHAPE_SPHERE) {
      const r = shapeP0[slot]!;
      ex = r;
      ey = r;
      ez = r;
    } else if (kind === SHAPE_CYLINDER) {
      const r = shapeP0[slot]!;
      const hz = shapeP1[slot]!;
      ex = Math.abs(r02) * hz + r * Math.sqrt(Math.max(0, 1 - r02 * r02));
      ey = Math.abs(r12) * hz + r * Math.sqrt(Math.max(0, 1 - r12 * r12));
      ez = Math.abs(r22) * hz + r * Math.sqrt(Math.max(0, 1 - r22 * r22));
    } else {
      const r = shapeP0[slot]!;
      const hz = shapeP1[slot]!;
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

function rebuildDynamicBvhIfDirty(
  runtime: CameraSceneRuntime,
  geomXpos: Float64Array,
  geomXmat: Float64Array,
): void {
  if (!runtime.dynamicBvhDirty) return;
  if (runtime.pool.dynamicCount > 0) {
    updatePoolRangePoses(
      runtime.pool,
      runtime.pool.staticCount,
      runtime.pool.totalCount,
      geomXpos,
      geomXmat,
    );
    rebuildBvhTree(runtime.dynamicBvh, runtime.pool);
  }
  runtime.dynamicBvhDirty = false;
}

function prepareGeomForOrigin(
  pool: GeomPoolArrays,
  slot: number,
  oxJ: number,
  oyJ: number,
  ozJ: number,
  frameStamp: number,
): void {
  const grx = pool.pxJ[slot]! - oxJ;
  const gry = pool.pyJ[slot]! - oyJ;
  const grz = pool.pzJ[slot]! - ozJ;
  const grSq = grx * grx + gry * gry + grz * grz;
  const rad = pool.boundRadiusM[slot]!;
  const mt = Math.sqrt(grSq) - rad - 1e-9;
  pool.rx[slot] = grx;
  pool.ry[slot] = gry;
  pool.rz[slot] = grz;
  pool.rSq[slot] = grSq;
  pool.minT[slot] = mt > 0 ? mt : 0;
  const s9 = slot * 9;
  const rmat = pool.rmat;
  const r00 = rmat[s9]!;
  const r01 = rmat[s9 + 1]!;
  const r02 = rmat[s9 + 2]!;
  const r10 = rmat[s9 + 3]!;
  const r11 = rmat[s9 + 4]!;
  const r12 = rmat[s9 + 5]!;
  const r20 = rmat[s9 + 6]!;
  const r21 = rmat[s9 + 7]!;
  const r22 = rmat[s9 + 8]!;
  pool.oxL[slot] = -r00 * grx - r10 * gry - r20 * grz;
  pool.oyL[slot] = -r01 * grx - r11 * gry - r21 * grz;
  pool.ozL[slot] = -r02 * grx - r12 * gry - r22 * grz;
  pool.preparedStamp[slot] = frameStamp;
}

/**
 * Tests all active lanes of the 4-wide SoA ray packet against an axis-aligned bounding box.
 * Exact conservative NaN-safe IEEE-754 slab test (zero false negatives for |d|===0 or grazing rays).
 * Returns the 4-bit mask of hitting lanes and stores the minimum enter t in `pktAabbMinEnter`.
 */
function packet4AabbTest(
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
  ox: number,
  oy: number,
  oz: number,
  activeMask: number,
): number {
  const dMinX = minX - ox;
  const dMaxX = maxX - ox;
  const dMinY = minY - oy;
  const dMaxY = maxY - oy;
  const dMinZ = minZ - oz;
  const dMaxZ = maxZ - oz;

  let hitMask = 0;
  let minEnter = Infinity;

  if ((activeMask & 1) !== 0) {
    let enter = pktTMin[0]!;
    let exit = pktBestT[0]!;
    const ix = pktInvDx[0]!;
    const x1 = dMinX * ix;
    const x2 = dMaxX * ix;
    if (x1 <= x2) {
      if (x1 > enter) enter = x1;
      if (x2 < exit) exit = x2;
    } else if (x2 < x1) {
      if (x2 > enter) enter = x2;
      if (x1 < exit) exit = x1;
    }
    if (enter <= exit + 1e-9) {
      const iy = pktInvDy[0]!;
      const y1 = dMinY * iy;
      const y2 = dMaxY * iy;
      if (y1 <= y2) {
        if (y1 > enter) enter = y1;
        if (y2 < exit) exit = y2;
      } else if (y2 < y1) {
        if (y2 > enter) enter = y2;
        if (y1 < exit) exit = y1;
      }
      if (enter <= exit + 1e-9) {
        const iz = pktInvDz[0]!;
        const z1 = dMinZ * iz;
        const z2 = dMaxZ * iz;
        if (z1 <= z2) {
          if (z1 > enter) enter = z1;
          if (z2 < exit) exit = z2;
        } else if (z2 < z1) {
          if (z2 > enter) enter = z2;
          if (z1 < exit) exit = z1;
        }
        if (enter <= exit + 1e-9) {
          hitMask |= 1;
          if (enter < minEnter) minEnter = enter;
        }
      }
    }
  }

  if ((activeMask & 2) !== 0) {
    let enter = pktTMin[1]!;
    let exit = pktBestT[1]!;
    const ix = pktInvDx[1]!;
    const x1 = dMinX * ix;
    const x2 = dMaxX * ix;
    if (x1 <= x2) {
      if (x1 > enter) enter = x1;
      if (x2 < exit) exit = x2;
    } else if (x2 < x1) {
      if (x2 > enter) enter = x2;
      if (x1 < exit) exit = x1;
    }
    if (enter <= exit + 1e-9) {
      const iy = pktInvDy[1]!;
      const y1 = dMinY * iy;
      const y2 = dMaxY * iy;
      if (y1 <= y2) {
        if (y1 > enter) enter = y1;
        if (y2 < exit) exit = y2;
      } else if (y2 < y1) {
        if (y2 > enter) enter = y2;
        if (y1 < exit) exit = y1;
      }
      if (enter <= exit + 1e-9) {
        const iz = pktInvDz[1]!;
        const z1 = dMinZ * iz;
        const z2 = dMaxZ * iz;
        if (z1 <= z2) {
          if (z1 > enter) enter = z1;
          if (z2 < exit) exit = z2;
        } else if (z2 < z1) {
          if (z2 > enter) enter = z2;
          if (z1 < exit) exit = z1;
        }
        if (enter <= exit + 1e-9) {
          hitMask |= 2;
          if (enter < minEnter) minEnter = enter;
        }
      }
    }
  }

  if ((activeMask & 4) !== 0) {
    let enter = pktTMin[2]!;
    let exit = pktBestT[2]!;
    const ix = pktInvDx[2]!;
    const x1 = dMinX * ix;
    const x2 = dMaxX * ix;
    if (x1 <= x2) {
      if (x1 > enter) enter = x1;
      if (x2 < exit) exit = x2;
    } else if (x2 < x1) {
      if (x2 > enter) enter = x2;
      if (x1 < exit) exit = x1;
    }
    if (enter <= exit + 1e-9) {
      const iy = pktInvDy[2]!;
      const y1 = dMinY * iy;
      const y2 = dMaxY * iy;
      if (y1 <= y2) {
        if (y1 > enter) enter = y1;
        if (y2 < exit) exit = y2;
      } else if (y2 < y1) {
        if (y2 > enter) enter = y2;
        if (y1 < exit) exit = y1;
      }
      if (enter <= exit + 1e-9) {
        const iz = pktInvDz[2]!;
        const z1 = dMinZ * iz;
        const z2 = dMaxZ * iz;
        if (z1 <= z2) {
          if (z1 > enter) enter = z1;
          if (z2 < exit) exit = z2;
        } else if (z2 < z1) {
          if (z2 > enter) enter = z2;
          if (z1 < exit) exit = z1;
        }
        if (enter <= exit + 1e-9) {
          hitMask |= 4;
          if (enter < minEnter) minEnter = enter;
        }
      }
    }
  }

  if ((activeMask & 8) !== 0) {
    let enter = pktTMin[3]!;
    let exit = pktBestT[3]!;
    const ix = pktInvDx[3]!;
    const x1 = dMinX * ix;
    const x2 = dMaxX * ix;
    if (x1 <= x2) {
      if (x1 > enter) enter = x1;
      if (x2 < exit) exit = x2;
    } else if (x2 < x1) {
      if (x2 > enter) enter = x2;
      if (x1 < exit) exit = x1;
    }
    if (enter <= exit + 1e-9) {
      const iy = pktInvDy[3]!;
      const y1 = dMinY * iy;
      const y2 = dMaxY * iy;
      if (y1 <= y2) {
        if (y1 > enter) enter = y1;
        if (y2 < exit) exit = y2;
      } else if (y2 < y1) {
        if (y2 > enter) enter = y2;
        if (y1 < exit) exit = y1;
      }
      if (enter <= exit + 1e-9) {
        const iz = pktInvDz[3]!;
        const z1 = dMinZ * iz;
        const z2 = dMaxZ * iz;
        if (z1 <= z2) {
          if (z1 > enter) enter = z1;
          if (z2 < exit) exit = z2;
        } else if (z2 < z1) {
          if (z2 > enter) enter = z2;
          if (z1 < exit) exit = z1;
        }
        if (enter <= exit + 1e-9) {
          hitMask |= 8;
          if (enter < minEnter) minEnter = enter;
        }
      }
    }
  }

  pktAabbMinEnter = minEnter;
  return hitMask;
}

/** Intersects one candidate geom against the lanes selected by `sphereMask` (1..15). */
function intersectPacket4Geom(
  pool: GeomPoolArrays,
  slot: number,
  sphereMask: number,
  needNormals: boolean,
): boolean {
  const s9 = slot * 9;
  const rmat = pool.rmat;
  const r00 = rmat[s9]!;
  const r01 = rmat[s9 + 1]!;
  const r02 = rmat[s9 + 2]!;
  const r10 = rmat[s9 + 3]!;
  const r11 = rmat[s9 + 4]!;
  const r12 = rmat[s9 + 5]!;
  const r20 = rmat[s9 + 6]!;
  const r21 = rmat[s9 + 7]!;
  const r22 = rmat[s9 + 8]!;

  const oxL = pool.oxL[slot]!;
  const oyL = pool.oyL[slot]!;
  const ozL = pool.ozL[slot]!;
  const kind = pool.shapeKind[slot]!;
  const p0 = pool.shapeP0[slot]!;
  const p1 = pool.shapeP1[slot]!;
  const p2 = pool.shapeP2[slot]!;
  const cOffX = needNormals ? pool.centerOffX[slot]! : 0;
  const cOffY = needNormals ? pool.centerOffY[slot]! : 0;
  const cOffZ = needNormals ? pool.centerOffZ[slot]! : 0;

  let anyHit = false;
  if (kind === SHAPE_BOX) {
    const nHxOx = -p0 - oxL;
    const pHxOx = p0 - oxL;
    const nHyOy = -p1 - oyL;
    const pHyOy = p1 - oyL;
    const nHzOz = -p2 - ozL;
    const pHzOz = p2 - ozL;
    const oxOut = oxL < -p0 || oxL > p0;
    const oyOut = oyL < -p1 || oyL > p1;
    const ozOut = ozL < -p2 || ozL > p2;

    for (let lane = 0; lane < 4; lane += 1) {
      if ((sphereMask & (1 << lane)) === 0) continue;
      const dxJ = pktDx[lane]!;
      const dyJ = pktDy[lane]!;
      const dzJ = pktDz[lane]!;
      const dxL = r00 * dxJ + r10 * dyJ + r20 * dzJ;
      const dyL = r01 * dxJ + r11 * dyJ + r21 * dzJ;
      const dzL = r02 * dxJ + r12 * dyJ + r22 * dzJ;
      const tMin = pktTMin[lane]!;
      const bestT = pktBestT[lane]!;
      let enter = tMin;
      let exit = bestT;
      let hitNx = 0;
      let hitNy = 0;
      let hitNz = 0;

      // X slab
      if (dxL > -1e-12 && dxL < 1e-12) {
        if (oxOut) continue;
      } else {
        const inv = 1 / dxL;
        let t1 = nHxOx * inv;
        let t2 = pHxOx * inv;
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
        }
        if (t2 < exit) exit = t2;
        if (enter > exit) continue;
      }

      // Y slab
      if (dyL > -1e-12 && dyL < 1e-12) {
        if (oyOut) continue;
      } else {
        const inv = 1 / dyL;
        let t1 = nHyOy * inv;
        let t2 = pHyOy * inv;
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
        }
        if (t2 < exit) exit = t2;
        if (enter > exit) continue;
      }

      // Z slab
      if (dzL > -1e-12 && dzL < 1e-12) {
        if (ozOut) continue;
      } else {
        const inv = 1 / dzL;
        let t1 = nHzOz * inv;
        let t2 = pHzOz * inv;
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
        if (enter > exit) continue;
      }

      if (enter <= tMin || enter >= bestT) continue;
      pktBestT[lane] = enter;
      pktHitGround[lane] = 0;
      pktHitSlot[lane] = slot;
      if (needNormals) {
        pktHitNx[lane] = hitNx;
        pktHitNy[lane] = hitNy;
        pktHitNz[lane] = hitNz;
        pktHitLx[lane] = oxL + enter * dxL + cOffX;
        pktHitLy[lane] = oyL + enter * dyL + cOffY;
        pktHitLz[lane] = ozL + enter * dzL + cOffZ;
      }
      anyHit = true;
    }
    return anyHit;
  }

  if (kind === SHAPE_SPHERE) {
    const c = oxL * oxL + oyL * oyL + ozL * ozL - p0 * p0;
    const invR = needNormals ? 1 / p0 : 0;
    for (let lane = 0; lane < 4; lane += 1) {
      if ((sphereMask & (1 << lane)) === 0) continue;
      const dxJ = pktDx[lane]!;
      const dyJ = pktDy[lane]!;
      const dzJ = pktDz[lane]!;
      const dxL = r00 * dxJ + r10 * dyJ + r20 * dzJ;
      const dyL = r01 * dxJ + r11 * dyJ + r21 * dzJ;
      const dzL = r02 * dxJ + r12 * dyJ + r22 * dzJ;
      const b = oxL * dxL + oyL * dyL + ozL * dzL;
      const disc = b * b - c;
      if (disc < 0) continue;
      const s = Math.sqrt(disc);
      const tMin = pktTMin[lane]!;
      let t = -b - s;
      if (t <= tMin) t = -b + s;
      if (t <= tMin || t >= pktBestT[lane]!) continue;
      pktBestT[lane] = t;
      pktHitGround[lane] = 0;
      pktHitSlot[lane] = slot;
      if (needNormals) {
        const hx = oxL + t * dxL;
        const hy = oyL + t * dyL;
        const hz = ozL + t * dzL;
        pktHitNx[lane] = hx * invR;
        pktHitNy[lane] = hy * invR;
        pktHitNz[lane] = hz * invR;
        pktHitLx[lane] = hx + cOffX;
        pktHitLy[lane] = hy + cOffY;
        pktHitLz[lane] = hz + cOffZ;
      }
      anyHit = true;
    }
    return anyHit;
  }

  for (let lane = 0; lane < 4; lane += 1) {
    if ((sphereMask & (1 << lane)) === 0) continue;
    const dxJ = pktDx[lane]!;
    const dyJ = pktDy[lane]!;
    const dzJ = pktDz[lane]!;
    const dxL = r00 * dxJ + r10 * dyJ + r20 * dzJ;
    const dyL = r01 * dxJ + r11 * dyJ + r21 * dzJ;
    const dzL = r02 * dxJ + r12 * dyJ + r22 * dzJ;
    const tMin = pktTMin[lane]!;
    const bestT = pktBestT[lane]!;

    const didHit =
      kind === SHAPE_CYLINDER
        ? intersectCylinderZ(oxL, oyL, ozL, dxL, dyL, dzL, p0, p1, tMin, bestT)
        : intersectCapsuleZ(oxL, oyL, ozL, dxL, dyL, dzL, p0, p1, tMin, bestT);

    if (didHit && primHit.t < bestT) {
      const t = primHit.t;
      pktBestT[lane] = t;
      pktHitGround[lane] = 0;
      pktHitSlot[lane] = slot;
      if (needNormals) {
        pktHitNx[lane] = primHit.nx;
        pktHitNy[lane] = primHit.ny;
        pktHitNz[lane] = primHit.nz;
        pktHitLx[lane] = oxL + t * dxL + cOffX;
        pktHitLy[lane] = oyL + t * dyL + cOffY;
        pktHitLz[lane] = ozL + t * dzL + cOffZ;
      }
      anyHit = true;
    }
  }
  return anyHit;
}

/** 4-wide (2x2) coherent candidate loop: loads each geom's SoA invariants once per 4 pixels. */
function tracePacket4Candidates(
  pool: GeomPoolArrays,
  tileGeomIndices: Int32Array,
  gStart: number,
  gEnd: number,
  laneMask: number,
  needNormals: boolean,
): void {
  const {
    rx: gRxArr,
    ry: gRyArr,
    rz: gRzArr,
    rSq: gRSqArr,
    minT: gMinTArr,
    boundRadiusM: gRadArr,
    boundRadiusSq: gRadSqArr,
  } = pool;

  const dx0 = pktDx[0]!;
  const dy0 = pktDy[0]!;
  const dz0 = pktDz[0]!;
  let bestT0 = (laneMask & 1) !== 0 ? pktBestT[0]! : -1;
  const dx1 = pktDx[1]!;
  const dy1 = pktDy[1]!;
  const dz1 = pktDz[1]!;
  let bestT1 = (laneMask & 2) !== 0 ? pktBestT[1]! : -1;
  const dx2 = pktDx[2]!;
  const dy2 = pktDy[2]!;
  const dz2 = pktDz[2]!;
  let bestT2 = (laneMask & 4) !== 0 ? pktBestT[2]! : -1;
  const dx3 = pktDx[3]!;
  const dy3 = pktDy[3]!;
  const dz3 = pktDz[3]!;
  let bestT3 = (laneMask & 8) !== 0 ? pktBestT[3]! : -1;

  let maxBestT = bestT0 > bestT1 ? bestT0 : bestT1;
  if (bestT2 > maxBestT) maxBestT = bestT2;
  if (bestT3 > maxBestT) maxBestT = bestT3;

  if (laneMask === 15) {
    for (let gi = gStart; gi < gEnd; gi += 1) {
      const slot = tileGeomIndices[gi]!;
      if (gMinTArr[slot]! >= maxBestT) break;

      const grx = gRxArr[slot]!;
      const gry = gRyArr[slot]!;
      const grz = gRzArr[slot]!;
      const rad = gRadArr[slot]!;
      const negRad = -rad;
      const gRSq = gRSqArr[slot]!;
      const gRadSq = gRadSqArr[slot]!;

      let sphereMask = 0;
      const proj0 = grx * dx0 + gry * dy0 + grz * dz0;
      if (proj0 >= negRad && proj0 <= bestT0 + rad && gRSq - proj0 * proj0 <= gRadSq) {
        sphereMask |= 1;
      }
      const proj1 = grx * dx1 + gry * dy1 + grz * dz1;
      if (proj1 >= negRad && proj1 <= bestT1 + rad && gRSq - proj1 * proj1 <= gRadSq) {
        sphereMask |= 2;
      }
      const proj2 = grx * dx2 + gry * dy2 + grz * dz2;
      if (proj2 >= negRad && proj2 <= bestT2 + rad && gRSq - proj2 * proj2 <= gRadSq) {
        sphereMask |= 4;
      }
      const proj3 = grx * dx3 + gry * dy3 + grz * dz3;
      if (proj3 >= negRad && proj3 <= bestT3 + rad && gRSq - proj3 * proj3 <= gRadSq) {
        sphereMask |= 8;
      }
      if (sphereMask === 0) continue;

      if (intersectPacket4Geom(pool, slot, sphereMask, needNormals)) {
        bestT0 = pktBestT[0]!;
        bestT1 = pktBestT[1]!;
        bestT2 = pktBestT[2]!;
        bestT3 = pktBestT[3]!;
        maxBestT = bestT0 > bestT1 ? bestT0 : bestT1;
        if (bestT2 > maxBestT) maxBestT = bestT2;
        if (bestT3 > maxBestT) maxBestT = bestT3;
      }
    }
    return;
  }

  for (let gi = gStart; gi < gEnd; gi += 1) {
    const slot = tileGeomIndices[gi]!;
    if (gMinTArr[slot]! >= maxBestT) break;

    const grx = gRxArr[slot]!;
    const gry = gRyArr[slot]!;
    const grz = gRzArr[slot]!;
    const rad = gRadArr[slot]!;
    const negRad = -rad;
    const gRSq = gRSqArr[slot]!;
    const gRadSq = gRadSqArr[slot]!;

    let sphereMask = 0;
    if ((laneMask & 1) !== 0) {
      const proj0 = grx * dx0 + gry * dy0 + grz * dz0;
      if (proj0 >= negRad && proj0 <= bestT0 + rad && gRSq - proj0 * proj0 <= gRadSq) {
        sphereMask |= 1;
      }
    }
    if ((laneMask & 2) !== 0) {
      const proj1 = grx * dx1 + gry * dy1 + grz * dz1;
      if (proj1 >= negRad && proj1 <= bestT1 + rad && gRSq - proj1 * proj1 <= gRadSq) {
        sphereMask |= 2;
      }
    }
    if ((laneMask & 4) !== 0) {
      const proj2 = grx * dx2 + gry * dy2 + grz * dz2;
      if (proj2 >= negRad && proj2 <= bestT2 + rad && gRSq - proj2 * proj2 <= gRadSq) {
        sphereMask |= 4;
      }
    }
    if ((laneMask & 8) !== 0) {
      const proj3 = grx * dx3 + gry * dy3 + grz * dz3;
      if (proj3 >= negRad && proj3 <= bestT3 + rad && gRSq - proj3 * proj3 <= gRadSq) {
        sphereMask |= 8;
      }
    }
    if (sphereMask === 0) continue;

    if (intersectPacket4Geom(pool, slot, sphereMask, needNormals)) {
      if ((laneMask & 1) !== 0) bestT0 = pktBestT[0]!;
      if ((laneMask & 2) !== 0) bestT1 = pktBestT[1]!;
      if ((laneMask & 4) !== 0) bestT2 = pktBestT[2]!;
      if ((laneMask & 8) !== 0) bestT3 = pktBestT[3]!;
      maxBestT = bestT0 > bestT1 ? bestT0 : bestT1;
      if (bestT2 > maxBestT) maxBestT = bestT2;
      if (bestT3 > maxBestT) maxBestT = bestT3;
    }
  }
}

/** Direct 4-wide SoA Ray Packet BVH traversal with front-to-back child ordering & subtree pruning. */
function tracePacket4Bvh(
  tree: BvhTree,
  runtime: CameraSceneRuntime,
  excludeBodyId: number,
  oxJ: number,
  oyJ: number,
  ozJ: number,
  laneMask: number,
  needNormals: boolean,
  isBodyActive?: (mjBodyId: number) => boolean,
): void {
  if (tree.nodeUsed === 0) return;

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

  const rootMask = packet4AabbTest(
    nodeMinX[0]!,
    nodeMinY[0]!,
    nodeMinZ[0]!,
    nodeMaxX[0]!,
    nodeMaxY[0]!,
    nodeMaxZ[0]!,
    oxJ,
    oyJ,
    ozJ,
    laneMask,
  );
  if (rootMask === 0) return;

  const pool = runtime.pool;
  const frameStamp = runtime.frameStamp;
  const {
    bodyIds,
    preparedStamp,
    rx: gRxArr,
    ry: gRyArr,
    rz: gRzArr,
    rSq: gRSqArr,
    minT: gMinTArr,
    boundRadiusM: gRadArr,
    boundRadiusSq: gRadSqArr,
  } = pool;

  const dx0 = pktDx[0]!;
  const dy0 = pktDy[0]!;
  const dz0 = pktDz[0]!;
  let bestT0 = (laneMask & 1) !== 0 ? pktBestT[0]! : -1;
  const dx1 = pktDx[1]!;
  const dy1 = pktDy[1]!;
  const dz1 = pktDz[1]!;
  let bestT1 = (laneMask & 2) !== 0 ? pktBestT[1]! : -1;
  const dx2 = pktDx[2]!;
  const dy2 = pktDy[2]!;
  const dz2 = pktDz[2]!;
  let bestT2 = (laneMask & 4) !== 0 ? pktBestT[2]! : -1;
  const dx3 = pktDx[3]!;
  const dy3 = pktDy[3]!;
  const dz3 = pktDz[3]!;
  let bestT3 = (laneMask & 8) !== 0 ? pktBestT[3]! : -1;

  let maxBestT = bestT0 > bestT1 ? bestT0 : bestT1;
  if (bestT2 > maxBestT) maxBestT = bestT2;
  if (bestT3 > maxBestT) maxBestT = bestT3;

  let stack = runtime.bvhStack;
  let sp = 1;
  stack[0] = 0;
  pktBvhEnterStack[0] = pktAabbMinEnter;
  pktBvhMaskStack[0] = rootMask;

  while (sp > 0) {
    sp -= 1;
    if (pktBvhEnterStack[sp]! > maxBestT + 1e-9) continue;
    const nodeIdx = stack[sp]!;
    const activeMask = pktBvhMaskStack[sp]!;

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
        if (preparedStamp[slot] !== frameStamp) {
          prepareGeomForOrigin(pool, slot, oxJ, oyJ, ozJ, frameStamp);
        }
        if (gMinTArr[slot]! >= maxBestT) continue;

        const grx = gRxArr[slot]!;
        const gry = gRyArr[slot]!;
        const grz = gRzArr[slot]!;
        const rad = gRadArr[slot]!;
        const negRad = -rad;
        const gRSq = gRSqArr[slot]!;
        const gRadSq = gRadSqArr[slot]!;

        let sphereMask = 0;
        if ((activeMask & 1) !== 0) {
          const proj0 = grx * dx0 + gry * dy0 + grz * dz0;
          if (proj0 >= negRad && proj0 <= bestT0 + rad && gRSq - proj0 * proj0 <= gRadSq) {
            sphereMask |= 1;
          }
        }
        if ((activeMask & 2) !== 0) {
          const proj1 = grx * dx1 + gry * dy1 + grz * dz1;
          if (proj1 >= negRad && proj1 <= bestT1 + rad && gRSq - proj1 * proj1 <= gRadSq) {
            sphereMask |= 2;
          }
        }
        if ((activeMask & 4) !== 0) {
          const proj2 = grx * dx2 + gry * dy2 + grz * dz2;
          if (proj2 >= negRad && proj2 <= bestT2 + rad && gRSq - proj2 * proj2 <= gRadSq) {
            sphereMask |= 4;
          }
        }
        if ((activeMask & 8) !== 0) {
          const proj3 = grx * dx3 + gry * dy3 + grz * dz3;
          if (proj3 >= negRad && proj3 <= bestT3 + rad && gRSq - proj3 * proj3 <= gRadSq) {
            sphereMask |= 8;
          }
        }
        if (sphereMask === 0) continue;

        if (intersectPacket4Geom(pool, slot, sphereMask, needNormals)) {
          if ((laneMask & 1) !== 0) bestT0 = pktBestT[0]!;
          if ((laneMask & 2) !== 0) bestT1 = pktBestT[1]!;
          if ((laneMask & 4) !== 0) bestT2 = pktBestT[2]!;
          if ((laneMask & 8) !== 0) bestT3 = pktBestT[3]!;
          maxBestT = bestT0 > bestT1 ? bestT0 : bestT1;
          if (bestT2 > maxBestT) maxBestT = bestT2;
          if (bestT3 > maxBestT) maxBestT = bestT3;
        }
      }
      continue;
    }

    const leftIdx = nodeLeft[nodeIdx]!;
    const rightIdx = nodeRight[nodeIdx]!;
    const leftMask = packet4AabbTest(
      nodeMinX[leftIdx]!,
      nodeMinY[leftIdx]!,
      nodeMinZ[leftIdx]!,
      nodeMaxX[leftIdx]!,
      nodeMaxY[leftIdx]!,
      nodeMaxZ[leftIdx]!,
      oxJ,
      oyJ,
      ozJ,
      activeMask,
    );
    const leftEnter = pktAabbMinEnter;

    const rightMask = packet4AabbTest(
      nodeMinX[rightIdx]!,
      nodeMinY[rightIdx]!,
      nodeMinZ[rightIdx]!,
      nodeMaxX[rightIdx]!,
      nodeMaxY[rightIdx]!,
      nodeMaxZ[rightIdx]!,
      oxJ,
      oyJ,
      ozJ,
      activeMask,
    );
    const rightEnter = pktAabbMinEnter;

    if (leftMask !== 0 && rightMask !== 0) {
      if (sp + 2 > stack.length) {
        const nextLen = stack.length * 2;
        const grown = new Int32Array(nextLen);
        grown.set(stack);
        stack = grown;
        runtime.bvhStack = grown;
        const grownEnter = new Float64Array(nextLen);
        grownEnter.set(pktBvhEnterStack);
        pktBvhEnterStack = grownEnter;
        const grownMask = new Uint8Array(nextLen);
        grownMask.set(pktBvhMaskStack);
        pktBvhMaskStack = grownMask;
      }
      if (leftEnter <= rightEnter) {
        stack[sp] = rightIdx;
        pktBvhEnterStack[sp] = rightEnter;
        pktBvhMaskStack[sp] = rightMask;
        stack[sp + 1] = leftIdx;
        pktBvhEnterStack[sp + 1] = leftEnter;
        pktBvhMaskStack[sp + 1] = leftMask;
      } else {
        stack[sp] = leftIdx;
        pktBvhEnterStack[sp] = leftEnter;
        pktBvhMaskStack[sp] = leftMask;
        stack[sp + 1] = rightIdx;
        pktBvhEnterStack[sp + 1] = rightEnter;
        pktBvhMaskStack[sp + 1] = rightMask;
      }
      sp += 2;
    } else if (leftMask !== 0) {
      if (sp + 1 > stack.length) {
        const nextLen = stack.length * 2;
        const grown = new Int32Array(nextLen);
        grown.set(stack);
        stack = grown;
        runtime.bvhStack = grown;
        const grownEnter = new Float64Array(nextLen);
        grownEnter.set(pktBvhEnterStack);
        pktBvhEnterStack = grownEnter;
        const grownMask = new Uint8Array(nextLen);
        grownMask.set(pktBvhMaskStack);
        pktBvhMaskStack = grownMask;
      }
      stack[sp] = leftIdx;
      pktBvhEnterStack[sp] = leftEnter;
      pktBvhMaskStack[sp] = leftMask;
      sp += 1;
    } else if (rightMask !== 0) {
      if (sp + 1 > stack.length) {
        const nextLen = stack.length * 2;
        const grown = new Int32Array(nextLen);
        grown.set(stack);
        stack = grown;
        runtime.bvhStack = grown;
        const grownEnter = new Float64Array(nextLen);
        grownEnter.set(pktBvhEnterStack);
        pktBvhEnterStack = grownEnter;
        const grownMask = new Uint8Array(nextLen);
        grownMask.set(pktBvhMaskStack);
        pktBvhMaskStack = grownMask;
      }
      stack[sp] = rightIdx;
      pktBvhEnterStack[sp] = rightEnter;
      pktBvhMaskStack[sp] = rightMask;
      sp += 1;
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
  absFwdX: number,
  absFwdY: number,
  absFwdZ: number,
  wAx: number,
  wAy: number,
  wAz: number,
  absWAx: number,
  absWAy: number,
  absWAz: number,
  cosA: number,
  sinA: number,
  cosASq: number,
  radialDepth: boolean,
  nearM: number,
  farM: number,
  nearTileSq: number,
  farTileM: number,
  farTileSq: number,
): boolean {
  const hx = (maxX - minX) * 0.5;
  const hy = (maxY - minY) * 0.5;
  const hz = (maxZ - minZ) * 0.5;
  const rcx = minX + hx - ox;
  const rcy = minY + hy - oy;
  const rcz = minZ + hz - oz;

  if (!radialDepth) {
    const projFwd = rcx * fwdX + rcy * fwdY + rcz * fwdZ;
    const radFwd = absFwdX * hx + absFwdY * hy + absFwdZ * hz;
    if (projFwd + radFwd < nearM || projFwd - radFwd > farM) return false;
  }

  const dx = rcx < -hx ? rcx + hx : rcx > hx ? rcx - hx : 0;
  const dy = rcy < -hy ? rcy + hy : rcy > hy ? rcy - hy : 0;
  const dz = rcz < -hz ? rcz + hz : rcz > hz ? rcz - hz : 0;
  const minDistSq = dx * dx + dy * dy + dz * dz;
  if (minDistSq > farTileSq) return false;

  if (nearTileSq > 0) {
    const fx = (rcx < 0 ? -rcx : rcx) + hx;
    const fy = (rcy < 0 ? -rcy : rcy) + hy;
    const fz = (rcz < 0 ? -rcz : rcz) + hz;
    if (fx * fx + fy * fy + fz * fz < nearTileSq) return false;
  }

  if (minDistSq === 0) return true;

  if (cosA >= 0) {
    const projA = rcx * wAx + rcy * wAy + rcz * wAz;
    const radA = absWAx * hx + absWAy * hy + absWAz * hz;
    if (projA + radA < 0 || projA - radA > farTileM) return false;

    const px = rcx - projA * wAx;
    const py = rcy - projA * wAy;
    const pz = rcz - projA * wAz;
    const pLenSq = px * px + py * py + pz * pz;
    if (pLenSq > 1e-18) {
      // Exact sqrt-free fast accept (center inside cone) and fast reject (sphere outside cone)
      const rhsCenter = projA * sinA;
      const pCosSq = pLenSq * cosASq;
      if (rhsCenter >= 0 && pCosSq <= rhsCenter * rhsCenter) {
        return true;
      }
      const maxRad = hx + hy + hz;
      const rhsMax = rhsCenter + maxRad;
      if (rhsMax < 0 || pCosSq > rhsMax * rhsMax) {
        return false;
      }
      // Exact separating plane test only for AABBs straddling the cone boundary shell
      const invPLen = 1 / Math.sqrt(pLenSq);
      const vx = px * invPLen;
      const vy = py * invPLen;
      const vz = pz * invPLen;
      const nx = vx * cosA - wAx * sinA;
      const ny = vy * cosA - wAy * sinA;
      const nz = vz * cosA - wAz * sinA;
      const centerDotN = rcx * nx + rcy * ny + rcz * nz;
      const radN = (nx < 0 ? -nx : nx) * hx + (ny < 0 ? -ny : ny) * hy + (nz < 0 ? -nz : nz) * hz;
      if (centerDotN - radN > 0) return false;
    }
  }

  return true;
}

function collectBvhGeomsIntoSuperBuf(
  tree: BvhTree,
  runtime: CameraSceneRuntime,
  excludeBodyId: number,
  oxJ: number,
  oyJ: number,
  ozJ: number,
  fwdX: number,
  fwdY: number,
  fwdZ: number,
  absFwdX: number,
  absFwdY: number,
  absFwdZ: number,
  wAx: number,
  wAy: number,
  wAz: number,
  absWAx: number,
  absWAy: number,
  absWAz: number,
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
  const nearTileSq = nearTileM > 0 ? nearTileM * nearTileM : 0;
  const farTileSq = farTileM * farTileM;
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
        absFwdX,
        absFwdY,
        absFwdZ,
        wAx,
        wAy,
        wAz,
        absWAx,
        absWAy,
        absWAz,
        cosA,
        sinA,
        cosASq,
        radialDepth,
        nearM,
        farM,
        nearTileSq,
        farTileM,
        farTileSq,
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
            absFwdX,
            absFwdY,
            absFwdZ,
            wAx,
            wAy,
            wAz,
            absWAx,
            absWAy,
            absWAz,
            cosA,
            sinA,
            cosASq,
            radialDepth,
            nearM,
            farM,
            nearTileSq,
            farTileM,
            farTileSq,
          )
        ) {
          continue;
        }

        if (preparedStamp[slot] !== frameStamp) {
          prepareGeomForOrigin(pool, slot, oxJ, oyJ, ozJ, frameStamp);
        }
        const grx = rx[slot]!;
        const gry = ry[slot]!;
        const grz = rz[slot]!;
        const grSq = rSq[slot]!;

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

        if (writePos >= superTileGeomBuf.length) {
          const grown = new Int32Array(superTileGeomBuf.length * 2);
          grown.set(superTileGeomBuf);
          superTileGeomBuf = grown;
        }
        superTileGeomBuf[writePos] = slot;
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

/** Filters a 32x32 super-tile's candidate list down to one child 8x8 tile (sphere test before AABB). */
function filterSuperGeomsForChildTile(
  pool: GeomPoolArrays,
  superCount: number,
  oxJ: number,
  oyJ: number,
  ozJ: number,
  fwdX: number,
  fwdY: number,
  fwdZ: number,
  absFwdX: number,
  absFwdY: number,
  absFwdZ: number,
  wAx: number,
  wAy: number,
  wAz: number,
  absWAx: number,
  absWAy: number,
  absWAz: number,
  cosA: number,
  sinA: number,
  cosASq: number,
  radialDepth: boolean,
  nearM: number,
  farM: number,
  nearTileM: number,
  farTileM: number,
): number {
  const {
    rx,
    ry,
    rz,
    rSq,
    boundRadiusM,
    boundRadiusSq,
    aabbMinX,
    aabbMinY,
    aabbMinZ,
    aabbMaxX,
    aabbMaxY,
    aabbMaxZ,
  } = pool;
  const nearTileSq = nearTileM > 0 ? nearTileM * nearTileM : 0;
  const farTileSq = farTileM * farTileM;
  const maxWrite = PACKET4_BVH_THRESHOLD + 1;
  let count = 0;

  for (let i = 0; i < superCount; i += 1) {
    const slot = superTileGeomBuf[i]!;
    const grx = rx[slot]!;
    const gry = ry[slot]!;
    const grz = rz[slot]!;
    const grSq = rSq[slot]!;
    const rad = boundRadiusM[slot]!;
    const radSq = boundRadiusSq[slot]!;

    const maxReach = farTileM + rad;
    if (grSq > maxReach * maxReach) continue;
    if (nearTileM > rad) {
      const minReach = nearTileM - rad;
      if (grSq < minReach * minReach) continue;
    }
    const rem = grSq - radSq;
    if (cosA >= 0 && rem > 0) {
      const proj = grx * wAx + gry * wAy + grz * wAz;
      const lhs = proj + rad * sinA;
      if (lhs < 0 || lhs * lhs < cosASq * rem) continue;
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
        absFwdX,
        absFwdY,
        absFwdZ,
        wAx,
        wAy,
        wAz,
        absWAx,
        absWAy,
        absWAz,
        cosA,
        sinA,
        cosASq,
        radialDepth,
        nearM,
        farM,
        nearTileSq,
        farTileM,
        farTileSq,
      )
    ) {
      continue;
    }

    childTileGeomBuf[count] = slot;
    count += 1;
    if (count >= maxWrite) return count;
  }

  if (count > 1) {
    sortTileGeomSliceByMinT(childTileGeomBuf, pool.minT, 0, count);
  }
  return count;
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
    transientRuntime.dynamicBvh.capacity < count
  ) {
    const cap = Math.max(16, count);
    const dummyMetas = new Array<CompiledCameraGeom>(cap);
    const dummySamplerMeta = new Array<GpuGeomSamplerInput>(cap);
    transientRuntime = {
      pool: {
        totalCount: cap,
        activeCount: count,
        staticCount: 0,
        dynamicCount: cap,
        metas: dummyMetas,
        gpuSamplerMeta: dummySamplerMeta,
        bodyIds: new Int32Array(cap),
        geomIds: new Int32Array(cap),
        shapeKind: new Uint8Array(cap),
        shapeP0: new Float64Array(cap),
        shapeP1: new Float64Array(cap),
        shapeP2: new Float64Array(cap),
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
  pool.activeCount = count;
  transientRuntime.poseVersion += 1;
  const metas = pool.metas as CompiledCameraGeom[];
  const gpuSamplerMeta = pool.gpuSamplerMeta;
  for (let i = 0; i < count; i += 1) {
    const g = geoms[i]!;
    metas[i] = g;
    gpuSamplerMeta[i] = {
      isZAligned: g.sampler?.isZAligned ?? false,
      fallbackColor: g.sampler?.fallbackColor,
      fallbackReflectance: g.sampler?.fallbackReflectance,
      hasRasterMap: g.sampler?.map !== undefined && g.sampler?.sizeMm !== undefined,
    };
    pool.bodyIds[i] = g.mjBodyId;
    pool.geomIds[i] = g.mjGeomId;
    packGeomShape(pool.shapeKind, pool.shapeP0, pool.shapeP1, pool.shapeP2, i, g.shape);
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

function fillInvalidRect(
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  isDepth: boolean,
  isRgb: boolean,
  farMm: number,
  outDepth: Float32Array | undefined,
  outBytes: Uint8Array | undefined,
): void {
  if (isDepth) {
    const dst = outDepth!;
    for (let py = y0; py < y1; py += 1) {
      const row = py * width;
      dst.fill(farMm, row + x0, row + x1);
    }
  } else if (isRgb) {
    const dst = outBytes!;
    for (let py = y0; py < y1; py += 1) {
      const row = py * width;
      dst.fill(0, (row + x0) * 3, (row + x1) * 3);
    }
  } else {
    const dst = outBytes!;
    for (let py = y0; py < y1; py += 1) {
      const row = py * width;
      dst.fill(0, row + x0, row + x1);
    }
  }
}

function fillPureSkyRect(
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  isDepth: boolean,
  isRgb: boolean,
  farMm: number,
  bgGray: number,
  validMask: Uint8Array | undefined,
  vignetteGain: Float32Array | undefined,
  outDepth: Float32Array | undefined,
  outBytes: Uint8Array | undefined,
): void {
  if (isDepth) {
    const dst = outDepth!;
    for (let py = y0; py < y1; py += 1) {
      const row = py * width;
      dst.fill(farMm, row + x0, row + x1);
    }
    return;
  }

  const dst = outBytes!;
  if (validMask === undefined && vignetteGain === undefined) {
    if (isRgb) {
      for (let py = y0; py < y1; py += 1) {
        let idx3 = (py * width + x0) * 3;
        const end3 = (py * width + x1) * 3;
        while (idx3 < end3) {
          dst[idx3] = BG_R;
          dst[idx3 + 1] = BG_G;
          dst[idx3 + 2] = BG_B;
          idx3 += 3;
        }
      }
    } else {
      for (let py = y0; py < y1; py += 1) {
        const row = py * width;
        dst.fill(bgGray, row + x0, row + x1);
      }
    }
    return;
  }

  for (let py = y0; py < y1; py += 1) {
    const row = py * width;
    for (let px = x0; px < x1; px += 1) {
      const pixelIndex = row + px;
      if (validMask !== undefined && validMask[pixelIndex] === 0) {
        if (isRgb) {
          const idx3 = pixelIndex * 3;
          dst[idx3] = 0;
          dst[idx3 + 1] = 0;
          dst[idx3 + 2] = 0;
        } else {
          dst[pixelIndex] = 0;
        }
        continue;
      }
      if (vignetteGain !== undefined) {
        const gain = vignetteGain[pixelIndex]!;
        const outR = Math.round(BG_R * gain);
        const outG = Math.round(BG_G * gain);
        const outB = Math.round(BG_B * gain);
        if (isRgb) {
          const idx3 = pixelIndex * 3;
          dst[idx3] = outR;
          dst[idx3 + 1] = outG;
          dst[idx3 + 2] = outB;
        } else {
          dst[pixelIndex] = Math.round(0.2126 * outR + 0.7152 * outG + 0.0722 * outB);
        }
      } else if (isRgb) {
        const idx3 = pixelIndex * 3;
        dst[idx3] = BG_R;
        dst[idx3 + 1] = BG_G;
        dst[idx3 + 2] = BG_B;
      } else {
        dst[pixelIndex] = bgGray;
      }
    }
  }
}

function renderEmptyGroundTileDepth(
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  rayDirs: Float64Array,
  validMask: Uint8Array | undefined,
  radialDepth: boolean,
  nearM: number,
  farM: number,
  farMm: number,
  groundDzNumer: number,
  fwdZ: number,
  rightZ: number,
  upZ: number,
  outDepth: Float32Array,
): void {
  const wantsNeg = groundDzNumer < 0;
  for (let py = y0; py < y1; py += 1) {
    const row = py * width;
    for (let px = x0; px < x1; px += 1) {
      const pixelIndex = row + px;
      if (validMask !== undefined && validMask[pixelIndex] === 0) {
        outDepth[pixelIndex] = farMm;
        continue;
      }
      const base = pixelIndex * 3;
      const rx = rayDirs[base]!;
      const ry = rayDirs[base + 1]!;
      const rz = rayDirs[base + 2]!;
      const dzJ = fwdZ * rz + rightZ * rx + upZ * ry;
      if (wantsNeg ? dzJ >= -1e-12 : dzJ <= 1e-12) {
        outDepth[pixelIndex] = farMm;
        continue;
      }
      const tGround = groundDzNumer / dzJ;
      if (radialDepth) {
        outDepth[pixelIndex] = tGround > nearM && tGround < farM ? tGround * 1000 : farMm;
      } else {
        const zDepth = tGround * rz;
        if (zDepth > nearM + 1e-12 && zDepth < farM - 1e-12) {
          outDepth[pixelIndex] = zDepth * 1000;
        } else if (zDepth < nearM - 1e-12 || zDepth > farM + 1e-12) {
          outDepth[pixelIndex] = farMm;
        } else {
          outDepth[pixelIndex] =
            tGround > nearM / rz && tGround < farM / rz ? zDepth * 1000 : farMm;
        }
      }
    }
  }
}

function renderEmptyGroundTileColor(
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  rayDirs: Float64Array,
  validMask: Uint8Array | undefined,
  vignetteGain: Float32Array | undefined,
  radialDepth: boolean,
  nearM: number,
  farM: number,
  isRgb: boolean,
  bgGray: number,
  camOxJ: number,
  camOyJ: number,
  groundDzNumer: number,
  groundYMm: number,
  groundScale: number,
  hasTapes: boolean,
  tapes: readonly CompiledSceneTape[] | undefined,
  groundTex: CompiledGroundOpticalTexture | undefined,
  fwdX: number,
  fwdY: number,
  fwdZ: number,
  rightX: number,
  rightY: number,
  rightZ: number,
  upX: number,
  upY: number,
  upZ: number,
  outBytes: Uint8Array,
): void {
  const wantsNeg = groundDzNumer < 0;

  // Fast path: unmasked, no vignette, checkerboard ground (zero tapes / groundTex branches, precomputed checker constants)
  if (
    validMask === undefined &&
    vignetteGain === undefined &&
    !hasTapes &&
    groundTex === undefined
  ) {
    for (let py = y0; py < y1; py += 1) {
      const row = py * width;
      for (let px = x0; px < x1; px += 1) {
        const pixelIndex = row + px;
        const base = pixelIndex * 3;
        const rx = rayDirs[base]!;
        const ry = rayDirs[base + 1]!;
        const rz = rayDirs[base + 2]!;
        const dzJ = fwdZ * rz + rightZ * rx + upZ * ry;

        let hitGround = false;
        let tGround = 0;
        if (wantsNeg ? dzJ < -1e-12 : dzJ > 1e-12) {
          tGround = groundDzNumer / dzJ;
          if (radialDepth) {
            hitGround = tGround > nearM && tGround < farM;
          } else {
            const zDepth = tGround * rz;
            if (zDepth > nearM + 1e-12 && zDepth < farM - 1e-12) {
              hitGround = true;
            } else if (zDepth >= nearM - 1e-12 && zDepth <= farM + 1e-12) {
              hitGround = tGround > nearM / rz && tGround < farM / rz;
            }
          }
        }

        if (!hitGround) {
          if (isRgb) {
            const idx3 = pixelIndex * 3;
            outBytes[idx3] = BG_R;
            outBytes[idx3 + 1] = BG_G;
            outBytes[idx3 + 2] = BG_B;
          } else {
            outBytes[pixelIndex] = bgGray;
          }
          continue;
        }

        const dxJ = fwdX * rz + rightX * rx + upX * ry;
        const dyJ = fwdY * rz + rightY * rx + upY * ry;
        const cx = Math.floor((camOxJ + tGround * dxJ) * 5);
        const cz = Math.floor(-(camOyJ + tGround * dyJ) * 5);
        const v = ((cx + cz) & 1) === 0 ? CHECKER_LIGHT : CHECKER_DARK;
        if (isRgb) {
          const idx3 = pixelIndex * 3;
          outBytes[idx3] = v;
          outBytes[idx3 + 1] = v;
          outBytes[idx3 + 2] = v;
        } else {
          outBytes[pixelIndex] = v;
        }
      }
    }
    return;
  }

  for (let py = y0; py < y1; py += 1) {
    const row = py * width;
    for (let px = x0; px < x1; px += 1) {
      const pixelIndex = row + px;
      if (validMask !== undefined && validMask[pixelIndex] === 0) {
        if (isRgb) {
          const idx3 = pixelIndex * 3;
          outBytes[idx3] = 0;
          outBytes[idx3 + 1] = 0;
          outBytes[idx3 + 2] = 0;
        } else {
          outBytes[pixelIndex] = 0;
        }
        continue;
      }

      const base = pixelIndex * 3;
      const rx = rayDirs[base]!;
      const ry = rayDirs[base + 1]!;
      const rz = rayDirs[base + 2]!;
      const dzJ = fwdZ * rz + rightZ * rx + upZ * ry;

      let hitGround = false;
      let tGround = 0;
      if (wantsNeg ? dzJ < -1e-12 : dzJ > 1e-12) {
        tGround = groundDzNumer / dzJ;
        if (radialDepth) {
          hitGround = tGround > nearM && tGround < farM;
        } else {
          const zDepth = tGround * rz;
          if (zDepth > nearM + 1e-12 && zDepth < farM - 1e-12) {
            hitGround = true;
          } else if (zDepth >= nearM - 1e-12 && zDepth <= farM + 1e-12) {
            hitGround = tGround > nearM / rz && tGround < farM / rz;
          }
        }
      }

      if (!hitGround) {
        if (vignetteGain !== undefined) {
          const gain = vignetteGain[pixelIndex]!;
          const outR = Math.round(BG_R * gain);
          const outG = Math.round(BG_G * gain);
          const outB = Math.round(BG_B * gain);
          if (isRgb) {
            const idx3 = pixelIndex * 3;
            outBytes[idx3] = outR;
            outBytes[idx3 + 1] = outG;
            outBytes[idx3 + 2] = outB;
          } else {
            outBytes[pixelIndex] = Math.round(0.2126 * outR + 0.7152 * outG + 0.0722 * outB);
          }
        } else if (isRgb) {
          const idx3 = pixelIndex * 3;
          outBytes[idx3] = BG_R;
          outBytes[idx3 + 1] = BG_G;
          outBytes[idx3 + 2] = BG_B;
        } else {
          outBytes[pixelIndex] = bgGray;
        }
        continue;
      }

      const dxJ = fwdX * rz + rightX * rx + upX * ry;
      const dyJ = fwdY * rz + rightY * rx + upY * ry;
      const hitXM = camOxJ + tGround * dxJ;
      const hitZMica = -(camOyJ + tGround * dyJ);
      let hitSampled = false;
      if (hasTapes) {
        hitSampled = sampleSceneTapesInto(
          tapes!,
          hitXM * 1000,
          groundYMm,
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
      let outR: number;
      let outG: number;
      let outB: number;
      if (hitSampled) {
        const r = Math.round(shadeRgb[0] * groundScale);
        const g = Math.round(shadeRgb[1] * groundScale);
        const b = Math.round(shadeRgb[2] * groundScale);
        outR = r < 0 ? 0 : r > 255 ? 255 : r;
        outG = g < 0 ? 0 : g > 255 ? 255 : g;
        outB = b < 0 ? 0 : b > 255 ? 255 : b;
      } else {
        const cx = Math.floor(hitXM * 5);
        const cz = Math.floor(hitZMica * 5);
        const v = ((cx + cz) & 1) === 0 ? CHECKER_LIGHT : CHECKER_DARK;
        outR = v;
        outG = v;
        outB = v;
      }

      if (vignetteGain !== undefined) {
        const gain = vignetteGain[pixelIndex]!;
        outR = Math.round(outR * gain);
        outG = Math.round(outG * gain);
        outB = Math.round(outB * gain);
      }
      if (isRgb) {
        const idx3 = pixelIndex * 3;
        outBytes[idx3] = outR;
        outBytes[idx3 + 1] = outG;
        outBytes[idx3 + 2] = outB;
      } else {
        outBytes[pixelIndex] = Math.round(0.2126 * outR + 0.7152 * outG + 0.0722 * outB);
      }
    }
  }
}

function shadeAndWriteGroundOrSkyPixel(
  pixelIndex: number,
  hitGround: number,
  bestT: number,
  dxJ: number,
  dyJ: number,
  camOxJ: number,
  camOyJ: number,
  groundYMm: number,
  groundScale: number,
  hasTapes: boolean,
  tapes: readonly CompiledSceneTape[] | undefined,
  groundTex: CompiledGroundOpticalTexture | undefined,
  vignetteGain: Float32Array | undefined,
  isRgb: boolean,
  bgGray: number,
  outBytes: Uint8Array,
): void {
  if (hitGround === 0) {
    if (vignetteGain !== undefined) {
      const gain = vignetteGain[pixelIndex]!;
      const outR = Math.round(BG_R * gain);
      const outG = Math.round(BG_G * gain);
      const outB = Math.round(BG_B * gain);
      if (isRgb) {
        const idx3 = pixelIndex * 3;
        outBytes[idx3] = outR;
        outBytes[idx3 + 1] = outG;
        outBytes[idx3 + 2] = outB;
      } else {
        outBytes[pixelIndex] = Math.round(0.2126 * outR + 0.7152 * outG + 0.0722 * outB);
      }
    } else if (isRgb) {
      const idx3 = pixelIndex * 3;
      outBytes[idx3] = BG_R;
      outBytes[idx3 + 1] = BG_G;
      outBytes[idx3 + 2] = BG_B;
    } else {
      outBytes[pixelIndex] = bgGray;
    }
    return;
  }

  const hitXM = camOxJ + bestT * dxJ;
  const hitZMica = -(camOyJ + bestT * dyJ);
  let hitSampled = false;
  if (hasTapes) {
    hitSampled = sampleSceneTapesInto(tapes!, hitXM * 1000, groundYMm, hitZMica * 1000, shadeRgb);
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
  let outR: number;
  let outG: number;
  let outB: number;
  if (hitSampled) {
    const r = Math.round(shadeRgb[0] * groundScale);
    const g = Math.round(shadeRgb[1] * groundScale);
    const b = Math.round(shadeRgb[2] * groundScale);
    outR = r < 0 ? 0 : r > 255 ? 255 : r;
    outG = g < 0 ? 0 : g > 255 ? 255 : g;
    outB = b < 0 ? 0 : b > 255 ? 255 : b;
  } else {
    const cx = Math.floor(hitXM * 5);
    const cz = Math.floor(hitZMica * 5);
    const v = ((cx + cz) & 1) === 0 ? CHECKER_LIGHT : CHECKER_DARK;
    outR = v;
    outG = v;
    outB = v;
  }

  if (vignetteGain !== undefined) {
    const gain = vignetteGain[pixelIndex]!;
    outR = Math.round(outR * gain);
    outG = Math.round(outG * gain);
    outB = Math.round(outB * gain);
  }
  if (isRgb) {
    const idx3 = pixelIndex * 3;
    outBytes[idx3] = outR;
    outBytes[idx3 + 1] = outG;
    outBytes[idx3 + 2] = outB;
  } else {
    outBytes[pixelIndex] = Math.round(0.2126 * outR + 0.7152 * outG + 0.0722 * outB);
  }
}

function shadePacket4ColorLanes(
  laneMask: number,
  metas: readonly CompiledCameraGeom[],
  rmat: Float64Array,
  camOxJ: number,
  camOyJ: number,
  camOzJ: number,
  groundYMm: number,
  groundScale: number,
  hasTapes: boolean,
  tapes: readonly CompiledSceneTape[] | undefined,
  groundTex: CompiledGroundOpticalTexture | undefined,
  vignetteGain: Float32Array | undefined,
  isRgb: boolean,
  bgGray: number,
  outBytes: Uint8Array,
): void {
  for (let lane = 0; lane < 4; lane += 1) {
    if ((laneMask & (1 << lane)) === 0) continue;
    const pixelIndex = pktPixelIdx[lane]!;
    const hitSlot = pktHitSlot[lane]!;

    if (hitSlot < 0) {
      shadeAndWriteGroundOrSkyPixel(
        pixelIndex,
        pktHitGround[lane]!,
        pktBestT[lane]!,
        pktDx[lane]!,
        pktDy[lane]!,
        camOxJ,
        camOyJ,
        groundYMm,
        groundScale,
        hasTapes,
        tapes,
        groundTex,
        vignetteGain,
        isRgb,
        bgGray,
        outBytes,
      );
      continue;
    }

    const bestT = pktBestT[lane]!;
    const s9 = hitSlot * 9;
    const hitLocalNx = pktHitNx[lane]!;
    const hitLocalNy = pktHitNy[lane]!;
    const hitLocalNz = pktHitNz[lane]!;
    const nJx = rmat[s9]! * hitLocalNx + rmat[s9 + 1]! * hitLocalNy + rmat[s9 + 2]! * hitLocalNz;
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
      const hitXMicaMm = (camOxJ + bestT * pktDx[lane]!) * 1000;
      const hitYMicaMm = (camOzJ + bestT * pktDz[lane]!) * 1000;
      const hitZMicaMm = -(camOyJ + bestT * pktDy[lane]!) * 1000;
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
          const lxMm = pktHitLx[lane]! * 1000;
          const lzMm = (sampler.isZAligned ? pktHitLz[lane]! : -pktHitLy[lane]!) * 1000;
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
    let outR = r < 0 ? 0 : r > 255 ? 255 : r;
    let outG = g < 0 ? 0 : g > 255 ? 255 : g;
    let outB = b < 0 ? 0 : b > 255 ? 255 : b;

    if (vignetteGain !== undefined) {
      const gain = vignetteGain[pixelIndex]!;
      outR = Math.round(outR * gain);
      outG = Math.round(outG * gain);
      outB = Math.round(outB * gain);
    }
    if (isRgb) {
      const idx3 = pixelIndex * 3;
      outBytes[idx3] = outR;
      outBytes[idx3 + 1] = outG;
      outBytes[idx3 + 2] = outB;
    } else {
      outBytes[pixelIndex] = Math.round(0.2126 * outR + 0.7152 * outG + 0.0722 * outB);
    }
  }
}

function tracePacket4DirectBvh(
  runtime: CameraSceneRuntime,
  hasStatic: boolean,
  hasDynamic: boolean,
  excludeBodyId: number,
  camOxJ: number,
  camOyJ: number,
  camOzJ: number,
  laneMask: number,
  needNormals: boolean,
  isBodyActive?: (mjBodyId: number) => boolean,
): void {
  if ((laneMask & 1) !== 0) {
    pktInvDx[0] = 1 / pktDx[0]!;
    pktInvDy[0] = 1 / pktDy[0]!;
    pktInvDz[0] = 1 / pktDz[0]!;
  }
  if ((laneMask & 2) !== 0) {
    pktInvDx[1] = 1 / pktDx[1]!;
    pktInvDy[1] = 1 / pktDy[1]!;
    pktInvDz[1] = 1 / pktDz[1]!;
  }
  if ((laneMask & 4) !== 0) {
    pktInvDx[2] = 1 / pktDx[2]!;
    pktInvDy[2] = 1 / pktDy[2]!;
    pktInvDz[2] = 1 / pktDz[2]!;
  }
  if ((laneMask & 8) !== 0) {
    pktInvDx[3] = 1 / pktDx[3]!;
    pktInvDy[3] = 1 / pktDy[3]!;
    pktInvDz[3] = 1 / pktDz[3]!;
  }
  if (hasStatic) {
    tracePacket4Bvh(
      runtime.staticBvh,
      runtime,
      excludeBodyId,
      camOxJ,
      camOyJ,
      camOzJ,
      laneMask,
      needNormals,
      isBodyActive,
    );
  }
  if (hasDynamic) {
    tracePacket4Bvh(
      runtime.dynamicBvh,
      runtime,
      excludeBodyId,
      camOxJ,
      camOyJ,
      camOzJ,
      laneMask,
      needNormals,
      isBodyActive,
    );
  }
}

/** Register-resident 4-wide (2x2) packet tile renderer (depth & color). */
function renderNonEmptyTile(
  runtime: CameraSceneRuntime,
  hasStatic: boolean,
  hasDynamic: boolean,
  excludeBodyId: number,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  gCount: number,
  rayDirs: Float64Array,
  validMask: Uint8Array | undefined,
  vignetteGain: Float32Array | undefined,
  radialDepth: boolean,
  nearM: number,
  farM: number,
  farMm: number,
  isDepth: boolean,
  isRgb: boolean,
  bgGray: number,
  tileCanHitGround: boolean,
  camOxJ: number,
  camOyJ: number,
  camOzJ: number,
  groundDzNumer: number,
  groundYMm: number,
  groundScale: number,
  hasTapes: boolean,
  tapes: readonly CompiledSceneTape[] | undefined,
  groundTex: CompiledGroundOpticalTexture | undefined,
  fwdX: number,
  fwdY: number,
  fwdZ: number,
  rightX: number,
  rightY: number,
  rightZ: number,
  upX: number,
  upY: number,
  upZ: number,
  outDepth: Float32Array | undefined,
  outBytes: Uint8Array | undefined,
  isBodyActive?: (mjBodyId: number) => boolean,
): void {
  const pool = runtime.pool;
  const {
    metas,
    rmat,
    rx: gRxArr,
    ry: gRyArr,
    rz: gRzArr,
    rSq: gRSqArr,
    minT: gMinTArr,
    boundRadiusM: gRadArr,
    boundRadiusSq: gRadSqArr,
  } = pool;
  const useDirectBvh = gCount > PACKET4_BVH_THRESHOLD;
  const wantsNeg = groundDzNumer < 0;

  for (let py = y0; py < y1; py += 2) {
    const hasY1 = py + 1 < y1;
    const row0 = py * width;
    const row1 = hasY1 ? row0 + width : row0;

    for (let px = x0; px < x1; px += 2) {
      const hasX1 = px + 1 < x1;

      // Fast register-resident interior 2x2 quad path (unmasked, candidate list <= threshold)
      if (!useDirectBvh && validMask === undefined && hasX1 && hasY1) {
        const p0 = row0 + px;
        const p1 = p0 + 1;
        const p2 = row1 + px;
        const p3 = p2 + 1;
        const b0 = p0 * 3;
        const b1 = b0 + 3;
        const b2 = p2 * 3;
        const b3 = b2 + 3;

        const rx0 = rayDirs[b0]!;
        const ry0 = rayDirs[b0 + 1]!;
        const rz0 = rayDirs[b0 + 2]!;
        const dx0 = fwdX * rz0 + rightX * rx0 + upX * ry0;
        const dy0 = fwdY * rz0 + rightY * rx0 + upY * ry0;
        const dz0 = fwdZ * rz0 + rightZ * rx0 + upZ * ry0;
        const tMin0 = radialDepth ? nearM : nearM / rz0;
        let bestT0 = radialDepth ? farM : farM / rz0;
        let hitG0 = 0;
        if (tileCanHitGround && (wantsNeg ? dz0 < -1e-12 : dz0 > 1e-12)) {
          const tg = groundDzNumer / dz0;
          if (tg > tMin0 && tg < bestT0) {
            bestT0 = tg;
            hitG0 = 1;
          }
        }

        const rx1 = rayDirs[b1]!;
        const ry1 = rayDirs[b1 + 1]!;
        const rz1 = rayDirs[b1 + 2]!;
        const dx1 = fwdX * rz1 + rightX * rx1 + upX * ry1;
        const dy1 = fwdY * rz1 + rightY * rx1 + upY * ry1;
        const dz1 = fwdZ * rz1 + rightZ * rx1 + upZ * ry1;
        const tMin1 = radialDepth ? nearM : nearM / rz1;
        let bestT1 = radialDepth ? farM : farM / rz1;
        let hitG1 = 0;
        if (tileCanHitGround && (wantsNeg ? dz1 < -1e-12 : dz1 > 1e-12)) {
          const tg = groundDzNumer / dz1;
          if (tg > tMin1 && tg < bestT1) {
            bestT1 = tg;
            hitG1 = 1;
          }
        }

        const rx2 = rayDirs[b2]!;
        const ry2 = rayDirs[b2 + 1]!;
        const rz2 = rayDirs[b2 + 2]!;
        const dx2 = fwdX * rz2 + rightX * rx2 + upX * ry2;
        const dy2 = fwdY * rz2 + rightY * rx2 + upY * ry2;
        const dz2 = fwdZ * rz2 + rightZ * rx2 + upZ * ry2;
        const tMin2 = radialDepth ? nearM : nearM / rz2;
        let bestT2 = radialDepth ? farM : farM / rz2;
        let hitG2 = 0;
        if (tileCanHitGround && (wantsNeg ? dz2 < -1e-12 : dz2 > 1e-12)) {
          const tg = groundDzNumer / dz2;
          if (tg > tMin2 && tg < bestT2) {
            bestT2 = tg;
            hitG2 = 1;
          }
        }

        const rx3 = rayDirs[b3]!;
        const ry3 = rayDirs[b3 + 1]!;
        const rz3 = rayDirs[b3 + 2]!;
        const dx3 = fwdX * rz3 + rightX * rx3 + upX * ry3;
        const dy3 = fwdY * rz3 + rightY * rx3 + upY * ry3;
        const dz3 = fwdZ * rz3 + rightZ * rx3 + upZ * ry3;
        const tMin3 = radialDepth ? nearM : nearM / rz3;
        let bestT3 = radialDepth ? farM : farM / rz3;
        let hitG3 = 0;
        if (tileCanHitGround && (wantsNeg ? dz3 < -1e-12 : dz3 > 1e-12)) {
          const tg = groundDzNumer / dz3;
          if (tg > tMin3 && tg < bestT3) {
            bestT3 = tg;
            hitG3 = 1;
          }
        }

        let maxBestT = bestT0 > bestT1 ? bestT0 : bestT1;
        if (bestT2 > maxBestT) maxBestT = bestT2;
        if (bestT3 > maxBestT) maxBestT = bestT3;

        let spilled = false;
        for (let gi = 0; gi < gCount; gi += 1) {
          const slot = childTileGeomBuf[gi]!;
          if (gMinTArr[slot]! >= maxBestT) break;

          const grx = gRxArr[slot]!;
          const gry = gRyArr[slot]!;
          const grz = gRzArr[slot]!;
          const rad = gRadArr[slot]!;
          const negRad = -rad;
          const gRSq = gRSqArr[slot]!;
          const gRadSq = gRadSqArr[slot]!;

          let sphereMask = 0;
          const proj0 = grx * dx0 + gry * dy0 + grz * dz0;
          if (proj0 >= negRad && proj0 <= bestT0 + rad && gRSq - proj0 * proj0 <= gRadSq) {
            sphereMask |= 1;
          }
          const proj1 = grx * dx1 + gry * dy1 + grz * dz1;
          if (proj1 >= negRad && proj1 <= bestT1 + rad && gRSq - proj1 * proj1 <= gRadSq) {
            sphereMask |= 2;
          }
          const proj2 = grx * dx2 + gry * dy2 + grz * dz2;
          if (proj2 >= negRad && proj2 <= bestT2 + rad && gRSq - proj2 * proj2 <= gRadSq) {
            sphereMask |= 4;
          }
          const proj3 = grx * dx3 + gry * dy3 + grz * dz3;
          if (proj3 >= negRad && proj3 <= bestT3 + rad && gRSq - proj3 * proj3 <= gRadSq) {
            sphereMask |= 8;
          }
          if (sphereMask === 0) continue;

          if (!spilled) {
            spilled = true;
            pktPixelIdx[0] = p0;
            pktPixelIdx[1] = p1;
            pktPixelIdx[2] = p2;
            pktPixelIdx[3] = p3;
            pktDx[0] = dx0;
            pktDy[0] = dy0;
            pktDz[0] = dz0;
            pktDx[1] = dx1;
            pktDy[1] = dy1;
            pktDz[1] = dz1;
            pktDx[2] = dx2;
            pktDy[2] = dy2;
            pktDz[2] = dz2;
            pktDx[3] = dx3;
            pktDy[3] = dy3;
            pktDz[3] = dz3;
            pktTMin[0] = tMin0;
            pktTMin[1] = tMin1;
            pktTMin[2] = tMin2;
            pktTMin[3] = tMin3;
            pktBestT[0] = bestT0;
            pktBestT[1] = bestT1;
            pktBestT[2] = bestT2;
            pktBestT[3] = bestT3;
            pktHitGround[0] = hitG0;
            pktHitGround[1] = hitG1;
            pktHitGround[2] = hitG2;
            pktHitGround[3] = hitG3;
            pktHitSlot[0] = -1;
            pktHitSlot[1] = -1;
            pktHitSlot[2] = -1;
            pktHitSlot[3] = -1;
          }

          if (intersectPacket4Geom(pool, slot, sphereMask, !isDepth)) {
            bestT0 = pktBestT[0]!;
            bestT1 = pktBestT[1]!;
            bestT2 = pktBestT[2]!;
            bestT3 = pktBestT[3]!;
            maxBestT = bestT0 > bestT1 ? bestT0 : bestT1;
            if (bestT2 > maxBestT) maxBestT = bestT2;
            if (bestT3 > maxBestT) maxBestT = bestT3;
          }
        }

        if (isDepth) {
          const dst = outDepth!;
          if (!spilled) {
            dst[p0] = hitG0 === 0 ? farMm : radialDepth ? bestT0 * 1000 : bestT0 * rz0 * 1000;
            dst[p1] = hitG1 === 0 ? farMm : radialDepth ? bestT1 * 1000 : bestT1 * rz1 * 1000;
            dst[p2] = hitG2 === 0 ? farMm : radialDepth ? bestT2 * 1000 : bestT2 * rz2 * 1000;
            dst[p3] = hitG3 === 0 ? farMm : radialDepth ? bestT3 * 1000 : bestT3 * rz3 * 1000;
          } else {
            dst[p0] =
              pktHitGround[0] === 0 && pktHitSlot[0]! < 0
                ? farMm
                : radialDepth
                  ? bestT0 * 1000
                  : bestT0 * rz0 * 1000;
            dst[p1] =
              pktHitGround[1] === 0 && pktHitSlot[1]! < 0
                ? farMm
                : radialDepth
                  ? bestT1 * 1000
                  : bestT1 * rz1 * 1000;
            dst[p2] =
              pktHitGround[2] === 0 && pktHitSlot[2]! < 0
                ? farMm
                : radialDepth
                  ? bestT2 * 1000
                  : bestT2 * rz2 * 1000;
            dst[p3] =
              pktHitGround[3] === 0 && pktHitSlot[3]! < 0
                ? farMm
                : radialDepth
                  ? bestT3 * 1000
                  : bestT3 * rz3 * 1000;
          }
        } else if (!spilled) {
          const dst = outBytes!;
          shadeAndWriteGroundOrSkyPixel(
            p0,
            hitG0,
            bestT0,
            dx0,
            dy0,
            camOxJ,
            camOyJ,
            groundYMm,
            groundScale,
            hasTapes,
            tapes,
            groundTex,
            vignetteGain,
            isRgb,
            bgGray,
            dst,
          );
          shadeAndWriteGroundOrSkyPixel(
            p1,
            hitG1,
            bestT1,
            dx1,
            dy1,
            camOxJ,
            camOyJ,
            groundYMm,
            groundScale,
            hasTapes,
            tapes,
            groundTex,
            vignetteGain,
            isRgb,
            bgGray,
            dst,
          );
          shadeAndWriteGroundOrSkyPixel(
            p2,
            hitG2,
            bestT2,
            dx2,
            dy2,
            camOxJ,
            camOyJ,
            groundYMm,
            groundScale,
            hasTapes,
            tapes,
            groundTex,
            vignetteGain,
            isRgb,
            bgGray,
            dst,
          );
          shadeAndWriteGroundOrSkyPixel(
            p3,
            hitG3,
            bestT3,
            dx3,
            dy3,
            camOxJ,
            camOyJ,
            groundYMm,
            groundScale,
            hasTapes,
            tapes,
            groundTex,
            vignetteGain,
            isRgb,
            bgGray,
            dst,
          );
        } else {
          shadePacket4ColorLanes(
            15,
            metas,
            rmat,
            camOxJ,
            camOyJ,
            camOzJ,
            groundYMm,
            groundScale,
            hasTapes,
            tapes,
            groundTex,
            vignetteGain,
            isRgb,
            bgGray,
            outBytes!,
          );
        }
        continue;
      }

      // General 4-wide (2x2) packet path (direct BVH dense tiles, masked lenses, or odd edge quads)
      let laneMask = 0;
      for (let lane = 0; lane < 4; lane += 1) {
        if (
          (lane === 1 && !hasX1) ||
          (lane === 2 && !hasY1) ||
          (lane === 3 && (!hasX1 || !hasY1))
        ) {
          continue;
        }
        const pixelIndex = (lane < 2 ? row0 : row1) + px + (lane & 1);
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
        let hitG = 0;
        if (tileCanHitGround && (wantsNeg ? dzJ < -1e-12 : dzJ > 1e-12)) {
          const tGround = groundDzNumer / dzJ;
          if (tGround > tMin && tGround < bestT) {
            bestT = tGround;
            hitG = 1;
          }
        }
        pktPixelIdx[lane] = pixelIndex;
        pktRz[lane] = rz;
        pktDx[lane] = dxJ;
        pktDy[lane] = dyJ;
        pktDz[lane] = dzJ;
        pktTMin[lane] = tMin;
        pktBestT[lane] = bestT;
        pktHitGround[lane] = hitG;
        pktHitSlot[lane] = -1;
        laneMask |= 1 << lane;
      }

      if (laneMask === 0) continue;

      if (!useDirectBvh) {
        tracePacket4Candidates(pool, childTileGeomBuf, 0, gCount, laneMask, !isDepth);
      } else {
        tracePacket4DirectBvh(
          runtime,
          hasStatic,
          hasDynamic,
          excludeBodyId,
          camOxJ,
          camOyJ,
          camOzJ,
          laneMask,
          !isDepth,
          isBodyActive,
        );
      }

      if (isDepth) {
        const dst = outDepth!;
        for (let lane = 0; lane < 4; lane += 1) {
          if ((laneMask & (1 << lane)) === 0) continue;
          const pixelIndex = pktPixelIdx[lane]!;
          if (pktHitGround[lane] === 0 && pktHitSlot[lane]! < 0) {
            dst[pixelIndex] = farMm;
          } else {
            const bestT = pktBestT[lane]!;
            dst[pixelIndex] = radialDepth ? bestT * 1000 : bestT * pktRz[lane]! * 1000;
          }
        }
      } else {
        shadePacket4ColorLanes(
          laneMask,
          metas,
          rmat,
          camOxJ,
          camOyJ,
          camOzJ,
          groundYMm,
          groundScale,
          hasTapes,
          tapes,
          groundTex,
          vignetteGain,
          isRgb,
          bgGray,
          outBytes!,
        );
      }
    }
  }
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

  const absFwdX = Math.abs(fwdX);
  const absFwdY = Math.abs(fwdY);
  const absFwdZ = Math.abs(fwdZ);

  const pool = runtime.pool;
  if (
    shouldUseGpuCameraRasterizer(width, height, pool.activeCount) &&
    tryRenderCameraFrameWithWebgl2Pbo({
      width,
      height,
      nearM,
      farM,
      farMm,
      format,
      excludeBodyId: camera.mjBodyId,
      rayTable,
      camOxJ,
      camOyJ,
      camOzJ,
      fwdX,
      fwdY,
      fwdZ,
      rightX,
      rightY,
      rightZ,
      upX,
      upY,
      upZ,
      groundEnabled: ground.enabled,
      groundYM: ground.yM,
      groundTex: ground.texture,
      tapes: ground.tapes,
      pool: {
        activeCount: pool.activeCount,
        poseVersion: runtime.poseVersion,
        bodyIds: pool.bodyIds,
        shapeKind: pool.shapeKind,
        shapeP0: pool.shapeP0,
        shapeP1: pool.shapeP1,
        shapeP2: pool.shapeP2,
        pxJ: pool.pxJ,
        pyJ: pool.pyJ,
        pzJ: pool.pzJ,
        rmat: pool.rmat,
        boundRadiusM: pool.boundRadiusM,
        samplerMeta: pool.gpuSamplerMeta,
      },
      outDepth,
      outBytes,
    })
  ) {
    return;
  }

  const { rayDirs, tiles, superTiles, validMask, vignetteGain, radialDepth } = rayTable;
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
  const {
    tileSpan,
    superCols,
    superRows,
    validTileCounts,
    axisX: sAxisX,
    axisY: sAxisY,
    axisZ: sAxisZ,
    cosHalfAngle: sCosHalfAngle,
    sinHalfAngle: sSinHalfAngle,
    minRz: sMinRzArr,
    maxRz: sMaxRzArr,
  } = superTiles;

  runtime.frameStamp += 1;
  const hasStatic = camera.mjBodyId !== 0 && runtime.staticBvh.nodeUsed > 0;
  const hasDynamic = runtime.dynamicBvh.nodeUsed > 0;
  const hasAnyGeoms = hasStatic || hasDynamic;

  const isDepth = format === 'depth';
  const isRgb = format === 'rgb';
  const groundEnabled = ground.enabled;
  const groundYM = ground.yM;
  const groundDzNumer = groundYM - camOzJ;
  const groundYMm = groundYM * 1000;
  const hasTapes = ground.tapes !== undefined && ground.tapes.length > 0;
  const tapes = ground.tapes;
  const groundTex = ground.texture;
  const bgGray = Math.round(0.2126 * BG_R + 0.7152 * BG_G + 0.0722 * BG_B);
  const groundScale = GROUND_SHADE * 255;

  // 2-level 32x32 super-tile -> 8x8 tile hierarchical culling & immediate rendering
  for (let sty = 0; sty < superRows; sty += 1) {
    const ty0 = sty * tileSpan;
    const ty1 = Math.min(tileRows, ty0 + tileSpan);
    const sy0 = ty0 * tileSize;
    const sy1 = Math.min(height, ty1 * tileSize);

    for (let stx = 0; stx < superCols; stx += 1) {
      const tx0 = stx * tileSpan;
      const tx1 = Math.min(tileCols, tx0 + tileSpan);
      const sx0 = tx0 * tileSize;
      const sx1 = Math.min(width, tx1 * tileSize);
      const si = sty * superCols + stx;

      if (validTileCounts[si] === 0) {
        fillInvalidRect(width, sx0, sy0, sx1, sy1, isDepth, isRgb, farMm, outDepth, outBytes);
        continue;
      }

      const slax = sAxisX[si]!;
      const slay = sAxisY[si]!;
      const slaz = sAxisZ[si]!;
      const swAx = fwdX * slaz + rightX * slax + upX * slay;
      const swAy = fwdY * slaz + rightY * slax + upY * slay;
      const swAz = fwdZ * slaz + rightZ * slax + upZ * slay;
      const sCosA = sCosHalfAngle[si]!;
      const sSinA = sSinHalfAngle[si]!;

      let superCount = 0;
      if (hasAnyGeoms) {
        const sCosASq = sCosA * sCosA;
        const sFarM = radialDepth ? farM : farM / Math.max(1e-6, sMinRzArr[si]!);
        const sNearM = radialDepth ? nearM : nearM / Math.max(1e-6, sMaxRzArr[si]!);
        const absSwAx = Math.abs(swAx);
        const absSwAy = Math.abs(swAy);
        const absSwAz = Math.abs(swAz);
        if (hasStatic) {
          superCount = collectBvhGeomsIntoSuperBuf(
            runtime.staticBvh,
            runtime,
            camera.mjBodyId,
            camOxJ,
            camOyJ,
            camOzJ,
            fwdX,
            fwdY,
            fwdZ,
            absFwdX,
            absFwdY,
            absFwdZ,
            swAx,
            swAy,
            swAz,
            absSwAx,
            absSwAy,
            absSwAz,
            sCosA,
            sSinA,
            sCosASq,
            radialDepth,
            nearM,
            farM,
            sNearM,
            sFarM,
            superCount,
            isBodyActive,
          );
        }
        if (hasDynamic) {
          superCount = collectBvhGeomsIntoSuperBuf(
            runtime.dynamicBvh,
            runtime,
            camera.mjBodyId,
            camOxJ,
            camOyJ,
            camOzJ,
            fwdX,
            fwdY,
            fwdZ,
            absFwdX,
            absFwdY,
            absFwdZ,
            swAx,
            swAy,
            swAz,
            absSwAx,
            absSwAy,
            absSwAz,
            sCosA,
            sSinA,
            sCosASq,
            radialDepth,
            nearM,
            farM,
            sNearM,
            sFarM,
            superCount,
            isBodyActive,
          );
        }
      }

      const superCanHitGround =
        groundEnabled &&
        groundDzNumer !== 0 &&
        !(
          sCosA >= 0 &&
          ((groundDzNumer < 0 && swAz > sSinA + 1e-7) ||
            (groundDzNumer > 0 && swAz < -sSinA - 1e-7))
        );

      // Whole 32x32 super-tile pure sky fast fill (zero ray reads, zero math!)
      if (superCount === 0 && !superCanHitGround) {
        fillPureSkyRect(
          width,
          sx0,
          sy0,
          sx1,
          sy1,
          isDepth,
          isRgb,
          farMm,
          bgGray,
          validMask,
          vignetteGain,
          outDepth,
          outBytes,
        );
        continue;
      }

      // Process the <= 16 child 8x8 tiles inside this super-tile
      for (let ty = ty0; ty < ty1; ty += 1) {
        const y0 = ty * tileSize;
        const y1 = Math.min(height, y0 + tileSize);
        const tileRow = ty * tileCols;
        for (let tx = tx0; tx < tx1; tx += 1) {
          const x0 = tx * tileSize;
          const x1 = Math.min(width, x0 + tileSize);
          const ti = tileRow + tx;

          if (validCounts[ti] === 0) {
            fillInvalidRect(width, x0, y0, x1, y1, isDepth, isRgb, farMm, outDepth, outBytes);
            continue;
          }

          const lax = axisX[ti]!;
          const lay = axisY[ti]!;
          const laz = axisZ[ti]!;
          const wAz = fwdZ * laz + rightZ * lax + upZ * lay;
          const cosA = cosHalfAngle[ti]!;
          const sinA = sinHalfAngle[ti]!;
          const tileCanHitGround =
            superCanHitGround &&
            !(
              cosA >= 0 &&
              ((groundDzNumer < 0 && wAz > sinA + 1e-7) ||
                (groundDzNumer > 0 && wAz < -sinA - 1e-7))
            );

          let gCount = 0;
          if (superCount > 0) {
            const wAx = fwdX * laz + rightX * lax + upX * lay;
            const wAy = fwdY * laz + rightY * lax + upY * lay;
            const farTileM = radialDepth ? farM : farM / Math.max(1e-6, tileMinRzArr[ti]!);
            const nearTileM = radialDepth ? nearM : nearM / Math.max(1e-6, tileMaxRzArr[ti]!);
            gCount = filterSuperGeomsForChildTile(
              pool,
              superCount,
              camOxJ,
              camOyJ,
              camOzJ,
              fwdX,
              fwdY,
              fwdZ,
              absFwdX,
              absFwdY,
              absFwdZ,
              wAx,
              wAy,
              wAz,
              Math.abs(wAx),
              Math.abs(wAy),
              Math.abs(wAz),
              cosA,
              sinA,
              cosA * cosA,
              radialDepth,
              nearM,
              farM,
              nearTileM,
              farTileM,
            );
          }

          if (gCount === 0) {
            if (!tileCanHitGround) {
              fillPureSkyRect(
                width,
                x0,
                y0,
                x1,
                y1,
                isDepth,
                isRgb,
                farMm,
                bgGray,
                validMask,
                vignetteGain,
                outDepth,
                outBytes,
              );
            } else if (isDepth) {
              renderEmptyGroundTileDepth(
                width,
                x0,
                y0,
                x1,
                y1,
                rayDirs,
                validMask,
                radialDepth,
                nearM,
                farM,
                farMm,
                groundDzNumer,
                fwdZ,
                rightZ,
                upZ,
                outDepth!,
              );
            } else {
              renderEmptyGroundTileColor(
                width,
                x0,
                y0,
                x1,
                y1,
                rayDirs,
                validMask,
                vignetteGain,
                radialDepth,
                nearM,
                farM,
                isRgb,
                bgGray,
                camOxJ,
                camOyJ,
                groundDzNumer,
                groundYMm,
                groundScale,
                hasTapes,
                tapes,
                groundTex,
                fwdX,
                fwdY,
                fwdZ,
                rightX,
                rightY,
                rightZ,
                upX,
                upY,
                upZ,
                outBytes!,
              );
            }
            continue;
          }

          renderNonEmptyTile(
            runtime,
            hasStatic,
            hasDynamic,
            camera.mjBodyId,
            width,
            x0,
            y0,
            x1,
            y1,
            gCount,
            rayDirs,
            validMask,
            vignetteGain,
            radialDepth,
            nearM,
            farM,
            farMm,
            isDepth,
            isRgb,
            bgGray,
            tileCanHitGround,
            camOxJ,
            camOyJ,
            camOzJ,
            groundDzNumer,
            groundYMm,
            groundScale,
            hasTapes,
            tapes,
            groundTex,
            fwdX,
            fwdY,
            fwdZ,
            rightX,
            rightY,
            rightZ,
            upX,
            upY,
            upZ,
            outDepth,
            outBytes,
            isBodyActive,
          );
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

    rebuildDynamicBvhIfDirty(sceneRuntime, geomXpos, geomXmat);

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
