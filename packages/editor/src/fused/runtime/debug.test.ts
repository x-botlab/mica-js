import { timePs, toTimePs } from '@mica-js/core';
import type {
  DeviceRegistry,
  FusedDocument,
  PackageFiles,
  UnifiedDeviceManifest,
} from '@mica-js/document/fused';
import { compileDDL } from '@mica-js/sdk/ddl';
import type {
  DeviceContext,
  JitDebugController,
  RegisterGroupDescriptor,
} from '@mica-js/sdk/device';
import type { DebugContinueEvent, DebugStopEvent, DebugTargetDescriptor } from '@mica-js/sdk/fused';
import { afterEach, describe, expect, it } from 'vitest';
import { startFusedDisplayGuest } from './display/guest';
import type { IFusedOverlaySurface } from './display/view';
import { createFusedRuntime } from './host/runtime';
import type { IFusedRuntime, IFusedWorker, IFusedWorkerFactories } from './host/types';
import type { IFusedView2D } from './protocol';
import { startFusedSimulationGuest } from '../../workbench/runtime/simulation/guest';
import { transferDebugResult } from './wire';

const DEVICE = 'test:debug-mcu';
const INSTANCE_ID = '11111111-1111-4111-8111-111111111111';
const STEP = toTimePs(1, 'ms');

const CPU_IR = await compileDDL(`
device DebugMcu(mode: string default "normal") {
  memory code[64];
  memory ram[256];
  state pc: number = 0;
  state sp: number = 536871168;
  state r0: number = 0;
  state xpsr: number = 16777216;
  state halted: bool = false;
}
`);

const REGISTER_GROUPS: readonly RegisterGroupDescriptor[] = [
  {
    id: 'core',
    title: 'Core Registers',
    registers: [
      { id: 'r0', name: 'R0', bits: 32, role: 'general', dwarfNumber: 0 },
      { id: 'sp', name: 'SP', bits: 32, role: 'sp', dwarfNumber: 13 },
      { id: 'pc', name: 'PC', bits: 32, role: 'pc', dwarfNumber: 15 },
      { id: 'xpsr', name: 'xPSR', bits: 32, role: 'flags' },
    ],
  },
];

const GEOMETRY = {
  sizing: 'flexible' as const,
  bounds: { x: -1, y: -1, width: 8, height: 8 },
  bodyBounds: { x: 0, y: 0, width: 6, height: 6 },
  pins: {},
};

const MANIFEST: UnifiedDeviceManifest = {
  publisher: 'test',
  name: 'debug-mcu',
  version: '1.0.0',
  engines: { mica: '^1.0.0' },
  displayName: 'Debuggable MCU',
  designatorPrefix: 'U',
  properties: {
    mode: { type: 'string', default: 'normal' },
  },
  pins: {},
  view2d: { geometry: GEOMETRY, entry: 'view.js' },
  model: {
    entry: 'model.js',
    debug: {
      kind: 'machine',
      architecture: 'arm-cortex-m4',
      chip: 'debug-arm',
      endianness: 'little',
      addressBits: 32,
      addressSpaces: [
        { id: 'code', title: 'Code', start: 0, size: 64, default: true },
        { id: 'ram', title: 'RAM', start: 0x2000_0000, size: 256, default: false },
      ],
      exceptionFilters: [{ id: 'bkpt', title: 'Software BKPT', default: true }],
      capabilities: {
        breakpoints: true,
        stepInstruction: true,
        exceptionBreakpoints: true,
        disassembly: true,
      },
    },
  },
};

const MODEL_CODE = 'model-entry';
const VIEW_CODE = 'view-entry';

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

