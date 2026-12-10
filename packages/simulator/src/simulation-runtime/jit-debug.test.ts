import { createDeviceBuilder, types } from '@mica-js/device-model';
import { describe, expect, it } from 'vitest';
import { createBoard, createDeviceLibrary } from '../runtime';
import type { Instance } from '../runtime/instance';
import { directJitStats } from '../runtime/jit';
import type { Jit } from '../runtime/state';
import {
  SimulationError,
  type DeviceContext,
  type DeviceDebugAccess,
  type JitDebugController,
  type JitTranslateInput,
} from '../types';

function instanceOf(board: ReturnType<typeof createBoard>): Instance {
  return (board as unknown as { instances: readonly Instance[] }).instances[0]!;
}

function jitOf(board: ReturnType<typeof createBoard>): Jit {
  return instanceOf(board).jits[0]!;
}

function debugCpuModel(options: { withFn?: boolean; publicMem?: boolean; bigMem?: boolean } = {}) {
  const b = createDeviceBuilder({ name: 'DebugCpu' });
  b.memory({ name: 'code', length: 32 });
  b.memory({ name: 'ram', length: options.bigMem ? 1_048_600 : 64 });
  if (options.publicMem) b.memory({ name: 'pubMem', public: true, length: 32 });
  b.state({ name: 'pc', type: types.number, initial: 0 });
  b.state({ name: 'acc', type: types.number, initial: 0 });
  b.state({ name: 'steps', type: types.number, initial: 0 });
  b.state({ name: 'faulted', type: types.number, initial: 0 });
  b.state({ name: 'cnt', type: types.number, initial: 0 });
  b.channel({ name: 'trace', direction: 'output', type: types.number, capacity: 256 });
  b.channel({ name: 'ctrl', direction: 'input', type: types.number, capacity: 8 });
  if (options.withFn) {
    b.fn({ name: 'raiseExc', params: [{ name: 'pcVal', type: types.number }] }, (body, args) => {
      body.debugTrap('hardfault', 'exception', 'Illegal opcode', args.pcVal);
      body.writeState('faulted', 1);
      body.redirect(16, 0);
    });
  }
  return b.finish();
}

