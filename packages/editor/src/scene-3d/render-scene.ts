import {
  AdditiveBlending,
  Box3,
  BufferGeometry,
  ClampToEdgeWrapping,
  Color,
  DataTexture,
  Float32BufferAttribute,
  Group,
  LinearFilter,
  LinearMipmapLinearFilter,
  LoadingManager,
  Material,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Object3D,
  Quaternion,
  RGBAFormat,
  SphereGeometry,
  Sprite,
  SpriteMaterial,
  SRGBColorSpace,
  Texture,
  Vector3,
} from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { Emitter } from '@mica-js/core/lifecycle';
import type { Scene3DPose } from '@mica-js/document/scene-3d';
import type {
  PhysicsWorldPoseFrame,
  View3DControl,
  View3DControlChangeEvent,
  View3DControlHandle,
  View3DGlb,
  View3DLed,
  View3DLedHandle,
  View3DMesh,
  View3DNode,
  View3DNodeHandle,
  View3DPlacement,
  View3DRasterTexture,
  View3DRenderScene,
} from '@mica-js/sdk/view3d';
import {
  controlHintText,
  DEFAULT_KNOB_AXIS,
  defaultControlValue,
  formatControlValue,
  knobAngleRad,
  normalizeControlValue,
} from './controls';

const UNIT_SCALE = new Vector3(1, 1, 1);
const _targetWorld = new Matrix4();
const _localMatrix = new Matrix4();
const _pos = new Vector3();
const _quat = new Quaternion();
const _discardScale = new Vector3();
const _meshBox = new Box3();
const _ctrlAxis = new Vector3();
const _ctrlQuat = new Quaternion();
const _ledBox = new Box3();
const _ledCenter = new Vector3();
const _ledColor = new Color();
const _white = new Color(0xffffff);
const GLB_TEMPLATE_CACHE_LIMIT = 64;
const glbTemplateCache = new Map<string, Promise<Group>>();
const sharedGlbAssets = new WeakSet<BufferGeometry | Texture>();

let sharedLedHaloTexture: DataTexture | undefined;

export interface PartObb {
  readonly localBox: Box3;
  readonly matrixWorld: Matrix4;
  readonly invMatrixWorld: Matrix4;
  readonly axisScale: readonly [number, number, number];
  readonly worldAabb: Box3;
}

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

export interface Scene3DLiveControl {
  readonly instanceId: string;
  readonly control: View3DControl;
  readonly value: number;
  readonly defaultValue: number;
  applyUserValue(nextValue: number): boolean;
  setVisualValue(nextValue: number): void;
  formatValue(): string;
  hint(): string;
}

interface PendingControlEntry {
  readonly live: Scene3DLiveControl;
  bind(visualTarget: Object3D | undefined, ownerRoot?: Object3D): void;
  readonly hitArea: Mesh | undefined;
}

interface PendingLedEntry {
  readonly led: View3DLed;
  readonly sprite: Sprite;
  readonly coreMesh: Mesh | undefined;
  readonly applyToScene: () => void;
  setBoundTarget(target: Object3D | undefined): void;
}

interface InstanceFrame {
  readonly root: Group;
  readonly bodies: Map<string, Group>;
  readonly nodes: { readonly body: string | undefined; readonly node: Group }[];
  readonly contacts: Map<string, Group>;
  readonly controls: PendingControlEntry[];
  readonly controlEmitters: Emitter<View3DControlChangeEvent>[];
  readonly leds: PendingLedEntry[];
}

export class RenderScene implements View3DRenderScene {
  readonly root = new Group();
  readonly placements = new Map<string, View3DPlacement>();
  readonly #frames = new Map<string, InstanceFrame>();
  readonly #bodyLookup = new WeakMap<
    Object3D,
    { readonly instanceId: string; readonly bodyId: string; readonly dynamic: boolean }
  >();
  readonly #controlLookup = new WeakMap<Object3D, Scene3DLiveControl>();
  #structureVersion = 0;

  constructor(private readonly invalidate: () => void) {}

  get structureVersion(): number {
    return this.#structureVersion;
  }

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

