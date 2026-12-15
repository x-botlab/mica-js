import { timePs } from '@mica-js/core';
import { Emitter } from '@mica-js/core/lifecycle';
import { createRpc } from '@mica-js/core/rpc';
import type {
  DeviceLock,
  DeviceRegistry,
  PackageFiles,
  UnifiedDeviceManifest,
  Value,
} from '@mica-js/document/fused';
import type { Scene3DDocument, Scene3DPose } from '@mica-js/document/scene-3d';
import { compileDDL } from '@mica-js/sdk/ddl';
import type {
  createDefaultScene3DCosimWorker,
  createScene3DCosimWorkerClient,
  Scene3DCosimWorkerClient,
} from '@mica-js/physics-mujoco';
import type { ModelEvent } from '@mica-js/sdk/fused';
import type { View3DContext, View3DModule, View3DPlacement } from '@mica-js/sdk/view3d';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-dom/client', () => ({
  createRoot: () => ({
    render() {},
    unmount() {},
  }),
}));

import { startFusedSimulationGuest } from '../workbench/runtime/simulation/guest';
import type { IFusedWorker } from '../workbench/runtime/host/services';
import { createScene3DElectricalController } from './electrical-runtime';
import { createScene3DWorkbench } from './workbench';

const IDENTITY: Scene3DPose = { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] };
const CHIP_ID = '11111111-1111-4111-8111-111111111111';

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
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

function createHostElement() {
  const appended: unknown[] = [];
  return {
    appended,
    host: {
      append(node: unknown) {
        appended.push(node);
      },
      ownerDocument: {
        createElement() {
          return { className: '', style: {}, append() {}, remove() {} };
        },
        addEventListener() {},
      },
    } as unknown as HTMLElement,
  };
}

function isMessagePort(value: unknown): value is MessagePort {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { readonly postMessage?: unknown }).postMessage === 'function' &&
    typeof (value as { readonly addEventListener?: unknown }).addEventListener === 'function'
  );
}

function createFakeSimulationWorker(
  importModule: (code: string) => Promise<unknown>,
  cleanups: Array<() => Promise<void> | void>,
): IFusedWorker {
  let guestDispose: (() => Promise<void>) | undefined;
  return {
    state: 'ready',
    ready: Promise.resolve(),
    postMessage(_message: unknown, transfer: readonly Transferable[] = []) {
      const ports = transfer.filter(isMessagePort);
      const port = ports[0];
      if (port === undefined) throw new Error('expected RPC port');
      const guest = startFusedSimulationGuest(port, {
        ports: ports.slice(1),
        importModule,
      });
      guestDispose = () => guest.dispose();
      cleanups.push(() => guest.dispose());
    },
    async terminate() {
      await guestDispose?.();
    },
  };
}

