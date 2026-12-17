import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { createDeviceBuilder, types } from '@mica-js/device-model';
import { createBoard, createDeviceLibrary } from '../dist/index.js';

const CYCLE_PS = 10_000; // 100 MHz

function write32Words(bytes, words, offset = 0) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < words.length; i++) {
    dv.setUint32(offset + i * 4, words[i] >>> 0, true);
  }
}

function measureBestOf(fn, runs = 3) {
  let result;
  let bestMs = Infinity;
  for (let r = 0; r < runs; r++) {
    const t0 = performance.now();
    result = fn();
    const dt = performance.now() - t0;
    if (dt < bestMs) bestMs = dt;
  }
  return { bestMs, result };
}

// ---------------------------------------------------------------------------
// W1: 32-bit unsigned ALU + NZCV flags loop (500k iterations, 1.5M insns)
// ---------------------------------------------------------------------------
function runW1Legacy(iters) {
  const b = createDeviceBuilder({ name: 'W1Legacy' });
  b.memory({ name: 'code', length: 16 });
  b.state({ name: 'pc', type: types.number, initial: 0 });
  b.state({ name: 'r0', type: types.number, initial: 0x1234_5678 });
  b.state({ name: 'r1', type: types.number, initial: iters });
  b.state({ name: 'n', type: types.bool, initial: false });
  b.state({ name: 'z', type: types.bool, initial: false });
  const model = b.finish();

  let dbg;
  const lib = createDeviceLibrary([
    {
      id: 'mcu',
      model,
      create(ctx) {
        dbg = ctx.debug;
        ctx.attachJit({
          entry: 'cpu',
          code: 'code',
          pc: 'pc',
          translate({ pc }, builder) {
            if (pc === 0) {
              builder.instruction({ pc: 0, nextPc: 4 }, (body) => {
                const r0 = body.readState('r0', types.number);
                const mul = body.bitAnd(body.multiply(r0, 1664525), 0xffff_ffff);
                const sh = body.shiftRightUnsigned(r0, 13);
                const next = body.bitAnd(body.add(body.bitXor(mul, sh), 0x9e37_79b9), 0xffff_ffff);
                body.writeState('r0', next);
                body.writeState('z', body.equal(types.number, next, 0));
                body.writeState(
                  'n',
                  body.notEqual(types.number, body.bitAnd(next, 0x8000_0000), 0),
                );
                body.elapse(CYCLE_PS);
              });
              builder.instruction({ pc: 4, nextPc: 8 }, (body) => {
                const n = body.subtract(body.readState('r1', types.number), 1);
                body.writeState('r1', n);
                body.elapse(CYCLE_PS);
              });
              builder.instruction({ pc: 8, nextPc: 12 }, (body) => {
                body.if(
                  body.notEqual(types.number, body.readState('r1', types.number), 0),
                  (t) => {
                    t.redirect(0, CYCLE_PS);
                  },
                  (f) => {
                    f.elapse(CYCLE_PS);
                    f.stop();
                  },
                );
              });
            }
            return builder.finish();
          },
        });
        return { sync() {}, dispose() {} };
      },
    },
  ]);

  const board = createBoard(
    lib,
    { instances: [{ id: 'u1', type: 'mcu' }], nets: [] },
    { execution: 'throughput', batchExecution: true, wasmShards: true },
  );
  board.runUntil((iters * 3 + 10) * CYCLE_PS);
  const out = dbg.readState('r0') >>> 0;
  const nFlag = dbg.readState('n') ? 1 : 0;
  const zFlag = dbg.readState('z') ? 1 : 0;
  board.dispose();
  return { r0: out, n: nFlag, z: zFlag };
}

