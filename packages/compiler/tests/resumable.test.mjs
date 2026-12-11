import assert from 'node:assert/strict';
import test from 'node:test';
import { compileBody, compileResumableBody, RESUMABLE_TICKS } from '../dist/index.js';

/**
 * Differential tests for suspension-aware fusion: a control-flow subtree without a
 * suspension point stays inside one machine block and must produce exactly the generator
 * body's host operations, in the same order. Guarded `break`/`continue` and `return`
 * keep their blocks, so the block count shows which form was taken.
 */

let nextResultId = 0;
const numberType = Object.freeze({ kind: 'number' });
const booleanType = Object.freeze({ kind: 'bool' });
const comparisons = new Set([
  'lessThan',
  'lessThanOrEqual',
  'greaterThan',
  'greaterThanOrEqual',
  'equal',
  'notEqual',
]);

function builder(operations) {
  const value = (operation, type = numberType) => {
    const result = nextResultId++;
    operations.push({ ...operation, result, type });
    return result;
  };
  const statement = (operation) => operations.push(operation);
  return {
    constant: (literal) =>
      typeof literal === 'boolean'
        ? value({ kind: 'constant', constant: { kind: 'bool', value: literal } }, booleanType)
        : value({ kind: 'constant', constant: { kind: 'number', value: literal } }),
    read: (name) => value({ kind: 'read', resource: 'state', name }),
    binary: (operator, left, right) =>
      value(
        { kind: 'binary', operator, left, right },
        comparisons.has(operator) ? booleanType : numberType,
      ),
    localRead: (id) => value({ kind: 'localRead', local: id }),
    local: (id, initial) => statement({ kind: 'local', local: id, type: numberType, initial }),
    localWrite: (id, input) => statement({ kind: 'localWrite', local: id, value: input }),
    write: (name, input) => statement({ kind: 'write', resource: 'state', name, value: input }),
    send: (channel, input) => statement({ kind: 'send', channel, value: input }),
    wait: (duration) => statement({ kind: 'wait', duration }),
    break: () => statement({ kind: 'break' }),
    continue: () => statement({ kind: 'continue' }),
    return: () => statement({ kind: 'return' }),
    if: (condition, yes, no) =>
      statement({
        kind: 'if',
        condition,
        yes: { operations: nested(yes) },
        ...(no ? { no: { operations: nested(no) } } : {}),
      }),
    loop: (body) => statement({ kind: 'loop', body: { operations: nested(body) } }),
    while: (test, body) => {
      const testOperations = [];
      const condition = test(builder(testOperations));
      testOperations.push({ kind: 'yield', value: condition });
      return statement({
        kind: 'while',
        test: { type: booleanType, body: { operations: testOperations } },
        body: { operations: nested(body) },
      });
    },
    match: (input, arms, otherwise) =>
      statement({
        kind: 'match',
        value: input,
        arms: arms.map(([pattern, arm]) => ({ pattern, body: { operations: nested(arm) } })),
        ...(otherwise ? { otherwise: { operations: nested(otherwise) } } : {}),
      }),
  };
}

function nested(callback) {
  const operations = [];
  callback(builder(operations));
  return operations;
}

function host(initial) {
  const states = new Map(Object.entries(initial));
  const events = [];
  return {
    states,
    events,
    read(kind, name) {
      events.push(['read', kind, name]);
      return states.get(name);
    },
    write(name, input) {
      events.push(['write', name, input]);
      states.set(name, input);
    },
    send(channel, input) {
      events.push(['send', channel, input]);
    },
    assert(condition, message) {
      events.push(['assert', condition, message]);
      if (condition !== true) throw new Error(message === undefined ? 'assert' : String(message));
    },
  };
}

function runGenerator(body, executionHost) {
  const iterator = body(executionHost);
  for (let guard = 0; guard < 1000; guard++) {
    const step = iterator.next();
    if (step.done) return;
    assert.equal(step.value.kind, 'ticks');
  }
  throw new Error('generator body did not finish');
}

