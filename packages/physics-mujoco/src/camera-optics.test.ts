import { DEFAULT_SCENE_3D_PHYSICS } from '@mica-js/document/scene-3d';
import type { View3DCameraLens, View3DPlacement } from '@mica-js/sdk/view3d';
import { describe, expect, it } from 'vitest';
import {
  createCameraSceneRuntime,
  renderCameraFrame,
  scanRayArray,
  scanRayArrayDebug,
  type CompiledCameraGeom,
  type GroundCameraConfig,
  type LiveCameraEntry,
  type LiveRayArrayEntry,
} from './camera.js';
import { buildCameraRayTable } from './camera-optics.js';
import {
  GPU_RASTER_PIXEL_GEOM_THRESHOLD,
  setWebgl2ContextProviderForTest,
  shouldUseGpuCameraRasterizer,
} from './camera-gpu-webgl2.js';
import { createMujocoPhysicsEngine } from './engine.js';
import { compileSceneTapes, sampleGroundSurface, sampleSceneTapes } from './optical.js';
import { createCachedNormalSampler, createNormalSampler } from './sensor-noise.js';
import { readAttachmentWorldMicaM, rotateVecByXyzw } from './sensors.js';

const IDENTITY_QUAT = [0, 0, 0, 1] as const;
const IDENTITY_POSE = { positionMm: [0, 0, 0] as const, orientation: IDENTITY_QUAT };

function makePlacement(
  instanceId: string,
  overrides: Partial<View3DPlacement> = {},
): View3DPlacement {
  return {
    instanceId,
    pose: IDENTITY_POSE,
    mount: undefined,
    bodies: [],
    colliders: [],
    joints: [],
    actuators: [],
    connectors: [],
    contacts: [],
    snapSurfaces: [],
    sampleRays: [],
    imus: [],
    encoders: [],
    contactSensors: [],
    ...overrides,
  };
}

function makeCameraEntry(spec: {
  width: number;
  height: number;
  fovDeg: number;
  nearMm?: number;
  farMm?: number;
  format?: 'gray' | 'rgb' | 'depth';
  lens?: View3DCameraLens | undefined;
  seed?: number;
}): LiveCameraEntry {
  const seed = spec.seed ?? 42;
  return {
    mjBodyId: 0,
    pose: IDENTITY_POSE,
    width: spec.width,
    height: spec.height,
    fovDeg: spec.fovDeg,
    nearMm: spec.nearMm ?? 10,
    farMm: spec.farMm ?? 3000,
    format: spec.format ?? 'gray',
    rayTable: buildCameraRayTable({
      width: spec.width,
      height: spec.height,
      fovDeg: spec.fovDeg,
      ...(spec.lens === undefined ? {} : { lens: spec.lens }),
    }),
    noiseStd: spec.lens?.noiseStd ?? 0,
    seed,
    sampleNoise: createCachedNormalSampler(seed),
  };
}

/** Reference double-precision pinhole renderer matching the pre-refactor implementation. */
function referencePinholeRender(
  width: number,
  height: number,
  fovDeg: number,
  nearMm: number,
  farMm: number,
  format: 'gray' | 'rgb' | 'depth',
  geoms: readonly CompiledCameraGeom[],
  ground: GroundCameraConfig,
  bodyXpos: Float64Array,
  bodyXquat: Float64Array,
  geomXpos: Float64Array,
  geomXmat: Float64Array,
): Uint8Array | Float32Array {
  const nearM = nearMm / 1000;
  const farM = farMm / 1000;
  const camWorld = readAttachmentWorldMicaM(bodyXpos, bodyXquat, 0, IDENTITY_POSE);
  const fM = rotateVecByXyzw(camWorld.quat, [0, 0, 1]);
  const uM = rotateVecByXyzw(camWorld.quat, [0, 1, 0]);
  const rM = rotateVecByXyzw(camWorld.quat, [-1, 0, 0]);
  const oxJ = camWorld.posM[0];
  const oyJ = -camWorld.posM[2];
  const ozJ = camWorld.posM[1];
  const fJ = [fM[0], -fM[2], fM[1]] as const;
  const uJ = [uM[0], -uM[2], uM[1]] as const;
  const rJ = [rM[0], -rM[2], rM[1]] as const;
  const tanHalfY = Math.tan(((fovDeg * Math.PI) / 180) * 0.5);
  const tanHalfX = tanHalfY * (width / height);
  const SUN_INV = 1 / Math.hypot(0.35, 0.85, 0.4);
  const SUN = [0.35 * SUN_INV, 0.85 * SUN_INV, 0.4 * SUN_INV] as const;

  const outDepth = format === 'depth' ? new Float32Array(width * height) : undefined;
  const outByte =
    format === 'depth' ? undefined : new Uint8Array(width * height * (format === 'rgb' ? 3 : 1));

  for (let py = 0; py < height; py += 1) {
    const ny = 1 - ((py + 0.5) / height) * 2;
    const vy = ny * tanHalfY;
    for (let px = 0; px < width; px += 1) {
      const nx = ((px + 0.5) / width) * 2 - 1;
      const vx = nx * tanHalfX;
      const rawDx = fJ[0] + rJ[0] * vx + uJ[0] * vy;
      const rawDy = fJ[1] + rJ[1] * vx + uJ[1] * vy;
      const rawDz = fJ[2] + rJ[2] * vx + uJ[2] * vy;
      const dirLen = Math.hypot(rawDx, rawDy, rawDz);
      const dxJ = rawDx / dirLen;
      const dyJ = rawDy / dirLen;
      const dzJ = rawDz / dirLen;
      const tMin = nearM * dirLen;
      const tMax = farM * dirLen;

      let bestT = tMax;
      let hitGround = false;
      let hitGeom: CompiledCameraGeom | undefined;
      let hitN: readonly [number, number, number] = [0, 0, 0];
      let hitR: readonly number[] = [];

      if (ground.enabled && Math.abs(dzJ) > 1e-12) {
        const tg = (ground.yM - ozJ) / dzJ;
        if (tg > tMin && tg < bestT) {
          bestT = tg;
          hitGround = true;
        }
      }

      for (const meta of geoms) {
        const g3 = meta.mjGeomId * 3;
        const g9 = meta.mjGeomId * 9;
        const r00 = geomXmat[g9]!;
        const r01 = geomXmat[g9 + 1]!;
        const r02 = geomXmat[g9 + 2]!;
        const r10 = geomXmat[g9 + 3]!;
        const r11 = geomXmat[g9 + 4]!;
        const r12 = geomXmat[g9 + 5]!;
        const r20 = geomXmat[g9 + 6]!;
        const r21 = geomXmat[g9 + 7]!;
        const r22 = geomXmat[g9 + 8]!;
        const rx = geomXpos[g3]! - oxJ;
        const ry = geomXpos[g3 + 1]! - oyJ;
        const rz = geomXpos[g3 + 2]! - ozJ;
        const oxL = -r00 * rx - r10 * ry - r20 * rz;
        const oyL = -r01 * rx - r11 * ry - r21 * rz;
        const ozL = -r02 * rx - r12 * ry - r22 * rz;
        const dxL = r00 * dxJ + r10 * dyJ + r20 * dzJ;
        const dyL = r01 * dxJ + r11 * dyJ + r21 * dzJ;
        const dzL = r02 * dxJ + r12 * dyJ + r22 * dzJ;
        if (meta.shape.kind === 'sphere') {
          const b = oxL * dxL + oyL * dyL + ozL * dzL;
          const c = oxL * oxL + oyL * oyL + ozL * ozL - meta.shape.radiusM ** 2;
          const disc = b * b - c;
          if (disc >= 0) {
            const s = Math.sqrt(disc);
            let t = -b - s;
            if (t <= tMin) t = -b + s;
            if (t > tMin && t < bestT) {
              bestT = t;
              hitGround = false;
              hitGeom = meta;
              hitN = [
                (oxL + t * dxL) / meta.shape.radiusM,
                (oyL + t * dyL) / meta.shape.radiusM,
                (ozL + t * dzL) / meta.shape.radiusM,
              ];
              hitR = [r00, r01, r02, r10, r11, r12, r20, r21, r22];
            }
          }
        }
      }

      const idx = py * width + px;
      if (outDepth !== undefined) {
        outDepth[idx] = !hitGround && hitGeom === undefined ? farMm : (bestT / dirLen) * 1000;
        continue;
      }

      let outR = 20;
      let outG = 26;
      let outB = 36;
      if (hitGround) {
        const hitXM = oxJ + bestT * dxJ;
        const hitZM = -(oyJ + bestT * dyJ);
        const shade = 0.35 + 0.65 * Math.max(0, SUN[1]);
        const tape = ground.tapes
          ? sampleSceneTapes(ground.tapes, hitXM * 1000, ground.yM * 1000, hitZM * 1000)
          : undefined;
        const tex =
          tape ??
          (ground.texture
            ? sampleGroundSurface(
                ground.texture,
                hitXM * 1000,
                hitZM * 1000,
                [0.24, 0.24, 0.24],
                0.24,
              )
            : undefined);
        if (tex) {
          outR = Math.round(Math.min(255, Math.max(0, tex.color[0] * shade * 255)));
          outG = Math.round(Math.min(255, Math.max(0, tex.color[1] * shade * 255)));
          outB = Math.round(Math.min(255, Math.max(0, tex.color[2] * shade * 255)));
        }
      } else if (hitGeom !== undefined) {
        const nJx = hitR[0]! * hitN[0] + hitR[1]! * hitN[1] + hitR[2]! * hitN[2];
        const nJy = hitR[3]! * hitN[0] + hitR[4]! * hitN[1] + hitR[5]! * hitN[2];
        const nJz = hitR[6]! * hitN[0] + hitR[7]! * hitN[1] + hitR[8]! * hitN[2];
        const ndotl = Math.max(0, nJx * SUN[0] + nJz * SUN[1] - nJy * SUN[2]);
        const shade = 0.35 + 0.65 * ndotl;
        const base = hitGeom.sampler?.fallbackColor ?? [0.65, 0.65, 0.65];
        outR = Math.round(Math.min(255, Math.max(0, base[0] * shade * 255)));
        outG = Math.round(Math.min(255, Math.max(0, base[1] * shade * 255)));
        outB = Math.round(Math.min(255, Math.max(0, base[2] * shade * 255)));
      }
      if (format === 'rgb') {
        outByte![idx * 3] = outR;
        outByte![idx * 3 + 1] = outG;
        outByte![idx * 3 + 2] = outB;
      } else {
        outByte![idx] = Math.round(0.2126 * outR + 0.7152 * outG + 0.0722 * outB);
      }
    }
  }
  return outDepth ?? outByte!;
}

/** OpenCV Brown-Conrady forward projection from camera-local unit ray `[rx, ry, rz]` (+rx right, +ry up, +rz fwd). */
function projectBrownConradyOpenCv(
  rx: number,
  ry: number,
  rz: number,
  fx: number,
  cx: number,
  cy: number,
  k1: number,
  k2: number,
  k3: number,
  p1: number,
  p2: number,
): readonly [number, number] {
  const xu = rx / rz;
  const yu = -ry / rz;
  const x2 = xu * xu;
  const y2 = yu * yu;
  const r2 = x2 + y2;
  const radial = 1 + r2 * (k1 + r2 * (k2 + r2 * k3));
  const xd = xu * radial + 2 * p1 * xu * yu + p2 * (r2 + 2 * x2);
  const yd = yu * radial + p1 * (r2 + 2 * y2) + 2 * p2 * xu * yu;
  return [fx * xd + cx, fx * yd + cy];
}

/** OpenCV Kannala-Brandt fisheye forward projection from camera-local unit ray `[rx, ry, rz]`. */
function projectFisheyeOpenCv(
  rx: number,
  ry: number,
  rz: number,
  fx: number,
  cx: number,
  cy: number,
  k1: number,
  k2: number,
  k3: number,
  k4: number,
): readonly [number, number] {
  const r = Math.hypot(rx, -ry);
  const theta = Math.atan2(r, rz);
  const t2 = theta * theta;
  const thetaD = theta * (1 + t2 * (k1 + t2 * (k2 + t2 * (k3 + t2 * k4))));
  const scale = r > 1e-12 ? thetaD / r : 1;
  return [fx * scale * rx + cx, fx * scale * -ry + cy];
}

function makeBenchScene() {
  const texW = 256;
  const texH = 256;
  const texData = new Uint8Array(texW * texH * 4);
  for (let i = 0; i < texW * texH; i += 1) {
    texData[i * 4] = (i * 3) & 255;
    texData[i * 4 + 1] = (i * 5) & 255;
    texData[i * 4 + 2] = (i * 7) & 255;
    texData[i * 4 + 3] = 255;
  }
  const tapes = compileSceneTapes([
    {
      id: 't1',
      kind: 'tape',
      widthMm: 25,
      color: '#18181b',
      pointsMm: [
        [-200, 0, 100],
        [-200, 0, 1500],
        [200, 0, 2000],
      ],
    },
    {
      id: 't2',
      kind: 'tape',
      widthMm: 25,
      color: '#ef4444',
      pointsMm: [
        [200, 0, 100],
        [200, 0, 1500],
      ],
    },
  ]);
  const ground: GroundCameraConfig = {
    enabled: true,
    yM: 0,
    texture: {
      raster: { width: texW, height: texH, format: 'rgba', data: texData },
      sizeMm: [4000, 4000],
      repeat: true,
    },
    tapes,
  };

  const geomCount = 16;
  const geoms: CompiledCameraGeom[] = [];
  const geomXpos = new Float64Array(geomCount * 3);
  const geomXmat = new Float64Array(geomCount * 9);
  for (let i = 0; i < geomCount; i += 1) {
    const m9 = i * 9;
    geomXmat[m9] = 1;
    geomXmat[m9 + 4] = 1;
    geomXmat[m9 + 8] = 1;
    const inFront = i < 8;
    geomXpos[i * 3] = ((i % 4) - 1.5) * 0.35;
    geomXpos[i * 3 + 1] = inFront ? -(0.6 + (i % 4) * 0.4) : 1.5 + i * 0.5;
    geomXpos[i * 3 + 2] = 0.1;

    const kindIdx = i % 4;
    const shape =
      kindIdx === 0
        ? ({ kind: 'box', halfExtentsJ: [0.08, 0.08, 0.08] } as const)
        : kindIdx === 1
          ? ({ kind: 'sphere', radiusM: 0.08 } as const)
          : kindIdx === 2
            ? ({ kind: 'cylinder', radiusM: 0.06, halfLengthM: 0.1 } as const)
            : ({ kind: 'capsule', radiusM: 0.05, halfLengthM: 0.08 } as const);
    geoms.push({
      mjGeomId: i,
      mjBodyId: i + 1,
      shape,
      boundRadiusM: 0.15,
      centerOffsetJ: [0, 0, 0],
      sampler: {
        isZAligned: false,
        map: undefined,
        sizeMm: undefined,
        fallbackColor: [0.8, 0.2, 0.2],
        fallbackReflectance: 0.5,
      },
    });
  }
  const bodyXpos = new Float64Array([0, 0, 0.18]);
  const bodyXquat = new Float64Array([1, 0, 0, 0]);
  return { ground, geoms, geomXpos, geomXmat, bodyXpos, bodyXquat };
}

