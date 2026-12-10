import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compileBody,
  compileDirectJit,
  compileResumableBody,
  compileSynchronousBody,
} from '../dist/index.js';

function baseHost(log, overrides = {}) {
  const states = new Map([
    ['pc', 0x100],
    ['x', 0],
    ['timeSeen', 0],
  ]);
  return {
    read: (res, name) => (res === 'state' ? states.get(name) : 0),
    write: (name, value) => {
      states.set(name, value);
      log.push(['write', name, value]);
    },
    sample: () => ({ voltage: 0, level: 'low', status: 'valid' }),
    intent: () => {},
    resistor: () => [],
    load: () => 0,
    store: () => {},
    copyBytes: () => new Uint8Array(0),
    memoryLength: () => 0,
    send: (name, value) => log.push(['send', name, value]),
    notify: () => {},
    now: () => 50,
    random: () => 0.5,
    call: () => (function* () {})(),
    assert: (c) => {
      if (c !== true) throw new Error('assert failed');
    },
    ...overrides,
  };
}

function makeDirectSession(binding, instructions) {
  const cache = compileDirectJit.createCache();
  const session = compileDirectJit.createSession(binding, cache);
  session.add(instructions);
  return session;
}

function makeDirectFrame(session, states = [0x100, 0], host) {
  const ram = new Uint8Array(64);
  const code = new Uint8Array(64);
  const memories = [ram, code];
  return {
    states: [...states],
    memories,
    memoryViews: memories.map((m) => new DataView(m.buffer, m.byteOffset, m.byteLength)),
    pins: [],
    resistors: [],
    locals: new Array(Math.max(8, session.localCount)),
    stateDirty: new Int32Array(1),
    memoryDirty: new Int32Array(1),
    blockedStates: new Int32Array(1),
    blockedMemories: new Int32Array(1),
    time: 0,
    due: 0,
    resume: 0,
    stopAfterInstruction: false,
    publishPending: false,
    fusedPending: false,
    customWriteIntent: false,
    host,
  };
}

test('compileBody: emits host.debugTrap?. with explicit and omitted pc and passes when absent', () => {
  const regionWithPc = {
    operations: [
      {
        kind: 'constant',
        result: 0,
        type: { kind: 'number' },
        constant: { kind: 'number', value: 0x200 },
      },
      {
        kind: 'debugTrap',
        filter: 'hardfault',
        reason: 'exception',
        detail: 'BusError',
        pc: 0,
      },
      {
        kind: 'constant',
        result: 1,
        type: { kind: 'number' },
        constant: { kind: 'number', value: 7 },
      },
      { kind: 'write', resource: 'state', name: 'x', value: 1 },
    ],
  };

  const log = [];
  const fn = compileBody(regionWithPc);
  const gen = fn(
    baseHost(log, {
      debugTrap(filter, reason, detail, pc) {
        log.push(['debugTrap', filter, reason, detail, pc]);
      },
    }),
  );
  assert.equal(gen.next().done, true);
  assert.deepEqual(log, [
    ['debugTrap', 'hardfault', 'exception', 'BusError', 0x200],
    ['write', 'x', 7],
  ]);

  // Omitted host.debugTrap completes cleanly without throwing.
  const quietLog = [];
  const quietGen = fn(baseHost(quietLog));
  assert.equal(quietGen.next().done, true);
  assert.deepEqual(quietLog, [['write', 'x', 7]]);

  // Omitted pc passes undefined in generic body.
  const regionNoPc = {
    operations: [{ kind: 'debugTrap', filter: 'bkpt', reason: 'software-breakpoint' }],
  };
  const noPcLog = [];
  compileBody(regionNoPc)(
    baseHost(noPcLog, {
      debugTrap: (f, r, d, pc) => noPcLog.push([f, r, d, pc]),
    }),
  ).next();
  assert.deepEqual(noPcLog, [['bkpt', 'software-breakpoint', undefined, undefined]]);

  // Non-finite pc is rejected by H.checkPc.
  const regionBadPc = {
    operations: [
      {
        kind: 'constant',
        result: 0,
        type: { kind: 'number' },
        constant: { kind: 'number', value: NaN },
      },
      { kind: 'debugTrap', filter: 'flt', reason: 'exception', pc: 0 },
    ],
  };
  assert.throws(() => compileBody(regionBadPc)(baseHost([], { debugTrap() {} })).next(), TypeError);
});

