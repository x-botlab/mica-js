import { createRpc } from '@mica-js/core/rpc';
import { loggerService } from '@mica-js/core/logging';
import { toTimePs } from '@mica-js/core';
import type {
  DeviceRegistry,
  FusedDocument,
  PackageFiles,
  UnifiedDeviceManifest,
} from '@mica-js/document/fused';
import type { ModelEvent, Value } from '@mica-js/sdk/fused';
import { compileDDL } from '@mica-js/sdk/ddl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startFusedDisplayGuest } from './display/guest';
import type { IFusedOverlaySurface } from './display/view';
import { createFusedRuntime } from './host/runtime';
import type { IFusedRuntime, IFusedWorker, IFusedWorkerFactories } from './host/types';
import { summarizeStartup } from '../../workbench/runtime/observability';
import type {
  IFusedLogRecord,
  IFusedObservabilityOptions,
  IFusedStartupSample,
} from '../../workbench/runtime/observability';
import type {
  FusedSimulationPacing,
  IFusedModelClient,
  IFusedOverlayFrame,
  IFusedView2D,
  IFusedView2DContext,
  IFusedViewInput,
} from './protocol';
import {
  FUSED_PLACEMENT_PREVIEW_ID,
  fusedHostPackageService,
  fusedHostResourceService,
  fusedSimulationService,
} from './protocol';
import { startFusedSimulationGuest } from '../../workbench/runtime/simulation/guest';
import { transferOverlayFrame, transferPresentationBytes, transferResourceBytes } from './wire';
import {
  createWorkletNode,
  FakeAudioContext,
  flush,
} from '../../../../widget/src/host/audio/test-helpers';

const DEVICE = 'test:lamp';
const INSTANCE_ID = '11111111-1111-4111-8111-111111111111';
const STEP = toTimePs(1, 'ms');

const GEOMETRY = {
  sizing: 'flexible' as const,
  bounds: { x: -1, y: -1, width: 8, height: 8 },
  bodyBounds: { x: 0, y: 0, width: 6, height: 6 },
  pins: {},
};

const MANIFEST: UnifiedDeviceManifest = {
  publisher: 'test',
  name: 'lamp',
  version: '1.0.0',
  engines: { mica: '^1.0.0' },
  displayName: 'Lamp',
  properties: { label: { type: 'string', default: 'lamp' } },
  pins: {},
  view2d: { geometry: GEOMETRY, entry: 'view.js' },
  model: {
    entry: 'model.js',
    methods: {
      setOn: { params: { type: 'boolean' }, returns: { type: 'null' } },
      getOn: { params: { type: 'null' }, returns: { type: 'boolean' } },
    },
    events: { onDidChange: { type: 'boolean' } },
  },
};

const MODEL_CODE = 'model-entry';
const VIEW_CODE = 'view-entry';

const MODEL_IR = { kind: 'device', name: 'Lamp', declarations: [] };

const cleanups: Array<() => Promise<void> | void> = [];

describe('instance audio integration', () => {
  it.each([false, true])(
    'keeps simulation available when audio is unavailable (loader failure: %s)',
    async (failLoader) => {
      const data = await fixture();
      const host = workbench();
      const diagnostics: string[] = [];
      const runtime = await createFusedRuntime({
        ...data,
        step: STEP,
        mode: 'run',
        workers: host.workers,
        onDiagnostic: (entry) => diagnostics.push(entry.code),
        ...(failLoader
          ? {
              audio: {
                context: new FakeAudioContext() as unknown as AudioContext,
                getAudioWorklet: async () => {
                  throw new Error('audio device unavailable');
                },
              },
            }
          : {}),
      });
      cleanups.push(() => runtime.dispose());
      await waitFor(() => runtime.getState().status === 'running');
      expect(runtime.getState().status).toBe('running');
      const api = host.views[0]!.context.audio;
      expect(api.state).toBe('unavailable');
      const tone = api.tone({ frequency: 440 });
      tone.stop();
      await expect(tone.ended).resolves.toEqual({ reason: 'stopped' });
      const stream = api.createStream({ sampleRate: 8000 });
      await expect(stream.write(new Float32Array(8))).resolves.toBe(false);
      stream.end();
      await expect(stream.ended).resolves.toEqual({ reason: 'finished' });
      expect(diagnostics.includes('audio/failed')).toBe(failLoader);
    },
  );

  it('isolates instance volume and clears voices and PCM across pause, reset and disposal', async () => {
    const data = await fixture();
    const second = '22222222-2222-4222-8222-222222222222';
    const document = {
      ...data.document,
      instances: [...data.document.instances, { ...data.document.instances[0]!, id: second }],
    };
    const host = workbench();
    const context = new FakeAudioContext();
    const worklet = createWorkletNode();
    cleanups.push(() => worklet.dispose());
    const runtime = await createFusedRuntime({
      document,
      registry: data.registry,
      step: STEP,
      mode: 'run',
      workers: host.workers,
      audio: {
        context: context as unknown as AudioContext,
        getAudioWorklet: async () => worklet.node as unknown as AudioWorkletNode,
      },
    });
    cleanups.push(() => runtime.dispose());
    await waitFor(() => runtime.getState().status === 'running');
    const a = host.views[0]!.context.audio;
    const b = host.views[1]!.context.audio;
    const tone = a.tone({ frequency: 480, type: 'square' });
    const stream = a.createStream({ sampleRate: 48000, bufferMs: 50, startMs: 0 });
    const samples = new Float32Array(stream.capacityFrames).fill(0.25);
    await expect(stream.write(samples)).resolves.toBe(true);
    expect(samples.buffer.byteLength).toBeGreaterThan(0);
    await expect(stream.write(new Float32Array(1))).resolves.toBe(false);
    expect(stream.bufferedFrames).toBeLessThanOrEqual(stream.capacityFrames);
    runtime.audio.setInstanceVolume(INSTANCE_ID, 0);
    const other = b.tone({ frequency: 960, type: 'square' });
    await flush();
    expect(worklet.render().left.some((sample) => sample !== 0)).toBe(true);
    other.stop();
    await flush();
    expect(worklet.render().left.every((sample) => sample === 0)).toBe(true);
    runtime.audio.setInstanceVolume(INSTANCE_ID, 1);
    await runtime.pause();
    await flush();
    const before = stream.bufferedFrames;
    expect(worklet.render().left.every((sample) => sample === 0)).toBe(true);
    expect(stream.bufferedFrames).toBe(before);
    await runtime.resume();
    await settleRun(runtime);
    await flush();
    expect(worklet.render().left.some((sample) => sample !== 0)).toBe(true);
    await runtime.reset();
    await settleRun(runtime);
    await expect(tone.ended).resolves.toEqual({ reason: 'disposed' });
    await expect(stream.ended).resolves.toEqual({ reason: 'disposed' });
    await flush();
    expect(worklet.render().left.every((sample) => sample === 0)).toBe(true);
    const last = host.views.at(-1)!.context.audio.tone({ frequency: 480 });
    await runtime.dispose();
    await expect(last.ended).resolves.toEqual({ reason: 'disposed' });
    await flush();
    expect(worklet.render().left.every((sample) => sample === 0)).toBe(true);
  });

  it('preserves browser suspension until the caller activates the context', async () => {
    const data = await fixture();
    const host = workbench();
    const context = new FakeAudioContext({ state: 'suspended' });
    const worklet = createWorkletNode();
    cleanups.push(() => worklet.dispose());
    const runtime = await createFusedRuntime({
      ...data,
      step: STEP,
      mode: 'run',
      workers: host.workers,
      audio: {
        context: context as unknown as AudioContext,
        getAudioWorklet: async () => worklet.node as unknown as AudioWorkletNode,
      },
    });
    cleanups.push(() => runtime.dispose());
    await waitFor(() => runtime.getState().status === 'running');
    const api = host.views[0]!.context.audio;
    expect(api.state).toBe('suspended');
    const states: string[] = [];
    const subscription = api.onDidChangeState((state) => states.push(state));
    context.setState('running');
    await flush();
    expect(api.state).toBe('running');
    expect(states).toEqual(['running']);
    subscription.dispose();
  });
});

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

