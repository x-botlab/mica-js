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
  assert(report.installed >= 1, `expected >= 1 fused route installed, got ${report.installed}`);
  assert.equal(report.active, 1);
  assert.equal(report.routes[0]?.closed, true);
  assert.deepEqual(
    [...report.routes[0].memberPcs].sort((x, y) => x - y),
    [0, 10],
  );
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
  assert.equal(session[FUSION_PROBE]().active, 1);
  assert.equal(session[FUSION_PROBE]().routes[0]?.closed, true);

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
  assert.equal(session[FUSION_PROBE]().active, 1);
  assert.equal(session[FUSION_PROBE]().routes[0]?.closed, true);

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
  assert.equal(session[FUSION_PROBE]().active, 1);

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
  assert.equal(session[FUSION_PROBE]().active, 1);
  const route = session[FUSION_PROBE]().routes[0];
  assert.equal(route?.closed, true);
  assert.deepEqual(
    [...route.memberPcs].sort((x, y) => x - y),
    [0, 10],
  );

  session.dispose();
});

function makeGuardedFixture(options = {}) {
  const names = ['pc', 'a', 'b', 'c', 'd', 'slow', 'quiet', 'cycle', 'ready', 'blocked'];
  const binding = {
    states: new Map(names.map((name, index) => [name, index])),
    memories: new Map([['ram', 0]]),
    pc: { name: 'pc', index: 0 },
    host: true,
    split: true,
    shardSize: 1,
    ...(options.functions ? { functions: options.functions } : {}),
    ...(options.entryBlockedStates ? { entryBlockedStates: options.entryBlockedStates } : {}),
  };

  // Build pure guard fn where `cycle` (or `c` if mutating) is read > 1 time plus boolean logic.
  const makeGuardFn = (name, cycleName = 'cycle') => {
    const ops = [
      { kind: 'read', resource: 'state', name: 'quiet', result: 0, type: { kind: 'bool' } },
      { kind: 'read', resource: 'state', name: cycleName, result: 1, type: { kind: 'number' } },
      {
        kind: 'constant',
        constant: { kind: 'number', value: 1 },
        result: 2,
        type: { kind: 'number' },
      },
      {
        kind: 'constant',
        constant: { kind: 'number', value: 100 },
        result: 3,
        type: { kind: 'number' },
      },
      {
        kind: 'binary',
        operator: 'greaterThanOrEqual',
        left: 1,
        right: 2,
        result: 4,
        type: { kind: 'bool' },
      },
      {
        kind: 'and',
        left: 0,
        right: {
          type: { kind: 'bool' },
          body: {
            operations: [
              {
                kind: 'binary',
                operator: 'lessThan',
                left: 1,
                right: 3,
                result: 5,
                type: { kind: 'bool' },
              },
              { kind: 'yield', value: 5 },
            ],
          },
        },
        result: 6,
        type: { kind: 'bool' },
      },
      {
        kind: 'and',
        left: 6,
        right: { type: { kind: 'bool' }, body: { operations: [{ kind: 'yield', value: 4 }] } },
        result: 7,
        type: { kind: 'bool' },
      },
      { kind: 'returnValue', value: 7 },
    ];
    return {
      kind: 'function',
      name,
      pure: true,
      params: [],
      returns: { kind: 'bool' },
      body: { operations: ops },
    };
  };

  const makeGuardedStep = (
    pc,
    nextPc,
    targetPc,
    guardName,
    writeName,
    delta,
    delay,
    writeBlocked = false,
  ) => {
    let s = 0;
    const ops = [];
    const val = (op, type = 'number', out = ops) => {
      const r = s++;
      out.push({ ...op, result: r, type: { kind: type } });
      return r;
    };
    const c = (v, out = ops) =>
      val(
        {
          kind: 'constant',
          constant: { kind: typeof v === 'boolean' ? 'bool' : 'number', value: v },
        },
        typeof v === 'boolean' ? 'bool' : 'number',
        out,
      );
    const guardCall = val({ kind: 'callValue', pure: true, name: guardName, args: [] }, 'bool');
    const yesOps = [];
    const cur = val({ kind: 'read', resource: 'state', name: writeName }, 'number', yesOps);
    const nextVal = val(
      { kind: 'binary', operator: 'add', left: cur, right: c(delta, yesOps) },
      'number',
      yesOps,
    );
    yesOps.push({ kind: 'write', name: writeName, value: nextVal });
    if (writeBlocked) {
      const bCur = val({ kind: 'read', resource: 'state', name: 'blocked' }, 'number', yesOps);
      yesOps.push({
        kind: 'write',
        name: 'blocked',
        value: val(
          { kind: 'binary', operator: 'add', left: bCur, right: c(1, yesOps) },
          'number',
          yesOps,
        ),
      });
    }
    const rdy = val({ kind: 'read', resource: 'state', name: 'ready' }, 'number', yesOps);
    const cyc = val({ kind: 'read', resource: 'state', name: 'cycle' }, 'number', yesOps);
    yesOps.push({
      kind: 'write',
      name: 'ready',
      value: val({ kind: 'binary', operator: 'add', left: rdy, right: cyc }, 'number', yesOps),
    });
    yesOps.push({ kind: 'redirect', target: c(targetPc, yesOps), delay: c(delay, yesOps) });
    ops.push({ kind: 'if', condition: guardCall, yes: { operations: yesOps } });

    const slowCur = val({ kind: 'read', resource: 'state', name: 'slow' });
    ops.push({
      kind: 'write',
      name: 'slow',
      value: val({ kind: 'binary', operator: 'add', left: slowCur, right: c(1) }),
    });
    ops.push({ kind: 'write', name: 'pc', value: c(targetPc) });
    ops.push({ kind: 'elapse', duration: c(delay) });
    return { pc, nextPc, body: { operations: ops } };
  };

  return { binding, makeGuardFn, makeGuardedStep };
}

