import { ArrowHelper, Line, LineBasicMaterial, LineSegments, Points, Vector3 } from 'three';
import { describe, expect, it, vi } from 'vitest';
import type { View3DPlacement } from '@mica-js/sdk/view3d';
import { RenderScene } from './render-scene';
import { DebugOverlay } from './debug-overlay';
import { cameraFrameToRgba } from './camera-preview';

const IDENTITY = [0, 0, 0, 1] as const;
const IDENTITY_POSE = { positionMm: [0, 0, 0] as const, orientation: IDENTITY };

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

describe('DebugOverlay high-level sensor layers', () => {
  it('builds static sensor geometry, follows body updates, and highlights selected cameras', () => {
    const scene = new RenderScene(vi.fn());

    scene.place(
      makePlacement('rover', {
        pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
        bodies: [{ id: 'base', kind: 'dynamic', massKg: 1, pose: IDENTITY_POSE }],
        rayArrays: [
          {
            id: 'lidar',
            body: 'base',
            pose: { positionMm: [0, 40, 20], orientation: IDENTITY },
            azimuthDeg: [-90, 0, 90],
            elevationDeg: [0],
            maxRangeMm: 800,
          },
        ],
        cameras: [
          {
            id: 'frontCam',
            body: 'base',
            pose: IDENTITY_POSE,
            width: 32,
            height: 24,
            fovDeg: 70,
            format: 'rgb',
          },
        ],
        magneticSensors: [{ id: 'mag', body: 'base', pose: IDENTITY_POSE }],
        scalarSensors: [{ id: 'therm', body: 'base', channel: 'heat', pose: IDENTITY_POSE }],
        dynamicWelds: [{ id: 'weld', body: 'base', pose: IDENTITY_POSE, maxDistanceMm: 60 }],
        gnssSensors: [{ id: 'gps', body: 'base', pose: IDENTITY_POSE }],
        beaconReceivers: [{ id: 'rx', body: 'base', pose: IDENTITY_POSE }],
        forceTorqueSensors: [{ id: 'ft', body: 'base', pose: IDENTITY_POSE }],
      }),
    );

    scene.place(
      makePlacement('arena', {
        pose: IDENTITY_POSE,
        bodies: [{ id: 'floor', kind: 'fixed', pose: IDENTITY_POSE }],
        cameras: [
          {
            id: 'overheadCam',
            body: 'floor',
            pose: { positionMm: [0, 400, 0], orientation: IDENTITY },
            width: 32,
            height: 24,
            fovDeg: 60,
            format: 'depth',
          },
        ],
        magneticPaths: [
          {
            id: 'wire',
            body: 'floor',
            channel: 'ac',
            pointsMm: [
              [-100, 0, 0],
              [100, 0, 0],
            ],
            currentA: 2,
          },
        ],
        magnets: [
          {
            id: 'dc',
            body: 'floor',
            pose: IDENTITY_POSE,
            momentAm2: [0, 0.5, 0],
          },
        ],
        scalarSources: [
          {
            id: 'heater',
            body: 'floor',
            channel: 'heat',
            pose: IDENTITY_POSE,
            intensity: 50,
            radiusMm: 120,
          },
        ],
        beacons: [
          { id: 'uwb1', body: 'floor', pose: { positionMm: [300, 80, 0], orientation: IDENTITY } },
        ],
      }),
    );

    scene.root.updateWorldMatrix(true, true);
    const overlay = new DebugOverlay(scene, []);
    try {
      // Root children: 7 groups (com, contactForces, rayArrays, cameras, magnetic, fieldsAndWelds, beaconsAndFt) + contact markers Points
      expect(overlay.root.children.length).toBe(8);
      const [, , rayGroup, camGroup, magGroup, fieldGroup, beaconGroup] = overlay.root.children;

      expect(rayGroup!.children.some((c) => c instanceof LineSegments)).toBe(true);
      expect(camGroup!.children.filter((c) => c instanceof LineSegments).length).toBe(2);
      expect(magGroup!.children.some((c) => c instanceof Line)).toBe(true);
      expect(magGroup!.children.some((c) => c instanceof ArrowHelper)).toBe(true);
      expect(fieldGroup!.children.length).toBeGreaterThanOrEqual(4);
      expect(beaconGroup!.children.length).toBeGreaterThanOrEqual(5);

      // Multi-camera highlight adjusts opacities cleanly when selecting an instance
      overlay.setSelectedInstance('rover');
      const camMats = camGroup!.children.map(
        (c) => (c as LineSegments).material as LineBasicMaterial,
      );
      expect(camMats[0]!.opacity).toBe(1);
      expect(camMats[1]!.opacity).toBeLessThan(0.5);

      overlay.setSelectedInstance(undefined);
      expect(camMats[0]!.opacity).toBeCloseTo(0.9, 5);
      expect(camMats[1]!.opacity).toBeCloseTo(0.9, 5);

      // Layer visibility toggles map cleanly
      overlay.setLayers({
        rayArrays: false,
        cameras: false,
        magnetic: false,
        fieldsAndWelds: false,
        beaconsAndFt: false,
      });
      expect(rayGroup!.visible).toBe(false);
      expect(camGroup!.visible).toBe(false);
      expect(magGroup!.visible).toBe(false);
      expect(fieldGroup!.visible).toBe(false);
      expect(beaconGroup!.visible).toBe(false);

      // Follows dynamic body world updates
      const baseFrame = scene.frame('rover', 'base')!;
      baseFrame.position.set(120, 10, 40);
      scene.root.updateWorldMatrix(true, true);
      overlay.update();
      const firstCamObj = camGroup!.children[0]!;
      expect(firstCamObj.position.x).toBeCloseTo(120, 4);
      expect(firstCamObj.position.z).toBeCloseTo(40, 4);

      // Live Run-mode sensor telemetry populates drawRanges, weld link, beacon LOS/NLOS, and FT arrow
      overlay.setLayers({
        rayArrays: true,
        cameras: true,
        magnetic: true,
        fieldsAndWelds: true,
        beaconsAndFt: true,
      });
      overlay.setSensorDebug({
        simTimeMs: 42,
        rayArrays: [
          {
            instanceId: 'rover',
            rayArrayId: 'lidar',
            originMm: [120, 50, 60],
            endpointsMm: new Float32Array([0, 50, 60, 120, 50, 260]),
            hits: new Uint8Array([0, 1]),
          },
        ],
        dynamicWelds: [
          {
            instanceId: 'rover',
            weldId: 'weld',
            engaged: true,
            attached: true,
            anchorMm: [120, 10, 40],
            targetMm: [130, 10, 55],
          },
        ],
        beaconLinks: [
          {
            receiverInstanceId: 'rover',
            receiverId: 'rx',
            beaconId: 'uwb1',
            pointsMm: [120, 10, 40, 300, 80, 0],
            los: true,
            distanceMm: 197,
          },
          {
            receiverInstanceId: 'rover',
            receiverId: 'rx',
            beaconId: 'uwb2',
            pointsMm: [120, 10, 40, -200, 80, 0],
            los: false,
            distanceMm: 330,
          },
        ],
        forceTorques: [
          {
            instanceId: 'rover',
            sensorId: 'ft',
            originMm: [120, 10, 40],
            forceWorldN: [0, 3, 4],
            torqueNm: [0, 0, 0],
          },
        ],
      });

      const hitLineObj = rayGroup!.children[0] as LineSegments;
      const missLineObj = rayGroup!.children[1] as LineSegments;
      const hitPointObj = rayGroup!.children[2] as Points;
      expect(hitLineObj.geometry.drawRange.count).toBe(2);
      expect(missLineObj.geometry.drawRange.count).toBe(2);
      expect(hitPointObj.geometry.drawRange.count).toBe(1);

      const weldLinkObj = fieldGroup!.children[0] as LineSegments;
      const weldPullLinkObj = fieldGroup!.children[1] as LineSegments;
      expect(weldLinkObj.geometry.drawRange.count).toBe(2);
      expect(weldPullLinkObj.geometry.drawRange.count).toBe(0);

      const losLineObj = beaconGroup!.children[0] as LineSegments;
      const nlosLineObj = beaconGroup!.children[1] as LineSegments;
      expect(losLineObj.geometry.drawRange.count).toBe(2);
      expect(nlosLineObj.geometry.drawRange.count).toBe(2);

      const ftArrows = beaconGroup!.children.filter((c) => c instanceof ArrowHelper);
      expect(ftArrows.length).toBe(1);
      expect(ftArrows[0]!.visible).toBe(true);
      expect(
        (ftArrows[0] as ArrowHelper).position.distanceTo(new Vector3(120, 10, 40)),
      ).toBeLessThan(1e-3);

      // Pulling phase populates yellow dashed link before flush attach
      overlay.setSensorDebug({
        simTimeMs: 44,
        dynamicWelds: [
          {
            instanceId: 'rover',
            weldId: 'weld',
            engaged: true,
            attached: false,
            pulling: true,
            anchorMm: [120, 10, 40],
            targetMm: [130, 10, 65],
          },
        ],
      });
      expect(weldLinkObj.geometry.drawRange.count).toBe(0);
      expect(weldPullLinkObj.geometry.drawRange.count).toBe(2);

      // Clearing snapshot resets drawRanges and hides arrows
      overlay.setSensorDebug(undefined);
      expect(hitLineObj.geometry.drawRange.count).toBe(0);
      expect(weldLinkObj.geometry.drawRange.count).toBe(0);
      expect(weldPullLinkObj.geometry.drawRange.count).toBe(0);
      expect(losLineObj.geometry.drawRange.count).toBe(0);
      expect(ftArrows[0]!.visible).toBe(false);
    } finally {
      overlay.dispose();
      scene.dispose();
    }
  });

  it('clamps ultra-wide and fisheye camera frustums without coordinate blowup or inversion', () => {
    const scene = new RenderScene(vi.fn());
    scene.place(
      makePlacement('rover', {
        pose: IDENTITY_POSE,
        bodies: [{ id: 'base', kind: 'dynamic', massKg: 1, pose: IDENTITY_POSE }],
        cameras: [
          {
            id: 'fe170',
            body: 'base',
            pose: IDENTITY_POSE,
            width: 188,
            height: 120,
            fovDeg: 170,
            lens: { model: 'fisheye', fovAxis: 'diagonal', k1: -0.05 },
          },
          {
            id: 'fe200',
            body: 'base',
            pose: IDENTITY_POSE,
            width: 188,
            height: 120,
            fovDeg: 200,
            lens: { model: 'fisheye', fovAxis: 'diagonal' },
          },
        ],
      }),
    );

    scene.root.updateWorldMatrix(true, true);
    const overlay = new DebugOverlay(scene, []);
    try {
      const camGroup = overlay.root.children[3]!;
      expect(camGroup.children.length).toBe(2);
      for (const child of camGroup.children) {
        const segs = child as LineSegments;
        const pos = segs.geometry.getAttribute('position');
        expect(pos.count).toBeGreaterThan(0);
        for (let i = 0; i < pos.count; i += 1) {
          const x = pos.getX(i);
          const y = pos.getY(i);
          const z = pos.getZ(i);
          expect(Number.isFinite(x)).toBe(true);
          expect(Number.isFinite(y)).toBe(true);
          expect(Number.isFinite(z)).toBe(true);
          expect(Math.abs(x)).toBeLessThan(1500);
          expect(Math.abs(y)).toBeLessThan(1500);
          expect(z).toBeGreaterThanOrEqual(0);
        }
      }
    } finally {
      overlay.dispose();
      scene.dispose();
    }
  });
});

