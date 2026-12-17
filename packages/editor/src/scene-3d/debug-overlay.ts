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
  LineDashedMaterial,
  LineLoop,
  LineSegments,
  Matrix4,
  Object3D,
  Points,
  PointsMaterial,
  SphereGeometry,
  Vector3,
  WireframeGeometry,
} from 'three';
import type {
  Scene3DConnection,
  Scene3DEditorDebugLayers,
  Scene3DPose,
} from '@mica-js/document/scene-3d';
import type {
  PhysicsSensorDebugSnapshot,
  PhysicsWorldPoseFrame,
  View3DCameraLens,
  View3DColliderShape,
  View3DRayArray,
} from '@mica-js/sdk/view3d';
import { applyPose, type RenderScene } from './render-scene';

export type DebugOverlayLayers = Scene3DEditorDebugLayers;

const CAMERA_PALETTE = [0xa855f7, 0xec4899, 0x38bdf8, 0x22c55e, 0xf59e0b, 0xfb7185] as const;

export const DEBUG_CAMERA_COLORS: readonly string[] = [
  '#a855f7',
  '#ec4899',
  '#38bdf8',
  '#22c55e',
  '#f59e0b',
  '#fb7185',
];

const MAX_CONTACT_FORCE_ARROWS = 64;
const MAX_FT_FORCE_ARROWS = 32;
const WELD_IDLE_COLOR = 0xf59e0b;
const WELD_ENGAGED_COLOR = 0xfacc15;
const WELD_ATTACHED_COLOR = 0x22c55e;

interface DynamicBufferObject<T extends LineSegments | Points> {
  readonly object: T;
  readonly update: (coords: readonly number[], vertexCount: number) => void;
  readonly clear: () => void;
  readonly dispose: () => void;
}

export class DebugOverlay {
  readonly root = new Group();
  readonly #update: (() => void)[] = [];
  readonly #dispose: (() => void)[] = [];
  readonly #contactItems: Object3D[] = [];
  readonly #colliderItems: Object3D[] = [];
  readonly #jointItems: Object3D[] = [];
  readonly #comGroup = new Group();
  readonly #contactForcesGroup = new Group();
  readonly #rayArrayGroup = new Group();
  readonly #cameraGroup = new Group();
  readonly #magneticGroup = new Group();
  readonly #fieldsAndWeldsGroup = new Group();
  readonly #beaconsAndFtGroup = new Group();

