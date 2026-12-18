import { createHash } from 'node:crypto';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { timePs, type TimePs } from '@mica-js/core';
import { compileDDL } from '@mica-js/sdk/ddl';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DeviceRegistry, PackageFiles } from '@mica-js/document/fused';
import type { Scene3DDocument } from '@mica-js/document/scene-3d';
import { buildDevice } from '@mica-js/sdk/device-build';
import { readDirectoryPackage } from '@mica-js/sdk/fused/node';
import {
  createHeadlessView3DRenderScene,
  createView3DSession,
  PHYSICS_BODY_FLAG_DISCONTINUOUS,
  PHYSICS_BODY_FLAG_VISIBLE,
  type PhysicsWorldPoseFrame,
  type View3DPlacement,
} from '@mica-js/sdk/view3d';
import type { BackendRunState } from '@mica-js/backend';
import { createScene3DCoSimulation, type Scene3DTimeLimitEvent } from './cosim.js';
import {
  attachScene3DCosimWorker,
  createScene3DCosimWorkerClient,
  createWebMujocoBackend,
} from './worker.js';
import { scene3dCosimService } from './worker-protocol.js';
import { createRpc } from '@mica-js/core/rpc';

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

describe('Scene3D virtual time limit', () => {
  const unavailable = () => {
    throw new Error('Unexpected device request');
  };
  const options = {
    document: {
      version: 2,
      dependencies: {},
      instances: [],
      mounts: [],
      connections: [],
      physics: { accuracy: 'precise', stepMs: 1 },
    } satisfies Scene3DDocument,
    placements: new Map<string, View3DPlacement>(),
    registry: { open: unavailable },
    poseThrottleMs: Infinity,
  };

  it('clips concurrent steps and resumed physics to the remaining electrical time', async () => {
    const maxVirtualTimePs = timePs(2_000_000_017);
    const sim = await createScene3DCoSimulation({
      ...options,
      loadModule: unavailable,
      maxVirtualTimePs,
    });
    const frames: (number | undefined)[] = [];
    const limits: Scene3DTimeLimitEvent[] = [];
    const steps: number[] = [];
    sim.onDidPhysicsStep(({ simTime }) => steps.push(simTime));
    sim.onDidPoseFrame(({ simTimeMs }) => frames.push(simTimeMs));
    sim.onDidReachTimeLimit((event) => limits.push(event));
    try {
      await sim.resume();
      sim.pause();
      expect(sim.runtime.getState().simTime).toBe(1_000_000_000);
      await Promise.all([sim.step(false), sim.step(false), sim.step(false)]);
      expect(sim.runtime.getState().simTime).toBe(maxVirtualTimePs);
      expect(sim.readElectricalSnapshot().simTimeMs).toBe(maxVirtualTimePs / 1e9);
      expect(frames).toEqual([1, maxVirtualTimePs / 1e9]);
      expect(steps).toEqual([1_000_000_000, 2_000_000_000, maxVirtualTimePs]);
      expect(limits).toEqual([{ nowPs: maxVirtualTimePs, maxVirtualTimePs }]);
      await sim.reset();
      expect(sim.runtime.getState().simTime).toBe(0);
      const reached = new Promise<void>((resolve) => sim.onDidReachTimeLimit(() => resolve()));
      await sim.resume();
      await reached;
      expect(sim.runtime.getState().simTime).toBe(maxVirtualTimePs);
      expect(limits).toHaveLength(2);
    } finally {
      await sim.dispose();
    }
  });

  it.each([0, 123_456_789, 1_000_000_000])(
    'replays %i ps once after host resume, until reset',
    async (ps) => {
      const { port1, port2 } = new MessageChannel();
      const detach = attachScene3DCosimWorker(port2);
      const maxVirtualTimePs = timePs(ps);
      const client = await createScene3DCosimWorkerClient(port1, { ...options, maxVirtualTimePs });
      const events: (number | undefined | Scene3DTimeLimitEvent)[] = [];
      const expected = { nowPs: ps, maxVirtualTimePs };
      const limitOf = (s: BackendRunState): Scene3DTimeLimitEvent | undefined =>
        s.timeLimitReached
          ? { nowPs: s.simTimePs, maxVirtualTimePs: s.maxVirtualTimePs! }
          : undefined;
      client.onDidPoseFrame(({ simTimeMs }) => events.push(simTimeMs));
      client.onDidStateChange((state) => {
        const ev = limitOf(state);
        if (ev !== undefined) events.push(ev);
      });
      try {
        await client.resume();
        const replay: Scene3DTimeLimitEvent[] = [];
        const sub = client.onDidStateChange((state) => {
          const ev = limitOf(state);
          if (ev !== undefined) replay.push(ev);
        });
        expect(replay).toEqual([expected]);
        const lateFrames: (number | undefined)[] = [];
        client.onDidPoseFrame(({ simTimeMs }) => lateFrames.push(simTimeMs)).dispose();
        expect(lateFrames).toEqual([ps / 1e9]);
        await client.pause();
        await client.advance(200, { emitTelemetry: true });
        await client.resume();
        expect(events).toEqual([ps / 1e9, expected]);
        sub.dispose();
        await client.reset();
        const next: Scene3DTimeLimitEvent[] = [];
        client.onDidStateChange((state) => {
          const ev = limitOf(state);
          if (ev !== undefined) next.push(ev);
        });
        expect(next).toEqual([]);
        await client.advance(200, { emitTelemetry: true });
        expect(events).toEqual([ps / 1e9, expected, 0, ps / 1e9, expected]);
        expect(next).toEqual([expected]);
        expect(replay).toEqual([expected]);
      } finally {
        await client.dispose();
        detach();
        port1.close();
        port2.close();
      }
    },
  );

  it('rejects invalid time limits before connecting', async () => {
    const { port1, port2 } = new MessageChannel();
    try {
      for (const value of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        await expect(
          createScene3DCosimWorkerClient(port1, {
            ...options,
            maxVirtualTimePs: value as TimePs,
          }),
        ).rejects.toThrow(/maxVirtualTimePs/);
      }
    } finally {
      port1.close();
      port2.close();
    }
  });
});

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
    for (const dir of [
      'balance-chassis',
      'lipo-3s',
      'mpu6050',
      'stm32f103',
      'robotics-arena',
      'control-console',
      'sensor-rover',
    ]) {
      const work = join(tempRoot, dir);
      const outDir = join(work, 'dist');
      await cp(join(examplesDir, dir), work, { recursive: true });
      await buildDevice({ root: work, manifest: 'package.json', model: 'src/model.ddl', outDir });
      const pkg = await readDirectoryPackage(outDir);
      packages.set(pkg.lock.id, pkg);
    }
    const arenaDeps = Object.fromEntries(
      ['demo:robotics-arena', 'demo:control-console', 'demo:sensor-rover'].map((id) => {
        const pkg = packages.get(id)!;
        return [id, { version: pkg.lock.version, integrity: pkg.lock.integrity }];
      }),
    );
    void arenaDeps;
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
      telemetry: { poseThrottleMs: 0, physicsDebug: true },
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
      expect(client.initialSnapshot.pose?.simTimeMs).toBe(0);
      expect(client.initialSnapshot.pose?.bodyComs).toBeDefined();
      expect(client.initialSnapshot.pose?.bodyComs!.length).toBe(
        client.physics!.bodyOrder.length * 3,
      );

      await client.applyExternalWrench({
        instanceId: CHASSIS_ID,
        bodyId: 'frame',
        forceN: [0, 0, 1.2],
        torqueNm: [0.07, 0, 0],
        durationMs: 30,
      });

      await client.advance(60, { emitTelemetry: true });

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

      const frameIdx = client.physics!.bodyOrder.findIndex(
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
      await client.advance(5, { emitTelemetry: true });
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
    const arenaDeps = Object.fromEntries(
      ['demo:robotics-arena', 'demo:control-console', 'demo:sensor-rover'].map((id) => {
        const pkg = packages.get(id)!;
        return [id, { version: pkg.lock.version, integrity: pkg.lock.integrity }];
      }),
    );
    void arenaDeps;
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
      await client.advance(1);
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

  it('supports pause, multi-step, slow-motion timeScale, and firmware/resource pipeline over worker RPC', async () => {
    const mcuIr = await compileDDL(`
device ResourceMcu(calib: bytes? default none) {
  pin out;
}
`);
    const canonicalJson = (value: unknown): string => {
      if (value === null || typeof value !== 'object') return JSON.stringify(value);
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
      const record = value as Record<string, unknown>;
      return `{${Object.keys(record)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
        .join(',')}}`;
    };

    const manifest = {
      publisher: 'test',
      name: 'resource-mcu',
      version: '1.0.0',
      engines: { mica: '^1.0.0' },
      displayName: 'Resource MCU',
      pins: { out: {} },
      entries: { view3d: 'view3d.js' },
      properties: {
        prog: {
          type: 'program',
          loader: 'memory',
          formats: ['bin'],
          addressSpaces: { code: { start: 0, size: 8192 } },
          defaults: { addressSpace: 'code', loadAddress: 0 },
          nullable: true,
          default: null,
        },
        fw: {
          type: 'binary',
          nullable: true,
          default: null,
        },
        calib: {
          type: 'binary',
          default: null,
          nullable: true,
        },
        eeprom: {
          type: 'disk',
          maxBytes: 1024,
          nullable: true,
          default: null,
        },
      },
      model: {
        entry: 'model.js',
        methods: {
          inspectResources: {
            params: { type: 'null' },
            returns: {
              type: 'object',
              properties: {
                progBytes: { type: 'array', items: { type: 'number' } },
                fwBytes: { type: 'array', items: { type: 'number' } },
                calibBytes: { type: 'array', items: { type: 'number' } },
                eepromBytes: { type: 'array', items: { type: 'number' } },
              },
            },
          },
          mutateDisk: {
            params: { type: 'number' },
            returns: { type: 'null' },
          },
        },
      },
    };
    const rawFiles: Record<string, Uint8Array> = {
      'package.json': new TextEncoder().encode(JSON.stringify(manifest)),
      'view3d.js': new TextEncoder().encode(`export function create(ctx) {
        ctx.addBody({ id: 'base', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] } });
        return {};
      }`),
      'model.js': new TextEncoder().encode(`export const model = ${JSON.stringify(mcuIr)};
        export function create(ctx) {
          const prog = ctx.props.prog;
          const progData = prog && prog.segments && prog.segments[0] ? Array.from(prog.segments[0].data) : [];
          const fw = ctx.props.fw ? Array.from(ctx.props.fw) : [];
          const calib = ctx.props.calib ? Array.from(ctx.props.calib) : [];
          const disk = ctx.props.eeprom;
          return {
            methods: {
              inspectResources: () => ({
                progBytes: progData,
                fwBytes: fw,
                calibBytes: calib,
                eepromBytes: disk ? Array.from(disk) : [],
              }),
              mutateDisk: (val) => {
                if (disk) disk[0] = val;
                return null;
              },
            },
            sync() {},
            dispose() {},
          };
        }`),
    };
    const files: Record<string, { size: number; integrity: string }> = {};
    for (const [k, v] of Object.entries(rawFiles)) {
      files[k] = {
        size: v.length,
        integrity: `sha256:${createHash('sha256').update(v).digest('hex')}`,
      };
    }
    const id = 'test:resource-mcu';
    const lock = {
      id,
      version: manifest.version,
      integrity: `sha256:${createHash('sha256')
        .update(canonicalJson({ id, version: manifest.version, files }))
        .digest('hex')}`,
    };
    const pkg: PackageFiles = { lock, files, read: async (path) => rawFiles[path]!.slice() };
    const inlineRegistry: DeviceRegistry = {
      async open() {
        return pkg;
      },
    };

    const instanceId = '55555555-5555-4555-8555-555555555555';
    const doc: Scene3DDocument = {
      version: 2,
      physics: { stepMs: 1, substeps: 1, ground: true },
      dependencies: { [id]: { version: lock.version, integrity: lock.integrity } },
      instances: [
        {
          id: instanceId,
          device: id,
          pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
          properties: {
            prog: {
              mode: 'project',
              projectId: 'proj-1',
              name: 'App',
              addressSpace: 'code',
              loadAddress: 0,
            },
            fw: {
              mode: 'asset',
              assetId: 'asset-fw',
              name: 'fw.bin',
            },
            eeprom: {
              mode: 'deviceData',
              path: 'U1/eeprom.bin',
            },
          },
        },
      ],
      mounts: [],
      connections: [],
    };
    const diskStorage = new Map<string, Uint8Array>([
      ['U1/eeprom.bin', new Uint8Array([1, 2, 3, 4])],
    ]);
    const writtenDisks: Array<{ path: string; bytes: number[] }> = [];

    const arenaDeps = Object.fromEntries(
      ['demo:robotics-arena', 'demo:control-console', 'demo:sensor-rover'].map((id) => {
        const pkg = packages.get(id)!;
        return [id, { version: pkg.lock.version, integrity: pkg.lock.integrity }];
      }),
    );
    void arenaDeps;
    const session = await createView3DSession({
      document: doc,
      registry: inlineRegistry,
      loadModule,
      createRenderScene: createHeadlessView3DRenderScene,
      resolveResource: async () => new Uint8Array([10, 20]),
      readDisk: async (path) => diskStorage.get(path)!,
      programs: {
        projects: {
          resolve: async () => ({
            kind: 'memory',
            format: 'bin',
            data: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
          }),
        },
      },
    });
    const inlinePlacements = new Map(session.placements);
    session.dispose();

    const channel = new MessageChannel();
    const detach = attachScene3DCosimWorker(channel.port2, { loadModule });
    const client = await createScene3DCosimWorkerClient(channel.port1, {
      document: doc,
      placements: inlinePlacements,
      registry: inlineRegistry,
      telemetry: { poseThrottleMs: 0 },
      timeScale: 0.25,
      resolveResource: async ({ reference }) => {
        if (reference.mode === 'asset' && reference.assetId === 'asset-fw') {
          return new Uint8Array([7, 8, 9]);
        }
        throw new Error('Unexpected resource request');
      },
      readDisk: async (path) => diskStorage.get(path)!,
      writeDisk: async (path, bytes) => {
        writtenDisks.push({ path, bytes: Array.from(bytes) });
      },
      programs: {
        projects: {
          resolve: async (projectId) => {
            expect(projectId).toBe('proj-1');
            return { kind: 'memory', format: 'bin', data: new Uint8Array([0x12, 0x34, 0x56]) };
          },
        },
      },
      binaryOverrides: new Map([[instanceId, new Map([['calib', new Uint8Array([42, 43])]])]]),
    });

    const frames: PhysicsWorldPoseFrame[] = [];
    const sub = client.onDidPoseFrame((f) => frames.push(f));
    try {
      const mcu = client.getModel(instanceId)!;
      const inspected = await mcu.methods['inspectResources']!(null);
      expect(inspected).toEqual({
        progBytes: [0x12, 0x34, 0x56],
        fwBytes: [7, 8, 9],
        calibBytes: [42, 43],
        eepromBytes: [1, 2, 3, 4],
      });

      // An unset accuracy uses the 2 ms fast step even when stepMs is configured.
      await client.advance(1, { emitTelemetry: true });
      expect(frames.at(-1)?.simTimeMs).toBeCloseTo(2, 6);
      await client.advance(5, { emitTelemetry: true });
      const pausedEnd = 12;
      expect(frames.at(-1)?.simTimeMs).toBeCloseTo(pausedEnd, 6);

      // Slow-motion vs normal resume/pause pacing
      await client.setTimeScale(0.1);
      await client.resume();
      await new Promise((r) => setTimeout(r, 80));
      await client.pause();
      const slowEnd = frames.at(-1)?.simTimeMs ?? 0;

      await client.setTimeScale(2);
      await client.resume();
      await new Promise((r) => setTimeout(r, 80));
      await client.pause();
      const fastDelta = (frames.at(-1)?.simTimeMs ?? 0) - slowEnd;
      const slowDelta = slowEnd - pausedEnd;
      expect(slowDelta).toBeGreaterThanOrEqual(0);
      expect(fastDelta).toBeGreaterThan(slowDelta * 2);

      // Modify writable disk and dispose -> triggers writeDisk RPC
      await mcu.methods['mutateDisk']!(99);
    } finally {
      sub.dispose();
      await client.dispose();
      detach();
      channel.port1.close();
      channel.port2.close();
    }

    expect(writtenDisks).toEqual([{ path: 'U1/eeprom.bin', bytes: [99, 2, 3, 4] }]);
  });

  it('streams magnetic, GNSS, and camera readings inside worker co-simulation over RPC', async () => {
    const sensorIr = await compileDDL(`
device MultiSensorPod() {
  pin out;
}
`);
    const canonicalJson = (value: unknown): string => {
      if (value === null || typeof value !== 'object') return JSON.stringify(value);
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
      const record = value as Record<string, unknown>;
      return `{${Object.keys(record)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
        .join(',')}}`;
    };

    const manifest = {
      publisher: 'test',
      name: 'multi-sensor-pod',
      version: '1.0.0',
      engines: { mica: '^1.0.0' },
      displayName: 'Multi Sensor Pod',
      pins: { out: {} },
      entries: { view3d: 'view3d.js' },
      model: {
        entry: 'model.js',
        methods: {
          readAll: {
            params: { type: 'null' },
            returns: {
              type: 'object',
              properties: {
                magUt: { type: 'number' },
                satellites: { type: 'number' },
                camCenterDepthMm: { type: 'number' },
              },
            },
          },
        },
      },
    };
    const rawFiles: Record<string, Uint8Array> = {
      'package.json': new TextEncoder().encode(JSON.stringify(manifest)),
      'view3d.js': new TextEncoder().encode(`export function create(ctx) {
        const idQ = [0, 0, 0, 1];
        const idPose = { positionMm: [0, 0, 0], orientation: idQ };
        ctx.addBody({ id: 'pod', kind: 'fixed', pose: idPose });
        ctx.addCollider({
          id: 'target',
          body: 'pod',
          pose: { positionMm: [0, 0, 300], orientation: idQ },
          shape: { type: 'box', halfExtentsMm: [40, 40, 40] },
          surface: { color: '#00ff00' },
        });
        ctx.addBody({ id: 'rig', kind: 'fixed', pose: idPose });
        ctx.addMagneticPath({
          id: 'wire',
          body: 'rig',
          channel: 'ac',
          pointsMm: [[-2000, 0, 0], [2000, 0, 0]],
          currentA: 2,
        });
        ctx.addMagneticSensor({
          id: 'coil',
          body: 'rig',
          pose: { positionMm: [0, 100, 0], orientation: idQ },
          channel: 'ac',
        });
        ctx.addGnss({ id: 'gnss', body: 'rig', pose: idPose });
        ctx.addCamera({
          id: 'cam',
          body: 'rig',
          pose: { positionMm: [0, 0, -200], orientation: idQ },
          width: 16,
          height: 16,
          fovDeg: 60,
          nearMm: 10,
          farMm: 2000,
          format: 'depth',
        });
        return {};
      }`),
      'model.js': new TextEncoder().encode(`export const model = ${JSON.stringify(sensorIr)};
        export function create(ctx) {
          let latest = { magUt: 0, satellites: 0, camCenterDepthMm: 0 };
          return {
            methods: { readAll: () => latest },
            sync() {},
            syncPhysics() {
              const mag = ctx.physics.readMagneticField('coil');
              const gnss = ctx.physics.readGnss('gnss');
              const cam = ctx.physics.readCamera('cam');
              latest = {
                magUt: mag.magnitudeUt,
                satellites: gnss.satellites,
                camCenterDepthMm: cam.data[8 * 16 + 8],
              };
            },
            dispose() {},
          };
        }`),
    };
    const files: Record<string, { size: number; integrity: string }> = {};
    for (const [k, v] of Object.entries(rawFiles)) {
      files[k] = {
        size: v.length,
        integrity: `sha256:${createHash('sha256').update(v).digest('hex')}`,
      };
    }
    const id = 'test:multi-sensor-pod';
    const lock = {
      id,
      version: manifest.version,
      integrity: `sha256:${createHash('sha256')
        .update(canonicalJson({ id, version: manifest.version, files }))
        .digest('hex')}`,
    };
    const pkg: PackageFiles = { lock, files, read: async (path) => rawFiles[path]!.slice() };
    const inlineRegistry: DeviceRegistry = {
      async open() {
        return pkg;
      },
    };

    const instanceId = '66666666-6666-4666-8666-666666666666';
    const doc: Scene3DDocument = {
      version: 2,
      dependencies: { [id]: { version: lock.version, integrity: lock.integrity } },
      instances: [
        { id: instanceId, device: id, pose: { positionMm: [0, 50, 0], orientation: IDENTITY } },
      ],
      mounts: [],
      connections: [],
    };

    const channel = new MessageChannel();
    const detach = attachScene3DCosimWorker(channel.port2, { loadModule });
    const client = await createScene3DCosimWorkerClient(channel.port1, {
      document: doc,
      registry: inlineRegistry,
    });
    try {
      await client.advance(1);
      const summary = (await client.getModel(instanceId)!.methods['readAll']!(null)) as {
        magUt: number;
        satellites: number;
        camCenterDepthMm: number;
      };
      // 2A wire at 100mm: B = 0.2 * 2 / 0.1 = 4 µT
      expect(summary.magUt).toBeCloseTo(4, 1);
      expect(summary.satellites).toBe(12);
      // Camera at z=-200 looking at target front face at z=260 -> depth = 460mm
      expect(summary.camCenterDepthMm).toBeCloseTo(460, 0);
    } finally {
      await client.dispose();
      detach();
      channel.port1.close();
      channel.port2.close();
    }
  });

  it('streams rayArray, forceTorque, dynamicWeld, scalarField, and beacon readings over worker RPC', async () => {
    const p2BotIr = await compileDDL(`
device P2Robot() {
  pin out;
}
`);
    const p2EnvIr = await compileDDL(`
device P2Arena() {
  pin out;
}
`);
    const canonicalJson = (value: unknown): string => {
      if (value === null || typeof value !== 'object') return JSON.stringify(value);
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
      const record = value as Record<string, unknown>;
      return `{${Object.keys(record)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
        .join(',')}}`;
    };

    const makeInlinePkg = (
      id: string,
      rawFiles: Record<string, Uint8Array>,
    ): { lock: { id: string; version: string; integrity: string }; pkg: PackageFiles } => {
      const files: Record<string, { size: number; integrity: string }> = {};
      for (const [k, v] of Object.entries(rawFiles)) {
        files[k] = {
          size: v.length,
          integrity: `sha256:${createHash('sha256').update(v).digest('hex')}`,
        };
      }
      const lock = {
        id,
        version: '1.0.0',
        integrity: `sha256:${createHash('sha256')
          .update(canonicalJson({ id, version: '1.0.0', files }))
          .digest('hex')}`,
      };
      return {
        lock,
        pkg: { lock, files, read: async (path) => rawFiles[path]!.slice() },
      };
    };

    const arenaManifest = {
      publisher: 'test',
      name: 'p2-arena',
      version: '1.0.0',
      engines: { mica: '^1.0.0' },
      displayName: 'P2 Arena',
      pins: { out: {} },
      entries: { view3d: 'view3d.js' },
      model: { entry: 'model.js', methods: {} },
    };
    const botManifest = {
      publisher: 'test',
      name: 'p2-robot',
      version: '1.0.0',
      engines: { mica: '^1.0.0' },
      displayName: 'P2 Robot',
      pins: { out: {} },
      entries: { view3d: 'view3d.js' },
      model: {
        entry: 'model.js',
        methods: {
          inspectP2: {
            params: { type: 'null' },
            returns: {
              type: 'object',
              properties: {
                lidarHit: { type: 'number' },
                lidarMm: { type: 'number' },
                ftForceMagN: { type: 'number' },
                weldAttached: { type: 'boolean' },
                scalarValue: { type: 'number' },
                beaconDistMm: { type: 'number' },
              },
            },
          },
        },
      },
    };

    const arena = makeInlinePkg('test:p2-arena', {
      'package.json': new TextEncoder().encode(JSON.stringify(arenaManifest)),
      'view3d.js': new TextEncoder().encode(`export function create(ctx) {
        const idQ = [0, 0, 0, 1];
        const idPose = { positionMm: [0, 0, 0], orientation: idQ };
        ctx.addBody({ id: 'cube', kind: 'dynamic', pose: { positionMm: [0, 150, 0], orientation: idQ }, massKg: 0.3 });
        ctx.addCollider({
          id: 'cubeCol',
          body: 'cube',
          pose: idPose,
          shape: { type: 'box', halfExtentsMm: [25, 25, 25] },
        });
        ctx.addBody({ id: 'post', kind: 'fixed', pose: idPose });
        ctx.addCollider({
          id: 'wall',
          body: 'post',
          pose: { positionMm: [0, 200, 400], orientation: idQ },
          shape: { type: 'box', halfExtentsMm: [150, 100, 50] },
        });
        ctx.addScalarSource({
          id: 'heater',
          body: 'post',
          channel: 'thermal',
          pose: { positionMm: [0, 200, 0], orientation: idQ },
          intensity: 80,
          falloff: 'inverseSquare',
          radiusMm: 100,
        });
        ctx.addBeacon({
          id: 'tag',
          body: 'post',
          channel: 'rf',
          pose: { positionMm: [0, 200, 300], orientation: idQ },
        });
        return {};
      }`),
      'model.js': new TextEncoder().encode(`export const model = ${JSON.stringify(p2EnvIr)};
        export function create() {
          return { methods: {}, sync() {}, syncPhysics() {}, dispose() {} };
        }`),
    });

    const bot = makeInlinePkg('test:p2-robot', {
      'package.json': new TextEncoder().encode(JSON.stringify(botManifest)),
      'view3d.js': new TextEncoder().encode(`export function create(ctx) {
        const idQ = [0, 0, 0, 1];
        const idPose = { positionMm: [0, 0, 0], orientation: idQ };
        ctx.addBody({ id: 'base', kind: 'fixed', pose: idPose });
        ctx.addBody({ id: 'arm', kind: 'dynamic', pose: idPose, massKg: 0.5 });
        ctx.addCollider({ id: 'armCol', body: 'arm', pose: idPose, shape: { type: 'box', halfExtentsMm: [20, 20, 20] } });
        ctx.addJoint({
          id: 'spring',
          parentBody: 'base',
          childBody: 'arm',
          kind: 'hinge',
          localPose: idPose,
          stiffness: 15,
          springRef: 0.1,
        });
        ctx.addForceTorqueSensor({ id: 'ft', body: 'arm', pose: idPose });
        ctx.addDynamicWeld({
          id: 'gripper',
          body: 'base',
          pose: { positionMm: [0, -15, 0], orientation: idQ },
          maxDistanceMm: 60,
          pullForceN: 0,
        });
        ctx.addRayArray({
          id: 'lidar',
          body: 'base',
          pose: idPose,
          azimuthDeg: [0],
          maxRangeMm: 2000,
        });
        ctx.addScalarSensor({
          id: 'therm',
          body: 'base',
          channel: 'thermal',
          pose: { positionMm: [100, 0, 0], orientation: idQ },
          ambient: 20,
        });
        ctx.addBeaconReceiver({
          id: 'rx',
          body: 'base',
          channel: 'rf',
          pose: idPose,
          maxRangeMm: 2000,
          checkLos: true,
        });
        return {};
      }`),
      'model.js': new TextEncoder().encode(`export const model = ${JSON.stringify(p2BotIr)};
        export function create(ctx) {
          let latest = {
            lidarHit: 0,
            lidarMm: 0,
            ftForceMagN: 0,
            weldAttached: false,
            scalarValue: 0,
            beaconDistMm: 0,
          };
          return {
            methods: { inspectP2: () => latest },
            sync() {},
            syncPhysics() {
              const lidar = ctx.physics.readRayArray('lidar');
              const ft = ctx.physics.readForceTorque('ft');
              const weld = ctx.physics.setWeld('gripper', true);
              const readBack = ctx.physics.readWeld('gripper');
              const scalar = ctx.physics.readScalarField('therm');
              const beacon = ctx.physics.readBeacon('rx');
              latest = {
                lidarHit: lidar.hits[0],
                lidarMm: lidar.distancesMm[0],
                ftForceMagN: Math.hypot(...ft.forceN),
                weldAttached: weld.attached && readBack.attached,
                scalarValue: scalar.value,
                beaconDistMm: beacon.detections[0]?.distanceMm ?? 0,
              };
            },
            dispose() {},
          };
        }`),
    });

    const packages = new Map([
      [`${arena.lock.id}@${arena.lock.version}:${arena.lock.integrity}`, arena.pkg],
      [`${bot.lock.id}@${bot.lock.version}:${bot.lock.integrity}`, bot.pkg],
    ]);
    const inlineRegistry: DeviceRegistry = {
      async open(lock) {
        const key = `${lock.id}@${lock.version}:${lock.integrity}`;
        const hit = packages.get(key);
        if (hit === undefined) throw new Error(`Missing test package ${key}`);
        return hit;
      },
    };

    const arenaId = '77777777-7777-4777-8777-777777777771';
    const botId = '77777777-7777-4777-8777-777777777772';
    const doc: Scene3DDocument = {
      version: 2,
      dependencies: {
        [arena.lock.id]: { version: arena.lock.version, integrity: arena.lock.integrity },
        [bot.lock.id]: { version: bot.lock.version, integrity: bot.lock.integrity },
      },
      instances: [
        {
          id: arenaId,
          device: arena.lock.id,
          pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
        },
        {
          id: botId,
          device: bot.lock.id,
          pose: { positionMm: [0, 200, 0], orientation: IDENTITY },
        },
      ],
      mounts: [],
      connections: [],
    };

    const channel = new MessageChannel();
    const detach = attachScene3DCosimWorker(channel.port2, { loadModule });
    const client = await createScene3DCosimWorkerClient(channel.port1, {
      document: doc,
      registry: inlineRegistry,
    });
    const snapshots: {
      readonly pins: readonly { readonly instanceId: string; readonly pin: string }[];
      readonly faults: readonly unknown[];
    }[] = [];
    const sensorSnaps: import('@mica-js/sdk/view3d').PhysicsSensorDebugSnapshot[] = [];
    const snapSub = client.onDidElectricalSnapshot((snap) => snapshots.push(snap));
    const sensorSub = client.onDidSensorDebugSnapshot((snap) => sensorSnaps.push(snap));
    try {
      await client.setTelemetry({
        electrical: true,
        sensorDebug: {
          rayArrays: true,
          dynamicWelds: true,
          beacons: true,
          forceTorque: true,
          cameras: [{ instanceId: botId, cameraId: 'cam' }],
        },
      });
      await client.advance(1, { emitTelemetry: true });
      const res = (await client.getModel(botId)!.methods['inspectP2']!(null)) as {
        lidarHit: number;
        lidarMm: number;
        ftForceMagN: number;
        weldAttached: boolean;
        scalarValue: number;
        beaconDistMm: number;
      };
      expect(res.lidarHit).toBe(1);
      // Wall center z=400, halfZ=50 -> front face at z=350mm from bot z=0
      expect(res.lidarMm).toBeCloseTo(350, 0);
      expect(res.ftForceMagN).toBeGreaterThan(2);
      expect(res.weldAttached).toBe(true);
      // inverseSquare at r=100mm with r0=100mm -> 20 + 80/2 = 60
      expect(res.scalarValue).toBeCloseTo(60, 1);
      expect(res.beaconDistMm).toBeCloseTo(300, 0);
      expect(snapshots.length).toBeGreaterThan(0);
      const lastSnap = snapshots[snapshots.length - 1]!;
      expect(lastSnap.faults).toEqual([]);
      expect(lastSnap.pins.some((p) => p.instanceId === botId && p.pin === 'out')).toBe(true);
      expect(sensorSnaps.length).toBeGreaterThan(0);
      const lastSensor = sensorSnaps[sensorSnaps.length - 1]!;
      expect(lastSensor.rayArrays?.length).toBe(1);
      expect(lastSensor.dynamicWelds?.length).toBe(1);
      expect(lastSensor.beaconLinks?.length).toBe(1);
      expect(lastSensor.forceTorques?.length).toBe(1);
    } finally {
      sensorSub.dispose();
      snapSub.dispose();
      await client.dispose();
      detach();
      channel.port1.close();
      channel.port2.close();
    }
  });

  it('streams robotics-arena sensor debug telemetry (lidar, beacons, weld, ft, camera)', async () => {
    const arenaPkg = packages.get('demo:robotics-arena')!;
    const consolePkg = packages.get('demo:control-console')!;
    const roverPkg = packages.get('demo:sensor-rover')!;
    const arenaId = 'e1111111-1111-4111-8111-111111111111';
    const consoleId = 'e2222222-2222-4222-8222-222222222222';
    const roverId = 'e3333333-3333-4333-8333-333333333333';
    const arenaDoc: Scene3DDocument = {
      version: 2,
      physics: {
        gravityMmS2: [0, -9806.65, 0],
        stepMs: 1,
        substeps: 2,
        ground: { enabled: true, yMm: 0, friction: [0.9, 0.005, 0.0002], restitution: 0 },
        geoOrigin: { latDeg: 31.2304, lonDeg: 121.4737, altM: 12, headingDeg: 0 },
        earthMagneticFieldUt: [0, 42, 24],
      },
      dependencies: {
        [arenaPkg.lock.id]: { version: arenaPkg.lock.version, integrity: arenaPkg.lock.integrity },
        [consolePkg.lock.id]: {
          version: consolePkg.lock.version,
          integrity: consolePkg.lock.integrity,
        },
        [roverPkg.lock.id]: { version: roverPkg.lock.version, integrity: roverPkg.lock.integrity },
      },
      instances: [
        {
          id: arenaId,
          device: arenaPkg.lock.id,
          pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
        },
        {
          id: consoleId,
          device: consolePkg.lock.id,
          pose: { positionMm: [-260, 8, -160], orientation: IDENTITY },
        },
        {
          id: roverId,
          device: roverPkg.lock.id,
          pose: { positionMm: [0, 34, 20], orientation: IDENTITY },
        },
      ],
      mounts: [],
      connections: [],
    };
    const channel = new MessageChannel();
    const detach = attachScene3DCosimWorker(channel.port2, { loadModule });
    const client = await createScene3DCosimWorkerClient(channel.port1, {
      document: arenaDoc,
      registry,
    });
    const snaps: import('@mica-js/sdk/view3d').PhysicsSensorDebugSnapshot[] = [];
    const sub = client.onDidSensorDebugSnapshot((s) => snaps.push(s));
    try {
      await client.setTelemetry({
        sensorDebug: {
          rayArrays: true,
          dynamicWelds: true,
          beacons: true,
          forceTorque: true,
          cameras: [{ instanceId: roverId, cameraId: 'frontCam' }],
        },
      });
      await client.advance(1, { emitTelemetry: true });
      const snap = snaps.at(-1)!;
      expect(snap).toBeDefined();
      expect(snap.rayArrays?.length).toBe(1);
      expect(snap.dynamicWelds?.length).toBe(1);
      expect(snap.beaconLinks?.length).toBe(2);
      expect(snap.beaconLinks!.some((b) => b.los)).toBe(true);
      expect(snap.beaconLinks!.some((b) => !b.los)).toBe(true);
      expect(snap.forceTorques?.length).toBe(1);
      expect(snap.cameras?.length).toBe(1);
    } finally {
      sub.dispose();
      await client.dispose();
      detach();
      channel.port1.close();
      channel.port2.close();
    }
  });

  it('exposes handshake() and createWebMujocoBackend lifecycle with worker termination', async () => {
    const handshakeChannel = new MessageChannel();
    const detachHandshake = attachScene3DCosimWorker(handshakeChannel.port2, { loadModule });
    const rpc = createRpc(handshakeChannel.port1);
    try {
      const caps = await rpc.getProxy(scene3dCosimService).handshake();
      expect(caps).toEqual({
        protocolVersion: 1,
        backendId: 'web-mujoco',
        backendVersion: '0.2.0',
        supportedScenes: ['scene3d'],
        parallelPartitions: false,
        debug: true,
        hardwareBridge: false,
        maxTimeScale: 4,
      });
    } finally {
      rpc.dispose();
      detachHandshake();
      handshakeChannel.port1.close();
      handshakeChannel.port2.close();
    }

    const emptyDoc: Scene3DDocument = {
      version: 2,
      dependencies: {},
      instances: [],
      mounts: [],
      connections: [],
    };
    const { port1, port2 } = new MessageChannel();
    const detachDirect = attachScene3DCosimWorker(port2, { loadModule });
    const directClient = await createScene3DCosimWorkerClient(port1, {
      document: emptyDoc,
      registry,
    });
    expect(directClient.capabilities?.backendId).toBe('web-mujoco');
    await directClient.dispose();
    detachDirect();
    port1.close();
    port2.close();

    let terminatedCount = 0;
    const backend = createWebMujocoBackend({
      autoResume: false,
      createWorker() {
        let detach: (() => void) | undefined;
        let workerPort: MessagePort | undefined;
        const mockWorker = {
          postMessage(msg: { port: MessagePort }) {
            workerPort = msg.port;
            detach = attachScene3DCosimWorker(workerPort, { loadModule });
          },
          terminate() {
            terminatedCount += 1;
            detach?.();
            workerPort?.close();
          },
        };
        return mockWorker as unknown as Worker;
      },
    });

    const caps = await backend.handshake();
    expect(caps.backendId).toBe('web-mujoco');
    expect(terminatedCount).toBe(1);

    const run = await backend.startRun({
      document: emptyDoc,
      placements: new Map(),
      registry,
    });
    expect(run.capabilities.backendId).toBe('web-mujoco');
    expect(run.state.status).toBe('paused');
    await run.dispose();
    expect(terminatedCount).toBe(2);
  });

  it('transfers bodyFlags Uint8Array cleanly across worker pose frames', async () => {
    const poolIr = await compileDDL(`
      device WorkerStonePool() {
        pin out;
      }
    `);
    const canonicalJson = (value: unknown): string => {
      if (value === null || typeof value !== 'object') return JSON.stringify(value);
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
      const record = value as Record<string, unknown>;
      return `{${Object.keys(record)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
        .join(',')}}`;
    };
    const rawFiles: Record<string, Uint8Array> = {
      'package.json': new TextEncoder().encode(
        JSON.stringify({
          publisher: 'test',
          name: 'worker-stone-pool',
          version: '1.0.0',
          engines: { mica: '^1.0.0' },
          displayName: 'Worker Stone Pool',
          pins: { out: {} },
          entries: { view3d: 'view3d.js' },
          model: {
            entry: 'model.js',
            methods: {
              spawn: {
                params: { type: 'null' },
                returns: { type: 'boolean' },
              },
            },
          },
        }),
      ),
      'view3d.js': new TextEncoder().encode(`export function create(ctx) {
        ctx.addBody({ id: 'board', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] } });
        ctx.addBody({ id: 'stone', kind: 'dynamic', pose: { positionMm: [0, 50, 0], orientation: [0, 0, 0, 1] }, massKg: 0.1, initiallyActive: false });
        ctx.addCollider({ id: 'stoneCol', body: 'stone', shape: { type: 'box', halfExtentsMm: [10, 10, 10] } });
        return {};
      }`),
      'model.js': new TextEncoder().encode(`export const model = ${JSON.stringify(poolIr)};
        export function create(ctx) {
          return {
            methods: {
              spawn() {
                return ctx.physics.setBodyState('stone', {
                  active: true,
                  pose: { positionMm: [25, 40, 0], orientation: [0, 0, 0, 1] },
                }).active;
              },
            },
            sync() {},
            dispose() {},
          };
        }`),
    };
    const table: Record<string, { size: number; integrity: string }> = {};
    for (const [k, v] of Object.entries(rawFiles)) {
      table[k] = {
        size: v.length,
        integrity: `sha256:${createHash('sha256').update(v).digest('hex')}`,
      };
    }
    const lock = {
      id: 'test:worker-stone-pool',
      version: '1.0.0',
      integrity: `sha256:${createHash('sha256')
        .update(canonicalJson({ id: 'test:worker-stone-pool', version: '1.0.0', files: table }))
        .digest('hex')}`,
    };
    const pkg: PackageFiles = { lock, files: table, read: async (p) => rawFiles[p]!.slice() };
    const inlineRegistry: DeviceRegistry = {
      async open(reqLock) {
        if (reqLock.id !== lock.id) throw new Error(`Unknown ${reqLock.id}`);
        return pkg;
      },
    };
    const instId = '99999999-9999-4999-8999-999999999991';
    const doc: Scene3DDocument = {
      version: 2,
      dependencies: { [lock.id]: { version: lock.version, integrity: lock.integrity } },
      instances: [
        { id: instId, device: lock.id, pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
      ],
      mounts: [],
      connections: [],
    };
    const ch = new MessageChannel();
    const detach = attachScene3DCosimWorker(ch.port2, { loadModule });
    const client = await createScene3DCosimWorkerClient(ch.port1, {
      document: doc,
      registry: inlineRegistry,
    });
    const frames: PhysicsWorldPoseFrame[] = [];
    const sub = client.onDidPoseFrame((f) => frames.push(f));
    try {
      await client.setTelemetry({ poseThrottleMs: 0 });
      const stoneIdx = client.physics!.bodyOrder.findIndex((b) => b.bodyId === 'stone');
      expect(stoneIdx).toBeGreaterThanOrEqual(0);
      expect(client.initialSnapshot.pose?.bodyFlags).toBeInstanceOf(Uint8Array);
      expect(client.initialSnapshot.pose?.bodyFlags?.[stoneIdx]).toBe(0);

      expect(await client.getModel(instId)!.methods['spawn']!(null)).toBe(true);
      await client.advance(1, { emitTelemetry: true });
      const latest = frames.at(-1)!;
      expect(latest.bodyFlags).toBeInstanceOf(Uint8Array);
      expect(latest.bodyFlags![stoneIdx]! & PHYSICS_BODY_FLAG_VISIBLE).toBe(
        PHYSICS_BODY_FLAG_VISIBLE,
      );
      expect(latest.bodyFlags![stoneIdx]! & PHYSICS_BODY_FLAG_DISCONTINUOUS).toBe(
        PHYSICS_BODY_FLAG_DISCONTINUOUS,
      );

      await client.advance(1, { emitTelemetry: true });
      expect(frames.at(-1)?.bodyFlags?.[stoneIdx]).toBe(PHYSICS_BODY_FLAG_VISIBLE);
    } finally {
      sub.dispose();
      await client.dispose();
      detach();
      ch.port1.close();
      ch.port2.close();
    }
  });
});