test('P5.1b Tier A: 4-PC closed ring forms, handles +-1 ps boundaries, ring-invariant guard CSE, and miss fallback', () => {
  const base = makeGuardedFixture();
  const binding = makeGuardedFixture({
    functions: new Map([
      ['canFastA', base.makeGuardFn('canFastA')],
      ['canFastB', base.makeGuardFn('canFastB')],
    ]),
  }).binding;
  const { makeGuardedStep } = base;
  const session = compileDirectJit.createSession(binding);
  session.add([
    makeGuardedStep(0, 2, 10, 'canFastA', 'a', 1, 2),
    makeGuardedStep(10, 12, 20, 'canFastB', 'b', 2, 3),
    makeGuardedStep(20, 22, 30, 'canFastA', 'c', 3, 5),
    makeGuardedStep(30, 32, 0, 'canFastB', 'd', 4, 7),
  ]);
  const makeF = (quiet = true, cycle = 4) =>
    makeFrame(session, [0, 0, 0, 0, 0, 0, quiet, cycle, 0, 0]).frame;

  // Warmup triggers all 4 probes -> upgrades to 1 closed 4-PC ring (>= 24 full rounds * 17 ps = 408 ps).
  const warm = makeF(true, 4);
  assert.equal(session.run(warm, 450), 'deadline');
  const report = session[FUSION_PROBE]();
  assert.equal(report.active, 1, `expected 1 active closed ring, got ${JSON.stringify(report)}`);
  assert.equal(report.routes[0]?.closed, true);
  assert.deepEqual(
    [...report.routes[0].memberPcs].sort((x, y) => x - y),
    [0, 10, 20, 30],
  );

  const refRun = (deadline, quiet = true, cycle = 4) => {
    const s = [0, 0, 0, 0, 0, 0, quiet, cycle, 0, 0];
    let t = 0;
    let resume = false;
    const steps = [
      { idx: 1, delta: 1, next: 10, delay: 2 },
      { idx: 2, delta: 2, next: 20, delay: 3 },
      { idx: 3, delta: 3, next: 30, delay: 5 },
      { idx: 4, delta: 4, next: 0, delay: 7 },
    ];
    let step = 0;
    while (t < deadline) {
      const st = steps[step];
      if (quiet && cycle >= 1 && cycle < 100) {
        s[st.idx] += st.delta;
        s[8] += cycle;
      } else {
        s[5] += 1;
      }
      s[0] = st.next;
      const due = t + st.delay;
      if (due >= deadline) {
        t = deadline;
        resume = true;
        break;
      }
      t = due;
      step = (step + 1) & 3;
    }
    return { states: s, time: t, resume };
  };

  for (let d = 1; d <= 75; d++) {
    const f = makeF(true, 4);
    for (let x = 1; x <= d; x++) {
      assert.equal(session.run(f, x), 'deadline');
      assert.equal(session.run(f, x), 'deadline');
    }
    const exp = refRun(d, true, 4);
    assert.deepEqual(f.states, exp.states, `states mismatch at ${d}`);
    assert.equal(f.time, exp.time);
    assert.equal(f.resume !== 0, exp.resume);
  }

  // Step-0 guard miss delegates cleanly to slow path without losing increments or double-counting.
  const slowF = makeF(false, 4);
  assert.equal(session.run(slowF, 50), 'deadline');
  const slowExp = refRun(50, false, 4);
  assert.deepEqual(slowF.states, slowExp.states);
  assert.equal(slowF.time, slowExp.time);

  // Guard type mismatch falls back safely without corrupting state.
  const nanF = makeF(true, 200);
  assert.equal(session.run(nanF, 35), 'deadline');
  const nanExp = refRun(35, true, 200);
  assert.deepEqual(nanF.states, nanExp.states);
  session.dispose();
});

test('P5.1b: dynamic guard mutation invalidates CSE and detects mid-chain guard miss', () => {
  const base = makeGuardedFixture();
  const { makeGuardedStep } = base;
  // Guard reads `c` (`c >= 1 && c < 100`); step 0 writes `c += 1` so `c === 99` passes step 0 and fails step 10!
  const session = compileDirectJit.createSession(
    makeGuardedFixture({
      functions: new Map([['dynGuard', base.makeGuardFn('dynGuard', 'c')]]),
    }).binding,
  );
  session.add([
    makeGuardedStep(0, 2, 10, 'dynGuard', 'c', 1, 2),
    makeGuardedStep(10, 12, 0, 'dynGuard', 'b', 5, 3),
  ]);
  const f = makeFrame(session, [0, 0, 0, 1, 0, 0, true, 1, 0, 0]).frame;
  assert.equal(session.run(f, 200), 'deadline');
  assert.equal(session[FUSION_PROBE]().active, 1);

  // Run starting with c = 99: step 0 passes (99 < 100) and writes c = 100; step 10 must MISS fast path and hit slow!
  const midMiss = makeFrame(session, [0, 0, 0, 99, 0, 0, true, 1, 0, 0]).frame;
  assert.equal(session.run(midMiss, 5), 'deadline');
  assert.equal(midMiss.states[3], 100, 'step 0 fast write to c must be preserved');
  assert.equal(midMiss.states[2], 0, 'step 10 fast write to b must not run when c becomes 100');
  assert.equal(midMiss.states[5], 1, 'step 10 must fall back to slow path on guard miss');
  assert.equal(midMiss.states[0], 0);
  assert.equal(midMiss.time, 5);
  session.dispose();
});

test('P5.1b: entryBlockedStates write in fast path disables GuardedFastPath extraction', () => {
  const base = makeGuardedFixture();
  const { binding, makeGuardedStep } = makeGuardedFixture({
    entryBlockedStates: new Set(['blocked']),
    functions: new Map([['canFast', base.makeGuardFn('canFast')]]),
  });
  const session = compileDirectJit.createSession(binding);
  // Both guards still call external helper so guardedFastPath extraction must be skipped due to blocked write.
  session.add([
    makeGuardedStep(0, 2, 10, 'canFast', 'a', 1, 2, true),
    makeGuardedStep(10, 12, 0, 'canFast', 'b', 2, 3, false),
  ]);
  const { frame, publications } = makeFrame(session, [0, 0, 0, 0, 0, 0, true, 4, 0, 0]);
  frame.blockedStates[0] = 1 << 9; // block state 'blocked' (slot 9) at runtime
  assert.equal(session.run(frame, 100), 'fallback');
  assert.equal(publications.length, 0);
  assert.equal(session[FUSION_PROBE]().installed, 0);
  session.dispose();
});

test('P5.1b: coalesced BS runtime observer delegates cleanly on ring members', () => {
  const base = makeGuardedFixture();
  const { binding, makeGuardedStep } = makeGuardedFixture({
    functions: new Map([['canFast', base.makeGuardFn('canFast')]]),
  });
  const session = compileDirectJit.createSession(binding);
  session.add([
    makeGuardedStep(0, 2, 10, 'canFast', 'a', 1, 2),
    makeGuardedStep(10, 12, 0, 'canFast', 'b', 2, 3),
  ]);
  const { frame } = makeFrame(session, [0, 0, 0, 0, 0, 0, true, 4, 0, 0]);
  assert.equal(session.run(frame, 200), 'deadline');
  assert.equal(session[FUSION_PROBE]().active, 1);

  // Set BS observer bit for slot 2 ('b', written ONLY by pc=10).
  const {
    frame: obs,
    publications,
    finishes,
  } = makeFrame(session, [0, 0, 0, 0, 0, 0, true, 4, 0, 0]);
  obs.blockedStates[0] = 1 << 2;
  assert.equal(session.run(obs, 12), 'deadline');
  assert(publications.length >= 2, `expected runtime BS publications, got ${publications.length}`);
  // First publish occurs during pc=10 (before F.time = due = 5, finishCheckpoint sees time = 5).
  assert.equal(publications[0].time, 2);
  assert.equal(finishes[0].time, 5);
  assert.equal(publications[0].states[1], 1);
  assert.equal(publications[0].states[2], 2);
  session.dispose();
});

