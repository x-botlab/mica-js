import { createHash } from 'node:crypto';
import { toTimePs } from '@mica-js/core';
import { createDeviceBuilder, types } from '@mica-js/device-model';
import { describe, expect, it } from 'vitest';
import type {
  DeviceRegistry,
  FusedDocument,
  PackageFiles,
  PropertyValue,
  UnifiedDeviceManifest,
} from '@mica-js/document/fused';
import type { DeviceContext, JitDebugController, ModelDebugTarget } from '../device.js';
import {
  FusedPreparationError,
  FusedRuntimeError,
  createHeadlessRuntime,
  type CompositeBoardDefinition,
  type DebugContinueEvent,
  type DebugStopEvent,
  type DebugTargetDescriptor,
  type RegisterGroupDescriptor,
} from './index.js';

const MCU_ID = 'test:debug-mcu';
const NO_CAP_MCU_ID = 'test:nocap-mcu';
const BOARD_ID = 'test:debug-board';
const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';
const STEP = toTimePs(1, 'ms');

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

function sha256(bytes: Uint8Array | string): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function lockOf(manifest: UnifiedDeviceManifest): { version: string; integrity: string } {
  const pkgBytes = new TextEncoder().encode(JSON.stringify(manifest, null, 2));
  const files = {
    'package.json': { size: pkgBytes.length, integrity: sha256(pkgBytes) },
  };
  return {
    version: manifest.version,
    integrity: sha256(
      canonicalJson({
        id: `${manifest.publisher}:${manifest.name}`,
        version: manifest.version,
        files,
      }),
    ),
  };
}

function createRegistry(packages: Readonly<Record<string, UnifiedDeviceManifest>>): DeviceRegistry {
  const blobs = new Map<string, Uint8Array>();
  for (const [id, manifest] of Object.entries(packages)) {
    blobs.set(id, new TextEncoder().encode(JSON.stringify(manifest, null, 2)));
  }
  return {
    async open(lock): Promise<PackageFiles> {
      const bytes = blobs.get(lock.id);
      if (bytes === undefined) throw new Error(`Unknown package ${lock.id}`);
      const table = {
        'package.json': { size: bytes.length, integrity: sha256(bytes) },
      };
      return {
        lock,
        files: table,
        read: async (path: string) => {
          if (path !== 'package.json') throw new Error(`Unknown file ${path}`);
          return bytes.slice();
        },
      };
    },
  };
}

function buildDebugCpuIR() {
  const b = createDeviceBuilder({ name: 'DebugMcu' });
  b.memory({ name: 'code', length: 64 });
  b.memory({ name: 'ram', length: 256 });
  b.state({ name: 'pc', type: types.number, initial: 0 });
  b.state({ name: 'sp', type: types.number, initial: 0x2000_0100 });
  b.state({ name: 'r0', type: types.number, initial: 0 });
  b.state({ name: 'xpsr', type: types.number, initial: 0x0100_0000 });
  b.state({ name: 'halted', type: types.bool, initial: false });
  return b.finish();
}

const CPU_IR = buildDebugCpuIR();

const REGISTER_GROUPS: readonly RegisterGroupDescriptor[] = [
  {
    id: 'core',
    title: 'Core Registers',
    registers: [
      { id: 'r0', name: 'R0', bits: 32, role: 'general', dwarfNumber: 0 },
      { id: 'sp', name: 'SP', bits: 32, role: 'sp', dwarfNumber: 13 },
      { id: 'pc', name: 'PC', bits: 32, role: 'pc', dwarfNumber: 15 },
      {
        id: 'xpsr',
        name: 'xPSR',
        bits: 32,
        role: 'flags',
        fields: [{ name: 'T', bitOffset: 24, bitWidth: 1, description: 'Thumb state' }],
      },
    ],
  },
  {
    id: 'sys',
    title: 'System',
    registers: [{ id: 'control', name: 'CONTROL', bits: 32, role: 'system' }],
  },
];

