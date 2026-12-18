import loadMujoco, {
  type DoubleBuffer,
  type IntBuffer,
  type MainModule,
  type MjData,
  type MjModel,
} from '@mujoco/mujoco';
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
  ModelRayArraySample,
  ModelSampleRayHit,
  ModelScalarFieldSample,
  ModelWeldState,
} from '@mica-js/sdk/fused';
import type { Scene3DPose } from '@mica-js/document/scene-3d';
import {
  addImuNoise,
  createCachedNormalSampler,
  createNormalSampler,
  hashSeed,
} from './sensor-noise.js';
import { beginDrag, beginRighting } from './drag.js';
import {
  PHYSICS_BODY_FLAG_DISCONTINUOUS,
  PHYSICS_BODY_FLAG_VISIBLE,
  PhysicsRuntimeError,
  type CompiledPhysicsScene,
  type PhysicsEngine,
  type PhysicsExternalWrench,
  type PhysicsSensorDebugBeaconLink,
  type PhysicsSensorDebugCameraFrame,
  type PhysicsSensorDebugForceTorque,
  type PhysicsSensorDebugRayArray,
  type PhysicsSensorDebugRequest,
  type PhysicsSensorDebugSnapshot,
  type PhysicsSensorDebugWeld,
  type PhysicsWorld,
} from '@mica-js/sdk/view3d';
import {
  micaPointToMujoco,
  micaPoseToMujoco,
  micaVectorToMujoco,
  mujocoPointToMica,
  mujocoPoseToMica,
  mujocoQuatToMica,
  mujocoVectorToMica,
  wxyzToXyzw,
  xyzwToWxyz,
  type QuaternionXyzw,
} from './coords.js';
import {
  compileSceneToMjcf,
  type CompiledMjcfForceTorqueSensor,
  type CompiledMjcfImu,
  type CompiledMjcfSampleRay,
} from './mjcf.js';
import { buildCameraRayTable } from './camera-optics.js';
import {
  createCameraSceneRuntime,
  renderCameraFrame,
  scanRayArray,
  scanRayArrayDebug,
  type CameraSceneRuntime,
  type CompiledCameraGeom,
  type GroundCameraConfig,
  type LiveCameraEntry,
  type LiveRayArrayEntry,
} from './camera.js';
import {
  buildOpticalSampler,
  compileSceneTapes,
  sampleGroundSurface,
  sampleRasterTexture,
  sampleSceneTapes,
  type CompiledGroundOpticalTexture,
  type CompiledOpticalSampler,
} from './optical.js';
import {
  evaluateBeaconReceiver,
  evaluateBeaconReceiverDebugLinks,
  evaluateMagneticSensor,
  evaluateScalarSensor,
  conjugateQuat,
  multiplyQuats,
  readAttachmentWorldMicaM,
  readGnssSample,
  rotateVecByXyzw,
  stepGnssEntry,
  type BeaconLosCheck,
  type LiveBeaconReceiverEntry,
  type LiveBeaconSource,
  type LiveGnssState,
  type LiveMagneticPathSource,
  type LiveMagneticSensorEntry,
  type LiveMagnetSource,
  type LiveScalarSensorEntry,
  type LiveScalarSource,
} from './sensors.js';

function composeScenePose(a: Scene3DPose, b: Scene3DPose): Scene3DPose {
  const offset = rotateVecByXyzw(a.orientation, b.positionMm);
  return {
    positionMm: [
      a.positionMm[0] + offset[0],
      a.positionMm[1] + offset[1],
      a.positionMm[2] + offset[2],
    ],
    orientation: multiplyQuats(a.orientation, b.orientation),
  };
}

function invertScenePose(pose: Scene3DPose): Scene3DPose {
  const qInv = conjugateQuat(pose.orientation);
  const rotated = rotateVecByXyzw(qInv, pose.positionMm);
  return {
    positionMm: [-rotated[0], -rotated[1], -rotated[2]],
    orientation: qInv,
  };
}

function normalizeBodyQuat(q: readonly [number, number, number, number]): QuaternionXyzw {
  const norm = Math.hypot(q[0], q[1], q[2], q[3]);
  return [q[0] / norm, q[1] / norm, q[2] / norm, q[3] / norm];
}

function requireBodyStateVec3(
  value: readonly [number, number, number],
  label: string,
  instanceId: string,
): void {
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    !Number.isFinite(value[0]) ||
    !Number.isFinite(value[1]) ||
    !Number.isFinite(value[2])
  ) {
    throw new PhysicsRuntimeError(
      'physics/invalid-body-state',
      `${label} on instance "${instanceId}" must have 3 finite numbers.`,
      instanceId,
    );
  }
}

function validateBodyStatePatch(patch: ModelBodyStatePatch, instanceId: string): void {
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
    requireBodyStateVec3(patch.pose.positionMm, 'Body pose.positionMm', instanceId);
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
    requireBodyStateVec3(patch.linearVelocityMmS, 'Body linearVelocityMmS', instanceId);
  }
  if (patch.angularVelocityRadS !== undefined) {
    requireBodyStateVec3(patch.angularVelocityRadS, 'Body angularVelocityRadS', instanceId);
  }
}

interface ControllableBodyRuntime {
  readonly instanceId: string;
  readonly bodyId: string;
  readonly bodyIdx: number;
  readonly mjBodyId: number;
  readonly qposAdr: number;
  readonly dofAdr: number;
  readonly geomIds: readonly number[];
  readonly origContype: readonly number[];
  readonly origConaffinity: readonly number[];
  readonly origGroup: readonly number[];
  readonly initiallyActive: boolean;
  readonly initialLocalPose: Scene3DPose;
  readonly instancePose: Scene3DPose;
  readonly parkPosM: readonly [number, number, number];
  lastLocalPose: Scene3DPose;
}

export interface MujocoPhysicsEngineOptions {
  /** Optional custom loader for `@mujoco/mujoco` (e.g. custom WASM URL/locateFile in browser workers). */
  readonly loadMujoco?: () => Promise<MainModule>;
  /** Optional custom URL for `mujoco.wasm` when using the default Emscripten loader in browser hosts. */
  readonly wasmUrl?: string;
}

const cachedModules = new Map<string, Promise<MainModule>>();

async function loadDefaultMujoco(wasmUrl?: string): Promise<MainModule> {
  const key = wasmUrl ?? '';
  let cached = cachedModules.get(key);
  if (cached === undefined) {
    const config =
      wasmUrl === undefined
        ? undefined
        : { locateFile: (path: string) => (path.endsWith('.wasm') ? wasmUrl : path) };
    cached = loadMujoco(config).catch((cause: unknown) => {
      cachedModules.delete(key);
      throw cause;
    });
    cachedModules.set(key, cached);
  }
  return cached;
}

function allFinite(values: ArrayLike<number>): boolean {
  for (let i = 0; i < values.length; i += 1) {
    if (!Number.isFinite(values[i]!)) return false;
  }
  return true;
}

type QuatWxyz = readonly [number, number, number, number];

function conjWxyz([w, x, y, z]: QuatWxyz): QuatWxyz {
  return [w, -x, -y, -z];
}

function mulWxyz(a: QuatWxyz, b: QuatWxyz): QuatWxyz {
  const [aw, ax, ay, az] = a;
  const [bw, bx, by, bz] = b;
  const w = aw * bw - ax * bx - ay * by - az * bz;
  const x = aw * bx + ax * bw + ay * bz - az * by;
  const y = aw * by - ax * bz + ay * bw + az * bx;
  const z = aw * bz + ax * by - ay * bx + az * bw;
  const norm = Math.hypot(w, x, y, z);
  return norm > 1e-12 ? [w / norm, x / norm, y / norm, z / norm] : [1, 0, 0, 0];
}

function rotateVecByWxyz(
  [w, x, y, z]: QuatWxyz,
  v: readonly [number, number, number],
): readonly [number, number, number] {
  const [vx, vy, vz] = v;
  const tx = 2 * (y * vz - z * vy);
  const ty = 2 * (z * vx - x * vz);
  const tz = 2 * (x * vy - y * vx);
  return [
    vx + w * tx + (y * tz - z * ty),
    vy + w * ty + (z * tx - x * tz),
    vz + w * tz + (x * ty - y * tx),
  ];
}

function closestPointOnGeomM(
  pxJ: number,
  pyJ: number,
  pzJ: number,
  geom: CompiledCameraGeom,
  geomXpos: Float64Array,
  geomXmat: Float64Array,
): { readonly distM: number; readonly pointJ: readonly [number, number, number] } {
  const g3 = geom.mjGeomId * 3;
  const g9 = geom.mjGeomId * 9;
  const gx = geomXpos[g3] ?? 0;
  const gy = geomXpos[g3 + 1] ?? 0;
  const gz = geomXpos[g3 + 2] ?? 0;
  const r00 = geomXmat[g9] ?? 1;
  const r01 = geomXmat[g9 + 1] ?? 0;
  const r02 = geomXmat[g9 + 2] ?? 0;
  const r10 = geomXmat[g9 + 3] ?? 0;
  const r11 = geomXmat[g9 + 4] ?? 1;
  const r12 = geomXmat[g9 + 5] ?? 0;
  const r20 = geomXmat[g9 + 6] ?? 0;
  const r21 = geomXmat[g9 + 7] ?? 0;
  const r22 = geomXmat[g9 + 8] ?? 1;

  const dx = pxJ - gx;
  const dy = pyJ - gy;
  const dz = pzJ - gz;
  const lx = r00 * dx + r10 * dy + r20 * dz - geom.centerOffsetJ[0];
  const ly = r01 * dx + r11 * dy + r21 * dz - geom.centerOffsetJ[1];
  const lz = r02 * dx + r12 * dy + r22 * dz - geom.centerOffsetJ[2];

  let cxL = lx;
  let cyL = ly;
  let czL = lz;
  let distM = 0;

  const shape = geom.shape;
  switch (shape.kind) {
    case 'box': {
      const [hx, hy, hz] = shape.halfExtentsJ;
      cxL = Math.max(-hx, Math.min(hx, lx));
      cyL = Math.max(-hy, Math.min(hy, ly));
      czL = Math.max(-hz, Math.min(hz, lz));
      distM = Math.hypot(lx - cxL, ly - cyL, lz - czL);
      break;
    }
    case 'sphere': {
      const r = Math.hypot(lx, ly, lz);
      if (r > shape.radiusM && r > 1e-12) {
        const s = shape.radiusM / r;
        cxL = lx * s;
        cyL = ly * s;
        czL = lz * s;
        distM = r - shape.radiusM;
      }
      break;
    }
    case 'cylinder': {
      czL = Math.max(-shape.halfLengthM, Math.min(shape.halfLengthM, lz));
      const rad = Math.hypot(lx, ly);
      if (rad > shape.radiusM && rad > 1e-12) {
        const s = shape.radiusM / rad;
        cxL = lx * s;
        cyL = ly * s;
      }
      distM = Math.hypot(lx - cxL, ly - cyL, lz - czL);
      break;
    }
    case 'capsule': {
      const segZ = Math.max(-shape.halfLengthM, Math.min(shape.halfLengthM, lz));
      const rx = lx;
      const ry = ly;
      const rz = lz - segZ;
      const r = Math.hypot(rx, ry, rz);
      if (r > shape.radiusM && r > 1e-12) {
        const s = shape.radiusM / r;
        cxL = rx * s;
        cyL = ry * s;
        czL = segZ + rz * s;
        distM = r - shape.radiusM;
      }
      break;
    }
  }

  const ux = cxL + geom.centerOffsetJ[0];
  const uy = cyL + geom.centerOffsetJ[1];
  const uz = czL + geom.centerOffsetJ[2];
  return {
    distM,
    pointJ: [
      gx + r00 * ux + r01 * uy + r02 * uz,
      gy + r10 * ux + r11 * uy + r12 * uz,
      gz + r20 * ux + r21 * uy + r22 * uz,
    ],
  };
}

