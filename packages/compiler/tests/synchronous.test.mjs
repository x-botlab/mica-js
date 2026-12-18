import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import {
  compileBody,
  compileSynchronousBody,
  createSynchronousFunctionLibrary,
} from '../dist/index.js';

/**
 * Differential tests: every supported synchronous body must perform exactly the generic
 * generator body's device-visible operations, in the same order, with the same values and
 * failure prefix. Function-call entries are intentionally not part of the comparison: the
 * synchronous compiler replaces `host.call`/delegate with direct calls.
 */

let nextResultId = 0;

function regionBuilder() {
  const operations = [];
  const value = (operation, type = 'number') => {
    const result = nextResultId++;
    operations.push({ ...operation, result, type: { kind: type } });
    return result;
  };
  const op = (operation) => {
    operations.push(operation);
  };
  return {
    operations,
    value,
    op,
    constant: (literal) =>
      value(
        {
          kind: 'constant',
          constant:
            typeof literal === 'boolean'
              ? { kind: 'bool', value: literal }
              : { kind: 'number', value: literal },
        },
        typeof literal === 'boolean' ? 'bool' : 'number',
      ),
    read: (name, type = 'number', resource = 'state') =>
      value({ kind: 'read', resource, name }, type),
    write: (name, valueId) => op({ kind: 'write', resource: 'state', name, value: valueId }),
    binary: (operator, left, right, type = 'number') =>
      value({ kind: 'binary', operator, left, right }, type),
    unary: (operator, input, type = 'number') =>
      value({ kind: 'unary', operator, value: input }, type),
    local: (id, initial, type = 'number') =>
      op({ kind: 'local', local: id, type: { kind: type }, initial }),
    localRead: (id, type = 'number') => value({ kind: 'localRead', local: id }, type),
    localWrite: (id, input) => op({ kind: 'localWrite', local: id, value: input }),
    call: (name, args = [], pure = false) =>
      op({
        kind: 'call',
        name,
        pure,
        args: args.map((arg) => (typeof arg === 'object' ? arg : { kind: 'value', value: arg })),
      }),
    callValue: (name, args = [], pure = false) =>
      value(
        {
          kind: 'callValue',
          name,
          pure,
          args: args.map((arg) => (typeof arg === 'object' ? arg : { kind: 'value', value: arg })),
        },
        'number',
      ),
    readSample: (pin) => value({ kind: 'readSample', pin: { kind: 'pin', name: pin } }, 'sample'),
    writeIntent: (pin, valueId) =>
      op({ kind: 'writeIntent', pin: { kind: 'pin', name: pin }, value: valueId }),
    resistor: (pin, resistance) =>
      value({ kind: 'resistor', to: { kind: 'pin', name: pin }, resistance }, 'intent'),
    load16le: (memory, offset) =>
      value({ kind: 'load16le', memory: { kind: 'memory', name: memory }, offset }),
    store16le: (memory, offset, valueId) =>
      op({
        kind: 'store16le',
        memory: { kind: 'memory', name: memory },
        offset,
        value: valueId,
      }),
    copyBytes: (memory, offset, length) =>
      value(
        { kind: 'copyBytes', memory: { kind: 'memory', name: memory }, offset, length },
        'bytes',
      ),
    send: (channel, valueId) => op({ kind: 'send', channel, value: valueId }),
    now: () => value({ kind: 'now' }),
    reactionValue: (binding, type = 'number') => value({ kind: 'reactionValue', binding }, type),
    reactionCapture: (index, type = 'number') => value({ kind: 'reactionCapture', index }, type),
    if: (condition, yes, no) => op({ kind: 'if', condition, yes, no }),
    while: (test, body) =>
      op({ kind: 'while', test: { type: { kind: 'bool' }, body: test }, body }),
    returnValue: (valueId) => op({ kind: 'returnValue', value: valueId }),
    return: () => op({ kind: 'return' }),
    yield: (valueId) => op({ kind: 'yield', value: valueId }),
    wait: (duration) => op({ kind: 'wait', duration }),
    elapse: (duration) => op({ kind: 'elapse', duration }),
    redirect: (target, delay) => op({ kind: 'redirect', target, delay }),
    stop: () => op({ kind: 'stop' }),
    assert: (condition, message) => op({ kind: 'assert', condition, message }),
  };
}

function block(build) {
  const b = regionBuilder();
  build(b);
  return { operations: b.operations };
}

function makeHost(initial = {}, options = {}) {
  const state = new Map(Object.entries(initial.states ?? {}));
  const memories = new Map();
  for (const [name, bytes] of Object.entries(initial.memories ?? {}))
    memories.set(name, Uint8Array.from(bytes));
  const samples = new Map(Object.entries(initial.samples ?? {}));
  const constants = new Map(Object.entries(initial.constants ?? {}));
  const entries = [];
  const functions = initial.functions ?? new Map();
  let bindCalls = 0;
  const host = {
    entries,
    state,
    memories,
    bindCalls: () => bindCalls,
    effects: () => entries.filter((entry) => entry[0] !== 'call'),
    read(kind, name) {
      entries.push(['read', kind, name]);
      if (kind === 'const' || kind === 'property') {
        if (!constants.has(name)) throw new Error(`Unknown ${kind} ${name}`);
        return constants.get(name);
      }
      return state.get(name);
    },
    write(name, value) {
      entries.push(['write', name, value]);
      if (!state.has(name)) throw new Error(`Unknown state ${name}`);
      state.set(name, value);
    },
    sample(pin) {
      entries.push(['sample', pin]);
      if (!samples.has(pin)) throw new Error(`Unknown pin ${pin}`);
      return samples.get(pin);
    },
    intent(pin, value) {
      entries.push(['intent', pin, value]);
    },
    resistor(pin, resistance) {
      entries.push(['resistor', pin, resistance]);
      if (!samples.has(pin)) throw new Error(`Unknown pin ${pin}`);
      return Object.freeze([{ pin, resistance }]);
    },
    load(kind, memory, offset) {
      entries.push(['load', kind, memory, offset]);
      const bytes = memories.get(memory);
      if (!bytes) throw new Error(`Unknown memory ${memory}`);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const size = kind.startsWith('load8') ? 1 : kind.startsWith('load16') ? 2 : 4;
      if (!Number.isInteger(offset) || offset < 0 || offset + size > bytes.length)
        throw new RangeError('Memory range is out of bounds');
      if (size === 1) return bytes[offset];
      return size === 2
        ? view.getUint16(offset, kind.endsWith('le'))
        : view.getUint32(offset, kind.endsWith('le'));
    },
    store(kind, memory, offset, stored) {
      entries.push(['store', kind, memory, offset, stored]);
      const bytes = memories.get(memory);
      if (!bytes) throw new Error(`Unknown memory ${memory}`);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const size = kind.startsWith('store8') ? 1 : kind.startsWith('store16') ? 2 : 4;
      if (!Number.isInteger(offset) || offset < 0 || offset + size > bytes.length)
        throw new RangeError('Memory range is out of bounds');
      if (size === 1) bytes[offset] = stored;
      else if (size === 2) view.setUint16(offset, stored, kind.endsWith('le'));
      else view.setUint32(offset, stored, kind.endsWith('le'));
    },
    copyBytes(memory, offset, length) {
      entries.push(['copyBytes', memory, offset, length]);
      const bytes = memories.get(memory);
      if (!bytes) throw new Error(`Unknown memory ${memory}`);
      return bytes.slice(offset, offset + length);
    },
    memoryLength(memory) {
      entries.push(['memoryLength', memory]);
      const bytes = memories.get(memory);
      if (!bytes) throw new Error(`Unknown memory ${memory}`);
      return bytes.length;
    },
    send(channel, value) {
      entries.push(['send', channel, value]);
    },
    notify(notification) {
      entries.push(['notify', notification]);
    },
    now() {
      entries.push(['now']);
      return 17;
    },
    random() {
      entries.push(['random']);
      return 0.25;
    },
    assert(condition, message) {
      entries.push(['assert', condition, message]);
      if (condition !== true)
        throw new Error(message === undefined ? 'Assertion failed' : String(message));
    },
    call(name, args) {
      entries.push(['call', name]);
      if (options.noCall) throw new Error(`Unexpected host.call ${name}`);
      const fn = functions.get(name);
      if (fn === undefined) throw new Error(`Unknown function ${name}`);
      return compileBody(fn)(host, args);
    },
    bind(specs) {
      bindCalls += 1;
      return specs.map(([kind, name]) => {
        if (kind === 'state') {
          return {
            read: () => host.read('state', name),
            write: (value) => host.write(name, value),
          };
        }
        if (kind === 'pin') {
          return {
            sample: () => host.sample(name),
            intent: (value) => host.intent(name, value),
            resistor: (resistance) => host.resistor(name, resistance),
          };
        }
        return {
          load8: (offset) => host.load('load8', name, offset),
          load16le: (offset) => host.load('load16le', name, offset),
          load16be: (offset) => host.load('load16be', name, offset),
          load32le: (offset) => host.load('load32le', name, offset),
          load32be: (offset) => host.load('load32be', name, offset),
          store8: (offset, value) => host.store('store8', name, offset, value),
          store16le: (offset, value) => host.store('store16le', name, offset, value),
          store16be: (offset, value) => host.store('store16be', name, offset, value),
          store32le: (offset, value) => host.store('store32le', name, offset, value),
          store32be: (offset, value) => host.store('store32be', name, offset, value),
          length: () => host.memoryLength(name),
          copy: (offset, length) => host.copyBytes(name, offset, length),
        };
      });
    },
  };
  return host;
}

