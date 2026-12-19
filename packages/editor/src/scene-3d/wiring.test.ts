import { BoxGeometry, Mesh, MeshBasicMaterial, Quaternion, Raycaster, Vector3 } from 'three';
import { describe, expect, it, vi } from 'vitest';
import type { View3DPlacement } from '@mica-js/sdk/view3d';
import { RenderScene } from './render-scene';
import { RibbonWireSim } from './wire-ribbon';
import { WiringLayer, wireLateralBows } from './wiring';

const IDENTITY = [0, 0, 0, 1] as const;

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
    expect(rigidElapsedMs).toBeLessThan(250);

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

    wiring.updateDraft(
      { position: new Vector3(-20, 40, 0), normal: new Vector3(0, 1, 0) },
      { position: new Vector3(20, 40, 0), normal: new Vector3(0, 1, 0) },
      [],
      'chassis',
      'stm32',
    );
    wiring.updateDraft(
      { position: new Vector3(-20, 40, 0), normal: new Vector3(0, 1, 0) },
      { position: new Vector3(30, 40, 0), normal: new Vector3(0, 1, 0) },
      [],
      'chassis',
      'stm32',
    );
    wiring.clearDraft();

    wiring.dispose();
    rigidOnly.dispose();
    scene.dispose();
  });

  it('keeps wired mounted-board drag fast with 80+ static OBB parts via per-instance cache and broadphase', () => {
    const scene = new RenderScene(vi.fn());

    // Simulate balance-robot: 40 static parts on chassis + 35 static parts on stm32, plus 10-part mpu6050
    const chassisBody = {
      id: 'frame',
      kind: 'dynamic',
      pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
    } as const;
    const stmContacts = Array.from({ length: 14 }, (_, i) => ({
      id: `mcu-${i}`,
      body: 'pcb',
      positionMm: [(i - 7) * 2.5, 2, 0] as const,
      orientation: IDENTITY,
    }));
    const imuContacts = Array.from({ length: 4 }, (_, i) => ({
      id: `imu-${i}`,
      body: 'pcb',
      positionMm: [(i - 1.5) * 2.5, 1.5, 0] as const,
      orientation: IDENTITY,
    }));

    scene.place({
      instanceId: 'chassis',
      pose: { positionMm: [0, 34, 0], orientation: IDENTITY },
      mount: undefined,
      bodies: [chassisBody],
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
    });
    const chassisFrame = scene.frame('chassis', 'frame')!;
    for (let i = 0; i < 40; i += 1) {
      const part = new Mesh(new BoxGeometry(10, 4, 10), new MeshBasicMaterial());
      part.position.set(((i % 8) - 4) * 18, 20, (Math.floor(i / 8) - 2) * 18);
      chassisFrame.add(part);
    }

    scene.place({
      instanceId: 'stm32',
      pose: undefined,
      mount: {
        child: 'stm32',
        parent: { instance: 'chassis', body: 'frame' },
        localPose: { positionMm: [-25, 65.5, 0], orientation: IDENTITY },
      },
      bodies: [
        { id: 'pcb', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
      ],
      colliders: [],
      joints: [],
      actuators: [],
      connectors: [],
      contacts: stmContacts,
      snapSurfaces: [],
      sampleRays: [],
      imus: [],
      encoders: [],
      contactSensors: [],
    });
    const stmFrame = scene.frame('stm32', 'pcb')!;
    for (let i = 0; i < 35; i += 1) {
      const part = new Mesh(new BoxGeometry(4, 2, 4), new MeshBasicMaterial());
      part.position.set(((i % 7) - 3) * 5, 1, (Math.floor(i / 7) - 2) * 5);
      stmFrame.add(part);
    }

    scene.place({
      instanceId: 'mpu6050',
      pose: undefined,
      mount: {
        child: 'mpu6050',
        parent: { instance: 'chassis', body: 'frame' },
        localPose: { positionMm: [28, 65.5, 0], orientation: IDENTITY },
      },
      bodies: [
        { id: 'pcb', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
      ],
      colliders: [],
      joints: [],
      actuators: [],
      connectors: [],
      contacts: imuContacts,
      snapSurfaces: [],
      sampleRays: [],
      imus: [],
      encoders: [],
      contactSensors: [],
    });
    const imuFrame = scene.frame('mpu6050', 'pcb')!;
    for (let i = 0; i < 10; i += 1) {
      const part = new Mesh(new BoxGeometry(3, 1.5, 3), new MeshBasicMaterial());
      part.position.set((i % 5) * 3 - 6, 0.75, Math.floor(i / 5) * 3 - 1.5);
      imuFrame.add(part);
    }

    const wiring = new WiringLayer(vi.fn());
    const connections = imuContacts.map((contact, i) => ({
      id: `w-${i}`,
      from: { instance: 'mpu6050', contact: contact.id },
      to: { instance: 'stm32', contact: `mcu-${i}` },
      color: '#38bdf8',
    }));
    wiring.setScene(scene, connections);
    scene.root.updateWorldMatrix(true, true);
    wiring.update(1 / 60);

    const imuRoot = scene.instance('mpu6050')!;
    const start = performance.now();
    for (let f = 0; f < 60; f += 1) {
      imuRoot.position.x = 28 - f * 0.5;
      imuRoot.position.z = Math.sin(f * 0.2) * 8;
      scene.root.updateWorldMatrix(true, true);
      wiring.update(1 / 60);
    }
    const elapsedMs = performance.now() - start;
    console.info(
      `[perf] 60 drag frames of wired MPU6050 across 85 OBBs: ${elapsedMs.toFixed(1)} ms`,
    );
    expect(elapsedMs).toBeLessThan(1000);

    // Also verify moving chassis first then dragging child preserves continuous endpoints
    chassisRootTransformTest: {
      const chassisRoot = scene.instance('chassis')!;
      chassisRoot.position.set(120, 44, -80);
      scene.root.updateWorldMatrix(true, true);
      wiring.update(1 / 60);
      imuRoot.position.x += 10;
      scene.root.updateWorldMatrix(true, true);
      wiring.update(1 / 60);
      const fromPos = new Vector3().setFromMatrixPosition(
        scene.contact('mpu6050', 'imu-0')!.matrixWorld,
      );
      const wire0 = wiring.root.children.find(
        (obj): obj is Mesh => obj instanceof Mesh && obj.userData['wiring']?.id === 'w-0',
      )!;
      const pAttr = wire0.geometry.getAttribute('position');
      const startPt = new Vector3(pAttr.getX(0), pAttr.getY(0), pAttr.getZ(0)).applyMatrix4(
        wire0.matrixWorld,
      );
      expect(startPt.distanceTo(fromPos)).toBeLessThan(2.0);
      break chassisRootTransformTest;
    }

    // Rebuilding WiringLayer with cloned connections preserves warm rigid-attached sims without 50-step warmup
    while (wiring.update(1 / 60)) {
      // Wait for wire ribbons to re-attach rigidly onto chassis/frame
    }
    const initSpy = vi.spyOn(RibbonWireSim.prototype, 'initialize');
    try {
      const clonedConnections = connections.map((c) => ({ ...c, color: '#22c55e' }));
      wiring.setScene(scene, clonedConnections);
      wiring.update(1 / 60);
      expect(initSpy).not.toHaveBeenCalled();
    } finally {
      initSpy.mockRestore();
    }

    wiring.dispose();
    scene.dispose();
  });
});

