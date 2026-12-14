import { DisposableStore, Emitter } from '@mica-js/core/lifecycle';
import type { DeviceLock, PropertyValue, UnifiedDeviceManifest } from '@mica-js/document/fused';
import { openScene3DSession, prepareScene3DRun } from '@mica-js/document/scene-3d';
import type { Scene3DDocument, Scene3DInstance, Scene3DMount } from '@mica-js/document/scene-3d';
import { openDevicePackage, type VerifiedPackage } from '../fused/package.js';
import { resolveInstanceProperties } from '../fused/properties.js';
import type {
  View3DAudio,
  View3DAudioStream,
  View3DAudioTone,
  View3DInstance,
  View3DModule,
  View3DPlacement,
  View3DRenderScene,
  View3DSession,
  View3DSessionOptions,
} from './types.js';
import { createRegistration, verifyReferences } from './registration.js';

const NOOP_DISPOSABLE = { dispose() {} };

function createUnavailableView3DAudio(): View3DAudio {
  const ended = Promise.resolve({ reason: 'unavailable' as const });
  return {
    state: 'unavailable',
    onDidChangeState: () => NOOP_DISPOSABLE,
    tone(): View3DAudioTone {
      return {
        id: 'unavailable',
        ended,
        set() {},
        stop() {},
      };
    },
    createStream(options): View3DAudioStream {
      const channels = options.channels ?? 1;
      const format = options.format ?? 'f32';
      return {
        id: 'unavailable',
        sampleRate: options.sampleRate,
        channels,
        format,
        capacityFrames: 0,
        startFrames: 0,
        volume: options.volume ?? 1,
        bufferedFrames: 0,
        underruns: 0,
        dropped: 0,
        state: 'ended',
        ended,
        write: () => Promise.resolve(false),
        clear() {},
        end() {},
        close() {},
        onDidDrain: () => NOOP_DISPOSABLE,
        onDidChangeStatus: () => NOOP_DISPOSABLE,
      };
    },
  };
}

type GetModel = Parameters<View3DSession<View3DRenderScene>['enterRun']>[0];

interface LiveInstance {
  readonly deviceId: string;
  readonly manifest: UnifiedDeviceManifest;
  readonly packagePaths: readonly string[];
  readonly lockKey: string;
  readonly properties: Readonly<Record<string, PropertyValue>> | undefined;
  readonly placement: View3DPlacement;
  readonly view: View3DInstance;
  readonly subscriptions: DisposableStore;
}