function runW1Cpu(iters) {
  const b = createDeviceBuilder({ name: 'W1Cpu' });
  b.memory({ name: 'flash', length: 64 });
  const model = b.finish();
  const code = new Uint8Array(64);
  write32Words(code, [1, 2, 3, 4]);

  let dbg;
  const lib = createDeviceLibrary([
    {
      id: 'mcu',
      model,
      create(ctx) {
        const clk = ctx.createClockDomain({ cyclePs: CYCLE_PS });
        const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
        sys.mapMemory({ base: 0, size: 64, memory: 'flash', writable: false, executable: true });
        ctx.loadBytes('flash', code, 0);
        ctx.attachCpu({
          id: 'cpu0',
          isaId: 'w1',
          clock: clk,
          codeSpace: sys,
          registers: [
            { name: 'pc', type: 'u32', initial: 0, role: 'pc' },
            { name: 'r0', type: 'u32', initial: 0x1234_5678, role: 'gpr' },
            { name: 'r1', type: 'u32', initial: iters, role: 'gpr' },
          ],
          flags: [
            { name: 'N', initial: 0 },
            { name: 'Z', initial: 0 },
          ],
          decodeInstruction(pc, bytes, base, ir) {
            const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
              pc - base,
              true,
            );
            if (op === 1) {
              const r0 = ir.readReg('r0');
              const mul = ir.mulI32(r0, ir.constI32(1664525));
              const sh = ir.shrUI32(r0, ir.constI32(13));
              const next = ir.addI32(ir.xorI32(mul, sh), ir.constI32(0x9e37_79b9 | 0));
              ir.writeReg('r0', next);
              ir.writeFlag('Z', ir.eqzI32(next));
              ir.writeFlag('N', ir.ltSI32(next, ir.constI32(0)));
              ir.fallthrough(pc + 4);
            } else if (op === 2) {
              const n = ir.subI32(ir.readReg('r1'), ir.constI32(1));
              ir.writeReg('r1', n);
              ir.fallthrough(pc + 4);
            } else if (op === 3) {
              ir.condBranch(ir.neI32(ir.readReg('r1'), ir.constI32(0)), 0, pc + 4);
            } else {
              ir.halt(pc);
            }
            return { size: 4, cycles: 1 };
          },
        });
        dbg = ctx.debug.getCpuController('cpu0');
        return { sync() {}, dispose() {} };
      },
    },
  ]);

  const board = createBoard(
    lib,
    { instances: [{ id: 'u1', type: 'mcu' }], nets: [] },
    { execution: 'throughput' },
  );
  board.runUntil((iters * 3 + 10) * CYCLE_PS);
  const regs = dbg.readRegisters();
  const flags = dbg.readFlags();
  board.dispose();
  return { r0: regs.r0 >>> 0, n: flags.N, z: flags.Z };
}

// ---------------------------------------------------------------------------
// W2: f32 FPU FIR / MAC loop (300k iterations)
// ---------------------------------------------------------------------------
function runW2Legacy(iters) {
  const b = createDeviceBuilder({ name: 'W2Legacy' });
  b.memory({ name: 'code', length: 16 });
  b.memory({ name: 'scratch', length: 16 });
  b.state({ name: 'pc', type: types.number, initial: 0 });
  b.state({ name: 'r1', type: types.number, initial: iters });
  const model = b.finish();

  let dbg;
  const lib = createDeviceLibrary([
    {
      id: 'mcu',
      model,
      create(ctx) {
        dbg = ctx.debug;
        ctx.attachJit({
          entry: 'cpu',
          code: 'code',
          pc: 'pc',
          translate({ pc }, builder) {
            if (pc === 0) {
              builder.instruction({ pc: 0, nextPc: 4 }, (body) => {
                const acc = body.loadF32le('scratch', 0);
                const x = body.loadF32le('scratch', 4);
                const mac = body.add(body.multiply(acc, 0.9995), body.multiply(x, 0.5));
                body.storeF32le('scratch', 0, mac);
                body.storeF32le('scratch', 4, body.add(x, 0.001));
                body.elapse(CYCLE_PS);
              });
              builder.instruction({ pc: 4, nextPc: 8 }, (body) => {
                const n = body.subtract(body.readState('r1', types.number), 1);
                body.writeState('r1', n);
                body.if(
                  body.notEqual(types.number, n, 0),
                  (t) => {
                    t.redirect(0, CYCLE_PS);
                  },
                  (f) => {
                    f.elapse(CYCLE_PS);
                    f.stop();
                  },
                );
              });
            }
            return builder.finish();
          },
        });
        return { sync() {}, dispose() {} };
      },
    },
  ]);

  const board = createBoard(
    lib,
    { instances: [{ id: 'u1', type: 'mcu' }], nets: [] },
    { execution: 'throughput', batchExecution: true, wasmShards: true },
  );
  board.runUntil((iters * 2 + 10) * CYCLE_PS);
  const s = dbg.readMemory('scratch', 0, 4);
  const acc = new DataView(s.buffer, s.byteOffset, 4).getFloat32(0, true);
  board.dispose();
  return acc;
}

