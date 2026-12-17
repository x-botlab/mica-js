import {
  createDeviceBuilder,
  types,
  type DeviceIR,
  type JitBlockBuilder,
} from '@mica-js/device-model';
import { describe, expect, it } from 'vitest';
import { createBoard, createDeviceLibrary } from '../runtime';
import type { Instance } from '../runtime/instance';
import type { Process } from '../runtime/state';
import type { BoardOptions, JitTranslateInput, ProcessBatchRegistration } from '../types';

const STEP = 10;
const LENGTH = 256;

type Effect = 'advance' | 'fill' | 'copy';

interface Collected {
  readonly name: string;
  readonly time: number;
  readonly value: unknown;
}

interface HarnessOptions {
  readonly effect?: Effect;
  readonly batch?: boolean;
  readonly execution?: BoardOptions['execution'];
  readonly limit?: number;
  readonly memoryLength?: number;
  readonly stopBefore?: string;
  readonly stopAt?: number;
  readonly register?: boolean;
  readonly externalAt?: number;
  readonly externalEvery?: number;
  readonly observer?: boolean;
  readonly derivedCursor?: boolean;
  readonly receiveFirst?: boolean;
  readonly reaction?: boolean;
  readonly cpuQuantum?: number;
}

interface Harness {
  readonly board: ReturnType<typeof createBoard>;
  readonly instance: Instance;
  readonly outputs: Collected[];
  readonly dispose: () => void;
}

let serial = 0;

function model(limit: number, options: HarnessOptions): DeviceIR {
  const builder = createDeviceBuilder({ name: `ProcessBatch${serial++}` });
  builder.property({ name: 'batched', type: types.bool, default: true });
  builder.memory({ name: 'src', length: options.memoryLength ?? LENGTH });
  builder.memory({ name: 'dst', length: options.memoryLength ?? LENGTH });
  builder.state({ name: 'cursor', type: types.number, initial: 0 });
  builder.state({ name: 'stopAt', type: types.number, initial: 0 });
  builder.state({ name: 'flag', type: types.bool, initial: false });
  if (options.reaction) {
    builder.state({ name: 'trigger', type: types.number, initial: 0 });
    builder.state({ name: 'fires', type: types.number, initial: 0 });
  }
  builder.channel({ name: 'done', direction: 'output', type: types.number, capacity: 4 });
  if (options.receiveFirst)
    builder.channel({ name: 'control', direction: 'input', type: types.number, capacity: 1 });
  if (options.observer)
    builder.channel({ name: 'seen', direction: 'output', type: types.number, capacity: 1024 });
  if (options.derivedCursor)
    builder.derived({ name: 'doubleCursor', type: types.number }, (body) =>
      body.returnValue(
        body.add(body.readState('cursor', types.number), body.readState('cursor', types.number)),
      ),
    );
  if (options.reaction)
    builder.reaction(
      {
        name: 'watchTrigger',
        sourcePath: ['trigger'],
        sourceType: types.number,
        previous: 'previousTrigger',
        current: 'currentTrigger',
        captures: [],
      },
      {},
      (body) => {
        body.writeState(
          'fires',
          body.add(body.readState('fires', types.number), body.constant(types.number, 1)),
        );
      },
    );

  const effect = options.effect ?? 'fill';
  builder.start((body) => {
    if (options.receiveFirst) body.writeState('cursor', body.receive('control', types.number));
    body.while(
      (test) =>
        test.lessThan(test.readState('cursor', types.number), test.constant(types.number, limit)),
      (step) => {
        const cursor = step.readState('cursor', types.number);
        if (effect === 'fill') step.store8('dst', cursor, step.constant(types.number, 42));
        else if (effect === 'copy') step.store8('dst', cursor, step.load8('src', cursor));
        step.writeState('cursor', step.add(cursor, step.constant(types.number, 1)));
        step.wait(step.constant(types.number, STEP));
      },
    );
    body.send('done', body.readState('cursor', types.number));
  });
  if (options.observer)
    builder.on({ name: 'watchCursor', sourcePath: ['cursor'] }, (body) => {
      body.send('seen', body.readState('cursor', types.number));
    });
  return builder.finish();
}

function createHarness(options: HarnessOptions = {}): Harness {
  const id = `ProcessBatch${serial++}`;
  const outputs: Collected[] = [];
  const registration: ProcessBatchRegistration = {
    process: { kind: 'start', index: 0 },
    loop: 0,
    ...(options.stopBefore === undefined ? {} : { stopBefore: options.stopBefore }),
  };
  const library = createDeviceLibrary([
    {
      id,
      model: model(options.limit ?? LENGTH, options),
      create: (context) => {
        if (options.register !== false && context.props.batched === true)
          context.registerProcessBatch(registration);
        return {
          sync(batch) {
            for (const [name, messages] of Object.entries(batch.outputs))
              for (const entry of messages as readonly { time: number; value: unknown }[])
                outputs.push({ name, time: entry.time, value: entry.value });
          },
          dispose() {},
        };
      },
    },
  ]);
  const board = createBoard(
    library,
    { instances: [{ id: 'dev', type: id }], nets: [] },
    {
      ...(options.batch === true ? { batchExecution: true } : {}),
      ...(options.execution === undefined ? {} : { execution: options.execution }),
      ...(options.cpuQuantum === undefined ? {} : { cpuQuantum: options.cpuQuantum }),
    },
  );
  const instance = (board as unknown as { instances: readonly Instance[] }).instances[0]!;
  return {
    board,
    instance,
    outputs,
    dispose: () => board.dispose(),
  };
}

interface Counters {
  pushes: number;
  pops: number;
}

function countEvents(board: ReturnType<typeof createBoard>): () => Counters {
  const queue = (
    board as unknown as {
      events: {
        push(time: number, value: () => void): void;
        pop(): () => void;
      };
    }
  ).events;
  const counters: Counters = { pushes: 0, pops: 0 };
  const push = queue.push.bind(queue);
  const pop = queue.pop.bind(queue);
  queue.push = (time, value) => {
    counters.pushes++;
    push(time, value);
  };
  queue.pop = () => {
    counters.pops++;
    return pop();
  };
  return () => ({ ...counters });
}

