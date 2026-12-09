import type {
  ResolvedScene3DPhysicsConfig,
  Scene3DDocument,
  Scene3DPose,
} from '@mica-js/document/scene-3d';
import type {
  ModelBeaconScan,
  ModelCameraFrame,
  ModelContactSample,
  ModelEncoderSample,
  ModelForceTorqueSample,
  ModelGnssSample,
  ModelImuSample,
  ModelMagneticFieldSample,
  ModelPhysicsBridge,
  ModelRayArraySample,
  ModelSampleRayHit,
  ModelScalarFieldSample,
  ModelWeldState,
} from '../fused/model.js';
import type { View3DPlacement, View3DPoint, View3DRasterTexture } from './types.js';

export type PhysicsRuntimeErrorCode =
  | 'physics/unknown-handle'
  | 'physics/diverged'
  | 'physics/engine-load-failed'
  | 'physics/missing-mass';

export class PhysicsRuntimeError extends Error {
  readonly code: PhysicsRuntimeErrorCode;
  readonly instanceId?: string;

  constructor(code: PhysicsRuntimeErrorCode, message: string, instanceId?: string) {
    super(message);
    this.name = 'PhysicsRuntimeError';
    this.code = code;
    if (instanceId !== undefined) {
      this.instanceId = instanceId;
    }
  }
}

export interface PhysicsSensorDebugCameraRef {
  readonly instanceId: string;
  readonly cameraId: string;
}

export interface PhysicsSensorDebugRequest {
  readonly rayArrays?: boolean;
  readonly dynamicWelds?: boolean;
  readonly beacons?: boolean;
  readonly forceTorque?: boolean;
  readonly cameras?: readonly PhysicsSensorDebugCameraRef[];
}

export interface PhysicsSensorDebugRayArray {
  readonly instanceId: string;
  readonly rayArrayId: string;
  readonly originMm: readonly [number, number, number];
  /** Packed hit/max-range endpoints in world mm (`[x, y, z] × rayCount`). */
  readonly endpointsMm: Float32Array;
  readonly hits: Uint8Array;
}

export interface PhysicsSensorDebugWeld {
  readonly instanceId: string;
  readonly weldId: string;
  readonly engaged: boolean;
  readonly attached: boolean;
  readonly pulling?: boolean;
  readonly anchorMm: readonly [number, number, number];
  readonly targetMm?: readonly [number, number, number];
}

export interface PhysicsSensorDebugBeaconLink {
  readonly receiverInstanceId: string;
  readonly receiverId: string;
  readonly beaconId: string;
  /** Packed line segment endpoints `[rxX, rxY, rxZ, bxX, bxY, bxZ]` in world mm. */
  readonly pointsMm: readonly [number, number, number, number, number, number];
  readonly los: boolean;
  readonly distanceMm: number;
}

export interface PhysicsSensorDebugForceTorque {
  readonly instanceId: string;
  readonly sensorId: string;
  readonly originMm: readonly [number, number, number];
  readonly forceWorldN: readonly [number, number, number];
  readonly torqueNm: readonly [number, number, number];
}

export interface PhysicsSensorDebugCameraFrame {
  readonly instanceId: string;
  readonly cameraId: string;
  readonly width: number;
  readonly height: number;
  readonly format: 'gray' | 'rgb' | 'depth';
  readonly nearMm: number;
  readonly farMm: number;
  readonly data: Uint8Array | Float32Array;
}

export interface PhysicsSensorDebugSnapshot {
  readonly simTimeMs: number;
  readonly rayArrays?: readonly PhysicsSensorDebugRayArray[];
  readonly dynamicWelds?: readonly PhysicsSensorDebugWeld[];
  readonly beaconLinks?: readonly PhysicsSensorDebugBeaconLink[];
  readonly forceTorques?: readonly PhysicsSensorDebugForceTorque[];
  readonly cameras?: readonly PhysicsSensorDebugCameraFrame[];
}

export interface PhysicsWorldPoseFrame {
  /** Body world poses in compilation order: `[pxMm, pyMm, pzMm, qx, qy, qz, qw] × bodyCount`. */
  readonly bodyPoses: Float32Array;
  /** Elapsed simulation time in milliseconds when this frame was captured. */
  readonly simTimeMs?: number;
  /** Merged center of mass per body in world mm (`[cxMm, cyMm, czMm] × bodyCount`). */
  readonly bodyComs?: Float32Array;
  /** Active contact normal forces in world mm (`[pxMm, pyMm, pzMm, nx, ny, nz, forceN] × count`). */
  readonly contactForces?: Float32Array;
}

