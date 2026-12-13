import { createDeviceBuilder, types, type JitBlockBuilder } from '@mica-js/device-model';
import { describe, expect, it } from 'vitest';
import { createBoard, createDeviceLibrary } from '../runtime';
import type { Instance } from '../runtime/instance';
import { directJitStats, readDirectCheckpointStats } from '../runtime/jit';
import type { Jit } from '../runtime/state';
import type { JitCodeMetadata, JitCodeMetadataInput, JitTranslateInput } from '../types';

const SRAM_SHORT_ALIAS = 0x20000000;
const SRAM_LONG_ALIAS = 0x20001000;

function instanceOf(board: ReturnType<typeof createBoard>): Instance {
  return (board as unknown as { instances: readonly Instance[] }).instances[0]!;
}

function jitOf(board: ReturnType<typeof createBoard>): Jit {
  return instanceOf(board).jits[0]!;
}

function readU32Le(
  bytes: { readonly [index: number]: number | undefined },
  offset: number,
): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      ((bytes[offset + 3]! << 24) >>> 0)) >>>
    0
  );
}

describe('P5.3 precise Direct publication, partial writes, aliases, observer churn, and SMC', () => {
  it('skips empty publications on unobserved uncached executable SRAM stores including zero-duration issues', () => {
    const { number } = types;
    const makeScenario = (execution: 'throughput' | 'precise') => {
      const builder = createDeviceBuilder({ name: 'UncachedSramWriteProbe' });
      builder.memory({ name: 'code', length: 8 });
      builder.memory({ name: 'sram', length: 16, public: true });
      builder.state({ name: 'pc', type: number, initial: 0 });
      builder.state({ name: 'counter', type: number, initial: 0 });
      builder.channel({ name: 'out', direction: 'output', type: number, capacity: 64 });
      const outputs: [number, number][] = [];
      let readSram!: () => Uint8Array;
      const board = createBoard(
        createDeviceLibrary([
          {
            id: 'cpu',
            model: builder.finish(),
            create(context) {
              readSram = () => context.debug.readMemory('sram', 0, 16);
              const reg = context.attachJit({
                entry: 'cpu',
                code: 'code',
                codeRegions: [{ memory: 'sram', base: SRAM_SHORT_ALIAS, size: 12 }],
                pc: 'pc',
                translate({ pc }: JitTranslateInput, block: JitBlockBuilder) {
                  if (pc === 0) {
                    // Timed step that writes into in-range executable SRAM offset 4.
                    block.instruction({ pc: 0, nextPc: 2 }, (body) => {
                      const next = body.add(body.readState('counter', number), 1);
                      body.writeState('counter', next);
                      body.store32le('sram', 4, next);
                      body.elapse(5);
                    });
                  } else {
                    // Zero-duration step writing outside alias window (offset 12) then advancing time on next loop.
                    block.instruction({ pc: 2, nextPc: 0 }, (body) => {
                      const cur = body.readState('counter', number);
                      body.store32le('sram', 12, body.multiply(cur, 10));
                      body.send('out', cur);
                      body.elapse(0);
                    });
                  }
                  return block.finish();
                },
              });
              context.loadBytes('code', new Uint8Array([1, 0, 2, 0]));
              return {
                sync(batch) {
                  for (const msg of batch.outputs.out ?? []) {
                    outputs.push([msg.time, msg.value as number]);
                  }
                },
                dispose: () => reg.dispose(),
              };
            },
          },
        ]),
        { instances: [{ id: 'cpu', type: 'cpu' }], nets: [] },
        { execution, directBatchDiagnostics: execution === 'throughput' },
      );
      return {
        board,
        outputs,
        snapshot() {
          const ram = readSram();
          return {
            pc: instanceOf(board).states.get('pc'),
            counter: instanceOf(board).states.get('counter'),
            inRange: readU32Le(ram, 4),
            tail: readU32Le(ram, 12),
          };
        },
      };
    };

    const direct = makeScenario('throughput');
    const precise = makeScenario('precise');
    try {
      const cuts = [0, 4, 5, 6, 9, 10, 11, 25, 100];
      const baseCodeVer = instanceOf(direct.board).codeVersion('sram');
      for (const target of cuts) {
        direct.board.runUntil(target);
        precise.board.runUntil(target);
        expect(direct.board.time).toBe(precise.board.time);
        expect(direct.snapshot()).toEqual(precise.snapshot());
        expect(direct.outputs).toEqual(precise.outputs);
      }
      const jit = jitOf(direct.board);
      const stats = directJitStats(jit)!;
      const cpStats = readDirectCheckpointStats(jit)!;
      expect(jit.cacheMemories.has('sram')).toBe(false);
      expect(stats.directCompiles).toBe(1);
      expect(stats.directFallbacks).toBe(0);
      expect(cpStats.publications).toBe(0);
      expect(instanceOf(direct.board).codeVersion('sram')).toBeGreaterThan(baseCodeVer);
      expect(direct.snapshot()).toEqual({ pc: 2, counter: 20, inRange: 20, tail: 190 });
    } finally {
      direct.board.dispose();
      precise.board.dispose();
    }
  });

  it('tracks multi-alias partial writes and metadata pending ranges accurately without empty publications', () => {
    const { number } = types;
    const builder = createDeviceBuilder({ name: 'MultiAliasWriteProbe' });
    builder.memory({ name: 'code', length: 12 });
    builder.memory({ name: 'sram', length: 16, public: true });
    builder.state({ name: 'pc', type: number, initial: 0 });
    const metadataCalls: JitCodeMetadataInput[] = [];
    const provider = (input: JitCodeMetadataInput): JitCodeMetadata => {
      metadataCalls.push(input);
      return { polling: [], delays: new Map() };
    };
    const board = createBoard(
      createDeviceLibrary([
        {
          id: 'cpu',
          model: builder.finish(),
          create(context) {
            const reg = context.attachJit({
              entry: 'cpu',
              code: 'code',
              codeRegions: [
                { memory: 'sram', base: SRAM_SHORT_ALIAS, size: 4 },
                { memory: 'sram', base: SRAM_LONG_ALIAS, size: 8 },
              ],
              codeMetadata: provider,
              pc: 'pc',
              translate({ pc }: JitTranslateInput, block: JitBlockBuilder) {
                if (pc === 0) {
                  // Offset 12: outside both aliases.
                  block.instruction({ pc: 0, nextPc: 4 }, (body) => {
                    body.store32le('sram', 12, 0x11);
                    body.elapse(5);
                  });
                } else if (pc === 4) {
                  // Offset 4: inside long alias only [0, 8), outside short alias [0, 4).
                  block.instruction({ pc: 4, nextPc: 8 }, (body) => {
                    body.store32le('sram', 4, 0x22);
                    body.elapse(5);
                  });
                } else {
                  // Offset 0: inside both short and long aliases.
                  block.instruction({ pc: 8, nextPc: 8 }, (body) => {
                    body.store32le('sram', 0, 0x33);
                    body.stop();
                  });
                }
                return block.finish();
              },
            });
            context.loadBytes('code', new Uint8Array(12).fill(1));
            return { sync() {}, dispose: () => reg.dispose() };
          },
        },
      ]),
      { instances: [{ id: 'cpu', type: 'cpu' }], nets: [] },
      { execution: 'throughput', directBatchDiagnostics: true },
    );
    try {
      const jit = jitOf(board);
      const instance = instanceOf(board);
      const metaFor = (base: number) =>
        [...jit.metadata!.regions.values()].find((entry) => entry.region.base === base)!;

      // Seed metadata appliedVersion for sram regions before runtime writes start.
      board.runUntil(1);
      for (const state of jit.metadata!.regions.values()) {
        if (state.region.memory === 'sram') {
          state.appliedVersion = instance.codeVersion('sram');
          state.dirty = false;
          state.pending.length = 0;
        }
      }
      const v0 = instance.codeVersion('sram');

      // Execute pc=0 at t=1..5 -> write offset 12 (outside both aliases): codeVersion stays v0.
      board.runUntil(5);
      expect(instance.codeVersion('sram')).toBe(v0);
      expect(metaFor(SRAM_SHORT_ALIAS).pending).toEqual([]);
      expect(metaFor(SRAM_LONG_ALIAS).pending).toEqual([]);

      // Execute pc=4 at t=5..10 -> write offset 4 (only long alias): codeVersion bumps to v0+1.
      board.runUntil(10);
      expect(instance.codeVersion('sram')).toBe(v0 + 1);
      expect(metaFor(SRAM_SHORT_ALIAS).pending).toEqual([]);
      expect(metaFor(SRAM_LONG_ALIAS).pending).toEqual([{ memory: 'sram', offset: 4, length: 4 }]);

      // Execute pc=8 -> write offset 0 (both aliases) and stop: codeVersion bumps to v0+2.
      board.runUntil(20);
      expect(instance.codeVersion('sram')).toBe(v0 + 2);
      expect(metaFor(SRAM_SHORT_ALIAS).pending).toEqual([{ memory: 'sram', offset: 0, length: 4 }]);
      expect(metaFor(SRAM_LONG_ALIAS).pending).toEqual([{ memory: 'sram', offset: 0, length: 8 }]);
      expect(readDirectCheckpointStats(jit)!.publications).toBe(0);
    } finally {
      board.dispose();
    }
  });

  it('publishes immediately when an SRAM observer attaches dynamically and returns to quiet mode once detached', () => {
    const { bool, number } = types;
    const makeScenario = (execution: 'throughput' | 'precise') => {
      const builder = createDeviceBuilder({ name: 'DynamicObserverChurn' });
      builder.memory({ name: 'code', length: 4 });
      builder.memory({ name: 'sram', length: 8, public: true });
      builder.state({ name: 'pc', type: number, initial: 0 });
      builder.state({ name: 'seq', type: number, initial: 0 });
      builder.state({ name: 'watch', type: bool, initial: false });
      builder.channel({ name: 'seen', direction: 'output', type: number, capacity: 32 });
      builder.start((body) => {
        body.wait(20);
        body.writeState('watch', true);
        body.wait(30);
        body.writeState('watch', false);
      });
      builder.derived({ name: 'watchedSram', type: number }, (body) => {
        body.if(
          body.readState('watch', bool),
          (yes) => yes.returnValue(yes.load32le('sram', 0)),
          (no) => no.returnValue(-1),
        );
      });
      builder.on({ name: 'onSramChange', sourcePath: ['watchedSram'] }, (body) => {
        const value = body.readDerived('watchedSram', number);
        body.if(body.greaterThanOrEqual(value, 0), (send) => send.send('seen', value));
      });

      const seen: [number, number][] = [];
      const board = createBoard(
        createDeviceLibrary([
          {
            id: 'cpu',
            model: builder.finish(),
            create(context) {
              const reg = context.attachJit({
                entry: 'cpu',
                code: 'code',
                codeRegions: [{ memory: 'sram', base: SRAM_SHORT_ALIAS, size: 8 }],
                pc: 'pc',
                translate({ pc }: JitTranslateInput, block: JitBlockBuilder) {
                  block.instruction({ pc, nextPc: pc }, (body) => {
                    const next = body.add(body.readState('seq', number), 1);
                    body.writeState('seq', next);
                    body.store32le('sram', 0, next);
                    body.elapse(10);
                  });
                  return block.finish();
                },
              });
              context.loadBytes('code', new Uint8Array([1, 2, 3, 4]));
              return {
                sync(batch) {
                  for (const msg of batch.outputs.seen ?? []) {
                    seen.push([msg.time, msg.value as number]);
                  }
                },
                dispose: () => reg.dispose(),
              };
            },
          },
        ]),
        { instances: [{ id: 'cpu', type: 'cpu' }], nets: [] },
        { execution, directBatchDiagnostics: execution === 'throughput' },
      );
      return { board, seen };
    };

    const direct = makeScenario('throughput');
    const precise = makeScenario('precise');
    try {
      // Phase 1 [0..20): watch === false -> 0 publications.
      direct.board.runUntil(19);
      precise.board.runUntil(19);
      expect(direct.seen).toEqual(precise.seen);
      const cp = readDirectCheckpointStats(jitOf(direct.board))!;
      expect(cp.publications).toBe(0);

      // Phase 2 [20..50): watch === true -> sram writes trigger real publications & observer fires.
      direct.board.runUntil(50);
      precise.board.runUntil(50);
      expect(direct.seen).toEqual(precise.seen);
      expect(direct.seen.length).toBeGreaterThanOrEqual(2);
      const pubAfterWatch = cp.publications;
      expect(pubAfterWatch).toBeGreaterThanOrEqual(2);

      // Phase 3 [50..90): watch === false -> sram unsubscribed again, no new publications.
      direct.board.runUntil(90);
      precise.board.runUntil(90);
      expect(direct.seen).toEqual(precise.seen);
      expect(cp.publications).toBe(pubAfterWatch);
    } finally {
      direct.board.dispose();
      precise.board.dispose();
    }
  });

  it('publishes and invalidates compiled routes on SMC writes to cached executable SRAM and supports same-time re-admission', () => {
    const { number } = types;
    const makeScenario = (execution: 'throughput' | 'precise') => {
      const builder = createDeviceBuilder({ name: 'SramSmcAndReadmission' });
      builder.memory({ name: 'code', length: 8 });
      builder.memory({ name: 'sram', length: 8, public: true });
      builder.state({ name: 'pc', type: number, initial: 0 });
      builder.state({ name: 'phase', type: number, initial: 0 });
      builder.channel({ name: 'out', direction: 'output', type: number, capacity: 32 });

      // Same-time competitor at t=15 to verify re-admission after real publication on zero-duration PC=2.
      const compBuilder = createDeviceBuilder({ name: 'Competitor' });
      compBuilder.channel({ name: 'tick', direction: 'output', type: number, capacity: 8 });
      compBuilder.start((body) => {
        body.wait(15);
        body.send('tick', 99);
      });

      const events: [string, number, number][] = [];
      const board = createBoard(
        createDeviceLibrary([
          {
            id: 'cpu',
            model: builder.finish(),
            create(context) {
              const reg = context.attachJit({
                entry: 'cpu',
                code: 'code',
                codeRegions: [{ memory: 'sram', base: SRAM_SHORT_ALIAS, size: 8 }],
                pc: 'pc',
                translate({ pc, code, codeBase }: JitTranslateInput, block: JitBlockBuilder) {
                  if (pc === 0) {
                    // Stage 0: write initial opcode 10 into sram[0] (uncached!), advance 5 ps, go to sram.
                    block.instruction({ pc: 0, nextPc: SRAM_SHORT_ALIAS }, (body) => {
                      body.store32le('sram', 0, 10);
                      body.elapse(5);
                    });
                  } else if (pc === SRAM_SHORT_ALIAS) {
                    const op = readU32Le(code, pc - codeBase);
                    // Emit current opcode baked into translation from sram, then return to primary PC=2 or stop.
                    block.instruction({ pc: SRAM_SHORT_ALIAS, nextPc: 2 }, (body) => {
                      body.send('out', op);
                      body.elapse(5);
                    });
                  } else if (pc === 2) {
                    // PC=2 runs at t=10 (and later t=15 / t=20). Zero-duration SMC rewrite of already-cached sram!
                    block.instruction({ pc: 2, nextPc: 4 }, (body) => {
                      const p = body.readState('phase', number);
                      const next = body.add(p, 1);
                      body.writeState('phase', next);
                      body.store32le('sram', 0, body.multiply(next, 20));
                      body.elapse(0);
                    });
                  } else {
                    // Wait 5 ps then run sram (or stop after phase >= 2).
                    block.instruction({ pc: 4, nextPc: SRAM_SHORT_ALIAS }, (body) => {
                      body.elapse(5);
                      body.if(body.greaterThanOrEqual(body.readState('phase', number), 2), (yes) =>
                        yes.stop(),
                      );
                    });
                  }
                  return block.finish();
                },
              });
              context.loadBytes('code', new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
              return {
                sync(batch) {
                  for (const msg of batch.outputs.out ?? []) {
                    events.push(['out', msg.time, msg.value as number]);
                  }
                },
                dispose: () => reg.dispose(),
              };
            },
          },
          {
            id: 'comp',
            model: compBuilder.finish(),
            create() {
              return {
                sync(batch) {
                  for (const msg of batch.outputs.tick ?? []) {
                    events.push(['tick', msg.time, msg.value as number]);
                  }
                },
                dispose() {},
              };
            },
          },
        ]),
        {
          instances: [
            { id: 'cpu', type: 'cpu' },
            { id: 'comp', type: 'comp' },
          ],
          nets: [],
        },
        { execution, directBatchDiagnostics: execution === 'throughput' },
      );
      return { board, events };
    };

    const direct = makeScenario('throughput');
    const precise = makeScenario('precise');
    try {
      for (const target of [5, 10, 14, 15, 16, 25, 40]) {
        direct.board.runUntil(target);
        precise.board.runUntil(target);
        expect(direct.board.time).toBe(precise.board.time);
        expect(direct.events).toEqual(precise.events);
      }
      // First run of sram observed opcode 10, SMC rewrite at PC=2 produced 20, next rewrite produced stop.
      expect(direct.events).toEqual([
        ['out', 5, 10],
        ['tick', 15, 99],
        ['out', 15, 20],
      ]);
      expect(instanceOf(direct.board).codeVersion('sram')).toBeGreaterThanOrEqual(3);
    } finally {
      direct.board.dispose();
      precise.board.dispose();
    }
  });
});
