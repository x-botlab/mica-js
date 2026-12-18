/**
 * `@mica-js/sdk/fused`: author API of the unified device model (RFC 0021) and the production
 * headless runtime of the fused contract (RFC 0024 / RFC 0025 / RFC 0026).
 *
 * The runtime is explicit and in-process: the caller supplies the document, the locked package
 * registry, the module loader and any external resource or firmware project sources. Untrusted
 * browser isolation remains the editor integration's responsibility.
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
  ModelBeaconDetection,
  ModelBeaconScan,
  ModelBodyState,
  ModelBodyStatePatch,
  ModelCameraFormat,
  ModelCameraFrame,
  ModelClient,
  ModelContactSample,
  ModelContext,
  ModelEncoderSample,
  ModelEvent,
  ModelEventEmitter,
  ModelEvents,
  ModelFactory,
  ModelForceTorqueSample,
  ModelGnssSample,
  ModelImuSample,
  ModelInstance,
  ModelMagneticFieldSample,
  ModelModule,
  ModelNetworkBridge,
  ModelNetworkLinkEvent,
  ModelNetworkLinkPatch,
  ModelNetworkPort,
  ModelNetworkPortSpec,
  ModelPhysicsBridge,
  ModelRayArraySample,
  ModelSampleRayHit,
  ModelScalarFieldSample,
  ModelWeldState,
  Params,
  Result,
  Value,
  ValueType,
} from './model.js';
export { MethodError } from './model.js';
export { parseUnifiedManifest, validateModelValue } from '@mica-js/document/fused';

export type {
  CreatedModel,
  FusedModelContext,
  FusedModelFactory,
  ModelBindingOptions,
  ModelInterface,
  RuntimeMethod,
  RuntimeModelClient,
  RuntimeModelEvent,
} from './models.js';
export { ModelBinding, ModelDisconnectedError, ModelFault } from './models.js';

export type { DiagnosticSink, PreparationProblem, RuntimeDiagnostic } from './diagnostics.js';
export { FusedPreparationError, PreparationError } from './diagnostics.js';

export type { FirmwareFormat } from './firmware.js';
export { isDecodedFormat, readonlyBytes } from './firmware.js';
export type {
  MemoryProgram,
  ProgramFiles,
  ProgramSegment,
  ProgramLoader,
  ProgramFormat,
  ProgramReference,
  DiskFormat,
  DebugAddressBits,
  DebugAddressSpace,
  DebugCapabilities,
  DebugEndianness,
  DebugExceptionFilter,
  ModelDebugDeclaration,
} from '@mica-js/document/fused';
export type {
  DebugContinueEvent,
  DebugDiagnosticCode,
  DebugExecutionState,
  DebugResetOptions,
  DebugStepOptions,
  DebugStepResult,
  DebugStopEvent,
  DebugStopReason,
  DebugTargetDescriptor,
  DisassembledInstruction,
  IWorkbenchDebugService,
  MachineBreakpoint,
  ModelDebugTarget,
  RegisterDescriptor,
  RegisterFieldDescriptor,
  RegisterGroupDescriptor,
  VerifiedBreakpoint,
} from './debug.js';
export {
  DEFAULT_DEBUG_STEP_MAX_WAIT_PS,
  MAX_DEBUG_DISASSEMBLE_COUNT,
  MAX_DEBUG_MEMORY_READ_BYTES,
} from './debug.js';
export type {
  ProgramArtifact,
  ProgramFile,
  ProgramTarget,
  ProgramProject,
  ProgramProjectProvider,
  ProgramProjectSelectionRequest,
  ProgramSources,
} from './program.js';
export { PROGRAM_LIMITS, ProgramError, checkProgramPath, createProgramFiles } from './program.js';
export { decodeMemoryProgram } from './program-memory.js';
export type { Fat32Entry, Fat32ErrorCode, Fat32Stats, Fat32Volume } from './fat32.js';
export {
  FAT32_MIN_CLUSTERS,
  FAT32_MIN_IMAGE_BYTES,
  FAT32_SECTOR_SIZE,
  Fat32Error,
  exportFat32Zip,
  formatFat32Image,
  openFat32Volume,
  validateFat32Image,
} from './fat32.js';

export type {
  BoardPropertyValue,
  PropertyResolution,
  PropertyResolutionInput,
  ResolvedProgramMetadata,
  ResourceRequest,
  DiskReader,
  DiskWriter,
  ResourceResolver,
} from './properties.js';
export { resolveInstanceProperties } from './properties.js';
export type {
  PreparedDevice,
  PreparedInstance,
  PreparedModel,
  PreparedSession,
} from './prepare.js';
export { prepareFusedSession } from './prepare.js';
export type { VerifiedPackage } from './package.js';
export {
  MICA_HOST_API_VERSION,
  isPackagePath,
  openDevicePackage,
  satisfiesRange,
} from './package.js';
export type { DeviceReleaseCandidate } from './version-resolution.js';
export { resolveCompatibleDeviceLock, selectDeviceRelease } from './version-resolution.js';

export type {
  HeadlessRuntime,
  HeadlessRuntimeNetworkHooks,
  HeadlessRuntimeOptions,
  HeadlessRuntimePhysicsHooks,
  RuntimePinSample,
  RuntimeState,
} from './runtime.js';
export { createHeadlessRuntime, FusedRuntimeError } from './runtime.js';