  /** Current live world pose of an instance (its primary dynamic body if present, else its root). */
  liveWorldPose(id: string): Scene3DPose | undefined {
    const frame = this.#frames.get(id);
    if (frame === undefined) return undefined;
    const dynamicBody = this.placements.get(id)?.bodies.find(({ kind }) => kind === 'dynamic');
    const target =
      dynamicBody === undefined ? frame.root : (frame.bodies.get(dynamicBody.id) ?? frame.root);
    target.updateWorldMatrix(true, false);
    target.matrixWorld.decompose(_pos, _quat, _discardScale);
    return {
      positionMm: [_pos.x, _pos.y, _pos.z],
      orientation: [_quat.x, _quat.y, _quat.z, _quat.w],
    };
  }

  /** World-space bounding box of an instance's own meshes, excluding any mounted child instances. */
  instanceBoundingBox(id: string, target = new Box3(), skipMatrixUpdate = false): Box3 {
    target.makeEmpty();
    const frame = this.#frames.get(id);
    if (frame === undefined) return target;
    if (!skipMatrixUpdate) frame.root.updateWorldMatrix(true, true);
    const otherRoots = new Set<Object3D>();
    for (const [otherId, other] of this.#frames) {
      if (otherId !== id) otherRoots.add(other.root);
    }
    const visit = (object: Object3D): void => {
      if (object !== frame.root && otherRoots.has(object)) return;
      if (object.userData.isControlHitArea === true || object.userData.isLedHalo === true) return;
      if (object instanceof Mesh && object.geometry !== undefined) {
        if (object.geometry.boundingBox === null) object.geometry.computeBoundingBox();
        if (object.geometry.boundingBox !== null && !object.geometry.boundingBox.isEmpty()) {
          target.union(_meshBox.copy(object.geometry.boundingBox).applyMatrix4(object.matrixWorld));
        }
      }
      for (const child of object.children) visit(child);
    };
    visit(frame.root);
    return target;
  }

  /** Tight world-space bounding boxes for each own mesh of an instance, excluding mounted children. */
  instancePartBoxes(id: string): Box3[] {
    const boxes: Box3[] = [];
    for (const obb of this.instancePartObbs(id)) {
      if (!obb.worldAabb.isEmpty()) boxes.push(obb.worldAabb);
    }
    return boxes;
  }

  /** Per-mesh oriented bounding boxes for an instance, excluding mounted child instances. */
  instancePartObbs(id: string, skipMatrixUpdate = false): PartObb[] {
    const obbs: PartObb[] = [];
    const frame = this.#frames.get(id);
    if (frame === undefined) return obbs;
    if (!skipMatrixUpdate) frame.root.updateWorldMatrix(true, true);
    const otherRoots = new Set<Object3D>();
    for (const [otherId, other] of this.#frames) {
      if (otherId !== id) otherRoots.add(other.root);
    }
    const visit = (object: Object3D): void => {
      if (object !== frame.root && otherRoots.has(object)) return;
      if (object.userData.isControlHitArea === true || object.userData.isLedHalo === true) return;
      if (object instanceof Mesh && object.geometry !== undefined) {
        if (object.geometry.boundingBox === null) object.geometry.computeBoundingBox();
        if (object.geometry.boundingBox !== null && !object.geometry.boundingBox.isEmpty()) {
          const e = object.matrixWorld.elements;
          const sx = Math.hypot(e[0]!, e[1]!, e[2]!);
          const sy = Math.hypot(e[4]!, e[5]!, e[6]!);
          const sz = Math.hypot(e[8]!, e[9]!, e[10]!);
          if (sx > 1e-6 && sy > 1e-6 && sz > 1e-6) {
            const localBox = object.geometry.boundingBox.clone();
            const matrixWorld = object.matrixWorld.clone();
            const invMatrixWorld = matrixWorld.clone().invert();
            const worldAabb = localBox.clone().applyMatrix4(matrixWorld);
            if (!worldAabb.isEmpty()) {
              obbs.push({
                localBox,
                matrixWorld,
                invMatrixWorld,
                axisScale: [sx, sy, sz],
                worldAabb,
              });
            }
          }
        }
      }
      for (const child of object.children) visit(child);
    };
    visit(frame.root);
    return obbs;
  }

