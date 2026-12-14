const IDENTITY = [0, 0, 0, 1];
const TOP_NORMAL_QUAT = [-Math.SQRT1_2, 0, 0, Math.SQRT1_2];
const BACK_NORMAL_QUAT = [0, 1, 0, 0];

function boxMeshData(hx, hy, hz, cx = 0, cy = 0, cz = 0) {
  return {
    verticesMm: [
      [cx - hx, cy - hy, cz - hz],
      [cx + hx, cy - hy, cz - hz],
      [cx + hx, cy - hy, cz + hz],
      [cx - hx, cy - hy, cz + hz],
      [cx - hx, cy + hy, cz - hz],
      [cx + hx, cy + hy, cz - hz],
      [cx + hx, cy + hy, cz + hz],
      [cx - hx, cy + hy, cz + hz],
    ],
    triangles: [
      0, 1, 2, 0, 2, 3, 4, 7, 6, 4, 6, 5, 0, 4, 5, 0, 5, 1, 1, 5, 6, 1, 6, 2, 2, 6, 7, 2, 7, 3, 3,
      7, 4, 3, 4, 0,
    ],
  };
}

function cylinderMeshData(r, h, segments = 20) {
  const verticesMm = [];
  const triangles = [];
  verticesMm.push([0, h, 0], [0, -h, 0]);
  for (let i = 0; i < segments; i += 1) {
    const a = (i * 2 * Math.PI) / segments;
    const x = r * Math.cos(a);
    const z = r * Math.sin(a);
    verticesMm.push([x, h, z], [x, -h, z]);
  }
  for (let i = 0; i < segments; i += 1) {
    const next = (i + 1) % segments;
    const t0 = 2 + i * 2;
    const b0 = t0 + 1;
    const t1 = 2 + next * 2;
    const b1 = t1 + 1;
    triangles.push(0, t1, t0);
    triangles.push(1, b0, b1);
    triangles.push(t0, t1, b1, t0, b1, b0);
  }
  return { verticesMm, triangles };
}

function renderOledTexture(gain, grip, pulse) {
  const width = 64;
  const height = 28;
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4 + 0] = 10;
    data[i * 4 + 1] = 18;
    data[i * 4 + 2] = 28;
    data[i * 4 + 3] = 255;
  }
  const fillRect = (x0, y0, x1, y1, r, g, b) => {
    for (let y = Math.max(0, y0); y < Math.min(height, y1); y += 1) {
      for (let x = Math.max(0, x0); x < Math.min(width, x1); x += 1) {
        const idx = (y * width + x) * 4;
        data[idx] = r;
        data[idx + 1] = g;
        data[idx + 2] = b;
      }
    }
  };
  // Border
  fillRect(1, 1, width - 1, 2, 56, 189, 248);
  fillRect(1, height - 2, width - 1, height - 1, 56, 189, 248);
  // Top gain bar
  const barW = Math.round(gain * 54);
  fillRect(4, 6, 58, 12, 30, 41, 59);
  fillRect(4, 6, 4 + barW, 12, 56, 189, 248);
  // Bottom badges: grip & pulse
  fillRect(4, 16, 30, 23, grip ? 245 : 30, grip ? 158 : 41, grip ? 11 : 59);
  fillRect(34, 16, 58, 23, pulse ? 34 : 30, pulse ? 211 : 41, pulse ? 238 : 59);
  return { width, height, format: 'rgba', data };
}

