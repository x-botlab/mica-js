import assert from 'node:assert/strict';
import test from 'node:test';
import { compileDirectJit } from '../dist/index.js';

function createSessionHarness(extraBinding = {}, instructions = [], functions) {
  const states = new Map([
    ['pc', 0],
    ['x', 1],
    ['y', 2],
    ['flag', 3],
    ['acc', 4],
    ['cnt', 5],
    ['tickState', 6],
    ['tickPeriod', 7],
    ['tickActive', 8],
  ]);
  const memories = new Map([
    ['ram', 0],
    ['code', 1],
  ]);
  const pins = new Map([
    ['p0', 0],
    ['p1', 1],
    ['vdd', 2],
  ]);
  const baseBinding = {
    states,
    memories,
    pins,
    pc: { name: 'pc', index: 0 },
    host: true,
    split: true,
    ...(functions ? { functions } : {}),
    ...extraBinding,
  };

  const makeRun = (wasmShards) => {
    const cache = compileDirectJit.createCache();
    const session = compileDirectJit.createSession({ ...baseBinding, wasmShards }, cache);
    session.add(instructions);
    return session;
  };

  return {
    jsSession: makeRun(false),
    wasmSession: makeRun(true),
  };
}

function makeFrame(session, initialStates = [0, 0, 0, false, 0, 0, 0, 100, false], hostLog = []) {
  const ram = new Uint8Array(64);
  const code = new Uint8Array(64);
  const memories = [ram, code];
  const emptyIntent = Object.freeze([]);
  const pinObjects = [
    { sample: { voltage: 0, level: 'low', status: 'valid' }, intent: emptyIntent },
    { sample: { voltage: 0, level: 'low', status: 'valid' }, intent: emptyIntent },
    { sample: { voltage: 3.3, level: 'high', status: 'valid' }, intent: emptyIntent },
  ];
  const writes = [];
  const f = {
    states: [...initialStates],
    memories,
    memoryViews: memories.map((m) => new DataView(m.buffer, m.byteOffset, m.byteLength)),
    pins: pinObjects,
    resistors: [],
    locals: new Array(Math.max(16, session.localCount)),
    stateDirty: new Int32Array(2),
    memoryDirty: new Int32Array(1),
    blockedStates: new Int32Array(2),
    blockedMemories: new Int32Array(1),
    time: 0,
    due: 0,
    resume: 0,
    stopAfterInstruction: false,
    publishPending: false,
    fusedPending: false,
    customWriteIntent: false,
    writePinIntent(pinIndex, value, deferSample, singleWrite) {
      pinObjects[pinIndex].intent = value;
      writes.push([pinIndex, value, !!deferSample, !!singleWrite, f.time]);
      hostLog.push(['writePinIntent', pinIndex, value, !!deferSample, !!singleWrite, f.time]);
    },
    writeCode(memIndex, kind, offset, value) {
      hostLog.push(['writeCode', memIndex, kind, offset, value, f.time]);
      const view = f.memoryViews[memIndex];
      if (kind === 'store8') f.memories[memIndex][offset] = value & 0xff;
      else if (kind === 'store16le') view.setUint16(offset, value, true);
      else if (kind === 'store32le') view.setUint32(offset, value, true);
      f.publishPending = true;
    },
    settleFused(time) {
      hostLog.push(['settleFused', time]);
      f.fusedPending = false;
      return true;
    },
    publishCheckpoint() {
      hostLog.push(['publishCheckpoint', f.time, f.due]);
      return true;
    },
    finishCheckpoint(deadline, emptySuffix) {
      hostLog.push(['finishCheckpoint', f.time, deadline, emptySuffix]);
      return f.time < deadline;
    },
    host: {
      read(res, name) {
        hostLog.push(['read', res, name, f.time]);
        return 42;
      },
      send(name, value) {
        hostLog.push(['send', name, value, f.time]);
      },
      notify(name) {
        hostLog.push(['notify', name, f.time]);
      },
      sample(pin) {
        hostLog.push(['sample', pin, f.time]);
        return { voltage: 3.3, level: 'high', status: 'valid' };
      },
      intent(pin, value) {
        hostLog.push(['intent', pin, value, f.time]);
      },
      resistor(pin, r) {
        hostLog.push(['resistor', pin, r]);
        return Object.freeze([{ pin, resistance: r }]);
      },
      now: () => f.time,
      random: () => 0.5,
      assert(cond, msg) {
        hostLog.push(['assert', cond, msg, f.time]);
        if (cond !== true) throw new Error(`assert:${msg}`);
      },
    },
    _writes: writes,
  };
  return f;
}

