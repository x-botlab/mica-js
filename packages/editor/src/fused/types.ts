import type { Event } from '@mica-js/core/lifecycle';
import type { TimePs } from '@mica-js/core';
import type { IWorkbenchDebugService, ProgramSources } from '@mica-js/sdk/fused';
import type { IFusedAudioOptions } from './runtime/audio';
import type { IFusedTimeLimitOptions } from './runtime/host/types';
import type { VirtualTimeLimitProps } from '../workbench/parts/virtual-time-limit';
import type {
  IFusedObservabilityOptions,
  IFusedStartupSummary,
} from '../workbench/runtime/observability';
import type {
  FusedSessionStatus,
  FusedSimulationPacing,
  IFusedDisplayLayout,
  IFusedInstancePresentation,
} from './runtime/protocol';
import type { IFusedTextTarget } from './document/edits';
import type {
  DeviceLock,
  Endpoint,
  FusedDocument,
  InstanceViewLayout,
  Placement2D,
  Point2D,
  PropertyValue,
} from '@mica-js/document/fused';
import type {
  IDeviceProvider,
  IAssetProvider,
  IDeviceDataProvider,
  IWorkbenchAccessProvider,
} from '../workbench/providers';
import type { IWorkbenchTheme, WorkbenchTheme } from './theme';
import type {
  IWorkbenchApi,
  IWorkbenchCommand,
  IWorkbenchContributions as SharedWorkbenchContributions,
  IWorkbenchExtensionContext as SharedWorkbenchExtensionContext,
  IWorkbenchStateBase,
  IWorkbenchToolbarItem as SharedWorkbenchToolbarItem,
  IWorkbenchView as SharedWorkbenchView,
  WorkbenchCommandBase,
  WorkbenchMode,
} from '../workbench/types';

export type {
  IWorkbenchDiagnostic,
  IWorkbenchOperationFailure,
  WorkbenchCommandArgs,
  WorkbenchMode,
} from '../workbench/types';

export type WorkbenchTool = 'select' | 'wire' | 'power' | 'ground' | 'label';
export type WorkbenchTargetKind = 'instance' | 'wire' | 'node' | 'label' | 'reference';

export interface IWorkbenchTarget {
  readonly kind: WorkbenchTargetKind;
  readonly id: string;
}

export interface IWorkbenchState extends IWorkbenchStateBase {
  /** Status of the mounted run session; undefined when no run session is mounted (edit mode). */
  readonly simulationStatus: FusedSessionStatus | undefined;
  readonly timeLimit?: VirtualTimeLimitProps;
  readonly dirty: boolean;
  readonly tool: WorkbenchTool;
}

export interface IWorkbenchCommandMap extends WorkbenchCommandBase {
  'workbench.setMode': IWorkbenchCommand<{ readonly mode: WorkbenchMode }>;
  /** Host-only pause of the mounted run session; no-op when already paused. */
  'simulation.pause': IWorkbenchCommand;
  /** Host-only resume of the mounted run session; no-op when already running. */
  'simulation.resume': IWorkbenchCommand;
  /** Host-only restart of the mounted run session: rebuilds the models, then advances. */
  'simulation.restart': IWorkbenchCommand;
  'canvas.fit': IWorkbenchCommand;
  'canvas.zoom': IWorkbenchCommand<{ readonly factor: number }>;
  'canvas.setTool': IWorkbenchCommand<{ readonly tool: WorkbenchTool }>;
  'device.place': IWorkbenchCommand<{ readonly device: DeviceLock }>;
  'device.add': IWorkbenchCommand<
    { readonly device: DeviceLock; readonly placement: Placement2D },
    string
  >;
  'device.setProperty': IWorkbenchCommand<{
    readonly instanceId: string;
    readonly key: string;
    readonly value: PropertyValue;
  }>;
  'device.removeProperty': IWorkbenchCommand<{ readonly instanceId: string; readonly key: string }>;
  'device.move': IWorkbenchCommand<{ readonly instanceId: string; readonly position: Point2D }>;
  'device.rotate': IWorkbenchCommand<{ readonly instanceId: string; readonly degrees: number }>;
  'selection.delete': IWorkbenchCommand;
  'selection.rotate': IWorkbenchCommand<{ readonly degrees: number }>;
  'text.move': IWorkbenchCommand<{ readonly target: IFusedTextTarget; readonly offset: Point2D }>;
  'reference.move': IWorkbenchCommand<{ readonly referenceId: string; readonly position: Point2D }>;
  'label.move': IWorkbenchCommand<{ readonly labelId: string; readonly position: Point2D }>;
  'label.setName': IWorkbenchCommand<{ readonly labelId: string; readonly name: string }>;
  'reference.setVoltage': IWorkbenchCommand<{
    readonly referenceId: string;
    readonly voltage: number;
  }>;
  'reference.setName': IWorkbenchCommand<{
    readonly referenceId: string;
    readonly name: string | undefined;
  }>;
  'reference.setRotation': IWorkbenchCommand<{
    readonly referenceId: string;
    readonly rotation: number;
  }>;
  'wire.moveSegment': IWorkbenchCommand<{
    readonly wireId: string;
    readonly segment: number;
    readonly delta: Point2D;
  }>;
  'wire.add': IWorkbenchCommand<
    { readonly from: Endpoint; readonly to: Endpoint; readonly bends?: readonly Point2D[] },
    string
  >;
  'reference.add': IWorkbenchCommand<
    { readonly target: Endpoint; readonly voltage: number; readonly symbol?: 'power' | 'ground' },
    string
  >;
  'label.add': IWorkbenchCommand<{ readonly target: Endpoint; readonly name: string }, string>;
  'document.undo': IWorkbenchCommand;
  'document.redo': IWorkbenchCommand;
  'document.save': IWorkbenchCommand;
  'view.open': IWorkbenchCommand<{
    readonly instanceId: string;
    readonly viewId: string;
    readonly location?: 'sidebar' | 'floating';
  }>;
  'view.close': IWorkbenchCommand<{ readonly instanceId: string; readonly viewId: string }>;
  'view.setLocation': IWorkbenchCommand<{
    readonly instanceId: string;
    readonly viewId: string;
    readonly location: 'sidebar' | 'floating';
  }>;
  'view.setLayout': IWorkbenchCommand<{
    readonly instanceId: string;
    readonly layout: InstanceViewLayout | undefined;
  }>;
}