describe('cameraFrameToRgba', () => {
  it('converts rgb, gray, and depth frames cleanly into RGBA buffers', () => {
    const rgb = cameraFrameToRgba({
      instanceId: 'bot',
      cameraId: 'c1',
      width: 2,
      height: 1,
      format: 'rgb',
      nearMm: 10,
      farMm: 1000,
      data: new Uint8Array([255, 10, 20, 0, 128, 255]),
    });
    expect([...rgb]).toEqual([255, 10, 20, 255, 0, 128, 255, 255]);

    const gray = cameraFrameToRgba({
      instanceId: 'bot',
      cameraId: 'c2',
      width: 2,
      height: 1,
      format: 'gray',
      nearMm: 10,
      farMm: 1000,
      data: new Uint8Array([42, 200]),
    });
    expect([...gray]).toEqual([42, 42, 42, 255, 200, 200, 200, 255]);

    const depth = cameraFrameToRgba({
      instanceId: 'bot',
      cameraId: 'c3',
      width: 2,
      height: 1,
      format: 'depth',
      nearMm: 100,
      farMm: 1000,
      data: new Float32Array([100, 1000]),
    });
    // Near pixel reads warm amber [251, 191, 36], far pixel reads deep slate [15, 23, 42]
    expect([...depth]).toEqual([251, 191, 36, 255, 15, 23, 42, 255]);
  });
});
