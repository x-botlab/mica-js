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
  View3DPlacement,
} from '@mica-js/sdk/view3d';
import type { Scene3DBodyRef, Scene3DElectricalSnapshot, Scene3DTimeLimitEvent } from './cosim.js';

export interface Scene3DWorkerBinaryOverride {
  readonly instanceId: string;
  readonly property: string;
  readonly bytes: Uint8Array;
}

export interface Scene3DWorkerModelDescriptor {
  readonly instanceId: string;
  readonly methods: readonly string[];
  readonly events: readonly string[];
}

export interface Scene3DCosimWorkerStartRequest {
  readonly document: Scene3DDocument;
  readonly placements?: readonly View3DPlacement[];
  readonly wasmUrl?: string;
  readonly simulationSeed?: number;
  readonly poseThrottleMs?: number;
  readonly debugTelemetry?: boolean;
  readonly timeScale?: number;
  readonly maxVirtualTimePs?: TimePs | undefined;
  readonly hasResolveResource?: boolean;
  readonly hasReadDisk?: boolean;
  readonly hasWriteDisk?: boolean;
  readonly hasProgramProjects?: boolean;
  readonly binaryOverrides?: readonly Scene3DWorkerBinaryOverride[];
}

export interface Scene3DCosimWorkerStartResult {
  readonly bodyOrder: readonly Scene3DBodyRef[];
  readonly models: readonly Scene3DWorkerModelDescriptor[];
  readonly debugTargets: readonly DebugTargetDescriptor[];
  readonly initialFrame: PhysicsWorldPoseFrame;
}

export interface Scene3DCosimWorkerFault {
  readonly message: string;
  readonly code?: string;
}

export interface IScene3DPackageHostService {
  open(lock: DeviceLock): Promise<Readonly<Record<string, PackageFile>>>;
  read(lock: DeviceLock, path: string): Promise<Uint8Array>;
  resolveResource(request: ResourceRequest): Promise<Uint8Array>;
  readDisk(path: string): Promise<Uint8Array>;
  writeDisk(path: string, bytes: Uint8Array): Promise<void>;
  resolveProgram(projectId: string, target: ProgramTarget): Promise<ProgramArtifact>;
}

export interface IScene3DCosimService {
  start(request: Scene3DCosimWorkerStartRequest): Promise<Scene3DCosimWorkerStartResult>;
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
  onDidFault(listener: (fault: Scene3DCosimWorkerFault) => void): () => void;
}

export interface IScene3DDebugService {
  getTargets(): readonly DebugTargetDescriptor[];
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

export const scene3dPackageHostService =
  defineRpcService<IScene3DPackageHostService>('scene3d-package-host');

export const scene3dCosimService = defineRpcService<IScene3DCosimService>('scene3d-cosim');

export const scene3dDebugService = defineRpcService<IScene3DDebugService>('scene3d-debug');