function runW2Cpu(iters) {
  const b = createDeviceBuilder({ name: 'W2Cpu' });
  b.memory({ name: 'flash', length: 64 });
  const model = b.finish();
  const code = new Uint8Array(64);
  write32Words(code, [1, 2, 3]);

  let dbg;
  const lib = createDeviceLibrary([
    {
      id: 'mcu',
      model,
      create(ctx) {
        const clk = ctx.createClockDomain({ cyclePs: CYCLE_PS });
        const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
        sys.mapMemory({ base: 0, size: 64, memory: 'flash', writable: false, executable: true });
        ctx.loadBytes('flash', code, 0);
        ctx.attachCpu({
          id: 'cpu0',
          isaId: 'w2',
          clock: clk,
          codeSpace: sys,
          registers: [
            { name: 'pc', type: 'u32', initial: 0, role: 'pc' },
            { name: 'r1', type: 'u32', initial: iters, role: 'gpr' },
            { name: 's0', type: 'f32', initial: 0, role: 'fpu' },
            { name: 's1', type: 'f32', initial: 0, role: 'fpu' },
          ],
          decodeInstruction(pc, bytes, base, ir) {
            const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
              pc - base,
              true,
            );
            if (op === 1) {
              const s0 = ir.readReg('s0');
              const s1 = ir.readReg('s1');
              const prod1 = ir.mulF32(s0, ir.constF32(0.9995));
              const prod2 = ir.mulF32(s1, ir.constF32(0.5));
              ir.writeReg('s0', ir.addF32(prod1, prod2));
              ir.writeReg('s1', ir.addF32(s1, ir.constF32(0.001)));
              ir.fallthrough(pc + 4);
            } else if (op === 2) {
              const n = ir.subI32(ir.readReg('r1'), ir.constI32(1));
              ir.writeReg('r1', n);
              ir.condBranch(ir.neI32(n, ir.constI32(0)), 0, pc + 4);
            } else {
              ir.halt(pc);
            }
            return { size: 4, cycles: 1 };
          },
        });
        dbg = ctx.debug.getCpuController('cpu0');
        return { sync() {}, dispose() {} };
      },
    },
  ]);

  const board = createBoard(
    lib,
    { instances: [{ id: 'u1', type: 'mcu' }], nets: [] },
    { execution: 'throughput' },
  );
  board.runUntil((iters * 2 + 10) * CYCLE_PS);
  const acc = dbg.readRegisters().s0;
  board.dispose();
  return acc;
}

// ---------------------------------------------------------------------------
// W3: 32-bit SRAM load/store stride loop (500k iterations)
// ---------------------------------------------------------------------------
function runW3Legacy(iters) {
  const b = createDeviceBuilder({ name: 'W3Legacy' });
  b.memory({ name: 'code', length: 16 });
  b.memory({ name: 'sram', length: 4096 });
  b.state({ name: 'pc', type: types.number, initial: 0 });
  b.state({ name: 'r0', type: types.number, initial: 1 });
  b.state({ name: 'r1', type: types.number, initial: iters });
  b.state({ name: 'ptr', type: types.number, initial: 0 });
  const model = b.finish();

  let dbg;
  const lib = createDeviceLibrary([
    {
      id: 'mcu',
      model,
      create(ctx) {
        dbg = ctx.debug;
        ctx.attachJit({
          entry: 'cpu',
          code: 'code',
          pc: 'pc',
          translate({ pc }, builder) {
            if (pc === 0) {
              builder.instruction({ pc: 0, nextPc: 4 }, (body) => {
                const ptr = body.readState('ptr', types.number);
                const val = body.load32le('sram', ptr);
                const sum = body.bitAnd(
                  body.add(body.readState('r0', types.number), val),
                  0xffff_ffff,
                );
                body.writeState('r0', sum);
                body.store32le('sram', ptr, body.bitAnd(body.add(val, 3), 0xffff_ffff));
                body.writeState('ptr', body.bitAnd(body.add(ptr, 4), 0x3fc));
                body.elapse(CYCLE_PS);
              });
              builder.instruction({ pc: 4, nextPc: 8 }, (body) => {
                const n = body.subtract(body.readState('r1', types.number), 1);
                body.writeState('r1', n);
                body.if(
                  body.notEqual(types.number, n, 0),
                  (t) => {
                    t.redirect(0, CYCLE_PS);
                  },
                  (f) => {
                    f.elapse(CYCLE_PS);
                    f.stop();
                  },
                );
              });
            }
            return builder.finish();
          },
        });
        return { sync() {}, dispose() {} };
      },
    },
  ]);

  const board = createBoard(
    lib,
    { instances: [{ id: 'u1', type: 'mcu' }], nets: [] },
    { execution: 'throughput', batchExecution: true, wasmShards: true },
  );
  board.runUntil((iters * 2 + 10) * CYCLE_PS);
  const r0 = dbg.readState('r0') >>> 0;
  const w0 = new DataView(dbg.readMemory('sram', 0, 4).buffer).getUint32(0, true);
  board.dispose();
  return { r0, w0 };
}

