import { openScene3D, type Scene3DDocument } from '@mica-js/document/scene-3d';
import type {
  Scene3DElectricalFault,
  Scene3DElectricalPinState,
  Scene3DElectricalSnapshot,
} from './electrical.js';
import {
  PHYSICS_BODY_FLAG_DISCONTINUOUS,
  PHYSICS_BODY_FLAG_VISIBLE,
  type PhysicsSensorDebugBeaconLink,
  type PhysicsSensorDebugForceTorque,
  type PhysicsSensorDebugRayArray,
  type PhysicsSensorDebugSnapshot,
  type PhysicsSensorDebugWeld,
  type PhysicsWorldPoseFrame,
  type Scene3DBodyRef,
} from './physics.js';
import type { View3DTouchPhase } from './types.js';

export type Scene3DReplayMarkerKind = 'wrench' | 'fault' | 'invariant' | 'event';

export interface Scene3DReplayMarker {
  readonly timeMs: number;
  readonly kind: Scene3DReplayMarkerKind;
  readonly label: string;
}

export type Scene3DReplayStimulus =
  | {
      readonly timeMs: number;
      readonly kind: 'wrench';
      readonly instanceId: string;
      readonly bodyId: string;
      readonly forceN?: readonly [number, number, number];
      readonly torqueNm?: readonly [number, number, number];
      readonly localPointMm?: readonly [number, number, number];
      readonly durationMs?: number;
    }
  | {
      readonly timeMs: number;
      readonly kind: 'control';
      readonly instanceId: string;
      readonly controlId: string;
      readonly value: number;
    }
  | {
      readonly timeMs: number;
      readonly kind: 'touch';
      readonly instanceId: string;
      readonly surfaceId: string;
      readonly phase: View3DTouchPhase;
      readonly u: number;
      readonly v: number;
      readonly localPointMm: readonly [number, number, number];
      readonly instancePointMm: readonly [number, number, number];
    };

export interface Scene3DReplayMeta {
  readonly createdAt: string;
  readonly stepMs: number;
  readonly durationMs: number;
  readonly outcome: 'passed' | 'failed';
  readonly failureMessage?: string;
}

export interface Scene3DReplayRecipe {
  readonly document: Scene3DDocument;
  readonly seed: number;
  readonly stimuli: readonly Scene3DReplayStimulus[];
}

export interface Scene3DReplayFrame {
  readonly simTimeMs: number;
  readonly bodyPoses: readonly number[];
  readonly bodyFlags?: readonly number[];
  readonly bodyComs?: readonly number[];
  readonly contactForces?: readonly number[];
}

export interface Scene3DReplayRayArray {
  readonly instanceId: string;
  readonly rayArrayId: string;
  readonly originMm: readonly [number, number, number];
  readonly endpointsMm: readonly number[];
  readonly hits: readonly number[];
}

export interface Scene3DReplayCameraFrame {
  readonly instanceId: string;
  readonly cameraId: string;
  readonly width: number;
  readonly height: number;
  readonly format: 'gray' | 'rgb' | 'depth';
  readonly nearMm: number;
  readonly farMm: number;
  readonly data: readonly number[];
}

export interface Scene3DReplaySensorDebugSnapshot {
  readonly simTimeMs: number;
  readonly rayArrays?: readonly Scene3DReplayRayArray[];
  readonly dynamicWelds?: readonly PhysicsSensorDebugWeld[];
  readonly beaconLinks?: readonly PhysicsSensorDebugBeaconLink[];
  readonly forceTorques?: readonly PhysicsSensorDebugForceTorque[];
  readonly cameras?: readonly Scene3DReplayCameraFrame[];
}

export interface Scene3DReplayChannelPoint {
  readonly simTimeMs: number;
  readonly value: unknown;
}

export interface Scene3DReplayBundle {
  readonly version: 1;
  readonly meta: Scene3DReplayMeta;
  readonly recipe: Scene3DReplayRecipe;
  readonly bodyOrder: readonly Scene3DBodyRef[];
  readonly frames: readonly Scene3DReplayFrame[];
  readonly electricalSnapshots?: readonly Scene3DElectricalSnapshot[];
  readonly sensorDebugSnapshots?: readonly Scene3DReplaySensorDebugSnapshot[];
  readonly channels?: Readonly<Record<string, readonly Scene3DReplayChannelPoint[]>>;
  readonly markers?: readonly Scene3DReplayMarker[];
}

export class Scene3DReplayError extends Error {
  readonly code = 'testing/unsupported-replay-version' as const;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'Scene3DReplayError';
  }
}

function failReplay(message: string, options?: ErrorOptions): never {
  throw new Scene3DReplayError(message, options);
}

