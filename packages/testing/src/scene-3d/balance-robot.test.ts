import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Scene3DDocument } from '@mica-js/document/scene-3d';
import { buildDevice } from '@mica-js/sdk/device-build';
import { readDirectoryPackage } from '@mica-js/sdk/fused/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ms, seconds } from '../time';
import { peakAbs, settlingTime } from './math';
import { createNodeScene3DTestbench } from './node';

const IDENTITY = [0, 0, 0, 1] as const;

const CHASSIS_ID = '11111111-1111-4111-8111-111111111111';
const BATTERY_ID = '22222222-2222-4222-8222-222222222222';
const MCU_ID = '33333333-3333-4333-8333-333333333333';
const IMU_ID = '44444444-4444-4444-8444-444444444444';

function uuid(n: number): string {
  return `aaaaaaaa-aaaa-4aaa-8aaa-${n.toString(16).padStart(12, '0')}`;
}

describe('Balance robot end-to-end Scene3D testbench (real MuJoCo)', () => {
  let tempRoot = '';
  const deviceDirs: Record<string, string> = {};
  let document: Scene3DDocument;

  beforeAll(async () => {
    const examplesDir = fileURLToPath(
      new URL('../../../../docs/examples/view3d/', import.meta.url),
    );
    tempRoot = await mkdtemp(join(tmpdir(), 'mica-testing-balance-e2e-'));
    const dependencies: Record<string, { version: string; integrity: string }> = {};
    for (const dir of ['balance-chassis', 'lipo-3s', 'mpu6050', 'stm32f103']) {
      const work = join(tempRoot, dir);
      const outDir = join(work, 'dist');
      await cp(join(examplesDir, dir), work, { recursive: true });
      await buildDevice({ root: work, manifest: 'package.json', model: 'src/model.ddl', outDir });
      const pkg = await readDirectoryPackage(outDir);
      deviceDirs[pkg.lock.id] = outDir;
      dependencies[pkg.lock.id] = { version: pkg.lock.version, integrity: pkg.lock.integrity };
    }

    document = {
      version: 2,
      physics: {
        accuracy: 'precise',
        gravityMmS2: [0, -9806.65, 0],
        stepMs: 1,
        substeps: 2,
        ground: { enabled: true, yMm: 0, friction: [0.9, 0.005, 0.0002], restitution: 0 },
      },
      dependencies,
      instances: [
        {
          id: CHASSIS_ID,
          device: 'demo:balance-chassis',
          name: '底盘',
          pose: { positionMm: [0, 34, 0], orientation: IDENTITY },
        },
        { id: BATTERY_ID, device: 'demo:lipo-3s', name: '电池' },
        { id: MCU_ID, device: 'demo:stm32f103', name: '主控' },
        { id: IMU_ID, device: 'demo:mpu6050', name: '姿态传感器' },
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
  });

  afterAll(async () => {
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
  });

  it('balances after disturbance and reproduces identical trajectories across reset()', async () => {
    const bench = await createNodeScene3DTestbench({
      document,
      devices: deviceDirs,
      seed: 42,
      aliases: { chassis: CHASSIS_ID, battery: BATTERY_ID, mcu: MCU_ID, imu: IMU_ID },
      sample: {
        every: ms(2),
        channels: {
          pitch: (s) => s.physics.body('chassis', 'frame').eulerRad.pitch,
        },
      },
      invariants: [
        { name: 'finite', check: (s) => s.physics.isFinite() },
        {
          name: 'upright',
          check: (s) => Math.abs(s.physics.body('chassis', 'frame').eulerRad.pitch) < 0.6,
        },
      ],
    });

    try {
      const runProfile = async () => {
        await bench.advanceFor(ms(400));
        expect(await bench.devices.mcu!.methods.getLedState!(null)).toBe(3);

        bench.physics.body('chassis', 'frame').applyWrench({
          forceN: [0, 0, 1.2],
          torqueNm: [0.07, 0, 0],
          durationMs: 70,
        });
        await bench.advanceFor(ms(2270));
        return bench.series('pitch');
      };

      const firstRun = await runProfile();
      expect(peakAbs(firstRun)).toBeGreaterThan(0.04);
      expect(peakAbs(firstRun)).toBeLessThan(0.6);
      expect(Math.abs(firstRun.at(-1)!.value)).toBeLessThan(0.06);
      const settledAt = settlingTime(firstRun, 0, { band: 0.06, after: ms(400) });
      expect(settledAt).toBeDefined();
      expect(settledAt!).toBeLessThan(seconds(2.67));

      const afterState = (await bench.devices.mcu!.methods.getControllerState!(null)) as {
        imuValid: boolean;
        encLCount: number;
        encRCount: number;
      };
      expect(afterState.imuValid).toBe(true);
      expect(Math.abs(afterState.encLCount)).toBeGreaterThan(10);
      expect(Math.abs(afterState.encRCount)).toBeGreaterThan(10);

      // Reset and rerun with identical seed & inputs -> bit-for-bit deterministic trajectory
      await bench.reset();
      const secondRun = await runProfile();
      expect(secondRun).toEqual(firstRun);
    } finally {
      await bench.dispose();
    }
  });

  it('topples when battery power connections are disconnected via overrides', async () => {
    const bench = await createNodeScene3DTestbench({
      document,
      devices: deviceDirs,
      seed: 42,
      aliases: { chassis: CHASSIS_ID, battery: BATTERY_ID, mcu: MCU_ID, imu: IMU_ID },
      overrides: {
        disconnect: [
          { instance: 'battery', contact: 'VBAT' },
          { instance: 'battery', contact: 'GND' },
        ],
      },
    });

    try {
      bench.physics.body('chassis', 'frame').applyWrench({ forceN: [0, 0, 0.3] });
      await bench.advanceUntil(
        () => Math.abs(bench.physics.body('chassis', 'frame').eulerRad.pitch) > 0.6,
        { timeout: seconds(1) },
      );
      expect(await bench.devices.mcu!.methods.getLedState!(null)).toBe(0);
    } finally {
      await bench.dispose();
    }
  });
});
