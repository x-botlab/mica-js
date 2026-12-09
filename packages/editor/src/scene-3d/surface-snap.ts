import {
  Box3,
  Matrix4,
  Mesh,
  Plane,
  Quaternion,
  Ray,
  Vector3,
  type Object3D,
  type Raycaster,
} from 'three';
import type { Scene3DMount } from '@mica-js/document/scene-3d';
import type { View3DPlacement } from '@mica-js/sdk/view3d';
import type { RenderScene } from './render-scene';

export interface SurfaceSnapHit {
  readonly targetInstanceId: string | undefined;
  readonly targetBodyId: string | undefined;
  readonly pointWorld: Vector3;
  readonly normalWorld: Vector3;
  readonly isFloor: boolean;
}

export interface SurfaceSnapPoseResult {
  readonly hit: SurfaceSnapHit;
  readonly worldMatrix: Matrix4;
  readonly worldPosition: Vector3;
  readonly worldQuaternion: Quaternion;
  readonly autoMount: boolean;
  readonly mountParent: Scene3DMount['parent'] | undefined;
}

interface SnapTargetEntry {
  readonly mesh: Mesh;
  readonly targetInstanceId: string;
  readonly targetBodyId: string | undefined;
  readonly localBox: Box3;
  readonly worldBox: Box3;
  readonly matrixWorld: Matrix4;
  readonly invMatrixWorld: Matrix4;
  readonly triangleCount: number;
}

export interface SurfaceSnapTargetIndex {
  readonly entries: readonly SnapTargetEntry[];
}

const HIGH_POLY_TRIANGLE_THRESHOLD = 2048;

const LOCAL_UP = new Vector3(0, 1, 0);
const LOCAL_RIGHT = new Vector3(1, 0, 0);
const WORLD_UP = new Vector3(0, 1, 0);
const UNIT_SCALE = new Vector3(1, 1, 1);

const _corner = new Vector3();
const _invRoot = new Matrix4();
const _relMatrix = new Matrix4();
const _rayNormal = new Vector3();
const _alignQuat = new Quaternion();
const _startUp = new Vector3();
const _fallbackAxis = new Vector3();
const _localDir = new Vector3();
const _axisDir = new Vector3();
const _axisNormal = new Vector3();
const _delta = new Vector3();
const _floorPlane = new Plane();
const _boxHit = new Vector3();
const _localRay = new Ray();
const _localHit = new Vector3();
const _localNormal = new Vector3();
const _worldHit = new Vector3();

/**
 * Only instances without a dynamic root body auto-mount onto snapped targets.
 * Fixed-base assemblies (PCBs, sensors, servos, robotic arms) weld to the carrier while
 * dynamic-root objects (chassis, free blocks) only align pose so they keep their freejoint.
 */
export function canAutoMountInstance(placement: View3DPlacement | undefined): boolean {
  if (placement === undefined) return false;
  const childBodyIds = new Set(placement.joints.map((joint) => joint.childBody));
  const rootBodies = placement.bodies.filter((body) => !childBodyIds.has(body.id));
  return !rootBodies.some((body) => body.kind === 'dynamic');
}

/** Collects `movingId` and all mounted descendants so snap raycasts ignore self and prevent mount cycles. */
export function collectExcludedInstances(scene: RenderScene, movingId: string): Set<string> {
  const excluded = new Set<string>([movingId]);
  let added = true;
  while (added) {
    added = false;
    for (const [id, placement] of scene.placements) {
      if (excluded.has(id)) continue;
      if (placement.mount !== undefined && excluded.has(placement.mount.parent.instance)) {
        excluded.add(id);
        added = true;
      }
    }
  }
  return excluded;
}

