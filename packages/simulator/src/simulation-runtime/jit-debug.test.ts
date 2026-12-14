import { createDeviceBuilder, types } from '@mica-js/device-model';
import { describe, expect, it } from 'vitest';
import { createBoard, createDeviceLibrary } from '../runtime';
import type { Instance } from '../runtime/instance';
import { directJitStats } from '../runtime/jit';
import type { Jit } from '../runtime/state';
import {
  SimulationError,
  type BoardTrapEvent,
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
      const traps: BoardTrapEvent[] = [];
      board.onDidTrap((trap) => traps.push(trap));

      // Run a full loop first with debugging inactive: `input.debug` must be omitted.
      board.runUntil(30);
      expect(traps).toEqual([]);
      expect(ctrl.halted).toBe(false);
      expect(translateInputs.every((t) => t.debug === undefined)).toBe(true);
      const baseCodeVersion = translateInputs[0]!.codeVersion;
      if (execution === 'throughput') {
        expect(directJitStats(jitOf(board))!.directCalls).toBeGreaterThan(0);
      }

      // Now set a breakpoint at PC=2 (loop starts at PC=0 again).
      // Under device-level halting, `board.runUntil(100)` reaches 100 while cpu0 halts at t=40.
      const beforeBpCount = translateInputs.length;
      ctrl.setBreakpoints(new Set([2]));
      board.runUntil(100);
      expect(board.status).toBe('ready');
      expect(board.time).toBe(100);
      expect(ctrl.halted).toBe(true);
      expect(traps).toEqual([
        {
          instanceId: 'cpu0',
          entry: 'cpu',
          reason: 'breakpoint',
          pc: 2,
          time: 40,
        },
      ]);
      // Must halt BEFORE PC=2 writes acc=20 or emits trace 200.
      expect(dbg.readState('pc')).toBe(2);
      expect(dbg.readState('acc')).toBe(10);
      expect(syncBatches.at(-1)).toEqual({ from: 30, to: 100, traces: [100] });

      // Block translated while breakpoint=2 was truncated at PC=2 and saw identical codeVersion.
      const retranslated = translateInputs.slice(beforeBpCount);
      expect(retranslated.length).toBeGreaterThanOrEqual(1);
      expect(retranslated[0]!.debug).toEqual({
        singleInstruction: false,
        breakpoints: new Set([2]),
      });
      expect(retranslated.some((t) => t.codeVersion !== baseCodeVersion)).toBe(false);

      // Resuming at t=100 executes PC=2 once, loops 2 -> 4 -> 0 -> 2, and traps again at PC=2 (t=130).
      traps.length = 0;
      ctrl.armStep('continue');
      ctrl.resume();
      expect(ctrl.halted).toBe(false);
      board.runUntil(200);
      expect(board.time).toBe(200);
      expect(ctrl.halted).toBe(true);
      expect(traps).toEqual([
        {
          instanceId: 'cpu0',
          entry: 'cpu',
          reason: 'breakpoint',
          pc: 2,
          time: 130,
        },
      ]);
      expect(dbg.readState('pc')).toBe(2);
      expect(dbg.readState('acc')).toBe(10);
      expect(syncBatches.at(-1)).toEqual({ from: 100, to: 200, traces: [200, 300, 100] });

      // Clearing breakpoints and resuming lets execution reach target cleanly.
      traps.length = 0;
      ctrl.setBreakpoints(new Set());
      ctrl.armStep('continue');
      ctrl.resume();
      board.runUntil(230);
      expect(board.time).toBe(230);
      expect(ctrl.halted).toBe(false);
      expect(traps).toEqual([]);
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
    const traps: BoardTrapEvent[] = [];
    board.onDidTrap((trap) => traps.push(trap));
    // Enter delay loop first and burn 1 round before stopping cleanly at target.
    board.runUntil(20);
    expect(dbg.readState('pc')).toBe(4);
    expect(dbg.readState('cnt')).toBe(4);

    // Arm breakpoint on delay loop head 4: traps at t=20 while board advances to 100.
    ctrl.setBreakpoints(new Set([4]));
    board.runUntil(100);
    expect(board.time).toBe(100);
    expect(ctrl.halted).toBe(true);
    expect(traps).toEqual([
      {
        instanceId: 'cpu0',
        entry: 'cpu',
        reason: 'breakpoint',
        pc: 4,
        time: 20,
      },
    ]);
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
      const traps: BoardTrapEvent[] = [];
      board.onDidTrap((trap) => traps.push(trap));

      // Step from guest PC=0: passes transparently through servicePc1 & servicePc2 and halts at guest PC=4 (t=20).
      ctrl.armStep('instruction');
      board.runUntil(100);
      expect(traps).toEqual([
        {
          instanceId: 'cpu0',
          entry: 'cpu',
          reason: 'step',
          pc: 4,
          time: 20,
        },
      ]);
      expect(ctrl.halted).toBe(true);
      expect(board.time).toBe(100);
      expect(dbg.readState('steps')).toBe(3);
      expect(translateInputs.every((t) => t.debug?.singleInstruction === true)).toBe(true);

      // Put a breakpoint at PC=8, step off PC=4 onto PC=8: traps with reason 'step' at t=110.
      traps.length = 0;
      ctrl.setBreakpoints(new Set([8]));
      ctrl.armStep('instruction');
      ctrl.resume();
      board.runUntil(200);
      expect(traps).toEqual([
        {
          instanceId: 'cpu0',
          entry: 'cpu',
          reason: 'step',
          pc: 8,
          time: 110,
        },
      ]);
      expect(ctrl.halted).toBe(true);
      expect(board.time).toBe(200);
      expect(dbg.readState('steps')).toBe(4);
      expect(dbg.readState('acc')).toBe(0);

      // Continue from stepped-onto breakpoint at PC=8: executes PC=8 once (acc=1) then hits breakpoint at 8 on loop (t=210)!
      traps.length = 0;
      ctrl.armStep('continue');
      ctrl.resume();
      board.runUntil(300);
      expect(board.time).toBe(300);
      expect(ctrl.halted).toBe(true);
      expect(dbg.readState('acc')).toBe(1);
      expect(traps).toEqual([
        {
          instanceId: 'cpu0',
          entry: 'cpu',
          reason: 'breakpoint',
          pc: 8,
          time: 210,
        },
      ]);

      // Step self-jump at PC=8 while still on breakpoint: executes PC=8 once (acc=2) and traps with reason 'step' at PC=8 (t=310).
      traps.length = 0;
      ctrl.armStep('instruction');
      ctrl.resume();
      board.runUntil(400);
      expect(board.time).toBe(400);
      expect(ctrl.halted).toBe(true);
      expect(dbg.readState('acc')).toBe(2);
      expect(traps).toEqual([
        {
          instanceId: 'cpu0',
          entry: 'cpu',
          reason: 'step',
          pc: 8,
          time: 310,
        },
      ]);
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
      const inactiveTraps: BoardTrapEvent[] = [];
      inactiveBoard.onDidTrap((trap) => inactiveTraps.push(trap));
      inactiveBoard.runUntil(50);
      expect(inactiveTraps).toEqual([]);
      expect(dbg.readState('steps')).toBe(99);
      expect(dbg.readState('pc')).toBe(4);
      inactiveBoard.dispose();

      // 2) With filters enabled, Direct/Generic traps fire cleanly and resume per RFC 0033.
      const board = createBoard(
        library,
        { instances: [{ id: 'cpu0', type: 'cpu' }], nets: [] },
        { execution },
      );
      const traps: BoardTrapEvent[] = [];
      board.onDidTrap((trap) => traps.push(trap));
      ctrl.setTrapFilters(new Set(['bkpt', 'hardfault']));
      board.runUntil(100);
      expect(traps).toEqual([
        {
          instanceId: 'cpu0',
          entry: 'cpu',
          reason: 'software-breakpoint',
          pc: 0,
          time: 0,
          detail: 'BKPT #0',
        },
      ]);
      expect(ctrl.halted).toBe(true);
      expect(dbg.readState('pc')).toBe(0);
      expect(dbg.readState('steps')).toBe(0);

      // Resume with stepInstruction: skips software-breakpoint body and stops at next guest PC=4!
      traps.length = 0;
      ctrl.armStep('instruction');
      ctrl.resume();
      board.runUntil(150);
      expect(traps).toEqual([
        {
          instanceId: 'cpu0',
          entry: 'cpu',
          reason: 'step',
          pc: 4,
          time: 100,
        },
      ]);
      expect(ctrl.halted).toBe(true);
      expect(dbg.readState('steps')).toBe(0);

      // Continue hits helper exception trap at PC=4 BEFORE raiseExc writes faulted=1 or redirects to 16.
      traps.length = 0;
      ctrl.armStep('continue');
      ctrl.resume();
      board.runUntil(200);
      expect(traps).toEqual([
        {
          instanceId: 'cpu0',
          entry: 'cpu',
          reason: 'exception',
          pc: 4,
          time: 150,
          detail: 'Illegal opcode',
        },
      ]);
      expect(ctrl.halted).toBe(true);
      expect(dbg.readState('pc')).toBe(4);
      expect(dbg.readState('faulted')).toBe(0);

      // Continue after exception trap falls through into hardware exception handler (faulted=1, redirect to 16).
      traps.length = 0;
      ctrl.armStep('continue');
      ctrl.resume();
      board.runUntil(230);
      expect(traps).toEqual([]);
      expect(ctrl.halted).toBe(false);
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
      const sbTraps: BoardTrapEvent[] = [];
      sb.onDidTrap((trap) => sbTraps.push(trap));
      svcDbg.getJitController('cpu').setTrapFilters(new Set(['hardfault']));
      sb.runUntil(20);
      expect(sbTraps).toEqual([]);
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

    // Trigger assertion fault at PC=8 -> resume first, then board becomes faulted, still idle & inspectable.
    ctrl.setBreakpoints(new Set());
    ctrl.armStep('continue');
    ctrl.resume();
    expect(() => board.runUntil(100)).toThrow(SimulationError);
    expect(board.status).toBe('faulted');
    expect(dbg.readState('acc')).toBe(42);
    expect(Array.from(dbg.readMemory('ram', 0, 4))).toEqual([0xaa, 0xbb, 0xcc, 0xdd]);
  });

  it('halts only the trapping MCU while other MCUs, DDL peripherals, pin drives, and board fusion keep advancing, and supports resetInstance', () => {
    const bCpu = createDeviceBuilder({ name: 'DualCpu' });
    bCpu.memory({ name: 'code', length: 32 });
    bCpu.memory({ name: 'ram', length: 16 });
    bCpu.state({ name: 'pc', type: types.number, initial: 0 });
    bCpu.state({ name: 'acc', type: types.number, initial: 0 });
    bCpu.pin({ name: 'out', low: 0.8, high: 2.0 });
    bCpu.pin({ name: 'vdd' });
    const dualCpuIr = bCpu.finish();

    const bVdd = createDeviceBuilder({ name: 'VddRail' });
    bVdd.pin({ name: 'v5' });
    const vddIr = bVdd.finish();

    const bTicker = createDeviceBuilder({ name: 'DdlTicker' });
    bTicker.state({ name: 'tickCount', type: types.number, initial: 0 });
    bTicker.start((body) => {
      body.loop((loop) => {
        loop.writeState('tickCount', loop.add(loop.readState('tickCount', types.number), 1));
        loop.wait(10);
      });
    });
    const tickerIr = bTicker.finish();

    const debugs = new Map<string, DeviceDebugAccess>();
    const ctrls = new Map<string, JitDebugController>();
    let nextId = 0;

    const library = createDeviceLibrary([
      {
        id: 'cpu',
        model: dualCpuIr,
        create(ctx: DeviceContext) {
          const slot = nextId === 0 ? 'mcu1' : nextId === 1 ? 'mcu2' : 'mcu1';
          nextId++;
          const dbg = ctx.debug!;
          debugs.set(slot, dbg);
          ctx.attachJit({
            entry: 'cpu',
            code: 'code',
            pc: 'pc',
            translate(input, builder) {
              if (input.pc === 0) {
                builder.instruction({ pc: 0, nextPc: 4 }, (body) => {
                  body.writeState('acc', 1);
                  body.store8('ram', 0, 0x55);
                  body.writeIntent('out', body.combineIntents(body.resistor(body.pin('vdd'), 100)));
                  body.elapse(10);
                });
              } else {
                builder.instruction({ pc: 4, nextPc: 4 }, (body) => {
                  body.writeState('acc', body.add(body.readState('acc', types.number), 10));
                  body.elapse(10);
                });
              }
              return builder.finish();
            },
          });
          ctx.loadBytes('code', new Uint8Array(32));
          ctrls.set(slot, dbg.getJitController('cpu'));
          return { sync() {}, dispose() {} };
        },
      },
      {
        id: 'vdd',
        model: vddIr,
        create() {
          return { sync() {}, dispose() {} };
        },
      },
      {
        id: 'ticker',
        model: tickerIr,
        create(ctx: DeviceContext) {
          debugs.set('ticker', ctx.debug!);
          return { sync() {}, dispose() {} };
        },
      },
    ]);

    const board = createBoard(
      library,
      {
        instances: [
          { id: 'mcu1', type: 'cpu' },
          { id: 'mcu2', type: 'cpu' },
          { id: 'vdd0', type: 'vdd' },
          { id: 'tick0', type: 'ticker' },
        ],
        nets: [
          {
            id: 'net_vdd',
            voltage: 5,
            pins: [
              { instance: 'vdd0', pin: 'v5' },
              { instance: 'mcu1', pin: 'vdd' },
              { instance: 'mcu2', pin: 'vdd' },
            ],
          },
          { id: 'net_out1', pins: [{ instance: 'mcu1', pin: 'out' }] },
          { id: 'net_out2', pins: [{ instance: 'mcu2', pin: 'out' }] },
        ],
      },
      { execution: 'throughput', boardFusion: true },
    );

    const traps: BoardTrapEvent[] = [];
    board.onDidTrap((trap) => traps.push(trap));

    // Breakpoint at PC=4 on mcu1 only.
    ctrls.get('mcu1')!.setBreakpoints(new Set([4]));
    board.runUntil(50);

    expect(board.time).toBe(50);
    expect(traps).toEqual([
      { instanceId: 'mcu1', entry: 'cpu', reason: 'breakpoint', pc: 4, time: 10 },
    ]);
    expect(ctrls.get('mcu1')!.halted).toBe(true);
    expect(ctrls.get('mcu2')!.halted).toBe(false);
    // mcu1 ran PC=0 (acc=1) then halted at PC=4 before PC=4's acc+=10.
    expect(debugs.get('mcu1')!.readState('acc')).toBe(1);
    expect(debugs.get('mcu1')!.readState('pc')).toBe(4);
    // mcu2 and DDL ticker ran unimpeded through t=50 (mcu2: PC=0 + 4 rounds of PC=4 = 1 + 40 = 41).
    expect(debugs.get('mcu2')!.readState('acc')).toBe(41);
    expect(debugs.get('ticker')!.readState('tickCount')).toBe(6);
    // mcu1 holds its last driven pin level while halted.
    const samples = board.readPinSamples!();
    expect(samples.find((s) => s.instanceId === 'mcu1' && s.pin === 'out')?.voltage).toBe(5);

    // Resuming mcu1 at t=50 starts cleanly from t=50 (no catch-up).
    traps.length = 0;
    ctrls.get('mcu1')!.setBreakpoints(new Set());
    ctrls.get('mcu1')!.resume();
    board.runUntil(70);
    expect(board.time).toBe(70);
    expect(debugs.get('mcu1')!.readState('acc')).toBe(21);
    expect(debugs.get('mcu2')!.readState('acc')).toBe(61);

    // Chip-level resetInstance('mcu1') resets only mcu1 at t=70 while keeping mcu2 & ticker intact.
    board.resetInstance('mcu1');
    expect(board.time).toBe(70);
    expect(debugs.get('mcu1')!.readState('pc')).toBe(0);
    expect(debugs.get('mcu1')!.readState('acc')).toBe(0);
    expect(Array.from(debugs.get('mcu1')!.readMemory('ram', 0, 1))).toEqual([0]);
    expect(
      board.readPinSamples!().find((s) => s.instanceId === 'mcu1' && s.pin === 'out')?.status,
    ).toBe('floating');
    expect(debugs.get('mcu2')!.readState('acc')).toBe(61);

    // Re-halting new controller after chip reset holds mcu1 halted at reset PC=0 while board advances.
    ctrls.get('mcu1')!.halt();
    expect(ctrls.get('mcu1')!.halted).toBe(true);
    board.runUntil(100);
    expect(board.time).toBe(100);
    expect(debugs.get('mcu1')!.readState('pc')).toBe(0);
    expect(debugs.get('mcu1')!.readState('acc')).toBe(0);
    expect(debugs.get('mcu2')!.readState('acc')).toBe(91);
    expect(debugs.get('ticker')!.readState('tickCount')).toBe(11);

    // Manual halt mid-elapse & resume past wakeDue preserves scheduler stability.
    ctrls.get('mcu1')!.resume();
    board.runUntil(105);
    expect(board.time).toBe(105);
    ctrls.get('mcu1')!.halt();
    board.runUntil(120);
    expect(board.time).toBe(120);
    expect(debugs.get('mcu1')!.readState('acc')).toBe(1);
    ctrls.get('mcu1')!.resume();
    board.runUntil(140);
    expect(debugs.get('mcu1')!.readState('acc')).toBe(21);
    board.dispose();
  });
});
