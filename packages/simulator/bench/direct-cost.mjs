import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { performance } from 'node:perf_hooks';
import { createDeviceBuilder, types } from '@mica-js/device-model';
import { createBoard, createDeviceLibrary } from '@mica-js/simulator';

// Node CLI: timing|diagnostics dynamic|fixed|state|publish [blocks] [windowsPerBlock].
// Compare each variant with fixed. No variant enables batching or adds an instruction hook.
const descriptions = {
  dynamic: 'Read competing ready slots and choose the next PC and time at runtime.',
  fixed: 'Use the known next core and PC, still reading and updating the ready slots for timing.',
  state: 'Fixed selection plus an independent scalar read, increment and write per instruction.',
  publish:
    'Fixed selection with the same SRAM store into a secondary executable region; includes code-write tracking and checkpoint work.',
};
const [mode, variant, blockArg, windowArg, ...rest] = process.argv.slice(2);
if (
  !['timing', 'diagnostics'].includes(mode) ||
  !Object.hasOwn(descriptions, variant) ||
  rest.length
)
  throw new RangeError(
    'usage: direct-cost.mjs timing|diagnostics dynamic|fixed|state|publish [blocks] [windowsPerBlock]',
  );

function count(value, name) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > 5_000)
    throw new RangeError(`${name} must be an integer in [1, 5000]`);
  return n;
}

const blockCount = count(blockArg ?? 12, 'blocks');
const windowsPerBlock = count(windowArg ?? 64, 'windows per block');
if (blockCount * windowsPerBlock > 5_000) throw new RangeError('too many windows (maximum 5000)');
const windowPs = 200_000_000;
const warmupPs = 50_000_000;
const blockPs = windowPs * windowsPerBlock;
const periods = [10_000, 4_000, 4_000];
const firstAt = [0, 1_000, 3_000];
const cyclePs = 40_000;
const storeAt = [30_000, 25_000, 35_000];
const cores = [0, 1, 2];
const sramSize = cores.length * 4;
const { number } = types;

// A PC names an issue phase; every variant has exactly the same address-to-instruction map.
// Within this cycle clocks never tie. The dynamic variant still tests all three ready times.
const phases = cores
  .flatMap((core) =>
    Array.from({ length: cyclePs / periods[core] }, (_, step) => ({
      core,
      at: firstAt[core] + step * periods[core],
    })),
  )
  .sort((a, b) => a.at - b.at);
const code = Uint8Array.from(phases, ({ core, at }) => Number(at === storeAt[core]));
const phaseFor = phases.map((_, pc) =>
  cores.map((core) => {
    const upcoming = phases.findIndex((phase, next) => next > pc && phase.core === core);
    return upcoming < 0 ? phases.findIndex((phase) => phase.core === core) : upcoming;
  }),
);