function runW3Cpu(iters) {
  const b = createDeviceBuilder({ name: 'W3Cpu' });
  b.memory({ name: 'flash', length: 64 });
  b.memory({ name: 'sram', length: 4096 });
  const model = b.finish();
  const code = new Uint8Array(64);
  write32Words(code, [1, 2, 3]);

  let dbg;
  const lib = createDeviceLibrary([
    {
      id: 'mcu',
      model,
      create(ctx) {
        const clk = ctx.createClockDomain({ cyclePs: CYCLE_PS });
        const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
        sys.mapMemory({ base: 0, size: 64, memory: 'flash', writable: false, executable: true });
        sys.mapMemory({
          base: 0x2000_0000,
          size: 4096,
          memory: 'sram',
          writable: true,
          executable: false,
        });
        ctx.loadBytes('flash', code, 0);
        ctx.attachCpu({
          id: 'cpu0',
          isaId: 'w3',
          clock: clk,
          codeSpace: sys,
          registers: [
            { name: 'pc', type: 'u32', initial: 0, role: 'pc' },
            { name: 'r0', type: 'u32', initial: 1, role: 'gpr' },
            { name: 'r1', type: 'u32', initial: iters, role: 'gpr' },
            { name: 'ptr', type: 'u32', initial: 0x2000_0000, role: 'gpr' },
          ],
          decodeInstruction(pc, bytes, base, ir) {
            const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
              pc - base,
              true,
            );
            if (op === 1) {
              const ptr = ir.readReg('ptr');
              const val = ir.load('sys', 4, ptr);
              ir.writeReg('r0', ir.addI32(ir.readReg('r0'), val));
              ir.store('sys', 4, ptr, ir.addI32(val, ir.constI32(3)));
              const off = ir.andI32(ir.addI32(ptr, ir.constI32(4)), ir.constI32(0x3fc));
              ir.writeReg('ptr', ir.orI32(ir.constI32(0x2000_0000), off));
              ir.fallthrough(pc + 4);
            } else if (op === 2) {
              const n = ir.subI32(ir.readReg('r1'), ir.constI32(1));
              ir.writeReg('r1', n);
              ir.condBranch(ir.neI32(n, ir.constI32(0)), 0, pc + 4);
            } else {
              ir.halt(pc);
            }
            return { size: 4, cycles: 1 };
          },
        });
        dbg = ctx.debug.getCpuController('cpu0');
        return { sync() {}, dispose() {} };
      },
    },
  ]);

  const board = createBoard(
    lib,
    { instances: [{ id: 'u1', type: 'mcu' }], nets: [] },
    { execution: 'throughput' },
  );
  board.runUntil((iters * 2 + 10) * CYCLE_PS);
  const r0 = dbg.readRegisters().r0 >>> 0;
  const w0 = new DataView(dbg.readAddressSpace('sys', 0x2000_0000, 4).buffer).getUint32(0, true);
  board.dispose();
  return { r0, w0 };
}

// ---------------------------------------------------------------------------
// W4: 60-dead + 1-live GPIO bit-bang + .bss fill + countdown delay fold
// ---------------------------------------------------------------------------
function makeFollower() {
  const b = createDeviceBuilder({ name: 'LedWatcher' });
  b.pin({ name: 'SIG', low: 0.8, high: 2.0 });
  b.state({ name: 'edges', type: types.number, initial: 0 });
  b.reaction(
    {
      name: 'onRise',
      sourcePath: ['SIG', 'sample', 'level'],
      sourceType: types.logic,
      previous: 'p',
      current: 'c',
      captures: [],
    },
    {},
    (rb, { previous, current }) => {
      rb.if(
        rb.and(rb.equal(types.logic, previous, types.logic.members.low), (x) =>
          x.equal(types.logic, current, types.logic.members.high),
        ),
        (t) => t.writeState('edges', t.add(t.readState('edges', types.number), 1)),
      );
    },
  );
  return b.finish();
}