function assertFramesEqual(jsF, wasmF) {
  assert.equal(wasmF.time, jsF.time);
  assert.equal(wasmF.due, jsF.due);
  assert.equal(wasmF.resume, jsF.resume);
  assert.equal(wasmF.publishPending, jsF.publishPending);
  assert.equal(wasmF.fusedPending, jsF.fusedPending);
  assert.equal(wasmF.stopAfterInstruction, jsF.stopAfterInstruction);
  assert.deepEqual(wasmF.stateDirty, jsF.stateDirty);
  assert.deepEqual(wasmF.memoryDirty, jsF.memoryDirty);
  assert.deepEqual(wasmF.memories, jsF.memories);
  for (let i = 0; i < jsF.states.length; i++) {
    assert.ok(
      Object.is(wasmF.states[i], jsF.states[i]),
      `state[${i}]: ${wasmF.states[i]} vs ${jsF.states[i]}`,
    );
  }
}

test('wasmShards: arithmetic, ToInt32, >>>, -0, NaN, Infinity, numeric builtins', () => {
  let id = 0;
  const num = (op, ops) => {
    const r = id++;
    ops.push({ ...op, result: r, type: { kind: 'number' } });
    return r;
  };
  const bool = (op, ops) => {
    const r = id++;
    ops.push({ ...op, result: r, type: { kind: 'bool' } });
    return r;
  };

  // Block 0 -> 1: bitwise + ToInt32 + unsigned shift + -0 + float ops
  const ops0 = [];
  const x0 = num({ kind: 'read', resource: 'state', name: 'x' }, ops0);
  const y0 = num({ kind: 'read', resource: 'state', name: 'y' }, ops0);
  const mask8000 = num({ kind: 'constant', constant: { kind: 'number', value: 0x80000000 } }, ops0);
  const bigFloat = num(
    { kind: 'constant', constant: { kind: 'number', value: 4503599627370499 } },
    ops0,
  );
  const shiftZero = num({ kind: 'constant', constant: { kind: 'number', value: 0 } }, ops0);
  const shr0 = num(
    { kind: 'binary', operator: 'shiftRightUnsigned', left: mask8000, right: shiftZero },
    ops0,
  );
  const orVal = num({ kind: 'binary', operator: 'bitOr', left: x0, right: bigFloat }, ops0);
  const xorVal = num({ kind: 'binary', operator: 'bitXor', left: orVal, right: y0 }, ops0);
  // Compare i32_s vs i32_u across signedness boundary (2147483648 vs -2147483648)
  const bitSigned = num({ kind: 'binary', operator: 'bitOr', left: shr0, right: shiftZero }, ops0);
  const cmpMixed = bool({ kind: 'binary', operator: 'equal', left: shr0, right: bitSigned }, ops0);
  const negZero = num({ kind: 'unary', operator: 'negate', value: shiftZero }, ops0);
  const negOne = num({ kind: 'constant', constant: { kind: 'number', value: -1 } }, ops0);
  const remVal = num(
    {
      kind: 'binary',
      operator: 'remainder',
      left: x0,
      right: num({ kind: 'constant', constant: { kind: 'number', value: 3 } }, ops0),
    },
    ops0,
  );
  const powVal = num(
    {
      kind: 'binary',
      operator: 'power',
      left: y0,
      right: num({ kind: 'constant', constant: { kind: 'number', value: 2 } }, ops0),
    },
    ops0,
  );
  const rnd = num(
    {
      kind: 'numeric',
      builtin: 'round',
      args: [num({ kind: 'numeric', builtin: 'sqrt', args: [powVal] }, ops0)],
    },
    ops0,
  );
  const acc0 = num(
    {
      kind: 'binary',
      operator: 'add',
      left: num({ kind: 'binary', operator: 'add', left: shr0, right: xorVal }, ops0),
      right: num({ kind: 'binary', operator: 'add', left: remVal, right: rnd }, ops0),
    },
    ops0,
  );
  ops0.push({ kind: 'write', name: 'acc', value: acc0 });
  ops0.push({ kind: 'write', name: 'y', value: negZero });
  ops0.push({ kind: 'write', name: 'flag', value: cmpMixed });
  ops0.push({
    kind: 'write',
    name: 'cnt',
    value: num({ kind: 'numeric', builtin: 'min', args: [x0, negOne] }, ops0),
  });
  const dur0 = num({ kind: 'constant', constant: { kind: 'number', value: 10 } }, ops0);
  ops0.push({ kind: 'elapse', duration: dur0 });

  // Block 1 -> 0 (loop backedge so ResidentHasLoop = true)
  const ops1 = [];
  const x1 = num({ kind: 'read', resource: 'state', name: 'x' }, ops1);
  const inf = num({ kind: 'constant', constant: { kind: 'number', value: Infinity } }, ops1);
  const nan = num({ kind: 'constant', constant: { kind: 'number', value: NaN } }, ops1);
  const unsafeInt = num(
    { kind: 'constant', constant: { kind: 'number', value: 9007199254740992 } },
    ops1,
  );
  const isF = bool({ kind: 'numeric', builtin: 'isFinite', args: [inf] }, ops1);
  const isI = bool({ kind: 'numeric', builtin: 'isInteger', args: [inf] }, ops1);
  const isN = bool({ kind: 'numeric', builtin: 'isNaN', args: [nan] }, ops1);
  const isS = bool({ kind: 'numeric', builtin: 'isSafeInteger', args: [unsafeInt] }, ops1);
  const both = bool(
    {
      kind: 'and',
      left: isN,
      right: {
        type: { kind: 'bool' },
        body: {
          operations: [
            { kind: 'unary', operator: 'not', value: isF, result: 900, type: { kind: 'bool' } },
            { kind: 'yield', value: 900 },
          ],
        },
      },
    },
    ops1,
  );
  const notInfInt = bool(
    {
      kind: 'and',
      left: both,
      right: {
        type: { kind: 'bool' },
        body: {
          operations: [
            { kind: 'unary', operator: 'not', value: isI, result: 901, type: { kind: 'bool' } },
            { kind: 'yield', value: 901 },
          ],
        },
      },
    },
    ops1,
  );
  ops1.push({
    kind: 'write',
    name: 'flag',
    value: bool(
      {
        kind: 'and',
        left: notInfInt,
        right: {
          type: { kind: 'bool' },
          body: {
            operations: [
              { kind: 'unary', operator: 'not', value: isS, result: 902, type: { kind: 'bool' } },
              { kind: 'yield', value: 902 },
            ],
          },
        },
      },
      ops1,
    ),
  });
  ops1.push({
    kind: 'write',
    name: 'x',
    value: num(
      {
        kind: 'binary',
        operator: 'add',
        left: x1,
        right: num({ kind: 'constant', constant: { kind: 'number', value: 7 } }, ops1),
      },
      ops1,
    ),
  });
  ops1.push({
    kind: 'elapse',
    duration: num({ kind: 'constant', constant: { kind: 'number', value: 10 } }, ops1),
  });

  const { jsSession, wasmSession } = createSessionHarness({}, [
    { pc: 0, nextPc: 1, body: { operations: ops0 } },
    { pc: 1, nextPc: 0, body: { operations: ops1 } },
  ]);

  const init = [0, 5, 3, true, 0, 0, 0, 100, false];
  const jsF = makeFrame(jsSession, init);
  const wasmF = makeFrame(wasmSession, init);

  assert.equal(wasmSession.run(wasmF, 20), jsSession.run(jsF, 20));
  assertFramesEqual(jsF, wasmF);
  assert.ok(Object.is(wasmF.states[2], -0)); // -0 bit-exact preservation
  assert.equal(wasmF.states[3], true);
});