function processBatches(instance: Instance): readonly Process[] {
  return instance.processes.filter(
    (process) => (process as Process & { readonly batch?: unknown }).batch !== undefined,
  );
}

function sourceBytes(length = LENGTH): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index++) bytes[index] = (index * 17 + 3) & 0xff;
  return bytes;
}

function exercise(
  options: HarnessOptions,
  slices?: readonly number[],
  target = LENGTH * STEP,
): {
  harness: Harness;
  counters: Counters;
  outputs: readonly Collected[];
  external: readonly string[];
} {
  const harness = createHarness(options);
  if ((options.effect ?? 'fill') === 'copy')
    harness.instance.memories.get('src')!.set(sourceBytes());
  if (options.stopBefore !== undefined && options.stopAt !== undefined)
    harness.instance.host.write(options.stopBefore, options.stopAt);
  const external: string[] = [];
  if (options.externalAt !== undefined) {
    const queue = (
      harness.board as unknown as {
        events: { push(time: number, value: () => void): void };
      }
    ).events;
    queue.push(options.externalAt, () => external.push('first'));
    queue.push(options.externalAt, () => external.push('second'));
  }
  if (options.externalEvery !== undefined) {
    const queue = (
      harness.board as unknown as {
        events: { push(time: number, value: () => void): void };
      }
    ).events;
    for (let time = options.externalEvery; time <= target; time += options.externalEvery)
      queue.push(time, () => external.push(`t${time}`));
  }
  const read = countEvents(harness.board);
  if (slices === undefined) harness.board.runUntil(target);
  else {
    let previous = 0;
    for (const slice of slices) {
      previous = Math.min(target, previous + slice);
      harness.board.runUntil(previous);
      if (previous === target) break;
    }
    if (previous < target) harness.board.runUntil(target);
  }
  return { harness, counters: read(), outputs: harness.outputs, external };
}