async function createChipPackage() {
  const manifest: UnifiedDeviceManifest = {
    publisher: 'demo',
    name: 'chip',
    version: '1.0.0',
    engines: { mica: '^1.0.0' },
    displayName: 'Chip',
    pins: {
      out: { label: 'OUT' },
    },
    properties: {
      nvram: { type: 'binary', default: null, nullable: true },
    },
    model: {
      entry: 'model.js',
      methods: {
        ping: { params: { type: 'number' }, returns: { type: 'number' } },
        getNvram: { params: { type: 'null' }, returns: { type: 'binary' } },
        setNvram: { params: { type: 'binary' }, returns: { type: 'null' } },
      },
      events: {
        onDidTick: { type: 'number' },
        onDidNvram: { type: 'binary' },
      },
    },
    entries: {
      view3d: 'view3d.js',
    },
  };

  const viewSource = '// view3d module';
  const modelSource = '// model module';
  const files: Record<string, Uint8Array> = {
    'package.json': new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
    'view3d.js': new TextEncoder().encode(viewSource),
    'model.js': new TextEncoder().encode(modelSource),
  };
  const table: Record<string, { size: number; integrity: string }> = {};
  for (const [path, bytes] of Object.entries(files)) {
    table[path] = { size: bytes.length, integrity: await sha256(new TextDecoder().decode(bytes)) };
  }
  const integrity = await sha256(
    canonicalJson({ id: 'demo:chip', version: manifest.version, files: table }),
  );
  const lock: DeviceLock = { id: 'demo:chip', version: manifest.version, integrity };
  const registry: DeviceRegistry = {
    async open(requested): Promise<PackageFiles> {
      if (requested.id !== lock.id) throw new Error(`Missing ${requested.id}`);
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
  return { lock, registry, viewSource, modelSource };
}

describe('Scene3D built-in electrical & lazy physics runtimes', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('runs a pure-electrical .scene3d document without startRun or MuJoCo', async () => {
    const { lock, registry, viewSource, modelSource } = await createChipPackage();

    const receivedTicks: number[] = [];
    let viewModelClient:
      | {
          readonly methods: Readonly<
            Record<string, ((params: Value) => Promise<Value>) | undefined>
          >;
        }
      | undefined;

    const view3dModule: View3DModule = {
      create(ctx: View3DContext) {
        ctx.addContact({ id: 'out', pinId: 'out', positionMm: [0, 0, 0] });
        return {
          initialize(initCtx) {
            viewModelClient = initCtx.model;
            initCtx.model?.events['onDidTick']?.((ev: ModelEvent<Value>) => {
              receivedTicks.push(ev.value as number);
            });
          },
          dispose() {},
        };
      },
    };

    const chipModel = await compileDDL('device Chip(nvram: bytes? default none) { pin out; }');

    const makeModelModule = () => ({
      model: chipModel,
      create(context: {
        readonly props: {
          readonly nvram?: { readonly length: number; slice(): Uint8Array } | null;
        };
        readonly events: Readonly<Record<string, { fire(value: Value): void }>>;
      }) {
        const seed = context.props.nvram;
        let nvram =
          seed !== null && seed !== undefined && seed.length === 2
            ? seed.slice()
            : new Uint8Array([1, 2]);
        // Initial model event fired during factory creation, before enterRun finishes.
        context.events['onDidTick']?.fire(100);
        return {
          methods: {
            ping: (value: Value) => {
              const next = (value as number) + nvram[0]!;
              context.events['onDidTick']?.fire(next);
              return next;
            },
            getNvram: () => nvram.slice(),
            setNvram: (next: Value) => {
              nvram = Uint8Array.from(next as Uint8Array);
              context.events['onDidNvram']?.fire(nvram.slice());
              return null;
            },
          },
          sync() {},
          dispose() {},
        };
      },
    });

    const loadPhysicsSpy = vi.fn(async () => {
      throw new Error('Pure-electrical run must not load @mica-js/physics-mujoco');
    });

    let persistedImage = new Uint8Array([7, 8]);
    const writtenImages: Uint8Array[] = [];
    const deviceStateProvider = {
      bindings: [
        {
          device: 'demo:chip',
          version: '1.0.0',
          slot: 'nvram',
          formatVersion: 1,
          byteLength: 2,
          property: 'nvram',
          method: 'getNvram',
          event: 'onDidNvram',
        },
      ],
      read: vi.fn(async () => persistedImage.slice()),
      write: vi.fn(async (_key: unknown, image: Uint8Array) => {
        persistedImage = image.slice();
        writtenImages.push(image.slice());
      }),
    };

    const timeLimitReached = vi.fn();
    const document: Scene3DDocument = {
      version: 2,
      dependencies: {
        'demo:chip': { version: lock.version, integrity: lock.integrity },
      },
      instances: [{ id: CHIP_ID, device: 'demo:chip', pose: IDENTITY }],
      mounts: [],
      connections: [],
    };

    const { host } = createHostElement();
    const workbench = await createScene3DWorkbench(host, {
      document,
      registry,
      step: timePs(1_000_000_000),
      simulationPacing: 'realtime',
      warmup: false,
      observability: { performance: true, onLog: () => {} },
      deviceStateProvider,
      resolveMaxVirtualTimePs: async () => timePs(4_000_000_000),
      onTimeLimitReached: timeLimitReached,
      physics: { loadPhysics: loadPhysicsSpy },
      workers: {
        createSimulationWorker: () =>
          createFakeSimulationWorker(async (code) => {
            if (code === modelSource) return makeModelModule();
            throw new Error(`Unexpected module ${code}`);
          }, cleanups),
      },
      loadModule: async (source) => {
        const text = new TextDecoder().decode(source);
        if (text === viewSource) return view3dModule;
        throw new Error(`Unexpected view module ${text}`);
      },
    });
    cleanups.push(() => workbench.dispose());

    await workbench.executeCommand('simulation.start');
    expect(workbench.getState().mode).toBe('run');
    expect(loadPhysicsSpy).not.toHaveBeenCalled();

    // Initial event emitted before enterRun was buffered and delivered on activate().
    expect(receivedTicks[0]).toBe(100);
    expect(deviceStateProvider.read).toHaveBeenCalledTimes(1);

    // Invoke model method and verify seeded NVRAM byte (7) is active.
    const pong = await viewModelClient!.methods['ping']!(10);
    expect(pong).toBe(17);
    expect(receivedTicks).toContain(17);

    // Mutate NVRAM via method -> triggers onNvram event persistence, then pause -> checkpoint.
    await viewModelClient!.methods['setNvram']!(new Uint8Array([9, 10]));
    await workbench.executeCommand('simulation.pause');
    expect(workbench.getState().paused).toBe(true);
    expect(persistedImage).toEqual(new Uint8Array([9, 10]));
    expect(writtenImages.length).toBeGreaterThanOrEqual(1);

    // Step 4 times to cross 90% ('near') and reach 4 ms limit ('reached').
    await workbench.executeCommand('simulation.step', { steps: 4 });
    expect(workbench.getState().timeLimit).toEqual({
      maxVirtualTimePs: timePs(4_000_000_000),
      phase: 'reached',
    });
    expect(timeLimitReached).toHaveBeenCalledWith({
      nowPs: timePs(4_000_000_000),
      maxVirtualTimePs: timePs(4_000_000_000),
    });

    // Startup performance samples were captured.
    const perf = workbench.getStartupPerformance();
    expect(perf.some((entry) => entry.phase === 'simulation-load')).toBe(true);
    expect(perf.some((entry) => entry.phase === 'workbench-startup')).toBe(true);

    // Time scale and restart/stop work without loading physics.
    await workbench.executeCommand('simulation.setTimeScale', { timeScale: 2 });
    expect(workbench.getState().timeScale).toBe(2);

    await workbench.executeCommand('simulation.restart');
    expect(workbench.getState().mode).toBe('run');

    await workbench.executeCommand('simulation.stop');
    expect(workbench.getState().mode).toBe('edit');
    expect(loadPhysicsSpy).not.toHaveBeenCalled();
  });

  it('supports controller warmup, resume, and reset on pure-electrical runs', async () => {
    const { lock, registry, modelSource } = await createChipPackage();
    const chipModel = await compileDDL('device Chip(nvram: bytes? default none) { pin out; }');
    const controller = createScene3DElectricalController({
      registry,
      step: timePs(1_000_000_000),
      simulationPacing: 'realtime',
      workers: {
        createSimulationWorker: () =>
          createFakeSimulationWorker(async (code) => {
            if (code === modelSource) {
              return {
                model: chipModel,
                create: () => ({
                  methods: {
                    ping: (v: number) => v,
                    getNvram: () => new Uint8Array(2),
                    setNvram: () => null,
                  },
                  sync() {},
                  dispose() {},
                }),
              };
            }
            throw new Error(`Unexpected module ${code}`);
          }, cleanups),
      },
    });
    cleanups.push(() => controller.dispose());

    const document: Scene3DDocument = {
      version: 2,
      dependencies: {
        'demo:chip': { version: lock.version, integrity: lock.integrity },
      },
      instances: [{ id: CHIP_ID, device: 'demo:chip', pose: IDENTITY }],
      mounts: [],
      connections: [],
    };
    const placements = new Map<string, View3DPlacement>([
      [
        CHIP_ID,
        {
          instanceId: CHIP_ID,
          pose: IDENTITY,
          mount: undefined,
          bodies: [],
          colliders: [],
          joints: [],
          actuators: [],
          connectors: [],
          contacts: [{ id: 'out', pinId: 'out', positionMm: [0, 0, 0] }],
          snapSurfaces: [],
          sampleRays: [],
          imus: [],
          encoders: [],
          contactSensors: [],
        },
      ],
    ]);

    await controller.warmup(document, placements);
    const run = await controller.startRun(document, placements, new Map());
    await run.activate?.();
    await run.pause?.();
    await run.resume?.();
    await run.reset?.();
    await run.dispose();
  });

  it('lazily loads physics runtime only when document.physics is defined', async () => {
    const { lock, registry, viewSource } = await createChipPackage();
    const channel = new MessageChannel();
    const rpc = createRpc(channel.port1);
    cleanups.push(() => {
      rpc.dispose();
      channel.port1.close();
      channel.port2.close();
    });

    const poseEmitter = new Emitter<never>();
    const electricalEmitter = new Emitter<never>();
    const sensorDebugEmitter = new Emitter<never>();
    const faultEmitter = new Emitter<never>();
    const clientDispose = vi.fn(async () => undefined);
    const clientResume = vi.fn(async () => undefined);
    const workerDispose = vi.fn();

    const fakeClient: Scene3DCosimWorkerClient = {
      capabilities: {
        protocolVersion: 1,
        backendId: 'web-mujoco',
        backendVersion: '0.1.0',
        supportedScenes: ['scene3d'],
        parallelPartitions: false,
        debug: true,
        hardwareBridge: false,
        maxTimeScale: 16,
      },
      state: {
        status: 'paused',
        simTimePs: timePs(0),
        stepCount: 0,
        stepPs: timePs(1_000_000_000),
        timeScale: 1,
        timeLimitReached: false,
      },
      physics: { bodyOrder: [] },
      initialSnapshot: {
        simTimePs: timePs(0),
        stepCount: 0,
        pose: { simTimeMs: 0, bodyPoses: new Float32Array(0) },
      },
      initialDiagnostics: [],
      onDidStateChange: () => ({ dispose() {} }),
      onDidPoseFrame: poseEmitter.event,
      onDidElectricalSnapshot: electricalEmitter.event,
      onDidSensorDebugSnapshot: sensorDebugEmitter.event,
      onDidDiagnostic: () => ({ dispose() {} }),
      onDidFault: faultEmitter.event,
      getModel: () => undefined,
      debug: {
        getTargets: () => [],
        onDidChangeTargets: () => ({ dispose() {} }),
        onDidStop: () => ({ dispose() {} }),
        onDidContinue: () => ({ dispose() {} }),
        setBreakpoints: async () => [],
        setExceptionBreakpoints: async () => undefined,
        pause: async (instanceId) => ({ instanceId, reason: 'pause', simTime: timePs(0) }),
        continue: async () => undefined,
        stepInstruction: async () => ({ outcome: 'waiting', simTime: timePs(0) }),
        reset: async () => undefined,
        getExecutionState: async () => ({ pc: 0, halted: false, inIsr: false }),
        readRegisters: async () => ({}),
        readMemory: async () => new Uint8Array(),
        disassemble: async () => [],
      },
      applyExternalWrench: vi.fn(async () => undefined),
      setTelemetry: vi.fn(async () => undefined),
      advance: vi.fn(async () => ({
        stopReason: 'completed' as const,
        stepsExecuted: 0,
        simTimePs: timePs(0),
        stepCount: 0,
        timeLimitReached: false,
      })),
      getState: vi.fn(async () => fakeClient.state),
      readSnapshot: vi.fn(async () => fakeClient.initialSnapshot),
      resume: clientResume,
      pause: vi.fn(async () => undefined),
      setTimeScale: vi.fn(async () => undefined),
      reset: vi.fn(async () => fakeClient.initialSnapshot),
      stop: vi.fn(async () => undefined),
      dispose: clientDispose,
    };

    const createClientSpy = vi.fn(async () => fakeClient);
    const loadPhysicsSpy = vi.fn(async () => ({
      createScene3DCosimWorkerClient:
        createClientSpy as unknown as typeof createScene3DCosimWorkerClient,
      createDefaultScene3DCosimWorker: (() => ({
        port: channel.port2,
        dispose: workerDispose,
      })) as unknown as typeof createDefaultScene3DCosimWorker,
    }));

    const view3dModule: View3DModule = {
      create(ctx: View3DContext) {
        ctx.addContact({ id: 'out', pinId: 'out', positionMm: [0, 0, 0] });
        return { dispose() {} };
      },
    };

    const document: Scene3DDocument = {
      version: 2,
      dependencies: {
        'demo:chip': { version: lock.version, integrity: lock.integrity },
      },
      instances: [{ id: CHIP_ID, device: 'demo:chip', pose: IDENTITY }],
      mounts: [],
      connections: [],
      physics: {},
    };

    const { host } = createHostElement();
    const workbench = await createScene3DWorkbench(host, {
      document,
      registry,
      warmup: false,
      physics: {
        loadPhysics: loadPhysicsSpy,
        wasmUrl: 'https://example.test/mujoco.wasm',
      },
      loadModule: async (source) => {
        if (new TextDecoder().decode(source) === viewSource) return view3dModule;
        throw new Error('Unexpected module');
      },
    });
    cleanups.push(() => {
      workbench.dispose();
      poseEmitter.dispose();
      electricalEmitter.dispose();
      sensorDebugEmitter.dispose();
      faultEmitter.dispose();
    });

    // Edit mode does not load physics yet.
    expect(loadPhysicsSpy).not.toHaveBeenCalled();

    await workbench.executeCommand('simulation.start');
    expect(loadPhysicsSpy).toHaveBeenCalledTimes(1);
    expect(createClientSpy).toHaveBeenCalledTimes(1);
    expect(clientResume).toHaveBeenCalledTimes(1);
    expect(workbench.getState().mode).toBe('run');

    await workbench.executeCommand('simulation.stop');
    expect(clientDispose).toHaveBeenCalledTimes(1);
    expect(workerDispose).toHaveBeenCalledTimes(1);
    expect(workbench.getState().mode).toBe('edit');
  });

  it('exposes run.debug on the built-in pure electrical controller and disconnects on dispose', async () => {
    const modelIR = await compileDDL(`
device DebugChip() {
  memory code[16];
  memory ram[16];
  state pc: number = 0;
  state r0: number = 0;
}
`);
    const modelSource = 'debug-chip-model';
    const manifest: UnifiedDeviceManifest = {
      publisher: 'demo',
      name: 'debug-chip',
      version: '1.0.0',
      engines: { mica: '^1.0.0' },
      displayName: 'Debug Chip',
      designatorPrefix: 'U',
      properties: {},
      pins: {},
      model: {
        entry: 'model.js',
        debug: {
          kind: 'machine',
          architecture: 'arm-cortex-m4',
          chip: 'debug-chip',
          endianness: 'little',
          addressBits: 32,
          addressSpaces: [
            { id: 'code', title: 'Code', start: 0, size: 16, default: true },
            { id: 'ram', title: 'RAM', start: 0x2000_0000, size: 16, default: false },
          ],
          exceptionFilters: [],
          capabilities: {
            breakpoints: true,
            stepInstruction: true,
            exceptionBreakpoints: false,
            disassembly: false,
          },
        },
      },
    };
    const { pkg, lock } = await (async () => {
      const manifestJson = JSON.stringify(manifest);
      const files: Record<string, Uint8Array> = {
        'package.json': new TextEncoder().encode(manifestJson),
        'model.js': new TextEncoder().encode(modelSource),
      };
      const table: Record<string, { size: number; integrity: string }> = {
        'package.json': {
          size: files['package.json']!.length,
          integrity: await sha256(manifestJson),
        },
        'model.js': { size: files['model.js']!.length, integrity: await sha256(modelSource) },
      };
      const integrity = await sha256(
        canonicalJson({ id: 'demo:debug-chip', version: manifest.version, files: table }),
      );
      const l = { id: 'demo:debug-chip', version: manifest.version, integrity };
      return {
        lock: l,
        pkg: {
          lock: l,
          files: table,
          async read(path: string) {
            return files[path]!.slice();
          },
        } satisfies PackageFiles,
      };
    })();
    const registry: DeviceRegistry = {
      async open(req) {
        if (req.id !== 'demo:debug-chip') throw new Error(`Unknown ${req.id}`);
        return pkg;
      },
    };
    const controller = createScene3DElectricalController({
      registry,
      workers: {
        createSimulationWorker: () =>
          createFakeSimulationWorker(async (code) => {
            if (code === modelSource) {
              return {
                model: modelIR,
                create: (ctx: {
                  attachJit: (spec: unknown) => void;
                  loadBytes: (space: string, data: Uint8Array) => void;
                  debug: {
                    getJitController: (id: string) => {
                      readonly halted: boolean;
                      halt: () => void;
                      resume: () => void;
                      setBreakpoints: (bps: ReadonlySet<number>) => void;
                      armStep: (m: 'continue' | 'instruction') => void;
                    };
                    readState: (name: string) => number | boolean;
                    readMemory: (space: string, off: number, len: number) => Uint8Array;
                  };
                }) => {
                  const dbg = ctx.debug;
                  ctx.attachJit({
                    entry: 'cpu',
                    code: 'code',
                    pc: 'pc',
                    translate(
                      input: { readonly pc: number },
                      builder: {
                        instruction: (
                          meta: { readonly pc: number; readonly nextPc: number },
                          fn: (body: {
                            writeState: (k: string, v: number) => void;
                            store8: (m: string, off: number, v: number) => void;
                            elapse: (ps: number) => void;
                          }) => void,
                        ) => void;
                        finish: () => unknown;
                      },
                    ) {
                      const pc = input.pc;
                      builder.instruction({ pc, nextPc: pc === 0 ? 2 : 0 }, (body) => {
                        body.writeState('r0', pc === 0 ? 42 : 99);
                        body.store8('ram', 0, pc === 0 ? 0xaa : 0xbb);
                        body.elapse(1_000_000);
                      });
                      return builder.finish();
                    },
                  });
                  ctx.loadBytes('code', new Uint8Array(16));
                  const jc = dbg.getJitController('cpu');
                  return {
                    methods: {},
                    sync() {},
                    dispose() {},
                    debug: {
                      describeRegisters: () => [
                        {
                          id: 'core',
                          title: 'Core',
                          registers: [{ id: 'r0', name: 'R0', bits: 32, role: 'general' }],
                        },
                      ],
                      setBreakpoints: (
                        bps: readonly { id: string; address: number; addressSpace?: string }[],
                      ) => {
                        const set = new Set<number>(bps.map((b) => b.address));
                        jc.setBreakpoints(set);
                        return bps.map((b) => ({
                          id: b.id,
                          verified: true,
                          address: b.address,
                          addressSpace: 'code',
                        }));
                      },
                      setExceptionBreakpoints: () => {},
                      halt: () => jc.halt(),
                      resume: () => jc.resume(),
                      getExecutionState: () => ({
                        pc: Number(dbg.readState('pc')),
                        halted: jc.halted,
                        inIsr: false,
                      }),
                      readRegisters: () => ({ r0: Number(dbg.readState('r0')) }),
                      readMemory: (space: string, address: number, length: number) =>
                        dbg.readMemory(
                          space,
                          space === 'ram' ? address - 0x2000_0000 : address,
                          length,
                        ),
                      disassemble: () => [],
                      armStep: (m: 'continue' | 'instruction') => jc.armStep(m),
                    },
                  };
                },
              };
            }
            throw new Error('Unexpected module');
          }, cleanups),
      },
    });
    cleanups.push(() => controller.dispose());

    const doc: Scene3DDocument = {
      version: 2,
      dependencies: { 'demo:debug-chip': { version: lock.version, integrity: lock.integrity } },
      instances: [{ id: CHIP_ID, device: 'demo:debug-chip', pose: IDENTITY }],
      mounts: [],
      connections: [],
    };
    const placements = new Map<string, View3DPlacement>([
      [
        CHIP_ID,
        {
          instanceId: CHIP_ID,
          pose: IDENTITY,
          mount: undefined,
          bodies: [],
          colliders: [],
          joints: [],
          actuators: [],
          connectors: [],
          contacts: [],
          snapSurfaces: [],
          sampleRays: [],
          imus: [],
          encoders: [],
          contactSensors: [],
        },
      ],
    ]);

    const run = await controller.startRun(doc, placements, new Map());
    expect(run.debug).toBeDefined();
    expect(run.debug!.getTargets()).toHaveLength(1);

    const stops: unknown[] = [];
    const targetChanges: Array<readonly unknown[]> = [];
    run.debug!.onDidStop((e) => stops.push(e));
    run.debug!.onDidChangeTargets((t) => targetChanges.push(t));

    await run.debug!.setBreakpoints(CHIP_ID, [{ id: 'bp-2', address: 2, addressSpace: 'code' }]);
    await run.activate?.();
    await vi.waitFor(() => expect(stops.length).toBeGreaterThanOrEqual(1));
    expect(await run.debug!.getExecutionState(CHIP_ID)).toMatchObject({ halted: true, pc: 2 });
    expect(await run.debug!.readRegisters(CHIP_ID)).toEqual({ r0: 42 });
    expect((await run.debug!.readMemory(CHIP_ID, 'ram', 0x2000_0000, 1))[0]).toBe(0xaa);

    await run.dispose();
    expect(targetChanges.at(-1)).toEqual([]);
    await expect(run.debug!.readRegisters(CHIP_ID)).rejects.toMatchObject({
      code: 'debug/disconnected',
    });
  });
});
