import type { Disposable, Event } from '@mica-js/core/lifecycle';
import type { DeviceRegistry, PropertyValue, UnifiedDeviceManifest } from '@mica-js/document/fused';
import type { Scene3DDocument, Scene3DMount, Scene3DPose } from '@mica-js/document/scene-3d';
import type { RuntimeModelClient } from '../fused/models.js';
import type { ProgramSources } from '../fused/program.js';
import type { ResourceResolver } from '../fused/properties.js';

export type View3DPoint = Scene3DPose['positionMm'];

export interface View3DBody {
  readonly id: string;
  readonly pose: Scene3DPose;
  readonly kind: 'fixed' | 'dynamic';
  /** Mass in kilograms for dynamic bodies; omitted bodies integrate mass from colliders. */
  readonly massKg?: number;
  /** Body-local center of mass in millimetres; omitted centers are computed from colliders. */
  readonly comMm?: View3DPoint;
  /** Principal moments of inertia [Ixx, Iyy, Izz] in kg·mm²; omitted values come from colliders. */
  readonly inertiaKgMm2?: readonly [number, number, number];
}

export type View3DColliderShape =
  | { readonly type: 'box'; readonly halfExtentsMm: readonly [number, number, number] }
  | { readonly type: 'cylinder'; readonly radiusMm: number; readonly halfLengthMm: number }
  | { readonly type: 'sphere'; readonly radiusMm: number }
  | { readonly type: 'capsule'; readonly radiusMm: number; readonly halfLengthMm: number }
  | { readonly type: 'convexHull'; readonly verticesMm: readonly View3DPoint[] };

export interface View3DPhysicsMaterial {
  /** [sliding, torsional?, rolling?] friction coefficients. */
  readonly friction?:
    | readonly [sliding: number]
    | readonly [sliding: number, torsional: number]
    | readonly [sliding: number, torsional: number, rolling: number];
  /** Coefficient of restitution in [0, 1]. */
  readonly restitution?: number;
  /** Material density in kg/m³. */
  readonly densityKgM3?: number;
}

export interface View3DCollider {
  readonly id: string;
  readonly body?: string;
  readonly pose?: Scene3DPose;
  readonly shape: View3DColliderShape;
  readonly material?: View3DPhysicsMaterial;
  readonly collisionGroup?: number;
  readonly collisionMask?: number;
}

export interface View3DJoint {
  readonly id: string;
  readonly parentBody: string;
  readonly childBody: string;
  readonly kind: 'fixed' | 'hinge' | 'slide';
  /** Joint frame in parent-body coordinates. Hinges rotate about local +Z; slides translate along +Z. */
  readonly localPose: Scene3DPose;
  /** Joint limits [min, max] in rad (hinge) or mm (slide). */
  readonly limits?: readonly [number, number];
  /** Viscous joint damping (>= 0). */
  readonly damping?: number;
  /** Dry Coulomb friction loss (>= 0). */
  readonly frictionLoss?: number;
  /** Reflected rotor/gearbox armature inertia (>= 0). */
  readonly armature?: number;
}

export interface View3DActuator {
  readonly id: string;
  readonly joint: string;
  readonly mode?: 'torque' | 'velocity' | 'position';
  readonly maxEffort?: number;
  readonly kp?: number;
  readonly kv?: number;
  readonly gear?: number;
}

export interface View3DImu {
  readonly id: string;
  readonly body?: string;
  /** Sensor local frame; upright resting posture outputs +9806.65 mm/s² along local +Y. */
  readonly pose: Scene3DPose;
  readonly noise?: {
    readonly accelStdMmS2?: number;
    readonly gyroStdRadS?: number;
  };
}

export interface View3DEncoder {
  readonly id: string;
  readonly joint: string;
}

export interface View3DContactSensor {
  readonly id: string;
  readonly collider: string;
}

/** A connector or pad row; its frame is in body/root coordinates and local +Z is the exit direction. */
export interface View3DConnector {
  readonly id: string;
  readonly kind: string;
  readonly body?: string;
  readonly pose: Scene3DPose;
}

export interface View3DContact {
  readonly id: string;
  /** Connector that positions this contact; omitted contacts sit directly in the body/root frame. */
  readonly connector?: string;
  readonly body?: string;
  readonly positionMm: View3DPoint;
  /** Device pin reached by this pad; omitted for pads used only for physical routing. */
  readonly pinId?: string;
  /** Optional ideal DC voltage reference (V relative to global GND = 0 V) anchored on this contact. */
  readonly voltage?: number;
}

export interface View3DPinReference {
  readonly pinId: string;
  readonly voltage: number;
}

export interface View3DSnapSurface {
  readonly id: string;
  readonly body?: string;
  /** Local XY plane, with +Z as its outward normal. */
  readonly pose: Scene3DPose;
  readonly sizeMm: readonly [width: number, height: number];
}

