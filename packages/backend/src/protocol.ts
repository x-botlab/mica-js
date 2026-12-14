import type { TimePs } from '@mica-js/core';
import { defineRpcService } from '@mica-js/core/rpc';
import type { DeviceLock, PackageFile, Value } from '@mica-js/document/fused';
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
  ProgramArtifact,
  ProgramTarget,
  ResourceRequest,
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
  Scene3DTimeLimitEvent,
  View3DPlacement,
} from '@mica-js/sdk/view3d';

export const BACKEND_PROTOCOL_VERSION = 1 as const;

export interface BackendCapabilities {
  readonly protocolVersion: typeof BACKEND_PROTOCOL_VERSION;
  readonly backendId: string;
  readonly backendVersion: string;
  readonly parallelPartitions: boolean;
  readonly debug: boolean;
  readonly hardwareBridge: boolean;
  readonly maxTimeScale: number;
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
  readonly document: Scene3DDocument;
  readonly placements?: readonly View3DPlacement[];
  readonly simulationSeed?: number;
  readonly poseThrottleMs?: number;
  readonly debugTelemetry?: boolean;
  readonly timeScale?: number;
  readonly maxVirtualTimePs?: TimePs | undefined;
  readonly hasResolveResource?: boolean;
  readonly hasReadDisk?: boolean;
  readonly hasWriteDisk?: boolean;
  readonly hasProgramProjects?: boolean;
  readonly binaryOverrides?: readonly BackendBinaryOverride[];
  /** Backend-specific extension options (e.g. `wasmUrl` for browser Web backends). */
  readonly engineOptions?: Readonly<Record<string, Value>>;
}

export interface BackendStartResult {
  readonly bodyOrder: readonly Scene3DBodyRef[];
  readonly models: readonly BackendModelDescriptor[];
  readonly debugTargets?: readonly DebugTargetDescriptor[];
  readonly initialFrame: PhysicsWorldPoseFrame;
  readonly capabilities?: BackendCapabilities;
}

export interface BackendFault {
  readonly message: string;
  readonly code?: string;
}

/**
 * Host-side gateway invoked by any backend (Web Worker or native process) to fetch locked device
 * packages, binary resources, disk images, and firmware artifacts.
 */
export interface IBackendHostService {
  open(lock: DeviceLock): Promise<Readonly<Record<string, PackageFile>>>;
  read(lock: DeviceLock, path: string): Promise<Uint8Array>;
  resolveResource(request: ResourceRequest): Promise<Uint8Array>;
  readDisk(path: string): Promise<Uint8Array>;
  writeDisk(path: string, bytes: Uint8Array): Promise<void>;
  resolveProgram(projectId: string, target: ProgramTarget): Promise<ProgramArtifact>;
}

/**
 * Engine-agnostic simulation service implemented by every Scene3D backend.
 */
export interface IBackendSimService {
  handshake(): Promise<BackendCapabilities>;
  start(request: BackendStartRequest): Promise<BackendStartResult>;
  callModelMethod(instanceId: string, method: string, params: Value): Promise<Value>;
  applyExternalWrench(wrench: PhysicsExternalWrench): void;
  setDebugTelemetry(enabled: boolean): void;
  setElectricalProbe(enabled: boolean): void;
  setSensorDebug(request: PhysicsSensorDebugRequest | undefined): void;
  step(steps?: number): Promise<void>;
  resume(): Promise<void>;
  pause(): Promise<void>;
  setTimeScale(scale: number): void;
  reset(): Promise<void>;
  dispose(): Promise<void>;
  onDidPoseFrame(listener: (frame: PhysicsWorldPoseFrame) => void): () => void;
  onDidReachTimeLimit(listener: (event: Scene3DTimeLimitEvent) => void): () => void;
  onDidElectricalSnapshot(listener: (snapshot: Scene3DElectricalSnapshot) => void): () => void;
  onDidSensorDebugSnapshot(listener: (snapshot: PhysicsSensorDebugSnapshot) => void): () => void;
  onDidModelEvent(listener: (event: RuntimeModelEvent) => void): () => void;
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
export const backendSimService = defineRpcService<IBackendSimService>('mica.backend.sim.v1');
export const backendDebugService = defineRpcService<IBackendDebugService>('mica.backend.debug.v1');
