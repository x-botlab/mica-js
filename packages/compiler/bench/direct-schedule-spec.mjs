import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { compileDirectJit } from '@mica-js/compiler';

const FUSION_PROBE = Symbol.for('mica-js.compiler/direct-fusion');

const flag = process.argv[2];
if (flag !== undefined && flag !== '--smoke') {
  throw new RangeError('Usage: node direct-schedule-spec.mjs [--smoke]');
}

const config =
  flag === '--smoke'
    ? { warmupSteps: 500, rounds: 1_000, samples: 3 }
    : { warmupSteps: 5_000, rounds: 100_000, samples: 7 };

// 3-core 100 / 250 / 250 MHz (10000 / 4000 / 4000 ps) multi-shard benchmark:
// Compares dynamic scheduling (split: false, arbitrating every step without specialization)
// vs model-proved schedule-specialized cross-shard closed ring (canStatic + relative timers).
const names = [
  'pc',
  'c0',
  'c1',
  'c2',
  'r0',
  'r1',
  'r2',
  'cycle0',
  'cycle1',
  'cycle2',
  'mask',
  'lastCore',
  'eventAtPs',
  'arbitrations',
];

function makeStaticGuard() {
  let id = 0;
  const ops = [];
  const val = (op, type = 'bool') => {
    const r = id++;
    ops.push({ ...op, result: r, type: { kind: type } });
    return r;
  };
  const c = (v) =>
    val(
      {
        kind: 'constant',
        constant: { kind: typeof v === 'boolean' ? 'bool' : 'number', value: v },
      },
      typeof v === 'boolean' ? 'bool' : 'number',
    );
  const read = (n) => val({ kind: 'read', resource: 'state', name: n }, 'number');
  const eq = (n, k) => val({ kind: 'binary', operator: 'equal', left: read(n), right: c(k) });
  const conds = [
    eq('mask', 7),
    eq('cycle0', 10000),
    eq('cycle1', 4000),
    eq('cycle2', 4000),
    eq('eventAtPs', 0),
  ];
  let cur = conds[0];
  for (let i = 1; i < conds.length; i++) {
    cur = val({
      kind: 'and',
      left: cur,
      right: { type: { kind: 'bool' }, body: { operations: [{ kind: 'yield', value: conds[i] }] } },
    });
  }
  ops.push({ kind: 'returnValue', value: cur });
  return {
    kind: 'function',
    name: 'canStatic',
    pure: true,
    params: [],
    returns: { kind: 'bool' },
    body: { operations: ops },
  };
}

