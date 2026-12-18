import type { TimePs } from '@mica-js/core';
import type { Disposable, Event } from '@mica-js/core/lifecycle';
import type { DeviceLock, PropertyValue } from '@mica-js/document/fused';
import type {
  Scene3DContactEndpoint,
  Scene3DDocument,
  Scene3DMount,
  Scene3DPath,
  Scene3DPhysicsConfig,
  Scene3DPose,
} from '@mica-js/document/scene-3d';
import type { BackendCapabilities, BackendFault, Scene3DBackend } from '@mica-js/backend';
import type { DiskWriter, IWorkbenchDebugService, RuntimeModelClient } from '@mica-js/sdk/fused';
import type {
  PhysicsExternalWrench,
  PhysicsSensorDebugRequest,
  PhysicsSensorDebugSnapshot,
  PhysicsWorldPoseFrame,
  Scene3DElectricalSnapshot,
  Scene3DReplayMarker,
  View3DPlacement,
  View3DSessionOptions,
} from '@mica-js/sdk/view3d';
import type {
  IAssetProvider,
  IDeviceDataProvider,
  IWorkbenchAccessProvider,
} from '../workbench/providers';
import type { IDeviceStateProvider } from '../workbench/runtime/device-state';
import type { IFusedWorkerOptions, IFusedWorker } from '../workbench/runtime/host/services';
import type {
  IFusedObservabilityOptions,
  IFusedStartupSummary,
} from '../workbench/runtime/observability';
import type { FusedSimulationPacing } from '../workbench/runtime/protocol';
import type { IWorkbenchTheme, WorkbenchTheme } from '../workbench/theme';
import type {
  IWorkbenchApi,
  IWorkbenchCommand,
  IWorkbenchContributions,
  IWorkbenchExtensionContext,
  IWorkbenchStateBase,
  IWorkbenchToolbarItem,
  IWorkbenchView,
  WorkbenchCommandBase,
} from '../workbench/types';
import type { Scene3DAudioControls, Scene3DAudioOptions } from './audio';
import type { Scene3DPhysicsRuntimeOptions } from './physics-runtime';
import type { RenderScene } from './render-scene';
import type { Scene3DCamera, Scene3DTool, Scene3DWaypointPoint } from './viewport';
import type { Scene3DRenderQuality } from './webgl-guard';

export type {
  Scene3DElectricalFault,
  Scene3DElectricalPinState,
  Scene3DElectricalSnapshot,
  Scene3DReplayBundle,
  Scene3DReplayMarker,
  Scene3DReplayMarkerKind,
} from '@mica-js/sdk/view3d';
export type {
  IWorkbenchDiagnostic,
  IWorkbenchOperationFailure,
  IWorkbenchViewContainer,
  WorkbenchMode,
} from '../workbench/types';
export type { IWorkbenchTheme, WorkbenchTheme } from '../workbench/theme';
export type {
  BackendCapabilities,
  BackendFault,
  Scene3DBackend,
  Scene3DBackendRun,
  Scene3DBackendRunInput,
} from '@mica-js/backend';
export type { Scene3DCamera, Scene3DTool, Scene3DWaypointPoint } from './viewport';
export type { Scene3DRenderQuality } from './webgl-guard';

export interface Scene3DRun {
  getModel(instanceId: string): RuntimeModelClient | undefined;
  readonly capabilities?: BackendCapabilities;
  readonly debug?: IWorkbenchDebugService;
  readonly bodyOrder?: readonly { readonly instanceId: string; readonly bodyId: string }[];
  readonly initialFrame?: PhysicsWorldPoseFrame;
  readonly onDidPoseFrame?: Event<PhysicsWorldPoseFrame>;
  readonly onDidChangeSimTime?: Event<TimePs>;
  readonly maxVirtualTimePs?: TimePs | undefined;
  /** An already started worker may replay this event synchronously on subscription. */
  readonly onDidReachTimeLimit?: Event<{
    readonly nowPs: TimePs;
    readonly maxVirtualTimePs: TimePs;
  }>;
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
  activate?(): void | Promise<void>;
  pause?(): void | Promise<void>;
  resume?(): void | Promise<void>;
  step?(steps?: number): void | Promise<void>;
  seek?(timeMs: number): void | Promise<void>;
  setTimeScale?(scale: number): void;
  reset?(): void | Promise<void>;
  dispose(): void | Promise<void>;
}

/** A prebuilt scene whose devices are mounted under exactly one root instance. */
export interface Scene3DTemplate {
  readonly id: string;
  readonly title: string;
  readonly document: Scene3DDocument;
}