export interface PhysicsExternalWrench {
  readonly instanceId: string;
  readonly bodyId: string;
  readonly forceN?: readonly [number, number, number];
  readonly torqueNm?: readonly [number, number, number];
  readonly localPointMm?: readonly [number, number, number];
  /** Optional duration in simulation ms (defaults to the current step when omitted). */
  readonly durationMs?: number;
}

export interface CompiledPhysicsScene {
  readonly document: Scene3DDocument;
  readonly config: ResolvedScene3DPhysicsConfig;
  readonly placements: ReadonlyMap<string, View3DPlacement>;
  readonly simulationSeed?: number;
  readonly groundRaster?: View3DRasterTexture;
}

export interface PhysicsWorld {
  readonly bodyCount: number;
  bodyIndex(instanceId: string, bodyId: string): number | undefined;
  setActuator(instanceId: string, actuatorId: string, command: number): void;
  applyExternalWrench(wrench: PhysicsExternalWrench): void;
  readImu(instanceId: string, imuId: string): ModelImuSample;
  readEncoder(instanceId: string, encoderId: string): ModelEncoderSample;
  readSampleRay(instanceId: string, rayId: string): ModelSampleRayHit;
  readContact(instanceId: string, sensorId: string): ModelContactSample;
  readMagneticField?(instanceId: string, sensorId: string): ModelMagneticFieldSample;
  readGnss?(instanceId: string, gnssId: string): ModelGnssSample;
  readCamera?(instanceId: string, cameraId: string): ModelCameraFrame;
  readRayArray?(instanceId: string, arrayId: string): ModelRayArraySample;
  readForceTorque?(instanceId: string, sensorId: string): ModelForceTorqueSample;
  setWeld?(instanceId: string, weldId: string, engaged: boolean): ModelWeldState;
  readWeld?(instanceId: string, weldId: string): ModelWeldState;
  readScalarField?(instanceId: string, sensorId: string): ModelScalarFieldSample;
  readBeacon?(instanceId: string, receiverId: string): ModelBeaconScan;
  step(stepSec: number, substeps: number): void;
  snapshotPoses(
    out?: Float32Array,
    options?: { readonly includeDebug?: boolean },
  ): PhysicsWorldPoseFrame;
  snapshotSensorDebug?(request: PhysicsSensorDebugRequest): PhysicsSensorDebugSnapshot;
  reset(): void;
  dispose(): void;
}

export interface PhysicsEngine {
  readonly name: string;
  compile(scene: CompiledPhysicsScene): Promise<PhysicsWorld>;
}

/**
 * Creates a synchronous per-instance `ModelPhysicsBridge` enforcing handle isolation:
 * a model may only actuate or read physics resources declared by its own `View3DPlacement`.
 */
