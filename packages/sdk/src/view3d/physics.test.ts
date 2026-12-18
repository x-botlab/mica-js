import { createHash } from 'node:crypto';
import { toTimePs } from '@mica-js/core';
import { compileDDL } from '@mica-js/ddl';
import type {
  DeviceLock,
  DeviceRegistry,
  PackageFiles,
  UnifiedDeviceManifest,
} from '@mica-js/document/fused';
import type { Scene3DDocument, Scene3DPose } from '@mica-js/document/scene-3d';
import { describe, expect, it } from 'vitest';
import { createHeadlessRuntime, type RuntimeDiagnostic } from '../fused/index.js';
import {
  PhysicsRuntimeError,
  assembleScene3DElectrical,
  createHeadlessView3DRenderScene,
  createInstancePhysicsBridge,
  createView3DSession,
  type PhysicsWorld,
  type View3DPlacement,
} from './index.js';

const MOTOR_DEVICE = 'test:motor-3d';
const SENSOR_DEVICE = 'test:sensor-3d';
const MOTOR_ID = '11111111-1111-4111-8111-111111111111';
const SENSOR_ID = '22222222-2222-4222-8222-222222222222';
const WIRE_ID = '33333333-3333-4333-8333-333333333333';
const IDENTITY: Scene3DPose['orientation'] = [0, 0, 0, 1];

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
    packages.set(id, {
      lock: { id, version: entry.manifest.version, integrity },
      table,
      files,
    });
    dependencies[id] = { version: entry.manifest.version, integrity };
  }

  return {
    dependencies,
    registry: {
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
    },
  };
}

function loadJs(source: Uint8Array): Promise<unknown> {
  return import(
    /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
  );
}

describe('view3d physics declarations and bridge isolation', () => {
  it('registers colliders, inertial bodies, slide/hinge joints, actuators, and sensors', async () => {
    const { registry, dependencies } = buildRegistry({
      'test:robot': {
        manifest: {
          publisher: 'test',
          name: 'robot',
          version: '1.0.0',
          engines: { mica: '^1.0.0' },
          displayName: 'Robot',
          entries: { view3d: 'view3d.js' },
        },
        files: {
          'view3d.js': `export function create(ctx) {
            const id = [0, 0, 0, 1];
            ctx.addBody({ id: 'base', kind: 'dynamic', massKg: 0.5, comMm: [0, 20, 0], inertiaKgMm2: [100, 120, 90], pose: { positionMm: [0, 0, 0], orientation: id } });
            ctx.addBody({ id: 'wheel', kind: 'dynamic', massKg: 0.1, pose: { positionMm: [50, 0, 0], orientation: id } });
            ctx.addBody({ id: 'lift', kind: 'dynamic', massKg: 0.2, pose: { positionMm: [0, 30, 0], orientation: id } });
            ctx.addCollider({ id: 'c-box', body: 'base', shape: { type: 'box', halfExtentsMm: [20, 30, 15] }, material: { friction: [0.9, 0.01, 0.0002], restitution: 0.1, densityKgM3: 1200 }, collisionGroup: 1, collisionMask: 3 });
            ctx.addCollider({ id: 'c-cyl', body: 'wheel', shape: { type: 'cylinder', radiusMm: 34, halfLengthMm: 10 } });
            ctx.addCollider({ id: 'c-sph', body: 'base', shape: { type: 'sphere', radiusMm: 5 } });
            ctx.addCollider({ id: 'c-cap', body: 'lift', shape: { type: 'capsule', radiusMm: 4, halfLengthMm: 10 } });
            ctx.addCollider({ id: 'c-hull', body: 'base', shape: { type: 'convexHull', verticesMm: [[0,0,0],[10,0,0],[0,10,0],[0,0,10]] } });
            ctx.addJoint({ id: 'axle', parentBody: 'base', childBody: 'wheel', kind: 'hinge', localPose: { positionMm: [50, 0, 0], orientation: id }, damping: 0.01, frictionLoss: 0.002, armature: 0.0005 });
            ctx.addJoint({ id: 'rail', parentBody: 'base', childBody: 'lift', kind: 'slide', localPose: { positionMm: [0, 30, 0], orientation: id }, limits: [-10, 40] });
            ctx.addActuator({ id: 'drive', joint: 'axle', mode: 'torque', maxEffort: 2, kp: 10, kv: 1, gear: 1 });
            ctx.addImu({ id: 'imu', body: 'base', pose: { positionMm: [0, 25, 0], orientation: id }, noise: { accelStdMmS2: 5, gyroStdRadS: 0.001 } });
            ctx.addEncoder({ id: 'enc', joint: 'axle' });
            ctx.addContactSensor({ id: 'touch', collider: 'c-cyl' });
            return {};
          }`,
        },
      },
    });

    const doc: Scene3DDocument = {
      version: 2,
      dependencies,
      instances: [
        {
          id: MOTOR_ID,
          device: 'test:robot',
          pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
        },
      ],
      mounts: [],
      connections: [],
    };
    const session = await createView3DSession({
      document: doc,
      registry,
      loadModule: loadJs,
      createRenderScene: createHeadlessView3DRenderScene,
    });
    try {
      const placement = session.placements.get(MOTOR_ID);
      expect(placement?.colliders).toHaveLength(5);
      expect(placement?.joints).toHaveLength(2);
      expect(placement?.actuators).toHaveLength(1);
      expect(placement?.imus).toHaveLength(1);
      expect(placement?.encoders).toHaveLength(1);
      expect(placement?.contactSensors).toHaveLength(1);
    } finally {
      session.dispose();
    }
  });

  it('rejects invalid physics declarations and enforces per-instance bridge handle isolation', async () => {
    const cases: { name: string; script: string; expected: RegExp }[] = [
      {
        name: 'fixed body with massKg',
        script: `export function create(ctx) { ctx.addBody({ id: 'b', kind: 'fixed', massKg: 1, pose: { positionMm: [0,0,0], orientation: [0,0,0,1] } }); return {}; }`,
        expected: /physics\/invalid-inertial/,
      },
      {
        name: 'convex hull with too few vertices',
        script: `export function create(ctx) { ctx.addCollider({ id: 'c', shape: { type: 'convexHull', verticesMm: [[0,0,0],[1,0,0],[0,1,0]] } }); return {}; }`,
        expected: /physics\/invalid-collider/,
      },
      {
        name: 'joint with invalid limits',
        script: `export function create(ctx) {
          ctx.addBody({ id: 'a', kind: 'fixed', pose: { positionMm: [0,0,0], orientation: [0,0,0,1] } });
          ctx.addBody({ id: 'b', kind: 'dynamic', massKg: 1, pose: { positionMm: [0,0,0], orientation: [0,0,0,1] } });
          ctx.addJoint({ id: 'j', parentBody: 'a', childBody: 'b', kind: 'hinge', localPose: { positionMm: [0,0,0], orientation: [0,0,0,1] }, limits: [1, 1] });
          return {};
        }`,
        expected: /physics\/invalid-joint/,
      },
      {
        name: 'encoder targeting fixed joint',
        script: `export function create(ctx) {
          ctx.addBody({ id: 'a', kind: 'fixed', pose: { positionMm: [0,0,0], orientation: [0,0,0,1] } });
          ctx.addBody({ id: 'b', kind: 'dynamic', massKg: 1, pose: { positionMm: [0,0,0], orientation: [0,0,0,1] } });
          ctx.addJoint({ id: 'j', parentBody: 'a', childBody: 'b', kind: 'fixed', localPose: { positionMm: [0,0,0], orientation: [0,0,0,1] } });
          ctx.addEncoder({ id: 'e', joint: 'j' });
          return {};
        }`,
        expected: /physics\/invalid-sensor/,
      },
    ];

    for (const item of cases) {
      const { registry, dependencies } = buildRegistry({
        'test:bad': {
          manifest: {
            publisher: 'test',
            name: 'bad',
            version: '1.0.0',
            engines: { mica: '^1.0.0' },
            displayName: 'Bad',
            entries: { view3d: 'view3d.js' },
          },
          files: { 'view3d.js': item.script },
        },
      });
      await expect(
        createView3DSession({
          document: {
            version: 2,
            dependencies,
            instances: [
              {
                id: MOTOR_ID,
                device: 'test:bad',
                pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
              },
            ],
            mounts: [],
            connections: [],
          },
          registry,
          loadModule: loadJs,
          createRenderScene: createHeadlessView3DRenderScene,
        }),
      ).rejects.toThrow(item.expected);
    }

    const placement: View3DPlacement = {
      instanceId: MOTOR_ID,
      pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
      mount: undefined,
      bodies: [],
      colliders: [],
      joints: [],
      actuators: [{ id: 'drive', joint: 'axle' }],
      connectors: [],
      contacts: [],
      snapSurfaces: [],
      sampleRays: [],
      imus: [],
      encoders: [{ id: 'enc', joint: 'axle' }],
      contactSensors: [],
    };
    const world: PhysicsWorld = {
      bodyCount: 0,
      bodyIndex: () => undefined,
      setActuator() {},
      applyExternalWrench() {},
      readImu: () => ({ accelMmS2: [0, 9806.65, 0], gyroRadS: [0, 0, 0], orientation: IDENTITY }),
      readEncoder: () => ({ position: 1, velocity: 2, effort: 3 }),
      readSampleRay: () => ({ hit: false, distanceMm: 50, normal: [0, 0, 0] }),
      readContact: () => ({ inContact: false, normalForceN: 0 }),
      step() {},
      snapshotPoses: () => ({ bodyPoses: new Float32Array(0) }),
      reset() {},
      dispose() {},
    };
    const bridge = createInstancePhysicsBridge(world, MOTOR_ID, placement);
    expect(bridge.readEncoder('enc')).toEqual({ position: 1, velocity: 2, effort: 3 });
    expect(() => bridge.setActuator('other-motor', 1)).toThrow(PhysicsRuntimeError);
    expect(() => bridge.readImu('enc')).toThrow(
      /physics\/unknown-handle|not.*imu|no registered imu/,
    );
    expect(() => bridge.setActuator('drive', Number.NaN)).toThrow(/non-finite/);
  });
});

