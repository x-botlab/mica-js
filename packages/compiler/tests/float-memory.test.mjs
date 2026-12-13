import assert from 'node:assert/strict';
import test from 'node:test';
import { compileBody, compileDirectJit, compileSynchronousBody } from '../dist/index.js';

function createMemoryHost(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const states = new Map([
    ['out32', 0],
    ['out64', 0],
    ['pc', 0],
  ]);
  const sizeFor = (kind) => (kind === 'loadF64le' || kind === 'storeF64le' ? 8 : 4);
  const checkAt = (offset, size) => {
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset))
      throw new TypeError('offset must be a safe integer');
    if (offset < 0 || offset > bytes.length - size)
      throw new RangeError('Memory range is out of bounds');
    return offset;
  };
  return {
    states,
    read: (_res, name) => states.get(name),
    write: (name, value) => states.set(name, value),
    sample: () => undefined,
    intent: () => {},
    resistor: () => [],
    memoryLength: () => bytes.length,
    load: (kind, _mem, offset) => {
      const at = checkAt(offset, sizeFor(kind));
      return kind === 'loadF32le' ? view.getFloat32(at, true) : view.getFloat64(at, true);
    },
    store: (kind, _mem, offset, value) => {
      const at = checkAt(offset, sizeFor(kind));
      if (typeof value !== 'number') throw new TypeError('stored value must be a number');
      if (kind === 'storeF32le') {
        if (value === value) view.setFloat32(at, value, true);
        else view.setUint32(at, 0x7fc00000, true);
      } else if (value === value) {
        view.setFloat64(at, value, true);
      } else {
        view.setUint32(at, 0, true);
        view.setUint32(at + 4, 0x7ff80000, true);
      }
    },
    copyBytes: () => new Uint8Array(),
    send: () => {},
    notify: () => {},
    now: () => 0,
    random: () => 0,
    call: () => undefined,
    assert: () => {},
    debugTrap: () => {},
  };
}

function makeFloatRoundtripRegion(val32, val64, off32 = 0, off64 = 8) {
  let id = 0;
  const ops = [];
  const c = (value) => {
    const r = id++;
    ops.push({
      kind: 'constant',
      constant: { kind: 'number', value },
      result: r,
      type: { kind: 'number' },
    });
    return r;
  };
  const mem = { kind: 'memory', name: 'vfp' };
  const o32 = c(off32);
  const v32 = c(val32);
  const o64 = c(off64);
  const v64 = c(val64);
  ops.push({ kind: 'storeF32le', memory: mem, offset: o32, value: v32 });
  ops.push({ kind: 'storeF64le', memory: mem, offset: o64, value: v64 });
  const r32 = id++;
  ops.push({ kind: 'loadF32le', memory: mem, offset: o32, result: r32, type: { kind: 'number' } });
  const r64 = id++;
  ops.push({ kind: 'loadF64le', memory: mem, offset: o64, result: r64, type: { kind: 'number' } });
  ops.push({ kind: 'write', resource: 'state', name: 'out32', value: r32 });
  ops.push({ kind: 'write', resource: 'state', name: 'out64', value: r64 });
  return { operations: ops };
}

function withElapse(region, duration = 1) {
  const maxId = region.operations.reduce(
    (max, op) => ('result' in op && op.result > max ? op.result : max),
    -1,
  );
  const durId = maxId + 1;
  return {
    operations: [
      ...region.operations,
      {
        kind: 'constant',
        constant: { kind: 'number', value: duration },
        result: durId,
        type: { kind: 'number' },
      },
      { kind: 'elapse', duration: durId },
    ],
  };
}

test('loadF32le/storeF32le/loadF64le/storeF64le behave identically in interpreter, synchronous, and direct JIT', () => {
  const cases = [
    [1.5, -0.125],
    [-0, -0],
    [1 + 2 ** -24, 1 + 2 ** -52], // tests f32 rounding vs f64 precision
    [2 ** -149, Number.MIN_VALUE], // subnormals
    [Infinity, -Infinity],
    [Number.NaN, Number.NaN],
    [Infinity + -Infinity, Infinity + -Infinity], // x86-64 indefinite negative NaN -> canonical positive quiet NaN
  ];

  for (const [v32, v64] of cases) {
    const region = makeFloatRoundtripRegion(v32, v64);

    // 1. Generic interpreter
    const interpBytes = new Uint8Array(16);
    const interpHost = createMemoryHost(interpBytes);
    const gen = compileBody(region)(interpHost);
    while (!gen.next().done);

    // 2. Synchronous compiler
    const syncBytes = new Uint8Array(16);
    const syncHost = createMemoryHost(syncBytes);
    const syncProg = compileSynchronousBody(region, { bindResources: true, directResources: true });
    assert.ok(syncProg);
    syncProg.bind(syncHost)();

    // 3. Direct JIT
    const jitBytes = new Uint8Array(16);
    const binding = {
      states: new Map([
        ['pc', 0],
        ['out32', 1],
        ['out64', 2],
      ]),
      memories: new Map([['vfp', 0]]),
      pc: { name: 'pc', index: 0 },
    };
    const jitProg = compileDirectJit([{ pc: 0, nextPc: 2, body: withElapse(region) }], binding);
    assert.ok(jitProg);
    const frame = {
      time: 0,
      due: 0,
      resume: 0,
      stopAfterInstruction: false,
      publishPending: false,
      states: [0, 0, 0],
      memories: [jitBytes],
      memoryViews: [new DataView(jitBytes.buffer)],
      stateDirty: new Int32Array(1),
      memoryDirty: new Int32Array(1),
      locals: new Array(jitProg.localCount),
    };
    assert.equal(jitProg.run(frame, 1), 'deadline');

    assert.deepEqual(syncBytes, interpBytes);
    assert.deepEqual(jitBytes, interpBytes);
    if (Number.isNaN(v32)) {
      assert.ok(Number.isNaN(interpHost.states.get('out32')));
      assert.ok(Number.isNaN(syncHost.states.get('out32')));
      assert.ok(Number.isNaN(frame.states[1]));
    } else {
      assert.ok(Object.is(syncHost.states.get('out32'), interpHost.states.get('out32')));
      assert.ok(Object.is(frame.states[1], interpHost.states.get('out32')));
    }
    if (Number.isNaN(v64)) {
      assert.ok(Number.isNaN(interpHost.states.get('out64')));
      assert.ok(Number.isNaN(syncHost.states.get('out64')));
      assert.ok(Number.isNaN(frame.states[2]));
    } else {
      assert.ok(Object.is(syncHost.states.get('out64'), interpHost.states.get('out64')));
      assert.ok(Object.is(frame.states[2], interpHost.states.get('out64')));
    }
  }
});

