import { createHash } from 'node:crypto';
import { get as httpGet } from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  DeviceLock,
  DeviceRegistry,
  PackageFiles,
  UnifiedDeviceManifest,
} from '@mica-js/document/fused';
import type { Scene3DDocument } from '@mica-js/document/scene-3d';
import { afterEach, describe, expect, it } from 'vitest';
import { startReplayServer } from '../replay-server';
import { ms } from '../time';
import { quatFromEulerYxzDeg } from './math';
import { createMockPhysicsEngine } from './mock-physics';
import { createNodeScene3DTestbench, readReplayBundle, writeReplayBundle } from './node';
import {
  interpolateReplayPoseFrame,
  parseScene3DReplayBundle,
  type Scene3DReplayBundle,
} from './replay';
import { Scene3DTestbenchError, createScene3DTestbench } from './testbench';

const CONSOLE_ID = '11111111-1111-4111-8111-111111111111';
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function sha256(bytes: Uint8Array | string): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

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

function loadJs(source: Uint8Array): Promise<unknown> {
  return import(
    /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
  );
}

async function makeFixture(): Promise<{
  readonly document: Scene3DDocument;
  readonly registry: DeviceRegistry;
}> {
  const manifest: UnifiedDeviceManifest = {
    publisher: 'test',
    name: 'console-box',
    version: '1.0.0',
    engines: { mica: '^1.0.0' },
    displayName: 'Console Box',
    entries: { view3d: 'view3d.js' },
  };
  const files: Record<string, Uint8Array> = {
    'package.json': new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
    'view3d.js': new TextEncoder().encode(`export function create(ctx) {
      ctx.addBody({ id: 'chassis', kind: 'dynamic', massKg: 1 });
      ctx.addControl({
        kind: 'toggle',
        id: 'power',
        pose: { positionMm: [0, 5, 0], orientation: [0, 0, 0, 1] },
        radiusMm: 5,
        defaultValue: 0,
      });
      return {};
    }`),
  };

  const table: Record<string, { size: number; integrity: string }> = {};
  for (const [path, bytes] of Object.entries(files)) {
    table[path] = { size: bytes.length, integrity: sha256(bytes) };
  }
  const id = 'test:console-box';
  const lock: DeviceLock = {
    id,
    version: '1.0.0',
    integrity: sha256(canonicalJson({ id, version: '1.0.0', files: table })),
  };
  const document: Scene3DDocument = {
    version: 2,
    physics: { accuracy: 'fast', stepMs: 1, substeps: 1 },
    dependencies: { [id]: { version: lock.version, integrity: lock.integrity } },
    instances: [
      {
        id: CONSOLE_ID,
        device: id,
        name: 'Console',
        pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] },
      },
    ],
    mounts: [],
    connections: [],
  };
  const registry: DeviceRegistry = {
    async open(req): Promise<PackageFiles> {
      if (req.id !== id) throw new Error(`Unknown package ${req.id}`);
      return {
        lock,
        files: table,
        async read(path) {
          return files[path]!.slice();
        },
      };
    },
  };
  return { document, registry };
}

