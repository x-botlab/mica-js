import { toTimePs } from '@mica-js/core';
import { Emitter, type Event } from '@mica-js/core/lifecycle';
import type { DeviceRegistry, VoltageReference } from '@mica-js/document/fused';
import { resolveScene3DPhysics, type Scene3DDocument } from '@mica-js/document/scene-3d';
import {
  createHeadlessRuntime,
  type HeadlessRuntime,
  type HeadlessRuntimeOptions,
  type RuntimeModelClient,
} from '@mica-js/sdk/fused';
import {
  assembleScene3DElectrical,
  createHeadlessView3DRenderScene,
  createInstancePhysicsBridge,
  createView3DSession,
  type PhysicsEngine,
  type PhysicsExternalWrench,
  type PhysicsWorld,
  type PhysicsWorldPoseFrame,
  type View3DPlacement,
} from '@mica-js/sdk/view3d';
import { createMujocoPhysicsEngine } from './engine.js';
import { compileSceneToMjcf } from './mjcf.js';

export interface Scene3DBodyRef {
  readonly instanceId: string;
  readonly bodyId: string;
}

export interface Scene3DElectricalPinState {
  readonly instanceId: string;
  readonly pin: string;
  readonly voltage: number | null;
  readonly level: 'low' | 'high' | 'unknown';
  readonly status: 'valid' | 'floating';
}

export interface Scene3DElectricalFault {
  readonly code: string;
  readonly message: string;
  readonly instanceId?: string;
}

export interface Scene3DElectricalSnapshot {
  readonly simTimeMs: number;
  readonly pins: readonly Scene3DElectricalPinState[];
  readonly faults: readonly Scene3DElectricalFault[];
}

export interface Scene3DCoSimulationOptions {
  readonly document: Scene3DDocument;
  readonly registry: DeviceRegistry;
  readonly loadModule: (source: Uint8Array) => Promise<unknown>;
  readonly loadModelModule?: HeadlessRuntimeOptions['loadModule'];
  readonly placements?: ReadonlyMap<string, View3DPlacement>;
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

export interface Scene3DCoSimulation {
  readonly runtime: HeadlessRuntime;
  readonly world: PhysicsWorld;
  readonly bodyOrder: readonly Scene3DBodyRef[];
  readonly placements: ReadonlyMap<string, View3DPlacement>;
  readonly onDidPoseFrame: Event<PhysicsWorldPoseFrame>;
  readonly onDidElectricalSnapshot: Event<Scene3DElectricalSnapshot>;
  getModel(instanceId: string): RuntimeModelClient;
  applyExternalWrench(wrench: PhysicsExternalWrench): void;
  setDebugTelemetry(enabled: boolean): void;
  setElectricalProbe(enabled: boolean): void;
  readElectricalSnapshot(): Scene3DElectricalSnapshot;
  step(): Promise<void>;
  resume(): Promise<void>;
  pause(): void;
  reset(): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * Prepares and runs a deterministic electrical + rigid-body physics co-simulation session
 * for a `.scene3d` v2 document (RFC 0032).
 */
export async function createScene3DCoSimulation(
  options: Scene3DCoSimulationOptions,
): Promise<Scene3DCoSimulation> {
  const config = resolveScene3DPhysics(options.document.physics);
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

    const engine = options.engine ?? createMujocoPhysicsEngine();
    const world = await engine.compile({
      document: options.document,
      config,
      placements,
      ...(options.simulationSeed === undefined ? {} : { simulationSeed: options.simulationSeed }),
    });

    const poseEmitter = new Emitter<PhysicsWorldPoseFrame>();
    const electricalEmitter = new Emitter<Scene3DElectricalSnapshot>();
    const throttleMs = options.poseThrottleMs ?? 8;
    const electricalThrottleMs = 80;
    let debugTelemetry = options.debugTelemetry === true;
    let electricalProbe = false;
    const faults: Scene3DElectricalFault[] = [];
    const faultKeys = new Set<string>();
    const queuedWrenches: { readonly wrench: PhysicsExternalWrench; stepsRemaining: number }[] = [];
    let simTimeMs = 0;
    let lastEmitAt = -Infinity;
    let lastElectricalEmitAt = -Infinity;
    let emittedInStep = false;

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

    let runtime: HeadlessRuntime;
    try {
      runtime = await createHeadlessRuntime({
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
            emitPose(false);
            if (electricalProbe) emitElectrical(false);
          },
          reset() {
            queuedWrenches.length = 0;
            faults.length = 0;
            faultKeys.clear();
            simTimeMs = 0;
            world.reset();
            emitPose(true);
            emitElectrical(true);
          },
          dispose() {
            queuedWrenches.length = 0;
            world.dispose();
          },
        },
      });
    } catch (cause) {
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
      world,
      bodyOrder,
      placements,
      onDidPoseFrame: poseEmitter.event,
      onDidElectricalSnapshot: electricalEmitter.event,
      getModel: (instanceId) => runtime.getModel(instanceId),
      applyExternalWrench(wrench) {
        if (wrench.durationMs === undefined) {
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
          emitElectrical(true);
        }
      },
      readElectricalSnapshot: buildElectricalSnapshot,
      async step() {
        emittedInStep = false;
        await runtime.step();
        if (!emittedInStep) emitPose(true);
        if (electricalProbe) emitElectrical(true);
      },
      resume: () => runtime.resume(),
      pause: () => runtime.pause(),
      async reset() {
        await runtime.reset();
      },
      async dispose() {
        diagSub.dispose();
        try {
          await runtime.dispose();
        } finally {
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
