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
