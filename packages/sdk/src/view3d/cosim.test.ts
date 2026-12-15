import { createHash } from 'node:crypto';
import { toTimePs } from '@mica-js/core';
import type {
  DeviceLock,
  DeviceRegistry,
  PackageFiles,
  UnifiedDeviceManifest,
} from '@mica-js/document/fused';
import type { Scene3DDocument } from '@mica-js/document/scene-3d';
import { describe, expect, it, vi } from 'vitest';
import {
  createScene3DCoSimulation,
  type CompiledPhysicsScene,
  type PhysicsEngine,
  type PhysicsWorld,
  type Scene3DPhysicsStepEvent,
} from './index.js';

const DEVICE_ID = 'test:cosim-block';
const INSTANCE_ID = '11111111-1111-4111-8111-111111111111';

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}

function sha256(bytes: Uint8Array | string): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function createSingleDeviceRegistry(): {
  readonly registry: DeviceRegistry;
  readonly dependencies: Scene3DDocument['dependencies'];
} {
  const manifest: UnifiedDeviceManifest = {
    publisher: 'test',
    name: 'cosim-block',
    version: '1.0.0',
    engines: { mica: '^1.0.0' },
    displayName: 'Cosim Block',
    entries: { view3d: 'view3d.js' },
  };
  const files: Record<string, Uint8Array> = {
    'package.json': new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
    'view3d.js': new TextEncoder().encode(`export function create(ctx) {
      ctx.addBody({ id: 'base', kind: 'dynamic', massKg: 1, pose: { positionMm: [0, 10, 0], orientation: [0, 0, 0, 1] } });
      ctx.addBody({ id: 'top', kind: 'dynamic', massKg: 0.5, pose: { positionMm: [0, 20, 0], orientation: [0, 0, 0, 1] } });
      return {};
    }`),
  };
  const table: Record<string, { size: number; integrity: string }> = {};
  for (const [path, bytes] of Object.entries(files)) {
    table[path] = { size: bytes.length, integrity: sha256(bytes) };
  }
  const lock: DeviceLock = {
    id: DEVICE_ID,
    version: manifest.version,
    integrity: sha256(canonicalJson({ id: DEVICE_ID, version: manifest.version, files: table })),
  };
  return {
    dependencies: { [DEVICE_ID]: { version: lock.version, integrity: lock.integrity } },
    registry: {
      async open(req): Promise<PackageFiles> {
        if (req.id !== DEVICE_ID) throw new Error(`Unknown package ${req.id}`);
        return {
          lock,
          files: table,
          async read(path) {
            const bytes = files[path];
            if (bytes === undefined) throw new Error(`Unknown file ${path}`);
            return bytes.slice();
          },
        };
      },
    },
  };
}

function loadJs(source: Uint8Array): Promise<unknown> {
  return import(
    /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
  );
}

function makeStubEngine(onCompile?: (scene: CompiledPhysicsScene) => void): PhysicsEngine {
  return {
    name: 'stub',
    async compile(scene): Promise<PhysicsWorld> {
      onCompile?.(scene);
      // Intentionally omit bodyOrder and invert bodyIndex order to verify fallback sorting.
      const poses = new Float32Array([0, 20, 0, 0, 0, 0, 1, 0, 10, 0, 0, 0, 0, 1]);
      return {
        bodyCount: 2,
        bodyIndex(inst, body) {
          if (inst !== INSTANCE_ID) return undefined;
          if (body === 'top') return 0;
          if (body === 'base') return 1;
          return undefined;
        },
        setActuator() {},
        applyExternalWrench() {},
        readImu: () => ({
          accelMmS2: [0, 9806.65, 0],
          gyroRadS: [0, 0, 0],
          orientation: [0, 0, 0, 1],
        }),
        readEncoder: () => ({ position: 0, velocity: 0, effort: 0 }),
        readSampleRay: () => ({ hit: false, distanceMm: 100, normal: [0, 0, 0] }),
        readContact: () => ({ inContact: false, normalForceN: 0 }),
        step() {},
        snapshotPoses: () => ({ bodyPoses: poses.slice() }),
        reset() {},
        dispose() {},
      };
    },
  };
}

