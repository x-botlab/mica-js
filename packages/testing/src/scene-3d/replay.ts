import { timePs, type TimePs } from '@mica-js/core';
import type { PhysicsSensorDebugRequest, Scene3DReplayBundle } from '@mica-js/sdk/view3d';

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
  type Scene3DReplayRayArray,
  type Scene3DReplayRecipe,
  type Scene3DReplaySensorDebugSnapshot,
  type Scene3DReplayStimulus,
} from '@mica-js/sdk/view3d';

export interface Scene3DReplayRecordOptions {
  readonly mode?: 'off' | 'on-failure' | 'always';
  readonly every?: TimePs;
  readonly includeDebug?: boolean;
  readonly includeElectrical?: boolean;
  readonly sensorDebug?: boolean | PhysicsSensorDebugRequest;
  readonly onEmit?: (bundle: Scene3DReplayBundle) => void | Promise<void>;
}

export type Scene3DReplayOption = boolean | 'on-failure' | 'always' | Scene3DReplayRecordOptions;

export interface NormalizedReplayConfig {
  readonly mode: 'off' | 'on-failure' | 'always';
  readonly stride: number;
  readonly includeDebug: boolean;
  readonly includeElectrical: boolean;
  readonly sensorDebugRequest?: PhysicsSensorDebugRequest;
  readonly onEmit?: (bundle: Scene3DReplayBundle) => void | Promise<void>;
}

const DEFAULT_SENSOR_DEBUG: PhysicsSensorDebugRequest = {
  rayArrays: true,
  dynamicWelds: true,
  beacons: true,
  forceTorque: true,
};

export function normalizeReplayOption(
  option: Scene3DReplayOption | undefined,
  step: TimePs,
): NormalizedReplayConfig {
  if (option === undefined || option === false) {
    return {
      mode: 'off',
      stride: 1,
      includeDebug: true,
      includeElectrical: true,
    };
  }
  if (option === true || option === 'always') {
    return {
      mode: 'always',
      stride: 1,
      includeDebug: true,
      includeElectrical: true,
    };
  }
  if (option === 'on-failure') {
    return {
      mode: 'on-failure',
      stride: 1,
      includeDebug: true,
      includeElectrical: true,
    };
  }

  let stride = 1;
  if (option.every !== undefined) {
    const every = timePs(option.every);
    if (every <= 0 || every % step !== 0) {
      throw new RangeError('Replay interval must be a positive multiple of the fixed step');
    }
    stride = every / step;
  }

  const sensorDebugRequest =
    option.sensorDebug === true
      ? { ...DEFAULT_SENSOR_DEBUG }
      : option.sensorDebug === false || option.sensorDebug === undefined
        ? undefined
        : { ...option.sensorDebug };

  return {
    mode: option.mode ?? 'on-failure',
    stride,
    includeDebug: option.includeDebug ?? true,
    includeElectrical: option.includeElectrical ?? true,
    ...(sensorDebugRequest === undefined ? {} : { sensorDebugRequest }),
    ...(option.onEmit === undefined ? {} : { onEmit: option.onEmit }),
  };
}
