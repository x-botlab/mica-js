import type {
  Scene3DContactEndpoint,
  Scene3DDocument,
  Scene3DInstance,
  Scene3DMount,
  Scene3DPose,
} from '@mica-js/document/scene-3d';
import type { VerifiedPackage } from '../fused/package.js';
import {
  createHeadlessControlHandle,
  createHeadlessTouchSurfaceHandle,
  NOOP_LED_HANDLE,
  NOOP_SCREEN_HANDLE,
} from './electrical.js';
import { IDENTITY_POSE } from './helpers.js';
import type {
  View3DActuator,
  View3DBeacon,
  View3DBeaconReceiver,
  View3DBody,
  View3DCamera,
  View3DCollider,
  View3DConnector,
  View3DContact,
  View3DContactSensor,
  View3DContext,
  View3DControl,
  View3DDynamicWeld,
  View3DEncoder,
  View3DEqualityConstraint,
  View3DForceTorqueSensor,
  View3DGnss,
  View3DImu,
  View3DJoint,
  View3DLed,
  View3DMagnet,
  View3DMagneticPath,
  View3DMagneticSensor,
  View3DNode,
  View3DOptionalPose,
  View3DPinReference,
  View3DPlacement,
  View3DRasterTexture,
  View3DRayArray,
  View3DRenderScene,
  View3DSampleRay,
  View3DScalarSensor,
  View3DScalarSource,
  View3DScreen,
  View3DScreenDescriptor,
  View3DSnapSurface,
  View3DTouchSurface,
} from './types.js';

function withDefaultPose<T extends { readonly pose: Scene3DPose }>(
  input: View3DOptionalPose<T>,
): T {
  return { ...input, pose: input.pose ?? IDENTITY_POSE } as T;
}

