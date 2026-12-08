import { BoxGeometry, Mesh, MeshBasicMaterial, Quaternion, Vector3 } from 'three';
import { describe, expect, it, vi } from 'vitest';
import type { View3DPlacement } from '@mica-js/sdk/view3d';
import { RenderScene } from './render-scene';

const IDENTITY = [0, 0, 0, 1] as const;

function makePlacement(
  instanceId: string,
  overrides: Partial<View3DPlacement> = {},
): View3DPlacement {
  return {
    instanceId,
    pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
    mount: undefined,
    bodies: [],
    colliders: [],
    joints: [],
    actuators: [],
    connectors: [],
    contacts: [],
    snapSurfaces: [],
    sampleRays: [],
    imus: [],
    encoders: [],
    contactSensors: [],
    ...overrides,
  };
}

describe('RenderScene.applyBodyPoses', () => {
  it('updates dynamic body world poses, carries mounted child instances, and avoids scale drift', () => {
    const invalidate = vi.fn();
    const scene = new RenderScene(invalidate);

    try {
      scene.place(
        makePlacement('chassis-1', {
          pose: { positionMm: [10, 0, 0], orientation: IDENTITY },
          bodies: [
            {
              id: 'base',
              kind: 'dynamic',
              massKg: 1,
              pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
            },
          ],
        }),
      );

      scene.place(
        makePlacement('payload-1', {
          mount: {
            child: 'payload-1',
            parent: { instance: 'chassis-1', body: 'base' },
            localPose: { positionMm: [0, 20, 0], orientation: IDENTITY },
          },
          bodies: [],
        }),
      );

      invalidate.mockClear();

      // Rotate chassis/base +90 deg around +Z (sends local [0, 20, 0] to [-20, 0, 0])
      // and move its world origin to [120, 50, -30].
      const qz90 = Math.SQRT1_2;
      const bodyPoses = new Float32Array([120, 50, -30, 0, 0, qz90, qz90]);

      scene.applyBodyPoses({ bodyPoses }, [{ instanceId: 'chassis-1', bodyId: 'base' }]);

      expect(invalidate).toHaveBeenCalledTimes(1);

      const baseGroup = scene.frame('chassis-1', 'base')!;
      expect(baseGroup.scale.x).toBe(1);
      expect(baseGroup.scale.y).toBe(1);
      expect(baseGroup.scale.z).toBe(1);

      const baseWorldPos = new Vector3();
      const baseWorldQuat = new Quaternion();
      baseGroup.getWorldPosition(baseWorldPos);
      baseGroup.getWorldQuaternion(baseWorldQuat);
      expect(baseWorldPos.x).toBeCloseTo(120, 4);
      expect(baseWorldPos.y).toBeCloseTo(50, 4);
      expect(baseWorldPos.z).toBeCloseTo(-30, 4);
      expect(baseWorldQuat.z).toBeCloseTo(qz90, 5);
      expect(baseWorldQuat.w).toBeCloseTo(qz90, 5);

      const childGroup = scene.instance('payload-1')!;
      const childWorldPos = new Vector3();
      const childWorldQuat = new Quaternion();
      childGroup.getWorldPosition(childWorldPos);
      childGroup.getWorldQuaternion(childWorldQuat);
      expect(childWorldPos.x).toBeCloseTo(100, 4);
      expect(childWorldPos.y).toBeCloseTo(50, 4);
      expect(childWorldPos.z).toBeCloseTo(-30, 4);
      expect(childWorldQuat.z).toBeCloseTo(qz90, 5);
      expect(childWorldQuat.w).toBeCloseTo(qz90, 5);
    } finally {
      scene.dispose();
    }
  });
});

describe('RenderScene.instanceBoundingBox', () => {
  it('excludes mounted child instances from the parent instance bounding box', () => {
    const scene = new RenderScene(vi.fn());

    try {
      scene.place(
        makePlacement('probe-1', { pose: { positionMm: [0, 0, 0], orientation: IDENTITY } }),
      );
      scene.place(
        makePlacement('board-1', {
          mount: {
            child: 'board-1',
            parent: { instance: 'probe-1' },
            localPose: { positionMm: [0, 80, 100], orientation: IDENTITY },
          },
        }),
      );

      const probeRoot = scene.instance('probe-1')!;
      probeRoot.add(new Mesh(new BoxGeometry(10, 8, 12), new MeshBasicMaterial()));

      const boardRoot = scene.instance('board-1')!;
      boardRoot.add(new Mesh(new BoxGeometry(50, 2, 22), new MeshBasicMaterial()));

      const probeBox = scene.instanceBoundingBox('probe-1');
      expect(probeBox.min.x).toBeCloseTo(-5, 4);
      expect(probeBox.max.x).toBeCloseTo(5, 4);
      expect(probeBox.min.y).toBeCloseTo(-4, 4);
      expect(probeBox.max.y).toBeCloseTo(4, 4);
      expect(probeBox.min.z).toBeCloseTo(-6, 4);
      expect(probeBox.max.z).toBeCloseTo(6, 4);

      const boardBox = scene.instanceBoundingBox('board-1');
      expect(boardBox.min.x).toBeCloseTo(-25, 4);
      expect(boardBox.max.x).toBeCloseTo(25, 4);
      expect(boardBox.min.y).toBeCloseTo(79, 4);
      expect(boardBox.max.y).toBeCloseTo(81, 4);
      expect(boardBox.min.z).toBeCloseTo(89, 4);
      expect(boardBox.max.z).toBeCloseTo(111, 4);
    } finally {
      scene.dispose();
    }
  });
});