test('compileSynchronousBody & compileResumableBody: debugTrap supported in sync and declined in resumable', () => {
  const trapRegion = {
    operations: [
      {
        kind: 'constant',
        result: 0,
        type: { kind: 'number' },
        constant: { kind: 'number', value: 0x40 },
      },
      { kind: 'call', name: 'helper', args: [{ kind: 'value', value: 0 }] },
    ],
  };
  const helperBody = {
    operations: [
      { kind: 'parameter', result: 0, type: { kind: 'number' }, index: 0 },
      { kind: 'debugTrap', filter: 'exc', reason: 'exception', detail: 'help', pc: 0 },
      { kind: 'write', resource: 'state', name: 'x', value: 0 },
    ],
  };

  const sync = compileSynchronousBody(trapRegion, {
    resolveFunction: (name) => (name === 'helper' ? helperBody : undefined),
  });
  assert.ok(sync !== undefined);
  const log = [];
  sync.bind(
    baseHost(log, {
      debugTrap: (...args) => log.push(['debugTrap', ...args]),
    }),
  )();
  assert.deepEqual(log, [
    ['debugTrap', 'exc', 'exception', 'help', 0x40],
    ['write', 'x', 0x40],
  ]);

  // Direct inline debugTrap without debugTrap host also works in synchronous body.
  const inlineSync = compileSynchronousBody({
    operations: [{ kind: 'debugTrap', filter: 'bkpt', reason: 'software-breakpoint' }],
  });
  assert.ok(inlineSync !== undefined);
  assert.doesNotThrow(() => inlineSync.bind(baseHost([]))());

  // Resumable bodies fail closed.
  const res = compileResumableBody({
    operations: [{ kind: 'debugTrap', filter: 'exc', reason: 'exception' }],
  });
  assert.equal(res, undefined);
});

test('compileDirectJit: debugTrap flushes state & time, preserves host `this`, and handles helpers', () => {
  const states = new Map([
    ['pc', 0],
    ['x', 1],
  ]);
  const memories = new Map([
    ['ram', 0],
    ['code', 1],
  ]);
  const functions = new Map([
    [
      'trapWithPc',
      {
        kind: 'function',
        name: 'trapWithPc',
        params: [{ name: 'pcVal', type: { kind: 'number' } }],
        pure: false,
        body: {
          operations: [
            { kind: 'parameter', result: 0, type: { kind: 'number' }, index: 0 },
            {
              kind: 'debugTrap',
              filter: 'helperExc',
              reason: 'exception',
              detail: 'fromHelper',
              pc: 0,
            },
          ],
        },
      },
    ],
    [
      'trapWithoutPc',
      {
        kind: 'function',
        name: 'trapWithoutPc',
        params: [],
        pure: false,
        body: {
          operations: [{ kind: 'debugTrap', filter: 'helperNoPc', reason: 'software-breakpoint' }],
        },
      },
    ],
  ]);
  const binding = {
    states,
    memories,
    pc: { name: 'pc', index: 0 },
    host: true,
    split: true,
    functions,
  };

  const calls = [];
  const instructions = [
    // 0x100: inline debugTrap (omitted pc -> instruction.pc = 0x100) after mutating state x=9
    {
      pc: 0x100,
      nextPc: 0x102,
      body: {
        operations: [
          {
            kind: 'constant',
            result: 0,
            type: { kind: 'number' },
            constant: { kind: 'number', value: 9 },
          },
          { kind: 'write', resource: 'state', name: 'x', value: 0 },
          { kind: 'debugTrap', filter: 'bkpt', reason: 'software-breakpoint', detail: 'bp0' },
          {
            kind: 'constant',
            result: 1,
            type: { kind: 'number' },
            constant: { kind: 'number', value: 10 },
          },
          { kind: 'elapse', duration: 1 },
        ],
      },
    },
    // 0x102: inline debugTrap with explicit pc=0x300
    {
      pc: 0x102,
      nextPc: 0x104,
      body: {
        operations: [
          {
            kind: 'constant',
            result: 0,
            type: { kind: 'number' },
            constant: { kind: 'number', value: 0x300 },
          },
          { kind: 'debugTrap', filter: 'exc', reason: 'exception', pc: 0 },
          {
            kind: 'constant',
            result: 1,
            type: { kind: 'number' },
            constant: { kind: 'number', value: 10 },
          },
          { kind: 'elapse', duration: 1 },
        ],
      },
    },
    // 0x104: helper with explicit pc compiles in Direct JIT
    {
      pc: 0x104,
      nextPc: 0x106,
      body: {
        operations: [
          {
            kind: 'constant',
            result: 0,
            type: { kind: 'number' },
            constant: { kind: 'number', value: 0x104 },
          },
          { kind: 'call', name: 'trapWithPc', args: [{ kind: 'value', value: 0 }] },
          {
            kind: 'constant',
            result: 1,
            type: { kind: 'number' },
            constant: { kind: 'number', value: 10 },
          },
          { kind: 'elapse', duration: 1 },
        ],
      },
    },
    // 0x106: helper without pc must decline Direct JIT cleanly
    {
      pc: 0x106,
      nextPc: 0x108,
      body: {
        operations: [
          { kind: 'call', name: 'trapWithoutPc', args: [] },
          {
            kind: 'constant',
            result: 0,
            type: { kind: 'number' },
            constant: { kind: 'number', value: 10 },
          },
          { kind: 'elapse', duration: 0 },
        ],
      },
    },
  ];

  const session = makeDirectSession(binding, instructions);
  const hostObj = {
    tag: 'host-this',
    read: () => 0,
    send() {},
    sample: () => ({ voltage: 0, level: 'low', status: 'valid' }),
    intent() {},
    resistor: () => [],
    notify() {},
    now: () => 0,
    random: () => 0,
    assert() {},
    debugTrap(filter, reason, detail, pc) {
      calls.push({
        self: this?.tag,
        x: frame.states[1],
        pcState: frame.states[0],
        time: frame.time,
        filter,
        reason,
        detail,
        pc,
      });
    },
  };
  const frame = makeDirectFrame(session, [0x100, 0], hostObj);
  const stop = session.run(frame, 100);
  assert.equal(stop, 'fallback');
  assert.equal(frame.states[0], 0x106);
  assert.deepEqual(calls, [
    {
      self: 'host-this',
      x: 9,
      pcState: 0x102,
      time: 0,
      filter: 'bkpt',
      reason: 'software-breakpoint',
      detail: 'bp0',
      pc: 0x100,
    },
    {
      self: 'host-this',
      x: 9,
      pcState: 0x104,
      time: 10,
      filter: 'exc',
      reason: 'exception',
      detail: undefined,
      pc: 0x300,
    },
    {
      self: 'host-this',
      x: 9,
      pcState: 0x106,
      time: 20,
      filter: 'helperExc',
      reason: 'exception',
      detail: 'fromHelper',
      pc: 0x104,
    },
  ]);

  // Missing F.host.debugTrap completes safely in Direct JIT as well.
  const quietHost = { ...hostObj };
  delete quietHost.debugTrap;
  const frame2 = makeDirectFrame(session, [0x100, 0], quietHost);
  assert.equal(session.run(frame2, 100), 'fallback');
  assert.equal(frame2.states[0], 0x106);
  assert.equal(frame2.states[1], 9);
  assert.equal(frame2.time, 30);
});