interface DynamicWeldCandidateRuntime {
  readonly instanceId: string;
  readonly bodyId: string;
  readonly mjBodyId: number;
  readonly eqId: number;
}

interface DynamicWeldRuntime {
  readonly mjBodyId: number;
  readonly pose: Scene3DPose;
  readonly maxDistanceM: number;
  readonly attachDistanceM: number;
  readonly pullForceN: number;
  readonly pullDamping: number;
  readonly candidates: readonly DynamicWeldCandidateRuntime[];
  engaged: boolean;
  activeCandidate: DynamicWeldCandidateRuntime | undefined;
  pullingCandidate: DynamicWeldCandidateRuntime | undefined;
}

interface ForceTorqueRuntime {
  readonly meta: CompiledMjcfForceTorqueSensor;
  readonly mjBodyId: number;
  readonly forceAdr: number;
  readonly torqueAdr: number;
  readonly seed: number;
  sampleNoise: () => number;
}

export function createMujocoPhysicsEngine(options?: MujocoPhysicsEngineOptions): PhysicsEngine {
  const load = options?.loadMujoco ?? (() => loadDefaultMujoco(options?.wasmUrl));

  return {
    name: 'mujoco-wasm',
    async compile(scene: CompiledPhysicsScene): Promise<PhysicsWorld> {
      const compiled = compileSceneToMjcf(scene);
      let mj: MainModule;
      try {
        mj = await load();
      } catch (cause) {
        throw new PhysicsRuntimeError(
          'physics/engine-load-failed',
          `Failed to load MuJoCo WASM module: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }

      let model: MjModel;
      let data: MjData;
      try {
        model = mj.from_xml_string(compiled.xml);
        data = new mj.MjData(model);
        mj.mj_forward(model, data);
      } catch (cause) {
        throw new PhysicsRuntimeError(
          'physics/engine-load-failed',
          `Failed to compile MJCF scene: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }

      const OBJ_BODY = mj.mjtObj.mjOBJ_BODY.value;
      const OBJ_JOINT = mj.mjtObj.mjOBJ_JOINT.value;
      const OBJ_GEOM = mj.mjtObj.mjOBJ_GEOM.value;
      const OBJ_ACTUATOR = mj.mjtObj.mjOBJ_ACTUATOR.value;
      const OBJ_SENSOR = mj.mjtObj.mjOBJ_SENSOR.value;
      const OBJ_EQUALITY = mj.mjtObj.mjOBJ_EQUALITY.value;

      const bodyIndexMap = new Map<string, number>();
      const bodyMjIdByIndex: number[] = [];
      compiled.bodies.forEach((entry, index) => {
        const mjId = mj.mj_name2id(model, OBJ_BODY, entry.mjName);
        bodyIndexMap.set(`${entry.instanceId}\u0000${entry.bodyId}`, index);
        bodyMjIdByIndex.push(mjId);
      });

      const bodyActive = new Uint8Array(compiled.bodies.length).fill(1);
      const bodyDiscontinuous = new Uint8Array(compiled.bodies.length);
      const mjBodyActive = new Uint8Array(model.nbody).fill(1);
      const isMjBodyActive = (mjBodyId: number) => mjBodyActive[mjBodyId] !== 0;

      const geomsByMjBody = new Map<number, number[]>();
      for (let g = 0; g < model.ngeom; g += 1) {
        const bId = model.geom_bodyid[g] as number;
        const list = geomsByMjBody.get(bId) ?? [];
        list.push(g);
        geomsByMjBody.set(bId, list);
      }

      const controllableMap = new Map<string, ControllableBodyRuntime>();
      const controllableList: ControllableBodyRuntime[] = [];
      compiled.bodies.forEach((entry, index) => {
        if (!entry.controllable) return;
        const mjBodyId = bodyMjIdByIndex[index]!;
        const jntId = model.body_jntadr[mjBodyId] as number;
        if (jntId < 0 || model.jnt_type[jntId] !== mj.mjtJoint.mjJNT_FREE.value) {
          throw new PhysicsRuntimeError(
            'physics/invalid-body-state',
            `Controllable body "${entry.bodyId}" on instance "${entry.instanceId}" must be a free dynamic root body.`,
            entry.instanceId,
          );
        }
        const geomIds = geomsByMjBody.get(mjBodyId) ?? [];
        const runtimeEntry: ControllableBodyRuntime = {
          instanceId: entry.instanceId,
          bodyId: entry.bodyId,
          bodyIdx: index,
          mjBodyId,
          qposAdr: model.jnt_qposadr[jntId] as number,
          dofAdr: model.jnt_dofadr[jntId] as number,
          geomIds,
          origContype: geomIds.map((g) => model.geom_contype[g] as number),
          origConaffinity: geomIds.map((g) => model.geom_conaffinity[g] as number),
          origGroup: geomIds.map((g) => model.geom_group[g] as number),
          initiallyActive: entry.initiallyActive,
          initialLocalPose: entry.initialLocalPose,
          instancePose: entry.instancePose,
          parkPosM: [-100 - controllableList.length * 2, -100, -100],
          lastLocalPose: entry.initialLocalPose,
        };
        controllableMap.set(`${entry.instanceId}\u0000${entry.bodyId}`, runtimeEntry);
        controllableList.push(runtimeEntry);
      });
      const hasControllableBodies = controllableList.length > 0;

      const bodyIdByMjName = new Map<string, number>();
      const requireId = (objType: number, name: string, kind: string): number => {
        const id = mj.mj_name2id(model, objType, name);
        if (id < 0) {
          throw new PhysicsRuntimeError(
            'physics/engine-load-failed',
            `Compiled MuJoCo model is missing ${kind} "${name}".`,
          );
        }
        return id;
      };

      const actuatorMap = new Map<
        string,
        {
          readonly index: number;
          readonly jointKind: 'hinge' | 'slide';
          readonly mode: 'torque' | 'velocity' | 'position';
        }
      >();
      for (const act of compiled.actuators) {
        const index = requireId(OBJ_ACTUATOR, act.mjName, 'actuator');
        actuatorMap.set(`${act.instanceId}\u0000${act.actuatorId}`, {
          index,
          jointKind: act.jointKind,
          mode: act.mode,
        });
      }

      const encoderMap = new Map<
        string,
        {
          readonly qposAdr: number;
          readonly dofAdr: number;
          readonly kind: 'hinge' | 'slide';
        }
      >();
      for (const enc of compiled.encoders) {
        const jntId = requireId(OBJ_JOINT, enc.jointMjName, 'joint');
        encoderMap.set(`${enc.instanceId}\u0000${enc.encoderId}`, {
          qposAdr: model.jnt_qposadr[jntId] as number,
          dofAdr: model.jnt_dofadr[jntId] as number,
          kind: enc.kind,
        });
      }

      const baseSeed = scene.simulationSeed ?? 0;
      const imuMap = new Map<
        string,
        {
          readonly meta: CompiledMjcfImu;
          readonly accelAdr: number;
          readonly gyroAdr: number;
          readonly quatAdr: number;
          sampleNoise: () => number;
        }
      >();
      for (const imu of compiled.imus) {
        const accelId = requireId(OBJ_SENSOR, imu.accelSensor, 'sensor');
        const gyroId = requireId(OBJ_SENSOR, imu.gyroSensor, 'sensor');
        const quatId = requireId(OBJ_SENSOR, imu.quatSensor, 'sensor');
        imuMap.set(`${imu.instanceId}\u0000${imu.imuId}`, {
          meta: imu,
          accelAdr: model.sensor_adr[accelId] as number,
          gyroAdr: model.sensor_adr[gyroId] as number,
          quatAdr: model.sensor_adr[quatId] as number,
          sampleNoise: createNormalSampler(hashSeed(baseSeed, imu.instanceId, imu.imuId)),
        });
      }

      const resolveBodyId = (mjName: string): number => {
        if (mjName === 'world') return 0;
        let bodyId = bodyIdByMjName.get(mjName);
        if (bodyId === undefined) {
          bodyId = requireId(OBJ_BODY, mjName, 'body');
          bodyIdByMjName.set(mjName, bodyId);
        }
        return bodyId;
      };

      const rayMap = new Map<
        string,
        { readonly ray: CompiledMjcfSampleRay; readonly bodyId: number }
      >();
      for (const ray of compiled.sampleRays) {
        rayMap.set(`${ray.instanceId}\u0000${ray.rayId}`, {
          ray,
          bodyId: resolveBodyId(ray.bodyMjName),
        });
      }

      const contactMap = new Map<string, number>();
      for (const sensor of compiled.contactSensors) {
        const geomId = requireId(OBJ_GEOM, sensor.geomMjName, 'geom');
        contactMap.set(`${sensor.instanceId}\u0000${sensor.sensorId}`, geomId);
      }

      const opticalSurfaceByGeomId = new Map<number, CompiledOpticalSampler>();
      for (const entry of compiled.opticalSurfaces) {
        const geomId = requireId(OBJ_GEOM, entry.geomMjName, 'geom');
        opticalSurfaceByGeomId.set(
          geomId,
          buildOpticalSampler(entry.isZAligned, entry.surface, entry.sizeMm),
        );
      }

      const groundTexture: CompiledGroundOpticalTexture | undefined =
        scene.config.ground.enabled &&
        scene.config.ground.texture !== undefined &&
        scene.groundRaster !== undefined
          ? {
              raster: scene.groundRaster,
              sizeMm: scene.config.ground.texture.sizeMm,
              repeat: scene.config.ground.texture.repeat,
            }
          : undefined;
      const sceneTapes = compileSceneTapes(scene.document.paths);
      const groundCameraConfig: GroundCameraConfig = {
        enabled: scene.config.ground.enabled,
        yM: scene.config.ground.yMm / 1000,
        ...(groundTexture === undefined ? {} : { texture: groundTexture }),
        ...(sceneTapes.length === 0 ? {} : { tapes: sceneTapes }),
      };

      const pathsByChannel = new Map<string, LiveMagneticPathSource[]>();
      for (const p of compiled.magneticPaths) {
        const list = pathsByChannel.get(p.channel) ?? [];
        list.push({
          mjBodyId: resolveBodyId(p.bodyMjName),
          channel: p.channel,
          pointsM: p.pointsMm.map(([x, y, z]) => [x / 1000, y / 1000, z / 1000] as const),
          closed: p.closed,
          currentA: p.currentA,
        });
        pathsByChannel.set(p.channel, list);
      }

      const magnetsByChannel = new Map<string, LiveMagnetSource[]>();
      for (const m of compiled.magnets) {
        const list = magnetsByChannel.get(m.channel) ?? [];
        list.push({
          mjBodyId: resolveBodyId(m.bodyMjName),
          channel: m.channel,
          pose: m.pose,
          momentAm2: m.momentAm2,
        });
        magnetsByChannel.set(m.channel, list);
      }

      const magSensorMap = new Map<string, LiveMagneticSensorEntry>();
      for (const s of compiled.magneticSensors) {
        const seed = hashSeed(baseSeed, s.instanceId, `mag:${s.sensorId}`);
        magSensorMap.set(`${s.instanceId}\u0000${s.sensorId}`, {
          mjBodyId: resolveBodyId(s.bodyMjName),
          pose: s.pose,
          channel: s.channel,
          includeEarthField: s.includeEarthField,
          noiseStdUt: s.noiseStdUt,
          seed,
          sampleNoise: createNormalSampler(seed),
        });
      }

      const gnssMap = new Map<string, LiveGnssState>();
      for (const g of compiled.gnssSensors) {
        const seed = hashSeed(baseSeed, g.instanceId, `gnss:${g.gnssId}`);
        gnssMap.set(`${g.instanceId}\u0000${g.gnssId}`, {
          mjBodyId: resolveBodyId(g.bodyMjName),
          pose: g.pose,
          horizontalStdM: g.horizontalStdM,
          verticalStdM: g.verticalStdM,
          velocityStdMS: g.velocityStdMS,
          driftTauSec: g.driftTauSec,
          skyOcclusion: g.skyOcclusion,
          seed,
          sampleNoise: createNormalSampler(seed),
          driftEnuM: [0, 0, 0],
          prevPosM: undefined,
          velMicaMS: [0, 0, 0],
        });
      }

      const cameraMap = new Map<string, LiveCameraEntry>();
      for (const cam of compiled.cameras) {
        const seed = hashSeed(baseSeed, cam.instanceId, `camera:${cam.cameraId}`);
        cameraMap.set(`${cam.instanceId}\u0000${cam.cameraId}`, {
          mjBodyId: resolveBodyId(cam.bodyMjName),
          pose: cam.pose,
          width: cam.width,
          height: cam.height,
          fovDeg: cam.fovDeg,
          nearMm: cam.nearMm,
          farMm: cam.farMm,
          format: cam.format,
          rayTable: buildCameraRayTable({
            width: cam.width,
            height: cam.height,
            fovDeg: cam.fovDeg,
            ...(cam.lens === undefined ? {} : { lens: cam.lens }),
          }),
          noiseStd: cam.lens?.noiseStd ?? 0,
          seed,
          sampleNoise: createCachedNormalSampler(seed),
        });
      }

      const cameraGeoms: CompiledCameraGeom[] = compiled.cameraGeoms.map((g) => {
        const geomId = requireId(OBJ_GEOM, g.geomMjName, 'geom');
        return {
          mjGeomId: geomId,
          mjBodyId: resolveBodyId(g.bodyMjName),
          shape: g.shape,
          boundRadiusM: g.boundRadiusM,
          centerOffsetJ: g.centerOffsetJ,
          sampler: opticalSurfaceByGeomId.get(geomId),
        };
      });

      const geomsByBodyId = new Map<number, CompiledCameraGeom[]>();
      for (const cg of cameraGeoms) {
        const list = geomsByBodyId.get(cg.mjBodyId) ?? [];
        list.push(cg);
        geomsByBodyId.set(cg.mjBodyId, list);
      }

      const rayArrayMap = new Map<string, LiveRayArrayEntry>();
      for (const a of compiled.rayArrays) {
        const seed = hashSeed(baseSeed, a.instanceId, `rayarr:${a.rayArrayId}`);
        rayArrayMap.set(`${a.instanceId}\u0000${a.rayArrayId}`, {
          mjBodyId: resolveBodyId(a.bodyMjName),
          pose: a.pose,
          azimuthDeg: a.azimuthDeg,
          elevationDeg: a.elevationDeg,
          maxRangeMm: a.maxRangeMm,
          noiseStdMm: a.noiseStdMm,
          seed,
          sampleNoise: createNormalSampler(seed),
        });
      }

      const cameraSceneRuntime: CameraSceneRuntime | undefined =
        cameraMap.size > 0 || rayArrayMap.size > 0
          ? createCameraSceneRuntime(
              cameraGeoms,
              Array.from(cameraMap.values()),
              data.xpos as Float64Array,
              data.xquat as Float64Array,
              data.geom_xpos as Float64Array,
              data.geom_xmat as Float64Array,
            )
          : undefined;
      let worldStepEpoch = 0;

      const ftSensorMap = new Map<string, ForceTorqueRuntime>();
      for (const ft of compiled.forceTorqueSensors) {
        const fId = requireId(OBJ_SENSOR, ft.forceSensor, 'sensor');
        const tId = requireId(OBJ_SENSOR, ft.torqueSensor, 'sensor');
        const seed = hashSeed(baseSeed, ft.instanceId, `ft:${ft.sensorId}`);
        ftSensorMap.set(`${ft.instanceId}\u0000${ft.sensorId}`, {
          meta: ft,
          mjBodyId: resolveBodyId(ft.bodyMjName),
          forceAdr: model.sensor_adr[fId] as number,
          torqueAdr: model.sensor_adr[tId] as number,
          seed,
          sampleNoise: createNormalSampler(seed),
        });
      }

      const eqStride = model.neq > 0 ? Math.floor(model.eq_data.length / model.neq) : 11;
      const dynamicWeldMap = new Map<string, DynamicWeldRuntime>();
      const attachedTargetBodyIds = new Set<number>();
      for (const dw of compiled.dynamicWelds) {
        const candidates: DynamicWeldCandidateRuntime[] = dw.candidates.map((c) => ({
          instanceId: c.instanceId,
          bodyId: c.bodyId,
          mjBodyId: resolveBodyId(c.bodyMjName),
          eqId: requireId(OBJ_EQUALITY, c.eqName, 'equality'),
        }));
        dynamicWeldMap.set(`${dw.instanceId}\u0000${dw.weldId}`, {
          mjBodyId: resolveBodyId(dw.bodyMjName),
          pose: dw.pose,
          maxDistanceM: dw.maxDistanceMm / 1000,
          attachDistanceM: dw.attachDistanceMm / 1000,
          pullForceN: dw.pullForceN,
          pullDamping: dw.pullDamping,
          candidates,
          engaged: false,
          activeCandidate: undefined,
          pullingCandidate: undefined,
        });
      }

      const scalarSourcesByChannel = new Map<string, LiveScalarSource[]>();
      for (const src of compiled.scalarSources) {
        const list = scalarSourcesByChannel.get(src.channel) ?? [];
        list.push({
          mjBodyId: resolveBodyId(src.bodyMjName),
          channel: src.channel,
          pose: src.pose,
          intensity: src.intensity,
          falloff: src.falloff,
          radiusMm: src.radiusMm,
        });
        scalarSourcesByChannel.set(src.channel, list);
      }

      const scalarSensorMap = new Map<string, LiveScalarSensorEntry>();
      for (const s of compiled.scalarSensors) {
        const seed = hashSeed(baseSeed, s.instanceId, `scalar:${s.sensorId}`);
        scalarSensorMap.set(`${s.instanceId}\u0000${s.sensorId}`, {
          mjBodyId: resolveBodyId(s.bodyMjName),
          channel: s.channel,
          pose: s.pose,
          ambient: s.ambient,
          noiseStd: s.noiseStd,
          seed,
          sampleNoise: createNormalSampler(seed),
        });
      }

      const beaconsByChannel = new Map<string, LiveBeaconSource[]>();
      for (const b of compiled.beacons) {
        const list = beaconsByChannel.get(b.channel) ?? [];
        list.push({
          instanceId: b.instanceId,
          beaconId: b.beaconId,
          mjBodyId: resolveBodyId(b.bodyMjName),
          channel: b.channel,
          pose: b.pose,
          txPowerDbm: b.txPowerDbm,
          pathLossExp: b.pathLossExp,
        });
        beaconsByChannel.set(b.channel, list);
      }

      const beaconReceiverMap = new Map<string, LiveBeaconReceiverEntry>();
      for (const rx of compiled.beaconReceivers) {
        const seed = hashSeed(baseSeed, rx.instanceId, `beacon:${rx.receiverId}`);
        beaconReceiverMap.set(`${rx.instanceId}\u0000${rx.receiverId}`, {
          instanceId: rx.instanceId,
          mjBodyId: resolveBodyId(rx.bodyMjName),
          channel: rx.channel,
          pose: rx.pose,
          maxRangeMm: rx.maxRangeMm,
          rangeNoiseStdMm: rx.rangeNoiseStdMm,
          checkLos: rx.checkLos,
          seed,
          sampleNoise: createNormalSampler(seed),
        });
      }

      function findNearestWeldCandidate(
        entry: DynamicWeldRuntime,
        maxRangeM: number,
      ):
        | {
            readonly candidate: DynamicWeldCandidateRuntime;
            readonly distM: number;
            readonly anchorJ: readonly [number, number, number];
            readonly surfacePointJ: readonly [number, number, number];
          }
        | undefined {
        const xpos = data.xpos as Float64Array;
        const xquat = data.xquat as Float64Array;
        const geomXpos = data.geom_xpos as Float64Array;
        const geomXmat = data.geom_xmat as Float64Array;
        const weldWorld = readAttachmentWorldMicaM(xpos, xquat, entry.mjBodyId, entry.pose);
        const wxJ = weldWorld.posM[0];
        const wyJ = -weldWorld.posM[2];
        const wzJ = weldWorld.posM[1];

        let bestCand: DynamicWeldCandidateRuntime | undefined;
        let bestDist = maxRangeM;
        let bestPointJ: readonly [number, number, number] = [wxJ, wyJ, wzJ];
        for (const cand of entry.candidates) {
          if (mjBodyActive[cand.mjBodyId] === 0) continue;
          if (attachedTargetBodyIds.has(cand.mjBodyId)) continue;
          const bodyGeoms = geomsByBodyId.get(cand.mjBodyId);
          let minDist: number;
          let candPointJ: readonly [number, number, number];
          if (bodyGeoms !== undefined && bodyGeoms.length > 0) {
            minDist = Infinity;
            candPointJ = [wxJ, wyJ, wzJ];
            for (const geom of bodyGeoms) {
              const res = closestPointOnGeomM(wxJ, wyJ, wzJ, geom, geomXpos, geomXmat);
              if (res.distM < minDist) {
                minDist = res.distM;
                candPointJ = res.pointJ;
              }
            }
          } else {
            const p = cand.mjBodyId * 3;
            const bx = xpos[p] ?? 0;
            const by = xpos[p + 1] ?? 0;
            const bz = xpos[p + 2] ?? 0;
            minDist = Math.hypot(wxJ - bx, wyJ - by, wzJ - bz);
            candPointJ = [bx, by, bz];
          }
          if (minDist <= bestDist) {
            bestDist = minDist;
            bestCand = cand;
            bestPointJ = candPointJ;
          }
        }
        if (bestCand === undefined) return undefined;
        return {
          candidate: bestCand,
          distM: bestDist,
          anchorJ: [wxJ, wyJ, wzJ],
          surfacePointJ: bestPointJ,
        };
      }

      function applyDynamicWeldPullForces(): void {
        const xfrc = data.xfrc_applied as Float64Array;
        const xipos = data.xipos as Float64Array;
        const cvel = data.cvel as Float64Array | undefined;
        for (const entry of dynamicWeldMap.values()) {
          if (!entry.engaged || entry.activeCandidate !== undefined || entry.pullForceN <= 0) {
            entry.pullingCandidate = undefined;
            continue;
          }
          const hit = findNearestWeldCandidate(entry, entry.maxDistanceM);
          if (hit === undefined) {
            entry.pullingCandidate = undefined;
            continue;
          }
          entry.pullingCandidate = hit.candidate;

          let dx = hit.anchorJ[0] - hit.surfacePointJ[0];
          let dy = hit.anchorJ[1] - hit.surfacePointJ[1];
          let dz = hit.anchorJ[2] - hit.surfacePointJ[2];
          let len = Math.hypot(dx, dy, dz);
          if (len < 1e-6) {
            const tp = hit.candidate.mjBodyId * 3;
            const xpos = data.xpos as Float64Array;
            dx = hit.anchorJ[0] - (xpos[tp] ?? 0);
            dy = hit.anchorJ[1] - (xpos[tp + 1] ?? 0);
            dz = hit.anchorJ[2] - (xpos[tp + 2] ?? 0);
            len = Math.hypot(dx, dy, dz);
          }
          if (len < 1e-6) continue;
          const nx = dx / len;
          const ny = dy / len;
          const nz = dz / len;

          const r0 = Math.max(0.015, entry.maxDistanceM * 0.65);
          const normDist = hit.distM / r0;
          const pullMag = entry.pullForceN / (1 + normDist * normDist);

          let fx = nx * pullMag;
          let fy = ny * pullMag;
          let fz = nz * pullMag;

          if (entry.pullDamping > 0 && cvel !== undefined) {
            const tc = hit.candidate.mjBodyId * 6;
            const wc = entry.mjBodyId * 6;
            const rvx = (cvel[tc + 3] ?? 0) - (cvel[wc + 3] ?? 0);
            const rvy = (cvel[tc + 4] ?? 0) - (cvel[wc + 4] ?? 0);
            const rvz = (cvel[tc + 5] ?? 0) - (cvel[wc + 5] ?? 0);
            fx -= entry.pullDamping * rvx;
            fy -= entry.pullDamping * rvy;
            fz -= entry.pullDamping * rvz;
          }

          const maxF = entry.pullForceN * 1.5;
          const fMag = Math.hypot(fx, fy, fz);
          if (fMag > maxF && fMag > 1e-9) {
            const clampScale = maxF / fMag;
            fx *= clampScale;
            fy *= clampScale;
            fz *= clampScale;
          }

          const tBase = hit.candidate.mjBodyId * 6;
          xfrc[tBase + 0] = (xfrc[tBase + 0] ?? 0) + fx;
          xfrc[tBase + 1] = (xfrc[tBase + 1] ?? 0) + fy;
          xfrc[tBase + 2] = (xfrc[tBase + 2] ?? 0) + fz;

          if (entry.mjBodyId > 0) {
            const wBase = entry.mjBodyId * 6;
            const wp = entry.mjBodyId * 3;
            xfrc[wBase + 0] = (xfrc[wBase + 0] ?? 0) - fx;
            xfrc[wBase + 1] = (xfrc[wBase + 1] ?? 0) - fy;
            xfrc[wBase + 2] = (xfrc[wBase + 2] ?? 0) - fz;
            const rx = hit.anchorJ[0] - (xipos[wp] ?? 0);
            const ry = hit.anchorJ[1] - (xipos[wp + 1] ?? 0);
            const rz = hit.anchorJ[2] - (xipos[wp + 2] ?? 0);
            xfrc[wBase + 3] = (xfrc[wBase + 3] ?? 0) - (ry * fz - rz * fy);
            xfrc[wBase + 4] = (xfrc[wBase + 4] ?? 0) - (rz * fx - rx * fz);
            xfrc[wBase + 5] = (xfrc[wBase + 5] ?? 0) - (rx * fy - ry * fx);
          }
        }
      }

      function tryAttachDynamicWeld(entry: DynamicWeldRuntime): boolean {
        if (
          !entry.engaged ||
          entry.activeCandidate !== undefined ||
          entry.candidates.length === 0
        ) {
          return false;
        }
        const hit = findNearestWeldCandidate(entry, entry.maxDistanceM);
        if (hit === undefined) {
          entry.pullingCandidate = undefined;
          return false;
        }
        if (hit.distM > entry.attachDistanceM) {
          entry.pullingCandidate = entry.pullForceN > 0 ? hit.candidate : undefined;
          return false;
        }

        const bestCand = hit.candidate;
        entry.pullingCandidate = undefined;
        const xpos = data.xpos as Float64Array;
        const xquat = data.xquat as Float64Array;
        const b1p = entry.mjBodyId * 3;
        const b1q = entry.mjBodyId * 4;
        const b2p = bestCand.mjBodyId * 3;
        const b2q = bestCand.mjBodyId * 4;
        const q1: QuatWxyz = [
          xquat[b1q] ?? 1,
          xquat[b1q + 1] ?? 0,
          xquat[b1q + 2] ?? 0,
          xquat[b1q + 3] ?? 0,
        ];
        const q2: QuatWxyz = [
          xquat[b2q] ?? 1,
          xquat[b2q + 1] ?? 0,
          xquat[b2q + 2] ?? 0,
          xquat[b2q + 3] ?? 0,
        ];
        const dp: readonly [number, number, number] = [
          (xpos[b2p] ?? 0) - (xpos[b1p] ?? 0),
          (xpos[b2p + 1] ?? 0) - (xpos[b1p + 1] ?? 0),
          (xpos[b2p + 2] ?? 0) - (xpos[b1p + 2] ?? 0),
        ];
        const q1Inv = conjWxyz(q1);
        const relPos = rotateVecByWxyz(q1Inv, dp);
        const relQuat = mulWxyz(q1Inv, q2);
        const eqData = model.eq_data as Float64Array;
        const base = bestCand.eqId * eqStride;
        eqData[base + 3] = relPos[0];
        eqData[base + 4] = relPos[1];
        eqData[base + 5] = relPos[2];
        eqData[base + 6] = relQuat[0];
        eqData[base + 7] = relQuat[1];
        eqData[base + 8] = relQuat[2];
        eqData[base + 9] = relQuat[3];
        (data.eq_active as Uint8Array)[bestCand.eqId] = 1;
        entry.activeCandidate = bestCand;
        attachedTargetBodyIds.add(bestCand.mjBodyId);
        return true;
      }

      function weldStateOf(entry: DynamicWeldRuntime): ModelWeldState {
        if (entry.activeCandidate === undefined) {
          return { engaged: entry.engaged, attached: false };
        }
        return {
          engaged: entry.engaged,
          attached: true,
          targetInstanceId: entry.activeCandidate.instanceId,
          targetBodyId: entry.activeCandidate.bodyId,
        };
      }

      const groundGeomId = scene.config.ground.enabled
        ? mj.mj_name2id(model, OBJ_GEOM, 'mica_ground')
        : -1;
      const opt = model.opt;
      let lastTimestep = -1;
      const cfBuffer: DoubleBuffer = new mj.DoubleBuffer(6);
      const rayGeomBuffer: IntBuffer = new mj.IntBuffer(1);
      const rayNormalBuffer: DoubleBuffer = new mj.DoubleBuffer(3);
      const beaconLosCheck: BeaconLosCheck = (originJ, dirJ, distM, rxBodyId) => {
        const hitDist = mj.mj_ray(
          model,
          data,
          originJ,
          dirJ,
          [1, 1, 1, 1, 1, 0],
          true,
          rxBodyId,
          rayGeomBuffer,
          rayNormalBuffer,
        );
        return hitDist < 0 || hitDist >= distM - 0.02;
      };
      const contactForces = new Map<number, number>();
      const activeContacts: {
        readonly posMm: readonly [number, number, number];
        readonly normal: readonly [number, number, number];
        readonly forceN: number;
      }[] = [];
      let contactsDirty = true;
      let disposed = false;

      function refreshContacts() {
        contactForces.clear();
        activeContacts.length = 0;
        const cfView = cfBuffer.GetView() as Float64Array;
        const contacts = data.contact;
        try {
          const ncon = Math.min(data.ncon, contacts.size());
          for (let i = 0; i < ncon; i += 1) {
            const contact = contacts.get(i);
            if (contact === undefined) continue;
            let g1 = 0;
            let g2 = 0;
            let posMm: readonly [number, number, number];
            let nVec: readonly [number, number, number];
            try {
              g1 = contact.geom1;
              g2 = contact.geom2;
              const rawPos = contact.pos;
              const rawFrame = contact.frame;
              posMm = mujocoPointToMica([rawPos?.[0] ?? 0, rawPos?.[1] ?? 0, rawPos?.[2] ?? 0]);
              nVec = mujocoVectorToMica([
                rawFrame?.[0] ?? 0,
                rawFrame?.[1] ?? 0,
                rawFrame?.[2] ?? 1,
              ]);
            } finally {
              contact.delete();
            }
            mj.mj_contactForce(model, data, i, cfBuffer);
            const rawFn = cfView[0] ?? 0;
            const fn = Math.abs(rawFn);
            contactForces.set(g1, (contactForces.get(g1) ?? 0) + fn);
            contactForces.set(g2, (contactForces.get(g2) ?? 0) + fn);
            if (fn > 1e-4) {
              const sign = (g2 === groundGeomId ? -1 : 1) * (rawFn < 0 ? -1 : 1);
              activeContacts.push({
                posMm,
                normal: [nVec[0] * sign, nVec[1] * sign, nVec[2] * sign],
                forceN: fn,
              });
            }
          }
        } finally {
          contacts.delete();
        }
        contactsDirty = false;
      }

      function ensureContacts() {
        if (contactsDirty) refreshContacts();
      }

      function detachWeldsTargetingBody(mjBodyId: number): void {
        if (!attachedTargetBodyIds.has(mjBodyId)) return;
        for (const entry of dynamicWeldMap.values()) {
          if (entry.activeCandidate?.mjBodyId === mjBodyId) {
            (data.eq_active as Uint8Array)[entry.activeCandidate.eqId] = 0;
            entry.activeCandidate = undefined;
            entry.pullingCandidate = undefined;
          } else if (entry.pullingCandidate?.mjBodyId === mjBodyId) {
            entry.pullingCandidate = undefined;
          }
        }
        attachedTargetBodyIds.delete(mjBodyId);
      }

      function readEntryLocalPose(entry: ControllableBodyRuntime): Scene3DPose {
        if (bodyActive[entry.bodyIdx] === 0) {
          return entry.lastLocalPose;
        }
        const qp = data.qpos as Float64Array;
        const p = entry.qposAdr;
        const worldPose = mujocoPoseToMica({
          positionM: [qp[p] ?? 0, qp[p + 1] ?? 0, qp[p + 2] ?? 0],
          orientation: wxyzToXyzw([qp[p + 3] ?? 1, qp[p + 4] ?? 0, qp[p + 5] ?? 0, qp[p + 6] ?? 0]),
        });
        return composeScenePose(invertScenePose(entry.instancePose), worldPose);
      }

      function readEntryVelocities(
        entry: ControllableBodyRuntime,
        localPose: Scene3DPose,
      ): {
        readonly linearVelocityMmS: readonly [number, number, number];
        readonly angularVelocityRadS: readonly [number, number, number];
      } {
        if (bodyActive[entry.bodyIdx] === 0) {
          return {
            linearVelocityMmS: [0, 0, 0],
            angularVelocityRadS: [0, 0, 0],
          };
        }
        const qv = data.qvel as Float64Array;
        const d = entry.dofAdr;
        const linWorldM = mujocoVectorToMica([qv[d] ?? 0, qv[d + 1] ?? 0, qv[d + 2] ?? 0]);
        const linInstM = rotateVecByXyzw(conjugateQuat(entry.instancePose.orientation), linWorldM);
        const angBodyLocalMica = mujocoVectorToMica([
          qv[d + 3] ?? 0,
          qv[d + 4] ?? 0,
          qv[d + 5] ?? 0,
        ]);
        const angInst = rotateVecByXyzw(localPose.orientation, angBodyLocalMica);
        return {
          linearVelocityMmS: [linInstM[0] * 1000, linInstM[1] * 1000, linInstM[2] * 1000],
          angularVelocityRadS: [angInst[0], angInst[1], angInst[2]],
        };
      }

      function writeEntryLocalPose(entry: ControllableBodyRuntime, localPose: Scene3DPose): void {
        const normalizedLocal: Scene3DPose = {
          positionMm: [localPose.positionMm[0], localPose.positionMm[1], localPose.positionMm[2]],
          orientation: normalizeBodyQuat(localPose.orientation),
        };
        entry.lastLocalPose = normalizedLocal;
        const worldPose = composeScenePose(entry.instancePose, normalizedLocal);
        const mjPose = micaPoseToMujoco(worldPose);
        const [qw, qx, qy, qz] = xyzwToWxyz(mjPose.orientation);
        const qp = data.qpos as Float64Array;
        const p = entry.qposAdr;
        qp[p] = mjPose.positionM[0];
        qp[p + 1] = mjPose.positionM[1];
        qp[p + 2] = mjPose.positionM[2];
        qp[p + 3] = qw;
        qp[p + 4] = qx;
        qp[p + 5] = qy;
        qp[p + 6] = qz;
      }

      function writeEntryLinearVelocity(
        entry: ControllableBodyRuntime,
        linearMmS: readonly [number, number, number],
      ): void {
        const linInstM: readonly [number, number, number] = [
          linearMmS[0] / 1000,
          linearMmS[1] / 1000,
          linearMmS[2] / 1000,
        ];
        const linWorldM = rotateVecByXyzw(entry.instancePose.orientation, linInstM);
        const linJ = micaVectorToMujoco(linWorldM);
        const qv = data.qvel as Float64Array;
        const d = entry.dofAdr;
        qv[d] = linJ[0];
        qv[d + 1] = linJ[1];
        qv[d + 2] = linJ[2];
      }

      function writeEntryAngularVelocity(
        entry: ControllableBodyRuntime,
        localPose: Scene3DPose,
        angularRadS: readonly [number, number, number],
      ): void {
        const angBodyLocalMica = rotateVecByXyzw(conjugateQuat(localPose.orientation), angularRadS);
        const angJ = micaVectorToMujoco(angBodyLocalMica);
        const qv = data.qvel as Float64Array;
        const d = entry.dofAdr;
        qv[d + 3] = angJ[0];
        qv[d + 4] = angJ[1];
        qv[d + 5] = angJ[2];
      }

      function pinEntryAtPark(entry: ControllableBodyRuntime): void {
        const qp = data.qpos as Float64Array;
        const qv = data.qvel as Float64Array;
        const p = entry.qposAdr;
        const d = entry.dofAdr;
        qp[p] = entry.parkPosM[0];
        qp[p + 1] = entry.parkPosM[1];
        qp[p + 2] = entry.parkPosM[2];
        qp[p + 3] = 1;
        qp[p + 4] = 0;
        qp[p + 5] = 0;
        qp[p + 6] = 0;
        for (let k = 0; k < 6; k += 1) qv[d + k] = 0;
      }

      function applyEntryInactive(entry: ControllableBodyRuntime, preserveLastPose: boolean): void {
        if (preserveLastPose && bodyActive[entry.bodyIdx] === 1) {
          entry.lastLocalPose = readEntryLocalPose(entry);
        }
        detachWeldsTargetingBody(entry.mjBodyId);
        if (drag !== undefined && model.body_rootid[drag.picked] === entry.mjBodyId) {
          drag = undefined;
        }
        if (
          righting !== undefined &&
          righting.instanceId === entry.instanceId &&
          bodyIndexMap.get(`${entry.instanceId}\u0000${entry.bodyId}`) === entry.bodyIdx
        ) {
          // Cancel righting only if it targets this body's instance root
          if (righting.mjRootId === entry.mjBodyId) {
            righting = undefined;
          }
        }
        for (let i = 0; i < entry.geomIds.length; i += 1) {
          const g = entry.geomIds[i]!;
          model.geom_contype[g] = 0;
          model.geom_conaffinity[g] = 0;
          model.geom_group[g] = 5;
        }
        if (model.body_gravcomp !== undefined) {
          model.body_gravcomp[entry.mjBodyId] = 1;
        }
        bodyActive[entry.bodyIdx] = 0;
        mjBodyActive[entry.mjBodyId] = 0;
        pinEntryAtPark(entry);
      }

      function applyEntryActive(entry: ControllableBodyRuntime, patch: ModelBodyStatePatch): void {
        const wasActive = bodyActive[entry.bodyIdx] === 1;
        const prevPose = readEntryLocalPose(entry);
        const prevVel = wasActive ? readEntryVelocities(entry, prevPose) : undefined;
        if (wasActive && patch.pose !== undefined) {
          detachWeldsTargetingBody(entry.mjBodyId);
        }
        if (!wasActive) {
          for (let i = 0; i < entry.geomIds.length; i += 1) {
            const g = entry.geomIds[i]!;
            model.geom_contype[g] = entry.origContype[i]!;
            model.geom_conaffinity[g] = entry.origConaffinity[i]!;
            model.geom_group[g] = entry.origGroup[i]!;
          }
          if (model.body_gravcomp !== undefined) {
            model.body_gravcomp[entry.mjBodyId] = 0;
          }
          bodyActive[entry.bodyIdx] = 1;
          mjBodyActive[entry.mjBodyId] = 1;
        }
        const targetPose = patch.pose ?? prevPose;
        if (patch.pose !== undefined || !wasActive) {
          writeEntryLocalPose(entry, targetPose);
          bodyDiscontinuous[entry.bodyIdx] = 1;
        }
        if (patch.linearVelocityMmS !== undefined) {
          writeEntryLinearVelocity(entry, patch.linearVelocityMmS);
        } else if (!wasActive) {
          writeEntryLinearVelocity(entry, [0, 0, 0]);
        }
        if (patch.angularVelocityRadS !== undefined) {
          writeEntryAngularVelocity(entry, targetPose, patch.angularVelocityRadS);
        } else if (!wasActive) {
          writeEntryAngularVelocity(entry, targetPose, [0, 0, 0]);
        } else if (patch.pose !== undefined && prevVel !== undefined) {
          writeEntryAngularVelocity(entry, targetPose, prevVel.angularVelocityRadS);
        }
      }

      function initializeControllableBodies(): void {
        if (!hasControllableBodies) return;
        for (const entry of controllableList) {
          entry.lastLocalPose = entry.initialLocalPose;
          if (entry.initiallyActive) {
            for (let i = 0; i < entry.geomIds.length; i += 1) {
              const g = entry.geomIds[i]!;
              model.geom_contype[g] = entry.origContype[i]!;
              model.geom_conaffinity[g] = entry.origConaffinity[i]!;
              model.geom_group[g] = entry.origGroup[i]!;
            }
            if (model.body_gravcomp !== undefined) {
              model.body_gravcomp[entry.mjBodyId] = 0;
            }
            bodyActive[entry.bodyIdx] = 1;
            mjBodyActive[entry.mjBodyId] = 1;
            writeEntryLocalPose(entry, entry.initialLocalPose);
            writeEntryLinearVelocity(entry, [0, 0, 0]);
            writeEntryAngularVelocity(entry, entry.initialLocalPose, [0, 0, 0]);
          } else {
            applyEntryInactive(entry, false);
          }
        }
        bodyDiscontinuous.fill(0);
        mj.mj_forward(model, data);
      }

      function snapshotEntryState(entry: ControllableBodyRuntime): ModelBodyState {
        const active = bodyActive[entry.bodyIdx] === 1;
        const pose = readEntryLocalPose(entry);
        const vel = readEntryVelocities(entry, pose);
        return {
          active,
          pose,
          linearVelocityMmS: vel.linearVelocityMmS,
          angularVelocityRadS: vel.angularVelocityRadS,
        };
      }

      let drag: ReturnType<typeof beginDrag> | undefined;
      let righting:
        | { instanceId: string; mjRootId: number; step: ReturnType<typeof beginRighting> }
        | undefined;
      initializeControllableBodies();
      refreshContacts();

      function requireAlive() {
        if (disposed) {
          throw new PhysicsRuntimeError(
            'physics/engine-load-failed',
            'PhysicsWorld has been disposed.',
          );
        }
      }

      const bodyOrder = Object.freeze(
        compiled.bodies.map(({ instanceId, bodyId }) => Object.freeze({ instanceId, bodyId })),
      );

      return {
        bodyCount: compiled.bodies.length,
        bodyOrder,
        bodyIndex(instanceId, bodyId) {
          return bodyIndexMap.get(`${instanceId}\u0000${bodyId}`);
        },
        setActuator(instanceId, actuatorId, command) {
          requireAlive();
          const entry = actuatorMap.get(`${instanceId}\u0000${actuatorId}`);
          if (entry === undefined) {
            throw new PhysicsRuntimeError(
              'physics/unknown-handle',
              `Unknown actuator "${actuatorId}" on instance "${instanceId}".`,
              instanceId,
            );
          }
          const scaled =
            entry.jointKind === 'slide' && entry.mode !== 'torque' ? command / 1000 : command;
          data.ctrl[entry.index] = scaled;
        },
        applyExternalWrench(wrench: PhysicsExternalWrench) {
          requireAlive();
          const idx = bodyIndexMap.get(`${wrench.instanceId}\u0000${wrench.bodyId}`);
          if (idx === undefined) {
            throw new PhysicsRuntimeError(
              'physics/unknown-handle',
              `Unknown body "${wrench.bodyId}" on instance "${wrench.instanceId}".`,
              wrench.instanceId,
            );
          }
          const mjBodyId = bodyMjIdByIndex[idx]!;
          if (mjBodyActive[mjBodyId] === 0) return;
          if (wrench.upright) {
            const root = model.body_rootid[mjBodyId] as number;
            const joint = model.body_jntadr[root] as number;
            if (joint < 0 || model.jnt_type[joint] !== mj.mjtJoint.mjJNT_FREE.value) return;
            const owner = compiled.bodies[bodyMjIdByIndex.indexOf(root)]!;
            const body = scene.placements
              .get(owner.instanceId)!
              .bodies.find((b) => b.id === owner.bodyId)!;
            drag = undefined;
            righting = {
              instanceId: owner.instanceId,
              mjRootId: root,
              step: beginRighting(
                model,
                data,
                root,
                micaPoseToMujoco(body.pose).orientation,
                mj.mjtJoint.mjJNT_FREE.value,
                mj.mjtJoint.mjJNT_HINGE.value,
                micaPointToMujoco(scene.config.gravityMmS2),
              ),
            };
            return;
          }
          if (wrench.drag !== undefined) {
            if (wrench.drag === null) {
              if (drag?.picked === mjBodyId) drag = undefined;
              return;
            }
            righting = undefined;
            if (drag?.picked !== mjBodyId || drag.mode !== wrench.drag.mode) {
              drag = beginDrag(
                model,
                data,
                mjBodyId,
                wrench.drag.mode,
                wrench.localPointMm ?? [0, 0, 0],
                mj.mjtJoint.mjJNT_FREE.value,
                micaPointToMujoco(scene.config.gravityMmS2),
              );
            }
            drag.target = micaPointToMujoco(wrench.drag.targetMm);
            return;
          }
          const base = mjBodyId * 6;
          const xfrc = data.xfrc_applied as Float64Array;
          let fxJ = 0;
          let fyJ = 0;
          let fzJ = 0;
          if (wrench.forceN !== undefined) {
            [fxJ, fyJ, fzJ] = micaVectorToMujoco(wrench.forceN);
            xfrc[base + 0] = (xfrc[base + 0] ?? 0) + fxJ;
            xfrc[base + 1] = (xfrc[base + 1] ?? 0) + fyJ;
            xfrc[base + 2] = (xfrc[base + 2] ?? 0) + fzJ;
          }
          if (wrench.torqueNm !== undefined) {
            const [txJ, tyJ, tzJ] = micaVectorToMujoco(wrench.torqueNm);
            xfrc[base + 3] = (xfrc[base + 3] ?? 0) + txJ;
            xfrc[base + 4] = (xfrc[base + 4] ?? 0) + tyJ;
            xfrc[base + 5] = (xfrc[base + 5] ?? 0) + tzJ;
          }
          if (wrench.forceN !== undefined && wrench.localPointMm !== undefined) {
            const qBase = mjBodyId * 4;
            const pBase = mjBodyId * 3;
            const xquat = data.xquat as Float64Array;
            const xpos = data.xpos as Float64Array;
            const xipos = data.xipos as Float64Array;
            const bodyQuatJ = wxyzToXyzw([
              xquat[qBase] ?? 1,
              xquat[qBase + 1] ?? 0,
              xquat[qBase + 2] ?? 0,
              xquat[qBase + 3] ?? 0,
            ]);
            const worldOffsetFromOrigin = rotateVecByXyzw(
              bodyQuatJ,
              micaPointToMujoco(wrench.localPointMm),
            );
            const rx = (xpos[pBase] ?? 0) + worldOffsetFromOrigin[0] - (xipos[pBase] ?? 0);
            const ry = (xpos[pBase + 1] ?? 0) + worldOffsetFromOrigin[1] - (xipos[pBase + 1] ?? 0);
            const rz = (xpos[pBase + 2] ?? 0) + worldOffsetFromOrigin[2] - (xipos[pBase + 2] ?? 0);
            xfrc[base + 3] = (xfrc[base + 3] ?? 0) + (ry * fzJ - rz * fyJ);
            xfrc[base + 4] = (xfrc[base + 4] ?? 0) + (rz * fxJ - rx * fzJ);
            xfrc[base + 5] = (xfrc[base + 5] ?? 0) + (rx * fyJ - ry * fxJ);
          }
        },
        step(stepSec, substeps) {
          requireAlive();
          const nextTimestep = stepSec / substeps;
          if (nextTimestep !== lastTimestep) {
            opt.timestep = nextTimestep;
            lastTimestep = nextTimestep;
          }
          if (righting && !righting.step(stepSec)) righting = undefined;
          drag?.apply();
          if (dynamicWeldMap.size > 0) {
            applyDynamicWeldPullForces();
          }
          for (let i = 0; i < substeps; i += 1) {
            if (hasControllableBodies) {
              for (const entry of controllableList) {
                if (bodyActive[entry.bodyIdx] === 0) pinEntryAtPark(entry);
              }
            }
            mj.mj_step(model, data);
          }
          if (hasControllableBodies) {
            let pinnedAny = false;
            for (const entry of controllableList) {
              if (bodyActive[entry.bodyIdx] === 0) {
                pinEntryAtPark(entry);
                pinnedAny = true;
              }
            }
            if (pinnedAny) mj.mj_forward(model, data);
          }
          (data.xfrc_applied as Float64Array).fill(0);
          if (righting) (data.qfrc_applied as Float64Array).fill(0);
          if (
            !allFinite(data.qpos as Float64Array) ||
            !allFinite(data.qvel as Float64Array) ||
            !allFinite(data.xpos as Float64Array)
          ) {
            throw new PhysicsRuntimeError(
              'physics/diverged',
              'MuJoCo simulation state diverged to non-finite values.',
            );
          }
          contactsDirty = true;
          if (dynamicWeldMap.size > 0) {
            let anyAttached = false;
            for (const entry of dynamicWeldMap.values()) {
              if (tryAttachDynamicWeld(entry)) {
                anyAttached = true;
              }
            }
            if (anyAttached) {
              mj.mj_forward(model, data);
            }
          }
          if (gnssMap.size > 0) {
            const xpos = data.xpos as Float64Array;
            const xquat = data.xquat as Float64Array;
            for (const entry of gnssMap.values()) {
              stepGnssEntry(entry, stepSec, xpos, xquat);
            }
          }
          worldStepEpoch += 1;
        },
        snapshotPoses(out, options) {
          requireAlive();
          const count = compiled.bodies.length;
          const bodyPoses =
            out !== undefined && out.length >= count * 7 ? out : new Float32Array(count * 7);
          const xpos = data.xpos as Float64Array;
          const xquat = data.xquat as Float64Array;
          const includeDebug = options?.includeDebug === true;
          const xipos = includeDebug ? (data.xipos as Float64Array) : undefined;
          const bodyComs = includeDebug ? new Float32Array(count * 3) : undefined;
          for (let i = 0; i < count; i += 1) {
            const mjId = bodyMjIdByIndex[i]!;
            const pBase = mjId * 3;
            const qBase = mjId * 4;
            const posMm = mujocoPointToMica([
              xpos[pBase] ?? 0,
              xpos[pBase + 1] ?? 0,
              xpos[pBase + 2] ?? 0,
            ]);
            const quatMica = mujocoQuatToMica(
              wxyzToXyzw([
                xquat[qBase] ?? 1,
                xquat[qBase + 1] ?? 0,
                xquat[qBase + 2] ?? 0,
                xquat[qBase + 3] ?? 0,
              ]),
            );
            const outBase = i * 7;
            bodyPoses[outBase + 0] = posMm[0];
            bodyPoses[outBase + 1] = posMm[1];
            bodyPoses[outBase + 2] = posMm[2];
            bodyPoses[outBase + 3] = quatMica[0];
            bodyPoses[outBase + 4] = quatMica[1];
            bodyPoses[outBase + 5] = quatMica[2];
            bodyPoses[outBase + 6] = quatMica[3];
            if (bodyComs !== undefined && xipos !== undefined) {
              const comMm = mujocoPointToMica([
                xipos[pBase] ?? 0,
                xipos[pBase + 1] ?? 0,
                xipos[pBase + 2] ?? 0,
              ]);
              const cBase = i * 3;
              bodyComs[cBase + 0] = comMm[0];
              bodyComs[cBase + 1] = comMm[1];
              bodyComs[cBase + 2] = comMm[2];
            }
          }
          let bodyFlags: Uint8Array | undefined;
          if (hasControllableBodies) {
            bodyFlags = new Uint8Array(count);
            for (let i = 0; i < count; i += 1) {
              let flag = bodyActive[i] !== 0 ? PHYSICS_BODY_FLAG_VISIBLE : 0;
              if (bodyDiscontinuous[i] !== 0) {
                flag |= PHYSICS_BODY_FLAG_DISCONTINUOUS;
              }
              bodyFlags[i] = flag;
            }
            bodyDiscontinuous.fill(0);
          }
          const frame = {
            bodyPoses,
            ...(bodyFlags === undefined ? {} : { bodyFlags }),
            ...(righting ? { rightingInstanceId: righting.instanceId } : {}),
          };
          if (bodyComs === undefined) return frame;
          ensureContacts();
          const contactForcesOut = new Float32Array(activeContacts.length * 7);
          for (let i = 0; i < activeContacts.length; i += 1) {
            const c = activeContacts[i]!;
            const cBase = i * 7;
            contactForcesOut[cBase + 0] = c.posMm[0];
            contactForcesOut[cBase + 1] = c.posMm[1];
            contactForcesOut[cBase + 2] = c.posMm[2];
            contactForcesOut[cBase + 3] = c.normal[0];
            contactForcesOut[cBase + 4] = c.normal[1];
            contactForcesOut[cBase + 5] = c.normal[2];
            contactForcesOut[cBase + 6] = c.forceN;
          }
          return { ...frame, bodyComs, contactForces: contactForcesOut };
        },
        snapshotSensorDebug(request: PhysicsSensorDebugRequest): PhysicsSensorDebugSnapshot {
          requireAlive();
          const xpos = data.xpos as Float64Array;
          const xquat = data.xquat as Float64Array;
          const geomXpos = data.geom_xpos as Float64Array;
          const geomXmat = data.geom_xmat as Float64Array;
          const ground = groundCameraConfig;

          let rayArraysOut: PhysicsSensorDebugRayArray[] | undefined;
          if (request.rayArrays && rayArrayMap.size > 0) {
            rayArraysOut = [];
            for (const [key, entry] of rayArrayMap) {
              const sep = key.indexOf('\u0000');
              const instanceId = key.slice(0, sep);
              const rayArrayId = key.slice(sep + 1);
              const scan = scanRayArrayDebug(
                entry,
                cameraGeoms,
                ground,
                xpos,
                xquat,
                geomXpos,
                geomXmat,
                cameraSceneRuntime,
                worldStepEpoch,
                isMjBodyActive,
              );
              rayArraysOut.push({
                instanceId,
                rayArrayId,
                originMm: scan.originMm,
                endpointsMm: scan.endpointsMm,
                hits: scan.hits,
              });
            }
          }

          let dynamicWeldsOut: PhysicsSensorDebugWeld[] | undefined;
          if (request.dynamicWelds && dynamicWeldMap.size > 0) {
            dynamicWeldsOut = [];
            for (const [key, entry] of dynamicWeldMap) {
              const sep = key.indexOf('\u0000');
              const instanceId = key.slice(0, sep);
              const weldId = key.slice(sep + 1);
              const anchorWorld = readAttachmentWorldMicaM(xpos, xquat, entry.mjBodyId, entry.pose);
              const anchorMm: readonly [number, number, number] = [
                anchorWorld.posM[0] * 1000,
                anchorWorld.posM[1] * 1000,
                anchorWorld.posM[2] * 1000,
              ];
              const attached = entry.activeCandidate !== undefined;
              const pulling = !attached && entry.engaged && entry.pullingCandidate !== undefined;
              const linkCand =
                entry.activeCandidate ?? (pulling ? entry.pullingCandidate : undefined);
              let targetMm: readonly [number, number, number] | undefined;
              if (linkCand !== undefined) {
                const pBase = linkCand.mjBodyId * 3;
                targetMm = mujocoPointToMica([
                  xpos[pBase] ?? 0,
                  xpos[pBase + 1] ?? 0,
                  xpos[pBase + 2] ?? 0,
                ]);
              }
              dynamicWeldsOut.push({
                instanceId,
                weldId,
                engaged: entry.engaged,
                attached,
                ...(pulling ? { pulling: true } : {}),
                anchorMm,
                ...(targetMm === undefined ? {} : { targetMm }),
              });
            }
          }

          let beaconLinksOut: PhysicsSensorDebugBeaconLink[] | undefined;
          if (request.beacons && beaconReceiverMap.size > 0) {
            beaconLinksOut = [];
            for (const [key, rx] of beaconReceiverMap) {
              const sep = key.indexOf('\u0000');
              const receiverInstanceId = key.slice(0, sep);
              const receiverId = key.slice(sep + 1);
              evaluateBeaconReceiverDebugLinks(
                receiverInstanceId,
                receiverId,
                rx,
                beaconsByChannel,
                xpos,
                xquat,
                beaconLosCheck,
                beaconLinksOut,
                isMjBodyActive,
              );
            }
          }

          let forceTorquesOut: PhysicsSensorDebugForceTorque[] | undefined;
          if (request.forceTorque && ftSensorMap.size > 0) {
            forceTorquesOut = [];
            const s = data.sensordata as Float64Array;
            for (const entry of ftSensorMap.values()) {
              const fBase = mujocoVectorToMica([
                s[entry.forceAdr] ?? 0,
                s[entry.forceAdr + 1] ?? 0,
                s[entry.forceAdr + 2] ?? 0,
              ]);
              const tBase = mujocoVectorToMica([
                s[entry.torqueAdr] ?? 0,
                s[entry.torqueAdr + 1] ?? 0,
                s[entry.torqueAdr + 2] ?? 0,
              ]);
              const sensorWorld = readAttachmentWorldMicaM(
                xpos,
                xquat,
                entry.mjBodyId,
                entry.meta.pose,
              );
              const forceWorldN = rotateVecByXyzw(sensorWorld.quat, fBase);
              forceTorquesOut.push({
                instanceId: entry.meta.instanceId,
                sensorId: entry.meta.sensorId,
                originMm: [
                  sensorWorld.posM[0] * 1000,
                  sensorWorld.posM[1] * 1000,
                  sensorWorld.posM[2] * 1000,
                ],
                forceWorldN,
                torqueNm: tBase,
              });
            }
          }

          let camerasOut: PhysicsSensorDebugCameraFrame[] | undefined;
          if (request.cameras !== undefined && request.cameras.length > 0 && cameraMap.size > 0) {
            camerasOut = [];
            for (const ref of request.cameras) {
              const entry = cameraMap.get(`${ref.instanceId}\u0000${ref.cameraId}`);
              if (entry === undefined) continue;
              const frame = renderCameraFrame(
                entry,
                cameraGeoms,
                ground,
                xpos,
                xquat,
                geomXpos,
                geomXmat,
                false,
                cameraSceneRuntime,
                worldStepEpoch,
                isMjBodyActive,
              );
              camerasOut.push({
                instanceId: ref.instanceId,
                cameraId: ref.cameraId,
                width: frame.width,
                height: frame.height,
                format: frame.format,
                nearMm: entry.nearMm,
                farMm: entry.farMm,
                data: frame.data,
              });
            }
          }

          return {
            simTimeMs: 0,
            ...(rayArraysOut === undefined ? {} : { rayArrays: rayArraysOut }),
            ...(dynamicWeldsOut === undefined ? {} : { dynamicWelds: dynamicWeldsOut }),
            ...(beaconLinksOut === undefined ? {} : { beaconLinks: beaconLinksOut }),
            ...(forceTorquesOut === undefined ? {} : { forceTorques: forceTorquesOut }),
            ...(camerasOut === undefined ? {} : { cameras: camerasOut }),
          };
        },
        readImu(instanceId, imuId, options): ModelImuSample {
          requireAlive();
          const entry = imuMap.get(`${instanceId}\u0000${imuId}`);
          if (entry === undefined) {
            throw new PhysicsRuntimeError(
              'physics/unknown-handle',
              `Unknown IMU "${imuId}" on instance "${instanceId}".`,
              instanceId,
            );
          }
          const s = data.sensordata as Float64Array;
          const ax = s[entry.accelAdr] ?? 0;
          const ay = s[entry.accelAdr + 1] ?? 0;
          const az = s[entry.accelAdr + 2] ?? 0;
          const gx = s[entry.gyroAdr] ?? 0;
          const gy = s[entry.gyroAdr + 1] ?? 0;
          const gz = s[entry.gyroAdr + 2] ?? 0;
          const qw = s[entry.quatAdr] ?? 1;
          const qx = s[entry.quatAdr + 1] ?? 0;
          const qy = s[entry.quatAdr + 2] ?? 0;
          const qz = s[entry.quatAdr + 3] ?? 0;

          const accelBase = mujocoVectorToMica([ax, ay, az]);
          const gyroBase = mujocoVectorToMica([gx, gy, gz]);
          const sample: ModelImuSample = {
            accelMmS2: [accelBase[0] * 1000, accelBase[1] * 1000, accelBase[2] * 1000],
            gyroRadS: gyroBase,
            orientation: mujocoQuatToMica(wxyzToXyzw([qw, qx, qy, qz])),
          };
          return options?.raw ? sample : addImuNoise(sample, entry.meta.noise, entry.sampleNoise);
        },
        readEncoder(instanceId, encoderId): ModelEncoderSample {
          requireAlive();
          const entry = encoderMap.get(`${instanceId}\u0000${encoderId}`);
          if (entry === undefined) {
            throw new PhysicsRuntimeError(
              'physics/unknown-handle',
              `Unknown encoder "${encoderId}" on instance "${instanceId}".`,
              instanceId,
            );
          }
          const scale = entry.kind === 'slide' ? 1000 : 1;
          return {
            position: ((data.qpos[entry.qposAdr] as number | undefined) ?? 0) * scale,
            velocity: ((data.qvel[entry.dofAdr] as number | undefined) ?? 0) * scale,
            effort: (data.qfrc_actuator[entry.dofAdr] as number | undefined) ?? 0,
          };
        },
        readSampleRay(instanceId, rayId): ModelSampleRayHit {
          requireAlive();
          const entry = rayMap.get(`${instanceId}\u0000${rayId}`);
          if (entry === undefined) {
            throw new PhysicsRuntimeError(
              'physics/unknown-handle',
              `Unknown sampleRay "${rayId}" on instance "${instanceId}".`,
              instanceId,
            );
          }
          const pBase = entry.bodyId * 3;
          const qBase = entry.bodyId * 4;
          const xpos = data.xpos as Float64Array;
          const xquat = data.xquat as Float64Array;
          const bodyPosM: readonly [number, number, number] = [
            xpos[pBase] ?? 0,
            xpos[pBase + 1] ?? 0,
            xpos[pBase + 2] ?? 0,
          ];
          const bodyQuatJ = wxyzToXyzw([
            xquat[qBase] ?? 1,
            xquat[qBase + 1] ?? 0,
            xquat[qBase + 2] ?? 0,
            xquat[qBase + 3] ?? 0,
          ]);
          const rayMj = micaPoseToMujoco(entry.ray.pose);
          const localOffset = rotateVecByXyzw(bodyQuatJ, rayMj.positionM);
          const origin = [
            bodyPosM[0] + localOffset[0],
            bodyPosM[1] + localOffset[1],
            bodyPosM[2] + localOffset[2],
          ];
          // Mica +Z ray axis in MuJoCo coordinates is [0, -1, 0]
          const localDirJ = rotateVecByXyzw(rayMj.orientation, [0, -1, 0]);
          const worldDirJ = rotateVecByXyzw(bodyQuatJ, localDirJ);
          const distM = mj.mj_ray(
            model,
            data,
            origin,
            [worldDirJ[0], worldDirJ[1], worldDirJ[2]],
            [1, 1, 1, 1, 1, 0],
            true,
            entry.bodyId,
            rayGeomBuffer,
            rayNormalBuffer,
          );
          const distMm = distM * 1000;
          if (distM >= 0 && distMm <= entry.ray.lengthMm) {
            const nView = rayNormalBuffer.GetView() as Float64Array;
            const gView = rayGeomBuffer.GetView() as Int32Array;
            const hitGeomId = gView[0] ?? -1;
            const sampler = hitGeomId >= 0 ? opticalSurfaceByGeomId.get(hitGeomId) : undefined;
            let reflectance: number | undefined;
            let color: readonly [number, number, number] | undefined;
            const hitX = origin[0]! + distM * worldDirJ[0];
            const hitY = origin[1]! + distM * worldDirJ[1];
            const hitZ = origin[2]! + distM * worldDirJ[2];
            const [hitXMicaMm, hitYMicaMm, hitZMicaMm] = mujocoPointToMica([hitX, hitY, hitZ]);
            const tapeHit =
              sceneTapes.length === 0
                ? undefined
                : sampleSceneTapes(sceneTapes, hitXMicaMm, hitYMicaMm, hitZMicaMm);
            if (tapeHit !== undefined) {
              reflectance = tapeHit.reflectance;
              color = tapeHit.color;
            } else if (hitGeomId === groundGeomId && groundTexture !== undefined) {
              const sampled = sampleGroundSurface(
                groundTexture,
                hitXMicaMm,
                hitZMicaMm,
                undefined,
                undefined,
              );
              if (sampled !== undefined) {
                reflectance = sampled.reflectance;
                color = sampled.color;
              }
            } else if (sampler !== undefined) {
              if (sampler.map !== undefined && sampler.sizeMm !== undefined) {
                const geomPos = data.geom_xpos as Float64Array;
                const geomMat = data.geom_xmat as Float64Array;
                const g3 = hitGeomId * 3;
                const g9 = hitGeomId * 9;
                const dx = hitX - (geomPos[g3] ?? 0);
                const dy = hitY - (geomPos[g3 + 1] ?? 0);
                const dz = hitZ - (geomPos[g3 + 2] ?? 0);
                const lx =
                  (geomMat[g9] ?? 1) * dx +
                  (geomMat[g9 + 3] ?? 0) * dy +
                  (geomMat[g9 + 6] ?? 0) * dz;
                const ly =
                  (geomMat[g9 + 1] ?? 0) * dx +
                  (geomMat[g9 + 4] ?? 1) * dy +
                  (geomMat[g9 + 7] ?? 0) * dz;
                const lz =
                  (geomMat[g9 + 2] ?? 0) * dx +
                  (geomMat[g9 + 5] ?? 0) * dy +
                  (geomMat[g9 + 8] ?? 1) * dz;
                const localColliderJ: readonly [number, number, number] = sampler.isZAligned
                  ? [lx, -lz, ly]
                  : [lx, ly, lz];
                const [lxMm, , lzMm] = mujocoPointToMica(localColliderJ);
                const u = lxMm / sampler.sizeMm[0] + 0.5;
                const v = lzMm / sampler.sizeMm[1] + 0.5;
                const sampled = sampleRasterTexture(
                  sampler.map,
                  u,
                  v,
                  sampler.fallbackColor,
                  sampler.fallbackReflectance,
                );
                reflectance = sampled.reflectance;
                color = sampled.color;
              } else {
                reflectance = sampler.fallbackReflectance;
                color = sampler.fallbackColor;
              }
            }
            return {
              hit: true,
              distanceMm: distMm,
              normal: mujocoVectorToMica([nView[0] ?? 0, nView[1] ?? 0, nView[2] ?? 0]),
              ...(reflectance === undefined ? {} : { reflectance }),
              ...(color === undefined ? {} : { color }),
            };
          }
          return {
            hit: false,
            distanceMm: entry.ray.lengthMm,
            normal: [0, 0, 0],
          };
        },
        readContact(instanceId, sensorId): ModelContactSample {
          requireAlive();
          const geomId = contactMap.get(`${instanceId}\u0000${sensorId}`);
          if (geomId === undefined) {
            throw new PhysicsRuntimeError(
              'physics/unknown-handle',
              `Unknown contactSensor "${sensorId}" on instance "${instanceId}".`,
              instanceId,
            );
          }
          ensureContacts();
          const normalForceN = contactForces.get(geomId) ?? 0;
          return {
            inContact: normalForceN > 0,
            normalForceN,
          };
        },
        readMagneticField(instanceId, sensorId): ModelMagneticFieldSample {
          requireAlive();
          const entry = magSensorMap.get(`${instanceId}\u0000${sensorId}`);
          if (entry === undefined) {
            throw new PhysicsRuntimeError(
              'physics/unknown-handle',
              `Unknown magneticSensor "${sensorId}" on instance "${instanceId}".`,
              instanceId,
            );
          }
          return evaluateMagneticSensor(
            entry,
            pathsByChannel,
            magnetsByChannel,
            scene.config.earthMagneticFieldUt,
            data.xpos as Float64Array,
            data.xquat as Float64Array,
            isMjBodyActive,
          );
        },
        readGnss(instanceId, gnssId): ModelGnssSample {
          requireAlive();
          const entry = gnssMap.get(`${instanceId}\u0000${gnssId}`);
          if (entry === undefined) {
            throw new PhysicsRuntimeError(
              'physics/unknown-handle',
              `Unknown gnss "${gnssId}" on instance "${instanceId}".`,
              instanceId,
            );
          }
          return readGnssSample(
            entry,
            scene.config,
            data.xpos as Float64Array,
            data.xquat as Float64Array,
            (originJ, dirJ, excludeBodyId) => {
              const dist = mj.mj_ray(
                model,
                data,
                originJ,
                dirJ,
                [1, 1, 1, 1, 1, 0],
                true,
                excludeBodyId,
                rayGeomBuffer,
                rayNormalBuffer,
              );
              return dist >= 0;
            },
          );
        },
        readCamera(instanceId, cameraId): ModelCameraFrame {
          requireAlive();
          const entry = cameraMap.get(`${instanceId}\u0000${cameraId}`);
          if (entry === undefined) {
            throw new PhysicsRuntimeError(
              'physics/unknown-handle',
              `Unknown camera "${cameraId}" on instance "${instanceId}".`,
              instanceId,
            );
          }
          return renderCameraFrame(
            entry,
            cameraGeoms,
            groundCameraConfig,
            data.xpos as Float64Array,
            data.xquat as Float64Array,
            data.geom_xpos as Float64Array,
            data.geom_xmat as Float64Array,
            true,
            cameraSceneRuntime,
            worldStepEpoch,
            isMjBodyActive,
          );
        },
        readRayArray(instanceId, arrayId): ModelRayArraySample {
          requireAlive();
          const entry = rayArrayMap.get(`${instanceId}\u0000${arrayId}`);
          if (entry === undefined) {
            throw new PhysicsRuntimeError(
              'physics/unknown-handle',
              `Unknown rayArray "${arrayId}" on instance "${instanceId}".`,
              instanceId,
            );
          }
          return scanRayArray(
            entry,
            cameraGeoms,
            groundCameraConfig,
            data.xpos as Float64Array,
            data.xquat as Float64Array,
            data.geom_xpos as Float64Array,
            data.geom_xmat as Float64Array,
            cameraSceneRuntime,
            worldStepEpoch,
            isMjBodyActive,
          );
        },
        readForceTorque(instanceId, sensorId): ModelForceTorqueSample {
          requireAlive();
          const entry = ftSensorMap.get(`${instanceId}\u0000${sensorId}`);
          if (entry === undefined) {
            throw new PhysicsRuntimeError(
              'physics/unknown-handle',
              `Unknown forceTorqueSensor "${sensorId}" on instance "${instanceId}".`,
              instanceId,
            );
          }
          const s = data.sensordata as Float64Array;
          const fx = s[entry.forceAdr] ?? 0;
          const fy = s[entry.forceAdr + 1] ?? 0;
          const fz = s[entry.forceAdr + 2] ?? 0;
          const tx = s[entry.torqueAdr] ?? 0;
          const ty = s[entry.torqueAdr + 1] ?? 0;
          const tz = s[entry.torqueAdr + 2] ?? 0;
          const fBase = mujocoVectorToMica([fx, fy, fz]);
          const tBase = mujocoVectorToMica([tx, ty, tz]);
          const fStd = entry.meta.noise?.forceStdN ?? 0;
          const tStd = entry.meta.noise?.torqueStdNm ?? 0;
          return {
            forceN: [
              fBase[0] + (fStd > 0 ? entry.sampleNoise() * fStd : 0),
              fBase[1] + (fStd > 0 ? entry.sampleNoise() * fStd : 0),
              fBase[2] + (fStd > 0 ? entry.sampleNoise() * fStd : 0),
            ],
            torqueNm: [
              tBase[0] + (tStd > 0 ? entry.sampleNoise() * tStd : 0),
              tBase[1] + (tStd > 0 ? entry.sampleNoise() * tStd : 0),
              tBase[2] + (tStd > 0 ? entry.sampleNoise() * tStd : 0),
            ],
          };
        },
        setWeld(instanceId, weldId, engaged): ModelWeldState {
          requireAlive();
          const entry = dynamicWeldMap.get(`${instanceId}\u0000${weldId}`);
          if (entry === undefined) {
            throw new PhysicsRuntimeError(
              'physics/unknown-handle',
              `Unknown dynamicWeld "${weldId}" on instance "${instanceId}".`,
              instanceId,
            );
          }
          entry.engaged = engaged;
          if (!engaged) {
            entry.pullingCandidate = undefined;
            if (entry.activeCandidate !== undefined) {
              (data.eq_active as Uint8Array)[entry.activeCandidate.eqId] = 0;
              attachedTargetBodyIds.delete(entry.activeCandidate.mjBodyId);
              entry.activeCandidate = undefined;
              mj.mj_forward(model, data);
              worldStepEpoch += 1;
            }
          } else if (tryAttachDynamicWeld(entry)) {
            mj.mj_forward(model, data);
            worldStepEpoch += 1;
          }
          return weldStateOf(entry);
        },
        readWeld(instanceId, weldId): ModelWeldState {
          requireAlive();
          const entry = dynamicWeldMap.get(`${instanceId}\u0000${weldId}`);
          if (entry === undefined) {
            throw new PhysicsRuntimeError(
              'physics/unknown-handle',
              `Unknown dynamicWeld "${weldId}" on instance "${instanceId}".`,
              instanceId,
            );
          }
          return weldStateOf(entry);
        },
        readScalarField(instanceId, sensorId): ModelScalarFieldSample {
          requireAlive();
          const entry = scalarSensorMap.get(`${instanceId}\u0000${sensorId}`);
          if (entry === undefined) {
            throw new PhysicsRuntimeError(
              'physics/unknown-handle',
              `Unknown scalarSensor "${sensorId}" on instance "${instanceId}".`,
              instanceId,
            );
          }
          return evaluateScalarSensor(
            entry,
            scalarSourcesByChannel,
            data.xpos as Float64Array,
            data.xquat as Float64Array,
            isMjBodyActive,
          );
        },
        readBeacon(instanceId, receiverId): ModelBeaconScan {
          requireAlive();
          const entry = beaconReceiverMap.get(`${instanceId}\u0000${receiverId}`);
          if (entry === undefined) {
            throw new PhysicsRuntimeError(
              'physics/unknown-handle',
              `Unknown beaconReceiver "${receiverId}" on instance "${instanceId}".`,
              instanceId,
            );
          }
          return evaluateBeaconReceiver(
            entry,
            beaconsByChannel,
            data.xpos as Float64Array,
            data.xquat as Float64Array,
            beaconLosCheck,
            isMjBodyActive,
          );
        },
        setBodyState(instanceId, bodyId, patch): ModelBodyState {
          requireAlive();
          const entry = controllableMap.get(`${instanceId}\u0000${bodyId}`);
          if (entry === undefined) {
            throw new PhysicsRuntimeError(
              'physics/unknown-handle',
              `Unknown controllable body "${bodyId}" on instance "${instanceId}".`,
              instanceId,
            );
          }
          validateBodyStatePatch(patch, instanceId);
          if (patch.active === false) {
            applyEntryInactive(entry, true);
          } else if (patch.active === true || bodyActive[entry.bodyIdx] === 1) {
            applyEntryActive(entry, patch);
          } else {
            if (patch.pose !== undefined) {
              entry.lastLocalPose = {
                positionMm: [
                  patch.pose.positionMm[0],
                  patch.pose.positionMm[1],
                  patch.pose.positionMm[2],
                ],
                orientation: normalizeBodyQuat(patch.pose.orientation),
              };
            }
          }
          mj.mj_forward(model, data);
          contactsDirty = true;
          worldStepEpoch += 1;
          return snapshotEntryState(entry);
        },
        readBodyState(instanceId, bodyId): ModelBodyState {
          requireAlive();
          const entry = controllableMap.get(`${instanceId}\u0000${bodyId}`);
          if (entry === undefined) {
            throw new PhysicsRuntimeError(
              'physics/unknown-handle',
              `Unknown controllable body "${bodyId}" on instance "${instanceId}".`,
              instanceId,
            );
          }
          return snapshotEntryState(entry);
        },
        reset() {
          requireAlive();
          drag = undefined;
          righting = undefined;
          for (const entry of dynamicWeldMap.values()) {
            if (entry.activeCandidate !== undefined) {
              (data.eq_active as Uint8Array)[entry.activeCandidate.eqId] = 0;
              entry.activeCandidate = undefined;
            }
            entry.pullingCandidate = undefined;
            entry.engaged = false;
          }
          attachedTargetBodyIds.clear();
          mj.mj_resetData(model, data);
          (data.ctrl as Float64Array).fill(0);
          (data.xfrc_applied as Float64Array).fill(0);
          mj.mj_forward(model, data);
          initializeControllableBodies();
          for (const entry of imuMap.values()) {
            entry.sampleNoise = createNormalSampler(
              hashSeed(baseSeed, entry.meta.instanceId, entry.meta.imuId),
            );
          }
          for (const entry of magSensorMap.values()) {
            entry.sampleNoise = createNormalSampler(entry.seed);
          }
          for (const entry of gnssMap.values()) {
            entry.sampleNoise = createNormalSampler(entry.seed);
            entry.driftEnuM = [0, 0, 0];
            entry.prevPosM = undefined;
            entry.velMicaMS = [0, 0, 0];
          }
          for (const entry of cameraMap.values()) {
            entry.sampleNoise = createCachedNormalSampler(entry.seed);
          }
          for (const entry of rayArrayMap.values()) {
            entry.sampleNoise = createNormalSampler(entry.seed);
          }
          for (const entry of ftSensorMap.values()) {
            entry.sampleNoise = createNormalSampler(entry.seed);
          }
          for (const entry of scalarSensorMap.values()) {
            entry.sampleNoise = createNormalSampler(entry.seed);
          }
          for (const entry of beaconReceiverMap.values()) {
            entry.sampleNoise = createNormalSampler(entry.seed);
          }
          contactsDirty = true;
          worldStepEpoch += 1;
        },
        dispose() {
          if (disposed) return;
          disposed = true;
          opt.delete();
          cfBuffer.delete();
          rayGeomBuffer.delete();
          rayNormalBuffer.delete();
          data.delete();
          model.delete();
        },
      };
    },
  };
}