function asRecord(value: unknown, pointer: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    failReplay(`${pointer} must be an object`);
  }
  return value as Record<string, unknown>;
}

function asArray(value: unknown, pointer: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    failReplay(`${pointer} must be an array`);
  }
  return value;
}

function asString(value: unknown, pointer: string): string {
  if (typeof value !== 'string') {
    failReplay(`${pointer} must be a string`);
  }
  return value;
}

function asNonEmptyString(value: unknown, pointer: string): string {
  const s = asString(value, pointer);
  if (s.trim().length === 0) {
    failReplay(`${pointer} must be a non-empty string`);
  }
  return s;
}

function asFiniteNumber(value: unknown, pointer: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    failReplay(`${pointer} must be a finite number`);
  }
  return value;
}

function asNonNegativeNumber(value: unknown, pointer: string): number {
  const n = asFiniteNumber(value, pointer);
  if (n < 0) failReplay(`${pointer} must be non-negative`);
  return n;
}

function asPositiveNumber(value: unknown, pointer: string): number {
  const n = asFiniteNumber(value, pointer);
  if (n <= 0) failReplay(`${pointer} must be positive`);
  return n;
}

function asInteger(value: unknown, pointer: string): number {
  const n = asFiniteNumber(value, pointer);
  if (!Number.isInteger(n)) failReplay(`${pointer} must be an integer`);
  return n;
}

function asVec3(value: unknown, pointer: string): readonly [number, number, number] {
  const arr = asArray(value, pointer);
  if (arr.length !== 3) failReplay(`${pointer} must have length 3`);
  return [
    asFiniteNumber(arr[0], `${pointer}[0]`),
    asFiniteNumber(arr[1], `${pointer}[1]`),
    asFiniteNumber(arr[2], `${pointer}[2]`),
  ];
}

function asNumberArray(
  value: unknown,
  pointer: string,
  expectedLength?: number,
): readonly number[] {
  const arr = asArray(value, pointer);
  if (expectedLength !== undefined && arr.length !== expectedLength) {
    failReplay(`${pointer} must have length ${expectedLength}, received ${arr.length}`);
  }
  return arr.map((item, idx) => asFiniteNumber(item, `${pointer}[${idx}]`));
}

function asBoolean(value: unknown, pointer: string): boolean {
  if (typeof value !== 'boolean') {
    failReplay(`${pointer} must be a boolean`);
  }
  return value;
}

function validateStimulus(raw: unknown, pointer: string): Scene3DReplayStimulus {
  const obj = asRecord(raw, pointer);
  const timeMs = asNonNegativeNumber(obj.timeMs, `${pointer}.timeMs`);
  if (obj.kind === 'wrench') {
    return {
      timeMs,
      kind: 'wrench',
      instanceId: asNonEmptyString(obj.instanceId, `${pointer}.instanceId`),
      bodyId: asNonEmptyString(obj.bodyId, `${pointer}.bodyId`),
      ...(obj.forceN === undefined ? {} : { forceN: asVec3(obj.forceN, `${pointer}.forceN`) }),
      ...(obj.torqueNm === undefined
        ? {}
        : { torqueNm: asVec3(obj.torqueNm, `${pointer}.torqueNm`) }),
      ...(obj.localPointMm === undefined
        ? {}
        : { localPointMm: asVec3(obj.localPointMm, `${pointer}.localPointMm`) }),
      ...(obj.durationMs === undefined
        ? {}
        : { durationMs: asNonNegativeNumber(obj.durationMs, `${pointer}.durationMs`) }),
    };
  }
  if (obj.kind === 'control') {
    return {
      timeMs,
      kind: 'control',
      instanceId: asNonEmptyString(obj.instanceId, `${pointer}.instanceId`),
      controlId: asNonEmptyString(obj.controlId, `${pointer}.controlId`),
      value: asFiniteNumber(obj.value, `${pointer}.value`),
    };
  }
  if (obj.kind === 'touch') {
    const phase = obj.phase;
    if (phase !== 'down' && phase !== 'move' && phase !== 'up' && phase !== 'cancel') {
      failReplay(`${pointer}.phase must be "down", "move", "up", or "cancel"`);
    }
    const u = asFiniteNumber(obj.u, `${pointer}.u`);
    const v = asFiniteNumber(obj.v, `${pointer}.v`);
    if (u < 0 || u > 1 || v < 0 || v > 1) {
      failReplay(`${pointer}.u and .v must be in [0, 1]`);
    }
    return {
      timeMs,
      kind: 'touch',
      instanceId: asNonEmptyString(obj.instanceId, `${pointer}.instanceId`),
      surfaceId: asNonEmptyString(obj.surfaceId, `${pointer}.surfaceId`),
      phase,
      u,
      v,
      localPointMm: asVec3(obj.localPointMm, `${pointer}.localPointMm`),
      instancePointMm: asVec3(obj.instancePointMm, `${pointer}.instancePointMm`),
    };
  }
  failReplay(`${pointer}.kind must be "wrench", "control", or "touch"`);
}

