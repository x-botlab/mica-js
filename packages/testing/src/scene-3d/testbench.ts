import { addTime, timePs, toTimePs, type TimePs } from '@mica-js/core';
import type { Disposable } from '@mica-js/core/lifecycle';
import type { DeviceRegistry, Value, VoltageReference } from '@mica-js/document/fused';
import { openScene3D, type Scene3DDocument, type Scene3DPose } from '@mica-js/document/scene-3d';
import {
  FusedRuntimeError,
  type HeadlessRuntimeOptions,
  type ModelBeaconScan,
  type ModelCameraFrame,
  type ModelContactSample,
  type ModelEncoderSample,
  type ModelEvent,
  type ModelForceTorqueSample,
  type ModelGnssSample,
  type ModelImuSample,
  type ModelMagneticFieldSample,
  type ModelRayArraySample,
  type ModelSampleRayHit,
  type ModelScalarFieldSample,
  type ModelWeldState,
  type RuntimeDiagnostic,
  type RuntimeModelClient,
  type RuntimeModelEvent,
} from '@mica-js/sdk/fused';
import {
  PhysicsRuntimeError,
  createInspectableView3DAudio,
  createInspectableView3DRenderScene,
  createScene3DCoSimulation,
  resolveScene3DCoSimulationConfig,
  createView3DSession,
  encodeReplaySensorDebugSnapshot,
  type InspectableView3DAudioHandle,
  type InspectableView3DControlHandle,
  type InspectableView3DInstance,
  type InspectableView3DRenderScene,
  type PhysicsEngine,
  type PhysicsExternalWrench,
  type PhysicsWorld,
  type Scene3DBodyRef,
  type Scene3DCoSimulation,
  type Scene3DElectricalPinState,
  type Scene3DElectricalSnapshot,
  type Scene3DImageDecoder,
  type Scene3DReplayBundle,
  type Scene3DReplayChannelPoint,
  type Scene3DReplayFrame,
  type Scene3DReplayMarker,
  type Scene3DReplaySensorDebugSnapshot,
  type Scene3DReplayStimulus,
  type View3DPlacement,
  type View3DRasterTexture,
  type View3DSession,
} from '@mica-js/sdk/view3d';
import { deviceFacade, type DynamicDevice } from '../devices';
import {
  quatToEulerDeg,
  quatToEulerRad,
  tiltAngleRad,
  type QuatXyzw,
  type Scene3DEulerAngles,
  type Scene3DSamplePoint,
  type Vec3,
} from './math';
import { applyScene3DOverrides, type Scene3DTestOverrides } from './overrides';
import { normalizeReplayOption, type Scene3DReplayOption } from './replay';

export type Scene3DTestbenchErrorCode =
  | 'testing/unknown-device'
  | 'testing/unknown-body'
  | 'testing/unknown-sensor'
  | 'testing/unrecorded-event'
  | 'testing/unrecorded-channel'
  | 'testing/invalid-override'
  | 'testing/invariant-failed'
  | 'testing/timeout'
  | 'testing/busy';

export class Scene3DTestbenchError extends Error {
  constructor(
    readonly code: Scene3DTestbenchErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'Scene3DTestbenchError';
  }
}

export type Scene3DEventSelector = (
  | { readonly instanceId: string; readonly instance?: never }
  | { readonly instance: string; readonly instanceId?: never }
) & { readonly event: string };

export interface Scene3DBodyView {
  readonly instanceId: string;
  readonly bodyId: string;
  readonly pose: Scene3DPose;
  readonly eulerRad: Scene3DEulerAngles;
  readonly eulerDeg: Scene3DEulerAngles;
  readonly tiltRad: number;
  readonly comMm: Vec3;
  applyWrench(wrench: Omit<PhysicsExternalWrench, 'instanceId' | 'bodyId'>): void;
}

export interface Scene3DContactPoint {
  readonly positionMm: Vec3;
  readonly normal: Vec3;
  readonly forceN: number;
}

export type Scene3DAnySensorSample =
  | ModelImuSample
  | ModelEncoderSample
  | ModelSampleRayHit
  | ModelContactSample
  | ModelMagneticFieldSample
  | ModelGnssSample
  | ModelCameraFrame
  | ModelRayArraySample
  | ModelForceTorqueSample
  | ModelWeldState
  | ModelScalarFieldSample
  | ModelBeaconScan;

export interface Scene3DPhysicsView {
  readonly world: PhysicsWorld;
  readonly bodyOrder: readonly Scene3DBodyRef[];
  body(instanceRef: string, bodyId?: string): Scene3DBodyView;
  contacts(): readonly Scene3DContactPoint[];
  isFinite(): boolean;
  imu(instanceRef: string, imuId?: string): ModelImuSample;
  encoder(instanceRef: string, encoderId?: string): ModelEncoderSample;
  sampleRay(instanceRef: string, rayId?: string): ModelSampleRayHit;
  contact(instanceRef: string, sensorId?: string): ModelContactSample;
  magneticField(instanceRef: string, sensorId?: string): ModelMagneticFieldSample;
  gnss(instanceRef: string, gnssId?: string): ModelGnssSample;
  camera(instanceRef: string, cameraId?: string): ModelCameraFrame;
  rayArray(instanceRef: string, arrayId?: string): ModelRayArraySample;
  forceTorque(instanceRef: string, sensorId?: string): ModelForceTorqueSample;
  weld(instanceRef: string, weldId?: string): ModelWeldState;
  scalarField(instanceRef: string, sensorId?: string): ModelScalarFieldSample;
  beacon(instanceRef: string, receiverId?: string): ModelBeaconScan;
  sensor(instanceRef: string, sensorId: string): Scene3DAnySensorSample;
}

export interface Scene3DElectricalView {
  snapshot(): Scene3DElectricalSnapshot;
  pins(instanceRef?: string): readonly Scene3DElectricalPinState[];
  pin(instanceRef: string, pin: string): Scene3DElectricalPinState;
}

export interface Scene3DInspectableView extends InspectableView3DInstance {
  readonly audio: InspectableView3DAudioHandle | undefined;
}