function createMcuManifest(overrides: Record<string, unknown> = {}): UnifiedDeviceManifest {
  return {
    publisher: 'test',
    name: 'debug-mcu',
    version: '1.0.0',
    engines: { mica: '^1.0.0' },
    displayName: 'Debuggable MCU',
    designatorPrefix: 'U',
    properties: {
      firmware: {
        type: 'program',
        loader: 'memory',
        formats: ['bin', 'elf'],
        addressSpaces: { code: { title: 'Flash', start: 0, size: 64 } },
        defaults: { addressSpace: 'code', loadAddress: 0 },
        nullable: true,
        default: null,
      },
      mode: { type: 'string', default: 'normal' },
    },
    model: {
      entry: 'model.js',
      methods: {
        boom: { params: { type: 'null' }, returns: { type: 'null' } },
      },
      debug: {
        kind: 'machine',
        architecture: 'arm-cortex-m4',
        chip: 'debug-arm',
        programProperty: 'firmware',
        endianness: 'little',
        addressBits: 32,
        addressSpaces: [
          { id: 'code', title: 'Code', start: 0, size: 64, default: true },
          { id: 'ram', title: 'RAM', start: 0x2000_0000, size: 256, default: false },
        ],
        exceptionFilters: [
          { id: 'bkpt', title: 'Software BKPT', default: true },
          { id: 'hardfault', title: 'HardFault', default: true },
        ],
        capabilities: {
          breakpoints: true,
          stepInstruction: true,
          exceptionBreakpoints: true,
          disassembly: true,
        },
      },
      ...overrides,
    },
  };
}

/**
 * Program layout executed by `createMcuFactory`:
 * - `mode === 'normal'`: loop `0 -> 2 -> 4 -> 6 -> 0` (each step writes RAM/R0, elapses 10_000 ps).
 * - `mode === 'trap'`: `0` (writes r0=1) -> `2` (BKPT trap `bkpt`) -> `4` (hardfault exception -> vector `16`) -> `16` (r0=0x77, loops).
 * - `mode === 'sleep'`: `0` -> `2` -> `0x100` (non-guest polling sleep loop @ 1_000 ps).
 * - `mode === 'jit-fault'`: `0` -> `2` (`assert(false)`).
 */
function createMcuFactory(
  options: { omitDebug?: boolean; omitDisassemble?: boolean; badRegisters?: boolean } = {},
) {
  return (ctx: DeviceContext & { props: { mode?: string } }) => {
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
        if (mode === 'normal') {
          if (input.pc === 0) {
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
        } else if (mode === 'trap') {
          if (input.pc === 0) {
            builder.instruction({ pc: 0, nextPc: 2 }, (body) => {
              body.writeState('r0', 1);
              body.elapse(1_000);
            });
          } else if (input.pc === 2) {
            builder.instruction({ pc: 2, nextPc: 4 }, (body) => {
              body.debugTrap('bkpt', 'software-breakpoint', 'BKPT #0', 2);
              body.writeState('r0', 2);
              body.elapse(1_000);
            });
          } else if (input.pc === 4) {
            builder.instruction({ pc: 4, nextPc: 16 }, (body) => {
              body.debugTrap('hardfault', 'exception', 'Illegal instruction', 4);
              body.writeState('xpsr', 0x0100_0003);
              body.elapse(1_000);
            });
          } else {
            builder.instruction({ pc: 16, nextPc: 16 }, (body) => {
              body.writeState('r0', 0x77);
              body.elapse(10_000);
            });
          }
        } else if (mode === 'sleep') {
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
        } else {
          if (input.pc === 0) {
            builder.instruction({ pc: 0, nextPc: 2 }, (body) => {
              body.writeState('r0', 99);
              body.elapse(1_000);
            });
          } else {
            builder.instruction({ pc: 2, nextPc: 2 }, (body) => {
              body.assert(false, () => 'Hardware lockup');
              body.elapse(1_000);
            });
          }
        }
        return builder.finish();
      },
    });
    ctx.loadBytes('code', Uint8Array.from([0x01, 0x20, 0x02, 0x20, 0x03, 0x20, 0x00, 0xbf]));
    const controller: JitDebugController = dbg.getJitController('cpu');

    const debugTarget: Record<string, unknown> = {
      describeRegisters: () =>
        options.badRegisters
          ? [
              { id: 'dup', title: 'A', registers: [] },
              { id: 'dup', title: 'B', registers: [] },
            ]
          : REGISTER_GROUPS,
      setBreakpoints: (bps: readonly { id: string; address: number; addressSpace?: string }[]) => {
        const active = new Set<number>();
        const verified = bps.map((bp) => {
          const space = bp.addressSpace ?? 'code';
          const ok = space === 'code' && bp.address < 64 && bp.address % 2 === 0;
          if (ok) active.add(bp.address);
          return {
            id: bp.id,
            verified: ok,
            address: bp.address,
            addressSpace: space,
            ...(ok ? {} : { message: 'Unaligned or outside code space' }),
          };
        });
        controller.setBreakpoints(active);
        return verified;
      },
      setExceptionBreakpoints: (filters: readonly string[]) => {
        controller.setTrapFilters(new Set(filters));
      },
      armStep: (stepMode: 'continue' | 'instruction') => {
        controller.armStep(stepMode);
      },
      halt: () => {
        controller.halt();
      },
      resume: () => {
        controller.resume();
      },
      getExecutionState: () => {
        const xpsr = Number(dbg.readState('xpsr'));
        return {
          pc: Number(dbg.readState('pc')),
          sp: Number(dbg.readState('sp')),
          halted: controller.halted,
          inIsr: (xpsr & 0xff) !== 0,
        };
      },
      readRegisters: (groupId?: string) => {
        const core = {
          r0: Number(dbg.readState('r0')),
          sp: Number(dbg.readState('sp')),
          pc: Number(dbg.readState('pc')),
          xpsr: Number(dbg.readState('xpsr')),
        };
        const sys = { control: 0 };
        if (groupId === 'core') return core;
        if (groupId === 'sys') return sys;
        return { ...core, ...sys };
      },
      readMemory: (space: string, address: number, length: number) => {
        if (space === 'ram') return dbg.readMemory('ram', address - 0x2000_0000, length);
        return dbg.readMemory('code', address, length);
      },
      disassemble: (address: number, count: number) => {
        const out = [];
        for (let i = 0; i < count && address + i * 2 + 2 <= 64; i++) {
          const addr = address + i * 2;
          out.push({
            address: addr,
            bytes: dbg.readMemory('code', addr, 2),
            mnemonic: 'movs',
            operands: `r0, #${i}`,
          });
        }
        return out;
      },
    };
    if (options.omitDisassemble) {
      delete debugTarget['disassemble'];
    }

    return {
      methods: {
        boom: () => {
          throw new Error('Explicit model method crash');
        },
      },
      sync() {},
      ...(options.omitDebug ? {} : { debug: debugTarget as unknown as ModelDebugTarget }),
      dispose() {},
    };
  };
}