test('P5.1b: exception commit safety preserves prior ring steps and F.time on H.checkPc throw', () => {
  const names = ['pc', 'a', 'b', 'target'];
  const binding = {
    states: new Map(names.map((n, i) => [n, i])),
    memories: new Map([['ram', 0]]),
    pc: { name: 'pc', index: 0 },
    host: true,
    split: true,
    shardSize: 1,
  };
  const b0 = makeIrBuilder();
  b0.write('a', b0.bin('add', b0.read('a'), b0.c(1)));
  b0.redirect(b0.c(10), b0.c(2));
  const b10 = makeIrBuilder();
  b10.write('b', b10.bin('add', b10.read('b'), b10.c(3)));
  b10.redirect(b10.read('target'), b10.c(5));

  const session = compileDirectJit.createSession(binding);
  session.add([b0.finish(0, 2), b10.finish(10, 12)]);
  const makeF = (target = 0) => ({
    states: [0, 0, 0, target],
    memories: [new Uint8Array(4)],
    memoryViews: [new DataView(new ArrayBuffer(4))],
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
  });

  const warm = makeF(0);
  assert.equal(session.run(warm, 200), 'deadline');
  assert.equal(session[FUSION_PROBE]().active, 1);

  const errF = makeF(Number.NaN);
  assert.throws(() => session.run(errF, 20), /Redirect target must be a finite number/);
  assert.equal(errF.states[1], 1, 'pc=0 increment to a must be committed');
  assert.equal(errF.states[2], 3, 'pc=10 pre-redirect increment to b must be committed');
  assert.equal(
    errF.states[0],
    12,
    'S[pcIdx] keeps b10.nextPc written before redirect target threw',
  );
  assert.equal(errF.time, 2, 'F.time must reflect pc=0 elapse');
  session.dispose();
});

test('P5.1b: artifact cache emissionClone preserves guardedFastPath across sessions', () => {
  const base = makeGuardedFixture();
  const guardFn = base.makeGuardFn('canFast');
  const { binding, makeGuardedStep } = makeGuardedFixture({
    functions: new Map([['canFast', guardFn]]),
  });
  const artifact = compileDirectJit.createArtifactCache();
  const insts = [
    makeGuardedStep(0, 2, 10, 'canFast', 'a', 1, 2),
    makeGuardedStep(10, 12, 0, 'canFast', 'b', 2, 3),
  ];

  const s1 = compileDirectJit.createSession(binding, compileDirectJit.createCache(), artifact);
  s1.add(insts);
  const f1 = makeFrame(s1, [0, 0, 0, 0, 0, 0, true, 4, 0, 0]).frame;
  assert.equal(s1.run(f1, 200), 'deadline');
  assert.equal(s1[FUSION_PROBE]().active, 1);
  s1.dispose();

  const s2 = compileDirectJit.createSession(binding, compileDirectJit.createCache(), artifact);
  s2.add(insts);
  const f2 = makeFrame(s2, [0, 0, 0, 0, 0, 0, true, 4, 0, 0]).frame;
  assert.equal(s2.run(f2, 200), 'deadline');
  const r2 = s2[FUSION_PROBE]();
  assert.equal(r2.active, 1);
  assert.equal(r2.routes[0]?.closed, true);
  assert.deepEqual(f2.states, f1.states);
  assert.equal(f2.time, f1.time);
  s2.dispose();
});

test('P5.1c: guard implication subsumption and assumedStates specialization with sound fallback', () => {
  const names = ['pc', 'a', 'b', 'slow', 'solo', 'mode', 'stepPs', 'ready'];
  const buildBoolFn = (fnName, condOpBuilder) => {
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
    const r = (name) => val({ kind: 'read', resource: 'state', name }, 'number');
    const out = condOpBuilder({ val, c, r });
    ops.push({ kind: 'returnValue', value: out });
    return {
      kind: 'function',
      name: fnName,
      pure: true,
      params: [],
      returns: { kind: 'bool' },
      body: { operations: ops },
    };
  };

  // guardStrong: mode === 7 && stepPs === 4000
  const guardStrong = buildBoolFn('guardStrong', ({ val, c, r }) => {
    const m = r('mode');
    const s = r('stepPs');
    const eq7 = val({ kind: 'binary', operator: 'equal', left: m, right: c(7) });
    const eqStep = val({ kind: 'binary', operator: 'equal', left: s, right: c(4000) });
    return val({
      kind: 'and',
      left: eq7,
      right: { type: { kind: 'bool' }, body: { operations: [{ kind: 'yield', value: eqStep }] } },
    });
  });

  // guardWeak: (mode === 2 || mode === 7) && stepPs === 4000
  const guardWeak = buildBoolFn('guardWeak', ({ val, c, r }) => {
    const m = r('mode');
    const s = r('stepPs');
    const eq2 = val({ kind: 'binary', operator: 'equal', left: m, right: c(2) });
    const eq7 = val({ kind: 'binary', operator: 'equal', left: m, right: c(7) });
    const orMode = val({
      kind: 'or',
      left: eq2,
      right: { type: { kind: 'bool' }, body: { operations: [{ kind: 'yield', value: eq7 }] } },
    });
    const eqStep = val({ kind: 'binary', operator: 'equal', left: s, right: c(4000) });
    return val({
      kind: 'and',
      left: orMode,
      right: { type: { kind: 'bool' }, body: { operations: [{ kind: 'yield', value: eqStep }] } },
    });
  });

  const makeSpecInst = (
    pc,
    nextPc,
    targetPc,
    guardName,
    withSoloBranch,
    writeName,
    delta,
    delay,
  ) => {
    let id = 0;
    const ops = [];
    const val = (op, type = 'number', out = ops) => {
      const r = id++;
      out.push({ ...op, result: r, type: { kind: type } });
      return r;
    };
    const c = (v, out = ops) =>
      val(
        {
          kind: 'constant',
          constant: { kind: typeof v === 'boolean' ? 'bool' : 'number', value: v },
        },
        typeof v === 'boolean' ? 'bool' : 'number',
        out,
      );
    const cond = val({ kind: 'callValue', pure: true, name: guardName, args: [] }, 'bool');
    const yesOps = [];
    if (withSoloBranch) {
      const m = val({ kind: 'read', resource: 'state', name: 'mode' }, 'number', yesOps);
      const isSolo = val(
        { kind: 'binary', operator: 'equal', left: m, right: c(2, yesOps) },
        'bool',
        yesOps,
      );
      const soloCur = val({ kind: 'read', resource: 'state', name: 'solo' }, 'number', yesOps);
      const soloNext = val(
        { kind: 'binary', operator: 'add', left: soloCur, right: c(1, yesOps) },
        'number',
        yesOps,
      );
      const wCur = val({ kind: 'read', resource: 'state', name: writeName }, 'number', yesOps);
      const wNext = val(
        { kind: 'binary', operator: 'add', left: wCur, right: c(delta, yesOps) },
        'number',
        yesOps,
      );
      yesOps.push({
        kind: 'if',
        condition: isSolo,
        yes: { operations: [{ kind: 'write', name: 'solo', value: soloNext }] },
        no: { operations: [{ kind: 'write', name: writeName, value: wNext }] },
      });
    } else {
      const wCur = val({ kind: 'read', resource: 'state', name: writeName }, 'number', yesOps);
      const wNext = val(
        { kind: 'binary', operator: 'add', left: wCur, right: c(delta, yesOps) },
        'number',
        yesOps,
      );
      yesOps.push({ kind: 'write', name: writeName, value: wNext });
    }
    const rdy = val({ kind: 'read', resource: 'state', name: 'ready' }, 'number', yesOps);
    const stp = val({ kind: 'read', resource: 'state', name: 'stepPs' }, 'number', yesOps);
    const mult = val(
      { kind: 'binary', operator: 'multiply', left: c(1, yesOps), right: stp },
      'number',
      yesOps,
    );
    const rdyNext = val(
      { kind: 'binary', operator: 'add', left: rdy, right: mult },
      'number',
      yesOps,
    );
    yesOps.push({ kind: 'write', name: 'ready', value: rdyNext });
    yesOps.push({ kind: 'redirect', target: c(targetPc, yesOps), delay: c(delay, yesOps) });
    ops.push({ kind: 'if', condition: cond, yes: { operations: yesOps } });

    const slowCur = val({ kind: 'read', resource: 'state', name: 'slow' });
    ops.push({
      kind: 'write',
      name: 'slow',
      value: val({ kind: 'binary', operator: 'add', left: slowCur, right: c(1) }),
    });
    ops.push({ kind: 'write', name: 'pc', value: c(targetPc) });
    ops.push({ kind: 'elapse', duration: c(delay) });
    return { pc, nextPc, body: { operations: ops } };
  };

  const session = compileDirectJit.createSession({
    states: new Map(names.map((n, i) => [n, i])),
    memories: new Map(),
    pc: { name: 'pc', index: 0 },
    functions: new Map([
      ['guardStrong', guardStrong],
      ['guardWeak', guardWeak],
    ]),
    host: true,
    split: true,
    shardSize: 1,
  });
  session.add([
    makeSpecInst(0, 2, 10, 'guardStrong', false, 'a', 1, 2),
    makeSpecInst(10, 12, 0, 'guardWeak', true, 'b', 2, 3),
  ]);

  const refRun = (deadline, startPc, mode, stepPs = 4000) => {
    const s = [startPc, 0, 0, 0, 0, mode, stepPs, 0];
    let time = 0;
    let resume = false;
    while (time < deadline) {
      const pc = s[0];
      const ok =
        pc === 0 ? mode === 7 && stepPs === 4000 : (mode === 2 || mode === 7) && stepPs === 4000;
      if (ok) {
        if (pc === 0) s[1] += 1;
        else if (mode === 2) s[4] += 1;
        else s[2] += 2;
        s[7] += stepPs;
      } else {
        s[3] += 1;
      }
      const next = pc === 0 ? 10 : 0;
      const delay = pc === 0 ? 2 : 3;
      s[0] = next;
      const due = time + delay;
      if (due >= deadline) {
        time = deadline;
        resume = true;
        break;
      }
      time = due;
    }
    return { states: s, time, resume };
  };

  // Warmup builds closed 2-PC ring where guardStrong subsumes guardWeak.
  const warm = makeFrame(session, [0, 0, 0, 0, 0, 7, 4000, 0], []).frame;
  assert.equal(session.run(warm, 300), 'deadline');
  const rep = session[FUSION_PROBE]();
  assert.equal(rep.active, 1);
  assert.equal(rep.routes[0]?.closed, true);

  // Verify +-1 ps parity in specialized mode (mode === 7).
  for (let d = 1; d <= 30; d++) {
    const f = makeFrame(session, [0, 0, 0, 0, 0, 7, 4000, 0], []).frame;
    assert.equal(session.run(f, d), 'deadline');
    const exp = refRun(d, 0, 7);
    assert.deepEqual(f.states, exp.states, `mode 7 mismatch at ${d}`);
    assert.equal(f.time, exp.time);
    assert.equal(f.resume !== 0, exp.resume);
  }

  // Verify sound fallback when mode === 2 (guardStrong false, guardWeak true!), entering directly at PC 10.
  const fSolo = makeFrame(session, [10, 0, 0, 0, 0, 2, 4000, 0], []).frame;
  assert.equal(session.run(fSolo, 25), 'deadline');
  const expSolo = refRun(25, 10, 2);
  assert.deepEqual(
    fSolo.states,
    expSolo.states,
    'mode 2 fallback entering at pc=10 must run solo branch safely',
  );
  assert.equal(fSolo.time, expSolo.time);
  assert.equal(fSolo.states[4] > 0, true);
  assert.equal(fSolo.states[2], 0);
  session.dispose();
});

