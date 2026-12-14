const IDENTITY = [0, 0, 0, 1];
const ROT_Y_90 = [0, Math.SQRT1_2, 0, Math.SQRT1_2];
const TOP_NORMAL_QUAT = [-Math.SQRT1_2, 0, 0, Math.SQRT1_2];
const BACK_NORMAL_QUAT = [0, 1, 0, 0];

function boxMeshData(hx, hy, hz, cx = 0, cy = 0, cz = 0) {
  return {
    verticesMm: [
      [cx - hx, cy - hy, cz - hz],
      [cx + hx, cy - hy, cz - hz],
      [cx + hx, cy - hy, cz + hz],
      [cx - hx, cy - hy, cz + hz],
      [cx - hx, cy + hy, cz - hz],
      [cx + hx, cy + hy, cz - hz],
      [cx + hx, cy + hy, cz + hz],
      [cx - hx, cy + hy, cz + hz],
    ],
    triangles: [
      0, 1, 2, 0, 2, 3, 4, 7, 6, 4, 6, 5, 0, 4, 5, 0, 5, 1, 1, 5, 6, 1, 6, 2, 2, 6, 7, 2, 7, 3, 3,
      7, 4, 3, 4, 0,
    ],
  };
}

function wheelMeshData(r, halfWidth, segments = 20) {
  const verticesMm = [];
  const triangles = [];
  verticesMm.push([-halfWidth, 0, 0], [halfWidth, 0, 0]);
  for (let i = 0; i < segments; i += 1) {
    const a = (i * 2 * Math.PI) / segments;
    const y = r * Math.cos(a);
    const z = r * Math.sin(a);
    verticesMm.push([-halfWidth, y, z], [halfWidth, y, z]);
  }
  for (let i = 0; i < segments; i += 1) {
    const next = (i + 1) % segments;
    const l0 = 2 + i * 2;
    const r0 = l0 + 1;
    const l1 = 2 + next * 2;
    const r1 = l1 + 1;
    triangles.push(0, l1, l0);
    triangles.push(1, r0, r1);
    triangles.push(l0, l1, r1, l0, r1, r0);
  }
  return { verticesMm, triangles };
}

function renderStatusTexture(t) {
  const width = 48;
  const height = 24;
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4 + 0] = 15;
    data[i * 4 + 1] = 23;
    data[i * 4 + 2] = 42;
    data[i * 4 + 3] = 255;
  }
  const fillRect = (x0, y0, x1, y1, r, g, b) => {
    for (let y = Math.max(0, y0); y < Math.min(height, y1); y += 1) {
      for (let x = Math.max(0, x0); x < Math.min(width, x1); x += 1) {
        const idx = (y * width + x) * 4;
        data[idx] = r;
        data[idx + 1] = g;
        data[idx + 2] = b;
      }
    }
  };
  // Top LiDAR bar (normalized to 2000 mm)
  const rangeNorm = Math.max(0, Math.min(1, t.frontRangeMm / 2000));
  fillRect(3, 3, 45, 8, 30, 41, 59);
  fillRect(
    3,
    3,
    3 + Math.round(rangeNorm * 42),
    8,
    t.frontRangeMm < 260 ? 239 : 34,
    t.frontRangeMm < 260 ? 68 : 211,
    t.frontRangeMm < 260 ? 68 : 238,
  );
  // Middle swatch: virtual front camera center color
  const [cr, cg, cb] = t.camPreviewRgb;
  fillRect(3, 10, 22, 20, cr, cg, cb);
  // Right swatch: weld attached state
  fillRect(
    26,
    10,
    45,
    20,
    t.weldAttached ? 245 : 51,
    t.weldAttached ? 158 : 65,
    t.weldAttached ? 11 : 85,
  );
  return { width, height, format: 'rgba', data };
}

