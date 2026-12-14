import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DeviceDependency, DeviceRegistry } from '@mica-js/document/fused';
import {
  openScene3D,
  type Scene3DDocument,
  type Scene3DInstance,
} from '@mica-js/document/scene-3d';
import { createDirectoryRegistry } from '@mica-js/sdk/fused/node';
import {
  parseScene3DReplayBundle,
  serializeScene3DReplayBundle,
  type PhysicsEngine,
  type Scene3DReplayBundle,
} from '@mica-js/sdk/view3d';
import { createNodeImageDecoder } from './png';
import type { Scene3DReplayOption, Scene3DReplayRecordOptions } from './replay';
import {
  createScene3DTestbench,
  type Scene3DTestbench,
  type Scene3DTestbenchOptions,
} from './testbench';

export { parseUnifiedManifest, validateModelValue } from '@mica-js/document/fused';
export { createNodeImageDecoder, decodePngToRaster, type DecodePngOptions } from './png';

export type NodeScene3DTestbenchOptions<
  Channels extends Record<string, unknown> = Record<string, unknown>,
> = Omit<Scene3DTestbenchOptions<Channels>, 'document' | 'registry' | 'loadModule' | 'engine'> & {
  readonly document: Scene3DDocument | string | URL;
  readonly devices?: Readonly<Record<string, string | URL>>;
  readonly registry?: DeviceRegistry;
  readonly loadModule?: Scene3DTestbenchOptions<Channels>['loadModule'];
  readonly engine?: PhysicsEngine;
  readonly replayPath?: string | URL;
  readonly replayDir?: string | URL;
};

export interface FileScene3DTestbenchDefinition {
  readonly document: URL;
  readonly devices: Readonly<Record<string, URL>>;
  readonly aliases?: Readonly<Record<string, string>>;
  readonly expected: {
    readonly dependencies: Readonly<Record<string, DeviceDependency>>;
    readonly instances: readonly Pick<Scene3DInstance, 'id' | 'device' | 'name'>[];
  };
}

export type FileScene3DTestbenchOptions<
  Channels extends Record<string, unknown> = Record<string, unknown>,
> = Omit<NodeScene3DTestbenchOptions<Channels>, 'document' | 'devices' | 'registry' | 'loadModule'>;

let replayFileSequence = 0;

async function defaultLoadModule(source: Uint8Array): Promise<unknown> {
  return import(
    /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
  );
}

async function resolveDefaultEngine(): Promise<PhysicsEngine> {
  try {
    const moduleId: string = '@mica-js/physics-mujoco';
    const mod = (await import(/* @vite-ignore */ moduleId)) as {
      readonly createMujocoPhysicsEngine: () => PhysicsEngine;
    };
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

export async function writeReplayBundle(
  filePath: string | URL,
  bundle: Scene3DReplayBundle,
  options: { readonly pretty?: boolean } = {},
): Promise<string> {
  const target = resolve(toDirectoryPath(filePath));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, serializeScene3DReplayBundle(bundle, options), 'utf8');
  return target;
}

export async function readReplayBundle(filePath: string | URL): Promise<Scene3DReplayBundle> {
  const target = resolve(toDirectoryPath(filePath));
  const raw = await readFile(target, 'utf8');
  return parseScene3DReplayBundle(raw);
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

function resolveNodeReplayOption(
  replay: Scene3DReplayOption | undefined,
  replayPath: string | URL | undefined,
  replayDir: string | URL | undefined,
): Scene3DReplayOption | undefined {
  const hasDiskTarget = replayPath !== undefined || replayDir !== undefined;
  const effective: Scene3DReplayOption | undefined =
    replay !== undefined ? replay : hasDiskTarget ? 'on-failure' : undefined;
  if (effective === undefined || effective === false) {
    return effective;
  }
  if (typeof effective === 'object' && effective.mode === 'off') {
    return effective;
  }
  const explicitOnEmit = typeof effective === 'object' ? effective.onEmit : undefined;
  if (!hasDiskTarget && explicitOnEmit !== undefined) {
    return effective;
  }

  const baseObj: Scene3DReplayRecordOptions =
    typeof effective === 'object' ? effective : { mode: effective === true ? 'always' : effective };

  return {
    ...baseObj,
    async onEmit(bundle) {
      const target =
        replayPath !== undefined
          ? toDirectoryPath(replayPath)
          : join(
              replayDir !== undefined ? toDirectoryPath(replayDir) : '.mitest/replays',
              `scene-3d-${new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')}-${++replayFileSequence}-${bundle.meta.outcome}.replay.json`,
            );
      await writeReplayBundle(target, bundle, { pretty: true });
      await explicitOnEmit?.(bundle);
    },
  };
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
    replay,
    replayPath,
    replayDir,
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

  const resolvedReplay = resolveNodeReplayOption(replay, replayPath, replayDir);

  return createScene3DTestbench({
    ...rest,
    document,
    registry,
    loadModule: loadModule ?? defaultLoadModule,
    engine,
    decodeImage: decodeImage ?? createNodeImageDecoder(),
    ...(resolvedReplay === undefined ? {} : { replay: resolvedReplay }),
  });
}

export async function createFileScene3DTestbench<
  Channels extends Record<string, unknown> = Record<string, unknown>,
>(
  definition: FileScene3DTestbenchDefinition,
  options: FileScene3DTestbenchOptions<Channels> = {},
): Promise<Scene3DTestbench<Channels>> {
  const document = await loadSceneDocument(definition.document);
  const expected = definition.expected;
  const dependencies = Object.entries(document.dependencies);
  if (
    dependencies.length !== Object.keys(expected.dependencies).length ||
    dependencies.some(
      ([id, lock]) =>
        lock.version !== expected.dependencies[id]?.version ||
        lock.integrity !== expected.dependencies[id]?.integrity,
    )
  ) {
    throw new Error('Generated scene-3d testbench dependencies are stale; run mitest prepare');
  }
  const inventory = new Map(expected.instances.map((instance) => [instance.id, instance]));
  if (
    document.instances.length !== inventory.size ||
    document.instances.some((instance) => {
      const binding = inventory.get(instance.id);
      return (
        binding === undefined ||
        binding.device !== instance.device ||
        binding.name !== instance.name
      );
    })
  ) {
    throw new Error('Generated scene-3d testbench device bindings are stale; run mitest prepare');
  }

  const mergedAliases =
    definition.aliases === undefined && options.aliases === undefined
      ? undefined
      : { ...(definition.aliases ?? {}), ...(options.aliases ?? {}) };

  return createNodeScene3DTestbench<Channels>({
    ...options,
    document,
    devices: definition.devices,
    ...(mergedAliases === undefined ? {} : { aliases: mergedAliases }),
  });
}

export function bindScene3DTestbenchDevices<
  Channels extends Record<string, unknown>,
  D extends object,
>(
  bench: Scene3DTestbench<Channels>,
  devices: D,
): Omit<Scene3DTestbench<Channels>, 'devices'> & { readonly devices: Readonly<D> } {
  Object.defineProperty(bench, 'devices', {
    value: Object.freeze(devices),
    enumerable: true,
    configurable: true,
  });
  return bench as unknown as Omit<Scene3DTestbench<Channels>, 'devices'> & {
    readonly devices: Readonly<D>;
  };
}
