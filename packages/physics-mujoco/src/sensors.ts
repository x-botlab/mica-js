import type { ResolvedScene3DPhysicsConfig, Scene3DPose } from '@mica-js/document/scene-3d';
import type {
  ModelBeaconDetection,
  ModelBeaconScan,
  ModelGnssSample,
  ModelMagneticFieldSample,
  ModelScalarFieldSample,
} from '@mica-js/sdk/fused';
import { type PhysicsSensorDebugBeaconLink, type View3DScalarFalloff } from '@mica-js/sdk/view3d';
import {
  micaVectorToMujoco,
  mujocoQuatToMica,
  mujocoVectorToMica,
  wxyzToXyzw,
  type QuaternionXyzw,
} from './coords.js';

export function rotateVecByXyzw(
  [qx, qy, qz, qw]: QuaternionXyzw,
  [vx, vy, vz]: readonly [number, number, number],
): readonly [number, number, number] {
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return [
    vx + qw * tx + (qy * tz - qz * ty),
    vy + qw * ty + (qz * tx - qx * tz),
    vz + qw * tz + (qx * ty - qy * tx),
  ];
}

export function conjugateQuat([x, y, z, w]: QuaternionXyzw): QuaternionXyzw {
  return [-x, -y, -z, w];
}

export function multiplyQuats(a: QuaternionXyzw, b: QuaternionXyzw): QuaternionXyzw {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  const x = aw * bx + ax * bw + ay * bz - az * by;
  const y = aw * by - ax * bz + ay * bw + az * bx;
  const z = aw * bz + ax * by - ay * bx + az * bw;
  const w = aw * bw - ax * bx - ay * by - az * bz;
  const norm = Math.hypot(x, y, z, w);
  return norm > 0 && Number.isFinite(norm)
    ? [x / norm, y / norm, z / norm, w / norm]
    : [0, 0, 0, 1];
}

/** Reads a body's live world pose in Mica metres and XYZW quaternion from MuJoCo `xpos` / `xquat`. */
export function readBodyWorldMicaM(
  xpos: Float64Array,
  xquat: Float64Array,
  mjBodyId: number,
): {
  readonly posM: readonly [number, number, number];
  readonly quat: QuaternionXyzw;
} {
  const pBase = mjBodyId * 3;
  const qBase = mjBodyId * 4;
  const posM = mujocoVectorToMica([xpos[pBase] ?? 0, xpos[pBase + 1] ?? 0, xpos[pBase + 2] ?? 0]);
  const quat = mujocoQuatToMica(
    wxyzToXyzw([
      xquat[qBase] ?? 1,
      xquat[qBase + 1] ?? 0,
      xquat[qBase + 2] ?? 0,
      xquat[qBase + 3] ?? 0,
    ]),
  );
  return { posM, quat };
}

/** Computes a local pose attached to a MuJoCo body in Mica world metres + XYZW quaternion. */
export function readAttachmentWorldMicaM(
  xpos: Float64Array,
  xquat: Float64Array,
  mjBodyId: number,
  localPose: Scene3DPose,
): {
  readonly posM: readonly [number, number, number];
  readonly quat: QuaternionXyzw;
} {
  const body = readBodyWorldMicaM(xpos, xquat, mjBodyId);
  const offsetM = rotateVecByXyzw(body.quat, [
    localPose.positionMm[0] / 1000,
    localPose.positionMm[1] / 1000,
    localPose.positionMm[2] / 1000,
  ]);
  return {
    posM: [body.posM[0] + offsetM[0], body.posM[1] + offsetM[1], body.posM[2] + offsetM[2]],
    quat: multiplyQuats(body.quat, localPose.orientation),
  };
}

// µ0 / (4π) = 1e-7 T·m/A = 0.1 µT·m/A
const BIOT_SAVART_UT_M_PER_A = 0.1;
const WIRE_SOFTEN_R2_M2 = 1e-6; // r0 = 1 mm
const DIPOLE_SOFTEN_R2_M2 = 4e-6; // r0 = 2 mm