test('wasmShards: if, select, local, match, conditional redirect + elapse', () => {
  let id = 0;
  const num = (op, ops) => {
    const r = id++;
    ops.push({ ...op, result: r, type: { kind: 'number' } });
    return r;
  };

  // Block 0: local, match, if + conditional redirect
  const ops0 = [];
  const loc = 100;
  ops0.push({
    kind: 'local',
    local: loc,
    type: { kind: 'number' },
    initial: num({ kind: 'constant', constant: { kind: 'number', value: 1 } }, ops0),
  });
  const x = num({ kind: 'read', resource: 'state', name: 'x' }, ops0);
  const flag = id++;
  ops0.push({
    kind: 'read',
    resource: 'state',
    name: 'flag',
    result: flag,
    type: { kind: 'bool' },
  });
  const sel = num(
    {
      kind: 'select',
      condition: flag,
      yes: {
        type: { kind: 'number' },
        body: {
          operations: [
            { kind: 'localWrite', local: loc, value: 0 },
            {
              kind: 'constant',
              constant: { kind: 'number', value: 10 },
              result: 800,
              type: { kind: 'number' },
            },
            { kind: 'yield', value: 800 },
          ],
        },
      },
      no: {
        type: { kind: 'number' },
        body: {
          operations: [
            {
              kind: 'constant',
              constant: { kind: 'number', value: 20 },
              result: 801,
              type: { kind: 'number' },
            },
            { kind: 'yield', value: 801 },
          ],
        },
      },
    },
    ops0,
  );
  ops0.push({
    kind: 'match',
    value: x,
    arms: [
      {
        pattern: { kind: 'number', value: 2 },
        body: {
          operations: [
            {
              kind: 'localWrite',
              local: loc,
              value: num({ kind: 'constant', constant: { kind: 'number', value: 99 } }, ops0),
            },
            {
              kind: 'redirect',
              target: num({ kind: 'constant', constant: { kind: 'number', value: 2 } }, ops0),
              delay: num({ kind: 'constant', constant: { kind: 'number', value: 5 } }, ops0),
            },
          ],
        },
      },
    ],
    otherwise: {
      operations: [{ kind: 'localWrite', local: loc, value: sel }],
    },
  });
  const lr = num({ kind: 'localRead', local: loc }, ops0);
  ops0.push({ kind: 'write', name: 'acc', value: lr });
  ops0.push({
    kind: 'elapse',
    duration: num({ kind: 'constant', constant: { kind: 'number', value: 10 } }, ops0),
  });

  // Block 1 -> 0
  const ops1 = [
    {
      kind: 'constant',
      constant: { kind: 'number', value: 10 },
      result: 900,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 900 },
  ];
  // Block 2 -> 0
  const ops2 = [
    {
      kind: 'constant',
      constant: { kind: 'number', value: 10 },
      result: 901,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 901 },
  ];

  const { jsSession, wasmSession } = createSessionHarness({}, [
    { pc: 0, nextPc: 1, body: { operations: ops0 } },
    { pc: 1, nextPc: 0, body: { operations: ops1 } },
    { pc: 2, nextPc: 0, body: { operations: ops2 } },
  ]);

  // Path 1: match redirects
  const js1 = makeFrame(jsSession, [0, 2, 0, false, 0, 0, 0, 100, false]);
  const w1 = makeFrame(wasmSession, [0, 2, 0, false, 0, 0, 0, 100, false]);
  assert.equal(wasmSession.run(w1, 15), jsSession.run(js1, 15));
  assertFramesEqual(js1, w1);

  // Path 2: normal sel + fallthrough + elapse
  const js2 = makeFrame(jsSession, [0, 5, 0, true, 0, 0, 0, 100, false]);
  const w2 = makeFrame(wasmSession, [0, 5, 0, true, 0, 0, 0, 100, false]);
  assert.equal(wasmSession.run(w2, 25), jsSession.run(js2, 25));
  assertFramesEqual(js2, w2);
});

