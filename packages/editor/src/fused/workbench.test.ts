import type {
  DeviceLock,
  FusedDocument,
  PackageFiles,
  UnifiedDeviceManifest,
} from '@mica-js/document/fused';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockCreateFusedRuntime, latestUi } = vi.hoisted(() => ({
  mockCreateFusedRuntime: vi.fn(),
  latestUi: { current: undefined as IWorkbenchUI | undefined },
}));

vi.mock('react-dom/client', () => ({
  createRoot: () => ({
    render(node?: { readonly props?: { readonly ui?: IWorkbenchUI } }) {
      if (node?.props?.ui !== undefined) latestUi.current = node.props.ui;
    },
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
import type { IWorkbenchUI } from './parts/workbench-part';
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
  properties: UnifiedDeviceManifest['properties'] = {},
): Promise<PackageSpec> {
  const [publisher, name] = id.split(':') as [string, string];
  const manifest: UnifiedDeviceManifest = {
    publisher,
    name,
    version: '1.0.0',
    engines: { mica: '^1.0.0' },
    displayName: name,
    properties,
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
    debug: {
      getTargets: () => [],
      onDidChangeTargets: () => ({ dispose() {} }),
      onDidStop: () => ({ dispose() {} }),
      onDidContinue: () => ({ dispose() {} }),
      setBreakpoints: async () => [],
      setExceptionBreakpoints: async () => undefined,
      pause: async () => ({ reason: 'pause', simTime: 0 as never }),
      continue: async () => undefined,
      stepInstruction: async () => ({ outcome: 'waiting', simTime: 0 as never }),
      reset: async () => undefined,
      getExecutionState: async () => ({ pc: 0, halted: false, inIsr: false }),
      readRegisters: async () => ({}),
      readMemory: async () => new Uint8Array(),
      disassemble: async () => [],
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

describe('fused workbench disk image lifecycle', () => {
  function createMemoryDeviceData(initial: Record<string, Uint8Array> = {}) {
    const files = new Map<string, Uint8Array>(
      Object.entries(initial).map(([path, bytes]) => [path, bytes.slice()]),
    );
    return {
      files,
      async read(path: string, signal?: AbortSignal): Promise<Uint8Array> {
        signal?.throwIfAborted();
        const bytes = files.get(path);
        if (bytes === undefined) throw new Error(`deviceData/不存在：${path}`);
        return bytes.slice();
      },
      async write(path: string, bytes: Uint8Array): Promise<void> {
        files.set(path, bytes.slice());
      },
    };
  }

  it('auto-creates 0xFF disk images for read-write disks on device.add in one undo step', async () => {
    const devDisk = await makeDevicePackage(
      'test:eeprom',
      { x: 0, y: 0, width: 10, height: 8 },
      {
        eepromImage: {
          type: 'disk',
          access: 'read-write',
          maxBytes: 256,
          default: null,
          nullable: true,
        },
        readOnlyRom: {
          type: 'disk',
          access: 'read-only',
          maxBytes: 64,
          default: null,
          nullable: true,
        },
        unboundedDisk: {
          type: 'disk',
          access: 'read-write',
          default: null,
          nullable: true,
        },
      },
    );
    mockCreateFusedRuntime.mockImplementation(
      async (options: IFusedRuntimeOptions) => createFakeRuntime(options).runtime,
    );
    const deviceData = createMemoryDeviceData({
      'U1/eepromImage.bin': Uint8Array.of(0x11),
    });

    const { workbench } = await openTestWorkbench([devDisk], { deviceData });
    const id = await workbench.executeCommand('device.add', {
      device: devDisk.lock,
      placement: { x: 0, y: 0, rotation: 0, width: 10, height: 8 },
    });

    const instance = workbench.getDocument().instances.find((entry) => entry.id === id);
    expect(instance?.designator).toBe('U1');
    expect(instance?.properties).toEqual({
      eepromImage: { mode: 'deviceData', path: 'U1/eepromImage-2.bin' },
    });
    expect(deviceData.files.get('U1/eepromImage-2.bin')).toEqual(new Uint8Array(256).fill(0xff));
    expect(deviceData.files.get('U1/eepromImage.bin')).toEqual(Uint8Array.of(0x11));
    expect(deviceData.files.has('U1/readOnlyRom.bin')).toBe(false);
    expect(deviceData.files.has('U1/unboundedDisk.bin')).toBe(false);

    // Instance creation and initial disk binding undo atomically together.
    await workbench.executeCommand('document.undo');
    expect(workbench.getDocument().instances).toHaveLength(0);
  });

  it('skips disk image creation when deviceData is omitted', async () => {
    const devDisk = await makeDevicePackage(
      'test:eeprom',
      { x: 0, y: 0, width: 10, height: 8 },
      {
        eepromImage: {
          type: 'disk',
          access: 'read-write',
          maxBytes: 256,
          default: null,
          nullable: true,
        },
      },
    );
    mockCreateFusedRuntime.mockImplementation(
      async (options: IFusedRuntimeOptions) => createFakeRuntime(options).runtime,
    );

    const { workbench } = await openTestWorkbench([devDisk]);
    const id = await workbench.executeCommand('device.add', {
      device: devDisk.lock,
      placement: { x: 0, y: 0, rotation: 0, width: 10, height: 8 },
    });

    const instance = workbench.getDocument().instances.find((entry) => entry.id === id);
    expect(instance?.properties).toBeUndefined();
  });

  it('overwrites an existing disk image in place, refreshes presentation, and rejects invalid payloads', async () => {
    const devDisk = await makeDevicePackage(
      'test:eeprom',
      { x: 0, y: 0, width: 10, height: 8 },
      {
        eepromImage: {
          type: 'disk',
          access: 'read-write',
          maxBytes: 8,
          default: null,
          nullable: true,
        },
      },
    );
    const created: FakeRuntimeEntry[] = [];
    mockCreateFusedRuntime.mockImplementation(async (options: IFusedRuntimeOptions) => {
      const entry = createFakeRuntime(options);
      created.push(entry);
      return entry.runtime;
    });
    const deviceData = createMemoryDeviceData();

    const { workbench } = await openTestWorkbench([devDisk], { deviceData });
    const id = await workbench.executeCommand('device.add', {
      device: devDisk.lock,
      placement: { x: 0, y: 0, rotation: 0, width: 10, height: 8 },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const initialRuntimeCount = created.length;

    const controller = new AbortController();
    const replacement = Uint8Array.of(1, 2, 3, 4);
    await latestUi.current!.overwriteDisk(id, 'eepromImage', replacement, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(deviceData.files.get('U1/eepromImage.bin')).toEqual(replacement);
    expect(workbench.getDocument().instances[0]?.properties).toEqual({
      eepromImage: { mode: 'deviceData', path: 'U1/eepromImage.bin' },
    });
    expect(created.length).toBeGreaterThan(initialRuntimeCount);

    await expect(
      latestUi.current!.overwriteDisk(id, 'eepromImage', new Uint8Array(0), controller.signal),
    ).rejects.toThrow('disk/empty-image');
    await expect(
      latestUi.current!.overwriteDisk(id, 'eepromImage', new Uint8Array(9), controller.signal),
    ).rejects.toThrow('package/resource-limit');
    expect(deviceData.files.get('U1/eepromImage.bin')).toEqual(replacement);
  });

  it('allocates and binds a disk path when overwriting a legacy unbound instance', async () => {
    const devDisk = await makeDevicePackage(
      'test:eeprom',
      { x: 0, y: 0, width: 10, height: 8 },
      {
        eepromImage: {
          type: 'disk',
          access: 'read-write',
          maxBytes: 8,
          default: null,
          nullable: true,
        },
      },
    );
    mockCreateFusedRuntime.mockImplementation(
      async (options: IFusedRuntimeOptions) => createFakeRuntime(options).runtime,
    );
    const deviceData = createMemoryDeviceData();

    // Seed a legacy unbound instance without deviceData first.
    const { workbench: legacyWb } = await openTestWorkbench([devDisk]);
    const id = await legacyWb.executeCommand('device.add', {
      device: devDisk.lock,
      placement: { x: 0, y: 0, rotation: 0, width: 10, height: 8 },
    });
    const seededDoc = legacyWb.getDocument();
    await legacyWb.dispose();

    const wb = await createWorkbench({
      container: stubElement(),
      document: seededDoc,
      viewBaseUrlTemplate: 'https://${id}.example.invalid/',
      deviceData,
      deviceProvider: {
        async open(): Promise<PackageFiles> {
          return {
            lock: devDisk.lock,
            files: devDisk.table,
            read: async (path: string) => devDisk.files[path]!.slice(),
          };
        },
      },
    });
    cleanups.push(() => wb.dispose());

    const payload = Uint8Array.of(0x5a, 0xa5);
    await latestUi.current!.overwriteDisk(id, 'eepromImage', payload, new AbortController().signal);
    expect(deviceData.files.get('U1/eepromImage.bin')).toEqual(payload);
    expect(wb.getDocument().instances[0]?.properties).toEqual({
      eepromImage: { mode: 'deviceData', path: 'U1/eepromImage.bin' },
    });
  });

  it('validates and commits an asset reference for a read-only disk property', async () => {
    const devDisk = await makeDevicePackage(
      'test:rom',
      { x: 0, y: 0, width: 10, height: 8 },
      {
        rom: {
          type: 'disk',
          access: 'read-only',
          maxBytes: 4,
          default: null,
          nullable: true,
        },
      },
    );
    mockCreateFusedRuntime.mockImplementation(
      async (options: IFusedRuntimeOptions) => createFakeRuntime(options).runtime,
    );
    const assetBytes = new Map<string, Uint8Array>([
      ['asset-valid', Uint8Array.of(1, 2, 3, 4)],
      ['asset-empty', new Uint8Array(0)],
      ['asset-big', Uint8Array.of(1, 2, 3, 4, 5)],
    ]);
    const { workbench: wb } = await openTestWorkbench([devDisk], {
      assetProvider: {
        async select() {
          return undefined;
        },
        async read(assetId) {
          const data = assetBytes.get(assetId);
          if (data === undefined) throw new Error('missing asset');
          return data.slice();
        },
      },
    });
    const id = await wb.executeCommand('device.add', {
      device: devDisk.lock,
      placement: { x: 0, y: 0, rotation: 0, width: 10, height: 8 },
    });

    const signal = new AbortController().signal;
    const validRef = { mode: 'asset', assetId: 'asset-valid', name: 'bios.rom' } as const;
    await expect(latestUi.current!.validateResource(id, 'rom', validRef, signal)).resolves.toEqual(
      Uint8Array.of(1, 2, 3, 4),
    );
    await latestUi.current!.commitResource(id, 'rom', undefined, validRef, signal);
    expect(wb.getDocument().instances[0]?.properties).toEqual({ rom: validRef });

    await expect(
      latestUi.current!.validateResource(
        id,
        'rom',
        { mode: 'asset', assetId: 'asset-empty', name: 'empty.rom' },
        signal,
      ),
    ).rejects.toThrow('disk/empty-image');
    await expect(
      latestUi.current!.validateResource(
        id,
        'rom',
        { mode: 'asset', assetId: 'asset-big', name: 'big.rom' },
        signal,
      ),
    ).rejects.toThrow('package/resource-limit');
  });

  it('exposes workbench.debug only in run mode and rejects in-flight calls with debug/disconnected on exit or dispose', async () => {
    const dev = await makeDevicePackage('test:mcu', { x: 0, y: 0, width: 10, height: 8 });
    const targetEvents: Array<readonly unknown[]> = [];
    const stops: unknown[] = [];
    const continues: unknown[] = [];

    let resolvePendingStep!: (value: {
      readonly outcome: 'waiting';
      readonly simTime: number;
    }) => void;
    const pendingStepPromise = new Promise<{
      readonly outcome: 'waiting';
      readonly simTime: number;
    }>((resolve) => {
      resolvePendingStep = resolve;
    });
    const descriptor = {
      instanceId: '11111111-1111-4111-8111-111111111111',
      designator: 'U1',
      deviceId: 'test:mcu',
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
    let onTargetsListener: ((targets: readonly (typeof descriptor)[]) => void) | undefined;
    let onStopListener:
      ((event: { readonly reason: 'pause'; readonly simTime: number }) => void) | undefined;
    let onContinueListener: ((event: { readonly simTime: number }) => void) | undefined;

    mockCreateFusedRuntime.mockImplementation(async (opts: IFusedRuntimeOptions) => {
      const entry = createFakeRuntime(opts, {
        prepareDisplay: async (input) => {
          if (input.mode === 'run') {
            onTargetsListener?.([descriptor]);
          }
          return [];
        },
      });
      return {
        ...entry.runtime,
        debug: {
          ...entry.runtime.debug,
          getTargets: () => [descriptor],
          onDidChangeTargets: (
            listener: Parameters<IFusedRuntime['debug']['onDidChangeTargets']>[0],
          ) => {
            onTargetsListener = listener as typeof onTargetsListener;
            return { dispose() {} };
          },
          onDidStop: (listener: Parameters<IFusedRuntime['debug']['onDidStop']>[0]) => {
            onStopListener = listener as typeof onStopListener;
            return { dispose() {} };
          },
          onDidContinue: (listener: Parameters<IFusedRuntime['debug']['onDidContinue']>[0]) => {
            onContinueListener = listener as typeof onContinueListener;
            return { dispose() {} };
          },
          stepInstruction: () => pendingStepPromise as never,
        },
      };
    });

    const { workbench: wb } = await openTestWorkbench([dev]);
    cleanups.push(() => wb.dispose());
    await wb.executeCommand('device.add', {
      device: dev.lock,
      placement: { x: 0, y: 0, rotation: 0, width: 10, height: 8 },
    });

    wb.debug.onDidChangeTargets((targets) => targetEvents.push(targets));
    wb.debug.onDidStop((event) => stops.push(event));
    wb.debug.onDidContinue((event) => continues.push(event));

    // Edit mode: no targets and async calls fail with debug/unavailable-state.
    expect(wb.debug.getTargets()).toEqual([]);
    await expect(wb.debug.pause()).rejects.toMatchObject({ code: 'debug/unavailable-state' });

    // Enter run mode: attaches targets and forwards events.
    await wb.setMode('run');
    expect(wb.debug.getTargets()).toEqual([descriptor]);
    expect(targetEvents.at(-1)).toEqual([descriptor]);
    onStopListener?.({ reason: 'pause', simTime: 10 as never });
    onContinueListener?.({ simTime: 10 as never });
    expect(stops).toEqual([{ reason: 'pause', simTime: 10 }]);
    expect(continues).toEqual([{ simTime: 10 }]);

    // Start an in-flight call and exit to edit mode -> debug/disconnected & targets cleared.
    const inFlight = expect(wb.debug.stepInstruction(descriptor.instanceId)).rejects.toMatchObject({
      code: 'debug/disconnected',
    });
    await wb.setMode('edit');
    await inFlight;
    expect(wb.debug.getTargets()).toEqual([]);
    expect(targetEvents.at(-1)).toEqual([]);

    // Re-enter run mode and dispose while targets active -> clears targets and rejects post-dispose calls.
    await wb.setMode('run');
    expect(wb.debug.getTargets()).toEqual([descriptor]);
    resolvePendingStep({ outcome: 'waiting', simTime: 0 });
    await wb.dispose();
    expect(targetEvents.at(-1)).toEqual([]);
    await expect(wb.debug.pause()).rejects.toMatchObject({ code: 'debug/disconnected' });
  });
});