describe('process batch execution', () => {
  it('folds fill rounds while preserving the done message and wake reduction', () => {
    const off = exercise({ effect: 'fill', batch: false });
    const on = exercise({ effect: 'fill', batch: true });
    for (const run of [off, on]) {
      expect(run.harness.board.time).toBe(LENGTH * STEP);
      expect(run.outputs).toEqual([{ name: 'done', time: LENGTH * STEP, value: LENGTH }]);
      expect(run.harness.instance.states.get('cursor')).toBe(LENGTH);
      expect(run.harness.instance.memories.get('dst')).toEqual(new Uint8Array(LENGTH).fill(42));
    }
    expect(on.outputs).toEqual(off.outputs);
    // The batch board must really skip timed wakes, not merely produce the same state.
    expect(on.counters.pushes).toBeLessThan(off.counters.pushes / 4);
    expect(on.counters.pops).toBeLessThan(off.counters.pops / 4);
    expect(processBatches(on.harness.instance)).toHaveLength(1);
    off.harness.dispose();
    on.harness.dispose();
  });

  it('folds copy and advance rounds with exact bytes and counters', () => {
    for (const effect of ['copy', 'advance'] as const) {
      const off = exercise({ effect, batch: false });
      const on = exercise({ effect, batch: true });
      expect(on.outputs).toEqual(off.outputs);
      expect(on.harness.instance.states.get('cursor')).toBe(
        off.harness.instance.states.get('cursor'),
      );
      expect(on.harness.instance.memories.get('dst')).toEqual(
        off.harness.instance.memories.get('dst'),
      );
      if (effect === 'copy') expect(on.harness.instance.memories.get('dst')).toEqual(sourceBytes());
      else expect(on.harness.instance.memories.get('dst')).toEqual(new Uint8Array(LENGTH));
      expect(on.counters.pushes).toBeLessThan(off.counters.pushes / 4);
      off.harness.dispose();
      on.harness.dispose();
    }
  });

  it('matches fixed and seeded random runUntil slices at logical times', () => {
    const off = exercise({ effect: 'fill', batch: false });
    const fixed = exercise({ effect: 'fill', batch: true }, new Array(64).fill(7));
    let seed = 0x12345678;
    const random: number[] = [];
    for (let index = 0; index < 200; index++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      random.push(1 + (seed % 29));
    }
    const sliced = exercise({ effect: 'fill', batch: true }, random);
    for (const run of [fixed, sliced]) {
      expect(run.outputs).toEqual(off.outputs);
      expect(run.harness.board.time).toBe(LENGTH * STEP);
      expect(run.harness.instance.states.get('cursor')).toBe(LENGTH);
      expect(run.harness.instance.memories.get('dst')).toEqual(new Uint8Array(LENGTH).fill(42));
    }
    off.harness.dispose();
    fixed.harness.dispose();
    sliced.harness.dispose();
  });

  it('limits the folded window at other same-board work', () => {
    const off = exercise({ effect: 'fill', batch: false, externalAt: 35 });
    const on = exercise({ effect: 'fill', batch: true, externalAt: 35 });
    expect(on.outputs).toEqual(off.outputs);
    expect(on.external).toEqual(['first', 'second']);
    expect(off.external).toEqual(['first', 'second']);
    expect(on.harness.instance.states.get('cursor')).toBe(LENGTH);
    expect(on.counters.pushes).toBeLessThan(off.counters.pushes / 2);
    off.harness.dispose();
    on.harness.dispose();
  });

  it('falls back while a state observer is subscribed and matches the ordinary trace', () => {
    const off = exercise(
      { effect: 'fill', batch: false, observer: true, limit: 32 },
      undefined,
      320,
    );
    const on = exercise({ effect: 'fill', batch: true, observer: true, limit: 32 }, undefined, 320);
    expect(on.outputs).toEqual(off.outputs);
    expect(on.harness.instance.states.get('cursor')).toBe(32);
    // The binding exists, but the live subscriber check declines every attempt.
    expect(on.counters).toEqual(off.counters);
    off.harness.dispose();
    on.harness.dispose();
  });

  it('honours stopBefore around the boundary without changing the ordinary deadline', () => {
    for (const stopAt of [39, 40, 41]) {
      const options = {
        effect: 'advance' as const,
        stopBefore: 'stopAt',
        stopAt,
        limit: 64,
      };
      const off = exercise({ ...options, batch: false }, undefined, 640);
      const on = exercise({ ...options, batch: true }, undefined, 640);
      expect(on.outputs).toEqual(off.outputs);
      expect(on.harness.board.time).toBe(640);
      expect(on.harness.instance.states.get('cursor')).toBe(64);
      off.harness.dispose();
      on.harness.dispose();
    }
  });

  it('keeps precise execution on the ordinary path even when batch is requested', () => {
    const off = exercise({ effect: 'fill', batch: false, execution: 'precise' });
    const on = exercise({ effect: 'fill', batch: true, execution: 'precise' });
    expect((on.harness.board as unknown as { batchExecution: boolean }).batchExecution).toBe(false);
    expect(processBatches(on.harness.instance)).toHaveLength(0);
    expect(on.outputs).toEqual(off.outputs);
    expect(on.counters).toEqual(off.counters);
    off.harness.dispose();
    on.harness.dispose();
  });

  it('rejects an illegal stopBefore value at runtime without mutating the attempt', () => {
    const off = exercise({ effect: 'fill', batch: false, stopBefore: 'stopAt' });
    const onHarness = createHarness({ effect: 'fill', batch: true, stopBefore: 'stopAt' });
    onHarness.instance.host.write('stopAt', -1);
    const read = countEvents(onHarness.board);
    onHarness.board.runUntil(LENGTH * STEP);
    const counters = read();
    expect(onHarness.outputs).toEqual(off.outputs);
    expect(onHarness.instance.states.get('cursor')).toBe(LENGTH);
    expect(counters).toEqual(off.counters);
    off.harness.dispose();
    onHarness.dispose();
  });

  it('invalidates a stale derived cache across a folded batch', () => {
    const harness = createHarness({
      effect: 'advance',
      batch: true,
      limit: 16,
      derivedCursor: true,
    });
    try {
      expect(harness.instance.read('derived', 'doubleCursor')).toBe(0);
      harness.board.runUntil(160);
      expect(harness.instance.read('derived', 'doubleCursor')).toBe(32);
      expect(harness.instance.states.get('cursor')).toBe(16);
    } finally {
      harness.dispose();
    }
  });

  it('does not fold a receive resume and batches the following ticks window', () => {
    function receiving(batch: boolean): {
      outputs: readonly Collected[];
      cursor: unknown;
      pushes: number;
    } {
      const harness = createHarness({
        effect: 'advance',
        batch,
        limit: 16,
        receiveFirst: true,
      });
      harness.board.runUntil(0);
      const inputs = harness.instance.inputs() as {
        control: { send(value: unknown): void };
      };
      inputs.control.send(10);
      const read = countEvents(harness.board);
      harness.board.runUntil(200);
      const result = {
        outputs: harness.outputs,
        cursor: harness.instance.states.get('cursor'),
        pushes: read().pushes,
      };
      harness.dispose();
      return result;
    }
    const off = receiving(false);
    const on = receiving(true);
    expect(on.outputs).toEqual(off.outputs);
    expect(on.outputs).toEqual([{ name: 'done', time: 60, value: 16 }]);
    expect(on.cursor).toBe(16);
    expect(on.pushes).toBeLessThan(off.pushes);
  });

  it('resumes folding after an unrelated reaction settles', () => {
    function reacted(batch: boolean): {
      outputs: readonly Collected[];
      cursor: unknown;
      fires: unknown;
      pushes: number;
      pops: number;
    } {
      const harness = createHarness({
        effect: 'advance',
        batch,
        limit: 32,
        reaction: true,
      });
      harness.board.runUntil(50);
      harness.instance.host.write('trigger', 1);
      const read = countEvents(harness.board);
      harness.board.runUntil(320);
      const counters = read();
      const result = {
        outputs: harness.outputs,
        cursor: harness.instance.states.get('cursor'),
        fires: harness.instance.states.get('fires'),
        pushes: counters.pushes,
        pops: counters.pops,
      };
      harness.dispose();
      return result;
    }
    const off = reacted(false);
    const on = reacted(true);
    expect(on.outputs).toEqual(off.outputs);
    expect(on.outputs).toEqual([{ name: 'done', time: 320, value: 32 }]);
    expect(on.cursor).toBe(32);
    expect(on.fires).toBe(1);
    expect(off.fires).toBe(1);
    // A stale settled scratch entry must not disable the quiet window after time 60.
    expect(on.pushes).toBeLessThan(off.pushes / 2);
    expect(on.pops).toBeLessThan(off.pops / 2);
  });

  it('keeps overlapping same-buffer copies byte-by-byte and folds disjoint ranges', () => {
    interface SameMemoryResult {
      readonly outputs: readonly Collected[];
      readonly bytes: Uint8Array | undefined;
      readonly pushes: number;
      readonly pops: number;
    }
    function sameMemoryCopy(overlap: boolean, batch: boolean): SameMemoryResult {
      const id = `ProcessBatchSameMemory${serial++}`;
      const builder = createDeviceBuilder({ name: id });
      const outputs: Collected[] = [];
      const destinationBase = overlap ? 1 : 16;
      builder.memory({ name: 'mem', length: 32 });
      builder.state({ name: 'cursor', type: types.number, initial: 0 });
      builder.channel({ name: 'done', direction: 'output', type: types.number, capacity: 4 });
      builder.start((body) => {
        body.while(
          (test) =>
            test.lessThan(test.readState('cursor', types.number), test.constant(types.number, 8)),
          (step) => {
            const cursor = step.readState('cursor', types.number);
            step.store8(
              'mem',
              step.add(cursor, step.constant(types.number, destinationBase)),
              step.load8('mem', cursor),
            );
            step.writeState('cursor', step.add(cursor, step.constant(types.number, 1)));
            step.wait(step.constant(types.number, STEP));
          },
        );
        body.send('done', body.readState('cursor', types.number));
      });
      const library = createDeviceLibrary([
        {
          id,
          model: builder.finish(),
          create: (context) => {
            context.registerProcessBatch({ process: { kind: 'start', index: 0 }, loop: 0 });
            return {
              sync(value) {
                for (const [name, messages] of Object.entries(value.outputs))
                  for (const entry of messages as readonly { time: number; value: unknown }[])
                    outputs.push({ name, time: entry.time, value: entry.value });
              },
              dispose() {},
            };
          },
        },
      ]);
      const board = createBoard(
        library,
        { instances: [{ id: 'dev', type: id }], nets: [] },
        batch ? { batchExecution: true } : {},
      );
      const instance = (board as unknown as { instances: readonly Instance[] }).instances[0]!;
      const memory = instance.memories.get('mem')!;
      memory.set([1, 2, 3, 4, 5, 6, 7, 8, 0, 0]);
      const read = countEvents(board);
      board.runUntil(80);
      const counters = read();
      const result = {
        outputs,
        bytes: memory.slice(),
        pushes: counters.pushes,
        pops: counters.pops,
      };
      board.dispose();
      return result;
    }

    const overlapOff = sameMemoryCopy(true, false);
    const overlapOn = sameMemoryCopy(true, true);
    expect(overlapOn.outputs).toEqual(overlapOff.outputs);
    expect(overlapOn.bytes).toEqual(overlapOff.bytes);
    // Ordinary forward semantics cascade: every later read sees the previous write.
    expect(overlapOn.bytes!.slice(0, 9)).toEqual(new Uint8Array(9).fill(1));
    // The live overlap declines the fold, so real queue activity is unchanged.
    expect(overlapOn.pushes).toBe(overlapOff.pushes);
    expect(overlapOn.pops).toBe(overlapOff.pops);
    expect(overlapOn.pushes).toBeGreaterThan(0);

    const disjointOff = sameMemoryCopy(false, false);
    const disjointOn = sameMemoryCopy(false, true);
    expect(disjointOn.outputs).toEqual(disjointOff.outputs);
    expect(disjointOn.bytes).toEqual(disjointOff.bytes);
    expect(disjointOn.bytes!.slice(16, 24)).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    // Disjoint ranges in the same buffer stay foldable and really reduce queue traffic.
    expect(disjointOn.pushes).toBeLessThan(disjointOff.pushes / 2);
    expect(disjointOn.pops).toBeLessThan(disjointOff.pops / 2);
  });

  it('folds disjoint writes while a JIT waits and keeps its wake position', () => {
    interface WaiterResult {
      readonly outputs: readonly Collected[];
      readonly cursor: unknown;
      readonly before: Counters;
      readonly after: Counters;
      readonly parkedBefore: number;
      readonly parkedAfter: number;
    }
    function waitingProcess(batch: boolean, jit: boolean): WaiterResult {
      const id = `ProcessBatchWaiter${serial++}`;
      const builder = createDeviceBuilder({ name: id });
      const outputs: Collected[] = [];
      builder.memory({ name: 'dst', length: 64 });
      builder.state({ name: 'cursor', type: types.number, initial: 0 });
      builder.state({ name: 'gate', type: types.number, initial: 0 });
      builder.channel({ name: 'done', direction: 'output', type: types.number, capacity: 4 });
      if (jit) {
        builder.memory({ name: 'code', length: 2 });
        builder.state({ name: 'pc', type: types.number, initial: 0 });
        builder.pureFn({ name: 'ready', params: [], returns: types.bool }, (body) =>
          body.returnValue(
            body.equal(
              types.number,
              body.readState('gate', types.number),
              body.constant(types.number, 1),
            ),
          ),
        );
      }
      builder.start((body) => {
        body.while(
          (test) =>
            test.lessThan(test.readState('cursor', types.number), test.constant(types.number, 32)),
          (step) => {
            const cursor = step.readState('cursor', types.number);
            step.store8('dst', cursor, step.constant(types.number, 7));
            step.writeState('cursor', step.add(cursor, step.constant(types.number, 1)));
            step.wait(step.constant(types.number, STEP));
          },
        );
        body.send('done', body.readState('cursor', types.number));
      });
      const library = createDeviceLibrary([
        {
          id,
          model: builder.finish(),
          create: (context) => {
            context.registerProcessBatch({ process: { kind: 'start', index: 0 }, loop: 0 });
            let registration: { dispose(): void } | undefined;
            if (jit) {
              registration = context.attachJit({
                entry: 'cpu',
                code: 'code',
                pc: 'pc',
                translate: (input: JitTranslateInput, block: JitBlockBuilder) => {
                  if (input.pc === 0) {
                    block.instruction({ pc: 0, nextPc: 1 }, (body) => body.waitUntil('ready'));
                  } else {
                    block.instruction({ pc: input.pc, nextPc: input.pc }, (body) => body.stop());
                  }
                  return block.finish();
                },
              });
              context.loadBytes('code', new Uint8Array([1, 0]));
            }
            return {
              sync(value) {
                for (const [name, messages] of Object.entries(value.outputs))
                  for (const entry of messages as readonly { time: number; value: unknown }[])
                    outputs.push({ name, time: entry.time, value: entry.value });
              },
              dispose: () => registration?.dispose(),
            };
          },
        },
      ]);
      const board = createBoard(
        library,
        { instances: [{ id: 'dev', type: id }], nets: [] },
        batch ? { batchExecution: true } : {},
      );
      const instance = (board as unknown as { instances: readonly Instance[] }).instances[0]!;
      const internal = board as unknown as { waitingJits: Set<unknown> };
      const read = countEvents(board);
      board.runUntil(50);
      const before = read();
      const parkedBefore = internal.waitingJits.size;
      if (jit) instance.host.write('gate', 1);
      board.runUntil(320);
      const total = read();
      const result = {
        outputs,
        cursor: instance.states.get('cursor'),
        before,
        after: { pushes: total.pushes - before.pushes, pops: total.pops - before.pops },
        parkedBefore,
        parkedAfter: internal.waitingJits.size,
      };
      board.dispose();
      return result;
    }

    const control = waitingProcess(false, false);
    const parked = waitingProcess(true, true);
    expect(parked.before.pushes).toBeLessThan(control.before.pushes);
    expect(parked.before.pushes).toBeGreaterThan(0);
    expect(parked.parkedBefore).toBe(1);
    expect(control.parkedBefore).toBe(0);
    expect(parked.after.pushes).toBeLessThan(control.after.pushes / 2);
    expect(parked.after.pops).toBeLessThan(control.after.pops / 2);
    expect(parked.parkedAfter).toBe(0);
    expect(parked.outputs).toEqual(control.outputs);
    expect(parked.outputs).toEqual([{ name: 'done', time: 320, value: 32 }]);
    expect(parked.cursor).toBe(32);
  });

  it('folds a registered on-process driven by input and preserves coalesced activation', () => {
    interface OnResult {
      readonly outputs: readonly Collected[];
      readonly runs: unknown;
      readonly cursor: unknown;
      readonly batches: number;
      readonly pushes: number;
      readonly pops: number;
    }
    function onProcess(batch: boolean): OnResult {
      const id = `ProcessBatchOn${serial++}`;
      const builder = createDeviceBuilder({ name: id });
      const outputs: Collected[] = [];
      builder.memory({ name: 'dst', length: 16 });
      builder.state({ name: 'cursor', type: types.number, initial: 0 });
      builder.state({ name: 'signal', type: types.number, initial: 0 });
      builder.state({ name: 'runs', type: types.number, initial: 0 });
      builder.channel({ name: 'control', direction: 'input', type: types.number, capacity: 4 });
      builder.channel({ name: 'done', direction: 'output', type: types.number, capacity: 4 });
      builder.start((body) => {
        body.loop((step) => step.writeState('signal', step.receive('control', types.number)));
      });
      builder.on({ name: 'worker', sourcePath: ['signal'] }, (body) => {
        body.writeState(
          'runs',
          body.add(body.readState('runs', types.number), body.constant(types.number, 1)),
        );
        body.writeState('cursor', body.constant(types.number, 0));
        body.while(
          (test) =>
            test.lessThan(test.readState('cursor', types.number), test.constant(types.number, 8)),
          (step) => {
            const cursor = step.readState('cursor', types.number);
            step.store8('dst', cursor, step.constant(types.number, 42));
            step.writeState('cursor', step.add(cursor, step.constant(types.number, 1)));
            step.wait(step.constant(types.number, STEP));
          },
        );
        body.send('done', body.readState('runs', types.number));
      });
      const library = createDeviceLibrary([
        {
          id,
          model: builder.finish(),
          create: (context) => {
            context.registerProcessBatch({ process: { kind: 'on', name: 'worker' }, loop: 0 });
            return {
              sync(value) {
                for (const [name, messages] of Object.entries(value.outputs))
                  for (const entry of messages as readonly { time: number; value: unknown }[])
                    outputs.push({ name, time: entry.time, value: entry.value });
              },
              dispose() {},
            };
          },
        },
      ]);
      const board = createBoard(
        library,
        { instances: [{ id: 'dev', type: id }], nets: [] },
        batch ? { batchExecution: true } : {},
      );
      const instance = (board as unknown as { instances: readonly Instance[] }).instances[0]!;
      const inputs = instance.inputs() as {
        control: { send(value: unknown): void };
      };
      const read = countEvents(board);
      inputs.control.send(5);
      board.runUntil(0);
      // Two more signals arrive while the worker is waiting for its next ticks slot. They
      // coalesce into one pending activation instead of accumulating a third run.
      inputs.control.send(6);
      inputs.control.send(7);
      board.runUntil(160);
      const counters = read();
      const result = {
        outputs,
        runs: instance.states.get('runs'),
        cursor: instance.states.get('cursor'),
        batches: processBatches(instance).length,
        pushes: counters.pushes,
        pops: counters.pops,
      };
      board.dispose();
      return result;
    }

    const off = onProcess(false);
    const on = onProcess(true);
    expect(on.outputs).toEqual(off.outputs);
    expect(on.outputs).toEqual([
      { name: 'done', time: 80, value: 1 },
      { name: 'done', time: 160, value: 2 },
    ]);
    expect(on.runs).toBe(2);
    expect(on.cursor).toBe(8);
    expect(on.batches).toBe(1);
    expect(off.batches).toBe(0);
    // A named on-process reaches the same fold path, with real queue reduction.
    expect(on.pushes).toBeGreaterThan(0);
    expect(on.pushes).toBeLessThan(off.pushes / 2);
    expect(on.pops).toBeLessThan(off.pops / 2);
  });

  it('rechecks dynamic code ownership after registration', () => {
    function codeOwned(batch: boolean): {
      outputs: readonly Collected[];
      bytes: Uint8Array | undefined;
      pushes: number;
      pops: number;
    } {
      const id = `ProcessBatchCode${serial++}`;
      const builder = createDeviceBuilder({ name: id });
      const outputs: Collected[] = [];
      builder.memory({ name: 'dst', length: 16 });
      builder.state({ name: 'cursor', type: types.number, initial: 0 });
      builder.state({ name: 'pc', type: types.number, initial: 0 });
      builder.channel({ name: 'done', direction: 'output', type: types.number, capacity: 4 });
      builder.start((body) => {
        body.while(
          (test) =>
            test.lessThan(test.readState('cursor', types.number), test.constant(types.number, 4)),
          (step) => {
            const cursor = step.readState('cursor', types.number);
            step.store8('dst', cursor, step.constant(types.number, 42));
            step.writeState('cursor', step.add(cursor, step.constant(types.number, 1)));
            step.wait(step.constant(types.number, STEP));
          },
        );
        body.send('done', body.readState('cursor', types.number));
      });
      const library = createDeviceLibrary([
        {
          id,
          model: builder.finish(),
          create: (context) => {
            // Register first, then make the destination a code memory in the same factory.
            context.registerProcessBatch({ process: { kind: 'start', index: 0 }, loop: 0 });
            const jit = context.attachJit({
              entry: 'cpu',
              code: 'dst',
              pc: 'pc',
              translate: (input: JitTranslateInput, block: JitBlockBuilder) => {
                block.instruction({ pc: input.pc, nextPc: input.pc }, (body) => body.stop());
                return block.finish();
              },
            });
            return {
              sync(value) {
                for (const [name, messages] of Object.entries(value.outputs))
                  for (const entry of messages as readonly { time: number; value: unknown }[])
                    outputs.push({ name, time: entry.time, value: entry.value });
              },
              dispose: () => jit.dispose(),
            };
          },
        },
      ]);
      const board = createBoard(
        library,
        { instances: [{ id: 'dev', type: id }], nets: [] },
        batch ? { batchExecution: true } : {},
      );
      const instance = (board as unknown as { instances: readonly Instance[] }).instances[0]!;
      const read = countEvents(board);
      board.runUntil(100);
      const counters = read();
      const result = {
        outputs,
        bytes: instance.memories.get('dst'),
        pushes: counters.pushes,
        pops: counters.pops,
      };
      board.dispose();
      return result;
    }
    const off = codeOwned(false);
    const on = codeOwned(true);
    expect(on.outputs).toEqual(off.outputs);
    expect(on.outputs).toEqual([{ name: 'done', time: 40, value: 4 }]);
    expect(on.bytes).toEqual(off.bytes);
    expect(on.bytes!.slice(0, 4)).toEqual(new Uint8Array([42, 42, 42, 42]));
    // The destination became code after registration, so every admission must decline.
    expect(on.pushes).toBe(off.pushes);
    expect(on.pops).toBe(off.pops);
  });

  it('keeps the committed prefix and fault time when a later round fails', () => {
    function failing(batch: boolean): {
      error: { code?: string; diagnostic?: { time?: number } };
      cursor: unknown;
      bytes: Uint8Array | undefined;
      pushes: number;
      pops: number;
    } {
      const harness = createHarness({
        effect: 'fill',
        batch,
        limit: 400,
        memoryLength: 300,
      });
      const queue = (
        harness.board as unknown as {
          events: { push(time: number, value: () => void): void };
        }
      ).events;
      for (let time = 100; time <= 4000; time += 100) queue.push(time, () => {});
      const read = countEvents(harness.board);
      let error: { code?: string; diagnostic?: { time?: number } } = {};
      try {
        harness.board.runUntil(4000);
      } catch (cause) {
        error = cause as typeof error;
      }
      const counters = read();
      const result = {
        error,
        cursor: harness.instance.states.get('cursor'),
        bytes: harness.instance.memories.get('dst'),
        pushes: counters.pushes,
        pops: counters.pops,
      };
      harness.dispose();
      return result;
    }
    const off = failing(false);
    const on = failing(true);
    expect(on.error.code).toBe(off.error.code);
    expect(on.error.diagnostic?.time).toBe(off.error.diagnostic?.time);
    expect(on.cursor).toBe(off.cursor);
    expect(on.cursor).toBe(300);
    expect(on.bytes).toEqual(off.bytes);
    expect(on.bytes).toEqual(new Uint8Array(300).fill(42));
    // The valid prefix was folded before the ordinary failing round.
    expect(on.pushes).toBeLessThan(off.pushes / 2);
    expect(on.pops).toBeLessThan(off.pops / 2);
  });
});

