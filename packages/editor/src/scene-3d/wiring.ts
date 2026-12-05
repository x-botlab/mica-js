import {
  CatmullRomCurve3,
  CircleGeometry,
  DoubleSide,
  Group,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  Raycaster,
  SphereGeometry,
  TubeGeometry,
  Vector3,
  type Object3D,
} from 'three';
import type { Scene3DConnection, Scene3DContactEndpoint } from '@mica-js/document/scene-3d';
import type { RenderScene } from './render-scene';

const PAD_RADIUS_MM = 2.4;
const PAD_LIFT_MM = 0.25;
const HIT_RADIUS_MM = 6;
const WIRE_RADIUS_MM = 0.75;
const WIRE_PICK_RADIUS_MM = 2.4;
const FAN_STEP_MM = 1.9;
const PAD_COLOR = '#c8a34a';
const HOVER_COLOR = '#f0e2b6';
const HIGHLIGHT_COLOR = '#7fd4ff';
const WIRE_COLOR = '#d9d9d9';

export type WiringTarget =
  | { readonly kind: 'contact'; readonly endpoint: Scene3DContactEndpoint; readonly point: Vector3 }
  | { readonly kind: 'wire'; readonly id: string; readonly point: Vector3 };

type WiringHit =
  | { readonly kind: 'contact'; readonly endpoint: Scene3DContactEndpoint }
  | { readonly kind: 'wire'; readonly id: string };

interface Pad {
  readonly endpoint: Scene3DContactEndpoint;
  readonly disc: Mesh;
  readonly hit: Mesh;
}

interface Wire {
  readonly connection: Scene3DConnection;
  readonly mesh: Mesh;
  readonly hit: Mesh;
  key: string;
}

interface Anchor {
  readonly position: Vector3;
  readonly normal: Vector3;
}