export function createRegistration(
  scene: View3DRenderScene,
  instance: Scene3DInstance,
  mount: Scene3DMount | undefined,
  device: VerifiedPackage,
  props: View3DContext['props'],
) {
  const bodies = new Map<string, View3DBody>();
  const colliders = new Map<string, View3DCollider>();
  const joints = new Map<string, View3DJoint>();
  const actuators = new Map<string, View3DActuator>();
  const connectors = new Map<string, View3DConnector>();
  const contacts = new Map<string, View3DContact>();
  const pinReferences: View3DPinReference[] = [];
  const snapSurfaces = new Map<string, View3DSnapSurface>();
  const sampleRays = new Map<string, View3DSampleRay>();
  const imus = new Map<string, View3DImu>();
  const encoders = new Map<string, View3DEncoder>();
  const contactSensors = new Map<string, View3DContactSensor>();
  const magneticPaths = new Map<string, View3DMagneticPath>();
  const magnets = new Map<string, View3DMagnet>();
  const magneticSensors = new Map<string, View3DMagneticSensor>();
  const gnssSensors = new Map<string, View3DGnss>();
  const cameras = new Map<string, View3DCamera>();
  const equalityConstraints = new Map<string, View3DEqualityConstraint>();
  const rayArrays = new Map<string, View3DRayArray>();
  const forceTorqueSensors = new Map<string, View3DForceTorqueSensor>();
  const dynamicWelds = new Map<string, View3DDynamicWeld>();
  const scalarSources = new Map<string, View3DScalarSource>();
  const scalarSensors = new Map<string, View3DScalarSensor>();
  const beacons = new Map<string, View3DBeacon>();
  const beaconReceivers = new Map<string, View3DBeaconReceiver>();
  const leds = new Map<string, View3DLed>();
  const controls = new Map<string, View3DControl>();
  const screens = new Map<string, View3DScreenDescriptor>();
  const touchSurfaces = new Map<string, View3DTouchSurface>();
  const nodes = new Map<string, View3DNode>();
  const pending: Promise<unknown>[] = [];
  let sealed = false;

  function add<T extends { readonly id: string }>(collection: Map<string, T>, input: T): T {
    requireOpen();
    if (typeof input.id !== 'string' || input.id.trim() === '' || collection.has(input.id)) {
      throw new Error(`Missing or duplicate declaration ID ${JSON.stringify(input.id)}`);
    }
    const snapshot = structuredClone(input);
    collection.set(snapshot.id, snapshot);
    return snapshot;
  }

  function requireOpen() {
    if (sealed) throw new Error('3D declarations must be registered during create(ctx)');
  }

  function registerNode<T extends View3DNode>(input: T): T {
    const node = add<View3DNode>(nodes, input);
    if (node.pose !== undefined) checkPose(node.pose);
    return node as T;
  }

  async function drain() {
    sealed = true;
    return Promise.allSettled(pending);
  }

  const context: View3DContext = {
    props,
    readAsset(path) {
      requireOpen();
      return device.read(path);
    },
    addBody(input) {
      const body = add(bodies, withDefaultPose(input));
      checkPose(body.pose);
      if (body.kind !== 'fixed' && body.kind !== 'dynamic')
        throw new Error(`Invalid body kind for ${body.id}`);
      if (
        body.kind === 'fixed' &&
        (body.massKg !== undefined || body.comMm !== undefined || body.inertiaKgMm2 !== undefined)
      ) {
        throw new Error(
          `physics/invalid-inertial: Fixed body ${body.id} cannot declare inertial overrides`,
        );
      }
      if (body.massKg !== undefined && (!Number.isFinite(body.massKg) || body.massKg <= 0)) {
        throw new Error(`physics/invalid-inertial: Body ${body.id} massKg must be positive`);
      }
      if (body.comMm !== undefined && !finiteTuple(body.comMm, 3)) {
        throw new Error(
          `physics/invalid-inertial: Body ${body.id} comMm must have 3 finite coordinates`,
        );
      }
      if (
        body.inertiaKgMm2 !== undefined &&
        (!finiteTuple(body.inertiaKgMm2, 3) || body.inertiaKgMm2.some((value) => value <= 0))
      ) {
        throw new Error(`physics/invalid-inertial: Body ${body.id} inertiaKgMm2 must be positive`);
      }
      if (body.initiallyActive !== undefined && typeof body.initiallyActive !== 'boolean') {
        throw new Error(
          `physics/invalid-body-state: Body ${body.id} initiallyActive must be a boolean`,
        );
      }
      if (body.controllable !== undefined && typeof body.controllable !== 'boolean') {
        throw new Error(
          `physics/invalid-body-state: Body ${body.id} controllable must be a boolean`,
        );
      }
      if (body.initiallyActive === false && body.controllable === false) {
        throw new Error(
          `physics/invalid-body-state: Inactive pool body ${body.id} cannot disable controllable`,
        );
      }
      const isControllable = body.controllable === true || body.initiallyActive === false;
      if (isControllable) {
        if (body.kind !== 'dynamic') {
          throw new Error(
            `physics/invalid-body-state: Fixed body ${body.id} cannot be controllable or initiallyInactive`,
          );
        }
        if (mount !== undefined) {
          throw new Error(
            `physics/invalid-body-state: Mounted body ${body.id} cannot be controllable or initiallyInactive`,
          );
        }
      }
    },
    addCollider(input) {
      const collider = add(colliders, input);
      if (collider.pose !== undefined) checkPose(collider.pose);
      checkColliderShape(collider.id, collider.shape);
      if (collider.material !== undefined) {
        const { friction, restitution, densityKgM3 } = collider.material;
        if (
          friction !== undefined &&
          (!Array.isArray(friction) ||
            friction.length < 1 ||
            friction.length > 3 ||
            friction.some((value) => !Number.isFinite(value) || value < 0))
        ) {
          throw new Error(`physics/invalid-collider: Collider ${collider.id} friction is invalid`);
        }
        if (
          restitution !== undefined &&
          (!Number.isFinite(restitution) || restitution < 0 || restitution > 1)
        ) {
          throw new Error(
            `physics/invalid-collider: Collider ${collider.id} restitution must be in [0, 1]`,
          );
        }
        if (densityKgM3 !== undefined && (!Number.isFinite(densityKgM3) || densityKgM3 <= 0)) {
          throw new Error(
            `physics/invalid-collider: Collider ${collider.id} densityKgM3 must be positive`,
          );
        }
      }
      if (collider.collisionGroup !== undefined && !isUint32(collider.collisionGroup)) {
        throw new Error(
          `physics/invalid-collider: Collider ${collider.id} collisionGroup must be a uint32`,
        );
      }
      if (collider.collisionMask !== undefined && !isUint32(collider.collisionMask)) {
        throw new Error(
          `physics/invalid-collider: Collider ${collider.id} collisionMask must be a uint32`,
        );
      }
      if (collider.surface !== undefined) {
        const { reflectance, color, map, sizeMm } = collider.surface;
        if (reflectance === undefined && color === undefined && map === undefined) {
          throw new Error(
            `physics/invalid-collider: Collider ${collider.id} surface must declare reflectance, color, or map`,
          );
        }
        if (
          reflectance !== undefined &&
          (!Number.isFinite(reflectance) || reflectance < 0 || reflectance > 1)
        ) {
          throw new Error(
            `physics/invalid-collider: Collider ${collider.id} surface reflectance must be in [0, 1]`,
          );
        }
        if (color !== undefined && !isHexColor(color)) {
          throw new Error(
            `physics/invalid-collider: Collider ${collider.id} surface color must be #rrggbb`,
          );
        }
        if (sizeMm !== undefined && (!finiteTuple(sizeMm, 2) || sizeMm.some((v) => v <= 0))) {
          throw new Error(
            `physics/invalid-collider: Collider ${collider.id} surface sizeMm must be positive`,
          );
        }
        if (map !== undefined) {
          checkRasterTexture(`physics/invalid-collider: Collider ${collider.id} surface map`, map);
          if (sizeMm === undefined && collider.shape.type !== 'box') {
            throw new Error(
              `physics/invalid-collider: Collider ${collider.id} non-box surface map requires sizeMm`,
            );
          }
        }
      }
    },
    addJoint(input) {
      const joint = add(joints, { ...input, localPose: input.localPose ?? IDENTITY_POSE });
      checkPose(joint.localPose);
      if (
        joint.kind !== 'fixed' &&
        joint.kind !== 'hinge' &&
        joint.kind !== 'slide' &&
        joint.kind !== 'ball'
      )
        throw new Error(`physics/invalid-joint: Invalid joint kind for ${joint.id}`);
      if (
        joint.limits !== undefined &&
        (!finiteTuple(joint.limits, 2) || joint.limits[0] >= joint.limits[1])
      ) {
        throw new Error(`physics/invalid-joint: Joint ${joint.id} limits must satisfy min < max`);
      }
      if (joint.damping !== undefined && (!Number.isFinite(joint.damping) || joint.damping < 0)) {
        throw new Error(`physics/invalid-joint: Joint ${joint.id} damping must be non-negative`);
      }
      if (
        joint.frictionLoss !== undefined &&
        (!Number.isFinite(joint.frictionLoss) || joint.frictionLoss < 0)
      ) {
        throw new Error(
          `physics/invalid-joint: Joint ${joint.id} frictionLoss must be non-negative`,
        );
      }
      if (
        joint.armature !== undefined &&
        (!Number.isFinite(joint.armature) || joint.armature < 0)
      ) {
        throw new Error(`physics/invalid-joint: Joint ${joint.id} armature must be non-negative`);
      }
      if (
        joint.stiffness !== undefined &&
        (!Number.isFinite(joint.stiffness) || joint.stiffness < 0)
      ) {
        throw new Error(`physics/invalid-joint: Joint ${joint.id} stiffness must be non-negative`);
      }
      if (joint.springRef !== undefined && !Number.isFinite(joint.springRef)) {
        throw new Error(`physics/invalid-joint: Joint ${joint.id} springRef must be finite`);
      }
    },
    addActuator: (input) => {
      const actuator = add(actuators, input);
      if (
        actuator.mode !== undefined &&
        actuator.mode !== 'torque' &&
        actuator.mode !== 'velocity' &&
        actuator.mode !== 'position'
      ) {
        throw new Error(`physics/invalid-actuator: Actuator ${actuator.id} has an invalid mode`);
      }
      if (
        actuator.maxEffort !== undefined &&
        (!Number.isFinite(actuator.maxEffort) || actuator.maxEffort <= 0)
      ) {
        throw new Error(
          `physics/invalid-actuator: Actuator ${actuator.id} maxEffort must be positive`,
        );
      }
      if (actuator.kp !== undefined && (!Number.isFinite(actuator.kp) || actuator.kp < 0)) {
        throw new Error(
          `physics/invalid-actuator: Actuator ${actuator.id} kp must be non-negative`,
        );
      }
      if (actuator.kv !== undefined && (!Number.isFinite(actuator.kv) || actuator.kv < 0)) {
        throw new Error(
          `physics/invalid-actuator: Actuator ${actuator.id} kv must be non-negative`,
        );
      }
      if (actuator.gear !== undefined && (!Number.isFinite(actuator.gear) || actuator.gear === 0)) {
        throw new Error(`physics/invalid-actuator: Actuator ${actuator.id} gear must be non-zero`);
      }
    },
    addConnector(input) {
      const connector = add(connectors, withDefaultPose(input));
      checkPose(connector.pose);
      if (typeof connector.kind !== 'string' || connector.kind.trim() === '')
        throw new Error(`Connector ${connector.id} has an invalid kind`);
    },
    addContact(input) {
      const contact = add(contacts, input);
      if (
        !finiteTuple(contact.positionMm, 3) ||
        (contact.pinId !== undefined && typeof contact.pinId !== 'string') ||
        (contact.pinId !== undefined &&
          !Object.hasOwn(device.manifest.pins ?? {}, contact.pinId)) ||
        (contact.voltage !== undefined &&
          (typeof contact.voltage !== 'number' ||
            !Number.isFinite(contact.voltage) ||
            contact.pinId === undefined))
      ) {
        throw new Error(
          `Contact ${contact.id} has an invalid position, voltage reference, or undeclared pin ${contact.pinId}`,
        );
      }
    },
    addPinReference(input) {
      if (
        typeof input.pinId !== 'string' ||
        !Object.hasOwn(device.manifest.pins ?? {}, input.pinId) ||
        typeof input.voltage !== 'number' ||
        !Number.isFinite(input.voltage)
      ) {
        throw new Error(`Invalid pin reference on undeclared pin ${input.pinId}`);
      }
      pinReferences.push({ pinId: input.pinId, voltage: input.voltage });
    },
    addSnapSurface(input) {
      const surface = add(snapSurfaces, withDefaultPose(input));
      checkPose(surface.pose);
      if (!finiteTuple(surface.sizeMm, 2) || surface.sizeMm.some((size) => size <= 0)) {
        throw new Error(`Snap surface ${surface.id} must have positive dimensions`);
      }
    },
    addSampleRay(input) {
      const ray = add(sampleRays, withDefaultPose(input));
      checkPose(ray.pose);
      if (!Number.isFinite(ray.lengthMm) || ray.lengthMm <= 0)
        throw new Error(`Sample ray ${ray.id} must have positive length`);
    },
    addImu(input) {
      const imu = add(imus, withDefaultPose(input));
      checkPose(imu.pose);
      if (
        imu.noise?.accelStdMmS2 !== undefined &&
        (!Number.isFinite(imu.noise.accelStdMmS2) || imu.noise.accelStdMmS2 < 0)
      ) {
        throw new Error(`physics/invalid-sensor: IMU ${imu.id} accelStdMmS2 must be non-negative`);
      }
      if (
        imu.noise?.gyroStdRadS !== undefined &&
        (!Number.isFinite(imu.noise.gyroStdRadS) || imu.noise.gyroStdRadS < 0)
      ) {
        throw new Error(`physics/invalid-sensor: IMU ${imu.id} gyroStdRadS must be non-negative`);
      }
    },
    addEncoder(input) {
      add(encoders, input);
    },
    addContactSensor(input) {
      add(contactSensors, input);
    },
    addMagneticPath(input) {
      const path = add(magneticPaths, input);
      if (typeof path.channel !== 'string' || path.channel.trim() === '') {
        throw new Error(
          `physics/invalid-sensor: Magnetic path ${path.id} requires non-empty channel`,
        );
      }
      if (!Array.isArray(path.pointsMm) || path.pointsMm.length < 2) {
        throw new Error(
          `physics/invalid-sensor: Magnetic path ${path.id} requires at least 2 pointsMm`,
        );
      }
      if (path.pointsMm.some((point) => !finiteTuple(point, 3))) {
        throw new Error(
          `physics/invalid-sensor: Magnetic path ${path.id} pointsMm must have finite coordinates`,
        );
      }
      if (typeof path.currentA !== 'number' || !Number.isFinite(path.currentA)) {
        throw new Error(`physics/invalid-sensor: Magnetic path ${path.id} currentA must be finite`);
      }
    },
    addMagnet(input) {
      const magnet = add(magnets, withDefaultPose(input));
      checkPose(magnet.pose);
      if (
        magnet.channel !== undefined &&
        (typeof magnet.channel !== 'string' || magnet.channel.trim() === '')
      ) {
        throw new Error(`physics/invalid-sensor: Magnet ${magnet.id} channel must be non-empty`);
      }
      if (!finiteTuple(magnet.momentAm2, 3)) {
        throw new Error(
          `physics/invalid-sensor: Magnet ${magnet.id} momentAm2 must have 3 finite components`,
        );
      }
    },
    addMagneticSensor(input) {
      const sensor = add(magneticSensors, withDefaultPose(input));
      checkPose(sensor.pose);
      if (
        sensor.channel !== undefined &&
        (typeof sensor.channel !== 'string' || sensor.channel.trim() === '')
      ) {
        throw new Error(
          `physics/invalid-sensor: Magnetic sensor ${sensor.id} channel must be non-empty`,
        );
      }
      if (
        sensor.noiseStdUt !== undefined &&
        (typeof sensor.noiseStdUt !== 'number' ||
          !Number.isFinite(sensor.noiseStdUt) ||
          sensor.noiseStdUt < 0)
      ) {
        throw new Error(
          `physics/invalid-sensor: Magnetic sensor ${sensor.id} noiseStdUt must be non-negative`,
        );
      }
    },
    addGnss(input) {
      const gnss = add(gnssSensors, withDefaultPose(input));
      checkPose(gnss.pose);
      for (const [key, val] of [
        ['horizontalStdM', gnss.horizontalStdM],
        ['verticalStdM', gnss.verticalStdM],
        ['velocityStdMS', gnss.velocityStdMS],
        ['driftTauSec', gnss.driftTauSec],
      ] as const) {
        if (val !== undefined && (typeof val !== 'number' || !Number.isFinite(val) || val < 0)) {
          throw new Error(
            `physics/invalid-sensor: GNSS ${gnss.id} ${key} must be finite and non-negative`,
          );
        }
      }
    },
    addCamera(input) {
      const camera = add(cameras, withDefaultPose(input));
      checkPose(camera.pose);
      if (!Number.isInteger(camera.width) || camera.width < 4 || camera.width > 320) {
        throw new Error(
          `physics/invalid-sensor: Camera ${camera.id} width must be an integer in [4, 320]`,
        );
      }
      if (!Number.isInteger(camera.height) || camera.height < 4 || camera.height > 240) {
        throw new Error(
          `physics/invalid-sensor: Camera ${camera.id} height must be an integer in [4, 240]`,
        );
      }
      const lens = camera.lens;
      if (lens !== undefined) {
        if (typeof lens !== 'object' || lens === null || Array.isArray(lens)) {
          throw new Error(`physics/invalid-sensor: Camera ${camera.id} lens must be an object`);
        }
        if (
          lens.model !== undefined &&
          lens.model !== 'pinhole' &&
          lens.model !== 'brown-conrady' &&
          lens.model !== 'fisheye'
        ) {
          throw new Error(
            `physics/invalid-sensor: Camera ${camera.id} lens.model must be 'pinhole', 'brown-conrady', or 'fisheye'`,
          );
        }
        if (
          lens.fovAxis !== undefined &&
          lens.fovAxis !== 'vertical' &&
          lens.fovAxis !== 'horizontal' &&
          lens.fovAxis !== 'diagonal'
        ) {
          throw new Error(
            `physics/invalid-sensor: Camera ${camera.id} lens.fovAxis must be 'vertical', 'horizontal', or 'diagonal'`,
          );
        }
        for (const [key, value] of [
          ['k1', lens.k1],
          ['k2', lens.k2],
          ['k3', lens.k3],
          ['k4', lens.k4],
          ['p1', lens.p1],
          ['p2', lens.p2],
        ] as const) {
          if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
            throw new Error(
              `physics/invalid-sensor: Camera ${camera.id} lens.${key} must be finite`,
            );
          }
        }
        if (
          lens.principalOffset !== undefined &&
          (!finiteTuple(lens.principalOffset, 2) ||
            lens.principalOffset[0] < -0.5 ||
            lens.principalOffset[0] > 0.5 ||
            lens.principalOffset[1] < -0.5 ||
            lens.principalOffset[1] > 0.5)
        ) {
          throw new Error(
            `physics/invalid-sensor: Camera ${camera.id} lens.principalOffset must be [dx, dy] within [-0.5, 0.5]`,
          );
        }
        if (
          lens.vignette !== undefined &&
          (typeof lens.vignette !== 'number' ||
            !Number.isFinite(lens.vignette) ||
            lens.vignette < 0 ||
            lens.vignette > 1)
        ) {
          throw new Error(
            `physics/invalid-sensor: Camera ${camera.id} lens.vignette must be within [0, 1]`,
          );
        }
        if (
          lens.noiseStd !== undefined &&
          (typeof lens.noiseStd !== 'number' ||
            !Number.isFinite(lens.noiseStd) ||
            lens.noiseStd < 0)
        ) {
          throw new Error(
            `physics/invalid-sensor: Camera ${camera.id} lens.noiseStd must be finite and non-negative`,
          );
        }
        if (lens.circularMask !== undefined && typeof lens.circularMask !== 'boolean') {
          throw new Error(
            `physics/invalid-sensor: Camera ${camera.id} lens.circularMask must be a boolean`,
          );
        }
      }
      const model = lens?.model ?? 'pinhole';
      const maxFovDeg = model === 'fisheye' ? 220 : 160;
      if (
        camera.fovDeg !== undefined &&
        (typeof camera.fovDeg !== 'number' ||
          !Number.isFinite(camera.fovDeg) ||
          camera.fovDeg <= 5 ||
          camera.fovDeg >= maxFovDeg)
      ) {
        throw new Error(
          `physics/invalid-sensor: Camera ${camera.id} fovDeg must be within (5, ${maxFovDeg})`,
        );
      }
      if (model === 'fisheye') {
        const fovDeg = camera.fovDeg ?? 60;
        const alpha = (fovDeg * Math.PI) / 360;
        const k1 = lens?.k1 ?? 0;
        const k2 = lens?.k2 ?? 0;
        const k3 = lens?.k3 ?? 0;
        const k4 = lens?.k4 ?? 0;
        const samples = 64;
        for (let i = 1; i <= samples; i += 1) {
          const theta = (alpha * i) / samples;
          const t2 = theta * theta;
          const deriv = 1 + t2 * (3 * k1 + t2 * (5 * k2 + t2 * (7 * k3 + t2 * 9 * k4)));
          if (!Number.isFinite(deriv) || deriv <= 1e-6) {
            throw new Error(
              `physics/invalid-sensor: Camera ${camera.id} fisheye polynomial must be strictly increasing on [0, fovDeg/2]`,
            );
          }
        }
        const a2 = alpha * alpha;
        const thetaDAlpha = alpha * (1 + a2 * (k1 + a2 * (k2 + a2 * (k3 + a2 * k4))));
        if (!Number.isFinite(thetaDAlpha) || thetaDAlpha <= 1e-6) {
          throw new Error(
            `physics/invalid-sensor: Camera ${camera.id} fisheye focal scale must be positive at fovDeg/2`,
          );
        }
      }
      const nearMm = camera.nearMm ?? 10;
      const farMm = camera.farMm ?? 3000;
      if (typeof nearMm !== 'number' || !Number.isFinite(nearMm) || nearMm <= 0) {
        throw new Error(`physics/invalid-sensor: Camera ${camera.id} nearMm must be positive`);
      }
      if (typeof farMm !== 'number' || !Number.isFinite(farMm) || farMm <= nearMm) {
        throw new Error(
          `physics/invalid-sensor: Camera ${camera.id} farMm must be greater than nearMm`,
        );
      }
      if (
        camera.format !== undefined &&
        camera.format !== 'gray' &&
        camera.format !== 'rgb' &&
        camera.format !== 'depth'
      ) {
        throw new Error(
          `physics/invalid-sensor: Camera ${camera.id} format must be 'gray', 'rgb', or 'depth'`,
        );
      }
    },
    addEqualityConstraint(input) {
      const eq = add(equalityConstraints, input);
      if (eq.kind !== 'connect' && eq.kind !== 'weld') {
        throw new Error(`physics/invalid-joint: Equality constraint ${eq.id} has invalid kind`);
      }
      if (eq.bodyA === eq.bodyB) {
        throw new Error(
          `physics/invalid-joint: Equality constraint ${eq.id} requires two distinct bodies`,
        );
      }
      if (eq.anchorMm !== undefined && !finiteTuple(eq.anchorMm, 3)) {
        throw new Error(
          `physics/invalid-joint: Equality constraint ${eq.id} anchorMm must have 3 finite coordinates`,
        );
      }
      if (eq.relPose !== undefined) checkPose(eq.relPose);
    },
    addRayArray(input) {
      const arr = add(rayArrays, withDefaultPose(input));
      checkPose(arr.pose);
      if (
        !Array.isArray(arr.azimuthDeg) ||
        arr.azimuthDeg.length < 1 ||
        arr.azimuthDeg.length > 360 ||
        !arr.azimuthDeg.every((a) => typeof a === 'number' && Number.isFinite(a))
      ) {
        throw new Error(
          `physics/invalid-sensor: RayArray ${arr.id} azimuthDeg must contain 1..360 finite angles`,
        );
      }
      const el = arr.elevationDeg ?? [0];
      if (
        !Array.isArray(el) ||
        el.length < 1 ||
        el.length > 32 ||
        !el.every((a) => typeof a === 'number' && Number.isFinite(a))
      ) {
        throw new Error(
          `physics/invalid-sensor: RayArray ${arr.id} elevationDeg must contain 1..32 finite angles`,
        );
      }
      if (arr.azimuthDeg.length * el.length > 1024) {
        throw new Error(
          `physics/invalid-sensor: RayArray ${arr.id} exceeds maximum 1024 rays per array`,
        );
      }
      if (
        typeof arr.maxRangeMm !== 'number' ||
        !Number.isFinite(arr.maxRangeMm) ||
        arr.maxRangeMm <= 0
      ) {
        throw new Error(`physics/invalid-sensor: RayArray ${arr.id} maxRangeMm must be positive`);
      }
      if (
        arr.noiseStdMm !== undefined &&
        (typeof arr.noiseStdMm !== 'number' ||
          !Number.isFinite(arr.noiseStdMm) ||
          arr.noiseStdMm < 0)
      ) {
        throw new Error(
          `physics/invalid-sensor: RayArray ${arr.id} noiseStdMm must be non-negative`,
        );
      }
    },
    addForceTorqueSensor(input) {
      const sensor = add(forceTorqueSensors, withDefaultPose(input));
      checkPose(sensor.pose);
      if (
        sensor.noise?.forceStdN !== undefined &&
        (!Number.isFinite(sensor.noise.forceStdN) || sensor.noise.forceStdN < 0)
      ) {
        throw new Error(
          `physics/invalid-sensor: ForceTorqueSensor ${sensor.id} forceStdN must be non-negative`,
        );
      }
      if (
        sensor.noise?.torqueStdNm !== undefined &&
        (!Number.isFinite(sensor.noise.torqueStdNm) || sensor.noise.torqueStdNm < 0)
      ) {
        throw new Error(
          `physics/invalid-sensor: ForceTorqueSensor ${sensor.id} torqueStdNm must be non-negative`,
        );
      }
    },
    addDynamicWeld(input) {
      const weld = add(dynamicWelds, withDefaultPose(input));
      checkPose(weld.pose);
      if (
        weld.maxDistanceMm !== undefined &&
        (typeof weld.maxDistanceMm !== 'number' ||
          !Number.isFinite(weld.maxDistanceMm) ||
          weld.maxDistanceMm <= 0)
      ) {
        throw new Error(
          `physics/invalid-actuator: DynamicWeld ${weld.id} maxDistanceMm must be positive`,
        );
      }
    },
    addScalarSource(input) {
      const src = add(scalarSources, withDefaultPose(input));
      if (typeof src.channel !== 'string' || src.channel.trim() === '') {
        throw new Error(
          `physics/invalid-sensor: ScalarSource ${src.id} requires a non-empty channel`,
        );
      }
      checkPose(src.pose);
      if (typeof src.intensity !== 'number' || !Number.isFinite(src.intensity)) {
        throw new Error(`physics/invalid-sensor: ScalarSource ${src.id} intensity must be finite`);
      }
      if (
        src.falloff !== undefined &&
        src.falloff !== 'inverseSquare' &&
        src.falloff !== 'gaussian' &&
        src.falloff !== 'linear'
      ) {
        throw new Error(`physics/invalid-sensor: ScalarSource ${src.id} has invalid falloff`);
      }
      if (
        src.radiusMm !== undefined &&
        (typeof src.radiusMm !== 'number' || !Number.isFinite(src.radiusMm) || src.radiusMm <= 0)
      ) {
        throw new Error(`physics/invalid-sensor: ScalarSource ${src.id} radiusMm must be positive`);
      }
    },
    addScalarSensor(input) {
      const sensor = add(scalarSensors, withDefaultPose(input));
      if (typeof sensor.channel !== 'string' || sensor.channel.trim() === '') {
        throw new Error(
          `physics/invalid-sensor: ScalarSensor ${sensor.id} requires a non-empty channel`,
        );
      }
      checkPose(sensor.pose);
      if (
        sensor.ambient !== undefined &&
        (typeof sensor.ambient !== 'number' || !Number.isFinite(sensor.ambient))
      ) {
        throw new Error(`physics/invalid-sensor: ScalarSensor ${sensor.id} ambient must be finite`);
      }
      if (
        sensor.noiseStd !== undefined &&
        (typeof sensor.noiseStd !== 'number' ||
          !Number.isFinite(sensor.noiseStd) ||
          sensor.noiseStd < 0)
      ) {
        throw new Error(
          `physics/invalid-sensor: ScalarSensor ${sensor.id} noiseStd must be non-negative`,
        );
      }
    },
    addBeacon(input) {
      const beacon = add(beacons, withDefaultPose(input));
      checkPose(beacon.pose);
      if (
        beacon.channel !== undefined &&
        (typeof beacon.channel !== 'string' || beacon.channel.trim() === '')
      ) {
        throw new Error(`physics/invalid-sensor: Beacon ${beacon.id} channel must be non-empty`);
      }
      if (
        beacon.txPowerDbm !== undefined &&
        (typeof beacon.txPowerDbm !== 'number' || !Number.isFinite(beacon.txPowerDbm))
      ) {
        throw new Error(`physics/invalid-sensor: Beacon ${beacon.id} txPowerDbm must be finite`);
      }
      if (
        beacon.pathLossExp !== undefined &&
        (typeof beacon.pathLossExp !== 'number' ||
          !Number.isFinite(beacon.pathLossExp) ||
          beacon.pathLossExp <= 0)
      ) {
        throw new Error(`physics/invalid-sensor: Beacon ${beacon.id} pathLossExp must be positive`);
      }
    },
    addBeaconReceiver(input) {
      const receiver = add(beaconReceivers, withDefaultPose(input));
      checkPose(receiver.pose);
      if (
        receiver.channel !== undefined &&
        (typeof receiver.channel !== 'string' || receiver.channel.trim() === '')
      ) {
        throw new Error(
          `physics/invalid-sensor: BeaconReceiver ${receiver.id} channel must be non-empty`,
        );
      }
      if (
        receiver.maxRangeMm !== undefined &&
        (typeof receiver.maxRangeMm !== 'number' ||
          !Number.isFinite(receiver.maxRangeMm) ||
          receiver.maxRangeMm <= 0)
      ) {
        throw new Error(
          `physics/invalid-sensor: BeaconReceiver ${receiver.id} maxRangeMm must be positive`,
        );
      }
      if (
        receiver.rangeNoiseStdMm !== undefined &&
        (typeof receiver.rangeNoiseStdMm !== 'number' ||
          !Number.isFinite(receiver.rangeNoiseStdMm) ||
          receiver.rangeNoiseStdMm < 0)
      ) {
        throw new Error(
          `physics/invalid-sensor: BeaconReceiver ${receiver.id} rangeNoiseStdMm must be non-negative`,
        );
      }
    },
    addMesh(input) {
      const mesh = registerNode(input);
      if (
        mesh.verticesMm.some((point) => !finiteTuple(point, 3)) ||
        mesh.triangles.length === 0 ||
        mesh.triangles.length % 3 !== 0 ||
        mesh.triangles.some(
          (index) => !Number.isInteger(index) || index < 0 || index >= mesh.verticesMm.length,
        ) ||
        !isHexColor(mesh.color) ||
        (mesh.uvs !== undefined &&
          (mesh.uvs.length !== mesh.verticesMm.length ||
            mesh.uvs.some((uv) => !finiteTuple(uv, 2))))
      ) {
        throw new Error(`Invalid mesh ${mesh.id}`);
      }
      if (mesh.texture !== undefined) {
        if (mesh.uvs === undefined) {
          throw new Error(`Mesh ${mesh.id} texture requires uvs`);
        }
        checkRasterTexture(`Mesh ${mesh.id} texture`, mesh.texture);
      }
      return scene.addMesh(instance.id, mesh);
    },
    loadGlb(input) {
      const glb = registerNode(input);
      if (typeof glb.src !== 'string' || !glb.src.toLowerCase().endsWith('.glb'))
        throw new Error(`Node ${glb.id} must reference a package GLB file`);
      const work = device.read(glb.src).then((bytes) => scene.loadGlb(instance.id, glb, bytes));
      pending.push(work);
      // The factory can fail before awaiting this task. Drain it before disposing the scene.
      void work.catch(() => {});
      return work;
    },
    addLed(input) {
      const led = add(leds, input);
      if (led.body !== undefined && typeof led.body !== 'string') {
        throw new Error(`LED ${led.id} body must be a string`);
      }
      if (led.node !== undefined && (typeof led.node !== 'string' || led.node.trim() === '')) {
        throw new Error(`LED ${led.id} node must be a non-empty string`);
      }
      if (led.pose !== undefined) checkPose(led.pose);
      if (led.node === undefined && led.pose === undefined) {
        throw new Error(`LED ${led.id} requires node or pose`);
      }
      if (!isHexColor(led.color)) {
        throw new Error(`LED ${led.id} color must be #rrggbb`);
      }
      if (
        led.radiusMm !== undefined &&
        (typeof led.radiusMm !== 'number' || !Number.isFinite(led.radiusMm) || led.radiusMm <= 0)
      ) {
        throw new Error(`LED ${led.id} radiusMm must be positive`);
      }
      if (
        led.initialIntensity !== undefined &&
        (typeof led.initialIntensity !== 'number' ||
          !Number.isFinite(led.initialIntensity) ||
          led.initialIntensity < 0)
      ) {
        throw new Error(`LED ${led.id} initialIntensity must be non-negative`);
      }
      return scene.addLed?.(instance.id, led) ?? NOOP_LED_HANDLE;
    },
    addControl(input) {
      requireOpen();
      if (input === null || typeof input !== 'object') {
        throw new Error('Invalid control declaration');
      }
      if (typeof input.id !== 'string' || input.id.trim() === '' || controls.has(input.id)) {
        throw new Error(`Missing or duplicate control ID ${JSON.stringify(input.id)}`);
      }
      if (input.label !== undefined && typeof input.label !== 'string') {
        throw new Error(`Control ${input.id} label must be a string`);
      }
      if (input.body !== undefined && typeof input.body !== 'string') {
        throw new Error(`Control ${input.id} body must be a string`);
      }
      const node =
        input.node === undefined
          ? undefined
          : typeof input.node === 'string' && input.node.trim() !== ''
            ? input.node
            : (() => {
                throw new Error(`Control ${input.id} node must be a non-empty string`);
              })();
      if (input.pose !== undefined) checkPose(input.pose);
      if (
        input.radiusMm !== undefined &&
        (typeof input.radiusMm !== 'number' ||
          !Number.isFinite(input.radiusMm) ||
          input.radiusMm <= 0)
      ) {
        throw new Error(`Control ${input.id} radiusMm must be positive`);
      }
      if (node === undefined && (input.pose === undefined || input.radiusMm === undefined)) {
        throw new Error(`Control ${input.id} requires node or both pose and radiusMm`);
      }
      if (input.formatValue !== undefined && typeof input.formatValue !== 'function') {
        throw new Error(`Control ${input.id} formatValue must be a function`);
      }
      const { formatValue, ...plainInput } = input;
      const cloned = structuredClone(plainInput);
      const validated = (
        formatValue === undefined ? cloned : { ...cloned, formatValue }
      ) as View3DControl;
      if (validated.kind === 'knob') {
        if (
          validated.axis !== undefined &&
          (!finiteTuple(validated.axis, 3) || Math.hypot(...validated.axis) <= 1e-6)
        ) {
          throw new Error(`Control ${validated.id} axis must be non-zero`);
        }
        if (
          validated.angleRangeDeg !== undefined &&
          (!finiteTuple(validated.angleRangeDeg, 2) ||
            validated.angleRangeDeg[0] === validated.angleRangeDeg[1])
        ) {
          throw new Error(`Control ${validated.id} angleRangeDeg must be a non-empty range`);
        }
        if (
          validated.steps !== undefined &&
          (!Number.isInteger(validated.steps) || validated.steps < 2)
        ) {
          throw new Error(`Control ${validated.id} steps must be an integer >= 2`);
        }
        if (validated.defaultValue !== undefined) {
          if (
            typeof validated.defaultValue !== 'number' ||
            !Number.isFinite(validated.defaultValue) ||
            (!validated.continuous && (validated.defaultValue < 0 || validated.defaultValue > 1))
          ) {
            throw new Error(`Control ${validated.id} defaultValue is out of range`);
          }
        }
      } else if (validated.kind === 'button' || validated.kind === 'toggle') {
        if (validated.travelMm !== undefined && !finiteTuple(validated.travelMm, 3)) {
          throw new Error(`Control ${validated.id} travelMm must have 3 finite coordinates`);
        }
        if (
          validated.defaultValue !== undefined &&
          (typeof validated.defaultValue !== 'number' ||
            !Number.isFinite(validated.defaultValue) ||
            validated.defaultValue < 0 ||
            validated.defaultValue > 1)
        ) {
          throw new Error(`Control ${validated.id} defaultValue must be in [0, 1]`);
        }
      } else {
        throw new Error(`Invalid control kind for ${input.id}`);
      }
      controls.set(validated.id, validated);
      return scene.addControl?.(instance.id, validated) ?? createHeadlessControlHandle(validated);
    },
    addScreen(input) {
      requireOpen();
      if (input === null || typeof input !== 'object') {
        throw new Error('Invalid screen declaration');
      }
      if (typeof input.id !== 'string' || input.id.trim() === '' || screens.has(input.id)) {
        throw new Error(`Missing or duplicate screen ID ${JSON.stringify(input.id)}`);
      }
      if (input.label !== undefined && typeof input.label !== 'string') {
        throw new Error(`Screen ${input.id} label must be a string`);
      }
      if (input.body !== undefined && typeof input.body !== 'string') {
        throw new Error(`Screen ${input.id} body must be a string`);
      }
      if (
        input.node !== undefined &&
        (typeof input.node !== 'string' || input.node.trim() === '')
      ) {
        throw new Error(`Screen ${input.id} node must be a non-empty string`);
      }
      if (input.pose !== undefined) checkPose(input.pose);
      if (
        input.sizeMm !== undefined &&
        (!finiteTuple(input.sizeMm, 2) || input.sizeMm.some((value) => value <= 0))
      ) {
        throw new Error(`Screen ${input.id} sizeMm must be 2 positive finite numbers`);
      }
      if (input.node === undefined && (input.pose === undefined || input.sizeMm === undefined)) {
        throw new Error(`Screen ${input.id} requires node or both pose and sizeMm`);
      }
      if (
        !Number.isInteger(input.width) ||
        input.width < 1 ||
        input.width > 4096 ||
        !Number.isInteger(input.height) ||
        input.height < 1 ||
        input.height > 4096
      ) {
        throw new Error(`Screen ${input.id} dimensions must be integers in [1, 4096]`);
      }
      if (input.filter !== undefined && input.filter !== 'nearest' && input.filter !== 'linear') {
        throw new Error(`Screen ${input.id} filter must be 'nearest' or 'linear'`);
      }
      if (
        input.brightness !== undefined &&
        (typeof input.brightness !== 'number' ||
          !Number.isFinite(input.brightness) ||
          input.brightness < 0)
      ) {
        throw new Error(`Screen ${input.id} brightness must be non-negative`);
      }
      if (input.backgroundColor !== undefined && !isHexColor(input.backgroundColor)) {
        throw new Error(`Screen ${input.id} backgroundColor must be #rrggbb`);
      }
      if (
        input.aspectRatio !== undefined &&
        (typeof input.aspectRatio !== 'number' ||
          !Number.isFinite(input.aspectRatio) ||
          input.aspectRatio <= 0)
      ) {
        throw new Error(`Screen ${input.id} aspectRatio must be positive`);
      }
      if (
        input.rotationDeg !== undefined &&
        input.rotationDeg !== 0 &&
        input.rotationDeg !== 90 &&
        input.rotationDeg !== 180 &&
        input.rotationDeg !== 270
      ) {
        throw new Error(`Screen ${input.id} rotationDeg must be 0, 90, 180 or 270`);
      }
      if (input.initialFrame !== undefined) {
        checkRasterTexture(`Screen ${input.id} initialFrame`, input.initialFrame);
      }
      const { initialFrame, ...descriptorInput } = input;
      const descriptor = structuredClone(descriptorInput) as View3DScreenDescriptor;
      const fullScreen: View3DScreen =
        initialFrame === undefined
          ? descriptor
          : {
              ...descriptor,
              initialFrame: {
                width: initialFrame.width,
                height: initialFrame.height,
                format: initialFrame.format,
                data: Uint8Array.from(initialFrame.data),
              },
            };
      screens.set(descriptor.id, descriptor);
      return scene.addScreen?.(instance.id, fullScreen) ?? NOOP_SCREEN_HANDLE;
    },
    addTouchSurface(input) {
      requireOpen();
      if (input === null || typeof input !== 'object') {
        throw new Error('Invalid touch surface declaration');
      }
      if (typeof input.id !== 'string' || input.id.trim() === '' || touchSurfaces.has(input.id)) {
        throw new Error(`Missing or duplicate touch surface ID ${JSON.stringify(input.id)}`);
      }
      if (input.label !== undefined && typeof input.label !== 'string') {
        throw new Error(`TouchSurface ${input.id} label must be a string`);
      }
      if (input.body !== undefined && typeof input.body !== 'string') {
        throw new Error(`TouchSurface ${input.id} body must be a string`);
      }
      if (
        input.node !== undefined &&
        (typeof input.node !== 'string' || input.node.trim() === '')
      ) {
        throw new Error(`TouchSurface ${input.id} node must be a non-empty string`);
      }
      if (input.pose !== undefined) checkPose(input.pose);
      if (
        input.sizeMm !== undefined &&
        (!finiteTuple(input.sizeMm, 2) || input.sizeMm.some((value) => value <= 0))
      ) {
        throw new Error(`TouchSurface ${input.id} sizeMm must be 2 positive finite numbers`);
      }
      if (input.node === undefined && (input.pose === undefined || input.sizeMm === undefined)) {
        throw new Error(`TouchSurface ${input.id} requires node or both pose and sizeMm`);
      }
      if (input.trackMove !== undefined && typeof input.trackMove !== 'boolean') {
        throw new Error(`TouchSurface ${input.id} trackMove must be a boolean`);
      }
      const surface = structuredClone(input);
      touchSurfaces.set(surface.id, surface);
      return scene.addTouchSurface?.(instance.id, surface) ?? createHeadlessTouchSurfaceHandle();
    },
  };

  return {
    context,
    drain,
    async finish(): Promise<View3DPlacement> {
      for (const result of await drain()) {
        if (result.status === 'rejected') throw result.reason;
      }
      for (const item of [
        ...colliders.values(),
        ...imus.values(),
        ...connectors.values(),
        ...contacts.values(),
        ...snapSurfaces.values(),
        ...sampleRays.values(),
        ...magneticPaths.values(),
        ...magnets.values(),
        ...magneticSensors.values(),
        ...gnssSensors.values(),
        ...cameras.values(),
        ...rayArrays.values(),
        ...forceTorqueSensors.values(),
        ...dynamicWelds.values(),
        ...scalarSources.values(),
        ...scalarSensors.values(),
        ...beacons.values(),
        ...beaconReceivers.values(),
        ...leds.values(),
        ...controls.values(),
        ...screens.values(),
        ...touchSurfaces.values(),
        ...nodes.values(),
      ]) {
        if (item.body !== undefined && !bodies.has(item.body))
          throw new Error(`${item.id} references unknown body ${item.body}`);
      }
      for (const eq of equalityConstraints.values()) {
        if (!bodies.has(eq.bodyA) || !bodies.has(eq.bodyB)) {
          throw new Error(
            `physics/invalid-joint: Equality constraint ${eq.id} references unknown body`,
          );
        }
      }
      for (const contact of contacts.values()) {
        if (contact.connector === undefined) continue;
        const connector = connectors.get(contact.connector);
        if (connector === undefined)
          throw new Error(
            `Contact ${contact.id} references unknown connector ${contact.connector}`,
          );
        if (contact.body !== undefined && contact.body !== connector.body)
          throw new Error(`Contact ${contact.id} body must match connector ${connector.id}`);
      }
      for (const joint of joints.values()) {
        if (
          joint.parentBody === joint.childBody ||
          !bodies.has(joint.parentBody) ||
          !bodies.has(joint.childBody)
        )
          throw new Error(`Joint ${joint.id} needs two distinct registered bodies`);
        const childBody = bodies.get(joint.childBody);
        if (
          childBody !== undefined &&
          (childBody.controllable === true || childBody.initiallyActive === false)
        ) {
          throw new Error(
            `physics/invalid-body-state: Joint child body ${childBody.id} cannot be controllable or initiallyInactive`,
          );
        }
      }
      for (const actuator of actuators.values()) {
        const target = joints.get(actuator.joint);
        if (target === undefined || (target.kind !== 'hinge' && target.kind !== 'slide'))
          throw new Error(
            `physics/invalid-actuator: Actuator ${actuator.id} must reference a 1-DOF joint`,
          );
      }
      for (const encoder of encoders.values()) {
        const target = joints.get(encoder.joint);
        if (target === undefined || (target.kind !== 'hinge' && target.kind !== 'slide'))
          throw new Error(
            `physics/invalid-sensor: Encoder ${encoder.id} must reference a 1-DOF joint`,
          );
      }
      for (const sensor of contactSensors.values()) {
        if (!colliders.has(sensor.collider))
          throw new Error(
            `physics/invalid-sensor: Contact sensor ${sensor.id} references unknown collider ${sensor.collider}`,
          );
      }
      return {
        instanceId: instance.id,
        pose: instance.pose,
        mount,
        bodies: [...bodies.values()],
        colliders: [...colliders.values()],
        joints: [...joints.values()],
        actuators: [...actuators.values()],
        connectors: [...connectors.values()],
        contacts: [...contacts.values()],
        pinReferences: [...pinReferences],
        snapSurfaces: [...snapSurfaces.values()],
        sampleRays: [...sampleRays.values()],
        imus: [...imus.values()],
        encoders: [...encoders.values()],
        contactSensors: [...contactSensors.values()],
        magneticPaths: [...magneticPaths.values()],
        magnets: [...magnets.values()],
        magneticSensors: [...magneticSensors.values()],
        gnssSensors: [...gnssSensors.values()],
        cameras: [...cameras.values()],
        equalityConstraints: [...equalityConstraints.values()],
        rayArrays: [...rayArrays.values()],
        forceTorqueSensors: [...forceTorqueSensors.values()],
        dynamicWelds: [...dynamicWelds.values()],
        scalarSources: [...scalarSources.values()],
        scalarSensors: [...scalarSensors.values()],
        beacons: [...beacons.values()],
        beaconReceivers: [...beaconReceivers.values()],
        screens: [...screens.values()],
        ...(touchSurfaces.size > 0 ? { touchSurfaces: [...touchSurfaces.values()] } : {}),
      };
    },
  };
}

