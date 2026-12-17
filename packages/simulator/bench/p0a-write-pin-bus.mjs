import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { createDeviceBuilder, types } from '@mica-js/device-model';
import { createBoard, createDeviceLibrary } from '../dist/index.js';

const RUNTIME_PROFILER_OPT_IN = Symbol.for('mica-js.simulator/runtime-profiler');
const RUNTIME_PROFILER_PROBE = Symbol.for('mica-js.simulator/runtime-profiler-report');
const FUSION_PROBE = Symbol.for('mica-js.simulator/board-fusion');

function write32Words(bytes, words, offset = 0) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < words.length; i++) {
    dv.setUint32(offset + i * 4, words[i] >>> 0, true);
  }
}

function buildParallelBusWorkload(busWidth, pixels, boardFusion, enableProfiler = false) {
  if (enableProfiler) {
    globalThis[RUNTIME_PROFILER_OPT_IN] = { enabled: true };
  } else {
    delete globalThis[RUNTIME_PROFILER_OPT_IN];
  }

  const mcuB = createDeviceBuilder({ name: 'BenchBusMcu' });
  mcuB.memory({ name: 'flash', length: 256 });
  mcuB.pin({ name: 'VDD' });
  mcuB.pin({ name: 'VSS' });
  for (let i = 0; i < busWidth; i++) mcuB.pin({ name: `D${i}`, low: 0.8, high: 2.0 });
  mcuB.pin({ name: 'WR', low: 0.8, high: 2.0 });
  const mcuModel = mcuB.finish();

  const lcdB = createDeviceBuilder({ name: 'BenchBusLcd' });
  lcdB.memory({ name: 'gram', length: 16384 });
  lcdB.state({ name: 'addr', type: types.number, initial: 0 });
  lcdB.state({ name: 'writes', type: types.number, initial: 0 });
  for (let i = 0; i < busWidth; i++) lcdB.pin({ name: `d${i}`, low: 0.8, high: 2.0 });
  lcdB.pin({ name: 'wr', low: 0.8, high: 2.0 });
  lcdB.reaction(
    {
      name: 'wrLatch',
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
          t.store16le('gram', t.bitAnd(addr, t.constant(types.number, 16382)), word);
          t.writeState(
            'addr',
            t.bitAnd(t.add(addr, t.constant(types.number, 2)), t.constant(types.number, 16382)),
          );
          t.writeState(
            'writes',
            t.add(t.readState('writes', types.number), t.constant(types.number, 1)),
          );
        },
      );
    },
  );
  const lcdModel = lcdB.finish();

  const code = new Uint8Array(64);
  // 0: r0 = pixels, WR = 0
  // 4: drive D0..D(busWidth-1) from r0, WR = 0
  // 8: WR = 1
  // 12: r0 -= 1; cond(r0 > 0, 4, 16)
  // 16: halt
  write32Words(code, [1, 2, 3, 4, 5]);

  const lib = createDeviceLibrary([
    {
      id: 'mcu',
      model: mcuModel,
      create(ctx) {
        const clk = ctx.createClockDomain({ cyclePs: 1_000 });
        const sys = ctx.createAddressSpace({ name: 'sys', addressBits: 32 });
        sys.mapMemory({ base: 0, size: 256, memory: 'flash', writable: false, executable: true });
        ctx.loadBytes('flash', code, 0);
        ctx.attachCpu({
          id: 'cpu0',
          isaId: 'benchbus',
          clock: clk,
          codeSpace: sys,
          registers: [
            { name: 'pc', type: 'u32', initial: 0, role: 'pc' },
            { name: 'r0', type: 'u32', initial: 0, role: 'gpr' },
          ],
          decodeInstruction(pc, bytes, base, ir) {
            const op = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
              pc - base,
              true,
            );
            if (op === 1) {
              ir.writeReg('r0', ir.constI32(pixels));
              ir.writePinDrive('WR', ir.constI32(0), 25);
              ir.fallthrough(pc + 4);
              return { size: 4, cycles: 1 };
            }
            if (op === 2) {
              const r0 = ir.readReg('r0');
              const word = ir.xorI32(r0, ir.shlI32(r0, ir.constI32(5)));
              for (let bit = 0; bit < busWidth; bit++) {
                ir.writePinDrive(
                  `D${bit}`,
                  ir.andI32(ir.shrUI32(word, ir.constI32(bit)), ir.constI32(1)),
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
            ir.halt(pc);
            return { size: 4, cycles: 1 };
          },
        });
        return { sync() {}, dispose() {} };
      },
    },
    { id: 'lcd', model: lcdModel, create: () => ({ sync() {}, dispose() {} }) },
  ]);

  const nets = [
    { id: 'VCC', pins: [{ instance: 'u1', pin: 'VDD' }], voltage: 3.3 },
    { id: 'GND', pins: [{ instance: 'u1', pin: 'VSS' }], voltage: 0 },
    {
      id: 'WR_NET',
      pins: [
        { instance: 'u1', pin: 'WR' },
        { instance: 'd1', pin: 'wr' },
      ],
    },
    ...Array.from({ length: busWidth }, (_, i) => ({
      id: `D${i}_NET`,
      pins: [
        { instance: 'u1', pin: `D${i}` },
        { instance: 'd1', pin: `d${i}` },
      ],
    })),
  ];

  const board = createBoard(
    lib,
    {
      instances: [
        { id: 'u1', type: 'mcu' },
        { id: 'd1', type: 'lcd' },
      ],
      nets,
    },
    { execution: 'throughput', boardFusion },
  );

  const t0 = performance.now();
  board.runUntil((pixels * 4 + 100) * 1_000);
  const elapsedMs = performance.now() - t0;

  const d1 = board.instances.find((i) => i.id === 'd1');
  const writes = d1.read('state', 'writes');
  const gram = Uint8Array.from(d1.memory('gram'));
  const fusion = board[FUSION_PROBE]();
  const profiler = board[RUNTIME_PROFILER_PROBE]();
  board.dispose();
  delete globalThis[RUNTIME_PROFILER_OPT_IN];
  return { elapsedMs, writes, gram, fusion, profiler };
}

const PIXELS = 20_000; // 20k * 18 WRITE_PINs = 360k pin writes + 20k WR edges
const BUS_WIDTH = 16;

// Warmup
buildParallelBusWorkload(BUS_WIDTH, 2_000, true);
buildParallelBusWorkload(BUS_WIDTH, 2_000, false);

let bestFused = Infinity;
let bestBaseline = Infinity;
let fusedRes;
let baseRes;

for (let r = 0; r < 3; r++) {
  const f = buildParallelBusWorkload(BUS_WIDTH, PIXELS, true, r === 2);
  if (f.elapsedMs < bestFused) bestFused = f.elapsedMs;
  fusedRes = f;
  const b = buildParallelBusWorkload(BUS_WIDTH, PIXELS, false, false);
  if (b.elapsedMs < bestBaseline) bestBaseline = b.elapsedMs;
  baseRes = b;
}

assert.equal(fusedRes.writes, PIXELS);
assert.equal(baseRes.writes, PIXELS);
assert.deepEqual(fusedRes.gram, baseRes.gram);

const nsPerPixelFused = (bestFused * 1e6) / PIXELS;
const nsPerPixelBase = (bestBaseline * 1e6) / PIXELS;
const speedup = bestBaseline / bestFused;

console.log(
  `16-bit Parallel Bus (${PIXELS} pixels = ${PIXELS * (BUS_WIDTH + 2)} WRITE_PINs):` +
    `\n  boardFusion=false: ${bestBaseline.toFixed(2)} ms (${nsPerPixelBase.toFixed(1)} ns/pixel)` +
    `\n  boardFusion=true : ${bestFused.toFixed(2)} ms (${nsPerPixelFused.toFixed(1)} ns/pixel)` +
    `\n  speedup          : ${speedup.toFixed(2)}x` +
    `\n  fusion           : fusedSyncDispatches=${fusedRes.fusion.fusedSyncDispatches}, fusedEdgeSkips=${fusedRes.fusion.fusedEdgeSkips}, switchedSolves=${fusedRes.fusion.switchedSolves}` +
    `\n  profiler buckets : ` +
    Object.entries(fusedRes.profiler.buckets)
      .map(([k, v]) => `${k}=${(v.share * 100).toFixed(1)}%`)
      .join(', '),
);
