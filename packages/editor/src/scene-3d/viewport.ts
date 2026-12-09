import {
  ArrowHelper,
  Box3,
  Box3Helper,
  Color,
  DirectionalLight,
  GridHelper,
  HemisphereLight,
  MOUSE,
  Object3D,
  PerspectiveCamera,
  Plane,
  PMREMGenerator,
  Raycaster,
  Scene,
  Sphere,
  Vector2,
  Vector3,
  WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import type {
  Scene3DConnection,
  Scene3DContactEndpoint,
  Scene3DMount,
  Scene3DPose,
} from '@mica-js/document/scene-3d';
import type { PhysicsExternalWrench, PhysicsWorldPoseFrame } from '@mica-js/sdk/view3d';
import { applyPose, readPose, type RenderScene, type Scene3DLiveControl } from './render-scene';
import { stepKnobDetent, stepKnobDrag } from './controls';
import { findPlacement, type PlacementKind } from './placement';
import { DebugOverlay, type DebugOverlayLayers } from './debug-overlay';
import { WiringLayer, WIRE_STUB_MM, type WiringElectricalOverlay } from './wiring';

export type Scene3DTool = 'select' | 'translate' | 'rotate' | 'wire';
export type Scene3DCamera = 'perspective' | 'top';
export type Scene3DWaypointPoint = readonly [number, number, number];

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

function sameContact(
  a: Scene3DContactEndpoint | undefined,
  b: Scene3DContactEndpoint | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.instance === b.instance && a.connector === b.connector && a.contact === b.contact;
}

export function createViewport(
  host: HTMLElement,
  actions: {
    select(id: string | undefined): void;
    transform(id: string, pose: Scene3DPose, commit: boolean): void;
    endTransform(): void;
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
    onRenderFrame?(nowMs: number): void;
  },
) {
  const background = getComputedStyle(host).getPropertyValue('--mica-canvas-background').trim();
  const grid = getComputedStyle(host).getPropertyValue('--mica-canvas-grid').trim();
  const accent = getComputedStyle(host).getPropertyValue('--mica-canvas-selection').trim();
  const renderer = new WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setClearColor(new Color(background || '#151515'));
  const canvas = renderer.domElement;
  canvas.setAttribute('aria-label', '3D 场景');
  canvas.tabIndex = -1;
  host.append(canvas);

  const scene = new Scene();
  const pmrem = new PMREMGenerator(renderer);
  const roomEnv = new RoomEnvironment();
  const envTarget = pmrem.fromScene(roomEnv, 0.04);
  roomEnv.dispose();
  scene.environment = envTarget.texture;
  scene.environmentIntensity = 0.85;
  const camera = new PerspectiveCamera(42, 1, 0.1, 100_000);
  const floor = new GridHelper(1000, 100, grid || '#303030', grid || '#303030');
  floor.position.y = -0.05;
  const light = new DirectionalLight(0xffffff, 2.2);
  light.position.set(100, 240, 160);
  scene.add(floor, new HemisphereLight(0xffffff, 0x8894af, 2.1), light);

  const orbit = new OrbitControls(camera, canvas);
  orbit.mouseButtons = { LEFT: null, MIDDLE: MOUSE.PAN, RIGHT: MOUSE.ROTATE };
  orbit.minDistance = 0.5;
  orbit.maxDistance = 50_000;
  const handles = new TransformControls(camera, canvas);
  handles.setSize(0.75);
  scene.add(handles.getHelper());
  const highlight = new Box3Helper(new Box3(), accent || '#eeeeee');
  scene.add(highlight);
  const wiring = new WiringLayer(invalidate);
  scene.add(wiring.root);
  const wrenchArrow = new ArrowHelper(new Vector3(0, 1, 0), undefined, 20, 0x38bdf8, 8, 5);
  wrenchArrow.visible = false;
  wrenchArrow.frustumCulled = false;
  wrenchArrow.renderOrder = 4;
  if ('depthTest' in wrenchArrow.line.material) wrenchArrow.line.material.depthTest = false;
  if ('depthTest' in wrenchArrow.cone.material) wrenchArrow.cone.material.depthTest = false;
  scene.add(wrenchArrow);

  let displayed: RenderScene | undefined;
  let wired: readonly Scene3DConnection[] = [];
  let selection: string | undefined;
  let tool: Scene3DTool = 'select';
  let view: Scene3DCamera = 'perspective';
  let frame = 0;
  let lastDrawTime = 0;
  let dragging = false;
  let startPose: Scene3DPose | undefined;
  let clickStart: Vector2 | undefined;
  let pointer: Vector2 | undefined;
  let followTargetId: string | undefined;
  let lastFollowPos: Vector3 | undefined;
  const _followPos = new Vector3();
  const _followDelta = new Vector3();
  let freePlacement = false;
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
  let runInteraction = false;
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
  let wrenchDrag:
    | {
        readonly instanceId: string;
        readonly bodyId: string;
        readonly bodyGroup: Object3D;
        readonly localPointMm: readonly [number, number, number];
        readonly plane: Plane;
        readonly screenStart: Vector2;
        readonly targetWorld: Vector3;
        readonly rayDirection: Vector3;
        readonly pointerId: number;
        moved: boolean;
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
  const picks = new Raycaster();

  function draw(now = performance.now()) {
    frame = 0;
    const dtSec =
      lastDrawTime === 0 ? 1 / 60 : Math.min(0.05, Math.max(1 / 240, (now - lastDrawTime) / 1000));
    lastDrawTime = now;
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
    highlight.visible =
      !runInteraction &&
      ghost === undefined &&
      selection !== undefined &&
      displayed !== undefined &&
      !displayed.instanceBoundingBox(selection, highlight.box).isEmpty();
    if (ghost !== undefined) updatePlacement();
    if (wrenchDrag !== undefined && wrenchDrag.moved && actions.applyWrench !== undefined) {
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
        const forceMag = Math.min(8.0, dist * 0.045);
        actions.applyWrench({
          instanceId: wrenchDrag.instanceId,
          bodyId: wrenchDrag.bodyId,
          forceN: [dir.x * forceMag, dir.y * forceMag, dir.z * forceMag],
          localPointMm: wrenchDrag.localPointMm,
          durationMs: 30,
        });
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
    if (wiresActive || wrenchDrag?.moved) {
      frame = requestAnimationFrame(draw);
    }
  }
  function invalidate() {
    if (!frame) {
      lastDrawTime = 0;
      frame = requestAnimationFrame(draw);
    }
  }
  function setScene(next: RenderScene, connections: readonly Scene3DConnection[] = []) {
    const rebuilt = next !== displayed;
    if (rebuilt) {
      handles.detach();
      displayed?.root.removeFromParent();
      displayed = next;
      scene.add(next.root);
      attachHandles();
    }
    if (rebuilt || connections !== wired) {
      wired = connections;
      wiring.setScene(next, connections);
    }
    if (rebuilt) {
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
    invalidate();
  }

  function setDebug(connections?: readonly Scene3DConnection[]) {
    overlay?.dispose();
    overlay = undefined;
    if (connections !== undefined && displayed !== undefined) {
      overlay = new DebugOverlay(displayed, connections);
      overlay.setLayers(debugLayers);
      if (lastPhysicsDebug !== undefined) {
        overlay.setPhysicsDebug(lastPhysicsDebug.frame, lastPhysicsDebug.order);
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
  function setRunInteraction(enabled: boolean) {
    if (runInteraction === enabled) return;
    runInteraction = enabled;
    if (!enabled && wrenchDrag !== undefined) {
      if (canvas.hasPointerCapture(wrenchDrag.pointerId)) {
        canvas.releasePointerCapture(wrenchDrag.pointerId);
      }
      wrenchDrag = undefined;
      wrenchArrow.visible = false;
      orbit.enabled = true;
    }
    if (enabled) clearHoveredControl();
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
      clearHoveredControl();
    }
  }
  function setFloorY(yMm: number) {
    wiring.setFloorY(yMm);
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
      handles.setSpace(tool === 'translate' ? 'world' : 'local');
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
        : findPlacement(displayed, pointRay(pointer), target, freePlacement);
    ghost.root.visible = hit !== undefined;
    if (hit !== undefined)
      applyPose(ghost.instance(placementAnchor ?? '') ?? ghost.root, hit.worldPose);
    actions.preview(hit?.kind);
    return hit?.pose;
  }
  function setSelection(id: string | undefined, mode: Scene3DTool) {
    if (selection === id && tool === mode) return;
    selection = id;
    tool = mode;
    if (mode !== 'wire') {
      pending = undefined;
      draft.length = 0;
      wiring.setDraft(undefined);
      wiring.setPending(undefined);
    }
    wiring.setPadsVisible(mode === 'wire' || probeMode);
    if (mode !== 'wire' && !probeMode && (hovered !== undefined || hoveredWire !== undefined)) {
      hovered = undefined;
      hoveredWire = undefined;
      wiring.setHover(undefined);
      actions.hover(undefined, 0, 0);
      actions.hoverWire(undefined, 0, 0);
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
  function orient(distance: number) {
    const direction = view === 'top' ? new Vector3(0, 1, 0.00001) : new Vector3(1, 0.82, 1);
    camera.position.copy(orbit.target).addScaledVector(direction.normalize(), distance);
    orbit.update();
    invalidate();
  }
  function fit() {
    if (followTargetId !== undefined) lastFollowPos = undefined;
    const box = displayed === undefined ? new Box3() : new Box3().setFromObject(displayed.root);
    if (box.isEmpty()) {
      orbit.target.set(0, 0, 0);
      orient(180);
      return;
    }
    const size = box.getBoundingSphere(new Sphere());
    orbit.target.copy(size.center);
    const halfFov = Math.atan(Math.tan((camera.fov * Math.PI) / 360) * Math.min(1, camera.aspect));
    orient(Math.max(15, (size.radius * 1.13) / Math.sin(halfFov)));
  }
  function setView(next: Scene3DCamera) {
    view = next;
    orient(camera.position.distanceTo(orbit.target));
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
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    invalidate();
  }
  const resize = new ResizeObserver(resizeViewport);
  resize.observe(host);
  resizeViewport();
  orbit.addEventListener('change', invalidate);
  handles.addEventListener('change', invalidate);
  handles.addEventListener('mouseDown', () => {
    if (handles.object === undefined) return;
    startPose = readPose(handles.object);
    dragging = true;
    orbit.enabled = false;
  });
  handles.addEventListener('objectChange', () => {
    if (dragging && selection !== undefined && handles.object !== undefined) {
      actions.transform(selection, readPose(handles.object), false);
    }
  });
  handles.addEventListener('mouseUp', () => {
    const object = handles.object;
    const id = selection;
    const before = startPose;
    startPose = undefined;
    dragging = false;
    orbit.enabled = true;
    clickStart = undefined;
    if (object === undefined || id === undefined || before === undefined) return;
    const after = readPose(object);
    const changed =
      after.positionMm.some((value, i) => value !== before.positionMm[i]) ||
      after.orientation.some((value, i) => value !== before.orientation[i]);
    actions.endTransform();
    if (changed) actions.transform(id, after, true);
  });

  function pointerDown(event: PointerEvent) {
    if (event.button !== 0) return;
    canvas.focus({ preventScroll: true });
    if (runInteraction && displayed !== undefined && actions.applyWrench !== undefined) {
      const point = new Vector2(event.clientX, event.clientY);
      pointRay(point);
      const hit = picks.intersectObject(displayed.root, true)[0];
      const body =
        hit === undefined ? undefined : displayed.pickBody(hit.object, { dynamicOnly: true });
      const bodyGroup =
        body === undefined ? undefined : displayed.frame(body.instanceId, body.bodyId);
      if (hit !== undefined && body !== undefined && bodyGroup !== undefined) {
        const localPoint = hit.point.clone().applyMatrix4(bodyGroup.matrixWorld.clone().invert());
        wrenchDrag = {
          instanceId: body.instanceId,
          bodyId: body.bodyId,
          bodyGroup,
          localPointMm: [localPoint.x, localPoint.y, localPoint.z],
          plane: new Plane().setFromNormalAndCoplanarPoint(
            camera.getWorldDirection(new Vector3()),
            hit.point,
          ),
          screenStart: point,
          targetWorld: hit.point.clone(),
          rayDirection: picks.ray.direction.clone(),
          pointerId: event.pointerId,
          moved: false,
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
      const hit = picks.intersectObject(displayed.root, true)[0];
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
    if (!dragging) clickStart = new Vector2(event.clientX, event.clientY);
  }
  function pointerUp(event: PointerEvent) {
    if (event.button !== 0) return;
    if (wrenchDrag !== undefined) {
      const drag = wrenchDrag;
      wrenchDrag = undefined;
      wrenchArrow.visible = false;
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
      orbit.enabled = true;
      clickStart = undefined;
      if (!drag.moved && actions.applyWrench !== undefined) {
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
      start.distanceToSquared(new Vector2(event.clientX, event.clientY)) > 16
    )
      return;
    const point = new Vector2(event.clientX, event.clientY);
    if (ghost !== undefined) {
      pointer = point;
      freePlacement = event.altKey;
      const pose = updatePlacement();
      if (pose !== undefined) actions.place(pose);
      invalidate();
      return;
    }
    pointRay(point);
    if (tool === 'wire') {
      if (pending !== undefined) {
        const hit = wiring.pick(picks);
        if (hit?.kind === 'contact') {
          if (!sameContact(hit.endpoint, pending)) finishWire(hit.endpoint);
          return;
        }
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
    const hit = picks.intersectObject(displayed.root, true)[0];
    actions.select(hit === undefined ? undefined : displayed.pick(hit.object));
  }
  function pointerMove(event: PointerEvent) {
    pointer = new Vector2(event.clientX, event.clientY);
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
      if (!wrenchDrag.moved && pointer.distanceToSquared(wrenchDrag.screenStart) > 16) {
        wrenchDrag.moved = true;
      }
      pointRay(pointer);
      const hitPoint = picks.ray.intersectPlane(wrenchDrag.plane, new Vector3());
      if (hitPoint !== null) wrenchDrag.targetWorld.copy(hitPoint);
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
    if (ghost !== undefined) {
      freePlacement = event.altKey;
      invalidate();
      return;
    }
    if (controlsEnabled && !runInteraction && displayed !== undefined) {
      pointRay(pointer);
      const hit = picks.intersectObject(displayed.root, true)[0];
      const picked = hit === undefined ? undefined : displayed.pickControl(hit.object);
      if (hit !== undefined && picked !== undefined) {
        const anchorWorld = hit.point.clone();
        hoveredControl = { control: picked, anchorWorld };
        canvas.style.cursor = picked.control.kind === 'knob' ? 'ns-resize' : 'pointer';
        emitControlHover(picked, anchorWorld, false);
        return;
      }
      clearHoveredControl();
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
      const hit = picks.intersectObject(displayed.root, true)[0];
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
    if (ghost !== undefined) invalidate();
  }
  function cancelPointer() {
    clickStart = undefined;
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
      const drag = wrenchDrag;
      wrenchDrag = undefined;
      wrenchArrow.visible = false;
      orbit.enabled = true;
      if (canvas.hasPointerCapture(drag.pointerId)) canvas.releasePointerCapture(drag.pointerId);
      invalidate();
      return;
    }
    if (handleDrag !== undefined) {
      handleDrag = undefined;
      orbit.enabled = true;
      wiring.clearWaypointPreview();
      invalidate();
    }
    if (!dragging) return;
    if (handles.object !== undefined && startPose !== undefined)
      applyPose(handles.object, startPose);
    handles.pointerUp(null);
  }
  canvas.addEventListener('pointerdown', pointerDown);
  canvas.addEventListener('pointerup', pointerUp);
  canvas.addEventListener('pointermove', pointerMove);
  canvas.addEventListener('pointerleave', pointerLeave);
  canvas.addEventListener('pointercancel', cancelPointer);
  canvas.addEventListener('dblclick', doubleClick);
  canvas.addEventListener('wheel', wheelControl, { capture: true, passive: false });
  orient(180);

  return {
    invalidate,
    setScene,
    setSelection,
    setView,
    setFollowTarget,
    fit,
    setPlacement,
    setWiring,
    setFreePlacement,
    isTransforming: () => dragging,
    setDebug,
    setDebugLayers,
    setPhysicsDebug,
    setRunInteraction,
    setProbeMode,
    setElectricalOverlay,
    setControlsEnabled,
    setFloorY,
    dispose() {
      cancelAnimationFrame(frame);
      resize.disconnect();
      canvas.removeEventListener('pointerdown', pointerDown);
      canvas.removeEventListener('pointerup', pointerUp);
      canvas.removeEventListener('pointermove', pointerMove);
      canvas.removeEventListener('pointerleave', pointerLeave);
      canvas.removeEventListener('pointercancel', cancelPointer);
      canvas.removeEventListener('dblclick', doubleClick);
      canvas.removeEventListener('wheel', wheelControl, { capture: true });
      handles.dispose();
      orbit.dispose();
      floor.dispose();
      highlight.dispose();
      wrenchArrow.dispose();
      overlay?.dispose();
      wiring.dispose();
      envTarget.dispose();
      pmrem.dispose();
      renderer.dispose();
      canvas.remove();
    },
  };
}