function runGenerator(region, options) {
  const host = makeHost(options);
  const execution = compileBody(region)(host, options.args ?? [], options.reaction);
  const step = execution.next();
  assert.equal(step.done, true, 'generator body completed');
  return { host, value: step.value };
}

function runSync(region, options) {
  const host = makeHost({ ...options, noCall: true });
  const program = compileSynchronousBody(region, {
    resolveFunction: (name) => options.functions?.get(name),
  });
  assert.ok(program, 'synchronous program compiled');
  const runner = program.bind(host);
  let value;
  let error;
  try {
    value = runner(options.args ?? [], options.reaction);
  } catch (cause) {
    error = cause;
  }
  return { host, value, error, program };
}

function compare(region, options) {
  const generic = runGenerator(region, options);
  const sync = runSync(region, options);
  assert.deepEqual(sync.host.effects(), generic.host.effects(), 'same ordered host effects');
  assert.deepEqual([...sync.host.state], [...generic.host.state], 'same state');
  for (const [name, bytes] of generic.host.memories)
    assert.deepEqual([...sync.host.memories.get(name)], [...bytes], `same memory ${name}`);
  assert.deepEqual(sync.value, generic.value, 'same return value');
  return { generic, sync };
}

test('synchronous body matches generator control flow, locals and returnValue', () => {
  const b = regionBuilder();
  const zero = b.constant(0);
  b.local(0, zero);
  const test = block((condition) => {
    const i = condition.localRead(0);
    const three = condition.constant(3);
    condition.yield(condition.binary('lessThan', i, three));
  });
  const body = block((loop) => {
    const n = loop.read('n');
    loop.write('n', loop.binary('add', n, loop.constant(2)));
    const current = loop.localRead(0);
    loop.localWrite(0, loop.binary('add', current, loop.constant(1)));
  });
  b.while(test, body);
  b.returnValue(b.read('n'));
  const region = { operations: b.operations };
  const result = compare(region, { states: { n: 4 } });
  assert.equal(result.sync.value, 10);
  assert.equal(result.sync.host.state.get('n'), 10);
});

test('synchronous calls are direct and preserve args, returns and call order', () => {
  const add = block((b) => {
    const a = b.value({ kind: 'parameter', index: 0 });
    const c = b.value({ kind: 'parameter', index: 1 });
    b.returnValue(b.binary('add', a, c));
  });
  const twice = block((b) => {
    const value = b.value({ kind: 'parameter', index: 0 });
    const call = b.callValue('add', [value, value]);
    b.returnValue(call);
  });
  const b = regionBuilder();
  const a = b.constant(5);
  const c = b.constant(9);
  const sum = b.callValue('add', [a, c]);
  const doubled = b.callValue('twice', [sum]);
  b.send('out', doubled);
  const functions = new Map([
    ['add', add],
    ['twice', twice],
  ]);
  const result = compare({ operations: b.operations }, { functions });
  assert.deepEqual(
    result.sync.host.entries.filter((entry) => entry[0] === 'send'),
    [['send', 'out', 28]],
  );
  assert.deepEqual(result.sync.program.functions, ['add', 'twice']);
  assert.equal(result.sync.host.bindCalls() > 0, false, 'this body has no fixed resources');
});

test('recursive and mutually recursive call graphs fail closed', () => {
  const recursive = block((b) => {
    const n = b.value({ kind: 'parameter', index: 0 });
    const zero = b.constant(0);
    const positive = b.binary('greaterThan', n, zero);
    b.if(
      positive,
      block((yes) => {
        const next = yes.binary('subtract', n, yes.constant(1));
        yes.returnValue(yes.callValue('recursive', [next]));
      }),
      block((no) => no.returnValue(no.constant(7))),
    );
  });
  const root = regionBuilder();
  root.send('out', root.callValue('recursive', [root.constant(3)]));
  assert.equal(
    compileSynchronousBody(
      { operations: root.operations },
      { resolveFunction: (name) => (name === 'recursive' ? recursive : undefined) },
    ),
    undefined,
  );

  const mutualA = block((b) => {
    b.returnValue(b.callValue('mutualB', []));
  });
  const mutualB = block((b) => {
    b.returnValue(b.callValue('mutualA', []));
  });
  const mutualRoot = regionBuilder();
  mutualRoot.call('mutualA');
  const functions = new Map([
    ['mutualA', mutualA],
    ['mutualB', mutualB],
  ]);
  assert.equal(
    compileSynchronousBody(
      { operations: mutualRoot.operations },
      { resolveFunction: (name) => functions.get(name) },
    ),
    undefined,
  );
});

test('reaction previous, current and captures match the generator', () => {
  const b = regionBuilder();
  const previous = b.reactionValue('previous');
  const current = b.reactionValue('current');
  const captured = b.reactionCapture(0);
  b.send('previous', previous);
  b.send('current', current);
  b.send('captured', captured);
  const region = { operations: b.operations };
  const reaction = { previous: 2, current: 5, captures: [11] };
  const result = compare(region, { reaction });
  assert.deepEqual(
    result.sync.host.entries.filter((entry) => entry[0] === 'send'),
    [
      ['send', 'previous', 2],
      ['send', 'current', 5],
      ['send', 'captured', 11],
    ],
  );
});

test('callees do not inherit the reaction frame', () => {
  const probe = block((b) => {
    b.send('calleeCurrent', b.reactionValue('current'));
  });
  const root = regionBuilder();
  root.call('probe');
  const functions = new Map([['probe', probe]]);
  const frame = { previous: 1, current: 2, captures: [] };
  const program = compileSynchronousBody(
    { operations: root.operations },
    { resolveFunction: (name) => functions.get(name) },
  );
  assert.ok(program);

  const genericHost = makeHost({ functions });
  const generic = compileBody({ operations: root.operations })(genericHost, [], frame);
  assert.throws(() => generic.next(), /Reaction value requires a reaction frame/u);

  const syncHost = makeHost({ functions, noCall: true });
  assert.throws(
    () => program.bind(syncHost)([], frame),
    /Reaction value requires a reaction frame/u,
  );
});

test('state, memory, pins, intents, resistors and copies use the same operations', () => {
  const b = regionBuilder();
  const offset = b.constant(1);
  const value = b.constant(0x1234);
  b.store16le('ram', offset, value);
  const loaded = b.load16le('ram', offset);
  b.send('loaded', loaded);
  const pin = b.readSample('line');
  const intent = b.resistor('line', b.constant(1000));
  b.writeIntent('line', intent);
  b.send('flipped', pin);
  const copied = b.copyBytes('ram', offset, b.constant(2));
  b.send('copyLength', b.value({ kind: 'length', value: copied }, 'number'));
  const region = { operations: b.operations };
  const result = compare(region, {
    states: { n: 0 },
    memories: { ram: new Uint8Array(8) },
    samples: { line: { level: 'high', voltage: 3.3, status: 'valid' } },
  });
  assert.equal(result.sync.value, undefined);
  assert.deepEqual([...result.sync.host.memories.get('ram')], [0, 0x34, 0x12, 0, 0, 0, 0, 0]);
});

