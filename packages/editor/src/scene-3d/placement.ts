import { Matrix4, Quaternion, Vector3, type Ray } from 'three';
import type { Scene3DMount, Scene3DPose } from '@mica-js/document/scene-3d';
import { poseInFrame } from './editing';
import type { RenderScene } from './render-scene';

export type PlacementKind = 'snap' | 'free';

const UP_TO_SURFACE_NORMAL = new Matrix4().makeRotationX(Math.PI / 2);
const UNIT_SCALE = new Vector3(1, 1, 1);

export function findPlacement(
  scene: RenderScene,
  ray: Ray,
  parent: Scene3DMount['parent'] | undefined,
  free: boolean,
  floorY = 0,
): { kind: PlacementKind; worldPose: Scene3DPose; pose: Scene3DPose } | undefined {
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
  };
}
