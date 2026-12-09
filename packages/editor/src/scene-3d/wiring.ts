import {
  Box3,
  type BufferGeometry,
  CatmullRomCurve3,
  CircleGeometry,
  ConeGeometry,
  CurvePath,
  CylinderGeometry,
  DoubleSide,
  Group,
  Line3,
  LineCurve3,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  type Quaternion,
  QuadraticBezierCurve3,
  Raycaster,
  RingGeometry,
  SphereGeometry,
  TubeGeometry,
  Vector3,
  type Curve,
  type Object3D,
} from 'three';
import type { Scene3DConnection, Scene3DContactEndpoint } from '@mica-js/document/scene-3d';
import type { RenderScene } from './render-scene';
import {
  RIBBON_HALF_THICKNESS_MM,
  RIBBON_HALF_WIDTH_MM,
  RIBBON_PICK_RADIUS_MM,
  RibbonWireSim,
  createRibbonBufferGeometry,
  sampleRelaxedRibbon,
  updateRibbonBufferGeometry,
  type RibbonAnchor,
  type RibbonObb,
  type WireStyle,
} from './wire-ribbon';

export type { WireStyle };

const PAD_RING_INNER_MM = 0.46;
const PAD_RING_OUTER_MM = 0.66;
const PAD_DOT_RADIUS_MM = 0.17;
const PAD_LIFT_MM = 0.35;
const HIT_RADIUS_MM = 2.2;
const WIRE_RADIUS_MM = 0.55;
const WIRE_PICK_RADIUS_MM = 1.8;
const WIRE_CLEARANCE_MM = 2.5;
export const WIRE_STUB_MM = 2.5;
const ROUTE_HEIGHT_MM = 6;
const BEND_RADIUS_MM = 2.2;
/** Jogs narrower than this are folded into the neighbouring segment instead of forming a plane. */
const MIN_PLANE_MM = 4;
const ARROW_GAP_MM = 2.5;
const ARROW_SHAFT_MM = 5;
const ARROW_HEAD_MM = 2.2;
const AXIS_COLORS: Record<RouteAxis, string> = {
  x: '#ff6b6b',
  y: '#7ee787',
  z: '#79c0ff',
};
const FAN_STEP_MM = 1.4;
const PAD_COLOR = '#9bd4ff';
const HOVER_COLOR = '#ffffff';
const HIGHLIGHT_COLOR = '#4dd8ff';
const PAD_IDLE_OPACITY = 0.72;
const PAD_HOVER_OPACITY = 0.96;
const PAD_PENDING_OPACITY = 1;
const WIRE_COLOR = '#d9d9d9';

const _rigidInv = new Matrix4();
const _snapWorld = new Matrix4();
const _localPos = new Vector3();
const _localNormal = new Vector3();

export type WiringTarget =
  | { readonly kind: 'contact'; readonly endpoint: Scene3DContactEndpoint; readonly point: Vector3 }
  | { readonly kind: 'wire'; readonly id: string; readonly point: Vector3 };

type WiringHit =
  | { readonly kind: 'contact'; readonly endpoint: Scene3DContactEndpoint }
  | { readonly kind: 'wire'; readonly id: string };

interface Pad {
  readonly endpoint: Scene3DContactEndpoint;
  readonly marker: Group;
  readonly material: MeshBasicMaterial;
  readonly hit: Mesh;
}

interface Wire {
  readonly connection: Scene3DConnection;
  readonly mesh: Mesh;
  readonly hit: Mesh;
  readonly ribbonSim: RibbonWireSim;
  readonly ribbonGeom: BufferGeometry;
  readonly ribbonHitGeom: BufferGeometry;
  orthoGeom: BufferGeometry | undefined;
  orthoHitGeom: BufferGeometry | undefined;
  ribbonInitialized: boolean;
  hitDirty: boolean;
  lastStart: RibbonAnchor;
  lastEnd: RibbonAnchor;
  key: string;
  attachedFrame: Object3D | undefined;
  readonly attachedInvMatrix: Matrix4;
  attachedLocalKey: string;
}

export interface Anchor {
  readonly position: Vector3;
  readonly normal: Vector3;
  readonly tangent?: Vector3;
}

