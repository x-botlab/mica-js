import loadMujoco, {
  type DoubleBuffer,
  type IntBuffer,
  type MainModule,
  type MjData,
  type MjModel,
} from '@mujoco/mujoco';
import type {
  ModelCameraFrame,
  ModelContactSample,
  ModelEncoderSample,
  ModelGnssSample,
  ModelImuSample,
  ModelMagneticFieldSample,
  ModelSampleRayHit,
} from '@mica-js/sdk/fused';
import {
  PhysicsRuntimeError,
  micaPointToMujoco,
  micaPoseToMujoco,
  micaVectorToMujoco,
  mujocoPointToMica,
  mujocoQuatToMica,
  mujocoVectorToMica,
  wxyzToXyzw,
  type CompiledPhysicsScene,
  type PhysicsEngine,
  type PhysicsExternalWrench,
  type PhysicsWorld,
} from '@mica-js/sdk/view3d';
import { compileSceneToMjcf, type CompiledMjcfImu, type CompiledMjcfSampleRay } from './mjcf.js';
import { renderCameraFrame, type CompiledCameraGeom, type LiveCameraEntry } from './camera.js';
import {
  buildOpticalSampler,
  sampleRasterTexture,
  type CompiledOpticalSampler,
} from './optical.js';
import {
  evaluateMagneticSensor,
  readGnssSample,
  rotateVecByXyzw,
  stepGnssEntry,
  type LiveGnssState,
  type LiveMagneticPathSource,
  type LiveMagneticSensorEntry,
  type LiveMagnetSource,
} from './sensors.js';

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

function hashSeed(baseSeed: number, instanceId: string, sensorId: string): number {
  let h = (baseSeed ^ 2166136261) >>> 0;
  for (const text of [instanceId, '\u0000', sensorId]) {
    for (let i = 0; i < text.length; i += 1) {
      h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0;
    }
  }
  return h || 1;
}

function createNormalSampler(seed: number): () => number {
  let state = seed >>> 0;
  const nextUniform = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return () => {
    const u1 = Math.max(1e-12, nextUniform());
    const u2 = nextUniform();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };
}

function allFinite(values: ArrayLike<number>): boolean {
  for (let i = 0; i < values.length; i += 1) {
    if (!Number.isFinite(values[i]!)) return false;
  }
  return true;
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

      const bodyIndexMap = new Map<string, number>();
      const bodyMjIdByIndex: number[] = [];
      compiled.bodies.forEach((entry, index) => {
        const mjId = mj.mj_name2id(model, OBJ_BODY, entry.mjName);
        bodyIndexMap.set(`${entry.instanceId}\u0000${entry.bodyId}`, index);
        bodyMjIdByIndex.push(mjId);
      });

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
        cameraMap.set(`${cam.instanceId}\u0000${cam.cameraId}`, {
          mjBodyId: resolveBodyId(cam.bodyMjName),
          pose: cam.pose,
          width: cam.width,
          height: cam.height,
          fovDeg: cam.fovDeg,
          nearMm: cam.nearMm,
          farMm: cam.farMm,
          format: cam.format,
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

      const groundGeomId = scene.config.ground.enabled
        ? mj.mj_name2id(model, OBJ_GEOM, 'mica_ground')
        : -1;
      const opt = model.opt;
      let lastTimestep = -1;
      const cfBuffer: DoubleBuffer = new mj.DoubleBuffer(6);
      const rayGeomBuffer: IntBuffer = new mj.IntBuffer(1);
      const rayNormalBuffer: DoubleBuffer = new mj.DoubleBuffer(3);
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

      refreshContacts();

      function requireAlive() {
        if (disposed) {
          throw new PhysicsRuntimeError(
            'physics/engine-load-failed',
            'PhysicsWorld has been disposed.',
          );
        }
      }

      return {
        bodyCount: compiled.bodies.length,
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
          for (let i = 0; i < substeps; i += 1) {
            mj.mj_step(model, data);
          }
          (data.xfrc_applied as Float64Array).fill(0);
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
          if (gnssMap.size > 0) {
            const xpos = data.xpos as Float64Array;
            const xquat = data.xquat as Float64Array;
            for (const entry of gnssMap.values()) {
              stepGnssEntry(entry, stepSec, xpos, xquat);
            }
          }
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
          if (bodyComs === undefined) return { bodyPoses };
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
          return { bodyPoses, bodyComs, contactForces: contactForcesOut };
        },
        readImu(instanceId, imuId): ModelImuSample {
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
          const aStd = entry.meta.noise?.accelStdMmS2 ?? 0;
          const gStd = entry.meta.noise?.gyroStdRadS ?? 0;

          const accelMmS2: readonly [number, number, number] = [
            accelBase[0] * 1000 + (aStd > 0 ? entry.sampleNoise() * aStd : 0),
            accelBase[1] * 1000 + (aStd > 0 ? entry.sampleNoise() * aStd : 0),
            accelBase[2] * 1000 + (aStd > 0 ? entry.sampleNoise() * aStd : 0),
          ];
          const gyroRadS: readonly [number, number, number] = [
            gyroBase[0] + (gStd > 0 ? entry.sampleNoise() * gStd : 0),
            gyroBase[1] + (gStd > 0 ? entry.sampleNoise() * gStd : 0),
            gyroBase[2] + (gStd > 0 ? entry.sampleNoise() * gStd : 0),
          ];
          const orientation = mujocoQuatToMica(wxyzToXyzw([qw, qx, qy, qz]));
          return { accelMmS2, gyroRadS, orientation };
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
            [1, 1, 1, 1, 1, 1],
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
            if (sampler !== undefined) {
              if (sampler.map !== undefined && sampler.sizeMm !== undefined) {
                const hitX = origin[0]! + distM * worldDirJ[0];
                const hitY = origin[1]! + distM * worldDirJ[1];
                const hitZ = origin[2]! + distM * worldDirJ[2];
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
                [1, 1, 1, 1, 1, 1],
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
            { enabled: scene.config.ground.enabled, yM: scene.config.ground.yMm / 1000 },
            data.xpos as Float64Array,
            data.xquat as Float64Array,
            data.geom_xpos as Float64Array,
            data.geom_xmat as Float64Array,
          );
        },
        reset() {
          requireAlive();
          mj.mj_resetData(model, data);
          (data.ctrl as Float64Array).fill(0);
          (data.xfrc_applied as Float64Array).fill(0);
          mj.mj_forward(model, data);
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
          contactsDirty = true;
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