/** Draws contact pads and wires, and resolves pointer hits to contacts or wires. */
export class WiringLayer {
  readonly root = new Group();
  readonly #pads = new Map<string, Pad>();
  readonly #wires = new Map<string, Wire>();
  readonly #pickables: Object3D[] = [];
  readonly #padGeometry = new CircleGeometry(PAD_RADIUS_MM, 24);
  readonly #hitGeometry = new SphereGeometry(HIT_RADIUS_MM, 8, 6);
  readonly #quiet = new MeshBasicMaterial({
    transparent: true,
    opacity: 0,
    depthWrite: false,
    side: DoubleSide,
  });
  #scene: RenderScene | undefined;
  #connections: readonly Scene3DConnection[] = [];
  #padsVisible = false;
  #pending: Scene3DContactEndpoint | undefined;
  #hover: Scene3DContactEndpoint | undefined;
  #selectedWire: string | undefined;

  constructor(private readonly invalidate: () => void) {}

  setScene(scene: RenderScene, connections: readonly Scene3DConnection[]): void {
    this.#scene = scene;
    this.#connections = connections;
    this.#reset();
    this.#buildPads(scene);
    this.#buildWires(connections);
    this.invalidate();
  }

  setPadsVisible(visible: boolean): void {
    if (this.#padsVisible === visible) return;
    this.#padsVisible = visible;
    for (const pad of this.#pads.values()) {
      pad.disc.visible = visible;
      pad.hit.visible = visible;
    }
    this.invalidate();
  }

  setPending(endpoint: Scene3DContactEndpoint | undefined): void {
    this.#pending = endpoint;
    this.#paintPads();
    this.invalidate();
  }

  setHover(endpoint: Scene3DContactEndpoint | undefined): void {
    if (sameEndpoint(endpoint, this.#hover)) return;
    this.#hover = endpoint;
    this.#paintPads();
    this.invalidate();
  }

  setSelectedWire(id: string | undefined): void {
    this.#selectedWire = id;
    for (const wire of this.#wires.values()) paintWire(wire, wire.connection.id === id);
    this.invalidate();
  }

  /** Rebuilds wire geometry when endpoints move and refreshes pad placement. */
  update(): void {
    const scene = this.#scene;
    if (scene === undefined) return;
    scene.root.updateWorldMatrix(true, true);
    for (const pad of this.#pads.values()) {
      const frame = scene.contact(pad.endpoint.instance, pad.endpoint.contact);
      if (frame === undefined) continue;
      const origin = new Vector3().setFromMatrixPosition(frame.matrixWorld);
      const normal = new Vector3().setFromMatrixColumn(frame.matrixWorld, 2).normalize();
      pad.disc.position.copy(origin).addScaledVector(normal, PAD_LIFT_MM);
      pad.disc.quaternion.setFromRotationMatrix(frame.matrixWorld);
      pad.hit.position.copy(origin);
      pad.hit.quaternion.copy(pad.disc.quaternion);
    }
    const slots = fanSlots(this.#connections);
    for (const wire of this.#wires.values()) {
      const from = anchor(scene, wire.connection.from, wire.connection.id, slots);
      const to = anchor(scene, wire.connection.to, wire.connection.id, slots);
      wire.mesh.visible =
        from !== undefined &&
        to !== undefined &&
        from.position.distanceToSquared(to.position) > 1e-6;
      if (!wire.mesh.visible || from === undefined || to === undefined) continue;
      const key = `${round(from.position)}|${round(from.normal)}|${round(to.position)}|${round(to.normal)}`;
      if (key === wire.key) continue;
      wire.key = key;
      const distance = from.position.distanceTo(to.position);
      const curve = wireCurve(from, to, wire.connection.id, distance);
      wire.mesh.geometry.dispose();
      wire.mesh.geometry = new TubeGeometry(
        curve,
        Math.max(10, Math.ceil(distance / 1.6)),
        WIRE_RADIUS_MM,
        8,
        false,
      );
      wire.hit.geometry.dispose();
      wire.hit.geometry = new TubeGeometry(
        curve,
        Math.max(6, Math.ceil(distance / 3)),
        WIRE_PICK_RADIUS_MM,
        6,
        false,
      );
    }
  }

  #paintPads(): void {
    for (const pad of this.#pads.values()) {
      (pad.disc.material as MeshBasicMaterial).color.set(
        sameEndpoint(pad.endpoint, this.#pending)
          ? HIGHLIGHT_COLOR
          : sameEndpoint(pad.endpoint, this.#hover)
            ? HOVER_COLOR
            : PAD_COLOR,
      );
    }
  }

  pick(ray: Raycaster): WiringTarget | undefined {
    for (const hit of ray.intersectObjects(this.#pickables, false)) {
      if (!hit.object.visible) continue;
      const target = hit.object.userData['wiring'] as WiringHit | undefined;
      if (target !== undefined) return { ...target, point: hit.point.clone() };
    }
    return undefined;
  }

  /** World position of a pad centre, used to anchor screen-space callouts. */
  contactPosition(endpoint: Scene3DContactEndpoint): Vector3 | undefined {
    const frame = this.#scene?.contact(endpoint.instance, endpoint.contact);
    return frame === undefined ? undefined : new Vector3().setFromMatrixPosition(frame.matrixWorld);
  }

  #buildPads(scene: RenderScene): void {
    for (const [instanceId, placement] of scene.placements) {
      for (const contact of placement.contacts) {
        const endpoint: Scene3DContactEndpoint = {
          instance: instanceId,
          ...(contact.connector === undefined ? {} : { connector: contact.connector }),
          contact: contact.id,
        };
        const disc = new Mesh(
          this.#padGeometry,
          new MeshBasicMaterial({
            color: padColor(endpoint, this.#pending, this.#hover),
            side: DoubleSide,
            depthTest: false,
            depthWrite: false,
            toneMapped: false,
          }),
        );
        disc.visible = this.#padsVisible;
        disc.renderOrder = 2;
        disc.userData['wiring'] = { kind: 'contact', endpoint } satisfies WiringHit;
        const hit = new Mesh(this.#hitGeometry, this.#quiet);
        hit.visible = this.#padsVisible;
        hit.userData['wiring'] = { kind: 'contact', endpoint } satisfies WiringHit;
        this.root.add(disc, hit);
        this.#pads.set(contactKey(instanceId, contact.id), { endpoint, disc, hit });
        this.#pickables.push(disc, hit);
      }
    }
  }

  #buildWires(connections: readonly Scene3DConnection[]): void {
    for (const connection of connections) {
      const placeholder = new CatmullRomCurve3([
        new Vector3(),
        new Vector3(0, 0, 0.5),
        new Vector3(0, 0, 1),
      ]);
      const mesh = new Mesh(
        new TubeGeometry(placeholder, 2, WIRE_RADIUS_MM, 8, false),
        new MeshPhysicalMaterial({
          roughness: 0.38,
          metalness: 0.04,
          clearcoat: 0.45,
          clearcoatRoughness: 0.4,
        }),
      );
      mesh.userData['wiring'] = { kind: 'wire', id: connection.id } satisfies WiringHit;
      const hit = new Mesh(
        new TubeGeometry(placeholder, 2, WIRE_PICK_RADIUS_MM, 6, false),
        this.#quiet,
      );
      hit.userData['wiring'] = { kind: 'wire', id: connection.id } satisfies WiringHit;
      this.root.add(mesh, hit);
      const wire = { connection, mesh, hit, key: '' };
      paintWire(wire, connection.id === this.#selectedWire);
      this.#wires.set(connection.id, wire);
      this.#pickables.push(mesh, hit);
    }
  }

  #reset(): void {
    for (const pad of this.#pads.values()) {
      (pad.disc.material as MeshBasicMaterial).dispose();
      pad.disc.removeFromParent();
      pad.hit.removeFromParent();
    }
    for (const wire of this.#wires.values()) {
      wire.mesh.geometry.dispose();
      wire.hit.geometry.dispose();
      (wire.mesh.material as MeshPhysicalMaterial).dispose();
      wire.mesh.removeFromParent();
      wire.hit.removeFromParent();
    }
    this.#pads.clear();
    this.#wires.clear();
    this.#pickables.length = 0;
  }

  dispose(): void {
    this.#reset();
    this.#padGeometry.dispose();
    this.#hitGeometry.dispose();
    this.#quiet.dispose();
    this.root.removeFromParent();
  }
}

export function contactKey(instance: string, contact: string): string {
  return `${instance}/${contact}`;
}

function sameEndpoint(
  endpoint: Scene3DContactEndpoint | undefined,
  other: Scene3DContactEndpoint | undefined,
): boolean {
  if (endpoint === undefined || other === undefined) return endpoint === other;
  return (
    endpoint.instance === other.instance &&
    endpoint.connector === other.connector &&
    endpoint.contact === other.contact
  );
}

function padColor(
  endpoint: Scene3DContactEndpoint,
  pending: Scene3DContactEndpoint | undefined,
  hover: Scene3DContactEndpoint | undefined,
): string {
  if (sameEndpoint(endpoint, pending)) return HIGHLIGHT_COLOR;
  return sameEndpoint(endpoint, hover) ? HOVER_COLOR : PAD_COLOR;
}

function paintWire(wire: Wire, highlight: boolean): void {
  const material = wire.mesh.material as MeshPhysicalMaterial;
  material.color.set(highlight ? HIGHLIGHT_COLOR : (wire.connection.color ?? WIRE_COLOR));
  material.emissive.set(highlight ? '#2b6f86' : '#000000');
}

function wireCurve(from: Anchor, to: Anchor, connectionId: string, distance: number) {
  const stub = Math.min(5, distance * 0.18);
  const sag = Math.min(10, distance * 0.16);
  const sideways = new Vector3().subVectors(to.position, from.position).normalize();
  sideways.cross(new Vector3(0, 1, 0));
  if (sideways.lengthSq() < 1e-6) sideways.set(1, 0, 0);
  sideways
    .normalize()
    .multiplyScalar((hash(connectionId) % 2 === 0 ? 1 : -1) * Math.min(6, distance * 0.1));
  const middle = new Vector3()
    .addVectors(from.position, to.position)
    .multiplyScalar(0.5)
    .add(sideways);
  middle.y -= sag;
  return new CatmullRomCurve3(
    [
      from.position,
      from.position.clone().addScaledVector(from.normal, stub),
      middle,
      to.position.clone().addScaledVector(to.normal, stub),
      to.position,
    ],
    false,
    'catmullrom',
    0.5,
  );
}

function hash(value: string): number {
  let result = 0;
  for (let index = 0; index < value.length; index += 1)
    result = (result * 31 + value.charCodeAt(index)) >>> 0;
  return result;
}

/** Assigns each wire endpoint a slot so wires sharing a pad fan out instead of overlapping. */
function fanSlots(
  connections: readonly Scene3DConnection[],
): ReadonlyMap<string, { index: number; count: number }> {
  const grouped = new Map<string, string[]>();
  for (const connection of connections) {
    for (const endpoint of [connection.from, connection.to]) {
      const key = contactKey(endpoint.instance, endpoint.contact);
      const list = grouped.get(key);
      if (list === undefined) grouped.set(key, [connection.id]);
      else list.push(connection.id);
    }
  }
  const slots = new Map<string, { index: number; count: number }>();
  for (const [key, ids] of grouped) {
    for (const [index, id] of ids.entries())
      slots.set(`${key}|${id}`, { index, count: ids.length });
  }
  return slots;
}

function anchor(
  scene: RenderScene,
  endpoint: Scene3DContactEndpoint,
  connectionId: string,
  slots: ReadonlyMap<string, { index: number; count: number }>,
): Anchor | undefined {
  const frame = scene.contact(endpoint.instance, endpoint.contact);
  if (frame === undefined) {
    const root = scene.instance(endpoint.instance);
    if (root === undefined) return;
    root.updateWorldMatrix(true, false);
    return {
      position: new Vector3().setFromMatrixPosition(root.matrixWorld),
      normal: new Vector3(0, 1, 0),
    };
  }
  const position = new Vector3().setFromMatrixPosition(frame.matrixWorld);
  const normal = new Vector3().setFromMatrixColumn(frame.matrixWorld, 2).normalize();
  const slot = slots.get(`${contactKey(endpoint.instance, endpoint.contact)}|${connectionId}`);
  if (slot !== undefined && slot.count > 1) {
    const axis = new Vector3().setFromMatrixColumn(frame.matrixWorld, 0).normalize();
    position.addScaledVector(axis, (slot.index - (slot.count - 1) / 2) * FAN_STEP_MM);
  }
  return { position, normal };
}

function round({ x, y, z }: Vector3): string {
  return `${x.toFixed(2)},${y.toFixed(2)},${z.toFixed(2)}`;
}
