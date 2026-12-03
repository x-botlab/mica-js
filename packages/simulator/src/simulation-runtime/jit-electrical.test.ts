import { createDeviceBuilder, types } from '@mica-js/device-model';
import { describe, expect, it } from 'vitest';
import { createBoard, createDeviceLibrary } from '../runtime';
import type { Instance } from '../runtime/instance';
import { directJitStats } from '../runtime/jit';
import type { Jit } from '../runtime/state';
import type { Board, JitTranslate } from '../types';

/**
 * 直接 JIT 的电气写入回归面。
 *
 * 每条块同时驱动两个引脚，并在同一块内 `elapse CYCLE_PS`。`wr` 和 `wide` 位于槽 31/32，
 * 反应捕获 `data`、`wr` 和另一路引脚的采样：
 * - 身份变化必须让块在指令边界失效，两个引脚的 intent 才能一次性发布；
 * - 正时长前失效必须保留 prefix 时刻，恢复时 suffix 只执行一次；
 * - reaction / process 通过 host 写入的 state bank 必须被下一块看见；
 * - 脏字必须逐个枚举，符号位和第二个字里的写入不能丢。
 */

const CYCLE_PS = 10;
const WARMUP_PS = 41;
const TARGET_PS = 81;
const EDGE_BYTES = 8;
type PublicationEffect = 'process' | 'suffixProcess' | 'replaceCode' | 'fault' | 'coldTarget';

const translation =
  (stable: boolean, effect?: PublicationEffect, emptySuffix = false): JitTranslate =>
  ({ pc, code }, block) => {
    block.instruction({ pc, nextPc: pc === 0 ? 1 : 0 }, (b) => {
      const one = b.constant(types.number, 1);
      // 槽 31 的符号位和槽 32 的下一脏字都必须正确写回。
      b.writeState('wr', b.constant(types.number, pc === 0 ? 1 : 0));
      const dataStep = emptySuffix ? b.constant(types.number, code[0] || 1) : one;
      b.writeState('data', b.add(b.readState('data', types.number), dataStep));
      b.writeState('wide', b.readState('data', types.number));
      b.writeState('prefixes', b.add(b.readState('prefixes', types.number), one));
      b.writeState('seenProcess', b.readState('processValue', types.number));
      b.writeState('seenReaction', b.readState('reactionValue', types.number));
      b.store8('scratch', b.constant(types.number, 0), b.readState('data', types.number));
      const intent =
        stable || pc === 0
          ? b.combineIntents(b.resistor(b.pin('mid'), b.constant(types.number, 1000)))
          : b.combineIntents(b.resistor(b.pin('gnd'), b.constant(types.number, 1000)));
      // 同一条指令写两个引脚：失效只能发生在两个 intent 都落定之后。
      b.writeIntent('drive', intent);
      b.writeIntent('gate', intent);
      if (emptySuffix) {
        const duration = b.constant(types.number, CYCLE_PS);
        if (effect === 'coldTarget') {
          const target = b.select(
            types.number,
            b.equal(
              types.number,
              b.readState('prefixes', types.number),
              b.constant(types.number, 6),
            ),
            (yes) => yes.constant(types.number, 2),
            (no) => no.constant(types.number, pc === 0 ? 1 : 0),
          );
          b.redirect(target, duration);
        } else b.elapse(duration);
        return;
      }
      const suffixes = b.readState('suffixes', types.number);
      b.elapse(b.constant(types.number, CYCLE_PS));
      // Keep a prefix local live across either continuation path. The increment must use
      // the old decoded bytes even if publication replaces code.
      const increment = b.constant(types.number, code[0] || 1);
      b.writeState('suffixes', b.add(suffixes, increment));
      if (effect === 'suffixProcess') b.writeIntent('suffixSignal', intent);
    });
    return block.finish();
  };

