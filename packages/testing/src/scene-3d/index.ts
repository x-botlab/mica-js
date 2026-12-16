/**
 * @deprecated `@mica-js/testing/scene-3d` is frozen and superseded by `@zerobitlab/test` (`zerobit test`).
 */
export {
  Scene3DTestbenchError,
  createScene3DTestbench,
  type Scene3DAnySensorSample,
  type Scene3DBodyView,
  type Scene3DContactPoint,
  type Scene3DElectricalView,
  type Scene3DEventSelector,
  type Scene3DInspectableView,
  type Scene3DInvariant,
  type Scene3DPhysicsView,
  type Scene3DSampleConfig,
  type Scene3DTestbench,
  type Scene3DTestbenchErrorCode,
  type Scene3DTestbenchOptions,
  type Scene3DTestbenchView,
} from './testbench';
export {
  createMockPhysicsEngine,
  createMockPhysicsWorld,
  type MockActuatorCommandEntry,
  type MockContactForce,
  type MockPhysicsEngine,
  type MockPhysicsEngineOptions,
  type MockPhysicsStepContext,
  type MockPhysicsWorld,
  type MockPhysicsWorldOptions,
  type MockWrenchEntry,
} from './mock-physics';
export {
  applyScene3DOverrides,
  type Scene3DDisconnectSelector,
  type Scene3DInitialPoseOverride,
  type Scene3DTestOverrides,
} from './overrides';
export {
  composeQuat,
  deviationFromPath,
  distanceMm,
  distanceXZMm,
  maxValue,
  minValue,
  normalizeQuat,
  overshoot,
  peakAbs,
  quatFromEulerYxzDeg,
  quatFromEulerYxzRad,
  quatToEulerDeg,
  quatToEulerRad,
  settlingTime,
  steadyStateError,
  tiltAngleRad,
  type QuatXyzw,
  type Scene3DEulerAngles,
  type Scene3DPathDeviation,
  type Scene3DSamplePoint,
  type Vec3,
} from './math';
export {
  Scene3DReplayError,
  decodeReplaySensorDebugSnapshot,
  encodeReplaySensorDebugSnapshot,
  findReplayElectricalSnapshot,
  findReplaySensorDebugSnapshot,
  interpolateReplayPoseFrame,
  parseScene3DReplayBundle,
  serializeScene3DReplayBundle,
  type Scene3DReplayBundle,
  type Scene3DReplayCameraFrame,
  type Scene3DReplayChannelPoint,
  type Scene3DReplayFrame,
  type Scene3DReplayMarker,
  type Scene3DReplayMarkerKind,
  type Scene3DReplayMeta,
  type Scene3DReplayOption,
  type Scene3DReplayRayArray,
  type Scene3DReplayRecipe,
  type Scene3DReplayRecordOptions,
  type Scene3DReplaySensorDebugSnapshot,
  type Scene3DReplayStimulus,
} from './replay';
export { ms, ns, ps, seconds, us } from '../time';
export type { TimePs } from '@mica-js/core';
export type { Disposable, Event } from '@mica-js/sdk/device';
export type { DeviceLock, DeviceRegistry, PackageFiles } from '@mica-js/document/fused';
export type { Scene3DDocument, Scene3DPath, Scene3DPose } from '@mica-js/document/scene-3d';
export type { ModelEvent, RuntimeDiagnostic, RuntimeModelClient } from '@mica-js/sdk/fused';
export type {
  PhysicsEngine,
  PhysicsExternalWrench,
  PhysicsWorld,
  Scene3DBodyRef,
  Scene3DElectricalFault,
  Scene3DElectricalPinState,
  Scene3DElectricalSnapshot,
} from '@mica-js/sdk/view3d';