function validateElectricalSnapshot(raw: unknown, pointer: string): Scene3DElectricalSnapshot {
  const obj = asRecord(raw, pointer);
  const simTimeMs = asNonNegativeNumber(obj.simTimeMs, `${pointer}.simTimeMs`);
  const pins: Scene3DElectricalPinState[] = asArray(obj.pins, `${pointer}.pins`).map(
    (entry, idx) => {
      const pPtr = `${pointer}.pins[${idx}]`;
      const pObj = asRecord(entry, pPtr);
      const voltage =
        pObj.voltage === null ? null : asFiniteNumber(pObj.voltage, `${pPtr}.voltage`);
      if (pObj.level !== 'low' && pObj.level !== 'high' && pObj.level !== 'unknown') {
        failReplay(`${pPtr}.level must be "low", "high", or "unknown"`);
      }
      if (pObj.status !== 'valid' && pObj.status !== 'floating') {
        failReplay(`${pPtr}.status must be "valid" or "floating"`);
      }
      return {
        instanceId: asNonEmptyString(pObj.instanceId, `${pPtr}.instanceId`),
        pin: asNonEmptyString(pObj.pin, `${pPtr}.pin`),
        voltage,
        level: pObj.level,
        status: pObj.status,
      };
    },
  );
  const faults: Scene3DElectricalFault[] = asArray(obj.faults, `${pointer}.faults`).map(
    (entry, idx) => {
      const fPtr = `${pointer}.faults[${idx}]`;
      const fObj = asRecord(entry, fPtr);
      return {
        code: asNonEmptyString(fObj.code, `${fPtr}.code`),
        message: asString(fObj.message, `${fPtr}.message`),
        ...(fObj.instanceId === undefined
          ? {}
          : { instanceId: asNonEmptyString(fObj.instanceId, `${fPtr}.instanceId`) }),
      };
    },
  );
  return { simTimeMs, pins, faults };
}

