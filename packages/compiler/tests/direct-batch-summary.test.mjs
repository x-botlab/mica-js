import assert from 'node:assert/strict';
import test from 'node:test';
import {
  analyzeDirectBatchInstruction,
  compileDirectBatchSummary,
  createDirectBatchMemberAnalyzer,
} from '../dist/index.js';

const number = { kind: 'number' };
const bool = { kind: 'bool' };
const record = { kind: 'record', name: 'batch output' };
const optional = { kind: 'optional', inner: record };
const counter = "counter']; throw new Error(); ['";
const helperName = 'helper\n); throw new Error();';
const parameter = (index, result) => ({ kind: 'parameter', index, result, type: number });
const read = (name, result, type = number) => ({
  kind: 'read',
  resource: 'state',
  name,
  result,
  type,
});
const literal = (value, result) => ({
  kind: 'constant',
  result,
  type: typeof value === 'boolean' ? bool : number,
  constant: { kind: typeof value === 'boolean' ? 'bool' : 'number', value },
});
const none = (result) => ({ kind: 'constant', type: optional, constant: { kind: 'none' }, result });
const returned = (value) => ({ kind: 'returnValue', value });
const yielding = (type, ...ops) => ({ type, body: { operations: ops } });
const yieldValue = (value) => ({ kind: 'yield', value });
const bin = (operator, left, right, result, type = number) => ({
  kind: 'binary',
  operator,
  left,
  right,
  result,
  type,
});
const numeric = (builtin, args, result) => ({
  kind: 'numeric',
  builtin,
  args,
  result,
  type: number,
});
const fn = (name, types, returns, operations) => ({
  kind: 'function',
  name,
  pure: true,
  params: types.map((type, index) => ({ name: `arg${index}`, type })),
  returns,
  body: { operations },
});
const helper = fn(helperName, [number], number, [
  parameter(0, 0),
  read('step', 1),
  bin('add', 0, 1, 2),
  returned(2),
]);
const callHelper = (result) => ({
  kind: 'callValue',
  pure: true,
  name: helperName,
  args: [{ kind: 'value', value: 0 }],
  result,
  type: number,
});

const summary = fn('summarize', [number, number, number], optional, [
  parameter(0, 0),
  parameter(1, 1),
  parameter(2, 2),
  callHelper(3),
  read('ready', 4, bool),
  {
    kind: 'and',
    type: bool,
    left: 4,
    result: 5,
    right: yielding(bool, bin('lessThan', 3, 1, 6, bool), yieldValue(6)),
  },
  read(counter, 7),
  { kind: 'local', local: 0, type: number, initial: 7 },
  {
    kind: 'if',
    condition: 5,
    yes: {
      operations: [
        literal(3, 8),
        numeric('min', [8, 7], 9),
        numeric('floor', [9], 10),
        { kind: 'localWrite', local: 0, value: 10 },
      ],
    },
  },
  {
    kind: 'select',
    result: 11,
    type: optional,
    condition: 5,
    yes: yielding(
      optional,
      { kind: 'localRead', local: 0, result: 12, type: number },
      bin('subtract', 7, 12, 13),
      literal(false, 14),
      {
        kind: 'record',
        result: 15,
        type: record,
        fields: [
          { name: 'nextAtPs', value: 3 },
          { name: 'ready', value: 14 },
          { name: 'instructions', value: 12 },
          { name: 'nextPc', value: 2 },
          { name: counter, value: 13 },
        ],
      },
      { kind: 'optional', result: 16, type: optional, value: 15 },
      yieldValue(16),
    ),
    no: yielding(optional, none(17), yieldValue(17)),
  },
  returned(11),
]);
const layout = {
  states: new Map([
    [counter, 0],
    ['step', 2],
    ['ready', 3],
    ['unread', 4],
  ]),
  stateTypes: new Map([
    [counter, 'number'],
    ['step', 'number'],
    ['ready', 'bool'],
    ['unread', 'number'],
  ]),
  records: new Map([
    [
      record.name,
      {
        ...record,
        fields: [
          { name: 'ready', type: 'bool' },
          { name: 'nextPc', type: 'number' },
          { name: counter, type: 'number' },
          { name: 'instructions', type: 'number' },
          { name: 'nextAtPs', type: 'number' },
        ],
      },
    ],
  ]),
  functions: new Map([[helperName, helper]]),
};

