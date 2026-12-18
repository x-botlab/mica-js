import { sampleScene3DPathPoints, type Scene3DPose } from '@mica-js/document/scene-3d';
import type { ModelCameraFormat } from '@mica-js/sdk/fused';
import {
  PhysicsRuntimeError,
  type CompiledPhysicsScene,
  type View3DBody,
  type View3DCameraLens,
  type View3DCollider,
  type View3DColliderShape,
  type View3DForceTorqueSensor,
  type View3DImu,
  type View3DJoint,
  type View3DOpticalSurface,
  type View3DPlacement,
  type View3DPoint,
  type View3DScalarFalloff,
} from '@mica-js/sdk/view3d';
import {
  micaPointToMujoco,
  micaPoseToMujoco,
  micaVectorToMujoco,
  xyzwToWxyz,
  type QuaternionXyzw,
} from './coords.js';
import type { CompiledCameraGeomShape } from './camera.js';

export interface CompiledMjcfBody {
  readonly instanceId: string;
  readonly bodyId: string;
  readonly mjName: string;
  readonly initiallyActive: boolean;
  readonly controllable: boolean;
  readonly initialLocalPose: Scene3DPose;
  readonly instancePose: Scene3DPose;
}

export interface CompiledMjcfJoint {
  readonly instanceId: string;
  readonly jointId: string;
  readonly mjName: string;
  readonly kind: 'hinge' | 'slide' | 'ball';
}

export interface CompiledMjcfActuator {
  readonly instanceId: string;
  readonly actuatorId: string;
  readonly mjName: string;
  readonly jointKind: 'hinge' | 'slide';
  readonly mode: 'torque' | 'velocity' | 'position';
}

export interface CompiledMjcfImu {
  readonly instanceId: string;
  readonly imuId: string;
  readonly siteName: string;
  readonly accelSensor: string;
  readonly gyroSensor: string;
  readonly quatSensor: string;
  readonly noise?: View3DImu['noise'];
}

export interface CompiledMjcfEncoder {
  readonly instanceId: string;
  readonly encoderId: string;
  readonly jointMjName: string;
  readonly kind: 'hinge' | 'slide';
}

export interface CompiledMjcfSampleRay {
  readonly instanceId: string;
  readonly rayId: string;
  readonly bodyMjName: string;
  readonly pose: Scene3DPose;
  readonly lengthMm: number;
}

export interface CompiledMjcfContactSensor {
  readonly instanceId: string;
  readonly sensorId: string;
  readonly geomMjName: string;
}

export interface CompiledMjcfOpticalSurface {
  readonly geomMjName: string;
  readonly isZAligned: boolean;
  readonly surface: View3DOpticalSurface;
  readonly sizeMm?: readonly [number, number];
}

export interface CompiledMjcfMagneticPath {
  readonly instanceId: string;
  readonly pathId: string;
  readonly bodyMjName: string;
  readonly channel: string;
  readonly pointsMm: readonly View3DPoint[];
  readonly closed: boolean;
  readonly currentA: number;
}

export interface CompiledMjcfMagnet {
  readonly instanceId: string;
  readonly magnetId: string;
  readonly bodyMjName: string;
  readonly channel: string;
  readonly pose: Scene3DPose;
  readonly momentAm2: readonly [number, number, number];
}

export interface CompiledMjcfMagneticSensor {
  readonly instanceId: string;
  readonly sensorId: string;
  readonly bodyMjName: string;
  readonly pose: Scene3DPose;
  readonly channel: string;
  readonly includeEarthField: boolean;
  readonly noiseStdUt: number;
}

export interface CompiledMjcfGnss {
  readonly instanceId: string;
  readonly gnssId: string;
  readonly bodyMjName: string;
  readonly pose: Scene3DPose;
  readonly horizontalStdM: number;
  readonly verticalStdM: number;
  readonly velocityStdMS: number;
  readonly driftTauSec: number;
  readonly skyOcclusion: boolean;
}

export interface CompiledMjcfCamera {
  readonly instanceId: string;
  readonly cameraId: string;
  readonly bodyMjName: string;
  readonly pose: Scene3DPose;
  readonly width: number;
  readonly height: number;
  readonly fovDeg: number;
  readonly nearMm: number;
  readonly farMm: number;
  readonly format: ModelCameraFormat;
  readonly lens?: View3DCameraLens;
}

export interface CompiledMjcfCameraGeom {
  readonly geomMjName: string;
  readonly bodyMjName: string;
  readonly shape: CompiledCameraGeomShape;
  readonly boundRadiusM: number;
  readonly centerOffsetJ: readonly [number, number, number];
}

export interface CompiledMjcfRayArray {
  readonly instanceId: string;
  readonly rayArrayId: string;
  readonly bodyMjName: string;
  readonly pose: Scene3DPose;
  readonly azimuthDeg: readonly number[];
  readonly elevationDeg: readonly number[];
  readonly maxRangeMm: number;
  readonly noiseStdMm: number;
}

export interface CompiledMjcfForceTorqueSensor {
  readonly instanceId: string;
  readonly sensorId: string;
  readonly bodyMjName: string;
  readonly pose: Scene3DPose;
  readonly siteName: string;
  readonly forceSensor: string;
  readonly torqueSensor: string;
  readonly noise?: View3DForceTorqueSensor['noise'];
}

export interface CompiledMjcfDynamicWeldCandidate {
  readonly instanceId: string;
  readonly bodyId: string;
  readonly bodyMjName: string;
  readonly eqName: string;
}

export interface CompiledMjcfDynamicWeld {
  readonly instanceId: string;
  readonly weldId: string;
  readonly bodyMjName: string;
  readonly pose: Scene3DPose;
  readonly maxDistanceMm: number;
  readonly attachDistanceMm: number;
  readonly pullForceN: number;
  readonly pullDamping: number;
  readonly candidates: readonly CompiledMjcfDynamicWeldCandidate[];
}

export interface CompiledMjcfScalarSource {
  readonly instanceId: string;
  readonly sourceId: string;
  readonly bodyMjName: string;
  readonly channel: string;
  readonly pose: Scene3DPose;
  readonly intensity: number;
  readonly falloff: View3DScalarFalloff;
  readonly radiusMm: number;
}

export interface CompiledMjcfScalarSensor {
  readonly instanceId: string;
  readonly sensorId: string;
  readonly bodyMjName: string;
  readonly channel: string;
  readonly pose: Scene3DPose;
  readonly ambient: number;
  readonly noiseStd: number;
}

export interface CompiledMjcfBeacon {
  readonly instanceId: string;
  readonly beaconId: string;
  readonly bodyMjName: string;
  readonly channel: string;
  readonly pose: Scene3DPose;
  readonly txPowerDbm: number;
  readonly pathLossExp: number;
}

export interface CompiledMjcfBeaconReceiver {
  readonly instanceId: string;
  readonly receiverId: string;
  readonly bodyMjName: string;
  readonly channel: string;
  readonly pose: Scene3DPose;
  readonly maxRangeMm: number;
  readonly rangeNoiseStdMm: number;
  readonly checkLos: boolean;
}

export interface CompiledMjcfModel {
  readonly xml: string;
  readonly bodies: readonly CompiledMjcfBody[];
  readonly joints: readonly CompiledMjcfJoint[];
  readonly actuators: readonly CompiledMjcfActuator[];
  readonly imus: readonly CompiledMjcfImu[];
  readonly encoders: readonly CompiledMjcfEncoder[];
  readonly sampleRays: readonly CompiledMjcfSampleRay[];
  readonly contactSensors: readonly CompiledMjcfContactSensor[];
  readonly opticalSurfaces: readonly CompiledMjcfOpticalSurface[];
  readonly magneticPaths: readonly CompiledMjcfMagneticPath[];
  readonly magnets: readonly CompiledMjcfMagnet[];
  readonly magneticSensors: readonly CompiledMjcfMagneticSensor[];
  readonly gnssSensors: readonly CompiledMjcfGnss[];
  readonly cameras: readonly CompiledMjcfCamera[];
  readonly cameraGeoms: readonly CompiledMjcfCameraGeom[];
  readonly rayArrays: readonly CompiledMjcfRayArray[];
  readonly forceTorqueSensors: readonly CompiledMjcfForceTorqueSensor[];
  readonly dynamicWelds: readonly CompiledMjcfDynamicWeld[];
  readonly scalarSources: readonly CompiledMjcfScalarSource[];
  readonly scalarSensors: readonly CompiledMjcfScalarSensor[];
  readonly beacons: readonly CompiledMjcfBeacon[];
  readonly beaconReceivers: readonly CompiledMjcfBeaconReceiver[];
}