test('wasmShards: memory load/store, barriers, pin resistor cache, exception commit parity', () => {
  const ops0 = [
    { kind: 'read', resource: 'state', name: 'x', result: 0, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 4 },
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'store32le', memory: { kind: 'memory', name: 'ram' }, offset: 1, value: 0 },
    {
      kind: 'load32le',
      memory: { kind: 'memory', name: 'ram' },
      offset: 1,
      result: 2,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'acc', value: 2 },
    // resistor + select + writeIntent
    { kind: 'read', resource: 'state', name: 'flag', result: 3, type: { kind: 'bool' } },
    {
      kind: 'select',
      condition: 3,
      result: 4,
      type: { kind: 'intent' },
      yes: {
        type: { kind: 'intent' },
        body: {
          operations: [
            {
              kind: 'constant',
              constant: { kind: 'number', value: 50 },
              result: 10,
              type: { kind: 'number' },
            },
            {
              kind: 'resistor',
              to: { kind: 'pin', name: 'p0' },
              resistance: 10,
              result: 11,
              type: { kind: 'intent' },
            },
            { kind: 'combineIntents', values: [11], result: 12, type: { kind: 'intent' } },
            { kind: 'yield', value: 12 },
          ],
        },
      },
      no: {
        type: { kind: 'intent' },
        body: {
          operations: [
            { kind: 'combineIntents', values: [], result: 13, type: { kind: 'intent' } },
            { kind: 'yield', value: 13 },
          ],
        },
      },
    },
    { kind: 'writeIntent', pin: { kind: 'pin', name: 'p0' }, value: 4 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 10 },
      result: 5,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 5 },
  ];
  const ops1 = [
    { kind: 'read', resource: 'state', name: 'cnt', result: 0, type: { kind: 'number' } },
    // Out-of-bounds read when cnt < 0, preceded by state write to test try/finally state commit!
    {
      kind: 'constant',
      constant: { kind: 'number', value: 77 },
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'y', value: 1 },
    {
      kind: 'load8',
      memory: { kind: 'memory', name: 'ram' },
      offset: 0,
      result: 2,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'acc', value: 2 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 10 },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 3 },
  ];

  const { jsSession, wasmSession } = createSessionHarness({ blockedStates: new Set(['y']) }, [
    { pc: 0, nextPc: 1, body: { operations: ops0 } },
    { pc: 1, nextPc: 0, body: { operations: ops1 } },
  ]);

  // Normal execution + observer barrier (y in BS -> publishPending -> invalidated after block 1!)
  const jsLog = [];
  const wLog = [];
  const jsF = makeFrame(jsSession, [0, 0x12345678, 0, true, 0, 4, 0, 100, false], jsLog);
  const wasmF = makeFrame(wasmSession, [0, 0x12345678, 0, true, 0, 4, 0, 100, false], wLog);
  jsF.blockedStates[0] = 1 << 2; // 'y'
  wasmF.blockedStates[0] = 1 << 2;

  assert.equal(wasmSession.run(wasmF, 50), jsSession.run(jsF, 50));
  assertFramesEqual(jsF, wasmF);
  assert.deepEqual(wLog, jsLog);

  // Exception parity: negative offset throws RangeError, dirty `y=77` & `pc=0` & `time=10` committed
  const jsErrF = makeFrame(jsSession, [1, 0, 0, true, 0, -1, 0, 100, false]);
  const wErrF = makeFrame(wasmSession, [1, 0, 0, true, 0, -1, 0, 100, false]);
  assert.throws(() => jsSession.run(jsErrF, 50), RangeError);
  assert.throws(() => wasmSession.run(wErrF, 50), RangeError);
  assertFramesEqual(jsErrF, wErrF);
});

