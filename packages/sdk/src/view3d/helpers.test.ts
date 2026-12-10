import { describe, expect, it } from 'vitest';
import {
  IDENTITY_POSE,
  IDENTITY_QUAT,
  addPinHeader,
  createBoxMesh,
  createCylinderMesh,
  createHeadlessView3DRenderScene,
  createSphereMesh,
  createView3DSession,
  quatFromAxisAngle,
  quatFromEulerDeg,
  type View3DGeometryData,
  type View3DPoint,
} from './index.js';
import type {
  DeviceLock,
  DeviceRegistry,
  PackageFiles,
  UnifiedDeviceManifest,
} from '@mica-js/document/fused';
import type { Scene3DDocument } from '@mica-js/document/scene-3d';
import { createHash } from 'node:crypto';

function rotateVec(
  [qx, qy, qz, qw]: readonly [number, number, number, number],
  [vx, vy, vz]: View3DPoint,
): View3DPoint {
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return [
    vx + qw * tx + (qy * tz - qz * ty),
    vy + qw * ty + (qz * tx - qx * tz),
    vz + qw * tz + (qx * ty - qy * tx),
  ];
}

function signedVolume(geo: View3DGeometryData): number {
  let vol = 0;
  for (let i = 0; i < geo.triangles.length; i += 3) {
    const a = geo.verticesMm[geo.triangles[i]!]!;
    const b = geo.verticesMm[geo.triangles[i + 1]!]!;
    const c = geo.verticesMm[geo.triangles[i + 2]!]!;
    const cx = b[1] * c[2] - b[2] * c[1];
    const cy = b[2] * c[0] - b[0] * c[2];
    const cz = b[0] * c[1] - b[1] * c[0];
    vol += a[0] * cx + a[1] * cy + a[2] * cz;
  }
  return vol / 6;
}

function assertValidClosedMesh(geo: View3DGeometryData, expectedVolume: number, relTol = 0.05) {
  expect(geo.triangles.length % 3).toBe(0);
  expect(geo.triangles.length).toBeGreaterThan(0);
  for (const idx of geo.triangles) {
    expect(Number.isInteger(idx)).toBe(true);
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(idx).toBeLessThan(geo.verticesMm.length);
  }
  for (const v of geo.verticesMm) {
    expect(v.every(Number.isFinite)).toBe(true);
  }
  const actualVol = signedVolume(geo);
  expect(actualVol).toBeGreaterThan(0);
  expect(Math.abs(actualVol - expectedVolume) / expectedVolume).toBeLessThan(relTol);
}