const IDENTITY_POSE: Scene3DPose = {
  positionMm: [0, 0, 0],
  orientation: [0, 0, 0, 1],
};

// Aligns MuJoCo's default +Z cylinder/capsule symmetry axis to Mica's +Z (-Y in MuJoCo)
// via a +90 deg rotation around +X_J.
const ALIGN_Z_TO_MICA_Z_J: QuaternionXyzw = [Math.SQRT1_2, 0, 0, Math.SQRT1_2];

function normalizeQuat([x, y, z, w]: QuaternionXyzw): QuaternionXyzw {
  const norm = Math.hypot(x, y, z, w);
  if (norm === 0 || !Number.isFinite(norm)) return [0, 0, 0, 1];
  return [x / norm, y / norm, z / norm, w / norm];
}

function mulQuat(a: QuaternionXyzw, b: QuaternionXyzw): QuaternionXyzw {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return normalizeQuat([
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ]);
}

function conjQuat([x, y, z, w]: QuaternionXyzw): QuaternionXyzw {
  return [-x, -y, -z, w];
}

function rotateVec([qx, qy, qz, qw]: QuaternionXyzw, [vx, vy, vz]: View3DPoint): View3DPoint {
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return [
    vx + qw * tx + (qy * tz - qz * ty),
    vy + qw * ty + (qz * tx - qx * tz),
    vz + qw * tz + (qx * ty - qy * tx),
  ];
}

function composePose(a: Scene3DPose, b: Scene3DPose): Scene3DPose {
  const offset = rotateVec(a.orientation, b.positionMm);
  return {
    positionMm: [
      a.positionMm[0] + offset[0],
      a.positionMm[1] + offset[1],
      a.positionMm[2] + offset[2],
    ],
    orientation: mulQuat(a.orientation, b.orientation),
  };
}

function invertPose(pose: Scene3DPose): Scene3DPose {
  const qInv = conjQuat(pose.orientation);
  const rotated = rotateVec(qInv, pose.positionMm);
  return {
    positionMm: [-rotated[0], -rotated[1], -rotated[2]],
    orientation: qInv,
  };
}

function relativePose(parent: Scene3DPose, child: Scene3DPose): Scene3DPose {
  return composePose(invertPose(parent), child);
}

function fmt(n: number): string {
  const clean = Math.abs(n) < 1e-12 ? 0 : n;
  return Number(clean.toFixed(9)).toString();
}

function fmtVec(v: readonly [number, number, number]): string {
  return `${fmt(v[0])} ${fmt(v[1])} ${fmt(v[2])}`;
}

function fmtQuatWxyz(q: QuaternionXyzw): string {
  const [w, x, y, z] = xyzwToWxyz(q);
  return `${fmt(w)} ${fmt(x)} ${fmt(y)} ${fmt(z)}`;
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function safeToken(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned === '' ? 'item' : cleaned;
}

function frictionToMujoco(
  raw: readonly number[] | undefined,
  defaults: readonly [number, number, number] = [0.8, 0.005, 0.0001],
): { readonly condim: 3 | 4 | 6; readonly attr: string } {
  const sliding = raw?.[0] ?? defaults[0];
  const torsional = raw?.[1] ?? (raw === undefined ? defaults[1] : 0);
  const rolling = raw?.[2] ?? (raw === undefined ? defaults[2] : 0);
  const condim: 3 | 4 | 6 = rolling > 0 ? 6 : torsional > 0 ? 4 : 3;
  return { condim, attr: `${fmt(sliding)} ${fmt(torsional)} ${fmt(rolling)}` };
}

function restitutionToSolref(restitution: number | undefined): string | undefined {
  if (restitution === undefined || restitution <= 0) return undefined;
  const e = Math.min(restitution, 0.999);
  const ln = Math.log(e);
  const dampratio = Math.max(0.01, -ln / Math.sqrt(Math.PI * Math.PI + ln * ln));
  return `0.004 ${fmt(dampratio)}`;
}

function colliderVolumeMm3(shape: View3DColliderShape): number {
  switch (shape.type) {
    case 'box': {
      const [hx, hy, hz] = shape.halfExtentsMm;
      return 8 * hx * hy * hz;
    }
    case 'cylinder':
      return Math.PI * shape.radiusMm * shape.radiusMm * (2 * shape.halfLengthMm);
    case 'sphere':
      return (4 / 3) * Math.PI * shape.radiusMm ** 3;
    case 'capsule':
      return (
        Math.PI * shape.radiusMm * shape.radiusMm * (2 * shape.halfLengthMm) +
        (4 / 3) * Math.PI * shape.radiusMm ** 3
      );
    case 'convexHull': {
      let minX = Number.POSITIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let minZ = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      let maxZ = Number.NEGATIVE_INFINITY;
      for (const [x, y, z] of shape.verticesMm) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (z < minZ) minZ = z;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
        if (z > maxZ) maxZ = z;
      }
      return Math.max(1, (maxX - minX) * (maxY - minY) * (maxZ - minZ) * 0.5);
    }
  }
}

function colliderLocalInertiaUnitMassMm2(
  shape: View3DColliderShape,
): readonly [number, number, number] {
  switch (shape.type) {
    case 'box': {
      const [hx, hy, hz] = shape.halfExtentsMm;
      const sx = 2 * hx;
      const sy = 2 * hy;
      const sz = 2 * hz;
      return [(sy * sy + sz * sz) / 12, (sx * sx + sz * sz) / 12, (sx * sx + sy * sy) / 12];
    }
    case 'cylinder': {
      // Symmetry axis along local +Z
      const r2 = shape.radiusMm * shape.radiusMm;
      const l = 2 * shape.halfLengthMm;
      const trans = (3 * r2 + l * l) / 12;
      const axial = r2 / 2;
      return [trans, trans, axial];
    }
    case 'sphere': {
      const i = (2 / 5) * shape.radiusMm * shape.radiusMm;
      return [i, i, i];
    }
    case 'capsule': {
      const r2 = shape.radiusMm * shape.radiusMm;
      const l = 2 * shape.halfLengthMm;
      const trans = (3 * r2 + l * l) / 12 + r2 * 0.25;
      const axial = r2 / 2;
      return [trans, trans, axial];
    }
    case 'convexHull': {
      let minX = Number.POSITIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let minZ = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      let maxZ = Number.NEGATIVE_INFINITY;
      for (const [x, y, z] of shape.verticesMm) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (z < minZ) minZ = z;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
        if (z > maxZ) maxZ = z;
      }
      const sx = Math.max(1, maxX - minX);
      const sy = Math.max(1, maxY - minY);
      const sz = Math.max(1, maxZ - minZ);
      return [(sy * sy + sz * sz) / 12, (sx * sx + sz * sz) / 12, (sx * sx + sy * sy) / 12];
    }
  }
}

