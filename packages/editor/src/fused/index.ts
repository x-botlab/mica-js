/**
 * @deprecated `@mica-js/editor/fused` 2D 融合编辑器入口已冻结演进，仅保留源码与既有能力兼容。
 * 新项目请使用推荐主入口 `@mica-js/editor/scene-3d`（`createScene3DWorkbench`）。
 */
export type {
  IDeviceStateBinding,
  IDeviceStateKey,
  IDeviceStateProvider,
} from '../workbench/runtime/device-state';
export { createWorkbench } from './workbench';
export type * from './types';
export type * from './runtime/audio';
export type {
  FusedLogSource,
  FusedStartupKind,
  FusedStartupOutcome,
  FusedWarmupProgress,
  IFusedLogRecord,
  IFusedObservabilityOptions,
  IFusedStartupSample,
  IFusedStartupSummary,
} from '../workbench/runtime/observability';
export type { FusedSimulationPacing } from './runtime/protocol';
export type * from '../workbench/providers';
export type {
  IWorkbenchTheme,
  IResolvedWorkbenchTheme,
  WorkbenchTheme,
  WorkbenchThemeAppearance,
  WorkbenchColorToken,
  WorkbenchThemeColors,
} from './theme';
export {
  WORKBENCH_THEME_CSS_VARIABLES,
  WORKBENCH_DARK_COLORS,
  WORKBENCH_LIGHT_COLORS,
} from './theme';
export {
  createContextKeyService,
  parseCondition,
  ConditionError,
  ContextRegistrationError,
} from './context';
export type {
  IContextKeyService,
  IContextKey,
  IContextScope,
  ICondition,
  IContextChangeEvent,
  ContextValue,
} from './context';
export type {
  DeviceLock,
  FusedDocument,
  Endpoint,
  PropertyValue,
  Placement2D,
  Point2D,
} from '@mica-js/document/fused';
export type {
  DebugAddressBits,
  DebugAddressSpace,
  DebugCapabilities,
  DebugContinueEvent,
  DebugEndianness,
  DebugExceptionFilter,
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
  ModelDebugDeclaration,
  RegisterDescriptor,
  RegisterFieldDescriptor,
  RegisterGroupDescriptor,
  VerifiedBreakpoint,
} from '@mica-js/sdk/fused';
export type { Event, Disposable } from '@mica-js/core/lifecycle';
export type { TimePs } from '@mica-js/core';