/** Exact finite straight current segment magnetic flux density in µT. */
export function evalBiotSavartSegmentUt(
  p1M: readonly [number, number, number],
  p2M: readonly [number, number, number],
  currentA: number,
  sensorPosM: readonly [number, number, number],
): readonly [number, number, number] {
  if (currentA === 0) return [0, 0, 0];
  const lx = p2M[0] - p1M[0];
  const ly = p2M[1] - p1M[1];
  const lz = p2M[2] - p1M[2];
  const len = Math.hypot(lx, ly, lz);
  if (len <= 1e-9) return [0, 0, 0];
  const hx = lx / len;
  const hy = ly / len;
  const hz = lz / len;

  const r1x = sensorPosM[0] - p1M[0];
  const r1y = sensorPosM[1] - p1M[1];
  const r1z = sensorPosM[2] - p1M[2];
  const r2x = sensorPosM[0] - p2M[0];
  const r2y = sensorPosM[1] - p2M[1];
  const r2z = sensorPosM[2] - p2M[2];

  // Cross product h × r1
  const cx = hy * r1z - hz * r1y;
  const cy = hz * r1x - hx * r1z;
  const cz = hx * r1y - hy * r1x;
  const d2 = cx * cx + cy * cy + cz * cz;

  const dot1 = r1x * hx + r1y * hy + r1z * hz;
  const dot2 = r2x * hx + r2y * hy + r2z * hz;
  const r1Norm = Math.sqrt(r1x * r1x + r1y * r1y + r1z * r1z + WIRE_SOFTEN_R2_M2);
  const r2Norm = Math.sqrt(r2x * r2x + r2y * r2y + r2z * r2z + WIRE_SOFTEN_R2_M2);
  const scale =
    (BIOT_SAVART_UT_M_PER_A * currentA * (dot1 / r1Norm - dot2 / r2Norm)) /
    (d2 + WIRE_SOFTEN_R2_M2);
  return [cx * scale, cy * scale, cz * scale];
}

/** 3D point magnetic dipole flux density in µT. */
export function evalDipoleUt(
  magnetPosM: readonly [number, number, number],
  momentAm2: readonly [number, number, number],
  sensorPosM: readonly [number, number, number],
): readonly [number, number, number] {
  const rx = sensorPosM[0] - magnetPosM[0];
  const ry = sensorPosM[1] - magnetPosM[1];
  const rz = sensorPosM[2] - magnetPosM[2];
  const r2 = rx * rx + ry * ry + rz * rz + DIPOLE_SOFTEN_R2_M2;
  const invR = 1 / Math.sqrt(r2);
  const invR3 = invR * invR * invR;
  const invR5 = invR3 * invR * invR;
  const mDotR = momentAm2[0] * rx + momentAm2[1] * ry + momentAm2[2] * rz;
  const coeff3 = 3 * mDotR * invR5;
  return [
    BIOT_SAVART_UT_M_PER_A * (coeff3 * rx - momentAm2[0] * invR3),
    BIOT_SAVART_UT_M_PER_A * (coeff3 * ry - momentAm2[1] * invR3),
    BIOT_SAVART_UT_M_PER_A * (coeff3 * rz - momentAm2[2] * invR3),
  ];
}

export interface LiveMagneticPathSource {
  readonly mjBodyId: number;
  readonly channel: string;
  readonly pointsM: readonly (readonly [number, number, number])[];
  readonly closed: boolean;
  readonly currentA: number;
}

export interface LiveMagnetSource {
  readonly mjBodyId: number;
  readonly channel: string;
  readonly pose: Scene3DPose;
  readonly momentAm2: readonly [number, number, number];
}

export interface LiveMagneticSensorEntry {
  readonly mjBodyId: number;
  readonly pose: Scene3DPose;
  readonly channel: string;
  readonly includeEarthField: boolean;
  readonly noiseStdUt: number;
  readonly seed: number;
  sampleNoise: () => number;
}

