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
  const effectiveMemDirty = (f) =>
    f.wasmMemoryDirty === undefined
      ? f.memoryDirty
      : f.memoryDirty.map((w, i) => w | (f.wasmMemoryDirty[i] ?? 0));
  assert.deepEqual(effectiveMemDirty(wasmF), effectiveMemDirty(jsF));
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

test('wasmShards: hot-edge shadow-inlining, shadow eviction on mutation, and standalone cold promotion match JS parity', () => {
  const incX = (delta) => [
    { kind: 'read', resource: 'state', name: 'x', result: 0, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: delta },
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    { kind: 'write', name: 'x', value: 2 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 5 },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 3 },
  ];
  const incAcc = (delta) => [
    { kind: 'read', resource: 'state', name: 'acc', result: 0, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: delta },
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    { kind: 'write', name: 'acc', value: 2 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 5 },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 3 },
  ];

  // Build 28 instructions so staged cold entries flush into a cold non-looping JS shard
  // (pcs 200..225), alongside a looping hot caller shard (pc 0 -> 1 -> 200 -> 201 -> 0).
  const instructions = [
    { pc: 0, nextPc: 1, body: { operations: incX(1) } },
    { pc: 1, nextPc: 200, body: { operations: incX(2) } },
    { pc: 200, nextPc: 201, body: { operations: incAcc(1) } },
    { pc: 201, nextPc: 0, body: { operations: incX(3) } },
  ];
  for (let i = 0; i < 24; i++) {
    instructions.push({ pc: 300 + i, nextPc: 301 + i, body: { operations: incX(1) } });
  }

  const binding = {
    deferShardPacking: true,
    shardSize: 64,
    codeMemories: new Set(['code']),
    memoryLengths: new Map([
      ['ram', 64],
      ['code', 64],
    ]),
  };
  const { jsSession, wasmSession } = createSessionHarness(binding);
  for (const inst of instructions) {
    jsSession.add([inst]);
    wasmSession.add([inst]);
  }

  const jsF = makeFrame(jsSession);
  const wasmF = makeFrame(wasmSession);
  // First 200ps warms staging; continuing to 3600ps crosses WASM_EDGE_INLINE_THRESHOLD (64)
  // and standalone cold promotion (WASM_COLD_PROMOTE_HITS = 128).
  for (let d = 200; d <= 3600; d += 200) {
    assert.equal(wasmSession.run(wasmF, d), jsSession.run(jsF, d));
  }
  assertFramesEqual(jsF, wasmF);
  assert.equal(wasmF.states[1] > 500, true);
  assert.equal(wasmF.states[4] >= 90, true);

  // Mutate callee pc=200 (incAcc 1 -> incAcc 10): shadow copy inside caller shard must evict immediately
  const updated200 = { pc: 200, nextPc: 201, body: { operations: incAcc(10) } };
  jsSession.add([updated200]);
  wasmSession.add([updated200]);
  assert.equal(wasmSession.run(wasmF, 4000), jsSession.run(jsF, 4000));
  assertFramesEqual(jsF, wasmF);

  // Standalone cold non-looping shard (pc 500->501->500, reaches >128 runs across slices)
  const standalone = [
    { pc: 500, nextPc: 501, body: { operations: incAcc(2) } },
    { pc: 501, nextPc: 500, body: { operations: incX(4) } },
  ];
  for (const inst of standalone) {
    jsSession.add([inst]);
    wasmSession.add([inst]);
  }
  const jsStandaloneF = makeFrame(jsSession, [500, 0, 0, false, 0, 0, 0, 0, false]);
  const wStandaloneF = makeFrame(wasmSession, [500, 0, 0, false, 0, 0, 0, 0, false]);
  for (let d = 100; d <= 3000; d += 100) {
    assert.equal(wasmSession.run(wStandaloneF, d), jsSession.run(jsStandaloneF, d));
  }
  assertFramesEqual(jsStandaloneF, wStandaloneF);
  assert.equal(wStandaloneF.states[4] >= 140, true);
});

test('wasmShards: immutable code const-mem stays cached while mutable ram reloads across checkpoints', () => {
  const ops = [
    {
      kind: 'constant',
      constant: { kind: 'number', value: 4 },
      result: 0,
      type: { kind: 'number' },
    },
    {
      kind: 'load32le',
      memory: { kind: 'memory', name: 'code' },
      offset: 0,
      result: 1,
      type: { kind: 'number' },
    },
    {
      kind: 'load32le',
      memory: { kind: 'memory', name: 'ram' },
      offset: 0,
      result: 2,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 1, right: 2, result: 3, type: { kind: 'number' } },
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
      codeMemories: new Set(['code']),
      memoryLengths: new Map([
        ['ram', 64],
        ['code', 64],
      ]),
    },
    [{ pc: 0, nextPc: 0, body: { operations: ops } }],
  );

  const jsF = makeFrame(jsSession);
  const wasmF = makeFrame(wasmSession);
  new DataView(jsF.memories[1].buffer).setUint32(4, 100, true);
  new DataView(wasmF.memories[1].buffer).setUint32(4, 100, true);
  new DataView(jsF.memories[0].buffer).setUint32(4, 5, true);
  new DataView(wasmF.memories[0].buffer).setUint32(4, 5, true);

  assert.equal(wasmSession.run(wasmF, 10), jsSession.run(jsF, 10));
  assert.equal(wasmF.states[4], 105);

  // Mutate ram between slices: mutable non-code const-mem must refresh cleanly
  new DataView(jsF.memories[0].buffer).setUint32(4, 25, true);
  new DataView(wasmF.memories[0].buffer).setUint32(4, 25, true);
  assert.equal(wasmSession.run(wasmF, 20), jsSession.run(jsF, 20));
  assert.equal(wasmF.states[4], 125);
  assertFramesEqual(jsF, wasmF);
});

test('wasmShards: multiple Wasm shards on one DirectJitFrame share frame.resistors as wasmBridge shardKey', () => {
  const stepOps = (targetPc, resistance) => [
    { kind: 'read', resource: 'state', name: 'x', result: 0, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 1 },
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    { kind: 'write', name: 'x', value: 2 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: targetPc },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'pc', value: 3 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: resistance },
      result: 4,
      type: { kind: 'number' },
    },
    {
      kind: 'resistor',
      to: { kind: 'pin', name: 'vdd' },
      resistance: 4,
      result: 5,
      type: { kind: 'intent' },
    },
    { kind: 'writeIntent', pin: { kind: 'pin', name: 'p0' }, value: 5 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 6,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 6 },
  ];

  const seenSyncKeys = new Set();
  const seenLearnKeys = new Set();
  const wasmBridge = {
    syncIn(_frame, shardKey) {
      seenSyncKeys.add(shardKey);
      return true;
    },
    flushOut() {},
    takePendingError() {
      return { hasError: false, error: undefined };
    },
    learnPinHandle(_pinIdx, _handle, _intentObj, shardKey) {
      seenLearnKeys.add(shardKey);
    },
    writePinWasm() {
      // Return 2 so Wasm falls through to writePinFast which invokes learnPinHandle.
      return 2;
    },
    settleFusedWasm() {
      return 1;
    },
  };

  // shardSize: 1 forces two independent Wasm shards (pc=0 self-loop metadata, pc=1 self-loop metadata)
  // that bounce between each other via write('pc', ...).
  const instructions = [
    { pc: 0, nextPc: 0, body: { operations: stepOps(1, 10) } },
    { pc: 1, nextPc: 1, body: { operations: stepOps(0, 20) } },
  ];
  const { jsSession, wasmSession } = createSessionHarness(
    { shardSize: 1, wasmBridge },
    instructions,
  );
  assert.equal(wasmSession.shardCount, 2);

  const jsF = makeFrame(jsSession);
  const wasmF = makeFrame(wasmSession);
  assert.equal(wasmSession.run(wasmF, 20), jsSession.run(jsF, 20));
  assert.equal(wasmF.states[1], 10);
  assertFramesEqual(jsF, wasmF);
  assert.equal(seenSyncKeys.size, 1);
  assert.equal(seenSyncKeys.has(wasmF.resistors), true);
  assert.equal(seenLearnKeys.size, 1);
  assert.equal(seenLearnKeys.has(wasmF.resistors), true);
});

test('wasmShards: hot loop-less shard in deferShardPacking mode promotes to Wasm at hit threshold', () => {
  const stepTo = (targetPc, stateName) => [
    { kind: 'read', resource: 'state', name: stateName, result: 0, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 1 },
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    { kind: 'write', name: stateName, value: 2 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: targetPc },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'pc', value: 3 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 4,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 4 },
  ];

  let syncCalls = 0;
  const wasmBridge = {
    syncIn() {
      syncCalls++;
      return false;
    },
    flushOut() {},
    takePendingError() {
      return { hasError: false, error: undefined };
    },
    learnPinHandle() {},
    writePinWasm() {
      return 2;
    },
    settleFusedWasm() {
      return 1;
    },
  };

  // Both pc=0 and pc=1 reach STAGING_HOT_THRESHOLD, packing into a hot shard without a static
  // nextPc loop (nextPc=999), while actually bouncing 0 <-> 1 dynamically.
  const { jsSession, wasmSession } = createSessionHarness(
    { deferShardPacking: true, shardSize: 64, wasmBridge },
    [
      { pc: 0, nextPc: 999, body: { operations: stepTo(1, 'x') } },
      { pc: 1, nextPc: 999, body: { operations: stepTo(0, 'acc') } },
    ],
  );

  const jsF = makeFrame(jsSession);
  const wasmF = makeFrame(wasmSession);
  // Warm past staging hot packing into the loop-less hot JS shard, staying below 128 shard entries.
  for (let d = 10; d <= 100; d += 10) {
    assert.equal(wasmSession.run(wasmF, d), jsSession.run(jsF, d));
  }
  assert.equal(syncCalls, 0);

  // Crossing WASM_COLD_PROMOTE_HITS (128) shard entries promotes the hot loop-less shard to Wasm.
  for (let d = 110; d <= 2000; d += 10) {
    assert.equal(wasmSession.run(wasmF, d), jsSession.run(jsF, d));
  }
  assert.equal(syncCalls > 0, true);
  assertFramesEqual(jsF, wasmF);
});

test('wasmShards: flushOut defers across Wasm->Wasm hops and flushes on deadline, JS exit, and error', () => {
  const stepOps = (targetPc, resistance) => [
    { kind: 'read', resource: 'state', name: 'x', result: 0, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 1 },
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    { kind: 'write', name: 'x', value: 2 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: targetPc },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'pc', value: 3 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: resistance },
      result: 4,
      type: { kind: 'number' },
    },
    {
      kind: 'resistor',
      to: { kind: 'pin', name: 'vdd' },
      resistance: 4,
      result: 5,
      type: { kind: 'intent' },
    },
    { kind: 'writeIntent', pin: { kind: 'pin', name: 'p0' }, value: 5 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 6,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 6 },
  ];

  let flushCalls = 0;
  let pendingErr = false;
  const wasmBridge = {
    syncIn() {
      return true;
    },
    flushOut() {
      flushCalls++;
    },
    takePendingError() {
      if (pendingErr) {
        pendingErr = false;
        return { hasError: true, error: new RangeError('bridge-boom') };
      }
      return { hasError: false, error: undefined };
    },
    learnPinHandle() {},
    writePinWasm() {
      return 0;
    },
    settleFusedWasm() {
      return 0;
    },
  };

  // Two Wasm shards hopping pc 0 <-> pc 1 across 20ps (10 hops total).
  const cache = compileDirectJit.createCache();
  const session = compileDirectJit.createSession(
    {
      states: new Map([
        ['pc', 0],
        ['x', 1],
        ['y', 2],
        ['flag', 3],
        ['acc', 4],
        ['cnt', 5],
        ['tickState', 6],
        ['tickPeriod', 7],
        ['tickActive', 8],
      ]),
      memories: new Map([
        ['ram', 0],
        ['code', 1],
      ]),
      pins: new Map([
        ['p0', 0],
        ['p1', 1],
        ['vdd', 2],
      ]),
      pc: { name: 'pc', index: 0 },
      host: true,
      split: true,
      shardSize: 1,
      wasmShards: true,
      wasmBridge,
    },
    cache,
  );
  session.add([
    { pc: 0, nextPc: 0, body: { operations: stepOps(1, 10) } },
    { pc: 1, nextPc: 1, body: { operations: stepOps(0, 20) } },
  ]);
  assert.equal(session.shardCount, 2);

  // Case 1: 10 Wasm->Wasm hops flush only at deadline (0 flushes on intermediate hops).
  const f1 = makeFrame(session);
  flushCalls = 0;
  assert.equal(session.run(f1, 20), 'deadline');
  assert.equal(f1.states[1], 10);
  assert.equal(flushCalls, 2);

  // Even 20 Wasm->Wasm hops within one slice still flush only at deadline (hop-count invariant).
  const f1b = makeFrame(session);
  flushCalls = 0;
  assert.equal(session.run(f1b, 40), 'deadline');
  assert.equal(f1b.states[1], 20);
  assert.equal(flushCalls, 2);

  // Case 2: Exiting from Wasm shard (pc=0) to an untranslated PC (999) triggers flushOut.
  session.add([{ pc: 0, nextPc: 0, body: { operations: stepOps(999, 10) } }]);
  const f2 = makeFrame(session);
  flushCalls = 0;
  assert.equal(session.run(f2, 20), 'untranslated');
  assert.equal(flushCalls >= 1, true);

  // Case 3: Bridge pending error triggers flushOut on unwind.
  session.add([{ pc: 0, nextPc: 0, body: { operations: stepOps(1, 10) } }]);
  const f3 = makeFrame(session);
  flushCalls = 0;
  pendingErr = true;
  assert.throws(() => session.run(f3, 20), /bridge-boom/);
  assert.equal(flushCalls >= 1, true);
});

