import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { compileDirectJit } from '@mica-js/compiler';

const FUSION_PROBE = Symbol.for('mica-js.compiler/direct-fusion');

const [variant = 'timing', flag] = process.argv.slice(2);
if (!['timing', 'diagnostics'].includes(variant) || (flag !== undefined && flag !== '--smoke')) {
  throw new RangeError('Usage: node direct-fusion.mjs <timing|diagnostics> [--smoke]');
}

const config =
  flag === '--smoke'
    ? { warmupRounds: 200, rounds: 500, samples: 3 }
    : { warmupRounds: 20_000, rounds: 100_000, samples: 7 };

// 4-instruction cross-shard interleaved ring (two simulated cores alternating):
// PC 0 (core A): if (canFast()) { r0 = r0 - 1; ready0 += 4; next = 10; } else ...
// PC 10 (core B): if (canFast()) { r1 = r1 - 1; ready1 += 4; next = 2; } else ...
// PC 2 (core A): if (canFast()) { next = 12; ready0 += 4; } else ...
// PC 12 (core B): if (canFast()) { next = 0; ready1 += 4; } else ...
// Note: PC 0, 2 share Shard 1; PC 10, 12 share Shard 2 (shardSize = 2), so every step crosses shards!
const names = [
  'pc',
  'r0',
  'r1',
  'ready0',
  'ready1',
  'quiet',
  'irq0',
  'irq1',
  'slowHits',
  'cycle0',
  'cycle1',
];

function makeGuardFn() {
  let id = 0;
  const ops = [];
  const val = (op, type = 'bool') => {
    const result = id++;
    ops.push({ ...op, result, type: { kind: type } });
    return result;
  };
  const quiet = val({ kind: 'read', resource: 'state', name: 'quiet' });
  const irq0 = val({ kind: 'read', resource: 'state', name: 'irq0' });
  const irq1 = val({ kind: 'read', resource: 'state', name: 'irq1' });
  const c0 = val({ kind: 'read', resource: 'state', name: 'cycle0' }, 'number');
  const c1 = val({ kind: 'read', resource: 'state', name: 'cycle1' }, 'number');
  const zero = val({ kind: 'constant', constant: { kind: 'number', value: 0 } }, 'number');
  const c0Pos = val({ kind: 'binary', operator: 'greaterThan', left: c0, right: zero });
  const c1Pos = val({ kind: 'binary', operator: 'greaterThan', left: c1, right: zero });
  const noIrq0 = val({ kind: 'unary', operator: 'not', value: irq0 });
  const noIrq1 = val({ kind: 'unary', operator: 'not', value: irq1 });
  const a1 = val({
    kind: 'binary',
    operator: 'equal',
    left: quiet,
    right: val({ kind: 'constant', constant: { kind: 'bool', value: true } }),
  });
  const a2 = val({
    kind: 'and',
    left: a1,
    right: { type: { kind: 'bool' }, body: { operations: [{ kind: 'yield', value: noIrq0 }] } },
  });
  const a3 = val({
    kind: 'and',
    left: a2,
    right: { type: { kind: 'bool' }, body: { operations: [{ kind: 'yield', value: noIrq1 }] } },
  });
  const a4 = val({
    kind: 'and',
    left: a3,
    right: { type: { kind: 'bool' }, body: { operations: [{ kind: 'yield', value: c0Pos }] } },
  });
  const a5 = val({
    kind: 'and',
    left: a4,
    right: { type: { kind: 'bool' }, body: { operations: [{ kind: 'yield', value: c1Pos }] } },
  });
  ops.push({ kind: 'returnValue', value: a5 });
  return {
    kind: 'function',
    name: 'canFast',
    pure: true,
    params: [],
    returns: { kind: 'bool' },
    body: { operations: ops },
  };
}

function makeGuardedInstruction({ pc, nextPc, regName, readyName, cycleName, fastTarget, delay }) {
  let id = 0;
  const ops = [];
  const val = (op, type = 'number', target = ops) => {
    const result = id++;
    target.push({ ...op, result, type: { kind: type } });
    return result;
  };
  const c = (v, target = ops) =>
    val(
      {
        kind: 'constant',
        constant: { kind: typeof v === 'boolean' ? 'bool' : 'number', value: v },
      },
      typeof v === 'boolean' ? 'bool' : 'number',
      target,
    );
  const guardCall = val({ kind: 'callValue', pure: true, name: 'canFast', args: [] }, 'bool');
  const yesOps = [];
  if (regName !== undefined) {
    const r = val({ kind: 'read', resource: 'state', name: regName }, 'number', yesOps);
    const nextR = val(
      { kind: 'binary', operator: 'subtract', left: r, right: c(1, yesOps) },
      'number',
      yesOps,
    );
    yesOps.push({ kind: 'write', name: regName, value: nextR });
  }
  const rdy = val({ kind: 'read', resource: 'state', name: readyName }, 'number', yesOps);
  const cyc = val({ kind: 'read', resource: 'state', name: cycleName }, 'number', yesOps);
  const nextRdy = val({ kind: 'binary', operator: 'add', left: rdy, right: cyc }, 'number', yesOps);
  yesOps.push({ kind: 'write', name: readyName, value: nextRdy });
  yesOps.push({
    kind: 'redirect',
    target: c(fastTarget, yesOps),
    delay: c(delay, yesOps),
  });
  ops.push({ kind: 'if', condition: guardCall, yes: { operations: yesOps } });

  // Slow path: increment slowHits and advance
  const slow = val({ kind: 'read', resource: 'state', name: 'slowHits' });
  ops.push({
    kind: 'write',
    name: 'slowHits',
    value: val({ kind: 'binary', operator: 'add', left: slow, right: c(1) }),
  });
  ops.push({ kind: 'write', name: 'pc', value: c(fastTarget) });
  ops.push({ kind: 'elapse', duration: c(delay) });
  return { pc, nextPc, body: { operations: ops } };
}

