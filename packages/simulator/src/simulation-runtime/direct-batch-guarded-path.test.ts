import { createDeviceBuilder, types } from '@mica-js/device-model';
import { describe, expect, it } from 'vitest';
import { createBoard, createDeviceLibrary } from '../runtime';
import type { DeviceDebugAccess, JitTranslate } from '../types';

type Variant = 'live' | 'transient' | 'pc' | 'fault';

function setup(variant: Variant, batchExecution: boolean) {
  const { number, bool } = types;
  const device = createDeviceBuilder({ name: 'GuardedDirectBatch' });
  device.memory({ name: 'code', length: 8 });
  device.memory({ name: 'ram', length: 1 });
  for (const name of ['pc', 'count', 'stamp', 'scratch'])
    device.state({ name, type: number, initial: 0 });
  device.state({ name: 'ready', type: bool, initial: variant !== 'live' && variant !== 'fault' });
  if (variant === 'live') {
    device.start((body) => {
      body.wait(1001);
      body.writeState('ready', true);
    });
  }
  device.pureFn({ name: 'firstGuard', params: [], returns: bool }, (body) => {
    const state = variant === 'transient' ? 'scratch' : variant === 'pc' ? 'pc' : undefined;
    body.returnValue(
      state === undefined ? true : body.equal(number, body.readState(state, number), 0),
    );
  });
  device.pureFn({ name: 'readiness', params: [], returns: bool }, (body) => {
    body.returnValue(body.readState('ready', bool));
  });
  device.pureFn({ name: 'secondGuard', params: [], returns: bool }, (body) => {
    body.returnValue(body.callPureValue('readiness', bool));
  });
  const result = device.record({
    name: 'Updates',
    fields: {
      nextAtPs: number,
      nextPc: number,
      instructions: number,
      count: number,
      stamp: number,
    },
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
      const nextAtPs = body.add(nowPs!, 10);
      body.if(body.greaterThanOrEqual(nextAtPs, endExclusivePs!), (late) => late.returnValue(null));
      body.returnValue(
        body.optional(
          body.record(result, {
            nextAtPs,
            nextPc: body.constant(number, 0),
            instructions: body.constant(number, 2),
            count: body.add(body.readState('count', number), 2),
            stamp: body.add(nowPs!, 5),
          }),
        ),
      );
    },
  );

  const translate: JitTranslate = (input, block) => {
    input.markDirectBatch?.({
      pc: 0,
      members: [0, 1],
      summarize: 'summarize',
      transientWrites: ['scratch'],
    });
    block.instruction({ pc: 0, nextPc: 1 }, (body) => {
      body.if(body.callPureValue('firstGuard', bool), (quiet) => {
        quiet.writeState('count', quiet.add(quiet.readState('count', number), 1));
        quiet.redirect(1, 5);
      });
      body.store8('ram', 0, 0xff);
      body.elapse(5);
    });
    block.instruction({ pc: 1, nextPc: 0 }, (body) => {
      body.if(body.callPureValue('secondGuard', bool), (quiet) => {
        quiet.writeState('count', quiet.add(quiet.readState('count', number), 1));
        quiet.writeState('stamp', quiet.now());
        quiet.writeState('scratch', 1);
        quiet.writeState('scratch', 0);
        quiet.redirect(0, 5);
      });
      const offset = variant === 'fault' ? body.add(body.readState('stamp', number), 2) : 0;
      body.store8('ram', offset, 0xab);
      body.writeState('count', body.add(body.readState('count', number), 10));
      body.writeState('stamp', body.now());
      body.elapse(5);
    });
    return block.finish();
  };
  let debug: DeviceDebugAccess;
  const board = createBoard(
    createDeviceLibrary([
      {
        id: 'dut',
        model: device.finish(),
        create(context) {
          debug = context.debug;
          const registration = context.attachJit({
            entry: 'cpu',
            code: 'code',
            pc: 'pc',
            translate,
          });
          return { sync() {}, dispose: () => registration.dispose() };
        },
      },
    ]),
    { instances: [{ id: 'dut', type: 'dut' }], nets: [] },
    { batchExecution, cpuQuantum: 1000, directBatchDiagnostics: true },
  );
  return {
    board,
    stats: () => board.readDirectBatchStats()![0]!,
    ram: () => debug.readMemory('ram', 0, 1)[0],
    snapshot: () => [
      board.time,
      ...['pc', 'count', 'stamp', 'scratch', 'ready'].map((name) => debug.readState(name)),
    ],
  };
}

function compare(
  variant: Variant,
  verify: (advance: (time: number) => void, enabled: ReturnType<typeof setup>) => void,
) {
  const enabled = setup(variant, true);
  const reference = setup(variant, false);
  try {
    verify((time) => {
      enabled.board.runUntil(time);
      reference.board.runUntil(time);
      expect(enabled.snapshot()).toEqual(reference.snapshot());
      expect(enabled.ram()).toEqual(reference.ram());
    }, enabled);
  } finally {
    enabled.board.dispose();
    reference.board.dispose();
  }
}

describe('Direct batch guarded instruction paths', () => {
  it('executes an untaken guard’s original branch and retries when a nested guard read changes', () => {
    compare('live', (advance, enabled) => {
      advance(500);
      expect(enabled.ram()).toBe(0xab);
      expect(enabled.stats().hits).toBe(0);
      expect(enabled.stats().declined.runtime.none).toBeGreaterThan(0);
      const attempts = enabled.stats().attempts;
      advance(1000);
      expect(enabled.stats().attempts).toBe(attempts);
      advance(1082);
      expect(enabled.stats().hits).toBeGreaterThan(0);
    });
  });

  it.each(['transient', 'pc'] as const)(
    'rejects a guard reading the batch’s %s write',
    (variant) => {
      compare(variant, (advance, enabled) => {
        advance(121);
        expect(enabled.stats().attempts).toBe(0);
        expect(enabled.stats().declined.binding.unsupportedMember).toBeGreaterThan(0);
      });
    },
  );

  it('preserves errors from the original false branch', () => {
    const enabled = setup('fault', true);
    const reference = setup('fault', false);
    try {
      for (const model of [enabled, reference])
        expect(() => model.board.runUntil(20)).toThrow(/Memory range is out of bounds/u);
      expect(enabled.stats().hits).toBe(0);
      expect(enabled.stats().declined.runtime.none).toBeGreaterThan(0);
    } finally {
      enabled.board.dispose();
      reference.board.dispose();
    }
  });
});