describe('SDK engine-agnostic createScene3DCoSimulation', () => {
  it('fires deterministic onDidPhysicsStep per step, falls back bodyOrder, and invokes decodeImage', async () => {
    const { registry, dependencies } = createSingleDeviceRegistry();
    const compiledScenes: CompiledPhysicsScene[] = [];
    const decodeImage = vi.fn(async () => ({
      width: 2,
      height: 2,
      format: 'rgba' as const,
      data: new Uint8Array(2 * 2 * 4).fill(255),
    }));

    const doc: Scene3DDocument = {
      version: 2,
      physics: {
        stepMs: 2,
        substeps: 1,
        ground: {
          enabled: true,
          texture: {
            assetId: '22222222-2222-4222-8222-222222222222',
            name: 'track.png',
            sizeMm: [1000, 1000],
          },
        },
      },
      dependencies,
      instances: [
        {
          id: INSTANCE_ID,
          device: DEVICE_ID,
          pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] },
        },
      ],
      mounts: [],
      connections: [],
    };

    const cosim = await createScene3DCoSimulation({
      document: doc,
      registry,
      loadModule: loadJs,
      engine: makeStubEngine((scene) => compiledScenes.push(scene)),
      poseThrottleMs: 10_000,
      resolveResource: async () => new Uint8Array([1, 2, 3, 4]),
      decodeImage,
    });

    try {
      expect(decodeImage).toHaveBeenCalledTimes(1);
      expect(decodeImage).toHaveBeenCalledWith(new Uint8Array([1, 2, 3, 4]), 'image/png');
      expect(compiledScenes[0]?.groundRaster?.width).toBe(2);
      expect(cosim.bodyOrder).toEqual([
        { instanceId: INSTANCE_ID, bodyId: 'top' },
        { instanceId: INSTANCE_ID, bodyId: 'base' },
      ]);

      const steps: Scene3DPhysicsStepEvent[] = [];
      cosim.onDidPhysicsStep((event) => steps.push(event));

      expect(cosim.stepPs).toBe(toTimePs(2, 'ms'));
      expect(cosim.stepCount).toBe(0);
      await cosim.step();
      await cosim.step();
      expect(cosim.stepCount).toBe(2);
      expect(steps).toEqual([
        { simTime: toTimePs(2, 'ms'), simTimeMs: 2, stepIndex: 1, stepSec: 0.002 },
        { simTime: toTimePs(4, 'ms'), simTimeMs: 4, stepIndex: 2, stepSec: 0.002 },
      ]);

      await cosim.reset();
      expect(cosim.stepCount).toBe(0);
      await cosim.step();
      expect(cosim.stepCount).toBe(1);
      expect(steps[2]).toEqual({
        simTime: toTimePs(2, 'ms'),
        simTimeMs: 2,
        stepIndex: 1,
        stepSec: 0.002,
      });
    } finally {
      await cosim.dispose();
    }
  });

  it('wires L2 network hooks into runtime step boundaries, reset, and dispose', async () => {
    const { registry, dependencies } = createSingleDeviceRegistry();
    const calls: string[] = [];
    const doc: Scene3DDocument = {
      version: 2,
      physics: { stepMs: 2, substeps: 1 },
      dependencies,
      instances: [
        {
          id: INSTANCE_ID,
          device: DEVICE_ID,
          pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] },
        },
      ],
      mounts: [],
      connections: [],
    };
    const cosim = await createScene3DCoSimulation({
      document: doc,
      registry,
      loadModule: loadJs,
      engine: makeStubEngine(),
      network: {
        getBridge: () => undefined,
        deliverRx: () => calls.push('rx'),
        flushTx: () => calls.push('tx'),
        reset: () => calls.push('reset'),
        dispose: () => calls.push('dispose'),
      },
    });
    await cosim.step();
    await cosim.reset();
    await cosim.dispose();
    expect(calls).toEqual(['rx', 'tx', 'reset', 'dispose']);
  });
});
