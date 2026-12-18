/**
 * Author-facing surface of a unified device model (RFC 0021).
 *
 * A model entry is a self-contained module that exports the device `model` IR and a synchronous
 * `create` factory. The factory receives a {@link ModelContext}: the core device context without
 * the legacy topic bridge, plus the resolved property snapshot and the declared event outlets.
 */
import type { TimePs } from '@mica-js/core';
import type { Disposable, Event } from '@mica-js/core/lifecycle';
import type { DeviceIR } from '@mica-js/device-model';
import type { Value, ValueType } from '@mica-js/document/fused';
import type { Scene3DPose } from '@mica-js/document/scene-3d';
import type { ModelDebugTarget } from './debug.js';

/** Declared method map of one model instance. */
export type Methods = Readonly<Record<string, (params: never) => Value>>;
/** Declared parameter value of one method. */
export type Params<F> = F extends (params: infer P) => Value ? P : never;
/** Declared result value of one method. */
export type Result<F> = F extends (params: never) => infer R ? R : never;
/** Host-side projection of {@link Methods}: every call is asynchronous. */
export type AsyncMethods<M extends Methods> = {
  readonly [K in keyof M]: (params: Params<M[K]>) => Promise<Result<M[K]>>;
};

/** Outlet the model fires one declared event payload through. */
export interface ModelEventEmitter<T> {
  /** Delivers an independent snapshot of `value` to the listeners active at that moment. */
  fire(value: T): void;
  /**
   * Delivers `value` after the payload takes ownership of `buffers`.
   *
   * Each buffer must be covered exactly by one `Uint8Array` member of the payload; a successful
   * call hands ownership over through the host transfer hooks.
   */
  fireTransferred(value: T, buffers: readonly ArrayBuffer[]): void;
}

/** Event outlets of a model, keyed by the `model.events` declaration. */
export type ModelEvents<E extends Readonly<Record<string, Value>>> = {
  readonly [K in keyof E]: ModelEventEmitter<E[K]>;
};

/** IMU reading in sensor-local Mica coordinates (RFC 0032). */
export interface ModelImuSample {
  readonly accelMmS2: readonly [number, number, number];
  readonly gyroRadS: readonly [number, number, number];
  readonly orientation: readonly [number, number, number, number];
}

/** Joint encoder reading (RFC 0032). */
export interface ModelEncoderSample {
  readonly position: number;
  readonly velocity: number;
  readonly effort: number;
}

/** Physics raycast hit sample along local +Z (RFC 0032). */
export interface ModelSampleRayHit {
  readonly hit: boolean;
  readonly distanceMm: number;
  readonly normal: readonly [number, number, number];
  /** Diffuse reflectance `[0, 1]` at the hit point, omitted on miss or untextured colliders. */
  readonly reflectance?: number;
  /** Linear-display sRGB `[r, g, b]` channels in `[0, 1]` at the hit point, if declared. */
  readonly color?: readonly [number, number, number];
}

/** Contact sensor reading on a registered collider (RFC 0032). */
export interface ModelContactSample {
  readonly inContact: boolean;
  readonly normalForceN: number;
}

/** 3-axis magnetic flux density reading in sensor-local Mica coordinates (µT). */
export interface ModelMagneticFieldSample {
  /** Magnetic flux density `[Bx, By, Bz]` in sensor-local Mica coordinates (µT). */
  readonly fieldUt: readonly [number, number, number];
  /** Magnitude `|B|` in microtesla (µT). */
  readonly magnitudeUt: number;
}

/** GNSS receiver sample converted into WGS-84 and local ENU coordinates. */
export interface ModelGnssSample {
  readonly fix: 0 | 1 | 2;
  readonly satellites: number;
  readonly hdop: number;
  readonly latDeg: number;
  readonly lonDeg: number;
  readonly altM: number;
  readonly speedMS: number;
  readonly courseDeg: number;
  readonly enuM: readonly [eastM: number, northM: number, upM: number];
}

export type ModelCameraFormat = 'gray' | 'rgb' | 'depth';