function electricalModel(wakeAtSuffix: boolean, effect?: PublicationEffect, emptySuffix = false) {
  const builder = createDeviceBuilder({ name: 'DirectElectrical' });
  builder.memory({ name: 'code', length: 16 });
  builder.memory({ name: 'evidence', length: 256, public: true });
  builder.memory({ name: 'scratch', length: 1 });
  builder.state({ name: 'pc', type: types.number, initial: 0 });
  builder.state({ name: 'data', type: types.number, initial: 0 });
  builder.state({ name: 'prefixes', type: types.number, initial: 0 });
  builder.state({ name: 'suffixes', type: types.number, initial: 0 });
  builder.state({ name: 'cursor', type: types.number, initial: 0 });
  builder.state({ name: 'processValue', type: types.number, initial: 0 });
  builder.state({ name: 'reactionValue', type: types.number, initial: 0 });
  builder.state({ name: 'seenProcess', type: types.number, initial: 0 });
  builder.state({ name: 'seenReaction', type: types.number, initial: 0 });
  // direct bank 按声明排序：9 个状态 + 22 个填充使 wr/ wide 分别位于槽 31/32。
  for (let index = 0; index < 22; index += 1)
    builder.state({ name: `pad${index}`, type: types.number, initial: 0 });
  builder.state({ name: 'wr', type: types.number, initial: 0 });
  builder.state({ name: 'wide', type: types.number, initial: 0 });
  builder.pin({ name: 'mid' });
  builder.pin({ name: 'gnd' });
  builder.pin({ name: 'drive', low: 0.8, high: 2.0 });
  builder.pin({ name: 'gate', low: 0.8, high: 2.0 });
  if (effect === 'suffixProcess') {
    builder.pin({ name: 'suffixSignal', low: 0.8, high: 2.0 });
    builder.on(
      { name: 'observeSuffix', sourcePath: ['suffixSignal', 'sample', 'level'] },
      (body) => {
        body.if(body.equal(types.number, body.now(), body.constant(types.number, 60)), (atEdge) => {
          atEdge.writeState('processValue', atEdge.readState('suffixes', types.number));
        });
      },
    );
  }
  builder.start((body) => {
    if (wakeAtSuffix) {
      body.wait(50);
      body.writeState(
        'processValue',
        body.readState(emptySuffix ? 'prefixes' : 'suffixes', types.number),
      );
      return;
    }
    body.loop((loop) => {
      loop.wait(15);
      loop.writeState(
        'processValue',
        loop.add(loop.readState('processValue', types.number), loop.constant(types.number, 1)),
      );
    });
  });
  if (effect === 'process') {
    builder.on({ name: 'observeDrive', sourcePath: ['drive', 'sample', 'level'] }, (body) => {
      body.if(body.equal(types.number, body.now(), body.constant(types.number, 50)), (atEdge) => {
        atEdge.writeState(
          'processValue',
          atEdge.readState(emptySuffix ? 'prefixes' : 'suffixes', types.number),
        );
      });
    });
  }
  builder.reaction(
    {
      name: 'watchDrive',
      sourcePath: ['drive', 'sample', 'level'],
      sourceType: types.logic,
      previous: 'previousLevel',
      current: 'currentLevel',
      captures: [
        { name: 'savedData', type: types.number },
        { name: 'savedWr', type: types.number },
        { name: 'gateHigh', type: types.bool },
      ],
    },
    {
      savedData: (body) => body.returnValue(body.load8('scratch', body.constant(types.number, 0))),
      savedWr: (body) => body.returnValue(body.readState('wr', types.number)),
      gateHigh: (body) =>
        body.returnValue(
          body.equal(
            types.logic,
            body.field(body.readSample('gate'), 'level'),
            types.logic.members.high,
          ),
        ),
    },
    (body, bindings) => {
      const cursor = body.readState('cursor', types.number);
      const level = body.select(
        types.number,
        body.equal(types.logic, bindings.current, types.logic.members.high),
        (yes) => yes.constant(types.number, 1),
        (no) => no.constant(types.number, 0),
      );
      const gate = body.select(
        types.number,
        bindings.captures.gateHigh,
        (yes) => yes.constant(types.number, 1),
        (no) => no.constant(types.number, 0),
      );
      const at = (offset: number) => body.add(cursor, body.constant(types.number, offset));
      body.store8('evidence', at(0), level);
      body.store8('evidence', at(1), gate);
      body.store8('evidence', at(2), bindings.captures.savedData);
      body.store8('evidence', at(3), bindings.captures.savedWr);
      body.store32le('evidence', at(4), body.now());
      body.writeState('reactionValue', bindings.captures.savedData);
      body.writeState('cursor', at(EDGE_BYTES));
      if (effect === 'replaceCode' || effect === 'fault') {
        body.if(body.equal(types.number, body.now(), body.constant(types.number, 60)), (atEdge) => {
          if (effect === 'replaceCode') {
            atEdge.store8(
              'code',
              atEdge.constant(types.number, 0),
              atEdge.constant(types.number, 2),
            );
          } else {
            atEdge.assert(atEdge.constant(types.bool, false), (message) =>
              message.constant(types.string, 'publication fault'),
            );
          }
        });
      }
    },
  );
  return builder.finish();
}

