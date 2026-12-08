import {
  Box3,
  BufferGeometry,
  Float32BufferAttribute,
  Group,
  LoadingManager,
  Material,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Object3D,
  Quaternion,
  Texture,
  Vector3,
} from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import type { Scene3DPose } from '@mica-js/document/scene-3d';
import type {
  PhysicsWorldPoseFrame,
  View3DGlb,
  View3DMesh,
  View3DNode,
  View3DNodeHandle,
  View3DPlacement,
  View3DRenderScene,
} from '@mica-js/sdk/view3d';

const UNIT_SCALE = new Vector3(1, 1, 1);

export const IDENTITY_POSE: Scene3DPose = {
  positionMm: [0, 0, 0],
  orientation: [0, 0, 0, 1],
};

export function applyPose(object: Object3D, pose: Scene3DPose = IDENTITY_POSE): void {
  object.position.set(...pose.positionMm);
  object.quaternion.set(...pose.orientation);
}

export function readPose(object: Object3D): Scene3DPose {
  return { positionMm: object.position.toArray(), orientation: object.quaternion.toArray() };
}

interface InstanceFrame {
  readonly root: Group;
  readonly bodies: Map<string, Group>;
  readonly nodes: { readonly body: string | undefined; readonly node: Group }[];
  readonly contacts: Map<string, Group>;
}

export class RenderScene implements View3DRenderScene {
  readonly root = new Group();
  readonly placements = new Map<string, View3DPlacement>();
  readonly #frames = new Map<string, InstanceFrame>();
  #previewedBody: { readonly group: Group; readonly rest: Scene3DPose } | undefined;

  constructor(private readonly invalidate: () => void) {}

  instance(id: string): Group | undefined {
    return this.#frames.get(id)?.root;
  }

  frame(id: string, body?: string): Group | undefined {
    return body === undefined ? this.instance(id) : this.#frames.get(id)?.bodies.get(body);
  }

  /** World-space frame of a registered contact, including its connector pose when present. */
  contact(id: string, contactId: string): Group | undefined {
    return this.#frames.get(id)?.contacts.get(contactId);
  }

  /** World-space bounding box of an instance's own meshes, excluding any mounted child instances. */
  instanceBoundingBox(id: string, target = new Box3()): Box3 {
    target.makeEmpty();
    for (const box of this.instancePartBoxes(id)) target.union(box);
    return target;
  }

  /** Tight world-space bounding boxes for each own mesh of an instance, excluding mounted children. */
  instancePartBoxes(id: string): Box3[] {
    const boxes: Box3[] = [];
    const frame = this.#frames.get(id);
    if (frame === undefined) return boxes;
    frame.root.updateWorldMatrix(true, true);
    const otherRoots = new Set<Object3D>();
    for (const [otherId, other] of this.#frames) {
      if (otherId !== id) otherRoots.add(other.root);
    }
    const visit = (object: Object3D): void => {
      if (object !== frame.root && otherRoots.has(object)) return;
      if (object instanceof Mesh && object.geometry !== undefined) {
        if (object.geometry.boundingBox === null) object.geometry.computeBoundingBox();
        if (object.geometry.boundingBox !== null && !object.geometry.boundingBox.isEmpty()) {
          const box = object.geometry.boundingBox.clone().applyMatrix4(object.matrixWorld);
          if (!box.isEmpty()) boxes.push(box);
        }
      }
      for (const child of object.children) visit(child);
    };
    visit(frame.root);
    return boxes;
  }