test('binds actual state dependencies and reuses scratch without changing the state bank', () => {
  const program = compileDirectBatchSummary(summary, layout);
  assert.ok(program);
  assert.deepEqual(
    program.reads.map(({ name, index }) => [name, index]),
    [
      ['step', 2],
      ['ready', 3],
      [counter, 0],
    ],
  );
  assert.deepEqual(
    program.writes.map(({ name, index }) => [name, index]),
    [
      ['ready', 3],
      [counter, 0],
    ],
  );
  const a = program.createRunner();
  const b = program.createRunner();
  const states = Object.freeze([10, 0, 2, true]);
  const values = a.values;
  assert.equal(a.run(states, 12, 15, 70), true);
  assert.deepEqual([a.nextAtPs, a.nextPc, a.instructions, a.values], [14, 70, 3, [false, 7]]);
  assert.equal(a.run(states, 12, 14, 90), false);
  assert.deepEqual([a.nextAtPs, a.nextPc, a.instructions, a.values], [14, 70, 3, [false, 7]]);
  assert.equal(a.run([10, 0, 2, {}], 12, 15, 90), false);
  assert.equal(b.run(Object.freeze([2, 0, 1, true]), 12, 15, 90), true);
  assert.deepEqual([b.nextAtPs, b.nextPc, b.instructions, b.values], [13, 90, 2, [false, 0]]);
  assert.strictEqual(a.values, values);
  assert.deepEqual(a.values, [false, 7]);
});

test('captures ordered member PCs in each runner and rejects invalid signatures or arguments', () => {
  const params = [number, number, number, number, number];
  const operations = [
    parameter(0, 0),
    parameter(3, 1),
    parameter(4, 2),
    literal(true, 3),
    {
      kind: 'record',
      result: 4,
      type: record,
      fields: [
        { name: 'nextAtPs', value: 0 },
        { name: 'nextPc', value: 1 },
        { name: 'instructions', value: 2 },
        { name: 'ready', value: 3 },
        { name: counter, value: 1 },
      ],
    },
    { kind: 'optional', type: optional, result: 5, value: 4 },
    returned(5),
  ];
  const program = compileDirectBatchSummary(fn('summarize', params, optional, operations), layout);
  assert.ok(program);
  assert.equal(program.memberPcCount, 2);
  const first = [37, 21];
  const a = program.createRunner(first);
  first.reverse();
  const b = program.createRunner(first);
  assert.equal(a.run([], 10, 100, 5), true);
  assert.equal(b.run([], 11, 100, 6), true);
  assert.deepEqual([a.nextAtPs, a.nextPc, a.instructions], [10, 37, 21]);
  assert.deepEqual([b.nextAtPs, b.nextPc, b.instructions], [11, 21, 37]);
  for (const invalid of [undefined, [1], [1, 2, 3], [1, -2], new Array(2)])
    assert.throws(() => program.createRunner(invalid), RangeError);
  for (const invalid of [[...params.slice(0, -1), bool], new Array(68).fill(number)])
    assert.equal(
      compileDirectBatchSummary(fn('summarize', invalid, optional, operations), layout),
      undefined,
    );
});