  readonly #comMarkers: {
    readonly key: string;
    readonly frame: Object3D;
    readonly localCom: Vector3;
    readonly marker: LineSegments;
  }[] = [];
  readonly #contactForceArrows: ArrowHelper[] = [];
  readonly #ftForceArrows: ArrowHelper[] = [];
  readonly #cameraMaterials: {
    readonly instanceId: string;
    readonly material: LineBasicMaterial;
  }[] = [];
  readonly #weldMaterials = new Map<string, LineBasicMaterial>();
  readonly #liveRayHitLines: DynamicBufferObject<LineSegments>;
  readonly #liveRayMissLines: DynamicBufferObject<LineSegments>;
  readonly #liveRayHitPoints: DynamicBufferObject<Points>;
  readonly #liveWeldLinks: DynamicBufferObject<LineSegments>;
  readonly #liveWeldPullLinks: DynamicBufferObject<LineSegments>;
  readonly #liveBeaconLosLines: DynamicBufferObject<LineSegments>;
  readonly #liveBeaconNlosLines: DynamicBufferObject<LineSegments>;
  #hasLiveComs = false;
  #selectedInstanceId: string | undefined;

  constructor(source: RenderScene, connections: readonly Scene3DConnection[]) {
    this.root.add(
      this.#comGroup,
      this.#contactForcesGroup,
      this.#rayArrayGroup,
      this.#cameraGroup,
      this.#magneticGroup,
      this.#fieldsAndWeldsGroup,
      this.#beaconsAndFtGroup,
    );

    this.#liveRayHitLines = createDynamicLines(
      new LineBasicMaterial({ color: 0x22d3ee, transparent: true, opacity: 0.78 }),
      128,
    );
    this.#liveRayMissLines = createDynamicLines(
      new LineBasicMaterial({ color: 0x64748b, transparent: true, opacity: 0.22 }),
      128,
    );
    this.#liveRayHitPoints = createDynamicPoints(
      new PointsMaterial({
        color: 0x4ade80,
        size: 5,
        sizeAttenuation: false,
        depthTest: false,
      }),
      64,
    );
    this.#liveRayHitPoints.object.renderOrder = 4;

    this.#liveWeldLinks = createDynamicLines(
      new LineBasicMaterial({ color: 0x22c55e, depthTest: false }),
      16,
    );
    this.#liveWeldLinks.object.renderOrder = 4;
    this.#liveWeldPullLinks = createDynamicLines(
      new LineDashedMaterial({
        color: 0xfacc15,
        dashSize: 8,
        gapSize: 6,
        depthTest: false,
      }),
      16,
      true,
    );
    this.#liveWeldPullLinks.object.renderOrder = 4;

    this.#liveBeaconLosLines = createDynamicLines(
      new LineBasicMaterial({
        color: 0x22c55e,
        transparent: true,
        opacity: 0.95,
        depthTest: false,
      }),
      32,
    );
    this.#liveBeaconLosLines.object.renderOrder = 4;
    this.#liveBeaconNlosLines = createDynamicLines(
      new LineDashedMaterial({
        color: 0xff2d55,
        dashSize: 14,
        gapSize: 8,
        transparent: true,
        opacity: 0.95,
        depthTest: false,
      }),
      32,
      true,
    );
    this.#liveBeaconNlosLines.object.renderOrder = 4;

    this.#rayArrayGroup.add(
      this.#liveRayHitLines.object,
      this.#liveRayMissLines.object,
      this.#liveRayHitPoints.object,
    );
    this.#fieldsAndWeldsGroup.add(this.#liveWeldLinks.object, this.#liveWeldPullLinks.object);
    this.#beaconsAndFtGroup.add(this.#liveBeaconLosLines.object, this.#liveBeaconNlosLines.object);
    this.#dispose.push(
      this.#liveRayHitLines.dispose,
      this.#liveRayMissLines.dispose,
      this.#liveRayHitPoints.dispose,
      this.#liveWeldLinks.dispose,
      this.#liveWeldPullLinks.dispose,
      this.#liveBeaconLosLines.dispose,
      this.#liveBeaconNlosLines.dispose,
    );

    let cameraIndex = 0;
    const contacts = new Map<string, Map<string, Vector3>>();
    for (const placement of source.placements.values()) {
      const { instanceId, bodies, contacts: endpoints, sampleRays, colliders, joints } = placement;
      const positions = new Map<string, Vector3>();
      contacts.set(instanceId, positions);

      for (const endpoint of endpoints) {
        const contactFrame = source.contact(instanceId, endpoint.id);
        const world = new Vector3();
        positions.set(endpoint.id, world);
        if (contactFrame !== undefined) {
          this.#update.push(() => world.setFromMatrixPosition(contactFrame.matrixWorld));
        } else {
          const frame = resolveAttachmentFrame(source, instanceId, endpoint.body);
          if (frame !== undefined) {
            this.#update.push(() =>
              world.set(...endpoint.positionMm).applyMatrix4(frame.matrixWorld),
            );
          }
        }
      }

      for (const ray of sampleRays) {
        const frame = resolveAttachmentFrame(source, instanceId, ray.body);
        if (frame === undefined) continue;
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
        const marker = createCrosshair(6, 0xffd166, 3);
        this.#comGroup.add(marker);
        const localCom = new Vector3(...(body.comMm ?? [0, 0, 0]));
        this.#comMarkers.push({
          key: `${instanceId}\u0000${body.id}`,
          frame,
          localCom,
          marker,
        });
        this.#dispose.push(() => disposeLineObject(marker));
      }

      for (const collider of colliders) {
        const frame = resolveAttachmentFrame(source, instanceId, collider.body);
        if (frame === undefined) continue;
        const wireframe = createColliderWireframe(collider.shape);
        this.root.add(wireframe);
        this.#colliderItems.push(wireframe);
        this.#trackObject(wireframe, frame, collider.pose);
        this.#dispose.push(() => disposeLineObject(wireframe));
      }

      for (const joint of joints) {
        if (joint.kind === 'fixed') continue;
        const frame = source.frame(instanceId, joint.parentBody);
        if (frame === undefined) continue;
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

      for (const arr of placement.rayArrays ?? []) {
        const frame = resolveAttachmentFrame(source, instanceId, arr.body);
        if (frame === undefined || arr.azimuthDeg.length === 0) continue;
        const fan = createRayArrayFan(arr);
        this.#rayArrayGroup.add(fan);
        this.#trackObject(fan, frame, arr.pose);
        this.#dispose.push(() => disposeLineObject(fan));
      }

      for (const cam of placement.cameras ?? []) {
        const frame = resolveAttachmentFrame(source, instanceId, cam.body);
        if (frame === undefined) continue;
        const colorHex = CAMERA_PALETTE[cameraIndex % CAMERA_PALETTE.length]!;
        cameraIndex += 1;
        const material = new LineBasicMaterial({
          color: colorHex,
          transparent: true,
          opacity: 0.9,
        });
        const frustum = createCameraFrustum(
          cam.width,
          cam.height,
          cam.fovDeg ?? 60,
          cam.nearMm ?? 10,
          cam.farMm ?? 1000,
          material,
          cam.lens,
        );
        this.#cameraGroup.add(frustum);
        this.#trackObject(frustum, frame, cam.pose);
        this.#cameraMaterials.push({ instanceId, material });
        this.#dispose.push(() => disposeLineObject(frustum));
      }

      for (const path of placement.magneticPaths ?? []) {
        const frame = resolveAttachmentFrame(source, instanceId, path.body);
        if (frame === undefined || path.pointsMm.length < 2) continue;
        const material = new LineBasicMaterial({ color: 0xf59e0b });
        const geometry = new BufferGeometry();
        const coords: number[] = [];
        for (const [x, y, z] of path.pointsMm) coords.push(x, y, z);
        geometry.setAttribute('position', new Float32BufferAttribute(coords, 3));
        const line = path.closed ? new LineLoop(geometry, material) : new Line(geometry, material);
        line.frustumCulled = false;
        this.#magneticGroup.add(line);
        this.#trackObject(line, frame);
        this.#dispose.push(() => disposeLineObject(line));

        // Add current direction indicator along the longest segment.
        let bestIdx = 0;
        let bestLenSq = -1;
        const segCount = path.closed ? path.pointsMm.length : path.pointsMm.length - 1;
        for (let i = 0; i < segCount; i += 1) {
          const a = path.pointsMm[i]!;
          const b = path.pointsMm[(i + 1) % path.pointsMm.length]!;
          const dx = b[0] - a[0];
          const dy = b[1] - a[1];
          const dz = b[2] - a[2];
          const lSq = dx * dx + dy * dy + dz * dz;
          if (lSq > bestLenSq) {
            bestLenSq = lSq;
            bestIdx = i;
          }
        }
        if (bestLenSq > 1e-4) {
          const pA = path.pointsMm[bestIdx]!;
          const pB = path.pointsMm[(bestIdx + 1) % path.pointsMm.length]!;
          const sign = path.currentA < 0 ? -1 : 1;
          const localDir = new Vector3(
            (pB[0] - pA[0]) * sign,
            (pB[1] - pA[1]) * sign,
            (pB[2] - pA[2]) * sign,
          ).normalize();
          const localMid = new Vector3(
            (pA[0] + pB[0]) * 0.5,
            (pA[1] + pB[1]) * 0.5,
            (pA[2] + pB[2]) * 0.5,
          );
          const worldDir = new Vector3();
          const arrow = new ArrowHelper(new Vector3(0, 0, 1), undefined, 18, 0xfbbf24, 6, 3.5);
          this.#magneticGroup.add(arrow);
          this.#update.push(() => {
            arrow.position.copy(localMid).applyMatrix4(frame.matrixWorld);
            worldDir.copy(localDir).transformDirection(frame.matrixWorld).normalize();
            arrow.setDirection(worldDir);
          });
          this.#dispose.push(() => arrow.dispose());
        }
      }

      for (const magnet of placement.magnets ?? []) {
        const frame = resolveAttachmentFrame(source, instanceId, magnet.body);
        if (frame === undefined) continue;
        const magLen = Math.hypot(...magnet.momentAm2);
        if (magLen < 1e-9) continue;
        const local = new Object3D();
        applyPose(local, magnet.pose);
        const localDir = new Vector3(...magnet.momentAm2)
          .normalize()
          .applyQuaternion(local.quaternion);
        const worldDir = new Vector3();
        const arrowLen = Math.min(40, Math.max(18, magLen * 35));
        const arrow = new ArrowHelper(new Vector3(0, 1, 0), undefined, arrowLen, 0xfb923c, 6, 3.5);
        this.#magneticGroup.add(arrow);
        this.#update.push(() => {
          arrow.position.copy(local.position).applyMatrix4(frame.matrixWorld);
          worldDir.copy(localDir).transformDirection(frame.matrixWorld).normalize();
          arrow.setDirection(worldDir);
        });
        this.#dispose.push(() => arrow.dispose());
      }

      for (const magSensor of placement.magneticSensors ?? []) {
        const frame = resolveAttachmentFrame(source, instanceId, magSensor.body);
        if (frame === undefined) continue;
        const marker = createDiamondMarker(5, 0xfde047);
        this.#magneticGroup.add(marker);
        this.#trackObject(marker, frame, magSensor.pose);
        this.#dispose.push(() => disposeLineObject(marker));
      }

      for (const src of placement.scalarSources ?? []) {
        const frame = resolveAttachmentFrame(source, instanceId, src.body);
        if (frame === undefined) continue;
        const sphere = createWireSphere(src.radiusMm ?? 200, 0xf43f5e, 0.32);
        this.#fieldsAndWeldsGroup.add(sphere);
        this.#trackObject(sphere, frame, src.pose);
        this.#dispose.push(() => disposeLineObject(sphere));

        const core = createCrosshair(6, 0xf43f5e, 2);
        this.#fieldsAndWeldsGroup.add(core);
        this.#trackObject(core, frame, src.pose);
        this.#dispose.push(() => disposeLineObject(core));
      }

      for (const scalarSensor of placement.scalarSensors ?? []) {
        const frame = resolveAttachmentFrame(source, instanceId, scalarSensor.body);
        if (frame === undefined) continue;
        const marker = createCrosshair(5, 0xfb7185, 2);
        this.#fieldsAndWeldsGroup.add(marker);
        this.#trackObject(marker, frame, scalarSensor.pose);
        this.#dispose.push(() => disposeLineObject(marker));
      }

      for (const weld of placement.dynamicWelds ?? []) {
        const frame = resolveAttachmentFrame(source, instanceId, weld.body);
        if (frame === undefined) continue;
        const sphere = createWireSphere(weld.maxDistanceMm ?? 50, WELD_IDLE_COLOR, 0.45);
        this.#fieldsAndWeldsGroup.add(sphere);
        this.#trackObject(sphere, frame, weld.pose);
        this.#weldMaterials.set(
          `${instanceId}\u0000${weld.id}`,
          sphere.material as LineBasicMaterial,
        );
        this.#dispose.push(() => disposeLineObject(sphere));
      }

      for (const beacon of placement.beacons ?? []) {
        const frame = resolveAttachmentFrame(source, instanceId, beacon.body);
        if (frame === undefined) continue;
        const marker = createDiamondMarker(8, 0x22d3ee);
        this.#beaconsAndFtGroup.add(marker);
        this.#trackObject(marker, frame, beacon.pose);
        this.#dispose.push(() => disposeLineObject(marker));
      }

      for (const rx of placement.beaconReceivers ?? []) {
        const frame = resolveAttachmentFrame(source, instanceId, rx.body);
        if (frame === undefined) continue;
        const marker = createAntennaMarker(7, 12, 0x06b6d4);
        this.#beaconsAndFtGroup.add(marker);
        this.#trackObject(marker, frame, rx.pose);
        this.#dispose.push(() => disposeLineObject(marker));
      }

      for (const gnss of placement.gnssSensors ?? []) {
        const frame = resolveAttachmentFrame(source, instanceId, gnss.body);
        if (frame === undefined) continue;
        const marker = createAntennaMarker(6, 12, 0x34d399);
        this.#beaconsAndFtGroup.add(marker);
        this.#trackObject(marker, frame, gnss.pose);
        this.#dispose.push(() => disposeLineObject(marker));
      }

      for (const ft of placement.forceTorqueSensors ?? []) {
        const frame = resolveAttachmentFrame(source, instanceId, ft.body);
        if (frame === undefined) continue;
        const marker = createCrosshair(7, 0xf472b6, 2);
        this.#beaconsAndFtGroup.add(marker);
        this.#trackObject(marker, frame, ft.pose);
        this.#dispose.push(() => disposeLineObject(marker));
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

    this.#syncCameraHighlight();
  }

  #trackObject(obj: Object3D, frame: Object3D, pose?: Scene3DPose): void {
    if (pose === undefined) {
      this.#update.push(() => {
        frame.matrixWorld.decompose(obj.position, obj.quaternion, obj.scale);
      });
      return;
    }
    const local = new Object3D();
    applyPose(local, pose);
    local.updateMatrix();
    const worldMatrix = new Matrix4();
    this.#update.push(() => {
      worldMatrix
        .multiplyMatrices(frame.matrixWorld, local.matrix)
        .decompose(obj.position, obj.quaternion, obj.scale);
    });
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

  #syncCameraHighlight(): void {
    const multi = this.#cameraMaterials.length >= 2 && this.#selectedInstanceId !== undefined;
    for (const entry of this.#cameraMaterials) {
      entry.material.opacity = !multi
        ? 0.9
        : entry.instanceId === this.#selectedInstanceId
          ? 1.0
          : 0.35;
    }
  }

  setSelectedInstance(instanceId: string | undefined): void {
    if (this.#selectedInstanceId === instanceId) return;
    this.#selectedInstanceId = instanceId;
    this.#syncCameraHighlight();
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
    this.#rayArrayGroup.visible = layers.rayArrays ?? true;
    this.#cameraGroup.visible = layers.cameras ?? true;
    this.#magneticGroup.visible = layers.magnetic ?? true;
    this.#fieldsAndWeldsGroup.visible = layers.fieldsAndWelds ?? true;
    this.#beaconsAndFtGroup.visible = layers.beaconsAndFt ?? true;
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

  setSensorDebug(snapshot: PhysicsSensorDebugSnapshot | undefined): void {
    if (snapshot === undefined) {
      this.#liveRayHitLines.clear();
      this.#liveRayMissLines.clear();
      this.#liveRayHitPoints.clear();
      this.#liveWeldLinks.clear();
      this.#liveWeldPullLinks.clear();
      this.#liveBeaconLosLines.clear();
      this.#liveBeaconNlosLines.clear();
      for (const arrow of this.#ftForceArrows) arrow.visible = false;
      for (const mat of this.#weldMaterials.values()) {
        mat.color.setHex(WELD_IDLE_COLOR);
        mat.opacity = 0.45;
      }
      return;
    }

    if (snapshot.rayArrays !== undefined) {
      const hitSegs: number[] = [];
      const missSegs: number[] = [];
      const hitPts: number[] = [];
      for (const arr of snapshot.rayArrays) {
        const [ox, oy, oz] = arr.originMm;
        const count = arr.hits.length;
        for (let i = 0; i < count; i += 1) {
          const base = i * 3;
          const ex = arr.endpointsMm[base]!;
          const ey = arr.endpointsMm[base + 1]!;
          const ez = arr.endpointsMm[base + 2]!;
          if (arr.hits[i] !== 0) {
            hitSegs.push(ox, oy, oz, ex, ey, ez);
            hitPts.push(ex, ey, ez);
          } else {
            missSegs.push(ox, oy, oz, ex, ey, ez);
          }
        }
      }
      this.#liveRayHitLines.update(hitSegs, hitSegs.length / 3);
      this.#liveRayMissLines.update(missSegs, missSegs.length / 3);
      this.#liveRayHitPoints.update(hitPts, hitPts.length / 3);
    } else {
      this.#liveRayHitLines.clear();
      this.#liveRayMissLines.clear();
      this.#liveRayHitPoints.clear();
    }

    if (snapshot.dynamicWelds !== undefined) {
      const weldSegs: number[] = [];
      const pullSegs: number[] = [];
      const seen = new Set<string>();
      for (const weld of snapshot.dynamicWelds) {
        const key = `${weld.instanceId}\u0000${weld.weldId}`;
        seen.add(key);
        const mat = this.#weldMaterials.get(key);
        if (mat !== undefined) {
          if (weld.attached) {
            mat.color.setHex(WELD_ATTACHED_COLOR);
            mat.opacity = 0.95;
          } else if (weld.engaged || weld.pulling) {
            mat.color.setHex(WELD_ENGAGED_COLOR);
            mat.opacity = 0.75;
          } else {
            mat.color.setHex(WELD_IDLE_COLOR);
            mat.opacity = 0.45;
          }
        }
        if (weld.attached && weld.targetMm !== undefined) {
          weldSegs.push(
            weld.anchorMm[0],
            weld.anchorMm[1],
            weld.anchorMm[2],
            weld.targetMm[0],
            weld.targetMm[1],
            weld.targetMm[2],
          );
        } else if (weld.pulling && weld.targetMm !== undefined) {
          pullSegs.push(
            weld.anchorMm[0],
            weld.anchorMm[1],
            weld.anchorMm[2],
            weld.targetMm[0],
            weld.targetMm[1],
            weld.targetMm[2],
          );
        }
      }
      for (const [key, mat] of this.#weldMaterials) {
        if (!seen.has(key)) {
          mat.color.setHex(WELD_IDLE_COLOR);
          mat.opacity = 0.45;
        }
      }
      this.#liveWeldLinks.update(weldSegs, weldSegs.length / 3);
      this.#liveWeldPullLinks.update(pullSegs, pullSegs.length / 3);
    } else {
      this.#liveWeldLinks.clear();
      this.#liveWeldPullLinks.clear();
      for (const mat of this.#weldMaterials.values()) {
        mat.color.setHex(WELD_IDLE_COLOR);
        mat.opacity = 0.45;
      }
    }

    if (snapshot.beaconLinks !== undefined) {
      const losSegs: number[] = [];
      const nlosSegs: number[] = [];
      for (const link of snapshot.beaconLinks) {
        const target = link.los ? losSegs : nlosSegs;
        target.push(
          link.pointsMm[0],
          link.pointsMm[1],
          link.pointsMm[2],
          link.pointsMm[3],
          link.pointsMm[4],
          link.pointsMm[5],
        );
      }
      this.#liveBeaconLosLines.update(losSegs, losSegs.length / 3);
      this.#liveBeaconNlosLines.update(nlosSegs, nlosSegs.length / 3);
    } else {
      this.#liveBeaconLosLines.clear();
      this.#liveBeaconNlosLines.clear();
    }

    const ftList = snapshot.forceTorques;
    if (ftList !== undefined) {
      const count = Math.min(MAX_FT_FORCE_ARROWS, ftList.length);
      const dir = new Vector3();
      for (let i = 0; i < count; i += 1) {
        const ft = ftList[i]!;
        let arrow = this.#ftForceArrows[i];
        if (arrow === undefined) {
          arrow = new ArrowHelper(new Vector3(0, 1, 0), undefined, 16, 0xf472b6, 5, 3);
          arrow.frustumCulled = false;
          this.#beaconsAndFtGroup.add(arrow);
          this.#ftForceArrows.push(arrow);
          this.#dispose.push(() => arrow!.dispose());
        }
        dir.set(ft.forceWorldN[0], ft.forceWorldN[1], ft.forceWorldN[2]);
        const mag = dir.length();
        if (mag < 1e-3) {
          arrow.visible = false;
          continue;
        }
        dir.multiplyScalar(1 / mag);
        arrow.position.set(ft.originMm[0], ft.originMm[1], ft.originMm[2]);
        arrow.setDirection(dir);
        arrow.setLength(Math.min(80, Math.max(10, mag * 12)), 5, 3);
        arrow.visible = true;
      }
      for (let i = count; i < this.#ftForceArrows.length; i += 1) {
        this.#ftForceArrows[i]!.visible = false;
      }
    } else {
      for (const arrow of this.#ftForceArrows) arrow.visible = false;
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

function resolveAttachmentFrame(
  source: RenderScene,
  instanceId: string,
  bodyId?: string,
): Object3D | undefined {
  return bodyId !== undefined
    ? (source.frame(instanceId, bodyId) ?? source.instance(instanceId))
    : source.instance(instanceId);
}

function disposeLineObject(obj: LineSegments | Line | LineLoop | Points): void {
  obj.geometry.dispose();
  if (Array.isArray(obj.material)) {
    for (const m of obj.material) m.dispose();
  } else {
    obj.material.dispose();
  }
}

function createDynamicBuffer<T extends LineSegments | Points>(
  makeObject: (geometry: BufferGeometry) => T,
  material: LineBasicMaterial | LineDashedMaterial | PointsMaterial,
  initialVertices: number,
  onUpdated?: (object: T) => void,
): DynamicBufferObject<T> {
  const geometry = new BufferGeometry();
  let attr = new Float32BufferAttribute(Math.max(2, initialVertices) * 3, 3);
  geometry.setAttribute('position', attr);
  geometry.setDrawRange(0, 0);
  const object = makeObject(geometry);
  object.frustumCulled = false;

  return {
    object,
    update(coords, vertexCount) {
      if (vertexCount <= 0) {
        geometry.setDrawRange(0, 0);
        return;
      }
      const needed = vertexCount * 3;
      if (needed > attr.array.length) {
        attr = new Float32BufferAttribute(needed * 2, 3);
        geometry.setAttribute('position', attr);
      }
      const arr = attr.array as Float32Array;
      for (let i = 0; i < needed; i += 1) arr[i] = coords[i]!;
      if (needed < arr.length) arr.fill(0, needed);
      attr.needsUpdate = true;
      geometry.setDrawRange(0, vertexCount);
      onUpdated?.(object);
    },
    clear() {
      geometry.setDrawRange(0, 0);
    },
    dispose() {
      geometry.dispose();
      material.dispose();
    },
  };
}

function createDynamicLines(
  material: LineBasicMaterial | LineDashedMaterial,
  initialVertices: number,
  computeDistances = false,
): DynamicBufferObject<LineSegments> {
  return createDynamicBuffer(
    (geometry) => new LineSegments(geometry, material),
    material,
    initialVertices,
    computeDistances ? (object) => object.computeLineDistances() : undefined,
  );
}

function createDynamicPoints(
  material: PointsMaterial,
  initialVertices: number,
): DynamicBufferObject<Points> {
  return createDynamicBuffer(
    (geometry) => new Points(geometry, material),
    material,
    initialVertices,
  );
}

function createCrosshair(arm: number, color: number, renderOrder: number): LineSegments {
  const geometry = new BufferGeometry();
  geometry.setAttribute(
    'position',
    new Float32BufferAttribute(
      [-arm, 0, 0, arm, 0, 0, 0, -arm, 0, 0, arm, 0, 0, 0, -arm, 0, 0, arm],
      3,
    ),
  );
  const material = new LineBasicMaterial({ color, depthTest: false });
  const lines = new LineSegments(geometry, material);
  lines.renderOrder = renderOrder;
  lines.frustumCulled = false;
  return lines;
}

function createDiamondMarker(radius: number, color: number): LineSegments {
  const r = radius;
  const positions = [
    -r,
    0,
    0,
    0,
    r,
    0,
    0,
    r,
    0,
    r,
    0,
    0,
    r,
    0,
    0,
    0,
    -r,
    0,
    0,
    -r,
    0,
    -r,
    0,
    0,
    0,
    0,
    -r,
    0,
    r,
    0,
    0,
    r,
    0,
    0,
    0,
    r,
    0,
    0,
    r,
    0,
    -r,
    0,
    0,
    -r,
    0,
    0,
    0,
    -r,
    -r,
    0,
    0,
    0,
    0,
    -r,
    0,
    0,
    -r,
    r,
    0,
    0,
    r,
    0,
    0,
    0,
    0,
    r,
    0,
    0,
    r,
    -r,
    0,
    0,
  ];
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
  const lines = new LineSegments(geometry, new LineBasicMaterial({ color }));
  lines.frustumCulled = false;
  return lines;
}

function createAntennaMarker(arm: number, mast: number, color: number): LineSegments {
  const positions = [
    -arm,
    0,
    0,
    arm,
    0,
    0,
    0,
    0,
    -arm,
    0,
    0,
    arm,
    0,
    0,
    0,
    0,
    mast,
    0,
    -arm * 0.5,
    mast * 0.75,
    0,
    0,
    mast,
    0,
    arm * 0.5,
    mast * 0.75,
    0,
    0,
    mast,
    0,
  ];
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
  const lines = new LineSegments(geometry, new LineBasicMaterial({ color }));
  lines.frustumCulled = false;
  return lines;
}

function createWireSphere(radiusMm: number, color: number, opacity: number): LineSegments {
  const sphere = new SphereGeometry(radiusMm, 12, 8);
  const geometry = new WireframeGeometry(sphere);
  sphere.dispose();
  const material = new LineBasicMaterial({ color, transparent: true, opacity });
  const lines = new LineSegments(geometry, material);
  lines.frustumCulled = false;
  return lines;
}

function createRayArrayFan(arr: View3DRayArray): LineSegments {
  const sortedAz = [...arr.azimuthDeg].sort((a, b) => a - b);
  const minAz = sortedAz[0]!;
  const maxAz = sortedAz[sortedAz.length - 1]!;
  const els =
    arr.elevationDeg !== undefined && arr.elevationDeg.length > 0 ? arr.elevationDeg : [0];
  const elIndices =
    els.length <= 3 ? els.map((_, i) => i) : [0, Math.floor(els.length / 2), els.length - 1];
  const range = arr.maxRangeMm;
  const degToRad = Math.PI / 180;
  const positions: number[] = [];

  const dirPoint = (azDeg: number, elDeg: number): readonly [number, number, number] => {
    const az = azDeg * degToRad;
    const el = elDeg * degToRad;
    const cosEl = Math.cos(el);
    return [cosEl * Math.sin(az) * range, Math.sin(el) * range, cosEl * Math.cos(az) * range];
  };

  for (const ei of elIndices) {
    const elDeg = els[ei]!;
    const boundaryAz = [minAz];
    if (minAz < 0 && maxAz > 0) boundaryAz.push(0);
    if (maxAz !== minAz) boundaryAz.push(maxAz);
    for (const azDeg of boundaryAz) {
      const p = dirPoint(azDeg, elDeg);
      positions.push(0, 0, 0, p[0], p[1], p[2]);
    }

    if (sortedAz.length >= 2) {
      const span = maxAz - minAz;
      const steps = Math.max(sortedAz.length - 1, Math.ceil(span / 15));
      for (let i = 0; i < steps; i += 1) {
        const a0 = minAz + (span * i) / steps;
        const a1 = minAz + (span * (i + 1)) / steps;
        const p0 = dirPoint(a0, elDeg);
        const p1 = dirPoint(a1, elDeg);
        positions.push(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2]);
      }
      if (span >= 340 && span < 360) {
        const pLast = dirPoint(maxAz, elDeg);
        const pFirst = dirPoint(minAz, elDeg);
        positions.push(pLast[0], pLast[1], pLast[2], pFirst[0], pFirst[1], pFirst[2]);
      }
    }
  }

  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
  const lines = new LineSegments(
    geometry,
    new LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.45 }),
  );
  lines.frustumCulled = false;
  return lines;
}

function createCameraFrustum(
  width: number,
  height: number,
  fovDeg: number,
  nearMm: number,
  farMm: number,
  material: LineBasicMaterial,
  lens?: View3DCameraLens,
): LineSegments {
  const near = Math.min(40, Math.max(5, nearMm));
  const farVis = Math.max(near + 20, Math.min(farMm, 260));
  const safeW = width > 0 ? width : 1;
  const safeH = height > 0 ? height : 1;
  const maxHalfRad = (75 * Math.PI) / 180;
  const maxTan = Math.tan(maxHalfRad);
  const rawHalfRad = Math.max(0.01, Math.min(maxHalfRad, ((fovDeg * Math.PI) / 180) * 0.5));
  const fovAxis = lens?.fovAxis ?? 'vertical';
  const halfRef =
    fovAxis === 'horizontal'
      ? safeW * 0.5
      : fovAxis === 'diagonal'
        ? Math.hypot(safeW, safeH) * 0.5
        : safeH * 0.5;
  const focal = halfRef / Math.tan(rawHalfRad);
  const tanY = Math.min(maxTan, (safeH * 0.5) / focal);
  const tanX = Math.min(maxTan, (safeW * 0.5) / focal);

  const nw = tanX * near;
  const nh = tanY * near;
  const fw = tanX * farVis;
  const fh = tanY * farVis;

  // Mica camera frame: +Z forward, +Y up, -X right.
  const n0: readonly [number, number, number] = [-nw, nh, near];
  const n1: readonly [number, number, number] = [nw, nh, near];
  const n2: readonly [number, number, number] = [nw, -nh, near];
  const n3: readonly [number, number, number] = [-nw, -nh, near];

  const f0: readonly [number, number, number] = [-fw, fh, farVis];
  const f1: readonly [number, number, number] = [fw, fh, farVis];
  const f2: readonly [number, number, number] = [fw, -fh, farVis];
  const f3: readonly [number, number, number] = [-fw, -fh, farVis];

  const upApex: readonly [number, number, number] = [0, fh * 1.28, farVis];

  const segs: readonly [readonly [number, number, number], readonly [number, number, number]][] = [
    // Optical axis
    [
      [0, 0, 0],
      [0, 0, near],
    ],
    // Near quad
    [n0, n1],
    [n1, n2],
    [n2, n3],
    [n3, n0],
    // Far quad
    [f0, f1],
    [f1, f2],
    [f2, f3],
    [f3, f0],
    // Connecting rays
    [n0, f0],
    [n1, f1],
    [n2, f2],
    [n3, f3],
    // Top orientation triangle ("UP")
    [f0, upApex],
    [f1, upApex],
  ];

  const positions: number[] = [];
  for (const [a, b] of segs) {
    positions.push(a[0], a[1], a[2], b[0], b[1], b[2]);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
  const lines = new LineSegments(geometry, material);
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
