import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { compileDDL } from '@mica-js/sdk/ddl';
import type {
  DeviceLock,
  DeviceRegistry,
  PackageFiles,
  UnifiedDeviceManifest,
} from '@mica-js/document/fused';
import {
  DEFAULT_SCENE_3D_PHYSICS,
  type ResolvedScene3DPhysicsConfig,
  type Scene3DDocument,
  type Scene3DMount,
  type Scene3DPose,
} from '@mica-js/document/scene-3d';
import {
  createInstancePhysicsBridge,
  decodeReplaySensorDebugSnapshot,
  encodeReplaySensorDebugSnapshot,
  PHYSICS_BODY_FLAG_DISCONTINUOUS,
  PHYSICS_BODY_FLAG_VISIBLE,
  type CompiledPhysicsScene,
  type PhysicsWorldPoseFrame,
  type View3DPlacement,
} from '@mica-js/sdk/view3d';
import type { QuaternionXyzw } from './coords.js';
import { createScene3DCoSimulation } from './cosim.js';
import { createMujocoPhysicsEngine } from './engine.js';

const IDENTITY_QUAT: QuaternionXyzw = [0, 0, 0, 1];
const IDENTITY_POSE: Scene3DPose = { positionMm: [0, 0, 0], orientation: IDENTITY_QUAT };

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

