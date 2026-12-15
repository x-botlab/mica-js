import { afterEach, describe, expect, it } from 'vitest';
import type { DeviceRegistry, PackageFiles, UnifiedDeviceManifest } from '@mica-js/document/fused';
import type { Scene3DDocument, Scene3DPose } from '@mica-js/document/scene-3d';
import { compileDDL } from '@mica-js/sdk/ddl';
import type {
  DeviceContext,
  JitDebugController,
  RegisterGroupDescriptor,
} from '@mica-js/sdk/device';
import {
  FusedRuntimeError,
  type DebugContinueEvent,
  type DebugStopEvent,
  type DebugTargetDescriptor,
} from '@mica-js/sdk/fused';
import type { PhysicsWorldPoseFrame, View3DPlacement } from '@mica-js/sdk/view3d';
import {
  attachScene3DCosimWorker,
  attachScene3DElectricalWorker,
  createScene3DCosimWorkerClient,
  type Scene3DCosimWorkerClient,
} from './worker.js';

const DEVICE = 'test:cosim-debug-mcu';
const BODY_DEVICE = 'test:falling-chassis';
const CHASSIS_ID = '11111111-1111-4111-8111-111111111111';
const MCU1_ID = '22222222-2222-4222-8222-222222222222';
const MCU2_ID = '33333333-3333-4333-8333-333333333333';
const IDENTITY_QUAT = [0, 0, 0, 1] as const;
const IDENTITY_POSE: Scene3DPose = { positionMm: [0, 0, 0], orientation: IDENTITY_QUAT };

const CPU_IR = await compileDDL(`
device CosimDebugMcu() {
  memory code[64];
  memory ram[256];
  state pc: number = 0;
  state sp: number = 536871168;
  state r0: number = 0;
  state xpsr: number = 16777216;
  state halted: bool = false;
}
`);

