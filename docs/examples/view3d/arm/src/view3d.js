/** @param {import('@mica-js/sdk/view3d').View3DContext} ctx */
export function create(ctx) {
  const orientation = [0, 0, 0, 1];
  ctx.addBody({ id: 'base', kind: 'fixed', pose: { positionMm: [0, 0, 0], orientation } });
  ctx.addBody({ id: 'wrist', kind: 'dynamic', pose: { positionMm: [10, 45, 0], orientation } });
  ctx.addJoint({
    id: 'wrist',
    parentBody: 'base',
    childBody: 'wrist',
    kind: 'hinge',
    localPose: { positionMm: [0, 45, 0], orientation },
  });
  ctx.addSnapSurface({
    id: 'wrist-top',
    body: 'wrist',
    pose: { positionMm: [0, 5, 0], orientation: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] },
    sizeMm: [24, 20],
  });
  addBox('foot', 'base', '#4e6074', [-21, 0, -20], [21, 7, 20]);
  addBox('column', 'base', '#657e96', [-7, 7, -10], [7, 50, 8]);
  addBox('platform', 'wrist', '#a49b8b', [-12, -5, -10], [12, 5, 10]);
  ctx.addContact({ id: 'ground-pad', body: 'base', positionMm: [18, 3, 18] });
  return {};

  function addBox(id, body, color, [x, y, z], [X, Y, Z]) {
    ctx.addMesh({
      id,
      body,
      color,
      verticesMm: [
        [x, y, z],
        [X, y, z],
        [X, y, Z],
        [x, y, Z],
        [x, Y, z],
        [X, Y, z],
        [X, Y, Z],
        [x, Y, Z],
      ],
      triangles: [
        0, 1, 2, 0, 2, 3, 4, 7, 6, 4, 6, 5, 0, 4, 5, 0, 5, 1, 1, 5, 6, 1, 6, 2, 2, 6, 7, 2, 7, 3, 3,
        7, 4, 3, 4, 0,
      ],
    });
  }
}