export interface Scene3DTestbenchView {
  readonly document: Scene3DDocument;
  readonly devices: Readonly<Record<string, DynamicDevice>>;
  readonly simTime: TimePs;
  readonly step: TimePs;
  readonly stepCount: number;
  readonly diagnostics: readonly RuntimeDiagnostic[];
  readonly physics: Scene3DPhysicsView;
  readonly electrical: Scene3DElectricalView;
  device(instanceRef: string): RuntimeModelClient;
  deviceById(instanceId: string): RuntimeModelClient;
  view3d(instanceRef: string): Scene3DInspectableView;
}

export interface Scene3DSampleConfig<
  Channels extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly every?: TimePs;
  readonly includeInitial?: boolean;
  readonly channels: {
    readonly [K in keyof Channels]: (bench: Scene3DTestbenchView) => Channels[K];
  };
}

export interface Scene3DInvariant {
  readonly name: string;
  readonly check: (bench: Scene3DTestbenchView) => boolean | Promise<boolean>;
}

export interface Scene3DTestbenchOptions<
  Channels extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly document: Scene3DDocument;
  readonly registry: DeviceRegistry;
  readonly loadModule: (source: Uint8Array) => Promise<unknown>;
  readonly loadModelModule?: HeadlessRuntimeOptions['loadModule'];
  readonly engine: PhysicsEngine;
  readonly seed?: number;
  readonly aliases?: Readonly<Record<string, string>>;
  readonly overrides?: Scene3DTestOverrides;
  readonly view3d?: boolean;
  readonly record?: readonly Scene3DEventSelector[];
  readonly sample?: Scene3DSampleConfig<Channels>;
  readonly invariants?: readonly Scene3DInvariant[];
  readonly groundRaster?: View3DRasterTexture;
  readonly decodeImage?: Scene3DImageDecoder;
  readonly references?: readonly VoltageReference[];
  readonly resolveResource?: HeadlessRuntimeOptions['resolveResource'];
  readonly readDisk?: HeadlessRuntimeOptions['readDisk'];
  readonly writeDisk?: HeadlessRuntimeOptions['writeDisk'];
  readonly programs?: HeadlessRuntimeOptions['programs'];
  readonly binaryOverrides?: HeadlessRuntimeOptions['binaryOverrides'];
  readonly onDiagnostic?: HeadlessRuntimeOptions['onDiagnostic'];
  readonly batchExecution?: boolean;
  readonly replay?: Scene3DReplayOption;
}

export interface Scene3DTestbench<
  Channels extends Record<string, unknown> = Record<string, unknown>,
> extends Scene3DTestbenchView {
  events(selector: Scene3DEventSelector): readonly ModelEvent<Value>[];
  series<K extends keyof Channels>(channel: K): readonly Scene3DSamplePoint<Channels[K]>[];
  exportReplay(options?: {
    readonly outcome?: 'passed' | 'failed';
    readonly failureMessage?: string;
  }): Scene3DReplayBundle;
  advanceFor(duration: TimePs): Promise<void>;
  advanceTo(target: TimePs): Promise<void>;
  advanceUntil(
    predicate: () => boolean | Promise<boolean>,
    options: { readonly timeout: TimePs },
  ): Promise<void>;
  reset(): Promise<void>;
  dispose(): Promise<void>;
}

function buildInstanceResolver(
  document: Scene3DDocument,
  aliases: Readonly<Record<string, string>> | undefined,
): {
  readonly resolveInstanceId: (ref: string) => string;
  readonly aliasToId: ReadonlyMap<string, string>;
  readonly uniqueNames: ReadonlyMap<string, string>;
} {
  const byId = new Map(document.instances.map((inst) => [inst.id, inst]));
  const nameCounts = new Map<string, number>();
  const nameToId = new Map<string, string>();
  for (const inst of document.instances) {
    const trimmed = inst.name?.trim();
    if (trimmed) {
      nameCounts.set(trimmed, (nameCounts.get(trimmed) ?? 0) + 1);
      nameToId.set(trimmed, inst.id);
    }
  }
  const uniqueNames = new Map<string, string>();
  for (const [name, count] of nameCounts) {
    if (count === 1) uniqueNames.set(name, nameToId.get(name)!);
  }

  const aliasToId = new Map<string, string>();
  if (aliases !== undefined) {
    for (const [alias, id] of Object.entries(aliases)) {
      if (typeof alias !== 'string' || alias.trim().length === 0) {
        throw new Scene3DTestbenchError(
          'testing/invalid-override',
          'Alias keys must be non-empty strings',
        );
      }
      if (!byId.has(id)) {
        throw new Scene3DTestbenchError(
          'testing/unknown-device',
          `Alias "${alias}" references unknown instance "${id}"`,
        );
      }
      if (byId.has(alias) && alias !== id) {
        throw new Scene3DTestbenchError(
          'testing/invalid-override',
          `Alias "${alias}" conflicts with another instance ID`,
        );
      }
      const namedOwner = uniqueNames.get(alias);
      if (namedOwner !== undefined && namedOwner !== id) {
        throw new Scene3DTestbenchError(
          'testing/invalid-override',
          `Alias "${alias}" conflicts with existing instance name`,
        );
      }
      aliasToId.set(alias, id);
    }
  }

  const resolveInstanceId = (ref: string): string => {
    const aliased = aliasToId.get(ref);
    if (aliased !== undefined) return aliased;
    if (byId.has(ref)) return ref;
    const count = nameCounts.get(ref) ?? 0;
    if (count === 1) return nameToId.get(ref)!;
    if (count > 1) {
      throw new Scene3DTestbenchError(
        'testing/unknown-device',
        `Instance name "${ref}" is ambiguous across ${count} instances; use an alias or instance ID`,
      );
    }
    throw new Scene3DTestbenchError('testing/unknown-device', `Unknown 3D scene instance "${ref}"`);
  };

  return { resolveInstanceId, aliasToId, uniqueNames };
}

function singleIdOrThrow(
  items: readonly { readonly id: string }[] | undefined,
  kind: string,
  instanceId: string,
  explicitId: string | undefined,
): string {
  if (explicitId !== undefined) return explicitId;
  const list = items ?? [];
  if (list.length === 1) return list[0]!.id;
  if (list.length === 0) {
    throw new Scene3DTestbenchError(
      'testing/unknown-sensor',
      `Instance "${instanceId}" has no registered ${kind}`,
    );
  }
  throw new Scene3DTestbenchError(
    'testing/unknown-sensor',
    `Instance "${instanceId}" has ${list.length} ${kind}s; specify an explicit sensor ID`,
  );
}