function runResumable(program, executionHost) {
  const frame = {
    pc: program.start,
    slots: new Array(program.slotCount),
    kind: 0,
    duration: 0,
    channel: '',
    value: undefined,
  };
  for (let guard = 0; guard < 1000; guard++) {
    if (!program.run(executionHost, undefined, undefined, frame)) return;
    assert.equal(frame.kind, RESUMABLE_TICKS);
  }
  throw new Error('resumable body did not finish');
}

/** Runs both forms on the same body and returns the admitted resumable program. */
function differential(body, initial = {}) {
  const region = { operations: nested(body) };
  const generic = host(initial);
  runGenerator(compileBody(region), generic);
  const program = compileResumableBody(region);
  assert.ok(program, 'the body stays admitted');
  const fused = host(initial);
  runResumable(program, fused);
  assert.deepEqual(fused.events, generic.events, 'same host operations in the same order');
  assert.deepEqual([...fused.states], [...generic.states], 'same final state');
  return program;
}

function controlFlow(extra) {
  return (b) => {
    b.local(0, b.constant(0));
    b.if(
      b.read('flag'),
      (yes) => yes.write('a', yes.constant(1)),
      (no) => no.write('a', no.constant(2)),
    );
    b.match(
      b.read('code'),
      [[{ kind: 'number', value: 1 }, (arm) => arm.send('out', arm.constant(10))]],
      (otherwise) => otherwise.send('out', otherwise.constant(20)),
    );
    b.loop((body) => {
      body.localWrite(0, body.binary('add', body.localRead(0), body.constant(1)));
      extra(body);
      body.break();
    });
    b.while(
      (condition) => condition.binary('lessThan', condition.localRead(0), condition.constant(4)),
      (body) => {
        body.localWrite(0, body.binary('add', body.localRead(0), body.constant(1)));
        body.continue();
      },
    );
    b.send('out', b.localRead(0));
  };
}

test('suspension-free if, match and loops stay in one block', () => {
  const finish = (b) => {
    b.wait(b.constant(5));
    b.send('out', b.constant(99));
  };
  const fused = differential(
    (b) => {
      controlFlow(() => {})(b);
      finish(b);
    },
    { flag: true, code: 1, a: 0 },
  );
  const blocked = differential(
    (b) => {
      controlFlow((body) => body.wait(body.constant(1)))(b);
      finish(b);
    },
    { flag: true, code: 1, a: 0 },
  );
  assert.ok(fused.blocks < blocked.blocks, 'fused control flow needs fewer blocks');
});

test('nested fused loops send an inner break to the inner loop only', () => {
  const program = differential((b) => {
    b.local(0, b.constant(0));
    b.loop((outer) => {
      outer.loop((inner) => {
        inner.localWrite(0, inner.binary('add', inner.localRead(0), inner.constant(10)));
        inner.break();
      });
      outer.localWrite(0, outer.binary('add', outer.localRead(0), outer.constant(1)));
      outer.break();
    });
    b.send('out', b.localRead(0));
  });
  const probe = host({});
  runResumable(program, probe);
  assert.deepEqual(probe.events.at(-1), ['send', 'out', 11]);
});

test('a break or continue under an if keeps the whole loop in blocks', () => {
  const fused = differential((b) => {
    b.local(0, b.constant(0));
    b.while(
      (condition) => condition.binary('lessThan', condition.localRead(0), condition.constant(3)),
      (body) => {
        body.localWrite(0, body.binary('add', body.localRead(0), body.constant(1)));
        body.continue();
      },
    );
    b.send('out', b.localRead(0));
  });
  const guarded = differential((b) => {
    b.local(0, b.constant(0));
    b.while(
      (condition) => condition.binary('lessThan', condition.localRead(0), condition.constant(3)),
      (body) => {
        body.localWrite(0, body.binary('add', body.localRead(0), body.constant(1)));
        body.if(body.binary('lessThan', body.localRead(0), body.constant(2)), (yes) =>
          yes.continue(),
        );
      },
    );
    b.send('out', b.localRead(0));
  });
  assert.ok(fused.blocks < guarded.blocks, 'a guarded continue prevents fusion');
});