interface Scenario {
  readonly board: Board;
  readonly instance: Instance;
  readonly jit: Jit;
  readonly evidence: Uint8Array;
}

function createScenario(
  execution: 'throughput' | 'precise',
  stable = false,
  wakeAtSuffix = false,
  effect?: PublicationEffect,
  emptySuffix = false,
  codeMetadata = false,
): Scenario {
  let evidence: Uint8Array | undefined;
  const library = createDeviceLibrary([
    {
      id: 'dut',
      model: electricalModel(wakeAtSuffix, effect, emptySuffix),
      create: (context) => {
        const registration = context.attachJit({
          entry: 'dut',
          code: 'code',
          pc: 'pc',
          translate: translation(stable, effect, emptySuffix),
          ...(codeMetadata ? { codeMetadata: () => ({ polling: [], delays: new Map() }) } : {}),
        });
        try {
          context.loadBytes('code', new Uint8Array(16));
          evidence = context.memory.evidence as Uint8Array;
        } catch (cause) {
          registration.dispose();
          throw cause;
        }
        return { sync() {}, dispose: () => registration.dispose() };
      },
    },
  ]);
  const board = createBoard(
    library,
    {
      instances: [{ id: 'dut', type: 'dut' }],
      nets: [
        { id: 'mid', pins: [{ instance: 'dut', pin: 'mid' }], voltage: 2.5 },
        { id: 'gnd', pins: [{ instance: 'dut', pin: 'gnd' }], voltage: 0 },
      ],
    },
    { execution },
  );
  const instance = (board as unknown as { instances: readonly Instance[] }).instances[0]!;
  return { board, instance, jit: instance.jits[0] as Jit, evidence: evidence! };
}

/** 预热多轮，确保后续断言确实覆盖直接程序而不是解释器。 */
function warmDirect(scenario: Scenario): void {
  scenario.board.runUntil(WARMUP_PS);
  const stats = directJitStats(scenario.jit);
  expect(stats?.directCalls ?? 0).toBeGreaterThan(0);
  expect((stats?.directCalls ?? 0) - (stats?.directFallbacks ?? 0)).toBeGreaterThan(0);
}

function recordCheckpoints(scenario: Scenario) {
  const frame = scenario.jit.direct!.frame;
  const checkpoint = frame.publishCheckpoint!;
  const attempts: { due: number; resumed: boolean }[] = [];
  frame.publishCheckpoint = () => {
    const resumed = checkpoint();
    attempts.push({ due: frame.due, resumed });
    return resumed;
  };
  return attempts;
}

function recordEmptyCheckpoints(scenario: Scenario) {
  const frame = scenario.jit.direct!.frame;
  const attempts: [number, number, 'defer' | 'yield' | 'continue'][] = [];
  const publish = frame.publishCheckpoint!;
  const finish = frame.finishCheckpoint!;
  frame.publishCheckpoint = () => {
    const admitted = publish();
    if (!admitted) attempts.push([frame.due, scenario.board.time, 'defer']);
    return admitted;
  };
  frame.finishCheckpoint = (deadline, emptySuffix) => {
    expect(emptySuffix).toBe(true);
    const continued = finish(deadline, emptySuffix);
    attempts.push([frame.due, scenario.board.time, continued ? 'continue' : 'yield']);
    return continued;
  };
  return attempts;
}

interface EdgeRecord {
  readonly level: number;
  readonly gate: number;
  readonly data: number;
  readonly wr: number;
  readonly time: number;
}