export function evaluateMagneticSensor(
  sensor: LiveMagneticSensorEntry,
  pathsByChannel: ReadonlyMap<string, readonly LiveMagneticPathSource[]>,
  magnetsByChannel: ReadonlyMap<string, readonly LiveMagnetSource[]>,
  earthFieldUt: readonly [number, number, number],
  xpos: Float64Array,
  xquat: Float64Array,
  isBodyActive?: (mjBodyId: number) => boolean,
): ModelMagneticFieldSample {
  const sensorWorld = readAttachmentWorldMicaM(xpos, xquat, sensor.mjBodyId, sensor.pose);
  let bxW = sensor.channel === 'dc' && sensor.includeEarthField ? earthFieldUt[0] : 0;
  let byW = sensor.channel === 'dc' && sensor.includeEarthField ? earthFieldUt[1] : 0;
  let bzW = sensor.channel === 'dc' && sensor.includeEarthField ? earthFieldUt[2] : 0;

  const paths = pathsByChannel.get(sensor.channel);
  if (paths !== undefined) {
    for (const path of paths) {
      if (path.currentA === 0 || path.pointsM.length < 2) continue;
      if (path.mjBodyId !== 0 && isBodyActive !== undefined && !isBodyActive(path.mjBodyId)) {
        continue;
      }
      const body = readBodyWorldMicaM(xpos, xquat, path.mjBodyId);
      const worldPts = path.pointsM.map((localPt) => {
        const rot = rotateVecByXyzw(body.quat, localPt);
        return [body.posM[0] + rot[0], body.posM[1] + rot[1], body.posM[2] + rot[2]] as const;
      });
      const count = worldPts.length;
      const segCount = path.closed ? count : count - 1;
      for (let i = 0; i < segCount; i += 1) {
        const b = evalBiotSavartSegmentUt(
          worldPts[i]!,
          worldPts[(i + 1) % count]!,
          path.currentA,
          sensorWorld.posM,
        );
        bxW += b[0];
        byW += b[1];
        bzW += b[2];
      }
    }
  }

  const magnets = magnetsByChannel.get(sensor.channel);
  if (magnets !== undefined) {
    for (const magnet of magnets) {
      if (isBodyActive !== undefined && !isBodyActive(magnet.mjBodyId)) continue;
      const magWorld = readAttachmentWorldMicaM(xpos, xquat, magnet.mjBodyId, magnet.pose);
      const momentW = rotateVecByXyzw(magWorld.quat, magnet.momentAm2);
      const b = evalDipoleUt(magWorld.posM, momentW, sensorWorld.posM);
      bxW += b[0];
      byW += b[1];
      bzW += b[2];
    }
  }

  const localB = rotateVecByXyzw(conjugateQuat(sensorWorld.quat), [bxW, byW, bzW]);
  const std = sensor.noiseStdUt;
  const fx = localB[0] + (std > 0 ? sensor.sampleNoise() * std : 0);
  const fy = localB[1] + (std > 0 ? sensor.sampleNoise() * std : 0);
  const fz = localB[2] + (std > 0 ? sensor.sampleNoise() * std : 0);
  return {
    fieldUt: [fx, fy, fz],
    magnitudeUt: Math.hypot(fx, fy, fz),
  };
}

// Sky occlusion hemisphere directions in Mica coordinates (+Y up):
// 1 zenith (+Y) + 7 rays at 45° elevation evenly spaced around azimuth.
const SKY_RAY_DIRS_MICA: readonly (readonly [number, number, number])[] = (() => {
  const dirs: (readonly [number, number, number])[] = [[0, 1, 0]];
  const elev = Math.SQRT1_2;
  for (let i = 0; i < 7; i += 1) {
    const az = (i * 2 * Math.PI) / 7;
    dirs.push([elev * Math.cos(az), elev, elev * Math.sin(az)]);
  }
  return dirs;
})();

const SKY_RAY_DIRS_MUJOCO: readonly [number, number, number][] = SKY_RAY_DIRS_MICA.map((d) => {
  const j = micaVectorToMujoco(d);
  return [j[0], j[1], j[2]];
});

const WGS84_A = 6378137;
const WGS84_E2 = 0.00669437999014;

export interface LiveGnssState {
  readonly mjBodyId: number;
  readonly pose: Scene3DPose;
  readonly horizontalStdM: number;
  readonly verticalStdM: number;
  readonly velocityStdMS: number;
  readonly driftTauSec: number;
  readonly skyOcclusion: boolean;
  readonly seed: number;
  sampleNoise: () => number;
  driftEnuM: [number, number, number];
  prevPosM: readonly [number, number, number] | undefined;
  velMicaMS: [number, number, number];
}

export function stepGnssEntry(
  entry: LiveGnssState,
  stepSec: number,
  xpos: Float64Array,
  xquat: Float64Array,
): void {
  const world = readAttachmentWorldMicaM(xpos, xquat, entry.mjBodyId, entry.pose);
  if (entry.prevPosM !== undefined && stepSec > 0) {
    entry.velMicaMS[0] = (world.posM[0] - entry.prevPosM[0]) / stepSec;
    entry.velMicaMS[1] = (world.posM[1] - entry.prevPosM[1]) / stepSec;
    entry.velMicaMS[2] = (world.posM[2] - entry.prevPosM[2]) / stepSec;
  }
  entry.prevPosM = world.posM;

  if (entry.driftTauSec > 0 && stepSec > 0) {
    const alpha = Math.exp(-stepSec / entry.driftTauSec);
    const sigmaFactor = Math.sqrt(Math.max(0, 1 - alpha * alpha));
    entry.driftEnuM[0] =
      alpha * entry.driftEnuM[0] + entry.horizontalStdM * sigmaFactor * entry.sampleNoise();
    entry.driftEnuM[1] =
      alpha * entry.driftEnuM[1] + entry.horizontalStdM * sigmaFactor * entry.sampleNoise();
    entry.driftEnuM[2] =
      alpha * entry.driftEnuM[2] + entry.verticalStdM * sigmaFactor * entry.sampleNoise();
  } else {
    entry.driftEnuM[0] = entry.horizontalStdM * entry.sampleNoise();
    entry.driftEnuM[1] = entry.horizontalStdM * entry.sampleNoise();
    entry.driftEnuM[2] = entry.verticalStdM * entry.sampleNoise();
  }
}

