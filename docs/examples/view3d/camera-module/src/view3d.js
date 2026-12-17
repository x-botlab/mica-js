const IDENTITY = [0, 0, 0, 1];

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

function barrelMeshZ(radius, halfLen, cx = 0, cy = 0, cz = 0, segments = 20) {
  const verticesMm = [];
  const triangles = [];
  verticesMm.push([cx, cy, cz - halfLen], [cx, cy, cz + halfLen]);
  for (let i = 0; i < segments; i += 1) {
    const a = (i * 2 * Math.PI) / segments;
    const x = cx + radius * Math.cos(a);
    const y = cy + radius * Math.sin(a);
    verticesMm.push([x, y, cz - halfLen], [x, y, cz + halfLen]);
  }
  for (let i = 0; i < segments; i += 1) {
    const next = (i + 1) % segments;
    const a0 = 2 + i * 2;
    const a1 = a0 + 1;
    const b0 = 2 + next * 2;
    const b1 = b0 + 1;
    triangles.push(0, b0, a0);
    triangles.push(1, a1, b1);
    triangles.push(a0, b0, b1, a0, b1, a1);
  }
  return { verticesMm, triangles };
}

function numProp(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function isFisheyeMonotonic(fovDeg, k1, k2) {
  const alpha = (fovDeg * Math.PI) / 360;
  for (let i = 1; i <= 64; i += 1) {
    const t = (alpha * i) / 64;
    const t2 = t * t;
    const deriv = 1 + t2 * (3 * k1 + t2 * 5 * k2);
    if (!Number.isFinite(deriv) || deriv <= 1e-5) return false;
  }
  const a2 = alpha * alpha;
  return alpha * (1 + a2 * (k1 + a2 * k2)) > 1e-5;
}

/** @param {import('@mica-js/sdk/view3d').View3DContext} ctx */
export function create(ctx) {
  const props = ctx.props ?? {};
  const preset = typeof props.lensPreset === 'string' ? props.lensPreset : '140-fisheye';
  const format =
    props.format === 'gray' || props.format === 'depth' || props.format === 'rgb'
      ? props.format
      : 'rgb';
  const circularMask = Boolean(props.circularMask);
  const vignette = Math.max(0, Math.min(1, numProp(props.vignette, 0.25)));
  const noiseStd = Math.max(0, Math.min(30, numProp(props.noiseStd, 0)));

  let fovDeg;
  let lens;

  if (preset === '170-fisheye') {
    fovDeg = 170;
    lens = { model: 'fisheye', fovAxis: 'diagonal', k1: -0.05, k2: 0.01 };
  } else if (preset === '120-wide') {
    fovDeg = 95;
    lens = { model: 'brown-conrady', fovAxis: 'diagonal', k1: -0.28, k2: 0.09, k3: -0.01 };
  } else if (preset === '90-pinhole') {
    fovDeg = 90;
    lens = { model: 'pinhole', fovAxis: 'diagonal' };
  } else if (preset === 'custom') {
    const model =
      props.lensModel === 'brown-conrady' ||
      props.lensModel === 'pinhole' ||
      props.lensModel === 'fisheye'
        ? props.lensModel
        : 'fisheye';
    const fovAxis =
      props.fovAxis === 'vertical' || props.fovAxis === 'horizontal' || props.fovAxis === 'diagonal'
        ? props.fovAxis
        : 'diagonal';
    const rawFov = numProp(props.fovDeg, 140);
    fovDeg =
      model === 'fisheye' ? Math.max(6, Math.min(219, rawFov)) : Math.max(6, Math.min(159, rawFov));
    let k1 = numProp(props.k1, -0.04);
    let k2 = numProp(props.k2, 0.008);
    const p1 = numProp(props.p1, 0);
    const p2 = numProp(props.p2, 0);
    if (model === 'fisheye' && !isFisheyeMonotonic(fovDeg, k1, k2)) {
      k1 = -0.04;
      k2 = 0.008;
    }
    lens =
      model === 'fisheye'
        ? { model, fovAxis, k1, k2 }
        : model === 'brown-conrady'
          ? { model, fovAxis, k1, k2, p1, p2 }
          : { model, fovAxis };
  } else {
    fovDeg = 140;
    lens = { model: 'fisheye', fovAxis: 'diagonal', k1: -0.04, k2: 0.008 };
  }

  ctx.addBody({
    id: 'housing',
    kind: 'fixed',
    pose: { positionMm: [0, 0, 0], orientation: IDENTITY },
  });
  ctx.addCollider({
    id: 'pcb-box',
    body: 'housing',
    pose: { positionMm: [0, 14, 0], orientation: IDENTITY },
    shape: { type: 'box', halfExtentsMm: [16, 14, 4] },
  });
  // Dark blue PCB
  ctx.addMesh({
    id: 'pcb-mesh',
    body: 'housing',
    color: '#1e3a8a',
    ...boxMeshData(16, 14, 3, 0, 14, 0),
  });
  // Black lens barrel pointing along +Z
  ctx.addMesh({
    id: 'lens-barrel',
    body: 'housing',
    color: '#18181b',
    ...barrelMeshZ(8, 5, 0, 14, 8),
  });
  // Metallic lens front ring
  ctx.addMesh({
    id: 'lens-ring',
    body: 'housing',
    color: '#64748b',
    ...barrelMeshZ(8.6, 1.2, 0, 14, 13),
  });

  ctx.addContact({ id: 'ground-pad', body: 'housing', pinId: 'GND', positionMm: [0, 0, -3] });
  ctx.addCamera({
    id: 'sensor',
    body: 'housing',
    pose: { positionMm: [0, 14, 14.5], orientation: IDENTITY },
    width: 188,
    height: 120,
    fovDeg,
    nearMm: 10,
    farMm: 3000,
    format,
    lens: {
      ...lens,
      circularMask,
      vignette,
      noiseStd,
    },
  });

  return {};
}
