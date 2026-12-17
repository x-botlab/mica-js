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
// W6: 20-function call/return + indirect jump table dispatch (100k calls)
// ---------------------------------------------------------------------------
function runW6Legacy(iters) {
  const b = createDeviceBuilder({ name: 'W6Legacy' });
  b.memory({ name: 'code', length: 512 });
  b.state({ name: 'pc', type: types.number, initial: 0 });
  b.state({ name: 'lr', type: types.number, initial: 0 });
  b.state({ name: 'r0', type: types.number, initial: 0x1234_5678 });
  b.state({ name: 'r1', type: types.number, initial: iters });
  b.state({ name: 'idx', type: types.number, initial: 0 });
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
                const idx = body.readState('idx', types.number);
                const nextIdx = body.add(idx, 1);
                body.if(
                  body.equal(types.number, nextIdx, 20),
                  (t) => t.writeState('idx', 0),
                  (f) => f.writeState('idx', nextIdx),
                );
                body.writeState('lr', 4);
                const target = body.add(0x100, body.shiftLeft(idx, 2));
                body.redirect(target, CYCLE_PS);
              });
            } else if (pc === 4) {
              builder.instruction({ pc: 4, nextPc: 8 }, (body) => {
                const n = body.subtract(body.readState('r1', types.number), 1);
                body.writeState('r1', n);
                body.if(
                  body.notEqual(types.number, n, 0),
                  (t) => t.redirect(0, CYCLE_PS),
                  (f) => {
                    f.elapse(CYCLE_PS);
                    f.stop();
                  },
                );
              });
            } else if (pc >= 0x100 && pc < 0x100 + 20 * 4 && (pc & 3) === 0) {
              const fnIdx = (pc - 0x100) >>> 2;
              builder.instruction({ pc, nextPc: pc + 4 }, (body) => {
                const r0 = body.readState('r0', types.number);
                const mul = body.bitAnd(body.multiply(r0, fnIdx + 3), 0xffff_ffff);
                const sh = body.shiftRightUnsigned(r0, 5);
                const next = body.bitAnd(
                  body.add(body.bitXor(mul, sh), fnIdx * 17 + 5),
                  0xffff_ffff,
                );
                body.writeState('r0', next);
                body.redirect(body.readState('lr', types.number), CYCLE_PS);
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
  const r0 = dbg.readState('r0') >>> 0;
  board.dispose();
  return r0;
}

function runW6Cpu(iters) {
  const b = createDeviceBuilder({ name: 'W6Cpu' });
  b.memory({ name: 'flash', length: 512 });
  const model = b.finish();
  const code = new Uint8Array(512);
  write32Words(code, [1, 2, 3], 0);
  const fnOps = [];
  for (let i = 0; i < 20; i++) fnOps.push(100 + i);
  write32Words(code, fnOps, 0x100);

  let dbg;
  const lib = createDeviceLibrary([
    {
      id: 'mcu',
      model,
      create(ctx) {
        const clk = ctx.createClockDomain({ cyclePs: CYCLE_PS });
        const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
        sys.mapMemory({ base: 0, size: 512, memory: 'flash', writable: false, executable: true });
        ctx.loadBytes('flash', code, 0);
        ctx.attachCpu({
          id: 'cpu0',
          isaId: 'w6',
          clock: clk,
          codeSpace: sys,
          registers: [
            { name: 'pc', type: 'u32', initial: 0, role: 'pc' },
            { name: 'lr', type: 'u32', initial: 0, role: 'gpr' },
            { name: 'r0', type: 'u32', initial: 0x1234_5678, role: 'gpr' },
            { name: 'r1', type: 'u32', initial: iters, role: 'gpr' },
            { name: 'idx', type: 'u32', initial: 0, role: 'gpr' },
          ],
          decodeInstruction(pc, bytes, base, ir) {
            const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
              pc - base,
              true,
            );
            if (op === 1) {
              const idx = ir.readReg('idx');
              const nextIdx = ir.addI32(idx, ir.constI32(1));
              ir.if(
                ir.eqI32(nextIdx, ir.constI32(20)),
                () => ir.writeReg('idx', ir.constI32(0)),
                () => ir.writeReg('idx', nextIdx),
              );
              ir.writeReg('lr', ir.constI32(4));
              ir.jump(ir.addI32(ir.constI32(0x100), ir.shlI32(idx, ir.constI32(2))));
            } else if (op === 2) {
              const n = ir.subI32(ir.readReg('r1'), ir.constI32(1));
              ir.writeReg('r1', n);
              ir.condBranch(ir.neI32(n, ir.constI32(0)), 0, pc + 4);
            } else if (op >= 100 && op < 120) {
              const fnIdx = op - 100;
              const r0 = ir.readReg('r0');
              const mul = ir.mulI32(r0, ir.constI32(fnIdx + 3));
              const sh = ir.shrUI32(r0, ir.constI32(5));
              const next = ir.addI32(ir.xorI32(mul, sh), ir.constI32(fnIdx * 17 + 5));
              ir.writeReg('r0', next);
              ir.jump(ir.readReg('lr'));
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
  const r0 = dbg.readRegisters().r0 >>> 0;
  board.dispose();
  return r0;
}

// ---------------------------------------------------------------------------
// W7: 32-bit static SRAM + 16-register MMIO-IC loop (100k iterations)
// ---------------------------------------------------------------------------
function runW7Legacy(iters) {
  const b = createDeviceBuilder({ name: 'W7Legacy' });
  b.memory({ name: 'code', length: 128 });
  b.memory({ name: 'sram', length: 4096 });
  b.state({ name: 'pc', type: types.number, initial: 0 });
  b.state({ name: 'r0', type: types.number, initial: 1 });
  b.state({ name: 'r1', type: types.number, initial: iters });
  for (let i = 0; i < 16; i++) b.state({ name: `m${i}`, type: types.number, initial: i + 1 });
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
              for (let k = 0; k < 16; k++) {
                builder.instruction({ pc: k * 4, nextPc: (k + 1) * 4 }, (body) => {
                  const mv = body.readState(`m${k}`, types.number);
                  const r0 = body.readState('r0', types.number);
                  const nv = body.bitAnd(body.add(mv, body.bitAnd(r0, 0xff)), 0xffff_ffff);
                  body.writeState(`m${k}`, nv);
                  body.writeState(
                    'r0',
                    body.bitAnd(body.add(body.bitXor(r0, nv), k + 1), 0xffff_ffff),
                  );
                  body.elapse(CYCLE_PS);
                });
              }
              builder.instruction({ pc: 64, nextPc: 68 }, (body) => {
                const sv = body.load32le('sram', 0x100);
                const r0 = body.readState('r0', types.number);
                const next = body.bitAnd(body.add(sv, r0), 0xffff_ffff);
                body.store32le('sram', 0x100, next);
                body.writeState('r0', next);
                const n = body.subtract(body.readState('r1', types.number), 1);
                body.writeState('r1', n);
                body.if(
                  body.notEqual(types.number, n, 0),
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
    { instances: [{ id: 'u1', type: 'mcu' }], nets: [] },
    { execution: 'throughput', batchExecution: true, wasmShards: true },
  );
  board.runUntil((iters * 17 + 10) * CYCLE_PS);
  const r0 = dbg.readState('r0') >>> 0;
  const s = new DataView(dbg.readMemory('sram', 0x100, 4).buffer).getUint32(0, true);
  board.dispose();
  return { r0, s };
}

function runW7Cpu(iters) {
  const b = createDeviceBuilder({ name: 'W7Cpu' });
  b.memory({ name: 'flash', length: 256 });
  b.memory({ name: 'sram', length: 4096 });
  const model = b.finish();
  const code = new Uint8Array(256);
  const words = [];
  for (let i = 0; i < 16; i++) words.push(i + 1);
  words.push(17, 18);
  write32Words(code, words);

  let dbg;
  let cpuHandle;
  const lib = createDeviceLibrary([
    {
      id: 'mcu',
      model,
      create(ctx) {
        const clk = ctx.createClockDomain({ cyclePs: CYCLE_PS });
        const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
        sys.mapMemory({ base: 0, size: 256, memory: 'flash', writable: false, executable: true });
        sys.mapMemory({
          base: 0x2000_0000,
          size: 4096,
          memory: 'sram',
          writable: true,
          executable: false,
        });
        sys.mapMmio({
          base: 0x4000_0000,
          size: 0x100,
          read(addr) {
            const idx = (addr - 0x4000_0000) >>> 2;
            return cpuHandle.readReg(`m${idx}`) >>> 0;
          },
          write(addr, _w, val) {
            const idx = (addr - 0x4000_0000) >>> 2;
            cpuHandle.writeReg(`m${idx}`, val >>> 0);
          },
          emitReadStatic(ir, addr) {
            const idx = (addr - 0x4000_0000) >>> 2;
            return ir.readReg(`m${idx}`);
          },
          emitWriteStatic(ir, addr, _w, val) {
            const idx = (addr - 0x4000_0000) >>> 2;
            if (idx < 0 || idx >= 16) return false;
            ir.writeReg(`m${idx}`, val);
            return true;
          },
        });
        ctx.loadBytes('flash', code, 0);

        const regs = [
          { name: 'pc', type: 'u32', initial: 0, role: 'pc' },
          { name: 'r0', type: 'u32', initial: 1, role: 'gpr' },
          { name: 'r1', type: 'u32', initial: iters, role: 'gpr' },
        ];
        for (let i = 0; i < 16; i++)
          regs.push({ name: `m${i}`, type: 'u32', initial: i + 1, role: 'gpr' });

        const reg = ctx.attachCpu({
          id: 'cpu0',
          isaId: 'w7',
          clock: clk,
          codeSpace: sys,
          registers: regs,
          decodeInstruction(pc, bytes, base, ir) {
            const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
              pc - base,
              true,
            );
            if (op >= 1 && op <= 16) {
              const k = op - 1;
              const mmioAddr = ir.constI32(0x4000_0000 + k * 4);
              const mv = ir.load('sys', 4, mmioAddr, false);
              const r0 = ir.readReg('r0');
              const nv = ir.addI32(mv, ir.andI32(r0, ir.constI32(0xff)));
              ir.store('sys', 4, mmioAddr, nv);
              ir.writeReg('r0', ir.addI32(ir.xorI32(r0, nv), ir.constI32(k + 1)));
              ir.fallthrough(pc + 4);
            } else if (op === 17) {
              const sramAddr = ir.constI32(0x2000_0100);
              const sv = ir.load('sys', 4, sramAddr, false);
              const next = ir.addI32(sv, ir.readReg('r0'));
              ir.store('sys', 4, sramAddr, next);
              ir.writeReg('r0', next);
              const n = ir.subI32(ir.readReg('r1'), ir.constI32(1));
              ir.writeReg('r1', n);
              ir.condBranch(ir.neI32(n, ir.constI32(0)), 0, pc + 4);
            } else {
              ir.halt(pc);
            }
            return { size: 4, cycles: 1 };
          },
        });
        cpuHandle = reg.handle;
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
  board.runUntil((iters * 17 + 10) * CYCLE_PS);
  const r0 = dbg.readRegisters().r0 >>> 0;
  const s = new DataView(dbg.readAddressSpace('sys', 0x2000_0100, 4).buffer).getUint32(0, true);
  board.dispose();
  return { r0, s };
}

// ---------------------------------------------------------------------------
// W8: 8-bit Harvard 8051 nested DJNZ + IRAM + bank switch + pin toggle
// ---------------------------------------------------------------------------
function runW8Legacy(outerReps) {
  const mcuB = createDeviceBuilder({ name: 'W8Legacy' });
  mcuB.memory({ name: 'code', length: 64 });
  mcuB.memory({ name: 'iram', length: 256 });
  mcuB.pin({ name: 'VDD' });
  mcuB.pin({ name: 'VSS' });
  mcuB.pin({ name: 'P10', low: 0.8, high: 2.0 });
  mcuB.state({ name: 'pc', type: types.number, initial: 0 });
  mcuB.state({ name: 'psw', type: types.number, initial: 0 });
  mcuB.state({ name: 'a', type: types.number, initial: 1 });
  mcuB.state({ name: 'outer', type: types.number, initial: outerReps });
  mcuB.state({ name: 'mid', type: types.number, initial: 0 });
  const mcuModel = mcuB.finish();
  const followerModel = makeFollower();

  let dbg;
  const lib = createDeviceLibrary([
    {
      id: 'mcu',
      model: mcuModel,
      create(ctx) {
        dbg = ctx.debug;
        ctx.attachJit({
          entry: 'cpu',
          code: 'code',
          pc: 'pc',
          translate({ pc }, builder) {
            if (pc === 0) {
              // 0: outer setup + pin toggle LOW + mid=20
              builder.instruction({ pc: 0, nextPc: 2 }, (body) => {
                body.writeIntent(
                  'P10',
                  body.combineIntents(
                    body.resistor(body.pin('VSS'), body.constant(types.number, 25)),
                  ),
                );
                body.writeState('mid', 20);
                body.elapse(CYCLE_PS);
              });
              // 2: bank switch + banked IRAM update + inner DJNZ count=200
              builder.instruction({ pc: 2, nextPc: 4 }, (body) => {
                const psw = body.bitAnd(body.add(body.readState('psw', types.number), 0x08), 0x18);
                body.writeState('psw', psw);
                const bankAddr = body.bitOr(psw, 0x02);
                const cur = body.load8('iram', bankAddr);
                const next = body.bitAnd(
                  body.add(body.add(cur, body.readState('a', types.number)), 1),
                  0xff,
                );
                body.store8('iram', bankAddr, next);
                body.writeState('a', next);
                body.store8('iram', 0x31, 200);
                body.elapse(CYCLE_PS);
              });
              // 4: inner DJNZ iram[0x31]
              builder.instruction({ pc: 4, nextPc: 6 }, (body) => {
                const cnt = body.bitAnd(body.subtract(body.load8('iram', 0x31), 1), 0xff);
                body.store8('iram', 0x31, cnt);
                body.if(
                  body.notEqual(types.number, cnt, 0),
                  (t) => t.redirect(4, CYCLE_PS * 2),
                  (f) => f.elapse(CYCLE_PS * 2),
                );
              });
              // 6: mid DJNZ
              builder.instruction({ pc: 6, nextPc: 8 }, (body) => {
                const m = body.subtract(body.readState('mid', types.number), 1);
                body.writeState('mid', m);
                body.if(
                  body.notEqual(types.number, m, 0),
                  (t) => t.redirect(2, CYCLE_PS),
                  (f) => {
                    f.writeIntent(
                      'P10',
                      f.combineIntents(f.resistor(f.pin('VDD'), f.constant(types.number, 25))),
                    );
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
    { id: 'f', model: followerModel, create: () => ({ sync() {}, dispose() {} }) },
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
            { instance: 'u1', pin: 'P10' },
            { instance: 'f1', pin: 'SIG' },
          ],
        },
      ],
    },
    { execution: 'throughput', batchExecution: true, wasmShards: true, boardFusion: true },
  );
  board.runUntil(outerReps * 9000 * CYCLE_PS);
  const a = dbg.readState('a') & 0xff;
  const iram = dbg.readMemory('iram', 0, 0x20);
  const fInst = board.instances.find((i) => i.id === 'f1');
  const edges = fInst.read('state', 'edges');
  const result = {
    a,
    banks: [iram[0x02], iram[0x0a], iram[0x12], iram[0x1a]],
    edges,
  };
  board.dispose();
  return result;
}

function runW8Cpu(outerReps) {
  const mcuB = createDeviceBuilder({ name: 'W8Cpu' });
  mcuB.memory({ name: 'rom', length: 64 });
  mcuB.memory({ name: 'iram', length: 256 });
  mcuB.pin({ name: 'VDD' });
  mcuB.pin({ name: 'VSS' });
  mcuB.pin({ name: 'P10', low: 0.8, high: 2.0 });
  const mcuModel = mcuB.finish();
  const followerModel = makeFollower();

  const code = new Uint8Array(64);
  const dv = new DataView(code.buffer);
  for (let i = 0; i < 6; i++) dv.setUint16(i * 2, i + 1, true);

  let dbg;
  const lib = createDeviceLibrary([
    {
      id: 'mcu',
      model: mcuModel,
      create(ctx) {
        const clk = ctx.createClockDomain({ cyclePs: CYCLE_PS });
        const rom = ctx.createAddressSpace({ name: 'rom', addressBits: 16 });
        const iram = ctx.createAddressSpace({ name: 'iram', addressBits: 8 });
        rom.mapMemory({ base: 0, size: 64, memory: 'rom', writable: false, executable: true });
        iram.mapMemory({ base: 0, size: 256, memory: 'iram', writable: true, executable: false });
        ctx.loadBytes('rom', code, 0);

        ctx.attachCpu({
          id: 'cpu0',
          isaId: 'w8',
          clock: clk,
          codeSpace: rom,
          dataSpaces: { iram },
          powerPins: { high: 'VDD', low: 'VSS' },
          registers: [
            { name: 'pc', type: 'u16', initial: 0, role: 'pc' },
            { name: 'psw', type: 'u8', initial: 0, role: 'gpr' },
            { name: 'a', type: 'u8', initial: 1, role: 'gpr' },
            { name: 'outer', type: 'u32', initial: outerReps, role: 'gpr' },
            { name: 'mid', type: 'u8', initial: 0, role: 'gpr' },
          ],
          decodeInstruction(pc, bytes, base, ir) {
            const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(
              pc - base,
              true,
            );
            if (op === 1) {
              ir.writePinDrive('P10', ir.constI32(0), 25);
              ir.writeReg('mid', ir.constI32(20));
              ir.fallthrough(pc + 2);
              return { size: 2, cycles: 1 };
            }
            if (op === 2) {
              const psw = ir.andI32(
                ir.addI32(ir.readReg('psw'), ir.constI32(0x08)),
                ir.constI32(0x18),
              );
              ir.writeReg('psw', psw);
              const bankAddr = ir.orI32(psw, ir.constI32(0x02));
              const cur = ir.load('iram', 1, bankAddr, false);
              const next = ir.zext8I32(ir.addI32(ir.addI32(cur, ir.readReg('a')), ir.constI32(1)));
              ir.store('iram', 1, bankAddr, next);
              ir.writeReg('a', next);
              ir.store('iram', 1, ir.constI32(0x31), ir.constI32(200));
              ir.fallthrough(pc + 2);
              return { size: 2, cycles: 1 };
            }
            if (op === 3) {
              // Canonical linear MEM_AFFINE DJNZ on iram[0x31]
              const cnt = ir.zext8I32(
                ir.subI32(ir.load('iram', 1, ir.constI32(0x31), false), ir.constI32(1)),
              );
              ir.store('iram', 1, ir.constI32(0x31), cnt);
              ir.condBranch(ir.neI32(cnt, ir.constI32(0)), pc, pc + 2);
              return { size: 2, cycles: 2 };
            }
            if (op === 4) {
              const m = ir.zext8I32(ir.subI32(ir.readReg('mid'), ir.constI32(1)));
              ir.writeReg('mid', m);
              ir.condBranch(ir.neI32(m, ir.constI32(0)), 2, pc + 2);
              return { size: 2, cycles: 1 };
            }
            if (op === 5) {
              ir.writePinDrive('P10', ir.constI32(1), 25);
              const o = ir.subI32(ir.readReg('outer'), ir.constI32(1));
              ir.writeReg('outer', o);
              ir.condBranch(ir.neI32(o, ir.constI32(0)), 0, pc + 2);
              return { size: 2, cycles: 1 };
            }
            ir.halt(pc);
            return { size: 2, cycles: 1 };
          },
        });
        dbg = ctx.debug.getCpuController('cpu0');
        return { sync() {}, dispose() {} };
      },
    },
    { id: 'f', model: followerModel, create: () => ({ sync() {}, dispose() {} }) },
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
            { instance: 'u1', pin: 'P10' },
            { instance: 'f1', pin: 'SIG' },
          ],
        },
      ],
    },
    { execution: 'throughput', boardFusion: true },
  );
  board.runUntil(outerReps * 9000 * CYCLE_PS);
  const a = dbg.readRegisters().a & 0xff;
  const iram = dbg.readAddressSpace('iram', 0, 0x20);
  const fInst = board.instances.find((i) => i.id === 'f1');
  const edges = fInst.read('state', 'edges');
  const result = {
    a,
    banks: [iram[0x02], iram[0x0a], iram[0x12], iram[0x1a]],
    edges,
  };
  board.dispose();
  return result;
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
  {
    name: 'W6 20-fn call/return + indirect jump table (100k calls)',
    legacy: () => runW6Legacy(100_000),
    cpu: () => runW6Cpu(100_000),
    verify(a, b) {
      assert.strictEqual(a, b);
    },
  },
  {
    name: 'W7 32-bit static SRAM + 16-reg MMIO-IC loop (100k iters)',
    legacy: () => runW7Legacy(100_000),
    cpu: () => runW7Cpu(100_000),
    verify(a, b) {
      assert.deepStrictEqual(a, b);
    },
  },
  {
    name: 'W8 8-bit Harvard 8051 nested DJNZ + IRAM + bank + pin (200 reps)',
    legacy: () => runW8Legacy(200),
    cpu: () => runW8Cpu(200),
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
