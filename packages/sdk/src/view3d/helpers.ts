import type { Scene3DPose } from '@mica-js/document/scene-3d';
import type { View3DContext, View3DPoint } from './types.js';

export const IDENTITY_QUAT: Scene3DPose['orientation'] = Object.freeze([0, 0, 0, 1] as const);

export const IDENTITY_POSE: Scene3DPose = Object.freeze({
  positionMm: Object.freeze([0, 0, 0] as const),
  orientation: IDENTITY_QUAT,
});

export interface View3DGeometryData {
  readonly verticesMm: readonly View3DPoint[];
  readonly triangles: readonly number[];
}

export interface View3DCylinderMeshOptions {
  readonly axis?: 'x' | 'y' | 'z';
  readonly segments?: number;
  readonly centerMm?: View3DPoint;
}

export interface View3DSphereMeshOptions {
  readonly widthSegments?: number;
  readonly heightSegments?: number;
  readonly centerMm?: View3DPoint;
}

export interface View3DPinHeaderPin {
  readonly id: string;
  readonly pinId?: string;
  readonly voltage?: number;
}

export interface View3DPinHeaderOptions {
  readonly id: string;
  readonly kind?: string;
  readonly body?: string;
  readonly pose?: Scene3DPose;
  readonly pitchMm?: number;
  readonly axis?: 'x' | 'y' | 'z';
  readonly pins: readonly (readonly [contactId: string, pinId?: string] | View3DPinHeaderPin)[];
}

function normalizeQuat(x: number, y: number, z: number, w: number): Scene3DPose['orientation'] {
  const norm = Math.hypot(x, y, z, w);
  if (norm === 0 || !Number.isFinite(norm)) return IDENTITY_QUAT;
  return [x / norm, y / norm, z / norm, w / norm];
}

function offsetCenter(
  [x, y, z]: readonly [number, number, number],
  center: View3DPoint | undefined,
): View3DPoint {
  if (center === undefined) return [x, y, z];
  return [center[0] + x, center[1] + y, center[2] + z];
}

/** Builds a unit quaternion `[x, y, z, w]` rotating `angleDeg` around `axis`. */
export function quatFromAxisAngle(axis: View3DPoint, angleDeg: number): Scene3DPose['orientation'] {
  const [ax, ay, az] = axis;
  const len = Math.hypot(ax, ay, az);
  if (len === 0 || !Number.isFinite(len) || !Number.isFinite(angleDeg) || angleDeg === 0) {
    return IDENTITY_QUAT;
  }
  const half = (angleDeg * Math.PI) / 360;
  const s = Math.sin(half) / len;
  return normalizeQuat(ax * s, ay * s, az * s, Math.cos(half));
}

/** Builds a unit quaternion `[x, y, z, w]` from intrinsic XYZ Euler angles in degrees. */
export function quatFromEulerDeg(
  rxDeg: number,
  ryDeg: number,
  rzDeg: number,
): Scene3DPose['orientation'] {
  if (!Number.isFinite(rxDeg) || !Number.isFinite(ryDeg) || !Number.isFinite(rzDeg)) {
    return IDENTITY_QUAT;
  }
  const degToHalfRad = Math.PI / 360;
  const cx = Math.cos(rxDeg * degToHalfRad);
  const sx = Math.sin(rxDeg * degToHalfRad);
  const cy = Math.cos(ryDeg * degToHalfRad);
  const sy = Math.sin(ryDeg * degToHalfRad);
  const cz = Math.cos(rzDeg * degToHalfRad);
  const sz = Math.sin(rzDeg * degToHalfRad);

  const x = sx * cy * cz + cx * sy * sz;
  const y = cx * sy * cz - sx * cy * sz;
  const z = cx * cy * sz + sx * sy * cz;
  const w = cx * cy * cz - sx * sy * sz;
  return normalizeQuat(x, y, z, w);
}

