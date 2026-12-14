import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { performance } from 'node:perf_hooks';
import * as sdk from '@mica-js/simulator';
import * as model from '@mica-js/device-model';
import {
  createDirectBatchFixture,
  expectedCoreStates,
  expectedCounters,
  expectedInstructions,
  FIRST_READY_PS,
  PERIODS_PS,
} from './direct-batch-fixture.mjs';

const [command, argument, amount, repeat] = process.argv.slice(2);
const mode = command === 'phases' || command === 'diagnostics' ? command : 'windows';
const variant = mode === 'windows' ? (command ?? 'disabled') : (argument ?? 'active');
const windowPs = 200_000_000;
const warmupPs = 50_000_000;
const windowsPerBlock = 64;
const maxWindows = 5_000;
const variants = {
  disabled: {},
  'disabled-marked': { mark: 'summary' },
  'no-mark': { batchExecution: true },
  'always-decline': { batchExecution: true, mark: 'decline' },
  active: { batchExecution: true, mark: 'summary' },
};
if (!Object.hasOwn(variants, variant)) throw new RangeError('unknown variant: ' + variant);
const environment = {
  variant,
  node: process.version,
  nodeFlags: process.execArgv,
  windowPs,
  warmupPs,
};

function count(value, max, name) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0 || n > max)
    throw new RangeError(`${name} must be in [1, ${max}]`);
  return n;
}

function create(diagnostics = false) {
  return createDirectBatchFixture(
    sdk,
    model,
    diagnostics ? { ...variants[variant], directBatchDiagnostics: true } : variants[variant],
  );
}

function verifyMarks(fixture) {
  if (variant === 'active' || variant === 'always-decline')
    ok(fixture.markingSupported, 'this build does not expose markDirectBatch');
}

function checkBoundary(board, ps) {
  strictEqual(board.status, 'ready');
  strictEqual(board.time, ps);
}

function expectedWork(ps) {
  return { ps, instructions: expectedInstructions(ps), stores: expectedCounters(ps) };
}

function verify(fixture, ps) {
  checkBoundary(fixture.board, ps);
  const snapshot = fixture.snapshot();
  for (const [core, expected] of expectedCoreStates(ps).entries())
    for (const [field, value] of Object.entries(expected))
      deepStrictEqual(snapshot[field + core], value, `core ${core} ${field} at ${ps} ps`);
  const actual = {
    ps,
    instructions: PERIODS_PS.map(
      (period, core) => (snapshot['ready' + core] - FIRST_READY_PS[core]) / period,
    ),
    stores: fixture.counters(),
  };
  deepStrictEqual(actual, expectedWork(ps));
  return actual;
}

function workBetween(before, after) {
  return {
    fromPs: before.ps,
    toPs: after.ps,
    instructions: after.instructions.map((value, core) => value - before.instructions[core]),
    stores: after.stores.map((value, core) => value - before.stores[core]),
  };
}

function expectedBetween(fromPs, toPs) {
  const { instructions, stores } = workBetween(expectedWork(fromPs), expectedWork(toPs));
  return { fromPs, toPs, expectedInstructions: instructions, expectedStores: stores };
}

function advanceWindows(board, fromPs, windows) {
  for (let index = 1; index <= windows; index++) board.runUntil(fromPs + index * windowPs);
}

const realtime = (simPs, wallMs) => simPs / 1e9 / wallMs;

/** Preserve the original CLI and time only each call to runUntil. */
function runLegacy(windows) {
  const fixture = create();
  try {
    fixture.board.runUntil(warmupPs);
    verifyMarks(fixture);
    const started = verify(fixture, warmupPs);
    let wallMs = 0;
    for (let index = 1; index <= windows; index++) {
      const target = warmupPs + index * windowPs;
      const start = performance.now();
      fixture.board.runUntil(target);
      wallMs += performance.now() - start;
    }
    const ended = verify(fixture, warmupPs + windows * windowPs);
    return {
      ...environment,
      windows,
      wallMs,
      realtime: realtime(windows * windowPs, wallMs),
      ...workBetween(started, ended),
    };
  } finally {
    fixture.dispose();
  }
}

function steadyStats(blocks) {
  const tail = blocks.slice(Math.ceil(blocks.length / 2));
  if (tail.length === 0) return null;
  const sortedMs = tail.map(({ wallMs }) => wallMs).sort((a, b) => a - b);
  const middle = Math.floor(sortedMs.length / 2);
  const wallMs = sortedMs.reduce((sum, sample) => sum + sample, 0);
  return {
    blocks: tail.length,
    firstBlock: tail[0].block,
    wallMs,
    medianWallMs: (sortedMs[middle] + sortedMs[Math.floor((sortedMs.length - 1) / 2)]) / 2,
    minWallMs: sortedMs[0],
    maxWallMs: sortedMs.at(-1),
    realtime: realtime(tail.at(-1).toPs - tail[0].fromPs, wallMs),
  };
}

