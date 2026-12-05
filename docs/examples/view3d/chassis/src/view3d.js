/** @param {import('@mica-js/sdk/view3d').View3DContext} ctx */
export function create(ctx) {
  ctx.addBody({
    id: 'deck',
    kind: 'fixed',
    pose: { positionMm: [0, 18, 0], orientation: [0, 0, 0, 1] },
  });
  ctx.addSnapSurface({
    id: 'deck-top',
    body: 'deck',
    pose: { positionMm: [0, 0, 0], orientation: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] },
    sizeMm: [72, 100],
  });
  addBox('deck-panel', '#687581', -36, 10, -50, 36, 18, 50);
  for (const [side, x] of [
    ['left', -40],
    ['right', 40],
  ]) {
    for (const [end, z] of [
      ['rear', -32],
      ['front', 32],
    ]) {
      addBox(`${side}-${end}`, '#333b43', x - 6, 0, z - 12, x + 6, 15, z + 12);
    }
  }
  return {};

  function addBox(id, color, x, y, z, X, Y, Z) {
    ctx.addMesh({
      id,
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