test('a return under an if keeps the branch and the done block in place', () => {
  const shared = (yes) => (b) => {
    b.if(b.read('flag'), yes);
    b.send('out', b.constant(2));
  };
  const fused = differential(
    (b) => {
      shared((branch) => branch.write('a', branch.constant(1)))(b);
      b.wait(b.constant(1));
    },
    { flag: true, a: 0 },
  );
  const returned = differential(
    (b) => {
      shared((branch) => {
        branch.write('a', branch.constant(1));
        branch.return();
      })(b);
      b.wait(b.constant(1));
    },
    { flag: true, a: 0 },
  );
  assert.ok(fused.blocks < returned.blocks, 'a return prevents fusion');
});

test('blocks counts the generated cases', () => {
  const program = differential((b) => {
    b.send('out', b.constant(1));
    b.wait(b.constant(2));
    b.send('out', b.constant(3));
  });
  const cases = program.run.toString().match(/^case \d+:/gm) ?? [];
  assert.equal(program.blocks, cases.length);
});

test('a suspension inside a match arm keeps the match in blocks', () => {
  const program = differential(
    (b) => {
      b.match(
        b.read('code'),
        [
          [
            { kind: 'number', value: 1 },
            (arm) => {
              arm.send('out', arm.constant(1));
              arm.wait(arm.constant(1));
            },
          ],
        ],
        (otherwise) => otherwise.send('out', otherwise.constant(2)),
      );
      b.send('out', b.constant(3));
    },
    { code: 1 },
  );
  assert.ok(program.blocks > 4, 'the match arms own blocks');
});