describe('Camera optical distortion models & Ray LUT optimization', () => {
  it('matches the reference pinhole output pixel-for-pixel when lens is omitted or all-zero brown-conrady', () => {
    const texData = new Uint8Array(32 * 32 * 4);
    for (let i = 0; i < 32 * 32; i += 1) {
      texData[i * 4] = (i * 11) & 255;
      texData[i * 4 + 1] = (i * 17) & 255;
      texData[i * 4 + 2] = (i * 23) & 255;
      texData[i * 4 + 3] = 255;
    }
    const ground: GroundCameraConfig = {
      enabled: true,
      yM: 0,
      texture: {
        raster: { width: 32, height: 32, format: 'rgba', data: texData },
        sizeMm: [2000, 2000],
        repeat: true,
      },
      tapes: compileSceneTapes([
        {
          id: 't',
          kind: 'tape',
          widthMm: 30,
          color: '#111827',
          pointsMm: [
            [-100, 0, 200],
            [100, 0, 900],
          ],
        },
      ]),
    };
    const geoms: CompiledCameraGeom[] = [
      {
        mjGeomId: 0,
        mjBodyId: 1,
        shape: { kind: 'sphere', radiusM: 0.08 },
        boundRadiusM: 0.08,
        centerOffsetJ: [0, 0, 0],
        sampler: {
          isZAligned: false,
          map: undefined,
          sizeMm: undefined,
          fallbackColor: [0.9, 0.25, 0.15],
          fallbackReflectance: 0.5,
        },
      },
    ];
    const bodyXpos = new Float64Array([0, 0, 0.15]);
    const bodyXquat = new Float64Array([1, 0, 0, 0]);
    const geomXpos = new Float64Array([0.1, -0.5, 0.12]);
    const geomXmat = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);

    for (const format of ['gray', 'rgb', 'depth'] as const) {
      const ref = referencePinholeRender(
        64,
        48,
        75,
        10,
        2000,
        format,
        geoms,
        ground,
        bodyXpos,
        bodyXquat,
        geomXpos,
        geomXmat,
      );
      for (const lens of [
        undefined,
        { model: 'pinhole' as const },
        { model: 'brown-conrady' as const, k1: 0, k2: 0, k3: 0, p1: 0, p2: 0 },
      ]) {
        const cam = makeCameraEntry({
          width: 64,
          height: 48,
          fovDeg: 75,
          nearMm: 10,
          farMm: 2000,
          format,
          lens,
        });
        const frame = renderCameraFrame(
          cam,
          geoms,
          ground,
          bodyXpos,
          bodyXquat,
          geomXpos,
          geomXmat,
        );
        expect(frame.data).toEqual(ref);
      }
    }
  });

  it('inverts OpenCV Brown-Conrady and Kannala-Brandt Fisheye with < 1e-4 px LUT error and < 0.5 px rendered feature error', () => {
    const width = 188;
    const height = 120;

    // 1) Brown-Conrady LUT & rendered sphere centroid accuracy
    const bcLens: View3DCameraLens = {
      model: 'brown-conrady',
      fovAxis: 'horizontal',
      k1: -0.28,
      k2: 0.09,
      k3: -0.015,
      p1: 0.0025,
      p2: -0.003,
      principalOffset: [0.04, -0.03],
    };
    const bcFovDeg = 95;
    const bcTable = buildCameraRayTable({ width, height, fovDeg: bcFovDeg, lens: bcLens });
    const bcFocal = (width * 0.5) / Math.tan((bcFovDeg * Math.PI) / 360);
    const bcCx = width * (0.5 + bcLens.principalOffset![0]);
    const bcCy = height * (0.5 + bcLens.principalOffset![1]);

    let maxBcLutErr = 0;
    for (let py = 0; py < height; py += 6) {
      for (let px = 0; px < width; px += 6) {
        const idx = py * width + px;
        if (bcTable.validMask !== undefined && bcTable.validMask[idx] === 0) continue;
        const [uPx, vPx] = projectBrownConradyOpenCv(
          bcTable.rayDirs[idx * 3]!,
          bcTable.rayDirs[idx * 3 + 1]!,
          bcTable.rayDirs[idx * 3 + 2]!,
          bcFocal,
          bcCx,
          bcCy,
          bcLens.k1!,
          bcLens.k2!,
          bcLens.k3!,
          bcLens.p1!,
          bcLens.p2!,
        );
        maxBcLutErr = Math.max(maxBcLutErr, Math.hypot(uPx - (px + 0.5), vPx - (py + 0.5)));
      }
    }
    expect(maxBcLutErr).toBeLessThan(1e-4);

    // 2) Fisheye 170 deg LUT accuracy
    const feLens: View3DCameraLens = {
      model: 'fisheye',
      fovAxis: 'diagonal',
      k1: -0.04,
      k2: 0.008,
      k3: -0.001,
      k4: 0.0001,
      principalOffset: [-0.02, 0.025],
    };
    const feFovDeg = 170;
    const feAlpha = (feFovDeg * Math.PI) / 360;
    const feS =
      feAlpha *
      (1 +
        feAlpha ** 2 *
          (feLens.k1! +
            feAlpha ** 2 * (feLens.k2! + feAlpha ** 2 * (feLens.k3! + feAlpha ** 2 * feLens.k4!))));
    const feFocal = (Math.hypot(width, height) * 0.5) / feS;
    const feCx = width * (0.5 + feLens.principalOffset![0]);
    const feCy = height * (0.5 + feLens.principalOffset![1]);
    const feTable = buildCameraRayTable({ width, height, fovDeg: feFovDeg, lens: feLens });

    let maxFeLutErr = 0;
    for (let py = 0; py < height; py += 5) {
      for (let px = 0; px < width; px += 5) {
        const idx = py * width + px;
        if (feTable.validMask !== undefined && feTable.validMask[idx] === 0) continue;
        const [uPx, vPx] = projectFisheyeOpenCv(
          feTable.rayDirs[idx * 3]!,
          feTable.rayDirs[idx * 3 + 1]!,
          feTable.rayDirs[idx * 3 + 2]!,
          feFocal,
          feCx,
          feCy,
          feLens.k1!,
          feLens.k2!,
          feLens.k3!,
          feLens.k4!,
        );
        maxFeLutErr = Math.max(maxFeLutErr, Math.hypot(uPx - (px + 0.5), vPx - (py + 0.5)));
      }
    }
    expect(maxFeLutErr).toBeLessThan(1e-4);

    // 3) Rendered 3D grid target centroid reprojection error < 0.5 px for both models
    const targetsMica: readonly [number, number, number][] = [
      [0, 0, 1.0],
      [-0.45, 0.22, 1.0],
      [0.45, -0.18, 1.0],
      [0.7, 0.35, 1.0],
    ];
    const groundOff: GroundCameraConfig = { enabled: false, yM: 0 };
    const bodyXpos = new Float64Array([0, 0, 0]);
    const bodyXquat = new Float64Array([1, 0, 0, 0]);

    for (const [label, fovDeg, lens, projector] of [
      [
        'brown-conrady',
        bcFovDeg,
        bcLens,
        (x: number, y: number, z: number) =>
          projectBrownConradyOpenCv(
            -x,
            y,
            z,
            bcFocal,
            bcCx,
            bcCy,
            bcLens.k1!,
            bcLens.k2!,
            bcLens.k3!,
            bcLens.p1!,
            bcLens.p2!,
          ),
      ],
      [
        'fisheye',
        feFovDeg,
        feLens,
        (x: number, y: number, z: number) =>
          projectFisheyeOpenCv(
            -x,
            y,
            z,
            feFocal,
            feCx,
            feCy,
            feLens.k1!,
            feLens.k2!,
            feLens.k3!,
            feLens.k4!,
          ),
      ],
    ] as const) {
      const cam = makeCameraEntry({ width, height, fovDeg, format: 'rgb', lens });
      for (const [mx, my, mz] of targetsMica) {
        // Mica camera frame: +Z fwd, +Y up, -X image right -> image +X is -mx
        const geom: CompiledCameraGeom = {
          mjGeomId: 0,
          mjBodyId: 1,
          shape: { kind: 'sphere', radiusM: 0.045 },
          boundRadiusM: 0.045,
          centerOffsetJ: [0, 0, 0],
          sampler: {
            isZAligned: false,
            map: undefined,
            sizeMm: undefined,
            fallbackColor: [1, 1, 1],
            fallbackReflectance: 1,
          },
        };
        // Mica -> MuJoCo point: [mx, -mz, my]
        const geomXpos = new Float64Array([mx, -mz, my]);
        const geomXmat = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
        const frame = renderCameraFrame(
          cam,
          [geom],
          groundOff,
          bodyXpos,
          bodyXquat,
          geomXpos,
          geomXmat,
        );
        const rgb = frame.data as Uint8Array;

        let sumX = 0;
        let sumY = 0;
        let count = 0;
        for (let py = 0; py < height; py += 1) {
          for (let px = 0; px < width; px += 1) {
            const r = rgb[(py * width + px) * 3]!;
            if (r > 60) {
              sumX += px + 0.5;
              sumY += py + 0.5;
              count += 1;
            }
          }
        }
        expect(
          count,
          `${label} target [${mx},${my},${mz}] should render visible pixels`,
        ).toBeGreaterThan(2);
        const cxMeas = sumX / count;
        const cyMeas = sumY / count;
        const len = Math.hypot(mx, my, mz);
        const [cxExp, cyExp] = projector(mx / len, my / len, mz / len);
        const errPx = Math.hypot(cxMeas - cxExp, cyMeas - cyExp);
        expect(errPx, `${label} reprojection error`).toBeLessThan(0.5);
      }
    }
  });

  it('guards against non-monotone foldback, masks circularMask, applies radial depth/vignette/noise deterministically, and never falsely culls wide targets', async () => {
    // 1) Strong negative k1 foldback protection: corners should be masked invalid (0 / farMm) instead of folding back
    const foldCamRgb = makeCameraEntry({
      width: 64,
      height: 64,
      fovDeg: 130,
      farMm: 2000,
      format: 'rgb',
      lens: { model: 'brown-conrady', k1: -0.6 },
    });
    const foldCamDepth = makeCameraEntry({
      width: 64,
      height: 64,
      fovDeg: 130,
      farMm: 2000,
      format: 'depth',
      lens: { model: 'brown-conrady', k1: -0.6 },
    });
    expect(foldCamRgb.rayTable.validMask).toBeDefined();
    expect(foldCamRgb.rayTable.validMask![0]).toBe(0);
    expect(foldCamRgb.rayTable.validMask![32 * 64 + 32]).toBe(1);

    const bigBackdrop: CompiledCameraGeom = {
      mjGeomId: 0,
      mjBodyId: 1,
      shape: { kind: 'box', halfExtentsJ: [5, 0.1, 5] },
      boundRadiusM: Math.hypot(5, 0.1, 5),
      centerOffsetJ: [0, 0, 0],
      sampler: {
        isZAligned: false,
        map: undefined,
        sizeMm: undefined,
        fallbackColor: [0.9, 0.9, 0.9],
        fallbackReflectance: 0.9,
      },
    };
    const bodyXpos = new Float64Array([0, 0, 0]);
    const bodyXquat = new Float64Array([1, 0, 0, 0]);
    const gXpos = new Float64Array([0, -1, 0]);
    const gXmat = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    const groundOff: GroundCameraConfig = { enabled: false, yM: 0 };

    const foldRgb = renderCameraFrame(
      foldCamRgb,
      [bigBackdrop],
      groundOff,
      bodyXpos,
      bodyXquat,
      gXpos,
      gXmat,
    );
    const foldDepth = renderCameraFrame(
      foldCamDepth,
      [bigBackdrop],
      groundOff,
      bodyXpos,
      bodyXquat,
      gXpos,
      gXmat,
    );
    expect(foldRgb.data[0]).toBe(0);
    expect(foldRgb.data[1]).toBe(0);
    expect(foldRgb.data[2]).toBe(0);
    expect(foldDepth.data[0]).toBe(2000);
    expect(foldDepth.data[32 * 64 + 32]!).toBeCloseTo(900, 0);

    // 2) 210 deg fisheye with circularMask, radial depth, and lateral object visibility (theta > 90 deg)
    const ultraFe = makeCameraEntry({
      width: 80,
      height: 80,
      fovDeg: 210,
      farMm: 2000,
      format: 'depth',
      lens: {
        model: 'fisheye',
        fovAxis: 'horizontal',
        circularMask: true,
        vignette: 0.5,
        noiseStd: 5,
      },
    });
    expect(ultraFe.rayTable.radialDepth).toBe(true);
    expect(ultraFe.rayTable.minRz).toBeLessThan(0);
    // Corner pixel is outside inscribed circle -> validMask=0 -> depth=farMm
    expect(ultraFe.rayTable.validMask![0]).toBe(0);
    // Place a sphere slightly behind the camera plane (Mica z = -0.05m, x = -0.5m, y = 0) within 210 deg FOV
    const sideSphere: CompiledCameraGeom = {
      mjGeomId: 0,
      mjBodyId: 1,
      shape: { kind: 'sphere', radiusM: 0.12 },
      boundRadiusM: 0.12,
      centerOffsetJ: [0, 0, 0],
      sampler: undefined,
    };
    const sideDepth = renderCameraFrame(
      ultraFe,
      [sideSphere],
      groundOff,
      bodyXpos,
      bodyXquat,
      new Float64Array([-0.5, 0.05, 0]),
      gXmat,
    );
    expect(sideDepth.data[0]).toBe(2000);
    let minDepth = Infinity;
    for (let i = 0; i < sideDepth.data.length; i += 1) {
      const d = sideDepth.data[i]!;
      expect(Number.isFinite(d)).toBe(true);
      if (d < minDepth) minDepth = d;
    }
    // Distance from origin to (-0.5, 0, -0.05) minus radius 0.12 ~= 0.382m -> ~382mm
    expect(minDepth).toBeCloseTo(382.5, -1);

    // 3) Vignette darkening & deterministic noise + world.reset reproducibility
    const engine = createMujocoPhysicsEngine();
    const placements = new Map([
      [
        'wall',
        makePlacement('wall', {
          pose: { positionMm: [0, 100, 600], orientation: IDENTITY_QUAT },
          bodies: [{ id: 'b', kind: 'fixed', pose: IDENTITY_POSE }],
          colliders: [
            {
              id: 'box',
              body: 'b',
              pose: IDENTITY_POSE,
              shape: { type: 'box', halfExtentsMm: [800, 400, 50] },
              surface: { color: '#cccccc' },
            },
          ],
        }),
      ],
      [
        'bot',
        makePlacement('bot', {
          pose: { positionMm: [0, 100, 0], orientation: IDENTITY_QUAT },
          bodies: [{ id: 'base', kind: 'fixed', pose: IDENTITY_POSE }],
          cameras: [
            {
              id: 'clean',
              body: 'base',
              pose: IDENTITY_POSE,
              width: 64,
              height: 48,
              fovDeg: 90,
              format: 'gray',
              lens: { model: 'brown-conrady', k1: -0.15 },
            },
            {
              id: 'vigClean',
              body: 'base',
              pose: IDENTITY_POSE,
              width: 64,
              height: 48,
              fovDeg: 90,
              format: 'gray',
              lens: { model: 'brown-conrady', k1: -0.15, vignette: 0.7, circularMask: true },
            },
            {
              id: 'vigNoise',
              body: 'base',
              pose: IDENTITY_POSE,
              width: 64,
              height: 48,
              fovDeg: 90,
              format: 'gray',
              lens: {
                model: 'brown-conrady',
                k1: -0.15,
                vignette: 0.7,
                noiseStd: 4,
                circularMask: true,
              },
            },
          ],
        }),
      ],
    ]);

    const worldA = await engine.compile({
      document: {
        version: 2,
        dependencies: {},
        instances: [
          {
            id: 'wall',
            device: 'test:w',
            pose: { positionMm: [0, 100, 600], orientation: IDENTITY_QUAT },
          },
          {
            id: 'bot',
            device: 'test:b',
            pose: { positionMm: [0, 100, 0], orientation: IDENTITY_QUAT },
          },
        ],
        mounts: [],
        connections: [],
      },
      config: {
        ...DEFAULT_SCENE_3D_PHYSICS,
        ground: { ...DEFAULT_SCENE_3D_PHYSICS.ground, enabled: false },
      },
      placements,
      simulationSeed: 12345,
    });
    const worldB = await engine.compile({
      document: {
        version: 2,
        dependencies: {},
        instances: [
          {
            id: 'wall',
            device: 'test:w',
            pose: { positionMm: [0, 100, 600], orientation: IDENTITY_QUAT },
          },
          {
            id: 'bot',
            device: 'test:b',
            pose: { positionMm: [0, 100, 0], orientation: IDENTITY_QUAT },
          },
        ],
        mounts: [],
        connections: [],
      },
      config: {
        ...DEFAULT_SCENE_3D_PHYSICS,
        ground: { ...DEFAULT_SCENE_3D_PHYSICS.ground, enabled: false },
      },
      placements,
      simulationSeed: 99999,
    });
    try {
      const c = worldA.readCamera!('bot', 'clean').data as Uint8Array;
      const vc = worldA.readCamera!('bot', 'vigClean').data as Uint8Array;
      const vn1 = worldA.readCamera!('bot', 'vigNoise').data as Uint8Array;
      const vn2 = worldA.readCamera!('bot', 'vigNoise').data as Uint8Array;
      const vnOtherSeed = worldB.readCamera!('bot', 'vigNoise').data as Uint8Array;

      // Masked corner remains exact 0 even with noiseStd > 0
      expect(vn1[0]).toBe(0);
      // Consecutive reads advance PRNG, reset restores exact initial noise stream
      expect(vn1).not.toEqual(vn2);
      expect(vn1).not.toEqual(vnOtherSeed);
      worldA.reset();
      const vnReset = worldA.readCamera!('bot', 'vigNoise').data as Uint8Array;
      expect(vnReset).toEqual(vn1);

      // Vignette makes outer valid pixels dimmer than center relative to clean camera
      const centerIdx = 24 * 64 + 32;
      const edgeIdx = 24 * 64 + 12;
      expect(c[centerIdx]!).toBeGreaterThan(50);
      expect(c[edgeIdx]!).toBeGreaterThan(50);
      expect(vc[edgeIdx]! / c[edgeIdx]!).toBeLessThan(vc[centerIdx]! / c[centerIdx]!);
    } finally {
      worldA.dispose();
      worldB.dispose();
    }
  });

  it('keeps 188x120 distorted render time well below pre-optimization baseline', () => {
    const { ground, geoms, geomXpos, geomXmat, bodyXpos, bodyXquat } = makeBenchScene();
    // Same-workload sphere subset so referencePinholeRender & renderCameraFrame do identical geometry types
    const sphereGeoms = geoms.map((g) => ({
      ...g,
      shape: { kind: 'sphere' as const, radiusM: 0.08 },
    }));

    const measureRef = (format: 'gray' | 'rgb') => {
      for (let i = 0; i < 4; i += 1) {
        referencePinholeRender(
          188,
          120,
          90,
          10,
          3000,
          format,
          sphereGeoms,
          ground,
          bodyXpos,
          bodyXquat,
          geomXpos,
          geomXmat,
        );
      }
      const iters = 15;
      const t0 = performance.now();
      for (let i = 0; i < iters; i += 1) {
        referencePinholeRender(
          188,
          120,
          90,
          10,
          3000,
          format,
          sphereGeoms,
          ground,
          bodyXpos,
          bodyXquat,
          geomXpos,
          geomXmat,
        );
      }
      return (performance.now() - t0) / iters;
    };

    const measureOpt = (cam: LiveCameraEntry, targetGeoms: readonly CompiledCameraGeom[]) => {
      for (let i = 0; i < 4; i += 1) {
        renderCameraFrame(cam, targetGeoms, ground, bodyXpos, bodyXquat, geomXpos, geomXmat);
      }
      const iters = 15;
      const t0 = performance.now();
      for (let i = 0; i < iters; i += 1) {
        renderCameraFrame(cam, targetGeoms, ground, bodyXpos, bodyXquat, geomXpos, geomXmat);
      }
      return (performance.now() - t0) / iters;
    };

    const feCleanCam = makeCameraEntry({
      width: 188,
      height: 120,
      fovDeg: 140,
      format: 'gray',
      lens: {
        model: 'fisheye',
        fovAxis: 'diagonal',
        k1: -0.04,
        k2: 0.008,
      },
    });
    const feCam = makeCameraEntry({
      width: 188,
      height: 120,
      fovDeg: 140,
      format: 'gray',
      lens: {
        model: 'fisheye',
        fovAxis: 'diagonal',
        k1: -0.04,
        k2: 0.008,
        vignette: 0.3,
        noiseStd: 2,
      },
    });
    const rgbCam = makeCameraEntry({
      width: 188,
      height: 120,
      fovDeg: 120,
      format: 'rgb',
      lens: {
        model: 'brown-conrady',
        fovAxis: 'diagonal',
        k1: -0.25,
        k2: 0.06,
        p1: 0.001,
        vignette: 0.2,
      },
    });

    const refGrayMs = measureRef('gray');
    const optFeGrayMs = measureOpt(feCleanCam, sphereGeoms);
    const refRgbMs = measureRef('rgb');
    const optBcRgbMs = measureOpt(rgbCam, sphereGeoms);

    console.log(
      `BENCHMARK 188x120 same-workload: ref-gray=${refGrayMs.toFixed(3)}ms vs opt-fisheye-gray=${optFeGrayMs.toFixed(3)}ms; ref-rgb=${refRgbMs.toFixed(3)}ms vs opt-bc-rgb=${optBcRgbMs.toFixed(3)}ms`,
    );
    expect(optFeGrayMs).toBeLessThan(refGrayMs);
    expect(optBcRgbMs).toBeLessThan(refRgbMs);

    const feNoisyMs = measureOpt(feCam, geoms);
    console.log(
      `OPTIMIZED mixed-geoms fisheye-gray-vignette-noise: ${feNoisyMs.toFixed(3)} ms/frame`,
    );
    expect(feNoisyMs).toBeLessThan(50);
  }, 20_000);

  it('caches CompiledCameraRayTable by (width, height, fovDeg, lens) and exposes SoA Float32Array rays', () => {
    const specA = {
      width: 64,
      height: 48,
      fovDeg: 90,
      lens: { model: 'brown-conrady' as const, k1: -0.2, vignette: 0.25 },
    };
    const t1 = buildCameraRayTable(specA);
    const t2 = buildCameraRayTable({
      width: 64,
      height: 48,
      fovDeg: 90,
      lens: { model: 'brown-conrady', fovAxis: 'vertical', k1: -0.2, k2: 0, vignette: 0.25 },
    });
    const t3 = buildCameraRayTable({
      width: 64,
      height: 48,
      fovDeg: 95,
      lens: { model: 'brown-conrady', k1: -0.2, vignette: 0.25 },
    });

    expect(t2).toBe(t1);
    expect(t3).not.toBe(t1);
    expect(t1.rayX).toBeInstanceOf(Float32Array);
    expect(t1.rayY).toBeInstanceOf(Float32Array);
    expect(t1.rayZ).toBeInstanceOf(Float32Array);
    expect(t1.rayX.length).toBe(64 * 48);
    expect(t1.tiles.tileCols).toBe(8);
    expect(t1.tiles.tileRows).toBe(6);
  });

  it('matches linear reference across distorted Brown-Conrady & Kannala-Brandt lenses, dynamic moved bodies, 2D tape grid, and depth/gray/rgb formats', () => {
    // Brute-force linear reference using rayTable.rayDirs and linear tape segment scan (no BVH, no tile culling, no 2D grid)
    function referenceLinearCamera(
      cam: LiveCameraEntry,
      geoms: readonly CompiledCameraGeom[],
      ground: GroundCameraConfig,
      bodyXpos: Float64Array,
      bodyXquat: Float64Array,
      geomXpos: Float64Array,
      geomXmat: Float64Array,
    ): Uint8Array | Float32Array {
      const { width, height, nearMm, farMm, format, rayTable } = cam;
      const nearM = nearMm / 1000;
      const farM = farMm / 1000;
      const camWorld = readAttachmentWorldMicaM(bodyXpos, bodyXquat, cam.mjBodyId, cam.pose);
      const fM = rotateVecByXyzw(camWorld.quat, [0, 0, 1]);
      const uM = rotateVecByXyzw(camWorld.quat, [0, 1, 0]);
      const rM = rotateVecByXyzw(camWorld.quat, [-1, 0, 0]);
      const oxJ = camWorld.posM[0];
      const oyJ = -camWorld.posM[2];
      const ozJ = camWorld.posM[1];
      const fJ = [fM[0], -fM[2], fM[1]] as const;
      const uJ = [uM[0], -uM[2], uM[1]] as const;
      const rJ = [rM[0], -rM[2], rM[1]] as const;

      const pixelCount = width * height;
      const outDepth = format === 'depth' ? new Float32Array(pixelCount) : undefined;
      const outBytes =
        format === 'depth' ? undefined : new Uint8Array(pixelCount * (format === 'rgb' ? 3 : 1));
      const SUN_INV = 1 / Math.hypot(0.35, 0.85, 0.4);
      const SUN = [0.35 * SUN_INV, 0.85 * SUN_INV, 0.4 * SUN_INV] as const;

      const linearTapeHit = (xMm: number, yMm: number, zMm: number) => {
        if (!ground.tapes) return undefined;
        for (let ti = ground.tapes.length - 1; ti >= 0; ti -= 1) {
          const tape = ground.tapes[ti]!;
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
            if ((xMm - cx) ** 2 + (zMm - cz) ** 2 <= maxDistSq) return tape.color;
          }
        }
        return undefined;
      };

      for (let idx = 0; idx < pixelCount; idx += 1) {
        if (rayTable.validMask !== undefined && rayTable.validMask[idx] === 0) {
          if (outDepth !== undefined) outDepth[idx] = farMm;
          continue;
        }
        const rx = rayTable.rayDirs[idx * 3]!;
        const ry = rayTable.rayDirs[idx * 3 + 1]!;
        const rz = rayTable.rayDirs[idx * 3 + 2]!;
        const dxJ = fJ[0] * rz + rJ[0] * rx + uJ[0] * ry;
        const dyJ = fJ[1] * rz + rJ[1] * rx + uJ[1] * ry;
        const dzJ = fJ[2] * rz + rJ[2] * rx + uJ[2] * ry;
        const tMin = rayTable.radialDepth ? nearM : nearM / rz;
        let bestT = rayTable.radialDepth ? farM : farM / rz;
        let hitGround = false;
        let hitGeom: CompiledCameraGeom | undefined;
        let hitN: readonly [number, number, number] = [0, 0, 0];
        let hitR: readonly number[] = [];

        if (ground.enabled && Math.abs(dzJ) > 1e-12) {
          const tg = (ground.yM - ozJ) / dzJ;
          if (tg > tMin && tg < bestT) {
            bestT = tg;
            hitGround = true;
          }
        }

        for (const meta of geoms) {
          if (meta.mjBodyId === cam.mjBodyId) continue;
          const g3 = meta.mjGeomId * 3;
          const g9 = meta.mjGeomId * 9;
          const r00 = geomXmat[g9]!;
          const r01 = geomXmat[g9 + 1]!;
          const r02 = geomXmat[g9 + 2]!;
          const r10 = geomXmat[g9 + 3]!;
          const r11 = geomXmat[g9 + 4]!;
          const r12 = geomXmat[g9 + 5]!;
          const r20 = geomXmat[g9 + 6]!;
          const r21 = geomXmat[g9 + 7]!;
          const r22 = geomXmat[g9 + 8]!;
          const grx = geomXpos[g3]! - oxJ;
          const gry = geomXpos[g3 + 1]! - oyJ;
          const grz = geomXpos[g3 + 2]! - ozJ;
          const oxL = -r00 * grx - r10 * gry - r20 * grz;
          const oyL = -r01 * grx - r11 * gry - r21 * grz;
          const ozL = -r02 * grx - r12 * gry - r22 * grz;
          const dxL = r00 * dxJ + r10 * dyJ + r20 * dzJ;
          const dyL = r01 * dxJ + r11 * dyJ + r21 * dzJ;
          const dzL = r02 * dxJ + r12 * dyJ + r22 * dzJ;
          if (meta.shape.kind === 'sphere') {
            const b = oxL * dxL + oyL * dyL + ozL * dzL;
            const c = oxL * oxL + oyL * oyL + ozL * ozL - meta.shape.radiusM ** 2;
            const disc = b * b - c;
            if (disc >= 0) {
              const s = Math.sqrt(disc);
              let t = -b - s;
              if (t <= tMin) t = -b + s;
              if (t > tMin && t < bestT) {
                bestT = t;
                hitGround = false;
                hitGeom = meta;
                hitN = [
                  (oxL + t * dxL) / meta.shape.radiusM,
                  (oyL + t * dyL) / meta.shape.radiusM,
                  (ozL + t * dzL) / meta.shape.radiusM,
                ];
                hitR = [r00, r01, r02, r10, r11, r12, r20, r21, r22];
              }
            }
          } else if (meta.shape.kind === 'box') {
            const [hx, hy, hz] = meta.shape.halfExtentsJ;
            let enter = tMin;
            let exit = bestT;
            let hnx = 0;
            let hny = 0;
            let hnz = 0;
            let ok = true;
            const slabs: readonly [number, number, number, number][] = [
              [oxL, dxL, hx, 0],
              [oyL, dyL, hy, 1],
              [ozL, dzL, hz, 2],
            ];
            for (const [o, d, h, ax] of slabs) {
              if (Math.abs(d) < 1e-12) {
                if (o < -h || o > h) {
                  ok = false;
                  break;
                }
              } else {
                const inv = 1 / d;
                let t1 = (-h - o) * inv;
                let t2 = (h - o) * inv;
                let sgn = -1;
                if (t1 > t2) {
                  const tmp = t1;
                  t1 = t2;
                  t2 = tmp;
                  sgn = 1;
                }
                if (t1 > enter) {
                  enter = t1;
                  hnx = ax === 0 ? sgn : 0;
                  hny = ax === 1 ? sgn : 0;
                  hnz = ax === 2 ? sgn : 0;
                }
                if (t2 < exit) exit = t2;
                if (enter > exit) {
                  ok = false;
                  break;
                }
              }
            }
            if (ok && enter > tMin && enter < bestT) {
              bestT = enter;
              hitGround = false;
              hitGeom = meta;
              hitN = [hnx, hny, hnz];
              hitR = [r00, r01, r02, r10, r11, r12, r20, r21, r22];
            }
          }
        }

        if (outDepth !== undefined) {
          outDepth[idx] =
            !hitGround && hitGeom === undefined
              ? farMm
              : rayTable.radialDepth
                ? bestT * 1000
                : bestT * rz * 1000;
          continue;
        }

        let outR = 20;
        let outG = 26;
        let outB = 36;
        if (hitGround) {
          const hitXM = oxJ + bestT * dxJ;
          const hitZM = -(oyJ + bestT * dyJ);
          const shade = 0.35 + 0.65 * Math.max(0, SUN[1]);
          const tapeCol = linearTapeHit(hitXM * 1000, ground.yM * 1000, hitZM * 1000);
          if (tapeCol !== undefined) {
            outR = Math.min(255, Math.max(0, Math.round(tapeCol[0] * shade * 255)));
            outG = Math.min(255, Math.max(0, Math.round(tapeCol[1] * shade * 255)));
            outB = Math.min(255, Math.max(0, Math.round(tapeCol[2] * shade * 255)));
          } else {
            const cx = Math.floor(hitXM * 5);
            const cz = Math.floor(hitZM * 5);
            const v = Math.min(255, Math.round((((cx + cz) & 1) === 0 ? 0.28 : 0.2) * shade * 255));
            outR = v;
            outG = v;
            outB = v;
          }
        } else if (hitGeom !== undefined) {
          const nJx = hitR[0]! * hitN[0] + hitR[1]! * hitN[1] + hitR[2]! * hitN[2];
          const nJy = hitR[3]! * hitN[0] + hitR[4]! * hitN[1] + hitR[5]! * hitN[2];
          const nJz = hitR[6]! * hitN[0] + hitR[7]! * hitN[1] + hitR[8]! * hitN[2];
          const shade = 0.35 + 0.65 * Math.max(0, nJx * SUN[0] + nJz * SUN[1] - nJy * SUN[2]);
          const base = hitGeom.sampler?.fallbackColor ?? [0.65, 0.65, 0.65];
          outR = Math.min(255, Math.max(0, Math.round(base[0] * shade * 255)));
          outG = Math.min(255, Math.max(0, Math.round(base[1] * shade * 255)));
          outB = Math.min(255, Math.max(0, Math.round(base[2] * shade * 255)));
        }

        if (rayTable.vignetteGain !== undefined) {
          const g = rayTable.vignetteGain[idx]!;
          outR = Math.round(outR * g);
          outG = Math.round(outG * g);
          outB = Math.round(outB * g);
        }
        if (format === 'rgb') {
          outBytes![idx * 3] = outR;
          outBytes![idx * 3 + 1] = outG;
          outBytes![idx * 3 + 2] = outB;
        } else {
          outBytes![idx] = Math.round(0.2126 * outR + 0.7152 * outG + 0.0722 * outB);
        }
      }
      return outDepth ?? outBytes!;
    }

    // Multi-segment curved tape (> 4 segments -> triggers 2D spatial grid)
    const circlePts: [number, number, number][] = [];
    for (let i = 0; i < 32; i += 1) {
      const ang = (i / 31) * Math.PI;
      circlePts.push([Math.cos(ang) * 500, 0, 600 + Math.sin(ang) * 500]);
    }
    const ground: GroundCameraConfig = {
      enabled: true,
      yM: 0,
      tapes: compileSceneTapes([
        { id: 'arc', kind: 'tape', widthMm: 30, color: '#1d4ed8', pointsMm: circlePts },
      ]),
    };

    // Mix of static (mjBodyId=0) and dynamic (mjBodyId>0) boxes & spheres
    const geoms: CompiledCameraGeom[] = [];
    const count = 20;
    const geomXpos = new Float64Array(count * 3);
    const geomXmat = new Float64Array(count * 9);
    for (let i = 0; i < count; i += 1) {
      const isStatic = i % 2 === 0;
      const m9 = i * 9;
      const yaw = (i * 0.27) % Math.PI;
      const c = Math.cos(yaw);
      const s = Math.sin(yaw);
      geomXmat[m9] = c;
      geomXmat[m9 + 1] = -s;
      geomXmat[m9 + 3] = s;
      geomXmat[m9 + 4] = c;
      geomXmat[m9 + 8] = 1;
      geomXpos[i * 3] = ((i % 5) - 2) * 0.3;
      geomXpos[i * 3 + 1] = -(0.65 + (i % 4) * 0.35);
      geomXpos[i * 3 + 2] = 0.14;
      const isBox = i % 3 === 0;
      geoms.push({
        mjGeomId: i,
        mjBodyId: isStatic ? 0 : i + 1,
        shape: isBox
          ? { kind: 'box', halfExtentsJ: [0.09, 0.06, 0.11] }
          : { kind: 'sphere', radiusM: 0.08 },
        boundRadiusM: isBox ? Math.hypot(0.09, 0.06, 0.11) : 0.08,
        centerOffsetJ: [0, 0, 0],
        sampler: {
          isZAligned: false,
          map: undefined,
          sizeMm: undefined,
          fallbackColor: isStatic ? [0.2, 0.75, 0.3] : [0.85, 0.25, 0.2],
          fallbackReflectance: 0.5,
        },
      });
    }

    const bodyXpos = new Float64Array(22 * 3);
    const bodyXquat = new Float64Array(22 * 4);
    for (let b = 0; b < 22; b += 1) bodyXquat[b * 4] = 1;
    // Camera attached to dynamic body 21
    bodyXpos[21 * 3] = 0;
    bodyXpos[21 * 3 + 1] = 0;
    bodyXpos[21 * 3 + 2] = 0.24;

    const lenses: readonly (View3DCameraLens | undefined)[] = [
      {
        model: 'brown-conrady',
        fovAxis: 'horizontal',
        k1: -0.24,
        k2: 0.05,
        p1: 0.002,
        vignette: 0.35,
      },
      {
        model: 'fisheye',
        fovAxis: 'diagonal',
        k1: -0.04,
        k2: 0.008,
        circularMask: true,
        vignette: 0.25,
      },
    ];

    for (const lens of lenses) {
      for (const format of ['depth', 'gray', 'rgb'] as const) {
        const cam: LiveCameraEntry = {
          ...makeCameraEntry({ width: 96, height: 72, fovDeg: 130, format, lens }),
          mjBodyId: 21,
        };
        const opt1 = renderCameraFrame(cam, geoms, ground, bodyXpos, bodyXquat, geomXpos, geomXmat);
        const ref1 = referenceLinearCamera(
          cam,
          geoms,
          ground,
          bodyXpos,
          bodyXquat,
          geomXpos,
          geomXmat,
        );
        expect(opt1.data).toEqual(ref1);

        // Move dynamic geoms & camera body, re-verify parity
        geomXpos[1 * 3] = geomXpos[1 * 3]! + 0.18;
        geomXpos[1 * 3 + 1] = geomXpos[1 * 3 + 1]! + 0.12;
        bodyXpos[21 * 3] = bodyXpos[21 * 3]! - 0.08;
        const opt2 = renderCameraFrame(cam, geoms, ground, bodyXpos, bodyXquat, geomXpos, geomXmat);
        const ref2 = referenceLinearCamera(
          cam,
          geoms,
          ground,
          bodyXpos,
          bodyXquat,
          geomXpos,
          geomXmat,
        );
        expect(opt2.data).toEqual(ref2);
      }
    }
  });

  it('memoizes noiseless base frames per step-epoch & active-body pose hash, invalidates on body motion, and preserves noise PRNG determinism', async () => {
    const engine = createMujocoPhysicsEngine();
    const placements = new Map([
      [
        'wall',
        makePlacement('wall', {
          pose: { positionMm: [0, 120, 650], orientation: IDENTITY_QUAT },
          bodies: [{ id: 'w', kind: 'fixed', pose: IDENTITY_POSE }],
          colliders: [
            {
              id: 'wbox',
              body: 'w',
              pose: IDENTITY_POSE,
              shape: { type: 'box', halfExtentsMm: [400, 180, 40] },
              surface: { color: '#ef4444' },
            },
          ],
        }),
      ],
      [
        'cube',
        makePlacement('cube', {
          pose: { positionMm: [0, 80, 350], orientation: IDENTITY_QUAT },
          bodies: [{ id: 'b', kind: 'dynamic', massKg: 1.0, pose: IDENTITY_POSE }],
          colliders: [
            {
              id: 'cbox',
              body: 'b',
              pose: IDENTITY_POSE,
              shape: { type: 'box', halfExtentsMm: [70, 70, 70] },
              surface: { color: '#22c55e' },
            },
          ],
        }),
      ],
      [
        'bot',
        makePlacement('bot', {
          pose: { positionMm: [0, 120, 0], orientation: IDENTITY_QUAT },
          bodies: [{ id: 'base', kind: 'fixed', pose: IDENTITY_POSE }],
          cameras: [
            {
              id: 'rgbClean',
              body: 'base',
              pose: IDENTITY_POSE,
              width: 188,
              height: 120,
              fovDeg: 90,
              format: 'rgb',
            },
            {
              id: 'depthCam',
              body: 'base',
              pose: IDENTITY_POSE,
              width: 188,
              height: 120,
              fovDeg: 90,
              format: 'depth',
            },
            {
              id: 'grayNoisy',
              body: 'base',
              pose: IDENTITY_POSE,
              width: 188,
              height: 120,
              fovDeg: 90,
              format: 'gray',
              lens: { model: 'brown-conrady', k1: -0.15, noiseStd: 5 },
            },
          ],
        }),
      ],
    ]);

    const doc = {
      version: 2 as const,
      dependencies: {},
      instances: [
        {
          id: 'wall',
          device: 'test:w',
          pose: { positionMm: [0, 120, 650] as const, orientation: IDENTITY_QUAT },
        },
        {
          id: 'cube',
          device: 'test:c',
          pose: { positionMm: [0, 80, 350] as const, orientation: IDENTITY_QUAT },
        },
        {
          id: 'bot',
          device: 'test:b',
          pose: { positionMm: [0, 120, 0] as const, orientation: IDENTITY_QUAT },
        },
      ],
      mounts: [],
      connections: [],
    };
    const cfg = {
      ...DEFAULT_SCENE_3D_PHYSICS,
      ground: { ...DEFAULT_SCENE_3D_PHYSICS.ground, enabled: true },
    };

    const w1 = await engine.compile({
      document: doc,
      config: cfg,
      placements,
      simulationSeed: 777,
    });
    const w2 = await engine.compile({
      document: doc,
      config: cfg,
      placements,
      simulationSeed: 777,
    });
    try {
      // 1) snapshotSensorDebug populates noiseless cache without advancing noise PRNG
      const snap = w1.snapshotSensorDebug!({
        cameras: [{ instanceId: 'bot', cameraId: 'grayNoisy' }],
      });
      expect(snap.cameras?.length).toBe(1);

      const n1 = w1.readCamera!('bot', 'grayNoisy').data as Uint8Array;
      const n2 = w2.readCamera!('bot', 'grayNoisy').data as Uint8Array;
      expect(n1).toEqual(n2);

      // 2) Same-step repeated noisy read advances PRNG deterministically
      const n1b = w1.readCamera!('bot', 'grayNoisy').data as Uint8Array;
      const n2b = w2.readCamera!('bot', 'grayNoisy').data as Uint8Array;
      expect(n1b).toEqual(n2b);
      expect(n1b).not.toEqual(n1);

      // 3) Stationary vs moved body invalidates cache when cube falls/moves
      const rgbBefore = w1.readCamera!('bot', 'rgbClean').data as Uint8Array;
      const depthBefore = w1.readCamera!('bot', 'depthCam').data as Float32Array;
      w1.applyExternalWrench({
        instanceId: 'cube',
        bodyId: 'b',
        forceN: [80, 0, 0],
      });
      for (let i = 0; i < 10; i += 1) {
        w1.step(0.01, 2);
      }
      const rgbAfter = w1.readCamera!('bot', 'rgbClean').data as Uint8Array;
      const depthAfter = w1.readCamera!('bot', 'depthCam').data as Float32Array;
      expect(rgbAfter).not.toEqual(rgbBefore);
      expect(depthAfter).not.toEqual(depthBefore);

      // 4) Reset restores initial frame and noise stream
      w1.reset();
      const rgbReset = w1.readCamera!('bot', 'rgbClean').data as Uint8Array;
      const nReset = w1.readCamera!('bot', 'grayNoisy').data as Uint8Array;
      expect(rgbReset).toEqual(rgbBefore);
      expect(nReset).toEqual(n1);

      // 5) Micro-benchmark stationary/same-step cache hit latency (188x120)
      for (let i = 0; i < 10; i += 1) {
        w1.readCamera!('bot', 'rgbClean');
        w1.readCamera!('bot', 'depthCam');
      }
      const t0 = performance.now();
      for (let i = 0; i < 100; i += 1) {
        w1.readCamera!('bot', 'rgbClean');
      }
      const cacheRgbMs = (performance.now() - t0) / 100;
      const t1 = performance.now();
      for (let i = 0; i < 100; i += 1) {
        w1.readCamera!('bot', 'depthCam');
      }
      const cacheDepthMs = (performance.now() - t1) / 100;
      console.log(
        `BENCHMARK cache-hit 188x120: rgb=${cacheRgbMs.toFixed(4)}ms, depth=${cacheDepthMs.toFixed(4)}ms`,
      );
      expect(cacheRgbMs).toBeLessThan(0.5);
      expect(cacheDepthMs).toBeLessThan(0.5);
    } finally {
      w1.dispose();
      w2.dispose();
    }
  });

  it('benchmarks 320x240 multi-geom + multi-segment tape rendering vs linear baseline', () => {
    const circlePts: [number, number, number][] = [];
    for (let i = 0; i < 48; i += 1) {
      const ang = (i / 47) * Math.PI * 2;
      circlePts.push([Math.cos(ang) * 800, 0, 1200 + Math.sin(ang) * 800]);
    }
    const ground: GroundCameraConfig = {
      enabled: true,
      yM: 0,
      tapes: compileSceneTapes([
        { id: 'track', kind: 'tape', widthMm: 25, color: '#18181b', pointsMm: circlePts },
      ]),
    };

    const geomCount = 48;
    const geoms: CompiledCameraGeom[] = [];
    const geomXpos = new Float64Array(geomCount * 3);
    const geomXmat = new Float64Array(geomCount * 9);
    for (let i = 0; i < geomCount; i += 1) {
      geomXmat[i * 9] = 1;
      geomXmat[i * 9 + 4] = 1;
      geomXmat[i * 9 + 8] = 1;
      geomXpos[i * 3] = ((i % 8) - 3.5) * 0.45;
      geomXpos[i * 3 + 1] = -(0.8 + Math.floor(i / 8) * 0.45);
      geomXpos[i * 3 + 2] = 0.1;
      geoms.push({
        mjGeomId: i,
        mjBodyId: i < 24 ? 0 : i + 1,
        shape: { kind: 'sphere', radiusM: 0.08 },
        boundRadiusM: 0.08,
        centerOffsetJ: [0, 0, 0],
        sampler: {
          isZAligned: false,
          map: undefined,
          sizeMm: undefined,
          fallbackColor: [0.8, 0.25, 0.2],
          fallbackReflectance: 0.5,
        },
      });
    }
    const bodyXpos = new Float64Array(49 * 3);
    const bodyXquat = new Float64Array(49 * 4);
    for (let b = 0; b < 49; b += 1) bodyXquat[b * 4] = 1;
    bodyXpos[48 * 3 + 2] = 0.22;

    const cam320 = {
      ...makeCameraEntry({
        width: 320,
        height: 240,
        fovDeg: 110,
        format: 'rgb',
        lens: { model: 'brown-conrady', k1: -0.2, k2: 0.04 },
      }),
      mjBodyId: 48,
    };

    for (let i = 0; i < 4; i += 1) {
      referencePinholeRender(
        320,
        240,
        110,
        10,
        3000,
        'rgb',
        geoms,
        ground,
        bodyXpos,
        bodyXquat,
        geomXpos,
        geomXmat,
      );
      renderCameraFrame(cam320, geoms, ground, bodyXpos, bodyXquat, geomXpos, geomXmat);
    }
    const iters = 8;
    const tRef0 = performance.now();
    for (let i = 0; i < iters; i += 1) {
      referencePinholeRender(
        320,
        240,
        110,
        10,
        3000,
        'rgb',
        geoms,
        ground,
        bodyXpos,
        bodyXquat,
        geomXpos,
        geomXmat,
      );
    }
    const ref320Ms = (performance.now() - tRef0) / iters;

    const tOpt0 = performance.now();
    for (let i = 0; i < iters; i += 1) {
      renderCameraFrame(cam320, geoms, ground, bodyXpos, bodyXquat, geomXpos, geomXmat);
    }
    const opt320Ms = (performance.now() - tOpt0) / iters;
    console.log(
      `BENCHMARK 320x240 48-geoms + 48-seg-tape rgb: ref=${ref320Ms.toFixed(3)}ms vs opt=${opt320Ms.toFixed(3)}ms`,
    );
    expect(opt320Ms).toBeLessThan(ref320Ms);
  }, 20_000);

  it('does not cull elongated geoms when camera is outside the geom but inside its bounding sphere (proj < -rad * sinA, grSq <= radSq)', () => {
    const groundOff: GroundCameraConfig = { enabled: false, yM: 0 };
    const bodyXpos = new Float64Array([0, 0, 0]);
    const bodyXquat = new Float64Array([1, 0, 0, 0]);
    // Elongated box in front-right whose center is behind the camera (MuJoCo +Y = +0.4m),
    // so camera at origin is outside the box (x=[0.15, 0.55]) yet inside its bounding sphere (r=1.28m).
    const boxGeom: CompiledCameraGeom = {
      mjGeomId: 0,
      mjBodyId: 1,
      shape: { kind: 'box', halfExtentsJ: [0.2, 1.2, 0.4] },
      boundRadiusM: Math.hypot(0.2, 1.2, 0.4),
      centerOffsetJ: [0, 0, 0],
      sampler: {
        isZAligned: false,
        map: undefined,
        sizeMm: undefined,
        fallbackColor: [0.9, 0.2, 0.2],
        fallbackReflectance: 0.5,
      },
    };
    const geomXpos = new Float64Array([0.35, 0.4, 0]);
    const geomXmat = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);

    const camRgb = makeCameraEntry({ width: 96, height: 72, fovDeg: 90, format: 'rgb' });
    const camDepth = makeCameraEntry({
      width: 96,
      height: 72,
      fovDeg: 90,
      format: 'depth',
      farMm: 3000,
    });

    const rgb = renderCameraFrame(
      camRgb,
      [boxGeom],
      groundOff,
      bodyXpos,
      bodyXquat,
      geomXpos,
      geomXmat,
    );
    const depth = renderCameraFrame(
      camDepth,
      [boxGeom],
      groundOff,
      bodyXpos,
      bodyXquat,
      geomXpos,
      geomXmat,
    );

    const rgbBytes = rgb.data as Uint8Array;
    const depthArr = depth.data as Float32Array;
    let minDepthMm = Infinity;
    let hitRedPixels = 0;
    for (let i = 0; i < 96 * 72; i += 1) {
      if (depthArr[i]! < minDepthMm) minDepthMm = depthArr[i]!;
      if (rgbBytes[i * 3]! > 70 && rgbBytes[i * 3 + 1]! < 30) hitRedPixels += 1;
    }
    expect(hitRedPixels).toBeGreaterThan(50);
    // Box left face at x=0.15m, front face at y_J=-0.8m (planar depth ~800mm, side face ~400..800mm)
    expect(minDepthMm).toBeLessThan(850);
  });

  it('matches scalar brute-force reference bit-for-bit across odd dimensions (67x53), dense 4-wide packet BVH (>24 geoms/tile), circularMask, vignette, and all 4 primitive shapes', () => {
    // 64 overlapping mixed-shape geoms tightly clustered in front of camera so central tiles exceed PACKET4_BVH_THRESHOLD
    const geomCount = 64;
    const geoms: CompiledCameraGeom[] = [];
    const geomXpos = new Float64Array(geomCount * 3);
    const geomXmat = new Float64Array(geomCount * 9);
    for (let i = 0; i < geomCount; i += 1) {
      const ang = (i % 9) * 0.19;
      const c = Math.cos(ang);
      const s = Math.sin(ang);
      const m9 = i * 9;
      geomXmat[m9] = c;
      geomXmat[m9 + 1] = -s;
      geomXmat[m9 + 2] = 0;
      geomXmat[m9 + 3] = s;
      geomXmat[m9 + 4] = c;
      geomXmat[m9 + 5] = 0;
      geomXmat[m9 + 6] = 0;
      geomXmat[m9 + 7] = 0;
      geomXmat[m9 + 8] = 1;

      const col = i % 4;
      const row = Math.floor(i / 4) % 4;
      const layer = Math.floor(i / 16);
      geomXpos[i * 3] = (col - 1.5) * 0.11;
      geomXpos[i * 3 + 1] = -(0.5 + layer * 0.25 + row * 0.04);
      geomXpos[i * 3 + 2] = 0.08 + row * 0.07;

      const kindIdx = i % 4;
      const shape =
        kindIdx === 0
          ? ({ kind: 'box', halfExtentsJ: [0.045, 0.04, 0.05] } as const)
          : kindIdx === 1
            ? ({ kind: 'sphere', radiusM: 0.048 } as const)
            : kindIdx === 2
              ? ({ kind: 'cylinder', radiusM: 0.036, halfLengthM: 0.055 } as const)
              : ({ kind: 'capsule', radiusM: 0.032, halfLengthM: 0.045 } as const);
      geoms.push({
        mjGeomId: i,
        mjBodyId: i < 32 ? 0 : i + 1,
        shape,
        boundRadiusM: 0.095,
        centerOffsetJ: [0, 0, 0],
        sampler: {
          isZAligned: false,
          map: undefined,
          sizeMm: undefined,
          fallbackColor: [0.25 + 0.01 * i, 0.4 + 0.005 * i, 0.85 - 0.008 * i],
          fallbackReflectance: 0.5,
        },
      });
    }

    const camBodyId = geomCount + 1;
    const bodyXpos = new Float64Array((camBodyId + 1) * 3);
    const bodyXquat = new Float64Array((camBodyId + 1) * 4);
    for (let b = 0; b <= camBodyId; b += 1) bodyXquat[b * 4] = 1;
    bodyXpos[camBodyId * 3 + 2] = 0.22;

    const ground: GroundCameraConfig = { enabled: true, yM: 0 };

    // Reference scalar renderer testing every geom linearly (no BVH, no super-tiles, no 2x2 packets)
    const renderScalarRef = (cam: LiveCameraEntry): Uint8Array | Float32Array => {
      const { width, height, nearMm, farMm, format, rayTable } = cam;
      const nearM = nearMm / 1000;
      const farM = farMm / 1000;
      const camWorld = readAttachmentWorldMicaM(bodyXpos, bodyXquat, cam.mjBodyId, cam.pose);
      const fM = rotateVecByXyzw(camWorld.quat, [0, 0, 1]);
      const uM = rotateVecByXyzw(camWorld.quat, [0, 1, 0]);
      const rM = rotateVecByXyzw(camWorld.quat, [-1, 0, 0]);
      const oxJ = camWorld.posM[0];
      const oyJ = -camWorld.posM[2];
      const ozJ = camWorld.posM[1];
      const fwd = [fM[0], -fM[2], fM[1]] as const;
      const up = [uM[0], -uM[2], uM[1]] as const;
      const right = [rM[0], -rM[2], rM[1]] as const;
      const SUN_INV = 1 / Math.hypot(0.35, 0.85, 0.4);
      const SUN = [0.35 * SUN_INV, 0.85 * SUN_INV, 0.4 * SUN_INV] as const;
      const GROUND_SHADE = 0.35 + 0.65 * Math.max(0, SUN[1]);

      const outDepth = format === 'depth' ? new Float32Array(width * height) : undefined;
      const outBytes =
        format === 'depth'
          ? undefined
          : new Uint8Array(width * height * (format === 'rgb' ? 3 : 1));

      for (let i = 0; i < width * height; i += 1) {
        if (rayTable.validMask !== undefined && rayTable.validMask[i] === 0) {
          if (outDepth !== undefined) outDepth[i] = farMm;
          continue;
        }
        const rx = rayTable.rayDirs[i * 3]!;
        const ry = rayTable.rayDirs[i * 3 + 1]!;
        const rz = rayTable.rayDirs[i * 3 + 2]!;
        const dxJ = fwd[0] * rz + right[0] * rx + up[0] * ry;
        const dyJ = fwd[1] * rz + right[1] * rx + up[1] * ry;
        const dzJ = fwd[2] * rz + right[2] * rx + up[2] * ry;
        const tMin = rayTable.radialDepth ? nearM : nearM / rz;
        let bestT = rayTable.radialDepth ? farM : farM / rz;
        let hitGround = false;
        let hitGeom: CompiledCameraGeom | undefined;
        let hitNx = 0;
        let hitNy = 0;
        let hitNz = 0;
        let hitR: readonly number[] = [];

        if (ground.enabled && Math.abs(dzJ) > 1e-12) {
          const tg = (ground.yM - ozJ) / dzJ;
          if (tg > tMin && tg < bestT) {
            bestT = tg;
            hitGround = true;
          }
        }

        for (const g of geoms) {
          if (g.mjBodyId === cam.mjBodyId) continue;
          const g3 = g.mjGeomId * 3;
          const g9 = g.mjGeomId * 9;
          const r00 = geomXmat[g9]!;
          const r01 = geomXmat[g9 + 1]!;
          const r02 = geomXmat[g9 + 2]!;
          const r10 = geomXmat[g9 + 3]!;
          const r11 = geomXmat[g9 + 4]!;
          const r12 = geomXmat[g9 + 5]!;
          const r20 = geomXmat[g9 + 6]!;
          const r21 = geomXmat[g9 + 7]!;
          const r22 = geomXmat[g9 + 8]!;
          const grx = geomXpos[g3]! - oxJ;
          const gry = geomXpos[g3 + 1]! - oyJ;
          const grz = geomXpos[g3 + 2]! - ozJ;
          const oxL = -r00 * grx - r10 * gry - r20 * grz;
          const oyL = -r01 * grx - r11 * gry - r21 * grz;
          const ozL = -r02 * grx - r12 * gry - r22 * grz;
          const dxL = r00 * dxJ + r10 * dyJ + r20 * dzJ;
          const dyL = r01 * dxJ + r11 * dyJ + r21 * dzJ;
          const dzL = r02 * dxJ + r12 * dyJ + r22 * dzJ;

          let hitT = Infinity;
          let nx = 0;
          let ny = 0;
          let nz = 0;
          if (g.shape.kind === 'box') {
            const [hx, hy, hz] = g.shape.halfExtentsJ;
            let enter = tMin;
            let exit = bestT;
            let ok = true;
            const slabs = [
              [oxL, dxL, hx, 0],
              [oyL, dyL, hy, 1],
              [ozL, dzL, hz, 2],
            ] as const;
            for (const [o, d, h, axis] of slabs) {
              if (Math.abs(d) < 1e-12) {
                if (o < -h || o > h) {
                  ok = false;
                  break;
                }
              } else {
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
                  nx = axis === 0 ? sign : 0;
                  ny = axis === 1 ? sign : 0;
                  nz = axis === 2 ? sign : 0;
                }
                if (t2 < exit) exit = t2;
                if (enter > exit) {
                  ok = false;
                  break;
                }
              }
            }
            if (ok && enter > tMin && enter < bestT) hitT = enter;
          } else if (g.shape.kind === 'sphere') {
            const r = g.shape.radiusM;
            const b = oxL * dxL + oyL * dyL + ozL * dzL;
            const c = oxL * oxL + oyL * oyL + ozL * ozL - r * r;
            const disc = b * b - c;
            if (disc >= 0) {
              const s = Math.sqrt(disc);
              let t = -b - s;
              if (t <= tMin) t = -b + s;
              if (t > tMin && t < bestT) {
                hitT = t;
                nx = (oxL + t * dxL) / r;
                ny = (oyL + t * dyL) / r;
                nz = (ozL + t * dzL) / r;
              }
            }
          } else if (g.shape.kind === 'cylinder') {
            const r = g.shape.radiusM;
            const hz = g.shape.halfLengthM;
            let bt = bestT;
            const a = dxL * dxL + dyL * dyL;
            if (a > 1e-12) {
              const b = oxL * dxL + oyL * dyL;
              const c = oxL * oxL + oyL * oyL - r * r;
              const disc = b * b - a * c;
              if (disc >= 0) {
                const s = Math.sqrt(disc);
                const t0 = (-b - s) / a;
                const t1 = (-b + s) / a;
                if (t0 > tMin && t0 < bt && Math.abs(ozL + t0 * dzL) <= hz) {
                  bt = t0;
                  hitT = t0;
                  nx = (oxL + t0 * dxL) / r;
                  ny = (oyL + t0 * dyL) / r;
                  nz = 0;
                } else if (t1 > tMin && t1 < bt && Math.abs(ozL + t1 * dzL) <= hz) {
                  bt = t1;
                  hitT = t1;
                  nx = (oxL + t1 * dxL) / r;
                  ny = (oyL + t1 * dyL) / r;
                  nz = 0;
                }
              }
            }
            if (Math.abs(dzL) > 1e-12) {
              for (const sign of [-1, 1] as const) {
                const tc = (sign * hz - ozL) / dzL;
                if (tc > tMin && tc < bt) {
                  const px = oxL + tc * dxL;
                  const py = oyL + tc * dyL;
                  if (px * px + py * py <= r * r) {
                    bt = tc;
                    hitT = tc;
                    nx = 0;
                    ny = 0;
                    nz = sign;
                  }
                }
              }
            }
          } else {
            const r = g.shape.radiusM;
            const hz = g.shape.halfLengthM;
            let bt = bestT;
            const a = dxL * dxL + dyL * dyL;
            if (a > 1e-12) {
              const b = oxL * dxL + oyL * dyL;
              const c = oxL * oxL + oyL * oyL - r * r;
              const disc = b * b - a * c;
              if (disc >= 0) {
                const tc = (-b - Math.sqrt(disc)) / a;
                if (tc > tMin && tc < bt && Math.abs(ozL + tc * dzL) <= hz) {
                  bt = tc;
                  hitT = tc;
                  nx = (oxL + tc * dxL) / r;
                  ny = (oyL + tc * dyL) / r;
                  nz = 0;
                }
              }
            }
            for (const cz of [-hz, hz]) {
              const ozS = ozL - cz;
              const b = oxL * dxL + oyL * dyL + ozS * dzL;
              const c = oxL * oxL + oyL * oyL + ozS * ozS - r * r;
              const disc = b * b - c;
              if (disc >= 0) {
                const s = Math.sqrt(disc);
                let t = -b - s;
                if (t <= tMin) t = -b + s;
                if (t > tMin && t < bt) {
                  bt = t;
                  hitT = t;
                  nx = (oxL + t * dxL) / r;
                  ny = (oyL + t * dyL) / r;
                  nz = (ozS + t * dzL) / r;
                }
              }
            }
          }

          if (hitT < bestT) {
            bestT = hitT;
            hitGround = false;
            hitGeom = g;
            hitNx = nx;
            hitNy = ny;
            hitNz = nz;
            hitR = [r00, r01, r02, r10, r11, r12, r20, r21, r22];
          }
        }

        if (outDepth !== undefined) {
          outDepth[i] =
            !hitGround && hitGeom === undefined
              ? farMm
              : rayTable.radialDepth
                ? bestT * 1000
                : bestT * rz * 1000;
          continue;
        }

        let outR = 20;
        let outG = 26;
        let outB = 36;
        if (hitGround) {
          const hitXM = oxJ + bestT * dxJ;
          const hitZM = -(oyJ + bestT * dyJ);
          const checker = ((Math.floor(hitXM * 5) + Math.floor(hitZM * 5)) & 1) === 0 ? 0.28 : 0.2;
          const v = Math.min(255, Math.round(checker * GROUND_SHADE * 255));
          outR = v;
          outG = v;
          outB = v;
        } else if (hitGeom !== undefined) {
          const nJx = hitR[0]! * hitNx + hitR[1]! * hitNy + hitR[2]! * hitNz;
          const nJy = hitR[3]! * hitNx + hitR[4]! * hitNy + hitR[5]! * hitNz;
          const nJz = hitR[6]! * hitNx + hitR[7]! * hitNy + hitR[8]! * hitNz;
          const ndotl = Math.max(0, nJx * SUN[0] + nJz * SUN[1] - nJy * SUN[2]);
          const shade = 0.35 + 0.65 * ndotl;
          const base = hitGeom.sampler?.fallbackColor ?? [0.65, 0.65, 0.65];
          outR = Math.min(255, Math.max(0, Math.round(base[0] * shade * 255)));
          outG = Math.min(255, Math.max(0, Math.round(base[1] * shade * 255)));
          outB = Math.min(255, Math.max(0, Math.round(base[2] * shade * 255)));
        }
        if (rayTable.vignetteGain !== undefined) {
          const g = rayTable.vignetteGain[i]!;
          outR = Math.round(outR * g);
          outG = Math.round(outG * g);
          outB = Math.round(outB * g);
        }
        if (format === 'rgb') {
          outBytes![i * 3] = outR;
          outBytes![i * 3 + 1] = outG;
          outBytes![i * 3 + 2] = outB;
        } else {
          outBytes![i] = Math.round(0.2126 * outR + 0.7152 * outG + 0.0722 * outB);
        }
      }
      return outDepth ?? outBytes!;
    };

    const lenses: readonly (View3DCameraLens | undefined)[] = [
      undefined,
      { model: 'brown-conrady', k1: -0.18, k2: 0.03, vignette: 0.25 },
      { model: 'fisheye', k1: -0.04, circularMask: true, vignette: 0.2 },
    ];
    const formats = ['rgb', 'gray', 'depth'] as const;

    for (const lens of lenses) {
      for (const format of formats) {
        const cam: LiveCameraEntry = {
          ...makeCameraEntry({
            width: 67,
            height: 53,
            fovDeg: 95,
            nearMm: 10,
            farMm: 4000,
            format,
            lens,
          }),
          mjBodyId: camBodyId,
        };
        const rt = createCameraSceneRuntime(geoms, [cam], bodyXpos, bodyXquat, geomXpos, geomXmat);
        const expected = renderScalarRef(cam);
        const actualRt = renderCameraFrame(
          cam,
          geoms,
          ground,
          bodyXpos,
          bodyXquat,
          geomXpos,
          geomXmat,
          false,
          rt,
          0,
        ).data;
        const actualTrans = renderCameraFrame(
          cam,
          geoms,
          ground,
          bodyXpos,
          bodyXquat,
          geomXpos,
          geomXmat,
          false,
        ).data;
        expect(actualRt).toEqual(expected);
        expect(actualTrans).toEqual(expected);
      }
    }
  });

  it('accelerates scanRayArray & scanRayArrayDebug with 4-wide packet BVH, preserves exact distances/noise/dynamic invalidation, and beats linear baseline', () => {
    const geomCount = 128;
    const geoms: CompiledCameraGeom[] = [];
    const geomXpos = new Float64Array(geomCount * 3);
    const geomXmat = new Float64Array(geomCount * 9);
    for (let i = 0; i < geomCount; i += 1) {
      const m9 = i * 9;
      geomXmat[m9] = 1;
      geomXmat[m9 + 4] = 1;
      geomXmat[m9 + 8] = 1;
      const ang = (i / geomCount) * Math.PI * 2;
      const r = 0.8 + (i % 4) * 0.6;
      geomXpos[i * 3] = Math.cos(ang) * r;
      geomXpos[i * 3 + 1] = Math.sin(ang) * r;
      geomXpos[i * 3 + 2] = 0.15 + (i % 3) * 0.08;
      geoms.push({
        mjGeomId: i,
        mjBodyId: i < 64 ? 0 : i + 1,
        shape:
          i % 2 === 0
            ? { kind: 'box', halfExtentsJ: [0.06, 0.06, 0.08] }
            : { kind: 'sphere', radiusM: 0.07 },
        boundRadiusM: 0.12,
        centerOffsetJ: [0, 0, 0],
        sampler: undefined,
      });
    }

    const sensorBodyId = geomCount + 1;
    const bodyXpos = new Float64Array((sensorBodyId + 1) * 3);
    const bodyXquat = new Float64Array((sensorBodyId + 1) * 4);
    for (let b = 0; b <= sensorBodyId; b += 1) bodyXquat[b * 4] = 1;
    bodyXpos[sensorBodyId * 3 + 2] = 0.2;

    const ground: GroundCameraConfig = { enabled: true, yM: 0 };

    // Odd non-multiple-of-4 azimuth count (37 x 3) with deterministic noise
    const makeArr = (azCount: number, elCount: number, noiseStdMm: number): LiveRayArrayEntry => ({
      mjBodyId: sensorBodyId,
      pose: IDENTITY_POSE,
      azimuthDeg: Array.from({ length: azCount }, (_, i) => -180 + (360 * i) / azCount),
      elevationDeg: Array.from(
        { length: elCount },
        (_, i) => -12 + (24 * i) / Math.max(1, elCount - 1),
      ),
      maxRangeMm: 4000,
      noiseStdMm,
      seed: 123,
      sampleNoise: createNormalSampler(123),
    });

    const rt = createCameraSceneRuntime(geoms, [], bodyXpos, bodyXquat, geomXpos, geomXmat);
    const arrRt = makeArr(37, 3, 2.5);
    const arrTrans = makeArr(37, 3, 2.5);
    const sampleRt = scanRayArray(
      arrRt,
      geoms,
      ground,
      bodyXpos,
      bodyXquat,
      geomXpos,
      geomXmat,
      rt,
      0,
    );
    const sampleTrans = scanRayArray(
      arrTrans,
      geoms,
      ground,
      bodyXpos,
      bodyXquat,
      geomXpos,
      geomXmat,
    );
    expect(sampleRt.hits).toEqual(sampleTrans.hits);
    expect(sampleRt.distancesMm).toEqual(sampleTrans.distancesMm);
    expect(sampleRt.hits.reduce((a, b) => a + b, 0)).toBeGreaterThan(20);

    // Debug endpoints match noiseless distances & ray directions
    const arrDbg = makeArr(37, 3, 0);
    const dbgRt = scanRayArrayDebug(
      arrDbg,
      geoms,
      ground,
      bodyXpos,
      bodyXquat,
      geomXpos,
      geomXmat,
      rt,
      0,
    );
    const dbgTrans = scanRayArrayDebug(
      arrDbg,
      geoms,
      ground,
      bodyXpos,
      bodyXquat,
      geomXpos,
      geomXmat,
    );
    expect(dbgRt.hits).toEqual(dbgTrans.hits);
    expect(dbgRt.endpointsMm).toEqual(dbgTrans.endpointsMm);

    // Moving a dynamic geom body invalidates dynamic BVH on next worldStepEpoch
    const dynSlot = 64;
    bodyXpos[(dynSlot + 1) * 3] = 0.0;
    bodyXpos[(dynSlot + 1) * 3 + 1] = -0.35;
    geomXpos[dynSlot * 3] = 0.0;
    geomXpos[dynSlot * 3 + 1] = -0.35;
    geomXpos[dynSlot * 3 + 2] = 0.2;
    const afterMoveRt = scanRayArray(
      makeArr(37, 3, 0),
      geoms,
      ground,
      bodyXpos,
      bodyXquat,
      geomXpos,
      geomXmat,
      rt,
      1,
    );
    const afterMoveTrans = scanRayArray(
      makeArr(37, 3, 0),
      geoms,
      ground,
      bodyXpos,
      bodyXquat,
      geomXpos,
      geomXmat,
    );
    expect(afterMoveRt.hits).toEqual(afterMoveTrans.hits);
    expect(afterMoveRt.distancesMm).toEqual(afterMoveTrans.distancesMm);

    // Micro-benchmark 1440 rays (360 x 4) x 128 geoms
    const benchArr = makeArr(360, 4, 0);
    for (let i = 0; i < 6; i += 1) {
      scanRayArray(benchArr, geoms, ground, bodyXpos, bodyXquat, geomXpos, geomXmat, rt, 1);
    }
    const t0 = performance.now();
    const iters = 20;
    for (let i = 0; i < iters; i += 1) {
      scanRayArray(benchArr, geoms, ground, bodyXpos, bodyXquat, geomXpos, geomXmat, rt, 1);
    }
    const avgMs = (performance.now() - t0) / iters;
    console.log(
      `BENCHMARK RayArray 360x4 (1440 rays) x 128 geoms packet-BVH: ${avgMs.toFixed(3)}ms`,
    );
    expect(avgMs).toBeLessThan(10);
  });

  it('transparently gates WebGL2-PBO GPU rasterization by pixels*geoms, falls back cleanly when WebGL2 is unavailable/faulted, and preserves pixel parity', () => {
    expect(shouldUseGpuCameraRasterizer(188, 120, 16)).toBe(false);
    expect(shouldUseGpuCameraRasterizer(256, 256, 64)).toBe(true);
    expect(256 * 256 * 64).toBeGreaterThanOrEqual(GPU_RASTER_PIXEL_GEOM_THRESHOLD);

    const geomCount = 64;
    const geoms: CompiledCameraGeom[] = [];
    const geomXpos = new Float64Array(geomCount * 3);
    const geomXmat = new Float64Array(geomCount * 9);
    for (let i = 0; i < geomCount; i += 1) {
      const m9 = i * 9;
      geomXmat[m9] = 1;
      geomXmat[m9 + 4] = 1;
      geomXmat[m9 + 8] = 1;
      const col = i % 8;
      const row = Math.floor(i / 8);
      geomXpos[i * 3] = (col - 3.5) * 0.22;
      geomXpos[i * 3 + 1] = -(0.65 + row * 0.25);
      geomXpos[i * 3 + 2] = 0.09 + (i % 3) * 0.07;
      const k = i % 4;
      geoms.push({
        mjGeomId: i,
        mjBodyId: i === 0 ? 999 : i < 32 ? 0 : i + 1,
        shape:
          k === 0
            ? { kind: 'box', halfExtentsJ: [0.055, 0.055, 0.055] }
            : k === 1
              ? { kind: 'sphere', radiusM: 0.06 }
              : k === 2
                ? { kind: 'cylinder', radiusM: 0.045, halfLengthM: 0.065 }
                : { kind: 'capsule', radiusM: 0.04, halfLengthM: 0.055 },
        boundRadiusM: 0.12,
        centerOffsetJ: [0, 0, 0],
        sampler: {
          isZAligned: false,
          map: undefined,
          sizeMm: undefined,
          fallbackColor: [0.2 + ((i * 19) % 7) * 0.1, 0.35, 0.85 - ((i * 11) % 6) * 0.1],
          fallbackReflectance: 0.5,
        },
      });
    }
    const camBodyId = 999;
    const bodyXpos = new Float64Array((camBodyId + 1) * 3);
    const bodyXquat = new Float64Array((camBodyId + 1) * 4);
    for (let b = 0; b <= camBodyId; b += 1) bodyXquat[b * 4] = 1;
    bodyXpos[camBodyId * 3 + 2] = 0.26;
    const ground: GroundCameraConfig = {
      enabled: true,
      yM: 0,
      tapes: compileSceneTapes([
        {
          id: 'stripe',
          kind: 'tape',
          widthMm: 40,
          color: '#ef4444',
          pointsMm: [
            [-400, 0, 600],
            [400, 0, 1400],
          ],
        },
      ]),
    };

    const camSmall: LiveCameraEntry = {
      ...makeCameraEntry({
        width: 188,
        height: 120,
        fovDeg: 95,
        format: 'rgb',
      }),
      mjBodyId: camBodyId,
    };
    const camLargeRgb: LiveCameraEntry = {
      ...makeCameraEntry({
        width: 256,
        height: 256,
        fovDeg: 95,
        format: 'rgb',
        lens: { model: 'brown-conrady', k1: -0.18, k2: 0.04, circularMask: true, vignette: 0.2 },
      }),
      mjBodyId: camBodyId,
    };
    const camLargeGray: LiveCameraEntry = {
      ...makeCameraEntry({
        width: 256,
        height: 256,
        fovDeg: 95,
        format: 'gray',
        lens: { model: 'brown-conrady', k1: -0.18, k2: 0.04, circularMask: true, vignette: 0.2 },
      }),
      mjBodyId: camBodyId,
    };
    const camLargeDepth: LiveCameraEntry = {
      ...makeCameraEntry({
        width: 256,
        height: 256,
        fovDeg: 95,
        format: 'depth',
        nearMm: 10,
        farMm: 4000,
        lens: { model: 'fisheye', k1: -0.05 },
      }),
      mjBodyId: camBodyId,
    };

    // Capture true CPU baselines while in headless Node (no WebGL2 context)
    setWebgl2ContextProviderForTest(undefined);
    const cpuSmall = renderCameraFrame(
      camSmall,
      geoms,
      ground,
      bodyXpos,
      bodyXquat,
      geomXpos,
      geomXmat,
      false,
    ).data as Uint8Array;
    const cpuRgb = renderCameraFrame(
      camLargeRgb,
      geoms,
      ground,
      bodyXpos,
      bodyXquat,
      geomXpos,
      geomXmat,
      false,
    ).data as Uint8Array;
    const cpuGray = renderCameraFrame(
      camLargeGray,
      geoms,
      ground,
      bodyXpos,
      bodyXquat,
      geomXpos,
      geomXmat,
      false,
    ).data as Uint8Array;
    const cpuDepth = renderCameraFrame(
      camLargeDepth,
      geoms,
      ground,
      bodyXpos,
      bodyXquat,
      geomXpos,
      geomXmat,
      false,
    ).data as Float32Array;

    // Build an in-memory WebGL2-PBO context simulator that validates FBO/shader/texture/PBO state
    // and executes the shader over uploaded Float32 GPU buffers/uniforms
    interface TexRec {
      width: number;
      height: number;
      data: Float32Array | Uint8Array | null;
    }
    const createWebgl2PboHarness = (opts: {
      failCompile?: boolean;
      loseOnSecondDraw?: boolean;
    }) => {
      let drawCalls = 0;
      let readPixelsCalls = 0;
      let pboReadCalls = 0;
      let texSubImageCalls = 0;
      const failCompile = opts.failCompile ?? false;
      let contextLost = false;
      const usedPbos = new Set<object>();

      const shaders = new Map<object, { type: number; src: string }>();
      const buffers = new Map<object, { bytes: Uint8Array }>();
      const textures = new Map<object, TexRec>();
      const fboAttachments = new Map<object, object>();
      const uniforms = new Map<string, number[]>();
      const texUnits = new Array<object | null>(8).fill(null);
      let activeTexUnit = 0;
      let boundTex2d: object | null = null;
      let boundFbo: object | null = null;
      let boundPbo: object | null = null;
      let vpW = 1;
      let vpH = 1;

      const f32 = Math.fround;
      const jsRound = (v: number) => Math.floor(v + 0.5);
      const gl = {
        VERTEX_SHADER: 0x8b31,
        FRAGMENT_SHADER: 0x8b30,
        COMPILE_STATUS: 0x8b81,
        LINK_STATUS: 0x8b82,
        TEXTURE_2D: 0x0de1,
        TEXTURE0: 0x84c0,
        TEXTURE1: 0x84c1,
        TEXTURE2: 0x84c2,
        TEXTURE3: 0x84c3,
        TEXTURE4: 0x84c4,
        TEXTURE_MIN_FILTER: 0x2801,
        TEXTURE_MAG_FILTER: 0x2800,
        TEXTURE_WRAP_S: 0x2802,
        TEXTURE_WRAP_T: 0x2803,
        NEAREST: 0x2600,
        CLAMP_TO_EDGE: 0x812f,
        FRAMEBUFFER: 0x8d40,
        COLOR_ATTACHMENT0: 0x8ce0,
        FRAMEBUFFER_COMPLETE: 0x8cd5,
        RGBA: 0x1908,
        RGBA8: 0x8058,
        RGBA32F: 0x8814,
        UNSIGNED_BYTE: 0x1401,
        FLOAT: 0x1406,
        PIXEL_PACK_BUFFER: 0x88eb,
        STREAM_READ: 0x88e1,
        TRIANGLES: 0x0004,
        isContextLost: () => contextLost,
        createShader: (type: number) => ({ kind: 'shader', type }),
        shaderSource: (s: object, src: string) => {
          shaders.set(s, { type: (s as { type: number }).type, src });
        },
        compileShader: () => {},
        getShaderParameter: (_s: object, pname: number) => (pname === 0x8b81 ? !failCompile : true),
        deleteShader: () => {},
        createProgram: () => ({ kind: 'program' }),
        attachShader: () => {},
        linkProgram: () => {},
        getProgramParameter: () => true,
        deleteProgram: () => {},
        createVertexArray: () => ({ kind: 'vao' }),
        bindVertexArray: () => {},
        deleteVertexArray: () => {},
        createFramebuffer: () => ({ kind: 'fbo' }),
        bindFramebuffer: (_t: number, fbo: object | null) => {
          boundFbo = fbo;
        },
        framebufferTexture2D: (_t: number, _a: number, _tt: number, tex: object) => {
          if (boundFbo !== null) fboAttachments.set(boundFbo, tex);
        },
        checkFramebufferStatus: () => 0x8cd5,
        deleteFramebuffer: () => {},
        createTexture: () => {
          const t = { kind: 'tex' };
          textures.set(t, { width: 0, height: 0, data: null });
          return t;
        },
        activeTexture: (u: number) => {
          activeTexUnit = u - 0x84c0;
        },
        bindTexture: (_t: number, tex: object | null) => {
          boundTex2d = tex;
          texUnits[activeTexUnit] = tex;
        },
        texParameteri: () => {},
        texImage2D: (
          _t: number,
          _l: number,
          _ifmt: number,
          w: number,
          h: number,
          _b: number,
          _f: number,
          _type: number,
          data: Float32Array | Uint8Array | null,
        ) => {
          if (boundTex2d !== null) {
            textures.set(boundTex2d, {
              width: w,
              height: h,
              data: data === null ? new Uint8Array(w * h * 4) : data.slice(),
            });
          }
        },
        texSubImage2D: (
          _t: number,
          _l: number,
          _xo: number,
          _yo: number,
          w: number,
          h: number,
          _f: number,
          _type: number,
          data: Float32Array | Uint8Array,
        ) => {
          texSubImageCalls += 1;
          if (boundTex2d !== null) {
            textures.set(boundTex2d, { width: w, height: h, data: data.slice() });
          }
        },
        deleteTexture: () => {},
        createBuffer: () => {
          const b = { kind: 'buf' };
          buffers.set(b, { bytes: new Uint8Array(0) });
          return b;
        },
        bindBuffer: (_t: number, b: object | null) => {
          boundPbo = b;
        },
        bufferData: (_t: number, size: number) => {
          if (boundPbo !== null) buffers.set(boundPbo, { bytes: new Uint8Array(size) });
        },
        deleteBuffer: () => {},
        getUniformLocation: (_p: object, name: string) => name,
        useProgram: () => {},
        viewport: (_x: number, _y: number, w: number, h: number) => {
          vpW = w;
          vpH = h;
        },
        uniform1i: (l: string, x: number) => uniforms.set(l, [x]),
        uniform1f: (l: string, x: number) => uniforms.set(l, [f32(x)]),
        uniform2i: (l: string, x: number, y: number) => uniforms.set(l, [x, y]),
        uniform2f: (l: string, x: number, y: number) => uniforms.set(l, [f32(x), f32(y)]),
        uniform3f: (l: string, x: number, y: number, z: number) =>
          uniforms.set(l, [f32(x), f32(y), f32(z)]),
        drawArrays: () => {
          drawCalls += 1;
          if (opts.loseOnSecondDraw && drawCalls >= 2) {
            contextLost = true;
          }
          expect(shaders.size).toBe(2);
          const fboTex =
            boundFbo !== null ? textures.get(fboAttachments.get(boundFbo)!) : undefined;
          const rayTex = textures.get(texUnits[uniforms.get('uRayTableTex')![0]!]!);
          const geomTex = textures.get(texUnits[uniforms.get('uGeomDataTex')![0]!]!);
          expect(fboTex).toBeDefined();
          expect(rayTex).toBeDefined();
          expect(geomTex).toBeDefined();

          const outRgba = fboTex!.data as Uint8Array;
          const rayData = rayTex!.data as Float32Array;
          const geomData = geomTex!.data as Float32Array;
          const geomCount = uniforms.get('uGeomCount')![0]!;
          const excludeBody = uniforms.get('uExcludeBodyId')![0]!;
          const fmt = uniforms.get('uFormat')![0]!;
          const radialDepth = uniforms.get('uRadialDepth')![0]! !== 0;
          const groundEn = uniforms.get('uGroundEnabled')![0]! !== 0;
          const groundYM = uniforms.get('uGroundYM')![0]!;
          const tapeCount = uniforms.get('uTapeCount')![0]!;
          const tapeMeta =
            tapeCount > 0
              ? (textures.get(texUnits[uniforms.get('uTapeMetaTex')![0]!]!)!.data as Float32Array)
              : undefined;
          const tapeSegs =
            tapeCount > 0
              ? (textures.get(texUnits[uniforms.get('uTapeSegTex')![0]!]!)!.data as Float32Array)
              : undefined;
          const [ox, oy, oz] = uniforms.get('uCamOriginJ')!;
          const [fx, fy, fz] = uniforms.get('uCamFwdJ')!;
          const [rxU, ryU, rzU] = uniforms.get('uCamRightJ')!;
          const [ux, uy, uz] = uniforms.get('uCamUpJ')!;
          const nearM = uniforms.get('uNearM')![0]!;
          const farM = uniforms.get('uFarM')![0]!;
          const farMm = uniforms.get('uFarMm')![0]!;

          const sunLen = Math.hypot(0.35, 0.85, 0.4);
          const sunX = 0.35 / sunLen;
          const sunY = 0.85 / sunLen;
          const sunZ = 0.4 / sunLen;
          const f32Arr = new Float32Array(1);
          const u8View = new Uint8Array(f32Arr.buffer);

          for (let py = 0; py < vpH; py += 1) {
            for (let px = 0; px < vpW; px += 1) {
              const i = py * vpW + px;
              const i4 = i * 4;
              const rlx = rayData[i4]!;
              const rly = rayData[i4 + 1]!;
              const rlz = rayData[i4 + 2]!;
              const vGain = rayData[i4 + 3]!;
              if (vGain < 0) {
                if (fmt === 2) {
                  f32Arr[0] = farMm;
                  outRgba.set(u8View, i4);
                } else {
                  outRgba[i4] = 0;
                  outRgba[i4 + 1] = 0;
                  outRgba[i4 + 2] = 0;
                  outRgba[i4 + 3] = 255;
                }
                continue;
              }
              const dx = f32(fx! * rlz + rxU! * rlx + ux! * rly);
              const dy = f32(fy! * rlz + ryU! * rlx + uy! * rly);
              const dz = f32(fz! * rlz + rzU! * rlx + uz! * rly);
              const tMin = radialDepth ? nearM : f32(nearM / rlz);
              let bestT = radialDepth ? farM : f32(farM / rlz);
              let hitGround = false;
              let hitSlot = -1;
              let hnx = 0;
              let hny = 0;
              let hnz = 0;

              if (groundEn && Math.abs(dz) > 1e-12) {
                const tg = f32((groundYM - oz!) / dz);
                if (tg > tMin && tg < bestT) {
                  bestT = tg;
                  hitGround = true;
                }
              }

              for (let s = 0; s < geomCount; s += 1) {
                const gb = s * 24;
                if ((geomData[gb + 7]! | 0) === excludeBody) continue;
                const grx = f32(geomData[gb]! - ox!);
                const gry = f32(geomData[gb + 1]! - oy!);
                const grz = f32(geomData[gb + 2]! - oz!);
                const rad = geomData[gb + 3]!;
                const proj = f32(grx * dx + gry * dy + grz * dz);
                if (proj < -rad || proj > bestT + rad) continue;
                if (grx * grx + gry * gry + grz * grz - proj * proj > rad * rad) continue;

                const r00 = geomData[gb + 4]!;
                const r01 = geomData[gb + 5]!;
                const r02 = geomData[gb + 6]!;
                const r10 = geomData[gb + 8]!;
                const r11 = geomData[gb + 9]!;
                const r12 = geomData[gb + 10]!;
                const kind = geomData[gb + 11]! | 0;
                const r20 = geomData[gb + 12]!;
                const r21 = geomData[gb + 13]!;
                const r22 = geomData[gb + 14]!;
                const p0 = geomData[gb + 15]!;
                const p1 = geomData[gb + 16]!;
                const p2 = geomData[gb + 17]!;

                const oxL = -(r00 * grx + r10 * gry + r20 * grz);
                const oyL = -(r01 * grx + r11 * gry + r21 * grz);
                const ozL = -(r02 * grx + r12 * gry + r22 * grz);
                const dxL = r00 * dx + r10 * dy + r20 * dz;
                const dyL = r01 * dx + r11 * dy + r21 * dz;
                const dzL = r02 * dx + r12 * dy + r22 * dz;

                let candT = bestT;
                let cnx = 0;
                let cny = 0;
                let cnz = 0;
                let ok = false;
                if (kind === 0) {
                  let enter = tMin;
                  let exit = bestT;
                  ok = true;
                  for (const [o, d, h, ax] of [
                    [oxL, dxL, p0, 0],
                    [oyL, dyL, p1, 1],
                    [ozL, dzL, p2, 2],
                  ] as const) {
                    if (Math.abs(d) < 1e-12) {
                      if (o < -h || o > h) {
                        ok = false;
                        break;
                      }
                    } else {
                      let t1 = (-h - o) / d;
                      let t2 = (h - o) / d;
                      let sign = -1;
                      if (t1 > t2) {
                        const tmp = t1;
                        t1 = t2;
                        t2 = tmp;
                        sign = 1;
                      }
                      if (t1 > enter) {
                        enter = t1;
                        cnx = ax === 0 ? sign : 0;
                        cny = ax === 1 ? sign : 0;
                        cnz = ax === 2 ? sign : 0;
                      }
                      if (t2 < exit) exit = t2;
                      if (enter > exit) {
                        ok = false;
                        break;
                      }
                    }
                  }
                  if (ok && enter > tMin && enter <= bestT) candT = enter;
                  else ok = false;
                } else if (kind === 1) {
                  const b = oxL * dxL + oyL * dyL + ozL * dzL;
                  const c = oxL * oxL + oyL * oyL + ozL * ozL - p0 * p0;
                  const disc = b * b - c;
                  if (disc >= 0) {
                    const sq = Math.sqrt(disc);
                    let t = -b - sq;
                    if (t <= tMin) t = -b + sq;
                    if (t > tMin && t <= bestT) {
                      candT = t;
                      cnx = (oxL + t * dxL) / p0;
                      cny = (oyL + t * dyL) / p0;
                      cnz = (ozL + t * dzL) / p0;
                      ok = true;
                    }
                  }
                } else if (kind === 2) {
                  let bt = bestT;
                  const a = dxL * dxL + dyL * dyL;
                  if (a > 1e-12) {
                    const b = oxL * dxL + oyL * dyL;
                    const c = oxL * oxL + oyL * oyL - p0 * p0;
                    const disc = b * b - a * c;
                    if (disc >= 0) {
                      const sq = Math.sqrt(disc);
                      const t0 = (-b - sq) / a;
                      const t1 = (-b + sq) / a;
                      if (t0 > tMin && t0 < bt && Math.abs(ozL + t0 * dzL) <= p1) {
                        bt = t0;
                        candT = t0;
                        cnx = (oxL + t0 * dxL) / p0;
                        cny = (oyL + t0 * dyL) / p0;
                        cnz = 0;
                        ok = true;
                      } else if (t1 > tMin && t1 < bt && Math.abs(ozL + t1 * dzL) <= p1) {
                        bt = t1;
                        candT = t1;
                        cnx = (oxL + t1 * dxL) / p0;
                        cny = (oyL + t1 * dyL) / p0;
                        cnz = 0;
                        ok = true;
                      }
                    }
                  }
                  if (Math.abs(dzL) > 1e-12) {
                    for (const sg of [-1, 1] as const) {
                      const tc = (sg * p1 - ozL) / dzL;
                      if (tc > tMin && tc < bt) {
                        const pxH = oxL + tc * dxL;
                        const pyH = oyL + tc * dyL;
                        if (pxH * pxH + pyH * pyH <= p0 * p0) {
                          bt = tc;
                          candT = tc;
                          cnx = 0;
                          cny = 0;
                          cnz = sg;
                          ok = true;
                        }
                      }
                    }
                  }
                } else {
                  let bt = bestT;
                  const a = dxL * dxL + dyL * dyL;
                  if (a > 1e-12) {
                    const b = oxL * dxL + oyL * dyL;
                    const c = oxL * oxL + oyL * oyL - p0 * p0;
                    const disc = b * b - a * c;
                    if (disc >= 0) {
                      const tc = (-b - Math.sqrt(disc)) / a;
                      if (tc > tMin && tc < bt && Math.abs(ozL + tc * dzL) <= p1) {
                        bt = tc;
                        candT = tc;
                        cnx = (oxL + tc * dxL) / p0;
                        cny = (oyL + tc * dyL) / p0;
                        cnz = 0;
                        ok = true;
                      }
                    }
                  }
                  for (const cz of [-p1, p1]) {
                    const ozS = ozL - cz;
                    const b = oxL * dxL + oyL * dyL + ozS * dzL;
                    const c = oxL * oxL + oyL * oyL + ozS * ozS - p0 * p0;
                    const disc = b * b - c;
                    if (disc >= 0) {
                      const sq = Math.sqrt(disc);
                      let t = -b - sq;
                      if (t <= tMin) t = -b + sq;
                      if (t > tMin && t < bt) {
                        bt = t;
                        candT = t;
                        cnx = (oxL + t * dxL) / p0;
                        cny = (oyL + t * dyL) / p0;
                        cnz = (ozS + t * dzL) / p0;
                        ok = true;
                      }
                    }
                  }
                }
                if (ok && candT < bestT) {
                  bestT = candT;
                  hitGround = false;
                  hitSlot = s;
                  hnx = cnx;
                  hny = cny;
                  hnz = cnz;
                }
              }

              if (fmt === 2) {
                f32Arr[0] =
                  !hitGround && hitSlot < 0
                    ? farMm
                    : radialDepth
                      ? bestT * 1000
                      : bestT * rlz * 1000;
                outRgba.set(u8View, i4);
                continue;
              }

              let outR = 20;
              let outG = 26;
              let outB = 36;
              const checkTapes = (
                mx: number,
                my: number,
                mz: number,
              ): [number, number, number] | null => {
                if (tapeMeta === undefined || tapeSegs === undefined) return null;
                for (let ti = tapeCount - 1; ti >= 0; ti -= 1) {
                  const mb = ti * 12;
                  if (
                    mx < tapeMeta[mb]! ||
                    mx > tapeMeta[mb + 1]! ||
                    my < tapeMeta[mb + 2]! ||
                    my > tapeMeta[mb + 3]! ||
                    mz < tapeMeta[mb + 4]! ||
                    mz > tapeMeta[mb + 5]!
                  ) {
                    continue;
                  }
                  const first = tapeMeta[mb + 6]! | 0;
                  const segN = tapeMeta[mb + 7]! | 0;
                  const maxSq = tapeMeta[mb + 11]!;
                  for (let si = 0; si < segN; si += 1) {
                    const sb = (first + si) * 8;
                    const ax = tapeSegs[sb]!;
                    const ay = tapeSegs[sb + 1]!;
                    const az = tapeSegs[sb + 2]!;
                    const bx = tapeSegs[sb + 3]!;
                    const by = tapeSegs[sb + 4]!;
                    const bz = tapeSegs[sb + 5]!;
                    const lenSq = tapeSegs[sb + 6]!;
                    let t = 0;
                    if (lenSq > 1e-6) {
                      t = Math.max(
                        0,
                        Math.min(
                          1,
                          ((mx - ax) * (bx - ax) + (my - ay) * (by - ay) + (mz - az) * (bz - az)) /
                            lenSq,
                        ),
                      );
                    }
                    const cx = ax + t * (bx - ax);
                    const cy = ay + t * (by - ay);
                    const cz = az + t * (bz - az);
                    if (Math.abs(my - cy) > 12) continue;
                    if ((mx - cx) ** 2 + (mz - cz) ** 2 <= maxSq) {
                      return [tapeMeta[mb + 8]!, tapeMeta[mb + 9]!, tapeMeta[mb + 10]!];
                    }
                  }
                }
                return null;
              };

              if (hitGround) {
                const gs = 0.35 + 0.65 * Math.max(0, sunY);
                const hxm = ox! + bestT * dx;
                const hzm = -(oy! + bestT * dy);
                const tHit = checkTapes(hxm * 1000, groundYM * 1000, hzm * 1000);
                if (tHit !== null) {
                  outR = Math.min(255, Math.max(0, jsRound(tHit[0] * gs * 255)));
                  outG = Math.min(255, Math.max(0, jsRound(tHit[1] * gs * 255)));
                  outB = Math.min(255, Math.max(0, jsRound(tHit[2] * gs * 255)));
                } else {
                  const chk = ((Math.floor(hxm * 5) + Math.floor(hzm * 5)) & 1) === 0 ? 0.28 : 0.2;
                  const v = Math.min(255, jsRound(chk * gs * 255));
                  outR = v;
                  outG = v;
                  outB = v;
                }
              } else if (hitSlot >= 0) {
                const gb = hitSlot * 24;
                const nJx =
                  geomData[gb + 4]! * hnx + geomData[gb + 5]! * hny + geomData[gb + 6]! * hnz;
                const nJy =
                  geomData[gb + 8]! * hnx + geomData[gb + 9]! * hny + geomData[gb + 10]! * hnz;
                const nJz =
                  geomData[gb + 12]! * hnx + geomData[gb + 13]! * hny + geomData[gb + 14]! * hnz;
                const ndotl = Math.max(0, nJx * sunX + nJz * sunY - nJy * sunZ);
                const shade = 0.35 + 0.65 * ndotl;
                let baseR = geomData[gb + 20]!;
                let baseG = geomData[gb + 21]!;
                let baseB = geomData[gb + 22]!;
                const tHit = checkTapes(
                  (ox! + bestT * dx) * 1000,
                  (oz! + bestT * dz) * 1000,
                  -(oy! + bestT * dy) * 1000,
                );
                if (tHit !== null) {
                  [baseR, baseG, baseB] = tHit;
                }
                const sc = shade * 255;
                outR = Math.min(255, Math.max(0, jsRound(baseR * sc)));
                outG = Math.min(255, Math.max(0, jsRound(baseG * sc)));
                outB = Math.min(255, Math.max(0, jsRound(baseB * sc)));
              }
              if (vGain < 1) {
                outR = jsRound(outR * vGain);
                outG = jsRound(outG * vGain);
                outB = jsRound(outB * vGain);
              }
              if (fmt === 0) {
                const luma = jsRound(0.2126 * outR + 0.7152 * outG + 0.0722 * outB);
                outRgba[i4] = luma;
                outRgba[i4 + 1] = luma;
                outRgba[i4 + 2] = luma;
                outRgba[i4 + 3] = 255;
              } else {
                outRgba[i4] = outR;
                outRgba[i4 + 1] = outG;
                outRgba[i4 + 2] = outB;
                outRgba[i4 + 3] = 255;
              }
            }
          }
        },
        readPixels: (
          _x: number,
          _y: number,
          w: number,
          h: number,
          _fmt: number,
          _type: number,
          offset: number,
        ) => {
          readPixelsCalls += 1;
          expect(offset).toBe(0);
          expect(boundPbo).not.toBeNull();
          usedPbos.add(boundPbo!);
          const fboTex = textures.get(fboAttachments.get(boundFbo!)!)!;
          const pboBuf = buffers.get(boundPbo!)!;
          pboBuf.bytes.set((fboTex.data as Uint8Array).subarray(0, w * h * 4));
        },
        getBufferSubData: (_target: number, srcOff: number, dst: Uint8Array) => {
          pboReadCalls += 1;
          const pboBuf = buffers.get(boundPbo!)!;
          dst.set(pboBuf.bytes.subarray(srcOff, srcOff + dst.length));
        },
      };

      return {
        provider: () => gl as unknown as WebGL2RenderingContext,
        stats: () => ({
          drawCalls,
          readPixelsCalls,
          pboReadCalls,
          texSubImageCalls,
          usedPbos: usedPbos.size,
        }),
      };
    };

    try {
      // 1) Shader compile failure falls back cleanly to CPU
      const broken = createWebgl2PboHarness({ failCompile: true });
      setWebgl2ContextProviderForTest(broken.provider);
      const fallbackRgb = renderCameraFrame(
        camLargeRgb,
        geoms,
        ground,
        bodyXpos,
        bodyXquat,
        geomXpos,
        geomXmat,
        false,
      ).data as Uint8Array;
      expect(fallbackRgb).toEqual(cpuRgb);
      expect(broken.stats().drawCalls).toBe(0);

      // 2) Active WebGL2-PBO context: threshold gating, dual-PBO ping-pong, and pixel parity
      const harness = createWebgl2PboHarness({});
      setWebgl2ContextProviderForTest(harness.provider);

      // Below threshold -> stays on CPU
      const smallOut = renderCameraFrame(
        camSmall,
        geoms,
        ground,
        bodyXpos,
        bodyXquat,
        geomXpos,
        geomXmat,
        false,
      ).data as Uint8Array;
      expect(smallOut).toEqual(cpuSmall);
      expect(harness.stats().drawCalls).toBe(0);

      // Above threshold -> dispatches to WebGL2-PBO across RGB, Gray, Depth
      const gpuRgb = renderCameraFrame(
        camLargeRgb,
        geoms,
        ground,
        bodyXpos,
        bodyXquat,
        geomXpos,
        geomXmat,
        false,
      ).data as Uint8Array;
      const gpuGray = renderCameraFrame(
        camLargeGray,
        geoms,
        ground,
        bodyXpos,
        bodyXquat,
        geomXpos,
        geomXmat,
        false,
      ).data as Uint8Array;
      const gpuDepth = renderCameraFrame(
        camLargeDepth,
        geoms,
        ground,
        bodyXpos,
        bodyXquat,
        geomXpos,
        geomXmat,
        false,
      ).data as Float32Array;

      const st = harness.stats();
      expect(st.drawCalls).toBe(3);
      expect(st.readPixelsCalls).toBe(3);
      expect(st.pboReadCalls).toBe(3);
      expect(st.usedPbos).toBe(2);
      expect(st.texSubImageCalls).toBeGreaterThanOrEqual(2);

      // Verify pixel-level parity within IEEE-754 float32 quantization tolerance
      // (single checkerboard/silhouette/tape boundary pixels can flip across f32 rounding)
      let rgbOutliers = 0;
      let rgbAbsSum = 0;
      for (let i = 0; i < cpuRgb.length; i += 1) {
        const d = Math.abs(cpuRgb[i]! - gpuRgb[i]!);
        rgbAbsSum += d;
        if (d > 1) rgbOutliers += 1;
      }
      let grayOutliers = 0;
      let grayAbsSum = 0;
      for (let i = 0; i < cpuGray.length; i += 1) {
        const d = Math.abs(cpuGray[i]! - gpuGray[i]!);
        grayAbsSum += d;
        if (d > 1) grayOutliers += 1;
      }
      let depthOutliers = 0;
      let maxInlierDepthDiffMm = 0;
      for (let i = 0; i < cpuDepth.length; i += 1) {
        const d = Math.abs(cpuDepth[i]! - gpuDepth[i]!);
        if (d > 0.25) {
          depthOutliers += 1;
        } else if (d > maxInlierDepthDiffMm) {
          maxInlierDepthDiffMm = d;
        }
      }
      expect(rgbOutliers / cpuRgb.length).toBeLessThan(0.002);
      expect(rgbAbsSum / cpuRgb.length).toBeLessThan(0.05);
      expect(grayOutliers / cpuGray.length).toBeLessThan(0.002);
      expect(grayAbsSum / cpuGray.length).toBeLessThan(0.05);
      expect(depthOutliers / cpuDepth.length).toBeLessThan(0.001);
      expect(maxInlierDepthDiffMm).toBeLessThan(0.25);

      // 3) Context loss triggers clean fallback to CPU on subsequent frames
      const losing = createWebgl2PboHarness({ loseOnSecondDraw: true });
      setWebgl2ContextProviderForTest(losing.provider);
      renderCameraFrame(camLargeRgb, geoms, ground, bodyXpos, bodyXquat, geomXpos, geomXmat, false);
      renderCameraFrame(camLargeRgb, geoms, ground, bodyXpos, bodyXquat, geomXpos, geomXmat, false);
      const afterLoss = renderCameraFrame(
        camLargeRgb,
        geoms,
        ground,
        bodyXpos,
        bodyXquat,
        geomXpos,
        geomXmat,
        false,
      ).data as Uint8Array;
      expect(afterLoss).toEqual(cpuRgb);
      expect(losing.stats().drawCalls).toBe(2);
    } finally {
      setWebgl2ContextProviderForTest(undefined);
    }
  });
});