function computeBodyInertialMica(
  body: View3DBody,
  ownColliders: readonly View3DCollider[],
):
  | {
      readonly massKg: number;
      readonly comMm: View3DPoint;
      readonly inertiaKgMm2: readonly [number, number, number];
    }
  | undefined {
  if (body.massKg === undefined) return undefined;
  const massKg = body.massKg;
  if (body.inertiaKgMm2 !== undefined) {
    return {
      massKg,
      comMm: body.comMm ?? [0, 0, 0],
      inertiaKgMm2: body.inertiaKgMm2,
    };
  }
  if (ownColliders.length === 0) {
    // Fallback spherical inertia (r = 20 mm) when mass is explicit on a body without colliders.
    const fallback = Math.max(0.1, (2 / 5) * massKg * 400);
    return {
      massKg,
      comMm: body.comMm ?? [0, 0, 0],
      inertiaKgMm2: [fallback, fallback, fallback],
    };
  }
  const weighted = ownColliders.map((collider) => ({
    collider,
    weight: colliderVolumeMm3(collider.shape) * (collider.material?.densityKgM3 ?? 1200),
  }));
  const totalWeight = weighted.reduce((acc, item) => acc + item.weight, 0);
  let comMm: View3DPoint;
  if (body.comMm !== undefined) {
    comMm = body.comMm;
  } else {
    let cx = 0;
    let cy = 0;
    let cz = 0;
    for (const { collider, weight } of weighted) {
      const p = collider.pose?.positionMm ?? [0, 0, 0];
      const frac = totalWeight > 0 ? weight / totalWeight : 1 / weighted.length;
      cx += p[0] * frac;
      cy += p[1] * frac;
      cz += p[2] * frac;
    }
    comMm = [cx, cy, cz];
  }
  let ixx = 0;
  let iyy = 0;
  let izz = 0;
  for (const { collider, weight } of weighted) {
    const frac = totalWeight > 0 ? weight / totalWeight : 1 / weighted.length;
    const mi = massKg * frac;
    const [lx, ly, lz] = colliderLocalInertiaUnitMassMm2(collider.shape);
    const localRot = collider.pose?.orientation ?? [0, 0, 0, 1];
    // Approximate rotated diagonal inertia in body frame via unit axis projections
    const ex = rotateVec(localRot, [1, 0, 0]);
    const ey = rotateVec(localRot, [0, 1, 0]);
    const ez = rotateVec(localRot, [0, 0, 1]);
    const jx = mi * (lx * ex[0] ** 2 + ly * ey[0] ** 2 + lz * ez[0] ** 2);
    const jy = mi * (lx * ex[1] ** 2 + ly * ey[1] ** 2 + lz * ez[1] ** 2);
    const jz = mi * (lx * ex[2] ** 2 + ly * ey[2] ** 2 + lz * ez[2] ** 2);
    const p = collider.pose?.positionMm ?? [0, 0, 0];
    const dx = p[0] - comMm[0];
    const dy = p[1] - comMm[1];
    const dz = p[2] - comMm[2];
    ixx += jx + mi * (dy * dy + dz * dz);
    iyy += jy + mi * (dx * dx + dz * dz);
    izz += jz + mi * (dx * dx + dy * dy);
  }
  return {
    massKg,
    comMm,
    inertiaKgMm2: [Math.max(1e-2, ixx), Math.max(1e-2, iyy), Math.max(1e-2, izz)],
  };
}

function clampTriangleInertia([ix, iy, iz]: readonly [number, number, number]): readonly [
  number,
  number,
  number,
] {
  const minI = 1e-8;
  let a = Math.max(minI, ix);
  let b = Math.max(minI, iy);
  let c = Math.max(minI, iz);
  // MuJoCo requires diaginertia to satisfy triangle inequality: a + b >= c etc.
  if (a > b + c) a = (b + c) * 0.999;
  if (b > a + c) b = (a + c) * 0.999;
  if (c > a + b) c = (a + b) * 0.999;
  return [a, b, c];
}

interface InstanceTree {
  readonly instanceId: string;
  readonly bodies: ReadonlyMap<string, View3DBody>;
  readonly rootBodies: readonly string[];
  readonly jointByChild: ReadonlyMap<string, View3DJoint>;
  readonly childJointsByParent: ReadonlyMap<string, readonly View3DJoint[]>;
  readonly collidersByBody: ReadonlyMap<string, readonly View3DCollider[]>;
  readonly imusByBody: ReadonlyMap<string, readonly View3DImu[]>;
  readonly raysByBody: ReadonlyMap<
    string,
    readonly { id: string; pose: Scene3DPose; lengthMm: number }[]
  >;
  readonly ftSensorsByBody: ReadonlyMap<string, readonly View3DForceTorqueSensor[]>;
  readonly hasImplicitRoot: boolean;
}

