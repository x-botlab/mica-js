import {
  AdditiveBlending,
  Box3,
  BufferGeometry,
  ClampToEdgeWrapping,
  Color,
  DataTexture,
  Float32BufferAttribute,
  FrontSide,
  Group,
  LinearFilter,
  LinearMipmapLinearFilter,
  LoadingManager,
  Material,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  NearestFilter,
  Object3D,
  Plane,
  Quaternion,
  Ray,
  Raycaster,
  RGBAFormat,
  SphereGeometry,
  Sprite,
  SpriteMaterial,
  SRGBColorSpace,
  Texture,
  Vector3,
} from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { Emitter, type Event } from '@mica-js/core/lifecycle';
import type { Scene3DPose } from '@mica-js/document/scene-3d';
import {
  PHYSICS_BODY_FLAG_VISIBLE,
  type PhysicsWorldPoseFrame,
  type View3DControl,
  type View3DControlChangeEvent,
  type View3DControlHandle,
  type View3DGlb,
  type View3DLed,
  type View3DLedHandle,
  type View3DMesh,
  type View3DNode,
  type View3DNodeHandle,
  type View3DPlacement,
  type View3DRasterTexture,
  type View3DRenderScene,
  type View3DScreen,
  type View3DScreenDescriptor,
  type View3DScreenHandle,
  type View3DTouchEvent,
  type View3DTouchSurface,
  type View3DTouchSurfaceHandle,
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
const _touchWorldHit = new Vector3();
const _touchLocalHit = new Vector3();
const _touchInstHit = new Vector3();
const _touchInvMat = new Matrix4();
const _touchLocalRay = new Ray();
const _touchLocalPlane = new Plane();
const _touchDelta = new Vector3();
const TOUCH_SURFACE_OCCLUSION_TOLERANCE_MM = 0.5;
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

export interface Scene3DLiveScreen {
  readonly instanceId: string;
  readonly screen: View3DScreenDescriptor;
  readonly width: number;
  readonly height: number;
  readonly brightness: number;
  readonly version: number;
  readonly hasFrame: boolean;
  readonly rgba: Uint8ClampedArray;
  readonly onDidUpdate: Event<void>;
}

export interface Scene3DLiveTouchSurface {
  readonly instanceId: string;
  readonly surface: View3DTouchSurface;
  readonly emit: (event: View3DTouchEvent) => void;
}

export interface PickedTouchSurfaceHit {
  readonly surface: Scene3DLiveTouchSurface;
  readonly coords: Omit<View3DTouchEvent, 'phase'>;
  readonly distance: number;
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

interface PendingScreenEntry {
  readonly live: Scene3DLiveScreen;
  readonly quadMesh: Mesh | undefined;
  readonly material: MeshStandardMaterial;
}

interface PendingTouchSurfaceEntry {
  readonly live: Scene3DLiveTouchSurface;
  readonly quadMesh: Mesh | undefined;
  readonly pickMeshes: Mesh[];
}

interface InstanceFrame {
  readonly root: Group;
  readonly bodies: Map<string, Group>;
  readonly nodes: { readonly body: string | undefined; readonly node: Group }[];
  readonly contacts: Map<string, Group>;
  readonly controls: PendingControlEntry[];
  readonly controlEmitters: Emitter<View3DControlChangeEvent>[];
  readonly leds: PendingLedEntry[];
  readonly screens: PendingScreenEntry[];
  readonly screenEmitters: Emitter<void>[];
  readonly touchSurfaces: PendingTouchSurfaceEntry[];
  readonly touchSurfaceEmitters: Emitter<View3DTouchEvent>[];
}

interface TouchMeshFrame {
  readonly origin: Vector3;
  readonly axisU: Vector3;
  readonly axisV: Vector3;
  readonly normal: Vector3;
  readonly uvMinU: number;
  readonly uvMinV: number;
  readonly uvSpanU: number;
  readonly uvSpanV: number;
}

const touchMeshFrameCache = new WeakMap<BufferGeometry, TouchMeshFrame | null>();

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function solve3x3(
  a: number,
  b: number,
  c: number,
  e: number,
  f: number,
  i: number,
  r0: number,
  r1: number,
  r2: number,
): readonly [number, number, number] | undefined {
  const det = a * (e * i - f * f) - b * (b * i - f * c) + c * (b * f - e * c);
  if (Math.abs(det) < 1e-12) return undefined;
  const x = (r0 * (e * i - f * f) - b * (r1 * i - f * r2) + c * (r1 * f - e * r2)) / det;
  const y = (a * (r1 * i - f * r2) - r0 * (b * i - f * c) + c * (b * r2 - r1 * c)) / det;
  const z = (a * (e * r2 - r1 * f) - b * (b * r2 - r1 * c) + r0 * (b * f - e * c)) / det;
  return [x, y, z];
}

function getTouchMeshFrame(geometry: BufferGeometry): TouchMeshFrame | undefined {
  const cached = touchMeshFrameCache.get(geometry);
  if (cached !== undefined) return cached ?? undefined;
  const position = geometry.getAttribute('position');
  const uv = geometry.getAttribute('uv');
  if (position === undefined || uv === undefined) {
    touchMeshFrameCache.set(geometry, null);
    return undefined;
  }
  const count = Math.min(position.count, uv.count);
  if (count < 3) {
    touchMeshFrameCache.set(geometry, null);
    return undefined;
  }
  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  for (let idx = 0; idx < count; idx += 1) {
    const u = uv.getX(idx);
    const v = uv.getY(idx);
    if (!Number.isFinite(u) || !Number.isFinite(v)) {
      touchMeshFrameCache.set(geometry, null);
      return undefined;
    }
    uMin = Math.min(uMin, u);
    uMax = Math.max(uMax, u);
    vMin = Math.min(vMin, v);
    vMax = Math.max(vMax, v);
  }
  const uvSpanU = uMax - uMin;
  const uvSpanV = vMax - vMin;
  if (uvSpanU <= 1e-12 || uvSpanV <= 1e-12) {
    touchMeshFrameCache.set(geometry, null);
    return undefined;
  }
  let n = 0;
  let su = 0;
  let sv = 0;
  let suu = 0;
  let suv = 0;
  let svv = 0;
  let px = 0;
  let py = 0;
  let pz = 0;
  let ux = 0;
  let uy = 0;
  let uz = 0;
  let vx = 0;
  let vy = 0;
  let vz = 0;
  for (let idx = 0; idx < count; idx += 1) {
    const u = uv.getX(idx);
    const v = uv.getY(idx);
    const x = position.getX(idx);
    const y = position.getY(idx);
    const z = position.getZ(idx);
    n += 1;
    su += u;
    sv += v;
    suu += u * u;
    suv += u * v;
    svv += v * v;
    px += x;
    py += y;
    pz += z;
    ux += u * x;
    uy += u * y;
    uz += u * z;
    vx += v * x;
    vy += v * y;
    vz += v * z;
  }
  const cx = solve3x3(n, su, sv, suu, suv, svv, px, ux, vx);
  const cy = solve3x3(n, su, sv, suu, suv, svv, py, uy, vy);
  const cz = solve3x3(n, su, sv, suu, suv, svv, pz, uz, vz);
  if (cx === undefined || cy === undefined || cz === undefined) {
    touchMeshFrameCache.set(geometry, null);
    return undefined;
  }
  const origin = new Vector3(
    cx[0] + cx[1] * uMin + cx[2] * vMin,
    cy[0] + cy[1] * uMin + cy[2] * vMin,
    cz[0] + cz[1] * uMin + cz[2] * vMin,
  );
  const axisU = new Vector3(cx[1] * uvSpanU, cy[1] * uvSpanU, cz[1] * uvSpanU);
  const axisV = new Vector3(cx[2] * uvSpanV, cy[2] * uvSpanV, cz[2] * uvSpanV);
  const normal = new Vector3().crossVectors(axisU, axisV);
  if (normal.lengthSq() <= 1e-12) {
    touchMeshFrameCache.set(geometry, null);
    return undefined;
  }
  normal.normalize();
  const meshFrame: TouchMeshFrame = {
    origin,
    axisU,
    axisV,
    normal,
    uvMinU: uMin,
    uvMinV: vMin,
    uvSpanU,
    uvSpanV,
  };
  touchMeshFrameCache.set(geometry, meshFrame);
  return meshFrame;
}

function touchCoordsFromHit(
  entry: PendingTouchSurfaceEntry,
  instanceFrame: InstanceFrame,
  mesh: Mesh,
  worldPoint: Vector3,
  rawU: number,
  rawV: number,
): Omit<View3DTouchEvent, 'phase'> {
  const meshFrame = getTouchMeshFrame(mesh.geometry);
  const u =
    meshFrame === undefined
      ? clamp01(rawU)
      : clamp01((rawU - meshFrame.uvMinU) / meshFrame.uvSpanU);
  const v =
    meshFrame === undefined
      ? clamp01(rawV)
      : clamp01((rawV - meshFrame.uvMinV) / meshFrame.uvSpanV);
  let localPointMm: readonly [number, number, number];
  if (entry.live.surface.sizeMm !== undefined) {
    const [widthMm, heightMm] = entry.live.surface.sizeMm;
    localPointMm = [(u - 0.5) * widthMm, (0.5 - v) * heightMm, 0];
  } else {
    _touchInvMat.copy(mesh.matrixWorld).invert();
    _touchLocalHit.copy(worldPoint).applyMatrix4(_touchInvMat);
    localPointMm = [_touchLocalHit.x, _touchLocalHit.y, _touchLocalHit.z];
  }
  _touchInvMat.copy(instanceFrame.root.matrixWorld).invert();
  _touchInstHit.copy(worldPoint).applyMatrix4(_touchInvMat);
  return {
    u,
    v,
    localPointMm,
    instancePointMm: [_touchInstHit.x, _touchInstHit.y, _touchInstHit.z],
  };
}

function projectRayOntoTouchMesh(
  mesh: Mesh,
  meshFrame: TouchMeshFrame,
  instanceFrame: InstanceFrame,
  ray: Ray,
): Omit<View3DTouchEvent, 'phase'> | undefined {
  _touchInvMat.copy(mesh.matrixWorld).invert();
  _touchLocalRay.copy(ray).applyMatrix4(_touchInvMat);
  _touchLocalPlane.setFromNormalAndCoplanarPoint(meshFrame.normal, meshFrame.origin);
  if (_touchLocalRay.intersectPlane(_touchLocalPlane, _touchLocalHit) === null) return undefined;
  _touchDelta.subVectors(_touchLocalHit, meshFrame.origin);
  const uu = meshFrame.axisU.dot(meshFrame.axisU);
  const uv = meshFrame.axisU.dot(meshFrame.axisV);
  const vv = meshFrame.axisV.dot(meshFrame.axisV);
  const det = uu * vv - uv * uv;
  if (Math.abs(det) < 1e-12) return undefined;
  const du = _touchDelta.dot(meshFrame.axisU);
  const dv = _touchDelta.dot(meshFrame.axisV);
  const u = clamp01((du * vv - dv * uv) / det);
  const v = clamp01((dv * uu - du * uv) / det);
  _touchLocalHit
    .copy(meshFrame.origin)
    .addScaledVector(meshFrame.axisU, u)
    .addScaledVector(meshFrame.axisV, v);
  const localPointMm: readonly [number, number, number] = [
    _touchLocalHit.x,
    _touchLocalHit.y,
    _touchLocalHit.z,
  ];
  _touchWorldHit.copy(_touchLocalHit).applyMatrix4(mesh.matrixWorld);
  _touchInvMat.copy(instanceFrame.root.matrixWorld).invert();
  _touchInstHit.copy(_touchWorldHit).applyMatrix4(_touchInvMat);
  return {
    u,
    v,
    localPointMm,
    instancePointMm: [_touchInstHit.x, _touchInstHit.y, _touchInstHit.z],
  };
}

function isHelperPickObject(object: Object3D): boolean {
  return (
    object.userData.isControlHitArea === true ||
    object.userData.isLedHalo === true ||
    object.userData.isTouchSurfacePickArea === true
  );
}

function isObjectChainVisible(object: Object3D, stopAt?: Object3D): boolean {
  for (let node: Object3D | null = object; node !== null; node = node.parent) {
    if (!node.visible) return false;
    if (stopAt !== undefined && node === stopAt) break;
  }
  return true;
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
  readonly #screenLookup = new WeakMap<Object3D, Scene3DLiveScreen>();
  readonly #touchSurfaceLookup = new WeakMap<Object3D, PendingTouchSurfaceEntry>();
  readonly #screensChanged = new Emitter<void>();
  readonly onDidChangeScreens = this.#screensChanged.event;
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
      if (!object.visible || isHelperPickObject(object)) return;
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
      if (!object.visible || isHelperPickObject(object)) return;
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
    const bodyFlags = frame.bodyFlags;
    const count = Math.min(bodies.length, Math.floor(poses.length / 7));
    for (let i = 0; i < count; i += 1) {
      const entry = bodies[i]!;
      const group = this.frame(entry.instanceId, entry.bodyId);
      if (group === undefined) continue;
      if (bodyFlags !== undefined && i < bodyFlags.length) {
        group.visible = (bodyFlags[i]! & PHYSICS_BODY_FLAG_VISIBLE) !== 0;
      }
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
      if (!(object instanceof Mesh) || isHelperPickObject(object)) return;
      for (const material of meshMaterials(object)) {
        material.transparent = true;
        material.opacity *= 0.45;
        material.depthWrite = false;
      }
    });
  }

  isObjectVisible(object: Object3D): boolean {
    return isObjectChainVisible(object, this.root);
  }

  pick(object: Object3D): string | undefined {
    if (
      object.userData.isLedHalo === true ||
      object.userData.isTouchSurfacePickArea === true ||
      !isObjectChainVisible(object, this.root)
    ) {
      return undefined;
    }
    for (let node: Object3D | null = object; node !== null; node = node.parent) {
      for (const [id, frame] of this.#frames) if (frame.root === node) return id;
    }
    return undefined;
  }

  /** Finds the interactive control owning a picked mesh or invisible hit area. */
  pickControl(object: Object3D): Scene3DLiveControl | undefined {
    if (!isObjectChainVisible(object, this.root)) return undefined;
    for (let node: Object3D | null = object; node !== null; node = node.parent) {
      const found = this.#controlLookup.get(node);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  screens(instanceId?: string): readonly Scene3DLiveScreen[] {
    if (instanceId !== undefined) {
      return this.#frames.get(instanceId)?.screens.map((entry) => entry.live) ?? [];
    }
    const all: Scene3DLiveScreen[] = [];
    for (const frame of this.#frames.values()) {
      for (const entry of frame.screens) all.push(entry.live);
    }
    return all;
  }

  screen(instanceId: string, screenId: string): Scene3DLiveScreen | undefined {
    return this.#frames.get(instanceId)?.screens.find((entry) => entry.live.screen.id === screenId)
      ?.live;
  }

  pickScreen(object: Object3D): Scene3DLiveScreen | undefined {
    if (isHelperPickObject(object) || !isObjectChainVisible(object, this.root)) {
      return undefined;
    }
    for (let node: Object3D | null = object; node !== null; node = node.parent) {
      const found = this.#screenLookup.get(node);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  pickTouchSurface(raycaster: Raycaster): PickedTouchSurfaceHit | undefined {
    const touchMeshes: Mesh[] = [];
    for (const frame of this.#frames.values()) {
      for (const entry of frame.touchSurfaces) {
        for (const mesh of entry.pickMeshes) {
          if (isObjectChainVisible(mesh, this.root)) {
            touchMeshes.push(mesh);
          }
        }
      }
    }
    if (touchMeshes.length === 0) return undefined;

    this.root.updateMatrixWorld(true);
    let nearestOccluderDist = Infinity;
    for (const hit of raycaster.intersectObject(this.root, true)) {
      if (isHelperPickObject(hit.object) || !isObjectChainVisible(hit.object, this.root)) {
        continue;
      }
      nearestOccluderDist = hit.distance;
      break;
    }

    const touchHits = raycaster.intersectObjects(touchMeshes, false);
    for (const hit of touchHits) {
      if (hit.distance > nearestOccluderDist + TOUCH_SURFACE_OCCLUSION_TOLERANCE_MM) {
        break;
      }
      const entry = this.#touchSurfaceLookup.get(hit.object);
      if (entry === undefined || hit.uv === undefined) continue;
      const frame = this.#frames.get(entry.live.instanceId);
      if (frame === undefined) continue;
      return {
        surface: entry.live,
        distance: hit.distance,
        coords: touchCoordsFromHit(entry, frame, hit.object as Mesh, hit.point, hit.uv.x, hit.uv.y),
      };
    }
    return undefined;
  }

  projectTouchSurface(
    surface: Scene3DLiveTouchSurface,
    raycaster: Raycaster,
  ): Omit<View3DTouchEvent, 'phase'> | undefined {
    const frame = this.#frames.get(surface.instanceId);
    if (frame === undefined) return undefined;
    const entry = frame.touchSurfaces.find((item) => item.live === surface);
    if (entry === undefined) return undefined;
    const visibleMeshes = entry.pickMeshes.filter((mesh) => isObjectChainVisible(mesh, this.root));
    if (visibleMeshes.length === 0) return undefined;
    this.root.updateMatrixWorld(true);

    const hits = raycaster.intersectObjects(visibleMeshes, false);
    for (const hit of hits) {
      if (hit.uv === undefined) continue;
      return touchCoordsFromHit(entry, frame, hit.object as Mesh, hit.point, hit.uv.x, hit.uv.y);
    }

    let best: { coords: Omit<View3DTouchEvent, 'phase'>; distance: number } | undefined;
    for (const mesh of visibleMeshes) {
      const meshFrame = getTouchMeshFrame(mesh.geometry);
      if (meshFrame === undefined) continue;
      const coords = projectRayOntoTouchMesh(mesh, meshFrame, frame, raycaster.ray);
      if (coords === undefined) continue;
      _touchWorldHit
        .set(coords.localPointMm[0], coords.localPointMm[1], coords.localPointMm[2])
        .applyMatrix4(mesh.matrixWorld);
      const distance = raycaster.ray.distanceToPoint(_touchWorldHit);
      if (best === undefined || distance < best.distance) {
        best = { coords, distance };
      }
    }
    return best?.coords;
  }

  /** Finds the owning body of a picked mesh, optionally climbing past fixed mounted bodies. */
  pickBody(
    object: Object3D,
    options?: { readonly dynamicOnly?: boolean },
  ): { readonly instanceId: string; readonly bodyId: string } | undefined {
    if (
      object.userData.isLedHalo === true ||
      object.userData.isTouchSurfacePickArea === true ||
      !isObjectChainVisible(object, this.root)
    ) {
      return undefined;
    }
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
        screens: [],
        screenEmitters: [],
        touchSurfaces: [],
        touchSurfaceEmitters: [],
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

  addScreen(id: string, screen: View3DScreen): View3DScreenHandle {
    const frame = this.#ensure(id);
    const emitter = new Emitter<void>();
    frame.screenEmitters.push(emitter);
    const { initialFrame, ...descriptor } = screen;
    const filter = screen.filter ?? 'nearest';
    const bgRgba = parseHexColorRgba(screen.backgroundColor);
    let currentWidth = initialFrame?.width ?? screen.width;
    let currentHeight = initialFrame?.height ?? screen.height;
    let rgba = new Uint8ClampedArray(currentWidth * currentHeight * 4);
    let dataView = new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
    let hasFrame = initialFrame !== undefined;
    if (initialFrame !== undefined) {
      fillRasterRgba(initialFrame, dataView);
    } else {
      fillRgbaBackground(rgba, bgRgba);
    }
    let brightness =
      screen.brightness !== undefined && Number.isFinite(screen.brightness)
        ? Math.max(0, screen.brightness)
        : 1;
    let version = 0;

    let currentMap = createScreenTexture(dataView, currentWidth, currentHeight, filter);
    const material = new MeshStandardMaterial({
      color: '#181e29',
      map: currentMap,
      emissive: '#ffffff',
      emissiveMap: currentMap,
      emissiveIntensity: brightness,
      roughness: 0.35,
      metalness: 0.05,
    });

    let quadMesh: Mesh | undefined;
    if (screen.node === undefined) {
      const [widthMm, heightMm] = screen.sizeMm!;
      const hw = widthMm / 2;
      const hh = heightMm / 2;
      const geometry = new BufferGeometry();
      geometry.setAttribute(
        'position',
        new Float32BufferAttribute([-hw, hh, 0, hw, hh, 0, hw, -hh, 0, -hw, -hh, 0], 3),
      );
      geometry.setAttribute(
        'normal',
        new Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 3),
      );
      geometry.setAttribute('uv', new Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
      geometry.setIndex([0, 3, 2, 0, 2, 1]);
      quadMesh = new Mesh(geometry, material);
      quadMesh.userData.view3dScreenId = screen.id;
      applyPose(quadMesh, screen.pose);
    }

    const live: Scene3DLiveScreen = {
      instanceId: id,
      screen: descriptor,
      get width() {
        return currentWidth;
      },
      get height() {
        return currentHeight;
      },
      get brightness() {
        return brightness;
      },
      get version() {
        return version;
      },
      get hasFrame() {
        return hasFrame;
      },
      get rgba() {
        return rgba;
      },
      onDidUpdate: emitter.event,
    };

    frame.screens.push({ live, quadMesh, material });

    return {
      present: (next) => {
        checkScreenRaster(`Screen ${screen.id} frame`, next);
        if (next.width === currentWidth && next.height === currentHeight) {
          fillRasterRgba(next, dataView);
          currentMap.needsUpdate = true;
        } else {
          const prev = currentMap;
          currentWidth = next.width;
          currentHeight = next.height;
          rgba = new Uint8ClampedArray(currentWidth * currentHeight * 4);
          dataView = new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
          fillRasterRgba(next, dataView);
          currentMap = createScreenTexture(dataView, currentWidth, currentHeight, filter);
          material.map = currentMap;
          material.emissiveMap = currentMap;
          material.needsUpdate = true;
          prev.dispose();
        }
        hasFrame = true;
        version += 1;
        emitter.fire();
        this.invalidate();
      },
      presentRect: (x, y, patch) => {
        checkScreenRaster(`Screen ${screen.id} rect`, patch);
        if (
          !Number.isInteger(x) ||
          !Number.isInteger(y) ||
          x < 0 ||
          y < 0 ||
          x + patch.width > currentWidth ||
          y + patch.height > currentHeight
        ) {
          throw new Error(
            `Screen ${screen.id} presentRect (${x}, ${y}, ${patch.width}x${patch.height}) is out of bounds (${currentWidth}x${currentHeight})`,
          );
        }
        blitRasterRect(rgba, currentWidth, x, y, patch);
        currentMap.needsUpdate = true;
        hasFrame = true;
        version += 1;
        emitter.fire();
        this.invalidate();
      },
      setBrightness: (next) => {
        brightness = Number.isFinite(next) ? Math.max(0, next) : 0;
        material.emissiveIntensity = brightness;
        version += 1;
        emitter.fire();
        this.invalidate();
      },
      clear: () => {
        fillRgbaBackground(rgba, bgRgba);
        currentMap.needsUpdate = true;
        hasFrame = false;
        version += 1;
        emitter.fire();
        this.invalidate();
      },
    };
  }

  addTouchSurface(id: string, surface: View3DTouchSurface): View3DTouchSurfaceHandle {
    const frame = this.#ensure(id);
    const emitter = new Emitter<View3DTouchEvent>();
    frame.touchSurfaceEmitters.push(emitter);
    let quadMesh: Mesh | undefined;
    if (surface.node === undefined) {
      const [widthMm, heightMm] = surface.sizeMm!;
      const hw = widthMm / 2;
      const hh = heightMm / 2;
      const geometry = new BufferGeometry();
      geometry.setAttribute(
        'position',
        new Float32BufferAttribute([-hw, hh, 0, hw, hh, 0, hw, -hh, 0, -hw, -hh, 0], 3),
      );
      geometry.setAttribute(
        'normal',
        new Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 3),
      );
      geometry.setAttribute('uv', new Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
      geometry.setIndex([0, 3, 2, 0, 2, 1]);
      const material = new MeshBasicMaterial({
        side: FrontSide,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        colorWrite: false,
      });
      quadMesh = new Mesh(geometry, material);
      quadMesh.userData.isTouchSurfacePickArea = true;
      quadMesh.userData.view3dTouchSurfaceId = surface.id;
      applyPose(quadMesh, surface.pose);
    }

    const live: Scene3DLiveTouchSurface = {
      instanceId: id,
      surface,
      emit: (event) => emitter.fire(event),
    };
    const entry: PendingTouchSurfaceEntry = {
      live,
      quadMesh,
      pickMeshes: quadMesh === undefined ? [] : [quadMesh],
    };
    frame.touchSurfaces.push(entry);

    return {
      onDidTouch: emitter.event,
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
    for (const emitter of frame.screenEmitters) emitter.dispose();
    frame.screenEmitters.length = 0;
    for (const emitter of frame.touchSurfaceEmitters) emitter.dispose();
    frame.touchSurfaceEmitters.length = 0;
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
    this.#screensChanged.fire();
    this.invalidate();
  }

  place(placement: View3DPlacement): void {
    const frame = this.#ensure(placement.instanceId);
    this.placements.set(placement.instanceId, placement);
    for (const body of placement.bodies) {
      const group = new Group();
      applyPose(group, body.pose);
      if (body.initiallyActive === false) {
        group.visible = false;
      }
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
          const byNodeId: Object3D | undefined =
            cursor === frame.root
              ? frame.nodes.find((entry) => entry.node.userData.view3dNodeId === seg)?.node
              : undefined;
          cursor = byNodeId ?? cursor.getObjectByName(seg);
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
    for (const entry of frame.screens) {
      const body = entry.live.screen.body;
      const parent = body === undefined ? frame.root : frame.bodies.get(body);
      if (parent === undefined) {
        throw new Error(`找不到屏幕 ${entry.live.screen.id} 所属刚体 ${body}`);
      }
      if (entry.quadMesh !== undefined) {
        parent.add(entry.quadMesh);
        this.#screenLookup.set(entry.quadMesh, entry.live);
      } else if (entry.live.screen.node !== undefined) {
        const target = resolveNamedNode(entry.live.screen.node);
        if (target === undefined) {
          throw new Error(`找不到屏幕 ${entry.live.screen.id} 关联节点 ${entry.live.screen.node}`);
        }
        const boundMeshes: Mesh[] = [];
        target.traverse((object) => {
          if (object instanceof Mesh && object.geometry.getAttribute('uv') !== undefined) {
            boundMeshes.push(object);
          }
        });
        if (boundMeshes.length === 0) {
          throw new Error(
            `屏幕 ${entry.live.screen.id} 关联节点 ${entry.live.screen.node} 缺少带 UV 的网格`,
          );
        }
        for (const mesh of boundMeshes) {
          for (const prevMat of meshMaterials(mesh)) {
            for (const value of Object.values(prevMat)) {
              if (
                value instanceof Texture &&
                !sharedGlbAssets.has(value) &&
                value !== sharedLedHaloTexture
              ) {
                value.dispose();
              }
            }
            prevMat.dispose();
          }
          mesh.material = entry.material;
          this.#screenLookup.set(mesh, entry.live);
        }
      }
    }
    if (frame.screens.length > 0) {
      this.#screensChanged.fire();
    }
    for (const entry of frame.touchSurfaces) {
      const body = entry.live.surface.body;
      const parent = body === undefined ? frame.root : frame.bodies.get(body);
      if (parent === undefined) {
        throw new Error(`找不到触摸表面 ${entry.live.surface.id} 所属刚体 ${body}`);
      }
      if (entry.quadMesh !== undefined) {
        parent.add(entry.quadMesh);
        this.#touchSurfaceLookup.set(entry.quadMesh, entry);
      } else if (entry.live.surface.node !== undefined) {
        const target = resolveNamedNode(entry.live.surface.node);
        if (target === undefined) {
          throw new Error(
            `找不到触摸表面 ${entry.live.surface.id} 关联节点 ${entry.live.surface.node}`,
          );
        }
        entry.pickMeshes.length = 0;
        target.traverse((object) => {
          if (object instanceof Mesh && object.geometry.getAttribute('uv') !== undefined) {
            entry.pickMeshes.push(object);
            this.#touchSurfaceLookup.set(object, entry);
          }
        });
        if (entry.pickMeshes.length === 0) {
          throw new Error(
            `触摸表面 ${entry.live.surface.id} 关联节点 ${entry.live.surface.node} 缺少带 UV 的网格`,
          );
        }
      }
    }
  }

  dispose(): void {
    for (const frame of this.#frames.values()) {
      for (const emitter of frame.controlEmitters) emitter.dispose();
      frame.controlEmitters.length = 0;
      for (const emitter of frame.screenEmitters) emitter.dispose();
      frame.screenEmitters.length = 0;
      for (const emitter of frame.touchSurfaceEmitters) emitter.dispose();
      frame.touchSurfaceEmitters.length = 0;
    }
    this.#screensChanged.dispose();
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

function createScreenTexture(
  data: Uint8Array<ArrayBuffer>,
  width: number,
  height: number,
  filter: 'nearest' | 'linear',
): DataTexture {
  const texture = new DataTexture(data, width, height, RGBAFormat);
  texture.flipY = false;
  texture.colorSpace = SRGBColorSpace;
  texture.wrapS = ClampToEdgeWrapping;
  texture.wrapT = ClampToEdgeWrapping;
  if (filter === 'nearest') {
    texture.magFilter = NearestFilter;
    texture.minFilter = NearestFilter;
    texture.generateMipmaps = false;
  } else {
    texture.magFilter = LinearFilter;
    texture.minFilter = LinearMipmapLinearFilter;
    texture.generateMipmaps = true;
  }
  texture.needsUpdate = true;
  return texture;
}

function parseHexColorRgba(hex: string | undefined): readonly [number, number, number, number] {
  if (hex === undefined || !/^#[0-9a-f]{6}$/i.test(hex)) return [11, 17, 27, 255];
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
    255,
  ];
}

function fillRgbaBackground(
  target: Uint8ClampedArray,
  rgba: readonly [number, number, number, number],
): void {
  const [r, g, b, a] = rgba;
  for (let i = 0; i < target.length; i += 4) {
    target[i] = r;
    target[i + 1] = g;
    target[i + 2] = b;
    target[i + 3] = a;
  }
}

function blitRasterRect(
  dst: Uint8ClampedArray,
  dstWidth: number,
  x: number,
  y: number,
  src: View3DRasterTexture,
): void {
  const srcWidth = src.width;
  const srcHeight = src.height;
  if (src.format === 'rgba') {
    for (let row = 0; row < srcHeight; row += 1) {
      const srcStart = row * srcWidth * 4;
      const dstStart = ((y + row) * dstWidth + x) * 4;
      dst.set(src.data.subarray(srcStart, srcStart + srcWidth * 4), dstStart);
    }
    return;
  }
  for (let row = 0; row < srcHeight; row += 1) {
    const srcRow = row * srcWidth;
    const dstRow = ((y + row) * dstWidth + x) * 4;
    for (let col = 0; col < srcWidth; col += 1) {
      const g = src.data[srcRow + col] ?? 0;
      const p = dstRow + col * 4;
      dst[p] = g;
      dst[p + 1] = g;
      dst[p + 2] = g;
      dst[p + 3] = 255;
    }
  }
}

function checkScreenRaster(label: string, texture: View3DRasterTexture): void {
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