/** A persisted wire end whose contact or connector is no longer declared by its device. */
export interface View3DDanglingEndpoint {
  readonly connection: string;
  readonly index: number;
  readonly side: 'from' | 'to';
  readonly endpoint: Scene3DContactEndpoint;
  readonly reason: 'unknown-contact' | 'mismatched-connector';
}

export function verifyReferences(
  document: Scene3DDocument,
  placements: ReadonlyMap<string, View3DPlacement>,
): readonly View3DDanglingEndpoint[] {
  const dangling: View3DDanglingEndpoint[] = [];
  for (const [index, wire] of document.connections.entries()) {
    for (const side of ['from', 'to'] as const) {
      const endpoint = wire[side];
      const contact = placements
        .get(endpoint.instance)
        ?.contacts.find(({ id }) => id === endpoint.contact);
      if (contact === undefined) {
        dangling.push({ connection: wire.id, index, side, endpoint, reason: 'unknown-contact' });
      } else if (endpoint.connector !== undefined && contact.connector !== endpoint.connector) {
        dangling.push({
          connection: wire.id,
          index,
          side,
          endpoint,
          reason: 'mismatched-connector',
        });
      }
    }
  }
  return dangling;
}

function finiteTuple(tuple: readonly number[], count: number): boolean {
  return Array.isArray(tuple) && tuple.length === count && Array.from(tuple).every(Number.isFinite);
}