test('P5.1c: trace-aware GuardedFastPath closed ring avoids double-invoke and cleans up on dispose', () => {
  const base = makeGuardedFixture();
  const { makeGuardedStep } = base;
  const { binding } = makeGuardedFixture({
    functions: new Map([['canFast', base.makeGuardFn('canFast')]]),
  });
  const session = compileDirectJit.createSession(binding);
  session.add([
    makeGuardedStep(0, 2, 10, 'canFast', 'a', 1, 2),
    makeGuardedStep(10, 12, 0, 'canFast', 'b', 2, 3),
  ]);

  let attemptCalls = 0;
  let attemptHits = 0;
  const lease = session.installTrace(
    0,
    (frame, deadline) => {
      attemptCalls++;
      // Hit on every 3rd call when a is even and time + 2 < deadline
      if (attemptCalls % 3 === 0 && frame.time + 2 < deadline && frame.states[1] % 2 === 0) {
        attemptHits++;
        frame.states[1] += 10;
        frame.stateDirty[0] |= 1 << 1;
        frame.states[0] = 10;
        frame.stateDirty[0] |= 1 << 0;
        frame.time += 2;
        return 10;
      }
      return undefined;
    },
    true,
  );
  assert(lease);

  const warm = makeFrame(session, [0, 0, 0, 0, 0, 0, true, 4, 0, 0]).frame;
  assert.equal(session.run(warm, 400), 'deadline');
  const report = session[FUSION_PROBE]();
  assert.equal(report.active, 1, 'traced GuardedFastPath ring must fuse');
  assert.equal(report.routes[0]?.closed, true);
  assert.deepEqual(
    [...report.routes[0].memberPcs].sort((x, y) => x - y),
    [0, 10],
  );

  // Rejected installTrace on already-traced PC=0 must leave active closed ring untouched!
  const beforeDetaches = report.detaches;
  assert.equal(
    session.installTrace(0, () => undefined, false),
    undefined,
  );
  assert.equal(session[FUSION_PROBE]().active, 1);
  assert.equal(session[FUSION_PROBE]().detaches, beforeDetaches);

  const refRun = (deadline, quiet) => {
    const s = [0, 0, 0, 0, 0, 0, quiet, 4, 0, 0];
    let t = 0;
    let resume = false;
    let calls = 0;
    let hits = 0;
    while (t < deadline) {
      const pc = s[0];
      if (pc === 0) {
        calls++;
        if (calls % 3 === 0 && t + 2 < deadline && s[1] % 2 === 0) {
          hits++;
          s[1] += 10;
          s[0] = 10;
          t += 2;
          continue;
        }
      }
      if (quiet) {
        if (pc === 0) s[1] += 1;
        else s[2] += 2;
        s[8] += 4;
      } else {
        s[5] += 1;
      }
      const next = pc === 0 ? 10 : 0;
      const delay = pc === 0 ? 2 : 3;
      s[0] = next;
      const due = t + delay;
      if (due >= deadline) {
        t = deadline;
        resume = true;
        break;
      }
      t = due;
    }
    return { states: s, time: t, resume, calls, hits };
  };

  for (const d of [1, 2, 3, 5, 19, 40, 41, 42]) {
    attemptCalls = 0;
    attemptHits = 0;
    const f = makeFrame(session, [0, 0, 0, 0, 0, 0, true, 4, 0, 0]).frame;
    assert.equal(session.run(f, d), 'deadline');
    const exp = refRun(d, true);
    assert.deepEqual(f.states, exp.states, `traced ring fast state mismatch at ${d}`);
    assert.equal(f.time, exp.time);
    assert.equal(f.resume !== 0, exp.resume);
    assert.equal(attemptCalls, exp.calls, `attempt call count mismatch at ${d}`);
    assert.equal(attemptHits, exp.hits);
  }

  // Slow path: attempt declines and guard ALSO misses -> attempt must NOT be double-invoked!
  attemptCalls = 0;
  attemptHits = 0;
  const slowF = makeFrame(session, [0, 0, 0, 0, 0, 0, false, 4, 0, 0]).frame;
  assert.equal(session.run(slowF, 50), 'deadline');
  const slowExp = refRun(50, false);
  assert.deepEqual(slowF.states, slowExp.states);
  assert.equal(slowF.time, slowExp.time);
  assert.equal(attemptCalls, slowExp.calls, 'must never double-invoke trace attempt on guard miss');

  // Disposing trace detaches and lets ring re-fuse without calling old attempt.
  lease.dispose();
  const callsAfterDispose = attemptCalls;
  const fAfter = makeFrame(session, [0, 0, 0, 0, 0, 0, true, 4, 0, 0]).frame;
  assert.equal(session.run(fAfter, 250), 'deadline');
  assert.equal(attemptCalls, callsAfterDispose);
  assert.equal(session[FUSION_PROBE]().active, 1);
  session.dispose();
});

