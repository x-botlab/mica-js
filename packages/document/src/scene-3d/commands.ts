import type { InstanceViewLayout } from '../fused/types/document';
import { openScene3D, parseScene3DEditor } from './open';
import { uniqueSceneName } from './naming';
import type { Scene3DDiagnostic, Scene3DDocument, Scene3DEditorState } from './types';
import { sceneDiagnostic } from './validation';

export type Scene3DCommand =
  | { readonly type: 'replace'; readonly document: Scene3DDocument }
  | { readonly type: 'insertTemplate'; readonly template: Scene3DDocument }
  | {
      readonly type: 'setViewLayout';
      readonly instanceId: string;
      readonly layout: InstanceViewLayout | undefined;
    }
  | { readonly type: 'setEditorState'; readonly editor: Scene3DEditorState | undefined }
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
      const previous = undo.at(-1);
      return previous === undefined
        ? undefined
        : carryEditorState(previous, current.document.editor).document;
    },
    get redoDocument() {
      const next = redo.at(-1);
      return next === undefined
        ? undefined
        : carryEditorState(next, current.document.editor).document;
    },
    execute(command) {
      switch (command.type) {
        case 'save':
          return { ...current, text: JSON.stringify(current.document, null, 2) + '\n' };
        case 'undo': {
          const previous = undo.pop();
          if (previous !== undefined) {
            const editor = current.document.editor;
            redo.push(current);
            current = carryEditorState(previous, editor);
          }
          return current;
        }
        case 'redo': {
          const next = redo.pop();
          if (next !== undefined) {
            const editor = current.document.editor;
            undo.push(current);
            current = carryEditorState(next, editor);
          }
          return current;
        }
        case 'setEditorState': {
          const parsed = parseScene3DEditor(command.editor);
          if (!parsed.ok) {
            return { ok: false, diagnostics: parsed.diagnostics };
          }
          const nextDocument = Object.freeze(withDocumentEditor(current.document, parsed.editor));
          current = { ...current, document: nextDocument };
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

function withDocumentEditor(
  document: Scene3DDocument,
  editor: Scene3DEditorState | undefined,
): Scene3DDocument {
  if (editor === undefined) {
    const rest = { ...document };
    delete rest.editor;
    return rest;
  }
  return { ...document, editor };
}

function pruneEditorForDocument(
  editor: Scene3DEditorState | undefined,
  document: Scene3DDocument,
): Scene3DEditorState | undefined {
  if (editor === undefined) return undefined;
  const instanceIds = new Set(document.instances.map(({ id }) => id));
  const screens = editor.screens?.filter(({ instance }) => instanceIds.has(instance));
  const nextScreens = screens !== undefined && screens.length > 0 ? screens : undefined;
  let nextCameraPreview = editor.cameraPreview;
  if (
    nextCameraPreview?.camera !== undefined &&
    !instanceIds.has(nextCameraPreview.camera.instance)
  ) {
    const restPreview = { ...nextCameraPreview };
    delete restPreview.camera;
    nextCameraPreview = restPreview;
  }
  if (
    editor.camera === undefined &&
    nextScreens === undefined &&
    nextCameraPreview === undefined &&
    editor.debugLayers === undefined
  ) {
    return undefined;
  }
  return {
    ...(editor.camera === undefined ? {} : { camera: editor.camera }),
    ...(nextScreens === undefined ? {} : { screens: nextScreens }),
    ...(nextCameraPreview === undefined ? {} : { cameraPreview: nextCameraPreview }),
    ...(editor.debugLayers === undefined ? {} : { debugLayers: editor.debugLayers }),
  };
}

function carryEditorState<
  T extends {
    readonly ok: true;
    readonly document: Scene3DDocument;
    readonly diagnostics: readonly Scene3DDiagnostic[];
  },
>(snapshot: T, sourceEditor: Scene3DEditorState | undefined): T {
  const carried = pruneEditorForDocument(sourceEditor, snapshot.document);
  if (carried === snapshot.document.editor) return snapshot;
  const parsed = parseScene3DEditor(carried);
  if (!parsed.ok) return snapshot;
  const nextDocument = Object.freeze(withDocumentEditor(snapshot.document, parsed.editor));
  return { ...snapshot, document: nextDocument } as T;
}
