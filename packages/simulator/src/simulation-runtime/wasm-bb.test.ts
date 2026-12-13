import {
  createDeviceBuilder,
  createJitBlockBuilder,
  types,
  type JitInstructionBuilder,
} from '@mica-js/device-model';
import type { WasmBlockMemoryBacking } from '@mica-js/compiler';
import { describe, expect, it } from 'vitest';
import { createBoard, createDeviceLibrary } from '../runtime';
import type { DeviceDebugAccess, JitTranslate, JitWasmBlockProvider } from '../types';

interface WasmBlockRuntimeView {
  readonly wasmBlockJit: boolean;
  readonly wasmBlockSelfLoop: boolean;
  readonly wasmBlockBacking: WasmBlockMemoryBacking | undefined;
  syncStatesFromWasmBlock(): void;
}

function makeBigRamDevice() {
  const builder = createDeviceBuilder({ name: 'BigWasmBbMcu' });
  builder.state({ name: 'pc', type: types.number, initial: 0 });
  builder.state({ name: 'r0', type: types.number, initial: 42 });
  builder.state({ name: 'd0', type: types.number, initial: 3.5 });
  builder.state({ name: 'flag', type: types.bool, initial: true });
  builder.memory({ name: 'code', length: 64 * 1024 });
  builder.memory({ name: 'sram', length: 1024 * 1024, public: true });
  return builder.finish();
}

