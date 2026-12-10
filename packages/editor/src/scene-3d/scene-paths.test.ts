import { BoxGeometry, Group, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import type { Scene3DPath } from '@mica-js/document/scene-3d';
import { IDENTITY_POSE, RenderScene } from './render-scene';
import {
  conformPathToSurfaces,
  pathInsertionIndex,
  pickPathSurfacePoint,
  ScenePathsLayer,
} from './scene-paths';

describe('scene-paths draping and rendering', () => {
  it('drapes paths smoothly across fixed ramp/platform surfaces and ignores dynamic robots', () => {
    const scene = new RenderScene(() => {});
    // Fixed elevated deck (y = 0..40, x = -60..60, z = -60..60)
    const platformMesh = new Mesh(new BoxGeometry(120, 40, 120), new MeshBasicMaterial());
    platformMesh.position.set(0, 20, 0);
    const platformRoot = new Group();
    platformRoot.add(platformMesh);
    scene.addMesh = (() => {
      throw new Error('unused');
    }) as never;

    scene.place({
      instanceId: 'platform',
      pose: IDENTITY_POSE,
      mount: undefined,
      bodies: [{ id: 'base', kind: 'fixed', pose: IDENTITY_POSE }],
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
    scene.instance('platform')!.add(platformMesh);

    // Dynamic obstacle sitting nearby should be ignored when draping
    const botMesh = new Mesh(new BoxGeometry(40, 80, 40), new MeshBasicMaterial());
    botMesh.position.set(160, 40, 0);
    scene.place({
      instanceId: 'bot',
      pose: IDENTITY_POSE,
      mount: undefined,
      bodies: [{ id: 'frame', kind: 'dynamic', pose: IDENTITY_POSE, massKg: 1 }],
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
    scene.instance('bot')!.add(botMesh);

    const draped = conformPathToSurfaces(
      {
        id: 'across-ramp',
        kind: 'magnetic',
        smooth: false,
        pointsMm: [
          [0, 0, -120],
          [0, 0, 120],
        ],
      },
      scene,
      0,
    );
    const pts = draped.sampledPointsMm!;
    expect(pts.length).toBeGreaterThan(5);
    // Endpoints lie on floor (0 + 1.5 mm), middle lies atop fixed platform (40 + 1.5 mm)
    expect(pts[0]![1]).toBeCloseTo(1.5, 2);
    expect(pts[Math.floor(pts.length / 2)]![1]).toBeCloseTo(41.5, 2);
    expect(pts.at(-1)![1]).toBeCloseTo(1.5, 2);

    // Raycast over dynamic bot falls through to floor y = 0
    const ray = new Raycaster(new Vector3(160, 200, 0), new Vector3(0, -1, 0));
    expect(pickPathSurfacePoint(ray, scene, 0)).toEqual([160, 0, 0]);

    // Raycast over fixed platform hits top y = 40
    const rayRamp = new Raycaster(new Vector3(0, 200, 0), new Vector3(0, -1, 0));
    const hitRamp = pickPathSurfacePoint(rayRamp, scene, 0);
    expect(hitRamp![1]).toBeCloseTo(40, 2);

    // Mixed device (fixed floor at y = 8 + dynamic cargo prop) drapes on fixed body only
    scene.place({
      instanceId: 'arena',
      pose: IDENTITY_POSE,
      mount: undefined,
      bodies: [
        { id: 'floor', kind: 'fixed', pose: IDENTITY_POSE },
        { id: 'cargo', kind: 'dynamic', pose: IDENTITY_POSE, massKg: 0.25 },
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
    const arenaFloorMesh = new Mesh(new BoxGeometry(160, 8, 160), new MeshBasicMaterial());
    arenaFloorMesh.position.set(300, 4, 0);
    scene.frame('arena', 'floor')!.add(arenaFloorMesh);
    const arenaCargoMesh = new Mesh(new BoxGeometry(20, 40, 20), new MeshBasicMaterial());
    arenaCargoMesh.position.set(300, 28, 0);
    scene.frame('arena', 'cargo')!.add(arenaCargoMesh);

    const mixedRay = new Raycaster(new Vector3(300, 120, 0), new Vector3(0, -1, 0));
    const mixedHit = pickPathSurfacePoint(mixedRay, scene, 0);
    expect(mixedHit![1]).toBeCloseTo(8, 2);

    scene.dispose();
  });

  it('keeps under-bridge ground paths below elevated bridge decks', () => {
    const scene = new RenderScene(() => {});
    scene.place({
      instanceId: 'bridge',
      pose: IDENTITY_POSE,
      mount: undefined,
      bodies: [{ id: 'deck', kind: 'fixed', pose: IDENTITY_POSE }],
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
    const deck = new Mesh(new BoxGeometry(120, 10, 120), new MeshBasicMaterial());
    deck.position.set(0, 95, 0); // bottom 90, top 100
    scene.instance('bridge')!.add(deck);

    const underpass = conformPathToSurfaces(
      {
        id: 'under-bridge',
        kind: 'tape',
        smooth: false,
        pointsMm: [
          [0, 0, -100],
          [0, 0, 100],
        ],
      },
      scene,
      0,
    );
    for (const pt of underpass.sampledPointsMm!) {
      expect(pt[1]).toBeCloseTo(0.6, 2);
    }
    scene.dispose();
  });

  it('builds, picks, and disposes magnetic, tape, wall, and draft meshes cleanly', () => {
    const layer = new ScenePathsLayer();
    const paths: Scene3DPath[] = [
      {
        id: 'm1',
        kind: 'magnetic',
        pointsMm: [
          [-50, 0, 0],
          [50, 0, 0],
        ],
      },
      {
        id: 't1',
        kind: 'tape',
        pointsMm: [
          [-50, 0, 40],
          [50, 0, 40],
        ],
        magnetic: { currentA: 1.0 },
      },
      {
        id: 'w1',
        kind: 'wall',
        pointsMm: [
          [-50, 0, 90],
          [50, 0, 90],
        ],
        heightMm: 80,
        thicknessMm: 12,
      },
    ];
    layer.setPaths(paths, 'm1', false, 0);
    layer.setDraft({
      kind: 'magnetic',
      points: [
        [0, 0, -80],
        [40, 0, -40],
      ],
      cursorPoint: [0, 0, -80],
      closingSnap: true,
      smooth: true,
    });

    const handleRay = new Raycaster(new Vector3(-50, 50, 0), new Vector3(0, -1, 0));
    const handleHit = layer.pickHandle(handleRay);
    expect(handleHit?.pathId).toBe('m1');
    expect(handleHit?.index).toBe(0);

    const wallRay = new Raycaster(new Vector3(0, 120, 90), new Vector3(0, -1, 0));
    expect(layer.pickPath(wallRay)?.pathId).toBe('w1');

    expect(pathInsertionIndex(paths[0]!, [10, 0, 0])).toBe(1);
    layer.dispose();
  });
});
