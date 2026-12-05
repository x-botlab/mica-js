import {
  CircleGeometry,
  CanvasTexture,
  DoubleSide,
  Group,
  LineCurve3,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Raycaster,
  SphereGeometry,
  Sprite,
  SpriteMaterial,
  SRGBColorSpace,
  TubeGeometry,
  Vector3,
  type Object3D,
} from 'three';
import type { Scene3DConnection, Scene3DContactEndpoint } from '@mica-js/document/scene-3d';
import type { RenderScene } from './render-scene';

const PAD_RADIUS_MM = 3.4;
const PAD_LIFT_MM = 0.25;
const HIT_RADIUS_MM = 6;
const WIRE_RADIUS_MM = 0.85;
const FAN_STEP_MM = 1.9;
const PAD_COLOR = '#c8a34a';
const HIGHLIGHT_COLOR = '#7fd4ff';
const WIRE_COLOR = '#d9d9d9';

export type WiringTarget =
  | { readonly kind: 'contact'; readonly endpoint: Scene3DContactEndpoint }
  | { readonly kind: 'wire'; readonly id: string };

interface Pad {
  readonly endpoint: Scene3DContactEndpoint;
  readonly disc: Mesh;
  readonly hit: Mesh;
  readonly label: Sprite;
}

interface Wire {
  readonly connection: Scene3DConnection;
  readonly mesh: Mesh;
  key: string;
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
      pad.label.visible = visible;
    }
    this.invalidate();
  }

  setPending(endpoint: Scene3DContactEndpoint | undefined): void {
    this.#pending = endpoint;
    for (const pad of this.#pads.values()) {
      (pad.disc.material as MeshBasicMaterial).color.set(
        sameEndpoint(pad.endpoint, endpoint) ? HIGHLIGHT_COLOR : PAD_COLOR,
      );
    }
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
      pad.label.position.copy(origin).addScaledVector(normal, PAD_LIFT_MM + 1);
      pad.label.position.y += 4;
    }
    const slots = fanSlots(this.#connections);
    for (const wire of this.#wires.values()) {
      const from = anchor(scene, wire.connection.from, wire.connection.id, slots);
      const to = anchor(scene, wire.connection.to, wire.connection.id, slots);
      wire.mesh.visible =
        from !== undefined && to !== undefined && from.distanceToSquared(to) > 1e-6;
      if (!wire.mesh.visible || from === undefined || to === undefined) continue;
      const key = `${round(from)}|${round(to)}`;
      if (key === wire.key) continue;
      wire.key = key;
      const geometry = new TubeGeometry(
        new LineCurve3(from, to),
        Math.max(2, Math.ceil(from.distanceTo(to) / 8)),
        WIRE_RADIUS_MM,
        6,
        false,
      );
      wire.mesh.geometry.dispose();
      wire.mesh.geometry = geometry;
    }
  }

  pick(ray: Raycaster): WiringTarget | undefined {
    for (const hit of ray.intersectObjects(this.#pickables, false)) {
      if (!hit.object.visible) continue;
      const target = hit.object.userData['wiring'] as WiringTarget | undefined;
      if (target !== undefined) return target;
    }
    return undefined;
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
            color: sameEndpoint(endpoint, this.#pending) ? HIGHLIGHT_COLOR : PAD_COLOR,
            side: DoubleSide,
            depthTest: false,
            depthWrite: false,
            toneMapped: false,
          }),
        );
        disc.visible = this.#padsVisible;
        disc.renderOrder = 2;
        disc.userData['wiring'] = { kind: 'contact', endpoint } satisfies WiringTarget;
        const hit = new Mesh(this.#hitGeometry, this.#quiet);
        hit.visible = this.#padsVisible;
        hit.userData['wiring'] = { kind: 'contact', endpoint } satisfies WiringTarget;
        const label = makeLabel(contact.pinId ?? contact.id);
        label.visible = this.#padsVisible;
        this.root.add(disc, hit, label);
        this.#pads.set(contactKey(instanceId, contact.id), { endpoint, disc, hit, label });
        this.#pickables.push(disc, hit);
      }
    }
  }

  #buildWires(connections: readonly Scene3DConnection[]): void {
    for (const connection of connections) {
      const mesh = new Mesh(
        new TubeGeometry(
          new LineCurve3(new Vector3(), new Vector3(0, 0, 1)),
          2,
          WIRE_RADIUS_MM,
          6,
          false,
        ),
        new MeshStandardMaterial({ roughness: 0.72, metalness: 0.05 }),
      );
      mesh.userData['wiring'] = { kind: 'wire', id: connection.id } satisfies WiringTarget;
      this.root.add(mesh);
      const wire = { connection, mesh, key: '' };
      paintWire(wire, connection.id === this.#selectedWire);
      this.#wires.set(connection.id, wire);
      this.#pickables.push(mesh);
    }
  }

  #reset(): void {
    for (const pad of this.#pads.values()) {
      (pad.disc.material as MeshBasicMaterial).dispose();
      pad.disc.removeFromParent();
      pad.hit.removeFromParent();
      disposeLabel(pad.label);
    }
    for (const wire of this.#wires.values()) {
      wire.mesh.geometry.dispose();
      (wire.mesh.material as MeshStandardMaterial).dispose();
      wire.mesh.removeFromParent();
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

const LABEL_HEIGHT_MM = 6;

function makeLabel(text: string): Sprite {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (context === null) throw new Error('无法创建焊盘标签');
  const font = '600 48px ui-sans-serif, system-ui, sans-serif';
  context.font = font;
  const width = Math.ceil(context.measureText(text).width) + 28;
  canvas.width = width;
  canvas.height = 64;
  context.font = font;
  context.fillStyle = 'rgba(18, 18, 20, 0.78)';
  context.beginPath();
  context.roundRect(0, 0, width, 64, 14);
  context.fill();
  context.fillStyle = '#f4f4f5';
  context.textBaseline = 'middle';
  context.fillText(text, 14, 34);
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  const sprite = new Sprite(
    new SpriteMaterial({
      map: texture,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    }),
  );
  sprite.scale.set((LABEL_HEIGHT_MM * width) / 64, LABEL_HEIGHT_MM, 1);
  sprite.renderOrder = 3;
  return sprite;
}

function disposeLabel(label: Sprite): void {
  label.removeFromParent();
  label.material.map?.dispose();
  label.material.dispose();
}

export function contactKey(instance: string, contact: string): string {
  return `${instance}/${contact}`;
}

function sameEndpoint(
  endpoint: Scene3DContactEndpoint,
  other: Scene3DContactEndpoint | undefined,
): boolean {
  return (
    other !== undefined &&
    endpoint.instance === other.instance &&
    endpoint.connector === other.connector &&
    endpoint.contact === other.contact
  );
}

function paintWire(wire: Wire, highlight: boolean): void {
  const material = wire.mesh.material as MeshStandardMaterial;
  material.color.set(highlight ? HIGHLIGHT_COLOR : (wire.connection.color ?? WIRE_COLOR));
  material.emissive.set(highlight ? '#2b6f86' : '#000000');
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
): Vector3 | undefined {
  const frame = scene.contact(endpoint.instance, endpoint.contact);
  if (frame === undefined) {
    const root = scene.instance(endpoint.instance);
    if (root === undefined) return;
    root.updateWorldMatrix(true, false);
    return new Vector3().setFromMatrixPosition(root.matrixWorld);
  }
  const position = new Vector3().setFromMatrixPosition(frame.matrixWorld);
  const slot = slots.get(`${contactKey(endpoint.instance, endpoint.contact)}|${connectionId}`);
  if (slot !== undefined && slot.count > 1) {
    const axis = new Vector3().setFromMatrixColumn(frame.matrixWorld, 0).normalize();
    position.addScaledVector(axis, (slot.index - (slot.count - 1) / 2) * FAN_STEP_MM);
  }
  return position;
}

function round({ x, y, z }: Vector3): string {
  return `${x.toFixed(2)},${y.toFixed(2)},${z.toFixed(2)}`;
}
