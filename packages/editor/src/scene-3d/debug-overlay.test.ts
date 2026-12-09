import { ArrowHelper, Group, Line, LineSegments, Mesh, Points } from 'three';
import { describe, expect, it } from 'vitest';
import { DebugOverlay } from './debug-overlay';
import { RenderScene } from './render-scene';

const IDENTITY = [0, 0, 0, 1] as const;

describe('DebugOverlay', () => {
  it('places contact markers and debug wire endpoints using connector transforms', () => {
    const scene = new RenderScene(() => {});
    // Connector is at [10, 2, -5] rotated +90 deg around Y (x' = z, z' = -x), contact local pos is [5, 0, 0]
    // World position: [100, 0, 0] + [10, 2, -5] + [0, 0, -5] = [110, 2, -10]
    scene.place({
      instanceId: 'board-1',
      pose: { positionMm: [100, 0, 0], orientation: IDENTITY },
      mount: undefined,
      bodies: [],
      colliders: [],
      joints: [],
      actuators: [],
      connectors: [
        {
          id: 'header',
          kind: 'pin-header',
          pose: { positionMm: [10, 2, -5], orientation: [0, Math.SQRT1_2, 0, Math.SQRT1_2] },
        },
      ],
      contacts: [
        {
          id: 'pad-1',
          connector: 'header',
          pinId: 'PA0',
          positionMm: [5, 0, 0],
        },
      ],
      snapSurfaces: [],
      sampleRays: [],
      imus: [],
      encoders: [],
      contactSensors: [],
    });

    scene.place({
      instanceId: 'probe-1',
      pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
      mount: undefined,
      bodies: [
        { id: 'base', kind: 'fixed', pose: { positionMm: [0, 10, 0], orientation: IDENTITY } },
      ],
      colliders: [],
      joints: [],
      actuators: [],
      connectors: [],
      contacts: [{ id: 'pad-2', body: 'base', pinId: 'IN', positionMm: [3, 4, 5] }],
      snapSurfaces: [],
      sampleRays: [],
      imus: [],
      encoders: [],
      contactSensors: [],
    });

    scene.root.updateWorldMatrix(true, true);
    const overlay = new DebugOverlay(scene, [
      {
        id: '55555555-5555-4555-8555-555555555555',
        from: { instance: 'board-1', connector: 'header', contact: 'pad-1' },
        to: { instance: 'probe-1', contact: 'pad-2' },
      },
    ]);
    overlay.update();

    const points = overlay.root.children.find((child) => child instanceof Points);
    const line = overlay.root.children.find((child) => child instanceof Line);
    expect(points).toBeDefined();
    expect(line).toBeDefined();

    const markerAttr = points!.geometry.getAttribute('position');
    expect(markerAttr.getX(0)).toBeCloseTo(110, 4);
    expect(markerAttr.getY(0)).toBeCloseTo(2, 4);
    expect(markerAttr.getZ(0)).toBeCloseTo(-10, 4);

    expect(markerAttr.getX(1)).toBeCloseTo(3, 4);
    expect(markerAttr.getY(1)).toBeCloseTo(14, 4);
    expect(markerAttr.getZ(1)).toBeCloseTo(5, 4);

    const lineAttr = line!.geometry.getAttribute('position');
    expect(lineAttr.getX(0)).toBeCloseTo(110, 4);
    expect(lineAttr.getY(0)).toBeCloseTo(2, 4);
    expect(lineAttr.getZ(0)).toBeCloseTo(-10, 4);

    expect(lineAttr.getX(1)).toBeCloseTo(3, 4);
    expect(lineAttr.getY(1)).toBeCloseTo(14, 4);
    expect(lineAttr.getZ(1)).toBeCloseTo(5, 4);

    overlay.dispose();
    scene.dispose();
  });

  it('renders collider wireframes and movable joint axes following parent body transforms', () => {
    const scene = new RenderScene(() => {});
    scene.place({
      instanceId: 'chassis-1',
      pose: { positionMm: [100, 0, 0], orientation: IDENTITY },
      mount: undefined,
      bodies: [
        { id: 'frame', kind: 'dynamic', pose: { positionMm: [0, 20, 0], orientation: IDENTITY } },
        { id: 'wheel', kind: 'dynamic', pose: { positionMm: [30, 20, 0], orientation: IDENTITY } },
      ],
      colliders: [
        {
          id: 'frame-box',
          body: 'frame',
          pose: { positionMm: [0, 5, 0], orientation: IDENTITY },
          shape: { type: 'box', halfExtentsMm: [20, 10, 15] },
        },
        {
          id: 'wheel-cyl',
          body: 'wheel',
          shape: { type: 'cylinder', radiusMm: 18, halfLengthMm: 6 },
        },
      ],
      joints: [
        {
          id: 'axle',
          parentBody: 'frame',
          childBody: 'wheel',
          kind: 'hinge',
          localPose: { positionMm: [30, 0, 0], orientation: [0, Math.SQRT1_2, 0, Math.SQRT1_2] },
        },
        {
          id: 'slider',
          parentBody: 'frame',
          childBody: 'wheel',
          kind: 'slide',
          localPose: { positionMm: [0, 12, 0], orientation: IDENTITY },
        },
      ],
      actuators: [],
      connectors: [],
      contacts: [],
      snapSurfaces: [],
      sampleRays: [],
      imus: [],
      encoders: [],
      contactSensors: [],
    });

    scene.root.updateWorldMatrix(true, true);
    const overlay = new DebugOverlay(scene, []);
    overlay.update();

    const wireframes = overlay.root.children.filter((child) => child instanceof LineSegments);
    const arrows = overlay.root.children.filter((child) => child instanceof ArrowHelper);
    expect(wireframes).toHaveLength(2);
    expect(arrows).toHaveLength(2);

    expect(wireframes[0]!.position.toArray()).toEqual([100, 25, 0]);
    expect(wireframes[1]!.position.toArray()).toEqual([130, 20, 0]);
    expect(arrows[0]!.position.toArray()).toEqual([130, 20, 0]);
    expect(arrows[1]!.position.toArray()).toEqual([100, 32, 0]);

    overlay.dispose();
    scene.dispose();
  });

  it('tracks merged COM, active contact normal force arrows, layer toggles, and dynamic body picking', () => {
    const scene = new RenderScene(() => {});
    scene.place({
      instanceId: 'chassis-1',
      pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
      mount: undefined,
      bodies: [
        {
          id: 'frame',
          kind: 'dynamic',
          pose: { positionMm: [0, 34, 0], orientation: IDENTITY },
          comMm: [0, 12, 0],
        },
      ],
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
    scene.addMesh('child-pcb', {
      id: 'pcb-mesh',
      body: 'pcb',
      verticesMm: [
        [0, 0, 0],
        [5, 0, 0],
        [0, 1, 5],
      ],
      triangles: [0, 1, 2],
      color: '#2d7a47',
    });
    scene.place({
      instanceId: 'child-pcb',
      pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
      mount: {
        child: 'child-pcb',
        parent: { instance: 'chassis-1', body: 'frame' },
        localPose: { positionMm: [0, 65, 0], orientation: IDENTITY },
      },
      bodies: [
        { id: 'pcb', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: IDENTITY } },
      ],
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
    scene.frame('chassis-1', 'frame')!.add(scene.instance('child-pcb')!);
    scene.root.updateWorldMatrix(true, true);

    const childMesh = scene.frame('child-pcb', 'pcb')!.children[0]!.children[0] as Mesh;
    expect(scene.pickBody(childMesh, { dynamicOnly: false })).toEqual({
      instanceId: 'child-pcb',
      bodyId: 'pcb',
    });
    expect(scene.pickBody(childMesh, { dynamicOnly: true })).toEqual({
      instanceId: 'chassis-1',
      bodyId: 'frame',
    });

    const overlay = new DebugOverlay(scene, []);
    overlay.update();
    const groups = overlay.root.children.filter((child) => child instanceof Group);
    expect(groups).toHaveLength(2);
    const [comGroup, forceGroup] = groups as [Group, Group];
    expect(comGroup.children).toHaveLength(1);
    expect(comGroup.children[0]!.position.toArray()).toEqual([0, 46, 0]);

    overlay.setPhysicsDebug(
      {
        bodyPoses: new Float32Array([0, 35, 2, 0, 0, 0, 1]),
        bodyComs: new Float32Array([1, 48, 3]),
        contactForces: new Float32Array([-68, 0, 0, 0, 1, 0, 2.2]),
      },
      [{ instanceId: 'chassis-1', bodyId: 'frame' }],
    );
    overlay.update();
    expect(comGroup.children[0]!.position.toArray()).toEqual([1, 48, 3]);
    expect(forceGroup.children).toHaveLength(1);
    expect(forceGroup.children[0]!.visible).toBe(true);
    expect(forceGroup.children[0]!.position.toArray()).toEqual([-68, 0, 0]);

    overlay.setLayers({ com: false, contactForces: false });
    expect(comGroup.visible).toBe(false);
    expect(forceGroup.visible).toBe(false);

    overlay.setPhysicsDebug(undefined);
    expect(forceGroup.children[0]!.visible).toBe(false);

    overlay.dispose();
    scene.dispose();
  });
});
