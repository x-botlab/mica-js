import assert from 'node:assert/strict';
import test from 'node:test';
import { createDeviceBuilder, createJitBlockBuilder, types } from '../../dist/model.js';
import { installGpioRegions } from './ct117e-gpio.mjs';
import { defaultTracePolicy, decline, recordWritePath } from '../../src/runtime/direct-trace.mjs';

// Use canonical block IR and a fallback sentinel to inspect the exact state the
// ordinary route receives on a guard miss, before it executes its first write.
function makeScenario(loop = false, stackBody) {
  const pc = 0x08000000,
    fallback = Symbol('ordinary route');
  const initial = {
    pc,
    tickActive: true,
    tickPs: 100,
    pendingPs: 0,
    serviceMask: 0,
    fusedWire18: 1,
    fusedWire16: 1,
    offset: 0,
    color: 0x1234,
    rowEnd: 100,
    readOffset: 0,
    ...(stackBody && { stackAt: 4, otherAt: 0, serviceReturn: 0, serviceVisits: 0 }),
  };
  const b = createDeviceBuilder({ name: 'GpioReplay' });
  for (const [name, value] of Object.entries(initial))
    b.state({ name, type: typeof value === 'boolean' ? types.bool : types.number, initial: value });
  b.memory({ name: 'gram', length: 8 });
  if (stackBody) b.memory({ name: 'sram', length: 16 });
  const block = createJitBlockBuilder({ device: b.finish() });
  block.instruction({ pc, nextPc: pc + 2 }, (body) => {
    body.writeState('fusedWire18', body.constant(types.number, 0));
    body.writeState('fusedWire16', body.constant(types.number, 0));
    if (stackBody) {
      body.writeState('serviceReturn', body.constant(types.number, pc + 4));
      body.writeState('pc', body.constant(types.number, pc + 6));
    }
    body.elapse(10);
  });
  block.instruction({ pc: pc + 2, nextPc: loop && !stackBody ? pc : pc + 4 }, (body) => {
    if (stackBody && loop) body.writeState('pc', body.constant(types.number, pc));
    if (loop) body.load16le('gram', body.readState('readOffset', types.number));
    stackBody?.(body);
    const offset = body.readState('offset', types.number);
    const color = body.readState('color', types.number);
    // Read GRAM[0] each round. The first iteration can change that same word.
    const value = loop
      ? body.add(color, body.load16le('gram', body.constant(types.number, 0)))
      : color;
    body.store16le('gram', offset, value);
    if (loop) {
      body.if(body.equal(types.number, offset, body.readState('rowEnd', types.number)), (exit) => {
        exit.writeState('pc', exit.constant(types.number, pc + 4));
      });
      body.writeState('offset', body.add(offset, body.constant(types.number, 2)));
      body.writeState(
        'pendingPs',
        body.add(body.readState('pendingPs', types.number), body.constant(types.number, 25)),
      );
    }
    body.writeState('fusedWire16', body.constant(types.number, 1));
    body.elapse(15);
  });
  if (stackBody) {
    // Two GPIO edges call the same service at pc + 6 with different return PCs.
    block.instruction({ pc: pc + 4, nextPc: pc + 6 }, (body) => {
      body.writeState('serviceReturn', body.constant(types.number, pc + 2));
      body.elapse(0);
    });
    block.instruction({ pc: pc + 6, nextPc: pc + 8 }, (body) => {
      body.writeState(
        'serviceVisits',
        body.add(body.readState('serviceVisits', types.number), body.constant(types.number, 1)),
      );
      body.writeState('pc', body.readState('serviceReturn', types.number));
      body.elapse(0);
    });
  }
  const slots = new Map(Object.keys(initial).map((name, i) => [name, i]));
  const cache = new Map(
    block
      .finish()
      .instructions.map((entry) => [
        entry.pc,
        { ...entry, codeRegion: { memory: 'instructions' } },
      ]),
  );
  const routes = new Map([...cache.keys()].map((key) => [key, () => fallback]));
  const code = new Uint8Array(8);
  let version = 0;
  const jit = {
    options: { pc: 'pc', code: 'instructions' },
    traceHints: {
      timing: {
        elapsed: 'pendingPs',
        deadline: 'tickPs',
        active: 'tickActive',
        blocked: 'serviceMask',
      },
      writes: { entryState: 'fusedWire18', destination: 'gram' },
    },
    revision: 0,
    direct: { session: { routes, has: (pc) => routes.has(pc) } },
    instance: { memory: () => code, codeVersion: () => version, isCodeMemory: () => false },
    directLayout: {
      states: slots,
      memories: new Map(
        stackBody
          ? [
              ['gram', 0],
              ['sram', 1],
            ]
          : [['gram', 0]],
      ),
    },
    cache,
    delays: new Map(),
    polling: new Map(),
  };
  const board = {
    execution: 'throughput',
    // Exercise every guard with fresh frames at the same guest time.
    directTracePolicy: { ...defaultTracePolicy, recordingBudget: 12 },
    jits: [jit],
    boundaryIsClean: () => true,
    canContinueDirect: () => true,
    cpuQuantum: 100,
    events: { time: Infinity },
  };
  const stats = installGpioRegions(board, { loops: loop });
  const makeFrame = () => ({
    time: 10,
    states: Object.values(initial),
    stateDirty: new Int32Array(1),
    memoryDirty: new Int32Array(1),
    blockedStates: new Int32Array(1),
    blockedMemories: new Int32Array(1),
    memoryViews: [
      new DataView(new ArrayBuffer(8)),
      ...(stackBody ? [new DataView(new ArrayBuffer(16))] : []),
    ],
  });
  const run = (frame, end = 100) => routes.get(pc)(frame, end, pc);
  return {
    makeFrame,
    run,
    stats,
    jit,
    pc,
    board,
    slots,
    fallback,
    replaceCode: () => {
      version++;
    },
  };
}

