import type { TimePs } from '@mica-js/core';
import { defineRpcService } from '@mica-js/core/rpc';
import type { DeviceLock, PackageFile, Value, VoltageReference } from '@mica-js/document/fused';
import type { Scene3DDocument } from '@mica-js/document/scene-3d';
import type {
  DebugContinueEvent,
  DebugExecutionState,
  DebugResetOptions,
  DebugStepOptions,
  DebugStepResult,
  DebugStopEvent,
  DebugTargetDescriptor,
  DisassembledInstruction,
  MachineBreakpoint,
  ModelBeaconScan,
  ModelCameraFrame,
  ModelContactSample,
  ModelEncoderSample,
  ModelForceTorqueSample,
  ModelGnssSample,
  ModelImuSample,
  ModelMagneticFieldSample,
  ModelRayArraySample,
  ModelSampleRayHit,
  ModelScalarFieldSample,
  ModelWeldState,
  ProgramArtifact,
  ProgramTarget,
  ResourceRequest,
  RuntimeDiagnostic,
  RuntimeModelEvent,
  VerifiedBreakpoint,
} from '@mica-js/sdk/fused';
import type {
  PhysicsExternalWrench,
  PhysicsSensorDebugRequest,
  PhysicsSensorDebugSnapshot,
  PhysicsWorldPoseFrame,
  Scene3DBodyRef,
  Scene3DElectricalSnapshot,
  View3DPlacement,
  View3DRasterTexture,
} from '@mica-js/sdk/view3d';

export const BACKEND_PROTOCOL_VERSION = 1 as const;

export const BACKEND_SENSOR_KINDS = [
  'imu',
  'encoder',
  'sampleRay',
  'contact',
  'magneticField',
  'gnss',
  'camera',
  'rayArray',
  'forceTorque',
  'weld',
  'scalarField',
  'beacon',
] as const;

export type BackendSensorKind = (typeof BACKEND_SENSOR_KINDS)[number];

export const BACKEND_ERROR_CODES = {
  disconnected: 'backend/disconnected',
  invalidState: 'backend/invalid-state',
  unsupportedProtocol: 'backend/unsupported-protocol',
  unsupportedCapability: 'backend/unsupported-capability',
  unknownHandle: 'physics/unknown-handle',
  invalidBodyState: 'physics/invalid-body-state',
  unsupportedSensor: 'physics/unsupported-sensor',
  diverged: 'physics/diverged',
} as const;

export type BackendErrorCode = (typeof BACKEND_ERROR_CODES)[keyof typeof BACKEND_ERROR_CODES];

export type BackendSceneKind = 'scene3d' | 'circuit';

export interface BackendCapabilities {
  readonly protocolVersion: typeof BACKEND_PROTOCOL_VERSION;
  readonly backendId: string;
  readonly backendVersion: string;
  readonly supportedScenes: readonly BackendSceneKind[];
  readonly parallelPartitions: boolean;
  readonly debug: boolean;
  readonly hardwareBridge: boolean;
  readonly maxTimeScale: number;
}

export type BackendRunStatus = 'idle' | 'paused' | 'running' | 'faulted';

export interface BackendRunState {
  readonly status: BackendRunStatus;
  readonly simTimePs: TimePs;
  readonly stepCount: number;
  readonly stepPs: TimePs;
  readonly timeScale: number;
  readonly maxVirtualTimePs?: TimePs;
  readonly timeLimitReached: boolean;
}

export type BackendSceneInput = {
  readonly kind: 'scene3d';
  readonly document: Scene3DDocument;
  readonly placements: readonly View3DPlacement[];
  readonly groundRaster?: View3DRasterTexture;
};

export interface BackendHostCapabilities {
  readonly resolveResource?: boolean;
  readonly readDisk?: boolean;
  readonly writeDisk?: boolean;
  readonly resolveProgram?: boolean;
  readonly network?: boolean;
}

export interface BackendTelemetryConfig {
  readonly poseThrottleMs?: number;
  readonly physicsDebug?: boolean;
  readonly electrical?: boolean;
  readonly sensorDebug?: PhysicsSensorDebugRequest | null;
}

export interface BackendBinaryOverride {
  readonly instanceId: string;
  readonly property: string;
  readonly bytes: Uint8Array;
}

export interface BackendModelDescriptor {
  readonly instanceId: string;
  readonly methods: readonly string[];
  readonly events: readonly string[];
}

