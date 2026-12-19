import { Matrix4, Quaternion, Vector3, type Box3, type Ray, type Raycaster } from 'three';
import type { Scene3DMount, Scene3DPose } from '@mica-js/document/scene-3d';
import { poseInFrame } from './editing';
import type { RenderScene } from './render-scene';
import {
  buildSurfaceSnapTargets,
  computeInstanceLocalBox,
  computeSnappedPose,
  findSurfaceSnapHitFromIndex,
  type SurfaceSnapTargetIndex,
} from './surface-snap';

export type PlacementKind = 'snap' | 'free';

export interface PlacementPreview {
  readonly kind: PlacementKind;
  readonly targetInstanceId: string | undefined;
  readonly targetBodyId: string | undefined;
  readonly autoMount: boolean;
  readonly isFloor: boolean;
}

export interface PlacementResult extends PlacementPreview {
  readonly worldPose: Scene3DPose;
  readonly pose: Scene3DPose;
  readonly parent: Scene3DMount['parent'] | undefined;
}

export interface PlacementSnapContext {
  readonly targets: SurfaceSnapTargetIndex;
  readonly localBox: Box3;
}

const UP_TO_SURFACE_NORMAL = new Matrix4().makeRotationX(Math.PI / 2);
const UNIT_SCALE = new Vector3(1, 1, 1);
const PLACEMENT_ORIGIN = new Vector3();
const PLACEMENT_ORIENTATION = new Quaternion();

export function findPlacement(
  scene: RenderScene,
  ray: Ray,
  parent: Scene3DMount['parent'] | undefined,
  free: boolean,
  floorY = 0,
): PlacementResult | undefined {
  const frame = parent === undefined ? scene.root : scene.frame(parent.instance, parent.body);
  if (frame === undefined) return;
  frame.updateWorldMatrix(true, false);
  const worldFrame = frame.matrixWorld;
  let snap: { distance: number; world: Matrix4 } | undefined;

  if (parent !== undefined && !free) {
    for (const surface of scene.placements.get(parent.instance)?.snapSurfaces ?? []) {
      if (surface.body !== parent.body) continue;
      const surfaceFrame = worldFrame
        .clone()
        .multiply(
          new Matrix4().compose(
            new Vector3(...surface.pose.positionMm),
            new Quaternion(...surface.pose.orientation),
            UNIT_SCALE,
          ),
        );
      const localRay = ray.clone().applyMatrix4(surfaceFrame.clone().invert());
      if (localRay.direction.z >= -1e-8) continue;
      const distance = -localRay.origin.z / localRay.direction.z;
      if (distance < 0) continue;
      const point = localRay.at(distance, new Vector3());
      const [width, height] = surface.sizeMm;
      if (Math.abs(point.x) > width / 2 || Math.abs(point.y) > height / 2) continue;
      const worldPoint = point.applyMatrix4(surfaceFrame);
      const worldDistance = worldPoint.distanceToSquared(ray.origin);
      if (snap === undefined || worldDistance < snap.distance) {
        snap = {
          distance: worldDistance,
          world: surfaceFrame.multiply(UP_TO_SURFACE_NORMAL).setPosition(worldPoint),
        };
      }
    }
  }

  if (snap !== undefined) {
    return {
      kind: 'snap',
      worldPose: poseInFrame(snap.world),
      pose: poseInFrame(snap.world, worldFrame),
      parent,
      targetInstanceId: parent?.instance,
      targetBodyId: parent?.body,
      autoMount: false,
      isFloor: false,
    };
  }

  const targetY = parent === undefined ? floorY : 0;
  const localRay = ray.clone().applyMatrix4(worldFrame.clone().invert());
  if (Math.abs(localRay.direction.y) < 1e-8) return;
  const distance = (targetY - localRay.origin.y) / localRay.direction.y;
  if (distance < 0) return;
  const point = localRay.at(distance, new Vector3());
  point.y = targetY;
  return {
    kind: 'free',
    worldPose: poseInFrame(worldFrame.clone().setPosition(point.clone().applyMatrix4(worldFrame))),
    pose: { positionMm: point.toArray(), orientation: [0, 0, 0, 1] },
    parent,
    targetInstanceId: parent?.instance,
    targetBodyId: parent?.body,
    autoMount: false,
    isFloor: parent === undefined,
  };
}

/** Builds the surface snap index and moving bounds used while previewing a world placement. */
export function preparePlacementSnap(
  scene: RenderScene,
  ghost: RenderScene,
  anchorId: string,
): PlacementSnapContext {
  return {
    targets: buildSurfaceSnapTargets(scene, anchorId),
    localBox: computeInstanceLocalBox(ghost, anchorId),
  };
}

/**
 * Resolves a world placement against scene surfaces and the floor, mounting fixed-base instances
 * onto the hit device. The preview scene supplies the not-yet-placed instance's placement metadata.
 */
export function findSnapPlacement(
  scene: RenderScene,
  ghost: RenderScene,
  anchorId: string,
  context: PlacementSnapContext,
  raycaster: Raycaster,
  floorY = 0,
): PlacementResult | undefined {
  const hit = findSurfaceSnapHitFromIndex(context.targets, raycaster, floorY);
  if (hit === undefined) return undefined;
  const snapped = computeSnappedPose({
    scene: ghost,
    movingId: anchorId,
    localBox: context.localBox,
    startWorldPosition: PLACEMENT_ORIGIN,
    startWorldQuaternion: PLACEMENT_ORIENTATION,
    hit,
    alignNormal: true,
  });
  const worldPose = poseInFrame(snapped.worldMatrix);
  const parent = snapped.mountParent;
  let pose = worldPose;
  if (parent !== undefined) {
    const frame = scene.frame(parent.instance, parent.body);
    if (frame !== undefined) {
      frame.updateWorldMatrix(true, false);
      pose = poseInFrame(snapped.worldMatrix, frame.matrixWorld);
    }
  }
  return {
    kind: hit.isFloor ? 'free' : 'snap',
    worldPose,
    pose,
    parent,
    targetInstanceId: hit.targetInstanceId,
    targetBodyId: hit.targetBodyId,
    autoMount: parent !== undefined,
    isFloor: hit.isFloor,
  };
}