function runPhases(blockCount) {
  const start = performance.now();
  const fixture = create();
  const createMs = performance.now() - start;
  const { board } = fixture;
  try {
    const initial = verify(fixture, 0);
    const warmupStart = performance.now();
    board.runUntil(warmupPs);
    const warmupMs = performance.now() - warmupStart;
    checkBoundary(board, warmupPs);
    const blockPs = windowsPerBlock * windowPs;
    const samples = [];
    for (let block = 0; block < blockCount; block++) {
      const fromPs = warmupPs + block * blockPs;
      const blockStart = performance.now();
      advanceWindows(board, fromPs, windowsPerBlock);
      samples.push(performance.now() - blockStart);
      checkBoundary(board, fromPs + blockPs);
    }
    verifyMarks(fixture);
    const ended = verify(fixture, warmupPs + blockCount * blockPs);
    // The middle of this run is free of debug and statistics reads. Work per phase
    // is the independent oracle's target; diagnostics verifies each phase directly.
    const blocks = samples.map((wallMs, index) => {
      const fromPs = warmupPs + index * blockPs;
      return {
        block: index + 1,
        ...expectedBetween(fromPs, fromPs + blockPs),
        wallMs,
        realtime: realtime(blockPs, wallMs),
      };
    });
    return {
      mode,
      ...environment,
      windowsPerBlock,
      createMs,
      warmup: {
        ...expectedBetween(0, warmupPs),
        wallMs: warmupMs,
        realtime: realtime(warmupPs, warmupMs),
      },
      firstBlock: blocks[0],
      steadyState: steadyStats(blocks),
      blocks,
      verifiedTotal: workBetween(initial, ended),
    };
  } finally {
    fixture.dispose();
  }
}

const counters = [
  'attempts',
  'hits',
  'instructions',
  'advancedPs',
  'publications',
  'reentries',
  'directCompiles',
  'directCalls',
  'directFallbacks',
  'directGenericInstructions',
];

function diffReasons(before, after) {
  return Object.fromEntries(
    Object.entries(after).flatMap(([key, value]) => {
      const change = value - (before[key] ?? 0);
      return change === 0 ? [] : [[key, change]];
    }),
  );
}

function diagnosticDelta(before, after) {
  return {
    ...Object.fromEntries(counters.map((key) => [key, after[key] - (before?.[key] ?? 0)])),
    declined: {
      binding: diffReasons(before?.declined.binding ?? {}, after.declined.binding),
      runtime: diffReasons(before?.declined.runtime ?? {}, after.declined.runtime),
    },
  };
}

/** Verify each boundary and report public counter deltas, with no wall-clock samples. */
function runDiagnostics(windows, blockCount) {
  const fixture = create(true);
  const { board } = fixture;
  try {
    ok(
      typeof board.readDirectBatchStats === 'function',
      'this build lacks Direct batch diagnostics',
    );
    const read = () => {
      const snapshot = board.readDirectBatchStats();
      ok(snapshot !== undefined, 'opt-in Direct batch diagnostics are unavailable');
      return snapshot.find(({ instanceId, entry }) => instanceId === 'cpu' && entry === 'cpu');
    };
    const start = verify(fixture, 0);
    const initialStats = read();
    board.runUntil(warmupPs);
    verifyMarks(fixture);
    let cursor = verify(fixture, warmupPs);
    let stats = read();
    ok(stats !== undefined, 'the CPU JIT is missing from the diagnostic snapshot');
    const warmup = { ...workBetween(start, cursor), delta: diagnosticDelta(initialStats, stats) };
    const blocks = [];
    for (let block = 1; block <= blockCount; block++) {
      advanceWindows(board, cursor.ps, windows);
      const next = verify(fixture, cursor.ps + windows * windowPs);
      const nextStats = read();
      ok(nextStats !== undefined, 'the CPU JIT is missing from the diagnostic snapshot');
      blocks.push({
        block,
        ...workBetween(cursor, next),
        delta: diagnosticDelta(stats, nextStats),
      });
      cursor = next;
      stats = nextStats;
    }
    const measuredHits = blocks.reduce((sum, { delta }) => sum + delta.hits, 0);
    if (variant === 'active') ok(measuredHits > 0, 'active Direct batch produced no measured hits');
    return {
      mode,
      ...environment,
      windowsPerBlock: windows,
      warmup,
      blocks,
      measuredHits,
      snapshot: stats,
    };
  } finally {
    fixture.dispose();
  }
}

let result;
if (mode === 'phases') {
  result = runPhases(count(amount ?? 12, Math.floor(maxWindows / windowsPerBlock), 'blocks'));
} else if (mode === 'diagnostics') {
  const windows = count(amount ?? windowsPerBlock, maxWindows, 'windows per block');
  result = runDiagnostics(windows, count(repeat ?? 1, Math.floor(maxWindows / windows), 'blocks'));
} else {
  result = runLegacy(count(argument ?? 8, maxWindows, 'windows'));
}
console.log(JSON.stringify(result));
