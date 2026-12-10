import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { DeviceRegistry } from '@mica-js/document/fused';
import { openScene3D, type Scene3DDocument } from '@mica-js/document/scene-3d';
import { createDirectoryRegistry } from '@mica-js/sdk/fused/node';
import type { PhysicsEngine } from '@mica-js/sdk/view3d';
import { createNodeImageDecoder } from './png';
import {
  createScene3DTestbench,
  type Scene3DTestbench,
  type Scene3DTestbenchOptions,
} from './testbench';

export { createNodeImageDecoder, decodePngToRaster, type DecodePngOptions } from './png';

export type NodeScene3DTestbenchOptions<
  Channels extends Record<string, unknown> = Record<string, unknown>,
> = Omit<Scene3DTestbenchOptions<Channels>, 'document' | 'registry' | 'loadModule' | 'engine'> & {
  readonly document: Scene3DDocument | string | URL;
  readonly devices?: Readonly<Record<string, string | URL>>;
  readonly registry?: DeviceRegistry;
  readonly loadModule?: Scene3DTestbenchOptions<Channels>['loadModule'];
  readonly engine?: PhysicsEngine;
};

async function defaultLoadModule(source: Uint8Array): Promise<unknown> {
  return import(
    /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
  );
}

async function resolveDefaultEngine(): Promise<PhysicsEngine> {
  try {
    const mod = await import('@mica-js/physics-mujoco');
    return mod.createMujocoPhysicsEngine();
  } catch (cause) {
    throw new Error(
      'No physics engine provided and @mica-js/physics-mujoco could not be loaded. Install @mica-js/physics-mujoco or pass options.engine.',
      { cause },
    );
  }
}

function toDirectoryPath(pathOrUrl: string | URL): string {
  return pathOrUrl instanceof URL || pathOrUrl.startsWith('file://')
    ? fileURLToPath(pathOrUrl)
    : pathOrUrl;
}

async function loadSceneDocument(input: Scene3DDocument | string | URL): Promise<Scene3DDocument> {
  if (typeof input === 'string' || input instanceof URL) {
    const filePath = toDirectoryPath(input);
    const raw = await readFile(filePath, 'utf8');
    const opened = openScene3D(raw);
    if (!opened.ok || opened.diagnostics.some((d) => d.severity === 'error')) {
      const detail = opened.diagnostics.map((d) => `${d.pointer}: ${d.message}`).join('; ');
      throw new Error(`Invalid .scene3d file ${filePath}: ${detail}`);
    }
    return opened.document;
  }
  return input;
}

/**
 * Node.js entry for `createScene3DTestbench`: reads local `.scene3d` documents and device package
 * directories, enables built-in PNG ground texture decoding, and defaults to `@mica-js/physics-mujoco`.
 */
export async function createNodeScene3DTestbench<
  Channels extends Record<string, unknown> = Record<string, unknown>,
>(options: NodeScene3DTestbenchOptions<Channels>): Promise<Scene3DTestbench<Channels>> {
  const {
    document: rawDocument,
    devices,
    registry: explicitRegistry,
    loadModule,
    engine: explicitEngine,
    decodeImage,
    ...rest
  } = options;

  let registry: DeviceRegistry;
  if (explicitRegistry !== undefined) {
    registry = explicitRegistry;
  } else if (devices !== undefined) {
    registry = createDirectoryRegistry(
      Object.fromEntries(
        Object.entries(devices).map(([id, target]) => [id, toDirectoryPath(target)]),
      ),
    );
  } else {
    throw new TypeError('Provide either options.devices or options.registry');
  }

  const [document, engine] = await Promise.all([
    loadSceneDocument(rawDocument),
    explicitEngine ?? resolveDefaultEngine(),
  ]);

  return createScene3DTestbench({
    ...rest,
    document,
    registry,
    loadModule: loadModule ?? defaultLoadModule,
    engine,
    decodeImage: decodeImage ?? createNodeImageDecoder(),
  });
}