  /** Applies a compact world-space pose frame from the physics engine to registered bodies. */
  applyBodyPoses(
    frame: PhysicsWorldPoseFrame,
    bodies: readonly { readonly instanceId: string; readonly bodyId: string }[],
  ): void {
    this.root.updateMatrixWorld(true);
    const poses = frame.bodyPoses;
    const count = Math.min(bodies.length, Math.floor(poses.length / 7));
    for (let i = 0; i < count; i += 1) {
      const entry = bodies[i]!;
      const group = this.frame(entry.instanceId, entry.bodyId);
      if (group === undefined) continue;
      const base = i * 7;
      _pos.set(poses[base]!, poses[base + 1]!, poses[base + 2]!);
      _quat.set(poses[base + 3]!, poses[base + 4]!, poses[base + 5]!, poses[base + 6]!);
      _targetWorld.compose(_pos, _quat, UNIT_SCALE);
      if (group.parent !== null) {
        group.parent.updateWorldMatrix(true, false);
        _localMatrix.copy(group.parent.matrixWorld).invert().multiply(_targetWorld);
      } else {
        _localMatrix.copy(_targetWorld);
      }
      _localMatrix.decompose(group.position, group.quaternion, _discardScale);
      group.scale.set(1, 1, 1);
      group.updateMatrixWorld(true);
    }
    this.invalidate();
  }

  /**
   * Returns the shared rigid assembly frame (closest dynamic body ancestor, or root assembly
   * under `this.root`) if both contact endpoints move rigidly together, else `undefined`.
   */
  sharedRigidFrame(
    a: { readonly instance: string; readonly contact: string },
    b: { readonly instance: string; readonly contact: string },
  ): Object3D | undefined {
    const nodeA = this.contact(a.instance, a.contact) ?? this.instance(a.instance);
    const nodeB = this.contact(b.instance, b.contact) ?? this.instance(b.instance);
    if (nodeA === undefined || nodeB === undefined) return undefined;
    const rigidOwner = (node: Object3D): Object3D | undefined => {
      let cur: Object3D | null = node;
      let topBeforeRoot: Object3D | undefined;
      while (cur !== null && cur !== this.root) {
        if (this.#bodyLookup.get(cur)?.dynamic === true) return cur;
        topBeforeRoot = cur;
        cur = cur.parent;
      }
      return cur === this.root ? topBeforeRoot : undefined;
    };
    const ownerA = rigidOwner(nodeA);
    return ownerA !== undefined && ownerA === rigidOwner(nodeB) ? ownerA : undefined;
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
    if (object.userData.isLedHalo === true) return undefined;
    for (let node: Object3D | null = object; node !== null; node = node.parent) {
      for (const [id, frame] of this.#frames) if (frame.root === node) return id;
    }
    return undefined;
  }

  /** Finds the interactive control owning a picked mesh or invisible hit area. */
  pickControl(object: Object3D): Scene3DLiveControl | undefined {
    for (let node: Object3D | null = object; node !== null; node = node.parent) {
      const found = this.#controlLookup.get(node);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  /** Finds the owning body of a picked mesh, optionally climbing past fixed mounted bodies. */
  pickBody(
    object: Object3D,
    options?: { readonly dynamicOnly?: boolean },
  ): { readonly instanceId: string; readonly bodyId: string } | undefined {
    if (object.userData.isLedHalo === true) return undefined;
    const dynamicOnly = options?.dynamicOnly === true;
    for (let node: Object3D | null = object; node !== null; node = node.parent) {
      const entry = this.#bodyLookup.get(node);
      if (entry === undefined) continue;
      if (!dynamicOnly || entry.dynamic) {
        return { instanceId: entry.instanceId, bodyId: entry.bodyId };
      }
    }
    return undefined;
  }

  #ensure(id: string): InstanceFrame {
    let frame = this.#frames.get(id);
    if (frame === undefined) {
      frame = {
        root: new Group(),
        bodies: new Map(),
        nodes: [],
        contacts: new Map(),
        controls: [],
        controlEmitters: [],
        leds: [],
      };
      this.#frames.set(id, frame);
      this.root.add(frame.root);
    }
    return frame;
  }

  #node(id: string, declaration: View3DNode, content: Object3D): View3DNodeHandle {
    const frame = this.#ensure(id);
    const wrapper = new Group();
    wrapper.userData.view3dNodeId = declaration.id;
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
      updateTexture: () => {},
    };
  }

  addMesh(id: string, mesh: View3DMesh): View3DNodeHandle {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute(mesh.verticesMm.flat(), 3));
    if (mesh.uvs !== undefined) {
      geometry.setAttribute('uv', new Float32BufferAttribute(mesh.uvs.flat(), 2));
    }
    geometry.setIndex([...mesh.triangles]);
    geometry.computeVertexNormals();
    let currentMap = mesh.texture === undefined ? undefined : createRasterTexture(mesh.texture);
    const material = new MeshStandardMaterial({
      color: mesh.color,
      flatShading: currentMap === undefined,
      ...(currentMap === undefined ? {} : { map: currentMap }),
    });
    const base = this.#node(id, mesh, new Mesh(geometry, material));
    return {
      ...base,
      updateTexture: (next) => {
        if (
          currentMap !== undefined &&
          next.width === currentMap.image.width &&
          next.height === currentMap.image.height
        ) {
          fillRasterRgba(next, currentMap.image.data as Uint8Array<ArrayBuffer>);
          currentMap.needsUpdate = true;
        } else {
          const prev = currentMap;
          currentMap = createRasterTexture(next);
          material.map = currentMap;
          material.flatShading = false;
          material.needsUpdate = true;
          prev?.dispose();
        }
        this.invalidate();
      },
    };
  }

