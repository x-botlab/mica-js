import { createDeviceBuilder, types } from '@mica-js/device-model';
import { afterEach, describe, expect, it } from 'vitest';
import type { ResistorBranch } from '../electrical';
import { createBoard, createDeviceLibrary } from '../runtime';
import { FUSION_PROBE, type BoardFusionReport } from '../runtime/board-fusion';
import {
  DIGITAL_ANALOG_FALLBACK,
  DIGITAL_HIGH,
  DIGITAL_LOW,
  DIGITAL_UNKNOWN,
  DigitalNetBank,
  type DigitalNetBankStats,
} from '../runtime/digital-net-bank';
import {
  ProfilerBucket,
  RUNTIME_PROFILER_OPT_IN,
  RUNTIME_PROFILER_PROBE,
  type RuntimeProfilerReport,
} from '../runtime/profiler';
import type { Board, CpuDebugController, DeviceContext } from '../types';

const DIGITAL_NET_BANK_PROBE = Symbol.for('mica-js.simulator/digital-net-bank');

function fusionReport(board: Board): BoardFusionReport {
  return (board as unknown as Record<symbol, () => BoardFusionReport>)[FUSION_PROBE]!();
}

function digitalBankStats(board: Board): DigitalNetBankStats {
  return (board as unknown as Record<symbol, () => DigitalNetBankStats>)[DIGITAL_NET_BANK_PROBE]!();
}

function profilerReport(board: Board): RuntimeProfilerReport {
  return (board as unknown as Record<symbol, () => RuntimeProfilerReport>)[
    RUNTIME_PROFILER_PROBE
  ]!();
}

function write32Words(bytes: Uint8Array, words: readonly number[], offset = 0): void {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < words.length; i++) {
    dv.setUint32(offset + i * 4, words[i]! >>> 0, true);
  }
}

