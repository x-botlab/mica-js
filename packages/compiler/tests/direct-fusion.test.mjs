import assert from 'node:assert/strict';
import test from 'node:test';
import { compileDirectJit } from '../dist/index.js';

const FUSION_PROBE = Symbol.for('mica-js.compiler/direct-fusion');

function makeIrBuilder() {
  let serial = 0;
  const operations = [];
  const val = (op, type = 'number', target = operations) => {
    const result = serial++;
    target.push({ ...op, result, type: { kind: type } });
    return result;
  };
  return {
    operations,
    val,
    c: (v) =>
      val(
        {
          kind: 'constant',
          constant: { kind: typeof v === 'boolean' ? 'bool' : 'number', value: v },
        },
        typeof v === 'boolean' ? 'bool' : 'number',
      ),
    read: (name, type = 'number') => val({ kind: 'read', resource: 'state', name }, type),
    bin: (operator, left, right, type = 'number') =>
      val({ kind: 'binary', operator, left, right }, type),
    write: (name, value) => operations.push({ kind: 'write', name, value }),
    elapse: (duration) => operations.push({ kind: 'elapse', duration }),
    redirect: (target, delay) => operations.push({ kind: 'redirect', target, delay }),
    finish(pc, nextPc) {
      return { pc, nextPc, body: { operations } };
    },
  };
}

function makeBinding(extra = {}) {
  const names = ['pc', 'a', 'b', 'c', 'flag', 'limit'];
  return {
    states: new Map(names.map((name, index) => [name, index])),
    memories: new Map([['ram', 0]]),
    pc: { name: 'pc', index: 0 },
    host: true,
    split: true,
    shardSize: 1,
    ...extra,
  };
}

function makeFrame(session, states = [0, 0, 0, 0, true, 10], memory = [0, 0, 0, 0]) {
  const bytes = Uint8Array.from(memory);
  const publications = [];
  const finishes = [];
  const frame = {
    states: [...states],
    memories: [bytes],
    memoryViews: [new DataView(bytes.buffer)],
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
    publishCheckpoint() {
      publications.push({ time: frame.time, states: [...frame.states] });
      frame.stateDirty[0] = 0;
      frame.publishPending = false;
      return true;
    },
    finishCheckpoint(limit, emptySuffix) {
      finishes.push({ time: frame.time, limit, emptySuffix, states: [...frame.states] });
      frame.stopAfterInstruction = false;
      return true;
    },
  };
  return { frame, publications, finishes };
}

function makeCrossShardPairProgram() {
  // Shard 1 (pc=0): a += 1; redirect(pc = (flag ? 10 : 20), delay = 3)
  // Shard 2 (pc=10): b += 2; redirect(pc = 0, delay = 5)
  // Shard 3 (pc=20): c += 3; elapse(7), nextPc = 0
  const b0 = makeIrBuilder();
  const nextA = b0.bin('add', b0.read('a'), b0.c(1));
  b0.write('a', nextA);
  const target0 = b0.val({
    kind: 'select',
    condition: b0.read('flag', 'bool'),
    yes: { type: { kind: 'number' }, body: { operations: [] } },
    no: { type: { kind: 'number' }, body: { operations: [] } },
  });
  // Rebuild select properly with yield inside yes/no
  b0.operations.pop();
  const yesVal = 10;
  const noVal = 20;
  const targetSel = {
    kind: 'select',
    condition: b0.read('flag', 'bool'),
    yes: {
      type: { kind: 'number' },
      body: {
        operations: [
          {
            kind: 'constant',
            constant: { kind: 'number', value: yesVal },
            result: 100,
            type: { kind: 'number' },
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
            constant: { kind: 'number', value: noVal },
            result: 101,
            type: { kind: 'number' },
          },
          { kind: 'yield', value: 101 },
        ],
      },
    },
    result: target0,
    type: { kind: 'number' },
  };
  b0.operations.push(targetSel);
  b0.redirect(target0, b0.c(3));

  const b10 = makeIrBuilder();
  b10.write('b', b10.bin('add', b10.read('b'), b10.c(2)));
  b10.redirect(b10.c(0), b10.c(5));

  const b20 = makeIrBuilder();
  b20.write('c', b20.bin('add', b20.read('c'), b20.c(3)));
  b20.elapse(b20.c(7));

  return [b0.finish(0, 2), b10.finish(10, 12), b20.finish(20, 0)];
}

function stepReference(state) {
  if (state.pc === 0) {
    state.a += 1;
    state.pc = state.flag ? 10 : 20;
    return 3;
  }
  if (state.pc === 10) {
    state.b += 2;
    state.pc = 0;
    return 5;
  }
  if (state.pc === 20) {
    state.c += 3;
    state.pc = 0;
    return 7;
  }
  throw new Error(`unexpected pc ${state.pc}`);
}