/** @param {import('@mica-js/sdk/view3d').View3DContext} ctx */
export function create(ctx) {
  ctx.addBody({
    id: 'console',
    kind: 'fixed',
    pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
  });
  ctx.addCollider({
    id: 'housing-box',
    body: 'console',
    pose: { positionMm: [0, 14, 0], orientation: IDENTITY },
    shape: { type: 'box', halfExtentsMm: [70, 14, 42] },
    material: { densityKgM3: 1400 },
  });

  ctx.addMesh({
    id: 'housing',
    body: 'console',
    color: '#252b36',
    ...boxMeshData(70, 14, 42, 0, 14, 0),
  });
  ctx.addMesh({
    id: 'faceplate',
    body: 'console',
    color: '#1b2029',
    ...boxMeshData(66, 0.8, 38, 0, 28.4, 0),
  });

  // Top OLED display screen
  const screenHandle = ctx.addScreen({
    id: 'oled',
    label: 'OLED 状态屏',
    body: 'console',
    pose: { positionMm: [0, 29.4, -17], orientation: TOP_NORMAL_QUAT },
    sizeMm: [116, 26],
    width: 64,
    height: 28,
    filter: 'nearest',
    brightness: 1,
    initialFrame: renderOledTexture(0.5, false, false),
  });

  // Knob body + pointer notch
  const knobGeo = cylinderMeshData(14, 6);
  ctx.addMesh({
    id: 'gain-knob-mesh',
    body: 'console',
    pose: { positionMm: [-36, 35, 16], orientation: IDENTITY },
    color: '#94a3b8',
    ...knobGeo,
  });
  const knobCtrl = ctx.addControl({
    kind: 'knob',
    id: 'gain',
    label: '速度倍率',
    body: 'console',
    node: 'gain-knob-mesh',
    pose: { positionMm: [-36, 35, 16], orientation: IDENTITY },
    radiusMm: 18,
    steps: 11,
    defaultValue: 0.5,
    formatValue: (v) => `${Math.round(v * 100)}% (${(v * 3.3).toFixed(2)} V)`,
  });

  ctx.addMesh({
    id: 'grip-toggle-mesh',
    body: 'console',
    pose: { positionMm: [10, 33, 16], orientation: IDENTITY },
    color: '#f59e0b',
    ...boxMeshData(15, 4.5, 12),
  });
  const gripCtrl = ctx.addControl({
    kind: 'toggle',
    id: 'grip',
    label: '磁吸抓手',
    body: 'console',
    node: 'grip-toggle-mesh',
    pose: { positionMm: [10, 33, 16], orientation: IDENTITY },
    travelMm: [0, -3, 0],
    radiusMm: 18,
    defaultValue: 0,
    formatValue: (v) => (v >= 0.5 ? '吸合 (3.30 V)' : '释放 (0.00 V)'),
  });

  ctx.addMesh({
    id: 'pulse-btn-mesh',
    body: 'console',
    pose: { positionMm: [46, 33, 16], orientation: IDENTITY },
    color: '#06b6d4',
    ...cylinderMeshData(10, 4.5),
  });
  const pulseCtrl = ctx.addControl({
    kind: 'button',
    id: 'pulse',
    label: '测试脉冲',
    body: 'console',
    node: 'pulse-btn-mesh',
    pose: { positionMm: [46, 33, 16], orientation: IDENTITY },
    travelMm: [0, -2.5, 0],
    radiusMm: 15,
    formatValue: (v) => (v >= 0.5 ? '触发中' : '就绪'),
  });

  const ledPwr = ctx.addLed({
    id: 'led-pwr',
    body: 'console',
    pose: { positionMm: [-56, 29.8, 16], orientation: IDENTITY },
    color: '#22c55e',
    radiusMm: 4,
    initialIntensity: 1,
  });
  const ledGrip = ctx.addLed({
    id: 'led-grip',
    body: 'console',
    pose: { positionMm: [10, 29.8, 29], orientation: IDENTITY },
    color: '#f59e0b',
    radiusMm: 4.5,
    initialIntensity: 0,
  });
  const ledPulse = ctx.addLed({
    id: 'led-pulse',
    body: 'console',
    pose: { positionMm: [46, 29.8, 29], orientation: IDENTITY },
    color: '#22d3ee',
    radiusMm: 4,
    initialIntensity: 0,
  });

  ctx.addPinReference({ pinId: 'REF_3V3', voltage: 3.3 });
  ctx.addPinReference({ pinId: 'REF_0V', voltage: 0 });

  ctx.addConnector({
    id: 'io',
    kind: 'pin-header',
    body: 'console',
    pose: { positionMm: [-12, 14, -43], orientation: BACK_NORMAL_QUAT },
  });
  ctx.addContact({ id: 'GRIP_CTRL', connector: 'io', pinId: 'GRIP_CTRL', positionMm: [0, 0, 0] });
  ctx.addContact({ id: 'GAIN_OUT', connector: 'io', pinId: 'GAIN_OUT', positionMm: [12, 0, 0] });
  ctx.addContact({ id: 'GND', connector: 'io', pinId: 'GND', positionMm: [24, 0, 0], voltage: 0 });

  const refreshVisuals = (state) => {
    ledPwr.set(1);
    ledGrip.set(state.grip ? 1.2 : 0);
    ledPulse.set(state.pulse ? 1.2 : 0);
    screenHandle.present(renderOledTexture(state.gain, state.grip, state.pulse));
  };

  return {
    async initialize({ model, track }) {
      const m = model;
      track(
        knobCtrl.onDidChange(({ value }) => {
          void m?.methods.setKnob(value);
          refreshVisuals({
            gain: value,
            grip: gripCtrl.value >= 0.5,
            pulse: pulseCtrl.value >= 0.5,
          });
        }),
      );
      track(
        gripCtrl.onDidChange(({ value }) => {
          const on = value >= 0.5;
          void m?.methods.setGrip(on);
          refreshVisuals({
            gain: knobCtrl.value,
            grip: on,
            pulse: pulseCtrl.value >= 0.5,
          });
        }),
      );
      track(
        pulseCtrl.onDidChange(({ value }) => {
          const on = value >= 0.5;
          void m?.methods.triggerPulse(on);
          refreshVisuals({
            gain: knobCtrl.value,
            grip: gripCtrl.value >= 0.5,
            pulse: on,
          });
        }),
      );
      if (m?.events.onDidState !== undefined) {
        track(
          m.events.onDidState(({ value }) => {
            if (value !== null && typeof value === 'object') {
              refreshVisuals(value);
            }
          }),
        );
      }
      if (m?.methods.getState !== undefined) {
        const s = await m.methods.getState(null);
        if (s !== null && typeof s === 'object') refreshVisuals(s);
      }
    },
  };
}
