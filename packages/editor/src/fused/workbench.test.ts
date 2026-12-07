import type {
  DeviceLock,
  FusedDocument,
  PackageFiles,
  UnifiedDeviceManifest,
} from '@mica-js/document/fused';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockCreateFusedRuntime } = vi.hoisted(() => ({
  mockCreateFusedRuntime: vi.fn(),
}));

vi.mock('react-dom/client', () => ({
  createRoot: () => ({
    render() {},
    unmount() {},
  }),
}));

vi.mock('react-dom', () => ({
  flushSync: (fn: () => void) => fn(),
}));

vi.mock('./parts/workbench-part', () => ({
  WorkbenchPart: () => null,
}));

vi.mock('./runtime', () => ({
  createFusedRuntime: mockCreateFusedRuntime,
}));

import type { IFusedRuntime, IFusedRuntimeOptions } from './runtime';
import { FUSED_PLACEMENT_PREVIEW_ID } from './runtime/protocol';
import { createWorkbench } from './workbench';
import type { IWorkbench, IWorkbenchDiagnostic, IWorkbenchOptions } from './types';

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

interface PackageSpec {
  readonly lock: DeviceLock;
  readonly manifest: UnifiedDeviceManifest;
  readonly files: Record<string, Uint8Array>;
  readonly table: Record<string, { size: number; integrity: string }>;
}

async function makeDevicePackage(
  id: string,
  bounds: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  },
): Promise<PackageSpec> {
  const [publisher, name] = id.split(':') as [string, string];
  const manifest: UnifiedDeviceManifest = {
    publisher,
    name,
    version: '1.0.0',
    engines: { mica: '^1.0.0' },
    displayName: name,
    properties: {},
    pins: {},
    view2d: {
      geometry: {
        sizing: 'flexible',
        bounds,
        bodyBounds: bounds,
        pins: {},
      },
      entry: 'view.js',
    },
  };
  const files: Record<string, Uint8Array> = {
    'package.json': new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
    'view.js': new TextEncoder().encode('export default () => ({});'),
  };
  const table: Record<string, { size: number; integrity: string }> = {};
  for (const [path, bytes] of Object.entries(files)) {
    table[path] = { size: bytes.length, integrity: await sha256(new TextDecoder().decode(bytes)) };
  }
  const integrity = await sha256(canonicalJson({ id, version: manifest.version, files: table }));
  return {
    lock: { id, version: manifest.version, integrity },
    manifest,
    files,
    table,
  };
}

function emptyDocument(): FusedDocument {
  return {
    version: 2,
    dependencies: {},
    instances: [],
    nodes: [],
    wires: [],
    labels: [],
    references: [],
  };
}

function stubElement(): HTMLElement {
  return {
    style: { cssText: '', position: '' },
    clientWidth: 1024,
    clientHeight: 768,
    ownerDocument: {
      addEventListener() {},
    },
    append() {},
    remove() {},
    querySelector() {
      return null;
    },
  } as unknown as HTMLElement;
}

interface FakeRuntimeEntry {
  readonly options: IFusedRuntimeOptions;
  readonly runtime: IFusedRuntime;
  readonly preparePlacementPreview: ReturnType<typeof vi.fn>;
  readonly releasePlacementPreview: ReturnType<typeof vi.fn>;
  readonly prepareDisplay: ReturnType<typeof vi.fn>;
  readonly warmup: ReturnType<typeof vi.fn>;
  readonly cancelWarmup: ReturnType<typeof vi.fn>;
  readonly dispose: ReturnType<typeof vi.fn>;
}