test('wasmShards: guarded helper fast-path & slow-path + delayLoops + mixed shard fallback', () => {
  const functions = new Map([
    [
      'tickCheck',
      {
        kind: 'function',
        name: 'tickCheck',
        pure: false,
        params: [{ name: 'dt', type: { kind: 'number' } }],
        returns: { kind: 'number' },
        body: {
          operations: [
            { kind: 'parameter', index: 0, result: 0, type: { kind: 'number' } },
            {
              kind: 'read',
              resource: 'state',
              name: 'tickState',
              result: 1,
              type: { kind: 'number' },
            },
            {
              kind: 'binary',
              operator: 'add',
              left: 1,
              right: 0,
              result: 2,
              type: { kind: 'number' },
            },
            {
              kind: 'read',
              resource: 'state',
              name: 'tickPeriod',
              result: 3,
              type: { kind: 'number' },
            },
            {
              kind: 'binary',
              operator: 'greaterThanOrEqual',
              left: 2,
              right: 3,
              result: 4,
              type: { kind: 'bool' },
            },
            {
              kind: 'if',
              condition: 4,
              yes: {
                operations: [
                  { kind: 'write', name: 'tickState', value: 2 },
                  {
                    kind: 'read',
                    resource: 'state',
                    name: 'acc',
                    result: 5,
                    type: { kind: 'number' },
                  },
                  {
                    kind: 'constant',
                    constant: { kind: 'number', value: 1 },
                    result: 6,
                    type: { kind: 'number' },
                  },
                  {
                    kind: 'binary',
                    operator: 'add',
                    left: 5,
                    right: 6,
                    result: 7,
                    type: { kind: 'number' },
                  },
                  { kind: 'write', name: 'acc', value: 7 },
                  { kind: 'returnValue', value: 2 },
                ],
              },
            },
            { kind: 'returnValue', value: 2 },
          ],
        },
      },
    ],
  ]);

  // Block 0 (eligible, calls guarded helper) -> 1 -> 2 (ineligible due to send, mixed shard) -> 0
  const ops0 = [
    {
      kind: 'constant',
      constant: { kind: 'number', value: 30 },
      result: 0,
      type: { kind: 'number' },
    },
    {
      kind: 'callValue',
      name: 'tickCheck',
      args: [{ kind: 'value', value: 0 }],
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'tickState', value: 1 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 10 },
      result: 2,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 2 },
  ];
  // Block 1 (delay loop!) -> 2
  const ops1 = [
    { kind: 'read', resource: 'state', name: 'cnt', result: 0, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 1 },
      result: 1,
      type: { kind: 'number' },
    },
    {
      kind: 'binary',
      operator: 'subtract',
      left: 0,
      right: 1,
      result: 2,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'cnt', value: 2 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 10 },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 3 },
  ];
  // Block 2 (ineligible in Wasm: send, falls back cleanly to JS stepShard) -> 0
  const ops2 = [
    {
      kind: 'constant',
      constant: { kind: 'number', value: 9 },
      result: 0,
      type: { kind: 'number' },
    },
    { kind: 'send', channel: 'tx', value: 0 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 10 },
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 1 },
  ];

  const delayLoops = new Map([[1, { counter: 5, cycles: 10 }]]);
  const { jsSession, wasmSession } = createSessionHarness(
    { delayLoops },
    [
      { pc: 0, nextPc: 1, body: { operations: ops0 } },
      { pc: 1, nextPc: 2, body: { operations: ops1 } },
      { pc: 2, nextPc: 0, body: { operations: ops2 } },
    ],
    functions,
  );

  const jsLog = [];
  const wLog = [];
  const init = [0, 0, 0, false, 0, 5, 0, 50, false];
  const jsF = makeFrame(jsSession, init, jsLog);
  const wF = makeFrame(wasmSession, init, wLog);

  // Step through multiple rounds across deadline splits and resume
  assert.equal(wasmSession.run(wF, 85), jsSession.run(jsF, 85));
  assertFramesEqual(jsF, wF);
  assert.deepEqual(wLog, jsLog);

  assert.equal(wasmSession.run(wF, 200), jsSession.run(jsF, 200));
  assertFramesEqual(jsF, wF);
  assert.deepEqual(wLog, jsLog);
});

