import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { compileDirectJit } from '@mica-js/compiler';

// Run each variant in a new process. Compile, correctness checks and frame setup are untimed.
// Checkpoint reentry measures the same compiler session with a synthetic host, without board admission.
const [variant, flag, ...extra] = process.argv.slice(2);
const modes = {
  'route-resident': { shardSize: 4, checkpoint: false, reenter: false },
  'route-cross': { shardSize: 1, checkpoint: false, reenter: false },
  'checkpoint-inline': { shardSize: 4, checkpoint: true, reenter: false },
  'checkpoint-reenter': { shardSize: 4, checkpoint: true, reenter: true },
};
if (!Object.hasOwn(modes, variant) || (flag !== undefined && flag !== '--smoke') || extra.length) {
  throw new Error(`Usage: node direct-route-cost.mjs <${Object.keys(modes).join('|')}> [--smoke]`);
}
const { shardSize, checkpoint, reenter } = modes[variant];
const config =
  flag === '--smoke'
    ? { warmup: 300, rounds: 200, samples: 3 }
    : { warmup: 100_000, rounds: 250_000, samples: 7 };
const phases = [
  { pc: 0, nextPc: 2, duration: 1, offset: 0, add: 1 },
  { pc: 2, nextPc: 4, duration: 2, offset: 1, add: 2, publish: true },
  { pc: 4, nextPc: 6, duration: 3, offset: 2, add: 3 },
  { pc: 6, nextPc: 0, duration: 4, offset: 3, add: 4 },
];
const period = phases.reduce((time, phase) => time + phase.duration, 0);
const ram = { kind: 'memory', name: 'ram' };
const names = ['pc', 'accumulator', 'marker', 'suffix'];
const markerBit = 1 << names.indexOf('marker');
const suffixBit = 1 << names.indexOf('suffix');
const initialStates = [0, 3, 0, 0];
const initialBytes = [11, 23, 37, 49];

function instruction({ pc, nextPc, duration, offset, add, publish }) {
  const operations = [];
  let serial = 0;
  const number = (op) => {
    const result = serial++;
    operations.push({ ...op, result, type: { kind: 'number' } });
    return result;
  };
  const constant = (value) => number({ kind: 'constant', constant: { kind: 'number', value } });
  const plus = (left, right) => number({ kind: 'binary', operator: 'add', left, right });
  const address = constant(offset);
  const byte = number({ kind: 'load8', memory: ram, offset: address });
  const value = plus(byte, constant(add));
  const accumulator = plus(number({ kind: 'read', resource: 'state', name: 'accumulator' }), value);
  operations.push(
    { kind: 'write', name: 'accumulator', value: accumulator },
    { kind: 'store8', memory: ram, offset: address, value },
  );
  if (publish) operations.push({ kind: 'write', name: 'marker', value });
  operations.push({ kind: 'elapse', duration: constant(duration) });
  if (publish) operations.push({ kind: 'write', name: 'suffix', value: accumulator });
  return { pc, nextPc, body: { operations } };
}

// The hosted emitter can hoist loop state when every PC is in one shard. Disable hosting
// for both routing variants to keep that optimization out of the routing comparison.
const session = compileDirectJit.createSession({
  states: new Map(names.map((name, i) => [name, i])),
  memories: new Map([['ram', 0]]),
  pc: { name: 'pc', index: 0 },
  shardSize,
  host: checkpoint,
  blockedStates: new Set(checkpoint ? ['marker'] : []),
});
session.add(phases.map(instruction));
assert.deepEqual(
  session.pcs,
  phases.map(({ pc }) => pc),
);
assert.equal(session.shardCount, phases.length / shardSize);
const stats = session.stats();
assert.equal(stats.spansInstalled + stats.loopsInstalled + stats.sharedRoutes, 0);

function createFrame() {
  const bytes = Uint8Array.from(initialBytes);
  const publication = { time: -1, marker: 0, byte: 0 };
  const finish = { time: -1, suffix: 0 };
  const frame = {
    states: [...initialStates],
    memories: [bytes],
    memoryViews: [new DataView(bytes.buffer)],
    stateDirty: [0],
    memoryDirty: [0],
    blockedStates: [checkpoint ? markerBit : 0],
    locals: new Array(session.localCount),
    time: 0,
    due: 0,
    resume: 0,
    publishPending: false,
    stopAfterInstruction: false,
    publishCheckpoint() {
      publication.time = frame.time;
      publication.marker = frame.states[2];
      publication.byte = bytes[1];
      frame.stateDirty[0] = 0;
      frame.memoryDirty[0] = 0;
      frame.publishPending = false;
      return true;
    },
    finishCheckpoint() {
      finish.time = frame.time;
      finish.suffix = frame.states[3];
      frame.stateDirty[0] = 0;
      frame.stopAfterInstruction = false;
      return !reenter;
    },
  };
  return { frame, publication, finish };
}

function reference() {
  return { states: [...initialStates], bytes: [...initialBytes], time: 0 };
}

function prefix(model, phase) {
  const value = model.bytes[phase.offset] + phase.add;
  model.bytes[phase.offset] = value & 255;
  model.states[0] = phase.nextPc;
  model.states[1] += value;
  if (phase.publish) model.states[2] = value;
}

function advance(model, rounds, events) {
  for (let i = 0; i < rounds; ++i) {
    for (const phase of phases) {
      prefix(model, phase);
      const due = model.time + phase.duration;
      if (phase.publish) {
        if (events) events.push(['publish', model.time, due, ...model.states, ...model.bytes]);
        model.states[3] = model.states[1];
        if (events) events.push(['finish', due, ...model.states, ...model.bytes]);
      }
      model.time = due;
    }
  }
  return model;
}

