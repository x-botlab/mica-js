import { DisposableStore, Emitter } from '@mica-js/core/lifecycle';
import type { DeviceLock, PropertyValue, UnifiedDeviceManifest } from '@mica-js/document/fused';
import { openScene3DSession, prepareScene3DRun } from '@mica-js/document/scene-3d';
import type { Scene3DDocument, Scene3DInstance, Scene3DMount } from '@mica-js/document/scene-3d';
import { openDevicePackage } from '../fused/package.js';
import { resolveInstanceProperties } from '../fused/properties.js';
import type {
  View3DInstance,
  View3DModule,
  View3DPlacement,
  View3DRenderScene,
  View3DSession,
  View3DSessionOptions,
} from './types.js';
import { createRegistration, verifyReferences } from './registration.js';

type GetModel = Parameters<View3DSession<View3DRenderScene>['enterRun']>[0];

interface LiveInstance {
  readonly manifest: UnifiedDeviceManifest;
  readonly packagePaths: readonly string[];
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
    const device = await openDevicePackage(options.registry, lock);
    const entry = device.manifest.entries?.view3d;
    if (entry === undefined) throw new Error(`${lock.id} does not declare entries.view3d`);
    const module = await options.loadModule(await device.read(entry));
    if (!isViewModule(module)) throw new Error(`${entry} must export create(ctx)`);
    return { device, module };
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
      for (const instance of ordered) {
        instanceId = instance.id;
        stage = 'load';
        const lock = candidate.dependencies[instance.device];
        if (lock === undefined) throw new Error(`Device ${instance.device} is unlocked`);
        const key = `${instance.device}@${lock.version}:${lock.integrity}`;
        let loaded = packages.get(key);
        if (loaded === undefined) {
          loaded = loadPackage({ id: instance.device, ...lock });
          packages.set(key, loaded);
          void loaded.catch(() => packages.delete(key));
        }
        const { device, module } = await loaded;
        stage = 'create';
        if (disposed) throw new Error('Session was disposed');
        const { props } = await resolveInstanceProperties({
          instanceId,
          package: device,
          descriptors: device.manifest.properties ?? {},
          overrides: instance.properties ?? {},
          irProperties: new Map(),
          pointer: ['instances', String(indices.get(instanceId)), 'properties'],
          ...(options.resolveResource === undefined
            ? {}
            : { resolveResource: options.resolveResource }),
          ...(options.readDisk === undefined ? {} : { readDisk: options.readDisk }),
          ...(options.programs === undefined ? {} : { programs: options.programs }),
        });
        if (disposed) throw new Error('Session was disposed');
        const registration = createRegistration(
          scene,
          instance,
          mounts.get(instanceId),
          device,
          props,
        );
        const subscriptions = new DisposableStore();
        let view: View3DInstance | undefined;
        try {
          const created = await module.create(registration.context);
          if (!isViewInstance(created))
            throw new Error('create(ctx) must return an instance object');
          view = created;
          const placement = await registration.finish();
          instances.push({
            placement,
            view,
            subscriptions,
            manifest: device.manifest,
            packagePaths: Object.keys(device.files),
          });
        } catch (error) {
          await registration.drain();
          if (view !== undefined) {
            const failures = releaseView(view, subscriptions, instanceId, options.onDiagnostic);
            if (failures.length > 0)
              throw new AggregateError(failures, String(error), { cause: error });
          }
          throw error;
        }
      }

      stage = 'assemble';
      instanceId = undefined;
      const placements = new Map(
        instances.map(({ placement }) => [placement.instanceId, placement]),
      );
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
              await view.initialize({
                model: getModel(instanceId),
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

  async function replace(
    candidate: Scene3DDocument,
    getModel: GetModel | undefined,
    edit?: 'replace' | 'undo' | 'redo',
  ) {
    requireIdle();
    busy = true;
    try {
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