  addLed(id: string, led: View3DLed): View3DLedHandle {
    const frame = this.#ensure(id);
    const radiusMm = led.radiusMm ?? 4.5;
    let intensity = led.initialIntensity ?? 0;
    const color = new Color(led.color);
    const spriteMaterial = new SpriteMaterial({
      map: getSharedLedHaloTexture(),
      color: color.clone(),
      transparent: true,
      blending: AdditiveBlending,
      depthWrite: false,
      depthTest: true,
      toneMapped: false,
    });
    const sprite = new Sprite(spriteMaterial);
    sprite.userData.isLedHalo = true;
    sprite.renderOrder = 2;
    sprite.raycast = () => {};

    let coreMesh: Mesh | undefined;
    let coreMaterial: MeshStandardMaterial | undefined;
    if (led.node === undefined) {
      coreMaterial = new MeshStandardMaterial({
        color: color.clone(),
        roughness: 0.35,
        metalness: 0.05,
        emissive: color.clone(),
        emissiveIntensity: 0,
      });
      coreMesh = new Mesh(new SphereGeometry(Math.max(0.6, radiusMm * 0.2), 10, 8), coreMaterial);
      coreMesh.userData.isControlHitArea = false;
      if (led.pose !== undefined) {
        applyPose(coreMesh, led.pose);
        applyPose(sprite, led.pose);
      }
    }

    let boundMaterials: MeshStandardMaterial[] = [];
    const applyToScene = () => {
      const clamped = Math.max(0, intensity);
      if (clamped <= 1e-4) {
        sprite.visible = false;
      } else {
        const capped = Math.min(clamped, 1.5);
        sprite.visible = true;
        spriteMaterial.color.copy(color);
        spriteMaterial.opacity = Math.min(0.95, 0.35 + capped * 0.42);
        sprite.scale.setScalar(radiusMm * 2 * (0.85 + capped * 0.3));
      }
      const updateMaterials = (materials: Iterable<MeshStandardMaterial>) => {
        for (const material of materials) {
          if (clamped <= 1e-4) {
            material.emissiveIntensity = 0;
          } else {
            _ledColor.copy(color).lerp(_white, Math.min(0.45, clamped * 0.25));
            material.emissive.copy(_ledColor);
            material.emissiveIntensity = Math.min(6, 1.4 + clamped * 2.2);
          }
        }
      };
      if (coreMaterial !== undefined) updateMaterials([coreMaterial]);
      if (boundMaterials.length > 0) updateMaterials(boundMaterials);
      this.invalidate();
    };

    frame.leds.push({
      led,
      sprite,
      coreMesh,
      applyToScene,
      setBoundTarget(target) {
        if (target === undefined) {
          boundMaterials = [];
          return;
        }
        const allStandard: MeshStandardMaterial[] = [];
        target.traverse((object) => {
          if (!(object instanceof Mesh)) return;
          for (const material of meshMaterials(object)) {
            if (material instanceof MeshStandardMaterial) {
              allStandard.push(material);
            }
          }
        });
        const presetEmissive = allStandard.filter(
          (material) => material.emissive.r + material.emissive.g + material.emissive.b > 1e-4,
        );
        boundMaterials = presetEmissive.length > 0 ? presetEmissive : allStandard;
      },
    });
    applyToScene();

    return {
      set: (nextIntensity, nextColor) => {
        const safeIntensity = Number.isFinite(nextIntensity) ? Math.max(0, nextIntensity) : 0;
        if (nextColor !== undefined) color.set(nextColor);
        intensity = safeIntensity;
        applyToScene();
      },
    };
  }

