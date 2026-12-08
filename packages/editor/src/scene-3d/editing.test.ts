import { describe, expect, it } from 'vitest';
import type { Scene3DDocument, Scene3DPose } from '@mica-js/document/scene-3d';
import { changeMount, fromRotationDegrees, getPose, rotationDegrees, withPose } from './editing';

const IDENTITY: Scene3DPose = { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] };

function sampleDocument(): Scene3DDocument {
  return {
    version: 2,
    dependencies: {
      'demo:chassis': { version: '1.0.0', integrity: `sha256:${'1'.repeat(64)}` },
      'demo:stm32': { version: '1.0.0', integrity: `sha256:${'2'.repeat(64)}` },
    },
    instances: [
      {
        id: 'chassis-1',
        device: 'demo:chassis',
        name: '底盘',
        pose: IDENTITY,
      },
      {
        id: 'board-1',
        device: 'demo:stm32',
        name: '主控板',
        properties: { clockMhz: 72 },
        pose: { positionMm: [10, 20, 30], orientation: [0, 0, 0, 1] },
      },
    ],
    mounts: [],
    connections: [],
  };
}

describe('scene-3d editing helpers', () => {
  it('preserves instance name and properties across mount, body re-mount, and detach', () => {
    const initial = sampleDocument();
    const mountedPose: Scene3DPose = { positionMm: [0, 5, 0], orientation: [0, 0, 0, 1] };

    const mountedToRoot = changeMount(initial, 'board-1', mountedPose, { instance: 'chassis-1' });
    const mountedBoard = mountedToRoot.instances.find(({ id }) => id === 'board-1');
    expect(mountedBoard).toEqual({
      id: 'board-1',
      device: 'demo:stm32',
      name: '主控板',
      properties: { clockMhz: 72 },
    });
    expect(mountedBoard?.pose).toBeUndefined();
    expect(mountedToRoot.mounts).toEqual([
      { child: 'board-1', parent: { instance: 'chassis-1' }, localPose: mountedPose },
    ]);

    const bodyPose: Scene3DPose = { positionMm: [1, 2, 3], orientation: [0, 0, 0, 1] };
    const mountedToBody = changeMount(mountedToRoot, 'board-1', bodyPose, {
      instance: 'chassis-1',
      body: 'deck',
    });
    expect(mountedToBody.instances.find(({ id }) => id === 'board-1')?.name).toBe('主控板');
    expect(mountedToBody.mounts).toEqual([
      {
        child: 'board-1',
        parent: { instance: 'chassis-1', body: 'deck' },
        localPose: bodyPose,
      },
    ]);

    const worldPose: Scene3DPose = { positionMm: [50, 10, 0], orientation: [0, 0, 0, 1] };
    const detached = changeMount(mountedToBody, 'board-1', worldPose);
    expect(detached.mounts).toEqual([]);
    expect(detached.instances.find(({ id }) => id === 'board-1')).toEqual({
      id: 'board-1',
      device: 'demo:stm32',
      name: '主控板',
      properties: { clockMhz: 72 },
      pose: worldPose,
    });
  });

  it('reads and updates poses for both root and mounted instances and round-trips Euler degrees', () => {
    const initial = sampleDocument();
    const nextPose: Scene3DPose = {
      positionMm: [12, 24, -8],
      orientation: fromRotationDegrees([0, 90, 0]),
    };

    const updatedRoot = withPose(initial, 'board-1', nextPose);
    expect(getPose(updatedRoot, 'board-1')).toEqual(nextPose);

    const mounted = changeMount(updatedRoot, 'board-1', IDENTITY, { instance: 'chassis-1' });
    const updatedMount = withPose(mounted, 'board-1', nextPose);
    expect(getPose(updatedMount, 'board-1')).toEqual(nextPose);

    const [rx, ry, rz] = rotationDegrees(nextPose);
    expect(rx).toBeCloseTo(0, 5);
    expect(ry).toBeCloseTo(90, 5);
    expect(rz).toBeCloseTo(0, 5);
  });
});