test('wasmShards: STATE_KIND_U32 promotion, u32 arithmetic/comparisons, zero-copy reads, and invalid-entry fallback', () => {
  // pc=0:
  //   x = (x + 1) >>> 0
  //   cnt = (cnt - 1) >>> 0
  //   if ((y & 0xff) === 0 || (y & 0x80000000) !== 0 || 0x80000000 < x || x >= 0x80000000) {
  //     acc = ((acc + 1) >>> 0)
  //   }
  //   elapse 2
  const ops = [
    { kind: 'read', resource: 'state', name: 'x', result: 0, type: { kind: 'number' } },
    { kind: 'read', resource: 'state', name: 'cnt', result: 1, type: { kind: 'number' } },
    { kind: 'read', resource: 'state', name: 'y', result: 2, type: { kind: 'number' } },
    { kind: 'read', resource: 'state', name: 'acc', result: 3, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 1 },
      result: 4,
      type: { kind: 'number' },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 0 },
      result: 5,
      type: { kind: 'number' },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 0xff },
      result: 6,
      type: { kind: 'number' },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 0x80000000 },
      result: 7,
      type: { kind: 'number' },
    },
    // x = (x + 1) >>> 0
    { kind: 'binary', operator: 'add', left: 0, right: 4, result: 8, type: { kind: 'number' } },
    {
      kind: 'binary',
      operator: 'shiftRightUnsigned',
      left: 8,
      right: 5,
      result: 9,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'x', value: 9 },
    // cnt = (cnt - 1) >>> 0
    {
      kind: 'binary',
      operator: 'subtract',
      left: 1,
      right: 4,
      result: 10,
      type: { kind: 'number' },
    },
    {
      kind: 'binary',
      operator: 'shiftRightUnsigned',
      left: 10,
      right: 5,
      result: 11,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'cnt', value: 11 },
    // (y & 0xff) === 0
    { kind: 'binary', operator: 'bitAnd', left: 2, right: 6, result: 12, type: { kind: 'number' } },
    { kind: 'binary', operator: 'equal', left: 12, right: 5, result: 13, type: { kind: 'bool' } },
    // (y & 0x80000000) !== 0
    { kind: 'binary', operator: 'bitAnd', left: 2, right: 7, result: 14, type: { kind: 'number' } },
    {
      kind: 'binary',
      operator: 'notEqual',
      left: 14,
      right: 5,
      result: 15,
      type: { kind: 'bool' },
    },
    // 0x80000000 < x
    {
      kind: 'binary',
      operator: 'lessThan',
      left: 7,
      right: 9,
      result: 16,
      type: { kind: 'bool' },
    },
    // x >= 0x80000000
    {
      kind: 'binary',
      operator: 'greaterThanOrEqual',
      left: 9,
      right: 7,
      result: 17,
      type: { kind: 'bool' },
    },
    // combine flags via nested if -> increment acc twice or once
    {
      kind: 'if',
      condition: 13,
      yes: {
        operations: [
          {
            kind: 'binary',
            operator: 'add',
            left: 3,
            right: 4,
            result: 18,
            type: { kind: 'number' },
          },
          {
            kind: 'binary',
            operator: 'shiftRightUnsigned',
            left: 18,
            right: 5,
            result: 19,
            type: { kind: 'number' },
          },
          { kind: 'write', name: 'acc', value: 19 },
        ],
      },
    },
    {
      kind: 'if',
      condition: 15,
      yes: {
        operations: [
          { kind: 'read', resource: 'state', name: 'acc', result: 20, type: { kind: 'number' } },
          {
            kind: 'binary',
            operator: 'add',
            left: 20,
            right: 4,
            result: 21,
            type: { kind: 'number' },
          },
          {
            kind: 'binary',
            operator: 'shiftRightUnsigned',
            left: 21,
            right: 5,
            result: 22,
            type: { kind: 'number' },
          },
          { kind: 'write', name: 'acc', value: 22 },
        ],
      },
    },
    {
      kind: 'if',
      condition: 16,
      yes: {
        operations: [
          { kind: 'read', resource: 'state', name: 'acc', result: 23, type: { kind: 'number' } },
          {
            kind: 'binary',
            operator: 'add',
            left: 23,
            right: 4,
            result: 24,
            type: { kind: 'number' },
          },
          {
            kind: 'binary',
            operator: 'shiftRightUnsigned',
            left: 24,
            right: 5,
            result: 25,
            type: { kind: 'number' },
          },
          { kind: 'write', name: 'acc', value: 25 },
        ],
      },
    },
    {
      kind: 'if',
      condition: 17,
      yes: {
        operations: [
          { kind: 'read', resource: 'state', name: 'acc', result: 26, type: { kind: 'number' } },
          {
            kind: 'binary',
            operator: 'add',
            left: 26,
            right: 4,
            result: 27,
            type: { kind: 'number' },
          },
          {
            kind: 'binary',
            operator: 'shiftRightUnsigned',
            left: 27,
            right: 5,
            result: 28,
            type: { kind: 'number' },
          },
          { kind: 'write', name: 'acc', value: 28 },
        ],
      },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 29,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 29 },
  ];

  const { jsSession, wasmSession } = createSessionHarness({}, [
    { pc: 0, nextPc: 0, body: { operations: ops } },
  ]);

  // Wraparound from 0xfffffffe -> 0xffffffff -> 0 -> 1, cnt 1 -> 0 -> 0xffffffff, read-only y=0x80000100
  const jsF = makeFrame(jsSession, [0, 0xfffffffe, 0x80000100, false, 0, 1, 0, 100, false]);
  const wF = makeFrame(wasmSession, [0, 0xfffffffe, 0x80000100, false, 0, 1, 0, 100, false]);
  assert.equal(wasmSession.run(wF, 10), jsSession.run(jsF, 10));
  assert.equal(wF.states[1], 3);
  assert.equal(wF.states[5], 0xfffffffc);
  assertFramesEqual(jsF, wF);

  // Runtime fallback when a STATE_KIND_U32 slot holds non-u32 values (-1, -0, 1.5, 0x1_0000_0000)
  for (const badX of [-1, -0, 1.5, 0x1_0000_0000]) {
    const jf = makeFrame(jsSession, [0, badX, 0, false, 0, 0, 0, 100, false]);
    const wf = makeFrame(wasmSession, [0, badX, 0, false, 0, 0, 0, 100, false]);
    assert.equal(wasmSession.run(wf, 6), jsSession.run(jf, 6));
    assertFramesEqual(jf, wf);
  }
});

test('wasmShards: static fallthrough, direct in-shard back-edge dispatch, and static out-of-shard exit match JS', () => {
  const incOp = (stateName, delta, dur) => [
    { kind: 'read', resource: 'state', name: stateName, result: 0, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: delta },
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    { kind: 'write', name: stateName, value: 2 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: dur },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 3 },
  ];

  // Shard 0: pc 0 -> 1 (fallthrough) -> 2 (fallthrough) -> 0 (direct back-edge via lDispatchIdx).
  // Use shardSize: 3 with pc=10 -> 11 -> 10 in Shard 1 triggered when x reaches threshold or separate entry.
  const instructions = [
    { pc: 0, nextPc: 1, body: { operations: incOp('x', 1, 2) } },
    { pc: 1, nextPc: 2, body: { operations: incOp('y', 2, 2) } },
    {
      pc: 2,
      nextPc: 0,
      body: {
        operations: [
          ...incOp('acc', 3, 2).slice(0, 4),
          { kind: 'read', resource: 'state', name: 'x', result: 4, type: { kind: 'number' } },
          {
            kind: 'constant',
            constant: { kind: 'number', value: 4 },
            result: 5,
            type: { kind: 'number' },
          },
          {
            kind: 'binary',
            operator: 'equal',
            left: 4,
            right: 5,
            result: 6,
            type: { kind: 'bool' },
          },
          {
            kind: 'if',
            condition: 6,
            yes: {
              operations: [
                {
                  kind: 'constant',
                  constant: { kind: 'number', value: 10 },
                  result: 7,
                  type: { kind: 'number' },
                },
                {
                  kind: 'constant',
                  constant: { kind: 'number', value: 2 },
                  result: 8,
                  type: { kind: 'number' },
                },
                { kind: 'redirect', target: 7, delay: 8 },
              ],
            },
          },
          ...incOp('acc', 3, 2).slice(4),
        ],
      },
    },
    { pc: 3, nextPc: 10, body: { operations: incOp('x', 2, 2) } },
    // Shard 1: pc 10 -> 11 -> 12 -> 10 (out-of-shard target from shard 0, static back-edge inside shard 1)
    { pc: 10, nextPc: 11, body: { operations: incOp('cnt', 5, 2) } },
    { pc: 11, nextPc: 12, body: { operations: incOp('x', 10, 2) } },
    { pc: 12, nextPc: 10, body: { operations: incOp('y', 10, 2) } },
  ];

  const { jsSession, wasmSession } = createSessionHarness({ shardSize: 4 }, instructions);
  assert.equal(wasmSession.shardCount, 2);

  const jsF = makeFrame(jsSession);
  const wF = makeFrame(wasmSession);
  assert.equal(wasmSession.run(wF, 40), jsSession.run(jsF, 40));
  assertFramesEqual(jsF, wF);

  // Also test static out-of-shard exit from pc=3 -> pc=10 (no redirect, targetIdx === undefined).
  const jsOut = makeFrame(jsSession, [3, 0, 0, false, 0, 0, 0, 100, false]);
  const wOut = makeFrame(wasmSession, [3, 0, 0, false, 0, 0, 0, 100, false]);
  assert.equal(wasmSession.run(wOut, 20), jsSession.run(jsOut, 20));
  assertFramesEqual(jsOut, wOut);
});

test('wasmShards: STATE_KIND_I32 signed state and STATE_KIND_BITS32 read-only i32/u32 parity without fallback', () => {
  // x: STATE_KIND_I32 (written via bitOr 0x80000000 -> -2147483648, compared < 0 and === -2147483648, tested & 0x80000000)
  // y: STATE_KIND_BITS32 (read-only in shard, consumed strictly by bitAnd/bitOr; accepts both -2130706432 and 0x81000000)
  const ops = [
    { kind: 'read', resource: 'state', name: 'x', result: 0, type: { kind: 'number' } },
    { kind: 'read', resource: 'state', name: 'y', result: 1, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 0x80000000 },
      result: 2,
      type: { kind: 'number' },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: -2147483648 },
      result: 3,
      type: { kind: 'number' },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 0 },
      result: 4,
      type: { kind: 'number' },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 1 },
      result: 5,
      type: { kind: 'number' },
    },
    // nextX = (y & 0x80000000) | x
    { kind: 'binary', operator: 'bitAnd', left: 1, right: 2, result: 6, type: { kind: 'number' } },
    { kind: 'binary', operator: 'bitOr', left: 6, right: 0, result: 7, type: { kind: 'number' } },
    { kind: 'write', name: 'x', value: 7 },
    // signed comparisons on x (negative i32)
    { kind: 'binary', operator: 'lessThan', left: 7, right: 4, result: 8, type: { kind: 'bool' } },
    { kind: 'binary', operator: 'equal', left: 7, right: 3, result: 9, type: { kind: 'bool' } },
    {
      kind: 'if',
      condition: 8,
      yes: {
        operations: [
          { kind: 'read', resource: 'state', name: 'acc', result: 10, type: { kind: 'number' } },
          {
            kind: 'binary',
            operator: 'add',
            left: 10,
            right: 5,
            result: 11,
            type: { kind: 'number' },
          },
          { kind: 'write', name: 'acc', value: 11 },
        ],
      },
    },
    {
      kind: 'if',
      condition: 9,
      yes: {
        operations: [
          { kind: 'read', resource: 'state', name: 'acc', result: 12, type: { kind: 'number' } },
          {
            kind: 'binary',
            operator: 'add',
            left: 12,
            right: 5,
            result: 13,
            type: { kind: 'number' },
          },
          { kind: 'write', name: 'acc', value: 13 },
        ],
      },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 14,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 14 },
  ];

  // Track fallback via an unsupported pc or wrap step? Direct createSessionHarness + parity on negative & unsigned y
  const { jsSession, wasmSession } = createSessionHarness({}, [
    { pc: 0, nextPc: 0, body: { operations: ops } },
  ]);

  // Signed negative i32 y = -2130706432 (matches ARM APSR with N=1)
  const jsSigned = makeFrame(jsSession, [0, 0, -2130706432, false, 0, 0, 0, 100, false]);
  const wSigned = makeFrame(wasmSession, [0, 0, -2130706432, false, 0, 0, 0, 100, false]);
  assert.equal(wasmSession.run(wSigned, 10), jsSession.run(jsSigned, 10));
  assert.equal(wSigned.states[1], -2147483648);
  assert.equal(wSigned.states[4], 10);
  assertFramesEqual(jsSigned, wSigned);

  // Unsigned u32 y = 0x81000000 on same BITS32 state
  const jsUnsigned = makeFrame(jsSession, [0, 0, 0x81000000, false, 0, 0, 0, 100, false]);
  const wUnsigned = makeFrame(wasmSession, [0, 0, 0x81000000, false, 0, 0, 0, 100, false]);
  assert.equal(wasmSession.run(wUnsigned, 10), jsSession.run(jsUnsigned, 10));
  assert.equal(wUnsigned.states[1], -2147483648);
  assert.equal(wUnsigned.states[4], 10);
  assertFramesEqual(jsUnsigned, wUnsigned);
});

