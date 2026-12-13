import { createDeviceBuilder, types, type JitInstructionBuilder } from '@mica-js/device-model';
import { describe, expect, it } from 'vitest';
import { createBoard, createDeviceLibrary } from '../runtime';
import type { JitTranslate } from '../types';

describe('IEEE-754 float memory primitives (loadF32le/storeF32le/loadF64le/storeF64le)', () => {
  it('produces identical results across precise, throughput JS Direct, code writes, and derived observations', () => {
    const runMode = (execution: 'precise' | 'throughput') => {
      const builder = createDeviceBuilder({ name: 'FloatMemMcu' });
      builder.state({ name: 'pc', type: types.number, initial: 0 });
      builder.state({ name: 'acc64', type: types.number, initial: 0 });
      builder.state({ name: 'acc32', type: types.number, initial: 0 });
      builder.memory({ name: 'code', length: 32 });
      builder.memory({ name: 'vfp', length: 32, public: true });
      builder.derived({ name: 'vfpF64', type: types.number }, (b) =>
        b.returnValue(b.loadF64le('vfp', 8)),
      );
      builder.channel({ name: 'obs', direction: 'output', type: types.number, capacity: 16 });
      builder.on({ name: 'watchVfp', sourcePath: ['vfpF64'] }, (b) => {
        b.send('obs', b.readDerived('vfpF64', types.number));
      });

      const observed: number[] = [];
      let debug: ReturnType<NonNullable<typeof createDeviceLibrary>> extends never
        ? never
        : Parameters<Parameters<typeof createDeviceLibrary>[0][0]['create']>[0]['debug'];
      const model = builder.finish();
      const lib = createDeviceLibrary([
        {
          id: 'dut',
          model,
          create(ctx) {
            debug = ctx.debug;
            const jit = ctx.attachJit({
              entry: 'cpu',
              code: 'code',
              pc: 'pc',
              translate: ((input, block) => {
                block.instruction(
                  { pc: input.pc, nextPc: input.pc + 2 },
                  (b: JitInstructionBuilder) => {
                    if (input.pc === 0) {
                      b.storeF32le('vfp', 0, 1.25);
                      b.storeF64le('vfp', 8, 2.5);
                      b.storeF64le('code', 16, -0.75);
                    } else {
                      const f32 = b.loadF32le('vfp', 0);
                      const f64 = b.loadF64le('vfp', 8);
                      const code64 = b.loadF64le('code', 16);
                      b.storeF32le('vfp', 0, b.add(f32, 0.5));
                      b.storeF64le('vfp', 8, b.add(f64, code64));
                      b.writeState('acc32', b.loadF32le('vfp', 0));
                      b.writeState('acc64', b.loadF64le('vfp', 8));
                    }
                    b.elapse(10);
                  },
                );
                return block.finish();
              }) as JitTranslate,
            });
            ctx.loadBytes('code', new Uint8Array(32));
            return {
              sync(batch) {
                for (const msg of batch.outputs.obs ?? []) observed.push(msg.value as number);
              },
              dispose: () => jit.dispose(),
            };
          },
        },
      ]);

      const board = createBoard(
        lib,
        { instances: [{ id: 'd', type: 'dut' }], nets: [] },
        { execution },
      );
      try {
        board.runUntil(40);
        return {
          observed,
          debugAcc32: debug!.readState('acc32') as number,
          debugAcc64: debug!.readState('acc64') as number,
        };
      } finally {
        board.dispose();
      }
    };

    const precise = runMode('precise');
    const throughput = runMode('throughput');
    expect(throughput).toEqual(precise);
    expect(precise.debugAcc32).toBe(2.75);
    expect(precise.debugAcc64).toBe(0.25);
    expect(precise.observed).toEqual([2.5, 1.75, 1, 0.25]);
  });
});