function createFakeRuntime(
  options: IFusedRuntimeOptions,
  overrides: {
    readonly preparePlacementPreview?: (lock: DeviceLock) => Promise<void>;
    readonly prepareDisplay?: IFusedRuntime['prepareDisplay'];
    readonly warmup?: () => Promise<void>;
    readonly cancelWarmup?: () => void;
  } = {},
): FakeRuntimeEntry {
  const preparePlacementPreview = vi.fn(
    overrides.preparePlacementPreview ?? (async () => undefined),
  );
  const releasePlacementPreview = vi.fn(async () => undefined);
  const prepareDisplay = vi.fn(overrides.prepareDisplay ?? (async () => []));
  const warmup = vi.fn(overrides.warmup ?? (async () => undefined));
  const cancelWarmup = vi.fn(overrides.cancelWarmup ?? (() => undefined));
  const dispose = vi.fn(async () => undefined);
  const runtime: IFusedRuntime = {
    audio: {
      state: 'unavailable',
      suspend() {},
      resume() {},
      setMuted() {},
      setInstanceVolume() {},
    },
    getState: () => ({ status: 'idle', simTime: 0 as never }),
    onDidChangeState: () => ({ dispose() {} }),
    onDidReportDiagnostic: () => ({ dispose() {} }),
    onDidRenderOverlay: () => ({ dispose() {} }),
    getModel: () => {
      throw new Error('unavailable');
    },
    display: {
      mode: options.mode ?? 'edit',
      instances: [],
      onDidInvalidate: () => ({ dispose() {} }),
      render: async () => undefined,
      input() {},
      invalidate() {},
      dispose: async () => undefined,
    },
    preparePlacementPreview,
    renderPlacementPreview: async () => undefined,
    releasePlacementPreview,
    prepareDisplay,
    warmup,
    cancelWarmup,
    resume: async () => undefined,
    pause: async () => undefined,
    step: async () => undefined,
    reset: async () => undefined,
    dispose,
  };
  return {
    options,
    runtime,
    preparePlacementPreview,
    releasePlacementPreview,
    prepareDisplay,
    warmup,
    cancelWarmup,
    dispose,
  };
}

const cleanups: Array<() => Promise<void> | void> = [];
let originalDocument: unknown;
let originalCss: unknown;
let originalLocation: unknown;

beforeEach(() => {
  mockCreateFusedRuntime.mockReset();
  originalDocument = (globalThis as Record<string, unknown>)['document'];
  originalCss = (globalThis as Record<string, unknown>)['CSS'];
  originalLocation = (globalThis as Record<string, unknown>)['location'];
  (globalThis as Record<string, unknown>)['document'] = {
    createElement: () => stubElement(),
  };
  (globalThis as Record<string, unknown>)['CSS'] = {
    supports: () => true,
  };
  (globalThis as Record<string, unknown>)['location'] = {
    origin: 'https://editor.example.invalid',
  };
});

afterEach(async () => {
  vi.useRealTimers();
  while (cleanups.length > 0) await cleanups.pop()!();
  if (originalDocument === undefined) {
    delete (globalThis as Record<string, unknown>)['document'];
  } else {
    (globalThis as Record<string, unknown>)['document'] = originalDocument;
  }
  if (originalCss === undefined) {
    delete (globalThis as Record<string, unknown>)['CSS'];
  } else {
    (globalThis as Record<string, unknown>)['CSS'] = originalCss;
  }
  if (originalLocation === undefined) {
    delete (globalThis as Record<string, unknown>)['location'];
  } else {
    (globalThis as Record<string, unknown>)['location'] = originalLocation;
  }
});

async function openTestWorkbench(
  specs: readonly PackageSpec[],
  overrides: Partial<IWorkbenchOptions> = {},
): Promise<{
  readonly workbench: IWorkbench;
  readonly diagnostics: IWorkbenchDiagnostic[];
}> {
  const byKey = new Map<string, PackageSpec>(
    specs.map((spec) => [`${spec.lock.id}@${spec.lock.version}#${spec.lock.integrity}`, spec]),
  );
  const diagnostics: IWorkbenchDiagnostic[] = [];
  const wb = await createWorkbench({
    container: stubElement(),
    document: emptyDocument(),
    viewBaseUrlTemplate: 'https://${id}.example.invalid/',
    deviceProvider: {
      async open(lock): Promise<PackageFiles> {
        const spec = byKey.get(`${lock.id}@${lock.version}#${lock.integrity}`);
        if (spec === undefined) throw new Error(`Unknown package ${lock.id}`);
        return {
          lock: spec.lock,
          files: spec.table,
          read: async (path: string) => {
            const bytes = spec.files[path];
            if (bytes === undefined) throw new Error(`Missing file ${path}`);
            return bytes.slice();
          },
        };
      },
    },
    ...overrides,
  });
  wb.onDidReportDiagnostic((entry) => diagnostics.push(entry));
  cleanups.push(() => wb.dispose());
  return { workbench: wb, diagnostics };
}