/** @param {import('@mica-js/sdk/view3d').View3DContext} ctx */
export function create(ctx) {
  ctx.addBody({
    id: 'frame',
    kind: 'dynamic',
    massKg: 1.4,
    pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
  });
  ctx.addCollider({
    id: 'chassis-box',
    body: 'frame',
    pose: { positionMm: [0, 12, 0], orientation: IDENTITY },
    shape: { type: 'box', halfExtentsMm: [44, 14, 56] },
  });
  ctx.addCollider({
    id: 'rear-caster',
    body: 'frame',
    pose: { positionMm: [0, -18, -48], orientation: IDENTITY },
    shape: { type: 'sphere', radiusMm: 8 },
    material: { friction: [0.05], restitution: 0 },
  });
  ctx.addMesh({
    id: 'chassis-mesh',
    body: 'frame',
    color: '#1e293b',
    ...boxMeshData(44, 14, 56, 0, 12, 0),
  });
  ctx.addMesh({
    id: 'lidar-turret',
    body: 'frame',
    color: '#0ea5e9',
    ...boxMeshData(14, 7, 14, 0, 33, 28),
  });

  const screenHandle = ctx.addScreen({
    id: 'status-oled',
    label: '状态 OLED',
    body: 'frame',
    pose: { positionMm: [0, 26.5, -20], orientation: TOP_NORMAL_QUAT },
    sizeMm: [56, 32],
    width: 48,
    height: 24,
    filter: 'nearest',
    brightness: 1,
    initialFrame: renderStatusTexture({
      frontRangeMm: 2000,
      camPreviewRgb: [20, 26, 36],
      weldAttached: false,
    }),
  });

  // Left & Right actuated wheels
  const wheelGeo = wheelMeshData(26, 9);
  for (const [side, xMm] of [
    ['left', -54],
    ['right', 54],
  ]) {
    const bodyId = `${side}-wheel`;
    const jointId = `${side}-axle`;
    ctx.addBody({
      id: bodyId,
      kind: 'dynamic',
      massKg: 0.2,
      pose: { positionMm: [xMm, 0, 0], orientation: IDENTITY },
    });
    ctx.addCollider({
      id: `${side}-tire`,
      body: bodyId,
      pose: { positionMm: [0, 0, 0], orientation: ROT_Y_90 },
      shape: { type: 'cylinder', radiusMm: 26, halfLengthMm: 9 },
      material: { friction: [1.1, 0.01, 0.0002], restitution: 0.02 },
    });
    ctx.addMesh({
      id: `${side}-wheel-mesh`,
      body: bodyId,
      color: '#334155',
      ...wheelGeo,
    });
    ctx.addJoint({
      id: jointId,
      parentBody: 'frame',
      childBody: bodyId,
      kind: 'hinge',
      localPose: { positionMm: [xMm, 0, 0], orientation: ROT_Y_90 },
      damping: 0.05,
    });
    ctx.addActuator({
      id: `${side}-motor`,
      joint: jointId,
      mode: 'velocity',
      kv: 1.5,
      maxEffort: 1.2,
    });
    ctx.addEncoder({ id: `${side}-enc`, joint: jointId });
  }

  // Spring-loaded front manipulator arm + 6-axis force/torque sensor + magnetic dynamic weld
  ctx.addBody({
    id: 'arm',
    kind: 'dynamic',
    massKg: 0.12,
    pose: { positionMm: [0, 24, 56], orientation: IDENTITY },
  });
  ctx.addCollider({
    id: 'arm-boom',
    body: 'arm',
    pose: { positionMm: [0, 0, 48], orientation: IDENTITY },
    shape: { type: 'box', halfExtentsMm: [16, 7, 48] },
  });
  ctx.addMesh({
    id: 'arm-mesh',
    body: 'arm',
    color: '#64748b',
    ...boxMeshData(16, 7, 48, 0, 0, 48),
  });
  ctx.addJoint({
    id: 'arm-spring',
    parentBody: 'frame',
    childBody: 'arm',
    kind: 'hinge',
    localPose: { positionMm: [0, 24, 56], orientation: ROT_Y_90 },
    stiffness: 18,
    springRef: 0,
    damping: 1.5,
  });
  ctx.addForceTorqueSensor({
    id: 'armFt',
    body: 'arm',
    pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
  });
  ctx.addDynamicWeld({
    id: 'magnet',
    body: 'arm',
    pose: { positionMm: [0, -8, 94], orientation: IDENTITY },
    maxDistanceMm: 85,
    attachDistanceMm: 6,
    pullForceN: 10,
    pullDamping: 4,
  });

  // Full P1 + P2 multi-sensor suite
  ctx.addRayArray({
    id: 'lidar',
    body: 'frame',
    pose: { positionMm: [0, 42, 28], orientation: IDENTITY },
    azimuthDeg: Array.from({ length: 37 }, (_, i) => (i - 18) * 10),
    elevationDeg: [0],
    maxRangeMm: 2000,
  });
  ctx.addCamera({
    id: 'frontCam',
    body: 'frame',
    pose: { positionMm: [0, 32, 58], orientation: IDENTITY },
    width: 32,
    height: 24,
    fovDeg: 70,
    nearMm: 10,
    farMm: 2000,
    format: 'rgb',
  });
  ctx.addMagneticSensor({
    id: 'coil',
    body: 'frame',
    pose: { positionMm: [0, -20, 40], orientation: IDENTITY },
    channel: 'ac',
  });
  ctx.addGnss({
    id: 'gnss',
    body: 'frame',
    pose: { positionMm: [0, 42, -20], orientation: IDENTITY },
  });
  ctx.addScalarSensor({
    id: 'therm',
    body: 'frame',
    channel: 'thermal',
    pose: { positionMm: [0, 26, 20], orientation: IDENTITY },
    ambient: 22,
  });
  ctx.addBeaconReceiver({
    id: 'uwb',
    body: 'frame',
    channel: 'uwb',
    pose: { positionMm: [0, 42, 0], orientation: IDENTITY },
    maxRangeMm: 5000,
    checkLos: true,
  });

  const ledPwr = ctx.addLed({
    id: 'led-pwr',
    body: 'frame',
    pose: { positionMm: [-32, 27, -42], orientation: IDENTITY },
    color: '#22c55e',
    radiusMm: 4,
    initialIntensity: 1,
  });
  const ledGrip = ctx.addLed({
    id: 'led-grip',
    body: 'arm',
    pose: { positionMm: [0, 8, 94], orientation: IDENTITY },
    color: '#f59e0b',
    radiusMm: 5,
    initialIntensity: 0,
  });
  const ledAlert = ctx.addLed({
    id: 'led-alert',
    body: 'frame',
    pose: { positionMm: [32, 27, -42], orientation: IDENTITY },
    color: '#ef4444',
    radiusMm: 4,
    initialIntensity: 0,
  });

  ctx.addConnector({
    id: 'io',
    kind: 'pin-header',
    body: 'frame',
    pose: { positionMm: [-12, 16, -57], orientation: BACK_NORMAL_QUAT },
  });
  ctx.addContact({ id: 'GRIP_CMD', connector: 'io', pinId: 'GRIP_CMD', positionMm: [0, 0, 0] });
  ctx.addContact({ id: 'GAIN_IN', connector: 'io', pinId: 'GAIN_IN', positionMm: [12, 0, 0] });
  ctx.addContact({ id: 'GND', connector: 'io', pinId: 'GND', positionMm: [24, 0, 0] });

  return {
    async initialize({ model, track }) {
      const m = model;
      if (m?.events.onDidTelemetry === undefined) return;
      ledPwr.set(1);
      track(
        m.events.onDidTelemetry(({ value }) => {
          if (value === null || typeof value !== 'object') return;
          ledGrip.set(value.weldAttached ? 1.4 : value.gripOn ? 0.5 : 0);
          ledAlert.set(value.frontRangeMm < 260 ? 1.2 : 0);
          screenHandle.present(renderStatusTexture(value));
        }),
      );
    },
  };
}