test('wasmShards: settleFused fast path skips publishCheckpoint and const-mem loads refresh across checkpoints', () => {
  const cleanOps0 = [
    { kind: 'read', resource: 'state', name: 'flag', result: 0, type: { kind: 'bool' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 50 },
      result: 1,
      type: { kind: 'number' },
    },
    {
      kind: 'resistor',
      to: { kind: 'pin', name: 'p0' },
      resistance: 1,
      result: 2,
      type: { kind: 'intent' },
    },
    { kind: 'combineIntents', values: [], result: 3, type: { kind: 'intent' } },
    {
      kind: 'select',
      condition: 0,
      result: 4,
      type: { kind: 'intent' },
      yes: { type: { kind: 'intent' }, body: { operations: [{ kind: 'yield', value: 2 }] } },
      no: { type: { kind: 'intent' }, body: { operations: [{ kind: 'yield', value: 3 }] } },
    },
    { kind: 'writeIntent', pin: { kind: 'pin', name: 'p0' }, value: 4 },
    { kind: 'unary', operator: 'not', value: 0, result: 5, type: { kind: 'bool' } },
    { kind: 'write', name: 'flag', value: 5 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 10 },
      result: 6,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 6 },
  ];
  const ops1 = [
    {
      kind: 'constant',
      constant: { kind: 'number', value: 4 },
      result: 0,
      type: { kind: 'number' },
    },
    {
      kind: 'load32le',
      memory: { kind: 'memory', name: 'ram' },
      offset: 0,
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'read', resource: 'state', name: 'acc', result: 2, type: { kind: 'number' } },
    { kind: 'binary', operator: 'add', left: 2, right: 1, result: 3, type: { kind: 'number' } },
    { kind: 'write', name: 'acc', value: 3 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 10 },
      result: 4,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 4 },
  ];

  const { jsSession, wasmSession } = createSessionHarness(
    {
      memoryLengths: new Map([
        ['ram', 64],
        ['code', 64],
      ]),
    },
    [
      { pc: 0, nextPc: 1, body: { operations: cleanOps0 } },
      { pc: 1, nextPc: 0, body: { operations: ops1 } },
    ],
  );

  const setupFused = (session) => {
    const log = [];
    const f = makeFrame(session, [0, 0, 0, true, 0, 0, 0, 100, false], log);
    f.memories[0][4] = 10;
    let publishes = 0;
    const origWritePin = f.writePinIntent;
    f.writePinIntent = (pinIndex, value, deferSample, singleWrite) => {
      origWritePin(pinIndex, value, deferSample, singleWrite);
      f.fusedPending = true;
    };
    const origSettle = f.settleFused;
    f.settleFused = (time) => {
      const ok = origSettle(time);
      // After second fused settle, mutate unwritten const mem[4] to test reload after finishCheckpoint/pauseInline!
      if (time === 20) f.memories[0][4] = 25;
      return ok;
    };
    f.publishCheckpoint = () => {
      publishes++;
      log.push(['publishCheckpoint', f.time]);
      return true;
    };
    return { f, log, getPublishes: () => publishes };
  };

  const js = setupFused(jsSession);
  const w = setupFused(wasmSession);
  assert.equal(wasmSession.run(w.f, 45), jsSession.run(js.f, 45));
  assertFramesEqual(js.f, w.f);
  assert.deepEqual(w.log, js.log);
  assert.equal(w.getPublishes(), 0);
  assert.equal(js.getPublishes(), 0);
});