export function readGnssSample(
  entry: LiveGnssState,
  config: ResolvedScene3DPhysicsConfig,
  xpos: Float64Array,
  xquat: Float64Array,
  castSkyRayJ: (
    originJ: [number, number, number],
    dirJ: [number, number, number],
    excludeBodyId: number,
  ) => boolean,
): ModelGnssSample {
  const world = readAttachmentWorldMicaM(xpos, xquat, entry.mjBodyId, entry.pose);
  const headingRad = (config.geoOrigin.headingDeg * Math.PI) / 180;
  const cosH = Math.cos(headingRad);
  const sinH = Math.sin(headingRad);

  const trueEastM = world.posM[0] * cosH - world.posM[2] * sinH;
  const trueNorthM = -world.posM[0] * sinH - world.posM[2] * cosH;
  const trueUpM = world.posM[1];

  let openRays = SKY_RAY_DIRS_MUJOCO.length;
  if (entry.skyOcclusion) {
    const jPos = micaVectorToMujoco(world.posM);
    const originJ: [number, number, number] = [jPos[0], jPos[1], jPos[2]];
    openRays = 0;
    for (const dirJ of SKY_RAY_DIRS_MUJOCO) {
      if (!castSkyRayJ(originJ, dirJ, entry.mjBodyId)) {
        openRays += 1;
      }
    }
  }

  const satellites = Math.round((openRays / SKY_RAY_DIRS_MUJOCO.length) * 12);
  const fix: 0 | 1 | 2 = satellites < 4 ? 0 : satellites >= 8 ? 2 : 1;
  const hdop =
    satellites <= 0 ? 99.9 : Number(Math.min(50, 8 / Math.max(1, satellites)).toFixed(2));
  const noiseScale = fix === 0 ? 0 : Math.max(1, hdop);

  const measEastM = trueEastM + entry.driftEnuM[0] * noiseScale;
  const measNorthM = trueNorthM + entry.driftEnuM[1] * noiseScale;
  const measUpM = trueUpM + entry.driftEnuM[2] * noiseScale;

  const lat0Rad = (config.geoOrigin.latDeg * Math.PI) / 180;
  const sinLat = Math.sin(lat0Rad);
  const cosLat = Math.max(1e-6, Math.abs(Math.cos(lat0Rad)));
  const denom = 1 - WGS84_E2 * sinLat * sinLat;
  const rn = WGS84_A / Math.sqrt(denom);
  const rm = (WGS84_A * (1 - WGS84_E2)) / Math.pow(denom, 1.5);
  const radToDeg = 180 / Math.PI;

  const latDeg = config.geoOrigin.latDeg + (measNorthM / rm) * radToDeg;
  const lonDeg = config.geoOrigin.lonDeg + (measEastM / (rn * cosLat)) * radToDeg;
  const altM = config.geoOrigin.altM + measUpM;

  const vEastRaw = entry.velMicaMS[0] * cosH - entry.velMicaMS[2] * sinH;
  const vNorthRaw = -entry.velMicaMS[0] * sinH - entry.velMicaMS[2] * cosH;
  const vEast =
    vEastRaw + (entry.velocityStdMS > 0 ? entry.velocityStdMS * entry.sampleNoise() : 0);
  const vNorth =
    vNorthRaw + (entry.velocityStdMS > 0 ? entry.velocityStdMS * entry.sampleNoise() : 0);
  const speedMS = Math.hypot(vEast, vNorth);
  const courseDeg = speedMS > 1e-4 ? ((Math.atan2(vEast, vNorth) * 180) / Math.PI + 360) % 360 : 0;

  return {
    fix,
    satellites,
    hdop,
    latDeg,
    lonDeg,
    altM,
    speedMS,
    courseDeg,
    enuM: [measEastM, measNorthM, measUpM],
  };
}

