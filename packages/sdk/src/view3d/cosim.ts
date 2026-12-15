import { MAX_TIME_PS, timePs, toTimePs, type TimePs } from '@mica-js/core';
import { Emitter, type Event } from '@mica-js/core/lifecycle';
import type { DeviceRegistry, VoltageReference } from '@mica-js/document/fused';
import {
  DEFAULT_SCENE_3D_PHYSICS_ACCURACY,
  resolveScene3DPhysics,
  type ResolvedScene3DGroundTexture,
  type Scene3DDocument,
} from '@mica-js/document/scene-3d';
import type { IWorkbenchDebugService } from '../fused/debug.js';
import type { RuntimeModelClient } from '../fused/models.js';
import type { ProgramSources } from '../fused/program.js';
import type { DiskReader, DiskWriter, ResourceResolver } from '../fused/properties.js';
import {
  createHeadlessRuntime,
  type HeadlessRuntime,
  type HeadlessRuntimeNetworkHooks,
  type HeadlessRuntimeOptions,
} from '../fused/runtime.js';
import {
  assembleScene3DElectrical,
  createHeadlessView3DRenderScene,
  type Scene3DElectricalFault,
  type Scene3DElectricalPinState,
  type Scene3DElectricalSnapshot,
} from './electrical.js';
import {
  createInstancePhysicsBridge,
  type PhysicsEngine,
  type PhysicsExternalWrench,
  type PhysicsSensorDebugRequest,
  type PhysicsSensorDebugSnapshot,
  type PhysicsWorld,
  type PhysicsWorldPoseFrame,
  type Scene3DBodyRef,
} from './physics.js';
import { createView3DSession } from './session.js';
import type { View3DPlacement, View3DRasterTexture } from './types.js';

export type { Scene3DElectricalFault, Scene3DElectricalPinState, Scene3DElectricalSnapshot };

export type Scene3DImageDecoder = (
  bytes: Uint8Array,
  mime: string | undefined,
) => Promise<View3DRasterTexture | undefined>;

export interface Scene3DPhysicsStepEvent {
  readonly simTime: TimePs;
  readonly simTimeMs: number;
  readonly stepIndex: number;
  readonly stepSec: number;
}

export interface Scene3DTimeLimitEvent {
  readonly nowPs: TimePs;
  readonly maxVirtualTimePs: TimePs;
}

export function validateTimeLimit(limit: TimePs | undefined): void {
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 0 || limit > MAX_TIME_PS)) {
    throw new RangeError(`maxVirtualTimePs must be an integer in [0, ${MAX_TIME_PS}] ps.`);
  }
}

export interface Scene3DCoSimulationOptions {
  readonly document: Scene3DDocument;
  /** Inclusive virtual time ceiling per run. Zero stops before the first advance. */
  readonly maxVirtualTimePs?: TimePs | undefined;
  readonly registry: DeviceRegistry;
  readonly loadModule: (source: Uint8Array) => Promise<unknown>;
  readonly engine: PhysicsEngine;
  readonly loadModelModule?: HeadlessRuntimeOptions['loadModule'];
  readonly placements?: ReadonlyMap<string, View3DPlacement>;
  readonly groundRaster?: View3DRasterTexture;
  readonly decodeImage?: Scene3DImageDecoder;
  readonly references?: readonly VoltageReference[];
  readonly simulationSeed?: number;
  readonly poseThrottleMs?: number;
  readonly debugTelemetry?: boolean;
  readonly resolveResource?: ResourceResolver;
  readonly readDisk?: DiskReader;
  readonly writeDisk?: DiskWriter;
  readonly programs?: ProgramSources;
  readonly binaryOverrides?: ReadonlyMap<string, ReadonlyMap<string, Uint8Array>>;
  readonly onModelEvent?: HeadlessRuntimeOptions['onModelEvent'];
  readonly onDiagnostic?: HeadlessRuntimeOptions['onDiagnostic'];
  readonly batchExecution?: boolean;
  readonly isExternallyRunning?: (() => boolean) | undefined;
  readonly network?: HeadlessRuntimeNetworkHooks;
}

