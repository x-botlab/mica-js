import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import type { Scene3DDocument, Scene3DMount, Scene3DPose } from '@mica-js/document/scene-3d';
import { IDENTITY_POSE, type RenderScene } from './render-scene';

export function getPose(document: Scene3DDocument, id: string): Scene3DPose {
  return (
    document.mounts.find(({ child }) => child === id)?.localPose ??
    document.instances.find((instance) => instance.id === id)?.pose ??
    IDENTITY_POSE
  );
}

export function withPose(
  document: Scene3DDocument,
  id: string,
  pose: Scene3DPose,
): Scene3DDocument {
  return document.mounts.some(({ child }) => child === id)
    ? {
        ...document,
        mounts: document.mounts.map((mount) =>
          mount.child === id ? { ...mount, localPose: pose } : mount,
        ),
      }
    : {
        ...document,
        instances: document.instances.map((instance) =>
          instance.id === id ? { ...instance, pose } : instance,
        ),
      };
}

export function relativePose(
  scene: RenderScene,
  id: string,
  parent?: Scene3DMount['parent'],
): Scene3DPose {
  const instance = scene.instance(id);
  if (instance === undefined) throw new Error(`找不到器件 ${id}`);
  instance.updateWorldMatrix(true, false);
  const frame = parent === undefined ? undefined : scene.frame(parent.instance, parent.body);
  if (parent !== undefined && frame === undefined)
    throw new Error(`找不到坐标系 ${parent.instance}`);
  frame?.updateWorldMatrix(true, false);
  return poseInFrame(instance.matrixWorld, frame?.matrixWorld);
}

export function poseInFrame(world: Matrix4, frame?: Matrix4): Scene3DPose {
  const matrix = frame === undefined ? world : frame.clone().invert().multiply(world);
  const position = new Vector3();
  const orientation = new Quaternion();
  matrix.decompose(position, orientation, new Vector3());
  return { positionMm: position.toArray(), orientation: orientation.normalize().toArray() };
}

export function changeMount(
  document: Scene3DDocument,
  id: string,
  pose: Scene3DPose,
  parent?: Scene3DMount['parent'],
): Scene3DDocument {
  const mounts = document.mounts.filter(({ child }) => child !== id);
  if (parent === undefined) return withPose({ ...document, mounts }, id, pose);
  return {
    ...document,
    mounts: [...mounts, { child: id, parent, localPose: pose }],
    instances: document.instances.map((instance) =>
      instance.id === id
        ? {
            id,
            device: instance.device,
            ...(instance.name === undefined ? {} : { name: instance.name }),
            ...(instance.properties === undefined ? {} : { properties: instance.properties }),
          }
        : instance,
    ),
  };
}

export const AXES = ['X', 'Y', 'Z'] as const;
const DEG = 180 / Math.PI;

export function rotationDegrees(pose: Scene3DPose): [number, number, number] {
  const { x, y, z } = new Euler().setFromQuaternion(new Quaternion(...pose.orientation), 'XYZ');
  return [x * DEG, y * DEG, z * DEG];
}

export function fromRotationDegrees(
  rotation: readonly [number, number, number],
): Scene3DPose['orientation'] {
  return new Quaternion()
    .setFromEuler(new Euler(rotation[0] / DEG, rotation[1] / DEG, rotation[2] / DEG, 'XYZ'))
    .toArray();
}
