import { toTimePs } from '@mica-js/core';
import { Emitter, type Event } from '@mica-js/core/lifecycle';
import type { DeviceRegistry, VoltageReference } from '@mica-js/document/fused';
import {
  DEFAULT_SCENE_3D_PHYSICS_ACCURACY,
  resolveScene3DPhysics,
  type ResolvedScene3DGroundTexture,
  type Scene3DDocument,
} from '@mica-js/document/scene-3d';
import {
  createHeadlessRuntime,
  type HeadlessRuntime,
  type HeadlessRuntimeOptions,
  type ResourceResolver,
  type RuntimeModelClient,
} from '@mica-js/sdk/fused';
import {
  assembleScene3DElectrical,
  createHeadlessView3DRenderScene,
  createInstancePhysicsBridge,
  createView3DSession,
  type PhysicsEngine,
  type PhysicsExternalWrench,
  type PhysicsSensorDebugRequest,
  type PhysicsSensorDebugSnapshot,
  type PhysicsWorld,
  type PhysicsWorldPoseFrame,
  type Scene3DElectricalFault,
  type Scene3DElectricalPinState,
  type Scene3DElectricalSnapshot,
  type View3DPlacement,
  type View3DRasterTexture,
} from '@mica-js/sdk/view3d';
import { createMujocoPhysicsEngine } from './engine.js';
import {
  createElectricalCoordinator,
  type ElectricalCoordinatorOptions,
} from './electrical-coordinator.js';
import { compileSceneToMjcf } from './mjcf.js';

export type { Scene3DElectricalFault, Scene3DElectricalPinState, Scene3DElectricalSnapshot };

export interface Scene3DBodyRef {
  readonly instanceId: string;
  readonly bodyId: string;
}

export interface Scene3DCoSimulationOptions {
  readonly document: Scene3DDocument;
  readonly registry: DeviceRegistry;
  readonly loadModule: (source: Uint8Array) => Promise<unknown>;
  readonly loadModelModule?: HeadlessRuntimeOptions['loadModule'];
  readonly placements?: ReadonlyMap<string, View3DPlacement>;
  readonly groundRaster?: View3DRasterTexture;
  readonly references?: readonly VoltageReference[];
  readonly engine?: PhysicsEngine;
  readonly simulationSeed?: number;
  readonly poseThrottleMs?: number;
  readonly debugTelemetry?: boolean;
  readonly resolveResource?: HeadlessRuntimeOptions['resolveResource'];
  readonly readDisk?: HeadlessRuntimeOptions['readDisk'];
  readonly writeDisk?: HeadlessRuntimeOptions['writeDisk'];
  readonly programs?: HeadlessRuntimeOptions['programs'];
  readonly binaryOverrides?: HeadlessRuntimeOptions['binaryOverrides'];
  readonly onModelEvent?: HeadlessRuntimeOptions['onModelEvent'];
  readonly onDiagnostic?: HeadlessRuntimeOptions['onDiagnostic'];
  readonly batchExecution?: boolean;
}

