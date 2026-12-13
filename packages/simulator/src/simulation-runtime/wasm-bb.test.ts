import { createDeviceBuilder, types, type JitInstructionBuilder } from '@mica-js/device-model';
import type { WasmBlockMemoryBacking } from '@mica-js/compiler';
import { describe, expect, it } from 'vitest';
import { createBoard, createDeviceLibrary } from '../runtime';
import type { JitTranslate } from '../types';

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
});
