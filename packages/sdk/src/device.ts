export { prepareJitAot, registerJitTemplates } from '@mica-js/simulator/device';
export type {
  BorrowedBytes,
  ReadonlyBytes,
  ProcessBatchTarget,
  ProcessBatchRegistration,
  JitBatchMark,
  ChannelMessage,
  Notification,
  DeviceAdapter,
  DeviceBatch,
  DeviceContext,
  DeviceFactory,
  InputChannel,
  InputNotification,
  TopicBridge,
  TopicMessage,
  JitHost,
  JitOptions,
  JitRegistration,
  JitTraceHints,
  JitTemplate,
  JitTemplateDecoder,
  JitTemplateHost,
  JitTranslate,
  JitTranslateInput,
  JitCodeRegion,
  JitCodeRegionView,
  JitCodeChange,
  JitCodeMetadata,
  JitCodeMetadataInput,
  JitCodeMetadataProvider,
  JitDelay,
  JitPolling,
  JitPollingCheckpoint,
  InstructionHook,
  Disposable,
  Event,
} from '@mica-js/simulator';

/**
 * Author-facing contracts of the unified device model (RFC 0021) and its property values
 * (RFC 0026).
 *
 * Model entries and display entries import the model context, instance, client and payload types
 * from this entry. Runtime implementations (`createHeadlessRuntime`, `prepareFusedSession`,
 * package opening, firmware decoding) and host preparation types stay in `@mica-js/sdk/fused`.
 */
export type {
  AsyncMethods,
  CompositeBoardBlueprint,
  CompositeBoardDefinition,
  CompositeBoardDeviceEntry,
  CompositeBoardInstanceSpec,
  CompositeBoardNetPin,
  CompositeBoardNetSpec,
  CompositeOuterAdapter,
  CompositeOuterContext,
  CompositeSubModelHandle,
  EventListeners,
  Methods,
  ModelClient,
  ModelContext,
  ModelEvent,
  ModelEventEmitter,
  ModelEvents,
  ModelFactory,
  ModelInstance,
  ModelModule,
  Params,
  Result,
  Value,
  ValueType,
} from './fused/model.js';
export type { MethodError } from './fused/model.js';
export type { FirmwareImage, FirmwareSegment } from '@mica-js/document/fused';
export type { MemoryProgram, ProgramFiles, ProgramSegment } from '@mica-js/document/fused';