function runW4Legacy(pulses) {
  const mcuB = createDeviceBuilder({ name: 'W4Legacy' });
  mcuB.memory({ name: 'code', length: 32 });
  mcuB.memory({ name: 'sram', length: 4096 });
  mcuB.pin({ name: 'VDD' });
  mcuB.pin({ name: 'VSS' });
  mcuB.pin({ name: 'LIVE', low: 0.8, high: 2.0 });
  for (let i = 0; i < 60; i++) mcuB.pin({ name: `D${i}`, low: 0.8, high: 2.0 });
  mcuB.state({ name: 'pc', type: types.number, initial: 0 });
  mcuB.state({ name: 'outer', type: types.number, initial: pulses });
  mcuB.state({ name: 'cnt', type: types.number, initial: 0 });
  mcuB.state({ name: 'ptr', type: types.number, initial: 0 });
  const mcuModel = mcuB.finish();
  const followerModel = makeFollower();

  const lib = createDeviceLibrary([
    {
      id: 'mcu',
      model: mcuModel,
      create(ctx) {
        ctx.attachJit({
          entry: 'cpu',
          code: 'code',
          pc: 'pc',
          translate({ pc }, builder) {
            if (pc === 0) {
              // 0: init bss loop & drive live low + dead pins
              builder.instruction({ pc: 0, nextPc: 4 }, (body) => {
                body.writeIntent(
                  'LIVE',
                  body.combineIntents(
                    body.resistor(body.pin('VSS'), body.constant(types.number, 25)),
                  ),
                );
                for (let d = 0; d < 10; d++) {
                  body.writeIntent(
                    `D${d}`,
                    body.combineIntents(
                      body.resistor(body.pin('VDD'), body.constant(types.number, 25)),
                    ),
                  );
                }
                body.writeState('ptr', 0);
                body.writeState('cnt', 256);
                body.elapse(CYCLE_PS);
              });
              // 4: bss fill
              builder.instruction({ pc: 4, nextPc: 8 }, (body) => {
                const p = body.readState('ptr', types.number);
                body.store32le('sram', p, 0);
                body.writeState('ptr', body.add(p, 4));
                const n = body.subtract(body.readState('cnt', types.number), 1);
                body.writeState('cnt', n);
                body.if(
                  body.notEqual(types.number, n, 0),
                  (t) => t.redirect(4, CYCLE_PS),
                  (f) => f.elapse(CYCLE_PS),
                );
              });
              // 8: drive live high + setup delay
              builder.instruction({ pc: 8, nextPc: 12 }, (body) => {
                body.writeIntent(
                  'LIVE',
                  body.combineIntents(
                    body.resistor(body.pin('VDD'), body.constant(types.number, 25)),
                  ),
                );
                body.writeState('cnt', 2000);
                body.elapse(CYCLE_PS);
              });
              // 12: delay loop -> dec outer -> loop 0 or stop
              builder.instruction({ pc: 12, nextPc: 16 }, (body) => {
                const n = body.subtract(body.readState('cnt', types.number), 1);
                body.writeState('cnt', n);
                body.if(
                  body.notEqual(types.number, n, 0),
                  (t) => t.redirect(12, CYCLE_PS),
                  (f) => {
                    const o = f.subtract(f.readState('outer', types.number), 1);
                    f.writeState('outer', o);
                    f.if(
                      f.notEqual(types.number, o, 0),
                      (t2) => t2.redirect(0, CYCLE_PS),
                      (f2) => {
                        f2.elapse(CYCLE_PS);
                        f2.stop();
                      },
                    );
                  },
                );
              });
            }
            return builder.finish();
          },
        });
        return { sync() {}, dispose() {} };
      },
    },
    {
      id: 'f',
      model: followerModel,
      create() {
        return { sync() {}, dispose() {} };
      },
    },
  ]);

  const board = createBoard(
    lib,
    {
      instances: [
        { id: 'u1', type: 'mcu' },
        { id: 'f1', type: 'f' },
      ],
      nets: [
        { id: 'VCC', pins: [{ instance: 'u1', pin: 'VDD' }], voltage: 3.3 },
        { id: 'GND', pins: [{ instance: 'u1', pin: 'VSS' }], voltage: 0 },
        {
          id: 'SIG',
          pins: [
            { instance: 'u1', pin: 'LIVE' },
            { instance: 'f1', pin: 'SIG' },
          ],
        },
      ],
    },
    { execution: 'throughput', batchExecution: true, wasmShards: true, boardFusion: true },
  );
  board.runUntil(pulses * 2300 * CYCLE_PS);
  const fInst = board.instances.find((i) => i.id === 'f1');
  const edges = fInst.read('state', 'edges');
  board.dispose();
  return edges;
}

