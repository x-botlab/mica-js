import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import {
  uniqueSceneName,
  type Scene3DConnection,
  type Scene3DDocument,
  type Scene3DEditorState,
  type Scene3DInstance,
  type Scene3DMount,
  type Scene3DPose,
} from '@mica-js/document/scene-3d';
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

export interface Scene3DClipboardData {
  readonly rootIds: readonly string[];
  readonly instances: readonly Scene3DInstance[];
  readonly mounts: readonly Scene3DMount[];
  readonly connections: readonly Scene3DConnection[];
  readonly worldPoses: Readonly<Record<string, Scene3DPose>>;
}

function poseMatrix(pose: Scene3DPose): Matrix4 {
  return new Matrix4().compose(
    new Vector3(...pose.positionMm),
    new Quaternion(...pose.orientation),
    new Vector3(1, 1, 1),
  );
}

function worldMatrixOf(document: Scene3DDocument, id: string, scene?: RenderScene): Matrix4 {
  const object = scene?.instance(id);
  if (object !== undefined) {
    object.updateWorldMatrix(true, false);
    return object.matrixWorld.clone();
  }
  const visited = new Set<string>();
  const chain: Matrix4[] = [];
  let cursor: string | undefined = id;
  while (cursor !== undefined && !visited.has(cursor)) {
    visited.add(cursor);
    chain.push(poseMatrix(getPose(document, cursor)));
    cursor = document.mounts.find(({ child }) => child === cursor)?.parent.instance;
  }
  const world = new Matrix4();
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    world.multiply(chain[i]!);
  }
  return world;
}

function parentFrameMatrix(
  document: Scene3DDocument,
  parent: Scene3DMount['parent'] | undefined,
  scene?: RenderScene,
): Matrix4 | undefined {
  if (parent === undefined) return undefined;
  const frame = scene?.frame(parent.instance, parent.body);
  if (frame !== undefined) {
    frame.updateWorldMatrix(true, false);
    return frame.matrixWorld.clone();
  }
  return worldMatrixOf(document, parent.instance);
}

function shiftPoseXZ(pose: Scene3DPose, dx: number, dz: number): Scene3DPose {
  return {
    positionMm: [pose.positionMm[0] + dx, pose.positionMm[1], pose.positionMm[2] + dz],
    orientation: [...pose.orientation],
  };
}

/** Collects `ids` together with all transitive descendant instances mounted beneath them. */
export function collectSubtreeIds(document: Scene3DDocument, ids: readonly string[]): Set<string> {
  const valid = new Set(document.instances.map((inst) => inst.id));
  const result = new Set<string>();
  const queue: string[] = [];
  for (const id of ids) {
    if (valid.has(id) && !result.has(id)) {
      result.add(id);
      queue.push(id);
    }
  }
  while (queue.length > 0) {
    const parentId = queue.shift()!;
    for (const mount of document.mounts) {
      if (
        mount.parent.instance === parentId &&
        valid.has(mount.child) &&
        !result.has(mount.child)
      ) {
        result.add(mount.child);
        queue.push(mount.child);
      }
    }
  }
  return result;
}

/** Returns selected instance IDs that have no selected ancestor in `document.mounts`. */
export function topSelectedIds(document: Scene3DDocument, ids: readonly string[]): string[] {
  const valid = new Set(document.instances.map((inst) => inst.id));
  const selected = new Set(ids.filter((id) => valid.has(id)));
  const parentOf = new Map(document.mounts.map((m) => [m.child, m.parent.instance]));
  const tops: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (!selected.has(id) || seen.has(id)) continue;
    let cursor = parentOf.get(id);
    let ancestorSelected = false;
    const walked = new Set<string>([id]);
    while (cursor !== undefined && !walked.has(cursor)) {
      if (selected.has(cursor)) {
        ancestorSelected = true;
        break;
      }
      walked.add(cursor);
      cursor = parentOf.get(cursor);
    }
    if (!ancestorSelected) {
      seen.add(id);
      tops.push(id);
    }
  }
  return tops;
}