describe('electrical-physics lockstep co-simulation', () => {
  it('runs electrical -> actuator -> physics -> syncPhysics loop, resets cleanly, and faults on divergence', async () => {
    const motorIR = await compileDDL(`
device MotorDriver() {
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
device AngleSensor() {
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

    const { registry, dependencies } = buildRegistry({
      [MOTOR_DEVICE]: {
        manifest: {
          publisher: 'test',
          name: 'motor-3d',
          version: '1.0.0',
          engines: { mica: '^1.0.0' },
          displayName: 'Motor',
          entries: { view3d: 'view3d.js' },
          pins: { drive: {} },
          model: {
            entry: 'model.js',
            methods: { setTorque: { params: { type: 'number' }, returns: { type: 'null' } } },
          },
        },
        files: {
          'view3d.js': `export function create(ctx) {
            const id = [0, 0, 0, 1];
            ctx.addBody({ id: 'base', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: id } });
            ctx.addBody({ id: 'rotor', kind: 'dynamic', massKg: 0.5, pose: { positionMm: [0, 0, 0], orientation: id } });
            ctx.addJoint({ id: 'axle', parentBody: 'base', childBody: 'rotor', kind: 'hinge', localPose: { positionMm: [0, 0, 0], orientation: id } });
            ctx.addActuator({ id: 'motor', joint: 'axle', mode: 'torque' });
            ctx.addContact({ id: 'drive-pad', body: 'base', pinId: 'drive', positionMm: [0, 0, 0] });
            return {};
          }`,
          'model.js': `export const model = ${JSON.stringify(motorIR)};
            export function create(ctx) {
              return {
                methods: {
                  setTorque(value) {
                    ctx.inputs.cmd.send(value);
                    return null;
                  },
                },
                sync(batch) {
                  for (const message of batch.outputs['applied'] ?? []) {
                    ctx.physics?.setActuator('motor', message.value);
                  }
                },
                dispose() {},
              };
            }`,
        },
      },
      [SENSOR_DEVICE]: {
        manifest: {
          publisher: 'test',
          name: 'sensor-3d',
          version: '1.0.0',
          engines: { mica: '^1.0.0' },
          displayName: 'Sensor',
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
            ctx.addBody({ id: 'shaft', kind: 'dynamic', massKg: 0.1, pose: { positionMm: [0, 0, 0], orientation: id } });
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
                  for (const message of batch.outputs['reported'] ?? []) {
                    latest = message.value;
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

    const sceneDoc: Scene3DDocument = {
      version: 2,
      physics: { stepMs: 10 },
      dependencies,
      instances: [
        {
          id: MOTOR_ID,
          device: MOTOR_DEVICE,
          pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
        },
        {
          id: SENSOR_ID,
          device: SENSOR_DEVICE,
          pose: { positionMm: [20, 0, 0], orientation: IDENTITY },
        },
      ],
      mounts: [],
      connections: [
        {
          id: WIRE_ID,
          from: { instance: MOTOR_ID, contact: 'drive-pad' },
          to: { instance: SENSOR_ID, contact: 'signal-pad' },
        },
      ],
    };

    const viewSession = await createView3DSession({
      document: sceneDoc,
      registry,
      loadModule: loadJs,
      createRenderScene: createHeadlessView3DRenderScene,
    });
    const assembled = assembleScene3DElectrical(viewSession.document, viewSession.placements);
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) throw new Error('Assembly failed');

    let torque = 0;
    let omega = 0;
    let theta = 0;
    let divergeOnStep = false;
    let disposed = false;

    const world: PhysicsWorld = {
      bodyCount: 0,
      bodyIndex: () => undefined,
      setActuator(_instanceId, _actuatorId, command) {
        torque = command;
      },
      applyExternalWrench() {},
      readImu: () => ({ accelMmS2: [0, 9806.65, 0], gyroRadS: [0, 0, 0], orientation: IDENTITY }),
      readEncoder: () => ({ position: theta, velocity: omega, effort: torque }),
      readSampleRay: () => ({ hit: false, distanceMm: 50, normal: [0, 0, 0] }),
      readContact: () => ({ inContact: false, normalForceN: 0 }),
      step(stepSec) {
        if (divergeOnStep) {
          throw new PhysicsRuntimeError('physics/diverged', 'Simulated state exploded to NaN.');
        }
        const inertia = 0.01;
        omega += (torque / inertia) * stepSec;
        theta += omega * stepSec;
      },
      snapshotPoses: () => ({ bodyPoses: new Float32Array(0) }),
      reset() {
        torque = 0;
        omega = 0;
        theta = 0;
        divergeOnStep = false;
      },
      dispose() {
        disposed = true;
      },
    };

    const diagnostics: RuntimeDiagnostic[] = [];
    const runtime = await createHeadlessRuntime({
      document: assembled.document,
      registry,
      loadModule: async (files, path) => loadJs(await files.read(path)),
      step: toTimePs(10, 'ms'),
      onDiagnostic: (entry) => diagnostics.push(entry),
      physics: {
        getBridge(instanceId) {
          const placement = viewSession.placements.get(instanceId);
          return placement === undefined
            ? undefined
            : createInstancePhysicsBridge(world, instanceId, placement);
        },
        step(stepSec) {
          world.step(stepSec, 1);
        },
        reset() {
          world.reset();
        },
        dispose() {
          world.dispose();
        },
      },
    });

    try {
      await runtime.getModel(MOTOR_ID).methods['setTorque']?.(0.5);
      // Step 1: electrical drives torque=0.5 -> physics advances theta -> syncPhysics sends theta
      await runtime.step();
      const thetaAfter1 = theta;
      expect(thetaAfter1).toBeGreaterThan(0);

      // Step 2: electrical board consumes thetaAfter1 in sync(batch) and physics advances further
      await runtime.step();
      expect(theta).toBeGreaterThan(thetaAfter1);
      const angle1 = Number(await runtime.getModel(SENSOR_ID).methods['getAngle']?.(null));
      expect(angle1).toBeCloseTo(thetaAfter1, 8);

      // Reset zeroes both physics state and electrical state
      await runtime.reset();
      expect(theta).toBe(0);
      expect(omega).toBe(0);
      expect(await runtime.getModel(SENSOR_ID).methods['getAngle']?.(null)).toBe(0);

      // Divergence faults the runtime and preserves physics/diverged code
      divergeOnStep = true;
      await expect(runtime.step()).rejects.toMatchObject({ code: 'physics/diverged' });
      expect(runtime.getState().status).toBe('faulted');
      expect(diagnostics.map((d) => d.code)).toContain('physics/diverged');
    } finally {
      await runtime.dispose();
      viewSession.dispose();
    }
    expect(disposed).toBe(true);
  });

  it('validates collider.surface and mesh raster texture registrations', async () => {
    const devId = 'test:optical-surface';
    const { registry, dependencies } = buildRegistry({
      [devId]: {
        manifest: {
          publisher: 'test',
          name: 'optical-surface',
          version: '1.0.0',
          engines: { mica: '^1.0.0' },
          displayName: 'Optical Probe',
          pins: {},
          entries: { view3d: 'view3d.js' },
          properties: {
            mode: { type: 'string', default: 'valid' },
          },
        },
        files: {
          'view3d.js': `export function create(ctx) {
            const mode = ctx.props.mode;
            ctx.addBody({ id: 'base', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] } });
            if (mode === 'valid') {
              ctx.addCollider({
                id: 'uniform',
                body: 'base',
                shape: { type: 'box', halfExtentsMm: [20, 5, 20] },
                surface: { color: '#ff8040' },
              });
              ctx.addCollider({
                id: 'track',
                body: 'base',
                shape: { type: 'box', halfExtentsMm: [100, 2, 50] },
                surface: { map: { width: 2, height: 2, format: 'gray', data: new Uint8Array([255, 0, 0, 255]) } },
              });
              ctx.addMesh({
                id: 'quad',
                body: 'base',
                verticesMm: [[-10, 0, -10], [10, 0, -10], [10, 0, 10]],
                triangles: [0, 1, 2],
                color: '#ffffff',
                uvs: [[0, 0], [1, 0], [1, 1]],
                texture: { width: 1, height: 1, format: 'rgba', data: new Uint8Array([255, 0, 0, 255]) },
              });
            } else if (mode === 'empty-surface') {
              ctx.addCollider({
                id: 'bad',
                body: 'base',
                shape: { type: 'box', halfExtentsMm: [10, 10, 10] },
                surface: {},
              });
            } else if (mode === 'bad-reflectance') {
              ctx.addCollider({
                id: 'bad',
                body: 'base',
                shape: { type: 'box', halfExtentsMm: [10, 10, 10] },
                surface: { reflectance: 1.5 },
              });
            } else if (mode === 'bad-map-length') {
              ctx.addCollider({
                id: 'bad',
                body: 'base',
                shape: { type: 'box', halfExtentsMm: [10, 10, 10] },
                surface: { map: { width: 2, height: 2, format: 'rgba', data: new Uint8Array(4) } },
              });
            } else if (mode === 'nonbox-no-size') {
              ctx.addCollider({
                id: 'bad',
                body: 'base',
                shape: { type: 'cylinder', radiusMm: 10, halfLengthMm: 2 },
                surface: { map: { width: 1, height: 1, format: 'gray', data: new Uint8Array([128]) } },
              });
            } else if (mode === 'mesh-no-uvs') {
              ctx.addMesh({
                id: 'badMesh',
                body: 'base',
                verticesMm: [[0, 0, 0], [1, 0, 0], [0, 0, 1]],
                triangles: [0, 1, 2],
                color: '#ffffff',
                texture: { width: 1, height: 1, format: 'gray', data: new Uint8Array([200]) },
              });
            }
            return {};
          }`,
        },
      },
    });

    const runMode = async (mode: string) => {
      const session = await createView3DSession({
        document: {
          version: 2,
          dependencies,
          instances: [
            {
              id: MOTOR_ID,
              device: devId,
              pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
              properties: { mode },
            },
          ],
          mounts: [],
          connections: [],
        },
        registry,
        loadModule: loadJs,
        createRenderScene: createHeadlessView3DRenderScene,
      });
      const placement = session.placements.get(MOTOR_ID);
      session.dispose();
      return placement;
    };

    const valid = await runMode('valid');
    expect(valid?.colliders[0]?.surface?.color).toBe('#ff8040');
    expect(valid?.colliders[1]?.surface?.map?.data).toEqual(new Uint8Array([255, 0, 0, 255]));

    await expect(runMode('empty-surface')).rejects.toThrow('physics/invalid-collider');
    await expect(runMode('bad-reflectance')).rejects.toThrow('physics/invalid-collider');
    await expect(runMode('bad-map-length')).rejects.toThrow('physics/invalid-collider');
    await expect(runMode('nonbox-no-size')).rejects.toThrow('physics/invalid-collider');
    await expect(runMode('mesh-no-uvs')).rejects.toThrow('requires uvs');
  });

  it('validates addControl and addLed registrations and keeps View3DPlacement structured-cloneable', async () => {
    const devId = 'test:controls-and-leds';
    const { registry, dependencies } = buildRegistry({
      [devId]: {
        manifest: {
          publisher: 'test',
          name: 'controls-and-leds',
          version: '1.0.0',
          engines: { mica: '^1.0.0' },
          displayName: 'Controls & LEDs',
          pins: {},
          entries: { view3d: 'view3d.js' },
          properties: { mode: { type: 'string', default: 'valid' } },
        },
        files: {
          'view3d.js': `export function create(ctx) {
            const mode = ctx.props.mode;
            const id = { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] };
            ctx.addBody({ id: 'base', kind: 'fixed', pose: id });
            if (mode === 'valid') {
              const knob = ctx.addControl({
                id: 'rv1',
                kind: 'knob',
                label: '增益',
                body: 'base',
                pose: id,
                radiusMm: 6,
                steps: 5,
                defaultValue: 0.5,
                formatValue: (v) => String(v),
              });
              knob.setValue(0.75);
              ctx.addControl({ id: 'btn', kind: 'button', body: 'base', node: 'BTN', travelMm: [0, -1, 0] });
              ctx.addControl({ id: 'sw', kind: 'toggle', body: 'base', node: 'SW', defaultValue: 1 });
              ctx.addControl({ id: 'enc', kind: 'knob', body: 'base', node: 'ENC', continuous: true, steps: 20 });
              const led = ctx.addLed({ id: 'pwr', body: 'base', pose: id, color: '#22c55e', radiusMm: 4, initialIntensity: 0.5 });
              led.set(1, '#38bdf8');
            } else if (mode === 'dup-control') {
              ctx.addControl({ id: 'k', kind: 'knob', node: 'N' });
              ctx.addControl({ id: 'k', kind: 'knob', node: 'N2' });
            } else if (mode === 'unpickable-control') {
              ctx.addControl({ id: 'k', kind: 'knob' });
            } else if (mode === 'bad-axis') {
              ctx.addControl({ id: 'k', kind: 'knob', node: 'N', axis: [0, 0, 0] });
            } else if (mode === 'bad-steps') {
              ctx.addControl({ id: 'k', kind: 'knob', node: 'N', steps: 1 });
            } else if (mode === 'bad-default') {
              ctx.addControl({ id: 'k', kind: 'knob', node: 'N', defaultValue: 1.5 });
            } else if (mode === 'bad-led-color') {
              ctx.addLed({ id: 'l', node: 'L', color: 'red' });
            } else if (mode === 'bad-led-missing-target') {
              ctx.addLed({ id: 'l', color: '#ff0000' });
            }
            return {};
          }`,
        },
      },
    });

    const run = async (mode: string) => {
      const session = await createView3DSession({
        document: {
          version: 2,
          dependencies,
          instances: [
            {
              id: MOTOR_ID,
              device: devId,
              pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
              properties: { mode },
            },
          ],
          mounts: [],
          connections: [],
        },
        registry,
        loadModule: loadJs,
        createRenderScene: createHeadlessView3DRenderScene,
      });
      const placement = session.placements.get(MOTOR_ID);
      session.dispose();
      return placement;
    };

    const valid = await run('valid');
    expect(valid).toBeDefined();
    expect(() => structuredClone(valid)).not.toThrow();

    await expect(run('dup-control')).rejects.toThrow('duplicate');
    await expect(run('unpickable-control')).rejects.toThrow('requires node');
    await expect(run('bad-axis')).rejects.toThrow('axis');
    await expect(run('bad-steps')).rejects.toThrow('steps');
    await expect(run('bad-default')).rejects.toThrow('defaultValue');
    await expect(run('bad-led-color')).rejects.toThrow('color');
    await expect(run('bad-led-missing-target')).rejects.toThrow('requires node or pose');
  });

  it('validates addScreen registrations and strips initialFrame from structured-cloneable View3DPlacement', async () => {
    const devId = 'test:screens';
    const { registry, dependencies } = buildRegistry({
      [devId]: {
        manifest: {
          publisher: 'test',
          name: 'screens',
          version: '1.0.0',
          engines: { mica: '^1.0.0' },
          displayName: 'Screens',
          pins: {},
          entries: { view3d: 'view3d.js' },
          properties: { mode: { type: 'string', default: 'valid' } },
        },
        files: {
          'view3d.js': `export function create(ctx) {
            const mode = ctx.props.mode;
            const id = { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] };
            ctx.addBody({ id: 'base', kind: 'fixed', pose: id });
            if (mode === 'valid') {
              const s1 = ctx.addScreen({
                id: 'oled',
                label: '主屏',
                body: 'base',
                pose: id,
                sizeMm: [40, 20],
                width: 64,
                height: 32,
                filter: 'nearest',
                brightness: 1.2,
                backgroundColor: '#101820',
                aspectRatio: 2,
                rotationDeg: 90,
                initialFrame: {
                  width: 64,
                  height: 32,
                  format: 'gray',
                  data: new Uint8Array(64 * 32).fill(128),
                },
              });
              s1.present({ width: 64, height: 32, format: 'gray', data: new Uint8Array(64 * 32) });
              s1.presentRect(0, 0, { width: 2, height: 2, format: 'gray', data: new Uint8Array(4) });
              s1.setBrightness(0.5);
              s1.clear();
              ctx.addScreen({ id: 'glb-lcd', node: 'panel/LCD', width: 320, height: 240, filter: 'linear' });
            } else if (mode === 'dup-screen') {
              ctx.addScreen({ id: 's', node: 'N', width: 10, height: 10 });
              ctx.addScreen({ id: 's', node: 'N2', width: 10, height: 10 });
            } else if (mode === 'missing-geometry') {
              ctx.addScreen({ id: 's', pose: id, width: 10, height: 10 });
            } else if (mode === 'bad-body') {
              ctx.addScreen({ id: 's', body: 'missing', node: 'N', width: 10, height: 10 });
            } else if (mode === 'bad-dims') {
              ctx.addScreen({ id: 's', node: 'N', width: 0, height: 10 });
            } else if (mode === 'bad-size') {
              ctx.addScreen({ id: 's', pose: id, sizeMm: [0, 10], width: 10, height: 10 });
            } else if (mode === 'bad-filter') {
              ctx.addScreen({ id: 's', node: 'N', width: 10, height: 10, filter: 'cubic' });
            } else if (mode === 'bad-bg') {
              ctx.addScreen({ id: 's', node: 'N', width: 10, height: 10, backgroundColor: 'black' });
            } else if (mode === 'bad-rotation') {
              ctx.addScreen({ id: 's', node: 'N', width: 10, height: 10, rotationDeg: 45 });
            } else if (mode === 'bad-initial') {
              ctx.addScreen({
                id: 's',
                node: 'N',
                width: 2,
                height: 2,
                initialFrame: { width: 2, height: 2, format: 'rgba', data: new Uint8Array(4) },
              });
            }
            return {};
          }`,
        },
      },
    });

    const run = async (mode: string) => {
      const session = await createView3DSession({
        document: {
          version: 2,
          dependencies,
          instances: [
            {
              id: MOTOR_ID,
              device: devId,
              pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
              properties: { mode },
            },
          ],
          mounts: [],
          connections: [],
        },
        registry,
        loadModule: loadJs,
        createRenderScene: createHeadlessView3DRenderScene,
      });
      const placement = session.placements.get(MOTOR_ID);
      session.dispose();
      return placement;
    };

    const valid = await run('valid');
    expect(valid?.screens).toHaveLength(2);
    expect(valid?.screens?.[0]).toEqual({
      id: 'oled',
      label: '主屏',
      body: 'base',
      pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] },
      sizeMm: [40, 20],
      width: 64,
      height: 32,
      filter: 'nearest',
      brightness: 1.2,
      backgroundColor: '#101820',
      aspectRatio: 2,
      rotationDeg: 90,
    });
    expect('initialFrame' in (valid?.screens?.[0] ?? {})).toBe(false);
    expect(() => structuredClone(valid)).not.toThrow();

    await expect(run('dup-screen')).rejects.toThrow('duplicate');
    await expect(run('missing-geometry')).rejects.toThrow('requires node or both pose and sizeMm');
    await expect(run('bad-body')).rejects.toThrow('unknown body');
    await expect(run('bad-dims')).rejects.toThrow('dimensions');
    await expect(run('bad-size')).rejects.toThrow('sizeMm');
    await expect(run('bad-filter')).rejects.toThrow('filter');
    await expect(run('bad-bg')).rejects.toThrow('backgroundColor');
    await expect(run('bad-rotation')).rejects.toThrow('rotationDeg');
    await expect(run('bad-initial')).rejects.toThrow('data length');
  });

  it('validates magnetic, gnss, and camera registrations and enforces bridge handle isolation', async () => {
    const devId = 'test:p1-sensors';
    const { registry, dependencies } = buildRegistry({
      [devId]: {
        manifest: {
          publisher: 'test',
          name: 'p1-sensors',
          version: '1.0.0',
          engines: { mica: '^1.0.0' },
          displayName: 'P1 Sensors',
          entries: { view3d: 'view3d.js' },
          properties: { mode: { type: 'string', default: 'valid' } },
        },
        files: {
          'view3d.js': `export function create(ctx) {
            const idQ = [0, 0, 0, 1];
            const idPose = { positionMm: [0, 0, 0], orientation: idQ };
            ctx.addBody({ id: 'base', kind: 'fixed', pose: idPose });
            const mode = ctx.props.mode;
            if (mode === 'valid') {
              ctx.addMagneticPath({
                id: 'wire',
                body: 'base',
                channel: 'em-20khz',
                pointsMm: [[0, 0, -100], [0, 0, 100]],
                currentA: 0.2,
              });
              ctx.addMagnet({ id: 'mag', body: 'base', pose: idPose, momentAm2: [0, 0.5, 0] });
              ctx.addMagneticSensor({ id: 'hall', body: 'base', pose: idPose, channel: 'em-20khz', noiseStdUt: 0.1 });
              ctx.addGnss({ id: 'gps', body: 'base', pose: idPose, horizontalStdM: 1.5, verticalStdM: 3 });
              ctx.addCamera({ id: 'cam', body: 'base', pose: idPose, width: 32, height: 24, fovDeg: 60, nearMm: 10, farMm: 2000, format: 'rgb' });
            } else if (mode === 'bad-mag-path') {
              ctx.addMagneticPath({ id: 'p', body: 'base', channel: 'ac', pointsMm: [[0, 0, 0]], currentA: 1 });
            } else if (mode === 'bad-mag-noise') {
              ctx.addMagneticSensor({ id: 'm', body: 'base', pose: idPose, noiseStdUt: -1 });
            } else if (mode === 'bad-gnss-std') {
              ctx.addGnss({ id: 'g', body: 'base', pose: idPose, horizontalStdM: -0.5 });
            } else if (mode === 'bad-cam-size') {
              ctx.addCamera({ id: 'c', body: 'base', pose: idPose, width: 2, height: 24 });
            } else if (mode === 'bad-cam-fov') {
              ctx.addCamera({ id: 'c', body: 'base', pose: idPose, width: 16, height: 16, fovDeg: 170 });
            } else if (mode === 'bad-cam-clip') {
              ctx.addCamera({ id: 'c', body: 'base', pose: idPose, width: 16, height: 16, nearMm: 100, farMm: 50 });
            } else if (mode === 'valid-cam-lens') {
              ctx.addCamera({
                id: 'bc',
                body: 'base',
                pose: idPose,
                width: 188,
                height: 120,
                fovDeg: 90,
                lens: {
                  model: 'brown-conrady',
                  fovAxis: 'horizontal',
                  k1: -0.25,
                  k2: 0.08,
                  k3: -0.01,
                  p1: 0.001,
                  p2: -0.002,
                  principalOffset: [0.05, -0.03],
                  vignette: 0.35,
                  noiseStd: 2.5,
                },
              });
              ctx.addCamera({
                id: 'fe170',
                body: 'base',
                pose: idPose,
                width: 188,
                height: 120,
                fovDeg: 170,
                lens: {
                  model: 'fisheye',
                  fovAxis: 'diagonal',
                  k1: -0.05,
                  k2: 0.01,
                  circularMask: true,
                },
              });
              ctx.addCamera({
                id: 'fe210',
                body: 'base',
                pose: idPose,
                width: 188,
                height: 120,
                fovDeg: 210,
                lens: { model: 'fisheye', fovAxis: 'diagonal' },
              });
            } else if (mode === 'bad-cam-lens-model') {
              ctx.addCamera({ id: 'c', body: 'base', pose: idPose, width: 16, height: 16, lens: { model: 'cylindrical' } });
            } else if (mode === 'bad-cam-lens-axis') {
              ctx.addCamera({ id: 'c', body: 'base', pose: idPose, width: 16, height: 16, lens: { fovAxis: 'radial' } });
            } else if (mode === 'bad-cam-bc-fov') {
              ctx.addCamera({ id: 'c', body: 'base', pose: idPose, width: 16, height: 16, fovDeg: 170, lens: { model: 'brown-conrady' } });
            } else if (mode === 'bad-cam-fe-fov') {
              ctx.addCamera({ id: 'c', body: 'base', pose: idPose, width: 16, height: 16, fovDeg: 220, lens: { model: 'fisheye' } });
            } else if (mode === 'bad-cam-fe-nonmono') {
              ctx.addCamera({ id: 'c', body: 'base', pose: idPose, width: 16, height: 16, fovDeg: 180, lens: { model: 'fisheye', k1: -0.5 } });
            } else if (mode === 'bad-cam-offset') {
              ctx.addCamera({ id: 'c', body: 'base', pose: idPose, width: 16, height: 16, lens: { principalOffset: [0.6, 0] } });
            } else if (mode === 'bad-cam-vignette') {
              ctx.addCamera({ id: 'c', body: 'base', pose: idPose, width: 16, height: 16, lens: { vignette: 1.2 } });
            } else if (mode === 'bad-cam-noise') {
              ctx.addCamera({ id: 'c', body: 'base', pose: idPose, width: 16, height: 16, lens: { noiseStd: -0.5 } });
            } else if (mode === 'bad-cam-coeff') {
              ctx.addCamera({ id: 'c', body: 'base', pose: idPose, width: 16, height: 16, lens: { k1: Number.NaN } });
            }
            return {};
          }`,
        },
      },
    });

    const run = async (mode: string) => {
      const session = await createView3DSession({
        document: {
          version: 2,
          dependencies,
          instances: [
            {
              id: MOTOR_ID,
              device: devId,
              pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
              properties: { mode },
            },
          ],
          mounts: [],
          connections: [],
        },
        registry,
        loadModule: loadJs,
        createRenderScene: createHeadlessView3DRenderScene,
      });
      const placement = session.placements.get(MOTOR_ID)!;
      session.dispose();
      return placement;
    };

    const valid = await run('valid');
    expect(valid.magneticPaths).toHaveLength(1);
    expect(valid.magnets).toHaveLength(1);
    expect(valid.magneticSensors).toHaveLength(1);
    expect(valid.gnssSensors).toHaveLength(1);
    expect(valid.cameras).toHaveLength(1);

    const fakeWorld: PhysicsWorld = {
      bodyCount: 0,
      bodyIndex: () => undefined,
      setActuator() {},
      applyExternalWrench() {},
      readImu: () => ({ accelMmS2: [0, 0, 0], gyroRadS: [0, 0, 0], orientation: IDENTITY }),
      readEncoder: () => ({ position: 0, velocity: 0, effort: 0 }),
      readSampleRay: () => ({ hit: false, distanceMm: 0, normal: [0, 0, 0] }),
      readContact: () => ({ inContact: false, normalForceN: 0 }),
      readMagneticField: () => ({ fieldUt: [1, 2, 3], magnitudeUt: Math.hypot(1, 2, 3) }),
      readGnss: () => ({
        fix: 2,
        satellites: 10,
        hdop: 0.9,
        latDeg: 31.23,
        lonDeg: 121.47,
        altM: 0,
        speedMS: 0,
        courseDeg: 0,
        enuM: [0, 0, 0],
      }),
      readCamera: () => ({
        width: 32,
        height: 24,
        format: 'rgb',
        data: new Uint8Array(32 * 24 * 3),
      }),
      step() {},
      snapshotPoses: () => ({ bodyPoses: new Float32Array(0) }),
      reset() {},
      dispose() {},
    };
    const bridge = createInstancePhysicsBridge(fakeWorld, MOTOR_ID, valid);
    expect(bridge.readMagneticField('hall').magnitudeUt).toBeCloseTo(Math.hypot(1, 2, 3), 5);
    expect(bridge.readGnss('gps').satellites).toBe(10);
    expect(bridge.readCamera('cam').data).toHaveLength(32 * 24 * 3);
    expect(() => bridge.readMagneticField('other')).toThrow('no registered magneticSensor');
    expect(() => bridge.readGnss('other')).toThrow('no registered gnss');
    expect(() => bridge.readCamera('other')).toThrow('no registered camera');

    await expect(run('bad-mag-path')).rejects.toThrow('at least 2');
    await expect(run('bad-mag-noise')).rejects.toThrow('non-negative');
    await expect(run('bad-gnss-std')).rejects.toThrow('non-negative');
    await expect(run('bad-cam-size')).rejects.toThrow('[4, 320]');
    await expect(run('bad-cam-fov')).rejects.toThrow('(5, 160)');
    await expect(run('bad-cam-clip')).rejects.toThrow('greater than nearMm');

    const lensPlacement = await run('valid-cam-lens');
    expect(lensPlacement.cameras).toHaveLength(3);
    expect(lensPlacement.cameras![0]!.lens?.model).toBe('brown-conrady');
    expect(lensPlacement.cameras![1]!.fovDeg).toBe(170);
    expect(lensPlacement.cameras![2]!.fovDeg).toBe(210);

    await expect(run('bad-cam-lens-model')).rejects.toThrow('lens.model');
    await expect(run('bad-cam-lens-axis')).rejects.toThrow('lens.fovAxis');
    await expect(run('bad-cam-bc-fov')).rejects.toThrow('(5, 160)');
    await expect(run('bad-cam-fe-fov')).rejects.toThrow('(5, 220)');
    await expect(run('bad-cam-fe-nonmono')).rejects.toThrow('strictly increasing');
    await expect(run('bad-cam-offset')).rejects.toThrow('principalOffset');
    await expect(run('bad-cam-vignette')).rejects.toThrow('vignette');
    await expect(run('bad-cam-noise')).rejects.toThrow('noiseStd');
    await expect(run('bad-cam-coeff')).rejects.toThrow('lens.k1');
  });

  it('validates P2 robotics primitives (rayArray, forceTorque, dynamicWeld, ball/spring/equality, scalar/beacon) and bridge isolation', async () => {
    const devId = 'test:p2-robotics';
    const { registry, dependencies } = buildRegistry({
      [devId]: {
        manifest: {
          publisher: 'test',
          name: 'p2-robotics',
          version: '1.0.0',
          engines: { mica: '^1.0.0' },
          displayName: 'P2 Robotics',
          entries: { view3d: 'view3d.js' },
          properties: { mode: { type: 'string', default: 'valid' } },
        },
        files: {
          'view3d.js': `export function create(ctx) {
            const idQ = [0, 0, 0, 1];
            const idPose = { positionMm: [0, 0, 0], orientation: idQ };
            ctx.addBody({ id: 'base', kind: 'fixed', pose: idPose });
            ctx.addBody({ id: 'link', kind: 'dynamic', pose: { positionMm: [0, 20, 0], orientation: idQ }, massKg: 1 });
            ctx.addBody({ id: 'link2', kind: 'dynamic', pose: { positionMm: [20, 20, 0], orientation: idQ }, massKg: 1 });
            const mode = ctx.props.mode;
            if (mode === 'valid') {
              ctx.addJoint({ id: 'ballJ', parentBody: 'base', childBody: 'link', kind: 'ball', localPose: idPose, stiffness: 5, springRef: 0, limits: [0, 0.8] });
              ctx.addJoint({ id: 'hingeJ', parentBody: 'base', childBody: 'link2', kind: 'hinge', localPose: idPose, stiffness: 10, springRef: 0.1 });
              ctx.addEqualityConstraint({ id: 'loop', kind: 'connect', bodyA: 'link', bodyB: 'link2', anchorMm: [10, 0, 0] });
              ctx.addRayArray({ id: 'lidar', body: 'base', pose: idPose, azimuthDeg: [-30, 0, 30], elevationDeg: [0], maxRangeMm: 2000, noiseStdMm: 2 });
              ctx.addForceTorqueSensor({ id: 'ft', body: 'link', pose: idPose, noise: { forceStdN: 0.01, torqueStdNm: 0.001 } });
              ctx.addDynamicWeld({ id: 'grip', body: 'link', pose: idPose, maxDistanceMm: 30 });
              ctx.addScalarSource({ id: 'heat', body: 'base', channel: 'temp', pose: idPose, intensity: 80, falloff: 'gaussian', radiusMm: 100 });
              ctx.addScalarSensor({ id: 'therm', body: 'link', channel: 'temp', pose: idPose, ambient: 25, noiseStd: 0.1 });
              ctx.addBeacon({ id: 'bcn', body: 'base', channel: 'uwb', pose: idPose, txPowerDbm: -10, pathLossExp: 2 });
              ctx.addBeaconReceiver({ id: 'rx', body: 'link', channel: 'uwb', pose: idPose, maxRangeMm: 5000, checkLos: true });
            } else if (mode === 'bad-ball-act') {
              ctx.addJoint({ id: 'ballJ', parentBody: 'base', childBody: 'link', kind: 'ball', localPose: idPose });
              ctx.addActuator({ id: 'act', joint: 'ballJ' });
            } else if (mode === 'bad-ray-count') {
              ctx.addRayArray({
                id: 'tooBig',
                body: 'base',
                pose: idPose,
                azimuthDeg: Array.from({ length: 100 }, (_, i) => i),
                elevationDeg: Array.from({ length: 12 }, (_, i) => i),
                maxRangeMm: 1000,
              });
            } else if (mode === 'bad-eq-same') {
              ctx.addEqualityConstraint({ id: 'same', kind: 'weld', bodyA: 'base', bodyB: 'base' });
            } else if (mode === 'bad-stiffness') {
              ctx.addJoint({ id: 'hingeJ', parentBody: 'base', childBody: 'link', kind: 'hinge', localPose: idPose, stiffness: -1 });
            }
            return {};
          }`,
        },
      },
    });

    const run = async (mode: string) => {
      const session = await createView3DSession({
        document: {
          version: 2,
          dependencies,
          instances: [
            {
              id: MOTOR_ID,
              device: devId,
              pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
              properties: { mode },
            },
          ],
          mounts: [],
          connections: [],
        },
        registry,
        loadModule: loadJs,
        createRenderScene: createHeadlessView3DRenderScene,
      });
      const placement = session.placements.get(MOTOR_ID)!;
      session.dispose();
      return placement;
    };

    const valid = await run('valid');
    expect(valid.equalityConstraints).toHaveLength(1);
    expect(valid.rayArrays).toHaveLength(1);
    expect(valid.forceTorqueSensors).toHaveLength(1);
    expect(valid.dynamicWelds).toHaveLength(1);
    expect(valid.scalarSources).toHaveLength(1);
    expect(valid.scalarSensors).toHaveLength(1);
    expect(valid.beacons).toHaveLength(1);
    expect(valid.beaconReceivers).toHaveLength(1);

    const fakeWorld: PhysicsWorld = {
      bodyCount: 0,
      bodyIndex: () => undefined,
      setActuator() {},
      applyExternalWrench() {},
      readImu: () => ({ accelMmS2: [0, 0, 0], gyroRadS: [0, 0, 0], orientation: IDENTITY }),
      readEncoder: () => ({ position: 0, velocity: 0, effort: 0 }),
      readSampleRay: () => ({ hit: false, distanceMm: 0, normal: [0, 0, 0] }),
      readContact: () => ({ inContact: false, normalForceN: 0 }),
      readRayArray: () => ({
        distancesMm: new Float32Array([100, 200, 300]),
        hits: new Uint8Array([1, 1, 1]),
        azimuthCount: 3,
        elevationCount: 1,
      }),
      readForceTorque: () => ({ forceN: [0, 9.8, 0], torqueNm: [0, 0, 0] }),
      setWeld: (_i, _w, engaged) => ({ engaged, attached: engaged }),
      readWeld: () => ({ engaged: false, attached: false }),
      readScalarField: () => ({ value: 42 }),
      readBeacon: () => ({ detections: [] }),
      step() {},
      snapshotPoses: () => ({ bodyPoses: new Float32Array(0) }),
      reset() {},
      dispose() {},
    };
    const bridge = createInstancePhysicsBridge(fakeWorld, MOTOR_ID, valid);
    expect(bridge.readRayArray('lidar').distancesMm).toEqual(new Float32Array([100, 200, 300]));
    expect(bridge.readForceTorque('ft').forceN).toEqual([0, 9.8, 0]);
    expect(bridge.setWeld('grip', true)).toEqual({ engaged: true, attached: true });
    expect(bridge.readWeld('grip').attached).toBe(false);
    expect(bridge.readScalarField('therm').value).toBe(42);
    expect(bridge.readBeacon('rx').detections).toEqual([]);

    expect(() => bridge.readRayArray('other')).toThrow('no registered rayArray');
    expect(() => bridge.readForceTorque('other')).toThrow('no registered forceTorqueSensor');
    expect(() => bridge.setWeld('other', true)).toThrow('no registered dynamicWeld');
    expect(() => bridge.readScalarField('other')).toThrow('no registered scalarSensor');
    expect(() => bridge.readBeacon('other')).toThrow('no registered beaconReceiver');

    await expect(run('bad-ball-act')).rejects.toThrow('1-DOF');
    await expect(run('bad-ray-count')).rejects.toThrow('1024');
    await expect(run('bad-eq-same')).rejects.toThrow('distinct bodies');
    await expect(run('bad-stiffness')).rejects.toThrow('stiffness');
  });

  it('validates controllable pool bodies, touch surfaces, and ModelPhysicsBridge body state isolation', async () => {
    const devId = 'test:pool-and-touch';
    const { registry, dependencies } = buildRegistry({
      [devId]: {
        manifest: {
          publisher: 'test',
          name: 'pool-and-touch',
          version: '1.0.0',
          engines: { mica: '^1.0.0' },
          displayName: 'Pool & Touch',
          properties: {
            mode: { type: 'string', default: 'valid' },
          },
          entries: {
            view3d: 'view3d.js',
          },
        },
        files: {
          'view3d.js': `export function create(ctx) {
            const idPose = { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] };
            const mode = ctx.props.mode;
            if (mode === 'valid') {
              ctx.addBody({ id: 'board', kind: 'fixed', pose: idPose });
              ctx.addBody({ id: 'stone_pool', kind: 'dynamic', pose: [0, 10, 0].length ? { positionMm: [0, 10, 0], orientation: [0, 0, 0, 1] } : idPose, massKg: 0.01, initiallyActive: false });
              ctx.addBody({ id: 'stone_ctrl', kind: 'dynamic', pose: idPose, massKg: 0.01, controllable: true });
              ctx.addBody({ id: 'stone_plain', kind: 'dynamic', pose: idPose, massKg: 0.01 });
              ctx.addBody({ id: 'child_dyn', kind: 'dynamic', pose: idPose, massKg: 0.01 });
              ctx.addJoint({ id: 'j1', parentBody: 'board', childBody: 'child_dyn', kind: 'hinge', localPose: idPose });
              ctx.addTouchSurface({ id: 'grid', body: 'board', pose: { positionMm: [0, 5, 0], orientation: [0, 0, 0, 1] }, sizeMm: [200, 200], trackMove: false });
            } else if (mode === 'bad-fixed-ctrl') {
              ctx.addBody({ id: 'board', kind: 'fixed', pose: idPose, controllable: true });
            } else if (mode === 'bad-inactive-no-ctrl') {
              ctx.addBody({ id: 'stone', kind: 'dynamic', pose: idPose, massKg: 0.01, initiallyActive: false, controllable: false });
            } else if (mode === 'bad-joint-child-ctrl') {
              ctx.addBody({ id: 'board', kind: 'fixed', pose: idPose });
              ctx.addBody({ id: 'child', kind: 'dynamic', pose: idPose, massKg: 0.01, initiallyActive: false });
              ctx.addJoint({ id: 'j', parentBody: 'board', childBody: 'child', kind: 'hinge', localPose: idPose });
            } else if (mode === 'bad-touch-missing-size') {
              ctx.addTouchSurface({ id: 's', pose: idPose });
            } else if (mode === 'bad-touch-zero-size') {
              ctx.addTouchSurface({ id: 's', pose: idPose, sizeMm: [0, 10] });
            }
            return {};
          }`,
        },
      },
    });

    const run = async (mode: string, mounted = false) => {
      const session = await createView3DSession({
        document: {
          version: 2,
          dependencies,
          instances: [
            ...(mounted
              ? [
                  {
                    id: MOTOR_ID,
                    device: devId,
                    pose: { positionMm: [0, 0, 0] as const, orientation: IDENTITY },
                    properties: { mode: 'valid' },
                  },
                ]
              : []),
            {
              id: SENSOR_ID,
              device: devId,
              ...(mounted
                ? {}
                : { pose: { positionMm: [0, 0, 0] as const, orientation: IDENTITY } }),
              properties: { mode },
            },
          ],
          mounts: mounted
            ? [
                {
                  child: SENSOR_ID,
                  parent: { instance: MOTOR_ID },
                  localPose: { positionMm: [0, 0, 0] as const, orientation: IDENTITY },
                },
              ]
            : [],
          connections: [],
        },
        registry,
        loadModule: loadJs,
        createRenderScene: createHeadlessView3DRenderScene,
      });
      const placement = session.placements.get(SENSOR_ID)!;
      session.dispose();
      return placement;
    };

    const valid = await run('valid');
    expect(valid.touchSurfaces).toHaveLength(1);
    expect(valid.touchSurfaces?.[0]?.id).toBe('grid');

    await expect(run('bad-fixed-ctrl')).rejects.toThrow('physics/invalid-body-state');
    await expect(run('bad-inactive-no-ctrl')).rejects.toThrow('physics/invalid-body-state');
    await expect(run('bad-joint-child-ctrl')).rejects.toThrow('physics/invalid-body-state');
    await expect(run('valid', true)).rejects.toThrow('physics/invalid-body-state');
    await expect(run('bad-touch-missing-size')).rejects.toThrow(
      'requires node or both pose and sizeMm',
    );
    await expect(run('bad-touch-zero-size')).rejects.toThrow('sizeMm');

    let lastSet: unknown;
    const fakeWorld: PhysicsWorld = {
      bodyCount: 0,
      bodyIndex: () => undefined,
      setActuator() {},
      applyExternalWrench() {},
      readImu: () => ({ accelMmS2: [0, 0, 0], gyroRadS: [0, 0, 0], orientation: IDENTITY }),
      readEncoder: () => ({ position: 0, velocity: 0, effort: 0 }),
      readSampleRay: () => ({ hit: false, distanceMm: 0, normal: [0, 0, 0] }),
      readContact: () => ({ inContact: false, normalForceN: 0 }),
      setBodyState(_inst, _body, patch) {
        lastSet = patch;
        return {
          active: patch.active ?? true,
          pose: patch.pose ?? { positionMm: [0, 10, 0], orientation: IDENTITY },
          linearVelocityMmS: patch.linearVelocityMmS ?? [0, 0, 0],
          angularVelocityRadS: patch.angularVelocityRadS ?? [0, 0, 0],
        };
      },
      readBodyState: () => ({
        active: false,
        pose: { positionMm: [0, 10, 0], orientation: IDENTITY },
        linearVelocityMmS: [0, 0, 0],
        angularVelocityRadS: [0, 0, 0],
      }),
      step() {},
      snapshotPoses: () => ({ bodyPoses: new Float32Array(0) }),
      reset() {},
      dispose() {},
    };
    const bridge = createInstancePhysicsBridge(fakeWorld, SENSOR_ID, valid);
    expect(
      bridge.setBodyState('stone_pool', {
        active: true,
        pose: { positionMm: [10, 20, 30], orientation: IDENTITY },
      }),
    ).toEqual({
      active: true,
      pose: { positionMm: [10, 20, 30], orientation: IDENTITY },
      linearVelocityMmS: [0, 0, 0],
      angularVelocityRadS: [0, 0, 0],
    });
    expect(lastSet).toBeDefined();
    expect(bridge.readBodyState('stone_ctrl').active).toBe(false);
    expect(() => bridge.setBodyState('stone_plain', { active: false })).toThrow(
      'no registered controllable body',
    );
    expect(() => bridge.readBodyState('board')).toThrow('no registered controllable body');
    expect(() =>
      bridge.setBodyState('stone_pool', {
        pose: { positionMm: [Number.NaN, 0, 0], orientation: IDENTITY },
      }),
    ).toThrow('Body pose.positionMm');
    expect(() =>
      bridge.setBodyState('stone_pool', {
        pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 0] },
      }),
    ).toThrow('Body pose.orientation');
  });
});