function validateSensorDebugSnapshot(
  raw: unknown,
  pointer: string,
): Scene3DReplaySensorDebugSnapshot {
  const obj = asRecord(raw, pointer);
  const simTimeMs = asNonNegativeNumber(obj.simTimeMs, `${pointer}.simTimeMs`);

  const rayArrays =
    obj.rayArrays === undefined
      ? undefined
      : asArray(obj.rayArrays, `${pointer}.rayArrays`).map((entry, idx) => {
          const rPtr = `${pointer}.rayArrays[${idx}]`;
          const rObj = asRecord(entry, rPtr);
          return {
            instanceId: asNonEmptyString(rObj.instanceId, `${rPtr}.instanceId`),
            rayArrayId: asNonEmptyString(rObj.rayArrayId, `${rPtr}.rayArrayId`),
            originMm: asVec3(rObj.originMm, `${rPtr}.originMm`),
            endpointsMm: asNumberArray(rObj.endpointsMm, `${rPtr}.endpointsMm`),
            hits: asNumberArray(rObj.hits, `${rPtr}.hits`),
          };
        });

  const dynamicWelds =
    obj.dynamicWelds === undefined
      ? undefined
      : asArray(obj.dynamicWelds, `${pointer}.dynamicWelds`).map((entry, idx) => {
          const wPtr = `${pointer}.dynamicWelds[${idx}]`;
          const wObj = asRecord(entry, wPtr);
          return {
            instanceId: asNonEmptyString(wObj.instanceId, `${wPtr}.instanceId`),
            weldId: asNonEmptyString(wObj.weldId, `${wPtr}.weldId`),
            engaged: asBoolean(wObj.engaged, `${wPtr}.engaged`),
            attached: asBoolean(wObj.attached, `${wPtr}.attached`),
            ...(wObj.pulling === undefined
              ? {}
              : { pulling: asBoolean(wObj.pulling, `${wPtr}.pulling`) }),
            anchorMm: asVec3(wObj.anchorMm, `${wPtr}.anchorMm`),
            ...(wObj.targetMm === undefined
              ? {}
              : { targetMm: asVec3(wObj.targetMm, `${wPtr}.targetMm`) }),
          };
        });

  const beaconLinks =
    obj.beaconLinks === undefined
      ? undefined
      : asArray(obj.beaconLinks, `${pointer}.beaconLinks`).map((entry, idx) => {
          const bPtr = `${pointer}.beaconLinks[${idx}]`;
          const bObj = asRecord(entry, bPtr);
          const pts = asNumberArray(bObj.pointsMm, `${bPtr}.pointsMm`, 6);
          return {
            receiverInstanceId: asNonEmptyString(
              bObj.receiverInstanceId,
              `${bPtr}.receiverInstanceId`,
            ),
            receiverId: asNonEmptyString(bObj.receiverId, `${bPtr}.receiverId`),
            beaconId: asNonEmptyString(bObj.beaconId, `${bPtr}.beaconId`),
            pointsMm: [pts[0]!, pts[1]!, pts[2]!, pts[3]!, pts[4]!, pts[5]!] as const,
            los: asBoolean(bObj.los, `${bPtr}.los`),
            distanceMm: asFiniteNumber(bObj.distanceMm, `${bPtr}.distanceMm`),
          };
        });

  const forceTorques =
    obj.forceTorques === undefined
      ? undefined
      : asArray(obj.forceTorques, `${pointer}.forceTorques`).map((entry, idx) => {
          const ftPtr = `${pointer}.forceTorques[${idx}]`;
          const ftObj = asRecord(entry, ftPtr);
          return {
            instanceId: asNonEmptyString(ftObj.instanceId, `${ftPtr}.instanceId`),
            sensorId: asNonEmptyString(ftObj.sensorId, `${ftPtr}.sensorId`),
            originMm: asVec3(ftObj.originMm, `${ftPtr}.originMm`),
            forceWorldN: asVec3(ftObj.forceWorldN, `${ftPtr}.forceWorldN`),
            torqueNm: asVec3(ftObj.torqueNm, `${ftPtr}.torqueNm`),
          };
        });

  const cameras =
    obj.cameras === undefined
      ? undefined
      : asArray(obj.cameras, `${pointer}.cameras`).map((entry, idx): Scene3DReplayCameraFrame => {
          const cPtr = `${pointer}.cameras[${idx}]`;
          const cObj = asRecord(entry, cPtr);
          const format = cObj.format;
          if (format !== 'gray' && format !== 'rgb' && format !== 'depth') {
            failReplay(`${cPtr}.format must be "gray", "rgb", or "depth"`);
          }
          return {
            instanceId: asNonEmptyString(cObj.instanceId, `${cPtr}.instanceId`),
            cameraId: asNonEmptyString(cObj.cameraId, `${cPtr}.cameraId`),
            width: asInteger(cObj.width, `${cPtr}.width`),
            height: asInteger(cObj.height, `${cPtr}.height`),
            format,
            nearMm: asFiniteNumber(cObj.nearMm, `${cPtr}.nearMm`),
            farMm: asFiniteNumber(cObj.farMm, `${cPtr}.farMm`),
            data: asNumberArray(cObj.data, `${cPtr}.data`),
          };
        });

  return {
    simTimeMs,
    ...(rayArrays === undefined ? {} : { rayArrays }),
    ...(dynamicWelds === undefined ? {} : { dynamicWelds }),
    ...(beaconLinks === undefined ? {} : { beaconLinks }),
    ...(forceTorques === undefined ? {} : { forceTorques }),
    ...(cameras === undefined ? {} : { cameras }),
  };
}

/**
 * Parses and validates a version-1 Scene3D replay bundle (RFC 0035).
 * Rejects unknown versions or malformed structures with `Scene3DReplayError`
 * (`code: 'testing/unsupported-replay-version'`).
 */
