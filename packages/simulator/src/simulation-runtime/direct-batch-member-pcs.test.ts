import { createDeviceBuilder, types } from '@mica-js/device-model';
import { expect, it } from 'vitest';
import { createBoard, createDeviceLibrary } from '../runtime';
import type { DeviceDebugAccess, JitTranslate } from '../types';

it('binds a shared Direct summary to each mark’s captured member order and rejects wrong counts', () => {
  const { number } = types;
  const length = 8;
  const stepPs = 10;
  const device = createDeviceBuilder({ name: 'DirectBatchMemberPcs' });
  device.memory({ name: 'code', length });
  device.state({ name: 'pc', type: number, initial: 0 });
  device.state({ name: 'score', type: number, initial: 0 });
  const result = device.record({
    name: 'Updates',
    fields: { nextAtPs: number, nextPc: number, instructions: number, score: number },
  });
  device.pureFn(
    {
      name: 'summarize',
      params: ['nowPs', 'endExclusivePs', 'entryPc', 'first', 'second'].map((name) => ({
        name,
        type: number,
      })),
      returns: types.optional(result),
    },
    (body, { nowPs, endExclusivePs, first, second }) => {
      const nextAtPs = body.add(nowPs!, 2 * stepPs);
      body.if(body.greaterThanOrEqual(nextAtPs, endExclusivePs!), (late) => late.returnValue(null));
      body.returnValue(
        body.optional(
          body.record(result, {
            nextAtPs,
            nextPc: body.remainder(body.add(body.max(first!, second!), 1), length),
            instructions: body.constant(number, 2),
            score: body.add(
              body.readState('score', number),
              body.add(body.multiply(first!, 10), second!),
            ),
          }),
        ),
      );
    },
  );
  const translate: JitTranslate = (input, block) => {
    const summarize = 'summarize';
    input.markDirectBatch?.({ pc: 0, members: [0], summarize });
    const members = [3, 2];
    input.markDirectBatch?.({ pc: 2, members, summarize });
    members.reverse(); // The host must keep the order captured during the callback.
    input.markDirectBatch?.({ pc: 4, members: [4, 5], summarize });
    input.markDirectBatch?.({ pc: 6, members: [6, 7, 0], summarize });
    const increments = [0, 10, 0, 32, 0, 45, 0, 76];
    for (let pc = 0; pc < length; pc++) {
      const increment = increments[pc]!;
      block.instruction({ pc, nextPc: (pc + 1) % length }, (body) => {
        if (increment !== 0)
          body.writeState('score', body.add(body.readState('score', number), increment));
        body.elapse(stepPs);
      });
    }
    return block.finish();
  };
  const model = device.finish();
  const setup = (batchExecution: boolean) => {
    let debug: DeviceDebugAccess;
    const board = createBoard(
      createDeviceLibrary([
        {
          id: 'cpu',
          model,
          create(context) {
            debug = context.debug;
            const jit = context.attachJit({ entry: 'cpu', code: 'code', pc: 'pc', translate });
            return { sync() {}, dispose: () => jit.dispose() };
          },
        },
      ]),
      { instances: [{ id: 'cpu', type: 'cpu' }], nets: [] },
      { batchExecution, directBatchDiagnostics: true },
    );
    return { board, read: () => [debug.readState('pc'), debug.readState('score')] };
  };
  const candidate = setup(true);
  const reference = setup(false);
  try {
    for (const time of [835, 856, 876, 2_001, 20_015]) {
      candidate.board.runUntil(time);
      reference.board.runUntil(time);
      expect(candidate.read()).toEqual(reference.read());
    }
    const entries = candidate.board.readDirectBatchStats()![0]!.entries;
    for (const pc of [2, 4])
      expect(entries.find((entry) => entry.pc === pc)?.hits).toBeGreaterThan(0);
    for (const pc of [0, 6]) {
      const entry = entries.find((item) => item.pc === pc)!;
      expect(entry.attempts).toBe(0);
      expect(entry.declined.binding.unsupportedSummary).toBe(1);
    }
  } finally {
    candidate.board.dispose();
    reference.board.dispose();
  }
});
