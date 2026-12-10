import {
  BoxGeometry,
  BufferGeometry,
  CatmullRomCurve3,
  DoubleSide,
  Float32BufferAttribute,
  Group,
  Material,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Plane,
  Raycaster,
  RingGeometry,
  SphereGeometry,
  TubeGeometry,
  Vector3,
  type Object3D,
} from 'three';
import {
  smoothScene3DPathPoints,
  sampleScene3DPathPoints,
  type Scene3DPath,
  type Scene3DPathKind,
  type Scene3DPoint3,
} from '@mica-js/document/scene-3d';
import type { RenderScene } from './render-scene';

const WORLD_UP = new Vector3(0, 1, 0);
const DOWN_DIR = new Vector3(0, -1, 0);
const DRAPE_HEADROOM_MM = 45;
const DRAPE_STEP_MM = 20;
const _floorPlane = new Plane();
const _planeHit = new Vector3();
const _rayOrigin = new Vector3();
const _downRay = new Raycaster();

export interface ScenePathDraftPreview {
  readonly kind: Scene3DPathKind;
  readonly points: readonly Scene3DPoint3[];
  readonly cursorPoint?: Scene3DPoint3;
  readonly closingSnap: boolean;
  readonly smooth: boolean;
}

function isStaticPathSurfaceInstance(scene: RenderScene, instanceId: string): boolean {
  const leaf = scene.placements.get(instanceId);
  if (leaf === undefined) return false;
  if (leaf.bodies.length > 0 && !leaf.bodies.some((body) => body.kind === 'fixed')) {
    return false;
  }
  const visited = new Set<string>([instanceId]);
  let mount = leaf.mount;
  while (mount !== undefined) {
    const parentId = mount.parent.instance;
    if (visited.has(parentId)) return false;
    visited.add(parentId);
    const parentPlacement = scene.placements.get(parentId);
    if (parentPlacement === undefined) return false;
    if (mount.parent.body !== undefined) {
      const targetBody = parentPlacement.bodies.find((b) => b.id === mount!.parent.body);
      if (targetBody?.kind === 'dynamic') return false;
    } else if (
      parentPlacement.bodies.length > 0 &&
      !parentPlacement.bodies.some((b) => b.kind === 'fixed')
    ) {
      return false;
    }
    mount = parentPlacement.mount;
  }
  return true;
}

/** Collects visible static (fixed-body) meshes across the scene for surface draping and picking. */
export function collectStaticSurfaceMeshes(scene: RenderScene | undefined): Mesh[] {
  if (scene === undefined) return [];
  scene.root.updateWorldMatrix(true, true);
  const otherRoots = new Set<Object3D>();
  for (const id of scene.placements.keys()) {
    const root = scene.instance(id);
    if (root !== undefined) otherRoots.add(root);
  }
  const meshes: Mesh[] = [];
  for (const id of scene.placements.keys()) {
    if (!isStaticPathSurfaceInstance(scene, id)) continue;
    const root = scene.instance(id);
    if (root === undefined || !root.visible) continue;
    const visit = (object: Object3D): void => {
      if (!object.visible) return;
      if (object !== root && otherRoots.has(object)) return;
      if (object.userData.isControlHitArea === true || object.userData.isLedHalo === true) return;
      if (scene.pickBody(object, { dynamicOnly: true }) !== undefined) return;
      if (object instanceof Mesh && object.geometry !== undefined) {
        meshes.push(object);
      }
      for (const child of object.children) visit(child);
    };
    visit(root);
  }
  return meshes;
}

/** Raycasts against static scene geometry first, falling back to the horizontal ground plane. */
export function pickPathSurfacePoint(
  raycaster: Raycaster,
  scene: RenderScene | undefined,
  floorY: number,
): Scene3DPoint3 | undefined {
  const meshes = collectStaticSurfaceMeshes(scene);
  if (meshes.length > 0) {
    const hits = raycaster.intersectObjects(meshes, false);
    const first = hits[0];
    if (first !== undefined) {
      return [first.point.x, first.point.y, first.point.z];
    }
  }
  _floorPlane.set(WORLD_UP, -floorY);
  const hit = raycaster.ray.intersectPlane(_floorPlane, _planeHit);
  return hit === null ? undefined : [hit.x, floorY, hit.z];
}

