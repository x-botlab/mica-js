import {
  backendDebugService,
  backendHostService,
  backendNetHostService,
  backendSimService,
  type BackendBinaryOverride,
  type BackendFault,
  type BackendModelDescriptor,
  type BackendStartRequest,
  type BackendStartResult,
  type IBackendDebugService,
  type IBackendHostService,
  type IBackendNetHostService,
  type IBackendSimService,
} from '@mica-js/backend';

export type Scene3DWorkerBinaryOverride = BackendBinaryOverride;
export type Scene3DWorkerModelDescriptor = BackendModelDescriptor;
export type Scene3DCosimWorkerStartRequest = BackendStartRequest;
export type Scene3DCosimWorkerStartResult = BackendStartResult;
export type Scene3DCosimWorkerFault = BackendFault;
export type IScene3DPackageHostService = IBackendHostService;
export type IScene3DNetworkHostService = IBackendNetHostService;
export type IScene3DCosimService = IBackendSimService;
export type IScene3DDebugService = IBackendDebugService;

export const scene3dPackageHostService = backendHostService;
export const scene3dNetworkHostService = backendNetHostService;
export const scene3dCosimService = backendSimService;
export const scene3dDebugService = backendDebugService;
