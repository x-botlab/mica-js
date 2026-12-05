import {
  Box3,
  Box3Helper,
  Color,
  DirectionalLight,
  GridHelper,
  HemisphereLight,
  MOUSE,
  PerspectiveCamera,
  Raycaster,
  Scene,
  Sphere,
  Vector2,
  Vector3,
  WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import type {
  Scene3DConnection,
  Scene3DContactEndpoint,
  Scene3DMount,
  Scene3DPose,
} from '@mica-js/document/scene-3d';
import { applyPose, readPose, type RenderScene } from './render-scene';
import { findPlacement, type PlacementKind } from './placement';
import { DebugOverlay } from './debug-overlay';
import { WiringLayer } from './wiring';

export type Scene3DTool = 'select' | 'translate' | 'rotate' | 'wire';
export type Scene3DCamera = 'perspective' | 'top';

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
    wire(endpoint: Scene3DContactEndpoint): void;
    selectWire(id: string | undefined): void;
    hover(endpoint: Scene3DContactEndpoint | undefined, x: number, y: number): void;
    hoverWire(id: string | undefined, x: number, y: number): void;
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

  let displayed: RenderScene | undefined;
  let wired: readonly Scene3DConnection[] = [];
  let selection: string | undefined;
  let tool: Scene3DTool = 'select';
  let view: Scene3DCamera = 'perspective';
  let frame = 0;
  let dragging = false;
  let startPose: Scene3DPose | undefined;
  let clickStart: Vector2 | undefined;
  let pointer: Vector2 | undefined;
  let freePlacement = false;
  let ghost: RenderScene | undefined;
  let target: Scene3DMount['parent'] | undefined;
  let placementAnchor: string | undefined;
  let overlay: DebugOverlay | undefined;
  let hovered: Scene3DContactEndpoint | undefined;
  let hoveredWire: string | undefined;
  const picks = new Raycaster();

  function draw() {
    frame = 0;
    const object =
      ghost !== undefined || selection === undefined ? undefined : displayed?.instance(selection);
    // The bounds and gizmo read the parent's world matrix before the renderer updates the model.
    object?.updateWorldMatrix(true, false);
    highlight.visible = object !== undefined && !highlight.box.setFromObject(object).isEmpty();
    if (ghost !== undefined) updatePlacement();
    if (overlay !== undefined) {
      displayed?.root.updateWorldMatrix(true, true);
      overlay.update();
    }
    wiring.update();
    renderer.render(scene, camera);
  }
  function invalidate() {
    if (!frame) frame = requestAnimationFrame(draw);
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
      wiring.setHover(undefined);
      actions.hover(undefined, 0, 0);
      actions.hoverWire(undefined, 0, 0);
    }
    invalidate();
  }

  function setDebug(connections?: readonly Scene3DConnection[]) {
    overlay?.dispose();
    overlay = undefined;
    if (connections !== undefined && displayed !== undefined) {
      overlay = new DebugOverlay(displayed, connections);
      scene.add(overlay.root);
    }
    invalidate();
  }
  function attachHandles() {
    handles.detach();
    const object = selection === undefined ? undefined : displayed?.instance(selection);
    if (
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

  function hoverContact(endpoint: Scene3DContactEndpoint | undefined, fallback?: Vector2) {
    const position = endpoint === undefined ? undefined : wiring.contactPosition(endpoint);
    if (position !== undefined) {
      const screen = screenPoint(position);
      actions.hover(endpoint, screen.x, screen.y);
      return;
    }
    const rect = canvas.getBoundingClientRect();
    actions.hover(
      endpoint,
      fallback === undefined ? 0 : fallback.x - rect.left,
      fallback === undefined ? 0 : fallback.y - rect.top,
    );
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
    wiring.setPadsVisible(mode === 'wire');
    if (mode !== 'wire' && (hovered !== undefined || hoveredWire !== undefined)) {
      hovered = undefined;
      hoveredWire = undefined;
      wiring.setHover(undefined);
      actions.hover(undefined, 0, 0);
      actions.hoverWire(undefined, 0, 0);
    }
    attachHandles();
    invalidate();
  }

  function setWiring(pending: Scene3DContactEndpoint | undefined, selected: string | undefined) {
    wiring.setPending(pending);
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
    if (!dragging) clickStart = new Vector2(event.clientX, event.clientY);
  }
  function pointerUp(event: PointerEvent) {
    const start = clickStart;
    clickStart = undefined;
    if (
      event.button !== 0 ||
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
      const target = wiring.pick(picks);
      if (target?.kind === 'contact') {
        hovered = target.endpoint;
        hoveredWire = undefined;
        wiring.setHover(target.endpoint);
        actions.hoverWire(undefined, 0, 0);
        hoverContact(target.endpoint, point);
        actions.wire(target.endpoint);
      } else if (target?.kind === 'wire') {
        hovered = undefined;
        hoveredWire = target.id;
        wiring.setHover(undefined);
        actions.hover(undefined, 0, 0);
        const screen = screenPoint(target.point);
        actions.hoverWire(target.id, screen.x, screen.y);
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
    if (ghost !== undefined) {
      freePlacement = event.altKey;
      invalidate();
      return;
    }
    if (tool !== 'wire' || displayed === undefined) return;
    pointRay(pointer);
    const target = wiring.pick(picks);
    const endpoint = target?.kind === 'contact' ? target.endpoint : undefined;
    const wire = target?.kind === 'wire' ? target.id : undefined;
    if (sameContact(endpoint, hovered) && wire === hoveredWire) return;
    hovered = endpoint;
    hoveredWire = wire;
    wiring.setHover(endpoint);
    if (endpoint !== undefined) {
      actions.hoverWire(undefined, 0, 0);
      hoverContact(endpoint, pointer);
    } else if (wire !== undefined && target !== undefined) {
      actions.hover(undefined, 0, 0);
      const screen = screenPoint(target.point);
      actions.hoverWire(wire, screen.x, screen.y);
    } else {
      actions.hover(undefined, 0, 0);
      actions.hoverWire(undefined, 0, 0);
    }
  }
  function pointerLeave() {
    pointer = undefined;
    if (hovered !== undefined || hoveredWire !== undefined) {
      hovered = undefined;
      hoveredWire = undefined;
      wiring.setHover(undefined);
      actions.hover(undefined, 0, 0);
      actions.hoverWire(undefined, 0, 0);
    }
    if (ghost !== undefined) invalidate();
  }
  function cancelPointer() {
    clickStart = undefined;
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
  orient(180);

  return {
    invalidate,
    setScene,
    setSelection,
    setView,
    fit,
    setPlacement,
    setWiring,
    setFreePlacement,
    isTransforming: () => dragging,
    setDebug,
    dispose() {
      cancelAnimationFrame(frame);
      resize.disconnect();
      canvas.removeEventListener('pointerdown', pointerDown);
      canvas.removeEventListener('pointerup', pointerUp);
      canvas.removeEventListener('pointermove', pointerMove);
      canvas.removeEventListener('pointerleave', pointerLeave);
      canvas.removeEventListener('pointercancel', cancelPointer);
      handles.dispose();
      orbit.dispose();
      floor.dispose();
      highlight.dispose();
      overlay?.dispose();
      wiring.dispose();
      renderer.dispose();
      canvas.remove();
    },
  };
}