export type { IWorkbenchViewContainer } from '../workbench/types';

export type IWorkbenchExtensionContext = SharedWorkbenchExtensionContext<IWorkbench>;
export type IWorkbenchView = SharedWorkbenchView<IWorkbenchExtensionContext>;
export type IWorkbenchToolbarItem = SharedWorkbenchToolbarItem<IWorkbenchExtensionContext>;
export type IWorkbenchContributions = SharedWorkbenchContributions<IWorkbenchExtensionContext>;

export interface IWorkbenchOptions extends IFusedTimeLimitOptions {
  readonly observability?: IFusedObservabilityOptions;
  readonly deviceStateProvider?: import('../workbench/runtime/device-state').IDeviceStateProvider;
  /** Caller-owned browser context, automatically resumed on document-wide user gestures. */
  readonly audio?: IFusedAudioOptions;
  readonly container: HTMLElement;
  readonly document: FusedDocument;
  readonly saveDocument?: (document: FusedDocument) => Promise<void>;
  readonly assetProvider?: IAssetProvider;
  /** Document sibling `deviceData/` access for `disk` properties (RFC 0029). */
  readonly deviceData?: IDeviceDataProvider;
  readonly deviceProvider: IDeviceProvider;
  /** Defaults to `compatible` when the device provider supports version resolution. */
  readonly deviceVersionPolicy?: 'compatible' | 'locked';
  readonly programs?: ProgramSources;
  readonly accessProvider?: IWorkbenchAccessProvider;
  readonly viewBaseUrlTemplate: string;
  readonly theme?: WorkbenchTheme;
  readonly readOnly?: boolean;
  readonly step?: TimePs;
  /** Defaults to `realtime`, targeting one second of simulation per elapsed wall-clock second. */
  readonly simulationPacing?: FusedSimulationPacing;
  /** Explicit simulator Wasm hot-shard switch; omitted uses the board default. */
  readonly wasmShards?: boolean;
  /**
   * Translates the boot path in the background after the editor settles in edit mode, so the first
   * run does not pay for it. Defaults to `true`; set `false` to keep the machine idle until asked.
   * Skipped when the browser reports a metered or save-data connection.
   */
  readonly warmup?: boolean;
  /**
   * Overlay extent of one instance; defaults to its geometry bounds at one pixel per local unit.
   *
   * Physical devices express geometry in millimetres, so a board-sized package needs a higher
   * density than the default to stay legible.
   */
  readonly measure?: (instance: IFusedInstancePresentation) => IFusedDisplayLayout;
  readonly contributions?: IWorkbenchContributions;
}

export interface IWorkbench extends IWorkbenchApi<
  FusedDocument,
  IWorkbenchState,
  IWorkbenchCommandMap
> {
  /** Startup distributions over the most recent retained samples. */
  getStartupPerformance(): readonly IFusedStartupSummary[];
  readonly onDidChangeSelection: Event<readonly IWorkbenchTarget[]>;
  readonly onDidRequestOpenProject: Event<{ readonly projectId: string }>;
  getSelection(): readonly IWorkbenchTarget[];
  getTheme(): IWorkbenchTheme;
  setTheme(theme: WorkbenchTheme): void;
  setSelection(targets: readonly IWorkbenchTarget[]): void;
  setMode(mode: WorkbenchMode): Promise<void>;
  readonly debug: IWorkbenchDebugService;
  save(): Promise<void>;
  dispose(): Promise<void>;
}
