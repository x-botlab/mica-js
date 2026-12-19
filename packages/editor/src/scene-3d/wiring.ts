import {
  Box3,
  type BufferGeometry,
  CircleGeometry,
  DoubleSide,
  Group,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  type Quaternion,
  Raycaster,
  RingGeometry,
  SphereGeometry,
  Vector3,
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
  updateRibbonBufferGeometry,
  type RibbonAnchor,
  type RibbonObb,
} from './wire-ribbon';

const PAD_RING_INNER_MM = 0.46;
const PAD_RING_OUTER_MM = 0.66;
const PAD_DOT_RADIUS_MM = 0.17;
const PAD_LIFT_MM = 0.35;
const HIT_RADIUS_MM = 2.2;
const WIRE_RADIUS_MM = 0.55;
const WIRE_CLEARANCE_MM = 2.5;
const DRAFT_LENGTH_SAMPLES = 36;
const DRAFT_RADIAL_SEGMENTS = 8;
const DRAFT_WARMUP_STEPS = 12;
const DRAFT_RELAX_STEPS = 4;
const EMPTY_VECTORS: readonly Vector3[] = [];
export const WIRE_STUB_MM = 2.5;
const FAN_STEP_MM = 2;
const PAD_COLOR = '#9bd4ff';
const HOVER_COLOR = '#ffffff';
const HIGHLIGHT_COLOR = '#4dd8ff';
const PAD_IDLE_OPACITY = 0.72;
const PAD_HOVER_OPACITY = 0.96;
const PAD_PENDING_OPACITY = 1;
const WIRE_COLOR = '#d9d9d9';

const _rigidInv = new Matrix4();
const _rigidDelta = new Matrix4();
const _snapWorld = new Matrix4();
const _localPos = new Vector3();
const _localNormal = new Vector3();
const _pickHit = new Vector3();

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
  readonly fan?: Vector3;
}

export interface WiringElectricalWireStyle {
  readonly color: string;
  readonly emissive?: string;
  readonly emissiveIntensity?: number;
}