test('GPIO transaction commits atomically across GPIO and GRAM or replays at its head', () => {
  const { makeFrame, run, stats, pc, board, slots, fallback, replaceCode } = makeScenario();
  const warm = makeFrame();
  assert.equal(run(warm), pc + 4);
  assert.equal(warm.time, 35);
  assert.equal(warm.states[slots.get('fusedWire16')], 1);
  assert.equal(warm.memoryViews[0].getUint16(0, true), 0x1234);
  assert.equal(stats.paths, 1);
  const snapshot = (f) => [
    f.time,
    [...f.states],
    [...f.stateDirty],
    [...f.memoryDirty],
    Array.from(new Uint8Array(f.memoryViews[0].buffer)),
  ];
  function checkDecline(adjust, end) {
    const frame = makeFrame();
    adjust(frame);
    const before = snapshot(frame);
    assert.equal(run(frame, end), fallback);
    assert.deepEqual(snapshot(frame), before);
  }
  checkDecline(() => {}, 35);
  checkDecline((f) => {
    f.states[slots.get('pendingPs')] = 75;
  });
  board.events.time = 34;
  checkDecline(() => {});
  board.events.time = Infinity;
  checkDecline((f) => {
    f.blockedStates[0] = 1 << slots.get('fusedWire16');
  });
  checkDecline((f) => {
    f.blockedMemories[0] = 1;
  });
  checkDecline((f) => {
    f.states[slots.get('offset')] = 7;
  });
  checkDecline((f) => {
    f.states[slots.get('color')] = 0.5;
  });
  checkDecline((f) => {
    f.states[slots.get('serviceMask')] = 1;
  });
  checkDecline((f) => {
    f.resume = 1;
  });
  const changed = makeFrame();
  changed.states[slots.get('offset')] = 3;
  changed.states[slots.get('color')] = 0x5678;
  assert.equal(run(changed, 36), pc + 4);
  assert.equal(changed.memoryViews[0].getUint16(3, true), 0x5678);
  replaceCode();
  checkDecline(() => {});
  assert.equal(stats.hits, 2);
});

