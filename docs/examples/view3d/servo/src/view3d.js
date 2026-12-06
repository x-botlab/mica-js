/** @param {import('@mica-js/sdk/view3d').View3DContext} ctx */
export function create(ctx) {
  ctx.addMesh({
    id: 'housing',
    color: '#4d7bd6',
    verticesMm: [
      [-10, 0, -8],
      [10, 0, -8],
      [10, 0, 12],
      [-10, 0, 12],
      [-10, 20, -8],
      [10, 20, -8],
      [10, 20, 12],
      [-10, 20, 12],
    ],
    triangles: [
      0, 1, 2, 0, 2, 3, 4, 7, 6, 4, 6, 5, 0, 4, 5, 0, 5, 1, 1, 5, 6, 1, 6, 2, 2, 6, 7, 2, 7, 3, 3,
      7, 4, 3, 4, 0,
    ],
  });
  ctx.addConnector({
    id: 'header',
    kind: 'servo-lead',
    pose: { positionMm: [0, 12, 12], orientation: [0, 0, 0, 1] },
  });
  ctx.addContact({ id: 'gnd-pad', connector: 'header', pinId: 'GND', positionMm: [-5, 0, 0] });
  ctx.addContact({ id: 'vcc-pad', connector: 'header', pinId: 'VCC', positionMm: [0, 0, 0] });
  ctx.addContact({ id: 'pwm-pad', connector: 'header', pinId: 'PWM', positionMm: [5, 0, 0] });
  return {};
}