test('wasmShards: written constMemLoads coherency across store8, overlapping store16le, and non-host helper', () => {
  const functions = new Map([
    [
      'pokeRam4',
      {
        kind: 'function',
        name: 'pokeRam4',
        pure: false,
        params: [{ name: 'v', type: { kind: 'number' } }],
        body: {
          operations: [
            { kind: 'parameter', index: 0, result: 0, type: { kind: 'number' } },
            {
              kind: 'constant',
              constant: { kind: 'number', value: 4 },
              result: 1,
              type: { kind: 'number' },
            },
            { kind: 'store8', memory: { kind: 'memory', name: 'ram' }, offset: 1, value: 0 },
            { kind: 'return' },
          ],
        },
      },
    ],
  ]);

  const cleanOps0 = [
    {
      kind: 'constant',
      constant: { kind: 'number', value: 4 },
      result: 0,
      type: { kind: 'number' },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 3 },
      result: 1,
      type: { kind: 'number' },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 0x2a },
      result: 2,
      type: { kind: 'number' },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 0xabcd },
      result: 3,
      type: { kind: 'number' },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 0x7f },
      result: 4,
      type: { kind: 'number' },
    },
    {
      kind: 'load8',
      memory: { kind: 'memory', name: 'ram' },
      offset: 0,
      result: 5,
      type: { kind: 'number' },
    },
    { kind: 'store8', memory: { kind: 'memory', name: 'ram' }, offset: 0, value: 2 },
    {
      kind: 'load8',
      memory: { kind: 'memory', name: 'ram' },
      offset: 0,
      result: 6,
      type: { kind: 'number' },
    },
    { kind: 'store16le', memory: { kind: 'memory', name: 'ram' }, offset: 1, value: 3 },
    {
      kind: 'load8',
      memory: { kind: 'memory', name: 'ram' },
      offset: 0,
      result: 7,
      type: { kind: 'number' },
    },
    { kind: 'call', name: 'pokeRam4', args: [{ kind: 'value', value: 4 }] },
    {
      kind: 'load8',
      memory: { kind: 'memory', name: 'ram' },
      offset: 0,
      result: 8,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 5, right: 6, result: 9, type: { kind: 'number' } },
    { kind: 'binary', operator: 'add', left: 9, right: 7, result: 10, type: { kind: 'number' } },
    { kind: 'binary', operator: 'add', left: 10, right: 8, result: 11, type: { kind: 'number' } },
    { kind: 'write', name: 'acc', value: 11 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 10 },
      result: 12,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 12 },
  ];
  const ops1 = [
    {
      kind: 'constant',
      constant: { kind: 'number', value: 4 },
      result: 0,
      type: { kind: 'number' },
    },
    {
      kind: 'load8',
      memory: { kind: 'memory', name: 'ram' },
      offset: 0,
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'x', value: 1 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 10 },
      result: 2,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 2 },
  ];

  const { jsSession, wasmSession } = createSessionHarness(
    {
      memoryLengths: new Map([
        ['ram', 64],
        ['code', 64],
      ]),
    },
    [
      { pc: 0, nextPc: 1, body: { operations: cleanOps0 } },
      { pc: 1, nextPc: 0, body: { operations: ops1 } },
    ],
    functions,
  );

  const init = [0, 0, 0, false, 0, 0, 0, 100, false];
  const jsF = makeFrame(jsSession, init);
  const wF = makeFrame(wasmSession, init);
  jsF.memories[0][4] = 9;
  wF.memories[0][4] = 9;

  assert.equal(wasmSession.run(wF, 20), jsSession.run(jsF, 20));
  assertFramesEqual(jsF, wF);
  // 9 + 0x2a (42) + 0xab (171) + 0x7f (127) = 349, x = 0x7f (127)
  assert.equal(wF.states[4], 9 + 0x2a + 0xab + 0x7f);
  assert.equal(wF.states[1], 0x7f);
});

