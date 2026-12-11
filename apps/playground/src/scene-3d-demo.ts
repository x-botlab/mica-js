import { toTimePs } from '@mica-js/core';
import type { DeviceLock, DeviceRegistry, PackageFile } from '@mica-js/document/fused';
import { openScene3D, type Scene3DDocument } from '@mica-js/document/scene-3d';
import {
  createScene3DWorkbench,
  type Scene3DTemplate,
  type Scene3DWorkbenchExtensionContext,
} from '@mica-js/editor/scene-3d';
import '@mica-js/editor/scene-3d/style.css';
import { createScene3DCosimWorkerClient } from '@mica-js/physics-mujoco';
import { createHeadlessRuntime } from '@mica-js/sdk/fused';
import { assembleScene3DElectrical } from '@mica-js/sdk/view3d';

interface CatalogItem {
  readonly label: string;
  readonly lock: DeviceLock;
  readonly directory: string;
  readonly files: Readonly<Record<string, PackageFile>>;
  readonly icon?: string;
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
const demoParam = new URLSearchParams(location.search).get('demo');
const debugDemo = demoParam === 'wrist';
const stm32F103Demo = demoParam === 'stm32f103';
const balanceChassisDemo = demoParam === 'balance-chassis';
const balanceRobotDemo = demoParam === 'balance-robot';
const roboticsArenaDemo = demoParam === 'robotics-arena';
const identity = [0, 0, 0, 1] as const;
const ramp = '11111111-1111-4111-8111-111111111111';
const board = '22222222-2222-4222-8222-222222222222';
const arm = '33333333-3333-4333-8333-333333333333';
const probe = '44444444-4444-4444-8444-444444444444';
const servo = '99999999-9999-4999-8999-999999999999';
const f103 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const balanceChassis = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const lipo3s = 'c1111111-1111-4111-8111-111111111111';
const mpu6050 = 'c2222222-2222-4222-8222-222222222222';
const roboticsArena = 'e1111111-1111-4111-8111-111111111111';
const controlConsole = 'e2222222-2222-4222-8222-222222222222';
const sensorRover = 'e3333333-3333-4333-8333-333333333333';
const arenaUuid = (n: number) => `e0000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const robotUuid = (n: number) => `f0000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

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
  const key = `mica-playground-scene-3d-v2${demoParam ? `-${demoParam}` : ''}-${catalogFingerprint(assets)}`;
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
  const fixture: Scene3DDocument = roboticsArenaDemo
    ? {
        version: 2,
        physics: {
          gravityMmS2: [0, -9806.65, 0],
          stepMs: 1,
          substeps: 2,
          ground: { enabled: true, yMm: 0, friction: [0.9, 0.005, 0.0002], restitution: 0 },
          geoOrigin: { latDeg: 31.2304, lonDeg: 121.4737, altM: 12, headingDeg: 0 },
          earthMagneticFieldUt: [0, 42, 24],
        },
        dependencies: Object.fromEntries(
          ['demo:robotics-arena', 'demo:control-console', 'demo:sensor-rover'].map((device) => {
            const item = assets.find(({ lock }) => lock.id === device);
            if (item === undefined) throw new Error(`器件库缺少 ${device}`);
            return [device, { version: item.lock.version, integrity: item.lock.integrity }];
          }),
        ),
        instances: [
          {
            id: roboticsArena,
            device: 'demo:robotics-arena',
            pose: { positionMm: [0, 0, 0], orientation: identity },
          },
          {
            id: controlConsole,
            device: 'demo:control-console',
            pose: { positionMm: [-260, 8, -160], orientation: identity },
          },
          {
            id: sensorRover,
            device: 'demo:sensor-rover',
            pose: { positionMm: [0, 34, 20], orientation: identity },
          },
        ],
        mounts: [],
        connections: [
          {
            id: arenaUuid(1),
            from: { instance: controlConsole, connector: 'io', contact: 'GRIP_CTRL' },
            to: { instance: sensorRover, connector: 'io', contact: 'GRIP_CMD' },
            color: '#f59e0b',
          },
          {
            id: arenaUuid(2),
            from: { instance: controlConsole, connector: 'io', contact: 'GAIN_OUT' },
            to: { instance: sensorRover, connector: 'io', contact: 'GAIN_IN' },
            color: '#38bdf8',
          },
          {
            id: arenaUuid(3),
            from: { instance: controlConsole, connector: 'io', contact: 'GND' },
            to: { instance: sensorRover, connector: 'io', contact: 'GND' },
            color: '#2b303a',
          },
        ],
      }
    : balanceRobotDemo
      ? {
          version: 2,
          physics: {
            gravityMmS2: [0, -9806.65, 0],
            stepMs: 1,
            substeps: 2,
            ground: { enabled: true, yMm: 0, friction: [0.9, 0.005, 0.0002], restitution: 0 },
          },
          dependencies: Object.fromEntries(
            ['demo:balance-chassis', 'demo:lipo-3s', 'demo:stm32f103', 'demo:mpu6050'].map(
              (device) => {
                const item = assets.find(({ lock }) => lock.id === device);
                if (item === undefined) throw new Error(`器件库缺少 ${device}`);
                return [device, { version: item.lock.version, integrity: item.lock.integrity }];
              },
            ),
          ),
          instances: [
            {
              id: balanceChassis,
              device: 'demo:balance-chassis',
              pose: { positionMm: [0, 34, 0], orientation: identity },
            },
            { id: lipo3s, device: 'demo:lipo-3s' },
            { id: f103, device: 'demo:stm32f103' },
            { id: mpu6050, device: 'demo:mpu6050' },
          ],
          mounts: [
            {
              child: lipo3s,
              parent: { instance: balanceChassis, body: 'frame' },
              localPose: { positionMm: [0, 16.5, -4], orientation: identity },
            },
            {
              child: f103,
              parent: { instance: balanceChassis, body: 'frame' },
              localPose: { positionMm: [-16, 65.5, 0], orientation: identity },
            },
            {
              child: mpu6050,
              parent: { instance: balanceChassis, body: 'frame' },
              localPose: { positionMm: [28, 65.5, 0], orientation: identity },
            },
          ],
          connections: [
            {
              id: robotUuid(1),
              from: { instance: lipo3s, connector: 'power-header', contact: 'VBAT' },
              to: { instance: balanceChassis, connector: 'driver-header', contact: 'VBAT' },
              color: '#e63946',
            },
            {
              id: robotUuid(2),
              from: { instance: lipo3s, connector: 'power-header', contact: 'GND' },
              to: { instance: balanceChassis, connector: 'driver-header', contact: 'GND-BAT' },
              color: '#2b303a',
            },
            {
              id: robotUuid(3),
              from: { instance: balanceChassis, connector: 'driver-header', contact: 'V5V' },
              to: { instance: f103, connector: 'H3', contact: '5V' },
              color: '#f97316',
            },
            {
              id: robotUuid(4),
              from: { instance: balanceChassis, connector: 'driver-header', contact: 'GND-5V' },
              to: { instance: f103, connector: 'H3', contact: 'H3-GND' },
              color: '#2b303a',
            },
            {
              id: robotUuid(5),
              from: { instance: f103, connector: 'H3', contact: 'H3-3V3' },
              to: { instance: mpu6050, connector: 'header', contact: 'VCC' },
              color: '#f59e0b',
            },
            {
              id: robotUuid(6),
              from: { instance: f103, connector: 'H1', contact: 'SWD-GND' },
              to: { instance: mpu6050, connector: 'header', contact: 'GND' },
              color: '#2b303a',
            },
            {
              id: robotUuid(7),
              from: { instance: mpu6050, connector: 'header', contact: 'SCL' },
              to: { instance: f103, connector: 'H3', contact: 'PB6' },
              color: '#06b6d4',
            },
            {
              id: robotUuid(8),
              from: { instance: mpu6050, connector: 'header', contact: 'SDA' },
              to: { instance: f103, connector: 'H3', contact: 'PB7' },
              color: '#3b82f6',
            },
            {
              id: robotUuid(9),
              from: { instance: balanceChassis, connector: 'driver-header', contact: 'ENC_L_A' },
              to: { instance: f103, connector: 'H2', contact: 'PA0' },
              color: '#10b981',
            },
            {
              id: robotUuid(10),
              from: { instance: balanceChassis, connector: 'driver-header', contact: 'ENC_L_B' },
              to: { instance: f103, connector: 'H2', contact: 'PA1' },
              color: '#14b8a6',
            },
            {
              id: robotUuid(11),
              from: { instance: balanceChassis, connector: 'driver-header', contact: 'ENC_R_A' },
              to: { instance: f103, connector: 'H2', contact: 'PA2' },
              color: '#84cc16',
            },
            {
              id: robotUuid(12),
              from: { instance: balanceChassis, connector: 'driver-header', contact: 'ENC_R_B' },
              to: { instance: f103, connector: 'H2', contact: 'PA3' },
              color: '#22c55e',
            },
            {
              id: robotUuid(13),
              from: { instance: f103, connector: 'H2', contact: 'PA6' },
              to: { instance: balanceChassis, connector: 'driver-header', contact: 'M_L' },
              color: '#a855f7',
            },
            {
              id: robotUuid(14),
              from: { instance: f103, connector: 'H2', contact: 'PA7' },
              to: { instance: balanceChassis, connector: 'driver-header', contact: 'M_R' },
              color: '#ec4899',
            },
          ],
        }
      : balanceChassisDemo
        ? {
            version: 2,
            dependencies: Object.fromEntries(
              ['demo:balance-chassis', 'demo:stm32f103'].map((device) => {
                const item = assets.find(({ lock }) => lock.id === device);
                if (item === undefined) throw new Error(`器件库缺少 ${device}`);
                return [device, { version: item.lock.version, integrity: item.lock.integrity }];
              }),
            ),
            instances: [
              {
                id: balanceChassis,
                device: 'demo:balance-chassis',
                pose: { positionMm: [0, 34, 0], orientation: identity },
              },
              {
                id: f103,
                device: 'demo:stm32f103',
              },
            ],
            mounts: [
              {
                child: f103,
                parent: { instance: balanceChassis, body: 'frame' },
                localPose: { positionMm: [-16, 65.5, 0], orientation: identity },
              },
            ],
            connections: [
              {
                id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
                from: { instance: balanceChassis, connector: 'driver-header', contact: 'V5V' },
                to: { instance: f103, connector: 'H3', contact: '5V' },
                color: '#e63946',
              },
              {
                id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
                from: { instance: balanceChassis, connector: 'driver-header', contact: 'GND-5V' },
                to: { instance: f103, connector: 'H3', contact: 'H3-GND' },
                color: '#2b303a',
              },
            ],
          }
        : stm32F103Demo
          ? {
              version: 2,
              dependencies: Object.fromEntries(
                ['demo:stm32f103', 'demo:probe'].map((device) => {
                  const item = assets.find(({ lock }) => lock.id === device);
                  if (item === undefined) throw new Error(`器件库缺少 ${device}`);
                  return [device, { version: item.lock.version, integrity: item.lock.integrity }];
                }),
              ),
              instances: [
                {
                  id: f103,
                  device: 'demo:stm32f103',
                  pose: { positionMm: [0, 0, 0], orientation: identity },
                },
                {
                  id: probe,
                  device: 'demo:probe',
                  pose: { positionMm: [42, 0, 10], orientation: identity },
                },
              ],
              mounts: [],
              connections: [
                {
                  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                  from: { instance: f103, connector: 'H2', contact: 'H2-GND-1' },
                  to: { instance: probe, contact: 'ground-pad' },
                  color: '#3a86ff',
                },
              ],
            }
          : debugDemo
            ? {
                ...initial,
                instances: [
                  ...initial.instances,
                  {
                    id: arm,
                    device: 'demo:arm',
                    pose: { positionMm: [95, 0, 20], orientation: identity },
                  },
                  { id: probe, device: 'demo:range-probe' },
                ],
                mounts: [
                  ...initial.mounts,
                  {
                    child: probe,
                    parent: { instance: arm, body: 'wrist' },
                    localPose: {
                      positionMm: [0, 5, 0],
                      orientation: [0, Math.SQRT1_2, 0, Math.SQRT1_2],
                    },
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
  else if (stm32F103Demo)
    element('scene-title', HTMLElement).textContent = 'stm32f103-demo.scene3d';
  else if (balanceChassisDemo)
    element('scene-title', HTMLElement).textContent = 'balance-chassis-demo.scene3d';
  else if (balanceRobotDemo)
    element('scene-title', HTMLElement).textContent = 'balance-robot-demo.scene3d';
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

  let activePush: ((dir: 1 | -1) => void) | undefined;
  const assetStore = new Map<
    string,
    { readonly kind?: string; readonly name: string; bytes: Uint8Array }
  >();
  const demoAssets = {
    async select(request?: { readonly kind?: string }) {
      for (const [id, entry] of assetStore) {
        if (
          request?.kind === undefined ||
          entry.kind === undefined ||
          entry.kind === request.kind
        ) {
          return { id, name: entry.name };
        }
      }
      return undefined;
    },
    async read(assetId: string) {
      const entry = assetStore.get(assetId);
      if (entry === undefined) throw new Error(`演示资产库找不到 ${assetId}`);
      return entry.bytes.slice();
    },
    async upload(request: {
      readonly kind?: string;
      readonly name: string;
      readonly bytes: Uint8Array;
      readonly replace: string | undefined;
    }) {
      const id = request.replace ?? crypto.randomUUID();
      assetStore.set(id, {
        ...(request.kind === undefined ? {} : { kind: request.kind }),
        name: request.name,
        bytes: request.bytes.slice(),
      });
      return { id, name: request.name };
    },
  };

  const audioContext = typeof AudioContext === 'undefined' ? undefined : new AudioContext();
  const workbench = await createScene3DWorkbench(host, {
    document: opened.document,
    registry,
    loadModule,
    templates,
    assets: demoAssets,
    ...(audioContext === undefined ? {} : { audio: { context: audioContext } }),
    viewBaseUrlTemplate: `${location.protocol}//\${id}.localhost${location.port ? `:${location.port}` : ''}${base}environment/`,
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
                const image = document.createElement('span');
                image.className = 'demo-scene-catalog-icon';
                image.setAttribute('aria-hidden', 'true');
                const fallback = document.createElement('span');
                fallback.className = 'codicon codicon-circuit-board';
                image.append(fallback);
                if (item.icon !== undefined && Object.hasOwn(item.files, item.icon)) {
                  const cover = document.createElement('img');
                  cover.alt = '';
                  cover.loading = 'lazy';
                  cover.src = `${base}${item.directory}/${item.icon.split('/').map(encodeURIComponent).join('/')}`;
                  cover.addEventListener(
                    'load',
                    () => {
                      fallback.hidden = true;
                    },
                    { once: true },
                  );
                  cover.addEventListener('error', () => cover.remove(), { once: true });
                  image.append(cover);
                }
                button.append(image, item.label);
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
        {
          id: 'demo.pushForward',
          title: '前推',
          icon: 'arrow-right',
          group: 'run',
          when: "workbench.mode == 'run'",
          execute: () => activePush?.(1),
        },
        {
          id: 'demo.pushBackward',
          title: '后推',
          icon: 'arrow-left',
          group: 'run',
          when: "workbench.mode == 'run'",
          execute: () => activePush?.(-1),
        },
      ],
    },
    async startRun(scene, placements) {
      errorOutput.hidden = true;
      errorOutput.textContent = '';
      if (scene.physics !== undefined) {
        const worker = new Worker(new URL('./scene-3d-worker.ts', import.meta.url), {
          type: 'module',
        });
        const channel = new MessageChannel();
        worker.postMessage({ port: channel.port2 }, [channel.port2]);

        const wasmUrl = new URL(`${base}mujoco.wasm`, window.location.href).href;
        let client: Awaited<ReturnType<typeof createScene3DCosimWorkerClient>>;
        try {
          client = await createScene3DCosimWorkerClient(channel.port1, {
            document: scene,
            placements,
            registry,
            wasmUrl,
            poseThrottleMs: 8,
            resolveResource: async (request) => {
              if (request.reference.mode !== 'asset') {
                throw new Error(`Unsupported resource mode: ${request.reference.mode}`);
              }
              return demoAssets.read(request.reference.assetId);
            },
          });
        } catch (cause) {
          channel.port1.close();
          worker.terminate();
          throw cause;
        }

        const onWorkerError = (event: ErrorEvent) => {
          errorOutput.textContent = event.message || 'MuJoCo Worker 运行异常';
          errorOutput.hidden = false;
        };
        worker.addEventListener('error', onWorkerError);
        const faultSub = client.onDidFault((fault) => {
          errorOutput.textContent = fault.message;
          errorOutput.hidden = false;
        });

        activePush = (dir) => {
          for (const inst of scene.instances.filter(
            ({ device }) => device === 'demo:balance-chassis',
          )) {
            client.applyExternalWrench({
              instanceId: inst.id,
              bodyId: 'frame',
              forceN: [0, 0, dir * 1.2],
              torqueNm: [dir * 0.07, 0, 0],
              durationMs: 70,
            });
          }
        };

        try {
          await client.resume();
        } catch (cause) {
          faultSub.dispose();
          worker.removeEventListener('error', onWorkerError);
          activePush = undefined;
          await client.dispose();
          channel.port1.close();
          worker.terminate();
          throw cause;
        }

        return {
          getModel: (id) => client.getModel(id),
          bodyOrder: client.bodyOrder,
          onDidPoseFrame: client.onDidPoseFrame,
          onDidElectricalSnapshot: client.onDidElectricalSnapshot,
          onDidSensorDebugSnapshot: client.onDidSensorDebugSnapshot,
          applyExternalWrench: (wrench) => client.applyExternalWrench(wrench),
          setDebugTelemetry: (enabled) => client.setDebugTelemetry(enabled),
          setElectricalProbe: (enabled) => client.setElectricalProbe(enabled),
          setSensorDebug: (request) => client.setSensorDebug(request),
          pause: () => client.pause(),
          resume: () => client.resume(),
          step: (steps) => client.step(steps),
          setTimeScale: (scale) => client.setTimeScale(scale),
          async reset() {
            await client.reset();
            await client.resume();
          },
          async dispose() {
            activePush = undefined;
            faultSub.dispose();
            worker.removeEventListener('error', onWorkerError);
            errorOutput.hidden = true;
            errorOutput.textContent = '';
            try {
              await client.dispose();
            } finally {
              channel.port1.close();
              worker.terminate();
            }
          },
        };
      }

      const assembled = assembleScene3DElectrical(scene, placements);
      if (!assembled.ok) {
        throw new Error(
          assembled.diagnostics.map(({ pointer, message }) => `${pointer}: ${message}`).join('\n'),
        );
      }
      const runtime = await createHeadlessRuntime({
        document: assembled.document,
        registry,
        loadModule: async (files, path) => loadModule(await files.read(path)),
        step: toTimePs(1, 'ms'),
      });
      const LEDs = scene.instances
        .filter(({ device }) => device === 'demo:stm32' || device === 'demo:stm32f103')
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