test('wasm cached entry analysis handles delay.pending.active inheritance and multi-entry u32 dependency propagation', () => {
  // pc 0: reads bool tickActive (`tickActive` = slot 8), x = (y & 0xff) + 1 (non-concrete unless y is U32!), writes x, elapse 2 -> pc 2
  const ops0 = [
    { kind: 'read', resource: 'state', name: 'tickActive', result: 0, type: { kind: 'bool' } },
    { kind: 'read', resource: 'state', name: 'y', result: 1, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 255 },
      result: 2,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'bitAnd', left: 1, right: 2, result: 3, type: { kind: 'number' } },
    { kind: 'write', name: 'x', value: 3 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 1 },
      result: 4,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 3, right: 4, result: 5, type: { kind: 'number' } },
    { kind: 'write', name: 'y', value: 5 },
    {
      kind: 'if',
      condition: 0,
      yes: {
        operations: [
          {
            kind: 'constant',
            constant: { kind: 'number', value: 10 },
            result: 6,
            type: { kind: 'number' },
          },
          { kind: 'write', name: 'acc', value: 6 },
        ],
      },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 7,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 7 },
  ];
  // pc 2: has delay referencing slot 8 (`tickActive`), does NOT touch tickActive directly; propagates non-int32 `y = acc + 0.5`!
  const ops2 = [
    { kind: 'read', resource: 'state', name: 'acc', result: 0, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 0.5 },
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    { kind: 'write', name: 'y', value: 2 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 3 },
  ];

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
  const sharedBinding = {
    states,
    memories,
    pins,
    pc: { name: 'pc', index: 0 },
    host: true,
    split: true,
    wasmShards: true,
  };
  const sharedJsBinding = { ...sharedBinding, wasmShards: false };
  const delaySpec = {
    counter: 5,
    cycles: 2,
    pending: { state: 6, period: 7, active: 8 },
  };
  const instrs = [
    { pc: 0, nextPc: 2, body: { operations: ops0 } },
    { pc: 2, nextPc: 0, delay: delaySpec, body: { operations: ops2 } },
  ];

  // First session caches entry analysis on sharedBinding; second adds [1] then [0] (matching jsSess2 resume IDs).
  const s1Cache = compileDirectJit.createCache();
  const s1 = compileDirectJit.createSession(sharedBinding, s1Cache);
  s1.add(instrs);

  const s2Cache = compileDirectJit.createCache();
  const s2 = compileDirectJit.createSession(sharedBinding, s2Cache);
  s2.add([instrs[1]]);
  s2.add([instrs[0]]);

  const jsCache = compileDirectJit.createCache();
  const jsSess = compileDirectJit.createSession(sharedJsBinding, jsCache);
  jsSess.add(instrs);

  const jsCache2 = compileDirectJit.createCache();
  const jsSess2 = compileDirectJit.createSession(sharedJsBinding, jsCache2);
  jsSess2.add([instrs[1]]);
  jsSess2.add([instrs[0]]);

  const fJs = makeFrame(jsSess, [0, 0, 5, false, 0, 0, 0, 100, true]);
  const f1 = makeFrame(s1, [0, 0, 5, false, 0, 0, 0, 100, true]);
  const fJs2 = makeFrame(jsSess2, [0, 0, 5, false, 0, 0, 0, 100, true]);
  const f2 = makeFrame(s2, [0, 0, 5, false, 0, 0, 0, 100, true]);

  assert.equal(s1.run(f1, 10), jsSess.run(fJs, 10));
  assert.equal(s2.run(f2, 10), jsSess2.run(fJs2, 10));
  assertFramesEqual(fJs, f1);
  assertFramesEqual(fJs2, f2);
});

test('wasm runtime aligned and unaligned mutable constMemLoads stay coherent across steps and stores', () => {
  const ops = [
    {
      kind: 'constant',
      constant: { kind: 'number', value: 0 },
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
      constant: { kind: 'number', value: 8 },
      result: 2,
      type: { kind: 'number' },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 12 },
      result: 3,
      type: { kind: 'number' },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 15 },
      result: 4,
      type: { kind: 'number' },
    },
    {
      kind: 'load32le',
      memory: { kind: 'memory', name: 'ram' },
      offset: 0,
      result: 5,
      type: { kind: 'number' },
    },
    {
      kind: 'load32le',
      memory: { kind: 'memory', name: 'ram' },
      offset: 1,
      result: 6,
      type: { kind: 'number' },
    },
    {
      kind: 'load32be',
      memory: { kind: 'memory', name: 'ram' },
      offset: 2,
      result: 7,
      type: { kind: 'number' },
    },
    {
      kind: 'load16le',
      memory: { kind: 'memory', name: 'ram' },
      offset: 3,
      result: 8,
      type: { kind: 'number' },
    },
    {
      kind: 'load8',
      memory: { kind: 'memory', name: 'ram' },
      offset: 4,
      result: 9,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 5, right: 6, result: 10, type: { kind: 'number' } },
    { kind: 'binary', operator: 'add', left: 10, right: 7, result: 11, type: { kind: 'number' } },
    { kind: 'binary', operator: 'add', left: 11, right: 8, result: 12, type: { kind: 'number' } },
    { kind: 'binary', operator: 'add', left: 12, right: 9, result: 13, type: { kind: 'number' } },
    { kind: 'write', name: 'acc', value: 13 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 1 },
      result: 14,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 5, right: 14, result: 15, type: { kind: 'number' } },
    { kind: 'store32le', memory: { kind: 'memory', name: 'ram' }, offset: 0, value: 15 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 16,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 16 },
  ];

  const { jsSession, wasmSession } = createSessionHarness(
    {
      memoryLengths: new Map([
        ['ram', 64],
        ['code', 64],
      ]),
      codeMemories: new Set(['code']),
    },
    [{ pc: 0, nextPc: 0, body: { operations: ops } }],
  );

  const initMemory = (ram) => {
    const dv = new DataView(ram.buffer, ram.byteOffset, ram.byteLength);
    dv.setUint32(0, 0x80000010, true);
    dv.setUint32(3, 0x12345678, true);
    dv.setUint32(8, 0x11223344, false);
    dv.setUint16(12, 0xabcd, true);
    ram[15] = 0x7f;
  };

  const jsFrame = makeFrame(jsSession);
  const wFrame = makeFrame(wasmSession);
  initMemory(jsFrame.memories[0]);
  initMemory(wFrame.memories[0]);

  assert.equal(wasmSession.run(wFrame, 6), jsSession.run(jsFrame, 6));
  assertFramesEqual(jsFrame, wFrame);

  // Also test unaligned Uint8Array subarray (byteOffset % 4 !== 0) so Int32Array guard falls back cleanly.
  const rawBuf = new ArrayBuffer(80);
  const unalignedRam = new Uint8Array(rawBuf, 1, 64);
  initMemory(unalignedRam);
  wFrame.memories[0] = unalignedRam;
  wFrame.memoryViews[0] = new DataView(
    unalignedRam.buffer,
    unalignedRam.byteOffset,
    unalignedRam.byteLength,
  );

  const rawJsBuf = new ArrayBuffer(80);
  const unalignedJsRam = new Uint8Array(rawJsBuf, 1, 64);
  initMemory(unalignedJsRam);
  jsFrame.memories[0] = unalignedJsRam;
  jsFrame.memoryViews[0] = new DataView(
    unalignedJsRam.buffer,
    unalignedJsRam.byteOffset,
    unalignedJsRam.byteLength,
  );

  assert.equal(wasmSession.run(wFrame, 12), jsSession.run(jsFrame, 12));
  assertFramesEqual(jsFrame, wFrame);
});

test('wasmShards: outlined writePinFastHelper preserves bridge, fallback, customWriteIntent, select intent, and error parity', () => {
  let writeWasmMode = 0;
  let writeWasmCalls = 0;
  let settleWasmCalls = 0;
  const wasmBridge = {
    syncIn() {
      return true;
    },
    flushOut() {},
    takePendingError() {
      return { hasError: false, error: undefined };
    },
    learnPinHandle() {},
    writePinWasm() {
      writeWasmCalls++;
      return writeWasmMode;
    },
    settleFusedWasm() {
      settleWasmCalls++;
      return 0;
    },
  };

  // Multi-pin loop using both static resistor handle and dynamic select handle across p0 & p1.
  const ops = [
    { kind: 'read', resource: 'state', name: 'x', result: 0, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 1 },
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    { kind: 'write', name: 'x', value: 2 },
    { kind: 'read', resource: 'state', name: 'flag', result: 3, type: { kind: 'bool' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 100 },
      result: 4,
      type: { kind: 'number' },
    },
    {
      kind: 'resistor',
      to: { kind: 'pin', name: 'vdd' },
      resistance: 4,
      result: 5,
      type: { kind: 'intent' },
    },
    { kind: 'writeIntent', pin: { kind: 'pin', name: 'p0' }, value: 5 },
    {
      kind: 'select',
      condition: 3,
      type: { kind: 'intent' },
      yes: {
        type: { kind: 'intent' },
        body: {
          operations: [
            {
              kind: 'constant',
              constant: { kind: 'number', value: 220 },
              result: 6,
              type: { kind: 'number' },
            },
            {
              kind: 'resistor',
              to: { kind: 'pin', name: 'vdd' },
              resistance: 6,
              result: 7,
              type: { kind: 'intent' },
            },
            { kind: 'yield', value: 7 },
          ],
        },
      },
      no: {
        type: { kind: 'intent' },
        body: {
          operations: [
            {
              kind: 'constant',
              constant: { kind: 'number', value: 470 },
              result: 8,
              type: { kind: 'number' },
            },
            {
              kind: 'resistor',
              to: { kind: 'pin', name: 'vdd' },
              resistance: 8,
              result: 9,
              type: { kind: 'intent' },
            },
            { kind: 'yield', value: 9 },
          ],
        },
      },
      result: 10,
    },
    { kind: 'writeIntent', pin: { kind: 'pin', name: 'p1' }, value: 10 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 11,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 11 },
  ];

  const { jsSession, wasmSession } = createSessionHarness({ wasmBridge }, [
    { pc: 0, nextPc: 0, body: { operations: ops } },
  ]);

  // 1) Bridge mode 0 (settled directly) & mode 1 (sets FLAG_FUSED_PENDING -> settleFusedWasm)
  const jsF = makeFrame(jsSession, [0, 0, 0, false, 0, 0, 0, 100, false]);
  const wF = makeFrame(wasmSession, [0, 0, 0, false, 0, 0, 0, 100, false]);
  writeWasmMode = 2; // learn handles on first pass
  assert.equal(wasmSession.run(wF, 2), jsSession.run(jsF, 2));
  assert.equal(wF._writes.length, 2);

  writeWasmMode = 0;
  wF.states[3] = true;
  jsF.states[3] = true;
  assert.equal(wasmSession.run(wF, 6), jsSession.run(jsF, 6));
  assert.equal(writeWasmCalls > 0, true);

  writeWasmMode = 1;
  assert.equal(wasmSession.run(wF, 10), jsSession.run(jsF, 10));
  assert.equal(settleWasmCalls > 0, true);
  assertFramesEqual(jsF, wF);

  // 2) customWriteIntent bypasses Wasm bridge and calls writePinIntent on every write
  const jsC = makeFrame(jsSession, [0, 0, 0, false, 0, 0, 0, 100, false]);
  const wC = makeFrame(wasmSession, [0, 0, 0, false, 0, 0, 0, 100, false]);
  jsC.customWriteIntent = true;
  wC.customWriteIntent = true;
  assert.equal(wasmSession.run(wC, 6), jsSession.run(jsC, 6));
  assert.equal(wC._writes.length, jsC._writes.length);
  assertFramesEqual(jsC, wC);

  // 3) Error propagation from writePinFast unwinds cleanly via $write_pin_helper -> -1 -> $exit_flush
  writeWasmMode = 2; // fall back from writePinWasm -> writePinFast
  const jsErr = makeFrame(jsSession, [0, 0, 0, true, 0, 0, 0, 100, false]);
  const wErr = makeFrame(wasmSession, [0, 0, 0, true, 0, 0, 0, 100, false]);
  const makeThrowingWrite = (orig) => (pinIndex, val, deferSample, singleWrite) => {
    if (pinIndex === 1) throw new RangeError('pin-write-boom');
    return orig(pinIndex, val, deferSample, singleWrite);
  };
  jsErr.writePinIntent = makeThrowingWrite(jsErr.writePinIntent);
  wErr.writePinIntent = makeThrowingWrite(wErr.writePinIntent);
  assert.throws(() => jsSession.run(jsErr, 4), /pin-write-boom/);
  assert.throws(() => wasmSession.run(wErr, 4), /pin-write-boom/);
  assertFramesEqual(jsErr, wErr);
});