function subdivideLinearPoints(
  pointsMm: readonly Scene3DPoint3[],
  closed: boolean,
  stepMm: number,
): readonly Scene3DPoint3[] {
  const n = pointsMm.length;
  if (n < 2) return pointsMm;
  const step = Math.max(2, stepMm);
  const segCount = closed ? n : n - 1;
  const out: Scene3DPoint3[] = [];
  for (let i = 0; i < segCount; i += 1) {
    const a = pointsMm[i]!;
    const b = pointsMm[(i + 1) % n]!;
    const dist = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const steps = Math.max(1, Math.min(48, Math.ceil(dist / step)));
    if (i === 0) out.push(a);
    for (let s = 1; s <= steps; s += 1) {
      if (closed && i === segCount - 1 && s === steps) break;
      const t = s / steps;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]);
    }
  }
  return out;
}

/**
 * Computes pre-draped 3D polyline samples (`sampledPointsMm`) across static ramps/platforms and
 * ground, staying near each segment's elevation so under-bridge paths remain below upper decks.
 */
export function conformPathToSurfaces(
  path: Scene3DPath,
  scene: RenderScene | undefined,
  floorY: number,
  prebuiltMeshes?: readonly Mesh[],
): Scene3DPath {
  const smooth = path.smooth ?? path.kind !== 'wall';
  if (path.kind === 'wall' && !smooth) {
    if (path.sampledPointsMm === undefined) return path;
    const clean = { ...path };
    delete (clean as { sampledPointsMm?: unknown }).sampledPointsMm;
    return clean;
  }
  const basePts = smooth
    ? smoothScene3DPathPoints(path.pointsMm, Boolean(path.closed), DRAPE_STEP_MM)
    : subdivideLinearPoints(path.pointsMm, Boolean(path.closed), DRAPE_STEP_MM);
  const meshes = prebuiltMeshes ?? collectStaticSurfaceMeshes(scene);
  const liftMm = path.kind === 'tape' ? 0.6 : path.kind === 'magnetic' ? 1.5 : 0;

  if (meshes.length === 0) {
    return {
      ...path,
      sampledPointsMm: basePts.map(([px, , pz]) => [px, floorY + liftMm, pz] as const),
    };
  }

  _downRay.near = 0;
  _downRay.far = 4000;
  const draped: Scene3DPoint3[] = [];
  for (const [px, py, pz] of basePts) {
    const startY = Math.max(py, floorY) + DRAPE_HEADROOM_MM;
    _rayOrigin.set(px, startY, pz);
    _downRay.set(_rayOrigin, DOWN_DIR);
    const hits = _downRay.intersectObjects(meshes as Mesh[], false);
    const hit = hits.find((entry) => entry.point.y >= floorY - 0.1);
    const surfaceY = hit !== undefined ? hit.point.y : floorY;
    draped.push([px, surfaceY + liftMm, pz]);
  }
  return { ...path, sampledPointsMm: draped };
}

/** Finds the segment insertion index `1..points.length` closest to `worldPoint`. */
export function pathInsertionIndex(path: Scene3DPath, worldPoint: Scene3DPoint3): number {
  const pts = path.pointsMm;
  if (pts.length < 2) return pts.length;
  const segCount = path.closed ? pts.length : pts.length - 1;
  let bestIndex = pts.length;
  let bestDistSq = Infinity;
  for (let i = 0; i < segCount; i += 1) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const dz = b[2] - a[2];
    const lenSq = dx * dx + dy * dy + dz * dz;
    const t =
      lenSq > 1e-6
        ? Math.min(
            1,
            Math.max(
              0,
              ((worldPoint[0] - a[0]) * dx +
                (worldPoint[1] - a[1]) * dy +
                (worldPoint[2] - a[2]) * dz) /
                lenSq,
            ),
          )
        : 0;
    const cx = a[0] + t * dx;
    const cy = a[1] + t * dy;
    const cz = a[2] + t * dz;
    const dSq =
      (worldPoint[0] - cx) * (worldPoint[0] - cx) +
      (worldPoint[1] - cy) * (worldPoint[1] - cy) +
      (worldPoint[2] - cz) * (worldPoint[2] - cz);
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestIndex = i + 1;
    }
  }
  return bestIndex;
}

function dedupePolyline(points: readonly Scene3DPoint3[], closed: boolean): Scene3DPoint3[] {
  const clean: Scene3DPoint3[] = [];
  for (const pt of points) {
    const prev = clean.at(-1);
    if (
      prev === undefined ||
      Math.hypot(pt[0] - prev[0], pt[1] - prev[1], pt[2] - prev[2]) >= 0.5
    ) {
      clean.push(pt);
    }
  }
  if (closed && clean.length >= 2) {
    const first = clean[0]!;
    const last = clean[clean.length - 1]!;
    if (Math.hypot(first[0] - last[0], first[1] - last[1], first[2] - last[2]) < 0.5) {
      clean.pop();
    }
  }
  return clean;
}

