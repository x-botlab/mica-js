const IDENTITY = [0, 0, 0, 1];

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

function buildTrackTextures() {
  const width = 128;
  const height = 128;
  const gray = new Uint8Array(width * height);
  const rgba = new Uint8Array(width * height * 4);
  for (let row = 0; row < height; row += 1) {
    const v = row / (height - 1) - 0.5;
    for (let col = 0; col < width; col += 1) {
      const u = col / (width - 1) - 0.5;
      const distRect = Math.max(Math.abs(u) / 0.22, Math.abs(v) / 0.28);
      const onTrack = Math.abs(distRect - 1) < 0.085;
      const checker = ((col >> 3) + (row >> 3)) & 1;
      const lum = onTrack ? 28 : checker === 0 ? 225 : 210;
      const idx = row * width + col;
      gray[idx] = lum;
      rgba[idx * 4 + 0] = lum;
      rgba[idx * 4 + 1] = onTrack ? 32 : lum + 5;
      rgba[idx * 4 + 2] = onTrack ? 38 : lum + 12;
      rgba[idx * 4 + 3] = 255;
    }
  }
  return {
    optical: { width, height, format: 'gray', data: gray },
    visual: { width, height, format: 'rgba', data: rgba },
  };
}

/** @param {import('@mica-js/sdk/view3d').View3DContext} ctx */
export function create(ctx) {
  const { optical, visual } = buildTrackTextures();

  ctx.addBody({
    id: 'floor',
    kind: 'fixed',
    pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
  });
  ctx.addCollider({
    id: 'track-pad',
    body: 'floor',
    pose: { positionMm: [0, 4, 0], orientation: IDENTITY },
    shape: { type: 'box', halfExtentsMm: [450, 4, 450] },
    surface: { map: optical, sizeMm: [900, 900] },
  });
  const trackBase = boxMeshData(450, 4, 450, 0, 4, 0);
  ctx.addMesh({
    id: 'track-base',
    body: 'floor',
    color: '#334155',
    verticesMm: trackBase.verticesMm,
    // Omit top face (covered by track-surface) so floor never coplanar-fights at distance.
    triangles: trackBase.triangles.filter((_, index) => index < 6 || index >= 12),
  });
  ctx.addMesh({
    id: 'track-surface',
    body: 'floor',
    color: '#ffffff',
    verticesMm: [
      [-450, 8, -450],
      [450, 8, -450],
      [450, 8, 450],
      [-450, 8, 450],
    ],
    triangles: [0, 3, 2, 0, 2, 1],
    uvs: [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ],
    texture: visual,
  });

  // Landmark obstacles (camera + LiDAR + UWB NLOS blocker)
  ctx.addCollider({
    id: 'red-wall',
    body: 'floor',
    pose: { positionMm: [180, 78, 320], orientation: IDENTITY },
    shape: { type: 'box', halfExtentsMm: [120, 70, 20] },
    surface: { color: '#dc2626' },
  });
  ctx.addMesh({
    id: 'red-wall-mesh',
    body: 'floor',
    color: '#dc2626',
    ...boxMeshData(120, 70, 20, 180, 78, 320),
  });

  ctx.addCollider({
    id: 'blue-pillar',
    body: 'floor',
    pose: { positionMm: [-190, 68, 280], orientation: IDENTITY },
    shape: { type: 'box', halfExtentsMm: [35, 60, 35] },
    surface: { color: '#2563eb' },
  });
  ctx.addMesh({
    id: 'blue-pillar-mesh',
    body: 'floor',
    color: '#2563eb',
    ...boxMeshData(35, 60, 35, -190, 68, 280),
  });

  // Dynamic pickable cargo block
  ctx.addBody({
    id: 'cargo',
    kind: 'dynamic',
    pose: { positionMm: [0, 32, 206], orientation: IDENTITY },
    massKg: 0.25,
  });
  ctx.addCollider({
    id: 'cargo-box',
    body: 'cargo',
    pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
    shape: { type: 'box', halfExtentsMm: [24, 24, 24] },
    surface: { color: '#f97316' },
    material: { friction: [0.9, 0.01, 0.001], restitution: 0.05 },
  });
  ctx.addMesh({
    id: 'cargo-mesh',
    body: 'cargo',
    color: '#f97316',
    ...boxMeshData(24, 24, 24),
  });

  // AC electromagnetic guide wire under the track
  ctx.addMagneticPath({
    id: 'guide-loop',
    body: 'floor',
    channel: 'ac',
    pointsMm: [
      [-180, 7, -180],
      [-180, 7, 250],
      [180, 7, 250],
      [180, 7, -180],
    ],
    closed: true,
    currentA: 2.5,
  });

  // Start/gate permanent DC magnet marker
  ctx.addMagnet({
    id: 'gate-magnet',
    body: 'floor',
    channel: 'dc',
    pose: { positionMm: [0, 7, 175], orientation: IDENTITY },
    momentAm2: [0, 0.6, 0],
  });

  // Thermal scalar field source
  ctx.addScalarSource({
    id: 'heater',
    body: 'floor',
    channel: 'thermal',
    pose: { positionMm: [140, 30, 150], orientation: IDENTITY },
    intensity: 85,
    falloff: 'inverseSquare',
    radiusMm: 160,
  });

  // Two UWB beacons (north clear LOS, east behind red wall -> NLOS from origin)
  ctx.addBeacon({
    id: 'uwb-north',
    body: 'floor',
    channel: 'uwb',
    pose: { positionMm: [0, 90, 380], orientation: IDENTITY },
    txPowerDbm: 0,
    pathLossExp: 2,
  });
  ctx.addBeacon({
    id: 'uwb-east',
    body: 'floor',
    channel: 'uwb',
    pose: { positionMm: [180, 90, 410], orientation: IDENTITY },
    txPowerDbm: 0,
    pathLossExp: 2,
  });

  // Visual beacon tower markers
  ctx.addMesh({
    id: 'beacon-n-mesh',
    body: 'floor',
    color: '#22d3ee',
    ...boxMeshData(8, 45, 8, 0, 53, 380),
  });
  ctx.addMesh({
    id: 'beacon-e-mesh',
    body: 'floor',
    color: '#22d3ee',
    ...boxMeshData(8, 45, 8, 180, 53, 410),
  });
  ctx.addLed({
    id: 'beacon-n-led',
    body: 'floor',
    pose: { positionMm: [0, 98, 380], orientation: IDENTITY },
    color: '#22d3ee',
    radiusMm: 6,
    initialIntensity: 1,
  });
  ctx.addLed({
    id: 'beacon-e-led',
    body: 'floor',
    pose: { positionMm: [180, 98, 410], orientation: IDENTITY },
    color: '#22d3ee',
    radiusMm: 6,
    initialIntensity: 1,
  });

  return {};
}