export function parseScene3DReplayBundle(input: unknown): Scene3DReplayBundle {
  let rawValue: unknown = input;
  if (typeof input === 'string') {
    try {
      rawValue = JSON.parse(input);
    } catch (cause) {
      failReplay('Replay bundle is not valid JSON', { cause });
    }
  }
  const root = asRecord(rawValue, '$');
  if (root.version !== 1) {
    failReplay(`Unsupported replay bundle version ${String(root.version)}; expected 1`);
  }

  const metaObj = asRecord(root.meta, '$.meta');
  if (metaObj.outcome !== 'passed' && metaObj.outcome !== 'failed') {
    failReplay('$.meta.outcome must be "passed" or "failed"');
  }
  const meta: Scene3DReplayMeta = {
    createdAt: asNonEmptyString(metaObj.createdAt, '$.meta.createdAt'),
    stepMs: asPositiveNumber(metaObj.stepMs, '$.meta.stepMs'),
    durationMs: asNonNegativeNumber(metaObj.durationMs, '$.meta.durationMs'),
    outcome: metaObj.outcome,
    ...(metaObj.failureMessage === undefined
      ? {}
      : { failureMessage: asString(metaObj.failureMessage, '$.meta.failureMessage') }),
  };

  const recipeObj = asRecord(root.recipe, '$.recipe');
  const opened = openScene3D(structuredClone(recipeObj.document));
  if (!opened.ok || opened.diagnostics.some((d) => d.severity === 'error')) {
    const detail = opened.diagnostics.map((d) => `${d.pointer}: ${d.message}`).join('; ');
    failReplay(`Invalid $.recipe.document: ${detail}`);
  }
  const recipe: Scene3DReplayRecipe = {
    document: opened.document,
    seed: asInteger(recipeObj.seed, '$.recipe.seed'),
    stimuli: asArray(recipeObj.stimuli, '$.recipe.stimuli').map((s, idx) =>
      validateStimulus(s, `$.recipe.stimuli[${idx}]`),
    ),
  };

  const bodyOrder: Scene3DBodyRef[] = asArray(root.bodyOrder, '$.bodyOrder').map((entry, idx) => {
    const ptr = `$.bodyOrder[${idx}]`;
    const obj = asRecord(entry, ptr);
    return {
      instanceId: asNonEmptyString(obj.instanceId, `${ptr}.instanceId`),
      bodyId: asNonEmptyString(obj.bodyId, `${ptr}.bodyId`),
    };
  });

  const bodyCount = bodyOrder.length;
  let lastSimTimeMs = -Infinity;
  const frames: Scene3DReplayFrame[] = asArray(root.frames, '$.frames').map((entry, idx) => {
    const ptr = `$.frames[${idx}]`;
    const obj = asRecord(entry, ptr);
    const simTimeMs = asNonNegativeNumber(obj.simTimeMs, `${ptr}.simTimeMs`);
    if (simTimeMs < lastSimTimeMs) {
      failReplay(`${ptr}.simTimeMs (${simTimeMs}) must be monotonically non-decreasing`);
    }
    lastSimTimeMs = simTimeMs;
    const bodyPoses = asNumberArray(obj.bodyPoses, `${ptr}.bodyPoses`, bodyCount * 7);
    let bodyFlags: readonly number[] | undefined;
    if (obj.bodyFlags !== undefined) {
      bodyFlags = asNumberArray(obj.bodyFlags, `${ptr}.bodyFlags`, bodyCount).map((flag, fIdx) => {
        if (!Number.isInteger(flag) || flag < 0 || flag > 255) {
          failReplay(`${ptr}.bodyFlags[${fIdx}] must be an integer in [0, 255]`);
        }
        return flag;
      });
    }
    const bodyComs =
      obj.bodyComs === undefined
        ? undefined
        : asNumberArray(obj.bodyComs, `${ptr}.bodyComs`, bodyCount * 3);
    let contactForces: readonly number[] | undefined;
    if (obj.contactForces !== undefined) {
      contactForces = asNumberArray(obj.contactForces, `${ptr}.contactForces`);
      if (contactForces.length % 7 !== 0) {
        failReplay(`${ptr}.contactForces length must be a multiple of 7`);
      }
    }
    return {
      simTimeMs,
      bodyPoses,
      ...(bodyFlags === undefined ? {} : { bodyFlags }),
      ...(bodyComs === undefined ? {} : { bodyComs }),
      ...(contactForces === undefined ? {} : { contactForces }),
    };
  });

  const electricalSnapshots =
    root.electricalSnapshots === undefined
      ? undefined
      : asArray(root.electricalSnapshots, '$.electricalSnapshots').map((entry, idx) =>
          validateElectricalSnapshot(entry, `$.electricalSnapshots[${idx}]`),
        );

  const sensorDebugSnapshots =
    root.sensorDebugSnapshots === undefined
      ? undefined
      : asArray(root.sensorDebugSnapshots, '$.sensorDebugSnapshots').map((entry, idx) =>
          validateSensorDebugSnapshot(entry, `$.sensorDebugSnapshots[${idx}]`),
        );

  let channels: Record<string, readonly Scene3DReplayChannelPoint[]> | undefined;
  if (root.channels !== undefined) {
    const channelsObj = asRecord(root.channels, '$.channels');
    channels = Object.create(null) as Record<string, readonly Scene3DReplayChannelPoint[]>;
    for (const [name, list] of Object.entries(channelsObj)) {
      const cPtr = `$.channels[${JSON.stringify(name)}]`;
      channels[name] = asArray(list, cPtr).map((pt, idx) => {
        const ptPtr = `${cPtr}[${idx}]`;
        const ptObj = asRecord(pt, ptPtr);
        return {
          simTimeMs: asNonNegativeNumber(ptObj.simTimeMs, `${ptPtr}.simTimeMs`),
          value: structuredClone(ptObj.value),
        };
      });
    }
  }

  const markers =
    root.markers === undefined
      ? undefined
      : asArray(root.markers, '$.markers').map((entry, idx): Scene3DReplayMarker => {
          const mPtr = `$.markers[${idx}]`;
          const mObj = asRecord(entry, mPtr);
          const kind = mObj.kind;
          if (kind !== 'wrench' && kind !== 'fault' && kind !== 'invariant' && kind !== 'event') {
            failReplay(`${mPtr}.kind must be one of "wrench", "fault", "invariant", or "event"`);
          }
          return {
            timeMs: asNonNegativeNumber(mObj.timeMs, `${mPtr}.timeMs`),
            kind,
            label: asString(mObj.label, `${mPtr}.label`),
          };
        });

  return {
    version: 1,
    meta,
    recipe,
    bodyOrder,
    frames,
    ...(electricalSnapshots === undefined ? {} : { electricalSnapshots }),
    ...(sensorDebugSnapshots === undefined ? {} : { sensorDebugSnapshots }),
    ...(channels === undefined ? {} : { channels }),
    ...(markers === undefined ? {} : { markers }),
  };
}