export interface Scene3DCoSimulation<R = HeadlessRuntime> {
  readonly runtime: R;
  readonly debug: IWorkbenchDebugService;
  readonly stepMs: number;
  readonly stepPs: TimePs;
  readonly stepCount: number;
  readonly simTimePs: TimePs;
  readonly world: PhysicsWorld;
  readonly bodyOrder: readonly Scene3DBodyRef[];
  readonly placements: ReadonlyMap<string, View3DPlacement>;
  readonly onDidPhysicsStep: Event<Scene3DPhysicsStepEvent>;
  readonly onDidPoseFrame: Event<PhysicsWorldPoseFrame>;
  readonly onDidReachTimeLimit: Event<Scene3DTimeLimitEvent>;
  readonly timeLimitReached: boolean;
  readonly onDidElectricalSnapshot: Event<Scene3DElectricalSnapshot>;
  readonly onDidSensorDebugSnapshot: Event<PhysicsSensorDebugSnapshot>;
  getModel(instanceId: string): RuntimeModelClient;
  applyExternalWrench(wrench: PhysicsExternalWrench): void;
  setDebugTelemetry(enabled: boolean): void;
  setElectricalProbe(enabled: boolean): void | Promise<void>;
  setSensorDebug(request: PhysicsSensorDebugRequest | undefined): void;
  readElectricalSnapshot(): Scene3DElectricalSnapshot;
  refreshElectricalSnapshot(): Promise<Scene3DElectricalSnapshot>;
  readSensorDebugSnapshot(
    request: PhysicsSensorDebugRequest,
  ): PhysicsSensorDebugSnapshot | undefined;
  step(forceTelemetry?: boolean): Promise<void>;
  resume(): Promise<void>;
  pause(): void;
  reset(): Promise<void>;
  dispose(): Promise<void>;
}

function resolveBodyOrder(
  world: PhysicsWorld,
  placements: ReadonlyMap<string, View3DPlacement>,
): readonly Scene3DBodyRef[] {
  if (world.bodyOrder !== undefined) {
    return world.bodyOrder;
  }
  const indexed: { readonly index: number; readonly ref: Scene3DBodyRef }[] = [];
  for (const [instanceId, placement] of placements) {
    for (const body of placement.bodies) {
      const index = world.bodyIndex(instanceId, body.id);
      if (index !== undefined) {
        indexed.push({ index, ref: { instanceId, bodyId: body.id } });
      }
    }
  }
  indexed.sort((a, b) => a.index - b.index);
  return indexed.map(({ ref }) => ref);
}

type ElectricalCoordinator = Pick<
  HeadlessRuntime,
  'debug' | 'onDidReportDiagnostic' | 'getModel' | 'readPinSamples' | 'step' | 'reset' | 'dispose'
> & { refreshPins(): Promise<void> };

export function resolveScene3DCoSimulationConfig(physics: Scene3DDocument['physics']) {
  const precise = resolveScene3DPhysics(physics);
  const fast = (physics?.accuracy ?? DEFAULT_SCENE_3D_PHYSICS_ACCURACY) === 'fast';
  return { fast, config: fast ? { ...precise, stepMs: 2, substeps: 4 } : precise };
}

type CoordinatorFactory<R> = (
  runtime: HeadlessRuntimeOptions,
  world: PhysicsWorld,
  placements: ReadonlyMap<string, View3DPlacement>,
  seed: number,
  probeEnabled: () => boolean,
  fast: boolean,
) => Promise<R | undefined>;