test('resource parameters in compiled callees keep generic host calls', () => {
  const readPin = block((b) => {
    const pin = b.value(
      { kind: 'readSample', pin: { kind: 'parameter', resource: 'pin', index: 0 } },
      'sample',
    );
    b.returnValue(pin);
  });
  const readMemory = block((b) => {
    const offset = b.constant(0);
    const value = b.value(
      {
        kind: 'load16le',
        memory: { kind: 'parameter', resource: 'memory', index: 0 },
        offset,
      },
      'number',
    );
    b.returnValue(value);
  });
  const b = regionBuilder();
  const sampled = b.callValue('readPin', [{ kind: 'pin', name: 'line' }]);
  const loaded = b.callValue('readMemory', [{ kind: 'memory', name: 'ram' }]);
  b.send('sample', sampled);
  b.send('loaded', loaded);
  const functions = new Map([
    ['readPin', readPin],
    ['readMemory', readMemory],
  ]);
  const result = compare(
    { operations: b.operations },
    {
      functions,
      states: { n: 0 },
      memories: { ram: Uint8Array.from([0x34, 0x12]) },
      samples: { line: { level: 'high', voltage: 3.3, status: 'valid' } },
    },
  );
  assert.deepEqual(
    result.sync.host.entries.filter((entry) => entry[0] === 'send'),
    [
      ['send', 'sample', { level: 'high', voltage: 3.3, status: 'valid' }],
      ['send', 'loaded', 0x1234],
    ],
  );
});

test('a resource name error stays at its operation and is not raised by bind', () => {
  const missing = block((b) => {
    const offset = b.constant(0);
    const value = b.load16le('absent', offset);
    b.send('value', value);
  });
  const b = regionBuilder();
  const flag = b.read('flag', 'bool');
  b.if(
    flag,
    missing,
    block((no) => no.send('skipped', no.constant(1))),
  );
  const region = { operations: b.operations };
  const program = compileSynchronousBody(region, {
    resolveFunction: () => undefined,
  });
  assert.ok(program);
  const host = makeHost({ states: { flag: false } });
  const runner = program.bind(host);
  assert.equal(host.bindCalls(), 1, 'binding is lazy and succeeds');
  assert.equal(host.entries.length, 0, 'binding performs no resource operation');
  runner();
  assert.deepEqual(
    host.entries.filter((entry) => entry[0] === 'send'),
    [['send', 'skipped', 1]],
  );
  const failingHost = makeHost({ states: { flag: true } });
  const failing = program.bind(failingHost);
  assert.throws(() => failing(), /Unknown memory absent/u);
});

test('a compiled function failure preserves the prefix and the original error', () => {
  const explode = block((b) => {
    const one = b.constant(1);
    b.write('marker', one);
    const offset = b.constant(0);
    b.load16le('absent', offset);
  });
  const b = regionBuilder();
  b.call('explode');
  const functions = new Map([['explode', explode]]);
  const program = compileSynchronousBody(
    { operations: b.operations },
    { resolveFunction: (name) => functions.get(name) },
  );
  assert.ok(program);
  const syncHost = makeHost({ states: { marker: 0 }, noCall: true });
  assert.throws(() => program.bind(syncHost)(), /Unknown memory absent/u);
  assert.equal(syncHost.state.get('marker'), 1, 'successful prefix persisted');

  const genericHost = makeHost({ states: { marker: 0 }, functions });
  const generic = compileBody({ operations: b.operations })(genericHost, []);
  assert.throws(() => generic.next(), /Unknown memory absent/u);
  assert.equal(genericHost.state.get('marker'), 1);
  assert.deepEqual(syncHost.effects(), genericHost.effects(), 'same prefix before the failure');
});

test('unsupported suspension, redirect, stop and unresolved calls reject the whole body', () => {
  const directWait = regionBuilder();
  directWait.wait(directWait.constant(1));
  assert.equal(compileSynchronousBody({ operations: directWait.operations }), undefined);

  const directStop = regionBuilder();
  directStop.stop();
  assert.equal(compileSynchronousBody({ operations: directStop.operations }), undefined);

  const directRedirect = regionBuilder();
  directRedirect.redirect(directRedirect.constant(1), directRedirect.constant(2));
  assert.equal(compileSynchronousBody({ operations: directRedirect.operations }), undefined);

  const caller = regionBuilder();
  caller.call('missing');
  assert.equal(compileSynchronousBody({ operations: caller.operations }), undefined);

  const slow = block((b) => b.elapse(b.constant(1)));
  const transitive = regionBuilder();
  transitive.call('slow');
  assert.equal(
    compileSynchronousBody(
      { operations: transitive.operations },
      { resolveFunction: (name) => (name === 'slow' ? slow : undefined) },
    ),
    undefined,
  );
});

test('a host without bind still gets a synchronous runner with generic host operations', () => {
  const b = regionBuilder();
  const n = b.read('n');
  b.write('n', b.binary('add', n, b.constant(1)));
  b.send('n', b.read('n'));
  const region = { operations: b.operations };
  const host = makeHost({ states: { n: 4 } });
  delete host.bind;
  const program = compileSynchronousBody(region);
  assert.ok(program);
  const runner = program.bind(host);
  assert.equal(runner(), undefined);
  assert.equal(host.state.get('n'), 5);
  assert.deepEqual(host.entries.at(-1), ['send', 'n', 5]);
});

test('bindResources:false keeps the generic host path even when bind exists', () => {
  const b = regionBuilder();
  const n = b.read('n');
  b.write('n', b.binary('add', n, b.constant(1)));
  b.send('n', b.read('n'));
  const region = { operations: b.operations };
  const host = makeHost({ states: { n: 4 } });
  const program = compileSynchronousBody(region, { bindResources: false });
  assert.ok(program);
  assert.deepEqual(program.resources, [[]]);
  assert.equal(program.source.includes('F.h'), false, 'no handle accesses are emitted');
  const runner = program.bind(host);
  runner();
  assert.equal(host.bindCalls(), 0, 'the switch suppresses host.bind');
  assert.equal(host.state.get('n'), 5);
  assert.deepEqual(
    host.entries.map(([kind]) => kind),
    ['read', 'write', 'read', 'send'],
  );
});

test('one program binds independent handles for two instances', () => {
  const add = block((b) => {
    const value = b.value({ kind: 'parameter', index: 0 });
    b.returnValue(b.binary('add', value, b.constant(10)));
  });
  const b = regionBuilder();
  b.send('result', b.callValue('add', [b.read('n')]));
  const program = compileSynchronousBody(
    { operations: b.operations },
    { resolveFunction: (name) => (name === 'add' ? add : undefined) },
  );
  assert.ok(program);
  const first = makeHost({ states: { n: 1 } });
  const second = makeHost({ states: { n: 20 } });
  program.bind(first)();
  program.bind(second)();
  assert.equal(first.state.get('n'), 1, 'reads do not mutate state');
  assert.equal(second.state.get('n'), 20);
  assert.deepEqual(
    first.entries.filter((entry) => entry[0] === 'send'),
    [['send', 'result', 11]],
  );
  assert.deepEqual(
    second.entries.filter((entry) => entry[0] === 'send'),
    [['send', 'result', 30]],
  );
});