  addControl(id: string, control: View3DControl): View3DControlHandle {
    const frame = this.#ensure(id);
    const emitter = new Emitter<View3DControlChangeEvent>();
    frame.controlEmitters.push(emitter);
    const initial = defaultControlValue(control);
    let currentValue = initial;
    let visualTarget: Object3D | undefined;
    let basePosition: Vector3 | undefined;
    let baseQuaternion: Quaternion | undefined;
    let travelScale: readonly [number, number, number] = [1, 1, 1];

    const applyVisual = () => {
      if (
        visualTarget === undefined ||
        basePosition === undefined ||
        baseQuaternion === undefined
      ) {
        return;
      }
      if (control.kind === 'knob') {
        const angle = knobAngleRad(control, currentValue);
        _ctrlAxis.set(...(control.axis ?? DEFAULT_KNOB_AXIS));
        if (_ctrlAxis.lengthSq() > 1e-12) {
          _ctrlAxis.normalize();
          _ctrlQuat.setFromAxisAngle(_ctrlAxis, -angle);
          visualTarget.quaternion.copy(baseQuaternion).multiply(_ctrlQuat);
        }
      } else {
        const travel = control.travelMm ?? [0, 0, 0];
        visualTarget.position.set(
          basePosition.x + travel[0] * travelScale[0] * currentValue,
          basePosition.y + travel[1] * travelScale[1] * currentValue,
          basePosition.z + travel[2] * travelScale[2] * currentValue,
        );
      }
      this.invalidate();
    };

    const hitArea =
      control.pose !== undefined && control.radiusMm !== undefined
        ? (() => {
            const mesh = new Mesh(
              new SphereGeometry(control.radiusMm, 12, 8),
              new MeshBasicMaterial({ visible: false }),
            );
            mesh.userData.isControlHitArea = true;
            applyPose(mesh, control.pose);
            return mesh;
          })()
        : undefined;

    const live: Scene3DLiveControl = {
      instanceId: id,
      control,
      get value() {
        return currentValue;
      },
      defaultValue: initial,
      applyUserValue(nextRaw) {
        const normalized = normalizeControlValue(control, nextRaw);
        const delta = normalized - currentValue;
        currentValue = normalized;
        applyVisual();
        if (delta !== 0) {
          emitter.fire({ value: normalized, delta });
        }
        return delta !== 0;
      },
      setVisualValue(nextRaw) {
        currentValue = normalizeControlValue(control, nextRaw);
        applyVisual();
      },
      formatValue: () => formatControlValue(control, currentValue),
      hint: () => controlHintText(control),
    };

    frame.controls.push({
      live,
      hitArea,
      bind(target, ownerRoot) {
        visualTarget = target;
        if (target !== undefined) {
          basePosition = target.position.clone();
          baseQuaternion = target.quaternion.clone();
          let sx = 1;
          let sy = 1;
          let sz = 1;
          for (let cur = target.parent; cur !== null && cur !== ownerRoot; cur = cur.parent) {
            sx *= cur.scale.x;
            sy *= cur.scale.y;
            sz *= cur.scale.z;
          }
          travelScale = [
            Math.abs(sx) > 1e-6 ? 1 / sx : 1,
            Math.abs(sy) > 1e-6 ? 1 / sy : 1,
            Math.abs(sz) > 1e-6 ? 1 / sz : 1,
          ];
          applyVisual();
        }
      },
    });

    return {
      get value() {
        return currentValue;
      },
      setValue(next) {
        live.setVisualValue(next);
      },
      onDidChange: emitter.event,
    };
  }