test('an admitted LCD loop publishes whole rounds and stops at the first guard or exclusive deadline', () => {
  const { makeFrame, run, stats, pc, board, slots, fallback } = makeScenario(true);
  const frame = makeFrame();
  assert.equal(run(frame, 86), pc);
  assert.equal(frame.time, 85);
  assert.equal(stats.hits, 3);
  assert.equal(stats.entries, 1);
  const gram = frame.memoryViews[0];
  assert.deepEqual(
    [0, 2, 4].map((offset) => gram.getUint16(offset, true)),
    [0x1234, 0x2468, 0x2468],
  );
  assert.equal(frame.states[slots.get('pendingPs')], 75);
  assert.equal(run(frame, 200), fallback, 'next tick is exactly at the end of the next round');

  frame.states[slots.get('tickActive')] = false;
  board.events.time = 110;
  assert.equal(run(frame, 200), fallback, 'scheduled event wins at equality');
  board.events.time = Infinity;
  assert.equal(run(frame, 200), pc);
  assert.equal(frame.time, 110);
  assert.equal(gram.getUint16(6, true), 0x2468);
  assert.equal(frame.states[slots.get('offset')], 8);
  assert.equal(stats.hits, 4);
  assert.equal(run(frame, 200), fallback, 'out-of-bounds next store replays at its head');
  assert.equal(frame.time, 110);

  const row = makeFrame();
  row.states[slots.get('rowEnd')] = 4;
  assert.equal(run(row, 100), pc);
  assert.equal(row.time, 60, 'two completed iterations precede the branch exit');
  assert.equal(row.states[slots.get('offset')], 4);
  assert.equal(row.memoryViews[0].getUint16(4, true), 0);
  // The one-pixel fallback picks up the last iteration and its distinct successor.
  assert.equal(run(row, 100), pc + 4);
  assert.equal(row.time, 85);
  assert.equal(row.memoryViews[0].getUint16(4, true), 0x2468);

  const invalidRead = makeFrame();
  invalidRead.states[slots.get('readOffset')] = 7;
  assert.equal(run(invalidRead, 100), fallback, 'a dead load still checks its bounds');
  assert.equal(invalidRead.time, 10);
  assert.equal(invalidRead.memoryViews[0].getUint16(0, true), 0);

  const observed = makeFrame();
  observed.blockedStates[0] = 1 << slots.get('fusedWire16');
  assert.equal(run(observed, 200), fallback);
  assert.equal(observed.time, 10);
  assert.equal(observed.memoryViews[0].getUint16(0, true), 0);
});

