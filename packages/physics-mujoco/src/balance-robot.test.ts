import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DeviceRegistry, PackageFiles } from '@mica-js/document/fused';
import type { Scene3DDocument } from '@mica-js/document/scene-3d';
import { buildDevice } from '@mica-js/sdk/device-build';
import { readDirectoryPackage } from '@mica-js/sdk/fused/node';
import { createScene3DCoSimulation, type Scene3DElectricalSnapshot } from './cosim.js';
import { createMujocoPhysicsEngine } from './engine.js';
import { rotateVecByXyzw } from './sensors.js';
import {
  attachScene3DCosimWorker,
  attachScene3DElectricalWorker,
  createScene3DCosimWorkerClient,
} from './worker.js';

const IDENTITY = [0, 0, 0, 1] as const;

const CHASSIS_ID = '11111111-1111-4111-8111-111111111111';
const BATTERY_ID = '22222222-2222-4222-8222-222222222222';
const MCU_ID = '33333333-3333-4333-8333-333333333333';
const IMU_ID = '44444444-4444-4444-8444-444444444444';

function uuid(n: number): string {
  return `aaaaaaaa-aaaa-4aaa-8aaa-${n.toString(16).padStart(12, '0')}`;
}

function pitchFromQuat(qx: number, qy: number, qz: number, qw: number): number {
  return Math.atan2(2 * (qw * qx - qy * qz), 1 - 2 * (qx * qx + qz * qz));
}