test('wasmShards: hot-path $exit_flush unwind commits dirty number/bool state, pc, and time on throw', () => {
  const ops0 = [
    {
      kind: 'constant',
      constant: { kind: 'number', value: 123 },
      result: 0,
      type: { kind: 'number' },
    },
    {
      kind: 'constant',
      constant: { kind: 'bool', value: false },
      result: 1,
      type: { kind: 'bool' },
    },
    { kind: 'write', name: 'x', value: 0 },
    { kind: 'write', name: 'flag', value: 1 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 1 },
      result: 2,
      type: { kind: 'number' },
    },
    {
      kind: 'resistor',
      to: { kind: 'pin', name: 'p0' },
      resistance: 2,
      result: 3,
      type: { kind: 'intent' },
    },
    { kind: 'writeIntent', pin: { kind: 'pin', name: 'p0' }, value: 3 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 10 },
      result: 4,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 4 },
  ];
  const ops1 = [
    { kind: 'read', resource: 'state', name: 'cnt', result: 0, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 77 },
      result: 1,
      type: { kind: 'number' },
    },
    {
      kind: 'constant',
      constant: { kind: 'bool', value: true },
      result: 2,
      type: { kind: 'bool' },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 99 },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'y', value: 1 },
    { kind: 'write', name: 'flag', value: 2 },
    { kind: 'store8', memory: { kind: 'memory', name: 'ram' }, offset: 0, value: 3 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 10 },
      result: 4,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 4 },
  ];

  const { jsSession, wasmSession } = createSessionHarness({}, [
    { pc: 0, nextPc: 1, body: { operations: ops0 } },
    { pc: 1, nextPc: 0, body: { operations: ops1 } },
  ]);

  // Case A: throw inside writePinIntent (writePinFast)
  const jsPin = makeFrame(jsSession, [0, 0, 0, true, 0, 0, 0, 100, false]);
  const wPin = makeFrame(wasmSession, [0, 0, 0, true, 0, 0, 0, 100, false]);
  jsPin.writePinIntent = () => {
    throw new Error('boom-pin');
  };
  wPin.writePinIntent = () => {
    throw new Error('boom-pin');
  };
  assert.throws(() => jsSession.run(jsPin, 30), /boom-pin/);
  assert.throws(() => wasmSession.run(wPin, 30), /boom-pin/);
  assertFramesEqual(jsPin, wPin);

  // Case B: throw inside settleFused (settleFusedFast)
  const makeSettleFail = (session) => {
    const f = makeFrame(session, [0, 0, 0, true, 0, 0, 0, 100, false]);
    const orig = f.writePinIntent;
    f.writePinIntent = (pinIdx, val, defer, single) => {
      orig(pinIdx, val, defer, single);
      f.fusedPending = true;
    };
    f.settleFused = () => {
      throw new Error('boom-settle');
    };
    return f;
  };
  const jsSettle = makeSettleFail(jsSession);
  const wSettle = makeSettleFail(wasmSession);
  assert.throws(() => jsSession.run(jsSettle, 30), /boom-settle/);
  assert.throws(() => wasmSession.run(wSettle, 30), /boom-settle/);
  assertFramesEqual(jsSettle, wSettle);

  // Case C: throw inside memStore (out-of-bounds offset) on pc = 1
  const jsMem = makeFrame(jsSession, [1, 0, 0, false, 0, -1, 0, 100, false]);
  const wMem = makeFrame(wasmSession, [1, 0, 0, false, 0, -1, 0, 100, false]);
  assert.throws(() => jsSession.run(jsMem, 30), RangeError);
  assert.throws(() => wasmSession.run(wMem, 30), RangeError);
  assertFramesEqual(jsMem, wMem);
});