test('directResources and hoistConstResistors inline unsubscribed state, memory, and pin ops with safe fallbacks', () => {
  const b = regionBuilder();
  const s = b.value({ kind: 'readSample', pin: { kind: 'pin', name: 'sig' } }, 'sample');
  const lvl = b.value({ kind: 'field', value: s, field: 'level' }, 'enum');
  const prevCount = b.read('count');
  const isHigh = b.binary(
    'equal',
    lvl,
    b.value(
      { kind: 'constant', constant: { kind: 'enum', name: 'Logic', member: 'high' } },
      'enum',
    ),
  );
  const nextCount = b.binary('add', prevCount, b.constant(1));
  b.write('count', nextCount);
  const off = b.constant(0);
  const loaded = b.value({
    kind: 'load16le',
    memory: { kind: 'memory', name: 'ram' },
    offset: off,
  });
  b.operations.push({
    kind: 'store16le',
    memory: { kind: 'memory', name: 'ram' },
    offset: b.constant(2),
    value: b.binary('add', loaded, nextCount),
  });
  const res = b.value(
    { kind: 'resistor', to: { kind: 'pin', name: 'vdd' }, resistance: b.constant(25) },
    'intent',
  );
  const intent = b.value({ kind: 'combineIntents', values: [res] }, 'intent');
  b.operations.push({
    kind: 'if',
    condition: isHigh,
    yes: {
      operations: [{ kind: 'writeIntent', pin: { kind: 'pin', name: 'out' }, value: intent }],
    },
  });

  const program = compileSynchronousBody(
    { operations: b.operations },
    { directResources: true, hoistConstResistors: true },
  );
  assert.ok(program);
  assert.equal(program.source.includes('const DS = D?.states'), true);
  assert.equal(program.source.includes('const CI = F.ci[0]'), true);

  const host = makeHost({
    states: { count: 4 },
    memories: { ram: [0x10, 0x00, 0, 0] },
    samples: {
      sig: { voltage: 3.3, level: 'high', status: 'valid' },
      vdd: { voltage: 3.3 },
      out: { voltage: 0 },
    },
  });
  const stateSlot = { version: 0, subscribers: new Set() };
  const memSlot = { version: 0, subscribers: new Set() };
  const outPin = { intent: null, sample: { voltage: 0 } };
  const sigPin = { intent: null, sample: { voltage: 3.3, level: 'high', status: 'valid' } };
  const ramBytes = host.memories.get('ram');
  const ramView = new DataView(ramBytes.buffer, ramBytes.byteOffset, ramBytes.byteLength);
  let stateDirtyCalls = 0;
  let versionEpochs = 0;
  let markPinCalls = 0;
  let fallbackWrites = 0;
  const specMap = program.resources[0];
  const stateValues = [4];
  const stateIdxArr = new Int32Array(specMap.length).fill(-1);
  const pinIdxArr = new Int32Array(specMap.length).fill(-1);
  const deferred = new Uint8Array(4);
  const pins = new Array(specMap.length);
  const memBytes = new Array(specMap.length);
  const memViews = new Array(specMap.length);
  const memLens = new Int32Array(specMap.length);
  const stateSlots = new Array(specMap.length);
  const memSlots = new Array(specMap.length);
  const codeMask = new Uint8Array(specMap.length);
  specMap.forEach(([kind, name], idx) => {
    if (kind === 'state' && name === 'count') {
      stateIdxArr[idx] = 0;
      stateSlots[idx] = stateSlot;
    } else if (kind === 'pin' && name === 'sig') {
      pins[idx] = sigPin;
      pinIdxArr[idx] = 0;
    } else if (kind === 'pin' && name === 'out') {
      pins[idx] = outPin;
      pinIdxArr[idx] = 1;
    } else if (kind === 'memory' && name === 'ram') {
      memBytes[idx] = ramBytes;
      memViews[idx] = ramView;
      memLens[idx] = ramBytes.length;
      memSlots[idx] = memSlot;
    }
  });
  const directHost = {
    ...host,
    bind: (specs) => {
      const bound = makeHost({
        states: { count: 4 },
        memories: { ram: [0x10, 0x00, 0, 0] },
        samples: { sig: sigPin.sample, vdd: { voltage: 3.3 }, out: outPin.sample },
      }).bind(specs);
      return specs.map(([kind, name], i) =>
        kind === 'state' && name === 'count'
          ? {
              ...bound[i],
              write: (v) => {
                fallbackWrites++;
                stateValues[0] = v;
              },
            }
          : bound[i],
      );
    },
    bindDirect: () => ({
      states: stateValues,
      stateIndices: stateIdxArr,
      stateSlots,
      markStateDirty: () => {
        stateDirtyCalls++;
      },
      bumpVersionEpoch: () => {
        versionEpochs++;
      },
      pins,
      pinSlots: pinIdxArr,
      deferred,
      markPin: () => {
        markPinCalls++;
      },
      memoryBytes: memBytes,
      memoryViews: memViews,
      memoryLengths: memLens,
      memorySlots: memSlots,
      memoryCodeMask: codeMask,
    }),
  };

  const runner = program.bind(directHost);
  runner();
  assert.equal(stateValues[0], 5);
  assert.equal(stateDirtyCalls, 1);
  assert.equal(stateSlot.version, 1);
  assert.equal(memSlot.version, 1);
  assert.equal(versionEpochs, 2);
  assert.equal(ramView.getUint16(2, true), 0x10 + 5);
  assert.equal(markPinCalls, 1);
  assert.equal(fallbackWrites, 0);

  // Adding a state subscriber automatically falls back to R[i].write without rebuilding.
  stateSlot.subscribers.add({});
  runner();
  assert.equal(fallbackWrites, 1);
});

test('directResources reads masked const and property values without host.read and falls back when unmasked', () => {
  const b = regionBuilder();
  const width = b.read('WIDTH', 'number', 'const');
  const rate = b.read('rate', 'number', 'property');
  const dyn = b.read('DYN', 'number', 'const');
  b.send('sum', b.binary('add', b.binary('add', width, rate), dyn));
  const program = compileSynchronousBody({ operations: b.operations }, { directResources: true });
  assert.ok(program);
  assert.equal(program.source.includes('DC = D?.constants'), true);

  const host = makeHost({ constants: { WIDTH: 320, rate: 60, DYN: 5 } });
  const specs = program.resources[0];
  const constants = new Array(specs.length);
  const constantMask = new Uint8Array(specs.length);
  specs.forEach(([kind, name], idx) => {
    if (kind === 'const' && name === 'WIDTH') {
      constants[idx] = 320;
      constantMask[idx] = 1;
    } else if (kind === 'property' && name === 'rate') {
      constants[idx] = 60;
      constantMask[idx] = 1;
    }
  });
  const runner = program.bind({
    ...host,
    bind: () => specs.map(() => ({})),
    bindDirect: () => ({
      states: [],
      stateIndices: new Int32Array(specs.length).fill(-1),
      pins: new Array(specs.length),
      pinSlots: new Int32Array(specs.length).fill(-1),
      deferred: new Uint8Array(0),
      markPin: () => {},
      constants,
      constantMask,
    }),
  });
  runner();
  assert.deepEqual(
    host.entries.filter(([kind]) => kind === 'read'),
    [['read', 'const', 'DYN']],
  );
  assert.deepEqual(
    host.entries.filter(([kind]) => kind === 'send'),
    [['send', 'sum', 385]],
  );
});