test('wasmShards: constant-PC branch dispatch and 1-entry dynamic-PC cache match JS parity', () => {
  // Part A: constant-PC conditional branch loop (4-entry shard: pc 0, 2, 4, 6)
  // pc=0: x = x + 1; if (x < 3) write('pc', 4); (else falls through to nextPc=2); elapse 2
  const constPc0 = [
    { kind: 'read', resource: 'state', name: 'x', result: 0, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 1 },
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    { kind: 'write', name: 'x', value: 2 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 3 },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'lessThan', left: 2, right: 3, result: 4, type: { kind: 'bool' } },
    {
      kind: 'if',
      condition: 4,
      yes: {
        operations: [
          {
            kind: 'constant',
            constant: { kind: 'number', value: 4 },
            result: 5,
            type: { kind: 'number' },
          },
          { kind: 'write', name: 'pc', value: 5 },
        ],
      },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 6,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 6 },
  ];
  // pc=2 (fallthrough when x >= 3): acc = acc + 100; write('pc', 99) (out-of-shard const PC)
  const constPc2 = [
    { kind: 'read', resource: 'state', name: 'acc', result: 0, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 100 },
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    { kind: 'write', name: 'acc', value: 2 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 99 },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'pc', value: 3 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 4,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 4 },
  ];
  // pc=4: acc = acc + 10; write('pc', 0)
  const constPc4 = [
    { kind: 'read', resource: 'state', name: 'acc', result: 0, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 10 },
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    { kind: 'write', name: 'acc', value: 2 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 0 },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'pc', value: 3 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 4,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 4 },
  ];
  // pc=6: extra shard member
  const constPc6 = [
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 0,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 0 },
  ];

  const harnessA = createSessionHarness({}, [
    { pc: 0, nextPc: 2, body: { operations: constPc0 } },
    { pc: 2, nextPc: 4, body: { operations: constPc2 } },
    { pc: 4, nextPc: 6, body: { operations: constPc4 } },
    { pc: 6, nextPc: 0, body: { operations: constPc6 } },
  ]);
  const jsA = makeFrame(harnessA.jsSession, [0, 0, 0, false, 0, 0, 0, 100, false]);
  const wA = makeFrame(harnessA.wasmSession, [0, 0, 0, false, 0, 0, 0, 100, false]);
  assert.equal(harnessA.wasmSession.run(wA, 20), harnessA.jsSession.run(jsA, 20));
  assert.equal(wA.states[0], 99);
  assert.equal(wA.states[4], 120);
  assertFramesEqual(jsA, wA);

  // Part B: 1-entry dynamic-PC cache (`> 2` entries: hits same dynamic target repeatedly, then switches, then NaN check)
  // pc=0: acc = acc + 1; write('pc', 2)
  const dynPc0 = [
    { kind: 'read', resource: 'state', name: 'acc', result: 0, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 1 },
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    { kind: 'write', name: 'acc', value: 2 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'pc', value: 3 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 4,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 4 },
  ];
  // pc=2: x = x + 1; if (x === 3) write('y', 4); write('pc', y)
  const dynPc2 = [
    { kind: 'read', resource: 'state', name: 'x', result: 0, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 1 },
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    { kind: 'write', name: 'x', value: 2 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 3 },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'equal', left: 2, right: 3, result: 4, type: { kind: 'bool' } },
    {
      kind: 'if',
      condition: 4,
      yes: {
        operations: [
          {
            kind: 'constant',
            constant: { kind: 'number', value: 4 },
            result: 5,
            type: { kind: 'number' },
          },
          { kind: 'write', name: 'y', value: 5 },
        ],
      },
    },
    { kind: 'read', resource: 'state', name: 'y', result: 6, type: { kind: 'number' } },
    { kind: 'write', name: 'pc', value: 6 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 7,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 7 },
  ];
  // pc=4: cnt = cnt + 1; write('y', 6); write('pc', 2)
  const dynPc4 = [
    { kind: 'read', resource: 'state', name: 'cnt', result: 0, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 1 },
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    { kind: 'write', name: 'cnt', value: 2 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 6 },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'y', value: 3 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 4,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'pc', value: 4 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 5,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 5 },
  ];
  // pc=6: write('pc', 77) -> out-of-shard
  const dynPc6 = [
    {
      kind: 'constant',
      constant: { kind: 'number', value: 77 },
      result: 0,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'pc', value: 0 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 1 },
  ];

  const harnessB = createSessionHarness({}, [
    { pc: 0, nextPc: 2, body: { operations: dynPc0 } },
    { pc: 2, nextPc: 4, body: { operations: dynPc2 } },
    { pc: 4, nextPc: 6, body: { operations: dynPc4 } },
    { pc: 6, nextPc: 0, body: { operations: dynPc6 } },
  ]);
  const jsB = makeFrame(harnessB.jsSession, [0, 0, 0, false, 0, 0, 0, 100, false]);
  const wB = makeFrame(harnessB.wasmSession, [0, 0, 0, false, 0, 0, 0, 100, false]);
  assert.equal(harnessB.wasmSession.run(wB, 30), harnessB.jsSession.run(jsB, 30));
  assert.equal(wB.states[0], 77);
  assert.equal(wB.states[4], 3); // visited pc=0 three times (1st search + 2 cache hits on y=0)
  assert.equal(wB.states[5], 1); // visited pc=4 once after y switched to 4
  assertFramesEqual(jsB, wB);

  // NaN dynamic PC still triggers checkPc and commits state identically
  const jsNan = makeFrame(harnessB.jsSession, [2, 0, Number.NaN, false, 0, 0, 0, 100, false]);
  const wNan = makeFrame(harnessB.wasmSession, [2, 0, Number.NaN, false, 0, 0, 0, 100, false]);
  assert.throws(() => harnessB.jsSession.run(jsNan, 10));
  assert.throws(() => harnessB.wasmSession.run(wNan, 10));
  assertFramesEqual(jsNan, wNan);
});

test('wasmShards: non-host helper call preserves constant-PC dispatch, static fallthrough, and zero-copy reads', () => {
  const functions = new Map([
    [
      'tickAdvance',
      {
        name: 'tickAdvance',
        params: [{ name: 'delta', type: { kind: 'number' } }],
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
                  {
                    kind: 'constant',
                    constant: { kind: 'number', value: 0 },
                    result: 5,
                    type: { kind: 'number' },
                  },
                  { kind: 'write', name: 'tickState', value: 5 },
                  {
                    kind: 'read',
                    resource: 'state',
                    name: 'acc',
                    result: 6,
                    type: { kind: 'number' },
                  },
                  {
                    kind: 'constant',
                    constant: { kind: 'number', value: 1 },
                    result: 7,
                    type: { kind: 'number' },
                  },
                  {
                    kind: 'binary',
                    operator: 'add',
                    left: 6,
                    right: 7,
                    result: 8,
                    type: { kind: 'number' },
                  },
                  { kind: 'write', name: 'acc', value: 8 },
                  { kind: 'returnValue', value: 5 },
                ],
              },
            },
            { kind: 'returnValue', value: 2 },
          ],
        },
      },
    ],
  ]);

  // pc=0: calls non-host helper, writes x, keeps y unwritten (zero-copy read), conditional constant-PC branch to pc=4
  const ops0 = [
    {
      kind: 'constant',
      constant: { kind: 'number', value: 30 },
      result: 0,
      type: { kind: 'number' },
    },
    {
      kind: 'callValue',
      name: 'tickAdvance',
      args: [{ kind: 'value', value: 0 }],
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'tickState', value: 1 },
    { kind: 'read', resource: 'state', name: 'y', result: 2, type: { kind: 'number' } },
    { kind: 'read', resource: 'state', name: 'x', result: 3, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 1 },
      result: 4,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 3, right: 4, result: 5, type: { kind: 'number' } },
    { kind: 'write', name: 'x', value: 5 },
    { kind: 'binary', operator: 'add', left: 5, right: 2, result: 6, type: { kind: 'number' } },
    { kind: 'write', name: 'cnt', value: 6 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 3 },
      result: 7,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'lessThan', left: 5, right: 7, result: 8, type: { kind: 'bool' } },
    {
      kind: 'if',
      condition: 8,
      yes: {
        operations: [
          {
            kind: 'constant',
            constant: { kind: 'number', value: 4 },
            result: 9,
            type: { kind: 'number' },
          },
          { kind: 'write', name: 'pc', value: 9 },
        ],
      },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 10,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 10 },
  ];
  // pc=2 (fallthrough from pc=0 when x >= 3): non-host helper call + out-of-shard exit to pc=99
  const ops2 = [
    {
      kind: 'constant',
      constant: { kind: 'number', value: 10 },
      result: 0,
      type: { kind: 'number' },
    },
    {
      kind: 'callValue',
      name: 'tickAdvance',
      args: [{ kind: 'value', value: 0 }],
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'tickState', value: 1 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 99 },
      result: 2,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'pc', value: 2 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 3 },
  ];
  // pc=4: non-host helper call + straight-line fallthrough to nextPc=6
  const ops4 = [
    {
      kind: 'constant',
      constant: { kind: 'number', value: 30 },
      result: 0,
      type: { kind: 'number' },
    },
    {
      kind: 'callValue',
      name: 'tickAdvance',
      args: [{ kind: 'value', value: 0 }],
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'tickState', value: 1 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 2,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 2 },
  ];
  // pc=6: increments x? No, verifies tickState (written by tickAdvance slow path) + jumps back to pc=0
  const ops6 = [
    { kind: 'read', resource: 'state', name: 'tickState', result: 0, type: { kind: 'number' } },
    { kind: 'read', resource: 'state', name: 'cnt', result: 1, type: { kind: 'number' } },
    { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    { kind: 'write', name: 'cnt', value: 2 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 0 },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'pc', value: 3 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 4,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 4 },
  ];

  const { jsSession, wasmSession } = createSessionHarness(
    {},
    [
      { pc: 0, nextPc: 2, body: { operations: ops0 } },
      { pc: 2, nextPc: 4, body: { operations: ops2 } },
      { pc: 4, nextPc: 6, body: { operations: ops4 } },
      { pc: 6, nextPc: 0, body: { operations: ops6 } },
    ],
    functions,
  );

  // y=7 (unwritten, zero-copy), tickPeriod=50 (triggers slow path inside tickAdvance!)
  const jsF = makeFrame(jsSession, [0, 0, 7, false, 0, 0, 0, 50, false]);
  const wF = makeFrame(wasmSession, [0, 0, 7, false, 0, 0, 0, 50, false]);
  assert.equal(wasmSession.run(wF, 20), jsSession.run(jsF, 20));
  assert.equal(wF.states[0], 99);
  assert.equal(wF.states[4] > 0, true);
  assertFramesEqual(jsF, wF);
});

test('wasmShards: bitAnd with 0xffffffff followed by shiftRightUnsigned(0) preserves unsigned 32-bit value', () => {
  const ops = [
    {
      kind: 'constant',
      constant: { kind: 'number', value: 0 },
      result: 0,
      type: { kind: 'number' },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 4 },
      result: 1,
      type: { kind: 'number' },
    },
    {
      kind: 'load32le',
      memory: { kind: 'memory', name: 'ram' },
      offset: 0,
      result: 2,
      type: { kind: 'number' },
    },
    {
      kind: 'load32le',
      memory: { kind: 'memory', name: 'ram' },
      offset: 1,
      result: 3,
      type: { kind: 'number' },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 0xffffffff },
      result: 4,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'bitAnd', left: 2, right: 4, result: 5, type: { kind: 'number' } },
    {
      kind: 'binary',
      operator: 'shiftRightUnsigned',
      left: 5,
      right: 0,
      result: 6,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'bitAnd', left: 3, right: 4, result: 7, type: { kind: 'number' } },
    {
      kind: 'binary',
      operator: 'shiftRightUnsigned',
      left: 7,
      right: 0,
      result: 8,
      type: { kind: 'number' },
    },
    {
      kind: 'binary',
      operator: 'subtract',
      left: 8,
      right: 6,
      result: 9,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'acc', value: 9 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 1 },
      result: 10,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 10 },
  ];
  const { jsSession, wasmSession } = createSessionHarness(
    { memoryLengths: new Map([['ram', 64]]) },
    [{ pc: 0, nextPc: 0, body: { operations: ops } }],
  );
  const jsF = makeFrame(jsSession);
  const wF = makeFrame(wasmSession);
  new DataView(jsF.memories[0].buffer).setUint32(0, 0xfffffffe, true);
  new DataView(jsF.memories[0].buffer).setUint32(4, 0xffffffff, true);
  new DataView(wF.memories[0].buffer).setUint32(0, 0xfffffffe, true);
  new DataView(wF.memories[0].buffer).setUint32(4, 0xffffffff, true);
  assert.equal(wasmSession.run(wF, 1), jsSession.run(jsF, 1));
  assert.equal(wF.states[4], 1);
  assertFramesEqual(jsF, wF);
});

test('wasmShards: inlineHotWasmEdge selectively slices huge target chains while preserving parity and shadow eviction', () => {
  const heavyIncAcc = (delta) => {
    const ops = [
      { kind: 'read', resource: 'state', name: 'acc', result: 0, type: { kind: 'number' } },
      { kind: 'read', resource: 'state', name: 'x', result: 1, type: { kind: 'number' } },
      { kind: 'read', resource: 'state', name: 'y', result: 2, type: { kind: 'number' } },
    ];
    let nextId = 3;
    let cur = 0;
    for (let i = 0; i < 40; i++) {
      const c = nextId++;
      ops.push({
        kind: 'constant',
        constant: { kind: 'number', value: delta + i },
        result: c,
        type: { kind: 'number' },
      });
      const xored = nextId++;
      ops.push({
        kind: 'binary',
        operator: 'bitXor',
        left: cur,
        right: (i & 1) === 0 ? 1 : 2,
        result: xored,
        type: { kind: 'number' },
      });
      const added = nextId++;
      ops.push({
        kind: 'binary',
        operator: 'add',
        left: xored,
        right: c,
        result: added,
        type: { kind: 'number' },
      });
      cur = added;
    }
    ops.push({ kind: 'write', name: 'acc', value: cur });
    ops.push({ kind: 'elapse', duration: 3 });
    return ops;
  };
  const incX = (delta) => [
    { kind: 'read', resource: 'state', name: 'x', result: 0, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: delta },
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    { kind: 'write', name: 'x', value: 2 },
    { kind: 'elapse', duration: 3 },
  ];
  const branchToZeroWhenPos = () => [
    { kind: 'read', resource: 'state', name: 'acc', result: 0, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 0 },
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'ne', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    {
      kind: 'if',
      condition: 2,
      yes: {
        operations: [
          {
            kind: 'constant',
            constant: { kind: 'number', value: 0 },
            result: 3,
            type: { kind: 'number' },
          },
          { kind: 'write', name: 'pc', value: 3 },
        ],
      },
      no: { operations: [] },
    },
    { kind: 'elapse', duration: 3 },
  ];

  // Caller looping shard at pc 0 -> 1 -> 200 (hot edge), while target cold shard has a single
  // chain 200 -> 201 -> ... -> 259 whose total source size exceeds 48 KB (~100 KB), with pc 201
  // conditionally returning to pc 0 while nextPc continues down 202..259.
  const instructions = [
    { pc: 0, nextPc: 1, body: { operations: incX(1) } },
    { pc: 1, nextPc: 200, body: { operations: incX(2) } },
    { pc: 200, nextPc: 201, body: { operations: heavyIncAcc(1) } },
    { pc: 201, nextPc: 202, body: { operations: branchToZeroWhenPos() } },
  ];
  for (let pc = 202; pc < 260; pc++) {
    instructions.push({
      pc,
      nextPc: pc === 259 ? 0 : pc + 1,
      body: { operations: heavyIncAcc((pc - 200) & 7) },
    });
  }

  const binding = {
    deferShardPacking: true,
    shardSize: 128,
    codeMemories: new Set(['code']),
    memoryLengths: new Map([
      ['ram', 64],
      ['code', 64],
    ]),
  };
  const { jsSession, wasmSession } = createSessionHarness(binding);
  for (const inst of instructions) {
    jsSession.add([inst]);
    wasmSession.add([inst]);
  }

  const jsF = makeFrame(jsSession);
  const wasmF = makeFrame(wasmSession);
  for (let d = 200; d <= 3600; d += 200) {
    assert.equal(wasmSession.run(wasmF, d), jsSession.run(jsF, d));
  }
  assertFramesEqual(jsF, wasmF);
  assert.ok(wasmSession.stats().compiledShards >= 2);

  // Mutating an inlined head entry (pc 200) and a truncated tail entry (pc 259) preserves parity.
  const updated200 = { pc: 200, nextPc: 201, body: { operations: heavyIncAcc(5) } };
  const updated259 = { pc: 259, nextPc: 0, body: { operations: heavyIncAcc(9) } };
  jsSession.add([updated200, updated259]);
  wasmSession.add([updated200, updated259]);
  assert.equal(wasmSession.run(wasmF, 4800), jsSession.run(jsF, 4800));
  assertFramesEqual(jsF, wasmF);
});

