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
  type CompiledPhysicsScene,
  type PhysicsWorldPoseFrame,
  type QuaternionXyzw,
  type View3DPlacement,
} from '@mica-js/sdk/view3d';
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
      physics: { stepMs: 5, substeps: 5, ground: false },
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
});
