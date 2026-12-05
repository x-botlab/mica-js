/** @param {import('@mica-js/sdk/view3d').View3DContext} ctx */
export function create(ctx) {
  ctx.addMesh({
    id: 'housing',
    color: '#d49c42',
    verticesMm: [
      [-7, 0, -9],
      [7, 0, -9],
      [7, 0, 11],
      [-7, 0, 11],
      [-7, 9, -9],
      [7, 9, -9],
      [5, 7, 17],
      [-5, 7, 17],
    ],
    triangles: [
      0, 1, 2, 0, 2, 3, 4, 7, 6, 4, 6, 5, 0, 4, 5, 0, 5, 1, 1, 5, 6, 1, 6, 2, 2, 6, 7, 2, 7, 3, 3,
      7, 4, 3, 4, 0,
    ],
  });
  ctx.addContact({ id: 'ground-pad', pinId: 'GND', positionMm: [0, 4, -9] });
  return {};
}