/** JSON Canonicalization Scheme subset: sorted keys, no extra whitespace. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return JSON.stringify(value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const members = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${members.join(',')}}`;
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0'));
  return `sha256:${hex.join('')}`;
}

interface Fixture {
  readonly document: FusedDocument;
  readonly registry: DeviceRegistry;
}

async function fixture(
  manifest: UnifiedDeviceManifest = MANIFEST,
  extraFiles: Readonly<Record<string, string>> = {},
  deviceId: string = DEVICE,
): Promise<Fixture> {
  const files: Record<string, Uint8Array> = {
    'package.json': new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
    'model.js': new TextEncoder().encode(MODEL_CODE),
    'view.js': new TextEncoder().encode(VIEW_CODE),
  };
  for (const [path, content] of Object.entries(extraFiles)) {
    files[path] = new TextEncoder().encode(content);
  }
  const table: Record<string, { size: number; integrity: string }> = {};
  for (const [path, bytes] of Object.entries(files)) {
    table[path] = { size: bytes.length, integrity: await sha256(new TextDecoder().decode(bytes)) };
  }
  const integrity = await sha256(
    canonicalJson({ id: deviceId, version: manifest.version, files: table }),
  );
  const registry: DeviceRegistry = {
    async open(lock): Promise<PackageFiles> {
      if (lock.id !== deviceId) throw new Error(`unknown package ${lock.id}`);
      return {
        lock,
        files: table,
        read: async (path: string) => {
          const bytes = files[path];
          if (bytes === undefined) throw new Error(`unknown file ${path}`);
          return bytes.slice();
        },
      };
    },
  };
  const document: FusedDocument = {
    version: 2,
    dependencies: { [deviceId]: { version: manifest.version, integrity } },
    instances: [
      {
        id: INSTANCE_ID,
        device: deviceId,
        placement: { x: 0, y: 0, rotation: 0 },
        properties: {},
      },
    ],
    nodes: [],
    wires: [],
    labels: [],
    references: [],
  };
  return { document, registry };
}

interface ViewSpy {
  readonly context: IFusedView2DContext;
  readonly events: Value[];
  /** Ordered trace of factory subscriptions and the `initialize` hook. */
  readonly trace: string[];
  readonly inputs: IFusedViewInput[];
  renders: number;
  disposed: boolean;
}

interface SurfaceSpy extends IFusedOverlaySurface {
  readonly calls: string[];
}

interface Workbench {
  readonly workers: IFusedWorkerFactories;
  readonly views: ViewSpy[];
  readonly surfaces: SurfaceSpy[];
  readonly terminated: { simulation: number; display: number };
  /** Makes the next view factory call throw, to prove one broken presentation is contained. */
  failNextView: boolean;
}

function isMessagePort(value: unknown): value is MessagePort {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { readonly postMessage?: unknown }).postMessage === 'function' &&
    typeof (value as { readonly addEventListener?: unknown }).addEventListener === 'function'
  );
}

function fakeWorker(
  start: (port: MessagePort, ports: readonly MessagePort[]) => void,
): IFusedWorker {
  return {
    state: 'ready',
    ready: Promise.resolve(),
    postMessage(_message: unknown, transfer: readonly Transferable[] = []) {
      const ports = transfer.filter(isMessagePort);
      const first = ports[0];
      if (first === undefined) throw new Error('the fake worker needs an RPC port');
      start(first, ports.slice(1));
    },
    async terminate() {
      return undefined;
    },
  };
}

interface WorkbenchOptions {
  readonly makeModel?: () => unknown;
  /** Makes the model fire an event while it initializes, before any presentation initialize runs. */
  readonly initialEvent?: boolean;
  readonly modelMessageDelayMs?: number;
  /** Makes the next view factory call throw, to prove one broken presentation is contained. */
  readonly failFirstView?: boolean;
  readonly onSimulationRpcMessage?: (message: unknown, forward: () => void) => void;
}

function workbench(options: WorkbenchOptions = {}): Workbench {
  const views: ViewSpy[] = [];
  const surfaces: SurfaceSpy[] = [];
  const terminated = { simulation: 0, display: 0 };
  const state = { failNextView: options.failFirstView === true };
  const factory = (context: IFusedView2DContext): IFusedView2D => {
    if (state.failNextView) {
      state.failNextView = false;
      throw new Error('factory exploded');
    }
    const spy: ViewSpy = {
      context,
      events: [],
      trace: [],
      inputs: [],
      renders: 0,
      disposed: false,
    };
    views.push(spy);
    const subscription = context.model?.events['onDidChange']?.((event: ModelEvent<Value>) => {
      spy.events.push(event.value);
      spy.trace.push(`event:${String(event.value)}`);
    });
    return {
      initialize() {
        spy.trace.push('initialize');
      },
      renderOverlay() {
        spy.renders += 1;
      },
      input(event) {
        spy.inputs.push(event);
        void context.model?.methods['setOn']?.(true).catch(() => undefined);
      },
      dispose() {
        spy.disposed = true;
        subscription?.dispose();
      },
    };
  };
  const workers: IFusedWorkerFactories = {
    createSimulationWorker() {
      const worker = fakeWorker((port, ports) => {
        const modelPort = ports[0];
        if (modelPort !== undefined && options.modelMessageDelayMs !== undefined) {
          const postMessage = modelPort.postMessage.bind(modelPort);
          vi.spyOn(modelPort, 'postMessage').mockImplementation((...args) => {
            setTimeout(() => postMessage(...args), options.modelMessageDelayMs);
          });
        }
        if (options.onSimulationRpcMessage !== undefined) {
          const intercept = options.onSimulationRpcMessage;
          const addEventListener = port.addEventListener.bind(port);
          vi.spyOn(port, 'addEventListener').mockImplementation(((
            type: string,
            listener: EventListenerOrEventListenerObject,
            eventOptions?: boolean | AddEventListenerOptions,
          ) => {
            if (type !== 'message') {
              addEventListener(type, listener, eventOptions);
              return;
            }
            addEventListener(
              type,
              (event: Event) => {
                const forward = () => {
                  if (typeof listener === 'function') listener(event);
                  else listener.handleEvent(event);
                };
                intercept((event as MessageEvent).data, forward);
              },
              eventOptions,
            );
          }) as typeof port.addEventListener);
        }
        const guest = startFusedSimulationGuest(port, {
          ports,
          importModule: async (code) => {
            if (code !== MODEL_CODE) throw new Error(`unknown model source ${code}`);
            return (await options.makeModel?.()) ?? modelNamespace(options.initialEvent === true);
          },
        });
        cleanups.push(() => guest.dispose());
      });
      return {
        ...worker,
        async terminate(reason?: string) {
          terminated.simulation += 1;
          await worker.terminate(reason);
        },
      };
    },
    createDisplayWorker() {
      const worker = fakeWorker((port, ports) => {
        const guest = startFusedDisplayGuest(port, {
          ports,
          importModule: async (code) => {
            if (code !== VIEW_CODE) throw new Error(`unknown view source ${code}`);
            return { default: factory };
          },
          createSurface: (width, height) => {
            const surface = surfaceSpy(width, height);
            surfaces.push(surface);
            return surface;
          },
        });
        cleanups.push(() => guest.dispose());
      });
      return {
        ...worker,
        async terminate(reason?: string) {
          terminated.display += 1;
          await worker.terminate(reason);
        },
      };
    },
  };
  return {
    workers,
    views,
    surfaces,
    terminated,
    get failNextView() {
      return state.failNextView;
    },
    set failNextView(value: boolean) {
      state.failNextView = value;
    },
  };
}

