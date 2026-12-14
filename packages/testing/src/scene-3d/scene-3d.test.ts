import { createHash } from 'node:crypto';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileDDL } from '@mica-js/sdk/ddl';
import { buildDevice } from '@mica-js/sdk/device-build';
import { readDirectoryPackage } from '@mica-js/sdk/fused/node';
import type {
  DeviceLock,
  DeviceRegistry,
  PackageFiles,
  UnifiedDeviceManifest,
} from '@mica-js/document/fused';
import type { Scene3DDocument, Scene3DPose } from '@mica-js/document/scene-3d';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ms } from '../time';
import {
  Scene3DTestbenchError,
  createMockPhysicsEngine,
  createScene3DTestbench,
  quatFromEulerYxzDeg,
} from './index';
import { createNodeScene3DTestbench } from './node';

const CHASSIS_ID = '11111111-1111-4111-8111-111111111111';
const SENSOR_ID = '22222222-2222-4222-8222-222222222222';
const WIRE_ID = '33333333-3333-4333-8333-333333333333';
const CONSOLE_ID = '44444444-4444-4444-8444-444444444444';
const IDENTITY: Scene3DPose = { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] };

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

function buildTestPackages(
  definitions: Readonly<
    Record<string, { manifest: UnifiedDeviceManifest; files: Readonly<Record<string, string>> }>
  >,
): {
  readonly registry: DeviceRegistry;
  readonly dependencies: Scene3DDocument['dependencies'];
} {
  const packages = new Map<
    string,
    {
      readonly lock: DeviceLock;
      readonly table: Record<string, { size: number; integrity: string }>;
      readonly files: Record<string, Uint8Array>;
    }
  >();
  const dependencies: Record<string, { version: string; integrity: string }> = {};

  for (const [id, entry] of Object.entries(definitions)) {
    const files: Record<string, Uint8Array> = {
      'package.json': new TextEncoder().encode(JSON.stringify(entry.manifest, null, 2)),
    };
    for (const [path, content] of Object.entries(entry.files)) {
      files[path] = new TextEncoder().encode(content);
    }
    const table: Record<string, { size: number; integrity: string }> = {};
    for (const [path, bytes] of Object.entries(files)) {
      table[path] = { size: bytes.length, integrity: sha256(bytes) };
    }
    const integrity = sha256(canonicalJson({ id, version: entry.manifest.version, files: table }));
    packages.set(id, {
      lock: { id, version: entry.manifest.version, integrity },
      table,
      files,
    });
    dependencies[id] = { version: entry.manifest.version, integrity };
  }

  return {
    dependencies,
    registry: {
      async open(lock): Promise<PackageFiles> {
        const pkg = packages.get(lock.id);
        if (pkg === undefined) throw new Error(`Unknown package ${lock.id}`);
        return {
          lock: pkg.lock,
          files: pkg.table,
          async read(path) {
            const bytes = pkg.files[path];
            if (bytes === undefined) throw new Error(`Unknown file ${path}`);
            return bytes.slice();
          },
        };
      },
    },
  };
}