/** Creates an outward-facing box mesh (`verticesMm` + `triangles`) around `centerMm`. */
export function createBoxMesh(
  halfExtentsMm: readonly [number, number, number],
  centerMm: View3DPoint = [0, 0, 0],
): View3DGeometryData {
  const [hx, hy, hz] = halfExtentsMm;
  if (
    !Number.isFinite(hx) ||
    !Number.isFinite(hy) ||
    !Number.isFinite(hz) ||
    hx <= 0 ||
    hy <= 0 ||
    hz <= 0
  ) {
    throw new Error('createBoxMesh halfExtentsMm must be positive finite numbers');
  }
  const [cx, cy, cz] = centerMm;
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

/** Creates an outward-facing cylinder mesh along `'x'`, `'y'` (default), or `'z'`. */
export function createCylinderMesh(
  radiusMm: number,
  halfLengthMm: number,
  options: View3DCylinderMeshOptions = {},
): View3DGeometryData {
  if (
    !Number.isFinite(radiusMm) ||
    !Number.isFinite(halfLengthMm) ||
    radiusMm <= 0 ||
    halfLengthMm <= 0
  ) {
    throw new Error('createCylinderMesh radiusMm and halfLengthMm must be positive finite numbers');
  }
  const axis = options.axis ?? 'y';
  const segments = Math.max(3, Math.round(options.segments ?? 20));
  const mapPoint = (vx: number, vy: number, vz: number): View3DPoint => {
    const rotated: readonly [number, number, number] =
      axis === 'x' ? [vy, vz, vx] : axis === 'z' ? [vz, vx, vy] : [vx, vy, vz];
    return offsetCenter(rotated, options.centerMm);
  };

  const verticesMm: View3DPoint[] = [mapPoint(0, halfLengthMm, 0), mapPoint(0, -halfLengthMm, 0)];
  const triangles: number[] = [];

  for (let i = 0; i < segments; i += 1) {
    const angle = (i * 2 * Math.PI) / segments;
    const x = radiusMm * Math.cos(angle);
    const z = radiusMm * Math.sin(angle);
    verticesMm.push(mapPoint(x, halfLengthMm, z), mapPoint(x, -halfLengthMm, z));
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

/** Creates an outward-facing UV sphere mesh centered at `centerMm`. */
export function createSphereMesh(
  radiusMm: number,
  options: View3DSphereMeshOptions = {},
): View3DGeometryData {
  if (!Number.isFinite(radiusMm) || radiusMm <= 0) {
    throw new Error('createSphereMesh radiusMm must be a positive finite number');
  }
  const widthSegments = Math.max(3, Math.round(options.widthSegments ?? 16));
  const heightSegments = Math.max(2, Math.round(options.heightSegments ?? 12));
  const center = options.centerMm;

  const verticesMm: View3DPoint[] = [offsetCenter([0, radiusMm, 0], center)];
  for (let iy = 1; iy < heightSegments; iy += 1) {
    const phi = (iy * Math.PI) / heightSegments;
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);
    for (let ix = 0; ix < widthSegments; ix += 1) {
      const theta = (ix * 2 * Math.PI) / widthSegments;
      verticesMm.push(
        offsetCenter(
          [
            radiusMm * sinPhi * Math.cos(theta),
            radiusMm * cosPhi,
            radiusMm * sinPhi * Math.sin(theta),
          ],
          center,
        ),
      );
    }
  }
  const southPoleIndex = verticesMm.length;
  verticesMm.push(offsetCenter([0, -radiusMm, 0], center));

  const triangles: number[] = [];
  const ringIndex = (ring: number, seg: number) => 1 + ring * widthSegments + (seg % widthSegments);

  for (let ix = 0; ix < widthSegments; ix += 1) {
    const c = ringIndex(0, ix);
    const d = ringIndex(0, ix + 1);
    triangles.push(0, d, c);
  }

  for (let iy = 0; iy < heightSegments - 2; iy += 1) {
    for (let ix = 0; ix < widthSegments; ix += 1) {
      const a = ringIndex(iy, ix);
      const b = ringIndex(iy, ix + 1);
      const c = ringIndex(iy + 1, ix);
      const d = ringIndex(iy + 1, ix + 1);
      triangles.push(a, b, d, a, d, c);
    }
  }

  const lastRing = heightSegments - 2;
  if (lastRing >= 0) {
    for (let ix = 0; ix < widthSegments; ix += 1) {
      const a = ringIndex(lastRing, ix);
      const b = ringIndex(lastRing, ix + 1);
      triangles.push(a, b, southPoleIndex);
    }
  }

  return { verticesMm, triangles };
}

/** Registers a connector plus uniformly spaced pin contacts along `axis` (default 2.54 mm along `+X`). */
export function addPinHeader(
  ctx: Pick<View3DContext, 'addConnector' | 'addContact'>,
  options: View3DPinHeaderOptions,
): void {
  const pitchMm = options.pitchMm ?? 2.54;
  if (!Number.isFinite(pitchMm) || pitchMm <= 0) {
    throw new Error(`Pin header ${options.id} pitchMm must be positive`);
  }
  const axis = options.axis ?? 'x';
  ctx.addConnector({
    id: options.id,
    kind: options.kind ?? 'pin-header',
    ...(options.body === undefined ? {} : { body: options.body }),
    pose: options.pose ?? IDENTITY_POSE,
  });
  for (const [index, entry] of options.pins.entries()) {
    const offset = index * pitchMm;
    const positionMm: View3DPoint =
      axis === 'y' ? [0, offset, 0] : axis === 'z' ? [0, 0, offset] : [offset, 0, 0];
    if (Array.isArray(entry)) {
      const [id, pinId] = entry as readonly [string, string?];
      ctx.addContact({
        id,
        connector: options.id,
        ...(options.body === undefined ? {} : { body: options.body }),
        positionMm,
        ...(pinId === undefined ? {} : { pinId }),
      });
    } else {
      const pin = entry as View3DPinHeaderPin;
      ctx.addContact({
        id: pin.id,
        connector: options.id,
        ...(options.body === undefined ? {} : { body: options.body }),
        positionMm,
        ...(pin.pinId === undefined ? {} : { pinId: pin.pinId }),
        ...(pin.voltage === undefined ? {} : { voltage: pin.voltage }),
      });
    }
  }
}