function runReferenceUntil(deadline, initial = { pc: 0, a: 0, b: 0, c: 0, flag: true }) {
  const s = { ...initial };
  let time = 0;
  let resume = false;
  while (true) {
    if (time >= deadline) break;
    const dur = stepReference(s);
    const due = time + dur;
    if (due >= deadline) {
      time = deadline;
      resume = true;
      break;
    }
    time = due;
  }
  return { ...s, time, resume };
}

test('cross-shard pair fusion activates after probe, handles +-1 ps deadlines and target miss', () => {
  const session = compileDirectJit.createSession(makeBinding());
  session.add(makeCrossShardPairProgram());
  assert.equal(session.shardCount, 3);

  const { frame } = makeFrame(session);
  // Run long enough to trigger EDGE_PROBE_SAMPLES (24) and execute fused routes.
  assert.equal(session.run(frame, 400), 'deadline');
  const report = session[FUSION_PROBE]();
  assert(report.installed >= 2, `expected >= 2 fused routes installed, got ${report.installed}`);
  assert(report.active >= 2);
  const expected400 = runReferenceUntil(400);
  assert.deepEqual(
    {
      pc: frame.states[0],
      a: frame.states[1],
      b: frame.states[2],
      c: frame.states[3],
      time: frame.time,
    },
    {
      pc: expected400.pc,
      a: expected400.a,
      b: expected400.b,
      c: expected400.c,
      time: expected400.time,
    },
  );

  // Now check every +-1 ps boundary across multiple rounds starting from fresh frame (same fused session!).
  for (let deadline = 1; deadline <= 64; deadline++) {
    const { frame: f } = makeFrame(session);
    // Test step-by-step resumption across odd increments and repeated deadline.
    for (let d = 1; d <= deadline; d++) {
      assert.equal(session.run(f, d), 'deadline');
      assert.equal(session.run(f, d), 'deadline');
    }
    const ref = runReferenceUntil(deadline);
    assert.deepEqual(
      {
        pc: f.states[0],
        a: f.states[1],
        b: f.states[2],
        c: f.states[3],
        time: f.time,
        resume: f.resume !== 0,
      },
      { pc: ref.pc, a: ref.a, b: ref.b, c: ref.c, time: ref.time, resume: ref.resume },
      `mismatch at deadline ${deadline}`,
    );
  }

  // Test target miss (flag = false routes 0 -> 20 instead of 0 -> 10).
  const { frame: missFrame } = makeFrame(session, [0, 0, 0, 0, false, 10]);
  assert.equal(session.run(missFrame, 55), 'deadline');
  const refMiss = runReferenceUntil(55, { pc: 0, a: 0, b: 0, c: 0, flag: false });
  assert.deepEqual(
    {
      pc: missFrame.states[0],
      a: missFrame.states[1],
      b: missFrame.states[2],
      c: missFrame.states[3],
      time: missFrame.time,
    },
    { pc: refMiss.pc, a: refMiss.a, b: refMiss.b, c: refMiss.c, time: refMiss.time },
  );
  session.dispose();
});

test('cross-shard pair fusion respects runtime BS observers on both members', () => {
  const session = compileDirectJit.createSession(makeBinding());
  session.add(makeCrossShardPairProgram());
  const { frame: warm } = makeFrame(session);
  assert.equal(session.run(warm, 300), 'deadline');
  assert(session[FUSION_PROBE]().active >= 2);

  // Observe state 'b' (slot 2 -> bit 4) mid-run: instruction at pc=10 must publish at due=8,
  // while instruction at pc=0 (writes 'a', slot 1) does not trigger BS publish.
  const { frame, publications, finishes } = makeFrame(session);
  frame.blockedStates[0] = 1 << 2;
  assert.equal(session.run(frame, 17), 'deadline');
  assert.deepEqual(publications, [
    { time: 3, states: [0, 1, 2, 0, true, 10] },
    { time: 11, states: [0, 2, 4, 0, true, 10] },
  ]);
  assert.equal(finishes.length, 2);
  assert.equal(frame.states[1], 3);
  assert.equal(frame.states[2], 4);
  assert.equal(frame.time, 17);
  session.dispose();
});

test('memory-reading and memory-writing instructions are excluded from P5.1a fusion', () => {
  const b0 = makeIrBuilder();
  const loaded = b0.val({
    kind: 'load8',
    memory: { kind: 'memory', name: 'ram' },
    offset: b0.c(0),
  });
  b0.write('a', loaded);
  b0.redirect(b0.c(10), b0.c(2));

  const b10 = makeIrBuilder();
  b10.write('b', b10.bin('add', b10.read('b'), b10.c(1)));
  b10.redirect(b10.c(0), b10.c(2));

  const session = compileDirectJit.createSession(makeBinding());
  session.add([b0.finish(0, 2), b10.finish(10, 12)]);
  const { frame } = makeFrame(session);
  assert.equal(session.run(frame, 200), 'deadline');
  const report = session[FUSION_PROBE]();
  assert.equal(report.installed, 0);
  assert.equal(report.active, 0);
  session.dispose();
});