function docFor(
  manifest: UnifiedDeviceManifest,
  properties: Readonly<Record<string, PropertyValue>> = {},
): FusedDocument {
  const id = `${manifest.publisher}:${manifest.name}`;
  return {
    version: 2,
    dependencies: { [id]: lockOf(manifest) },
    instances: [
      {
        id: U1,
        device: id,
        designator: 'U1',
        placement: { x: 0, y: 0, rotation: 0 },
        properties,
      },
    ],
    nodes: [],
    wires: [],
    labels: [],
    references: [],
  };
}

async function expectErrorCode(run: Promise<unknown>, code: string): Promise<FusedRuntimeError> {
  try {
    await run;
  } catch (cause) {
    expect(cause).toBeInstanceOf(FusedRuntimeError);
    expect((cause as FusedRuntimeError).code).toBe(code);
    return cause as FusedRuntimeError;
  }
  throw new Error(`Expected rejection with code "${code}"`);
}

describe('HeadlessRuntime IWorkbenchDebugService (RFC 0033 / RFC 0034)', () => {
  it('rejects manifest vs instance debug interface mismatches with model/invalid-interface', async () => {
    const manifestWithDebug = createMcuManifest();
    await expect(
      createHeadlessRuntime({
        document: docFor(manifestWithDebug),
        registry: createRegistry({ [MCU_ID]: manifestWithDebug }),
        loadModule: async () => ({
          model: CPU_IR,
          create: createMcuFactory({ omitDebug: true }),
        }),
        step: STEP,
      }),
    ).rejects.toMatchObject({ name: 'ModelFault', code: 'model/invalid-interface' });

    const manifestWithoutDebug: UnifiedDeviceManifest = {
      publisher: 'test',
      name: 'plain-mcu',
      version: '1.0.0',
      engines: { mica: '^1.0.0' },
      displayName: 'Plain',
      model: {
        entry: 'model.js',
        methods: { boom: { params: { type: 'null' }, returns: { type: 'null' } } },
      },
    };
    await expect(
      createHeadlessRuntime({
        document: docFor(manifestWithoutDebug),
        registry: createRegistry({ ['test:plain-mcu']: manifestWithoutDebug }),
        loadModule: async () => ({
          model: CPU_IR,
          create: createMcuFactory(),
        }),
        step: STEP,
      }),
    ).rejects.toMatchObject({ name: 'ModelFault', code: 'model/invalid-interface' });

    await expect(
      createHeadlessRuntime({
        document: docFor(manifestWithDebug),
        registry: createRegistry({ [MCU_ID]: manifestWithDebug }),
        loadModule: async () => ({
          model: CPU_IR,
          create: createMcuFactory({ omitDisassemble: true }),
        }),
        step: STEP,
      }),
    ).rejects.toMatchObject({ name: 'ModelFault', code: 'model/invalid-interface' });

    try {
      await createHeadlessRuntime({
        document: docFor(manifestWithDebug),
        registry: createRegistry({ [MCU_ID]: manifestWithDebug }),
        loadModule: async () => ({
          model: CPU_IR,
          create: createMcuFactory({ badRegisters: true }),
        }),
        step: STEP,
      });
      throw new Error('Expected invalid register groups to fail');
    } catch (cause) {
      expect(cause).not.toBeInstanceOf(FusedPreparationError);
      expect((cause as { code?: string }).code).toBe('model/invalid-interface');
    }
  });

  it('populates DebugTargetDescriptor including programRef and programFingerprint, attaches while running, inspects, steps, and resets', async () => {
    const manifest = createMcuManifest();
    const fingerprint = 'sha256:' + 'a'.repeat(64);
    const runtime = await createHeadlessRuntime({
      document: docFor(manifest, {
        firmware: { mode: 'project', projectId: 'proj-1', name: 'blink.elf' },
      }),
      registry: createRegistry({ [MCU_ID]: manifest }),
      loadModule: async () => ({ model: CPU_IR, create: createMcuFactory() }),
      programs: {
        projects: {
          async resolve() {
            return {
              kind: 'memory',
              format: 'bin',
              data: Uint8Array.from([0x01, 0x02, 0x03, 0x04]),
              fingerprint,
            };
          },
        },
      },
      step: STEP,
    });

    const stops: DebugStopEvent[] = [];
    const continues: DebugContinueEvent[] = [];
    const targetEvents: (readonly DebugTargetDescriptor[])[] = [];
    runtime.debug.onDidStop((e) => stops.push(e));
    runtime.debug.onDidContinue((e) => continues.push(e));
    runtime.debug.onDidChangeTargets((t) => targetEvents.push(t));

    const targets = runtime.debug.getTargets();
    expect(targets).toHaveLength(1);
    const desc = targets[0]!;
    expect(desc.instanceId).toBe(U1);
    expect(desc.designator).toBe('U1');
    expect(desc.deviceId).toBe(MCU_ID);
    expect(desc.kind).toBe('machine');
    expect(desc.architecture).toBe('arm-cortex-m4');
    expect(desc.chip).toBe('debug-arm');
    expect(desc.programProperty).toBe('firmware');
    expect(desc.programRef).toEqual({ mode: 'project', projectId: 'proj-1', name: 'blink.elf' });
    expect(desc.programFingerprint).toBe(fingerprint);
    expect(desc.registerGroups).toEqual(REGISTER_GROUPS);

    // Pause halts U1 cleanly at t=0 and emits DebugStopEvent with instanceId & pc.
    const initialPause = await runtime.debug.pause(U1);
    expect(initialPause).toEqual({ reason: 'pause', simTime: 0, instanceId: U1, pc: 0 });
    expect(stops).toEqual([{ reason: 'pause', simTime: 0, instanceId: U1, pc: 0 }]);
    // Calling pause again while halted returns cached stop without re-firing.
    expect(await runtime.debug.pause(U1)).toEqual(initialPause);
    expect(stops).toHaveLength(1);

    // Continue U1 unhalts the target and starts continuous board advancement.
    await runtime.debug.continue(U1);
    expect(continues).toEqual([{ instanceId: U1, simTime: 0 }]);
    await runtime.resume();

    // Register reads and stepping are rejected while target core is running, while readMemory is allowed at sync boundary.
    await expectErrorCode(runtime.debug.readRegisters(U1), 'debug/unavailable-state');
    await expectErrorCode(runtime.debug.disassemble(U1, 0, 1), 'debug/unavailable-state');
    await expectErrorCode(runtime.debug.stepInstruction(U1), 'debug/unavailable-state');
    const runningMem = await runtime.debug.readMemory(U1, 'code', 0, 4);
    expect(Array.from(runningMem)).toEqual([0x01, 0x20, 0x02, 0x20]);

    // Attach while running: set breakpoint at PC=4 plus an invalid-alignment unverified entry.
    const verified = await runtime.debug.setBreakpoints(U1, [
      { id: 'bp-4', address: 4 },
      { id: 'bp-bad', address: 3 },
    ]);
    expect(verified).toEqual([
      { id: 'bp-4', verified: true, address: 4, addressSpace: 'code' },
      {
        id: 'bp-bad',
        verified: false,
        address: 3,
        addressSpace: 'code',
        message: 'Unaligned or outside code space',
      },
    ]);

    // Wait for breakpoint stop event. Runtime stays running (device-level halt only)!
    await viWaitFor(() => stops.length >= 2);
    const bpStop = stops.at(-1)!;
    expect(bpStop.reason).toBe('breakpoint');
    expect(bpStop.instanceId).toBe(U1);
    expect(bpStop.pc).toBe(4);
    expect(bpStop.hitBreakpointIds).toEqual(['bp-4']);
    expect(runtime.getState().status).toBe('running');

    // Inspect registers, memory, disassembly, and execution state while halted.
    const execState = await runtime.debug.getExecutionState(U1);
    expect(execState).toEqual({ pc: 4, sp: 0x2000_0100, halted: true, inIsr: false });
    expect(await runtime.debug.readRegisters(U1)).toEqual({
      r0: 20,
      sp: 0x2000_0100,
      pc: 4,
      xpsr: 0x0100_0000,
      control: 0,
    });
    expect(await runtime.debug.readRegisters(U1, 'sys')).toEqual({ control: 0 });
    await expectErrorCode(runtime.debug.readRegisters(U1, 'missing'), 'debug/invalid-filter');

    const ramBytes = await runtime.debug.readMemory(U1, 'ram', 0x2000_0000, 4);
    expect(Array.from(ramBytes.slice(0, 2))).toEqual([0x11, 0x22]);
    expect(ramBytes[3]).toBe(0x00);
    ramBytes[0] = 0xff;
    expect(Array.from(await runtime.debug.readMemory(U1, 'ram', 0x2000_0000, 2))).toEqual([
      0x11, 0x22,
    ]);

    const dis = await runtime.debug.disassemble(U1, 0, 2);
    expect(dis).toHaveLength(2);
    expect(dis[0]!.address).toBe(0);
    expect(Array.from(dis[0]!.bytes)).toEqual([0x01, 0x20]);
    dis[0]!.bytes[0] = 0xff;
    const disAgain = await runtime.debug.disassemble(U1, 0, 1);
    expect(Array.from(disAgain[0]!.bytes)).toEqual([0x01, 0x20]);

    // Step one instruction while runtime is advancing (PC=4 -> PC=6).
    const stepRes = await runtime.debug.stepInstruction(U1);
    expect(stepRes.outcome).toBe('stopped');
    if (stepRes.outcome === 'stopped') {
      expect(stepRes.stop.reason).toBe('step');
      expect(stepRes.stop.instanceId).toBe(U1);
      expect(stepRes.stop.pc).toBe(6);
      expect(stepRes.stop.hitBreakpointIds).toBeUndefined();
    }

    // Chip reset with halt: true -> stays halted at current simTime (not 0 ps) and emits reset stop event.
    const timeBeforeReset = runtime.getState().simTime;
    expect(timeBeforeReset).toBeGreaterThan(0);
    const resetHaltStop = await runtime.debug.reset(U1, { halt: true });
    expect(resetHaltStop).toMatchObject({ reason: 'reset', instanceId: U1, pc: 0 });
    expect(resetHaltStop!.simTime).toBeGreaterThanOrEqual(timeBeforeReset);
    expect(runtime.getState().status).toBe('running');
    expect(await runtime.debug.getExecutionState(U1)).toMatchObject({ pc: 0, halted: true });
    expect(Array.from(await runtime.debug.readMemory(U1, 'ram', 0x2000_0000, 2))).toEqual([0, 0]);

    // Chip reset with halt: false -> preserves saved breakpoint 'bp-4' and hits it again from current simTime!
    const prevStopCount = stops.length;
    const prevContCount = continues.length;
    expect(await runtime.debug.reset(U1, { halt: false })).toBeUndefined();
    expect(continues.length).toBe(prevContCount + 1);
    expect(continues.at(-1)!.instanceId).toBe(U1);
    await viWaitFor(() => stops.length > prevStopCount);
    expect(stops.at(-1)!.reason).toBe('breakpoint');
    expect(stops.at(-1)!.instanceId).toBe(U1);
    expect(stops.at(-1)!.pc).toBe(4);
    expect(Array.from(await runtime.debug.readMemory(U1, 'ram', 0x2000_0000, 4))).toEqual([
      0x11, 0x22, 0x00, 0x00,
    ]);

    // Disposing fires empty targets and rejects subsequent calls with debug/disconnected.
    await runtime.dispose();
    expect(targetEvents.at(-1)).toEqual([]);
    expect(runtime.debug.getTargets()).toEqual([]);
    await expectErrorCode(runtime.debug.pause(U1), 'debug/disconnected');
    await expectErrorCode(runtime.debug.readRegisters(U1), 'debug/disconnected');
  });

  it('keeps other MCUs running when one halts, allows running readMemory, and resets only the target chip', async () => {
    const manifest = createMcuManifest();
    const mcuId = MCU_ID;
    const doc: FusedDocument = {
      version: 2,
      dependencies: { [mcuId]: lockOf(manifest) },
      instances: [
        {
          id: U1,
          device: mcuId,
          designator: 'U1',
          placement: { x: 0, y: 0, rotation: 0 },
          properties: {},
        },
        {
          id: U2,
          device: mcuId,
          designator: 'U2',
          placement: { x: 100, y: 0, rotation: 0 },
          properties: {},
        },
      ],
      nodes: [],
      wires: [],
      labels: [],
      references: [],
    };
    const runtime = await createHeadlessRuntime({
      document: doc,
      registry: createRegistry({ [mcuId]: manifest }),
      loadModule: async () => ({ model: CPU_IR, create: createMcuFactory() }),
      step: STEP,
    });
    const stops: DebugStopEvent[] = [];
    runtime.debug.onDidStop((e) => stops.push(e));

    await runtime.debug.setBreakpoints(U1, [{ id: 'bp-u1', address: 4 }]);
    await runtime.resume();
    await viWaitFor(() => stops.some((s) => s.instanceId === U1));

    // U1 halted at PC=4; U2 never had breakpoints and keeps running!
    expect(runtime.getState().status).toBe('running');
    expect((await runtime.debug.getExecutionState(U1)).halted).toBe(true);
    expect((await runtime.debug.getExecutionState(U2)).halted).toBe(false);
    await expectErrorCode(runtime.debug.readRegisters(U2), 'debug/unavailable-state');
    expect(await runtime.debug.readRegisters(U1)).toMatchObject({ pc: 4, r0: 20 });

    // Memory reads succeed on U2 even while U2 is actively running!
    const u2Ram = await runtime.debug.readMemory(U2, 'ram', 0x2000_0000, 2);
    expect(Array.from(u2Ram)).toEqual([0x11, 0x22]);

    // Chip-level reset on U1 resets U1 only; simTime & U2 keep running.
    const timeSnap = runtime.getState().simTime;
    const resetStop = await runtime.debug.reset(U1, { halt: true });
    expect(resetStop).toMatchObject({ reason: 'reset', instanceId: U1, pc: 0 });
    await viWaitFor(() => runtime.getState().simTime > timeSnap);
    expect((await runtime.debug.getExecutionState(U1)).halted).toBe(true);
    expect((await runtime.debug.getExecutionState(U2)).halted).toBe(false);
    await runtime.dispose();
  });

  it('supports exception filters, sleep step waiting, validation errors, capability checks, and faulted inspection', async () => {
    // 1) Software breakpoint & exception filter via debugTrap IR.
    const trapManifest = createMcuManifest();
    const trapRt = await createHeadlessRuntime({
      document: docFor(trapManifest, { mode: 'trap' }),
      registry: createRegistry({ [MCU_ID]: trapManifest }),
      loadModule: async () => ({ model: CPU_IR, create: createMcuFactory() }),
      step: STEP,
    });

    await expectErrorCode(
      trapRt.debug.setExceptionBreakpoints(U1, ['unknown']),
      'debug/invalid-filter',
    );
    await trapRt.debug.setExceptionBreakpoints(U1, ['bkpt', 'hardfault']);

    const trapStops: DebugStopEvent[] = [];
    trapRt.debug.onDidStop((e) => trapStops.push(e));
    await trapRt.resume();
    await viWaitFor(() => trapStops.length >= 1);
    expect(trapStops[0]).toMatchObject({
      reason: 'software-breakpoint',
      instanceId: U1,
      pc: 2,
      detail: 'BKPT #0',
    });
    expect(trapStops[0]!.hitBreakpointIds).toBeUndefined();

    // Continuing past software breakpoint triggers exception trap on PC=4.
    await trapRt.debug.continue(U1);
    await viWaitFor(() => trapStops.length >= 2);
    expect(trapStops[1]).toMatchObject({
      reason: 'exception',
      instanceId: U1,
      pc: 4,
      detail: 'Illegal instruction',
    });
    expect((await trapRt.debug.readRegisters(U1, 'core'))['xpsr']).toBe(0x0100_0000);
    await trapRt.dispose();

    // 2) Sleeping CPU returns waiting outcome when stepInstruction window elapses, and rejects invalid arguments.
    const sleepManifest: UnifiedDeviceManifest = {
      ...createMcuManifest(),
      name: 'nocap-mcu',
      model: {
        entry: 'model.js',
        methods: { boom: { params: { type: 'null' }, returns: { type: 'null' } } },
        debug: {
          kind: 'machine',
          architecture: 'arm-cortex-m4',
          endianness: 'little',
          addressBits: 32,
          addressSpaces: [{ id: 'code', start: 0, size: 64, default: true }],
          exceptionFilters: [],
          capabilities: {
            breakpoints: false,
            stepInstruction: true,
            exceptionBreakpoints: false,
            disassembly: false,
          },
        },
      },
    };
    const sleepRt = await createHeadlessRuntime({
      document: docFor(sleepManifest, { mode: 'sleep' }),
      registry: createRegistry({ [NO_CAP_MCU_ID]: sleepManifest }),
      loadModule: async () => ({ model: CPU_IR, create: createMcuFactory() }),
      step: STEP,
    });

    await expectErrorCode(sleepRt.debug.setBreakpoints('missing', []), 'debug/unknown-target');
    await expectErrorCode(sleepRt.debug.setBreakpoints(U1, []), 'debug/unsupported-capability');
    await expectErrorCode(
      sleepRt.debug.setExceptionBreakpoints(U1, []),
      'debug/unsupported-capability',
    );
    await expectErrorCode(sleepRt.debug.disassemble(U1, 0, 1), 'debug/unsupported-capability');
    await expectErrorCode(sleepRt.debug.readMemory(U1, 'nope', 0, 4), 'debug/invalid-address');
    await expectErrorCode(
      sleepRt.debug.readMemory(U1, 'code', 0, 1_048_577),
      'debug/invalid-address',
    );
    await expectErrorCode(sleepRt.debug.readMemory(U1, 'code', 60, 8), 'debug/invalid-address');
    await expectErrorCode(
      sleepRt.debug.stepInstruction(U1, { maxWaitPs: toTimePs(0, 'ps') }),
      'debug/invalid-options',
    );
    await expectErrorCode(
      sleepRt.debug.reset(U1, { halt: 'true' as unknown as boolean }),
      'debug/invalid-options',
    );

    // Halt U1 first before single-stepping while runtime is paused.
    await sleepRt.debug.pause(U1);
    // Step 1: PC=0 -> PC=2.
    const s1 = await sleepRt.debug.stepInstruction(U1);
    expect(s1).toMatchObject({
      outcome: 'stopped',
      stop: { reason: 'step', instanceId: U1, pc: 2 },
    });
    // Step 2: PC=2 sets halted and enters non-guest 0x100 polling loop -> waits for full maxWaitPs, then re-halts.
    const s2 = await sleepRt.debug.stepInstruction(U1, { maxWaitPs: toTimePs(5_000, 'ps') });
    expect(s2).toEqual({ outcome: 'waiting', simTime: STEP + 5_000 });
    expect(sleepRt.getState()).toEqual({ status: 'paused', simTime: STEP + 5_000 });
    expect((await sleepRt.debug.getExecutionState(U1)).halted).toBe(true);
    await sleepRt.dispose();

    const capped = await createHeadlessRuntime({
      document: docFor(sleepManifest, { mode: 'sleep' }),
      registry: createRegistry({ [NO_CAP_MCU_ID]: sleepManifest }),
      loadModule: async () => ({ model: CPU_IR, create: createMcuFactory() }),
      step: toTimePs(1_000, 'ps'),
      maxVirtualTimePs: toTimePs(2_234, 'ps'),
    });
    await capped.debug.pause(U1);
    await capped.debug.stepInstruction(U1);
    expect(await capped.debug.stepInstruction(U1)).toMatchObject({
      outcome: 'stopped',
      simTime: 2_234,
      stop: { reason: 'pause', instanceId: U1 },
    });
    await expectErrorCode(capped.debug.stepInstruction(U1), 'debug/unavailable-state');
    await capped.debug.continue(U1);
    await capped.resume();
    await capped.step();
    expect(capped.getState()).toEqual({ status: 'paused', simTime: 2_234 });
    await capped.dispose();

    // 3) Faulted state emits fault DebugStopEvent and preserves read-only inspection while blocking controls.
    const faultManifest = createMcuManifest();
    const faultRt = await createHeadlessRuntime({
      document: docFor(faultManifest, { mode: 'jit-fault' }),
      registry: createRegistry({ [MCU_ID]: faultManifest }),
      loadModule: async () => ({ model: CPU_IR, create: createMcuFactory() }),
      step: STEP,
    });
    const faultStops: DebugStopEvent[] = [];
    faultRt.debug.onDidStop((e) => faultStops.push(e));
    await faultRt.step().catch(() => undefined);
    expect(faultRt.getState().status).toBe('faulted');
    expect(faultStops).toHaveLength(1);
    expect(faultStops[0]).toMatchObject({
      reason: 'fault',
      instanceId: U1,
      pc: 2,
    });
    expect(await faultRt.debug.getExecutionState(U1)).toMatchObject({ pc: 2 });
    expect((await faultRt.debug.readRegisters(U1))['r0']).toBe(99);
    await expectErrorCode(faultRt.debug.pause(U1), 'debug/unavailable-state');
    await expectErrorCode(faultRt.debug.continue(U1), 'debug/unavailable-state');
    await expectErrorCode(faultRt.debug.stepInstruction(U1), 'debug/unavailable-state');
    await expectErrorCode(faultRt.debug.reset(U1), 'debug/unavailable-state');
    await expectErrorCode(faultRt.debug.setBreakpoints(U1, []), 'debug/unavailable-state');
    await faultRt.dispose();
  });

  it('proxies composite board MCU debug targets, maps traps to outer instanceId, and supports composite chip reset', async () => {
    const compManifest: UnifiedDeviceManifest = {
      publisher: 'test',
      name: 'debug-board',
      version: '1.0.0',
      engines: { mica: '^1.0.0' },
      displayName: 'Debug Board',
      designatorPrefix: 'B',
      model: {
        kind: 'composite',
        entry: 'model.js',
        methods: { ping: { params: { type: 'null' }, returns: { type: 'string' } } },
        debug: {
          kind: 'machine',
          architecture: 'arm-cortex-m4',
          chip: 'debug-arm',
          endianness: 'little',
          addressBits: 32,
          addressSpaces: [
            { id: 'code', start: 0, size: 64, default: true },
            { id: 'ram', start: 0x2000_0000, size: 256 },
          ],
          exceptionFilters: [{ id: 'bkpt', title: 'BKPT', default: true }],
          capabilities: {
            breakpoints: true,
            stepInstruction: true,
            exceptionBreakpoints: true,
            disassembly: true,
          },
        },
      },
    };

    const compositeDef: CompositeBoardDefinition = {
      kind: 'composite',
      compose() {
        return {
          devices: {
            mcu: { ir: CPU_IR, create: createMcuFactory() },
          },
          instances: [{ id: 'mcu', device: 'mcu', props: { mode: 'normal' } }],
          nets: [],
        };
      },
      bind(context) {
        const debug = context.subModels['mcu']!.debug!;
        return {
          methods: { ping: () => 'pong' },
          debug,
          dispose() {},
        };
      },
    };

    const runtime = await createHeadlessRuntime({
      document: docFor(compManifest),
      registry: createRegistry({ [BOARD_ID]: compManifest }),
      loadModule: async () => ({ composite: compositeDef }),
      step: STEP,
    });

    const stops: DebugStopEvent[] = [];
    runtime.debug.onDidStop((e) => stops.push(e));
    expect(runtime.debug.getTargets()).toHaveLength(1);
    expect(runtime.debug.getTargets()[0]!.instanceId).toBe(U1);

    await runtime.debug.setBreakpoints(U1, [{ id: 'comp-bp', address: 4 }]);
    await runtime.resume();
    await viWaitFor(() => stops.length >= 1);
    expect(stops[0]!).toMatchObject({
      reason: 'breakpoint',
      instanceId: U1,
      pc: 4,
      hitBreakpointIds: ['comp-bp'],
    });
    expect((await runtime.debug.readRegisters(U1))['r0']).toBe(20);

    // Chip-level reset on composite board resets inner MCU transparently through stable forwarding proxy.
    const resetStop = await runtime.debug.reset(U1, { halt: true });
    expect(resetStop).toMatchObject({ reason: 'reset', instanceId: U1, pc: 0 });
    expect((await runtime.debug.getExecutionState(U1)).halted).toBe(true);
    await runtime.dispose();
  });
});

async function viWaitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for debug condition');
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}
