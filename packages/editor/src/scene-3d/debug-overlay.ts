import {
  ArrowHelper,
  BoxGeometry,
  BufferGeometry,
  CapsuleGeometry,
  CylinderGeometry,
  EdgesGeometry,
  Float32BufferAttribute,
  Group,
  Line,
  LineBasicMaterial,
  LineSegments,
  Matrix4,
  Object3D,
  Points,
  PointsMaterial,
  SphereGeometry,
  Vector3,
  WireframeGeometry,
} from 'three';
import type { Scene3DConnection } from '@mica-js/document/scene-3d';
import type { PhysicsWorldPoseFrame, View3DColliderShape } from '@mica-js/sdk/view3d';
import { applyPose, type RenderScene } from './render-scene';

export interface DebugOverlayLayers {
  readonly contacts?: boolean;
  readonly colliders?: boolean;
  readonly joints?: boolean;
  readonly com?: boolean;
  readonly contactForces?: boolean;
}

const MAX_CONTACT_FORCE_ARROWS = 64;

export class DebugOverlay {
  readonly root = new Group();
  readonly #update: (() => void)[] = [];
  readonly #dispose: (() => void)[] = [];
  readonly #contactItems: Object3D[] = [];
  readonly #colliderItems: Object3D[] = [];
  readonly #jointItems: Object3D[] = [];
  readonly #comGroup = new Group();
  readonly #contactForcesGroup = new Group();
  readonly #comMarkers: {
    readonly key: string;
    readonly frame: Object3D;
    readonly localCom: Vector3;
    readonly marker: LineSegments;
  }[] = [];
  readonly #contactForceArrows: ArrowHelper[] = [];
  #hasLiveComs = false;

  constructor(source: RenderScene, connections: readonly Scene3DConnection[]) {
    this.root.add(this.#comGroup, this.#contactForcesGroup);
    const contacts = new Map<string, Map<string, Vector3>>();
    for (const {
      instanceId,
      bodies,
      contacts: endpoints,
      sampleRays,
      colliders,
      joints,
    } of source.placements.values()) {
      const positions = new Map<string, Vector3>();
      contacts.set(instanceId, positions);
      for (const endpoint of endpoints) {
        const contactFrame = source.contact(instanceId, endpoint.id);
        const world = new Vector3();
        positions.set(endpoint.id, world);
        if (contactFrame !== undefined) {
          this.#update.push(() => world.setFromMatrixPosition(contactFrame.matrixWorld));
        } else {
          const frame = source.frame(instanceId, endpoint.body)!;
          this.#update.push(() =>
            world.set(...endpoint.positionMm).applyMatrix4(frame.matrixWorld),
          );
        }
      }
      for (const ray of sampleRays) {
        const frame = source.frame(instanceId, ray.body)!;
        const local = new Object3D();
        applyPose(local, ray.pose);
        const direction = new Vector3();
        const arrow = new ArrowHelper(
          new Vector3(0, 0, 1),
          undefined,
          ray.lengthMm,
          0x4ddbd4,
          7,
          4,
        );
        this.root.add(arrow);
        this.#contactItems.push(arrow);
        this.#update.push(() => {
          arrow.position.copy(local.position).applyMatrix4(frame.matrixWorld);
          direction
            .set(0, 0, 1)
            .applyQuaternion(local.quaternion)
            .transformDirection(frame.matrixWorld);
          arrow.setDirection(direction);
        });
        this.#dispose.push(() => arrow.dispose());
      }
      for (const body of bodies) {
        if (body.kind !== 'dynamic') continue;
        const frame = source.frame(instanceId, body.id);
        if (frame === undefined) continue;
        const marker = createComCrosshair();
        this.#comGroup.add(marker);
        const localCom = new Vector3(...(body.comMm ?? [0, 0, 0]));
        this.#comMarkers.push({
          key: `${instanceId}\u0000${body.id}`,
          frame,
          localCom,
          marker,
        });
        this.#dispose.push(() => {
          marker.geometry.dispose();
          (marker.material as LineBasicMaterial).dispose();
        });
      }
      for (const collider of colliders) {
        const frame = source.frame(instanceId, collider.body)!;
        const wireframe = createColliderWireframe(collider.shape);
        const local = new Object3D();
        applyPose(local, collider.pose);
        local.updateMatrix();
        const worldMatrix = new Matrix4();
        this.root.add(wireframe);
        this.#colliderItems.push(wireframe);
        this.#update.push(() => {
          worldMatrix
            .multiplyMatrices(frame.matrixWorld, local.matrix)
            .decompose(wireframe.position, wireframe.quaternion, wireframe.scale);
        });
        this.#dispose.push(() => {
          wireframe.geometry.dispose();
          (wireframe.material as LineBasicMaterial).dispose();
        });
      }
      for (const joint of joints) {
        if (joint.kind === 'fixed') continue;
        const frame = source.frame(instanceId, joint.parentBody)!;
        const local = new Object3D();
        applyPose(local, joint.localPose);
        const direction = new Vector3();
        const arrow = new ArrowHelper(
          new Vector3(0, 0, 1),
          undefined,
          25,
          joint.kind === 'hinge' ? 0xff7b72 : 0xd2a8ff,
          6,
          3.5,
        );
        this.root.add(arrow);
        this.#jointItems.push(arrow);
        this.#update.push(() => {
          arrow.position.copy(local.position).applyMatrix4(frame.matrixWorld);
          direction
            .set(0, 0, 1)
            .applyQuaternion(local.quaternion)
            .transformDirection(frame.matrixWorld);
          arrow.setDirection(direction);
        });
        this.#dispose.push(() => arrow.dispose());
      }
    }

    const positions = [...contacts.values()].flatMap((endpoints) => [...endpoints.values()]);
    const markers = new Points(
      this.#geometry(positions),
      new PointsMaterial({
        color: 0xffd57c,
        size: 6,
        sizeAttenuation: false,
        depthTest: false,
      }),
    );
    markers.frustumCulled = false;
    markers.renderOrder = 2;
    this.root.add(markers);
    this.#contactItems.push(markers);
    this.#dispose.push(() => markers.material.dispose());

    for (const { from, to, color } of connections) {
      const first = contacts.get(from.instance)?.get(from.contact);
      const second = contacts.get(to.instance)?.get(to.contact);
      if (first === undefined || second === undefined) continue;
      const line = new Line(
        this.#geometry([first, second]),
        new LineBasicMaterial({ color: color ?? '#ffae61' }),
      );
      line.frustumCulled = false;
      this.root.add(line);
      this.#contactItems.push(line);
      this.#dispose.push(() => line.material.dispose());
    }
  }

  #geometry(points: readonly Vector3[]) {
    const geometry = new BufferGeometry();
    const position = new Float32BufferAttribute(points.length * 3, 3);
    geometry.setAttribute('position', position);
    this.#update.push(() => {
      points.forEach(({ x, y, z }, index) => position.setXYZ(index, x, y, z));
      position.needsUpdate = true;
    });
    this.#dispose.push(() => geometry.dispose());
    return geometry;
  }

  setLayers(layers: DebugOverlayLayers): void {
    const contactsVisible = layers.contacts ?? true;
    const collidersVisible = layers.colliders ?? true;
    const jointsVisible = layers.joints ?? true;
    for (const item of this.#contactItems) item.visible = contactsVisible;
    for (const item of this.#colliderItems) item.visible = collidersVisible;
    for (const item of this.#jointItems) item.visible = jointsVisible;
    this.#comGroup.visible = layers.com ?? true;
    this.#contactForcesGroup.visible = layers.contactForces ?? true;
  }

  setPhysicsDebug(
    frame: PhysicsWorldPoseFrame | undefined,
    bodyOrder?: readonly { readonly instanceId: string; readonly bodyId: string }[],
  ): void {
    if (frame === undefined) {
      this.#hasLiveComs = false;
      for (const arrow of this.#contactForceArrows) arrow.visible = false;
      return;
    }

    if (frame.bodyComs !== undefined && bodyOrder !== undefined) {
      this.#hasLiveComs = true;
      const indexByKey = new Map<string, number>();
      for (let i = 0; i < bodyOrder.length; i += 1) {
        const entry = bodyOrder[i]!;
        indexByKey.set(`${entry.instanceId}\u0000${entry.bodyId}`, i);
      }
      for (const entry of this.#comMarkers) {
        const idx = indexByKey.get(entry.key);
        if (idx === undefined) continue;
        const base = idx * 3;
        if (base + 2 >= frame.bodyComs.length) continue;
        entry.marker.position.set(
          frame.bodyComs[base]!,
          frame.bodyComs[base + 1]!,
          frame.bodyComs[base + 2]!,
        );
      }
    }

    const forces = frame.contactForces;
    if (forces !== undefined) {
      const count = Math.min(MAX_CONTACT_FORCE_ARROWS, Math.floor(forces.length / 7));
      const dir = new Vector3();
      for (let i = 0; i < count; i += 1) {
        let arrow = this.#contactForceArrows[i];
        if (arrow === undefined) {
          arrow = new ArrowHelper(new Vector3(0, 1, 0), undefined, 16, 0xff5a36, 5, 3);
          arrow.frustumCulled = false;
          this.#contactForcesGroup.add(arrow);
          this.#contactForceArrows.push(arrow);
          this.#dispose.push(() => arrow!.dispose());
        }
        const base = i * 7;
        dir.set(forces[base + 3]!, forces[base + 4]!, forces[base + 5]!);
        if (dir.lengthSq() < 1e-8) {
          arrow.visible = false;
          continue;
        }
        dir.normalize();
        const mag = Math.min(60, Math.max(8, forces[base + 6]! * 8));
        arrow.position.set(forces[base]!, forces[base + 1]!, forces[base + 2]!);
        arrow.setDirection(dir);
        arrow.setLength(mag, 5, 3);
        arrow.visible = true;
      }
      for (let i = count; i < this.#contactForceArrows.length; i += 1) {
        this.#contactForceArrows[i]!.visible = false;
      }
    }
  }

  update(): void {
    for (const update of this.#update) update();
    if (!this.#hasLiveComs) {
      for (const entry of this.#comMarkers) {
        entry.marker.position.copy(entry.localCom).applyMatrix4(entry.frame.matrixWorld);
      }
    }
  }

  dispose(): void {
    this.root.removeFromParent();
    for (const dispose of this.#dispose) dispose();
  }
}

function createComCrosshair(): LineSegments {
  const arm = 6;
  const geometry = new BufferGeometry();
  geometry.setAttribute(
    'position',
    new Float32BufferAttribute(
      [-arm, 0, 0, arm, 0, 0, 0, -arm, 0, 0, arm, 0, 0, 0, -arm, 0, 0, arm],
      3,
    ),
  );
  const material = new LineBasicMaterial({ color: 0xffd166, depthTest: false });
  const lines = new LineSegments(geometry, material);
  lines.renderOrder = 3;
  lines.frustumCulled = false;
  return lines;
}

function createColliderWireframe(shape: View3DColliderShape): LineSegments {
  const material = new LineBasicMaterial({ color: 0x7ee787 });
  let geometry: BufferGeometry;
  switch (shape.type) {
    case 'box': {
      const [hx, hy, hz] = shape.halfExtentsMm;
      const box = new BoxGeometry(hx * 2, hy * 2, hz * 2);
      geometry = new EdgesGeometry(box);
      box.dispose();
      break;
    }
    case 'cylinder': {
      const cylinder = new CylinderGeometry(
        shape.radiusMm,
        shape.radiusMm,
        shape.halfLengthMm * 2,
        16,
      );
      cylinder.rotateX(Math.PI / 2);
      geometry = new EdgesGeometry(cylinder);
      cylinder.dispose();
      break;
    }
    case 'sphere': {
      const sphere = new SphereGeometry(shape.radiusMm, 12, 8);
      geometry = new WireframeGeometry(sphere);
      sphere.dispose();
      break;
    }
    case 'capsule': {
      const capsule = new CapsuleGeometry(shape.radiusMm, shape.halfLengthMm * 2, 4, 12);
      capsule.rotateX(Math.PI / 2);
      geometry = new WireframeGeometry(capsule);
      capsule.dispose();
      break;
    }
    case 'convexHull': {
      geometry = new BufferGeometry();
      const positions: number[] = [];
      const points = shape.verticesMm;
      for (let i = 0; i < points.length; i += 1) {
        const a = points[i]!;
        const b = points[(i + 1) % points.length]!;
        positions.push(a[0], a[1], a[2], b[0], b[1], b[2]);
        if (i >= 2 && i < points.length - 1) {
          const origin = points[0]!;
          positions.push(origin[0], origin[1], origin[2], a[0], a[1], a[2]);
        }
      }
      geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
      break;
    }
  }
  return new LineSegments(geometry, material);
}