function edgeRecords(scenario: Scenario): EdgeRecord[] {
  const cursor = scenario.instance.states.get('cursor') as number;
  // Public memory is a checked read-only view, not a raw Uint8Array; copy before parsing.
  const bytes = Uint8Array.from(scenario.evidence);
  const view = new DataView(bytes.buffer);
  return Array.from({ length: cursor / EDGE_BYTES }, (_, index) => {
    const offset = index * EDGE_BYTES;
    return {
      level: view.getUint8(offset),
      gate: view.getUint8(offset + 1),
      data: view.getUint8(offset + 2),
      wr: view.getUint8(offset + 3),
      time: view.getUint32(offset + 4, true),
    };
  });
}

describe('direct JIT electrical publication', () => {
  it.each([
    {
      name: 'continues only strictly before the next event and deadline',
      effect: undefined,
      until: 80,
      attempts: [
        [60, 60, 'continue'],
        [70, 70, 'continue'],
      ],
      processValue: 5,
      data: [1, 2, 3, 4, 5, 6, 7, 8],
    },
    {
      name: 'defers for a process queued by prefix publication',
      effect: 'process',
      until: 65,
      attempts: [[60, 50, 'defer']],
      processValue: 6,
      data: [1, 2, 3, 4, 5, 6, 7],
    },
    {
      name: 'defers when publication invalidates its active code',
      effect: 'replaceCode',
      until: 81,
      attempts: [
        [60, 60, 'continue'],
        [70, 60, 'defer'],
      ],
      processValue: 5,
      data: [1, 2, 3, 4, 5, 6, 7, 9, 11],
    },
    {
      name: 'settles before yielding to an uncovered successor PC',
      effect: 'coldTarget',
      until: 65,
      attempts: [[60, 60, 'yield']],
      processValue: 5,
      data: [1, 2, 3, 4, 5, 6],
    },
  ] as const)('empty suffix with code metadata: $name', (test) => {
    const direct = createScenario('throughput', false, true, test.effect, true, true);
    const precise = createScenario('precise', false, true, test.effect, true, true);
    try {
      warmDirect(direct);
      const attempts = recordEmptyCheckpoints(direct);
      direct.board.runUntil(test.until);
      precise.board.runUntil(test.until);
      expect(attempts).toEqual(test.attempts);
      const edges = edgeRecords(direct);
      expect(edges).toEqual(edgeRecords(precise));
      expect(edges.map(({ data }) => data)).toEqual(test.data);
      expect(direct.instance.states.get('seenProcess')).toBe(test.processValue);
      if (test.until === 80) {
        // The same-time process prevented a checkpoint at due=50; the deadline
        // leaves the last suffix pending without publishing the next edge.
        const frame = direct.jit.direct!.frame;
        expect(frame.due).toBe(80);
        expect(frame.resume).not.toBe(0);
      }
    } finally {
      direct.board.dispose();
      precise.board.dispose();
    }
  });

  it('keeps identical intents inside a direct run without extra publication', () => {
    const scenario = createScenario('throughput', true);
    try {
      warmDirect(scenario);
      const calls = directJitStats(scenario.jit)!.directCalls;
      scenario.board.runUntil(TARGET_PS);
      expect(edgeRecords(scenario)).toHaveLength(1);
      // A pending suffix returns once; subsequent unchanged intents run to each event.
      expect(directJitStats(scenario.jit)!.directCalls - calls).toBeLessThan(8);
      expect(scenario.instance.states.get('prefixes')).toBe(9);
    } finally {
      scenario.board.dispose();
    }
  });

  it('publishes repeated multi-pin writes atomically and resumes each suffix once', () => {
    const scenario = createScenario('throughput');
    try {
      warmDirect(scenario);
      scenario.board.runUntil(TARGET_PS);

      const prefixes = scenario.instance.states.get('prefixes') as number;
      const suffixes = scenario.instance.states.get('suffixes') as number;
      expect(prefixes).toBeGreaterThanOrEqual(8);
      // 最后一条块正停在 due 之前，所以 suffix 恰好比 prefix 少一次。
      expect(suffixes).toBe(prefixes - 1);
      expect(scenario.instance.states.get('wide')).toBe(prefixes);

      const records = edgeRecords(scenario);
      expect(records).toHaveLength(prefixes);
      for (const [index, edge] of records.entries()) {
        const high = index % 2 === 0 ? 1 : 0;
        expect(edge.level).toBe(high);
        // 两个引脚在同一条指令里落定：观察 drive 时 gate 必须已经是同一电平。
        expect(edge.gate).toBe(high);
        // `wr` 占用第一个脏字的符号位，也必须完整写回。
        expect(edge.wr).toBe(high);
        // 捕获发生在 flush 之后，拿到的就是本块 prefix 写入的 data。
        expect(edge.data).toBe(index + 1);
        // 正时长前失效保留 prefix 时刻，而不是 due。
        expect(edge.time).toBe(index * CYCLE_PS);
      }
    } finally {
      scenario.board.dispose();
    }
  });

  it('keeps the precise execution edge timeline', () => {
    const direct = createScenario('throughput');
    const precise = createScenario('precise');
    try {
      warmDirect(direct);
      direct.board.runUntil(TARGET_PS);
      precise.board.runUntil(TARGET_PS);

      expect(Array.from(direct.evidence)).toEqual(Array.from(precise.evidence));
    } finally {
      direct.board.dispose();
      precise.board.dispose();
    }
  });

  it('keeps the state map current after a keyed read and an ordinary overwrite', () => {
    const direct = createScenario('throughput');
    const precise = createScenario('precise');
    try {
      warmDirect(direct);
      direct.board.runUntil(TARGET_PS);
      precise.board.runUntil(TARGET_PS);

      expect(direct.instance.states.get('prefixes')).toBe(precise.instance.states.get('prefixes'));
      direct.instance.host.write('wide', 73);
      precise.instance.host.write('wide', 73);

      expect([...direct.instance.states]).toEqual([...precise.instance.states]);
    } finally {
      direct.board.dispose();
      precise.board.dispose();
    }
  });

  it('runs a process due at the same time before resuming the direct suffix', () => {
    const scenario = createScenario('throughput', false, true);
    try {
      warmDirect(scenario);
      const attempts = recordCheckpoints(scenario);
      scenario.board.runUntil(51);

      // The event at due=50 prevents attempting the checkpoint in the first place.
      expect(attempts).toEqual([]);
      expect(scenario.instance.states.get('processValue')).toBe(4);
      expect(scenario.instance.states.get('suffixes')).toBe(5);
      expect(edgeRecords(scenario).at(-1)?.time).toBe(50);
    } finally {
      scenario.board.dispose();
    }
  });

  it('continues from admitted suffixes without redispatch and still stops at the deadline', () => {
    const direct = createScenario('throughput', false, true);
    const queued = createScenario('throughput', false, true);
    try {
      warmDirect(direct);
      warmDirect(queued);
      const frame = direct.jit.direct!.frame;
      const attempts = recordCheckpoints(direct);
      delete queued.jit.direct!.frame.publishCheckpoint;
      const calls = (scenario: Scenario) => directJitStats(scenario.jit)!.directCalls;
      const before = calls(direct) - calls(queued);

      direct.board.runUntil(80);
      queued.board.runUntil(80);

      expect(attempts).toEqual([
        { due: 60, resumed: true },
        { due: 70, resumed: true },
      ]);
      // Each admitted checkpoint avoids two calls: one to resume and one to redispatch.
      expect(calls(direct) - calls(queued)).toBe(before - 4);
      expect(edgeRecords(direct)).toEqual(edgeRecords(queued));
      expect(direct.instance.states.get('processValue')).toBe(4);
      expect(direct.instance.states.get('suffixes')).toBe(7);
      expect(frame.due).toBe(80);
      expect(frame.resume).not.toBe(0);
    } finally {
      direct.board.dispose();
      queued.board.dispose();
    }
  });

  it('runs a process queued by an inline suffix before starting the next instruction', () => {
    const scenario = createScenario('throughput', false, true, 'suffixProcess');
    const precise = createScenario('precise', false, true, 'suffixProcess');
    try {
      warmDirect(scenario);
      const frame = scenario.jit.direct!.frame;
      const finish = frame.finishCheckpoint!;
      const attempts: [number, boolean][] = [];
      frame.finishCheckpoint = (deadline, emptySuffix) => {
        const continued = finish(deadline, emptySuffix);
        attempts.push([frame.time, continued]);
        return continued;
      };
      scenario.board.runUntil(65);
      precise.board.runUntil(65);
      expect(attempts).toEqual([[60, false]]);
      expect(edgeRecords(scenario)).toEqual(edgeRecords(precise));
      expect(scenario.instance.states.get('seenProcess')).toBe(6);
      expect(scenario.instance.states.get('processValue')).toBe(6);
    } finally {
      scenario.board.dispose();
      precise.board.dispose();
    }
  });

  it('lets a process queued by publication run before the rejected suffix', () => {
    const scenario = createScenario('throughput', false, true, 'process');
    try {
      warmDirect(scenario);
      const attempts = recordCheckpoints(scenario);
      const prefixSlot = scenario.instance.stateResources.get('prefixes')!;
      const scratchSlot = scenario.instance.memoryResources.get('scratch')!;
      const stateVersion = prefixSlot.version;
      const memoryVersion = scratchSlot.version;
      scenario.board.runUntil(65);

      expect(attempts).toEqual([{ due: 60, resumed: false }]);
      expect(prefixSlot.version - stateVersion).toBe(2);
      expect(scratchSlot.version - memoryVersion).toBe(2);
      expect(scenario.instance.states.get('processValue')).toBe(5);
      expect(scenario.instance.states.get('seenProcess')).toBe(5);
      expect(scenario.instance.states.get('suffixes')).toBe(6);
      expect(edgeRecords(scenario).map(({ time }) => time)).toEqual([0, 10, 20, 30, 40, 50, 60]);
    } finally {
      scenario.board.dispose();
    }
  });

  it('rejects an inlined suffix when publication replaces its active code', () => {
    const scenario = createScenario('throughput', false, true, 'replaceCode');
    try {
      warmDirect(scenario);
      const attempts = recordCheckpoints(scenario);
      const oldSession = scenario.jit.direct!.session;
      scenario.board.runUntil(81);

      expect(attempts).toEqual([
        { due: 60, resumed: true },
        { due: 70, resumed: false },
      ]);
      expect(scenario.jit.direct?.session).not.toBe(oldSession);
      expect(oldSession.routeCount).toBe(0);
      // Seven suffixes used the old bytes, including the active one at 70.
      expect(scenario.instance.states.get('suffixes')).toBe(7 + 2);
      expect(edgeRecords(scenario).map(({ time }) => time)).toEqual([
        0, 10, 20, 30, 40, 50, 60, 70, 80,
      ]);
    } finally {
      scenario.board.dispose();
    }
  });

  it('keeps the prefix and stops at its publication time if a reaction faults', () => {
    const scenario = createScenario('throughput', false, true, 'fault');
    try {
      warmDirect(scenario);
      const errors: string[] = [];
      scenario.board.onDidError(({ message }) => errors.push(message));
      expect(() => scenario.board.runUntil(81)).toThrow('publication fault');

      expect(scenario.board.status).toBe('faulted');
      expect(scenario.board.time).toBe(60);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('publication fault');
      expect(scenario.instance.states.get('prefixes')).toBe(7);
      expect(scenario.instance.states.get('suffixes')).toBe(6);
      expect(edgeRecords(scenario).at(-1)?.time).toBe(60);
    } finally {
      scenario.board.dispose();
    }
  });

  it('exposes reaction and process bank writes to the next direct block', () => {
    const scenario = createScenario('throughput');
    try {
      warmDirect(scenario);
      scenario.board.runUntil(TARGET_PS);

      const state = (name: string): number => scenario.instance.states.get(name) as number;
      const processValue = state('processValue');
      const reactionValue = state('reactionValue');
      expect(processValue).toBeGreaterThan(0);
      // t=80 的块读取上一轮 process / reaction 写入；普通 process 与 reaction 都必须在下一块可见。
      expect(state('seenProcess')).toBe(processValue);
      expect(reactionValue).toBeGreaterThan(0);
      // 本轮 reaction 在块 prefix 之后才运行，所以下一块看到的是上一轮的值。
      expect(state('seenReaction')).toBe(reactionValue - 1);
    } finally {
      scenario.board.dispose();
    }
  });
});