describe('WiringLayer pick priority', () => {
  it('prefers a contact covered by a wire over the wire hit', () => {
    const probe = new RibbonWireSim();
    probe.initialize(
      {
        position: new Vector3(-20, 10, 0),
        normal: new Vector3(0, 0, 1),
        tangent: new Vector3(1, 0, 0),
      },
      {
        position: new Vector3(20, 10, 0),
        normal: new Vector3(0, 0, 1),
        tangent: new Vector3(1, 0, 0),
      },
      [],
      [],
      0,
    );
    const mid = probe.nodes[Math.floor(probe.nodes.length / 2)]!;
    const coveredAt = [mid.x, mid.y, 0] as const;

    const scene = new RenderScene(() => {});
    scene.place(
      makePlacement('dev', {
        bodies: [
          { id: 'base', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
        ],
        contacts: [
          { id: 'p1', body: 'base', positionMm: [-20, 10, 0], pinId: 'p1' },
          { id: 'p2', body: 'base', positionMm: coveredAt, pinId: 'p2' },
          { id: 'p3', body: 'base', positionMm: [20, 10, 0], pinId: 'p3' },
        ],
      }),
    );
    const wiring = new WiringLayer(() => {});
    wiring.setScene(scene, [
      {
        id: 'w',
        from: { instance: 'dev', contact: 'p1' },
        to: { instance: 'dev', contact: 'p3' },
      },
    ]);
    wiring.setPadsVisible(true);
    while (wiring.update(1 / 60)) {
      // settle the wire over the covered contact
    }
    scene.root.updateWorldMatrix(true, true);
    wiring.root.updateMatrixWorld(true);
    const ray = new Raycaster(new Vector3(coveredAt[0], coveredAt[1], 100), new Vector3(0, 0, -1));
    const wireHits = ray
      .intersectObjects(wiring.root.children, false)
      .filter(
        (entry) =>
          (entry.object.userData['wiring'] as { kind?: string } | undefined)?.kind === 'wire',
      );
    expect(wireHits.length).toBeGreaterThan(0);
    const hit = wiring.pick(ray);
    expect(hit?.kind).toBe('contact');
    if (hit?.kind === 'contact') expect(hit.endpoint.contact).toBe('p2');
    wiring.dispose();
    scene.dispose();
  });
});

describe('wireLateralBows', () => {
  it('assigns distinct deterministic lateral bows to parallel wires between the same instances', () => {
    const connections = [
      {
        id: 'w-a',
        from: { instance: 'stm32', contact: 'pb6' },
        to: { instance: 'mpu6050', contact: 'scl' },
      },
      {
        id: 'w-b',
        from: { instance: 'stm32', contact: 'pb7' },
        to: { instance: 'mpu6050', contact: 'sda' },
      },
      {
        id: 'w-c',
        from: { instance: 'mpu6050', contact: 'vcc' },
        to: { instance: 'stm32', contact: 'v33' },
      },
      {
        id: 'w-d',
        from: { instance: 'stm32', contact: 'gnd' },
        to: { instance: 'mpu6050', contact: 'gnd' },
      },
      {
        id: 'w-solo',
        from: { instance: 'stm32', contact: 'pa0' },
        to: { instance: 'servo', contact: 'sig' },
      },
    ] as const;

    const bows1 = wireLateralBows(connections);
    const bows2 = wireLateralBows([...connections].reverse());
    for (const id of ['w-a', 'w-b', 'w-c', 'w-d', 'w-solo']) {
      expect(bows1.get(id)).toBe(bows2.get(id));
    }

    const groupBows = ['w-a', 'w-b', 'w-c', 'w-d'].map((id) => bows1.get(id)!);
    // All parallel wires stay clearly separated horizontally (pair diffs >= 2 mm)
    const sorted = [...groupBows].sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i += 1) {
      expect(sorted[i]! - sorted[i - 1]!).toBeGreaterThan(2.0);
    }
    expect(Math.abs(bows1.get('w-solo')!)).toBeGreaterThanOrEqual(2.5);
  });
});
