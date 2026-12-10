const IDENTITY = [0, 0, 0, 1];
const UP_NORMAL_QUAT = [-Math.SQRT1_2, 0, 0, Math.SQRT1_2];
const DOWN_NORMAL_QUAT = [Math.SQRT1_2, 0, 0, Math.SQRT1_2];

const HEADER_PINS = [
  ['VCC', 'VCC'],
  ['GND', 'GND'],
  ['SCL', 'SCL'],
  ['SDA', 'SDA'],
];

/** @param {import('@mica-js/sdk/view3d').View3DContext} ctx */
export async function create(ctx) {
  ctx.addBody({
    id: 'pcb',
    kind: 'fixed',
    pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
  });
  ctx.addCollider({
    id: 'pcb-box',
    body: 'pcb',
    pose: { positionMm: [0, 0.8, 0], orientation: IDENTITY },
    shape: { type: 'box', halfExtentsMm: [10.5, 0.8, 8.0] },
    material: { densityKgM3: 1850 },
  });

  await ctx.loadGlb({ id: 'imu-mesh', src: 'assets/imu.glb', body: 'pcb' });

  ctx.addImu({
    id: 'imu',
    body: 'pcb',
    pose: { positionMm: [0, 2.0, 0], orientation: IDENTITY },
    noise: { accelStdMmS2: 12, gyroStdRadS: 0.002 },
  });

  ctx.addSnapSurface({
    id: 'pcb-bottom',
    body: 'pcb',
    pose: { positionMm: [0, 0, 0], orientation: DOWN_NORMAL_QUAT },
    sizeMm: [21, 16],
  });

  ctx.addPinReference({ pinId: 'REF_3V3', voltage: 3.3 });
  ctx.addPinReference({ pinId: 'REF_0V', voltage: 0 });

  ctx.addConnector({
    id: 'header',
    kind: 'pin-header',
    body: 'pcb',
    pose: { positionMm: [-3.81, 1.72, 5.5], orientation: UP_NORMAL_QUAT },
  });
  for (const [index, [contactId, pinId]] of HEADER_PINS.entries()) {
    ctx.addContact({
      id: contactId,
      connector: 'header',
      pinId,
      positionMm: [index * 2.54, 0, 0],
    });
  }

  const ledPwr = ctx.addLed({
    id: 'led-pwr',
    body: 'pcb',
    node: 'LED_PWR',
    color: '#22c55e',
    radiusMm: 3.5,
  });

  return {
    async initialize({ model, track }) {
      const changes = model?.events.onDidPower;
      const get = model?.methods.getState;
      if (!changes || !get) return;
      const show = (on) => ledPwr.set(on ? 1 : 0);
      let seen = false;
      track(
        changes(({ value }) => {
          seen = true;
          show(Boolean(value));
        }),
      );
      const initial = await get(null);
      if (!seen) show(Boolean(initial?.powered));
    },
  };
}