test('fusion detaches cleanly on installTrace (internalEntries), add, remove, updateDelays, clear and dispose', () => {
  const session = compileDirectJit.createSession(makeBinding({ shardSize: 2 }));
  // Shard 1: pc=0, pc=2; Shard 2: pc=10, pc=12.
  const makeSimple = (pc, stateName, targetPc) => {
    const b = makeIrBuilder();
    b.write(stateName, b.bin('add', b.read(stateName), b.c(1)));
    b.redirect(b.c(targetPc), b.c(2));
    return b.finish(pc, pc + 2);
  };
  session.add([
    makeSimple(0, 'a', 10),
    makeSimple(2, 'c', 0),
    makeSimple(10, 'b', 0),
    makeSimple(12, 'c', 10),
  ]);
  assert.equal(session.shardCount, 2);
  const { frame } = makeFrame(session);
  assert.equal(session.run(frame, 200), 'deadline');
  assert.equal(session[FUSION_PROBE]().active, 2);

  // Installing an internal trace on pc=10 must detach both 0->10 and 10->0, and preserve ShardTraceGroup.
  let traceHits = 0;
  const lease = session.installTrace(
    10,
    () => {
      traceHits++;
      return undefined;
    },
    true,
  );
  assert(lease !== undefined, 'internal trace must still attach cleanly after fusion');
  assert.equal(session[FUSION_PROBE]().active, 0);

  // Running through pc=0 -> pc=10 must invoke the trace attempt on pc=10!
  const { frame: f2 } = makeFrame(session);
  assert.equal(session.run(f2, 20), 'deadline');
  assert(traceHits >= 5, `expected trace hits on pc=10, got ${traceHits}`);

  lease.dispose();
  // After trace disposal, probes can re-arm and fuse again.
  assert.equal(session.run(f2, 200), 'deadline');
  assert(session[FUSION_PROBE]().active >= 1);

  // Updating target pc=10 detaches dependent fused routes.
  session.add([makeSimple(10, 'b', 0)]);
  assert.equal(session[FUSION_PROBE]().active, 0);

  // Removing pc=10 detaches as well.
  assert.equal(session.run(f2, 400), 'deadline');
  assert(session[FUSION_PROBE]().active >= 1);
  session.remove([10]);
  assert.equal(session[FUSION_PROBE]().active, 0);

  session.clear();
  assert.equal(session[FUSION_PROBE]().active, 0);
  session.dispose();
});

test('code size budget rejects oversized cross-shard pair fusion', () => {
  const makeHeavy = (pc, targetPc) => {
    const b = makeIrBuilder();
    let acc = b.read('a');
    for (let i = 0; i < 350; i++) {
      acc = b.bin('add', acc, b.c(1));
    }
    b.write('a', acc);
    b.redirect(b.c(targetPc), b.c(2));
    return b.finish(pc, pc + 2);
  };
  const session = compileDirectJit.createSession(makeBinding());
  session.add([makeHeavy(0, 10), makeHeavy(10, 0)]);
  const { frame } = makeFrame(session);
  assert.equal(session.run(frame, 200), 'deadline');
  assert.equal(session[FUSION_PROBE]().installed, 0);
  session.dispose();
});

test('entry-only installTrace(pcB, ..., false) detaches fusion and re-arms both pcA and pcB on dispose', () => {
  const session = compileDirectJit.createSession(makeBinding({ shardSize: 1 }));
  const makeSimple = (pc, stateName, targetPc) => {
    const b = makeIrBuilder();
    b.write(stateName, b.bin('add', b.read(stateName), b.c(1)));
    b.redirect(b.c(targetPc), b.c(2));
    return b.finish(pc, pc + 2);
  };
  session.add([makeSimple(0, 'a', 10), makeSimple(10, 'b', 0)]);
  assert.equal(session.shardCount, 2);

  const { frame } = makeFrame(session);
  assert.equal(session.run(frame, 200), 'deadline');
  assert.equal(session[FUSION_PROBE]().active, 2);

  let traceHits = 0;
  const lease = session.installTrace(
    10,
    () => {
      traceHits++;
      return undefined;
    },
    false,
  );
  assert(lease !== undefined, 'entry-only trace must attach on pc=10');
  assert.equal(session[FUSION_PROBE]().active, 0);

  assert.equal(session.run(frame, 240), 'deadline');
  assert(traceHits >= 5, `expected trace hits on pc=10, got ${traceHits}`);

  lease.dispose();
  assert.equal(session.run(frame, 440), 'deadline');
  assert.equal(session[FUSION_PROBE]().active, 2);
  const routes = session[FUSION_PROBE]()
    .routes.map((r) => r.memberPcs.join('->'))
    .sort();
  assert.deepEqual(routes, ['0->10', '10->0']);

  session.dispose();
});