export interface LiveScalarSource {
  readonly mjBodyId: number;
  readonly channel: string;
  readonly pose: Scene3DPose;
  readonly intensity: number;
  readonly falloff: View3DScalarFalloff;
  readonly radiusMm: number;
}

export interface LiveScalarSensorEntry {
  readonly mjBodyId: number;
  readonly channel: string;
  readonly pose: Scene3DPose;
  readonly ambient: number;
  readonly noiseStd: number;
  readonly seed: number;
  sampleNoise: () => number;
}

export function evaluateScalarSensor(
  sensor: LiveScalarSensorEntry,
  sourcesByChannel: ReadonlyMap<string, readonly LiveScalarSource[]>,
  xpos: Float64Array,
  xquat: Float64Array,
  isBodyActive?: (mjBodyId: number) => boolean,
): ModelScalarFieldSample {
  const sensorWorld = readAttachmentWorldMicaM(xpos, xquat, sensor.mjBodyId, sensor.pose);
  let total = sensor.ambient;
  const sources = sourcesByChannel.get(sensor.channel);
  if (sources !== undefined) {
    for (const src of sources) {
      if (isBodyActive !== undefined && !isBodyActive(src.mjBodyId)) continue;
      const srcWorld = readAttachmentWorldMicaM(xpos, xquat, src.mjBodyId, src.pose);
      const dxM = sensorWorld.posM[0] - srcWorld.posM[0];
      const dyM = sensorWorld.posM[1] - srcWorld.posM[1];
      const dzM = sensorWorld.posM[2] - srcWorld.posM[2];
      const rM = Math.hypot(dxM, dyM, dzM);
      const rMm = rM * 1000;
      if (src.falloff === 'gaussian') {
        const u = rMm / src.radiusMm;
        total += src.intensity * Math.exp(-0.5 * u * u);
      } else if (src.falloff === 'linear') {
        total += Math.max(0, src.intensity * (1 - rMm / src.radiusMm));
      } else {
        const r0M = src.radiusMm / 1000;
        total += (src.intensity * (r0M * r0M)) / (rM * rM + r0M * r0M);
      }
    }
  }
  if (sensor.noiseStd > 0) {
    total += sensor.sampleNoise() * sensor.noiseStd;
  }
  return { value: total };
}

export interface LiveBeaconSource {
  readonly instanceId: string;
  readonly beaconId: string;
  readonly mjBodyId: number;
  readonly channel: string;
  readonly pose: Scene3DPose;
  readonly txPowerDbm: number;
  readonly pathLossExp: number;
}

export interface LiveBeaconReceiverEntry {
  readonly instanceId: string;
  readonly mjBodyId: number;
  readonly channel: string;
  readonly pose: Scene3DPose;
  readonly maxRangeMm: number;
  readonly rangeNoiseStdMm: number;
  readonly checkLos: boolean;
  readonly seed: number;
  sampleNoise: () => number;
}

export type BeaconLosCheck = (
  originJ: [number, number, number],
  dirJ: [number, number, number],
  distM: number,
  rxBodyId: number,
  beaconBodyId: number,
) => boolean;

function visitBeaconCandidates(
  receiver: LiveBeaconReceiverEntry,
  beaconsByChannel: ReadonlyMap<string, readonly LiveBeaconSource[]>,
  xpos: Float64Array,
  xquat: Float64Array,
  hasLineOfSight: BeaconLosCheck,
  isBodyActive: ((mjBodyId: number) => boolean) | undefined,
  onCandidate: (info: {
    readonly beacon: LiveBeaconSource;
    readonly rxPosM: readonly [number, number, number];
    readonly bPosM: readonly [number, number, number];
    readonly invRxQuat: QuaternionXyzw;
    readonly dxM: number;
    readonly dyM: number;
    readonly dzM: number;
    readonly distM: number;
    readonly lineOfSight: boolean;
  }) => void,
): void {
  const rxWorld = readAttachmentWorldMicaM(xpos, xquat, receiver.mjBodyId, receiver.pose);
  const invRxQuat = conjugateQuat(rxWorld.quat);
  const originJVec = micaVectorToMujoco(rxWorld.posM);
  const originJ: [number, number, number] = [originJVec[0], originJVec[1], originJVec[2]];

  const candidates = beaconsByChannel.get(receiver.channel);
  if (candidates === undefined) return;
  for (const beacon of candidates) {
    if (beacon.instanceId === receiver.instanceId) continue;
    if (isBodyActive !== undefined && !isBodyActive(beacon.mjBodyId)) continue;
    const bWorld = readAttachmentWorldMicaM(xpos, xquat, beacon.mjBodyId, beacon.pose);
    const dxM = bWorld.posM[0] - rxWorld.posM[0];
    const dyM = bWorld.posM[1] - rxWorld.posM[1];
    const dzM = bWorld.posM[2] - rxWorld.posM[2];
    const distM = Math.hypot(dxM, dyM, dzM);
    if (distM * 1000 > receiver.maxRangeMm) continue;

    let lineOfSight = true;
    if (receiver.checkLos && distM > 1e-4) {
      const dirJVec = micaVectorToMujoco([dxM / distM, dyM / distM, dzM / distM]);
      lineOfSight = hasLineOfSight(
        originJ,
        [dirJVec[0], dirJVec[1], dirJVec[2]],
        distM,
        receiver.mjBodyId,
        beacon.mjBodyId,
      );
    }

    onCandidate({
      beacon,
      rxPosM: rxWorld.posM,
      bPosM: bWorld.posM,
      invRxQuat,
      dxM,
      dyM,
      dzM,
      distM,
      lineOfSight,
    });
  }
}