function fixture(execution, diagnostics) {
  const b = createDeviceBuilder({ name: 'DirectCost' });
  b.state({ name: 'pc', type: number, initial: 0 });
  for (const core of cores) {
    b.state({ name: `ready${core}`, type: number, initial: firstAt[core] });
    b.state({ name: `reg${core}`, type: number, initial: 0 });
    b.state({ name: `extra${core}`, type: number, initial: 0 });
  }
  b.memory({ name: 'code', length: code.length });
  b.memory({ name: 'sram', length: sramSize, public: true });
  let device;
  const cpu = {
    id: 'cpu',
    model: b.finish(),
    create(context) {
      device = context;
      const binding = context.attachJit({
        entry: 'cpu',
        code: 'code',
        pc: 'pc',
        ...(variant === 'publish'
          ? { codeRegions: [{ memory: 'sram', base: 0x20000000, size: sramSize }] }
          : {}),
        translate(input, block) {
          const { pc } = input;
          const { core } = phases[pc];
          const opcode = input.code[pc - input.codeBase];
          block.instruction({ pc, nextPc: pc }, (body) => {
            const read = (key, index) => body.readState(key + index, number);
            const value = body.add(read('reg', core), core + 1);
            body.writeState('reg' + core, value);
            if (variant === 'state')
              body.writeState('extra' + core, body.add(read('extra', core), 1));
            if (opcode === 1) body.store32le('sram', core * 4, value);
            else strictEqual(opcode, 0);

            const ready = read('ready', core);
            const ownNext = body.add(ready, periods[core]);
            body.writeState('ready' + core, ownNext);
            if (variant === 'dynamic') {
              const first = (core + 1) % cores.length;
              const second = (core + 2) % cores.length;
              const firstAt = read('ready', first);
              const secondAt = read('ready', second);
              const otherAt = body.min(firstAt, secondAt);
              const [ownPc, firstPc, secondPc] = [core, first, second].map(
                (next) => phaseFor[pc][next],
              );
              const otherPc = body.select(
                number,
                body.lessThanOrEqual(firstAt, secondAt),
                () => firstPc,
                () => secondPc,
              );
              const nextPc = body.select(
                number,
                body.lessThanOrEqual(otherAt, ownNext),
                () => otherPc,
                () => ownPc,
              );
              body.redirect(nextPc, body.subtract(body.min(otherAt, ownNext), ready));
            } else {
              const nextPc = (pc + 1) % phases.length;
              const next = phases[nextPc].core;
              const nextAt = next === core ? ownNext : read('ready', next);
              body.redirect(nextPc, body.subtract(nextAt, ready));
            }
          });
          return block.finish();
        },
      });
      context.loadBytes('code', code);
      return { sync() {}, dispose: () => binding.dispose() };
    },
  };
  const board = createBoard(
    createDeviceLibrary([cpu]),
    { instances: [{ id: 'cpu', type: 'cpu' }], nets: [] },
    {
      execution,
      directBatchDiagnostics: diagnostics,
    },
  );
  return {
    board,
    snapshot() {
      const read = (key) => cores.map((core) => device.debug.readState(key + core));
      const ram = device.debug.readMemory('sram', 0, sramSize);
      const view = new DataView(ram.buffer, ram.byteOffset, ram.byteLength);
      return {
        pc: device.debug.readState('pc'),
        ready: read('ready'),
        register: read('reg'),
        extra: read('extra'),
        sram: cores.map((core) => view.getUint32(core * 4, true)),
      };
    },
  };
}

// Independent clock and store progressions: no replay of the phase table or its selector.
const before = (end, start, period) => Math.max(0, Math.ceil((end - start) / period));
const instructionsAt = (end) => cores.map((core) => before(end, firstAt[core], periods[core]));
const storesAt = (end) => storeAt.map((start) => before(end, start, cyclePs));
const sum = (values) => values.reduce((a, b) => a + b, 0);

function expected(end) {
  const instructions = instructionsAt(end);
  return {
    pc: sum(instructions) % phases.length,
    ready: cores.map((core) => firstAt[core] + instructions[core] * periods[core]),
    register: instructions.map((steps, core) => steps * (core + 1)),
    extra: variant === 'state' ? instructions : cores.map(() => 0),
    sram: storesAt(end).map((stores, core) => {
      if (stores === 0) return 0;
      const last = storeAt[core] + (stores - 1) * cyclePs;
      return (core + 1) * before(last + 1, firstAt[core], periods[core]);
    }),
  };
}

function verify(f, end) {
  strictEqual(f.board.status, 'ready');
  strictEqual(f.board.time, end);
  const snapshot = f.snapshot();
  deepStrictEqual(snapshot, expected(end), `guest state at ${end} ps`);
  return snapshot;
}

function work(fromPs, toPs) {
  const diff = (calculate) => {
    const initial = calculate(fromPs);
    return calculate(toPs).map((value, core) => value - initial[core]);
  };
  return { fromPs, toPs, instructions: diff(instructionsAt), stores: diff(storesAt) };
}

