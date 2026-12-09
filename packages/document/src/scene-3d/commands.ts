import type { InstanceViewLayout } from '../fused/types/document';
import { openScene3D } from './open';
import { uniqueSceneName } from './naming';
import type { Scene3DDiagnostic, Scene3DDocument } from './types';
import { sceneDiagnostic } from './validation';

export type Scene3DCommand =
  | { readonly type: 'replace'; readonly document: Scene3DDocument }
  | { readonly type: 'insertTemplate'; readonly template: Scene3DDocument }
  | {
      readonly type: 'setViewLayout';
      readonly instanceId: string;
      readonly layout: InstanceViewLayout | undefined;
    }
  | { readonly type: 'undo' }
  | { readonly type: 'redo' }
  | { readonly type: 'save' };

export type Scene3DCommandResult =
  | {
      readonly ok: true;
      readonly document: Scene3DDocument;
      readonly diagnostics: readonly Scene3DDiagnostic[];
      readonly text?: string;
    }
  | { readonly ok: false; readonly diagnostics: readonly Scene3DDiagnostic[] };

export interface Scene3DSession {
  readonly document: Scene3DDocument;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly undoDocument: Scene3DDocument | undefined;
  readonly redoDocument: Scene3DDocument | undefined;
  execute(command: Scene3DCommand): Scene3DCommandResult;
}

export type Scene3DSessionResult =
  | {
      readonly ok: true;
      readonly session: Scene3DSession;
      readonly diagnostics: readonly Scene3DDiagnostic[];
    }
  | { readonly ok: false; readonly diagnostics: readonly Scene3DDiagnostic[] };

export function openScene3DSession(input: unknown): Scene3DSessionResult {
  const opened = openScene3D(input);
  if (!opened.ok) return opened;
  let current = opened;
  const undo: (typeof current)[] = [];
  const redo: (typeof current)[] = [];
  const session: Scene3DSession = {
    get document() {
      return current.document;
    },
    get canUndo() {
      return undo.length > 0;
    },
    get canRedo() {
      return redo.length > 0;
    },
    get undoDocument() {
      return undo.at(-1)?.document;
    },
    get redoDocument() {
      return redo.at(-1)?.document;
    },
    execute(command) {
      switch (command.type) {
        case 'save':
          return { ...current, text: JSON.stringify(current.document, null, 2) + '\n' };
        case 'undo': {
          const previous = undo.pop();
          if (previous !== undefined) {
            redo.push(current);
            current = previous;
          }
          return current;
        }
        case 'redo': {
          const next = redo.pop();
          if (next !== undefined) {
            undo.push(current);
            current = next;
          }
          return current;
        }
        case 'setViewLayout': {
          const index = current.document.instances.findIndex(({ id }) => id === command.instanceId);
          if (index < 0) {
            return {
              ok: false,
              diagnostics: [
                sceneDiagnostic(
                  'schema/invalid-value',
                  ['instances'],
                  `Unknown instance "${command.instanceId}".`,
                ),
              ],
            };
          }
          const instances = current.document.instances.map((instance) => {
            if (instance.id !== command.instanceId) return instance;
            if (command.layout === undefined) {
              const rest = { ...instance };
              delete rest.viewLayout;
              return rest;
            }
            return { ...instance, viewLayout: command.layout };
          });
          const candidate = openScene3D({ ...current.document, instances });
          if (!candidate.ok || candidate.diagnostics.length > 0) {
            return { ok: false, diagnostics: candidate.diagnostics };
          }
          current = candidate;
          return current;
        }
        case 'replace':
        case 'insertTemplate': {
          const candidate =
            command.type === 'replace'
              ? openScene3D(command.document)
              : insertTemplate(current.document, command.template);
          if (!candidate.ok || candidate.diagnostics.length > 0) {
            return { ok: false, diagnostics: candidate.diagnostics };
          }
          undo.push(current);
          redo.length = 0;
          current = candidate;
          return current;
        }
      }
    },
  };
  return { ok: true, session, diagnostics: current.diagnostics };
}

function insertTemplate(document: Scene3DDocument, input: Scene3DDocument) {
  const opened = openScene3D(input);
  if (!opened.ok || opened.diagnostics.length > 0) return opened;
  const template = opened.document;

  for (const [device, lock] of Object.entries(template.dependencies)) {
    const existing = document.dependencies[device];
    if (
      existing !== undefined &&
      (existing.version !== lock.version || existing.integrity !== lock.integrity)
    ) {
      return {
        ok: false as const,
        diagnostics: [
          sceneDiagnostic(
            'scene/dependency-conflict',
            ['dependencies', device],
            `Template lock for "${device}" conflicts with the scene lock.`,
          ),
        ],
      };
    }
  }
  const used = new Set(
    [
      ...document.instances,
      ...document.connections,
      ...template.instances,
      ...template.connections,
    ].map(({ id }) => id),
  );
  const freshId = () => {
    let id = globalThis.crypto.randomUUID();
    while (used.has(id)) id = globalThis.crypto.randomUUID();
    used.add(id);
    return id;
  };
  const instanceIds = new Map(template.instances.map(({ id }) => [id, freshId()]));
  const takenNames = new Set(
    document.instances.flatMap(({ name }) => (name === undefined ? [] : [name])),
  );
  const remap = (id: string) => {
    const mapped = instanceIds.get(id);
    if (mapped === undefined) throw new Error(`Validated template is missing instance "${id}".`);
    return mapped;
  };
  return openScene3D({
    ...document,
    dependencies: { ...document.dependencies, ...template.dependencies },
    instances: [
      ...document.instances,
      ...template.instances.map((instance) => {
        const id = remap(instance.id);
        if (instance.name === undefined) return { ...instance, id };
        const name = uniqueSceneName(takenNames, instance.name);
        takenNames.add(name);
        return { ...instance, id, name };
      }),
    ],
    mounts: [
      ...document.mounts,
      ...template.mounts.map((mount) => ({
        ...mount,
        child: remap(mount.child),
        parent: { ...mount.parent, instance: remap(mount.parent.instance) },
      })),
    ],
    connections: [
      ...document.connections,
      ...template.connections.map(({ from, to, ...connection }) => ({
        ...connection,
        id: freshId(),
        from: { ...from, instance: remap(from.instance) },
        to: { ...to, instance: remap(to.instance) },
      })),
    ],
  } satisfies Scene3DDocument);
}