export function serializeScene3DReplayBundle(
  bundle: Scene3DReplayBundle,
  options: { readonly pretty?: boolean } = {},
): string {
  return JSON.stringify(bundle, null, options.pretty ? 2 : undefined) + '\n';
}

export function encodeReplaySensorDebugSnapshot(
  snapshot: PhysicsSensorDebugSnapshot,
): Scene3DReplaySensorDebugSnapshot {
  const rayArrays =
    snapshot.rayArrays === undefined
      ? undefined
      : snapshot.rayArrays.map((item: PhysicsSensorDebugRayArray) => ({
          instanceId: item.instanceId,
          rayArrayId: item.rayArrayId,
          originMm: [...item.originMm] as const,
          endpointsMm: Array.from(item.endpointsMm),
          hits: Array.from(item.hits),
        }));
  const cameras =
    snapshot.cameras === undefined
      ? undefined
      : snapshot.cameras.map((cam) => ({
          instanceId: cam.instanceId,
          cameraId: cam.cameraId,
          width: cam.width,
          height: cam.height,
          format: cam.format,
          nearMm: cam.nearMm,
          farMm: cam.farMm,
          data: Array.from(cam.data),
        }));
  return {
    simTimeMs: snapshot.simTimeMs,
    ...(rayArrays === undefined ? {} : { rayArrays }),
    ...(snapshot.dynamicWelds === undefined
      ? {}
      : { dynamicWelds: structuredClone(snapshot.dynamicWelds) }),
    ...(snapshot.beaconLinks === undefined
      ? {}
      : { beaconLinks: structuredClone(snapshot.beaconLinks) }),
    ...(snapshot.forceTorques === undefined
      ? {}
      : { forceTorques: structuredClone(snapshot.forceTorques) }),
    ...(cameras === undefined ? {} : { cameras }),
  };
}

export function decodeReplaySensorDebugSnapshot(
  snapshot: Scene3DReplaySensorDebugSnapshot,
): PhysicsSensorDebugSnapshot {
  const rayArrays =
    snapshot.rayArrays === undefined
      ? undefined
      : snapshot.rayArrays.map((item) => ({
          instanceId: item.instanceId,
          rayArrayId: item.rayArrayId,
          originMm: [...item.originMm] as const,
          endpointsMm: Float32Array.from(item.endpointsMm),
          hits: Uint8Array.from(item.hits),
        }));
  const cameras =
    snapshot.cameras === undefined
      ? undefined
      : snapshot.cameras.map((cam) => ({
          instanceId: cam.instanceId,
          cameraId: cam.cameraId,
          width: cam.width,
          height: cam.height,
          format: cam.format,
          nearMm: cam.nearMm,
          farMm: cam.farMm,
          data: cam.format === 'depth' ? Float32Array.from(cam.data) : Uint8Array.from(cam.data),
        }));
  return {
    simTimeMs: snapshot.simTimeMs,
    ...(rayArrays === undefined ? {} : { rayArrays }),
    ...(snapshot.dynamicWelds === undefined
      ? {}
      : { dynamicWelds: structuredClone(snapshot.dynamicWelds) }),
    ...(snapshot.beaconLinks === undefined
      ? {}
      : { beaconLinks: structuredClone(snapshot.beaconLinks) }),
    ...(snapshot.forceTorques === undefined
      ? {}
      : { forceTorques: structuredClone(snapshot.forceTorques) }),
    ...(cameras === undefined ? {} : { cameras }),
  };
}

