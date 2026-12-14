import * as model from '@mica-js/device-model';
import { describe, expect, it } from 'vitest';
import {
  createDirectBatchFixture,
  expectedCoreStates,
  expectedCounters,
  type DirectBatchFixture,
  type DirectBatchFixtureOptions,
} from '../../bench/direct-batch-fixture.mjs';
import * as simulator from '../runtime';
import type { JitRuntimeHost } from '../runtime/jit';
import type {
  BoardOptions,
  BoardTrapEvent,
  DeviceContext,
  DeviceDebugAccess,
  JitTranslate,
} from '../types';

const firstSramAt = 574_000;
const storePeriod = 2_052_000;
const cuts = (at: number) => [at - 1, at, at, at + 1];

function pair(options: DirectBatchFixtureOptions = {}) {
  const candidate = createDirectBatchFixture(simulator, model, {
    batchExecution: true,
    directBatchDiagnostics: true,
    mark: 'summary',
    ...options,
  });
  const reference = createDirectBatchFixture(simulator, model, {
    ...options,
    execution: 'precise',
    batchExecution: false,
    directBatchDiagnostics: false,
    mark: 'none',
  });
  return {
    candidate,
    reference,
    dispose() {
      candidate.dispose();
      reference.dispose();
    },
  };
}

function stats(fixture: DirectBatchFixture) {
  return fixture.board.readDirectBatchStats()?.[0];
}

function compare(candidate: DirectBatchFixture, reference: DirectBatchFixture) {
  expect(candidate.board.time).toBe(reference.board.time);
  expect(candidate.board.status).toBe(reference.board.status);
  expect(candidate.snapshot()).toEqual(reference.snapshot());
  expect(candidate.counters()).toEqual(reference.counters());
  expect(candidate.effects).toEqual(reference.effects);
}

function verifyCores(fixture: DirectBatchFixture, target: number) {
  const snapshot = fixture.snapshot();
  for (const [core, expected] of expectedCoreStates(target).entries())
    for (const [field, value] of Object.entries(expected))
      expect(snapshot[field + core], `core ${core} ${field} at ${target} ps`).toBe(value);
  expect(fixture.counters()).toEqual(expectedCounters(target));
}

function runPair(candidate: DirectBatchFixture, reference: DirectBatchFixture, target: number) {
  candidate.board.runUntil(target);
  reference.board.runUntil(target);
  compare(candidate, reference);
  verifyCores(candidate, target);
}