async function createSensorMotorFixture() {
  const sensorDdl = await compileDDL(`device Sensor3D() {
    pin OUT;
    pin GND;
    input channel distMm: number(capacity: 16, overflow: Overflow.drop_oldest);
    process start {
      loop {
        const d = await distMm.receive();
        if d < 50 {
          OUT.intent <- [resistor(to: GND, resistance: 10)];
        } else {
          OUT.intent <- [];
        }
      }
    }
  }`);

  const motorDdl = await compileDDL(`device Motor3D() {
    pin VCC;
    pin IN = [resistor(to: VCC, resistance: 10000)];
    pin GND;
    output channel cmd: number(capacity: 16, overflow: Overflow.drop_oldest);
    fn evaluate() {
      const v = IN.sample.voltage;
      if v != none && v < 1 {
        cmd.send(2.5);
      } else {
        cmd.send(0);
      }
    }
    process start { evaluate(); }
    reaction inChanged on IN.sample.voltage as (previous, next) { evaluate(); }
  }`);

  const { registry, dependencies } = buildTestPackages({
    'test:chassis-motor': {
      manifest: {
        publisher: 'test',
        name: 'chassis-motor',
        version: '1.0.0',
        engines: { mica: '^1.0.0' },
        displayName: 'Chassis Motor',
        pins: { VCC: {}, IN: {}, GND: {} },
        entries: { view3d: 'view3d.js' },
        model: {
          entry: 'model.js',
          methods: {
            getLastCmd: { params: { type: 'null' }, returns: { type: 'number' } },
          },
          events: {
            onDidDrive: { type: 'number' },
          },
        },
      },
      files: {
        'view3d.js': `export function create(ctx) {
          ctx.addBody({ id: 'frame', kind: 'dynamic', massKg: 1 });
          ctx.addBody({ id: 'wheel', kind: 'dynamic', massKg: 0.2 });
          ctx.addJoint({ id: 'axle', parentBody: 'frame', childBody: 'wheel', kind: 'hinge' });
          ctx.addActuator({ id: 'drive', joint: 'axle', mode: 'torque', maxEffort: 5 });
          ctx.addEncoder({ id: 'enc', joint: 'axle' });
          ctx.addPinReference({ pinId: 'VCC', voltage: 3.3 });
          ctx.addContact({ id: 'in-pad', body: 'frame', pinId: 'IN', positionMm: [0, 0, 0] });
          ctx.addContact({ id: 'gnd-pad', body: 'frame', pinId: 'GND', positionMm: [5, 0, 0], voltage: 0 });
          return {};
        }`,
        'model.js': `export const model = ${JSON.stringify(motorDdl)};
          export function create(ctx) {
            let lastCmd = 0;
            return {
              methods: {
                getLastCmd() { return lastCmd; },
              },
              sync(batch) {
                for (const item of batch.outputs.cmd ?? []) {
                  lastCmd = item.value;
                  ctx.physics?.setActuator('drive', item.value);
                  ctx.events.onDidDrive.fire(item.value);
                }
              },
              dispose() {},
            };
          }`,
      },
    },
    'test:range-sensor': {
      manifest: {
        publisher: 'test',
        name: 'range-sensor',
        version: '1.0.0',
        engines: { mica: '^1.0.0' },
        displayName: 'Range Sensor',
        pins: { OUT: {}, GND: {} },
        entries: { view3d: 'view3d.js' },
        model: {
          entry: 'model.js',
          methods: {
            getReading: { params: { type: 'null' }, returns: { type: 'number' } },
            readForeignActuator: { params: { type: 'null' }, returns: { type: 'null' } },
          },
        },
      },
      files: {
        'view3d.js': `export function create(ctx) {
          ctx.addBody({ id: 'housing', kind: 'fixed' });
          ctx.addImu({ id: 'imu', body: 'housing' });
          ctx.addSampleRay({ id: 'ray', body: 'housing', lengthMm: 200 });
          ctx.addContact({ id: 'out-pad', body: 'housing', pinId: 'OUT', positionMm: [0, 0, 0] });
          ctx.addContact({ id: 'gnd-pad', body: 'housing', pinId: 'GND', positionMm: [5, 0, 0], voltage: 0 });
          return {};
        }`,
        'model.js': `export const model = ${JSON.stringify(sensorDdl)};
          export function create(ctx) {
            let latest = 200;
            return {
              methods: {
                getReading() { return latest; },
                readForeignActuator() {
                  ctx.physics?.setActuator('drive', 1);
                  return null;
                },
              },
              sync() {},
              syncPhysics() {
                const hit = ctx.physics?.readSampleRay('ray');
                if (hit !== undefined) {
                  latest = hit.distanceMm;
                  ctx.inputs.distMm.send(latest);
                }
              },
              dispose() {},
            };
          }`,
      },
    },
  });

  const document: Scene3DDocument = {
    version: 2,
    physics: { stepMs: 2, substeps: 1 },
    dependencies,
    instances: [
      {
        id: CHASSIS_ID,
        device: 'test:chassis-motor',
        name: '底盘',
        pose: IDENTITY,
      },
      {
        id: SENSOR_ID,
        device: 'test:range-sensor',
        name: '测距',
      },
    ],
    mounts: [
      {
        child: SENSOR_ID,
        parent: { instance: CHASSIS_ID, body: 'frame' },
        localPose: { positionMm: [0, 20, 0], orientation: [0, 0, 0, 1] },
      },
    ],
    connections: [
      {
        id: WIRE_ID,
        from: { instance: SENSOR_ID, contact: 'out-pad' },
        to: { instance: CHASSIS_ID, contact: 'in-pad' },
      },
    ],
  };

  return { registry, document };
}