/** Computes a moving instance's own bounding box in its root frame, excluding mounted children and helpers. */
export function computeInstanceLocalBox(scene: RenderScene, instanceId: string): Box3 {
  const box = new Box3();
  const root = scene.instance(instanceId);
  if (root === undefined) return box;

  root.updateWorldMatrix(true, true);
  _invRoot.copy(root.matrixWorld).invert();

  const otherRoots = new Set<Object3D>();
  for (const id of scene.placements.keys()) {
    if (id === instanceId) continue;
    const other = scene.instance(id);
    if (other !== undefined) otherRoots.add(other);
  }

  const visit = (object: Object3D): void => {
    if (object !== root && otherRoots.has(object)) return;
    if (object.userData.isControlHitArea === true || object.userData.isLedHalo === true) return;
    if (object instanceof Mesh && object.geometry !== undefined) {
      if (object.geometry.boundingBox === null) object.geometry.computeBoundingBox();
      const geomBox = object.geometry.boundingBox;
      if (geomBox !== null && !geomBox.isEmpty()) {
        _relMatrix.multiplyMatrices(_invRoot, object.matrixWorld);
        const { min, max } = geomBox;
        for (let ix = 0; ix < 2; ix += 1) {
          const x = ix === 0 ? min.x : max.x;
          for (let iy = 0; iy < 2; iy += 1) {
            const y = iy === 0 ? min.y : max.y;
            for (let iz = 0; iz < 2; iz += 1) {
              const z = iz === 0 ? min.z : max.z;
              box.expandByPoint(_corner.set(x, y, z).applyMatrix4(_relMatrix));
            }
          }
        }
      }
    }
    for (const child of object.children) visit(child);
  };

  visit(root);
  return box;
}

/** Builds a pre-filtered target mesh index once per drag, excluding `movingId` and mounted descendants. */
export function buildSurfaceSnapTargets(
  scene: RenderScene,
  movingId: string,
): SurfaceSnapTargetIndex {
  const excluded = collectExcludedInstances(scene, movingId);
  scene.root.updateWorldMatrix(true, true);

  const rootToInstance = new Map<Object3D, string>();
  for (const id of scene.placements.keys()) {
    const root = scene.instance(id);
    if (root !== undefined) rootToInstance.set(root, id);
  }

  const entries: SnapTargetEntry[] = [];
  const visit = (object: Object3D, activeInstanceId: string | undefined): void => {
    const ownId = rootToInstance.get(object);
    if (ownId !== undefined) {
      if (excluded.has(ownId)) return;
      activeInstanceId = ownId;
    }
    if (object.userData.isControlHitArea === true || object.userData.isLedHalo === true) return;

    if (activeInstanceId !== undefined && object instanceof Mesh && object.geometry !== undefined) {
      if (object.geometry.boundingBox === null) object.geometry.computeBoundingBox();
      const localBox = object.geometry.boundingBox;
      if (localBox !== null && !localBox.isEmpty()) {
        const index = object.geometry.index;
        const pos = object.geometry.attributes.position;
        const vertexCount = index !== null ? index.count : (pos?.count ?? 0);
        const pickedBody = scene.pickBody(object);
        const targetBodyId =
          pickedBody !== undefined && pickedBody.instanceId === activeInstanceId
            ? pickedBody.bodyId
            : undefined;
        entries.push({
          mesh: object,
          targetInstanceId: activeInstanceId,
          targetBodyId,
          localBox,
          worldBox: localBox.clone().applyMatrix4(object.matrixWorld),
          matrixWorld: object.matrixWorld.clone(),
          invMatrixWorld: object.matrixWorld.clone().invert(),
          triangleCount: vertexCount / 3,
        });
      }
    }

    for (const child of object.children) visit(child, activeInstanceId);
  };

  visit(scene.root, undefined);
  return { entries };
}