describe('bounded Direct batching on a three-clock register loop', () => {
  it.each([1_000, 10_000_000])(
    'matches precise state at exact cuts and repeated targets with a %i ps quantum',
    (cpuQuantum) => {
      const { candidate, reference, dispose } = pair({ cpuQuantum, reportStores: true });
      const continuous = createDirectBatchFixture(simulator, model, {
        batchExecution: true,
        mark: 'summary',
        reportStores: true,
        cpuQuantum,
      });
      try {
        const end = 8_000_001;
        for (const target of [
          0,
          ...cuts(2_000),
          ...cuts(10_000),
          ...cuts(20_000),
          ...cuts(firstSramAt),
          ...cuts(firstSramAt + storePeriod),
          end,
        ])
          runPair(candidate, reference, target);
        expect(candidate.effects).toContainEqual(['store', firstSramAt, 5]);
        expect(candidate.effects).toContainEqual(['notification', firstSramAt]);
        if (cpuQuantum === 10_000_000) {
          expect(stats(candidate)?.hits).toBeGreaterThan(0);
          expect(stats(candidate)?.instructions).toBeGreaterThan(3_000);
        } else expect(stats(candidate)?.hits ?? 0).toBe(0);

        continuous.board.runUntil(end);
        expect(continuous.snapshot()).toEqual(candidate.snapshot());
        expect(continuous.counters()).toEqual(candidate.counters());
        // Notifications coalesce within each runUntil call. Channel messages retain every store.
        expect(continuous.effects.filter(([kind]) => kind === 'store')).toEqual(
          candidate.effects.filter(([kind]) => kind === 'store'),
        );
      } finally {
        continuous.dispose();
        dispose();
      }
    },
  );

  it('batches again after each of several executable SRAM publications', () => {
    const { candidate, reference, dispose } = pair({ reportStores: true, observeSram: true });
    try {
      for (let store = 0; store < 4; store++) {
        const at = firstSramAt + store * storePeriod;
        runPair(candidate, reference, at + 1);
        expect(candidate.effects).toContainEqual(['store', at, (store + 1) * 3 + 2]);
        const before = stats(candidate)?.hits ?? 0;
        runPair(candidate, reference, at + 100_001);
        expect(stats(candidate)?.hits).toBeGreaterThan(before);
      }
      const diagnostic = stats(candidate)!;
      expect(diagnostic.publications).toBeGreaterThan(0);
      expect(diagnostic.reentries).toBeGreaterThan(0);
      expect(diagnostic.reentries).toBeLessThanOrEqual(diagnostic.publications);
      expect(diagnostic.reentries).toBe(
        diagnostic.entries.reduce((total, entry) => total + entry.reentries, 0),
      );
    } finally {
      dispose();
    }
  });

  it('skips empty publications on unobserved uncached executable SRAM writes while batching cleanly', () => {
    const { candidate, reference, dispose } = pair({ reportStores: true });
    try {
      for (let store = 0; store < 4; store++) {
        const at = firstSramAt + store * storePeriod;
        runPair(candidate, reference, at + 1);
        expect(candidate.effects).toContainEqual(['store', at, (store + 1) * 3 + 2]);
        const before = stats(candidate)?.hits ?? 0;
        runPair(candidate, reference, at + 100_001);
        expect(stats(candidate)?.hits).toBeGreaterThan(before);
      }
      const diagnostic = stats(candidate)!;
      expect(diagnostic.publications).toBe(0);
      expect(diagnostic.hits).toBeGreaterThan(0);
    } finally {
      dispose();
    }
  });

  it('folds the preceding issue when a private instruction and SRAM are tied', () => {
    const { candidate, reference, dispose } = pair({ reportStores: true });
    try {
      runPair(candidate, reference, firstSramAt - 7_999);
      const before = stats(candidate)?.instructions ?? 0;
      runPair(candidate, reference, firstSramAt + 1);
      // All three cores issue at 570 ns. At 574 ns, core 1 issues before core 2's store.
      expect(stats(candidate)?.instructions).toBe(before + 4);
      expect(candidate.effects).toContainEqual(['store', firstSramAt, 5]);
    } finally {
      dispose();
    }
  });

  it('stops for an event on another instance at the same time as an SRAM write', () => {
    const { candidate, reference, dispose } = pair({
      reportStores: true,
      competitorAt: firstSramAt,
    });
    try {
      for (const target of [...cuts(firstSramAt), firstSramAt + 100_001])
        runPair(candidate, reference, target);
      expect(candidate.effects).toContainEqual(['event', firstSramAt, 1]);
      expect(candidate.effects).toContainEqual(['store', firstSramAt, 5]);
      expect(stats(candidate)?.hits).toBeGreaterThan(0);
    } finally {
      dispose();
    }
  });

  it('discards the old summary when the actual Flash opcode changes', () => {
    const rewriteAt = 1_001_001;
    const { candidate, reference, dispose } = pair({ rewriteAt, reportStores: true });
    try {
      runPair(candidate, reference, rewriteAt - 1);
      const before = stats(candidate)?.hits ?? 0;
      expect(before).toBeGreaterThan(0);
      for (const target of [rewriteAt, rewriteAt + 1, rewriteAt + 500_000])
        runPair(candidate, reference, target);
      expect(candidate.snapshot().rewritten).toBeGreaterThan(0);
      expect(stats(candidate)?.hits).toBe(before);
    } finally {
      dispose();
    }
  });

  it.each(['observer', 'unsupported member', 'none'] as const)(
    'keeps ordinary effects when the candidate declines for %s',
    (kind) => {
      const { candidate, reference, dispose } = pair({
        ...(kind === 'observer' ? { observer: 'lastCore' } : {}),
        mark:
          kind === 'unsupported member' ? 'unsupported' : kind === 'none' ? 'decline' : 'summary',
        reportStores: true,
      });
      try {
        for (const target of [...cuts(firstSramAt), 5_500_001])
          runPair(candidate, reference, target);
        expect(stats(candidate)?.hits ?? 0).toBe(0);
        expect(
          stats(candidate)?.declined[kind === 'unsupported member' ? 'binding' : 'runtime'],
        ).toHaveProperty(
          kind === 'observer'
            ? 'resource'
            : kind === 'unsupported member'
              ? 'unsupportedMember'
              : 'none',
        );
        if (kind === 'observer')
          expect(candidate.effects.some(([kind]) => kind === 'observed')).toBe(true);
      } finally {
        dispose();
      }
    },
  );

  it('preserves every implicit PC observer publication when the candidate declines', () => {
    const { candidate, reference, dispose } = pair({ observer: 'pc' });
    try {
      runPair(candidate, reference, 40_001);
      expect(stats(candidate)?.hits ?? 0).toBe(0);
      expect(candidate.effects.length).toBeGreaterThan(20);
    } finally {
      dispose();
    }
  });

  it('stops folding when a derived observer begins to read the architectural PC', () => {
    const observePcFrom = 200_001;
    const { candidate, reference, dispose } = pair({ observePcFrom });
    try {
      runPair(candidate, reference, observePcFrom);
      const before = stats(candidate)?.hits ?? 0;
      expect(before).toBeGreaterThan(0);
      expect(candidate.effects).toHaveLength(1);
      expect(candidate.effects[0]?.slice(0, 2)).toEqual(['observed', observePcFrom]);
      for (const target of [observePcFrom + 1, observePcFrom + 100_000])
        runPair(candidate, reference, target);
      expect(candidate.effects.length).toBeGreaterThan(30);
      expect(stats(candidate)?.hits).toBe(before);
    } finally {
      dispose();
    }
  });

  it('backs off repeated declines and resumes when the guest enables the summary', () => {
    const cpuQuantum = 1_000_000;
    const enableBatchAt = 6 * cpuQuantum + 1;
    const { candidate, reference, dispose } = pair({
      cpuQuantum,
      enableBatchAt,
      observeSram: true,
    });
    try {
      runPair(candidate, reference, 2 * cpuQuantum + 1);
      const before = stats(candidate);
      expect(before?.hits).toBe(0);
      expect(before?.declined.runtime.none).toBeGreaterThan(50);
      // Cross more dispatches while the gate is closed: no new trials should run.
      for (const target of [4 * cpuQuantum + 1, enableBatchAt - 1]) {
        runPair(candidate, reference, target);
        expect(stats(candidate)?.attempts).toBe(before?.attempts);
      }
      const cooled = stats(candidate)!;
      expect(cooled.publications).toBeGreaterThan(1);
      expect(cooled.reentries).toBe(0);
      // Several publications while the candidate could not hit count as one re-entry.
      runPair(candidate, reference, enableBatchAt + 100_001);
      expect(stats(candidate)?.publications).toBe(cooled.publications);
      expect(stats(candidate)?.reentries).toBe(1);
      runPair(candidate, reference, enableBatchAt + cpuQuantum + 1);
      expect(stats(candidate)?.attempts).toBeGreaterThan(before!.attempts);
      expect(stats(candidate)?.hits).toBeGreaterThan(0);
    } finally {
      dispose();
    }
  });

  it('keeps breakpoint and single-step state at a translated private instruction', () => {
    const { candidate, reference, dispose } = pair();
    try {
      runPair(candidate, reference, 200_001);
      expect(stats(candidate)?.hits).toBeGreaterThan(0);
      const traps: BoardTrapEvent[] = [];
      candidate.board.onDidTrap((trap) => traps.push(trap));
      for (const fixture of [candidate, reference]) {
        fixture.controller().setBreakpoints(new Set([7]));
        fixture.board.runUntil(300_000);
      }
      compare(candidate, reference);
      // Device-level halting: the core parks at the breakpoint while board time reaches the target.
      expect(candidate.board.time).toBe(300_000);
      expect(candidate.controller().halted).toBe(true);
      expect(traps.at(-1)).toMatchObject({ reason: 'breakpoint', pc: 7 });
      for (const fixture of [candidate, reference]) {
        fixture.controller().armStep('instruction');
        fixture.controller().resume();
        fixture.board.runUntil(400_000);
      }
      compare(candidate, reference);
      expect(candidate.controller().halted).toBe(true);
      expect(traps.at(-1)).toMatchObject({ reason: 'step' });
    } finally {
      dispose();
    }
  });
});

