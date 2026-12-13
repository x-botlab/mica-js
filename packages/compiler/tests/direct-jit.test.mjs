import assert from 'node:assert/strict';
import test from 'node:test';
import { compileBody, compileDirectJit } from '../dist/index.js';

const stateNames = ['pc', 'x', 'y', 'flag', 'offset', 'marker'];
const binding = {
  states: new Map(stateNames.map((name, index) => [name, index])),
  memories: new Map([['ram', 0]]),
  pc: { name: 'pc', index: 0 },
};
const ram = { kind: 'memory', name: 'ram' };

function builder() {
  let serial = 0;
  const operations = [];
  const value = (operation, type = 'number', target = operations) => {
    const result = serial++;
    target.push({ ...operation, result, type: { kind: type } });
    return result;
  };
  return {
    operations,
    value,
    constant: (literal) =>
      value(
        {
          kind: 'constant',
          constant: {
            kind: typeof literal === 'boolean' ? 'bool' : 'number',
            value: literal,
          },
        },
        typeof literal === 'boolean' ? 'bool' : 'number',
      ),
    read: (name, type = 'number') => value({ kind: 'read', resource: 'state', name }, type),
    binary: (operator, left, right, type = 'number') =>
      value({ kind: 'binary', operator, left, right }, type),
    write: (name, result) => operations.push({ kind: 'write', name, value: result }),
    delay(duration) {
      const result = this.constant(duration);
      operations.push({ kind: 'elapse', duration: result });
    },
    instruction(pc, nextPc) {
      return { pc, nextPc, body: { operations } };
    },
  };
}

function frame(program, states = [0, 1, 0, true, 0, 0], memory = [7, 8, 9]) {
  const memories = [Uint8Array.from(memory)];
  return {
    states: [...states],
    memories,
    memoryViews: memories.map(
      (bank) => new DataView(bank.buffer, bank.byteOffset, bank.byteLength),
    ),
    stateDirty: new Array(Math.ceil(states.length / 32)).fill(0),
    memoryDirty: [0],
    time: 0,
    due: 0,
    resume: 0,
    locals: new Array(program.localCount),
  };
}

/** Deterministic host double shared by the direct frame and the compileBody reference. */
function hostRecorder(clock) {
  const entries = [];
  return {
    entries,
    send: (name, value) => entries.push(['send', name, value, clock()]),
    notify: (name) => entries.push(['notify', name, clock()]),
    sample: (pin) => {
      entries.push(['sample', pin, clock()]);
      return { level: 'high', counts: 3, empty: null };
    },
    intent: (pin, value) => entries.push(['intent', pin, value, clock()]),
    resistor: (pin, resistance) => {
      entries.push(['resistor', pin, resistance, clock()]);
      return ['pullUp'];
    },
    now: () => clock(),
    random: () => {
      const value = entries.filter((entry) => entry[0] === 'random').length / 4 + 0.25;
      entries.push(['random', value, clock()]);
      return value;
    },
    assert: (condition, message) => {
      entries.push(['assert', condition, message, clock()]);
      if (condition !== true)
        throw new Error(message === undefined ? 'Assertion failed' : String(message));
    },
  };
}

function generated(program) {
  return program.run.toString();
}

/** Captures the factory body handed to new Function so split structure stays inspectable. */
function captureFactory(compile) {
  const original = globalThis.Function;
  let source = '';
  globalThis.Function = function (...args) {
    source = args.at(-1);
    return original(...args);
  };
  try {
    compile();
  } finally {
    globalThis.Function = original;
  }
  return source;
}

/** Captures every factory body created while compiling one revision. */
function captureFactories(compile) {
  const original = globalThis.Function;
  const sources = [];
  globalThis.Function = function (...args) {
    sources.push(args.at(-1));
    return original(...args);
  };
  try {
    compile();
  } finally {
    globalThis.Function = original;
  }
  return sources;
}

/** Compiles both emitters and runs them side by side, comparing every observable. */
function duet(instructions, options = {}) {
  const settings = options.binding ?? binding;
  const shardSize = options.shardSize ?? 4;
  const whole = compileDirectJit(instructions, settings);
  const split = compileDirectJit(
    instructions,
    {
      ...settings,
      split: true,
      shardSlotLimit: 0,
      shardSize,
    },
    options.cache,
  );
  assert(whole, 'monolithic program');
  assert(split, 'split program');
  const make = (program) => {
    const f = frame(program, options.states, options.memory);
    if (options.host) f.host = hostRecorder(() => f.time);
    return { program, frame: f, log: f.host };
  };
  const left = make(whole);
  const right = make(split);
  return {
    left,
    right,
    run(deadline) {
      const label = `deadline ${deadline}`;
      const outcome = (side) => {
        try {
          return { reason: side.program.run(side.frame, deadline) };
        } catch (error) {
          return { error };
        }
      };
      const a = outcome(left);
      const b = outcome(right);
      if (a.error || b.error) {
        assert(a.error && b.error, `${label}: both emitters must throw`);
        assert.equal(a.error.constructor, b.error.constructor, `${label} error type`);
        assert.equal(a.error.message, b.error.message, `${label} error message`);
      } else assert.equal(a.reason, b.reason, `${label} reason`);
      for (const field of ['states', 'memories', 'stateDirty', 'memoryDirty'])
        assert.deepEqual(left.frame[field], right.frame[field], `${label} ${field}`);
      for (const field of ['resume', 'due', 'time'])
        assert.equal(left.frame[field], right.frame[field], `${label} ${field}`);
      assert.deepEqual(left.log?.entries, right.log?.entries, `${label} host log`);
      return a.reason ?? a.error;
    },
  };
}

function generic(instructions, states, memories, recorder) {
  const lookup = new Map();
  for (const instruction of instructions)
    if (!lookup.has(instruction.pc)) lookup.set(instruction.pc, instruction);
  const machine = {
    states: [...states],
    memories: memories.map((bytes) => bytes.slice()),
    time: 0,
  };
  // Mirrors the simulator host: safe integer, nonnegative, then whole-range checks.
  const range = (memory, offset, size) => {
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset))
      throw new TypeError('offset must be a safe integer');
    if (offset < 0) throw new RangeError('offset must be nonnegative');
    if (offset > memory.length || size > memory.length - offset)
      throw new RangeError('Memory range is out of bounds');
    return offset;
  };
  const bank = (name) => machine.memories[binding.memories.get(name)];
  const width = (kind) =>
    kind.startsWith('load8') || kind.startsWith('store8') ? 1 : kind.includes('16') ? 2 : 4;
  const recorderHost = recorder?.(machine);
  const host = {
    ...recorderHost,
    read: (_resource, name) => machine.states[binding.states.get(name)],
    write: (name, value) => {
      machine.states[binding.states.get(name)] = value;
    },
    load: (kind, name, offset) => {
      const bytes = bank(name);
      const size = width(kind);
      const at = range(bytes, offset, size);
      if (size === 1) return bytes[at];
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return size === 2
        ? view.getUint16(at, kind.endsWith('le'))
        : view.getUint32(at, kind.endsWith('le'));
    },
    store: (kind, name, offset, value) => {
      const bytes = bank(name);
      const size = width(kind);
      const at = range(bytes, offset, size);
      if (typeof value !== 'number' || !Number.isSafeInteger(value))
        throw new TypeError('stored value must be a safe integer');
      if (size === 1) bytes[at] = value;
      else {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        if (size === 2) view.setUint16(at, value, kind.endsWith('le'));
        else view.setUint32(at, value, kind.endsWith('le'));
      }
    },
  };
  let active;
  let due;
  machine.log = recorderHost?.entries;
  machine.run = (deadline) => {
    while (machine.time < deadline) {
      if (due !== undefined) {
        if (due >= deadline) {
          machine.time = deadline;
          return 'deadline';
        }
        machine.time = due;
        due = undefined;
      }
      if (!active) {
        const instruction = lookup.get(machine.states[0]);
        if (!instruction) return 'fallback';
        machine.states[0] = instruction.nextPc;
        active = compileBody(instruction.body)(host);
      }
      const step = active.next();
      if (step.done) {
        active = undefined;
        continue;
      }
      const signal = step.value;
      if (signal.kind === 'elapse') due = machine.time + signal.duration;
      else if (signal.kind === 'redirect') {
        machine.states[0] = signal.pc;
        due = machine.time + signal.delay;
        active.return();
        active = undefined;
      } else if (signal.kind === 'stop') {
        active.return();
        return 'stopped';
      } else throw new Error(`Unexpected signal ${signal.kind}`);
    }
    return 'deadline';
  };
  return machine;
}

function scalarLoop() {
  const alu = builder();
  const x = alu.read('x');
  const sum = alu.binary('add', x, alu.constant(1));
  alu.write('x', sum);
  alu.delay(2);
  alu.write('y', alu.binary('multiply', sum, alu.constant(2)));
  const memory = builder();
  const offset = memory.constant(0);
  memory.operations.push({ kind: 'store8', memory: ram, offset, value: memory.read('x') });
  const loaded = memory.value({ kind: 'load8', memory: ram, offset });
  memory.delay(3);
  memory.write('x', loaded);
  return [alu.instruction(0, 2), memory.instruction(2, 0)];
}

test('large resident else arms execute synchronously and preserve compact slots and boundaries', () => {
  const b = builder();
  const x = b.read('x');
  const flag = b.read('flag', 'bool');
  const offset = b.read('offset');
  const number = { kind: 'number' };
  const seven = b.constant(7);
  const zero = b.constant(0);
  const fortyTwo = b.constant(42);
  const duration = b.constant(3);
  b.operations.push({ kind: 'local', local: 0, type: number, initial: duration });
  const cold = [{ kind: 'write', name: 'marker', value: seven }];
  let acc = x;
  for (let i = 0; i < 120; i++) {
    acc = b.value({ kind: 'binary', operator: 'bitXor', left: acc, right: seven }, 'number', cold);
  }
  const sum = b.value({ kind: 'binary', operator: 'add', left: acc, right: seven }, 'number', cold);
  cold.push(
    { kind: 'store8', memory: ram, offset: zero, value: sum },
    { kind: 'notify', notification: 'cold' },
    { kind: 'store8', memory: ram, offset, value: seven },
    { kind: 'localWrite', local: 0, value: sum },
  );
  b.operations.push({
    kind: 'if',
    condition: flag,
    yes: { operations: [{ kind: 'write', name: 'marker', value: fortyTwo }] },
    no: {
      operations: [
        {
          kind: 'if',
          condition: flag,
          yes: { operations: [{ kind: 'write', name: 'marker', value: zero }] },
          no: { operations: cold },
        },
      ],
    },
  });
  const delay = b.value({ kind: 'localRead', local: 0 });
  b.operations.push({ kind: 'elapse', duration: delay });
  b.write('y', b.binary('add', x, delay));
  const stop = builder();
  stop.operations.push({ kind: 'stop' });
  const instructions = [b.instruction(0, 2), stop.instruction(2, 4)];
  const settings = { ...binding, split: true, host: true };
  const factories = captureFactories(() =>
    compileDirectJit(instructions, settings, compileDirectJit.createCache()),
  );
  const source = factories.find((source) => source.includes('function outlined'));
  assert(source, 'the resident factory outlines the long arm');
  assert.equal([...source.matchAll(/function outlined\d+\(/g)].length, 1);
  assert(source.indexOf('F.host.notify') > source.indexOf('function outlined'));

  for (const [flag, offset, publish] of [
    [true, 1, false],
    [false, 1, false],
    [false, 1, true],
    [false, 9, false],
  ]) {
    const pair = duet(instructions, {
      binding: settings,
      cache: compileDirectJit.createCache(),
      states: [0, 4, 0, flag, offset, 0],
      host: true,
    });
    if (!flag && publish) {
      // Host effects can require publication before elapsed time advances.
      for (const side of [pair.left, pair.right]) {
        const notify = side.log.notify;
        side.log.notify = (name) => {
          notify(name);
          side.frame.publishPending = true;
        };
      }
    }
    const f = pair.right.frame;
    if (offset === 9) {
      assert(pair.run(2) instanceof RangeError);
      assert.deepEqual(f.states, [2, 4, 0, false, 9, 7]);
      assert.deepEqual([...f.memories[0]], [11, 8, 9]);
      assert.deepEqual(f.stateDirty, [33]);
      assert.deepEqual(f.memoryDirty, [1]);
      assert.equal(f.resume, 0);
      continue;
    }
    assert.equal(pair.run(2), publish ? 'invalidated' : 'deadline');
    assert.equal(f.time, publish ? 0 : 2);
    assert.equal(f.due, flag ? 3 : 11);
    assert.notEqual(f.resume, 0);
    assert.equal(f.states[2], 0, 'suffix has not executed');
    assert.equal(f.states[5], flag ? 42 : 7);
    assert.deepEqual([...f.memories[0]], flag ? [7, 8, 9] : [11, 7, 9]);
    f.publishPending = pair.left.frame.publishPending = false;
    assert.equal(pair.run(f.due), 'deadline', 'deadline equality does not start the suffix');
    assert.equal(pair.run(f.due + 1), 'stopped');
    assert.equal(f.states[2], flag ? 7 : 15);
    assert.deepEqual(pair.right.log.entries, flag ? [] : [['notify', 'cold', 0]]);
    assert.equal(f.resume, 0);
  }
});

test('zero-time while loops keep outer values live and publish at both instruction boundaries', () => {
  const prefix = builder();
  prefix.delay(2);
  prefix.write('marker', prefix.constant(9));
  const b = builder();
  const limit = b.read('x');
  const base = b.read('marker');
  const zero = b.constant(0);
  const one = b.constant(1);
  const two = b.constant(2);
  const three = b.constant(3);
  const local = (target, id) =>
    target.push({ kind: 'local', local: id, type: { kind: 'number' }, initial: zero });
  const get = (target, id) => b.value({ kind: 'localRead', local: id }, 'number', target);
  const set = (target, id, value) => target.push({ kind: 'localWrite', local: id, value });
  const op = (target, operator, left, right, type = 'number') =>
    b.value({ kind: 'binary', operator, left, right }, type, target);
  const condition = (id, end) => {
    const operations = [];
    const value = op(operations, 'lessThan', get(operations, id), end, 'bool');
    operations.push({ kind: 'yield', value });
    return { body: { operations } };
  };
  local(b.operations, 0); // outer cursor
  local(b.operations, 1); // accumulator
  const outer = [];
  local(outer, 2); // reset the inner cursor on each outer iteration
  const inner = [];
  set(inner, 1, op(inner, 'add', get(inner, 1), base));
  set(inner, 2, op(inner, 'add', get(inner, 2), one));
  outer.push({ kind: 'while', test: condition(2, two), body: { operations: inner } });
  const cursor = get(outer, 0);
  const accumulator = get(outer, 1);
  outer.push(
    { kind: 'store8', memory: ram, offset: cursor, value: accumulator },
    { kind: 'write', name: 'y', value: accumulator },
  );
  set(outer, 0, op(outer, 'add', cursor, one));
  b.operations.push({ kind: 'while', test: condition(0, limit), body: { operations: outer } });
  b.delay(0);
  b.write('marker', three);
  const done = builder();
  done.operations.push({ kind: 'stop' });
  const instructions = [prefix.instruction(0, 2), b.instruction(2, 4), done.instruction(4, 6)];
  const split = { ...binding, split: true, shardSlotLimit: 0, shardSize: 4 };
  for (const [settings, cache] of [[binding], [split], [split, compileDirectJit.createCache()]]) {
    const program = compileDirectJit(instructions, settings, cache);
    assert.deepEqual([...program.pcs], [0, 2, 4]);
    for (const x of [0, 3]) {
      const f = frame(program, [0, x, 0, true, 0, 0]);
      const reference = generic(instructions, f.states, f.memories);
      assert.equal(program.run(f, 1), 'deadline');
      assert.notEqual(f.resume, 0);
      f.stateDirty.fill(0);
      assert.equal(program.run(f, 3), 'invalidated', 'publish the resumed prefix before the loop');
      assert.equal(f.states[0], 2);
      assert.equal(f.states[5], 9);
      assert.equal(f.resume, 0);
      assert.equal(
        program.run(f, 3),
        'invalidated',
        'publish the loop before the next instruction',
      );
      assert.equal(f.states[0], 4);
      assert.equal(f.time, 2);
      assert.equal(f.resume, 0);
      assert.equal(f.states[2], x * 18);
      assert.deepEqual([...f.memories[0]], x ? [18, 36, 54] : [7, 8, 9]);
      assert.equal(program.run(f, 3), 'stopped');
      assert.equal(reference.run(3), 'stopped');
      assert.deepEqual(f.states, reference.states);
      assert.deepEqual(f.memories, reference.memories);
    }
    const f = frame(program);
    assert.equal(program.run(f, 3), 'invalidated', 'publish an unsuspended prefix before the loop');
    assert.equal(f.states[0], 2);
    assert.equal(f.states[2], 0);
    assert.deepEqual(f.memoryDirty, [0]);
  }
});

test('while blocks with suspension or a control transfer keep the generic execution path', () => {
  for (const kind of ['elapse', 'break', 'continue']) {
    const b = builder();
    const yes = b.constant(true);
    const duration = b.constant(1);
    b.operations.push({
      kind: 'while',
      test: { body: { operations: [{ kind: 'yield', value: yes }] } },
      body: { operations: [kind === 'elapse' ? { kind, duration } : { kind }] },
    });
    b.delay(0);
    assert.equal(compileDirectJit([b.instruction(0, 2)], binding), undefined);
  }
  const b = builder();
  const no = b.constant(false);
  b.operations.push({
    kind: 'while',
    test: { body: { operations: [{ kind: 'yield', value: no }] } },
    body: { operations: [] },
  });
  b.delay(1);
  assert.equal(compileDirectJit([b.instruction(0, 2)], binding), undefined);
});

test('whole cached-PC loop matches compileBody and segment/monolithic execution', () => {
  const instructions = scalarLoop();
  const program = compileDirectJit(instructions, binding);
  assert(program);
  const whole = frame(program);
  const sliced = frame(program);
  const reference = generic(instructions, whole.states, whole.memories);
  assert.equal(program.run(whole, 39), 'deadline');
  for (const deadline of [0, 1, 2, 3, 5, 8, 13, 21, 39]) {
    assert.equal(program.run(sliced, deadline), reference.run(deadline));
    assert.deepEqual(sliced.states, reference.states);
    assert.deepEqual(sliced.memories, reference.memories);
    assert.equal(sliced.time, reference.time);
  }
  assert.deepEqual(sliced.states, whole.states);
  assert.deepEqual(sliced.memories, whole.memories);
  assert.equal(sliced.resume, whole.resume);
  assert.equal(sliced.due, whole.due);
});

test('deadline equality neither starts nor resumes the captured-load suffix', () => {
  const b = builder();
  b.write('marker', b.constant(17));
  const loaded = b.value({ kind: 'load8', memory: ram, offset: b.read('offset') });
  b.delay(10);
  b.write('x', loaded);
  const program = compileDirectJit([b.instruction(0, 99)], binding);
  const f = frame(program);
  assert.equal(program.run(f, 0), 'deadline');
  assert.equal(f.states[0], 0);
  assert.deepEqual(f.stateDirty, [0]);
  assert.equal(program.run(f, 4), 'deadline');
  assert.equal(f.states[0], 99);
  assert.equal(f.due, 10);
  assert.deepEqual(f.stateDirty, [(1 << 0) | (1 << 5)]);
  assert.deepEqual(f.memoryDirty, [0]);
  const continuation = f.resume;
  f.stateDirty.fill(0);
  f.memoryDirty.fill(0);
  f.memories[0][0] = 200;
  f.states[4] = 2;
  f.states[5] = 99;
  assert.equal(program.run(f, 10), 'deadline');
  assert.equal(f.states[1], 1);
  assert.equal(f.resume, continuation);
  assert.deepEqual(f.stateDirty, [0]);
  assert.deepEqual(f.memoryDirty, [0]);
  assert.equal(program.run(f, 11), 'fallback');
  assert.equal(f.states[1], 7);
  assert.equal(f.states[5], 99);
  assert.equal(f.time, 10);
  assert.equal(f.resume, 0);
  assert.deepEqual(f.stateDirty, [1 << 1]);
  assert.deepEqual(f.memoryDirty, [0]);
});

test('PC nextPc is visible to prefix reads before any elapse', () => {
  const b = builder();
  b.write('x', b.read('pc'));
  b.delay(2);
  const program = compileDirectJit([b.instruction(0, 12)], binding);
  const f = frame(program);
  program.run(f, 1);
  assert.equal(f.states[1], 12);
  assert.equal(f.states[0], 12);
});

test('scalar select with nested if/yield and dynamic redirect matches generic', () => {
  const b = builder();
  const condition = b.read('flag', 'bool');
  const yes = [];
  const busy = b.value({ kind: 'constant', constant: { kind: 'number', value: 2 } }, 'number', yes);
  const idle = b.constant(9);
  yes.push({
    kind: 'if',
    condition,
    yes: { operations: [{ kind: 'yield', value: busy }] },
    no: { operations: [{ kind: 'yield', value: idle }] },
  });
  const no = [];
  const target = b.value({ kind: 'read', resource: 'state', name: 'y' }, 'number', no);
  no.push({ kind: 'yield', value: target });
  const selected = b.value({
    kind: 'select',
    condition,
    yes: { type: { kind: 'number' }, body: { operations: yes } },
    no: { type: { kind: 'number' }, body: { operations: no } },
  });
  const delay = b.constant(3);
  b.operations.push({ kind: 'redirect', target: selected, delay });
  const instructions = [b.instruction(0, 1)];
  const program = compileDirectJit(instructions, binding);
  for (const condition of [true, false]) {
    const f = frame(program, [0, 0, 42, condition, 0, 0]);
    const reference = generic(instructions, f.states, f.memories);
    for (const deadline of [1, 3, 4]) {
      assert.equal(program.run(f, deadline), reference.run(deadline));
      assert.deepEqual(f.states, reference.states);
      assert.equal(f.time, reference.time);
    }
    assert.equal(f.states[0], condition ? 2 : 42);
  }
  assert(program.readStates.includes('y'));
});

test('pending continuation tolerates nonfinite PC until suffix repair or runtime handoff', () => {
  for (const repairSuffix of [true, false]) {
    const b = builder();
    b.delay(5);
    b.write('marker', b.constant(17));
    if (repairSuffix) b.write('pc', b.constant(99));
    const program = compileDirectJit([b.instruction(0, 1)], binding);
    for (const externalPc of [NaN, Infinity, -Infinity]) {
      const f = frame(program);
      assert.equal(program.run(f, 2), 'deadline');
      f.stateDirty.fill(0);
      f.states[0] = externalPc;
      f.stopAfterInstruction = !repairSuffix;
      assert.equal(program.run(f, 5), 'deadline');
      assert.notEqual(f.resume, 0);
      assert.equal(f.states[5], 0);
      assert.deepEqual(f.stateDirty, [0]);
      assert.equal(program.run(f, 6), repairSuffix ? 'fallback' : 'invalidated');
      assert.equal(f.resume, 0);
      assert.equal(f.time, 5);
      assert.equal(f.states[5], 17);
      assert.equal(f.states[0], repairSuffix ? 99 : externalPc);
      assert.deepEqual(f.stateDirty, [(1 << 5) | (repairSuffix ? 1 : 0)]);
      assert.deepEqual(f.memoryDirty, [0]);
      if (!repairSuffix) {
        f.states[0] = 99;
        f.stopAfterInstruction = false;
        f.stateDirty.fill(0);
        assert.equal(program.run(f, 7), 'fallback');
        assert.deepEqual(f.stateDirty, [0]);
      }
    }
  }
});

test('invalidated pending suffix finishes once and cannot start the next PC', () => {
  const instructions = scalarLoop();
  const program = compileDirectJit(instructions, binding);
  const f = frame(program);
  program.run(f, 1);
  f.stopAfterInstruction = true;
  assert.equal(program.run(f, 2), 'deadline');
  assert.equal(f.resume > 0, true);
  assert.equal(program.run(f, 100), 'invalidated');
  assert.equal(f.time, 2);
  assert.equal(f.states[2], 4);
  assert.equal(f.states[0], 2);
  assert.equal(f.memories[0][0], 7);
  assert.equal(f.resume, 0);
  assert.equal(program.run(f, 101), 'invalidated');
  assert.equal(f.time, 2);
});

test('invalidated idle frame exits without instruction effects', () => {
  const program = compileDirectJit(scalarLoop(), binding);
  const f = frame(program);
  f.stopAfterInstruction = true;
  assert.equal(program.run(f, 100), 'invalidated');
  assert.deepEqual(f.states, [0, 1, 0, true, 0, 0]);
});

test('pending redirect finishes before invalidation exit without executing its target', () => {
  const b = builder();
  const target = b.read('x');
  const delay = b.constant(5);
  b.operations.push({ kind: 'redirect', target, delay });
  const program = compileDirectJit([b.instruction(0, 88)], binding);
  const f = frame(program, [0, 0, 0, true, 0, 0]);
  program.run(f, 2);
  f.states[1] = 99;
  f.stopAfterInstruction = true;
  assert.equal(program.run(f, 6), 'invalidated');
  assert.equal(f.time, 5);
  assert.equal(f.states[0], 0);
  assert.equal(f.resume, 0);
});

test('memory exceptions preserve completed prefix/PC writes for finally flushing', () => {
  const b = builder();
  b.write('marker', b.constant(17));
  b.value({ kind: 'load8', memory: ram, offset: b.read('offset') });
  b.delay(2);
  const program = compileDirectJit([b.instruction(0, 99)], binding);
  for (const [offset, error] of [
    [0.5, TypeError],
    [NaN, TypeError],
    [-1, RangeError],
    [3, RangeError],
  ]) {
    const f = frame(program, [0, 1, 0, true, offset, 0]);
    assert.throws(() => program.run(f, 100), error);
    assert.equal(f.states[5], 17);
    assert.equal(f.states[0], 99);
    assert.equal(f.time, 0);
    assert.deepEqual(f.stateDirty, [(1 << 0) | (1 << 5)]);
    assert.deepEqual(f.memoryDirty, [0]);
  }
});

test('suffix failure does not replay prefix or lose earlier suffix effects', () => {
  const b = builder();
  b.write('x', b.binary('add', b.read('x'), b.constant(1)));
  b.delay(3);
  b.write('marker', b.constant(19));
  b.value({ kind: 'load8', memory: ram, offset: b.constant(99) });
  const program = compileDirectJit([b.instruction(0, 77)], binding);
  const f = frame(program);
  program.run(f, 1);
  assert.throws(() => program.run(f, 5), RangeError);
  assert.equal(f.states[1], 2);
  assert.equal(f.states[5], 19);
  assert.equal(f.states[0], 77);
  assert.equal(f.time, 3);
  assert.equal(f.resume, 0);
});

test('store8 follows safe-integer validation and Uint8Array wrapping semantics', () => {
  const b = builder();
  b.operations.push({ kind: 'store8', memory: ram, offset: b.read('offset'), value: b.read('x') });
  b.delay(1);
  const program = compileDirectJit([b.instruction(0, 99)], binding);
  for (const value of [-1, 256, 513, Number.MAX_SAFE_INTEGER]) {
    const f = frame(program, [0, value, 0, true, 0, 0]);
    assert.equal(program.run(f, 2), 'fallback');
    assert.equal(f.memories[0][0], Uint8Array.of(value)[0]);
  }
  const f = frame(program, [0, 0.1, 0, true, 0, 0]);
  assert.throws(() => program.run(f, 2), /stored value must be a safe integer/);
  f.states[4] = -1;
  assert.throws(() => {
    f.states[0] = 0;
    program.run(f, 2);
  }, /offset must be nonnegative/);
});

test('unknown/unsupported PC falls back before changing PC or executing a prefix', () => {
  const supported = builder();
  supported.delay(1);
  const unsupported = builder();
  unsupported.write('marker', unsupported.constant(7));
  unsupported.value({ kind: 'random' });
  unsupported.delay(1);
  const program = compileDirectJit(
    [supported.instruction(0, 2), unsupported.instruction(2, 4)],
    binding,
  );
  const f = frame(program);
  assert.equal(program.run(f, 10), 'fallback');
  assert.equal(f.states[0], 2);
  assert.equal(f.states[5], 0);
  assert.equal(f.time, 1);
  f.states[0] = 1234;
  assert.equal(program.run(f, 20), 'fallback');
  assert.equal(f.states[0], 1234);
  f.states[0] = NaN;
  assert.throws(() => program.run(f, 20), TypeError);
});

test('first repeated PC owns lookup even when its instruction is unsupported', () => {
  const first = builder();
  first.value({ kind: 'random' });
  first.delay(1);
  const second = builder();
  second.write('marker', second.constant(9));
  second.delay(1);
  const last = builder();
  last.delay(1);
  const program = compileDirectJit(
    [first.instruction(0, 2), second.instruction(0, 3), last.instruction(2, 4)],
    binding,
  );
  const f = frame(program);
  assert.equal(program.run(f, 10), 'fallback');
  assert.equal(f.states[0], 0);
  assert.equal(f.states[5], 0);
  const duplicate = compileDirectJit([second.instruction(0, 3), last.instruction(0, 4)], binding);
  const d = frame(duplicate);
  duplicate.run(d, 2);
  assert.equal(d.states[0], 3);
  assert.equal(d.states[5], 9);
});

test('numeric/bool constants and arithmetic match compileBody including signed zero', () => {
  const b = builder();
  b.write('x', b.constant(-0));
  const nan = b.constant(NaN);
  b.write('flag', b.binary('equal', nan, nan, 'bool'));
  const negative = b.value({ kind: 'unary', operator: 'negate', value: b.constant(7) });
  const abs = b.value({ kind: 'numeric', builtin: 'abs', args: [negative] });
  b.delay(1);
  b.write(
    'y',
    b.binary('shiftRightUnsigned', b.binary('bitXor', abs, b.constant(255)), b.constant(0)),
  );
  const instructions = [b.instruction(0, 99)];
  const program = compileDirectJit(instructions, binding);
  const f = frame(program);
  const reference = generic(instructions, f.states, f.memories);
  assert.equal(program.run(f, 2), reference.run(2));
  assert.deepEqual(f.states, reference.states);
  assert(Object.is(f.states[1], -0));
  assert.equal(f.states[3], false);
});

test('mutable local captures survive exact slices', () => {
  const b = builder();
  const initial = b.read('x');
  b.operations.push({ kind: 'local', local: 19, type: { kind: 'number' }, initial });
  const captured = b.value({ kind: 'localRead', local: 19 });
  b.operations.push({ kind: 'localWrite', local: 19, value: b.constant(55) });
  b.delay(5);
  b.write('x', captured);
  b.write('y', b.value({ kind: 'localRead', local: 19 }));
  const program = compileDirectJit([b.instruction(0, 99)], binding);
  const f = frame(program);
  program.run(f, 2);
  f.states[1] = 88;
  assert.equal(program.run(f, 6), 'fallback');
  assert.equal(f.states[1], 1);
  assert.equal(f.states[2], 55);
});

test('stop waits for suffix horizon and terminates without another instruction', () => {
  const b = builder();
  b.delay(5);
  b.write('marker', b.constant(9));
  b.operations.push({ kind: 'stop' });
  const program = compileDirectJit([b.instruction(0, 0)], binding);
  const f = frame(program);
  assert.equal(program.run(f, 5), 'deadline');
  assert.equal(f.states[5], 0);
  assert.equal(program.run(f, 6), 'stopped');
  assert.equal(f.states[5], 9);
  assert.equal(f.time, 5);
});

test('resource lists conservatively include implicit PC and both branch resources', () => {
  const program = compileDirectJit(scalarLoop(), binding);
  assert.deepEqual(new Set(program.readStates), new Set(['pc', 'x']));
  assert.deepEqual(new Set(program.writeStates), new Set(['pc', 'x', 'y']));
  assert.deepEqual(program.readMemories, ['ram']);
  assert.deepEqual(program.writeMemories, ['ram']);
  assert(Object.isFrozen(program));
  assert(Object.isFrozen(program.readStates));
});

test('zero-duration elapse runs inline without consuming time or a continuation', () => {
  const zero = builder();
  zero.write('x', zero.constant(5));
  zero.delay(0);
  zero.write('y', zero.constant(7));
  const paced = builder();
  paced.delay(1);
  const instructions = [zero.instruction(0, 2), paced.instruction(2, 0)];
  const program = compileDirectJit(instructions, binding);
  assert(program);
  const f = frame(program);
  const reference = generic(instructions, f.states, f.memories);
  assert.equal(program.run(f, 10), reference.run(10));
  assert.deepEqual(f.states, reference.states);
  assert.equal(f.time, reference.time);
  assert.equal(f.time, 10);
  // The last one-cycle elapse lands exactly on the deadline, so only that suffix stays pending.
  assert.equal(f.resume, 2);
  assert.equal(f.states[1], 5);
  assert.equal(f.states[2], 7);
  assert.equal(program.run(f, 11), 'deadline');
  assert.equal(f.resume, 2);
  // A zero-duration redirect targets the new PC immediately and keeps the same time.
  const start = builder();
  start.write('x', start.constant(3));
  start.operations.push({ kind: 'redirect', target: start.constant(9), delay: start.constant(0) });
  const next = builder();
  next.write('y', next.constant(4));
  next.delay(1);
  const redirected = compileDirectJit([start.instruction(0, 1), next.instruction(9, 11)], binding);
  assert(redirected);
  const g = frame(redirected, [0, 0, 0, true, 0, 0]);
  assert.equal(redirected.run(g, 10), 'fallback');
  assert.equal(g.states[0], 11);
  assert.equal(g.states[1], 3);
  assert.equal(g.states[2], 4);
  assert.equal(g.time, 1);
  assert.equal(g.resume, 0);
});

test('slot budget selects the monolithic form for small programs', () => {
  const small = compileDirectJit(scalarLoop(), { ...binding, split: true });
  assert(small);
  assert(!small.run.toString().includes('stepShard0'));
  const large = compileDirectJit(scalarLoop(), {
    ...binding,
    split: true,
    shardSlotLimit: 0,
    shardSize: 1,
  });
  assert(large);
  assert(large.run.toString().includes('stepShard0'));
  assert(small.run.toString().includes('stepShard0') === false);
});

test('all unsupported bodies and invalid static bindings decline compilation', () => {
  assert.equal(compileDirectJit([], binding), undefined);
  assert.equal(
    compileDirectJit(scalarLoop(), { ...binding, pc: { name: 'pc', index: 2 } }),
    undefined,
  );
  assert.equal(
    compileDirectJit(scalarLoop(), { ...binding, states: new Map([['pc', 0]]) }),
    undefined,
  );
  const dynamic = builder();
  dynamic.operations.push({ kind: 'elapse', duration: dynamic.read('x') });
  // A computed duration is supported: it is validated at run time, not declined.
  assert(compileDirectJit([dynamic.instruction(0, 1)], binding));
  const missing = builder();
  missing.value({
    kind: 'load8',
    memory: { kind: 'memory', name: 'missing' },
    offset: missing.constant(0),
  });
  missing.delay(1);
  assert.equal(compileDirectJit([missing.instruction(0, 1)], binding), undefined);
});

test('duration overflow rejects after prefix and redirect validates before time consumption', () => {
  const b = builder();
  b.write('marker', b.constant(22));
  b.delay(2);
  const program = compileDirectJit([b.instruction(0, 99)], binding);
  const f = frame(program);
  f.time = 7_200_000_000_000_000 - 1;
  assert.throws(() => program.run(f, 7_200_000_000_000_000), /Time out of range/);
  assert.equal(f.states[5], 22);
  assert.equal(f.time, 7_200_000_000_000_000 - 1);
  const redirect = builder();
  const target = redirect.read('x');
  const delay = redirect.constant(2);
  redirect.operations.push({ kind: 'redirect', target, delay });
  const other = compileDirectJit([redirect.instruction(0, 99)], binding);
  const r = frame(other, [0, Infinity, 0, true, 0, 0]);
  assert.throws(() => other.run(r, 10), /Redirect target must be a finite number/);
  assert.equal(r.states[0], 99);
  assert.equal(r.time, 0);
});

test('dirty words preserve only successful writes when a later store fails', () => {
  const b = builder();
  b.write('marker', b.constant(17));
  const offset = b.constant(0);
  b.operations.push({ kind: 'store8', memory: ram, offset, value: b.constant(9) });
  b.operations.push({
    kind: 'store8',
    memory: { kind: 'memory', name: 'other' },
    offset: b.read('offset'),
    value: b.read('x'),
  });
  b.delay(2);
  const program = compileDirectJit([b.instruction(0, 99)], {
    ...binding,
    memories: new Map([
      ['ram', 0],
      ['other', 31],
    ]),
  });
  for (const [offset, value, error] of [
    [2, 5, RangeError],
    [-1, 5, RangeError],
    [0.5, 5, TypeError],
    [0, 0.5, TypeError],
    [0, Infinity, TypeError],
  ]) {
    const f = frame(program, [0, value, 0, true, offset, 0]);
    f.memories[31] = Uint8Array.of(3);
    assert.throws(() => program.run(f, 10), error);
    assert.deepEqual(f.stateDirty, [(1 << 0) | (1 << 5)]);
    assert.deepEqual(f.memoryDirty, [1]);
    assert.equal(f.memories[0][0], 9);
    assert.equal(f.memories[31][0], 3);
  }
});

test('dirty bits are idempotent and span state/memory word boundaries', () => {
  const b = builder();
  const one = b.constant(1);
  const two = b.constant(2);
  b.write('x', one);
  b.write('x', two);
  b.write('y', two);
  b.write('flag', b.constant(true));
  b.write('marker', two);
  const offset = b.constant(0);
  for (const name of ['ram', 'ram', 'other', 'last'])
    b.operations.push({ kind: 'store8', memory: { kind: 'memory', name }, offset, value: two });
  b.delay(5);
  const wide = {
    states: new Map([
      ['pc', 31],
      ['x', 32],
      ['y', 63],
      ['flag', 64],
      ['marker', 96],
    ]),
    memories: new Map([
      ['ram', 31],
      ['other', 32],
      ['last', 95],
    ]),
    pc: { name: 'pc', index: 31 },
  };
  const program = compileDirectJit([b.instruction(0, 99)], wide);
  const f = frame(program, new Array(100).fill(0));
  f.memories = Array.from({ length: 96 }, () => new Uint8Array(1));
  f.memoryDirty = [0, 0, 0];
  assert.equal(program.run(f, 1), 'deadline');
  assert.deepEqual(f.stateDirty, [1 << 31, (1 << 0) | (1 << 31), 1, 1]);
  assert.deepEqual(f.memoryDirty, [1 << 31, 1, 1 << 31]);
  f.stateDirty.fill(0);
  f.memoryDirty.fill(0);
  assert.equal(program.run(f, 6), 'fallback');
  assert.deepEqual(f.stateDirty, [0, 0, 0, 0]);
  assert.deepEqual(f.memoryDirty, [0, 0, 0]);
});

test('dirty words track only selected branch writes and no unsupported entry effects', () => {
  const b = builder();
  const condition = b.read('flag', 'bool');
  const value = b.constant(4);
  b.operations.push({
    kind: 'if',
    condition,
    yes: { operations: [{ kind: 'write', name: 'x', value }] },
    no: { operations: [{ kind: 'write', name: 'y', value }] },
  });
  const delay = b.constant(3);
  b.operations.push({ kind: 'redirect', target: value, delay });
  const program = compileDirectJit([b.instruction(0, 1)], binding);
  for (const condition of [true, false]) {
    const f = frame(program, [0, 1, 0, condition, 0, 0]);
    assert.equal(program.run(f, 1), 'deadline');
    assert.deepEqual(f.stateDirty, [1 | (condition ? 1 << 1 : 1 << 2)]);
    f.stateDirty.fill(0);
    f.stopAfterInstruction = true;
    assert.equal(program.run(f, 4), 'invalidated');
    assert.deepEqual(f.stateDirty, [0]);
    assert.deepEqual(f.memoryDirty, [0]);
    f.stopAfterInstruction = false;
    assert.equal(program.run(f, 5), 'fallback');
    assert.deepEqual(f.stateDirty, [0]);
  }
});

test('entry-blocked ISR state writes do not disable a cached dynamic-RAM hot loop', () => {
  const hot = builder();
  const count = hot.binary('add', hot.read('x'), hot.constant(1));
  const offset = hot.binary('bitAnd', count, hot.constant(3));
  const loaded = hot.value({ kind: 'load8', memory: ram, offset });
  const value = hot.binary('bitAnd', hot.binary('add', loaded, count), hot.constant(255));
  hot.write('x', count);
  hot.operations.push({ kind: 'store8', memory: ram, offset, value });
  const remaining = hot.binary('subtract', hot.read('offset'), hot.constant(1));
  hot.write('offset', remaining);
  const condition = hot.binary('greaterThan', remaining, hot.constant(0), 'bool');
  const busy = hot.constant(2);
  const interrupt = hot.constant(128);
  const target = hot.value({
    kind: 'select',
    condition,
    yes: { type: { kind: 'number' }, body: { operations: [{ kind: 'yield', value: busy }] } },
    no: { type: { kind: 'number' }, body: { operations: [{ kind: 'yield', value: interrupt }] } },
  });
  const delay = hot.constant(2);
  hot.operations.push({ kind: 'redirect', target, delay });
  const isr = builder();
  isr.write('y', isr.constant(999));
  isr.write('marker', isr.constant(17));
  isr.delay(3);
  const instructions = [hot.instruction(2, 3), isr.instruction(128, 129)];
  const program = compileDirectJit(instructions, {
    ...binding,
    entryBlockedStates: new Set(['marker']),
  });
  assert(program);
  assert.deepEqual(new Set(program.writeStates), new Set(['pc', 'x', 'offset']));
  assert.deepEqual(program.writeMemories, ['ram']);
  const f = frame(program, [2, 1, 0, true, 3, 0], [1, 2, 3, 4]);
  assert.equal(program.run(f, 10), 'fallback');
  assert.equal(f.time, 6);
  assert.equal(f.states[0], 128);
  assert.equal(f.states[1], 4);
  assert.equal(f.states[2], 0);
  assert.equal(f.states[4], 0);
  assert.equal(f.states[5], 0);
  assert.deepEqual(f.stateDirty, [1 | (1 << 1) | (1 << 4)]);
  assert.deepEqual(f.memoryDirty, [1]);
  f.stateDirty.fill(0);
  f.memoryDirty.fill(0);
  assert.equal(program.run(f, 20), 'fallback');
  assert.equal(f.states[0], 128);
  assert.equal(f.time, 6);
  assert.deepEqual(f.stateDirty, [0]);
  assert.deepEqual(f.memoryDirty, [0]);
});

test('entry-blocked memory writes in unselected branches stay complete-instruction barriers', () => {
  const load = builder();
  const value = load.value({ kind: 'load8', memory: ram, offset: load.read('offset') });
  load.delay(1);
  load.write('x', value);
  const store = builder();
  store.write('y', store.constant(999));
  const condition = store.constant(false);
  const offset = store.constant(0);
  const stored = store.constant(8);
  store.operations.push({
    kind: 'if',
    condition,
    yes: { operations: [{ kind: 'store8', memory: ram, offset, value: stored }] },
  });
  store.delay(3);
  const program = compileDirectJit([load.instruction(0, 128), store.instruction(128, 129)], {
    ...binding,
    entryBlockedMemories: new Set(['ram']),
  });
  assert(program);
  assert.deepEqual(program.readMemories, ['ram']);
  assert.deepEqual(program.writeMemories, []);
  assert.deepEqual(new Set(program.writeStates), new Set(['pc', 'x']));
  const f = frame(program);
  assert.equal(program.run(f, 10), 'fallback');
  assert.equal(f.states[0], 128);
  assert.equal(f.states[1], 7);
  assert.equal(f.states[2], 0);
  assert.deepEqual(f.memoryDirty, [0]);
  f.stateDirty.fill(0);
  assert.equal(program.run(f, 20), 'fallback');
  assert.equal(f.states[0], 128);
  assert.equal(f.states[2], 0);
  assert.deepEqual(f.stateDirty, [0]);
});

test('nested select entry barriers preserve first-PC ownership and are fixed at compilation', () => {
  const blocked = builder();
  blocked.write('y', blocked.constant(999));
  const condition = blocked.constant(false);
  const value = blocked.constant(7);
  const selected = blocked.value({
    kind: 'select',
    condition,
    yes: {
      type: { kind: 'number' },
      body: {
        operations: [
          {
            kind: 'if',
            condition,
            yes: { operations: [{ kind: 'write', name: 'marker', value }] },
          },
          { kind: 'yield', value },
        ],
      },
    },
    no: { type: { kind: 'number' }, body: { operations: [{ kind: 'yield', value }] } },
  });
  blocked.write('x', selected);
  blocked.delay(1);
  const accepted = builder();
  accepted.delay(1);
  const blockedStates = new Set(['marker']);
  const filtered = { ...binding, entryBlockedStates: blockedStates };
  const instructions = [
    blocked.instruction(0, 9),
    accepted.instruction(0, 10),
    accepted.instruction(2, 3),
  ];
  const program = compileDirectJit(instructions, filtered);
  assert(program);
  assert.deepEqual(program.readStates, ['pc']);
  assert.deepEqual(program.writeStates, ['pc']);
  const f = frame(program);
  assert.equal(program.run(f, 10), 'fallback');
  assert.equal(f.states[0], 0);
  assert.equal(f.states[2], 0);
  assert.deepEqual(f.stateDirty, [0]);
  blockedStates.clear();
  assert.equal(program.run(f, 10), 'fallback');
  const rebuilt = compileDirectJit(instructions, filtered);
  assert.equal(rebuilt.run(f, 10), 'fallback');
  assert.equal(f.states[0], 9);
  assert.equal(f.states[2], 999);
  assert.equal(
    compileDirectJit(instructions, { ...binding, entryBlockedStates: new Set(['pc']) }),
    undefined,
  );
});

test('arbitrary resource names are never interpolated into generated source', () => {
  const name = 'state"); throw new Error("injected"); //';
  const b = builder();
  b.write(name, b.constant(8));
  b.delay(1);
  const program = compileDirectJit([b.instruction(0, 9)], {
    ...binding,
    states: new Map([
      ['pc', 0],
      [name, 1],
    ]),
  });
  const f = frame(program);
  assert.equal(program.run(f, 2), 'fallback');
  assert.equal(f.states[1], 8);
});

test('safe integer and boolean literals, PCs and durations are inlined', () => {
  const b = builder();
  b.write('x', b.constant(7));
  b.write('flag', b.constant(true));
  b.delay(3);
  const program = compileDirectJit([b.instruction(5, 9)], binding);
  const source = generated(program);
  assert.doesNotMatch(source, /C\[/);
  assert.match(source, /case 5: \{/);
  assert.match(source, /S\[0\] = 9;/);
  // 常量不占语句：`7` / `true` 直接内联到写入点，没有中间的 `v = 7;`。
  assert.match(source, /S\[1\] = 7;/);
  assert.match(source, /S\[3\] = true;/);
  assert.doesNotMatch(source, /v\d+ = 7;/);
  assert.match(source, /F\.due = F\.time \+ 3;/);
  const f = frame(program, [5, 1, 0, true, 0, 0]);
  assert.equal(program.run(f, 5), 'fallback');
  assert.equal(f.states[1], 7);
  assert.equal(f.states[3], true);
  assert.equal(f.states[0], 9);
  assert.equal(f.time, 3);
  const redirect = builder();
  redirect.write('marker', redirect.constant(0));
  const target = redirect.constant(12);
  const delay = redirect.constant(4);
  redirect.operations.push({ kind: 'redirect', target, delay });
  const jumping = compileDirectJit([redirect.instruction(3, 4)], binding);
  const jumpSource = generated(jumping);
  assert.doesNotMatch(jumpSource, /C\[/);
  assert.match(jumpSource, /S\[0\] = H\.checkPc\(12\);/);
  assert.match(jumpSource, /F\.due = F\.time \+ 4;/);
  const r = frame(jumping, [3, 0, 0, true, 0, 0]);
  assert.equal(jumping.run(r, 10), 'fallback');
  assert.equal(r.states[0], 12);
  assert.equal(r.time, 4);
});

test('captured NaN, infinities and fractional numbers keep compileBody semantics', () => {
  const b = builder();
  b.write('x', b.constant(-0));
  b.write('y', b.constant(NaN));
  b.write('marker', b.constant(Infinity));
  b.write('flag', b.binary('equal', b.constant(1.5), b.constant(1.5), 'bool'));
  b.delay(1);
  const instructions = [b.instruction(0, 99)];
  const program = compileDirectJit(instructions, binding);
  const source = generated(program);
  assert.match(source, /S\[1\] = -0;/);
  assert.match(source, /S\[2\] = C\[0\];/);
  assert.match(source, /S\[5\] = C\[1\];/);
  // `equal(1.5, 1.5)` 在编译期求值为 `true`，两个小数常量连捕获都不需要。
  assert.match(source, /S\[3\] = true;/);
  assert.doesNotMatch(source, /= NaN|= Infinity|= 1\.5/);
  const f = frame(program);
  const reference = generic(instructions, f.states, f.memories);
  assert.equal(program.run(f, 2), reference.run(2));
  assert.deepEqual(f.states, reference.states);
  assert(Object.is(f.states[1], -0));
  assert.equal(Number.isNaN(f.states[2]), true);
  assert.equal(f.states[5], Infinity);
  assert.equal(f.states[3], true);
});

test('constant operand arithmetic evaluates at compile time and matches compileBody', () => {
  // Every operator the analyzer folds: the direct backend must reproduce the same primitive,
  // including signed zero, NaN, infinities, wrap-around shifts and truncated remainder.
  const cases = [
    ['add', 2, 3],
    ['subtract', 0, 1],
    ['multiply', 0, -1],
    ['divide', 1, 0],
    ['divide', 0, 0],
    ['remainder', -7, 3],
    ['power', 2, 31],
    ['lessThan', -1, 0],
    ['greaterThanOrEqual', 0, -0],
    ['notEqual', NaN, NaN],
    ['bitAnd', -1, 255],
    ['bitOr', 1, 2],
    ['bitXor', 5, 3],
    ['shiftLeft', 1, 33],
    ['shiftRight', -8, 2],
    ['shiftRightUnsigned', -1, 0],
  ];
  const unaries = [
    ['positive', -3],
    ['negate', 0],
    ['not', 0],
    ['bitNot', 0],
  ];
  const numeric = [
    ['abs', -4],
    ['floor', 1.5],
    ['round', 2.5],
    ['sqrt', -1],
    ['max', 1],
    ['isNaN', 0],
  ];
  const compare = (label, build) => {
    const b = builder();
    build(b);
    b.delay(1);
    const instructions = [b.instruction(0, 99)];
    const program = compileDirectJit(instructions, binding);
    assert(program, label);
    const f = frame(program);
    const reference = generic(instructions, f.states, f.memories);
    assert.equal(program.run(f, 2), reference.run(2), label);
    assert.deepEqual(f.states, reference.states, label);
    assert(Object.is(f.states[1], reference.states[1]), `${label}: ${f.states[1]}`);
    // Folded values own no slot: the block emits nothing but the write itself.
    assert.doesNotMatch(generated(program), /\bv\d+\b/, label);
  };
  for (const [operator, left, right] of cases)
    compare(`binary ${operator}`, (b) =>
      b.write('x', b.binary(operator, b.constant(left), b.constant(right), 'number')),
    );
  for (const [operator, value] of unaries)
    compare(`unary ${operator}`, (b) =>
      b.write('x', b.value({ kind: 'unary', operator, value: b.constant(value) })),
    );
  for (const [builtin, value] of numeric)
    compare(`numeric ${builtin}`, (b) =>
      b.write('x', b.value({ kind: 'numeric', builtin, args: [b.constant(value)] })),
    );

  const folded = builder();
  folded.write('x', folded.binary('add', folded.constant(2), folded.constant(3)));
  folded.write('flag', folded.binary('equal', folded.constant(2), folded.constant(3), 'bool'));
  folded.delay(1);
  const source = generated(compileDirectJit([folded.instruction(0, 99)], binding));
  assert.match(source, /S\[1\] = 5;/);
  assert.match(source, /S\[3\] = false;/);
});

test('an operand known only at run time keeps its slot and stays unfolded', () => {
  const b = builder();
  b.write('x', b.binary('add', b.read('y'), b.constant(5)));
  b.delay(1);
  const program = compileDirectJit([b.instruction(0, 99)], binding);
  const source = generated(program);
  // The constant is inlined into the expression; the unknown operand keeps one slot.
  assert.match(source, /v\d+ = \(v\d+ \+ 5\);/);
  assert.doesNotMatch(source, /v\d+ = 5;/);
  const f = frame(program);
  const reference = generic([b.instruction(0, 99)], f.states, f.memories);
  assert.equal(program.run(f, 2), reference.run(2));
  assert.deepEqual(f.states, reference.states);
});

test('compact reuses registers for sequential values without changing results', () => {
  // Each step reads a fresh operand and keeps only the running sum: the two live values
  // overlap for one line, so a long chain needs a handful of registers instead of one per
  // virtual result.
  const b = builder();
  let chain = b.read('x');
  let values = 1;
  for (let step = 0; step < 60; step++) {
    chain = b.binary('add', chain, b.read('y'));
    values += 2;
  }
  b.write('marker', chain);
  b.delay(1);
  const instructions = [b.instruction(0, 99)];
  const program = compileDirectJit(instructions, binding);
  assert(program);
  assert(
    program.localCount > 0 && program.localCount < 8,
    `${program.localCount} slots for ${values} virtual results`,
  );
  const source = generated(program);
  const indices = [...source.matchAll(/\bv(\d+)\b/g)].map((match) => Number(match[1]));
  assert(Math.max(...indices) < program.localCount, 'every emitted token uses a compacted slot');
  const f = frame(program, [0, 3, 4, true, 0, 0]);
  const reference = generic(instructions, f.states, f.memories);
  assert.equal(program.run(f, 5), reference.run(5));
  assert.deepEqual(f.states, reference.states);
  assert.equal(f.states[5], 3 + 60 * 4);
});

test('compact keeps redefined locals and a dynamic duration slot consistent', () => {
  const b = builder();
  const initial = b.read('x');
  b.operations.push({ kind: 'local', local: 7, type: { kind: 'number' }, initial });
  for (let step = 1; step <= 24; step++) {
    const current = b.value({ kind: 'localRead', local: 7 });
    const next = b.binary('add', current, b.constant(step));
    b.operations.push({ kind: 'localWrite', local: 7, value: next });
  }
  // The duration owns a high virtual index but must reach the continuation under its
  // compacted name; the local slot spans every redefinition up to the suffix read.
  const duration = b.value({ kind: 'localRead', local: 7 });
  b.operations.push({ kind: 'elapse', duration });
  b.write('marker', b.value({ kind: 'localRead', local: 7 }));
  const instructions = [b.instruction(0, 99)];
  const program = compileDirectJit(instructions, binding);
  assert(program);
  const source = generated(program);
  assert.match(source, /F\.due = F\.time \+ .*H\.checkDuration\(v\d+\)/);
  const indices = [...source.matchAll(/\bv(\d+)\b/g)].map((match) => Number(match[1]));
  assert(
    Math.max(...indices) < program.localCount,
    'duration and local tokens all use compacted slots',
  );
  assert(program.localCount < 8, `${program.localCount} slots for the local chain`);
  const f = frame(program, [0, 0, 0, false, 0, 0]);
  const reference = generic(instructions, f.states, f.memories);
  assert.equal(program.run(f, 40), 'deadline');
  assert(f.resume > 0);
  assert.equal(f.time, 40);
  assert.equal(program.run(f, 1_000), reference.run(1_000));
  assert.deepEqual(f.states, reference.states);
  assert.equal(f.time, 300);
  assert.equal(f.states[5], 300);
});

test('an IT guard chain stays inside the statements-per-operation budget', () => {
  // The shape #256 targets: repeated `equal(read, literal)` feeding a `select` ladder. The
  // literals must cost nothing, so the ratio is measured as emitted statements per IR op.
  const b = builder();
  let selected = b.read('x');
  for (let lane = 0; lane < 14; lane++) {
    const condition = b.binary('equal', b.read('y'), b.constant(lane), 'bool');
    const yes = [];
    const level = b.value(
      { kind: 'constant', constant: { kind: 'number', value: lane } },
      'number',
      yes,
    );
    yes.push({ kind: 'yield', value: level });
    const no = [];
    no.push({ kind: 'yield', value: selected });
    selected = b.value({
      kind: 'select',
      condition,
      yes: { type: { kind: 'number' }, body: { operations: yes } },
      no: { type: { kind: 'number' }, body: { operations: no } },
    });
  }
  b.write('marker', selected);
  b.delay(1);
  const instructions = [b.instruction(0, 99)];
  const program = compileDirectJit(instructions, binding);
  const { emitStats } = program;
  assert(emitStats, 'emitStats is a development-only diagnostic on the program');
  assert.equal(Object.keys(program).includes('emitStats'), false, 'diagnostic stays hidden');
  assert.equal(emitStats.selectBlocks, 0, 'every pure select folds into a ternary');
  assert.equal(emitStats.operations, instructions[0].body.operations.length);
  assert(
    emitStats.statementsPerOperation <= 1.1,
    `statements/op ${emitStats.statementsPerOperation} over ${emitStats.statements} statements`,
  );
  for (const y of [0, 5, 13, 14]) {
    const f = frame(program, [0, 3, y, true, 0, 0]);
    const reference = generic(instructions, f.states, f.memories);
    assert.equal(program.run(f, 5), reference.run(5));
    assert.deepEqual(f.states, reference.states);
    assert.equal(f.states[5], y < 14 ? y : 3);
  }
});

test('pure scalar select folds into one conditional expression', () => {
  const b = builder();
  const condition = b.read('flag', 'bool');
  const yes = [];
  const left = b.value({ kind: 'constant', constant: { kind: 'number', value: 4 } }, 'number', yes);
  const right = b.value(
    { kind: 'constant', constant: { kind: 'number', value: 3 } },
    'number',
    yes,
  );
  const sum = b.value({ kind: 'binary', operator: 'add', left, right }, 'number', yes);
  yes.push({ kind: 'yield', value: sum });
  const no = [];
  const current = b.value({ kind: 'read', resource: 'state', name: 'y' }, 'number', no);
  no.push({ kind: 'yield', value: current });
  const selected = b.value({
    kind: 'select',
    condition,
    yes: { type: { kind: 'number' }, body: { operations: yes } },
    no: { type: { kind: 'number' }, body: { operations: no } },
  });
  b.write('x', selected);
  b.delay(1);
  const instructions = [b.instruction(0, 99)];
  const program = compileDirectJit(instructions, binding);
  const source = generated(program);
  assert.match(
    source,
    /v\d+ = \(typeof v\d+ === "boolean" \? v\d+ : H\.checkBoolean\(v\d+\)\) \? \(4 \+ 3\) : S\[2\];/,
  );
  assert.doesNotMatch(source, /select\d+:/);
  assert(program.readStates.includes('y'));
  for (const flag of [true, false]) {
    const f = frame(program, [0, 0, 42, flag, 0, 0]);
    const reference = generic(instructions, f.states, f.memories);
    assert.equal(program.run(f, 5), reference.run(5));
    assert.deepEqual(f.states, reference.states);
    assert.equal(f.states[1], flag ? 7 : 42);
  }
});

test('direct conditions skip checks only for operations that produce booleans', () => {
  for (const kind of ['and', 'or']) {
    const b = builder();
    const x = b.read('x');
    const compare = b.binary('greaterThan', x, b.constant(0), 'bool');
    const predicate = b.value({ kind: 'numeric', builtin: 'isInteger', args: [x] }, 'bool');
    const inverted = b.value(
      { kind: 'unary', operator: 'not', value: kind === 'and' ? compare : predicate },
      'bool',
    );
    const flag = b.read('flag', 'bool');
    const condition = b.value(
      {
        kind,
        left: inverted,
        right: { type: { kind: 'bool' }, body: { operations: [{ kind: 'yield', value: flag }] } },
      },
      'bool',
    );
    for (const [index, value] of [compare, predicate, condition].entries()) {
      const result = b.constant(index + 1);
      b.operations.push({
        kind: 'if',
        condition: value,
        yes: { operations: [{ kind: 'write', name: 'marker', value: result }] },
      });
    }
    b.delay(1);
    const instructions = [b.instruction(0, 99)];
    const program = compileDirectJit(instructions, binding);
    const source = generated(program);
    assert.equal([...source.matchAll(/H\.checkBoolean\(/g)].length, 1, kind);

    for (const x of [-1, 0.5, 1]) {
      for (const flag of [true, false, 'not a boolean']) {
        const f = frame(program, [0, x, 0, flag, 0, 0]);
        const reference = generic(instructions, f.states, f.memories);
        const readsRight = kind === 'and' ? x <= 0 : Number.isInteger(x);
        if (readsRight && typeof flag !== 'boolean') {
          const error = { name: 'TypeError', message: 'Condition must be a boolean' };
          assert.throws(() => reference.run(5), error);
          assert.throws(() => program.run(f, 5), error);
        } else {
          assert.equal(program.run(f, 5), reference.run(5));
          assert.deepEqual(f.states, reference.states);
        }
      }
    }
  }
});

test('select branches with effects or extra yields keep the labeled block', () => {
  const effectful = builder();
  const condition = effectful.read('flag', 'bool');
  const value = effectful.constant(4);
  const selected = effectful.value({
    kind: 'select',
    condition,
    yes: {
      type: { kind: 'number' },
      body: {
        operations: [
          { kind: 'write', name: 'marker', value },
          { kind: 'yield', value },
        ],
      },
    },
    no: {
      type: { kind: 'number' },
      body: {
        operations: [
          { kind: 'write', name: 'x', value },
          { kind: 'yield', value },
        ],
      },
    },
  });
  effectful.write('y', selected);
  effectful.delay(1);
  const instructions = [effectful.instruction(0, 99)];
  const program = compileDirectJit(instructions, binding);
  const source = generated(program);
  assert.match(source, /select0: \{/);
  assert.equal(program.emitStats.selectBlocks, 1);
  // 条件守卫自身带三目；这里只要求分支没有被折成 `cond ? (…) : (…)` 的单表达式。
  assert.doesNotMatch(source, /\) \? \(/);
  for (const flag of [true, false]) {
    const f = frame(program, [0, 1, 0, flag, 0, 0]);
    const reference = generic(instructions, f.states, f.memories);
    assert.equal(program.run(f, 5), reference.run(5));
    assert.deepEqual(f.states, reference.states);
    assert.equal(f.states[2], 4);
    assert.equal(f.states[1], flag ? 1 : 4);
    assert.equal(f.states[5], flag ? 4 : 0);
    assert.deepEqual(f.stateDirty, [1 | (1 << 2) | (flag ? 1 << 5 : 1 << 1)]);
  }
  const repeated = builder();
  const repeatedCondition = repeated.read('flag', 'bool');
  const repeatedValue = repeated.constant(6);
  const twice = repeated.value({
    kind: 'select',
    condition: repeatedCondition,
    yes: {
      type: { kind: 'number' },
      body: {
        operations: [
          { kind: 'yield', value: repeatedValue },
          { kind: 'yield', value: repeatedValue },
        ],
      },
    },
    no: {
      type: { kind: 'number' },
      body: { operations: [{ kind: 'yield', value: repeatedValue }] },
    },
  });
  repeated.write('y', twice);
  repeated.delay(1);
  const looped = compileDirectJit([repeated.instruction(0, 99)], binding);
  assert.match(generated(looped), /select0: \{/);
  const f = frame(looped, [0, 0, 0, true, 0, 0]);
  assert.equal(looped.run(f, 5), 'fallback');
  assert.equal(f.states[2], 6);
});

test('wide loads and stores match compileBody for both byte orders and unaligned offsets', () => {
  const b = builder();
  const le16 = b.value({ kind: 'load16le', memory: ram, offset: b.constant(0) });
  const be16 = b.value({ kind: 'load16be', memory: ram, offset: b.constant(1) });
  const le32 = b.value({ kind: 'load32le', memory: ram, offset: b.constant(0) });
  const be32 = b.value({ kind: 'load32be', memory: ram, offset: b.constant(1) });
  b.write('x', le16);
  b.write('y', be16);
  b.write('marker', le32);
  b.write('offset', be32);
  b.operations.push({
    kind: 'store16le',
    memory: ram,
    offset: b.constant(2),
    value: b.constant(0x1234),
  });
  b.operations.push({
    kind: 'store16be',
    memory: ram,
    offset: b.constant(0),
    value: b.constant(0xabcd),
  });
  b.operations.push({
    kind: 'store32le',
    memory: ram,
    offset: b.constant(0),
    value: b.constant(0x01020304),
  });
  b.operations.push({
    kind: 'store32be',
    memory: ram,
    offset: b.constant(2),
    value: b.constant(0x01020304),
  });
  b.delay(1);
  const instructions = [b.instruction(0, 99)];
  const program = compileDirectJit(instructions, binding);
  assert(program);
  assert.match(generated(program), /MV\[0\]/);
  const first = frame(program, [0, 0, 0, true, 0, 0], [0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc]);
  const reference = generic(instructions, first.states, first.memories);
  assert.equal(program.run(first, 5), reference.run(5));
  assert.deepEqual(first.states, reference.states);
  assert.deepEqual(first.memories, reference.memories);
  assert.equal(first.states[1], 0x3412);
  assert.equal(first.states[2], 0x3456);
  assert.equal(first.states[5], 0x78563412);
  assert.equal(first.states[4], 0x3456789a);
  assert.deepEqual(Array.from(first.memories[0]), [0x04, 0x03, 0x01, 0x02, 0x03, 0x04]);
  assert.deepEqual(program.readMemories, ['ram']);
  assert.deepEqual(program.writeMemories, ['ram']);
});

test('wide accesses keep host addressing order and error messages', () => {
  for (const [kind, offset, stored, error, message] of [
    ['load16le', 0.5, null, TypeError, /offset must be a safe integer/],
    ['load32be', NaN, null, TypeError, /offset must be a safe integer/],
    ['load16be', -1, null, RangeError, /offset must be nonnegative/],
    ['load16le', 2, null, RangeError, /Memory range is out of bounds/],
    ['load32le', 0, null, RangeError, /Memory range is out of bounds/],
    ['store16le', 2, 5, RangeError, /Memory range is out of bounds/],
    ['store32be', -1, 0.5, RangeError, /offset must be nonnegative/],
    ['store16be', 0, 0.5, TypeError, /stored value must be a safe integer/],
  ]) {
    const b = builder();
    const at = b.read('offset');
    if (kind.startsWith('store')) {
      const value = stored === null ? b.read('x') : b.constant(stored);
      b.operations.push({ kind, memory: ram, offset: at, value });
    } else b.value({ kind, memory: ram, offset: at });
    b.delay(1);
    const instructions = [b.instruction(0, 99)];
    const program = compileDirectJit(instructions, binding);
    assert(program, kind);
    const capture = (run) => {
      try {
        run();
        return null;
      } catch (thrown) {
        return thrown;
      }
    };
    const f = frame(program, [0, 1, 0, true, offset, 0], [7, 8, 9]);
    const reference = generic(instructions, f.states, f.memories);
    const direct = capture(() => program.run(f, 5));
    const expected = capture(() => reference.run(5));
    assert(direct instanceof error, `${kind} ${offset}`);
    assert.match(direct.message, message);
    assert.equal(direct.constructor, expected.constructor);
    assert.equal(direct.message, expected.message);
  }
});

test('entry-blocked memories keep every load kind eligible and exclude stores', () => {
  const loads = builder();
  const le = loads.value({ kind: 'load16le', memory: ram, offset: loads.constant(0) });
  const be = loads.value({ kind: 'load32be', memory: ram, offset: loads.constant(0) });
  loads.write('x', le);
  loads.write('y', be);
  loads.delay(1);
  const stores = builder();
  stores.operations.push({
    kind: 'store16le',
    memory: ram,
    offset: stores.constant(0),
    value: stores.constant(1),
  });
  stores.delay(1);
  const blocked = { ...binding, entryBlockedMemories: new Set(['ram']) };
  const program = compileDirectJit([loads.instruction(0, 2), stores.instruction(2, 3)], blocked);
  assert(program);
  assert.deepEqual(program.readMemories, ['ram']);
  assert.deepEqual(program.writeMemories, []);
  const f = frame(program, [0, 0, 0, true, 0, 0], [0x12, 0x34, 0x56, 0x78]);
  assert.equal(program.run(f, 5), 'fallback');
  assert.equal(f.states[0], 2);
  assert.equal(f.states[1], 0x3412);
  assert.equal(f.states[2], 0x12345678);
  assert.deepEqual(f.memories[0], Uint8Array.from([0x12, 0x34, 0x56, 0x78]));
  assert.deepEqual(f.memoryDirty, [0]);
  assert.equal(compileDirectJit([stores.instruction(2, 3)], blocked), undefined);
});

test('and/or short-circuit and skip right-region effects', () => {
  for (const kind of ['and', 'or']) {
    const b = builder();
    const condition = b.read('flag', 'bool');
    const marker = b.constant(9);
    const right = b.read('x', 'bool');
    const rightOperations = [
      { kind: 'write', name: 'marker', value: marker },
      { kind: 'yield', value: right },
    ];
    const combined = b.value(
      {
        kind,
        left: condition,
        right: { type: { kind: 'bool' }, body: { operations: rightOperations } },
      },
      'bool',
    );
    b.write('y', combined);
    b.delay(1);
    const instructions = [b.instruction(0, 99)];
    const program = compileDirectJit(instructions, binding);
    assert(program, kind);
    assert.match(generated(program), new RegExp(`${kind}0: \\{`));
    for (const flag of [true, false]) {
      for (const value of [true, false]) {
        const f = frame(program, [0, value, null, flag, 0, 0]);
        const reference = generic(instructions, f.states, f.memories);
        assert.equal(program.run(f, 5), reference.run(5));
        assert.deepEqual(f.states, reference.states);
        const evaluated = kind === 'and' ? flag : !flag;
        assert.equal(f.states[5], evaluated ? 9 : 0);
        assert.equal(f.states[2], evaluated ? value : flag);
      }
    }
  }
});

test('match arms compare patterns like compileBody and fall through to otherwise', () => {
  const b = builder();
  const value = b.read('y');
  const arm = (pattern, literal) => {
    const body = [];
    const result = b.value(
      { kind: 'constant', constant: { kind: 'number', value: literal } },
      'number',
      body,
    );
    body.push({ kind: 'yield', value: result });
    return { pattern, body: { operations: body } };
  };
  const otherwise = [];
  const fallback = b.value(
    { kind: 'constant', constant: { kind: 'number', value: 99 } },
    'number',
    otherwise,
  );
  otherwise.push({ kind: 'yield', value: fallback });
  const match = {
    kind: 'match',
    value,
    arms: [
      arm({ kind: 'number', value: 3 }, 30),
      arm({ kind: 'bool', value: true }, 31),
      arm({ kind: 'string', value: 'alpha' }, 32),
      arm({ kind: 'enum', name: 'Mode', member: 'Busy' }, 33),
      arm({ kind: 'none' }, 34),
    ],
    otherwise: { operations: otherwise },
  };
  const condition = b.read('flag', 'bool');
  const no = [];
  const zero = b.value({ kind: 'constant', constant: { kind: 'number', value: 0 } }, 'number', no);
  no.push({ kind: 'yield', value: zero });
  const selected = b.value({
    kind: 'select',
    condition,
    yes: { type: { kind: 'number' }, body: { operations: [match] } },
    no: { type: { kind: 'number' }, body: { operations: no } },
  });
  b.write('marker', selected);
  b.delay(1);
  const instructions = [b.instruction(0, 99)];
  const program = compileDirectJit(instructions, binding);
  assert(program);
  const source = generated(program);
  assert.match(source, /H\.equalValues\(/);
  assert.match(source, /H\.equalValues\(v\d+, "alpha"\)/);
  for (const [state, expected] of [
    [3, 30],
    [true, 31],
    ['alpha', 32],
    ['Busy', 33],
    [null, 34],
    [42, 99],
  ]) {
    const f = frame(program, [0, 1, state, true, 0, 0]);
    const reference = generic(instructions, f.states, f.memories);
    assert.equal(program.run(f, 5), reference.run(5));
    assert.deepEqual(f.states, reference.states);
    assert.equal(f.states[5], expected, String(state));
  }
});

test('statement match needs no output while value-position match requires otherwise', () => {
  const b = builder();
  const value = b.read('y');
  const hit = b.constant(7);
  const miss = b.constant(8);
  b.operations.push({
    kind: 'match',
    value,
    arms: [
      {
        pattern: { kind: 'number', value: 3 },
        body: { operations: [{ kind: 'write', name: 'x', value: hit }] },
      },
    ],
    otherwise: { operations: [{ kind: 'write', name: 'marker', value: miss }] },
  });
  b.delay(1);
  const instructions = [b.instruction(0, 99)];
  const program = compileDirectJit(instructions, binding);
  assert(program);
  for (const [state, x, marker] of [
    [3, 7, 0],
    [4, 1, 8],
  ]) {
    const f = frame(program, [0, 1, state, true, 0, 0]);
    const reference = generic(instructions, f.states, f.memories);
    assert.equal(program.run(f, 5), reference.run(5));
    assert.deepEqual(f.states, reference.states);
    assert.equal(f.states[1], x);
    assert.equal(f.states[5], marker);
  }
  const only = builder();
  only.operations.push({
    kind: 'match',
    value: only.read('y'),
    arms: [],
    otherwise: { operations: [{ kind: 'write', name: 'x', value: only.constant(5) }] },
  });
  only.delay(1);
  const always = compileDirectJit([only.instruction(0, 99)], binding);
  assert(always);
  const f = frame(always);
  assert.equal(always.run(f, 5), 'fallback');
  assert.equal(f.states[1], 5);
  const incomplete = builder();
  const inner = [];
  const innerValue = incomplete.value(
    { kind: 'constant', constant: { kind: 'number', value: 1 } },
    'number',
    inner,
  );
  inner.push({ kind: 'yield', value: innerValue });
  const partial = {
    kind: 'match',
    value: incomplete.read('y'),
    arms: [{ pattern: { kind: 'number', value: 3 }, body: { operations: inner } }],
  };
  const no = [];
  const zero = incomplete.value(
    { kind: 'constant', constant: { kind: 'number', value: 0 } },
    'number',
    no,
  );
  no.push({ kind: 'yield', value: zero });
  const selected = incomplete.value({
    kind: 'select',
    condition: incomplete.read('flag', 'bool'),
    yes: { type: { kind: 'number' }, body: { operations: [partial] } },
    no: { type: { kind: 'number' }, body: { operations: no } },
  });
  incomplete.write('marker', selected);
  incomplete.delay(1);
  assert.equal(compileDirectJit([incomplete.instruction(0, 99)], binding), undefined);
});

const hostBinding = { ...binding, host: true };

test('host publication suspends at elapse start and preserves captured suffixes in every emitter', () => {
  for (const mode of ['whole', 'split', 'resident']) {
    const b = builder();
    b.write('x', b.binary('add', b.read('x'), b.constant(1)));
    const loaded = b.value({ kind: 'load8', memory: ram, offset: b.constant(0) });
    const intent = b.value(
      { kind: 'resistor', to: { kind: 'pin', name: 'rail' }, resistance: b.constant(1000) },
      'intent',
    );
    b.operations.push({ kind: 'writeIntent', pin: { kind: 'pin', name: 'out' }, value: intent });
    b.delay(5);
    b.write('y', loaded);
    b.operations.push({ kind: 'writeIntent', pin: { kind: 'pin', name: 'peer' }, value: intent });
    const program = compileDirectJit(
      [b.instruction(0, 99)],
      {
        ...hostBinding,
        split: mode !== 'whole',
        shardSlotLimit: 0,
        shardSize: 1,
      },
      mode === 'resident' ? compileDirectJit.createCache() : undefined,
    );
    const f = frame(program);
    const log = hostRecorder(() => f.time);
    f.host = {
      ...log,
      intent: (...args) => {
        log.intent(...args);
        f.publishPending = true;
      },
    };
    assert.equal(program.run(f, 4), 'invalidated', mode);
    assert.equal(f.time, 0, mode);
    assert.equal(f.due, 5, mode);
    assert(f.resume > 0, mode);
    assert.equal(f.states[1], 2, mode);
    f.publishPending = false;
    f.memories[0][0] = 200;
    assert.equal(program.run(f, 5), 'deadline', mode);
    assert.equal(f.states[2], 0, mode);
    assert.equal(program.run(f, 6), 'invalidated', mode);
    assert.equal(f.time, 5, mode);
    assert.equal(f.resume, 0, mode);
    assert.equal(f.states[2], 7, mode);
    assert.equal(f.states[1], 2, mode);
    assert.deepEqual(
      log.entries.filter(([kind]) => kind === 'intent').map((entry) => entry[3]),
      [0, 5],
    );
    f.publishPending = false;
    assert.equal(program.run(f, 6), 'fallback', mode);
  }
});

test('publication preserves a zero-duration instruction as one atomic prefix and suffix', () => {
  const b = builder();
  const intent = b.value(
    { kind: 'resistor', to: { kind: 'pin', name: 'rail' }, resistance: b.constant(1000) },
    'intent',
  );
  b.operations.push({ kind: 'writeIntent', pin: { kind: 'pin', name: 'out' }, value: intent });
  b.delay(0);
  b.write('marker', b.constant(42));
  const program = compileDirectJit([b.instruction(0, 0)], hostBinding);
  const f = frame(program);
  f.host = {
    ...hostRecorder(() => f.time),
    intent: () => {
      f.publishPending = true;
    },
  };
  assert.equal(program.run(f, 10), 'invalidated');
  assert.equal(f.time, 0);
  assert.equal(f.resume, 0);
  assert.equal(f.states[5], 42);
});

function messageRegion(scope, text) {
  const operations = [];
  const result = scope.value(
    { kind: 'constant', constant: { kind: 'string', value: text } },
    'string',
    operations,
  );
  operations.push({ kind: 'yield', value: result });
  return { type: { kind: 'string' }, body: { operations } };
}

test('send, notify and now keep program order and frame time', () => {
  const b = builder();
  b.write('x', b.constant(4));
  b.operations.push({ kind: 'send', channel: 'bus', value: b.read('x') });
  b.operations.push({ kind: 'notify', notification: 'tick' });
  b.delay(3);
  b.operations.push({ kind: 'send', channel: 'bus', value: b.constant(9) });
  b.operations.push({ kind: 'write', name: 'marker', value: b.value({ kind: 'now' }) });
  const instructions = [b.instruction(0, 99)];
  const program = compileDirectJit(instructions, hostBinding);
  assert(program);
  const source = generated(program);
  assert.doesNotMatch(source, /bus|tick/);
  const f = frame(program);
  const log = hostRecorder(() => f.time);
  f.host = log;
  const reference = generic(instructions, f.states, f.memories, (machine) =>
    hostRecorder(() => machine.time),
  );
  assert.equal(program.run(f, 10), reference.run(10));
  assert.deepEqual(f.states, reference.states);
  assert.equal(f.states[5], 3);
  assert.deepEqual(log.entries, [
    ['send', 'bus', 4, 0],
    ['notify', 'tick', 0],
    ['send', 'bus', 9, 3],
  ]);
  assert.deepEqual(log.entries, reference.log);
});

test('readSample, field and match read host samples without leaking names', () => {
  const b = builder();
  const sample = b.value({ kind: 'readSample', pin: { kind: 'pin', name: 'p1' } }, 'sample');
  const level = b.value({ kind: 'field', value: sample, field: 'level' }, 'string');
  b.operations.push({
    kind: 'match',
    value: level,
    arms: [
      {
        pattern: { kind: 'string', value: 'high' },
        body: { operations: [{ kind: 'write', name: 'marker', value: b.constant(1) }] },
      },
      {
        pattern: { kind: 'string', value: 'low' },
        body: { operations: [{ kind: 'write', name: 'marker', value: b.constant(2) }] },
      },
    ],
    otherwise: { operations: [{ kind: 'write', name: 'marker', value: b.constant(0) }] },
  });
  b.delay(1);
  const instructions = [b.instruction(0, 99)];
  const program = compileDirectJit(instructions, hostBinding);
  assert(program);
  const source = generated(program);
  assert.match(source, /F\.host\.sample\(C\[0\]\)/);
  assert.match(source, /H\.equalValues\(v\d+, "high"\)/);
  assert.doesNotMatch(source, /p1|level/);
  const f = frame(program);
  const log = hostRecorder(() => f.time);
  f.host = log;
  const reference = generic(instructions, f.states, f.memories, (machine) =>
    hostRecorder(() => machine.time),
  );
  assert.equal(program.run(f, 5), reference.run(5));
  assert.deepEqual(f.states, reference.states);
  assert.equal(f.states[5], 1);
  assert.deepEqual(log.entries, [['sample', 'p1', 0]]);
  assert.deepEqual(log.entries, reference.log);
});

test('outlined resident arms keep access to bound pin samples and resistor slots', () => {
  const b = builder();
  const takeShortArm = b.read('flag', 'bool');
  const resistance = b.constant(100);
  const pin = { kind: 'pin', name: 'p1' };
  const cold = [];
  const sample = b.value({ kind: 'readSample', pin }, 'sample', cold);
  const voltage = b.value({ kind: 'field', value: sample, field: 'voltage' }, 'number', cold);
  let acc = voltage;
  const zero = b.constant(0);
  for (let i = 0; i < 600; i++) {
    acc = b.value({ kind: 'binary', operator: 'add', left: acc, right: zero }, 'number', cold);
  }
  cold.push({ kind: 'write', name: 'marker', value: acc });
  const intent = b.value({ kind: 'resistor', to: pin, resistance }, 'intent', cold);
  cold.push({ kind: 'writeIntent', pin, value: intent });
  b.operations.push({
    kind: 'if',
    condition: takeShortArm,
    yes: { operations: [{ kind: 'write', name: 'marker', value: resistance }] },
    no: { operations: cold },
  });
  b.delay(1);

  const settings = { ...hostBinding, pins: new Map([['p1', 0]]), split: true, shardSlotLimit: 0 };
  let program;
  const sources = captureFactories(() => {
    program = compileDirectJit([b.instruction(0, 99)], settings, compileDirectJit.createCache());
  });
  assert(program);
  assert.match(sources.join('\n'), /function outlined\d+\(/);
  const f = frame(program, [0, 0, 0, false, 0, 0]);
  const electricalIntent = [];
  const writes = [];
  f.pins = [{ sample: { voltage: 3.3 } }];
  f.resistors = [];
  f.host = { resistor: () => electricalIntent };
  f.writePinIntent = (slot, value) => writes.push([slot, value]);
  assert.equal(program.run(f, 5), 'fallback');
  assert.equal(f.states[5], 3.3);
  assert.deepEqual(f.resistors, [electricalIntent]);
  assert.deepEqual(writes, [[0, electricalIntent]]);
});

test('resistor, combineIntents and writeIntent record in program order', () => {
  const b = builder();
  const first = b.value(
    { kind: 'resistor', to: { kind: 'pin', name: 'p1' }, resistance: b.constant(100) },
    'intent',
  );
  const second = b.value(
    { kind: 'resistor', to: { kind: 'pin', name: 'p2' }, resistance: b.constant(200) },
    'intent',
  );
  const combined = b.value({ kind: 'combineIntents', values: [first, second] }, 'intent');
  b.operations.push({ kind: 'writeIntent', pin: { kind: 'pin', name: 'p2' }, value: combined });
  b.delay(1);
  const instructions = [b.instruction(0, 99)];
  const program = compileDirectJit(instructions, hostBinding);
  assert(program);
  const source = generated(program);
  assert.match(source, /H\.combineIntents\(\[/);
  assert.doesNotMatch(source, /p1|p2/);
  const f = frame(program);
  const log = hostRecorder(() => f.time);
  f.host = log;
  const reference = generic(instructions, f.states, f.memories, (machine) =>
    hostRecorder(() => machine.time),
  );
  assert.equal(program.run(f, 5), reference.run(5));
  assert.deepEqual(log.entries, [
    ['resistor', 'p1', 100, 0],
    ['resistor', 'p2', 200, 0],
    ['intent', 'p2', ['pullUp', 'pullUp'], 0],
  ]);
  assert.deepEqual(log.entries, reference.log);
  assert(Object.isFrozen(log.entries[2][2]));
});

test('a wide select over pin intents stays direct and runs only the taken branch', () => {
  const b = builder();
  const condition = b.read('flag', 'bool');
  const yes = [];
  const no = [];
  const yesIntent = b.value(
    { kind: 'resistor', to: { kind: 'pin', name: 'p1' }, resistance: b.constant(100) },
    'intent',
    yes,
  );
  yes.push({ kind: 'yield', value: yesIntent });
  const noIntent = b.value(
    { kind: 'resistor', to: { kind: 'pin', name: 'p2' }, resistance: b.constant(200) },
    'intent',
    no,
  );
  no.push({ kind: 'yield', value: noIntent });
  const chosen = b.value(
    {
      kind: 'select',
      condition,
      yes: { type: { kind: 'intent' }, body: { operations: yes } },
      no: { type: { kind: 'intent' }, body: { operations: no } },
    },
    'intent',
  );
  b.operations.push({ kind: 'writeIntent', pin: { kind: 'pin', name: 'p3' }, value: chosen });
  b.delay(1);
  const instructions = [b.instruction(0, 99)];
  const program = compileDirectJit(instructions, hostBinding);
  assert(program, 'wide select must not disqualify the instruction');
  const source = generated(program);
  assert.match(source, /select\d+: \{/);
  assert.doesNotMatch(source, /p1|p2|p3/);
  for (const [flag, expected] of [
    [true, ['resistor', 'p1', 100, 0]],
    [false, ['resistor', 'p2', 200, 0]],
  ]) {
    const f = frame(program);
    f.states[3] = flag;
    const log = hostRecorder(() => f.time);
    f.host = log;
    const reference = generic(instructions, f.states, f.memories, (machine) =>
      hostRecorder(() => machine.time),
    );
    assert.equal(program.run(f, 5), reference.run(5));
    assert.deepEqual(f.states, reference.states);
    assert.deepEqual(log.entries, [expected, ['intent', 'p3', ['pullUp'], 0]]);
    assert.deepEqual(log.entries, reference.log);
  }
});

test('a declared busy-wait head folds rounds and never crosses the deadline', () => {
  const b = builder();
  b.write('marker', b.constant(1));
  b.delay(2);
  const instruction = b.instruction(0, 2);
  const delayed = {
    ...binding,
    delayLoops: new Map([[0, { counter: binding.states.get('x'), cycles: 1000 }]]),
  };
  const program = compileDirectJit([instruction], delayed);
  assert(program);
  const source = generated(program);
  assert.match(
    source,
    /let rounds = Math\.min\(S\[\d+\] - 1, Math\.floor\(\(deadline - F\.time\) \/ 1000\)\);\n/,
  );

  // Horizon inside the wait: only the rounds that fit are folded and no instruction starts.
  const short = frame(program, [0, 11, 0, false, 0, 0]);
  assert.equal(program.run(short, 5000), 'deadline');
  assert.equal(short.time, 5000);
  assert.equal(short.states[1], 6);
  assert.equal(short.states[5], 0);

  // Horizon beyond the wait: every remaining round folds, then the real body runs once.
  const long = frame(program, [0, 11, 0, false, 0, 0]);
  assert.equal(program.run(long, 60_000), 'fallback');
  assert.equal(long.states[1], 1);
  assert.equal(long.time, 10 * 1000 + 2);
  assert.equal(long.states[5], 1);

  // The same body without the declaration executes once and costs one round only.
  const plain = compileDirectJit([instruction], binding);
  assert(plain);
  const unfolded = frame(plain, [0, 11, 0, false, 0, 0]);
  assert.equal(plain.run(unfolded, 60_000), 'fallback');
  assert.equal(unfolded.time, 2);
});

test('a paced busy-wait head folds into the service accumulator and stops at its boundary', () => {
  const b = builder();
  b.write('marker', b.constant(1));
  b.delay(2);
  const instruction = b.instruction(0, 2);
  const paced = {
    ...binding,
    delayLoops: new Map([
      [
        0,
        {
          counter: binding.states.get('x'),
          cycles: 1000,
          // `offset` accumulates the folded time, `y` is the service period (0 here, so the
          // very first round reaches the boundary) and `flag` says pacing is active.
          pending: {
            state: binding.states.get('offset'),
            period: binding.states.get('y'),
            active: binding.states.get('flag'),
          },
        },
      ],
    ]),
  };
  const program = compileDirectJit([instruction], paced);
  assert(program);
  const source = generated(program);
  // A zero remaining budget fits no complete round; the real tail activates the service.
  assert.match(source, /if \(S\[3\]\) \{/);
  assert.match(
    source,
    /const remaining = Math\.max\(0, S\[2\] - S\[4\]\);\nrounds = Math\.min\(rounds, remaining > 0 \? Math\.floor\(\(remaining - 1\) \/ 1000\) : 0\);/,
  );
  assert.match(source, /S\[4\] \+= rounds \* 1000;/);

  // Active with no remaining budget: nothing folds, the real body runs exactly once.
  const crossing = frame(program, [0, 11, 0, true, 0, 0]);
  assert.equal(program.run(crossing, 60_000), 'fallback');
  assert.equal(crossing.states[1], 11);
  assert.equal(crossing.states[4], 0);
  assert.equal(crossing.time, 2);
  assert.equal(crossing.states[5], 1);

  // A positive budget folds only rounds that end strictly before the service boundary.
  const pacedBudget = frame(program, [0, 11, 5000, true, 0, 0]);
  assert.equal(program.run(pacedBudget, 60_000), 'fallback');
  assert.equal(pacedBudget.states[1], 7);
  assert.equal(pacedBudget.states[4], 4000);
  assert.equal(pacedBudget.time, 4002);
  assert.equal(pacedBudget.states[5], 1);

  // Unpaced: no boundary clamp, so every allowed round folds; the accumulator still tracks
  // elapsed time (the device resets it when a paced peripheral activates).
  const idle = frame(program, [0, 11, 0, false, 0, 0]);
  assert.equal(program.run(idle, 60_000), 'fallback');
  assert.equal(idle.states[1], 1);
  assert.equal(idle.states[4], 10 * 1000);
  assert.equal(idle.time, 10 * 1000 + 2);
  assert.equal(idle.states[5], 1);
});

test('a folded elapse duration becomes a literal due time', () => {
  const b = builder();
  const summed = b.binary('add', b.constant(2), b.constant(3));
  b.operations.push({ kind: 'elapse', duration: summed });
  b.write('x', b.read('y'));
  const instruction = b.instruction(0, 99);
  const program = compileDirectJit([instruction], binding);
  const source = generated(program);
  // The analyzer evaluated the sum, so the runtime needs neither a slot nor a duration check.
  assert.match(source, /F\.due = F\.time \+ 5;/);
  assert.doesNotMatch(source, /H\.checkDuration/);
  const f = frame(program, [0, 0, 4, false, 0, 0]);
  const reference = generic([instruction], f.states, f.memories);
  assert.equal(program.run(f, 2), 'deadline');
  assert.equal(program.run(f, 1_000), reference.run(1_000));
  assert.deepEqual(f.states, reference.states);
  assert.equal(f.time, 5);
  assert.equal(f.states[1], 4);

  // A folded zero duration is the immediate path: no due time, no continuation slot.
  const immediate = builder();
  const zero = immediate.binary('subtract', immediate.constant(2), immediate.constant(2));
  immediate.operations.push({ kind: 'elapse', duration: zero });
  immediate.write('x', immediate.read('y'));
  const zeroProgram = compileDirectJit([immediate.instruction(0, 99)], binding);
  assert.doesNotMatch(generated(zeroProgram), /F\.due = F\.time \+/);
  const z = frame(zeroProgram, [0, 0, 9, false, 0, 0]);
  const zeroReference = generic([immediate.instruction(0, 99)], z.states, z.memories);
  assert.equal(zeroProgram.run(z, 30), zeroReference.run(30));
  assert.equal(z.time, zeroReference.time);
  assert.deepEqual(z.states, zeroReference.states);
  assert.equal(z.resume, 0);
  assert.equal(z.states[1], 9);
});

test('a computed elapse duration advances by the runtime value', () => {
  const b = builder();
  const amount = b.read('x');
  b.operations.push({ kind: 'elapse', duration: amount });
  const instruction = b.instruction(0, 99);
  const program = compileDirectJit([instruction], binding);
  assert(program);

  const whole = frame(program, [0, 30, 0, false, 0, 0]);
  assert.equal(program.run(whole, 1_000), 'fallback');
  assert.equal(whole.time, 30);

  const split = frame(program, [0, 30, 0, false, 0, 0]);
  assert.equal(program.run(split, 10), 'deadline');
  assert.equal(split.time, 10);
  assert.equal(split.resume, 1);

  const zero = frame(program, [0, 0, 0, false, 0, 0]);
  assert.equal(program.run(zero, 1_000), 'fallback');
  assert.equal(zero.time, 0);

  for (const value of [1.5, NaN, Infinity, '30']) {
    const bad = frame(program, [0, value, 0, false, 0, 0]);
    assert.throws(() => program.run(bad, 1_000), /finite integer/);
  }
  for (const value of [-1, 7_200_000_000_000_001]) {
    const bad = frame(program, [0, value, 0, false, 0, 0]);
    assert.throws(() => program.run(bad, 1_000), /picoseconds/);
  }
});

test('a dynamic duration stays live across later prefix values', () => {
  // The duration is read before the body and only used by the emitter's `elapsed()` line,
  // which is not part of the prefix/suffix arrays. Register compaction must keep its slot
  // live through the prefix; otherwise a later prefix value reuses it and silently replaces
  // the duration (the TIM IRQ54 BX LR case replayed after a zero-duration fallback).
  const b = builder();
  const duration = b.read('offset');
  b.write('marker', b.binary('add', b.read('marker'), b.constant(1)));
  const zero = b.read('x');
  b.write('y', zero);
  b.write('pc', b.constant(0x200));
  b.operations.push({ kind: 'elapse', duration });
  b.write('marker', b.binary('add', b.read('marker'), b.constant(1)));
  const instructions = [b.instruction(0x100, 0x200)];
  const modes = [
    ['monolithic', {}],
    ['split', { split: true, shardSlotLimit: 0, shardSize: 1 }],
    ['resident', { split: true, shardSlotLimit: 0, shardSize: 1 }, compileDirectJit.createCache()],
  ];
  for (const [mode, options, cache] of modes) {
    const program = compileDirectJit(instructions, { ...binding, ...options }, cache);
    assert(program, mode);
    const f = frame(program, [0x100, 0, 0, true, 10, 0]);
    assert.equal(program.run(f, 4), 'deadline', mode);
    assert.equal(f.time, 4, mode);
    assert.equal(f.due, 10, mode);
    assert.equal(f.states[0], 0x200, mode);
    assert.equal(f.states[5], 1, mode);
    assert(f.resume > 0, mode);
    f.stateDirty.fill(0);
    f.memoryDirty.fill(0);
    // External state changes during the suspension: the saved due time and the already
    // completed PC write must win over the new duration/PC inputs.
    f.states[1] = 7;
    f.states[2] = 99;
    f.states[4] = 20;
    assert.equal(program.run(f, 10), 'deadline', mode);
    assert.equal(f.states[5], 1, mode);
    assert.equal(program.run(f, 11), 'fallback', mode);
    assert.equal(f.time, 10, mode);
    assert.equal(f.states[5], 2, mode);
    assert.equal(f.states[2], 99, mode);
    assert.equal(f.states[0], 0x200, mode);
    assert.equal(f.resume, 0, mode);
  }
});

test('dynamic elapse resumes a completed PC once with captured prefix values', () => {
  const b = builder();
  const duration = b.read('offset');
  b.write('marker', b.binary('add', b.read('marker'), b.constant(1)));
  const loaded = b.value({ kind: 'load8', memory: ram, offset: b.read('x') });
  b.write('pc', b.constant(0x200));
  b.write('y', b.read('x'));
  b.operations.push({ kind: 'elapse', duration });
  b.write('y', loaded);
  b.write('marker', b.binary('add', b.read('marker'), b.constant(1)));
  const instructions = [b.instruction(0x100, 0x200)];

  for (const [label, cache] of [
    ['split', undefined],
    ['resident', compileDirectJit.createCache()],
  ]) {
    for (const durationValue of [10, 0]) {
      const options = {
        ...binding,
        split: true,
        shardSlotLimit: 0,
        shardSize: 1,
      };
      const program = compileDirectJit(instructions, options, cache);
      assert(program, `${label} ${durationValue}`);
      const initial = [0x100, 0, 0, true, durationValue, 0];
      const f = frame(program, initial, [7, 8, 9]);
      const reference = generic(instructions, initial, [Uint8Array.from([7, 8, 9])]);
      const compare = (deadline) => {
        assert.equal(program.run(f, deadline), reference.run(deadline), label);
        assert.deepEqual(f.states, reference.states, label);
        assert.deepEqual(f.memories[0], reference.memories[0], label);
        assert.equal(f.time, reference.time, label);
      };

      compare(4);
      if (durationValue === 0) {
        // A runtime zero takes the immediate path: prefix and suffix both execute once in
        // the same batch, exactly like the generic `elapse` emitter.
        assert.equal(f.time, 0, label);
        assert.equal(f.states[5], 2, label);
        assert.equal(f.states[2], 7, label);
        assert.equal(f.resume, 0, label);
        compare(8);
        continue;
      }
      assert.equal(f.time, 4, label);
      assert.equal(f.states[5], 1, label);
      assert.equal(f.states[2], 0, label);
      assert.equal(f.due, 10, label);
      assert(f.resume > 0, label);

      if (cache !== undefined) {
        // Replacing the instruction while its old frame is suspended must not rebind the
        // existing continuation or replay its completed prefix.
        const replacement = builder();
        replacement.write('marker', replacement.constant(1000));
        replacement.delay(1);
        assert(compileDirectJit([replacement.instruction(0x100, 0x900)], options, cache), label);
      }
      for (const side of [f, reference]) {
        side.memories[0][0] = 200;
        side.states[1] = 9;
        side.states[4] = 20;
      }
      compare(10);
      assert.equal(f.states[5], 1, label);
      compare(11);
      assert.equal(f.time, 10, label);
      assert.equal(f.states[5], 2, label);
      assert.equal(f.states[2], 7, label);
      assert.equal(f.states[0], 0x200, label);
      assert.equal(f.states[1], 9, label);
      assert.equal(f.resume, 0, label);
    }
  }
});

test('refEqual compares names at compile time and declines parameter references', () => {
  const b = builder();
  b.write(
    'x',
    b.value(
      {
        kind: 'refEqual',
        left: { kind: 'pin', name: 'p1' },
        right: { kind: 'pin', name: 'p1' },
      },
      'bool',
    ),
  );
  b.write(
    'flag',
    b.value(
      {
        kind: 'refEqual',
        left: { kind: 'pin', name: 'p1' },
        right: { kind: 'memory', name: 'ram' },
      },
      'bool',
    ),
  );
  b.delay(1);
  const instructions = [b.instruction(0, 99)];
  const program = compileDirectJit(instructions, hostBinding);
  assert(program);
  const source = generated(program);
  assert.match(source, /= true;\nS\[1\] = /);
  assert.match(source, /= false;\nS\[3\] = /);
  assert.doesNotMatch(source, /p1|ram/);
  const f = frame(program);
  f.host = { ...hostRecorder(() => f.time), read: () => 1 };
  const reference = generic(instructions, f.states, f.memories);
  assert.equal(program.run(f, 5), reference.run(5));
  assert.deepEqual(f.states, reference.states);
  assert.equal(f.states[1], true);
  assert.equal(f.states[3], false);
  const parameter = builder();
  parameter.value(
    {
      kind: 'refEqual',
      left: { kind: 'parameter', resource: 'pin', index: 0 },
      right: { kind: 'pin', name: 'p1' },
    },
    'bool',
  );
  parameter.delay(1);
  assert.equal(compileDirectJit([parameter.instruction(0, 99)], hostBinding), undefined);
});

test('random calls the host in program order', () => {
  const b = builder();
  b.write('x', b.value({ kind: 'random' }));
  b.write('y', b.value({ kind: 'random' }));
  b.delay(1);
  const instructions = [b.instruction(0, 99)];
  const program = compileDirectJit(instructions, hostBinding);
  assert(program);
  const f = frame(program);
  const log = hostRecorder(() => f.time);
  f.host = log;
  const reference = generic(instructions, f.states, f.memories, (machine) =>
    hostRecorder(() => machine.time),
  );
  assert.equal(program.run(f, 5), reference.run(5));
  assert.deepEqual(f.states, reference.states);
  assert.equal(f.states[1], 0.25);
  assert.equal(f.states[2], 0.5);
  assert.deepEqual(log.entries, [
    ['random', 0.25, 0],
    ['random', 0.5, 0],
  ]);
  assert.deepEqual(log.entries, reference.log);
});

test('assert defers messages until the condition fails', () => {
  const passing = builder();
  passing.operations.push({
    kind: 'assert',
    condition: passing.read('flag', 'bool'),
    message: messageRegion(passing, 'boom'),
  });
  passing.write('marker', passing.constant(1));
  passing.delay(1);
  const trueCase = [passing.instruction(0, 99)];
  const program = compileDirectJit(trueCase, hostBinding);
  assert(program);
  const source = generated(program);
  assert.match(
    source,
    /if \(!\(typeof v\d+ === "boolean" \? v\d+ : H\.checkBoolean\(v\d+\)\)\) F\.host\.assert\(false, "boom"\);/,
  );
  assert.doesNotMatch(source, /F\.host\.assert\(false, C\[/);
  const f = frame(program);
  const log = hostRecorder(() => f.time);
  f.host = log;
  assert.equal(program.run(f, 5), 'fallback');
  assert.deepEqual(log.entries, []);
  assert.equal(f.states[5], 1);

  const failing = builder();
  failing.operations.push({
    kind: 'assert',
    condition: failing.read('flag', 'bool'),
    message: messageRegion(failing, 'boom'),
  });
  failing.delay(1);
  const falseCase = [failing.instruction(0, 99)];
  const failingProgram = compileDirectJit(falseCase, hostBinding);
  const g = frame(failingProgram, [0, 1, 0, false, 0, 0]);
  const failingLog = hostRecorder(() => g.time);
  g.host = failingLog;
  const reference = generic(falseCase, g.states, g.memories, (machine) =>
    hostRecorder(() => machine.time),
  );
  assert.throws(() => failingProgram.run(g, 5), { message: 'boom' });
  assert.throws(() => reference.run(5), { message: 'boom' });
  assert.deepEqual(failingLog.entries, [['assert', false, 'boom', 0]]);
  assert.deepEqual(failingLog.entries, reference.log);

  const bare = builder();
  bare.operations.push({ kind: 'assert', condition: bare.read('flag', 'bool') });
  bare.delay(1);
  const bareProgram = compileDirectJit([bare.instruction(0, 99)], hostBinding);
  const h = frame(bareProgram, [0, 1, 0, false, 0, 0]);
  h.host = hostRecorder(() => h.time);
  assert.throws(() => bareProgram.run(h, 5), { message: 'Assertion failed' });

  const complex = builder();
  const message = [];
  complex.value({ kind: 'constant', constant: { kind: 'string', value: 'a' } }, 'string', message);
  const extra = complex.value(
    { kind: 'constant', constant: { kind: 'string', value: 'b' } },
    'string',
    message,
  );
  message.push({ kind: 'yield', value: extra });
  complex.operations.push({
    kind: 'assert',
    condition: complex.read('flag', 'bool'),
    message: { type: { kind: 'string' }, body: { operations: message } },
  });
  complex.delay(1);
  assert.equal(compileDirectJit([complex.instruction(0, 99)], hostBinding), undefined);
});

test('compaction rewrites only standalone vN tokens', () => {
  const b = builder();
  // v0 exists, so a careless rewriter would also touch the same-looking text below.
  b.read('x');
  b.operations.push({
    kind: 'assert',
    condition: b.read('flag', 'bool'),
    message: messageRegion(b, 'av0 v0x v0_x v0 v1 "v2"'),
  });
  b.delay(1);
  const instructions = [b.instruction(0, 99)];
  const program = compileDirectJit(instructions, hostBinding);
  assert(program);
  assert(generated(program).includes(JSON.stringify('av0 v0x v0_x v0 v1 "v2"')));
  const f = frame(program, [0, 0, 0, false, 0, 0]);
  const log = hostRecorder(() => f.time);
  f.host = log;
  assert.throws(() => program.run(f, 5), { message: 'av0 v0x v0_x v0 v1 "v2"' });
  assert.deepEqual(log.entries, [['assert', false, 'av0 v0x v0_x v0 v1 "v2"', 0]]);
});

test('scalar helpers and non-number constants match compileBody under a host', () => {
  const b = builder();
  const text = b.value({ kind: 'constant', constant: { kind: 'string', value: 'abcd' } }, 'string');
  b.write('x', b.value({ kind: 'length', value: text }));
  const wrapped = b.value({ kind: 'optional', value: text }, 'optional');
  b.write('y', b.value({ kind: 'nonNull', value: wrapped }, 'string'));
  b.write(
    'marker',
    b.value({ kind: 'constant', constant: { kind: 'enum', name: 'Mode', member: 'Busy' } }, 'enum'),
  );
  const sample = b.value({ kind: 'readSample', pin: { kind: 'pin', name: 'p1' } }, 'sample');
  const empty = b.value({ kind: 'field', value: sample, field: 'empty' }, 'optional');
  b.write('flag', b.value({ kind: 'isNone', value: empty }, 'bool'));
  b.delay(1);
  const instructions = [b.instruction(0, 99)];
  const program = compileDirectJit(instructions, hostBinding);
  assert(program);
  const source = generated(program);
  assert.match(source, /H\.nonNull\(/);
  assert.match(source, /"abcd"/);
  assert.match(source, /"Busy"/);
  const f = frame(program);
  f.host = { ...hostRecorder(() => f.time), read: () => 1 };
  const reference = generic(instructions, f.states, f.memories, (machine) =>
    hostRecorder(() => machine.time),
  );
  assert.equal(program.run(f, 5), reference.run(5));
  assert.deepEqual(f.states, reference.states);
  assert.equal(f.states[1], 4);
  assert.equal(f.states[2], 'abcd');
  assert.equal(f.states[5], 'Busy');
  assert.equal(f.states[3], true);

  const strict = builder();
  const strictSample = strict.value(
    { kind: 'readSample', pin: { kind: 'pin', name: 'p1' } },
    'sample',
  );
  const strictEmpty = strict.value(
    { kind: 'field', value: strictSample, field: 'empty' },
    'optional',
  );
  strict.operations.push({
    kind: 'write',
    name: 'x',
    value: strict.value({ kind: 'nonNull', value: strictEmpty }, 'number'),
  });
  strict.delay(1);
  const strictInstructions = [strict.instruction(0, 99)];
  const strictProgram = compileDirectJit(strictInstructions, hostBinding);
  assert(strictProgram);
  const s = frame(strictProgram);
  s.host = hostRecorder(() => s.time);
  const strictReference = generic(strictInstructions, s.states, s.memories, (machine) =>
    hostRecorder(() => machine.time),
  );
  assert.throws(() => strictProgram.run(s, 5), { message: 'Expected a non-null value' });
  assert.throws(() => strictReference.run(5), { message: 'Expected a non-null value' });
});

test('host operations are skipped unless the binding opts into a frame host', () => {
  const hostedCases = {
    send: (b) => b.operations.push({ kind: 'send', channel: 'c', value: b.constant(1) }),
    notify: (b) => b.operations.push({ kind: 'notify', notification: 'n' }),
    readSample: (b) => b.value({ kind: 'readSample', pin: { kind: 'pin', name: 'p1' } }, 'sample'),
    writeIntent: (b) =>
      b.operations.push({
        kind: 'writeIntent',
        pin: { kind: 'pin', name: 'p1' },
        value: b.constant(1),
      }),
    resistor: (b) =>
      b.value(
        { kind: 'resistor', to: { kind: 'pin', name: 'p1' }, resistance: b.constant(1) },
        'intent',
      ),
    field: (b) =>
      b.value(
        {
          kind: 'field',
          value: b.value({ kind: 'readSample', pin: { kind: 'pin', name: 'p1' } }, 'sample'),
          field: 'level',
        },
        'string',
      ),
    random: (b) => b.value({ kind: 'random' }),
    assert: (b) => b.operations.push({ kind: 'assert', condition: b.read('flag', 'bool') }),
  };
  for (const [name, build] of Object.entries(hostedCases)) {
    const b = builder();
    build(b);
    b.delay(1);
    assert.equal(compileDirectJit([b.instruction(0, 1)], binding), undefined, name);
    assert(
      compileDirectJit([b.instruction(0, 1)], { ...binding, host: false }) === undefined,
      name,
    );
    assert(compileDirectJit([b.instruction(0, 1)], hostBinding), name);
  }
  const pureCases = {
    combineIntents: (b) => b.value({ kind: 'combineIntents', values: [b.constant(1)] }, 'intent'),
    refEqual: (b) =>
      b.value(
        { kind: 'refEqual', left: { kind: 'pin', name: 'p1' }, right: { kind: 'pin', name: 'p1' } },
        'bool',
      ),
    length: (b) => b.value({ kind: 'length', value: b.read('x') }),
    optional: (b) => b.value({ kind: 'optional', value: b.read('x') }, 'optional'),
    isNone: (b) => b.value({ kind: 'isNone', value: b.read('x') }, 'bool'),
    nonNull: (b) => b.value({ kind: 'nonNull', value: b.read('x') }),
    now: (b) => b.value({ kind: 'now' }),
  };
  for (const [name, build] of Object.entries(pureCases)) {
    const b = builder();
    build(b);
    b.delay(1);
    assert(compileDirectJit([b.instruction(0, 1)], binding), name);
  }
  // JSON-encoded string and enum-member literals need no host: they stay pure source text.
  for (const constant of [
    { kind: 'string', value: 's' },
    { kind: 'enum', name: 'Mode', member: 'Busy' },
  ]) {
    const b = builder();
    b.value({ kind: 'constant', constant }, constant.kind);
    b.delay(1);
    assert(compileDirectJit([b.instruction(0, 1)], binding), constant.kind);
  }
  const plain = builder();
  plain.delay(1);
  const hosted = builder();
  hosted.operations.push({ kind: 'send', channel: 'c', value: hosted.constant(1) });
  hosted.delay(1);
  const program = compileDirectJit([plain.instruction(0, 2), hosted.instruction(2, 3)], binding);
  assert(program);
  const f = frame(program);
  f.host = { ...hostRecorder(() => f.time), read: () => 1 };
  assert.equal(program.run(f, 10), 'fallback');
  assert.equal(f.states[0], 2);
  assert.equal(f.time, 1);
  assert.deepEqual(f.host.entries, []);
});

test('split code generation matches monolithic on the cached-PC scalar loop', () => {
  const instructions = scalarLoop();
  const pair = duet(instructions);
  const reference = generic(instructions, [0, 1, 0, true, 0, 0], [Uint8Array.from([7, 8, 9])]);
  for (const deadline of [0, 1, 2, 3, 5, 8, 13, 21, 39]) {
    assert.equal(pair.run(deadline), reference.run(deadline));
    assert.deepEqual(pair.left.frame.states, reference.states);
    assert.deepEqual(pair.left.frame.memories, reference.memories);
    assert.equal(pair.left.frame.time, reference.time);
  }
});

test('split code generation matches monolithic for select, wide memory, and/or, match and host operations', () => {
  const b = builder();
  b.write('x', b.binary('add', b.read('x'), b.constant(1)));
  const offset = b.binary('bitAnd', b.read('x'), b.constant(3));
  const loaded = b.value({ kind: 'load16le', memory: ram, offset });
  b.operations.push({ kind: 'store16be', memory: ram, offset, value: b.constant(0x12) });
  const condition = b.binary('lessThan', loaded, b.constant(1000), 'bool');
  const yes = [];
  const yesValue = b.value(
    { kind: 'binary', operator: 'add', left: loaded, right: b.constant(1) },
    'number',
    yes,
  );
  yes.push({ kind: 'yield', value: yesValue });
  const no = [];
  const noValue = b.value(
    { kind: 'binary', operator: 'subtract', left: loaded, right: b.constant(1) },
    'number',
    no,
  );
  no.push({ kind: 'yield', value: noValue });
  b.write(
    'y',
    b.value({
      kind: 'select',
      condition,
      yes: { type: { kind: 'number' }, body: { operations: yes } },
      no: { type: { kind: 'number' }, body: { operations: no } },
    }),
  );
  const rightOperations = [
    { kind: 'write', name: 'marker', value: b.constant(9) },
    { kind: 'yield', value: b.read('flag', 'bool') },
  ];
  const combined = b.value(
    {
      kind: 'and',
      left: b.read('flag', 'bool'),
      right: { type: { kind: 'bool' }, body: { operations: rightOperations } },
    },
    'bool',
  );
  b.operations.push({
    kind: 'if',
    condition: combined,
    yes: { operations: [{ kind: 'write', name: 'x', value: b.constant(1) }] },
  });
  b.operations.push({
    kind: 'match',
    value: b.read('y'),
    arms: [
      {
        pattern: { kind: 'number', value: 0 },
        body: { operations: [{ kind: 'write', name: 'marker', value: b.constant(5) }] },
      },
    ],
    otherwise: { operations: [{ kind: 'write', name: 'marker', value: b.constant(6) }] },
  });
  b.operations.push({ kind: 'send', channel: 'bus', value: b.read('x') });
  b.operations.push({ kind: 'notify', notification: 'tick' });
  const sample = b.value({ kind: 'readSample', pin: { kind: 'pin', name: 'p1' } }, 'sample');
  b.write('offset', b.value({ kind: 'field', value: sample, field: 'counts' }));
  const intent = b.value(
    {
      kind: 'combineIntents',
      values: [
        b.value(
          { kind: 'resistor', to: { kind: 'pin', name: 'p2' }, resistance: b.constant(220) },
          'intent',
        ),
      ],
    },
    'intent',
  );
  b.operations.push({ kind: 'writeIntent', pin: { kind: 'pin', name: 'p2' }, value: intent });
  b.operations.push({
    kind: 'assert',
    condition: b.read('flag', 'bool'),
    message: messageRegion(b, 'boom'),
  });
  b.write('marker', b.value({ kind: 'random' }));
  b.delay(3);
  b.write('x', b.value({ kind: 'now' }));
  const instructions = [b.instruction(0, 0)];
  const source = captureFactory(() =>
    compileDirectJit(instructions, {
      ...hostBinding,
      split: true,
      shardSlotLimit: 0,
      shardSize: 4,
    }),
  );
  assert.match(source, /function stepShard0\(F, deadline, pc\) \{/);
  assert.match(source, /function resumeShard0\(F, resume\) \{/);
  assert.doesNotMatch(source, /p1|p2|bus|tick/);
  const pair = duet(instructions, {
    binding: hostBinding,
    host: true,
    states: [0, 1, 0, true, 0, 0],
    memory: [1, 2, 3, 4, 5, 6, 7, 8],
  });
  for (const deadline of [0, 1, 2, 3, 4, 5, 8, 20]) pair.run(deadline);
  assert.equal(pair.left.frame.time, 20);
});

test('split resume path honours exact deadline boundaries', () => {
  const b = builder();
  b.write('marker', b.constant(17));
  const loaded = b.value({ kind: 'load8', memory: ram, offset: b.read('offset') });
  b.delay(10);
  b.write('x', loaded);
  const pair = duet([b.instruction(0, 99)], { states: [0, 1, 0, true, 0, 0], memory: [7, 8, 9] });
  assert.equal(pair.run(0), 'deadline');
  assert.equal(pair.left.frame.states[0], 0);
  assert.equal(pair.run(4), 'deadline');
  assert.equal(pair.left.frame.states[0], 99);
  assert.equal(pair.left.frame.due, 10);
  assert.deepEqual(pair.left.frame.stateDirty, [(1 << 0) | (1 << 5)]);
  pair.left.frame.stateDirty.fill(0);
  pair.right.frame.stateDirty.fill(0);
  pair.left.frame.memories[0][0] = 200;
  pair.right.frame.memories[0][0] = 200;
  pair.left.frame.states[4] = 2;
  pair.right.frame.states[4] = 2;
  assert.equal(pair.run(10), 'deadline');
  assert.equal(pair.left.frame.states[1], 1);
  assert(pair.left.frame.resume > 0);
  assert.equal(pair.run(11), 'fallback');
  assert.equal(pair.left.frame.states[1], 7);
  assert.equal(pair.left.frame.resume, 0);
  assert.equal(pair.left.frame.time, 10);
  assert.deepEqual(pair.left.frame.stateDirty, [1 << 1]);
});

test('split emission preserves stop, invalidation and unknown-PC fallback', () => {
  const stopping = builder();
  stopping.delay(5);
  stopping.write('marker', stopping.constant(9));
  stopping.operations.push({ kind: 'stop' });
  const stopPair = duet([stopping.instruction(0, 0)], { states: [0, 1, 0, true, 0, 0] });
  assert.equal(stopPair.run(5), 'deadline');
  assert.equal(stopPair.left.frame.states[5], 0);
  assert.equal(stopPair.run(6), 'stopped');
  assert.equal(stopPair.left.frame.states[5], 9);
  assert.equal(stopPair.left.frame.time, 5);

  const loopPair = duet(scalarLoop());
  assert.equal(loopPair.run(1), 'deadline');
  loopPair.left.frame.stopAfterInstruction = true;
  loopPair.right.frame.stopAfterInstruction = true;
  assert.equal(loopPair.run(2), 'deadline');
  assert(loopPair.left.frame.resume > 0);
  assert.equal(loopPair.run(100), 'invalidated');
  assert.equal(loopPair.run(101), 'invalidated');

  const unknown = duet(scalarLoop(), { states: [1234, 1, 0, true, 0, 0] });
  assert.equal(unknown.run(10), 'fallback');
  assert.equal(unknown.left.frame.states[0], 1234);
  unknown.left.frame.states[0] = NaN;
  unknown.right.frame.states[0] = NaN;
  assert(unknown.run(10) instanceof TypeError);
});

test('split mode emits a shard dispatcher instead of per-instruction cases', () => {
  const instructions = scalarLoop();
  const monolithic = captureFactory(() => compileDirectJit(instructions, binding));
  const split = captureFactory(() =>
    compileDirectJit(instructions, { ...binding, split: true, shardSlotLimit: 0, shardSize: 4 }),
  );
  assert.match(monolithic, /return \(function run\(F, deadline\) \{/);
  assert.doesNotMatch(monolithic, /function stepShard/);
  assert.match(split, /function stepShard0\(F, deadline, pc\) \{/);
  assert.match(split, /function resumeShard0\(F, resume\) \{/);
  assert.match(split, /if \(status !== "next"\) return status;/);
  assert.match(split, /if \(pc <= \d+\) status = stepShard0\(F, deadline, pc\);/);
  assert.match(split, /else return "fallback";/);
  assert.match(
    split,
    /const pc = S\[0\]; if \(!\(typeof pc === "number" && pc < Infinity && pc > -Infinity\)\) H\.checkPc\(pc\);/,
  );
  assert.match(split, /return run;$/);
  // A shard keeps executing while the next PC stays inside its own range.
  assert.match(split, /while \(true\) \{\nswitch \(pc\) \{/);
  assert.match(
    split,
    /pc = S\[0\]; if \(!\(typeof pc === "number" && pc < Infinity && pc > -Infinity\)\) H\.checkPc\(pc\); if \(pc <= \d+(?: && pc > \d+)?\) continue; return "next";/,
  );
  const whole = compileDirectJit(instructions, binding);
  const halves = compileDirectJit(instructions, {
    ...binding,
    split: true,
    shardSlotLimit: 0,
    shardSize: 4,
  });
  assert.equal(halves.localCount, whole.localCount);
  assert.deepEqual(halves.readStates, whole.readStates);
  assert.deepEqual(halves.writeStates, whole.writeStates);
  assert.deepEqual(halves.readMemories, whole.readMemories);
  assert.deepEqual(halves.writeMemories, whole.writeMemories);
  assert(Object.isFrozen(halves));
  assert.match(generated(whole), /let v0/);
  assert.doesNotMatch(generated(halves), /let v\d/);
  assert.doesNotMatch(generated(halves), /case \d+:/);
  assert.equal(
    compileDirectJit(instructions, { ...binding, split: false }).run.toString(),
    whole.run.toString(),
  );
  assert.equal(compileDirectJit(instructions, binding).run.toString(), whole.run.toString());
});

test('shard size groups instructions into contiguous range dispatches', () => {
  const instructions = Array.from({ length: 9 }, (_, index) => {
    const b = builder();
    b.write('x', b.binary('add', b.read('x'), b.constant(1)));
    b.delay(1 + (index % 2));
    return b.instruction(index * 2, index === 8 ? 0 : (index + 1) * 2);
  });
  const source = captureFactory(() =>
    compileDirectJit(instructions, { ...binding, split: true, shardSlotLimit: 0, shardSize: 4 }),
  );
  for (const shard of [0, 1, 2]) {
    assert.match(source, new RegExp(`function stepShard${shard}\\(F, deadline, pc\\) \\{`));
    assert.match(source, new RegExp(`function resumeShard${shard}\\(F, resume\\) \\{`));
  }
  assert.doesNotMatch(source, /function stepShard3\(/);
  const dispatcher = compileDirectJit(instructions, {
    ...binding,
    split: true,
    shardSlotLimit: 0,
    shardSize: 4,
  });
  const run = generated(dispatcher);
  assert.equal(run.match(/stepShard\d+\(F, deadline, pc\)/g).length, 3);
  assert.equal(run.match(/resumeShard\d+\(F, resume\)/g).length, 3);
  assert.doesNotMatch(run, /case \d+:/);
  assert.match(run, /if \(pc <= 6\) status = stepShard0\(F, deadline, pc\);/);
  assert.match(run, /else if \(pc <= 14\) status = stepShard1\(F, deadline, pc\);/);
  assert.match(run, /else if \(pc <= 16\) status = stepShard2\(F, deadline, pc\);/);
  assert.match(run, /if \(resume <= 4\) status = resumeShard0\(F, resume\);/);
  assert.match(run, /else if \(resume <= 9\) status = resumeShard2\(F, resume\);/);
  const pair = duet(instructions, { shardSize: 4 });
  for (const deadline of [0, 1, 2, 3, 4, 6, 9, 15, 30]) pair.run(deadline);
  assert.equal(pair.left.frame.states[1], pair.right.frame.states[1]);
  assert(pair.left.frame.states[1] > 0);
});

test('large shard sets use a balanced interval tree without changing fallback boundaries', () => {
  const instructions = Array.from({ length: 20 }, (_, index) => {
    const b = builder();
    b.write('x', b.binary('add', b.read('x'), b.constant(1)));
    b.delay(1);
    return b.instruction(index * 2, ((index + 1) * 2) % 40);
  });
  const options = { ...binding, split: true, shardSlotLimit: 0, shardSize: 1 };
  const program = compileDirectJit(instructions, options);
  assert(program);
  assert.equal(program.shards, 20);
  const source = generated(program);
  assert.equal(source.match(/stepShard\d+\(F, deadline, pc\)/g).length, 20);
  assert.equal(source.match(/resumeShard\d+\(F, resume\)/g).length, 20);
  assert.match(source, /if \(pc <= \d+\) \{\nif \(pc <= \d+\) \{/);
  assert.match(source, /return "fallback";/);

  // A PC in a gap still reaches the next shard, whose switch default returns fallback rather
  // than accidentally executing a neighboring block.
  const gap = frame(program, [1, 0, 0, true, 0, 0]);
  assert.equal(program.run(gap, 10), 'fallback');
  const beyond = frame(program, [9999, 0, 0, true, 0, 0]);
  assert.equal(program.run(beyond, 10), 'fallback');

  // Unknown resume IDs stay an error, and every valid PC routes before its deadline check.
  const invalidResume = frame(program);
  invalidResume.resume = 9999;
  assert.throws(() => program.run(invalidResume, 10), /Unknown direct JIT continuation/);
  for (let pc = 0; pc < 40; pc += 2) {
    const valid = frame(program, [pc, 0, 0, true, 0, 0]);
    assert.equal(program.run(valid, 1), 'deadline');
  }
});

test('resident shards continue cross-shard transitions inside one program run', () => {
  const cache = compileDirectJit.createCache();
  const pair = duet(scalarLoop(), { cache, shardSize: 1 });
  const reference = generic(scalarLoop(), [0, 1, 0, true, 0, 0], [Uint8Array.from([7, 8, 9])]);
  for (const deadline of [0, 1, 2, 3, 5, 8, 13, 21, 39]) {
    assert.equal(pair.run(deadline), reference.run(deadline));
    assert.deepEqual(pair.left.frame.states, reference.states);
    assert.deepEqual(pair.left.frame.memories, reference.memories);
    assert.equal(pair.left.frame.time, reference.time);
  }
  assert(pair.left.frame.states[1] > 1);
  const gap = frame(pair.right.program, [1, 0, 0, true, 0, 0]);
  assert.equal(pair.right.program.run(gap, 10), 'fallback');
  const invalidResume = frame(pair.right.program);
  invalidResume.resume = 9999;
  assert.throws(() => pair.right.program.run(invalidResume, 10), /Unknown direct JIT continuation/);

  const loop = duet(scalarLoop(), { cache: compileDirectJit.createCache(), shardSize: 1 });
  assert.equal(loop.run(1), 'deadline');
  loop.left.frame.stopAfterInstruction = true;
  loop.right.frame.stopAfterInstruction = true;
  assert.equal(loop.run(2), 'deadline');
  assert.equal(loop.run(100), 'invalidated');
  assert.equal(loop.run(101), 'invalidated');
});

test('resident shard range fast paths fall through when newer shards overlap', () => {
  const cache = compileDirectJit.createCache();
  const options = { ...binding, split: true, shardSize: 2 };
  const block = (pc, nextPc) => {
    const b = builder();
    b.write('x', b.binary('add', b.read('x'), b.constant(1)));
    b.delay(1);
    return b.instruction(pc, nextPc);
  };
  const zero = block(0, 2);
  const two = block(2, 1);
  const one = block(1, 0);
  const initial = compileDirectJit([zero, two], options, cache);
  const expanded = compileDirectJit([zero, two, one], options, cache);
  assert(initial && expanded);
  const f = frame(expanded, [0, 0, 0, true, 0, 0]);
  assert.equal(expanded.run(f, 100), 'deadline');
  assert.equal(f.time, 100);
  assert.equal(f.states[1], 100);
  assert.equal(f.states[0], 2);
});

test('resident continuations keep the captured pre-elapse load', () => {
  const b = builder();
  b.write('marker', b.constant(17));
  const loaded = b.value({ kind: 'load8', memory: ram, offset: b.read('offset') });
  b.delay(10);
  b.write('x', loaded);
  const pair = duet([b.instruction(0, 99)], {
    cache: compileDirectJit.createCache(),
    shardSize: 1,
  });
  assert.equal(pair.run(4), 'deadline');
  for (const side of [pair.left, pair.right]) {
    side.frame.stateDirty.fill(0);
    side.frame.memories[0][0] = 200;
    side.frame.states[4] = 2;
  }
  assert.equal(pair.run(10), 'deadline');
  assert.equal(pair.right.frame.states[1], 1);
  assert(pair.right.frame.resume > 0);
  assert.equal(pair.run(11), 'fallback');
  assert.equal(pair.right.frame.states[1], 7);
  assert.equal(pair.right.frame.resume, 0);
});

test('hosted resident checkpoint keeps the pre-publication capture on rejection or admission', () => {
  const b = builder();
  b.write('marker', b.constant(17));
  const loaded = b.value({ kind: 'load8', memory: ram, offset: b.read('offset') });
  b.delay(10);
  b.write('x', loaded);
  const program = compileDirectJit(
    [b.instruction(0, 99)],
    { ...binding, host: true, split: true },
    compileDirectJit.createCache(),
  );
  assert(program);

  // At an exact deadline the prefix still needs publication, but the generated
  // checkpoint must not ask to continue inline or consume the captured suffix.
  const exact = frame(program);
  exact.publishPending = true;
  exact.publishCheckpoint = () => assert.fail('cannot admit a suffix at deadline equality');
  assert.equal(program.run(exact, 10), 'invalidated');
  assert.equal(exact.time, 0);
  assert.equal(exact.due, 10);
  assert.equal(exact.states[1], 1);
  assert.notEqual(exact.resume, 0);
  assert(exact.locals.includes(7), 'suspend with the captured load');

  for (const admitted of [false, true]) {
    const f = frame(program);
    const events = [];
    f.locals.fill('unsaved');
    f.publishPending = true;
    f.publishCheckpoint = () => {
      assert.equal(f.time, 0, 'publish the prefix before advancing time');
      assert.equal(f.due, 10);
      assert.notEqual(f.resume, 0);
      assert.equal(f.states[5], 17);
      assert.equal(f.states[1], 1, 'the suffix has not executed');
      assert(
        f.locals.every((slot) => slot === 'unsaved'),
        'publish before saving the slots',
      );
      f.memories[0][0] = 200;
      f.publishPending = false;
      events.push('publish');
      return admitted;
    };
    f.finishCheckpoint = (deadline, emptySuffix) => {
      assert.equal(deadline, 11);
      assert.equal(emptySuffix, false);
      assert.equal(f.time, 10);
      assert.equal(f.resume, 0);
      assert.equal(f.states[1], 7, 'use the value captured before publication');
      events.push('finish');
      return false;
    };
    assert.equal(program.run(f, 11), 'invalidated');
    if (!admitted) {
      assert.deepEqual(events, ['publish']);
      assert.equal(f.time, 0, 'a rejected publication does not consume the delay');
      assert(f.locals.includes(7), 'save the pre-publication load for later resume');
      const resume = f.resume;
      assert.notEqual(resume, 0);
      assert.equal(program.run(f, 10), 'deadline');
      assert.equal(f.resume, resume, 'deadline equality leaves the suffix pending');
      assert.equal(f.states[1], 1);
      assert.equal(program.run(f, 11), 'fallback');
    } else {
      assert(
        f.locals.every((slot) => slot === 'unsaved'),
        'inline resume needs no saved slots',
      );
    }
    assert.deepEqual(events, admitted ? ['publish', 'finish'] : ['publish']);
    assert.equal(f.states[1], 7);
    assert.equal(f.time, 10);
    assert.equal(f.resume, 0);
  }
});

test('resident factory reuse across artifact caches binds each shard to its own frame', () => {
  const pc = 0x12340;
  const hosted = { ...binding, host: true, split: true };
  const artifact = compileDirectJit.createArtifactCache();
  const compile = (channel, nextPc) => {
    const b = builder();
    const value = b.read('x');
    b.delay(5);
    b.operations.push({ kind: 'send', channel, value });
    let session;
    const sources = captureFactories(() => {
      session = compileDirectJit.createSession(hosted, compileDirectJit.createCache(), artifact);
      session.add([b.instruction(pc, nextPc)]);
    });
    assert(session);
    return {
      session,
      shards: sources.filter((source) => source.includes('function stepShard')),
      routers: sources.filter((source) => source.includes('function run')),
    };
  };
  const first = compile('first', pc + 2);
  const second = compile('first', pc + 2);
  const changed = compile('third', pc + 4);
  assert.equal(first.shards.length, 1);
  assert.equal(second.shards.length, 0, 'identical bodies share the cached shard source');
  assert.equal(changed.shards.length, 1, 'a different channel/next PC changes the source key');
  assert.notEqual(changed.shards[0], first.shards[0]);

  const a = frame(first.session, [pc, 17, 0, true, 0, 0]);
  const b = frame(second.session, [pc, 42, 0, true, 0, 0]);
  const c = frame(changed.session, [pc, 43, 0, true, 0, 0]);
  a.host = hostRecorder(() => a.time);
  b.host = hostRecorder(() => b.time);
  c.host = hostRecorder(() => c.time);
  assert.equal(first.routers.length, 1, 'build dispatcher on first session for pcIndex');
  assert.equal(second.routers.length, 0, 'reuse cached dispatcher for same pcIndex');
  assert.equal(changed.routers.length, 0, 'reuse cached dispatcher for same pcIndex');
  for (const [candidate, f] of [
    [first, a],
    [second, b],
    [changed, c],
  ]) {
    assert.ok(candidate.session.stats().dispatcherBytes > 0);
    assert.equal(candidate.session.run(f, 5), 'deadline');
    assert.notEqual(f.resume, 0);
    assert.deepEqual(f.host.entries, []);
    f.states[1] = -1;
  }
  assert.equal(second.session.run(b, 6), 'untranslated');
  assert.equal(first.session.run(a, 6), 'untranslated');
  assert.equal(changed.session.run(c, 6), 'untranslated');
  assert.deepEqual(b.host.entries, [['send', 'first', 42, 5]]);
  assert.deepEqual(a.host.entries, [['send', 'first', 17, 5]]);
  assert.deepEqual(c.host.entries, [['send', 'third', 43, 5]]);
});

test('resident factory cache evicts the least recently used source at its entry limit', () => {
  const artifact = compileDirectJit.createArtifactCache();
  const compile = (index) => {
    const pc = 0x240000 + 2 * index;
    const b = builder();
    b.write('marker', b.constant(7));
    b.delay(5);
    const sources = captureFactories(() => {
      const session = compileDirectJit.createSession(
        { ...binding, host: true, split: true },
        compileDirectJit.createCache(),
        artifact,
      );
      session.add([b.instruction(pc, pc + 2)]);
    });
    return sources.some((source) => source.includes('function stepShard'));
  };
  for (let i = 0; i < 512; i++) assert.equal(compile(i), true);
  assert.equal(compile(0), false, 'a hit refreshes the oldest source');
  assert.equal(compile(512), true, 'adding another source evicts index 1');
  assert.equal(compile(0), false, 'a recently used source survives');
  assert.equal(compile(1), true, 'an evicted source is compiled again');
});

test('resident shards rebuild only the open tail and keep closed functions reusable', () => {
  const cache = compileDirectJit.createCache();
  const hostedBinding = { ...binding, host: true, split: true, shardSize: 2 };
  const block = (pc, channel) => {
    const b = builder();
    b.operations.push({ kind: 'send', channel, value: b.constant(pc + 1) });
    b.delay(1);
    return b.instruction(pc, pc + 1);
  };
  const blocks = Array.from({ length: 5 }, (_, index) => block(index, `c${index}`));
  let initial;
  const firstSources = captureFactories(() => {
    initial = compileDirectJit(blocks.slice(0, 3), hostedBinding, cache);
  });
  assert(initial);
  assert.equal(initial.shards, 2);
  assert.equal(firstSources.filter((source) => /function stepShard/.test(source)).length, 2);
  assert.deepEqual(compileDirectJit.cacheStats(cache), {
    compiledBlocks: 3,
    reusedBlocks: 0,
    invalidatedBlocks: 0,
    compiledShards: 2,
    reusedShards: 0,
    entries: 3,
    clears: 0,
  });

  let expanded;
  const expandedSources = captureFactories(() => {
    expanded = compileDirectJit(blocks, hostedBinding, cache);
  });
  assert(expanded);
  assert.equal(expanded.shards, 3);
  // The closed two-block shard survives; the old open shard and the new tail are rebuilt.
  assert.equal(expandedSources.filter((source) => /function stepShard/.test(source)).length, 2);
  assert.deepEqual(compileDirectJit.cacheStats(cache), {
    compiledBlocks: 5,
    reusedBlocks: 3,
    invalidatedBlocks: 0,
    compiledShards: 4,
    reusedShards: 1,
    entries: 5,
    clears: 0,
  });

  let stableProgram;
  const stableSources = captureFactories(() => {
    stableProgram = compileDirectJit(blocks, hostedBinding, cache);
  });
  assert.equal(stableSources.filter((source) => /function stepShard/.test(source)).length, 0);
  assert(stableProgram);
  assert.equal(stableProgram.shards, 3);
  const stable = compileDirectJit.cacheStats(cache);
  assert.equal(stable.compiledShards, 4);
  assert.equal(stable.reusedShards, 4);

  const run = (program) => {
    const f = frame(program);
    f.host = { ...hostRecorder(() => f.time), read: () => 1 };
    assert.equal(program.run(f, 10), 'fallback');
    return f.host.entries.filter(([kind]) => kind === 'send');
  };
  const expected = blocks.map((_, pc) => ['send', `c${pc}`, pc + 1, pc]);
  assert.deepEqual(run(initial), expected.slice(0, 3));
  assert.deepEqual(run(expanded), expected);

  compileDirectJit.clearCache(cache);
  assert.deepEqual(run(initial), expected.slice(0, 3));
  assert.deepEqual(run(expanded), expected);
});

test('JS host shards keep a dynamic timing chain together within the smaller budget', () => {
  const marker = 'x'.repeat(3300);
  const block = (pc, nextPc, dynamic) => {
    const b = builder();
    const text = b.value(
      { kind: 'constant', constant: { kind: 'string', value: marker } },
      'string',
    );
    b.write('marker', text);
    b.operations.push({ kind: 'elapse', duration: dynamic ? b.read('offset') : b.constant(1) });
    b.write('x', b.binary('add', b.read('x'), b.constant(1)));
    return b.instruction(pc, nextPc);
  };
  const options = { ...binding, host: true, split: true };
  const instructions = [block(0, 3, true), block(1, 2, false), block(2, 3, true)];
  const cache = compileDirectJit.createCache();
  const session = compileDirectJit.createSession(options, cache);
  session.add(instructions.slice(0, 1));
  session.add(instructions.slice(1));
  assert.equal(session.stats().shards, 2);
  assert.equal(session.stats().reusedShards, 1, 'the whole chain starts in a fresh shard');

  const f = frame(session, [1, 0, 0, true, 2, 0]);
  assert.equal(session.run(f, 2), 'deadline');
  assert.equal(f.due, 3);
  assert.notEqual(f.resume, 0);
  assert.equal(session.run(f, 4), 'untranslated');
  assert.deepEqual([f.time, f.states[1], f.states[5]], [3, 2, marker]);

  const full = (blocks, settings) =>
    compileDirectJit(blocks, { ...options, ...settings }, compileDirectJit.createCache()).shards;
  assert.equal(full(instructions), 2);
  assert.equal(full(instructions, { host: false }), 1);
  assert.equal(full(instructions, { wasmShards: true }), 1);
  assert.equal(full([block(0, 3, false), instructions[1], block(2, 3, false)]), 1);
});

test('resident delay-guard changes rebuild only the affected shard', () => {
  const cache = compileDirectJit.createCache();
  const first = scalarLoop()[0];
  const second = scalarLoop()[1];
  const withDelay = (cycles) => ({
    ...binding,
    split: true,
    shardSize: 1,
    delayLoops: new Map([[0, { counter: 1, cycles }]]),
  });
  const initial = compileDirectJit([first, second], withDelay(1), cache);
  assert(initial);
  const sources = captureFactories(() => {
    assert(compileDirectJit([first, second], withDelay(2), cache));
  });
  assert.equal(sources.filter((source) => /function stepShard/.test(source)).length, 1);
  const stats = compileDirectJit.cacheStats(cache);
  assert.equal(stats.compiledShards, 3);
  assert.equal(stats.reusedShards, 1);
  assert.equal(stats.invalidatedBlocks, 1);
});

test('byte literals and indexing stay direct and match compileBody', () => {
  const b = builder();
  const literal = b.value(
    { kind: 'constant', constant: { kind: 'bytes', value: [0x41, 0x42, 0x43] } },
    'bytes',
  );
  const built = b.value(
    { kind: 'bytes', elements: [b.constant(7), b.read('y'), b.constant(255)] },
    'bytes',
  );
  b.write('x', b.value({ kind: 'index', value: literal, index: b.constant(1) }));
  b.write('marker', b.value({ kind: 'index', value: built, index: b.read('offset') }));
  b.operations.push({ kind: 'send', channel: 'out', value: built });
  b.delay(1);
  const instructions = [b.instruction(0, 99)];
  const program = compileDirectJit(instructions, hostBinding);
  assert(program, 'bytes and index must not disqualify the block');
  const source = generated(program);
  assert.match(source, /H\.createBytes\(C\[\d+\]\)/);
  assert.match(source, /H\.createBytes\(\[7,v\d+,255\]\)/);
  assert.match(source, /H\.readIndex\(v\d+,v\d+\)/);
  assert.match(source, /H\.readIndex\(v\d+,1\)/);
  assert.doesNotMatch(source, /65|66|67/);
  const states = [0, 0, 3, true, 2, 0];
  const f = frame(program, states);
  const log = hostRecorder(() => f.time);
  f.host = log;
  const reference = generic(instructions, f.states, f.memories, (machine) =>
    hostRecorder(() => machine.time),
  );
  assert.equal(program.run(f, 5), reference.run(5));
  assert.deepEqual(f.states, reference.states);
  assert.equal(f.states[1], 0x42);
  assert.equal(f.states[5], 255);
  assert.deepEqual(log.entries, reference.log);
  const sent = log.entries[0][2];
  assert(sent instanceof Uint8Array, 'bytes must materialise as a Uint8Array');
  assert.deepEqual(Array.from(sent), [7, 3, 255]);
  const pair = duet(instructions, { binding: hostBinding, host: true, states });
  assert.equal(pair.run(5), 'fallback');
  assert.deepEqual(pair.left.frame.states, pair.right.frame.states);
});

test('byte elements and indices keep host validation order and messages', () => {
  for (const [element, error, message] of [
    [300, RangeError, /Byte value must be in \[0, 255\]/],
    [1.5, TypeError, /Byte value must be an integer number/],
  ]) {
    const b = builder();
    const built = b.value({ kind: 'bytes', elements: [b.constant(1), b.read('y')] }, 'bytes');
    b.write('x', b.value({ kind: 'index', value: built, index: b.constant(0) }));
    b.delay(1);
    const instructions = [b.instruction(0, 99)];
    const program = compileDirectJit(instructions, binding);
    assert(program, String(element));
    const capture = (run) => {
      try {
        run();
        return null;
      } catch (thrown) {
        return thrown;
      }
    };
    const f = frame(program, [0, 0, element, true, 0, 0]);
    const reference = generic(instructions, f.states, f.memories);
    const direct = capture(() => program.run(f, 5));
    const expected = capture(() => reference.run(5));
    assert(direct instanceof error, String(element));
    assert.match(direct.message, message);
    assert.equal(direct.constructor, expected.constructor);
    assert.equal(direct.message, expected.message);
  }
  const b = builder();
  const outOfRange = b.value(
    { kind: 'constant', constant: { kind: 'bytes', value: [1, 300] } },
    'bytes',
  );
  b.write('x', b.value({ kind: 'index', value: outOfRange, index: b.constant(0) }));
  b.delay(1);
  const instructions = [b.instruction(0, 99)];
  // The generic backend materialises literals while compiling the body, so an invalid
  // element must keep declining compilation instead of failing on the first execution.
  assert.equal(compileDirectJit(instructions, binding), undefined);
  assert.throws(() => compileBody(instructions[0].body), /Byte value must be in \[0, 255\]/);
});

test('a value comparison keeps byte content equality and intent identity direct', () => {
  const b = builder();
  const left = b.value({ kind: 'bytes', elements: [b.constant(1), b.constant(2)] }, 'bytes');
  const right = b.value({ kind: 'bytes', elements: [b.constant(1), b.constant(2)] }, 'bytes');
  const same = b.value({ kind: 'binary', operator: 'equal', left, right }, 'bool');
  const different = b.value({ kind: 'binary', operator: 'notEqual', left, right }, 'bool');
  b.write('flag', same);
  b.write('marker', different);
  b.delay(1);
  const instructions = [b.instruction(0, 99)];
  const program = compileDirectJit(instructions, binding);
  assert(program);
  assert.match(generated(program), /H\.equalValues\(v\d+,v\d+\)/);
  assert.match(generated(program), /!H\.equalValues\(v\d+,v\d+\)/);
  const f = frame(program, [0, 0, 0, true, 0, 0]);
  const reference = generic(instructions, f.states, f.memories);
  assert.equal(program.run(f, 5), reference.run(5));
  assert.deepEqual(f.states, reference.states);
  assert.equal(f.states[3], true);
  assert.equal(f.states[5], false);
});

test('a statement-position yield at the body tail terminates the instruction', () => {
  const b = builder();
  const value = b.constant(5);
  b.write('x', value);
  b.operations.push({ kind: 'yield', value });
  const instructions = [b.instruction(0, 99)];
  const program = compileDirectJit(instructions, binding);
  assert(program, 'a bare tail yield must not disqualify the block');
  const source = generated(program);
  assert.doesNotMatch(source, /F\.resume = 1/);
  const f = frame(program);
  assert.equal(program.run(f, 5), 'fallback');
  assert.equal(f.states[0], 99);
  assert.equal(f.states[1], 5);
  const pair = duet(instructions);
  assert.equal(pair.run(5), 'fallback');
  // Model validation rejects the shape today, so the interpreter only defines an error.
  assert.throws(() => compileBody(instructions[0].body), /outside a value region/);
  const trailing = builder();
  const earlier = trailing.constant(1);
  trailing.operations.push({ kind: 'yield', value: earlier });
  trailing.write('x', trailing.constant(2));
  trailing.delay(1);
  assert.equal(compileDirectJit([trailing.instruction(0, 99)], binding), undefined);
  const afterElapse = builder();
  afterElapse.delay(1);
  afterElapse.operations.push({ kind: 'yield', value: afterElapse.constant(1) });
  assert.equal(compileDirectJit([afterElapse.instruction(0, 99)], binding), undefined);
});

test('observer writes publish dynamically while entry-blocked slots stay compile barriers', () => {
  const b = builder();
  b.write('x', b.constant(5));
  b.operations.push({
    kind: 'store8',
    memory: ram,
    offset: b.constant(0),
    value: b.constant(9),
  });
  b.delay(1);
  const instructions = [b.instruction(0, 1)];
  for (const options of [
    { ...binding, blockedStates: new Set(['x']), blockedMemories: new Set(['ram']) },
    {
      ...binding,
      blockedStates: new Set(['x']),
      blockedMemories: new Set(['ram']),
      split: true,
      shardSlotLimit: 0,
      shardSize: 4,
    },
  ]) {
    const program = compileDirectJit(instructions, options);
    assert(program);
    // 普通观察者写入保留在直接程序里，写入点置发布标志而不是块入口回退。
    assert.deepEqual(new Set(program.writeStates), new Set(['pc', 'x']));
    assert.deepEqual(program.writeMemories, ['ram']);
    const source = generated(program);
    assert.match(source, /if \(BS\[0\] & 2\) F\.publishPending = true;/);
    assert.match(source, /if \(BM\[0\] & 1\) F\.publishPending = true;/);
    assert.doesNotMatch(source, /if \(BS\[[^\n]+return "fallback"/);
    assert.doesNotMatch(source, /if \(BM\[[^\n]+return "fallback"/);

    const f = frame(program);
    f.blockedStates = [1 << 1];
    f.blockedMemories = [0];
    assert.equal(program.run(f, 10), 'invalidated');
    assert.equal(f.states[0], 1, 'the instruction completes its prefix');
    assert.equal(f.states[1], 5);
    assert.equal(f.memories[0][0], 9);
    assert.equal(f.time, 0, 'publication suspends before elapsed time advances');
    assert.equal(f.due, 1);
    assert.notEqual(f.resume, 0);
    assert.deepEqual(f.stateDirty, [(1 << 0) | (1 << 1)]);
    assert.deepEqual(f.memoryDirty, [1]);
    f.stateDirty.fill(0);
    f.memoryDirty.fill(0);
    f.publishPending = false;
    assert.equal(program.run(f, 10), 'fallback');
    assert.equal(f.time, 1);
    assert.equal(f.resume, 0);
  }

  // 入口槽位仍按编译期事实拒绝：hook 读取/自修改代码不能沿用旧前缀。
  assert.equal(
    compileDirectJit(instructions, { ...binding, entryBlockedStates: new Set(['x']) }),
    undefined,
  );
  assert.equal(
    compileDirectJit(instructions, { ...binding, entryBlockedMemories: new Set(['ram']) }),
    undefined,
  );
});

test('resident state is current at publication and survives a fault after resumption', () => {
  const first = builder();
  const second = builder();
  for (const body of [first, second]) {
    for (let index = 0; index < 3; index++)
      body.write('x', body.binary('add', body.read('x'), body.constant(1)));
  }
  first.delay(2);
  second.write('marker', second.value({ kind: 'now' }));
  second.operations.push({
    kind: 'store8',
    memory: ram,
    offset: second.constant(3),
    value: second.constant(0),
  });
  second.delay(1);
  const session = compileDirectJit.createSession(
    { ...binding, host: true, split: true },
    compileDirectJit.createCache(),
  );
  const sources = captureFactories(() =>
    session.add([first.instruction(0, 1), second.instruction(1, 0)]),
  );
  assert(
    sources.some((source) => /localDirty = 0, checkpointResult, shardTime = F\.time/.test(source)),
  );
  const f = frame(session);
  const blocked = (f.blockedStates = [1 << 1]);
  f.publishCheckpoint = () => {
    assert.equal(f.states[1], 4);
    assert.equal(f.stateDirty[0] & (1 << 1), 1 << 1);
    f.stateDirty.fill(0);
    f.states[1] = 100;
    f.publishPending = false;
    blocked[0] = 0;
    return true;
  };
  f.finishCheckpoint = () => {
    f.stopAfterInstruction = false;
    return true;
  };
  try {
    assert.throws(() => session.run(f, 5), /out of bounds/);
    assert.equal(f.time, 2);
    assert.equal(f.states[1], 103);
    assert.equal(f.states[5], 2);
    assert.equal(f.stateDirty[0] & (1 << 1), 1 << 1);
    assert.equal(f.resume, 0);
  } finally {
    session.dispose();
  }
});

test('a resident loop publishes hot state spanning multiple dirty words', () => {
  const names = Array.from({ length: 40 }, (_, i) => 'value' + i);
  const states = new Map(['pc', ...names].map((name, slot) => [name, slot]));
  const session = compileDirectJit.createSession(
    { ...binding, states, host: true, split: true },
    compileDirectJit.createCache(),
  );
  try {
    const blocks = [0, 1].map((pc) => {
      const body = builder();
      for (const name of names)
        body.write(name, body.binary('add', body.read(name), body.constant(1)));
      body.delay(1);
      return body.instruction(pc, 1 - pc);
    });
    const sources = captureFactories(() => session.add(blocks));
    assert(sources.some((source) => source.includes('localDirty1')));
    const f = frame(session, Array(states.size).fill(0));
    assert.equal(session.run(f, 4), 'deadline');
    assert.deepEqual(
      f.states.slice(1),
      names.map(() => 4),
    );
    assert.equal(f.stateDirty[0] >>> 0, 0xffffffff);
    assert.equal(f.stateDirty[1], (1 << (states.size - 32)) - 1);
  } finally {
    session.dispose();
  }
});

test('resident state reproduces host-like text and private operand delimiters verbatim', () => {
  const a = builder(),
    b = builder();
  const message = 'S[0] = 9; F.host.send(F.time) \x010\x02 SD[0] |= 4; v0';
  a.write('x', a.binary('add', a.read('x'), a.constant(1)));
  a.delay(1);
  b.write('x', b.binary('add', b.read('x'), b.constant(1)));
  b.operations.push({
    kind: 'assert',
    condition: b.read('flag', 'bool'),
    message: messageRegion(b, message),
  });
  b.delay(1);
  const session = compileDirectJit.createSession(
    { ...binding, host: true, split: true },
    compileDirectJit.createCache(),
  );
  try {
    session.add([a.instruction(0, 1), b.instruction(1, 0)]);
    const f = frame(session, [0, 1, 0, false, 0, 0]);
    f.host = { ...hostRecorder(() => f.time), read: () => 1 };
    assert.throws(() => session.run(f, 4), { message });
    assert.equal(f.time, 1);
    assert.equal(f.states[1], 3);
  } finally {
    session.dispose();
  }
});

test('binding fingerprints include dynamic and entry barrier sets', () => {
  const b = builder();
  b.write('x', b.constant(5));
  b.delay(1);
  const instructions = [b.instruction(0, 1)];
  const cache = compileDirectJit.createCache();
  assert(compileDirectJit(instructions, { ...binding, blockedStates: new Set(['x']) }, cache));
  assert.equal(compileDirectJit.cacheStats(cache).compiledBlocks, 1);
  assert(
    compileDirectJit(
      instructions,
      {
        ...binding,
        blockedStates: new Set(['y']),
        entryBlockedStates: new Set(['marker']),
      },
      cache,
    ),
  );
  const changed = compileDirectJit.cacheStats(cache);
  assert.equal(changed.compiledBlocks, 2);
  assert.equal(changed.invalidatedBlocks, 1);
  assert(
    compileDirectJit(
      instructions,
      {
        ...binding,
        blockedStates: new Set(['y']),
        entryBlockedStates: new Set(['marker']),
        entryBlockedMemories: new Set(['ram']),
      },
      cache,
    ),
  );
  const entryChanged = compileDirectJit.cacheStats(cache);
  assert.equal(entryChanged.compiledBlocks, 3);
  assert.equal(entryChanged.invalidatedBlocks, 2);
});

test('resident immediate blocks checkpoint repeated observer writes exactly once', () => {
  const b = builder();
  b.write('x', b.constant(5));
  b.write('x', b.constant(5));
  b.delay(0);
  const stop = builder();
  stop.operations.push({ kind: 'stop' });
  const instructions = [b.instruction(0, 2), stop.instruction(2, 4)];
  const program = compileDirectJit(
    instructions,
    {
      ...binding,
      host: true,
      split: true,
      shardSize: 2,
      blockedStates: new Set(['x']),
    },
    compileDirectJit.createCache(),
  );
  assert(program);
  const f = frame(program);
  f.blockedStates = [1 << 1];
  let checkpoints = 0;
  f.finishCheckpoint = (deadline, emptySuffix) => {
    checkpoints++;
    assert.equal(deadline, 10);
    assert.equal(emptySuffix, false);
    f.publishPending = false;
    f.stateDirty.fill(0);
    f.memoryDirty.fill(0);
    return true;
  };
  assert.equal(program.run(f, 10), 'stopped');
  assert.equal(checkpoints, 1, 'two same-value writes share one instruction boundary');
  assert.equal(f.states[1], 5);
  assert.equal(f.states[0], 4, 'the following stop block still runs');
});

test('incremental cache reuses old blocks and keeps constant indices stable', () => {
  const cache = compileDirectJit.createCache();
  const hostedBinding = { ...binding, host: true };
  const sendBlock = (pc, channel) => {
    const b = builder();
    b.operations.push({ kind: 'send', channel, value: b.constant(pc + 1) });
    b.delay(1);
    return b.instruction(pc, pc + 1);
  };
  const first = sendBlock(0, 'alpha');
  const second = sendBlock(1, 'beta');

  const initial = compileDirectJit([first], hostedBinding, cache);
  assert(initial);
  assert.deepEqual(compileDirectJit.cacheStats(cache), {
    compiledBlocks: 1,
    reusedBlocks: 0,
    invalidatedBlocks: 0,
    compiledShards: 0,
    reusedShards: 0,
    entries: 1,
    clears: 0,
  });

  const expanded = compileDirectJit([first, second], hostedBinding, cache);
  assert(expanded);
  assert.deepEqual(compileDirectJit.cacheStats(cache), {
    compiledBlocks: 2,
    reusedBlocks: 1,
    invalidatedBlocks: 0,
    compiledShards: 0,
    reusedShards: 0,
    entries: 2,
    clears: 0,
  });

  const stable = compileDirectJit([first, second], hostedBinding, cache);
  assert(stable);
  assert.deepEqual(compileDirectJit.cacheStats(cache), {
    compiledBlocks: 2,
    reusedBlocks: 3,
    invalidatedBlocks: 0,
    compiledShards: 0,
    reusedShards: 0,
    entries: 2,
    clears: 0,
  });

  // The second program exercises the reused C[0] capture followed by the newly appended C[1].
  const f = frame(expanded);
  f.host = { ...hostRecorder(() => f.time), read: () => 1 };
  assert.equal(expanded.run(f, 10), 'fallback');
  assert.deepEqual(
    f.host.entries.filter(([kind]) => kind === 'send'),
    [
      ['send', 'alpha', 1, 0],
      ['send', 'beta', 2, 1],
    ],
  );
});

test('delay-loop changes invalidate only the affected cached guard', () => {
  const cache = compileDirectJit.createCache();
  const b = builder();
  b.write('x', b.constant(5));
  b.delay(1);
  const instruction = b.instruction(10, 11);
  const withDelay = (cycles) => ({
    ...binding,
    delayLoops: new Map([[10, { counter: 1, cycles }]]),
  });

  const oneCycle = compileDirectJit([instruction], withDelay(1), cache);
  const twoCycles = compileDirectJit([instruction], withDelay(2), cache);
  assert(oneCycle && twoCycles);
  assert.match(generated(oneCycle), /\/ 1\)/);
  assert.match(generated(twoCycles), /\/ 2\)/);
  assert.deepEqual(compileDirectJit.cacheStats(cache), {
    compiledBlocks: 2,
    reusedBlocks: 0,
    invalidatedBlocks: 1,
    compiledShards: 0,
    reusedShards: 0,
    entries: 1,
    clears: 0,
  });

  const unfolded = compileDirectJit([instruction], binding, cache);
  assert(unfolded);
  assert.doesNotMatch(generated(unfolded), /declared busy-wait|let rounds/);
  assert.equal(compileDirectJit.cacheStats(cache).invalidatedBlocks, 2);
});

test('same-PC body changes and cache clears force recompilation without invalidating old programs', () => {
  const cache = compileDirectJit.createCache();
  const block = (value) => {
    const b = builder();
    b.write('x', b.constant(value));
    b.delay(1);
    return b.instruction(0, 1);
  };

  const firstBody = block(3);
  const first = compileDirectJit([firstBody], binding, cache);
  assert(first);
  assert.equal(compileDirectJit.cacheStats(cache).entries, 1);

  const second = compileDirectJit([block(9)], binding, cache);
  assert(second);
  assert.equal(compileDirectJit.cacheStats(cache).invalidatedBlocks, 1);
  const changed = frame(second);
  assert.equal(second.run(changed, 10), 'fallback');
  assert.equal(changed.states[1], 9);

  compileDirectJit.clearCache(cache);
  assert.deepEqual(compileDirectJit.cacheStats(cache), {
    compiledBlocks: 2,
    reusedBlocks: 0,
    invalidatedBlocks: 1,
    compiledShards: 0,
    reusedShards: 0,
    entries: 0,
    clears: 1,
  });
  const rebuilt = compileDirectJit([firstBody], binding, cache);
  assert(rebuilt);
  assert.equal(compileDirectJit.cacheStats(cache).compiledBlocks, 3);

  // Programs own frozen constant tables, so clearing the reusable cache cannot mutate
  // a previously returned program.
  const old = frame(first);
  assert.equal(first.run(old, 10), 'fallback');
  assert.equal(old.states[1], 3);
});

test('a conditional redirect and the tail elapse share one duration slot', () => {
  const instruction = () => {
    const b = builder();
    const flag = b.read('flag', 'bool');
    const target = b.constant(1);
    const delay = b.constant(5);
    b.operations.push({
      kind: 'if',
      condition: flag,
      yes: { operations: [{ kind: 'redirect', target, delay }] },
    });
    b.delay(0);
    return b.instruction(0, 1);
  };

  const split = { ...binding, split: true, shardSlotLimit: 0, shardSize: 4 };
  for (const settings of [binding, split]) {
    const program = compileDirectJit([instruction()], settings);
    assert(program);
    assert.deepEqual([...program.pcs], [0]);

    // The branch redirect wins and contributes its own five-picosecond delay.
    const taken = frame(program, [0, 1, 0, true, 0, 0]);
    assert.equal(program.run(taken, 5), 'deadline');
    assert.equal(taken.time, 5);
    assert.equal(taken.states[0], 1);
    assert.notEqual(taken.resume, 0);

    // The tail elapse supplies zero when the branch stays on the linear path.
    const skipped = frame(program, [0, 1, 0, false, 0, 0]);
    assert.equal(program.run(skipped, 5), 'fallback');
    assert.equal(skipped.time, 0);
    assert.equal(skipped.states[0], 1);
    assert.equal(skipped.resume, 0);
  }
});

/** Small direct block: write a constant to `x`, elapse, then continue at `nextPc`. */
function directBlock(pc, nextPc, value, duration = 1) {
  const b = builder();
  b.write('x', b.constant(value));
  b.delay(duration);
  return b.instruction(pc, nextPc);
}

test('incremental session keeps one dispatcher and routes batches across sealed shards', () => {
  const cache = compileDirectJit.createCache();
  const session = compileDirectJit.createSession({ ...binding, shardSize: 2 }, cache);
  assert.equal(session.shardCount, 0);
  assert.equal(session.routeCount, 0);
  assert.deepEqual(session.pcs, []);
  const empty = frame(session, [0, 0, 0, true, 0, 0]);
  assert.equal(session.run(empty, 10), 'untranslated');
  const dispatcher = session.stats().dispatcherBytes;
  assert(dispatcher > 0);

  const blocks = [
    directBlock(0, 2, 1),
    directBlock(2, 4, 2),
    directBlock(4, 6, 3),
    directBlock(6, 8, 4),
    directBlock(8, 0, 5),
  ];
  const firstSources = captureFactories(() => session.add(blocks.slice(0, 3)));
  assert.equal(firstSources.length, 2, 'two shards, and no dispatcher rebuild');
  assert(firstSources.every((source) => !source.includes('function run(')));
  assert.equal(session.shardCount, 2);
  assert.equal(session.routeCount, 3);
  const sealedId = firstSources
    .map((source) => /function stepShard(\d+)/.exec(source)[1])
    .sort((left, right) => Number(left) - Number(right))[0];

  const secondSources = captureFactories(() => session.add(blocks.slice(3)));
  assert.equal(secondSources.length, 2, 'rebuild the open tail and add one shard');
  assert(
    secondSources.every((source) => !source.includes(`function stepShard${sealedId}(`)),
    'the sealed shard function is not recreated',
  );
  assert(secondSources.every((source) => !source.includes('function run(')));
  assert.equal(session.stats().dispatcherBytes, dispatcher, 'dispatcher source stays fixed');
  assert.equal(session.shardCount, 3);
  assert.equal(session.routeCount, 5);
  assert.deepEqual(session.pcs, [0, 2, 4, 6, 8]);
  assert.equal(session.stats().shards, 3);
  assert.equal(session.stats().routes, 5);
  assert(session.stats().reusedShards > 0);
  assert.equal(session.stats().compiledShards, 4);
  assert(session.stats().bodyBytes > 0);
  assert(session.stats().shardBytes > 0);
  assert.equal(compileDirectJit.cacheStats(cache).entries, 5);
  assert.equal(compileDirectJit.cacheStats(cache).compiledBlocks, 5);

  const f = frame(session, [0, 0, 0, true, 0, 0]);
  const reference = generic(blocks, f.states, f.memories);
  for (const deadline of [0, 1, 2, 3, 4, 5, 8, 10, 20, 40]) {
    assert.equal(session.run(f, deadline), reference.run(deadline));
    assert.deepEqual(f.states, reference.states);
    assert.deepEqual(f.memories, reference.memories);
    assert.equal(f.time, reference.time);
  }
  assert(f.states[1] >= 5);
  assert.equal(f.states[0], 0);
});

test('session overlap replacement swaps routes without retargeting suspended continuations', () => {
  const session = compileDirectJit.createSession(
    { ...binding, shardSize: 1 },
    compileDirectJit.createCache(),
  );
  const oldBody = builder();
  oldBody.write('x', oldBody.constant(1));
  oldBody.delay(5);
  oldBody.write('marker', oldBody.constant(11));
  const tail = builder();
  tail.delay(1);
  session.add([oldBody.instruction(0, 2), tail.instruction(2, 4)]);

  const f = frame(session, [0, 0, 0, true, 0, 0]);
  assert.equal(session.run(f, 2), 'deadline');
  const oldResume = f.resume;
  assert.notEqual(oldResume, 0);

  const replacement = builder();
  replacement.write('x', replacement.constant(9));
  replacement.delay(7);
  replacement.write('marker', replacement.constant(33));
  session.add([replacement.instruction(0, 4)]);
  assert.equal(session.stats().invalidatedBlocks, 1);
  assert.equal(session.routeCount, 2);
  assert.deepEqual(session.pcs, [0, 2]);

  // The suspended frame finishes the old body even though PC 0 now routes elsewhere.
  f.stopAfterInstruction = true;
  assert.equal(session.run(f, 5), 'deadline', 'deadline equality leaves the suffix pending');
  assert.equal(session.run(f, 6), 'invalidated');
  assert.equal(f.states[5], 11, 'the old suffix, not the replacement suffix, completed');
  assert.equal(f.states[1], 1);
  assert.equal(f.states[0], 2);
  assert.equal(f.resume, 0);

  const fresh = frame(session, [0, 0, 0, true, 0, 0]);
  assert.equal(session.run(fresh, 2), 'deadline');
  assert.equal(fresh.states[1], 9);
  assert.equal(fresh.states[0], 4, 'the new nextPc is routed');
  assert.notEqual(fresh.resume, oldResume, 'a recompiled body gets a fresh continuation id');
});

test('session commits follow first-PC, non-finite deletion, rejection, remove and clear', () => {
  const session = compileDirectJit.createSession(binding, compileDirectJit.createCache());
  const first = directBlock(0, 99, 1);
  const duplicate = directBlock(0, 4, 2);
  const supported = directBlock(2, 0, 3);
  const unsupported = builder();
  unsupported.write('marker', unsupported.constant(7));
  unsupported.value({ kind: 'random' });
  unsupported.delay(1);
  session.add([first, duplicate, supported, unsupported.instruction(4, 6)]);
  assert.equal(session.routeCount, 2);
  assert.deepEqual(session.pcs, [0, 2]);
  assert.equal(session.has(4), false, 'a rejected body owns no route');

  const f = frame(session, [0, 0, 0, true, 0, 0]);
  assert.equal(session.run(f, 2), 'untranslated');
  assert.equal(f.states[1], 1, 'the first duplicate owns the PC');
  assert.equal(f.states[5], 0);
  const rejected = frame(session, [4, 0, 0, true, 0, 0]);
  assert.equal(session.run(rejected, 2), 'fallback');
  assert.deepEqual(rejected.states, [4, 0, 0, true, 0, 0]);
  const unknown = frame(session, [999, 0, 0, true, 0, 0]);
  assert.equal(session.run(unknown, 2), 'untranslated');

  // A non-finite nextPc deletes the PC; a later duplicate in the same batch stays ignored.
  session.add([{ pc: 0, nextPc: Infinity, body: first.body }, duplicate]);
  assert.equal(session.has(0), false);
  assert.equal(session.routeCount, 1);
  assert.deepEqual(session.pcs, [2]);
  assert.equal(session.run(frame(session, [0, 0, 0, true, 0, 0]), 2), 'untranslated');

  session.add([directBlock(0, 2, 5)]);
  assert.equal(session.has(0), true);
  assert.equal(session.routeCount, 2);
  session.remove([0, 0, NaN, 2]);
  assert.equal(session.has(0), false);
  assert.equal(session.routeCount, 0);
  assert.deepEqual(session.pcs, []);
  assert.equal(session.stats().routeRemovals >= 2, true);

  session.clear();
  assert.equal(session.has(4), false);
  assert.equal(session.routeCount, 0);
  assert.equal(session.shardCount, 0);
  assert.deepEqual(session.pcs, []);
  assert.equal(session.stats().routes, 0);
  assert.equal(session.stats().shards, 0);
  assert.equal(session.run(frame(session, [0, 0, 0, true, 0, 0]), 2), 'untranslated');
});

test('session reasons and continuation rules match the resident program', () => {
  const instructions = scalarLoop();
  const session = compileDirectJit.createSession(
    { ...binding, shardSize: 1 },
    compileDirectJit.createCache(),
  );
  session.add(instructions);
  const resident = compileDirectJit(
    instructions,
    { ...binding, split: true, shardSlotLimit: 0, shardSize: 1 },
    compileDirectJit.createCache(),
  );
  assert(resident);
  const f = frame(session);
  const residentFrame = frame(resident);
  const reference = generic(instructions, f.states, f.memories);
  for (const deadline of [0, 1, 2, 3, 5, 8, 13, 21, 39, 100]) {
    const expected = reference.run(deadline);
    assert.equal(session.run(f, deadline), expected, `session deadline ${deadline}`);
    assert.equal(resident.run(residentFrame, deadline), expected, `resident deadline ${deadline}`);
    assert.deepEqual(f.states, reference.states, `deadline ${deadline}`);
    assert.deepEqual(f.memories, reference.memories, `deadline ${deadline}`);
    assert.equal(f.time, reference.time, `deadline ${deadline}`);
    assert.deepEqual(residentFrame.states, reference.states, `resident states ${deadline}`);
    assert.equal(residentFrame.time, reference.time, `resident time ${deadline}`);
  }
  const idle = frame(session);
  idle.stopAfterInstruction = true;
  assert.equal(session.run(idle, 10), 'invalidated');
  const invalid = frame(session);
  invalid.resume = 9999;
  assert.throws(() => session.run(invalid, 10), /Unknown direct JIT continuation/);
  const expired = frame(session);
  expired.time = 10;
  assert.equal(session.run(expired, 10), 'deadline');
});

test('session resume fence isolates a looping entry reached by a continuation', () => {
  const delayed = builder();
  delayed.write('x', delayed.constant(1));
  delayed.delay(5);
  const looping = builder();
  const no = looping.constant(false);
  looping.operations.push({
    kind: 'while',
    test: { body: { operations: [{ kind: 'yield', value: no }] } },
    body: { operations: [] },
  });
  looping.write('y', looping.constant(1));
  looping.delay(0);
  const session = compileDirectJit.createSession(
    { ...binding, shardSize: 1 },
    compileDirectJit.createCache(),
  );
  session.add([delayed.instruction(0, 2), looping.instruction(2, 4)]);
  const f = frame(session, [0, 0, 0, true, 0, 0]);
  assert.equal(session.run(f, 2), 'deadline');
  assert.equal(session.run(f, 5), 'deadline');
  assert.equal(session.run(f, 6), 'invalidated');
  assert.equal(f.states[0], 2);
  assert.equal(f.states[2], 0, 'the continuation fence blocks the looping entry');
  assert.equal(f.resume, 0);
  f.stateDirty.fill(0);
  assert.equal(session.run(f, 7), 'invalidated', 'the isolated entry publishes after running');
  assert.equal(f.states[0], 4);
  assert.equal(f.states[2], 1);
});

test('session updateDelays recompiles only entries whose delay snapshot changed', () => {
  const settings = {
    ...binding,
    shardSize: 1,
    delayLoops: new Map([[0, { counter: 1, cycles: 10 }]]),
  };
  const session = compileDirectJit.createSession(settings, compileDirectJit.createCache());
  session.add([directBlock(0, 2, 1), directBlock(2, 0, 2)]);
  const before = session.stats();

  const sources = captureFactories(() =>
    session.updateDelays(new Map([[0, { counter: 1, cycles: 20 }]])),
  );
  assert.equal(sources.length, 1);
  assert.match(
    sources[0],
    /let rounds = Math\.min\(S\[\d+\] - 1, Math\.floor\(\(deadline - F\.time\) \/ 20\)\)/,
  );
  const changed = session.stats();
  assert.equal(changed.compiledBlocks, before.compiledBlocks + 1);
  assert.equal(changed.invalidatedBlocks, before.invalidatedBlocks + 1);
  assert.equal(changed.compiledShards, before.compiledShards + 1);
  assert.equal(changed.routes, 2);

  const restored = captureFactories(() => session.updateDelays());
  assert.equal(restored.length, 1, 'omitting the map restores binding.delayLoops');
  assert.match(restored[0], /\/ 10\)/);
  const restoredStats = session.stats();
  assert.equal(restoredStats.compiledBlocks, before.compiledBlocks + 1);
  assert.equal(restoredStats.reusedBlocks, before.reusedBlocks + 1, 'the artifact hit is a reuse');
  const f = frame(session, [0, 3, 0, false, 0, 0]);
  assert.equal(session.run(f, 100), 'deadline');
  assert.equal(f.time, 100);
  assert.equal(f.states[1], 2, 'the restored guard still folds and reaches the loop tail');
});

test('session localCount only grows and frame.locals can be expanded later', () => {
  const session = compileDirectJit.createSession(
    { ...binding, shardSize: 4 },
    compileDirectJit.createCache(),
  );
  session.add([directBlock(0, 0, 5)]);
  const before = session.localCount;
  const chain = builder();
  let value = chain.read('y');
  for (let step = 0; step < 20; step++) value = chain.binary('add', value, chain.constant(1));
  chain.write('marker', value);
  chain.delay(1);
  session.add([chain.instruction(2, 0)]);
  const grown = session.localCount;
  assert(grown > before);

  const first = frame(session, [0, 0, 3, true, 0, 0]);
  assert.equal(session.localCount, grown);
  assert.equal(session.run(first, 2), 'deadline');
  assert.equal(first.states[1], 5);
  const second = frame(session, [2, 0, 3, true, 0, 0]);
  assert.equal(session.run(second, 2), 'deadline');
  assert.equal(second.states[5], 23);
  const oldAgain = frame(session, [0, 0, 0, true, 0, 0]);
  assert.equal(session.run(oldAgain, 2), 'deadline');
  assert.equal(oldAgain.states[1], 5);
  session.clear();
  assert.equal(session.localCount, grown, 'clear never shrinks the locals contract');
});

test('createSession shares legacy cache stats without breaking program snapshots', () => {
  const cache = compileDirectJit.createCache();
  const first = directBlock(0, 0, 1);
  const initial = compileDirectJit([first], { ...binding, split: true, shardSize: 2 }, cache);
  assert(initial);
  assert.deepEqual(compileDirectJit.cacheStats(cache), {
    compiledBlocks: 1,
    reusedBlocks: 0,
    invalidatedBlocks: 0,
    compiledShards: 1,
    reusedShards: 0,
    entries: 1,
    clears: 0,
  });

  const session = compileDirectJit.createSession({ ...binding, shardSize: 2 }, cache);
  assert.equal(compileDirectJit.createSession({ ...binding, shardSize: 2 }, cache), session);
  assert.deepEqual(session.pcs, [0]);
  assert.equal(session.routeCount, 1);
  session.add([directBlock(2, 0, 2)]);
  assert.deepEqual(session.pcs, [0, 2]);
  assert.equal(compileDirectJit.cacheStats(cache).entries, 2);

  const replaced = compileDirectJit(
    [directBlock(0, 2, 9), directBlock(2, 0, 8)],
    { ...binding, split: true, shardSize: 2 },
    cache,
  );
  assert(replaced);
  assert.throws(() => session.add([]), /disposed/);
  const old = frame(initial, [0, 0, 0, true, 0, 0]);
  assert.equal(initial.run(old, 2), 'deadline');
  assert.equal(old.states[1], 1, 'the earlier program keeps its own snapshot');
  const next = frame(replaced, [0, 0, 0, true, 0, 0]);
  assert.equal(replaced.run(next, 2), 'deadline');
  assert.equal(next.states[1], 8, 'the replacement program reached its second block');

  const reopened = compileDirectJit.createSession({ ...binding, shardSize: 2 }, cache);
  assert.notEqual(reopened, session);
  assert.deepEqual(reopened.pcs, [0, 2]);
  compileDirectJit.clearCache(cache);
  assert.throws(() => reopened.add([]), /disposed/);
  assert.deepEqual(compileDirectJit.cacheStats(cache), {
    compiledBlocks: 4,
    reusedBlocks: 0,
    invalidatedBlocks: 2,
    compiledShards: 3,
    reusedShards: 2,
    entries: 0,
    clears: 1,
  });
});

/** Physical identity helper for the #308 compiler-side body-sharing tests. */
function shareKey(overrides = {}) {
  return { storage: 'flash', codeVersion: 3, offset: 0x40, byteLength: 2, ...overrides };
}

/** Mark an instruction without changing its builder shape. */
function withShare(instruction, share) {
  return { ...instruction, share };
}

/** Register increment loop used to compare two equivalent logical windows. */
function sharedIncrement(pc, nextPc, share) {
  const b = builder();
  const x = b.read('x');
  b.write('x', b.binary('add', x, b.constant(1)));
  b.delay(1);
  return withShare(b.instruction(pc, nextPc), share);
}

test('equivalent share candidates emit one body and keep their own nextPc routes', () => {
  const share = shareKey();
  const session = compileDirectJit.createSession(
    { ...binding, shardSize: 1 },
    compileDirectJit.createCache(),
  );
  const sources = captureFactories(() =>
    session.add([sharedIncrement(0, 0, share), sharedIncrement(2, 2, share)]),
  );
  assert.equal(
    sources.filter((source) => /function stepShared\d+/.test(source)).length,
    1,
    'one shared step/resume factory',
  );
  assert.equal(session.shardCount, 0, 'both entries left the independent shard set');

  const stats = session.stats();
  assert.equal(stats.shareCandidates, 2);
  assert.equal(stats.shareGroups, 1);
  assert.equal(stats.sharedRoutes, 2);
  assert.equal(stats.sharedBodies, 1);
  assert.equal(stats.shareReusedBodies, 1, 'the second route reuses the emitted body');
  assert(stats.shareReusedRoutes >= 2);
  assert(stats.sharedBytes > 0);
  assert.equal(stats.shardBytes, 0);
  assert.equal(stats.shareRejected.ir + stats.shareRejected.delay, 0);

  const independent = compileDirectJit.createSession(
    { ...binding, shardSize: 1 },
    compileDirectJit.createCache(),
  );
  independent.add([sharedIncrement(0, 0), sharedIncrement(2, 2)]);
  for (const pc of [0, 2]) {
    const sharedFrame = frame(session, [pc, 0, 0, true, 0, 0]);
    const plainFrame = frame(independent, [pc, 0, 0, true, 0, 0]);
    for (const deadline of [1, 3, 7]) {
      assert.equal(session.run(sharedFrame, deadline), 'deadline');
      assert.equal(independent.run(plainFrame, deadline), 'deadline');
      assert.deepEqual(sharedFrame.states, plainFrame.states, `pc ${pc} deadline ${deadline}`);
      assert.equal(sharedFrame.time, plainFrame.time, `pc ${pc} deadline ${deadline}`);
    }
    assert.equal(sharedFrame.states[0], pc);
  }
});

test('structural IR, delay and key differences never join a shared body', () => {
  const share = shareKey();

  const plain = compileDirectJit.createSession(
    { ...binding, shardSize: 2 },
    compileDirectJit.createCache(),
  );
  const first = sharedIncrement(0, 0, share);
  const other = builder();
  other.write('y', other.constant(9));
  other.delay(1);
  plain.add([first, withShare(other.instruction(2, 2), share)]);
  let stats = plain.stats();
  assert.equal(stats.shareGroups, 0);
  assert.equal(stats.sharedBodies, 0);
  assert.equal(stats.routes, 2);
  assert(stats.shareRejected.ir >= 1, 'same delay and key, different IR');

  const redirectShare = shareKey({ offset: 0x44 });
  const redirect = (pc, target) => {
    const b = builder();
    const destination = b.constant(target);
    const delay = b.constant(1);
    b.operations.push({ kind: 'redirect', target: destination, delay });
    return withShare(b.instruction(pc, 0), redirectShare);
  };
  const redirected = compileDirectJit.createSession(binding, compileDirectJit.createCache());
  redirected.add([redirect(0, 100), redirect(2, 200)]);
  stats = redirected.stats();
  assert.equal(stats.shareGroups, 0);
  assert(stats.shareRejected.ir >= 1, 'PC-relative redirect targets differ');

  const delayedBinding = {
    ...binding,
    delayLoops: new Map([[0, { counter: 1, cycles: 10 }]]),
  };
  const delayed = compileDirectJit.createSession(delayedBinding, compileDirectJit.createCache());
  delayed.add([sharedIncrement(0, 0, share), sharedIncrement(2, 2, share)]);
  stats = delayed.stats();
  assert.equal(stats.shareGroups, 0);
  assert(stats.shareRejected.delay >= 1, 'delay fingerprints differ');

  for (const [left, right] of [
    [shareKey({ storage: 'flash-a' }), shareKey({ storage: 'flash-b' })],
    [shareKey({ codeVersion: 4 }), shareKey({ codeVersion: 5 })],
    [shareKey({ offset: 0x40 }), shareKey({ offset: 0x80 })],
    [shareKey({ byteLength: 2 }), shareKey({ byteLength: 4 })],
  ]) {
    const session = compileDirectJit.createSession(binding, compileDirectJit.createCache());
    session.add([sharedIncrement(0, 0, left), sharedIncrement(2, 2, right)]);
    stats = session.stats();
    assert.equal(stats.shareGroups, 0);
    assert.equal(stats.sharedBodies, 0);
    assert.equal(stats.shareCandidates, 2);
    assert.equal(stats.shareRejected.single, 2, 'each physical identity has one candidate');
    assert.equal(stats.shareRejected.context, 0);
  }
});

test('single, invalid, isolated and missing markers stay on independent routes', () => {
  const share = shareKey({ offset: 0x50 });
  const single = compileDirectJit.createSession(binding, compileDirectJit.createCache());
  single.add([sharedIncrement(0, 0, share)]);
  let stats = single.stats();
  assert.equal(stats.shareGroups, 0);
  assert.equal(stats.sharedBodies, 0);
  assert.equal(stats.shareRejected.single, 1);
  assert.equal(single.routeCount, 1);

  const invalid = compileDirectJit.createSession(binding, compileDirectJit.createCache());
  invalid.add([sharedIncrement(0, 0, shareKey({ offset: -1 }))]);
  stats = invalid.stats();
  assert.equal(stats.shareCandidates, 0);
  assert.equal(stats.shareRejected.invalid, 1);
  assert.equal(stats.shareGroups, 0);
  assert.equal(invalid.routeCount, 1);

  const unsupported = builder();
  unsupported.write('marker', unsupported.constant(7));
  unsupported.value({ kind: 'random' });
  unsupported.delay(1);
  const context = compileDirectJit.createSession(binding, compileDirectJit.createCache());
  context.add([withShare(unsupported.instruction(0, 0), shareKey({ offset: 0x52 }))]);
  stats = context.stats();
  assert.equal(stats.shareCandidates, 1);
  assert.equal(stats.shareRejected.context, 1);
  assert.equal(stats.shareGroups, 0);
  assert.equal(context.routeCount, 0);

  const looping = (pc) => {
    const b = builder();
    const no = b.constant(false);
    b.operations.push({
      kind: 'while',
      test: { body: { operations: [{ kind: 'yield', value: no }] } },
      body: { operations: [] },
    });
    b.write('y', b.constant(1));
    b.delay(0);
    return withShare(b.instruction(pc, pc), shareKey({ offset: 0x54 }));
  };
  const isolated = compileDirectJit.createSession(binding, compileDirectJit.createCache());
  isolated.add([looping(0), looping(2)]);
  stats = isolated.stats();
  assert.equal(stats.shareGroups, 0);
  assert.equal(stats.sharedBodies, 0);
  assert(stats.shareRejected.isolated >= 1);

  const missing = compileDirectJit.createSession(binding, compileDirectJit.createCache());
  missing.add([sharedIncrement(0, 0, shareKey({ offset: 0x58 }))]);
  missing.add([sharedIncrement(0, 0)]);
  stats = missing.stats();
  assert.equal(stats.shareCandidates, 0);
  assert.equal(stats.shareGroups, 0);
  assert.equal(stats.shareRejected.missing, 1);
  assert.equal(missing.routeCount, 1);
});

test('a shared elapse resumes through each route and completes the suffix once', () => {
  const share = shareKey({ offset: 0x60 });
  const session = compileDirectJit.createSession(
    { ...binding, shardSize: 4 },
    compileDirectJit.createCache(),
  );
  const suspending = (pc, nextPc) => {
    const b = builder();
    b.write('x', b.constant(1));
    b.delay(5);
    b.write('marker', b.constant(7));
    return withShare(b.instruction(pc, nextPc), share);
  };
  const tail = (pc, value) => {
    const b = builder();
    b.write('y', b.constant(value));
    b.operations.push({ kind: 'stop' });
    return b.instruction(pc, 0);
  };
  session.add([suspending(0, 10), suspending(2, 12), tail(10, 100), tail(12, 200)]);
  let stats = session.stats();
  assert.equal(stats.shareGroups, 1);
  assert.equal(stats.sharedBodies, 1);
  assert.equal(stats.sharedRoutes, 2);

  for (const [pc, tailValue] of [
    [0, 100],
    [2, 200],
  ]) {
    const f = frame(session, [pc, 0, 0, true, 0, 0]);
    assert.equal(session.run(f, 2), 'deadline');
    assert.notEqual(f.resume, 0);
    assert.equal(f.states[0], pc === 0 ? 10 : 12);
    assert.equal(f.states[1], 1);
    assert.equal(f.states[5], 0, 'suffix has not run yet');
    assert.equal(session.run(f, 6), 'stopped');
    assert.equal(f.states[5], 7, 'the suffix completed exactly once');
    assert.equal(f.states[2], tailValue, 'the actual route nextPc selected the tail');
    assert.equal(f.resume, 0);
    assert.equal(f.time, 5);
    assert.equal(session.run(f, 5), 'deadline', 'no time advances before another instruction');
    assert.equal(f.states[5], 7);
  }
  stats = session.stats();
  assert.equal(stats.sharedBodies, 1, 'both logical routes used one resume function');
});

test('replacing a shared entry retires only its route and preserves old continuations', () => {
  const share = shareKey({ offset: 0x70 });
  const session = compileDirectJit.createSession(
    { ...binding, shardSize: 1 },
    compileDirectJit.createCache(),
  );
  const suspending = (pc) => {
    const b = builder();
    b.write('x', b.constant(1));
    b.delay(5);
    b.write('marker', b.constant(7));
    return withShare(b.instruction(pc, pc), share);
  };
  session.add([suspending(0), suspending(2)]);
  assert.equal(session.stats().sharedBodies, 1);

  const f = frame(session, [0, 0, 0, true, 0, 0]);
  assert.equal(session.run(f, 2), 'deadline');
  const oldResume = f.resume;
  assert.notEqual(oldResume, 0);

  const replacement = builder();
  replacement.write('y', replacement.constant(9));
  replacement.delay(1);
  session.add([withShare(replacement.instruction(0, 0), share)]);
  let stats = session.stats();
  assert.equal(stats.sharedBodies, 1, 'replacement did not emit another equivalent body');
  assert.equal(stats.sharedRoutes, 1, 'the unchanged peer still uses the shared body');
  assert.equal(stats.shareGroups, 1, 'retained shared body with one route');
  assert.equal(stats.routes, 2);
  assert(stats.shareRejected.ir >= 1);

  // The suspended frame keeps its old resume function and suffix.
  f.stopAfterInstruction = true;
  assert.equal(session.run(f, 6), 'invalidated');
  assert.equal(f.states[5], 7, 'old shared suffix completed once');
  assert.equal(f.states[2], 0, 'replacement body did not start');
  assert.equal(f.resume, 0);

  const fresh = frame(session, [0, 0, 0, true, 0, 0]);
  assert.equal(session.run(fresh, 2), 'deadline');
  assert.equal(fresh.states[2], 9, 'fresh PC 0 uses the independent replacement route');
  assert.equal(fresh.states[1], 0);

  const peer = frame(session, [2, 0, 0, true, 0, 0]);
  assert.equal(session.run(peer, 6), 'deadline');
  assert.equal(peer.states[1], 1, 'the peer route still shares the original body');
  assert.equal(peer.states[5], 7);

  // Restoring an equivalent body joins the retained shared body without re-emitting it.
  session.add([suspending(0)]);
  stats = session.stats();
  assert.equal(stats.sharedBodies, 1);
  assert.equal(stats.sharedRoutes, 2);
  assert.equal(stats.shareGroups, 1);
  const restored = frame(session, [0, 0, 0, true, 0, 0]);
  assert.equal(session.run(restored, 6), 'deadline');
  assert.equal(restored.states[1], 1);
  assert.equal(restored.states[5], 7);
});

test('remove, clear and updateDelays reconcile shared groups, routes and counters', () => {
  const share = shareKey({ offset: 0x80 });
  const session = compileDirectJit.createSession(
    { ...binding, shardSize: 1 },
    compileDirectJit.createCache(),
  );
  session.add([sharedIncrement(0, 0, share), sharedIncrement(2, 2, share)]);
  let stats = session.stats();
  const bodies = stats.sharedBodies;
  const reused = stats.shareReusedBodies;
  assert.equal(bodies, 1);

  session.remove([0]);
  stats = session.stats();
  assert.equal(stats.shareCandidates, 1);
  assert.equal(stats.shareGroups, 1, 'a retained shared body may serve one route');
  assert.equal(stats.sharedRoutes, 1);
  assert.equal(stats.routes, 1);
  assert.equal(stats.sharedBodies, bodies);
  const remaining = frame(session, [2, 0, 0, true, 0, 0]);
  assert.equal(session.run(remaining, 2), 'deadline');
  assert.equal(remaining.states[1], 2);

  session.remove([2]);
  stats = session.stats();
  assert.equal(stats.shareCandidates, 0);
  assert.equal(stats.shareGroups, 0);
  assert.equal(stats.sharedRoutes, 0);
  assert.equal(stats.routes, 0);
  assert.equal(stats.shards, 0);
  assert.equal(stats.sharedBodies, bodies);

  // Re-adding the same equivalence class reuses the archived shared function.
  session.add([sharedIncrement(0, 0, share), sharedIncrement(2, 2, share)]);
  stats = session.stats();
  assert.equal(stats.sharedBodies, bodies, 'no duplicate equivalent body');
  assert(stats.shareReusedBodies > reused);
  assert.equal(stats.sharedRoutes, 2);

  session.clear();
  stats = session.stats();
  assert.equal(stats.shareCandidates, 0);
  assert.equal(stats.shareGroups, 0);
  assert.equal(stats.sharedRoutes, 0);
  assert.equal(stats.routes, 0);
  assert.equal(stats.sharedBodies, bodies, 'byte/body counters stay cumulative');

  const delayed = compileDirectJit.createSession(
    { ...binding, shardSize: 1 },
    compileDirectJit.createCache(),
  );
  delayed.add([sharedIncrement(0, 0, share), sharedIncrement(2, 2, share)]);
  const before = delayed.stats();
  delayed.updateDelays(new Map([[0, { counter: 1, cycles: 10 }]]));
  stats = delayed.stats();
  assert.equal(stats.routes, 2);
  assert.equal(stats.sharedRoutes, 1, 'the changed-delay entry left the shared body');
  assert.equal(stats.shareGroups, 1);
  assert.equal(stats.shards, 1);
  assert.equal(stats.sharedBodies, before.sharedBodies);
  assert(stats.shareRejected.delay >= 1);

  delayed.updateDelays();
  stats = delayed.stats();
  assert.equal(stats.sharedRoutes, 2);
  assert.equal(stats.shareGroups, 1);
  assert.equal(stats.shards, 0);
  assert.equal(stats.sharedBodies, before.sharedBodies, 'restoring the delay reuses the body');
  assert(stats.shareReusedBodies > before.shareReusedBodies);
});

test('a third equivalent route reuses the body and adds only its own route', () => {
  const share = shareKey({ offset: 0x90 });
  const session = compileDirectJit.createSession(
    { ...binding, shardSize: 1 },
    compileDirectJit.createCache(),
  );
  // A distinct literal keeps the emitted source unique even if the factory cache is warm.
  const unique = (pc) => {
    const b = builder();
    b.write('x', b.constant(12345));
    b.delay(1);
    return withShare(b.instruction(pc, pc), share);
  };
  const firstSources = captureFactories(() => session.add([unique(0), unique(2)]));
  assert.equal(firstSources.filter((source) => /function stepShared\d+/.test(source)).length, 1);
  let stats = session.stats();
  assert.equal(stats.sharedBodies, 1);
  const reused = stats.shareReusedBodies;

  const laterSources = captureFactories(() => session.add([unique(4)]));
  assert.equal(
    laterSources.filter((source) => /function stepShared\d+/.test(source)).length,
    0,
    'no new shared body for an equivalent third route',
  );
  stats = session.stats();
  assert.equal(stats.sharedBodies, 1);
  assert.equal(stats.sharedRoutes, 3);
  assert.equal(stats.shareReusedBodies, reused + 1);
  assert(stats.sharedBytes > 0);
  assert(stats.shardBytes === 0);
});

test('session emitStats aggregates valid bodies after commits and not during run', () => {
  const session = compileDirectJit.createSession(
    { ...binding, shardSize: 1 },
    compileDirectJit.createCache(),
  );
  assert.equal(session.emitStats.blocks, 0);
  assert.equal(session.emitStats.worst, null);

  const share = shareKey({ offset: 0x94 });
  const first = sharedIncrement(0, 0, share);
  const second = sharedIncrement(2, 2, share);
  const plain = directBlock(4, 4, 10);
  const reference = compileDirectJit([first, second, plain], binding);
  assert(reference);
  session.add([first, second, plain]);
  const expected = reference.emitStats;
  let stats = session.emitStats;
  assert.equal(stats.blocks, 3, 'shared entries still contribute their bodies');
  assert.equal(stats.operations, expected.operations);
  assert.equal(stats.nestedOperations, expected.nestedOperations);
  assert.equal(stats.statements, expected.statements);
  assert.equal(stats.worst?.pc, expected.worst?.pc);

  const f = frame(session, [0, 0, 0, true, 0, 0]);
  assert.equal(session.run(f, 2), 'deadline');
  assert.equal(session.emitStats, stats, 'run reuses the last commit snapshot');

  const unsupported = builder();
  unsupported.write('marker', unsupported.constant(7));
  unsupported.value({ kind: 'random' });
  unsupported.delay(1);
  session.add([unsupported.instruction(6, 0)]);
  stats = session.emitStats;
  assert.equal(stats.blocks, 3, 'a rejected body has no instruction to aggregate');
  assert.equal(stats.operations, expected.operations);

  session.remove([2]);
  stats = session.emitStats;
  assert.equal(stats.blocks, 2);
  assert(stats.operations < expected.operations);

  session.updateDelays(new Map([[0, { counter: 1, cycles: 20 }]]));
  assert.equal(session.emitStats.blocks, 2);

  session.clear();
  assert.equal(session.emitStats.blocks, 0);
  assert.equal(session.emitStats.worst, null);
});

test('incremental sharing leaves unrelated physical groups untouched', () => {
  const session = compileDirectJit.createSession(
    { ...binding, shardSize: 1 },
    compileDirectJit.createCache(),
  );
  const keyA = shareKey({ offset: 0xa0 });
  const keyB = shareKey({ offset: 0xa2 });
  const block = (pc, state, value, share) => {
    const b = builder();
    b.write(state, b.constant(value));
    b.delay(1);
    return withShare(b.instruction(pc, pc), share);
  };

  const firstSources = captureFactories(() =>
    session.add([block(0, 'x', 11, keyA), block(2, 'x', 11, keyA), block(4, 'y', 22, keyB)]),
  );
  const sharedSources = firstSources.filter((source) => /function stepShared\d+/.test(source));
  assert.equal(sharedSources.length, 1, 'only the complete A group emits a body');
  const groupA = /function (stepShared\d+)/.exec(sharedSources[0])[1];
  let stats = session.stats();
  assert.equal(stats.sharedBodies, 1);
  assert.equal(stats.sharedRoutes, 2);
  assert.equal(stats.shards, 1);
  assert.equal(stats.shareRejected.single, 1, 'the lone B candidate is still single');

  const secondSources = captureFactories(() => session.add([block(6, 'y', 22, keyB)]));
  const newSharedSources = secondSources.filter((source) => /function stepShared\d+/.test(source));
  assert.equal(newSharedSources.length, 1, 'only B emits a newly completed body');
  const groupB = /function (stepShared\d+)/.exec(newSharedSources[0])[1];
  assert.notEqual(groupB, groupA, 'group A was not re-emitted');
  stats = session.stats();
  assert.equal(stats.sharedBodies, 2);
  assert.equal(stats.sharedRoutes, 4);
  assert.equal(stats.shards, 0);
  assert.equal(stats.shareGroups, 2);

  const thirdSources = captureFactories(() => session.add([block(8, 'x', 11, keyA)]));
  assert.equal(
    thirdSources.filter((source) => /function stepShared\d+/.test(source)).length,
    0,
    'a later A route reuses both existing shared groups',
  );
  stats = session.stats();
  assert.equal(stats.sharedBodies, 2);
  assert.equal(stats.sharedRoutes, 5);
  assert.equal(stats.shareGroups, 2);
  assert.equal(stats.shareRejected.single, 1, 'unaffected rejection history stays intact');

  const a = frame(session, [0, 0, 0, true, 0, 0]);
  assert.equal(session.run(a, 1), 'deadline');
  assert.equal(a.states[1], 11);
  const b = frame(session, [6, 0, 0, true, 0, 0]);
  assert.equal(session.run(b, 1), 'deadline');
  assert.equal(b.states[2], 22);
});

/** Multiple memory banks plus optional directMetrics for optimized route tests. */
function bankFrame(program, states, banks, metrics = false) {
  const memories = banks.map((bytes) => Uint8Array.from(bytes));
  const f = {
    states: [...states],
    memories,
    memoryViews: memories.map(
      (bank) => new DataView(bank.buffer, bank.byteOffset, bank.byteLength),
    ),
    stateDirty: new Array(Math.ceil(states.length / 32)).fill(0),
    memoryDirty: new Array(Math.ceil(memories.length / 32)).fill(0),
    time: 0,
    due: 0,
    resume: 0,
    locals: new Array(program.localCount),
  };
  if (metrics) f.directMetrics = { spanRuns: 0, loopRounds: 0 };
  return f;
}

/** Register-clean instruction: a fixed positive elapse and no other effect. */
function nopInstruction(pc, nextPc, duration) {
  const b = builder();
  b.delay(duration);
  return b.instruction(pc, nextPc);
}

/** Prefix instruction that publishes one scalar before its fixed elapse. */
function markerInstruction(pc, nextPc, value, duration) {
  const b = builder();
  b.write('marker', b.constant(value));
  b.delay(duration);
  return b.instruction(pc, nextPc);
}

/** Terminal instruction with a normal store at its own start time. */
function storeInstruction(pc, nextPc, value, duration) {
  const b = builder();
  b.write('x', b.constant(value));
  b.delay(duration);
  return b.instruction(pc, nextPc);
}

function spanMarked(instruction, pcs) {
  return { ...instruction, span: { pcs } };
}

/** Minimal memory/length binding used by the span and loop proofs. */
function optimizedBinding(overrides = {}) {
  return {
    ...binding,
    memories: new Map([
      ['ram', 0],
      ['iram', 1],
      ['psw', 2],
    ]),
    memoryLengths: new Map([
      ['ram', 16],
      ['iram', 256],
      ['psw', 1],
    ]),
    ...overrides,
  };
}

function sessionWith(instructions, settings, cache = compileDirectJit.createCache()) {
  const session = compileDirectJit.createSession(settings, cache);
  session.add(instructions);
  return session;
}

function sameObservable(left, right) {
  assert.deepEqual(left.states, right.states);
  assert.deepEqual(
    left.memories.map((bank) => [...bank]),
    right.memories.map((bank) => [...bank]),
  );
  assert.deepEqual(left.stateDirty, right.stateDirty);
  assert.deepEqual(left.memoryDirty, right.memoryDirty);
  assert.equal(left.time, right.time);
  assert.equal(left.due, right.due);
  assert.equal(left.resume, right.resume);
}

test('a marked span fuses a pure prefix before the terminal write and falls back at its start', () => {
  const settings = optimizedBinding();
  const members = [nopInstruction(0, 2, 2), nopInstruction(2, 4, 2), storeInstruction(4, 6, 42, 5)];
  const marked = [spanMarked(members[0], [0, 2, 4]), members[1], members[2]];
  const session = sessionWith(marked, settings);
  assert.equal(session.stats().spansInstalled, 1);
  assert.equal(session.stats().spansRejected, 0);

  const fused = bankFrame(session, [0, 1, 0, true, 0, 0], [[0]], true);
  assert.equal(session.run(fused, 5), 'deadline');
  assert.equal(fused.states[1], 42, 'terminal prefix is visible before its elapse');
  assert.equal(fused.time, 5);
  assert.equal(fused.directMetrics.spanRuns, 1);
  assert.equal(session.stats().spanRuns, 1);

  const plain = sessionWith(members, settings);
  const reference = bankFrame(plain, [0, 1, 0, true, 0, 0], [[0]], true);
  assert.equal(plain.run(reference, 5), 'deadline');
  sameObservable(fused, reference);

  // The terminal starts exactly at the deadline: the fused route must not run it.
  const boundary = bankFrame(session, [0, 1, 0, true, 0, 0], [[0]], true);
  assert.equal(session.run(boundary, 4), 'deadline');
  assert.equal(boundary.states[1], 1, 'the terminal write did not run');
  assert.equal(boundary.time, 4);
  assert.equal(boundary.directMetrics.spanRuns, 0);
  const boundaryReference = bankFrame(plain, [0, 1, 0, true, 0, 0], [[0]], true);
  assert.equal(plain.run(boundaryReference, 4), 'deadline');
  sameObservable(boundary, boundaryReference);
  assert.equal(session.stats().spanRuns, 1);
});

test('a span terminal must be a non-isolated, non-stop ordinary write', () => {
  const settings = optimizedBinding();

  const looping = builder();
  const no = looping.constant(false);
  looping.operations.push({
    kind: 'while',
    test: { body: { operations: [{ kind: 'yield', value: no }] } },
    body: { operations: [] },
  });
  looping.write('y', looping.constant(1));
  looping.delay(0);
  const isolatedTerminal = looping.instruction(2, 4);

  const isolatedSpan = sessionWith(
    [spanMarked(nopInstruction(0, 2, 2), [0, 2]), isolatedTerminal],
    settings,
  );
  assert.equal(isolatedSpan.stats().spansInstalled, 0);
  assert.equal(isolatedSpan.stats().spansRejected, 1, 'an isolated terminal is rejected');
  const isolatedPlain = sessionWith([nopInstruction(0, 2, 2), isolatedTerminal], settings);
  const isolatedFrame = bankFrame(isolatedSpan, [0, 1, 0, true, 0, 0], [[0]], true);
  const isolatedReference = bankFrame(isolatedPlain, [0, 1, 0, true, 0, 0], [[0]], true);
  assert.equal(
    isolatedSpan.run(isolatedFrame, 5),
    isolatedPlain.run(isolatedReference, 5),
    'the normal route still executes after rejection',
  );
  sameObservable(isolatedFrame, isolatedReference);
  assert.equal(isolatedFrame.directMetrics.spanRuns, 0);

  const readOnlySpan = sessionWith(
    [spanMarked(nopInstruction(0, 2, 2), [0, 2]), nopInstruction(2, 4, 1)],
    settings,
  );
  assert.equal(readOnlySpan.stats().spansInstalled, 0);
  assert.equal(readOnlySpan.stats().spansRejected, 1, 'a read-only terminal is rejected');

  const accepted = sessionWith(
    [spanMarked(nopInstruction(0, 2, 2), [0, 2]), storeInstruction(2, 4, 42, 5)],
    settings,
  );
  assert.equal(accepted.stats().spansInstalled, 1);
  assert.equal(accepted.stats().spansRejected, 0);
  const fused = bankFrame(accepted, [0, 1, 0, true, 0, 0], [[0]], true);
  assert.equal(accepted.run(fused, 3), 'deadline');
  assert.equal(fused.states[1], 42, 'the terminal write ran on the fused path');
  assert.equal(fused.directMetrics.spanRuns, 1);
});

test('a deadline in the middle of a span prefix leaves the terminal unwritten', () => {
  const settings = optimizedBinding();
  const members = [nopInstruction(0, 2, 2), nopInstruction(2, 4, 2), storeInstruction(4, 6, 42, 5)];
  const session = sessionWith(
    [spanMarked(members[0], [0, 2, 4]), members[1], members[2]],
    settings,
  );
  const plain = sessionWith(members, settings);

  for (const deadline of [1, 2, 3, 4]) {
    const fused = bankFrame(session, [0, 1, 0, true, 0, 0], [[0]], true);
    const reference = bankFrame(plain, [0, 1, 0, true, 0, 0], [[0]], true);
    assert.equal(session.run(fused, deadline), 'deadline');
    assert.equal(plain.run(reference, deadline), 'deadline');
    assert.equal(fused.states[1], 1, `terminal stays unwritten at ${deadline}`);
    sameObservable(fused, reference);
  }
  assert.equal(session.stats().spanRuns, 0);
});

test('a dynamic observer on a prefix write falls back to the normal start step', () => {
  const settings = optimizedBinding();
  const members = [markerInstruction(0, 2, 7, 2), storeInstruction(2, 4, 42, 5)];
  const session = sessionWith([spanMarked(members[0], [0, 2]), members[1]], settings);
  const plain = sessionWith(members, settings);

  const fused = bankFrame(session, [0, 1, 0, true, 0, 0], [[0]], true);
  const reference = bankFrame(plain, [0, 1, 0, true, 0, 0], [[0]], true);
  const observer = 1 << 5; // marker slot
  fused.blockedStates = [observer];
  reference.blockedStates = [observer];
  assert.equal(session.run(fused, 10), 'invalidated');
  assert.equal(plain.run(reference, 10), 'invalidated');
  assert.equal(fused.states[5], 7, 'the prefix write still happened normally');
  assert.equal(fused.directMetrics.spanRuns, 0);
  sameObservable(fused, reference);
});

test('a service horizon shorter than the host deadline bounds span admission strictly', () => {
  const settings = optimizedBinding({ directTiming: { elapsed: 4, deadline: 5 } });
  const members = [nopInstruction(0, 2, 2), nopInstruction(2, 4, 2), storeInstruction(4, 6, 42, 5)];
  const session = sessionWith(
    [spanMarked(members[0], [0, 2, 4]), members[1], members[2]],
    settings,
  );

  // Elapsed 0 / deadline 4: terminal start equals H, so the strict comparison rejects.
  const short = bankFrame(session, [0, 1, 0, true, 0, 4], [[0]], true);
  assert.equal(session.run(short, 6), 'deadline');
  assert.equal(short.directMetrics.spanRuns, 0);
  assert.equal(short.states[1], 42, 'the unfused host path still reaches the terminal');

  // Elapsed 0 / deadline 5: prefix end (4) is strictly below the service horizon.
  const admitted = bankFrame(session, [0, 1, 0, true, 0, 5], [[0]], true);
  assert.equal(session.run(admitted, 6), 'deadline');
  assert.equal(admitted.directMetrics.spanRuns, 1);
  assert.equal(admitted.states[1], 42);
  assert.equal(admitted.time, 6);
  assert.equal(session.stats().spanRuns, 1);

  // Elapsed 2 / deadline 5 leaves 3 ps from the current time, below the 4 ps prefix.
  const tighter = bankFrame(session, [0, 1, 0, true, 2, 5], [[0]], true);
  assert.equal(session.run(tighter, 6), 'deadline');
  assert.equal(tighter.directMetrics.spanRuns, 0);

  // Malformed timing state disables admission and keeps the normal path exact.
  const invalid = bankFrame(session, [0, 1, 0, true, -1, 5], [[0]], true);
  assert.equal(session.run(invalid, 6), 'deadline');
  assert.equal(invalid.directMetrics.spanRuns, 0);
  assert.equal(invalid.states[1], 42);
});

/** DJNZ-shaped body: load counter, (r - 1) & 255, store, conditional self jump, elapse. */
function decrementInstruction(pc, nextPc, memory, address, duration) {
  const b = builder();
  let offset;
  if (address.kind === 'constant') {
    offset = b.constant(address.offset);
  } else {
    const selector = b.value({
      kind: 'load8',
      memory: { kind: 'memory', name: address.memory },
      offset: b.constant(address.offset),
    });
    offset = b.binary('bitAnd', selector, b.constant(address.mask));
    offset = b.binary('bitOr', offset, b.constant(address.bits));
  }
  const counter = b.value({ kind: 'load8', memory: { kind: 'memory', name: memory }, offset });
  const decremented = b.binary('subtract', counter, b.constant(1));
  const next = b.binary('bitAnd', decremented, b.constant(255));
  b.operations.push({
    kind: 'store8',
    memory: { kind: 'memory', name: memory },
    offset,
    value: next,
  });
  const test = b.binary('notEqual', next, b.constant(0));
  b.operations.push({
    kind: 'if',
    condition: test,
    yes: {
      operations: [
        {
          kind: 'redirect',
          target: b.constant(pc),
          delay: b.constant(duration),
        },
      ],
    },
  });
  b.delay(duration);
  return b.instruction(pc, nextPc);
}

function loopMarked(instruction, loop) {
  return { ...instruction, loop };
}

/** SJMP $-shaped body: an unconditional self redirect with a fixed duration. */
function spinInstruction(pc, nextPc, duration) {
  const b = builder();
  b.operations.push({
    kind: 'redirect',
    target: b.constant(pc),
    delay: b.constant(duration),
  });
  return b.instruction(pc, nextPc);
}

test('decrement8 folding reaches the boundary round for every counter value', () => {
  const settings = optimizedBinding();
  const instruction = decrementInstruction(0, 2, 'iram', { kind: 'constant', offset: 5 }, 10);
  const session = sessionWith(
    [
      loopMarked(instruction, {
        kind: 'decrement8',
        memory: 'iram',
        address: { kind: 'constant', offset: 5 },
      }),
    ],
    settings,
  );
  assert.equal(session.stats().loopsInstalled, 1);
  assert.equal(session.stats().loopsRejected, 0);
  let folded = 0;
  for (const [counter, rounds] of [
    [0, 255],
    [1, 0],
    [2, 1],
    [255, 254],
  ]) {
    const iram = new Array(256).fill(0);
    iram[5] = counter;
    const f = bankFrame(session, [0, 1, 0, true, 0, 0], [[0], iram, [0]], true);
    assert.equal(session.run(f, 1_000_000), 'untranslated');
    assert.equal(f.memories[1][5], 0, `counter ${counter} exits at zero`);
    assert.equal(f.states[0], 2, `counter ${counter} reaches the fallthrough PC`);
    assert.equal(f.time, (rounds + 1) * 10, `counter ${counter} executes every round`);
    assert.equal(f.directMetrics.loopRounds, rounds);
    assert.equal(f.due, f.time);
    folded += rounds;
  }
  assert.equal(session.stats().loopRounds, folded);
});

test('maskedByte decrement8 addresses follow the selector byte across register groups', () => {
  const settings = optimizedBinding();
  const address = { kind: 'maskedByte', memory: 'psw', offset: 0, mask: 0x18, bits: 3 };
  const instruction = decrementInstruction(0, 2, 'iram', address, 7);
  const session = sessionWith(
    [loopMarked(instruction, { kind: 'decrement8', memory: 'iram', address })],
    settings,
  );
  let folded = 0;
  for (const [selector, counter, rounds] of [
    [0x00, 0, 255],
    [0x08, 2, 1],
    [0x10, 1, 0],
    [0x18, 255, 254],
  ]) {
    const target = (selector & 0x18) | 3;
    const iram = new Array(256).fill(0);
    iram[target] = counter;
    const f = bankFrame(session, [0, 1, 0, true, 0, 0], [[0], iram, [selector]], true);
    assert.equal(session.run(f, 1_000_000), 'untranslated');
    assert.equal(f.memories[1][target], 0, `selector ${selector} exits at zero`);
    assert.equal(f.states[0], 2);
    assert.equal(f.time, (rounds + 1) * 7);
    assert.equal(f.directMetrics.loopRounds, rounds);
    folded += rounds;
  }
  assert.equal(session.stats().loopRounds, folded);
});

test('spin folding stops one picosecond before the deadline with a normal boundary round', () => {
  const instruction = spinInstruction(0, 1, 10);
  const session = sessionWith([loopMarked(instruction, { kind: 'spin' })], binding);
  assert.equal(session.stats().loopsInstalled, 1);

  const exact = bankFrame(session, [0, 0, 0, true, 0, 0], [[0, 0, 0]], true);
  assert.equal(session.run(exact, 10), 'deadline');
  assert.equal(exact.time, 10);
  assert.equal(exact.states[0], 0);
  assert.equal(exact.directMetrics.loopRounds, 0);

  const almost = bankFrame(session, [0, 0, 0, true, 0, 0], [[0, 0, 0]], true);
  assert.equal(session.run(almost, 11), 'deadline');
  assert.equal(almost.time, 11);
  assert.equal(almost.states[0], 0);
  assert.equal(almost.directMetrics.loopRounds, 1);

  const long = bankFrame(session, [0, 0, 0, true, 0, 0], [[0, 0, 0]], true);
  assert.equal(session.run(long, 100), 'deadline');
  assert.equal(long.time, 100);
  assert.equal(long.directMetrics.loopRounds, 9);
  assert.equal(session.stats().loopRounds, 10);
});

function timedSpinInstruction(tail) {
  const b = builder();
  b.write('pc', b.constant(0));
  b.delay(10);
  tail?.(b);
  return b.instruction(0, 0);
}

test('spin folding accounts for each completed tail across deadlines and resumes', () => {
  const instruction = timedSpinInstruction((b) => {
    b.write('offset', b.binary('add', b.read('offset'), b.constant(10)));
  });
  const settings = optimizedBinding({ directTiming: { elapsed: 4, deadline: 5 } });
  const ordinary = sessionWith([instruction], settings);
  const marked = sessionWith([loopMarked(instruction, { kind: 'spin' })], settings);
  assert.equal(marked.stats().loopsInstalled, 1);

  // Each step gives the deadline, expected accumulator, and cumulative folded rounds.
  const cases = [
    { name: 'zero elapsed', elapsed: 0, service: 100, steps: [[55, 50, 5]] },
    { name: 'nonzero elapsed', elapsed: 5, service: 100, steps: [[55, 55, 5]] },
    { name: 'zero elapsed without service', elapsed: 0, service: 0, steps: [[55, 50, 5]] },
    { name: 'nonzero elapsed without service', elapsed: 5, service: 0, steps: [[55, 55, 5]] },
    { name: 'event-only service', elapsed: 0, service: 1e15, steps: [[55, 50, 5]] },
    { name: 'just settled', time: 100, elapsed: 0, service: 100, steps: [[155, 50, 5]] },
    { name: 'deadline equals service', elapsed: 0, service: 100, steps: [[100, 90, 9]] },
    {
      name: 'deadline equals service with elapsed',
      elapsed: 5,
      service: 100,
      steps: [[95, 95, 9]],
    },
    { name: 'deadline equals start', elapsed: 5, service: 100, steps: [[0, 5, 0]] },
    {
      name: 'resume then fold again',
      elapsed: 0,
      service: 1000,
      steps: [
        [55, 50, 5],
        [155, 150, 14],
      ],
    },
    {
      name: 'deadline equals due with elapsed',
      elapsed: 5,
      service: 1000,
      steps: [
        [55, 55, 5],
        [60, 55, 5],
      ],
    },
    {
      name: 'deadline equals due before resuming',
      elapsed: 0,
      service: 1000,
      steps: [
        [55, 50, 5],
        [60, 50, 5],
        [61, 60, 5],
      ],
    },
  ];
  for (const { name, time = 0, elapsed, service, steps } of cases) {
    const states = [0, 0, 0, false, elapsed, service];
    const reference = bankFrame(ordinary, states, [[0]], true);
    const folded = bankFrame(marked, states, [[0]], true);
    reference.time = reference.due = folded.time = folded.due = time;
    for (const [deadline, expectedElapsed, expectedRounds] of steps) {
      const step = `${name} at ${deadline} ps`;
      assert.equal(ordinary.run(reference, deadline), 'deadline', step);
      assert.equal(marked.run(folded, deadline), 'deadline', step);
      assert.equal(folded.states[4], expectedElapsed, step);
      assert.equal(folded.directMetrics.loopRounds, expectedRounds, step);
      assert.equal(reference.directMetrics.loopRounds, 0, step);
      sameObservable(folded, reference);
    }
  }
});

test('spin folding only combines time writes proven equivalent to the ordinary tail', () => {
  const settings = optimizedBinding({ directTiming: { elapsed: 4, deadline: 5 } });
  for (const [name, tail, installed, expectedElapsed] of [
    ['empty tail', undefined, 1, 5],
    ['constant write', (b) => b.write('offset', b.constant(0)), 0, 0],
    [
      'different increment',
      (b) => b.write('offset', b.binary('add', b.read('offset'), b.constant(1))),
      0,
      10,
    ],
  ]) {
    const instruction = timedSpinInstruction(tail);
    const ordinary = sessionWith([instruction], settings);
    const marked = sessionWith([loopMarked(instruction, { kind: 'spin' })], settings);
    assert.equal(marked.stats().loopsInstalled, installed, name);
    assert.equal(marked.stats().loopsRejected, 1 - installed, name);

    const states = [0, 0, 0, false, 5, 100];
    const reference = bankFrame(ordinary, states, [[0]], true);
    const folded = bankFrame(marked, states, [[0]], true);
    assert.equal(ordinary.run(reference, 55), 'deadline', name);
    assert.equal(marked.run(folded, 55), 'deadline', name);
    assert.equal(folded.states[4], expectedElapsed, name);
    assert.equal(folded.directMetrics.loopRounds, installed * 5, name);
    sameObservable(folded, reference);
  }
});

test('spin folding leaves observed accumulator writes on the ordinary path from zero', () => {
  const instruction = timedSpinInstruction((b) => {
    b.write('offset', b.binary('add', b.constant(10), b.read('offset')));
  });
  const settings = optimizedBinding({ directTiming: { elapsed: 4, deadline: 5 } });
  const ordinary = sessionWith([instruction], settings);
  const marked = sessionWith([loopMarked(instruction, { kind: 'spin' })], settings);
  assert.equal(marked.stats().loopsInstalled, 1);

  const states = [0, 0, 0, false, 0, 100];
  const reference = bankFrame(ordinary, states, [[0]], true);
  const folded = bankFrame(marked, states, [[0]], true);
  reference.blockedStates = folded.blockedStates = [1 << 4];
  assert.equal(marked.run(folded, 55), ordinary.run(reference, 55));
  assert.equal(folded.states[4], 10);
  assert.equal(folded.directMetrics.loopRounds, 0);
  sameObservable(folded, reference);
});

/** Zero-argument pure bool guard reading the `flag` state. */
function blockedGuard() {
  return {
    kind: 'function',
    name: 'blocked',
    pure: true,
    params: [],
    returns: { kind: 'bool' },
    body: {
      operations: [
        {
          kind: 'read',
          result: 0,
          type: { kind: 'bool' },
          resource: 'state',
          name: 'flag',
        },
        { kind: 'returnValue', value: 0 },
      ],
    },
  };
}

test('loop folding maintains the service accumulator and honours the blocked guard', () => {
  const b = builder();
  const offset = b.constant(5);
  const counter = b.value({ kind: 'load8', memory: { kind: 'memory', name: 'iram' }, offset });
  const next = b.binary('bitAnd', b.binary('subtract', counter, b.constant(1)), b.constant(255));
  b.operations.push({
    kind: 'store8',
    memory: { kind: 'memory', name: 'iram' },
    offset,
    value: next,
  });
  const test = b.binary('notEqual', next, b.constant(0));
  b.operations.push({
    kind: 'if',
    condition: test,
    yes: {
      operations: [{ kind: 'write', resource: 'state', name: 'pc', value: b.constant(0) }],
    },
  });
  b.delay(7);
  // Device tick tail: account one round in the service accumulator after the elapse.
  const elapsed = b.binary('add', b.read('offset'), b.constant(7));
  b.write('offset', elapsed);
  const instruction = b.instruction(0, 2);
  const settings = optimizedBinding({
    functions: new Map([['blocked', blockedGuard()]]),
    directTiming: { elapsed: 4, deadline: 5, blocked: 'blocked' },
  });
  const session = sessionWith(
    [
      loopMarked(instruction, {
        kind: 'decrement8',
        memory: 'iram',
        address: { kind: 'constant', offset: 5 },
      }),
    ],
    settings,
  );
  assert.equal(session.stats().loopsInstalled, 1);

  const iram = new Array(256).fill(0);
  iram[5] = 2;
  const folded = bankFrame(session, [0, 1, 0, false, 100, 10_000], [[0], iram, [0]], true);
  assert.equal(session.run(folded, 1_000_000), 'untranslated');
  assert.equal(folded.states[4], 114, 'folded rounds and the boundary tail both accrue');
  assert.equal(folded.time, 14);
  assert.equal(folded.directMetrics.loopRounds, 1);

  iram[5] = 2;
  const blocked = bankFrame(session, [0, 1, 0, true, 100, 10_000], [[0], iram, [0]], true);
  assert.equal(session.run(blocked, 1_000_000), 'untranslated');
  assert.equal(blocked.states[4], 114, 'the normal path reaches the same accumulator value');
  assert.equal(blocked.time, 14);
  assert.equal(blocked.directMetrics.loopRounds, 0);
});

test('optimized routes never require frame metrics and retire when a marker disappears', () => {
  const spin = spinInstruction(0, 1, 10);
  const session = sessionWith([loopMarked(spin, { kind: 'spin' })], binding);
  const first = bankFrame(session, [0, 0, 0, true, 0, 0], [[0, 0, 0]]);
  assert.equal(session.run(first, 100), 'deadline');
  assert.equal(session.stats().loopRounds, 9);

  // Re-submitting the start without the loop marker retires the wrapper but keeps the body.
  session.add([spin]);
  const second = bankFrame(session, [0, 0, 0, true, 0, 0], [[0, 0, 0]]);
  assert.equal(session.run(second, 11), 'deadline');
  assert.equal(second.time, 11, 'the ordinary one-round instruction reached the deadline');
  assert.equal(session.stats().loopRounds, 9, 'no rounds were folded after removal');
});

test('replacing a span member rebuilds the fused route over the new terminal body', () => {
  const settings = optimizedBinding({ shardSize: 1 });
  const session = sessionWith(
    [spanMarked(nopInstruction(0, 2, 2), [0, 2]), storeInstruction(2, 4, 42, 5)],
    settings,
  );
  assert.equal(session.stats().spansInstalled, 1);
  session.add([storeInstruction(2, 4, 99, 5)]);
  const f = bankFrame(session, [0, 1, 0, true, 0, 0], [[0]], true);
  assert.equal(session.run(f, 3), 'deadline');
  assert.equal(f.states[1], 99, 'the replacement terminal body ran');
  assert.equal(f.directMetrics.spanRuns, 1);
  assert.equal(session.stats().spansInstalled, 1);
  assert.equal(session.stats().spanRuns, 1);
});

test('a shared route or a loop marker prevents the conflicting optimization', () => {
  const share = shareKey();
  const shared = compileDirectJit.createSession(
    { ...binding, shardSize: 1 },
    compileDirectJit.createCache(),
  );
  shared.add([
    { ...sharedIncrement(0, 2, share), span: { pcs: [0, 2] } },
    sharedIncrement(2, 4, share),
  ]);
  const stats = shared.stats();
  assert.equal(stats.spansInstalled, 0);
  assert(stats.spansRejected >= 1);
  assert(stats.shareGroups >= 1);
});

test('malformed and unprovable markers keep normal execution and count rejections', () => {
  const settings = optimizedBinding();

  const malformedSpan = sessionWith(
    [{ ...nopInstruction(0, 2, 2), span: { pcs: [0, 0] } }, storeInstruction(2, 4, 5, 1)],
    settings,
  );
  assert.equal(malformedSpan.stats().spansInstalled, 0);
  assert.equal(malformedSpan.stats().spansRejected, 1);
  const malformedFrame = bankFrame(malformedSpan, [0, 1, 0, true, 0, 0], [[0]], true);
  assert.equal(malformedSpan.run(malformedFrame, 10), 'untranslated');
  assert.equal(malformedFrame.states[1], 5);
  assert.equal(malformedFrame.directMetrics.spanRuns, 0);

  const nonContiguous = sessionWith(
    [spanMarked(nopInstruction(0, 4, 2), [0, 2]), nopInstruction(2, 6, 2)],
    settings,
  );
  assert.equal(nonContiguous.stats().spansRejected, 1);
  assert.equal(nonContiguous.stats().spansInstalled, 0);

  const missingMember = sessionWith([spanMarked(nopInstruction(0, 2, 2), [0, 2])], settings);
  assert.equal(missingMember.stats().spansRejected, 1);
  // Adding the missing terminal member re-evaluates the persisted marker.
  missingMember.add([storeInstruction(2, 4, 9, 1)]);
  assert.equal(missingMember.stats().spansInstalled, 1);

  const codeWriteSettings = optimizedBinding({ codeMemories: new Set(['iram']) });
  const codeWrite = builder();
  codeWrite.operations.push({
    kind: 'store8',
    memory: { kind: 'memory', name: 'iram' },
    offset: codeWrite.constant(1),
    value: codeWrite.constant(9),
  });
  codeWrite.delay(2);
  const codeWriteSpan = sessionWith(
    [spanMarked(codeWrite.instruction(0, 2), [0, 2]), storeInstruction(2, 4, 8, 1)],
    codeWriteSettings,
  );
  assert.equal(codeWriteSpan.stats().spansRejected, 1);
  assert.equal(codeWriteSpan.stats().spansInstalled, 0);

  const delayed = optimizedBinding({
    delayLoops: new Map([[0, { counter: 1, cycles: 5 }]]),
  });
  const loopInstruction = decrementInstruction(0, 2, 'iram', { kind: 'constant', offset: 5 }, 10);
  const loopWithDelay = sessionWith(
    [
      loopMarked(loopInstruction, {
        kind: 'decrement8',
        memory: 'iram',
        address: { kind: 'constant', offset: 5 },
      }),
    ],
    delayed,
  );
  assert.equal(loopWithDelay.stats().loopsInstalled, 0);
  assert.equal(loopWithDelay.stats().loopsRejected, 1);

  const codeCounter = sessionWith(
    [
      loopMarked(loopInstruction, {
        kind: 'decrement8',
        memory: 'iram',
        address: { kind: 'constant', offset: 5 },
      }),
    ],
    codeWriteSettings,
  );
  assert.equal(codeCounter.stats().loopsRejected, 1);

  const dynamic = builder();
  const dynamicOffset = dynamic.read('x');
  const dynamicLoad = dynamic.value({
    kind: 'load8',
    memory: { kind: 'memory', name: 'iram' },
    offset: dynamicOffset,
  });
  const dynamicNext = dynamic.binary(
    'bitAnd',
    dynamic.binary('subtract', dynamicLoad, dynamic.constant(1)),
    dynamic.constant(255),
  );
  dynamic.operations.push({
    kind: 'store8',
    memory: { kind: 'memory', name: 'iram' },
    offset: dynamicOffset,
    value: dynamicNext,
  });
  const dynamicTest = dynamic.binary('notEqual', dynamicNext, dynamic.constant(0));
  dynamic.operations.push({
    kind: 'if',
    condition: dynamicTest,
    yes: {
      operations: [{ kind: 'redirect', target: dynamic.constant(0), delay: dynamic.constant(10) }],
    },
  });
  dynamic.delay(10);
  const dynamicLoop = sessionWith(
    [
      loopMarked(dynamic.instruction(0, 2), {
        kind: 'decrement8',
        memory: 'iram',
        address: { kind: 'constant', offset: 5 },
      }),
    ],
    settings,
  );
  assert.equal(dynamicLoop.stats().loopsRejected, 1);

  const both = sessionWith(
    [
      {
        ...nopInstruction(0, 2, 2),
        span: { pcs: [0, 2] },
        loop: { kind: 'spin' },
      },
      storeInstruction(2, 4, 1, 1),
    ],
    settings,
  );
  assert.equal(both.stats().spansRejected, 1);
  assert.equal(both.stats().loopsRejected, 1);
});

/** A pure zero-argument scalar helper whose constant changes the emitted function body. */
function numberHelper(delta) {
  return {
    kind: 'function',
    name: 'helper',
    pure: true,
    params: [],
    returns: { kind: 'number' },
    body: {
      operations: [
        {
          kind: 'constant',
          result: 0,
          type: { kind: 'number' },
          constant: { kind: 'number', value: delta },
        },
        { kind: 'returnValue', value: 0 },
      ],
    },
  };
}

function callHelperBlock() {
  const b = builder();
  const value = b.value({ kind: 'callValue', name: 'helper', pure: true, args: [] });
  b.write('x', value);
  b.delay(1);
  return b.instruction(0, 2);
}

test('artifact cache reuses structurally equal instruction templates across sessions', () => {
  const artifact = compileDirectJit.createArtifactCache();
  const settings = { ...binding, shardSize: 4 };
  const reordered = {
    ...settings,
    states: new Map([...binding.states].reverse()),
  };
  const first = compileDirectJit.createSession(settings, compileDirectJit.createCache(), artifact);
  first.add([directBlock(0, 2, 11), directBlock(2, 0, 22)]);
  let stats = compileDirectJit.artifactCacheStats(artifact);
  assert.equal(stats.compiledInstructions, 2);
  assert.equal(stats.reusedInstructions, 0);

  const second = compileDirectJit.createSession(
    reordered,
    compileDirectJit.createCache(),
    artifact,
  );
  const beforeSecond = second.stats();
  second.add([directBlock(0, 2, 11), directBlock(2, 0, 22)]);
  const reused = compileDirectJit.artifactCacheStats(artifact);
  assert.equal(reused.compiledInstructions, 2, 'no second emission for equal templates');
  assert.equal(reused.reusedInstructions, 2);
  const secondStats = second.stats();
  assert.equal(secondStats.artifactInstructionHits, 2);
  assert.equal(secondStats.artifactInstructionMisses, 0);
  assert.equal(secondStats.compiledBlocks, beforeSecond.compiledBlocks, 'hits emit no body');
  assert.equal(secondStats.bodyBytes, beforeSecond.bodyBytes, 'hits add no source characters');
  assert.equal(secondStats.reusedBlocks, beforeSecond.reusedBlocks + 2);

  const a = frame(first, [0, 0, 0, true, 0, 0]);
  const b = frame(second, [0, 0, 0, true, 0, 0]);
  assert.equal(first.run(a, 1), 'deadline');
  assert.equal(second.run(b, 1), 'deadline');
  assert.deepEqual(a.states, b.states);
  assert.deepEqual(
    a.memories.map((bank) => [...bank]),
    b.memories.map((bank) => [...bank]),
  );
  assert.equal(a.time, b.time);
  assert.notEqual(a.states, b.states, 'frames are never shared');
  assert.notEqual(a.stateDirty, b.stateDirty);

  const helperArtifact = compileDirectJit.createArtifactCache();
  const helperOne = compileDirectJit.createSession(
    { ...binding, functions: new Map([['helper', numberHelper(3)]]) },
    compileDirectJit.createCache(),
    helperArtifact,
  );
  helperOne.add([callHelperBlock()]);
  const helperTwo = compileDirectJit.createSession(
    { ...binding, functions: new Map([['helper', numberHelper(3)]]) },
    compileDirectJit.createCache(),
    helperArtifact,
  );
  helperTwo.add([callHelperBlock()]);
  assert.equal(helperTwo.stats().artifactInstructionHits, 1);
  const helperFrame = frame(helperTwo, [0, 0, 0, true, 0, 0]);
  assert.equal(helperTwo.run(helperFrame, 1), 'deadline');
  assert.equal(helperFrame.states[1], 3, 'the shared pure helper keeps its captured IR');
});

test('artifact instruction keys reject every slot, IR, delay, value and mask difference', () => {
  const probe = (
    label,
    baseInstruction,
    baseSettings,
    candidate,
    candidateSettings = baseSettings,
  ) => {
    const artifact = compileDirectJit.createArtifactCache();
    const warm = compileDirectJit.createSession(
      baseSettings,
      compileDirectJit.createCache(),
      artifact,
    );
    warm.add([baseInstruction]);
    const before = compileDirectJit.artifactCacheStats(artifact);
    assert(before.compiledInstructions > 0, `${label}: base emitted a template`);
    const session = compileDirectJit.createSession(
      candidateSettings,
      compileDirectJit.createCache(),
      artifact,
    );
    session.add([candidate]);
    const after = compileDirectJit.artifactCacheStats(artifact);
    assert.equal(after.reusedInstructions, before.reusedInstructions, `${label}: no hit`);
    assert.equal(session.stats().artifactInstructionHits, 0, `${label}: session miss`);
    assert.equal(after.compiledInstructions, before.compiledInstructions + 1, `${label}: emitted`);
  };

  probe('binding slot', directBlock(0, 2, 7), binding, directBlock(0, 2, 7), {
    ...binding,
    states: new Map([...binding.states, ['x', 8]]),
  });
  probe(
    'function body',
    callHelperBlock(),
    { ...binding, functions: new Map([['helper', numberHelper(1)]]) },
    callHelperBlock(),
    { ...binding, functions: new Map([['helper', numberHelper(2)]]) },
  );
  probe('body constant', directBlock(0, 2, 7), binding, directBlock(0, 2, 8));
  probe(
    'delay fingerprint',
    directBlock(0, 2, 7),
    { ...binding, delayLoops: new Map([[0, { counter: 1, cycles: 5 }]]) },
    directBlock(0, 2, 7),
    { ...binding, delayLoops: new Map([[0, { counter: 1, cycles: 6 }]]) },
  );
  probe('signed zero', directBlock(0, 2, 0), binding, directBlock(0, 2, -0));
  probe('observer mask', directBlock(0, 2, 7), binding, directBlock(0, 2, 7), {
    ...binding,
    blockedStates: new Set(['x']),
  });
  probe('entry mask', directBlock(0, 2, 7), binding, directBlock(0, 2, 7), {
    ...binding,
    entryBlockedStates: new Set(['y']),
  });
});

test('a suspended artifact-backed session keeps its own continuation after a peer compiles', () => {
  const artifact = compileDirectJit.createArtifactCache();
  const settings = { ...binding, shardSize: 4 };
  const first = compileDirectJit.createSession(settings, compileDirectJit.createCache(), artifact);
  first.add([directBlock(0, 2, 11), directBlock(2, 0, 22)]);
  const a = frame(first, [0, 0, 0, true, 0, 0]);
  assert.equal(first.run(a, 1), 'deadline');
  const firstResume = a.resume;
  assert.notEqual(firstResume, 0);
  assert.equal(a.states[1], 11);

  const second = compileDirectJit.createSession(
    { ...binding, shardSize: 4 },
    compileDirectJit.createCache(),
    artifact,
  );
  second.add([directBlock(0, 2, 11), directBlock(2, 0, 22)]);
  assert.equal(second.stats().artifactInstructionHits, 2);
  const b = frame(second, [0, 0, 0, true, 0, 0]);
  assert.equal(second.run(b, 1), 'deadline');

  assert.equal(a.resume, firstResume, 'the peer did not retarget the suspended frame');
  assert.equal(first.run(a, 2), 'deadline');
  assert.equal(a.states[1], 22, 'the resumed suffix reached the next route');
  assert.equal(a.states[2], 0);
  assert.equal(a.time, 2);
  assert.notEqual(a.resume, 0);
  assert.notEqual(a.resume, firstResume, 'the next suspension gets a fresh local id');
  assert.equal(b.states[1], 11);
  assert.equal(b.states[2], 0, 'the peer frame stayed independent');
  assert.notEqual(a.states, b.states);
});

test('artifact cache reuses shard sources and factories and stays bounded under overflow', () => {
  const artifact = compileDirectJit.createArtifactCache();
  const batch = () => [
    directBlock(0, 2, 1),
    directBlock(2, 4, 2),
    directBlock(4, 6, 3),
    directBlock(6, 0, 4),
  ];
  const first = compileDirectJit.createSession(
    { ...binding, shardSize: 2 },
    compileDirectJit.createCache(),
    artifact,
  );
  first.add(batch());
  const before = compileDirectJit.artifactCacheStats(artifact);
  assert(before.createdFactories > 0);
  assert.equal(before.reusedShardSources, 0);

  const second = compileDirectJit.createSession(
    { ...binding, shardSize: 2, states: new Map([...binding.states].reverse()) },
    compileDirectJit.createCache(),
    artifact,
  );
  second.add(batch());
  const after = compileDirectJit.artifactCacheStats(artifact);
  assert.equal(after.createdFactories, before.createdFactories, 'no new Function on source hit');
  assert(after.reusedShardSources > before.reusedShardSources);
  assert.equal(
    after.reusedFactories - before.reusedFactories,
    after.reusedShardSources - before.reusedShardSources,
  );
  assert.equal(second.stats().artifactInstructionHits, 4);

  const a = frame(first, [0, 0, 0, true, 0, 0]);
  const b = frame(second, [0, 0, 0, true, 0, 0]);
  assert.equal(first.run(a, 1), 'deadline');
  assert.equal(second.run(b, 1), 'deadline');
  assert.deepEqual(a.states, b.states);

  const overflow = compileDirectJit.createArtifactCache();
  for (let index = 0; index < 514; index++) {
    const session = compileDirectJit.createSession(
      { ...binding, shardSize: 1 },
      compileDirectJit.createCache(),
      overflow,
    );
    session.add([directBlock(0x400000 + 2 * index, 0, index)]);
  }
  const bounded = compileDirectJit.artifactCacheStats(overflow);
  assert.equal(bounded.shardEntries, 512);
  assert(bounded.sourceUnits > 0);
  assert(bounded.evictions > 0);
  const factories = bounded.createdFactories;
  const reopened = compileDirectJit.createSession(
    { ...binding, shardSize: 1 },
    compileDirectJit.createCache(),
    overflow,
  );
  reopened.add([directBlock(0x400000, 0, 0)]);
  assert(
    compileDirectJit.artifactCacheStats(overflow).createdFactories > factories,
    'the evicted source compiles again',
  );
  const evicted = frame(reopened, [0x400000, 0, 0, true, 0, 0]);
  assert.equal(reopened.run(evicted, 1), 'deadline');
  assert.equal(evicted.states[1], 0);
});

test('artifact templates never share frames, dirty bits or memories between sessions', () => {
  const artifact = compileDirectJit.createArtifactCache();
  const body = () => {
    const b = builder();
    b.write('x', b.constant(5));
    b.operations.push({
      kind: 'store8',
      memory: ram,
      offset: b.constant(0),
      value: b.constant(9),
    });
    b.delay(1);
    return b.instruction(0, 2);
  };
  const first = compileDirectJit.createSession(binding, compileDirectJit.createCache(), artifact);
  const second = compileDirectJit.createSession(binding, compileDirectJit.createCache(), artifact);
  first.add([body()]);
  second.add([body()]);
  assert.equal(second.stats().artifactInstructionHits, 1);
  const a = frame(first);
  const b = frame(second, [0, -1, 0, true, 0, 0], [1, 2, 3]);
  assert.equal(first.run(a, 1), 'deadline');
  assert.equal(a.states[1], 5);
  assert.equal(a.memories[0][0], 9);
  assert.equal(b.states[1], -1, 'the peer frame did not run');
  assert.notEqual(a.states, b.states);
  assert.notEqual(a.stateDirty, b.stateDirty);
  assert.notEqual(a.memories, b.memories);
  assert.notEqual(a.memories[0], b.memories[0]);

  assert.equal(second.run(b, 1), 'deadline');
  assert.equal(b.states[1], 5);
  assert.equal(b.memories[0][0], 9);
  a.states[1] = 77;
  a.stateDirty = [0];
  b.memories[0][0] = 1;
  assert.equal(first.run(a, 2), 'untranslated');
  assert.equal(a.states[1], 77, 'resuming one frame cannot replace its own snapshot');
  assert.equal(a.memories[0][0], 9);
  assert.equal(b.states[1], 5);
  assert.equal(b.memories[0][0], 1);
  assert.notEqual(b.resume, 0, 'the peer remains suspended');
});

test('clearArtifactCache invalidates reuse while live sessions keep running', () => {
  const artifact = compileDirectJit.createArtifactCache();
  const first = compileDirectJit.createSession(binding, compileDirectJit.createCache(), artifact);
  first.add([directBlock(0, 2, 33)]);
  const before = compileDirectJit.artifactCacheStats(artifact);
  const a = frame(first, [0, 0, 0, true, 0, 0]);
  assert.equal(first.run(a, 1), 'deadline');
  const resume = a.resume;

  compileDirectJit.clearArtifactCache(artifact);
  const cleared = compileDirectJit.artifactCacheStats(artifact);
  assert.equal(cleared.clears, before.clears + 1);
  assert.equal(cleared.instructionEntries, 0);
  assert.equal(cleared.shardEntries, 0);
  assert.equal(cleared.sourceUnits, 0);

  const second = compileDirectJit.createSession(binding, compileDirectJit.createCache(), artifact);
  second.add([directBlock(0, 2, 33)]);
  const after = compileDirectJit.artifactCacheStats(artifact);
  assert.equal(after.reusedInstructions, before.reusedInstructions, 'no reuse after clear');
  assert.equal(second.stats().artifactInstructionHits, 0);
  assert.equal(after.compiledInstructions, before.compiledInstructions + 1);
  assert(after.createdFactories > before.createdFactories, 'shard factories were dropped too');
  const b = frame(second, [0, 0, 0, true, 0, 0]);
  assert.equal(second.run(b, 1), 'deadline');
  assert.equal(b.states[1], 33);

  assert.equal(a.resume, resume);
  assert.equal(first.run(a, 2), 'untranslated');
  assert.equal(a.states[1], 33, 'the live session still owns its compiled body');
});

test('marked spans and loops install and resume with the artifact cache', () => {
  const artifact = compileDirectJit.createArtifactCache();
  const settings = optimizedBinding();
  const members = [nopInstruction(0, 2, 2), nopInstruction(2, 4, 2), storeInstruction(4, 6, 42, 5)];
  const span = compileDirectJit.createSession(settings, compileDirectJit.createCache(), artifact);
  span.add([spanMarked(members[0], [0, 2, 4]), members[1], members[2]]);
  assert.equal(span.stats().spansInstalled, 1);

  const frame = bankFrame(span, [0, 1, 0, true, 0, 0], [[0]], true);
  assert.equal(span.run(frame, 5), 'deadline');
  assert.equal(frame.states[1], 42, 'the fused terminal write is visible');
  assert.notEqual(frame.resume, 0, 'the terminal suffix suspended');
  assert.equal(frame.time, 5);
  assert.equal(frame.directMetrics.spanRuns, 1);

  assert.equal(span.run(frame, 10), 'untranslated');
  assert.equal(frame.states[1], 42);
  assert.equal(frame.resume, 0, 'the resumed terminal suffix completed');
  assert.equal(frame.time, 9);

  const loop = compileDirectJit.createSession(settings, compileDirectJit.createCache(), artifact);
  loop.add([loopMarked(spinInstruction(0, 1, 10), { kind: 'spin' })]);
  assert.equal(loop.stats().loopsInstalled, 1);
  const folded = bankFrame(loop, [0, 0, 0, true, 0, 0], [[0, 0, 0]], true);
  assert.equal(loop.run(folded, 100), 'deadline');
  assert.equal(folded.time, 100);
  assert.equal(folded.directMetrics.loopRounds, 9);
});

/** Distinct CT107D-sized instruction body; the immediate keeps every template different. */
function firmwareInstruction(index, count, duration = 1) {
  const pc = 0x10000 + 2 * index;
  const nextPc = index === count - 1 ? 0 : pc + 2;
  const b = builder();
  b.write('x', b.constant(index));
  b.delay(duration);
  return b.instruction(pc, nextPc);
}

test('artifact limits retain a 700-route firmware across a second board', () => {
  const artifact = compileDirectJit.createArtifactCache();
  const count = 700;
  const settings = { ...binding, shardSize: 32 };
  const first = compileDirectJit.createSession(settings, compileDirectJit.createCache(), artifact);
  const firmware = Array.from({ length: count }, (_, index) => firmwareInstruction(index, count));
  first.add(firmware);

  const populated = compileDirectJit.artifactCacheStats(artifact);
  assert.equal(populated.compiledInstructions, count);
  assert.equal(populated.instructionEntries, count);
  assert.equal(populated.evictions, 0, 'the firmware set fits without eviction');
  assert(populated.sourceUnits > 0);

  const factories = populated.createdFactories;
  const second = compileDirectJit.createSession(
    { ...binding, shardSize: 32, states: new Map([...binding.states].reverse()) },
    compileDirectJit.createCache(),
    artifact,
  );
  const sources = captureFactories(() =>
    second.add(Array.from({ length: count }, (_, index) => firmwareInstruction(index, count))),
  );
  const reopened = compileDirectJit.artifactCacheStats(artifact);
  assert.equal(second.stats().artifactInstructionHits, count);
  assert.equal(second.stats().artifactInstructionMisses, 0);
  assert.equal(reopened.compiledInstructions, count);
  assert.equal(reopened.reusedInstructions, count);
  assert.equal(reopened.createdFactories, factories, 'no shard factory reconstruction');
  assert.equal(sources.length, 0, 'no new Function for reused firmware templates or shards');

  const f = frame(second, [0x10000, -1, 0, true, 0, 0]);
  assert.equal(second.run(f, 1), 'deadline');
  assert.equal(f.states[1], 0, 'the first reused firmware body executed');
});

test('artifact instruction LRU still evicts beyond the firmware-sized cap', () => {
  const artifact = compileDirectJit.createArtifactCache();
  const count = 2049;
  const settings = { ...binding, shardSize: 64 };
  const first = compileDirectJit.createSession(settings, compileDirectJit.createCache(), artifact);
  first.add(Array.from({ length: count }, (_, index) => firmwareInstruction(index, count, 0)));

  const populated = compileDirectJit.artifactCacheStats(artifact);
  assert.equal(populated.compiledInstructions, count);
  assert.equal(populated.instructionEntries, 2048);
  assert(populated.evictions > 0);

  const oldest = compileDirectJit.createSession(settings, compileDirectJit.createCache(), artifact);
  oldest.add([firmwareInstruction(0, count, 0)]);
  assert.equal(oldest.stats().artifactInstructionHits, 0, 'the oldest template was evicted');
  assert.equal(oldest.stats().artifactInstructionMisses, 1);

  const newest = compileDirectJit.createSession(settings, compileDirectJit.createCache(), artifact);
  newest.add([firmwareInstruction(count - 1, count, 0)]);
  assert.equal(newest.stats().artifactInstructionHits, 1, 'the newest template remains resident');
});

test('a host trace delegates misses and detaches before replacing a traced member', () => {
  const session = compileDirectJit.createSession(binding, compileDirectJit.createCache());
  session.add([directBlock(0, 2, 1), directBlock(2, 4, 2)]);
  let attempts = 0;
  const lease = session.installTrace(0, () => {
    attempts++;
    return undefined;
  });
  assert.ok(lease.active);
  assert.equal(
    session.installTrace(0, () => 2),
    undefined,
  );
  assert.equal(
    session.installTrace(42, () => 2),
    undefined,
  );
  const suspended = frame(session);
  assert.equal(session.run(suspended, 1), 'deadline');
  assert.equal(suspended.states[1], 1);
  assert.equal(attempts, 1);
  session.add([directBlock(2, 4, 9)]);
  assert.equal(lease.active, false);
  assert.equal(session.run(suspended, 4), 'untranslated');
  assert.equal(suspended.states[1], 9);
  const replacement = session.installTrace(0, () => 2);
  lease.dispose();
  const next = frame(session);
  assert.equal(session.run(next, 4), 'untranslated');
  assert.equal(next.time, 1, 'trace jumped directly to the second instruction');
  replacement.dispose();
  assert.equal(replacement.active, false);
  const ordinary = frame(session);
  assert.equal(session.run(ordinary, 4), 'untranslated');
  assert.equal(ordinary.time, 2);
  session.dispose();
});

test('an internal trace catches back edges from a sibling and preserves a suspended suffix', () => {
  const cache = compileDirectJit.createCache();
  const session = compileDirectJit.createSession(binding, cache);
  session.add([directBlock(0, 2, 1), directBlock(2, 0, 2)]);
  const other = compileDirectJit.createSession(binding, compileDirectJit.createCache());
  other.add([directBlock(0, 2, 1), directBlock(2, 0, 2)]);
  const seen = [];
  const trace = session.installTrace(
    0,
    (f) => {
      seen.push([f.time, f.states[0]]);
      return undefined;
    },
    true,
  );
  assert.ok(trace?.active);
  const f = frame(session);
  f.states[0] = 2;
  assert.equal(session.run(f, 5), 'deadline');
  assert.deepEqual(seen, [
    [1, 0],
    [3, 0],
  ]);
  assert.ok(f.resume);
  const untouched = frame(other);
  assert.equal(other.run(untouched, 5), 'deadline');
  assert.equal(seen.length, 2);
  session.add([directBlock(2, 4, 9)]);
  assert.equal(trace.active, false);
  assert.equal(session.run(f, 9), 'untranslated');
  assert.equal(f.states[1], 9);
  assert.equal(seen.length, 2);
  session.dispose();
  other.dispose();
});

test('DirectJitHost.read handles derived/property/const and trackEntryBlockedStates sets dynamic exit barrier', () => {
  const b = builder();
  const useDerived = b.read('flag', 'bool');
  const dVal = b.value({ kind: 'read', resource: 'derived', name: 'mmioIn' }, 'number');
  const pVal = b.value({ kind: 'read', resource: 'property', name: 'scale' }, 'number');
  const cVal = b.value({ kind: 'read', resource: 'const', name: 'bias' }, 'number');
  const out = b.binary('add', b.binary('add', dVal, pVal), cVal);
  b.operations.push({
    kind: 'if',
    condition: useDerived,
    yes: {
      operations: [{ kind: 'write', name: 'marker', value: out }],
    },
    no: {
      operations: [{ kind: 'write', name: 'x', value: out }],
    },
  });
  b.delay(1);

  const trackedBinding = {
    ...binding,
    host: true,
    entryBlockedStates: new Set(['marker']),
    trackEntryBlockedStates: true,
  };
  const session = compileDirectJit.createSession(trackedBinding);
  session.add([b.instruction(0, 0)]);

  const hostCalls = [];
  const f = frame(session, [0, 0, 0, false, 0, 0]);
  f.blockedStates = [1 << stateNames.indexOf('marker')];
  f.stopAfterInstruction = false;
  f.publishPending = false;
  f.host = {
    read(resource, name) {
      hostCalls.push([resource, name]);
      if (resource === 'derived') return 10;
      if (resource === 'property') return 20;
      if (resource === 'const') return 5;
      throw new Error(`unexpected ${resource}:${name}`);
    },
  };

  // Untaken entry-blocked write branch (`flag: false`) stays resident through deadline.
  assert.equal(session.run(f, 3), 'deadline');
  assert.equal(f.time, 3);
  assert.equal(f.states[stateNames.indexOf('x')], 35);
  assert.equal(f.stopAfterInstruction, false);
  assert.equal(hostCalls.length, 9);

  // Taken entry-blocked write branch (`flag: true`) writes marker and exits dynamically at instruction boundary.
  f.states[stateNames.indexOf('flag')] = true;
  assert.equal(session.run(f, 10), 'invalidated');
  assert.equal(f.states[stateNames.indexOf('marker')], 35);
  assert.equal(f.stopAfterInstruction, true);
  assert.equal(f.publishPending, true);
  assert.ok(f.stateDirty[0] & (1 << stateNames.indexOf('marker')));
  session.dispose();
});

test('boardFusion deadPins and constantPinSamples fold samples, prune dead branches, and isolate artifacts', () => {
  const b = builder();
  const sample = b.value({ kind: 'readSample', pin: { kind: 'pin', name: 'vdd' } }, 'sample');
  const voltage = b.value({ kind: 'field', value: sample, field: 'voltage' }, 'optional');
  const isNone = b.value({ kind: 'isNone', value: voltage }, 'bool');
  const zero = b.value({ kind: 'constant', constant: { kind: 'number', value: 0 } }, 'number');
  const usable = b.value(
    {
      kind: 'select',
      condition: isNone,
      yes: { type: { kind: 'number' }, body: { operations: [{ kind: 'yield', value: zero }] } },
      no: {
        type: { kind: 'number' },
        body: {
          operations: [
            { kind: 'nonNull', result: 200, type: { kind: 'number' }, value: voltage },
            { kind: 'yield', value: 200 },
          ],
        },
      },
    },
    'number',
  );
  // Force high-valued result ids after manually numbered inner ops.
  const threshold = b.value(
    { kind: 'constant', constant: { kind: 'number', value: 1.6 } },
    'number',
  );
  const powered = b.binary('greaterThan', usable, threshold);
  b.operations.push({
    kind: 'if',
    condition: powered,
    yes: {
      operations: [{ kind: 'write', name: 'x', value: usable }],
    },
    no: {
      operations: [{ kind: 'write', name: 'marker', value: zero }],
    },
  });
  const res = b.value(
    {
      kind: 'resistor',
      to: { kind: 'pin', name: 'vdd' },
      resistance: b.value({ kind: 'constant', constant: { kind: 'number', value: 25 } }, 'number'),
    },
    'intent',
  );
  const intent = b.value({ kind: 'combineIntents', values: [res] }, 'intent');
  b.operations.push({ kind: 'writeIntent', pin: { kind: 'pin', name: 'p1' }, value: intent });
  b.delay(1);

  const bRead = builder();
  const deadRead = bRead.value({ kind: 'readSample', pin: { kind: 'pin', name: 'p1' } }, 'sample');
  const deadLevel = bRead.value({ kind: 'field', value: deadRead, field: 'level' }, 'enum');
  bRead.write('y', deadLevel);
  bRead.delay(1);

  const instructions = [b.instruction(0, 1), bRead.instruction(1, 0)];
  const artifact = compileDirectJit.createArtifactCache();

  const fusedBinding = {
    ...hostBinding,
    pins: new Map([
      ['p1', 0],
      ['vdd', 1],
    ]),
    deadPins: new Set(['p1']),
    constantPinSamples: new Map([['vdd', { voltage: 3.3, level: 'high', status: 'valid' }]]),
  };
  let s1;
  const s1Source = captureFactories(() => {
    s1 = compileDirectJit.createSession(fusedBinding, undefined, artifact);
    s1.add(instructions);
  }).join('\n');
  assert.match(s1Source, /P\[0\]\.intent = /);
  assert.doesNotMatch(s1Source, /writePinIntent/);
  assert.match(s1Source, /F\.host\.sample/);
  assert.doesNotMatch(s1Source, /P\[1\]\.sample/);
  assert.doesNotMatch(s1Source, /S\[5\] = 0/);
  const f1 = frame(s1);
  const p1Pin = { intent: null, sample: { voltage: null, level: 'unknown', status: 'floating' } };
  const vddPin = { intent: null, sample: { voltage: 3.3, level: 'high', status: 'valid' } };
  f1.pins = [p1Pin, vddPin];
  f1.resistors = [];
  f1.publishPending = false;
  f1.host = hostRecorder(() => f1.time);
  assert.equal(s1.run(f1, 2), 'deadline');
  assert.equal(f1.states[stateNames.indexOf('x')], 3.3);
  assert.equal(f1.publishPending, false);
  assert.ok(Array.isArray(p1Pin.intent));

  // Same instructions & artifact cache with live p1 and vdd = 5V must not reuse dead/3.3V code.
  const liveBinding = {
    ...hostBinding,
    pins: new Map([
      ['p1', 0],
      ['vdd', 1],
    ]),
    constantPinSamples: new Map([['vdd', { voltage: 5.0, level: 'high', status: 'valid' }]]),
  };
  let s2;
  const s2Source = captureFactories(() => {
    s2 = compileDirectJit.createSession(liveBinding, undefined, artifact);
    s2.add(instructions);
  }).join('\n');
  assert.match(s2Source, /writePinIntent/);
  assert.match(s2Source, /P\[0\]\.sample/);
  const f2 = frame(s2);
  let writeIntents = 0;
  f2.pins = [p1Pin, vddPin];
  f2.resistors = [];
  f2.writePinIntent = () => {
    writeIntents++;
  };
  f2.host = hostRecorder(() => f2.time);
  assert.equal(s2.run(f2, 2), 'deadline');
  assert.equal(f2.states[stateNames.indexOf('x')], 5.0);
  assert.equal(writeIntents, 1);

  s1.dispose();
  s2.dispose();
});

test('writePinIntent emits deferSample=true only when instruction reads a sample or derived resource', () => {
  const artifact = compileDirectJit.createArtifactCache();
  const binding = {
    ...hostBinding,
    pins: new Map([
      ['p1', 0],
      ['vdd', 1],
    ]),
  };
  const emitWriteP1 = (b) => {
    const res = b.value(
      {
        kind: 'resistor',
        to: { kind: 'pin', name: 'vdd' },
        resistance: b.value(
          { kind: 'constant', constant: { kind: 'number', value: 25 } },
          'number',
        ),
      },
      'intent',
    );
    const intent = b.value({ kind: 'combineIntents', values: [res] }, 'intent');
    b.operations.push({ kind: 'writeIntent', pin: { kind: 'pin', name: 'p1' }, value: intent });
  };

  const b0 = builder();
  emitWriteP1(b0);
  b0.delay(1);

  const b1 = builder();
  emitWriteP1(b1);
  const s = b1.value({ kind: 'readSample', pin: { kind: 'pin', name: 'p1' } }, 'sample');
  const lvl = b1.value({ kind: 'field', value: s, field: 'level' }, 'enum');
  b1.write('x', lvl);
  b1.delay(1);

  const b2 = builder();
  emitWriteP1(b2);
  const d = b2.value({ kind: 'read', resource: 'derived', name: 'd' }, 'number');
  b2.write('x', d);
  b2.delay(1);

  const session = compileDirectJit.createSession(binding, undefined, artifact);
  session.add([b0.instruction(0, 1), b1.instruction(1, 2), b2.instruction(2, 0)]);
  const f = frame(session);
  const calls = [];
  const p1Pin = { intent: null, sample: { voltage: 0, level: 'low', status: 'valid' } };
  const vddPin = { intent: null, sample: { voltage: 3.3, level: 'high', status: 'valid' } };
  f.pins = [p1Pin, vddPin];
  f.resistors = [];
  f.writePinIntent = (pinIndex, _value, deferSample) => {
    calls.push([pinIndex, deferSample]);
  };
  f.host = { ...hostRecorder(() => f.time), read: () => 1 };
  assert.equal(session.run(f, 3), 'deadline');
  assert.deepEqual(calls, [
    [0, undefined],
    [0, true],
    [0, true],
  ]);
  session.dispose();

  // Dead pin written in a sample-reading instruction still calls writePinIntent(..., true) for staging.
  const deadSession = compileDirectJit.createSession(
    { ...binding, deadPins: new Set(['p1']) },
    undefined,
    artifact,
  );
  deadSession.add([b0.instruction(0, 1), b1.instruction(1, 0)]);
  const df = frame(deadSession);
  const deadCalls = [];
  df.pins = [{ intent: null, sample: p1Pin.sample }, vddPin];
  df.resistors = [];
  df.writePinIntent = (pinIndex, _value, deferSample) => {
    deadCalls.push([pinIndex, deferSample]);
  };
  df.host = { ...hostRecorder(() => df.time), read: () => 1 };
  assert.equal(deadSession.run(df, 2), 'deadline');
  assert.deepEqual(deadCalls, [[0, true]]);
  deadSession.dispose();
});

test('direct jit pauseInline settles fusedPending inline when settleFused returns true and falls back when false', () => {
  const artifact = compileDirectJit.createArtifactCache();
  const binding = {
    ...hostBinding,
    pins: new Map([
      ['p1', 0],
      ['vdd', 1],
    ]),
  };
  const b0 = builder();
  const res = b0.value(
    {
      kind: 'resistor',
      to: { kind: 'pin', name: 'vdd' },
      resistance: b0.value({ kind: 'constant', constant: { kind: 'number', value: 25 } }, 'number'),
    },
    'intent',
  );
  const intent = b0.value({ kind: 'combineIntents', values: [res] }, 'intent');
  b0.operations.push({ kind: 'writeIntent', pin: { kind: 'pin', name: 'p1' }, value: intent });
  b0.delay(1);

  const b1 = builder();
  b1.write('x', b1.value({ kind: 'constant', constant: { kind: 'number', value: 7 } }, 'number'));
  b1.delay(1);

  const session = compileDirectJit.createSession(binding, undefined, artifact);
  session.add([b0.instruction(0, 1), b1.instruction(1, 0)]);

  const f = frame(session);
  f.pins = [
    { intent: null, sample: { voltage: 0, level: 'low', status: 'valid' } },
    { intent: null, sample: { voltage: 3.3, level: 'high', status: 'valid' } },
  ];
  f.resistors = [];
  let settledTimes = [];
  let checkpointCalls = 0;
  f.publishPending = false;
  f.fusedPending = false;
  f.writePinIntent = () => {
    f.fusedPending = true;
  };
  f.settleFused = (time) => {
    settledTimes.push(time);
    f.fusedPending = false;
    return true;
  };
  f.publishCheckpoint = () => {
    checkpointCalls++;
    return false;
  };
  f.finishCheckpoint = () => {
    checkpointCalls++;
    return false;
  };
  f.host = {
    ...hostRecorder(() => f.time),
    boundary: () => {},
  };

  assert.equal(session.run(f, 3), 'deadline');
  assert.deepEqual(settledTimes, [0, 2]);
  assert.equal(checkpointCalls, 0);
  assert.equal(f.states[stateNames.indexOf('x')], 7);
  assert.equal(f.fusedPending, false);
  assert.equal(f.publishPending, false);

  // Fallback path when settleFused returns false.
  f.time = 0;
  f.states[binding.pc.index] = 0;
  f.states[stateNames.indexOf('x')] = 0;
  f.resume = 0;
  f.due = 0;
  f.publishPending = false;
  f.fusedPending = false;
  f.stopAfterInstruction = false;
  let fallback = true;
  f.settleFused = () => {
    f.fusedPending = false;
    return !fallback;
  };
  assert.equal(session.run(f, 3), 'invalidated');
  assert.equal(checkpointCalls, 1);
  assert.equal(f.publishPending, true);
  session.dispose();
});

test('direct jit marks singleWrite=true on writePinIntent only when pin is written at most once per instruction', () => {
  const artifact = compileDirectJit.createArtifactCache();
  const binding = {
    ...hostBinding,
    pins: new Map([
      ['p1', 0],
      ['vdd', 1],
    ]),
  };
  const emitP1 = (b) => {
    const res = b.value(
      {
        kind: 'resistor',
        to: { kind: 'pin', name: 'vdd' },
        resistance: b.value(
          { kind: 'constant', constant: { kind: 'number', value: 25 } },
          'number',
        ),
      },
      'intent',
    );
    const intent = b.value({ kind: 'combineIntents', values: [res] }, 'intent');
    b.operations.push({ kind: 'writeIntent', pin: { kind: 'pin', name: 'p1' }, value: intent });
  };

  // b0: single write in instruction -> singleWrite = true
  const b0 = builder();
  emitP1(b0);
  b0.delay(1);

  // b1: mutually exclusive if/else branches writing p1 once each -> singleWrite = true
  const b1 = builder();
  const y = builder();
  emitP1(y);
  const n = builder();
  emitP1(n);
  b1.operations.push({
    kind: 'if',
    condition: b1.read('flag', 'bool'),
    yes: { operations: y.operations },
    no: { operations: n.operations },
  });
  b1.delay(1);

  // b2: sequential double-write to p1 -> singleWrite omitted
  const b2 = builder();
  emitP1(b2);
  emitP1(b2);
  b2.delay(1);

  const session = compileDirectJit.createSession(binding, undefined, artifact);
  session.add([b0.instruction(0, 1), b1.instruction(1, 2), b2.instruction(2, 0)]);
  const f = frame(session);
  f.pins = [
    { intent: null, sample: { voltage: 0, level: 'low', status: 'valid' } },
    { intent: null, sample: { voltage: 3.3, level: 'high', status: 'valid' } },
  ];
  f.resistors = [];
  const singles = [];
  f.writePinIntent = (_pinIndex, _value, _deferSample, singleWrite) => {
    singles.push(singleWrite);
  };
  f.host = hostRecorder(() => f.time);
  assert.equal(session.run(f, 3), 'deadline');
  assert.deepEqual(singles, [true, true, undefined, undefined]);
  session.dispose();
});

test('writePinIntent inside a looping resident shard keeps ResidentState live without commitState reloads', () => {
  const hostBinding = {
    ...binding,
    host: true,
    pins: new Map([
      ['p1', 0],
      ['vdd', 1],
    ]),
  };
  const makePinWrite = (b, pc, nextPc) => {
    const res = b.value(
      {
        kind: 'resistor',
        to: { kind: 'pin', name: 'vdd' },
        resistance: b.value(
          { kind: 'constant', constant: { kind: 'number', value: 25 } },
          'number',
        ),
      },
      'intent',
    );
    const intent = b.value({ kind: 'combineIntents', values: [res] }, 'intent');
    b.operations.push({ kind: 'writeIntent', pin: { kind: 'pin', name: 'p1' }, value: intent });
    b.write('x', b.binary('add', b.read('x'), b.constant(1)));
    b.delay(1);
    return b.instruction(pc, nextPc);
  };

  // Loop backedge b0 -> b1 -> b0 with repeated state `x` accesses so ResidentState activates.
  const b0 = builder();
  const b1 = builder();
  const i0 = makePinWrite(b0, 0, 2);
  b1.write('x', b1.binary('add', b1.read('x'), b1.constant(2)));
  b1.delay(1);
  const i1 = b1.instruction(2, 0);

  const session = compileDirectJit.createSession(hostBinding);
  const sources = captureFactories(() => session.add([i0, i1]));
  const shardSrc = sources.find((src) => src.includes('function stepShard'));
  assert.ok(shardSrc);
  assert.equal(shardSrc.includes('commitState'), true);
  assert.equal(/F\.time = shardTime;\s*F\.writePinIntent\(/.test(shardSrc), true);
  assert.equal(
    /F\.time = shardTime;\s*v\d+ = \(R\[0\] \?\? \(R\[0\] = F\.host\.resistor\(/.test(shardSrc),
    false,
  );
  assert.equal(/commitState\([^)]*\)[\s\S]{0,120}F\.writePinIntent\(/.test(shardSrc), false);
  assert.equal(/commitState\([^)]*\)[\s\S]{0,120}F\.host\.resistor\(/.test(shardSrc), false);

  const f = frame(session, [0, 0, 0, true, 0, 0]);
  f.pins = [
    { intent: null, sample: { voltage: 0, level: 'low', status: 'valid' } },
    { intent: null, sample: { voltage: 3.3, level: 'high', status: 'valid' } },
  ];
  f.resistors = [];
  const times = [];
  f.writePinIntent = () => {
    times.push(f.time);
    if (times.length === 3) throw new Error('pin fault');
  };
  f.host = hostRecorder(() => f.time);
  assert.equal(session.run(f, 4), 'deadline');
  assert.equal(f.states[1], 6);
  assert.deepEqual(times, [0, 2]);
  assert.throws(() => session.run(f, 6), /pin fault/);
  // ResidentState finally block still commits dirty state before exception escapes.
  assert.equal(f.states[0], 2);
  session.dispose();
});

test('immutable bool locals skip checkBoolean and empty/single resistor combineIntents fold without helper calls', () => {
  const hostBinding = {
    ...binding,
    host: true,
    pins: new Map([
      ['p1', 0],
      ['vdd', 1],
    ]),
  };
  const b = builder();
  const isFlag = b.binary('equal', b.read('flag', 'bool'), b.constant(true), 'bool');
  b.operations.push({ kind: 'local', local: 0, type: { kind: 'bool' }, initial: isFlag });
  b.operations.push({ kind: 'local', local: 1, type: { kind: 'bool' }, initial: isFlag });
  b.operations.push({ kind: 'localWrite', local: 1, value: b.read('flag', 'bool') });
  const r0 = b.value({ kind: 'localRead', local: 0 }, 'bool');
  const r1 = b.value({ kind: 'localRead', local: 1 }, 'bool');
  const emptyIntent = b.value({ kind: 'combineIntents', values: [] }, 'intent');
  const res = b.value(
    {
      kind: 'resistor',
      to: { kind: 'pin', name: 'vdd' },
      resistance: b.constant(100),
    },
    'intent',
  );
  const singleIntent = b.value({ kind: 'combineIntents', values: [res] }, 'intent');
  b.operations.push({
    kind: 'if',
    condition: r0,
    yes: {
      operations: [{ kind: 'writeIntent', pin: { kind: 'pin', name: 'p1' }, value: singleIntent }],
    },
    no: {
      operations: [{ kind: 'writeIntent', pin: { kind: 'pin', name: 'p1' }, value: emptyIntent }],
    },
  });
  b.operations.push({
    kind: 'if',
    condition: r1,
    yes: {
      operations: [{ kind: 'write', name: 'x', value: b.constant(7) }],
    },
  });
  b.delay(1);

  const instr = b.instruction(0, 0);
  const session = compileDirectJit.createSession(hostBinding);
  const sources = captureFactories(() => session.add([instr]));
  const src = sources.find((s) => s.includes('function stepShard'));
  assert.ok(src);
  assert.equal(
    (src.match(/H\.checkBoolean/g) ?? []).length,
    1,
    'only mutable local r1 checks boolean',
  );
  assert.equal(
    src.includes('H.combineIntents'),
    false,
    'empty and single-resistor combines fold away',
  );

  for (const flag of [true, false]) {
    const f = frame(session, [0, 0, 0, flag, 0, 0]);
    f.pins = [
      { intent: null, sample: { voltage: 0, level: 'low', status: 'valid' } },
      { intent: null, sample: { voltage: 3.3, level: 'high', status: 'valid' } },
    ];
    f.resistors = [];
    const writes = [];
    f.writePinIntent = (_idx, val) => writes.push(val);
    f.host = hostRecorder(() => f.time);
    assert.equal(session.run(f, 1), 'deadline');
    assert.equal(f.states[1], flag ? 7 : 0);
    assert.deepEqual(writes, flag ? [['pullUp']] : [[]]);
  }
  session.dispose();
});

test('nested intent select over resistors/combineIntents folds into ternary with and without ResidentState', () => {
  const hostBinding = {
    ...binding,
    host: true,
    pins: new Map([
      ['p1', 0],
      ['vdd', 1],
    ]),
  };
  const makeIntentSelectBlock = (pc, nextPc) => {
    const b = builder();
    const c1 = b.read('flag', 'bool');
    const c2 = b.binary('greaterThan', b.read('x'), b.constant(0), 'bool');
    const innerYes = b.value(
      {
        kind: 'resistor',
        to: { kind: 'pin', name: 'vdd' },
        resistance: b.value(
          { kind: 'constant', constant: { kind: 'number', value: 40000 } },
          'number',
        ),
      },
      'intent',
    );
    const innerNo = b.value({ kind: 'combineIntents', values: [] }, 'intent');
    const innerSelect = b.value(
      {
        kind: 'select',
        condition: c2,
        yes: {
          type: { kind: 'intent' },
          body: { operations: [{ kind: 'yield', value: innerYes }] },
        },
        no: { type: { kind: 'intent' }, body: { operations: [{ kind: 'yield', value: innerNo }] } },
      },
      'intent',
    );
    const outerNo = b.value(
      {
        kind: 'resistor',
        to: { kind: 'pin', name: 'vdd' },
        resistance: b.value(
          { kind: 'constant', constant: { kind: 'number', value: 25 } },
          'number',
        ),
      },
      'intent',
    );
    const outerSelect = b.value(
      {
        kind: 'select',
        condition: c1,
        yes: {
          type: { kind: 'intent' },
          body: { operations: [{ kind: 'yield', value: innerSelect }] },
        },
        no: { type: { kind: 'intent' }, body: { operations: [{ kind: 'yield', value: outerNo }] } },
      },
      'intent',
    );
    b.operations.push({
      kind: 'writeIntent',
      pin: { kind: 'pin', name: 'p1' },
      value: outerSelect,
    });
    b.write('x', b.binary('add', b.read('x'), b.constant(1)));
    b.delay(1);
    return b.instruction(pc, nextPc);
  };

  // Without ResidentState (single instruction).
  const singleSession = compileDirectJit.createSession(hostBinding);
  const singleSources = captureFactories(() => singleSession.add([makeIntentSelectBlock(0, 0)]));
  const singleSrc = singleSources.find((s) => s.includes('function stepShard'));
  assert.ok(singleSrc);
  assert.equal(/select\d+:/.test(singleSrc), false, 'nested intent select should fold to ternary');
  assert.equal(singleSrc.includes('commitState'), false);

  // With ResidentState (2-block loop).
  const loopSession = compileDirectJit.createSession(hostBinding);
  const loopSources = captureFactories(() =>
    loopSession.add([makeIntentSelectBlock(0, 2), makeIntentSelectBlock(2, 0)]),
  );
  const loopSrc = loopSources.find((s) => s.includes('function stepShard'));
  assert.ok(loopSrc);
  assert.equal(
    /select\d+:/.test(loopSrc),
    false,
    'resident shard intent select should fold to ternary',
  );
  assert.equal(loopSrc.includes('commitState'), true);
  assert.equal(
    /commitState\([^)]*\)[\s\S]{0,160}F\.host\.resistor\(/.test(loopSrc),
    false,
    'stateFreeHostRef effects must survive inside folded ternary',
  );

  for (const [flag, initX, expected] of [
    [true, 1, ['pullUp:40000']],
    [true, 0, []],
    [false, 1, ['pullUp:25']],
  ]) {
    for (const sess of [singleSession, loopSession]) {
      const f = frame(sess, [0, initX, 0, flag, 0, 0]);
      f.pins = [
        { intent: null, sample: { voltage: 0, level: 'low', status: 'valid' } },
        { intent: null, sample: { voltage: 3.3, level: 'high', status: 'valid' } },
      ];
      f.resistors = [];
      const writes = [];
      f.writePinIntent = (_idx, val) => writes.push(val);
      f.host = {
        ...hostRecorder(() => f.time),
        resistor: (_to, r) => [`pullUp:${r}`],
      };
      assert.equal(sess.run(f, 1), 'deadline');
      assert.deepEqual(writes, [expected]);
    }
  }
  singleSession.dispose();
  loopSession.dispose();
});

test('immutable localRead copy-propagates and straight-line/branched state writes deduplicate dirty & barrier checks', () => {
  const b0 = builder();
  b0.operations.push({
    kind: 'local',
    local: 0,
    type: { kind: 'number' },
    initial: b0.constant(41),
  });
  const r0 = b0.value({ kind: 'localRead', local: 0 }, 'number');
  // Multiple writes to pc and x in straight-line prefix, plus conditional writes, then a host call, then another write.
  b0.write('pc', b0.constant(10));
  b0.write('x', b0.binary('add', r0, b0.constant(1)));
  b0.write('x', b0.binary('add', b0.read('x'), b0.constant(2)));
  b0.operations.push({
    kind: 'if',
    condition: b0.read('flag', 'bool'),
    yes: {
      operations: [{ kind: 'write', name: 'y', value: b0.constant(9) }],
    },
    no: {
      operations: [{ kind: 'write', name: 'y', value: b0.constant(11) }],
    },
  });
  // `y` is dirtied and barrier-checked on both arms, so writing `y` right after `if` deduplicates both.
  b0.write('y', b0.constant(12));
  // Host call resets dirty/barrier tracking so a subsequent write re-emits them.
  b0.operations.push({ kind: 'send', channel: 'log', value: b0.read('x') });
  b0.write('x', b0.constant(99));
  b0.delay(1);

  const session = compileDirectJit.createSession({ ...binding, host: true });
  const sources = captureFactories(() => session.add([b0.instruction(0, 2)]));
  const src = sources.find((s) => s.includes('function stepShard'));
  assert.ok(src);

  // `x` was written 3 times: twice coalesced with `pc` before send + once after send = 2 BS checks total.
  const pcBit = 1 << (binding.pc.index & 31);
  const xBit = 1 << (stateNames.indexOf('x') & 31);
  const yBit = 1 << (stateNames.indexOf('y') & 31);
  assert.equal((src.match(new RegExp(`BS\\[0\\] & ${pcBit | xBit}\\)`, 'g')) ?? []).length, 1);
  assert.equal((src.match(new RegExp(`BS\\[0\\] & ${xBit}\\)`, 'g')) ?? []).length, 1);
  assert.equal((src.match(new RegExp(`BS\\[0\\] & ${yBit}\\)`, 'g')) ?? []).length, 2);

  const f = frame(session, [0, 0, 0, true, 0, 0]);
  f.host = hostRecorder(() => f.time);
  assert.equal(session.run(f, 1), 'deadline');
  assert.equal(f.states[stateNames.indexOf('x')], 99);
  assert.equal(f.states[stateNames.indexOf('y')], 12);
  assert.equal(f.states[binding.pc.index], 10);
  session.dispose();
});

test('pauseInline handles zero dynamicDuration with fusedPending, publishPending, and deadline identically', () => {
  const hostBinding = {
    ...binding,
    host: true,
    pins: new Map([
      ['p1', 0],
      ['vdd', 1],
    ]),
  };
  const b0 = builder();
  const dur = b0.read('x');
  b0.write('y', b0.binary('add', b0.read('y'), b0.constant(1)));
  b0.operations.push({ kind: 'elapse', duration: dur });
  const b1 = builder();
  b1.delay(1);

  const session = compileDirectJit.createSession(hostBinding);
  const sources = captureFactories(() => session.add([b0.instruction(0, 2), b1.instruction(2, 0)]));
  const src = sources.find((s) => s.includes('function stepShard'));
  assert.ok(src);
  assert.equal(src.includes('function pauseInline'), false);
  assert.equal(
    (src.match(/H\.pauseInline\(/g) ?? []).length >= 1,
    true,
    'stepShard delegates pause to H.pauseInline and residentStepFinish omits redundant check',
  );

  // Case 1: dynamic duration 0, fusedPending settles true without hitting checkpoint.
  const f = frame(session, [0, 0, 0, true, 0, 0]);
  let settled = 0;
  let checkpoints = 0;
  f.fusedPending = true;
  f.settleFused = () => {
    settled++;
    f.fusedPending = false;
    return true;
  };
  f.publishCheckpoint = () => {
    checkpoints++;
    return false;
  };
  f.finishCheckpoint = () => {
    checkpoints++;
    return false;
  };
  f.host = hostRecorder(() => f.time);
  assert.equal(session.run(f, 2), 'deadline');
  assert.equal(settled, 1);
  assert.equal(checkpoints, 0);
  assert.equal(f.states[stateNames.indexOf('y')], 2);

  // Case 2: dynamic duration 0, publishPending consults finishCheckpoint(deadline, false).
  f.time = 0;
  f.due = 0;
  f.resume = 0;
  f.states[binding.pc.index] = 0;
  f.fusedPending = true;
  f.settleFused = () => false;
  let finishArgs = null;
  f.finishCheckpoint = (deadline, emptySuffix) => {
    checkpoints++;
    finishArgs = [deadline, emptySuffix];
    return false;
  };
  assert.equal(session.run(f, 2), 'invalidated');
  assert.equal(f.publishPending, true);
  assert.equal(checkpoints, 1);
  assert.deepEqual(finishArgs, [2, false]);

  // Case 3: dynamic duration 0, publishPending continues in-place when finishCheckpoint returns true.
  f.time = 0;
  f.due = 0;
  f.resume = 0;
  f.states[binding.pc.index] = 0;
  f.states[stateNames.indexOf('y')] = 0;
  f.publishPending = true;
  f.fusedPending = false;
  f.stopAfterInstruction = false;
  f.finishCheckpoint = (deadline, emptySuffix) => {
    checkpoints++;
    finishArgs = [deadline, emptySuffix];
    f.publishPending = false;
    return true;
  };
  assert.equal(session.run(f, 2), 'deadline');
  assert.equal(checkpoints, 2);
  assert.deepEqual(finishArgs, [2, false]);
  assert.equal(f.states[stateNames.indexOf('y')], 2);

  // Case 4: dynamic duration 0, stopAfterInstruction exits immediately without finishCheckpoint.
  f.time = 0;
  f.due = 0;
  f.resume = 0;
  f.states[binding.pc.index] = 0;
  f.publishPending = true;
  f.fusedPending = false;
  f.stopAfterInstruction = true;
  assert.equal(session.run(f, 2), 'invalidated');
  assert.equal(checkpoints, 2);
  session.dispose();
});

test('resident shard emits one shared pause tail and settles fusedPending before deadline without spilling', () => {
  const localHostBinding = {
    ...binding,
    host: true,
    pins: new Map([
      ['p1', 0],
      ['vdd', 1],
    ]),
  };
  const makeBranch = (delta) => {
    const b = builder();
    const res = b.value(
      {
        kind: 'resistor',
        to: { kind: 'pin', name: 'vdd' },
        resistance: b.constant(25),
      },
      'intent',
    );
    b.operations.push({ kind: 'writeIntent', pin: { kind: 'pin', name: 'p1' }, value: res });
    b.write('x', b.binary('add', b.read('x'), b.constant(delta)));
    b.delay(1);
    return b;
  };
  const session = compileDirectJit.createSession(localHostBinding);
  const sources = captureFactories(() =>
    session.add([
      makeBranch(1).instruction(0, 2),
      makeBranch(2).instruction(2, 4),
      makeBranch(3).instruction(4, 0),
    ]),
  );
  const src = sources.find((s) => s.includes('function stepShard'));
  assert.ok(src);
  // Shared pause emits 1 commitState call in the shard loop + 1 in finally + 1 function def = 3.
  assert.equal((src.match(/commitState\(/g) ?? []).length, 3);
  assert.equal(
    (src.match(/H\.pauseInline\(F, deadline, pauseResume, pausePositive\)/g) ?? []).length,
    1,
  );
  assert.equal((src.match(/pauseInline\(/g) ?? []).length, 1);

  const f = frame(session, [0, 0, 0, true, 0, 0]);
  f.pins = [
    { intent: null, sample: { voltage: 0, level: 'low', status: 'valid' } },
    { intent: null, sample: { voltage: 3.3, level: 'high', status: 'valid' } },
  ];
  f.resistors = [];
  const settledTimes = [];
  let checkpoints = 0;
  f.writePinIntent = () => {
    f.fusedPending = true;
  };
  f.settleFused = (time) => {
    settledTimes.push(time);
    f.fusedPending = false;
    return true;
  };
  f.publishCheckpoint = () => {
    checkpoints++;
    return false;
  };
  f.finishCheckpoint = () => {
    checkpoints++;
    return false;
  };
  f.host = {
    ...hostRecorder(() => f.time),
    resistor: (_to, r) => [`pullUp:${r}`],
  };

  assert.equal(session.run(f, 3), 'deadline');
  assert.deepEqual(settledTimes, [0, 1, 2]);
  assert.equal(checkpoints, 0);
  assert.equal(f.states[stateNames.indexOf('x')], 6);

  // Fallback path: if settleFused returns false before deadline, fall through to shared pause + checkpoint.
  f.time = 0;
  f.due = 0;
  f.resume = 0;
  f.states[binding.pc.index] = 0;
  f.states[stateNames.indexOf('x')] = 0;
  f.publishPending = false;
  f.fusedPending = false;
  f.stopAfterInstruction = false;
  f.settleFused = () => {
    f.fusedPending = false;
    return false;
  };
  assert.equal(session.run(f, 3), 'invalidated');
  assert.equal(f.publishPending, true);
  assert.equal(checkpoints, 1);
  assert.equal(f.states[stateNames.indexOf('x')], 1);
  session.dispose();
});

test('mutable bool locals written only by boolean producers omit H.checkBoolean guards', () => {
  const bSafe = builder();
  bSafe.operations.push({
    kind: 'local',
    local: 0,
    type: { kind: 'bool' },
    initial: bSafe.constant(true),
  });
  const rSafe = bSafe.value({ kind: 'localRead', local: 0 }, 'bool');
  bSafe.operations.push({
    kind: 'if',
    condition: rSafe,
    yes: {
      operations: [
        { kind: 'write', name: 'x', value: bSafe.constant(1) },
        {
          kind: 'localWrite',
          local: 0,
          value: bSafe.binary('lessThan', bSafe.read('y'), bSafe.constant(5)),
        },
      ],
    },
  });
  const rSafe2 = bSafe.value({ kind: 'localRead', local: 0 }, 'bool');
  bSafe.operations.push({
    kind: 'if',
    condition: rSafe2,
    yes: { operations: [{ kind: 'write', name: 'y', value: bSafe.constant(9) }] },
  });
  bSafe.delay(1);

  const bUnsafe = builder();
  bUnsafe.operations.push({
    kind: 'local',
    local: 0,
    type: { kind: 'bool' },
    initial: bUnsafe.constant(true),
  });
  bUnsafe.operations.push({
    kind: 'localWrite',
    local: 0,
    value: bUnsafe.read('flag', 'bool'),
  });
  const rUnsafe = bUnsafe.value({ kind: 'localRead', local: 0 }, 'bool');
  bUnsafe.operations.push({
    kind: 'if',
    condition: rUnsafe,
    yes: { operations: [{ kind: 'write', name: 'x', value: bUnsafe.constant(2) }] },
  });
  bUnsafe.delay(1);

  const sSafe = compileDirectJit.createSession(binding);
  const safeSrc = captureFactories(() => sSafe.add([bSafe.instruction(0, 0)])).find((s) =>
    s.includes('function stepShard'),
  );
  assert.ok(safeSrc);
  assert.equal(safeSrc.includes('H.checkBoolean'), false);

  const fSafe = frame(sSafe, [0, 0, 10, false, 0, 0]);
  assert.equal(sSafe.run(fSafe, 1), 'deadline');
  assert.equal(fSafe.states[stateNames.indexOf('x')], 1);
  assert.equal(fSafe.states[stateNames.indexOf('y')], 10);
  sSafe.dispose();

  const sUnsafe = compileDirectJit.createSession(binding);
  const unsafeSrc = captureFactories(() => sUnsafe.add([bUnsafe.instruction(0, 0)])).find((s) =>
    s.includes('function stepShard'),
  );
  assert.ok(unsafeSrc);
  assert.equal(unsafeSrc.includes('H.checkBoolean'), true);
  sUnsafe.dispose();
});

test('Direct JIT helper prelude emits only referenced banks and session.emitStats stays accurate lazily', () => {
  const bHelper = builder();
  bHelper.write('y', bHelper.binary('add', bHelper.read('x'), bHelper.constant(5)));
  bHelper.operations.push({ kind: 'return' });
  const stateOnlyHelper = {
    params: [],
    returns: undefined,
    body: { operations: bHelper.operations },
  };
  const caller = builder();
  caller.write('x', caller.constant(4));
  caller.operations.push({ kind: 'call', name: 'incY', args: [] });
  caller.delay(1);

  const session = compileDirectJit.createSession({
    ...binding,
    functions: new Map([['incY', stateOnlyHelper]]),
  });
  const sources = captureFactories(() => session.add([caller.instruction(0, 0)]));
  const helperSrc = sources.find((s) => s.includes('return function(F)'));
  assert.ok(helperSrc);
  assert.equal(helperSrc.includes('S = F.states'), true);
  assert.equal(helperSrc.includes('SD = F.stateDirty'), true);
  assert.equal(helperSrc.includes('BS = F.blockedStates'), true);
  assert.equal(helperSrc.includes('M = F.memories'), false);
  assert.equal(helperSrc.includes('P = F.pins'), false);
  assert.equal(helperSrc.includes('R = F.resistors'), false);

  const f = frame(session, [0, 0, 0, true, 0, 0]);
  assert.equal(session.run(f, 1), 'deadline');
  assert.equal(f.states[stateNames.indexOf('x')], 4);
  assert.equal(f.states[stateNames.indexOf('y')], 9);

  const afterAdd = session.emitStats;
  assert.equal(afterAdd.blocks, 1);
  assert.ok(afterAdd.statements > 0);

  session.remove([0]);
  assert.equal(session.emitStats.blocks, 0);

  session.add([caller.instruction(0, 0)]);
  assert.equal(session.emitStats.blocks, 1);

  session.clear();
  assert.equal(session.emitStats.blocks, 0);
  session.dispose();
});

test('Direct JIT skips writePinIntent when P[pin].intent === value and customWriteIntent is false', () => {
  const hostBinding = {
    ...binding,
    host: true,
    pins: new Map([
      ['p1', 0],
      ['vdd', 1],
    ]),
  };
  const b = builder();
  const res = b.value(
    {
      kind: 'resistor',
      to: { kind: 'pin', name: 'vdd' },
      resistance: b.value({ kind: 'constant', constant: { kind: 'number', value: 25 } }, 'number'),
    },
    'intent',
  );
  const intent = b.value({ kind: 'combineIntents', values: [res] }, 'intent');
  b.operations.push({ kind: 'writeIntent', pin: { kind: 'pin', name: 'p1' }, value: intent });
  b.delay(1);

  const session = compileDirectJit.createSession(hostBinding);
  const sources = captureFactories(() => session.add([b.instruction(0, 0)]));
  const shardSrc = sources.find((src) => src.includes('function stepShard'));
  assert.ok(shardSrc);
  assert.match(shardSrc, /if \(P\[0\]\.intent !== v\d+ \|\| F\.customWriteIntent\)/);

  const f = frame(session, [0, 0, 0, true, 0, 0]);
  const presetIntent = [];
  f.pins = [
    { intent: null, sample: { voltage: 0, level: 'low', status: 'valid' } },
    { intent: null, sample: { voltage: 3.3, level: 'high', status: 'valid' } },
  ];
  f.resistors = [presetIntent];
  let calls = 0;
  f.writePinIntent = (_pinIndex, val) => {
    calls++;
    f.pins[0].intent = val;
  };
  f.host = hostRecorder(() => f.time);

  // First cycle writes because intent is null !== presetIntent.
  assert.equal(session.run(f, 1), 'deadline');
  assert.equal(calls, 1);

  // Second cycle skips writePinIntent because P[0].intent === presetIntent and !F.customWriteIntent.
  assert.equal(session.run(f, 2), 'deadline');
  assert.equal(calls, 1);

  // When customWriteIntent is true, writePinIntent still runs.
  f.customWriteIntent = true;
  assert.equal(session.run(f, 3), 'deadline');
  assert.equal(calls, 2);
  session.dispose();
});

test('deferShardPacking stages cold 1-entry adds without rebuilding sealed shards and packs hot loops on promotion', () => {
  const deferredBinding = { ...binding, shardSize: 2, deferShardPacking: true };
  const session = compileDirectJit.createSession(deferredBinding);
  const sealA = directBlock(0, 2, 1);
  const sealB = directBlock(2, 4, 2);
  session.add([sealA, sealB]);
  const sealedStats = session.stats();
  assert.equal(sealedStats.shards, 1);
  assert.equal(sealedStats.compiledShards, 1);

  // Adding single cold entries must not recompile the sealed shard.
  const coldSources = captureFactories(() => {
    session.add([directBlock(4, 6, 3)]);
    session.add([directBlock(6, 4, 4)]);
  });
  assert.equal(
    coldSources.some((src) => /function stepShard/.test(src)),
    false,
  );
  assert.equal(
    coldSources.some((src) => /function stepEntry/.test(src)),
    true,
  );
  assert.equal(session.stats().compiledShards, 1);

  // Executing the staged 4 -> 6 -> 4 loop promotes both hot entries together into one sealed shard.
  const f = frame(session, [4, 0, 0, true, 0, 0]);
  const promotedSources = captureFactories(() => {
    assert.equal(session.run(f, 20), 'deadline');
  });
  assert.equal(
    promotedSources.some((src) => /function stepShard/.test(src)),
    true,
  );
  assert.equal(session.stats().shards, 2);
  assert.equal(session.stats().compiledShards, 2);
  assert.equal(session.stats().routeRemovals, 0);
  assert.equal(f.states[stateNames.indexOf('x')], 4);

  // Stage one more cold entry and exercise remove, updateDelays, and clear cleanly.
  session.add([directBlock(8, 10, 5)]);
  session.updateDelays(new Map([[8, { counter: 1, cycles: 2 }]]));
  assert.equal(session.stats().compiledShards, 2);
  session.remove([8]);
  assert.equal(session.has(8), false);
  session.clear();
  assert.equal(session.shardCount, 0);
  assert.equal(session.routeCount, 0);
  session.dispose();
});

test('promoted hot loop batch moves into a fresh shard instead of splitting across partial tail and clear isolates constants', () => {
  const deferredBinding = { ...binding, deferShardPacking: true };
  const session = compileDirectJit.createSession(deferredBinding);

  // Fill an initial tail shard past half of SHARD_CODE_BUDGET (~25 KB of heavy constant bodies)
  // so adding a promoted ~25 KB 2-block loop overflows the partial tail and would split without the guard.
  const heavyBlock = (pc, nextPc, opsCount) => {
    const b = builder();
    let acc = b.read('x');
    for (let i = 0; i < opsCount; i++) {
      acc = b.binary('add', acc, b.read('y'));
    }
    b.write('x', acc);
    b.delay(1);
    return b.instruction(pc, nextPc);
  };
  const tailFill = [];
  for (let i = 0; i < 6; i++) tailFill.push(heavyBlock(100 + i, 100 + i + 1, 220));
  session.add(tailFill);
  assert.equal(session.stats().shards, 1);

  // Stage a 2-block loop across non-contiguous PCs that together exceed the remaining budget of shard 1
  // (~24 KB total <= SHARD_CODE_BUDGET, tail.sourceSize + totalSize > SHARD_CODE_BUDGET).
  const loopA = heavyBlock(200, 300, 600);
  const loopB = heavyBlock(300, 200, 600);
  session.add([loopA]);
  session.add([loopB]);
  const f = frame(session, [200, 0, 0, true, 0, 0]);
  const promoted = [];
  const capturePromo = captureFactories(() => {
    assert.equal(session.run(f, 10), 'deadline');
  });
  for (const s of capturePromo) if (/function stepShard/.test(s)) promoted.push(s);
  assert.equal(promoted.length, 1, 'entire promoted hot loop packs into one fresh shard');
  assert.match(promoted[0], /case 200:/);
  assert.match(promoted[0], /case 300:/);
  assert.equal(session.stats().shards, 2);

  // Constants capture isolation across clearCache / clear(): old program keeps its captured constants.
  const cache = compileDirectJit.createCache();
  const bFloat = builder();
  bFloat.write(
    'x',
    bFloat.value({ kind: 'constant', constant: { kind: 'number', value: 12.75 } }, 'number'),
  );
  bFloat.delay(1);
  const oldProg = compileDirectJit([bFloat.instruction(0, 0)], { ...binding, split: true }, cache);
  assert.ok(oldProg);
  compileDirectJit.clearCache(cache);
  const sClear = compileDirectJit.createSession(binding, cache);
  const bFloat2 = builder();
  bFloat2.write(
    'x',
    bFloat2.value({ kind: 'constant', constant: { kind: 'number', value: 99.5 } }, 'number'),
  );
  bFloat2.delay(1);
  sClear.add([bFloat2.instruction(0, 0)]);
  const f1 = frame(oldProg, [0, 0, 0, true, 0, 0]);
  assert.equal(oldProg.run(f1, 1), 'deadline');
  assert.equal(f1.states[stateNames.indexOf('x')], 12.75);
  const f2 = frame(sClear, [0, 0, 0, true, 0, 0]);
  assert.equal(sClear.run(f2, 1), 'deadline');
  assert.equal(f2.states[stateNames.indexOf('x')], 99.5);
  session.dispose();
  sClear.dispose();
});

test('direct jit merges adjacent if blocks, eliminates dead stores/values, and coalesces state barriers', () => {
  const b = builder();
  const cond = b.read('flag');
  const deadCompute = b.binary('add', b.read('x'), b.constant(123));
  const deadFlag = b.binary('notEqual', deadCompute, b.constant(0), 'bool');
  const eleven = b.constant(11);
  const one = b.constant(1);
  const twentyTwo = b.constant(22);
  const seven = b.constant(7);
  b.operations.push({
    kind: 'if',
    condition: cond,
    yes: {
      operations: [
        { kind: 'write', name: 'pc', value: eleven },
        { kind: 'write', name: 'x', value: one },
      ],
    },
  });
  b.operations.push({
    kind: 'if',
    condition: cond,
    yes: {
      operations: [
        { kind: 'write', name: 'pc', value: twentyTwo },
        { kind: 'write', name: 'y', value: seven },
      ],
    },
  });
  void deadFlag;
  b.delay(1);
  const instructions = [b.instruction(0, 99)];
  const program = compileDirectJit(instructions, {
    ...binding,
    blockedStates: new Set(['x', 'y']),
  });
  assert(program);
  const src = generated(program);
  // Two adjacent `if` blocks merged into one `if`, dead pc=11 overwrite eliminated,
  // dead `x + 123` value eliminated, and BS[0] checks coalesced (pc=1 | x=2 | y=4 => 7).
  assert.doesNotMatch(src, /123/);
  assert.doesNotMatch(src, /= 11;/);
  const ifMatches = src.match(/if \(\(typeof/g) ?? [];
  assert.equal(ifMatches.length, 1);
  assert.match(src, /BS\[0\] & 7\b/);

  for (const flag of [true, false]) {
    for (const blocked of [0, 1 << 1, 1 << 2, (1 << 1) | (1 << 2)]) {
      const f = frame(program, [0, 5, 6, flag, 0, 0]);
      f.blockedStates = [blocked];
      const ref = generic(instructions, f.states, f.memories);
      const r1 = program.run(f, 5);
      if (blocked !== 0 && flag) {
        assert.equal(r1, 'invalidated');
        assert.equal(f.publishPending, true);
      } else {
        assert.equal(r1, ref.run(5));
        assert.deepEqual(f.states, ref.states);
      }
    }
  }
});

test('direct jit folds uint32/int32 algebraic identities and caches constant-free helper functions', () => {
  const b = builder();
  const x = b.read('x');
  const masked = b.binary('bitAnd', x, b.constant(0xffff));
  const shr1 = b.binary('shiftRightUnsigned', masked, b.constant(0));
  const minus0 = b.binary('subtract', shr1, b.constant(0));
  const times1 = b.binary('multiply', b.constant(1), minus0);
  const plus0 = b.binary('add', times1, b.constant(0));
  b.write('y', plus0);
  b.delay(1);
  const program = compileDirectJit([b.instruction(0, 0)], binding);
  assert(program);
  const src = generated(program);
  assert.doesNotMatch(src, /H\.shr/);
  assert.doesNotMatch(src, /- 0\)/);
  assert.doesNotMatch(src, /1 \*/);
  assert.doesNotMatch(src, /\+ 0\)/);

  const f = frame(program, [0, -1, 0, true, 0, 0]);
  assert.equal(program.run(f, 2), 'deadline');
  assert.equal(f.states[stateNames.indexOf('y')], 0xffff);

  // Constant-free helper function reuses compiled JSFunction across independent sessions
  const helperFn = (() => {
    const fb = builder();
    const a = fb.value({ kind: 'parameter', index: 0 }, 'number');
    const c = fb.binary('add', a, fb.constant(7));
    fb.operations.push({ kind: 'returnValue', value: c });
    return {
      kind: 'function',
      name: 'addSeven',
      params: [{ name: 'a', type: { kind: 'number' } }],
      returns: { kind: 'number' },
      body: { operations: fb.operations },
    };
  })();
  const makeCallInstr = () => {
    const cb = builder();
    const res = cb.value(
      {
        kind: 'callValue',
        name: 'addSeven',
        pure: true,
        args: [{ kind: 'value', value: cb.read('x') }],
      },
      'number',
    );
    cb.write('y', res);
    cb.delay(1);
    return cb.instruction(0, 0);
  };
  const fnBinding = { ...binding, functions: new Map([['addSeven', helperFn]]) };
  const s1 = compileDirectJit.createSession(fnBinding);
  const s2 = compileDirectJit.createSession(fnBinding);
  let helperCompiles = 0;
  const origFn = Function;
  globalThis.Function = new Proxy(origFn, {
    construct(target, args) {
      const body = args[args.length - 1];
      if (typeof body === 'string' && body.includes('function(F,a0)')) helperCompiles++;
      return Reflect.construct(target, args);
    },
  });
  try {
    s1.add([makeCallInstr()]);
    s2.add([makeCallInstr()]);
  } finally {
    globalThis.Function = origFn;
  }
  assert.equal(helperCompiles, 1, 'second session reuses cached constant-free helper function');
  const f1 = frame(s1, [0, 35, 0, true, 0, 0]);
  const f2 = frame(s2, [0, 35, 0, true, 0, 0]);
  s1.run(f1, 2);
  s2.run(f2, 2);
  assert.equal(f1.states[stateNames.indexOf('y')], 42);
  assert.equal(f2.states[stateNames.indexOf('y')], 42);
  s1.dispose();
  s2.dispose();
});

test('direct jit inlines pure-preamble helper guards so hot shards skip cold calls and keep guard slots resident', () => {
  const guardedFn = (() => {
    const fb = builder();
    const a0 = fb.value({ kind: 'parameter', index: 0 }, 'number');
    const sum = fb.binary('add', a0, fb.constant(1));
    const limit = fb.read('offset');
    const cond = fb.binary('greaterThanOrEqual', sum, limit, 'bool');
    const active = fb.read('flag', 'bool');
    const guardCond = fb.value(
      {
        kind: 'and',
        left: cond,
        right: { type: { kind: 'bool' }, body: { operations: [{ kind: 'yield', value: active }] } },
      },
      'bool',
    );
    const yesOps = [
      { kind: 'write', resource: 'state', name: 'y', value: sum },
      { kind: 'write', resource: 'state', name: 'marker', value: fb.constant(99) },
      { kind: 'write', resource: 'state', name: 'flag', value: fb.constant(false, 'bool') },
      { kind: 'write', resource: 'state', name: 'x', value: fb.constant(0) },
    ];
    fb.operations.push({
      kind: 'if',
      condition: guardCond,
      yes: { operations: yesOps },
    });
    fb.operations.push({ kind: 'returnValue', value: sum });
    return {
      kind: 'function',
      name: 'guardedBump',
      params: [{ name: 'cur', type: { kind: 'number' } }],
      returns: { kind: 'number' },
      body: { operations: fb.operations },
    };
  })();

  const makeBlock = (pc, nextPc) => {
    const b = builder();
    const cur = b.read('x');
    const next = b.value(
      {
        kind: 'callValue',
        name: 'guardedBump',
        pure: false,
        args: [{ kind: 'value', value: cur }],
      },
      'number',
    );
    b.write('x', next);
    b.delay(1);
    return b.instruction(pc, nextPc);
  };
  const instructions = [makeBlock(0, 1), makeBlock(1, 2), makeBlock(2, 0)];
  const fnBinding = {
    ...hostBinding,
    split: true,
    shardSlotLimit: 0,
    functions: new Map([['guardedBump', guardedFn]]),
  };
  const s = compileDirectJit.createSession(fnBinding);
  const sources = captureFactories(() => s.add(instructions));
  const stepSrc = sources.find((src) => src.includes('function stepShard'));
  assert(stepSrc, 'expected sharded step function');
  // The pure preamble (`sum >= limit && flag`) is emitted inline as an `if (...)` around the C[...] call,
  // and `ResidentState` keeps guard/caller state slots (`s1`, `s3`, `s4`) in local variables inside stepShard.
  assert.match(
    stepSrc,
    /if \(\([^;\n]*>=\s*s4\) && [^;\n]*\bs3\b[^;\n]*\)\)\s*\{[\s\S]*?C\[\d+\]\(F,/,
  );
  assert.match(stepSrc, /\bs1 = S\[1\]/);
  assert.match(stepSrc, /\bs3 = S\[3\]/);
  assert.match(stepSrc, /\bs4 = S\[4\]/);

  // Fast path (`sum < limit`) skips slowpath across all 5 steps; slow path (`x` crosses `offset`) runs slowpath once.
  const fFast = frame(s, [0, 0, 0, true, 100, 0]);
  fFast.host = hostRecorder(() => fFast.time);
  assert.equal(s.run(fFast, 5), 'deadline');
  assert.deepEqual(fFast.states, [2, 5, 0, true, 100, 0]);

  const fSlow = frame(s, [0, 0, 0, true, 3, 0]);
  fSlow.host = hostRecorder(() => fSlow.time);
  assert.equal(s.run(fSlow, 5), 'deadline');
  assert.deepEqual(fSlow.states, [2, 5, 3, false, 3, 99]);
  s.dispose();
});

test('artifact binding memoizes deeply-frozen functions without hiding mutations on unfrozen functions', () => {
  const deepFreeze = (obj) => {
    if (obj && typeof obj === 'object') {
      Object.freeze(obj);
      for (const value of Object.values(obj)) deepFreeze(value);
    }
    return obj;
  };
  const makeFn = (increment) => {
    const fb = builder();
    const sum = fb.binary('add', fb.read('x'), fb.constant(increment));
    fb.operations.push({ kind: 'returnValue', value: sum });
    return {
      kind: 'function',
      name: 'bump',
      params: [],
      returns: { kind: 'number' },
      body: { operations: fb.operations },
    };
  };
  const makeInstr = () => {
    const b = builder();
    const v = b.value({ kind: 'callValue', name: 'bump', pure: false, args: [] }, 'number');
    b.write('y', v);
    b.delay(1);
    return b.instruction(0, 0);
  };

  const artifact = compileDirectJit.createArtifactCache();
  const frozenFn1 = deepFreeze(makeFn(7));
  const frozenFn2 = deepFreeze(makeFn(7));
  const s1 = compileDirectJit.createSession(
    { ...binding, split: true, functions: new Map([['bump', frozenFn1]]) },
    undefined,
    artifact,
  );
  s1.add([makeInstr()]);
  const s2 = compileDirectJit.createSession(
    { ...binding, split: true, functions: new Map([['bump', frozenFn2]]) },
    undefined,
    artifact,
  );
  s2.add([makeInstr()]);
  assert.equal(s2.stats().artifactInstructionHits, 1);

  const mutableFn = makeFn(5);
  const s3 = compileDirectJit.createSession(
    { ...binding, split: true, functions: new Map([['bump', mutableFn]]) },
    undefined,
    artifact,
  );
  s3.add([makeInstr()]);
  const f3 = frame(s3, [0, 10, 0, true, 0, 0]);
  s3.run(f3, 1);
  assert.equal(f3.states[stateNames.indexOf('y')], 15);

  mutableFn.body.operations[1].constant.value = 9;
  const s4 = compileDirectJit.createSession(
    { ...binding, split: true, functions: new Map([['bump', mutableFn]]) },
    undefined,
    artifact,
  );
  s4.add([makeInstr()]);
  assert.equal(s4.stats().artifactInstructionMisses, 1);
  const f4 = frame(s4, [0, 10, 0, true, 0, 0]);
  s4.run(f4, 1);
  assert.equal(f4.states[stateNames.indexOf('y')], 19);

  s1.dispose();
  s2.dispose();
  s3.dispose();
  s4.dispose();
});

test('straight-line IR optimizer eliminates overwritten flag bits, dead select arms, and preserves -0 semantics', () => {
  const b1 = builder();
  const y0 = b1.read('y');
  const yLow = b1.binary('bitAnd', y0, b1.constant(0x0fffffff));
  const flag = b1.read('flag', 'bool');
  const highFlag = b1.value(
    {
      kind: 'select',
      condition: flag,
      yes: {
        type: { kind: 'number' },
        body: {
          operations: [
            {
              kind: 'constant',
              result: 100,
              type: { kind: 'number' },
              constant: { kind: 'number', value: 0x80000000 },
            },
            { kind: 'yield', value: 100 },
          ],
        },
      },
      no: {
        type: { kind: 'number' },
        body: {
          operations: [
            {
              kind: 'constant',
              result: 101,
              type: { kind: 'number' },
              constant: { kind: 'number', value: 0 },
            },
            { kind: 'yield', value: 101 },
          ],
        },
      },
    },
    'number',
  );
  const merged1 = b1.binary('bitOr', yLow, highFlag);
  const merged2 = b1.binary('bitOr', merged1, b1.constant(0x01000000));
  b1.write('y', merged2);
  const y1 = b1.read('y');
  const yKeep = b1.binary('bitAnd', y1, b1.constant(0x0fffffff));
  b1.write('y', b1.binary('bitOr', yKeep, b1.constant(0x20000000)));
  // Also fold zeroed bit & dead select branch + load-after-store write('marker').
  const masked = b1.binary('bitAnd', b1.read('x'), b1.constant(65023));
  const bit512 = b1.binary('bitAnd', masked, b1.constant(512));
  const deadCond = b1.binary('notEqual', bit512, b1.constant(0), 'bool');
  const picked = b1.value(
    {
      kind: 'select',
      condition: deadCond,
      yes: {
        type: { kind: 'number' },
        body: {
          operations: [
            {
              kind: 'constant',
              result: 102,
              type: { kind: 'number' },
              constant: { kind: 'number', value: 999999 },
            },
            { kind: 'yield', value: 102 },
          ],
        },
      },
      no: {
        type: { kind: 'number' },
        body: {
          operations: [
            {
              kind: 'constant',
              result: 103,
              type: { kind: 'number' },
              constant: { kind: 'number', value: 42 },
            },
            { kind: 'yield', value: 103 },
          ],
        },
      },
    },
    'number',
  );
  b1.write('marker', b1.constant(0));
  b1.write('marker', b1.binary('bitOr', b1.read('marker'), picked));
  b1.delay(1);

  const s = compileDirectJit.createSession({ ...binding, split: true, shardSlotLimit: 0 });
  const sources = captureFactories(() => s.add([b1.instruction(0, 0)]));
  const stepSrc = sources.find((src) => src.includes('function stepShard'));
  assert(stepSrc);
  assert.equal(stepSrc.includes('2147483648'), false, 'overwritten flag bit eliminated');
  assert.equal(stepSrc.includes('999999'), false, 'dead select arm eliminated');
  assert.equal(stepSrc.includes('S[5] = 0;'), false, 'dead store to marker eliminated');

  const f = frame(s, [0, 0xffff, 0xf000000a, true, 0, 7]);
  s.run(f, 1);
  assert.equal(f.states[stateNames.indexOf('y')], 0x2100000a);
  assert.equal(f.states[stateNames.indexOf('marker')], 42);
  s.dispose();

  // Signed-zero preservation: unknownState + 0 normalizes -0 to +0, while -0 - 0 preserves -0.
  const b2 = builder();
  const xPlusZero = b2.binary('add', b2.read('x'), b2.constant(0));
  const yMinusZero = b2.binary(
    'subtract',
    b2.binary('multiply', b2.read('y'), b2.constant(1)),
    b2.constant(0),
  );
  b2.write('x', xPlusZero);
  b2.write('y', yMinusZero);
  b2.delay(1);
  const s2 = compileDirectJit.createSession(binding);
  s2.add([b2.instruction(0, 0)]);
  const f2 = frame(s2, [0, -0, -0, true, 0, 0]);
  s2.run(f2, 1);
  assert.equal(Object.is(f2.states[stateNames.indexOf('x')], 0), true);
  assert.equal(Object.is(f2.states[stateNames.indexOf('y')], -0), true);
  s2.dispose();
});

test('binding.constants folds const reads in instructions and functions and keys artifacts', () => {
  const addScaled = {
    kind: 'function',
    name: 'addScaled',
    pure: true,
    params: [{ name: 'v', type: { kind: 'number' } }],
    returns: { kind: 'number' },
    body: {
      operations: [
        { kind: 'parameter', index: 0, result: 0, type: { kind: 'number' } },
        { kind: 'read', resource: 'const', name: 'kMul', result: 1, type: { kind: 'number' } },
        {
          kind: 'binary',
          operator: 'multiply',
          left: 0,
          right: 1,
          result: 2,
          type: { kind: 'number' },
        },
        { kind: 'returnValue', value: 2 },
      ],
    },
  };
  const b = builder();
  const xVal = b.read('x');
  const bias = b.value({ kind: 'read', resource: 'const', name: 'kBias' }, 'number');
  const scaled = b.value(
    { kind: 'callValue', name: 'addScaled', pure: true, args: [{ kind: 'value', value: xVal }] },
    'number',
  );
  b.write('y', b.binary('add', scaled, bias));
  b.delay(1);
  const inst = b.instruction(0, 0);

  const artifact = compileDirectJit.createArtifactCache();
  const functions = new Map([['addScaled', addScaled]]);
  const s1 = compileDirectJit.createSession(
    {
      ...binding,
      functions,
      constants: new Map([
        ['kBias', 10],
        ['kMul', 3],
      ]),
    },
    compileDirectJit.createCache(),
    artifact,
  );
  const src1 = captureFactories(() => s1.add([inst])).join('\n');
  assert.equal(src1.includes('kBias'), false, 'const reads fold without host.read');
  const f1 = frame(s1, [0, 4, 0, true, 0, 0]);
  s1.run(f1, 1);
  assert.equal(f1.states[stateNames.indexOf('y')], 22);
  assert.equal(s1.has(0), true);
  assert.equal(s1.stats().routes, 1);

  const s2 = compileDirectJit.createSession(
    {
      ...binding,
      functions,
      constants: new Map([
        ['kBias', 20],
        ['kMul', 5],
      ]),
    },
    compileDirectJit.createCache(),
    artifact,
  );
  s2.add([inst]);
  assert.equal(s2.has(0), true);
  assert.equal(s2.stats().artifactInstructionHits, 0);
  const f2 = frame(s2, [0, 4, 0, true, 0, 0]);
  s2.run(f2, 1);
  assert.equal(f2.states[stateNames.indexOf('y')], 40);

  const s3 = compileDirectJit.createSession(
    {
      ...binding,
      functions,
      constants: new Map([
        ['kBias', 20],
        ['kMul', 5],
      ]),
    },
    compileDirectJit.createCache(),
    artifact,
  );
  s3.add([inst]);
  assert.ok(s3.stats().artifactInstructionHits > 0);
  const f3 = frame(s3, [0, 4, 0, true, 0, 0]);
  s3.run(f3, 1);
  assert.equal(f3.states[stateNames.indexOf('y')], 40);

  s1.dispose();
  s2.dispose();
  s3.dispose();
});

test('Direct JIT compiles functions with enum parameters and return values', () => {
  const enumType = { kind: 'enum', name: 'Mode' };
  const pickMode = {
    kind: 'function',
    name: 'pickMode',
    pure: true,
    params: [
      { name: 'fast', type: { kind: 'bool' } },
      { name: 'fallback', type: enumType },
    ],
    returns: enumType,
    body: {
      operations: [
        { kind: 'parameter', index: 0, result: 0, type: { kind: 'bool' } },
        {
          kind: 'if',
          condition: 0,
          yes: {
            operations: [
              {
                kind: 'constant',
                result: 1,
                type: enumType,
                constant: { kind: 'enum', name: 'Mode', member: 'fast' },
              },
              { kind: 'returnValue', value: 1 },
            ],
          },
        },
        { kind: 'parameter', index: 1, result: 2, type: enumType },
        { kind: 'returnValue', value: 2 },
      ],
    },
  };
  const b = builder();
  const flag = b.read('flag', 'bool');
  const slow = b.value(
    { kind: 'constant', constant: { kind: 'enum', name: 'Mode', member: 'slow' } },
    'enum',
  );
  b.operations[b.operations.length - 1].type = enumType;
  const chosen = b.value(
    {
      kind: 'callValue',
      name: 'pickMode',
      pure: true,
      args: [
        { kind: 'value', value: flag },
        { kind: 'value', value: slow },
      ],
    },
    'enum',
  );
  b.operations[b.operations.length - 1].type = enumType;
  const echoed = b.value(
    {
      kind: 'callValue',
      name: 'pickMode',
      pure: true,
      args: [
        { kind: 'value', value: b.constant(false) },
        { kind: 'value', value: chosen },
      ],
    },
    'enum',
  );
  b.operations[b.operations.length - 1].type = enumType;
  const fastLit = b.value(
    { kind: 'constant', constant: { kind: 'enum', name: 'Mode', member: 'fast' } },
    'enum',
  );
  b.operations[b.operations.length - 1].type = enumType;
  const isFast = b.binary('equal', echoed, fastLit, 'bool');
  b.operations.push({
    kind: 'if',
    condition: isFast,
    yes: {
      operations: [
        {
          kind: 'constant',
          result: 200,
          type: { kind: 'number' },
          constant: { kind: 'number', value: 100 },
        },
        { kind: 'write', resource: 'state', name: 'marker', value: 200 },
      ],
    },
    no: {
      operations: [
        {
          kind: 'constant',
          result: 201,
          type: { kind: 'number' },
          constant: { kind: 'number', value: 200 },
        },
        { kind: 'write', resource: 'state', name: 'marker', value: 201 },
      ],
    },
  });
  b.delay(1);

  const session = compileDirectJit.createSession(
    { ...binding, functions: new Map([['pickMode', pickMode]]) },
    compileDirectJit.createCache(),
  );
  session.add([b.instruction(0, 0)]);
  assert.equal(session.has(0), true);
  assert.equal(session.stats().routes, 1);

  const fastFrame = frame(session, [0, 0, 0, true, 0, 0]);
  session.run(fastFrame, 1);
  assert.equal(fastFrame.states[stateNames.indexOf('marker')], 100);

  const slowFrame = frame(session, [0, 0, 0, false, 0, 0]);
  session.run(slowFrame, 1);
  assert.equal(slowFrame.states[stateNames.indexOf('marker')], 200);
  session.dispose();
});

test('multiple concurrent internal traces share one resident shard and dispose independently', () => {
  const session = compileDirectJit.createSession(binding, compileDirectJit.createCache());
  session.add([
    directBlock(0, 2, 1),
    directBlock(2, 4, 2),
    directBlock(4, 6, 3),
    directBlock(6, 0, 4),
  ]);
  assert.equal(session.shardCount, 1);
  const compiled = session.stats().compiledShards;
  const seenA = [];
  const seenB = [];
  const traceA = session.installTrace(
    0,
    (f) => {
      seenA.push([f.time, f.states[0]]);
      return undefined;
    },
    true,
  );
  const traceB = session.installTrace(
    4,
    (f) => {
      seenB.push([f.time, f.states[0]]);
      return undefined;
    },
    true,
  );
  assert.ok(traceA?.active);
  assert.ok(traceB?.active);
  assert.equal(session.stats().compiledShards, compiled, 'installation only changes routes');

  const f1 = frame(session);
  f1.states[0] = 2;
  assert.equal(session.run(f1, 6), 'deadline');
  assert.deepEqual(seenB, [
    [1, 4],
    [5, 4],
  ]);
  assert.deepEqual(seenA, [[3, 0]]);
  assert.equal(f1.states[1], 3);
  assert.equal(session.stats().compiledShards, compiled + 1, 'one fallback for both heads');

  traceA.dispose();
  assert.equal(traceA.active, false);
  assert.equal(traceB.active, true);
  assert.equal(session.stats().compiledShards, compiled + 1);
  const seenACount = seenA.length;
  const f2 = frame(session);
  f2.states[0] = 2;
  assert.equal(session.run(f2, 6), 'deadline');
  assert.equal(seenA.length, seenACount);
  assert.equal(seenB.length, 4);
  assert.equal(f2.states[1], 3);
  assert.equal(session.stats().compiledShards, compiled + 2, 'fallback for the remaining head');

  traceB.dispose();
  assert.equal(traceB.active, false);
  const seenBCount = seenB.length;
  const f3 = frame(session);
  f3.states[0] = 2;
  assert.equal(session.run(f3, 6), 'deadline');
  assert.equal(seenA.length, seenACount);
  assert.equal(seenB.length, seenBCount);
  assert.equal(f3.states[1], 3);
  assert.equal(session.stats().compiledShards, compiled + 2, 'last release restores the base');
  session.dispose();
});

test('internal trace hits and bulk release leave no unused fallbacks and preserve an old suffix', () => {
  const session = compileDirectJit.createSession(binding, compileDirectJit.createCache());
  const withSuffix = (value) => {
    const b = builder();
    b.delay(3);
    b.write('marker', b.constant(value));
    return b.instruction(0, 2);
  };
  session.add([withSuffix(41), directBlock(2, 4, 2), directBlock(4, 0, 3)]);
  assert.equal(session.shardCount, 1);
  const compiled = session.stats().compiledShards;
  const hit = (f) => {
    f.states[0] = 8;
    f.stateDirty[0] |= 1;
    f.time++;
    return 8;
  };
  for (let round = 0; round < 3; round++) {
    const traces = [0, 2, 4].map((pc) => session.installTrace(pc, hit, true));
    assert.ok(traces.every((trace) => trace?.active));
    assert.equal(session.run(frame(session), 2), 'untranslated');
    for (const trace of traces) trace.dispose();
    assert.equal(session.stats().compiledShards, compiled);
  }

  const stale = [0, 2, 4].map((pc) => session.installTrace(pc, () => undefined, true));
  const suspended = frame(session);
  assert.equal(session.run(suspended, 1), 'deadline');
  assert.notEqual(suspended.resume, 0);
  assert.equal(suspended.states[5], 0);
  assert.equal(session.stats().compiledShards, compiled + 1);
  session.add([withSuffix(42)]);
  assert.ok(stale.every((trace) => !trace.active));
  assert.equal(session.stats().compiledShards, compiled + 2, 'only the replacement shard');
  assert.equal(session.run(suspended, 4), 'deadline');
  assert.equal(suspended.states[5], 41);
  const fresh = frame(session);
  assert.equal(session.run(fresh, 4), 'deadline');
  assert.equal(fresh.states[5], 42);

  const pending = [0, 2, 4].map((pc) => session.installTrace(pc, () => undefined, true));
  assert.ok(pending.every((trace) => trace?.active));
  session.dispose();
  assert.ok(pending.every((trace) => !trace.active));
  assert.equal(session.stats().compiledShards, compiled + 2);
});

test('an entry trace keeps using the current internal trace fallback', () => {
  const session = compileDirectJit.createSession(binding, compileDirectJit.createCache());
  session.add([directBlock(0, 2, 1), directBlock(2, 4, 2), directBlock(4, 0, 3)]);
  const compiled = session.stats().compiledShards;
  const first = session.installTrace(0, () => undefined, true);
  const entry = session.installTrace(2, () => undefined);
  const seen = [];
  const next = session.installTrace(
    4,
    (f) => {
      seen.push(f.time);
      return undefined;
    },
    true,
  );
  assert.ok(first?.active && entry?.active && next?.active);
  first.dispose();
  const startAtEntry = () => frame(session, [2, 0, 0, true, 0, 0]);
  assert.equal(session.run(startAtEntry(), 2), 'deadline');
  assert.deepEqual(seen, [1]);
  assert.equal(session.stats().compiledShards, compiled + 1);

  next.dispose();
  assert.equal(session.run(startAtEntry(), 2), 'deadline');
  entry.dispose();
  assert.equal(session.run(startAtEntry(), 2), 'deadline');
  assert.deepEqual(seen, [1]);
  assert.equal(session.stats().compiledShards, compiled + 1);
  session.dispose();
});

test('issue #434: bitAnd with 0xffffffff on high-bit uint32 preserves >>> 0 in Direct JIT instructions and helpers', () => {
  const helper = {
    kind: 'function',
    name: 'timDistance',
    params: [],
    returns: { kind: 'number' },
    pure: false,
    body: {
      operations: [
        {
          kind: 'constant',
          result: 0,
          type: { kind: 'number' },
          constant: { kind: 'number', value: 0 },
        },
        {
          kind: 'constant',
          result: 1,
          type: { kind: 'number' },
          constant: { kind: 'number', value: 4 },
        },
        { kind: 'load32le', result: 2, type: { kind: 'number' }, memory: ram, offset: 0 },
        { kind: 'load32le', result: 3, type: { kind: 'number' }, memory: ram, offset: 1 },
        {
          kind: 'constant',
          result: 4,
          type: { kind: 'number' },
          constant: { kind: 'number', value: 0xffffffff },
        },
        {
          kind: 'binary',
          result: 5,
          type: { kind: 'number' },
          operator: 'bitAnd',
          left: 2,
          right: 4,
        },
        {
          kind: 'binary',
          result: 6,
          type: { kind: 'number' },
          operator: 'shiftRightUnsigned',
          left: 5,
          right: 0,
        },
        {
          kind: 'binary',
          result: 7,
          type: { kind: 'number' },
          operator: 'bitAnd',
          left: 3,
          right: 4,
        },
        {
          kind: 'binary',
          result: 8,
          type: { kind: 'number' },
          operator: 'shiftRightUnsigned',
          left: 7,
          right: 0,
        },
        {
          kind: 'binary',
          result: 9,
          type: { kind: 'number' },
          operator: 'subtract',
          left: 8,
          right: 6,
        },
        { kind: 'returnValue', value: 9 },
      ],
    },
  };

  const inst = builder();
  const c0 = inst.constant(0);
  const c4 = inst.constant(4);
  const cMask = inst.constant(0xffffffff);
  const cnt = inst.value({ kind: 'load32le', memory: ram, offset: c0 });
  const arr = inst.value({ kind: 'load32le', memory: ram, offset: c4 });
  const maskedCnt = inst.binary('bitAnd', cnt, cMask);
  const u32Cnt = inst.binary('shiftRightUnsigned', maskedCnt, c0);
  const maskedArr = inst.binary('bitAnd', arr, cMask);
  const u32Arr = inst.binary('shiftRightUnsigned', maskedArr, c0);
  const diff = inst.binary('subtract', u32Arr, u32Cnt);
  inst.write('x', diff);
  const helperDiff = inst.value({ kind: 'callValue', name: 'timDistance', args: [] });
  inst.write('y', helperDiff);
  inst.delay(1);

  const session = compileDirectJit.createSession(
    { ...binding, functions: new Map([['timDistance', helper]]) },
    compileDirectJit.createCache(),
  );
  session.add([inst.instruction(0, 2)]);
  const f = frame(session, undefined, new Array(8).fill(0));
  const view = new DataView(f.memories[0].buffer);
  view.setUint32(0, 0xfffffffe, true);
  view.setUint32(4, 0xffffffff, true);
  assert.equal(session.run(f, 1), 'deadline');
  assert.equal(f.states[1], 1);
  assert.equal(f.states[2], 1);

  // Also ensure 0xfffffff0 - 0xfffffffe handles bit-31 operands without negative wrap.
  view.setUint32(0, 0xfffffff0, true);
  view.setUint32(4, 0xfffffffe, true);
  f.states[0] = 0;
  assert.equal(session.run(f, 2), 'deadline');
  assert.equal(f.states[1], 14);
  assert.equal(f.states[2], 14);
  session.dispose();
});

test('issue #435: residentShardProgram, stagedEntryProgram, and outlinePrefix handle >130k emitted lines without stack overflow', () => {
  const b = builder();
  const flagVal = b.read('flag', 'bool');

  const noOps = [];
  let nid = 0;
  const nConst = (val) => {
    const result = 1000 + nid++;
    noOps.push({
      kind: 'constant',
      result,
      type: { kind: 'number' },
      constant: { kind: 'number', value: val },
    });
    return result;
  };
  const off = nConst(0);
  const byteVal = nConst(42);
  // 45_000 store8 operations emit 135_000 JS lines (> V8 function argument limit).
  for (let i = 0; i < 45_000; i++) {
    noOps.push({ kind: 'store8', memory: ram, offset: off, value: byteVal });
  }
  const yesOps = [
    {
      kind: 'constant',
      result: 200_000,
      type: { kind: 'number' },
      constant: { kind: 'number', value: 7 },
    },
    { kind: 'write', name: 'x', value: 200_000 },
  ];
  b.operations.push({
    kind: 'if',
    condition: flagVal,
    yes: { operations: yesOps },
    no: { operations: noOps },
  });
  b.delay(0);

  const largeInst = b.instruction(0, 2);
  const follow = builder();
  follow.write('y', follow.constant(2));
  follow.delay(1);
  const followInst = follow.instruction(2, 2);

  // 1) residentShardProgram + outlinePrefix (>130k outlined lines)
  const residentSession = compileDirectJit.createSession(binding, compileDirectJit.createCache());
  residentSession.add([largeInst, followInst]);
  const fResident = frame(residentSession, [0, 0, 0, true, 0, 0], [0, 0, 0]);
  assert.equal(residentSession.run(fResident, 1), 'deadline');
  assert.equal(fResident.states[1], 7);
  assert.equal(fResident.states[2], 2);

  const fOutlined = frame(residentSession, [0, 0, 0, false, 0, 0], [0, 0, 0]);
  assert.equal(residentSession.run(fOutlined, 1), 'deadline');
  assert.equal(fOutlined.memories[0][0], 42);
  assert.equal(fOutlined.states[2], 2);
  residentSession.dispose();

  // 2) stagedEntryProgram (single entry with deferShardPacking: true)
  const stagedSession = compileDirectJit.createSession(
    { ...binding, deferShardPacking: true },
    compileDirectJit.createCache(),
  );
  stagedSession.add([largeInst]);
  stagedSession.add([followInst]);
  const fStaged = frame(stagedSession, [0, 0, 0, false, 0, 0], [0, 0, 0]);
  assert.equal(stagedSession.run(fStaged, 1), 'deadline');
  assert.equal(fStaged.memories[0][0], 42);
  assert.equal(fStaged.states[2], 2);
  stagedSession.dispose();
});

test('Direct JIT compiles helpers containing while loops with exact interpreted parity', () => {
  let id = 0;
  const nVal = { kind: 'parameter', index: 0, result: id++, type: { kind: 'number' } };
  const zero = {
    kind: 'constant',
    constant: { kind: 'number', value: 0 },
    result: id++,
    type: { kind: 'number' },
  };
  const one = {
    kind: 'constant',
    constant: { kind: 'number', value: 1 },
    result: id++,
    type: { kind: 'number' },
  };
  const iReadTest = { kind: 'localRead', local: 0, result: id++, type: { kind: 'number' } };
  const condVal = {
    kind: 'binary',
    operator: 'lessThan',
    left: iReadTest.result,
    right: nVal.result,
    result: id++,
    type: { kind: 'bool' },
  };
  const iReadBody = { kind: 'localRead', local: 0, result: id++, type: { kind: 'number' } };
  const yRead = {
    kind: 'read',
    resource: 'state',
    name: 'y',
    result: id++,
    type: { kind: 'number' },
  };
  const inc1 = {
    kind: 'binary',
    operator: 'add',
    left: iReadBody.result,
    right: one.result,
    result: id++,
    type: { kind: 'number' },
  };
  const yNext = {
    kind: 'binary',
    operator: 'add',
    left: yRead.result,
    right: inc1.result,
    result: id++,
    type: { kind: 'number' },
  };
  const iNext = {
    kind: 'binary',
    operator: 'add',
    left: iReadBody.result,
    right: one.result,
    result: id++,
    type: { kind: 'number' },
  };
  const retRead = {
    kind: 'read',
    resource: 'state',
    name: 'y',
    result: id,
    type: { kind: 'number' },
  };

  const helperFn = {
    params: [{ name: 'n', type: { kind: 'number' } }],
    returns: { kind: 'number' },
    body: {
      operations: [
        nVal,
        zero,
        one,
        { kind: 'local', local: 0, type: { kind: 'number' }, initial: zero.result },
        {
          kind: 'while',
          test: {
            type: { kind: 'bool' },
            body: {
              operations: [iReadTest, condVal, { kind: 'yield', value: condVal.result }],
            },
          },
          body: {
            operations: [
              iReadBody,
              yRead,
              inc1,
              yNext,
              { kind: 'write', name: 'y', value: yNext.result },
              { kind: 'store8', memory: ram, offset: iReadBody.result, value: inc1.result },
              iNext,
              { kind: 'localWrite', local: 0, value: iNext.result },
            ],
          },
        },
        retRead,
        { kind: 'returnValue', value: retRead.result },
      ],
    },
  };

  const caller = builder();
  const arg = caller.constant(4);
  const res = caller.value({
    kind: 'callValue',
    name: 'sumSteps',
    args: [{ kind: 'value', value: arg }],
  });
  caller.write('x', res);
  caller.delay(1);

  const session = compileDirectJit.createSession({
    ...binding,
    functions: new Map([['sumSteps', helperFn]]),
  });
  const sources = captureFactories(() => session.add([caller.instruction(0, 99)]));
  const helperSrc = sources.find((s) => s.includes('return function(F,a0)'));
  assert.ok(helperSrc, 'while helper should compile directly to JS helper function');

  const f = frame(session, [0, 0, 10, true, 0, 0], [0, 0, 0, 0, 0]);
  f.blockedStates = [1 << stateNames.indexOf('y')];
  assert.equal(session.run(f, 5), 'invalidated');
  assert.equal(f.states[stateNames.indexOf('x')], 20);
  assert.equal(f.states[stateNames.indexOf('y')], 20);
  assert.deepEqual([...f.memories[0].slice(0, 4)], [1, 2, 3, 4]);
  assert.equal(f.publishPending, true);
  session.dispose();
});

test('Direct JIT supports sample, intent, optional, and enum locals with reference parity', () => {
  const b = builder();
  const sampleVal = b.value({ kind: 'readSample', pin: { kind: 'pin', name: 'p1' } }, 'sample');
  b.operations.push({ kind: 'local', local: 0, type: { kind: 'sample' }, initial: sampleVal });
  const sampleRead = b.value({ kind: 'localRead', local: 0 }, 'sample');
  const levelStr = b.value({ kind: 'field', value: sampleRead, field: 'level' }, 'string');
  const highStr = b.value(
    { kind: 'constant', constant: { kind: 'string', value: 'high' } },
    'string',
  );
  const levelHigh = b.binary('equal', levelStr, highStr, 'bool');

  const resA = b.value(
    { kind: 'resistor', to: { kind: 'pin', name: 'p2' }, resistance: b.constant(100) },
    'intent',
  );
  const resB = b.value({ kind: 'combineIntents', values: [] }, 'intent');
  b.operations.push({ kind: 'local', local: 1, type: { kind: 'intent' }, initial: resA });
  const intentFirst = b.value({ kind: 'localRead', local: 1 }, 'intent');
  const intentSame = b.binary('equal', intentFirst, resA, 'bool');
  b.operations.push({ kind: 'localWrite', local: 1, value: resB });
  const intentSecond = b.value({ kind: 'localRead', local: 1 }, 'intent');
  const intentDiff = b.binary('equal', intentSecond, resA, 'bool');
  b.operations.push({ kind: 'writeIntent', pin: { kind: 'pin', name: 'p2' }, value: intentSecond });

  const optNone = b.value({ kind: 'field', value: sampleRead, field: 'empty' }, 'optional');
  const optVal = b.value({ kind: 'optional', value: b.constant(11) }, 'optional');
  b.operations.push({ kind: 'local', local: 2, type: { kind: 'optional' }, initial: optNone });
  const optFirst = b.value({ kind: 'localRead', local: 2 }, 'optional');
  const wasNone = b.value({ kind: 'isNone', value: optFirst }, 'bool');
  b.operations.push({ kind: 'localWrite', local: 2, value: optVal });
  const optSecond = b.value({ kind: 'localRead', local: 2 }, 'optional');
  const optEq = b.binary('equal', optSecond, optVal, 'bool');
  const unpacked = b.value({ kind: 'nonNull', value: optSecond }, 'number');

  const modeFast = b.value(
    { kind: 'constant', constant: { kind: 'enum', name: 'Mode', member: 'Fast' } },
    'enum',
  );
  b.operations.push({ kind: 'local', local: 3, type: { kind: 'enum' }, initial: modeFast });
  const modeRead = b.value({ kind: 'localRead', local: 3 }, 'enum');
  b.write('marker', modeRead);
  b.write('x', unpacked);
  b.write(
    'flag',
    b.binary(
      'equal',
      b.binary('equal', levelHigh, intentSame, 'bool'),
      b.binary('equal', wasNone, optEq, 'bool'),
      'bool',
    ),
  );
  b.write('y', b.binary('equal', intentDiff, b.constant(false), 'bool'));
  b.delay(1);

  const instructions = [b.instruction(0, 99)];
  const session = compileDirectJit.createSession(hostBinding, compileDirectJit.createCache());
  session.add(instructions);
  assert.equal(
    session.stats().routes,
    1,
    'instruction with non-scalar locals should compile directly',
  );

  const f = frame(session, [0, 0, false, false, 0, 0]);
  const jitRecorder = hostRecorder(() => f.time);
  f.host = jitRecorder;
  const reference = generic(instructions, f.states, f.memories, (machine) =>
    hostRecorder(() => machine.time),
  );
  assert.equal(session.run(f, 5), 'untranslated');
  assert.equal(reference.run(5), 'fallback');
  assert.deepEqual(f.states, reference.states);
  assert.deepEqual(jitRecorder.entries, reference.log);

  const pair = duet(instructions, {
    binding: hostBinding,
    host: true,
    states: [0, 0, false, false, 0, 0],
  });
  assert.equal(pair.run(5), 'fallback');

  assert.equal(f.states[stateNames.indexOf('x')], 11);
  assert.equal(f.states[stateNames.indexOf('y')], true);
  assert.equal(f.states[stateNames.indexOf('flag')], true);
  assert.equal(f.states[stateNames.indexOf('marker')], 'Fast');
  assert.equal(
    jitRecorder.entries.some((entry) => entry[0] === 'intent' && entry[1] === 'p2'),
    true,
  );
  session.dispose();
});