function buildTubeGeometry(
  points: readonly Scene3DPoint3[],
  radiusMm: number,
  closed: boolean,
): BufferGeometry | undefined {
  const pts = dedupePolyline(points, closed);
  if (pts.length < 2) return undefined;
  const vectors = pts.map(([x, y, z]) => new Vector3(x, y, z));
  if (vectors.length === 2 && !closed) {
    vectors.splice(1, 0, vectors[0]!.clone().lerp(vectors[1]!, 0.5));
  }
  const curve = new CatmullRomCurve3(vectors, closed, 'centripetal');
  const tubularSegments = Math.max(8, Math.min(360, vectors.length * 3));
  return new TubeGeometry(curve, tubularSegments, radiusMm, 6, closed);
}

function buildTapeGeometry(
  points: readonly Scene3DPoint3[],
  widthMm: number,
  closed: boolean,
): BufferGeometry | undefined {
  const pts = dedupePolyline(points, closed);
  const n = pts.length;
  if (n < 2) return undefined;
  const half = Math.max(1, widthMm * 0.5);
  const positions: number[] = [];
  const indices: number[] = [];

  for (let i = 0; i < n; i += 1) {
    const prev = pts[closed ? (i - 1 + n) % n : Math.max(0, i - 1)]!;
    const curr = pts[i]!;
    const next = pts[closed ? (i + 1) % n : Math.min(n - 1, i + 1)]!;
    let tx = 0;
    let tz = 0;
    const d1x = curr[0] - prev[0];
    const d1z = curr[2] - prev[2];
    const l1 = Math.hypot(d1x, d1z);
    if (l1 > 1e-4) {
      tx += d1x / l1;
      tz += d1z / l1;
    }
    const d2x = next[0] - curr[0];
    const d2z = next[2] - curr[2];
    const l2 = Math.hypot(d2x, d2z);
    if (l2 > 1e-4) {
      tx += d2x / l2;
      tz += d2z / l2;
    }
    const tl = Math.hypot(tx, tz);
    let nx = 1;
    let nz = 0;
    if (tl > 1e-4) {
      nx = -tz / tl;
      nz = tx / tl;
    }
    positions.push(curr[0] - nx * half, curr[1], curr[2] - nz * half);
    positions.push(curr[0] + nx * half, curr[1], curr[2] + nz * half);
  }

  const segCount = closed ? n : n - 1;
  for (let i = 0; i < segCount; i += 1) {
    const a = i * 2;
    const b = ((i + 1) % n) * 2;
    indices.push(a, a + 1, b, a + 1, b + 1, b);
  }

  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function disposeGroup(group: Group): void {
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  group.traverse((child) => {
    if (child instanceof Mesh) {
      if (child.geometry !== undefined) geometries.add(child.geometry);
      if (Array.isArray(child.material)) {
        for (const m of child.material) materials.add(m);
      } else if (child.material !== undefined) {
        materials.add(child.material);
      }
    }
  });
  group.clear();
  for (const g of geometries) g.dispose();
  for (const m of materials) m.dispose();
}

export class ScenePathsLayer {
  readonly root = new Group();
  readonly #pathsGroup = new Group();
  readonly #handlesGroup = new Group();
  readonly #draftGroup = new Group();
  #handleMeshes: Mesh[] = [];
  #pathMeshes: Mesh[] = [];

  constructor() {
    this.root.add(this.#pathsGroup, this.#handlesGroup, this.#draftGroup);
  }

  setPaths(
    paths: readonly Scene3DPath[] | undefined,
    selectedPathId: string | undefined,
    running: boolean,
    floorY = 0,
  ): void {
    disposeGroup(this.#pathsGroup);
    disposeGroup(this.#handlesGroup);
    this.#handleMeshes = [];
    this.#pathMeshes = [];
    if (paths === undefined || paths.length === 0) return;

    const handleGeom = !running ? new SphereGeometry(4.5, 14, 10) : undefined;
    const handleMat = !running ? new MeshBasicMaterial({ color: '#38bdf8' }) : undefined;

    for (const path of paths) {
      const selected = path.id === selectedPathId && !running;
      const sampled = sampleScene3DPathPoints(path);
      if (sampled.length < 2) continue;
      const closed = Boolean(path.closed);

      if (path.kind === 'magnetic') {
        const geom = buildTubeGeometry(sampled, selected ? 1.8 : 1.4, closed);
        if (geom !== undefined) {
          const mat = new MeshBasicMaterial({
            color: selected ? '#38bdf8' : (path.color ?? '#d97706'),
            transparent: true,
            opacity: running ? 0.42 : 0.95,
          });
          const mesh = new Mesh(geom, mat);
          mesh.renderOrder = 2;
          mesh.userData = { pathId: path.id };
          this.#pathsGroup.add(mesh);
          this.#pathMeshes.push(mesh);
        }
      } else if (path.kind === 'tape') {
        const geom = buildTapeGeometry(sampled, path.widthMm ?? 20, closed);
        if (geom !== undefined) {
          const mat = new MeshStandardMaterial({
            color: path.color ?? '#18181b',
            roughness: 1,
            metalness: 0,
            envMapIntensity: 0.35,
            side: DoubleSide,
            polygonOffset: true,
            polygonOffsetFactor: -1,
            polygonOffsetUnits: -1,
            ...(selected ? { emissive: '#0284c7', emissiveIntensity: 0.3 } : {}),
          });
          const mesh = new Mesh(geom, mat);
          mesh.renderOrder = 1;
          mesh.userData = { pathId: path.id };
          this.#pathsGroup.add(mesh);
          this.#pathMeshes.push(mesh);
        }
        if (path.magnetic !== undefined) {
          const wirePts = sampled.map(([x, y, z]) => [x, y + 0.9, z] as const);
          const wireGeom = buildTubeGeometry(wirePts, selected ? 1.3 : 0.95, closed);
          if (wireGeom !== undefined) {
            const wireMat = new MeshBasicMaterial({
              color: selected ? '#38bdf8' : '#d97706',
              transparent: true,
              opacity: running ? 0.35 : 0.9,
            });
            const wireMesh = new Mesh(wireGeom, wireMat);
            wireMesh.renderOrder = 2;
            wireMesh.userData = { pathId: path.id };
            this.#pathsGroup.add(wireMesh);
            this.#pathMeshes.push(wireMesh);
          }
        }
      } else {
        const hMm = path.heightMm ?? 100;
        const tMm = path.thicknessMm ?? 12;
        const mat = new MeshStandardMaterial({
          color: path.color ?? '#64748b',
          roughness: 0.78,
          metalness: 0.08,
          ...(selected ? { emissive: '#0284c7', emissiveIntensity: 0.25 } : {}),
        });
        const segCount = closed ? sampled.length : sampled.length - 1;
        for (let i = 0; i < segCount; i += 1) {
          const a = sampled[i]!;
          const b = sampled[(i + 1) % sampled.length]!;
          const dx = b[0] - a[0];
          const dz = b[2] - a[2];
          const len = Math.hypot(dx, dz);
          if (len < 1) continue;
          const minY = Math.min(a[1], b[1]);
          const maxY = Math.max(a[1], b[1]) + hMm;
          const segH = maxY - minY;
          const geom = new BoxGeometry(tMm, segH, len + tMm);
          const mesh = new Mesh(geom, mat);
          mesh.position.set((a[0] + b[0]) * 0.5, (minY + maxY) * 0.5, (a[2] + b[2]) * 0.5);
          mesh.rotation.y = Math.atan2(dx, dz);
          mesh.userData = { pathId: path.id };
          this.#pathsGroup.add(mesh);
          this.#pathMeshes.push(mesh);
        }
      }

      if (selected && handleGeom !== undefined && handleMat !== undefined) {
        const lift = path.kind === 'wall' ? (path.heightMm ?? 100) + 6 : 5;
        path.pointsMm.forEach((pt, index) => {
          const handle = new Mesh(handleGeom, handleMat);
          handle.position.set(pt[0], Math.max(pt[1], floorY) + lift, pt[2]);
          handle.renderOrder = 4;
          handle.userData = { pathId: path.id, handleIndex: index };
          this.#handlesGroup.add(handle);
          this.#handleMeshes.push(handle);
        });
      }
    }
    this.root.updateMatrixWorld(true);
  }

  setDraft(draft: ScenePathDraftPreview | undefined): void {
    disposeGroup(this.#draftGroup);
    if (draft === undefined) return;
    const pts =
      draft.cursorPoint !== undefined && !draft.closingSnap
        ? [...draft.points, draft.cursorPoint]
        : draft.points;

    if (pts.length >= 2) {
      const previewPts = draft.smooth
        ? smoothScene3DPathPoints(pts, draft.closingSnap, DRAPE_STEP_MM)
        : pts;
      if (draft.kind === 'tape') {
        const geom = buildTapeGeometry(
          previewPts.map(([x, y, z]) => [x, y + 0.6, z] as const),
          20,
          draft.closingSnap,
        );
        if (geom !== undefined) {
          this.#draftGroup.add(
            new Mesh(
              geom,
              new MeshBasicMaterial({
                color: '#18181b',
                transparent: true,
                opacity: 0.72,
                side: DoubleSide,
              }),
            ),
          );
        }
      } else if (draft.kind === 'magnetic') {
        const geom = buildTubeGeometry(
          previewPts.map(([x, y, z]) => [x, y + 1.5, z] as const),
          1.5,
          draft.closingSnap,
        );
        if (geom !== undefined) {
          this.#draftGroup.add(
            new Mesh(
              geom,
              new MeshBasicMaterial({ color: '#f59e0b', transparent: true, opacity: 0.85 }),
            ),
          );
        }
      } else {
        const mat = new MeshBasicMaterial({ color: '#64748b', transparent: true, opacity: 0.55 });
        const segCount = draft.closingSnap ? previewPts.length : previewPts.length - 1;
        for (let i = 0; i < segCount; i += 1) {
          const a = previewPts[i]!;
          const b = previewPts[(i + 1) % previewPts.length]!;
          const dx = b[0] - a[0];
          const dz = b[2] - a[2];
          const len = Math.hypot(dx, dz);
          if (len < 1) continue;
          const mesh = new Mesh(new BoxGeometry(12, 100, len + 12), mat);
          mesh.position.set((a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5 + 50, (a[2] + b[2]) * 0.5);
          mesh.rotation.y = Math.atan2(dx, dz);
          this.#draftGroup.add(mesh);
        }
      }
    }

    if (draft.cursorPoint !== undefined) {
      const dot = new Mesh(
        new SphereGeometry(3.5, 12, 8),
        new MeshBasicMaterial({ color: draft.closingSnap ? '#22c55e' : '#38bdf8' }),
      );
      dot.position.set(draft.cursorPoint[0], draft.cursorPoint[1] + 2, draft.cursorPoint[2]);
      dot.renderOrder = 5;
      this.#draftGroup.add(dot);
    }

    if (draft.points.length > 0) {
      const ptGeom = new SphereGeometry(3.2, 12, 8);
      const ptMat = new MeshBasicMaterial({ color: '#38bdf8' });
      for (const [px, py, pz] of draft.points) {
        const marker = new Mesh(ptGeom, ptMat);
        marker.position.set(px, py + 3, pz);
        marker.renderOrder = 5;
        this.#draftGroup.add(marker);
      }
      if (draft.closingSnap) {
        const first = draft.points[0]!;
        const ring = new Mesh(
          new RingGeometry(7, 10, 24),
          new MeshBasicMaterial({ color: '#22c55e', side: DoubleSide }),
        );
        ring.rotation.x = -Math.PI / 2;
        ring.position.set(first[0], first[1] + 3, first[2]);
        ring.renderOrder = 6;
        this.#draftGroup.add(ring);
      }
    }
    this.root.updateMatrixWorld(true);
  }

  pickHandle(
    raycaster: Raycaster,
  ): { readonly pathId: string; readonly index: number; readonly point: Vector3 } | undefined {
    if (this.#handleMeshes.length === 0) return undefined;
    const hit = raycaster.intersectObjects(this.#handleMeshes, false)[0];
    if (hit === undefined) return undefined;
    const { pathId, handleIndex } = hit.object.userData as {
      pathId?: string;
      handleIndex?: number;
    };
    if (pathId === undefined || handleIndex === undefined) return undefined;
    return { pathId, index: handleIndex, point: hit.point };
  }

  pickPath(raycaster: Raycaster): { readonly pathId: string; readonly point: Vector3 } | undefined {
    if (this.#pathMeshes.length === 0) return undefined;
    const hit = raycaster.intersectObjects(this.#pathMeshes, false)[0];
    if (hit === undefined) return undefined;
    const { pathId } = hit.object.userData as { pathId?: string };
    return pathId === undefined ? undefined : { pathId, point: hit.point };
  }

  dispose(): void {
    disposeGroup(this.#pathsGroup);
    disposeGroup(this.#handlesGroup);
    disposeGroup(this.#draftGroup);
    this.#handleMeshes = [];
    this.#pathMeshes = [];
  }
}