  previewHinge(instance: string, jointId: string, radians: number): void {
    const placement = this.placements.get(instance);
    const joint = placement?.joints.find(({ id }) => id === jointId);
    const rest = placement?.bodies.find(({ id }) => id === joint?.childBody)?.pose;
    const parent = this.frame(instance, joint?.parentBody);
    const group = this.frame(instance, joint?.childBody);
    if (
      joint?.kind !== 'hinge' ||
      rest === undefined ||
      parent === undefined ||
      group === undefined
    )
      throw new Error(`找不到铰链 ${jointId}`);

    const previous = this.#previewedBody;
    if (previous !== undefined) applyPose(previous.group, previous.rest);
    parent.updateMatrix();
    const pivot = new Group();
    applyPose(pivot, joint.localPose);
    pivot.updateMatrix();
    pivot.matrix.premultiply(parent.matrix);
    const child = new Group();
    applyPose(child, rest);
    child.updateMatrix();
    // Apply the joint-frame rotation around its pivot to the child's authored rest pose.
    const transform = pivot.matrix
      .clone()
      .multiply(new Matrix4().makeRotationZ(radians))
      .multiply(pivot.matrix.clone().invert());
    transform.multiply(child.matrix).decompose(group.position, group.quaternion, group.scale);
    this.#previewedBody = { group, rest };
    this.invalidate();
  }

  /** Applies a compact world-space pose frame from the physics engine to registered bodies. */
  applyBodyPoses(
    frame: PhysicsWorldPoseFrame,
    bodies: readonly { readonly instanceId: string; readonly bodyId: string }[],
  ): void {
    this.root.updateMatrixWorld(true);
    const targetWorld = new Matrix4();
    const localMatrix = new Matrix4();
    const pos = new Vector3();
    const quat = new Quaternion();
    const discardScale = new Vector3();
    const poses = frame.bodyPoses;
    const count = Math.min(bodies.length, Math.floor(poses.length / 7));
    for (let i = 0; i < count; i += 1) {
      const entry = bodies[i]!;
      const group = this.frame(entry.instanceId, entry.bodyId);
      if (group === undefined) continue;
      const base = i * 7;
      pos.set(poses[base]!, poses[base + 1]!, poses[base + 2]!);
      quat.set(poses[base + 3]!, poses[base + 4]!, poses[base + 5]!, poses[base + 6]!);
      targetWorld.compose(pos, quat, UNIT_SCALE);
      if (group.parent !== null) {
        group.parent.updateWorldMatrix(true, false);
        localMatrix.copy(group.parent.matrixWorld).invert().multiply(targetWorld);
      } else {
        localMatrix.copy(targetWorld);
      }
      localMatrix.decompose(group.position, group.quaternion, discardScale);
      group.scale.set(1, 1, 1);
      group.updateMatrixWorld(true);
    }
    this.invalidate();
  }

  makeTranslucent(): void {
    this.root.traverse((object) => {
      if (!(object instanceof Mesh)) return;
      for (const material of meshMaterials(object)) {
        material.transparent = true;
        material.opacity *= 0.45;
        material.depthWrite = false;
      }
    });
  }

  pick(object: Object3D): string | undefined {
    for (let node: Object3D | null = object; node !== null; node = node.parent) {
      for (const [id, frame] of this.#frames) if (frame.root === node) return id;
    }
    return undefined;
  }

  #ensure(id: string): InstanceFrame {
    let frame = this.#frames.get(id);
    if (frame === undefined) {
      frame = { root: new Group(), bodies: new Map(), nodes: [], contacts: new Map() };
      this.#frames.set(id, frame);
      this.root.add(frame.root);
    }
    return frame;
  }

