import { timePs, type TimePs } from '@mica-js/core';
import { Emitter } from '@mica-js/core/lifecycle';
import { createRpc, defineRpcService } from '@mica-js/core/rpc';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DeviceLock,
  DeviceRegistry,
  PackageFiles,
  UnifiedDeviceManifest,
} from '@mica-js/document/fused';
import {
  openScene3D,
  type Scene3DDocument,
  type Scene3DEditorState,
  type Scene3DPath,
  type Scene3DPhysicsConfig,
  type Scene3DPose,
} from '@mica-js/document/scene-3d';
import type { DebugTargetDescriptor, IWorkbenchDebugService } from '@mica-js/sdk/fused';
import type { View3DAudioState, View3DModule } from '@mica-js/sdk/view3d';

const renderedNodes = vi.hoisted(() => ({
  unmountCount: 0,
  renderCount: 0,
  lastControls: undefined as
    | {
        assertCanAddDevice?: (lock: DeviceLock) => Promise<void>;
        canPersistEditor?: () => boolean;
        openContainer?: (id: string | undefined) => void;
        toggleFollow?: () => void;
      }
    | undefined,
  lastSession: undefined as
    | {
        readonly document: Scene3DDocument;
        setEditorState(editor: Scene3DEditorState | undefined): void;
        readonly renderScene: {
          screens(id?: string): readonly {
            readonly hasFrame: boolean;
            readonly rgba: Uint8ClampedArray;
          }[];
          screen(
            id: string,
            screenId: string,
          ):
            | {
                readonly hasFrame: boolean;
                readonly rgba: Uint8ClampedArray;
              }
            | undefined;
        };
      }
    | undefined,
}));

vi.mock('react-dom/client', () => ({
  createRoot: () => ({
    render(element?: {
      readonly props?: {
        readonly controls?: { assertCanAddDevice?: (lock: DeviceLock) => Promise<void> };
        readonly session?: typeof renderedNodes.lastSession;
      };
    }) {
      renderedNodes.renderCount += 1;
      renderedNodes.lastControls = element?.props?.controls;
      renderedNodes.lastSession = element?.props?.session;
    },
    unmount() {
      renderedNodes.unmountCount += 1;
    },
  }),
}));

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RenderScene } from './render-scene';
import { Scene3DToolbar } from './toolbar';
import { Scene3DBottomBars } from './viewport-overlays';
import { ContributionRegistry } from '../workbench/contributions/registry';
import { createScene3DWorkbench } from './workbench';
import type { BackendFault, Scene3DBackend, Scene3DBackendRunInput, Scene3DRun } from './types';

const IDENTITY: Scene3DPose = { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] };
const CHASSIS_ID = '11111111-1111-4111-8111-111111111111';
const BOARD_ID = '22222222-2222-4222-8222-222222222222';
const WIRE_ID_PATTERN = /^[0-9a-f-]{36}$/i;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0'));
  return `sha256:${hex.join('')}`;
}

async function makeView3DPackage(
  id: string,
  options: {
    readonly properties?: UnifiedDeviceManifest['properties'];
    readonly contactPrefix?: string;
    readonly withDeckBody?: boolean;
  } = {},
) {
  const [publisher, name] = id.split(':') as [string, string];
  const manifest: UnifiedDeviceManifest = {
    publisher,
    name,
    version: '1.0.0',
    engines: { mica: '^1.0.0' },
    displayName: name,
    properties: options.properties ?? {},
    pins: {},
    entries: { view3d: 'view3d.js' },
  };
  const bodyBlock = options.withDeckBody
    ? `ctx.addBody({ id: 'deck', kind: 'fixed', pose: { positionMm: [0, 10, 0], orientation: [0, 0, 0, 1] } });`
    : '';
  const contacts = [
    `ctx.addContact({ id: '${options.contactPrefix ?? name}-a', positionMm: [0, 0, 0] });`,
    `ctx.addContact({ id: '${options.contactPrefix ?? name}-b', positionMm: [10, 0, 0] });`,
  ].join('\n');
  const viewSource = `
    export function create(ctx) {
      ${bodyBlock}
      ${contacts}
      return {
        initialize(initCtx) {
          globalThis.__micaLastInitAudio?.push({ instance: '${name}', state: initCtx.audio.state });
        },
        dispose() {},
      };
    }
  `;
  const files: Record<string, Uint8Array> = {
    'package.json': new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
    'view3d.js': new TextEncoder().encode(viewSource),
  };
  const table: Record<string, { size: number; integrity: string }> = {};
  for (const [path, bytes] of Object.entries(files)) {
    table[path] = { size: bytes.length, integrity: await sha256(new TextDecoder().decode(bytes)) };
  }
  const integrity = await sha256(canonicalJson({ id, version: manifest.version, files: table }));
  return { lock: { id, version: manifest.version, integrity } satisfies DeviceLock, files };
}

function createHostElement() {
  const docListeners = new Map<string, Set<(e: unknown) => void>>();
  return {
    docListeners,
    host: {
      append() {},
      ownerDocument: {
        createElement() {
          return { className: '', style: {}, append() {}, remove() {} };
        },
        addEventListener(
          type: string,
          listener: (e: unknown) => void,
          opts?: { signal?: AbortSignal },
        ) {
          let set = docListeners.get(type);
          if (set === undefined) docListeners.set(type, (set = new Set()));
          set.add(listener);
          opts?.signal?.addEventListener('abort', () => set?.delete(listener));
        },
      },
    } as unknown as HTMLElement,
  };
}

class FakeAudioContext {
  readonly sampleRate = 48000;
  readonly destination = { connect() {} };
  state = 'suspended';
  readonly audioWorklet = { addModule: async () => {} };
  readonly resume = vi.fn(async () => {
    this.state = 'running';
  });
  addEventListener() {}
  removeEventListener() {}
}

const audioControlService = defineRpcService<{
  openSession(init: { readonly session: string }): void;
  closeSession(session: string): void;
  setSessionVolume(session: string, volume: number): void;
  setMuted(muted: boolean): void;
  suspend(): void;
  resume(): void;
  attachGuestPort(runtimeId: string, port: MessagePort): void;
  detachGuestPort(runtimeId: string): void;
  onDidDiagnostic: (listener: (diagnostic: unknown) => void) => () => void;
}>('audio-control');

function createFakeAudioWorklet() {
  const channel = new MessageChannel();
  const rpc = createRpc(channel.port1);
  const diag = new Emitter<unknown>();
  const openSessions = new Set<string>();
  let guestPort: MessagePort | undefined;
  rpc.register(audioControlService, {
    openSession(init) {
      openSessions.add(init.session);
    },
    closeSession(session) {
      openSessions.delete(session);
    },
    setSessionVolume() {},
    setMuted() {},
    suspend() {},
    resume() {},
    attachGuestPort(_runtimeId, port) {
      guestPort?.close();
      guestPort = port;
    },
    detachGuestPort() {
      guestPort?.close();
      guestPort = undefined;
    },
    onDidDiagnostic: (listener) => {
      const sub = diag.event(listener);
      return () => sub.dispose();
    },
  });
  return {
    openSessions,
    getAudioWorklet: async () =>
      ({
        port: channel.port2,
        connect() {},
        disconnect() {},
      }) as unknown as AudioWorkletNode,
    dispose() {
      guestPort?.close();
      rpc.dispose();
      channel.port1.close();
      channel.port2.close();
      diag.dispose();
    },
  };
}

