import {
  ClampToEdgeWrapping,
  type GridHelper,
  Mesh,
  MeshStandardMaterial,
  PlaneGeometry,
  RepeatWrapping,
  type Scene,
  SRGBColorSpace,
  Texture,
  TextureLoader,
  type WebGLRenderer,
} from 'three';
import type { ResolvedScene3DGroundConfig } from '@mica-js/document/scene-3d';

export interface GroundPlaneController {
  setGround(ground: ResolvedScene3DGroundConfig, resolvedTextureUrl?: string): void;
  setFloorY(yMm: number): void;
  dispose(): void;
}

/** Manages the 3D viewport floor grid visibility and custom ground-image plane/textures. */
export function createGroundPlaneController(
  scene: Scene,
  renderer: WebGLRenderer,
  floor: GridHelper,
  invalidate: () => void,
): GroundPlaneController {
  const groundLoader = new TextureLoader();
  let groundMesh: Mesh | undefined;
  let groundTexture: Texture | undefined;
  let groundSrc: string | undefined;
  let groundLoadToken = 0;
  let disposed = false;

  function clearGroundImage() {
    groundLoadToken += 1;
    groundSrc = undefined;
    if (groundMesh !== undefined) {
      groundMesh.removeFromParent();
      groundMesh.geometry.dispose();
      const mat = groundMesh.material;
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
      else mat.dispose();
      groundMesh = undefined;
    }
    if (groundTexture !== undefined) {
      groundTexture.dispose();
      groundTexture = undefined;
    }
  }

  return {
    setGround(ground, resolvedTextureUrl) {
      const effectiveSrc = resolvedTextureUrl ?? ground.texture?.src;
      const hasTex = ground.enabled && ground.texture !== undefined && effectiveSrc !== undefined;
      floor.visible = !hasTex;
      floor.position.y = ground.yMm - 0.05;
      if (!hasTex || ground.texture === undefined || effectiveSrc === undefined) {
        if (groundMesh !== undefined || groundTexture !== undefined) {
          clearGroundImage();
        }
        invalidate();
        return;
      }

      const { sizeMm, repeat } = ground.texture;
      const [widthMm, depthMm] = sizeMm;
      const tilesX = repeat ? 2 * Math.max(5, Math.ceil(6000 / widthMm)) + 1 : 1;
      const tilesZ = repeat ? 2 * Math.max(5, Math.ceil(6000 / depthMm)) + 1 : 1;
      const planeW = tilesX * widthMm;
      const planeD = tilesZ * depthMm;

      if (effectiveSrc !== groundSrc || groundTexture === undefined) {
        clearGroundImage();
        groundSrc = effectiveSrc;
        const token = ++groundLoadToken;
        groundTexture = groundLoader.load(
          effectiveSrc,
          (loaded) => {
            if (disposed || token !== groundLoadToken) {
              loaded.dispose();
              return;
            }
            invalidate();
          },
          undefined,
          () => {
            if (disposed || token !== groundLoadToken) return;
            invalidate();
          },
        );
        groundTexture.colorSpace = SRGBColorSpace;
        groundTexture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
      }

      groundTexture.wrapS = repeat ? RepeatWrapping : ClampToEdgeWrapping;
      groundTexture.wrapT = repeat ? RepeatWrapping : ClampToEdgeWrapping;
      groundTexture.repeat.set(tilesX, tilesZ);
      groundTexture.needsUpdate = true;

      const geometry = new PlaneGeometry(planeW, planeD);
      if (groundMesh === undefined) {
        const material = new MeshStandardMaterial({
          map: groundTexture,
          color: '#ffffff',
          roughness: 1,
          metalness: 0,
          envMapIntensity: 0.35,
          polygonOffset: true,
          polygonOffsetFactor: 1,
          polygonOffsetUnits: 1,
        });
        groundMesh = new Mesh(geometry, material);
        groundMesh.rotation.x = -Math.PI / 2;
        scene.add(groundMesh);
      } else {
        groundMesh.geometry.dispose();
        groundMesh.geometry = geometry;
        const mat = groundMesh.material as MeshStandardMaterial;
        if (mat.map !== groundTexture) {
          mat.map = groundTexture;
          mat.needsUpdate = true;
        }
      }
      groundMesh.position.set(0, ground.yMm, 0);
      invalidate();
    },
    setFloorY(yMm) {
      floor.position.y = yMm - (groundMesh !== undefined ? 0.15 : 0.05);
      if (groundMesh !== undefined) groundMesh.position.y = yMm;
      invalidate();
    },
    dispose() {
      disposed = true;
      clearGroundImage();
    },
  };
}