function intersectLocalBox(ray: Ray, box: Box3): boolean {
  let tEnter = -Infinity;
  let tExit = Infinity;
  let enterAxis = 0;
  let enterSign = 1;
  let exitAxis = 0;
  let exitSign = 1;

  for (let axis = 0; axis < 3; axis += 1) {
    const origin = axis === 0 ? ray.origin.x : axis === 1 ? ray.origin.y : ray.origin.z;
    const dir = axis === 0 ? ray.direction.x : axis === 1 ? ray.direction.y : ray.direction.z;
    const min = axis === 0 ? box.min.x : axis === 1 ? box.min.y : box.min.z;
    const max = axis === 0 ? box.max.x : axis === 1 ? box.max.y : box.max.z;

    if (Math.abs(dir) <= 1e-8) {
      if (origin < min || origin > max) return false;
      continue;
    }

    let t1 = (min - origin) / dir;
    let t2 = (max - origin) / dir;
    let s1 = -1;
    let s2 = 1;
    if (t1 > t2) {
      const tmpT = t1;
      t1 = t2;
      t2 = tmpT;
      s1 = 1;
      s2 = -1;
    }
    if (t1 > tEnter) {
      tEnter = t1;
      enterAxis = axis;
      enterSign = s1;
    }
    if (t2 < tExit) {
      tExit = t2;
      exitAxis = axis;
      exitSign = s2;
    }
    if (tEnter > tExit) return false;
  }

  if (tExit < 0) return false;
  const hitT = tEnter >= 0 ? tEnter : tExit;
  const axis = tEnter >= 0 ? enterAxis : exitAxis;
  const sign = tEnter >= 0 ? enterSign : -exitSign;

  ray.at(hitT, _localHit);
  _localNormal.set(axis === 0 ? sign : 0, axis === 1 ? sign : 0, axis === 2 ? sign : 0);
  return true;
}

/** Finds the nearest surface hit using a pre-filtered target index, falling back to the horizontal floor plane. */
export function findSurfaceSnapHitFromIndex(
  targetIndex: SurfaceSnapTargetIndex,
  raycaster: Raycaster,
  floorY: number,
): SurfaceSnapHit | undefined {
  let bestDistSq = Infinity;
  let bestHit: SurfaceSnapHit | undefined;
  const rayOrigin = raycaster.ray.origin;

  for (const entry of targetIndex.entries) {
    if (raycaster.ray.intersectBox(entry.worldBox, _boxHit) === null) continue;
    if (
      !entry.worldBox.containsPoint(rayOrigin) &&
      rayOrigin.distanceToSquared(_boxHit) >= bestDistSq
    ) {
      continue;
    }

    if (entry.triangleCount <= HIGH_POLY_TRIANGLE_THRESHOLD) {
      const hits = raycaster.intersectObject(entry.mesh, false);
      const hit = hits[0];
      if (hit === undefined || hit.face === null || hit.face === undefined) continue;
      const distSq = hit.distance * hit.distance;
      if (distSq >= bestDistSq) continue;
      _rayNormal.copy(hit.face.normal).transformDirection(entry.matrixWorld).normalize();
      if (_rayNormal.dot(raycaster.ray.direction) > 0) _rayNormal.negate();
      bestDistSq = distSq;
      bestHit = {
        targetInstanceId: entry.targetInstanceId,
        targetBodyId: entry.targetBodyId,
        pointWorld: hit.point.clone(),
        normalWorld: _rayNormal.clone(),
        isFloor: false,
      };
      continue;
    }

    _localRay.copy(raycaster.ray).applyMatrix4(entry.invMatrixWorld);
    if (!intersectLocalBox(_localRay, entry.localBox)) continue;
    _worldHit.copy(_localHit).applyMatrix4(entry.matrixWorld);
    const distSq = rayOrigin.distanceToSquared(_worldHit);
    if (distSq >= bestDistSq) continue;
    _rayNormal.copy(_localNormal).transformDirection(entry.matrixWorld).normalize();
    if (_rayNormal.dot(raycaster.ray.direction) > 0) _rayNormal.negate();
    bestDistSq = distSq;
    bestHit = {
      targetInstanceId: entry.targetInstanceId,
      targetBodyId: entry.targetBodyId,
      pointWorld: _worldHit.clone(),
      normalWorld: _rayNormal.clone(),
      isFloor: false,
    };
  }

  if (bestHit !== undefined) return bestHit;

  if (Math.abs(raycaster.ray.direction.y) <= 1e-6) return undefined;
  _floorPlane.set(WORLD_UP, -floorY);
  const floorPoint = new Vector3();
  if (raycaster.ray.intersectPlane(_floorPlane, floorPoint) === null) return undefined;

  return {
    targetInstanceId: undefined,
    targetBodyId: undefined,
    pointWorld: floorPoint,
    normalWorld: WORLD_UP.clone(),
    isFloor: true,
  };
}

