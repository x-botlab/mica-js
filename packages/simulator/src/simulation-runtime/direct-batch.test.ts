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
import type { Instance } from '../runtime/instance';
import { readDirectBatchStats } from '../runtime/jit';

const firstSramAt = 574_000;
const storePeriod = 2_052_000;
const cuts = (at: number) => [at - 1, at, at, at + 1];

function pair(options: DirectBatchFixtureOptions = {}) {
  const candidate = createDirectBatchFixture(simulator, model, {
    batchExecution: true,
    mark: 'summary',
    ...options,
  });
  const reference = createDirectBatchFixture(simulator, model, {
    ...options,
    execution: 'precise',
    batchExecution: false,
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
  const cpu = (fixture.board as typeof fixture.board & { instances: readonly Instance[] })
    .instances[0]!;
  return readDirectBatchStats(cpu.jits[0]!);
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
        expect(stats(candidate)?.declined).toHaveProperty(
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
    const { candidate, reference, dispose } = pair({ cpuQuantum, enableBatchAt });
    try {
      runPair(candidate, reference, 2 * cpuQuantum + 1);
      const before = stats(candidate);
      expect(before?.hits).toBe(0);
      expect(before?.declined.none).toBeGreaterThan(50);
      // Cross more dispatches while the gate is closed: no new trials should run.
      for (const target of [4 * cpuQuantum + 1, enableBatchAt - 1]) {
        runPair(candidate, reference, target);
        expect(stats(candidate)?.attempts).toBe(before?.attempts);
      }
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
      for (const fixture of [candidate, reference]) {
        fixture.controller().setBreakpoints(new Set([7]));
        fixture.board.runUntil(300_000);
      }
      compare(candidate, reference);
      expect(candidate.board.lastStop).toMatchObject({ kind: 'trap', reason: 'breakpoint', pc: 7 });
      for (const fixture of [candidate, reference]) {
        fixture.controller().armStep('instruction');
        fixture.board.runUntil(300_000);
      }
      compare(candidate, reference);
      expect(candidate.board.lastStop).toMatchObject({ kind: 'trap', reason: 'step' });
    } finally {
      dispose();
    }
  });
});
