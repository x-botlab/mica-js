import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { timePs } from '@mica-js/core';
import type { Scene3DDocument } from '@mica-js/document/scene-3d';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { buildDevice } from '../build/unified-build.js';
import { createDirectoryRegistry, readDirectoryPackage } from '../fused/node.js';
import { createHeadlessRuntime } from '../fused/runtime.js';
import { createView3DSession } from './index.js';
import type { View3DModule, View3DRenderScene } from './index.js';

const ramp = '11111111-1111-4111-8111-111111111111';
const board = '22222222-2222-4222-8222-222222222222';
let scratch: string | undefined;
let registry: ReturnType<typeof createDirectoryRegistry>;
let document: Scene3DDocument;

beforeAll(async () => {
  const root = await mkdtemp(join(tmpdir(), 'mica-view3d-'));
  scratch = root;
  const directories: Record<string, string> = {};
  const dependencies: Record<string, Scene3DDocument['dependencies'][string]> = {};
  for (const name of ['ramp', 'stm32']) {
    const source = join(root, name);
    await cp(
      fileURLToPath(new URL(`../../../../docs/examples/view3d/${name}`, import.meta.url)),
      source,
      { recursive: true },
    );
    const { outDir } = await buildDevice({
      root: source,
      manifest: 'package.json',
      outDir: join(source, 'dist'),
      model: 'src/model.ddl',
    });
    const {
      lock: { id, version, integrity },
    } = await readDirectoryPackage(outDir);
    directories[id] = outDir;
    dependencies[id] = { version, integrity };
  }
  registry = createDirectoryRegistry(directories);
  document = {
    version: 2,
    dependencies,
    instances: [
      { id: board, device: 'demo:stm32' },
      { id: ramp, device: 'demo:ramp', pose: { positionMm: [1, 2, 3], orientation: [0, 0, 0, 1] } },
    ],
    mounts: [
      {
        child: board,
        parent: { instance: ramp, body: 'top' },
        localPose: { positionMm: [6, 0, 3], orientation: [0, 0, 0, 1] },
      },
    ],
    connections: [
      {
        id: '33333333-3333-4333-8333-333333333333',
        from: { instance: board, contact: 'ground-pad' },
        to: { instance: ramp, contact: 'mount-ground' },
        color: '#404040',
      },
    ],
  };
});

afterAll(async () => {
  if (scratch !== undefined) await rm(scratch, { recursive: true, force: true });
});

function load(source: Uint8Array): Promise<View3DModule> {
  const url = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
  return import(/* @vite-ignore */ url);
}

function createTestRenderer() {
  const emissive = vi.fn();
  const updateTexture = vi.fn();
  return {
    emissive,
    addMesh: vi.fn<View3DRenderScene['addMesh']>(() => ({
      setEmissive: emissive,
      updateTexture,
    })),
    loadGlb: vi.fn<View3DRenderScene['loadGlb']>(async (_id, _glb, bytes) => {
      const glb = Buffer.from(bytes);
      expect(glb.toString('ascii', 0, 4)).toBe('glTF');
      expect(glb.readUInt32LE(8)).toBe(bytes.length);
      const json = JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12)));
      expect(json.nodes).toContainEqual(expect.objectContaining({ name: 'LED1' }));
      return { setEmissive: emissive, updateTexture };
    }),
    place: vi.fn<View3DRenderScene['place']>(),
    dispose: vi.fn(),
  } satisfies View3DRenderScene & { emissive: typeof emissive };
}

function createIncrementalRenderer() {
  const base = createTestRenderer();
  return {
    ...base,
    updatePlacement: vi.fn<NonNullable<View3DRenderScene['updatePlacement']>>(),
    removeInstance: vi.fn<NonNullable<View3DRenderScene['removeInstance']>>(),
  };
}

function harness() {
  const scenes: ReturnType<typeof createTestRenderer>[] = [];
  function createRenderScene() {
    const scene = createTestRenderer();
    scenes.push(scene);
    return scene;
  }
  return { options: { document, registry, createRenderScene, loadModule: load }, scenes };
}