test('float load/store bounds and type validation match contract', () => {
  const binding = {
    states: new Map([
      ['pc', 0],
      ['out32', 1],
      ['out64', 2],
    ]),
    memories: new Map([['vfp', 0]]),
    pc: { name: 'pc', index: 0 },
  };
  const makeDirectFrame = (len, localCount) => {
    const bytes = new Uint8Array(len);
    return {
      time: 0,
      due: 0,
      resume: 0,
      stopAfterInstruction: false,
      publishPending: false,
      states: [0, 0, 0],
      memories: [bytes],
      memoryViews: [new DataView(bytes.buffer)],
      stateDirty: new Int32Array(1),
      memoryDirty: new Int32Array(1),
      locals: new Array(localCount),
    };
  };

  // storeF64le at offset 9 in 16-byte buffer (needs 8 bytes -> out of bounds)
  const oobProg = compileDirectJit(
    [{ pc: 0, nextPc: 2, body: withElapse(makeFloatRoundtripRegion(1, 2, 0, 9)) }],
    binding,
  );
  assert.throws(() => oobProg.run(makeDirectFrame(16, oobProg.localCount), 1), RangeError);

  // Non-number value rejected
  const badValRegion = {
    operations: [
      {
        kind: 'constant',
        constant: { kind: 'number', value: 0 },
        result: 0,
        type: { kind: 'number' },
      },
      {
        kind: 'constant',
        constant: { kind: 'bool', value: true },
        result: 1,
        type: { kind: 'bool' },
      },
      { kind: 'storeF32le', memory: { kind: 'memory', name: 'vfp' }, offset: 0, value: 1 },
    ],
  };
  const badProg = compileDirectJit([{ pc: 0, nextPc: 2, body: withElapse(badValRegion) }], binding);
  assert.throws(() => badProg.run(makeDirectFrame(16, badProg.localCount), 1), TypeError);
});

test('storeF32le and storeF64le canonicalize indefinite NaN to positive quiet NaN bytes', () => {
  const negNanRegion = {
    operations: [
      {
        kind: 'constant',
        constant: { kind: 'number', value: Infinity },
        result: 0,
        type: { kind: 'number' },
      },
      {
        kind: 'constant',
        constant: { kind: 'number', value: -Infinity },
        result: 1,
        type: { kind: 'number' },
      },
      { kind: 'binary', operator: 'add', left: 0, right: 1, result: 2, type: { kind: 'number' } },
      {
        kind: 'constant',
        constant: { kind: 'number', value: 0 },
        result: 3,
        type: { kind: 'number' },
      },
      {
        kind: 'constant',
        constant: { kind: 'number', value: 8 },
        result: 4,
        type: { kind: 'number' },
      },
      { kind: 'storeF32le', memory: { kind: 'memory', name: 'vfp' }, offset: 3, value: 2 },
      { kind: 'storeF64le', memory: { kind: 'memory', name: 'vfp' }, offset: 4, value: 2 },
    ],
  };
  const expected = Uint8Array.from([
    0x00, 0x00, 0xc0, 0x7f, 0, 0, 0, 0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xf8, 0x7f,
  ]);

  const interpBytes = new Uint8Array(16);
  const gen = compileBody(negNanRegion)(createMemoryHost(interpBytes));
  while (!gen.next().done);
  assert.deepEqual(interpBytes, expected);

  const syncBytes = new Uint8Array(16);
  const syncProg = compileSynchronousBody(negNanRegion, {
    bindResources: true,
    directResources: true,
  });
  syncProg.bind(createMemoryHost(syncBytes))();
  assert.deepEqual(syncBytes, expected);

  const jitBytes = new Uint8Array(16);
  const binding = {
    states: new Map([['pc', 0]]),
    memories: new Map([['vfp', 0]]),
    pc: { name: 'pc', index: 0 },
  };
  const jitProg = compileDirectJit([{ pc: 0, nextPc: 2, body: withElapse(negNanRegion) }], binding);
  jitProg.run(
    {
      time: 0,
      due: 0,
      resume: 0,
      stopAfterInstruction: false,
      publishPending: false,
      states: [0],
      memories: [jitBytes],
      memoryViews: [new DataView(jitBytes.buffer)],
      stateDirty: new Int32Array(1),
      memoryDirty: new Int32Array(1),
      locals: new Array(jitProg.localCount),
    },
    1,
  );
  assert.deepEqual(jitBytes, expected);
});
