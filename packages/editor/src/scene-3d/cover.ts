import { DisposableStore } from '@mica-js/core/lifecycle';
import { resolveScene3DPhysics } from '@mica-js/document/scene-3d';
import { createView3DSession } from '@mica-js/sdk/view3d';
import { Box3, Matrix4, Mesh, OrthographicCamera, Scene, Vector3, WebGLRenderer } from 'three';
import { setupSceneLighting } from './lighting';
import { RenderScene } from './render-scene';
import { ScenePathsLayer } from './scene-paths';
import type { Scene3DWorkbenchOptions } from './types';
import { WiringLayer } from './wiring';

export interface Scene3DCoverOptions extends Pick<
  Scene3DWorkbenchOptions,
  'document' | 'registry' | 'loadModule' | 'resolveResource'
> {
  readonly width?: number;
  readonly height?: number;
  readonly quality?: number;
}

export function createCoverCamera(scene: Scene, aspect: number): OrthographicCamera {
  const camera = new OrthographicCamera();
  camera.position.set(1, 0.82, 1);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  scene.updateMatrixWorld(true);

  // Measure in view space so even long diagonal wires and off-origin models fit tightly.
  const bounds = new Box3();
  const toView = new Matrix4();
  const point = new Vector3();
  scene.traverseVisible((object) => {
    if (!(object instanceof Mesh) || object.userData.isControlHitArea) return;
    const materials = Array.isArray(object.material) ? object.material : [object.material];
    if (!materials.some((m) => m.visible && (!m.transparent || m.opacity > 0))) return;
    toView.multiplyMatrices(camera.matrixWorldInverse, object.matrixWorld);
    const positions = object.geometry.getAttribute('position');
    for (let i = 0; i < positions.count; i++) {
      bounds.expandByPoint(object.getVertexPosition(i, point).applyMatrix4(toView));
    }
  });

  const size = bounds.getSize(new Vector3());
  const center = bounds.getCenter(new Vector3()).applyMatrix4(camera.matrixWorld);
  const halfHeight = (Math.max(size.y, size.x / aspect) || 1) * 0.58;
  camera.top = halfHeight;
  camera.bottom = -halfHeight;
  camera.right = halfHeight * aspect;
  camera.left = -camera.right;
  camera.position.copy(center);
  camera.translateZ(size.z / 2 + 1);
  camera.far = size.z + 2;
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();
  return camera;
}

/** Render one edit-mode frame in a browser without mounting a workbench or starting a run. */
export async function renderScene3DCover({
  document,
  registry,
  loadModule,
  resolveResource,
  width = 1200,
  height = 630,
  quality = 0.85,
}: Scene3DCoverOptions): Promise<Blob> {
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) {
    throw new RangeError('Cover dimensions must be positive integers');
  }
  if (!Number.isFinite(quality) || quality < 0 || quality > 1) {
    throw new RangeError('Cover quality must be between 0 and 1');
  }

  const resources = new DisposableStore();
  let renderer: WebGLRenderer | undefined;
  try {
    const session = resources.add(
      await createView3DSession({
        document,
        registry,
        loadModule,
        ...(resolveResource === undefined ? {} : { resolveResource }),
        createRenderScene: () => new RenderScene(() => {}),
      }),
    );
    const scene = new Scene();
    const wiring = resources.add(new WiringLayer(() => {}));
    const paths = resources.add(new ScenePathsLayer());
    const floorY = resolveScene3DPhysics(session.document.physics).ground.yMm;
    wiring.setFloorY(floorY);
    wiring.setScene(session.renderScene, session.document.connections);
    wiring.update();
    paths.setPaths(session.document.paths, undefined, true, floorY);
    scene.add(session.renderScene.root, wiring.root, paths.root);
    const camera = createCoverCamera(scene, width / height);

    renderer = new WebGLRenderer({ antialias: true });
    renderer.setSize(width, height, false);
    renderer.setClearColor(0x000000);
    resources.add(setupSceneLighting(scene, renderer));
    renderer.render(scene, camera);
    const canvas = renderer.domElement;
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (blob) => {
          if (blob?.type === 'image/webp') resolve(blob);
          else reject(new Error('Failed to encode 3D cover as WebP'));
        },
        'image/webp',
        quality,
      );
    });
  } finally {
    try {
      resources.dispose();
    } finally {
      renderer?.dispose();
      renderer?.forceContextLoss();
    }
  }
}