function modelNamespace(initialEvent = false): unknown {
  return {
    model: MODEL_IR,
    create: (context: { readonly events: Record<string, { fire(value: unknown): void }> }) => {
      let on = false;
      if (initialEvent) {
        // Factory-phase event: it must reach factories that subscribed before the model existed.
        context.events['onDidChange']?.fire(true);
      }
      return {
        methods: {
          setOn(value: boolean) {
            on = value;
            context.events['onDidChange']?.fire(on);
            return null;
          },
          getOn() {
            return on;
          },
        },
        sync() {},
        dispose() {},
      };
    },
  };
}

function surfaceSpy(width: number, height: number): SurfaceSpy {
  const calls: string[] = [];
  const context = {
    save() {
      calls.push('save');
    },
    restore() {
      calls.push('restore');
    },
    clearRect(_x: number, _y: number, w: number, h: number) {
      calls.push(`clear:${w}x${h}`);
    },
    setTransform(a: number, _b: number, _c: number, _d: number, e: number, f: number) {
      calls.push(`transform:${a},${e},${f}`);
    },
  } as unknown as OffscreenCanvasRenderingContext2D;
  return {
    width,
    height,
    calls,
    getContext: () => context,
    // A plain object stands in for the bitmap: the host transfers a real ImageBitmap only.
    transferToImageBitmap: () => ({ width, height }) as unknown as ImageBitmap,
  };
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition was not met in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * Waits for a run session to settle on `running`.
 *
 * Entering run mode acknowledges `starting` as soon as advancement is scheduled; the first step —
 * which translates the whole boot path — lands afterwards.
 */
async function settleRun(runtime: IFusedRuntime): Promise<void> {
  if (vi.isFakeTimers()) {
    // Under fake timers the boot timer only fires when the test advances them.
    await vi.advanceTimersByTimeAsync(0);
  } else {
    await waitFor(() => runtime.getState().status !== 'starting');
  }
  expect(runtime.getState().status).toBe('running');
}

async function start(
  options: {
    readonly mode?: 'edit' | 'run';
    readonly step?: typeof STEP;
    readonly simulationPacing?: FusedSimulationPacing;
    readonly bench?: Workbench;
    readonly frames?: IFusedOverlayFrame[];
    readonly diagnostics?: unknown[];
    readonly batchExecution?: boolean;
    readonly observability?: IFusedObservabilityOptions;
    /** Waits for the run session to settle on `running`; tests asserting the boot phase pass false. */
    readonly settle?: boolean;
    readonly limits?: import('./host/types').IFusedTimeLimitOptions;
  } = {},
): Promise<{ runtime: IFusedRuntime; bench: Workbench }> {
  const bench = options.bench ?? workbench();
  const { document, registry } = await fixture();
  const runtime = await createFusedRuntime({
    document,
    registry,
    step: options.step ?? STEP,
    ...options.limits,
    ...(options.simulationPacing === undefined
      ? {}
      : { simulationPacing: options.simulationPacing }),
    mode: options.mode ?? 'edit',
    workers: bench.workers,
    ...(options.batchExecution === undefined ? {} : { batchExecution: options.batchExecution }),
    ...(options.observability === undefined ? {} : { observability: options.observability }),
    onOverlay: (frame) => options.frames?.push(frame),
    onDiagnostic: (entry) => options.diagnostics?.push(entry),
  });
  cleanups.push(() => runtime.dispose());
  // A run session acknowledges `starting` before the boot step lands; tests assert the settled state.
  if ((options.mode ?? 'edit') === 'run' && options.settle !== false) await settleRun(runtime);
  return { runtime, bench };
}

describe('fused wire hooks', () => {
  it('transfers a real overlay bitmap and leaves other members alone', () => {
    class FakeBitmap {
      close(): void {}
    }
    const scope = globalThis as { ImageBitmap?: unknown };
    const original = scope.ImageBitmap;
    scope.ImageBitmap = FakeBitmap;
    try {
      const bitmap = new FakeBitmap();
      expect(transferOverlayFrame('render', { bitmap })).toEqual([bitmap]);
      expect(transferOverlayFrame('renderPreview', { bitmap })).toEqual([bitmap]);
      expect(transferOverlayFrame('prepare', { bitmap })).toEqual([]);
      expect(transferOverlayFrame('render', undefined)).toEqual([]);
    } finally {
      if (original === undefined) delete scope.ImageBitmap;
      else scope.ImageBitmap = original;
    }
  });

  it('transfers property bytes of a temporary placement descriptor', () => {
    const bytes = new Uint8Array([1, 2]);
    expect(transferPresentationBytes('describePlacement', { props: { image: bytes } })).toEqual([
      bytes.buffer,
    ]);
  });

  it('transfers only the buffers the host copied', () => {
    const bytes = new Uint8Array([1, 2, 3]);
    expect(transferResourceBytes('readResource', bytes)).toEqual([bytes.buffer]);
    expect(transferResourceBytes('readDisk', bytes)).toEqual([bytes.buffer]);
    expect(transferResourceBytes('read', bytes)).toEqual([]);
    expect(transferResourceBytes('readResource', bytes.subarray(1))).toEqual([]);
  });
});
describe('fused runtime bridge', () => {
  it('persists binary model state across stop, restart and reopening, with retry on failure', async () => {
    const manifest: UnifiedDeviceManifest = {
      ...MANIFEST,
      properties: { image: { type: 'binary', nullable: true, default: null } },
      model: {
        entry: 'model.js',
        methods: {
          getImage: { params: { type: 'null' }, returns: { type: 'binary' } },
          setImage: { params: { type: 'binary' }, returns: { type: 'null' } },
        },
        events: { onDidImage: { type: 'binary' } },
      },
    };
    const data = await fixture(manifest);
    const eepromModel = await compileDDL('device TestEeprom(image: bytes? default none) {}');
    const seed = new Uint8Array(256).fill(0x11);
    const changed = new Uint8Array(256).fill(0x5a);
    let fail = false;
    let saved = seed;
    const writes: Uint8Array[] = [];
    const read = vi.fn(async () => saved.slice());
    const deviceStateProvider = {
      bindings: [
        {
          device: DEVICE,
          version: manifest.version,
          slot: 'eeprom',
          formatVersion: 1,
          byteLength: 256,
          property: 'image',
          method: 'getImage',
          event: 'onDidImage',
        },
      ],
      read,
      async write(_key: unknown, image: Uint8Array) {
        if (fail) throw new Error('storage unavailable');
        writes.push(image);
        saved = image.slice();
      },
    };
    const boot = async (mode: 'edit' | 'run') => {
      const host = workbench({
        makeModel: () => ({
          model: eepromModel,
          create(context: {
            readonly props: { readonly image: Uint8Array | null };
            readonly events: { readonly onDidImage: { fire(image: Uint8Array): void } };
          }) {
            let image = context.props.image?.slice() ?? new Uint8Array(256);
            context.events.onDidImage.fire(image);
            return {
              methods: {
                getImage: () => image,
                setImage(next: Uint8Array) {
                  image = next.slice();
                  context.events.onDidImage.fire(image);
                  return null;
                },
              },
              sync() {},
              dispose() {},
            };
          },
        }),
      });
      const runtime = await createFusedRuntime({
        ...data,
        step: STEP,
        mode,
        workers: host.workers,
        deviceStateProvider,
      });
      cleanups.push(() => runtime.dispose());
      return runtime;
    };
    const runtime = await boot('edit');
    await runtime.warmup();
    expect(read).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
    await runtime.prepareDisplay({ mode: 'run' });
    const model = () => runtime.getModel(INSTANCE_ID);
    expect(await model().methods['getImage']!(null)).toEqual(seed);
    expect(writes).toEqual([]);
    fail = true;
    await model().methods['setImage']!(changed);
    await expect(runtime.reset()).rejects.toMatchObject({ code: 'device-state/write-failed' });
    expect(runtime.getState().status).toBe('paused');
    expect(await model().methods['getImage']!(null)).toEqual(changed);
    fail = false;
    await runtime.pause();
    expect(writes).toEqual([changed]);
    await runtime.resume();
    await runtime.reset();
    expect(await model().methods['getImage']!(null)).toEqual(changed);
    await runtime.dispose();
    const reopened = await boot('run');
    expect(await reopened.getModel(INSTANCE_ID).methods['getImage']!(null)).toEqual(changed);
    expect(writes).toEqual([changed]);
  });

  it.each(['edit', 'run'] as const)(
    'renders static views after each %s presentation is prepared',
    async (mode) => {
      const data = await fixture();
      const second = '22222222-2222-4222-8222-222222222222';
      const frames: IFusedOverlayFrame[] = [];
      const bench = workbench();
      const makeRuntime = async (instances: typeof data.document.instances) => {
        const runtime = await createFusedRuntime({
          ...data,
          document: { ...data.document, instances },
          step: STEP,
          mode,
          workers: bench.workers,
          onOverlay: (frame) => frames.push(frame),
        });
        cleanups.push(() => runtime.dispose());
        return runtime;
      };

      let runtime = await makeRuntime(data.document.instances);
      await waitFor(() => frames.length === 1);
      expect(frames.map((frame) => frame.instanceId)).toEqual([INSTANCE_ID]);
      expect(bench.views[0]!.trace).toContain('initialize');

      await runtime.dispose();
      frames.length = 0;
      runtime = await makeRuntime([
        ...data.document.instances,
        { ...data.document.instances[0]!, id: second },
      ]);
      await waitFor(() => frames.length === 2);
      expect(frames.map((frame) => frame.instanceId)).toEqual([INSTANCE_ID, second]);

      if (mode === 'run') {
        frames.length = 0;
        await runtime.reset();
        await waitFor(() => frames.length === 2);
        expect(frames.map((frame) => frame.instanceId)).toEqual([INSTANCE_ID, second]);
      }

      await runtime.dispose();
      frames.length = 0;
      await makeRuntime([{ ...data.document.instances[0]!, id: second }]);
      await waitFor(() => frames.length === 1);
      expect(frames.map((frame) => frame.instanceId)).toEqual([second]);
    },
  );

  it.each(['edit', 'run'] as const)(
    'keeps geometry-only devices available without a presentation error in %s mode',
    async (mode) => {
      const data = await fixture({ ...MANIFEST, view2d: { geometry: GEOMETRY } });
      const bench = workbench();
      const diagnostics: string[] = [];
      const runtime = await createFusedRuntime({
        ...data,
        step: STEP,
        mode,
        workers: bench.workers,
        onDiagnostic: (entry) => diagnostics.push(entry.code),
      });
      cleanups.push(() => runtime.dispose());

      expect(runtime.display.instances[0]?.geometry).toEqual(GEOMETRY);
      expect(bench.views).toHaveLength(0);
      expect(diagnostics).toEqual([]);
      if (mode === 'run') {
        const model = runtime.getModel(INSTANCE_ID);
        await model.methods['setOn']!(true);
        expect(await model.methods['getOn']!(null)).toBe(true);
      }
    },
  );

  it('loads the batch-execution switch through the typed simulation RPC and keeps it across reset', async () => {
    const { runtime } = await start({ mode: 'run', batchExecution: true });
    expect(runtime.getState().status).toBe('running');
    await runtime.reset();
    await settleRun(runtime);
  });

  it('rejects an invalid batch-execution switch before mounting models', async () => {
    const bench = workbench();
    const { document, registry } = await fixture();
    await expect(
      createFusedRuntime({
        document,
        registry,
        step: STEP,
        mode: 'run',
        workers: bench.workers,
        batchExecution: 'on' as unknown as boolean,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CONFIGURATION' });
    expect(bench.terminated).toEqual({ simulation: 1, display: 1 });
  });

  it('prepares the edit presentation without any model', async () => {
    const { runtime, bench } = await start({ mode: 'edit' });

    expect(runtime.getState()).toEqual({ status: 'idle', simTime: 0 });
    expect(runtime.display.mode).toBe('edit');
    expect(runtime.display.instances.map((entry) => entry.instanceId)).toEqual([INSTANCE_ID]);
    const instance = runtime.display.instances[0]!;
    expect(instance.props).toEqual({ label: 'lamp' });
    expect(instance.geometry.bounds.width).toBe(8);
    expect(instance.view).toBe('view.js');
    expect(instance.methods).toEqual(['setOn', 'getOn']);
    expect(instance.events).toEqual(['onDidChange']);

    expect(bench.views).toHaveLength(1);
    expect(bench.views[0]!.context.mode).toBe('edit');
    expect(bench.views[0]!.context.model).toBeUndefined();

    await expect(runtime.resume()).rejects.toMatchObject({
      code: 'runtime/unavailable-state',
    });
    expect(() => runtime.getModel(INSTANCE_ID)).toThrowError(/not in run mode/);
  });

  it('resolves a geometry file reference before preparing the presentation', async () => {
    const manifest: UnifiedDeviceManifest = {
      ...MANIFEST,
      view2d: { geometry: 'views/geometry.json', entry: 'view.js' },
    };
    const { document, registry } = await fixture(manifest, {
      'views/geometry.json': JSON.stringify(GEOMETRY),
    });
    const bench = workbench();
    const runtime = await createFusedRuntime({
      document,
      registry,
      step: STEP,
      mode: 'edit',
      workers: bench.workers,
    });
    cleanups.push(() => runtime.dispose());

    const instance = runtime.display.instances[0]!;
    expect(instance.geometry.bounds).toEqual({ x: -1, y: -1, width: 8, height: 8 });
    expect(instance.view).toBe('view.js');
    expect(bench.views[0]!.context.geometry.bounds.width).toBe(8);
  });
  it('acknowledges the run before the boot step lands and lets a stop cancel it', async () => {
    const bench = workbench();
    const samples: IFusedStartupSample[] = [];
    const logs: IFusedLogRecord[] = [];
    const runtime = (
      await start({
        mode: 'run',
        bench,
        settle: false,
        observability: {
          performance: true,
          onSample: (sample) => samples.push(sample),
          onLog: (log) => logs.push(log),
        },
      })
    ).runtime;

    // The host is told advancement is scheduled while the boot step is still pending.
    expect(runtime.getState().status).toBe('starting');
    await runtime.pause();
    const paused = runtime.getState();
    expect(paused.status).toBe('paused');
    // The boot step is sliced, so it may have covered part of the step but never all of it.
    expect(paused.simTime).toBeLessThan(STEP);

    // The cancelled boot must not advance behind the pause.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runtime.getState()).toEqual(paused);
    expect(samples.filter(({ phase }) => phase === 'first-step')).toMatchObject([
      { outcome: 'cancelled' },
    ]);
    expect(samples.filter(({ phase }) => phase === 'workbench-startup')).toMatchObject([
      { outcome: 'cancelled' },
    ]);
    expect(logs.filter(({ code }) => code === 'runtime/start-cancelled')).toHaveLength(1);
  });

  it('correlates the guest logs and records one complete boot step per start or resume', async () => {
    const logs: IFusedLogRecord[] = [];
    const samples: IFusedStartupSample[] = [];
    const { runtime } = await start({
      mode: 'run',
      observability: {
        logLevel: 'debug',
        performance: true,
        onLog: (log) => logs.push(log),
        onSample: (sample) => samples.push(sample),
      },
    });
    const request = logs.find(({ code }) => code === 'runtime/start-requested');
    expect(request).toMatchObject({
      source: 'workbench',
      level: 'info',
      receivedAt: expect.any(Number),
      runId: expect.any(String),
    });
    expect(logs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: 'simulation',
          code: 'device/package-loaded',
          runId: request?.runId,
          fields: expect.objectContaining({ packageId: DEVICE }),
        }),
        expect.objectContaining({
          source: 'simulation',
          code: 'device/package-cache',
          fields: expect.objectContaining({ cache: 'hit' }),
        }),
        expect.objectContaining({
          source: 'simulation',
          code: 'runtime/first-step-completed',
          runId: request?.runId,
        }),
      ]),
    );
    expect(samples.filter(({ phase }) => phase === 'device-package')).toHaveLength(1);
    await runtime.pause();
    await runtime.resume();
    await settleRun(runtime);
    const steps = samples.filter(({ phase }) => phase === 'first-step');
    expect(steps).toMatchObject([
      { kind: 'start', outcome: 'success', warmup: 'not-started', runId: request?.runId },
      { kind: 'resume', outcome: 'success', sessionId: request?.sessionId },
    ]);
    expect(steps[1]?.runId).not.toBe(request?.runId);
    expect(summarizeStartup(steps)).toMatchObject([
      { kind: 'start', count: 1, p50Ms: steps[0]?.durationMs, p95Ms: steps[0]?.durationMs },
      { kind: 'resume', count: 1, maxMs: steps[1]?.durationMs },
    ]);
    await runtime.prepareDisplay({ mode: 'edit' });
    await runtime.warmup();
    await runtime.prepareDisplay({ mode: 'run' });
    await settleRun(runtime);
    expect(logs).toContainEqual(
      expect.objectContaining({ level: 'debug', code: 'runtime/warmup-completed' }),
    );
    expect(samples.filter(({ phase }) => phase === 'first-step').at(-1)).toMatchObject({
      kind: 'start',
      outcome: 'success',
      warmup: 'completed',
    });
  });

  it('reuses the verified package and the evaluated module across run sessions', async () => {
    const reads: string[] = [];
    const { document, registry } = await fixture();
    const counting: DeviceRegistry = {
      async open(lock) {
        const opened = await registry.open(lock);
        return {
          ...opened,
          read: async (path: string) => {
            reads.push(path);
            return await opened.read(path);
          },
        };
      },
    };
    const bench = workbench();
    const runtime = await createFusedRuntime({
      document,
      registry: counting,
      step: STEP,
      mode: 'run',
      workers: bench.workers,
    });
    cleanups.push(() => runtime.dispose());
    await settleRun(runtime);
    reads.length = 0;

    // 停止再运行：同一个 realm 里的下次装配不必重新校验或重新求值整个器件包。
    await runtime.prepareDisplay({ mode: 'edit' });
    await expect(runtime.prepareDisplay({ mode: 'run' })).resolves.toBeDefined();
    await settleRun(runtime);

    // 停止再运行：同一个 realm 里的下次装配复用已校验的发布与已求值的模块。
    expect(reads).toEqual([]);
  });

  it('warms the boot path in edit mode without mounting a session', async () => {
    const { runtime, bench } = await start({ mode: 'edit' });
    const viewsBefore = bench.views.length;
    const states: string[] = [];
    const subscription = runtime.onDidChangeState((state) => states.push(state.status));
    cleanups.push(() => subscription.dispose());

    await expect(runtime.warmup()).resolves.toBeUndefined();

    // 预热不属于任何会话：状态与展示都不变，用户看不到它。
    expect(runtime.getState()).toEqual({ status: 'idle', simTime: toTimePs(0, 'ps') });
    expect(states).toEqual([]);
    expect(bench.views).toHaveLength(viewsBefore);
    // 预热之后真实的运行仍然可以正常准备。
    await expect(runtime.prepareDisplay({ mode: 'run' })).resolves.toBeDefined();
    await settleRun(runtime);
  });

  it('skips warmup while a run session is mounted and rejects after dispose', async () => {
    const { runtime } = await start({ mode: 'run' });
    const before = runtime.getState();
    await expect(runtime.warmup()).resolves.toBeUndefined();
    expect(runtime.getState()).toEqual(before);

    await runtime.dispose();
    await expect(runtime.warmup()).rejects.toMatchObject({
      code: 'runtime/unavailable-state',
    });
  });

  it('mounts models and drives them from the editor and from the presentation', async () => {
    const { runtime, bench } = await start({ mode: 'run' });

    // A run session starts advancing as soon as the presentations subscribed.
    expect(runtime.getState().status).toBe('running');
    expect(runtime.getState().simTime).toBeGreaterThanOrEqual(STEP);
    const view = bench.views[0]!;
    expect(view.context.mode).toBe('run');
    const displayModel = view.context.model;
    expect(displayModel).toBeDefined();

    const hostModel = runtime.getModel(INSTANCE_ID);
    const hostEvents: Value[] = [];
    const subscription = hostModel.events['onDidChange']!((event) => hostEvents.push(event.value));
    cleanups.push(() => subscription.dispose());

    await hostModel.methods['setOn']!(true);
    expect(await hostModel.methods['getOn']!(null)).toBe(true);
    await waitFor(() => hostEvents.includes(true));

    await displayModel!.methods['setOn']!(false);
    expect(view.events).toContain(false);

    runtime.display.input(INSTANCE_ID, {
      type: 'pointerdown',
      position: { x: 1, y: 2 },
      button: 0,
      buttons: 1,
    });
    await waitFor(() => view.inputs.length === 1);
    await waitFor(() => hostEvents.includes(true));
    expect(await hostModel.methods['getOn']!(null)).toBe(true);

    await runtime.pause();
    expect(runtime.getState().status).toBe('paused');
    await runtime.step();
    expect(runtime.getState().status).toBe('paused');
  });

  it('pauses and resumes the same run session after the guest acknowledged it', async () => {
    const { runtime, bench } = await start({ mode: 'run' });
    const model = runtime.getModel(INSTANCE_ID);
    await model.methods['setOn']!(true);
    const views = bench.views.length;

    await runtime.pause();
    expect(runtime.getState().status).toBe('paused');
    const pausedAt = runtime.getState().simTime;
    // A running session advances on its own; a paused one must not.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runtime.getState()).toEqual({ status: 'paused', simTime: pausedAt });

    // Pausing keeps the session mounted: no worker, model or presentation is rebuilt.
    expect(bench.terminated).toEqual({ simulation: 0, display: 0 });
    expect(bench.views).toHaveLength(views);
    expect(bench.views[0]!.disposed).toBe(false);
    expect(await runtime.getModel(INSTANCE_ID).methods['getOn']!(null)).toBe(true);

    await runtime.step();
    expect(runtime.getState()).toEqual({ status: 'paused', simTime: pausedAt + STEP });

    await runtime.resume();
    await settleRun(runtime);
    await waitFor(() => runtime.getState().simTime > pausedAt + STEP);
    expect(bench.views).toHaveLength(views);
    expect(bench.views[0]!.disposed).toBe(false);
    expect(runtime.display.instances.map((entry) => entry.instanceId)).toEqual([INSTANCE_ID]);

    await runtime.dispose();
    expect(bench.terminated).toEqual({ simulation: 1, display: 1 });
    expect(bench.views.every((entry) => entry.disposed)).toBe(true);
  });

  it('paces continuous advancement and keeps manual steps and restart exact', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const step = toTimePs(10, 'us');
      const wall = toTimePs(40, 'ms');
      const { runtime } = await start({ mode: 'run', simulationPacing: 'realtime', step });
      expect(runtime.getState()).toEqual({ status: 'running', simTime: step });
      await expect(runtime.step()).rejects.toMatchObject({ code: 'runtime/unavailable-state' });
      const onState = vi.fn();
      const subscription = runtime.onDidChangeState(onState);
      cleanups.push(() => subscription.dispose());

      await vi.advanceTimersByTimeAsync(3);
      expect(runtime.getState().simTime).toBe(step);
      await vi.advanceTimersByTimeAsync(37);
      await runtime.pause();
      expect(runtime.getState()).toEqual({ status: 'paused', simTime: step + wall });
      // Each timer publishes a slice of fixed steps, so even 4,000 steps produce few RPC events.
      expect(onState.mock.calls.length).toBeLessThan(40);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(runtime.getState()).toEqual({ status: 'paused', simTime: step + wall });
      await runtime.step();
      expect(runtime.getState()).toEqual({ status: 'paused', simTime: 2 * step + wall });
      await runtime.resume();
      await settleRun(runtime);
      expect(runtime.getState()).toEqual({ status: 'running', simTime: 3 * step + wall });

      await vi.advanceTimersByTimeAsync(2);
      await runtime.reset();
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.getState()).toEqual({ status: 'running', simTime: step });
      await vi.advanceTimersByTimeAsync(2);
      expect(runtime.getState().simTime).toBe(step);
      await vi.advanceTimersByTimeAsync(38);
      await runtime.pause();
      expect(runtime.getState()).toEqual({ status: 'paused', simTime: step + wall });
      await runtime.dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves the live document on start and restart, never on warmup or resume', async () => {
    const cap = toTimePs(13, 'ps');
    const resolveMaxVirtualTimePs = vi.fn(async (doc: FusedDocument) => {
      expect(doc.instances.length).toBeGreaterThan(0);
      return cap;
    });
    const onTimeLimitReached = vi.fn();
    const { runtime } = await start({ limits: { resolveMaxVirtualTimePs, onTimeLimitReached } });
    await runtime.warmup();
    expect(resolveMaxVirtualTimePs).not.toHaveBeenCalled();
    await runtime.prepareDisplay({ mode: 'run' });
    await waitFor(() => onTimeLimitReached.mock.calls.length === 1);
    expect(runtime.getState()).toEqual({ status: 'paused', simTime: cap, maxVirtualTimePs: cap });
    expect(onTimeLimitReached).toHaveBeenCalledWith({ nowPs: cap, maxVirtualTimePs: cap });
    await runtime.resume();
    await runtime.step();
    await runtime.debug.continue();
    expect(runtime.getState().simTime).toBe(cap);
    expect(onTimeLimitReached).toHaveBeenCalledTimes(1);
    expect(resolveMaxVirtualTimePs).toHaveBeenCalledTimes(1);
    resolveMaxVirtualTimePs.mockResolvedValue(toTimePs(0, 'ps'));
    await runtime.reset();
    await runtime.reset();
    expect(runtime.getState()).toEqual({ status: 'paused', simTime: 0, maxVirtualTimePs: 0 });
    expect(onTimeLimitReached).toHaveBeenCalledTimes(3);
    expect(resolveMaxVirtualTimePs).toHaveBeenCalledTimes(3);
  });

  it('clips a partial final step in realtime and paused runs and drains timers', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const step = toTimePs(10, 'us');
      const cap = toTimePs(25, 'us');
      const onTimeLimitReached = vi.fn();
      const { runtime } = await start({
        mode: 'run',
        step,
        simulationPacing: 'realtime',
        limits: { resolveMaxVirtualTimePs: async () => cap, onTimeLimitReached },
      });
      await runtime.pause();
      await runtime.step();
      expect(runtime.getState().simTime).toBe(2 * step);
      await runtime.step();
      expect(runtime.getState().simTime).toBe(cap);
      await runtime.reset();
      await vi.advanceTimersByTimeAsync(50);
      expect(runtime.getState()).toEqual({ status: 'paused', simTime: cap, maxVirtualTimePs: cap });
      expect(onTimeLimitReached).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps pause a no-op outside a run session', async () => {
    const { runtime } = await start({ mode: 'edit' });
    await expect(runtime.pause()).resolves.toBeUndefined();
    expect(runtime.getState()).toEqual({ status: 'idle', simTime: 0 });
  });

  it('renders overlays in edit mode without a model', async () => {
    const frames: IFusedOverlayFrame[] = [];
    const { runtime, bench } = await start({ mode: 'edit', frames });

    await waitFor(() => frames.length === 1);
    const frame = await runtime.display.render(INSTANCE_ID, { width: 8, height: 8, scale: 1 });
    expect(frame).toMatchObject({ instanceId: INSTANCE_ID, generation: 2 });
    expect(frames).toHaveLength(2);
    expect(bench.views[0]!.context.model).toBeUndefined();
    expect(bench.views[0]!.renders).toBe(2);
  });

  it('renders a temporary placement entry without adding it to the document', async () => {
    const data = await fixture();
    const bench = workbench();
    const frames: IFusedOverlayFrame[] = [];
    const runtime = await createFusedRuntime({
      document: { ...data.document, instances: [] },
      registry: data.registry,
      step: STEP,
      mode: 'edit',
      workers: bench.workers,
      onOverlay: (frame) => frames.push(frame),
    });
    cleanups.push(() => runtime.dispose());
    const dependency = data.document.dependencies[DEVICE]!;

    await runtime.preparePlacementPreview({
      id: DEVICE,
      version: dependency.version,
      integrity: dependency.integrity,
    });

    expect(frames).toHaveLength(1);
    expect(frames[0]?.instanceId).toBe(FUSED_PLACEMENT_PREVIEW_ID);
    expect(runtime.display.instances).toEqual([]);
    expect(bench.views[0]?.context.mode).toBe('edit');
    expect(bench.views[0]?.context.model).toBeUndefined();
    expect(bench.views[0]?.trace).toEqual(['initialize']);
    expect(bench.views[0]?.renders).toBe(1);

    await runtime.releasePlacementPreview();
    expect(bench.views[0]?.disposed).toBe(true);
  });

  it('switches temporary placement previews across different devices in the same edit runtime', async () => {
    const secondId = 'test:panel';
    const secondManifest: UnifiedDeviceManifest = {
      ...MANIFEST,
      name: 'panel',
      displayName: 'Panel',
      view2d: {
        geometry: {
          sizing: 'flexible',
          bounds: { x: 0, y: 0, width: 14, height: 10 },
          bodyBounds: { x: 0, y: 0, width: 14, height: 10 },
          pins: {},
        },
        entry: 'view.js',
      },
    };
    const first = await fixture();
    const second = await fixture(secondManifest, {}, secondId);
    const registry: DeviceRegistry = {
      open: (lock) =>
        lock.id === secondId ? second.registry.open(lock) : first.registry.open(lock),
    };
    const bench = workbench();
    const frames: IFusedOverlayFrame[] = [];
    const runtime = await createFusedRuntime({
      document: { ...first.document, instances: [] },
      registry,
      step: STEP,
      mode: 'edit',
      workers: bench.workers,
      measure: (instance) => ({
        width: instance.geometry.bounds.width * 2,
        height: instance.geometry.bounds.height * 2,
        scale: 2,
      }),
      onOverlay: (frame) => frames.push(frame),
    });
    cleanups.push(() => runtime.dispose());

    const depA = first.document.dependencies[DEVICE]!;
    const depB = second.document.dependencies[secondId]!;

    await runtime.preparePlacementPreview({
      id: DEVICE,
      version: depA.version,
      integrity: depA.integrity,
    });
    await runtime.releasePlacementPreview();
    await runtime.preparePlacementPreview({
      id: secondId,
      version: depB.version,
      integrity: depB.integrity,
    });

    expect(frames).toHaveLength(2);
    expect(frames[0]).toMatchObject({
      instanceId: FUSED_PLACEMENT_PREVIEW_ID,
      width: 16,
      height: 16,
      scale: 2,
    });
    expect(frames[1]).toMatchObject({
      instanceId: FUSED_PLACEMENT_PREVIEW_ID,
      width: 28,
      height: 20,
      scale: 2,
    });
    expect(bench.views[0]?.disposed).toBe(true);
    expect(bench.views[1]?.disposed).toBe(false);
  });

  it('prepares placement previews and disposes edit mode even when the simulation worker is unresponsive during warmup', async () => {
    const secondId = 'test:panel';
    const secondManifest: UnifiedDeviceManifest = {
      ...MANIFEST,
      name: 'panel',
      displayName: 'Panel',
      view2d: {
        geometry: {
          sizing: 'flexible',
          bounds: { x: 0, y: 0, width: 12, height: 6 },
          bodyBounds: { x: 0, y: 0, width: 12, height: 6 },
          pins: {},
        },
        entry: 'view.js',
      },
    };
    const first = await fixture();
    const second = await fixture(secondManifest, {}, secondId);
    const registry: DeviceRegistry = {
      open: (lock) =>
        lock.id === secondId ? second.registry.open(lock) : first.registry.open(lock),
    };
    let freezeSimulationReplies = false;
    const bench = workbench({
      onSimulationRpcMessage: (message, forward) => {
        if (
          freezeSimulationReplies &&
          typeof message === 'object' &&
          message !== null &&
          (message as { readonly kind?: string }).kind === 'call'
        ) {
          // 模拟仿真 worker 正在同步阻塞 warmup，不再响应任何 RPC（含 describePlacement/dispose）。
          return;
        }
        forward();
      },
    });
    const frames: IFusedOverlayFrame[] = [];
    const runtime = await createFusedRuntime({
      document: first.document,
      registry,
      step: STEP,
      mode: 'edit',
      workers: bench.workers,
      onOverlay: (frame) => frames.push(frame),
    });
    cleanups.push(() => runtime.dispose());

    const warmupPromise = runtime.warmup();
    freezeSimulationReplies = true;

    const depB = second.document.dependencies[secondId]!;
    await runtime.preparePlacementPreview({
      id: secondId,
      version: depB.version,
      integrity: depB.integrity,
    });

    expect(frames.at(-1)?.instanceId).toBe(FUSED_PLACEMENT_PREVIEW_ID);
    await expect(runtime.dispose()).resolves.toBeUndefined();
    await expect(warmupPromise).rejects.toThrow();
  });

  it('cancels an in-flight warmup via cancelWarmup without blocking', async () => {
    const data = await fixture();
    const logs: IFusedLogRecord[] = [];
    let stepsObserved = 0;
    let modelGateStarted = false;
    let releaseModel: (() => void) | undefined;
    const modelGate = new Promise<void>((resolve) => {
      releaseModel = resolve;
    });
    const bench = workbench({
      makeModel: async () => {
        modelGateStarted = true;
        await modelGate;
        return {
          model: MODEL_IR,
          create: () => ({
            methods: { setOn() {}, getOn: () => false },
            sync() {
              stepsObserved += 1;
            },
            dispose() {},
          }),
        };
      },
    });
    const runtime = await createFusedRuntime({
      ...data,
      step: STEP,
      mode: 'edit',
      workers: bench.workers,
      observability: {
        logLevel: 'debug',
        onLog: (entry) => logs.push(entry),
      },
    });
    cleanups.push(() => runtime.dispose());

    const pendingWarmup = runtime.warmup();
    await waitFor(() => modelGateStarted);
    runtime.cancelWarmup();
    await flush();
    releaseModel?.();
    await pendingWarmup;

    expect(stepsObserved).toBe(0);
    expect(logs).toContainEqual(
      expect.objectContaining({ level: 'debug', code: 'runtime/warmup-cancelled' }),
    );
  });

  it('cancels an in-flight warmup when simulation describePlacement is called directly', async () => {
    const data = await fixture();
    const channel = new MessageChannel();
    let modelGateStarted = false;
    let releaseModel: (() => void) | undefined;
    const modelGate = new Promise<void>((resolve) => {
      releaseModel = resolve;
    });
    const guest = startFusedSimulationGuest(channel.port2, {
      importModule: async () => {
        modelGateStarted = true;
        await modelGate;
        return modelNamespace();
      },
    });
    const hostRpc = createRpc(channel.port1);
    cleanups.push(async () => {
      hostRpc.dispose();
      await guest.dispose();
    });
    hostRpc.register(fusedHostPackageService, {
      async open(lock) {
        const files = await data.registry.open(lock);
        return { lock: files.lock, files: files.files };
      },
      async read(lock, path) {
        const files = await data.registry.open(lock);
        return files.read(path);
      },
    });
    hostRpc.register(fusedHostResourceService, {
      async readResource() {
        return new Uint8Array();
      },
      async readDisk() {
        return new Uint8Array();
      },
      async writeDisk() {},
      async resolveProgramProject() {
        throw new Error('unused');
      },
    });
    const logs: Array<{ readonly code?: string; readonly level?: string }> = [];
    hostRpc.register(loggerService, {
      write(record) {
        logs.push(record);
      },
    });
    const simulation = hostRpc.getProxy(fusedSimulationService);

    await simulation.prepare({ document: data.document, mode: 'edit' });
    const pendingWarmup = simulation.warmup({
      document: data.document,
      step: STEP,
      observation: { debug: true, performance: false },
    });
    await waitFor(() => modelGateStarted);

    const dep = data.document.dependencies[DEVICE]!;
    const described = await simulation.describePlacement({
      id: DEVICE,
      version: dep.version,
      integrity: dep.integrity,
    });
    expect(described?.instanceId).toBe(FUSED_PLACEMENT_PREVIEW_ID);

    releaseModel?.();
    await expect(pendingWarmup).resolves.toBeUndefined();
    expect(logs).toContainEqual(
      expect.objectContaining({ level: 'debug', code: 'runtime/warmup-cancelled' }),
    );
  });

  it('slices long-step warmups to at most 250 us and logs a warning when warmup exceeds the budget', async () => {
    const data = await fixture();
    let syncCalls = 0;
    const bench = workbench({
      makeModel: () => ({
        model: MODEL_IR,
        create: () => ({
          methods: { setOn() {}, getOn: () => false },
          sync() {
            syncCalls += 1;
          },
          dispose() {},
        }),
      }),
    });
    const logs: IFusedLogRecord[] = [];
    const runtime = await createFusedRuntime({
      ...data,
      step: toTimePs(10, 'ms'),
      mode: 'edit',
      workers: bench.workers,
      observability: {
        logLevel: 'info',
        onLog: (entry) => logs.push(entry),
      },
    });
    cleanups.push(() => runtime.dispose());

    syncCalls = 0;
    await runtime.warmup();
    // 10 ms / 250 us = 40 slices.
    expect(syncCalls).toBe(40);
    expect(logs).toEqual([]);

    let elapsed = 0;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => {
      if (syncCalls > 0) elapsed = 35_000;
      return elapsed;
    });
    try {
      const data2 = await fixture();
      syncCalls = 0;
      const runtime2 = await createFusedRuntime({
        ...data2,
        step: toTimePs(10, 'ms'),
        mode: 'edit',
        workers: bench.workers,
        observability: {
          logLevel: 'info',
          onLog: (entry) => logs.push(entry),
        },
      });
      cleanups.push(() => runtime2.dispose());

      syncCalls = 0;
      await runtime2.warmup();
      expect(syncCalls).toBeLessThan(40);
      expect(logs).toContainEqual(
        expect.objectContaining({ level: 'warn', code: 'runtime/warmup-timed-out' }),
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('renders overlays with the local transform and drops superseded frames', async () => {
    const frames: IFusedOverlayFrame[] = [];
    const { runtime, bench } = await start({ mode: 'run', frames });

    await waitFor(() => frames.length === 1);
    const frame = await runtime.display.render(INSTANCE_ID, {
      width: 16,
      height: 16,
      scale: 2,
    });
    expect(frame).toMatchObject({
      instanceId: INSTANCE_ID,
      width: 16,
      height: 16,
      scale: 2,
      generation: 2,
    });
    expect(frames).toHaveLength(2);
    const calls = bench.surfaces.at(-1)!.calls;
    expect(calls).toContain('save');
    expect(calls).toContain('clear:16x16');
    // Local origin (-1, -1) at two device pixels per unit.
    expect(calls).toContain('transform:2,2,2');
    expect(calls).toContain('restore');

    const [superseded, latest] = await Promise.all([
      runtime.display.render(INSTANCE_ID, { width: 16, height: 16, scale: 2 }),
      runtime.display.render(INSTANCE_ID, { width: 16, height: 16, scale: 2 }),
    ]);
    expect(superseded).toBeUndefined();
    expect(latest?.generation).toBe(4);
    expect(frames.map((entry) => entry.generation)).toEqual([1, 2, 4]);
  });

  it('repaints when a presentation asks for it', async () => {
    const frames: IFusedOverlayFrame[] = [];
    const bench = workbench();
    const view = bench.workers.createDisplayWorker;
    await start({ mode: 'run', bench, frames });
    expect(view).toBeDefined();

    await waitFor(() => frames.length === 1);
    const spy = bench.views[0]!;
    spy.context.invalidate();
    await waitFor(() => frames.length === 2);
    expect(frames[1]!.instanceId).toBe(INSTANCE_ID);
  });

  it('switches modes by releasing and rebuilding models and presentations', async () => {
    const { runtime, bench } = await start({ mode: 'run' });
    expect(runtime.display.instances).toHaveLength(1);

    await runtime.prepareDisplay({ mode: 'edit' });
    expect(runtime.display.mode).toBe('edit');
    expect(runtime.getState()).toEqual({ status: 'idle', simTime: 0 });
    expect(bench.views[0]!.disposed).toBe(true);
    expect(bench.views[1]!.context.model).toBeUndefined();
    expect(() => runtime.getModel(INSTANCE_ID)).toThrowError(/not in run mode/);

    await runtime.prepareDisplay({ mode: 'run' });
    expect(runtime.display.mode).toBe('run');
    expect(bench.views[2]!.context.model).toBeDefined();
    expect(runtime.display.instances.map((entry) => entry.instanceId)).toEqual([INSTANCE_ID]);
  });

  it('verifies packages and mounts models without WebCrypto, as in the sandbox', async () => {
    // Digests of the fixture are computed with the real WebCrypto before the sandbox condition.
    const { document, registry } = await fixture();
    const bench = workbench();
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    // An opaque-origin sandbox worker exposes no `crypto.subtle` at all.
    Object.defineProperty(globalThis, 'crypto', { value: {}, configurable: true });
    try {
      const runtime = await createFusedRuntime({
        document,
        registry,
        step: STEP,
        mode: 'run',
        workers: bench.workers,
      });
      cleanups.push(() => runtime.dispose());
      await waitFor(() => runtime.getState().status === 'running');

      expect(runtime.display.instances).toHaveLength(1);
      expect(runtime.getState().status).toBe('running');
      const model = runtime.getModel(INSTANCE_ID);
      await model.methods['setOn']!(true);
      expect(await model.methods['getOn']!(null)).toBe(true);
    } finally {
      if (descriptor === undefined) {
        delete (globalThis as { crypto?: unknown }).crypto;
      } else {
        Object.defineProperty(globalThis, 'crypto', descriptor);
      }
    }
  });

  it.each([0, 25])(
    'delivers initial model events before initialize with model lane delay %s',
    async (modelMessageDelayMs) => {
      const bench = workbench({ initialEvent: true, modelMessageDelayMs });
      const { runtime } = await start({ mode: 'run', bench });

      expect(runtime.getState().status).toBe('running');
      const view = bench.views[0]!;
      // The subscription was registered by the factory, before the models existed.
      expect(view.events).toEqual([true]);
      // Initial events precede the author initialize hook (RFC 0025 startup barrier).
      expect(view.trace).toEqual(['event:true', 'initialize']);

      await runtime.reset();
      expect(bench.views.at(-1)!.trace).toEqual(['event:true', 'initialize']);
    },
  );

  it('rebuilds models and presentation on reset', async () => {
    const { runtime, bench } = await start({ mode: 'run' });
    const model = runtime.getModel(INSTANCE_ID);
    await model.methods['setOn']!(true);
    expect(await model.methods['getOn']!(null)).toBe(true);

    await runtime.reset();

    expect(bench.views[0]!.disposed).toBe(true);
    expect(bench.views).toHaveLength(2);
    expect(bench.views[1]!.context.model).toBeDefined();
    expect(await runtime.getModel(INSTANCE_ID).methods['getOn']!(null)).toBe(false);
    await settleRun(runtime);
  });
  it('contains a broken presentation as a diagnostic', async () => {
    const diagnostics: Array<{ code: string; instanceId?: string }> = [];
    const bench = workbench();
    bench.failNextView = true;
    const { document, registry } = await fixture();
    const runtime = await createFusedRuntime({
      document,
      registry,
      step: STEP,
      mode: 'edit',
      workers: bench.workers,
      onDiagnostic: (entry) => diagnostics.push(entry),
    });
    cleanups.push(() => runtime.dispose());

    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: 'runtime/presentation-failed', instanceId: INSTANCE_ID }),
    );
    expect(bench.views).toHaveLength(0);
    expect(runtime.display.instances).toHaveLength(1);
    expect(
      await runtime.display.render(INSTANCE_ID, { width: 8, height: 8, scale: 1 }),
    ).toBeUndefined();
  });

  it('releases both workers once and rejects late calls', async () => {
    const { runtime, bench } = await start({ mode: 'run' });
    const model: IFusedModelClient = runtime.getModel(INSTANCE_ID);

    await runtime.dispose();
    await runtime.dispose();

    expect(bench.terminated).toEqual({ simulation: 1, display: 1 });
    expect(bench.views[0]!.disposed).toBe(true);
    await expect(runtime.step()).rejects.toMatchObject({
      code: 'runtime/unavailable-state',
    });
    await expect(model.methods['getOn']!(null)).rejects.toMatchObject({
      code: 'model/disconnected',
    });
  });
});