/** Runs electrical + rigid-body physics co-simulation for a `.scene3d` v2 document (RFC 0032). */
export function createScene3DCoSimulation(
  options: Scene3DCoSimulationOptions,
): Promise<Scene3DCoSimulation>;
export function createScene3DCoSimulation<R extends ElectricalCoordinator>(
  options: Scene3DCoSimulationOptions,
  createCoordinator: CoordinatorFactory<R> | undefined,
): Promise<Scene3DCoSimulation<HeadlessRuntime | R>>;
export async function createScene3DCoSimulation<R extends ElectricalCoordinator>(
  options: Scene3DCoSimulationOptions,
  createCoordinator?: CoordinatorFactory<R>,
): Promise<Scene3DCoSimulation<HeadlessRuntime | R>> {
  const { maxVirtualTimePs } = options;
  validateTimeLimit(maxVirtualTimePs);
  const { fast, config } = resolveScene3DCoSimulationConfig(options.document.physics);
  let extractedSession: Awaited<ReturnType<typeof createView3DSession>> | undefined;
  let placements: ReadonlyMap<string, View3DPlacement>;
  if (options.placements !== undefined) {
    placements = options.placements;
  } else {
    extractedSession = await createView3DSession({
      document: options.document,
      registry: options.registry,
      loadModule: options.loadModule,
      createRenderScene: createHeadlessView3DRenderScene,
      ...(options.resolveResource === undefined
        ? {}
        : { resolveResource: options.resolveResource }),
      ...(options.readDisk === undefined ? {} : { readDisk: options.readDisk }),
      ...(options.programs === undefined ? {} : { programs: options.programs }),
    });
    placements = extractedSession.placements;
  }

  try {
    const assembled = assembleScene3DElectrical(
      options.document,
      placements,
      options.references === undefined ? undefined : { references: options.references },
    );
    if (!assembled.ok) {
      throw new Error(
        assembled.diagnostics.map(({ pointer, message }) => `${pointer}: ${message}`).join('\n'),
      );
    }

    const groundRaster =
      options.groundRaster ??
      (config.ground.enabled && config.ground.texture !== undefined
        ? await decodeGroundTextureRaster(
            config.ground.texture,
            options.resolveResource,
            options.decodeImage,
          )
        : undefined);

    const world = await options.engine.compile({
      document: options.document,
      config,
      placements,
      ...(options.simulationSeed === undefined ? {} : { simulationSeed: options.simulationSeed }),
      ...(groundRaster === undefined ? {} : { groundRaster }),
    });
    const bodyOrder = resolveBodyOrder(world, placements);

    const stepPs = toTimePs(config.stepMs, 'ms');
    const physicsStepEmitter = new Emitter<Scene3DPhysicsStepEvent>();
    let stepIndex = 0;
    const limitEmitter = new Emitter<Scene3DTimeLimitEvent>();
    const poseEmitter = new Emitter<PhysicsWorldPoseFrame>();
    const electricalEmitter = new Emitter<Scene3DElectricalSnapshot>();
    const sensorDebugEmitter = new Emitter<PhysicsSensorDebugSnapshot>();
    const throttleMs = options.poseThrottleMs ?? 8;
    const electricalThrottleMs = 80;
    let debugTelemetry = options.debugTelemetry === true;
    let electricalProbe = false;
    let sensorDebugRequest: PhysicsSensorDebugRequest | undefined;
    let hasSensorDebug = false;
    const faults: Scene3DElectricalFault[] = [];
    const faultKeys = new Set<string>();
    const queuedWrenches: { readonly wrench: PhysicsExternalWrench; stepsRemaining: number }[] = [];
    let nowPs = 0;
    let timeLimitReached = false;
    let lastEmitAt = -Infinity;
    let lastElectricalEmitAt = -Infinity;
    let lastSensorDebugEmitAt = -Infinity;
    let emittedInStep = false;

    const hasActiveSensorDebug = (req: PhysicsSensorDebugRequest | undefined): boolean =>
      req !== undefined &&
      Boolean(
        req.rayArrays ||
        req.dynamicWelds ||
        req.beacons ||
        req.forceTorque ||
        (req.cameras?.length ?? 0) > 0,
      );

    const emitSensorDebug = (force: boolean) => {
      if (
        !hasSensorDebug ||
        sensorDebugRequest === undefined ||
        world.snapshotSensorDebug === undefined
      ) {
        return;
      }
      const sensorThrottleMs = (sensorDebugRequest.cameras?.length ?? 0) > 1 ? 160 : 90;
      const now = performance.now();
      if (!force && now - lastSensorDebugEmitAt < sensorThrottleMs) return;
      lastSensorDebugEmitAt = now;
      sensorDebugEmitter.fire({
        ...world.snapshotSensorDebug(sensorDebugRequest),
        simTimeMs: nowPs / 1e9,
      });
    };

    const buildElectricalSnapshot = (): Scene3DElectricalSnapshot => ({
      simTimeMs: nowPs / 1e9,
      pins: runtime.readPinSamples?.() ?? [],
      faults: [...faults],
    });

    const emitElectrical = (force: boolean) => {
      if (!electricalProbe && faults.length === 0 && !force) return;
      const now = performance.now();
      if (!force && now - lastElectricalEmitAt < electricalThrottleMs) return;
      lastElectricalEmitAt = now;
      electricalEmitter.fire(buildElectricalSnapshot());
    };

    const emitPose = (force: boolean) => {
      const now = performance.now();
      if (!force && now - lastEmitAt < throttleMs) return;
      lastEmitAt = now;
      emittedInStep = true;
      poseEmitter.fire({
        ...world.snapshotPoses(undefined, { includeDebug: debugTelemetry }),
        simTimeMs: nowPs / 1e9,
      });
    };

    const loadModelModule: HeadlessRuntimeOptions['loadModule'] =
      options.loadModelModule ??
      (async (files, path) => options.loadModule(await files.read(path)));

    let runtime: HeadlessRuntime | R;
    let parallel: R | undefined;
    try {
      const runtimeOptions: HeadlessRuntimeOptions = {
        document: assembled.document,
        registry: options.registry,
        loadModule: loadModelModule,
        step: stepPs,
        maxVirtualTimePs,
        ...(options.resolveResource === undefined
          ? {}
          : { resolveResource: options.resolveResource }),
        ...(options.readDisk === undefined ? {} : { readDisk: options.readDisk }),
        ...(options.writeDisk === undefined ? {} : { writeDisk: options.writeDisk }),
        ...(options.programs === undefined ? {} : { programs: options.programs }),
        ...(options.binaryOverrides === undefined
          ? {}
          : { binaryOverrides: options.binaryOverrides }),
        ...(options.onModelEvent === undefined ? {} : { onModelEvent: options.onModelEvent }),
        ...(options.onDiagnostic === undefined ? {} : { onDiagnostic: options.onDiagnostic }),
        ...(options.batchExecution === undefined ? {} : { batchExecution: options.batchExecution }),
        ...(options.isExternallyRunning === undefined
          ? {}
          : { isExternallyRunning: options.isExternallyRunning }),
        ...(options.network === undefined ? {} : { network: options.network }),
        physics: {
          getBridge(instanceId) {
            const placement = placements.get(instanceId);
            return placement === undefined
              ? undefined
              : createInstancePhysicsBridge(world, instanceId, placement);
          },
          step(stepSec) {
            emittedInStep = false;
            for (let i = queuedWrenches.length - 1; i >= 0; i -= 1) {
              const entry = queuedWrenches[i]!;
              world.applyExternalWrench(entry.wrench);
              entry.stepsRemaining -= 1;
              if (entry.stepsRemaining <= 0) queuedWrenches.splice(i, 1);
            }
            world.step(stepSec, config.substeps);
            nowPs += Math.round(stepSec * 1e12);
            // The final snapshots must wait for electrical feedback and bypass throttling.
            if (parallel === undefined && nowPs !== maxVirtualTimePs) {
              emitPose(false);
              if (electricalProbe) emitElectrical(false);
              if (hasSensorDebug) emitSensorDebug(false);
            }
          },
          afterSyncPhysics(simTime, stepSec) {
            stepIndex += 1;
            physicsStepEmitter.fire({
              simTime,
              simTimeMs: Number(simTime) / 1e9,
              stepIndex,
              stepSec,
            });
          },
          reset() {
            queuedWrenches.length = 0;
            faults.length = 0;
            faultKeys.clear();
            nowPs = 0;
            stepIndex = 0;
            timeLimitReached = false;
            world.reset();
            emitPose(true);
            emitElectrical(true);
            if (hasSensorDebug) emitSensorDebug(true);
          },
          dispose() {
            queuedWrenches.length = 0;
            world.dispose();
          },
        },
      };
      if (createCoordinator !== undefined) {
        parallel = await createCoordinator(
          runtimeOptions,
          world,
          placements,
          options.simulationSeed ?? 0,
          () => electricalProbe,
          fast,
        );
      }
      runtime = parallel ?? (await createHeadlessRuntime(runtimeOptions));
    } catch (cause) {
      physicsStepEmitter.dispose();
      limitEmitter.dispose();
      sensorDebugEmitter.dispose();
      electricalEmitter.dispose();
      poseEmitter.dispose();
      world.dispose();
      throw cause;
    }

    const diagSub = runtime.onDidReportDiagnostic((diag) => {
      const entry: Scene3DElectricalFault = {
        code: diag.code,
        message: diag.message,
        ...(diag.instanceId === undefined ? {} : { instanceId: diag.instanceId }),
      };
      const key = `${entry.code}\u0000${entry.instanceId ?? ''}\u0000${entry.message}`;
      if (!faultKeys.has(key) && faults.length < 20) {
        faultKeys.add(key);
        faults.push(entry);
      }
      emitElectrical(true);
    });

    extractedSession?.dispose();
    extractedSession = undefined;

    const advance = async (forceTelemetry: boolean) => {
      if (timeLimitReached) return;
      const by =
        maxVirtualTimePs === undefined
          ? stepPs
          : timePs(Math.min(stepPs, maxVirtualTimePs - nowPs));
      emittedInStep = false;
      if (by > 0) await runtime.step(by);
      timeLimitReached = nowPs === maxVirtualTimePs;
      const force = forceTelemetry || timeLimitReached;
      if (!emittedInStep && (force || parallel !== undefined)) emitPose(force);
      if (electricalProbe && (force || parallel !== undefined)) emitElectrical(force);
      if (hasSensorDebug && (force || parallel !== undefined)) emitSensorDebug(force);
      if (timeLimitReached && maxVirtualTimePs !== undefined) {
        limitEmitter.fire({ nowPs: maxVirtualTimePs, maxVirtualTimePs });
      }
    };

    // Compute the remaining budget only after earlier steps (including feedback) settle.
    let tail = Promise.resolve();
    const enqueue = (run: () => Promise<void>) => {
      const next = tail.then(run);
      tail = next.catch(() => undefined);
      return next;
    };
    const step = (forceTelemetry = true) =>
      maxVirtualTimePs === undefined
        ? advance(forceTelemetry)
        : enqueue(() => advance(forceTelemetry));

    // Keep bounded continuous runs on the same feedback and final-frame path as manual steps.
    let activeRun: object | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pause = () => {
      activeRun = undefined;
      clearTimeout(timer);
      if ('pause' in runtime) runtime.pause();
    };
    const pump = async (run: object) => {
      try {
        await step(false);
      } catch (cause) {
        if (activeRun === run) pause();
        throw cause;
      }
      if (activeRun !== run) return;
      if (timeLimitReached) {
        activeRun = undefined;
        return;
      }
      timer = setTimeout(() => void pump(run).catch(() => {}), 0);
    };

    return {
      runtime,
      debug: parallel !== undefined ? parallel.debug : (runtime as HeadlessRuntime).debug,
      stepMs: config.stepMs,
      stepPs,
      get stepCount() {
        return stepIndex;
      },
      get simTimePs() {
        return timePs(nowPs);
      },
      world,
      bodyOrder,
      placements,
      onDidPhysicsStep: physicsStepEmitter.event,
      onDidPoseFrame: poseEmitter.event,
      onDidReachTimeLimit: limitEmitter.event,
      get timeLimitReached() {
        return timeLimitReached;
      },
      onDidElectricalSnapshot: electricalEmitter.event,
      onDidSensorDebugSnapshot: sensorDebugEmitter.event,
      getModel: (instanceId) => runtime.getModel(instanceId),
      applyExternalWrench(wrench) {
        if (wrench.upright || wrench.drag !== undefined || wrench.durationMs === undefined) {
          world.applyExternalWrench(wrench);
          return;
        }
        const stepsRemaining = Math.max(1, Math.round(wrench.durationMs / config.stepMs));
        queuedWrenches.push({ wrench, stepsRemaining });
      },
      setDebugTelemetry(enabled) {
        debugTelemetry = Boolean(enabled);
      },
      setElectricalProbe(enabled) {
        const next = Boolean(enabled);
        electricalProbe = next;
        if (next) {
          if (parallel !== undefined)
            return parallel.refreshPins().then(() => emitElectrical(true));
          emitElectrical(true);
        }
      },
      setSensorDebug(request) {
        sensorDebugRequest = request;
        hasSensorDebug = hasActiveSensorDebug(request);
        if (hasSensorDebug) {
          emitSensorDebug(true);
        }
      },
      readElectricalSnapshot: buildElectricalSnapshot,
      async refreshElectricalSnapshot() {
        if (parallel !== undefined) {
          await parallel.refreshPins();
        }
        return buildElectricalSnapshot();
      },
      readSensorDebugSnapshot(request) {
        if (world.snapshotSensorDebug === undefined) return undefined;
        return {
          ...world.snapshotSensorDebug(request),
          simTimeMs: nowPs / 1e9,
        };
      },
      step,
      async resume() {
        if (maxVirtualTimePs === undefined) {
          return 'resume' in runtime ? runtime.resume() : runtime.step();
        }
        if (activeRun !== undefined || timeLimitReached) return;
        activeRun = {};
        await pump(activeRun);
      },
      pause,
      reset() {
        if (maxVirtualTimePs === undefined) return runtime.reset();
        pause();
        return enqueue(() => runtime.reset());
      },
      async dispose() {
        if (maxVirtualTimePs !== undefined) {
          pause();
          await tail;
        }
        diagSub.dispose();
        try {
          await runtime.dispose();
        } finally {
          physicsStepEmitter.dispose();
          limitEmitter.dispose();
          sensorDebugEmitter.dispose();
          electricalEmitter.dispose();
          poseEmitter.dispose();
        }
      },
    };
  } catch (cause) {
    extractedSession?.dispose();
    throw cause;
  }
}