export interface Scene3DCoSimulation<R = HeadlessRuntime> {
  readonly runtime: R;
  readonly stepMs: number;
  readonly world: PhysicsWorld;
  readonly bodyOrder: readonly Scene3DBodyRef[];
  readonly placements: ReadonlyMap<string, View3DPlacement>;
  readonly onDidPoseFrame: Event<PhysicsWorldPoseFrame>;
  readonly onDidElectricalSnapshot: Event<Scene3DElectricalSnapshot>;
  readonly onDidSensorDebugSnapshot: Event<PhysicsSensorDebugSnapshot>;
  getModel(instanceId: string): RuntimeModelClient;
  applyExternalWrench(wrench: PhysicsExternalWrench): void;
  setDebugTelemetry(enabled: boolean): void;
  setElectricalProbe(enabled: boolean): void | Promise<void>;
  setSensorDebug(request: PhysicsSensorDebugRequest | undefined): void;
  readElectricalSnapshot(): Scene3DElectricalSnapshot;
  step(forceTelemetry?: boolean): Promise<void>;
  resume(): Promise<void>;
  pause(): void;
  reset(): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * Prepares and runs a deterministic electrical + rigid-body physics co-simulation session
 * for a `.scene3d` v2 document (RFC 0032).
 */
type ElectricalCoordinator = NonNullable<Awaited<ReturnType<typeof createElectricalCoordinator>>>;

export function createScene3DCoSimulation(
  options: Scene3DCoSimulationOptions,
): Promise<Scene3DCoSimulation>;
export function createScene3DCoSimulation(
  options: Scene3DCoSimulationOptions,
  electrical: ElectricalCoordinatorOptions | undefined,
): Promise<Scene3DCoSimulation<HeadlessRuntime | ElectricalCoordinator>>;
export async function createScene3DCoSimulation(
  options: Scene3DCoSimulationOptions,
  electrical?: ElectricalCoordinatorOptions,
): Promise<Scene3DCoSimulation<HeadlessRuntime | ElectricalCoordinator>> {
  const preciseConfig = resolveScene3DPhysics(options.document.physics);
  const fast = (options.document.physics?.accuracy ?? DEFAULT_SCENE_3D_PHYSICS_ACCURACY) === 'fast';
  const config = fast ? { ...preciseConfig, stepMs: 2, substeps: 4 } : preciseConfig;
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

    const compiledMeta = compileSceneToMjcf({
      document: options.document,
      config,
      placements,
      ...(options.simulationSeed === undefined ? {} : { simulationSeed: options.simulationSeed }),
    });
    const bodyOrder: Scene3DBodyRef[] = compiledMeta.bodies.map(({ instanceId, bodyId }) => ({
      instanceId,
      bodyId,
    }));

    const groundRaster =
      options.groundRaster ??
      (config.ground.enabled && config.ground.texture !== undefined
        ? await decodeGroundTextureRaster(config.ground.texture, options.resolveResource)
        : undefined);

    const engine = options.engine ?? createMujocoPhysicsEngine();
    const world = await engine.compile({
      document: options.document,
      config,
      placements,
      ...(options.simulationSeed === undefined ? {} : { simulationSeed: options.simulationSeed }),
      ...(groundRaster === undefined ? {} : { groundRaster }),
    });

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
    let simTimeMs = 0;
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
        simTimeMs,
      });
    };

    const buildElectricalSnapshot = (): Scene3DElectricalSnapshot => ({
      simTimeMs,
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
        simTimeMs,
      });
    };

    const loadModelModule: HeadlessRuntimeOptions['loadModule'] =
      options.loadModelModule ??
      (async (files, path) => options.loadModule(await files.read(path)));

    let runtime: HeadlessRuntime | ElectricalCoordinator;
    let parallel: ElectricalCoordinator | undefined;
    try {
      const runtimeOptions: HeadlessRuntimeOptions = {
        document: assembled.document,
        registry: options.registry,
        loadModule: loadModelModule,
        step: toTimePs(config.stepMs, 'ms'),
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
            simTimeMs += stepSec * 1000;
            if (parallel === undefined) {
              emitPose(false);
              if (electricalProbe) emitElectrical(false);
              if (hasSensorDebug) emitSensorDebug(false);
            }
          },
          reset() {
            queuedWrenches.length = 0;
            faults.length = 0;
            faultKeys.clear();
            simTimeMs = 0;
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
      if (electrical !== undefined) {
        parallel = await createElectricalCoordinator(
          electrical,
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

    return {
      runtime,
      stepMs: config.stepMs,
      world,
      bodyOrder,
      placements,
      onDidPoseFrame: poseEmitter.event,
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
      async step(forceTelemetry = true) {
        emittedInStep = false;
        await runtime.step();
        if (!emittedInStep && (forceTelemetry || parallel !== undefined)) emitPose(forceTelemetry);
        if (electricalProbe && (forceTelemetry || parallel !== undefined))
          emitElectrical(forceTelemetry);
        if (hasSensorDebug && (forceTelemetry || parallel !== undefined))
          emitSensorDebug(forceTelemetry);
      },
      resume: () => ('resume' in runtime ? runtime.resume() : runtime.step()),
      pause: () => {
        if ('pause' in runtime) runtime.pause();
      },
      async reset() {
        await runtime.reset();
      },
      async dispose() {
        diagSub.dispose();
        try {
          await runtime.dispose();
        } finally {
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
): Promise<View3DRasterTexture | undefined> {
  if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas === 'undefined') {
    return undefined;
  }
  try {
    let blob: Blob | undefined;
    if (texture.assetId !== undefined) {
      if (resolveResource === undefined) return undefined;
      const bytes = await resolveResource({
        instanceId: '__scene__',
        property: 'groundTexture',
        reference: {
          mode: 'asset',
          assetId: texture.assetId,
          name: texture.name ?? 'ground.png',
        },
      });
      const mime = inferGroundImageMime(texture.name);
      blob = new Blob([bytes.slice().buffer], mime === undefined ? undefined : { type: mime });
    } else if (texture.src !== undefined) {
      if (typeof fetch !== 'function') return undefined;
      const response = await fetch(texture.src);
      if (!response.ok) return undefined;
      blob = await response.blob();
    }
    if (blob === undefined) return undefined;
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
