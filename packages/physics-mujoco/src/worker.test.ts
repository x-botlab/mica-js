import { createHash } from 'node:crypto';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileDDL } from '@mica-js/sdk/ddl';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DeviceRegistry, PackageFiles } from '@mica-js/document/fused';
import type { Scene3DDocument } from '@mica-js/document/scene-3d';
import { buildDevice } from '@mica-js/sdk/device-build';
import { readDirectoryPackage } from '@mica-js/sdk/fused/node';
import {
  createHeadlessView3DRenderScene,
  createView3DSession,
  type PhysicsWorldPoseFrame,
  type View3DPlacement,
} from '@mica-js/sdk/view3d';
import { attachScene3DCosimWorker, createScene3DCosimWorkerClient } from './worker.js';

const IDENTITY = [0, 0, 0, 1] as const;

const CHASSIS_ID = '11111111-1111-4111-8111-111111111111';
const BATTERY_ID = '22222222-2222-4222-8222-222222222222';
const MCU_ID = '33333333-3333-4333-8333-333333333333';
const IMU_ID = '44444444-4444-4444-8444-444444444444';

function uuid(n: number): string {
  return `bbbbbbbb-bbbb-4bbb-8bbb-${n.toString(16).padStart(12, '0')}`;
}

function pitchFromQuat(qx: number, qy: number, qz: number, qw: number): number {
  return Math.atan2(2 * (qw * qx - qy * qz), 1 - 2 * (qx * qx + qz * qz));
}

