import { toTimePs } from '@mica-js/core';
import type { DeviceLock, DeviceRegistry, PackageFile } from '@mica-js/document/fused';
import { openScene3D, type Scene3DDocument } from '@mica-js/document/scene-3d';
import {
  createScene3DWorkbench,
  type Scene3DTemplate,
  type Scene3DWorkbenchExtensionContext,
} from '@mica-js/editor/scene-3d';
import '@mica-js/editor/scene-3d/style.css';
import { createHeadlessRuntime } from '@mica-js/sdk/fused';

interface CatalogItem {
  readonly label: string;
  readonly lock: DeviceLock;
  readonly directory: string;
  readonly files: Readonly<Record<string, PackageFile>>;
}

function element<T extends HTMLElement>(id: string, type: new () => T): T {
  const result = document.getElementById(id);
  if (!(result instanceof type)) throw new Error(`Missing scene demo element: ${id}`);
  return result;
}

const host = element('scene', HTMLElement);
const status = element('scene-status', HTMLElement);
const errorOutput = element('scene-error', HTMLElement);
const undo = element('scene-undo', HTMLButtonElement);
const redo = element('scene-redo', HTMLButtonElement);
const save = element('scene-save', HTMLButtonElement);
const base = `${import.meta.env.BASE_URL}components/scene-3d/`;
const debugDemo = new URLSearchParams(location.search).get('demo') === 'wrist';
const identity = [0, 0, 0, 1] as const;
const ramp = '11111111-1111-4111-8111-111111111111';
const board = '22222222-2222-4222-8222-222222222222';
const arm = '33333333-3333-4333-8333-333333333333';
const probe = '44444444-4444-4444-8444-444444444444';
const servo = '99999999-9999-4999-8999-999999999999';