function makeCoreStep(pc, coreIdx, selfLoopNextPc, peerNext0, peerNext1) {
  let id = 0;
  const ops = [];
  const val = (op, type = 'number', target = ops) => {
    const r = id++;
    target.push({ ...op, result: r, type: { kind: type } });
    return r;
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
  const read = (n, target = ops) =>
    val({ kind: 'read', resource: 'state', name: n }, 'number', target);

  const countState = `c${coreIdx}`;
  const readyState = `r${coreIdx}`;
  const cycleState = `cycle${coreIdx}`;

  const selectEarliestTarget = (targetArr) => {
    const nr0 = read('r0', targetArr);
    const nr1 = read('r1', targetArr);
    const nr2 = read('r2', targetArr);
    // Pick earliest among other two cores or self; on nominal 10:4:4 we pick between 0, 10, 20.
    // Core 1 runs if nr1 <= nr0 and nr1 <= nr2 (unless tie after core 0 already picked core 1);
    // keep pure monotonic compare across (r0, r1, r2) with next PC alternation for core 1/2.
    const r1LeR0 = val(
      { kind: 'binary', operator: 'lessThanOrEqual', left: nr1, right: nr0 },
      'bool',
      targetArr,
    );
    const r1LeR2 = val(
      { kind: 'binary', operator: 'lessThanOrEqual', left: nr1, right: nr2 },
      'bool',
      targetArr,
    );
    const pick1 = val(
      {
        kind: 'and',
        left: r1LeR0,
        right: { type: { kind: 'bool' }, body: { operations: [{ kind: 'yield', value: r1LeR2 }] } },
      },
      'bool',
      targetArr,
    );
    const r2LeR0 = val(
      { kind: 'binary', operator: 'lessThanOrEqual', left: nr2, right: nr0 },
      'bool',
      targetArr,
    );
    return val(
      {
        kind: 'select',
        condition: pick1,
        yes: {
          type: { kind: 'number' },
          body: {
            operations: [
              {
                kind: 'constant',
                constant: { kind: 'number', value: peerNext0 },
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
                kind: 'select',
                condition: r2LeR0,
                yes: {
                  type: { kind: 'number' },
                  body: {
                    operations: [
                      {
                        kind: 'constant',
                        constant: { kind: 'number', value: peerNext1 },
                        result: 801,
                        type: { kind: 'number' },
                      },
                      { kind: 'yield', value: 801 },
                    ],
                  },
                },
                no: {
                  type: { kind: 'number' },
                  body: {
                    operations: [
                      {
                        kind: 'constant',
                        constant: { kind: 'number', value: selfLoopNextPc },
                        result: 802,
                        type: { kind: 'number' },
                      },
                      { kind: 'yield', value: 802 },
                    ],
                  },
                },
                result: 803,
                type: { kind: 'number' },
              },
              { kind: 'yield', value: 803 },
            ],
          },
        },
      },
      'number',
      targetArr,
    );
  };

  const guardCall = val({ kind: 'callValue', pure: true, name: 'canStatic', args: [] }, 'bool');
  const yesOps = [];
  const ccFast = read(countState, yesOps);
  yesOps.push({
    kind: 'write',
    name: countState,
    value: val(
      { kind: 'binary', operator: 'add', left: ccFast, right: c(1, yesOps) },
      'number',
      yesOps,
    ),
  });
  const rcFast = read(readyState, yesOps);
  const cyFast = read(cycleState, yesOps);
  yesOps.push({
    kind: 'write',
    name: readyState,
    value: val({ kind: 'binary', operator: 'add', left: rcFast, right: cyFast }, 'number', yesOps),
  });
  yesOps.push({ kind: 'write', name: 'lastCore', value: c(coreIdx, yesOps) });
  const fastTarget = selectEarliestTarget(yesOps);
  yesOps.push({ kind: 'redirect', target: fastTarget, delay: c(1, yesOps) });
  ops.push({ kind: 'if', condition: guardCall, yes: { operations: yesOps } });

  // Dynamic fallback path (arbitrary mask / eventAtPs / clock changes)
  const ccSlow = read(countState);
  ops.push({
    kind: 'write',
    name: countState,
    value: val({ kind: 'binary', operator: 'add', left: ccSlow, right: c(1) }),
  });
  const rcSlow = read(readyState);
  const cySlow = read(cycleState);
  ops.push({
    kind: 'write',
    name: readyState,
    value: val({ kind: 'binary', operator: 'add', left: rcSlow, right: cySlow }),
  });
  ops.push({ kind: 'write', name: 'lastCore', value: c(coreIdx) });
  const arb = read('arbitrations');
  ops.push({
    kind: 'write',
    name: 'arbitrations',
    value: val({ kind: 'binary', operator: 'add', left: arb, right: c(1) }),
  });
  ops.push({ kind: 'write', name: 'pc', value: selectEarliestTarget(ops) });
  ops.push({ kind: 'elapse', duration: c(1) });

  return { pc, nextPc: selfLoopNextPc, body: { operations: ops } };
}

// 5-PC set across 3 shards:
// PC 0 (Core 0, 10000 ps), PC 10/12 (Core 1, 4000 ps), PC 20/22 (Core 2, 4000 ps).
// Core 0 redirects to 10 (Core 1) or 20 (Core 2); Core 1 alternates 10 -> 20/22 -> 12 -> 20/22 -> 10 ...
const instructions = [
  makeCoreStep(0, 0, 0, 10, 20),
  makeCoreStep(10, 1, 0, 12, 20),
  makeCoreStep(12, 1, 0, 10, 22),
  makeCoreStep(20, 2, 0, 12, 22),
  makeCoreStep(22, 2, 0, 10, 20),
];

const staticGuard = makeStaticGuard();
const dynamicSession = compileDirectJit.createSession({
  states: new Map(names.map((n, i) => [n, i])),
  memories: new Map(),
  pc: { name: 'pc', index: 0 },
  functions: new Map([['canStatic', staticGuard]]),
  host: true,
  split: false,
});
dynamicSession.add(instructions);

const specializedSession = compileDirectJit.createSession({
  states: new Map(names.map((n, i) => [n, i])),
  memories: new Map(),
  pc: { name: 'pc', index: 0 },
  functions: new Map([['canStatic', staticGuard]]),
  host: true,
  split: true,
  shardSize: 1,
});
specializedSession.add(instructions);

const makeFrame = () => ({
  states: [0, 0, 0, 0, 0, 0, 0, 10000, 4000, 4000, 7, 2, 0, 0],
  memories: [],
  memoryViews: [],
  stateDirty: [0],
  memoryDirty: [0],
  blockedStates: [0],
  blockedMemories: [0],
  locals: new Array(Math.max(16, dynamicSession.localCount, specializedSession.localCount)),
  time: 0,
  due: 0,
  resume: 0,
  publishPending: false,
  fusedPending: false,
  stopAfterInstruction: false,
});

// Warmup specialized session until closed ring forms.
const warmF = makeFrame();
assert.equal(specializedSession.run(warmF, config.warmupSteps), 'deadline');
const fusion = specializedSession[FUSION_PROBE]();
assert.equal(fusion.active, 1, `expected active fused ring, got ${JSON.stringify(fusion)}`);
assert.equal(fusion.routes[0]?.closed, true);

// Parity check between dynamic and specialized across 500 steps (with 1 ps granularity).
const checkDyn = makeFrame();
const checkSpec = makeFrame();
for (let t = 1; t <= 200; t++) {
  assert.equal(dynamicSession.run(checkDyn, t), 'deadline');
  assert.equal(specializedSession.run(checkSpec, t), 'deadline');
}
assert.deepEqual(checkSpec.states, checkDyn.states);
assert.equal(checkSpec.time, checkDyn.time);

const runBench = (session) => {
  const samples = [];
  for (let i = 0; i < config.samples; i++) {
    const f = makeFrame();
    const t0 = performance.now();
    assert.equal(session.run(f, config.rounds), 'deadline');
    samples.push(performance.now() - t0);
  }
  const medianMs = [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)];
  return { medianMs, nsPerInstruction: (medianMs * 1e6) / config.rounds, samples };
};

const dynamicRes = runBench(dynamicSession);
const specializedRes = runBench(specializedSession);

console.log(
  JSON.stringify({
    node: process.version,
    steps: config.rounds,
    dynamic: dynamicRes,
    specialized: specializedRes,
    speedup: dynamicRes.medianMs / specializedRes.medianMs,
    fusion,
  }),
);

dynamicSession.dispose();
specializedSession.dispose();