function runW4Cpu(pulses) {
  const mcuB = createDeviceBuilder({ name: 'W4Cpu' });
  mcuB.memory({ name: 'flash', length: 64 });
  mcuB.memory({ name: 'sram', length: 4096 });
  mcuB.pin({ name: 'VDD' });
  mcuB.pin({ name: 'VSS' });
  mcuB.pin({ name: 'LIVE', low: 0.8, high: 2.0 });
  for (let i = 0; i < 60; i++) mcuB.pin({ name: `D${i}`, low: 0.8, high: 2.0 });
  const mcuModel = mcuB.finish();
  const followerModel = makeFollower();

  const code = new Uint8Array(64);
  write32Words(code, [1, 2, 3, 4, 5, 6]);

  const lib = createDeviceLibrary([
    {
      id: 'mcu',
      model: mcuModel,
      create(ctx) {
        const clk = ctx.createClockDomain({ cyclePs: CYCLE_PS });
        const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
        sys.mapMemory({ base: 0, size: 64, memory: 'flash', writable: false, executable: true });
        sys.mapMemory({
          base: 0x2000_0000,
          size: 4096,
          memory: 'sram',
          writable: true,
          executable: false,
        });
        ctx.loadBytes('flash', code, 0);
        ctx.attachCpu({
          id: 'cpu0',
          isaId: 'w4',
          clock: clk,
          codeSpace: sys,
          powerPins: { high: 'VDD', low: 'VSS' },
          registers: [
            { name: 'pc', type: 'u32', initial: 0, role: 'pc' },
            { name: 'outer', type: 'u32', initial: pulses, role: 'gpr' },
            { name: 'cnt', type: 'u32', initial: 0, role: 'gpr' },
            { name: 'ptr', type: 'u32', initial: 0, role: 'gpr' },
          ],
          decodeInstruction(pc, bytes, base, ir) {
            const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
              pc - base,
              true,
            );
            if (op === 1) {
              ir.writePinDrive('LIVE', ir.constI32(0), 25);
              for (let d = 0; d < 10; d++) ir.writePinDrive(`D${d}`, ir.constI32(1), 25);
              ir.writeReg('ptr', ir.constI32(0x2000_0000));
              ir.writeReg('cnt', ir.constI32(256));
              ir.fallthrough(pc + 4);
            } else if (op === 2) {
              // Canonical linear MEMFILL loop
              const p = ir.readReg('ptr');
              ir.store('sys', 4, p, ir.constI32(0));
              ir.writeReg('ptr', ir.addI32(p, ir.constI32(4)));
              const n = ir.subI32(ir.readReg('cnt'), ir.constI32(1));
              ir.writeReg('cnt', n);
              ir.condBranch(ir.neI32(n, ir.constI32(0)), pc, pc + 4);
            } else if (op === 3) {
              ir.writePinDrive('LIVE', ir.constI32(1), 25);
              ir.writeReg('cnt', ir.constI32(2000));
              ir.fallthrough(pc + 4);
            } else if (op === 4) {
              // Canonical AFFINE countdown delay loop
              const n = ir.subI32(ir.readReg('cnt'), ir.constI32(1));
              ir.writeReg('cnt', n);
              ir.condBranch(ir.neI32(n, ir.constI32(0)), pc, pc + 4);
            } else if (op === 5) {
              const o = ir.subI32(ir.readReg('outer'), ir.constI32(1));
              ir.writeReg('outer', o);
              ir.condBranch(ir.neI32(o, ir.constI32(0)), 0, pc + 4);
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
      id: 'f',
      model: followerModel,
      create() {
        return { sync() {}, dispose() {} };
      },
    },
  ]);

  const board = createBoard(
    lib,
    {
      instances: [
        { id: 'u1', type: 'mcu' },
        { id: 'f1', type: 'f' },
      ],
      nets: [
        { id: 'VCC', pins: [{ instance: 'u1', pin: 'VDD' }], voltage: 3.3 },
        { id: 'GND', pins: [{ instance: 'u1', pin: 'VSS' }], voltage: 0 },
        {
          id: 'SIG',
          pins: [
            { instance: 'u1', pin: 'LIVE' },
            { instance: 'f1', pin: 'SIG' },
          ],
        },
      ],
    },
    { execution: 'throughput', boardFusion: true },
  );
  board.runUntil(pulses * 2300 * CYCLE_PS);
  const fInst = board.instances.find((i) => i.id === 'f1');
  const edges = fInst.read('state', 'edges');
  board.dispose();
  return edges;
}

// ---------------------------------------------------------------------------
// W5: 3-core shared-SRAM SoC concurrent execution + cold-start & warm-reset
// ---------------------------------------------------------------------------
function runW5Legacy(itersPerCore) {
  const b = createDeviceBuilder({ name: 'W5Legacy' });
  b.memory({ name: 'code', length: 32 });
  b.memory({ name: 'shared', length: 4096 });
  b.state({ name: 'pc', type: types.number, initial: 0 });
  b.state({ name: 'c0', type: types.number, initial: itersPerCore });
  b.state({ name: 'c1', type: types.number, initial: itersPerCore });
  b.state({ name: 'c2', type: types.number, initial: itersPerCore });
  const model = b.finish();

  let dbg;
  const lib = createDeviceLibrary([
    {
      id: 'soc',
      model,
      create(ctx) {
        dbg = ctx.debug;
        ctx.attachJit({
          entry: 'cpu',
          code: 'code',
          pc: 'pc',
          translate({ pc }, builder) {
            if (pc === 0) {
              // Multiplexed 3-core round step
              builder.instruction({ pc: 0, nextPc: 4 }, (body) => {
                const n0 = body.readState('c0', types.number);
                body.if(body.greaterThan(n0, 0), (t) => {
                  t.store32le(
                    'shared',
                    0,
                    t.bitAnd(t.add(t.load32le('shared', 0), 1), 0xffff_ffff),
                  );
                  t.writeState('c0', t.subtract(n0, 1));
                });
                const n1 = body.readState('c1', types.number);
                body.if(body.greaterThan(n1, 0), (t) => {
                  t.store32le(
                    'shared',
                    16,
                    t.bitAnd(t.add(t.load32le('shared', 16), 1), 0xffff_ffff),
                  );
                  t.writeState('c1', t.subtract(n1, 1));
                });
                const n2 = body.readState('c2', types.number);
                body.if(body.greaterThan(n2, 0), (t) => {
                  t.store32le(
                    'shared',
                    32,
                    t.bitAnd(t.add(t.load32le('shared', 32), 1), 0xffff_ffff),
                  );
                  t.writeState('c2', t.subtract(n2, 1));
                });
                body.if(
                  body.or(body.greaterThan(body.readState('c0', types.number), 0), (r) =>
                    r.greaterThan(r.readState('c1', types.number), 0),
                  ),
                  (t) => t.redirect(0, CYCLE_PS),
                  (f) => {
                    f.elapse(CYCLE_PS);
                    f.stop();
                  },
                );
              });
            }
            return builder.finish();
          },
        });
        return { sync() {}, dispose() {} };
      },
    },
  ]);

  const board = createBoard(
    lib,
    { instances: [{ id: 'soc0', type: 'soc' }], nets: [] },
    { execution: 'throughput', batchExecution: true, wasmShards: true },
  );
  board.runUntil((itersPerCore + 10) * CYCLE_PS);
  const s = dbg.readMemory('shared', 0, 36);
  const dv = new DataView(s.buffer, s.byteOffset, 36);
  const sums = [dv.getUint32(0, true), dv.getUint32(16, true), dv.getUint32(32, true)];
  board.dispose();
  return sums;
}

function buildW5CpuLib(itersPerCore) {
  const b = createDeviceBuilder({ name: 'W5Cpu' });
  b.memory({ name: 'flash', length: 64 });
  b.memory({ name: 'shared', length: 4096 });
  const model = b.finish();
  const code = new Uint8Array(64);
  write32Words(code, [1, 2]);

  return createDeviceLibrary([
    {
      id: 'soc',
      model,
      create(ctx) {
        const clk = ctx.createClockDomain({ cyclePs: CYCLE_PS });
        for (let coreIdx = 0; coreIdx < 3; coreIdx++) {
          const sp = ctx.createAddressSpace({ name: `sys${coreIdx}`, addressBits: 32 });
          sp.mapMemory({ base: 0, size: 64, memory: 'flash', writable: false, executable: true });
          sp.mapMemory({
            base: 0x2000_0000,
            size: 4096,
            memory: 'shared',
            writable: true,
            executable: false,
          });
          if (coreIdx === 0) ctx.loadBytes('flash', code, 0);
          const addr = 0x2000_0000 + coreIdx * 16;
          ctx.attachCpu({
            id: `core${coreIdx}`,
            isaId: 'w5',
            clock: clk,
            codeSpace: sp,
            registers: [
              { name: 'pc', type: 'u32', initial: 0, role: 'pc' },
              { name: 'cnt', type: 'u32', initial: itersPerCore, role: 'gpr' },
            ],
            decodeInstruction(pc, bytes, base, ir) {
              const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
                pc - base,
                true,
              );
              if (op === 1) {
                const v = ir.load('code', 4, ir.constI32(addr));
                ir.store('code', 4, ir.constI32(addr), ir.addI32(v, ir.constI32(1)));
                const n = ir.subI32(ir.readReg('cnt'), ir.constI32(1));
                ir.writeReg('cnt', n);
                ir.condBranch(ir.neI32(n, ir.constI32(0)), 0, pc + 4);
              } else {
                ir.halt(pc);
              }
              return { size: 4, cycles: 1 };
            },
          });
        }
        return { sync() {}, dispose() {} };
      },
    },
  ]);
}

function runW5Cpu(itersPerCore) {
  const lib = buildW5CpuLib(itersPerCore);
  const board = createBoard(
    lib,
    { instances: [{ id: 'soc0', type: 'soc' }], nets: [] },
    { execution: 'throughput' },
  );
  board.runUntil((itersPerCore + 10) * CYCLE_PS);
  const inst = board.instances[0];
  const s = inst.memories.get('shared');
  const dv = new DataView(s.buffer, s.byteOffset, 36);
  const sums = [dv.getUint32(0, true), dv.getUint32(16, true), dv.getUint32(32, true)];
  board.dispose();
  return sums;
}

function measureW5StartupAndReset(itersPerCore) {
  const lib = buildW5CpuLib(itersPerCore);
  // Warm module cache once first on a separate board to measure warm create/reset vs cold create
  const coldStart0 = performance.now();
  const coldBoard = createBoard(
    lib,
    { instances: [{ id: 'soc0', type: 'soc' }], nets: [] },
    { execution: 'throughput' },
  );
  coldBoard.runUntil(100 * CYCLE_PS);
  const coldMs = performance.now() - coldStart0;

  let warmResetMs = Infinity;
  for (let i = 0; i < 5; i++) {
    const r0 = performance.now();
    coldBoard.resetInstance('soc0');
    coldBoard.runUntil(coldBoard.time + 100 * CYCLE_PS);
    const dt = performance.now() - r0;
    if (dt < warmResetMs) warmResetMs = dt;
  }
  coldBoard.dispose();
  return { coldMs, warmResetMs };
}

// ---------------------------------------------------------------------------
// Execute A/B Suite
// ---------------------------------------------------------------------------
const cases = [
  {
    name: 'W1 32-bit unsigned ALU + NZCV (500k iters)',
    legacy: () => runW1Legacy(500_000),
    cpu: () => runW1Cpu(500_000),
    verify(a, b) {
      assert.deepStrictEqual(a, b);
    },
  },
  {
    name: 'W2 f32 FPU FIR/MAC (300k iters)',
    legacy: () => runW2Legacy(300_000),
    cpu: () => runW2Cpu(300_000),
    verify(a, b) {
      const rel = Math.abs(a - b) / Math.max(1, Math.abs(b));
      assert.ok(rel <= 1e-4, `FPU mismatch: ${a} vs ${b} (rel=${rel})`);
    },
  },
  {
    name: 'W3 32-bit SRAM load/store stride (500k iters)',
    legacy: () => runW3Legacy(500_000),
    cpu: () => runW3Cpu(500_000),
    verify(a, b) {
      assert.deepStrictEqual(a, b);
    },
  },
  {
    name: 'W4 60-dead+1-live GPIO + .bss fill + countdown (200 pulses)',
    legacy: () => runW4Legacy(200),
    cpu: () => runW4Cpu(200),
    verify(a, b) {
      assert.strictEqual(a, 200);
      assert.strictEqual(b, 200);
    },
  },
  {
    name: 'W5 3-core shared-SRAM SoC (200k iters/core)',
    legacy: () => runW5Legacy(200_000),
    cpu: () => runW5Cpu(200_000),
    verify(a, b) {
      assert.deepStrictEqual(a, b);
    },
  },
];

const rows = [];
let logSpeedupSum = 0;

for (const c of cases) {
  const leg = measureBestOf(c.legacy, 3);
  const cpu = measureBestOf(c.cpu, 3);
  c.verify(leg.result, cpu.result);
  const speedup = leg.bestMs / cpu.bestMs;
  logSpeedupSum += Math.log(speedup);
  rows.push({
    workload: c.name,
    attachJitMs: Number(leg.bestMs.toFixed(2)),
    attachCpuMs: Number(cpu.bestMs.toFixed(2)),
    speedup: `${speedup.toFixed(2)}x`,
  });
}

const geoMeanSpeedup = Math.exp(logSpeedupSum / rows.length);
const { coldMs, warmResetMs } = measureW5StartupAndReset(10_000);

console.table(rows);
console.log(`Geometric mean speedup: ${geoMeanSpeedup.toFixed(2)}x`);
console.log(
  `3-core cold start: ${coldMs.toFixed(2)} ms | warm resetInstance: ${warmResetMs.toFixed(2)} ms`,
);

assert.ok(
  geoMeanSpeedup >= 3,
  `Expected >= 3x geometric-mean speedup, got ${geoMeanSpeedup.toFixed(2)}x`,
);
assert.ok(coldMs < 50, `Cold start too slow: ${coldMs.toFixed(2)} ms`);
assert.ok(warmResetMs < 5, `Warm reset too slow: ${warmResetMs.toFixed(2)} ms`);