test('synchronous helpers pass positional args, fold simple selects, and inline stateDirty/versionEpoch typed arrays', () => {
  const b = regionBuilder();
  const c0 = b.constant(10);
  const c1 = b.constant(3);
  const callVal = b.callValue('helper', [c0, c1]);
  b.write('count', callVal);
  b.store16le('ram', b.constant(0), callVal);
  const zCall = b.callValue('zeroFn', []);
  b.send('out', zCall);

  const h = regionBuilder();
  const p0 = h.value({ kind: 'parameter', index: 0, type: { kind: 'number' } });
  const p1 = h.value({ kind: 'parameter', index: 1, type: { kind: 'number' } });
  const flag = h.binary('greaterThan', p0, p1, 'bool');
  const yesB = block((y) => y.yield(y.constant(1)));
  const noB = block((n) => n.yield(n.constant(0)));
  const sel = h.value(
    {
      kind: 'select',
      condition: flag,
      yes: { type: { kind: 'number' }, body: yesB },
      no: { type: { kind: 'number' }, body: noB },
    },
    'number',
  );
  h.returnValue(h.binary('add', p0, sel));

  const fnMap = new Map([
    ['helper', { operations: h.operations }],
    ['zeroFn', block((z) => z.returnValue(z.constant(42)))],
  ]);

  const program = compileSynchronousBody(
    { operations: b.operations },
    { resolveFunction: (name) => fnMap.get(name), directResources: true },
  );
  assert.ok(program);
  // Positional calls: no `[...]` array allocation around args, and simple select folds to ternary.
  assert.equal(/f1\(host, F, v\d+, v\d+\)/.test(program.source), true);
  assert.equal(/f2\(host, F\)/.test(program.source), true);
  assert.equal(/function f1\(host, F, a0, a1\)/.test(program.source), true);
  assert.equal(/valueRegion\d+:/.test(program.source), false);
  // Helper f2 has no resources so omits `const D` and `const R`.
  const f2Src = program.source.slice(program.source.indexOf('function f2('));
  assert.equal(f2Src.includes('const R ='), false);
  assert.equal(f2Src.includes('const D ='), false);

  const stateValues = [0];
  const stateIdxArr = new Int32Array([0, -1]);
  const stateDirty = new Int32Array(1);
  const stateDirtyPending = new Int32Array(1);
  const versionEpoch = new Float64Array(1);
  const stateSlot = { version: 0, subscribers: new Set(), waiters: new Set() };
  const memSlot = { version: 0, subscribers: new Set(), waiters: new Set() };
  const ram = new Uint8Array(4);
  const ramView = new DataView(ram.buffer);
  const specs0 = program.resources[0];
  const memBytes = new Array(specs0.length);
  const memViews = new Array(specs0.length);
  const memLens = new Int32Array(specs0.length);
  const memSlots = new Array(specs0.length);
  specs0.forEach(([kind, name], idx) => {
    if (kind === 'memory' && name === 'ram') {
      memBytes[idx] = ram;
      memViews[idx] = ramView;
      memLens[idx] = ram.length;
      memSlots[idx] = memSlot;
    }
  });
  let closureFallbacks = 0;
  const host = makeHost({ state: { count: 0 }, memories: { ram } });
  const runner = program.bind({
    ...host,
    bind: () => specs0.map(() => ({})),
    bindDirect: (specs) =>
      specs === specs0
        ? {
            states: stateValues,
            stateIndices: stateIdxArr,
            stateSlots: [stateSlot],
            stateDirty,
            stateDirtyPending,
            versionEpoch,
            markStateDirty: () => {
              closureFallbacks++;
            },
            bumpVersionEpoch: () => {
              closureFallbacks++;
            },
            pins: [],
            pinSlots: new Int32Array(0),
            deferred: new Uint8Array(0),
            markPin: () => {},
            memoryBytes: memBytes,
            memoryViews: memViews,
            memoryLengths: memLens,
            memorySlots: memSlots,
            memoryCodeMask: new Uint8Array(specs.length),
          }
        : null,
  });
  runner();
  assert.equal(stateValues[0], 11);
  assert.equal(ramView.getUint16(0, true), 11);
  assert.equal(stateDirty[0], 1);
  assert.equal(stateDirtyPending[0], 1);
  assert.equal(versionEpoch[0], 2);
  assert.equal(closureFallbacks, 0);
  // Running a second time when SD[0] is already non-zero does not increment SDP[0].
  runner();
  assert.equal(stateDirtyPending[0], 1);
  assert.equal(versionEpoch[0], 4);
  assert.equal(closureFallbacks, 0);
});

test('synchronous compiler flattens simple boolean and/or chains and preserves short-circuiting', () => {
  const strConst = (builder, text) =>
    builder.value({ kind: 'constant', constant: { kind: 'string', value: text } }, 'string');
  const b = regionBuilder();
  const eqPrev = b.binary(
    'equal',
    b.reactionValue('previous', 'string'),
    strConst(b, 'low'),
    'bool',
  );
  const and1 = b.value(
    {
      kind: 'and',
      left: eqPrev,
      right: {
        type: { kind: 'bool' },
        body: block((r) => {
          const cmp = r.binary(
            'equal',
            r.reactionValue('current', 'string'),
            strConst(r, 'high'),
            'bool',
          );
          r.yield(cmp);
        }),
      },
    },
    'bool',
  );
  const and2 = b.value(
    {
      kind: 'and',
      left: and1,
      right: {
        type: { kind: 'bool' },
        body: block((r) => {
          const wr = r.readSample('wr');
          const lvl = r.value({ kind: 'field', value: wr, field: 'level' }, 'string');
          const cmp = r.binary('notEqual', lvl, strConst(r, 'low'), 'bool');
          r.yield(cmp);
        }),
      },
    },
    'bool',
  );
  const orVal = b.value(
    {
      kind: 'or',
      left: and2,
      right: {
        type: { kind: 'bool' },
        body: block((r) => {
          const n = r.read('flag');
          const pos = r.binary('greaterThan', n, r.constant(0), 'bool');
          r.yield(pos);
        }),
      },
    },
    'bool',
  );
  b.if(
    orVal,
    block((y) => {
      y.write('out', y.binary('add', y.read('out'), y.constant(1)));
    }),
  );

  const program = compileSynchronousBody({ operations: b.operations }, { directResources: true });
  assert.ok(program);
  assert.equal(/valueRegion\d+:/.test(program.source), false);
  assert.equal(program.source.includes('&&'), true);
  assert.equal(program.source.includes('||'), true);

  const host = makeHost({
    states: { flag: 0, out: 0 },
    samples: { wr: { voltage: 3.3, level: 'high', status: 'valid' } },
  });
  const runner = program.bind(host);

  // Short-circuit test: previous is 'high' so and1+and2 short-circuit without reading wr!
  runner([], { previous: 'high', current: 'high' });
  assert.equal(
    host.entries.some((e) => e[0] === 'sample'),
    false,
  );
  assert.equal(host.state.get('out'), 0);

  // Full true path: previous 'low' && current 'high' && wr.level !== 'low'
  runner([], { previous: 'low', current: 'high' });
  assert.equal(host.state.get('out'), 1);
  assert.equal(
    host.entries.some((e) => e[0] === 'sample' && e[1] === 'wr'),
    true,
  );
});