export function createInstancePhysicsBridge(
  world: PhysicsWorld,
  instanceId: string,
  placement: View3DPlacement,
): ModelPhysicsBridge {
  const actuators = new Set(placement.actuators.map(({ id }) => id));
  const imus = new Set(placement.imus.map(({ id }) => id));
  const encoders = new Set(placement.encoders.map(({ id }) => id));
  const rays = new Set(placement.sampleRays.map(({ id }) => id));
  const contacts = new Set(placement.contactSensors.map(({ id }) => id));
  const magneticSensors = new Set((placement.magneticSensors ?? []).map(({ id }) => id));
  const gnssSensors = new Set((placement.gnssSensors ?? []).map(({ id }) => id));
  const cameras = new Set((placement.cameras ?? []).map(({ id }) => id));
  const rayArrays = new Set((placement.rayArrays ?? []).map(({ id }) => id));
  const forceTorqueSensors = new Set((placement.forceTorqueSensors ?? []).map(({ id }) => id));
  const dynamicWelds = new Set((placement.dynamicWelds ?? []).map(({ id }) => id));
  const scalarSensors = new Set((placement.scalarSensors ?? []).map(({ id }) => id));
  const beaconReceivers = new Set((placement.beaconReceivers ?? []).map(({ id }) => id));

  function requireHandle(set: ReadonlySet<string>, kind: string, id: string) {
    if (!set.has(id)) {
      throw new PhysicsRuntimeError(
        'physics/unknown-handle',
        `Instance "${instanceId}" has no registered ${kind} "${id}".`,
        instanceId,
      );
    }
  }

  const bridge: ModelPhysicsBridge = {
    setActuator(actuatorId, command) {
      requireHandle(actuators, 'actuator', actuatorId);
      if (!Number.isFinite(command)) {
        throw new PhysicsRuntimeError(
          'physics/diverged',
          `Actuator "${actuatorId}" on instance "${instanceId}" received non-finite command ${command}.`,
          instanceId,
        );
      }
      world.setActuator(instanceId, actuatorId, command);
    },
    readImu(imuId) {
      requireHandle(imus, 'imu', imuId);
      return world.readImu(instanceId, imuId);
    },
    readEncoder(encoderId) {
      requireHandle(encoders, 'encoder', encoderId);
      return world.readEncoder(instanceId, encoderId);
    },
    readSampleRay(rayId) {
      requireHandle(rays, 'sampleRay', rayId);
      return world.readSampleRay(instanceId, rayId);
    },
    readContact(sensorId) {
      requireHandle(contacts, 'contactSensor', sensorId);
      return world.readContact(instanceId, sensorId);
    },
    readMagneticField(sensorId) {
      requireHandle(magneticSensors, 'magneticSensor', sensorId);
      if (world.readMagneticField === undefined) {
        throw new PhysicsRuntimeError(
          'physics/unknown-handle',
          `Physics engine does not support magnetic sensors.`,
          instanceId,
        );
      }
      return world.readMagneticField(instanceId, sensorId);
    },
    readGnss(gnssId) {
      requireHandle(gnssSensors, 'gnss', gnssId);
      if (world.readGnss === undefined) {
        throw new PhysicsRuntimeError(
          'physics/unknown-handle',
          `Physics engine does not support GNSS sensors.`,
          instanceId,
        );
      }
      return world.readGnss(instanceId, gnssId);
    },
    readCamera(cameraId) {
      requireHandle(cameras, 'camera', cameraId);
      if (world.readCamera === undefined) {
        throw new PhysicsRuntimeError(
          'physics/unknown-handle',
          `Physics engine does not support camera sensors.`,
          instanceId,
        );
      }
      return world.readCamera(instanceId, cameraId);
    },
    readRayArray(arrayId) {
      requireHandle(rayArrays, 'rayArray', arrayId);
      if (world.readRayArray === undefined) {
        throw new PhysicsRuntimeError(
          'physics/unknown-handle',
          'Physics engine does not support rayArray sensors.',
          instanceId,
        );
      }
      return world.readRayArray(instanceId, arrayId);
    },
    readForceTorque(sensorId) {
      requireHandle(forceTorqueSensors, 'forceTorqueSensor', sensorId);
      if (world.readForceTorque === undefined) {
        throw new PhysicsRuntimeError(
          'physics/unknown-handle',
          'Physics engine does not support force/torque sensors.',
          instanceId,
        );
      }
      return world.readForceTorque(instanceId, sensorId);
    },
    setWeld(weldId, engaged) {
      requireHandle(dynamicWelds, 'dynamicWeld', weldId);
      if (world.setWeld === undefined) {
        throw new PhysicsRuntimeError(
          'physics/unknown-handle',
          'Physics engine does not support dynamic welds.',
          instanceId,
        );
      }
      return world.setWeld(instanceId, weldId, Boolean(engaged));
    },
    readWeld(weldId) {
      requireHandle(dynamicWelds, 'dynamicWeld', weldId);
      if (world.readWeld === undefined) {
        throw new PhysicsRuntimeError(
          'physics/unknown-handle',
          'Physics engine does not support dynamic welds.',
          instanceId,
        );
      }
      return world.readWeld(instanceId, weldId);
    },
    readScalarField(sensorId) {
      requireHandle(scalarSensors, 'scalarSensor', sensorId);
      if (world.readScalarField === undefined) {
        throw new PhysicsRuntimeError(
          'physics/unknown-handle',
          'Physics engine does not support scalar field sensors.',
          instanceId,
        );
      }
      return world.readScalarField(instanceId, sensorId);
    },
    readBeacon(receiverId) {
      requireHandle(beaconReceivers, 'beaconReceiver', receiverId);
      if (world.readBeacon === undefined) {
        throw new PhysicsRuntimeError(
          'physics/unknown-handle',
          'Physics engine does not support beacon receivers.',
          instanceId,
        );
      }
      return world.readBeacon(instanceId, receiverId);
    },
  };
  return Object.freeze(bridge);
}