function inferGroundImageMime(name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  const lower = name.toLowerCase();
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  return undefined;
}

async function decodeGroundTextureRaster(
  texture: ResolvedScene3DGroundTexture,
  resolveResource?: ResourceResolver,
  decodeImage?: Scene3DImageDecoder,
): Promise<View3DRasterTexture | undefined> {
  try {
    let bytes: Uint8Array | undefined;
    let mime = inferGroundImageMime(texture.name ?? texture.src);
    if (texture.assetId !== undefined) {
      if (resolveResource === undefined) return undefined;
      bytes = await resolveResource({
        instanceId: '__scene__',
        property: 'groundTexture',
        reference: {
          mode: 'asset',
          assetId: texture.assetId,
          name: texture.name ?? 'ground.png',
        },
      });
    } else if (texture.src !== undefined) {
      if (typeof fetch !== 'function') return undefined;
      const response = await fetch(texture.src);
      if (!response.ok) return undefined;
      const contentType = response.headers.get('content-type')?.split(';')[0]?.trim();
      if (contentType) mime = contentType;
      bytes = new Uint8Array(await response.arrayBuffer());
    }
    if (bytes === undefined) return undefined;
    if (decodeImage !== undefined) {
      const decoded = await decodeImage(bytes, mime);
      if (decoded !== undefined) return decoded;
    }
    if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas === 'undefined') {
      return undefined;
    }
    const blob = new Blob([bytes.slice().buffer], mime === undefined ? undefined : { type: mime });
    const bitmap = await createImageBitmap(blob);
    try {
      const maxEdge = 512;
      const scale = Math.min(1, maxEdge / Math.max(1, bitmap.width, bitmap.height));
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d');
      if (ctx === null) return undefined;
      ctx.drawImage(bitmap, 0, 0, width, height);
      const img = ctx.getImageData(0, 0, width, height);
      return {
        width,
        height,
        format: 'rgba',
        data: Uint8Array.from(img.data),
      };
    } finally {
      bitmap.close();
    }
  } catch {
    return undefined;
  }
}
