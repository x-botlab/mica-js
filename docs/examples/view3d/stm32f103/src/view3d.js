const H2_PINS = [
  ['H2-GND-1', 'GND'],
  ['H2-GND-2', 'GND'],
  ['H2-3V3', 'V3V3'],
  ['RST', 'RST'],
  ['PB11', 'B11'],
  ['PB10', 'B10'],
  ['PB1', 'B1'],
  ['PB0', 'B0'],
  ['PA7', 'A7'],
  ['PA6', 'A6'],
  ['PA5', 'A5'],
  ['PA4', 'A4'],
  ['PA3', 'A3'],
  ['PA2', 'A2'],
  ['PA1', 'A1'],
  ['PA0', 'A0'],
  ['PC15', 'C15'],
  ['PC14', 'C14'],
  ['PC13', 'C13'],
  ['VBAT', 'VBAT'],
];

const H3_PINS = [
  ['PB12', 'B12'],
  ['PB13', 'B13'],
  ['PB14', 'B14'],
  ['PB15', 'B15'],
  ['PA8', 'A8'],
  ['PA9', 'A9'],
  ['PA10', 'A10'],
  ['PA11', 'A11'],
  ['PA12', 'A12'],
  ['PA15', 'A15'],
  ['PB3', 'B3'],
  ['PB4', 'B4'],
  ['PB5', 'B5'],
  ['PB6', 'B6'],
  ['PB7', 'B7'],
  ['PB8', 'B8'],
  ['PB9', 'B9'],
  ['5V', 'V5V'],
  ['H3-GND', 'GND'],
  ['H3-3V3', 'V3V3'],
];

const H1_PINS = [
  ['SWD-GND', 'GND'],
  ['SWCLK', 'SWCLK'],
  ['SWDIO', 'SWDIO'],
  ['SWD-3V3', 'V3V3'],
];

const IDENTITY = [0, 0, 0, 1];
const UP_NORMAL_QUAT = [-Math.SQRT1_2, 0, 0, Math.SQRT1_2];
const DOWN_NORMAL_QUAT = [Math.SQRT1_2, 0, 0, Math.SQRT1_2];
const PITCH_MM = 2.54;
const PIN_TIP_Y_MM = 1.6;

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
    shape: { type: 'box', halfExtentsMm: [26.67, 0.8, 11.43] },
    material: { densityKgM3: 1850 },
  });

  await ctx.loadGlb({ id: 'board', src: 'assets/board.glb', body: 'pcb' });

  ctx.addPinReference({ pinId: 'REF_3V3', voltage: 3.3 });
  ctx.addPinReference({ pinId: 'REF_0V', voltage: 0 });

  // Underside PCB snap face sits at y = 0 facing -Y
  ctx.addSnapSurface({
    id: 'pcb-bottom',
    body: 'pcb',
    pose: { positionMm: [0, 0, 0], orientation: DOWN_NORMAL_QUAT },
    sizeMm: [53.34, 22.86],
  });

  // Top edge 1x20P header (H2: y_eb = 19.05 -> z_board = -7.62)
  ctx.addConnector({
    id: 'H2',
    kind: 'pin-header',
    body: 'pcb',
    pose: { positionMm: [2.54 - 26.67, PIN_TIP_Y_MM, 11.43 - 19.05], orientation: UP_NORMAL_QUAT },
  });
  for (const [index, [contactId, pinId]] of H2_PINS.entries()) {
    ctx.addContact({
      id: contactId,
      connector: 'H2',
      pinId,
      positionMm: [index * PITCH_MM, 0, 0],
    });
  }

  // Bottom edge 1x20P header (H3: y_eb = 3.81 -> z_board = +7.62)
  ctx.addConnector({
    id: 'H3',
    kind: 'pin-header',
    body: 'pcb',
    pose: { positionMm: [2.54 - 26.67, PIN_TIP_Y_MM, 11.43 - 3.81], orientation: UP_NORMAL_QUAT },
  });
  for (const [index, [contactId, pinId]] of H3_PINS.entries()) {
    ctx.addContact({
      id: contactId,
      connector: 'H3',
      pinId,
      positionMm: [index * PITCH_MM, 0, 0],
    });
  }

  // Right edge 1x4P SWD header (H1: x_eb = 50.038, bottom-to-top y_eb = 7.62..15.24)
  ctx.addConnector({
    id: 'H1',
    kind: 'pin-header',
    body: 'pcb',
    pose: { positionMm: [50.038 - 26.67, PIN_TIP_Y_MM, 11.43 - 7.62], orientation: UP_NORMAL_QUAT },
  });
  for (const [index, [contactId, pinId]] of H1_PINS.entries()) {
    ctx.addContact({
      id: contactId,
      connector: 'H1',
      pinId,
      positionMm: [0, index * PITCH_MM, 0],
    });
  }

  const led1 = ctx.addLed({
    id: 'led1',
    body: 'pcb',
    node: 'LED1',
    color: '#38bdf8',
    radiusMm: 4.5,
  });
  const led2 = ctx.addLed({
    id: 'led2',
    body: 'pcb',
    node: 'LED2',
    color: '#22c55e',
    radiusMm: 4.0,
    initialIntensity: 0.35,
  });

  const resetBtn = ctx.addControl({
    kind: 'button',
    id: 'reset',
    label: '复位 (REST)',
    body: 'pcb',
    node: 'KEY2/Part_KEY2_2',
    pose: { positionMm: [-13.97, 3.4, 2.16], orientation: IDENTITY },
    travelMm: [0, -0.75, 0],
    radiusMm: 3.6,
    formatValue: (v) => (v >= 0.5 ? '按下复位 (RST=0V)' : '松开 (RST=3.3V)'),
  });

  return {
    async initialize({ model, track }) {
      const changes = model?.events.onDidLed;
      const get = model?.methods.getLedState;
      if (!changes || !get) throw new Error('STM32F103 LED model is unavailable');
      track(
        resetBtn.onDidChange(({ value }) => {
          void model?.methods.setResetPressed?.(value >= 0.5);
        }),
      );
      const show = (mask) => {
        if (typeof mask !== 'number') throw new Error('Expected a numeric LED mask');
        led1.set(mask & 1 ? 1 : 0);
        led2.set(mask & 2 ? 1 : 0);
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
