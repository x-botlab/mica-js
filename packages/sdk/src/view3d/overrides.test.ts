import type { Scene3DDocument } from '@mica-js/document/scene-3d';
import { describe, expect, it } from 'vitest';
import { applyScene3DOverrides } from './overrides.js';

const ROOT_ID = '11111111-1111-4111-8111-111111111111';
const CHILD_ID = '22222222-2222-4222-8222-222222222222';
const WIRE_ID = '33333333-3333-4333-8333-333333333333';

function makeDoc(): Scene3DDocument {
  return {
    version: 2,
    dependencies: {
      'demo:bot': { version: '1.0.0', integrity: `sha256:${'0'.repeat(64)}` },
      'demo:imu': { version: '1.0.0', integrity: `sha256:${'1'.repeat(64)}` },
    },
    instances: [
      {
        id: ROOT_ID,
        name: 'bot',
        device: 'demo:bot',
        pose: { positionMm: [10, 20, 30], orientation: [0, 0, 0, 1] },
        properties: { gain: 1 },
      },
      {
        id: CHILD_ID,
        name: 'imu',
        device: 'demo:imu',
      },
    ],
    mounts: [
      {
        child: CHILD_ID,
        parent: { instance: ROOT_ID, body: 'frame' },
        localPose: { positionMm: [0, 5, 0], orientation: [0, 0, 0, 1] },
      },
    ],
    connections: [
      {
        id: WIRE_ID,
        from: { instance: ROOT_ID, connector: 'J1', contact: 'SDA' },
        to: { instance: CHILD_ID, connector: 'J1', contact: 'SDA' },
      },
    ],
  };
}

describe('applyScene3DOverrides', () => {
  const resolve = (ref: string) => (ref === 'bot' ? ROOT_ID : ref === 'imu' ? CHILD_ID : ref);

  it('applies properties, root poses, physics, paths, and disconnect without mutating source', () => {
    const source = makeDoc();
    const overridden = applyScene3DOverrides(
      source,
      {
        properties: { bot: { gain: 2.5 } },
        initialPoses: { bot: { offsetMm: [5, -10, 0], yawDeg: 90 } },
        physics: { accuracy: 'precise', stepMs: 1 },
        disconnect: [{ instance: 'imu', contact: 'SDA' }],
        paths: [
          {
            id: 'p1',
            kind: 'tape',
            pointsMm: [
              [0, 0, 0],
              [100, 0, 0],
            ],
          },
        ],
      },
      resolve,
    );

    expect(source.instances[0]!.properties).toEqual({ gain: 1 });
    expect(source.connections).toHaveLength(1);
    expect(overridden.instances[0]!.properties).toEqual({ gain: 2.5 });
    expect(overridden.instances[0]!.pose?.positionMm).toEqual([15, 10, 30]);
    expect(overridden.instances[0]!.pose?.orientation[1]).toBeCloseTo(Math.SQRT1_2, 6);
    expect(overridden.connections).toHaveLength(0);
    expect(overridden.physics?.accuracy).toBe('precise');
    expect(overridden.paths).toHaveLength(1);
  });

  it('rejects root initialPoses on mounted children and unmatched disconnects', () => {
    const source = makeDoc();
    expect(() =>
      applyScene3DOverrides(source, { initialPoses: { imu: { offsetMm: [1, 0, 0] } } }, resolve),
    ).toThrow(/mounted as a child/);
    expect(() =>
      applyScene3DOverrides(source, { disconnect: [{ contact: 'MISSING' }] }, resolve),
    ).toThrow(/matched no connections/);
  });
});
