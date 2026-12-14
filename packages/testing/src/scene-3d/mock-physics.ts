import type { Scene3DMount, Scene3DPose } from '@mica-js/document/scene-3d';
import type {
  ModelBeaconScan,
  ModelCameraFrame,
  ModelContactSample,
  ModelEncoderSample,
  ModelForceTorqueSample,
  ModelGnssSample,
  ModelImuSample,
  ModelMagneticFieldSample,
  ModelRayArraySample,
  ModelSampleRayHit,
  ModelScalarFieldSample,
  ModelWeldState,
} from '@mica-js/sdk/fused';
import {
  PhysicsRuntimeError,
  type CompiledPhysicsScene,
  type PhysicsEngine,
  type PhysicsExternalWrench,
  type PhysicsSensorDebugSnapshot,
  type PhysicsWorld,
  type PhysicsWorldPoseFrame,
  type Scene3DBodyRef,
  type View3DPlacement,
} from '@mica-js/sdk/view3d';
import { composeQuat, normalizeQuat, type QuatXyzw, type Vec3 } from './math';

const IDENTITY_POSE: Scene3DPose = {
  positionMm: [0, 0, 0],
  orientation: [0, 0, 0, 1],
};

function rotateVecByQuat(q: QuatXyzw, v: Vec3): Vec3 {
  const [qx, qy, qz, qw] = normalizeQuat(q);
  const [vx, vy, vz] = v;
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return [
    vx + qw * tx + (qy * tz - qz * ty),
    vy + qw * ty + (qz * tx - qx * tz),
    vz + qw * tz + (qx * ty - qy * tx),
  ];
}

function transformPose(parent: Scene3DPose, local: Scene3DPose): Scene3DPose {
  const rotated = rotateVecByQuat(parent.orientation, local.positionMm);
  return {
    positionMm: [
      parent.positionMm[0] + rotated[0],
      parent.positionMm[1] + rotated[1],
      parent.positionMm[2] + rotated[2],
    ],
    orientation: composeQuat(parent.orientation, local.orientation),
  };
}

function keyOf(instanceId: string, id: string): string {
  return `${instanceId}\u0000${id}`;
}

function computeInitialBodyStates(scene: CompiledPhysicsScene): {
  readonly order: readonly Scene3DBodyRef[];
  readonly poses: Map<string, Scene3DPose>;
  readonly coms: Map<string, Vec3>;
} {
  const mountsByChild = new Map<string, Scene3DMount>();
  for (const mount of scene.document.mounts) {
    mountsByChild.set(mount.child, mount);
  }
  const instancePoses = new Map<string, Scene3DPose>();
  const bodyPoses = new Map<string, Scene3DPose>();
  const bodyComs = new Map<string, Vec3>();
  const order: Scene3DBodyRef[] = [];

  const visiting = new Set<string>();
  const resolvePlacementWorld = (instanceId: string): Scene3DPose => {
    const cached = instancePoses.get(instanceId);
    if (cached !== undefined) return cached;
    if (visiting.has(instanceId)) {
      throw new Error(`Circular mount detected for instance "${instanceId}"`);
    }
    visiting.add(instanceId);
    try {
      const placement = scene.placements.get(instanceId);
      const mount = placement?.mount ?? mountsByChild.get(instanceId);
      let rootPose: Scene3DPose;
      if (mount === undefined) {
        rootPose = placement?.pose ?? IDENTITY_POSE;
      } else {
        const parentRoot = resolvePlacementWorld(mount.parent.instance);
        let parentFrame = parentRoot;
        if (mount.parent.body !== undefined) {
          const parentPlacement = scene.placements.get(mount.parent.instance);
          const parentBody = parentPlacement?.bodies.find((b) => b.id === mount.parent.body);
          if (parentBody !== undefined) {
            parentFrame = transformPose(parentRoot, parentBody.pose);
          }
        }
        rootPose = transformPose(parentFrame, mount.localPose);
      }
      instancePoses.set(instanceId, rootPose);
      return rootPose;
    } finally {
      visiting.delete(instanceId);
    }
  };

  for (const instance of scene.document.instances) {
    const placement = scene.placements.get(instance.id);
    if (placement === undefined) continue;
    const rootPose = resolvePlacementWorld(instance.id);
    for (const body of placement.bodies) {
      const worldPose = transformPose(rootPose, body.pose);
      const k = keyOf(instance.id, body.id);
      order.push(Object.freeze({ instanceId: instance.id, bodyId: body.id }));
      bodyPoses.set(k, worldPose);
      const localCom = body.comMm ?? [0, 0, 0];
      const offset = rotateVecByQuat(worldPose.orientation, localCom);
      bodyComs.set(k, [
        worldPose.positionMm[0] + offset[0],
        worldPose.positionMm[1] + offset[1],
        worldPose.positionMm[2] + offset[2],
      ]);
    }
  }

  return { order: Object.freeze(order), poses: bodyPoses, coms: bodyComs };
}