test('hoistConstResistors memoizes valid constant resistors, folds empty/single intents, and stays lazy & frame-isolated', () => {
  const intentType = Object.freeze({ kind: 'intent' });
  let serial = 0;
  const nextId = () => serial++;
  const constNum = (ops, value) => {
    const result = nextId();
    ops.push({ kind: 'constant', constant: { kind: 'number', value }, result, type: numberType });
    return result;
  };
  const readBool = (ops, name) => {
    const result = nextId();
    ops.push({ kind: 'read', resource: 'state', name, result, type: booleanType });
    return result;
  };
  const readNum = (ops, name) => {
    const result = nextId();
    ops.push({ kind: 'read', resource: 'state', name, result, type: numberType });
    return result;
  };
  const lt = (ops, left, right) => {
    const result = nextId();
    ops.push({ kind: 'binary', operator: 'lessThan', left, right, result, type: booleanType });
    return result;
  };
  const add = (ops, left, right) => {
    const result = nextId();
    ops.push({ kind: 'binary', operator: 'add', left, right, result, type: numberType });
    return result;
  };

  const region = (() => {
    const ops = [];
    const limit = constNum(ops, 3);
    const loopOps = [];
    const badFlag = readBool(loopOps, 'bad');
    const badOps = [];
    {
      const zeroR = constNum(badOps, 0);
      const rId = nextId();
      badOps.push({
        kind: 'resistor',
        to: { kind: 'pin', name: 'vcc' },
        resistance: zeroR,
        result: rId,
        type: intentType,
      });
      const cId = nextId();
      badOps.push({
        kind: 'combineIntents',
        values: [rId],
        result: cId,
        type: intentType,
      });
      badOps.push({ kind: 'writeIntent', pin: { kind: 'pin', name: 'out' }, value: cId });
    }
    const goodOps = [];
    {
      const r25 = constNum(goodOps, 25);
      const rId = nextId();
      goodOps.push({
        kind: 'resistor',
        to: { kind: 'pin', name: 'vcc' },
        resistance: r25,
        result: rId,
        type: intentType,
      });
      const cId = nextId();
      goodOps.push({
        kind: 'combineIntents',
        values: [rId],
        result: cId,
        type: intentType,
      });
      goodOps.push({ kind: 'writeIntent', pin: { kind: 'pin', name: 'out' }, value: cId });
    }
    loopOps.push({
      kind: 'if',
      condition: badFlag,
      yes: { operations: badOps },
      no: { operations: goodOps },
    });
    const emptyId = nextId();
    loopOps.push({ kind: 'combineIntents', values: [], result: emptyId, type: intentType });
    loopOps.push({ kind: 'writeIntent', pin: { kind: 'pin', name: 'out' }, value: emptyId });
    const one = constNum(loopOps, 1);
    const nextI = add(loopOps, readNum(loopOps, 'i'), one);
    loopOps.push({ kind: 'write', resource: 'state', name: 'i', value: nextI });
    loopOps.push({ kind: 'wait', duration: one });

    const testOps = [];
    const cond = lt(testOps, readNum(testOps, 'i'), limit);
    testOps.push({ kind: 'yield', value: cond });
    ops.push({
      kind: 'while',
      test: { type: booleanType, body: { operations: testOps } },
      body: { operations: loopOps },
    });
    return { operations: ops };
  })();

  const program = compileResumableBody(region, {
    bindResources: true,
    hoistConstResistors: true,
  });
  assert.ok(program, 'program should be resumable-admitted');

  const createMockHost = (initial) => {
    const states = new Map(Object.entries(initial));
    let resistorCalls = 0;
    const written = [];
    const makePinHandle = (pinName) => ({
      resistor: (r) => {
        if (typeof r !== 'number' || r < 0.001 || r > 1e9) {
          throw new RangeError(`invalid resistance ${r}`);
        }
        resistorCalls++;
        return Object.freeze([{ to: pinName, resistance: r }]);
      },
      intent: (val) => written.push([pinName, val]),
    });
    return {
      resistorCalls: () => resistorCalls,
      written,
      bind: (specs) =>
        specs.map(([kind, name]) => {
          if (kind === 'state') {
            return {
              read: () => states.get(name),
              write: (v) => states.set(name, v),
            };
          }
          if (kind === 'pin') return makePinHandle(name);
          throw new Error(`unexpected bind ${kind}:${name}`);
        }),
      read: (_, name) => states.get(name),
      write: (name, v) => states.set(name, v),
      resistor: (pin, r) => makePinHandle(pin).resistor(r),
      intent: (pin, val) => written.push([pin, val]),
      send: () => {},
      assert: (cond, msg) => {
        if (cond !== true) throw new Error(String(msg));
      },
    };
  };

  // Frame 1 with bad=false executes 3 iterations: only 1 resistor() call total, 0 on empty intent,
  // and untaken 0-ohm branch never throws.
  const hostA = createMockHost({ i: 0, bad: false });
  runResumable(program, hostA);
  assert.equal(hostA.resistorCalls(), 1, 'hoisted constant resistor runs once per frame');
  assert.equal(hostA.written.length, 6);
  assert.strictEqual(
    hostA.written[0][1],
    hostA.written[2][1],
    'same hoisted object reused across loop',
  );
  assert.strictEqual(hostA.written[2][1], hostA.written[4][1]);
  assert.deepEqual(hostA.written[1][1], []);
  assert.strictEqual(
    hostA.written[1][1],
    hostA.written[3][1],
    'empty intent folded to shared constant',
  );

  // Frame 2 is isolated: running another frame allocates its own resistor handle.
  const hostB = createMockHost({ i: 0, bad: false });
  runResumable(program, hostB);
  assert.equal(hostB.resistorCalls(), 1, 'separate frame runs its own bound resistor handle');
  assert.notStrictEqual(hostA.written[0][1], hostB.written[0][1]);

  // Taken invalid-resistance branch still throws on execution.
  const hostBad = createMockHost({ i: 0, bad: true });
  assert.throws(() => runResumable(program, hostBad), /invalid resistance 0/);
});

