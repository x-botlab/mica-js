/** @param {import('@mica-js/sdk/view3d').View3DContext} ctx */
export async function create(ctx) {
  const board = await ctx.loadGlb({ id: 'board', src: 'assets/board.glb' });
  ctx.addConnector({
    id: 'header',
    kind: 'pin-header',
    pose: { positionMm: [19, 2, -8], orientation: [0, 0, 0, 1] },
  });
  ctx.addContact({
    id: 'ground-pad',
    connector: 'header',
    pinId: 'GND',
    positionMm: [0, 0, 0],
  });
  ctx.addContact({ id: 'signal-pad', connector: 'header', positionMm: [5, 0, 0] });
  ctx.addContact({
    id: 'ground-pad-2',
    connector: 'header',
    pinId: 'GND',
    positionMm: [10, 0, 0],
  });
  board.setEmissive(0, 'LED1');
  return {
    async initialize({ model, track }) {
      const changes = model?.events.onDidLed;
      const get = model?.methods.getLedState;
      if (!changes || !get) throw new Error('STM32 LED model is unavailable');
      const show = (mask) => {
        if (typeof mask !== 'number') throw new Error('Expected a numeric LED mask');
        board.setEmissive(mask & 1 ? 1 : 0, 'LED1');
      };
      let receivedEvent = false;
      track(
        changes(({ value }) => {
          receivedEvent = true;
          show(value);
        }),
      );
      const initial = await get(null);
      if (!receivedEvent) show(initial);
    },
  };
}