export interface Scene3DWorkbenchChromeOptions {
  /** Whether to render the top floating simulation start/pause/speed bar; defaults to `true`. */
  readonly simulationControls?: boolean;
  /** Whether to render the built-in floating replay timeline bar; defaults to `true`. */
  readonly replayTimeline?: boolean;
  /** Whether to render the bottom-left FPS / speed / simulation-time stats bar; defaults to `true`. */
  readonly stats?: boolean;
}

export interface Scene3DWorkbenchOptions extends Omit<
  View3DSessionOptions<RenderScene>,
  'createRenderScene'
> {
  readonly theme?: WorkbenchTheme;
  readonly chrome?: Scene3DWorkbenchChromeOptions;
  readonly readOnly?: boolean;
  readonly accessProvider?: IWorkbenchAccessProvider<Scene3DDocument>;
  /** Defaults to `'compatible'` so compatible registry upgrades apply automatically on open. */
  readonly deviceVersionPolicy?: 'compatible' | 'locked';
  readonly deviceStateProvider?: IDeviceStateProvider;
  readonly saveDocument?: (document: Scene3DDocument) => Promise<void>;
  readonly contributions?: Scene3DWorkbenchContributions;
  readonly templates?: readonly Scene3DTemplate[];
  /** Absolute HTTP(S) directory template for sandboxed device HTML views (RFC 0023). */
  readonly viewBaseUrlTemplate?: string;
  readonly assets?: IAssetProvider;
  readonly deviceData?: IDeviceDataProvider;
  readonly writeDisk?: DiskWriter;
  readonly audio?: Scene3DAudioOptions;
  readonly observability?: IFusedObservabilityOptions;
  /** Fixed advance step of the built-in pure-electrical runtime; defaults to 10 ms. */
  readonly step?: TimePs;
  /** Pacing of continuous simulation in the built-in electrical runtime; defaults to `'realtime'`. */
  readonly simulationPacing?: FusedSimulationPacing;
  readonly wasmShards?: boolean;
  /** Background boot-path warmup in edit mode; defaults to `true`. */
  readonly warmup?: boolean;
  /**
   * Viewport rendering tier; defaults to `'high'`. Caps the device pixel ratio at 2 / 1.5 / 1,
   * and `'low'` also drops antialiasing and the prefiltered environment lighting.
   */
  readonly renderQuality?: Scene3DRenderQuality;
  readonly resolveMaxVirtualTimePs?: (document: Scene3DDocument) => Promise<TimePs | undefined>;
  readonly onTimeLimitReached?: (event: {
    readonly nowPs: TimePs;
    readonly maxVirtualTimePs: TimePs;
  }) => void;
  readonly physics?: Scene3DPhysicsRuntimeOptions;
  readonly workers?: {
    createSimulationWorker(options?: IFusedWorkerOptions): IFusedWorker;
  };
  readonly onOpenProject?: (projectId: string) => void;
  /** Engine-agnostic simulation backend (e.g. Web MuJoCo Worker or remote native backend). */
  readonly backend?: Scene3DBackend;
  readonly startRun?: (
    document: Scene3DDocument,
    placements: ReadonlyMap<string, View3DPlacement>,
  ) => Promise<Scene3DRun>;
}

export interface Scene3DWorkbenchState extends IWorkbenchStateBase {
  readonly followCamera: boolean;
  readonly simulationTransition?: 'starting' | 'stopping' | 'restarting';
  readonly backendCapabilities?: BackendCapabilities;
  readonly tool: Scene3DTool;
  readonly placing: boolean;
  readonly paused: boolean;
  readonly timeLimit?: {
    readonly maxVirtualTimePs: TimePs;
    readonly phase: 'normal' | 'near' | 'reached';
  };
  readonly timeScale: number;
  readonly muted: boolean;
}

