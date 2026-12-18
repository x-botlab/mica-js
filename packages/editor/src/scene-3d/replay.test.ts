import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  DeviceLock,
  DeviceRegistry,
  PackageFiles,
  UnifiedDeviceManifest,
} from '@mica-js/document/fused';
import type { Scene3DDocument } from '@mica-js/document/scene-3d';
import type {
  PhysicsSensorDebugSnapshot,
  PhysicsWorldPoseFrame,
  Scene3DElectricalSnapshot,
  Scene3DReplayBundle,
  View3DModule,
} from '@mica-js/sdk/view3d';
import { PHYSICS_BODY_FLAG_DISCONTINUOUS, PHYSICS_BODY_FLAG_VISIBLE } from '@mica-js/sdk/view3d';
import { afterEach, describe, expect, it, vi } from 'vitest';

const renderedNodes = vi.hoisted(() => ({ unmountCount: 0, renderCount: 0 }));

vi.mock('react-dom/client', () => ({
  createRoot: () => ({
    render() {
      renderedNodes.renderCount += 1;
    },
    unmount() {
      renderedNodes.unmountCount += 1;
    },
  }),
}));

import { createScene3DReplayRun } from './replay';
import { Scene3DReplayTimeline } from './replay-timeline';
import { createScene3DWorkbench } from './workbench';

