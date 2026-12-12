import { createDeviceBuilder, types } from '@mica-js/device-model';
import { describe, expect, it } from 'vitest';
import { createBoard, createDeviceLibrary } from '../runtime';
import type { Instance } from '../runtime/instance';
import { readDirectBatchStats } from '../runtime/jit';
import type { JitTranslate } from '../types';

type Scenario = 'continuation' | 'observer' | 'invalidTime' | 'replacedMember';

function setup(scenario: Scenario, batchExecution: boolean, cpuQuantum = 1000) {
  const { number, bool } = types;
  const device = createDeviceBuilder({ name: 'DirectBatchGuards' });
  device.memory({ name: 'code', length: 8 });
  for (const name of ['pc', 'count', 'scratch']) device.state({ name, type: number, initial: 0 });
  device.state({ name: 'detour', type: bool, initial: false });
  const values: [number, unknown][] = [];
  if (scenario === 'observer') {
    device.channel({ name: 'scratchChange', type: number, direction: 'output', capacity: 64 });
    device.on({ name: 'observeScratch', sourcePath: ['scratch'] }, (body) => {
      body.send('scratchChange', body.readState('scratch', number));
    });
  }
  if (scenario === 'replacedMember') {
    device.start((body) => {
      body.wait(31);
      body.writeState('detour', true);
    });
  }
  const result = device.record({
    name: 'Updates',
    fields: { nextAtPs: number, nextPc: number, instructions: number, count: number },
  });
  device.pureFn(
    {
      name: 'summarize',
      params: [
        { name: 'nowPs', type: number },
        { name: 'endExclusivePs', type: number },
        { name: 'entryPc', type: number },
      ],
      returns: types.optional(result),
    },
    (body, { nowPs, endExclusivePs }) => {
      const nextAtPs =
        scenario === 'invalidTime' ? endExclusivePs! : body.add(nowPs!, body.constant(number, 10));
      if (scenario === 'replacedMember')
        body.if(body.readState('detour', bool), (detour) => {
          detour.returnValue(null);
        });
      if (scenario !== 'invalidTime')
        body.if(body.greaterThanOrEqual(nextAtPs, endExclusivePs!), (late) => {
          late.returnValue(null);
        });
      const instructions = scenario === 'replacedMember' ? 2 : 1;
      body.returnValue(
        body.optional(
          body.record(result, {
            nextAtPs,
            nextPc: body.constant(number, 0),
            instructions: body.constant(number, instructions),
            count: body.add(body.readState('count', number), body.constant(number, instructions)),
          }),
        ),
      );
    },
  );
  const translate: JitTranslate = (input, block) => {
    if (scenario === 'replacedMember') {
      if (input.pc === 0) {
        input.markDirectBatch?.({ pc: 0, members: [0, 1], summarize: 'summarize' });
        block.instruction({ pc: 0, nextPc: 1 }, (body) => {
          body.if(body.readState('detour', bool), (detour) => {
            detour.redirect(detour.constant(number, 2), detour.constant(number, 0));
          });
          body.writeState(
            'count',
            body.add(body.readState('count', number), body.constant(number, 1)),
          );
          body.elapse(5);
        });
      } else if (input.pc === 2) {
        block.instruction({ pc: 2, nextPc: 1 }, (body) => {
          body.writeState('detour', false);
          body.elapse(1);
        });
      }
      block.instruction({ pc: 1, nextPc: 0 }, (body) => {
        body.writeState(
          'count',
          body.add(body.readState('count', number), body.constant(number, input.pc === 2 ? 10 : 1)),
        );
        body.elapse(5);
      });
    } else {
      input.markDirectBatch?.({
        pc: 0,
        members: [0],
        summarize: 'summarize',
        transientWrites: ['scratch'],
      });
      block.instruction({ pc: 0, nextPc: 0 }, (body) => {
        body.writeState('scratch', 1);
        body.elapse(10);
        body.writeState('scratch', 0);
        body.writeState(
          'count',
          body.add(body.readState('count', number), body.constant(number, 1)),
        );
      });
    }
    return block.finish();
  };
  const board = createBoard(
    createDeviceLibrary([
      {
        id: 'dut',
        model: device.finish(),
        create(context) {
          const registration = context.attachJit({
            entry: 'cpu',
            code: 'code',
            pc: 'pc',
            translate,
          });
          return {
            sync(batch) {
              for (const message of batch.outputs.scratchChange ?? [])
                values.push([message.time, message.value]);
            },
            dispose: () => registration.dispose(),
          };
        },
      },
    ]),
    { instances: [{ id: 'dut', type: 'dut' }], nets: [] },
    { batchExecution, cpuQuantum },
  );
  const instance = (board as unknown as { instances: readonly Instance[] }).instances[0]!;
  return {
    board,
    values,
    stats: () => readDirectBatchStats(instance.jits[0]!)!,
    snapshot: () => [
      board.time,
      ...['pc', 'count', 'scratch', 'detour'].map((name) => instance.states.get(name)),
    ],
  };
}

function compare(
  scenario: Scenario,
  run: (advance: (at: number) => void, enabled: ReturnType<typeof setup>) => void,
  cpuQuantum?: number,
) {
  const enabled = setup(scenario, true, cpuQuantum);
  const reference = setup(scenario, false, cpuQuantum);
  try {
    run((at) => {
      enabled.board.runUntil(at);
      reference.board.runUntil(at);
      expect(enabled.snapshot()).toEqual(reference.snapshot());
      expect(enabled.values).toEqual(reference.values);
    }, enabled);
  } finally {
    enabled.board.dispose();
    reference.board.dispose();
  }
}

describe('Direct batch guard and continuation boundaries', () => {
  it.each([3, 1000])('keeps an in-flight suffix with a quantum of %d ps', (cpuQuantum) => {
    compare(
      'continuation',
      (advance, enabled) => {
        for (const at of [3, 9, 10, 10, 11, 19, 20, 21, 59]) advance(at);
        expect(enabled.snapshot().slice(0, 4)).toEqual([59, 0, 5, 1]);
        expect(enabled.stats().attempts).toBeGreaterThan(0);
        if (cpuQuantum === 3) expect(enabled.stats().hits).toBe(0);
        else expect(enabled.stats().hits).toBeGreaterThan(0);
      },
      cpuQuantum,
    );
  });

  it('guards an observed transient state that is absent from the result', () => {
    compare('observer', (advance, enabled) => {
      for (const at of [9, 10, 11, 40]) advance(at);
      expect(enabled.values.length).toBeGreaterThan(0);
      expect(enabled.stats().hits).toBe(0);
      expect(enabled.stats().declined.resource).toBeGreaterThan(0);
    });
  });

  it('declines a result at the exclusive cutoff before writing scratch or state', () => {
    compare('invalidTime', (advance, enabled) => {
      for (const at of [9, 10, 11, 31]) advance(at);
      expect(enabled.stats().hits).toBe(0);
      expect(enabled.stats().declined.result).toBeGreaterThan(0);
    });
  });

  it('revokes an old summary when an overlapping block replaces a member', () => {
    compare('replacedMember', (advance, enabled) => {
      advance(31);
      const hits = enabled.stats().hits;
      expect(hits).toBeGreaterThan(0);
      for (const at of [42, 53, 100]) advance(at);
      expect(enabled.stats().hits).toBe(hits);
      expect(enabled.stats().declined.stale).toBeGreaterThan(0);
    });
  });
});
