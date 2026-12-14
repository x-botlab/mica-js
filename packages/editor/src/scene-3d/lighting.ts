import { DisposableStore } from '@mica-js/core/lifecycle';
import {
  DirectionalLight,
  HemisphereLight,
  NeutralToneMapping,
  PMREMGenerator,
  type Scene,
  type WebGLRenderer,
} from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

export function setupSceneLighting(scene: Scene, renderer: WebGLRenderer): DisposableStore {
  renderer.toneMapping = NeutralToneMapping;
  renderer.toneMappingExposure = 1;
  const resources = new DisposableStore();
  const room = new RoomEnvironment();
  try {
    const pmrem = resources.add(new PMREMGenerator(renderer));
    const target = resources.add(pmrem.fromScene(room, 0.04));
    scene.environment = target.texture;
    scene.environmentIntensity = 0.45;
    const light = new DirectionalLight(0xffffff, 1.35);
    light.position.set(140, 200, 180);
    scene.add(new HemisphereLight(0xf5f8ff, 0x6b778d, 0.85), light);
    return resources;
  } catch (error) {
    resources.dispose();
    throw error;
  } finally {
    room.dispose();
  }
}