test('P5.1c: dead call pruning and tryEmitGuardedCall void if/else fast-write inlining preserve barriers and aliasing', () => {
  const names = ['pc', 'x', 'ready', 'mode', 'coldCalls'];
  const buildFn = (fnName, build) => {
    let id = 0;
    const ops = [];
    const val = (op, type = 'number', out = ops) => {
      const r = id++;
      out.push({ ...op, result: r, type: { kind: type } });
      return r;
    };
    const c = (v, out = ops) =>
      val(
        {
          kind: 'constant',
          constant: { kind: typeof v === 'boolean' ? 'bool' : 'number', value: v },
        },
        typeof v === 'boolean' ? 'bool' : 'number',
        out,
      );
    const read = (name, out = ops) => val({ kind: 'read', resource: 'state', name }, 'number', out);
    build({ val, c, read, ops });
    return {
      kind: 'function',
      name: fnName,
      pure: false,
      params: [],
      body: { operations: ops },
    };
  };

  const coldHelper = buildFn('coldHelper', ({ val, c, read, ops }) => {
    const curC = read('coldCalls');
    const nextC = val({ kind: 'binary', operator: 'add', left: curC, right: c(1) });
    ops.push({ kind: 'write', name: 'coldCalls', value: nextC });
    const curX = read('x');
    const nextX = val({ kind: 'binary', operator: 'add', left: curX, right: c(100) });
    ops.push({ kind: 'write', name: 'x', value: nextX });
    ops.push({ kind: 'return' });
  });

  // selectNext reads `x` into preamble (`oldX`), then in fast branch writes `x = oldX + 1` and `ready = oldX * 10`
  // (exercises read-before-write aliasing protection!) or calls coldHelper() when mode !== 1.
  const selectNext = buildFn('selectNext', ({ val, c, read, ops }) => {
    const oldX = read('x');
    const m = read('mode');
    const eq1 = val({ kind: 'binary', operator: 'equal', left: m, right: c(1) }, 'bool');
    const yesOps = [];
    const xPlus1 = val(
      { kind: 'binary', operator: 'add', left: oldX, right: c(1) },
      'number',
      yesOps,
    );
    yesOps.push({ kind: 'write', name: 'x', value: xPlus1 });
    const xTimes10 = val(
      { kind: 'binary', operator: 'multiply', left: oldX, right: c(10) },
      'number',
      yesOps,
    );
    yesOps.push({ kind: 'write', name: 'ready', value: xTimes10 });
    const noOps = [];
    const noC = read('coldCalls', noOps);
    const noNext = val(
      { kind: 'binary', operator: 'add', left: noC, right: c(0, noOps) },
      'number',
      noOps,
    );
    noOps.push({ kind: 'write', name: 'coldCalls', value: noNext });
    noOps.push({ kind: 'call', name: 'coldHelper', args: [] });
    ops.push({
      kind: 'if',
      condition: eq1,
      yes: { operations: yesOps },
      no: { operations: noOps },
    });
    ops.push({ kind: 'return' });
  });

  const b0 = makeIrBuilder();
  const cTrue = b0.c(true);
  b0.operations.push({
    kind: 'if',
    condition: cTrue,
    yes: { operations: [{ kind: 'call', name: 'selectNext', args: [] }] },
    no: { operations: [{ kind: 'call', name: 'coldHelper', args: [] }] },
  });
  b0.elapse(b0.c(2));

  const session = compileDirectJit.createSession({
    states: new Map(names.map((n, i) => [n, i])),
    memories: new Map(),
    pc: { name: 'pc', index: 0 },
    functions: new Map([
      ['coldHelper', coldHelper],
      ['selectNext', selectNext],
    ]),
    host: true,
    split: false,
  });
  session.add([b0.finish(0, 0)]);

  // Fast path: x: 5 -> 6, ready must read OLD x (5 * 10 = 50), coldCalls stays 0.
  const fFast = makeFrame(session, [0, 5, 0, 1, 0], []).frame;
  assert.equal(session.run(fFast, 2), 'deadline');
  assert.deepEqual(fFast.states, [0, 6, 50, 1, 0]);
  assert.equal(fFast.publishPending, false);

  // Runtime BS observer on `x` (slot 1) sets publishPending = true during inlined fast write.
  const fObs = makeFrame(session, [0, 5, 0, 1, 0], []).frame;
  fObs.blockedStates[0] = 1 << 1;
  fObs.publishCheckpoint = () => false;
  assert.equal(session.run(fObs, 4), 'invalidated');
  assert.equal(fObs.publishPending, true);
  assert.deepEqual(fObs.states, [0, 6, 50, 1, 0]);

  // Cold path (mode = 0) invokes coldHelper.
  const fCold = makeFrame(session, [0, 5, 0, 0, 0], []).frame;
  assert.equal(session.run(fCold, 2), 'deadline');
  assert.deepEqual(fCold.states, [0, 105, 0, 0, 1]);
  session.dispose();

  // Dead branch referencing a missing callee still fails compilation loudly (soundness check).
  const bad = makeIrBuilder();
  const cT = bad.c(true);
  bad.operations.push({
    kind: 'if',
    condition: cT,
    yes: { operations: [] },
    no: { operations: [{ kind: 'call', name: 'missingCallee', args: [] }] },
  });
  bad.elapse(bad.c(2));
  assert.throws(() =>
    compileDirectJit({
      binding: {
        states: new Map(names.map((n, i) => [n, i])),
        memories: new Map(),
        pc: { name: 'pc', index: 0 },
        functions: new Map(),
        host: true,
      },
      instructions: [bad.finish(0, 0)],
    }),
  );
});