/** Rendered virtual camera frame (`gray`: 1B/px, `rgb`: 3B/px, `depth`: Float32 mm). */
export interface ModelCameraFrame {
  readonly width: number;
  readonly height: number;
  readonly format: ModelCameraFormat;
  readonly data: Uint8Array | Float32Array;
}

/** Batch 2D/3D raycast array sample (e.g. LiDAR scan). */
export interface ModelRayArraySample {
  /** Row-major `[elevIdx * azimuthCount + azIdx]` distances in mm (`maxRangeMm` on miss). */
  readonly distancesMm: Float32Array;
  /** `1` = hit, `0` = miss, matching `distancesMm`. */
  readonly hits: Uint8Array;
  readonly azimuthCount: number;
  readonly elevationCount: number;
}

/** 6-axis force/torque sensor sample in sensor-local Mica coordinates. */
export interface ModelForceTorqueSample {
  readonly forceN: readonly [number, number, number];
  readonly torqueNm: readonly [number, number, number];
}

/** Status of a controllable dynamic magnetic/vacuum weld gripper. */
export interface ModelWeldState {
  readonly engaged: boolean;
  readonly attached: boolean;
  readonly targetInstanceId?: string;
  readonly targetBodyId?: string;
}

/** Scalar physical field sample (e.g. thermal, light intensity, gas concentration). */
export interface ModelScalarFieldSample {
  readonly value: number;
}

/** One radio/optical beacon detection from a receiver. */
export interface ModelBeaconDetection {
  readonly beaconId: string;
  readonly instanceId: string;
  readonly distanceMm: number;
  readonly azimuthDeg: number;
  readonly elevationDeg: number;
  readonly rssiDbm: number;
  readonly lineOfSight: boolean;
}

/** Scan result of a directional/omnidirectional beacon receiver. */
export interface ModelBeaconScan {
  readonly detections: readonly ModelBeaconDetection[];
}

/** Patch applied to a controllable free dynamic root body in instance-local coordinates (RFC 0040). */
export interface ModelBodyStatePatch {
  readonly active?: boolean;
  readonly pose?: Scene3DPose;
  readonly linearVelocityMmS?: readonly [number, number, number];
  readonly angularVelocityRadS?: readonly [number, number, number];
}

/** Snapshot of a controllable free dynamic root body in instance-local coordinates (RFC 0040). */
export interface ModelBodyState {
  readonly active: boolean;
  readonly pose: Scene3DPose;
  readonly linearVelocityMmS: readonly [number, number, number];
  readonly angularVelocityRadS: readonly [number, number, number];
}

/**
 * Same-thread synchronous physics bridge injected into `ModelContext.physics` during 3D
 * co-simulation (RFC 0032). Undefined in 2D and pure-circuit headless sessions.
 */
export interface ModelPhysicsBridge {
  setActuator(actuatorId: string, command: number): void;
  readImu(imuId: string): ModelImuSample;
  readEncoder(encoderId: string): ModelEncoderSample;
  readSampleRay(rayId: string): ModelSampleRayHit;
  readContact(sensorId: string): ModelContactSample;
  readMagneticField(sensorId: string): ModelMagneticFieldSample;
  readGnss(gnssId: string): ModelGnssSample;
  readCamera(cameraId: string): ModelCameraFrame;
  readRayArray(arrayId: string): ModelRayArraySample;
  readForceTorque(sensorId: string): ModelForceTorqueSample;
  setWeld(weldId: string, engaged: boolean): ModelWeldState;
  readWeld(weldId: string): ModelWeldState;
  readScalarField(sensorId: string): ModelScalarFieldSample;
  readBeacon(receiverId: string): ModelBeaconScan;
  setBodyState(bodyId: string, patch: ModelBodyStatePatch): ModelBodyState;
  readBodyState(bodyId: string): ModelBodyState;
}

/** Configuration passed by a networked device model when opening an Ethernet II port. */
export interface ModelNetworkPortSpec {
  readonly interfaceId: string;
  readonly mac?: Uint8Array;
  readonly mtu?: number;
  readonly segment?: string;
}