  async loadGlb(id: string, glb: View3DGlb, bytes: Uint8Array): Promise<View3DNodeHandle> {
    const template = await loadGlbTemplate(bytes);
    const model = template.clone(true);
    // A GLB may share materials between nodes; clone materials per instance while sharing immutable buffers/textures.
    model.traverse((object) => {
      if (!(object instanceof Mesh)) return;
      object.material = Array.isArray(object.material)
        ? meshMaterials(object).map((material) => material.clone())
        : object.material.clone();
    });
    return this.#node(id, glb, model);
  }

  #attachPlacementFrame(frame: InstanceFrame, placement: View3DPlacement): void {
    const mount = placement.mount;
    if (mount === undefined) {
      if (frame.root.parent !== this.root) this.root.add(frame.root);
      applyPose(frame.root, placement.pose);
      return;
    }
    const parent = this.frame(mount.parent.instance, mount.parent.body);
    if (parent === undefined) throw new Error(`找不到挂载坐标系 ${mount.parent.instance}`);
    if (frame.root.parent !== parent) parent.add(frame.root);
    applyPose(frame.root, mount.localPose);
  }

  updatePlacement(placement: View3DPlacement): void {
    const frame = this.#frames.get(placement.instanceId);
    if (frame === undefined) {
      throw new Error(`找不到实例 ${placement.instanceId} 的场景帧`);
    }
    this.placements.set(placement.instanceId, placement);
    this.#attachPlacementFrame(frame, placement);
    this.invalidate();
  }

  removeInstance(instanceId: string): void {
    const frame = this.#frames.get(instanceId);
    if (frame === undefined) return;
    for (const emitter of frame.controlEmitters) emitter.dispose();
    frame.controlEmitters.length = 0;
    // Detach surviving mounted children first so disposing parent meshes keeps child GPU assets intact.
    for (const [otherId, otherFrame] of this.#frames) {
      if (otherId === instanceId) continue;
      for (let cursor = otherFrame.root.parent; cursor !== null; cursor = cursor.parent) {
        if (cursor === frame.root) {
          this.root.add(otherFrame.root);
          break;
        }
      }
    }
    frame.root.removeFromParent();
    disposeMeshes(frame.root);
    frame.root.clear();
    this.#frames.delete(instanceId);
    this.placements.delete(instanceId);
    this.#structureVersion += 1;
    this.invalidate();
  }

  place(placement: View3DPlacement): void {
    const frame = this.#ensure(placement.instanceId);
    this.placements.set(placement.instanceId, placement);
    for (const body of placement.bodies) {
      const group = new Group();
      applyPose(group, body.pose);
      frame.root.add(group);
      frame.bodies.set(body.id, group);
      this.#bodyLookup.set(group, {
        instanceId: placement.instanceId,
        bodyId: body.id,
        dynamic: body.kind === 'dynamic',
      });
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
    const resolveNamedNode = (name: string): Object3D | undefined => {
      if (name.includes('/')) {
        let cursor: Object3D | undefined = frame.root;
        for (const seg of name.split('/')) {
          if (seg === '') continue;
          cursor = cursor.getObjectByName(seg);
          if (cursor === undefined) return undefined;
        }
        return cursor;
      }
      return (
        frame.nodes.find((entry) => entry.node.userData.view3dNodeId === name)?.node ??
        frame.root.getObjectByName(name)
      );
    };
    for (const entry of frame.controls) {
      const body = entry.live.control.body;
      const parent = body === undefined ? frame.root : frame.bodies.get(body);
      if (parent === undefined)
        throw new Error(`找不到控件 ${entry.live.control.id} 所属刚体 ${body}`);
      const visualTarget =
        entry.live.control.node === undefined
          ? undefined
          : resolveNamedNode(entry.live.control.node);
      if (entry.live.control.node !== undefined && visualTarget === undefined) {
        throw new Error(`找不到控件 ${entry.live.control.id} 关联节点 ${entry.live.control.node}`);
      }
      entry.bind(visualTarget, parent);
      if (visualTarget !== undefined) {
        this.#controlLookup.set(visualTarget, entry.live);
      }
      if (entry.hitArea !== undefined) {
        parent.add(entry.hitArea);
        this.#controlLookup.set(entry.hitArea, entry.live);
      }
    }
    this.#attachPlacementFrame(frame, placement);
    this.#structureVersion += 1;
    if (frame.leds.length > 0) {
      this.root.updateMatrixWorld(true);
    }
    for (const entry of frame.leds) {
      const body = entry.led.body;
      const parent = body === undefined ? frame.root : frame.bodies.get(body);
      if (parent === undefined) throw new Error(`找不到 LED ${entry.led.id} 所属刚体 ${body}`);
      if (entry.coreMesh !== undefined) parent.add(entry.coreMesh);
      if (entry.led.node !== undefined) {
        const target = resolveNamedNode(entry.led.node);
        if (target === undefined) {
          throw new Error(`找不到 LED ${entry.led.id} 关联节点 ${entry.led.node}`);
        }
        entry.setBoundTarget(target);
        _ledBox.setFromObject(target);
        if (!_ledBox.isEmpty()) {
          _ledBox.getCenter(_ledCenter);
          parent.worldToLocal(_ledCenter);
          const offset = entry.led.pose?.positionMm ?? [0, 0.5, 0];
          entry.sprite.position.set(
            _ledCenter.x + offset[0],
            _ledCenter.y + offset[1],
            _ledCenter.z + offset[2],
          );
        }
      }
      parent.add(entry.sprite);
      entry.applyToScene();
    }
  }

  dispose(): void {
    for (const frame of this.#frames.values()) {
      for (const emitter of frame.controlEmitters) emitter.dispose();
      frame.controlEmitters.length = 0;
    }
    this.root.removeFromParent();
    disposeMeshes(this.root);
    this.root.clear();
    this.#frames.clear();
    this.placements.clear();
  }
}

