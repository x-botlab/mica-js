import type { Disposable, Event } from '@mica-js/core/lifecycle';
import type {
  DeviceRegistry,
  InstanceViewLayout,
  PropertyValue,
  UnifiedDeviceManifest,
} from '@mica-js/document/fused';
import type {
  Scene3DDocument,
  Scene3DEditorState,
  Scene3DMount,
  Scene3DPose,
} from '@mica-js/document/scene-3d';
import type {
  WidgetAudioApi,
  WidgetAudioEndReason,
  WidgetAudioEnded,
  WidgetAudioFormat,
  WidgetAudioRampOptions,
  WidgetAudioState,
  WidgetAudioStopOptions,
  WidgetAudioStream,
  WidgetAudioStreamOptions,
  WidgetAudioStreamState,
  WidgetAudioStreamStatus,
  WidgetAudioTone,
  WidgetAudioToneOptions,
  WidgetAudioVoice,
  WidgetAudioVoiceSettings,
  WidgetOscillatorType,
} from '@mica-js/widget/author';
import type { RuntimeModelClient } from '../fused/models.js';
import type { ProgramSources } from '../fused/program.js';
import type { DiskReader, ResourceResolver } from '../fused/properties.js';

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
  /** Initial runtime activation state (defaults to `true`; `false` implies `controllable: true`). */
  readonly initiallyActive?: boolean;
  /** Allows the owning model to mutate/read this free dynamic root body at runtime (RFC 0040). */
  readonly controllable?: boolean;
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

/**
 * Headless 2D raster texture shared by visual meshes and optical `sampleRay` surfaces.
 *
 * Row `0` corresponds to `v = 0` (local `-Z` on a `+Y` surface) and column `0` to `u = 0` (`-X`).
 */
export interface View3DRasterTexture {
  readonly width: number;
  readonly height: number;
  readonly format: 'gray' | 'rgba';
  readonly data: Uint8Array;
}

/** Optical surface attributes sampled at hit points on a collider (e.g. line-following tracks). */
export interface View3DOpticalSurface {
  /** Uniform diffuse reflectance `[0, 1]`; also acts as fallback when `map` is absent or transparent. */
  readonly reflectance?: number;
  /** Uniform `#rrggbb` color; also acts as fallback when `map` is absent, transparent or out of bounds. */
  readonly color?: string;
  /** Raster reflectance / RGBA bitmap mapped across `sizeMm` in the collider's local XZ plane. */
  readonly map?: View3DRasterTexture;
  /** Physical `[widthMm, depthMm]` footprint for UV mapping; defaults to `[2 * halfExtentsMm[0], 2 * halfExtentsMm[2]]` for boxes. */
  readonly sizeMm?: readonly [number, number];
}

export interface View3DCollider {
  readonly id: string;
  readonly body?: string;
  readonly pose?: Scene3DPose;
  readonly shape: View3DColliderShape;
  readonly material?: View3DPhysicsMaterial;
  readonly surface?: View3DOpticalSurface;
  readonly collisionGroup?: number;
  readonly collisionMask?: number;
}

export interface View3DJoint {
  readonly id: string;
  readonly parentBody: string;
  readonly childBody: string;
  readonly kind: 'fixed' | 'hinge' | 'slide' | 'ball';
  /** Joint frame in parent-body coordinates. Hinges rotate about local +Z; slides translate along +Z. */
  readonly localPose: Scene3DPose;
  /** Joint limits [min, max] in rad (hinge/ball) or mm (slide). */
  readonly limits?: readonly [number, number];
  /** Viscous joint damping (>= 0). */
  readonly damping?: number;
  /** Dry Coulomb friction loss (>= 0). */
  readonly frictionLoss?: number;
  /** Reflected rotor/gearbox armature inertia (>= 0). */
  readonly armature?: number;
  /** Linear joint spring stiffness (>= 0; Nm/rad for hinge/ball, N/m for slide). */
  readonly stiffness?: number;
  /** Equilibrium rest position for spring stiffness (rad for hinge, mm for slide). */
  readonly springRef?: number;
}