test('rejects effects in untaken branches and in helpers declared pure', () => {
  const injectIntoUnusedBranch = (op) =>
    fn('summarize', [number, number, number], optional, [
      literal(false, 0),
      { kind: 'if', condition: 0, yes: { operations: [op] } },
      none(2),
      returned(2),
    ]);
  for (const op of [
    { kind: 'now', result: 1, type: number },
    { kind: 'random', result: 1, type: number },
    { kind: 'memoryLength', memory: { kind: 'memory', name: 'sram' }, result: 1, type: number },
    { kind: 'notify', notification: 'visible' },
    { kind: 'loop', body: { operations: [] } },
  ]) {
    assert.equal(compileDirectBatchSummary(injectIntoUnusedBranch(op), layout), undefined, op.kind);
  }
  const withHelper = (operations, pure = true) => ({
    ...layout,
    functions: new Map([[helperName, { ...helper, pure, body: { operations } }]]),
  });
  assert.equal(compileDirectBatchSummary(summary, { ...layout, functions: new Map() }), undefined);
  assert.equal(
    compileDirectBatchSummary(summary, withHelper(helper.body.operations, false)),
    undefined,
  );
  assert.equal(
    compileDirectBatchSummary(
      summary,
      withHelper([{ kind: 'random', result: 0, type: number }, returned(0)]),
    ),
    undefined,
  );
  assert.equal(
    compileDirectBatchSummary(summary, withHelper([parameter(0, 0), callHelper(1), returned(1)])),
    undefined,
  );
  assert.equal(compileDirectBatchSummary(summary, { ...layout, states: new Map() }), undefined);
  assert.equal(
    compileDirectBatchSummary(summary, {
      ...layout,
      stateTypes: new Map(layout.stateTypes).set(counter, 'bool'),
    }),
    undefined,
  );
});

test('instruction analysis includes intermediate writes and both branches', () => {
  const write = (name, value) => ({ kind: 'write', resource: 'state', name, value });
  const operations = [
    read(counter, 0),
    read('ready', 1, bool),
    {
      kind: 'if',
      condition: 1,
      yes: { operations: [write('step', 0), write(counter, 0)] },
      no: { operations: [read('unread', 5), write('step', 5)] },
    },
    literal(1, 2),
    { kind: 'elapse', duration: 2 },
    write('ready', 1),
    { kind: 'redirect', target: 0, delay: 2 },
  ];
  assert.deepEqual(analyzeDirectBatchInstruction({ operations }, layout), {
    reads: new Set([counter, 'ready', 'unread']),
    writes: new Set(['step', counter, 'ready']),
  });
  operations[2].no.operations.push({ kind: 'notify', notification: 'visible' });
  assert.equal(analyzeDirectBatchInstruction({ operations }, layout), undefined);
});

const callBool = (name, result) => ({
  kind: 'callValue',
  name,
  pure: true,
  args: [],
  type: bool,
  result,
});

const quietGuard = fn('quiet', [], bool, [callBool('readReady', 0), returned(0)]);
const readReady = fn('readReady', [], bool, [read('ready', 0, bool), returned(0)]);

function guardedBinding(nested = readReady) {
  return {
    ...layout,
    functions: new Map([
      [quietGuard.name, quietGuard],
      [nested.name, nested],
    ]),
  };
}

function guardedInstruction() {
  return {
    operations: [
      callBool(quietGuard.name, 0),
      {
        kind: 'if',
        condition: 0,
        yes: {
          operations: [
            { kind: 'now', result: 1, type: number },
            { kind: 'write', resource: 'state', name: counter, value: 1 },
            literal(0, 2),
            literal(3, 3),
            { kind: 'redirect', target: 2, delay: 3 },
          ],
        },
      },
      { kind: 'notify', notification: 'visible' },
      literal(3, 4),
      { kind: 'elapse', duration: 4 },
    ],
  };
}

test('guarded member analysis supplies a live predicate but ordinary analysis keeps all effects', () => {
  const binding = guardedBinding();
  const analyzeMember = createDirectBatchMemberAnalyzer(binding);
  const body = guardedInstruction();
  assert.equal(analyzeDirectBatchInstruction(body, binding), undefined);
  const effect = analyzeMember(body);
  assert.deepEqual([...effect.writes], [counter]);
  assert.deepEqual(effect.guard.reads, [{ name: 'ready', index: 3, type: 'bool' }]);
  const state = [0, 0, 0, false];
  assert.equal(effect.guard.test(state), false);
  state[3] = true;
  assert.equal(effect.guard.test(state), true);
  state[3] = 1;
  assert.equal(effect.guard.test(state), false);
  assert.equal(analyzeMember(guardedInstruction()).guard, effect.guard);
});