test('synchronous compiler fast-paths pin reads when deferredCount[0] === 0 and extracts ws/sm helpers', () => {
  const b = regionBuilder();
  const s = b.value({ kind: 'readSample', pin: { kind: 'pin', name: 'd0' } }, 'sample');
  const lvl = b.value({ kind: 'field', value: s, field: 'level' }, 'string');
  const isHigh = b.binary(
    'equal',
    lvl,
    b.value({ kind: 'constant', constant: { kind: 'string', value: 'high' } }, 'string'),
    'bool',
  );
  b.if(
    isHigh,
    block((y) => {
      const cur = y.read('count');
      y.write('count', y.binary('add', cur, y.constant(1)));
      y.store16le('gram', y.constant(0), y.binary('add', cur, y.constant(10)));
    }),
  );

  const program = compileSynchronousBody({ operations: b.operations }, { directResources: true });
  assert.ok(program);
  assert.equal(program.source.includes('DF = D?.deferredCount'), true);
  assert.equal(program.source.includes('function ws('), true);
  assert.equal(program.source.includes('function sm_store16le('), true);

  const highSample = Object.freeze({ voltage: 3.3, level: 'high', status: 'valid' });
  const lowSample = Object.freeze({ voltage: 0, level: 'low', status: 'valid' });
  const specs0 = program.resources[0];
  const stateValues = [0];
  const stateIndices = new Int32Array(specs0.length).fill(-1);
  const stateSlots = new Array(specs0.length);
  const pins = new Array(specs0.length);
  const pinSlots = new Int32Array(specs0.length).fill(-1);
  const deferred = new Uint8Array(4);
  const deferredCount = new Int32Array(1);
  const ram = new Uint8Array(4);
  const ramView = new DataView(ram.buffer);
  const memBytes = new Array(specs0.length);
  const memViews = new Array(specs0.length);
  const memLengths = new Int32Array(specs0.length);
  const memSlots = new Array(specs0.length);
  const stateSlot = { version: 0, subscribers: new Set(), waiters: new Set() };
  const memSlot = { version: 0, subscribers: new Set(), waiters: new Set() };
  specs0.forEach(([kind, name], idx) => {
    if (kind === 'pin' && name === 'd0') {
      pins[idx] = { sample: highSample, intent: [] };
      pinSlots[idx] = 2;
    } else if (kind === 'state' && name === 'count') {
      stateIndices[idx] = 0;
      stateSlots[idx] = stateSlot;
    } else if (kind === 'memory' && name === 'gram') {
      memBytes[idx] = ram;
      memViews[idx] = ramView;
      memLengths[idx] = ram.length;
      memSlots[idx] = memSlot;
    }
  });
  let handleSampleCalls = 0;
  const host = makeHost({ state: { count: 0 }, memories: { gram: ram } });
  const runner = program.bind({
    ...host,
    bind: (specs) =>
      specs.map(([kind]) =>
        kind === 'pin'
          ? {
              sample: () => {
                handleSampleCalls++;
                return highSample;
              },
              intent: () => {},
              resistor: () => ({}),
            }
          : {},
      ),
    bindDirect: () => ({
      states: stateValues,
      stateIndices,
      stateSlots,
      stateDirty: new Int32Array(1),
      stateDirtyPending: new Int32Array(1),
      versionEpoch: new Float64Array(1),
      markStateDirty: () => {},
      bumpVersionEpoch: () => {},
      pins,
      pinSlots,
      deferred,
      deferredCount,
      markPin: () => {},
      memoryBytes: memBytes,
      memoryViews: memViews,
      memoryLengths: memLengths,
      memorySlots: memSlots,
      memoryCodeMask: new Uint8Array(specs0.length),
    }),
  });

  // Fast path: deferredCount[0] === 0 reads DP[idx].sample directly without R[idx].sample() or DM lookup.
  deferred[2] = 1;
  runner();
  assert.equal(handleSampleCalls, 0);
  assert.equal(stateValues[0], 1);
  assert.equal(ramView.getUint16(0, true), 10);

  // When deferredCount[0] > 0, falls back to DM check and R[idx].sample() when DM[slot] !== 0.
  deferredCount[0] = 1;
  runner();
  assert.equal(handleSampleCalls, 1);
  assert.equal(stateValues[0], 2);
  assert.equal(ramView.getUint16(0, true), 11);

  // When deferred[2] === 0 even while deferredCount[0] > 0, reads DP[idx].sample via DM fast path.
  deferred[2] = 0;
  pins[specs0.findIndex(([k, n]) => k === 'pin' && n === 'd0')].sample = lowSample;
  runner();
  assert.equal(handleSampleCalls, 1);
  assert.equal(stateValues[0], 2);
});

test('synchronous compiler WF/MF helpers, pure pin-sampler if(PF) hoist, positive select*K folding, and runReaction parity', () => {
  // Helper 1: 4-pin pure sampler exercising if (PF), (cond ? 1 : 0) * K, and negative multiplier (-2)
  const samp = regionBuilder();
  let sumExpr;
  const weights = [1, 2, 4, -2];
  for (let i = 0; i < 4; i++) {
    const s = samp.value({ kind: 'readSample', pin: { kind: 'pin', name: `p${i}` } }, 'sample');
    const lvl = samp.value({ kind: 'field', value: s, field: 'level' }, 'string');
    const isH = samp.binary(
      'equal',
      lvl,
      samp.value({ kind: 'constant', constant: { kind: 'string', value: 'high' } }, 'string'),
      'bool',
    );
    const bit = samp.value(
      {
        kind: 'select',
        condition: isH,
        yes: { type: { kind: 'number' }, body: block((y) => y.yield(y.constant(1))) },
        no: { type: { kind: 'number' }, body: block((n) => n.yield(n.constant(0))) },
      },
      'number',
    );
    const term = weights[i] === 1 ? bit : samp.binary('multiply', samp.constant(weights[i]), bit);
    sumExpr = sumExpr === undefined ? term : samp.binary('add', sumExpr, term);
  }
  samp.returnValue(sumExpr);

  // Root reaction: reads sampler twice? No, calls sampler, tests multi-use & intervening write barriers, writes state + mem16le
  const root = regionBuilder();
  const bus = root.callValue('readBus', []);
  const shared = root.binary('bitAnd', bus, root.constant(15));
  root.write('bus', shared);
  // Operand read before an intervening write must not fold across the write
  const sumAfterWrite = root.binary('add', shared, root.read('bus'));
  root.store16le('gram', root.constant(0), sumAfterWrite);
  root.write('out', sumAfterWrite);

  const fnMap = new Map([['readBus', { operations: samp.operations }]]);
  const rootRegion = { operations: root.operations };
  const program = compileSynchronousBody(rootRegion, {
    resolveFunction: (name) => fnMap.get(name),
    directResources: true,
  });
  assert.ok(program);
  assert.equal(program.source.includes('function wsf('), true);
  assert.equal(program.source.includes('function smf_store16le('), true);
  assert.equal(program.source.includes('if (PF) {'), true);
  assert.equal(program.source.includes('? 2 : 0'), true);
  assert.equal(program.source.includes('? 4 : 0'), true);
  assert.equal(program.source.includes('? -2 : 0'), false);

  const runGeneric = (samplesObj, initialState) => {
    const state = { bus: initialState.bus ?? 0, out: initialState.out ?? 0 };
    const mem = new Uint8Array(4);
    const view = new DataView(mem.buffer);
    const host = {
      read: (_r, n) => state[n],
      write: (n, v) => {
        state[n] = v;
      },
      sample: (n) => samplesObj[n],
      load: () => 0,
      store: (k, _m, o, v) => {
        if (k === 'store16le') view.setUint16(o, v, true);
      },
      call: (name) => {
        if (name !== 'readBus') throw new TypeError(`Unexpected call ${name}`);
        return compileBody({ operations: samp.operations })(host);
      },
      send: () => {},
      notify: () => {},
      intent: () => {},
      resistor: () => ({}),
      memoryLength: () => 4,
      copyBytes: () => new Uint8Array(),
      now: () => 0,
      random: () => 0,
      assert: () => {},
    };
    const gen = compileBody(rootRegion)(host);
    const done = gen.next();
    assert.equal(done.done, true);
    return { bus: state.bus, out: state.out, word0: view.getUint16(0, true) };
  };

  const highSample = Object.freeze({ voltage: 3.3, level: 'high', status: 'valid' });
  const lowSample = Object.freeze({ voltage: 0, level: 'low', status: 'valid' });

  for (const useFallbackPath of [false, true]) {
    for (const pattern of [
      ['low', 'low', 'low', 'low'],
      ['high', 'high', 'low', 'low'],
      ['low', 'high', 'high', 'high'],
    ]) {
      const sampleMap = {
        p0: pattern[0] === 'high' ? highSample : lowSample,
        p1: pattern[1] === 'high' ? highSample : lowSample,
        p2: pattern[2] === 'high' ? highSample : lowSample,
        p3: pattern[3] === 'high' ? highSample : lowSample,
      };
      const expected = runGeneric(sampleMap, { bus: 0, out: 0 });

      const specs0 = program.resources[0];
      const specs1 = program.resources[1];
      const stateValues = [0, 0]; // 0: bus, 1: out
      const stateIndices = new Int32Array(specs0.length).fill(-1);
      const busSlot = { version: 0, subscribers: new Set(), waiters: new Set() };
      const outSlot = { version: 0, subscribers: new Set(), waiters: new Set() };
      if (useFallbackPath) busSlot.subscribers.add({});
      const stateSlots = new Array(specs0.length);
      const memBytes = new Array(specs0.length);
      const memViews = new Array(specs0.length);
      const memLengths = new Int32Array(specs0.length);
      const memSlots = new Array(specs0.length);
      const ram = new Uint8Array(4);
      const ramView = new DataView(ram.buffer);
      const memSlot = { version: 0, subscribers: new Set(), waiters: new Set() };
      if (useFallbackPath) memSlot.waiters.add({});

      let fallbackStateWrites = 0;
      let fallbackMemWrites = 0;
      specs0.forEach(([kind, name], idx) => {
        if (kind === 'state' && name === 'bus') {
          stateIndices[idx] = 0;
          stateSlots[idx] = busSlot;
        } else if (kind === 'state' && name === 'out') {
          stateIndices[idx] = 1;
          stateSlots[idx] = outSlot;
        } else if (kind === 'memory' && name === 'gram') {
          memBytes[idx] = ram;
          memViews[idx] = ramView;
          memLengths[idx] = ram.length;
          memSlots[idx] = memSlot;
        }
      });

      const pins1 = new Array(specs1.length);
      const pinSlots1 = new Int32Array(specs1.length).fill(-1);
      specs1.forEach(([kind, name], idx) => {
        if (kind === 'pin') {
          pins1[idx] = { sample: sampleMap[name], intent: [] };
          pinSlots1[idx] = idx;
        }
      });

      const direct0 = {
        states: stateValues,
        stateIndices,
        stateSlots,
        stateDirty: new Int32Array(1),
        stateDirtyPending: new Int32Array(1),
        versionEpoch: new Float64Array(1),
        markStateDirty: () => {},
        bumpVersionEpoch: () => {},
        pins: [],
        pinSlots: new Int32Array(0),
        deferred: new Uint8Array(4),
        deferredCount: new Int32Array([useFallbackPath ? 1 : 0]),
        markPin: () => {},
        memoryBytes: memBytes,
        memoryViews: memViews,
        memoryLengths: memLengths,
        memorySlots: memSlots,
        memoryCodeMask: new Uint8Array(specs0.length),
      };
      const direct1 = {
        ...direct0,
        pins: pins1,
        pinSlots: pinSlots1,
      };
      let bindCall = 0;
      const runner = program.bind({
        ...makeHost(),
        bind: (specs) =>
          specs.map(([kind, name]) =>
            kind === 'pin'
              ? { sample: () => sampleMap[name], intent: () => {}, resistor: () => ({}) }
              : kind === 'state'
                ? {
                    read: () => (name === 'bus' ? stateValues[0] : stateValues[1]),
                    write: (v) => {
                      fallbackStateWrites++;
                      if (name === 'bus') stateValues[0] = v;
                      else stateValues[1] = v;
                    },
                  }
                : {
                    store16le: (o, v) => {
                      fallbackMemWrites++;
                      ramView.setUint16(o, v, true);
                    },
                  },
          ),
        bindDirect: () => (bindCall++ === 0 ? direct0 : direct1),
      });

      runner.runReaction({ previous: 'low', current: 'high', captures: [] });
      assert.equal(stateValues[0], expected.bus);
      assert.equal(stateValues[1], expected.out);
      assert.equal(ramView.getUint16(0, true), expected.word0);
      assert.equal(fallbackStateWrites, useFallbackPath ? 1 : 0);
      assert.equal(fallbackMemWrites, useFallbackPath ? 1 : 0);
    }
  }
});

