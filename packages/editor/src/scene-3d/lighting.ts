import { DisposableStore, toDisposable } from '@mica-js/core/lifecycle';
import {
  DirectionalLight,
  HemisphereLight,
  NeutralToneMapping,
  PMREMGenerator,
  type Scene,
  type WebGLRenderer,
} from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

export interface SceneLightingOptions {
  /** Prefilters a room environment map for reflections; defaults to `true`. */
  readonly environment?: boolean;
}

/** Adds the scene lights; disposing the result removes them and releases GPU resources. */
export function setupSceneLighting(
  scene: Scene,
  renderer: WebGLRenderer,
  options: SceneLightingOptions = {},
): DisposableStore {
  renderer.toneMapping = NeutralToneMapping;
  renderer.toneMappingExposure = 1;
  const resources = new DisposableStore();
  const environment = options.environment ?? true;
  const light = new DirectionalLight(0xffffff, environment ? 1.35 : 1.6);
  light.position.set(140, 200, 180);
  // Without image-based lighting the hemisphere light carries the ambient term alone.
  const hemisphere = new HemisphereLight(0xf5f8ff, 0x6b778d, environment ? 0.85 : 1.45);
  scene.add(hemisphere, light);
  resources.add(
    toDisposable(() => {
      hemisphere.removeFromParent();
      light.removeFromParent();
      hemisphere.dispose();
      light.dispose();
    }),
  );
  if (!environment) return resources;
  const room = new RoomEnvironment();
  try {
    const pmrem = resources.add(new PMREMGenerator(renderer));
    const target = resources.add(pmrem.fromScene(room, 0.04));
    scene.environment = target.texture;
    scene.environmentIntensity = 0.45;
    resources.add(
      toDisposable(() => {
        if (scene.environment === target.texture) scene.environment = null;
      }),
    );
    return resources;
  } catch (error) {
    resources.dispose();
    throw error;
  } finally {
    room.dispose();
  }
}
