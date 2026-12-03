import { createDeviceBuilder, types, type PureValueFunctionBody } from '@mica-js/device-model';
import { describe, expect, it } from 'vitest';
import { createBoard, createDeviceLibrary } from '../runtime';
import type { Instance } from '../runtime/instance';
import { directJitStats } from '../runtime/jit';
import type { Jit } from '../runtime/state';
import type { JitTranslate } from '../types';

/**
 * #273/P0-1 的验收：观察者集合变化不再让整程序重编译；普通观察写入在写入点标记
 * `publishPending`，并在指令边界发布，而入口屏障只保留 hook/self-modifying-code 槽位。
 *
 * 板上每个 pc 写一个被观察的状态（`sel`），最后一条块只写无人观察的 `tick`。`sel` 决定
 * 观察源 `watched` 读到哪个 probe，于是每跑一块，被观察的资源集合就在各个 probe 之间移动。
 * 改动前这会让守卫集合进入发射期判定与缓存键：每次变化都换一份程序，超过 8 槽后旧程序
 * 被挤出，只能整程序重建。
 *
 * 断言是两条独立性质：
 * - 多个组合轮流出现、`observerRevision` 持续推进时，`directCompiles` 不再增长，且
 *   固定派发器只创建一次；
 * - 同一份程序里，被观察写入的块也直接执行，观察者仍按指令边界收到每次更新。
 */

// Exercise selection on both sides of a 32-bit slot-mask boundary.
const PROBES = 33;
const BLOCKS = PROBES + 1;

/** 每块推进一个 ps；最后一条块（pc === PROBES）只写无人观察的 `tick`。 */
const translate: JitTranslate = ({ pc }, block) => {
  block.instruction({ pc, nextPc: (pc + 1) % BLOCKS }, (b) => {
    if (pc < PROBES) b.writeState('sel', b.constant(types.number, pc));
    b.writeState('tick', b.add(b.readState('tick', types.number), b.constant(types.number, 1)));
    b.elapse(1);
  });
  return block.finish();
};

function churnModel(probes: number, reader: 'generic' | 'generated') {
  const builder = createDeviceBuilder({ name: 'BarrierBench' });
  builder.memory({ name: 'code', length: probes + 1 });
  builder.memory({ name: 'scratch', length: 4 });
  builder.memory({ name: 'evidence', length: probes + 1, public: true });
  builder.state({ name: 'pc', type: types.number, initial: 0 });
  builder.state({ name: 'sel', type: types.number, initial: probes - 1 });
  builder.state({ name: 'tick', type: types.number, initial: 0 });
  builder.state({ name: 'cursor', type: types.number, initial: 0 });
  builder.state({ name: 'fires', type: types.number, initial: 0 });
  for (let probe = 0; probe < probes; probe++)
    builder.state({ name: `probe${probe}`, type: types.number, initial: probe + 1 });
  // 资源实参使同一观察场景也能覆盖通用 reader。
  builder.pureFn(
    {
      name: 'tagOf',
      params: [
        { name: 'table', type: types.memory },
        { name: 'offset', type: types.number },
      ],
      returns: types.number,
    },
    (b, args) => {
      b.returnValue(b.load8(args.table, args.offset));
    },
  );
  builder.derived({ name: 'watched', type: types.number }, (b) => {
    if (reader === 'generic')
      b.callPureValue('tagOf', types.number, b.memory('scratch'), b.constant(types.number, 0));
    // 语句级分支按需读取：未选中的 probe 不会被读，被观察的资源集合才跟着 `sel` 移动。
    const pick = (probe: number, body: PureValueFunctionBody<number>): void => {
      if (probe === probes - 1) {
        body.returnValue(body.readState(`probe${probe}`, types.number));
        return;
      }
      body.if(
        body.equal(
          types.number,
          body.readState('sel', types.number),
          body.constant(types.number, probe),
        ),
        (yes) => yes.returnValue(yes.readState(`probe${probe}`, types.number)),
        (no) => pick(probe + 1, no),
      );
    };
    pick(0, b);
  });
  builder.on({ name: 'observeWatched', sourcePath: ['watched'] }, (b) => {
    const cursor = b.readState('cursor', types.number);
    const fires = b.readState('fires', types.number);
    b.store8('evidence', cursor, b.readDerived('watched', types.number));
    b.store8(
      'evidence',
      b.constant(types.number, probes),
      b.bitAnd(b.add(fires, b.constant(types.number, 1)), b.constant(types.number, 255)),
    );
    b.writeState(
      'cursor',
      b.remainder(b.add(cursor, b.constant(types.number, 1)), b.constant(types.number, probes)),
    );
    b.writeState('fires', b.add(fires, b.constant(types.number, 1)));
  });
  return builder.finish();
}