const ring = [
  {
    pc: 0,
    nextPc: 2,
    regName: 'r0',
    readyName: 'ready0',
    cycleName: 'cycle0',
    fastTarget: 10,
    delay: 1,
  },
  {
    pc: 2,
    nextPc: 4,
    regName: undefined,
    readyName: 'ready0',
    cycleName: 'cycle0',
    fastTarget: 12,
    delay: 3,
  },
  {
    pc: 10,
    nextPc: 12,
    regName: 'r1',
    readyName: 'ready1',
    cycleName: 'cycle1',
    fastTarget: 2,
    delay: 3,
  },
  {
    pc: 12,
    nextPc: 0,
    regName: undefined,
    readyName: 'ready1',
    cycleName: 'cycle1',
    fastTarget: 0,
    delay: 3,
  },
];
// Round sequence: 0 (+1 -> 10) -> 10 (+3 -> 2) -> 2 (+3 -> 12) -> 12 (+3 -> 0) = 10 ps per 4-instruction round.
const roundPs = 10;

const session = compileDirectJit.createSession({
  states: new Map(names.map((name, index) => [name, index])),
  memories: new Map(),
  pc: { name: 'pc', index: 0 },
  functions: new Map([['canFast', makeGuardFn()]]),
  host: true,
  split: true,
  shardSize: 1,
});
session.add(ring.map(makeGuardedInstruction));
assert.equal(session.shardCount, 4);

function makeFrame(quiet = true) {
  return {
    states: [0, 1_000_000, 1_000_000, 0, 1, quiet, false, false, 0, 4, 4],
    memories: [],
    memoryViews: [],
    stateDirty: [0],
    memoryDirty: [0],
    blockedStates: [0],
    blockedMemories: [0],
    locals: new Array(Math.max(16, session.localCount)),
    time: 0,
    due: 0,
    resume: 0,
    publishPending: false,
    fusedPending: false,
    stopAfterInstruction: false,
  };
}

function refAt(deadline, quiet = true) {
  const stepSeq = [
    { pc: 0, reg: 1, ready: 3, cycle: 9, next: 10, delay: 1 },
    { pc: 10, reg: 2, ready: 4, cycle: 10, next: 2, delay: 3 },
    { pc: 2, reg: undefined, ready: 3, cycle: 9, next: 12, delay: 3 },
    { pc: 12, reg: undefined, ready: 4, cycle: 10, next: 0, delay: 3 },
  ];
  const s = [0, 1_000_000, 1_000_000, 0, 1, quiet, false, false, 0, 4, 4];
  let time = 0;
  let resume = false;
  let idx = 0;
  while (time < deadline) {
    const st = stepSeq[idx];
    if (!quiet) s[8]++;
    if (quiet && st.reg !== undefined) s[st.reg]--;
    if (quiet) s[st.ready] += s[st.cycle];
    s[0] = st.next;
    const due = time + st.delay;
    if (due >= deadline) {
      time = deadline;
      resume = true;
      break;
    }
    time = due;
    idx = (idx + 1) & 3;
  }
  return { states: s, time, resume };
}

// Warmup and trigger edge probes -> fusion.
const warm = makeFrame();
assert.equal(session.run(warm, config.warmupRounds * roundPs), 'deadline');
const probeReport = session[FUSION_PROBE]();
assert.equal(probeReport.active, 1, 'expected 1 active closed ring');
assert.equal(probeReport.routes[0]?.closed, true, 'expected closed ring route');
assert.equal(probeReport.routes[0]?.memberPcs.length, 4, 'expected 4-PC ring');

// Verify +-1 ps boundaries on fused session.
for (let deadline = 1; deadline <= 60; deadline++) {
  const f = makeFrame(true);
  for (let d = 1; d <= deadline; d++) {
    assert.equal(session.run(f, d), 'deadline');
    assert.equal(session.run(f, d), 'deadline');
  }
  const ref = refAt(deadline, true);
  assert.deepEqual(f.states, ref.states, `states mismatch at ${deadline}`);
  assert.equal(f.time, ref.time);
  assert.equal(f.resume !== 0, ref.resume);
}

// Also verify slow-path parity (quiet = false).
const slowFrame = makeFrame(false);
assert.equal(session.run(slowFrame, 100 * roundPs + 4), 'deadline');
const slowRef = refAt(100 * roundPs + 4, false);
assert.deepEqual(slowFrame.states, slowRef.states);
assert.equal(slowFrame.time, slowRef.time);

const elapsedMs = [];
const deadline = config.rounds * roundPs;
const expected = refAt(deadline, true);
for (let i = 0; i < config.samples; i++) {
  const f = makeFrame(true);
  const start = performance.now();
  const reason = session.run(f, deadline);
  elapsedMs.push(performance.now() - start);
  assert.equal(reason, 'deadline');
  assert.deepEqual(f.states, expected.states);
  assert.equal(f.time, expected.time);
}

const instructions = config.rounds * 4;
const medianMs = [...elapsedMs].sort((a, b) => a - b)[Math.floor(elapsedMs.length / 2)];
console.log(
  JSON.stringify({
    variant,
    node: process.version,
    instructions,
    medianMs,
    nsPerInstruction: (medianMs * 1e6) / instructions,
    elapsedMs,
    fusion: session[FUSION_PROBE](),
  }),
);
session.dispose();