function isUint32(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= 0xffff_ffff;
}

function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
}

export function checkRasterTexture(label: string, texture: View3DRasterTexture) {
  if (texture === null || typeof texture !== 'object') {
    throw new Error(`${label} must be an object`);
  }
  const { width, height, format, data } = texture;
  if (
    !Number.isInteger(width) ||
    width < 1 ||
    width > 4096 ||
    !Number.isInteger(height) ||
    height < 1 ||
    height > 4096
  ) {
    throw new Error(`${label} dimensions must be integers in [1, 4096]`);
  }
  if (format !== 'gray' && format !== 'rgba') {
    throw new Error(`${label} format must be 'gray' or 'rgba'`);
  }
  const channels = format === 'rgba' ? 4 : 1;
  if (!(data instanceof Uint8Array) || data.byteLength !== width * height * channels) {
    throw new Error(`${label} data length must match ${width}x${height} ${format}`);
  }
}

function checkColliderShape(id: string, shape: View3DCollider['shape']) {
  switch (shape.type) {
    case 'box':
      if (!finiteTuple(shape.halfExtentsMm, 3) || shape.halfExtentsMm.some((value) => value <= 0)) {
        throw new Error(`physics/invalid-collider: Box collider ${id} halfExtentsMm must be > 0`);
      }
      return;
    case 'cylinder':
    case 'capsule':
      if (
        !Number.isFinite(shape.radiusMm) ||
        shape.radiusMm <= 0 ||
        !Number.isFinite(shape.halfLengthMm) ||
        shape.halfLengthMm <= 0
      ) {
        throw new Error(
          `physics/invalid-collider: Collider ${id} radiusMm and halfLengthMm must be > 0`,
        );
      }
      return;
    case 'sphere':
      if (!Number.isFinite(shape.radiusMm) || shape.radiusMm <= 0) {
        throw new Error(`physics/invalid-collider: Sphere collider ${id} radiusMm must be > 0`);
      }
      return;
    case 'convexHull':
      if (
        !Array.isArray(shape.verticesMm) ||
        shape.verticesMm.length < 4 ||
        shape.verticesMm.length > 256 ||
        shape.verticesMm.some((point) => !finiteTuple(point, 3))
      ) {
        throw new Error(
          `physics/invalid-collider: Convex hull collider ${id} must contain 4 to 256 finite points`,
        );
      }
      return;
    default:
      throw new Error(`physics/invalid-collider: Unsupported collider shape for ${id}`);
  }
}

function checkPose(pose: Scene3DPose) {
  if (
    !finiteTuple(pose.positionMm, 3) ||
    !finiteTuple(pose.orientation, 4) ||
    Math.abs(Math.hypot(...pose.orientation) - 1) > 1e-6
  ) {
    throw new Error('Expected a finite position in millimetres and a unit quaternion');
  }
}