export interface MockContactForce {
  readonly positionMm: Vec3;
  readonly normal: Vec3;
  readonly forceN: number;
}

export interface MockActuatorCommandEntry {
  readonly stepIndex: number;
  readonly command: number;
}

export interface MockWrenchEntry {
  readonly stepIndex: number;
  readonly wrench: PhysicsExternalWrench;
}

export interface MockPhysicsStepContext {
  readonly stepIndex: number;
  readonly stepSec: number;
  readonly substeps: number;
  readonly world: MockPhysicsWorld;
}

export interface MockPhysicsWorldOptions {
  readonly onStep?: (context: MockPhysicsStepContext) => void;
}

export interface MockPhysicsWorld extends PhysicsWorld {
  readonly bodyOrder: readonly Scene3DBodyRef[];
  readonly stepCount: number;
  readonly disposed: boolean;
  setBodyPose(instanceId: string, bodyId: string, pose: Scene3DPose): void;
  setBodyCom(instanceId: string, bodyId: string, comMm: Vec3): void;
  setContactForces(contacts: readonly MockContactForce[]): void;
  setImu(instanceId: string, imuId: string, sample: ModelImuSample): void;
  setEncoder(instanceId: string, encoderId: string, sample: ModelEncoderSample): void;
  setSampleRay(instanceId: string, rayId: string, sample: ModelSampleRayHit): void;
  setContact(instanceId: string, sensorId: string, sample: ModelContactSample): void;
  setMagneticField(instanceId: string, sensorId: string, sample: ModelMagneticFieldSample): void;
  setGnss(instanceId: string, gnssId: string, sample: ModelGnssSample): void;
  setCamera(instanceId: string, cameraId: string, frame: ModelCameraFrame): void;
  setRayArray(instanceId: string, arrayId: string, sample: ModelRayArraySample): void;
  setForceTorque(instanceId: string, sensorId: string, sample: ModelForceTorqueSample): void;
  setWeldState(instanceId: string, weldId: string, state: ModelWeldState): void;
  setScalarField(instanceId: string, sensorId: string, sample: ModelScalarFieldSample): void;
  setBeacon(instanceId: string, receiverId: string, scan: ModelBeaconScan): void;
  getActuatorCommand(instanceId: string, actuatorId: string): number | undefined;
  getActuatorHistory(instanceId: string, actuatorId: string): readonly MockActuatorCommandEntry[];
  getAppliedWrenches(): readonly MockWrenchEntry[];
  triggerDivergence(message?: string): void;
}

export interface MockPhysicsEngineOptions {
  readonly onCompile?: (world: MockPhysicsWorld, scene: CompiledPhysicsScene) => void;
  readonly onStep?: (context: MockPhysicsStepContext) => void;
}

export interface MockPhysicsEngine extends PhysicsEngine {
  readonly world: MockPhysicsWorld | undefined;
  readonly worlds: readonly MockPhysicsWorld[];
}