describe('Balance robot end-to-end MuJoCo co-simulation', () => {
  let tempRoot = '';
  const packages = new Map<string, PackageFiles>();

  beforeAll(async () => {
    const examplesDir = fileURLToPath(new URL('../../../docs/examples/view3d/', import.meta.url));
    tempRoot = await mkdtemp(join(tmpdir(), 'mica-balance-e2e-'));
    for (const dir of ['balance-chassis', 'lipo-3s', 'mpu6050', 'stm32f103']) {
      const work = join(tempRoot, dir);
      const outDir = join(work, 'dist');
      await cp(join(examplesDir, dir), work, { recursive: true });
      await buildDevice({ root: work, manifest: 'package.json', model: 'src/model.ddl', outDir });
      const pkg = await readDirectoryPackage(outDir);
      packages.set(pkg.lock.id, pkg);
    }
  });

  afterAll(async () => {
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
  });

  const registry: DeviceRegistry = {
    async open(lock) {
      const entry = packages.get(lock.id);
      if (entry === undefined || entry.lock.integrity !== lock.integrity) {
        throw new Error(`Missing built package ${lock.id}@${lock.integrity}`);
      }
      return entry;
    },
  };

  function makeDocument(
    connectBattery = true,
    accuracy?: NonNullable<Scene3DDocument['physics']>['accuracy'],
  ): Scene3DDocument {
    const deps: Record<string, { version: string; integrity: string }> = {};
    for (const [id, pkg] of packages) {
      deps[id] = { version: pkg.lock.version, integrity: pkg.lock.integrity };
    }
    const connections: Scene3DDocument['connections'][number][] = [
      ...(connectBattery
        ? [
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
          ]
        : []),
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
    ];
    return {
      version: 2,
      physics: {
        ...(accuracy === undefined ? {} : { accuracy }),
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
      connections,
    };
  }

  const loadModule = (source: Uint8Array): Promise<unknown> =>
    import(
      /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
    );

  it.each([
    [undefined, 2],
    ['precise', 1],
  ] as const)(
    'advances independent cars with accuracy %s and resets their shared world',
    async (accuracy, stepMs) => {
      const base = makeDocument(true, accuracy);
      const ids = new Map(
        base.instances.map((instance, index) => [instance.id, uuid(100 + index)]),
      );
      const remap = (id: string) => ids.get(id)!;
      const document: Scene3DDocument = {
        ...base,
        instances: [
          ...base.instances,
          ...base.instances.map((instance) => ({
            ...instance,
            id: remap(instance.id),
            ...(instance.id === CHASSIS_ID
              ? { pose: { positionMm: [500, 34, 0] as const, orientation: IDENTITY } }
              : {}),
          })),
        ],
        mounts: [
          ...(base.mounts ?? []),
          ...(base.mounts ?? []).map((mount) => ({
            ...mount,
            child: remap(mount.child),
            parent: { ...mount.parent, instance: remap(mount.parent.instance) },
          })),
        ],
        connections: [
          ...base.connections,
          ...base.connections.map((wire, index) => ({
            ...wire,
            id: uuid(200 + index),
            from: { ...wire.from, instance: remap(wire.from.instance) },
            to: { ...wire.to, instance: remap(wire.to.instance) },
          })),
        ],
      };
      const { port1, port2 } = new MessageChannel();
      let workerCount = 0;
      let closedCount = 0;
      const detach = attachScene3DCosimWorker(port2, {
        loadModule,
        spawnElectricalWorker() {
          const channel = new MessageChannel();
          const release = attachScene3DElectricalWorker(channel.port2, { loadModule });
          workerCount++;
          return {
            port: channel.port1,
            dispose() {
              release();
              channel.port1.close();
              channel.port2.close();
              closedCount++;
            },
          };
        },
      });
      const reference =
        accuracy === 'precise'
          ? await createScene3DCoSimulation({ document, registry, loadModule, simulationSeed: 42 })
          : undefined;
      const client = await createScene3DCosimWorkerClient(port1, {
        document,
        registry,
        simulationSeed: 42,
      });
      try {
        expect(workerCount).toBe(2);
        let latestFrame = client.initialSnapshot.pose!;
        const sub = client.onDidPoseFrame((frame) => {
          latestFrame = frame;
        });
        const probe = new Promise<Scene3DElectricalSnapshot>((resolve) => {
          const subscription = client.onDidElectricalSnapshot((snapshot) => {
            subscription.dispose();
            resolve(snapshot);
          });
        });
        await client.setTelemetry({ electrical: true });
        expect(new Set((await probe).pins.map((pin) => pin.instanceId))).toEqual(
          new Set(document.instances.map(({ id }) => id)),
        );
        await client.advance(200, { emitTelemetry: true });
        expect(latestFrame.simTimeMs).toBeCloseTo(200 * stepMs);
        expect(latestFrame.bodyPoses.every(Number.isFinite)).toBe(true);
        if (reference !== undefined) {
          for (let i = 0; i < 200; i++) await reference.step();
          expect(latestFrame.bodyPoses).toEqual(reference.world.snapshotPoses().bodyPoses);
        }
        for (const id of [MCU_ID, remap(MCU_ID)]) {
          const state = await client.getModel(id)?.methods['getControllerState']?.(null);
          expect(state).toMatchObject({ imuValid: true });
          if (reference !== undefined) {
            expect(state).toEqual(
              await reference.getModel(id).methods['getControllerState']?.(null),
            );
          }
        }
        await client.reset();
        expect(latestFrame.simTimeMs).toBe(0);
        expect(latestFrame.bodyPoses).toEqual(client.initialSnapshot.pose!.bodyPoses);
        expect(workerCount).toBe(2);
        sub.dispose();
      } finally {
        await client.dispose();
        await reference?.dispose();
        detach();
        port1.close();
        port2.close();
      }
      expect(closedCount).toBe(2);
    },
  );

  function framePitchRad(cosim: Awaited<ReturnType<typeof createScene3DCoSimulation>>): number {
    const idx = cosim.bodyOrder.findIndex(
      (b) => b.instanceId === CHASSIS_ID && b.bodyId === 'frame',
    );
    expect(idx).toBeGreaterThanOrEqual(0);
    const { bodyPoses } = cosim.world.snapshotPoses();
    const o = idx * 7;
    return pitchFromQuat(
      bodyPoses[o + 3]!,
      bodyPoses[o + 4]!,
      bodyPoses[o + 5]!,
      bodyPoses[o + 6]!,
    );
  }

  it('balances via real open-drain I2C IMU and quadrature AB encoders', async () => {
    const t0 = performance.now();
    const cosim = await createScene3DCoSimulation({
      document: makeDocument(true, 'precise'),
      registry,
      loadModule,
      engine: createMujocoPhysicsEngine(),
      simulationSeed: 42,
    });
    try {
      for (let i = 0; i < 400; i += 1) {
        await cosim.step();
      }

      const mcu = cosim.getModel(MCU_ID);
      expect(await mcu.methods['getLedState']?.(null)).toBe(3);
      const initialState = (await mcu.methods['getControllerState']?.(null)) as {
        imuValid: boolean;
        encLCount: number;
        encRCount: number;
      };
      expect(initialState.imuValid).toBe(true);
      expect(Math.abs(framePitchRad(cosim))).toBeLessThan(0.08);

      let maxDeflection = 0;
      for (let i = 0; i < 70; i += 1) {
        cosim.applyExternalWrench({
          instanceId: CHASSIS_ID,
          bodyId: 'frame',
          forceN: [0, 0, 1.2],
          torqueNm: [0.07, 0, 0],
        });
        await cosim.step();
        maxDeflection = Math.max(maxDeflection, Math.abs(framePitchRad(cosim)));
      }
      for (let i = 0; i < 2200; i += 1) {
        await cosim.step();
        maxDeflection = Math.max(maxDeflection, Math.abs(framePitchRad(cosim)));
      }

      const elapsedMs = performance.now() - t0;
      console.info(
        `[perf] balance-robot 2670 steps (open-drain I2C + AB encoders): ${elapsedMs.toFixed(1)} ms`,
      );

      const afterState = (await mcu.methods['getControllerState']?.(null)) as {
        imuValid: boolean;
        encLCount: number;
        encRCount: number;
      };
      expect(afterState.imuValid).toBe(true);
      expect(Math.abs(afterState.encLCount)).toBeGreaterThan(10);
      expect(Math.abs(afterState.encRCount)).toBeGreaterThan(10);

      const recovered = Math.abs(framePitchRad(cosim));
      expect(maxDeflection).toBeGreaterThan(0.04);
      expect(maxDeflection).toBeLessThan(0.6);
      expect(recovered).toBeLessThan(0.06);
      for (const v of cosim.world.snapshotPoses().bodyPoses) {
        expect(Number.isFinite(v)).toBe(true);
      }
    } finally {
      await cosim.dispose();
    }
  });

  it.each(['frame', 'right-wheel'])(
    'lifts the robot without spinning from the %s',
    async (bodyId) => {
      const cosim = await createScene3DCoSimulation({
        document: makeDocument(true, 'precise'),
        registry,
        loadModule,
        engine: createMujocoPhysicsEngine(),
        simulationSeed: 42,
      });
      try {
        for (let i = 0; i < 200; i++) await cosim.step();
        const frame = cosim.world.bodyIndex(CHASSIS_ID, 'frame')! * 7;
        const picked = cosim.world.bodyIndex(CHASSIS_ID, bodyId)! * 7;
        const localPointMm = bodyId === 'frame' ? ([50, 64, 26] as const) : ([0, 30, 10] as const);
        const start = cosim.world.snapshotPoses().bodyPoses;
        const offset = rotateVecByXyzw(
          [start[picked + 3]!, start[picked + 4]!, start[picked + 5]!, start[picked + 6]!],
          localPointMm,
        );
        const targetMm = [
          start[picked]! + offset[0],
          start[picked + 1]! + offset[1] + 200,
          start[picked + 2]! + offset[2],
        ] as const;
        let maxAngle = 0;
        for (let i = 0; i < 600; i++) {
          // Compare high-rate updates with holding the pointer still after a single move.
          if (i === 0 || (bodyId === 'frame' && i % 8 === 0)) {
            cosim.applyExternalWrench({
              instanceId: CHASSIS_ID,
              bodyId,
              localPointMm,
              drag: { mode: 'stable', targetMm },
            });
          }
          await cosim.step();
          const poses = cosim.world.snapshotPoses().bodyPoses;
          maxAngle = Math.max(maxAngle, 2 * Math.acos(Math.abs(poses[frame + 6]!)));
        }
        const height = () => cosim.world.snapshotPoses().bodyPoses[frame + 1]!;
        expect(maxAngle).toBeLessThan(0.3);
        expect(Math.abs(height() - start[frame + 1]! - 200)).toBeLessThan(5);
        cosim.applyExternalWrench({ instanceId: CHASSIS_ID, bodyId, drag: null });
        for (let i = 0; i < 100; i++) await cosim.step();
        expect(height()).toBeLessThan(205);
      } finally {
        await cosim.dispose();
      }
    },
  );

  it.each(['precise', 'fast'] as const)(
    'rights a fallen powered robot via the wheel in %s mode',
    async (accuracy) => {
      const doc = makeDocument(true, accuracy);
      const cosim = await createScene3DCoSimulation({
        document: {
          ...doc,
          instances: doc.instances.map((instance) =>
            instance.id !== CHASSIS_ID
              ? instance
              : {
                  ...instance,
                  pose: { positionMm: [0, 36, 0], orientation: [Math.SQRT1_2, 0, 0, Math.SQRT1_2] },
                },
          ),
        },
        registry,
        loadModule,
        engine: createMujocoPhysicsEngine(),
        simulationSeed: 42,
      });
      try {
        for (let ms = 0; ms < 400; ms += cosim.stepMs) await cosim.step();
        expect(Math.abs(framePitchRad(cosim))).toBeGreaterThan(1);
        const mcu = cosim.getModel(MCU_ID);
        cosim.applyExternalWrench({ instanceId: CHASSIS_ID, bodyId: 'right-wheel', upright: true });
        const index = cosim.world.bodyIndex(CHASSIS_ID, 'frame')! * 7;
        let peakTilt = 0;
        for (let ms = 0; ms < 2000; ms += cosim.stepMs) {
          await cosim.step();
          if (ms >= 600 && cosim.world.snapshotPoses().rightingInstanceId !== undefined) {
            peakTilt = Math.max(peakTilt, Math.abs(framePitchRad(cosim)));
          }
          if (ms === 350) {
            const frame = cosim.world.snapshotPoses();
            expect(frame.rightingInstanceId).toBe(CHASSIS_ID);
            expect(frame.bodyPoses[index + 1]).toBeGreaterThan(65);
          }
        }
        const frame = cosim.world.snapshotPoses();
        expect(frame.rightingInstanceId).toBeUndefined();
        expect(peakTilt).toBeLessThan((2 * Math.PI) / 180);
        expect(Math.abs(framePitchRad(cosim))).toBeLessThan(0.15);
        expect(frame.bodyPoses[index + 1]).toBeCloseTo(34, 0);
        expect(cosim.getModel(MCU_ID)).toBe(mcu);
      } finally {
        await cosim.dispose();
      }
    },
  );

  it('stays unpowered and topples when the battery pack is disconnected', async () => {
    const cosim = await createScene3DCoSimulation({
      document: makeDocument(false, 'precise'),
      registry,
      loadModule,
      engine: createMujocoPhysicsEngine(),
      simulationSeed: 42,
    });
    try {
      cosim.applyExternalWrench({
        instanceId: CHASSIS_ID,
        bodyId: 'frame',
        forceN: [0, 0, 0.3],
        torqueNm: [0, 0, 0],
      });
      for (let i = 0; i < 1000; i += 1) {
        await cosim.step();
      }

      expect(await cosim.getModel(MCU_ID).methods['getLedState']?.(null)).toBe(0);
      expect(Math.abs(framePitchRad(cosim))).toBeGreaterThan(0.6);
    } finally {
      await cosim.dispose();
    }
  });
});