const CHASSIS_ID = '11111111-1111-4111-8111-111111111111';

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

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return `sha256:${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function makeSampleBundle(document?: Scene3DDocument): Scene3DReplayBundle {
  const doc: Scene3DDocument = document ?? {
    version: 2,
    dependencies: {
      'demo:chassis': { version: '1.0.0', integrity: `sha256:${'0'.repeat(64)}` },
    },
    instances: [
      {
        id: CHASSIS_ID,
        device: 'demo:chassis',
        pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] },
      },
    ],
    mounts: [],
    connections: [],
  };
  return {
    version: 1,
    meta: {
      createdAt: '2026-12-10T08:00:00.000Z',
      stepMs: 2,
      durationMs: 100,
      outcome: 'failed',
      failureMessage: 'Invariant "upright" failed at t = 100.0 ms',
    },
    recipe: {
      document: doc,
      seed: 7,
      stimuli: [
        { timeMs: 20, kind: 'wrench', instanceId: CHASSIS_ID, bodyId: 'deck', forceN: [0, 0, 1] },
      ],
    },
    bodyOrder: [{ instanceId: CHASSIS_ID, bodyId: 'deck' }],
    frames: [
      {
        simTimeMs: 0,
        bodyPoses: [0, 10, 0, 0, 0, 0, 1],
        bodyComs: [0, 10, 0],
        contactForces: [0, 0, 0, 0, 1, 0, 2.5],
      },
      {
        simTimeMs: 100,
        bodyPoses: [100, 10, 50, 0, 0, 0, 1],
        bodyComs: [100, 10, 50],
        contactForces: [100, 0, 50, 0, 1, 0, 3.5],
      },
    ],
    electricalSnapshots: [
      {
        simTimeMs: 0,
        pins: [{ instanceId: CHASSIS_ID, pin: 'OUT', voltage: 0, level: 'low', status: 'valid' }],
        faults: [],
      },
      {
        simTimeMs: 50,
        pins: [
          { instanceId: CHASSIS_ID, pin: 'OUT', voltage: 3.3, level: 'high', status: 'valid' },
        ],
        faults: [{ code: 'short', message: 'overcurrent', instanceId: CHASSIS_ID }],
      },
    ],
    sensorDebugSnapshots: [
      {
        simTimeMs: 0,
        rayArrays: [
          {
            instanceId: CHASSIS_ID,
            rayArrayId: 'lidar',
            originMm: [0, 10, 0],
            endpointsMm: [0, 10, 100],
            hits: [1],
          },
        ],
      },
    ],
    markers: [
      { timeMs: 20, kind: 'wrench', label: 'chassis.deck' },
      { timeMs: 100, kind: 'invariant', label: 'upright' },
    ],
  };
}

describe('Scene3D replay run adapter, timeline UI, and workbench integration', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('scrubs poses with SLERP, emits electrical/sensor snapshots, steps, and auto-pauses at durationMs', () => {
    vi.useFakeTimers();
    let fakeNow = 0;
    const bundle = makeSampleBundle();
    const run = createScene3DReplayRun(bundle, {
      autoPlay: false,
      tickIntervalMs: 10,
      now: () => fakeNow,
    });

    const poses: PhysicsWorldPoseFrame[] = [];
    const electrical: Scene3DElectricalSnapshot[] = [];
    const sensorDebug: PhysicsSensorDebugSnapshot[] = [];
    const pausedChanges: boolean[] = [];

    run.onDidPoseFrame?.((frame) => poses.push(frame));
    run.onDidElectricalSnapshot?.((snap) => electrical.push(snap));
    run.onDidSensorDebugSnapshot?.((snap) => sensorDebug.push(snap));
    run.onDidChangePaused?.((p) => pausedChanges.push(p));

    try {
      expect(run.durationMs).toBe(100);
      expect(run.markers).toHaveLength(2);
      expect(run.replayMeta).toEqual({
        outcome: 'failed',
        failureMessage: 'Invariant "upright" failed at t = 100.0 ms',
      });
      expect(run.paused).toBe(true);

      // Seek to 50 ms
      void run.seek?.(50);
      expect(poses.at(-1)?.simTimeMs).toBe(50);
      expect(poses.at(-1)?.bodyPoses[0]).toBeCloseTo(50, 5);
      expect(poses.at(-1)?.bodyPoses[2]).toBeCloseTo(25, 5);
      expect(electrical.at(-1)?.pins[0]?.voltage).toBe(3.3);
      expect(sensorDebug.at(-1)?.rayArrays?.[0]?.endpointsMm).toBeInstanceOf(Float32Array);

      // Toggle telemetry off re-emits without bodyComs/contactForces
      run.setDebugTelemetry?.(false);
      expect(poses.at(-1)?.bodyComs).toBeUndefined();
      run.setDebugTelemetry?.(true);

      // Step forward (+2 ms) and backward (-2 ms)
      void run.step?.(1);
      expect(poses.at(-1)?.simTimeMs).toBe(52);
      void run.step?.(-2);
      expect(poses.at(-1)?.simTimeMs).toBe(48);

      // Play at 2x speed and reach end -> auto-pauses and fires onDidChangePaused(true)
      run.setTimeScale?.(2);
      void run.resume?.();
      expect(run.paused).toBe(false);

      fakeNow = 30;
      vi.advanceTimersByTime(30);
      expect(poses.at(-1)?.simTimeMs).toBe(100);
      expect(run.paused).toBe(true);
      expect(pausedChanges).toContain(false);
      expect(pausedChanges.at(-1)).toBe(true);

      // Reset rewinds cleanly to 0
      void run.reset?.();
      expect(poses.at(-1)?.simTimeMs).toBe(0);
    } finally {
      void run.dispose();
    }
  });

  it('renders timeline scrubber, readout, failure alert, and clickable markers in Scene3DReplayTimeline', () => {
    const html = renderToStaticMarkup(
      createElement(Scene3DReplayTimeline, {
        durationMs: 100,
        currentTimeMs: 12.5,
        paused: true,
        busy: false,
        markers: [
          { timeMs: 20, kind: 'wrench', label: 'push' },
          { timeMs: 100, kind: 'invariant', label: 'upright' },
        ],
        replayMeta: { outcome: 'failed', failureMessage: 'Invariant upright failed' },
        onPause: vi.fn(),
        onResume: vi.fn(),
        onStep: vi.fn(),
        onSeek: vi.fn(),
      }),
    );

    expect(html).toContain('aria-label="回放时间轴"');
    expect(html).toContain('12.5 / 100.0 ms');
    expect(html).toContain('FAIL');
    expect(html).toContain('Invariant upright failed');
    expect(html).toContain('施力 20ms · push');
    expect(html).toContain('断言 100ms · upright');
  });

  it('mounts replay run into read-only Scene3DWorkbench, seeks initial frame 0, and controls playback', async () => {
    const manifest: UnifiedDeviceManifest = {
      publisher: 'demo',
      name: 'chassis',
      version: '1.0.0',
      engines: { mica: '^1.0.0' },
      displayName: 'Chassis',
      entries: { view3d: 'view3d.js' },
    };
    const files: Record<string, Uint8Array> = {
      'package.json': new TextEncoder().encode(JSON.stringify(manifest)),
      'view3d.js': new TextEncoder().encode(
        `export function create(ctx) { ctx.addBody({ id: 'deck', kind: 'dynamic', massKg: 1 }); return {}; }`,
      ),
    };
    const table = Object.fromEntries(
      await Promise.all(
        Object.entries(files).map(async ([p, bytes]) => [
          p,
          { size: bytes.length, integrity: await sha256(new TextDecoder().decode(bytes)) },
        ]),
      ),
    );
    const lock: DeviceLock = {
      id: 'demo:chassis',
      version: '1.0.0',
      integrity: await sha256(
        canonicalJson({ id: 'demo:chassis', version: '1.0.0', files: table }),
      ),
    };
    const registry: DeviceRegistry = {
      async open(req): Promise<PackageFiles> {
        expect(req.id).toBe('demo:chassis');
        return {
          lock,
          files: table,
          async read(path) {
            return Uint8Array.from(files[path]!);
          },
        };
      },
    };
    const doc: Scene3DDocument = {
      version: 2,
      dependencies: { 'demo:chassis': { version: lock.version, integrity: lock.integrity } },
      instances: [
        {
          id: CHASSIS_ID,
          device: 'demo:chassis',
          pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] },
        },
      ],
      mounts: [],
      connections: [],
    };
    const bundle = makeSampleBundle(doc);
    let activeReplayRun: ReturnType<typeof createScene3DReplayRun> | undefined;

    const host = {
      append() {},
      ownerDocument: {
        createElement() {
          return { className: '', style: {}, append() {}, remove() {} };
        },
        addEventListener() {},
      },
    } as unknown as HTMLElement;

    const workbench = await createScene3DWorkbench(host, {
      document: doc,
      registry,
      readOnly: true,
      loadModule: async (src) =>
        import(
          `data:text/javascript;base64,${Buffer.from(src).toString('base64')}`
        ) as Promise<View3DModule>,
      startRun: async () => {
        activeReplayRun = createScene3DReplayRun(bundle, { autoPlay: false, tickIntervalMs: 10 });
        return activeReplayRun;
      },
    });

    try {
      await workbench.executeCommand('simulation.start');
      expect(workbench.getState().mode).toBe('run');
      expect(workbench.getState().paused).toBe(true);
      expect(activeReplayRun?.durationMs).toBe(100);

      await workbench.executeCommand('simulation.seek', { timeMs: 50 });
      await workbench.executeCommand('simulation.step', { steps: 1 });
      await workbench.executeCommand('simulation.resume');
      expect(workbench.getState().paused).toBe(false);
      await workbench.executeCommand('simulation.pause');
      expect(workbench.getState().paused).toBe(true);
      await workbench.executeCommand('simulation.stop');
      expect(workbench.getState().mode).toBe('edit');
    } finally {
      workbench.dispose();
    }
  });

  it('preserves bodyFlags across replay emission even when debugTelemetry is disabled', () => {
    const bundle: Scene3DReplayBundle = {
      ...makeSampleBundle(),
      frames: [
        {
          simTimeMs: 0,
          bodyPoses: [0, 10, 0, 0, 0, 0, 1],
          bodyFlags: [0],
          bodyComs: [0, 10, 0],
        },
        {
          simTimeMs: 100,
          bodyPoses: [100, 10, 50, 0, 0, 0, 1],
          bodyFlags: [PHYSICS_BODY_FLAG_VISIBLE | PHYSICS_BODY_FLAG_DISCONTINUOUS],
          bodyComs: [100, 10, 50],
        },
      ],
    };
    const run = createScene3DReplayRun(bundle, { autoPlay: false, tickIntervalMs: 10 });
    const frames: PhysicsWorldPoseFrame[] = [];
    run.onDidPoseFrame?.((f) => frames.push(f));
    try {
      run.setDebugTelemetry?.(false);
      void run.seek?.(0);
      expect(frames.at(-1)?.bodyComs).toBeUndefined();
      expect(frames.at(-1)?.bodyFlags).toEqual(new Uint8Array([0]));

      void run.seek?.(50);
      expect(frames.at(-1)?.bodyPoses[0]).toBeCloseTo(100, 5);
      expect(frames.at(-1)?.bodyFlags).toEqual(new Uint8Array([PHYSICS_BODY_FLAG_VISIBLE]));

      void run.seek?.(100);
      expect(frames.at(-1)?.bodyFlags).toEqual(
        new Uint8Array([PHYSICS_BODY_FLAG_VISIBLE | PHYSICS_BODY_FLAG_DISCONTINUOUS]),
      );
    } finally {
      void run.dispose();
    }
  });
});