/** Captures a subtree snapshot of selected instances, internal mounts, and internal wires. */
export function copySubtree(
  document: Scene3DDocument,
  ids: readonly string[],
  scene?: RenderScene,
): Scene3DClipboardData | undefined {
  const rootIds = topSelectedIds(document, ids);
  if (rootIds.length === 0) return undefined;
  const subtree = collectSubtreeIds(document, rootIds);
  const instances: Scene3DInstance[] = [];
  for (const inst of document.instances) {
    if (!subtree.has(inst.id)) continue;
    instances.push({
      id: inst.id,
      device: inst.device,
      ...(inst.name === undefined ? {} : { name: inst.name }),
      ...(inst.pose === undefined ? {} : { pose: structuredClone(inst.pose) }),
      ...(inst.properties === undefined ? {} : { properties: structuredClone(inst.properties) }),
      ...(inst.viewLayout === undefined ? {} : { viewLayout: structuredClone(inst.viewLayout) }),
    });
  }
  const mounts = document.mounts
    .filter(({ child }) => subtree.has(child))
    .map((m) => ({
      child: m.child,
      parent: { ...m.parent },
      localPose: {
        positionMm: [...m.localPose.positionMm],
        orientation: [...m.localPose.orientation],
      } satisfies Scene3DPose,
    }));
  const connections = document.connections
    .filter(({ from, to }) => subtree.has(from.instance) && subtree.has(to.instance))
    .map((c) => structuredClone(c));
  const worldPoses: Record<string, Scene3DPose> = {};
  for (const rootId of rootIds) {
    worldPoses[rootId] = poseInFrame(worldMatrixOf(document, rootId, scene));
  }
  return { rootIds, instances, mounts, connections, worldPoses };
}

/** Materializes copied subtree instances into `document` with fresh UUIDs and shifted root poses. */
export function pasteSubtree(
  document: Scene3DDocument,
  clipboard: Scene3DClipboardData,
  options?: {
    readonly offsetMm?: readonly [number, number];
    readonly newId?: () => string;
  },
): {
  readonly document: Scene3DDocument;
  readonly pastedRootIds: readonly string[];
  readonly pastedIds: readonly string[];
} {
  const [dx, dz] = options?.offsetMm ?? [20, 20];
  const newId = options?.newId ?? (() => crypto.randomUUID());
  const existingIds = new Set(document.instances.map((i) => i.id));
  const takenNames = new Set<string>();
  for (const inst of document.instances) {
    if (inst.name !== undefined) takenNames.add(inst.name);
  }
  const idMap = new Map<string, string>();
  for (const inst of clipboard.instances) {
    idMap.set(inst.id, newId());
  }
  const mountByChild = new Map(clipboard.mounts.map((m) => [m.child, m]));
  const pastedMounts: Scene3DMount[] = [];
  const pastedInstances: Scene3DInstance[] = [];

  for (const inst of clipboard.instances) {
    const clonedId = idMap.get(inst.id)!;
    let nextName: string | undefined;
    if (inst.name !== undefined) {
      nextName = uniqueSceneName(takenNames, inst.name);
      takenNames.add(nextName);
    }
    const origMount = mountByChild.get(inst.id);
    let rootPose: Scene3DPose | undefined;
    if (origMount !== undefined) {
      const internalParentId = idMap.get(origMount.parent.instance);
      if (internalParentId !== undefined) {
        pastedMounts.push({
          child: clonedId,
          parent: {
            instance: internalParentId,
            ...(origMount.parent.body === undefined ? {} : { body: origMount.parent.body }),
          },
          localPose: structuredClone(origMount.localPose),
        });
      } else if (existingIds.has(origMount.parent.instance)) {
        pastedMounts.push({
          child: clonedId,
          parent: { ...origMount.parent },
          localPose: shiftPoseXZ(origMount.localPose, dx, dz),
        });
      } else {
        rootPose = shiftPoseXZ(clipboard.worldPoses[inst.id] ?? inst.pose ?? IDENTITY_POSE, dx, dz);
      }
    } else {
      rootPose = shiftPoseXZ(inst.pose ?? clipboard.worldPoses[inst.id] ?? IDENTITY_POSE, dx, dz);
    }
    pastedInstances.push({
      id: clonedId,
      device: inst.device,
      ...(nextName === undefined ? {} : { name: nextName }),
      ...(rootPose === undefined ? {} : { pose: rootPose }),
      ...(inst.properties === undefined ? {} : { properties: structuredClone(inst.properties) }),
      ...(inst.viewLayout === undefined ? {} : { viewLayout: structuredClone(inst.viewLayout) }),
    });
  }

  const pastedConnections: Scene3DConnection[] = clipboard.connections.map((conn) => ({
    ...structuredClone(conn),
    id: newId(),
    from: { ...conn.from, instance: idMap.get(conn.from.instance)! },
    to: { ...conn.to, instance: idMap.get(conn.to.instance)! },
  }));

  const pastedRootIds = clipboard.rootIds
    .map((id) => idMap.get(id))
    .filter((id): id is string => id !== undefined);
  const pastedIds = pastedInstances.map((i) => i.id);

  return {
    document: {
      ...document,
      instances: [...document.instances, ...pastedInstances],
      mounts: [...document.mounts, ...pastedMounts],
      connections: [...document.connections, ...pastedConnections],
    },
    pastedRootIds,
    pastedIds,
  };
}

