/** @param {import('@mica-js/sdk/view3d').View3DContext} ctx */
export function create(ctx) {
  const { lengthMm, riseMm } = ctx.props;
  if (typeof lengthMm !== 'number' || typeof riseMm !== 'number' || riseMm >= lengthMm) {
    throw new Error('riseMm must be less than lengthMm');
  }
  const halfWidth = 35;
  ctx.addBody({
    id: 'top',
    kind: 'fixed',
    pose: { positionMm: [0, riseMm, 0], orientation: [0, 0, 0, 1] },
  });
  ctx.addBody({
    id: 'pad-face',
    kind: 'fixed',
    pose: {
      positionMm: [30, riseMm, 0],
      orientation: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2],
    },
  });
  ctx.addMesh({
    id: 'ramp',
    color: '#66849c',
    verticesMm: [
      [-halfWidth, 0, 0],
      [halfWidth, 0, 0],
      [-halfWidth, riseMm, 0],
      [halfWidth, riseMm, 0],
      [-halfWidth, 0, lengthMm],
      [halfWidth, 0, lengthMm],
    ],
    triangles: [0, 3, 1, 0, 2, 3, 0, 5, 4, 0, 1, 5, 0, 4, 2, 1, 3, 5, 2, 5, 3, 2, 4, 5],
  });
  ctx.addContact({ id: 'mount-ground', pinId: 'GND', body: 'pad-face', positionMm: [0, 0, 0] });
  return {};
}
