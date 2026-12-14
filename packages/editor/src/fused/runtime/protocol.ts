/**
 * Wire contracts of the fused editor 2D display bridge (RFC 0022 / RFC 0025).
 *
 * Re-exports the shared simulation and model contracts from `workbench/runtime/protocol`.
 */
import { defineRpcService } from '@mica-js/core/rpc';
import type { WidgetAudioMountInfo, WidgetAudioState } from '@mica-js/widget/audio-guest';
import type { IFusedAudio } from './audio';
import type { Geometry2D, Point2D } from '@mica-js/document/fused';
import type { RuntimeDiagnostic } from '@mica-js/sdk/fused';
import type {
  FusedDisplayMode,
  FusedResolvedPresentationProps,
  IFusedInstancePresentation,
  IFusedModelClient,
} from '../../workbench/runtime/protocol';

export {
  FUSED_PLACEMENT_PREVIEW_ID,
  fusedDebugService,
  fusedHostPackageService,
  fusedHostResourceService,
  fusedModelChannelService,
  fusedModelSinkService,
  fusedSimulationService,
} from '../../workbench/runtime/protocol';
export type {
  FusedDisplayMode,
  FusedModelEvents,
  FusedModelMethods,
  FusedPresentationProps,
  FusedPresentationValue,
  FusedResolvedPresentationProps,
  FusedSessionStatus,
  FusedSimulationPacing,
  IFusedDebugService,
  IFusedDeviceStateImage,
  IFusedFirmwareSegment,
  IFusedFirmwareSnapshot,
  IFusedHostPackageService,
  IFusedHostResourceService,
  IFusedInstancePresentation,
  IFusedLoadRequest,
  IFusedModelChannelService,
  IFusedModelClient,
  IFusedModelEventWire,
  IFusedModelSinkService,
  IFusedPackageFilesWire,
  IFusedPrepareRequest,
  IFusedPrepareResult,
  IFusedProgramFilesSnapshot,
  IFusedSessionState,
  IFusedSimulationService,
  IFusedWarmupRequest,
} from '../../workbench/runtime/protocol';

/** Package resources one presentation may read (RFC 0022 `ViewAssets`). */
export interface IFusedViewAssets {
  /** Reads one declared package file; bytes are copied into the caller. */
  read(path: string): Promise<Uint8Array>;
  /** Decodes one image; the caller owns the bitmap and must `close()` it. */
  loadImage(path: string): Promise<ImageBitmap>;
}

export type FusedViewInputType = 'pointerdown' | 'pointerup' | 'pointermove';

/** Local pointer input delivered to one presentation (RFC 0022). */
export interface IFusedViewInput {
  readonly type: FusedViewInputType;
  /** Position in the device's local coordinates. */
  readonly position: Point2D;
  /** DOM button number of the event. */
  readonly button: number;
  /** DOM button bit mask of the buttons currently held. */
  readonly buttons: number;
}

/** Context a `view2d.entry` factory receives (RFC 0022). */
export interface IFusedView2DContext {
  readonly mode: FusedDisplayMode;
  readonly props: FusedResolvedPresentationProps;
  readonly geometry: Geometry2D;
  /** Proxy of the owning instance; `undefined` in edit mode and for devices without a model. */
  readonly model: IFusedModelClient | undefined;
  readonly assets: IFusedViewAssets;
  /** Instance audio, independent of overlay rendering and HTML panels. */
  readonly audio: IFusedAudio;
  /** Marks the overlay stale; the host decides when to repaint. */
  invalidate(): void;
}

/** Object a `view2d.entry` default factory returns (RFC 0022). */
export interface IFusedView2D {
  initialize?(): void | Promise<void>;
  renderOverlay?(context: OffscreenCanvasRenderingContext2D): void;
  input?(event: IFusedViewInput): void | Promise<void>;
  dispose?(): void;
}

/** Default export of a `view2d.entry` module. */
export type FusedView2DFactory = (context: IFusedView2DContext) => IFusedView2D;

/** Preparation of the display guest: one mode and the instances of the current session. */
export interface IFusedDisplayPrepareRequest {
  readonly mode: FusedDisplayMode;
  readonly instances: readonly IFusedInstancePresentation[];
}

/** Pixels per local unit and the overlay extent the host reserves for one instance. */
export interface IFusedDisplayLayout {
  /** Overlay width in device pixels. */
  readonly width: number;
  /** Overlay height in device pixels. */
  readonly height: number;
  /** Device pixels per local unit. */
  readonly scale: number;
}

/** One overlay render request. */
export interface IFusedRenderRequest extends IFusedDisplayLayout {
  readonly instanceId: string;
  /** Monotonic request number the frame echoes back, so stale results are dropped. */
  readonly generation: number;
}

/** Rendered overlay of one instance; the bitmap lives in the host after the transfer. */
export interface IFusedOverlayFrame extends IFusedDisplayLayout {
  readonly instanceId: string;
  readonly generation: number;
  readonly bitmap: ImageBitmap;
}

/** A presentation asked for a repaint. */
export interface IFusedInvalidateEvent {
  readonly instanceId: string;
}

/** Display guest, reached through {@link fusedDisplayService}. */
export interface IFusedDisplayService {
  /** Direct display guest to audio worklet lane, transferred by the host. */
  attachAudio(port: MessagePort): void;
  setAudioState(state: WidgetAudioState): void;
  /**
   * Creates the presentation factories of one mode; nothing is initialized yet.
   *
   * It runs before the models exist, so a factory can subscribe to model events and still observe
   * the events the model produces while it initializes.
   */
  prepare(request: IFusedDisplayPrepareRequest): Promise<void>;
  /** Mounts an isolated, edit-mode presentation for the temporary placement instance. */
  preparePreview(instance: IFusedInstancePresentation): Promise<void>;
  /** Renders the currently mounted temporary placement presentation. */
  renderPreview(request: IFusedRenderRequest): Promise<IFusedOverlayFrame | undefined>;
  /** Releases the temporary placement presentation without affecting document instances. */
  releasePreview(): void;
  /**
   * Runs `initialize` of every prepared presentation, after the models are mounted and their initial
   * events were delivered (RFC 0025 startup barrier).
   */
  activate(): Promise<void>;
  /** Renders one overlay; `undefined` when the instance has no dynamic overlay. */
  render(request: IFusedRenderRequest): Promise<IFusedOverlayFrame | undefined>;
  /** Delivers local pointer input; the guest reports a failing handler as `view2d/input-failed`. */
  input(instanceId: string, event: IFusedViewInput): void;
  release(instanceId: string): void;
  dispose(): Promise<void>;
  onDidInvalidate(listener: (change: IFusedInvalidateEvent) => void): () => void;
  onDidReportDiagnostic(listener: (diagnostic: RuntimeDiagnostic) => void): () => void;
}

/** Wire name of the 2D presentation guest. */
export const fusedDisplayService = defineRpcService<IFusedDisplayService>('fused-display');

/** Host opens and revokes instance generations; samples use the separate worklet port. */
export interface IFusedHostAudioService {
  open(instanceId: string): Promise<WidgetAudioMountInfo>;
  close(instanceId: string, session: string): void;
}

export const fusedHostAudioService = defineRpcService<IFusedHostAudioService>('fused-host-audio');