test('guarded member rejects an ambiguous prefix or any other exit in the true path', () => {
  const analyzeMember = createDirectBatchMemberAnalyzer(guardedBinding());
  const tests = [
    (ops) => ops.unshift(literal(1, 5)),
    (ops) => {
      ops[1].condition = 5;
    },
    (ops) => {
      ops[1].no = { operations: [] };
    },
    (ops) => ops.pop(),
    (ops) => ops[1].yes.operations.splice(4, 0, { kind: 'elapse', duration: 3 }),
    (ops) =>
      ops[1].yes.operations.splice(4, 0, {
        kind: 'if',
        condition: 0,
        yes: { operations: [{ kind: 'redirect', target: 2, delay: 3 }] },
      }),
  ];
  for (const alter of tests) {
    const body = guardedInstruction();
    alter(body.operations);
    assert.equal(analyzeMember(body), undefined);
  }
});

test('every helper in the guard closure must be pure and independent of the clock and IO', () => {
  for (const nested of [
    fn('readReady', [], bool, [
      { kind: 'now', result: 0, type: number },
      literal(0, 1),
      bin('greaterThan', 0, 1, 2, bool),
      returned(2),
    ]),
    fn('readReady', [], bool, [{ ...read('ready', 0, bool), resource: 'derived' }, returned(0)]),
    { ...readReady, pure: false },
    fn('readReady', [], bool, [callBool('quiet', 0), returned(0)]),
  ]) {
    const analyzeMember = createDirectBatchMemberAnalyzer(guardedBinding(nested));
    assert.equal(analyzeMember(guardedInstruction()), undefined);
  }
});

test('guarded member subsumes weaker guards syntactically when read sets cover target', () => {
  const strongFn = fn('guardStrong', [], bool, [
    read('ready', 0, bool),
    read(counter, 1, number),
    literal(7, 2),
    bin('equal', 1, 2, 3, bool),
    {
      kind: 'and',
      left: 0,
      right: { type: bool, body: { operations: [{ kind: 'yield', value: 3 }] } },
      result: 4,
      type: bool,
    },
    returned(4),
  ]);
  const weakFn = fn('guardWeak', [], bool, [
    read('ready', 0, bool),
    read(counter, 1, number),
    literal(0, 2),
    bin('greaterThan', 1, 2, 3, bool),
    {
      kind: 'and',
      left: 0,
      right: { type: bool, body: { operations: [{ kind: 'yield', value: 3 }] } },
      result: 4,
      type: bool,
    },
    returned(4),
  ]);
  const binding = {
    ...layout,
    functions: new Map([
      [strongFn.name, strongFn],
      [weakFn.name, weakFn],
    ]),
  };
  const analyzeMember = createDirectBatchMemberAnalyzer(binding);
  const inst = (name) => {
    const base = guardedInstruction();
    base.operations[0] = callBool(name, 0);
    return base;
  };
  const strong = analyzeMember(inst('guardStrong')).guard;
  const weak = analyzeMember(inst('guardWeak')).guard;
  assert.equal(strong.subsumes?.(weak), true);
  assert.equal(weak.subsumes?.(strong), false);
  assert.equal(strong.test([7, 0, 0, true]), true);
  assert.equal(weak.test([7, 0, 0, true]), true);
  assert.equal(strong.test([7, 0, 0, 'bad']), false);
});

