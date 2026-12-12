import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { performance } from 'node:perf_hooks';
import * as sdk from '@mica-js/simulator';
import * as model from '@mica-js/device-model';
import {
  createDirectBatchFixture,
  expectedCoreStates,
  expectedCounters,
  expectedInstructions,
  PERIODS_PS,
} from './direct-batch-fixture.mjs';

const variant = process.argv[2] ?? 'disabled';
const windows = Number(process.argv[3] ?? 8);
const windowPs = 200_000_000;
const warmupPs = 50_000_000;
if (!Number.isSafeInteger(windows) || windows <= 0 || windows > 5_000)
  throw new RangeError('windows must be in [1, 5000]');
const variants = {
  disabled: {},
  'disabled-marked': { mark: 'summary' },
  'no-mark': { batchExecution: true },
  'always-decline': { batchExecution: true, mark: 'decline' },
  active: { batchExecution: true, mark: 'summary' },
};
if (!Object.hasOwn(variants, variant)) throw new RangeError('unknown variant: ' + variant);

const fixture = createDirectBatchFixture(sdk, model, variants[variant]);
const { board } = fixture;
const verify = (target) => {
  strictEqual(board.status, 'ready');
  strictEqual(board.time, target);
  const actual = fixture.snapshot();
  for (const [core, expected] of expectedCoreStates(target).entries())
    for (const [field, value] of Object.entries(expected))
      deepStrictEqual(actual[field + core], value, `core ${core} ${field} at ${target} ps`);
  deepStrictEqual(fixture.counters(), expectedCounters(target));
  return actual;
};
try {
  board.runUntil(warmupPs);
  if (variant === 'active' || variant === 'always-decline')
    ok(fixture.markingSupported, 'this build does not expose markDirectBatch');
  const counters = fixture.counters();
  const started = verify(warmupPs);
  const endPs = warmupPs + windows * windowPs;
  let wallMs = 0;
  for (let target = warmupPs + windowPs; target <= endPs; target += windowPs) {
    const start = performance.now();
    board.runUntil(target);
    wallMs += performance.now() - start;
  }
  const ended = verify(endPs);
  const instructions = PERIODS_PS.map(
    (period, core) => (ended['ready' + core] - started['ready' + core]) / period,
  );
  const initialInstructions = expectedInstructions(warmupPs);
  const expected = expectedInstructions(endPs).map(
    (total, core) => total - initialInstructions[core],
  );
  deepStrictEqual(instructions, expected);
  console.log(
    JSON.stringify({
      variant,
      node: process.version,
      windows,
      windowPs,
      warmupPs,
      wallMs,
      realtime: (windows * windowPs) / 1e9 / wallMs,
      instructions,
      stores: fixture.counters().map((total, core) => total - counters[core]),
    }),
  );
} finally {
  fixture.dispose();
}
