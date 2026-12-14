import { describe, expect, it } from 'vitest';
import { openScene3D, type Scene3DDocument, type Scene3DPose } from '@mica-js/document/scene-3d';
import {
  changeMount,
  copySubtree,
  fromRotationDegrees,
  getPose,
  pasteSubtree,
  removeInstanceProperty,
  removeInstances,
  rotateInstancesY,
  rotationDegrees,
  topSelectedIds,
  withPose,
} from './editing';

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

  it('copies & pastes subtrees with regenerated UUIDs, unique names, remapped mounts/wires, and no external wires', () => {
    const chassisId = '11111111-1111-4111-8111-111111111111';
    const boardId = '22222222-2222-4222-8222-222222222222';
    const extId = '33333333-3333-4333-8333-333333333333';
    const wireInternalId = '44444444-4444-4444-8444-444444444444';
    const wireExternalId = '55555555-5555-4555-8555-555555555555';
    const doc: Scene3DDocument = {
      version: 2,
      dependencies: sampleDocument().dependencies,
      instances: [
        {
          id: chassisId,
          device: 'demo:chassis',
          name: '底盘',
          pose: { positionMm: [10, 0, 10], orientation: [0, 0, 0, 1] },
        },
        { id: boardId, device: 'demo:stm32', name: '主控', properties: { clockMhz: 72 } },
        {
          id: extId,
          device: 'demo:stm32',
          name: '外部模块',
          pose: { positionMm: [100, 0, 0], orientation: [0, 0, 0, 1] },
        },
      ],
      mounts: [
        {
          child: boardId,
          parent: { instance: chassisId, body: 'deck' },
          localPose: { positionMm: [0, 5, 0], orientation: [0, 0, 0, 1] },
        },
      ],
      connections: [
        {
          id: wireInternalId,
          from: { instance: chassisId, contact: 'vcc' },
          to: { instance: boardId, contact: 'vin' },
        },
        {
          id: wireExternalId,
          from: { instance: boardId, contact: 'tx' },
          to: { instance: extId, contact: 'rx' },
        },
      ],
    };

    // Selecting both parent and child does not duplicate the child twice.
    expect(topSelectedIds(doc, [chassisId, boardId])).toEqual([chassisId]);
    const copied = copySubtree(doc, [chassisId, boardId]);
    expect(copied).toBeDefined();
    expect(copied!.instances.map((i) => i.id)).toEqual([chassisId, boardId]);
    expect(copied!.connections.map((c) => c.id)).toEqual([wireInternalId]);

    let seq = 100;
    const pasted = pasteSubtree(doc, copied!, {
      newId: () => `aaaaaaaa-aaaa-4aaa-8aaa-${String(++seq).padStart(12, '0')}`,
    });
    expect(pasted.pastedRootIds).toHaveLength(1);
    expect(pasted.pastedIds).toHaveLength(2);
    const [newChassisId, newBoardId] = pasted.pastedIds as [string, string];
    expect(newChassisId).not.toBe(chassisId);
    expect(newBoardId).not.toBe(boardId);
    const newChassis = pasted.document.instances.find((i) => i.id === newChassisId)!;
    const newBoard = pasted.document.instances.find((i) => i.id === newBoardId)!;
    expect(newChassis.name).toBe('底盘 2');
    expect(newBoard.name).toBe('主控 2');
    expect(newChassis.pose?.positionMm).toEqual([30, 0, 30]);
    expect(pasted.document.mounts).toContainEqual({
      child: newBoardId,
      parent: { instance: newChassisId, body: 'deck' },
      localPose: { positionMm: [0, 5, 0], orientation: [0, 0, 0, 1] },
    });
    // Internal connection was cloned & remapped; external connection was NOT duplicated.
    expect(pasted.document.connections).toHaveLength(3);
    const clonedWire = pasted.document.connections[2]!;
    expect(clonedWire.id).not.toBe(wireInternalId);
    expect(clonedWire.from).toEqual({ instance: newChassisId, contact: 'vcc' });
    expect(clonedWire.to).toEqual({ instance: newBoardId, contact: 'vin' });
    // Resulting document passes strict schema validation.
    expect(openScene3D(pasted.document).ok).toBe(true);

    // Pasting a child subtree preserves external parent if present, or detaches to world pose if parent deleted.
    const boardOnly = copySubtree(doc, [boardId])!;
    const docWithoutChassis = removeInstances(doc, [chassisId]);
    const detachedPaste = pasteSubtree(docWithoutChassis, boardOnly);
    const orphanedCloneId = detachedPaste.pastedRootIds[0]!;
    expect(detachedPaste.document.mounts.some((m) => m.child === orphanedCloneId)).toBe(false);
    expect(
      detachedPaste.document.instances.find((i) => i.id === orphanedCloneId)?.pose?.positionMm,
    ).toEqual([30, 5, 30]);
  });

  it('removes property override cleanly and rotates multiple top-level instances around XZ centroid', () => {
    const doc: Scene3DDocument = {
      version: 2,
      dependencies: sampleDocument().dependencies,
      instances: [
        {
          id: 'a',
          device: 'demo:chassis',
          properties: { gain: 2 },
          pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] },
        },
        {
          id: 'b',
          device: 'demo:stm32',
          properties: { gain: 3, baud: 9600 },
          pose: { positionMm: [20, 5, 0], orientation: [0, 0, 0, 1] },
        },
        {
          id: 'child',
          device: 'demo:stm32',
        },
      ],
      mounts: [
        {
          child: 'child',
          parent: { instance: 'a' },
          localPose: { positionMm: [4, 0, 0], orientation: [0, 0, 0, 1] },
        },
      ],
      connections: [],
    };

    const removedLast = removeInstanceProperty(doc, 'a', 'gain');
    expect(removedLast.instances.find((i) => i.id === 'a')?.properties).toBeUndefined();
    const removedOne = removeInstanceProperty(doc, 'b', 'gain');
    expect(removedOne.instances.find((i) => i.id === 'b')?.properties).toEqual({ baud: 9600 });

    // Centroid between (0, 0) and (20, 0) is (10, 0); +90 deg Y moves a(0,0)->(10, 10) and b(20,0)->(10, -10).
    // Child is mounted to 'a', so it must NOT be double-rotated!
    const rotated = rotateInstancesY(doc, ['a', 'b', 'child'], 90);
    const poseA = getPose(rotated, 'a');
    const poseB = getPose(rotated, 'b');
    const poseChild = getPose(rotated, 'child');
    expect(poseA.positionMm[0]).toBeCloseTo(10, 4);
    expect(poseA.positionMm[2]).toBeCloseTo(10, 4);
    expect(rotationDegrees(poseA)[1]).toBeCloseTo(90, 4);
    expect(poseB.positionMm[0]).toBeCloseTo(10, 4);
    expect(poseB.positionMm[1]).toBeCloseTo(5, 4);
    expect(poseB.positionMm[2]).toBeCloseTo(-10, 4);
    expect(rotationDegrees(poseB)[1]).toBeCloseTo(90, 4);
    expect(poseChild.positionMm).toEqual([4, 0, 0]);
  });

  it('prunes deleted instance references from document.editor when removing instances', () => {
    const base = sampleDocument();
    const withEditor: Scene3DDocument = {
      ...base,
      instances: [...base.instances, { id: 'c', device: 'demo:stm32', pose: IDENTITY }],
      editor: {
        camera: { mode: 'perspective', targetMm: [0, 0, 0], positionMm: [100, 100, 100] },
        screens: [
          { instance: 'a', screen: 'oled', location: 'floating' },
          { instance: 'c', screen: 'lcd', location: 'sidebar', collapsed: true },
        ],
        cameraPreview: { enabled: true, mode: 'single', camera: { instance: 'a', id: 'cam0' } },
      },
    };

    const afterDeleteA = removeInstances(withEditor, ['a']);
    expect(afterDeleteA.editor).toEqual({
      camera: { mode: 'perspective', targetMm: [0, 0, 0], positionMm: [100, 100, 100] },
      screens: [{ instance: 'c', screen: 'lcd', location: 'sidebar', collapsed: true }],
      cameraPreview: { enabled: true, mode: 'single' },
    });
    expect(openScene3D(afterDeleteA).ok).toBe(true);

    const bare: Scene3DDocument = {
      ...base,
      editor: {
        screens: [{ instance: 'a', screen: 'oled', location: 'floating' }],
      },
    };
    const afterDeleteAll = removeInstances(bare, ['a']);
    expect(afterDeleteAll.editor).toBeUndefined();
    expect(openScene3D(afterDeleteAll).ok).toBe(true);
  });
});