test('synchronous compiler inlines enum constants and collapses pure-leaf select sampler chains into single return', () => {
  const samp = regionBuilder();
  let sumExpr;
  const weights = [1, 2, 4, 8];
  for (let i = 0; i < 4; i++) {
    const s = samp.value({ kind: 'readSample', pin: { kind: 'pin', name: `p${i}` } }, 'sample');
    const lvl = samp.value({ kind: 'field', value: s, field: 'level' }, 'enum');
    const highEnum = samp.value(
      { kind: 'constant', constant: { kind: 'enum', name: 'Level', member: 'high' } },
      'enum',
    );
    const isH = samp.binary('equal', lvl, highEnum, 'bool');
    const bit = samp.value(
      {
        kind: 'select',
        condition: isH,
        yes: { type: { kind: 'number' }, body: block((y) => y.yield(y.constant(1))) },
        no: { type: { kind: 'number' }, body: block((n) => n.yield(n.constant(0))) },
      },
      'number',
    );
    const term = weights[i] === 1 ? bit : samp.binary('multiply', bit, samp.constant(weights[i]));
    sumExpr = sumExpr === undefined ? term : samp.binary('add', sumExpr, term);
  }
  samp.returnValue(sumExpr);

  const root = regionBuilder();
  root.send('out', root.callValue('sampleNibble', []));

  const sampRegion = { operations: samp.operations };
  const rootRegion = { operations: root.operations };
  const fnMap = new Map([['sampleNibble', sampRegion]]);
  const program = compileSynchronousBody(rootRegion, {
    resolveFunction: (name) => fnMap.get(name),
    directResources: true,
  });
  assert.ok(program);

  const f1Start = program.source.indexOf('function f1(');
  assert.notEqual(f1Start, -1);
  const f1Src = program.source.slice(f1Start);
  assert.equal(/const v\d+\s*=\s*"high"/.test(program.source), false);
  const pfMatch = f1Src.match(/if \(PF\) \{([\s\S]*?)\}/);
  assert.ok(pfMatch);
  const pfBody = pfMatch[1].trim();
  assert.equal(pfBody.startsWith('return '), true);
  assert.equal(/\bconst v\d+/.test(pfBody), false);

  const highSample = Object.freeze({ voltage: 3.3, level: 'high', status: 'valid' });
  const lowSample = Object.freeze({ voltage: 0, level: 'low', status: 'valid' });

  for (const useFallbackPath of [false, true]) {
    for (let bits = 0; bits < 16; bits++) {
      const sampleMap = {
        p0: (bits & 1) !== 0 ? highSample : lowSample,
        p1: (bits & 2) !== 0 ? highSample : lowSample,
        p2: (bits & 4) !== 0 ? highSample : lowSample,
        p3: (bits & 8) !== 0 ? highSample : lowSample,
      };
      const specs1 = program.resources[1];
      const pins1 = new Array(specs1.length);
      const pinSlots1 = new Int32Array(specs1.length).fill(-1);
      specs1.forEach(([kind, name], idx) => {
        if (kind === 'pin') {
          pins1[idx] = { sample: sampleMap[name], intent: [] };
          pinSlots1[idx] = idx;
        }
      });
      const direct1 = {
        states: [],
        stateIndices: new Int32Array(0),
        stateSlots: [],
        stateDirty: new Int32Array(0),
        stateDirtyPending: new Int32Array(0),
        versionEpoch: new Float64Array(1),
        markStateDirty: () => {},
        bumpVersionEpoch: () => {},
        pins: pins1,
        pinSlots: pinSlots1,
        deferred: new Uint8Array(4),
        deferredCount: new Int32Array([useFallbackPath ? 1 : 0]),
        markPin: () => {},
      };
      const sent = [];
      let bindIdx = 0;
      const runner = program.bind({
        ...makeHost(),
        send: (_ch, val) => sent.push(val),
        bind: (specs) =>
          specs.map(([kind, name]) =>
            kind === 'pin'
              ? { sample: () => sampleMap[name], intent: () => {}, resistor: () => ({}) }
              : {},
          ),
        bindDirect: () => (bindIdx++ === 0 ? null : direct1),
      });
      runner();
      assert.deepEqual(sent, [bits]);
    }
  }
});

test('synchronous compiler preserves non-leaf select barrier around state mutation', () => {
  const b = regionBuilder();
  // Read state x BEFORE the select runs; the select arm writes x = 100 and yields 5.
  // The pre-select binary op `(x + 1)` has a single use in `(pre + sel)` and MUST NOT fold across the mutating select.
  const xBefore = b.read('x', 'number', 'state');
  const pre = b.binary('add', xBefore, b.constant(1));
  const cond = b.read('flag', 'bool', 'state');
  const sel = b.value(
    {
      kind: 'select',
      condition: cond,
      yes: {
        type: { kind: 'number' },
        body: block((y) => {
          y.write('x', y.constant(100));
          y.yield(y.constant(5));
        }),
      },
      no: { type: { kind: 'number' }, body: block((n) => n.yield(n.constant(0))) },
    },
    'number',
  );
  b.write('out', b.binary('add', pre, sel));

  const region = { operations: b.operations };
  const program = compileSynchronousBody(region, { directResources: true });
  assert.ok(program);

  const stateValues = [10, true, 0]; // x, flag, out
  const specs0 = program.resources[0];
  const stateIndices = new Int32Array(specs0.length).fill(-1);
  const stateSlots = new Array(specs0.length);
  const nameToSlot = { x: 0, flag: 1, out: 2 };
  const slots = [0, 1, 2].map(() => ({ version: 0, subscribers: new Set(), waiters: new Set() }));
  specs0.forEach(([kind, name], idx) => {
    if (kind === 'state') {
      stateIndices[idx] = nameToSlot[name];
      stateSlots[idx] = slots[nameToSlot[name]];
    }
  });
  const runner = program.bind({
    ...makeHost({ state: { x: 10, flag: true, out: 0 } }),
    bind: (specs) =>
      specs.map(([, name]) => ({
        read: () => stateValues[nameToSlot[name]],
        write: (v) => {
          stateValues[nameToSlot[name]] = v;
        },
      })),
    bindDirect: () => ({
      states: stateValues,
      stateIndices,
      stateSlots,
      stateDirty: new Int32Array(1),
      stateDirtyPending: new Int32Array(1),
      versionEpoch: new Float64Array(1),
      markStateDirty: () => {},
      bumpVersionEpoch: () => {},
      pins: [],
      pinSlots: new Int32Array(0),
      deferred: new Uint8Array(0),
      markPin: () => {},
    }),
  });
  runner();
  assert.equal(stateValues[0], 100);
  assert.equal(stateValues[2], 16); // (10 + 1) + 5, NOT (100 + 1) + 5
});