export interface View3DEqualityConstraint {
  readonly id: string;
  readonly kind: 'connect' | 'weld';
  readonly bodyA: string;
  readonly bodyB: string;
  /** Shared anchor point in bodyA coordinates (mm), used for `connect` constraints. */
  readonly anchorMm?: View3DPoint;
  /** Target relative pose of bodyB in bodyA frame, used for `weld` constraints. */
  readonly relPose?: Scene3DPose;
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

export interface View3DMagneticPath {
  readonly id: string;
  readonly body?: string;
  readonly channel: string;
  readonly pointsMm: readonly View3DPoint[];
  readonly closed?: boolean;
  readonly currentA: number;
}

export interface View3DMagnet {
  readonly id: string;
  readonly body?: string;
  readonly channel?: string;
  readonly pose: Scene3DPose;
  /** Magnetic dipole moment `[mx, my, mz]` in A·m² relative to the referenced frame. */
  readonly momentAm2: readonly [number, number, number];
}

export interface View3DMagneticSensor {
  readonly id: string;
  readonly body?: string;
  readonly pose: Scene3DPose;
  readonly channel?: string;
  readonly includeEarthField?: boolean;
  readonly noiseStdUt?: number;
}

export interface View3DGnss {
  readonly id: string;
  readonly body?: string;
  readonly pose: Scene3DPose;
  readonly horizontalStdM?: number;
  readonly verticalStdM?: number;
  readonly velocityStdMS?: number;
  readonly driftTauSec?: number;
  readonly skyOcclusion?: boolean;
}

export type View3DCameraFormat = 'gray' | 'rgb' | 'depth';

export type View3DCameraFovAxis = 'vertical' | 'horizontal' | 'diagonal';

export type View3DCameraLensModel = 'pinhole' | 'brown-conrady' | 'fisheye';

export interface View3DCameraLens {
  /** Optical projection model (defaults to `'pinhole'`). */
  readonly model?: View3DCameraLensModel;
  /** Reference axis for `fovDeg` (defaults to `'vertical'`). OpenCV-compatible focal length: `f = halfRef / s`. */
  readonly fovAxis?: View3DCameraFovAxis;
  /** Radial distortion (`brown-conrady`: `k1, k2, k3`) or Kannala-Brandt fisheye coefficients (`k1..k4`), OpenCV sign convention. */
  readonly k1?: number;
  readonly k2?: number;
  readonly k3?: number;
  readonly k4?: number;
  /** Tangential distortion coefficients (`brown-conrady` only, OpenCV `p1, p2`). */
  readonly p1?: number;
  readonly p2?: number;
  /** Principal point offset normalized by image dimensions `[dx, dy]` in `[-0.5, 0.5]` (defaults to `[0, 0]`, +x right, +y down). */
  readonly principalOffset?: readonly [number, number];
  /** Radial vignetting strength in `[0, 1]` centered at the principal point and normalized by `hypot(w/2, h/2)` (`depth` unaffected). */
  readonly vignette?: number;
  /** Deterministic Gaussian readout noise std dev in 8-bit intensity space (`>= 0`, `gray` luma / `rgb` per-channel; `depth` & invalid pixels unaffected). */
  readonly noiseStd?: number;
  /** Masks pixels outside the inscribed image circle centered at the principal point (radius `min(w, h) / 2`) to black / `farMm` (defaults to `false`). */
  readonly circularMask?: boolean;
}

export interface View3DCamera {
  readonly id: string;
  readonly body?: string;
  readonly pose: Scene3DPose;
  readonly width: number;
  readonly height: number;
  readonly fovDeg?: number;
  readonly nearMm?: number;
  readonly farMm?: number;
  readonly format?: View3DCameraFormat;
  readonly lens?: View3DCameraLens;
}

export interface View3DRayArray {
  readonly id: string;
  readonly body?: string;
  readonly pose: Scene3DPose;
  /** Horizontal scan angles around local +Y (deg; 0° points along local +Z). */
  readonly azimuthDeg: readonly number[];
  /** Vertical elevation angles (deg; defaults to `[0]`). */
  readonly elevationDeg?: readonly number[];
  readonly maxRangeMm: number;
  readonly noiseStdMm?: number;
}

export interface View3DForceTorqueSensor {
  readonly id: string;
  readonly body?: string;
  readonly pose: Scene3DPose;
  readonly noise?: {
    readonly forceStdN?: number;
    readonly torqueStdNm?: number;
  };
}

export interface View3DDynamicWeld {
  readonly id: string;
  readonly body?: string;
  readonly pose: Scene3DPose;
  readonly maxDistanceMm?: number;
  /** Flush attach surface-distance threshold in mm (defaults to `6` when `pullForceN > 0`, or `maxDistanceMm` when `pullForceN === 0`). */
  readonly attachDistanceMm?: number;
  /** Maximum magnetic pull force in Newtons during approach (defaults to `8`; set `0` for immediate in-place weld). */
  readonly pullForceN?: number;
  /** Relative approach velocity damping in N·s/m during pull phase (defaults to `4`). */
  readonly pullDamping?: number;
}

export type View3DScalarFalloff = 'inverseSquare' | 'gaussian' | 'linear';

export interface View3DScalarSource {
  readonly id: string;
  readonly body?: string;
  readonly channel: string;
  readonly pose: Scene3DPose;
  readonly intensity: number;
  readonly falloff?: View3DScalarFalloff;
  readonly radiusMm?: number;
}

export interface View3DScalarSensor {
  readonly id: string;
  readonly body?: string;
  readonly channel: string;
  readonly pose: Scene3DPose;
  readonly ambient?: number;
  readonly noiseStd?: number;
}

export interface View3DBeacon {
  readonly id: string;
  readonly body?: string;
  readonly channel?: string;
  readonly pose: Scene3DPose;
  readonly txPowerDbm?: number;
  readonly pathLossExp?: number;
}

export interface View3DBeaconReceiver {
  readonly id: string;
  readonly body?: string;
  readonly channel?: string;
  readonly pose: Scene3DPose;
  readonly maxRangeMm?: number;
  readonly rangeNoiseStdMm?: number;
  readonly checkLos?: boolean;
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
  readonly uvs?: readonly (readonly [number, number])[];
  readonly texture?: View3DRasterTexture;
}

export interface View3DGlb extends View3DNode {
  readonly src: string;
}

export interface View3DNodeHandle {
  /** Updates the node, or a named mesh inside its GLB. */
  setEmissive(intensity: number, nodeName?: string): void;
  /** Updates the pixels of a mesh created with `texture` at runtime. */
  updateTexture(texture: View3DRasterTexture): void;
}

export interface View3DLed {
  readonly id: string;
  readonly body?: string;
  /** Optional named GLB/mesh node whose emissive core and halo center track this LED. */
  readonly node?: string;
  /** Local emitter pose (required when `node` is omitted; optional offset when `node` is given). */
  readonly pose?: Scene3DPose;
  /** Default `#rrggbb` color. */
  readonly color: string;
  /** Halo radius in millimetres (defaults to `4.5`). */
  readonly radiusMm?: number;
  /** Initial normalized intensity `>= 0` (defaults to `0`). */
  readonly initialIntensity?: number;
}

export interface View3DLedHandle {
  /** Sets normalized intensity (`0` = off, `1` = nominal full brightness, `> 1` = overdrive) and optional `#rrggbb` color. */
  set(intensity: number, color?: string): void;
}

export interface View3DControlBase {
  readonly id: string;
  readonly label?: string;
  readonly body?: string;
  readonly node?: string;
  readonly pose?: Scene3DPose;
  readonly radiusMm?: number;
  readonly defaultValue?: number;
  readonly formatValue?: (value: number) => string;
}

export interface View3DKnobControl extends View3DControlBase {
  readonly kind: 'knob';
  /** Local rotation axis (defaults to `[0, 1, 0]`). */
  readonly axis?: readonly [number, number, number];
  /** Angle sweep in degrees from `value = 0` to `value = 1` (defaults to `[-135, 135]`). */
  readonly angleRangeDeg?: readonly [number, number];
  /** Unlimited rotary encoder mode emitting integer step counts instead of clamping `[0, 1]`. */
  readonly continuous?: boolean;
  /** Quantized detent count (>= 2); also sets steps per revolution when `continuous` is true. */
  readonly steps?: number;
}

export interface View3DButtonControl extends View3DControlBase {
  readonly kind: 'button' | 'toggle';
  /** Local displacement in millimetres applied while active (`value = 1`). */
  readonly travelMm?: readonly [number, number, number];
}

export type View3DControl = View3DKnobControl | View3DButtonControl;

export interface View3DControlChangeEvent {
  readonly value: number;
  readonly delta: number;
}

export interface View3DControlHandle {
  readonly value: number;
  setValue(value: number): void;
  readonly onDidChange: Event<View3DControlChangeEvent>;
}

export type View3DScreenFilter = 'nearest' | 'linear';
export type View3DScreenRotationDeg = 0 | 90 | 180 | 270;

export interface View3DScreenDescriptor {
  readonly id: string;
  /** Editor panel title; defaults to `id`. */
  readonly label?: string;
  readonly body?: string;
  /** Existing `addMesh` ID or GLB node path (`/`-separated) whose mesh carries UVs. */
  readonly node?: string;
  /** Local pose (XY plane, +Z normal) when generating a standalone screen quad. */
  readonly pose?: Scene3DPose;
  /** Physical `[widthMm, heightMm]` size when generating a standalone screen quad. */
  readonly sizeMm?: readonly [widthMm: number, heightMm: number];
  /** Native logical pixel width (`1..4096`). */
  readonly width: number;
  /** Native logical pixel height (`1..4096`). */
  readonly height: number;
  /** Texture sampling filter (`'nearest'` by default for crisp pixel screens). */
  readonly filter?: View3DScreenFilter;
  /** Initial backlight/emissive intensity (`>= 0`, defaults to `1`; `0` = off). */
  readonly brightness?: number;
  /** Fallback `#rrggbb` color when cleared or unlit (defaults to `'#0b111b'`). */
  readonly backgroundColor?: string;
  /** Optional display aspect ratio override (`width / height`) for 2D mirror presentation. */
  readonly aspectRatio?: number;
  /** Optional clockwise rotation in degrees (`0 | 90 | 180 | 270`) for 2D mirror presentation. */
  readonly rotationDeg?: View3DScreenRotationDeg;
}

export interface View3DScreen extends View3DScreenDescriptor {
  /** Optional initial raster frame displayed before simulation updates arrive. */
  readonly initialFrame?: View3DRasterTexture;
}

export interface View3DScreenHandle {
  /** Presents a full raster frame (`rgba` or `gray`). */
  present(frame: View3DRasterTexture): void;
  /** Updates a sub-rectangle at `(x, y)` inside the current screen dimensions. */
  presentRect(x: number, y: number, frame: View3DRasterTexture): void;
  /** Updates backlight/emissive intensity (`>= 0`). */
  setBrightness(brightness: number): void;
  /** Clears the screen back to its `backgroundColor`. */
  clear(): void;
}

export type View3DTouchPhase = 'down' | 'move' | 'up' | 'cancel';

export interface View3DTouchSurface {
  readonly id: string;
  readonly label?: string;
  readonly body?: string;
  /** Existing `addMesh` ID or GLB node path (`/`-separated) whose mesh carries UVs. */
  readonly node?: string;
  /** Local pose (XY plane, +Z normal) when generating a standalone touch rectangle. */
  readonly pose?: Scene3DPose;
  /** Physical `[widthMm, heightMm]` size when generating a standalone touch rectangle. */
  readonly sizeMm?: readonly [widthMm: number, heightMm: number];
  /** Emits continuous `move` events while dragging after `down` (defaults to `false`). */
  readonly trackMove?: boolean;
}

export interface View3DTouchEvent {
  readonly phase: View3DTouchPhase;
  /** Normalized surface coordinate in `[0, 1]`: `u` left-to-right, `v` top-to-bottom. */
  readonly u: number;
  readonly v: number;
  /** Hit point in touch surface local coordinates (mm). */
  readonly localPointMm: readonly [number, number, number];
  /** Hit point in owning instance root coordinates (mm). */
  readonly instancePointMm: readonly [number, number, number];
}

export interface View3DTouchSurfaceHandle {
  readonly onDidTouch: Event<View3DTouchEvent>;
}

export type View3DOptionalPose<T extends { readonly pose: Scene3DPose }> = Omit<T, 'pose'> & {
  readonly pose?: Scene3DPose;
};

export type View3DJointInput = Omit<View3DJoint, 'localPose'> & {
  readonly localPose?: Scene3DPose;
};

export interface View3DContext {
  readonly props: Readonly<Record<string, unknown>>;
  readAsset(path: string): Promise<Uint8Array>;
  addBody(body: View3DOptionalPose<View3DBody>): void;
  addCollider(collider: View3DCollider): void;
  addJoint(joint: View3DJointInput): void;
  addActuator(actuator: View3DActuator): void;
  addConnector(connector: View3DOptionalPose<View3DConnector>): void;
  addContact(contact: View3DContact): void;
  addPinReference(reference: View3DPinReference): void;
  addSnapSurface(surface: View3DOptionalPose<View3DSnapSurface>): void;
  addSampleRay(ray: View3DOptionalPose<View3DSampleRay>): void;
  addImu(imu: View3DOptionalPose<View3DImu>): void;
  addEncoder(encoder: View3DEncoder): void;
  addContactSensor(sensor: View3DContactSensor): void;
  addMagneticPath(path: View3DMagneticPath): void;
  addMagnet(magnet: View3DOptionalPose<View3DMagnet>): void;
  addMagneticSensor(sensor: View3DOptionalPose<View3DMagneticSensor>): void;
  addGnss(gnss: View3DOptionalPose<View3DGnss>): void;
  addCamera(camera: View3DOptionalPose<View3DCamera>): void;
  addEqualityConstraint(constraint: View3DEqualityConstraint): void;
  addRayArray(array: View3DOptionalPose<View3DRayArray>): void;
  addForceTorqueSensor(sensor: View3DOptionalPose<View3DForceTorqueSensor>): void;
  addDynamicWeld(weld: View3DOptionalPose<View3DDynamicWeld>): void;
  addScalarSource(source: View3DOptionalPose<View3DScalarSource>): void;
  addScalarSensor(sensor: View3DOptionalPose<View3DScalarSensor>): void;
  addBeacon(beacon: View3DOptionalPose<View3DBeacon>): void;
  addBeaconReceiver(receiver: View3DOptionalPose<View3DBeaconReceiver>): void;
  addMesh(mesh: View3DMesh): View3DNodeHandle;
  loadGlb(glb: View3DGlb): Promise<View3DNodeHandle>;
  addLed(led: View3DLed): View3DLedHandle;
  addControl(control: View3DControl): View3DControlHandle;
  addScreen(screen: View3DScreen): View3DScreenHandle;
  addTouchSurface(surface: View3DTouchSurface): View3DTouchSurfaceHandle;
}

export type {
  WidgetAudioEndReason as View3DAudioEndReason,
  WidgetAudioEnded as View3DAudioEnded,
  WidgetAudioFormat as View3DAudioFormat,
  WidgetAudioRampOptions as View3DAudioRampOptions,
  WidgetAudioState as View3DAudioState,
  WidgetAudioStopOptions as View3DAudioStopOptions,
  WidgetAudioStreamOptions as View3DAudioStreamOptions,
  WidgetAudioStreamState as View3DAudioStreamState,
  WidgetAudioStreamStatus as View3DAudioStreamStatus,
  WidgetAudioTone as View3DAudioTone,
  WidgetAudioToneOptions as View3DAudioToneOptions,
  WidgetAudioVoice as View3DAudioVoice,
  WidgetAudioVoiceSettings as View3DAudioVoiceSettings,
  WidgetOscillatorType as View3DOscillatorType,
};

export interface View3DAudioStream extends Omit<WidgetAudioStream, 'onDrain' | 'onStatus'> {
  readonly onDidDrain: Event<void>;
  readonly onDidChangeStatus: Event<WidgetAudioStreamStatus>;
}

/** Per-instance runtime audio API matching 2D fused widgets (standard stereo output). */
export interface View3DAudio extends Omit<WidgetAudioApi, 'onStateChange' | 'createStream'> {
  readonly onDidChangeState: Event<WidgetAudioState>;
  createStream(options: WidgetAudioStreamOptions): View3DAudioStream;
}

export interface View3DAudioHandle extends Disposable {
  readonly audio: View3DAudio;
}

export interface View3DInitializeContext {
  readonly model: RuntimeModelClient | undefined;
  readonly audio: View3DAudio;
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
  readonly magneticPaths?: readonly View3DMagneticPath[];
  readonly magnets?: readonly View3DMagnet[];
  readonly magneticSensors?: readonly View3DMagneticSensor[];
  readonly gnssSensors?: readonly View3DGnss[];
  readonly cameras?: readonly View3DCamera[];
  readonly equalityConstraints?: readonly View3DEqualityConstraint[];
  readonly rayArrays?: readonly View3DRayArray[];
  readonly forceTorqueSensors?: readonly View3DForceTorqueSensor[];
  readonly dynamicWelds?: readonly View3DDynamicWeld[];
  readonly scalarSources?: readonly View3DScalarSource[];
  readonly scalarSensors?: readonly View3DScalarSensor[];
  readonly beacons?: readonly View3DBeacon[];
  readonly beaconReceivers?: readonly View3DBeaconReceiver[];
  readonly screens?: readonly View3DScreenDescriptor[];
  readonly touchSurfaces?: readonly View3DTouchSurface[];
}

/** Off-scene renderer workspace. Spatial values use mm except GLB geometry, which uses metres. */
export interface View3DRenderScene extends Disposable {
  addMesh(instanceId: string, mesh: View3DMesh): View3DNodeHandle;
  loadGlb(instanceId: string, glb: View3DGlb, bytes: Uint8Array): Promise<View3DNodeHandle>;
  addLed?(instanceId: string, led: View3DLed): View3DLedHandle;
  addControl?(instanceId: string, control: View3DControl): View3DControlHandle;
  addScreen?(instanceId: string, screen: View3DScreen): View3DScreenHandle;
  addTouchSurface?(instanceId: string, surface: View3DTouchSurface): View3DTouchSurfaceHandle;
  /** Attaches an instance to the scene or to its parent's already registered frame. */
  place(placement: View3DPlacement): void;
  /** Updates an existing instance's world or mount-relative pose without rebuilding meshes. */
  updatePlacement?(placement: View3DPlacement): void;
  /** Disposes and detaches a single instance's nodes and subscriptions from the scene. */
  removeInstance?(instanceId: string): void;
}

export interface View3DSessionOptions<S extends View3DRenderScene> {
  readonly document: Scene3DDocument;
  readonly registry: DeviceRegistry;
  /** Executes verified source in the host's chosen module environment. Verification checks identity, not trust. */
  readonly loadModule: (source: Uint8Array) => Promise<unknown>;
  readonly createRenderScene: () => S;
  readonly resolveResource?: ResourceResolver;
  readonly readDisk?: DiskReader;
  readonly programs?: ProgramSources;
  readonly openAudio?: (instanceId: string) => View3DAudioHandle | Promise<View3DAudioHandle>;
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
  getPackagePaths(instanceId: string): readonly string[];
  setViewLayout(instanceId: string, layout: InstanceViewLayout | undefined): void;
  setEditorState(editor: Scene3DEditorState | undefined): void;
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