async function checkedFetch(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} · HTTP ${response.status}`);
  return response;
}

/** Rebuilt demo packages get new integrity values, so stale saved scenes must not reuse them. */
function catalogFingerprint(items: readonly CatalogItem[]): string {
  const text = items.map(({ lock }) => `${lock.id}@${lock.version}:${lock.integrity}`).join('|');
  let hash = 0;
  for (let index = 0; index < text.length; index += 1)
    hash = (hash * 31 + text.charCodeAt(index)) >>> 0;
  return hash.toString(36);
}

async function loadModule(source: Uint8Array): Promise<unknown> {
  const url = URL.createObjectURL(new Blob([Uint8Array.from(source)], { type: 'text/javascript' }));
  try {
    return await import(/* @vite-ignore */ url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

try {
  const assets: CatalogItem[] = await (await checkedFetch(`${base}catalog.json`)).json();
  const key = `mica-playground-scene-3d-v2${debugDemo ? '-wrist' : ''}-${catalogFingerprint(assets)}`;
  const registry: DeviceRegistry = {
    async open(lock) {
      const item = assets.find(
        (asset) => asset.lock.id === lock.id && asset.lock.integrity === lock.integrity,
      );
      if (item === undefined) throw new Error(`器件库没有 ${lock.id}@${lock.version}`);
      return {
        lock: item.lock,
        files: item.files,
        async read(path) {
          const relative = path.split('/').map(encodeURIComponent).join('/');
          return new Uint8Array(
            await (await checkedFetch(`${base}${item.directory}/${relative}`)).arrayBuffer(),
          );
        },
      };
    },
  };

  const initial: Scene3DDocument = {
    version: 2,
    dependencies: Object.fromEntries(
      assets.map(({ lock: { id, version, integrity } }) => [id, { version, integrity }]),
    ),
    instances: [
      { id: ramp, device: 'demo:ramp', pose: { positionMm: [0, 0, 0], orientation: identity } },
      { id: board, device: 'demo:stm32' },
      {
        id: servo,
        device: 'demo:servo',
        pose: { positionMm: [85, 0, 30], orientation: identity },
      },
    ],
    mounts: [
      {
        child: board,
        parent: { instance: ramp, body: 'top' },
        localPose: { positionMm: [0, 0, 0], orientation: identity },
      },
    ],
    connections: [],
  };
  const fixture: Scene3DDocument = debugDemo
    ? {
        ...initial,
        instances: [
          ...initial.instances,
          { id: arm, device: 'demo:arm', pose: { positionMm: [95, 0, 20], orientation: identity } },
          { id: probe, device: 'demo:range-probe' },
        ],
        mounts: [
          ...initial.mounts,
          {
            child: probe,
            parent: { instance: arm, body: 'wrist' },
            localPose: { positionMm: [0, 5, 0], orientation: [0, Math.SQRT1_2, 0, Math.SQRT1_2] },
          },
        ],
        connections: [
          {
            id: '55555555-5555-4555-8555-555555555555',
            from: { instance: board, connector: 'header', contact: 'ground-pad' },
            to: { instance: probe, contact: 'ground-pad' },
            color: '#ffa353',
          },
          {
            id: '77777777-7777-4777-8777-777777777777',
            from: { instance: board, contact: 'ground-pad' },
            to: { instance: arm, contact: 'ground-pad' },
            color: '#67c7ff',
          },
        ],
      }
    : initial;
  if (debugDemo) element('scene-title', HTMLElement).textContent = 'wrist-demo.scene3d';
  const saved = localStorage.getItem(key);
  const opened = openScene3D(saved ?? fixture);
  if (!opened.ok) throw new Error(opened.diagnostics.map(({ message }) => message).join('\n'));

  const templates: readonly Scene3DTemplate[] = [
    {
      id: 'demo:rover',
      title: '底盘巡检车',
      document: {
        version: 2,
        dependencies: Object.fromEntries(
          ['demo:chassis', 'demo:stm32', 'demo:probe'].map((device) => {
            const item = assets.find(({ lock }) => lock.id === device);
            if (item === undefined) throw new Error(`器件库缺少 ${device}`);
            return [device, { version: item.lock.version, integrity: item.lock.integrity }];
          }),
        ),
        instances: [
          {
            id: 'chassis',
            device: 'demo:chassis',
            pose: { positionMm: [0, 0, 0], orientation: identity },
          },
          { id: 'board', device: 'demo:stm32' },
          { id: 'probe', device: 'demo:probe' },
          { id: 'probe2', device: 'demo:probe' },
        ],
        mounts: [
          {
            child: 'board',
            parent: { instance: 'chassis', body: 'deck' },
            localPose: { positionMm: [-15, 0, 0], orientation: identity },
          },
          {
            child: 'probe',
            parent: { instance: 'chassis', body: 'deck' },
            localPose: { positionMm: [20, 0, 12], orientation: identity },
          },
          {
            child: 'probe2',
            parent: { instance: 'chassis', body: 'deck' },
            localPose: { positionMm: [20, 0, -12], orientation: identity },
          },
        ],
        connections: [
          {
            id: '66666666-6666-4666-8666-666666666666',
            from: { instance: 'board', connector: 'header', contact: 'ground-pad' },
            to: { instance: 'probe', contact: 'ground-pad' },
            color: '#202020',
          },
          {
            id: '88888888-8888-4888-8888-888888888888',
            from: { instance: 'board', connector: 'header', contact: 'ground-pad-2' },
            to: { instance: 'probe2', contact: 'ground-pad' },
            color: '#202020',
          },
        ],
      },
    },
  ];

  const workbench = await createScene3DWorkbench(host, {
    document: opened.document,
    registry,
    loadModule,
    templates,
    contributions: {
      containers: [{ id: 'demo.library', title: '器件库', icon: 'library', order: -50 }],
      views: [
        {
          id: 'demo.catalog',
          containerId: 'demo.library',
          title: '器件与模板',
          mount(target, context: Scene3DWorkbenchExtensionContext) {
            const search = document.createElement('input');
            search.type = 'search';
            search.placeholder = '搜索器件或模板';
            search.setAttribute('aria-label', '搜索器件或模板');
            const list = document.createElement('div');
            list.className = 'demo-scene-catalog';
            const place = (operation: () => Promise<unknown>) => {
              errorOutput.hidden = true;
              void operation().catch((cause: unknown) => {
                errorOutput.textContent = cause instanceof Error ? cause.message : String(cause);
                errorOutput.hidden = false;
              });
            };
            const render = () => {
              list.replaceChildren();
              const query = search.value.trim().toLowerCase();
              for (const item of assets.filter(({ label }) =>
                label.toLowerCase().includes(query),
              )) {
                const button = document.createElement('button');
                button.type = 'button';
                button.textContent = item.label;
                button.addEventListener('click', () =>
                  place(() =>
                    context.workbench.executeCommand('scene3d.placeDevice', { lock: item.lock }),
                  ),
                );
                list.append(button);
              }
              for (const template of templates.filter(({ title }) =>
                title.toLowerCase().includes(query),
              )) {
                const button = document.createElement('button');
                button.type = 'button';
                button.textContent = template.title;
                button.addEventListener('click', () =>
                  place(() =>
                    context.workbench.executeCommand('scene3d.placeTemplate', {
                      templateId: template.id,
                    }),
                  ),
                );
                list.append(button);
              }
            };
            search.addEventListener('input', render);
            target.append(search, list);
            render();
            return { dispose: () => target.replaceChildren() };
          },
        },
      ],
      toolbar: [
        {
          id: 'demo.openLibrary',
          title: '器件',
          icon: 'add',
          group: 'insert',
          when: "workbench.mode == 'edit'",
          execute: (context) =>
            context.workbench.executeCommand('workbench.openContainer', {
              id: 'demo.library',
              focus: true,
            }),
        },
      ],
    },
    async startRun(scene) {
      const runtime = await createHeadlessRuntime({
        document: {
          version: 2,
          dependencies: scene.dependencies,
          instances: scene.instances.map((instance, index) => ({
            id: instance.id,
            device: instance.device,
            designator: `U${index + 1}`,
            placement: { x: 0, y: 0, rotation: 0 },
            ...(instance.properties === undefined ? {} : { properties: instance.properties }),
          })),
          nodes: [],
          wires: [],
          labels: [],
          references: [],
        },
        registry,
        loadModule: async (files, path) => loadModule(await files.read(path)),
        step: toTimePs(1, 'ms'),
      });
      const LEDs = scene.instances
        .filter(({ device }) => device === 'demo:stm32')
        .map(({ id }) => runtime.getModel(id).methods['setLedState']);
      let mask = 0;
      let interval: ReturnType<typeof setInterval> | undefined;
      if (LEDs.length > 0) {
        interval = setInterval(() => {
          mask ^= 1;
          void Promise.all(LEDs.map((set) => set?.(mask))).catch((error: unknown) => {
            clearInterval(interval);
            console.error('STM32 LED 更新失败', error);
          });
        }, 700);
      }
      return {
        getModel: (id) => runtime.getModel(id),
        async dispose() {
          clearInterval(interval);
          await runtime.dispose();
        },
      };
    },
  });
  let savedDocument = workbench.getDocument();
  const updateHeader = () => {
    const { mode, busy, canUndo, canRedo } = workbench.getState();
    const dirty = workbench.getDocument() !== savedDocument;
    status.textContent = `${busy ? '处理中' : mode === 'run' ? '运行中' : '编辑'}${dirty ? ' · 未保存' : ''}`;
    undo.disabled = busy || mode === 'run' || !canUndo;
    redo.disabled = busy || mode === 'run' || !canRedo;
    save.disabled = busy;
  };
  workbench.onDidChangeContent(updateHeader);
  workbench.onDidChangeState(updateHeader);
  updateHeader();

  async function act(operation: () => void | Promise<void>) {
    errorOutput.hidden = true;
    try {
      await operation();
    } catch (cause) {
      errorOutput.textContent = cause instanceof Error ? cause.message : String(cause);
      errorOutput.hidden = false;
    }
  }

  undo.addEventListener('click', () => void act(workbench.undo));
  redo.addEventListener('click', () => void act(workbench.redo));
  save.addEventListener(
    'click',
    () =>
      void act(() => {
        localStorage.setItem(key, workbench.save());
        savedDocument = workbench.getDocument();
        updateHeader();
      }),
  );
} catch (error) {
  status.textContent = '加载失败';
  host.textContent = error instanceof Error ? error.message : String(error);
  host.setAttribute('role', 'alert');
}