describe('public Direct batch diagnostics', () => {
  it('is opt-in and collects Direct totals independently of batch execution', () => {
    const unmeasured = createDirectBatchFixture(simulator, model, {
      batchExecution: true,
      mark: 'summary',
    });
    const measured = createDirectBatchFixture(simulator, model, {
      batchExecution: true,
      mark: 'summary',
      directBatchDiagnostics: true,
    });
    const baseline = createDirectBatchFixture(simulator, model, {
      directBatchDiagnostics: true,
    });
    try {
      for (const fixture of [measured, unmeasured, baseline]) fixture.board.runUntil(2_000_001);
      compare(measured, unmeasured);
      expect(unmeasured.board.readDirectBatchStats()).toBeUndefined();
      expect(stats(baseline)).toMatchObject({
        instanceId: 'cpu',
        entry: 'cpu',
        attempts: 0,
        hits: 0,
      });
      expect(stats(baseline)!.directCompiles).toBeGreaterThan(0);
      expect(stats(baseline)!.directCalls).toBeGreaterThan(0);
      expect(stats(baseline)!.entries).toEqual([]);

      const snapshot = measured.board.readDirectBatchStats()!;
      const cpu = snapshot[0]!;
      const entry = cpu.entries.find((item) => item.hits > 0)!;
      const { hits } = cpu;
      expect(hits).toBeGreaterThan(0);
      expect(cpu.hits).toBe(cpu.entries.reduce((total, item) => total + item.hits, 0));
      for (const object of [
        snapshot,
        cpu,
        cpu.entries,
        cpu.declined,
        cpu.declined.binding,
        cpu.declined.runtime,
        entry,
        entry.declined.binding,
        entry.declined.runtime,
      ])
        expect(Object.isFrozen(object)).toBe(true);
      measured.board.runUntil(4_000_001);
      expect(stats(measured)!.hits).toBeGreaterThan(hits);
      expect(snapshot[0]!.hits).toBe(hits);

      measured.dispose();
      expect(() => measured.board.readDirectBatchStats()).toThrowError(
        expect.objectContaining({ code: 'OBJECT_DISPOSED' }),
      );
      expect(snapshot[0]!.hits).toBe(hits);
    } finally {
      measured.dispose();
      unmeasured.dispose();
      baseline.dispose();
    }
  });

  it.each([undefined, null, 'true', 1])('validates the option value %s', (value) => {
    expect(() =>
      simulator.createBoard(simulator.createDeviceLibrary([]), { instances: [], nets: [] }, {
        directBatchDiagnostics: value,
      } as unknown as BoardOptions),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIGURATION' }));
  });

  it('counts each stable rejection once across separately translated blocks', () => {
    const length = 72;
    const modelBuilder = model.createDeviceBuilder({ name: 'ManyDirectBatchMarks' });
    modelBuilder.memory({ name: 'code', length });
    modelBuilder.state({ name: 'pc', type: model.types.number, initial: 0 });
    const translate: JitTranslate = (input, block) => {
      const { pc } = input;
      input.markDirectBatch?.({ pc, members: [pc], summarize: 'unknown' });
      block.instruction({ pc, nextPc: (pc + 1) % length }, (body) => body.elapse(1));
      return block.finish();
    };
    const board = simulator.createBoard(
      simulator.createDeviceLibrary([
        {
          id: 'many',
          model: modelBuilder.finish(),
          create(context) {
            const jit = context.attachJit({
              entry: 'many',
              code: 'code',
              pc: 'pc',
              translate,
            });
            return { sync() {}, dispose: () => jit.dispose() };
          },
        },
      ]),
      { instances: [{ id: 'many-instance', type: 'many' }], nets: [] },
      { batchExecution: true, directBatchDiagnostics: true },
    );
    try {
      board.runUntil(length + 1);
      const stats = board.readDirectBatchStats()![0]!;
      expect(stats.instanceId).toBe('many-instance');
      expect(stats.entry).toBe('many');
      expect(stats.entries).toHaveLength(64);
      expect(stats.declined.binding.unsupportedSummary).toBe(length);
      expect(stats.entries.every((entry) => entry.declined.binding.unsupportedSummary === 1)).toBe(
        true,
      );
      expect(stats.entries.at(-1)?.pc).toBe(63);
      expect(stats.attempts).toBe(0);
    } finally {
      board.dispose();
    }
  });

  it.each(['helper append', 'fresh mark after code write'] as const)(
    'rechecks a summary rejected earlier after %s',
    (change) => {
      const rewrite = change === 'fresh mark after code write';
      const { number } = model.types;
      const builder = model.createDeviceBuilder({ name: 'StaticSummaryRejection' });
      builder.memory({ name: 'code', length: 2 });
      builder.state({ name: 'pc', type: number, initial: 0 });
      builder.state({ name: 'count', type: number, initial: 0 });
      if (rewrite) {
        builder.start((body) => {
          body.wait(8);
          body.store8('code', 0, 1);
        });
      }
      const record = builder.record({
        name: 'OneInstruction',
        fields: { nextAtPs: number, nextPc: number, instructions: number, count: number },
      });
      const addHelper = (base: model.DeviceIR) =>
        model.buildJitFunctions(base, (functions) => {
          functions.pureFn(
            {
              name: 'summarize',
              params: [
                { name: 'nowPs', type: number },
                { name: 'endPs', type: number },
                { name: 'entryPc', type: number },
              ],
              returns: model.types.optional(record),
            },
            (body, { nowPs, endPs }) => {
              const nextAtPs = body.add(nowPs!, 1);
              body.if(body.lessThanOrEqual(endPs!, nextAtPs), (late) => late.returnValue(null));
              body.returnValue(
                body.optional(
                  body.record(record, {
                    nextAtPs,
                    nextPc: body.constant(number, 1),
                    instructions: body.constant(number, 1),
                    count: body.add(body.readState('count', number), 1),
                  }),
                ),
              );
            },
          );
        });
      let marks = 0;
      let debug: DeviceDebugAccess | undefined;
      const board = simulator.createBoard(
        simulator.createDeviceLibrary([
          {
            id: 'probe',
            model: builder.finish(),
            create(context: DeviceContext) {
              debug = context.debug;
              const jit = context.attachJit({
                entry: 'cpu',
                code: 'code',
                pc: 'pc',
                ...(rewrite ? { functions: addHelper } : { functionGroups: { late: addHelper } }),
                translate(input, initial) {
                  const { pc } = input;
                  const block = !rewrite && pc === 1 ? input.withFunctions!('late') : initial;
                  if (pc === 0) {
                    marks++;
                    input.markDirectBatch?.({
                      pc,
                      members: [pc],
                      summarize: rewrite && input.code[0] === 0 ? 'unknown' : 'summarize',
                    });
                  }
                  block.instruction({ pc, nextPc: 1 - pc }, (body) => {
                    if (pc === 0)
                      body.writeState('count', body.add(body.readState('count', number), 1));
                    body.elapse(1);
                  });
                  return block.finish();
                },
              });
              return { sync() {}, dispose: () => jit.dispose() };
            },
          },
        ]),
        { instances: [{ id: 'probe', type: 'probe' }], nets: [] },
        { batchExecution: true, directBatchDiagnostics: true },
      );
      try {
        board.runUntil(rewrite ? 5 : 1);
        const before = board.readDirectBatchStats()![0]!;
        expect(before.declined.binding.unsupportedSummary).toBe(1);
        expect(before.hits).toBe(0);
        expect(marks).toBe(1);

        board.runUntil(25);
        const after = board.readDirectBatchStats()![0]!;
        expect(after.declined.binding.unsupportedSummary).toBe(1);
        expect(after.hits).toBeGreaterThan(0);
        expect(marks).toBe(rewrite ? 2 : 1);
        expect(debug!.readState('count')).toBe(13);
      } finally {
        board.dispose();
      }
    },
  );

  it('P5.4a: suppresses PollLoops and HotLoops probing on active directBatches members and resumes once cooled', () => {
    const { bool, number } = model.types;
    const builder = model.createDeviceBuilder({ name: 'DirectBatchLoopSuppression' });
    builder.memory({ name: 'code', length: 8 });
    builder.state({ name: 'pc', type: number, initial: 0 });
    builder.state({ name: 'count', type: number, initial: 0 });
    builder.state({ name: 'allowBatch', type: bool, initial: true });
    builder.state({ name: 'pollTick', type: number, initial: 0 });
    const record = builder.record({
      name: 'LoopStep',
      fields: { nextAtPs: number, nextPc: number, instructions: number, count: number },
    });
    const withSummary = (base: model.DeviceIR) =>
      model.buildJitFunctions(base, (functions) => {
        functions.pureFn(
          {
            name: 'summarize',
            params: [
              { name: 'nowPs', type: number },
              { name: 'endPs', type: number },
              { name: 'entryPc', type: number },
            ],
            returns: model.types.optional(record),
          },
          (body, { nowPs, endPs }) => {
            body.if(body.not(body.readState('allowBatch', bool)), (no) => no.returnValue(null));
            const nextAtPs = body.add(nowPs!, 30);
            body.if(body.lessThanOrEqual(endPs!, nextAtPs), (late) => late.returnValue(null));
            body.returnValue(
              body.optional(
                body.record(record, {
                  nextAtPs,
                  nextPc: body.constant(number, 0),
                  instructions: body.constant(number, 3),
                  count: body.add(body.readState('count', number), 1),
                }),
              ),
            );
          },
        );
      });

    const board = simulator.createBoard(
      simulator.createDeviceLibrary([
        {
          id: 'cpu',
          model: builder.finish(),
          create(context: DeviceContext) {
            const jit = context.attachJit({
              entry: 'cpu',
              code: 'code',
              pc: 'pc',
              functions: withSummary,
              translate(input, block) {
                const { pc } = input;
                if (pc === 0) {
                  // Multi-PC loop members [0, 1, 2]; mark head is PC=0, non-head members are 1 and 2.
                  input.markDirectBatch?.({ pc: 0, members: [0, 1, 2], summarize: 'summarize' });
                }
                if (pc < 3) {
                  block.instruction({ pc, nextPc: (pc + 1) % 3 }, (body) => {
                    if (pc === 0) {
                      body.writeState('count', body.add(body.readState('count', number), 1));
                    }
                    body.elapse(10);
                  });
                } else {
                  block.instruction({ pc, nextPc: pc }, (body) => {
                    body.writeState('pc', 0);
                    body.elapse(10);
                  });
                }
                return block.finish();
              },
            });
            return { sync() {}, dispose: () => jit.dispose() };
          },
        },
      ]),
      { instances: [{ id: 'cpu', type: 'cpu' }], nets: [] },
      {
        batchExecution: true,
        directBatchDiagnostics: true,
        cpuQuantum: 1_200,
        directTracePolicy: { samplePs: 600, reviewPs: 2_000 },
      },
    );
    try {
      // Phase 1: batching active -> runs past many 500ps samples without probing PollLoops/HotLoops.
      board.runUntil(10_000);
      const bStats = board.readDirectBatchStats()![0]!;
      expect(bStats.hits).toBeGreaterThan(0);
      const jit = (board as unknown as JitRuntimeHost).jits[0]!;
      const direct = jit.direct!;
      expect(direct.pollLoops!.stats.recordings).toBe(0);
      expect(direct.hotLoops!.stats.recordings).toBe(0);
      expect(direct.hotLoops!.stats.promoted).toBe(0);
      expect(jit.directBatches!.activeMembers.has(0)).toBe(true);
      expect(jit.directBatches!.activeMembers.has(1)).toBe(true);
      expect(jit.directBatches!.activeMembers.has(2)).toBe(true);

      // Even sampling directly on a non-head active member (PC=1) is suppressed while lease is active.
      const savedPc = direct.frame.states[jit.directLayout!.states.get('pc')!];
      direct.frame.states[jit.directLayout!.states.get('pc')!] = 1;
      direct.pollLoops!.sample(direct.session, direct.frame);
      direct.pollLoops!.sample(direct.session, direct.frame);
      direct.hotLoops!.sample(direct.session, direct.frame, 500, direct.pollLoops);
      direct.hotLoops!.sample(direct.session, direct.frame, 500, direct.pollLoops);
      expect(direct.pollLoops!.stats.recordings).toBe(0);
      expect(direct.hotLoops!.stats.recordings).toBe(0);
      direct.frame.states[jit.directLayout!.states.get('pc')!] = savedPc;

      // Phase 2: disable batching -> consecutive misses put candidate into cooldown and release lease,
      // after which HotLoops / PollLoops are free to probe the loop across subsequent dispatches.
      jit.instance.host.write('allowBatch', false);
      board.runUntil(11_200);
      board.runUntil(12_400);
      expect(jit.directBatches!.leases.size).toBe(0);
      expect(jit.directBatches!.activeMembers.size).toBe(0);
      for (let t = 13_600; t <= 24_400; t += 1_200) board.runUntil(t);
      expect(
        direct.pollLoops!.stats.recordings + direct.hotLoops!.stats.recordings,
      ).toBeGreaterThan(0);
    } finally {
      board.dispose();
    }
  });

  it('P5.4b: invalidates batchFastLimit on dynamic output/pin writes, checkpoint observers, and same-time events', () => {
    const { bool, number } = model.types;
    const makeScenario = (batchExecution: boolean, execution: 'throughput' | 'precise') => {
      const cpu = model.createDeviceBuilder({ name: 'FastLimitCpu' });
      cpu.memory({ name: 'code', length: 16 });
      cpu.pin({ name: 'vcc' });
      cpu.pin({ name: 'outPin' });
      cpu.state({ name: 'pc', type: number, initial: 0 });
      cpu.state({ name: 'count', type: number, initial: 0 });
      cpu.state({ name: 'watched', type: number, initial: 0 });
      cpu.state({ name: 'seenDerived', type: number, initial: 0 });
      cpu.state({ name: 'batchReady', type: bool, initial: true });
      cpu.channel({ name: 'tx', direction: 'output', type: number, capacity: 16 });
      cpu.derived({ name: 'doubled', type: number }, (body) => {
        body.returnValue(body.multiply(body.readState('watched', number), 2));
      });
      cpu.on({ name: 'onWatched', sourcePath: ['watched'] }, (body) => {
        body.if(body.equal(number, body.readState('watched', number), 1), (yes) => {
          yes.writeState('batchReady', false);
        });
      });

      const comp = model.createDeviceBuilder({ name: 'Peer' });
      comp.pin({ name: 'inPin', low: 0.8, high: 2 });
      comp.state({ name: 'pinSeen', type: number, initial: 0 });
      comp.on({ name: 'onPin', sourcePath: ['inPin', 'sample', 'level'] }, (body) => {
        body.writeState('pinSeen', body.add(body.readState('pinSeen', number), 1));
      });

      const record = cpu.record({
        name: 'FastStep',
        fields: { nextAtPs: number, nextPc: number, instructions: number, count: number },
      });
      const withSummary = (base: model.DeviceIR) =>
        model.buildJitFunctions(base, (functions) => {
          functions.pureFn(
            {
              name: 'summarize',
              params: [
                { name: 'nowPs', type: number },
                { name: 'endPs', type: number },
                { name: 'entryPc', type: number },
              ],
              returns: model.types.optional(record),
            },
            (body, { nowPs, endPs }) => {
              body.if(body.not(body.readState('batchReady', bool)), (no) => no.returnValue(null));
              const count = body.readState('count', number);
              body.if(body.greaterThanOrEqual(count, 4), (no) => no.returnValue(null));
              const nextCount = body.add(count, 1);
              const nextAtPs = body.add(nowPs!, 10);
              body.if(body.lessThanOrEqual(endPs!, nextAtPs), (late) => late.returnValue(null));
              const nextPc = body.select(
                number,
                body.lessThan(nextCount, 4),
                (yes) => yes.constant(number, 0),
                (no) => no.constant(number, 1),
              );
              body.returnValue(
                body.optional(
                  body.record(record, {
                    nextAtPs,
                    nextPc,
                    instructions: body.constant(number, 1),
                    count: nextCount,
                  }),
                ),
              );
            },
          );
        });

      const sent: [number, number][] = [];
      let cpuDebug!: DeviceDebugAccess;
      let compDebug!: DeviceDebugAccess;
      const board = simulator.createBoard(
        simulator.createDeviceLibrary([
          {
            id: 'cpu',
            model: cpu.finish(),
            create(context: DeviceContext) {
              cpuDebug = context.debug!;
              const jit = context.attachJit({
                entry: 'cpu',
                code: 'code',
                pc: 'pc',
                functions: withSummary,
                translate(input, block) {
                  const { pc } = input;
                  if (pc === 0) {
                    input.markDirectBatch?.({ pc: 0, members: [0], summarize: 'summarize' });
                    block.instruction({ pc: 0, nextPc: 1 }, (body) => {
                      const c = body.add(body.readState('count', number), 1);
                      body.writeState('count', c);
                      body.if(body.lessThan(c, 4), (loop) => loop.writeState('pc', 0));
                      body.elapse(10);
                    });
                  } else if (pc === 1) {
                    block.instruction({ pc: 1, nextPc: 2 }, (body) => {
                      // Mid-turn I/O, pin intent, watched state write, and derived read after batch hits!
                      const c = body.add(body.readState('count', number), 1);
                      body.writeState('count', c);
                      body.send('tx', c);
                      body.writeIntent('outPin', body.combineIntents(body.resistor('vcc', 100)));
                      body.writeState('watched', body.add(body.readState('watched', number), 1));
                      body.writeState('seenDerived', body.readDerived('doubled', number));
                      body.elapse(5);
                    });
                  } else {
                    block.instruction({ pc, nextPc: 2 }, (body) => body.elapse(5));
                  }
                  return block.finish();
                },
              });
              return {
                sync(batch) {
                  for (const m of batch.outputs.tx ?? []) sent.push([m.time, m.value as number]);
                },
                dispose: () => jit.dispose(),
              };
            },
          },
          {
            id: 'comp',
            model: comp.finish(),
            create(context: DeviceContext) {
              compDebug = context.debug!;
              return { sync() {}, dispose() {} };
            },
          },
        ]),
        {
          instances: [
            { id: 'cpu', type: 'cpu' },
            { id: 'comp', type: 'comp' },
          ],
          nets: [
            { id: 'vcc', voltage: 3.3, pins: [{ instance: 'cpu', pin: 'vcc' }] },
            {
              id: 'signal',
              pins: [
                { instance: 'cpu', pin: 'outPin' },
                { instance: 'comp', pin: 'inPin' },
              ],
            },
          ],
        },
        {
          execution,
          batchExecution,
          directBatchDiagnostics: batchExecution,
          cpuQuantum: 1_000,
        },
      );
      return { board, cpuDebug, compDebug, sent };
    };

    const direct = makeScenario(true, 'throughput');
    const precise = makeScenario(false, 'precise');
    try {
      // Schedule a competitor event at exact boundary t=120 to test boundary invalidation & parity.
      for (const s of [direct, precise]) {
        const scheduler = s.board as unknown as JitRuntimeHost;
        const host = scheduler.jits[0]!.instance.host;
        scheduler.events.push(120, () => {
          host.write('watched', 100);
          host.write('count', 0);
          host.write('batchReady', true);
          host.write('pc', 0);
        });
      }
      for (const target of [25, 40, 50, 80, 120, 150, 300]) {
        direct.board.runUntil(target);
        precise.board.runUntil(target);
        expect(direct.board.time).toBe(precise.board.time);
        for (const key of ['pc', 'count', 'watched', 'seenDerived', 'batchReady']) {
          expect(direct.cpuDebug.readState(key)).toBe(precise.cpuDebug.readState(key));
        }
        expect(direct.compDebug.readState('pinSeen')).toBe(precise.compDebug.readState('pinSeen'));
        expect(direct.sent).toEqual(precise.sent);
      }
      expect(direct.cpuDebug.readState('seenDerived')).toBe(202);
      expect(direct.compDebug.readState('pinSeen')).toBeGreaterThanOrEqual(1);
      expect(direct.sent).toEqual([
        [40, 5],
        [160, 5],
      ]);
      expect(direct.board.readDirectBatchStats()![0]!.hits).toBeGreaterThan(0);
    } finally {
      direct.board.dispose();
      precise.board.dispose();
    }
  });
});
