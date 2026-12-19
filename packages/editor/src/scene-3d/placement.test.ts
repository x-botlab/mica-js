import { BoxGeometry, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from 'three';
import { describe, expect, it, vi } from 'vitest';
import type { View3DPlacement } from '@mica-js/sdk/view3d';
import { findSnapPlacement, preparePlacementSnap } from './placement';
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

function addBox(
  scene: RenderScene,
  instanceId: string,
  bodyId: string,
  width: number,
  height: number,
  depth: number,
): void {
  const mesh = new Mesh(new BoxGeometry(width, height, depth), new MeshBasicMaterial());
  scene.frame(instanceId, bodyId)?.add(mesh);
}

function downwardRay(x: number, y: number, z: number): Raycaster {
  return new Raycaster(new Vector3(x, y, z), new Vector3(0, -1, 0));
}

function placeTarget(scene: RenderScene): void {
  scene.place(
    makePlacement('target', {
      pose: { positionMm: [0, 5, 0], orientation: IDENTITY },
      bodies: [
        { id: 'top', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
      ],
    }),
  );
  addBox(scene, 'target', 'top', 40, 10, 40);
}

describe('placement surface snapping', () => {
  it('snaps a fixed-base device onto a surface and resolves its mounted pose', () => {
    const scene = new RenderScene(vi.fn());
    placeTarget(scene);
    const ghost = new RenderScene(vi.fn());
    ghost.place(
      makePlacement('new', {
        bodies: [
          { id: 'pcb', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
        ],
      }),
    );
    addBox(ghost, 'new', 'pcb', 20, 4, 20);
    const context = preparePlacementSnap(scene, ghost, 'new');
    const result = findSnapPlacement(scene, ghost, 'new', context, downwardRay(12, 100, 4), 0);
    expect(result).toBeDefined();
    expect(result!.kind).toBe('snap');
    expect(result!.isFloor).toBe(false);
    expect(result!.targetInstanceId).toBe('target');
    expect(result!.targetBodyId).toBe('top');
    expect(result!.autoMount).toBe(true);
    expect(result!.parent).toEqual({ instance: 'target', body: 'top' });
    expect(result!.worldPose.positionMm[0]).toBeCloseTo(12, 4);
    expect(result!.worldPose.positionMm[1]).toBeCloseTo(12, 4);
    expect(result!.worldPose.positionMm[2]).toBeCloseTo(4, 4);
    expect(result!.pose.positionMm[0]).toBeCloseTo(12, 4);
    expect(result!.pose.positionMm[1]).toBeCloseTo(7, 4);
    expect(result!.pose.positionMm[2]).toBeCloseTo(4, 4);

    ghost.dispose();
    scene.dispose();
  });

  it('aligns a dynamic-root device without auto-mounting it', () => {
    const scene = new RenderScene(vi.fn());
    placeTarget(scene);
    const ghost = new RenderScene(vi.fn());
    ghost.place(
      makePlacement('rover', {
        bodies: [
          {
            id: 'chassis',
            kind: 'dynamic',
            pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
          },
        ],
      }),
    );
    addBox(ghost, 'rover', 'chassis', 10, 10, 10);
    const context = preparePlacementSnap(scene, ghost, 'rover');
    const result = findSnapPlacement(scene, ghost, 'rover', context, downwardRay(0, 100, 0), 0);
    expect(result).toBeDefined();
    expect(result!.kind).toBe('snap');
    expect(result!.targetInstanceId).toBe('target');
    expect(result!.autoMount).toBe(false);
    expect(result!.parent).toBeUndefined();
    expect(result!.worldPose.positionMm[1]).toBeCloseTo(15, 4);
    expect(result!.pose.positionMm[1]).toBeCloseTo(15, 4);

    ghost.dispose();
    scene.dispose();
  });

  it('falls back to the world floor as an unmounted root placement', () => {
    const scene = new RenderScene(vi.fn());
    placeTarget(scene);
    const ghost = new RenderScene(vi.fn());
    ghost.place(
      makePlacement('new', {
        bodies: [
          { id: 'pcb', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
        ],
      }),
    );
    addBox(ghost, 'new', 'pcb', 20, 4, 20);
    const context = preparePlacementSnap(scene, ghost, 'new');
    const result = findSnapPlacement(scene, ghost, 'new', context, downwardRay(500, 100, 500), 0);
    expect(result).toBeDefined();
    expect(result!.kind).toBe('free');
    expect(result!.isFloor).toBe(true);
    expect(result!.targetInstanceId).toBeUndefined();
    expect(result!.autoMount).toBe(false);
    expect(result!.parent).toBeUndefined();
    expect(result!.worldPose.positionMm[0]).toBeCloseTo(500, 4);
    expect(result!.worldPose.positionMm[1]).toBeCloseTo(2, 4);
    expect(result!.worldPose.positionMm[2]).toBeCloseTo(500, 4);
    expect(result!.pose).toEqual(result!.worldPose);

    ghost.dispose();
    scene.dispose();
  });
});