test('wasmShards: inlineHotWasmEdge only inlines control-flow reachable subgraph from targetPc', () => {
  const incX = (delta) => [
    { kind: 'read', resource: 'state', name: 'x', result: 0, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: delta },
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    { kind: 'write', name: 'x', value: 2 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 3 },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 3 },
  ];
  const branchOnFlag = () => [
    { kind: 'read', resource: 'state', name: 'flag', result: 0, type: { kind: 'bool' } },
    {
      kind: 'if',
      condition: 0,
      yes: {
        operations: [
          {
            kind: 'constant',
            constant: { kind: 'number', value: 200 },
            result: 1,
            type: { kind: 'number' },
          },
          { kind: 'write', name: 'pc', value: 1 },
        ],
      },
      no: {
        operations: [
          {
            kind: 'constant',
            constant: { kind: 'number', value: 0 },
            result: 2,
            type: { kind: 'number' },
          },
          { kind: 'write', name: 'pc', value: 2 },
        ],
      },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 3 },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 3 },
  ];

  const binding = {
    deferShardPacking: true,
    shardSize: 4,
    codeMemories: new Set(['code']),
    memoryLengths: new Map([
      ['ram', 64],
      ['code', 64],
    ]),
  };
  const { jsSession, wasmSession } = createSessionHarness(binding, [
    // Phase 1 (4 entries = 1 full shard): caller loop pc 0 -> 1 -> 2 -> 3 -> (flag ? 200 : 0)
    { pc: 0, nextPc: 1, body: { operations: incX(1) } },
    { pc: 1, nextPc: 2, body: { operations: incX(1) } },
    { pc: 2, nextPc: 3, body: { operations: incX(1) } },
    { pc: 3, nextPc: 0, body: { operations: branchOnFlag() } },
  ]);

  const jsF = makeFrame(jsSession);
  const wasmF = makeFrame(wasmSession);
  // Warm Shard 1 (0..3) into a sealed Wasm shard before introducing target blocks.
  for (let i = 1; i <= 140; i++) {
    const d = i * 20;
    assert.equal(wasmSession.run(wasmF, d), jsSession.run(jsF, d));
  }

  // Phase 2 (4 entries = 1 full shard): weakly connected component {199 -> 200 -> 0}
  // plus disconnected {300 -> 301 -> 0}. Even though 200 has no forward edge to 199, 199 is part of
  // the component while 300/301 are disconnected.
  const targetShardEntries = [
    { pc: 199, nextPc: 200, body: { operations: incX(1) } },
    { pc: 200, nextPc: 0, body: { operations: incX(2) } },
    { pc: 300, nextPc: 301, body: { operations: incX(7) } },
    { pc: 301, nextPc: 0, body: { operations: incX(9) } },
  ];
  jsSession.add(targetShardEntries);
  wasmSession.add(targetShardEntries);

  // Execute pc 300 briefly, then switch flag=true and run the loop so hot edge 3 -> 200 inlines.
  jsF.states[0] = 300;
  wasmF.states[0] = 300;
  const coldDue = jsF.time + 20;
  assert.equal(wasmSession.run(wasmF, coldDue), jsSession.run(jsF, coldDue));
  jsF.states[0] = 0;
  wasmF.states[0] = 0;
  jsF.states[3] = true;
  wasmF.states[3] = true;
  const phase2Base = jsF.time;
  for (let i = 1; i <= 120; i++) {
    const d = phase2Base + i * 30;
    assert.equal(wasmSession.run(wasmF, d), jsSession.run(jsF, d));
  }
  assertFramesEqual(jsF, wasmF);

  const targetOwner = wasmSession.owners.get(200);
  assert.ok(targetOwner !== undefined);
  assert.equal(wasmSession.owners.get(199), targetOwner);
  assert.equal(wasmSession.owners.get(300), targetOwner);

  const callerReg = wasmSession.wasmPcMap.get(0);
  assert.ok(callerReg !== undefined);
  assert.equal(callerReg.wasmPcSet.has(199), true);
  assert.equal(callerReg.wasmPcSet.has(200), true);
  assert.equal(callerReg.wasmPcSet.has(300), false);
  assert.equal(callerReg.wasmPcSet.has(301), false);
});

test('wasmShards: inlineHotWasmEdge ignores false nextPcValue edges on unconditional-PC-write blocks', () => {
  const binding = {
    deferShardPacking: true,
    shardSize: 2,
    codeMemories: new Set(['code']),
    memoryLengths: new Map([
      ['ram', 64],
      ['code', 64],
    ]),
  };
  const { jsSession, wasmSession } = createSessionHarness(binding, [
    // Phase 1 (2 entries = 1 full shard): caller loop pc 0 -> 1 -> (flag ? 200 : 0) with y = 0 return address
    {
      pc: 0,
      nextPc: 1,
      body: {
        operations: [
          {
            kind: 'constant',
            constant: { kind: 'number', value: 0 },
            result: 0,
            type: { kind: 'number' },
          },
          { kind: 'write', name: 'y', value: 0 },
          { kind: 'read', resource: 'state', name: 'x', result: 1, type: { kind: 'number' } },
          {
            kind: 'constant',
            constant: { kind: 'number', value: 1 },
            result: 2,
            type: { kind: 'number' },
          },
          {
            kind: 'binary',
            operator: 'add',
            left: 1,
            right: 2,
            result: 3,
            type: { kind: 'number' },
          },
          { kind: 'write', name: 'x', value: 3 },
          {
            kind: 'constant',
            constant: { kind: 'number', value: 3 },
            result: 4,
            type: { kind: 'number' },
          },
          { kind: 'elapse', duration: 4 },
        ],
      },
    },
    {
      pc: 1,
      nextPc: 0,
      body: {
        operations: [
          { kind: 'read', resource: 'state', name: 'flag', result: 0, type: { kind: 'bool' } },
          {
            kind: 'if',
            condition: 0,
            yes: {
              operations: [
                {
                  kind: 'constant',
                  constant: { kind: 'number', value: 200 },
                  result: 1,
                  type: { kind: 'number' },
                },
                { kind: 'write', name: 'pc', value: 1 },
              ],
            },
          },
          {
            kind: 'constant',
            constant: { kind: 'number', value: 3 },
            result: 2,
            type: { kind: 'number' },
          },
          { kind: 'elapse', duration: 2 },
        ],
      },
    },
  ]);

  const jsF = makeFrame(jsSession);
  const wasmF = makeFrame(wasmSession);
  for (let i = 1; i <= 140; i++) {
    const d = i * 20;
    assert.equal(wasmSession.run(wasmF, d), jsSession.run(jsF, d));
  }

  // Phase 2 (2 entries = 1 full shard): synthetic service block 200 has static nextPc: 201,
  // but unconditionally writes `pc = y` so it never falls through into 201.
  const serviceEntries = [
    {
      pc: 200,
      nextPc: 201,
      body: {
        operations: [
          { kind: 'read', resource: 'state', name: 'x', result: 0, type: { kind: 'number' } },
          {
            kind: 'constant',
            constant: { kind: 'number', value: 2 },
            result: 1,
            type: { kind: 'number' },
          },
          {
            kind: 'binary',
            operator: 'add',
            left: 0,
            right: 1,
            result: 2,
            type: { kind: 'number' },
          },
          { kind: 'write', name: 'x', value: 2 },
          { kind: 'read', resource: 'state', name: 'y', result: 3, type: { kind: 'number' } },
          { kind: 'write', name: 'pc', value: 3 },
          {
            kind: 'constant',
            constant: { kind: 'number', value: 3 },
            result: 4,
            type: { kind: 'number' },
          },
          { kind: 'elapse', duration: 4 },
        ],
      },
    },
    {
      pc: 201,
      nextPc: 0,
      body: {
        operations: [
          { kind: 'read', resource: 'state', name: 'x', result: 0, type: { kind: 'number' } },
          {
            kind: 'constant',
            constant: { kind: 'number', value: 100 },
            result: 1,
            type: { kind: 'number' },
          },
          {
            kind: 'binary',
            operator: 'add',
            left: 0,
            right: 1,
            result: 2,
            type: { kind: 'number' },
          },
          { kind: 'write', name: 'x', value: 2 },
          {
            kind: 'constant',
            constant: { kind: 'number', value: 3 },
            result: 3,
            type: { kind: 'number' },
          },
          { kind: 'elapse', duration: 3 },
        ],
      },
    },
  ];
  jsSession.add(serviceEntries);
  wasmSession.add(serviceEntries);

  jsF.states[3] = true;
  wasmF.states[3] = true;
  const phase2Base = jsF.time;
  for (let i = 1; i <= 120; i++) {
    const d = phase2Base + i * 30;
    assert.equal(wasmSession.run(wasmF, d), jsSession.run(jsF, d));
  }
  assertFramesEqual(jsF, wasmF);

  const callerReg = wasmSession.wasmPcMap.get(0);
  assert.ok(callerReg !== undefined);
  assert.equal(callerReg.wasmPcSet.has(200), true);
  assert.equal(callerReg.wasmPcSet.has(201), false);
});