describe('Scene3D testbench (L2 mock physics & overrides)', () => {
  it('couples mock sensors through electrical netlist to actuators, records events, and isolates handles', async () => {
    const { registry, document } = await createSensorMotorFixture();
    const engine = createMockPhysicsEngine();

    const bench = await createScene3DTestbench({
      document,
      registry,
      loadModule: loadJs,
      engine,
      aliases: { chassis: CHASSIS_ID, probe: SENSOR_ID },
      record: [{ instance: 'chassis', event: 'onDidDrive' }],
      sample: {
        every: ms(2),
        channels: {
          pitch: (s) => s.physics.body('chassis', 'frame').eulerRad.pitch,
          dist: (s) => s.physics.sampleRay('probe').distanceMm,
        },
      },
    });

    try {
      expect(bench.step).toBe(ms(2));
      expect(bench.simTime).toBe(0);
      expect(bench.physics.bodyOrder.map((b) => b.bodyId)).toEqual(['frame', 'wheel', 'housing']);
      expect(() => bench.physics.body('chassis')).toThrowError(Scene3DTestbenchError);

      // Inject mock sensor reading & pose
      const mockWorld = engine.world!;
      mockWorld.setSampleRay(SENSOR_ID, 'ray', { hit: true, distanceMm: 25, normal: [0, 0, -1] });
      mockWorld.setImu(SENSOR_ID, 'imu', {
        accelMmS2: [0, 9806.65, 0],
        gyroRadS: [0.4, 0, 0],
        orientation: [0, 0, 0, 1],
      });
      mockWorld.setBodyPose(CHASSIS_ID, 'frame', {
        positionMm: [0, 34, 12],
        orientation: quatFromEulerYxzDeg(15, 0, 0),
      });

      await bench.advanceFor(ms(6));

      expect(bench.simTime).toBe(ms(6));
      expect(bench.stepCount).toBe(3);
      expect(await bench.devices.probe!.methods.getReading!(null)).toBe(25);
      expect(await bench.devices.chassis!.methods.getLastCmd!(null)).toBe(2.5);
      expect(mockWorld.getActuatorCommand(CHASSIS_ID, 'drive')).toBe(2.5);
      expect(bench.physics.imu('probe').gyroRadS[0]).toBeCloseTo(0.4, 6);
      expect(bench.physics.body('chassis', 'frame').eulerDeg.pitch).toBeCloseTo(15, 3);
      expect(bench.events({ instance: 'chassis', event: 'onDidDrive' }).at(-1)?.value).toBe(2.5);
      expect(bench.series('dist')).toHaveLength(4); // t=0, 2, 4, 6

      // Foreign handle access faults runtime with physics/unknown-handle and recovers after reset()
      await expect(bench.devices.probe!.methods.readForeignActuator!(null)).rejects.toMatchObject({
        code: 'physics/unknown-handle',
      });
      await bench.reset();
      expect(bench.simTime).toBe(0);
      expect(bench.stepCount).toBe(0);
      expect(bench.events({ instance: 'chassis', event: 'onDidDrive' })).toEqual([]);
      expect(bench.series('dist')).toHaveLength(1);
    } finally {
      await bench.dispose();
    }
  });

  it('enforces invariants fail-fast with context, timeout, busy lock, and divergence recovery', async () => {
    const { registry, document } = await createSensorMotorFixture();
    const engine = createMockPhysicsEngine();

    const bench = await createScene3DTestbench({
      document,
      registry,
      loadModule: loadJs,
      engine,
      aliases: { chassis: CHASSIS_ID, probe: SENSOR_ID },
      sample: {
        channels: {
          pitch: (s) => s.physics.body('chassis', 'frame').eulerRad.pitch,
        },
      },
      invariants: [
        {
          name: 'upright',
          check: (s) => Math.abs(s.physics.body('chassis', 'frame').eulerRad.pitch) < 0.3,
        },
      ],
    });

    try {
      await expect(bench.advanceFor(ms(1))).rejects.toThrow('multiple');
      await expect(bench.advanceUntil(() => false, { timeout: ms(4) })).rejects.toMatchObject({
        code: 'testing/timeout',
      });
      expect(bench.simTime).toBe(ms(4));

      // Trigger invariant failure at step 3 (6 ms)
      engine.world!.setBodyPose(CHASSIS_ID, 'frame', {
        positionMm: [0, 0, 0],
        orientation: quatFromEulerYxzDeg(30, 0, 0),
      });
      let err: unknown;
      try {
        await bench.advanceFor(ms(6));
      } catch (caught) {
        err = caught;
      }
      expect(err).toBeInstanceOf(Scene3DTestbenchError);
      expect((err as Scene3DTestbenchError).code).toBe('testing/invariant-failed');
      expect((err as Scene3DTestbenchError).message).toContain('Invariant "upright" failed');
      expect((err as Scene3DTestbenchError).message).toContain('t = 6.0 ms');
      expect(bench.simTime).toBe(ms(6));

      // Concurrent operation guard
      let releaseGate: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      const waiting = bench.advanceUntil(
        async () => {
          await gate;
          return true;
        },
        { timeout: ms(4) },
      );
      await expect(bench.advanceFor(ms(2))).rejects.toMatchObject({ code: 'testing/busy' });
      releaseGate?.();
      await waiting;

      // Physics divergence -> reset recovers
      engine.world!.triggerDivergence('nan blowup');
      await expect(bench.advanceFor(ms(2))).rejects.toMatchObject({ code: 'physics/diverged' });
      await bench.reset();
      await bench.advanceFor(ms(2));
      expect(bench.simTime).toBe(ms(2));
    } finally {
      await bench.dispose();
    }
  });

  it('applies scene overrides without mutating source document and validates errors', async () => {
    const { registry, document } = await createSensorMotorFixture();
    const originalPose = structuredClone(document.instances[0]!.pose);

    // Invalid mounted child initialPose override -> testing/invalid-override
    await expect(
      createScene3DTestbench({
        document,
        registry,
        loadModule: loadJs,
        engine: createMockPhysicsEngine(),
        aliases: { chassis: CHASSIS_ID, probe: SENSOR_ID },
        overrides: {
          initialPoses: { probe: { pitchDeg: 5 } },
        },
      }),
    ).rejects.toMatchObject({ code: 'testing/invalid-override' });

    // Unmatched disconnect selector -> testing/invalid-override
    await expect(
      createScene3DTestbench({
        document,
        registry,
        loadModule: loadJs,
        engine: createMockPhysicsEngine(),
        aliases: { chassis: CHASSIS_ID, probe: SENSOR_ID },
        overrides: {
          disconnect: [{ instance: 'probe', contact: 'nonexistent' }],
        },
      }),
    ).rejects.toMatchObject({ code: 'testing/invalid-override' });

    const engine = createMockPhysicsEngine();
    const bench = await createScene3DTestbench({
      document,
      registry,
      loadModule: loadJs,
      engine,
      aliases: { chassis: CHASSIS_ID, probe: SENSOR_ID },
      overrides: {
        initialPoses: {
          chassis: { offsetMm: [10, 5, -2], pitchDeg: 10 },
        },
        disconnect: [{ instance: 'probe', contact: 'out-pad' }],
        physics: { ground: { friction: [0.3] } },
      },
    });
    try {
      expect(document.instances[0]!.pose).toEqual(originalPose);
      expect(bench.document.connections).toHaveLength(0);
      const pose = bench.physics.body('chassis', 'frame').pose;
      expect(pose.positionMm[0]).toBeCloseTo(10, 4);
      expect(pose.positionMm[1]).toBeCloseTo(5, 4);
      expect(bench.physics.body('chassis', 'frame').eulerDeg.pitch).toBeCloseTo(10, 3);

      // Disconnected wire prevents OUT from pulling IN low
      engine.world!.setSampleRay(SENSOR_ID, 'ray', {
        hit: true,
        distanceMm: 10,
        normal: [0, 0, -1],
      });
      await bench.advanceFor(ms(4));
      expect(await bench.devices.chassis!.methods.getLastCmd!(null)).toBe(0);
    } finally {
      await bench.dispose();
    }
  });

  describe('view3d: true interactive control-console integration', () => {
    let tempRoot = '';
    let consoleDist = '';
    let consoleDoc: Scene3DDocument;

    beforeAll(async () => {
      tempRoot = await mkdtemp(join(tmpdir(), 'mica-testing-console-'));
      const src = fileURLToPath(
        new URL('../../../../docs/examples/view3d/control-console', import.meta.url),
      );
      const work = join(tempRoot, 'control-console');
      await cp(src, work, { recursive: true });
      const { outDir } = await buildDevice({
        root: work,
        manifest: 'package.json',
        model: 'src/model.ddl',
        outDir: join(work, 'dist'),
      });
      consoleDist = outDir;
      const pkg = await readDirectoryPackage(outDir);
      consoleDoc = {
        version: 2,
        physics: { accuracy: 'precise', stepMs: 1, substeps: 1 },
        dependencies: {
          [pkg.lock.id]: { version: pkg.lock.version, integrity: pkg.lock.integrity },
        },
        instances: [
          {
            id: CONSOLE_ID,
            device: pkg.lock.id,
            name: '控制台',
            pose: IDENTITY,
          },
        ],
        mounts: [],
        connections: [],
      };
    });

    afterAll(async () => {
      if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
    });

    it('drives 3D controls, verifies LEDs, OLED texture, and pins via Node testbench', async () => {
      const bench = await createNodeScene3DTestbench({
        document: consoleDoc,
        devices: { 'demo:control-console': consoleDist },
        engine: createMockPhysicsEngine(),
        aliases: { console: CONSOLE_ID },
        view3d: true,
      });

      try {
        await bench.advanceFor(ms(2));
        expect(bench.view3d('console').led('led-grip').intensity).toBe(0);

        bench.view3d('console').control('grip').toggle();
        bench.view3d('console').control('gain').set(0.8);
        await bench.advanceFor(ms(2));

        expect(bench.electrical.pin('console', 'GRIP_CTRL').voltage).toBeCloseTo(3.3, 1);
        expect(bench.electrical.pin('console', 'GAIN_OUT').voltage).toBeCloseTo(0.8 * 3.3, 1);
        expect(bench.view3d('console').led('led-grip').intensity).toBeGreaterThan(1);
        expect(bench.view3d('console').mesh('oled').textureUpdateCount).toBeGreaterThanOrEqual(2);

        await bench.reset();
        await bench.advanceFor(ms(2));
        expect(bench.view3d('console').led('led-grip').intensity).toBe(0);
        expect(bench.electrical.pin('console', 'GRIP_CTRL').voltage).toBeCloseTo(0, 1);
      } finally {
        await bench.dispose();
      }
    });
  });
});