test('P5.2: multi-core model-proved schedule specialization matches dynamic arbitration parity across frequency, mask, event, and tie-break changes', () => {
  // 3-core model (100 / 250 / 250 MHz -> 10000 / 4000 / 4000 ps):
  // Relative ready times (r0, r1, r2) with eventAtPs & runnableMask prove next core dispatch order without global time.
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
  const buildBool = (fnName, build) => {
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
    const andAll = (conds) => {
      let cur = conds[0];
      for (let i = 1; i < conds.length; i++) {
        cur = val({
          kind: 'and',
          left: cur,
          right: {
            type: { kind: 'bool' },
            body: { operations: [{ kind: 'yield', value: conds[i] }] },
          },
        });
      }
      return cur;
    };
    const out = build({ val, c, read, andAll });
    ops.push({ kind: 'returnValue', value: out });
    return {
      kind: 'function',
      name: fnName,
      pure: true,
      params: [],
      returns: { kind: 'bool' },
      body: { operations: ops },
    };
  };

  // Ring sequence: 10000 / 5000 / 5000 ps (1:2:2 = 5 PCs) plus fallback on perturbation.
  const arbitrateRef = (s) => {
    // Dynamic reference scheduler picks earliest ready core enabled in mask; ties avoid lastCore cleanly.
    const r = [s[4], s[5], s[6]];
    const m = s[10];
    let best = -1;
    for (let c = 0; c < 3; c++) {
      if ((m & (1 << c)) === 0) continue;
      if (best === -1 || r[c] < r[best] || (r[c] === r[best] && best === s[11])) {
        best = c;
      }
    }
    return best === 0
      ? s[0] === 0
        ? 0
        : 0
      : best === 1
        ? s[5] % 10000 === 0
          ? 10
          : 12
        : s[6] % 10000 === 0
          ? 20
          : 22;
  };

  // Pure schedule guard specialized for nominal 10000/5000/5000 (5-PC closed cycle)
  const makeStaticGuard5 = () =>
    buildBool('canStatic5', ({ val, c, read, andAll }) =>
      andAll([
        val({ kind: 'binary', operator: 'equal', left: read('mask'), right: c(7) }),
        val({ kind: 'binary', operator: 'equal', left: read('cycle0'), right: c(10000) }),
        val({ kind: 'binary', operator: 'equal', left: read('cycle1'), right: c(5000) }),
        val({ kind: 'binary', operator: 'equal', left: read('cycle2'), right: c(5000) }),
        val({ kind: 'binary', operator: 'equal', left: read('eventAtPs'), right: c(0) }),
      ]),
    );

  const makePerStepGuard5 = (fnName, checkFn) =>
    buildBool(fnName, ({ val, c, read, andAll }) => {
      const baseOk = val({ kind: 'callValue', pure: true, name: 'canStatic5', args: [] });
      return andAll([baseOk, ...checkFn({ val, c, read })]);
    });

  const guardAfter0 = makePerStepGuard5('guardAfter0', ({ val, c, read }) => [
    val({ kind: 'binary', operator: 'lessThanOrEqual', left: read('r1'), right: read('r2') }),
    val({
      kind: 'binary',
      operator: 'lessThanOrEqual',
      left: read('r1'),
      right: val({ kind: 'binary', operator: 'add', left: read('r0'), right: read('cycle0') }),
    }),
    val({ kind: 'binary', operator: 'notEqual', left: read('lastCore'), right: c(1) }),
  ]);
  const guardAfter10 = makePerStepGuard5('guardAfter10', ({ val, c, read }) => [
    val({ kind: 'binary', operator: 'lessThanOrEqual', left: read('r2'), right: read('r0') }),
    val({
      kind: 'binary',
      operator: 'lessThanOrEqual',
      left: read('r2'),
      right: val({ kind: 'binary', operator: 'add', left: read('r1'), right: read('cycle1') }),
    }),
    val({ kind: 'binary', operator: 'notEqual', left: read('lastCore'), right: c(2) }),
  ]);
  const guardAfter20 = makePerStepGuard5('guardAfter20', ({ val, read }) => [
    val({
      kind: 'binary',
      operator: 'lessThanOrEqual',
      left: read('r1'),
      right: val({ kind: 'binary', operator: 'add', left: read('r2'), right: read('cycle2') }),
    }),
    val({ kind: 'binary', operator: 'lessThan', left: read('r1'), right: read('r0') }),
  ]);
  const guardAfter12 = makePerStepGuard5('guardAfter12', ({ val, read }) => [
    val({ kind: 'binary', operator: 'lessThan', left: read('r2'), right: read('r0') }),
    val({
      kind: 'binary',
      operator: 'lessThan',
      left: read('r2'),
      right: val({ kind: 'binary', operator: 'add', left: read('r1'), right: read('cycle1') }),
    }),
  ]);
  const guardAfter22 = makePerStepGuard5('guardAfter22', ({ val, c, read }) => [
    val({ kind: 'binary', operator: 'lessThanOrEqual', left: read('r0'), right: read('r1') }),
    val({
      kind: 'binary',
      operator: 'lessThanOrEqual',
      left: read('r0'),
      right: val({ kind: 'binary', operator: 'add', left: read('r2'), right: read('cycle2') }),
    }),
    val({ kind: 'binary', operator: 'notEqual', left: read('lastCore'), right: c(0) }),
  ]);

  const makeCoreStep = (pc, coreIdx, guardName, nextPc, nextTarget, countDelay) => {
    let id = 0;
    const ops = [];
    const val = (op, type = 'number', out = ops) => {
      const r = id++;
      out.push({ ...op, result: r, type: { kind: type } });
      return r;
    };
    const c = (v, out = ops) =>
      val(
        {
          kind: 'constant',
          constant: { kind: typeof v === 'boolean' ? 'bool' : 'number', value: v },
        },
        typeof v === 'boolean' ? 'bool' : 'number',
        out,
      );
    const read = (n, out = ops) => val({ kind: 'read', resource: 'state', name: n }, 'number', out);
    const cond = val({ kind: 'callValue', pure: true, name: guardName, args: [] }, 'bool');

    const countState = `c${coreIdx}`;
    const readyState = `r${coreIdx}`;
    const cycleState = `cycle${coreIdx}`;

    const emitCoreWork = (targetArr) => {
      const cc = read(countState, targetArr);
      targetArr.push({
        kind: 'write',
        name: countState,
        value: val(
          { kind: 'binary', operator: 'add', left: cc, right: c(1, targetArr) },
          'number',
          targetArr,
        ),
      });
      const rc = read(readyState, targetArr);
      const cy = read(cycleState, targetArr);
      targetArr.push({
        kind: 'write',
        name: readyState,
        value: val({ kind: 'binary', operator: 'add', left: rc, right: cy }, 'number', targetArr),
      });
      targetArr.push({ kind: 'write', name: 'lastCore', value: c(coreIdx, targetArr) });
    };

    const yesOps = [];
    emitCoreWork(yesOps);
    yesOps.push({ kind: 'redirect', target: c(nextTarget, yesOps), delay: c(countDelay, yesOps) });
    ops.push({ kind: 'if', condition: cond, yes: { operations: yesOps } });

    // Dynamic arbitration slow path: count work (if guard failed on entry, work wasn't done yet!)
    // Use `arbitrations += 1` so we observe dynamic fallback, then select dynamic nextPc cleanly.
    emitCoreWork(ops);
    const arb = read('arbitrations');
    ops.push({
      kind: 'write',
      name: 'arbitrations',
      value: val({ kind: 'binary', operator: 'add', left: arb, right: c(1) }),
    });
    // Pick dynamic next core in pure IR over (r0, r1, r2, mask, lastCore)
    const r0 = read('r0');
    const r1 = read('r1');
    const r2 = read('r2');
    const m = read('mask');
    const lc = read('lastCore');
    const c1En = val(
      {
        kind: 'binary',
        operator: 'notEqual',
        left: val({ kind: 'binary', operator: 'bitAnd', left: m, right: c(2) }),
        right: c(0),
      },
      'bool',
    );
    const c2En = val(
      {
        kind: 'binary',
        operator: 'notEqual',
        left: val({ kind: 'binary', operator: 'bitAnd', left: m, right: c(4) }),
        right: c(0),
      },
      'bool',
    );
    const c0En = val(
      {
        kind: 'binary',
        operator: 'notEqual',
        left: val({ kind: 'binary', operator: 'bitAnd', left: m, right: c(1) }),
        right: c(0),
      },
      'bool',
    );
    // For dynamic test, compute next PC dynamically matching arbitrateRef rules:
    const dynPc = val({
      kind: 'select',
      condition: val(
        {
          kind: 'and',
          left: c1En,
          right: {
            type: { kind: 'bool' },
            body: {
              operations: [
                {
                  kind: 'binary',
                  operator: 'lessThan',
                  left: r1,
                  right: r0,
                  result: 900,
                  type: { kind: 'bool' },
                },
                {
                  kind: 'and',
                  left: 900,
                  right: {
                    type: { kind: 'bool' },
                    body: {
                      operations: [
                        {
                          kind: 'binary',
                          operator: 'lessThanOrEqual',
                          left: r1,
                          right: r2,
                          result: 901,
                          type: { kind: 'bool' },
                        },
                        {
                          kind: 'and',
                          left: 901,
                          right: {
                            type: { kind: 'bool' },
                            body: {
                              operations: [
                                {
                                  kind: 'constant',
                                  constant: { kind: 'number', value: 1 },
                                  result: 902,
                                  type: { kind: 'number' },
                                },
                                {
                                  kind: 'binary',
                                  operator: 'notEqual',
                                  left: lc,
                                  right: 902,
                                  result: 903,
                                  type: { kind: 'bool' },
                                },
                                { kind: 'yield', value: 903 },
                              ],
                            },
                          },
                          result: 904,
                          type: { kind: 'bool' },
                        },
                        { kind: 'yield', value: 904 },
                      ],
                    },
                  },
                  result: 905,
                  type: { kind: 'bool' },
                },
                { kind: 'yield', value: 905 },
              ],
            },
          },
        },
        'bool',
      ),
      yes: {
        type: { kind: 'number' },
        body: {
          operations: [
            {
              kind: 'constant',
              constant: { kind: 'number', value: 10 },
              result: 910,
              type: { kind: 'number' },
            },
            { kind: 'yield', value: 910 },
          ],
        },
      },
      no: {
        type: { kind: 'number' },
        body: {
          operations: [
            {
              kind: 'select',
              condition: c2En,
              yes: {
                type: { kind: 'number' },
                body: {
                  operations: [
                    {
                      kind: 'constant',
                      constant: { kind: 'number', value: 20 },
                      result: 911,
                      type: { kind: 'number' },
                    },
                    { kind: 'yield', value: 911 },
                  ],
                },
              },
              no: {
                type: { kind: 'number' },
                body: {
                  operations: [
                    {
                      kind: 'constant',
                      constant: { kind: 'number', value: 0 },
                      result: 912,
                      type: { kind: 'number' },
                    },
                    { kind: 'yield', value: 912 },
                  ],
                },
              },
              result: 913,
              type: { kind: 'number' },
            },
            { kind: 'yield', value: 913 },
          ],
        },
      },
    });
    // Also read c0En so unused read doesn't complain; if both c1/c2 false or r0 minimum pick 0.
    const finalPc = val({
      kind: 'select',
      condition: val(
        {
          kind: 'and',
          left: c0En,
          right: {
            type: { kind: 'bool' },
            body: {
              operations: [
                {
                  kind: 'binary',
                  operator: 'lessThanOrEqual',
                  left: r0,
                  right: r1,
                  result: 920,
                  type: { kind: 'bool' },
                },
                {
                  kind: 'and',
                  left: 920,
                  right: {
                    type: { kind: 'bool' },
                    body: {
                      operations: [
                        {
                          kind: 'binary',
                          operator: 'lessThanOrEqual',
                          left: r0,
                          right: r2,
                          result: 921,
                          type: { kind: 'bool' },
                        },
                        {
                          kind: 'and',
                          left: 921,
                          right: {
                            type: { kind: 'bool' },
                            body: {
                              operations: [
                                {
                                  kind: 'constant',
                                  constant: { kind: 'number', value: 0 },
                                  result: 922,
                                  type: { kind: 'number' },
                                },
                                {
                                  kind: 'binary',
                                  operator: 'notEqual',
                                  left: lc,
                                  right: 922,
                                  result: 923,
                                  type: { kind: 'bool' },
                                },
                                { kind: 'yield', value: 923 },
                              ],
                            },
                          },
                          result: 924,
                          type: { kind: 'bool' },
                        },
                        { kind: 'yield', value: 924 },
                      ],
                    },
                  },
                  result: 925,
                  type: { kind: 'bool' },
                },
                { kind: 'yield', value: 925 },
              ],
            },
          },
        },
        'bool',
      ),
      yes: {
        type: { kind: 'number' },
        body: {
          operations: [
            {
              kind: 'constant',
              constant: { kind: 'number', value: 0 },
              result: 930,
              type: { kind: 'number' },
            },
            { kind: 'yield', value: 930 },
          ],
        },
      },
      no: { type: { kind: 'number' }, body: { operations: [{ kind: 'yield', value: dynPc }] } },
    });
    ops.push({ kind: 'write', name: 'pc', value: finalPc });
    ops.push({ kind: 'elapse', duration: c(countDelay) });
    return { pc, nextPc, body: { operations: ops } };
  };

  const session = compileDirectJit.createSession({
    states: new Map(names.map((n, i) => [n, i])),
    memories: new Map(),
    pc: { name: 'pc', index: 0 },
    functions: new Map([
      ['canStatic5', makeStaticGuard5()],
      ['guardAfter0', guardAfter0],
      ['guardAfter10', guardAfter10],
      ['guardAfter20', guardAfter20],
      ['guardAfter12', guardAfter12],
      ['guardAfter22', guardAfter22],
    ]),
    host: true,
    split: true,
    shardSize: 1,
  });
  session.add([
    makeCoreStep(0, 0, 'guardAfter0', 2, 10, 4),
    makeCoreStep(10, 1, 'guardAfter10', 12, 20, 4),
    makeCoreStep(20, 2, 'guardAfter20', 22, 12, 4),
    makeCoreStep(12, 1, 'guardAfter12', 14, 22, 4),
    makeCoreStep(22, 2, 'guardAfter22', 0, 0, 4),
  ]);

  const nominal = [0, 0, 0, 0, 0, 0, 0, 10000, 5000, 5000, 7, 2, 0, 0];
  const warm = makeFrame(session, nominal, []).frame;
  assert.equal(session.run(warm, 600), 'deadline');
  const rep = session[FUSION_PROBE]();
  assert.equal(
    rep.active,
    1,
    `expected 5-PC closed multi-core schedule ring, got ${JSON.stringify(rep)}`,
  );
  assert.equal(rep.routes[0]?.closed, true);
  assert.equal(rep.routes[0]?.memberPcs.length, 5);
  assert.equal(warm.states[13], 0, 'steady cadence must incur 0 dynamic arbitrations after warmup');

  // Compare fused specialized execution against exact unfused dynamic baseline across:
  // (a) steady cadence with +-1 ps deadlines, (b) frequency change, (c) mask change, (d) eventAtPs, (e) lastCore tie-break.
  const makeDynamicRefSession = () => {
    // Same model but with high probe threshold (or single non-split shard) -> zero fusion, identical IR semantics!
    const ref = compileDirectJit.createSession({
      states: new Map(names.map((n, i) => [n, i])),
      memories: new Map(),
      pc: { name: 'pc', index: 0 },
      functions: new Map([
        ['canStatic5', makeStaticGuard5()],
        ['guardAfter0', guardAfter0],
        ['guardAfter10', guardAfter10],
        ['guardAfter20', guardAfter20],
        ['guardAfter12', guardAfter12],
        ['guardAfter22', guardAfter22],
      ]),
      host: true,
      split: false,
    });
    ref.add([
      makeCoreStep(0, 0, 'guardAfter0', 2, 10, 4),
      makeCoreStep(10, 1, 'guardAfter10', 12, 20, 4),
      makeCoreStep(20, 2, 'guardAfter20', 22, 12, 4),
      makeCoreStep(12, 1, 'guardAfter12', 14, 22, 4),
      makeCoreStep(22, 2, 'guardAfter22', 0, 0, 4),
    ]);
    return ref;
  };
  const refSession = makeDynamicRefSession();

  const scenarios = [
    { name: 'steady_27ps', states: nominal, deadline: 27 },
    { name: 'steady_100ps', states: nominal, deadline: 100 },
    {
      name: 'freq_change',
      states: [0, 0, 0, 0, 0, 0, 0, 10000, 4000, 4000, 7, 2, 0, 0],
      deadline: 40,
    },
    {
      name: 'mask_change',
      states: [0, 0, 0, 0, 0, 0, 0, 10000, 5000, 5000, 3, 2, 0, 0],
      deadline: 40,
    },
    {
      name: 'event_arrival',
      states: [0, 0, 0, 0, 0, 0, 0, 10000, 5000, 5000, 7, 2, 1, 0],
      deadline: 40,
    },
    {
      name: 'tie_break_change',
      states: [0, 0, 0, 0, 0, 0, 0, 10000, 5000, 5000, 7, 1, 0, 0],
      deadline: 40,
    },
  ];
  for (const sc of scenarios) {
    const fActual = makeFrame(session, sc.states, []).frame;
    const fRef = makeFrame(refSession, sc.states, []).frame;
    for (let d = 1; d <= sc.deadline; d++) {
      assert.equal(session.run(fActual, d), 'deadline');
      assert.equal(refSession.run(fRef, d), 'deadline');
    }
    assert.deepEqual(fActual.states, fRef.states, `${sc.name}: states parity mismatch`);
    assert.equal(fActual.time, fRef.time, `${sc.name}: time parity mismatch`);
    assert.equal(fActual.resume !== 0, fRef.resume !== 0, `${sc.name}: resume parity mismatch`);
    if (!sc.name.startsWith('steady')) {
      assert(
        fActual.states[13] > 0,
        `${sc.name}: expected guard miss to fall back to dynamic arbitration`,
      );
    }
  }
  assert(typeof arbitrateRef === 'function');
  refSession.dispose();
  session.dispose();
});