function slerpQuatAt(
  a: readonly number[],
  b: readonly number[],
  offset: number,
  alpha: number,
  out: Float32Array,
): void {
  const axRaw = a[offset]!;
  const ayRaw = a[offset + 1]!;
  const azRaw = a[offset + 2]!;
  const awRaw = a[offset + 3]!;
  const aNorm = Math.hypot(axRaw, ayRaw, azRaw, awRaw) || 1;
  const ax = axRaw / aNorm;
  const ay = ayRaw / aNorm;
  const az = azRaw / aNorm;
  const aw = awRaw / aNorm;

  const bxRaw = b[offset]!;
  const byRaw = b[offset + 1]!;
  const bzRaw = b[offset + 2]!;
  const bwRaw = b[offset + 3]!;
  const bNorm = Math.hypot(bxRaw, byRaw, bzRaw, bwRaw) || 1;
  let bx = bxRaw / bNorm;
  let by = byRaw / bNorm;
  let bz = bzRaw / bNorm;
  let bw = bwRaw / bNorm;

  let dot = ax * bx + ay * by + az * bz + aw * bw;
  if (dot < 0) {
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
    dot = -dot;
  }

  let rx: number;
  let ry: number;
  let rz: number;
  let rw: number;
  if (dot > 0.9995) {
    rx = ax + alpha * (bx - ax);
    ry = ay + alpha * (by - ay);
    rz = az + alpha * (bz - az);
    rw = aw + alpha * (bw - aw);
  } else {
    const theta0 = Math.acos(Math.min(1, dot));
    const sinTheta0 = Math.sin(theta0);
    const theta = theta0 * alpha;
    const s0 = Math.sin(theta0 - theta) / sinTheta0;
    const s1 = Math.sin(theta) / sinTheta0;
    rx = s0 * ax + s1 * bx;
    ry = s0 * ay + s1 * by;
    rz = s0 * az + s1 * bz;
    rw = s0 * aw + s1 * bw;
  }
  const rNorm = Math.hypot(rx, ry, rz, rw) || 1;
  out[offset] = rx / rNorm;
  out[offset + 1] = ry / rNorm;
  out[offset + 2] = rz / rNorm;
  out[offset + 3] = rw / rNorm;
}

function clampReplayTime(bundle: Scene3DReplayBundle, timeMs: number): number {
  if (!Number.isFinite(timeMs)) return 0;
  return Math.max(0, Math.min(bundle.meta.durationMs, timeMs));
}

function findBracketingIndices<T extends { readonly simTimeMs: number }>(
  items: readonly T[],
  timeMs: number,
): readonly [number, number] {
  if (timeMs <= items[0]!.simTimeMs) return [0, 0];
  const last = items.length - 1;
  if (timeMs >= items[last]!.simTimeMs) return [last, last];
  let lo = 0;
  let hi = last;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid]!.simTimeMs <= timeMs) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return [lo, hi];
}

/**
 * Samples a `PhysicsWorldPoseFrame` at `timeMs`, clamping to `[0, bundle.meta.durationMs]` and
 * interpolating body translations linearly and orientations along the shortest quaternion SLERP arc.
 */
