import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PHYSICS_BODY_FLAG_DISCONTINUOUS,
  PHYSICS_BODY_FLAG_VISIBLE,
  Scene3DReplayError,
  decodeReplaySensorDebugSnapshot,
  encodeReplaySensorDebugSnapshot,
  findReplayElectricalSnapshot,
  findReplaySensorDebugSnapshot,
  interpolateReplayPoseFrame,
  parseScene3DReplayBundle,
  serializeScene3DReplayBundle,
  type PhysicsSensorDebugSnapshot,
  type Scene3DReplayBundle,
} from './index.js';

describe('Scene3D replay schema, validation, and interpolation', () => {
  it('parses and round-trips docs/rfc/examples/0035-scene-3d-replay.json', async () => {
    const examplePath = fileURLToPath(
      new URL('../../../../docs/rfc/examples/0035-scene-3d-replay.json', import.meta.url),
    );
    const raw = await readFile(examplePath, 'utf8');
    const bundle = parseScene3DReplayBundle(raw);
    expect(bundle.version).toBe(1);
    expect(bundle.meta.outcome).toBe('failed');
    expect(bundle.meta.durationMs).toBe(450);
    expect(bundle.bodyOrder).toHaveLength(1);
    expect(bundle.frames).toHaveLength(2);
    expect(bundle.markers).toHaveLength(2);

    const serialized = serializeScene3DReplayBundle(bundle, { pretty: true });
    expect(parseScene3DReplayBundle(serialized)).toEqual(bundle);

    // Midpoint linear translation and SLERP orientation check
    const mid = interpolateReplayPoseFrame(bundle, 225);
    expect(mid.simTimeMs).toBe(225);
    expect(mid.bodyPoses[0]).toBeCloseTo(0, 5);
    expect(mid.bodyPoses[1]).toBeCloseTo(33.25, 5);
    expect(mid.bodyPoses[2]).toBeCloseTo(24, 5);
    const qNorm = Math.hypot(
      mid.bodyPoses[3]!,
      mid.bodyPoses[4]!,
      mid.bodyPoses[5]!,
      mid.bodyPoses[6]!,
    );
    expect(qNorm).toBeCloseTo(1, 5);
    expect(mid.bodyPoses[3]!).toBeGreaterThan(0);

    // Clamping outside [0, durationMs]
    expect(interpolateReplayPoseFrame(bundle, -50).simTimeMs).toBe(0);
    expect(interpolateReplayPoseFrame(bundle, 9999).simTimeMs).toBe(450);

    // Electrical and sensor debug snapshots lookup
    const elec = findReplayElectricalSnapshot(bundle, 100);
    expect(elec?.simTimeMs).toBe(0);
    expect(elec?.pins[0]?.voltage).toBe(3.3);
    const sdbg = findReplaySensorDebugSnapshot(bundle, 100);
    expect(sdbg?.rayArrays?.[0]?.rayArrayId).toBe('lidar');
    expect(sdbg?.rayArrays?.[0]?.endpointsMm).toBeInstanceOf(Float32Array);
    expect(sdbg?.rayArrays?.[0]?.hits).toBeInstanceOf(Uint8Array);
  });

  it('rejects unsupported versions and malformed bundles with Scene3DReplayError', async () => {
    const examplePath = fileURLToPath(
      new URL('../../../../docs/rfc/examples/0035-scene-3d-replay.json', import.meta.url),
    );
    const base = parseScene3DReplayBundle(await readFile(examplePath, 'utf8'));

    const expectInvalid = (candidate: unknown) => {
      let caught: unknown;
      try {
        parseScene3DReplayBundle(candidate);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Scene3DReplayError);
      expect((caught as Scene3DReplayError).code).toBe('testing/unsupported-replay-version');
    };

    expectInvalid('{not-json');
    expectInvalid({ ...base, version: 2 });
    expectInvalid({
      ...base,
      frames: [base.frames[1]!, base.frames[0]!],
    });
    expectInvalid({
      ...base,
      frames: [{ simTimeMs: 0, bodyPoses: [1, 2] }],
    });
    expectInvalid({
      ...base,
      markers: [{ timeMs: 0, kind: 'unknown', label: 'x' }],
    });
    expectInvalid({
      ...base,
      recipe: { ...base.recipe, document: { version: 99 } },
    });
  });

  it('interpolates shortest-arc SLERP across antipodal quaternions and round-trips sensor debug', () => {
    const bundle: Scene3DReplayBundle = {
      version: 1,
      meta: { createdAt: '2026-12-10T00:00:00.000Z', stepMs: 1, durationMs: 10, outcome: 'passed' },
      recipe: {
        document: {
          version: 2,
          dependencies: {},
          instances: [],
          mounts: [],
          connections: [],
        },
        seed: 0,
        stimuli: [],
      },
      bodyOrder: [{ instanceId: '11111111-1111-4111-8111-111111111111', bodyId: 'a' }],
      frames: [
        {
          simTimeMs: 0,
          bodyPoses: [0, 0, 0, 0, 0, 0, 1],
          bodyComs: [0, 0, 0],
          contactForces: [0, 0, 0, 0, 1, 0, 1],
        },
        {
          simTimeMs: 10,
          // Negated quaternion representing the exact same identity rotation (dot < 0)
          bodyPoses: [10, 20, 30, 0, 0, 0, -1],
          bodyComs: [2, 4, 6],
          contactForces: [10, 0, 0, 0, 1, 0, 2],
        },
      ],
    };

    const q1 = interpolateReplayPoseFrame(bundle, 2);
    expect(q1.bodyPoses[0]).toBeCloseTo(2, 5);
    expect(Math.abs(q1.bodyPoses[6]!)).toBeCloseTo(1, 5);
    expect(q1.bodyComs?.[0]).toBeCloseTo(0.4, 5);
    expect(q1.contactForces?.[6]).toBe(1);

    const q2 = interpolateReplayPoseFrame(bundle, 8);
    expect(q2.contactForces?.[6]).toBe(2);

    const snapshot: PhysicsSensorDebugSnapshot = {
      simTimeMs: 4,
      rayArrays: [
        {
          instanceId: 'u1',
          rayArrayId: 'lidar',
          originMm: [1, 2, 3],
          endpointsMm: new Float32Array([4, 5, 6]),
          hits: new Uint8Array([1]),
        },
      ],
      cameras: [
        {
          instanceId: 'u1',
          cameraId: 'cam',
          width: 1,
          height: 1,
          format: 'depth',
          nearMm: 10,
          farMm: 1000,
          data: new Float32Array([0.5]),
        },
      ],
    };
    const encoded = encodeReplaySensorDebugSnapshot(snapshot);
    const decoded = decodeReplaySensorDebugSnapshot(encoded);
    expect(decoded.rayArrays?.[0]?.endpointsMm).toBeInstanceOf(Float32Array);
    expect(Array.from(decoded.rayArrays![0]!.endpointsMm)).toEqual([4, 5, 6]);
    expect(decoded.cameras?.[0]?.data).toBeInstanceOf(Float32Array);
    expect(Array.from(decoded.cameras![0]!.data)).toEqual([0.5]);
  });

  it('snaps replay frames across visibility transitions or discontinuous flags and parses touch stimuli', () => {
    const rawBundle: Scene3DReplayBundle = {
      version: 1,
      meta: { createdAt: '2026-12-18T00:00:00.000Z', stepMs: 1, durationMs: 10, outcome: 'passed' },
      recipe: {
        document: {
          version: 2,
          dependencies: {},
          instances: [],
          mounts: [],
          connections: [],
        },
        seed: 0,
        stimuli: [
          {
            timeMs: 3,
            kind: 'touch',
            instanceId: '11111111-1111-4111-8111-111111111111',
            surfaceId: 'board',
            phase: 'up',
            u: 0.5,
            v: 0.5,
            localPointMm: [0, 0, 0],
            instancePointMm: [0, 5, 0],
          },
        ],
      },
      bodyOrder: [
        { instanceId: '11111111-1111-4111-8111-111111111111', bodyId: 'pooled' },
        { instanceId: '11111111-1111-4111-8111-111111111111', bodyId: 'teleported' },
      ],
      frames: [
        {
          simTimeMs: 0,
          bodyPoses: [0, -1000, 0, 0, 0, 0, 1, 10, 5, 10, 0, 0, 0, 1],
          bodyFlags: [0, PHYSICS_BODY_FLAG_VISIBLE],
        },
        {
          simTimeMs: 10,
          bodyPoses: [50, 10, 50, 0, 0, 0, 1, 90, 5, 90, 0, 0, 0, 1],
          bodyFlags: [
            PHYSICS_BODY_FLAG_VISIBLE | PHYSICS_BODY_FLAG_DISCONTINUOUS,
            PHYSICS_BODY_FLAG_VISIBLE | PHYSICS_BODY_FLAG_DISCONTINUOUS,
          ],
        },
      ],
    };

    const parsed = parseScene3DReplayBundle(serializeScene3DReplayBundle(rawBundle));
    expect(parsed.recipe.stimuli[0]?.kind).toBe('touch');

    const start = interpolateReplayPoseFrame(parsed, 0);
    expect(start.bodyFlags?.[0]).toBe(0);
    expect(start.bodyPoses[0]).toBe(0);
    expect(start.bodyPoses[1]).toBe(-1000);
    expect(start.bodyPoses[7]).toBe(10);

    const early = interpolateReplayPoseFrame(parsed, 2);
    expect(early.bodyFlags?.[0]).toBe(PHYSICS_BODY_FLAG_VISIBLE);
    expect(early.bodyPoses[0]).toBe(50);
    expect(early.bodyPoses[1]).toBe(10);
    expect(early.bodyPoses[7]).toBe(90);

    const late = interpolateReplayPoseFrame(parsed, 6);
    expect(late.bodyFlags?.[0]).toBe(PHYSICS_BODY_FLAG_VISIBLE);
    expect(late.bodyPoses[0]).toBe(50);
    expect(late.bodyPoses[1]).toBe(10);
    expect(late.bodyPoses[7]).toBe(90);
  });

  it('snaps to target frame on visibility-only transitions between adjacent frames', () => {
    const bundle: Scene3DReplayBundle = {
      version: 1,
      meta: { createdAt: '2026-12-18T00:00:00.000Z', stepMs: 1, durationMs: 10, outcome: 'passed' },
      recipe: {
        document: {
          version: 2,
          dependencies: {},
          instances: [],
          mounts: [],
          connections: [],
        },
        seed: 0,
        stimuli: [],
      },
      bodyOrder: [{ instanceId: '11111111-1111-4111-8111-111111111111', bodyId: 'hidden' }],
      frames: [
        {
          simTimeMs: 0,
          bodyPoses: [0, 0, 0, 0, 0, 0, 1],
          bodyFlags: [PHYSICS_BODY_FLAG_VISIBLE],
        },
        {
          simTimeMs: 10,
          bodyPoses: [80, 5, 20, 0, 0, 0, 1],
          bodyFlags: [0],
        },
      ],
    };

    const early = interpolateReplayPoseFrame(bundle, 1);
    expect(early.bodyFlags?.[0]).toBe(0);
    expect(early.bodyPoses[0]).toBe(80);
    expect(early.bodyPoses[1]).toBe(5);
    expect(early.bodyPoses[2]).toBe(20);

    const atStart = interpolateReplayPoseFrame(bundle, 0);
    expect(atStart.bodyFlags?.[0]).toBe(PHYSICS_BODY_FLAG_VISIBLE);
    expect(atStart.bodyPoses[0]).toBe(0);
  });
});