export interface View3DSampleRay {
  readonly id: string;
  readonly body?: string;
  /** Ray origin and orientation in the referenced frame. The ray points along local +Z. */
  readonly pose: Scene3DPose;
  readonly lengthMm: number;
}

export interface View3DNode {
  readonly id: string;
  readonly body?: string;
  readonly pose?: Scene3DPose;
}

export interface View3DMesh extends View3DNode {
  readonly verticesMm: readonly View3DPoint[];
  /** Three zero-based vertex indices per triangle. */
  readonly triangles: readonly number[];
  readonly color: string;
}

export interface View3DGlb extends View3DNode {
  readonly src: string;
}

export interface View3DNodeHandle {
  /** Updates the node, or a named mesh inside its GLB. */
  setEmissive(intensity: number, nodeName?: string): void;
}

export interface View3DContext {
  readonly props: Readonly<Record<string, unknown>>;
  readAsset(path: string): Promise<Uint8Array>;
  addBody(body: View3DBody): void;
  addCollider(collider: View3DCollider): void;
  addJoint(joint: View3DJoint): void;
  addActuator(actuator: View3DActuator): void;
  addConnector(connector: View3DConnector): void;
  addContact(contact: View3DContact): void;
  addPinReference(reference: View3DPinReference): void;
  addSnapSurface(surface: View3DSnapSurface): void;
  addSampleRay(ray: View3DSampleRay): void;
  addImu(imu: View3DImu): void;
  addEncoder(encoder: View3DEncoder): void;
  addContactSensor(sensor: View3DContactSensor): void;
  addMesh(mesh: View3DMesh): View3DNodeHandle;
  loadGlb(glb: View3DGlb): Promise<View3DNodeHandle>;
}

export interface View3DInitializeContext {
  readonly model: RuntimeModelClient | undefined;
  track(subscription: Disposable): void;
}

export interface View3DInstance {
  initialize?(ctx: View3DInitializeContext): void | Promise<void>;
  dispose?(): void;
}

export interface View3DModule {
  create(ctx: View3DContext): View3DInstance | Promise<View3DInstance>;
}

export interface View3DPlacement {
  readonly instanceId: string;
  readonly pose: Scene3DPose | undefined;
  readonly mount: Scene3DMount | undefined;
  readonly bodies: readonly View3DBody[];
  readonly colliders: readonly View3DCollider[];
  readonly joints: readonly View3DJoint[];
  readonly actuators: readonly View3DActuator[];
  readonly connectors: readonly View3DConnector[];
  readonly contacts: readonly View3DContact[];
  readonly pinReferences?: readonly View3DPinReference[];
  readonly snapSurfaces: readonly View3DSnapSurface[];
  readonly sampleRays: readonly View3DSampleRay[];
  readonly imus: readonly View3DImu[];
  readonly encoders: readonly View3DEncoder[];
  readonly contactSensors: readonly View3DContactSensor[];
}

/** Off-scene renderer workspace. Spatial values use mm except GLB geometry, which uses metres. */
export interface View3DRenderScene extends Disposable {
  addMesh(instanceId: string, mesh: View3DMesh): View3DNodeHandle;
  loadGlb(instanceId: string, glb: View3DGlb, bytes: Uint8Array): Promise<View3DNodeHandle>;
  /** Attaches an instance to the scene or to its parent's already registered frame. */
  place(placement: View3DPlacement): void;
}

export interface View3DSessionOptions<S extends View3DRenderScene> {
  readonly document: Scene3DDocument;
  readonly registry: DeviceRegistry;
  /** Executes verified source in the host's chosen module environment. Verification checks identity, not trust. */
  readonly loadModule: (source: Uint8Array) => Promise<unknown>;
  readonly createRenderScene: () => S;
  readonly resolveResource?: ResourceResolver;
  readonly programs?: ProgramSources;
  readonly onDiagnostic?: (error: Error) => void;
}

export interface View3DSession<S extends View3DRenderScene> extends Disposable {
  readonly document: Scene3DDocument;
  readonly renderScene: S;
  readonly placements: ReadonlyMap<string, View3DPlacement>;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly onDidChange: Event<void>;
  getManifest(instanceId: string): UnifiedDeviceManifest | undefined;
  replaceDocument(document: Scene3DDocument): Promise<void>;
  undo(): Promise<void>;
  redo(): Promise<void>;
  setProperties(
    instanceId: string,
    overrides: Readonly<Record<string, PropertyValue>>,
  ): Promise<void>;
  /** Rebuilds from the same document and packages after the host has prepared live models. */
  enterRun(getModel: (instanceId: string) => RuntimeModelClient | undefined): Promise<void>;
  restartRun(getModel: (instanceId: string) => RuntimeModelClient | undefined): Promise<void>;
  exitRun(): Promise<void>;
  save(): string;
}