describe('fused workbench placement and warmup (#406, #407)', () => {
  it('measures preview instances from presentation geometry when switching devices in one edit runtime (#406)', async () => {
    const devA = await makeDevicePackage('test:dev-a', { x: 0, y: 0, width: 10, height: 8 });
    const devB = await makeDevicePackage('test:dev-b', { x: -2, y: -1, width: 16, height: 12 });
    const created: FakeRuntimeEntry[] = [];
    mockCreateFusedRuntime.mockImplementation(async (options: IFusedRuntimeOptions) => {
      const entry = createFakeRuntime(options, {
        preparePlacementPreview: async (lock) => {
          const spec = lock.id === devA.lock.id ? devA : devB;
          const geometry = spec.manifest.view2d!.geometry;
          if (typeof geometry === 'string') throw new Error('unexpected string geometry');
          options.measure?.({
            instanceId: FUSED_PLACEMENT_PREVIEW_ID,
            device: lock.id,
            lock,
            geometry,
            view: 'view.js',
            props: {},
            methods: [],
            events: [],
          });
        },
      });
      created.push(entry);
      return entry.runtime;
    });

    const { workbench, diagnostics } = await openTestWorkbench([devA, devB]);
    await workbench.executeCommand('device.place', { device: devA.lock });
    await workbench.executeCommand('canvas.setTool', { tool: 'select' });
    await workbench.executeCommand('device.place', { device: devB.lock });

    expect(created).toHaveLength(1);
    expect(created[0]!.preparePlacementPreview).toHaveBeenCalledTimes(2);
    expect(diagnostics).toEqual([]);
  });

  it('cancels scheduled and in-flight warmup when placing a device after landing one (#407)', async () => {
    const devA = await makeDevicePackage('test:dev-a', { x: 0, y: 0, width: 10, height: 8 });
    const devB = await makeDevicePackage('test:dev-b', { x: 0, y: 0, width: 14, height: 10 });
    const created: FakeRuntimeEntry[] = [];
    mockCreateFusedRuntime.mockImplementation(async (options: IFusedRuntimeOptions) => {
      const entry = createFakeRuntime(options);
      created.push(entry);
      return entry.runtime;
    });

    const { workbench } = await openTestWorkbench([devA, devB]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await workbench.executeCommand('device.add', {
      device: devA.lock,
      placement: { x: 0, y: 0, rotation: 0, width: 10, height: 8 },
    });
    // Flush refreshPresentation() microtasks so edit runtime is created and warmupTimer is scheduled.
    await vi.advanceTimersByTimeAsync(0);
    expect(created).toHaveLength(1);
    expect(created[0]!.warmup).not.toHaveBeenCalled();

    // Place device B before the 1.2 s warmup timer fires: scheduled warmup must be cancelled.
    await workbench.executeCommand('device.place', { device: devB.lock });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(created[0]!.cancelWarmup).toHaveBeenCalledTimes(1);
    expect(created[0]!.warmup).not.toHaveBeenCalled();

    // Cancel placement, advance past WARMUP_DELAY_MS so warmup fires, then place again.
    await workbench.executeCommand('canvas.setTool', { tool: 'select' });
    await workbench.executeCommand('device.move', {
      instanceId: workbench.getDocument().instances[0]!.id,
      position: { x: 10, y: 10 },
    });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(created[0]!.warmup).toHaveBeenCalledTimes(1);

    await workbench.executeCommand('device.place', { device: devB.lock });
    expect(created[0]!.cancelWarmup).toHaveBeenCalledTimes(2);
  });

  it('settles device.place with a diagnostic when placement preview hangs (#407)', async () => {
    const devA = await makeDevicePackage('test:dev-a', { x: 0, y: 0, width: 10, height: 8 });
    const created: FakeRuntimeEntry[] = [];
    let markPreviewStarted: (() => void) | undefined;
    const previewStarted = new Promise<void>((resolve) => {
      markPreviewStarted = resolve;
    });
    mockCreateFusedRuntime.mockImplementation(async (options: IFusedRuntimeOptions) => {
      const entry = createFakeRuntime(options, {
        preparePlacementPreview: () => {
          markPreviewStarted?.();
          return new Promise<void>(() => undefined);
        },
      });
      created.push(entry);
      return entry.runtime;
    });

    const { workbench, diagnostics } = await openTestWorkbench([devA]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let settled = false;
    const placing = workbench.executeCommand('device.place', { device: devA.lock }).then(() => {
      settled = true;
    });
    await previewStarted;

    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await placing;
    expect(settled).toBe(true);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'workbench/operation-failed',
        severity: 'error',
        message: expect.stringContaining('timed out'),
      }),
    );
  });

  it('does not loop-retry warmup on a document whose warmup failed (#407)', async () => {
    const devA = await makeDevicePackage('test:dev-a', { x: 0, y: 0, width: 10, height: 8 });
    const created: FakeRuntimeEntry[] = [];
    mockCreateFusedRuntime.mockImplementation(async (options: IFusedRuntimeOptions) => {
      const entry = createFakeRuntime(options, {
        warmup: async () => {
          throw new Error('warmup failed');
        },
      });
      created.push(entry);
      return entry.runtime;
    });

    const { workbench } = await openTestWorkbench([devA]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const id = await workbench.executeCommand('device.add', {
      device: devA.lock,
      placement: { x: 0, y: 0, rotation: 0, width: 10, height: 8 },
    });

    await vi.advanceTimersByTimeAsync(1_500);
    expect(created).toHaveLength(1);
    expect(created[0]!.warmup).toHaveBeenCalledTimes(1);

    // Move does not change presentationSignature; warmup must NOT be retried on the same document.
    await workbench.executeCommand('device.move', {
      instanceId: id,
      position: { x: 20, y: 20 },
    });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(created[0]!.warmup).toHaveBeenCalledTimes(1);
  });

  it("replaces the edit runtime when an in-flight warmup does not settle in time on setMode('run') (#413)", async () => {
    const devA = await makeDevicePackage('test:dev-a', { x: 0, y: 0, width: 10, height: 8 });
    const created: FakeRuntimeEntry[] = [];
    let markWarmupStarted: (() => void) | undefined;
    const warmupStarted = new Promise<void>((resolve) => {
      markWarmupStarted = resolve;
    });
    mockCreateFusedRuntime.mockImplementation(async (options: IFusedRuntimeOptions) => {
      const entry = createFakeRuntime(options, {
        warmup: () => {
          markWarmupStarted?.();
          return new Promise<void>(() => undefined);
        },
      });
      created.push(entry);
      return entry.runtime;
    });

    const { workbench } = await openTestWorkbench([devA]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await workbench.executeCommand('device.add', {
      device: devA.lock,
      placement: { x: 0, y: 0, rotation: 0, width: 10, height: 8 },
    });
    await vi.advanceTimersByTimeAsync(1_200);
    await warmupStarted;

    let entered = false;
    const running = workbench.setMode('run').then(() => {
      entered = true;
    });
    await vi.advanceTimersByTimeAsync(249);
    expect(entered).toBe(false);
    expect(created[0]!.cancelWarmup).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await running;
    expect(entered).toBe(true);
    expect(created[0]!.dispose).toHaveBeenCalledTimes(1);
    expect(created[0]!.prepareDisplay).not.toHaveBeenCalled();
    expect(created).toHaveLength(2);
    expect(created[1]!.options.mode).toBe('run');
    expect(workbench.getState().mode).toBe('run');
  });

  it('reuses the edit runtime when an in-flight warmup cancels within the grace window (#413)', async () => {
    const devA = await makeDevicePackage('test:dev-a', { x: 0, y: 0, width: 10, height: 8 });
    const created: FakeRuntimeEntry[] = [];
    let markWarmupStarted: (() => void) | undefined;
    const warmupStarted = new Promise<void>((resolve) => {
      markWarmupStarted = resolve;
    });
    let resolveWarmup: (() => void) | undefined;
    mockCreateFusedRuntime.mockImplementation(async (options: IFusedRuntimeOptions) => {
      const entry = createFakeRuntime(options, {
        warmup: () => {
          markWarmupStarted?.();
          return new Promise<void>((resolve) => {
            resolveWarmup = resolve;
          });
        },
        cancelWarmup: () => {
          resolveWarmup?.();
        },
      });
      created.push(entry);
      return entry.runtime;
    });

    const { workbench } = await openTestWorkbench([devA]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await workbench.executeCommand('device.add', {
      device: devA.lock,
      placement: { x: 0, y: 0, rotation: 0, width: 10, height: 8 },
    });
    await vi.advanceTimersByTimeAsync(1_200);
    await warmupStarted;

    await workbench.setMode('run');
    expect(created).toHaveLength(1);
    expect(created[0]!.cancelWarmup).toHaveBeenCalledTimes(1);
    expect(created[0]!.dispose).not.toHaveBeenCalled();
    expect(created[0]!.prepareDisplay).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'run' }),
    );
    expect(workbench.getState().mode).toBe('run');
  });
});
