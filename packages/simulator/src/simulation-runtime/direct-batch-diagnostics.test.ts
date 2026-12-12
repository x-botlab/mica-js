import { createDeviceBuilder, types } from '@mica-js/device-model';
import { describe, expect, it } from 'vitest';
import { createBoard, createDeviceLibrary } from '../runtime';
import type { BoardOptions, JitRegistration, JitTranslate } from '../types';

function diagnosticBoard(
  options: BoardOptions,
  count: number,
  configure?: (attach: () => JitRegistration, index: number) => void,
  translate: JitTranslate = (input, block) => {
    block.instruction({ pc: input.pc, nextPc: 1 - input.pc }, (b) => {
      b.send('starts', b.constant(types.number, input.pc));
      b.elapse(3);
      b.send('finishes', b.constant(types.number, input.pc));
    });
    return block.finish();
  },
) {
  const builder = createDeviceBuilder({ name: 'Diagnostics' });
  builder.memory({ name: 'code', length: 2 });
  builder.state({ name: 'pc', type: types.number, initial: 0 });
  for (const name of ['starts', 'finishes'])
    builder.channel({ name, direction: 'output', type: types.number, capacity: 8 });
  const records = Array.from({ length: count }, () => ({ starts: 0, finishes: 0 }));
  let nextIndex = 0;
  const library = createDeviceLibrary([
    {
      id: 'cpu',
      model: builder.finish(),
      create(context) {
        const record = records[nextIndex]!;
        const attach = () => context.attachJit({ entry: 'cpu', code: 'code', pc: 'pc', translate });
        if (configure === undefined) attach();
        else configure(attach, nextIndex);
        nextIndex++;
        return {
          sync(batch) {
            record.starts += (batch.outputs as { starts?: readonly unknown[] }).starts?.length ?? 0;
            record.finishes +=
              (batch.outputs as { finishes?: readonly unknown[] }).finishes?.length ?? 0;
          },
          dispose() {},
        };
      },
    },
  ]);
  const instances = records.map((_, index) => ({ id: `cpu-${index}`, type: 'cpu' }));
  const board = createBoard(library, { instances, nets: [] }, options);
  return { board, records };
}

describe('Direct batch diagnostic lifecycle', () => {
  it('reports only current registrations and keeps identical names on different instances', () => {
    const registrations: JitRegistration[] = [];
    const { board } = diagnosticBoard({ directBatchDiagnostics: true }, 2, (attach, index) => {
      if (index === 0) attach().dispose();
      registrations.push(attach());
    });
    try {
      const before = board.readDirectBatchStats()!;
      const keys = (rows: typeof before) =>
        rows.map(({ instanceId, entry }) => [instanceId, entry]);
      expect(keys(before)).toEqual([
        ['cpu-0', 'cpu'],
        ['cpu-1', 'cpu'],
      ]);

      registrations[0]!.dispose();
      registrations[0]!.dispose();
      expect(keys(board.readDirectBatchStats()!)).toEqual([['cpu-1', 'cpu']]);
      registrations[1]!.dispose();
      expect(board.readDirectBatchStats()).toEqual([]);
      expect(keys(before)).toEqual([
        ['cpu-0', 'cpu'],
        ['cpu-1', 'cpu'],
      ]);
    } finally {
      board.dispose();
    }
    expect(() => board.readDirectBatchStats()).toThrowError(
      expect.objectContaining({ code: 'OBJECT_DISPOSED' }),
    );
  });

  it.each([
    ['precise', 1],
    ['throughput', 2],
  ] as const)('counts %s interpreter starts with %i JIT registrations', (execution, count) => {
    const { board, records } = diagnosticBoard({ execution, directBatchDiagnostics: true }, count);
    const unmeasured = diagnosticBoard({ execution }, count);
    try {
      for (const [target, starts, finishes] of [
        [1, 1, 0],
        [4, 2, 1],
        [4, 2, 1],
        [7, 3, 2],
      ] as const) {
        board.runUntil(target);
        unmeasured.board.runUntil(target);
        expect(unmeasured.board.readDirectBatchStats()).toBeUndefined();
        expect(records).toEqual(unmeasured.records);
        expect(records).toEqual(Array.from({ length: count }, () => ({ starts, finishes })));
        expect(
          board
            .readDirectBatchStats()!
            .map(({ directGenericInstructions, directCalls }) => [
              directGenericInstructions,
              directCalls,
            ]),
        ).toEqual(Array.from({ length: count }, () => [starts, 0]));
      }
    } finally {
      board.dispose();
      unmeasured.board.dispose();
    }
  });

  it('retains a stopped registration and exposes a faulted board without counting failed translations', () => {
    const { board: stopped } = diagnosticBoard(
      { execution: 'precise', directBatchDiagnostics: true },
      1,
      undefined,
      (input, block) => {
        block.instruction({ pc: input.pc, nextPc: input.pc }, (b) => b.stop());
        return block.finish();
      },
    );
    const { board: faulted } = diagnosticBoard(
      { directBatchDiagnostics: true },
      1,
      undefined,
      () => {
        throw new Error('translation fixture');
      },
    );
    try {
      stopped.runUntil(10);
      expect(stopped.readDirectBatchStats()).toMatchObject([
        { entry: 'cpu', directGenericInstructions: 1 },
      ]);
      expect(() => faulted.runUntil(10)).toThrowError(
        expect.objectContaining({ code: 'JIT_FAILED' }),
      );
      expect(faulted.status).toBe('faulted');
      expect(faulted.readDirectBatchStats()).toMatchObject([
        { entry: 'cpu', directGenericInstructions: 0 },
      ]);
    } finally {
      stopped.dispose();
      faulted.dispose();
    }
  });
});