describe('JIT debugging primitives (RFC 0033)', () => {
  it('hits breakpoints in precise and throughput Direct JIT modes, preserves codeVersion, truncates blocks, and flushes [from, t] sync batches', () => {
    for (const execution of ['precise', 'throughput'] as const) {
      const translateInputs: JitTranslateInput[] = [];
      const syncBatches: { from: number; to: number; traces: number[] }[] = [];
      let dbg!: DeviceDebugAccess;
      let ctrl!: JitDebugController;

      const library = createDeviceLibrary([
        {
          id: 'cpu',
          model: debugCpuModel(),
          create(ctx: DeviceContext) {
            expect(ctx.debug).toBeDefined();
            dbg = ctx.debug!;
            ctx.attachJit({
              entry: 'cpu',
              code: 'code',
              pc: 'pc',
              translate(input, builder) {
                translateInputs.push({
                  pc: input.pc,
                  code: input.code,
                  codeBase: input.codeBase,
                  codeVersion: input.codeVersion,
                  ...(input.debug === undefined ? {} : { debug: input.debug }),
                });
                const startPc = input.pc;
                if (startPc === 0) {
                  // Multi-instruction block [0->2, 2->4, 4->0]; truncate before any non-first breakpoint PC.
                  builder.instruction({ pc: 0, nextPc: 2 }, (body) => {
                    body.writeState('acc', 10);
                    body.writeState('steps', body.add(body.readState('steps', types.number), 1));
                    body.send('trace', 100);
                    body.elapse(10);
                  });
                  if (!input.debug?.breakpoints.has(2)) {
                    builder.instruction({ pc: 2, nextPc: 4 }, (body) => {
                      body.writeState('acc', 20);
                      body.writeState('steps', body.add(body.readState('steps', types.number), 1));
                      body.send('trace', 200);
                      body.elapse(10);
                    });
                    if (!input.debug?.breakpoints.has(4)) {
                      builder.instruction({ pc: 4, nextPc: 0 }, (body) => {
                        body.writeState('acc', 30);
                        body.writeState(
                          'steps',
                          body.add(body.readState('steps', types.number), 1),
                        );
                        body.send('trace', 300);
                        body.elapse(10);
                      });
                    }
                  }
                } else if (startPc === 2) {
                  builder.instruction({ pc: 2, nextPc: 4 }, (body) => {
                    body.writeState('acc', 20);
                    body.writeState('steps', body.add(body.readState('steps', types.number), 1));
                    body.send('trace', 200);
                    body.elapse(10);
                  });
                } else {
                  builder.instruction({ pc: 4, nextPc: 0 }, (body) => {
                    body.writeState('acc', 30);
                    body.writeState('steps', body.add(body.readState('steps', types.number), 1));
                    body.send('trace', 300);
                    body.elapse(10);
                  });
                }
                return builder.finish();
              },
            });
            ctx.loadBytes('code', new Uint8Array([1, 2, 3, 4]), 0);
            ctrl = dbg.getJitController('cpu');
            return {
              sync(batch) {
                const outputs = (batch.outputs as { trace: readonly { value: number }[] }).trace;
                syncBatches.push({
                  from: batch.from,
                  to: batch.to,
                  traces: outputs.map((m) => m.value),
                });
              },
              dispose() {},
            };
          },
        },
      ]);

      const board = createBoard(
        library,
        { instances: [{ id: 'cpu0', type: 'cpu' }], nets: [] },
        { execution },
      );

      // Run a full loop first with debugging inactive: `input.debug` must be omitted.
      board.runUntil(30);
      expect(board.lastStop).toEqual({ kind: 'target' });
      expect(translateInputs.every((t) => t.debug === undefined)).toBe(true);
      const baseCodeVersion = translateInputs[0]!.codeVersion;
      if (execution === 'throughput') {
        expect(directJitStats(jitOf(board))!.directCalls).toBeGreaterThan(0);
      }

      // Now set a breakpoint at PC=2 (loop starts at PC=0 again).
      const beforeBpCount = translateInputs.length;
      ctrl.setBreakpoints(new Set([2]));
      board.runUntil(100);
      expect(board.status).toBe('ready');
      expect(board.time).toBe(40);
      expect(board.lastStop).toEqual({
        kind: 'trap',
        instanceId: 'cpu0',
        entry: 'cpu',
        reason: 'breakpoint',
        pc: 2,
      });
      // Must stop BEFORE PC=2 writes acc=20 or emits trace 200.
      expect(dbg.readState('pc')).toBe(2);
      expect(dbg.readState('acc')).toBe(10);
      expect(syncBatches.at(-1)).toEqual({ from: 30, to: 40, traces: [100] });

      // Block translated while breakpoint=2 was truncated at PC=2 and saw identical codeVersion.
      const retranslated = translateInputs.slice(beforeBpCount);
      expect(retranslated.length).toBeGreaterThanOrEqual(1);
      expect(retranslated[0]!.debug).toEqual({
        singleInstruction: false,
        breakpoints: new Set([2]),
      });
      expect(retranslated.some((t) => t.codeVersion !== baseCodeVersion)).toBe(false);

      // Continue executes PC=2 once, loops 2 -> 4 -> 0 -> 2, and traps again at PC=2 (t=70).
      ctrl.armStep('continue');
      board.runUntil(200);
      expect(board.time).toBe(70);
      expect(board.lastStop).toEqual({
        kind: 'trap',
        instanceId: 'cpu0',
        entry: 'cpu',
        reason: 'breakpoint',
        pc: 2,
      });
      expect(dbg.readState('pc')).toBe(2);
      expect(dbg.readState('acc')).toBe(10);
      expect(syncBatches.at(-1)).toEqual({ from: 40, to: 70, traces: [200, 300, 100] });

      // Clearing breakpoints lets execution reach target cleanly.
      ctrl.setBreakpoints(new Set());
      ctrl.armStep('continue');
      board.runUntil(100);
      expect(board.time).toBe(100);
      expect(board.lastStop).toEqual({ kind: 'target' });
    }
  });

  it('catches breakpoints placed at a declared delays busy-wait loop head', () => {
    let dbg!: DeviceDebugAccess;
    let ctrl!: JitDebugController;
    const library = createDeviceLibrary([
      {
        id: 'cpu',
        model: debugCpuModel(),
        create(ctx: DeviceContext) {
          dbg = ctx.debug!;
          ctx.attachJit({
            entry: 'cpu',
            code: 'code',
            pc: 'pc',
            delays: new Map([[4, { counter: 'cnt', cycles: 10 }]]),
            translate(input, builder) {
              if (input.pc === 0) {
                builder.instruction({ pc: 0, nextPc: 4 }, (body) => {
                  body.writeState('cnt', 5);
                  body.elapse(10);
                });
              } else {
                builder.instruction({ pc: 4, nextPc: 8 }, (body) => {
                  const c = body.subtract(body.readState('cnt', types.number), 1);
                  body.writeState('cnt', c);
                  body.if(body.greaterThan(c, 0), (yes) => {
                    yes.redirect(4, 10);
                  });
                  body.elapse(10);
                });
              }
              return builder.finish();
            },
          });
          ctx.loadBytes('code', new Uint8Array(32));
          ctrl = dbg.getJitController('cpu');
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const board = createBoard(
      library,
      { instances: [{ id: 'cpu0', type: 'cpu' }], nets: [] },
      { execution: 'throughput' },
    );
    // Enter delay loop first and burn 1 round before stopping cleanly at target.
    board.runUntil(20);
    expect(dbg.readState('pc')).toBe(4);
    expect(dbg.readState('cnt')).toBe(4);

    // Arm breakpoint on delay loop head 4: must trap immediately before decrementing cnt from 4 -> 3.
    ctrl.setBreakpoints(new Set([4]));
    board.runUntil(100);
    expect(board.time).toBe(20);
    expect(board.lastStop).toEqual({
      kind: 'trap',
      instanceId: 'cpu0',
      entry: 'cpu',
      reason: 'breakpoint',
      pc: 4,
    });
    expect(dbg.readState('cnt')).toBe(4);
  });

  it('supports singleInstruction stepping across guest PCs, transparent service PCs, self-jumps, and breakpoints', () => {
    for (const customFilter of [false, true]) {
      const translateInputs: JitTranslateInput[] = [];
      let dbg!: DeviceDebugAccess;
      let ctrl!: JitDebugController;

      const library = createDeviceLibrary([
        {
          id: 'cpu',
          model: debugCpuModel(),
          create(ctx: DeviceContext) {
            dbg = ctx.debug!;
            // Primary code length is 32 -> PCs >= 0x20 are outside codeRegions when customFilter=false.
            ctx.attachJit({
              entry: 'cpu',
              code: 'code',
              pc: 'pc',
              ...(customFilter ? { debug: { isGuestPc: (pc) => pc < 16 } } : {}),
              translate(input, builder) {
                translateInputs.push({
                  pc: input.pc,
                  code: input.code,
                  codeBase: input.codeBase,
                  codeVersion: input.codeVersion,
                  ...(input.debug === undefined ? {} : { debug: input.debug }),
                });
                const servicePc1 = customFilter ? 20 : 0x100;
                const servicePc2 = customFilter ? 24 : 0x104;
                if (input.pc === 0) {
                  // Guest 0 enters service routine servicePc1
                  builder.instruction({ pc: 0, nextPc: servicePc1 }, (body) => {
                    body.writeState('steps', 1);
                    body.elapse(10);
                  });
                } else if (input.pc === servicePc1) {
                  builder.instruction({ pc: servicePc1, nextPc: servicePc2 }, (body) => {
                    body.writeState('steps', 2);
                    body.elapse(5);
                  });
                } else if (input.pc === servicePc2) {
                  builder.instruction({ pc: servicePc2, nextPc: 4 }, (body) => {
                    body.writeState('steps', 3);
                    body.elapse(5);
                  });
                } else if (input.pc === 4) {
                  // Guest 4 jumps to guest 8
                  builder.instruction({ pc: 4, nextPc: 8 }, (body) => {
                    body.writeState('steps', 4);
                    body.elapse(10);
                  });
                } else if (input.pc === 8) {
                  // Guest 8 is a self-jump
                  builder.instruction({ pc: 8, nextPc: 8 }, (body) => {
                    body.writeState('acc', body.add(body.readState('acc', types.number), 1));
                    body.elapse(10);
                  });
                }
                return builder.finish();
              },
            });
            ctx.loadBytes('code', new Uint8Array(32));
            ctrl = dbg.getJitController('cpu');
            return { sync() {}, dispose() {} };
          },
        },
      ]);

      const board = createBoard(
        library,
        { instances: [{ id: 'cpu0', type: 'cpu' }], nets: [] },
        { execution: 'throughput' },
      );

      // Step from guest PC=0: must pass transparently through servicePc1 & servicePc2 and land at guest PC=4.
      ctrl.armStep('instruction');
      board.runUntil(100);
      expect(board.lastStop).toEqual({
        kind: 'trap',
        instanceId: 'cpu0',
        entry: 'cpu',
        reason: 'step',
        pc: 4,
      });
      expect(board.time).toBe(20);
      expect(dbg.readState('steps')).toBe(3);
      expect(translateInputs.every((t) => t.debug?.singleInstruction === true)).toBe(true);

      // Put a breakpoint at PC=8, step off PC=4 onto PC=8: traps with reason 'step'.
      ctrl.setBreakpoints(new Set([8]));
      ctrl.armStep('instruction');
      board.runUntil(100);
      expect(board.lastStop).toEqual({
        kind: 'trap',
        instanceId: 'cpu0',
        entry: 'cpu',
        reason: 'step',
        pc: 8,
      });
      expect(board.time).toBe(30);
      expect(dbg.readState('steps')).toBe(4);
      expect(dbg.readState('acc')).toBe(0);

      // Continue from stepped-onto breakpoint at PC=8: executes PC=8 once (acc=1) then hits breakpoint at 8 on loop!
      ctrl.armStep('continue');
      board.runUntil(100);
      expect(board.time).toBe(40);
      expect(dbg.readState('acc')).toBe(1);
      expect(board.lastStop).toEqual({
        kind: 'trap',
        instanceId: 'cpu0',
        entry: 'cpu',
        reason: 'breakpoint',
        pc: 8,
      });

      // Step self-jump at PC=8 while still on breakpoint: executes PC=8 once (acc=2) and traps with reason 'step' at PC=8.
      ctrl.armStep('instruction');
      board.runUntil(100);
      expect(board.time).toBe(50);
      expect(dbg.readState('acc')).toBe(2);
      expect(board.lastStop).toEqual({
        kind: 'trap',
        instanceId: 'cpu0',
        entry: 'cpu',
        reason: 'step',
        pc: 8,
      });
    }
  });

  it('handles software-breakpoint and exception debugTrap across generic & Direct JIT and ignores non-guest PCs', () => {
    for (const execution of ['precise', 'throughput'] as const) {
      let dbg!: DeviceDebugAccess;
      let ctrl!: JitDebugController;

      const library = createDeviceLibrary([
        {
          id: 'cpu',
          model: debugCpuModel({ withFn: true }),
          create(ctx: DeviceContext) {
            dbg = ctx.debug!;
            ctx.attachJit({
              entry: 'cpu',
              code: 'code',
              pc: 'pc',
              translate(input, builder) {
                switch (input.pc) {
                  case 0:
                    builder.instruction({ pc: 0, nextPc: 4 }, (body) => {
                      body.debugTrap('bkpt', 'software-breakpoint', 'BKPT #0');
                      body.writeState('steps', 99);
                      body.stop();
                    });
                    break;
                  case 4:
                    builder.instruction({ pc: 4, nextPc: 8 }, (body) => {
                      body.call('raiseExc', 4);
                      body.elapse(10);
                    });
                    break;
                  case 8:
                    builder.instruction({ pc: 8, nextPc: 12 }, (body) => {
                      body.writeState('acc', 77);
                      body.elapse(10);
                    });
                    break;
                  case 16:
                  default:
                    builder.instruction({ pc: 16, nextPc: 16 }, (body) => {
                      body.writeState('steps', body.add(body.readState('steps', types.number), 1));
                      body.elapse(10);
                    });
                    break;
                }
                return builder.finish();
              },
            });
            ctx.loadBytes('code', new Uint8Array(32));
            ctrl = dbg.getJitController('cpu');
            return { sync() {}, dispose() {} };
          },
        },
      ]);

      // 1) With trap filters inactive, normal hardware semantics run: software-breakpoint executes stop() at PC=0.
      const inactiveBoard = createBoard(
        library,
        { instances: [{ id: 'cpu0', type: 'cpu' }], nets: [] },
        { execution },
      );
      inactiveBoard.runUntil(50);
      expect(inactiveBoard.lastStop).toEqual({ kind: 'target' });
      expect(dbg.readState('steps')).toBe(99);
      expect(dbg.readState('pc')).toBe(4);
      inactiveBoard.dispose();

      // 2) With filters enabled, Direct/Generic traps fire cleanly and resume per RFC 0033.
      const board = createBoard(
        library,
        { instances: [{ id: 'cpu0', type: 'cpu' }], nets: [] },
        { execution },
      );
      ctrl.setTrapFilters(new Set(['bkpt', 'hardfault']));
      board.runUntil(100);
      expect(board.lastStop).toEqual({
        kind: 'trap',
        instanceId: 'cpu0',
        entry: 'cpu',
        reason: 'software-breakpoint',
        pc: 0,
        detail: 'BKPT #0',
      });
      expect(dbg.readState('pc')).toBe(0);
      expect(dbg.readState('steps')).toBe(0);

      // Resume with stepInstruction: skips software-breakpoint body and stops at next guest PC=4!
      ctrl.armStep('instruction');
      board.runUntil(100);
      expect(board.lastStop).toEqual({
        kind: 'trap',
        instanceId: 'cpu0',
        entry: 'cpu',
        reason: 'step',
        pc: 4,
      });
      expect(dbg.readState('steps')).toBe(0);

      // Continue hits helper exception trap at PC=4 BEFORE raiseExc writes faulted=1 or redirects to 16.
      ctrl.armStep('continue');
      board.runUntil(100);
      expect(board.lastStop).toEqual({
        kind: 'trap',
        instanceId: 'cpu0',
        entry: 'cpu',
        reason: 'exception',
        pc: 4,
        detail: 'Illegal opcode',
      });
      expect(dbg.readState('pc')).toBe(4);
      expect(dbg.readState('faulted')).toBe(0);

      // Continue after exception trap falls through into hardware exception handler (faulted=1, redirect to 16).
      ctrl.armStep('continue');
      board.runUntil(30);
      expect(board.lastStop).toEqual({ kind: 'target' });
      expect(dbg.readState('faulted')).toBe(1);
      expect(dbg.readState('pc')).toBe(16);
      expect(dbg.readState('steps')).toBe(3);
      board.dispose();

      // 3) Non-guest service PC debugTrap (0x200 >= 32) is ignored even with active 'hardfault' filter.
      let svcDbg!: DeviceDebugAccess;
      const svcLib = createDeviceLibrary([
        {
          id: 'cpu',
          model: debugCpuModel({ withFn: true }),
          create(ctx: DeviceContext) {
            svcDbg = ctx.debug!;
            ctx.attachJit({
              entry: 'cpu',
              code: 'code',
              pc: 'pc',
              translate(input, builder) {
                if (input.pc === 0) {
                  builder.instruction({ pc: 0, nextPc: 0x200 }, (body) => {
                    body.elapse(5);
                  });
                } else if (input.pc === 0x200) {
                  builder.instruction({ pc: 0x200, nextPc: 12 }, (body) => {
                    body.debugTrap('hardfault', 'exception', 'service fault', 0x200);
                    body.writeState('acc', 123);
                    body.elapse(5);
                  });
                } else {
                  builder.instruction({ pc: 12, nextPc: 12 }, (body) => {
                    body.elapse(10);
                  });
                }
                return builder.finish();
              },
            });
            ctx.loadBytes('code', new Uint8Array(32));
            return { sync() {}, dispose() {} };
          },
        },
      ]);
      const sb = createBoard(
        svcLib,
        { instances: [{ id: 'cpu0', type: 'cpu' }], nets: [] },
        { execution },
      );
      svcDbg.getJitController('cpu').setTrapFilters(new Set(['hardfault']));
      sb.runUntil(20);
      expect(sb.lastStop).toEqual({ kind: 'target' });
      expect(svcDbg.readState('acc')).toBe(123);
      sb.dispose();
    }
  });

  it('enforces idle phase, memory bounds/copies, Direct JIT dirty bank visibility, faulted inspection, and entry lookup', () => {
    let initError: unknown;
    let translateError: unknown;
    let syncError: unknown;
    let dbg!: DeviceDebugAccess;

    const library = createDeviceLibrary([
      {
        id: 'cpu',
        model: debugCpuModel({ publicMem: true, bigMem: true }),
        create(ctx: DeviceContext) {
          dbg = ctx.debug!;
          // Initialize phase is NOT idle -> readState and readMemory must throw INVALID_CALL_STATE.
          try {
            dbg.readState('pc');
          } catch (error) {
            initError = error;
          }
          expect(() => dbg.getJitController('missing')).toThrow(SimulationError);
          try {
            dbg.getJitController('missing');
          } catch (error) {
            expect((error as SimulationError).code).toBe('INVALID_BINDING');
          }

          ctx.attachJit({
            entry: 'cpu',
            code: 'code',
            pc: 'pc',
            translate(_input, builder) {
              try {
                dbg.readMemory('ram', 0, 4);
              } catch (error) {
                translateError = error;
              }
              builder.instruction({ pc: 0, nextPc: 4 }, (body) => {
                // In throughput mode, acc and ram/pubMem are written via Direct JIT.
                body.writeState('acc', 42);
                body.store8('ram', 0, 0xaa);
                body.store8('ram', 1, 0xbb);
                body.store8('ram', 2, 0xcc);
                body.store8('ram', 3, 0xdd);
                body.store8('pubMem', 0, 0x10);
                body.store8('pubMem', 1, 0x20);
                body.store8('pubMem', 2, 0x30);
                body.store8('pubMem', 3, 0x40);
                body.elapse(10);
              });
              builder.instruction({ pc: 4, nextPc: 8 }, (body) => {
                body.writeState('steps', 7);
                body.elapse(10);
              });
              builder.instruction({ pc: 8, nextPc: 8 }, (body) => {
                body.assert(false, () => 'intentional fault');
                body.elapse(10);
              });
              return builder.finish();
            },
          });
          ctx.loadBytes('code', Uint8Array.from([0x11, 0x22, 0x33, 0x44]));

          return {
            sync() {
              try {
                dbg.readState('acc');
              } catch (error) {
                syncError = error;
              }
            },
            dispose() {},
          };
        },
      },
    ]);

    const board = createBoard(
      library,
      { instances: [{ id: 'cpu0', type: 'cpu' }], nets: [] },
      { execution: 'throughput' },
    );
    expect(initError).toBeInstanceOf(SimulationError);
    expect((initError as SimulationError).code).toBe('INVALID_CALL_STATE');

    // Run until PC=8 triggers breakpoint right after PC=0 & PC=4 ran in Direct JIT!
    const ctrl = dbg.getJitController('cpu');
    ctrl.setBreakpoints(new Set([8]));
    board.runUntil(50);

    expect(translateError).toBeInstanceOf(SimulationError);
    expect((translateError as SimulationError).code).toBe('INVALID_CALL_STATE');
    expect(syncError).toBeInstanceOf(SimulationError);
    expect((syncError as SimulationError).code).toBe('INVALID_CALL_STATE');

    // Direct JIT state updates must be visible via readState during idle.
    expect(dbg.readState('pc')).toBe(8);
    expect(dbg.readState('acc')).toBe(42);
    expect(dbg.readState('steps')).toBe(7);

    // readMemory reads private, public, and code memories as independent copies without mutating versions.
    const ramSlot = instanceOf(board).memoryResources.get('ram')!;
    const ramBeforeVersion = ramSlot.version;
    const ramSlice = dbg.readMemory('ram', 1, 2);
    expect(Array.from(ramSlice)).toEqual([0xbb, 0xcc]);
    ramSlice[0] = 0xff;
    expect(Array.from(dbg.readMemory('ram', 1, 2))).toEqual([0xbb, 0xcc]);
    expect(Array.from(dbg.readMemory('pubMem', 0, 4))).toEqual([0x10, 0x20, 0x30, 0x40]);
    expect(Array.from(dbg.readMemory('code', 0, 4))).toEqual([0x11, 0x22, 0x33, 0x44]);
    expect(ramSlot.version).toBe(ramBeforeVersion);

    // 1_048_576 byte max read limit and bounds checks.
    expect(dbg.readMemory('ram', 0, 1_048_576).length).toBe(1_048_576);
    expect(() => dbg.readMemory('ram', 0, 1_048_577)).toThrow(RangeError);
    expect(() => dbg.readMemory('ram', -1, 1)).toThrow(RangeError);
    expect(() => dbg.readMemory('ram', 1_048_600, 1)).toThrow(RangeError);

    // Controller input validation.
    expect(() => ctrl.setBreakpoints(new Set([-1]))).toThrow(TypeError);
    expect(() => ctrl.setTrapFilters(new Set(['']))).toThrow(TypeError);
    expect(() => ctrl.armStep('invalid' as 'continue')).toThrow(TypeError);

    // Trigger assertion fault at PC=8 -> board becomes faulted, still idle & inspectable.
    ctrl.setBreakpoints(new Set());
    ctrl.armStep('continue');
    expect(() => board.runUntil(100)).toThrow(SimulationError);
    expect(board.status).toBe('faulted');
    expect(dbg.readState('acc')).toBe(42);
    expect(Array.from(dbg.readMemory('ram', 0, 4))).toEqual([0xaa, 0xbb, 0xcc, 0xdd]);
  });
});