function incrementalHarness() {
  const scenes: ReturnType<typeof createIncrementalRenderer>[] = [];
  function createRenderScene() {
    const scene = createIncrementalRenderer();
    scenes.push(scene);
    return scene;
  }
  return { options: { document, registry, createRenderScene, loadModule: load }, scenes };
}

it('rebuilds the parameterized ramp and preserves the last good mesh, mount and wire on failure', async () => {
  const { options, scenes } = harness();
  const session = await createView3DSession(options);
  try {
    const preview = session.renderScene;
    expect(preview.place.mock.calls.map(([placement]) => placement.instanceId)).toEqual([
      ramp,
      board,
    ]);
    expect(preview.place.mock.calls[1]?.[0].mount).toEqual(document.mounts[0]);
    const changed = vi.fn();
    session.onDidChange(changed);
    await session.setProperties(ramp, { riseMm: 55 });
    const updated = session.renderScene;
    const saved = session.save();
    expect(updated.addMesh.mock.calls[0]?.[1].verticesMm[2]).toEqual([-35, 55, 0]);
    expect(preview.dispose).toHaveBeenCalledOnce();
    await expect(session.setProperties(ramp, { riseMm: 130 })).rejects.toThrow(
      'riseMm must be less than lengthMm',
    );
    expect(session.renderScene).toBe(updated);
    expect(updated.dispose).not.toHaveBeenCalled();
    expect(scenes[2]?.dispose).toHaveBeenCalledOnce();
    expect(session.save()).toBe(saved);
    expect(session.document.mounts).toEqual(document.mounts);
    expect(session.document.connections).toEqual(document.connections);
    expect(changed).toHaveBeenCalledOnce();
    await session.undo();
    expect(session.document).toEqual(document);
    expect(session.canUndo).toBe(false);
    await session.redo();
    expect(session.save()).toBe(saved);
  } finally {
    session.dispose();
  }
});

it('accepts connector-scoped and pinless pads, and reports mismatched connectors without failing', async () => {
  const { options } = harness();
  const connected = await createView3DSession({
    ...options,
    document: {
      ...document,
      connections: [
        {
          id: '44444444-4444-4444-8444-444444444444',
          from: { instance: board, connector: 'header', contact: 'ground-pad' },
          to: { instance: board, contact: 'signal-pad' },
        },
      ],
    },
  });
  connected.dispose();

  const reported: string[] = [];
  const mismatch = await createView3DSession({
    ...options,
    document: {
      ...document,
      connections: [
        {
          id: '55555555-5555-4555-8555-555555555555',
          from: { instance: board, connector: 'socket', contact: 'ground-pad' },
          to: { instance: ramp, contact: 'mount-ground' },
        },
      ],
    },
    onDiagnostic: (error) => reported.push(error.message),
  });
  try {
    expect(reported).toEqual([expect.stringContaining('does not belong to connector socket')]);
    expect(mismatch.document.connections).toHaveLength(1);
  } finally {
    mismatch.dispose();
  }
});

it('keeps wires whose contacts disappear and reports them instead of rejecting the scene', async () => {
  const { options } = harness();
  const reported: string[] = [];
  const session = await createView3DSession({
    ...options,
    document: {
      ...document,
      connections: [
        {
          id: '66666666-6666-4666-8666-666666666666',
          from: { instance: board, contact: 'removed-pad' },
          to: { instance: ramp, contact: 'mount-ground' },
        },
      ],
    },
    onDiagnostic: (error) => reported.push(error.message),
  });
  try {
    expect(reported).toEqual([expect.stringContaining('has no contact removed-pad')]);
    expect(session.document.connections).toHaveLength(1);
  } finally {
    session.dispose();
  }
});