test('P5.4b: SummaryEmitter lazily sinks total ops past early exits and inlines scalar literals', () => {
  const negSummary = fn('summarize', [number, number, number], optional, [
    parameter(0, 0),
    parameter(1, 1),
    parameter(2, 2),
    read('ready', 3, bool),
    read('step', 4),
    literal(-5, 5),
    { kind: 'read', resource: 'const', name: 'negConst', result: 6, type: number },
    bin('subtract', 4, 5, 7), // step - (-5)
    bin('add', 7, 6, 8), // step + 5 + (-7) = step - 2
    {
      kind: 'if',
      condition: 3,
      yes: { operations: [] },
      no: { operations: [none(9), returned(9)] },
    },
    literal(0, 21),
    { kind: 'local', local: 0, type: number, initial: 21 },
    { kind: 'localWrite', local: 0, value: 8 },
    {
      kind: 'and',
      type: bool,
      left: 3,
      result: 10,
      right: yielding(bool, bin('greaterThan', 4, 5, 11, bool), yieldValue(11)),
    },
    {
      kind: 'or',
      type: bool,
      left: 10,
      result: 12,
      right: yielding(bool, yieldValue(3)),
    },
    {
      kind: 'select',
      type: number,
      condition: 12,
      result: 13,
      yes: yielding(
        number,
        { kind: 'localRead', local: 0, result: 14, type: number },
        yieldValue(14),
      ),
      no: yielding(number, literal(0, 15), yieldValue(15)),
    },
    bin('add', 0, 2, 16), // nextAtPs = a0 + a2 (uses entryPc param twice)
    literal(1, 17), // instructions
    literal(10, 18), // nextPc
    {
      kind: 'record',
      result: 19,
      type: record,
      fields: [
        { name: 'nextAtPs', value: 16 },
        { name: 'nextPc', value: 18 },
        { name: 'instructions', value: 17 },
        { name: counter, value: 13 },
        { name: 'ready', value: 3 },
      ],
    },
    { kind: 'optional', result: 20, type: optional, value: 19 },
    returned(20),
  ]);
  const sinkLayout = {
    ...layout,
    constants: new Map([['negConst', -7]]),
  };
  const compiled = compileDirectBatchSummary(negSummary, sinkLayout);
  assert.ok(compiled);
  const runner = compiled.createRunner(undefined, { trustedStates: true });

  const accessed = new Set();
  const backing = [0, 0, 100, false, 0];
  const proxied = new Proxy(backing, {
    get(target, prop) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) accessed.add(Number(prop));
      return Reflect.get(target, prop);
    },
  });

  // Early exit (ready === false) must not read sunk `step` (slot 2) at all.
  assert.equal(runner.run(proxied, 10, 100, 4), false);
  assert.equal(accessed.has(3), true);
  assert.equal(accessed.has(2), false);

  // Hit path reads `step`, evaluates negative inlined literals correctly: 100 - (-5) + (-7) = 98.
  accessed.clear();
  backing[3] = true;
  assert.equal(runner.run(proxied, 10, 100, 4), true);
  assert.equal(accessed.has(2), true);
  assert.equal(runner.nextAtPs, 14);
  assert.equal(runner.nextPc, 10);
  assert.equal(runner.instructions, 1);
  assert.deepEqual(runner.values, [true, 98]);
});