function meshMaterials(mesh: Mesh): Material[] {
  return Array.isArray(mesh.material) ? mesh.material : [mesh.material];
}

function getSharedLedHaloTexture(): DataTexture {
  if (sharedLedHaloTexture !== undefined) return sharedLedHaloTexture;
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  const center = (size - 1) / 2;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dx = (x - center) / center;
      const dy = (y - center) / center;
      const r = Math.hypot(dx, dy);
      const p = (y * size + x) * 4;
      data[p] = 255;
      data[p + 1] = 255;
      data[p + 2] = 255;
      if (r >= 1) {
        data[p + 3] = 0;
      } else {
        const core = Math.exp(-r * r * 14);
        const halo = Math.exp(-r * 3.8) * (1 - r);
        data[p + 3] = Math.round(Math.min(1, core * 0.9 + halo * 0.55) * 255);
      }
    }
  }
  const texture = new DataTexture(data, size, size, RGBAFormat);
  texture.colorSpace = SRGBColorSpace;
  texture.wrapS = ClampToEdgeWrapping;
  texture.wrapT = ClampToEdgeWrapping;
  texture.magFilter = LinearFilter;
  texture.minFilter = LinearFilter;
  texture.needsUpdate = true;
  sharedLedHaloTexture = texture;
  return texture;
}

