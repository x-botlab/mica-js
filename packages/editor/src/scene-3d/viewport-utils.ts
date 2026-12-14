import type {
  Scene3DConnection,
  Scene3DContactEndpoint,
  Scene3DPoint3,
} from '@mica-js/document/scene-3d';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';

// OrbitControls scales both pan and dolly by the distance to its target. Move the
// pivot ahead along the same sight line before that distance collapses.
export function maintainOrbitDistance(orbit: OrbitControls) {
  const distance = orbit.getDistance();
  const minimumMm = 15;
  if (distance > 0 && distance < minimumMm) {
    orbit.target.lerp(orbit.object.position, 1 - minimumMm / distance);
  }
}

export function sameContact(
  a: Scene3DContactEndpoint | undefined,
  b: Scene3DContactEndpoint | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.instance === b.instance && a.connector === b.connector && a.contact === b.contact;
}

export function sameConnections(
  a: readonly Scene3DConnection[] | undefined,
  b: readonly Scene3DConnection[] | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.id !== y.id ||
      x.color !== y.color ||
      !sameContact(x.from, y.from) ||
      !sameContact(x.to, y.to)
    ) {
      return false;
    }
    const wx = x.waypoints ?? [];
    const wy = y.waypoints ?? [];
    if (wx.length !== wy.length) return false;
    for (let j = 0; j < wx.length; j += 1) {
      const px = wx[j]!.positionMm;
      const py = wy[j]!.positionMm;
      if (px[0] !== py[0] || px[1] !== py[1] || px[2] !== py[2]) return false;
    }
  }
  return true;
}

/**
 * Visible world height of an orthographic view that matches a perspective camera at `distance`
 * from its focus: the height of the perspective frustum slice through the focus point.
 */
export function orthoHeightFromPerspective(distance: number, fovDeg: number): number {
  return 2 * distance * Math.tan((fovDeg * Math.PI) / 360);
}

/** Inverse of {@link orthoHeightFromPerspective}: the focus distance showing `height` of world. */
export function perspectiveDistanceFromOrthoHeight(height: number, fovDeg: number): number {
  return height / (2 * Math.tan((fovDeg * Math.PI) / 360));
}

export interface OrthoFrustum {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

/** Centered orthographic frustum showing `height` world units vertically at `aspect` (w / h). */
export function orthoFrustum(height: number, aspect: number): OrthoFrustum {
  const halfHeight = height / 2;
  const halfWidth = halfHeight * (Number.isFinite(aspect) && aspect > 0 ? aspect : 1);
  return { left: -halfWidth, right: halfWidth, top: halfHeight, bottom: -halfHeight };
}

/** World height currently visible through an orthographic camera, accounting for its zoom. */
export function orthoVisibleHeight(camera: {
  readonly top: number;
  readonly bottom: number;
  readonly zoom: number;
}): number {
  return (camera.top - camera.bottom) / camera.zoom;
}

/** Snaps a path cursor point to 45-degree XZ increments around the previous draft point. */
export function snapPathCursorPoint(
  draftPoints: readonly Scene3DPoint3[],
  rawPt: Scene3DPoint3,
  shiftKey: boolean,
): Scene3DPoint3 {
  if (!shiftKey || draftPoints.length === 0) return rawPt;
  const prev = draftPoints[draftPoints.length - 1]!;
  const dx = rawPt[0] - prev[0];
  const dz = rawPt[2] - prev[2];
  const dist = Math.hypot(dx, dz);
  if (dist < 1) return rawPt;
  const angle = Math.round(Math.atan2(dz, dx) / (Math.PI / 4)) * (Math.PI / 4);
  return [prev[0] + Math.cos(angle) * dist, rawPt[1], prev[2] + Math.sin(angle) * dist];
}

export interface ScreenRect {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export function rectsIntersect(a: ScreenRect, b: ScreenRect): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

/** Resolves marquee drag selection against projected instance rects, supporting additive Shift mode. */
export function selectMarqueeInstances(
  items: readonly { readonly id: string; readonly bounds?: ScreenRect | undefined }[],
  rect: ScreenRect,
  existingSelection: readonly string[] = [],
  additive = false,
): string[] {
  const normalized: ScreenRect = {
    minX: Math.min(rect.minX, rect.maxX),
    minY: Math.min(rect.minY, rect.maxY),
    maxX: Math.max(rect.minX, rect.maxX),
    maxY: Math.max(rect.minY, rect.maxY),
  };
  const hits: string[] = [];
  for (const item of items) {
    if (item.bounds !== undefined && rectsIntersect(item.bounds, normalized)) {
      hits.push(item.id);
    }
  }
  if (!additive) return hits;
  const merged = new Set(existingSelection);
  for (const id of hits) merged.add(id);
  return [...merged];
}

/** Checks whether the cursor point is close enough to close a >= 3-point open draft loop. */
export function isClosingPathSnap(
  draftPoints: readonly Scene3DPoint3[],
  pt: Scene3DPoint3,
): boolean {
  if (draftPoints.length < 3) return false;
  const first = draftPoints[0]!;
  return Math.hypot(pt[0] - first[0], pt[2] - first[2]) < 18;
}

/**
 * Computes the signed 1:1 polar-angle rotation delta (radians around +Y)
 * in the horizontal XZ plane around `(centerX, centerZ)` from start to current.
 */
export function topViewRotationDeltaRad(
  centerX: number,
  centerZ: number,
  startX: number,
  startZ: number,
  currentX: number,
  currentZ: number,
): number | undefined {
  const sx = startX - centerX;
  const sz = startZ - centerZ;
  const cx = currentX - centerX;
  const cz = currentZ - centerZ;
  if (Math.hypot(sx, sz) < 1e-3 || Math.hypot(cx, cz) < 1e-3) return undefined;
  return Math.atan2(-cz, cx) - Math.atan2(-sz, sx);
}