/** Link state mutation emitted by a device model for one opened L2 port. */
export interface ModelNetworkLinkPatch {
  readonly linkUp?: boolean;
  readonly segment?: string;
}

/** Link state change pushed from the host to a networked device model. */
export interface ModelNetworkLinkEvent {
  readonly linkUp: boolean;
  readonly segment?: string;
}

/** Synchronous Ethernet II L2 port exposed to networked device models (RFC 0036). */
export interface ModelNetworkPort {
  readonly mac: Uint8Array;
  readonly mtu: number;
  readonly linkUp: boolean;
  sendFrame(frame: Uint8Array): boolean;
  onFrame(listener: (frame: Uint8Array) => void): Disposable;
  onLinkChange(listener: (event: ModelNetworkLinkEvent) => void): Disposable;
  setLink(patch: ModelNetworkLinkPatch): void;
  close(): void;
}

/** Host-optional Ethernet II L2 network bridge injected into `ModelContext.net`. */
export interface ModelNetworkBridge {
  openPort(spec: ModelNetworkPortSpec): ModelNetworkPort;
}

/**
 * Model context: the core device context without `props` and the legacy `topics` bridge.
 *
 * `props` is the resolved, independent and read-only property snapshot; `events` are the declared
 * outlets and only expose firing, never subscription.
 */
export type ModelContext<
  C extends object,
  P extends object,
  E extends Readonly<Record<string, Value>>,
> = Omit<C, 'props' | 'topics'> & {
  readonly props: Readonly<P>;
  readonly events: ModelEvents<E>;
  readonly physics?: ModelPhysicsBridge;
  readonly net?: ModelNetworkBridge;
};

/** Live model instance returned by the entry factory. */
export interface ModelInstance<M extends Methods, B> extends Disposable {
  readonly methods: M;
  /** Consumes the compiled adapter output of one virtual step. */
  sync(batch: B): void;
  /** Synchronously reads updated physics sensors after each co-simulation step (RFC 0032). */
  syncPhysics?(simTime: TimePs): void;
  /** Optional machine-level debug target required when `model.debug` is declared (RFC 0033). */
  readonly debug?: ModelDebugTarget;
}

/** Shape of a model entry module: the device IR plus its synchronous factory. */
export interface ModelModule<
  IR = DeviceIR,
  C extends object = object,
  P extends object = object,
  E extends Readonly<Record<string, Value>> = Readonly<Record<string, Value>>,
  M extends Methods = Methods,
  B = unknown,
> {
  readonly model: IR;
  create(context: ModelContext<C, P, E>): ModelInstance<M, B>;
}

/** One delivered model event: payload, production time and per-instance sequence. */
export interface ModelEvent<T> {
  readonly value: T;
  readonly simTime: TimePs;
  /** Strictly increasing safe integer per model instance lifetime; a new model restarts at 1. */
  readonly sequence: number;
}

/** Declared event subscriptions of one model instance. */
export type EventListeners<E extends Readonly<Record<string, Value>>> = {
  readonly [K in keyof E]: Event<ModelEvent<E[K]>>;
};

/** Host-side client of one model instance. */
export interface ModelClient<M extends Methods, E extends Readonly<Record<string, Value>>> {
  readonly methods: AsyncMethods<M>;
  readonly events: EventListeners<E>;
}

/**
 * Realm-wide marker of {@link MethodError}.
 *
 * A built device artifact bundles its own copy of this SDK, so `instanceof` alone cannot recognize
 * the class it constructs. The registered symbol is shared by every copy in one realm, which is
 * what the runtime checks first.
 */
export const METHOD_ERROR_TAG = Symbol.for('mica-js.sdk/method-error');

/**
 * Business rejection of one model method (RFC 0021).
 *
 * The host keeps `code`, `message` and the optional `details` value intact and rejects the call
 * without treating the model as faulted.
 */
export class MethodError extends Error {
  readonly code: string;
  readonly details?: Value;

  constructor(code: string, message: string, details?: Value) {
    super(message);
    this.name = 'MethodError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
    Object.defineProperty(this, METHOD_ERROR_TAG, { value: true });
  }
}