/** Draws contact pads and wires, and resolves pointer hits to contacts or wires. */
export class WiringLayer {
  readonly root = new Group();
  readonly #pads = new Map<string, Pad>();
  readonly #wires = new Map<string, Wire>();
  readonly #pickables: Object3D[] = [];
  readonly #padRingGeometry = new RingGeometry(PAD_RING_INNER_MM, PAD_RING_OUTER_MM, 24);
  readonly #padDotGeometry = new CircleGeometry(PAD_DOT_RADIUS_MM, 16);
  readonly #hitGeometry = new SphereGeometry(HIT_RADIUS_MM, 8, 6);
  readonly #handleGeometry = new SphereGeometry(1.6, 12, 8);
  readonly #arrowShaft = new CylinderGeometry(0.45, 0.45, ARROW_SHAFT_MM, 8);
  readonly #arrowHead = new ConeGeometry(1.5, ARROW_HEAD_MM, 10);
  readonly #arrowHit = new SphereGeometry(2.4, 8, 6);
  readonly #arrowMaterials = new Map<string, MeshBasicMaterial>();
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
  #style: WireStyle = 'ribbon';
  #floorY = 0;
  #sceneSignature: number | undefined;
  #obstaclesSignature: number | undefined;
  #slots: ReadonlyMap<string, { index: number; count: number }> = new Map();
  #obstacles: readonly {
    readonly instance: string;
    readonly box: Box3;
    readonly partObbs: readonly RibbonObb[];
  }[] = [];
  readonly #handles: Mesh[] = [];
  readonly #segmentHandles: Group[] = [];
  readonly #routePreviews = new Map<string, readonly Vector3[]>();
  #draft: Mesh | undefined;
  #preview:
    { readonly wireId: string; readonly index: number; readonly point: Vector3 } | undefined;

  constructor(private readonly invalidate: () => void) {}

  getStyle(): WireStyle {
    return this.#style;
  }

  setStyle(style: WireStyle): void {
    if (this.#style === style) return;
    this.#style = style;
    for (const wire of this.#wires.values()) {
      this.#detachWire(wire, true);
      wire.key = '';
      wire.ribbonInitialized = false;
      wire.hitDirty = true;
    }
    this.#syncHandles();
    this.invalidate();
  }

  setFloorY(yMm: number): void {
    if (Math.abs(this.#floorY - yMm) < 1e-6) return;
    this.#floorY = yMm;
    for (const wire of this.#wires.values()) {
      this.#detachWire(wire, true);
      wire.key = '';
    }
    this.invalidate();
  }

  setScene(scene: RenderScene, connections: readonly Scene3DConnection[]): void {
    const previousSims = new Map<
      string,
      {
        readonly sim: RibbonWireSim;
        readonly from: Scene3DContactEndpoint;
        readonly to: Scene3DContactEndpoint;
      }
    >();
    if (scene === this.#scene) {
      for (const wire of this.#wires.values()) {
        if (wire.ribbonInitialized && wire.attachedFrame === undefined) {
          previousSims.set(wire.connection.id, {
            sim: wire.ribbonSim,
            from: wire.connection.from,
            to: wire.connection.to,
          });
        }
      }
    }
    this.#scene = scene;
    this.#connections = connections;
    this.#slots = fanSlots(connections);
    this.#sceneSignature = undefined;
    this.#obstaclesSignature = undefined;
    this.#obstacles = [];
    this.#reset();
    this.#buildPads(scene);
    this.#buildWires(connections, previousSims);
    this.#syncHandles();
    this.invalidate();
  }

  setPadsVisible(visible: boolean): void {
    if (this.#padsVisible === visible) return;
    this.#padsVisible = visible;
    for (const pad of this.#pads.values()) {
      pad.marker.visible = visible;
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
    this.#syncHandles();
    this.invalidate();
  }

  /** Moves one waypoint handle without committing it to the document. */
  setWaypointPreview(wireId: string, index: number, point: Vector3): void {
    this.#preview = { wireId, index, point: point.clone() };
    const handle = this.#handles[index];
    if (handle !== undefined) handle.position.copy(point);
    const wire = this.#wires.get(wireId);
    if (wire !== undefined) {
      this.#detachWire(wire, true);
      wire.key = '';
    }
    this.invalidate();
  }

  clearWaypointPreview(): void {
    if (this.#preview === undefined) return;
    const wire = this.#wires.get(this.#preview.wireId);
    if (wire !== undefined) {
      this.#detachWire(wire, true);
      wire.key = '';
    }
    this.#preview = undefined;
    this.#syncHandles();
    this.invalidate();
  }

  pickHandle(
    ray: Raycaster,
  ): { readonly wireId: string; readonly index: number; readonly point: Vector3 } | undefined {
    const hit = ray.intersectObjects(this.#handles, false)[0];
    const handle = hit?.object.userData['wiringHandle'] as
      { readonly wireId: string; readonly index: number } | undefined;
    if (hit === undefined || handle === undefined) return undefined;
    return { ...handle, point: hit.object.position.clone() };
  }

  pickSegmentHandle(ray: Raycaster):
    | {
        readonly wireId: string;
        readonly index: number;
        readonly axis: Vector3;
        readonly point: Vector3;
      }
    | undefined {
    const hit = ray.intersectObjects(this.#segmentHandles, true)[0];
    if (hit === undefined) return undefined;
    let object: Object3D | null = hit.object;
    while (object !== null && object.userData['wiringSegment'] === undefined)
      object = object.parent;
    const data = object?.userData['wiringSegment'] as
      { readonly wireId: string; readonly index: number; readonly axis: Vector3 } | undefined;
    if (data === undefined) return undefined;
    return { ...data, axis: data.axis.clone(), point: hit.point.clone() };
  }

  /** World position and outward normal of a contact, used while drawing a wire. */
  contactAnchor(endpoint: Scene3DContactEndpoint): Anchor | undefined {
    const frame = this.#scene?.contact(endpoint.instance, endpoint.contact);
    if (frame === undefined) return undefined;
    const normal = new Vector3().setFromMatrixColumn(frame.matrixWorld, 2).normalize();
    const rawTangent = new Vector3().setFromMatrixColumn(frame.matrixWorld, 0);
    return {
      position: new Vector3().setFromMatrixPosition(frame.matrixWorld),
      normal,
      tangent: orthogonalTangent(normal, rawTangent),
    };
  }

  /** Instance that owns the `from` side, and therefore the waypoint frame. */
  fromInstance(id: string): string | undefined {
    return this.#connections.find((connection) => connection.id === id)?.from.instance;
  }

  /** Wire segment nearest to a world point, used to insert a corner or pin where the user clicked. */
  insertionIndex(id: string, point: Vector3): number {
    if (this.#style === 'ribbon') {
      const wire = this.#wires.get(id);
      if (wire !== undefined && wire.ribbonInitialized) {
        if (wire.attachedFrame !== undefined) {
          _rigidInv.copy(wire.attachedFrame.matrixWorld).invert();
          _snapWorld.copy(wire.attachedInvMatrix).invert();
          const mapped = _localPos.copy(point).applyMatrix4(_rigidInv).applyMatrix4(_snapWorld);
          return wire.ribbonSim.closestSpanIndex(mapped);
        }
        return wire.ribbonSim.closestSpanIndex(point);
      }
    }
    const connection = this.#connections.find((candidate) => candidate.id === id);
    const owner =
      connection === undefined ? undefined : this.#scene?.instance(connection.from.instance);
    if (connection === undefined || owner === undefined) return 0;
    const points = this.#routePoints(connection, owner);
    let best = { index: 0, distance: Number.POSITIVE_INFINITY };
    for (let index = 0; index < points.length - 1; index += 1) {
      const a = points[index];
      const b = points[index + 1];
      if (a === undefined || b === undefined) continue;
      const distance = new Line3(a, b)
        .closestPointToPoint(point, true, new Vector3())
        .distanceTo(point);
      if (distance < best.distance) best = { index, distance };
    }
    return best.index;
  }

  /** Renders the provisional route while the user is still placing corners. */
  setDraft(input: readonly Vector3[] | Curve<Vector3> | undefined): void {
    const points = Array.isArray(input) ? input : undefined;
    if (input === undefined || (points !== undefined && points.length < 2)) {
      if (this.#draft === undefined) return;
      this.#draft.geometry.dispose();
      this.#draft.removeFromParent();
      this.#draft = undefined;
      this.invalidate();
      return;
    }
    const curve =
      points === undefined ? (input as Curve<Vector3>) : filletPath(points, BEND_RADIUS_MM);
    const segments = points === undefined ? 64 : Math.max(16, points.length * 12);
    const geometry = new TubeGeometry(curve, segments, WIRE_RADIUS_MM, 8, false);
    if (this.#draft === undefined) {
      this.#draft = new Mesh(
        geometry,
        new MeshPhysicalMaterial({
          roughness: 0.38,
          metalness: 0.04,
          clearcoat: 0.45,
          clearcoatRoughness: 0.4,
          transparent: true,
          opacity: 0.78,
        }),
      );
      this.#draft.renderOrder = 2;
      this.root.add(this.#draft);
    } else {
      this.#draft.geometry.dispose();
      this.#draft.geometry = geometry;
    }
    this.invalidate();
  }

  /** Route the editor would create between two contacts without manual corners. */
  autoRoute(from: Scene3DContactEndpoint, to: Scene3DContactEndpoint): Curve<Vector3> | undefined {
    const start = this.contactAnchor(from);
    const end = this.contactAnchor(to);
    if (start === undefined || end === undefined) return undefined;
    if (this.#style === 'ribbon') {
      return this.draftRibbon(start, end, [], from.instance, to.instance);
    }
    return buildWirePath(
      start,
      end,
      `${from.instance}/${from.contact}-${to.instance}/${to.contact}`,
      start.position.distanceTo(end.position),
      this.#obstacles,
      from.instance,
      to.instance,
    );
  }

  /** Smooth relaxed curve for previewing a new ribbon wire before placement completes. */
  draftRibbon(
    from: Anchor,
    to: Anchor,
    waypoints: readonly Vector3[] = [],
    fromInstance?: string,
    toInstance?: string,
  ): Curve<Vector3> {
    if (this.#scene !== undefined && this.#sceneSignature === undefined) {
      this.#scene.root.updateWorldMatrix(true, true);
      this.#sceneSignature = sceneSignature(this.#scene);
      this.#obstacles = obstacleBoxes(this.#scene);
    }
    const { external, self } = splitObstacles(this.#obstacles, fromInstance, toInstance);
    const points = sampleRelaxedRibbon(
      toRibbonAnchor(from),
      toRibbonAnchor(to),
      waypoints,
      external,
      this.#floorY,
      36,
      self,
    );
    return new CatmullRomCurve3(points, false, 'catmullrom', 0.35);
  }

  /** Current unrounded corner polyline of a wire in world space. */
  routeCorners(id: string): Vector3[] | undefined {
    const connection = this.#connections.find((candidate) => candidate.id === id);
    const from = connection === undefined ? undefined : this.contactAnchor(connection.from);
    const to = connection === undefined ? undefined : this.contactAnchor(connection.to);
    const owner =
      connection === undefined ? undefined : this.#scene?.instance(connection.from.instance);
    if (connection === undefined || from === undefined || to === undefined || owner === undefined)
      return undefined;
    const waypoints = (connection.waypoints ?? []).map((waypoint) =>
      new Vector3(...waypoint.positionMm).applyMatrix4(owner.matrixWorld),
    );
    return wireCorners(
      from,
      to,
      connection.id,
      this.#obstacles,
      connection.from.instance,
      connection.to.instance,
      waypoints,
    );
  }

  /** Shows a provisional route for one wire without committing it. */
  setRoutePreview(id: string, points: readonly Vector3[] | undefined): void {
    if (points === undefined) this.#routePreviews.delete(id);
    else
      this.#routePreviews.set(
        id,
        points.map((point) => point.clone()),
      );
    const wire = this.#wires.get(id);
    if (wire !== undefined) wire.key = '';
    this.#syncHandles();
    this.invalidate();
  }

  /** Axis of the segment entering a waypoint, used to constrain handle drags. */
  waypointAxis(id: string, index: number): Vector3 | undefined {
    const connection = this.#connections.find((candidate) => candidate.id === id);
    const owner =
      connection === undefined ? undefined : this.#scene?.instance(connection.from.instance);
    const from = connection === undefined ? undefined : this.contactAnchor(connection.from);
    const to = connection === undefined ? undefined : this.contactAnchor(connection.to);
    if (connection === undefined || owner === undefined || from === undefined || to === undefined)
      return undefined;
    const points = [
      from.position.clone().addScaledVector(from.normal, WIRE_STUB_MM),
      ...(connection.waypoints ?? []).map((waypoint) =>
        new Vector3(...waypoint.positionMm).applyMatrix4(owner.matrixWorld),
      ),
      to.position.clone().addScaledVector(to.normal, WIRE_STUB_MM),
    ];
    const before = points[index];
    const point = points[index + 1];
    if (before === undefined || point === undefined) return undefined;
    const delta = new Vector3().subVectors(point, before);
    const x = Math.abs(delta.x);
    const y = Math.abs(delta.y);
    const z = Math.abs(delta.z);
    if (x >= y && x >= z) return new Vector3(Math.sign(delta.x) || 1, 0, 0);
    if (y >= z) return new Vector3(0, Math.sign(delta.y) || 1, 0);
    return new Vector3(0, 0, Math.sign(delta.z) || 1);
  }

  #routePoints(connection: Scene3DConnection, owner: Object3D): Vector3[] {
    const points: Vector3[] = [];
    const from = this.contactAnchor(connection.from);
    const to = this.contactAnchor(connection.to);
    if (from !== undefined) points.push(from.position);
    for (const waypoint of connection.waypoints ?? [])
      points.push(new Vector3(...waypoint.positionMm).applyMatrix4(owner.matrixWorld));
    if (to !== undefined) points.push(to.position);
    return points;
  }

  /** Converts a world point into the instance root frame used by waypoints. */
  toLocal(instanceId: string, point: Vector3): readonly [number, number, number] | undefined {
    const owner = this.#scene?.instance(instanceId);
    if (owner === undefined) return undefined;
    const local = point.clone().applyMatrix4(owner.matrixWorld.clone().invert());
    return [local.x, local.y, local.z];
  }

  #syncHandles(): void {
    this.#clearHandles();
    const scene = this.#scene;
    const id = this.#selectedWire;
    if (scene === undefined || id === undefined) return;
    const connection = this.#connections.find((candidate) => candidate.id === id);
    if (connection === undefined) return;
    const owner = scene.instance(connection.from.instance);
    if (owner === undefined) return;
    const preview = this.#routePreviews.get(id);
    if (preview === undefined) {
      for (const [index, waypoint] of (connection.waypoints ?? []).entries()) {
        const handle = new Mesh(
          this.#handleGeometry,
          new MeshBasicMaterial({
            color: HIGHLIGHT_COLOR,
            depthTest: false,
            depthWrite: false,
            toneMapped: false,
          }),
        );
        handle.position.copy(new Vector3(...waypoint.positionMm).applyMatrix4(owner.matrixWorld));
        handle.renderOrder = 3;
        handle.userData['wiringHandle'] = { wireId: id, index };
        this.root.add(handle);
        this.#handles.push(handle);
      }
    }
    if (this.#style === 'ribbon') return;
    const corners = preview ?? this.routeCorners(id);
    if (corners === undefined) return;
    if (preview !== undefined) {
      for (let index = 2; index < corners.length - 2; index += 1) {
        const point = corners[index];
        if (point === undefined) continue;
        const handle = new Mesh(
          this.#handleGeometry,
          new MeshBasicMaterial({
            color: HIGHLIGHT_COLOR,
            depthTest: false,
            depthWrite: false,
            toneMapped: false,
          }),
        );
        handle.position.copy(point);
        handle.renderOrder = 3;
        handle.userData['wiringHandle'] = { wireId: id, index: index - 2 };
        this.root.add(handle);
        this.#handles.push(handle);
      }
    }
    for (let index = 1; index < corners.length - 2; index += 1) {
      const a = corners[index];
      const b = corners[index + 1];
      if (a === undefined || b === undefined) continue;
      const direction = segmentAxis(a, b);
      if (direction === undefined) continue;
      const midpoint = a.clone().add(b).multiplyScalar(0.5);
      for (const axisName of ROUTE_AXES) {
        if (axisName === direction) continue;
        const axis = axisVector(axisName);
        if (axis === undefined) continue;
        const arrow = this.#buildArrow(axis, AXIS_COLORS[axisName]);
        arrow.position.copy(midpoint);
        arrow.userData['wiringSegment'] = { wireId: id, index, axis: axis.clone() };
        this.root.add(arrow);
        this.#segmentHandles.push(arrow);
      }
    }
  }

  #buildArrow(axis: Vector3, color: string): Group {
    const group = new Group();
    let material = this.#arrowMaterials.get(color);
    if (material === undefined) {
      material = new MeshBasicMaterial({
        color,
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
      });
      this.#arrowMaterials.set(color, material);
    }
    const shaft = new Mesh(this.#arrowShaft, material);
    shaft.position.y = ARROW_GAP_MM + ARROW_SHAFT_MM / 2;
    shaft.renderOrder = 3;
    const head = new Mesh(this.#arrowHead, material);
    head.position.y = ARROW_GAP_MM + ARROW_SHAFT_MM + ARROW_HEAD_MM / 2;
    head.renderOrder = 3;
    const hit = new Mesh(this.#arrowHit, this.#quiet);
    hit.position.y = ARROW_GAP_MM + (ARROW_SHAFT_MM + ARROW_HEAD_MM) / 2;
    group.add(shaft, head, hit);
    group.quaternion.setFromUnitVectors(new Vector3(0, 1, 0), axis);
    return group;
  }

  #clearHandles(): void {
    for (const handle of this.#handles) {
      (handle.material as MeshBasicMaterial).dispose();
      handle.removeFromParent();
    }
    this.#handles.length = 0;
    for (const handle of this.#segmentHandles) handle.removeFromParent();
    this.#segmentHandles.length = 0;
  }

  /** Updates wire geometry (and advances ribbon physics) when endpoints move. Returns whether any ribbon is still settling. */
  update(dtSec = 1 / 60, cameraQuaternion?: Quaternion, matricesUpdated = false): boolean {
    const scene = this.#scene;
    if (scene === undefined) return false;
    if (!matricesUpdated) scene.root.updateWorldMatrix(true, true);
    if (this.#padsVisible) {
      for (const pad of this.#pads.values()) {
        const frame = scene.contact(pad.endpoint.instance, pad.endpoint.contact);
        if (frame === undefined) continue;
        const origin = new Vector3().setFromMatrixPosition(frame.matrixWorld);
        const normal = new Vector3().setFromMatrixColumn(frame.matrixWorld, 2).normalize();
        pad.marker.position.copy(origin).addScaledVector(normal, PAD_LIFT_MM);
        if (cameraQuaternion !== undefined) {
          pad.marker.quaternion.copy(cameraQuaternion);
        } else {
          pad.marker.quaternion.setFromRotationMatrix(frame.matrixWorld);
        }
        pad.hit.position.copy(origin);
        pad.hit.quaternion.copy(pad.marker.quaternion);
      }
    }
    const slots = this.#slots;
    const signature = sceneSignature(scene);
    if (signature !== this.#sceneSignature) {
      this.#sceneSignature = signature;
      if (this.#selectedWire !== undefined) this.#syncHandles();
    }
    const ensureObstacles = () => {
      if (this.#obstaclesSignature !== signature) {
        this.#obstaclesSignature = signature;
        this.#obstacles = obstacleBoxes(scene);
      }
    };

    let cachedRigidFrame: Object3D | undefined;
    let anyAwake = false;
    for (const wire of this.#wires.values()) {
      const from = anchor(scene, wire.connection.from, wire.connection.id, slots);
      const to = anchor(scene, wire.connection.to, wire.connection.id, slots);
      const visible =
        from !== undefined &&
        to !== undefined &&
        from.position.distanceToSquared(to.position) > 1e-6;
      wire.mesh.visible = visible;
      if (!visible || from === undefined || to === undefined) continue;

      const owner = scene.instance(wire.connection.from.instance);
      const preview = this.#routePreviews.get(wire.connection.id);
      const hasPreview = preview !== undefined || this.#preview?.wireId === wire.connection.id;
      const waypoints = (wire.connection.waypoints ?? []).map((waypoint, index) => {
        const point = new Vector3(...waypoint.positionMm);
        if (owner !== undefined) point.applyMatrix4(owner.matrixWorld);
        if (this.#preview?.wireId === wire.connection.id && this.#preview.index === index)
          point.copy(this.#preview.point);
        return point;
      });

      const rigidFrame = hasPreview
        ? undefined
        : scene.sharedRigidFrame(wire.connection.from, wire.connection.to);
      let localKey = '';
      if (rigidFrame !== undefined) {
        if (cachedRigidFrame !== rigidFrame) {
          cachedRigidFrame = rigidFrame;
          _rigidInv.copy(rigidFrame.matrixWorld).invert();
        }
        const lf = round(_localPos.copy(from.position).applyMatrix4(_rigidInv));
        const ln = round(_localNormal.copy(from.normal).transformDirection(_rigidInv));
        const lt = round(_localPos.copy(to.position).applyMatrix4(_rigidInv));
        const ltn = round(_localNormal.copy(to.normal).transformDirection(_rigidInv));
        const lwp =
          waypoints.length === 0
            ? ''
            : `|${waypoints.map((wp) => round(_localPos.copy(wp).applyMatrix4(_rigidInv))).join(';')}`;
        localKey = `${lf}|${ln}|${lt}|${ltn}${lwp}`;
      }

      const rigidReady =
        rigidFrame !== undefined &&
        wire.attachedFrame === rigidFrame &&
        localKey === wire.attachedLocalKey &&
        (this.#style === 'ribbon'
          ? wire.ribbonInitialized && !wire.ribbonSim.isAwake
          : wire.orthoGeom !== undefined);

      if (rigidReady) {
        wire.mesh.matrixAutoUpdate = false;
        wire.mesh.matrix.multiplyMatrices(rigidFrame.matrixWorld, wire.attachedInvMatrix);
        wire.mesh.matrixWorld.copy(wire.mesh.matrix);
        wire.mesh.matrixWorldNeedsUpdate = false;
        wire.hit.matrixAutoUpdate = false;
        wire.hit.matrix.copy(wire.mesh.matrix);
        wire.hit.matrixWorld.copy(wire.mesh.matrix);
        wire.hit.matrixWorldNeedsUpdate = false;
        continue;
      }

      if (wire.attachedFrame !== undefined) {
        this.#detachWire(wire, true);
      }

      const key = `${round(from.position)}|${round(from.normal)}|${round(to.position)}|${round(to.normal)}|${waypoints.map(round).join(';')}${preview === undefined ? '' : `|preview:${preview.map(round).join(';')}`}`;

      if (this.#style === 'ribbon' && preview === undefined) {
        const ribbonStart = toRibbonAnchor(from);
        const ribbonEnd = toRibbonAnchor(to);
        wire.lastStart = ribbonStart;
        wire.lastEnd = ribbonEnd;

        const changed = key !== wire.key || !wire.ribbonInitialized;
        const needSplit = changed || wire.ribbonSim.isAwake;
        if (needSplit) ensureObstacles();
        const split = needSplit
          ? splitObstacles(
              this.#obstacles,
              wire.connection.from.instance,
              wire.connection.to.instance,
            )
          : undefined;
        let geomDirty = false;
        if (changed && split !== undefined) {
          wire.key = key;
          if (!wire.ribbonInitialized) {
            wire.ribbonSim.initialize(
              ribbonStart,
              ribbonEnd,
              waypoints,
              split.external,
              this.#floorY,
              split.self,
            );
            wire.ribbonInitialized = true;
          } else {
            wire.ribbonSim.setAnchors(
              ribbonStart,
              ribbonEnd,
              waypoints,
              split.external,
              this.#floorY,
              split.self,
            );
          }
          if (wire.mesh.geometry !== wire.ribbonGeom) {
            wire.mesh.geometry = wire.ribbonGeom;
          }
          if (wire.hit.geometry !== wire.ribbonHitGeom) {
            wire.hit.geometry = wire.ribbonHitGeom;
          }
          geomDirty = true;
          wire.hitDirty = true;
        }

        const awake =
          wire.ribbonSim.isAwake && split !== undefined
            ? wire.ribbonSim.step(dtSec, split.external, this.#floorY, split.self)
            : false;

        if (awake) {
          anyAwake = true;
          geomDirty = true;
          wire.hitDirty = true;
        }
        if (geomDirty) {
          updateRibbonBufferGeometry(
            wire.ribbonGeom,
            wire.ribbonSim.nodes,
            ribbonStart,
            ribbonEnd,
            RIBBON_HALF_WIDTH_MM,
            RIBBON_HALF_THICKNESS_MM,
          );
        }
        if (!awake && wire.hitDirty) {
          updateRibbonBufferGeometry(
            wire.ribbonHitGeom,
            wire.ribbonSim.nodes,
            ribbonStart,
            ribbonEnd,
            RIBBON_PICK_RADIUS_MM,
            RIBBON_PICK_RADIUS_MM,
          );
          wire.hitDirty = false;
        }
        if (wire.ribbonInitialized && !awake && rigidFrame !== undefined) {
          if (cachedRigidFrame !== rigidFrame) {
            cachedRigidFrame = rigidFrame;
            _rigidInv.copy(rigidFrame.matrixWorld).invert();
          }
          wire.attachedFrame = rigidFrame;
          wire.attachedInvMatrix.copy(_rigidInv);
          wire.attachedLocalKey = localKey;
        }
        continue;
      }

      if (key !== wire.key) {
        wire.key = key;
        ensureObstacles();
        const distance = from.position.distanceTo(to.position);
        const route =
          preview === undefined
            ? buildWirePath(
                from,
                to,
                wire.connection.id,
                distance,
                this.#obstacles,
                wire.connection.from.instance,
                wire.connection.to.instance,
                waypoints,
              )
            : filletPath(preview, Math.min(BEND_RADIUS_MM, Math.max(0.8, distance * 0.03)));
        const length = route.getLength();
        const nextOrthoGeom = new TubeGeometry(
          route,
          Math.max(10, Math.ceil(length / 1.6)),
          WIRE_RADIUS_MM,
          8,
          false,
        );
        wire.orthoGeom?.dispose();
        wire.orthoGeom = nextOrthoGeom;
        wire.mesh.geometry = nextOrthoGeom;

        const nextOrthoHitGeom = new TubeGeometry(
          route,
          Math.max(6, Math.ceil(length / 3)),
          WIRE_PICK_RADIUS_MM,
          6,
          false,
        );
        wire.orthoHitGeom?.dispose();
        wire.orthoHitGeom = nextOrthoHitGeom;
        wire.hit.geometry = nextOrthoHitGeom;
      }
      if (rigidFrame !== undefined && preview === undefined && wire.orthoGeom !== undefined) {
        if (cachedRigidFrame !== rigidFrame) {
          cachedRigidFrame = rigidFrame;
          _rigidInv.copy(rigidFrame.matrixWorld).invert();
        }
        wire.attachedFrame = rigidFrame;
        wire.attachedInvMatrix.copy(_rigidInv);
        wire.attachedLocalKey = localKey;
      }
    }

    return anyAwake;
  }

  #detachWire(wire: Wire, resetRibbon: boolean): void {
    if (wire.attachedFrame === undefined) return;
    wire.attachedFrame = undefined;
    wire.attachedLocalKey = '';
    for (const object of [wire.mesh, wire.hit]) {
      object.matrixAutoUpdate = true;
      object.position.set(0, 0, 0);
      object.quaternion.set(0, 0, 0, 1);
      object.scale.set(1, 1, 1);
      object.updateMatrix();
      object.updateMatrixWorld(true);
    }
    if (resetRibbon) {
      wire.ribbonInitialized = false;
      wire.key = '';
    }
  }

  #paintPads(): void {
    for (const pad of this.#pads.values()) {
      const state = padState(pad.endpoint, this.#pending, this.#hover);
      pad.material.color.set(state.color);
      pad.material.opacity = state.opacity;
      pad.marker.scale.setScalar(state.scale);
    }
  }

  pick(ray: Raycaster): WiringTarget | undefined {
    if (this.#style === 'ribbon') {
      for (const wire of this.#wires.values()) {
        if (!wire.mesh.visible || !wire.ribbonInitialized || !wire.hitDirty) continue;
        updateRibbonBufferGeometry(
          wire.ribbonHitGeom,
          wire.ribbonSim.nodes,
          wire.lastStart,
          wire.lastEnd,
          RIBBON_PICK_RADIUS_MM,
          RIBBON_PICK_RADIUS_MM,
        );
        wire.hitDirty = false;
      }
    }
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
        const state = padState(endpoint, this.#pending, this.#hover);
        const material = new MeshBasicMaterial({
          color: state.color,
          transparent: true,
          opacity: state.opacity,
          side: DoubleSide,
          depthTest: false,
          depthWrite: false,
          toneMapped: false,
        });
        const marker = new Group();
        marker.visible = this.#padsVisible;
        marker.renderOrder = 3;
        marker.scale.setScalar(state.scale);

        const wiringHit = { kind: 'contact', endpoint } satisfies WiringHit;
        const ring = new Mesh(this.#padRingGeometry, material);
        ring.renderOrder = 3;
        ring.userData['wiring'] = wiringHit;
        const dot = new Mesh(this.#padDotGeometry, material);
        dot.renderOrder = 3;
        dot.userData['wiring'] = wiringHit;
        marker.add(ring, dot);

        const hit = new Mesh(this.#hitGeometry, this.#quiet);
        hit.visible = this.#padsVisible;
        hit.userData['wiring'] = wiringHit;
        this.root.add(marker, hit);
        this.#pads.set(contactKey(instanceId, contact.id), { endpoint, marker, material, hit });
        this.#pickables.push(ring, dot, hit);
      }
    }
  }

  #buildWires(
    connections: readonly Scene3DConnection[],
    previousSims: ReadonlyMap<
      string,
      {
        readonly sim: RibbonWireSim;
        readonly from: Scene3DContactEndpoint;
        readonly to: Scene3DContactEndpoint;
      }
    > = new Map(),
  ): void {
    const emptyAnchor: RibbonAnchor = {
      position: new Vector3(),
      normal: new Vector3(0, 1, 0),
      tangent: new Vector3(1, 0, 0),
    };
    for (const connection of connections) {
      const ribbonGeom = createRibbonBufferGeometry(48, 12);
      const ribbonHitGeom = createRibbonBufferGeometry(20, 6);
      const mesh = new Mesh(
        ribbonGeom,
        new MeshPhysicalMaterial({
          roughness: 0.42,
          metalness: 0.03,
          clearcoat: 0.35,
          clearcoatRoughness: 0.45,
        }),
      );
      mesh.userData['wiring'] = { kind: 'wire', id: connection.id } satisfies WiringHit;
      const hit = new Mesh(ribbonHitGeom, this.#quiet);
      hit.userData['wiring'] = { kind: 'wire', id: connection.id } satisfies WiringHit;
      this.root.add(mesh, hit);

      const prev = previousSims.get(connection.id);
      const preserve =
        prev !== undefined &&
        sameEndpoint(prev.from, connection.from) &&
        sameEndpoint(prev.to, connection.to);
      const wire: Wire = {
        connection,
        mesh,
        hit,
        ribbonSim: preserve ? prev.sim : new RibbonWireSim(),
        ribbonGeom,
        ribbonHitGeom,
        orthoGeom: undefined,
        orthoHitGeom: undefined,
        ribbonInitialized: preserve,
        hitDirty: true,
        lastStart: emptyAnchor,
        lastEnd: emptyAnchor,
        key: '',
        attachedFrame: undefined,
        attachedInvMatrix: new Matrix4(),
        attachedLocalKey: '',
      };
      paintWire(wire, connection.id === this.#selectedWire);
      this.#wires.set(connection.id, wire);
      this.#pickables.push(mesh, hit);
    }
  }

  #reset(): void {
    for (const pad of this.#pads.values()) {
      pad.material.dispose();
      pad.marker.removeFromParent();
      pad.hit.removeFromParent();
    }
    for (const wire of this.#wires.values()) {
      wire.ribbonGeom.dispose();
      wire.ribbonHitGeom.dispose();
      wire.orthoGeom?.dispose();
      wire.orthoHitGeom?.dispose();
      (wire.mesh.material as MeshPhysicalMaterial).dispose();
      wire.mesh.removeFromParent();
      wire.hit.removeFromParent();
    }
    this.#pads.clear();
    this.#wires.clear();
    this.#pickables.length = 0;
    this.#routePreviews.clear();
    this.#clearHandles();
    if (this.#draft !== undefined) {
      this.#draft.geometry.dispose();
      (this.#draft.material as MeshPhysicalMaterial).dispose();
      this.#draft.removeFromParent();
      this.#draft = undefined;
    }
  }

  dispose(): void {
    this.#reset();
    this.#padRingGeometry.dispose();
    this.#padDotGeometry.dispose();
    this.#hitGeometry.dispose();
    this.#handleGeometry.dispose();
    this.#arrowShaft.dispose();
    this.#arrowHead.dispose();
    this.#arrowHit.dispose();
    for (const material of this.#arrowMaterials.values()) material.dispose();
    this.#arrowMaterials.clear();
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

function padState(
  endpoint: Scene3DContactEndpoint,
  pending: Scene3DContactEndpoint | undefined,
  hover: Scene3DContactEndpoint | undefined,
): { readonly color: string; readonly opacity: number; readonly scale: number } {
  if (sameEndpoint(endpoint, pending)) {
    return { color: HIGHLIGHT_COLOR, opacity: PAD_PENDING_OPACITY, scale: 1.32 };
  }
  if (sameEndpoint(endpoint, hover)) {
    return { color: HOVER_COLOR, opacity: PAD_HOVER_OPACITY, scale: 1.22 };
  }
  return { color: PAD_COLOR, opacity: PAD_IDLE_OPACITY, scale: 1 };
}

function paintWire(wire: Wire, highlight: boolean): void {
  const material = wire.mesh.material as MeshPhysicalMaterial;
  material.color.set(highlight ? HIGHLIGHT_COLOR : (wire.connection.color ?? WIRE_COLOR));
  material.emissive.set(highlight ? '#2b6f86' : '#000000');
}

export function buildWirePath(
  from: Anchor,
  to: Anchor,
  connectionId: string,
  distance: number,
  obstacles: readonly { readonly instance: string; readonly box: Box3 }[],
  fromInstance: string,
  toInstance: string,
  waypoints: readonly Vector3[] = [],
): Curve<Vector3> {
  const radius = Math.min(BEND_RADIUS_MM, Math.max(0.8, distance * 0.03));
  return filletPath(
    wireCorners(from, to, connectionId, obstacles, fromInstance, toInstance, waypoints),
    radius,
  );
}

/** Unrounded orthogonal polyline from pad to pad, including both contact stubs. */
export function wireCorners(
  from: Anchor,
  to: Anchor,
  connectionId: string,
  obstacles: readonly { readonly instance: string; readonly box: Box3 }[],
  fromInstance: string,
  toInstance: string,
  waypoints: readonly Vector3[] = [],
): Vector3[] {
  const start = from.position.clone().addScaledVector(from.normal, WIRE_STUB_MM);
  const end = to.position.clone().addScaledVector(to.normal, WIRE_STUB_MM);
  const corners: Vector3[] = [from.position, start];
  if (waypoints.length > 0) {
    let cursor = start;
    for (const waypoint of waypoints) {
      const target = snapSmallOffsets(cursor, waypoint);
      corners.push(...orthogonalLegs(cursor, target));
      cursor = target;
    }
    corners.push(...orthogonalLegs(cursor, end), to.position.clone());
    return corners;
  }
  const boxes = obstacles
    .filter(({ instance }) => instance !== fromInstance && instance !== toInstance)
    .map(({ box }) => box);
  const height = routeHeight(start, end, boxes, connectionId);
  corners.push(
    new Vector3(start.x, height, start.z),
    horizontalElbow(start, end, height),
    new Vector3(end.x, height, end.z),
    end,
    to.position.clone(),
  );
  return corners;
}

/** Folds offset components below the minimum plane width into the previous segment. */
export function snapSmallOffsets(from: Vector3, to: Vector3): Vector3 {
  const snapped = to.clone();
  const axes: ('x' | 'y' | 'z')[] = ['x', 'y', 'z'];
  for (const axis of axes)
    if (Math.abs(snapped[axis] - from[axis]) < MIN_PLANE_MM) snapped[axis] = from[axis];
  return snapped;
}

const ROUTE_AXES = ['x', 'y', 'z'] as const;
export type RouteAxis = (typeof ROUTE_AXES)[number];

function axisVector(axis: RouteAxis | undefined): Vector3 | undefined {
  if (axis === undefined) return undefined;
  return new Vector3(axis === 'x' ? 1 : 0, axis === 'y' ? 1 : 0, axis === 'z' ? 1 : 0);
}

/** Axis of a single-axis segment, or undefined when it is not axis aligned. */
export function segmentAxis(a: Vector3, b: Vector3): RouteAxis | undefined {
  for (const axis of ROUTE_AXES) {
    if (Math.abs(b[axis] - a[axis]) < 1e-6) continue;
    const others = ROUTE_AXES.filter((name) => name !== axis);
    return others.every((name) => Math.abs(b[name] - a[name]) < 1e-6) ? axis : undefined;
  }
  return undefined;
}

/** Moves one segment sideways, inserting elbows so the whole route stays orthogonal. */
export function shiftSegment(
  corners: readonly Vector3[],
  index: number,
  axis: RouteAxis,
  delta: number,
): Vector3[] | undefined {
  const a = corners[index];
  const b = corners[index + 1];
  if (a === undefined || b === undefined || !Number.isFinite(delta)) return undefined;
  if (index <= 0 || index >= corners.length - 2) return undefined;
  const direction = segmentAxis(a, b);
  if (direction === undefined || direction === axis) return undefined;
  const movedA = a.clone();
  const movedB = b.clone();
  movedA[axis] += delta;
  movedB[axis] += delta;
  const points: Vector3[] = corners.slice(0, index).map((point) => point.clone());
  const beforeAxis =
    index > 0 && corners[index - 1] !== undefined ? segmentAxis(corners[index - 1]!, a) : undefined;
  if (beforeAxis !== axis) points.push(a.clone());
  points.push(movedA, movedB);
  const after = corners[index + 2];
  const afterAxis = after === undefined ? undefined : segmentAxis(b, after);
  if (afterAxis !== axis) points.push(b.clone());
  points.push(...corners.slice(index + 2).map((point) => point.clone()));
  const result: Vector3[] = [];
  for (const point of points) {
    const last = result.at(-1);
    if (last === undefined || last.distanceToSquared(point) > 1e-6) result.push(point);
  }
  for (let segment = 0; segment < result.length - 1; segment += 1)
    if (segmentAxis(result[segment]!, result[segment + 1]!) === undefined) return undefined;
  return result;
}

/** Axis-aligned legs reaching `to`, excluding the start point. */
export function orthogonalLegs(from: Vector3, to: Vector3, first?: Vector3): Vector3[] {
  const points: Vector3[] = [];
  const cursor = from.clone();
  if (first !== undefined) {
    const length = Math.max(0, new Vector3().subVectors(to, cursor).dot(first));
    if (length > 0.5) {
      cursor.addScaledVector(first, length);
      points.push(cursor.clone());
    }
  }
  const axes: ('x' | 'y' | 'z')[] = ['x', 'y', 'z'];
  axes.sort((a, b) => Math.abs(to[b] - cursor[b]) - Math.abs(to[a] - cursor[a]));
  for (const axis of axes) {
    if (Math.abs(to[axis] - cursor[axis]) < 1e-6) continue;
    cursor[axis] = to[axis];
    points.push(cursor.clone());
  }
  return points;
}

/** Rises above every obstacle under the horizontal span so right-angle legs stay clear. */
function routeHeight(start: Vector3, end: Vector3, boxes: readonly Box3[], seed: string): number {
  let height = Math.max(start.y, end.y) + ROUTE_HEIGHT_MM;
  const minX = Math.min(start.x, end.x) - WIRE_CLEARANCE_MM;
  const maxX = Math.max(start.x, end.x) + WIRE_CLEARANCE_MM;
  const minZ = Math.min(start.z, end.z) - WIRE_CLEARANCE_MM;
  const maxZ = Math.max(start.z, end.z) + WIRE_CLEARANCE_MM;
  for (const box of boxes) {
    if (box.max.x < minX || box.min.x > maxX || box.max.z < minZ || box.min.z > maxZ) continue;
    if (box.min.y > height + WIRE_CLEARANCE_MM) continue;
    height = Math.max(height, box.max.y + WIRE_CLEARANCE_MM);
  }
  return height + (hash(seed) % 4) * 0.8;
}

/** Picks the first Manhattan leg along the dominant horizontal axis. */
function horizontalElbow(start: Vector3, end: Vector3, height: number): Vector3 {
  return Math.abs(end.x - start.x) >= Math.abs(end.z - start.z)
    ? new Vector3(end.x, height, start.z)
    : new Vector3(start.x, height, end.z);
}

/** Rounds every corner with a quadratic arc, leaving the two ends in place. */
export function filletPath(corners: readonly Vector3[], radius: number): Curve<Vector3> {
  const points: Vector3[] = [];
  for (const corner of corners) {
    const last = points.at(-1);
    if (last === undefined || last.distanceToSquared(corner) > 1e-6) points.push(corner.clone());
  }
  const first = points[0];
  const last = points.at(-1);
  if (first === undefined || last === undefined)
    return new LineCurve3(new Vector3(), new Vector3());
  const path = new CurvePath<Vector3>();
  let cursor = first;
  for (let index = 1; index < points.length - 1; index += 1) {
    const corner = points[index];
    const previous = points[index - 1];
    const next = points[index + 1];
    if (corner === undefined || previous === undefined || next === undefined) continue;
    const inLength = previous.distanceTo(corner);
    const outLength = corner.distanceTo(next);
    const trim = Math.min(radius, inLength / 2, outLength / 2);
    const inDirection = new Vector3().subVectors(corner, previous).normalize();
    const outDirection = new Vector3().subVectors(next, corner).normalize();
    if (inDirection.dot(outDirection) > 0.9995) continue;
    const bendStart = corner.clone().addScaledVector(inDirection, -trim);
    const bendEnd = corner.clone().addScaledVector(outDirection, trim);
    if (cursor.distanceToSquared(bendStart) > 1e-6)
      path.add(new LineCurve3(cursor.clone(), bendStart));
    path.add(new QuadraticBezierCurve3(bendStart, corner.clone(), bendEnd));
    cursor = bendEnd;
  }
  if (path.curves.length === 0) return new LineCurve3(first.clone(), last.clone());
  if (cursor.distanceToSquared(last) > 1e-6) path.add(new LineCurve3(cursor.clone(), last.clone()));
  return path;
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
  for (const [id, placement] of scene.placements) {
    const object = scene.instance(id);
    if (object === undefined) continue;
    for (let index = 0; index < id.length; index += 1)
      result = Math.imul(result ^ id.charCodeAt(index), 16777619);
    for (const value of object.matrixWorld.elements)
      result = Math.imul(result ^ Math.round(value * 10), 16777619);
    for (const body of placement.bodies) {
      const frame = scene.frame(id, body.id);
      if (frame === undefined) continue;
      for (const value of frame.matrixWorld.elements)
        result = Math.imul(result ^ Math.round(value * 10), 16777619);
    }
  }
  return result >>> 0;
}

function expandPartObb(obb: RibbonObb, marginMm: number): RibbonObb {
  const localBox = obb.localBox.clone();
  localBox.min.x -= marginMm / obb.axisScale[0];
  localBox.max.x += marginMm / obb.axisScale[0];
  localBox.min.y -= marginMm / obb.axisScale[1];
  localBox.max.y += marginMm / obb.axisScale[1];
  localBox.min.z -= marginMm / obb.axisScale[2];
  localBox.max.z += marginMm / obb.axisScale[2];
  const worldAabb = obb.worldAabb.clone().expandByScalar(marginMm);
  return {
    localBox,
    matrixWorld: obb.matrixWorld,
    invMatrixWorld: obb.invMatrixWorld,
    axisScale: obb.axisScale,
    worldAabb,
  };
}

function obstacleBoxes(scene: RenderScene): readonly {
  readonly instance: string;
  readonly box: Box3;
  readonly partObbs: readonly RibbonObb[];
}[] {
  const boxes: { instance: string; box: Box3; partObbs: readonly RibbonObb[] }[] = [];
  const marginMm = RIBBON_HALF_THICKNESS_MM + 0.25;
  for (const [instance] of scene.placements) {
    const object = scene.instance(instance);
    if (object === undefined) continue;
    const rawObbs = scene.instancePartObbs(instance);
    if (rawObbs.length > 0) {
      const union = new Box3();
      for (const part of rawObbs) union.union(part.worldAabb);
      boxes.push({
        instance,
        box: union.expandByScalar(WIRE_CLEARANCE_MM),
        partObbs: rawObbs.map((part) => expandPartObb(part, marginMm)),
      });
    }
  }
  return boxes;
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

function orthogonalTangent(normal: Vector3, rawTangent?: Vector3): Vector3 {
  const out = (rawTangent ?? new Vector3(1, 0, 0)).clone();
  out.addScaledVector(normal, -out.dot(normal));
  if (out.lengthSq() < 1e-6) {
    out.set(Math.abs(normal.x) < 0.9 ? 1 : 0, Math.abs(normal.x) < 0.9 ? 0 : 1, 0);
    out.addScaledVector(normal, -out.dot(normal));
  }
  return out.normalize();
}

function toRibbonAnchor(anchor: Anchor): RibbonAnchor {
  const normal = anchor.normal.clone().normalize();
  return {
    position: anchor.position.clone(),
    normal,
    tangent: orthogonalTangent(normal, anchor.tangent),
  };
}

function splitObstacles(
  obstacles: readonly {
    readonly instance: string;
    readonly box: Box3;
    readonly partObbs: readonly RibbonObb[];
  }[],
  fromInstance?: string,
  toInstance?: string,
): { readonly external: RibbonObb[]; readonly self: RibbonObb[] } {
  const external: RibbonObb[] = [];
  const self: RibbonObb[] = [];
  for (const item of obstacles) {
    if (item.instance === fromInstance || item.instance === toInstance) {
      self.push(...item.partObbs);
    } else {
      external.push(...item.partObbs);
    }
  }
  return { external, self };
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
    const normal = new Vector3(0, 1, 0);
    return {
      position: new Vector3().setFromMatrixPosition(root.matrixWorld),
      normal,
      tangent: new Vector3(1, 0, 0),
    };
  }
  const position = new Vector3().setFromMatrixPosition(frame.matrixWorld);
  const normal = new Vector3().setFromMatrixColumn(frame.matrixWorld, 2).normalize();
  const tangent = orthogonalTangent(
    normal,
    new Vector3().setFromMatrixColumn(frame.matrixWorld, 0),
  );
  const slot = slots.get(`${contactKey(endpoint.instance, endpoint.contact)}|${connectionId}`);
  if (slot !== undefined && slot.count > 1) {
    position.addScaledVector(tangent, (slot.index - (slot.count - 1) / 2) * FAN_STEP_MM);
  }
  return { position, normal, tangent };
}

function roundCoord(value: number): string {
  return (Math.abs(value) < 0.005 ? 0 : value).toFixed(2);
}

function round({ x, y, z }: Vector3): string {
  return `${roundCoord(x)},${roundCoord(y)},${roundCoord(z)}`;
}