test('wasmShards: multi-shard Wasm trampoline chaining preserves stateDirty bits and handles mid-chain STATUS_RELOAD_FALLBACK', () => {
  const num = (value) => ({
    kind: 'constant',
    constant: { kind: 'number', value },
    type: { kind: 'number' },
  });

  // Shard A (pc 0 -> 1 -> loop to 0 or jump to shard B at pc 10)
  // Entry 0: x (U32 via >>> 0), y (NUMBER += 0.5), flag (BOOL = !flag)
  const ops0 = [
    { kind: 'read', resource: 'state', name: 'x', result: 0, type: { kind: 'number' } },
    { ...num(1), result: 1 },
    { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    { ...num(0), result: 3 },
    {
      kind: 'binary',
      operator: 'shiftRightUnsigned',
      left: 2,
      right: 3,
      result: 4,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'x', value: 4 },
    { kind: 'read', resource: 'state', name: 'y', result: 5, type: { kind: 'number' } },
    { ...num(0.5), result: 6 },
    { kind: 'binary', operator: 'add', left: 5, right: 6, result: 7, type: { kind: 'number' } },
    { kind: 'write', name: 'y', value: 7 },
    { kind: 'read', resource: 'state', name: 'flag', result: 8, type: { kind: 'bool' } },
    { kind: 'unary', operator: 'not', value: 8, result: 9, type: { kind: 'bool' } },
    { kind: 'write', name: 'flag', value: 9 },
    { ...num(2), result: 10 },
    { kind: 'elapse', duration: 10 },
  ];
  // Entry 1: increments cnt; if cnt === 5 writes tickState = -1 to trigger U32 reload fallback in Shard B;
  // loops back to 0 when (cnt & 1) === 1 else jumps out to Shard B at pc 10.
  const ops1 = [
    { kind: 'read', resource: 'state', name: 'cnt', result: 0, type: { kind: 'number' } },
    { ...num(1), result: 1 },
    { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    { kind: 'write', name: 'cnt', value: 2 },
    { ...num(5), result: 3 },
    { kind: 'binary', operator: 'equal', left: 2, right: 3, result: 4, type: { kind: 'bool' } },
    {
      kind: 'if',
      condition: 4,
      yes: {
        operations: [
          { ...num(-1), result: 5 },
          { kind: 'write', name: 'tickState', value: 5 },
        ],
      },
      no: { operations: [] },
    },
    { kind: 'binary', operator: 'bitAnd', left: 2, right: 1, result: 6, type: { kind: 'number' } },
    { kind: 'binary', operator: 'equal', left: 6, right: 1, result: 7, type: { kind: 'bool' } },
    {
      kind: 'if',
      condition: 7,
      yes: {
        operations: [
          { ...num(0), result: 8 },
          { kind: 'write', name: 'pc', value: 8 },
        ],
      },
      no: { operations: [] },
    },
    { ...num(2), result: 9 },
    { kind: 'elapse', duration: 9 },
  ];

  // Shard B (pc 10 -> 11 -> loops back to 10 once, or chains back to Shard A at pc 0)
  // Entry 10: promotes tickState as U32 (>>> 0 & +3) and updates acc (I32 via | 0)
  const ops10 = [
    { kind: 'read', resource: 'state', name: 'tickState', result: 0, type: { kind: 'number' } },
    { ...num(0), result: 1 },
    {
      kind: 'binary',
      operator: 'shiftRightUnsigned',
      left: 0,
      right: 1,
      result: 2,
      type: { kind: 'number' },
    },
    { ...num(3), result: 3 },
    { kind: 'binary', operator: 'add', left: 2, right: 3, result: 4, type: { kind: 'number' } },
    {
      kind: 'binary',
      operator: 'shiftRightUnsigned',
      left: 4,
      right: 1,
      result: 5,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'tickState', value: 5 },
    { kind: 'read', resource: 'state', name: 'acc', result: 6, type: { kind: 'number' } },
    {
      kind: 'binary',
      operator: 'subtract',
      left: 6,
      right: 3,
      result: 7,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'bitOr', left: 7, right: 1, result: 8, type: { kind: 'number' } },
    { kind: 'write', name: 'acc', value: 8 },
    { ...num(2), result: 9 },
    { kind: 'elapse', duration: 9 },
  ];
  // Entry 11: loops back to 10 if acc === -3 else chains back to Shard A (pc 0)
  const ops11 = [
    { kind: 'read', resource: 'state', name: 'acc', result: 0, type: { kind: 'number' } },
    { ...num(-3), result: 1 },
    { kind: 'binary', operator: 'equal', left: 0, right: 1, result: 2, type: { kind: 'bool' } },
    {
      kind: 'if',
      condition: 2,
      yes: {
        operations: [
          { ...num(10), result: 3 },
          { kind: 'write', name: 'pc', value: 3 },
        ],
      },
      no: { operations: [] },
    },
    { ...num(2), result: 4 },
    { kind: 'elapse', duration: 4 },
  ];

  const { jsSession, wasmSession } = createSessionHarness({ shardSize: 2 }, [
    { pc: 0, nextPc: 1, body: { operations: ops0 } },
    { pc: 1, nextPc: 10, body: { operations: ops1 } },
    { pc: 10, nextPc: 11, body: { operations: ops10 } },
    { pc: 11, nextPc: 0, body: { operations: ops11 } },
  ]);
  assert.equal(wasmSession.shardCount, 2);

  // Run before fallback trigger: chains A -> B, preserving stateDirty bits from both shards
  const jsF = makeFrame(jsSession, [0, 0x8000_0000, 1.25, true, 0, 0, 1, 100, false]);
  const wasmF = makeFrame(wasmSession, [0, 0x8000_0000, 1.25, true, 0, 0, 1, 100, false]);
  assert.equal(wasmSession.run(wasmF, 12), jsSession.run(jsF, 12));
  assertFramesEqual(jsF, wasmF);
  // Dirty mask must retain bits 0(pc),1(x),2(y),3(flag),4(acc),5(cnt),6(tickState) = 0x7f
  assert.equal(wasmF.stateDirty[0] & 0x7f, 0x7f);

  // Run through cnt === 5 where Shard A sets tickState = -1 and chains to Shard B (U32 reload fallback)
  assert.equal(wasmSession.run(wasmF, 48), jsSession.run(jsF, 48));
  assertFramesEqual(jsF, wasmF);
});

test('wasmShards: mirrored 8/16/32-bit memory fast-path, BM barriers, OOB parity, version slots, and wasmMemoryDirty', () => {
  const num = (value) => ({
    kind: 'constant',
    constant: { kind: 'number', value },
    type: { kind: 'number' },
  });
  const ram = { kind: 'memory', name: 'ram' };

  // Loop shard pc 0 -> 1 -> 0 doing unaligned 8/16/32-bit LE stores & loads on mirrored ram,
  // controlled by `cnt` (= offset) so we can exercise normal, unaligned, BM barrier, and OOB paths.
  // Jump to pc 20 when x === 99 to test JS -> flushDirect -> Wasm coherency.
  const ops0 = [
    { kind: 'read', resource: 'state', name: 'x', result: 0, type: { kind: 'number' } },
    { ...num(99), result: 1 },
    { kind: 'binary', operator: 'equal', left: 0, right: 1, result: 2, type: { kind: 'bool' } },
    {
      kind: 'if',
      condition: 2,
      yes: {
        operations: [
          { ...num(20), result: 3 },
          { kind: 'write', name: 'pc', value: 3 },
        ],
      },
      no: {
        operations: [
          { kind: 'read', resource: 'state', name: 'cnt', result: 4, type: { kind: 'number' } },
          { ...num(0xa1), result: 5 },
          { kind: 'store8', memory: ram, offset: 4, value: 5 },
          { ...num(1), result: 6 },
          {
            kind: 'binary',
            operator: 'add',
            left: 4,
            right: 6,
            result: 7,
            type: { kind: 'number' },
          },
          { ...num(0x1234), result: 8 },
          { kind: 'store16le', memory: ram, offset: 7, value: 8 },
          { ...num(3), result: 9 },
          {
            kind: 'binary',
            operator: 'add',
            left: 4,
            right: 9,
            result: 10,
            type: { kind: 'number' },
          },
          { ...num(0x89ab_cdef), result: 11 },
          { kind: 'store32le', memory: ram, offset: 10, value: 11 },
          { kind: 'load8', memory: ram, offset: 4, result: 12, type: { kind: 'number' } },
          { kind: 'load16le', memory: ram, offset: 7, result: 13, type: { kind: 'number' } },
          { kind: 'load32le', memory: ram, offset: 10, result: 14, type: { kind: 'number' } },
          {
            kind: 'binary',
            operator: 'add',
            left: 12,
            right: 13,
            result: 15,
            type: { kind: 'number' },
          },
          {
            kind: 'binary',
            operator: 'add',
            left: 15,
            right: 14,
            result: 16,
            type: { kind: 'number' },
          },
          { kind: 'write', name: 'acc', value: 16 },
        ],
      },
    },
    { ...num(5), result: 17 },
    { kind: 'elapse', duration: 17 },
  ];
  const ops1 = [
    { kind: 'read', resource: 'state', name: 'y', result: 0, type: { kind: 'number' } },
    { ...num(1), result: 1 },
    { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    { kind: 'write', name: 'y', value: 2 },
    { ...num(5), result: 3 },
    { kind: 'elapse', duration: 3 },
  ];
  // Unsupported Wasm op (send) at pc 20: JS shard that writes ram[24] via store8 -> forces JS execution before returning to pc 0
  const ops20 = [
    { ...num(0), result: 0 },
    { kind: 'send', channel: 'tx', value: 0 },
    { ...num(24), result: 1 },
    { ...num(0x5a), result: 2 },
    { kind: 'store8', memory: ram, offset: 1, value: 2 },
    { ...num(24), result: 3 },
    { kind: 'write', name: 'cnt', value: 3 },
    { ...num(0), result: 4 },
    { kind: 'write', name: 'x', value: 4 },
    { ...num(5), result: 5 },
    { kind: 'elapse', duration: 5 },
  ];

  const { jsSession, wasmSession } = createSessionHarness(
    {
      codeMemories: new Set(['code']),
      memoryLengths: new Map([
        ['ram', 64],
        ['code', 64],
      ]),
    },
    [
      { pc: 0, nextPc: 1, body: { operations: ops0 } },
      { pc: 1, nextPc: 0, body: { operations: ops1 } },
      { pc: 20, nextPc: 0, body: { operations: ops20 } },
    ],
  );

  const attachSlots = (frame) => {
    const slots = [{ version: 1 }, { version: 1 }];
    frame.memoryVersionSlots = slots;
    return slots;
  };
  const jsF = makeFrame(jsSession, [0, 0, 0, false, 0, 2, 0, 100, false]);
  const wasmF = {
    ...makeFrame(wasmSession, [0, 0, 0, false, 0, 2, 0, 100, false]),
    wasmMemoryDirty: new Int32Array(1),
  };
  const jsSlots = attachSlots(jsF);
  const wasmSlots = attachSlots(wasmF);

  // 1. Unaligned 8/16/32-bit store/load fast-path + dirty range commit via wasmMemoryDirty
  const w1 = wasmSession.run(wasmF, 10);
  const j1 = jsSession.run(jsF, 10);
  assert.equal(w1, 'deadline');
  assert.equal(w1, j1);
  assertFramesEqual(jsF, wasmF);
  assert.equal(wasmF.wasmMemoryDirty[0], 1);
  assert.equal(wasmF.memoryDirty[0], 0);

  // Simulate flushDirect two-bank flush: memoryDirty clears matching wasmMemoryDirty bits without
  // advancing wasmSyncedMemVersions; pure wasmMemoryDirty advances version 1 -> 2 and updates sync.
  const simulateFlush = (f, slots) => {
    f.publishPending = false;
    f.fusedPending = false;
    const jsBits = f.memoryDirty[0] & 1;
    if (jsBits !== 0) {
      f.memoryDirty[0] = 0;
      if (f.wasmMemoryDirty !== undefined) f.wasmMemoryDirty[0] &= ~jsBits;
      slots[0].version++;
    }
    if (f.wasmMemoryDirty !== undefined && (f.wasmMemoryDirty[0] & 1) !== 0) {
      f.wasmMemoryDirty[0] = 0;
      const synced = f.wasmSyncedMemVersions;
      const prev = synced ? synced[0] : -1;
      const wasSynced = synced !== undefined && prev === slots[0].version;
      slots[0].version++;
      if (wasSynced && slots[0].version === prev + 1) {
        synced[0] = slots[0].version;
      }
    }
  };
  simulateFlush(jsF, jsSlots);
  simulateFlush(wasmF, wasmSlots);

  // 2. External memory mutation + version bump forces Wasm mirror resync
  jsF.memories[0].fill(0x33, 2, 10);
  wasmF.memories[0].fill(0x33, 2, 10);
  jsSlots[0].version++;
  wasmSlots[0].version++;
  jsF.states[5] = 10; // cnt = 10
  wasmF.states[5] = 10;
  const w2 = wasmSession.run(wasmF, 20);
  const j2 = jsSession.run(jsF, 20);
  assert.equal(w2, 'deadline');
  assert.equal(w2, j2);
  assertFramesEqual(jsF, wasmF);
  simulateFlush(jsF, jsSlots);
  simulateFlush(wasmF, wasmSlots);

  // 3. BM memory barrier stops in Wasm with identical parity ('invalidated')
  jsF.blockedMemories[0] = 1;
  wasmF.blockedMemories[0] = 1;
  const w3 = wasmSession.run(wasmF, 30);
  const j3 = jsSession.run(jsF, 30);
  assert.equal(w3, 'invalidated');
  assert.equal(w3, j3);
  assertFramesEqual(jsF, wasmF);
  jsF.blockedMemories[0] = 0;
  wasmF.blockedMemories[0] = 0;
  jsF.stopAfterInstruction = false;
  wasmF.stopAfterInstruction = false;
  jsF.resume = 0;
  wasmF.resume = 0;
  simulateFlush(jsF, jsSlots);
  simulateFlush(wasmF, wasmSlots);

  // 4. JS shard mutates ram[24]=0x5a (marking memoryDirty), simulates flushDirect without
  //    advancing wasmSyncedMemVersions, then returns to Wasm shard; Wasm must resync ram!
  jsF.states[1] = 99;
  wasmF.states[1] = 99;
  jsF.states[0] = 0;
  wasmF.states[0] = 0;
  // First step hits pc 0 -> branches to pc 20 -> writes ram[24]=0x5a, cnt=24, x=0 -> returns at deadline=35
  const w4a = wasmSession.run(wasmF, 35);
  const j4a = jsSession.run(jsF, 35);
  assert.equal(w4a, 'deadline');
  assert.equal(w4a, j4a);
  assertFramesEqual(jsF, wasmF);
  assert.equal(wasmF.memories[0][24], 0x5a);
  assert.equal(wasmF.memoryDirty[0], 1);
  // Flush JS write at deadline 35: bumps version without advancing wasmSyncedMemVersions
  simulateFlush(jsF, jsSlots);
  simulateFlush(wasmF, wasmSlots);
  // Re-enter Wasm at pc 0: Wasm must resync ram and read ram[24] cleanly
  const w4b = wasmSession.run(wasmF, 45);
  const j4b = jsSession.run(jsF, 45);
  assert.equal(w4b, 'deadline');
  assert.equal(w4b, j4b);
  assertFramesEqual(jsF, wasmF);

  // 5. Out-of-bounds store32le parity (cnt = 62 -> offset 65 exceeds length 64)
  jsF.states[0] = 0;
  wasmF.states[0] = 0;
  jsF.states[5] = 62;
  wasmF.states[5] = 62;
  jsF.resume = 0;
  wasmF.resume = 0;
  assert.throws(() => jsSession.run(jsF, 60), RangeError);
  assert.throws(() => wasmSession.run(wasmF, 60), RangeError);
  assertFramesEqual(jsF, wasmF);
});

test('wasmShards: trace-aware Wasm shard keeps non-head PCs routed in Wasm and yields to trace head on backedge', () => {
  // pc=0: x += 1, nextPc=2; pc=2: acc += x, nextPc=4; pc=4: cnt += 1, nextPc=0
  const ops0 = [
    { kind: 'read', resource: 'state', name: 'x', result: 0, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 1 },
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    { kind: 'write', name: 'x', value: 2 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 3 },
  ];
  const ops2 = [
    { kind: 'read', resource: 'state', name: 'acc', result: 0, type: { kind: 'number' } },
    { kind: 'read', resource: 'state', name: 'x', result: 1, type: { kind: 'number' } },
    { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    { kind: 'write', name: 'acc', value: 2 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 3 },
  ];
  const ops4 = [
    { kind: 'read', resource: 'state', name: 'cnt', result: 0, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 1 },
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    { kind: 'write', name: 'cnt', value: 2 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 3 },
  ];

  let shardInstantiations = 0;
  let lastShardCallHelperCalls = 0;
  const OrigInstance = globalThis.WebAssembly.Instance;
  globalThis.WebAssembly.Instance = function SpyInstance(module, imports) {
    const env = imports?.env;
    if (env && typeof env.callHelper === 'function') {
      shardInstantiations++;
      const origCallHelper = env.callHelper;
      env.callHelper = (...args) => {
        lastShardCallHelperCalls++;
        return origCallHelper(...args);
      };
    }
    return new OrigInstance(module, imports);
  };

  try {
    const { jsSession, wasmSession } = createSessionHarness({}, [
      { pc: 0, nextPc: 2, body: { operations: ops0 } },
      { pc: 2, nextPc: 4, body: { operations: ops2 } },
      { pc: 4, nextPc: 0, body: { operations: ops4 } },
    ]);

    const jsF = makeFrame(jsSession, [0, 0, 0, false, 0, 0, 0, 100, false]);
    const wF = makeFrame(wasmSession, [0, 0, 0, false, 0, 0, 0, 100, false]);

    let attemptCalls = 0;
    const attempt = (f, deadline) => {
      attemptCalls++;
      // Intercept odd hits when pc=0; on even hits fall back to compiled route at pc=0.
      if (attemptCalls >= 2 && f.time + 2 <= deadline) {
        f.states[1] = f.states[1] + 10;
        f.states[0] = 2;
        f.stateDirty[0] |= 3;
        f.time += 2;
        return 2;
      }
      return undefined;
    };

    const jsLease = jsSession.installTrace(0, attempt, true);
    const wasmLease = wasmSession.installTrace(0, attempt, true);
    assert.ok(jsLease && wasmLease);
    assert.equal(shardInstantiations, 1, 'dynamic trace bitmask must not recompile Wasm shard');

    attemptCalls = 0;
    assert.equal(jsSession.run(jsF, 24), 'deadline');
    const jsAttemptCalls = attemptCalls;

    attemptCalls = 0;
    assert.equal(wasmSession.run(wF, 24), 'deadline');
    const wasmAttemptCalls = attemptCalls;

    assert.equal(wasmAttemptCalls, jsAttemptCalls);
    assert.ok(wasmAttemptCalls >= 2, 'Wasm backedge at pc=4->0 must yield back to trace head');
    assertFramesEqual(jsF, wF);

    // Installing a second simultaneous trace head at pc=2 in the same shard also avoids recompile
    let secondCalls = 0;
    const attempt2 = () => {
      secondCalls++;
      return undefined;
    };
    const jsLease2 = jsSession.installTrace(2, attempt2, true);
    const wasmLease2 = wasmSession.installTrace(2, attempt2, true);
    assert.ok(jsLease2 && wasmLease2);
    assert.equal(shardInstantiations, 1, 'second simultaneous trace head must not recompile shard');

    attemptCalls = 0;
    secondCalls = 0;
    assert.equal(jsSession.run(jsF, 36), 'deadline');
    const jsMulti = [attemptCalls, secondCalls];

    attemptCalls = 0;
    secondCalls = 0;
    assert.equal(wasmSession.run(wF, 36), 'deadline');
    assert.deepEqual([attemptCalls, secondCalls], jsMulti);
    assert.ok(secondCalls >= 1);
    assertFramesEqual(jsF, wF);

    // Disposing both traces restores normal Wasm execution without recompiling or invoking attempts
    jsLease2.dispose();
    wasmLease2.dispose();
    jsLease.dispose();
    wasmLease.dispose();
    assert.equal(shardInstantiations, 1);
    const afterDisposeCalls = attemptCalls;
    const afterDisposeSecond = secondCalls;
    assert.equal(jsSession.run(jsF, 48), 'deadline');
    assert.equal(wasmSession.run(wF, 48), 'deadline');
    assert.equal(attemptCalls, afterDisposeCalls);
    assert.equal(secondCalls, afterDisposeSecond);
    assert.equal(lastShardCallHelperCalls, 0);
    assertFramesEqual(jsF, wF);
  } finally {
    globalThis.WebAssembly.Instance = OrigInstance;
  }
});

test('wasmShards: nested native Wasm helpers with while, mirrored mem, BS/BM barriers, and OOB parity', () => {
  const ram = { kind: 'memory', name: 'ram' };
  const functions = new Map([
    [
      'leafStep',
      {
        name: 'leafStep',
        params: [
          { name: 'limit', type: { kind: 'number' } },
          { name: 'doOob', type: { kind: 'bool' } },
        ],
        returns: { kind: 'number' },
        body: {
          operations: [
            { kind: 'parameter', index: 0, result: 0, type: { kind: 'number' } },
            { kind: 'parameter', index: 1, result: 1, type: { kind: 'bool' } },
            {
              kind: 'constant',
              constant: { kind: 'number', value: 0 },
              result: 2,
              type: { kind: 'number' },
            },
            {
              kind: 'constant',
              constant: { kind: 'number', value: 2 },
              result: 3,
              type: { kind: 'number' },
            },
            {
              kind: 'constant',
              constant: { kind: 'number', value: 1 },
              result: 4,
              type: { kind: 'number' },
            },
            { kind: 'local', local: 0, type: { kind: 'number' }, initial: 2 },
            {
              kind: 'while',
              test: {
                type: { kind: 'bool' },
                body: {
                  operations: [
                    { kind: 'localRead', local: 0, result: 5, type: { kind: 'number' } },
                    {
                      kind: 'binary',
                      operator: 'lessThan',
                      left: 5,
                      right: 0,
                      result: 6,
                      type: { kind: 'bool' },
                    },
                    { kind: 'yield', value: 6 },
                  ],
                },
              },
              body: {
                operations: [
                  { kind: 'localRead', local: 0, result: 7, type: { kind: 'number' } },
                  {
                    kind: 'binary',
                    operator: 'multiply',
                    left: 7,
                    right: 3,
                    result: 8,
                    type: { kind: 'number' },
                  },
                  {
                    kind: 'binary',
                    operator: 'add',
                    left: 7,
                    right: 4,
                    result: 9,
                    type: { kind: 'number' },
                  },
                  { kind: 'store16le', memory: ram, offset: 8, value: 9 },
                  {
                    kind: 'load16le',
                    memory: ram,
                    offset: 8,
                    result: 10,
                    type: { kind: 'number' },
                  },
                  {
                    kind: 'read',
                    resource: 'state',
                    name: 'acc',
                    result: 11,
                    type: { kind: 'number' },
                  },
                  {
                    kind: 'binary',
                    operator: 'add',
                    left: 11,
                    right: 10,
                    result: 12,
                    type: { kind: 'number' },
                  },
                  { kind: 'write', name: 'acc', value: 12 },
                  { kind: 'localWrite', local: 0, value: 9 },
                ],
              },
            },
            {
              kind: 'if',
              condition: 1,
              yes: {
                operations: [
                  {
                    kind: 'constant',
                    constant: { kind: 'number', value: 999 },
                    result: 13,
                    type: { kind: 'number' },
                  },
                  { kind: 'store8', memory: ram, offset: 13, value: 4 },
                ],
              },
            },
            { kind: 'read', resource: 'state', name: 'acc', result: 14, type: { kind: 'number' } },
            { kind: 'returnValue', value: 14 },
          ],
        },
      },
    ],
    [
      'outerStep',
      {
        name: 'outerStep',
        params: [
          { name: 'a', type: { kind: 'number' } },
          { name: 'b', type: { kind: 'number' } },
          { name: 'flag', type: { kind: 'bool' } },
          { name: 'c', type: { kind: 'number' } },
          { name: 'd', type: { kind: 'number' } },
        ],
        returns: { kind: 'number' },
        body: {
          operations: [
            { kind: 'parameter', index: 0, result: 0, type: { kind: 'number' } },
            { kind: 'parameter', index: 1, result: 1, type: { kind: 'number' } },
            { kind: 'parameter', index: 2, result: 2, type: { kind: 'bool' } },
            { kind: 'parameter', index: 3, result: 3, type: { kind: 'number' } },
            { kind: 'parameter', index: 4, result: 4, type: { kind: 'number' } },
            {
              kind: 'binary',
              operator: 'add',
              left: 0,
              right: 3,
              result: 5,
              type: { kind: 'number' },
            },
            {
              kind: 'binary',
              operator: 'add',
              left: 5,
              right: 4,
              result: 6,
              type: { kind: 'number' },
            },
            { kind: 'write', name: 'x', value: 6 },
            {
              kind: 'callValue',
              name: 'leafStep',
              args: [
                { kind: 'value', value: 1 },
                { kind: 'value', value: 2 },
              ],
              result: 7,
              type: { kind: 'number' },
            },
            { kind: 'write', name: 'y', value: 7 },
            { kind: 'returnValue', value: 7 },
          ],
        },
      },
    ],
  ]);

  // pc=0 calls 5-arg outerStep, pc=2 updates cnt and jumps back to pc=0
  const ops0 = [
    {
      kind: 'constant',
      constant: { kind: 'number', value: 1 },
      result: 0,
      type: { kind: 'number' },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 3 },
      result: 1,
      type: { kind: 'number' },
    },
    { kind: 'read', resource: 'state', name: 'flag', result: 2, type: { kind: 'bool' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 4 },
      result: 3,
      type: { kind: 'number' },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 5 },
      result: 4,
      type: { kind: 'number' },
    },
    {
      kind: 'callValue',
      name: 'outerStep',
      args: [
        { kind: 'value', value: 0 },
        { kind: 'value', value: 1 },
        { kind: 'value', value: 2 },
        { kind: 'value', value: 3 },
        { kind: 'value', value: 4 },
      ],
      result: 5,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'cnt', value: 5 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 6,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 6 },
  ];
  const ops2 = [
    { kind: 'read', resource: 'state', name: 'y', result: 0, type: { kind: 'number' } },
    { kind: 'read', resource: 'state', name: 'x', result: 1, type: { kind: 'number' } },
    { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
    { kind: 'write', name: 'x', value: 2 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 3 },
  ];

  const envHistory = [];
  let jsHelperCalls = 0;
  const OrigInstance = globalThis.WebAssembly.Instance;
  globalThis.WebAssembly.Instance = function SpyInstance(module, imports) {
    const env = imports?.env;
    if (env) {
      envHistory.push(Object.keys(env));
      if (typeof env.callHelper === 'function') {
        const orig = env.callHelper;
        env.callHelper = (...args) => {
          jsHelperCalls++;
          return orig(...args);
        };
      }
    }
    return new OrigInstance(module, imports);
  };

  try {
    const { jsSession, wasmSession } = createSessionHarness(
      {},
      [
        { pc: 0, nextPc: 2, body: { operations: ops0 } },
        { pc: 2, nextPc: 0, body: { operations: ops2 } },
      ],
      functions,
    );

    // 1) Normal multi-round execution parity + native wiring check
    const jsF = makeFrame(jsSession, [0, 0, 0, false, 0, 0, 0, 100, false]);
    const wF = makeFrame(wasmSession, [0, 0, 0, false, 0, 0, 0, 100, false]);
    assert.equal(wasmSession.run(wF, 8), jsSession.run(jsF, 8));
    assert.equal(
      jsHelperCalls,
      0,
      'native helpers must run directly in Wasm without env.callHelper',
    );
    assert.equal(
      envHistory.some((keys) => keys.includes('nh:outerStep')),
      true,
    );
    assert.equal(
      envHistory.some((keys) => keys.includes('nh:leafStep')),
      true,
    );
    assert.equal(wF.states[4], 12);
    assert.equal(wF.memories[0][0], 1);
    assert.equal(wF.memories[0][2], 2);
    assert.equal(wF.memories[0][4], 3);
    assertFramesEqual(jsF, wF);

    // 2) BS state barrier triggered inside nested native helper (acc = slot 4)
    const jsBs = makeFrame(jsSession, [0, 0, 0, false, 0, 0, 0, 100, false]);
    const wBs = makeFrame(wasmSession, [0, 0, 0, false, 0, 0, 0, 100, false]);
    jsBs.blockedStates[0] = 1 << 4;
    wBs.blockedStates[0] = 1 << 4;
    assert.equal(wasmSession.run(wBs, 8), jsSession.run(jsBs, 8));
    assert.equal(wBs.publishPending, true);
    assertFramesEqual(jsBs, wBs);

    // 3) BM memory barrier triggered inside nested native helper (ram = bank 0)
    const jsBm = makeFrame(jsSession, [0, 0, 0, false, 0, 0, 0, 100, false]);
    const wBm = makeFrame(wasmSession, [0, 0, 0, false, 0, 0, 0, 100, false]);
    jsBm.blockedMemories[0] = 1;
    wBm.blockedMemories[0] = 1;
    assert.equal(wasmSession.run(wBm, 8), jsSession.run(jsBm, 8));
    assert.equal(wBm.publishPending, true);
    assertFramesEqual(jsBm, wBm);

    // 4) OOB store inside nested native helper throws RangeError and preserves pre-OOB state writes
    const jsOob = makeFrame(jsSession, [0, 0, 0, true, 0, 0, 0, 100, false]);
    const wOob = makeFrame(wasmSession, [0, 0, 0, true, 0, 0, 0, 100, false]);
    assert.throws(() => jsSession.run(jsOob, 8), RangeError);
    assert.throws(() => wasmSession.run(wOob, 8), RangeError);
    assert.equal(wOob.states[1], 10);
    assert.equal(wOob.states[4], 6);
    assertFramesEqual(jsOob, wOob);
  } finally {
    globalThis.WebAssembly.Instance = OrigInstance;
  }
});

function inspectWasmCodeSection(bytes) {
  let off = 8;
  const readU32 = () => {
    let result = 0;
    let shift = 0;
    while (off < bytes.length) {
      const b = bytes[off++];
      result |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result >>> 0;
      shift += 7;
    }
    return result >>> 0;
  };
  while (off < bytes.length) {
    const id = bytes[off++];
    const size = readU32();
    const secEnd = off + size;
    if (id === 10) {
      const fnCount = readU32();
      const localCounts = [];
      for (let i = 0; i < fnCount; i++) {
        const bodyLen = readU32();
        const bodyEnd = off + bodyLen;
        const runCount = readU32();
        let total = 0;
        for (let r = 0; r < runCount; r++) {
          total += readU32();
          off++; // valType
        }
        localCounts.push(total);
        off = bodyEnd;
      }
      return { fnCount, localCounts };
    }
    off = secEnd;
  }
  return { fnCount: 0, localCounts: [] };
}

test('wasmShards: native helper SSA local reuse stays compact and preserves >2^31 add parity', () => {
  const helperOps = [
    { kind: 'parameter', index: 0, result: 0, type: { kind: 'number' } },
    { kind: 'parameter', index: 1, result: 1, type: { kind: 'bool' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 10 },
      result: 2,
      type: { kind: 'number' },
    },
  ];
  let curId = 0;
  let nextId = 3;
  // 70 chained non-bitwise adds starting above INT32_MAX (seed=2147483640)
  for (let i = 0; i < 70; i++) {
    const out = nextId++;
    helperOps.push({
      kind: 'binary',
      operator: 'add',
      left: curId,
      right: 2,
      result: out,
      type: { kind: 'number' },
    });
    curId = out;
  }
  const maskConst = nextId++;
  helperOps.push({
    kind: 'constant',
    constant: { kind: 'number', value: 0xffff },
    result: maskConst,
    type: { kind: 'number' },
  });
  const afterBranch = curId;
  helperOps.push({
    kind: 'if',
    condition: 1,
    yes: {
      operations: [
        {
          kind: 'binary',
          operator: 'bitAnd',
          left: afterBranch,
          right: maskConst,
          result: nextId,
          type: { kind: 'number' },
        },
        { kind: 'write', name: 'y', value: nextId },
      ],
    },
    no: {
      operations: [{ kind: 'write', name: 'y', value: afterBranch }],
    },
  });
  helperOps.push({ kind: 'write', name: 'acc', value: afterBranch });
  helperOps.push({ kind: 'returnValue', value: afterBranch });

  const functions = new Map([
    [
      'longChain',
      {
        name: 'longChain',
        params: [
          { name: 'seed', type: { kind: 'number' } },
          { name: 'cond', type: { kind: 'bool' } },
        ],
        returns: { kind: 'number' },
        body: { operations: helperOps },
      },
    ],
  ]);

  const ops0 = [
    { kind: 'read', resource: 'state', name: 'x', result: 0, type: { kind: 'number' } },
    { kind: 'read', resource: 'state', name: 'flag', result: 1, type: { kind: 'bool' } },
    {
      kind: 'callValue',
      name: 'longChain',
      args: [
        { kind: 'value', value: 0 },
        { kind: 'value', value: 1 },
      ],
      result: 2,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'cnt', value: 2 },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 3,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 3 },
  ];
  const ops2 = [
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 0,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 0 },
  ];

  const capturedModules = [];
  let jsHelperCalls = 0;
  const OrigModule = globalThis.WebAssembly.Module;
  const OrigInstance = globalThis.WebAssembly.Instance;
  globalThis.WebAssembly.Module = function SpyModule(bytes) {
    const mod = new OrigModule(bytes);
    capturedModules.push({ mod, info: inspectWasmCodeSection(bytes) });
    return mod;
  };
  globalThis.WebAssembly.Instance = function SpyInstance(module, imports) {
    const env = imports?.env;
    if (env && typeof env.callHelper === 'function') {
      const orig = env.callHelper;
      env.callHelper = (...args) => {
        jsHelperCalls++;
        return orig(...args);
      };
    }
    return new OrigInstance(module, imports);
  };

  try {
    const { jsSession, wasmSession } = createSessionHarness(
      {},
      [
        { pc: 0, nextPc: 2, body: { operations: ops0 } },
        { pc: 2, nextPc: 0, body: { operations: ops2 } },
      ],
      functions,
    );
    const jsF = makeFrame(jsSession, [0, 2147483640, 0, false, 0, 0, 0, 100, false]);
    const wF = makeFrame(wasmSession, [0, 2147483640, 0, false, 0, 0, 0, 100, false]);
    assert.equal(wasmSession.run(wF, 4), jsSession.run(jsF, 4));
    assert.equal(jsHelperCalls, 0);
    // Non-bitwise adds >2^31 must not wrap in i32: 2147483640 + 70*10 = 2147484340
    assert.equal(wF.states[4], 2147484340);
    assert.equal(wF.states[2], 2147484340);
    assert.equal(wF.states[5], 2147484340);
    assertFramesEqual(jsF, wF);

    // The standalone native helper artifact uses fnCount=2 ([toInt32Slow, fn]) with recycled locals
    const helperMod = capturedModules.find((m) => m.info.fnCount === 2);
    assert.ok(helperMod, 'expected compiled native helper Wasm module');
    assert.ok(
      helperMod.info.localCounts[1] < 48,
      `expected < 48 locals with SSA reuse in 70-op chain, got ${helperMod.info.localCounts[1]}`,
    );
  } finally {
    globalThis.WebAssembly.Module = OrigModule;
    globalThis.WebAssembly.Instance = OrigInstance;
  }
});

test('wasmShards: cold else-branch outlining splits large cold else and else-if trees with full parity', () => {
  const ram = { kind: 'memory', name: 'ram' };
  const functions = new Map([
    [
      'bumpCold',
      {
        name: 'bumpCold',
        params: [{ name: 'delta', type: { kind: 'number' } }],
        returns: { kind: 'number' },
        body: {
          operations: [
            { kind: 'parameter', index: 0, result: 0, type: { kind: 'number' } },
            { kind: 'read', resource: 'state', name: 'acc', result: 1, type: { kind: 'number' } },
            {
              kind: 'binary',
              operator: 'add',
              left: 1,
              right: 0,
              result: 2,
              type: { kind: 'number' },
            },
            { kind: 'write', name: 'acc', value: 2 },
            { kind: 'returnValue', value: 2 },
          ],
        },
      },
    ],
  ]);

  // Build >= 40 ops cold else arm using outer free vars (id=0 x, id=4 v1), local, mem, native helper, and conditional OOB
  const coldOps = [
    {
      kind: 'constant',
      constant: { kind: 'number', value: 3 },
      result: 50,
      type: { kind: 'number' },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 500 },
      result: 51,
      type: { kind: 'number' },
    },
    { kind: 'local', local: 0, type: { kind: 'number' }, initial: 4 },
  ];
  let coldCur = 4;
  let coldNext = 52;
  for (let i = 0; i < 36; i++) {
    const out = coldNext++;
    coldOps.push({
      kind: 'binary',
      operator: 'add',
      left: coldCur,
      right: 50,
      result: out,
      type: { kind: 'number' },
    });
    coldCur = out;
  }
  const lrId = coldNext++;
  coldOps.push({ kind: 'localWrite', local: 0, value: coldCur });
  coldOps.push({ kind: 'localRead', local: 0, result: lrId, type: { kind: 'number' } });
  const maskId = coldNext++;
  const maskedId = coldNext++;
  coldOps.push({
    kind: 'constant',
    constant: { kind: 'number', value: 0xffff },
    result: maskId,
    type: { kind: 'number' },
  });
  coldOps.push({
    kind: 'binary',
    operator: 'bitAnd',
    left: lrId,
    right: maskId,
    result: maskedId,
    type: { kind: 'number' },
  });
  // Write maskedId BEFORE conditional OOB store so pre-OOB state write parity is verified
  coldOps.push({ kind: 'write', name: 'y', value: maskedId });
  const memOffId = coldNext++;
  const memValId = coldNext++;
  coldOps.push({
    kind: 'constant',
    constant: { kind: 'number', value: 4 },
    result: memOffId,
    type: { kind: 'number' },
  });
  coldOps.push({ kind: 'store16le', memory: ram, offset: memOffId, value: maskedId });
  coldOps.push({
    kind: 'load16le',
    memory: ram,
    offset: memOffId,
    result: memValId,
    type: { kind: 'number' },
  });
  const helperResId = coldNext++;
  coldOps.push({
    kind: 'callValue',
    name: 'bumpCold',
    args: [{ kind: 'value', value: memValId }],
    result: helperResId,
    type: { kind: 'number' },
  });
  const oobCondId = coldNext++;
  const oobOffId = coldNext++;
  const oobValId = coldNext;
  coldOps.push({
    kind: 'binary',
    operator: 'greaterThan',
    left: 0,
    right: 51,
    result: oobCondId,
    type: { kind: 'bool' },
  });
  coldOps.push({
    kind: 'constant',
    constant: { kind: 'number', value: 999 },
    result: oobOffId,
    type: { kind: 'number' },
  });
  coldOps.push({
    kind: 'constant',
    constant: { kind: 'number', value: 7 },
    result: oobValId,
    type: { kind: 'number' },
  });
  coldOps.push({
    kind: 'if',
    condition: oobCondId,
    yes: { operations: [{ kind: 'store8', memory: ram, offset: oobOffId, value: oobValId }] },
  });

  const ops0 = [
    { kind: 'read', resource: 'state', name: 'x', result: 0, type: { kind: 'number' } },
    { kind: 'read', resource: 'state', name: 'flag', result: 1, type: { kind: 'bool' } },
    { kind: 'read', resource: 'state', name: 'cnt', result: 2, type: { kind: 'number' } },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 1 },
      result: 10,
      type: { kind: 'number' },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 11,
      type: { kind: 'number' },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 0 },
      result: 12,
      type: { kind: 'number' },
    },
    {
      kind: 'constant',
      constant: { kind: 'number', value: 777 },
      result: 13,
      type: { kind: 'number' },
    },
    { kind: 'binary', operator: 'add', left: 0, right: 10, result: 3, type: { kind: 'number' } }, // v0 = x + 1
    { kind: 'binary', operator: 'add', left: 3, right: 11, result: 4, type: { kind: 'number' } }, // v1 = v0 + 2
    { kind: 'write', name: 'cnt', value: 4 },
    {
      kind: 'if',
      condition: 1,
      yes: {
        operations: [
          { kind: 'write', name: 'y', value: 3 },
          { kind: 'write', name: 'acc', value: 4 },
        ],
      },
      no: {
        operations: [
          {
            kind: 'binary',
            operator: 'lessThan',
            left: 2,
            right: 12,
            result: 20,
            type: { kind: 'bool' },
          },
          {
            kind: 'if',
            condition: 20,
            yes: { operations: [{ kind: 'write', name: 'y', value: 13 }] },
            no: { operations: coldOps },
          },
        ],
      },
    },
    // Read y & acc after `if` so reloadLocalIndices + post-if uses are exercised
    { kind: 'read', resource: 'state', name: 'y', result: 300, type: { kind: 'number' } },
    { kind: 'read', resource: 'state', name: 'acc', result: 301, type: { kind: 'number' } },
    {
      kind: 'binary',
      operator: 'add',
      left: 300,
      right: 301,
      result: 302,
      type: { kind: 'number' },
    },
    { kind: 'write', name: 'acc', value: 302 },
    { kind: 'write', name: 'x', value: 3 },
    { kind: 'elapse', duration: 11 },
  ];
  const ops2 = [
    {
      kind: 'constant',
      constant: { kind: 'number', value: 2 },
      result: 0,
      type: { kind: 'number' },
    },
    { kind: 'elapse', duration: 0 },
  ];

  const shardCodeInfos = [];
  let jsHelperCalls = 0;
  const OrigModule = globalThis.WebAssembly.Module;
  const OrigInstance = globalThis.WebAssembly.Instance;
  globalThis.WebAssembly.Module = function SpyModule(bytes) {
    const info = inspectWasmCodeSection(bytes);
    shardCodeInfos.push(info);
    return new OrigModule(bytes);
  };
  globalThis.WebAssembly.Instance = function SpyInstance(module, imports) {
    const env = imports?.env;
    if (env && typeof env.callHelper === 'function') {
      const orig = env.callHelper;
      env.callHelper = (...args) => {
        jsHelperCalls++;
        return orig(...args);
      };
    }
    return new OrigInstance(module, imports);
  };

  try {
    const { jsSession, wasmSession } = createSessionHarness(
      {},
      [
        { pc: 0, nextPc: 2, body: { operations: ops0 } },
        { pc: 2, nextPc: 0, body: { operations: ops2 } },
      ],
      functions,
    );

    // Shard module must contain >= 3 functions (toInt32Slow + outlined cold else + step)
    assert.ok(
      shardCodeInfos.some((info) => info.fnCount >= 3),
      `expected cold else branch outlined into separate Wasm function (fnCount>=3), got ${JSON.stringify(shardCodeInfos)}`,
    );

    // 1) Hot `yes` arm
    const jsHot = makeFrame(jsSession, [0, 10, 0, true, 0, 0, 0, 100, false]);
    const wHot = makeFrame(wasmSession, [0, 10, 0, true, 0, 0, 0, 100, false]);
    assert.equal(wasmSession.run(wHot, 8), jsSession.run(jsHot, 8));
    assertFramesEqual(jsHot, wHot);

    // 2) Cold `else` arm (flag=false, cnt>=0): mirrored mem, native helper, state reload
    const jsCold = makeFrame(jsSession, [0, 10, 0, false, 0, 5, 0, 100, false]);
    const wCold = makeFrame(wasmSession, [0, 10, 0, false, 0, 5, 0, 100, false]);
    assert.equal(wasmSession.run(wCold, 8), jsSession.run(jsCold, 8));
    assert.equal(jsHelperCalls, 0);
    assert.ok(wCold.states[2] > 100);
    assert.ok(wCold.states[4] > wCold.states[2]);
    assertFramesEqual(jsCold, wCold);

    // 3) `else-if` middle fast arm (flag=false, cnt<0) stays fast & matches JS
    const jsMid = makeFrame(jsSession, [0, 10, 0, false, 0, -5, 0, 100, false]);
    const wMid = makeFrame(wasmSession, [0, 10, 0, false, 0, -5, 0, 100, false]);
    assert.equal(wasmSession.run(wMid, 4), jsSession.run(jsMid, 4));
    assert.equal(wMid.states[2], 777);
    assertFramesEqual(jsMid, wMid);

    // 4) BS barrier inside outlined cold branch (y = slot 2)
    const jsBs = makeFrame(jsSession, [0, 10, 0, false, 0, 5, 0, 100, false]);
    const wBs = makeFrame(wasmSession, [0, 10, 0, false, 0, 5, 0, 100, false]);
    jsBs.blockedStates[0] = 1 << 2;
    wBs.blockedStates[0] = 1 << 2;
    assert.equal(wasmSession.run(wBs, 8), jsSession.run(jsBs, 8));
    assert.equal(wBs.publishPending, true);
    assertFramesEqual(jsBs, wBs);

    // 5) BM barrier inside outlined cold branch (ram = bank 0)
    const jsBm = makeFrame(jsSession, [0, 10, 0, false, 0, 5, 0, 100, false]);
    const wBm = makeFrame(wasmSession, [0, 10, 0, false, 0, 5, 0, 100, false]);
    jsBm.blockedMemories[0] = 1;
    wBm.blockedMemories[0] = 1;
    assert.equal(wasmSession.run(wBm, 8), jsSession.run(jsBm, 8));
    assert.equal(wBm.publishPending, true);
    assertFramesEqual(jsBm, wBm);

    // 6) OOB RangeError inside outlined cold branch (x=600 > 500) preserves pre-if and in-branch writes
    const jsOob = makeFrame(jsSession, [0, 600, 0, false, 0, 5, 0, 100, false]);
    const wOob = makeFrame(wasmSession, [0, 600, 0, false, 0, 5, 0, 100, false]);
    assert.throws(() => jsSession.run(jsOob, 8), RangeError);
    assert.throws(() => wasmSession.run(wOob, 8), RangeError);
    assert.equal(wOob.states[5], 603);
    assert.equal(wOob.states[2], (603 + 36 * 3) & 0xffff);
    assertFramesEqual(jsOob, wOob);
  } finally {
    globalThis.WebAssembly.Module = OrigModule;
    globalThis.WebAssembly.Instance = OrigInstance;
  }
});