export interface BackendStartRequest {
  readonly scene: BackendSceneInput;
  readonly simulationSeed?: number;
  readonly timeScale?: number;
  readonly maxVirtualTimePs?: TimePs | undefined;
  readonly references?: readonly VoltageReference[];
  readonly binaryOverrides?: readonly BackendBinaryOverride[];
  readonly telemetry?: BackendTelemetryConfig;
  readonly host?: BackendHostCapabilities;
  /** Backend-specific extension options (e.g. `wasmUrl` for browser Web backends). */
  readonly engineOptions?: Readonly<Record<string, Value>>;
}

export interface BackendSensorReadRequest {
  readonly instanceId: string;
  readonly kind: BackendSensorKind;
  readonly sensorId: string;
  readonly raw?: boolean;
}

export type BackendSensorSample =
  | ModelImuSample
  | ModelEncoderSample
  | ModelSampleRayHit
  | ModelContactSample
  | ModelMagneticFieldSample
  | ModelGnssSample
  | ModelCameraFrame
  | ModelRayArraySample
  | ModelForceTorqueSample
  | ModelWeldState
  | ModelScalarFieldSample
  | ModelBeaconScan;

export interface BackendSnapshotQuery {
  readonly pose?: boolean;
  readonly physicsDebug?: boolean;
  readonly electrical?: boolean;
  readonly sensors?: readonly BackendSensorReadRequest[];
  readonly sensorDebug?: PhysicsSensorDebugRequest;
}

export interface BackendSnapshot {
  readonly simTimePs: TimePs;
  readonly stepCount: number;
  readonly pose?: PhysicsWorldPoseFrame;
  readonly electrical?: Scene3DElectricalSnapshot;
  readonly sensors?: readonly BackendSensorSample[];
  readonly sensorDebug?: PhysicsSensorDebugSnapshot;
}

export interface BackendStartResult {
  readonly state: BackendRunState;
  readonly models: readonly BackendModelDescriptor[];
  readonly debugTargets?: readonly DebugTargetDescriptor[];
  readonly physics?: {
    readonly bodyOrder: readonly Scene3DBodyRef[];
  };
  readonly initialSnapshot: BackendSnapshot;
  readonly initialDiagnostics?: readonly RuntimeDiagnostic[];
}

export type BackendAdvanceStopReason = 'completed' | 'time-limit' | 'paused' | 'faulted';

export interface BackendAdvanceOptions {
  readonly snapshot?: BackendSnapshotQuery;
  readonly sampleEverySteps?: number;
  readonly emitTelemetry?: boolean;
}

export interface BackendAdvanceResult {
  readonly stepsExecuted: number;
  readonly stepCount: number;
  readonly simTimePs: TimePs;
  readonly timeLimitReached: boolean;
  readonly stopReason: BackendAdvanceStopReason;
  readonly snapshot?: BackendSnapshot;
  readonly samples?: readonly BackendSnapshot[];
}

export interface BackendFault {
  readonly message: string;
  readonly code?: string;
}

export interface BackendNetPortSpec {
  readonly portId: string;
  readonly instanceId: string;
  readonly interfaceId: string;
  readonly mac?: Uint8Array;
  readonly mtu?: number;
  readonly segment?: string;
}

export interface BackendNetPortInfo {
  readonly portId: string;
  readonly mac: Uint8Array;
  readonly mtu: number;
  readonly linkUp: boolean;
}

export interface BackendNetFrame {
  readonly portId: string;
  readonly frame: Uint8Array;
}

export interface BackendNetLinkEvent {
  readonly portId: string;
  readonly linkUp: boolean;
  readonly segment?: string;
}

/**
 * Host-side gateway invoked by any backend (Web Worker or native process) to fetch locked device
 * packages, binary resources, disk images, and firmware artifacts.
 */
export interface IBackendHostService {
  open(lock: DeviceLock): Promise<Readonly<Record<string, PackageFile>>>;
  read(lock: DeviceLock, paths: readonly string[]): Promise<Readonly<Record<string, Uint8Array>>>;
  resolveResource(request: ResourceRequest): Promise<Uint8Array>;
  readDisk(path: string): Promise<Uint8Array>;
  writeDisk(path: string, bytes: Uint8Array): Promise<void>;
  resolveProgram(projectId: string, target: ProgramTarget): Promise<ProgramArtifact>;
}