describe('view3d quaternion and mesh helpers', () => {
  it('computes axis-angle and XYZ Euler unit quaternions accurately', () => {
    expect(quatFromAxisAngle([0, 1, 0], 0)).toEqual(IDENTITY_QUAT);
    expect(quatFromAxisAngle([0, 0, 0], 90)).toEqual(IDENTITY_QUAT);

    const qY90 = quatFromAxisAngle([0, 1, 0], 90);
    expect(Math.hypot(...qY90)).toBeCloseTo(1, 6);
    const vFromX = rotateVec(qY90, [1, 0, 0]);
    expect(vFromX[0]).toBeCloseTo(0, 6);
    expect(vFromX[1]).toBeCloseTo(0, 6);
    expect(vFromX[2]).toBeCloseTo(-1, 6);

    const qEuler = quatFromEulerDeg(90, 0, 0);
    const vFromY = rotateVec(qEuler, [0, 1, 0]);
    expect(vFromY[0]).toBeCloseTo(0, 6);
    expect(vFromY[1]).toBeCloseTo(0, 6);
    expect(vFromY[2]).toBeCloseTo(1, 6);

    const qCompound = quatFromEulerDeg(90, 90, 0);
    // Intrinsic XYZ: R_x(90) * R_y(90) acting on [0, 0, 1] -> R_x(90)([1,0,0]) = [1,0,0]
    const vFromZ = rotateVec(qCompound, [0, 0, 1]);
    expect(vFromZ[0]).toBeCloseTo(1, 6);
    expect(vFromZ[1]).toBeCloseTo(0, 6);
    expect(vFromZ[2]).toBeCloseTo(0, 6);
  });

  it('builds outward-wound box, cylinder (x/y/z), and sphere meshes', () => {
    const box = createBoxMesh([10, 20, 30], [5, 0, -5]);
    assertValidClosedMesh(box, 20 * 40 * 60, 1e-6);

    for (const axis of ['x', 'y', 'z'] as const) {
      const cyl = createCylinderMesh(10, 25, { axis, segments: 48, centerMm: [1, 2, 3] });
      assertValidClosedMesh(cyl, Math.PI * 10 * 10 * 50, 0.02);
    }

    const sphere = createSphereMesh(12, {
      widthSegments: 32,
      heightSegments: 24,
      centerMm: [0, 5, 0],
    });
    assertValidClosedMesh(sphere, (4 / 3) * Math.PI * 12 ** 3, 0.03);
  });

  it('registers connectors and contacts via addPinHeader along x/y/z', () => {
    const connectors: unknown[] = [];
    const contacts: unknown[] = [];
    const mockCtx = {
      addConnector: (c: unknown) => connectors.push(c),
      addContact: (c: unknown) => contacts.push(c),
    };
    addPinHeader(mockCtx, {
      id: 'J1',
      body: 'pcb',
      axis: 'z',
      pitchMm: 2.0,
      pins: [['VCC', 'VCC'], { id: 'GND', pinId: 'GND', voltage: 0 }],
    });
    expect(connectors).toEqual([
      { id: 'J1', kind: 'pin-header', body: 'pcb', pose: IDENTITY_POSE },
    ]);
    expect(contacts).toEqual([
      { id: 'VCC', connector: 'J1', body: 'pcb', positionMm: [0, 0, 0], pinId: 'VCC' },
      {
        id: 'GND',
        connector: 'J1',
        body: 'pcb',
        positionMm: [0, 0, 2.0],
        pinId: 'GND',
        voltage: 0,
      },
    ]);
  });

  it('defaults omitted poses on View3DContext primitives to IDENTITY_POSE', async () => {
    const manifest: UnifiedDeviceManifest = {
      publisher: 'test',
      name: 'default-pose',
      version: '1.0.0',
      engines: { mica: '^1.0.0' },
      displayName: 'DefaultPose',
      entries: { view3d: 'view3d.js' },
    };
    const viewSrc = `export function create(ctx) {
      ctx.addBody({ id: 'base', kind: 'dynamic', massKg: 0.5 });
      ctx.addBody({ id: 'child', kind: 'dynamic', massKg: 0.2 });
      ctx.addJoint({ id: 'j1', parentBody: 'base', childBody: 'child', kind: 'hinge' });
      ctx.addConnector({ id: 'c1', kind: 'pin-header', body: 'base' });
      ctx.addImu({ id: 'imu1', body: 'base' });
      ctx.addCamera({ id: 'cam1', body: 'base', width: 8, height: 8 });
      return {};
    }`;
    const files: Record<string, Uint8Array> = {
      'package.json': new TextEncoder().encode(JSON.stringify(manifest)),
      'view3d.js': new TextEncoder().encode(viewSrc),
    };
    const table: Record<string, { size: number; integrity: string }> = {};
    for (const [k, v] of Object.entries(files)) {
      table[k] = {
        size: v.length,
        integrity: `sha256:${createHash('sha256').update(v).digest('hex')}`,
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
    const pkgHash = `sha256:${createHash('sha256')
      .update(canonicalJson({ id: 'test:default-pose', version: '1.0.0', files: table }))
      .digest('hex')}`;
    const lock: DeviceLock = { id: 'test:default-pose', version: '1.0.0', integrity: pkgHash };
    const registry: DeviceRegistry = {
      async open(): Promise<PackageFiles> {
        return {
          lock,
          files: table,
          async read(path) {
            return files[path]!.slice();
          },
        };
      },
    };
    const doc: Scene3DDocument = {
      version: 2,
      dependencies: { 'test:default-pose': { version: '1.0.0', integrity: pkgHash } },
      instances: [{ id: 'dev-1', device: 'test:default-pose', pose: IDENTITY_POSE }],
      mounts: [],
      connections: [],
    };
    const session = await createView3DSession({
      document: doc,
      registry,
      loadModule: (src) =>
        import(
          /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(src).toString('base64')}`
        ),
      createRenderScene: createHeadlessView3DRenderScene,
    });
    const placement = session.placements.get('dev-1')!;
    expect(placement.bodies[0]!.pose).toEqual(IDENTITY_POSE);
    expect(placement.joints[0]!.localPose).toEqual(IDENTITY_POSE);
    expect(placement.connectors[0]!.pose).toEqual(IDENTITY_POSE);
    expect(placement.imus[0]!.pose).toEqual(IDENTITY_POSE);
    expect(placement.cameras?.[0]?.pose).toEqual(IDENTITY_POSE);
    session.dispose();
  });
});