test('pixel rounds forward staged stack bytes and commit only after all guards pass', () => {
  const { jit, pc, slots, makeFrame } = makeScenario(true, (body) => {
    const num = (v) => body.constant(types.number, v);
    const at = body.readState('stackAt', types.number);
    const old = body.load32le('sram', at);
    // The first PUSH is negative. POP and sub-word loads must see its u32 representation.
    body.store32le('sram', at, body.subtract(old, num(0x100000001)));
    const popped = body.load32le('sram', at);
    const half = body.load16le('sram', num(5));
    const byte = body.load8('sram', num(7));
    const other = body.load16le('sram', body.readState('otherAt', types.number));
    body.writeState('color', body.add(body.add(half, byte), other));
    body.store32le('sram', at, body.subtract(popped, num(0x10000)));
  });
  function initialFrame() {
    const f = makeFrame();
    f.memoryViews[1].setUint16(0, 0x5678, true);
    f.memoryViews[1].setUint32(4, 0x80fe1234, true);
    return f;
  }
  const frame = initialFrame();
  const trace = recordWritePath(jit, frame, pc, true);
  assert.equal(trace(frame, 86), 3);
  assert.equal(frame.states[slots.get('serviceVisits')], 6);
  assert.equal(frame.time, 85);
  assert.equal(frame.memoryDirty[0], 3);
  let word = 0x80fe1234;
  let firstPixel = 0;
  for (let i = 0; i < 3; i++) {
    word = (word - 1) >>> 0;
    const pixel = (((word >>> 8) & 0xffff) + (word >>> 24) + 0x5678 + firstPixel) & 0xffff;
    assert.equal(frame.memoryViews[0].getUint16(2 * i, true), pixel);
    if (i === 0) firstPixel = pixel;
    word = (word - 0x10000) >>> 0;
  }
  assert.equal(frame.memoryViews[1].getUint32(4, true), word);
  const snapshot = (f) => [
    f.time,
    [...f.states],
    [...f.stateDirty],
    [...f.memoryDirty],
    ...f.memoryViews.map((v) => [...new Uint8Array(v.buffer)]),
  ];
  // The final pixel fits, but the next one would overrun GRAM after its PUSH.
  const finalPixel = initialFrame();
  finalPixel.states[slots.get('offset')] = 6;
  const oneRound = initialFrame();
  oneRound.states[slots.get('offset')] = 6;
  assert.equal(trace(oneRound, 36), 1);
  assert.equal(trace(finalPixel, 86), 1);
  assert.deepEqual(snapshot(finalPixel), snapshot(oneRound));
  for (const adjust of [
    (f) => {
      f.states[slots.get('stackAt')] = 8;
    },
    (f) => {
      f.states[slots.get('otherAt')] = 3;
    },
    (f) => {
      f.states[slots.get('offset')] = 7;
    },
    (f) => {
      f.blockedMemories[0] = 2;
    },
  ]) {
    const f = initialFrame();
    adjust(f);
    const before = snapshot(f);
    assert.equal(trace(f, 86), 0);
    assert.deepEqual(snapshot(f), before);
  }
  const crossing = initialFrame();
  crossing.states[slots.get('otherAt')] = 3;
  const crossed = recordWritePath(jit, crossing, pc, true);
  assert.equal(crossed(crossing, 36), 1);
  assert.equal(crossing.memoryViews[0].getUint16(0, true), (0xfe12 + 0x80 + 0x3300) & 0xffff);
  jit.instance.isCodeMemory = (name) => name === 'sram';
  assert.throws(
    () => recordWritePath(jit, initialFrame(), pc, true),
    (error) => error === decline,
  );
});

test('replays more than eight writes in order, including unaligned loads across distinct staged stores', () => {
  const { jit, pc, makeFrame, slots } = makeScenario(true, (body) => {
    const num = (n) => body.constant(types.number, n);
    for (let i = 0; i < 12; i++) body.store8('sram', num(i), num(i + 1));
    body.store32le('sram', num(3), num(0x12345678));
    body.store16le('sram', num(5), num(0xabcd));
    body.writeState('color', body.load32le('sram', num(4)));
  });
  const frame = makeFrame();
  const trace = recordWritePath(jit, frame, pc, true);
  assert.equal(trace(frame, 36), 1);
  assert.equal(frame.states[slots.get('color')], 0x08abcd56);
  assert.deepEqual(
    [...new Uint8Array(frame.memoryViews[1].buffer).slice(0, 12)],
    [1, 2, 3, 0x78, 0x56, 0xcd, 0xab, 8, 9, 10, 11, 12],
  );
});

test('a separate Direct service deadline and callable admission predicate guard replay', () => {
  const { jit, pc, slots, makeFrame } = makeScenario(true);
  jit.options.directTiming = { service: { elapsed: 'pendingPs', deadline: 'rowEnd' } };
  const frame = makeFrame();
  frame.states[slots.get('rowEnd')] = 50;
  const trace = recordWritePath(jit, frame, pc, true);
  assert.equal(trace(frame, 100), 1, 'the ordinary instruction handles equality at 50 ps');
  frame.states[slots.get('rowEnd')] = 100.5;
  assert.equal(trace(frame, 100), 0, 'an invalid service clock declines');
  jit.options.directTiming.blocked = 'checkService';
  assert.throws(
    () => recordWritePath(jit, frame, pc, true),
    (error) => error === decline,
  );
});