it('initializes parent before child and disconnects the GLB LED on exit and disposal', async () => {
  const { options } = harness();
  const initialized: string[] = [];
  const session = await createView3DSession({
    ...options,
    async loadModule(source) {
      const module = await load(source);
      return {
        async create(ctx) {
          const view = await module.create(ctx);
          return {
            initialize(input) {
              initialized.push(view.initialize === undefined ? ramp : board);
              return view.initialize?.(input);
            },
          };
        },
      } satisfies View3DModule;
    },
  });
  const runtime = await createHeadlessRuntime({
    document: {
      version: 2,
      dependencies: { 'demo:stm32': document.dependencies['demo:stm32']! },
      instances: [
        {
          id: board,
          device: 'demo:stm32',
          designator: 'U1',
          placement: { x: 0, y: 0, rotation: 0 },
        },
      ],
      nodes: [],
      wires: [],
      labels: [],
      references: [],
    },
    registry,
    loadModule: async (files, path) => load(await files.read(path)),
    step: timePs(1),
  });
  try {
    expect(initialized).toEqual([]);
    const model = runtime.getModel(board);
    await model.methods['setLedState']!(1);
    const getModel = (id: string) => (id === board ? model : undefined);
    await session.enterRun(getModel);
    expect(initialized).toEqual([ramp, board]);
    const first = session.renderScene.emissive;
    expect(first).toHaveBeenLastCalledWith(1, 'LED1');
    first.mockClear();
    await model.methods['setLedState']!(0);
    expect(first).toHaveBeenCalledExactlyOnceWith(0, 'LED1');
    await session.exitRun();
    await session.enterRun(getModel);
    const second = session.renderScene.emissive;
    second.mockClear();
    await model.methods['setLedState']!(1);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledExactlyOnceWith(1, 'LED1');
    session.dispose();
    await model.methods['setLedState']!(0);
    expect(second).toHaveBeenCalledTimes(1);
  } finally {
    session.dispose();
    await runtime.dispose();
  }
});

it('keeps a wired contact when a property rebuild removes it and reports the dangling end', async () => {
  const { options, scenes } = harness();
  const reported: string[] = [];
  const session = await createView3DSession({
    ...options,
    onDiagnostic: (error) => reported.push(error.message),
    async loadModule(source) {
      const module = await load(source);
      return {
        create(ctx) {
          return module.create(ctx.props['riseMm'] === 40 ? { ...ctx, addContact() {} } : ctx);
        },
      } satisfies View3DModule;
    },
  });
  try {
    const preview = session.renderScene;
    await session.setProperties(ramp, { riseMm: 40 });
    expect(reported).toEqual([expect.stringContaining('/connections/0/to/contact')]);
    expect(session.renderScene).not.toBe(preview);
    expect(session.renderScene).toBe(scenes[1]);
    expect(preview.dispose).toHaveBeenCalledOnce();
    expect(session.document.connections).toEqual(document.connections);
  } finally {
    session.dispose();
  }
});