test('compileDirectJit wasmShards: declines direct debugTrap and flushes around JS helper debugTrap', () => {
  const states = new Map([
    ['pc', 0],
    ['x', 1],
  ]);
  const memories = new Map([
    ['ram', 0],
    ['code', 1],
  ]);
  const functions = new Map([
    [
      'trapWithPc',
      {
        kind: 'function',
        name: 'trapWithPc',
        params: [{ name: 'pcVal', type: { kind: 'number' } }],
        pure: false,
        body: {
          operations: [
            { kind: 'parameter', result: 0, type: { kind: 'number' }, index: 0 },
            {
              kind: 'debugTrap',
              filter: 'wasmHelper',
              reason: 'exception',
              detail: 'viaWasm',
              pc: 0,
            },
          ],
        },
      },
    ],
  ]);
  const binding = {
    states,
    memories,
    pc: { name: 'pc', index: 0 },
    host: true,
    split: true,
    wasmShards: true,
    functions,
  };
  const calls = [];
  const instructions = [
    // 0: calls helper with debugTrap after writing x=42
    {
      pc: 0,
      nextPc: 2,
      body: {
        operations: [
          {
            kind: 'constant',
            result: 0,
            type: { kind: 'number' },
            constant: { kind: 'number', value: 42 },
          },
          { kind: 'write', resource: 'state', name: 'x', value: 0 },
          {
            kind: 'constant',
            result: 1,
            type: { kind: 'number' },
            constant: { kind: 'number', value: 0 },
          },
          { kind: 'call', name: 'trapWithPc', args: [{ kind: 'value', value: 1 }] },
          {
            kind: 'constant',
            result: 2,
            type: { kind: 'number' },
            constant: { kind: 'number', value: 5 },
          },
          { kind: 'elapse', duration: 2 },
        ],
      },
    },
    // 2: inline debugTrap falls back cleanly even with wasmShards enabled
    {
      pc: 2,
      nextPc: 4,
      body: {
        operations: [
          { kind: 'debugTrap', filter: 'inline', reason: 'software-breakpoint' },
          {
            kind: 'constant',
            result: 0,
            type: { kind: 'number' },
            constant: { kind: 'number', value: 5 },
          },
          { kind: 'elapse', duration: 0 },
        ],
      },
    },
    // 4: loop back
    {
      pc: 4,
      nextPc: 4,
      body: {
        operations: [
          {
            kind: 'constant',
            result: 0,
            type: { kind: 'number' },
            constant: { kind: 'number', value: 5 },
          },
          { kind: 'elapse', duration: 0 },
        ],
      },
    },
  ];
  const session = makeDirectSession(binding, instructions);
  const frame = makeDirectFrame(session, [0, 0], {
    read: () => 0,
    send() {},
    sample: () => ({ voltage: 0, level: 'low', status: 'valid' }),
    intent() {},
    resistor: () => [],
    notify() {},
    now: () => 0,
    random: () => 0,
    assert() {},
    debugTrap(filter, reason, detail, pc) {
      calls.push({ x: frame.states[1], filter, reason, detail, pc });
    },
  });
  const outcome = session.run(frame, 100);
  assert.equal(outcome, 'deadline');
  assert.deepEqual(calls, [
    { x: 42, filter: 'wasmHelper', reason: 'exception', detail: 'viaWasm', pc: 0 },
    { x: 42, filter: 'inline', reason: 'software-breakpoint', detail: undefined, pc: 2 },
  ]);
});