export type QuaternionXyzw = readonly [x: number, y: number, z: number, w: number];
export type QuaternionWxyz = readonly [w: number, x: number, y: number, z: number];

/** Maps a Mica vector (+Y up) into MuJoCo (+Z up) via proper orthogonal rotation (det = +1). */
export function micaVectorToMujoco(vector: View3DPoint): readonly [number, number, number] {
  return [vector[0], -vector[2], vector[1]];
}

/** Maps a MuJoCo vector (+Z up) back into Mica (+Y up) via proper orthogonal rotation. */
export function mujocoVectorToMica(vector: View3DPoint): readonly [number, number, number] {
  return [vector[0], vector[2], -vector[1]];
}

/** Maps a Mica position in millimetres (+Y up) into MuJoCo metres (+Z up). */
export function micaPointToMujoco(pointMm: View3DPoint): readonly [number, number, number] {
  return [pointMm[0] / 1000, -pointMm[2] / 1000, pointMm[1] / 1000];
}

/** Maps a MuJoCo position in metres (+Z up) back into Mica millimetres (+Y up). */
export function mujocoPointToMica(pointM: View3DPoint): readonly [number, number, number] {
  return [pointM[0] * 1000, pointM[2] * 1000, -pointM[1] * 1000];
}

function normalizeQuaternion([x, y, z, w]: QuaternionXyzw): QuaternionXyzw {
  const norm = Math.hypot(x, y, z, w);
  if (norm === 0 || !Number.isFinite(norm)) return [0, 0, 0, 1];
  return [x / norm, y / norm, z / norm, w / norm];
}

/**
 * Conjugates a Mica unit quaternion `[x, y, z, w]` (+Y up) into the MuJoCo frame (+Z up).
 *
 * Basis rotation `q_MJ = [sqrt(1/2), 0, 0, sqrt(1/2)]` (+90 deg about +X) gives
 * `q_J = q_MJ * q_M * conj(q_MJ) = [x, -z, y, w]`.
 */
export function micaQuatToMujoco([x, y, z, w]: QuaternionXyzw): QuaternionXyzw {
  return normalizeQuaternion([x, -z, y, w]);
}

/** Conjugates a MuJoCo unit quaternion `[x, y, z, w]` (+Z up) back into Mica (+Y up). */
export function mujocoQuatToMica([x, y, z, w]: QuaternionXyzw): QuaternionXyzw {
  return normalizeQuaternion([x, z, -y, w]);
}

/** Converts `[x, y, z, w]` to MuJoCo's `[w, x, y, z]` quaternion order. */
export function xyzwToWxyz([x, y, z, w]: QuaternionXyzw): QuaternionWxyz {
  return [w, x, y, z];
}

/** Converts MuJoCo's `[w, x, y, z]` quaternion order to `[x, y, z, w]`. */
export function wxyzToXyzw([w, x, y, z]: QuaternionWxyz): QuaternionXyzw {
  return [x, y, z, w];
}

/** Maps a Mica pose (mm, +Y up, `[x, y, z, w]`) to MuJoCo units (m, +Z up, `[x, y, z, w]`). */
export function micaPoseToMujoco(pose: Scene3DPose): {
  readonly positionM: readonly [number, number, number];
  readonly orientation: QuaternionXyzw;
} {
  return {
    positionM: micaPointToMujoco(pose.positionMm),
    orientation: micaQuatToMujoco(pose.orientation),
  };
}

/** Maps a MuJoCo pose (m, +Z up, `[x, y, z, w]`) back to Mica units (mm, +Y up, `[x, y, z, w]`). */
export function mujocoPoseToMica(pose: {
  readonly positionM: readonly [number, number, number];
  readonly orientation: QuaternionXyzw;
}): Scene3DPose {
  return {
    positionMm: mujocoPointToMica(pose.positionM),
    orientation: mujocoQuatToMica(pose.orientation),
  };
}
