import type { ResolvedScene3DPhysicsConfig, Scene3DDocument } from '@mica-js/document/scene-3d';
import type {
  ModelBeaconScan,
  ModelBodyState,
  ModelBodyStatePatch,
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
import type { View3DPlacement, View3DRasterTexture } from './types.js';

export const PHYSICS_BODY_FLAG_VISIBLE = 1;
export const PHYSICS_BODY_FLAG_DISCONTINUOUS = 2;

export type PhysicsRuntimeErrorCode =
  | 'physics/unknown-handle'
  | 'physics/diverged'
  | 'physics/engine-load-failed'
  | 'physics/missing-mass'
  | 'physics/invalid-body-state';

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
  /** Per-body state bitmask (`bit 0` = visible, `bit 1` = discontinuous jump since last snapshot). */
  readonly bodyFlags?: Uint8Array;
  /** Root instance currently being righted, until support is released. */
  readonly rightingInstanceId?: string;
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
  /** Start a one-shot assisted recovery of the picked free assembly. */
  readonly upright?: true;
  /** Replace the active drag target in world mm, or release it with null. Uses localPointMm as the grab point. */
  readonly drag?: {
    readonly mode: 'stable' | 'point';
    readonly targetMm: readonly [number, number, number];
  } | null;
  /** Optional duration in simulation ms (defaults to the current step when omitted). */
  readonly durationMs?: number;
}

export interface Scene3DBodyRef {
  readonly instanceId: string;
  readonly bodyId: string;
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
  readonly bodyOrder?: readonly Scene3DBodyRef[];
  bodyIndex(instanceId: string, bodyId: string): number | undefined;
  setActuator(instanceId: string, actuatorId: string, command: number): void;
  applyExternalWrench(wrench: PhysicsExternalWrench): void;
  readImu(instanceId: string, imuId: string, options?: { readonly raw?: boolean }): ModelImuSample;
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
  setBodyState?(instanceId: string, bodyId: string, patch: ModelBodyStatePatch): ModelBodyState;
  readBodyState?(instanceId: string, bodyId: string): ModelBodyState;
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
  const childBodyIds = new Set(placement.joints.map(({ childBody }) => childBody));
  const controllableBodies = new Set(
    placement.mount === undefined
      ? placement.bodies
          .filter(
            (body) =>
              body.kind === 'dynamic' &&
              !childBodyIds.has(body.id) &&
              (body.controllable === true || body.initiallyActive === false),
          )
          .map(({ id }) => id)
      : [],
  );

  function requireFiniteVec3(value: readonly [number, number, number], label: string): void {
    if (
      !Array.isArray(value) ||
      value.length !== 3 ||
      !Number.isFinite(value[0]) ||
      !Number.isFinite(value[1]) ||
      !Number.isFinite(value[2])
    ) {
      throw new PhysicsRuntimeError(
        'physics/invalid-body-state',
        `${label} on instance "${instanceId}" must have 3 finite coordinates.`,
        instanceId,
      );
    }
  }

  function validateBodyStatePatch(patch: ModelBodyStatePatch): void {
    if (patch === null || typeof patch !== 'object') {
      throw new PhysicsRuntimeError(
        'physics/invalid-body-state',
        `Body state patch on instance "${instanceId}" must be an object.`,
        instanceId,
      );
    }
    if (patch.active !== undefined && typeof patch.active !== 'boolean') {
      throw new PhysicsRuntimeError(
        'physics/invalid-body-state',
        `Body state patch "active" on instance "${instanceId}" must be a boolean.`,
        instanceId,
      );
    }
    if (patch.pose !== undefined) {
      if (patch.pose === null || typeof patch.pose !== 'object') {
        throw new PhysicsRuntimeError(
          'physics/invalid-body-state',
          `Body state patch "pose" on instance "${instanceId}" must be an object.`,
          instanceId,
        );
      }
      requireFiniteVec3(patch.pose.positionMm, 'Body pose.positionMm');
      const q = patch.pose.orientation;
      if (
        !Array.isArray(q) ||
        q.length !== 4 ||
        !Number.isFinite(q[0]) ||
        !Number.isFinite(q[1]) ||
        !Number.isFinite(q[2]) ||
        !Number.isFinite(q[3]) ||
        Math.hypot(q[0], q[1], q[2], q[3]) <= 1e-12
      ) {
        throw new PhysicsRuntimeError(
          'physics/invalid-body-state',
          `Body pose.orientation on instance "${instanceId}" must be a non-zero finite quaternion.`,
          instanceId,
        );
      }
    }
    if (patch.linearVelocityMmS !== undefined) {
      requireFiniteVec3(patch.linearVelocityMmS, 'Body linearVelocityMmS');
    }
    if (patch.angularVelocityRadS !== undefined) {
      requireFiniteVec3(patch.angularVelocityRadS, 'Body angularVelocityRadS');
    }
  }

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
    setBodyState(bodyId, patch) {
      requireHandle(controllableBodies, 'controllable body', bodyId);
      validateBodyStatePatch(patch);
      if (world.setBodyState === undefined) {
        throw new PhysicsRuntimeError(
          'physics/unknown-handle',
          'Physics engine does not support body state control.',
          instanceId,
        );
      }
      return world.setBodyState(instanceId, bodyId, patch);
    },
    readBodyState(bodyId) {
      requireHandle(controllableBodies, 'controllable body', bodyId);
      if (world.readBodyState === undefined) {
        throw new PhysicsRuntimeError(
          'physics/unknown-handle',
          'Physics engine does not support body state control.',
          instanceId,
        );
      }
      return world.readBodyState(instanceId, bodyId);
    },
  };
  return Object.freeze(bridge);
}