export class View3DError extends Error {
  constructor(
    readonly stage:
      'document' | 'load' | 'create' | 'assemble' | 'initialize' | 'dispose' | 'state',
    readonly instanceId: string | undefined,
    cause: unknown,
  ) {
    super(
      `${stage}${instanceId === undefined ? '' : ` (${instanceId})`}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
    this.name = 'View3DError';
  }
}

/** A verified package loader and transactional presentation session for a host-owned renderer. */
export async function createView3DSession<S extends View3DRenderScene>(
  options: View3DSessionOptions<S>,
): Promise<View3DSession<S>> {
  const opened = openScene3DSession(options.document);
  if (!opened.ok || opened.diagnostics.length > 0) {
    throw new View3DError('document', undefined, documentError(opened.diagnostics));
  }
  const document = opened.session;
  const changes = new Emitter<void>();
  const packages = new Map<string, ReturnType<typeof loadPackage>>();
  let disposed = false;
  let busy = false;
  let running = false;
  let initializing: readonly LiveInstance[] = [];

  async function loadPackage(lock: DeviceLock) {
    const rawDevice = await openDevicePackage(options.registry, lock);
    const rawRead = rawDevice.read.bind(rawDevice);
    const fileCache = new Map<string, Promise<Uint8Array>>();
    // Cache package asset reads within the session; clone on read so callers can transfer buffers.
    const cachedRead: VerifiedPackage['read'] = (path: string, maxBytes?: number) => {
      if (maxBytes !== undefined) {
        const record = rawDevice.files[path];
        if (record !== undefined && record.size > maxBytes) {
          return rawRead(path, maxBytes);
        }
      }
      let promise = fileCache.get(path);
      if (promise === undefined) {
        promise = rawRead(path);
        fileCache.set(path, promise);
        void promise.catch(() => fileCache.delete(path));
      }
      return promise.then((bytes) => Uint8Array.from(bytes));
    };
    const device: VerifiedPackage = Object.freeze({
      ...rawDevice,
      source: Object.freeze({
        ...rawDevice.source,
        read: (path: string) => cachedRead(path),
      }),
      read: cachedRead,
    });
    const entry = device.manifest.entries?.view3d;
    if (entry === undefined) throw new Error(`${lock.id} does not declare entries.view3d`);
    const module = await options.loadModule(await device.read(entry));
    if (!isViewModule(module)) throw new Error(`${entry} must export create(ctx)`);
    return { device, module };
  }

  function lockKeyFor(candidate: Scene3DDocument, deviceId: string) {
    const lock = candidate.dependencies[deviceId];
    if (lock === undefined) throw new Error(`Device ${deviceId} is unlocked`);
    return { lock, key: `${deviceId}@${lock.version}:${lock.integrity}` };
  }

  function fetchPackage(candidate: Scene3DDocument, deviceId: string) {
    const { lock, key } = lockKeyFor(candidate, deviceId);
    let loaded = packages.get(key);
    if (loaded === undefined) {
      loaded = loadPackage({ id: deviceId, ...lock });
      packages.set(key, loaded);
      void loaded.catch(() => packages.delete(key));
    }
    return { lockKey: key, loaded };
  }

  function preloadPackages(
    candidate: Scene3DDocument,
    targetInstances: readonly Scene3DInstance[],
  ) {
    const started = new Map<
      string,
      {
        readonly lockKey: string;
        readonly loaded: Promise<Awaited<ReturnType<typeof loadPackage>>>;
      }
    >();
    for (const instance of targetInstances) {
      if (started.has(instance.device)) continue;
      if (candidate.dependencies[instance.device] === undefined) continue;
      const entry = fetchPackage(candidate, instance.device);
      // Avoid unhandled rejection before ordered await attributes errors to the failing instance.
      void entry.loaded.catch(() => {});
      started.set(instance.device, entry);
    }
    return started;
  }

  async function instantiateInstance(
    scene: View3DRenderScene,
    candidate: Scene3DDocument,
    instance: Scene3DInstance,
    mount: Scene3DMount | undefined,
    index: number,
    onStage: (stage: View3DError['stage']) => void,
  ): Promise<LiveInstance> {
    onStage('load');
    const { lockKey, loaded } = fetchPackage(candidate, instance.device);
    const { device, module } = await loaded;
    onStage('create');
    if (disposed) throw new Error('Session was disposed');
    const { props } = await resolveInstanceProperties({
      instanceId: instance.id,
      package: device,
      descriptors: device.manifest.properties ?? {},
      overrides: instance.properties ?? {},
      irProperties: new Map(),
      pointer: ['instances', String(index), 'properties'],
      ...(options.resolveResource === undefined
        ? {}
        : { resolveResource: options.resolveResource }),
      ...(options.readDisk === undefined ? {} : { readDisk: options.readDisk }),
      ...(options.programs === undefined ? {} : { programs: options.programs }),
    });
    if (disposed) throw new Error('Session was disposed');
    const registration = createRegistration(scene, instance, mount, device, props);
    const subscriptions = new DisposableStore();
    let view: View3DInstance | undefined;
    try {
      const created = await module.create(registration.context);
      if (!isViewInstance(created)) throw new Error('create(ctx) must return an instance object');
      view = created;
      const placement = await registration.finish();
      return {
        placement,
        view,
        subscriptions,
        deviceId: instance.device,
        manifest: device.manifest,
        packagePaths: Object.keys(device.files),
        lockKey,
        properties: instance.properties,
      };
    } catch (error) {
      await registration.drain();
      if (view !== undefined) {
        const failures = releaseView(view, subscriptions, instance.id, options.onDiagnostic);
        if (failures.length > 0)
          throw new AggregateError(failures, String(error), { cause: error });
      }
      throw error;
    }
  }

  function validateAssembly(candidate: Scene3DDocument, instances: readonly LiveInstance[]) {
    const placements = new Map(instances.map(({ placement }) => [placement.instanceId, placement]));
    const bodies = new Map(
      instances.map(({ placement }) => [
        placement.instanceId,
        new Set(placement.bodies.map(({ id }) => id)),
      ]),
    );
    const checked = prepareScene3DRun(candidate, bodies);
    if (!checked.ok) throw documentError(checked.diagnostics);
    for (const dangling of verifyReferences(candidate, placements)) {
      const path = `/connections/${dangling.index}/${dangling.side}`;
      options.onDiagnostic?.(
        new Error(
          dangling.reason === 'unknown-contact'
            ? `${path}/contact: instance ${dangling.endpoint.instance} has no contact ${dangling.endpoint.contact}; keeping the wire end for repair`
            : `${path}/connector: contact ${dangling.endpoint.contact} does not belong to connector ${dangling.endpoint.connector}; keeping the wire end for repair`,
        ),
      );
    }
    return placements;
  }

  async function build(candidate: Scene3DDocument, getModel?: GetModel) {
    let stage: View3DError['stage'] = 'create';
    let instanceId: string | undefined;
    let scene: S | undefined;
    const instances: LiveInstance[] = [];
    try {
      scene = options.createRenderScene();
      const mounts = new Map(candidate.mounts.map((mount) => [mount.child, mount]));
      const ordered = parentFirst(candidate.instances, mounts);
      const indices = new Map(candidate.instances.map(({ id }, index) => [id, index]));
      preloadPackages(candidate, ordered);
      for (const instance of ordered) {
        instanceId = instance.id;
        instances.push(
          await instantiateInstance(
            scene,
            candidate,
            instance,
            mounts.get(instanceId),
            indices.get(instanceId) ?? -1,
            (nextStage) => {
              stage = nextStage;
            },
          ),
        );
      }

      stage = 'assemble';
      instanceId = undefined;
      const placements = validateAssembly(candidate, instances);
      for (const { placement } of instances) {
        instanceId = placement.instanceId;
        scene.place(placement);
      }
      if (getModel !== undefined) {
        stage = 'initialize';
        initializing = instances;
        try {
          for (const { placement, view, subscriptions } of instances) {
            instanceId = placement.instanceId;
            if (disposed) throw new Error('Session was disposed');
            if (view.initialize !== undefined) {
              let audio: View3DAudio;
              if (options.openAudio !== undefined) {
                const handle = await options.openAudio(instanceId);
                if (disposed) {
                  handle.dispose();
                  throw new Error('Session was disposed');
                }
                subscriptions.add(handle);
                audio = handle.audio;
              } else {
                audio = createUnavailableView3DAudio();
              }
              await view.initialize({
                model: getModel(instanceId),
                audio,
                track: (value) => {
                  subscriptions.add(value);
                },
              });
            }
          }
        } finally {
          initializing = [];
        }
      }
      return { scene, instances, placements };
    } catch (cause) {
      if (scene !== undefined) {
        try {
          releaseScene(scene, instances, options.onDiagnostic);
        } catch (error) {
          throw new View3DError(
            stage,
            instanceId,
            new AggregateError([error], String(cause), { cause }),
          );
        }
      }
      throw new View3DError(stage, instanceId, cause);
    }
  }

  let current = await build(document.document);

  async function replaceIncremental(candidate: Scene3DDocument, edit: 'replace' | 'undo' | 'redo') {
    const updatePlacement = current.scene.updatePlacement?.bind(current.scene);
    const removeInstance = current.scene.removeInstance?.bind(current.scene);
    if (updatePlacement === undefined || removeInstance === undefined) {
      return false;
    }

    const prevById = new Map(current.instances.map((live) => [live.placement.instanceId, live]));
    const nextMounts = new Map(candidate.mounts.map((mount) => [mount.child, mount]));
    const ordered = parentFirst(candidate.instances, nextMounts);
    const nextIds = new Set(ordered.map(({ id }) => id));
    const indices = new Map(candidate.instances.map(({ id }, index) => [id, index]));

    const removedIds: string[] = [];
    for (const live of current.instances) {
      const id = live.placement.instanceId;
      if (!nextIds.has(id)) removedIds.push(id);
    }

    const rebuiltSet = new Set<string>();
    const dirtyInstances: Scene3DInstance[] = [];
    for (const instance of ordered) {
      const prev = prevById.get(instance.id);
      const { key } = lockKeyFor(candidate, instance.device);
      if (
        prev === undefined ||
        prev.deviceId !== instance.device ||
        prev.lockKey !== key ||
        !sameJsonValue(prev.properties, instance.properties)
      ) {
        dirtyInstances.push(instance);
        if (prev !== undefined) rebuiltSet.add(instance.id);
      }
    }

    // Fast path 1: pure pose / mount / wire / name / physics edit (0 instances added, removed, or rebuilt).
    if (removedIds.length === 0 && dirtyInstances.length === 0) {
      let stage: View3DError['stage'] = 'assemble';
      let failingId: string | undefined;
      const poseUpdates = new Set<string>();
      const nextInstances: LiveInstance[] = [];
      for (const instance of ordered) {
        const prev = prevById.get(instance.id)!;
        const mount = nextMounts.get(instance.id);
        const poseChanged =
          !sameJsonValue(prev.placement.pose, instance.pose) ||
          !sameJsonValue(prev.placement.mount, mount);
        if (poseChanged) poseUpdates.add(instance.id);
        nextInstances.push(
          poseChanged
            ? { ...prev, placement: { ...prev.placement, pose: instance.pose, mount } }
            : prev,
        );
      }
      const nextPlacements = (() => {
        try {
          return validateAssembly(candidate, nextInstances);
        } catch (cause) {
          throw new View3DError('assemble', undefined, cause);
        }
      })();
      const scene = current.scene;
      let mutatedScene = false;
      try {
        for (const live of nextInstances) {
          if (!poseUpdates.has(live.placement.instanceId)) continue;
          failingId = live.placement.instanceId;
          mutatedScene = true;
          updatePlacement(live.placement);
        }
        failingId = undefined;
        stage = 'document';
        const result = document.execute(
          edit === 'replace' ? { type: edit, document: candidate } : { type: edit },
        );
        if (!result.ok) throw documentError(result.diagnostics);
        current = { scene, instances: nextInstances, placements: nextPlacements };
        changes.fire();
      } catch (cause) {
        if (mutatedScene) {
          for (const prev of current.instances) {
            if (!poseUpdates.has(prev.placement.instanceId)) continue;
            try {
              updatePlacement(prev.placement);
            } catch {
              // Fall through to full rebuild below if pose restoration fails.
            }
          }
          try {
            if (!disposed) {
              const restored = await build(document.document);
              const broken = current;
              current = restored;
              try {
                releaseScene(broken.scene, broken.instances, options.onDiagnostic);
              } finally {
                changes.fire();
              }
            }
          } catch (restoreError) {
            throw new View3DError(
              stage,
              failingId,
              new AggregateError([restoreError], String(cause), { cause }),
            );
          }
        }
        throw new View3DError(stage, failingId, cause);
      }
      return true;
    }

    // Fast path 2: partial add / remove / single-or-multi instance property rebuild.
    let stage: View3DError['stage'] = 'load';
    let failingId: string | undefined;
    const preloaded = preloadPackages(candidate, dirtyInstances);
    for (const instance of dirtyInstances) {
      failingId = instance.id;
      try {
        await preloaded.get(instance.device)?.loaded;
      } catch (cause) {
        throw new View3DError('load', failingId, cause);
      }
    }
    if (disposed) throw new View3DError('state', undefined, 'Session was disposed');

    const removedOrRebuilt = new Set([...removedIds, ...rebuiltSet]);
    let survivingOldInstances = [...current.instances];
    const newlyBuilt: LiveInstance[] = [];

    try {
      for (const prev of [...current.instances].reverse()) {
        const id = prev.placement.instanceId;
        if (!removedOrRebuilt.has(id)) continue;
        const failures = releaseView(prev.view, prev.subscriptions, id, options.onDiagnostic);
        removeInstance(id);
        survivingOldInstances = survivingOldInstances.filter(
          (item) => item.placement.instanceId !== id,
        );
        if (failures.length > 0) throw new AggregateError(failures, `Failed releasing ${id}`);
      }

      const rebuiltById = new Map<string, LiveInstance>();
      for (const instance of dirtyInstances) {
        failingId = instance.id;
        const live = await instantiateInstance(
          current.scene,
          candidate,
          instance,
          nextMounts.get(instance.id),
          indices.get(instance.id) ?? -1,
          (nextStage) => {
            stage = nextStage;
          },
        );
        newlyBuilt.push(live);
        rebuiltById.set(instance.id, live);
      }

      stage = 'assemble';
      failingId = undefined;
      const nextInstances: LiveInstance[] = [];
      const updatePoseIds = new Set<string>();
      const rebuiltOrAncestor = new Set<string>(rebuiltSet);
      for (const instance of ordered) {
        const dirty = rebuiltById.get(instance.id);
        const mount = nextMounts.get(instance.id);
        if (dirty !== undefined) {
          nextInstances.push(dirty);
          continue;
        }
        const prev = prevById.get(instance.id)!;
        const parentRebuilt = mount !== undefined && rebuiltOrAncestor.has(mount.parent.instance);
        if (parentRebuilt) rebuiltOrAncestor.add(instance.id);
        const poseChanged =
          !sameJsonValue(prev.placement.pose, instance.pose) ||
          !sameJsonValue(prev.placement.mount, mount);
        if (poseChanged || parentRebuilt) updatePoseIds.add(instance.id);
        nextInstances.push(
          poseChanged
            ? { ...prev, placement: { ...prev.placement, pose: instance.pose, mount } }
            : prev,
        );
      }

      const nextPlacements = (() => {
        try {
          return validateAssembly(candidate, nextInstances);
        } catch (cause) {
          throw new View3DError('assemble', undefined, cause);
        }
      })();
      for (const live of nextInstances) {
        const id = live.placement.instanceId;
        failingId = id;
        if (rebuiltById.has(id)) {
          current.scene.place(live.placement);
        } else if (updatePoseIds.has(id)) {
          updatePlacement(live.placement);
        }
      }

      failingId = undefined;
      stage = 'document';
      const result = document.execute(
        edit === 'replace' ? { type: edit, document: candidate } : { type: edit },
      );
      if (!result.ok) throw documentError(result.diagnostics);

      current = { scene: current.scene, instances: nextInstances, placements: nextPlacements };
      changes.fire();
      return true;
    } catch (cause) {
      const cleanupErrors: unknown[] = [];
      for (const built of newlyBuilt) {
        cleanupErrors.push(
          ...releaseView(
            built.view,
            built.subscriptions,
            built.placement.instanceId,
            options.onDiagnostic,
          ),
        );
      }
      try {
        if (!disposed) {
          const restored = await build(document.document);
          const brokenScene = current.scene;
          current = restored;
          try {
            releaseScene(brokenScene, survivingOldInstances, options.onDiagnostic);
          } finally {
            changes.fire();
          }
        } else {
          releaseScene(current.scene, survivingOldInstances, options.onDiagnostic);
        }
      } catch (restoreError) {
        cleanupErrors.push(restoreError);
      }
      if (cleanupErrors.length > 0) {
        throw new View3DError(
          stage,
          failingId,
          new AggregateError(cleanupErrors, String(cause), { cause }),
        );
      }
      throw new View3DError(stage, failingId, cause);
    }
  }

  async function replace(
    candidate: Scene3DDocument,
    getModel: GetModel | undefined,
    edit?: 'replace' | 'undo' | 'redo',
  ) {
    requireIdle();
    busy = true;
    try {
      if (
        edit !== undefined &&
        !running &&
        getModel === undefined &&
        (await replaceIncremental(candidate, edit))
      ) {
        return;
      }
      const next = await build(candidate, getModel);
      if (disposed) {
        releaseScene(next.scene, next.instances, options.onDiagnostic);
        throw new View3DError('state', undefined, 'Session was disposed');
      }
      if (edit !== undefined) {
        const result = document.execute(
          edit === 'replace' ? { type: edit, document: candidate } : { type: edit },
        );
        if (!result.ok) {
          releaseScene(next.scene, next.instances, options.onDiagnostic);
          throw new View3DError('document', undefined, documentError(result.diagnostics));
        }
      }
      const previous = current;
      current = next;
      running = getModel !== undefined;
      try {
        releaseScene(previous.scene, previous.instances, options.onDiagnostic);
      } finally {
        changes.fire();
      }
    } finally {
      busy = false;
    }
  }

  function requireIdle() {
    if (disposed || busy)
      throw new View3DError(
        'state',
        undefined,
        disposed ? 'Session was disposed' : 'Another scene change is in progress',
      );
  }

  function requireEdit() {
    requireIdle();
    if (running) throw new View3DError('state', undefined, 'Exit run mode before editing');
  }

  async function replaceDocument(input: Scene3DDocument) {
    requireEdit();
    const candidate = openScene3DSession(input);
    if (!candidate.ok || candidate.diagnostics.length > 0) {
      throw new View3DError('document', undefined, documentError(candidate.diagnostics));
    }
    await replace(candidate.session.document, undefined, 'replace');
  }

  return {
    get document() {
      return document.document;
    },
    get renderScene() {
      return current.scene;
    },
    get placements() {
      return current.placements;
    },
    get canUndo() {
      return document.canUndo;
    },
    get canRedo() {
      return document.canRedo;
    },
    onDidChange: changes.event,
    getManifest(instanceId) {
      return current.instances.find(({ placement }) => placement.instanceId === instanceId)
        ?.manifest;
    },
    getPackagePaths(instanceId) {
      return (
        current.instances.find(({ placement }) => placement.instanceId === instanceId)
          ?.packagePaths ?? []
      );
    },
    setViewLayout(instanceId, layout) {
      if (disposed) throw new View3DError('state', instanceId, 'Session was disposed');
      const result = document.execute({ type: 'setViewLayout', instanceId, layout });
      if (!result.ok || result.diagnostics.length > 0) {
        throw new View3DError('document', instanceId, documentError(result.diagnostics));
      }
      changes.fire();
    },
    setEditorState(editor) {
      if (disposed) throw new View3DError('state', undefined, 'Session was disposed');
      const result = document.execute({ type: 'setEditorState', editor });
      if (!result.ok || result.diagnostics.length > 0) {
        throw new View3DError('document', undefined, documentError(result.diagnostics));
      }
      changes.fire();
    },
    replaceDocument,
    async undo() {
      requireEdit();
      if (document.undoDocument !== undefined)
        await replace(document.undoDocument, undefined, 'undo');
    },
    async redo() {
      requireEdit();
      if (document.redoDocument !== undefined)
        await replace(document.redoDocument, undefined, 'redo');
    },
    async setProperties(instanceId, overrides: Readonly<Record<string, PropertyValue>>) {
      requireEdit();
      if (!document.document.instances.some(({ id }) => id === instanceId)) {
        throw new View3DError('document', instanceId, 'Unknown instance');
      }
      await replaceDocument({
        ...document.document,
        instances: document.document.instances.map((instance) =>
          instance.id === instanceId ? { ...instance, properties: overrides } : instance,
        ),
      });
    },
    async enterRun(getModel) {
      requireIdle();
      if (running)
        throw new View3DError('state', undefined, 'Exit run mode before starting another run');
      await replace(document.document, getModel);
    },
    async restartRun(getModel) {
      requireIdle();
      if (!running) throw new View3DError('state', undefined, 'Start a run before restarting');
      await replace(document.document, getModel);
    },
    async exitRun() {
      requireIdle();
      if (running) await replace(document.document, undefined);
    },
    save() {
      if (disposed) throw new View3DError('state', undefined, 'Session was disposed');
      const result = document.execute({ type: 'save' });
      if (!result.ok || result.text === undefined)
        throw new View3DError('document', undefined, documentError(result.diagnostics));
      return result.text;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      changes.dispose();
      const errors = [];
      for (const { placement, subscriptions } of initializing) {
        const error = cleanup(
          () => subscriptions.dispose(),
          placement.instanceId,
          options.onDiagnostic,
        );
        if (error !== undefined) errors.push(error);
      }
      try {
        releaseScene(current.scene, current.instances, options.onDiagnostic);
      } catch (error) {
        errors.push(error);
      }
      if (errors.length > 0) throw new AggregateError(errors, 'Failed to dispose 3D session');
    },
  };
}

function isViewModule(value: unknown): value is View3DModule {
  return (
    typeof value === 'object' &&
    value !== null &&
    'create' in value &&
    typeof value.create === 'function'
  );
}

function isViewInstance(value: unknown): value is View3DInstance {
  return (
    typeof value === 'object' &&
    value !== null &&
    (!('initialize' in value) || typeof value.initialize === 'function') &&
    (!('dispose' in value) || typeof value.dispose === 'function')
  );
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') return Number.isNaN(a) && Number.isNaN(b);
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((v, i) => sameJsonValue(v, b[i]));
  }
  if (Array.isArray(b)) return false;
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!sameJsonValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) {
      return false;
    }
  }
  return true;
}

function parentFirst(
  instances: readonly Scene3DInstance[],
  mounts: ReadonlyMap<string, Scene3DMount>,
) {
  const children = new Map<string, Scene3DInstance[]>();
  const order: Scene3DInstance[] = [];
  for (const instance of instances) {
    const mount = mounts.get(instance.id);
    if (mount === undefined) order.push(instance);
    else {
      const siblings = children.get(mount.parent.instance) ?? [];
      siblings.push(instance);
      children.set(mount.parent.instance, siblings);
    }
  }
  for (const instance of order) {
    for (const child of children.get(instance.id) ?? []) order.push(child);
  }
  return order;
}

function documentError(diagnostics: readonly { pointer: string; message: string }[]) {
  return diagnostics.map(({ pointer, message }) => `${pointer}: ${message}`).join('\n');
}

function cleanup(
  work: () => void,
  instanceId: string | undefined,
  report: View3DSessionOptions<View3DRenderScene>['onDiagnostic'],
) {
  try {
    work();
  } catch (cause) {
    const error = new View3DError('dispose', instanceId, cause);
    if (report === undefined) return error;
    try {
      report(error);
    } catch (reportError) {
      return new AggregateError([error, reportError], error.message);
    }
  }
  return undefined;
}

function releaseView(
  view: View3DInstance,
  subscriptions: DisposableStore,
  instanceId: string,
  report: View3DSessionOptions<View3DRenderScene>['onDiagnostic'],
) {
  const first = cleanup(() => subscriptions.dispose(), instanceId, report);
  const second = cleanup(() => view.dispose?.(), instanceId, report);
  return [first, second].filter((value) => value !== undefined);
}

function releaseScene(
  scene: View3DRenderScene,
  instances: readonly LiveInstance[],
  report: View3DSessionOptions<View3DRenderScene>['onDiagnostic'],
) {
  const errors = [...instances]
    .reverse()
    .flatMap(({ view, subscriptions, placement }) =>
      releaseView(view, subscriptions, placement.instanceId, report),
    );
  const sceneError = cleanup(() => scene.dispose(), undefined, report);
  if (sceneError !== undefined) errors.push(sceneError);
  if (errors.length > 0) throw new AggregateError(errors, 'Failed to dispose 3D scene');
}
