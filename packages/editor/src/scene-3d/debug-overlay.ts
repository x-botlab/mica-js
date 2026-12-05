import {
  ArrowHelper,
  BufferGeometry,
  Float32BufferAttribute,
  Group,
  Line,
  LineBasicMaterial,
  Object3D,
  Points,
  PointsMaterial,
  Vector3,
} from 'three';
import type { Scene3DConnection } from '@mica-js/document/scene-3d';
import { applyPose, type RenderScene } from './render-scene';

export class DebugOverlay {
  readonly root = new Group();
  readonly #update: (() => void)[] = [];
  readonly #dispose: (() => void)[] = [];

  constructor(source: RenderScene, connections: readonly Scene3DConnection[]) {
    const contacts = new Map<string, Map<string, Vector3>>();
    for (const { instanceId, contacts: endpoints, sampleRays } of source.placements.values()) {
      const positions = new Map<string, Vector3>();
      contacts.set(instanceId, positions);
      for (const endpoint of endpoints) {
        const frame = source.frame(instanceId, endpoint.body)!;
        const world = new Vector3();
        positions.set(endpoint.id, world);
        this.#update.push(() => world.set(...endpoint.positionMm).applyMatrix4(frame.matrixWorld));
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