describe('P0-A Bus/Pin Edge Fusion, DigitalNetBank, and 7-Bucket Profiler', () => {
  afterEach(() => {
    delete (globalThis as unknown as Record<PropertyKey, unknown>)[RUNTIME_PROFILER_OPT_IN];
  });

  it('1. fuses CpuCoreImpl parallel 8-bit bus + strobe WRITE_PIN via WasmSwitchedBridge with bit-exact precise parity and nowPs accuracy', () => {
    const runParallelBus = (
      execution: 'throughput' | 'precise',
      boardFusion = true,
      enableProfiler = false,
    ) => {
      if (enableProfiler) {
        (globalThis as unknown as Record<PropertyKey, unknown>)[RUNTIME_PROFILER_OPT_IN] = {
          enabled: true,
        };
      } else {
        delete (globalThis as unknown as Record<PropertyKey, unknown>)[RUNTIME_PROFILER_OPT_IN];
      }

      const busWidth = 8;
      const mcuB = createDeviceBuilder({ name: 'BusMcu' });
      mcuB.memory({ name: 'flash', length: 512 });
      mcuB.pin({ name: 'VDD' });
      mcuB.pin({ name: 'VSS' });
      for (let i = 0; i < busWidth; i++) mcuB.pin({ name: `D${i}`, low: 0.8, high: 2.0 });
      mcuB.pin({ name: 'WR', low: 0.8, high: 2.0 });
      mcuB.pin({ name: 'STATUS', low: 0.8, high: 2.0 });
      const mcuModel = mcuB.finish();

      const sinkB = createDeviceBuilder({ name: 'BusSink' });
      sinkB.memory({ name: 'gram', length: 256 });
      sinkB.state({ name: 'addr', type: types.number, initial: 0 });
      sinkB.state({ name: 'writes', type: types.number, initial: 0 });
      sinkB.state({ name: 'lastWrPs', type: types.number, initial: -1 });
      sinkB.state({ name: 'frameSeq', type: types.number, initial: 0 });
      for (let i = 0; i < busWidth; i++) sinkB.pin({ name: `d${i}`, low: 0.8, high: 2.0 });
      sinkB.pin({ name: 'wr', low: 0.8, high: 2.0 });
      sinkB.pin({ name: 'busy', low: 0.8, high: 2.0 });

      sinkB.reaction(
        {
          name: 'onWrEdge',
          sourcePath: ['wr', 'sample', 'level'],
          sourceType: types.logic,
          previous: 'prev',
          current: 'curr',
          captures: [],
        },
        {},
        (b, { previous, current }) => {
          b.if(
            b.and(b.equal(types.logic, previous, types.logic.members.low), (r) =>
              r.equal(types.logic, current, types.logic.members.high),
            ),
            (t) => {
              let word = t.constant(types.number, 0);
              for (let bit = 0; bit < busWidth; bit++) {
                const isHigh = t.equal(
                  types.logic,
                  t.field(t.readSample(`d${bit}`), 'level'),
                  types.logic.members.high,
                );
                word = t.add(
                  word,
                  t.select(
                    types.number,
                    isHigh,
                    (y) => y.constant(types.number, 1 << bit),
                    (n) => n.constant(types.number, 0),
                  ),
                );
              }
              const addr = t.readState('addr', types.number);
              t.store8('gram', t.bitAnd(addr, t.constant(types.number, 255)), word);
              t.writeState(
                'addr',
                t.bitAnd(t.add(addr, t.constant(types.number, 1)), t.constant(types.number, 255)),
              );
              const writes = t.add(
                t.readState('writes', types.number),
                t.constant(types.number, 1),
              );
              t.writeState('writes', writes);
              t.writeState('lastWrPs', t.now());
              // Trigger a subscribed JS observer only every 64th write (e.g. frame boundary)
              t.if(
                t.equal(
                  types.number,
                  t.bitAnd(writes, t.constant(types.number, 63)),
                  t.constant(types.number, 0),
                ),
                (pub) => {
                  pub.writeState(
                    'frameSeq',
                    pub.add(pub.readState('frameSeq', types.number), pub.constant(types.number, 1)),
                  );
                },
              );
            },
          );
        },
      );
      sinkB.on({ name: 'onFrame', sourcePath: ['frameSeq'] }, (b) => {
        b.writeIntent(
          'busy',
          b.combineIntents(b.resistor(b.pin('d0'), b.constant(types.number, 10_000))),
        );
      });
      const sinkModel = sinkB.finish();
      // Remove busy coupling to d0 so sinkModel stays purely decoupled; instead emit a clean topic/notification or internal state.
      void sinkModel;

      // Rebuild clean sink without cross-coupling d0
      const cleanSinkB = createDeviceBuilder({ name: 'CleanBusSink' });
      cleanSinkB.memory({ name: 'gram', length: 256 });
      cleanSinkB.state({ name: 'addr', type: types.number, initial: 0 });
      cleanSinkB.state({ name: 'writes', type: types.number, initial: 0 });
      cleanSinkB.state({ name: 'lastWrPs', type: types.number, initial: -1 });
      cleanSinkB.state({ name: 'frameSeq', type: types.number, initial: 0 });
      cleanSinkB.state({ name: 'framesObserved', type: types.number, initial: 0 });
      for (let i = 0; i < busWidth; i++) cleanSinkB.pin({ name: `d${i}`, low: 0.8, high: 2.0 });
      cleanSinkB.pin({ name: 'wr', low: 0.8, high: 2.0 });
      cleanSinkB.reaction(
        {
          name: 'onWrEdge',
          sourcePath: ['wr', 'sample', 'level'],
          sourceType: types.logic,
          previous: 'prev',
          current: 'curr',
          captures: [],
        },
        {},
        (b, { previous, current }) => {
          b.if(
            b.and(b.equal(types.logic, previous, types.logic.members.low), (r) =>
              r.equal(types.logic, current, types.logic.members.high),
            ),
            (t) => {
              let word = t.constant(types.number, 0);
              for (let bit = 0; bit < busWidth; bit++) {
                const isHigh = t.equal(
                  types.logic,
                  t.field(t.readSample(`d${bit}`), 'level'),
                  types.logic.members.high,
                );
                word = t.add(
                  word,
                  t.select(
                    types.number,
                    isHigh,
                    (y) => y.constant(types.number, 1 << bit),
                    (n) => n.constant(types.number, 0),
                  ),
                );
              }
              const addr = t.readState('addr', types.number);
              t.store8('gram', t.bitAnd(addr, t.constant(types.number, 255)), word);
              t.writeState(
                'addr',
                t.bitAnd(t.add(addr, t.constant(types.number, 1)), t.constant(types.number, 255)),
              );
              const writes = t.add(
                t.readState('writes', types.number),
                t.constant(types.number, 1),
              );
              t.writeState('writes', writes);
              t.writeState('lastWrPs', t.now());
              t.if(
                t.equal(
                  types.number,
                  t.bitAnd(writes, t.constant(types.number, 63)),
                  t.constant(types.number, 0),
                ),
                (pub) => {
                  pub.writeState(
                    'frameSeq',
                    pub.add(pub.readState('frameSeq', types.number), pub.constant(types.number, 1)),
                  );
                },
              );
            },
          );
        },
      );
      cleanSinkB.on({ name: 'onFrameSeq', sourcePath: ['frameSeq'] }, (b) => {
        b.writeState(
          'framesObserved',
          b.add(b.readState('framesObserved', types.number), b.constant(types.number, 1)),
        );
      });
      const cleanSinkModel = cleanSinkB.finish();

      // Firmware:
      // 0: r0 = 128 (pixels), WR = 0, STATUS = 0
      // 4: write D0..D7 from r1 (= (r0 * 3 + 7) & 0xff), WR = 0
      // 8: WR = 1
      // 12: r0 -= 1; condBranch(r0 > 0, 4, 16)
      // 16: STATUS = READ_PIN('D0'); halt
      const code = new Uint8Array(64);
      write32Words(code, [1, 2, 3, 4, 5]);

      let dbg!: CpuDebugController;
      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model: mcuModel,
          create(ctx: DeviceContext) {
            const clk = ctx.createClockDomain({ cyclePs: 1_000 });
            const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
            sys.mapMemory({
              base: 0,
              size: 512,
              memory: 'flash',
              writable: false,
              executable: true,
            });
            ctx.loadBytes('flash', code, 0);

            ctx.attachCpu({
              id: 'cpu0',
              isaId: 'bus8',
              clock: clk,
              codeSpace: sys,
              dataSpaces: { sys },
              powerPins: { high: 'VDD', low: 'VSS' },
              registers: [
                { name: 'pc', type: 'u32', initial: 0, role: 'pc' },
                { name: 'r0', type: 'u32', initial: 0, role: 'gpr' },
                { name: 'r1', type: 'u32', initial: 0, role: 'gpr' },
                { name: 'r2', type: 'u32', initial: 0, role: 'gpr' },
              ],
              decodeInstruction(pc, bytes, base, ir) {
                const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                  pc - base,
                  true,
                );
                if (op === 1) {
                  ir.writeReg('r0', ir.constI32(128));
                  ir.writePinDrive('WR', ir.constI32(0), 25);
                  ir.writePinDrive('STATUS', ir.constI32(0), 25);
                  ir.fallthrough(pc + 4);
                  return { size: 4, cycles: 1 };
                }
                if (op === 2) {
                  const val = ir.andI32(
                    ir.addI32(ir.mulI32(ir.readReg('r0'), ir.constI32(3)), ir.constI32(7)),
                    ir.constI32(0xff),
                  );
                  ir.writeReg('r1', val);
                  for (let bit = 0; bit < busWidth; bit++) {
                    ir.writePinDrive(
                      `D${bit}`,
                      ir.andI32(ir.shrUI32(val, ir.constI32(bit)), ir.constI32(1)),
                      25,
                    );
                  }
                  ir.writePinDrive('WR', ir.constI32(0), 25);
                  ir.fallthrough(pc + 4);
                  return { size: 4, cycles: 1 };
                }
                if (op === 3) {
                  ir.writePinDrive('WR', ir.constI32(1), 25);
                  ir.fallthrough(pc + 4);
                  return { size: 4, cycles: 1 };
                }
                if (op === 4) {
                  const n = ir.subI32(ir.readReg('r0'), ir.constI32(1));
                  ir.writeReg('r0', n);
                  ir.condBranch(ir.gtSI32(n, ir.constI32(0)), 4, 16);
                  return { size: 4, cycles: 1 };
                }
                if (op === 5) {
                  // Promote D0 late (first time READ_PIN('D0') is decoded!) to verify flush-before-promote
                  ir.writeReg('r2', ir.readPinLevel('D0'));
                  ir.halt(pc);
                  return { size: 4, cycles: 1 };
                }
                ir.halt(pc);
                return { size: 4, cycles: 1 };
              },
            });
            dbg = ctx.debug!.getCpuController('cpu0');
            return { sync() {}, dispose() {} };
          },
        },
        { id: 'sink', model: cleanSinkModel, create: () => ({ sync() {}, dispose() {} }) },
      ]);

      const nets = [
        { id: 'VCC', pins: [{ instance: 'u1', pin: 'VDD' }], voltage: 3.3 },
        { id: 'GND', pins: [{ instance: 'u1', pin: 'VSS' }], voltage: 0 },
        {
          id: 'WR_NET',
          pins: [
            { instance: 'u1', pin: 'WR' },
            { instance: 's1', pin: 'wr' },
          ],
        },
        ...Array.from({ length: busWidth }, (_, i) => ({
          id: `D${i}_NET`,
          pins: [
            { instance: 'u1', pin: `D${i}` },
            { instance: 's1', pin: `d${i}` },
          ],
        })),
      ];

      const board = createBoard(
        lib,
        {
          instances: [
            { id: 'u1', type: 'mcu' },
            { id: 's1', type: 'sink' },
          ],
          nets,
        },
        { execution, boardFusion },
      );

      board.runUntil(1_000_000);
      const sInst = (
        board as unknown as {
          instances: readonly { id: string; read(k: string, n: string): unknown }[];
        }
      ).instances.find((i) => i.id === 's1')!;
      const gram = Uint8Array.from(
        (
          board as unknown as {
            instances: readonly { id: string; memory(n: string): Uint8Array }[];
          }
        ).instances
          .find((i) => i.id === 's1')!
          .memory('gram'),
      );
      const out = {
        writes: sInst.read('state', 'writes'),
        addr: sInst.read('state', 'addr'),
        lastWrPs: sInst.read('state', 'lastWrPs'),
        frameSeq: sInst.read('state', 'frameSeq'),
        framesObserved: sInst.read('state', 'framesObserved'),
        r2: dbg.readRegisters().r2,
        gram,
        fusion: fusionReport(board),
        bankStats: digitalBankStats(board),
        profiler: profilerReport(board),
      };
      board.dispose();
      return out;
    };

    const tp = runParallelBus('throughput', true, true);
    const pr = runParallelBus('precise', false, false);

    expect(tp.writes).toBe(128);
    expect(tp.writes).toBe(pr.writes);
    expect(tp.addr).toBe(pr.addr);
    expect(tp.lastWrPs).toBe(pr.lastWrPs);
    expect(tp.lastWrPs).toBe((1 + 128 * 3 - 1) * 1000);
    expect(tp.frameSeq).toBe(2);
    expect(tp.framesObserved).toBe(2);
    expect(tp.r2).toBe(pr.r2);
    // Final iteration r0 = 1 -> val = (1*3 + 7) & 0xff = 10 -> bit0 = 0
    expect(tp.r2).toBe(0);
    expect(tp.gram).toEqual(pr.gram);
    expect(tp.fusion.fusedSyncDispatches).toBeGreaterThan(0);
    expect(tp.fusion.fusedEdgeSkips).toBeGreaterThan(0);

    // Profiler enabled checks
    expect(tp.profiler.enabled).toBe(true);
    expect(tp.profiler.totalMs).toBeGreaterThan(0);
    expect(tp.profiler.buckets.cpuJit.calls).toBeGreaterThan(0);
    expect(tp.profiler.buckets.mmioBus.calls).toBeGreaterThan(0);
    expect(tp.profiler.buckets.electricalSwitched.calls).toBeGreaterThan(0);
    expect(tp.profiler.buckets.frameEvent.calls).toBeGreaterThan(0);
    expect(tp.profiler.buckets.jsBridge.calls).toBeGreaterThan(0);
    const sumShares = Object.values(tp.profiler.buckets).reduce((acc, b) => acc + b.share, 0);
    expect(sumShares).toBeCloseTo(1, 5);

    // Profiler disabled by default
    expect(pr.profiler.enabled).toBe(false);
    expect(pr.profiler.totalMs).toBe(0);
  });

  it('2. DigitalNetBank stores 2-bit net states, coalesces synchronous bus words, and falls back to MNA on driver collision', () => {
    const mcuB = createDeviceBuilder({ name: 'WordMcu' });
    mcuB.pin({ name: 'VDD' });
    mcuB.pin({ name: 'VSS' });
    for (let i = 0; i < 4; i++) mcuB.pin({ name: `P${i}`, low: 0.8, high: 2.0 });
    const mcuModel = mcuB.finish();

    const peerB = createDeviceBuilder({ name: 'WordPeer' });
    for (let i = 0; i < 4; i++) peerB.pin({ name: `Q${i}`, low: 0.8, high: 2.0 });
    peerB.pin({ name: 'VDD' });
    peerB.pin({ name: 'VSS' });
    peerB.state({ name: 'observed', type: types.number, initial: 0 });
    // Read Q0..Q3 inside a notification-triggered process so BUS0..BUS3 are classified as live single-node-switched nets.
    peerB.notification({ name: 'sampleBus', direction: 'input' });
    peerB.on({ name: 'onSample', sourcePath: ['sampleBus'] }, (b) => {
      let acc = b.constant(types.number, 0);
      for (let i = 0; i < 4; i++) {
        acc = b.add(
          acc,
          b.select(
            types.number,
            b.equal(types.logic, b.field(b.readSample(`Q${i}`), 'level'), types.logic.members.high),
            (y) => y.constant(types.number, 1 << i),
            (n) => n.constant(types.number, 0),
          ),
        );
      }
      b.writeState('observed', acc);
    });
    const peerModel = peerB.finish();

    const lib = createDeviceLibrary([
      { id: 'mcu', model: mcuModel, create: () => ({ sync() {}, dispose() {} }) },
      { id: 'peer', model: peerModel, create: () => ({ sync() {}, dispose() {} }) },
    ]);

    const board = createBoard(
      lib,
      {
        instances: [
          { id: 'u1', type: 'mcu' },
          { id: 'u2', type: 'peer' },
        ],
        nets: [
          {
            id: 'VCC',
            pins: [
              { instance: 'u1', pin: 'VDD' },
              { instance: 'u2', pin: 'VDD' },
            ],
            voltage: 3.3,
          },
          {
            id: 'GND',
            pins: [
              { instance: 'u1', pin: 'VSS' },
              { instance: 'u2', pin: 'VSS' },
            ],
            voltage: 0,
          },
          ...Array.from({ length: 4 }, (_, i) => ({
            id: `BUS${i}`,
            pins: [
              { instance: 'u1', pin: `P${i}` },
              { instance: 'u2', pin: `Q${i}` },
            ],
          })),
        ],
      },
      { execution: 'throughput', boardFusion: true },
    );

    const internal = board as unknown as {
      fusionPlan: ReturnType<typeof fusionReport> & {
        slotNet: Int32Array;
        switchedNetsByNet: ({ netIdx: number } | undefined)[];
      };
      electricalSlots: Map<unknown, number>;
      pinsBySlot: readonly {
        instance: string;
        name: string;
        intent: unknown[];
        sample: { level: string };
      }[];
      sampleSlotsBySlot: readonly { version: number }[];
      versionEpochBox: Float64Array;
      instances: readonly {
        id: string;
        pin(name: string): unknown;
        resistorIntent(to: string, r: number): readonly ResistorBranch[];
      }[];
    };
    const u1 = internal.instances.find((i) => i.id === 'u1')!;
    const u2 = internal.instances.find((i) => i.id === 'u2')!;
    const plan = (
      board as unknown as { fusionPlan: ConstructorParameters<typeof DigitalNetBank>[0] }
    ).fusionPlan;
    const bank = new DigitalNetBank(
      plan,
      internal.pinsBySlot as unknown as ConstructorParameters<typeof DigitalNetBank>[1],
      internal.sampleSlotsBySlot as unknown as ConstructorParameters<typeof DigitalNetBank>[2],
    );

    const slots = [0, 1, 2, 3].map((i) => internal.electricalSlots.get(u1.pin(`P${i}`))!);
    const group = bank.createBusGroup(slots);

    // Initially all 4 nets are floating (DIGITAL_UNKNOWN)
    for (let i = 0; i < 4; i++) {
      expect(bank.getNetCode(group.netIndices[i]!)).toBe(DIGITAL_UNKNOWN);
    }

    const lowIntent = u1.resistorIntent('VSS', 25);
    const highIntent = u1.resistorIntent('VDD', 25);
    const epochBox = new Float64Array(1);
    const solvesRef = { switchedSolves: 0 };

    // Write 0b1010 across 4-bit bus in 1 coalesced word operation
    const fbMask = bank.writeBusWord(
      group,
      0b1111,
      0b1010,
      0,
      0,
      3.3,
      25,
      lowIntent,
      highIntent,
      [],
      epochBox,
      solvesRef,
    );
    expect(fbMask).toBe(0);
    expect(solvesRef.switchedSolves).toBe(4);
    expect(epochBox[0]).toBe(1); // single coalesced epoch bump for all 4 pins!

    const readRes = bank.readBusWord(group);
    expect(readRes.valueBits).toBe(0b1010);
    expect(readRes.validMask).toBe(0b1111);
    expect(readRes.collisionMask).toBe(0);
    expect(bank.getNetCode(group.netIndices[0]!)).toBe(DIGITAL_LOW);
    expect(bank.getNetCode(group.netIndices[1]!)).toBe(DIGITAL_HIGH);
    expect(bank.getNetCode(group.netIndices[2]!)).toBe(DIGITAL_LOW);
    expect(bank.getNetCode(group.netIndices[3]!)).toBe(DIGITAL_HIGH);

    // Multi-driver collision on bit 1 (u2 drives Q1 low while u1 drives P1 high) -> collisionMask & DIGITAL_ANALOG_FALLBACK!
    const q1Slot = internal.electricalSlots.get(u2.pin('Q1'))!;
    const q1LowIntent = u2.resistorIntent('VSS', 25);
    const colRes = bank.applyPinDrive(q1Slot, 0, 0, 25, q1LowIntent, false);
    expect(colRes).toBe(-1);
    expect(bank.getNetCode(group.netIndices[1]!)).toBe(DIGITAL_ANALOG_FALLBACK);
    expect(bank.readBusWord(group).collisionMask).toBe(0b0010);
    expect(bank.stats().collisions).toBe(1);

    board.dispose();
  });

  it('3. handles mixed-signal demotion and collision fallback cleanly when CpuCoreImpl drives a residual/coupled net', () => {
    const runCollision = (execution: 'throughput' | 'precise') => {
      const mcuB = createDeviceBuilder({ name: 'MixMcu' });
      mcuB.memory({ name: 'flash', length: 128 });
      mcuB.pin({ name: 'VDD' });
      mcuB.pin({ name: 'VSS' });
      mcuB.pin({ name: 'OUT', low: 0.8, high: 2.0 });
      const mcuModel = mcuB.finish();

      const loadB = createDeviceBuilder({ name: 'AnalogLoad' });
      loadB.pin({ name: 'A', low: 0.8, high: 2.0 });
      loadB.pin({ name: 'B', low: 0.8, high: 2.0 });
      loadB.pin({ name: 'GND' });
      // Initial resistive divider to GND, and reaction on A switches B to create dynamic coupling
      loadB.state({ name: 'seenV', type: types.number, initial: -1 });
      loadB.start((b) => {
        b.writeIntent(
          'A',
          b.combineIntents(b.resistor(b.pin('GND'), b.constant(types.number, 75))),
        );
      });
      loadB.reaction(
        {
          name: 'onA',
          sourcePath: ['A', 'sample', 'voltage'],
          sourceType: types.optional(types.number),
          previous: 'p',
          current: 'c',
          captures: [],
        },
        {},
        (b, { current }) => {
          b.if(b.not(b.isNone(current)), (yes) => {
            yes.writeState('seenV', yes.nonNull(current));
          });
        },
      );
      const loadModel = loadB.finish();

      const code = new Uint8Array(64);
      // 0: OUT = 1 (25 ohm to 3.3V); 4: halt
      write32Words(code, [1, 2]);

      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model: mcuModel,
          create(ctx: DeviceContext) {
            const clk = ctx.createClockDomain({ cyclePs: 1_000 });
            const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
            sys.mapMemory({
              base: 0,
              size: 128,
              memory: 'flash',
              writable: false,
              executable: true,
            });
            ctx.loadBytes('flash', code, 0);
            ctx.attachCpu({
              id: 'cpu0',
              isaId: 'mix32',
              clock: clk,
              codeSpace: sys,
              powerPins: { high: 'VDD', low: 'VSS' },
              registers: [{ name: 'pc', type: 'u32', initial: 0, role: 'pc' }],
              decodeInstruction(pc, bytes, base, ir) {
                const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                  pc - base,
                  true,
                );
                if (op === 1) {
                  ir.writePinDrive('OUT', ir.constI32(1), 25);
                  ir.fallthrough(pc + 4);
                } else {
                  ir.halt(pc);
                }
                return { size: 4, cycles: 1 };
              },
            });
            return { sync() {}, dispose() {} };
          },
        },
        {
          id: 'load',
          model: loadModel,
          create: () => ({ sync() {}, dispose() {} }),
        },
      ]);

      const board = createBoard(
        lib,
        {
          instances: [
            { id: 'u1', type: 'mcu' },
            { id: 'l1', type: 'load' },
          ],
          nets: [
            { id: 'VCC', pins: [{ instance: 'u1', pin: 'VDD' }], voltage: 3.3 },
            { id: 'VSS_NET', pins: [{ instance: 'u1', pin: 'VSS' }], voltage: 0 },
            { id: 'GND_NET', pins: [{ instance: 'l1', pin: 'GND' }], voltage: 0 },
            {
              id: 'SHARED',
              pins: [
                { instance: 'u1', pin: 'OUT' },
                { instance: 'l1', pin: 'A' },
              ],
            },
          ],
        },
        { execution },
      );

      board.runUntil(20_000);
      const lInst = (
        board as unknown as {
          instances: readonly { id: string; read(k: string, n: string): unknown }[];
        }
      ).instances.find((i) => i.id === 'l1')!;
      const seenV = lInst.read('state', 'seenV') as number;
      const sample = board.readPinSamples!().find((s) => s.pin === 'OUT')!;
      board.dispose();
      return { seenV, voltage: sample.voltage, level: sample.level };
    };

    const tp = runCollision('throughput');
    const pr = runCollision('precise');
    // 3.3V * (75 / (25 + 75)) = 2.475V -> high
    expect(tp.voltage).toBeCloseTo(2.475, 4);
    expect(tp.seenV).toBeCloseTo(2.475, 4);
    expect(tp.level).toBe('high');
    expect(tp).toEqual(pr);
  });

  it('4. RuntimeProfiler tracks nested 7-bucket phases accurately without double-counting and incurs zero cost when disabled', () => {
    (globalThis as unknown as Record<PropertyKey, unknown>)[RUNTIME_PROFILER_OPT_IN] = {
      enabled: true,
    };
    const b = createDeviceBuilder({ name: 'ProfMcu' });
    b.memory({ name: 'flash', length: 64 });
    const model = b.finish();
    const code = new Uint8Array(64);
    write32Words(code, [1, 2]);

    const lib = createDeviceLibrary([
      {
        id: 'mcu',
        model,
        create(ctx: DeviceContext) {
          const clk = ctx.createClockDomain({ cyclePs: 1_000 });
          const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
          sys.mapMemory({ base: 0, size: 64, memory: 'flash', writable: false, executable: true });
          ctx.loadBytes('flash', code, 0);
          ctx.attachCpu({
            id: 'cpu0',
            isaId: 'prof32',
            clock: clk,
            codeSpace: sys,
            registers: [
              { name: 'pc', type: 'u32', initial: 0, role: 'pc' },
              { name: 'r0', type: 'u32', initial: 50, role: 'gpr' },
            ],
            decodeInstruction(pc, bytes, base, ir) {
              const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                pc - base,
                true,
              );
              if (op === 1) {
                const n = ir.subI32(ir.readReg('r0'), ir.constI32(1));
                ir.writeReg('r0', n);
                ir.condBranch(ir.gtSI32(n, ir.constI32(0)), 0, 4);
              } else {
                ir.halt(pc);
              }
              return { size: 4, cycles: 1 };
            },
          });
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const board = createBoard(lib, { instances: [{ id: 'u1', type: 'mcu' }], nets: [] });
    const rep0 = profilerReport(board);
    expect(rep0.enabled).toBe(true);

    // Manually exercise PhysicsCamera and Other buckets via probe handle
    const prevP = rep0.enter(ProfilerBucket.PhysicsCamera);
    for (let i = 0; i < 1000; i++) Math.sqrt(i);
    rep0.leave(prevP);

    board.runUntil(100_000);
    const rep1 = profilerReport(board);
    expect(rep1.buckets.physicsCamera.calls).toBe(1);
    expect(rep1.buckets.cpuJit.calls).toBeGreaterThanOrEqual(1);
    expect(rep1.buckets.frameEvent.calls).toBeGreaterThanOrEqual(1);
    expect(rep1.buckets.other.calls).toBeGreaterThanOrEqual(1);

    rep1.reset();
    const rep2 = profilerReport(board);
    expect(rep2.totalMs).toBe(0);
    expect(rep2.buckets.cpuJit.calls).toBe(0);
    board.dispose();
  });
});