async function createMcuFixture(mode = 'normal'): Promise<{
  readonly document: FusedDocument;
  readonly registry: DeviceRegistry;
}> {
  const files: Record<string, Uint8Array> = {
    'package.json': new TextEncoder().encode(JSON.stringify(MANIFEST, null, 2)),
    'model.js': new TextEncoder().encode(MODEL_CODE),
    'view.js': new TextEncoder().encode(VIEW_CODE),
  };
  const table: Record<string, { size: number; integrity: string }> = {};
  for (const [path, bytes] of Object.entries(files)) {
    table[path] = { size: bytes.length, integrity: await sha256(new TextDecoder().decode(bytes)) };
  }
  const integrity = await sha256(
    canonicalJson({ id: DEVICE, version: MANIFEST.version, files: table }),
  );
  const registry: DeviceRegistry = {
    async open(lock): Promise<PackageFiles> {
      if (lock.id !== DEVICE) throw new Error(`unknown package ${lock.id}`);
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
    dependencies: { [DEVICE]: { version: MANIFEST.version, integrity } },
    instances: [
      {
        id: INSTANCE_ID,
        designator: 'U1',
        device: DEVICE,
        placement: { x: 0, y: 0, rotation: 0 },
        properties: { mode },
      },
    ],
    nodes: [],
    wires: [],
    labels: [],
    references: [],
  };
  return { document, registry };
}

function createDebugMcuModelNamespace(options?: { readonly onResetOrStep?: () => void }) {
  return {
    model: CPU_IR,
    create: (ctx: DeviceContext & { props: { mode?: string } }) => {
      const mode = ctx.props.mode ?? 'normal';
      const dbg = ctx.debug!;

      ctx.attachJit({
        entry: 'cpu',
        code: 'code',
        pc: 'pc',
        debug: {
          isGuestPc: (pc: number) => pc < 64,
        },
        translate(input, builder) {
          if (mode === 'sleep') {
            if (input.pc === 0) {
              builder.instruction({ pc: 0, nextPc: 2 }, (body) => {
                body.writeState('r0', 5);
                body.elapse(1_000);
              });
            } else if (input.pc === 2) {
              builder.instruction({ pc: 2, nextPc: 0x100 }, (body) => {
                body.writeState('halted', true);
                body.elapse(1_000);
              });
            } else {
              builder.instruction({ pc: 0x100, nextPc: 0x100 }, (body) => {
                body.elapse(1_000);
              });
            }
          } else if (input.pc === 0) {
            builder.instruction({ pc: 0, nextPc: 2 }, (body) => {
              body.writeState('r0', 10);
              body.store8('ram', 0, 0x11);
              body.elapse(10_000);
            });
            if (!input.debug?.breakpoints.has(2)) {
              builder.instruction({ pc: 2, nextPc: 4 }, (body) => {
                body.writeState('r0', 20);
                body.store8('ram', 1, 0x22);
                body.elapse(10_000);
              });
            }
          } else if (input.pc === 2) {
            builder.instruction({ pc: 2, nextPc: 4 }, (body) => {
              body.writeState('r0', 20);
              body.store8('ram', 1, 0x22);
              body.elapse(10_000);
            });
          } else if (input.pc === 4) {
            builder.instruction({ pc: 4, nextPc: 6 }, (body) => {
              body.writeState('r0', 30);
              body.store8('ram', 2, 0x33);
              body.elapse(10_000);
            });
          } else {
            builder.instruction({ pc: 6, nextPc: 0 }, (body) => {
              body.writeState('r0', 40);
              body.elapse(10_000);
            });
          }
          return builder.finish();
        },
      });
      ctx.loadBytes('code', Uint8Array.from([0x01, 0x20, 0x02, 0x20, 0x03, 0x20, 0x00, 0xbf]));
      const controller: JitDebugController = dbg.getJitController('cpu');
      options?.onResetOrStep?.();

      return {
        methods: {},
        sync() {},
        dispose() {},
        debug: {
          describeRegisters: () => REGISTER_GROUPS,
          setBreakpoints: (
            bps: readonly { id: string; address: number; addressSpace?: string }[],
          ) => {
            const active = new Set<number>();
            const verified = bps.map((bp) => {
              const space = bp.addressSpace ?? 'code';
              const ok = space === 'code' && bp.address < 64 && bp.address % 2 === 0;
              if (ok) active.add(bp.address);
              return {
                id: bp.id,
                verified: ok,
                address: bp.address,
                addressSpace: 'code',
                ...(ok ? {} : { message: 'Invalid breakpoint address' }),
              };
            });
            controller.setBreakpoints(active);
            return verified;
          },
          setExceptionBreakpoints: () => {},
          halt: () => controller.halt(),
          resume: () => controller.resume(),
          getExecutionState: () => ({
            pc: Number(dbg.readState('pc')),
            sp: Number(dbg.readState('sp')),
            halted: controller.halted || Boolean(dbg.readState('halted')),
            inIsr: false,
          }),
          readRegisters: () => ({
            r0: Number(dbg.readState('r0')),
            sp: Number(dbg.readState('sp')),
            pc: Number(dbg.readState('pc')),
            xpsr: Number(dbg.readState('xpsr')),
          }),
          readMemory: (space: string, address: number, length: number) => {
            const offset = space === 'ram' ? address - 0x2000_0000 : address;
            return dbg.readMemory(space, offset, length);
          },
          disassemble: (address: number, count: number) => {
            const code = dbg.readMemory('code', address, count * 2);
            const result = [];
            for (let i = 0; i < count; i++) {
              const off = i * 2;
              result.push({
                address: address + off,
                bytes: code.slice(off, off + 2),
                mnemonic: 'movs',
                operands: `r0, #${i}`,
              });
            }
            return result;
          },
          armStep: (stepMode: 'continue' | 'instruction') => controller.armStep(stepMode),
        },
      };
    },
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
    async terminate() {},
  };
}

function fakeSurface(width: number, height: number): IFusedOverlaySurface {
  const ctx = {
    save() {},
    restore() {},
    clearRect() {},
    setTransform() {},
  } as unknown as OffscreenCanvasRenderingContext2D;
  return {
    width,
    height,
    getContext: () => ctx,
    transferToImageBitmap: () => ({ width, height }) as unknown as ImageBitmap,
  };
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function createWorkers(options?: { readonly onResetOrStep?: () => void }): IFusedWorkerFactories {
  const viewFactory = (): IFusedView2D => ({
    renderOverlay() {},
  });
  return {
    createSimulationWorker() {
      return fakeWorker((port, ports) => {
        const guest = startFusedSimulationGuest(port, {
          ports,
          importModule: async (code) => {
            if (code !== MODEL_CODE) throw new Error(`unknown model ${code}`);
            return createDebugMcuModelNamespace(options);
          },
        });
        cleanups.push(() => guest.dispose());
      });
    },
    createDisplayWorker() {
      return fakeWorker((port, ports) => {
        const guest = startFusedDisplayGuest(port, {
          ports,
          importModule: async (code) => {
            if (code !== VIEW_CODE) throw new Error(`unknown view ${code}`);
            return { default: viewFactory };
          },
          createSurface: fakeSurface,
        });
        cleanups.push(() => guest.dispose());
      });
    },
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition was not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('transferDebugResult', () => {
  it('transfers readMemory and deduplicated disassemble ArrayBuffers', () => {
    const mem = new Uint8Array([1, 2, 3, 4]);
    expect(transferDebugResult('readMemory', mem)).toEqual([mem.buffer]);

    const backing = new ArrayBuffer(8);
    const subView = new Uint8Array(backing, 2, 2);
    expect(transferDebugResult('readMemory', subView)).toEqual([]);
    expect(transferDebugResult('readMemory', null)).toEqual([]);

    const b1 = new Uint8Array([0x01, 0x20]);
    const b2 = new Uint8Array([0x02, 0x20]);
    expect(
      transferDebugResult('disassemble', [
        { address: 0, bytes: b1, mnemonic: 'movs', operands: 'r0, #1' },
        { address: 2, bytes: b1, mnemonic: 'movs', operands: 'r0, #2' },
        { address: 4, bytes: b2, mnemonic: 'movs', operands: 'r0, #3' },
      ]),
    ).toEqual([b1.buffer, b2.buffer]);

    expect(transferDebugResult('readRegisters', mem)).toEqual([]);
  });
});

describe('fused runtime machine-level debug (RFC 0033 / RFC 0034)', () => {
  it('drives attach-while-running, breakpoints, inspection, transfer, stepping, pause/continue, reset, and disconnect over RPC', async () => {
    const data = await createMcuFixture('normal');
    const targetEvents: Array<readonly DebugTargetDescriptor[]> = [];
    const stops: DebugStopEvent[] = [];
    const continues: DebugContinueEvent[] = [];

    const runtime: IFusedRuntime = await createFusedRuntime({
      ...data,
      step: STEP,
      mode: 'edit',
      workers: createWorkers(),
    });
    cleanups.push(() => runtime.dispose());

    runtime.debug.onDidChangeTargets((targets) => targetEvents.push(targets));
    runtime.debug.onDidStop((event) => stops.push(event));
    runtime.debug.onDidContinue((event) => continues.push(event));

    // Edit mode: no targets and async calls fail with debug/unavailable-state.
    expect(runtime.debug.getTargets()).toEqual([]);
    await expect(runtime.debug.pause(INSTANCE_ID)).rejects.toMatchObject({
      code: 'debug/unavailable-state',
    });

    // Enter run mode: emits targets with machine descriptor.
    await runtime.prepareDisplay({ mode: 'run' });
    await waitFor(() => runtime.debug.getTargets().length === 1);
    const targets = runtime.debug.getTargets();
    expect(targets).toHaveLength(1);
    expect(targets[0]!).toMatchObject({
      instanceId: INSTANCE_ID,
      designator: 'U1',
      deviceId: DEVICE,
      kind: 'machine',
      architecture: 'arm-cortex-m4',
      chip: 'debug-arm',
      registerGroups: REGISTER_GROUPS,
    });
    expect(targetEvents.at(-1)).toEqual(targets);

    // Wait until continuous execution settles into running.
    await waitFor(() => runtime.getState().status === 'running');

    // Attach while running and hit breakpoint at PC=4; board keeps advancing.
    const verified = await runtime.debug.setBreakpoints(INSTANCE_ID, [{ id: 'bp-4', address: 4 }]);
    expect(verified).toEqual([{ id: 'bp-4', verified: true, address: 4, addressSpace: 'code' }]);
    await waitFor(() => stops.some((entry) => entry.reason === 'breakpoint'));
    const bpStop = stops.at(-1)!;
    expect(bpStop.instanceId).toBe(INSTANCE_ID);
    expect(bpStop.reason).toBe('breakpoint');
    expect(bpStop.pc).toBe(4);
    expect(bpStop.hitBreakpointIds).toEqual(['bp-4']);
    expect(runtime.getState().status).toBe('running');

    // Inspect registers, memory (transferred Uint8Array), and disassembly while halted (board running).
    expect(await runtime.debug.getExecutionState(INSTANCE_ID)).toEqual({
      pc: 4,
      sp: 0x2000_0100,
      halted: true,
      inIsr: false,
    });
    expect(await runtime.debug.readRegisters(INSTANCE_ID)).toEqual({
      r0: 20,
      sp: 0x2000_0100,
      pc: 4,
      xpsr: 0x0100_0000,
    });
    const mem = await runtime.debug.readMemory(INSTANCE_ID, 'ram', 0x2000_0000, 4);
    expect(Array.from(mem.slice(0, 2))).toEqual([0x11, 0x22]);
    expect(mem[3]).toBe(0x00);

    const dis = await runtime.debug.disassemble(INSTANCE_ID, 0, 2);
    expect(dis).toHaveLength(2);
    expect(Array.from(dis[0]!.bytes)).toEqual([0x01, 0x20]);

    // Step one instruction (PC=4 -> PC=6) while board is still running.
    const stepRes = await runtime.debug.stepInstruction(INSTANCE_ID);
    expect(stepRes).toMatchObject({
      outcome: 'stopped',
      stop: { reason: 'step', instanceId: INSTANCE_ID, pc: 6 },
    });

    // Clear breakpoint so continue runs freely; readMemory works while running, readRegisters rejects, then pause(INSTANCE_ID).
    await runtime.debug.setBreakpoints(INSTANCE_ID, []);
    const continueCountBefore = continues.length;
    await runtime.debug.continue(INSTANCE_ID);
    expect(continues.length).toBeGreaterThan(continueCountBefore);
    expect(continues.at(-1)!.instanceId).toBe(INSTANCE_ID);
    await expect(runtime.debug.readRegisters(INSTANCE_ID)).rejects.toMatchObject({
      code: 'debug/unavailable-state',
    });
    expect(await runtime.debug.readMemory(INSTANCE_ID, 'code', 0, 2)).toBeInstanceOf(Uint8Array);
    const pausedStop = await runtime.debug.pause(INSTANCE_ID);
    expect(pausedStop.instanceId).toBe(INSTANCE_ID);
    expect(pausedStop.reason).toBe('pause');
    expect(runtime.getState().status).toBe('running');

    // Re-arm breakpoint and verify chip-level reset({ halt: true }) & reset({ halt: false }).
    await runtime.debug.setBreakpoints(INSTANCE_ID, [{ id: 'bp-4', address: 4 }]);
    const haltStop = await runtime.debug.reset(INSTANCE_ID, { halt: true });
    expect(haltStop).toMatchObject({ instanceId: INSTANCE_ID, reason: 'reset' });
    expect((await runtime.debug.getExecutionState(INSTANCE_ID)).pc).toBe(0);
    expect((await runtime.debug.getExecutionState(INSTANCE_ID)).halted).toBe(true);

    const stopsBeforeReset = stops.length;
    expect(await runtime.debug.reset(INSTANCE_ID, { halt: false })).toBeUndefined();
    await waitFor(() => stops.length > stopsBeforeReset);
    expect(stops.at(-1)!).toMatchObject({
      instanceId: INSTANCE_ID,
      reason: 'breakpoint',
      pc: 4,
    });
    expect(Array.from(await runtime.debug.readMemory(INSTANCE_ID, 'ram', 0x2000_0000, 4))).toEqual([
      0x11, 0x22, 0x00, 0x00,
    ]);

    // Returning to edit mode emits empty targets.
    await runtime.prepareDisplay({ mode: 'edit' });
    expect(runtime.debug.getTargets()).toEqual([]);
    expect(targetEvents.at(-1)).toEqual([]);
    await expect(runtime.debug.pause(INSTANCE_ID)).rejects.toMatchObject({
      code: 'debug/unavailable-state',
    });
  });

  it('supports sleeping step waiting, concurrent pause interruption, and dispose disconnect across RPC', async () => {
    const data = await createMcuFixture('sleep');
    const stops: DebugStopEvent[] = [];
    const targetEvents: Array<readonly DebugTargetDescriptor[]> = [];

    const runtime = await createFusedRuntime({
      ...data,
      step: STEP,
      mode: 'run',
      workers: createWorkers(),
    });
    cleanups.push(() => runtime.dispose());

    runtime.debug.onDidChangeTargets((targets) => targetEvents.push(targets));
    runtime.debug.onDidStop((event) => stops.push(event));

    await waitFor(() => runtime.getState().status === 'running');
    await runtime.pause();

    // Advance into 0x100 non-guest sleep loop cleanly via reset + single step while board is paused.
    await runtime.debug.reset(INSTANCE_ID, { halt: true });
    expect((await runtime.debug.stepInstruction(INSTANCE_ID)).outcome).toBe('stopped'); // 0 -> 2
    expect(
      (await runtime.debug.stepInstruction(INSTANCE_ID, { maxWaitPs: timePs(500_000) })).outcome,
    ).toBe('waiting'); // enters 0x100

    // Longer waiting step interrupted by pause(INSTANCE_ID) resolves cleanly.
    await runtime.resume();
    const longStep = runtime.debug.stepInstruction(INSTANCE_ID, { maxWaitPs: toTimePs(10, 's') });
    const pauseResult = await runtime.debug.pause(INSTANCE_ID);
    expect(pauseResult.reason).toBe('pause');
    expect(pauseResult.instanceId).toBe(INSTANCE_ID);
    const stepAfterPause = await longStep;
    expect(stepAfterPause.outcome).toBe('stopped');
    if (stepAfterPause.outcome === 'stopped') {
      expect(stepAfterPause.stop.reason).toBe('pause');
      expect(stepAfterPause.stop.instanceId).toBe(INSTANCE_ID);
    }

    // Disposing rejects an in-flight call with debug/disconnected and clears targets.
    const inFlightExpectation = expect(
      runtime.debug.stepInstruction(INSTANCE_ID, { maxWaitPs: toTimePs(10, 's') }),
    ).rejects.toMatchObject({ code: 'debug/disconnected' });
    await runtime.dispose();
    await inFlightExpectation;
    expect(targetEvents.at(-1)).toEqual([]);
    expect(runtime.debug.getTargets()).toEqual([]);
    await expect(runtime.debug.readRegisters(INSTANCE_ID)).rejects.toMatchObject({
      code: 'debug/disconnected',
    });
  });
});