function fillRasterRgba(
  source: View3DRasterTexture,
  target?: Uint8Array<ArrayBuffer>,
): Uint8Array<ArrayBuffer> {
  const { width, height, format, data } = source;
  if (format === 'rgba') {
    if (target !== undefined && target.length === data.length) {
      target.set(data);
      return target;
    }
    return Uint8Array.from(data);
  }
  const rgba =
    target !== undefined && target.length === width * height * 4
      ? target
      : new Uint8Array(width * height * 4);
  for (let i = 0, p = 0; i < width * height; i += 1, p += 4) {
    const g = data[i] ?? 0;
    rgba[p] = g;
    rgba[p + 1] = g;
    rgba[p + 2] = g;
    rgba[p + 3] = 255;
  }
  return rgba;
}

function createRasterTexture(source: View3DRasterTexture): DataTexture {
  const rgba = fillRasterRgba(source);
  const texture = new DataTexture(rgba, source.width, source.height, RGBAFormat);
  texture.flipY = false;
  texture.colorSpace = SRGBColorSpace;
  texture.wrapS = ClampToEdgeWrapping;
  texture.wrapT = ClampToEdgeWrapping;
  texture.magFilter = LinearFilter;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

function hashGlbBytes(bytes: Uint8Array): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((b + i) & 0xff), 0x85ebca6b) >>> 0;
  }
  return `${bytes.length}:${h1.toString(16)}:${h2.toString(16)}`;
}

async function parseGlbTemplate(bytes: Uint8Array): Promise<Group> {
  const manager = new LoadingManager();
  manager.setURLModifier((url) => {
    if (!url.startsWith('blob:') && !url.startsWith('data:')) {
      throw new Error(`GLB 必须内嵌资源：${url}`);
    }
    return url;
  });
  const result = await new GLTFLoader(manager).parseAsync(Uint8Array.from(bytes).buffer, '');
  const template = result.scene;
  template.scale.setScalar(1000);
  template.traverse((object) => {
    if (!(object instanceof Mesh)) return;
    sharedGlbAssets.add(object.geometry);
    for (const material of meshMaterials(object)) {
      for (const value of Object.values(material)) {
        if (value instanceof Texture) sharedGlbAssets.add(value);
      }
    }
  });
  return template;
}

function loadGlbTemplate(bytes: Uint8Array): Promise<Group> {
  const key = hashGlbBytes(bytes);
  let pending = glbTemplateCache.get(key);
  if (pending === undefined) {
    if (glbTemplateCache.size >= GLB_TEMPLATE_CACHE_LIMIT) {
      const oldest = glbTemplateCache.keys().next().value;
      if (oldest !== undefined) glbTemplateCache.delete(oldest);
    }
    pending = parseGlbTemplate(bytes);
    glbTemplateCache.set(key, pending);
    void pending.catch(() => {
      if (glbTemplateCache.get(key) === pending) glbTemplateCache.delete(key);
    });
  } else {
    glbTemplateCache.delete(key);
    glbTemplateCache.set(key, pending);
  }
  return pending;
}

function disposeMeshes(root: Object3D): void {
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  const bitmaps = new Set<ImageBitmap>();
  root.traverse((object) => {
    if (object instanceof Sprite) {
      materials.add(object.material);
      return;
    }
    if (!(object instanceof Mesh)) return;
    geometries.add(object.geometry);
    for (const material of meshMaterials(object)) materials.add(material);
  });
  for (const material of materials) {
    for (const value of Object.values(material)) if (value instanceof Texture) textures.add(value);
    material.dispose();
  }
  for (const texture of textures) {
    if (texture === sharedLedHaloTexture || sharedGlbAssets.has(texture)) continue;
    if (typeof ImageBitmap !== 'undefined' && texture.image instanceof ImageBitmap)
      bitmaps.add(texture.image);
    texture.dispose();
  }
  for (const bitmap of bitmaps) bitmap.close();
  for (const geometry of geometries) {
    if (!sharedGlbAssets.has(geometry)) geometry.dispose();
  }
}