describe('direct JIT dynamic write publication', () => {
  it.each(['generic', 'generated'] as const)('%s observer rebinds in-place', (reader) => {
    let evidence: Uint8Array | undefined;
    const library = createDeviceLibrary([
      {
        id: 'bench',
        model: churnModel(PROBES, reader),
        create: (context) => {
          const registration = context.attachJit({
            entry: 'bench',
            code: 'code',
            pc: 'pc',
            translate,
          });
          try {
            context.loadBytes('code', new Uint8Array(BLOCKS));
            evidence = context.memory.evidence as Uint8Array;
          } catch (cause) {
            registration.dispose();
            throw cause;
          }
          return { sync() {}, dispose: () => registration.dispose() };
        },
      },
    ]);
    const board = createBoard(library, {
      instances: [{ id: 'bench', type: 'bench' }],
      nets: [],
    });
    try {
      board.runUntil(0);
      expect(board.status).toBe('ready');
      const instance = (board as unknown as { instances: readonly Instance[] }).instances[0]!;
      const subscribers = instance.stateResources.get('sel')!.subscribers;
      expect([...subscribers].some((observer) => 'plan' in observer)).toBe(reader === 'generated');
      const jit: Jit = instance.jits[0]!;
      // 每个 PC 只会被翻译一次，预热两圈后 revision 已经稳定。
      board.runUntil(board.time + 2 * BLOCKS);
      const stats = directJitStats(jit);
      expect(stats).toBeDefined();
      const compiles = stats!.directCompiles;
      const calls = stats!.directCalls;
      const fallbacks = stats!.directFallbacks;
      expect(compiles).toBe(1);
      const session = jit.direct!.session;
      expect(stats!.directSessions).toBe(1);

      const guards = (): string => [...jit.directStateGuards].sort().join(',');
      const observerBefore = instance.observerRevision;
      const delivered = instance.states.get('fires') as number;

      // 一块一块地走完一圈，途中采样守卫集合，并确认程序没有被重编译。
      const signatures = new Set<string>([guards()]);
      for (let step = 0; step < BLOCKS; step += 1) {
        board.runUntil(board.time + 1);
        signatures.add(guards());
        expect(stats!.directCompiles).toBe(compiles);
      }
      board.runUntil(board.time + 4 * BLOCKS);

      // 观察者集合确实一直在动：一圈内出现过不止一种守卫集合。
      expect(signatures.size).toBe(PROBES);
      expect(instance.observerRevision).toBeGreaterThan(observerBefore);
      // 而程序没有被重编译：写入栅栏是运行期判定的。
      expect(stats!.directCompiles).toBe(compiles);
      expect(jit.direct!.session).toBe(session);
      // 观察者只影响写入点的动态发布，不再让被观察的块在入口回退。
      expect(stats!.directFallbacks).toBe(fallbacks);
      expect(stats!.directCalls).toBeGreaterThan(calls);
      expect(stats!.directCalls - stats!.directFallbacks).toBeGreaterThan(calls - fallbacks);
      // 观察者仍然按块顺序收到每次更新。
      expect(instance.states.get('fires') as number).toBeGreaterThan(delivered);
      expect(evidence).toBeDefined();
      for (let probe = 0; probe < PROBES; probe += 1) expect(evidence![probe]).toBe(probe + 1);
    } finally {
      board.dispose();
    }
  });
});