async function createTestHarness(
  options: {
    readonly withRunReset?: boolean;
    readonly limits?: (
      scene: Scene3DDocument,
    ) => Pick<Scene3DRun, 'maxVirtualTimePs' | 'onDidReachTimeLimit'>;
    readonly failStartAttempts?: number;
    readonly readOnly?: boolean;
  } = {},
) {
  const withRunReset = options.withRunReset ?? false;
  let remainingStartFailures = options.failStartAttempts ?? 0;
  const pkgChassis = await makeView3DPackage('demo:chassis', { withDeckBody: true });
  const pkgBoard = await makeView3DPackage('demo:board', {
    properties: { gain: { type: 'number', title: 'Gain', default: 1 } },
  });
  const byId = new Map<string, Record<string, Uint8Array>>([
    [pkgChassis.lock.id, pkgChassis.files],
    [pkgBoard.lock.id, pkgBoard.files],
  ]);
  const registry: DeviceRegistry = {
    async open(lock): Promise<PackageFiles> {
      const files = byId.get(lock.id);
      if (files === undefined) throw new Error(`Missing ${lock.id}`);
      return {
        lock,
        files: Object.fromEntries(
          await Promise.all(
            Object.entries(files).map(async ([p, bytes]) => [
              p,
              { size: bytes.length, integrity: await sha256(new TextDecoder().decode(bytes)) },
            ]),
          ),
        ),
        read: async (path) => {
          const bytes = files[path];
          if (bytes === undefined) throw new Error(`Missing file ${path}`);
          return Uint8Array.from(bytes);
        },
      };
    },
  };

  const document: Scene3DDocument = {
    version: 2,
    dependencies: {
      'demo:chassis': {
        version: pkgChassis.lock.version,
        integrity: pkgChassis.lock.integrity,
      },
      'demo:board': {
        version: pkgBoard.lock.version,
        integrity: pkgBoard.lock.integrity,
      },
    },
    instances: [
      { id: CHASSIS_ID, device: 'demo:chassis', pose: IDENTITY },
      {
        id: BOARD_ID,
        device: 'demo:board',
        pose: { positionMm: [10, 20, 30], orientation: [0, 0, 0, 1] },
      },
    ],
    mounts: [],
    connections: [],
  };

  const initAudios: Array<{ readonly instance: string; readonly state: View3DAudioState }> = [];
  (globalThis as { __micaLastInitAudio?: typeof initAudios }).__micaLastInitAudio = initAudios;

  const runs: Array<{
    readonly pause: ReturnType<typeof vi.fn>;
    readonly resume: ReturnType<typeof vi.fn>;
    readonly step: ReturnType<typeof vi.fn>;
    readonly setTimeScale: ReturnType<typeof vi.fn>;
    readonly reset: ReturnType<typeof vi.fn> | undefined;
    readonly dispose: ReturnType<typeof vi.fn>;
  }> = [];

  const audioCtx = new FakeAudioContext();
  const fakeWorklet = createFakeAudioWorklet();
  const { host, docListeners } = createHostElement();
  const workbench = await createScene3DWorkbench(host, {
    document,
    registry,
    ...(options.readOnly === undefined ? {} : { readOnly: options.readOnly }),
    loadModule: async (source) =>
      import(
        `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
      ) as Promise<View3DModule>,
    audio: {
      context: audioCtx as unknown as AudioContext,
      getAudioWorklet: fakeWorklet.getAudioWorklet,
    },
    startRun: async (scene): Promise<Scene3DRun> => {
      if (remainingStartFailures > 0) {
        remainingStartFailures -= 1;
        throw new Error('simulated startRun failure');
      }
      const pause = vi.fn(async () => undefined);
      const resume = vi.fn(async () => undefined);
      const step = vi.fn(async () => undefined);
      const setTimeScale = vi.fn();
      const reset = withRunReset ? vi.fn(async () => undefined) : undefined;
      const dispose = vi.fn(async () => undefined);
      runs.push({ pause, resume, step, setTimeScale, reset, dispose });
      return {
        getModel: () => undefined,
        ...options.limits?.(scene),
        pause,
        resume,
        step,
        setTimeScale,
        ...(reset === undefined ? {} : { reset }),
        dispose,
      };
    },
  });

  return { workbench, runs, initAudios, audioCtx, fakeWorklet, docListeners, document, registry };
}

describe('Scene3DWorkbench regression suite', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()!();
    }
    delete (globalThis as { __micaLastInitAudio?: unknown }).__micaLastInitAudio;
  });

  it('executes pose, mount, rename, property, physics, and paths commands with undo/redo and round-trip save', async () => {
    const { workbench, fakeWorklet } = await createTestHarness();
    cleanups.push(() => {
      workbench.dispose();
      fakeWorklet.dispose();
    });

    const movedPose: Scene3DPose = { positionMm: [40, 5, -15], orientation: [0, 0, 0, 1] };
    await workbench.executeCommand('scene3d.setPose', { id: BOARD_ID, pose: movedPose });
    expect(workbench.getDocument().instances.find((i) => i.id === BOARD_ID)?.pose).toEqual(
      movedPose,
    );
    expect(workbench.getState().canUndo).toBe(true);

    // Attach to fixed deck body and detach back to world
    await workbench.executeCommand('scene3d.attach', {
      child: BOARD_ID,
      parent: { instance: CHASSIS_ID, body: 'deck' },
      localPose: IDENTITY,
    });
    expect(workbench.getDocument().mounts).toHaveLength(1);
    await workbench.executeCommand('scene3d.detach', { child: BOARD_ID });
    expect(workbench.getDocument().mounts).toHaveLength(0);

    // Rename validation & clear
    await workbench.executeCommand('scene3d.rename', { instanceId: BOARD_ID, name: '  主控板  ' });
    expect(workbench.getDocument().instances.find((i) => i.id === BOARD_ID)?.name).toBe('主控板');
    await expect(
      workbench.executeCommand('scene3d.rename', { instanceId: CHASSIS_ID, name: '主控板' }),
    ).rejects.toThrow('已被其他器件使用');
    await workbench.executeCommand('scene3d.rename', { instanceId: BOARD_ID, name: '  ' });
    expect(workbench.getDocument().instances.find((i) => i.id === BOARD_ID)?.name).toBeUndefined();

    // Property override
    await workbench.executeCommand('scene3d.setProperty', {
      instanceId: BOARD_ID,
      key: 'gain',
      value: 4,
    });
    expect(workbench.getDocument().instances.find((i) => i.id === BOARD_ID)?.properties).toEqual({
      gain: 4,
    });

    // Physics set & clear
    const physics: Scene3DPhysicsConfig = {
      gravityMmS2: [0, -1620, 0],
      ground: { enabled: true, yMm: 0, friction: [0.8], restitution: 0.1 },
    };
    await workbench.executeCommand('scene3d.setPhysics', { physics });
    expect(workbench.getDocument().physics).toEqual(physics);

    // Unified paths set & clear
    const paths: readonly Scene3DPath[] = [
      {
        id: 'track-1',
        kind: 'tape',
        pointsMm: [
          [-100, 0, 0],
          [100, 0, 0],
        ],
        smooth: false,
        magnetic: { channel: 'ac', currentA: 2.5 },
      },
      {
        id: 'wall-1',
        kind: 'wall',
        pointsMm: [
          [-50, 0, 80],
          [50, 0, 80],
        ],
        heightMm: 100,
        thicknessMm: 12,
      },
    ];
    await workbench.executeCommand('scene3d.setPaths', { paths });
    expect(workbench.getDocument().paths).toEqual(paths);

    // Saved text re-opens cleanly via openScene3D
    const saved = workbench.save();
    const reopened = openScene3D(saved);
    expect(reopened.ok).toBe(true);
    if (reopened.ok) {
      expect(reopened.document.paths).toEqual(paths);
      expect(reopened.document.physics).toEqual(physics);
    }

    // Undo / redo clearing paths
    await workbench.executeCommand('scene3d.setPaths', { paths: [] });
    expect(workbench.getDocument().paths).toBeUndefined();
    await workbench.undo();
    expect(workbench.getDocument().paths).toEqual(paths);
    await workbench.redo();
    expect(workbench.getDocument().paths).toBeUndefined();
  });

  it('manages wires, colors, waypoints, and rejects invalid wiring edits', async () => {
    const { workbench, fakeWorklet } = await createTestHarness();
    cleanups.push(() => {
      workbench.dispose();
      fakeWorklet.dispose();
    });

    const wireId = await workbench.executeCommand('scene3d.connect', {
      from: { instance: CHASSIS_ID, contact: 'chassis-a' },
      to: { instance: BOARD_ID, contact: 'board-a' },
      color: '#ff00aa',
    });
    expect(wireId).toMatch(WIRE_ID_PATTERN);
    expect(workbench.getDocument().connections).toHaveLength(1);

    await expect(
      workbench.executeCommand('scene3d.connect', {
        from: { instance: BOARD_ID, contact: 'board-a' },
        to: { instance: CHASSIS_ID, contact: 'chassis-a' },
      }),
    ).rejects.toThrow('已经有导线');

    await expect(
      workbench.executeCommand('scene3d.connect', {
        from: { instance: CHASSIS_ID, contact: 'chassis-a' },
        to: { instance: CHASSIS_ID, contact: 'chassis-a' },
      }),
    ).rejects.toThrow('接到自身');

    await expect(
      workbench.executeCommand('scene3d.setWireColor', { id: wireId, color: 'not-hex' }),
    ).rejects.toThrow('#RRGGBB');

    await workbench.executeCommand('scene3d.setWireColor', { id: wireId });
    expect(workbench.getDocument().connections[0]?.color).toBeUndefined();

    await workbench.executeCommand('scene3d.addWaypoint', {
      id: wireId,
      positionMm: [5, 10, 15],
    });
    await workbench.executeCommand('scene3d.moveWaypoint', {
      id: wireId,
      index: 0,
      positionMm: [6, 11, 16],
    });
    expect(workbench.getDocument().connections[0]?.waypoints).toEqual([
      { positionMm: [6, 11, 16] },
    ]);

    await workbench.executeCommand('scene3d.removeWaypoint', { id: wireId, index: 0 });
    expect(workbench.getDocument().connections[0]?.waypoints).toBeUndefined();

    await workbench.executeCommand('scene3d.setWaypoints', {
      id: wireId,
      waypoints: [
        [1, 2, 3],
        [4, 5, 6],
      ],
    });
    expect(workbench.getDocument().connections[0]?.waypoints).toHaveLength(2);
    await workbench.executeCommand('scene3d.resetRoute', { id: wireId });
    expect(workbench.getDocument().connections[0]?.waypoints).toBeUndefined();

    await workbench.executeCommand('scene3d.disconnect', { id: wireId });
    expect(workbench.getDocument().connections).toHaveLength(0);
  });

  it('enforces run-mode edit guards, synchronizes audio/pause/timeScale/restart, and disposes cleanly', async () => {
    const { workbench, runs, initAudios, fakeWorklet } = await createTestHarness({
      withRunReset: true,
    });
    cleanups.push(() => {
      workbench.dispose();
      fakeWorklet.dispose();
    });

    const failures: string[] = [];
    const diagSub = workbench.onDidFailOperation((f) => failures.push(f.operation));
    const phases = new Set<string>();
    const sub = workbench.onDidChangeState(({ simulationTransition }) => {
      if (simulationTransition) phases.add(simulationTransition);
    });

    await workbench.executeCommand('simulation.start');
    expect(workbench.getState().simulationTransition).toBeUndefined();
    expect(workbench.getState().mode).toBe('run');
    expect(initAudios.length).toBeGreaterThanOrEqual(2);
    expect(runs).toHaveLength(1);

    // Edit operations must fail in run mode
    await expect(workbench.executeCommand('scene3d.setPaths', { paths: [] })).rejects.toThrow();
    await expect(workbench.executeCommand('document.undo')).rejects.toThrow();
    expect(failures).toEqual(['scene3d.setPaths', 'document.undo']);

    // Pause / resume / step / timeScale / mute sync
    await workbench.executeCommand('simulation.pause');
    expect(workbench.getState().paused).toBe(true);
    expect(runs[0]!.pause).toHaveBeenCalledOnce();
    expect(workbench.audio.state).toBe('suspended');

    await workbench.executeCommand('simulation.resume');
    expect(workbench.getState().paused).toBe(false);
    expect(runs[0]!.resume).toHaveBeenCalledOnce();

    await workbench.executeCommand('simulation.step', { steps: 5 });
    expect(workbench.getState().paused).toBe(true);
    expect(runs[0]!.step).toHaveBeenCalledWith(5);

    await workbench.executeCommand('simulation.setTimeScale', { timeScale: 0.25 });
    expect(workbench.getState().timeScale).toBe(0.25);
    expect(runs[0]!.setTimeScale).toHaveBeenCalledWith(0.25);
    await expect(
      workbench.executeCommand('simulation.setTimeScale', { timeScale: 0 }),
    ).rejects.toThrow();

    await workbench.executeCommand('scene3d.setMuted', { muted: true });
    expect(workbench.getState().muted).toBe(true);
    workbench.audio.setMuted(false);
    expect(workbench.getState().muted).toBe(false);

    expect([...phases]).toEqual(['starting']);
    // Resettable restart reuses existing run without recreating it
    await workbench.executeCommand('simulation.restart');
    expect([...phases]).toEqual(['starting', 'restarting']);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.reset).toHaveBeenCalledOnce();
    expect(workbench.getState().paused).toBe(false);

    // Stop exits run mode and disposes run
    await workbench.executeCommand('simulation.stop');
    expect([...phases]).toEqual(['starting', 'restarting', 'stopping']);
    expect(workbench.getState().simulationTransition).toBeUndefined();
    sub.dispose();
    expect(workbench.getState().mode).toBe('edit');
    expect(runs[0]!.dispose).toHaveBeenCalledOnce();

    // Unknown container check
    await workbench.executeCommand('workbench.openContainer', { id: 'mica.inspector' });
    expect(workbench.getState().activeContainer).toBe('mica.inspector');
    await expect(
      workbench.executeCommand('workbench.openContainer', { id: 'missing.panel' }),
    ).rejects.toThrow('未知容器');
    await workbench.executeCommand('workbench.closeContainer');
    expect(workbench.getState().activeContainer).toBeUndefined();

    diagSub.dispose();
    const unmountsBefore = renderedNodes.unmountCount;
    workbench.dispose();
    fakeWorklet.dispose();
    cleanups.pop();
    expect(renderedNodes.unmountCount).toBe(unmountsBefore + 1);
    expect(workbench.audio.state).toBe('unavailable');
    await expect(workbench.executeCommand('simulation.start')).rejects.toThrow('工作台已关闭');
  });

  it('survives 10 run/restart/stop cycles with zero leaked runs or audio sessions', async () => {
    const { workbench, runs, fakeWorklet, docListeners } = await createTestHarness({
      withRunReset: false,
    });
    cleanups.push(() => {
      workbench.dispose();
      fakeWorklet.dispose();
    });

    expect(docListeners.get('pointerdown')?.size).toBe(1);

    for (let cycle = 0; cycle < 10; cycle += 1) {
      await workbench.executeCommand('simulation.start');
      expect(workbench.getState().mode).toBe('run');
      await workbench.executeCommand('simulation.pause');
      await workbench.executeCommand('simulation.resume');
      await workbench.executeCommand('simulation.restart');
      expect(workbench.getState().mode).toBe('run');
      expect(workbench.getState().paused).toBe(false);
      await workbench.executeCommand('simulation.stop');
      expect(workbench.getState().mode).toBe('edit');
    }

    // Wait one macrotask so async closeSession RPC drains.
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect(runs).toHaveLength(20);
    for (const run of runs) {
      expect(run.dispose).toHaveBeenCalledOnce();
    }
    expect(fakeWorklet.openSessions.size).toBe(0);

    workbench.dispose();
    fakeWorklet.dispose();
    cleanups.pop();
    expect(docListeners.get('pointerdown')?.size ?? 0).toBe(0);
  });

  it('keeps results mounted at the limit and asks the host again on restart', async () => {
    const reached = new Emitter<{ nowPs: TimePs; maxVirtualTimePs: TimePs }>();
    const cap = timePs(17);
    const { workbench, runs, fakeWorklet } = await createTestHarness({
      withRunReset: true,
      limits: (scene) => {
        expect(scene.instances.map((i) => i.device)).toContain('demo:board');
        return {
          maxVirtualTimePs: runs.length === 1 ? cap : undefined,
          onDidReachTimeLimit: reached.event,
        };
      },
    });
    cleanups.push(() => {
      workbench.dispose();
      reached.dispose();
      fakeWorklet.dispose();
    });
    await workbench.executeCommand('simulation.start');
    reached.fire({ nowPs: cap, maxVirtualTimePs: cap });
    expect(workbench.getState()).toMatchObject({
      mode: 'run',
      paused: true,
      timeLimit: { phase: 'reached' },
    });
    await workbench.executeCommand('simulation.resume');
    await workbench.executeCommand('simulation.step', { steps: 2 });
    expect(runs[0]!.resume).not.toHaveBeenCalled();
    expect(runs[0]!.step).not.toHaveBeenCalled();
    expect(runs[0]!.dispose).not.toHaveBeenCalled();
    await workbench.executeCommand('simulation.restart');
    expect(runs).toHaveLength(2);
    expect(workbench.getState().timeLimit).toBeUndefined();
    expect(workbench.getState().paused).toBe(false);
  });

  it('recovers cleanly from failed startRun and cleans up listeners on startup error', async () => {
    const { workbench, runs, fakeWorklet, document, registry, docListeners } =
      await createTestHarness({ failStartAttempts: 1 });
    cleanups.push(() => {
      workbench.dispose();
      fakeWorklet.dispose();
    });

    await expect(workbench.executeCommand('simulation.start')).rejects.toThrow(
      'simulated startRun failure',
    );
    expect(workbench.getState().mode).toBe('edit');
    expect(workbench.getState().busy).toBe(false);
    expect(workbench.getState().simulationTransition).toBeUndefined();
    expect(workbench.audio.state).toBe('suspended');
    expect(runs).toHaveLength(0);

    await workbench.executeCommand('simulation.start');
    expect(workbench.getState().mode).toBe('run');
    expect(runs).toHaveLength(1);
    await workbench.executeCommand('simulation.stop');

    const brokenHost = createHostElement();
    const brokenWorklet = createFakeAudioWorklet();
    await expect(
      createScene3DWorkbench(brokenHost.host, {
        document: {
          ...document,
          instances: [{ id: 'bad', device: 'missing:device', pose: IDENTITY }],
        },
        registry,
        loadModule: async () => ({ create: () => ({}) }),
        audio: {
          context: new FakeAudioContext() as unknown as AudioContext,
          getAudioWorklet: brokenWorklet.getAudioWorklet,
        },
      }),
    ).rejects.toThrow();
    expect(brokenHost.docListeners.get('pointerdown')?.size ?? 0).toBe(0);
    brokenWorklet.dispose();
    expect(docListeners.get('pointerdown')?.size).toBe(1);
  });

  it('supports selection, theme APIs, and enforces readOnly restrictions', async () => {
    const { workbench, fakeWorklet } = await createTestHarness({ readOnly: true });
    cleanups.push(() => {
      workbench.dispose();
      fakeWorklet.dispose();
    });

    expect(workbench.getState().readOnly).toBe(true);
    expect(workbench.contextKeys.getValue('document.editable')).toBe(false);

    const selections: Array<readonly string[]> = [];
    const sub = workbench.onDidChangeSelection((ids) => selections.push(ids));
    expect(workbench.getSelection()).toEqual([]);

    workbench.setSelection([BOARD_ID]);
    expect(workbench.getSelection()).toEqual([BOARD_ID]);
    expect(workbench.contextKeys.getValue('selection.count')).toBe(1);

    await workbench.executeCommand('scene3d.select', { ids: [CHASSIS_ID] });
    expect(workbench.getSelection()).toEqual([CHASSIS_ID]);

    workbench.setSelection([]);
    expect(workbench.getSelection()).toEqual([]);
    expect(workbench.contextKeys.getValue('selection.count')).toBe(0);
    expect(selections).toEqual([[BOARD_ID], [CHASSIS_ID], []]);
    sub.dispose();

    expect(workbench.getTheme()).toEqual({ appearance: 'dark', colors: {} });
    workbench.setTheme('light');
    expect(workbench.getTheme()).toEqual({ appearance: 'light', colors: {} });
    workbench.setTheme({ appearance: 'dark', colors: { accent: '#ff0000' } });
    expect(workbench.getTheme()).toEqual({
      appearance: 'dark',
      colors: { accent: '#ff0000' },
    });

    await expect(
      workbench.executeCommand('scene3d.rename', { instanceId: BOARD_ID, name: 'Blocked' }),
    ).rejects.toThrow('只读模式下不可编辑场景');
    await expect(
      workbench.executeCommand('scene3d.setPose', { id: BOARD_ID, pose: IDENTITY }),
    ).rejects.toThrow('只读模式下不可编辑场景');
    await expect(
      workbench.executeCommand('scene3d.setTool', { tool: 'translate' }),
    ).rejects.toThrow('只读模式下不可编辑场景');
    await expect(workbench.executeCommand('document.undo')).rejects.toThrow(
      '只读模式下不可编辑场景',
    );
    expect(() => workbench.undo()).toThrow('只读模式下不可编辑场景');

    // Read-only mode still permits simulation and camera commands
    await workbench.executeCommand('scene3d.setTool', { tool: 'select' });
    await workbench.executeCommand('simulation.start');
    expect(workbench.getState().mode).toBe('run');
    await workbench.executeCommand('simulation.stop');
    expect(workbench.getState().mode).toBe('edit');
  });

  it('enforces accessProvider permissions dynamically and on place/run/save', async () => {
    const pkgChassis = await makeView3DPackage('demo:chassis', { withDeckBody: true });
    const pkgExtra = await makeView3DPackage('demo:extra');
    const byId = new Map<string, Record<string, Uint8Array>>([
      [pkgChassis.lock.id, pkgChassis.files],
      [pkgExtra.lock.id, pkgExtra.files],
    ]);
    const registry: DeviceRegistry = {
      async open(lock): Promise<PackageFiles> {
        const files = byId.get(lock.id);
        if (files === undefined) throw new Error(`Missing ${lock.id}`);
        return {
          lock,
          files: Object.fromEntries(
            await Promise.all(
              Object.entries(files).map(async ([p, bytes]) => [
                p,
                { size: bytes.length, integrity: await sha256(new TextDecoder().decode(bytes)) },
              ]),
            ),
          ),
          read: async (path) => Uint8Array.from(files[path]!),
        };
      },
    };
    const accessEmitter = new Emitter<void>();
    let allowEdit = false;
    let allowRun = false;
    let allowAdd = false;
    const saveDocument = vi.fn(async () => undefined);
    const { host } = createHostElement();
    const fakeWorklet = createFakeAudioWorklet();
    const workbench = await createScene3DWorkbench(host, {
      document: {
        version: 2,
        dependencies: {
          'demo:chassis': {
            version: pkgChassis.lock.version,
            integrity: pkgChassis.lock.integrity,
          },
        },
        instances: [{ id: CHASSIS_ID, device: 'demo:chassis', pose: IDENTITY }],
        mounts: [],
        connections: [],
      },
      registry,
      templates: [
        {
          id: 'tpl-extra',
          title: 'Extra',
          document: {
            version: 2,
            dependencies: {
              'demo:extra': {
                version: pkgExtra.lock.version,
                integrity: pkgExtra.lock.integrity,
              },
            },
            instances: [{ id: BOARD_ID, device: 'demo:extra', pose: IDENTITY }],
            mounts: [],
            connections: [],
          },
        },
      ],
      accessProvider: {
        onDidChange: accessEmitter.event,
        evaluateDocument: async () => ({
          edit: allowEdit
            ? { allowed: true }
            : { allowed: false, code: 'license/read-only', message: '未授权编辑' },
          run: allowRun
            ? { allowed: true }
            : { allowed: false, code: 'license/no-run', message: '未授权运行' },
        }),
        canAddDevice: async () =>
          allowAdd
            ? { allowed: true }
            : { allowed: false, code: 'license/no-device', message: '未授权添加该器件' },
      },
      saveDocument,
      loadModule: async (source) =>
        import(
          `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
        ) as Promise<View3DModule>,
      audio: {
        context: new FakeAudioContext() as unknown as AudioContext,
        getAudioWorklet: fakeWorklet.getAudioWorklet,
      },
      startRun: async () => ({ getModel: () => undefined, dispose: async () => undefined }),
    });
    cleanups.push(() => {
      workbench.dispose();
      fakeWorklet.dispose();
      accessEmitter.dispose();
    });

    expect(workbench.getState().readOnly).toBe(true);
    await expect(workbench.executeCommand('document.save')).rejects.toThrow('未授权编辑');
    expect(saveDocument).not.toHaveBeenCalled();
    await expect(workbench.executeCommand('simulation.start')).rejects.toThrow('未授权运行');

    allowEdit = true;
    allowRun = true;
    accessEmitter.fire();
    await Promise.resolve();
    await Promise.resolve();
    expect(workbench.getState().readOnly).toBe(false);

    await workbench.executeCommand('document.save');
    expect(saveDocument).toHaveBeenCalledTimes(1);

    await expect(renderedNodes.lastControls!.assertCanAddDevice!(pkgExtra.lock)).rejects.toThrow(
      '未授权添加该器件',
    );

    allowAdd = true;
    await expect(
      renderedNodes.lastControls!.assertCanAddDevice!(pkgExtra.lock),
    ).resolves.toBeUndefined();
  });

  it('respects deviceVersionPolicy compatible upgrade vs locked', async () => {
    const pkgV1 = await makeView3DPackage('demo:chassis');
    const [publisher, name] = ['demo', 'chassis'];
    const manifestV2: UnifiedDeviceManifest = {
      publisher,
      name,
      version: '1.2.0',
      engines: { mica: '^1.0.0' },
      displayName: name,
      properties: {},
      pins: {},
      entries: { view3d: 'view3d.js' },
    };
    const v2Files: Record<string, Uint8Array> = {
      ...pkgV1.files,
      'package.json': new TextEncoder().encode(JSON.stringify(manifestV2, null, 2)),
    };
    const v2Table: Record<string, { size: number; integrity: string }> = {};
    for (const [p, bytes] of Object.entries(v2Files)) {
      v2Table[p] = { size: bytes.length, integrity: await sha256(new TextDecoder().decode(bytes)) };
    }
    const v2Integrity = await sha256(
      canonicalJson({ id: 'demo:chassis', version: '1.2.0', files: v2Table }),
    );
    const lockV2: DeviceLock = { id: 'demo:chassis', version: '1.2.0', integrity: v2Integrity };

    const registry: DeviceRegistry = {
      async open(lock): Promise<PackageFiles> {
        const files = lock.version === '1.2.0' ? v2Files : pkgV1.files;
        return {
          lock,
          files: Object.fromEntries(
            await Promise.all(
              Object.entries(files).map(async ([p, bytes]) => [
                p,
                { size: bytes.length, integrity: await sha256(new TextDecoder().decode(bytes)) },
              ]),
            ),
          ),
          read: async (path) => Uint8Array.from(files[path]!),
        };
      },
      async resolve(query) {
        if (query.id !== 'demo:chassis') throw new Error(`Unknown ${query.id}`);
        return lockV2;
      },
    };

    const baseDocument: Scene3DDocument = {
      version: 2,
      dependencies: {
        'demo:chassis': {
          version: pkgV1.lock.version,
          integrity: pkgV1.lock.integrity,
        },
      },
      instances: [{ id: CHASSIS_ID, device: 'demo:chassis', pose: IDENTITY }],
      mounts: [],
      connections: [],
    };

    const loadModule = async (source: Uint8Array) =>
      import(
        `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
      ) as Promise<View3DModule>;

    const wbCompat = await createScene3DWorkbench(createHostElement().host, {
      document: baseDocument,
      registry,
      deviceVersionPolicy: 'compatible',
      loadModule,
    });
    cleanups.push(() => wbCompat.dispose());
    expect(wbCompat.getDocument().dependencies['demo:chassis']?.version).toBe('1.2.0');

    const wbLocked = await createScene3DWorkbench(createHostElement().host, {
      document: baseDocument,
      registry,
      deviceVersionPolicy: 'locked',
      loadModule,
    });
    cleanups.push(() => wbLocked.dispose());
    expect(wbLocked.getDocument().dependencies['demo:chassis']?.version).toBe('1.0.0');
  });

  it('attaches workbench.debug on simulation.start, forwards events, and disconnects on stop/dispose', async () => {
    const descriptor = {
      instanceId: BOARD_ID,
      designator: 'U1',
      deviceId: 'demo:board',
      kind: 'machine' as const,
      architecture: 'arm-cortex-m4',
      endianness: 'little' as const,
      addressBits: 32 as const,
      addressSpaces: [{ id: 'code', title: 'Code', start: 0, size: 64, default: true }],
      exceptionFilters: [],
      capabilities: {
        breakpoints: true,
        stepInstruction: true,
        exceptionBreakpoints: false,
        disassembly: false,
      },
      registerGroups: [],
    };
    const targetsEmitter = new Emitter<readonly (typeof descriptor)[]>();
    const stopEmitter = new Emitter<{
      readonly instanceId: string;
      readonly reason: 'pause';
      readonly simTime: TimePs;
    }>();
    const continueEmitter = new Emitter<{
      readonly instanceId: string;
      readonly simTime: TimePs;
    }>();
    let resolvePendingStep!: (value: {
      readonly outcome: 'waiting';
      readonly simTime: TimePs;
    }) => void;
    const pendingStep = new Promise<{ readonly outcome: 'waiting'; readonly simTime: TimePs }>(
      (resolve) => {
        resolvePendingStep = resolve;
      },
    );

    const hostEl = createHostElement();
    const { host, document, registry, loadModule, fakeWorklet } = await (async () => {
      const harness = await createTestHarness();
      harness.workbench.dispose();
      return {
        host: hostEl.host,
        document: harness.document,
        registry: harness.registry,
        loadModule: async (source: Uint8Array) =>
          import(
            `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
          ) as Promise<View3DModule>,
        fakeWorklet: harness.fakeWorklet,
      };
    })();
    const workbench = await createScene3DWorkbench(host, {
      document,
      registry,
      loadModule,
      startRun: async () => ({
        getModel: () => undefined,
        debug: {
          getTargets: () => [descriptor],
          onDidChangeTargets: targetsEmitter.event,
          onDidStop: stopEmitter.event,
          onDidContinue: continueEmitter.event,
          setBreakpoints: async () => [],
          setExceptionBreakpoints: async () => undefined,
          pause: async (instanceId) => ({ instanceId, reason: 'pause', simTime: timePs(0) }),
          continue: async () => undefined,
          stepInstruction: () => pendingStep as never,
          reset: async () => undefined,
          getExecutionState: async () => ({ pc: 0, halted: false, inIsr: false }),
          readRegisters: async () => ({}),
          readMemory: async () => new Uint8Array(),
          disassemble: async () => [],
        },
        dispose: async () => undefined,
      }),
    });
    cleanups.push(() => {
      workbench.dispose();
      fakeWorklet.dispose();
      targetsEmitter.dispose();
      stopEmitter.dispose();
      continueEmitter.dispose();
    });

    const targetEvents: Array<readonly unknown[]> = [];
    const stops: unknown[] = [];
    const continues: unknown[] = [];
    workbench.debug.onDidChangeTargets((targets) => targetEvents.push(targets));
    workbench.debug.onDidStop((event) => stops.push(event));
    workbench.debug.onDidContinue((event) => continues.push(event));

    expect(workbench.debug.getTargets()).toEqual([]);
    await expect(workbench.debug.pause(BOARD_ID)).rejects.toMatchObject({
      code: 'debug/unavailable-state',
    });

    await workbench.executeCommand('simulation.start');
    expect(workbench.debug.getTargets()).toEqual([descriptor]);
    expect(targetEvents.at(-1)).toEqual([descriptor]);

    stopEmitter.fire({ instanceId: BOARD_ID, reason: 'pause', simTime: timePs(10) });
    continueEmitter.fire({ instanceId: BOARD_ID, simTime: timePs(20) });
    expect(stops).toEqual([{ instanceId: BOARD_ID, reason: 'pause', simTime: 10 }]);
    expect(continues).toEqual([{ instanceId: BOARD_ID, simTime: 20 }]);

    const inFlight = expect(workbench.debug.stepInstruction(BOARD_ID)).rejects.toMatchObject({
      code: 'debug/disconnected',
    });
    await workbench.executeCommand('simulation.stop');
    await inFlight;
    expect(workbench.debug.getTargets()).toEqual([]);
    expect(targetEvents.at(-1)).toEqual([]);

    await workbench.executeCommand('simulation.start');
    expect(workbench.debug.getTargets()).toEqual([descriptor]);
    resolvePendingStep({ outcome: 'waiting', simTime: timePs(0) });
    workbench.dispose();
    expect(targetEvents.at(-1)).toEqual([]);
    await expect(workbench.debug.pause(BOARD_ID)).rejects.toMatchObject({
      code: 'debug/disconnected',
    });
  });

  it('registers addScreen devices on the workbench renderScene across edit and run modes without requiring htmlViews', async () => {
    const manifest: UnifiedDeviceManifest = {
      publisher: 'demo',
      name: 'oled-panel',
      version: '1.0.0',
      engines: { mica: '^1.0.0' },
      displayName: 'OLED Panel',
      properties: {},
      pins: {},
      entries: { view3d: 'view3d.js' },
    };
    const viewSource = `
      export function create(ctx) {
        const screen = ctx.addScreen({
          id: 'main-oled',
          label: '主屏',
          pose: { positionMm: [0, 10, 0], orientation: [0, 0, 0, 1] },
          sizeMm: [40, 20],
          width: 4,
          height: 2,
          initialFrame: {
            width: 4,
            height: 2,
            format: 'gray',
            data: new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80]),
          },
        });
        return {
          initialize() {
            screen.present({
              width: 4,
              height: 2,
              format: 'rgba',
              data: new Uint8Array(32).fill(255),
            });
          },
          dispose() {},
        };
      }
    `;
    const files: Record<string, Uint8Array> = {
      'package.json': new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
      'view3d.js': new TextEncoder().encode(viewSource),
    };
    const table: Record<string, { size: number; integrity: string }> = {};
    for (const [path, bytes] of Object.entries(files)) {
      table[path] = {
        size: bytes.length,
        integrity: await sha256(new TextDecoder().decode(bytes)),
      };
    }
    const devId = 'demo:oled-panel';
    const integrity = await sha256(
      canonicalJson({ id: devId, version: manifest.version, files: table }),
    );
    const lock: DeviceLock = { id: devId, version: manifest.version, integrity };
    const registry: DeviceRegistry = {
      async open(requested) {
        if (requested.id !== lock.id || requested.integrity !== lock.integrity) {
          throw new Error(`Unknown package ${requested.id}`);
        }
        return {
          lock,
          files: Object.fromEntries(
            Object.entries(table).map(([path, entry]) => [
              path,
              { size: entry.size, integrity: entry.integrity },
            ]),
          ) as PackageFiles['files'],
          async read(path) {
            return Uint8Array.from(files[path]!);
          },
        };
      },
    };
    const document: Scene3DDocument = {
      version: 2,
      dependencies: { [devId]: { version: lock.version, integrity: lock.integrity } },
      instances: [{ id: BOARD_ID, device: devId, name: 'OLED 面板', pose: IDENTITY }],
      mounts: [],
      connections: [],
    };
    const loadModule = async (source: Uint8Array) =>
      import(
        `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
      ) as Promise<View3DModule>;

    const workbench = await createScene3DWorkbench(createHostElement().host, {
      document,
      registry,
      loadModule,
      startRun: async () => ({
        getModel: () => undefined,
        dispose: async () => undefined,
      }),
    });
    cleanups.push(() => workbench.dispose());

    expect(workbench.getState().mode).toBe('edit');
    expect(renderedNodes.lastSession!.renderScene.screens(BOARD_ID)).toHaveLength(1);
    expect(renderedNodes.lastSession!.renderScene.screen(BOARD_ID, 'main-oled')?.hasFrame).toBe(
      true,
    );

    await workbench.executeCommand('simulation.start');
    expect(workbench.getState().mode).toBe('run');
    const runScreen = renderedNodes.lastSession!.renderScene.screen(BOARD_ID, 'main-oled')!;
    expect(runScreen).toBeDefined();
    expect(Array.from(runScreen.rgba.slice(0, 4))).toEqual([255, 255, 255, 255]);

    await workbench.executeCommand('simulation.stop');
    expect(workbench.getState().mode).toBe('edit');
    expect(renderedNodes.lastSession!.renderScene.screens(BOARD_ID)).toHaveLength(1);
  });

  it('supports multi-selection, subtree copy/paste/duplicate, removeProperty, and batch rotateSelection with single Undo/Redo', async () => {
    const { workbench, fakeWorklet } = await createTestHarness();
    cleanups.push(() => {
      workbench.dispose();
      fakeWorklet.dispose();
    });

    await workbench.executeCommand('scene3d.attach', {
      child: BOARD_ID,
      parent: { instance: CHASSIS_ID, body: 'deck' },
      localPose: { positionMm: [2, 3, 4], orientation: [0, 0, 0, 1] },
    });
    const wireId = await workbench.executeCommand('scene3d.connect', {
      from: { instance: CHASSIS_ID, contact: 'chassis-a' },
      to: { instance: BOARD_ID, contact: 'board-a' },
    });
    expect(wireId).toMatch(WIRE_ID_PATTERN);

    // Multi-selection preserves all selected IDs.
    await workbench.executeCommand('scene3d.select', { ids: [CHASSIS_ID, BOARD_ID] });
    expect(workbench.getSelection()).toEqual([CHASSIS_ID, BOARD_ID]);
    expect(workbench.contextKeys.getValue('selection.count')).toBe(2);

    // Subtree copy & paste regenerates UUIDs, clones internal mount + wire, and undoes/redoes in ONE step.
    const copiedIds = await workbench.executeCommand('scene3d.copy');
    expect(copiedIds).toEqual([CHASSIS_ID, BOARD_ID]);
    const pastedRoots = await workbench.executeCommand('scene3d.paste');
    expect(pastedRoots).toHaveLength(1);
    const clonedChassisId = pastedRoots[0]!;
    expect(clonedChassisId).not.toBe(CHASSIS_ID);

    const afterPaste = workbench.getDocument();
    expect(afterPaste.instances).toHaveLength(4);
    expect(afterPaste.mounts).toHaveLength(2);
    expect(afterPaste.connections).toHaveLength(2);
    const clonedMount = afterPaste.mounts.find((m) => m.parent.instance === clonedChassisId);
    expect(clonedMount).toBeDefined();
    expect(clonedMount!.child).not.toBe(BOARD_ID);
    expect(workbench.getSelection()).toEqual([clonedChassisId]);

    await workbench.undo();
    expect(workbench.getDocument().instances).toHaveLength(2);
    expect(workbench.getDocument().connections).toHaveLength(1);
    await workbench.redo();
    expect(workbench.getDocument().instances).toHaveLength(4);
    expect(workbench.getDocument().connections).toHaveLength(2);

    // Duplicate creates a second subtree clone in one undoable edit.
    const dupRoots = await workbench.executeCommand('scene3d.duplicate', {
      ids: [CHASSIS_ID],
      offsetMm: [40, 0],
    });
    expect(dupRoots).toHaveLength(1);
    expect(workbench.getDocument().instances).toHaveLength(6);
    await workbench.undo();
    expect(workbench.getDocument().instances).toHaveLength(4);

    // removeProperty deletes override cleanly so property reverts to manifest default, with Undo/Redo.
    await workbench.executeCommand('scene3d.setProperty', {
      instanceId: BOARD_ID,
      key: 'gain',
      value: 5,
    });
    expect(workbench.getDocument().instances.find((i) => i.id === BOARD_ID)?.properties?.gain).toBe(
      5,
    );
    await workbench.executeCommand('scene3d.removeProperty', {
      instanceId: BOARD_ID,
      name: 'gain',
    });
    expect(
      workbench.getDocument().instances.find((i) => i.id === BOARD_ID)?.properties,
    ).toBeUndefined();
    await workbench.undo();
    expect(workbench.getDocument().instances.find((i) => i.id === BOARD_ID)?.properties?.gain).toBe(
      5,
    );

    // Batch rotateSelection rotates CHASSIS_ID & clonedChassisId around shared XZ centroid in one Undo step.
    const cBefore = workbench.getDocument().instances.find((i) => i.id === clonedChassisId)!.pose!
      .positionMm;
    expect(cBefore[0]).toBeCloseTo(20, 4);
    await workbench.executeCommand('scene3d.rotateSelection', {
      ids: [CHASSIS_ID, clonedChassisId],
      deltaDeg: 90,
    });
    const origAfter = workbench.getDocument().instances.find((i) => i.id === CHASSIS_ID)!.pose!;
    const cloneAfter = workbench
      .getDocument()
      .instances.find((i) => i.id === clonedChassisId)!.pose!;
    // Centroid is (10, 10): (0, 0) -> (0, 20), (20, 20) -> (20, 0).
    expect(origAfter.positionMm[0]).toBeCloseTo(0, 4);
    expect(origAfter.positionMm[2]).toBeCloseTo(20, 4);
    expect(cloneAfter.positionMm[0]).toBeCloseTo(20, 4);
    expect(cloneAfter.positionMm[2]).toBeCloseTo(0, 4);
    await workbench.undo();
    expect(
      workbench.getDocument().instances.find((i) => i.id === clonedChassisId)!.pose!.positionMm[2],
    ).toBeCloseTo(20, 4);

    // ReadOnly mode rejects paste, duplicate, removeProperty, and rotateSelection.
    const ro = await createTestHarness({ readOnly: true });
    cleanups.push(() => {
      ro.workbench.dispose();
      ro.fakeWorklet.dispose();
    });
    await expect(ro.workbench.executeCommand('scene3d.paste')).rejects.toThrow(
      '只读模式下不可编辑场景',
    );
    await expect(ro.workbench.executeCommand('scene3d.duplicate')).rejects.toThrow(
      '只读模式下不可编辑场景',
    );
    await expect(
      ro.workbench.executeCommand('scene3d.removeProperty', { instanceId: BOARD_ID, name: 'gain' }),
    ).rejects.toThrow('只读模式下不可编辑场景');
    await expect(
      ro.workbench.executeCommand('scene3d.rotateSelection', { ids: [BOARD_ID], deltaDeg: 90 }),
    ).rejects.toThrow('只读模式下不可编辑场景');
  });

  it('starts and stops simulation using options.backend without startRun', async () => {
    const { document, registry, workbench: baseWorkbench, fakeWorklet } = await createTestHarness();
    baseWorkbench.dispose();
    fakeWorklet.dispose();

    const startInputs: Scene3DBackendRunInput[] = [];
    const dispose = vi.fn(async () => undefined);
    const writtenDisks: Array<{ path: string; bytes: Uint8Array }> = [];

    const mockBackend: Scene3DBackend = {
      id: 'remote-native',
      async handshake() {
        return {
          protocolVersion: 1,
          backendId: 'remote-native',
          backendVersion: '0.1.0',
          supportedScenes: ['scene3d'],
          parallelPartitions: true,
          debug: true,
          hardwareBridge: true,
          maxTimeScale: 16,
        };
      },
      async startRun(input) {
        startInputs.push(input);
        const state = {
          status: 'paused' as const,
          simTimePs: timePs(0),
          stepCount: 0,
          stepPs: timePs(1_000_000_000),
          timeScale: 1,
          timeLimitReached: false,
        };
        const initialSnapshot = { simTimePs: timePs(0), stepCount: 0 };
        return {
          getModel: () => undefined,
          capabilities: {
            protocolVersion: 1,
            backendId: 'remote-native',
            backendVersion: '0.1.0',
            supportedScenes: ['scene3d'],
            parallelPartitions: true,
            debug: true,
            hardwareBridge: true,
            maxTimeScale: 16,
          },
          state,
          initialSnapshot,
          initialDiagnostics: [],
          onDidStateChange: () => ({ dispose() {} }),
          onDidPoseFrame: () => ({ dispose() {} }),
          onDidElectricalSnapshot: () => ({ dispose() {} }),
          onDidSensorDebugSnapshot: () => ({ dispose() {} }),
          onDidDiagnostic: () => ({ dispose() {} }),
          onDidFault: () => ({ dispose() {} }),
          applyExternalWrench: async () => undefined,
          setTelemetry: async () => undefined,
          advance: async () => ({
            stopReason: 'completed',
            stepsExecuted: 0,
            simTimePs: timePs(0),
            stepCount: 0,
            timeLimitReached: false,
          }),
          getState: async () => state,
          readSnapshot: async () => initialSnapshot,
          pause: async () => undefined,
          resume: async () => undefined,
          setTimeScale: async () => undefined,
          reset: async () => initialSnapshot,
          stop: async () => undefined,
          dispose,
        };
      },
    };

    const { host } = createHostElement();
    const audioWorklet = createFakeAudioWorklet();
    const backendWorkbench = await createScene3DWorkbench(host, {
      document,
      registry,
      loadModule: async (source) =>
        import(
          `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
        ) as Promise<View3DModule>,
      audio: {
        context: new FakeAudioContext() as unknown as AudioContext,
        getAudioWorklet: audioWorklet.getAudioWorklet,
      },
      assets: {
        select: async () => undefined,
        read: async () => new Uint8Array([9, 8, 7]),
      },
      deviceData: {
        read: async () => new Uint8Array([1, 2]),
        write: async (path, bytes) => {
          writtenDisks.push({ path, bytes });
        },
      },
      programs: {
        projects: {
          resolve: async (projectId) => ({
            kind: 'memory',
            format: 'elf',
            fingerprint: `sha256:${projectId}`,
            data: new Uint8Array([0x7f, 0x45, 0x4c, 0x46]),
          }),
        },
      },
      backend: mockBackend,
    });

    cleanups.push(() => {
      backendWorkbench.dispose();
      audioWorklet.dispose();
    });

    await backendWorkbench.executeCommand('simulation.start');
    expect(backendWorkbench.getState().mode).toBe('run');
    expect(startInputs).toHaveLength(1);
    const input = startInputs[0]!;
    expect(input.document).toEqual(document);
    expect(input.placements.size).toBe(2);
    expect(input.registry).toBe(registry);
    expect(input.resolveResource).toBeTypeOf('function');
    expect(input.readDisk).toBeTypeOf('function');
    expect(input.writeDisk).toBeTypeOf('function');
    expect(input.programs?.projects).toBeDefined();

    await input.writeDisk?.('sd0.img', new Uint8Array([0xaa, 0xbb]));
    expect(writtenDisks).toHaveLength(1);
    expect(writtenDisks[0]!.path).toBe('sd0.img');

    await backendWorkbench.executeCommand('simulation.stop');
    expect(backendWorkbench.getState().mode).toBe('edit');
    expect(backendWorkbench.getState().backendCapabilities).toBeUndefined();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('wires backendCapabilities, workbench.debug, onDidFault, initialFrame, and restart fast path', async () => {
    const { document, registry, workbench: baseWorkbench, fakeWorklet } = await createTestHarness();
    baseWorkbench.dispose();
    fakeWorklet.dispose();

    const applyPoseSpy = vi.spyOn(RenderScene.prototype, 'applyBodyPoses');
    const faultEmitter = new Emitter<BackendFault>();
    const targetsEmitter = new Emitter<readonly DebugTargetDescriptor[]>();
    const stopEmitter = new Emitter<{
      readonly instanceId: string;
      readonly reason: 'pause';
      readonly simTime: TimePs;
    }>();
    const continueEmitter = new Emitter<{
      readonly instanceId: string;
      readonly simTime: TimePs;
    }>();

    const target: DebugTargetDescriptor = {
      instanceId: BOARD_ID,
      deviceId: 'demo:board',
      kind: 'machine',
      architecture: 'arm-cortex-m4',
      endianness: 'little',
      addressBits: 32,
      addressSpaces: [{ id: 'memory', title: 'RAM', start: 0, size: 1024, default: true }],
      exceptionFilters: [],
      capabilities: {
        breakpoints: true,
        stepInstruction: true,
        exceptionBreakpoints: false,
        disassembly: false,
      },
      registerGroups: [],
    };

    const reset = vi.fn(async () => undefined);
    const dispose = vi.fn(async () => undefined);
    let startCount = 0;
    let resolvePendingPause: (() => void) | undefined;

    const debugService: IWorkbenchDebugService = {
      getTargets: () => [target],
      onDidChangeTargets: targetsEmitter.event,
      onDidStop: stopEmitter.event,
      onDidContinue: continueEmitter.event,
      setBreakpoints: async () => [],
      setExceptionBreakpoints: async () => undefined,
      pause: (instanceId) =>
        new Promise((resolve) => {
          resolvePendingPause = () =>
            resolve({ instanceId, reason: 'pause', simTime: timePs(100) });
        }),
      continue: async () => undefined,
      stepInstruction: async () => ({ outcome: 'waiting', simTime: timePs(0) }),
      reset: async () => undefined,
      getExecutionState: async () => ({ pc: 0, halted: true }),
      readRegisters: async () => ({}),
      readMemory: async () => new Uint8Array(0),
      disassemble: async () => [],
    };

    const mockBackend: Scene3DBackend = {
      id: 'remote-native',
      async handshake() {
        return {
          protocolVersion: 1,
          backendId: 'remote-native',
          backendVersion: '0.1.0',
          supportedScenes: ['scene3d'],
          parallelPartitions: true,
          debug: true,
          hardwareBridge: true,
          maxTimeScale: 16,
        };
      },
      async startRun() {
        startCount += 1;
        const state = {
          status: 'paused' as const,
          simTimePs: timePs(0),
          stepCount: 0,
          stepPs: timePs(1_000_000_000),
          timeScale: 1,
          timeLimitReached: false,
        };
        const initialSnapshot = {
          simTimePs: timePs(0),
          stepCount: 0,
          pose: { bodyPoses: new Float32Array([1, 2, 3, 0, 0, 0, 1]) },
        };
        return {
          getModel: () => undefined,
          capabilities: {
            protocolVersion: 1,
            backendId: 'remote-native',
            backendVersion: '0.1.0',
            supportedScenes: ['scene3d'],
            parallelPartitions: true,
            debug: true,
            hardwareBridge: true,
            maxTimeScale: 16,
          },
          state,
          debug: debugService,
          physics: { bodyOrder: [{ instanceId: CHASSIS_ID, bodyId: 'body' }] },
          initialSnapshot,
          initialDiagnostics: [],
          onDidStateChange: () => ({ dispose() {} }),
          onDidPoseFrame: () => ({ dispose() {} }),
          onDidElectricalSnapshot: () => ({ dispose() {} }),
          onDidSensorDebugSnapshot: () => ({ dispose() {} }),
          onDidDiagnostic: () => ({ dispose() {} }),
          onDidFault: faultEmitter.event,
          applyExternalWrench: async () => undefined,
          setTelemetry: async () => undefined,
          advance: async () => ({
            stopReason: 'completed',
            stepsExecuted: 0,
            simTimePs: timePs(0),
            stepCount: 0,
            timeLimitReached: false,
          }),
          getState: async () => state,
          readSnapshot: async () => initialSnapshot,
          pause: async () => undefined,
          resume: async () => undefined,
          setTimeScale: async () => undefined,
          reset: async () => {
            await reset();
            return initialSnapshot;
          },
          stop: async () => undefined,
          dispose,
        };
      },
    };

    const { host } = createHostElement();
    const audioWorklet = createFakeAudioWorklet();
    const wb = await createScene3DWorkbench(host, {
      document,
      registry,
      loadModule: async (source) =>
        import(
          `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
        ) as Promise<View3DModule>,
      audio: {
        context: new FakeAudioContext() as unknown as AudioContext,
        getAudioWorklet: audioWorklet.getAudioWorklet,
      },
      backend: mockBackend,
    });

    const diagnostics: Array<{ code: string; message: string; severity: string }> = [];
    const targetEvents: Array<readonly DebugTargetDescriptor[]> = [];
    const diagSub = wb.onDidReportDiagnostic((diag) => diagnostics.push(diag));
    const targetSub = wb.debug.onDidChangeTargets((targets) => targetEvents.push(targets));

    cleanups.push(() => {
      applyPoseSpy.mockRestore();
      diagSub.dispose();
      targetSub.dispose();
      wb.dispose();
      audioWorklet.dispose();
      faultEmitter.dispose();
      targetsEmitter.dispose();
      stopEmitter.dispose();
      continueEmitter.dispose();
    });

    // Edit mode: no targets and debug/unavailable-state
    expect(wb.debug.getTargets()).toEqual([]);
    await expect(wb.debug.pause(BOARD_ID)).rejects.toMatchObject({
      code: 'debug/unavailable-state',
    });

    await wb.executeCommand('simulation.start');
    expect(wb.getState().backendCapabilities?.maxTimeScale).toBe(16);
    expect(wb.getState().paused).toBe(true);
    expect(applyPoseSpy).toHaveBeenCalledTimes(1);
    expect(wb.debug.getTargets()).toEqual([target]);
    expect(targetEvents).toEqual([[target]]);

    // Backend fault maps to workbench diagnostic
    faultEmitter.fire({ code: 'backend/disconnected', message: 'Backend connection lost' });
    expect(diagnostics).toEqual([
      {
        code: 'backend/disconnected',
        message: 'Backend connection lost',
        severity: 'error',
      },
    ]);

    // Restart without time limit uses fast reset() path instead of calling startRun again
    await wb.executeCommand('simulation.restart');
    expect(startCount).toBe(1);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(applyPoseSpy).toHaveBeenCalledTimes(2);

    // Stopping simulation rejects in-flight debug call with debug/disconnected and clears targets
    const inFlightPause = wb.debug.pause(BOARD_ID);
    await wb.executeCommand('simulation.stop');
    await expect(inFlightPause).rejects.toMatchObject({ code: 'debug/disconnected' });
    resolvePendingPause?.();
    expect(wb.debug.getTargets()).toEqual([]);
    expect(targetEvents).toEqual([[target], [target], []]);
    expect(wb.getState().backendCapabilities).toBeUndefined();
    expect(dispose).toHaveBeenCalledTimes(1);

    // Run without debug service leaves debug bridge detached
    const noDebugHost = createHostElement();
    const noDebugWorklet = createFakeAudioWorklet();
    const noDebugWb = await createScene3DWorkbench(noDebugHost.host, {
      document,
      registry,
      loadModule: async (source) =>
        import(
          `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
        ) as Promise<View3DModule>,
      audio: {
        context: new FakeAudioContext() as unknown as AudioContext,
        getAudioWorklet: noDebugWorklet.getAudioWorklet,
      },
      backend: {
        id: 'web-mujoco',
        handshake: async () => ({
          protocolVersion: 1,
          backendId: 'web-mujoco',
          backendVersion: '0.1.2',
          supportedScenes: ['scene3d'],
          parallelPartitions: false,
          debug: false,
          hardwareBridge: false,
          maxTimeScale: 4,
        }),
        startRun: async () => {
          const state = {
            status: 'paused' as const,
            simTimePs: timePs(0),
            stepCount: 0,
            stepPs: timePs(1_000_000_000),
            timeScale: 1,
            timeLimitReached: false,
          };
          const initialSnapshot = { simTimePs: timePs(0), stepCount: 0 };
          return {
            capabilities: {
              protocolVersion: 1,
              backendId: 'web-mujoco',
              backendVersion: '0.1.2',
              supportedScenes: ['scene3d'],
              parallelPartitions: false,
              debug: false,
              hardwareBridge: false,
              maxTimeScale: 4,
            },
            state,
            initialSnapshot,
            initialDiagnostics: [],
            onDidStateChange: () => ({ dispose() {} }),
            onDidPoseFrame: () => ({ dispose() {} }),
            onDidElectricalSnapshot: () => ({ dispose() {} }),
            onDidSensorDebugSnapshot: () => ({ dispose() {} }),
            onDidDiagnostic: () => ({ dispose() {} }),
            onDidFault: () => ({ dispose() {} }),
            getModel: () => undefined,
            applyExternalWrench: async () => undefined,
            setTelemetry: async () => undefined,
            advance: async () => ({
              stopReason: 'completed' as const,
              stepsExecuted: 0,
              simTimePs: timePs(0),
              stepCount: 0,
              timeLimitReached: false,
            }),
            getState: async () => state,
            readSnapshot: async () => initialSnapshot,
            pause: async () => undefined,
            resume: async () => undefined,
            setTimeScale: async () => undefined,
            reset: async () => initialSnapshot,
            stop: async () => undefined,
            dispose: async () => undefined,
          };
        },
      },
    });
    cleanups.push(() => {
      noDebugWb.dispose();
      noDebugWorklet.dispose();
    });
    await noDebugWb.executeCommand('simulation.start');
    await expect(noDebugWb.debug.pause(BOARD_ID)).rejects.toMatchObject({
      code: 'debug/unavailable-state',
    });
  });

  it('persists editor state without re-evaluating access or persisting sidebar container, and initializes followCamera from document', async () => {
    const chassis = await makeView3DPackage('demo:chassis', { withDeckBody: true });
    const registry: DeviceRegistry = {
      async open(requested) {
        if (requested.id === chassis.lock.id && requested.integrity === chassis.lock.integrity) {
          return {
            lock: chassis.lock,
            files: Object.fromEntries(
              await Promise.all(
                Object.entries(chassis.files).map(async ([path, bytes]) => [
                  path,
                  { size: bytes.length, integrity: await sha256(new TextDecoder().decode(bytes)) },
                ]),
              ),
            ) as PackageFiles['files'],
            async read(path) {
              return Uint8Array.from(chassis.files[path]!);
            },
          };
        }
        throw new Error(`Unknown package ${requested.id}`);
      },
    };
    const evaluateDocument = vi.fn(async () => ({
      edit: { allowed: true as const },
      run: { allowed: true as const },
    }));
    const document: Scene3DDocument = {
      version: 2,
      dependencies: {
        [chassis.lock.id]: { version: chassis.lock.version, integrity: chassis.lock.integrity },
      },
      instances: [{ id: CHASSIS_ID, device: chassis.lock.id, pose: IDENTITY }],
      mounts: [],
      connections: [],
      editor: {
        camera: {
          mode: 'perspective',
          targetMm: [0, 0, 0],
          positionMm: [120, 90, 120],
          follow: true,
        },
        debugLayers: { contacts: false },
      },
    };
    const { host } = createHostElement();
    const audioWorklet = createFakeAudioWorklet();
    const wb = await createScene3DWorkbench(host, {
      document,
      registry,
      loadModule: async (source) =>
        import(
          `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
        ) as Promise<View3DModule>,
      audio: {
        context: new FakeAudioContext() as unknown as AudioContext,
        getAudioWorklet: audioWorklet.getAudioWorklet,
      },
      accessProvider: {
        evaluateDocument,
        canAddDevice: async () => ({ allowed: true }),
        onDidChange: () => ({ dispose() {} }),
      },
    });
    cleanups.push(() => {
      wb.dispose();
      audioWorklet.dispose();
    });

    // Initializes followCamera from document.editor.camera.follow without firing spurious content change
    expect(wb.getState().followCamera).toBe(true);
    expect(wb.getState().readOnly).toBe(true);
    expect(renderedNodes.lastControls?.canPersistEditor?.()).toBe(true);
    expect(evaluateDocument).toHaveBeenCalledTimes(1);

    const contentChanges: Scene3DDocument[] = [];
    const sub = wb.onDidChangeContent((doc) => contentChanges.push(doc));

    // Sidebar container toggles are session-only and must not mutate document.editor or mark dirty
    renderedNodes.lastControls?.openContainer?.('mica.objects');
    expect(wb.getState().activeContainer).toBe('mica.objects');
    expect(contentChanges).toHaveLength(0);

    // Updating editor state notifies onDidChangeContent and persists in save(), without re-running access checks
    const nextEditor: Scene3DEditorState = {
      camera: { mode: 'top', targetMm: [10, 0, 20], positionMm: [10, 260, 20], follow: false },
      screens: [
        {
          instance: CHASSIS_ID,
          screen: 'oled',
          location: 'floating',
          floatingBounds: { x: 24, y: 36, width: 300, height: 180 },
        },
      ],
      cameraPreview: {
        enabled: true,
        mode: 'single',
        camera: { instance: CHASSIS_ID, id: 'front' },
      },
      debugLayers: { contacts: false, colliders: false },
    };
    renderedNodes.lastSession?.setEditorState(nextEditor);
    expect(contentChanges).toHaveLength(1);
    expect(evaluateDocument).toHaveBeenCalledTimes(1);
    expect(JSON.parse(wb.save()).editor).toEqual(nextEditor);
    expect(wb.getState().canUndo).toBe(false);
    sub.dispose();
  });

  it('allows hiding floating simulation controls and stats via chrome options', () => {
    const viewRef = { current: null };
    const noop = () => {};
    const emptyRegistry = new ContributionRegistry({} as never, {});
    const emptyContext = {} as never;

    const defaultToolbarHtml = renderToStaticMarkup(
      createElement(Scene3DToolbar, {
        viewRef,
        running: false,
        busy: false,
        followCamera: false,
        placing: false,
        paused: false,
        timeLimit: undefined,
        timeScale: 1,
        muted: false,
        hasStartRun: true,
        hasTimeControls: false,
        hasAudio: false,
        hasWrench: false,
        hasElectricalProbe: false,
        tool: 'select',
        runTool: 'select',
        moveSnap: true,
        pathToolKind: 'magnetic',
        extraItems: [],
        registry: emptyRegistry,
        context: emptyContext,
        onStart: noop,
        onStop: noop,
        onRestart: noop,
        onPause: noop,
        onResume: noop,
        onStep: noop,
        onSetTimeScale: noop,
        onSetMuted: noop,
        onSetTool: noop,
        onSetRunTool: noop,
        onToggleMoveSnap: noop,
        onSetPathToolKind: noop,
        onReportError: noop,
      }),
    );
    expect(defaultToolbarHtml).toContain('mica-scene3d-simulation');
    expect(defaultToolbarHtml).toContain('mica-scene3d-tools');

    const hiddenToolbarHtml = renderToStaticMarkup(
      createElement(Scene3DToolbar, {
        viewRef,
        running: false,
        busy: false,
        followCamera: false,
        placing: false,
        paused: false,
        timeLimit: undefined,
        timeScale: 1,
        muted: false,
        hasStartRun: true,
        hasTimeControls: false,
        hasAudio: false,
        hasWrench: false,
        hasElectricalProbe: false,
        showSimulationControls: false,
        tool: 'select',
        runTool: 'select',
        moveSnap: true,
        pathToolKind: 'magnetic',
        extraItems: [],
        registry: emptyRegistry,
        context: emptyContext,
        onStart: noop,
        onStop: noop,
        onRestart: noop,
        onPause: noop,
        onResume: noop,
        onStep: noop,
        onSetTimeScale: noop,
        onSetMuted: noop,
        onSetTool: noop,
        onSetRunTool: noop,
        onToggleMoveSnap: noop,
        onSetPathToolKind: noop,
        onReportError: noop,
      }),
    );
    expect(hiddenToolbarHtml).not.toContain('mica-scene3d-simulation');
    expect(hiddenToolbarHtml).toContain('mica-scene3d-tools');

    const defaultBottomHtml = renderToStaticMarkup(
      createElement(Scene3DBottomBars, {
        fps: 60,
        speedText: '1.00×',
        simTimeMs: 120,
        running: true,
        paused: false,
        followCamera: false,
        onSetView: noop,
        onFit: noop,
        onToggleFollow: noop,
      }),
    );
    expect(defaultBottomHtml).toContain('mica-scene3d-stats');
    expect(defaultBottomHtml).toContain('mica-scene3d-camera');

    const hiddenBottomHtml = renderToStaticMarkup(
      createElement(Scene3DBottomBars, {
        fps: 60,
        speedText: '1.00×',
        simTimeMs: 120,
        running: true,
        paused: false,
        followCamera: false,
        showStats: false,
        onSetView: noop,
        onFit: noop,
        onToggleFollow: noop,
      }),
    );
    expect(hiddenBottomHtml).not.toContain('mica-scene3d-stats');
    expect(hiddenBottomHtml).toContain('mica-scene3d-camera');
  });

  it('replaces document via scene3d.replaceDocument with undo/redo, selection pruning, and readOnly guard', async () => {
    const chassis = await makeView3DPackage('demo:chassis', { withDeckBody: true });
    const registry: DeviceRegistry = {
      async open(requested) {
        if (requested.id === chassis.lock.id && requested.integrity === chassis.lock.integrity) {
          return {
            lock: chassis.lock,
            files: Object.fromEntries(
              await Promise.all(
                Object.entries(chassis.files).map(async ([p, bytes]) => [
                  p,
                  { size: bytes.length, integrity: await sha256(new TextDecoder().decode(bytes)) },
                ]),
              ),
            ) as PackageFiles['files'],
            async read(p) {
              return Uint8Array.from(chassis.files[p]!);
            },
          };
        }
        throw new Error(`Unknown package ${requested.id}`);
      },
    };
    const initialDoc: Scene3DDocument = {
      version: 2,
      dependencies: {
        [chassis.lock.id]: { version: chassis.lock.version, integrity: chassis.lock.integrity },
      },
      instances: [{ id: CHASSIS_ID, device: chassis.lock.id, pose: IDENTITY }],
      mounts: [],
      connections: [],
    };
    const { host } = createHostElement();
    const audioWorklet = createFakeAudioWorklet();
    const wb = await createScene3DWorkbench(host, {
      document: initialDoc,
      registry,
      loadModule: async (source) =>
        import(
          `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
        ) as Promise<View3DModule>,
      audio: {
        context: new FakeAudioContext() as unknown as AudioContext,
        getAudioWorklet: audioWorklet.getAudioWorklet,
      },
    });
    cleanups.push(() => {
      wb.dispose();
      audioWorklet.dispose();
    });

    const contentChanges: Scene3DDocument[] = [];
    const sub = wb.onDidChangeContent((doc) => contentChanges.push(doc));
    cleanups.push(() => sub.dispose());

    wb.setSelection([CHASSIS_ID]);
    expect(wb.getSelection()).toEqual([CHASSIS_ID]);

    const secondId = '33333333-3333-4333-8333-333333333333';
    const nextDoc: Scene3DDocument = {
      ...initialDoc,
      instances: [{ id: secondId, device: chassis.lock.id, name: 'Replaced', pose: IDENTITY }],
    };

    await wb.executeCommand('scene3d.replaceDocument', { document: nextDoc });
    expect(wb.getDocument().instances.map((i) => i.id)).toEqual([secondId]);
    expect(wb.getSelection()).toEqual([]);
    expect(contentChanges).toHaveLength(1);
    expect(wb.getState().canUndo).toBe(true);

    await wb.undo();
    expect(wb.getDocument().instances.map((i) => i.id)).toEqual([CHASSIS_ID]);
    expect(wb.getState().canRedo).toBe(true);

    await wb.redo();
    expect(wb.getDocument().instances.map((i) => i.id)).toEqual([secondId]);

    const roHost = createHostElement().host;
    const roWorklet = createFakeAudioWorklet();
    const roWb = await createScene3DWorkbench(roHost, {
      document: initialDoc,
      readOnly: true,
      registry,
      loadModule: async (source) =>
        import(
          `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
        ) as Promise<View3DModule>,
      audio: {
        context: new FakeAudioContext() as unknown as AudioContext,
        getAudioWorklet: roWorklet.getAudioWorklet,
      },
    });
    cleanups.push(() => {
      roWb.dispose();
      roWorklet.dispose();
    });

    await expect(
      roWb.executeCommand('scene3d.replaceDocument', { document: nextDoc }),
    ).rejects.toThrow();
  });
});