/**
 * Whether a thrown value is a `MethodError`, including one constructed by a bundled copy of this
 * SDK: the marker symbol or the class name plus a string `code` is enough.
 */
export function isMethodError(value: unknown): value is MethodError {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  if (value instanceof MethodError) {
    return true;
  }
  const candidate = value as { readonly name?: unknown; readonly code?: unknown };
  if (typeof candidate.code !== 'string') {
    return false;
  }
  if ((value as Record<symbol, unknown>)[METHOD_ERROR_TAG] === true) {
    return true;
  }
  return candidate.name === 'MethodError' && typeof (value as Error).message === 'string';
}

/** Signature a model factory has for one manifest interface; handy for typed implementations. */
export type ModelFactory<
  C extends object = object,
  P extends object = object,
  E extends Readonly<Record<string, Value>> = Readonly<Record<string, Value>>,
  M extends Methods = Methods,
  B = unknown,
> = (context: ModelContext<C, P, E>) => ModelInstance<M, B>;

/** Sub-device registration entry within a composite board blueprint. */
export interface CompositeBoardDeviceEntry {
  readonly ir: DeviceIR;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly create?: (context: any) => any;
}

/** Sub-device instance instantiated inside a composite board blueprint. */
export interface CompositeBoardInstanceSpec {
  readonly id: string;
  readonly device: string;
  readonly props?: Readonly<Record<string, unknown>>;
}

/** Endpoint reference `(instance, pin)` inside a composite board blueprint. */
export interface CompositeBoardNetPin {
  readonly instance: string;
  readonly pin: string;
}

/** Electrical net inside a composite board blueprint. */
export interface CompositeBoardNetSpec {
  readonly name: string;
  readonly pins: readonly CompositeBoardNetPin[];
  readonly reference?: { readonly voltage: number };
}

/** Flattenable discrete board netlist produced by a composite board's `compose` hook. */
export interface CompositeBoardBlueprint {
  readonly devices: Readonly<Record<string, CompositeBoardDeviceEntry>>;
  readonly instances: readonly CompositeBoardInstanceSpec[];
  readonly nets: readonly CompositeBoardNetSpec[];
  readonly externalPins?: Readonly<Record<string, CompositeBoardNetPin>>;
}

/** Coordinator handle to one instantiated sub-device model inside a composite board. */
export interface CompositeSubModelHandle {
  readonly id: string;
  readonly methods: Readonly<Record<string, (params?: Value) => Value>>;
  onEvent(name: string, listener: (payload: Value) => void): Disposable;
  readonly debug?: ModelDebugTarget | undefined;
}

/** Coordinator context passed to `CompositeBoardDefinition.bind`. */
export interface CompositeOuterContext<
  P extends object = object,
  E extends Readonly<Record<string, Value>> = Readonly<Record<string, Value>>,
> {
  readonly props: Readonly<P>;
  readonly events: ModelEvents<E>;
  readonly subModels: Readonly<Record<string, CompositeSubModelHandle>>;
}

/** Live outer adapter returned by `CompositeBoardDefinition.bind`. */
export interface CompositeOuterAdapter<M extends Methods = Methods> {
  readonly methods: M;
  readonly debug?: ModelDebugTarget;
  dispose?(): void;
}

/** Authoring contract exported as `composite` by a `model.kind: "composite"` device package. */
export interface CompositeBoardDefinition<
  P extends object = Readonly<Record<string, unknown>>,
  E extends Readonly<Record<string, Value>> = Readonly<Record<string, Value>>,
  M extends Methods = Methods,
> {
  readonly kind: 'composite';
  readonly pins?: readonly string[];
  compose(props: Readonly<P>): CompositeBoardBlueprint;
  bind(context: CompositeOuterContext<P, E>): CompositeOuterAdapter<M>;
}

export type { Value, ValueType };
export type {
  RegisterFieldDescriptor,
  RegisterDescriptor,
  RegisterGroupDescriptor,
  MachineBreakpoint,
  VerifiedBreakpoint,
  DebugExecutionState,
  DisassembledInstruction,
  ModelDebugTarget,
} from './debug.js';