function formatRecentSample(point: Scene3DSamplePoint<unknown>): string {
  const timeMs = (Number(point.simTime) / 1e9).toFixed(1);
  const val =
    typeof point.value === 'number'
      ? Number.isFinite(point.value)
        ? point.value.toFixed(4)
        : String(point.value)
      : JSON.stringify(point.value);
  return `${val}@${timeMs}ms`;
}

export async function createScene3DTestbench<
  Channels extends Record<string, unknown> = Record<string, unknown>,
>(options: Scene3DTestbenchOptions<Channels>): Promise<Scene3DTestbench<Channels>> {
  const opened = openScene3D(structuredClone(options.document));
  if (!opened.ok || opened.diagnostics.some((d) => d.severity === 'error')) {
    const detail = opened.diagnostics.map((d) => `${d.pointer}: ${d.message}`).join('; ');
    throw new Scene3DTestbenchError(
      'testing/invalid-override',
      `Invalid .scene3d document: ${detail}`,
    );
  }

  const seed = options.seed ?? 0;
  if (!Number.isInteger(seed) || !Number.isFinite(seed)) {
    throw new RangeError('Scene3D testbench seed must be a finite integer');
  }

  const { resolveInstanceId, aliasToId, uniqueNames } = buildInstanceResolver(
    opened.document,
    options.aliases,
  );
  const document = applyScene3DOverrides(opened.document, options.overrides, resolveInstanceId);
  const { config: physicsConfig } = resolveScene3DCoSimulationConfig(document.physics);
  const step = toTimePs(physicsConfig.stepMs, 'ms');
  if (step <= 0) {
    throw new RangeError('Scene3D testbench step must be positive');
  }

  let sampleStride = 1;
  const sampleChannels = options.sample?.channels;
  if (options.sample !== undefined) {
    if (options.sample.every !== undefined) {
      const every = timePs(options.sample.every);
      if (every <= 0 || every % step !== 0) {
        throw new RangeError('Sample interval must be a positive multiple of the fixed step');
      }
      sampleStride = every / step;
    }
  }

  const replayConfig = normalizeReplayOption(options.replay, step);
  const replayRecordingActive = replayConfig.mode !== 'off';
  const replayFrames: Scene3DReplayFrame[] = [];
  const replayElectrical: Scene3DElectricalSnapshot[] = [];
  const replaySensorDebug: Scene3DReplaySensorDebugSnapshot[] = [];
  const replayStimuli: Scene3DReplayStimulus[] = [];
  const replayMarkers: Scene3DReplayMarker[] = [];
  let replayEmitted = false;

  const invariants = options.invariants ?? [];
  for (const inv of invariants) {
    if (typeof inv.name !== 'string' || inv.name.trim().length === 0) {
      throw new TypeError('Invariant name must be non-empty');
    }
  }

  const keyForSelector = (selector: Scene3DEventSelector): string => {
    if (typeof selector.event !== 'string' || selector.event.length === 0) {
      throw new TypeError('Recorded event name must be non-empty');
    }
    if ((selector.instanceId === undefined) === (selector.instance === undefined)) {
      throw new TypeError('An event selector must specify exactly one instance or instanceId');
    }
    const instanceId =
      selector.instanceId !== undefined
        ? resolveInstanceId(selector.instanceId)
        : resolveInstanceId(selector.instance!);
    return JSON.stringify([instanceId, selector.event]);
  };

  const recordings = new Map<string, ModelEvent<Value>[]>();
  const selectors = (options.record ?? []).map((sel) => ({
    selector: { ...sel },
    key: keyForSelector(sel),
  }));
  for (const { key } of selectors) recordings.set(key, []);

  const diagnostics: RuntimeDiagnostic[] = [];
  const audioByInstance = new Map<string, InspectableView3DAudioHandle>();
  let viewSession: View3DSession<InspectableView3DRenderScene> | undefined;

  if (options.view3d === true) {
    viewSession = await createView3DSession({
      document,
      registry: options.registry,
      loadModule: options.loadModule,
      createRenderScene: createInspectableView3DRenderScene,
      openAudio(instanceId) {
        const handle = createInspectableView3DAudio();
        audioByInstance.set(instanceId, handle);
        return handle;
      },
      ...(options.resolveResource === undefined
        ? {}
        : { resolveResource: options.resolveResource }),
      ...(options.readDisk === undefined ? {} : { readDisk: options.readDisk }),
      ...(options.programs === undefined ? {} : { programs: options.programs }),
      ...(options.onDiagnostic === undefined
        ? {}
        : {
            onDiagnostic(err) {
              options.onDiagnostic?.({ code: 'view3d/diagnostic', message: err.message });
            },
          }),
    });
  }

  let cosim: Scene3DCoSimulation;
  let runtimeStarted = false;
  const currentSimTimeMs = () =>
    runtimeStarted ? Number(cosim.runtime.getState().simTime) / 1e9 : 0;

  try {
    cosim = await createScene3DCoSimulation({
      document,
      registry: options.registry,
      loadModule: options.loadModule,
      engine: options.engine,
      simulationSeed: seed,
      ...(options.loadModelModule === undefined
        ? {}
        : { loadModelModule: options.loadModelModule }),
      ...(viewSession === undefined ? {} : { placements: viewSession.placements }),
      ...(options.groundRaster === undefined ? {} : { groundRaster: options.groundRaster }),
      ...(options.decodeImage === undefined ? {} : { decodeImage: options.decodeImage }),
      ...(options.references === undefined ? {} : { references: options.references }),
      ...(options.resolveResource === undefined
        ? {}
        : { resolveResource: options.resolveResource }),
      ...(options.readDisk === undefined ? {} : { readDisk: options.readDisk }),
      ...(options.writeDisk === undefined ? {} : { writeDisk: options.writeDisk }),
      ...(options.programs === undefined ? {} : { programs: options.programs }),
      ...(options.binaryOverrides === undefined
        ? {}
        : { binaryOverrides: options.binaryOverrides }),
      ...(options.batchExecution === undefined ? {} : { batchExecution: options.batchExecution }),
      onModelEvent(event: RuntimeModelEvent) {
        const history = recordings.get(JSON.stringify([event.instanceId, event.event]));
        if (history !== undefined) {
          history.push(structuredClone(event.payload));
          replayMarkers.push({
            timeMs: Number(event.payload.simTime) / 1e9,
            kind: 'event',
            label: `${event.instanceId}:${event.event}`,
          });
        }
      },
      onDiagnostic(diag) {
        diagnostics.push(structuredClone(diag));
        replayMarkers.push({
          timeMs: currentSimTimeMs(),
          kind: 'fault',
          label: `${diag.code}${diag.instanceId ? ` (${diag.instanceId})` : ''}`,
        });
        options.onDiagnostic?.(diag);
      },
    });
    runtimeStarted = true;
  } catch (error) {
    viewSession?.dispose();
    throw error;
  }

  const getModelOptional = (instanceId: string): RuntimeModelClient | undefined => {
    try {
      return cosim.getModel(instanceId);
    } catch (error) {
      if (error instanceof FusedRuntimeError && error.code === 'model/unknown-instance') {
        return undefined;
      }
      throw error;
    }
  };

  let stepSub: Disposable | undefined;
  try {
    for (const { selector } of selectors) {
      const id =
        selector.instanceId !== undefined
          ? resolveInstanceId(selector.instanceId)
          : resolveInstanceId(selector.instance!);
      const client = cosim.getModel(id);
      if (!Object.hasOwn(client.events, selector.event)) {
        throw new Scene3DTestbenchError(
          'testing/unrecorded-event',
          `Unknown event ${selector.event} on ${id}`,
        );
      }
    }
    if (viewSession !== undefined) {
      await viewSession.enterRun(getModelOptional);
    }
  } catch (error) {
    viewSession?.dispose();
    await cosim.dispose().catch(() => {});
    throw error;
  }

  let stepCount = 0;
  stepSub = cosim.onDidPhysicsStep((ev) => {
    stepCount = ev.stepIndex;
  });

  const channelNames = sampleChannels === undefined ? [] : Object.keys(sampleChannels);
  const channelSeries = new Map<string, Scene3DSamplePoint<unknown>[]>();
  for (const name of channelNames) channelSeries.set(name, []);

  function requirePlacement(instanceId: string): View3DPlacement {
    const placement = cosim.placements.get(instanceId);
    if (placement === undefined) {
      throw new Scene3DTestbenchError(
        'testing/unknown-device',
        `No placement found for instance "${instanceId}"`,
      );
    }
    return placement;
  }

  function wrapSensorRead<T>(fn: () => T): T {
    try {
      return fn();
    } catch (error) {
      if (error instanceof PhysicsRuntimeError && error.code === 'physics/unknown-handle') {
        throw new Scene3DTestbenchError('testing/unknown-sensor', error.message);
      }
      throw error;
    }
  }

  const physicsView: Scene3DPhysicsView = {
    get world() {
      return cosim.world;
    },
    get bodyOrder() {
      return cosim.bodyOrder;
    },
    body(instanceRef: string, bodyId?: string): Scene3DBodyView {
      const instanceId = resolveInstanceId(instanceRef);
      const placement = requirePlacement(instanceId);
      let targetBodyId = bodyId;
      if (targetBodyId === undefined) {
        if (placement.bodies.length === 1) {
          targetBodyId = placement.bodies[0]!.id;
        } else {
          throw new Scene3DTestbenchError(
            'testing/unknown-body',
            placement.bodies.length === 0
              ? `Instance "${instanceId}" has no registered bodies`
              : `Instance "${instanceId}" has ${placement.bodies.length} bodies; specify an explicit bodyId`,
          );
        }
      }
      const idx = cosim.world.bodyIndex(instanceId, targetBodyId);
      if (idx === undefined) {
        throw new Scene3DTestbenchError(
          'testing/unknown-body',
          `Instance "${instanceId}" has no registered body "${targetBodyId}"`,
        );
      }

      const readBodyPose = (): { readonly pose: Scene3DPose; readonly comMm: Vec3 } => {
        const frame = cosim.world.snapshotPoses(undefined, { includeDebug: true });
        const o = idx * 7;
        const pos: Vec3 = [
          frame.bodyPoses[o + 0]!,
          frame.bodyPoses[o + 1]!,
          frame.bodyPoses[o + 2]!,
        ];
        const quat: QuatXyzw = [
          frame.bodyPoses[o + 3]!,
          frame.bodyPoses[o + 4]!,
          frame.bodyPoses[o + 5]!,
          frame.bodyPoses[o + 6]!,
        ];
        const cBase = idx * 3;
        const comMm: Vec3 =
          frame.bodyComs !== undefined && cBase + 2 < frame.bodyComs.length
            ? [frame.bodyComs[cBase]!, frame.bodyComs[cBase + 1]!, frame.bodyComs[cBase + 2]!]
            : pos;
        return {
          pose: { positionMm: pos, orientation: quat },
          comMm,
        };
      };

      return {
        instanceId,
        bodyId: targetBodyId,
        get pose() {
          return readBodyPose().pose;
        },
        get eulerRad() {
          return quatToEulerRad(readBodyPose().pose.orientation);
        },
        get eulerDeg() {
          return quatToEulerDeg(readBodyPose().pose.orientation);
        },
        get tiltRad() {
          return tiltAngleRad(readBodyPose().pose.orientation);
        },
        get comMm() {
          return readBodyPose().comMm;
        },
        applyWrench(wrench) {
          cosim.applyExternalWrench({
            ...wrench,
            instanceId,
            bodyId: targetBodyId,
          });
          const timeMs = currentSimTimeMs();
          replayStimuli.push({
            timeMs,
            kind: 'wrench',
            instanceId,
            bodyId: targetBodyId,
            ...(wrench.forceN === undefined ? {} : { forceN: [...wrench.forceN] as const }),
            ...(wrench.torqueNm === undefined ? {} : { torqueNm: [...wrench.torqueNm] as const }),
            ...(wrench.localPointMm === undefined
              ? {}
              : { localPointMm: [...wrench.localPointMm] as const }),
            ...(wrench.durationMs === undefined ? {} : { durationMs: wrench.durationMs }),
          });
          replayMarkers.push({
            timeMs,
            kind: 'wrench',
            label: `${instanceRef}.${targetBodyId}`,
          });
        },
      };
    },
    contacts(): readonly Scene3DContactPoint[] {
      const frame = cosim.world.snapshotPoses(undefined, { includeDebug: true });
      const raw = frame.contactForces;
      if (raw === undefined || raw.length === 0) return [];
      const count = Math.floor(raw.length / 7);
      const out: Scene3DContactPoint[] = [];
      for (let i = 0; i < count; i += 1) {
        const base = i * 7;
        out.push({
          positionMm: [raw[base + 0]!, raw[base + 1]!, raw[base + 2]!],
          normal: [raw[base + 3]!, raw[base + 4]!, raw[base + 5]!],
          forceN: raw[base + 6]!,
        });
      }
      return out;
    },
    isFinite(): boolean {
      const frame = cosim.world.snapshotPoses();
      for (const value of frame.bodyPoses) {
        if (!Number.isFinite(value)) return false;
      }
      return true;
    },
    imu(instanceRef, imuId) {
      const instanceId = resolveInstanceId(instanceRef);
      const id = singleIdOrThrow(requirePlacement(instanceId).imus, 'imu', instanceId, imuId);
      return wrapSensorRead(() => cosim.world.readImu(instanceId, id));
    },
    encoder(instanceRef, encoderId) {
      const instanceId = resolveInstanceId(instanceRef);
      const id = singleIdOrThrow(
        requirePlacement(instanceId).encoders,
        'encoder',
        instanceId,
        encoderId,
      );
      return wrapSensorRead(() => cosim.world.readEncoder(instanceId, id));
    },
    sampleRay(instanceRef, rayId) {
      const instanceId = resolveInstanceId(instanceRef);
      const id = singleIdOrThrow(
        requirePlacement(instanceId).sampleRays,
        'sampleRay',
        instanceId,
        rayId,
      );
      return wrapSensorRead(() => cosim.world.readSampleRay(instanceId, id));
    },
    contact(instanceRef, sensorId) {
      const instanceId = resolveInstanceId(instanceRef);
      const id = singleIdOrThrow(
        requirePlacement(instanceId).contactSensors,
        'contactSensor',
        instanceId,
        sensorId,
      );
      return wrapSensorRead(() => cosim.world.readContact(instanceId, id));
    },
    magneticField(instanceRef, sensorId) {
      const instanceId = resolveInstanceId(instanceRef);
      const id = singleIdOrThrow(
        requirePlacement(instanceId).magneticSensors,
        'magneticSensor',
        instanceId,
        sensorId,
      );
      if (cosim.world.readMagneticField === undefined) {
        throw new Scene3DTestbenchError(
          'testing/unknown-sensor',
          'Physics engine does not support magnetic sensors',
        );
      }
      return wrapSensorRead(() => cosim.world.readMagneticField!(instanceId, id));
    },
    gnss(instanceRef, gnssId) {
      const instanceId = resolveInstanceId(instanceRef);
      const id = singleIdOrThrow(
        requirePlacement(instanceId).gnssSensors,
        'gnss',
        instanceId,
        gnssId,
      );
      if (cosim.world.readGnss === undefined) {
        throw new Scene3DTestbenchError(
          'testing/unknown-sensor',
          'Physics engine does not support GNSS sensors',
        );
      }
      return wrapSensorRead(() => cosim.world.readGnss!(instanceId, id));
    },
    camera(instanceRef, cameraId) {
      const instanceId = resolveInstanceId(instanceRef);
      const id = singleIdOrThrow(
        requirePlacement(instanceId).cameras,
        'camera',
        instanceId,
        cameraId,
      );
      if (cosim.world.readCamera === undefined) {
        throw new Scene3DTestbenchError(
          'testing/unknown-sensor',
          'Physics engine does not support camera sensors',
        );
      }
      return wrapSensorRead(() => cosim.world.readCamera!(instanceId, id));
    },
    rayArray(instanceRef, arrayId) {
      const instanceId = resolveInstanceId(instanceRef);
      const id = singleIdOrThrow(
        requirePlacement(instanceId).rayArrays,
        'rayArray',
        instanceId,
        arrayId,
      );
      if (cosim.world.readRayArray === undefined) {
        throw new Scene3DTestbenchError(
          'testing/unknown-sensor',
          'Physics engine does not support rayArray sensors',
        );
      }
      return wrapSensorRead(() => cosim.world.readRayArray!(instanceId, id));
    },
    forceTorque(instanceRef, sensorId) {
      const instanceId = resolveInstanceId(instanceRef);
      const id = singleIdOrThrow(
        requirePlacement(instanceId).forceTorqueSensors,
        'forceTorqueSensor',
        instanceId,
        sensorId,
      );
      if (cosim.world.readForceTorque === undefined) {
        throw new Scene3DTestbenchError(
          'testing/unknown-sensor',
          'Physics engine does not support force/torque sensors',
        );
      }
      return wrapSensorRead(() => cosim.world.readForceTorque!(instanceId, id));
    },
    weld(instanceRef, weldId) {
      const instanceId = resolveInstanceId(instanceRef);
      const id = singleIdOrThrow(
        requirePlacement(instanceId).dynamicWelds,
        'dynamicWeld',
        instanceId,
        weldId,
      );
      if (cosim.world.readWeld === undefined) {
        throw new Scene3DTestbenchError(
          'testing/unknown-sensor',
          'Physics engine does not support dynamic welds',
        );
      }
      return wrapSensorRead(() => cosim.world.readWeld!(instanceId, id));
    },
    scalarField(instanceRef, sensorId) {
      const instanceId = resolveInstanceId(instanceRef);
      const id = singleIdOrThrow(
        requirePlacement(instanceId).scalarSensors,
        'scalarSensor',
        instanceId,
        sensorId,
      );
      if (cosim.world.readScalarField === undefined) {
        throw new Scene3DTestbenchError(
          'testing/unknown-sensor',
          'Physics engine does not support scalar field sensors',
        );
      }
      return wrapSensorRead(() => cosim.world.readScalarField!(instanceId, id));
    },
    beacon(instanceRef, receiverId) {
      const instanceId = resolveInstanceId(instanceRef);
      const id = singleIdOrThrow(
        requirePlacement(instanceId).beaconReceivers,
        'beaconReceiver',
        instanceId,
        receiverId,
      );
      if (cosim.world.readBeacon === undefined) {
        throw new Scene3DTestbenchError(
          'testing/unknown-sensor',
          'Physics engine does not support beacon receivers',
        );
      }
      return wrapSensorRead(() => cosim.world.readBeacon!(instanceId, id));
    },
    sensor(instanceRef: string, sensorId: string): Scene3DAnySensorSample {
      const instanceId = resolveInstanceId(instanceRef);
      const p = requirePlacement(instanceId);
      if (p.imus.some((s) => s.id === sensorId)) return physicsView.imu(instanceId, sensorId);
      if (p.encoders.some((s) => s.id === sensorId))
        return physicsView.encoder(instanceId, sensorId);
      if (p.sampleRays.some((s) => s.id === sensorId))
        return physicsView.sampleRay(instanceId, sensorId);
      if (p.contactSensors.some((s) => s.id === sensorId))
        return physicsView.contact(instanceId, sensorId);
      if (p.magneticSensors?.some((s) => s.id === sensorId))
        return physicsView.magneticField(instanceId, sensorId);
      if (p.gnssSensors?.some((s) => s.id === sensorId))
        return physicsView.gnss(instanceId, sensorId);
      if (p.cameras?.some((s) => s.id === sensorId))
        return physicsView.camera(instanceId, sensorId);
      if (p.rayArrays?.some((s) => s.id === sensorId))
        return physicsView.rayArray(instanceId, sensorId);
      if (p.forceTorqueSensors?.some((s) => s.id === sensorId))
        return physicsView.forceTorque(instanceId, sensorId);
      if (p.dynamicWelds?.some((s) => s.id === sensorId))
        return physicsView.weld(instanceId, sensorId);
      if (p.scalarSensors?.some((s) => s.id === sensorId))
        return physicsView.scalarField(instanceId, sensorId);
      if (p.beaconReceivers?.some((s) => s.id === sensorId))
        return physicsView.beacon(instanceId, sensorId);
      throw new Scene3DTestbenchError(
        'testing/unknown-sensor',
        `Instance "${instanceId}" has no registered sensor "${sensorId}"`,
      );
    },
  };

  const electricalView: Scene3DElectricalView = {
    snapshot: () => cosim.readElectricalSnapshot(),
    pins(instanceRef?: string) {
      const all = cosim.readElectricalSnapshot().pins;
      if (instanceRef === undefined) return all;
      const instanceId = resolveInstanceId(instanceRef);
      return all.filter((pin) => pin.instanceId === instanceId);
    },
    pin(instanceRef: string, pinName: string) {
      const instanceId = resolveInstanceId(instanceRef);
      const found = cosim
        .readElectricalSnapshot()
        .pins.find((entry) => entry.instanceId === instanceId && entry.pin === pinName);
      if (found === undefined) {
        throw new Scene3DTestbenchError(
          'testing/unknown-device',
          `Pin "${pinName}" not found on instance "${instanceId}"`,
        );
      }
      return found;
    },
  };

  const devices: Record<string, DynamicDevice> = Object.create(null);
  const attachDeviceKey = (key: string, instanceId: string) => {
    if (getModelOptional(instanceId) === undefined) return;
    if (Object.hasOwn(devices, key)) return;
    Object.defineProperty(devices, key, {
      enumerable: true,
      get() {
        const client = cosim.getModel(instanceId);
        return deviceFacade(client.methods, client.events);
      },
    });
  };
  for (const [alias, id] of aliasToId) attachDeviceKey(alias, id);
  for (const [name, id] of uniqueNames) attachDeviceKey(name, id);
  Object.freeze(devices);

  const view: Scene3DTestbenchView = {
    document,
    devices,
    get simTime() {
      return cosim.runtime.getState().simTime;
    },
    step,
    get stepCount() {
      return stepCount;
    },
    get diagnostics() {
      return structuredClone(diagnostics);
    },
    physics: physicsView,
    electrical: electricalView,
    device: (ref: string) => cosim.getModel(resolveInstanceId(ref)),
    deviceById: (id: string) => cosim.getModel(id),
    view3d(instanceRef: string): Scene3DInspectableView {
      if (viewSession === undefined) {
        throw new Error(
          'Enable view3d: true when creating the Scene3D testbench to inspect 3D views',
        );
      }
      const instanceId = resolveInstanceId(instanceRef);
      const inspectable = viewSession.renderScene.instance(instanceId);
      const recordControl = (controlId: string, value: number) => {
        const timeMs = currentSimTimeMs();
        replayStimuli.push({
          timeMs,
          kind: 'control',
          instanceId,
          controlId,
          value,
        });
        replayMarkers.push({
          timeMs,
          kind: 'event',
          label: `${instanceRef}.${controlId}=${value}`,
        });
      };
      const wrapControl = (
        handle: InspectableView3DControlHandle,
      ): InspectableView3DControlHandle => ({
        id: handle.id,
        definition: handle.definition,
        get value() {
          return handle.value;
        },
        get history() {
          return handle.history;
        },
        set(value: number) {
          const next = handle.set(value);
          recordControl(handle.id, next);
          return next;
        },
        press() {
          const next = handle.press();
          recordControl(handle.id, next);
          return next;
        },
        release() {
          const next = handle.release();
          recordControl(handle.id, next);
          return next;
        },
        toggle() {
          const next = handle.toggle();
          recordControl(handle.id, next);
          return next;
        },
      });
      return {
        instanceId: inspectable.instanceId,
        placement: inspectable.placement,
        control(id: string) {
          return wrapControl(inspectable.control(id));
        },
        controls() {
          return inspectable.controls().map(wrapControl);
        },
        led(id: string) {
          return inspectable.led(id);
        },
        leds() {
          return inspectable.leds();
        },
        mesh(id: string) {
          return inspectable.mesh(id);
        },
        meshes() {
          return inspectable.meshes();
        },
        screen(id: string) {
          return inspectable.screen(id);
        },
        screens() {
          return inspectable.screens();
        },
        touchSurface(id: string) {
          return inspectable.touchSurface(id);
        },
        touchSurfaces() {
          return inspectable.touchSurfaces();
        },
        get audio() {
          return audioByInstance.get(instanceId);
        },
      };
    },
  };

  function allFiniteNumbers(values: ArrayLike<number> | undefined): boolean {
    if (values === undefined) return true;
    for (let i = 0; i < values.length; i += 1) {
      if (!Number.isFinite(values[i]!)) return false;
    }
    return true;
  }

  function tryBuildReplayFrame(simTimeMs: number): Scene3DReplayFrame | undefined {
    try {
      const frame = cosim.world.snapshotPoses(undefined, {
        includeDebug: replayConfig.includeDebug,
      });
      if (!allFiniteNumbers(frame.bodyPoses)) return undefined;
      const bodyComs = allFiniteNumbers(frame.bodyComs) ? frame.bodyComs : undefined;
      const contactForces = allFiniteNumbers(frame.contactForces) ? frame.contactForces : undefined;
      return {
        simTimeMs,
        bodyPoses: Array.from(frame.bodyPoses),
        ...(bodyComs === undefined ? {} : { bodyComs: Array.from(bodyComs) }),
        ...(contactForces === undefined ? {} : { contactForces: Array.from(contactForces) }),
      };
    } catch {
      return undefined;
    }
  }

  function captureReplayPoint(simTime: TimePs) {
    const simTimeMs = Number(simTime) / 1e9;
    const lastFrame = replayFrames[replayFrames.length - 1];
    if (lastFrame === undefined || simTimeMs > lastFrame.simTimeMs) {
      const frame = tryBuildReplayFrame(simTimeMs);
      if (frame !== undefined) {
        replayFrames.push(frame);
      }
    }
    if (replayConfig.includeElectrical) {
      const lastElec = replayElectrical[replayElectrical.length - 1];
      if (lastElec === undefined || simTimeMs > lastElec.simTimeMs) {
        try {
          const elec = cosim.readElectricalSnapshot();
          replayElectrical.push(structuredClone({ ...elec, simTimeMs }));
        } catch {
          // Ignore snapshot errors on already-faulted runtime teardown paths.
        }
      }
    }
    if (
      replayConfig.sensorDebugRequest !== undefined &&
      cosim.world.snapshotSensorDebug !== undefined
    ) {
      const lastDbg = replaySensorDebug[replaySensorDebug.length - 1];
      if (lastDbg === undefined || simTimeMs > lastDbg.simTimeMs) {
        try {
          const rawDebug = cosim.world.snapshotSensorDebug(replayConfig.sensorDebugRequest);
          replaySensorDebug.push(encodeReplaySensorDebugSnapshot({ ...rawDebug, simTimeMs }));
        } catch {
          // Ignore sensor debug read failures after divergence.
        }
      }
    }
  }

  function buildReplayBundle(buildOptions?: {
    readonly outcome?: 'passed' | 'failed';
    readonly failureMessage?: string;
  }): Scene3DReplayBundle {
    const simTime = cosim.runtime.getState().simTime;
    const currentMs = Number(simTime) / 1e9;
    if (replayFrames.length === 0) {
      const fallbackFrame = tryBuildReplayFrame(currentMs);
      if (fallbackFrame !== undefined) {
        replayFrames.push(fallbackFrame);
      }
    }
    const lastFrameMs =
      replayFrames.length > 0 ? replayFrames[replayFrames.length - 1]!.simTimeMs : 0;
    const durationMs = Math.max(currentMs, lastFrameMs);
    const outcome =
      buildOptions?.outcome ??
      (cosim.runtime.getState().status === 'faulted' ? 'failed' : 'passed');

    let channels: Record<string, readonly Scene3DReplayChannelPoint[]> | undefined;
    if (channelNames.length > 0) {
      channels = Object.create(null) as Record<string, readonly Scene3DReplayChannelPoint[]>;
      for (const name of channelNames) {
        channels[name] = channelSeries.get(name)!.map((pt) => ({
          simTimeMs: Number(pt.simTime) / 1e9,
          value: structuredClone(pt.value),
        }));
      }
    }

    return {
      version: 1,
      meta: {
        createdAt: new Date().toISOString(),
        stepMs: physicsConfig.stepMs,
        durationMs,
        outcome,
        ...(buildOptions?.failureMessage === undefined
          ? {}
          : { failureMessage: buildOptions.failureMessage }),
      },
      recipe: {
        document: structuredClone(document),
        seed,
        stimuli: structuredClone(replayStimuli),
      },
      bodyOrder: cosim.bodyOrder.map((ref) => ({ ...ref })),
      frames: structuredClone(replayFrames),
      ...(replayElectrical.length === 0
        ? {}
        : { electricalSnapshots: structuredClone(replayElectrical) }),
      ...(replaySensorDebug.length === 0
        ? {}
        : { sensorDebugSnapshots: structuredClone(replaySensorDebug) }),
      ...(channels === undefined ? {} : { channels }),
      ...(replayMarkers.length === 0 ? {} : { markers: structuredClone(replayMarkers) }),
    };
  }

  function captureSample(simTime: TimePs) {
    if (sampleChannels === undefined) return;
    for (const name of channelNames) {
      const value = sampleChannels[name]!(view);
      channelSeries.get(name)!.push({ simTime, value });
    }
  }

  async function checkInvariants(simTime: TimePs) {
    for (const inv of invariants) {
      const ok = await inv.check(view);
      if (!ok) {
        const recent: Record<string, readonly Scene3DSamplePoint<unknown>[]> = {};
        const lines: string[] = [];
        for (const name of channelNames) {
          const tail = channelSeries.get(name)!.slice(-5);
          recent[name] = tail;
          if (tail.length > 0) {
            lines.push(`  ${name}: ${tail.map(formatRecentSample).join(' -> ')}`);
          }
        }
        const faults = cosim.readElectricalSnapshot().faults;
        const faultSummary =
          faults.length === 0
            ? 'none'
            : faults
                .map((f) => `${f.code}${f.instanceId ? `(${f.instanceId})` : ''}: ${f.message}`)
                .join('; ');
        const timeMs = (Number(simTime) / 1e9).toFixed(1);
        replayMarkers.push({
          timeMs: Number(simTime) / 1e9,
          kind: 'invariant',
          label: inv.name,
        });
        const detailBlock = [
          `Invariant "${inv.name}" failed at t = ${timeMs} ms (step ${stepCount})`,
          ...(lines.length > 0 ? ['Recent sampled channels:', ...lines] : []),
          `Active electrical faults: ${faultSummary}`,
        ].join('\n');
        throw new Scene3DTestbenchError('testing/invariant-failed', detailBlock, {
          invariant: inv.name,
          simTime,
          stepIndex: stepCount,
          recentChannels: recent,
          faults,
        });
      }
    }
  }

  if (options.sample !== undefined && (options.sample.includeInitial ?? true)) {
    captureSample(cosim.runtime.getState().simTime);
  }
  if (replayRecordingActive) {
    captureReplayPoint(cosim.runtime.getState().simTime);
  }

  let busy = false;
  let disposal: Promise<void> | undefined;

  const assertPaused = () => {
    const state = cosim.runtime.getState();
    if (state.status !== 'paused') {
      throw new Error(`Scene3D testbench requires a paused runtime, got ${state.status}`);
    }
  };

  const exclusive = async (op: () => Promise<void>): Promise<void> => {
    if (busy) {
      throw new Scene3DTestbenchError(
        'testing/busy',
        'Await the current testbench operation first',
      );
    }
    busy = true;
    try {
      await op();
    } finally {
      busy = false;
    }
  };

  const runAdvance = (op: () => Promise<void>): Promise<void> =>
    exclusive(async () => {
      try {
        await op();
      } catch (error) {
        if (error instanceof Scene3DTestbenchError && error.code === 'testing/timeout') {
          replayMarkers.push({
            timeMs: currentSimTimeMs(),
            kind: 'fault',
            label: 'testing/timeout',
          });
        }
        if (
          (replayConfig.mode === 'on-failure' || replayConfig.mode === 'always') &&
          !replayEmitted
        ) {
          captureReplayPoint(cosim.runtime.getState().simTime);
          const bundle = buildReplayBundle({
            outcome: 'failed',
            failureMessage: error instanceof Error ? error.message : String(error),
          });
          replayEmitted = true;
          await replayConfig.onEmit?.(bundle);
        }
        throw error;
      }
    });

  const advanceOneStep = async () => {
    await cosim.step();
    const now = cosim.runtime.getState().simTime;
    if (options.sample !== undefined && stepCount % sampleStride === 0) {
      captureSample(now);
    }
    if (replayRecordingActive && stepCount % replayConfig.stride === 0) {
      captureReplayPoint(now);
    }
    await checkInvariants(now);
  };

  const targetAfter = (duration: TimePs): TimePs => {
    timePs(duration);
    if (duration % step !== 0) {
      throw new RangeError('Test duration must be a multiple of the fixed step');
    }
    return addTime(cosim.runtime.getState().simTime, duration);
  };

  const advanceToTarget = async (target: TimePs): Promise<void> => {
    assertPaused();
    timePs(target);
    const now = cosim.runtime.getState().simTime;
    if (target < now) throw new RangeError('Cannot advance virtual time backwards');
    if ((target - now) % step !== 0) {
      throw new RangeError('Target must be reachable by whole fixed steps');
    }
    while (cosim.runtime.getState().simTime < target) {
      await advanceOneStep();
    }
  };

  return {
    ...view,
    get simTime() {
      return view.simTime;
    },
    get stepCount() {
      return view.stepCount;
    },
    get diagnostics() {
      return view.diagnostics;
    },
    events(selector: Scene3DEventSelector): readonly ModelEvent<Value>[] {
      const entries = recordings.get(keyForSelector(selector));
      if (entries === undefined) {
        throw new Scene3DTestbenchError(
          'testing/unrecorded-event',
          'Configure event recording before creation',
        );
      }
      return structuredClone(entries);
    },
    series<K extends keyof Channels>(channel: K): readonly Scene3DSamplePoint<Channels[K]>[] {
      const name = String(channel);
      const entries = channelSeries.get(name);
      if (entries === undefined) {
        throw new Scene3DTestbenchError(
          'testing/unrecorded-channel',
          `Channel "${name}" is not configured in sample.channels`,
        );
      }
      return entries.map((pt) => ({
        simTime: pt.simTime,
        value: pt.value,
      })) as readonly Scene3DSamplePoint<Channels[K]>[];
    },
    exportReplay(exportOptions) {
      return buildReplayBundle(exportOptions);
    },
    advanceFor: (duration) => runAdvance(() => advanceToTarget(targetAfter(duration))),
    advanceTo: (target) => runAdvance(() => advanceToTarget(target)),
    advanceUntil: (predicate, { timeout }) =>
      runAdvance(async () => {
        assertPaused();
        const target = targetAfter(timeout);
        for (;;) {
          const matched = await predicate();
          if (typeof matched !== 'boolean') {
            throw new TypeError('Wait predicate must return a boolean');
          }
          if (matched) return;
          if (cosim.runtime.getState().simTime === target) {
            throw new Scene3DTestbenchError('testing/timeout', `Condition unmet at ${target} ps`);
          }
          await advanceOneStep();
        }
      }),
    reset: () =>
      exclusive(async () => {
        const { status } = cosim.runtime.getState();
        if (status !== 'paused' && status !== 'faulted') {
          throw new Error(`Cannot reset Scene3D testbench in ${status} state`);
        }
        for (const list of recordings.values()) list.length = 0;
        for (const list of channelSeries.values()) list.length = 0;
        diagnostics.length = 0;
        replayFrames.length = 0;
        replayElectrical.length = 0;
        replaySensorDebug.length = 0;
        replayStimuli.length = 0;
        replayMarkers.length = 0;
        replayEmitted = false;
        stepCount = 0;
        await cosim.reset();
        if (viewSession !== undefined) {
          audioByInstance.clear();
          await viewSession.restartRun(getModelOptional);
        }
        if (options.sample !== undefined && (options.sample.includeInitial ?? true)) {
          captureSample(cosim.runtime.getState().simTime);
        }
        if (replayRecordingActive) {
          captureReplayPoint(cosim.runtime.getState().simTime);
        }
      }),
    dispose() {
      if (disposal !== undefined) return disposal;
      if (busy) {
        return Promise.reject(
          new Scene3DTestbenchError('testing/busy', 'Await the current operation before disposal'),
        );
      }
      disposal = (async () => {
        stepSub?.dispose();
        stepSub = undefined;
        try {
          if (replayConfig.mode === 'always' && !replayEmitted) {
            const state = cosim.runtime.getState();
            if (state.status !== 'disposed') {
              captureReplayPoint(state.simTime);
              const bundle = buildReplayBundle({
                outcome: state.status === 'faulted' ? 'failed' : 'passed',
              });
              replayEmitted = true;
              await replayConfig.onEmit?.(bundle);
            }
          }
        } finally {
          try {
            await cosim.dispose();
          } finally {
            viewSession?.dispose();
          }
        }
      })();
      return disposal;
    },
  };
}