// Short separate run. Test every instruction boundary around each issue time, including
// all the stores in these cycles. None of these short calls affect the bulk diagnostics.
function audit() {
  const precise = fixture('precise', false);
  const direct = fixture('throughput', false);
  const limit = 4 * cyclePs;
  const boundaries = new Set([limit]);
  const writes = [];
  let previous = expected(0).sram;
  for (const core of cores)
    for (let at = firstAt[core]; at < limit; at += periods[core])
      for (const offset of [-1, 0, 1]) if (at + offset >= 0) boundaries.add(at + offset);
  try {
    for (const at of [...boundaries].sort((a, b) => a - b)) {
      direct.board.runUntil(at);
      precise.board.runUntil(at);
      const state = verify(direct, at);
      deepStrictEqual(state, verify(precise, at));
      for (const core of cores) {
        if (state.sram[core] === previous[core]) continue;
        // The timestamp is bracketed by the exclusive cut at issue and the cut one ps later.
        strictEqual((at - 1) % cyclePs, storeAt[core]);
        writes.push({ atPs: at - 1, core, value: state.sram[core] });
      }
      previous = state.sram;
    }
    direct.board.runUntil(limit);
    precise.board.runUntil(limit);
    deepStrictEqual(verify(direct, limit), verify(precise, limit));
    const totals = work(0, limit);
    strictEqual(writes.length, sum(totals.stores));
    return { boundaries: boundaries.size, writes, ...totals };
  } finally {
    direct.board.dispose();
    precise.board.dispose();
  }
}

const diagnosticKeys = [
  'attempts',
  'hits',
  'publications',
  'directCompiles',
  'directCalls',
  'directFallbacks',
  'directGenericInstructions',
];
function readStats(board) {
  const stats = board
    .readDirectBatchStats()
    ?.find((row) => row.instanceId === 'cpu' && row.entry === 'cpu');
  ok(stats, 'the CPU JIT is missing from the diagnostic snapshot');
  return Object.fromEntries(diagnosticKeys.map((key) => [key, stats[key]]));
}

function delta(before, after) {
  return Object.fromEntries(diagnosticKeys.map((key) => [key, after[key] - before[key]]));
}

function run() {
  const diagnostics = mode === 'diagnostics';
  const f = fixture('throughput', diagnostics);
  const { board } = f;
  try {
    verify(f, 0);
    const initial = diagnostics ? readStats(board) : undefined;
    board.runUntil(warmupPs);
    verify(f, warmupPs);
    let stats = diagnostics ? readStats(board) : undefined;
    const warmup = { ...work(0, warmupPs), ...(diagnostics && { delta: delta(initial, stats) }) };
    const samples = [];
    for (let block = 0; block < blockCount; block++) {
      const from = warmupPs + block * blockPs;
      if (diagnostics) {
        for (let i = 1; i <= windowsPerBlock; i++) board.runUntil(from + i * windowPs);
        verify(f, from + blockPs);
        const after = readStats(board);
        samples.push({ delta: delta(stats, after) });
        stats = after;
      } else {
        const start = performance.now();
        for (let i = 1; i <= windowsPerBlock; i++) board.runUntil(from + i * windowPs);
        samples.push({ wallMs: performance.now() - start });
      }
    }
    const end = warmupPs + blockCount * blockPs;
    const final = verify(f, end);
    const blocks = samples.map((sample, i) => ({
      block: i + 1,
      ...work(warmupPs + i * blockPs, warmupPs + (i + 1) * blockPs),
      ...sample,
    }));
    if (diagnostics) {
      for (const block of blocks) {
        ok(block.delta.directCalls > 0, 'no Direct execution in measured block');
        strictEqual(block.delta.directGenericInstructions, 0, 'measured block ran generic code');
        strictEqual(block.delta.publications, variant === 'publish' ? sum(block.stores) : 0);
      }
    }
    return {
      mode,
      variant,
      changeFromFixed: descriptions[variant],
      node: process.version,
      nodeFlags: process.execArgv,
      periodsPs: periods,
      firstReadyPs: firstAt,
      cyclePs,
      storePhasesPs: storeAt,
      windowPs,
      windowsPerBlock,
      warmup,
      blocks,
      final,
      ...(diagnostics ? { audit: audit() } : { verifiedWork: work(warmupPs, end) }),
    };
  } finally {
    board.dispose();
  }
}

console.log(JSON.stringify(run()));