function makeCompiledScene(options: {
  config?: ResolvedScene3DPhysicsConfig;
  placements: Map<string, View3DPlacement>;
  mounts?: readonly Scene3DMount[];
  simulationSeed?: number;
  groundRaster?: CompiledPhysicsScene['groundRaster'];
}): CompiledPhysicsScene {
  const instances = Array.from(options.placements.entries()).map(([id, placement]) => ({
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
    placements: options.placements,
    ...(options.simulationSeed === undefined ? {} : { simulationSeed: options.simulationSeed }),
    ...(options.groundRaster === undefined ? {} : { groundRaster: options.groundRaster }),
  };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}

function sha256(bytes: Uint8Array | string): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function buildRegistry(
  definitions: Readonly<
    Record<string, { manifest: UnifiedDeviceManifest; files: Readonly<Record<string, string>> }>
  >,
): {
  readonly registry: DeviceRegistry;
  readonly dependencies: Record<string, { version: string; integrity: string }>;
} {
  const packages = new Map<
    string,
    {
      readonly lock: DeviceLock;
      readonly table: Record<string, { size: number; integrity: string }>;
      readonly files: Record<string, Uint8Array>;
    }
  >();
  const dependencies: Record<string, { version: string; integrity: string }> = {};

  for (const [id, entry] of Object.entries(definitions)) {
    const files: Record<string, Uint8Array> = {
      'package.json': new TextEncoder().encode(JSON.stringify(entry.manifest, null, 2)),
    };
    for (const [path, content] of Object.entries(entry.files)) {
      files[path] = new TextEncoder().encode(content);
    }
    const table: Record<string, { size: number; integrity: string }> = {};
    for (const [path, bytes] of Object.entries(files)) {
      table[path] = { size: bytes.length, integrity: sha256(bytes) };
    }
    const integrity = sha256(canonicalJson({ id, version: entry.manifest.version, files: table }));
    const lock: DeviceLock = { id, version: entry.manifest.version, integrity };
    dependencies[id] = { version: entry.manifest.version, integrity };
    packages.set(id, { lock, table, files });
  }

  const registry: DeviceRegistry = {
    async open(lock): Promise<PackageFiles> {
      const pkg = packages.get(lock.id);
      if (pkg === undefined) throw new Error(`Unknown package ${lock.id}`);
      return {
        lock: pkg.lock,
        files: pkg.table,
        async read(path) {
          const bytes = pkg.files[path];
          if (bytes === undefined) throw new Error(`Unknown file ${path}`);
          return bytes.slice();
        },
      };
    },
  };

  return { registry, dependencies };
}

async function loadJs(source: Uint8Array): Promise<unknown> {
  const url = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
  return import(url);
}

function buildRoverPlacement(groundFriction: readonly [number, number, number]): {
  scene: CompiledPhysicsScene;
} {
  const wheelMat = {
    friction: [groundFriction[0], groundFriction[1], groundFriction[2]] as const,
    restitution: 0,
  };
  const placements = new Map<string, View3DPlacement>([
    [
      'rover',
      makePlacement('rover', {
        pose: { positionMm: [0, 40, 0], orientation: IDENTITY_QUAT },
        bodies: [
          { id: 'chassis', kind: 'dynamic', pose: IDENTITY_POSE, massKg: 1.0 },
          {
            id: 'frontWheel',
            kind: 'dynamic',
            pose: { positionMm: [30, -25, 0], orientation: IDENTITY_QUAT },
            massKg: 0.1,
          },
          {
            id: 'leftWheel',
            kind: 'dynamic',
            pose: { positionMm: [-20, -10, -42], orientation: IDENTITY_QUAT },
            massKg: 0.2,
          },
          {
            id: 'rightWheel',
            kind: 'dynamic',
            pose: { positionMm: [-20, -10, 42], orientation: IDENTITY_QUAT },
            massKg: 0.2,
          },
        ],
        colliders: [
          {
            id: 'chassisBox',
            body: 'chassis',
            shape: { type: 'box', halfExtentsMm: [40, 10, 30] },
          },
          {
            id: 'casterBall',
            body: 'frontWheel',
            shape: { type: 'sphere', radiusMm: 15 },
            material: wheelMat,
          },
          {
            id: 'leftWheelCol',
            body: 'leftWheel',
            shape: { type: 'cylinder', radiusMm: 30, halfLengthMm: 10 },
            material: wheelMat,
          },
          {
            id: 'rightWheelCol',
            body: 'rightWheel',
            shape: { type: 'cylinder', radiusMm: 30, halfLengthMm: 10 },
            material: wheelMat,
          },
        ],
        joints: [
          {
            id: 'frontAxle',
            parentBody: 'chassis',
            childBody: 'frontWheel',
            kind: 'hinge',
            localPose: { positionMm: [30, -25, 0], orientation: IDENTITY_QUAT },
          },
          {
            id: 'leftAxle',
            parentBody: 'chassis',
            childBody: 'leftWheel',
            kind: 'hinge',
            localPose: { positionMm: [-20, -10, -42], orientation: IDENTITY_QUAT },
            damping: 0.002,
          },
          {
            id: 'rightAxle',
            parentBody: 'chassis',
            childBody: 'rightWheel',
            kind: 'hinge',
            localPose: { positionMm: [-20, -10, 42], orientation: IDENTITY_QUAT },
            damping: 0.002,
          },
        ],
        actuators: [
          { id: 'leftDrive', joint: 'leftAxle', mode: 'torque' },
          { id: 'rightDrive', joint: 'rightAxle', mode: 'torque' },
        ],
        encoders: [
          { id: 'leftEnc', joint: 'leftAxle' },
          { id: 'rightEnc', joint: 'rightAxle' },
        ],
      }),
    ],
  ]);

  return {
    scene: makeCompiledScene({
      config: {
        ...DEFAULT_SCENE_3D_PHYSICS,
        ground: {
          enabled: true,
          yMm: 0,
          friction: groundFriction,
          restitution: 0,
        },
      },
      placements,
    }),
  };
}

describe('MuJoCo WASM physics engine integration', () => {
  it('applies point drag torque at the picked edge and clears the target on reset', async () => {
    const box = makePlacement('box', {
      pose: { positionMm: [0, 200, 0], orientation: IDENTITY_QUAT },
      bodies: [{ id: 'cube', kind: 'dynamic', pose: IDENTITY_POSE, massKg: 1 }],
      colliders: [{ id: 'box', body: 'cube', shape: { type: 'box', halfExtentsMm: [25, 25, 25] } }],
    });
    const world = await createMujocoPhysicsEngine().compile(
      makeCompiledScene({ placements: new Map([['box', box]]) }),
    );
    try {
      world.applyExternalWrench({
        instanceId: 'box',
        bodyId: 'cube',
        localPointMm: [25, 0, 0],
        drag: { mode: 'point', targetMm: [25, 400, 0] },
      });
      for (let i = 0; i < 50; i++) world.step(0.001, 2);
      expect(world.snapshotPoses().bodyPoses[5]).toBeGreaterThan(0.1);
      world.reset();
      for (let i = 0; i < 50; i++) world.step(0.001, 2);
      const pose = world.snapshotPoses().bodyPoses;
      expect(pose[1]).toBeLessThan(200);
      expect(pose[5]).toBeCloseTo(0);
    } finally {
      world.dispose();
    }
  });

  it('simulates free fall to ground and measures contact normal force for 1 kg box', async () => {
    const engine = createMujocoPhysicsEngine();
    const placements = new Map<string, View3DPlacement>([
      [
        'box1',
        makePlacement('box1', {
          pose: { positionMm: [0, 200, 0], orientation: IDENTITY_QUAT },
          bodies: [{ id: 'cube', kind: 'dynamic', pose: IDENTITY_POSE, massKg: 1.0 }],
          colliders: [
            {
              id: 'cubeCol',
              body: 'cube',
              shape: { type: 'box', halfExtentsMm: [25, 25, 25] },
              material: { friction: [0.8, 0.005, 0.0001], restitution: 0 },
            },
          ],
          contactSensors: [{ id: 'floorHit', collider: 'cubeCol' }],
        }),
      ],
    ]);

    const world = await engine.compile(makeCompiledScene({ placements }));
    try {
      const idx = world.bodyIndex('box1', 'cube');
      expect(idx).toBeTypeOf('number');
      expect(world.readContact('box1', 'floorHit').inContact).toBe(false);

      for (let i = 0; i < 700; i += 1) {
        world.step(0.001, 1);
      }

      const poses = world.snapshotPoses();
      const yMm = poses.bodyPoses[idx! * 7 + 1]!;
      expect(yMm).toBeGreaterThan(23);
      expect(yMm).toBeLessThan(27);

      const contact = world.readContact('box1', 'floorHit');
      expect(contact.inContact).toBe(true);
      expect(contact.normalForceN).toBeGreaterThan(8.5);
      expect(contact.normalForceN).toBeLessThan(11.0);
    } finally {
      world.dispose();
    }
  });

  it('drives wheeled rolling much farther with traction than near-zero friction', async () => {
    const engine = createMujocoPhysicsEngine();
    const { scene: highScene } = buildRoverPlacement([1.0, 0.01, 0.0002]);
    const { scene: lowScene } = buildRoverPlacement([0.001, 0, 0]);

    const highWorld = await engine.compile(highScene);
    const lowWorld = await engine.compile(lowScene);
    try {
      const highIdx = highWorld.bodyIndex('rover', 'chassis')!;
      const lowIdx = lowWorld.bodyIndex('rover', 'chassis')!;

      highWorld.setActuator('rover', 'leftDrive', -0.05);
      highWorld.setActuator('rover', 'rightDrive', -0.05);
      lowWorld.setActuator('rover', 'leftDrive', -0.05);
      lowWorld.setActuator('rover', 'rightDrive', -0.05);

      for (let i = 0; i < 400; i += 1) {
        highWorld.step(0.001, 1);
        lowWorld.step(0.001, 1);
      }

      const highX = Math.abs(highWorld.snapshotPoses().bodyPoses[highIdx * 7]!);
      const lowX = Math.abs(lowWorld.snapshotPoses().bodyPoses[lowIdx * 7]!);
      const highEnc = highWorld.readEncoder('rover', 'leftEnc');

      expect(Math.abs(highEnc.position)).toBeGreaterThan(1.0);
      expect(highX).toBeGreaterThan(30);
      expect(highX).toBeGreaterThan(lowX * 5);
    } finally {
      highWorld.dispose();
      lowWorld.dispose();
    }
  });

  it('reads upright specific force on resting IMU and responds to mounted mass + external wrench impulse', async () => {
    const engine = createMujocoPhysicsEngine();
    const placements = new Map<string, View3DPlacement>([
      [
        'stand',
        makePlacement('stand', {
          pose: { positionMm: [0, 25, 0], orientation: IDENTITY_QUAT },
          bodies: [{ id: 'base', kind: 'dynamic', pose: IDENTITY_POSE, massKg: 0.2 }],
          colliders: [
            {
              id: 'foot',
              body: 'base',
              shape: { type: 'box', halfExtentsMm: [15, 25, 15] },
              material: { friction: [0.9, 0.01, 0.0002], restitution: 0 },
            },
          ],
          imus: [{ id: 'imu0', body: 'base', pose: IDENTITY_POSE }],
        }),
      ],
      [
        'mast',
        makePlacement('mast', {
          pose: { positionMm: [0, 225, 0], orientation: IDENTITY_QUAT },
          bodies: [{ id: 'weight', kind: 'dynamic', pose: IDENTITY_POSE, massKg: 2.0 }],
          colliders: [
            {
              id: 'weightCol',
              body: 'weight',
              shape: { type: 'sphere', radiusMm: 15 },
            },
          ],
        }),
      ],
    ]);

    const world = await engine.compile(
      makeCompiledScene({
        placements,
        mounts: [
          {
            child: 'mast',
            parent: { instance: 'stand', body: 'base' },
            localPose: { positionMm: [0, 200, 0], orientation: IDENTITY_QUAT },
          },
        ],
      }),
    );

    try {
      // Settle vertically before reading upright resting IMU.
      for (let i = 0; i < 200; i += 1) {
        world.step(0.001, 1);
      }
      const restImu = world.readImu('stand', 'imu0');
      expect(restImu.accelMmS2[1]).toBeGreaterThan(9500);
      expect(restImu.accelMmS2[1]).toBeLessThan(10100);
      expect(
        Math.hypot(restImu.gyroRadS[0], restImu.gyroRadS[1], restImu.gyroRadS[2]),
      ).toBeLessThan(0.1);

      // Apply lateral force high on the stand to topple the top-heavy mounted assembly.
      for (let i = 0; i < 150; i += 1) {
        world.applyExternalWrench({
          instanceId: 'stand',
          bodyId: 'base',
          forceN: [25, 0, 0],
          torqueNm: [0, 0, 0],
          localPointMm: [0, 200, 0],
        });
        world.step(0.001, 1);
      }
      for (let i = 0; i < 80; i += 1) {
        world.step(0.001, 1);
      }
      const fallingImu = world.readImu('stand', 'imu0');
      expect(
        Math.hypot(fallingImu.gyroRadS[0], fallingImu.gyroRadS[1], fallingImu.gyroRadS[2]),
      ).toBeGreaterThan(0.5);

      for (let i = 0; i < 400; i += 1) {
        world.step(0.001, 1);
      }

      const tiltedImu = world.readImu('stand', 'imu0');
      expect(tiltedImu.accelMmS2[1]).toBeLessThan(7000);
      expect(Math.abs(tiltedImu.orientation[3])).toBeLessThan(0.95);
    } finally {
      world.dispose();
    }
  });

  it('casts sample rays to measure ground hit distances and unobstructed misses', async () => {
    const engine = createMujocoPhysicsEngine();
    // +90 deg around +X rotates local +Z to -Y (downward); -90 deg rotates +Z to +Y (upward)
    const downQuat: QuaternionXyzw = [Math.SQRT1_2, 0, 0, Math.SQRT1_2];
    const upQuat: QuaternionXyzw = [-Math.SQRT1_2, 0, 0, Math.SQRT1_2];

    const placements = new Map<string, View3DPlacement>([
      [
        'rig',
        makePlacement('rig', {
          pose: { positionMm: [0, 150, 0], orientation: IDENTITY_QUAT },
          bodies: [{ id: 'frame', kind: 'fixed', pose: IDENTITY_POSE }],
          colliders: [
            {
              id: 'frameBox',
              body: 'frame',
              shape: { type: 'box', halfExtentsMm: [20, 10, 20] },
            },
          ],
          sampleRays: [
            {
              id: 'downRay',
              body: 'frame',
              pose: { positionMm: [0, -10, 0], orientation: downQuat },
              lengthMm: 300,
            },
            {
              id: 'upRay',
              body: 'frame',
              pose: { positionMm: [0, 10, 0], orientation: upQuat },
              lengthMm: 300,
            },
          ],
        }),
      ],
    ]);

    const world = await engine.compile(makeCompiledScene({ placements }));
    try {
      const hit = world.readSampleRay('rig', 'downRay');
      expect(hit.hit).toBe(true);
      expect(hit.distanceMm).toBeCloseTo(140, 1);
      expect(hit.normal[0]).toBeCloseTo(0, 3);
      expect(hit.normal[1]).toBeCloseTo(1, 3);
      expect(hit.normal[2]).toBeCloseTo(0, 3);

      const miss = world.readSampleRay('rig', 'upRay');
      expect(miss.hit).toBe(false);
      expect(miss.distanceMm).toBe(300);
    } finally {
      world.dispose();
    }
  });

  it('runs end-to-end electrical-physics co-simulation via createScene3DCoSimulation', async () => {
    const motorIR = await compileDDL(`
device CoSimMotor() {
  pin drive;
  input channel cmd: number(capacity: 16);
  output channel applied: number(capacity: 16);
  process start {
    loop {
      const value = await cmd.receive();
      applied.send(value);
    }
  }
}
`);
    const sensorIR = await compileDDL(`
device CoSimEncoder() {
  pin signal;
  input channel angle: number(capacity: 16);
  output channel reported: number(capacity: 16);
  process start {
    loop {
      const theta = await angle.receive();
      reported.send(theta);
    }
  }
}
`);

    const MOTOR_DEV = 'test:cosim-motor';
    const ENC_DEV = 'test:cosim-encoder';
    const MOTOR_ID = '11111111-1111-4111-8111-111111111111';
    const ENC_ID = '22222222-2222-4222-8222-222222222222';

    const { registry, dependencies } = buildRegistry({
      [MOTOR_DEV]: {
        manifest: {
          publisher: 'test',
          name: 'cosim-motor',
          version: '1.0.0',
          engines: { mica: '^1.0.0' },
          displayName: 'CoSim Motor',
          entries: { view3d: 'view3d.js' },
          pins: { drive: {} },
          model: {
            entry: 'model.js',
            methods: {
              setTorque: { params: { type: 'number' }, returns: { type: 'null' } },
              getRotorAngle: { params: { type: 'null' }, returns: { type: 'number' } },
            },
          },
        },
        files: {
          'view3d.js': `export function create(ctx) {
            const id = [0, 0, 0, 1];
            ctx.addBody({ id: 'base', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: id } });
            ctx.addBody({ id: 'rotor', kind: 'dynamic', massKg: 0.5, pose: { positionMm: [0, 0, 0], orientation: id } });
            ctx.addCollider({ id: 'rcol', body: 'rotor', shape: { type: 'cylinder', radiusMm: 20, halfLengthMm: 10 } });
            ctx.addJoint({ id: 'axle', parentBody: 'base', childBody: 'rotor', kind: 'hinge', localPose: { positionMm: [0, 0, 0], orientation: id } });
            ctx.addActuator({ id: 'motor', joint: 'axle', mode: 'torque' });
            ctx.addEncoder({ id: 'enc', joint: 'axle' });
            ctx.addContact({ id: 'drive-pad', body: 'base', pinId: 'drive', positionMm: [0, 0, 0] });
            return {};
          }`,
          'model.js': `export const model = ${JSON.stringify(motorIR)};
            export function create(ctx) {
              let lastTheta = 0;
              return {
                methods: {
                  setTorque(value) {
                    ctx.inputs.cmd.send(value);
                    return null;
                  },
                  getRotorAngle() {
                    return lastTheta;
                  },
                },
                sync(batch) {
                  for (const msg of batch.outputs['applied'] ?? []) {
                    ctx.physics?.setActuator('motor', msg.value);
                  }
                  const enc = ctx.physics?.readEncoder('enc');
                  if (enc !== undefined) lastTheta = enc.position;
                },
                dispose() {},
              };
            }`,
        },
      },
      [ENC_DEV]: {
        manifest: {
          publisher: 'test',
          name: 'cosim-encoder',
          version: '1.0.0',
          engines: { mica: '^1.0.0' },
          displayName: 'CoSim Encoder',
          entries: { view3d: 'view3d.js' },
          pins: { signal: {} },
          model: {
            entry: 'model.js',
            methods: { getAngle: { params: { type: 'null' }, returns: { type: 'number' } } },
          },
        },
        files: {
          'view3d.js': `export function create(ctx) {
            const id = [0, 0, 0, 1];
            ctx.addBody({ id: 'base', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: id } });
            ctx.addBody({ id: 'shaft', kind: 'dynamic', massKg: 0.2, pose: { positionMm: [0, 0, 0], orientation: id } });
            ctx.addCollider({ id: 'scol', body: 'shaft', shape: { type: 'cylinder', radiusMm: 10, halfLengthMm: 10 } });
            ctx.addJoint({ id: 'axle', parentBody: 'base', childBody: 'shaft', kind: 'hinge', localPose: { positionMm: [0, 0, 0], orientation: id } });
            ctx.addEncoder({ id: 'enc', joint: 'axle' });
            ctx.addContact({ id: 'signal-pad', body: 'base', pinId: 'signal', positionMm: [0, 0, 0] });
            return {};
          }`,
          'model.js': `export const model = ${JSON.stringify(sensorIR)};
            export function create(ctx) {
              let latest = 0;
              return {
                methods: { getAngle: () => latest },
                sync(batch) {
                  for (const msg of batch.outputs['reported'] ?? []) {
                    latest = msg.value;
                  }
                },
                syncPhysics() {
                  const sample = ctx.physics?.readEncoder('enc');
                  if (sample !== undefined) ctx.inputs.angle.send(sample.position);
                },
                dispose() {},
              };
            }`,
        },
      },
    });

    const WIRE_ID = '33333333-3333-4333-8333-333333333333';

    const document: Scene3DDocument = {
      version: 2,
      physics: { accuracy: 'precise', stepMs: 5, substeps: 5, ground: false },
      dependencies,
      instances: [
        {
          id: MOTOR_ID,
          device: MOTOR_DEV,
          pose: { positionMm: [0, 200, 0], orientation: IDENTITY_QUAT },
        },
        {
          id: ENC_ID,
          device: ENC_DEV,
          pose: { positionMm: [100, 200, 0], orientation: IDENTITY_QUAT },
        },
      ],
      mounts: [],
      connections: [
        {
          id: WIRE_ID,
          from: { instance: MOTOR_ID, contact: 'drive-pad' },
          to: { instance: ENC_ID, contact: 'signal-pad' },
        },
      ],
    };

    const cosim = await createScene3DCoSimulation({
      document,
      registry,
      loadModule: loadJs,
    });

    const frames: PhysicsWorldPoseFrame[] = [];
    const sub = cosim.onDidPoseFrame((frame) => frames.push(frame));

    try {
      await cosim.getModel(MOTOR_ID).methods['setTorque']?.(0.2);
      await cosim.step();
      await cosim.step();

      expect(frames.length).toBeGreaterThanOrEqual(2);
      expect(cosim.bodyOrder.length).toBeGreaterThanOrEqual(4);
      const rotorAngle = cosim.world.readEncoder(MOTOR_ID, 'enc').position;
      expect(rotorAngle).toBeGreaterThan(0);

      const motorIdx = cosim.world.bodyIndex(MOTOR_ID, 'rotor')!;
      const qz = frames.at(-1)!.bodyPoses[motorIdx * 7 + 5]!;
      expect(Math.abs(qz)).toBeGreaterThan(0);

      await cosim.reset();
      expect(cosim.world.readEncoder(MOTOR_ID, 'enc').position).toBeCloseTo(0, 6);
      expect(await cosim.getModel(ENC_ID).methods['getAngle']?.(null)).toBe(0);
    } finally {
      sub.dispose();
      await cosim.dispose();
    }
  });

  it('samples uniform color, grayscale tracks, rotated/pitched colliders, and RGBA surfaces via sampleRay', async () => {
    const engine = createMujocoPhysicsEngine();
    const downQuat: QuaternionXyzw = [Math.SQRT1_2, 0, 0, Math.SQRT1_2];
    const pitchDeg = 15;
    const halfPitchRad = (pitchDeg * Math.PI) / 360;
    const pitchedPoseQuat: QuaternionXyzw = [Math.sin(halfPitchRad), 0, 0, Math.cos(halfPitchRad)];
    const yaw90Quat: QuaternionXyzw = [0, Math.SQRT1_2, 0, Math.SQRT1_2];

    // Grayscale 4x2 track bitmap across 200mm x 100mm:
    // Row 0 (v ~ 0 -> z = -25): [255, 0, 0, 255]  (white margins, black center stripe)
    // Row 1 (v ~ 1 -> z = +25): [255, 0, 255, 255]
    const trackBitmap = new Uint8Array([255, 0, 0, 255, 255, 0, 255, 255]);

    // 2x1 RGBA bitmap: left pixel opaque green, right pixel 50% red over white fallback -> [1, 0.5, 0.5]
    const rgbaBitmap = new Uint8Array([0, 255, 0, 255, 255, 0, 0, 128]);

    const placements = new Map<string, View3DPlacement>([
      [
        'track',
        makePlacement('track', {
          pose: { positionMm: [0, 5, 0], orientation: IDENTITY_QUAT },
          bodies: [
            { id: 'base', kind: 'fixed', pose: IDENTITY_POSE },
            {
              id: 'rotatedTrack',
              kind: 'fixed',
              pose: { positionMm: [500, 0, 0], orientation: yaw90Quat },
            },
            {
              id: 'pitchedTrack',
              kind: 'fixed',
              pose: { positionMm: [1000, 0, 0], orientation: pitchedPoseQuat },
            },
          ],
          colliders: [
            {
              id: 'trackPlate',
              body: 'base',
              shape: { type: 'box', halfExtentsMm: [100, 5, 50] },
              surface: { map: { width: 4, height: 2, format: 'gray', data: trackBitmap } },
            },
            {
              id: 'redPlate',
              body: 'base',
              pose: { positionMm: [0, 0, 150], orientation: IDENTITY_QUAT },
              shape: { type: 'box', halfExtentsMm: [40, 5, 40] },
              surface: { color: '#ff0000' },
            },
            {
              id: 'rgbaPlate',
              body: 'base',
              pose: { positionMm: [0, 0, -150], orientation: IDENTITY_QUAT },
              shape: { type: 'box', halfExtentsMm: [50, 5, 50] },
              surface: {
                color: '#ffffff',
                map: { width: 2, height: 1, format: 'rgba', data: rgbaBitmap },
              },
            },
            {
              id: 'rotPlate',
              body: 'rotatedTrack',
              shape: { type: 'box', halfExtentsMm: [100, 5, 50] },
              surface: { map: { width: 4, height: 2, format: 'gray', data: trackBitmap } },
            },
            {
              id: 'pitchPlate',
              body: 'pitchedTrack',
              shape: { type: 'box', halfExtentsMm: [100, 5, 50] },
              surface: { map: { width: 4, height: 2, format: 'gray', data: trackBitmap } },
            },
          ],
        }),
      ],
      [
        'sensor',
        makePlacement('sensor', {
          pose: { positionMm: [0, 50, 0], orientation: IDENTITY_QUAT },
          bodies: [{ id: 'head', kind: 'fixed', pose: IDENTITY_POSE }],
          sampleRays: [
            // Exact pixel center col=0 (u=0.125 -> x=-75), row=0 (v=0.25 -> z=-25) -> 1.0
            {
              id: 'white',
              body: 'head',
              pose: { positionMm: [-75, 0, -25], orientation: downQuat },
              lengthMm: 100,
            },
            // Exact pixel center col=1 (u=0.375 -> x=-25), row=0 (v=0.25 -> z=-25) -> 0.0
            {
              id: 'black',
              body: 'head',
              pose: { positionMm: [-25, 0, -25], orientation: downQuat },
              lengthMm: 100,
            },
            // Halfway between col=0 and col=1 (u=0.25 -> x=-50), row=0 -> 0.5
            {
              id: 'edge',
              body: 'head',
              pose: { positionMm: [-50, 0, -25], orientation: downQuat },
              lengthMm: 100,
            },
            // Uniform red plate
            {
              id: 'red',
              body: 'head',
              pose: { positionMm: [0, 0, 150], orientation: downQuat },
              lengthMm: 100,
            },
            // Untextured infinite ground
            {
              id: 'ground',
              body: 'head',
              pose: { positionMm: [-400, 0, 0], orientation: downQuat },
              lengthMm: 100,
            },
            // RGBA left (u=0.25 -> x=-25, z=-150) & right (u=0.75 -> x=+25, z=-150)
            {
              id: 'rgbaLeft',
              body: 'head',
              pose: { positionMm: [-25, 0, -150], orientation: downQuat },
              lengthMm: 100,
            },
            {
              id: 'rgbaRight',
              body: 'head',
              pose: { positionMm: [25, 0, -150], orientation: downQuat },
              lengthMm: 100,
            },
            // +90 deg Yaw around +Y sends local (-75, 0, -25) to world + ( -25, 0, +75 )
            // and local (-25, 0, -25) to world + ( -25, 0, +25 ) around rotatedTrack at [500, 5, 0].
            {
              id: 'rotWhite',
              body: 'head',
              pose: { positionMm: [500 - 25, 0, 75], orientation: downQuat },
              lengthMm: 100,
            },
            {
              id: 'rotBlack',
              body: 'head',
              pose: { positionMm: [500 - 25, 0, 25], orientation: downQuat },
              lengthMm: 100,
            },
            // Pitched 15 deg ramp at [1000, 5, 0]: top face (y_local=+5) at (u=0.625 -> x=+25, v=0.75 -> z=+25)
            // After +15deg around X: z_world = y_local*sin(15) + z_local*cos(15)
            {
              id: 'pitchRow1White',
              body: 'head',
              pose: {
                positionMm: [
                  1000 + 25,
                  0,
                  5 * Math.sin((pitchDeg * Math.PI) / 180) +
                    25 * Math.cos((pitchDeg * Math.PI) / 180),
                ],
                orientation: downQuat,
              },
              lengthMm: 100,
            },
          ],
        }),
      ],
    ]);

    const world = await engine.compile(makeCompiledScene({ placements }));
    try {
      const white = world.readSampleRay('sensor', 'white');
      expect(white.hit).toBe(true);
      expect(white.reflectance).toBeCloseTo(1, 5);
      expect(white.color).toEqual([1, 1, 1]);

      const black = world.readSampleRay('sensor', 'black');
      expect(black.hit).toBe(true);
      expect(black.reflectance).toBeCloseTo(0, 5);
      expect(black.color).toEqual([0, 0, 0]);

      const edge = world.readSampleRay('sensor', 'edge');
      expect(edge.hit).toBe(true);
      expect(edge.reflectance).toBeCloseTo(0.5, 3);

      const red = world.readSampleRay('sensor', 'red');
      expect(red.hit).toBe(true);
      expect(red.color).toEqual([1, 0, 0]);
      expect(red.reflectance).toBeCloseTo(0.2126, 4);

      const ground = world.readSampleRay('sensor', 'ground');
      expect(ground.hit).toBe(true);
      expect(ground.reflectance).toBeUndefined();
      expect(ground.color).toBeUndefined();

      const rgbaLeft = world.readSampleRay('sensor', 'rgbaLeft');
      expect(rgbaLeft.color?.[0]).toBeCloseTo(0, 4);
      expect(rgbaLeft.color?.[1]).toBeCloseTo(1, 4);
      expect(rgbaLeft.color?.[2]).toBeCloseTo(0, 4);

      const rgbaRight = world.readSampleRay('sensor', 'rgbaRight');
      expect(rgbaRight.color?.[0]).toBeCloseTo(1, 4);
      expect(rgbaRight.color?.[1]).toBeCloseTo(1 - 128 / 255, 3);
      expect(rgbaRight.color?.[2]).toBeCloseTo(1 - 128 / 255, 3);

      expect(world.readSampleRay('sensor', 'rotWhite').reflectance).toBeCloseTo(1, 5);
      expect(world.readSampleRay('sensor', 'rotBlack').reflectance).toBeCloseTo(0, 5);
      expect(world.readSampleRay('sensor', 'pitchRow1White').reflectance).toBeCloseTo(1, 5);
    } finally {
      world.dispose();
    }
  });

  it('samples configured ground texture for both SampleRay reflectance and Camera RGB frames', async () => {
    const engine = createMujocoPhysicsEngine();
    // 2x2 RGBA: left column white [255,255,255], right column red [255,0,0]
    const groundRaster = {
      width: 2,
      height: 2,
      format: 'rgba' as const,
      data: new Uint8Array([
        255, 255, 255, 255, 255, 0, 0, 255, 255, 255, 255, 255, 255, 0, 0, 255,
      ]),
    };

    const downQuat: QuaternionXyzw = [Math.SQRT1_2, 0, 0, Math.SQRT1_2];
    const placements = new Map<string, View3DPlacement>([
      [
        'rig',
        makePlacement('rig', {
          pose: { positionMm: [0, 30, 0], orientation: IDENTITY_QUAT },
          bodies: [{ id: 'base', kind: 'fixed', pose: IDENTITY_POSE }],
          sampleRays: [
            {
              id: 'left',
              body: 'base',
              pose: { positionMm: [-25, 0, 0], orientation: downQuat },
              lengthMm: 60,
            },
            {
              id: 'right',
              body: 'base',
              pose: { positionMm: [25, 0, 0], orientation: downQuat },
              lengthMm: 60,
            },
            {
              id: 'outside',
              body: 'base',
              pose: { positionMm: [150, 0, 0], orientation: downQuat },
              lengthMm: 60,
            },
          ],
          cameras: [
            {
              id: 'downcam',
              body: 'base',
              pose: { positionMm: [25, 0, 0], orientation: downQuat },
              width: 8,
              height: 8,
              fovDeg: 35,
              nearMm: 5,
              farMm: 200,
              format: 'rgb',
            },
          ],
        }),
      ],
    ]);

    const clampWorld = await engine.compile(
      makeCompiledScene({
        placements,
        groundRaster,
        config: {
          ...DEFAULT_SCENE_3D_PHYSICS,
          ground: {
            ...DEFAULT_SCENE_3D_PHYSICS.ground,
            texture: { src: 'data:image/png;base64,test', sizeMm: [100, 100], repeat: false },
          },
        },
      }),
    );
    try {
      const left = clampWorld.readSampleRay('rig', 'left');
      expect(left.hit).toBe(true);
      expect(left.reflectance).toBeCloseTo(1, 4);
      expect(left.color).toEqual([1, 1, 1]);

      const right = clampWorld.readSampleRay('rig', 'right');
      expect(right.hit).toBe(true);
      expect(right.color).toEqual([1, 0, 0]);
      expect(right.reflectance).toBeCloseTo(0.2126, 4);

      const outside = clampWorld.readSampleRay('rig', 'outside');
      expect(outside.hit).toBe(true);
      expect(outside.reflectance).toBeUndefined();

      const cam = clampWorld.readCamera!('rig', 'downcam');
      // Pixel on the right side looks down at x > 0 (red right half of ground texture)
      const cIdx = (4 * 8 + 4) * 3;
      expect(cam.data[cIdx]!).toBeGreaterThan(200);
      expect(cam.data[cIdx + 1]!).toBeLessThan(20);
      expect(cam.data[cIdx + 2]!).toBeLessThan(20);
    } finally {
      clampWorld.dispose();
    }

    const repeatWorld = await engine.compile(
      makeCompiledScene({
        placements,
        groundRaster,
        config: {
          ...DEFAULT_SCENE_3D_PHYSICS,
          ground: {
            ...DEFAULT_SCENE_3D_PHYSICS.ground,
            texture: { src: 'data:image/png;base64,test', sizeMm: [100, 100], repeat: true },
          },
        },
      }),
    );
    try {
      // x = +150 mm wraps around (+150/100 + 0.5 = 2.0 -> u = 0.0 -> white left half)
      const wrapped = repeatWorld.readSampleRay('rig', 'outside');
      expect(wrapped.hit).toBe(true);
      expect(wrapped.reflectance).toBeCloseTo(1, 4);
    } finally {
      repeatWorld.dispose();
    }
  });

  it('evaluates multi-channel Biot-Savart AC wire fields, DC dipoles, and earth field with sensor rotation', async () => {
    const engine = createMujocoPhysicsEngine();
    const yaw90Quat: QuaternionXyzw = [0, Math.SQRT1_2, 0, Math.SQRT1_2];

    const placements = new Map<string, View3DPlacement>([
      [
        'track',
        makePlacement('track', {
          pose: { positionMm: [0, 0, 0], orientation: IDENTITY_QUAT },
          magneticPaths: [
            {
              id: 'wire-ac',
              channel: 'em-20khz',
              pointsMm: [
                [-5000, 0, 0],
                [5000, 0, 0],
              ],
              currentA: 1,
            },
          ],
          magnets: [
            {
              id: 'reed-trigger',
              channel: 'dc',
              pose: { positionMm: [1000, 10, 0], orientation: IDENTITY_QUAT },
              momentAm2: [0, 0.2, 0],
            },
          ],
        }),
      ],
      [
        'probe',
        makePlacement('probe', {
          pose: { positionMm: [0, 50, 0], orientation: IDENTITY_QUAT },
          bodies: [
            { id: 'acHead', kind: 'fixed', pose: IDENTITY_POSE },
            {
              id: 'rotatedCompass',
              kind: 'fixed',
              pose: { positionMm: [500, 0, 0], orientation: yaw90Quat },
            },
            {
              id: 'nearMagnet',
              kind: 'fixed',
              pose: { positionMm: [1000, -30, 0], orientation: IDENTITY_QUAT },
            },
          ],
          magneticSensors: [
            {
              id: 'acSensor',
              body: 'acHead',
              pose: IDENTITY_POSE,
              channel: 'em-20khz',
            },
            {
              id: 'compassIdentity',
              body: 'acHead',
              pose: IDENTITY_POSE,
              channel: 'dc',
            },
            {
              id: 'compassYaw90',
              body: 'rotatedCompass',
              pose: IDENTITY_POSE,
              channel: 'dc',
            },
            {
              id: 'reed',
              body: 'nearMagnet',
              pose: IDENTITY_POSE,
              channel: 'dc',
              includeEarthField: false,
            },
          ],
        }),
      ],
    ]);

    const world = await engine.compile({
      document: {
        version: 2,
        dependencies: {},
        instances: [
          { id: 'track', device: 'test:track', pose: IDENTITY_POSE },
          {
            id: 'probe',
            device: 'test:probe',
            pose: { positionMm: [0, 50, 0], orientation: IDENTITY_QUAT },
          },
        ],
        mounts: [],
        connections: [],
      },
      config: {
        ...DEFAULT_SCENE_3D_PHYSICS,
        earthMagneticFieldUt: [0, -35, -30],
      },
      placements,
    });

    try {
      // AC channel at y = 50mm above 10m wire along +X with 1A:
      // B = µ0*I / (2*pi*r) = 4 µT along +Z (right-hand rule: +X x +Y = +Z), isolated from earth field & DC magnet.
      const ac = world.readMagneticField!('probe', 'acSensor');
      expect(ac.fieldUt[0]).toBeCloseTo(0, 4);
      expect(ac.fieldUt[1]).toBeCloseTo(0, 4);
      expect(ac.fieldUt[2]).toBeCloseTo(4, 1);
      expect(ac.magnitudeUt).toBeCloseTo(4, 1);

      // DC compass reflects earth field rotated by +90 deg CCW about +Y:
      // local +X now aligns with world -Z (North, B = -30 along -Z) -> local Bx = +30 µT
      const c0 = world.readMagneticField!('probe', 'compassIdentity');
      const c90 = world.readMagneticField!('probe', 'compassYaw90');
      expect(c0.fieldUt[1]).toBeCloseTo(-35, 1);
      expect(c0.fieldUt[2]).toBeLessThan(-25);
      expect(c90.fieldUt[0]).toBeCloseTo(30, 0);
      expect(c90.fieldUt[2]).toBeCloseTo(0, 0);

      // Reed switch 10mm above dipole moment [0, 0.2, 0]: B_y = 0.1 * 2*0.2 / 0.01^3 = 40000 µT = 40 mT
      const reed = world.readMagneticField!('probe', 'reed');
      expect(reed.fieldUt[1]).toBeGreaterThan(35000);
      expect(reed.magnitudeUt).toBeGreaterThan(35000);
    } finally {
      world.dispose();
    }
  });

  it('simulates GNSS ENU/WGS-84 mapping, deterministic drift, and sky raycast occlusion', async () => {
    const engine = createMujocoPhysicsEngine();
    const placements = new Map<string, View3DPlacement>([
      [
        'rover',
        makePlacement('rover', {
          pose: { positionMm: [0, 50, -10000], orientation: IDENTITY_QUAT },
          bodies: [
            { id: 'open', kind: 'fixed', pose: IDENTITY_POSE },
            {
              id: 'sheltered',
              kind: 'fixed',
              pose: { positionMm: [5000, 0, 0], orientation: IDENTITY_QUAT },
            },
          ],
          gnssSensors: [
            {
              id: 'gpsOpen',
              body: 'open',
              pose: IDENTITY_POSE,
              horizontalStdM: 0.5,
              verticalStdM: 1,
              velocityStdMS: 0,
              driftTauSec: 10,
            },
            {
              id: 'gpsRoof',
              body: 'sheltered',
              pose: IDENTITY_POSE,
              horizontalStdM: 0.5,
              verticalStdM: 1,
              velocityStdMS: 0,
              driftTauSec: 10,
            },
          ],
        }),
      ],
      [
        'roof',
        makePlacement('roof', {
          pose: { positionMm: [5000, 500, -10000], orientation: IDENTITY_QUAT },
          bodies: [{ id: 'slab', kind: 'fixed', pose: IDENTITY_POSE }],
          colliders: [
            {
              id: 'slabCol',
              body: 'slab',
              shape: { type: 'box', halfExtentsMm: [2000, 20, 2000] },
            },
          ],
        }),
      ],
    ]);

    const compileWorld = () =>
      engine.compile({
        document: {
          version: 2,
          dependencies: {},
          instances: [
            {
              id: 'rover',
              device: 'test:rover',
              pose: { positionMm: [0, 50, -10000], orientation: IDENTITY_QUAT },
            },
            {
              id: 'roof',
              device: 'test:roof',
              pose: { positionMm: [5000, 500, -10000], orientation: IDENTITY_QUAT },
            },
          ],
          mounts: [],
          connections: [],
        },
        config: {
          ...DEFAULT_SCENE_3D_PHYSICS,
          ground: { ...DEFAULT_SCENE_3D_PHYSICS.ground, enabled: false },
          geoOrigin: { latDeg: 31.2304, lonDeg: 121.4737, altM: 10, headingDeg: 0 },
        },
        placements,
        simulationSeed: 2026,
      });

    const w1 = await compileWorld();
    const w2 = await compileWorld();
    try {
      for (let i = 0; i < 5; i += 1) {
        w1.step(0.01, 1);
        w2.step(0.01, 1);
      }

      const open1 = w1.readGnss!('rover', 'gpsOpen');
      const open2 = w2.readGnss!('rover', 'gpsOpen');
      expect(open1).toEqual(open2);
      expect(open1.fix).toBe(2);
      expect(open1.satellites).toBe(12);
      expect(open1.enuM[1]).toBeCloseTo(10, 0); // z = -10000mm -> North +10m
      expect(open1.latDeg).toBeGreaterThan(31.2304);
      expect(open1.latDeg - 31.2304).toBeCloseTo((10 / 6378137) * (180 / Math.PI), 4);
      expect(open1.altM).toBeCloseTo(10.05, 0);

      // Large roof directly above sheltered sensor occludes sky hemisphere -> 0 satellites, no fix
      const roof = w1.readGnss!('rover', 'gpsRoof');
      expect(roof.satellites).toBeLessThan(4);
      expect(roof.fix).toBe(0);
      expect(roof.hdop).toBeGreaterThan(10);

      w1.reset();
      const afterReset = w1.readGnss!('rover', 'gpsOpen');
      expect(afterReset.satellites).toBe(12);
      for (let i = 0; i < 5; i += 1) w1.step(0.01, 1);
      expect(w1.readGnss!('rover', 'gpsOpen')).toEqual(open1);
    } finally {
      w1.dispose();
      w2.dispose();
    }
  });

  it('renders gray, rgb, and depth frames deterministically via Worker software rasterizer', async () => {
    const engine = createMujocoPhysicsEngine();
    const stripBitmap = new Uint8Array([255, 0, 255, 0]); // 4x1 alternating white/black stripes

    const placements = new Map<string, View3DPlacement>([
      [
        'arena',
        makePlacement('arena', {
          pose: IDENTITY_POSE,
          bodies: [{ id: 'stage', kind: 'fixed', pose: IDENTITY_POSE }],
          colliders: [
            {
              id: 'redBlock',
              body: 'stage',
              // Negative X = right side of camera looking along +Z from z = -300
              pose: { positionMm: [-110, 60, 100], orientation: IDENTITY_QUAT },
              shape: { type: 'box', halfExtentsMm: [45, 45, 40] },
              surface: { color: '#ff0000' },
            },
            {
              id: 'stripeBoard',
              body: 'stage',
              pose: { positionMm: [110, 60, 120], orientation: IDENTITY_QUAT },
              shape: { type: 'box', halfExtentsMm: [60, 45, 5] },
              surface: {
                map: { width: 4, height: 1, format: 'gray', data: stripBitmap },
              },
            },
          ],
        }),
      ],
      [
        'bot',
        makePlacement('bot', {
          pose: { positionMm: [0, 60, -300], orientation: IDENTITY_QUAT },
          bodies: [{ id: 'camBody', kind: 'fixed', pose: IDENTITY_POSE }],
          cameras: [
            {
              id: 'rgbCam',
              body: 'camBody',
              pose: IDENTITY_POSE,
              width: 64,
              height: 48,
              fovDeg: 70,
              nearMm: 10,
              farMm: 2000,
              format: 'rgb',
            },
            {
              id: 'grayCam',
              body: 'camBody',
              pose: IDENTITY_POSE,
              width: 32,
              height: 24,
              fovDeg: 70,
              nearMm: 10,
              farMm: 2000,
              format: 'gray',
            },
            {
              id: 'depthCam',
              body: 'camBody',
              pose: IDENTITY_POSE,
              width: 64,
              height: 48,
              fovDeg: 70,
              nearMm: 10,
              farMm: 2000,
              format: 'depth',
            },
          ],
        }),
      ],
    ]);

    const world = await engine.compile({
      document: {
        version: 2,
        dependencies: {},
        instances: [
          { id: 'arena', device: 'test:arena', pose: IDENTITY_POSE },
          {
            id: 'bot',
            device: 'test:bot',
            pose: { positionMm: [0, 60, -300], orientation: IDENTITY_QUAT },
          },
        ],
        mounts: [],
        connections: [],
      },
      config: DEFAULT_SCENE_3D_PHYSICS,
      placements,
    });

    try {
      const rgb = world.readCamera!('bot', 'rgbCam');
      expect(rgb.data).toBeInstanceOf(Uint8Array);
      expect(rgb.data.length).toBe(64 * 48 * 3);

      // Determinism + warmed software rasterizer throughput
      const t0 = performance.now();
      const rgb2 = world.readCamera!('bot', 'rgbCam');
      const elapsedMs = performance.now() - t0;
      expect(elapsedMs).toBeLessThan(100);
      expect(rgb.data).toEqual(rgb2.data);

      // Right half (row = 24, col = 42 -> vx ~ 0.306 -> x ~ -110mm) hits the red box front face (ambient 0.35 * 255 = 89)
      const rightMid = (24 * 64 + 42) * 3;
      const rVal = rgb.data[rightMid]!;
      const gVal = rgb.data[rightMid + 1]!;
      expect(rVal).toBeGreaterThan(80);
      expect(gVal).toBe(0);

      // Grayscale frame renders without error
      const gray = world.readCamera!('bot', 'grayCam');
      expect(gray.data).toBeInstanceOf(Uint8Array);
      expect(gray.data.length).toBe(32 * 24);

      // Depth camera: right-center hits red box front face at z = 60mm from cam z = -300mm -> depth 360mm
      const depth = world.readCamera!('bot', 'depthCam');
      expect(depth.data).toBeInstanceOf(Float32Array);
      expect(depth.data[24 * 64 + 42]!).toBeCloseTo(360, 0);
      // Top-center sky pixel misses everything -> farMm (2000)
      expect(depth.data[2 * 64 + 32]!).toBeCloseTo(2000, 1);
    } finally {
      world.dispose();
    }
  });

  it('scans 360-beam LiDAR rayArray accurately within performance budget', async () => {
    const engine = createMujocoPhysicsEngine();
    const placements = new Map([
      [
        'wall',
        makePlacement('wall', {
          pose: { positionMm: [0, 100, 300], orientation: IDENTITY_QUAT },
          bodies: [{ id: 'b', kind: 'fixed', pose: IDENTITY_POSE }],
          colliders: [
            {
              id: 'box',
              body: 'b',
              pose: IDENTITY_POSE,
              shape: { type: 'box', halfExtentsMm: [250, 100, 50] },
            },
          ],
        }),
      ],
      [
        'bot',
        makePlacement('bot', {
          pose: { positionMm: [0, 100, -100], orientation: IDENTITY_QUAT },
          bodies: [{ id: 'rig', kind: 'fixed', pose: IDENTITY_POSE }],
          rayArrays: [
            {
              id: 'lidar',
              body: 'rig',
              pose: IDENTITY_POSE,
              azimuthDeg: Array.from({ length: 360 }, (_, i) => i - 180),
              elevationDeg: [0],
              maxRangeMm: 2000,
            },
          ],
        }),
      ],
    ]);

    const world = await engine.compile({
      document: {
        version: 2,
        dependencies: {},
        instances: [
          {
            id: 'wall',
            device: 'test:wall',
            pose: { positionMm: [0, 100, 300], orientation: IDENTITY_QUAT },
          },
          {
            id: 'bot',
            device: 'test:bot',
            pose: { positionMm: [0, 100, -100], orientation: IDENTITY_QUAT },
          },
        ],
        mounts: [],
        connections: [],
      },
      config: DEFAULT_SCENE_3D_PHYSICS,
      placements,
    });

    try {
      const scanWarmup = world.readRayArray!('bot', 'lidar');
      const t0 = performance.now();
      const scan = world.readRayArray!('bot', 'lidar');
      const elapsedMs = performance.now() - t0;
      expect(elapsedMs).toBeLessThan(200);
      expect(scan.distancesMm).toEqual(scanWarmup.distancesMm);
      expect(scan.azimuthCount).toBe(360);
      expect(scan.elevationCount).toBe(1);
      expect(scan.distancesMm.length).toBe(360);
      // az = 0 deg is index 180 -> hits wall front face at z = 250 from -100 -> 350mm
      expect(scan.hits[180]).toBe(1);
      expect(scan.distancesMm[180]!).toBeCloseTo(350, 1);
      // az = -180 deg (index 0) points behind (-Z) -> miss at maxRangeMm
      expect(scan.hits[0]).toBe(0);
      expect(scan.distancesMm[0]!).toBeCloseTo(2000, 1);
    } finally {
      world.dispose();
    }
  });

  it('supports joint spring stiffness/springRef and reads 6-axis force/torque sensor', async () => {
    const engine = createMujocoPhysicsEngine();
    const placements = new Map([
      [
        'springRig',
        makePlacement('springRig', {
          pose: { positionMm: [0, 400, 0], orientation: IDENTITY_QUAT },
          bodies: [
            { id: 'base', kind: 'fixed', pose: IDENTITY_POSE },
            { id: 'arm', kind: 'dynamic', pose: IDENTITY_POSE, massKg: 1 },
          ],
          colliders: [
            {
              id: 'armBox',
              body: 'arm',
              pose: IDENTITY_POSE,
              shape: { type: 'box', halfExtentsMm: [40, 40, 40] },
            },
          ],
          joints: [
            {
              id: 'j',
              parentBody: 'base',
              childBody: 'arm',
              kind: 'hinge',
              localPose: IDENTITY_POSE,
              stiffness: 20,
              springRef: 0.25,
              damping: 2,
            },
          ],
          encoders: [{ id: 'enc', joint: 'j' }],
          forceTorqueSensors: [{ id: 'ft', body: 'arm', pose: IDENTITY_POSE }],
        }),
      ],
    ]);

    const world = await engine.compile({
      document: {
        version: 2,
        dependencies: {},
        instances: [
          {
            id: 'springRig',
            device: 'test:spring',
            pose: { positionMm: [0, 400, 0], orientation: IDENTITY_QUAT },
          },
        ],
        mounts: [],
        connections: [],
      },
      config: DEFAULT_SCENE_3D_PHYSICS,
      placements,
    });

    try {
      const ft0 = world.readForceTorque!('springRig', 'ft');
      // Gravity is 9.81 N along -Y; support force is ~+9.81 N along +Y in sensor frame,
      // and spring pulled toward +0.25 rad induces restoring torque around Z.
      expect(Math.hypot(...ft0.forceN)).toBeCloseTo(9.81, 0);
      expect(Math.abs(ft0.torqueNm[2]!)).toBeGreaterThan(1);

      for (let i = 0; i < 120; i += 1) {
        world.step(1 / 120, 4);
      }
      const enc = world.readEncoder('springRig', 'enc');
      // Spring converges close to springRef = 0.25 rad
      expect(enc.position).toBeCloseTo(0.25, 1);
    } finally {
      world.dispose();
    }
  });

  it('supports ball joints and closed-loop equality connect constraints', async () => {
    const engine = createMujocoPhysicsEngine();
    const placements = new Map([
      [
        'linkage',
        makePlacement('linkage', {
          pose: { positionMm: [0, 500, 0], orientation: IDENTITY_QUAT },
          bodies: [
            { id: 'base', kind: 'fixed', pose: IDENTITY_POSE },
            {
              id: 'armA',
              kind: 'dynamic',
              pose: { positionMm: [0, 0, 0], orientation: IDENTITY_QUAT },
              massKg: 0.5,
            },
            {
              id: 'armB',
              kind: 'dynamic',
              pose: { positionMm: [100, 0, 0], orientation: IDENTITY_QUAT },
              massKg: 0.5,
            },
          ],
          colliders: [
            {
              id: 'cA',
              body: 'armA',
              pose: { positionMm: [50, 0, 0], orientation: IDENTITY_QUAT },
              shape: { type: 'box', halfExtentsMm: [50, 15, 15] },
            },
            {
              id: 'cB',
              body: 'armB',
              pose: { positionMm: [-50, 0, 0], orientation: IDENTITY_QUAT },
              shape: { type: 'box', halfExtentsMm: [50, 15, 15] },
            },
          ],
          joints: [
            {
              id: 'hingeA',
              parentBody: 'base',
              childBody: 'armA',
              kind: 'hinge',
              localPose: IDENTITY_POSE,
              damping: 0.5,
            },
            {
              id: 'ballB',
              parentBody: 'base',
              childBody: 'armB',
              kind: 'ball',
              localPose: { positionMm: [200, 0, 0], orientation: IDENTITY_QUAT },
              stiffness: 1,
              damping: 0.2,
            },
          ],
          equalityConstraints: [
            {
              id: 'loop',
              kind: 'connect',
              bodyA: 'armA',
              bodyB: 'armB',
              anchorMm: [100, 0, 0],
            },
          ],
        }),
      ],
    ]);

    const world = await engine.compile({
      document: {
        version: 2,
        dependencies: {},
        instances: [
          {
            id: 'linkage',
            device: 'test:linkage',
            pose: { positionMm: [0, 500, 0], orientation: IDENTITY_QUAT },
          },
        ],
        mounts: [],
        connections: [],
      },
      config: DEFAULT_SCENE_3D_PHYSICS,
      placements,
    });

    try {
      // Push armB out-of-plane along Z to exercise 3-DOF ball joint while connect constraint holds tips together
      world.applyExternalWrench({
        instanceId: 'linkage',
        bodyId: 'armB',
        forceN: [0, 0, 2],
      });
      for (let i = 0; i < 60; i += 1) {
        world.step(1 / 120, 4);
      }
      const { bodyPoses } = world.snapshotPoses();
      const idxB = world.bodyIndex('linkage', 'armB')!;
      // ballB allows out-of-plane Z motion while stay near anchor height
      const zbMm = bodyPoses[idxB * 7 + 2]!;
      expect(Math.abs(zbMm)).toBeGreaterThan(1);
    } finally {
      world.dispose();
    }
  });

  it('pulls dynamic body across air gap before flush-welding and releasing via dynamicWeld', async () => {
    const engine = createMujocoPhysicsEngine();
    const compileTwoStage = async (pullForceN?: number) => {
      const placements = new Map([
        [
          'gripper',
          makePlacement('gripper', {
            pose: { positionMm: [0, 200, 0], orientation: IDENTITY_QUAT },
            bodies: [{ id: 'head', kind: 'fixed', pose: IDENTITY_POSE }],
            colliders: [
              {
                id: 'pad',
                body: 'head',
                pose: IDENTITY_POSE,
                shape: { type: 'box', halfExtentsMm: [30, 15, 30] },
              },
            ],
            dynamicWelds: [
              {
                id: 'mag',
                body: 'head',
                pose: { positionMm: [0, -15, 0], orientation: IDENTITY_QUAT },
                maxDistanceMm: 50,
                ...(pullForceN === undefined ? {} : { pullForceN }),
              },
            ],
          }),
        ],
        [
          'cube',
          makePlacement('cube', {
            pose: { positionMm: [0, 140, 0], orientation: IDENTITY_QUAT },
            bodies: [{ id: 'box', kind: 'dynamic', pose: IDENTITY_POSE, massKg: 0.25 }],
            colliders: [
              {
                id: 'col',
                body: 'box',
                pose: IDENTITY_POSE,
                shape: { type: 'box', halfExtentsMm: [25, 25, 25] },
              },
            ],
          }),
        ],
      ]);

      return engine.compile({
        document: {
          version: 2,
          dependencies: {},
          instances: [
            {
              id: 'gripper',
              device: 'test:gripper',
              pose: { positionMm: [0, 200, 0], orientation: IDENTITY_QUAT },
            },
            {
              id: 'cube',
              device: 'test:cube',
              pose: { positionMm: [0, 140, 0], orientation: IDENTITY_QUAT },
            },
          ],
          mounts: [],
          connections: [],
        },
        config: DEFAULT_SCENE_3D_PHYSICS,
        placements,
      });
    };

    const world = await compileTwoStage(10);
    try {
      expect(world.readWeld!('gripper', 'mag')).toEqual({ engaged: false, attached: false });

      // At 20 mm surface gap (> 6 mm default attachDistanceMm), engaging starts pulling instead of locking in air.
      const engagedState = world.setWeld!('gripper', 'mag', true);
      expect(engagedState).toEqual({ engaged: true, attached: false });

      const midDebug = world.snapshotSensorDebug!({ dynamicWelds: true });
      expect(midDebug.dynamicWelds?.[0]?.pulling).toBe(true);
      expect(midDebug.dynamicWelds?.[0]?.targetMm).toBeDefined();

      // Step up to ~1s until magnetic force lifts cube flush against gripper (<= 6 mm gap)
      for (let i = 0; i < 120; i += 1) {
        world.step(1 / 120, 4);
        if (world.readWeld!('gripper', 'mag').attached) break;
      }
      expect(world.readWeld!('gripper', 'mag')).toEqual({
        engaged: true,
        attached: true,
        targetInstanceId: 'cube',
        targetBodyId: 'box',
      });

      const heldIdx = world.bodyIndex('cube', 'box')!;
      for (let i = 0; i < 40; i += 1) {
        world.step(1 / 120, 4);
      }
      const heldPoses = world.snapshotPoses().bodyPoses;
      // Cube was pulled upward from y=140mm up toward pad underside (185 - 25 = 160mm) and stays held
      expect(heldPoses[heldIdx * 7 + 1]!).toBeGreaterThan(152);

      const releasedState = world.setWeld!('gripper', 'mag', false);
      expect(releasedState).toEqual({ engaged: false, attached: false });

      for (let i = 0; i < 40; i += 1) {
        world.step(1 / 120, 4);
      }
      const droppedPoses = world.snapshotPoses().bodyPoses;
      // Cube falls to the ground (~25mm center height)
      expect(droppedPoses[heldIdx * 7 + 1]!).toBeLessThan(80);
    } finally {
      world.dispose();
    }

    // pullForceN: 0 preserves immediate in-place locking inside maxDistanceMm
    const instantWorld = await compileTwoStage(0);
    try {
      expect(instantWorld.setWeld!('gripper', 'mag', true)).toEqual({
        engaged: true,
        attached: true,
        targetInstanceId: 'cube',
        targetBodyId: 'box',
      });
    } finally {
      instantWorld.dispose();
    }
  });

  it('evaluates scalar field falloffs and RF/optical beacons with LOS attenuation', async () => {
    const engine = createMujocoPhysicsEngine();
    const placements = new Map([
      [
        'env',
        makePlacement('env', {
          pose: IDENTITY_POSE,
          bodies: [{ id: 'base', kind: 'fixed', pose: IDENTITY_POSE }],
          colliders: [
            {
              id: 'wall',
              body: 'base',
              pose: { positionMm: [500, 100, 0], orientation: IDENTITY_QUAT },
              shape: { type: 'box', halfExtentsMm: [40, 150, 150] },
            },
          ],
          scalarSources: [
            {
              id: 'sInv',
              body: 'base',
              channel: 'inv',
              pose: IDENTITY_POSE,
              intensity: 100,
              falloff: 'inverseSquare',
              radiusMm: 100,
            },
            {
              id: 'sGauss',
              body: 'base',
              channel: 'gauss',
              pose: IDENTITY_POSE,
              intensity: 100,
              falloff: 'gaussian',
              radiusMm: 100,
            },
            {
              id: 'sLin',
              body: 'base',
              channel: 'lin',
              pose: IDENTITY_POSE,
              intensity: 100,
              falloff: 'linear',
              radiusMm: 100,
            },
          ],
          scalarSensors: [
            {
              id: 'pInv',
              body: 'base',
              channel: 'inv',
              pose: { positionMm: [100, 0, 0], orientation: IDENTITY_QUAT },
              ambient: 10,
            },
            {
              id: 'pGauss',
              body: 'base',
              channel: 'gauss',
              pose: { positionMm: [100, 0, 0], orientation: IDENTITY_QUAT },
              ambient: 10,
            },
            {
              id: 'pLin',
              body: 'base',
              channel: 'lin',
              pose: { positionMm: [50, 0, 0], orientation: IDENTITY_QUAT },
              ambient: 10,
            },
          ],
          beacons: [
            {
              id: 'open',
              body: 'base',
              channel: 'uwb',
              pose: { positionMm: [0, 100, 500], orientation: IDENTITY_QUAT },
              txPowerDbm: 0,
              pathLossExp: 2,
            },
            {
              id: 'blocked',
              body: 'base',
              channel: 'uwb',
              pose: { positionMm: [1000, 100, 0], orientation: IDENTITY_QUAT },
              txPowerDbm: 0,
              pathLossExp: 2,
            },
          ],
        }),
      ],
      [
        'rover',
        makePlacement('rover', {
          pose: { positionMm: [0, 100, 0], orientation: IDENTITY_QUAT },
          bodies: [{ id: 'ch', kind: 'fixed', pose: IDENTITY_POSE }],
          beacons: [
            {
              id: 'selfBeacon',
              body: 'ch',
              channel: 'uwb',
              pose: IDENTITY_POSE,
            },
          ],
          beaconReceivers: [
            {
              id: 'uwb',
              body: 'ch',
              channel: 'uwb',
              pose: IDENTITY_POSE,
              maxRangeMm: 5000,
              checkLos: true,
            },
          ],
        }),
      ],
    ]);

    const world = await engine.compile({
      document: {
        version: 2,
        dependencies: {},
        instances: [
          { id: 'env', device: 'test:env', pose: IDENTITY_POSE },
          {
            id: 'rover',
            device: 'test:rover',
            pose: { positionMm: [0, 100, 0], orientation: IDENTITY_QUAT },
          },
        ],
        mounts: [],
        connections: [],
      },
      config: DEFAULT_SCENE_3D_PHYSICS,
      placements,
    });

    try {
      expect(world.readScalarField!('env', 'pInv').value).toBeCloseTo(60, 3);
      expect(world.readScalarField!('env', 'pGauss').value).toBeCloseTo(
        10 + 100 * Math.exp(-0.5),
        3,
      );
      expect(world.readScalarField!('env', 'pLin').value).toBeCloseTo(60, 3);

      const scan = world.readBeacon!('rover', 'uwb');
      // Self-beacon on rover is excluded
      expect(scan.detections.length).toBe(2);
      const [first, second] = scan.detections;
      expect(first!.beaconId).toBe('open');
      expect(first!.distanceMm).toBeCloseTo(500, 1);
      expect(first!.azimuthDeg).toBeCloseTo(0, 1);
      expect(first!.lineOfSight).toBe(true);
      expect(first!.rssiDbm).toBeCloseTo(6.02, 1);

      expect(second!.beaconId).toBe('blocked');
      expect(second!.distanceMm).toBeCloseTo(1000, 1);
      expect(second!.azimuthDeg).toBeCloseTo(90, 1);
      expect(second!.lineOfSight).toBe(false);
      // 1m path loss = 0 dBm minus 12 dB NLOS penalty
      expect(second!.rssiDbm).toBeCloseTo(-12, 1);
    } finally {
      world.dispose();
    }
  });

  it('snapshots noiseless sensor debug telemetry without perturbing deterministic RNG streams', async () => {
    const engine = createMujocoPhysicsEngine();
    const placements = new Map<string, View3DPlacement>([
      [
        'env',
        makePlacement('env', {
          pose: IDENTITY_POSE,
          bodies: [{ id: 'stage', kind: 'fixed', pose: IDENTITY_POSE }],
          colliders: [
            {
              id: 'wall',
              body: 'stage',
              pose: { positionMm: [0, 80, 400], orientation: IDENTITY_QUAT },
              shape: { type: 'box', halfExtentsMm: [120, 80, 20] },
              surface: { color: '#ff0000' },
            },
          ],
          beacons: [
            {
              id: 'clear',
              body: 'stage',
              channel: 'uwb',
              pose: { positionMm: [250, 80, 0], orientation: IDENTITY_QUAT },
            },
            {
              id: 'occluded',
              body: 'stage',
              channel: 'uwb',
              pose: { positionMm: [0, 80, 700], orientation: IDENTITY_QUAT },
            },
          ],
        }),
      ],
      [
        'cargo',
        makePlacement('cargo', {
          pose: { positionMm: [0, 60, 160], orientation: IDENTITY_QUAT },
          bodies: [{ id: 'box', kind: 'dynamic', pose: IDENTITY_POSE, massKg: 0.25 }],
          colliders: [
            {
              id: 'boxCol',
              body: 'box',
              pose: IDENTITY_POSE,
              shape: { type: 'box', halfExtentsMm: [20, 20, 20] },
            },
          ],
        }),
      ],
      [
        'bot',
        makePlacement('bot', {
          pose: { positionMm: [0, 80, 0], orientation: IDENTITY_QUAT },
          bodies: [
            { id: 'base', kind: 'fixed', pose: IDENTITY_POSE },
            {
              id: 'arm',
              kind: 'dynamic',
              massKg: 0.2,
              pose: { positionMm: [0, 0, 80], orientation: IDENTITY_QUAT },
            },
          ],
          colliders: [
            {
              id: 'armCol',
              body: 'arm',
              pose: IDENTITY_POSE,
              shape: { type: 'box', halfExtentsMm: [15, 10, 40] },
            },
          ],
          joints: [
            {
              id: 'armJoint',
              kind: 'hinge',
              parentBody: 'base',
              childBody: 'arm',
              localPose: { positionMm: [0, 0, 0], orientation: IDENTITY_QUAT },
            },
          ],
          rayArrays: [
            {
              id: 'lidar',
              body: 'base',
              pose: { positionMm: [0, 35, 0], orientation: IDENTITY_QUAT },
              azimuthDeg: [-90, 0, 90],
              elevationDeg: [0],
              maxRangeMm: 1000,
              noiseStdMm: 5,
            },
          ],
          dynamicWelds: [
            {
              id: 'mag',
              body: 'arm',
              pose: { positionMm: [0, 0, 80], orientation: IDENTITY_QUAT },
              maxDistanceMm: 60,
            },
          ],
          forceTorqueSensors: [
            {
              id: 'wristFt',
              body: 'arm',
              pose: IDENTITY_POSE,
              noise: { forceStdN: 0.5, torqueStdNm: 0.05 },
            },
          ],
          beaconReceivers: [
            {
              id: 'rx',
              body: 'base',
              channel: 'uwb',
              pose: IDENTITY_POSE,
              maxRangeMm: 3000,
              rangeNoiseStdMm: 10,
              checkLos: true,
            },
          ],
          cameras: [
            {
              id: 'camA',
              body: 'base',
              pose: IDENTITY_POSE,
              width: 16,
              height: 12,
              fovDeg: 60,
              nearMm: 10,
              farMm: 1000,
              format: 'rgb',
            },
            {
              id: 'camB',
              body: 'base',
              pose: IDENTITY_POSE,
              width: 8,
              height: 6,
              fovDeg: 60,
              nearMm: 10,
              farMm: 1000,
              format: 'depth',
            },
            {
              id: 'camDistorted',
              body: 'base',
              pose: IDENTITY_POSE,
              width: 16,
              height: 12,
              fovDeg: 140,
              nearMm: 10,
              farMm: 1000,
              format: 'gray',
              lens: {
                model: 'fisheye',
                fovAxis: 'diagonal',
                k1: -0.05,
                vignette: 0.25,
                noiseStd: 6,
              },
            },
          ],
        }),
      ],
    ]);

    const compileWorld = () =>
      engine.compile({
        document: {
          version: 2,
          dependencies: {},
          instances: [
            { id: 'env', device: 'test:env', pose: IDENTITY_POSE },
            {
              id: 'cargo',
              device: 'test:cargo',
              pose: { positionMm: [0, 60, 160], orientation: IDENTITY_QUAT },
            },
            {
              id: 'bot',
              device: 'test:bot',
              pose: { positionMm: [0, 80, 0], orientation: IDENTITY_QUAT },
            },
          ],
          mounts: [],
          connections: [],
        },
        config: {
          ...DEFAULT_SCENE_3D_PHYSICS,
          ground: { ...DEFAULT_SCENE_3D_PHYSICS.ground, enabled: false },
        },
        placements,
        simulationSeed: 99,
      });

    const wDebug = await compileWorld();
    const wClean = await compileWorld();

    try {
      wDebug.setWeld!('bot', 'mag', true);
      wClean.setWeld!('bot', 'mag', true);
      for (let i = 0; i < 4; i += 1) {
        wDebug.step(0.005, 2);
        wClean.step(0.005, 2);
      }

      const snap = wDebug.snapshotSensorDebug!({
        rayArrays: true,
        dynamicWelds: true,
        beacons: true,
        forceTorque: true,
        cameras: [
          { instanceId: 'bot', cameraId: 'camB' },
          { instanceId: 'bot', cameraId: 'camDistorted' },
        ],
      });

      expect(snap.rayArrays?.length).toBe(1);
      const lidar = snap.rayArrays![0]!;
      expect(lidar.hits).toEqual(new Uint8Array([0, 1, 0]));
      expect(lidar.endpointsMm.length).toBe(9);
      // Forward (+Z) ray hits wall front face at z = 380 mm
      expect(lidar.endpointsMm[5]!).toBeCloseTo(380, 1);

      expect(snap.dynamicWelds?.length).toBe(1);
      expect(snap.dynamicWelds![0]!.engaged).toBe(true);
      expect(snap.dynamicWelds![0]!.attached).toBe(true);
      expect(snap.dynamicWelds![0]!.targetMm).toBeDefined();

      expect(snap.beaconLinks?.length).toBe(2);
      const clearLink = snap.beaconLinks!.find((l) => l.beaconId === 'clear')!;
      const occludedLink = snap.beaconLinks!.find((l) => l.beaconId === 'occluded')!;
      expect(clearLink.los).toBe(true);
      expect(occludedLink.los).toBe(false);

      expect(snap.forceTorques?.length).toBe(1);
      expect(snap.forceTorques![0]!.forceWorldN.every(Number.isFinite)).toBe(true);

      // Only requested camB and camDistorted should be rendered
      expect(snap.cameras?.length).toBe(2);
      expect(snap.cameras![0]!.cameraId).toBe('camB');
      expect(snap.cameras![0]!.format).toBe('depth');
      expect(snap.cameras![0]!.data).toBeInstanceOf(Float32Array);
      expect(snap.cameras![1]!.cameraId).toBe('camDistorted');
      expect(snap.cameras![1]!.format).toBe('gray');
      expect(snap.cameras![1]!.data).toBeInstanceOf(Uint8Array);

      const roundtrip = decodeReplaySensorDebugSnapshot(encodeReplaySensorDebugSnapshot(snap));
      expect(roundtrip.cameras?.length).toBe(2);
      expect(Array.from(roundtrip.cameras![1]!.data as Uint8Array)).toEqual(
        Array.from(snap.cameras![1]!.data as Uint8Array),
      );

      // RNG streams remain bit-identical vs world without snapshotSensorDebug calls
      expect(wDebug.readRayArray!('bot', 'lidar')).toEqual(wClean.readRayArray!('bot', 'lidar'));
      expect(wDebug.readForceTorque!('bot', 'wristFt')).toEqual(
        wClean.readForceTorque!('bot', 'wristFt'),
      );
      expect(wDebug.readBeacon!('bot', 'rx')).toEqual(wClean.readBeacon!('bot', 'rx'));
      expect(wDebug.readCamera!('bot', 'camDistorted')).toEqual(
        wClean.readCamera!('bot', 'camDistorted'),
      );
    } finally {
      wDebug.dispose();
      wClean.dispose();
    }
  });

  it('evaluates scene-level magnetic paths (including ramps), optical tapes, and collision walls', async () => {
    const engine = createMujocoPhysicsEngine();
    const downQuat: QuaternionXyzw = [Math.SQRT1_2, 0, 0, Math.SQRT1_2];
    const placements = new Map<string, View3DPlacement>([
      [
        'ramp',
        makePlacement('ramp', {
          bodies: [{ id: 'base', kind: 'fixed', pose: IDENTITY_POSE }],
          colliders: [
            {
              id: 'deck',
              body: 'base',
              pose: { positionMm: [0, 20, 0], orientation: IDENTITY_QUAT },
              shape: { type: 'box', halfExtentsMm: [80, 20, 80] },
              surface: { color: '#f8fafc', reflectance: 0.9 },
            },
          ],
        }),
      ],
      [
        'probe',
        makePlacement('probe', {
          pose: { positionMm: [0, 55, 0], orientation: IDENTITY_QUAT },
          bodies: [{ id: 'rig', kind: 'fixed', pose: IDENTITY_POSE }],
          sampleRays: [
            {
              id: 'irOnTape',
              body: 'rig',
              pose: { positionMm: [0, 0, 0], orientation: downQuat },
              lengthMm: 60,
            },
            {
              id: 'irOffTape',
              body: 'rig',
              pose: { positionMm: [45, 0, 0], orientation: downQuat },
              lengthMm: 60,
            },
          ],
          magneticSensors: [
            {
              id: 'acCoil',
              body: 'rig',
              pose: { positionMm: [0, 0, 0], orientation: IDENTITY_QUAT },
              channel: 'ac',
            },
          ],
          cameras: [
            {
              id: 'downCam',
              body: 'rig',
              pose: { positionMm: [0, 25, 0], orientation: downQuat },
              width: 16,
              height: 16,
              fovDeg: 70,
              nearMm: 5,
              farMm: 500,
              format: 'rgb',
            },
          ],
          rayArrays: [
            {
              id: 'lidar',
              body: 'rig',
              pose: { positionMm: [0, 0, 0], orientation: IDENTITY_QUAT },
              azimuthDeg: [0],
              maxRangeMm: 1000,
            },
          ],
        }),
      ],
      [
        'mover',
        makePlacement('mover', {
          pose: { positionMm: [140, 20, 140], orientation: IDENTITY_QUAT },
          bodies: [{ id: 'box', kind: 'dynamic', pose: IDENTITY_POSE, massKg: 0.5 }],
          colliders: [
            { id: 'hull', body: 'box', shape: { type: 'box', halfExtentsMm: [20, 20, 20] } },
          ],
        }),
      ],
    ]);

    const world = await engine.compile({
      document: {
        version: 2,
        dependencies: {},
        instances: [
          { id: 'ramp', device: 'test:ramp', pose: IDENTITY_POSE },
          {
            id: 'probe',
            device: 'test:probe',
            pose: { positionMm: [0, 55, 0], orientation: IDENTITY_QUAT },
          },
          {
            id: 'mover',
            device: 'test:mover',
            pose: { positionMm: [140, 20, 140], orientation: IDENTITY_QUAT },
          },
        ],
        mounts: [],
        connections: [],
        paths: [
          {
            id: 'ramp-tape-em',
            kind: 'tape',
            pointsMm: [
              [0, 0.6, -160],
              [0, 40.6, 0],
              [0, 0.6, 160],
            ],
            sampledPointsMm: [
              [0, 0.6, -160],
              [0, 40.6, -60],
              [0, 40.6, 0],
              [0, 40.6, 60],
              [0, 0.6, 160],
            ],
            widthMm: 24,
            color: '#111111',
            reflectance: 0.05,
            magnetic: { channel: 'ac', currentA: 2.0 },
          },
          {
            id: 'front-wall',
            kind: 'wall',
            pointsMm: [
              [-150, 0, 220],
              [150, 0, 220],
            ],
            heightMm: 120,
            thicknessMm: 16,
            color: '#ef4444',
          },
        ],
      },
      config: DEFAULT_SCENE_3D_PHYSICS,
      placements,
    });

    try {
      // 1. SampleRay hits dark tape draped atop ramp (y = 40.6) vs bright ramp deck outside tape
      const onTape = world.readSampleRay('probe', 'irOnTape');
      const offTape = world.readSampleRay('probe', 'irOffTape');
      expect(onTape.hit).toBe(true);
      expect(onTape.reflectance).toBeCloseTo(0.05, 3);
      expect(offTape.hit).toBe(true);
      expect(offTape.reflectance).toBeCloseTo(0.9, 3);

      // 2. Magnetic sensor reads non-zero AC field from the elevated 3D tape/wire over the ramp
      const mag = world.readMagneticField!('probe', 'acCoil');
      expect(mag.magnitudeUt).toBeGreaterThan(5);

      // 3. Camera sees the dark tape strip at center pixel (dark) vs bright deck edge
      const cam = world.readCamera!('probe', 'downCam');
      const centerIdx = (8 * 16 + 8) * 3;
      const sideIdx = (8 * 16 + 1) * 3;
      expect(cam.data[centerIdx]!).toBeLessThan(40);
      expect(cam.data[sideIdx]!).toBeGreaterThan(150);

      // 4. Wall path blocks LiDAR ray at z = 220 - 8 = 212 mm
      const scan = world.readRayArray!('probe', 'lidar');
      expect(scan.hits[0]).toBe(1);
      expect(scan.distancesMm[0]!).toBeCloseTo(212, 1);

      // 5. Dynamic box launched toward +Z stops before crossing the wall at z = 212
      world.applyExternalWrench({
        instanceId: 'mover',
        bodyId: 'box',
        forceN: [0, 0, 25],
        durationMs: 250,
      });
      for (let i = 0; i < 60; i += 1) {
        world.step(0.005, 2);
      }
      const frame = world.snapshotPoses();
      const moverIdx = world.bodyIndex('mover', 'box')!;
      const zMm = frame.bodyPoses[moverIdx * 7 + 2]!;
      expect(zMm).toBeLessThan(205);
    } finally {
      world.dispose();
    }
  });

  it('supports pre-allocated pool lifecycle, instance-local pose/velocity, bodyFlags, weld/sensor isolation, and reset', async () => {
    const engine = createMujocoPhysicsEngine();
    // Instance rotated +90 deg around +Y (local +X -> world -Z, local +Z -> world +X)
    const rotY90: QuaternionXyzw = [0, Math.SQRT1_2, 0, Math.SQRT1_2];
    const rotInstPose: Scene3DPose = { positionMm: [100, 0, 200], orientation: rotY90 };

    const placements = new Map<string, View3DPlacement>([
      [
        'pool',
        makePlacement('pool', {
          pose: rotInstPose,
          bodies: [
            { id: 'base', kind: 'fixed', pose: IDENTITY_POSE },
            {
              id: 'stone',
              kind: 'dynamic',
              pose: { positionMm: [0, 50, 0], orientation: IDENTITY_QUAT },
              massKg: 0.2,
              initiallyActive: false,
            },
            {
              id: 'mover',
              kind: 'dynamic',
              pose: { positionMm: [500, 25, 0], orientation: IDENTITY_QUAT },
              massKg: 0.5,
              controllable: true,
            },
          ],
          colliders: [
            {
              id: 'stoneCol',
              body: 'stone',
              pose: IDENTITY_POSE,
              shape: { type: 'box', halfExtentsMm: [15, 15, 15] },
              surface: { color: '#111111', reflectance: 0.1 },
            },
            {
              id: 'moverCol',
              body: 'mover',
              pose: IDENTITY_POSE,
              shape: { type: 'box', halfExtentsMm: [20, 20, 20] },
            },
          ],
          magnets: [
            {
              id: 'stoneMag',
              body: 'stone',
              pose: IDENTITY_POSE,
              momentAm2: [0, 2.0, 0],
            },
          ],
          scalarSources: [
            {
              id: 'stoneHeat',
              body: 'stone',
              channel: 'heat',
              pose: IDENTITY_POSE,
              intensity: 500,
              falloff: 'linear',
              radiusMm: 500,
            },
          ],
          beacons: [
            {
              id: 'stoneBeacon',
              body: 'stone',
              channel: 'rf',
              pose: IDENTITY_POSE,
            },
          ],
        }),
      ],
      [
        'probe',
        makePlacement('probe', {
          pose: IDENTITY_POSE,
          bodies: [{ id: 'rig', kind: 'fixed', pose: IDENTITY_POSE }],
          sampleRays: [
            {
              id: 'downRay',
              body: 'rig',
              pose: {
                positionMm: [100, 120, 200],
                orientation: [Math.SQRT1_2, 0, 0, Math.SQRT1_2],
              },
              lengthMm: 100,
            },
          ],
          cameras: [
            {
              id: 'cam',
              body: 'rig',
              pose: {
                positionMm: [100, 120, 200],
                orientation: [Math.SQRT1_2, 0, 0, Math.SQRT1_2],
              },
              width: 9,
              height: 9,
              fovDeg: 60,
              nearMm: 5,
              farMm: 300,
              format: 'depth',
            },
          ],
          rayArrays: [
            {
              id: 'lidar',
              body: 'rig',
              pose: { positionMm: [100, 50, 250], orientation: IDENTITY_QUAT },
              azimuthDeg: [-180], // -Z in Mica points toward world [100, 50, 150]
              maxRangeMm: 500,
            },
          ],
          magneticSensors: [
            {
              id: 'mag',
              body: 'rig',
              channel: 'earth',
              pose: { positionMm: [100, 50, 150], orientation: IDENTITY_QUAT },
            },
          ],
          scalarSensors: [
            {
              id: 'therm',
              body: 'rig',
              channel: 'heat',
              pose: { positionMm: [100, 50, 150], orientation: IDENTITY_QUAT },
              ambient: 20,
            },
          ],
          beaconReceivers: [
            {
              id: 'rx',
              body: 'rig',
              channel: 'rf',
              pose: { positionMm: [100, 50, 150], orientation: IDENTITY_QUAT },
              maxRangeMm: 1000,
            },
          ],
          dynamicWelds: [
            {
              id: 'grip',
              body: 'rig',
              pose: { positionMm: [100, 50, 150], orientation: IDENTITY_QUAT },
              maxDistanceMm: 60,
              pullForceN: 0,
            },
          ],
        }),
      ],
    ]);

    const world = await engine.compile(makeCompiledScene({ placements }));
    try {
      const stoneIdx = world.bodyIndex('pool', 'stone')!;
      const moverIdx = world.bodyIndex('pool', 'mover')!;
      const baseIdx = world.bodyIndex('pool', 'base')!;

      // 1. Initial frame flags: stone inactive (VISIBLE=0), others VISIBLE=1, DISCONTINUOUS=0
      const f0 = world.snapshotPoses();
      expect(f0.bodyFlags).toBeInstanceOf(Uint8Array);
      expect(f0.bodyFlags![stoneIdx]).toBe(0);
      expect(f0.bodyFlags![moverIdx]).toBe(PHYSICS_BODY_FLAG_VISIBLE);
      expect(f0.bodyFlags![baseIdx]).toBe(PHYSICS_BODY_FLAG_VISIBLE);

      // 2. Step 120 times while inactive: stone stays pinned without gravity drift/divergence,
      // and all sensors/weld ignore the inactive stone even when probe overlaps its local [50, 50, 0] -> world [100, 50, 150]
      world.setWeld!('probe', 'grip', true);
      for (let i = 0; i < 120; i += 1) {
        world.step(1 / 120, 2);
      }
      expect(world.readBodyState!('pool', 'stone').active).toBe(false);
      expect(world.readWeld!('probe', 'grip').attached).toBe(false);
      expect(world.readSampleRay('probe', 'downRay').hit).toBe(false);
      expect(world.readRayArray!('probe', 'lidar').hits[0]).toBe(0);
      expect(world.readCamera!('probe', 'cam').data[4 * 9 + 4]).toBeCloseTo(120, 1);
      expect(world.readMagneticField!('probe', 'mag').magnitudeUt).toBeCloseTo(0, 4);
      expect(world.readScalarField!('probe', 'therm').value).toBeCloseTo(20, 4);
      expect(world.readBeacon!('probe', 'rx').detections).toHaveLength(0);

      // 3. Activate stone at instance-local [50, 50, 0] -> under rotY90 + [100, 0, 200], world = [100, 50, 150]
      // Wait first move stone slightly off-center at world [100, 50, 200] (instance-local [0, 50, 0]) to verify camera/ray under instance center, then place at [50, 50, 0]
      const activated = world.setBodyState!('pool', 'stone', {
        active: true,
        pose: { positionMm: [50, 50, 0], orientation: IDENTITY_QUAT },
        linearVelocityMmS: [10, 0, 0],
        angularVelocityRadS: [0, 0, 0],
      });
      expect(activated.active).toBe(true);
      expect(activated.pose.positionMm[0]).toBeCloseTo(50, 3);
      expect(activated.pose.positionMm[1]).toBeCloseTo(50, 3);
      expect(activated.pose.positionMm[2]).toBeCloseTo(0, 3);
      expect(activated.linearVelocityMmS[0]).toBeCloseTo(10, 3);

      // DISCONTINUOUS & VISIBLE set on first snapshot after activation, DISCONTINUOUS cleared on next
      const fAct = world.snapshotPoses();
      expect(fAct.bodyFlags![stoneIdx]).toBe(
        PHYSICS_BODY_FLAG_VISIBLE | PHYSICS_BODY_FLAG_DISCONTINUOUS,
      );
      expect(fAct.bodyPoses[stoneIdx * 7 + 0]).toBeCloseTo(100, 2);
      expect(fAct.bodyPoses[stoneIdx * 7 + 1]).toBeCloseTo(50, 2);
      expect(fAct.bodyPoses[stoneIdx * 7 + 2]).toBeCloseTo(150, 2);

      const fAct2 = world.snapshotPoses();
      expect(fAct2.bodyFlags![stoneIdx]).toBe(PHYSICS_BODY_FLAG_VISIBLE);

      // Now LiDAR, magnet, scalar source, beacon, and weld all see the active stone!
      expect(world.readRayArray!('probe', 'lidar').hits[0]).toBe(1);
      expect(world.readScalarField!('probe', 'therm').value).toBeGreaterThan(100);
      expect(world.readBeacon!('probe', 'rx').detections).toHaveLength(1);
      world.step(1 / 120, 2);
      expect(world.readWeld!('probe', 'grip').attached).toBe(true);
      expect(world.readWeld!('probe', 'grip').targetBodyId).toBe('stone');

      // Moving an attached active body via pose auto-detaches the dynamicWeld and emits DISCONTINUOUS
      world.setBodyState!('pool', 'stone', {
        pose: { positionMm: [0, 50, 0], orientation: IDENTITY_QUAT }, // world [100, 50, 200] directly under downRay/cam!
        linearVelocityMmS: [0, 0, 0],
        angularVelocityRadS: [0, 0, 0],
      });
      expect(world.readWeld!('probe', 'grip').attached).toBe(false);
      expect(world.readSampleRay('probe', 'downRay').hit).toBe(true);
      expect(world.readCamera!('probe', 'cam').data[4 * 9 + 4]).toBeCloseTo(55, 0);
      expect(world.snapshotPoses().bodyFlags![stoneIdx]).toBe(
        PHYSICS_BODY_FLAG_VISIBLE | PHYSICS_BODY_FLAG_DISCONTINUOUS,
      );

      // Verify angularVelocityRadS around instance-local +Y when body is rotated (checks body-local qvel[3..5] transform!)
      const rotZ45: QuaternionXyzw = [0, 0, Math.sin(Math.PI / 8), Math.cos(Math.PI / 8)];
      const spinInit = world.setBodyState!('pool', 'stone', {
        pose: { positionMm: [0, 400, 0], orientation: rotZ45 },
        linearVelocityMmS: [0, 0, 0],
        angularVelocityRadS: [0, 6, 0],
      });
      expect(spinInit.angularVelocityRadS[0]).toBeCloseTo(0, 3);
      expect(spinInit.angularVelocityRadS[1]).toBeCloseTo(6, 3);
      expect(spinInit.angularVelocityRadS[2]).toBeCloseTo(0, 3);
      world.step(1 / 120, 4);
      const spinAfter = world.readBodyState!('pool', 'stone');
      // After one small free-fall step, spin around instance Y remains dominant (~6 rad/s)
      expect(spinAfter.angularVelocityRadS[1]).toBeGreaterThan(5.0);
      expect(Math.abs(spinAfter.angularVelocityRadS[0])).toBeLessThan(0.5);
      expect(Math.abs(spinAfter.angularVelocityRadS[2])).toBeLessThan(0.5);

      // Deactivating auto-detaches weld (re-attach first) and hides from sensors & bodyFlags
      world.setBodyState!('pool', 'stone', {
        pose: { positionMm: [50, 50, 0], orientation: IDENTITY_QUAT },
      });
      world.step(1 / 120, 2);
      expect(world.readWeld!('probe', 'grip').attached).toBe(true);
      const deactivated = world.setBodyState!('pool', 'stone', { active: false });
      expect(deactivated.active).toBe(false);
      expect(world.readWeld!('probe', 'grip').attached).toBe(false);
      const fDeact = world.snapshotPoses();
      expect(fDeact.bodyFlags![stoneIdx]).toBe(PHYSICS_BODY_FLAG_DISCONTINUOUS);
      expect(world.snapshotPoses().bodyFlags![stoneIdx]).toBe(0);

      // Reset restores initiallyActive state
      world.setBodyState!('pool', 'stone', {
        active: true,
        pose: { positionMm: [10, 80, 10], orientation: IDENTITY_QUAT },
      });
      world.reset();
      expect(world.readBodyState!('pool', 'stone').active).toBe(false);
      expect(world.readBodyState!('pool', 'mover').active).toBe(true);
      expect(world.snapshotPoses().bodyFlags![stoneIdx]).toBe(0);

      // Handle isolation & validation via createInstancePhysicsBridge
      const bridge = createInstancePhysicsBridge(world, 'pool', placements.get('pool')!);
      expect(() => bridge.setBodyState!('base', { active: false })).toThrow(
        /unknown-handle|no registered/i,
      );
      try {
        bridge.setBodyState!('base', { active: false });
      } catch (err) {
        expect((err as { code?: string }).code).toBe('physics/unknown-handle');
      }
      try {
        bridge.setBodyState!('stone', {
          pose: { positionMm: [Number.NaN, 0, 0], orientation: IDENTITY_QUAT },
        });
      } catch (err) {
        expect((err as { code?: string }).code).toBe('physics/invalid-body-state');
      }
      const otherBridge = createInstancePhysicsBridge(world, 'probe', placements.get('probe')!);
      expect(() => otherBridge.readBodyState!('stone')).toThrow();
    } finally {
      world.dispose();
    }
  });

  it('runs an end-to-end stone dispenser co-simulation spawning and dropping a stone onto a board', async () => {
    const deviceIr = await compileDDL(`
      device StonePool() {
        pin out;
      }
    `);

    const manifest: UnifiedDeviceManifest = {
      publisher: 'test',
      name: 'stone-pool',
      version: '1.0.0',
      engines: { mica: '^1.0.0' },
      displayName: 'Stone Pool',
      pins: { out: {} },
      entries: { view3d: 'view3d.js' },
      model: {
        entry: 'model.js',
        methods: {
          spawn: {
            params: {
              type: 'object',
              properties: { xMm: { type: 'number' }, zMm: { type: 'number' } },
            },
            returns: { type: 'boolean' },
          },
        },
      },
    };
    const { registry, dependencies } = buildRegistry({
      'test:stone-pool': {
        manifest,
        files: {
          'model.js': `
            export const model = ${JSON.stringify(deviceIr)};
            export function create(ctx) {
              return {
                methods: {
                  spawn({ xMm, zMm }) {
                    const state = ctx.physics.setBodyState('stone0', {
                      active: true,
                      pose: { positionMm: [xMm, 60, zMm], orientation: [0, 0, 0, 1] },
                      linearVelocityMmS: [0, 0, 0],
                      angularVelocityRadS: [0, 0, 0],
                    });
                    return state.active;
                  },
                },
                sync() {},
                dispose() {},
              };
            }
          `,
          'view3d.js': `
            export function create(ctx) {
              ctx.addBody({ id: 'board', kind: 'fixed', pose: { positionMm: [0, 10, 0], orientation: [0, 0, 0, 1] } });
              ctx.addCollider({ id: 'boardCol', body: 'board', shape: { type: 'box', halfExtentsMm: [150, 10, 150] } });
              ctx.addBody({ id: 'stone0', kind: 'dynamic', pose: { positionMm: [0, 60, 0], orientation: [0, 0, 0, 1] }, massKg: 0.05, initiallyActive: false });
              ctx.addCollider({ id: 'stone0Col', body: 'stone0', shape: { type: 'box', halfExtentsMm: [11, 5, 11] } });
              return {};
            }
          `,
        },
      },
    });

    const STONE_POOL_ID = '66666666-6666-4666-8666-666666666661';
    const sim = await createScene3DCoSimulation({
      document: {
        version: 2,
        dependencies,
        instances: [{ id: STONE_POOL_ID, device: 'test:stone-pool', pose: IDENTITY_POSE }],
        mounts: [],
        connections: [],
        physics: {
          ...DEFAULT_SCENE_3D_PHYSICS,
          stepMs: 2,
          substeps: 2,
        },
      },
      registry,
      loadModule: loadJs,
      poseThrottleMs: Infinity,
    });

    try {
      const stoneIdx = sim.bodyOrder.findIndex((b) => b.bodyId === 'stone0');
      expect(stoneIdx).toBeGreaterThanOrEqual(0);

      const initialFrame = sim.world.snapshotPoses();
      expect(initialFrame.bodyFlags![stoneIdx]).toBe(0);

      const frames: PhysicsWorldPoseFrame[] = [];
      sim.onDidPoseFrame((f) => frames.push(f));

      const ok = await sim.getModel(STONE_POOL_ID).methods['spawn']?.({ xMm: 30, zMm: -20 });
      expect(ok).toBe(true);

      const afterSpawn = sim.world.snapshotPoses();
      expect(afterSpawn.bodyFlags![stoneIdx]).toBe(
        PHYSICS_BODY_FLAG_VISIBLE | PHYSICS_BODY_FLAG_DISCONTINUOUS,
      );
      expect(afterSpawn.bodyPoses[stoneIdx * 7 + 0]).toBeCloseTo(30, 2);
      expect(afterSpawn.bodyPoses[stoneIdx * 7 + 1]).toBeCloseTo(60, 2);
      expect(afterSpawn.bodyPoses[stoneIdx * 7 + 2]).toBeCloseTo(-20, 2);

      for (let i = 0; i < 150; i += 1) {
        await sim.step(false);
      }
      const landed = sim.world.snapshotPoses();
      expect(landed.bodyFlags![stoneIdx]).toBe(PHYSICS_BODY_FLAG_VISIBLE);
      // Board top face at y = 20 mm, stone half-height = 5 mm -> settles near y = 25 mm
      expect(landed.bodyPoses[stoneIdx * 7 + 0]).toBeCloseTo(30, 0);
      expect(landed.bodyPoses[stoneIdx * 7 + 1]).toBeCloseTo(25, 0);
      expect(landed.bodyPoses[stoneIdx * 7 + 2]).toBeCloseTo(-20, 0);
    } finally {
      await sim.dispose();
    }
  });
});
