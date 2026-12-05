import {
  Box3,
  CatmullRomCurve3,
  CircleGeometry,
  CubicBezierCurve3,
  CurvePath,
  DoubleSide,
  Group,
  LineCurve3,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  Raycaster,
  SphereGeometry,
  TubeGeometry,
  Vector3,
  type Curve,
  type Object3D,
} from 'three';
import type { Scene3DConnection, Scene3DContactEndpoint } from '@mica-js/document/scene-3d';
import type { RenderScene } from './render-scene';

const PAD_RADIUS_MM = 1.4;
const PAD_LIFT_MM = 0.25;
const HIT_RADIUS_MM = 6;
const WIRE_RADIUS_MM = 0.45;
const WIRE_PICK_RADIUS_MM = 1.8;
const WIRE_CLEARANCE_MM = 2.5;
const ROUTE_SAMPLES = 48;
const FAN_STEP_MM = 1.4;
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
  #sceneSignature: number | undefined;
  #obstacles: readonly { readonly instance: string; readonly box: Box3 }[] = [];

  constructor(private readonly invalidate: () => void) {}

  setScene(scene: RenderScene, connections: readonly Scene3DConnection[]): void {
    this.#scene = scene;
    this.#connections = connections;
    this.#sceneSignature = undefined;
    this.#obstacles = [];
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
    const signature = sceneSignature(scene);
    if (signature !== this.#sceneSignature) {
      this.#sceneSignature = signature;
      this.#obstacles = obstacleBoxes(scene);
      for (const wire of this.#wires.values()) wire.key = '';
    }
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
      const route = buildWirePath(
        from,
        to,
        wire.connection.id,
        distance,
        this.#obstacles,
        wire.connection.from.instance,
        wire.connection.to.instance,
      );
      wire.mesh.geometry.dispose();
      wire.mesh.geometry = new TubeGeometry(
        route,
        Math.max(10, Math.ceil(distance / 1.6)),
        WIRE_RADIUS_MM,
        8,
        false,
      );
      wire.hit.geometry.dispose();
      wire.hit.geometry = new TubeGeometry(
        route,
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
      const placeholder = new LineCurve3(new Vector3(), new Vector3(0, 0, 1));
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

interface RoutePoint {
  readonly t: number;
  readonly point: Vector3;
}

export function buildWirePath(
  from: Anchor,
  to: Anchor,
  connectionId: string,
  distance: number,
  obstacles: readonly { readonly instance: string; readonly box: Box3 }[],
  fromInstance: string,
  toInstance: string,
): Curve<Vector3> {
  const forward = new Vector3().subVectors(to.position, from.position);
  if (forward.lengthSq() < 1e-6) forward.set(0, 0, 1);
  forward.normalize();
  const startTangent = blendTangent(from.normal, forward, 1);
  const endTangent = blendTangent(to.normal, forward, -1);
  const sag = Math.min(12, distance * 0.16);
  const side = new Vector3().crossVectors(forward, new Vector3(0, 1, 0));
  if (side.lengthSq() < 1e-6) side.set(1, 0, 0);
  side
    .normalize()
    .multiplyScalar((hash(connectionId) % 2 === 0 ? 1 : -1) * Math.min(4, distance * 0.06));

  const points: RoutePoint[] = [{ t: 0, point: from.position.clone() }];
  for (const t of [1 / 3, 2 / 3]) {
    const sagPoint = from.position.clone().lerp(to.position, t);
    const lift = Math.sin(Math.PI * t);
    sagPoint.y -= sag * lift;
    sagPoint.addScaledVector(side, lift);
    points.push({ t, point: sagPoint });
  }
  points.push({ t: 1, point: to.position.clone() });

  const boxes = obstacles
    .filter(({ instance }) => instance !== fromInstance && instance !== toInstance)
    .map(({ box }) => box);
  const base = buildCurvePath(points, startTangent, endTangent);
  if (boxes.length === 0) return base;
  const samples = base.getPoints(ROUTE_SAMPLES);
  const required = samples.map((sample) => {
    let height: number | undefined;
    for (const box of boxes) {
      if (
        sample.x < box.min.x ||
        sample.x > box.max.x ||
        sample.z < box.min.z ||
        sample.z > box.max.z ||
        sample.y < box.min.y - WIRE_CLEARANCE_MM ||
        sample.y >= box.max.y + WIRE_CLEARANCE_MM
      )
        continue;
      height = Math.max(height ?? Number.NEGATIVE_INFINITY, box.max.y + WIRE_CLEARANCE_MM);
    }
    return height;
  });
  if (required.every((height) => height === undefined)) return base;
  const falloff = 12;
  const lifted = samples.map((sample, index) => {
    let height = sample.y;
    for (let offset = -falloff; offset <= falloff; offset += 1) {
      const need = required[index + offset];
      if (need === undefined) continue;
      const t = 1 - Math.abs(offset) / falloff;
      const weight = t * t * (3 - 2 * t);
      height = Math.max(height, sample.y + (need - sample.y) * weight);
    }
    return sample.clone().setY(height);
  });
  return new CatmullRomCurve3(chaikin(chaikin(chaikin(lifted))), false, 'centripetal');
}

/** Mixes the contact normal with the route direction so the wire leaves and enters smoothly. */
function blendTangent(normal: Vector3, forward: Vector3, sign: 1 | -1): Vector3 {
  const tangent = normal
    .clone()
    .multiplyScalar(0.4 * sign)
    .addScaledVector(forward, 0.6)
    .normalize();
  return tangent.dot(forward) < 0.15 ? forward.clone() : tangent;
}

function buildCurvePath(
  points: readonly RoutePoint[],
  startTangent: Vector3,
  endTangent: Vector3,
): CurvePath<Vector3> {
  const path = new CurvePath<Vector3>();
  for (let index = 0; index < points.length - 1; index += 1) {
    const a = points[index];
    const b = points[index + 1];
    if (a === undefined || b === undefined) continue;
    const length = a.point.distanceTo(b.point);
    if (length < 1e-3) continue;
    const start = index === 0 ? startTangent : waypointTangent(points, index);
    const end = index + 1 === points.length - 1 ? endTangent : waypointTangent(points, index + 1);
    path.add(
      new CubicBezierCurve3(
        a.point.clone(),
        a.point.clone().addScaledVector(start, length / 3),
        b.point.clone().addScaledVector(end, -length / 3),
        b.point.clone(),
      ),
    );
  }
  return path;
}

function waypointTangent(points: readonly RoutePoint[], index: number): Vector3 {
  const previous = points[index - 1];
  const next = points[index + 1];
  if (previous === undefined || next === undefined) return new Vector3(0, 0, 1);
  return new Vector3().subVectors(next.point, previous.point).normalize();
}

function hash(value: string): number {
  let result = 0;
  for (let index = 0; index < value.length; index += 1)
    result = (result * 31 + value.charCodeAt(index)) >>> 0;
  return result;
}

/** Cheap transform signature so wires re-route when any instance moves. */
function sceneSignature(scene: RenderScene): number {
  let result = 2166136261;
  for (const [id] of scene.placements) {
    const object = scene.instance(id);
    if (object === undefined) continue;
    for (let index = 0; index < id.length; index += 1)
      result = Math.imul(result ^ id.charCodeAt(index), 16777619);
    for (const value of object.matrixWorld.elements)
      result = Math.imul(result ^ Math.round(value * 10), 16777619);
  }
  return result >>> 0;
}

function obstacleBoxes(
  scene: RenderScene,
): readonly { readonly instance: string; readonly box: Box3 }[] {
  const boxes: { instance: string; box: Box3 }[] = [];
  for (const [instance] of scene.placements) {
    const object = scene.instance(instance);
    if (object === undefined) continue;
    const box = new Box3().setFromObject(object);
    if (!box.isEmpty()) boxes.push({ instance, box: box.expandByScalar(WIRE_CLEARANCE_MM) });
  }
  return boxes;
}

/** Rounds the polyline corners without moving its two ends. */
function chaikin(points: readonly Vector3[]): Vector3[] {
  if (points.length < 4) return [...points];
  const first = points[0];
  const last = points.at(-1);
  if (first === undefined || last === undefined) return [...points];
  const result: Vector3[] = [first.clone()];
  for (let index = 0; index < points.length - 1; index += 1) {
    const a = points[index];
    const b = points[index + 1];
    if (a === undefined || b === undefined) continue;
    result.push(a.clone().multiplyScalar(0.75).addScaledVector(b, 0.25));
    result.push(a.clone().multiplyScalar(0.25).addScaledVector(b, 0.75));
  }
  result.push(last.clone());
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
