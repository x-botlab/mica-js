import type { Disposable } from '@mica-js/core/lifecycle';
import {
  Box3,
  DirectionalLight,
  HemisphereLight,
  Mesh,
  PerspectiveCamera,
  Scene,
  Sphere,
  Texture,
  Vector3,
  WebGLRenderer,
  LoadingManager,
  type Object3D,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

export interface DevicePreviewViewport extends Disposable {
  resetView(): void;
}

/** Mount verified GLB bytes from readDevicePreview in a standalone, read-only viewport. */
export async function createDevicePreviewViewport(
  container: HTMLElement,
  bytes: Uint8Array,
  options: { readonly signal?: AbortSignal; readonly label?: string } = {},
): Promise<DevicePreviewViewport> {
  options.signal?.throwIfAborted();
  const manager = new LoadingManager();
  let textureFailed = false;
  manager.onError = () => {
    textureFailed = true;
  };
  manager.setURLModifier((url) => {
    if (!url.startsWith('blob:')) throw new Error(`Preview must embed all resources (${url})`);
    return url;
  });
  const { scene: model } = await new GLTFLoader(manager).parseAsync(
    Uint8Array.from(bytes).buffer,
    '',
  );
  const bounds = new Box3().setFromObject(model).getBoundingSphere(new Sphere());
  let renderer: WebGLRenderer;
  try {
    options.signal?.throwIfAborted();
    if (textureFailed) throw new Error('Could not decode an embedded preview texture');
    if (!Number.isFinite(bounds.radius) || bounds.radius <= 0)
      throw new Error('Preview has no visible bounds');
    renderer = new WebGLRenderer({ alpha: true, antialias: true });
  } catch (error) {
    disposeModel(model);
    throw error;
  }
  const scene = new Scene();
  const fill = new HemisphereLight(0xffffff, 0xb4bdcb, 2);
  const key = new DirectionalLight(0xffffff, 2);
  key.position.set(3, 6, 4);
  scene.add(model, fill, key);

  const canvas = renderer.domElement;
  canvas.style.display = 'block';
  canvas.style.width = canvas.style.height = '100%';
  if (options.label !== undefined) canvas.setAttribute('aria-label', options.label);
  renderer.setPixelRatio(Math.min(globalThis.devicePixelRatio || 1, 2));
  const radius = bounds.radius;
  const camera = new PerspectiveCamera(38, 1, radius / 100, radius * 32);
  const orbit = new OrbitControls(camera, canvas);
  orbit.enablePan = false;
  orbit.minDistance = radius * 1.1;
  orbit.maxDistance = radius * 20;

  const render = () => renderer.render(scene, camera);
  function resetView() {
    const vFov = (camera.fov * Math.PI) / 360;
    const hFov = Math.atan(Math.tan(vFov) * camera.aspect);
    const distance = Math.min(orbit.maxDistance, (radius * 1.12) / Math.sin(Math.min(hFov, vFov)));
    orbit.target.copy(bounds.center);
    camera.position
      .copy(bounds.center)
      .addScaledVector(new Vector3(1, 0.75, 1.15).normalize(), distance);
    orbit.update();
    render();
  }

  orbit.addEventListener('change', render);
  let initialized = false;
  const resize = new ResizeObserver(() => {
    const width = container.clientWidth;
    const height = container.clientHeight;
    if (width === 0 || height === 0) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    if (initialized) render();
    else {
      initialized = true;
      resetView();
    }
  });
  container.append(canvas);
  resize.observe(container);

  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    options.signal?.removeEventListener('abort', dispose);
    resize.disconnect();
    orbit.removeEventListener('change', render);
    orbit.dispose();
    disposeModel(model);
    renderer.dispose();
    renderer.forceContextLoss();
    canvas.remove();
  }
  options.signal?.addEventListener('abort', dispose, { once: true });
  return {
    resetView: () => {
      if (!disposed) resetView();
    },
    dispose,
  };
}

function disposeModel(model: Object3D): void {
  const resources = new Set<Disposable>();
  const bitmaps = new Set<ImageBitmap>();
  model.traverse((node) => {
    if (!(node instanceof Mesh)) return;
    resources.add(node.geometry);
    for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
      resources.add(material);
      for (const value of Object.values(material)) {
        if (!(value instanceof Texture)) continue;
        resources.add(value);
        if (typeof ImageBitmap !== 'undefined' && value.image instanceof ImageBitmap)
          bitmaps.add(value.image);
      }
    }
  });
  for (const item of resources) item.dispose();
  for (const bitmap of bitmaps) bitmap.close();
}