export function compileSceneToMjcf(scene: CompiledPhysicsScene): CompiledMjcfModel {
  const { document, config, placements } = scene;
  let seq = 0;
  const nextName = (prefix: string, id: string) => `${prefix}_${seq++}_${safeToken(id)}`;

  const mountsByChild = new Map(document.mounts.map((mount) => [mount.child, mount]));
  const mountedChildrenByTarget = new Map<string, { childId: string; localPose: Scene3DPose }[]>();
  for (const mount of document.mounts) {
    const key = `${mount.parent.instance}\u0000${mount.parent.body ?? '__root__'}`;
    const list = mountedChildrenByTarget.get(key) ?? [];
    list.push({ childId: mount.child, localPose: mount.localPose });
    mountedChildrenByTarget.set(key, list);
  }

  const trees = new Map<string, InstanceTree>();
  for (const instance of document.instances) {
    const placement = placements.get(instance.id);
    if (placement === undefined) {
      throw new PhysicsRuntimeError(
        'physics/engine-load-failed',
        `Missing View3DPlacement for instance "${instance.id}".`,
        instance.id,
      );
    }
    trees.set(instance.id, buildInstanceTree(instance.id, placement, mountedChildrenByTarget));
  }

  const assets: string[] = [];
  const bodies: CompiledMjcfBody[] = [];
  const joints: CompiledMjcfJoint[] = [];
  const actuators: CompiledMjcfActuator[] = [];
  const imus: CompiledMjcfImu[] = [];
  const encoders: CompiledMjcfEncoder[] = [];
  const sampleRays: CompiledMjcfSampleRay[] = [];
  const contactSensors: CompiledMjcfContactSensor[] = [];
  const opticalSurfaces: CompiledMjcfOpticalSurface[] = [];
  const magneticPaths: CompiledMjcfMagneticPath[] = [];
  const magnets: CompiledMjcfMagnet[] = [];
  const magneticSensors: CompiledMjcfMagneticSensor[] = [];
  const gnssSensors: CompiledMjcfGnss[] = [];
  const cameras: CompiledMjcfCamera[] = [];
  const cameraGeoms: CompiledMjcfCameraGeom[] = [];
  const rayArrays: CompiledMjcfRayArray[] = [];
  const forceTorqueSensors: CompiledMjcfForceTorqueSensor[] = [];
  const dynamicWelds: CompiledMjcfDynamicWeld[] = [];
  const scalarSources: CompiledMjcfScalarSource[] = [];
  const scalarSensors: CompiledMjcfScalarSensor[] = [];
  const beacons: CompiledMjcfBeacon[] = [];
  const beaconReceivers: CompiledMjcfBeaconReceiver[] = [];

  const bodyMjNames = new Map<string, string>();
  const dynamicBodyCandidates: { instanceId: string; bodyId: string; bodyMjName: string }[] = [];
  const jointMjNames = new Map<string, { name: string; kind: 'hinge' | 'slide' | 'ball' }>();
  const geomMjNames = new Map<string, string>();

  function hasWeldedMass(instanceId: string, bodyId: string): boolean {
    const tree = trees.get(instanceId);
    if (tree === undefined) return false;
    const body = tree.bodies.get(bodyId);
    if (body?.massKg !== undefined) return true;
    if ((tree.collidersByBody.get(bodyId)?.length ?? 0) > 0) return true;
    const targetKey = `${instanceId}\u0000${bodyId}`;
    for (const { childId } of mountedChildrenByTarget.get(targetKey) ?? []) {
      const childTree = trees.get(childId);
      if (childTree === undefined) continue;
      if (childTree.hasImplicitRoot && hasWeldedMass(childId, '__root__')) return true;
      for (const rootBodyId of childTree.rootBodies) {
        if (hasWeldedMass(childId, rootBodyId)) return true;
      }
    }
    return false;
  }

  function emitBodyContent(
    lines: string[],
    indent: string,
    instanceId: string,
    bodyId: string,
    bodyMjName: string,
    bodyPoseInInstance: Scene3DPose,
  ) {
    const tree = trees.get(instanceId)!;
    const body = tree.bodies.get(bodyId);
    if (body !== undefined) {
      const inertial = computeBodyInertialMica(body, tree.collidersByBody.get(bodyId) ?? []);
      if (inertial !== undefined) {
        const comM = micaPointToMujoco(inertial.comMm);
        const [ix, iy, iz] = inertial.inertiaKgMm2;
        const diagM2 = clampTriangleInertia([ix / 1e6, iz / 1e6, iy / 1e6]);
        lines.push(
          `${indent}<inertial pos="${fmtVec(comM)}" mass="${fmt(inertial.massKg)}" diaginertia="${fmtVec(diagM2)}" />`,
        );
      }
    }

    for (const collider of tree.collidersByBody.get(bodyId) ?? []) {
      const geomName = nextName('g', collider.id);
      geomMjNames.set(`${instanceId}\u0000${collider.id}`, geomName);
      const localPose = collider.pose ?? IDENTITY_POSE;
      const mjPose = micaPoseToMujoco(localPose);
      let geomQuat = mjPose.orientation;
      let geomTypeAttr = '';
      let sizeAttr = '';
      let meshAttr = '';
      let camShape: CompiledCameraGeomShape;
      let boundRadiusM = 0;
      let centerOffsetJ: readonly [number, number, number] = [0, 0, 0];
      switch (collider.shape.type) {
        case 'box': {
          const [hx, hy, hz] = collider.shape.halfExtentsMm;
          const hJ: readonly [number, number, number] = [hx / 1000, hz / 1000, hy / 1000];
          geomTypeAttr = 'type="box"';
          sizeAttr = `size="${fmtVec(hJ)}"`;
          camShape = { kind: 'box', halfExtentsJ: hJ };
          boundRadiusM = Math.hypot(hJ[0], hJ[1], hJ[2]);
          break;
        }
        case 'cylinder': {
          const rM = collider.shape.radiusMm / 1000;
          const hlM = collider.shape.halfLengthMm / 1000;
          geomTypeAttr = 'type="cylinder"';
          sizeAttr = `size="${fmt(rM)} ${fmt(hlM)}"`;
          geomQuat = mulQuat(mjPose.orientation, ALIGN_Z_TO_MICA_Z_J);
          camShape = { kind: 'cylinder', radiusM: rM, halfLengthM: hlM };
          boundRadiusM = Math.hypot(rM, hlM);
          break;
        }
        case 'capsule': {
          const rM = collider.shape.radiusMm / 1000;
          const hlM = collider.shape.halfLengthMm / 1000;
          geomTypeAttr = 'type="capsule"';
          sizeAttr = `size="${fmt(rM)} ${fmt(hlM)}"`;
          geomQuat = mulQuat(mjPose.orientation, ALIGN_Z_TO_MICA_Z_J);
          camShape = { kind: 'capsule', radiusM: rM, halfLengthM: hlM };
          boundRadiusM = hlM + rM;
          break;
        }
        case 'sphere': {
          const rM = collider.shape.radiusMm / 1000;
          geomTypeAttr = 'type="sphere"';
          sizeAttr = `size="${fmt(rM)}"`;
          camShape = { kind: 'sphere', radiusM: rM };
          boundRadiusM = rM;
          break;
        }
        case 'convexHull': {
          const meshName = nextName('mesh', collider.id);
          const ptsJ = collider.shape.verticesMm.map((v) => micaPointToMujoco(v));
          const vertexStr = ptsJ.map((v) => fmtVec(v)).join(' ');
          assets.push(`    <mesh name="${escapeXml(meshName)}" vertex="${vertexStr}" />`);
          geomTypeAttr = 'type="mesh"';
          meshAttr = `mesh="${escapeXml(meshName)}"`;
          let minX = Infinity;
          let minY = Infinity;
          let minZ = Infinity;
          let maxX = -Infinity;
          let maxY = -Infinity;
          let maxZ = -Infinity;
          for (const [vx, vy, vz] of ptsJ) {
            if (vx < minX) minX = vx;
            if (vy < minY) minY = vy;
            if (vz < minZ) minZ = vz;
            if (vx > maxX) maxX = vx;
            if (vy > maxY) maxY = vy;
            if (vz > maxZ) maxZ = vz;
          }
          const hJ: readonly [number, number, number] = [
            Math.max(1e-4, (maxX - minX) * 0.5),
            Math.max(1e-4, (maxY - minY) * 0.5),
            Math.max(1e-4, (maxZ - minZ) * 0.5),
          ];
          centerOffsetJ = [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5];
          camShape = { kind: 'box', halfExtentsJ: hJ };
          boundRadiusM = Math.hypot(hJ[0], hJ[1], hJ[2]);
          break;
        }
      }
      cameraGeoms.push({
        geomMjName: geomName,
        bodyMjName,
        shape: camShape,
        boundRadiusM,
        centerOffsetJ,
      });
      const friction = frictionToMujoco(collider.material?.friction);
      const density = collider.material?.densityKgM3 ?? 1200;
      const solref = restitutionToSolref(collider.material?.restitution);
      const groupAttr =
        collider.collisionGroup !== undefined || collider.collisionMask !== undefined
          ? ` contype="${(collider.collisionGroup ?? 0x7fffffff) & 0x7fffffff}" conaffinity="${(collider.collisionMask ?? 0x7fffffff) & 0x7fffffff}"`
          : '';
      const solrefAttr = solref === undefined ? '' : ` solref="${solref}"`;
      const sizePart = sizeAttr === '' ? '' : ` ${sizeAttr}`;
      const meshPart = meshAttr === '' ? '' : ` ${meshAttr}`;
      lines.push(
        `${indent}<geom name="${escapeXml(geomName)}" ${geomTypeAttr}${sizePart}${meshPart} pos="${fmtVec(mjPose.positionM)}" quat="${fmtQuatWxyz(geomQuat)}" condim="${friction.condim}" friction="${friction.attr}" density="${fmt(density)}"${solrefAttr}${groupAttr} />`,
      );
      if (collider.surface !== undefined) {
        const sizeMm =
          collider.surface.sizeMm ??
          (collider.shape.type === 'box'
            ? ([collider.shape.halfExtentsMm[0] * 2, collider.shape.halfExtentsMm[2] * 2] as const)
            : undefined);
        opticalSurfaces.push({
          geomMjName: geomName,
          isZAligned: collider.shape.type === 'cylinder' || collider.shape.type === 'capsule',
          surface: collider.surface,
          ...(sizeMm === undefined ? {} : { sizeMm }),
        });
      }
    }

    for (const imu of tree.imusByBody.get(bodyId) ?? []) {
      const siteName = nextName('site', imu.id);
      const accelSensor = nextName('acc', imu.id);
      const gyroSensor = nextName('gyro', imu.id);
      const quatSensor = nextName('quat', imu.id);
      const mjPose = micaPoseToMujoco(imu.pose);
      lines.push(
        `${indent}<site name="${escapeXml(siteName)}" pos="${fmtVec(mjPose.positionM)}" quat="${fmtQuatWxyz(mjPose.orientation)}" />`,
      );
      imus.push({
        instanceId,
        imuId: imu.id,
        siteName,
        accelSensor,
        gyroSensor,
        quatSensor,
        ...(imu.noise === undefined ? {} : { noise: imu.noise }),
      });
    }

    for (const ray of tree.raysByBody.get(bodyId) ?? []) {
      sampleRays.push({
        instanceId,
        rayId: ray.id,
        bodyMjName,
        pose: ray.pose,
        lengthMm: ray.lengthMm,
      });
    }

    for (const ft of tree.ftSensorsByBody.get(bodyId) ?? []) {
      const siteName = nextName('ftsite', ft.id);
      const forceSensor = nextName('frc', ft.id);
      const torqueSensor = nextName('trq', ft.id);
      const mjPose = micaPoseToMujoco(ft.pose);
      lines.push(
        `${indent}<site name="${escapeXml(siteName)}" pos="${fmtVec(mjPose.positionM)}" quat="${fmtQuatWxyz(mjPose.orientation)}" />`,
      );
      forceTorqueSensors.push({
        instanceId,
        sensorId: ft.id,
        bodyMjName,
        pose: ft.pose,
        siteName,
        forceSensor,
        torqueSensor,
        ...(ft.noise === undefined ? {} : { noise: ft.noise }),
      });
    }

    for (const joint of tree.childJointsByParent.get(bodyId) ?? []) {
      const childBody = tree.bodies.get(joint.childBody)!;
      if (childBody.controllable === true || childBody.initiallyActive === false) {
        throw new PhysicsRuntimeError(
          'physics/invalid-body-state',
          `Joint child body "${childBody.id}" on instance "${instanceId}" cannot be controllable or initially inactive.`,
          instanceId,
        );
      }
      if (childBody.kind === 'dynamic' && !hasWeldedMass(instanceId, childBody.id)) {
        throw new PhysicsRuntimeError(
          'physics/missing-mass',
          `Dynamic body "${childBody.id}" on instance "${instanceId}" has neither massKg nor colliders.`,
          instanceId,
        );
      }
      const childRel = relativePose(bodyPoseInInstance, childBody.pose);
      const childMjPose = micaPoseToMujoco(childRel);
      const childMjName = nextName('b', childBody.id);
      bodyMjNames.set(`${instanceId}\u0000${childBody.id}`, childMjName);
      bodies.push({
        instanceId,
        bodyId: childBody.id,
        mjName: childMjName,
        initiallyActive: true,
        controllable: false,
        initialLocalPose: childBody.pose,
        instancePose: IDENTITY_POSE,
      });
      if (childBody.kind === 'dynamic') {
        dynamicBodyCandidates.push({ instanceId, bodyId: childBody.id, bodyMjName: childMjName });
      }
      lines.push(
        `${indent}<body name="${escapeXml(childMjName)}" pos="${fmtVec(childMjPose.positionM)}" quat="${fmtQuatWxyz(childMjPose.orientation)}">`,
      );
      if (joint.kind !== 'fixed') {
        const jointInChild = relativePose(childRel, joint.localPose);
        const jPosM = micaPointToMujoco(jointInChild.positionMm);
        const jName = nextName('j', joint.id);
        jointMjNames.set(`${instanceId}\u0000${joint.id}`, { name: jName, kind: joint.kind });
        joints.push({ instanceId, jointId: joint.id, mjName: jName, kind: joint.kind });
        const scale = joint.kind === 'slide' ? 0.001 : 1;
        const limitAttr =
          joint.limits === undefined
            ? ''
            : ` limited="true" range="${fmt(joint.limits[0] * scale)} ${fmt(joint.limits[1] * scale)}"`;
        const dampingAttr = joint.damping === undefined ? '' : ` damping="${fmt(joint.damping)}"`;
        const frictionAttr =
          joint.frictionLoss === undefined ? '' : ` frictionloss="${fmt(joint.frictionLoss)}"`;
        const armatureAttr =
          joint.armature === undefined ? '' : ` armature="${fmt(joint.armature)}"`;
        const stiffnessAttr =
          joint.stiffness === undefined ? '' : ` stiffness="${fmt(joint.stiffness)}"`;
        const springRefAttr =
          joint.springRef === undefined || joint.kind === 'ball'
            ? ''
            : ` springref="${fmt(joint.springRef * scale)}"`;
        if (joint.kind === 'ball') {
          lines.push(
            `${indent}  <joint name="${escapeXml(jName)}" type="ball" pos="${fmtVec(jPosM)}"${limitAttr}${dampingAttr}${frictionAttr}${armatureAttr}${stiffnessAttr} />`,
          );
        } else {
          const jAxisMica = rotateVec(jointInChild.orientation, [0, 0, 1]);
          const jAxisJ = micaVectorToMujoco(jAxisMica);
          lines.push(
            `${indent}  <joint name="${escapeXml(jName)}" type="${joint.kind}" pos="${fmtVec(jPosM)}" axis="${fmtVec(jAxisJ)}"${limitAttr}${dampingAttr}${frictionAttr}${armatureAttr}${stiffnessAttr}${springRefAttr} />`,
          );
        }
      }
      emitBodyContent(lines, `${indent}  `, instanceId, childBody.id, childMjName, childBody.pose);
      lines.push(`${indent}</body>`);
    }

    // Mounted child instances welded onto this body
    const targetKey = `${instanceId}\u0000${bodyId}`;
    for (const { childId, localPose } of mountedChildrenByTarget.get(targetKey) ?? []) {
      emitInstance(lines, indent, childId, localPose, false);
    }
  }

  function emitInstance(
    lines: string[],
    indent: string,
    instanceId: string,
    basePose: Scene3DPose,
    isWorldRoot: boolean,
  ) {
    const tree = trees.get(instanceId)!;
    const baseMj = micaPoseToMujoco(basePose);
    const rootMjName = nextName('inst', instanceId);
    const rootMountKey = `${instanceId}\u0000__root__`;
    const rootMounts = mountedChildrenByTarget.get(rootMountKey) ?? [];

    if (isWorldRoot) {
      if (tree.hasImplicitRoot || rootMounts.length > 0) {
        lines.push(
          `${indent}<body name="${escapeXml(rootMjName)}" pos="${fmtVec(baseMj.positionM)}" quat="${fmtQuatWxyz(baseMj.orientation)}">`,
        );
        if (tree.hasImplicitRoot) {
          bodyMjNames.set(rootMountKey, rootMjName);
          emitBodyContent(lines, `${indent}  `, instanceId, '__root__', rootMjName, IDENTITY_POSE);
        } else {
          for (const { childId, localPose } of rootMounts) {
            emitInstance(lines, `${indent}  `, childId, localPose, false);
          }
        }
        lines.push(`${indent}</body>`);
      }

      for (const rootBodyId of tree.rootBodies) {
        const rootBody = tree.bodies.get(rootBodyId)!;
        if (rootBody.initiallyActive === false && rootBody.controllable === false) {
          throw new PhysicsRuntimeError(
            'physics/invalid-body-state',
            `Inactive pool body "${rootBodyId}" on instance "${instanceId}" cannot disable controllable.`,
            instanceId,
          );
        }
        const initiallyActive = rootBody.initiallyActive !== false;
        const controllable = rootBody.controllable === true || !initiallyActive;
        if (controllable && rootBody.kind !== 'dynamic') {
          throw new PhysicsRuntimeError(
            'physics/invalid-body-state',
            `Fixed body "${rootBodyId}" on instance "${instanceId}" cannot be controllable or initially inactive.`,
            instanceId,
          );
        }
        if (rootBody.kind === 'dynamic' && !hasWeldedMass(instanceId, rootBodyId)) {
          throw new PhysicsRuntimeError(
            'physics/missing-mass',
            `Dynamic body "${rootBodyId}" on instance "${instanceId}" has neither massKg nor colliders.`,
            instanceId,
          );
        }
        const worldRootPose = composePose(basePose, rootBody.pose);
        const bMj = micaPoseToMujoco(worldRootPose);
        const bName = nextName('b', rootBody.id);
        bodyMjNames.set(`${instanceId}\u0000${rootBody.id}`, bName);
        bodies.push({
          instanceId,
          bodyId: rootBody.id,
          mjName: bName,
          initiallyActive,
          controllable,
          initialLocalPose: rootBody.pose,
          instancePose: basePose,
        });
        if (rootBody.kind === 'dynamic') {
          dynamicBodyCandidates.push({ instanceId, bodyId: rootBody.id, bodyMjName: bName });
        }
        const gravcompAttr = controllable ? ` gravcomp="${initiallyActive ? '1e-12' : '1'}"` : '';
        lines.push(
          `${indent}<body name="${escapeXml(bName)}" pos="${fmtVec(bMj.positionM)}" quat="${fmtQuatWxyz(bMj.orientation)}"${gravcompAttr}>`,
        );
        if (rootBody.kind === 'dynamic') {
          lines.push(`${indent}  <freejoint />`);
        }
        emitBodyContent(lines, `${indent}  `, instanceId, rootBody.id, bName, rootBody.pose);
        lines.push(`${indent}</body>`);
      }
      return;
    }

    for (const body of tree.bodies.values()) {
      if (body.controllable === true || body.initiallyActive === false) {
        throw new PhysicsRuntimeError(
          'physics/invalid-body-state',
          `Mounted body "${body.id}" on instance "${instanceId}" cannot be controllable or initially inactive.`,
          instanceId,
        );
      }
    }

    lines.push(
      `${indent}<body name="${escapeXml(rootMjName)}" pos="${fmtVec(baseMj.positionM)}" quat="${fmtQuatWxyz(baseMj.orientation)}">`,
    );
    if (tree.hasImplicitRoot) {
      bodyMjNames.set(rootMountKey, rootMjName);
      emitBodyContent(lines, `${indent}  `, instanceId, '__root__', rootMjName, IDENTITY_POSE);
    } else {
      for (const { childId, localPose } of rootMounts) {
        emitInstance(lines, `${indent}  `, childId, localPose, false);
      }
    }

    for (const rootBodyId of tree.rootBodies) {
      const rootBody = tree.bodies.get(rootBodyId)!;
      const bMj = micaPoseToMujoco(rootBody.pose);
      const bName = nextName('b', rootBody.id);
      bodyMjNames.set(`${instanceId}\u0000${rootBody.id}`, bName);
      bodies.push({
        instanceId,
        bodyId: rootBody.id,
        mjName: bName,
        initiallyActive: true,
        controllable: false,
        initialLocalPose: rootBody.pose,
        instancePose: basePose,
      });
      if (rootBody.kind === 'dynamic') {
        dynamicBodyCandidates.push({ instanceId, bodyId: rootBody.id, bodyMjName: bName });
      }
      lines.push(
        `${indent}  <body name="${escapeXml(bName)}" pos="${fmtVec(bMj.positionM)}" quat="${fmtQuatWxyz(bMj.orientation)}">`,
      );
      emitBodyContent(lines, `${indent}    `, instanceId, rootBody.id, bName, rootBody.pose);
      lines.push(`${indent}  </body>`);
    }
    lines.push(`${indent}</body>`);
  }

  const worldbodyLines: string[] = [];
  if (config.ground.enabled) {
    const groundFriction = frictionToMujoco(config.ground.friction);
    const groundSolref = restitutionToSolref(config.ground.restitution);
    const solrefAttr = groundSolref === undefined ? '' : ` solref="${groundSolref}"`;
    worldbodyLines.push(
      `    <geom name="mica_ground" type="plane" pos="0 0 ${fmt(config.ground.yMm / 1000)}" size="0 0 0.05" condim="${groundFriction.condim}" friction="${groundFriction.attr}"${solrefAttr} />`,
    );
  }

  for (const instance of document.instances) {
    if (mountsByChild.has(instance.id)) continue;
    emitInstance(worldbodyLines, '    ', instance.id, instance.pose ?? IDENTITY_POSE, true);
  }

  for (const path of document.paths ?? []) {
    if (path.kind === 'magnetic' || path.magnetic !== undefined) {
      magneticPaths.push({
        instanceId: '__scene__',
        pathId: path.id,
        bodyMjName: 'world',
        channel: path.magnetic?.channel ?? 'ac',
        pointsMm: sampleScene3DPathPoints(path),
        closed: Boolean(path.closed),
        currentA: path.magnetic?.currentA ?? 1.0,
      });
    }
    if (path.kind === 'wall') {
      const pts = sampleScene3DPathPoints(path);
      if (pts.length < 2) continue;
      const hMm = path.heightMm ?? 100;
      const tMm = path.thicknessMm ?? 12;
      const color = path.color ?? '#64748b';
      const segCount = path.closed ? pts.length : pts.length - 1;
      for (let i = 0; i < segCount; i += 1) {
        const a = pts[i]!;
        const b = pts[(i + 1) % pts.length]!;
        const dx = b[0] - a[0];
        const dz = b[2] - a[2];
        const len = Math.hypot(dx, dz);
        if (len < 1) continue;
        const mx = (a[0] + b[0]) * 0.5;
        const mz = (a[2] + b[2]) * 0.5;
        const minY = Math.min(a[1], b[1]);
        const maxY = Math.max(a[1], b[1]) + hMm;
        const my = (minY + maxY) * 0.5;
        const halfH = (maxY - minY) * 0.5;
        const yaw = Math.atan2(dx, dz);
        const orientation: QuaternionXyzw = [0, Math.sin(yaw * 0.5), 0, Math.cos(yaw * 0.5)];
        const hJ: readonly [number, number, number] = [
          (tMm * 0.5) / 1000,
          ((len + tMm) * 0.5) / 1000,
          halfH / 1000,
        ];
        const mjPose = micaPoseToMujoco({ positionMm: [mx, my, mz], orientation });
        const geomName = nextName('wall', `${path.id}_${i}`);
        worldbodyLines.push(
          `    <geom name="${escapeXml(geomName)}" type="box" size="${fmtVec(hJ)}" pos="${fmtVec(mjPose.positionM)}" quat="${fmtQuatWxyz(mjPose.orientation)}" condim="3" friction="0.6 0.005 0.0001" />`,
        );
        cameraGeoms.push({
          geomMjName: geomName,
          bodyMjName: 'world',
          shape: { kind: 'box', halfExtentsJ: hJ },
          boundRadiusM: Math.hypot(hJ[0], hJ[1], hJ[2]),
          centerOffsetJ: [0, 0, 0],
        });
        opticalSurfaces.push({
          geomMjName: geomName,
          isZAligned: false,
          surface: { color },
        });
      }
    }
  }

  const equalityLines: string[] = [];
  const actuatorLines: string[] = [];
  const sensorLines: string[] = [];
  for (const instance of document.instances) {
    const placement = placements.get(instance.id)!;
    for (const actuator of placement.actuators) {
      const target = jointMjNames.get(`${instance.id}\u0000${actuator.joint}`);
      if (target === undefined || target.kind === 'ball') continue;
      const mode = actuator.mode ?? 'torque';
      const gear = actuator.gear ?? 1;
      const mjName = nextName('act', actuator.id);
      actuators.push({
        instanceId: instance.id,
        actuatorId: actuator.id,
        mjName,
        jointKind: target.kind,
        mode,
      });
      if (mode === 'torque') {
        const limit =
          actuator.maxEffort === undefined
            ? ''
            : ` ctrllimited="true" ctrlrange="-${fmt(actuator.maxEffort)} ${fmt(actuator.maxEffort)}"`;
        actuatorLines.push(
          `    <motor name="${escapeXml(mjName)}" joint="${escapeXml(target.name)}" gear="${fmt(gear)}"${limit} />`,
        );
      } else if (mode === 'velocity') {
        const kv = actuator.kv ?? 1;
        const limit =
          actuator.maxEffort === undefined
            ? ''
            : ` forcelimited="true" forcerange="-${fmt(actuator.maxEffort)} ${fmt(actuator.maxEffort)}"`;
        actuatorLines.push(
          `    <velocity name="${escapeXml(mjName)}" joint="${escapeXml(target.name)}" kv="${fmt(kv)}" gear="${fmt(gear)}"${limit} />`,
        );
      } else {
        const kp = actuator.kp ?? 10;
        const kv = actuator.kv ?? 1;
        const limit =
          actuator.maxEffort === undefined
            ? ''
            : ` forcelimited="true" forcerange="-${fmt(actuator.maxEffort)} ${fmt(actuator.maxEffort)}"`;
        actuatorLines.push(
          `    <position name="${escapeXml(mjName)}" joint="${escapeXml(target.name)}" kp="${fmt(kp)}" kv="${fmt(kv)}" gear="${fmt(gear)}"${limit} />`,
        );
      }
    }

    for (const encoder of placement.encoders) {
      const target = jointMjNames.get(`${instance.id}\u0000${encoder.joint}`);
      if (target === undefined || target.kind === 'ball') continue;
      encoders.push({
        instanceId: instance.id,
        encoderId: encoder.id,
        jointMjName: target.name,
        kind: target.kind,
      });
    }

    for (const sensor of placement.contactSensors) {
      const geomMjName = geomMjNames.get(`${instance.id}\u0000${sensor.collider}`);
      if (geomMjName === undefined) continue;
      contactSensors.push({
        instanceId: instance.id,
        sensorId: sensor.id,
        geomMjName,
      });
    }

    const resolveBodyName = (body: string | undefined) =>
      bodyMjNames.get(`${instance.id}\u0000${body ?? '__root__'}`);

    for (const path of placement.magneticPaths ?? []) {
      const bodyMjName = resolveBodyName(path.body);
      if (bodyMjName === undefined) continue;
      magneticPaths.push({
        instanceId: instance.id,
        pathId: path.id,
        bodyMjName,
        channel: path.channel,
        pointsMm: path.pointsMm,
        closed: path.closed === true,
        currentA: path.currentA,
      });
    }

    for (const magnet of placement.magnets ?? []) {
      const bodyMjName = resolveBodyName(magnet.body);
      if (bodyMjName === undefined) continue;
      magnets.push({
        instanceId: instance.id,
        magnetId: magnet.id,
        bodyMjName,
        channel: magnet.channel ?? 'dc',
        pose: magnet.pose,
        momentAm2: magnet.momentAm2,
      });
    }

    for (const sensor of placement.magneticSensors ?? []) {
      const bodyMjName = resolveBodyName(sensor.body);
      if (bodyMjName === undefined) continue;
      magneticSensors.push({
        instanceId: instance.id,
        sensorId: sensor.id,
        bodyMjName,
        pose: sensor.pose,
        channel: sensor.channel ?? 'dc',
        includeEarthField: sensor.includeEarthField !== false,
        noiseStdUt: sensor.noiseStdUt ?? 0,
      });
    }

    for (const gnss of placement.gnssSensors ?? []) {
      const bodyMjName = resolveBodyName(gnss.body);
      if (bodyMjName === undefined) continue;
      gnssSensors.push({
        instanceId: instance.id,
        gnssId: gnss.id,
        bodyMjName,
        pose: gnss.pose,
        horizontalStdM: gnss.horizontalStdM ?? 0.8,
        verticalStdM: gnss.verticalStdM ?? 1.5,
        velocityStdMS: gnss.velocityStdMS ?? 0.05,
        driftTauSec: gnss.driftTauSec ?? 12,
        skyOcclusion: gnss.skyOcclusion !== false,
      });
    }

    for (const cam of placement.cameras ?? []) {
      const bodyMjName = resolveBodyName(cam.body);
      if (bodyMjName === undefined) continue;
      cameras.push({
        instanceId: instance.id,
        cameraId: cam.id,
        bodyMjName,
        pose: cam.pose,
        width: cam.width,
        height: cam.height,
        fovDeg: cam.fovDeg ?? 60,
        nearMm: cam.nearMm ?? 10,
        farMm: cam.farMm ?? 3000,
        format: cam.format ?? 'gray',
        ...(cam.lens === undefined ? {} : { lens: cam.lens }),
      });
    }

    for (const eq of placement.equalityConstraints ?? []) {
      const mjA = bodyMjNames.get(`${instance.id}\u0000${eq.bodyA}`);
      const mjB = bodyMjNames.get(`${instance.id}\u0000${eq.bodyB}`);
      if (mjA === undefined || mjB === undefined) continue;
      const eqName = nextName('eq', eq.id);
      if (eq.kind === 'connect') {
        const anchorJ = micaPointToMujoco(eq.anchorMm ?? [0, 0, 0]);
        equalityLines.push(
          `    <connect name="${escapeXml(eqName)}" body1="${escapeXml(mjA)}" body2="${escapeXml(mjB)}" anchor="${fmtVec(anchorJ)}" />`,
        );
      } else if (eq.relPose !== undefined) {
        const relMj = micaPoseToMujoco(eq.relPose);
        equalityLines.push(
          `    <weld name="${escapeXml(eqName)}" body1="${escapeXml(mjA)}" body2="${escapeXml(mjB)}" relpose="${fmtVec(relMj.positionM)} ${fmtQuatWxyz(relMj.orientation)}" />`,
        );
      } else {
        equalityLines.push(
          `    <weld name="${escapeXml(eqName)}" body1="${escapeXml(mjA)}" body2="${escapeXml(mjB)}" />`,
        );
      }
    }

    for (const arr of placement.rayArrays ?? []) {
      const bodyMjName = resolveBodyName(arr.body);
      if (bodyMjName === undefined) continue;
      rayArrays.push({
        instanceId: instance.id,
        rayArrayId: arr.id,
        bodyMjName,
        pose: arr.pose,
        azimuthDeg: [...arr.azimuthDeg],
        elevationDeg: [...(arr.elevationDeg ?? [0])],
        maxRangeMm: arr.maxRangeMm,
        noiseStdMm: arr.noiseStdMm ?? 0,
      });
    }

    for (const weld of placement.dynamicWelds ?? []) {
      const bodyMjName = resolveBodyName(weld.body);
      if (bodyMjName === undefined) continue;
      const candidates: CompiledMjcfDynamicWeldCandidate[] = [];
      for (const cand of dynamicBodyCandidates) {
        if (cand.bodyMjName === bodyMjName) continue;
        const eqName = nextName('dw', `${weld.id}_${cand.bodyId}`);
        equalityLines.push(
          `    <weld name="${escapeXml(eqName)}" body1="${escapeXml(bodyMjName)}" body2="${escapeXml(cand.bodyMjName)}" active="false" />`,
        );
        candidates.push({
          instanceId: cand.instanceId,
          bodyId: cand.bodyId,
          bodyMjName: cand.bodyMjName,
          eqName,
        });
      }
      const maxDistanceMm = Math.max(1, weld.maxDistanceMm ?? 50);
      const pullForceN = Math.max(0, weld.pullForceN ?? 8);
      const attachDistanceMm =
        pullForceN <= 0
          ? maxDistanceMm
          : Math.min(maxDistanceMm, Math.max(0.5, weld.attachDistanceMm ?? 6));
      const pullDamping = Math.max(0, weld.pullDamping ?? 4);
      dynamicWelds.push({
        instanceId: instance.id,
        weldId: weld.id,
        bodyMjName,
        pose: weld.pose,
        maxDistanceMm,
        attachDistanceMm,
        pullForceN,
        pullDamping,
        candidates,
      });
    }

    for (const src of placement.scalarSources ?? []) {
      const bodyMjName = resolveBodyName(src.body);
      if (bodyMjName === undefined) continue;
      scalarSources.push({
        instanceId: instance.id,
        sourceId: src.id,
        bodyMjName,
        channel: src.channel,
        pose: src.pose,
        intensity: src.intensity,
        falloff: src.falloff ?? 'inverseSquare',
        radiusMm: src.radiusMm ?? 200,
      });
    }

    for (const sensor of placement.scalarSensors ?? []) {
      const bodyMjName = resolveBodyName(sensor.body);
      if (bodyMjName === undefined) continue;
      scalarSensors.push({
        instanceId: instance.id,
        sensorId: sensor.id,
        bodyMjName,
        channel: sensor.channel,
        pose: sensor.pose,
        ambient: sensor.ambient ?? 0,
        noiseStd: sensor.noiseStd ?? 0,
      });
    }

    for (const beacon of placement.beacons ?? []) {
      const bodyMjName = resolveBodyName(beacon.body);
      if (bodyMjName === undefined) continue;
      beacons.push({
        instanceId: instance.id,
        beaconId: beacon.id,
        bodyMjName,
        channel: beacon.channel ?? 'uwb',
        pose: beacon.pose,
        txPowerDbm: beacon.txPowerDbm ?? 0,
        pathLossExp: beacon.pathLossExp ?? 2,
      });
    }

    for (const rx of placement.beaconReceivers ?? []) {
      const bodyMjName = resolveBodyName(rx.body);
      if (bodyMjName === undefined) continue;
      beaconReceivers.push({
        instanceId: instance.id,
        receiverId: rx.id,
        bodyMjName,
        channel: rx.channel ?? 'uwb',
        pose: rx.pose,
        maxRangeMm: rx.maxRangeMm ?? 10000,
        rangeNoiseStdMm: rx.rangeNoiseStdMm ?? 0,
        checkLos: rx.checkLos !== false,
      });
    }
  }

  for (const imu of imus) {
    sensorLines.push(
      `    <accelerometer name="${escapeXml(imu.accelSensor)}" site="${escapeXml(imu.siteName)}" />`,
      `    <gyro name="${escapeXml(imu.gyroSensor)}" site="${escapeXml(imu.siteName)}" />`,
      `    <framequat name="${escapeXml(imu.quatSensor)}" objtype="site" objname="${escapeXml(imu.siteName)}" />`,
    );
  }

  for (const ft of forceTorqueSensors) {
    sensorLines.push(
      `    <force name="${escapeXml(ft.forceSensor)}" site="${escapeXml(ft.siteName)}" />`,
      `    <torque name="${escapeXml(ft.torqueSensor)}" site="${escapeXml(ft.siteName)}" />`,
    );
  }

  const gravityJ = micaVectorToMujoco(config.gravityMmS2).map((g) => g / 1000) as [
    number,
    number,
    number,
  ];
  const timestepSec = config.stepMs / 1000 / config.substeps;

  const xmlParts: string[] = [
    '<mujoco model="mica_scene3d">',
    '  <compiler angle="radian" coordinate="local" inertiafromgeom="auto" />',
    `  <option timestep="${fmt(timestepSec)}" gravity="${fmtVec(gravityJ)}" integrator="implicitfast" cone="elliptic" />`,
  ];
  if (assets.length > 0) {
    xmlParts.push('  <asset>', ...assets, '  </asset>');
  }
  xmlParts.push('  <worldbody>', ...worldbodyLines, '  </worldbody>');
  if (equalityLines.length > 0) {
    xmlParts.push('  <equality>', ...equalityLines, '  </equality>');
  }
  if (actuatorLines.length > 0) {
    xmlParts.push('  <actuator>', ...actuatorLines, '  </actuator>');
  }
  if (sensorLines.length > 0) {
    xmlParts.push('  <sensor>', ...sensorLines, '  </sensor>');
  }
  xmlParts.push('</mujoco>');

  return {
    xml: xmlParts.join('\n'),
    bodies,
    joints,
    actuators,
    imus,
    encoders,
    sampleRays,
    contactSensors,
    opticalSurfaces,
    magneticPaths,
    magnets,
    magneticSensors,
    gnssSensors,
    cameras,
    cameraGeoms,
    rayArrays,
    forceTorqueSensors,
    dynamicWelds,
    scalarSources,
    scalarSensors,
    beacons,
    beaconReceivers,
  };
}