/** Finds the nearest surface hit (excluding `movingId` and descendants) or falls back to the horizontal floor plane. */
export function findSurfaceSnapHit(
  scene: RenderScene,
  raycaster: Raycaster,
  movingId: string,
  floorY: number,
): SurfaceSnapHit | undefined {
  return findSurfaceSnapHitFromIndex(buildSurfaceSnapTargets(scene, movingId), raycaster, floorY);
}

function minBoxProjection(box: Box3, localDir: Vector3): number {
  if (box.isEmpty()) return 0;
  return (
    (localDir.x >= 0 ? box.min.x : box.max.x) * localDir.x +
    (localDir.y >= 0 ? box.min.y : box.max.y) * localDir.y +
    (localDir.z >= 0 ? box.min.z : box.max.z) * localDir.z
  );
}

/** Computes a flush, non-penetrating world pose and optional auto-mount target for a surface snap hit. */
export function computeSnappedPose(options: {
  readonly scene: RenderScene;
  readonly movingId: string;
  readonly localBox: Box3;
  readonly startWorldPosition: Vector3;
  readonly startWorldQuaternion: Quaternion;
  readonly hit: SurfaceSnapHit;
  readonly alignNormal: boolean;
  readonly constrainAxis?: 'X' | 'Y' | 'Z';
}): SurfaceSnapPoseResult {
  const {
    scene,
    movingId,
    localBox,
    startWorldPosition,
    startWorldQuaternion,
    hit,
    alignNormal,
    constrainAxis,
  } = options;

  let worldQuaternion = startWorldQuaternion.clone();
  if (alignNormal && constrainAxis === undefined) {
    _startUp.copy(LOCAL_UP).applyQuaternion(startWorldQuaternion).normalize();
    const dot = _startUp.dot(hit.normalWorld);
    if (dot < -1 + 1e-6) {
      _fallbackAxis.copy(LOCAL_RIGHT).applyQuaternion(startWorldQuaternion).normalize();
      _alignQuat.setFromAxisAngle(_fallbackAxis, Math.PI);
      worldQuaternion = _alignQuat.clone().multiply(startWorldQuaternion).normalize();
    } else if (dot < 1 - 1e-6) {
      _alignQuat.setFromUnitVectors(_startUp, hit.normalWorld);
      worldQuaternion = _alignQuat.clone().multiply(startWorldQuaternion).normalize();
    }
  }

  let worldPosition: Vector3;
  if (constrainAxis === undefined) {
    _localDir.copy(hit.normalWorld).applyQuaternion(worldQuaternion.clone().invert()).normalize();
    const minProj = minBoxProjection(localBox, _localDir);
    worldPosition = hit.pointWorld.clone().addScaledVector(hit.normalWorld, -minProj);
  } else {
    _axisDir.set(
      constrainAxis === 'X' ? 1 : 0,
      constrainAxis === 'Y' ? 1 : 0,
      constrainAxis === 'Z' ? 1 : 0,
    );
    _delta.subVectors(hit.pointWorld, startWorldPosition);
    let t = _delta.dot(_axisDir);
    const axisDot = hit.normalWorld.dot(_axisDir);
    if (Math.abs(axisDot) > 0.7) {
      _axisNormal.copy(_axisDir).multiplyScalar(axisDot >= 0 ? 1 : -1);
      _localDir.copy(_axisNormal).applyQuaternion(worldQuaternion.clone().invert()).normalize();
      const minProj = minBoxProjection(localBox, _localDir);
      t -= minProj * _axisNormal.dot(_axisDir);
    }
    worldPosition = startWorldPosition.clone().addScaledVector(_axisDir, t);
  }

  const autoMount = canAutoMountInstance(scene.placements.get(movingId));
  const mountParent: Scene3DMount['parent'] | undefined =
    autoMount && hit.targetInstanceId !== undefined
      ? {
          instance: hit.targetInstanceId,
          ...(hit.targetBodyId === undefined ? {} : { body: hit.targetBodyId }),
        }
      : undefined;

  const worldMatrix = new Matrix4().compose(worldPosition, worldQuaternion, UNIT_SCALE);
  return {
    hit,
    worldMatrix,
    worldPosition,
    worldQuaternion,
    autoMount,
    mountParent,
  };
}