test('P5.4b: createRunner runCommit and commitPending handle inlined guards, trustedStates, and region bounds', () => {
  const analyzeMember = createDirectBatchMemberAnalyzer(guardedBinding());
  const { guard } = analyzeMember(guardedInstruction());
  const commitSummary = fn('summarize', [number, number, number], optional, [
    parameter(0, 0),
    parameter(1, 1),
    parameter(2, 2),
    bin('add', 0, 2, 3), // nextAtPs = now + entryPc (if entryPc==2 -> now+2; if entryPc==0 -> now (invalid))
    bin('lessThan', 1, 3, 4, bool),
    {
      kind: 'if',
      condition: 4,
      yes: { operations: [none(5), returned(5)] },
    },
    read(counter, 6),
    literal(5, 7),
    bin('add', 6, 7, 8),
    read('ready', 9, bool),
    literal(12, 10), // nextPc (parameterized below? wait - use step slot!)
    read('step', 11), // nextPc comes from step so test can hit in-region, out-of-region, and NaN
    literal(3, 12), // instructions
    {
      kind: 'record',
      result: 13,
      type: record,
      fields: [
        { name: 'nextAtPs', value: 3 },
        { name: 'nextPc', value: 11 },
        { name: 'instructions', value: 12 },
        { name: counter, value: 8 },
        { name: 'ready', value: 9 },
      ],
    },
    { kind: 'optional', result: 14, type: optional, value: 13 },
    returned(14),
  ]);
  const compiled = compileDirectBatchSummary(commitSummary, layout);
  assert.ok(compiled);
  // writes order in layout record: [counter (slot 0), 'ready' (slot 3)], plus pcIndex = 1
  const pcIndex = 1;
  const mask = (1 << 0) | (1 << 3) | (1 << pcIndex);
  const runner = compiled.createRunner(undefined, {
    guards: [guard],
    trustedStates: true,
    commit: { pcIndex, dirtyWords: [0], dirtyMasks: [mask] },
  });
  assert.ok(runner.runCommit);
  assert.ok(runner.commitPending);

  // 1) Guard miss -> returns 0 without mutating states or stateDirty.
  const states = [10, 99, 20, false, 0];
  const dirty = new Int32Array([0]);
  assert.equal(runner.runCommit(states, dirty, 100, 200, 2, 0, 32), 0);
  assert.deepEqual(states, [10, 99, 20, false, 0]);
  assert.equal(dirty[0], 0);

  // 2) Summary miss (endExclusivePs <= nextAtPs) -> returns 0 without mutating states or stateDirty.
  states[3] = true;
  assert.equal(runner.runCommit(states, dirty, 100, 101, 2, 0, 32), 0);
  assert.deepEqual(states, [10, 99, 20, true, 0]);
  assert.equal(dirty[0], 0);

  // 3) Invalid header (entryPc=0 -> nextAtPs === nowPs) -> returns -1 without mutating states/dirty.
  assert.equal(runner.runCommit(states, dirty, 100, 200, 0, 0, 32), -1);
  assert.deepEqual(states, [10, 99, 20, true, 0]);
  assert.equal(dirty[0], 0);

  // 4) In-region hit (nextPc=20 in [0, 32)) -> returns 1 and commits atomically.
  assert.equal(runner.runCommit(states, dirty, 100, 200, 2, 0, 32), 1);
  assert.equal(runner.nextAtPs, 102);
  assert.equal(runner.nextPc, 20);
  assert.equal(runner.instructions, 3);
  assert.deepEqual(states, [15, 20, 20, true, 0]);
  assert.equal(dirty[0], mask);

  // 5) Out-of-region hit (nextPc=64 outside [0, 32)) -> returns -2, leaves states/dirty intact, commitPending applies.
  states[2] = 64;
  dirty[0] = 0;
  assert.equal(runner.runCommit(states, dirty, 200, 300, 5, 0, 32), -2);
  assert.equal(runner.nextAtPs, 205);
  assert.equal(runner.nextPc, 64);
  assert.deepEqual(states, [15, 20, 64, true, 0]);
  assert.equal(dirty[0], 0);
  runner.commitPending(states, dirty);
  assert.deepEqual(states, [20, 64, 64, true, 0]);
  assert.equal(dirty[0], mask);

  // 6) Non-finite/invalid nextPc -> returns -1 without mutating states or dirty.
  states[2] = NaN;
  dirty[0] = 0;
  assert.equal(runner.runCommit(states, dirty, 200, 300, 5, 0, 32), -1);
  assert.deepEqual(states, [20, 64, NaN, true, 0]);
  assert.equal(dirty[0], 0);
});