export function evaluateBeaconReceiver(
  receiver: LiveBeaconReceiverEntry,
  beaconsByChannel: ReadonlyMap<string, readonly LiveBeaconSource[]>,
  xpos: Float64Array,
  xquat: Float64Array,
  hasLineOfSight: BeaconLosCheck,
  isBodyActive?: (mjBodyId: number) => boolean,
): ModelBeaconScan {
  const detections: ModelBeaconDetection[] = [];
  visitBeaconCandidates(
    receiver,
    beaconsByChannel,
    xpos,
    xquat,
    hasLineOfSight,
    isBodyActive,
    ({ beacon, invRxQuat, dxM, dyM, dzM, distM, lineOfSight }) => {
      const distMm = distM * 1000;
      const localDelta = rotateVecByXyzw(invRxQuat, [dxM, dyM, dzM]);
      const horiz = Math.hypot(localDelta[0], localDelta[2]);
      const azimuthDeg =
        distM > 1e-9 ? (Math.atan2(localDelta[0], localDelta[2]) * 180) / Math.PI : 0;
      const elevationDeg = distM > 1e-9 ? (Math.atan2(localDelta[1], horiz) * 180) / Math.PI : 0;
      const rssiDbm =
        beacon.txPowerDbm -
        10 * beacon.pathLossExp * Math.log10(Math.max(0.05, distM)) -
        (lineOfSight ? 0 : 12);
      const measuredMm = Math.max(
        0,
        distMm +
          (receiver.rangeNoiseStdMm > 0 ? receiver.sampleNoise() * receiver.rangeNoiseStdMm : 0),
      );
      detections.push({
        beaconId: beacon.beaconId,
        instanceId: beacon.instanceId,
        distanceMm: measuredMm,
        azimuthDeg,
        elevationDeg,
        rssiDbm,
        lineOfSight,
      });
    },
  );

  detections.sort((a, b) => a.distanceMm - b.distanceMm);
  return { detections };
}

/** Collects noiseless receiver-to-beacon LOS links in world mm for 3D debug overlays. */
export function evaluateBeaconReceiverDebugLinks(
  receiverInstanceId: string,
  receiverId: string,
  receiver: LiveBeaconReceiverEntry,
  beaconsByChannel: ReadonlyMap<string, readonly LiveBeaconSource[]>,
  xpos: Float64Array,
  xquat: Float64Array,
  hasLineOfSight: BeaconLosCheck,
  out: PhysicsSensorDebugBeaconLink[],
  isBodyActive?: (mjBodyId: number) => boolean,
): void {
  visitBeaconCandidates(
    receiver,
    beaconsByChannel,
    xpos,
    xquat,
    hasLineOfSight,
    isBodyActive,
    ({ beacon, rxPosM, bPosM, distM, lineOfSight }) => {
      out.push({
        receiverInstanceId,
        receiverId,
        beaconId: beacon.beaconId,
        pointsMm: [
          rxPosM[0] * 1000,
          rxPosM[1] * 1000,
          rxPosM[2] * 1000,
          bPosM[0] * 1000,
          bPosM[1] * 1000,
          bPosM[2] * 1000,
        ],
        los: lineOfSight,
        distanceMm: distM * 1000,
      });
    },
  );
}