describe('Scene3D RPC worker co-simulation', () => {
  let tempRoot = '';
  const packages = new Map<string, PackageFiles>();
  let placements = new Map<string, View3DPlacement>();

  const loadModule = (source: Uint8Array): Promise<unknown> =>
    import(
      /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
    );

  const registry: DeviceRegistry = {
    async open(lock) {
      const entry = packages.get(lock.id);
      if (entry === undefined || entry.lock.integrity !== lock.integrity) {
        throw new Error(`Missing built package ${lock.id}@${lock.integrity}`);
      }
      return entry;
    },
  };

  function makeDocument(): Scene3DDocument {
    const deps: Record<string, { version: string; integrity: string }> = {};
    for (const [id, pkg] of packages) {
      deps[id] = { version: pkg.lock.version, integrity: pkg.lock.integrity };
    }
    return {
      version: 2,
      physics: {
        gravityMmS2: [0, -9806.65, 0],
        stepMs: 1,
        substeps: 2,
        ground: { enabled: true, yMm: 0, friction: [0.9, 0.005, 0.0002], restitution: 0 },
      },
      dependencies: deps,
      instances: [
        {
          id: CHASSIS_ID,
          device: 'demo:balance-chassis',
          pose: { positionMm: [0, 34, 0], orientation: IDENTITY },
        },
        { id: BATTERY_ID, device: 'demo:lipo-3s' },
        { id: MCU_ID, device: 'demo:stm32f103' },
        { id: IMU_ID, device: 'demo:mpu6050' },
      ],
      mounts: [
        {
          child: BATTERY_ID,
          parent: { instance: CHASSIS_ID, body: 'frame' },
          localPose: { positionMm: [0, 16.5, -4], orientation: IDENTITY },
        },
        {
          child: MCU_ID,
          parent: { instance: CHASSIS_ID, body: 'frame' },
          localPose: { positionMm: [-16, 65.5, 0], orientation: IDENTITY },
        },
        {
          child: IMU_ID,
          parent: { instance: CHASSIS_ID, body: 'frame' },
          localPose: { positionMm: [28, 65.5, 0], orientation: IDENTITY },
        },
      ],
      connections: [
        {
          id: uuid(1),
          from: { instance: BATTERY_ID, connector: 'power-header', contact: 'VBAT' },
          to: { instance: CHASSIS_ID, connector: 'driver-header', contact: 'VBAT' },
        },
        {
          id: uuid(2),
          from: { instance: BATTERY_ID, connector: 'power-header', contact: 'GND' },
          to: { instance: CHASSIS_ID, connector: 'driver-header', contact: 'GND-BAT' },
        },
        {
          id: uuid(3),
          from: { instance: CHASSIS_ID, connector: 'driver-header', contact: 'V5V' },
          to: { instance: MCU_ID, connector: 'H3', contact: '5V' },
        },
        {
          id: uuid(4),
          from: { instance: CHASSIS_ID, connector: 'driver-header', contact: 'GND-5V' },
          to: { instance: MCU_ID, connector: 'H3', contact: 'H3-GND' },
        },
        {
          id: uuid(5),
          from: { instance: MCU_ID, connector: 'H3', contact: 'H3-3V3' },
          to: { instance: IMU_ID, connector: 'header', contact: 'VCC' },
        },
        {
          id: uuid(6),
          from: { instance: MCU_ID, connector: 'H1', contact: 'SWD-GND' },
          to: { instance: IMU_ID, connector: 'header', contact: 'GND' },
        },
        {
          id: uuid(7),
          from: { instance: IMU_ID, connector: 'header', contact: 'SCL' },
          to: { instance: MCU_ID, connector: 'H3', contact: 'PB6' },
        },
        {
          id: uuid(8),
          from: { instance: IMU_ID, connector: 'header', contact: 'SDA' },
          to: { instance: MCU_ID, connector: 'H3', contact: 'PB7' },
        },
        {
          id: uuid(9),
          from: { instance: CHASSIS_ID, connector: 'driver-header', contact: 'ENC_L_A' },
          to: { instance: MCU_ID, connector: 'H2', contact: 'PA0' },
        },
        {
          id: uuid(10),
          from: { instance: CHASSIS_ID, connector: 'driver-header', contact: 'ENC_L_B' },
          to: { instance: MCU_ID, connector: 'H2', contact: 'PA1' },
        },
        {
          id: uuid(11),
          from: { instance: CHASSIS_ID, connector: 'driver-header', contact: 'ENC_R_A' },
          to: { instance: MCU_ID, connector: 'H2', contact: 'PA2' },
        },
        {
          id: uuid(12),
          from: { instance: CHASSIS_ID, connector: 'driver-header', contact: 'ENC_R_B' },
          to: { instance: MCU_ID, connector: 'H2', contact: 'PA3' },
        },
        {
          id: uuid(13),
          from: { instance: MCU_ID, connector: 'H2', contact: 'PA6' },
          to: { instance: CHASSIS_ID, connector: 'driver-header', contact: 'M_L' },
        },
        {
          id: uuid(14),
          from: { instance: MCU_ID, connector: 'H2', contact: 'PA7' },
          to: { instance: CHASSIS_ID, connector: 'driver-header', contact: 'M_R' },
        },
      ],
    };
  }

  beforeAll(async () => {
    const examplesDir = fileURLToPath(new URL('../../../docs/examples/view3d/', import.meta.url));
    tempRoot = await mkdtemp(join(tmpdir(), 'mica-balance-worker-'));
    for (const dir of ['balance-chassis', 'lipo-3s', 'mpu6050', 'stm32f103']) {
      const work = join(tempRoot, dir);
      const outDir = join(work, 'dist');
      await cp(join(examplesDir, dir), work, { recursive: true });
      await buildDevice({ root: work, manifest: 'package.json', model: 'src/model.ddl', outDir });
      const pkg = await readDirectoryPackage(outDir);
      packages.set(pkg.lock.id, pkg);
    }
    const session = await createView3DSession({
      document: makeDocument(),
      registry,
      loadModule,
      createRenderScene: createHeadlessView3DRenderScene,
    });
    placements = new Map(session.placements);
    session.dispose();
  });

  afterAll(async () => {
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
  });

  it('streams transferred pose frames, debug COM/contact forces, and remote wrenches over MessagePort', async () => {
    const channel = new MessageChannel();
    const detachWorker = attachScene3DCosimWorker(channel.port2, { loadModule });
    const client = await createScene3DCosimWorkerClient(channel.port1, {
      document: makeDocument(),
      placements,
      registry,
      simulationSeed: 42,
      poseThrottleMs: 0,
      debugTelemetry: true,
    });

    const frames: PhysicsWorldPoseFrame[] = [];
    const ledEvents: number[] = [];
    const faults: string[] = [];
    const subPose = client.onDidPoseFrame((frame) => frames.push(frame));
    const subFault = client.onDidFault((fault) => faults.push(fault.message));
    const mcu = client.getModel(MCU_ID);
    expect(mcu).toBeDefined();
    const subLed = mcu?.events['onDidLed']?.(({ value }) => {
      if (typeof value === 'number') ledEvents.push(value);
    });

    try {
      expect(client.initialFrame.simTimeMs).toBe(0);
      expect(client.initialFrame.bodyComs).toBeDefined();
      expect(client.initialFrame.bodyComs!.length).toBe(client.bodyOrder.length * 3);

      client.applyExternalWrench({
        instanceId: CHASSIS_ID,
        bodyId: 'frame',
        forceN: [0, 0, 1.2],
        torqueNm: [0.07, 0, 0],
        durationMs: 30,
      });

      for (let i = 0; i < 60; i += 1) {
        await client.step();
      }

      expect(faults).toEqual([]);
      expect(frames.length).toBeGreaterThanOrEqual(60);
      const last = frames[frames.length - 1]!;
      expect(last.simTimeMs).toBeGreaterThan(0);
      expect(last.bodyComs).toBeDefined();
      expect(last.contactForces).toBeDefined();
      expect(last.contactForces!.length).toBeGreaterThanOrEqual(7);
      // Upward ground reaction normal on wheels (+Y)
      let maxNy = -Infinity;
      for (let i = 0; i < last.contactForces!.length; i += 7) {
        maxNy = Math.max(maxNy, last.contactForces![i + 4]!);
      }
      expect(maxNy).toBeGreaterThan(0.5);

      const led = await mcu!.methods['getLedState']?.(null);
      expect(led).toBe(3);
      expect(ledEvents).toContain(3);

      const frameIdx = client.bodyOrder.findIndex(
        (b) => b.instanceId === CHASSIS_ID && b.bodyId === 'frame',
      );
      expect(frameIdx).toBeGreaterThanOrEqual(0);
      const o = frameIdx * 7;
      const pitch = pitchFromQuat(
        last.bodyPoses[o + 3]!,
        last.bodyPoses[o + 4]!,
        last.bodyPoses[o + 5]!,
        last.bodyPoses[o + 6]!,
      );
      expect(Math.abs(pitch)).toBeLessThan(0.35);

      const countBeforeReset = frames.length;
      await client.reset();
      expect(frames.length).toBeGreaterThan(countBeforeReset);
      expect(frames[countBeforeReset]!.simTimeMs).toBe(0);
      for (let i = 0; i < 5; i += 1) {
        await client.step();
      }
      expect(faults).toEqual([]);
      expect(frames[frames.length - 1]!.simTimeMs).toBeGreaterThan(0);
      expect(await mcu!.methods['getLedState']?.(null)).toBe(3);
    } finally {
      subPose.dispose();
      subFault.dispose();
      subLed?.dispose();
      await client.dispose();
      detachWorker();
      channel.port1.close();
      channel.port2.close();
    }
  });

  it('preserves optical surface raster bitmaps over worker RPC and reports sampleRay reflectance', async () => {
    const lineSensorIr = await compileDDL(`
device LineSensor() {
  pin out;
  output channel reflect: number(capacity: 4);
}
`);
    const trackIr = await compileDDL(`
device LineTrack() {
  pin pad;
}
`);
    const defs = {
      'test:line-track': {
        manifest: {
          publisher: 'test',
          name: 'line-track',
          version: '1.0.0',
          engines: { mica: '^1.0.0' },
          displayName: 'Line Track',
          pins: { pad: {} },
          entries: { view3d: 'view3d.js' },
          model: { entry: 'model.js' },
        },
        files: {
          'view3d.js': `export function create(ctx) {
            ctx.addBody({ id: 'plate', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] } });
            ctx.addCollider({
              id: 'surfaceCol',
              body: 'plate',
              shape: { type: 'box', halfExtentsMm: [100, 5, 50] },
              surface: {
                map: { width: 4, height: 1, format: 'gray', data: new Uint8Array([255, 0, 0, 255]) },
              },
            });
            return {};
          }`,
          'model.js': `export const model = ${JSON.stringify(trackIr)};
            export function create() { return { methods: {}, sync() {}, dispose() {} }; }`,
        },
      },
      'test:line-sensor': {
        manifest: {
          publisher: 'test',
          name: 'line-sensor',
          version: '1.0.0',
          engines: { mica: '^1.0.0' },
          displayName: 'Line Sensor',
          pins: { out: {} },
          entries: { view3d: 'view3d.js' },
          model: {
            entry: 'model.js',
            methods: {
              getReadings: {
                params: { type: 'null' },
                returns: {
                  type: 'object',
                  properties: { leftR: { type: 'number' }, midR: { type: 'number' } },
                },
              },
            },
          },
        },
        files: {
          'view3d.js': `export function create(ctx) {
            const down = [Math.SQRT1_2, 0, 0, Math.SQRT1_2];
            ctx.addBody({ id: 'body', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] } });
            ctx.addSampleRay({ id: 'left', body: 'body', pose: { positionMm: [-75, 0, 0], orientation: down }, lengthMm: 80 });
            ctx.addSampleRay({ id: 'mid', body: 'body', pose: { positionMm: [-25, 0, 0], orientation: down }, lengthMm: 80 });
            return {};
          }`,
          'model.js': `export const model = ${JSON.stringify(lineSensorIr)};
            export function create(ctx) {
              let leftR = -1;
              let midR = -1;
              return {
                methods: { getReadings: () => ({ leftR, midR }) },
                sync() {},
                syncPhysics() {
                  leftR = ctx.physics?.readSampleRay('left').reflectance ?? -1;
                  midR = ctx.physics?.readSampleRay('mid').reflectance ?? -1;
                },
                dispose() {},
              };
            }`,
        },
      },
    };
    const canonicalJson = (value: unknown): string => {
      if (value === null || typeof value !== 'object') return JSON.stringify(value);
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
      const record = value as Record<string, unknown>;
      return `{${Object.keys(record)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
        .join(',')}}`;
    };
    const inlinePkgs = new Map<string, PackageFiles>();
    const dependencies: Record<string, { version: string; integrity: string }> = {};
    for (const [id, entry] of Object.entries(defs)) {
      const rawFiles: Record<string, Uint8Array> = {
        'package.json': new TextEncoder().encode(JSON.stringify(entry.manifest)),
      };
      for (const [k, v] of Object.entries(entry.files)) rawFiles[k] = new TextEncoder().encode(v);
      const files: Record<string, { size: number; integrity: string }> = {};
      for (const [k, v] of Object.entries(rawFiles)) {
        files[k] = {
          size: v.length,
          integrity: `sha256:${createHash('sha256').update(v).digest('hex')}`,
        };
      }
      const lock = {
        id,
        version: entry.manifest.version,
        integrity: `sha256:${createHash('sha256')
          .update(canonicalJson({ id, version: entry.manifest.version, files }))
          .digest('hex')}`,
      };
      dependencies[id] = { version: lock.version, integrity: lock.integrity };
      inlinePkgs.set(id, {
        lock,
        files,
        read: async (path) => rawFiles[path]!.slice(),
      });
    }
    const inlineRegistry: DeviceRegistry = {
      async open(lock) {
        return inlinePkgs.get(lock.id)!;
      },
    };
    const trackId = '11111111-1111-4111-8111-111111111112';
    const sensorId = '22222222-2222-4222-8222-222222222223';
    const doc: Scene3DDocument = {
      version: 2,
      dependencies,
      instances: [
        {
          id: trackId,
          device: 'test:line-track',
          pose: { positionMm: [0, 5, 0], orientation: IDENTITY },
        },
        {
          id: sensorId,
          device: 'test:line-sensor',
          pose: { positionMm: [0, 30, 0], orientation: IDENTITY },
        },
      ],
      mounts: [],
      connections: [],
    };
    const session = await createView3DSession({
      document: doc,
      registry: inlineRegistry,
      loadModule,
      createRenderScene: createHeadlessView3DRenderScene,
    });
    const inlinePlacements = new Map(session.placements);
    session.dispose();

    const channel = new MessageChannel();
    const detach = attachScene3DCosimWorker(channel.port2, { loadModule });
    const client = await createScene3DCosimWorkerClient(channel.port1, {
      document: doc,
      placements: inlinePlacements,
      registry: inlineRegistry,
    });
    try {
      await client.step();
      const readings = (await client.getModel(sensorId)!.methods['getReadings']!(null)) as {
        leftR: number;
        midR: number;
      };
      expect(readings.leftR).toBeCloseTo(1, 5);
      expect(readings.midR).toBeCloseTo(0, 5);
    } finally {
      await client.dispose();
      detach();
      channel.port1.close();
      channel.port2.close();
    }
  });
});
