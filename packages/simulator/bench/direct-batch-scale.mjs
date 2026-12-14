import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { performance } from 'node:perf_hooks';
import { createDeviceBuilder, types } from '@mica-js/device-model';
import { createBoard, createDeviceLibrary } from '@mica-js/simulator';

const [mode = 'timing', rawSizes = '8,32,128', rawLaps = '64', rawSegments = '4'] =
  process.argv.slice(2);
if (mode !== 'timing' && mode !== 'diagnostics') throw new Error('expected timing or diagnostics');
const diagnostics = mode === 'diagnostics';
function positive(value, max, name) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > max)
    throw new RangeError(`${name} must be in [1, ${max}]`);
  return n;
}
const sizes = rawSizes.split(',').map((size) => positive(size, 1_024, 'candidates'));
const lapsPerSegment = positive(rawLaps, 10_000, 'laps per segment');
const segmentCount = positive(rawSegments, 32, 'later segments');
const dwell = 8;
const stepPs = 10;
const opcode = 0x51;
const { number } = types;

function makeModel(size) {
  const builder = createDeviceBuilder({ name: 'DirectBatchScale' });
  builder.memory({ name: 'code', length: size });
  builder.state({ name: 'pc', type: number, initial: 0 });
  builder.state({ name: 'issued', type: number, initial: 0 });
  const record = builder.record({
    name: 'BatchUpdate',
    fields: { nextAtPs: number, nextPc: number, instructions: number, issued: number },
  });
  builder.pureFn(
    {
      name: 'summarize',
      params: [
        { name: 'nowPs', type: number },
        { name: 'endExclusivePs', type: number },
        { name: 'entryPc', type: number },
      ],
      returns: types.optional(record),
    },
    (b, { nowPs, endExclusivePs, entryPc }) => {
      const issued = b.readState('issued', number);
      // Leave the final issue to select the next, possibly untranslated, route.
      const remaining = b.subtract(dwell - 1, b.remainder(issued, dwell));
      const limit = b.floor(b.divide(b.subtract(b.subtract(endExclusivePs, nowPs), 1), stepPs));
      const folded = b.min(remaining, limit);
      b.if(b.lessThanOrEqual(folded, 0), (short) => short.returnValue(null));
      b.returnValue(
        b.optional(
          b.record(record, {
            nextAtPs: b.add(nowPs, b.multiply(folded, stepPs)),
            nextPc: entryPc,
            instructions: folded,
            issued: b.add(issued, folded),
          }),
        ),
      );
    },
  );
  return builder.finish();
}

function create(model, size, mark) {
  const translated = [];
  let debug;
  const library = createDeviceLibrary([
    {
      id: 'cpu',
      model,
      create(context) {
        debug = context.debug;
        const jit = context.attachJit({
          entry: 'cpu',
          code: 'code',
          pc: 'pc',
          translate(input, block) {
            const { pc } = input;
            strictEqual(input.code[pc - input.codeBase], opcode);
            if (diagnostics) translated.push(pc);
            if (mark) input.markDirectBatch?.({ pc, members: [pc], summarize: 'summarize' });
            // Emit one instruction per translation, with the same body shape at every PC.
            block.instruction({ pc, nextPc: pc }, (b) => {
              const issued = b.add(b.readState('issued', number), 1);
              b.writeState('issued', issued);
              const next = b.select(
                number,
                b.equal(number, b.remainder(issued, dwell), 0),
                () => (pc + 1) % size,
                () => pc,
              );
              b.redirect(next, stepPs);
            });
            return block.finish();
          },
        });
        context.loadBytes('code', new Uint8Array(size).fill(opcode));
        return { sync() {}, dispose: () => jit.dispose() };
      },
    },
  ]);
  const board = createBoard(
    library,
    { instances: [{ id: 'cpu', type: 'cpu' }], nets: [] },
    {
      batchExecution: true,
      ...(diagnostics ? { directBatchDiagnostics: true } : {}),
    },
  );
  return {
    board,
    translated,
    verify(target) {
      strictEqual(board.status, 'ready');
      strictEqual(board.time, target);
      const issued = debug.readState('issued');
      strictEqual(issued, target / stepPs);
      strictEqual(debug.readState('pc'), Math.floor(issued / dwell) % size);
      return issued;
    },
    stats() {
      const stats = board
        .readDirectBatchStats()
        ?.find(({ instanceId, entry }) => instanceId === 'cpu' && entry === 'cpu');
      ok(stats, 'published simulator with opt-in Direct batch diagnostics required');
      return stats;
    },
  };
}

