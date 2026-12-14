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

  it('runs 3 staggered clocks with multi-core quantum scheduler and 1-step tails matching precise', () => {
    const coreConfigs = [
      { coreIndex: 0, basePc: 0x100, initPc: 0x100, cyclePs: 10_000, startReady: 0, initR0: 5 },
      {
        coreIndex: 1,
        basePc: 0x200,
        initPc: 0x200,
        cyclePs: 4_000,
        startReady: 2_000,
        initR0: 100,
      },
      {
        coreIndex: 2,
        basePc: 0x300,
        initPc: 0x300,
        cyclePs: 4_000,
        startReady: 6_000,
        initR0: 100,
      },
    ] as const;

    const builder = createDeviceBuilder({ name: 'TriCoreWasmBbMcu' });
    const numStates: Record<string, number> = {
      jitPc: 0xf000,
      activeCore: -1,
      lastCore: 2,
      runnableMask: 0b111,
      wakeMask: 0,
      resetRequest: 0,
      eventAtPs: 1_000_000_000,
      mmioHits: 0,
    };
    const boolStates: Record<string, boolean> = {
      reschedule: false,
      resetHeld: false,
      padsChanged: false,
    };
    for (const c of coreConfigs) {
      const p = `c${c.coreIndex}`;
      numStates[`${p}_pc`] = c.initPc;
      numStates[`${p}_taggedPc`] = c.initPc;
      numStates[`${p}_r0`] = c.initR0;
      numStates[`${p}_readyAtPs`] = c.startReady;
      numStates[`${p}_readyRemainder`] = 0;
      numStates[`${p}_cyclePs`] = c.cyclePs;
      boolStates[`${p}_irqDirty`] = false;
    }
    for (const [name, initial] of Object.entries(numStates)) {
      builder.state({ name, type: types.number, initial });
    }
    for (const [name, initial] of Object.entries(boolStates)) {
      builder.state({ name, type: types.bool, initial });
    }
    builder.memory({ name: 'code', length: 4096 });
    builder.memory({ name: 'sram', length: 4096, public: true });
    const model = builder.finish();

    const makeStepBody = (emit: (block: ReturnType<typeof createJitBlockBuilder>) => void) => {
      const b = createJitBlockBuilder();
      emit(b);
      return b.finish().instructions[0]!.body;
    };

    const buildCoreStep1 = (coreIndex: number, basePc: number, cyclePs: number) =>
      makeStepBody((block) =>
        block.instruction({ pc: basePc, nextPc: basePc + 4 }, (b) => {
          b.store32le(
            'sram',
            coreIndex * 4,
            b.add(b.load32le('sram', coreIndex * 4), b.constant(types.number, 1)),
          );
          b.writeState(
            `c${coreIndex}_r0`,
            b.subtract(b.readState(`c${coreIndex}_r0`, types.number), b.constant(types.number, 1)),
          );
          b.writeState(`c${coreIndex}_pc`, b.constant(types.number, basePc + 4));
          b.elapse(cyclePs);
        }),
      );

    const buildCoreStep2 = (coreIndex: number, basePc: number, cyclePs: number, donePc: number) =>
      makeStepBody((block) =>
        block.instruction({ pc: basePc + 4, nextPc: basePc + 4 }, (b) => {
          b.if(
            b.notEqual(
              types.number,
              b.readState(`c${coreIndex}_r0`, types.number),
              b.constant(types.number, 0),
            ),
            (t) => t.writeState(`c${coreIndex}_pc`, t.constant(types.number, basePc)),
            (f) => f.writeState(`c${coreIndex}_pc`, f.constant(types.number, donePc)),
          );
          b.elapse(cyclePs);
        }),
      );

    const buildTrapStep = (coreIndex: number, pc: number, cyclePs: number) =>
      makeStepBody((block) =>
        block.instruction({ pc, nextPc: pc }, (b) => {
          b.call('__wasmBbTrapMmio');
          b.elapse(cyclePs);
        }),
      );

    const wasmBlocks: JitWasmBlockProvider = {
      cores: coreConfigs.map((c) => ({
        coreIndex: c.coreIndex,
        runnableBit: c.coreIndex,
        pcState: `c${c.coreIndex}_pc`,
        taggedPcState: `c${c.coreIndex}_taggedPc`,
        readyAtPsState: `c${c.coreIndex}_readyAtPs`,
        readyRemainderState: `c${c.coreIndex}_readyRemainder`,
        cyclePsState: `c${c.coreIndex}_cyclePs`,
        irqDirtyState: `c${c.coreIndex}_irqDirty`,
        syncStates: [`c${c.coreIndex}_r0`],
        u32States: [`c${c.coreIndex}_pc`, `c${c.coreIndex}_r0`],
      })),
      runnableMaskState: 'runnableMask',
      wakeMaskState: 'wakeMask',
      rescheduleState: 'reschedule',
      resetRequestState: 'resetRequest',
      resetHeldState: 'resetHeld',
      padsChangedState: 'padsChanged',
      eventAtPsState: 'eventAtPs',
      lastCoreState: 'lastCore',
      activeCoreState: 'activeCore',
      faultRedirectPc: 0xf000,
      decodeActivePc: (jitPc) => {
        if (jitPc === 0xf000) return undefined;
        const coreIndex = (jitPc >>> 8) - 1;
        if (coreIndex < 0 || coreIndex >= 3) return undefined;
        return { coreIndex, guestPc: jitPc, codeMemory: 'code' };
      },
      encodeActivePc: (_coreIndex, guestPc) => ({ taggedPc: guestPc, jitPc: guestPc }),
      translateBlock: ({ coreIndex, guestPc, cyclePs, maxSteps }) => {
        const cfg = coreConfigs[coreIndex];
        if (!cfg) return undefined;
        if (guestPc === cfg.basePc) {
          if (maxSteps === 1) {
            return {
              entryPc: cfg.basePc,
              fallthroughPc: cfg.basePc + 4,
              pcState: `c${coreIndex}_pc`,
              steps: [
                { pc: cfg.basePc, cycles: 1, body: buildCoreStep1(coreIndex, cfg.basePc, cyclePs) },
              ],
            };
          }
          const donePc = coreIndex === 0 ? 0x108 : cfg.basePc + 8;
          return {
            entryPc: cfg.basePc,
            fallthroughPc: donePc,
            pcState: `c${coreIndex}_pc`,
            steps: [
              { pc: cfg.basePc, cycles: 1, body: buildCoreStep1(coreIndex, cfg.basePc, cyclePs) },
              {
                pc: cfg.basePc + 4,
                cycles: 1,
                body: buildCoreStep2(coreIndex, cfg.basePc, cyclePs, donePc),
              },
            ],
          };
        }
        if (guestPc === cfg.basePc + 4) {
          const donePc = coreIndex === 0 ? 0x108 : cfg.basePc + 8;
          return {
            entryPc: cfg.basePc + 4,
            fallthroughPc: donePc,
            pcState: `c${coreIndex}_pc`,
            steps: [
              {
                pc: cfg.basePc + 4,
                cycles: 1,
                body: buildCoreStep2(coreIndex, cfg.basePc, cyclePs, donePc),
              },
            ],
          };
        }
        if (coreIndex === 0 && guestPc === 0x108) {
          return {
            entryPc: 0x108,
            fallthroughPc: 0x100,
            pcState: 'c0_pc',
            trapCallNames: new Map([['__wasmBbTrapMmio', 4]]),
            steps: [{ pc: 0x108, cycles: 1, body: buildTrapStep(0, 0x108, cyclePs) }],
          };
        }
        return undefined;
      },
    };

    const runWith = (options: Parameters<typeof createBoard>[2]) => {
      let debug!: DeviceDebugAccess;
      const lib = createDeviceLibrary([
        {
          id: 'tricore-mcu',
          model,
          create(ctx) {
            debug = ctx.debug!;
            const jit = ctx.attachJit({
              entry: 'c0_pc',
              code: 'code',
              pc: 'jitPc',
              wasmBlocks,
              translate: ((input, block) => {
                if (input.pc === 0xf000) {
                  block.instruction({ pc: 0xf000, nextPc: 0xf000 }, (b) => {
                    const now = b.now();
                    const r0 = b.max(now, b.readState('c0_readyAtPs', types.number));
                    const r1 = b.max(now, b.readState('c1_readyAtPs', types.number));
                    const r2 = b.max(now, b.readState('c2_readyAtPs', types.number));
                    const at = b.min(r0, b.min(r1, r2));
                    const last = b.readState('lastCore', types.number);
                    const next = b.local(types.number, 0);
                    const c1 = b.select(
                      types.number,
                      b.greaterThanOrEqual(
                        b.add(last, b.constant(types.number, 1)),
                        b.constant(types.number, 3),
                      ),
                      (y) =>
                        y.subtract(
                          y.add(y.readState('lastCore', types.number), y.constant(types.number, 1)),
                          y.constant(types.number, 3),
                        ),
                      (n) =>
                        n.add(n.readState('lastCore', types.number), n.constant(types.number, 1)),
                    );
                    const c2 = b.select(
                      types.number,
                      b.greaterThanOrEqual(
                        b.add(last, b.constant(types.number, 2)),
                        b.constant(types.number, 3),
                      ),
                      (y) =>
                        y.subtract(
                          y.add(y.readState('lastCore', types.number), y.constant(types.number, 2)),
                          y.constant(types.number, 3),
                        ),
                      (n) =>
                        n.add(n.readState('lastCore', types.number), n.constant(types.number, 2)),
                    );
                    const readAt = (coreVal: typeof r0) =>
                      b.select(
                        types.number,
                        b.equal(types.number, coreVal, b.constant(types.number, 0)),
                        () => r0,
                        (s) =>
                          s.select(
                            types.number,
                            s.equal(types.number, coreVal, s.constant(types.number, 1)),
                            () => r1,
                            () => r2,
                          ),
                      );
                    const a1 = readAt(c1);
                    const a2 = readAt(c2);
                    b.if(
                      b.equal(types.number, a1, at),
                      (t) => t.setLocal(next, c1),
                      (e1) =>
                        e1.if(
                          e1.equal(types.number, a2, at),
                          (t2) => t2.setLocal(next, c2),
                          (e2) => e2.setLocal(next, e2.readState('lastCore', types.number)),
                        ),
                    );
                    b.writeState('activeCore', b.getLocal(next));
                    b.writeState(
                      'jitPc',
                      b.select(
                        types.number,
                        b.equal(types.number, b.getLocal(next), b.constant(types.number, 0)),
                        (y) => y.readState('c0_taggedPc', types.number),
                        (n) =>
                          n.select(
                            types.number,
                            n.equal(types.number, n.getLocal(next), n.constant(types.number, 1)),
                            (y2) => y2.readState('c1_taggedPc', types.number),
                            (n2) => n2.readState('c2_taggedPc', types.number),
                          ),
                      ),
                    );
                    b.elapse(b.subtract(at, now));
                  });
                  return block.finish();
                }

                const coreIndex = (input.pc >>> 8) - 1;
                const cfg = coreConfigs[coreIndex]!;
                block.instruction({ pc: input.pc, nextPc: 0xf000 }, (b) => {
                  b.writeState('lastCore', b.constant(types.number, coreIndex));
                  b.writeState(
                    `c${coreIndex}_readyAtPs`,
                    b.add(b.now(), b.constant(types.number, cfg.cyclePs)),
                  );
                  if (input.pc === cfg.basePc) {
                    b.store32le(
                      'sram',
                      coreIndex * 4,
                      b.add(b.load32le('sram', coreIndex * 4), b.constant(types.number, 1)),
                    );
                    b.writeState(
                      `c${coreIndex}_r0`,
                      b.subtract(
                        b.readState(`c${coreIndex}_r0`, types.number),
                        b.constant(types.number, 1),
                      ),
                    );
                    b.writeState(`c${coreIndex}_pc`, b.constant(types.number, cfg.basePc + 4));
                    b.writeState(
                      `c${coreIndex}_taggedPc`,
                      b.constant(types.number, cfg.basePc + 4),
                    );
                  } else if (input.pc === cfg.basePc + 4) {
                    const donePc = coreIndex === 0 ? 0x108 : cfg.basePc + 8;
                    b.if(
                      b.notEqual(
                        types.number,
                        b.readState(`c${coreIndex}_r0`, types.number),
                        b.constant(types.number, 0),
                      ),
                      (t) => {
                        t.writeState(`c${coreIndex}_pc`, t.constant(types.number, cfg.basePc));
                        t.writeState(
                          `c${coreIndex}_taggedPc`,
                          t.constant(types.number, cfg.basePc),
                        );
                      },
                      (f) => {
                        f.writeState(`c${coreIndex}_pc`, f.constant(types.number, donePc));
                        f.writeState(`c${coreIndex}_taggedPc`, f.constant(types.number, donePc));
                      },
                    );
                  } else if (coreIndex === 0 && input.pc === 0x108) {
                    b.writeState(
                      'mmioHits',
                      b.add(b.readState('mmioHits', types.number), b.constant(types.number, 1)),
                    );
                    b.writeState('c0_r0', b.constant(types.number, 5));
                    b.writeState('c0_pc', b.constant(types.number, 0x100));
                    b.writeState('c0_taggedPc', b.constant(types.number, 0x100));
                  }
                  b.elapse(0);
                });
                return block.finish();
              }) as JitTranslate,
            });
            ctx.loadBytes('code', new Uint8Array(4096));
            return { sync() {}, dispose: () => jit.dispose() };
          },
        },
      ]);

      const readSnap = () => {
        const sramView = new DataView(debug.readMemory('sram', 0, 12).buffer);
        return {
          time: board.time,
          mmioHits: debug.readState('mmioHits'),
          lastCore: debug.readState('lastCore'),
          activeCore: debug.readState('activeCore'),
          cores: coreConfigs.map((c) => ({
            pc: debug.readState(`c${c.coreIndex}_pc`),
            r0: debug.readState(`c${c.coreIndex}_r0`),
            readyAtPs: debug.readState(`c${c.coreIndex}_readyAtPs`),
            sram: sramView.getUint32(c.coreIndex * 4, true),
          })),
        };
      };

      const board = createBoard(
        lib,
        { instances: [{ id: 'u1', type: 'tricore-mcu' }], nets: [] },
        options,
      );
      try {
        board.runUntil(146_000);
        const mid = readSnap();
        board.runUntil(250_000);
        const end = readSnap();
        return { mid, end };
      } finally {
        board.dispose();
      }
    };

    const ref = runWith({ execution: 'precise' });
    const fast = runWith({ execution: 'throughput', wasmBlockJit: true, wasmBlockSelfLoop: true });
    expect(fast).toEqual(ref);
    expect(fast.mid.mmioHits).toBe(1);
    expect(fast.end.mmioHits).toBe(2);
  });

  it('invalidates cached Wasm blocks and CODE_EXEC pages on self-modifying writes in writable SRAM', () => {
    const builder = createDeviceBuilder({ name: 'SmcWasmBbMcu' });
    for (const [name, initial] of [
      ['pc', 0],
      ['taggedPc', 0],
      ['r0', 6],
      ['patch', 0],
      ['out', 0],
      ['readyAtPs', 0],
      ['readyRemainder', 0],
      ['cyclePs', 4000],
      ['lastCore', 0],
      ['runnableMask', 1],
      ['wakeMask', 0],
      ['resetRequest', 0],
      ['eventAtPs', 1_000_000_000],
    ] as const) {
      builder.state({ name, type: types.number, initial });
    }
    for (const name of ['irqDirty', 'reschedule', 'resetHeld', 'padsChanged'] as const) {
      builder.state({ name, type: types.bool, initial: false });
    }
    builder.memory({ name: 'sram', length: 4096, public: true });
    const model = builder.finish();

    const makeBody = (emit: (b: JitInstructionBuilder) => void) => {
      const bb = createJitBlockBuilder();
      bb.instruction({ pc: 0, nextPc: 0 }, emit);
      return bb.finish().instructions[0]!.body;
    };

    const readPatchedWord = (
      mem: { readonly [index: number]: number | undefined } | undefined,
    ): number => {
      if (!mem) return 0;
      return (
        ((mem[0x200] ?? 0) |
          ((mem[0x201] ?? 0) << 8) |
          ((mem[0x202] ?? 0) << 16) |
          ((mem[0x203] ?? 0) << 24)) >>>
        0
      );
    };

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
          syncStates: ['r0', 'patch', 'out'],
          u32States: ['pc', 'r0', 'patch', 'out'],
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
      faultRedirectPc: 0xf000,
      decodeActivePc: (jitPc) =>
        jitPc >= 0 && jitPc < 4096
          ? { coreIndex: 0, guestPc: jitPc, codeMemory: 'sram', codeOffset: jitPc }
          : undefined,
      encodeActivePc: (_coreIndex, guestPc) => ({ taggedPc: guestPc, jitPc: guestPc }),
      translateBlock: ({ guestPc, cyclePs, readMemory }) => {
        if (guestPc === 0) {
          return {
            entryPc: 0,
            fallthroughPc: 4,
            pcState: 'pc',
            steps: [
              {
                pc: 0,
                cycles: 1,
                body: makeBody((b) => {
                  b.writeState(
                    'r0',
                    b.subtract(b.readState('r0', types.number), b.constant(types.number, 1)),
                  );
                  b.if(
                    b.equal(
                      types.number,
                      b.readState('r0', types.number),
                      b.constant(types.number, 0),
                    ),
                    (done) => {
                      done.writeState('r0', done.constant(types.number, 6));
                      done.writeState('pc', done.constant(types.number, 0x200));
                    },
                    (loop) => loop.writeState('pc', loop.constant(types.number, 0)),
                  );
                  b.elapse(cyclePs);
                }),
              },
            ],
          };
        }
        if (guestPc === 0x200) {
          const val = readPatchedWord(readMemory('sram'));
          return {
            entryPc: 0x200,
            fallthroughPc: 0x204,
            pcState: 'pc',
            steps: [
              {
                pc: 0x200,
                cycles: 1,
                body: makeBody((b) => {
                  b.writeState(
                    'out',
                    b.add(b.readState('out', types.number), b.constant(types.number, val)),
                  );
                  b.writeState('pc', b.constant(types.number, 0x204));
                  b.elapse(cyclePs);
                }),
              },
              {
                pc: 0x204,
                cycles: 1,
                body: makeBody((b) => {
                  b.writeState(
                    'patch',
                    b.add(b.readState('patch', types.number), b.constant(types.number, 1)),
                  );
                  b.if(
                    b.equal(
                      types.number,
                      b.readState('patch', types.number),
                      b.constant(types.number, 3),
                    ),
                    (hit) => {
                      hit.store32le('sram', 0x200, hit.constant(types.number, 99));
                      hit.writeState('pc', hit.constant(types.number, 0));
                    },
                    (cont) => cont.writeState('pc', cont.constant(types.number, 0)),
                  );
                  b.elapse(cyclePs);
                }),
              },
            ],
          };
        }
        return undefined;
      },
    };

    const runWith = (options: Parameters<typeof createBoard>[2]) => {
      let debug!: DeviceDebugAccess;
      const initMem = new Uint8Array(4096);
      new DataView(initMem.buffer).setUint32(0x200, 10, true);
      const lib = createDeviceLibrary([
        {
          id: 'smc-mcu',
          model,
          create(ctx) {
            debug = ctx.debug!;
            const jit = ctx.attachJit({
              entry: 'pc',
              code: 'sram',
              pc: 'pc',
              wasmBlocks,
              translate: ((input, block) => {
                const cyclePs = 4000;
                if (input.pc === 0) {
                  block.instruction({ pc: 0, nextPc: 0 }, (b) => {
                    b.writeState(
                      'r0',
                      b.subtract(b.readState('r0', types.number), b.constant(types.number, 1)),
                    );
                    b.if(
                      b.equal(
                        types.number,
                        b.readState('r0', types.number),
                        b.constant(types.number, 0),
                      ),
                      (done) => {
                        done.writeState('r0', done.constant(types.number, 6));
                        done.writeState('pc', done.constant(types.number, 0x200));
                      },
                      (loop) => loop.writeState('pc', loop.constant(types.number, 0)),
                    );
                    b.elapse(cyclePs);
                  });
                } else if (input.pc === 0x200) {
                  const val = readPatchedWord(input.code);
                  block.instruction({ pc: 0x200, nextPc: 0x204 }, (b) => {
                    b.writeState(
                      'out',
                      b.add(b.readState('out', types.number), b.constant(types.number, val)),
                    );
                    b.elapse(cyclePs);
                  });
                } else {
                  block.instruction({ pc: 0x204, nextPc: 0 }, (b) => {
                    b.writeState(
                      'patch',
                      b.add(b.readState('patch', types.number), b.constant(types.number, 1)),
                    );
                    b.if(
                      b.equal(
                        types.number,
                        b.readState('patch', types.number),
                        b.constant(types.number, 3),
                      ),
                      (hit) => hit.store32le('sram', 0x200, hit.constant(types.number, 99)),
                    );
                    b.elapse(cyclePs);
                  });
                }
                return block.finish();
              }) as JitTranslate,
            });
            ctx.loadBytes('sram', initMem);
            return { sync() {}, dispose: () => jit.dispose() };
          },
        },
      ]);
      const board = createBoard(
        lib,
        { instances: [{ id: 'u1', type: 'smc-mcu' }], nets: [] },
        options,
      );
      try {
        board.runUntil(400_000);
        return {
          time: board.time,
          out: debug.readState('out'),
          patch: debug.readState('patch'),
          sramWord: new DataView(debug.readMemory('sram', 0x200, 4).buffer).getUint32(0, true),
        };
      } finally {
        board.dispose();
      }
    };

    const ref = runWith({ execution: 'precise' });
    const fast = runWith({ execution: 'throughput', wasmBlockJit: true, wasmBlockSelfLoop: true });
    expect(fast).toEqual(ref);
    expect(fast.sramWord).toBe(99);
    // Rounds 1..3 read 10 each (30), subsequent rounds read patched 99 (at least 10 rounds -> >= 30 + 99)
    expect(Number(fast.out)).toBeGreaterThanOrEqual(30 + 99);
  });

  it('fails closed cleanly when a runtime state reaction observer is attached', () => {
    const builder = createDeviceBuilder({ name: 'ObservedWasmBbMcu' });
    for (const [name, initial] of [
      ['pc', 0],
      ['taggedPc', 0],
      ['r0', 20],
      ['observedSum', 0],
      ['readyAtPs', 0],
      ['readyRemainder', 0],
      ['cyclePs', 4000],
      ['lastCore', 0],
      ['runnableMask', 1],
      ['wakeMask', 0],
      ['resetRequest', 0],
      ['eventAtPs', 1_000_000_000],
    ] as const) {
      builder.state({ name, type: types.number, initial });
    }
    for (const name of ['irqDirty', 'reschedule', 'resetHeld', 'padsChanged'] as const) {
      builder.state({ name, type: types.bool, initial: false });
    }
    builder.memory({ name: 'code', length: 4096 });
    builder.reaction(
      {
        name: 'watchR0',
        sourcePath: ['r0'],
        sourceType: types.number,
        previous: 'prev',
        current: 'curr',
        captures: [],
      },
      {},
      (body, { current }) =>
        body.writeState(
          'observedSum',
          body.add(body.readState('observedSum', types.number), current),
        ),
    );
    const model = builder.finish();

    const makeBody = (emit: (b: JitInstructionBuilder) => void) => {
      const bb = createJitBlockBuilder();
      bb.instruction({ pc: 0, nextPc: 0 }, emit);
      return bb.finish().instructions[0]!.body;
    };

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
          syncStates: ['r0'],
          u32States: ['pc', 'r0'],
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
      faultRedirectPc: 0xf000,
      decodeActivePc: (jitPc) =>
        jitPc >= 0 && jitPc < 4096
          ? { coreIndex: 0, guestPc: jitPc, codeMemory: 'code' }
          : undefined,
      encodeActivePc: (_coreIndex, guestPc) => ({ taggedPc: guestPc, jitPc: guestPc }),
      translateBlock: ({ guestPc, cyclePs }) =>
        guestPc === 0
          ? {
              entryPc: 0,
              fallthroughPc: 4,
              pcState: 'pc',
              steps: [
                {
                  pc: 0,
                  cycles: 1,
                  body: makeBody((b) => {
                    b.if(
                      b.greaterThan(b.readState('r0', types.number), b.constant(types.number, 0)),
                      (y) => {
                        y.writeState(
                          'r0',
                          y.subtract(y.readState('r0', types.number), y.constant(types.number, 1)),
                        );
                        y.writeState('pc', y.constant(types.number, 0));
                      },
                      (n) => n.writeState('pc', n.constant(types.number, 4)),
                    );
                    b.elapse(cyclePs);
                  }),
                },
              ],
            }
          : undefined,
    };

    const runWith = (options: Parameters<typeof createBoard>[2]) => {
      let debug!: DeviceDebugAccess;
      const lib = createDeviceLibrary([
        {
          id: 'obs-mcu',
          model,
          create(ctx) {
            debug = ctx.debug!;
            const jit = ctx.attachJit({
              entry: 'pc',
              code: 'code',
              pc: 'pc',
              wasmBlocks,
              translate: ((input, block) => {
                block.instruction({ pc: input.pc, nextPc: input.pc }, (b) => {
                  if (input.pc === 0) {
                    b.if(
                      b.greaterThan(b.readState('r0', types.number), b.constant(types.number, 0)),
                      (y) => {
                        y.writeState(
                          'r0',
                          y.subtract(y.readState('r0', types.number), y.constant(types.number, 1)),
                        );
                        y.writeState('pc', y.constant(types.number, 0));
                      },
                      (n) => n.writeState('pc', n.constant(types.number, 4)),
                    );
                  }
                  b.elapse(4000);
                });
                return block.finish();
              }) as JitTranslate,
            });
            ctx.loadBytes('code', new Uint8Array(4096));
            return { sync() {}, dispose: () => jit.dispose() };
          },
        },
      ]);
      const board = createBoard(
        lib,
        { instances: [{ id: 'u1', type: 'obs-mcu' }], nets: [] },
        options,
      );
      try {
        board.runUntil(100_000);
        return {
          r0: debug.readState('r0'),
          observedSum: debug.readState('observedSum'),
        };
      } finally {
        board.dispose();
      }
    };

    const ref = runWith({ execution: 'precise' });
    const fast = runWith({ execution: 'throughput', wasmBlockJit: true, wasmBlockSelfLoop: true });
    expect(fast).toEqual(ref);
    expect(fast.r0).toBe(0);
    // 19 + 18 + ... + 0 = 190
    expect(fast.observedSum).toBe(190);
  });

  it('enforces multi-core SHARED_SYNC causal ordering across shared SRAM writes and reads', () => {
    const coreConfigs = [
      { coreIndex: 0, basePc: 0x100, cyclePs: 4_000 },
      { coreIndex: 1, basePc: 0x200, cyclePs: 4_000 },
    ] as const;

    const builder = createDeviceBuilder({ name: 'SharedSyncDualMcu' });
    for (const [name, initial] of [
      ['jitPc', 0xf000],
      ['activeCore', -1],
      ['lastCore', 1],
      ['runnableMask', 0b11],
      ['wakeMask', 0],
      ['resetRequest', 0],
      ['eventAtPs', 1_000_000_000],
    ] as const) {
      builder.state({ name, type: types.number, initial });
    }
    for (const name of ['reschedule', 'resetHeld', 'padsChanged'] as const) {
      builder.state({ name, type: types.bool, initial: false });
    }
    for (const c of coreConfigs) {
      const p = `c${c.coreIndex}`;
      builder.state({ name: `${p}_pc`, type: types.number, initial: c.basePc });
      builder.state({ name: `${p}_taggedPc`, type: types.number, initial: c.basePc });
      builder.state({ name: `${p}_r0`, type: types.number, initial: 16 });
      builder.state({ name: `${p}_readyAtPs`, type: types.number, initial: 0 });
      builder.state({ name: `${p}_readyRemainder`, type: types.number, initial: 0 });
      builder.state({ name: `${p}_cyclePs`, type: types.number, initial: c.cyclePs });
      builder.state({ name: `${p}_irqDirty`, type: types.bool, initial: false });
    }
    builder.memory({ name: 'code', length: 4096 });
    builder.memory({ name: 'sram', length: 4096, public: true });
    const model = builder.finish();

    const makeBody = (emit: (b: JitInstructionBuilder) => void) => {
      const bb = createJitBlockBuilder();
      bb.instruction({ pc: 0, nextPc: 0 }, emit);
      return bb.finish().instructions[0]!.body;
    };

    const makeCountdownStep = (
      coreIndex: number,
      nextPc: number,
      selfPc: number,
      cyclePs: number,
    ) =>
      makeBody((b) => {
        b.writeState(
          `c${coreIndex}_r0`,
          b.subtract(b.readState(`c${coreIndex}_r0`, types.number), b.constant(types.number, 1)),
        );
        b.if(
          b.equal(
            types.number,
            b.readState(`c${coreIndex}_r0`, types.number),
            b.constant(types.number, 0),
          ),
          (done) => {
            done.writeState(`c${coreIndex}_r0`, done.constant(types.number, 16));
            done.writeState(`c${coreIndex}_pc`, done.constant(types.number, nextPc));
          },
          (cont) => cont.writeState(`c${coreIndex}_pc`, cont.constant(types.number, selfPc)),
        );
        b.elapse(cyclePs);
      });

    const c0WriteStep = (cyclePs: number) =>
      makeBody((b) => {
        b.store32le('sram', 0, b.add(b.load32le('sram', 0), b.constant(types.number, 1)));
        b.writeState('c0_pc', b.constant(types.number, 0x100));
        b.elapse(cyclePs);
      });

    const c1ReadAccumStep = (cyclePs: number) =>
      makeBody((b) => {
        b.store32le('sram', 4, b.add(b.load32le('sram', 4), b.load32le('sram', 0)));
        b.writeState('c1_pc', b.constant(types.number, 0x204));
        b.elapse(cyclePs);
      });

    const wasmBlocks: JitWasmBlockProvider = {
      cores: coreConfigs.map((c) => ({
        coreIndex: c.coreIndex,
        runnableBit: c.coreIndex,
        pcState: `c${c.coreIndex}_pc`,
        taggedPcState: `c${c.coreIndex}_taggedPc`,
        readyAtPsState: `c${c.coreIndex}_readyAtPs`,
        readyRemainderState: `c${c.coreIndex}_readyRemainder`,
        cyclePsState: `c${c.coreIndex}_cyclePs`,
        irqDirtyState: `c${c.coreIndex}_irqDirty`,
        syncStates: [`c${c.coreIndex}_r0`],
        u32States: [`c${c.coreIndex}_pc`, `c${c.coreIndex}_r0`],
      })),
      runnableMaskState: 'runnableMask',
      wakeMaskState: 'wakeMask',
      rescheduleState: 'reschedule',
      resetRequestState: 'resetRequest',
      resetHeldState: 'resetHeld',
      padsChangedState: 'padsChanged',
      eventAtPsState: 'eventAtPs',
      lastCoreState: 'lastCore',
      activeCoreState: 'activeCore',
      sharedMemories: ['sram'],
      faultRedirectPc: 0xf000,
      decodeActivePc: (jitPc) => {
        if (jitPc === 0xf000) return undefined;
        const coreIndex = (jitPc >>> 8) - 1;
        if (coreIndex < 0 || coreIndex >= 2) return undefined;
        return { coreIndex, guestPc: jitPc, codeMemory: 'code' };
      },
      encodeActivePc: (_coreIndex, guestPc) => ({ taggedPc: guestPc, jitPc: guestPc }),
      translateBlock: ({ coreIndex, guestPc, cyclePs }) => {
        if (coreIndex === 0) {
          if (guestPc === 0x100) {
            return {
              entryPc: 0x100,
              fallthroughPc: 0x104,
              pcState: 'c0_pc',
              steps: [{ pc: 0x100, cycles: 1, body: makeCountdownStep(0, 0x104, 0x100, cyclePs) }],
            };
          }
          if (guestPc === 0x104) {
            return {
              entryPc: 0x104,
              fallthroughPc: 0x100,
              pcState: 'c0_pc',
              steps: [{ pc: 0x104, cycles: 1, body: c0WriteStep(cyclePs) }],
            };
          }
        } else if (coreIndex === 1) {
          if (guestPc === 0x200) {
            return {
              entryPc: 0x200,
              fallthroughPc: 0x204,
              pcState: 'c1_pc',
              steps: [{ pc: 0x200, cycles: 1, body: c1ReadAccumStep(cyclePs) }],
            };
          }
          if (guestPc === 0x204) {
            return {
              entryPc: 0x204,
              fallthroughPc: 0x200,
              pcState: 'c1_pc',
              steps: [{ pc: 0x204, cycles: 1, body: makeCountdownStep(1, 0x200, 0x204, cyclePs) }],
            };
          }
        }
        return undefined;
      },
    };

    const runWith = (options: Parameters<typeof createBoard>[2]) => {
      let debug!: DeviceDebugAccess;
      const lib = createDeviceLibrary([
        {
          id: 'shared-sync-mcu',
          model,
          create(ctx) {
            debug = ctx.debug!;
            const jit = ctx.attachJit({
              entry: 'c0_pc',
              code: 'code',
              pc: 'jitPc',
              wasmBlocks,
              translate: ((input, block) => {
                if (input.pc === 0xf000) {
                  block.instruction({ pc: 0xf000, nextPc: 0xf000 }, (b) => {
                    const now = b.now();
                    const r0 = b.max(now, b.readState('c0_readyAtPs', types.number));
                    const r1 = b.max(now, b.readState('c1_readyAtPs', types.number));
                    const at = b.min(r0, r1);
                    const last = b.readState('lastCore', types.number);
                    const other = b.select(
                      types.number,
                      b.equal(types.number, last, b.constant(types.number, 0)),
                      (y) => y.constant(types.number, 1),
                      (n) => n.constant(types.number, 0),
                    );
                    const otherAt = b.select(
                      types.number,
                      b.equal(types.number, other, b.constant(types.number, 0)),
                      () => r0,
                      () => r1,
                    );
                    const next = b.select(
                      types.number,
                      b.equal(types.number, otherAt, at),
                      () => other,
                      (e) => e.readState('lastCore', types.number),
                    );
                    b.writeState('activeCore', next);
                    b.writeState(
                      'jitPc',
                      b.select(
                        types.number,
                        b.equal(types.number, next, b.constant(types.number, 0)),
                        (y) => y.readState('c0_taggedPc', types.number),
                        (n) => n.readState('c1_taggedPc', types.number),
                      ),
                    );
                    b.elapse(b.subtract(at, now));
                  });
                  return block.finish();
                }

                const coreIndex = (input.pc >>> 8) - 1;
                block.instruction({ pc: input.pc, nextPc: 0xf000 }, (b) => {
                  b.writeState('lastCore', b.constant(types.number, coreIndex));
                  b.writeState(
                    `c${coreIndex}_readyAtPs`,
                    b.add(b.now(), b.constant(types.number, 4000)),
                  );
                  if (input.pc === 0x100 || input.pc === 0x204) {
                    const nextPc = input.pc === 0x100 ? 0x104 : 0x200;
                    const selfPc = input.pc;
                    b.writeState(
                      `c${coreIndex}_r0`,
                      b.subtract(
                        b.readState(`c${coreIndex}_r0`, types.number),
                        b.constant(types.number, 1),
                      ),
                    );
                    b.if(
                      b.equal(
                        types.number,
                        b.readState(`c${coreIndex}_r0`, types.number),
                        b.constant(types.number, 0),
                      ),
                      (d) => {
                        d.writeState(`c${coreIndex}_r0`, d.constant(types.number, 16));
                        d.writeState(`c${coreIndex}_pc`, d.constant(types.number, nextPc));
                        d.writeState(`c${coreIndex}_taggedPc`, d.constant(types.number, nextPc));
                      },
                      (c) => {
                        c.writeState(`c${coreIndex}_pc`, c.constant(types.number, selfPc));
                        c.writeState(`c${coreIndex}_taggedPc`, c.constant(types.number, selfPc));
                      },
                    );
                  } else if (input.pc === 0x104) {
                    b.store32le(
                      'sram',
                      0,
                      b.add(b.load32le('sram', 0), b.constant(types.number, 1)),
                    );
                    b.writeState('c0_pc', b.constant(types.number, 0x100));
                    b.writeState('c0_taggedPc', b.constant(types.number, 0x100));
                  } else if (input.pc === 0x200) {
                    b.store32le('sram', 4, b.add(b.load32le('sram', 4), b.load32le('sram', 0)));
                    b.writeState('c1_pc', b.constant(types.number, 0x204));
                    b.writeState('c1_taggedPc', b.constant(types.number, 0x204));
                  }
                  b.elapse(0);
                });
                return block.finish();
              }) as JitTranslate,
            });
            ctx.loadBytes('code', new Uint8Array(4096));
            return { sync() {}, dispose: () => jit.dispose() };
          },
        },
      ]);
      const board = createBoard(
        lib,
        { instances: [{ id: 'u1', type: 'shared-sync-mcu' }], nets: [] },
        options,
      );
      try {
        board.runUntil(1_000_000);
        const sramView = new DataView(debug.readMemory('sram', 0, 8).buffer);
        return {
          time: board.time,
          sram0: sramView.getUint32(0, true),
          sram4: sramView.getUint32(4, true),
          c0_pc: debug.readState('c0_pc'),
          c1_pc: debug.readState('c1_pc'),
          c0_r0: debug.readState('c0_r0'),
          c1_r0: debug.readState('c1_r0'),
        };
      } finally {
        board.dispose();
      }
    };

    const ref = runWith({ execution: 'precise' });
    const fast = runWith({ execution: 'throughput', wasmBlockJit: true, wasmBlockSelfLoop: true });
    expect(fast).toEqual(ref);
    expect(fast.sram0).toBeGreaterThan(8);
    expect(fast.sram4).toBeGreaterThan(0);
  });

  it('enforces maskedZeroStates bitmask admission guards (e.g. itState & 0xf)', () => {
    const createModel = (initialItState: number) => {
      const builder = createDeviceBuilder({ name: `MaskedGuardMcu_${initialItState}` });
      for (const [name, initial] of [
        ['pc', 0],
        ['taggedPc', 0],
        ['r0', 0],
        ['itState', initialItState],
        ['readyAtPs', 0],
        ['readyRemainder', 0],
        ['cyclePs', 4000],
        ['lastCore', 0],
        ['runnableMask', 1],
        ['wakeMask', 0],
        ['resetRequest', 0],
        ['eventAtPs', 1_000_000_000],
      ] as const) {
        builder.state({ name, type: types.number, initial });
      }
      for (const name of ['irqDirty', 'reschedule', 'resetHeld', 'padsChanged'] as const) {
        builder.state({ name, type: types.bool, initial: false });
      }
      builder.memory({ name: 'code', length: 4096 });
      return builder.finish();
    };

    const makeBody = (emit: (b: JitInstructionBuilder) => void) => {
      const bb = createJitBlockBuilder();
      bb.instruction({ pc: 0, nextPc: 0 }, emit);
      return bb.finish().instructions[0]!.body;
    };

    const runScenario = (initialItState: number, options: Parameters<typeof createBoard>[2]) => {
      let debug!: DeviceDebugAccess;
      let translateCalls = 0;
      const model = createModel(initialItState);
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
            maskedZeroStates: [{ state: 'itState', mask: 0xf }],
            syncStates: ['r0', 'itState'],
            u32States: ['pc', 'r0', 'itState'],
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
        faultRedirectPc: 0xf000,
        decodeActivePc: (jitPc) =>
          jitPc === 0 ? { coreIndex: 0, guestPc: 0, codeMemory: 'code' } : undefined,
        encodeActivePc: (_coreIndex, guestPc) => ({ taggedPc: guestPc, jitPc: guestPc }),
        translateBlock: ({ cyclePs }) => {
          translateCalls++;
          return {
            entryPc: 0,
            fallthroughPc: 0,
            pcState: 'pc',
            steps: [
              {
                pc: 0,
                cycles: 1,
                body: makeBody((b) => {
                  b.writeState(
                    'r0',
                    b.add(b.readState('r0', types.number), b.constant(types.number, 1)),
                  );
                  b.writeState('pc', b.constant(types.number, 0));
                  b.elapse(cyclePs);
                }),
              },
            ],
          };
        },
      };

      const lib = createDeviceLibrary([
        {
          id: 'masked-guard-mcu',
          model,
          create(ctx) {
            debug = ctx.debug!;
            const jit = ctx.attachJit({
              entry: 'pc',
              code: 'code',
              pc: 'pc',
              wasmBlocks,
              translate: ((input, block) => {
                block.instruction({ pc: input.pc, nextPc: 0 }, (b) => {
                  b.writeState(
                    'r0',
                    b.add(
                      b.readState('r0', types.number),
                      b.select(
                        types.number,
                        b.notEqual(
                          types.number,
                          b.bitAnd(
                            b.readState('itState', types.number),
                            b.constant(types.number, 0xf),
                          ),
                          b.constant(types.number, 0),
                        ),
                        (y) => y.constant(types.number, 2),
                        (n) => n.constant(types.number, 1),
                      ),
                    ),
                  );
                  b.writeState('pc', b.constant(types.number, 0));
                  b.writeState('taggedPc', b.constant(types.number, 0));
                  b.elapse(4000);
                });
                return block.finish();
              }) as JitTranslate,
            });
            ctx.loadBytes('code', new Uint8Array(4096));
            return { sync() {}, dispose: () => jit.dispose() };
          },
        },
      ]);

      const board = createBoard(
        lib,
        { instances: [{ id: 'u1', type: 'masked-guard-mcu' }], nets: [] },
        options,
      );
      try {
        for (let t = 16_000; t <= 80_000; t += 16_000) {
          board.runUntil(t);
        }
        return {
          r0: debug.readState('r0'),
          itState: debug.readState('itState'),
          translateCalls,
        };
      } finally {
        board.dispose();
      }
    };

    // High bits non-zero (0x10), masked low nibble zero => admitted to wasm-bb
    const refAdmit = runScenario(0x10, { execution: 'precise' });
    const fastAdmit = runScenario(0x10, {
      execution: 'throughput',
      wasmBlockJit: true,
      wasmBlockSelfLoop: true,
    });
    expect({ r0: fastAdmit.r0, itState: fastAdmit.itState }).toEqual({
      r0: refAdmit.r0,
      itState: refAdmit.itState,
    });
    expect(fastAdmit.r0).toBe(20);
    expect(fastAdmit.translateCalls).toBe(1);

    // Masked low nibble non-zero (0x18 & 0xf !== 0) => stays in fallback cleanly
    const refFallback = runScenario(0x18, { execution: 'precise' });
    const fastFallback = runScenario(0x18, {
      execution: 'throughput',
      wasmBlockJit: true,
      wasmBlockSelfLoop: true,
    });
    expect({ r0: fastFallback.r0, itState: fastFallback.itState }).toEqual({
      r0: refFallback.r0,
      itState: refFallback.itState,
    });
    expect(fastFallback.r0).toBe(40);
    expect(fastFallback.translateCalls).toBe(0);
  });
});