describe('Scene3D replay recording, auto-dump, and replay HTTP server', () => {
  it('records frames, stimuli, markers, and channels; auto-emits on invariant failure and resets cleanly', async () => {
    const { document, registry } = await makeFixture();
    const engine = createMockPhysicsEngine();
    const emitted: Scene3DReplayBundle[] = [];

    const bench = await createScene3DTestbench({
      document,
      registry,
      loadModule: loadJs,
      engine,
      view3d: true,
      aliases: { box: CONSOLE_ID },
      sample: {
        channels: {
          pitch: (s) => s.physics.body('box').eulerRad.pitch,
        },
      },
      invariants: [
        {
          name: 'upright',
          check: (s) => Math.abs(s.physics.body('box').eulerRad.pitch) < 0.3,
        },
      ],
      replay: {
        mode: 'on-failure',
        onEmit: (bundle) => {
          emitted.push(bundle);
        },
      },
    });

    try {
      await bench.advanceFor(ms(4));
      bench.view3d('box').control('power').toggle();
      bench.physics.body('box').applyWrench({ forceN: [0, 0, 2], durationMs: 4 });
      await bench.advanceFor(ms(2));

      // Trigger invariant failure at step 4 (8 ms)
      engine.world!.setBodyPose(CONSOLE_ID, 'chassis', {
        positionMm: [1, 2, 3],
        orientation: quatFromEulerYxzDeg(30, 0, 0),
      });
      let caught: unknown;
      try {
        await bench.advanceFor(ms(4));
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Scene3DTestbenchError);
      expect((caught as Scene3DTestbenchError).code).toBe('testing/invariant-failed');

      expect(emitted).toHaveLength(1);
      const bundle = parseScene3DReplayBundle(emitted[0]);
      expect(bundle.meta.outcome).toBe('failed');
      expect(bundle.meta.stepMs).toBe(2);
      expect(bundle.meta.durationMs).toBe(8);
      expect(bundle.meta.failureMessage).toContain('Invariant "upright" failed');
      expect(bundle.frames.map((f) => f.simTimeMs)).toEqual([0, 2, 4, 6, 8]);
      expect(bundle.recipe.stimuli).toEqual([
        { timeMs: 4, kind: 'control', instanceId: CONSOLE_ID, controlId: 'power', value: 1 },
        {
          timeMs: 4,
          kind: 'wrench',
          instanceId: CONSOLE_ID,
          bodyId: 'chassis',
          forceN: [0, 0, 2],
          durationMs: 4,
        },
      ]);
      expect(bundle.markers).toEqual([
        { timeMs: 4, kind: 'event', label: 'box.power=1' },
        { timeMs: 4, kind: 'wrench', label: 'box.chassis' },
        { timeMs: 8, kind: 'invariant', label: 'upright' },
      ]);
      expect(bundle.channels?.pitch).toHaveLength(5);

      const frameAtMid = interpolateReplayPoseFrame(bundle, 7);
      expect(frameAtMid.simTimeMs).toBe(7);

      // Reset clears recorded frames, stimuli, and markers cleanly
      await bench.reset();
      const emptyAfterReset = bench.exportReplay({ outcome: 'passed' });
      expect(emptyAfterReset.frames.map((f) => f.simTimeMs)).toEqual([0]);
      expect(emptyAfterReset.recipe.stimuli).toEqual([]);
      expect(emptyAfterReset.markers).toBeUndefined();
    } finally {
      await bench.dispose();
    }
  });

  it('skips NaN frame when recording physics/diverged crash and clears/emits cleanly on always mode', async () => {
    const { document, registry } = await makeFixture();
    const engine = createMockPhysicsEngine();
    const root = await mkdtemp(join(tmpdir(), 'mica-node-replay-'));
    tempDirs.push(root);
    const failPath = join(root, 'nested', 'crash.replay.json');

    const failBench = await createNodeScene3DTestbench({
      document,
      registry,
      loadModule: loadJs,
      engine,
      aliases: { box: CONSOLE_ID },
      replayPath: failPath,
    });
    try {
      await failBench.advanceFor(ms(4));
      engine.world!.setBodyPose(CONSOLE_ID, 'chassis', {
        positionMm: [Number.NaN, 0, 0],
        orientation: [0, 0, 0, 1],
      });
      engine.world!.triggerDivergence('nan pose');
      await expect(failBench.advanceFor(ms(2))).rejects.toMatchObject({ code: 'physics/diverged' });
    } finally {
      await failBench.dispose();
    }

    const loaded = await readReplayBundle(failPath);
    expect(loaded.meta.outcome).toBe('failed');
    expect(loaded.frames.every((f) => f.bodyPoses.every((n) => Number.isFinite(n)))).toBe(true);
    expect(
      loaded.markers?.some((m) => m.kind === 'fault' && m.label.includes('physics/diverged')),
    ).toBe(true);

    // always mode writes passed replay to replayDir on dispose()
    const outDir = join(root, 'always-dir');
    const okBench = await createNodeScene3DTestbench({
      document,
      registry,
      loadModule: loadJs,
      engine: createMockPhysicsEngine(),
      replay: 'always',
      replayDir: outDir,
    });
    await okBench.advanceFor(ms(4));
    await okBench.dispose();

    const files = await readdir(outDir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/-passed\.replay\.json$/);
    const passed = await readReplayBundle(join(outDir, files[0]!));
    expect(passed.meta.outcome).toBe('passed');
    expect(passed.meta.durationMs).toBe(4);
  });

  it('serves replay bundle and package files over HTTP and blocks path traversal', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mica-replay-server-'));
    tempDirs.push(root);
    const pkgDir = join(root, 'pkg');
    const fs = await import('node:fs/promises');
    await fs.mkdir(pkgDir, { recursive: true });

    const manifest: UnifiedDeviceManifest = {
      publisher: 'test',
      name: 'srv-box',
      version: '1.0.0',
      engines: { mica: '^1.0.0' },
      displayName: 'Server Box',
      entries: { view3d: 'view3d.js' },
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2));
    const viewBytes = Buffer.from(
      `export function create(ctx) { ctx.addBody({ id: 'base', kind: 'fixed' }); return {}; }`,
    );
    await fs.writeFile(join(pkgDir, 'package.json'), manifestBytes);
    await fs.writeFile(join(pkgDir, 'view3d.js'), viewBytes);
    const table = {
      'package.json': { size: manifestBytes.length, integrity: sha256(manifestBytes) },
      'view3d.js': { size: viewBytes.length, integrity: sha256(viewBytes) },
    };
    const id = 'test:srv-box';
    const integrity = sha256(canonicalJson({ id, version: '1.0.0', files: table }));
    await fs.writeFile(
      join(pkgDir, 'release.json'),
      JSON.stringify({ id, version: '1.0.0', files: table }),
    );

    const bundle: Scene3DReplayBundle = {
      version: 1,
      meta: { createdAt: '2026-12-10T00:00:00.000Z', stepMs: 2, durationMs: 2, outcome: 'passed' },
      recipe: {
        document: {
          version: 2,
          dependencies: { [id]: { version: '1.0.0', integrity } },
          instances: [
            {
              id: CONSOLE_ID,
              device: id,
              pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] },
            },
          ],
          mounts: [],
          connections: [],
        },
        seed: 0,
        stimuli: [],
      },
      bodyOrder: [{ instanceId: CONSOLE_ID, bodyId: 'base' }],
      frames: [{ simTimeMs: 0, bodyPoses: [0, 0, 0, 0, 0, 0, 1] }],
    };

    const replayFile = await writeReplayBundle(join(root, 'demo.replay.json'), bundle);
    const server = await startReplayServer({
      replayFile,
      host: '127.0.0.1',
      port: 0,
      devices: { [id]: pkgDir },
    });

    try {
      const htmlRes = await fetch(server.url);
      expect(htmlRes.status).toBe(200);
      expect(await htmlRes.text()).toContain('/@mitest-replay/main.ts');

      const jsonRes = await fetch(`${server.url}__mitest/replay.json`);
      expect(jsonRes.status).toBe(200);
      expect(parseScene3DReplayBundle(await jsonRes.json()).meta.durationMs).toBe(2);

      const encodedId = encodeURIComponent(id);
      const manifestRes = await fetch(`${server.url}__mitest/packages/${encodedId}/manifest.json`);
      expect(manifestRes.status).toBe(200);
      const meta = (await manifestRes.json()) as { lock: DeviceLock };
      expect(meta.lock.integrity).toBe(integrity);

      const jsRes = await fetch(`${server.url}__mitest/packages/${encodedId}/files/view3d.js`);
      expect(jsRes.status).toBe(200);
      expect(await jsRes.text()).toContain('addBody');

      const encodedTraversalRes = await fetch(
        `${server.url}__mitest/packages/${encodedId}/files/..%2Fdemo.replay.json`,
      );
      expect(encodedTraversalRes.status).toBe(403);

      const rawTraversalStatus = await new Promise<number>((resolve, reject) => {
        const req = httpGet(
          {
            host: server.host,
            port: server.port,
            path: `/__mitest/packages/${encodedId}/files/../demo.replay.json`,
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
      });
      expect(rawTraversalStatus).toBe(403);

      const missingRes = await fetch(
        `${server.url}__mitest/packages/${encodedId}/files/missing.txt`,
      );
      expect(missingRes.status).toBe(404);
    } finally {
      await server.close();
    }
  }, 30_000);
});