describe('process batch registration', () => {
  function registrationFailure(
    registration: unknown,
    options: { readonly batch?: boolean; readonly duplicate?: boolean } = {},
  ): unknown {
    const id = `ProcessBatchRegistration${serial++}`;
    let failure: unknown;
    const library = createDeviceLibrary([
      {
        id,
        model: model(4, {}),
        create: (context) => {
          try {
            context.registerProcessBatch(registration as ProcessBatchRegistration);
            if (options.duplicate === true)
              context.registerProcessBatch(registration as ProcessBatchRegistration);
          } catch (cause) {
            failure = cause;
          }
          return { sync() {}, dispose() {} };
        },
      },
    ]);
    const board = createBoard(
      library,
      { instances: [{ id: 'dev', type: id }], nets: [] },
      options.batch === true ? { batchExecution: true } : {},
    );
    const instance = (board as unknown as { instances: readonly Instance[] }).instances[0]!;
    try {
      expect(failure).toBeDefined();
      // A rejected registration never leaves a partial binding behind.
      expect(processBatches(instance)).toHaveLength(options.duplicate === true ? 1 : 0);
    } finally {
      board.dispose();
    }
    return failure;
  }

  function hasDiagnostic(value: unknown, code: string): boolean {
    let error = value as { code?: string; diagnostic?: { cause?: unknown } } | undefined;
    while (error !== undefined) {
      if (error.code === code) return true;
      const cause = error.diagnostic?.cause;
      error = cause as typeof error;
    }
    return false;
  }

  it.each([
    [{ process: { kind: 'start', index: 0 }, loop: 0, extra: 1 }, 'unknown field'],
    [{ process: { kind: 'start', index: 0 }, loop: 0, stopBefore: undefined }, 'undefined'],
    [{ process: { kind: 'start', index: 9 }, loop: 0 }, 'start index'],
    [{ process: { kind: 'on', name: 'missing' }, loop: 0 }, 'unknown on'],
    [{ process: { kind: 'on', name: '' }, loop: 0 }, 'empty name'],
    [{ process: { kind: 'start', index: 0 }, loop: 1 }, 'loop ordinal'],
    [{ process: { kind: 'start', index: 0 }, loop: -1 }, 'negative loop'],
    [{ process: { kind: 'start', index: 0 }, loop: 0, stopBefore: 'missing' }, 'unknown state'],
    [{ process: { kind: 'start', index: 0 }, loop: 0, stopBefore: 'flag' }, 'non-number state'],
    [{ process: { kind: 'start', index: 0 }, loop: 0, stopBefore: '' }, 'empty stop'],
    [{ process: { kind: 'start' }, loop: 0 }, 'missing index'],
    [{ process: { kind: 'start', index: 0, name: 'x' }, loop: 0 }, 'foreign field'],
    [{ process: undefined, loop: 0 }, 'undefined process'],
  ])('rejects %o (%s) with INVALID_BINDING', (registration, label) => {
    void label;
    const failure = registrationFailure(registration);
    expect(hasDiagnostic(failure, 'INVALID_BINDING')).toBe(true);
  });

  it('validates the same shape on a disabled board', () => {
    const failure = registrationFailure({
      process: { kind: 'start', index: 0 },
      loop: 5,
    });
    expect(hasDiagnostic(failure, 'INVALID_BINDING')).toBe(true);
  });

  it('rejects a duplicate active process/loop pair', () => {
    const failure = registrationFailure(
      { process: { kind: 'start', index: 0 }, loop: 0 },
      { batch: true, duplicate: true },
    );
    expect(hasDiagnostic(failure, 'INVALID_BINDING')).toBe(true);
  });

  it('frees a disposed registration and is idempotent', () => {
    const id = `ProcessBatchLifecycle${serial++}`;
    let first: { dispose(): void } | undefined;
    let second: { dispose(): void } | undefined;
    let failure: unknown;
    const library = createDeviceLibrary([
      {
        id,
        model: model(4, {}),
        create: (context) => {
          first = context.registerProcessBatch({ process: { kind: 'start', index: 0 }, loop: 0 });
          first!.dispose();
          first!.dispose();
          try {
            second = context.registerProcessBatch({
              process: { kind: 'start', index: 0 },
              loop: 0,
            });
          } catch (cause) {
            failure = cause;
          }
          return { sync() {}, dispose() {} };
        },
      },
    ]);
    const board = createBoard(
      library,
      { instances: [{ id: 'dev', type: id }], nets: [] },
      { batchExecution: true },
    );
    const instance = (board as unknown as { instances: readonly Instance[] }).instances[0]!;
    try {
      expect(failure).toBeUndefined();
      expect(processBatches(instance)).toHaveLength(1);
      const read = countEvents(board);
      // Reach a live ticks continuation on the opt-in machine, then retire the binding.
      board.runUntil(10);
      const suspended = read();
      expect(instance.states.get('cursor')).toBe(2);
      expect(instance.memories.get('dst')!.slice(0, 4)).toEqual(new Uint8Array([42, 42, 0, 0]));
      second!.dispose();
      second!.dispose();
      expect(processBatches(instance)).toHaveLength(0);
      // Continue the same suspended frame on the ordinary path through real wakes.
      board.runUntil(40);
      const finished = read();
      expect(instance.states.get('cursor')).toBe(4);
      expect(instance.memories.get('dst')!.slice(0, 4)).toEqual(new Uint8Array([42, 42, 42, 42]));
      expect(finished.pushes - suspended.pushes).toBe(2);
      expect(finished.pops - suspended.pops).toBe(3);
    } finally {
      board.dispose();
    }
  });

  it('snapshots registration per instance', () => {
    const id = `ProcessBatchInstances${serial++}`;
    const library = createDeviceLibrary([
      {
        id,
        model: model(4, {}),
        create: (context) => {
          if (context.props.batched === true)
            context.registerProcessBatch({ process: { kind: 'start', index: 0 }, loop: 0 });
          return { sync() {}, dispose() {} };
        },
      },
    ]);
    const board = createBoard(
      library,
      {
        instances: [
          { id: 'on', type: id, props: { batched: true } },
          { id: 'off', type: id, props: { batched: false } },
        ],
        nets: [],
      },
      { batchExecution: true },
    );
    const instances = (board as unknown as { instances: readonly Instance[] }).instances;
    try {
      expect(processBatches(instances[0]!)).toHaveLength(1);
      expect(processBatches(instances[1]!)).toHaveLength(0);
    } finally {
      board.dispose();
    }
  });

  it('BurstProcessPlan executes multi-phase scanline waveform loops with near-zero heap churn and exact precise parity', () => {
    const PIXELS = 128;
    const HALF_PS = 50;

    const txB = createDeviceBuilder({ name: `WaveformScanlineTx${serial++}` });
    txB.memory({ name: 'frame', length: PIXELS });
    txB.state({ name: 'col', type: types.number, initial: 0 });
    txB.pin({ name: 'VDD' });
    txB.pin({ name: 'GND' });
    txB.pin({ name: 'PCLK', low: 0.8, high: 2.0 });
    txB.pin({ name: 'D0', low: 0.8, high: 2.0 });
    txB.pin({ name: 'D1', low: 0.8, high: 2.0 });
    txB.pin({ name: 'UNUSED', low: 0.8, high: 2.0 });
    txB.start((body) => {
      const hi = body.resistor('VDD', body.constant(types.number, 25));
      const lo = body.resistor('GND', body.constant(types.number, 25));
      body.while(
        (t) => t.lessThan(t.readState('col', types.number), t.constant(types.number, PIXELS)),
        (step) => {
          const col = step.readState('col', types.number);
          const px = step.load8('frame', col);
          const d0Intent = step.select(
            types.intent,
            step.notEqual(
              types.number,
              step.bitAnd(px, step.constant(types.number, 1)),
              step.constant(types.number, 0),
            ),
            () => hi,
            () => lo,
          );
          const d1Intent = step.select(
            types.intent,
            step.notEqual(
              types.number,
              step.bitAnd(px, step.constant(types.number, 2)),
              step.constant(types.number, 0),
            ),
            () => hi,
            () => lo,
          );
          step.writeIntent('D0', d0Intent);
          step.writeIntent('D1', d1Intent);
          step.writeIntent('UNUSED', d0Intent);
          step.writeIntent('PCLK', lo);
          step.wait(step.constant(types.number, HALF_PS));
          step.writeIntent('PCLK', hi);
          step.writeState('col', step.add(col, step.constant(types.number, 1)));
          step.wait(step.constant(types.number, HALF_PS));
        },
      );
    });
    const txModel = txB.finish();

    const rxB = createDeviceBuilder({ name: `WaveformScanlineRx${serial++}` });
    rxB.pin({ name: 'PCLK', low: 0.8, high: 2.0 });
    rxB.pin({ name: 'D0', low: 0.8, high: 2.0 });
    rxB.pin({ name: 'D1', low: 0.8, high: 2.0 });
    rxB.memory({ name: 'captured', length: PIXELS });
    rxB.state({ name: 'count', type: types.number, initial: 0 });
    rxB.state({ name: 'lastEdgeTime', type: types.number, initial: -1 });
    rxB.reaction(
      {
        name: 'onPclk',
        sourcePath: ['PCLK', 'sample', 'level'],
        sourceType: types.logic,
        previous: 'prev',
        current: 'curr',
        captures: [],
      },
      {},
      (b, { previous, current }) => {
        b.if(
          b.and(b.equal(types.logic, previous, types.logic.members.low), (r) =>
            r.equal(types.logic, current, types.logic.members.high),
          ),
          (rising) => {
            const b0 = rising.select(
              types.number,
              rising.equal(
                types.logic,
                rising.field(rising.readSample('D0'), 'level'),
                types.logic.members.high,
              ),
              (t) => t.constant(types.number, 1),
              (f) => f.constant(types.number, 0),
            );
            const b1 = rising.select(
              types.number,
              rising.equal(
                types.logic,
                rising.field(rising.readSample('D1'), 'level'),
                types.logic.members.high,
              ),
              (t) => t.constant(types.number, 2),
              (f) => f.constant(types.number, 0),
            );
            const idx = rising.readState('count', types.number);
            rising.store8('captured', idx, rising.bitOr(b0, b1));
            rising.writeState('count', rising.add(idx, rising.constant(types.number, 1)));
            rising.writeState('lastEdgeTime', rising.now());
          },
        );
      },
    );
    const rxModel = rxB.finish();

    const frame = new Uint8Array(PIXELS);
    for (let i = 0; i < PIXELS; i++) frame[i] = (i * 3 + 1) & 3;

    const runMode = (execution: 'precise' | 'throughput') => {
      const lib = createDeviceLibrary([
        { id: 'tx', model: txModel, create: () => ({ sync() {}, dispose() {} }) },
        { id: 'rx', model: rxModel, create: () => ({ sync() {}, dispose() {} }) },
      ]);
      const board = createBoard(
        lib,
        {
          instances: [
            { id: 'tx', type: 'tx' },
            { id: 'rx', type: 'rx' },
          ],
          nets: [
            { id: 'vdd', voltage: 3.3, pins: [{ instance: 'tx', pin: 'VDD' }] },
            { id: 'gnd', voltage: 0, pins: [{ instance: 'tx', pin: 'GND' }] },
            {
              id: 'pclk',
              pins: [
                { instance: 'tx', pin: 'PCLK' },
                { instance: 'rx', pin: 'PCLK' },
              ],
            },
            {
              id: 'd0',
              pins: [
                { instance: 'tx', pin: 'D0' },
                { instance: 'rx', pin: 'D0' },
              ],
            },
            {
              id: 'd1',
              pins: [
                { instance: 'tx', pin: 'D1' },
                { instance: 'rx', pin: 'D1' },
              ],
            },
          ],
        },
        { execution },
      );
      const instances = (board as unknown as { instances: readonly Instance[] }).instances;
      instances[0]!.memories.get('frame')!.set(frame);
      const readCounters = countEvents(board);
      // Also test external event preemption mid-scanline (at t = 3250 ps)
      const queue = (
        board as unknown as {
          events: { push(time: number, value: () => void): void };
        }
      ).events;
      let externalAt = -1;
      queue.push(3250, () => {
        externalAt = board.time;
      });
      board.runUntil(PIXELS * HALF_PS * 2 + 100);
      const counters = readCounters();
      const captured = new Uint8Array(instances[1]!.memories.get('captured')!);
      const count = instances[1]!.states.get('count') as number;
      const lastEdgeTime = instances[1]!.states.get('lastEdgeTime') as number;
      const report = (
        board as unknown as Record<symbol, () => { burstEntries: number; burstSteps: number }>
      )[Symbol.for('mica-js.simulator/processes')]!();
      board.dispose();
      return { counters, captured, count, lastEdgeTime, externalAt, report };
    };

    const precise = runMode('precise');
    const burst = runMode('throughput');

    expect(precise.count).toBe(PIXELS);
    expect([...precise.captured]).toEqual([...frame]);
    expect(burst.count).toBe(PIXELS);
    expect([...burst.captured]).toEqual([...frame]);
    expect(burst.lastEdgeTime).toBe(precise.lastEdgeTime);
    expect(burst.externalAt).toBe(3250);
    expect(precise.externalAt).toBe(3250);
    // BurstProcessPlan eliminates >95% of scheduler heap pushes/pops (only ~2 bursts around externalAt)!
    expect(burst.report.burstEntries).toBeGreaterThanOrEqual(2);
    expect(burst.report.burstSteps).toBeGreaterThanOrEqual(PIXELS * 2 - 4);
    expect(burst.counters.pushes).toBeLessThan(precise.counters.pushes / 20);
    expect(burst.counters.pops).toBeLessThan(precise.counters.pops / 20);
  });
});