describe('direct JIT instruction-boundary publication', () => {
  it('makes subscriber writes visible before the next instruction and coalesces duplicate writes', () => {
    const builder = createDeviceBuilder({ name: 'BoundaryPublication' });
    builder.memory({ name: 'code', length: 16 });
    builder.state({ name: 'pc', type: types.number, initial: 0 });
    builder.state({ name: 'level', type: types.number, initial: 0 });
    builder.state({ name: 'watched', type: types.number, initial: 0 });
    builder.state({ name: 'flow', type: types.number, initial: 0 });
    builder.state({ name: 'fires', type: types.number, initial: 0 });
    builder.state({ name: 'rounds', type: types.number, initial: 0 });
    builder.state({ name: 'mismatches', type: types.number, initial: 0 });
    builder.reaction(
      {
        name: 'watchBoundary',
        sourcePath: ['watched'],
        sourceType: types.number,
        previous: 'previous',
        current: 'current',
        captures: [],
      },
      {},
      (body) => {
        body.writeState('flow', body.readState('watched', types.number));
        body.writeState(
          'fires',
          body.add(body.readState('fires', types.number), body.constant(types.number, 1)),
        );
      },
    );

    const translate: JitTranslate = (_input, block) => {
      block.instruction({ pc: 0, nextPc: 0 }, (body) => {
        const one = body.constant(types.number, 1);
        const next = body.subtract(one, body.readState('level', types.number));
        // 同一指令写两次同值：发布标志只应在块尾结算一次。
        body.writeState('watched', next);
        body.writeState('watched', next);
        body.elapse(one);
        body.writeState('level', next);
        body.if(
          body.notEqual(types.number, body.readState('flow', types.number), next),
          (drift) => {
            drift.writeState(
              'mismatches',
              drift.add(
                drift.readState('mismatches', types.number),
                drift.constant(types.number, 1),
              ),
            );
          },
        );
        body.writeState(
          'rounds',
          body.add(body.readState('rounds', types.number), body.constant(types.number, 1)),
        );
      });
      return block.finish();
    };

    const library = createDeviceLibrary([
      {
        id: 'boundary',
        model: builder.finish(),
        create: (context) => {
          const registration = context.attachJit({
            entry: 'boundary',
            code: 'code',
            pc: 'pc',
            translate,
          });
          try {
            context.loadBytes('code', new Uint8Array(16));
          } catch (cause) {
            registration.dispose();
            throw cause;
          }
          return { sync() {}, dispose: () => registration.dispose() };
        },
      },
    ]);
    const board = createBoard(library, {
      instances: [{ id: 'boundary', type: 'boundary' }],
      nets: [],
    });
    try {
      board.runUntil(20);
      const instance = (board as unknown as { instances: readonly Instance[] }).instances[0]!;
      const jit = instance.jits[0] as Jit;
      const stats = directJitStats(jit)!;
      expect(stats.directCalls).toBeGreaterThan(stats.directFallbacks);
      const fallbacks = stats.directFallbacks;
      const initialFires = instance.states.get('fires') as number;
      const initialRounds = instance.states.get('rounds') as number;

      board.runUntil(1_000);
      const fires = instance.states.get('fires') as number;
      const rounds = instance.states.get('rounds') as number;
      expect(rounds).toBeGreaterThan(100);
      expect(instance.states.get('mismatches')).toBe(0);
      // 每次指令边界写一个观察值只触发一次 reaction，重复同值写不产生额外边界。
      expect(fires - initialFires).toBe(rounds - initialRounds);
      expect(stats.directFallbacks).toBe(fallbacks);
    } finally {
      board.dispose();
    }
  });

  it('flushes a stop block before the resident direct path exits', () => {
    const builder = createDeviceBuilder({ name: 'StopPublication' });
    builder.memory({ name: 'code', length: 16 });
    builder.state({ name: 'pc', type: types.number, initial: 0 });
    builder.state({ name: 'rounds', type: types.number, initial: 0 });
    builder.state({ name: 'watched', type: types.number, initial: 0 });
    builder.state({ name: 'fires', type: types.number, initial: 0 });
    builder.reaction(
      {
        name: 'watchStop',
        sourcePath: ['watched'],
        sourceType: types.number,
        previous: 'previous',
        current: 'current',
        captures: [],
      },
      {},
      (body) => {
        body.writeState(
          'fires',
          body.add(body.readState('fires', types.number), body.constant(types.number, 1)),
        );
      },
    );

    const translate: JitTranslate = (_input, block) => {
      block.instruction({ pc: 0, nextPc: 1 }, (body) => {
        const next = body.add(
          body.readState('rounds', types.number),
          body.constant(types.number, 1),
        );
        body.writeState('rounds', next);
        const stop = body.greaterThanOrEqual(next, body.constant(types.number, 4));
        const target = body.select(
          types.number,
          stop,
          (yes) => yes.constant(types.number, 1),
          (no) => no.constant(types.number, 0),
        );
        body.redirect(target, body.constant(types.number, 1));
      });
      block.instruction({ pc: 1, nextPc: 2 }, (body) => {
        body.writeState('watched', body.constant(types.number, 7));
        body.stop();
      });
      return block.finish();
    };

    const library = createDeviceLibrary([
      {
        id: 'stop',
        model: builder.finish(),
        create: (context) => {
          const registration = context.attachJit({
            entry: 'stop',
            code: 'code',
            pc: 'pc',
            translate,
          });
          try {
            context.loadBytes('code', new Uint8Array(16));
          } catch (cause) {
            registration.dispose();
            throw cause;
          }
          return { sync() {}, dispose: () => registration.dispose() };
        },
      },
    ]);
    const board = createBoard(library, {
      instances: [{ id: 'stop', type: 'stop' }],
      nets: [],
    });
    try {
      board.runUntil(20);
      const instance = (board as unknown as { instances: readonly Instance[] }).instances[0]!;
      const jit = instance.jits[0] as Jit;
      const stats = directJitStats(jit)!;
      expect(instance.states.get('pc')).toBe(2);
      expect(instance.states.get('watched')).toBe(7);
      expect(instance.states.get('fires')).toBe(1);
      expect(stats.directStopped).toBe(1);
    } finally {
      board.dispose();
    }
  });
});