function checkFrame(frame, model) {
  assert.deepEqual(frame.states, model.states);
  assert.deepEqual([...frame.memories[0]], model.bytes);
  assert.equal(frame.time, model.time);
  assert.equal(frame.due, model.time);
  assert.notEqual(frame.resume, 0, 'elapse at deadline leaves a pending continuation');
  assert.equal(frame.publishPending, false);
  assert.equal(frame.stopAfterInstruction, false);
}

// In routing mode, stop at each phase boundary on a separate frame to check every prefix
// and the captured suffix on resumption. The timed frame only stops at the final deadline.
function checkPhases() {
  const { frame } = createFrame();
  const model = reference();
  for (let round = 0; round < 2; ++round) {
    let previous;
    for (const phase of phases) {
      if (previous?.publish) model.states[3] = model.states[1];
      prefix(model, phase);
      model.time += phase.duration;
      assert.equal(session.run(frame, model.time), 'deadline');
      checkFrame(frame, model);
      previous = phase;
    }
  }
}

function verify() {
  if (!checkpoint) checkPhases();
  const { frame } = createFrame();
  const actual = [];
  const expected = [];
  const misses = [];
  const model = reference();
  let deadline;
  const { publishCheckpoint, finishCheckpoint } = frame;
  frame.publishCheckpoint = () => {
    assert(frame.publishPending && frame.resume !== 0);
    assert(frame.stateDirty[0] & markerBit);
    assert.equal(frame.memoryDirty[0], 1);
    actual.push(['publish', frame.time, frame.due, ...frame.states, ...frame.memories[0]]);
    return publishCheckpoint();
  };
  frame.finishCheckpoint = (limit, emptySuffix) => {
    assert.equal(limit, deadline);
    assert.equal(emptySuffix, false);
    assert.equal(frame.resume, 0);
    assert.equal(frame.stateDirty[0], suffixBit);
    assert.equal(frame.memoryDirty[0], 0);
    actual.push(['finish', frame.time, ...frame.states, ...frame.memories[0]]);
    return finishCheckpoint();
  };
  for (const rounds of [2, 1]) {
    deadline = model.time + rounds * period;
    advance(model, rounds, checkpoint ? expected : undefined);
    let reason;
    while ((reason = session.run(frame, deadline)) === 'invalidated') {
      assert(reenter && misses.length < 3, 'unexpected session exit');
      assert.equal(frame.resume, 0, 'reenter at the next PC, after the suffix');
      assert.equal(frame.stopAfterInstruction, false);
      assert.equal(frame.publishPending, false);
      misses.push([frame.time, ...frame.states, ...frame.memories[0]]);
    }
    assert.equal(reason, 'deadline');
    checkFrame(frame, model);
    const resume = frame.resume;
    assert.equal(session.run(frame, deadline), 'deadline');
    assert.equal(frame.resume, resume, 'deadline equality does not consume the suffix');
    checkFrame(frame, model);
  }
  assert.deepEqual(actual, expected);
  assert.deepEqual(
    misses,
    reenter ? expected.filter(([kind]) => kind === 'finish').map((event) => event.slice(1)) : [],
  );
  return { publicationAndFinish: actual, invalidatedReturns: misses.length, ...model };
}

function run(frame, deadline) {
  let reason;
  while ((reason = session.run(frame, deadline)) === 'invalidated') {
    // The finish hook already left the frame ready for entry at the next PC.
  }
  return reason;
}

const warmup = createFrame();
assert.equal(run(warmup.frame, config.warmup * period), 'deadline');
const deadline = config.rounds * period;
const model = advance(reference(), config.rounds);
const lastPublication = deadline - period + phases[0].duration;
const elapsedMs = [];
for (let i = 0; i < config.samples; ++i) {
  const { frame, publication, finish } = createFrame();
  const start = performance.now();
  const reason = run(frame, deadline);
  elapsedMs.push(performance.now() - start);
  assert.equal(reason, 'deadline');
  checkFrame(frame, model);
  if (checkpoint) {
    assert.deepEqual(publication, {
      time: lastPublication,
      marker: model.states[2],
      byte: model.bytes[1],
    });
    assert.deepEqual(finish, {
      time: lastPublication + phases[1].duration,
      suffix: model.states[3],
    });
  }
}
const instructions = config.rounds * phases.length;
const medianMs = [...elapsedMs].sort((a, b) => a - b)[Math.floor(elapsedMs.length / 2)];
console.log(
  JSON.stringify({
    variant,
    node: process.version,
    config,
    shardSize,
    shards: session.shardCount,
    phases,
    workPerSample: {
      instructions,
      loads: instructions,
      stores: instructions,
      timePs: deadline,
      publications: checkpoint ? config.rounds : 0,
      finishes: checkpoint ? config.rounds : 0,
      // With one route per shard, every adjacent phase in the checked sequence returns
      // a PC to the dispatcher. The final instruction suspends at the deadline instead.
      crossShardTransitions: shardSize === 1 ? instructions - 1 : 0,
      invalidatedReturns: reenter ? config.rounds : 0,
      sessionEntries: reenter ? config.rounds + 1 : 1,
    },
    final: model,
    verification: verify(),
    elapsedMs,
    medianMs,
    nsPerInstruction: (medianMs * 1e6) / instructions,
  }),
);
session.dispose();
