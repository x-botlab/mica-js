import type { Scene3DPath } from '@mica-js/document/scene-3d';
import { describe, expect, it } from 'vitest';
import { ms } from '../time';
import {
  composeQuat,
  deviationFromPath,
  distanceMm,
  distanceXZMm,
  maxValue,
  minValue,
  overshoot,
  peakAbs,
  quatFromEulerYxzDeg,
  quatFromEulerYxzRad,
  quatToEulerDeg,
  quatToEulerRad,
  settlingTime,
  steadyStateError,
  tiltAngleRad,
} from './math';

describe('scene-3d math and metrics', () => {
  it('round-trips intrinsic YXZ Euler angles and computes tilt angle cleanly', () => {
    const cases: readonly [number, number, number][] = [
      [0, 0, 0],
      [0.35, -0.8, 0.25],
      [-0.45, 2.1, -0.3],
      [0.12, -2.5, 0.7],
    ];
    for (const [pitch, yaw, roll] of cases) {
      const q = quatFromEulerYxzRad(pitch, yaw, roll);
      const out = quatToEulerRad(q);
      expect(out.pitch).toBeCloseTo(pitch, 6);
      expect(out.yaw).toBeCloseTo(yaw, 6);
      expect(out.roll).toBeCloseTo(roll, 6);
    }

    const qDeg = quatFromEulerYxzDeg(30, -45, 15);
    const outDeg = quatToEulerDeg(qDeg);
    expect(outDeg.pitch).toBeCloseTo(30, 5);
    expect(outDeg.yaw).toBeCloseTo(-45, 5);
    expect(outDeg.roll).toBeCloseTo(15, 5);

    // Gimbal lock at pitch = +pi/2 keeps yaw - roll equivalence
    const gimbal = quatFromEulerYxzRad(Math.PI / 2, 0.7, 0.2);
    const gimbalOut = quatToEulerRad(gimbal);
    expect(gimbalOut.pitch).toBeCloseTo(Math.PI / 2, 5);
    expect(gimbalOut.yaw).toBeCloseTo(0.5, 5);

    // Tilt angle smoothly exceeds pi/2 when upside down
    const inverted = composeQuat(quatFromEulerYxzRad(0, 1.2, 0), quatFromEulerYxzRad(2.5, 0, 0));
    expect(tiltAngleRad(inverted)).toBeCloseTo(2.5, 5);
  });

  it('computes Euclidean distances and time-domain control metrics', () => {
    expect(distanceMm([0, 0, 0], [3, 4, 12])).toBeCloseTo(13, 6);
    expect(distanceXZMm([1, 100, 2], [4, -50, 6])).toBeCloseTo(5, 6);

    const series = [
      { simTime: ms(0), value: 0 },
      { simTime: ms(10), value: 0.8 },
      { simTime: ms(20), value: 1.25 },
      { simTime: ms(30), value: 0.92 },
      { simTime: ms(40), value: 1.03 },
      { simTime: ms(50), value: 1.01 },
      { simTime: ms(60), value: 0.995 },
    ];
    expect(peakAbs(series)).toBeCloseTo(1.25, 6);
    expect(minValue(series)).toBe(0);
    expect(maxValue(series)).toBe(1.25);
    expect(overshoot(series, 1)).toBeCloseTo(0.25, 6);
    expect(settlingTime(series, 1, { band: 0.05 })).toBe(ms(40));
    expect(settlingTime(series, 1, { band: 0.001 })).toBeUndefined();
    expect(steadyStateError(series, 1, { window: ms(20) })).toBeCloseTo(
      (0.03 + 0.01 + 0.005) / 3,
      6,
    );
    expect(() => peakAbs([])).toThrow(RangeError);
  });

  it('computes path deviation in XZ and 3D modes for Scene3DPath', () => {
    const straightPath: Scene3DPath = {
      id: 'track',
      kind: 'tape',
      smooth: false,
      pointsMm: [
        [0, 10, 0],
        [0, 10, 100],
      ],
    };
    const xz = deviationFromPath(
      [
        [3, 50, 10],
        [-5, -20, 60],
      ],
      straightPath,
      { plane: 'xz' },
    );
    expect(xz.maxMm).toBeCloseTo(5, 6);
    expect(xz.meanMm).toBeCloseTo(4, 6);
    expect(xz.rmsMm).toBeCloseTo(Math.hypot(3, 5) / Math.SQRT2, 6);

    const d3 = deviationFromPath([[0, 14, 50]], straightPath, { plane: '3d' });
    expect(d3.maxMm).toBeCloseTo(4, 6);

    const curvedPath: Scene3DPath = {
      id: 'curve',
      kind: 'magnetic',
      smooth: true,
      pointsMm: [
        [0, 0, 0],
        [100, 0, 100],
        [200, 0, 0],
      ],
    };
    const curveDev = deviationFromPath([[100, 0, 100]], curvedPath);
    expect(curveDev.maxMm).toBeLessThan(1e-6);
  });
});