test('M3: directResources fallback, enum/field/record inlining, and boolean/duration check elision', () => {
  const enumType = Object.freeze({ kind: 'enum', name: 'Logic' });
  const recordType = Object.freeze({
    kind: 'record',
    name: 'Sample',
    fields: Object.freeze({
      level: enumType,
      count: numberType,
    }),
  });
  let id = 0;
  const ops = [];
  const v = (op, type = numberType, target = ops) => {
    const result = id++;
    target.push({ ...op, result, type });
    return result;
  };
  const logicLow = v(
    {
      kind: 'constant',
      constant: { kind: 'enum', name: 'Logic', member: 'low' },
    },
    enumType,
  );
  const logicHigh = v(
    {
      kind: 'constant',
      constant: { kind: 'enum', name: 'Logic', member: 'high' },
    },
    enumType,
  );
  const countVal = v({ kind: 'read', resource: 'state', name: 'count' }, numberType);
  const rec = v(
    {
      kind: 'record',
      fields: [
        { name: 'level', value: logicHigh },
        { name: 'count', value: countVal },
      ],
    },
    recordType,
  );
  const recLevel = v({ kind: 'field', value: rec, field: 'level' }, enumType);
  const isHigh = v(
    { kind: 'binary', operator: 'equal', left: recLevel, right: logicHigh },
    booleanType,
  );
  const notLow = v(
    { kind: 'binary', operator: 'notEqual', left: recLevel, right: logicLow },
    booleanType,
  );
  const waitMs = v({ kind: 'constant', constant: { kind: 'number', value: 25 } }, numberType);
  const dynDelay = v({ kind: 'read', resource: 'state', name: 'dynDelay' }, numberType);
  const flag = v({ kind: 'read', resource: 'state', name: 'flag' }, booleanType);
  const zero = v({ kind: 'constant', constant: { kind: 'number', value: 0 } }, numberType);
  const condCheck = v(
    { kind: 'binary', operator: 'greaterThan', left: countVal, right: zero },
    booleanType,
  );
  const whileTestOps = [];
  const loopRead = v(
    { kind: 'read', resource: 'state', name: 'loopFlag' },
    booleanType,
    whileTestOps,
  );
  whileTestOps.push({ kind: 'yield', value: loopRead });
  ops.push(
    {
      kind: 'if',
      condition: condCheck,
      yes: {
        operations: [
          {
            kind: 'if',
            condition: notLow,
            yes: {
              operations: [
                {
                  kind: 'if',
                  condition: isHigh,
                  yes: { operations: [{ kind: 'send', channel: 'out', value: rec }] },
                },
              ],
            },
          },
        ],
      },
    },
    {
      kind: 'if',
      condition: flag,
      yes: { operations: [{ kind: 'write', resource: 'state', name: 'count', value: countVal }] },
    },
    {
      kind: 'while',
      test: { type: booleanType, body: { operations: whileTestOps } },
      body: { operations: [] },
    },
    { kind: 'wait', duration: waitMs },
    { kind: 'wait', duration: dynDelay },
    { kind: 'return' },
  );

  const region = { operations: ops };
  const program = compileResumableBody(region, { bindResources: true, directResources: true });
  assert.ok(program);
  const source = program.run.toString();
  assert.match(source, /Object\.freeze\(\{ level:/, 'safe record emits Object.freeze literal');
  assert.match(source, /\.level\b/, 'safe field uses dot property access');
  assert.doesNotMatch(source, /H\.equalValues/, 'enum comparison uses strict equality');
  assert.match(source, /F\.duration = 25;/, 'constant wait elides H.checkDuration');
  assert.doesNotMatch(source, /H\.checkDuration\(25\)/);
  assert.match(source, /H\.checkDuration\(/, 'dynamic wait still validates via H.checkDuration');
  assert.equal(
    [...source.matchAll(/H\.checkBoolean\(/g)].length,
    2,
    'only the two unproven state-read conditions emit H.checkBoolean',
  );

  // 1. Omitting host.bindDirect falls back cleanly to R[...] without error.
  const sent = [];
  const states = new Map([
    ['count', 3],
    ['flag', true],
    ['loopFlag', false],
    ['dynDelay', 10],
  ]);
  const fallbackHost = {
    bind: (specs) =>
      specs.map(([, name]) => ({
        read: () => states.get(name),
        write: (val) => states.set(name, val),
      })),
    read: (_, name) => states.get(name),
    write: (name, val) => states.set(name, val),
    send: (ch, val) => sent.push([ch, val]),
  };
  const frame = {
    pc: program.start,
    slots: new Array(program.slotCount),
    kind: 0,
    duration: 0,
    channel: '',
    value: undefined,
  };
  assert.equal(program.run(fallbackHost, undefined, undefined, frame), true);
  assert.equal(frame.direct, null);
  assert.equal(frame.duration, 25);
  assert.equal(program.run(fallbackHost, undefined, undefined, frame), true);
  assert.equal(frame.duration, 10);
  assert.equal(program.run(fallbackHost, undefined, undefined, frame), false);
  assert.deepEqual(sent, [['out', { level: 'high', count: 3 }]]);
  assert.ok(Object.isFrozen(sent[0][1]));

  // 2. Non-boolean state returned into an unproven `if` / `while` still throws TypeError.
  states.set('flag', 1);
  frame.pc = program.start;
  assert.throws(() => program.run(fallbackHost, undefined, undefined, frame), TypeError);

  states.set('flag', false);
  states.set('loopFlag', 'bad');
  frame.pc = program.start;
  assert.throws(() => program.run(fallbackHost, undefined, undefined, frame), TypeError);

  // 3. Invalid dynamic wait durations (-1, NaN, 1.5) still reject.
  states.set('loopFlag', false);
  for (const badDuration of [-1, Number.NaN, 1.5]) {
    states.set('dynDelay', badDuration);
    frame.pc = program.start;
    assert.equal(program.run(fallbackHost, undefined, undefined, frame), true);
    assert.throws(
      () => program.run(fallbackHost, undefined, undefined, frame),
      /RangeError|TypeError|Duration/,
    );
  }
});

test('resolveFunction compiles synchronous helpers into ResumableProgram and preserves per-frame isolation', () => {
  const leafOps = [];
  const leafB = builder(leafOps);
  const arg0 = nextResultId++;
  leafOps.push({ kind: 'parameter', index: 0, result: arg0, type: numberType });
  leafOps.push({
    kind: 'returnValue',
    value: leafB.binary('add', arg0, leafB.constant(10)),
  });
  const leafRegion = { operations: leafOps };

  const helperOps = [];
  const helperB = builder(helperOps);
  const deltaId = nextResultId++;
  helperOps.push({
    kind: 'callValue',
    name: 'leaf',
    args: [{ kind: 'value', value: helperB.constant(5) }],
    result: deltaId,
    type: numberType,
  });
  helperB.write('count', helperB.binary('add', helperB.read('count'), deltaId));
  helperB.send('out', helperB.read('count'));
  helperOps.push({ kind: 'return' });
  const helperRegion = { operations: helperOps };

  const checkOps = [];
  const checkB = builder(checkOps);
  const belowId = nextResultId++;
  checkOps.push({
    kind: 'binary',
    operator: 'lessThan',
    left: checkB.read('count'),
    right: checkB.constant(30),
    result: belowId,
    type: booleanType,
  });
  checkOps.push({ kind: 'returnValue', value: belowId });
  const checkRegion = { operations: checkOps };

  const functions = new Map([
    ['leaf', leafRegion],
    ['stepCount', helperRegion],
    ['keepGoing', checkRegion],
  ]);

  const bodyOps = [];
  const bodyB = builder(bodyOps);
  const testOps = [];
  const condCall = nextResultId++;
  testOps.push({
    kind: 'callValue',
    name: 'keepGoing',
    args: [],
    result: condCall,
    type: booleanType,
  });
  testOps.push({ kind: 'yield', value: condCall });
  bodyOps.push({
    kind: 'while',
    test: { type: booleanType, body: { operations: testOps } },
    body: {
      operations: [
        { kind: 'call', name: 'stepCount', args: [] },
        { kind: 'wait', duration: bodyB.constant(1) },
      ],
    },
  });
  bodyB.send('out', bodyB.constant(999));
  bodyB.return();
  const rootRegion = { operations: bodyOps };

  // Without resolveFunction (and with batchLoops), calls remain rejected.
  assert.equal(compileResumableBody(rootRegion), undefined);
  assert.equal(compileResumableBody(rootRegion, { batchLoops: true }), undefined);

  const resolveFunction = (name) => functions.get(name);
  const program = compileResumableBody(rootRegion, {
    bindResources: true,
    directResources: true,
    hoistConstResistors: true,
    resolveFunction,
  });
  assert.ok(program);

  const makeBoundHost = (initialCount) => {
    const states = new Map([['count', initialCount]]);
    const events = [];
    const callHost = {
      states,
      events,
      bind: (specs) =>
        specs.map(([, name]) => ({
          read: () => states.get(name),
          write: (val) => states.set(name, val),
        })),
      read: (_, name) => states.get(name),
      write: (name, val) => {
        events.push(['write', name, val]);
        states.set(name, val);
      },
      send: (ch, val) => events.push(['send', ch, val]),
      call(name, args) {
        const region = functions.get(name);
        return compileBody(region)(callHost, args);
      },
    };
    return callHost;
  };

  // Differential check against generator execution.
  const genHost = makeBoundHost(0);
  const iter = compileBody(rootRegion)(genHost);
  const stack = [iter];
  for (let guard = 0; guard < 1000 && stack.length > 0;) {
    const step = stack.at(-1).next();
    if (step.done) {
      stack.pop();
      if (stack.length > 0) {
        const resumed = stack.at(-1).next(step.value);
        if (resumed.done) stack.pop();
        else if (resumed.value && typeof resumed.value.next === 'function')
          stack.push(resumed.value);
      }
      continue;
    }
    if (step.value && typeof step.value.next === 'function') {
      stack.push(step.value);
      continue;
    }
    guard++;
  }

  // Per-frame isolation: two separate frames sharing the same compiled program stay independent.
  const hostA = makeBoundHost(0);
  const hostB = makeBoundHost(15);
  runResumable(program, hostA);
  runResumable(program, hostB);

  assert.deepEqual(
    hostA.events.filter(([kind]) => kind === 'send'),
    genHost.events.filter(([kind]) => kind === 'send'),
  );
  assert.equal(hostA.states.get('count'), 30);
  assert.equal(hostB.states.get('count'), 30);
});

test('resolveFunction rejects bodies whose helpers are missing, suspending, or recursive', () => {
  const suspendingOps = [];
  const suspendingB = builder(suspendingOps);
  suspendingB.wait(suspendingB.constant(5));
  suspendingB.return();

  const selfRecursiveOps = [];
  selfRecursiveOps.push({ kind: 'call', name: 'selfRec', args: [] });
  selfRecursiveOps.push({ kind: 'return' });

  const mutualAOps = [{ kind: 'call', name: 'mutualB', args: [] }, { kind: 'return' }];
  const mutualBOps = [{ kind: 'call', name: 'mutualA', args: [] }, { kind: 'return' }];

  const funcs = new Map([
    ['suspending', { operations: suspendingOps }],
    ['selfRec', { operations: selfRecursiveOps }],
    ['mutualA', { operations: mutualAOps }],
    ['mutualB', { operations: mutualBOps }],
  ]);
  const resolveFunction = (name) => funcs.get(name);

  for (const name of ['missing', 'suspending', 'selfRec', 'mutualA']) {
    const rootOps = [
      { kind: 'call', name, args: [] },
      { kind: 'wait', duration: builder([]).constant(1) },
    ];
    assert.equal(compileResumableBody({ operations: rootOps }, { resolveFunction }), undefined);
  }
});