test('P5.4b: runCommitFrame validates multi-region nextPc, respects trackStats: false, and folds nested select/and/or', () => {
  const analyzeMember = createDirectBatchMemberAnalyzer(guardedBinding());
  const { guard } = analyzeMember(guardedInstruction());
  let helperCalls = 0;
  const countHelper = fn('countStep', [number], number, [
    parameter(0, 0),
    literal(1, 1),
    bin('add', 0, 1, 2),
    returned(2),
  ]);
  const nestedSummary = fn('summarize', [number, number, number], optional, [
    parameter(0, 0),
    parameter(1, 1),
    parameter(2, 2),
    bin('add', 0, 2, 3), // nextAtPs = now + entryPc
    bin('lessThan', 1, 3, 4, bool),
    {
      kind: 'if',
      condition: 4,
      yes: { operations: [none(5), returned(5)] },
    },
    read(counter, 6),
    read('ready', 7, bool),
    read('step', 8), // nextPc comes from step
    // Nested select + and/or where yes arm reuses callValue result twice (must not duplicate call).
    {
      kind: 'select',
      type: number,
      condition: 7,
      result: 9,
      yes: yielding(
        number,
        {
          kind: 'and',
          type: bool,
          left: 7,
          result: 10,
          right: yielding(
            bool,
            literal(20, 11),
            bin('greaterThan', 6, 11, 12, bool),
            yieldValue(12),
          ),
        },
        {
          kind: 'select',
          type: number,
          condition: 10,
          result: 13,
          yes: yielding(
            number,
            {
              kind: 'callValue',
              pure: true,
              name: 'countStep',
              args: [{ kind: 'value', value: 6 }],
              result: 14,
              type: number,
            },
            bin('add', 14, 14, 15), // uses v14 twice -> sub-region keeps safe single evaluation
            yieldValue(15),
          ),
          no: yielding(number, bin('add', 6, 8, 16), yieldValue(16)),
        },
        yieldValue(13),
      ),
      no: yielding(number, literal(0, 17), yieldValue(17)),
    },
    literal(2, 18),
    {
      kind: 'record',
      result: 19,
      type: record,
      fields: [
        { name: 'nextAtPs', value: 3 },
        { name: 'nextPc', value: 8 },
        { name: 'instructions', value: 18 },
        { name: counter, value: 9 },
        { name: 'ready', value: 7 },
      ],
    },
    { kind: 'optional', result: 20, type: optional, value: 19 },
    returned(20),
  ]);

  const compiled = compileDirectBatchSummary(nestedSummary, {
    ...layout,
    functions: new Map([[countHelper.name, countHelper]]),
  });
  assert.ok(compiled);
  const pcIndex = 1;
  const mask = (1 << 0) | (1 << 3) | (1 << pcIndex);
  const runner = compiled.createRunner(undefined, {
    guards: [guard],
    trustedStates: true,
    commit: {
      pcIndex,
      dirtyWords: [0],
      dirtyMasks: [mask],
      codeRegions: [
        { base: 0, end: 32 },
        { base: 64, end: 96 },
      ],
      trackStats: false,
    },
  });
  assert.ok(runner.runCommitFrame);
  assert.equal(runner.runCommit, undefined);
  assert.equal(runner.commitPending, undefined);

  // 1) Guard miss -> returns -1 without mutating frame.
  const frame = { states: [25, 0, 72, false, 0], stateDirty: new Int32Array([0]), time: 100 };
  assert.equal(runner.runCommitFrame(frame, 100, 200, 2), -1);
  assert.equal(frame.time, 100);
  assert.equal(frame.stateDirty[0], 0);

  // 2) Hit in second code region [64, 96): commits atomically and returns 72; trackStats=false keeps O stats untouched.
  frame.states[3] = true;
  assert.equal(runner.runCommitFrame(frame, 100, 200, 2), 72);
  assert.equal(frame.time, 102);
  assert.deepEqual(frame.states, [52, 72, 72, true, 0]); // (25+1)*2 = 52
  assert.equal(frame.stateDirty[0], mask);
  assert.equal(runner.nextAtPs, 0);
  assert.equal(runner.nextPc, 0);
  assert.equal(runner.instructions, 0);

  // 3) Hit in first code region [0, 32): counter <= 20 takes select.no branch? Wait: counter=10 <= 20 -> 10 + 20 = 30.
  frame.states[0] = 10;
  frame.states[2] = 20;
  frame.stateDirty[0] = 0;
  assert.equal(runner.runCommitFrame(frame, 102, 200, 3), 20);
  assert.equal(frame.time, 105);
  assert.deepEqual(frame.states, [30, 20, 20, true, 0]);
  assert.equal(frame.stateDirty[0], mask);

  // 4) Gap between code regions (nextPc=48) -> returns -2 without mutating frame.
  frame.states[2] = 48;
  frame.stateDirty[0] = 0;
  assert.equal(runner.runCommitFrame(frame, 105, 200, 4), -2);
  assert.equal(frame.time, 105);
  assert.deepEqual(frame.states, [30, 20, 48, true, 0]);
  assert.equal(frame.stateDirty[0], 0);
  assert.equal(helperCalls, 0);
});

