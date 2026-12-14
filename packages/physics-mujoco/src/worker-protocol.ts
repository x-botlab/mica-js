import {
  backendDebugService,
  backendHostService,
  backendSimService,
  type BackendBinaryOverride,
  type BackendFault,
  type BackendModelDescriptor,
  type BackendStartRequest,
  type BackendStartResult,
  type IBackendDebugService,
  type IBackendHostService,
  type IBackendSimService,
} from '@mica-js/backend';
import type { DebugTargetDescriptor } from '@mica-js/sdk/fused';

export type Scene3DWorkerBinaryOverride = BackendBinaryOverride;
export type Scene3DWorkerModelDescriptor = BackendModelDescriptor;
export type Scene3DCosimWorkerStartRequest = BackendStartRequest & {
  /** @deprecated Pass `engineOptions: { wasmUrl }` via `@mica-js/backend` instead. */
  readonly wasmUrl?: string;
};
export type Scene3DCosimWorkerStartResult = BackendStartResult & {
  readonly debugTargets: readonly DebugTargetDescriptor[];
};
export type Scene3DCosimWorkerFault = BackendFault;
export type IScene3DPackageHostService = IBackendHostService;
export type IScene3DCosimService = IBackendSimService;
export type IScene3DDebugService = IBackendDebugService;

export const scene3dPackageHostService = backendHostService;
export const scene3dCosimService = backendSimService;
export const scene3dDebugService = backendDebugService;
