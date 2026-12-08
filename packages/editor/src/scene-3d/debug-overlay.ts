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
import type { View3DColliderShape } from '@mica-js/sdk/view3d';
import { applyPose, type RenderScene } from './render-scene';

export class DebugOverlay {
  readonly root = new Group();
  readonly #update: (() => void)[] = [];
  readonly #dispose: (() => void)[] = [];

  constructor(source: RenderScene, connections: readonly Scene3DConnection[]) {
    const contacts = new Map<string, Map<string, Vector3>>();
    for (const {
      instanceId,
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
      for (const collider of colliders) {
        const frame = source.frame(instanceId, collider.body)!;
        const wireframe = createColliderWireframe(collider.shape);
        const local = new Object3D();
        applyPose(local, collider.pose);
        local.updateMatrix();
        const worldMatrix = new Matrix4();
        this.root.add(wireframe);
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

  update(): void {
    for (const update of this.#update) update();
  }

  dispose(): void {
    this.root.removeFromParent();
    for (const dispose of this.#dispose) dispose();
  }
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