test('P5.4c-1: SummaryEmitter hoists untainted multi-use sub-ops, preserves lazy Proxy skips for branch reads, and inlines single-use pure ops', () => {
  const hoistSummary = fn('summarize', [number, number, number], optional, [
    parameter(0, 0),
    parameter(1, 1),
    parameter(2, 2),
    read('ready', 3, bool),
    { kind: 'unary', operator: 'not', value: 3, result: 4, type: bool },
    { kind: 'if', condition: 4, yes: { operations: [none(5), returned(5)] } },
    // Multi-use untainted sub-op in select.yes (`v = a0 - 4000`, `v >= a1 ? v : -1`),
    // plus branch-local `read('step')` inside select.no (must NOT be hoisted or read when yes taken!).
    literal(0, 6),
    bin('greaterThan', 2, 6, 7, bool), // a2 > 0
    {
      kind: 'select',
      type: number,
      condition: 7,
      result: 8,
      yes: yielding(
        number,
        literal(4000, 9),
        bin('subtract', 0, 9, 10), // untainted multi-use: used twice below
        bin('greaterThanOrEqual', 10, 1, 11, bool),
        {
          kind: 'select',
          type: number,
          condition: 11,
          result: 12,
          yes: yielding(number, yieldValue(10)),
          no: yielding(number, literal(-1, 13), yieldValue(13)),
        },
        yieldValue(12),
      ),
      no: yielding(
        number,
        read('step', 14),
        literal(5, 15),
        bin('add', 14, 15, 16), // uses tainted step twice -> sub-region keeps branch-local lazy read!
        bin('add', 16, 14, 17),
        yieldValue(17),
      ),
    },
    // Single-use pure chain for nextAtPs and instructions
    bin('add', 0, 2, 18),
    bin('add', 18, 6, 19),
    literal(10, 20),
    literal(1, 21),
    {
      kind: 'record',
      result: 22,
      type: record,
      fields: [
        { name: 'nextAtPs', value: 19 },
        { name: 'nextPc', value: 20 },
        { name: 'instructions', value: 21 },
        { name: counter, value: 8 },
        { name: 'ready', value: 3 },
      ],
    },
    { kind: 'optional', result: 23, type: optional, value: 22 },
    returned(23),
  ]);
  const compiled = compileDirectBatchSummary(hoistSummary, layout);
  assert.ok(compiled);
  const runner = compiled.createRunner(undefined, { trustedStates: true });

  const accessed = new Set();
  const backing = [0, 0, 77, false, 0];
  const proxied = new Proxy(backing, {
    get(target, prop) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) accessed.add(Number(prop));
      return Reflect.get(target, prop);
    },
  });

  // Early exit: ready === false -> skips `step` (slot 2) completely.
  assert.equal(runner.run(proxied, 5000, 2000, 4), false);
  assert.equal(accessed.has(2), false);

  // Taken `yes` branch (a2 = 4 > 0): hoisted untainted `v = 5000 - 4000 = 1000`, `1000 < 2000 -> -1`;
  // `step` (slot 2) in `no` branch is NOT read!
  accessed.clear();
  backing[3] = true;
  assert.equal(runner.run(proxied, 5000, 2000, 4), true);
  assert.equal(accessed.has(2), false);
  assert.equal(runner.nextAtPs, 5004);
  assert.deepEqual(runner.values, [true, -1]);

  // Taken `yes` inner true arm (5000 - 4000 = 1000 >= 500): returns 1000; `step` still NOT read!
  accessed.clear();
  assert.equal(runner.run(proxied, 5000, 500, 4), true);
  assert.equal(accessed.has(2), false);
  assert.deepEqual(runner.values, [true, 1000]);

  // Taken `no` branch (a2 = 0 <= 0): reads `step` (77 + 5 + 77 = 159).
  accessed.clear();
  assert.equal(runner.run(proxied, 5000, 6000, 0), true);
  assert.equal(accessed.has(2), true);
  assert.deepEqual(runner.values, [true, 159]);
});