test('synchronous compiler handles folded non-integer float constants without referencing eliminated operands', () => {
  // Case 1: exact ds18b20 rounding pattern: single-use unary('negate', constant(0.5))
  // analysis.ts folds the negate to -0.5 and eliminates constant(0.5); synchronous emitter must not
  // fall through to single-use folding (which would emit `(-vX)` referencing eliminated operand).
  const round = regionBuilder();
  const a0 = round.value({ kind: 'parameter', index: 0 }, 'number');
  const trunc = round.value({ kind: 'numeric', builtin: 'trunc', args: [a0] }, 'number');
  round.local(0, trunc);
  const frac = round.binary('subtract', a0, round.localRead(0));
  round.local(1, frac);
  const posHalf = round.constant(0.5);
  round.if(
    round.binary('greaterThanOrEqual', round.localRead(1), posHalf, 'bool'),
    block((y) => {
      y.returnValue(y.binary('add', y.localRead(0), y.constant(1)));
    }),
  );
  const halfConst = round.constant(0.5);
  const negHalf = round.unary('negate', halfConst);
  round.if(
    round.binary('lessThanOrEqual', round.localRead(1), negHalf, 'bool'),
    block((y) => {
      y.returnValue(y.binary('subtract', y.localRead(0), y.constant(1)));
    }),
  );
  round.returnValue(round.localRead(0));

  const root1 = regionBuilder();
  const x = root1.read('x', 'number', 'state');
  const r = root1.callValue('round', [x]);
  root1.write('out', r);

  const prog1 = compileSynchronousBody(
    { operations: root1.operations },
    {
      resolveFunction: (name) => (name === 'round' ? { operations: round.operations } : undefined),
    },
  );
  assert.ok(prog1);

  for (const [input, expected] of [
    [-0.6, -1],
    [-0.5, -1],
    [-0.2, -0],
    [0.2, 0],
    [0.5, 1],
    [0.6, 1],
  ]) {
    const host = makeHost({ states: { x: input, out: 0 } });
    const runner = prog1.bind(host);
    runner();
    assert.equal(host.state.get('out'), expected, `round(${input}) should be ${expected}`);
  }

  // Case 2: folded non-integer binary op (1 / 4 = 0.25) used both in comparison and as callValue arg
  const idFn = regionBuilder();
  idFn.returnValue(idFn.value({ kind: 'parameter', index: 0 }, 'number'));

  const root2 = regionBuilder();
  const quarterExpr = root2.binary('divide', root2.constant(1), root2.constant(4));
  const scaled = root2.callValue('id', [quarterExpr]);
  const quarterCmp = root2.binary('divide', root2.constant(1), root2.constant(4));
  const val = root2.read('x', 'number', 'state');
  const flag = root2.binary('lessThanOrEqual', val, quarterCmp, 'bool');
  root2.write('out', scaled);
  root2.write('flag', flag);

  const prog2 = compileSynchronousBody(
    { operations: root2.operations },
    {
      resolveFunction: (name) => (name === 'id' ? { operations: idFn.operations } : undefined),
    },
  );
  assert.ok(prog2);

  const host2 = makeHost({ states: { x: 0.25, out: 0, flag: false } });
  const runner2 = prog2.bind(host2);
  runner2();
  assert.equal(host2.state.get('out'), 0.25);
  assert.equal(host2.state.get('flag'), true);
});

test('createSynchronousFunctionLibrary compiles lazily O(V+E), isolates hosts, rejects cycles, and binds 200-fn DAG in < 20ms', () => {
  // Build a 200-function layered diamond DAG: 4 layers x 50 fns; each fn in layer L calls 2 fns in layer L-1
  const regions = new Map();
  for (let i = 0; i < 50; i++) {
    const b = regionBuilder();
    const p0 = b.value({ kind: 'parameter', index: 0 }, 'number');
    const cur = b.read('acc', 'number', 'state');
    const next = b.binary('add', cur, b.binary('add', p0, b.constant(i + 1)));
    b.write('acc', next);
    b.returnValue(next);
    regions.set(`l0_${i}`, { operations: b.operations });
  }
  for (let layer = 1; layer < 4; layer++) {
    for (let i = 0; i < 50; i++) {
      const b = regionBuilder();
      const p0 = b.value({ kind: 'parameter', index: 0 }, 'number');
      const a = b.callValue(`l${layer - 1}_${i}`, [p0]);
      const c = b.callValue(`l${layer - 1}_${(i + 1) % 50}`, [b.binary('add', p0, b.constant(1))]);
      b.returnValue(b.binary('add', a, c));
      regions.set(`l${layer}_${i}`, { operations: b.operations });
    }
  }
  // Add a 2-fn mutual cycle to verify cycle rejection without poisoning valid DAG functions
  const cycA = regionBuilder();
  cycA.returnValue(cycA.callValue('cycB', []));
  const cycB = regionBuilder();
  cycB.returnValue(cycB.callValue('cycA', []));
  regions.set('cycA', { operations: cycA.operations });
  regions.set('cycB', { operations: cycB.operations });

  const t0 = performance.now();
  const lib = createSynchronousFunctionLibrary((name) => regions.get(name), {
    bindResources: true,
    directResources: true,
    hoistConstResistors: true,
  });
  const hostA = makeHost({ states: { acc: 0 } });
  const hostB = makeHost({ states: { acc: 1000 } });
  const boundA = lib.bind(hostA);
  const boundB = lib.bind(hostB);
  const initMs = performance.now() - t0;

  assert.equal(lib.compiledCount, 0);
  assert.ok(initMs < 20, `expected lazy library init < 20ms, got ${initMs.toFixed(2)}ms`);

  // Cycle fails closed without rejecting acyclic entrypoints
  assert.equal(lib.isSupported('cycA'), false);
  assert.equal(boundA.getRunner('cycA'), undefined);
  assert.equal(lib.isSupported('l3_0'), true);

  // Calling 1 top-level entrypoint compiles ONLY its reachable cone (1 + 2 + 3 + 4 = 10 fns out of 200!)
  const runA = boundA.getPositionalRunner('l3_0');
  const runB = boundB.getPositionalRunner('l3_0');
  assert.ok(runA && runB);
  const resA = runA(5);
  assert.equal(lib.compiledCount, 10);

  // Second host reuses already-compiled units (compiledCount stays 10) and stays fully state-isolated
  const resB = runB(5);
  assert.equal(lib.compiledCount, 10);
  assert.notEqual(resA, resB);
  assert.equal(hostB.state.get('acc') - hostA.state.get('acc'), 1000);

  // Invoking all 50 top-level entrypoints compiles each of the 200 fns AT MOST ONCE (never O(N^2)!)
  const tAll0 = performance.now();
  for (let i = 0; i < 50; i++) {
    const r = boundA.getPositionalRunner(`l3_${i}`);
    assert.ok(r);
    assert.equal(typeof r(1), 'number');
  }
  const allMs = performance.now() - tAll0;
  assert.equal(lib.compiledCount, 200);
  assert.ok(
    allMs < 250,
    `expected compiling all 200 DAG fns once < 250ms, got ${allMs.toFixed(2)}ms`,
  );
});