function buildInstanceTree(
  instanceId: string,
  placement: View3DPlacement,
  mountedChildrenByTarget: ReadonlyMap<
    string,
    readonly { childId: string; localPose: Scene3DPose }[]
  >,
): InstanceTree {
  const bodies = new Map(placement.bodies.map((body) => [body.id, body]));
  const jointByChild = new Map<string, View3DJoint>();
  const childJointsByParent = new Map<string, View3DJoint[]>();
  for (const joint of placement.joints) {
    if (jointByChild.has(joint.childBody)) {
      throw new PhysicsRuntimeError(
        'physics/engine-load-failed',
        `Body "${joint.childBody}" on instance "${instanceId}" has multiple parent joints.`,
        instanceId,
      );
    }
    jointByChild.set(joint.childBody, joint);
    const list = childJointsByParent.get(joint.parentBody) ?? [];
    list.push(joint);
    childJointsByParent.set(joint.parentBody, list);
  }

  const rootBodies = placement.bodies
    .filter((body) => !jointByChild.has(body.id))
    .map((body) => body.id);

  const collidersByBody = new Map<string, View3DCollider[]>();
  for (const collider of placement.colliders) {
    const key = collider.body ?? '__root__';
    const list = collidersByBody.get(key) ?? [];
    list.push(collider);
    collidersByBody.set(key, list);
  }

  const imusByBody = new Map<string, View3DImu[]>();
  for (const imu of placement.imus) {
    const key = imu.body ?? '__root__';
    const list = imusByBody.get(key) ?? [];
    list.push(imu);
    imusByBody.set(key, list);
  }

  const raysByBody = new Map<string, { id: string; pose: Scene3DPose; lengthMm: number }[]>();
  for (const ray of placement.sampleRays) {
    const key = ray.body ?? '__root__';
    const list = raysByBody.get(key) ?? [];
    list.push({ id: ray.id, pose: ray.pose, lengthMm: ray.lengthMm });
    raysByBody.set(key, list);
  }

  const ftSensorsByBody = new Map<string, View3DForceTorqueSensor[]>();
  for (const ft of placement.forceTorqueSensors ?? []) {
    const key = ft.body ?? '__root__';
    const list = ftSensorsByBody.get(key) ?? [];
    list.push(ft);
    ftSensorsByBody.set(key, list);
  }

  const hasRootAttachment =
    (placement.magneticPaths ?? []).some((e) => e.body === undefined) ||
    (placement.magnets ?? []).some((e) => e.body === undefined) ||
    (placement.magneticSensors ?? []).some((e) => e.body === undefined) ||
    (placement.gnssSensors ?? []).some((e) => e.body === undefined) ||
    (placement.cameras ?? []).some((e) => e.body === undefined) ||
    (placement.rayArrays ?? []).some((e) => e.body === undefined) ||
    (placement.dynamicWelds ?? []).some((e) => e.body === undefined) ||
    (placement.scalarSources ?? []).some((e) => e.body === undefined) ||
    (placement.scalarSensors ?? []).some((e) => e.body === undefined) ||
    (placement.beacons ?? []).some((e) => e.body === undefined) ||
    (placement.beaconReceivers ?? []).some((e) => e.body === undefined);

  const hasImplicitRoot =
    bodies.size === 0 ||
    collidersByBody.has('__root__') ||
    imusByBody.has('__root__') ||
    raysByBody.has('__root__') ||
    ftSensorsByBody.has('__root__') ||
    hasRootAttachment ||
    mountedChildrenByTarget.has(`${instanceId}\u0000__root__`);

  return {
    instanceId,
    bodies,
    rootBodies,
    jointByChild,
    childJointsByParent,
    collidersByBody,
    imusByBody,
    raysByBody,
    ftSensorsByBody,
    hasImplicitRoot,
  };
}