function collectHandles(placements: ReadonlyMap<string, View3DPlacement>) {
  const bodies = new Set<string>();
  const actuators = new Set<string>();
  const imus = new Set<string>();
  const encoders = new Set<string>();
  const rays = new Map<string, number>();
  const contacts = new Set<string>();
  const magnetic = new Set<string>();
  const gnss = new Set<string>();
  const cameras = new Map<
    string,
    { readonly width: number; readonly height: number; readonly format: 'gray' | 'rgb' | 'depth' }
  >();
  const rayArrays = new Map<
    string,
    { readonly azimuthCount: number; readonly elevationCount: number; readonly maxRangeMm: number }
  >();
  const forceTorques = new Set<string>();
  const welds = new Set<string>();
  const scalars = new Set<string>();
  const beacons = new Set<string>();

  for (const [instanceId, p] of placements) {
    for (const item of p.bodies) bodies.add(keyOf(instanceId, item.id));
    for (const item of p.actuators) actuators.add(keyOf(instanceId, item.id));
    for (const item of p.imus) imus.add(keyOf(instanceId, item.id));
    for (const item of p.encoders) encoders.add(keyOf(instanceId, item.id));
    for (const item of p.sampleRays) rays.set(keyOf(instanceId, item.id), item.lengthMm);
    for (const item of p.contactSensors) contacts.add(keyOf(instanceId, item.id));
    for (const item of p.magneticSensors ?? []) magnetic.add(keyOf(instanceId, item.id));
    for (const item of p.gnssSensors ?? []) gnss.add(keyOf(instanceId, item.id));
    for (const item of p.cameras ?? []) {
      cameras.set(keyOf(instanceId, item.id), {
        width: item.width,
        height: item.height,
        format: item.format ?? 'rgb',
      });
    }
    for (const item of p.rayArrays ?? []) {
      rayArrays.set(keyOf(instanceId, item.id), {
        azimuthCount: item.azimuthDeg.length,
        elevationCount: item.elevationDeg?.length ?? 1,
        maxRangeMm: item.maxRangeMm,
      });
    }
    for (const item of p.forceTorqueSensors ?? []) forceTorques.add(keyOf(instanceId, item.id));
    for (const item of p.dynamicWelds ?? []) welds.add(keyOf(instanceId, item.id));
    for (const item of p.scalarSensors ?? []) scalars.add(keyOf(instanceId, item.id));
    for (const item of p.beaconReceivers ?? []) beacons.add(keyOf(instanceId, item.id));
  }

  return {
    bodies,
    actuators,
    imus,
    encoders,
    rays,
    contacts,
    magnetic,
    gnss,
    cameras,
    rayArrays,
    forceTorques,
    welds,
    scalars,
    beacons,
  };
}