/**
 * Optional host-side Ethernet II L2 network bridge invoked by networked devices.
 */
export interface IBackendNetHostService {
  attachPort(spec: BackendNetPortSpec): Promise<BackendNetPortInfo>;
  updatePort(
    portId: string,
    patch: { readonly linkUp?: boolean; readonly segment?: string },
  ): Promise<void>;
  detachPort(portId: string): Promise<void>;
  sendFrames(frames: readonly BackendNetFrame[]): Promise<void>;
  onDidReceiveFrames(listener: (frames: readonly BackendNetFrame[]) => void): () => void;
  onDidLinkChange(listener: (event: BackendNetLinkEvent) => void): () => void;
}

/**
 * Engine-agnostic simulation service implemented by every Scene3D backend.
 */
export interface IBackendSimService {
  handshake(): Promise<BackendCapabilities>;
  start(request: BackendStartRequest): Promise<BackendStartResult>;
  reset(): Promise<BackendSnapshot>;
  stop(): Promise<void>;
  advance(steps: number, options?: BackendAdvanceOptions): Promise<BackendAdvanceResult>;
  resume(): Promise<void>;
  pause(): Promise<void>;
  setTimeScale(scale: number): Promise<void>;
  getState(): Promise<BackendRunState>;
  readSnapshot(query: BackendSnapshotQuery): Promise<BackendSnapshot>;
  callModelMethod(instanceId: string, method: string, params: Value): Promise<Value>;
  applyExternalWrench(wrench: PhysicsExternalWrench): Promise<void>;
  setTelemetry(config: BackendTelemetryConfig): Promise<void>;
  onDidStateChange(listener: (state: BackendRunState) => void): () => void;
  onDidPoseFrame(listener: (frame: PhysicsWorldPoseFrame) => void): () => void;
  onDidElectricalSnapshot(listener: (snapshot: Scene3DElectricalSnapshot) => void): () => void;
  onDidSensorDebugSnapshot(listener: (snapshot: PhysicsSensorDebugSnapshot) => void): () => void;
  onDidModelEvent(listener: (event: RuntimeModelEvent) => void): () => void;
  onDidDiagnostic(listener: (diagnostic: RuntimeDiagnostic) => void): () => void;
  onDidFault(listener: (fault: BackendFault) => void): () => void;
}

/**
 * Optional machine-level debugging service aligned with RFC 0034 `IWorkbenchDebugService`.
 */
export interface IBackendDebugService {
  getTargets(): readonly DebugTargetDescriptor[] | Promise<readonly DebugTargetDescriptor[]>;
  setBreakpoints(
    instanceId: string,
    breakpoints: readonly MachineBreakpoint[],
  ): Promise<readonly VerifiedBreakpoint[]>;
  setExceptionBreakpoints(instanceId: string, filters: readonly string[]): Promise<void>;
  pause(instanceId: string): Promise<DebugStopEvent>;
  continue(instanceId: string): Promise<void>;
  stepInstruction(instanceId: string, options?: DebugStepOptions): Promise<DebugStepResult>;
  reset(instanceId: string, options?: DebugResetOptions): Promise<DebugStopEvent | undefined>;
  getExecutionState(instanceId: string): Promise<DebugExecutionState>;
  readRegisters(instanceId: string, groupId?: string): Promise<Readonly<Record<string, number>>>;
  readMemory(
    instanceId: string,
    addressSpace: string,
    address: number,
    length: number,
  ): Promise<Uint8Array>;
  disassemble(
    instanceId: string,
    address: number,
    count: number,
  ): Promise<readonly DisassembledInstruction[]>;
  onDidChangeTargets(listener: (targets: readonly DebugTargetDescriptor[]) => void): () => void;
  onDidStop(listener: (event: DebugStopEvent) => void): () => void;
  onDidContinue(listener: (event: DebugContinueEvent) => void): () => void;
}

export const backendHostService = defineRpcService<IBackendHostService>('mica.backend.host.v1');
export const backendNetHostService =
  defineRpcService<IBackendNetHostService>('mica.backend.net.v1');
export const backendSimService = defineRpcService<IBackendSimService>('mica.backend.sim.v1');
export const backendDebugService = defineRpcService<IBackendDebugService>('mica.backend.debug.v1');