test('P5.4a: disposing entry-only installTrace restores cached closed ring directly and rejects stale rings on edit', () => {
  const b0 = makeIrBuilder();
  b0.write('a', b0.bin('add', b0.read('a'), b0.c(1)));
  b0.redirect(b0.c(10), b0.c(3));
  const b1 = makeIrBuilder();
  b1.write('b', b1.bin('add', b1.read('b'), b1.c(2)));
  b1.redirect(b1.c(0), b1.c(5));
  const step0 = b0.finish(0, 10);
  const step1 = b1.finish(10, 0);

  const session = compileDirectJit.createSession(makeBinding({ shardSize: 1 }));
  session.add([step0, step1]);
  const warm = makeFrame(session).frame;
  assert.equal(session.run(warm, 400), 'deadline');

  const initial = session[FUSION_PROBE]();
  assert.equal(initial.active, 1);
  assert.equal(initial.routes[0]?.closed, true);
  assert.deepEqual(
    [...initial.routes[0].memberPcs].sort((x, y) => x - y),
    [0, 10],
  );
  const initialInstalled = initial.installed;
  const initialSourceBytes = initial.sourceBytes;

  // Entry-only trace on a ring member suspends the closed ring; dispose restores it directly from cache.
  const lease = session.installTrace(0, () => undefined, false);
  assert(lease);
  assert.equal(session[FUSION_PROBE]().active, 0);
  lease.dispose();

  const restored = session[FUSION_PROBE]();
  assert.equal(restored.active, 1);
  assert.equal(restored.routes[0]?.closed, true);
  assert.deepEqual(
    [...restored.routes[0].memberPcs].sort((x, y) => x - y),
    [0, 10],
  );
  assert.equal(
    restored.installed,
    initialInstalled + 1,
    'must restore closed ring directly without intermediate open chains',
  );
  assert.equal(
    restored.sourceBytes,
    initialSourceBytes,
    'restored closed ring must reuse fusedCodeCache',
  );

  // If a ring member is replaced while the entry-only trace is active, dispose must NOT restore the stale ring.
  const lease2 = session.installTrace(0, () => undefined, false);
  assert(lease2);
  const b1Alt = makeIrBuilder();
  b1Alt.write('b', b1Alt.bin('add', b1Alt.read('b'), b1Alt.c(9)));
  b1Alt.redirect(b1Alt.c(20), b1Alt.c(5));
  const b2 = makeIrBuilder();
  b2.write('c', b2.bin('add', b2.read('c'), b2.c(1)));
  b2.redirect(b2.c(0), b2.c(2));
  session.add([b1Alt.finish(10, 20), b2.finish(20, 0)]);
  lease2.dispose();

  const afterEdit = session[FUSION_PROBE]();
  for (const r of afterEdit.routes) {
    assert.notDeepEqual(
      [...r.memberPcs].sort((x, y) => x - y),
      [0, 10],
    );
  }
  session.dispose();
});
