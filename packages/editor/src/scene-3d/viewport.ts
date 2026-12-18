import {
  ArrowHelper,
  Box3,
  Box3Helper,
  CanvasTexture,
  DoubleSide,
  Group,
  MOUSE,
  Mesh,
  MeshBasicMaterial,
  Object3D,
  OrthographicCamera,
  PerspectiveCamera,
  Plane,
  Quaternion,
  Raycaster,
  RingGeometry,
  Scene,
  Sphere,
  Sprite,
  SpriteMaterial,
  Vector2,
  Vector3,
  WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { setupSceneLighting } from './lighting';
import { createGroundPlaneController } from './ground-plane';
import { createNebula } from './nebula';
import {
  isClosingPathSnap,
  maintainOrbitDistance,
  orthoFrustum,
  orthoHeightFromPerspective,
  orthoVisibleHeight,
  perspectiveDistanceFromOrthoHeight,
  sameConnections,
  sameContact,
  selectMarqueeInstances,
  snapPathCursorPoint,
  topViewRotationDeltaRad,
  type ScreenRect,
} from './viewport-utils';
import type {
  ResolvedScene3DGroundConfig,
  Scene3DConnection,
  Scene3DContactEndpoint,
  Scene3DEditorCamera,
  Scene3DMount,
  Scene3DPath,
  Scene3DPathKind,
  Scene3DPoint3,
  Scene3DPose,
} from '@mica-js/document/scene-3d';
import type {
  PhysicsExternalWrench,
  PhysicsSensorDebugSnapshot,
  PhysicsWorldPoseFrame,
  View3DTouchEvent,
} from '@mica-js/sdk/view3d';
import {
  applyPose,
  readPose,
  type RenderScene,
  type Scene3DLiveControl,
  type Scene3DLiveTouchSurface,
} from './render-scene';
import { poseInFrame } from './editing';
import { beginWrenchGesture, stepKnobDetent, stepKnobDrag } from './controls';
import { findPlacement, type PlacementKind } from './placement';
import {
  buildSurfaceSnapTargets,
  computeInstanceLocalBox,
  computeSnappedPose,
  findSurfaceSnapHitFromIndex,
  type SurfaceSnapPoseResult,
  type SurfaceSnapTargetIndex,
} from './surface-snap';
import { DebugOverlay, type DebugOverlayLayers } from './debug-overlay';
import {
  conformPathToSurfaces,
  pathInsertionIndex,
  pickPathSurfacePoint,
  ScenePathsLayer,
} from './scene-paths';
import { WiringLayer, WIRE_STUB_MM, type WiringElectricalOverlay } from './wiring';
import {
  clampPixelRatio,
  resolveRenderQuality,
  watchWebGLContext,
  type Scene3DRenderQuality,
} from './webgl-guard';

export type Scene3DTool = 'select' | 'translate' | 'rotate' | 'wire' | 'path';
export type Scene3DPathToolKind = Scene3DPathKind;
export type Scene3DCamera = 'perspective' | 'top';
export type Scene3DWaypointPoint = readonly [number, number, number];

export interface Scene3DSnapStatus {
  readonly targetInstanceId: string | undefined;
  readonly targetBodyId: string | undefined;
  readonly autoMount: boolean;
  readonly isFloor: boolean;
  readonly detachToWorld: boolean;
}

export interface Scene3DMountCommit {
  readonly parent: Scene3DMount['parent'] | undefined;
}

export interface Scene3DControlHover {
  readonly instanceId: string;
  readonly controlId: string;
  readonly label: string;
  readonly valueText: string;
  readonly hint: string;
  readonly active: boolean;
  readonly x: number;
  readonly y: number;
}

export interface Scene3DViewportOptions {
  /** Defaults to `'high'`. */
  readonly renderQuality?: Scene3DRenderQuality;
}

const ORTHO_NEAR_MM = 1;
const ORTHO_FAR_MM = 200_000;
/**
 * Height of the orthographic top camera above its focus: inside `orbit.maxDistance` (which
 * OrbitControls clamps to) and far enough that tall assemblies stay below the near plane.
 */
const ORTHO_CAMERA_LIFT_MM = 20_000;
// A hair of Z keeps `lookAt` away from the degenerate straight-down case.
const TOP_DIRECTION = new Vector3(0, 1, 0.00001).normalize();
const PERSPECTIVE_DIRECTION = new Vector3(1, 0.27, 1).normalize();

export function createViewport(
  host: HTMLElement,
  actions: {
    select(id: string | undefined, additive?: boolean): void;
    selectMany?(ids: readonly string[]): void;
    transform(
      id: string,
      pose: Scene3DPose,
      commit: boolean,
      mountCommit?: Scene3DMountCommit,
    ): void;
    endTransform(): void;
    snapStatus?(status: Scene3DSnapStatus | undefined): void;
    preview(kind: PlacementKind | undefined): void;
    place(pose: Scene3DPose): void;
    wire(endpoint: Scene3DContactEndpoint, waypoints?: readonly Scene3DWaypointPoint[]): void;
    selectWire(id: string | undefined): void;
    addWaypoint(id: string, positionMm: Scene3DWaypointPoint, index: number): void;
    moveWaypoint(id: string, index: number, positionMm: Scene3DWaypointPoint): void;
    removeWaypoint(id: string, index: number): void;
    hover(endpoint: Scene3DContactEndpoint | undefined, x: number, y: number): void;
    hoverWire(id: string | undefined, x: number, y: number): void;
    hoverControl?(info: Scene3DControlHover | undefined): void;
    applyWrench?(wrench: PhysicsExternalWrench): void;
    selectPath?(id: string | undefined): void;
    commitPath?(path: Scene3DPath): void;
    updatePathPoints?(id: string, pointsMm: readonly Scene3DPoint3[]): void;
    pathDraftStatus?(count: number): void;
    onRenderFrame?(nowMs: number): void;
    onCameraChange?(camera: Scene3DEditorCamera): void;
  },
  options: Scene3DViewportOptions = {},
) {
  const accent = getComputedStyle(host).getPropertyValue('--mica-canvas-selection').trim();
  const quality = resolveRenderQuality(options.renderQuality);
  const renderer = new WebGLRenderer({ antialias: quality.antialias });
  renderer.setPixelRatio(clampPixelRatio(devicePixelRatio, options.renderQuality));
  const canvas = renderer.domElement;
  canvas.setAttribute('aria-label', '3D 场景');
  canvas.tabIndex = -1;
  host.append(canvas);

  const scene = new Scene();
  let lighting = setupSceneLighting(scene, renderer, {
    environment: quality.environmentLighting,
  });
  const contextGuard = watchWebGLContext(canvas);
  const contextNotice = document.createElement('div');
  contextNotice.className = 'mica-scene3d-context-lost';
  contextNotice.setAttribute('role', 'status');
  contextNotice.textContent = '渲染上下文已丢失，正在恢复…';
  contextGuard.onDidLoseContext(() => {
    cancelAnimationFrame(frame);
    frame = 0;
    host.append(contextNotice);
  });
  contextGuard.onDidRestoreContext(() => {
    contextNotice.remove();
    // Render-target contents (the prefiltered environment map) do not survive a context loss.
    lighting.dispose();
    lighting = setupSceneLighting(scene, renderer, {
      environment: quality.environmentLighting,
    });
    invalidate();
  });
  const perspectiveCamera = new PerspectiveCamera(42, 1, 0.5, 50_000);
  // Fixed, generous depth range: the top view sits far above its focus so nothing is clipped.
  const orthoCamera = new OrthographicCamera(-1, 1, 1, -1, ORTHO_NEAR_MM, ORTHO_FAR_MM);
  /** Camera used for rendering, picking, gizmos and controls; switched by {@link setView}. */
  let camera: PerspectiveCamera | OrthographicCamera = perspectiveCamera;
  let viewAspect = 1;
  let orthoHeight = orthoHeightFromPerspective(180, perspectiveCamera.fov);
  let lastPerspectiveDirection: Vector3 | undefined;
  let suppressCameraNotify = false;
  let orbitInteracting = false;
  let cameraDebounceTimer: number | undefined;
  let lastEmittedCamera: Scene3DEditorCamera | undefined;
  const nebula = createNebula();
  const { sky, floor } = nebula;
  floor.position.y = -0.05;
  scene.add(sky, floor);

  const orbit = new OrbitControls<PerspectiveCamera | OrthographicCamera>(camera, canvas);
  orbit.mouseButtons = { LEFT: null, MIDDLE: MOUSE.PAN, RIGHT: MOUSE.ROTATE };
  orbit.minDistance = 0.5;
  orbit.maxDistance = 50_000;
  orbit.minZoom = 0.01;
  orbit.maxZoom = 1_000;
  const handles = new TransformControls(camera, canvas);
  handles.setSize(0.75);
  scene.add(handles.getHelper());
  const highlight = new Box3Helper(new Box3(), accent || '#eeeeee');
  scene.add(highlight);
  const multiHighlights: Box3Helper[] = [];
  const marqueeBox = document.createElement('div');
  marqueeBox.className = 'mica-scene3d-marquee';
  marqueeBox.hidden = true;
  host.append(marqueeBox);
  const uprightBox = new Box3Helper(new Box3(), 0x4ade80);
  const uprightArrow = new ArrowHelper(new Vector3(0, 1, 0), undefined, 32, 0x4ade80, 10, 7);
  scene.add(uprightBox, uprightArrow);
  let haltedInstanceIds: ReadonlySet<string> = new Set();
  const haltedMarkers: Array<{ readonly box: Box3Helper; readonly sprite: Sprite }> = [];
  let haltedSpriteTexture: CanvasTexture | undefined;
  let haltedSpriteMaterial: SpriteMaterial | undefined;
  function getHaltedSpriteMaterial(): SpriteMaterial {
    if (haltedSpriteMaterial !== undefined) return haltedSpriteMaterial;
    if (typeof document !== 'undefined') {
      const badgeCanvas = document.createElement('canvas');
      badgeCanvas.width = 64;
      badgeCanvas.height = 64;
      const ctx = badgeCanvas.getContext('2d');
      if (ctx !== null) {
        ctx.fillStyle = '#f59e0b';
        ctx.beginPath();
        ctx.arc(32, 32, 26, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#111827';
        ctx.fillRect(21, 18, 8, 28);
        ctx.fillRect(35, 18, 8, 28);
        haltedSpriteTexture = new CanvasTexture(badgeCanvas);
      }
    }
    haltedSpriteMaterial = new SpriteMaterial({
      ...(haltedSpriteTexture === undefined ? { color: 0xf59e0b } : { map: haltedSpriteTexture }),
      transparent: true,
      depthTest: false,
      depthWrite: false,
    });
    return haltedSpriteMaterial;
  }
  function setHaltedInstances(ids: ReadonlySet<string>) {
    haltedInstanceIds = ids;
    invalidate();
  }
  const wiring = new WiringLayer(invalidate);
  scene.add(wiring.root);
  const pathsLayer = new ScenePathsLayer();
  scene.add(pathsLayer.root);
  const wrenchArrow = new ArrowHelper(new Vector3(0, 1, 0), undefined, 20, 0x38bdf8, 8, 5);
  wrenchArrow.visible = false;
  wrenchArrow.frustumCulled = false;
  wrenchArrow.renderOrder = 4;
  if ('depthTest' in wrenchArrow.line.material) wrenchArrow.line.material.depthTest = false;
  if ('depthTest' in wrenchArrow.cone.material) wrenchArrow.cone.material.depthTest = false;
  scene.add(wrenchArrow);
  const touchRing = document.createElement('div');
  touchRing.className = 'mica-scene3d-grab';
  function positionTouchRing(event: PointerEvent) {
    touchRing.style.left = `${event.offsetX}px`;
    touchRing.style.top = `${event.offsetY}px`;
  }

  const snapMarker = new Group();
  snapMarker.visible = false;
  snapMarker.renderOrder = 5;
  const snapRing = new Mesh(
    new RingGeometry(3.2, 4.4, 24),
    new MeshBasicMaterial({
      color: 0x38bdf8,
      side: DoubleSide,
      transparent: true,
      opacity: 0.9,
      depthTest: false,
    }),
  );
  snapRing.rotation.x = -Math.PI / 2;
  snapRing.frustumCulled = false;
  snapRing.renderOrder = 5;
  const snapNormalArrow = new ArrowHelper(
    new Vector3(0, 1, 0),
    new Vector3(0, 0, 0),
    16,
    0x38bdf8,
    5,
    3,
  );
  snapNormalArrow.frustumCulled = false;
  snapNormalArrow.renderOrder = 5;
  if ('depthTest' in snapNormalArrow.line.material) snapNormalArrow.line.material.depthTest = false;
  if ('depthTest' in snapNormalArrow.cone.material) snapNormalArrow.cone.material.depthTest = false;
  snapMarker.add(snapRing, snapNormalArrow);
  scene.add(snapMarker);

  let displayed: RenderScene | undefined;
  let displayedVersion = -1;
  let wired: readonly Scene3DConnection[] = [];
  let debugScene: RenderScene | undefined;
  let debugVersion = -1;
  let debugConnections: readonly Scene3DConnection[] | undefined;
  let selection: string | undefined;
  let selectedSet: ReadonlySet<string> = new Set();
  let tool: Scene3DTool | undefined = 'select';
  let view: Scene3DCamera = 'perspective';
  let frame = 0;
  let lastDrawTime = 0;
  let dragging = false;
  let startPose: Scene3DPose | undefined;
  let lastPointer: { x: number; y: number } | undefined;
  const _topRotateUp = new Vector3(0, 1, 0);
  const _topRotatePlane = new Plane(_topRotateUp, 0);
  const _topRotateHit = new Vector3();
  const _topRotateWorldPos = new Vector3();
  const _topRotateParentQuat = new Quaternion();
  const _topRotateDeltaQuat = new Quaternion();
  let topRotateDrag:
    | {
        readonly centerX: number;
        readonly centerY: number;
        readonly centerZ: number;
        readonly startX: number;
        readonly startZ: number;
        readonly startWorldQuat: Quaternion;
        readonly parentInvQuat: Quaternion;
      }
    | undefined;
  let clickStart: Vector2 | undefined;
  let pointer: Vector2 | undefined;
  let followTargetId: string | undefined;
  let lastFollowPos: Vector3 | undefined;
  const _followPos = new Vector3();
  const _followDelta = new Vector3();
  let freePlacement = false;
  let floorY = 0;
  const groundPlane = createGroundPlaneController(scene, renderer, floor, invalidate);
  let moveSnap = false;
  let snapShiftHeld = false;
  let lastSnapStatusKey = '';
  let scenePaths: readonly Scene3DPath[] = [];
  let selectedPathId: string | undefined;
  let pathsRunning = false;
  let pathToolKind: Scene3DPathKind = 'magnetic';
  const pathDraft: Scene3DPoint3[] = [];
  let pathHandleDrag:
    | {
        readonly pathId: string;
        readonly index: number;
        currentPoints: Scene3DPoint3[];
        readonly screenStart: Vector2;
        moved: boolean;
      }
    | undefined;
  let lastDraftPoseTime = 0;
  const DRAFT_POSE_INTERVAL_MS = 66;
  let dragContext:
    | {
        readonly id: string;
        readonly startPose: Scene3DPose;
        readonly startWorldPos: Vector3;
        readonly startWorldQuat: Quaternion;
        readonly localBox: Box3;
        readonly wasMounted: boolean;
        readonly snapTargets: SurfaceSnapTargetIndex;
        lastSnap: SurfaceSnapPoseResult | undefined;
      }
    | undefined;
  let pendingSnapEval:
    { readonly object: Object3D; readonly constrainAxis?: 'X' | 'Y' | 'Z' } | undefined;
  let marquee:
    | {
        readonly pointerId: number;
        readonly startLocal: { readonly x: number; readonly y: number };
        currentLocal: { readonly x: number; readonly y: number };
        moved: boolean;
      }
    | undefined;
  let surfaceDrag:
    | {
        readonly id: string;
        readonly pointerId: number;
        readonly screenStart: Vector2;
        moved: boolean;
      }
    | undefined;
  let ghost: RenderScene | undefined;
  let target: Scene3DMount['parent'] | undefined;
  let placementAnchor: string | undefined;
  let overlay: DebugOverlay | undefined;
  let debugLayers: DebugOverlayLayers = {};
  let lastPhysicsDebug:
    | {
        readonly frame: PhysicsWorldPoseFrame | undefined;
        readonly order?: readonly { readonly instanceId: string; readonly bodyId: string }[];
      }
    | undefined;
  let lastSensorDebug: PhysicsSensorDebugSnapshot | undefined;
  let runInteraction: 'push' | 'upright' | false = false;
  let probeMode = false;
  let controlsEnabled = false;
  let hoveredControl:
    { readonly control: Scene3DLiveControl; readonly anchorWorld: Vector3 } | undefined;
  let controlDrag:
    | {
        readonly control: Scene3DLiveControl;
        readonly anchorWorld: Vector3;
        readonly pointerId: number;
        readonly screenStart: Vector2;
        readonly lastScreen: Vector2;
        rawValue: number;
        moved: boolean;
      }
    | undefined;
  let touchDrag:
    | {
        readonly surface: Scene3DLiveTouchSurface;
        readonly pointerId: number;
        lastCoords: Omit<View3DTouchEvent, 'phase'>;
      }
    | undefined;
  let wrenchDrag:
    | {
        readonly instanceId: string;
        readonly bodyId: string;
        readonly bodyGroup: Object3D;
        readonly gesture: ReturnType<typeof beginWrenchGesture>;
        readonly localPointMm: readonly [number, number, number];
        readonly plane: Plane;
        readonly screenStart: Vector2;
        readonly targetWorld: Vector3;
        readonly rayDirection: Vector3;
        readonly pointerId: number;
      }
    | undefined;
  let hovered: Scene3DContactEndpoint | undefined;
  let hoveredWire: string | undefined;
  let pending: Scene3DContactEndpoint | undefined;
  const draft: Vector3[] = [];
  let handleDrag:
    | {
        readonly wireId: string;
        readonly index: number;
        readonly instance: string;
        readonly plane: Plane;
        readonly origin: Vector3;
        readonly point: Vector3;
      }
    | undefined;
  function firstSceneHit() {
    if (displayed === undefined) return undefined;
    for (const hit of picks.intersectObject(displayed.root, true)) {
      if (hit.object.userData.isTouchSurfacePickArea === true) continue;
      if (!displayed.isObjectVisible(hit.object)) continue;
      return hit;
    }
    return undefined;
  }
  function cancelTouchDrag() {
    const drag = touchDrag;
    if (drag === undefined) return;
    touchDrag = undefined;
    drag.surface.emit({ phase: 'cancel', ...drag.lastCoords });
    orbit.enabled = true;
    if (canvas.hasPointerCapture(drag.pointerId)) {
      canvas.releasePointerCapture(drag.pointerId);
    }
    invalidate();
  }
  const picks = new Raycaster();

  function draw(now = performance.now()) {
    frame = 0;
    const dtSec =
      lastDrawTime === 0 ? 1 / 60 : Math.min(0.05, Math.max(1 / 240, (now - lastDrawTime) / 1000));
    lastDrawTime = now;
    if (pendingSnapEval !== undefined) {
      const pendingSnap = pendingSnapEval;
      pendingSnapEval = undefined;
      if (isSnapActive()) {
        applySnapPreview(pendingSnap.object, pendingSnap.constrainAxis, now);
      }
    }
    if (camera === perspectiveCamera) {
      const cameraDist = perspectiveCamera.position.distanceTo(orbit.target);
      const nextNear = Math.min(40, Math.max(0.5, cameraDist * 0.005));
      const nextFar = Math.max(25_000, cameraDist * 40);
      if (
        Math.abs(nextNear - perspectiveCamera.near) / perspectiveCamera.near > 0.05 ||
        Math.abs(nextFar - perspectiveCamera.far) / perspectiveCamera.far > 0.05
      ) {
        perspectiveCamera.near = nextNear;
        perspectiveCamera.far = nextFar;
        perspectiveCamera.updateProjectionMatrix();
      }
    }
    // Update world matrices across all placements (including mounted children and contacts) before bounds/wiring.
    displayed?.root.updateWorldMatrix(true, true);
    if (followTargetId !== undefined && displayed !== undefined) {
      const targetPose = displayed.liveWorldPose(followTargetId);
      if (targetPose !== undefined) {
        _followPos.set(...targetPose.positionMm);
        if (lastFollowPos === undefined) {
          lastFollowPos = _followPos.clone();
        } else {
          _followDelta.subVectors(_followPos, lastFollowPos);
          if (_followDelta.lengthSq() > 1e-8) {
            orbit.target.add(_followDelta);
            camera.position.add(_followDelta);
            camera.updateMatrixWorld();
            lastFollowPos.copy(_followPos);
          }
        }
      }
    }
    if (
      !runInteraction &&
      ghost === undefined &&
      selection !== undefined &&
      displayed !== undefined
    ) {
      if (dragContext !== undefined && dragContext.id === selection) {
        const selectedObject = displayed.instance(selection);
        if (selectedObject !== undefined && !dragContext.localBox.isEmpty()) {
          highlight.box.copy(dragContext.localBox).applyMatrix4(selectedObject.matrixWorld);
          highlight.visible = true;
        } else {
          highlight.visible = !displayed
            .instanceBoundingBox(selection, highlight.box, true)
            .isEmpty();
        }
      } else {
        highlight.visible = !displayed
          .instanceBoundingBox(selection, highlight.box, true)
          .isEmpty();
      }
    } else {
      highlight.visible = false;
    }
    let multiIdx = 0;
    if (!runInteraction && ghost === undefined && displayed !== undefined && selectedSet.size > 1) {
      for (const id of selectedSet) {
        if (id === selection) continue;
        let boxHelper = multiHighlights[multiIdx];
        if (boxHelper === undefined) {
          boxHelper = new Box3Helper(new Box3(), accent || '#eeeeee');
          scene.add(boxHelper);
          multiHighlights.push(boxHelper);
        }
        const empty = displayed.instanceBoundingBox(id, boxHelper.box, true).isEmpty();
        boxHelper.visible = !empty;
        if (!empty) multiIdx += 1;
      }
    }
    for (let i = multiIdx; i < multiHighlights.length; i += 1) {
      multiHighlights[i]!.visible = false;
    }
    const righting = lastPhysicsDebug?.frame?.rightingInstanceId;
    uprightBox.visible = uprightArrow.visible =
      righting !== undefined &&
      displayed !== undefined &&
      !displayed.instanceBoundingBox(righting, uprightBox.box, true).isEmpty();
    if (uprightBox.visible) {
      uprightBox.box.getCenter(uprightArrow.position);
      uprightArrow.position.y = uprightBox.box.max.y;
    }
    let haltedMarkerIndex = 0;
    if (displayed !== undefined && haltedInstanceIds.size > 0) {
      const spriteMaterial = getHaltedSpriteMaterial();
      for (const instanceId of haltedInstanceIds) {
        let marker = haltedMarkers[haltedMarkerIndex];
        if (marker === undefined) {
          const box = new Box3Helper(new Box3(), 0xf59e0b);
          const sprite = new Sprite(spriteMaterial);
          sprite.frustumCulled = false;
          sprite.renderOrder = 6;
          scene.add(box, sprite);
          marker = { box, sprite };
          haltedMarkers.push(marker);
        }
        const empty = displayed.instanceBoundingBox(instanceId, marker.box.box, true).isEmpty();
        marker.box.visible = !empty;
        marker.sprite.visible = !empty;
        if (!empty) {
          const size = new Vector3();
          marker.box.box.getCenter(marker.sprite.position);
          marker.box.box.getSize(size);
          marker.sprite.position.y = marker.box.box.max.y + 12;
          const badgeSize = Math.max(12, Math.min(26, Math.max(size.x, size.z) * 0.25));
          marker.sprite.scale.set(badgeSize, badgeSize, 1);
          haltedMarkerIndex += 1;
        }
      }
    }
    for (let i = haltedMarkerIndex; i < haltedMarkers.length; i += 1) {
      const marker = haltedMarkers[i]!;
      marker.box.visible = false;
      marker.sprite.visible = false;
    }
    if (ghost !== undefined) updatePlacement();
    if (wrenchDrag?.gesture.moved) {
      const anchorWorld = new Vector3(...wrenchDrag.localPointMm).applyMatrix4(
        wrenchDrag.bodyGroup.matrixWorld,
      );
      const delta = new Vector3().subVectors(wrenchDrag.targetWorld, anchorWorld);
      const dist = delta.length();
      if (dist > 1) {
        const dir = delta.clone().divideScalar(dist);
        wrenchArrow.visible = true;
        wrenchArrow.position.copy(anchorWorld);
        wrenchArrow.setDirection(dir);
        wrenchArrow.setLength(Math.min(90, dist), 8, 5);
      } else {
        wrenchArrow.visible = false;
      }
    }
    if (overlay !== undefined) {
      overlay.update();
    }
    const wiresActive = wiring.update(dtSec, camera.quaternion, true);
    renderer.render(scene, camera);
    actions.onRenderFrame?.(now);
    // Keep animating only while a wire ribbon is still settling; idle edit mode stays on-demand.
    if (wiresActive && !contextGuard.lost) {
      frame = requestAnimationFrame(draw);
    }
  }
  function invalidate() {
    if (contextGuard.lost) return;
    if (!frame) {
      lastDrawTime = 0;
      frame = requestAnimationFrame(draw);
    }
  }
  function setScene(
    next: RenderScene,
    connections: readonly Scene3DConnection[] = [],
    structureVersion = next.structureVersion,
  ) {
    const swapped = next !== displayed;
    const rebuilt = swapped || structureVersion !== displayedVersion;
    if (rebuilt) {
      cancelTouchDrag();
      endWrenchDrag();
    }
    if (swapped) {
      handles.detach();
      displayed?.root.removeFromParent();
      displayed = next;
      scene.add(next.root);
    }
    displayedVersion = structureVersion;
    if (rebuilt) {
      attachHandles();
      hovered = undefined;
      hoveredWire = undefined;
      hoveredControl = undefined;
      controlDrag = undefined;
      canvas.style.cursor = '';
      draft.length = 0;
      wiring.setDraft(undefined);
      wiring.setHover(undefined);
      actions.hover(undefined, 0, 0);
      actions.hoverWire(undefined, 0, 0);
      actions.hoverControl?.(undefined);
    }
    if (rebuilt || !sameConnections(connections, wired)) {
      wired = connections;
      wiring.setScene(next, connections);
    }
    invalidate();
  }

  function setDebug(connections?: readonly Scene3DConnection[]) {
    if (connections === undefined && overlay === undefined && debugConnections === undefined) {
      return;
    }
    if (
      connections !== undefined &&
      overlay !== undefined &&
      displayed === debugScene &&
      displayedVersion === debugVersion &&
      sameConnections(connections, debugConnections)
    ) {
      return;
    }
    debugScene = displayed;
    debugVersion = displayedVersion;
    debugConnections = connections;
    overlay?.dispose();
    overlay = undefined;
    if (connections !== undefined && displayed !== undefined) {
      overlay = new DebugOverlay(displayed, connections);
      overlay.setLayers(debugLayers);
      overlay.setSelectedInstance(selection);
      if (lastPhysicsDebug !== undefined) {
        overlay.setPhysicsDebug(lastPhysicsDebug.frame, lastPhysicsDebug.order);
      }
      if (lastSensorDebug !== undefined) {
        overlay.setSensorDebug(lastSensorDebug);
      }
      scene.add(overlay.root);
    }
    invalidate();
  }
  function setDebugLayers(layers: DebugOverlayLayers) {
    debugLayers = layers;
    overlay?.setLayers(layers);
    invalidate();
  }
  function setPhysicsDebug(
    physicsFrame: PhysicsWorldPoseFrame | undefined,
    bodyOrder?: readonly { readonly instanceId: string; readonly bodyId: string }[],
  ) {
    lastPhysicsDebug =
      physicsFrame === undefined
        ? undefined
        : {
            frame: physicsFrame,
            ...(bodyOrder === undefined ? {} : { order: bodyOrder }),
          };
    overlay?.setPhysicsDebug(physicsFrame, bodyOrder);
  }
  function setSensorDebug(snapshot: PhysicsSensorDebugSnapshot | undefined) {
    lastSensorDebug = snapshot;
    overlay?.setSensorDebug(snapshot);
    invalidate();
  }
  function setRunInteraction(mode: 'push' | 'upright' | false) {
    if (runInteraction === mode) return;
    runInteraction = mode;
    clickStart = undefined;
    cancelTouchDrag();
    endWrenchDrag();
    if (mode) {
      clearHoveredControl();
      clearSnapFeedback();
    }
    attachHandles();
    invalidate();
  }
  function clearHoveredControl() {
    if (hoveredControl !== undefined) {
      hoveredControl = undefined;
      actions.hoverControl?.(undefined);
    }
    if (canvas.style.cursor !== '') canvas.style.cursor = '';
  }
  function pointerLocal(client: Vector2): { readonly x: number; readonly y: number } {
    const rect = canvas.getBoundingClientRect();
    return { x: client.x - rect.left, y: client.y - rect.top };
  }
  function emitControlHover(control: Scene3DLiveControl, anchorWorld: Vector3, active: boolean) {
    const pt = pointer !== undefined ? pointerLocal(pointer) : screenPoint(anchorWorld);
    actions.hoverControl?.({
      instanceId: control.instanceId,
      controlId: control.control.id,
      label: control.control.label ?? control.control.id,
      valueText: control.formatValue(),
      hint: control.hint(),
      active,
      x: pt.x,
      y: pt.y,
    });
  }
  function setControlsEnabled(enabled: boolean) {
    if (controlsEnabled === enabled) return;
    controlsEnabled = enabled;
    if (!enabled) {
      if (controlDrag !== undefined) {
        const drag = controlDrag;
        controlDrag = undefined;
        if (drag.control.control.kind === 'button') {
          drag.control.applyUserValue(0);
        }
        if (canvas.hasPointerCapture(drag.pointerId)) {
          canvas.releasePointerCapture(drag.pointerId);
        }
        orbit.enabled = true;
      }
      cancelTouchDrag();
      clearHoveredControl();
    }
  }
  function setGround(ground: ResolvedScene3DGroundConfig, resolvedTextureUrl?: string) {
    floorY = ground.yMm;
    wiring.setFloorY(ground.yMm);
    pathsLayer.setPaths(scenePaths, selectedPathId, pathsRunning, floorY);
    groundPlane.setGround(ground, resolvedTextureUrl);
  }
  function setFloorY(yMm: number) {
    floorY = yMm;
    wiring.setFloorY(yMm);
    pathsLayer.setPaths(scenePaths, selectedPathId, pathsRunning, floorY);
    groundPlane.setFloorY(yMm);
  }
  function isSnapActive(): boolean {
    return (
      view !== 'top' &&
      tool === 'translate' &&
      !runInteraction &&
      ghost === undefined &&
      moveSnap !== snapShiftHeld
    );
  }
  function beginDragContext(id: string, object: Object3D) {
    if (displayed === undefined) return;
    object.updateWorldMatrix(true, false);
    const startWorldPos = new Vector3();
    const startWorldQuat = new Quaternion();
    object.matrixWorld.decompose(startWorldPos, startWorldQuat, new Vector3());
    const placement = displayed.placements.get(id);
    lastSnapStatusKey = '';
    lastDraftPoseTime = 0;
    pendingSnapEval = undefined;
    dragContext = {
      id,
      startPose: readPose(object),
      startWorldPos,
      startWorldQuat,
      localBox: computeInstanceLocalBox(displayed, id),
      wasMounted: placement?.mount !== undefined,
      snapTargets: buildSurfaceSnapTargets(displayed, id),
      lastSnap: undefined,
    };
  }
  function emitSnapStatus(next: Scene3DSnapStatus | undefined) {
    const key =
      next === undefined
        ? ''
        : `${next.targetInstanceId ?? ''}|${next.targetBodyId ?? ''}|${next.autoMount}|${next.isFloor}|${next.detachToWorld}`;
    if (key === lastSnapStatusKey) return;
    lastSnapStatusKey = key;
    actions.snapStatus?.(next);
  }
  function emitDraftPose(id: string, pose: Scene3DPose, nowMs = performance.now()) {
    if (nowMs - lastDraftPoseTime < DRAFT_POSE_INTERVAL_MS) return;
    lastDraftPoseTime = nowMs;
    actions.transform(id, pose, false);
  }
  function clearSnapFeedback() {
    pendingSnapEval = undefined;
    if (dragContext !== undefined) dragContext.lastSnap = undefined;
    snapMarker.visible = false;
    emitSnapStatus(undefined);
  }
  function applySnapPreview(
    object: Object3D,
    constrainAxis?: 'X' | 'Y' | 'Z',
    nowMs = performance.now(),
  ): boolean {
    if (displayed === undefined || dragContext === undefined || pointer === undefined) return false;
    pointRay(pointer);
    const hit = findSurfaceSnapHitFromIndex(dragContext.snapTargets, picks, floorY);
    if (hit === undefined) {
      clearSnapFeedback();
      return false;
    }
    const res = computeSnappedPose({
      scene: displayed,
      movingId: dragContext.id,
      localBox: dragContext.localBox,
      startWorldPosition: dragContext.startWorldPos,
      startWorldQuaternion: dragContext.startWorldQuat,
      hit,
      alignNormal: constrainAxis === undefined,
      ...(constrainAxis === undefined ? {} : { constrainAxis }),
    });
    object.parent?.updateWorldMatrix(true, false);
    const localPose = poseInFrame(res.worldMatrix, object.parent?.matrixWorld);
    applyPose(object, localPose);
    object.updateMatrixWorld(true);
    dragContext.lastSnap = res;
    snapMarker.visible = true;
    snapMarker.position.copy(hit.pointWorld).addScaledVector(hit.normalWorld, 0.2);
    snapMarker.quaternion.setFromUnitVectors(new Vector3(0, 1, 0), hit.normalWorld);
    emitSnapStatus({
      targetInstanceId: hit.targetInstanceId,
      targetBodyId: hit.targetBodyId,
      autoMount: res.autoMount,
      isFloor: hit.isFloor,
      detachToWorld: res.autoMount && dragContext.wasMounted && hit.isFloor,
    });
    emitDraftPose(dragContext.id, localPose, nowMs);
    return true;
  }
  function commitDragResult(
    id: string,
    object: Object3D,
    before: Scene3DPose,
    ctx: typeof dragContext,
  ) {
    if (pendingSnapEval !== undefined && isSnapActive()) {
      const pendingSnap = pendingSnapEval;
      pendingSnapEval = undefined;
      applySnapPreview(pendingSnap.object, pendingSnap.constrainAxis);
    }
    const snap = ctx?.lastSnap;
    clearSnapFeedback();
    if (snap !== undefined && displayed !== undefined) {
      const mountChanged =
        snap.autoMount &&
        (snap.mountParent !== undefined || (ctx?.wasMounted === true && snap.hit.isFloor));
      if (mountChanged) {
        const parentFrame =
          snap.mountParent === undefined
            ? displayed.root
            : displayed.frame(snap.mountParent.instance, snap.mountParent.body);
        parentFrame?.updateWorldMatrix(true, false);
        const commitPose = poseInFrame(snap.worldMatrix, parentFrame?.matrixWorld);
        applyPose(object, commitPose);
        actions.endTransform();
        actions.transform(id, commitPose, true, { parent: snap.mountParent });
        return;
      }
    }
    const after = readPose(object);
    const changed =
      after.positionMm.some((value, i) => value !== before.positionMm[i]) ||
      after.orientation.some((value, i) => value !== before.orientation[i]);
    actions.endTransform();
    if (changed) actions.transform(id, after, true);
  }
  function refreshActiveSnapDrag() {
    if (dragging && selection !== undefined && handles.object !== undefined) {
      if (isSnapActive()) {
        const axis = handles.axis;
        const constrainAxis = axis === 'X' || axis === 'Y' || axis === 'Z' ? axis : undefined;
        pendingSnapEval = {
          object: handles.object,
          ...(constrainAxis === undefined ? {} : { constrainAxis }),
        };
      } else {
        clearSnapFeedback();
      }
      invalidate();
      return;
    }
    if (surfaceDrag !== undefined && surfaceDrag.moved && displayed !== undefined) {
      const object = displayed.instance(surfaceDrag.id);
      if (object !== undefined) {
        if (isSnapActive()) pendingSnapEval = { object };
        else clearSnapFeedback();
        invalidate();
      }
    }
  }
  function setMoveSnap(enabled: boolean) {
    if (moveSnap === enabled) return;
    moveSnap = enabled;
    refreshActiveSnapDrag();
  }
  function setSnapModifier(held: boolean) {
    if (snapShiftHeld === held) return;
    snapShiftHeld = held;
    refreshActiveSnapDrag();
    if (tool === 'path' && !pathsRunning) refreshPathDraft(snapShiftHeld);
  }
  function attachHandles() {
    handles.detach();
    const object = selection === undefined ? undefined : displayed?.instance(selection);
    if (
      !runInteraction &&
      object !== undefined &&
      (tool === 'translate' || tool === 'rotate') &&
      ghost === undefined
    ) {
      handles.setMode(tool);
      handles.setSpace(view === 'top' || tool === 'translate' ? 'world' : 'local');
      if (view === 'top') {
        handles.showX = tool === 'translate';
        handles.showY = tool === 'rotate';
        handles.showZ = tool === 'translate';
      } else {
        handles.showX = true;
        handles.showY = true;
        handles.showZ = true;
      }
      handles.attach(object);
    }
  }

  function setPlacement(next?: RenderScene, parent?: Scene3DMount['parent'], anchor?: string) {
    if (ghost !== next) {
      ghost?.root.removeFromParent();
      ghost = next;
      freePlacement = false;
      if (next !== undefined) {
        next.root.visible = false;
        scene.add(next.root);
        canvas.focus({ preventScroll: true });
      }
      attachHandles();
    }
    target = parent;
    placementAnchor = anchor;
    canvas.style.cursor = ghost === undefined ? '' : 'crosshair';
    invalidate();
  }

  function setFreePlacement(free: boolean) {
    if (freePlacement === free) return;
    freePlacement = free;
    invalidate();
  }

  function pointRay(point: Vector2) {
    const rect = canvas.getBoundingClientRect();
    camera.updateMatrixWorld();
    picks.setFromCamera(
      new Vector2(
        ((point.x - rect.left) / rect.width) * 2 - 1,
        -((point.y - rect.top) / rect.height) * 2 + 1,
      ),
      camera,
    );
    return picks.ray;
  }

  function screenPoint(position: Vector3) {
    const rect = canvas.getBoundingClientRect();
    const projected = position.clone().project(camera);
    return {
      x: ((projected.x + 1) / 2) * rect.width,
      y: ((1 - projected.y) / 2) * rect.height,
    };
  }

  function drawing() {
    return tool === 'wire' && pending !== undefined;
  }

  /** Pointer hit on a camera-facing plane through `last`, so drawing tracks the cursor. */
  function cursorPoint(last: Vector3): Vector3 | undefined {
    if (pointer === undefined) return undefined;
    const plane = new Plane().setFromNormalAndCoplanarPoint(
      camera.getWorldDirection(new Vector3()),
      last,
    );
    return pointRay(pointer).intersectPlane(plane, new Vector3()) ?? undefined;
  }

  function draftStart() {
    const anchor = pending === undefined ? undefined : wiring.contactAnchor(pending);
    if (anchor === undefined) return undefined;
    return { anchor, stub: anchor.position.clone().addScaledVector(anchor.normal, WIRE_STUB_MM) };
  }

  function refreshDraft() {
    const start = draftStart();
    if (start === undefined) {
      wiring.setDraft(undefined);
      return;
    }
    const target =
      hovered === undefined || sameContact(hovered, pending)
        ? undefined
        : wiring.contactAnchor(hovered);
    if (target !== undefined) {
      wiring.setDraft(
        wiring.draftRibbon(start.anchor, target, draft, pending?.instance, hovered?.instance),
      );
      return;
    }
    const last = draft.at(-1) ?? start.stub;
    const cursor = cursorPoint(last);
    if (cursor === undefined) {
      wiring.setDraft(undefined);
      return;
    }
    wiring.setDraft(
      wiring.draftRibbon(
        start.anchor,
        { position: cursor, normal: new Vector3(0, 1, 0), tangent: new Vector3(1, 0, 0) },
        draft,
        pending?.instance,
      ),
    );
  }

  function commitCorner() {
    const start = draftStart();
    if (start === undefined) return;
    const last = draft.at(-1) ?? start.stub;
    const cursor = cursorPoint(last);
    if (cursor === undefined || cursor.distanceTo(last) < 0.5) return;
    draft.push(cursor.clone());
    refreshDraft();
    invalidate();
  }

  function finishWire(endpoint: Scene3DContactEndpoint) {
    const start = draftStart();
    if (start === undefined || pending === undefined) return;
    const waypoints: Scene3DWaypointPoint[] = [];
    for (const point of draft) {
      const local = wiring.toLocal(pending.instance, point);
      if (local !== undefined) waypoints.push(local);
    }
    draft.length = 0;
    wiring.setDraft(undefined);
    actions.wire(endpoint, waypoints);
  }

  function hoverContact(endpoint: Scene3DContactEndpoint | undefined, fallback?: Vector2) {
    if (endpoint !== undefined && fallback !== undefined) {
      const pt = pointerLocal(fallback);
      actions.hover(endpoint, pt.x, pt.y);
      return;
    }
    const position = endpoint === undefined ? undefined : wiring.contactPosition(endpoint);
    if (position !== undefined) {
      const screen = screenPoint(position);
      actions.hover(endpoint, screen.x, screen.y);
      return;
    }
    actions.hover(endpoint, 0, 0);
  }

  function updatePlacement() {
    if (ghost === undefined || displayed === undefined) return;
    const hit =
      pointer === undefined
        ? undefined
        : findPlacement(
            displayed,
            pointRay(pointer),
            target,
            view === 'top' && target === undefined ? true : freePlacement,
            floorY,
          );
    ghost.root.visible = hit !== undefined;
    if (hit !== undefined)
      applyPose(ghost.instance(placementAnchor ?? '') ?? ghost.root, hit.worldPose);
    actions.preview(hit?.kind);
    return hit?.pose;
  }
  function setSelection(
    ids: string | readonly string[] | undefined,
    mode: Scene3DTool | undefined,
  ) {
    const normalized = ids === undefined ? [] : typeof ids === 'string' ? [ids] : ids;
    const primary = normalized[0];
    const nextSet = new Set(normalized);
    const sameSet =
      nextSet.size === selectedSet.size && [...nextSet].every((id) => selectedSet.has(id));
    if (selection === primary && sameSet && tool === mode) return;
    if (mode === undefined) cancelPointer();
    else if (mode !== 'select') cancelTouchDrag();
    selection = primary;
    selectedSet = nextSet;
    tool = mode;
    overlay?.setSelectedInstance(primary);
    if (mode !== 'wire') {
      pending = undefined;
      draft.length = 0;
      wiring.setDraft(undefined);
      wiring.setPending(undefined);
    }
    if (mode !== 'path' && pathDraft.length > 0) {
      pathDraft.length = 0;
      pathsLayer.setDraft(undefined);
      actions.pathDraftStatus?.(0);
    } else if (mode !== 'path') {
      pathsLayer.setDraft(undefined);
    }
    canvas.style.cursor = mode === 'path' ? 'crosshair' : '';
    if (mode !== 'translate') {
      clearSnapFeedback();
    }
    wiring.setPadsVisible(mode === 'wire' || probeMode);
    if (mode !== 'wire' && !probeMode && (hovered !== undefined || hoveredWire !== undefined)) {
      hovered = undefined;
      hoveredWire = undefined;
      wiring.setHover(undefined);
      actions.hover(undefined, 0, 0);
      actions.hoverWire(undefined, 0, 0);
    }
    if (mode !== 'translate') {
      clearSnapFeedback();
    }
    attachHandles();
    invalidate();
  }

  function setProbeMode(enabled: boolean) {
    if (probeMode === enabled) return;
    probeMode = enabled;
    wiring.setPadsVisible(tool === 'wire' || probeMode);
    if (!probeMode) {
      hovered = undefined;
      hoveredWire = undefined;
      wiring.setHover(undefined);
      actions.hover(undefined, 0, 0);
      actions.hoverWire(undefined, 0, 0);
      canvas.style.cursor = '';
    }
    invalidate();
  }

  function setElectricalOverlay(overlay: WiringElectricalOverlay | undefined) {
    wiring.setElectricalOverlay(overlay);
  }

  function refreshPathDraft(shiftKey = false) {
    if (tool !== 'path' || pathsRunning || ghost !== undefined) {
      pathsLayer.setDraft(undefined);
      actions.pathDraftStatus?.(0);
      invalidate();
      return;
    }
    let rawCursor: Scene3DPoint3 | undefined;
    if (pointer !== undefined) {
      pointRay(pointer);
      rawCursor = pickPathSurfacePoint(picks, displayed, floorY);
    }
    const cursor =
      rawCursor === undefined ? undefined : snapPathCursorPoint(pathDraft, rawCursor, shiftKey);
    const closingSnap = cursor !== undefined && isClosingPathSnap(pathDraft, cursor);
    pathsLayer.setDraft({
      kind: pathToolKind,
      points: pathDraft,
      ...(cursor === undefined ? {} : { cursorPoint: cursor }),
      closingSnap,
      smooth: pathToolKind !== 'wall',
    });
    actions.pathDraftStatus?.(pathDraft.length);
    invalidate();
  }

  function cancelPathDraft() {
    pathDraft.length = 0;
    refreshPathDraft();
  }

  function popPathDraftPoint() {
    if (pathDraft.length === 0) return;
    pathDraft.pop();
    refreshPathDraft();
  }

  function finishPathDraft(closed: boolean) {
    if (pathDraft.length < 2) return;
    const base: Scene3DPath = {
      id: crypto.randomUUID(),
      kind: pathToolKind,
      pointsMm: [...pathDraft],
      closed,
      smooth: pathToolKind !== 'wall',
      ...(pathToolKind === 'magnetic' ? { magnetic: { channel: 'ac', currentA: 1.0 } } : {}),
      ...(pathToolKind === 'tape' ? { widthMm: 20, color: '#18181b', reflectance: 0.08 } : {}),
      ...(pathToolKind === 'wall' ? { heightMm: 100, thicknessMm: 12, color: '#64748b' } : {}),
    };
    const conformed = conformPathToSurfaces(base, displayed, floorY);
    pathDraft.length = 0;
    refreshPathDraft();
    actions.commitPath?.(conformed);
  }

  function setPaths(
    nextPaths: readonly Scene3DPath[] | undefined,
    nextSelectedId: string | undefined,
    running: boolean,
  ) {
    scenePaths = nextPaths ?? [];
    selectedPathId = nextSelectedId;
    pathsRunning = running;
    pathsLayer.setPaths(scenePaths, selectedPathId, pathsRunning, floorY);
    if (running && pathDraft.length > 0) {
      pathDraft.length = 0;
      pathsLayer.setDraft(undefined);
      actions.pathDraftStatus?.(0);
    }
    invalidate();
  }

  function setPathToolKind(kind: Scene3DPathKind) {
    if (pathToolKind === kind) return;
    pathToolKind = kind;
    if (tool === 'path') refreshPathDraft();
  }

  function reconformPath(path: Scene3DPath): Scene3DPath {
    return conformPathToSurfaces(path, displayed, floorY);
  }

  function setWiring(
    pendingWire: Scene3DContactEndpoint | undefined,
    selected: string | undefined,
  ) {
    if (!sameContact(pendingWire, pending)) {
      pending = pendingWire;
      draft.length = 0;
      wiring.setDraft(undefined);
    }
    pending = pendingWire;
    wiring.setPending(pendingWire);
    wiring.setSelectedWire(selected);
    invalidate();
  }
  function roundCoord(value: number): number {
    const rounded = Math.round(value * 100) / 100;
    return rounded === 0 ? 0 : rounded;
  }
  function roundPoint3(v: Vector3): readonly [number, number, number] {
    return [roundCoord(v.x), roundCoord(v.y), roundCoord(v.z)];
  }
  function pointsClose(
    a: readonly [number, number, number] | undefined,
    b: readonly [number, number, number] | undefined,
  ): boolean {
    if (a === undefined || b === undefined) return a === b;
    return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) <= 0.05;
  }
  function cameraStatesClose(a: Scene3DEditorCamera, b: Scene3DEditorCamera): boolean {
    if (a.mode !== b.mode) return false;
    if (!pointsClose(a.targetMm, b.targetMm)) return false;
    if (!pointsClose(a.positionMm, b.positionMm)) return false;
    if (a.orthoHeightMm !== undefined && b.orthoHeightMm !== undefined) {
      const denom = Math.max(1, Math.abs(b.orthoHeightMm));
      if (Math.abs(a.orthoHeightMm - b.orthoHeightMm) / denom > 0.001) return false;
    } else if (a.orthoHeightMm !== b.orthoHeightMm) {
      return false;
    }
    return true;
  }
  function clearCameraDebounce() {
    if (cameraDebounceTimer !== undefined) {
      window.clearTimeout(cameraDebounceTimer);
      cameraDebounceTimer = undefined;
    }
  }
  function withSuppressedCameraNotify(fn: () => void) {
    const prev = suppressCameraNotify;
    suppressCameraNotify = true;
    clearCameraDebounce();
    try {
      fn();
    } finally {
      suppressCameraNotify = prev;
    }
  }
  function getCameraState(): Scene3DEditorCamera {
    const targetMm = roundPoint3(orbit.target);
    if (view === 'top') {
      const orthoHeightMm = Math.max(0.01, roundCoord(orthoVisibleHeight(orthoCamera)));
      const dir = lastPerspectiveDirection ?? PERSPECTIVE_DIRECTION;
      const dist = Math.max(
        1,
        perspectiveDistanceFromOrthoHeight(orthoHeightMm, perspectiveCamera.fov),
      );
      const pos = orbit.target.clone().addScaledVector(dir, dist);
      return {
        mode: 'top',
        targetMm,
        orthoHeightMm,
        positionMm: roundPoint3(pos),
      };
    }
    return {
      mode: 'perspective',
      targetMm,
      positionMm: roundPoint3(perspectiveCamera.position),
    };
  }
  function emitCameraChange() {
    if (suppressCameraNotify) return;
    const next = getCameraState();
    if (lastEmittedCamera !== undefined && cameraStatesClose(next, lastEmittedCamera)) return;
    lastEmittedCamera = next;
    actions.onCameraChange?.(next);
  }
  function updateOrthoFrustum() {
    const frustum = orthoFrustum(orthoHeight, viewAspect);
    orthoCamera.left = frustum.left;
    orthoCamera.right = frustum.right;
    orthoCamera.top = frustum.top;
    orthoCamera.bottom = frustum.bottom;
    orthoCamera.updateProjectionMatrix();
  }
  /** Perspective-equivalent focus distance of the active view, so view switches keep the scale. */
  function viewDistance(): number {
    return camera === orthoCamera
      ? perspectiveDistanceFromOrthoHeight(orthoVisibleHeight(orthoCamera), perspectiveCamera.fov)
      : perspectiveCamera.position.distanceTo(orbit.target);
  }
  function orient(distance: number, direction: Vector3 = PERSPECTIVE_DIRECTION) {
    withSuppressedCameraNotify(() => {
      if (camera === orthoCamera) {
        orthoHeight = orthoHeightFromPerspective(distance, perspectiveCamera.fov);
        orthoCamera.zoom = 1;
        updateOrthoFrustum();
        orthoCamera.position
          .copy(orbit.target)
          .addScaledVector(TOP_DIRECTION, ORTHO_CAMERA_LIFT_MM);
      } else {
        perspectiveCamera.position.copy(orbit.target).addScaledVector(direction, distance);
      }
      orbit.update();
    });
    invalidate();
  }
  function fit(options?: { readonly notify?: boolean }) {
    if (followTargetId !== undefined) lastFollowPos = undefined;
    const box = displayed === undefined ? new Box3() : new Box3().setFromObject(displayed.root);
    if (box.isEmpty()) {
      orbit.target.set(0, 0, 0);
      orient(180);
    } else {
      const size = box.getBoundingSphere(new Sphere());
      orbit.target.copy(size.center);
      const halfFov = Math.atan(
        Math.tan((perspectiveCamera.fov * Math.PI) / 360) * Math.min(1, perspectiveCamera.aspect),
      );
      orient(Math.max(15, (size.radius * 1.13) / Math.sin(halfFov)));
    }
    if (options?.notify === false) {
      lastEmittedCamera = getCameraState();
    } else {
      emitCameraChange();
    }
  }
  function activateCamera(next: PerspectiveCamera | OrthographicCamera) {
    if (camera === next) return;
    camera = next;
    orbit.object = next;
    handles.camera = next;
    next.updateMatrixWorld();
  }
  function setView(next: Scene3DCamera) {
    const distance = viewDistance();
    const top = next === 'top';
    // Returning from the top view restores the orbit direction it was entered from.
    let direction = PERSPECTIVE_DIRECTION;
    if (top && camera === perspectiveCamera) {
      lastPerspectiveDirection = perspectiveCamera.position.clone().sub(orbit.target).normalize();
    } else if (!top && camera === orthoCamera && lastPerspectiveDirection !== undefined) {
      direction = lastPerspectiveDirection;
    }
    view = next;
    activateCamera(top ? orthoCamera : perspectiveCamera);
    // The 2D top view only pans (middle or right drag) and zooms.
    orbit.enableRotate = !top;
    orbit.mouseButtons = {
      LEFT: null,
      MIDDLE: MOUSE.PAN,
      RIGHT: top ? MOUSE.PAN : MOUSE.ROTATE,
    };
    if (top) clearSnapFeedback();
    attachHandles();
    orient(distance, direction);
    emitCameraChange();
  }
  function setCameraState(state: Scene3DEditorCamera) {
    withSuppressedCameraNotify(() => {
      if (followTargetId !== undefined) lastFollowPos = undefined;
      orbit.target.set(...state.targetMm);
      const top = state.mode === 'top';
      if (top) {
        if (state.positionMm !== undefined) {
          const dir = new Vector3(...state.positionMm).sub(orbit.target);
          if (dir.lengthSq() > 1e-6) {
            lastPerspectiveDirection = dir.normalize();
          }
        }
        view = 'top';
        activateCamera(orthoCamera);
        orbit.enableRotate = false;
        orbit.mouseButtons = { LEFT: null, MIDDLE: MOUSE.PAN, RIGHT: MOUSE.PAN };
        clearSnapFeedback();
        attachHandles();
        orthoHeight = state.orthoHeightMm ?? orthoHeightFromPerspective(180, perspectiveCamera.fov);
        orthoCamera.zoom = 1;
        updateOrthoFrustum();
        orthoCamera.position
          .copy(orbit.target)
          .addScaledVector(TOP_DIRECTION, ORTHO_CAMERA_LIFT_MM);
        orbit.update();
      } else {
        view = 'perspective';
        activateCamera(perspectiveCamera);
        orbit.enableRotate = true;
        orbit.mouseButtons = { LEFT: null, MIDDLE: MOUSE.PAN, RIGHT: MOUSE.ROTATE };
        attachHandles();
        if (state.positionMm !== undefined) {
          perspectiveCamera.position.set(...state.positionMm);
          if (perspectiveCamera.position.distanceTo(orbit.target) <= 1e-3) {
            perspectiveCamera.position
              .copy(orbit.target)
              .addScaledVector(PERSPECTIVE_DIRECTION, 180);
          }
        } else {
          perspectiveCamera.position.copy(orbit.target).addScaledVector(PERSPECTIVE_DIRECTION, 180);
        }
        lastPerspectiveDirection = perspectiveCamera.position.clone().sub(orbit.target).normalize();
        orbit.update();
      }
      lastEmittedCamera = getCameraState();
    });
    invalidate();
  }
  function setFollowTarget(id: string | undefined) {
    if (followTargetId === id) return;
    followTargetId = id;
    lastFollowPos = undefined;
    if (id !== undefined && displayed !== undefined) {
      const targetPose = displayed.liveWorldPose(id);
      if (targetPose !== undefined) {
        _followPos.set(...targetPose.positionMm);
        _followDelta.subVectors(camera.position, orbit.target);
        orbit.target.copy(_followPos);
        camera.position.copy(_followPos).add(_followDelta);
        camera.lookAt(orbit.target);
        camera.updateMatrixWorld();
        lastFollowPos = _followPos.clone();
        invalidate();
      }
    }
  }

  function resizeViewport() {
    const width = Math.max(1, host.clientWidth);
    const height = Math.max(1, host.clientHeight);
    renderer.setSize(width, height, false);
    viewAspect = width / height;
    perspectiveCamera.aspect = viewAspect;
    perspectiveCamera.updateProjectionMatrix();
    updateOrthoFrustum();
    invalidate();
  }
  const resize = new ResizeObserver(resizeViewport);
  resize.observe(host);
  resizeViewport();
  orbit.addEventListener('start', () => {
    orbitInteracting = true;
    clearCameraDebounce();
  });
  orbit.addEventListener('end', () => {
    orbitInteracting = false;
    clearCameraDebounce();
    emitCameraChange();
  });
  orbit.addEventListener('change', () => {
    maintainOrbitDistance(orbit);
    invalidate();
    if (!orbitInteracting && !suppressCameraNotify) {
      clearCameraDebounce();
      cameraDebounceTimer = window.setTimeout(() => {
        cameraDebounceTimer = undefined;
        emitCameraChange();
      }, 300);
    }
  });
  function recordLastPointer(event: PointerEvent) {
    lastPointer = { x: event.clientX, y: event.clientY };
  }
  function intersectHorizontalPlane(
    clientX: number,
    clientY: number,
    planeY: number,
    out: Vector3,
  ): Vector3 | undefined {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return undefined;
    const ray = pointRay(new Vector2(clientX, clientY));
    _topRotatePlane.set(_topRotateUp, -planeY);
    return ray.intersectPlane(_topRotatePlane, out) ?? undefined;
  }

  handles.addEventListener('change', invalidate);
  handles.addEventListener('mouseDown', () => {
    topRotateDrag = undefined;
    if (handles.object === undefined) return;
    startPose = readPose(handles.object);
    if (selection !== undefined) beginDragContext(selection, handles.object);
    else dragContext = undefined;
    if (view === 'top' && tool === 'rotate' && lastPointer !== undefined) {
      handles.object.updateWorldMatrix(true, false);
      handles.object.getWorldPosition(_topRotateWorldPos);
      const startWorldQuat = handles.object.getWorldQuaternion(new Quaternion());
      const parentInvQuat = new Quaternion();
      if (handles.object.parent !== null) {
        handles.object.parent.updateWorldMatrix(true, false);
        handles.object.parent.getWorldQuaternion(_topRotateParentQuat);
        parentInvQuat.copy(_topRotateParentQuat).invert();
      }
      const hit = intersectHorizontalPlane(
        lastPointer.x,
        lastPointer.y,
        _topRotateWorldPos.y,
        _topRotateHit,
      );
      if (hit !== undefined) {
        topRotateDrag = {
          centerX: _topRotateWorldPos.x,
          centerY: _topRotateWorldPos.y,
          centerZ: _topRotateWorldPos.z,
          startX: hit.x,
          startZ: hit.z,
          startWorldQuat,
          parentInvQuat,
        };
      }
    }
    dragging = true;
    orbit.enabled = false;
  });
  handles.addEventListener('objectChange', () => {
    if (!dragging || selection === undefined || handles.object === undefined) return;
    if (topRotateDrag !== undefined && lastPointer !== undefined) {
      const hit = intersectHorizontalPlane(
        lastPointer.x,
        lastPointer.y,
        topRotateDrag.centerY,
        _topRotateHit,
      );
      if (hit !== undefined) {
        const delta = topViewRotationDeltaRad(
          topRotateDrag.centerX,
          topRotateDrag.centerZ,
          topRotateDrag.startX,
          topRotateDrag.startZ,
          hit.x,
          hit.z,
        );
        if (delta !== undefined) {
          _topRotateDeltaQuat
            .setFromAxisAngle(_topRotateUp, delta)
            .multiply(topRotateDrag.startWorldQuat);
          handles.object.quaternion
            .copy(topRotateDrag.parentInvQuat)
            .multiply(_topRotateDeltaQuat)
            .normalize();
          handles.object.updateMatrixWorld(true);
        }
      }
    }
    if (isSnapActive()) {
      const axis = handles.axis;
      const constrainAxis = axis === 'X' || axis === 'Y' || axis === 'Z' ? axis : undefined;
      pendingSnapEval = {
        object: handles.object,
        ...(constrainAxis === undefined ? {} : { constrainAxis }),
      };
      invalidate();
      return;
    }
    if (dragContext?.lastSnap !== undefined || snapMarker.visible) {
      clearSnapFeedback();
    }
    emitDraftPose(selection, readPose(handles.object));
  });
  handles.addEventListener('mouseUp', () => {
    const object = handles.object;
    const id = selection;
    const before = startPose;
    const ctx = dragContext;
    topRotateDrag = undefined;
    startPose = undefined;
    dragging = false;
    orbit.enabled = true;
    clickStart = undefined;
    if (object === undefined || id === undefined || before === undefined) {
      clearSnapFeedback();
      dragContext = undefined;
      return;
    }
    commitDragResult(id, object, before, ctx);
    dragContext = undefined;
  });

  // Re-enable OrbitControls before its pointerdown listener handles the second finger.
  function handOffPinch(event: PointerEvent) {
    if (runInteraction && event.pointerType === 'touch' && !event.isPrimary) {
      clickStart = undefined;
      if (touchRing.isConnected) endWrenchDrag();
    }
  }
  function preventGrabMenu(event: MouseEvent) {
    if (touchRing.isConnected) event.preventDefault();
  }
  function pointerDown(event: PointerEvent) {
    if (event.button !== 0 || tool === undefined || wrenchDrag !== undefined) return;
    if (runInteraction && event.pointerType === 'touch' && !event.isPrimary) return;
    canvas.focus({ preventScroll: true });
    if (runInteraction === 'upright') {
      clickStart = new Vector2(event.clientX, event.clientY);
      return;
    }
    if (runInteraction === 'push' && displayed !== undefined && actions.applyWrench !== undefined) {
      const point = new Vector2(event.clientX, event.clientY);
      pointRay(point);
      const hit = firstSceneHit();
      const body =
        hit === undefined ? undefined : displayed.pickBody(hit.object, { dynamicOnly: true });
      const bodyGroup =
        body === undefined ? undefined : displayed.frame(body.instanceId, body.bodyId);
      if (hit !== undefined && body !== undefined && bodyGroup !== undefined) {
        const localPoint = hit.point.clone().applyMatrix4(bodyGroup.matrixWorld.clone().invert());
        const touch = event.pointerType === 'touch';
        const gesture = beginWrenchGesture(touch, event.shiftKey, () => {
          touchRing.dataset.mode = 'point';
          wrenchArrow.setColor(0xfb923c);
          navigator.vibrate?.(12);
        });
        wrenchArrow.setColor(gesture.mode === 'point' ? 0xfb923c : 0x38bdf8);
        if (touch) {
          positionTouchRing(event);
          touchRing.dataset.mode = gesture.mode;
          host.append(touchRing);
        }
        wrenchDrag = {
          instanceId: body.instanceId,
          bodyId: body.bodyId,
          bodyGroup,
          gesture,
          localPointMm: [localPoint.x, localPoint.y, localPoint.z],
          plane: new Plane().setFromNormalAndCoplanarPoint(
            camera.getWorldDirection(new Vector3()),
            hit.point,
          ),
          screenStart: point,
          targetWorld: hit.point.clone(),
          rayDirection: picks.ray.direction.clone(),
          pointerId: event.pointerId,
        };
        orbit.enabled = false;
        canvas.setPointerCapture(event.pointerId);
        clickStart = undefined;
        return;
      }
    }
    if (controlsEnabled && !runInteraction && ghost === undefined && displayed !== undefined) {
      const point = new Vector2(event.clientX, event.clientY);
      pointRay(point);
      const hit = firstSceneHit();
      const picked = hit === undefined ? undefined : displayed.pickControl(hit.object);
      if (hit !== undefined && picked !== undefined) {
        const anchorWorld = hit.point.clone();
        hoveredControl = { control: picked, anchorWorld };
        controlDrag = {
          control: picked,
          anchorWorld,
          pointerId: event.pointerId,
          screenStart: point,
          lastScreen: point.clone(),
          rawValue: picked.value,
          moved: false,
        };
        if (picked.control.kind === 'button') {
          picked.applyUserValue(1);
        }
        emitControlHover(picked, anchorWorld, picked.control.kind === 'button');
        orbit.enabled = false;
        canvas.setPointerCapture(event.pointerId);
        clickStart = undefined;
        return;
      }
      const touchHit = displayed.pickTouchSurface(picks);
      if (touchHit !== undefined) {
        touchDrag = {
          surface: touchHit.surface,
          pointerId: event.pointerId,
          lastCoords: touchHit.coords,
        };
        touchHit.surface.emit({ phase: 'down', ...touchHit.coords });
        orbit.enabled = false;
        canvas.setPointerCapture(event.pointerId);
        clickStart = undefined;
        return;
      }
    }
    if (tool === 'wire' && displayed !== undefined) {
      pointRay(new Vector2(event.clientX, event.clientY));
      const handle = wiring.pickHandle(picks);
      const instance = handle === undefined ? undefined : wiring.fromInstance(handle.wireId);
      if (handle !== undefined && instance !== undefined) {
        handleDrag = {
          wireId: handle.wireId,
          index: handle.index,
          instance,
          plane: new Plane().setFromNormalAndCoplanarPoint(
            camera.getWorldDirection(new Vector3()),
            handle.point,
          ),
          origin: handle.point.clone(),
          point: handle.point.clone(),
        };
        orbit.enabled = false;
        canvas.setPointerCapture(event.pointerId);
        clickStart = undefined;
        return;
      }
    }
    if (
      !pathsRunning &&
      (tool === 'select' || tool === 'path') &&
      ghost === undefined &&
      selectedPathId !== undefined &&
      displayed !== undefined
    ) {
      const point = new Vector2(event.clientX, event.clientY);
      pointRay(point);
      const handle = pathsLayer.pickHandle(picks);
      const path =
        handle === undefined ? undefined : scenePaths.find((p) => p.id === handle.pathId);
      if (handle !== undefined && path !== undefined) {
        pathHandleDrag = {
          pathId: handle.pathId,
          index: handle.index,
          currentPoints: path.pointsMm.map(([x, y, z]) => [x, y, z] as const),
          screenStart: point,
          moved: false,
        };
        orbit.enabled = false;
        canvas.setPointerCapture(event.pointerId);
        clickStart = undefined;
        return;
      }
    }
    snapShiftHeld = event.shiftKey;
    if (!dragging && isSnapActive() && selection !== undefined && displayed !== undefined) {
      const point = new Vector2(event.clientX, event.clientY);
      pointRay(point);
      const hit = firstSceneHit();
      if (hit !== undefined && displayed.pick(hit.object) === selection) {
        const object = displayed.instance(selection);
        if (object !== undefined) {
          beginDragContext(selection, object);
          surfaceDrag = {
            id: selection,
            pointerId: event.pointerId,
            screenStart: point,
            moved: false,
          };
          canvas.setPointerCapture(event.pointerId);
          clickStart = point;
          return;
        }
      }
    }
    if (
      !dragging &&
      tool === 'select' &&
      !runInteraction &&
      ghost === undefined &&
      displayed !== undefined
    ) {
      const point = new Vector2(event.clientX, event.clientY);
      pointRay(point);
      const hit = firstSceneHit();
      const pickedId = hit === undefined ? undefined : displayed.pick(hit.object);
      const pathHit = pickedId === undefined ? pathsLayer.pickPath(picks) : undefined;
      if (pickedId === undefined && pathHit === undefined) {
        const local = pointerLocal(point);
        marquee = {
          pointerId: event.pointerId,
          startLocal: local,
          currentLocal: local,
          moved: false,
        };
        canvas.setPointerCapture(event.pointerId);
        clickStart = point;
        return;
      }
    }
    if (!dragging) clickStart = new Vector2(event.clientX, event.clientY);
  }
  function projectInstanceScreenRect(id: string): ScreenRect | undefined {
    if (displayed === undefined) return undefined;
    const box = displayed.instanceBoundingBox(id, new Box3(), true);
    if (box.isEmpty()) return undefined;
    const width = Math.max(1, host.clientWidth);
    const height = Math.max(1, host.clientHeight);
    camera.updateMatrixWorld();
    const corner = new Vector3();
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let visibleCorners = 0;
    for (let ix = 0; ix < 2; ix += 1) {
      for (let iy = 0; iy < 2; iy += 1) {
        for (let iz = 0; iz < 2; iz += 1) {
          corner.set(
            ix === 0 ? box.min.x : box.max.x,
            iy === 0 ? box.min.y : box.max.y,
            iz === 0 ? box.min.z : box.max.z,
          );
          corner.project(camera);
          if (corner.z > 1 || corner.z < -1) continue;
          const sx = (corner.x * 0.5 + 0.5) * width;
          const sy = (-corner.y * 0.5 + 0.5) * height;
          minX = Math.min(minX, sx);
          minY = Math.min(minY, sy);
          maxX = Math.max(maxX, sx);
          maxY = Math.max(maxY, sy);
          visibleCorners += 1;
        }
      }
    }
    return visibleCorners === 0 ? undefined : { minX, minY, maxX, maxY };
  }
  function updateMarqueeOverlay() {
    if (marquee === undefined || !marquee.moved) {
      marqueeBox.hidden = true;
      return;
    }
    const left = Math.min(marquee.startLocal.x, marquee.currentLocal.x);
    const top = Math.min(marquee.startLocal.y, marquee.currentLocal.y);
    const width = Math.abs(marquee.currentLocal.x - marquee.startLocal.x);
    const height = Math.abs(marquee.currentLocal.y - marquee.startLocal.y);
    marqueeBox.hidden = false;
    marqueeBox.style.left = `${left}px`;
    marqueeBox.style.top = `${top}px`;
    marqueeBox.style.width = `${width}px`;
    marqueeBox.style.height = `${height}px`;
  }
  function pointerUp(event: PointerEvent) {
    if (event.button !== 0) return;
    if (marquee !== undefined) {
      const m = marquee;
      marquee = undefined;
      marqueeBox.hidden = true;
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
      orbit.enabled = true;
      if (m.moved && displayed !== undefined) {
        clickStart = undefined;
        const rect: ScreenRect = {
          minX: m.startLocal.x,
          minY: m.startLocal.y,
          maxX: m.currentLocal.x,
          maxY: m.currentLocal.y,
        };
        const items = Array.from(displayed.placements.keys()).map((id) => ({
          id,
          bounds: projectInstanceScreenRect(id),
        }));
        const nextIds = selectMarqueeInstances(
          items,
          rect,
          Array.from(selectedSet),
          event.shiftKey,
        );
        if (actions.selectMany !== undefined) {
          actions.selectMany(nextIds);
        } else {
          actions.select(nextIds[0]);
        }
        return;
      }
    }
    if (pathHandleDrag !== undefined) {
      const drag = pathHandleDrag;
      pathHandleDrag = undefined;
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
      orbit.enabled = true;
      clickStart = undefined;
      if (drag.moved) {
        actions.updatePathPoints?.(drag.pathId, drag.currentPoints);
      } else {
        pathsLayer.setPaths(scenePaths, selectedPathId, pathsRunning, floorY);
        invalidate();
      }
      return;
    }
    if (surfaceDrag !== undefined) {
      const drag = surfaceDrag;
      surfaceDrag = undefined;
      const ctx = dragContext;
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
      orbit.enabled = true;
      if (drag.moved && displayed !== undefined && ctx !== undefined) {
        clickStart = undefined;
        const object = displayed.instance(drag.id);
        if (object !== undefined) {
          commitDragResult(drag.id, object, ctx.startPose, ctx);
        } else {
          clearSnapFeedback();
        }
        dragContext = undefined;
        return;
      }
      clearSnapFeedback();
      dragContext = undefined;
    }
    if (wrenchDrag !== undefined) {
      if (event.pointerId !== wrenchDrag.pointerId) return;
      const drag = wrenchDrag;
      endWrenchDrag();
      if (drag.gesture.tap && actions.applyWrench !== undefined) {
        const dir = drag.rayDirection;
        actions.applyWrench({
          instanceId: drag.instanceId,
          bodyId: drag.bodyId,
          forceN: [dir.x * 1.6, dir.y * 1.6, dir.z * 1.6],
          localPointMm: drag.localPointMm,
          durationMs: 70,
        });
      }
      invalidate();
      return;
    }
    if (touchDrag !== undefined) {
      if (event.pointerId !== touchDrag.pointerId) return;
      const drag = touchDrag;
      touchDrag = undefined;
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
      orbit.enabled = true;
      clickStart = undefined;
      if (displayed !== undefined) {
        pointRay(new Vector2(event.clientX, event.clientY));
        if (drag.surface.surface.trackMove === true) {
          const projected = displayed.projectTouchSurface(drag.surface, picks);
          if (projected !== undefined) {
            drag.surface.emit({ phase: 'up', ...projected });
          } else {
            drag.surface.emit({ phase: 'cancel', ...drag.lastCoords });
          }
        } else {
          const hit = displayed.pickTouchSurface(picks);
          if (hit !== undefined && hit.surface === drag.surface) {
            drag.surface.emit({ phase: 'up', ...hit.coords });
          } else {
            drag.surface.emit({ phase: 'cancel', ...drag.lastCoords });
          }
        }
      } else {
        drag.surface.emit({ phase: 'cancel', ...drag.lastCoords });
      }
      return;
    }
    if (controlDrag !== undefined) {
      const drag = controlDrag;
      controlDrag = undefined;
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
      orbit.enabled = true;
      clickStart = undefined;
      if (drag.control.control.kind === 'button') {
        drag.control.applyUserValue(0);
      } else if (drag.control.control.kind === 'toggle' && !drag.moved) {
        drag.control.applyUserValue(drag.control.value >= 0.5 ? 0 : 1);
      } else if (drag.control.control.kind === 'knob' && !drag.moved) {
        actions.select(drag.control.instanceId);
      }
      if (hoveredControl?.control === drag.control) {
        emitControlHover(drag.control, drag.anchorWorld, false);
      } else {
        clearHoveredControl();
      }
      return;
    }
    if (handleDrag !== undefined) {
      const drag = handleDrag;
      handleDrag = undefined;
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
      orbit.enabled = true;
      wiring.clearWaypointPreview();
      clickStart = undefined;
      if (drag.point.distanceToSquared(drag.origin) > 0.25) {
        const local = wiring.toLocal(drag.instance, drag.point);
        if (local !== undefined) actions.moveWaypoint(drag.wireId, drag.index, local);
      }
      return;
    }
    const start = clickStart;
    clickStart = undefined;
    if (
      dragging ||
      start === undefined ||
      displayed === undefined ||
      start.distanceToSquared(new Vector2(event.clientX, event.clientY)) >
        (runInteraction === 'upright' && event.pointerType === 'touch' ? 64 : 16)
    )
      return;
    const point = new Vector2(event.clientX, event.clientY);
    if (runInteraction === 'upright') {
      pointRay(point);
      const hit = firstSceneHit();
      const body = hit && displayed.pickBody(hit.object, { dynamicOnly: true });
      if (body) actions.applyWrench?.({ ...body, upright: true });
      return;
    }
    if (ghost !== undefined) {
      pointer = point;
      freePlacement = event.altKey;
      const pose = updatePlacement();
      if (pose !== undefined) actions.place(pose);
      invalidate();
      return;
    }
    pointRay(point);
    if (tool === 'path' && !pathsRunning) {
      const rawPt = pickPathSurfacePoint(picks, displayed, floorY);
      if (rawPt === undefined) return;
      const pt = snapPathCursorPoint(pathDraft, rawPt, event.shiftKey);
      if (isClosingPathSnap(pathDraft, pt)) {
        finishPathDraft(true);
        return;
      }
      const prev = pathDraft.at(-1);
      if (
        prev === undefined ||
        Math.hypot(pt[0] - prev[0], pt[1] - prev[1], pt[2] - prev[2]) >= 2
      ) {
        pathDraft.push(pt);
        refreshPathDraft(event.shiftKey);
      }
      return;
    }
    if (tool === 'wire') {
      if (pending !== undefined) {
        const hit = wiring.pick(picks);
        if (hit?.kind === 'contact') {
          if (!sameContact(hit.endpoint, pending)) finishWire(hit.endpoint);
          return;
        }
        // A touch tap can land without any preceding pointermove.
        pointer = point;
        commitCorner();
        return;
      }
      const target = wiring.pick(picks);
      if (target?.kind === 'contact') {
        hovered = target.endpoint;
        hoveredWire = undefined;
        wiring.setHover(target.endpoint);
        actions.hoverWire(undefined, 0, 0);
        hoverContact(target.endpoint, point);
        actions.wire(target.endpoint);
        refreshDraft();
      } else if (target?.kind === 'wire') {
        hovered = undefined;
        hoveredWire = target.id;
        wiring.setHover(undefined);
        actions.hover(undefined, 0, 0);
        const cursor = pointerLocal(point);
        actions.hoverWire(target.id, cursor.x, cursor.y);
        actions.selectWire(target.id);
      } else {
        hovered = undefined;
        hoveredWire = undefined;
        wiring.setHover(undefined);
        actions.hover(undefined, 0, 0);
        actions.hoverWire(undefined, 0, 0);
        actions.selectWire(undefined);
      }
      return;
    }
    const hit = firstSceneHit();
    const pickedId = hit === undefined ? undefined : displayed.pick(hit.object);
    if (pickedId !== undefined) {
      actions.select(pickedId, event.shiftKey);
      return;
    }
    const pathHit = pathsLayer.pickPath(picks);
    if (pathHit !== undefined && actions.selectPath !== undefined) {
      actions.selectPath(pathHit.pathId);
      return;
    }
    if (!event.shiftKey) actions.select(undefined);
  }
  function pointerMove(event: PointerEvent) {
    if (wrenchDrag !== undefined && event.pointerId !== wrenchDrag.pointerId) return;
    if (touchDrag !== undefined && event.pointerId !== touchDrag.pointerId) return;
    pointer = new Vector2(event.clientX, event.clientY);
    if (marquee !== undefined) {
      marquee.currentLocal = pointerLocal(pointer);
      if (
        !marquee.moved &&
        Math.hypot(
          marquee.currentLocal.x - marquee.startLocal.x,
          marquee.currentLocal.y - marquee.startLocal.y,
        ) > 4
      ) {
        marquee.moved = true;
        orbit.enabled = false;
      }
      updateMarqueeOverlay();
      return;
    }
    if (event.shiftKey !== snapShiftHeld) {
      snapShiftHeld = event.shiftKey;
      refreshActiveSnapDrag();
    }
    if (surfaceDrag !== undefined && displayed !== undefined) {
      const object = displayed.instance(surfaceDrag.id);
      if (object !== undefined) {
        if (!surfaceDrag.moved && pointer.distanceToSquared(surfaceDrag.screenStart) > 16) {
          surfaceDrag.moved = true;
          orbit.enabled = false;
        }
        if (surfaceDrag.moved) {
          if (isSnapActive()) {
            pendingSnapEval = { object };
          } else {
            clearSnapFeedback();
          }
          invalidate();
        }
      }
      return;
    }
    if (touchDrag !== undefined && displayed !== undefined) {
      if (touchDrag.surface.surface.trackMove === true) {
        pointRay(pointer);
        const projected = displayed.projectTouchSurface(touchDrag.surface, picks);
        if (projected !== undefined) {
          touchDrag.lastCoords = projected;
          touchDrag.surface.emit({ phase: 'move', ...projected });
        }
      }
      return;
    }
    if (controlDrag !== undefined) {
      if (!controlDrag.moved && pointer.distanceToSquared(controlDrag.screenStart) > 16) {
        controlDrag.moved = true;
      }
      if (controlDrag.moved && controlDrag.control.control.kind === 'knob') {
        const dx = pointer.x - controlDrag.lastScreen.x;
        const dy = pointer.y - controlDrag.lastScreen.y;
        const stepped = stepKnobDrag(
          controlDrag.control.control,
          controlDrag.rawValue,
          dx,
          dy,
          event.shiftKey,
        );
        controlDrag.rawValue = stepped.nextRaw;
        controlDrag.control.applyUserValue(stepped.value);
        emitControlHover(controlDrag.control, controlDrag.anchorWorld, true);
      }
      controlDrag.lastScreen.copy(pointer);
      return;
    }
    if (wrenchDrag !== undefined) {
      wrenchDrag.gesture.move(pointer.distanceToSquared(wrenchDrag.screenStart));
      if (!wrenchDrag.gesture.moved) return;
      if (event.pointerType === 'touch') positionTouchRing(event);
      pointRay(pointer);
      const hitPoint = picks.ray.intersectPlane(wrenchDrag.plane, new Vector3());
      if (hitPoint !== null) {
        wrenchDrag.targetWorld.copy(hitPoint);
        actions.applyWrench?.({
          instanceId: wrenchDrag.instanceId,
          bodyId: wrenchDrag.bodyId,
          localPointMm: wrenchDrag.localPointMm,
          drag: { mode: wrenchDrag.gesture.mode, targetMm: hitPoint.toArray() },
        });
      }
      invalidate();
      return;
    }
    if (handleDrag !== undefined) {
      pointRay(pointer);
      const next = picks.ray.intersectPlane(handleDrag.plane, new Vector3());
      if (next !== null) {
        handleDrag.point.copy(next);
        wiring.setWaypointPreview(handleDrag.wireId, handleDrag.index, next);
      }
      return;
    }
    if (pathHandleDrag !== undefined) {
      if (!pathHandleDrag.moved && pointer.distanceToSquared(pathHandleDrag.screenStart) > 4) {
        pathHandleDrag.moved = true;
      }
      if (pathHandleDrag.moved) {
        pointRay(pointer);
        const rawPt = pickPathSurfacePoint(picks, displayed, floorY);
        const path = scenePaths.find((p) => p.id === pathHandleDrag!.pathId);
        if (rawPt !== undefined && path !== undefined) {
          const updated = path.pointsMm.map((pt, i) => (i === pathHandleDrag!.index ? rawPt : pt));
          const conformed = conformPathToSurfaces(
            { ...path, pointsMm: updated },
            displayed,
            floorY,
          );
          pathHandleDrag.currentPoints = [...conformed.pointsMm];
          pathsLayer.setPaths(
            scenePaths.map((p) => (p.id === conformed.id ? conformed : p)),
            selectedPathId,
            pathsRunning,
            floorY,
          );
          invalidate();
        }
      }
      return;
    }
    if (ghost !== undefined) {
      freePlacement = event.altKey;
      invalidate();
      return;
    }
    if (controlsEnabled && !runInteraction && displayed !== undefined) {
      pointRay(pointer);
      const hit = firstSceneHit();
      const picked = hit === undefined ? undefined : displayed.pickControl(hit.object);
      if (hit !== undefined && picked !== undefined) {
        const anchorWorld = hit.point.clone();
        hoveredControl = { control: picked, anchorWorld };
        canvas.style.cursor = picked.control.kind === 'knob' ? 'ns-resize' : 'pointer';
        emitControlHover(picked, anchorWorld, false);
        return;
      }
      clearHoveredControl();
      if (displayed.pickTouchSurface(picks) !== undefined) {
        canvas.style.cursor = 'pointer';
      }
      return;
    }
    if (tool === 'path' && !pathsRunning && ghost === undefined && displayed !== undefined) {
      refreshPathDraft(event.shiftKey);
      return;
    }
    if ((tool !== 'wire' && !probeMode) || displayed === undefined) return;
    pointRay(pointer);
    const target = wiring.pick(picks);
    const endpoint = target?.kind === 'contact' ? target.endpoint : undefined;
    const wire =
      (pending === undefined || probeMode) && target?.kind === 'wire' ? target.id : undefined;
    const cursor = pointerLocal(pointer);
    if (probeMode) {
      canvas.style.cursor = target !== undefined ? 'crosshair' : '';
    }
    if (sameContact(endpoint, hovered) && wire === hoveredWire) {
      if (endpoint !== undefined) {
        hoverContact(endpoint, pointer);
      } else if (wire !== undefined) {
        actions.hoverWire(wire, cursor.x, cursor.y);
      }
      if (tool === 'wire' && drawing()) refreshDraft();
      return;
    }
    hovered = endpoint;
    hoveredWire = wire;
    wiring.setHover(endpoint);
    if (endpoint !== undefined) {
      actions.hoverWire(undefined, 0, 0);
      hoverContact(endpoint, pointer);
    } else if (wire !== undefined && target !== undefined) {
      actions.hover(undefined, 0, 0);
      actions.hoverWire(wire, cursor.x, cursor.y);
    } else {
      actions.hover(undefined, 0, 0);
      actions.hoverWire(undefined, 0, 0);
    }
    if (tool === 'wire' && drawing()) refreshDraft();
    invalidate();
  }
  function doubleClick(event: MouseEvent) {
    if (controlsEnabled && !runInteraction && displayed !== undefined) {
      pointRay(new Vector2(event.clientX, event.clientY));
      const hit = firstSceneHit();
      const picked = hit === undefined ? undefined : displayed.pickControl(hit.object);
      if (
        hit !== undefined &&
        picked !== undefined &&
        picked.control.kind === 'knob' &&
        !picked.control.continuous
      ) {
        const anchorWorld = hit.point.clone();
        picked.applyUserValue(picked.defaultValue);
        hoveredControl = { control: picked, anchorWorld };
        emitControlHover(picked, anchorWorld, false);
        return;
      }
    }
    if (tool === 'path' && !pathsRunning && ghost === undefined) {
      if (pathDraft.length >= 2) finishPathDraft(false);
      return;
    }
    if (
      tool === 'select' &&
      !pathsRunning &&
      selectedPathId !== undefined &&
      displayed !== undefined
    ) {
      const point = new Vector2(event.clientX, event.clientY);
      pointRay(point);
      const handle = pathsLayer.pickHandle(picks);
      if (handle !== undefined) {
        const path = scenePaths.find((p) => p.id === handle.pathId);
        if (path !== undefined && path.pointsMm.length > 2) {
          const nextPoints = path.pointsMm.filter((_, idx) => idx !== handle.index);
          actions.updatePathPoints?.(path.id, nextPoints);
          return;
        }
      }
      const pathHit = pathsLayer.pickPath(picks);
      if (pathHit !== undefined) {
        const path = scenePaths.find((p) => p.id === pathHit.pathId);
        if (path !== undefined) {
          const pt: Scene3DPoint3 = [pathHit.point.x, pathHit.point.y, pathHit.point.z];
          const insertAt = pathInsertionIndex(path, pt);
          const nextPoints = [...path.pointsMm];
          nextPoints.splice(insertAt, 0, pt);
          actions.updatePathPoints?.(path.id, nextPoints);
          return;
        }
      }
    }
    if (tool !== 'wire' || displayed === undefined || pending !== undefined) return;
    const point = new Vector2(event.clientX, event.clientY);
    pointRay(point);
    const handle = wiring.pickHandle(picks);
    if (handle !== undefined) {
      actions.removeWaypoint(handle.wireId, handle.index);
      return;
    }
    const target = wiring.pick(picks);
    if (target?.kind !== 'wire') return;
    const instance = wiring.fromInstance(target.id);
    if (instance === undefined) return;
    const worldPoint = target.point.clone();
    const local = wiring.toLocal(instance, worldPoint);
    if (local === undefined) return;
    actions.addWaypoint(target.id, local, wiring.insertionIndex(target.id, worldPoint));
  }
  function wheelControl(event: WheelEvent) {
    if (!controlsEnabled || runInteraction || displayed === undefined) return;
    const active =
      controlDrag?.control.control.kind === 'knob'
        ? { control: controlDrag.control, anchorWorld: controlDrag.anchorWorld, active: true }
        : event.altKey && hoveredControl?.control.control.kind === 'knob'
          ? {
              control: hoveredControl.control,
              anchorWorld: hoveredControl.anchorWorld,
              active: false,
            }
          : undefined;
    if (active === undefined || active.control.control.kind !== 'knob') return;
    if (event.deltaY === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const dir = event.deltaY < 0 ? 1 : -1;
    const next = stepKnobDetent(active.control.control, active.control.value, dir, event.shiftKey);
    active.control.applyUserValue(next);
    if (controlDrag !== undefined && controlDrag.control === active.control) {
      controlDrag.rawValue = next;
    }
    emitControlHover(active.control, active.anchorWorld, active.active);
  }
  function pointerLeave() {
    pointer = undefined;
    if (controlDrag === undefined) clearHoveredControl();
    if (hovered !== undefined || hoveredWire !== undefined) {
      hovered = undefined;
      hoveredWire = undefined;
      wiring.setHover(undefined);
      actions.hover(undefined, 0, 0);
      actions.hoverWire(undefined, 0, 0);
    }
    if (drawing()) refreshDraft();
    if (tool === 'path' && !pathsRunning) refreshPathDraft();
    if (ghost !== undefined) invalidate();
  }
  function endWrenchDrag() {
    const drag = wrenchDrag;
    if (drag === undefined) return;
    wrenchDrag = undefined;
    drag.gesture.dispose();
    touchRing.remove();
    wrenchArrow.visible = false;
    orbit.enabled = true;
    if (canvas.hasPointerCapture(drag.pointerId)) canvas.releasePointerCapture(drag.pointerId);
    if (drag.gesture.moved) {
      actions.applyWrench?.({ instanceId: drag.instanceId, bodyId: drag.bodyId, drag: null });
    }
    invalidate();
  }
  function lostCapture(event: PointerEvent) {
    if (event.pointerId === wrenchDrag?.pointerId) endWrenchDrag();
    if (event.pointerId === touchDrag?.pointerId) cancelTouchDrag();
  }
  function cancelPointer(event?: PointerEvent) {
    clickStart = undefined;
    if (touchDrag !== undefined) {
      if (event === undefined || event.pointerId === touchDrag.pointerId) cancelTouchDrag();
      return;
    }
    if (controlDrag !== undefined) {
      const drag = controlDrag;
      controlDrag = undefined;
      if (drag.control.control.kind === 'button') drag.control.applyUserValue(0);
      orbit.enabled = true;
      if (canvas.hasPointerCapture(drag.pointerId)) canvas.releasePointerCapture(drag.pointerId);
      clearHoveredControl();
      invalidate();
      return;
    }
    if (wrenchDrag !== undefined) {
      if (event === undefined || event.pointerId === wrenchDrag.pointerId) endWrenchDrag();
      return;
    }
    if (handleDrag !== undefined) {
      handleDrag = undefined;
      orbit.enabled = true;
      wiring.clearWaypointPreview();
      invalidate();
    }
    if (marquee !== undefined) {
      const m = marquee;
      marquee = undefined;
      marqueeBox.hidden = true;
      orbit.enabled = true;
      if (canvas.hasPointerCapture(m.pointerId)) canvas.releasePointerCapture(m.pointerId);
    }
    if (pathHandleDrag !== undefined) {
      pathHandleDrag = undefined;
      orbit.enabled = true;
      pathsLayer.setPaths(scenePaths, selectedPathId, pathsRunning, floorY);
      invalidate();
      return;
    }
    if (surfaceDrag !== undefined) {
      const drag = surfaceDrag;
      surfaceDrag = undefined;
      const ctx = dragContext;
      dragContext = undefined;
      orbit.enabled = true;
      if (canvas.hasPointerCapture(drag.pointerId)) canvas.releasePointerCapture(drag.pointerId);
      clearSnapFeedback();
      if (drag.moved && ctx !== undefined && displayed !== undefined) {
        const object = displayed.instance(drag.id);
        if (object !== undefined) applyPose(object, ctx.startPose);
        actions.endTransform();
      }
      invalidate();
      return;
    }
    if (!dragging) return;
    topRotateDrag = undefined;
    clearSnapFeedback();
    dragContext = undefined;
    if (handles.object !== undefined && startPose !== undefined)
      applyPose(handles.object, startPose);
    handles.pointerUp(null);
  }
  canvas.addEventListener('pointerdown', recordLastPointer, true);
  window.addEventListener('pointermove', recordLastPointer, true);
  canvas.addEventListener('pointerdown', handOffPinch, true);
  canvas.addEventListener('contextmenu', preventGrabMenu);
  canvas.addEventListener('pointerdown', pointerDown);
  canvas.addEventListener('pointerup', pointerUp);
  canvas.addEventListener('pointermove', pointerMove);
  canvas.addEventListener('pointerleave', pointerLeave);
  canvas.addEventListener('pointercancel', cancelPointer);
  canvas.addEventListener('lostpointercapture', lostCapture);
  window.addEventListener('blur', endWrenchDrag);
  canvas.addEventListener('dblclick', doubleClick);
  canvas.addEventListener('wheel', wheelControl, { capture: true, passive: false });
  orient(180);

  return {
    invalidate,
    setScene,
    setSelection,
    setView,
    getCameraState,
    setCameraState,
    setFollowTarget,
    fit,
    setPlacement,
    setWiring,
    setFreePlacement,
    setMoveSnap,
    setSnapModifier,
    isTransforming: () => dragging || Boolean(surfaceDrag?.moved),
    setDebug,
    setDebugLayers,
    setPhysicsDebug,
    setSensorDebug,
    setRunInteraction,
    setProbeMode,
    setElectricalOverlay,
    setHaltedInstances,
    setControlsEnabled,
    setGround,
    setFloorY,
    setPaths,
    setPathToolKind,
    reconformPath,
    popPathDraftPoint,
    cancelPathDraft,
    finishPathDraft,
    dispose() {
      clearCameraDebounce();
      cancelTouchDrag();
      endWrenchDrag();
      contextGuard.dispose();
      contextNotice.remove();
      canvas.removeEventListener('lostpointercapture', lostCapture);
      window.removeEventListener('blur', endWrenchDrag);
      cancelAnimationFrame(frame);
      resize.disconnect();
      canvas.removeEventListener('pointerdown', recordLastPointer, true);
      window.removeEventListener('pointermove', recordLastPointer, true);
      canvas.removeEventListener('pointerdown', handOffPinch, true);
      canvas.removeEventListener('contextmenu', preventGrabMenu);
      canvas.removeEventListener('pointerdown', pointerDown);
      canvas.removeEventListener('pointerup', pointerUp);
      canvas.removeEventListener('pointermove', pointerMove);
      canvas.removeEventListener('pointerleave', pointerLeave);
      canvas.removeEventListener('pointercancel', cancelPointer);
      canvas.removeEventListener('dblclick', doubleClick);
      canvas.removeEventListener('wheel', wheelControl, { capture: true });
      handles.detach();
      ghost?.root.removeFromParent();
      ghost = undefined;
      displayed?.root.removeFromParent();
      displayed = undefined;
      handles.dispose();
      orbit.dispose();
      groundPlane.dispose();
      nebula.dispose();
      highlight.dispose();
      for (const boxHelper of multiHighlights) {
        boxHelper.removeFromParent();
        boxHelper.dispose();
      }
      multiHighlights.length = 0;
      marqueeBox.remove();
      uprightBox.dispose();
      uprightArrow.dispose();
      for (const marker of haltedMarkers) {
        marker.box.removeFromParent();
        marker.sprite.removeFromParent();
        marker.box.dispose();
      }
      haltedMarkers.length = 0;
      haltedSpriteMaterial?.dispose();
      haltedSpriteTexture?.dispose();
      wrenchArrow.dispose();
      snapRing.geometry.dispose();
      snapRing.material.dispose();
      snapNormalArrow.dispose();
      overlay?.dispose();
      wiring.dispose();
      pathsLayer.dispose();
      lighting.dispose();
      renderer.dispose();
      canvas.remove();
    },
  };
}