it('updates pose, mount, wire, and name edits incrementally without recreating views', async () => {
  const { options, scenes } = incrementalHarness();
  const session = await createView3DSession(options);
  try {
    const renderer = session.renderScene;
    expect(scenes).toHaveLength(1);
    renderer.addMesh.mockClear();
    renderer.loadGlb.mockClear();
    renderer.place.mockClear();
    renderer.updatePlacement.mockClear();
    renderer.removeInstance.mockClear();

    const movedDoc: Scene3DDocument = {
      ...session.document,
      instances: session.document.instances.map((inst) =>
        inst.id === ramp
          ? { ...inst, pose: { positionMm: [10, 20, 30], orientation: [0, 0, 0, 1] } }
          : inst,
      ),
    };
    await session.replaceDocument(movedDoc);
    expect(session.renderScene).toBe(renderer);
    expect(scenes).toHaveLength(1);
    expect(renderer.addMesh).not.toHaveBeenCalled();
    expect(renderer.loadGlb).not.toHaveBeenCalled();
    expect(renderer.place).not.toHaveBeenCalled();
    expect(renderer.removeInstance).not.toHaveBeenCalled();
    expect(renderer.updatePlacement).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        instanceId: ramp,
        pose: { positionMm: [10, 20, 30], orientation: [0, 0, 0, 1] },
      }),
    );

    renderer.updatePlacement.mockClear();
    await session.replaceDocument({
      ...session.document,
      instances: session.document.instances.map((inst) =>
        inst.id === board ? { ...inst, name: 'Main MCU' } : inst,
      ),
      connections: session.document.connections.map((conn) => ({ ...conn, color: '#ef4444' })),
    });
    expect(session.renderScene).toBe(renderer);
    expect(renderer.updatePlacement).not.toHaveBeenCalled();

    await session.replaceDocument({
      ...session.document,
      mounts: session.document.mounts.map((mount) =>
        mount.child === board
          ? { ...mount, localPose: { positionMm: [8, 2, 4], orientation: [0, 0, 0, 1] } }
          : mount,
      ),
    });
    expect(renderer.updatePlacement).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        instanceId: board,
        mount: expect.objectContaining({
          localPose: { positionMm: [8, 2, 4], orientation: [0, 0, 0, 1] },
        }),
      }),
    );

    renderer.updatePlacement.mockClear();
    await session.undo();
    expect(session.renderScene).toBe(renderer);
    expect(renderer.updatePlacement).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        instanceId: board,
        mount: document.mounts[0],
      }),
    );
  } finally {
    session.dispose();
  }
});

it('rebuilds only dirty instances on property edit, preserves mounted children, and rolls back on failure', async () => {
  const { options, scenes } = incrementalHarness();
  const session = await createView3DSession(options);
  try {
    const renderer = session.renderScene;
    renderer.addMesh.mockClear();
    renderer.loadGlb.mockClear();
    renderer.place.mockClear();
    renderer.updatePlacement.mockClear();
    renderer.removeInstance.mockClear();

    await session.setProperties(ramp, { riseMm: 55 });
    expect(session.renderScene).toBe(renderer);
    expect(scenes).toHaveLength(1);
    expect(renderer.removeInstance).toHaveBeenCalledExactlyOnceWith(ramp);
    expect(renderer.addMesh).toHaveBeenCalledTimes(1);
    expect(renderer.addMesh.mock.calls[0]?.[0]).toBe(ramp);
    expect(renderer.addMesh.mock.calls[0]?.[1].verticesMm[2]).toEqual([-35, 55, 0]);
    expect(renderer.loadGlb).not.toHaveBeenCalled();
    expect(renderer.place).toHaveBeenCalledTimes(1);
    expect(renderer.place.mock.calls[0]?.[0].instanceId).toBe(ramp);
    expect(renderer.updatePlacement).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        instanceId: board,
        mount: document.mounts[0],
      }),
    );

    const saved = session.save();
    await expect(session.setProperties(ramp, { riseMm: 130 })).rejects.toThrow(
      'riseMm must be less than lengthMm',
    );
    expect(session.save()).toBe(saved);
    expect(session.document.mounts).toEqual(document.mounts);
    expect(session.document.connections).toEqual(document.connections);

    await session.setProperties(ramp, { riseMm: 45 });
    expect(session.placements.get(ramp)?.bodies.length).toBeGreaterThan(0);
    expect(session.placements.get(board)?.mount).toEqual(document.mounts[0]);
  } finally {
    session.dispose();
  }
});

