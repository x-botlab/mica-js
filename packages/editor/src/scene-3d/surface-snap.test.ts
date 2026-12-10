import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Mesh,
  MeshBasicMaterial,
  Quaternion,
  Raycaster,
  Vector3,
} from 'three';
import { describe, expect, it, vi } from 'vitest';
import type { View3DPlacement } from '@mica-js/sdk/view3d';
import { RenderScene } from './render-scene';
import {
  buildSurfaceSnapTargets,
  canAutoMountInstance,
  collectExcludedInstances,
  computeInstanceLocalBox,
  computeSnappedPose,
  findSurfaceSnapHit,
  findSurfaceSnapHitFromIndex,
} from './surface-snap';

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

function addBoxMesh(
  scene: RenderScene,
  instanceId: string,
  bodyId: string,
  width: number,
  height: number,
  depth: number,
  centerOffsetY = 0,
): Mesh {
  const geom = new BoxGeometry(width, height, depth);
  const mesh = new Mesh(geom, new MeshBasicMaterial());
  mesh.position.y = centerOffsetY;
  scene.frame(instanceId, bodyId)?.add(mesh);
  return mesh;
}

describe('surface-snap', () => {
  it('distinguishes fixed-base assemblies (including robotic arms) from dynamic-root instances', () => {
    expect(canAutoMountInstance(undefined)).toBe(false);

    // Pure fixed PCB
    expect(
      canAutoMountInstance(
        makePlacement('pcb', {
          bodies: [
            { id: 'pcb', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
          ],
        }),
      ),
    ).toBe(true);

    // Robotic arm: fixed base + dynamic arm link via joint -> still auto-mounts
    expect(
      canAutoMountInstance(
        makePlacement('arm', {
          bodies: [
            { id: 'base', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
            {
              id: 'link1',
              kind: 'dynamic',
              pose: { positionMm: [0, 20, 0], orientation: IDENTITY },
            },
          ],
          joints: [
            {
              id: 'j1',
              kind: 'hinge',
              parentBody: 'base',
              childBody: 'link1',
              localPose: { positionMm: [0, 10, 0], orientation: IDENTITY },
            },
          ],
        }),
      ),
    ).toBe(true);

    // Mobile chassis / cargo block with dynamic root -> pose-only snap
    expect(
      canAutoMountInstance(
        makePlacement('chassis', {
          bodies: [
            {
              id: 'frame',
              kind: 'dynamic',
              pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
            },
          ],
        }),
      ),
    ).toBe(false);
  });

  it('excludes moving instance and recursively mounted descendants from snap raycasts', () => {
    const scene = new RenderScene(vi.fn());
    scene.place(
      makePlacement('arm', {
        bodies: [
          { id: 'base', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
        ],
      }),
    );
    scene.place(
      makePlacement('gripper', {
        mount: {
          child: 'gripper',
          parent: { instance: 'arm', body: 'base' },
          localPose: { positionMm: [0, 10, 0], orientation: IDENTITY },
        },
        bodies: [
          { id: 'palm', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
        ],
      }),
    );
    scene.place(
      makePlacement('sensor', {
        mount: {
          child: 'sensor',
          parent: { instance: 'gripper', body: 'palm' },
          localPose: { positionMm: [0, 5, 0], orientation: IDENTITY },
        },
        bodies: [
          { id: 'pcb', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
        ],
      }),
    );
    scene.place(
      makePlacement('table', {
        bodies: [
          { id: 'top', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
        ],
      }),
    );

    const excluded = collectExcludedInstances(scene, 'arm');
    expect(excluded).toEqual(new Set(['arm', 'gripper', 'sensor']));
    scene.dispose();
  });

  it('snaps flush on horizontal and vertical surfaces and along single axes without penetration', () => {
    const scene = new RenderScene(vi.fn());

    // Fixed sensor whose origin is centered (box y = -5..+5)
    scene.place(
      makePlacement('cube', {
        bodies: [
          { id: 'body', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
        ],
      }),
    );
    addBoxMesh(scene, 'cube', 'body', 10, 10, 10, 0);

    // Fixed board whose bottom sits at local y = 0 (box y = 0..4)
    scene.place(
      makePlacement('board', {
        bodies: [
          { id: 'pcb', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
        ],
      }),
    );
    addBoxMesh(scene, 'board', 'pcb', 20, 4, 20, 2);

    scene.place(
      makePlacement('wall', {
        bodies: [
          { id: 'base', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
        ],
      }),
    );

    const cubeBox = computeInstanceLocalBox(scene, 'cube');
    expect(cubeBox.min.y).toBeCloseTo(-5, 4);
    expect(cubeBox.max.y).toBeCloseTo(5, 4);

    // 1. Snap centered cube onto top of y = 20 surface -> y = 25
    const topRes = computeSnappedPose({
      scene,
      movingId: 'cube',
      localBox: cubeBox,
      startWorldPosition: new Vector3(0, 50, 0),
      startWorldQuaternion: new Quaternion(),
      hit: {
        targetInstanceId: 'wall',
        targetBodyId: 'base',
        pointWorld: new Vector3(12, 20, 4),
        normalWorld: new Vector3(0, 1, 0),
        isFloor: false,
      },
      alignNormal: true,
    });
    expect(topRes.worldPosition.toArray()).toEqual([12, 25, 4]);
    expect(topRes.autoMount).toBe(true);
    expect(topRes.mountParent).toEqual({ instance: 'wall', body: 'base' });

    // 2. Snap bottom-origin board onto top of y = 20 surface -> y = 20
    const boardBox = computeInstanceLocalBox(scene, 'board');
    const boardRes = computeSnappedPose({
      scene,
      movingId: 'board',
      localBox: boardBox,
      startWorldPosition: new Vector3(0, 50, 0),
      startWorldQuaternion: new Quaternion(),
      hit: {
        targetInstanceId: 'wall',
        targetBodyId: 'base',
        pointWorld: new Vector3(0, 20, 0),
        normalWorld: new Vector3(0, 1, 0),
        isFloor: false,
      },
      alignNormal: true,
    });
    expect(boardRes.worldPosition.y).toBeCloseTo(20, 4);

    // 3. Snap centered cube onto vertical +X wall at x = 100 -> local +Y aligns to +X, center at x = 105
    const wallRes = computeSnappedPose({
      scene,
      movingId: 'cube',
      localBox: cubeBox,
      startWorldPosition: new Vector3(0, 10, 0),
      startWorldQuaternion: new Quaternion(),
      hit: {
        targetInstanceId: 'wall',
        targetBodyId: 'base',
        pointWorld: new Vector3(100, 30, 0),
        normalWorld: new Vector3(1, 0, 0),
        isFloor: false,
      },
      alignNormal: true,
    });
    expect(wallRes.worldPosition.x).toBeCloseTo(105, 4);
    expect(wallRes.worldPosition.y).toBeCloseTo(30, 4);
    const alignedUp = new Vector3(0, 1, 0).applyQuaternion(wallRes.worldQuaternion);
    expect(alignedUp.x).toBeCloseTo(1, 5);
    expect(alignedUp.y).toBeCloseTo(0, 5);

    // 4. Single-axis Y drag of 45deg rotated cube keeps rotation and places lowest corner at y = 20
    const rotZ45 = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), Math.PI / 4);
    const axisRes = computeSnappedPose({
      scene,
      movingId: 'cube',
      localBox: cubeBox,
      startWorldPosition: new Vector3(5, 80, -3),
      startWorldQuaternion: rotZ45,
      hit: {
        targetInstanceId: 'wall',
        targetBodyId: 'base',
        pointWorld: new Vector3(25, 20, 12),
        normalWorld: new Vector3(0, 1, 0),
        isFloor: false,
      },
      alignNormal: false,
      constrainAxis: 'Y',
    });
    expect(axisRes.worldPosition.x).toBeCloseTo(5, 5);
    expect(axisRes.worldPosition.z).toBeCloseTo(-3, 5);
    expect(axisRes.worldPosition.y).toBeCloseTo(20 + 5 * Math.SQRT2, 4);
    expect(axisRes.worldQuaternion.angleTo(rotZ45)).toBeCloseTo(0, 5);

    scene.dispose();
  });

  it('finds mesh hits ignoring self/children and falls back to world floor plane', () => {
    const scene = new RenderScene(vi.fn());

    scene.place(
      makePlacement('target', {
        pose: { positionMm: [0, 5, 0], orientation: IDENTITY },
        bodies: [
          { id: 'top', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
        ],
      }),
    );
    addBoxMesh(scene, 'target', 'top', 40, 10, 40, 0); // occupies y = 0..10

    scene.place(
      makePlacement('mover', {
        pose: { positionMm: [0, 20, 0], orientation: IDENTITY },
        bodies: [
          {
            id: 'chassis',
            kind: 'dynamic',
            pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
          },
        ],
      }),
    );
    addBoxMesh(scene, 'mover', 'chassis', 10, 10, 10, 0);

    // Mounted child directly in the ray path between camera and target must be ignored
    scene.place(
      makePlacement('mover-child', {
        mount: {
          child: 'mover-child',
          parent: { instance: 'mover', body: 'chassis' },
          localPose: { positionMm: [0, -10, 0], orientation: IDENTITY },
        },
        bodies: [
          { id: 'sensor', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
        ],
      }),
    );
    addBoxMesh(scene, 'mover-child', 'sensor', 100, 2, 100, 0);

    // Ray downward at (0, 100, 0) passes through mover & mover-child and hits target top face at y=10
    const downRay = new Raycaster(new Vector3(0, 100, 0), new Vector3(0, -1, 0));
    const meshHit = findSurfaceSnapHit(scene, downRay, 'mover', -5);
    expect(meshHit).toBeDefined();
    expect(meshHit!.isFloor).toBe(false);
    expect(meshHit!.targetInstanceId).toBe('target');
    expect(meshHit!.targetBodyId).toBe('top');
    expect(meshHit!.pointWorld.y).toBeCloseTo(10, 4);
    expect(meshHit!.normalWorld.y).toBeCloseTo(1, 5);

    // Dynamic-root mover snapping to target must NOT autoMount
    const moverRes = computeSnappedPose({
      scene,
      movingId: 'mover',
      localBox: computeInstanceLocalBox(scene, 'mover'),
      startWorldPosition: new Vector3(0, 20, 0),
      startWorldQuaternion: new Quaternion(),
      hit: meshHit!,
      alignNormal: true,
    });
    expect(moverRes.autoMount).toBe(false);
    expect(moverRes.mountParent).toBeUndefined();

    // Ray away from any mesh falls back to floor plane y = -5
    const missRay = new Raycaster(new Vector3(500, 100, 500), new Vector3(0, -1, 0));
    const floorHit = findSurfaceSnapHit(scene, missRay, 'mover', -5);
    expect(floorHit).toBeDefined();
    expect(floorHit!.isFloor).toBe(true);
    expect(floorHit!.targetInstanceId).toBeUndefined();
    expect(floorHit!.pointWorld.toArray()).toEqual([500, -5, 500]);
    expect(floorHit!.normalWorld.toArray()).toEqual([0, 1, 0]);

    scene.dispose();
  });

  it('uses fast analytical OBB intersection for high-poly GLB meshes and stays fast across 60 raycasts', () => {
    const scene = new RenderScene(vi.fn());

    scene.place(
      makePlacement('dense-board', {
        pose: { positionMm: [10, 20, -5], orientation: IDENTITY },
        bodies: [
          { id: 'pcb', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
        ],
      }),
    );

    // Build a 25,000-triangle unindexed mesh occupying local x=-30..30, y=-2..2, z=-20..20
    const triCount = 25_000;
    const positions = new Float32Array(triCount * 9);
    for (let i = 0; i < triCount; i += 1) {
      const base = i * 9;
      positions[base] = -30 + (i % 60);
      positions[base + 1] = i % 2 === 0 ? -2 : 2;
      positions[base + 2] = -20 + ((i >> 6) % 40);
      positions[base + 3] = positions[base]! + 0.5;
      positions[base + 4] = positions[base + 1]!;
      positions[base + 5] = positions[base + 2]!;
      positions[base + 6] = positions[base]!;
      positions[base + 7] = positions[base + 1]!;
      positions[base + 8] = positions[base + 2]! + 0.5;
    }
    const denseGeom = new BufferGeometry();
    denseGeom.setAttribute('position', new BufferAttribute(positions, 3));
    denseGeom.computeBoundingBox();
    const denseMesh = new Mesh(denseGeom, new MeshBasicMaterial());
    const interceptSpy = vi.spyOn(denseMesh, 'raycast');
    scene.frame('dense-board', 'pcb')!.add(denseMesh);

    scene.place(
      makePlacement('sensor', {
        bodies: [
          { id: 'imu', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
        ],
      }),
    );
    addBoxMesh(scene, 'sensor', 'imu', 8, 4, 8, 2);

    const index = buildSurfaceSnapTargets(scene, 'sensor');
    const ray = new Raycaster(new Vector3(15, 200, -5), new Vector3(0, -1, 0));

    const start = performance.now();
    let hit;
    for (let i = 0; i < 60; i += 1) {
      hit = findSurfaceSnapHitFromIndex(index, ray, 0);
    }
    const elapsedMs = performance.now() - start;
    console.info(`[perf] snap 60 raycasts against 25k-tri mesh: ${elapsedMs.toFixed(2)} ms`);

    // Triangle-level raycast is bypassed on dense mesh; analytical OBB top face is at y = 20 + 2 = 22
    expect(interceptSpy).not.toHaveBeenCalled();
    expect(hit).toBeDefined();
    expect(hit!.targetInstanceId).toBe('dense-board');
    expect(hit!.targetBodyId).toBe('pcb');
    expect(hit!.pointWorld.y).toBeCloseTo(22, 4);
    expect(hit!.normalWorld.toArray()).toEqual([0, 1, 0]);
    expect(elapsedMs).toBeLessThan(100);

    scene.dispose();
  });
});
