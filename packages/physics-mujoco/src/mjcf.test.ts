import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SCENE_3D_PHYSICS,
  type ResolvedScene3DPhysicsConfig,
  type Scene3DDocument,
  type Scene3DMount,
  type Scene3DPose,
} from '@mica-js/document/scene-3d';
import {
  PhysicsRuntimeError,
  type CompiledPhysicsScene,
  type View3DPlacement,
} from '@mica-js/sdk/view3d';
import { compileSceneToMjcf } from './mjcf.js';

const IDENTITY_POSE: Scene3DPose = {
  positionMm: [0, 0, 0],
  orientation: [0, 0, 0, 1],
};

function makePlacement(
  instanceId: string,
  overrides: Partial<View3DPlacement> = {},
): View3DPlacement {
  return {
    instanceId,
    pose: IDENTITY_POSE,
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

function makeScene(
  options: {
    config?: ResolvedScene3DPhysicsConfig;
    placements?: Map<string, View3DPlacement>;
    mounts?: readonly Scene3DMount[];
  } = {},
): CompiledPhysicsScene {
  const placements = options.placements ?? new Map<string, View3DPlacement>();
  const instances = Array.from(placements.entries()).map(([id, placement]) => ({
    id,
    device: `test:${id}`,
    pose: placement.pose ?? IDENTITY_POSE,
  }));
  const document: Scene3DDocument = {
    version: 2,
    dependencies: {},
    instances,
    mounts: options.mounts ?? [],
    connections: [],
  };
  return {
    document,
    config: options.config ?? DEFAULT_SCENE_3D_PHYSICS,
    placements,
  };
}

describe('compileSceneToMjcf', () => {
  it('emits default ground plane with yMm height, condim from friction, and omits it when ground.enabled is false', () => {
    const condim3 = compileSceneToMjcf(
      makeScene({
        config: {
          ...DEFAULT_SCENE_3D_PHYSICS,
          ground: { enabled: true, yMm: -15, friction: [0.8, 0, 0], restitution: 0.2 },
        },
      }),
    );
    expect(condim3.xml).toContain('name="mica_ground"');
    expect(condim3.xml).toContain('pos="0 0 -0.015"');
    expect(condim3.xml).toContain('condim="3"');
    expect(condim3.xml).toContain('friction="0.8 0 0"');

    const condim4 = compileSceneToMjcf(
      makeScene({
        config: {
          ...DEFAULT_SCENE_3D_PHYSICS,
          ground: { enabled: true, yMm: 0, friction: [0.8, 0.01, 0], restitution: 0 },
        },
      }),
    );
    expect(condim4.xml).toContain('condim="4"');

    const condim6 = compileSceneToMjcf(
      makeScene({
        config: {
          ...DEFAULT_SCENE_3D_PHYSICS,
          ground: { enabled: true, yMm: 0, friction: [0.8, 0.01, 0.002], restitution: 0 },
        },
      }),
    );
    expect(condim6.xml).toContain('condim="6"');

    const noGround = compileSceneToMjcf(
      makeScene({
        config: {
          ...DEFAULT_SCENE_3D_PHYSICS,
          ground: { ...DEFAULT_SCENE_3D_PHYSICS.ground, enabled: false },
        },
      }),
    );
    expect(noGround.xml).not.toContain('name="mica_ground"');
  });

  it('transforms box half-extents [hx, hy, hz] -> [hx, hz, hy], aligns cylinders/capsules, and emits convex hull mesh assets', () => {
    const placements = new Map<string, View3DPlacement>([
      [
        'inst1',
        makePlacement('inst1', {
          bodies: [{ id: 'base', kind: 'fixed', pose: IDENTITY_POSE }],
          colliders: [
            {
              id: 'boxCol',
              body: 'base',
              shape: { type: 'box', halfExtentsMm: [10, 20, 30] },
            },
            {
              id: 'cylCol',
              body: 'base',
              shape: { type: 'cylinder', radiusMm: 15, halfLengthMm: 20 },
            },
            {
              id: 'capCol',
              body: 'base',
              shape: { type: 'capsule', radiusMm: 12, halfLengthMm: 25 },
            },
            {
              id: 'hullCol',
              body: 'base',
              shape: {
                type: 'convexHull',
                verticesMm: [
                  [0, 0, 0],
                  [10, 0, 0],
                  [0, 20, 0],
                  [0, 0, 30],
                ],
              },
            },
          ],
        }),
      ],
    ]);

    const compiled = compileSceneToMjcf(makeScene({ placements }));
    // Box halfExtentsMm [10, 20, 30] -> MJCF [0.01, 0.03, 0.02]
    expect(compiled.xml).toContain('type="box" size="0.01 0.03 0.02"');
    // Cylinder half-length = 20 mm = 0.02 m, aligned via +90 deg X rotation [w, x, y, z] = [SQRT1_2, SQRT1_2, 0, 0]
    expect(compiled.xml).toContain('type="cylinder" size="0.015 0.02"');
    expect(compiled.xml).toContain('type="capsule" size="0.012 0.025"');
    const q = Number(Math.SQRT1_2.toFixed(9));
    expect(compiled.xml).toContain(`quat="${q} ${q} 0 0"`);
    // Convex hull mesh points transformed via micaPointToMujoco: (x, y, z) -> (x/1000, -z/1000, y/1000)
    expect(compiled.xml).toContain('<asset>');
    expect(compiled.xml).toContain('vertex="0 0 0 0.01 0 0 0 0 0.02 0 -0.03 0"');
    expect(compiled.xml).toContain('type="mesh" mesh=');
  });

  it('emits root dynamic body directly under worldbody with freejoint and nests mounted child without freejoint', () => {
    const placements = new Map<string, View3DPlacement>([
      [
        'parent',
        makePlacement('parent', {
          pose: { positionMm: [0, 100, 0], orientation: [0, 0, 0, 1] },
          bodies: [{ id: 'chassis', kind: 'dynamic', pose: IDENTITY_POSE, massKg: 2 }],
          colliders: [
            {
              id: 'c',
              body: 'chassis',
              shape: { type: 'box', halfExtentsMm: [50, 10, 50] },
            },
          ],
        }),
      ],
      [
        'child',
        makePlacement('child', {
          pose: { positionMm: [0, 140, 0], orientation: [0, 0, 0, 1] },
          bodies: [{ id: 'payload', kind: 'dynamic', pose: IDENTITY_POSE, massKg: 0.5 }],
          colliders: [
            {
              id: 'pc',
              body: 'payload',
              shape: { type: 'sphere', radiusMm: 15 },
            },
          ],
        }),
      ],
    ]);

    const compiled = compileSceneToMjcf(
      makeScene({
        placements,
        mounts: [
          {
            child: 'child',
            parent: { instance: 'parent', body: 'chassis' },
            localPose: { positionMm: [0, 40, 0], orientation: [0, 0, 0, 1] },
          },
        ],
      }),
    );

    // Exactly one <freejoint /> on root dynamic body (parent/chassis), none on mounted child.
    const freejoints = compiled.xml.match(/<freejoint /g) ?? [];
    expect(freejoints).toHaveLength(1);
    const parentBody = compiled.bodies.find(
      (b) => b.instanceId === 'parent' && b.bodyId === 'chassis',
    );
    const childBody = compiled.bodies.find(
      (b) => b.instanceId === 'child' && b.bodyId === 'payload',
    );
    expect(parentBody).toBeDefined();
    expect(childBody).toBeDefined();
    const worldbodyIdx = compiled.xml.indexOf('<worldbody>');
    const parentIdx = compiled.xml.indexOf(`name="${parentBody!.mjName}"`);
    const childInstIdx = compiled.xml.indexOf('pos="0 0 0.04"');
    const childIdx = compiled.xml.indexOf(`name="${childBody!.mjName}"`);
    expect(parentIdx).toBeGreaterThan(worldbodyIdx);
    // Parent dynamic body must be direct child of <worldbody> (4 spaces indentation)
    expect(compiled.xml).toContain(`    <body name="${parentBody!.mjName}" pos="0 0 0.1"`);
    expect(childInstIdx).toBeGreaterThan(parentIdx);
    expect(childIdx).toBeGreaterThan(childInstIdx);
  });

  it('throws physics/missing-mass for dynamic body lacking massKg, colliders, and mounted child mass', () => {
    const placements = new Map<string, View3DPlacement>([
      [
        'orphan',
        makePlacement('orphan', {
          bodies: [{ id: 'empty', kind: 'dynamic', pose: IDENTITY_POSE }],
        }),
      ],
    ]);

    expect(() => compileSceneToMjcf(makeScene({ placements }))).toThrowError(PhysicsRuntimeError);
    try {
      compileSceneToMjcf(makeScene({ placements }));
    } catch (error) {
      expect(error).toBeInstanceOf(PhysicsRuntimeError);
      expect((error as PhysicsRuntimeError).code).toBe('physics/missing-mass');
    }
  });
});