export interface Scene3DCommandMap extends WorkbenchCommandBase {
  'scene3d.setTool': IWorkbenchCommand<{ readonly tool: Scene3DTool }>;
  'scene3d.connect': IWorkbenchCommand<
    {
      readonly from: Scene3DContactEndpoint;
      readonly to: Scene3DContactEndpoint;
      readonly color?: string;
    },
    string
  >;
  'scene3d.disconnect': IWorkbenchCommand<{ readonly id: string }>;
  'scene3d.setWireColor': IWorkbenchCommand<{
    readonly id: string;
    /** `#RRGGBB` wire color; an empty string or omission clears the override. */
    readonly color?: string;
  }>;
  'scene3d.addWaypoint': IWorkbenchCommand<{
    readonly id: string;
    readonly positionMm: Scene3DWaypointPoint;
    /** Insertion index along the current route; appended when omitted. */
    readonly index?: number;
  }>;
  'scene3d.moveWaypoint': IWorkbenchCommand<{
    readonly id: string;
    readonly index: number;
    readonly positionMm: Scene3DWaypointPoint;
  }>;
  'scene3d.removeWaypoint': IWorkbenchCommand<{ readonly id: string; readonly index: number }>;
  'scene3d.setWaypoints': IWorkbenchCommand<{
    readonly id: string;
    readonly waypoints: readonly Scene3DWaypointPoint[];
  }>;
  'scene3d.resetRoute': IWorkbenchCommand<{ readonly id: string }>;
  'scene3d.setCamera': IWorkbenchCommand<{ readonly camera: Scene3DCamera }>;
  'scene3d.fit': IWorkbenchCommand;
  'scene3d.select': IWorkbenchCommand<{ readonly ids: readonly string[] }>;
  'scene3d.copy': IWorkbenchCommand<
    { readonly ids?: readonly string[] } | undefined,
    readonly string[]
  >;
  'scene3d.paste': IWorkbenchCommand<
    { readonly offsetMm?: readonly [number, number] } | undefined,
    readonly string[]
  >;
  'scene3d.duplicate': IWorkbenchCommand<
    { readonly ids?: readonly string[]; readonly offsetMm?: readonly [number, number] } | undefined,
    readonly string[]
  >;
  'scene3d.delete': IWorkbenchCommand<{ readonly ids: readonly string[] }>;
  'scene3d.placeDevice': IWorkbenchCommand<
    { readonly lock: DeviceLock; readonly parent?: Scene3DMount['parent'] },
    string
  >;
  'scene3d.placeTemplate': IWorkbenchCommand<
    { readonly templateId: string; readonly parent?: Scene3DMount['parent'] },
    readonly string[]
  >;
  'scene3d.attach': IWorkbenchCommand<{
    readonly child: string;
    readonly parent: Scene3DMount['parent'];
    readonly localPose?: Scene3DPose;
  }>;
  'scene3d.detach': IWorkbenchCommand<{ readonly child: string }>;
  'scene3d.setPose': IWorkbenchCommand<{ readonly id: string; readonly pose: Scene3DPose }>;
  'scene3d.rotateSelection': IWorkbenchCommand<{
    readonly ids?: readonly string[];
    readonly deltaDeg: number;
  }>;
  'scene3d.rename': IWorkbenchCommand<{
    readonly instanceId: string;
    /** Trimmed display name; an empty string or omission clears the override. */
    readonly name?: string;
  }>;
  'scene3d.setProperty': IWorkbenchCommand<{
    readonly instanceId: string;
    readonly key: string;
    readonly value: PropertyValue;
  }>;
  'scene3d.removeProperty': IWorkbenchCommand<{
    readonly instanceId: string;
    readonly name: string;
  }>;
  'scene3d.setPhysics': IWorkbenchCommand<{
    readonly physics: Scene3DPhysicsConfig | undefined;
  }>;
  'scene3d.setPaths': IWorkbenchCommand<{
    readonly paths: readonly Scene3DPath[] | undefined;
  }>;
  'scene3d.replaceDocument': IWorkbenchCommand<{
    readonly document: Scene3DDocument;
  }>;
  'simulation.start': IWorkbenchCommand;
  'simulation.stop': IWorkbenchCommand;
  'simulation.restart': IWorkbenchCommand;
  'simulation.pause': IWorkbenchCommand;
  'simulation.resume': IWorkbenchCommand;
  'simulation.step': IWorkbenchCommand<{ readonly steps?: number }>;
  'simulation.seek': IWorkbenchCommand<{ readonly timeMs: number }>;
  'simulation.setTimeScale': IWorkbenchCommand<{ readonly timeScale: number }>;
  'scene3d.setMuted': IWorkbenchCommand<{ readonly muted: boolean }>;
}

export type Scene3DWorkbenchExtensionContext = IWorkbenchExtensionContext<Scene3DWorkbench>;
export type Scene3DWorkbenchView = IWorkbenchView<Scene3DWorkbenchExtensionContext>;
export type Scene3DWorkbenchToolbarItem = IWorkbenchToolbarItem<Scene3DWorkbenchExtensionContext>;
export type Scene3DWorkbenchContributions =
  IWorkbenchContributions<Scene3DWorkbenchExtensionContext>;

export interface Scene3DWorkbench
  extends Disposable, IWorkbenchApi<Scene3DDocument, Scene3DWorkbenchState, Scene3DCommandMap> {
  readonly audio: Scene3DAudioControls;
  readonly debug: IWorkbenchDebugService;
  readonly onDidChangeSelection: Event<readonly string[]>;
  getSelection(): readonly string[];
  setSelection(ids: readonly string[]): void;
  getTheme(): IWorkbenchTheme;
  setTheme(theme: WorkbenchTheme): void;
  undo(): Promise<void>;
  redo(): Promise<void>;
  /** Serializes the current document for the host to persist. */
  save(): string;
  getStartupPerformance(): readonly IFusedStartupSummary[];
}
