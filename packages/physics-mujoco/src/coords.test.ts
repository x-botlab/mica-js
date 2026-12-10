import { describe, expect, it } from 'vitest';
import {
  micaPointToMujoco,
  micaPoseToMujoco,
  micaQuatToMujoco,
  micaVectorToMujoco,
  mujocoPointToMica,
  mujocoPoseToMica,
  mujocoVectorToMica,
  wxyzToXyzw,
  xyzwToWxyz,
  type QuaternionXyzw,
} from './coords.js';

function rotateVector(
  [qx, qy, qz, qw]: QuaternionXyzw,
  [vx, vy, vz]: readonly [number, number, number],
): readonly [number, number, number] {
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return [
    vx + qw * tx + (qy * tz - qz * ty),
    vy + qw * ty + (qz * tx - qx * tz),
    vz + qw * tz + (qx * ty - qy * tx),
  ];
}

describe('mujoco physics coordinate transforms', () => {
  it('round-trips points, vectors, quaternions, poses, and preserves rotation equivariance', () => {
    const point: readonly [number, number, number] = [125, -45, 320];
    const backPoint = mujocoPointToMica(micaPointToMujoco(point));
    expect(backPoint[0]).toBeCloseTo(point[0], 6);
    expect(backPoint[1]).toBeCloseTo(point[1], 6);
    expect(backPoint[2]).toBeCloseTo(point[2], 6);
    expect(micaPointToMujoco(point)).toEqual([0.125, -0.32, -0.045]);

    const vec: readonly [number, number, number] = [3, 7, -11];
    expect(mujocoVectorToMica(micaVectorToMujoco(vec))).toEqual(vec);

    const rawQ: QuaternionXyzw = [0.27, -0.45, 0.51, 0.68];
    const norm = Math.hypot(...rawQ);
    const qMica: QuaternionXyzw = [rawQ[0] / norm, rawQ[1] / norm, rawQ[2] / norm, rawQ[3] / norm];
    const qMujoco = micaQuatToMujoco(qMica);
    const rotatedThenConverted = micaVectorToMujoco(rotateVector(qMica, vec));
    const convertedThenRotated = rotateVector(qMujoco, micaVectorToMujoco(vec));
    expect(convertedThenRotated[0]).toBeCloseTo(rotatedThenConverted[0], 6);
    expect(convertedThenRotated[1]).toBeCloseTo(rotatedThenConverted[1], 6);
    expect(convertedThenRotated[2]).toBeCloseTo(rotatedThenConverted[2], 6);

    const pose = { positionMm: point, orientation: qMica } as const;
    const restored = mujocoPoseToMica(micaPoseToMujoco(pose));
    restored.positionMm.forEach((v, i) => expect(v).toBeCloseTo(pose.positionMm[i]!, 6));
    restored.orientation.forEach((v, i) => expect(v).toBeCloseTo(pose.orientation[i]!, 6));

    expect(wxyzToXyzw(xyzwToWxyz(qMica))).toEqual(qMica);
  });
});