export function interpolateReplayPoseFrame(
  bundle: Scene3DReplayBundle,
  timeMs: number,
  out?: Float32Array,
): PhysicsWorldPoseFrame {
  const clamped = clampReplayTime(bundle, timeMs);
  const bodyCount = bundle.bodyOrder.length;
  const poseLength = bodyCount * 7;
  const bodyPoses =
    out !== undefined && out.length >= poseLength
      ? out.subarray(0, poseLength)
      : new Float32Array(poseLength);

  if (bundle.frames.length === 0) {
    for (let i = 0; i < bodyCount; i += 1) {
      bodyPoses[i * 7 + 6] = 1;
    }
    return { bodyPoses, simTimeMs: clamped };
  }

  const [i0, i1] = findBracketingIndices(bundle.frames, clamped);
  const frameA = bundle.frames[i0]!;
  const frameB = bundle.frames[i1]!;

  if (i0 === i1 || frameB.simTimeMs <= frameA.simTimeMs) {
    bodyPoses.set(frameA.bodyPoses);
    return {
      bodyPoses,
      ...(frameA.bodyFlags === undefined ? {} : { bodyFlags: Uint8Array.from(frameA.bodyFlags) }),
      simTimeMs: clamped,
      ...(frameA.bodyComs === undefined ? {} : { bodyComs: Float32Array.from(frameA.bodyComs) }),
      ...(frameA.contactForces === undefined
        ? {}
        : { contactForces: Float32Array.from(frameA.contactForces) }),
    };
  }

  const alpha = (clamped - frameA.simTimeMs) / (frameB.simTimeMs - frameA.simTimeMs);
  const hasFlags = frameA.bodyFlags !== undefined || frameB.bodyFlags !== undefined;
  const bodyFlags = hasFlags ? new Uint8Array(bodyCount) : undefined;
  const snappedBody = hasFlags ? new Uint8Array(bodyCount) : undefined;
  for (let i = 0; i < bodyCount; i += 1) {
    const pBase = i * 7;
    const flagA = frameA.bodyFlags?.[i] ?? PHYSICS_BODY_FLAG_VISIBLE;
    const flagB = frameB.bodyFlags?.[i] ?? PHYSICS_BODY_FLAG_VISIBLE;
    const visA = (flagA & PHYSICS_BODY_FLAG_VISIBLE) !== 0;
    const visB = (flagB & PHYSICS_BODY_FLAG_VISIBLE) !== 0;
    const discB = (flagB & PHYSICS_BODY_FLAG_DISCONTINUOUS) !== 0;
    if (hasFlags && (visA !== visB || discB)) {
      const useB = alpha >= 0.5;
      const source = useB ? frameB.bodyPoses : frameA.bodyPoses;
      for (let k = 0; k < 7; k += 1) {
        bodyPoses[pBase + k] = source[pBase + k]!;
      }
      const vis = useB ? visB : visA;
      let outFlag = vis ? PHYSICS_BODY_FLAG_VISIBLE : 0;
      if (useB && discB && alpha >= 1) {
        outFlag |= PHYSICS_BODY_FLAG_DISCONTINUOUS;
      }
      bodyFlags![i] = outFlag;
      snappedBody![i] = 1;
      continue;
    }
    if (hasFlags) {
      bodyFlags![i] = visA ? PHYSICS_BODY_FLAG_VISIBLE : 0;
    }
    for (let k = 0; k < 3; k += 1) {
      const a = frameA.bodyPoses[pBase + k]!;
      const b = frameB.bodyPoses[pBase + k]!;
      bodyPoses[pBase + k] = a + (b - a) * alpha;
    }
    slerpQuatAt(frameA.bodyPoses, frameB.bodyPoses, pBase + 3, alpha, bodyPoses);
  }

  let bodyComs: Float32Array | undefined;
  if (frameA.bodyComs !== undefined && frameB.bodyComs !== undefined) {
    bodyComs = new Float32Array(bodyCount * 3);
    for (let bodyIdx = 0; bodyIdx < bodyCount; bodyIdx += 1) {
      const cBase = bodyIdx * 3;
      if (snappedBody?.[bodyIdx] === 1) {
        const src = alpha >= 0.5 ? frameB.bodyComs : frameA.bodyComs;
        bodyComs[cBase] = src[cBase]!;
        bodyComs[cBase + 1] = src[cBase + 1]!;
        bodyComs[cBase + 2] = src[cBase + 2]!;
      } else {
        for (let k = 0; k < 3; k += 1) {
          const a = frameA.bodyComs[cBase + k]!;
          const b = frameB.bodyComs[cBase + k]!;
          bodyComs[cBase + k] = a + (b - a) * alpha;
        }
      }
    }
  } else if (alpha < 0.5 && frameA.bodyComs !== undefined) {
    bodyComs = Float32Array.from(frameA.bodyComs);
  } else if (frameB.bodyComs !== undefined) {
    bodyComs = Float32Array.from(frameB.bodyComs);
  } else if (frameA.bodyComs !== undefined) {
    bodyComs = Float32Array.from(frameA.bodyComs);
  }

  const discreteContacts =
    alpha < 0.5 ? frameA.contactForces : (frameB.contactForces ?? frameA.contactForces);
  const contactForces =
    discreteContacts === undefined ? undefined : Float32Array.from(discreteContacts);

  return {
    bodyPoses,
    ...(bodyFlags === undefined ? {} : { bodyFlags }),
    simTimeMs: clamped,
    ...(bodyComs === undefined ? {} : { bodyComs }),
    ...(contactForces === undefined ? {} : { contactForces }),
  };
}

export function findReplayElectricalSnapshot(
  bundle: Scene3DReplayBundle,
  timeMs: number,
): Scene3DElectricalSnapshot | undefined {
  const snapshots = bundle.electricalSnapshots;
  if (snapshots === undefined || snapshots.length === 0) return undefined;
  const clamped = clampReplayTime(bundle, timeMs);
  const [lo] = findBracketingIndices(snapshots, clamped);
  return snapshots[lo];
}

export function findReplaySensorDebugSnapshot(
  bundle: Scene3DReplayBundle,
  timeMs: number,
): PhysicsSensorDebugSnapshot | undefined {
  const snapshots = bundle.sensorDebugSnapshots;
  if (snapshots === undefined || snapshots.length === 0) return undefined;
  const clamped = clampReplayTime(bundle, timeMs);
  const [lo] = findBracketingIndices(snapshots, clamped);
  return decodeReplaySensorDebugSnapshot(snapshots[lo]!);
}