/** Creates an in-memory deterministic `PhysicsWorld` fake for fast L2 device and co-simulation tests. */
export function createMockPhysicsWorld(
  scene: CompiledPhysicsScene,
  options: MockPhysicsWorldOptions = {},
): MockPhysicsWorld {
  const handles = collectHandles(scene.placements);
  const initial = computeInitialBodyStates(scene);
  const bodyIndexMap = new Map<string, number>();
  initial.order.forEach((ref, index) => {
    bodyIndexMap.set(keyOf(ref.instanceId, ref.bodyId), index);
  });

  const poses = new Map<string, Scene3DPose>();
  const coms = new Map<string, Vec3>();
  let contactForces: MockContactForce[] = [];

  const imuOverrides = new Map<string, ModelImuSample>();
  const encoderOverrides = new Map<string, ModelEncoderSample>();
  const rayOverrides = new Map<string, ModelSampleRayHit>();
  const contactOverrides = new Map<string, ModelContactSample>();
  const magneticOverrides = new Map<string, ModelMagneticFieldSample>();
  const gnssOverrides = new Map<string, ModelGnssSample>();
  const cameraOverrides = new Map<string, ModelCameraFrame>();
  const rayArrayOverrides = new Map<string, ModelRayArraySample>();
  const forceTorqueOverrides = new Map<string, ModelForceTorqueSample>();
  const weldOverrides = new Map<string, ModelWeldState>();
  const scalarOverrides = new Map<string, ModelScalarFieldSample>();
  const beaconOverrides = new Map<string, ModelBeaconScan>();

  const actuatorCommands = new Map<string, number>();
  const actuatorHistory = new Map<string, MockActuatorCommandEntry[]>();
  const wrenches: MockWrenchEntry[] = [];

  let stepCount = 0;
  let disposed = false;
  let divergenceMessage: string | undefined;

  function initState() {
    poses.clear();
    coms.clear();
    for (const [k, v] of initial.poses) {
      poses.set(k, { positionMm: [...v.positionMm], orientation: [...v.orientation] });
    }
    for (const [k, v] of initial.coms) {
      coms.set(k, [...v]);
    }
    contactForces = [];
    imuOverrides.clear();
    encoderOverrides.clear();
    rayOverrides.clear();
    contactOverrides.clear();
    magneticOverrides.clear();
    gnssOverrides.clear();
    cameraOverrides.clear();
    rayArrayOverrides.clear();
    forceTorqueOverrides.clear();
    weldOverrides.clear();
    scalarOverrides.clear();
    beaconOverrides.clear();
    actuatorCommands.clear();
    actuatorHistory.clear();
    wrenches.length = 0;
    stepCount = 0;
    divergenceMessage = undefined;
  }

  initState();

  function requireAlive() {
    if (disposed) {
      throw new PhysicsRuntimeError(
        'physics/engine-load-failed',
        'MockPhysicsWorld has been disposed.',
      );
    }
  }

  function requireKey(
    collection: { has(key: string): boolean },
    kind: string,
    instanceId: string,
    id: string,
  ): string {
    const k = keyOf(instanceId, id);
    if (!collection.has(k)) {
      throw new PhysicsRuntimeError(
        'physics/unknown-handle',
        `Unknown ${kind} "${id}" on instance "${instanceId}".`,
        instanceId,
      );
    }
    return k;
  }

  const world: MockPhysicsWorld = {
    bodyCount: initial.order.length,
    bodyOrder: initial.order,
    get stepCount() {
      return stepCount;
    },
    get disposed() {
      return disposed;
    },
    bodyIndex(instanceId, bodyId) {
      return bodyIndexMap.get(keyOf(instanceId, bodyId));
    },
    setBodyPose(instanceId, bodyId, pose) {
      requireAlive();
      const k = requireKey(handles.bodies, 'body', instanceId, bodyId);
      poses.set(k, {
        positionMm: [...pose.positionMm],
        orientation: normalizeQuat(pose.orientation),
      });
    },
    setBodyCom(instanceId, bodyId, comMm) {
      requireAlive();
      const k = requireKey(handles.bodies, 'body', instanceId, bodyId);
      coms.set(k, [...comMm]);
    },
    setContactForces(contacts) {
      requireAlive();
      contactForces = contacts.map((c) => ({
        positionMm: [...c.positionMm],
        normal: [...c.normal],
        forceN: c.forceN,
      }));
    },
    setActuator(instanceId, actuatorId, command) {
      requireAlive();
      const k = requireKey(handles.actuators, 'actuator', instanceId, actuatorId);
      actuatorCommands.set(k, command);
      let list = actuatorHistory.get(k);
      if (list === undefined) {
        list = [];
        actuatorHistory.set(k, list);
      }
      list.push({ stepIndex: stepCount, command });
    },
    applyExternalWrench(wrench) {
      requireAlive();
      requireKey(handles.bodies, 'body', wrench.instanceId, wrench.bodyId);
      wrenches.push({ stepIndex: stepCount, wrench: structuredClone(wrench) });
    },
    setImu(instanceId, imuId, sample) {
      const k = requireKey(handles.imus, 'imu', instanceId, imuId);
      imuOverrides.set(k, structuredClone(sample));
    },
    readImu(instanceId, imuId) {
      requireAlive();
      const k = requireKey(handles.imus, 'imu', instanceId, imuId);
      return (
        imuOverrides.get(k) ?? {
          accelMmS2: [0, 9806.65, 0],
          gyroRadS: [0, 0, 0],
          orientation: [0, 0, 0, 1],
        }
      );
    },
    setEncoder(instanceId, encoderId, sample) {
      const k = requireKey(handles.encoders, 'encoder', instanceId, encoderId);
      encoderOverrides.set(k, structuredClone(sample));
    },
    readEncoder(instanceId, encoderId) {
      requireAlive();
      const k = requireKey(handles.encoders, 'encoder', instanceId, encoderId);
      return encoderOverrides.get(k) ?? { position: 0, velocity: 0, effort: 0 };
    },
    setSampleRay(instanceId, rayId, sample) {
      const k = requireKey(handles.rays, 'sampleRay', instanceId, rayId);
      rayOverrides.set(k, structuredClone(sample));
    },
    readSampleRay(instanceId, rayId) {
      requireAlive();
      const k = requireKey(handles.rays, 'sampleRay', instanceId, rayId);
      return (
        rayOverrides.get(k) ?? {
          hit: false,
          distanceMm: handles.rays.get(k)!,
          normal: [0, 0, 0],
        }
      );
    },
    setContact(instanceId, sensorId, sample) {
      const k = requireKey(handles.contacts, 'contactSensor', instanceId, sensorId);
      contactOverrides.set(k, structuredClone(sample));
    },
    readContact(instanceId, sensorId) {
      requireAlive();
      const k = requireKey(handles.contacts, 'contactSensor', instanceId, sensorId);
      return contactOverrides.get(k) ?? { inContact: false, normalForceN: 0 };
    },
    setMagneticField(instanceId, sensorId, sample) {
      const k = requireKey(handles.magnetic, 'magneticSensor', instanceId, sensorId);
      magneticOverrides.set(k, structuredClone(sample));
    },
    readMagneticField(instanceId, sensorId) {
      requireAlive();
      const k = requireKey(handles.magnetic, 'magneticSensor', instanceId, sensorId);
      return (
        magneticOverrides.get(k) ?? {
          fieldUt: [...scene.config.earthMagneticFieldUt],
          magnitudeUt: Math.hypot(...scene.config.earthMagneticFieldUt),
        }
      );
    },
    setGnss(instanceId, gnssId, sample) {
      const k = requireKey(handles.gnss, 'gnss', instanceId, gnssId);
      gnssOverrides.set(k, structuredClone(sample));
    },
    readGnss(instanceId, gnssId) {
      requireAlive();
      const k = requireKey(handles.gnss, 'gnss', instanceId, gnssId);
      return (
        gnssOverrides.get(k) ?? {
          fix: 2,
          satellites: 8,
          hdop: 1,
          latDeg: scene.config.geoOrigin.latDeg,
          lonDeg: scene.config.geoOrigin.lonDeg,
          altM: scene.config.geoOrigin.altM,
          speedMS: 0,
          courseDeg: 0,
          enuM: [0, 0, 0],
        }
      );
    },
    setCamera(instanceId, cameraId, frame) {
      const k = requireKey(handles.cameras, 'camera', instanceId, cameraId);
      cameraOverrides.set(k, {
        width: frame.width,
        height: frame.height,
        format: frame.format,
        data:
          frame.data instanceof Float32Array
            ? Float32Array.from(frame.data)
            : Uint8Array.from(frame.data),
      });
    },
    readCamera(instanceId, cameraId) {
      requireAlive();
      const k = requireKey(handles.cameras, 'camera', instanceId, cameraId);
      const override = cameraOverrides.get(k);
      if (override !== undefined) return override;
      const meta = handles.cameras.get(k)!;
      const pixels = meta.width * meta.height;
      return {
        width: meta.width,
        height: meta.height,
        format: meta.format,
        data:
          meta.format === 'depth'
            ? new Float32Array(pixels)
            : new Uint8Array(pixels * (meta.format === 'rgb' ? 3 : 1)),
      };
    },
    setRayArray(instanceId, arrayId, sample) {
      const k = requireKey(handles.rayArrays, 'rayArray', instanceId, arrayId);
      rayArrayOverrides.set(k, {
        distancesMm: Float32Array.from(sample.distancesMm),
        hits: Uint8Array.from(sample.hits),
        azimuthCount: sample.azimuthCount,
        elevationCount: sample.elevationCount,
      });
    },
    readRayArray(instanceId, arrayId) {
      requireAlive();
      const k = requireKey(handles.rayArrays, 'rayArray', instanceId, arrayId);
      const override = rayArrayOverrides.get(k);
      if (override !== undefined) return override;
      const meta = handles.rayArrays.get(k)!;
      const total = meta.azimuthCount * meta.elevationCount;
      const distancesMm = new Float32Array(total).fill(meta.maxRangeMm);
      return {
        distancesMm,
        hits: new Uint8Array(total),
        azimuthCount: meta.azimuthCount,
        elevationCount: meta.elevationCount,
      };
    },
    setForceTorque(instanceId, sensorId, sample) {
      const k = requireKey(handles.forceTorques, 'forceTorqueSensor', instanceId, sensorId);
      forceTorqueOverrides.set(k, structuredClone(sample));
    },
    readForceTorque(instanceId, sensorId) {
      requireAlive();
      const k = requireKey(handles.forceTorques, 'forceTorqueSensor', instanceId, sensorId);
      return (
        forceTorqueOverrides.get(k) ?? {
          forceN: [0, 0, 0],
          torqueNm: [0, 0, 0],
        }
      );
    },
    setWeldState(instanceId, weldId, state) {
      const k = requireKey(handles.welds, 'dynamicWeld', instanceId, weldId);
      weldOverrides.set(k, structuredClone(state));
    },
    setWeld(instanceId, weldId, engaged) {
      requireAlive();
      const k = requireKey(handles.welds, 'dynamicWeld', instanceId, weldId);
      const prev = weldOverrides.get(k);
      const next: ModelWeldState = {
        engaged,
        attached: engaged ? (prev?.attached ?? false) : false,
        ...(engaged && prev?.targetInstanceId !== undefined
          ? { targetInstanceId: prev.targetInstanceId }
          : {}),
        ...(engaged && prev?.targetBodyId !== undefined ? { targetBodyId: prev.targetBodyId } : {}),
      };
      weldOverrides.set(k, next);
      return next;
    },
    readWeld(instanceId, weldId) {
      requireAlive();
      const k = requireKey(handles.welds, 'dynamicWeld', instanceId, weldId);
      return weldOverrides.get(k) ?? { engaged: false, attached: false };
    },
    setScalarField(instanceId, sensorId, sample) {
      const k = requireKey(handles.scalars, 'scalarSensor', instanceId, sensorId);
      scalarOverrides.set(k, structuredClone(sample));
    },
    readScalarField(instanceId, sensorId) {
      requireAlive();
      const k = requireKey(handles.scalars, 'scalarSensor', instanceId, sensorId);
      return scalarOverrides.get(k) ?? { value: 0 };
    },
    setBeacon(instanceId, receiverId, scan) {
      const k = requireKey(handles.beacons, 'beaconReceiver', instanceId, receiverId);
      beaconOverrides.set(k, structuredClone(scan));
    },
    readBeacon(instanceId, receiverId) {
      requireAlive();
      const k = requireKey(handles.beacons, 'beaconReceiver', instanceId, receiverId);
      return beaconOverrides.get(k) ?? { detections: [] };
    },
    getActuatorCommand(instanceId, actuatorId) {
      const k = requireKey(handles.actuators, 'actuator', instanceId, actuatorId);
      return actuatorCommands.get(k);
    },
    getActuatorHistory(instanceId, actuatorId) {
      const k = requireKey(handles.actuators, 'actuator', instanceId, actuatorId);
      return [...(actuatorHistory.get(k) ?? [])];
    },
    getAppliedWrenches() {
      return [...wrenches];
    },
    triggerDivergence(message = 'Simulated mock physics divergence.') {
      divergenceMessage = message;
    },
    step(stepSec, substeps) {
      requireAlive();
      if (divergenceMessage !== undefined) {
        const message = divergenceMessage;
        divergenceMessage = undefined;
        throw new PhysicsRuntimeError('physics/diverged', message);
      }
      stepCount += 1;
      options.onStep?.({ stepIndex: stepCount, stepSec, substeps, world });
    },
    snapshotPoses(out, snapshotOptions): PhysicsWorldPoseFrame {
      requireAlive();
      const count = initial.order.length;
      const bodyPoses =
        out !== undefined && out.length >= count * 7 ? out : new Float32Array(count * 7);
      for (let i = 0; i < count; i += 1) {
        const ref = initial.order[i]!;
        const k = keyOf(ref.instanceId, ref.bodyId);
        const pose = poses.get(k) ?? IDENTITY_POSE;
        const base = i * 7;
        bodyPoses[base + 0] = pose.positionMm[0];
        bodyPoses[base + 1] = pose.positionMm[1];
        bodyPoses[base + 2] = pose.positionMm[2];
        bodyPoses[base + 3] = pose.orientation[0];
        bodyPoses[base + 4] = pose.orientation[1];
        bodyPoses[base + 5] = pose.orientation[2];
        bodyPoses[base + 6] = pose.orientation[3];
      }
      const includeDebug = snapshotOptions?.includeDebug === true;
      if (!includeDebug) return { bodyPoses };
      const bodyComs = new Float32Array(count * 3);
      for (let i = 0; i < count; i += 1) {
        const ref = initial.order[i]!;
        const k = keyOf(ref.instanceId, ref.bodyId);
        const pose = poses.get(k) ?? IDENTITY_POSE;
        const com = coms.get(k) ?? pose.positionMm;
        const cBase = i * 3;
        bodyComs[cBase + 0] = com[0];
        bodyComs[cBase + 1] = com[1];
        bodyComs[cBase + 2] = com[2];
      }
      const contactArray = new Float32Array(contactForces.length * 7);
      for (let i = 0; i < contactForces.length; i += 1) {
        const c = contactForces[i]!;
        const cBase = i * 7;
        contactArray[cBase + 0] = c.positionMm[0];
        contactArray[cBase + 1] = c.positionMm[1];
        contactArray[cBase + 2] = c.positionMm[2];
        contactArray[cBase + 3] = c.normal[0];
        contactArray[cBase + 4] = c.normal[1];
        contactArray[cBase + 5] = c.normal[2];
        contactArray[cBase + 6] = c.forceN;
      }
      return { bodyPoses, bodyComs, contactForces: contactArray };
    },
    snapshotSensorDebug(): PhysicsSensorDebugSnapshot {
      requireAlive();
      return { simTimeMs: 0 };
    },
    reset() {
      requireAlive();
      initState();
    },
    dispose() {
      disposed = true;
    },
  };

  return world;
}

/** Creates a `PhysicsEngine` backed by `createMockPhysicsWorld` for fast deterministic L2 tests. */
export function createMockPhysicsEngine(options: MockPhysicsEngineOptions = {}): MockPhysicsEngine {
  const worlds: MockPhysicsWorld[] = [];
  let latestWorld: MockPhysicsWorld | undefined;

  return {
    name: 'mock',
    get world() {
      return latestWorld;
    },
    get worlds() {
      return [...worlds];
    },
    async compile(scene) {
      const world = createMockPhysicsWorld(
        scene,
        options.onStep === undefined ? {} : { onStep: options.onStep },
      );
      latestWorld = world;
      worlds.push(world);
      options.onCompile?.(world, scene);
      return world;
    },
  };
}