/** Removes a single property override on `instanceId` so it falls back to manifest defaults. */
export function removeInstanceProperty(
  document: Scene3DDocument,
  instanceId: string,
  name: string,
): Scene3DDocument {
  const index = document.instances.findIndex(({ id }) => id === instanceId);
  if (index < 0) throw new Error(`找不到器件 ${instanceId}`);
  const instance = document.instances[index]!;
  if (instance.properties === undefined || !Object.hasOwn(instance.properties, name)) {
    return document;
  }
  const restProps = { ...instance.properties };
  delete restProps[name];
  const hasAny = Object.keys(restProps).length > 0;
  const nextInstance: Scene3DInstance = hasAny
    ? { ...instance, properties: restProps }
    : (() => {
        const clone = { ...instance };
        delete clone.properties;
        return clone;
      })();
  return {
    ...document,
    instances: document.instances.map((item, i) => (i === index ? nextInstance : item)),
  };
}

/** Rotates all top-level selected instances around their shared horizontal (XZ) centroid around Y. */
export function rotateInstancesY(
  document: Scene3DDocument,
  ids: readonly string[],
  deltaDeg: number,
  scene?: RenderScene,
): Scene3DDocument {
  const roots = topSelectedIds(document, ids);
  if (roots.length === 0 || deltaDeg === 0) return document;
  const worldById = new Map<string, Matrix4>();
  const pos = new Vector3();
  let sumX = 0;
  let sumZ = 0;
  for (const id of roots) {
    const world = worldMatrixOf(document, id, scene);
    worldById.set(id, world);
    pos.setFromMatrixPosition(world);
    sumX += pos.x;
    sumZ += pos.z;
  }
  const cx = sumX / roots.length;
  const cz = sumZ / roots.length;
  const rot = new Matrix4()
    .makeTranslation(cx, 0, cz)
    .multiply(new Matrix4().makeRotationY((deltaDeg * Math.PI) / 180))
    .multiply(new Matrix4().makeTranslation(-cx, 0, -cz));

  let nextDoc = document;
  for (const id of roots) {
    const nextWorld = rot.clone().multiply(worldById.get(id)!);
    const mount = nextDoc.mounts.find(({ child }) => child === id);
    const frame = parentFrameMatrix(nextDoc, mount?.parent, scene);
    nextDoc = withPose(nextDoc, id, poseInFrame(nextWorld, frame));
  }
  return nextDoc;
}

/** Deletes all `ids` in one atomic document update, detaching surviving children to world poses. */
export function removeInstances(
  document: Scene3DDocument,
  ids: readonly string[],
  scene?: RenderScene,
): Scene3DDocument {
  const targets = new Set(ids);
  if (targets.size === 0) return document;
  let candidate = document;
  for (const { child, parent } of document.mounts) {
    if (!targets.has(child) && targets.has(parent.instance)) {
      const worldPose =
        scene !== undefined
          ? relativePose(scene, child)
          : poseInFrame(worldMatrixOf(document, child));
      candidate = changeMount(candidate, child, worldPose);
    }
  }
  let nextEditor: Scene3DEditorState | undefined = candidate.editor;
  if (nextEditor !== undefined) {
    const screens = nextEditor.screens?.filter(({ instance }) => !targets.has(instance));
    const nextScreens = screens !== undefined && screens.length > 0 ? screens : undefined;
    let nextCameraPreview = nextEditor.cameraPreview;
    if (nextCameraPreview?.camera !== undefined && targets.has(nextCameraPreview.camera.instance)) {
      const restPreview = { ...nextCameraPreview };
      delete restPreview.camera;
      nextCameraPreview = restPreview;
    }
    nextEditor =
      nextEditor.camera === undefined &&
      nextScreens === undefined &&
      nextCameraPreview === undefined &&
      nextEditor.debugLayers === undefined
        ? undefined
        : {
            ...(nextEditor.camera === undefined ? {} : { camera: nextEditor.camera }),
            ...(nextScreens === undefined ? {} : { screens: nextScreens }),
            ...(nextCameraPreview === undefined ? {} : { cameraPreview: nextCameraPreview }),
            ...(nextEditor.debugLayers === undefined
              ? {}
              : { debugLayers: nextEditor.debugLayers }),
          };
  }
  const nextDocument: Scene3DDocument = {
    ...candidate,
    instances: candidate.instances.filter((instance) => !targets.has(instance.id)),
    mounts: candidate.mounts.filter(({ child }) => !targets.has(child)),
    connections: candidate.connections.filter(
      ({ from, to }) => !targets.has(from.instance) && !targets.has(to.instance),
    ),
  };
  if (nextEditor === undefined) {
    const rest = { ...nextDocument };
    delete rest.editor;
    return rest;
  }
  return { ...nextDocument, editor: nextEditor };
}