export interface WiringElectricalOverlay {
  readonly wireColors: ReadonlyMap<string, WiringElectricalWireStyle>;
  readonly padColors: ReadonlyMap<string, string>;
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
  #electricalOverlay: WiringElectricalOverlay | undefined;
  #floorY = 0;
  #sceneStructureVersion = -1;
  #sceneSignature: number | undefined;
  #obstaclesSignature: number | undefined;
  #slots: ReadonlyMap<string, { index: number; count: number }> = new Map();
  #bows: ReadonlyMap<string, number> = new Map();
  #obstacleByInstance = new Map<
    string,
    {
      readonly sig: number;
      readonly entry:
        | {
            readonly instance: string;
            readonly box: Box3;
            readonly partObbs: readonly RibbonObb[];
          }
        | undefined;
    }
  >();
  #obstacles: readonly {
    readonly instance: string;
    readonly box: Box3;
    readonly partObbs: readonly RibbonObb[];
  }[] = [];
  readonly #handles: Mesh[] = [];
  #draft: Mesh | undefined;
  #draftSim: RibbonWireSim | undefined;
  #draftKey = '';
  #draftSplitKey = '';
  #draftExternal: readonly RibbonObb[] = [];
  #draftSelf: readonly RibbonObb[] = [];
  #preview:
    { readonly wireId: string; readonly index: number; readonly point: Vector3 } | undefined;

  constructor(private readonly invalidate: () => void) {}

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
        if (!wire.ribbonInitialized) continue;
        if (wire.attachedFrame !== undefined) {
          _rigidDelta.multiplyMatrices(wire.attachedFrame.matrixWorld, wire.attachedInvMatrix);
          wire.ribbonSim.transformBy(_rigidDelta);
        }
        previousSims.set(wire.connection.id, {
          sim: wire.ribbonSim,
          from: wire.connection.from,
          to: wire.connection.to,
        });
      }
    }
    if (scene !== this.#scene || scene.structureVersion !== this.#sceneStructureVersion) {
      this.#obstacleByInstance.clear();
      this.#sceneStructureVersion = scene.structureVersion;
    }
    this.#scene = scene;
    this.#connections = connections;
    this.#slots = fanSlots(connections);
    this.#bows = wireLateralBows(connections);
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
    this.#paintWires();
    this.#syncHandles();
    this.invalidate();
  }

  setElectricalOverlay(overlay: WiringElectricalOverlay | undefined): void {
    this.#electricalOverlay = overlay;
    this.#paintWires();
    this.#paintPads();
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

  /** Wire segment nearest to a world point, used to insert a pin where the user clicked. */
  insertionIndex(id: string, point: Vector3): number {
    const wire = this.#wires.get(id);
    if (wire === undefined || !wire.ribbonInitialized) return 0;
    if (wire.attachedFrame !== undefined) {
      _rigidInv.copy(wire.attachedFrame.matrixWorld).invert();
      _snapWorld.copy(wire.attachedInvMatrix).invert();
      const mapped = _localPos.copy(point).applyMatrix4(_rigidInv).applyMatrix4(_snapWorld);
      return wire.ribbonSim.closestSpanIndex(mapped);
    }
    return wire.ribbonSim.closestSpanIndex(point);
  }

  /** Renders the provisional ribbon while the user is placing a wire, reusing one simulation and geometry. */
  updateDraft(
    from: Anchor,
    to: Anchor,
    waypoints: readonly Vector3[] = EMPTY_VECTORS,
    fromInstance?: string,
    toInstance?: string,
  ): void {
    const scene = this.#scene;
    if (scene !== undefined && this.#sceneSignature === undefined) {
      scene.root.updateWorldMatrix(true, true);
      const signature = sceneSignature(scene);
      this.#sceneSignature = signature;
      this.#ensureObstacles(scene, signature);
    }
    const splitKey = `${this.#obstaclesSignature ?? ''}|${fromInstance ?? ''}|${toInstance ?? ''}`;
    if (splitKey !== this.#draftSplitKey) {
      const { external, self } = splitObstacles(this.#obstacles, fromInstance, toInstance);
      this.#draftExternal = external;
      this.#draftSelf = self;
      this.#draftSplitKey = splitKey;
    }
    const key = `${round(from.position)}|${round(from.normal)}|${round(to.position)}|${round(to.normal)}|${waypoints.map(round).join(';')}`;
    if (this.#draft !== undefined && key === this.#draftKey) return;
    this.#draftKey = key;
    const ribbonStart = toRibbonAnchor(from);
    const ribbonEnd = toRibbonAnchor(to);
    if (this.#draft === undefined || this.#draftSim === undefined) {
      const mesh = new Mesh(
        createRibbonBufferGeometry(DRAFT_LENGTH_SAMPLES, DRAFT_RADIAL_SEGMENTS),
        new MeshPhysicalMaterial({
          roughness: 0.38,
          metalness: 0.04,
          clearcoat: 0.45,
          clearcoatRoughness: 0.4,
          transparent: true,
          opacity: 0.78,
        }),
      );
      mesh.renderOrder = 2;
      this.root.add(mesh);
      this.#draft = mesh;
      const sim = new RibbonWireSim();
      sim.initialize(
        ribbonStart,
        ribbonEnd,
        waypoints,
        this.#draftExternal,
        this.#floorY,
        this.#draftSelf,
        0,
        DRAFT_WARMUP_STEPS,
      );
      sim.relax(DRAFT_RELAX_STEPS, this.#draftExternal, this.#floorY, this.#draftSelf);
      this.#draftSim = sim;
    } else {
      const sim = this.#draftSim;
      sim.setAnchors(
        ribbonStart,
        ribbonEnd,
        waypoints,
        this.#draftExternal,
        this.#floorY,
        this.#draftSelf,
        0,
        DRAFT_WARMUP_STEPS,
      );
      sim.relax(DRAFT_RELAX_STEPS, this.#draftExternal, this.#floorY, this.#draftSelf);
    }
    updateRibbonBufferGeometry(
      this.#draft.geometry,
      this.#draftSim.nodes,
      ribbonStart,
      ribbonEnd,
      WIRE_RADIUS_MM,
      WIRE_RADIUS_MM,
    );
  }

  clearDraft(): void {
    if (this.#draft === undefined) return;
    this.#disposeDraft();
    this.invalidate();
  }

  #disposeDraft(): void {
    if (this.#draft === undefined) return;
    this.#draft.geometry.dispose();
    (this.#draft.material as MeshPhysicalMaterial).dispose();
    this.#draft.removeFromParent();
    this.#draft = undefined;
    this.#draftSim = undefined;
    this.#draftKey = '';
    this.#draftSplitKey = '';
    this.#draftExternal = [];
    this.#draftSelf = [];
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

  #clearHandles(): void {
    for (const handle of this.#handles) {
      (handle.material as MeshBasicMaterial).dispose();
      handle.removeFromParent();
    }
    this.#handles.length = 0;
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
      const hasPreview = this.#preview?.wireId === wire.connection.id;
      const connectionWaypoints = wire.connection.waypoints;
      const waypoints =
        connectionWaypoints === undefined || connectionWaypoints.length === 0
          ? (EMPTY_VECTORS as Vector3[])
          : connectionWaypoints.map((waypoint, index) => {
              const point = new Vector3(...waypoint.positionMm);
              if (owner !== undefined) point.applyMatrix4(owner.matrixWorld);
              if (this.#preview?.wireId === wire.connection.id && this.#preview.index === index)
                point.copy(this.#preview.point);
              return point;
            });

      const bow = this.#bows.get(wire.connection.id) ?? 0;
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
        localKey = `${lf}|${ln}|${lt}|${ltn}${lwp}|${bow.toFixed(2)}`;
      }

      const rigidReady =
        rigidFrame !== undefined &&
        wire.attachedFrame === rigidFrame &&
        localKey === wire.attachedLocalKey &&
        wire.ribbonInitialized &&
        !wire.ribbonSim.isAwake;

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
        // Preserve warm ribbon state when an endpoint moves continuously within the same carrier frame.
        this.#detachWire(wire, wire.attachedFrame !== rigidFrame);
      }

      const key = `${round(from.position)}|${round(from.normal)}|${round(to.position)}|${round(to.normal)}|${waypoints.map(round).join(';')}|${bow.toFixed(2)}`;

      const ribbonStart = toRibbonAnchor(from);
      const ribbonEnd = toRibbonAnchor(to);
      wire.lastStart = ribbonStart;
      wire.lastEnd = ribbonEnd;

      const changed = key !== wire.key || !wire.ribbonInitialized;
      const needSplit = changed || wire.ribbonSim.isAwake;
      if (needSplit) this.#ensureObstacles(scene, signature);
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
            bow,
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
            bow,
          );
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
    }

    return anyAwake;
  }

  #ensureObstacles(scene: RenderScene, signature: number): void {
    if (this.#obstaclesSignature === signature) return;
    this.#obstaclesSignature = signature;
    const boxes: {
      readonly instance: string;
      readonly box: Box3;
      readonly partObbs: readonly RibbonObb[];
    }[] = [];
    const marginMm = RIBBON_HALF_THICKNESS_MM + 0.25;
    for (const id of this.#obstacleByInstance.keys()) {
      if (!scene.placements.has(id)) this.#obstacleByInstance.delete(id);
    }
    for (const [instance, placement] of scene.placements) {
      const object = scene.instance(instance);
      if (object === undefined) {
        this.#obstacleByInstance.delete(instance);
        continue;
      }
      const instSig = instanceSignature(scene, instance, object, placement.bodies);
      const cached = this.#obstacleByInstance.get(instance);
      if (cached !== undefined && cached.sig === instSig) {
        if (cached.entry !== undefined) boxes.push(cached.entry);
        continue;
      }
      const rawObbs = scene.instancePartObbs(instance, true);
      let entry:
        | {
            readonly instance: string;
            readonly box: Box3;
            readonly partObbs: readonly RibbonObb[];
          }
        | undefined;
      if (rawObbs.length > 0) {
        const union = new Box3();
        for (const part of rawObbs) union.union(part.worldAabb);
        entry = {
          instance,
          box: union.expandByScalar(WIRE_CLEARANCE_MM),
          partObbs: rawObbs.map((part) => expandPartObb(part, marginMm)),
        };
        boxes.push(entry);
      }
      this.#obstacleByInstance.set(instance, { sig: instSig, entry });
    }
    this.#obstacles = boxes;
  }

  #detachWire(wire: Wire, resetRibbon: boolean): void {
    if (wire.attachedFrame === undefined) return;
    if (!resetRibbon) {
      _rigidDelta.multiplyMatrices(wire.attachedFrame.matrixWorld, wire.attachedInvMatrix);
      wire.ribbonSim.transformBy(_rigidDelta);
    }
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

  #paintWires(): void {
    for (const wire of this.#wires.values()) {
      paintWire(
        wire,
        wire.connection.id === this.#selectedWire,
        this.#electricalOverlay?.wireColors.get(wire.connection.id),
      );
    }
  }

  #paintPads(): void {
    for (const [key, pad] of this.#pads) {
      const state = padState(
        pad.endpoint,
        this.#pending,
        this.#hover,
        this.#electricalOverlay?.padColors.get(key),
      );
      pad.material.color.set(state.color);
      pad.material.opacity = state.opacity;
      pad.marker.scale.setScalar(state.scale);
    }
  }

  pick(ray: Raycaster): WiringTarget | undefined {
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
    const candidates: Object3D[] = [];
    for (const object of this.#pickables) {
      if (!object.visible) continue;
      const target = object.userData['wiring'] as WiringHit | undefined;
      if (target === undefined) continue;
      if (target.kind === 'wire' && object instanceof Mesh) {
        const box = object.geometry.boundingBox;
        if (box !== null && !box.isEmpty() && ray.ray.intersectBox(box, _pickHit) === null) {
          continue;
        }
      }
      candidates.push(object);
    }
    let wireHit: WiringTarget | undefined;
    for (const hit of ray.intersectObjects(candidates, false)) {
      const target = hit.object.userData['wiring'] as WiringHit | undefined;
      if (target === undefined) continue;
      const result = { ...target, point: hit.point.clone() };
      // Contacts win over wires that visually cover them so clicks connect instead of adding corners.
      if (target.kind === 'contact') return result;
      wireHit ??= result;
    }
    return wireHit;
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
        ribbonInitialized: preserve,
        hitDirty: true,
        lastStart: emptyAnchor,
        lastEnd: emptyAnchor,
        key: '',
        attachedFrame: undefined,
        attachedInvMatrix: new Matrix4(),
        attachedLocalKey: '',
      };
      paintWire(
        wire,
        connection.id === this.#selectedWire,
        this.#electricalOverlay?.wireColors.get(connection.id),
      );
      this.#wires.set(connection.id, wire);
      this.#pickables.push(hit);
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
      (wire.mesh.material as MeshPhysicalMaterial).dispose();
      wire.mesh.removeFromParent();
      wire.hit.removeFromParent();
    }
    this.#pads.clear();
    this.#wires.clear();
    this.#pickables.length = 0;
    this.#clearHandles();
    this.#disposeDraft();
  }

  dispose(): void {
    this.#reset();
    this.#padRingGeometry.dispose();
    this.#padDotGeometry.dispose();
    this.#hitGeometry.dispose();
    this.#handleGeometry.dispose();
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
  overlayColor?: string,
): { readonly color: string; readonly opacity: number; readonly scale: number } {
  if (sameEndpoint(endpoint, pending)) {
    return { color: HIGHLIGHT_COLOR, opacity: PAD_PENDING_OPACITY, scale: 1.32 };
  }
  if (sameEndpoint(endpoint, hover)) {
    return { color: overlayColor ?? HOVER_COLOR, opacity: PAD_HOVER_OPACITY, scale: 1.28 };
  }
  if (overlayColor !== undefined) {
    return { color: overlayColor, opacity: 0.94, scale: 1.08 };
  }
  return { color: PAD_COLOR, opacity: PAD_IDLE_OPACITY, scale: 1 };
}

function paintWire(wire: Wire, highlight: boolean, overlay?: WiringElectricalWireStyle): void {
  const material = wire.mesh.material as MeshPhysicalMaterial;
  if (highlight) {
    material.color.set(HIGHLIGHT_COLOR);
    material.emissive.set('#2b6f86');
    material.emissiveIntensity = 1;
    return;
  }
  if (overlay !== undefined) {
    material.color.set(overlay.color);
    material.emissive.set(overlay.emissive ?? '#000000');
    material.emissiveIntensity = overlay.emissiveIntensity ?? 0.35;
    return;
  }
  material.color.set(wire.connection.color ?? WIRE_COLOR);
  material.emissive.set('#000000');
  material.emissiveIntensity = 1;
}

/** Cheap transform signature for one instance and its bodies. */
function instanceSignature(
  scene: RenderScene,
  id: string,
  object: Object3D,
  bodies: readonly { readonly id: string }[],
): number {
  let result = 2166136261;
  for (let index = 0; index < id.length; index += 1)
    result = Math.imul(result ^ id.charCodeAt(index), 16777619);
  for (const value of object.matrixWorld.elements)
    result = Math.imul(result ^ Math.round(value * 10), 16777619);
  for (const body of bodies) {
    const frame = scene.frame(id, body.id);
    if (frame === undefined) continue;
    for (const value of frame.matrixWorld.elements)
      result = Math.imul(result ^ Math.round(value * 10), 16777619);
  }
  return result >>> 0;
}

/** Cheap transform signature so wires re-route when any instance moves. */
function sceneSignature(scene: RenderScene): number {
  let result = 2166136261;
  for (const [id, placement] of scene.placements) {
    const object = scene.instance(id);
    if (object === undefined) continue;
    result = Math.imul(result ^ instanceSignature(scene, id, object, placement.bodies), 16777619);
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

function hashUnitSigned(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i += 1) {
    h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  }
  return ((h >>> 0) / 0xffffffff) * 2 - 1;
}

/**
 * Assigns each wire a deterministic horizontal (XZ) lateral bow so parallel
 * wires between the same instances fan to distinct arcs in 2D top view.
 */
export function wireLateralBows(
  connections: readonly Scene3DConnection[],
): ReadonlyMap<string, number> {
  const grouped = new Map<string, string[]>();
  for (const connection of connections) {
    const a = connection.from.instance;
    const b = connection.to.instance;
    const pairKey = a <= b ? `${a}|${b}` : `${b}|${a}`;
    const list = grouped.get(pairKey);
    if (list === undefined) grouped.set(pairKey, [connection.id]);
    else list.push(connection.id);
  }
  const bows = new Map<string, number>();
  for (const ids of grouped.values()) {
    ids.sort();
    const count = ids.length;
    if (count === 1) {
      const id = ids[0]!;
      const jitter = hashUnitSigned(id);
      const sign = jitter >= 0 ? 1 : -1;
      bows.set(id, sign * (2.5 + Math.abs(jitter) * 2.5));
      continue;
    }
    const step = Math.min(4.2, 40 / (count - 1));
    for (let rank = 0; rank < count; rank += 1) {
      const id = ids[rank]!;
      const lane = (rank - (count - 1) / 2) * step;
      const organic = hashUnitSigned(id) * Math.min(1.1, step * 0.25);
      bows.set(id, lane + organic);
    }
  }
  return bows;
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
    ...(anchor.fan === undefined ? {} : { fan: anchor.fan.clone() }),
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
  const fan =
    slot !== undefined && slot.count > 1
      ? tangent.clone().multiplyScalar((slot.index - (slot.count - 1) / 2) * FAN_STEP_MM)
      : undefined;
  return { position, normal, tangent, ...(fan === undefined ? {} : { fan }) };
}

function roundCoord(value: number): string {
  return (Math.abs(value) < 0.005 ? 0 : value).toFixed(2);
}

function round({ x, y, z }: Vector3): string {
  return `${roundCoord(x)},${roundCoord(y)},${roundCoord(z)}`;
}