const fields = [
  'attempts',
  'hits',
  'instructions',
  'directCompiles',
  'directCalls',
  'directFallbacks',
  'directGenericInstructions',
];
function delta(before, after) {
  return Object.fromEntries(fields.map((key) => [key, after[key] - before[key]]));
}

function stagesFor(size) {
  const laps = [1, 1, ...Array.from({ length: segmentCount }, () => lapsPerSegment)];
  let fromPs = 0;
  return laps.map((count) => {
    const toPs = fromPs + count * size * dwell * stepPs;
    const stage = { fromPs, toPs, laps: count };
    fromPs = toPs;
    return stage;
  });
}

function run(model, size, mark) {
  const { board, translated, verify, stats } = create(model, size, mark);
  try {
    const stages = stagesFor(size);
    const totalEnd = stages.at(-1).toPs;
    if (!diagnostics) {
      const start = performance.now();
      const ends = [];
      for (const { toPs } of stages) {
        board.runUntil(toPs);
        ends.push(performance.now());
      }
      const [discovery, firstRevisit, ...laterSegments] = stages.map((stage, index) => {
        const wallMs = ends[index] - (ends[index - 1] ?? start);
        return { ...stage, wallMs, nsPerVisit: (wallMs * 1e6) / (stage.laps * size) };
      });
      const tail = laterSegments.slice(Math.floor(laterSegments.length / 2));
      const tailWallMs = tail.reduce((sum, stage) => sum + stage.wallMs, 0);
      const tailLaps = tail.length * lapsPerSegment;
      return {
        discovery,
        firstRevisit,
        laterSegments,
        laterHalf: {
          laps: tailLaps,
          wallMs: tailWallMs,
          nsPerVisit: (tailWallMs * 1e6) / (tailLaps * size),
        },
        totalWallMs: ends.at(-1) - start,
        verifiedInstructions: verify(totalEnd),
      };
    }
    let previous = stats();
    let verifiedInstructions = 0;
    const [discovery, firstRevisit, ...laterSegments] = stages.map((stage, index) => {
      board.runUntil(stage.toPs);
      const issued = verify(stage.toPs);
      const current = stats();
      const counters = delta(previous, current);
      const instructions = issued - verifiedInstructions;
      if (index === 0)
        deepStrictEqual(
          translated,
          Array.from({ length: size }, (_, pc) => pc),
        );
      else strictEqual(translated.length, size);
      if (mark && index > 0)
        ok(counters.hits >= size * stage.laps, 'expected a resident batch on every visit');
      else if (!mark) strictEqual(counters.attempts, 0);
      previous = current;
      verifiedInstructions = issued;
      return { ...stage, instructions, delta: counters };
    });
    // Public per-entry statistics are capped. This sweep verifies all PCs independently.
    let covered = 0;
    if (mark) {
      let previousHits = previous.hits;
      for (let pc = 0; pc < size; pc++) {
        const target = totalEnd + (pc + 1) * dwell * stepPs;
        board.runUntil(target);
        verify(target);
        const { hits } = stats();
        ok(hits > previousHits, `resident PC ${pc} did not batch`);
        previousHits = hits;
        covered++;
      }
      strictEqual(translated.length, size);
    }
    return {
      translated: size,
      covered,
      discovery,
      firstRevisit,
      laterSegments,
      verifiedInstructions,
    };
  } finally {
    board.dispose();
  }
}

console.log(
  JSON.stringify({
    mode,
    node: process.version,
    nodeFlags: process.execArgv,
    dwell,
    stepPs,
    lapsPerSegment,
    segmentCount,
    sizes: sizes.map((size) => {
      const model = makeModel(size);
      return { size, unmarked: run(model, size, false), active: run(model, size, true) };
    }),
  }),
);