it('provides unavailable audio fallback by default and manages openAudio lifecycle across run/restart/exit/failure', async () => {
  const { options } = incrementalHarness();
  const opened: Array<{
    readonly instanceId: string;
    readonly gen: number;
    disposed: boolean;
  }> = [];
  let gen = 0;

  const sessionNoAudio = await createView3DSession({
    ...options,
    loadModule: async (source) => {
      const mod = (await import(
        `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
      )) as View3DModule;
      return {
        async create(ctx) {
          const base = await mod.create(ctx);
          return {
            ...base,
            async initialize(initCtx) {
              expect(initCtx.audio.state).toBe('unavailable');
              const voice = initCtx.audio.tone({ frequency: 440 });
              expect(await voice.ended).toEqual({ reason: 'unavailable' });
              const stream = initCtx.audio.createStream({ sampleRate: 16000 });
              expect(await stream.write(new Float32Array(16))).toBe(false);
              expect(stream.end()).toBeUndefined();
              expect(await stream.ended).toEqual({ reason: 'unavailable' });
            },
          };
        },
      } satisfies View3DModule;
    },
  });
  try {
    await sessionNoAudio.enterRun(() => undefined);
    await sessionNoAudio.exitRun();
  } finally {
    sessionNoAudio.dispose();
  }

  let failInit = false;
  const session = await createView3DSession({
    ...options,
    loadModule: async (source) => {
      const mod = (await import(
        `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
      )) as View3DModule;
      return {
        async create(ctx) {
          const base = await mod.create(ctx);
          return {
            ...base,
            async initialize(initCtx) {
              if (failInit) throw new Error('boom during init');
              expect(initCtx.audio.state).toBe('running');
            },
          };
        },
      } satisfies View3DModule;
    },
    openAudio: (instanceId) => {
      const entry = { instanceId, gen: ++gen, disposed: false };
      opened.push(entry);
      return {
        audio: {
          state: 'running',
          onDidChangeState: () => ({ dispose() {} }),
          tone: () => ({
            id: `v-${entry.gen}`,
            ended: new Promise(() => {}),
            set() {},
            stop() {},
          }),
          createStream: () => {
            throw new Error('unused');
          },
        },
        dispose() {
          entry.disposed = true;
        },
      };
    },
  });
  try {
    await session.enterRun((instanceId) =>
      instanceId === board
        ? {
            events: { onDidLed: () => ({ dispose() {} }) },
            methods: { getLedState: async () => 0 },
          }
        : undefined,
    );
    expect(opened).toHaveLength(2);
    expect(opened.every((e) => !e.disposed)).toBe(true);

    await session.restartRun(() => undefined);
    expect(opened).toHaveLength(4);
    expect(opened[0]!.disposed).toBe(true);
    expect(opened[1]!.disposed).toBe(true);
    expect(opened[2]!.disposed).toBe(false);
    expect(opened[3]!.disposed).toBe(false);

    await session.exitRun();
    expect(opened.every((e) => e.disposed)).toBe(true);

    failInit = true;
    await expect(session.enterRun(() => undefined)).rejects.toThrow('boom during init');
    expect(opened).toHaveLength(5);
    expect(opened[4]!.disposed).toBe(true);
  } finally {
    session.dispose();
  }
});

it('updates editor state via setEditorState in edit and run modes without adding undo history', async () => {
  const { options } = incrementalHarness();
  const session = await createView3DSession(options);
  try {
    let changes = 0;
    const sub = session.onDidChange(() => {
      changes += 1;
    });
    const editEditor = {
      camera: {
        mode: 'perspective' as const,
        targetMm: [0, 0, 0] as const,
        positionMm: [120, 90, 120] as const,
      },
      debugLayers: { contacts: false },
    };
    session.setEditorState(editEditor);
    expect(session.document.editor).toEqual(editEditor);
    expect(session.canUndo).toBe(false);
    expect(changes).toBe(1);

    await session.enterRun((instanceId) =>
      instanceId === board
        ? {
            events: { onDidLed: () => ({ dispose() {} }) },
            methods: { getLedState: async () => 0 },
          }
        : undefined,
    );
    const runEditor = {
      ...editEditor,
      screens: [
        {
          instance: board,
          screen: 'oled',
          location: 'floating' as const,
          floatingBounds: { x: 20, y: 30, width: 240, height: 150 },
        },
      ],
    };
    session.setEditorState(runEditor);
    expect(session.document.editor).toEqual(runEditor);
    expect(JSON.parse(session.save()).editor).toEqual(runEditor);

    await session.exitRun();
    expect(session.document.editor).toEqual(runEditor);
    sub.dispose();
  } finally {
    session.dispose();
  }
});