describe('wasmBlockJit shared WebAssembly.Memory backing in BoardRuntime', () => {
  it('shares zero-copy WebAssembly.Memory guest slices across device memory, DataView, and backing', () => {
    const model = makeBigRamDevice();
    let debug:
      Parameters<Parameters<typeof createDeviceLibrary>[0][0]['create']>[0]['debug'] | undefined;
    const lib = createDeviceLibrary([
      {
        id: 'mcu',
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
                  b.store32le('sram', 0x100, 0x11223344);
                  b.storeF64le('sram', 0x108, -12.75);
                  b.elapse(10);
                },
              );
              return block.finish();
            }) as JitTranslate,
          });
          ctx.loadBytes('code', new Uint8Array(64 * 1024));
          return {
            sync() {},
            dispose: () => jit.dispose(),
          };
        },
      },
    ]);

    const board = createBoard(
      lib,
      { instances: [{ id: 'u1', type: 'mcu' }], nets: [] },
      { execution: 'throughput', wasmBlockJit: true },
    );
    const rt = board as unknown as WasmBlockRuntimeView;

    try {
      expect(rt.wasmBlockJit).toBe(true);
      expect(rt.wasmBlockSelfLoop).toBe(false);
      const backing = rt.wasmBlockBacking!;
      expect(backing).toBeDefined();

      const slice = backing.guestMemories.get('u1\0sram')!;
      expect(slice.buffer).toBe(backing.memory.buffer);
      expect(slice.byteOffset).toBeGreaterThan(0);
      expect(slice.length).toBe(1024 * 1024);

      // Initial state synced to TypedStates
      expect(backing.readState('u1\0r0')).toBe(42);
      expect(backing.readState('u1\0d0')).toBe(3.5);
      expect(backing.readState('u1\0flag')).toBe(true);

      // Run 10ps so JIT writes via Instance DataView (which must respect slice.byteOffset!)
      board.runUntil(10);
      const sliceView = new DataView(slice.buffer, slice.byteOffset, slice.byteLength);
      expect(sliceView.getUint32(0x100, true)).toBe(0x11223344);
      expect(sliceView.getFloat64(0x108, true)).toBe(-12.75);
      // Verify backing's raw DataView at absolute offset matches identically
      const region = backing.layout.memoryByName.get('u1\0sram')!;
      expect(backing.view.getUint32(region.dataOffset + 0x100, true)).toBe(0x11223344);
      expect(backing.view.getFloat64(region.dataOffset + 0x108, true)).toBe(-12.75);

      // Mutate backing state and sync back to runtime
      backing.writeState('u1\0r0', 99);
      backing.writeState('u1\0flag', false);
      rt.syncStatesFromWasmBlock();
      expect(debug!.readState('r0')).toBe(99);
      expect(debug!.readState('flag')).toBe(false);
    } finally {
      board.dispose();
    }
  });

  it('disables wasmBlockJit in precise mode and rejects non-boolean configuration', () => {
    const model = makeBigRamDevice();
    const lib = createDeviceLibrary([
      {
        id: 'mcu',
        model,
        create() {
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const precise = createBoard(
      lib,
      { instances: [{ id: 'u1', type: 'mcu' }], nets: [] },
      { execution: 'precise', wasmBlockJit: true, wasmBlockSelfLoop: true },
    );
    const preciseRt = precise as unknown as WasmBlockRuntimeView;
    expect(preciseRt.wasmBlockJit).toBe(false);
    expect(preciseRt.wasmBlockSelfLoop).toBe(false);
    expect(preciseRt.wasmBlockBacking).toBeUndefined();
    precise.dispose();

    expect(() =>
      createBoard(
        lib,
        { instances: [{ id: 'u1', type: 'mcu' }], nets: [] },
        { execution: 'throughput', wasmBlockJit: 'yes' as unknown as boolean },
      ),
    ).toThrow(/wasmBlockJit/);
  });

  it('executes solo JitWasmBlockProvider across multiple windows with bit-exact precise parity', () => {
    const builder = createDeviceBuilder({ name: 'WasmBbSoloMcu' });
    for (const [name, initial] of [
      ['pc', 0],
      ['taggedPc', 0],
      ['r0', 50],
      ['readyAtPs', 0],
      ['readyRemainder', 0],
      ['cyclePs', 4000],
      ['runnableMask', 1],
      ['wakeMask', 0],
      ['resetRequest', 0],
      ['lastCore', 0],
      ['eventAtPs', Number.MAX_SAFE_INTEGER - 100],
    ] as const) {
      builder.state({ name, type: types.number, initial });
    }
    for (const name of ['reschedule', 'resetHeld', 'padsChanged', 'irqDirty'] as const) {
      builder.state({ name, type: types.bool, initial: false });
    }
    builder.memory({ name: 'code', length: 4096 });
    builder.memory({ name: 'sram', length: 4096, public: true });
    const model = builder.finish();

    const makeStep1 = () => {
      const bb = createJitBlockBuilder();
      bb.instruction({ pc: 0, nextPc: 2 }, (b) => {
        b.store32le('sram', 0, b.add(b.load32le('sram', 0), b.constant(types.number, 1)));
        b.writeState(
          'r0',
          b.subtract(b.readState('r0', types.number), b.constant(types.number, 1)),
        );
        b.writeState('pc', b.constant(types.number, 2));
        b.elapse(4000);
      });
      return bb.finish().instructions[0]!.body;
    };
    const makeStep2 = () => {
      const bb = createJitBlockBuilder();
      bb.instruction({ pc: 2, nextPc: 4 }, (b) => {
        b.if(
          b.notEqual(types.number, b.readState('r0', types.number), b.constant(types.number, 0)),
          (t) => t.writeState('pc', t.constant(types.number, 0)),
          (f) => f.writeState('pc', f.constant(types.number, 4)),
        );
        b.elapse(4000);
      });
      return bb.finish().instructions[0]!.body;
    };
    const step1Body = makeStep1();
    const step2Body = makeStep2();

    const wasmBlocks: JitWasmBlockProvider = {
      cores: [
        {
          coreIndex: 0,
          runnableBit: 0,
          pcState: 'pc',
          taggedPcState: 'taggedPc',
          readyAtPsState: 'readyAtPs',
          readyRemainderState: 'readyRemainder',
          cyclePsState: 'cyclePs',
          irqDirtyState: 'irqDirty',
          syncStates: ['r0', 'pc'],
          u32States: ['r0', 'pc'],
          writableCodeMemories: ['sram'],
        },
      ],
      runnableMaskState: 'runnableMask',
      wakeMaskState: 'wakeMask',
      rescheduleState: 'reschedule',
      resetRequestState: 'resetRequest',
      resetHeldState: 'resetHeld',
      padsChangedState: 'padsChanged',
      eventAtPsState: 'eventAtPs',
      lastCoreState: 'lastCore',
      faultRedirectPc: 4,
      decodeActivePc: (jitPc) =>
        jitPc >= 0 && jitPc < 4 ? { coreIndex: 0, guestPc: jitPc, codeMemory: 'code' } : undefined,
      encodeActivePc: (_core, guestPc) => ({ taggedPc: guestPc, jitPc: guestPc }),
      translateBlock: ({ guestPc }) =>
        guestPc === 0
          ? {
              entryPc: 0,
              fallthroughPc: 4,
              pcState: 'pc',
              steps: [
                { pc: 0, cycles: 1, body: step1Body },
                { pc: 2, cycles: 1, body: step2Body },
              ],
            }
          : undefined,
    };

    const runWith = (options: Parameters<typeof createBoard>[2]) => {
      let debug!: DeviceDebugAccess;
      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model,
          create(ctx) {
            debug = ctx.debug!;
            const jit = ctx.attachJit({
              entry: 'cpu',
              code: 'code',
              pc: 'pc',
              wasmBlocks,
              translate: ((input, block) => {
                if (input.pc === 0) {
                  block.instruction({ pc: 0, nextPc: 2 }, (b) => {
                    b.store32le(
                      'sram',
                      0,
                      b.add(b.load32le('sram', 0), b.constant(types.number, 1)),
                    );
                    b.writeState(
                      'r0',
                      b.subtract(b.readState('r0', types.number), b.constant(types.number, 1)),
                    );
                    b.elapse(4000);
                  });
                } else if (input.pc === 2) {
                  block.instruction({ pc: 2, nextPc: 4 }, (b) => {
                    b.if(
                      b.notEqual(
                        types.number,
                        b.readState('r0', types.number),
                        b.constant(types.number, 0),
                      ),
                      (t) => t.writeState('pc', t.constant(types.number, 0)),
                    );
                    b.elapse(4000);
                  });
                } else {
                  block.instruction({ pc: 4, nextPc: 4 }, (b) => {
                    b.elapse(4000);
                  });
                }
                return block.finish();
              }) as JitTranslate,
            });
            ctx.loadBytes('code', new Uint8Array(4096));
            return { sync() {}, dispose: () => jit.dispose() };
          },
        },
      ]);
      const board = createBoard(lib, { instances: [{ id: 'u1', type: 'mcu' }], nets: [] }, options);
      try {
        board.runUntil(100_000);
        const mid = {
          time: board.time,
          r0: debug.readState('r0'),
          pc: debug.readState('pc'),
          sram0: new DataView(debug.readMemory('sram', 0, 4).buffer).getUint32(0, true),
        };
        board.runUntil(500_000);
        const end = {
          time: board.time,
          r0: debug.readState('r0'),
          pc: debug.readState('pc'),
          sram0: new DataView(debug.readMemory('sram', 0, 4).buffer).getUint32(0, true),
        };
        return { mid, end };
      } finally {
        board.dispose();
      }
    };

    const ref = runWith({ execution: 'precise' });
    const fast = runWith({ execution: 'throughput', wasmBlockJit: true, wasmBlockSelfLoop: true });
    expect(fast).toEqual(ref);
    expect(fast.mid.r0).toBe(37); // 100_000 / 8000 = 12.5 iters -> 12 complete iters (96_000) + 13th step 1 (100_000)
    expect(fast.mid.pc).toBe(2);
    expect(fast.mid.sram0).toBe(13);
    expect(fast.end.r0).toBe(0);
    expect(fast.end.pc).toBe(4);
    expect(fast.end.sram0).toBe(50);
  });
});
