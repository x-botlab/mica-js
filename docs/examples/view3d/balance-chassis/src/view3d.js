const IDENTITY = [0, 0, 0, 1];
const ROT_Y_90 = [0, Math.SQRT1_2, 0, Math.SQRT1_2];
const UP_NORMAL_QUAT = [-Math.SQRT1_2, 0, 0, Math.SQRT1_2];

const DRIVER_PINS = [
  ['VBAT', 'VBAT'],
  ['GND-BAT', 'GND'],
  ['V5V', 'V5V'],
  ['GND-5V', 'GND'],
  ['M_L', 'M_L'],
  ['M_R', 'M_R'],
  ['ENC_L_A', 'ENC_L_A'],
  ['ENC_L_B', 'ENC_L_B'],
  ['ENC_R_A', 'ENC_R_A'],
  ['ENC_R_B', 'ENC_R_B'],
];

/** @param {import('@mica-js/sdk/view3d').View3DContext} ctx */
export async function create(ctx) {
  ctx.addBody({
    id: 'frame',
    kind: 'dynamic',
    massKg: 0.38,
    comMm: [0, 36, 0],
    pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
  });
  ctx.addCollider({
    id: 'frame-box',
    body: 'frame',
    pose: { positionMm: [0, 39, 0], orientation: IDENTITY },
    shape: { type: 'box', halfExtentsMm: [52, 27, 28] },
  });

  await ctx.loadGlb({ id: 'frame-mesh', src: 'assets/frame.glb', body: 'frame' });

  for (const [side, xMm] of [
    ['left', -68],
    ['right', 68],
  ]) {
    const wheelBody = `${side}-wheel`;
    const wheelJoint = `${side}-axle`;
    ctx.addBody({
      id: wheelBody,
      kind: 'dynamic',
      massKg: 0.07,
      pose: { positionMm: [xMm, 0, 0], orientation: ROT_Y_90 },
    });
    ctx.addCollider({
      id: `${side}-tire`,
      body: wheelBody,
      shape: { type: 'cylinder', radiusMm: 34, halfLengthMm: 11 },
      material: { friction: [1.1, 0.01, 0.0002], restitution: 0.02 },
    });
    await ctx.loadGlb({ id: `${side}-wheel-mesh`, src: 'assets/wheel.glb', body: wheelBody });
    ctx.addJoint({
      id: wheelJoint,
      parentBody: 'frame',
      childBody: wheelBody,
      kind: 'hinge',
      localPose: { positionMm: [xMm, 0, 0], orientation: ROT_Y_90 },
      damping: 0.002,
      armature: 0.0004,
    });
    ctx.addActuator({
      id: `${side}-motor`,
      joint: wheelJoint,
      mode: 'torque',
      maxEffort: 1.5,
    });
    ctx.addEncoder({ id: `${side}-enc`, joint: wheelJoint });
  }

  ctx.addSnapSurface({
    id: 'battery-bay',
    body: 'frame',
    pose: { positionMm: [0, 16.5, -4], orientation: UP_NORMAL_QUAT },
    sizeMm: [72, 36],
  });
  ctx.addSnapSurface({
    id: 'mcu-deck',
    body: 'frame',
    pose: { positionMm: [-16, 65.5, 0], orientation: UP_NORMAL_QUAT },
    sizeMm: [56, 26],
  });
  ctx.addSnapSurface({
    id: 'imu-deck',
    body: 'frame',
    pose: { positionMm: [28, 65.5, 0], orientation: UP_NORMAL_QUAT },
    sizeMm: [24, 20],
  });

  ctx.addPinReference({ pinId: 'REF_5V', voltage: 5.0 });
  ctx.addPinReference({ pinId: 'REF_3V3', voltage: 3.3 });
  ctx.addPinReference({ pinId: 'REF_0V', voltage: 0 });

  ctx.addConnector({
    id: 'driver-header',
    kind: 'pin-header',
    body: 'frame',
    pose: { positionMm: [-20.25, 18.2, 23.5], orientation: UP_NORMAL_QUAT },
  });
  for (const [index, [contactId, pinId]] of DRIVER_PINS.entries()) {
    ctx.addContact({
      id: contactId,
      connector: 'driver-header',
      pinId,
      positionMm: [index * 4.5, 0, 0],
    });
  }

  return {};
}
