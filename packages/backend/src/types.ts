import type { TimePs } from '@mica-js/core';
import type { Event } from '@mica-js/core/lifecycle';
import type { DeviceRegistry, Value } from '@mica-js/document/fused';
import type { Scene3DDocument } from '@mica-js/document/scene-3d';
import type {
  DiskReader,
  DiskWriter,
  IWorkbenchDebugService,
  ProgramSources,
  ResourceResolver,
  RuntimeModelClient,
} from '@mica-js/sdk/fused';
import type {
  PhysicsExternalWrench,
  PhysicsSensorDebugRequest,
  PhysicsSensorDebugSnapshot,
  PhysicsWorldPoseFrame,
  Scene3DBodyRef,
  Scene3DElectricalSnapshot,
  Scene3DReplayMarker,
  Scene3DTimeLimitEvent,
  View3DPlacement,
} from '@mica-js/sdk/view3d';
import type { BackendCapabilities, BackendFault } from './protocol.js';

export interface Scene3DBackendRunInput {
  readonly document: Scene3DDocument;
  readonly placements: ReadonlyMap<string, View3DPlacement>;
  readonly registry: DeviceRegistry;
  readonly simulationSeed?: number;
  readonly poseThrottleMs?: number;
  readonly debugTelemetry?: boolean;
  readonly timeScale?: number;
  readonly maxVirtualTimePs?: TimePs | undefined;
  readonly resolveResource?: ResourceResolver;
  readonly readDisk?: DiskReader;
  readonly writeDisk?: DiskWriter;
  readonly programs?: ProgramSources;
  readonly binaryOverrides?: ReadonlyMap<string, ReadonlyMap<string, Uint8Array>>;
  readonly engineOptions?: Readonly<Record<string, Value>>;
}

export interface Scene3DBackendRun {
  getModel(instanceId: string): RuntimeModelClient | undefined;
  readonly capabilities?: BackendCapabilities;
  readonly debug?: IWorkbenchDebugService;
  readonly bodyOrder?: readonly Scene3DBodyRef[];
  readonly initialFrame?: PhysicsWorldPoseFrame;
  readonly onDidPoseFrame?: Event<PhysicsWorldPoseFrame>;
  readonly maxVirtualTimePs?: TimePs | undefined;
  readonly onDidReachTimeLimit?: Event<Scene3DTimeLimitEvent>;
  readonly onDidElectricalSnapshot?: Event<Scene3DElectricalSnapshot>;
  readonly onDidSensorDebugSnapshot?: Event<PhysicsSensorDebugSnapshot>;
  readonly onDidFault?: Event<BackendFault>;
  readonly durationMs?: number;
  readonly markers?: readonly Scene3DReplayMarker[];
  readonly replayMeta?: {
    readonly outcome: 'passed' | 'failed';
    readonly failureMessage?: string;
  };
  readonly paused?: boolean;
  readonly onDidChangePaused?: Event<boolean>;
  applyExternalWrench?(wrench: PhysicsExternalWrench): void;
  setDebugTelemetry?(enabled: boolean): void;
  setElectricalProbe?(enabled: boolean): void;
  setSensorDebug?(request: PhysicsSensorDebugRequest | undefined): void;
  pause?(): void | Promise<void>;
  resume?(): void | Promise<void>;
  step?(steps?: number): void | Promise<void>;
  seek?(timeMs: number): void | Promise<void>;
  setTimeScale?(scale: number): void;
  reset?(): void | Promise<void>;
  dispose(): void | Promise<void>;
}

export interface Scene3DBackend {
  readonly id: string;
  handshake(): Promise<BackendCapabilities>;
  startRun(input: Scene3DBackendRunInput): Promise<Scene3DBackendRun>;
}
