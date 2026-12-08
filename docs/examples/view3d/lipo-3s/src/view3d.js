const IDENTITY = [0, 0, 0, 1];
const UP_NORMAL_QUAT = [-Math.SQRT1_2, 0, 0, Math.SQRT1_2];
const DOWN_NORMAL_QUAT = [Math.SQRT1_2, 0, 0, Math.SQRT1_2];

/** @param {import('@mica-js/sdk/view3d').View3DContext} ctx */
export async function create(ctx) {
  ctx.addBody({
    id: 'pack',
    kind: 'fixed',
    pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
  });
  ctx.addCollider({
    id: 'pack-box',
    body: 'pack',
    pose: { positionMm: [0, 8, -2.5], orientation: IDENTITY },
    shape: { type: 'box', halfExtentsMm: [35, 8, 14.5] },
    // ~150 g welded battery mass
    material: { densityKgM3: 3700 },
  });

  await ctx.loadGlb({ id: 'battery', src: 'assets/battery.glb', body: 'pack' });

  ctx.addSnapSurface({
    id: 'bottom',
    body: 'pack',
    pose: { positionMm: [0, 0, 0], orientation: DOWN_NORMAL_QUAT },
    sizeMm: [70, 35],
  });

  ctx.addPinReference({ pinId: 'REF_VBAT', voltage: 11.1 });

  ctx.addConnector({
    id: 'power-header',
    kind: 'terminal',
    body: 'pack',
    pose: { positionMm: [-19.27, 7.0, 15.0], orientation: UP_NORMAL_QUAT },
  });
  ctx.addContact({
    id: 'VBAT',
    connector: 'power-header',
    pinId: 'VBAT',
    positionMm: [0, 0, 0],
  });
  ctx.addContact({
    id: 'GND',
    connector: 'power-header',
    pinId: 'GND',
    positionMm: [2.54, 0, 0],
    voltage: 0,
  });

  return {};
}
