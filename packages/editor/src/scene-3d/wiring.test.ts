import { Mesh, Quaternion, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import type { View3DPlacement } from '@mica-js/sdk/view3d';
import { RenderScene } from './render-scene';
import { WiringLayer } from './wiring';

function makePlacement(
  instanceId: string,
  overrides: Partial<View3DPlacement> = {},
): View3DPlacement {
  return {
    instanceId,
    pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] },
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

function boxMesh(id: string, body: string | undefined, hx: number, hy: number, hz: number) {
  const verticesMm = [
    [-hx, -hy, -hz],
    [hx, -hy, -hz],
    [hx, hy, -hz],
    [-hx, hy, -hz],
    [-hx, -hy, hz],
    [hx, -hy, hz],
    [hx, hy, hz],
    [-hx, hy, hz],
  ] as const;
  const triangles = [
    0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6, 0, 4, 5, 0, 5, 1, 1, 5, 6, 1, 6, 2, 2, 6, 7, 2, 7, 3, 3, 7,
    4, 3, 4, 0,
  ] as const;
  return {
    id,
    kind: 'mesh' as const,
    pose: { positionMm: [0, 0, 0] as const, orientation: [0, 0, 0, 1] as const },
    color: '#64748b',
    verticesMm,
    triangles,
    ...(body === undefined ? {} : { body }),
  };
}

describe('WiringLayer rigid assembly fast path', () => {
  it('tracks 14 same-assembly ribbon wires rigidly and isolates cross-body wires', () => {
    const scene = new RenderScene(() => {});
    const identity = [0, 0, 0, 1] as const;

    const addContacts = (prefix: string, count: number, y: number, z: number, body?: string) =>
      Array.from({ length: count }, (_, idx) => ({
        id: `${prefix}-${idx}`,
        positionMm: [-30 + idx * 4.5, y, z] as const,
        pinId: `${prefix}-${idx}`,
        ...(body === undefined ? {} : { body }),
      }));

    scene.place(
      makePlacement('chassis', {
        pose: { positionMm: [0, 34, 0], orientation: identity },
        bodies: [
          {
            id: 'frame',
            kind: 'dynamic',
            massKg: 1,
            pose: { positionMm: [0, 0, 0], orientation: identity },
          },
          {
            id: 'wheel',
            kind: 'dynamic',
            massKg: 0.2,
            pose: { positionMm: [0, -10, 0], orientation: identity },
          },
        ],
        contacts: addContacts('ch', 15, 20, -10, 'frame'),
      }),
    );
    scene.addMesh('chassis', boxMesh('chassis-box', 'frame', 60, 4, 25));

    scene.place(
      makePlacement('stm32', {
        pose: { positionMm: [-16, 65.5, 0], orientation: identity },
        mount: {
          child: 'stm32',
          parent: { instance: 'chassis', body: 'frame' },
          localPose: { positionMm: [-16, 65.5, 0], orientation: identity },
        },
        contacts: addContacts('mcu', 14, 4, 10),
      }),
    );
    scene.addMesh('stm32', boxMesh('stm32-box', undefined, 28, 2, 14));

    scene.place(
      makePlacement('probe', {
        pose: { positionMm: [90, 20, 0], orientation: identity },
        bodies: [
          {
            id: 'tip',
            kind: 'dynamic',
            massKg: 0.1,
            pose: { positionMm: [0, 0, 0], orientation: identity },
          },
        ],
        contacts: [{ id: 'p0', body: 'tip', positionMm: [0, 5, 0], pinId: 'p0' }],
      }),
    );
    scene.addMesh('probe', boxMesh('probe-box', 'tip', 10, 4, 10));

    const connections = [
      ...Array.from({ length: 14 }, (_, idx) => ({
        id: `wire-rigid-${idx}`,
        from: { instance: 'chassis', contact: `ch-${idx}` },
        to: { instance: 'stm32', contact: `mcu-${idx}` },
      })),
      {
        id: 'wire-cross',
        from: { instance: 'chassis', contact: 'ch-14' },
        to: { instance: 'probe', contact: 'p0' },
      },
    ];

    const wiring = new WiringLayer(() => {});
    wiring.setScene(scene, connections);
    expect(wiring.update(1 / 60)).toBe(false);

    // Move only chassis/frame rigidly to a 90° tilt + translation while keeping child fixed.
    const tilt = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), Math.PI / 2);
    const bodyOrder = [
      { instanceId: 'chassis', bodyId: 'frame' },
      { instanceId: 'chassis', bodyId: 'wheel' },
      { instanceId: 'probe', bodyId: 'tip' },
    ];
    const startMs = performance.now();
    for (let step = 1; step <= 60; step += 1) {
      const t = step / 60;
      const q = new Quaternion().slerpQuaternions(new Quaternion(), tilt, t);
      scene.applyBodyPoses(
        {
          bodyPoses: new Float32Array([
            t * 25,
            34,
            t * 40,
            q.x,
            q.y,
            q.z,
            q.w,
            0,
            24,
            0,
            0,
            0,
            0,
            1,
            90,
            20,
            0,
            0,
            0,
            0,
            1,
          ]),
        },
        bodyOrder,
      );
      wiring.update(1 / 60);
    }
    const elapsedMs = performance.now() - startMs;
    console.info(
      `[perf] wiring 60 moving frames (14 rigid + 1 cross-body): ${elapsedMs.toFixed(1)} ms`,
    );

    // Now test 60 purely rigid-attached moving frames (only the 14 assembly wires)
    const rigidOnly = new WiringLayer(() => {});
    rigidOnly.setScene(scene, connections.slice(0, 14));
    expect(rigidOnly.update(1 / 60)).toBe(false);
    const rigidStart = performance.now();
    for (let step = 1; step <= 60; step += 1) {
      const t = step / 60;
      const q = new Quaternion().slerpQuaternions(new Quaternion(), tilt, t);
      scene.applyBodyPoses(
        {
          bodyPoses: new Float32Array([
            t * 25,
            34 + Math.sin(t) * 2,
            t * 40,
            q.x,
            q.y,
            q.z,
            q.w,
            0,
            24,
            0,
            0,
            0,
            0,
            1,
            90,
            20,
            0,
            0,
            0,
            0,
            1,
          ]),
        },
        bodyOrder,
      );
      expect(rigidOnly.update(1 / 60)).toBe(false);
    }
    const rigidElapsedMs = performance.now() - rigidStart;
    console.info(
      `[perf] wiring 60 moving frames (14 rigid-attached): ${rigidElapsedMs.toFixed(1)} ms`,
    );
    expect(rigidElapsedMs).toBeLessThan(80);

    // Check transformed vertex start/end of wire 0 matches tilted contact world positions
    scene.root.updateWorldMatrix(true, true);
    const expectedFrom = new Vector3().setFromMatrixPosition(
      scene.contact('chassis', 'ch-0')!.matrixWorld,
    );
    const expectedTo = new Vector3().setFromMatrixPosition(
      scene.contact('stm32', 'mcu-0')!.matrixWorld,
    );
    const wireMesh0 = rigidOnly.root.children.find(
      (obj): obj is Mesh => obj instanceof Mesh && obj.userData['wiring']?.id === 'wire-rigid-0',
    )!;
    const posAttr = wireMesh0.geometry.getAttribute('position');
    const actualStart = new Vector3(posAttr.getX(0), posAttr.getY(0), posAttr.getZ(0)).applyMatrix4(
      wireMesh0.matrixWorld,
    );
    const lastIdx = posAttr.count - 1;
    const actualEnd = new Vector3(
      posAttr.getX(lastIdx),
      posAttr.getY(lastIdx),
      posAttr.getZ(lastIdx),
    ).applyMatrix4(wireMesh0.matrixWorld);
    expect(actualStart.distanceTo(expectedFrom)).toBeLessThan(1.0);
    expect(actualEnd.distanceTo(expectedTo)).toBeLessThan(1.0);

    // Moving the mounted child relative to chassis/frame must detach cleanly and re-solve
    const childRoot = scene.instance('stm32')!;
    childRoot.position.x += 18;
    childRoot.position.y += 12;
    scene.root.updateWorldMatrix(true, true);
    rigidOnly.update(1 / 60);
    const movedTo = new Vector3().setFromMatrixPosition(
      scene.contact('stm32', 'mcu-0')!.matrixWorld,
    );
    const afterEnd = new Vector3(
      posAttr.getX(lastIdx),
      posAttr.getY(lastIdx),
      posAttr.getZ(lastIdx),
    ).applyMatrix4(wireMesh0.matrixWorld);
    expect(afterEnd.distanceTo(movedTo)).toBeLessThan(1.0);

    const draft = wiring.draftRibbon(
      { position: new Vector3(-20, 40, 0), normal: new Vector3(0, 1, 0) },
      { position: new Vector3(20, 40, 0), normal: new Vector3(0, 1, 0) },
      [],
      'chassis',
      'stm32',
    );
    wiring.setDraft(draft);
    wiring.setDraft(undefined);

    wiring.dispose();
    rigidOnly.dispose();
    scene.dispose();
  });
});
