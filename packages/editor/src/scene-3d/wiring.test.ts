import { Box3, Mesh, Quaternion, Vector3, type Curve } from 'three';
import { describe, expect, it } from 'vitest';
import type { View3DPlacement } from '@mica-js/sdk/view3d';
import { RenderScene } from './render-scene';
import { buildWirePath, shiftSegment, WiringLayer } from './wiring';

const from = { position: new Vector3(0, 0, 0), normal: new Vector3(0, 0, 1) };
const to = { position: new Vector3(100, 0, 0), normal: new Vector3(0, 0, 1) };
const obstacle = {
  instance: 'block',
  box: new Box3(new Vector3(40, -10, -20), new Vector3(60, 20, 20)),
};

function sample(curve: Curve<Vector3>, count: number): Vector3[] {
  return Array.from({ length: count + 1 }, (_, index) => curve.getPointAt(index / count));
}

describe('wire routing', () => {
  it('lifts a right-angle route above obstacles and keeps both ends fixed', () => {
    const curve = buildWirePath(from, to, 'route-1', 100, [obstacle], 'a', 'b');
    for (const point of sample(curve, 400)) {
      if (point.x <= 40 || point.x >= 60 || point.z <= -20 || point.z >= 20) continue;
      expect(point.y).toBeGreaterThanOrEqual(20);
    }
    expect(curve.getPointAt(0).distanceTo(from.position)).toBeLessThan(0.01);
    expect(curve.getPointAt(1).distanceTo(to.position)).toBeLessThan(0.01);
  });

  it('runs horizontal legs along one height instead of sagging', () => {
    const curve = buildWirePath(from, to, 'route-2', 100, [], 'a', 'b');
    const middle = sample(curve, 400)
      .filter((point) => point.x > 3 && point.x < 97)
      .map((point) => point.y);
    expect(middle.length).toBeGreaterThan(0);
    for (const height of middle) expect(height).toBeCloseTo(middle[0] ?? 0, 2);
    expect(middle[0]).toBeGreaterThan(0);
  });

  it('passes under a floating obstacle instead of climbing over it', () => {
    const floating = {
      instance: 'block',
      box: new Box3(new Vector3(40, 100, -20), new Vector3(60, 140, 20)),
    };
    const curve = buildWirePath(from, to, 'route-3', 100, [floating], 'a', 'b');
    expect(curve.getPointAt(0.5).y).toBeLessThan(100);
  });

  it('keeps every manual waypoint and skips automatic avoidance', () => {
    const waypoints = [new Vector3(20, 30, 10), new Vector3(60, 30, 10)];
    const tall = {
      instance: 'block',
      box: new Box3(new Vector3(40, -10, -20), new Vector3(60, 60, 20)),
    };
    const curve = buildWirePath(from, to, 'route-4', 100, [tall], 'a', 'b', waypoints);
    const points = sample(curve, 600);
    for (const waypoint of waypoints)
      expect(Math.min(...points.map((point) => point.distanceTo(waypoint)))).toBeLessThan(2.5);
    expect(Math.max(...points.map((point) => point.y))).toBeLessThan(40);
    expect(curve.getPointAt(0).distanceTo(from.position)).toBeLessThan(0.01);
    expect(curve.getPointAt(1).distanceTo(to.position)).toBeLessThan(0.01);
  });

  it('folds offsets smaller than the minimum plane width', () => {
    const waypoints = [new Vector3(20, 30, 10), new Vector3(60, 32, 10)];
    const curve = buildWirePath(from, to, 'route-5', 100, [], 'a', 'b', waypoints);
    const middle = sample(curve, 400)
      .filter((point) => point.x > 5 && point.x < 55)
      .map((point) => point.y);
    expect(middle.length).toBeGreaterThan(0);
    for (const height of middle) expect(height).toBeCloseTo(middle[0] ?? 0, 1);
  });

  it('keeps offsets wider than the minimum plane width', () => {
    const waypoints = [new Vector3(20, 30, 10), new Vector3(60, 40, 10)];
    const curve = buildWirePath(from, to, 'route-6', 100, [], 'a', 'b', waypoints);
    const middle = sample(curve, 400)
      .filter((point) => point.x > 5 && point.x < 95)
      .map((point) => point.y);
    expect(Math.max(...middle) - Math.min(...middle)).toBeGreaterThan(5);
  });
});

describe('segment dragging', () => {
  const corners = [
    new Vector3(0, 0, 0),
    new Vector3(0, 0, 10),
    new Vector3(10, 0, 10),
    new Vector3(10, 0, 20),
    new Vector3(0, 0, 20),
  ];

  it('moves a segment and absorbs the offset into parallel neighbours', () => {
    const moved = shiftSegment(corners, 1, 'z', 5);
    expect(moved?.map((point) => point.toArray())).toEqual([
      [0, 0, 0],
      [0, 0, 15],
      [10, 0, 15],
      [10, 0, 20],
      [0, 0, 20],
    ]);
  });

  it('inserts elbows when perpendicular neighbours cannot absorb the offset', () => {
    const shape = [
      new Vector3(0, 0, 0),
      new Vector3(10, 0, 0),
      new Vector3(10, 5, 0),
      new Vector3(10, 5, 10),
      new Vector3(0, 5, 10),
    ];
    const moved = shiftSegment(shape, 2, 'x', 3);
    expect(moved?.map((point) => point.toArray())).toEqual([
      [0, 0, 0],
      [10, 0, 0],
      [10, 5, 0],
      [13, 5, 0],
      [13, 5, 10],
      [0, 5, 10],
    ]);
  });

  it('inserts a node on both sides of a drag that has no parallel neighbour', () => {
    const shape = [
      new Vector3(0, 0, 0),
      new Vector3(0, 0, 10),
      new Vector3(10, 0, 10),
      new Vector3(10, 0, 20),
    ];
    const moved = shiftSegment(shape, 1, 'y', 5);
    expect(moved?.map((point) => point.toArray())).toEqual([
      [0, 0, 0],
      [0, 0, 10],
      [0, 5, 10],
      [10, 5, 10],
      [10, 0, 10],
      [10, 0, 20],
    ]);
  });

  it('rejects a drag that would move a fixed pad', () => {
    expect(shiftSegment(corners, 0, 'x', 5)).toBeUndefined();
    expect(shiftSegment(corners, 1, 'x', 5)).toBeUndefined();
  });
});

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

    wiring.dispose();
    rigidOnly.dispose();
    scene.dispose();
  });
});
