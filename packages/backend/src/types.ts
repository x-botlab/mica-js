import type { TimePs } from '@mica-js/core';
import type { Event } from '@mica-js/core/lifecycle';
import type { DeviceRegistry, Value, VoltageReference } from '@mica-js/document/fused';
import type { Scene3DDocument } from '@mica-js/document/scene-3d';
import type {
  DiskReader,
  DiskWriter,
  IWorkbenchDebugService,
  ProgramSources,
  ResourceResolver,
  RuntimeDiagnostic,
  RuntimeModelClient,
} from '@mica-js/sdk/fused';
import type {
  PhysicsExternalWrench,
  PhysicsSensorDebugSnapshot,
  PhysicsWorldPoseFrame,
  Scene3DBodyRef,
  Scene3DElectricalSnapshot,
  View3DPlacement,
  View3DRasterTexture,
} from '@mica-js/sdk/view3d';
import type {
  BackendAdvanceOptions,
  BackendAdvanceResult,
  BackendCapabilities,
  BackendFault,
  BackendNetFrame,
  BackendNetLinkEvent,
  BackendNetPortInfo,
  BackendNetPortSpec,
  BackendRunState,
  BackendSnapshot,
  BackendSnapshotQuery,
  BackendTelemetryConfig,
} from './protocol.js';

export interface BackendNetworkHost {
  attachPort(spec: BackendNetPortSpec): Promise<BackendNetPortInfo>;
  updatePort(
    portId: string,
    patch: { readonly linkUp?: boolean; readonly segment?: string },
  ): Promise<void>;
  detachPort(portId: string): Promise<void>;
  sendFrames(frames: readonly BackendNetFrame[]): Promise<void>;
  readonly onDidReceiveFrames: Event<readonly BackendNetFrame[]>;
  readonly onDidLinkChange: Event<BackendNetLinkEvent>;
}

export interface Scene3DBackendRunInput {
  readonly document: Scene3DDocument;
  readonly placements: ReadonlyMap<string, View3DPlacement>;
  readonly registry: DeviceRegistry;
  readonly groundRaster?: View3DRasterTexture;
  readonly references?: readonly VoltageReference[];
  readonly simulationSeed?: number;
  readonly timeScale?: number;
  readonly maxVirtualTimePs?: TimePs | undefined;
  readonly telemetry?: BackendTelemetryConfig;
  readonly resolveResource?: ResourceResolver;
  readonly readDisk?: DiskReader;
  readonly writeDisk?: DiskWriter;
  readonly programs?: ProgramSources;
  readonly binaryOverrides?: ReadonlyMap<string, ReadonlyMap<string, Uint8Array>>;
  readonly network?: BackendNetworkHost;
  readonly engineOptions?: Readonly<Record<string, Value>>;
}

export interface Scene3DBackendRun {
  readonly capabilities: BackendCapabilities;
  readonly state: BackendRunState;
  readonly debug?: IWorkbenchDebugService;
  readonly physics?: {
    readonly bodyOrder: readonly Scene3DBodyRef[];
  };
  readonly initialSnapshot: BackendSnapshot;
  readonly initialDiagnostics: readonly RuntimeDiagnostic[];
  readonly onDidStateChange: Event<BackendRunState>;
  readonly onDidPoseFrame: Event<PhysicsWorldPoseFrame>;
  readonly onDidElectricalSnapshot: Event<Scene3DElectricalSnapshot>;
  readonly onDidSensorDebugSnapshot: Event<PhysicsSensorDebugSnapshot>;
  readonly onDidDiagnostic: Event<RuntimeDiagnostic>;
  readonly onDidFault: Event<BackendFault>;
  getModel(instanceId: string): RuntimeModelClient | undefined;
  applyExternalWrench(wrench: PhysicsExternalWrench): Promise<void>;
  setTelemetry(config: BackendTelemetryConfig): Promise<void>;
  advance(steps: number, options?: BackendAdvanceOptions): Promise<BackendAdvanceResult>;
  getState(): Promise<BackendRunState>;
  readSnapshot(query: BackendSnapshotQuery): Promise<BackendSnapshot>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  setTimeScale(scale: number): Promise<void>;
  reset(): Promise<BackendSnapshot>;
  stop(): Promise<void>;
  dispose(): Promise<void>;
}

export interface Scene3DBackend {
  readonly id: string;
  handshake(): Promise<BackendCapabilities>;
  startRun(input: Scene3DBackendRunInput): Promise<Scene3DBackendRun>;
}