const PASSIVE_BODY_IR = await compileDDL(`
device FallingChassis() {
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

const MCU_MANIFEST: UnifiedDeviceManifest = {
  publisher: 'test',
  name: 'cosim-debug-mcu',
  version: '1.0.0',
  engines: { mica: '^1.0.0' },
  displayName: 'Cosim Debug MCU',
  designatorPrefix: 'U',
  properties: {},
  pins: {},
  model: {
    entry: 'model.js',
    debug: {
      kind: 'machine',
      architecture: 'arm-cortex-m4',
      chip: 'cosim-debug-arm',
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

const CHASSIS_MANIFEST: UnifiedDeviceManifest = {
  publisher: 'test',
  name: 'falling-chassis',
  version: '1.0.0',
  engines: { mica: '^1.0.0' },
  displayName: 'Falling Chassis',
  designatorPrefix: 'M',
  properties: {},
  pins: {},
  model: {
    entry: 'chassis-model.js',
  },
};

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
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
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0'));
  return `sha256:${hex.join('')}`;
}

async function createPackageEntry(
  id: string,
  manifest: UnifiedDeviceManifest,
  entryName: string,
  entryToken: string,
): Promise<{
  readonly lock: { readonly version: string; readonly integrity: string };
  readonly pkg: PackageFiles;
}> {
  const files: Record<string, Uint8Array> = {
    'package.json': new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
    [entryName]: new TextEncoder().encode(entryToken),
  };
  const table: Record<string, { size: number; integrity: string }> = {};
  for (const [path, bytes] of Object.entries(files)) {
    table[path] = { size: bytes.length, integrity: await sha256(new TextDecoder().decode(bytes)) };
  }
  const integrity = await sha256(canonicalJson({ id, version: manifest.version, files: table }));
  return {
    lock: { version: manifest.version, integrity },
    pkg: {
      lock: { id, version: manifest.version, integrity },
      files: table,
      async read(path: string) {
        const bytes = files[path];
        if (bytes === undefined) throw new Error(`Unknown file ${path}`);
        return bytes.slice();
      },
    },
  };
}

function createMcuModule() {
  return {
    model: CPU_IR,
    create: (ctx: DeviceContext) => {
      const dbg = ctx.debug!;
      ctx.attachJit({
        entry: 'cpu',
        code: 'code',
        pc: 'pc',
        debug: {
          isGuestPc: (pc: number) => pc < 64,
        },
        translate(input, builder) {
          const pc = input.pc;
          const nextPc = pc + 2 < 60 ? pc + 2 : 0;
          builder.instruction({ pc, nextPc }, (body) => {
            body.writeState('r0', pc + 10);
            body.store8('ram', Math.floor(pc / 2), pc + 1);
            body.elapse(1_000_000_000);
          });
          return builder.finish();
        },
      });
      const code = new Uint8Array(64);
      for (let i = 0; i < 64; i += 2) {
        code[i] = (0x10 + (i >> 1)) & 0xff;
        code[i + 1] = 0x20;
      }
      ctx.loadBytes('code', code);
      const controller: JitDebugController = dbg.getJitController('cpu');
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
            const bytes = dbg.readMemory('code', address, count * 2);
            const result = [];
            for (let i = 0; i < count; i++) {
              const off = i * 2;
              result.push({
                address: address + off,
                bytes: bytes.slice(off, off + 2),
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

function makeFallingPlacement(instanceId: string): View3DPlacement {
  return {
    instanceId,
    pose: { positionMm: [0, 200, 0], orientation: IDENTITY_QUAT },
    mount: undefined,
    bodies: [
      {
        id: 'frame',
        kind: 'dynamic',
        pose: { positionMm: [0, 200, 0], orientation: IDENTITY_QUAT },
        massKg: 0.5,
      },
    ],
    colliders: [
      {
        id: 'frame-box',
        body: 'frame',
        shape: { type: 'box', halfExtentsMm: [20, 10, 20] },
      },
    ],
    joints: [],
    actuators: [],
    connectors: [],
    contacts: [],
    snapSurfaces: [],
    sampleRays: [],
    imus: [],
    encoders: [],
    contactSensors: [],
  };
}

function makeMcuPlacement(instanceId: string): View3DPlacement {
  return {
    instanceId,
    pose: IDENTITY_POSE,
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
  };
}

async function setupFixture(multiPartition: boolean) {
  const mcuPkg = await createPackageEntry(DEVICE, MCU_MANIFEST, 'model.js', 'mcu-model-token');
  const chassisPkg = await createPackageEntry(
    BODY_DEVICE,
    CHASSIS_MANIFEST,
    'chassis-model.js',
    'chassis-model-token',
  );
  const registry: DeviceRegistry = {
    async open(lock) {
      if (lock.id === DEVICE) return mcuPkg.pkg;
      if (lock.id === BODY_DEVICE) return chassisPkg.pkg;
      throw new Error(`Unknown package ${lock.id}`);
    },
  };
  const instances: Scene3DDocument['instances'][number][] = [
    {
      id: CHASSIS_ID,
      device: BODY_DEVICE,
      pose: { positionMm: [0, 200, 0], orientation: IDENTITY_QUAT },
    },
    { id: MCU1_ID, device: DEVICE, pose: IDENTITY_POSE },
    ...(multiPartition ? [{ id: MCU2_ID, device: DEVICE, pose: IDENTITY_POSE }] : []),
  ];
  const document: Scene3DDocument = {
    version: 2,
    dependencies: {
      [DEVICE]: mcuPkg.lock,
      [BODY_DEVICE]: chassisPkg.lock,
    },
    instances,
    mounts: [],
    connections: [],
    physics: { accuracy: 'precise', stepMs: 1 },
  };
  const placements = new Map<string, View3DPlacement>([
    [CHASSIS_ID, makeFallingPlacement(CHASSIS_ID)],
    [MCU1_ID, makeMcuPlacement(MCU1_ID)],
    ...(multiPartition ? ([[MCU2_ID, makeMcuPlacement(MCU2_ID)]] as const) : []),
  ]);
  const loadModule = async (source: Uint8Array) => {
    const token = new TextDecoder().decode(source);
    if (token === 'mcu-model-token') return createMcuModule();
    if (token === 'chassis-model-token') {
      return {
        model: PASSIVE_BODY_IR,
        create: () => ({ methods: {}, sync() {}, dispose() {} }),
      };
    }
    throw new Error(`Unexpected module source: ${token}`);
  };
  return { document, placements, registry, loadModule };
}

function waitForEvent<T>(
  subscribe: (listener: (value: T) => void) => { dispose(): void },
  predicate: (value: T) => boolean = () => true,
  timeoutMs = 5_000,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      sub.dispose();
      reject(new Error(`Timed out after ${timeoutMs} ms waiting for event`));
    }, timeoutMs);
    const sub = subscribe((value) => {
      if (!predicate(value)) return;
      clearTimeout(timer);
      sub.dispose();
      resolve(value);
    });
  });
}

describe('Scene3D cosim device-level debugging', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function startClient(multiPartition: boolean): Promise<{
    readonly client: Scene3DCosimWorkerClient;
    readonly workerCount: number;
  }> {
    const fixture = await setupFixture(multiPartition);
    const channel = new MessageChannel();
    let workerCount = 0;
    const workerDisposers: Array<() => void> = [];
    const detach = attachScene3DCosimWorker(channel.port2, {
      loadModule: fixture.loadModule,
      ...(multiPartition
        ? {
            spawnElectricalWorker() {
              const subChannel = new MessageChannel();
              const release = attachScene3DElectricalWorker(subChannel.port2, {
                loadModule: fixture.loadModule,
              });
              workerCount += 1;
              return {
                port: subChannel.port1,
                dispose() {
                  release();
                  subChannel.port1.close();
                  subChannel.port2.close();
                },
              };
            },
          }
        : {}),
    });
    const client = await createScene3DCosimWorkerClient(channel.port1, {
      document: fixture.document,
      placements: fixture.placements,
      registry: fixture.registry,
      telemetry: { poseThrottleMs: 0 },
    });
    cleanups.push(async () => {
      await client.dispose();
      detach();
      for (const dispose of workerDisposers) dispose();
      channel.port1.close();
      channel.port2.close();
    });
    return { client, workerCount };
  }

  it.each([false, true])(
    'supports device-level halting, running readMemory, paused/running stepInstruction, and chip reset (multiPartition=%s)',
    async (multiPartition) => {
      const { client, workerCount } = await startClient(multiPartition);
      if (multiPartition) {
        expect(workerCount).toBe(3);
      }

      const targets = client.debug!.getTargets();
      expect(targets.map((target) => target.instanceId).sort()).toEqual(
        multiPartition ? [MCU1_ID, MCU2_ID].sort() : [MCU1_ID],
      );

      let latestFrame: PhysicsWorldPoseFrame = client.initialSnapshot.pose!;
      const poseSub = client.onDidPoseFrame((frame) => {
        latestFrame = frame;
      });
      cleanups.push(() => poseSub.dispose());

      const targetEvents: Array<readonly DebugTargetDescriptor[]> = [];
      const targetSub = client.debug!.onDidChangeTargets((next) => targetEvents.push(next));
      const stopEvents: DebugStopEvent[] = [];
      const stopSub = client.debug!.onDidStop((event) => stopEvents.push(event));
      const continueEvents: DebugContinueEvent[] = [];
      const continueSub = client.debug!.onDidContinue((event) => continueEvents.push(event));
      cleanups.push(
        () => targetSub.dispose(),
        () => stopSub.dispose(),
        () => continueSub.dispose(),
      );

      // Verify unknown target maps cleanly to debug/unknown-target over RPC
      await expect(
        client.debug!.getExecutionState('99999999-9999-4999-8999-999999999999'),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof FusedRuntimeError && err.code === 'debug/unknown-target',
      );

      // Arm breakpoint on MCU1 at PC = 2, leave MCU2 running freely in multi-partition mode
      const bpResults = await client.debug!.setBreakpoints(MCU1_ID, [
        { id: 'bp-2', address: 2, addressSpace: 'code' },
      ]);
      expect(bpResults).toHaveLength(1);
      expect(bpResults[0]?.verified).toBe(true);

      // While running, readRegisters is rejected with debug/unavailable-state while readMemory succeeds
      await expect(client.debug!.readRegisters(MCU1_ID)).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof FusedRuntimeError && err.code === 'debug/unavailable-state',
      );
      const initialCode = await client.debug!.readMemory(MCU1_ID, 'code', 0, 8);
      expect(initialCode).toBeInstanceOf(Uint8Array);
      expect(Array.from(initialCode.slice(0, 4))).toEqual([0x10, 0x20, 0x11, 0x20]);

      const stoppedOnBp = waitForEvent(
        client.debug!.onDidStop,
        (event) => event.instanceId === MCU1_ID && event.reason === 'breakpoint',
      );
      await client.resume();
      const bpEvent = await stoppedOnBp;
      expect(bpEvent.pc).toBe(2);
      expect(bpEvent.hitBreakpointIds).toEqual(['bp-2']);

      const chassisBodyIdx = client.physics!.bodyOrder.findIndex(
        (b) => b.instanceId === CHASSIS_ID,
      );
      expect(chassisBodyIdx).toBeGreaterThanOrEqual(0);
      const yAtBp = latestFrame.bodyPoses[chassisBodyIdx * 7 + 1]!;
      const timeAtBp = latestFrame.simTimeMs ?? 0;
      const mcu2RamAtBp = multiPartition
        ? await client.debug!.readMemory(MCU2_ID, 'ram', 0x2000_0000, 30)
        : undefined;

      // While MCU1 is halted at breakpoint, MuJoCo world & MCU2 keep advancing
      await waitForEvent(client.onDidPoseFrame, (frame) => (frame.simTimeMs ?? 0) >= timeAtBp + 10);
      expect(latestFrame.bodyPoses[chassisBodyIdx * 7 + 1]!).toBeLessThan(yAtBp);

      const u1State = await client.debug!.getExecutionState(MCU1_ID);
      expect(u1State.halted).toBe(true);
      expect(u1State.pc).toBe(2);

      const u1Regs = await client.debug!.readRegisters(MCU1_ID);
      expect(u1Regs.pc).toBe(2);
      expect(u1Regs.r0).toBe(10);

      const u1Ram = await client.debug!.readMemory(MCU1_ID, 'ram', 0x2000_0000, 4);
      expect(Array.from(u1Ram)).toEqual([1, 0, 0, 0]);

      const u1Disasm = await client.debug!.disassemble(MCU1_ID, 0, 2);
      expect(u1Disasm).toHaveLength(2);
      expect(Array.from(u1Disasm[0]!.bytes)).toEqual([0x10, 0x20]);

      if (multiPartition) {
        const nonZeroCount = (buf: Uint8Array) => buf.filter((v) => v !== 0).length;
        const mcu2RamLater = await client.debug!.readMemory(MCU2_ID, 'ram', 0x2000_0000, 30);
        expect(nonZeroCount(mcu2RamLater)).toBeGreaterThan(nonZeroCount(mcu2RamAtBp!));
        await expect(client.debug!.readRegisters(MCU2_ID)).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof FusedRuntimeError && err.code === 'debug/unavailable-state',
        );
      }

      // stepInstruction while world is running advances MCU1 1 instruction
      const stepRunning = await client.debug!.stepInstruction(MCU1_ID);
      expect(stepRunning.outcome).toBe('stopped');
      if (stepRunning.outcome === 'stopped') {
        expect(stepRunning.stop.instanceId).toBe(MCU1_ID);
        expect(stepRunning.stop.reason).toBe('step');
        expect(stepRunning.stop.pc).toBe(4);
      }
      expect((await client.debug!.readRegisters(MCU1_ID)).r0).toBe(12);

      // Pause world, then stepInstruction while paused: worker stepPump drives co-sim
      await client.pause();
      const timeBeforePausedStep = latestFrame.simTimeMs ?? 0;
      const stepPaused = await client.debug!.stepInstruction(MCU1_ID);
      expect(stepPaused.outcome).toBe('stopped');
      if (stepPaused.outcome === 'stopped') {
        expect(stepPaused.stop.instanceId).toBe(MCU1_ID);
        expect(stepPaused.stop.reason).toBe('step');
        expect(stepPaused.stop.pc).toBe(6);
      }
      expect((await client.debug!.readRegisters(MCU1_ID)).r0).toBe(14);
      expect(latestFrame.simTimeMs ?? 0).toBeGreaterThan(timeBeforePausedStep);

      // Clear breakpoint, continue MCU1 and verify DebugContinueEvent
      await client.debug!.setBreakpoints(MCU1_ID, []);
      const continued = waitForEvent(
        client.debug!.onDidContinue,
        (event) => event.instanceId === MCU1_ID,
      );
      await client.debug!.continue(MCU1_ID);
      const continueEvent = await continued;
      expect(continueEvent.instanceId).toBe(MCU1_ID);
      expect((await client.debug!.getExecutionState(MCU1_ID)).halted).toBe(false);

      // Chip-level reset halts MCU1 at PC=0 without resetting world time or MCU2
      const timeBeforeReset = latestFrame.simTimeMs ?? 0;
      const u2BeforeReset = multiPartition
        ? await client.debug!.readMemory(MCU2_ID, 'ram', 0x2000_0000, 30)
        : undefined;
      const resetStop = await client.debug!.reset(MCU1_ID, { halt: true });
      expect(resetStop?.instanceId).toBe(MCU1_ID);
      const resetState = await client.debug!.getExecutionState(MCU1_ID);
      expect(resetState.halted).toBe(true);
      expect(resetState.pc).toBe(0);
      expect((await client.debug!.readRegisters(MCU1_ID)).r0).toBe(0);
      expect(latestFrame.simTimeMs ?? 0).toBeGreaterThanOrEqual(timeBeforeReset);
      if (multiPartition) {
        const u2AfterReset = await client.debug!.readMemory(MCU2_ID, 'ram', 0x2000_0000, 30);
        expect(u2AfterReset.filter((v) => v !== 0).length).toBeGreaterThanOrEqual(
          u2BeforeReset!.filter((v) => v !== 0).length,
        );
      }

      expect(targetEvents.length).toBeGreaterThanOrEqual(0);
      expect(stopEvents.length).toBeGreaterThanOrEqual(3);
      expect(continueEvents.length).toBeGreaterThanOrEqual(1);
    },
  );
});