  #node(id: string, declaration: View3DNode, content: Object3D): View3DNodeHandle {
    const frame = this.#ensure(id);
    const wrapper = new Group();
    applyPose(wrapper, declaration.pose);
    wrapper.add(content);
    frame.root.add(wrapper);
    frame.nodes.push({ body: declaration.body, node: wrapper });
    return {
      setEmissive: (intensity, name) => {
        const target = name === undefined ? content : content.getObjectByName(name);
        if (target === undefined) throw new Error(`找不到模型节点 ${name}`);
        target.traverse((object) => {
          if (!(object instanceof Mesh)) return;
          for (const material of meshMaterials(object)) {
            if (material instanceof MeshStandardMaterial) material.emissiveIntensity = intensity;
          }
        });
        this.invalidate();
      },
    };
  }

  addMesh(id: string, mesh: View3DMesh): View3DNodeHandle {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute(mesh.verticesMm.flat(), 3));
    geometry.setIndex([...mesh.triangles]);
    geometry.computeVertexNormals();
    const material = new MeshStandardMaterial({ color: mesh.color, flatShading: true });
    return this.#node(id, mesh, new Mesh(geometry, material));
  }

  async loadGlb(id: string, glb: View3DGlb, bytes: Uint8Array): Promise<View3DNodeHandle> {
    const manager = new LoadingManager();
    manager.setURLModifier((url) => {
      if (!url.startsWith('blob:') && !url.startsWith('data:')) {
        throw new Error(`GLB 必须内嵌资源：${url}`);
      }
      return url;
    });
    const result = await new GLTFLoader(manager).parseAsync(Uint8Array.from(bytes).buffer, '');
    const model = result.scene;
    model.scale.setScalar(1000);
    // A GLB may share materials between nodes. Keep emissive updates local to each mesh.
    const originals = new Set<Material>();
    model.traverse((object) => {
      if (!(object instanceof Mesh)) return;
      const clone = (material: Material) => {
        originals.add(material);
        return material.clone();
      };
      object.material = Array.isArray(object.material)
        ? meshMaterials(object).map(clone)
        : clone(object.material);
    });
    for (const material of originals) material.dispose();
    return this.#node(id, glb, model);
  }

  place(placement: View3DPlacement): void {
    const frame = this.#ensure(placement.instanceId);
    this.placements.set(placement.instanceId, placement);
    for (const body of placement.bodies) {
      const group = new Group();
      applyPose(group, body.pose);
      frame.root.add(group);
      frame.bodies.set(body.id, group);
    }
    for (const { body, node } of frame.nodes) {
      if (body !== undefined) frame.bodies.get(body)?.add(node);
    }
    for (const contact of placement.contacts) {
      const connector =
        contact.connector === undefined
          ? undefined
          : placement.connectors.find(({ id }) => id === contact.connector);
      const body = connector?.body ?? contact.body;
      const parent = body === undefined ? frame.root : frame.bodies.get(body);
      if (parent === undefined) throw new Error(`找不到触点 ${contact.id} 所属刚体 ${body}`);
      const anchor = new Group();
      if (connector !== undefined) applyPose(anchor, connector.pose);
      const holder = new Group();
      applyPose(holder, { positionMm: contact.positionMm, orientation: [0, 0, 0, 1] });
      anchor.add(holder);
      parent.add(anchor);
      frame.contacts.set(contact.id, holder);
    }
    const mount = placement.mount;
    if (mount === undefined) applyPose(frame.root, placement.pose);
    else {
      const parent = this.frame(mount.parent.instance, mount.parent.body);
      if (parent === undefined) throw new Error(`找不到挂载坐标系 ${mount.parent.instance}`);
      parent.add(frame.root);
      applyPose(frame.root, mount.localPose);
    }
  }

  dispose(): void {
    this.root.removeFromParent();
    disposeMeshes(this.root);
    this.root.clear();
    this.#frames.clear();
    this.#previewedBody = undefined;
    this.placements.clear();
  }
}

function meshMaterials(mesh: Mesh): Material[] {
  return Array.isArray(mesh.material) ? mesh.material : [mesh.material];
}

function disposeMeshes(root: Object3D): void {
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  const bitmaps = new Set<ImageBitmap>();
  root.traverse((object) => {
    if (!(object instanceof Mesh)) return;
    geometries.add(object.geometry);
    for (const material of meshMaterials(object)) materials.add(material);
  });
  for (const material of materials) {
    for (const value of Object.values(material)) if (value instanceof Texture) textures.add(value);
    material.dispose();
  }
  for (const texture of textures) {
    if (typeof ImageBitmap !== 'undefined' && texture.image instanceof ImageBitmap)
      bitmaps.add(texture.image);
    texture.dispose();
  }
  for (const bitmap of bitmaps) bitmap.close();
  for (const geometry of geometries) geometry.dispose();
}
