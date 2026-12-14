import {
  createDeviceBuilder,
  types,
  type JitInstructionBuilder,
  type Value,
} from '@mica-js/device-model';
import { describe, expect, it, vi } from 'vitest';
import { createBoard, createDeviceLibrary } from '../runtime';
import { genericBodyStats } from '../runtime/execution';
import type { Instance } from '../runtime/instance';
import { directJitStats, type JitRuntimeHost } from '../runtime/jit';
import type { Jit } from '../runtime/state';
import { SimulationError, type BoardOptions, type JitTraceHints } from '../types';
import type { JitDelay, JitDirectTiming, JitLoopAddress, JitOptions, JitTranslate } from '../types';

/**
 * `compileBody` is wrapped only to force a generic compile failure in one scenario. Every
 * other call delegates to the real compiler.
 */
const compilerState = vi.hoisted(() => ({ failGenericBody: false }));
vi.mock('@mica-js/compiler', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@mica-js/compiler')>();
  return {
    ...actual,
    compileBody: (
      region: Parameters<typeof actual.compileBody>[0],
      options?: Parameters<typeof actual.compileBody>[1],
    ) => {
      if (compilerState.failGenericBody) throw new TypeError('generic body compile failure');
      return actual.compileBody(region, options);
    },
  };
});

const CODE = 16;
const SRAM = 32;

interface HarnessOptions {
  readonly traceHints?: JitTraceHints;
  readonly directTracePolicy?: BoardOptions['directTracePolicy'];
  readonly pcName?: string;
  readonly name?: string;
  readonly translate: JitTranslate;
  readonly configure?: (builder: ReturnType<typeof createDeviceBuilder>) => void;
  readonly directTiming?: JitDirectTiming;
  readonly translationIdentity?: JitOptions['translationIdentity'];
  readonly directTier?: JitOptions['directTier'];
  readonly shareDirectBodies?: boolean;
  readonly shareDirectArtifacts?: boolean;
  readonly delays?: ReadonlyMap<number, JitDelay>;
  readonly polling?: JitOptions['polling'];
  readonly beforeInstruction?: JitOptions['beforeInstruction'];
  readonly functions?: JitOptions['functions'];
  readonly codeLength?: number;
  readonly execution?: BoardOptions['execution'];
  readonly wasmShards?: BoardOptions['wasmShards'];
  readonly nets?: Parameters<typeof createBoard>[1]['nets'];
  readonly load?: Uint8Array;
}

interface Harness {
  readonly board: ReturnType<typeof createBoard>;
  readonly instance: Instance;
  readonly jit: Jit;
  readonly dispose: () => void;
}

function createHarness(options: HarnessOptions): Harness {
  const name = options.name ?? 'DirectTiming';
  const builder = createDeviceBuilder({ name });
  builder.memory({ name: 'code', length: options.codeLength ?? CODE });
  builder.memory({ name: 'sram', length: SRAM });
  builder.memory({ name: 'psw', length: 1 });
  for (const state of [
    options.pcName ?? 'pc',
    'prefix',
    'terminal',
    'observed',
    'serviceElapsed',
    'serviceDeadline',
    'clockPs',
    'hookRuns',
  ])
    builder.state({ name: state, type: types.number, initial: 0 });
  builder.state({ name: 'blockedFlag', type: types.bool, initial: false });
  options.configure?.(builder);
  const library = createDeviceLibrary([
    {
      id: name,
      model: builder.finish(),
      create: (context) => {
        const registration = context.attachJit({
          entry: name,
          code: 'code',
          pc: options.pcName ?? 'pc',
          ...(options.directTiming === undefined ? {} : { directTiming: options.directTiming }),
          ...(options.translationIdentity === undefined
            ? {}
            : { translationIdentity: options.translationIdentity }),
          ...(options.directTier === undefined ? {} : { directTier: options.directTier }),
          ...(options.shareDirectBodies === undefined
            ? {}
            : { shareDirectBodies: options.shareDirectBodies }),
          ...(options.shareDirectArtifacts === undefined
            ? {}
            : { shareDirectArtifacts: options.shareDirectArtifacts }),
          ...(options.delays === undefined ? {} : { delays: options.delays }),
          ...(options.polling === undefined ? {} : { polling: options.polling }),
          ...(options.beforeInstruction === undefined
            ? {}
            : { beforeInstruction: options.beforeInstruction }),
          ...(options.functions === undefined ? {} : { functions: options.functions }),
          translate: options.translate,
        });
        if (options.traceHints) registration.configureTraces!(options.traceHints);
        try {
          context.loadBytes('code', options.load ?? new Uint8Array([1]));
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
    { instances: [{ id: name, type: name }], nets: options.nets ?? [] },
    {
      execution: options.execution ?? 'throughput',
      ...(options.wasmShards === undefined ? {} : { wasmShards: options.wasmShards }),
      ...(options.directTracePolicy && { directTracePolicy: options.directTracePolicy }),
    },
  );
  const instance = (board as unknown as { instances: readonly Instance[] }).instances[0]!;
  return {
    board,
    instance,
    jit: instance.jits[0]!,
    dispose: () => board.dispose(),
  };
}

function currentPc(instance: Instance): number {
  return instance.states.get('pc') as number;
}

/** A pure prefix, a terminal write, and a stop instruction in one translated block. */
function spanTranslate(mark: boolean): JitTranslate {
  return (input, block) => {
    if (input.pc === 0) {
      block.instruction({ pc: 0, nextPc: 1 }, (body) => {
        body.writeState(
          'prefix',
          body.add(body.readState('prefix', types.number), body.constant(types.number, 1)),
        );
        body.elapse(10);
      });
      block.instruction({ pc: 1, nextPc: 2 }, (body) => {
        body.writeState('terminal', body.constant(types.number, 1));
        body.elapse(10);
      });
      block.instruction({ pc: 2, nextPc: 2 }, (body) => body.stop());
      if (mark) input.markDirectSpan?.(0, 2);
    } else if (input.pc === 1) {
      block.instruction({ pc: 1, nextPc: 2 }, (body) => {
        body.writeState('terminal', body.constant(types.number, 1));
        body.elapse(10);
      });
      block.instruction({ pc: 2, nextPc: 2 }, (body) => body.stop());
    } else {
      block.instruction({ pc: input.pc, nextPc: input.pc }, (body) => body.stop());
    }
    return block.finish();
  };
}

interface SpanRun {
  readonly terminal: number;
  readonly prefix: number;
  readonly time: number;
  readonly spans: number;
  readonly spanRuns: number;
  readonly spansRejected: number;
  readonly genericInstructions: number;
}

function spanRun(target: number, options: Partial<HarnessOptions> = {}): SpanRun {
  const harness = createHarness({
    name: 'Span',
    translate: spanTranslate(options.directTiming !== undefined),
    ...options,
  });
  try {
    harness.board.runUntil(target);
    const stats = directJitStats(harness.jit)!;
    return {
      terminal: harness.instance.states.get('terminal') as number,
      prefix: harness.instance.states.get('prefix') as number,
      time: harness.board.time,
      spans: stats.directSpans,
      spanRuns: stats.directSpanRuns,
      spansRejected: stats.directSpanRejected,
      genericInstructions: stats.directGenericInstructions,
    };
  } finally {
    harness.dispose();
  }
}

function service(elapsed = 'clockPs', deadline = 'serviceDeadline'): JitDirectTiming {
  return { service: { elapsed, deadline } };
}

describe('direct span timing', () => {
  it('executes the terminal only when the prefix completes before the host horizon', () => {
    const marked = (target: number): SpanRun => spanRun(target, { directTiming: service() });
    const plain = (target: number): SpanRun => spanRun(target);

    // The terminal starts at 10 ps. At and inside its start boundary it stays unwritten.
    expect(marked(9)).toMatchObject({ terminal: 0, prefix: 1, spanRuns: 0, spans: 1 });
    expect(marked(10)).toMatchObject({ terminal: 0, prefix: 1, spanRuns: 0, spans: 1 });
    expect(marked(11)).toMatchObject({ terminal: 1, prefix: 1, spanRuns: 1, spans: 1 });

    for (const target of [9, 10, 11]) {
      const fused = marked(target);
      const reference = plain(target);
      expect(fused.terminal, `terminal at ${target}`).toBe(reference.terminal);
      expect(fused.prefix, `prefix at ${target}`).toBe(reference.prefix);
      expect(fused.time, `time at ${target}`).toBe(reference.time);
      expect(reference.spanRuns).toBe(0);
      expect(reference.spans).toBe(0);
    }
    // At the exact terminal start the fused route is not selected.
    expect(marked(10).spanRuns).toBe(0);
  });

  it('shortens the horizon with service deadline and elapsed states using a strict bound', () => {
    const run = (clockPs: number, serviceDeadline: number): SpanRun => {
      const harness = createHarness({
        name: 'Service',
        translate: spanTranslate(true),
        directTiming: service(),
      });
      harness.instance.states.set('clockPs', clockPs);
      harness.instance.states.set('serviceDeadline', serviceDeadline);
      try {
        harness.board.runUntil(100);
        const stats = directJitStats(harness.jit)!;
        return {
          terminal: harness.instance.states.get('terminal') as number,
          prefix: harness.instance.states.get('prefix') as number,
          time: harness.board.time,
          spans: stats.directSpans,
          spanRuns: stats.directSpanRuns,
          spansRejected: stats.directSpanRejected,
          genericInstructions: stats.directGenericInstructions,
        };
      } finally {
        harness.dispose();
      }
    };

    // H = t + (deadline - elapsed); prefix end 10 must be strictly below H.
    expect(run(0, 10).spanRuns).toBe(0);
    expect(run(0, 11).spanRuns).toBe(1);
    // Elapsed 5 / deadline 15 makes the absolute service horizon exactly 10.
    expect(run(5, 15).spanRuns).toBe(0);
    expect(run(5, 16).spanRuns).toBe(1);
    // A deadline of zero means no service bound; the host deadline admits.
    expect(run(0, 0).spanRuns).toBe(1);

    // Invalid timing states take the ordinary path and still reach the terminal.
    for (const [clockPs, deadline] of [
      [-1, 100],
      [0, -1],
      [0, 1.5],
      [Number.NaN, 100],
      [0, Number.NaN],
    ]) {
      const invalid = run(clockPs!, deadline!);
      expect(invalid.terminal, `${clockPs}/${deadline}`).toBe(1);
      expect(invalid.spanRuns, `${clockPs}/${deadline}`).toBe(0);
    }
  });

  it('honours the blocked guard and falls back on prefix observers and entry hooks', () => {
    const blocked = (value: boolean): SpanRun => {
      const harness = createHarness({
        name: 'Blocked',
        directTiming: { ...service(), blocked: 'blocked' },
        configure: (builder) => {
          builder.pureFn({ name: 'blocked', params: [], returns: types.bool }, (body) =>
            body.returnValue(body.readState('blockedFlag', types.bool)),
          );
        },
        translate: spanTranslate(true),
      });
      harness.instance.states.set('blockedFlag', value);
      harness.instance.states.set('serviceDeadline', 1_000);
      try {
        harness.board.runUntil(11);
        const stats = directJitStats(harness.jit)!;
        return {
          terminal: harness.instance.states.get('terminal') as number,
          prefix: harness.instance.states.get('prefix') as number,
          time: harness.board.time,
          spans: stats.directSpans,
          spanRuns: stats.directSpanRuns,
          spansRejected: stats.directSpanRejected,
          genericInstructions: stats.directGenericInstructions,
        };
      } finally {
        harness.dispose();
      }
    };
    expect(blocked(false)).toMatchObject({ terminal: 1, spanRuns: 1 });
    expect(blocked(true)).toMatchObject({ terminal: 1, spanRuns: 0 });

    const observed = createHarness({
      name: 'Observed',
      directTiming: service(),
      configure: (builder) => {
        builder.on({ name: 'watchPrefix', sourcePath: ['prefix'] }, (body) => {
          body.writeState('observed', body.readState('prefix', types.number));
        });
      },
      translate: spanTranslate(true),
    });
    try {
      observed.board.runUntil(11);
      const stats = directJitStats(observed.jit)!;
      expect(observed.instance.states.get('terminal')).toBe(1);
      expect(stats.directSpanRuns).toBe(0);
      expect(stats.directSpans).toBe(0);
      expect(observed.instance.states.get('observed')).toBe(1);
    } finally {
      observed.dispose();
    }

    const hooked = createHarness({
      name: 'Hooked',
      directTiming: service(),
      configure: (builder) => {
        builder.derived({ name: 'shouldHook', type: types.bool }, (body) =>
          body.returnValue(
            body.greaterThan(
              body.readState('prefix', types.number),
              body.constant(types.number, 0),
            ),
          ),
        );
        builder.fn({ name: 'enterHook', params: [] }, (body) => {
          body.writeState(
            'hookRuns',
            body.add(body.readState('hookRuns', types.number), body.constant(types.number, 1)),
          );
        });
      },
      beforeInstruction: { when: 'shouldHook', call: 'enterHook' },
      translate: spanTranslate(true),
    });
    try {
      hooked.board.runUntil(11);
      const stats = directJitStats(hooked.jit)!;
      expect(hooked.instance.states.get('terminal')).toBe(1);
      expect(stats.directSpanRuns).toBe(0);
      expect(stats.directSpans).toBe(0);
      // The hook read makes the prefix write an entry barrier for the compiler.
      expect(stats.directSpanRejected).toBeGreaterThan(0);
    } finally {
      hooked.dispose();
    }
  });
});

function tickTail(body: JitInstructionBuilder, duration: number, tick: boolean) {
  const elapsed = body.readState('clockPs', types.number);
  const deadline = body.readState('serviceDeadline', types.number);
  const zero = body.constant(types.number, 0);
  const active = body.notEqual(types.number, deadline, zero);
  const pending = body.add(elapsed, body.constant(types.number, duration));
  const due = body.and(active, (test) => test.greaterThanOrEqual(pending, deadline));
  const blocked = body.callPureValue('blocked', types.bool);
  const slow = body.or(blocked, () => due);
  body.if(
    slow,
    (tail) => {
      tail.writeState('clockPs', pending);
      tail.writeState('observed', tail.add(tail.readState('observed', types.number), 1));
    },
    (tail) => {
      tail.writeState(
        'clockPs',
        tick
          ? tail.select(
              types.number,
              active,
              () => pending,
              () => zero,
            )
          : pending,
      );
    },
  );
}

describe('guarded Direct instruction tails in throughput', () => {
  function run(options: {
    mark: boolean;
    deadline: number;
    targets: readonly number[];
    eventAt?: number;
    changeGuard?: boolean;
  }) {
    const harness = createHarness({
      ...(options.mark ? { directTiming: { ...service(), blocked: 'blocked' } } : {}),
      configure: (builder) => {
        builder.pureFn({ name: 'blocked', params: [], returns: types.bool }, (body) =>
          body.returnValue(body.readState('blockedFlag', types.bool)),
        );
        if (options.eventAt !== undefined) {
          const eventAt = options.eventAt;
          builder.start((body) => {
            body.wait(body.constant(types.number, eventAt));
            body.writeState('blockedFlag', body.constant(types.bool, true));
          });
        }
      },
      translate: (input, block) => {
        if (input.pc === 0) {
          block.instruction({ pc: 0, nextPc: 1 }, (body) => {
            if (options.changeGuard)
              body.writeState('blockedFlag', body.constant(types.bool, true));
            body.elapse(5);
            tickTail(body, 5, true);
          });
          block.instruction({ pc: 1, nextPc: 2 }, (body) => {
            body.elapse(5);
            tickTail(body, 5, false);
          });
          block.instruction({ pc: 2, nextPc: 3 }, (body) => {
            body.writeState('terminal', body.readState('clockPs', types.number));
            body.elapse(7);
            body.writeState('prefix', body.add(body.readState('prefix', types.number), 1));
          });
          input.markDirectSpan?.(0, 3);
        } else {
          block.instruction({ pc: 3, nextPc: 3 }, (body) => body.stop());
        }
        return block.finish();
      },
    });
    const { states } = harness.instance;
    states.set('terminal', -1);
    states.set('clockPs', 4);
    states.set('serviceDeadline', options.deadline);
    try {
      const samples = options.targets.map((target) => {
        harness.board.runUntil(target);
        return {
          terminal: states.get('terminal'),
          elapsed: states.get('clockPs'),
          slowTails: states.get('observed'),
          terminalTails: states.get('prefix'),
          time: harness.board.time,
        };
      });
      return { samples, spanRuns: directJitStats(harness.jit)!.directSpanRuns };
    } finally {
      harness.dispose();
    }
  }

  it('gives the terminal the elapsed from both prefixes and resumes its suffix once', () => {
    for (const [deadline, expectedElapsed] of [
      [0, 5],
      [100, 14],
    ]) {
      const options = { deadline: deadline!, targets: [11, 17, 18, 21] };
      const marked = run({ ...options, mark: true });
      expect(marked.samples).toEqual(run({ ...options, mark: false }).samples);
      expect(marked.spanRuns).toBe(1);
      expect(marked.samples.map(({ terminal }) => terminal)).toEqual(
        Array(4).fill(expectedElapsed),
      );
      expect(marked.samples.map(({ terminalTails }) => terminalTails)).toEqual([0, 0, 1, 1]);
    }
  });

  it('keeps host, service and same-time model events on the ordinary path', () => {
    const onHostBoundary = run({ mark: true, deadline: 100, targets: [9, 10, 11] });
    expect(onHostBoundary.spanRuns).toBe(0);
    expect(onHostBoundary.samples.map(({ terminal }) => terminal)).toEqual([-1, -1, 14]);
    for (const options of [
      { deadline: 14, targets: [11, 18] },
      { deadline: 100, eventAt: 10, targets: [11, 18] },
      { deadline: 100, changeGuard: true, targets: [11, 18] },
    ]) {
      const marked = run({ ...options, mark: true });
      expect(marked.samples).toEqual(run({ ...options, mark: false }).samples);
      expect(marked.spanRuns).toBe(0);
      expect(marked.samples[0]!.slowTails).toBeGreaterThan(0);
    }
  });

  it('folds guarded loop tails up to service equality and clears idle time as specified', () => {
    for (const [deadline, targets, expectedElapsed, expectedSlowTails, expectedRounds] of [
      [54, [50, 51], [44, 54], [0, 1], 4],
      [0, [55, 60, 61], [0, 0, 0], [0, 0, 0], 5],
    ] as const) {
      const runLoop = (mark: boolean) => {
        const harness = createHarness({
          ...(mark ? { directTiming: { ...service(), blocked: 'blocked' } } : {}),
          configure: (builder) => {
            builder.pureFn({ name: 'blocked', params: [], returns: types.bool }, (body) =>
              body.returnValue(body.readState('blockedFlag', types.bool)),
            );
          },
          translate(input, block) {
            block.instruction({ pc: 0, nextPc: 0 }, (body) => {
              body.writeState('pc', body.constant(types.number, 0));
              body.elapse(10);
              tickTail(body, 10, true);
            });
            input.markDirectLoop?.(0, { kind: 'spin' });
            return block.finish();
          },
        });
        const { states } = harness.instance;
        states.set('clockPs', 4);
        states.set('serviceDeadline', deadline);
        try {
          const samples = targets.map((target) => {
            harness.board.runUntil(target);
            return [states.get('clockPs'), states.get('observed')];
          });
          return { samples, loopRounds: directJitStats(harness.jit)!.directLoopRounds };
        } finally {
          harness.dispose();
        }
      };
      const marked = runLoop(true);
      expect(marked.samples).toEqual(runLoop(false).samples);
      expect(marked.samples.map(([elapsed]) => elapsed)).toEqual(expectedElapsed);
      expect(marked.samples.map(([, slowTails]) => slowTails)).toEqual(expectedSlowTails);
      expect(marked.loopRounds).toBe(expectedRounds);
    }
  });
});

interface LoopOptions {
  readonly mark?: boolean;
  readonly address?: JitLoopAddress;
  readonly candidateAddress?: JitLoopAddress;
  readonly candidateMemory?: string;
  readonly memory?: string;
  readonly duration?: number;
  readonly counter?: number;
  readonly selector?: number;
  readonly directTiming?: JitDirectTiming;
  readonly blocked?: boolean;
}

function createLoopHarness(options: LoopOptions = {}): Harness {
  const address = options.address ?? { kind: 'constant', offset: 5 };
  const candidate = options.candidateAddress ?? address;
  const candidateMemory = options.candidateMemory ?? options.memory ?? 'sram';
  const memory = options.memory ?? 'sram';
  const duration = options.duration ?? 10;
  const mark = options.mark !== false;
  const translate: JitTranslate = (input, block) => {
    if (input.pc === 0) {
      block.instruction({ pc: 0, nextPc: 2 }, (body) => {
        let offset;
        if (address.kind === 'constant') {
          offset = body.constant(types.number, address.offset);
        } else {
          const selector = body.load8(
            body.memory(address.memory),
            body.constant(types.number, address.offset),
          );
          const masked = body.bitAnd(selector, body.constant(types.number, address.mask));
          offset = body.bitOr(masked, body.constant(types.number, address.bits));
        }
        const counter = body.load8(body.memory(memory), offset);
        const next = body.bitAnd(
          body.subtract(counter, body.constant(types.number, 1)),
          body.constant(types.number, 255),
        );
        body.store8(body.memory(memory), offset, next);
        body.if(body.notEqual(types.number, next, body.constant(types.number, 0)), (yes) => {
          yes.writeState('pc', yes.constant(types.number, 0));
        });
        body.elapse(duration);
      });
      block.instruction({ pc: 2, nextPc: 2 }, (body) => body.stop());
      if (mark)
        input.markDirectLoop?.(0, {
          kind: 'decrement8',
          memory: candidateMemory,
          address: candidate,
        });
    } else {
      block.instruction({ pc: input.pc, nextPc: input.pc }, (body) => body.stop());
    }
    return block.finish();
  };
  const harness = createHarness({
    name: 'Loop',
    translate,
    ...(options.directTiming === undefined && !options.blocked
      ? {}
      : {
          directTiming:
            options.directTiming ??
            ({ ...service(), blocked: 'blocked' } satisfies JitDirectTiming),
        }),
    ...(options.blocked
      ? {
          configure: (builder: ReturnType<typeof createDeviceBuilder>) => {
            builder.pureFn({ name: 'blocked', params: [], returns: types.bool }, (body) =>
              body.returnValue(body.readState('blockedFlag', types.bool)),
            );
          },
        }
      : {}),
  });
  if (options.blocked) harness.instance.states.set('blockedFlag', true);
  if (address.kind === 'maskedByte') {
    harness.instance.memory(address.memory)[address.offset] = options.selector ?? 0;
    const target = (((options.selector ?? 0) & address.mask) | address.bits) >>> 0;
    harness.instance.memory(memory)[target] = (options.counter ?? 0) & 255;
  } else {
    harness.instance.memory(memory)[address.offset] = (options.counter ?? 0) & 255;
  }
  return harness;
}

interface LoopRun {
  readonly pc: number;
  readonly time: number;
  readonly counter: number;
  readonly loops: number;
  readonly loopRounds: number;
  readonly loopsRejected: number;
  readonly candidates: number;
  readonly markAddressRejected: number;
}

function loopRun(target: number, options: LoopOptions = {}): LoopRun {
  const harness = createLoopHarness(options);
  try {
    harness.board.runUntil(target);
    const stats = directJitStats(harness.jit)!;
    const address = options.address ?? { kind: 'constant', offset: 5 };
    const memory = options.memory ?? 'sram';
    const targetAddress =
      address.kind === 'constant'
        ? address.offset
        : (((options.selector ?? 0) & address.mask) | address.bits) >>> 0;
    return {
      pc: currentPc(harness.instance),
      time: harness.board.time,
      counter: harness.instance.memory(memory)[targetAddress]!,
      loops: stats.directLoops,
      loopRounds: stats.directLoopRounds,
      loopsRejected: stats.directLoopRejected,
      candidates: stats.directLoopCandidates,
      markAddressRejected: stats.directLoopMarkRejected.address,
    };
  } finally {
    harness.dispose();
  }
}

describe('direct loop folding', () => {
  it('folds decrement8 rounds and keeps the boundary round exact for every counter value', () => {
    for (const [counter, folded] of [
      [0, 255],
      [1, 0],
      [2, 1],
      [255, 254],
    ] as const) {
      const total = counter === 0 ? 256 : counter;
      const result = loopRun(total * 10, {
        counter,
        directTiming: service(),
      });
      expect(result.counter, `counter ${counter}`).toBe(0);
      expect(result.pc, `counter ${counter}`).toBe(2);
      expect(result.time, `counter ${counter}`).toBe(total * 10);
      expect(result.loopRounds, `counter ${counter}`).toBe(folded);
      expect(result.loops, `counter ${counter}`).toBe(1);
      expect(result.loopsRejected, `counter ${counter}`).toBe(0);
      // One folded range and one real boundary round still execute.
      expect(result.loopRounds, `counter ${counter}`).toBeLessThan(total);
    }

    // An unmarked reference reaches the same counter, PC and time.
    const reference = loopRun(100, { mark: false, counter: 10 });
    const fused = loopRun(100, { counter: 10, directTiming: service() });
    expect(fused).toMatchObject({ counter: reference.counter, pc: reference.pc, time: 100 });
    expect(reference.loops).toBe(0);
    expect(reference.loopRounds).toBe(0);

    // A target inside the loop resumes from the ordinary counter/PC state.
    const middle = loopRun(35, { counter: 10, directTiming: service() });
    expect(middle).toMatchObject({ pc: 0, time: 35, counter: 6, loopRounds: 3 });
    const resumed = createLoopHarness({ counter: 6, directTiming: service() });
    try {
      resumed.board.runUntil(65);
      const stats = directJitStats(resumed.jit)!;
      expect(resumed.instance.memory('sram')[5]).toBe(0);
      expect(currentPc(resumed.instance)).toBe(2);
      expect(stats.directLoopRounds).toBe(5);
    } finally {
      resumed.dispose();
    }
  });

  it('folds maskedByte selectors and rejects only the unproven span/loop cases', () => {
    const address: JitLoopAddress = {
      kind: 'maskedByte',
      memory: 'psw',
      offset: 0,
      mask: 0x18,
      bits: 3,
    };
    const result = loopRun(14, {
      address,
      selector: 0x10,
      counter: 2,
      duration: 7,
      directTiming: service(),
    });
    const target = (0x10 & 0x18) | 3;
    expect(target).toBe(19);
    expect(result).toMatchObject({ counter: 0, pc: 2, time: 14, loopRounds: 1, loops: 1 });

    // A selector that can synthesize an out-of-range address is rejected at attach time.
    const rejectedAddress = loopRun(20, {
      candidateAddress: {
        kind: 'maskedByte',
        memory: 'psw',
        offset: 0,
        mask: 0xff,
        bits: 0xff,
      },
      counter: 2,
      directTiming: service(),
    });
    expect(rejectedAddress.loops).toBe(0);
    expect(rejectedAddress.loopsRejected).toBe(0);
    expect(rejectedAddress.counter).toBe(0);
    expect(rejectedAddress.markAddressRejected).toBe(1);
  });

  it('rejects code memory counters and masked selectors in the runtime marker', () => {
    const codeCounter = loopRun(20, {
      memory: 'sram',
      candidateMemory: 'code',
      counter: 2,
      directTiming: service(),
    });
    expect(codeCounter).toMatchObject({
      counter: 0,
      pc: 2,
      loops: 0,
      loopRounds: 0,
      loopsRejected: 0,
      candidates: 0,
      markAddressRejected: 1,
    });

    const codeSelector = loopRun(20, {
      candidateAddress: {
        kind: 'maskedByte',
        memory: 'code',
        offset: 0,
        mask: 0x03,
        bits: 0,
      },
      counter: 2,
      directTiming: service(),
    });
    expect(codeSelector).toMatchObject({
      counter: 0,
      pc: 2,
      loops: 0,
      loopRounds: 0,
      loopsRejected: 0,
      candidates: 0,
      markAddressRejected: 1,
    });
  });

  it('honours the blocked guard for loop folding', () => {
    const harness = createLoopHarness({ counter: 2, blocked: true });
    try {
      harness.board.runUntil(20);
      const stats = directJitStats(harness.jit)!;
      expect(harness.instance.memory('sram')[5]).toBe(0);
      expect(currentPc(harness.instance)).toBe(2);
      expect(stats.directLoops).toBe(1);
      expect(stats.directLoopRounds).toBe(0);
    } finally {
      harness.dispose();
    }
  });

  it('folds only complete spin rounds and matches the unfused time and PC', () => {
    const translate =
      (mark: boolean): JitTranslate =>
      (input, block) => {
        if (input.pc === 0) {
          block.instruction({ pc: 0, nextPc: 0 }, (body) => {
            body.writeState('pc', body.constant(types.number, 0));
            body.elapse(10);
          });
          if (mark) input.markDirectLoop?.(0, { kind: 'spin' });
        } else {
          block.instruction({ pc: input.pc, nextPc: input.pc }, (body) => body.stop());
        }
        return block.finish();
      };
    const run = (
      target: number,
      mark: boolean,
    ): { time: number; pc: number; rounds: number; loops: number; rejected: number } => {
      const harness = createHarness({
        name: 'Spin',
        translate: translate(mark),
        directTiming: service(),
      });
      try {
        harness.board.runUntil(target);
        const stats = directJitStats(harness.jit)!;
        return {
          time: harness.board.time,
          pc: currentPc(harness.instance),
          rounds: stats.directLoopRounds,
          loops: stats.directLoops,
          rejected: stats.directLoopRejected,
        };
      } finally {
        harness.dispose();
      }
    };
    for (const target of [10, 11, 35, 100]) {
      const fused = run(target, true);
      const reference = run(target, false);
      expect(fused.time, `time at ${target}`).toBe(target);
      expect(fused.pc, `pc at ${target}`).toBe(reference.pc);
      expect(fused.time, `fused time at ${target}`).toBe(reference.time);
      expect(fused.rounds, `rounds at ${target}`).toBe(
        target > 10 ? Math.floor((target - 1) / 10) : 0,
      );
      expect(fused.loops).toBe(1);
      expect(fused.rejected).toBe(0);
      expect(reference.rounds).toBe(0);
      expect(reference.loops).toBe(0);
    }
  });
});

describe('direct timing marker validation', () => {
  it('drops malformed span/loop/dependency markers without failing translation', () => {
    let spanCallbacks = 0;
    let loopCallbacks = 0;
    const translate: JitTranslate = (input, block) => {
      for (let pc = 0; pc <= 9; pc++)
        block.instruction({ pc, nextPc: pc === 9 ? 9 : pc + 1 }, (body) => {
          body.elapse(1);
        });
      const span = input.markDirectSpan!;
      span(0, 1);
      span(Number.NaN, 2);
      span(4, 2);
      span(4, 2);
      span(100, 2);
      span(6, 2);
      span(9, 2);
      const loop = input.markDirectLoop!;
      loop(7, { kind: 'bogus' } as never);
      loop(99, { kind: 'spin' });
      loop(2, { kind: 'bogus' } as never);
      loop(2, { kind: 'bogus' } as never);
      loop(5, { kind: 'spin' });
      loop(1, { kind: 'spin' });
      loop(6, { kind: 'spin' });
      loop(3, {
        kind: 'decrement8',
        memory: 'missing',
        address: { kind: 'constant', offset: 0 },
      });
      loop(0, {
        kind: 'decrement8',
        memory: 'sram',
        address: { kind: 'maskedByte', memory: 'code', offset: 0, mask: 1, bits: 0 },
      });
      loop(8, {
        kind: 'decrement8',
        memory: 'sram',
        address: { kind: 'maskedByte', memory: 'psw', offset: 0, mask: 0xff, bits: 0xff },
      });
      const dependencies = input.markTranslationDependencies!;
      dependencies([
        { offset: 0, length: 1 },
        { offset: 5, length: 0 },
      ]);
      dependencies([
        { offset: -1, length: 1 },
        { offset: 0, length: 1.5 },
        { offset: 'x', length: 1 } as never,
      ]);
      dependencies([{ offset: 0, length: 999 }]);
      dependencies('bad' as never);
      spanCallbacks += 7;
      loopCallbacks += 10;
      return block.finish();
    };
    const harness = createHarness({
      name: 'Rejections',
      translate,
      directTiming: service('serviceElapsed', 'serviceDeadline'),
      translationIdentity: { abi: 'test', configuration: 'default' },
      polling: [
        { pc: 4, predicate: 'awake' },
        { pc: 5, predicate: 'awake' },
      ],
      configure: (builder) => {
        builder.pureFn({ name: 'awake', params: [], returns: types.bool }, (body) =>
          body.returnValue(body.constant(types.bool, true)),
        );
      },
      delays: new Map([[1, { counter: 'pc', cycles: 5 }]]),
    });
    try {
      harness.board.runUntil(1);
      expect(harness.board.status).toBe('ready');
      const stats = directJitStats(harness.jit)!;
      expect(stats.directSpanCallbacks).toBe(spanCallbacks);
      expect(stats.directLoopCallbacks).toBe(loopCallbacks);
      expect(stats.directSpanCandidates).toBe(0);
      expect(stats.directLoopCandidates).toBe(0);
      expect(stats.directSpanMarkRejected).toEqual({
        invalid: 2,
        unknownPc: 1,
        duplicate: 1,
        discontinuous: 1,
        notAdmitted: 1,
        conflict: 1,
      });
      expect(stats.directLoopMarkRejected).toEqual({
        invalid: 2,
        unknownPc: 1,
        duplicate: 1,
        notAdmitted: 1,
        delayConflict: 1,
        conflict: 1,
        address: 3,
      });
      expect(stats.directDependencyMarkRejected).toEqual({ invalidRange: 4, outsideView: 1 });
      expect(currentPc(harness.instance)).toBe(1);
    } finally {
      harness.dispose();
    }
  });

  it('fails closed when a declared quiet guard cannot be resolved at binding time', () => {
    const harness = createHarness({
      name: 'FailClosedGuard',
      directTiming: { ...service(), blocked: 'blocked' },
      configure: (builder) => {
        builder.pureFn({ name: 'blocked', params: [], returns: types.bool }, (body) =>
          body.returnValue(body.readState('blockedFlag', types.bool)),
        );
      },
      translate: spanTranslate(true),
    });
    try {
      const declaration = harness.instance.declarations.get('blocked')!;
      harness.instance.declarations.set('blocked', {
        ...declaration,
        pure: false,
      } as typeof declaration);
      harness.board.runUntil(11);
      const stats = directJitStats(harness.jit)!;
      // The marker was collected, but the unresolvable guard kept it out of the session and
      // omitted the compiler timing binding entirely.
      expect(stats.directSpanCandidates).toBe(1);
      expect(stats.directSpans).toBe(0);
      expect(stats.directSpanRuns).toBe(0);
      expect(harness.instance.states.get('terminal')).toBe(1);
    } finally {
      harness.dispose();
    }
  });

  it('does not expose timing or dependency callbacks without their options', () => {
    const seen: (boolean | undefined)[] = [];
    const translate: JitTranslate = (input, block) => {
      seen.push(
        input.markDirectSpan === undefined,
        input.markDirectLoop === undefined,
        input.markTranslationDependencies === undefined,
      );
      block.instruction({ pc: input.pc, nextPc: input.pc }, (body) => body.stop());
      return block.finish();
    };
    const harness = createHarness({ name: 'NoMarks', translate });
    try {
      harness.board.runUntil(1);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every(Boolean)).toBe(true);
      expect(directJitStats(harness.jit)!.directSpanCallbacks).toBe(0);
      expect(directJitStats(harness.jit)!.directLoopCallbacks).toBe(0);
    } finally {
      harness.dispose();
    }
  });
});

const noopTranslate: JitTranslate = (_input, block) => block.finish();

function validationModel() {
  const builder = createDeviceBuilder({ name: 'Validation' });
  builder.memory({ name: 'code', length: CODE });
  builder.state({ name: 'pc', type: types.number, initial: 0 });
  builder.state({ name: 'flag', type: types.bool, initial: false });
  builder.pureFn({ name: 'pureBool', params: [], returns: types.bool }, (body) =>
    body.returnValue(body.constant(types.bool, false)),
  );
  builder.pureFn({ name: 'pureNumber', params: [], returns: types.number }, (body) =>
    body.returnValue(body.constant(types.number, 0)),
  );
  builder.pureFn(
    { name: 'pureParam', params: [{ name: 'value', type: types.number }], returns: types.bool },
    (body) => body.returnValue(body.constant(types.bool, false)),
  );
  builder.fn({ name: 'fnBool', params: [], returns: types.bool }, (body) =>
    body.returnValue(body.constant(types.bool, false)),
  );
  return builder.finish();
}

function attachFailure(options: Record<string, unknown>): SimulationError | undefined {
  const model = validationModel();
  const library = createDeviceLibrary([
    {
      id: 'validation',
      model,
      create: (context) => {
        const registration = context.attachJit({
          entry: 'validation',
          code: 'code',
          pc: 'pc',
          translate: noopTranslate,
          ...options,
        } as unknown as JitOptions);
        return { sync() {}, dispose: () => registration.dispose() };
      },
    },
  ]);
  try {
    const board = createBoard(library, {
      instances: [{ id: 'validation', type: 'validation' }],
      nets: [],
    });
    board.dispose();
    return undefined;
  } catch (cause) {
    return cause as SimulationError;
  }
}

/** The board wraps factory failures; the attach diagnostic remains in the cause chain. */
function hasDiagnostic(value: unknown, code: string, phase?: string): boolean {
  let current: SimulationError | undefined = value instanceof SimulationError ? value : undefined;
  while (current !== undefined) {
    if (current.code === code && (phase === undefined || current.diagnostic.phase === phase))
      return true;
    const cause = current.diagnostic.cause;
    current = cause instanceof SimulationError ? cause : undefined;
  }
  return false;
}

function expectAttachFailure(options: Record<string, unknown>, label: string): void {
  const error = attachFailure(options);
  expect(error, label).toBeInstanceOf(SimulationError);
  expect(hasDiagnostic(error, 'INVALID_BINDING'), label).toBe(true);
}

describe('direct timing attach validation', () => {
  it('rejects malformed timing, identity and tier options', () => {
    expectAttachFailure(
      { directTiming: { service: { elapsed: 'pc', deadline: 'pc', extra: 1 } } },
      'service extra field',
    );
    expectAttachFailure({ directTiming: { service: { elapsed: 'pc' } } }, 'missing pair');
    expectAttachFailure(
      { directTiming: { service: { elapsed: 'flag', deadline: 'pc' } } },
      'non-number state',
    );
    expectAttachFailure(
      { directTiming: { service: { elapsed: 'missing', deadline: 'pc' } } },
      'unknown state',
    );
    expectAttachFailure({ directTiming: { blocked: 'pureBool' } }, 'blocked requires service');
    expectAttachFailure(
      { directTiming: { service: { elapsed: 'pc', deadline: 'pc' }, blocked: 'pureNumber' } },
      'blocked return',
    );
    expectAttachFailure(
      { directTiming: { service: { elapsed: 'pc', deadline: 'pc' }, blocked: 'pureParam' } },
      'blocked signature',
    );
    expectAttachFailure(
      { directTiming: { service: { elapsed: 'pc', deadline: 'pc' }, blocked: 'fnBool' } },
      'blocked purity',
    );
    expectAttachFailure(
      { directTiming: { service: { elapsed: 'pc', deadline: 'pc' }, blocked: '' } },
      'blocked empty',
    );
    expectAttachFailure({ directTiming: [] }, 'timing kind');

    expectAttachFailure({ translationIdentity: { abi: 'x' } }, 'identity missing');
    expectAttachFailure({ translationIdentity: { abi: '', configuration: 'x' } }, 'identity empty');
    expectAttachFailure(
      { translationIdentity: { abi: 'x', configuration: 'y', extra: 1 } },
      'identity extra',
    );

    for (const promoteAfter of [0, -1, 1.5, '2', Number.MAX_SAFE_INTEGER + 1])
      expectAttachFailure({ directTier: { promoteAfter } }, `promoteAfter ${promoteAfter}`);
  });

  it('rejects a non-boolean shareDirectArtifacts', () => {
    for (const value of ['yes', 1, null, undefined]) {
      const error = attachFailure({ shareDirectArtifacts: value });
      expect(error, String(value)).toBeInstanceOf(SimulationError);
      expect(error?.message, String(value)).toBe('shareDirectArtifacts must be a boolean');
    }
  });

  it('rejects a blocked guard without service and registers no JIT', () => {
    const model = validationModel();
    let failure: unknown;
    const library = createDeviceLibrary([
      {
        id: 'blocked-only',
        model,
        create: (context) => {
          try {
            context.attachJit({
              entry: 'blocked-only',
              code: 'code',
              pc: 'pc',
              directTiming: { blocked: 'pureBool' },
              translate: noopTranslate,
            });
          } catch (cause) {
            failure = cause;
          }
          return { sync() {}, dispose() {} };
        },
      },
    ]);
    const board = createBoard(library, {
      instances: [{ id: 'blocked-only', type: 'blocked-only' }],
      nets: [],
    });
    try {
      expect(failure).toBeInstanceOf(SimulationError);
      expect(hasDiagnostic(failure, 'INVALID_BINDING')).toBe(true);
      const instance = (board as unknown as { instances: readonly Instance[] }).instances[0]!;
      expect(instance.jits).toHaveLength(0);
    } finally {
      board.dispose();
    }
  });

  it('stores frozen validated options', () => {
    const model = validationModel();
    const library = createDeviceLibrary([
      {
        id: 'valid',
        model,
        create: (context) => {
          const registration = context.attachJit({
            entry: 'valid',
            code: 'code',
            pc: 'pc',
            directTiming: { service: { elapsed: 'pc', deadline: 'pc' }, blocked: 'pureBool' },
            translationIdentity: { abi: 'abi-1', configuration: 'clock-1' },
            directTier: { promoteAfter: 3 },
            shareDirectArtifacts: true,
            translate: noopTranslate,
          });
          return { sync() {}, dispose: () => registration.dispose() };
        },
      },
    ]);
    const board = createBoard(library, {
      instances: [{ id: 'valid', type: 'valid' }],
      nets: [],
    });
    try {
      const instance = (board as unknown as { instances: readonly Instance[] }).instances[0]!;
      const options = instance.jits[0]!.options;
      expect(options.directTiming).toEqual({
        service: { elapsed: 'pc', deadline: 'pc' },
        blocked: 'pureBool',
      });
      expect(Object.isFrozen(options.directTiming)).toBe(true);
      expect(Object.isFrozen(options.directTiming!.service)).toBe(true);
      expect(options.translationIdentity).toEqual({ abi: 'abi-1', configuration: 'clock-1' });
      expect(Object.isFrozen(options.translationIdentity)).toBe(true);
      expect(options.directTier).toEqual({ promoteAfter: 3 });
      expect(Object.isFrozen(options.directTier)).toBe(true);
      expect(options.shareDirectArtifacts).toBe(true);
      expect(Object.isFrozen(options)).toBe(true);
    } finally {
      board.dispose();
    }
  });
});

describe('lazy generic bodies', () => {
  it('never compiles a generic body for a Direct-resident workload', () => {
    const before = genericBodyStats().compiled;
    const translate: JitTranslate = ({ pc }, block) => {
      block.instruction({ pc, nextPc: 0 }, (body) => {
        body.writeState(
          'prefix',
          body.add(body.readState('prefix', types.number), body.constant(types.number, 1)),
        );
        body.elapse(1);
      });
      return block.finish();
    };
    const harness = createHarness({ name: 'LazyDirect', translate });
    try {
      harness.board.runUntil(20);
      expect(harness.instance.states.get('prefix')).toBe(20);
      expect(genericBodyStats().compiled).toBe(before);
    } finally {
      harness.dispose();
    }
  });

  it('compiles a generic body for a fallback and preserves the PC/state on failure', () => {
    const translate: JitTranslate = ({ pc }, block) => {
      block.instruction({ pc, nextPc: 0 }, (body) => {
        body.writeState(
          'prefix',
          body.add(body.readState('prefix', types.number), body.constant(types.number, 1)),
        );
        body.elapse(1);
      });
      return block.finish();
    };
    const before = genericBodyStats().compiled;
    const fallback = createHarness({
      name: 'LazyFallback',
      translate,
      execution: 'precise',
    });
    try {
      fallback.board.runUntil(1);
      expect(fallback.instance.states.get('prefix')).toBe(1);
      expect(genericBodyStats().compiled).toBeGreaterThan(before);
      const compiled = genericBodyStats().compiled;
      const reused = genericBodyStats().reused;
      // The cached `execute` on the translated entry keeps the second generic execution
      // from repeating the WeakMap lookup or its per-call reused counter.
      fallback.board.runUntil(2);
      expect(fallback.instance.states.get('prefix')).toBe(2);
      expect(genericBodyStats().compiled).toBe(compiled);
      expect(genericBodyStats().reused).toBe(reused);
    } finally {
      fallback.dispose();
    }

    const failing = createHarness({
      name: 'LazyFailure',
      translate,
      execution: 'precise',
    });
    try {
      compilerState.failGenericBody = true;
      let error: SimulationError | undefined;
      try {
        failing.board.runUntil(1);
      } catch (cause) {
        error = cause as SimulationError;
      }
      expect(error).toBeInstanceOf(SimulationError);
      expect(hasDiagnostic(error, 'JIT_FAILED', 'translate')).toBe(true);
      expect(failing.instance.states.get('pc')).toBe(0);
      expect(failing.instance.states.get('prefix')).toBe(0);
    } finally {
      compilerState.failGenericBody = false;
      failing.dispose();
    }
  });
});
describe('direct artifact reuse', () => {
  const translate: JitTranslate = ({ pc }, block) => {
    block.instruction({ pc, nextPc: 0 }, (body) => {
      body.writeState(
        'prefix',
        body.add(body.readState('prefix', types.number), body.constant(types.number, 1)),
      );
      body.elapse(1);
    });
    return block.finish();
  };

  it('keeps a private artifact cache per registration by default', () => {
    const first = createHarness({ name: 'ArtifactLocal', translate });
    const second = createHarness({ name: 'ArtifactLocal', translate });
    try {
      first.board.runUntil(10);
      const firstStats = directJitStats(first.jit)!;
      second.board.runUntil(10);
      const secondStats = directJitStats(second.jit)!;

      expect(second.instance.states.get('prefix')).toBe(first.instance.states.get('prefix'));
      expect(second.board.time).toBe(first.board.time);
      expect(firstStats.directArtifactInstructionMisses).toBeGreaterThan(0);
      // The second registration starts from its own empty artifact cache, so it cannot report
      // a hit against the first board and must emit its own instruction body.
      expect(secondStats.directArtifactInstructionHits).toBe(0);
      expect(secondStats.directArtifactInstructionMisses).toBeGreaterThan(0);
      expect(secondStats.directBodyBytes).toBeGreaterThan(0);
    } finally {
      second.dispose();
      first.dispose();
    }
  });

  it('reuses instruction artifacts across structurally equal boards when opted in', () => {
    const first = createHarness({ name: 'ArtifactReuse', translate, shareDirectArtifacts: true });
    const second = createHarness({ name: 'ArtifactReuse', translate, shareDirectArtifacts: true });
    try {
      const beforeSecond = directJitStats(second.jit);
      expect(beforeSecond).toBeUndefined();
      first.board.runUntil(10);
      const firstStats = directJitStats(first.jit)!;
      second.board.runUntil(10);
      const secondStats = directJitStats(second.jit)!;

      expect(second.instance.states.get('prefix')).toBe(first.instance.states.get('prefix'));
      expect(second.board.time).toBe(first.board.time);
      expect(firstStats.directBodyBytes + firstStats.directArtifactInstructionHits).toBeGreaterThan(
        0,
      );
      // Deltas are per JIT, so prior process-wide artifact hits cannot satisfy this.
      expect(
        secondStats.directArtifactInstructionHits -
          (beforeSecond?.directArtifactInstructionHits ?? 0),
      ).toBeGreaterThan(0);
      expect(secondStats.directArtifactInstructionMisses).toBe(0);
      expect(secondStats.directBodyBytes).toBe(0);
    } finally {
      second.dispose();
      first.dispose();
    }
  });

  it('reuses the private artifact cache across translation batches in one registration', () => {
    const harness = createHarness({ name: 'ArtifactLocalBatches', translate });
    try {
      harness.board.runUntil(5);
      const firstStats = directJitStats(harness.jit)!;
      const firstSessions = firstStats.directSessions;
      const firstMisses = firstStats.directArtifactInstructionMisses;
      expect(firstSessions).toBe(1);
      expect(firstMisses).toBeGreaterThan(0);
      expect(firstStats.directArtifactInstructionHits).toBe(0);

      // Replacing primary code clears the local compiler cache but not this JIT's artifacts.
      harness.instance.loadBytes('code', new Uint8Array([1]), 0);
      harness.board.runUntil(10);
      const secondStats = directJitStats(harness.jit)!;
      expect(secondStats.directSessions).toBeGreaterThan(firstSessions);
      expect(secondStats.directArtifactInstructionHits).toBeGreaterThan(0);
      expect(secondStats.directArtifactInstructionMisses).toBe(firstMisses);
      expect(harness.instance.states.get('prefix')).toBe(10);
    } finally {
      harness.dispose();
    }
  });
});

it('promotes a repeating LCD trace and restores ordinary dispatch when the pixel stream ends', () => {
  const configure: NonNullable<HarnessOptions['configure']> = (builder) => {
    builder.memory({ name: 'buffer', length: 2 });
    builder.state({ name: 'timerOn', type: types.bool, initial: false });
    for (const name of [
      'command',
      'busy',
      'timerAccum',
      'alarm',
      'period',
      'startTransfer',
      'writeCount',
    ])
      builder.state({ name, type: types.number, initial: name === 'command' ? 7 : 0 });
  };
  const translate: JitTranslate = ({ pc }, block) => {
    block.instruction({ pc, nextPc: pc + 1 }, (body) => {
      if (pc === 64) {
        body.writeState('startTransfer', body.constant(types.number, 0));
      } else {
        body.if(
          body.equal(
            types.number,
            body.readState('command', types.number),
            body.constant(types.number, 7),
          ),
          (pixel) => {
            const stores = pixel.readState('writeCount', types.number);
            pixel.store8('buffer', pixel.constant(types.number, 0), stores);
            pixel.store8(
              'buffer',
              pixel.constant(types.number, 1),
              pixel.constant(types.number, 42),
            );
            pixel.writeState('writeCount', pixel.add(stores, pixel.constant(types.number, 1)));
          },
        );
      }
      body.writeState('cursor', body.constant(types.number, pc === 0 ? 64 : 0));
      body.elapse(200_000);
    });
    // Fill the first native shard so the return from PC 64 dispatches through its head.
    if (pc === 0)
      for (let cold = 1; cold < 32; cold++)
        block.instruction({ pc: cold, nextPc: cold + 1 }, (body) => body.elapse(200_000));
    return block.finish();
  };
  const candidate = createHarness({
    name: 'StreamWriter',
    pcName: 'cursor',
    traceHints: {
      timing: {
        cycle: 'period',
        active: 'timerOn',
        elapsed: 'timerAccum',
        deadline: 'alarm',
        blocked: 'busy',
      },
      writes: {
        entryState: 'startTransfer',
        activity: 'writeCount',
        destination: 'buffer',
        when: { state: 'command', equals: 7 },
      },
    },
    configure,
    translate,
    codeLength: 128,
  });
  const ordinary = createHarness({
    pcName: 'cursor',
    name: 'Control',
    configure,
    translate,
    codeLength: 128,
  });
  const advance = (end: number) => {
    candidate.board.runUntil(end);
    ordinary.board.runUntil(end);
    expect([...candidate.instance.states]).toEqual([...ordinary.instance.states]);
    expect(candidate.instance.memory('buffer')).toEqual(ordinary.instance.memory('buffer'));
  };
  try {
    advance(1);
    expect(candidate.jit.direct!.writeLoops).toBeUndefined();
    advance(25e9);
    advance(25.5e9);
    const stats = candidate.jit.direct!.writeLoops!.stats;
    expect(stats.recordings, 'one busy interval is not a sustained stream').toBe(0);
    for (const end of [50e9, 60e9 + 1, 70e9]) advance(end);
    expect(stats.rounds).toBeGreaterThan(0);
    expect(ordinary.jit.direct!.writeLoops).toBeUndefined();
    for (const h of [candidate, ordinary]) h.instance.host.write('command', 1);
    advance(90e9);
    expect(stats.retired).toBeGreaterThan(0);
    const after = { ...stats };
    advance(100e9);
    expect(stats).toEqual(after);
  } finally {
    candidate.dispose();
    ordinary.dispose();
  }
});

it('captures trace declarations and validates both the resource types and the recording budget at creation', () => {
  const translate = spanTranslate(false);
  const hints = {
    writes: {
      entryState: 'prefix',
      activity: 'observed',
      destination: 'sram',
      when: { state: 'blockedFlag', equals: false },
    },
  };
  const policy = { maxOperations: 17 };
  const h = createHarness({ translate, traceHints: hints, directTracePolicy: policy });
  try {
    hints.writes.entryState = 'missing';
    hints.writes.when.equals = true;
    policy.maxOperations = 1;
    expect(h.jit.traceHints?.writes?.entryState).toBe('prefix');
    expect(h.jit.traceHints?.writes?.when?.equals).toBe(false);
    expect((h.board as unknown as JitRuntimeHost).directTracePolicy.maxOperations).toBe(17);
  } finally {
    h.dispose();
  }
  expect(() => createHarness({ translate, traceHints: hints })).toThrow();
  expect(() =>
    createHarness({
      translate,
      traceHints: { timing: { elapsed: 'blockedFlag', deadline: 'observed' } },
    }),
  ).toThrow();
  for (const n of [0, -1, 1.5, Infinity])
    expect(() => createHarness({ translate, directTracePolicy: { maxOperations: n } })).toThrow();
});

it('folds stationary RAM polls up to a service or external write and resumes at the exact instruction', () => {
  const quantum = 10_000_000;
  const tick = 3_050_000_000;
  const translate: JitTranslate = (input, block) => {
    if (input.pc === 4) {
      block.instruction({ pc: 4, nextPc: 4 }, (body) => {
        body.writeState('terminal', body.constant(types.number, 1));
        body.stop();
      });
    } else
      for (const pc of [0, 2]) {
        block.instruction({ pc, nextPc: pc === 0 ? 2 : 0 }, (body) => {
          const word = body.memory('sram');
          if (pc === 0) {
            body.store32le(
              word,
              body.constant(types.number, 4),
              body.constant(types.number, 0x12345678),
            );
          } else {
            const flag = body.load8(word, body.constant(types.number, 1));
            body.if(body.notEqual(types.number, flag, body.constant(types.number, 0)), (yes) => {
              yes.writeState('pc', yes.constant(types.number, 4));
            });
          }
          const elapsed = body.add(
            body.readState('sessionTicks', types.number),
            body.constant(types.number, quantum),
          );
          body.writeState('sessionTicks', elapsed);
          body.if(body.greaterThanOrEqual(elapsed, body.constant(types.number, tick)), (yes) => {
            yes.writeState('sessionTicks', yes.constant(types.number, 0));
            yes.writeState(
              'observed',
              yes.add(yes.readState('observed', types.number), yes.constant(types.number, 1)),
            );
          });
          body.elapse(quantum);
        });
      }
    return block.finish();
  };
  const configure: NonNullable<HarnessOptions['configure']> = (builder) => {
    builder.state({ name: 'sessionTicks', type: types.number, initial: 0 });
  };
  const candidate = createHarness({
    configure,
    translate,
    codeLength: 32,
    load: new Uint8Array(32),
  });
  const precise = createHarness({
    configure,
    translate,
    codeLength: 32,
    load: new Uint8Array(32),
    execution: 'precise',
  });
  const advance = (at: number) => {
    for (const h of [candidate, precise]) h.board.runUntil(at);
    expect([...candidate.instance.states]).toEqual([...precise.instance.states]);
    expect(candidate.instance.memory('sram')).toEqual(precise.instance.memory('sram'));
  };
  try {
    for (const at of [1, 2e9, 4e9, 6e9, 2 * tick - 1, 2 * tick, 2 * tick + 1, 8e9]) advance(at);
    expect(candidate.jit.direct!.pollLoops!.stats.rounds).toBeGreaterThan(0);
    const wake = 9e9 + 1;
    const interrupts: number[][] = [];
    for (const h of [candidate, precise]) {
      // Change the idempotent stack word, then change the flag between instruction boundaries.
      h.instance.host.store('store8', 'sram', 5, 0);
      const scheduler = h.board as typeof h.board & Pick<JitRuntimeHost, 'events'>;
      scheduler.events.push(wake, () => {
        interrupts.push([
          h.board.time,
          currentPc(h.instance),
          Number(h.instance.states.get('sessionTicks')),
        ]);
        h.instance.host.store('store8', 'sram', 1, 1);
      });
    }
    advance(wake + quantum);
    advance(10e9);
    expect(interrupts).toHaveLength(2);
    expect(interrupts[0]).toEqual(interrupts[1]);
    expect(interrupts[0]![0]).toBe(wake);
    expect(candidate.instance.states.get('terminal')).toBe(1);
    expect(candidate.instance.memory('sram')[5]).toBe(0x56);
  } finally {
    candidate.dispose();
    precise.dispose();
  }
});

it('keeps a round with transient memory writes on its ordinary route', () => {
  const translate: JitTranslate = (_input, block) => {
    block.instruction({ pc: 0, nextPc: 0 }, (body) => {
      const ram = body.memory('sram'),
        zero = body.constant(types.number, 0);
      // The final bytes agree at the head, but this round observes the intermediate store.
      body.store8(ram, zero, body.constant(types.number, 1));
      body.writeState('observed', body.load8(ram, zero));
      body.store8(ram, zero, zero);
      body.elapse(10_000_000);
    });
    return block.finish();
  };
  const h = createHarness({ translate });
  try {
    for (const at of [1, 2e9, 4e9, 6e9]) h.board.runUntil(at);
    expect(h.jit.direct!.pollLoops!.stats.recordings).toBeGreaterThan(0);
    expect(h.jit.direct!.pollLoops!.stats.rounds).toBe(0);
    expect(h.instance.states.get('observed')).toBe(1);
    expect(h.instance.memory('sram')[0]).toBe(0);
  } finally {
    h.dispose();
  }
});

it('folds zero-memory-read stationary spin loops up to service boundaries', () => {
  const quantum = 10_000_000;
  const tick = 3_050_000_000;
  const translate: JitTranslate = (input, block) => {
    if (input.pc === 2) {
      block.instruction({ pc: 2, nextPc: 2 }, (body) => {
        body.writeState('terminal', body.constant(types.number, 1));
        body.stop();
      });
    } else {
      block.instruction({ pc: 0, nextPc: 0 }, (body) => {
        body.if(
          body.notEqual(
            types.number,
            body.readState('terminal', types.number),
            body.constant(types.number, 0),
          ),
          (yes) => yes.writeState('pc', yes.constant(types.number, 2)),
        );
        const elapsed = body.add(
          body.readState('sessionTicks', types.number),
          body.constant(types.number, quantum),
        );
        body.writeState('sessionTicks', elapsed);
        body.if(body.greaterThanOrEqual(elapsed, body.constant(types.number, tick)), (yes) => {
          yes.writeState('sessionTicks', yes.constant(types.number, 0));
          yes.writeState(
            'observed',
            yes.add(yes.readState('observed', types.number), yes.constant(types.number, 1)),
          );
        });
        body.elapse(quantum);
      });
    }
    return block.finish();
  };
  const configure: NonNullable<HarnessOptions['configure']> = (builder) => {
    builder.state({ name: 'sessionTicks', type: types.number, initial: 0 });
  };
  const candidate = createHarness({
    configure,
    translate,
    codeLength: 32,
    load: new Uint8Array(32),
  });
  const precise = createHarness({
    configure,
    translate,
    codeLength: 32,
    load: new Uint8Array(32),
    execution: 'precise',
  });
  const advance = (at: number) => {
    for (const h of [candidate, precise]) h.board.runUntil(at);
    expect([...candidate.instance.states]).toEqual([...precise.instance.states]);
  };
  try {
    for (const at of [1, 2e9, 4e9, 2 * tick - 1, 2 * tick, 2 * tick + 1, 8e9]) advance(at);
    expect(candidate.jit.direct!.pollLoops!.stats.rounds).toBeGreaterThan(0);
    const wake = 9e9 + 1;
    for (const h of [candidate, precise]) {
      const scheduler = h.board as typeof h.board & Pick<JitRuntimeHost, 'events'>;
      scheduler.events.push(wake, () => {
        h.instance.host.write('terminal', 1);
      });
    }
    advance(wake + quantum);
    expect(currentPc(candidate.instance)).toBe(2);
  } finally {
    candidate.dispose();
    precise.dispose();
  }
});

function emitSubWithNzcv(body: JitInstructionBuilder, left: Value<number>, right: Value<number>) {
  const c0x80000000 = body.constant(types.number, 0x80000000);
  const c0x0fffffff = body.constant(types.number, 0x0fffffff);
  const c0x01000000 = body.constant(types.number, 0x01000000);
  const diff = body.subtract(left, right);
  const result = body.shiftRightUnsigned(diff, body.constant(types.number, 0));
  const n = body.notEqual(
    types.number,
    body.bitAnd(result, c0x80000000),
    body.constant(types.number, 0),
  );
  const z = body.equal(types.number, result, body.constant(types.number, 0));
  const c = body.greaterThanOrEqual(left, right);
  const v = body.notEqual(
    types.number,
    body.bitAnd(body.bitAnd(body.bitXor(left, right), body.bitXor(left, result)), c0x80000000),
    body.constant(types.number, 0),
  );
  const flagBit = (cond: typeof n, bit: number) =>
    body.select(
      types.number,
      cond,
      (yes) => yes.constant(types.number, bit),
      (no) => no.constant(types.number, 0),
    );
  const cleared = body.bitAnd(body.readState('apsr', types.number), c0x0fffffff);
  const nzcv = body.bitOr(
    body.bitOr(flagBit(n, 0x80000000), flagBit(z, 0x40000000)),
    body.bitOr(flagBit(c, 0x20000000), flagBit(v, 0x10000000)),
  );
  body.writeState('apsr', body.bitOr(body.bitOr(cleared, nzcv), c0x01000000));
  return result;
}

it('folds countdown induction loops with full 32-bit NZCV flags across wraparound and sign boundaries', () => {
  const quantum = 10_000_000;
  const tick = 500_000_000_000;
  const runCountdown = (
    initialR0: number,
    targetR0: number,
    advanceToPs: number,
    policy?: BoardOptions['directTracePolicy'],
  ) => {
    const translate: JitTranslate = (input, block) => {
      if (input.pc === 4) {
        block.instruction({ pc: 4, nextPc: 4 }, (body) => {
          body.writeState('terminal', body.constant(types.number, 1));
          body.stop();
        });
      } else {
        block.instruction({ pc: 0, nextPc: 4 }, (body) => {
          const next = emitSubWithNzcv(
            body,
            body.readState('r0', types.number),
            body.constant(types.number, 1),
          );
          body.writeState('r0', next);
          const z = body.notEqual(
            types.number,
            body.bitAnd(
              body.readState('apsr', types.number),
              body.constant(types.number, 0x40000000),
            ),
            body.constant(types.number, 0),
          );
          body.if(body.not(z), (loop) => loop.writeState('pc', loop.constant(types.number, 0)));
          const elapsed = body.add(
            body.readState('sessionTicks', types.number),
            body.constant(types.number, quantum),
          );
          body.writeState('sessionTicks', elapsed);
          body.if(body.greaterThanOrEqual(elapsed, body.constant(types.number, tick)), (yes) => {
            yes.writeState('sessionTicks', yes.constant(types.number, 0));
            yes.writeState(
              'observed',
              yes.add(yes.readState('observed', types.number), yes.constant(types.number, 1)),
            );
          });
          body.elapse(quantum);
        });
      }
      return block.finish();
    };
    const configure: NonNullable<HarnessOptions['configure']> = (builder) => {
      builder.state({ name: 'r0', type: types.number, initial: initialR0 });
      builder.state({ name: 'apsr', type: types.number, initial: 0x01000000 });
      builder.state({ name: 'sessionTicks', type: types.number, initial: 0 });
    };
    const candidate = createHarness({ configure, translate, directTracePolicy: policy });
    const precise = createHarness({ configure, translate, execution: 'precise' });
    try {
      for (const at of [1, 2e9, 4e9, advanceToPs].filter((t) => t <= advanceToPs)) {
        for (const h of [candidate, precise]) h.board.runUntil(at);
      }
      if (advanceToPs > 4e9) {
        for (const h of [candidate, precise]) h.board.runUntil(advanceToPs);
      } else if (advanceToPs <= 1) {
        for (const h of [candidate, precise]) h.board.runUntil(advanceToPs);
      }
      expect([...candidate.instance.states]).toEqual([...precise.instance.states]);
      expect(candidate.instance.states.get('r0')).toBe(targetR0);
      return candidate.jit.direct!.pollLoops!.stats.rounds;
    } finally {
      candidate.dispose();
      precise.dispose();
    }
  };

  expect(runCountdown(500_000, 0, 5_100_000_000_000)).toBeGreaterThan(0);
  expect(runCountdown(1, 0, 100_000_000, { samplePs: 1 })).toBe(0);
  expect(runCountdown(2, 0, 100_000_000, { samplePs: 1 })).toBe(0);
  // The countdown stops at r0 === 0, so long-running cases only fold a partial window.
  // Starting at 0x8000_0300 crosses 0x80000000 -> 0x7fffffff; starting at 0 wraps
  // through 0xffffffff before crossing the same sign boundary.
  const translateSign: JitTranslate = (_input, block) => {
    block.instruction({ pc: 0, nextPc: 4 }, (body) => {
      const next = emitSubWithNzcv(
        body,
        body.readState('r0', types.number),
        body.constant(types.number, 1),
      );
      body.writeState('r0', next);
      const z = body.notEqual(
        types.number,
        body.bitAnd(body.readState('apsr', types.number), body.constant(types.number, 0x40000000)),
        body.constant(types.number, 0),
      );
      body.if(body.not(z), (loop) => loop.writeState('pc', loop.constant(types.number, 0)));
      const elapsed = body.add(
        body.readState('sessionTicks', types.number),
        body.constant(types.number, quantum),
      );
      body.writeState('sessionTicks', elapsed);
      body.if(body.greaterThanOrEqual(elapsed, body.constant(types.number, tick)), (yes) => {
        yes.writeState('sessionTicks', yes.constant(types.number, 0));
        yes.writeState(
          'observed',
          yes.add(yes.readState('observed', types.number), yes.constant(types.number, 1)),
        );
      });
      body.elapse(quantum);
    });
    return block.finish();
  };
  for (const [startR0, endPs] of [
    [0x8000_0300, 10_000_000_000],
    [0, 5_000_000_000],
  ] as const) {
    const configure: NonNullable<HarnessOptions['configure']> = (builder) => {
      builder.state({ name: 'r0', type: types.number, initial: startR0 });
      builder.state({ name: 'apsr', type: types.number, initial: 0x01000000 });
      builder.state({ name: 'sessionTicks', type: types.number, initial: 0 });
    };
    const candidate = createHarness({ configure, translate: translateSign });
    const precise = createHarness({ configure, translate: translateSign, execution: 'precise' });
    try {
      for (const at of [1, 2e9, 4e9, endPs]) {
        for (const h of [candidate, precise]) h.board.runUntil(at);
      }
      expect([...candidate.instance.states]).toEqual([...precise.instance.states]);
      expect(candidate.jit.direct!.pollLoops!.stats.rounds).toBeGreaterThan(0);
    } finally {
      candidate.dispose();
      precise.dispose();
    }
  }
});

it('folds count-up-and-compare induction loops and combined RAM poll with timeout countdown', () => {
  const quantum = 10_000_000;
  const tick = 500_000_000_000;

  // 1. Count-up loop: r0 = r0 + 1; cmp r0, r1 (u32 + NZCV); bcc
  const translateUp: JitTranslate = (input, block) => {
    if (input.pc === 4) {
      block.instruction({ pc: 4, nextPc: 4 }, (body) => {
        body.writeState('terminal', body.constant(types.number, 1));
        body.stop();
      });
    } else {
      block.instruction({ pc: 0, nextPc: 4 }, (body) => {
        const inc = body.shiftRightUnsigned(
          body.add(body.readState('r0', types.number), body.constant(types.number, 1)),
          body.constant(types.number, 0),
        );
        body.writeState('r0', inc);
        emitSubWithNzcv(body, inc, body.readState('r1', types.number));
        const c = body.notEqual(
          types.number,
          body.bitAnd(
            body.readState('apsr', types.number),
            body.constant(types.number, 0x20000000),
          ),
          body.constant(types.number, 0),
        );
        body.if(body.not(c), (loop) => loop.writeState('pc', loop.constant(types.number, 0)));
        const elapsed = body.add(
          body.readState('sessionTicks', types.number),
          body.constant(types.number, quantum),
        );
        body.writeState('sessionTicks', elapsed);
        body.if(body.greaterThanOrEqual(elapsed, body.constant(types.number, tick)), (yes) => {
          yes.writeState('sessionTicks', yes.constant(types.number, 0));
          yes.writeState(
            'observed',
            yes.add(yes.readState('observed', types.number), yes.constant(types.number, 1)),
          );
        });
        body.elapse(quantum);
      });
    }
    return block.finish();
  };
  const configureUp: NonNullable<HarnessOptions['configure']> = (builder) => {
    builder.state({ name: 'r0', type: types.number, initial: 0 });
    builder.state({ name: 'r1', type: types.number, initial: 200_000 });
    builder.state({ name: 'apsr', type: types.number, initial: 0x01000000 });
    builder.state({ name: 'sessionTicks', type: types.number, initial: 0 });
  };
  const upCand = createHarness({ configure: configureUp, translate: translateUp });
  const upPrec = createHarness({
    configure: configureUp,
    translate: translateUp,
    execution: 'precise',
  });
  try {
    for (const at of [1, 2e9, 4e9, 2_500_000_000_000]) {
      for (const h of [upCand, upPrec]) h.board.runUntil(at);
    }
    expect([...upCand.instance.states]).toEqual([...upPrec.instance.states]);
    expect(upCand.instance.states.get('r0')).toBe(200_000);
    expect(upCand.jit.direct!.pollLoops!.stats.rounds).toBeGreaterThan(0);
  } finally {
    upCand.dispose();
    upPrec.dispose();
  }

  // 2. Combined timeout countdown + RAM flag poll with early wake
  const translateCombo: JitTranslate = (input, block) => {
    if (input.pc === 4) {
      block.instruction({ pc: 4, nextPc: 4 }, (body) => {
        body.writeState('terminal', body.constant(types.number, 1));
        body.stop();
      });
    } else {
      block.instruction({ pc: 0, nextPc: 4 }, (body) => {
        const flag = body.load8(body.memory('sram'), body.constant(types.number, 0));
        const next = body.subtract(
          body.readState('r0', types.number),
          body.constant(types.number, 1),
        );
        body.writeState('r0', next);
        body.if(
          body.select(
            types.bool,
            body.equal(types.number, flag, body.constant(types.number, 0)),
            (keepGoing) => keepGoing.greaterThan(next, keepGoing.constant(types.number, 0)),
            (done) => done.constant(types.bool, false),
          ),
          (loop) => loop.writeState('pc', loop.constant(types.number, 0)),
        );
        const elapsed = body.add(
          body.readState('sessionTicks', types.number),
          body.constant(types.number, quantum),
        );
        body.writeState('sessionTicks', elapsed);
        body.if(body.greaterThanOrEqual(elapsed, body.constant(types.number, tick)), (yes) => {
          yes.writeState('sessionTicks', yes.constant(types.number, 0));
        });
        body.elapse(quantum);
      });
    }
    return block.finish();
  };
  const configureCombo: NonNullable<HarnessOptions['configure']> = (builder) => {
    builder.state({ name: 'r0', type: types.number, initial: 100_000 });
    builder.state({ name: 'sessionTicks', type: types.number, initial: 0 });
  };
  const cCand = createHarness({ configure: configureCombo, translate: translateCombo });
  const cPrec = createHarness({
    configure: configureCombo,
    translate: translateCombo,
    execution: 'precise',
  });
  try {
    const wake = 100_000_000_000 + 5_000_000;
    for (const h of [cCand, cPrec]) {
      const scheduler = h.board as typeof h.board & Pick<JitRuntimeHost, 'events'>;
      scheduler.events.push(wake, () => h.instance.host.store('store8', 'sram', 0, 1));
    }
    for (const at of [1, 2e9, 4e9, wake + 5 * quantum]) {
      for (const h of [cCand, cPrec]) h.board.runUntil(at);
    }
    expect([...cCand.instance.states]).toEqual([...cPrec.instance.states]);
    expect(cCand.instance.states.get('terminal')).toBe(1);
    expect(cCand.jit.direct!.pollLoops!.stats.rounds).toBeGreaterThan(0);
  } finally {
    cCand.dispose();
    cPrec.dispose();
  }
});

it('declines non-stationary polling loops with two changing induction states while staying exact', () => {
  const quantum = 10_000_000;
  const translate: JitTranslate = (_input, block) => {
    block.instruction({ pc: 0, nextPc: 0 }, (body) => {
      body.writeState(
        'r0',
        body.add(body.readState('r0', types.number), body.constant(types.number, 1)),
      );
      body.writeState(
        'r1',
        body.add(body.readState('r1', types.number), body.constant(types.number, 2)),
      );
      body.elapse(quantum);
    });
    return block.finish();
  };
  const configure: NonNullable<HarnessOptions['configure']> = (builder) => {
    builder.state({ name: 'r0', type: types.number, initial: 0 });
    builder.state({ name: 'r1', type: types.number, initial: 0 });
  };
  const candidate = createHarness({
    configure,
    translate,
    codeLength: 32,
    load: new Uint8Array(32),
  });
  const precise = createHarness({
    configure,
    translate,
    codeLength: 32,
    load: new Uint8Array(32),
    execution: 'precise',
  });
  try {
    for (const at of [1, 2e9, 4e9, 6e9]) {
      candidate.board.runUntil(at);
      precise.board.runUntil(at);
      expect([...candidate.instance.states]).toEqual([...precise.instance.states]);
    }
    expect(candidate.jit.direct!.pollLoops!.stats.recordings).toBeGreaterThan(0);
    expect(candidate.jit.direct!.pollLoops!.stats.rounds).toBe(0);
  } finally {
    candidate.dispose();
    precise.dispose();
  }
});

describe('direct pin sample traces', () => {
  const quantum = 1_000_000;
  const servicePc = 0x1000;
  const name = 'PinSampleTrace';

  function createPinHarness(options: HarnessOptions): Harness {
    return createHarness({
      ...options,
      name,
      configure(builder) {
        for (const pin of ['input', 'driver', 'ground', 'supply']) {
          builder.pin({
            name: pin,
            low: 0.8,
            high: 2,
            ...(pin === 'driver' && {
              initial: (body) => body.returnValue(body.resistor(body.pin('ground'), 100)),
            }),
          });
        }
        builder.fn(
          { name: 'driveInput', params: [{ name: 'high', type: types.bool }] },
          (body, { high }) => {
            body.if(
              high,
              (yes) => yes.writeIntent(yes.pin('driver'), yes.resistor(yes.pin('supply'), 100)),
              (no) => no.writeIntent(no.pin('driver'), no.resistor(no.pin('ground'), 100)),
            );
          },
        );
        options.configure?.(builder);
      },
      nets: [
        {
          id: 'signal',
          pins: [
            { instance: name, pin: 'input' },
            { instance: name, pin: 'driver' },
          ],
        },
        { id: 'ground', pins: [{ instance: name, pin: 'ground' }], voltage: 0 },
        { id: 'supply', pins: [{ instance: name, pin: 'supply' }], voltage: 3.3 },
      ],
    });
  }

  function createPollHarness(
    readTwice: boolean,
    wasmShards: boolean,
    execution?: 'precise',
  ): Harness {
    return createPinHarness({
      wasmShards,
      execution,
      configure(builder) {
        builder.state({ name: 'returnPc', type: types.number, initial: 0 });
      },
      translate(input, block) {
        if (input.pc === servicePc) {
          block.instruction({ pc: servicePc, nextPc: 0 }, (body) => {
            const level = body.field(body.readSample(body.pin('input')), 'level');
            body.if(
              body.equal(types.logic, level, body.constant(types.logic, types.logic.members.high)),
              (high) =>
                high.writeState('observed', high.add(high.readState('observed', types.number), 1)),
            );
            body.writeState('pc', body.readState('returnPc', types.number));
            body.elapse(quantum);
          });
        } else {
          block.instruction({ pc: input.pc, nextPc: servicePc }, (body) => {
            body.writeState(
              'returnPc',
              body.constant(types.number, readTwice && input.pc === 0 ? 2 : 0),
            );
            body.elapse(quantum);
          });
        }
        return block.finish();
      },
    });
  }

  function advance(candidate: Harness, precise: Harness, time: number): void {
    for (const h of [candidate, precise]) h.board.runUntil(time);
    expect(candidate.board.time).toBe(precise.board.time);
    expect([...candidate.instance.states]).toEqual([...precise.instance.states]);
    expect(candidate.instance.pin('input').sample).toEqual(precise.instance.pin('input').sample);
  }

  function pulse(h: Harness, start: number, end: number): void {
    const { events } = h.board as typeof h.board & Pick<JitRuntimeHost, 'events'>;
    events.push(start, () => h.instance.syncCall('driveInput', [true]));
    events.push(end, () => h.instance.syncCall('driveInput', [false]));
  }

  it.each([false, true])(
    'folds a synthetic GPIO service with wasmShards=%s and observes a pulse',
    (wasmShards) => {
      const candidate = createPollHarness(false, wasmShards);
      const precise = createPollHarness(false, wasmShards, 'precise');
      const period = 2 * quantum;
      const rise = 6e9;
      const fall = rise + 6 * period;
      try {
        for (const h of [candidate, precise]) pulse(h, rise, fall);
        for (const at of [1, 2e9, 4e9, rise]) advance(candidate, precise, at);
        const loops = candidate.jit.direct!.pollLoops!;
        expect(candidate.jit.cache.get(servicePc)).toMatchObject({ pc: servicePc });
        expect(candidate.jit.cache.get(servicePc)!.codeRegion).toBeUndefined();
        expect(loops.hasHead(0)).toBe(true);
        const rounds = loops.stats.rounds;
        expect(rounds).toBeGreaterThan(0);

        // There is room to fold several rounds, but the old low path must exit at once.
        advance(candidate, precise, rise + 3 * period);
        expect(loops.stats.rounds).toBe(rounds);
        expect(candidate.instance.states.get('observed')).toBe(3);
        advance(candidate, precise, fall + 4 * period);
        expect(candidate.instance.states.get('observed')).toBe(6);
      } finally {
        candidate.dispose();
        precise.dispose();
      }
    },
  );

  it('folds a polling round that calls the same synthetic GPIO service twice', () => {
    const candidate = createPollHarness(true, true);
    const precise = createPollHarness(true, true, 'precise');
    try {
      for (const at of [1, 2e9, 4e9, 6e9]) advance(candidate, precise, at);
      expect(candidate.jit.direct!.pollLoops!.stats.rounds).toBeGreaterThan(0);
    } finally {
      candidate.dispose();
      precise.dispose();
    }
  });

  it('promotes a hot induction loop with a pin match and observes a pulse', () => {
    const options: HarnessOptions = {
      wasmShards: false,
      configure(builder) {
        builder.fn({ name: 'pinWeight', params: [], returns: types.number }, (body) => {
          const level = body.field(body.readSample(body.pin('input')), 'level');
          body.match(
            level,
            [
              { pattern: types.logic.members.high, emit: (high) => high.returnValue(3) },
              { pattern: types.logic.members.low, emit: (low) => low.returnValue(1) },
            ],
            (other) => other.returnValue(0),
          );
        });
      },
      translate(input, block) {
        block.instruction({ pc: input.pc, nextPc: input.pc === 0 ? 2 : 0 }, (body) => {
          if (input.pc === 0) {
            const weight = body.callValue('pinWeight', types.number);
            body.writeState('prefix', body.add(body.readState('prefix', types.number), 1));
            body.writeState('observed', body.add(body.readState('observed', types.number), weight));
          }
          body.elapse(quantum);
        });
        return block.finish();
      },
    };
    const candidate = createPinHarness(options);
    const precise = createPinHarness({ ...options, execution: 'precise' });
    const period = 2 * quantum;
    const warmupRounds = 3_000;
    const rise = warmupRounds * period;
    const fall = rise + 6 * period;
    try {
      for (const h of [candidate, precise]) pulse(h, rise, fall);
      for (const at of [1, 2e9, 4e9, rise]) advance(candidate, precise, at);
      const stats = candidate.jit.direct!.hotLoops!.stats;
      const rounds = stats.rounds;
      expect(rounds, JSON.stringify(stats)).toBeGreaterThan(0);
      expect(stats.promoted).toBeGreaterThan(0);

      advance(candidate, precise, rise + 3 * period);
      expect(stats.rounds).toBe(rounds);
      expect(candidate.instance.states.get('observed')).toBe(warmupRounds + 3 * 3);
      advance(candidate, precise, fall + 4 * period);
      expect(candidate.instance.states.get('prefix')).toBe(warmupRounds + 6 + 4);
      expect(candidate.instance.states.get('observed')).toBe(warmupRounds + 6 * 3 + 4);
    } finally {
      candidate.dispose();
      precise.dispose();
    }
  });
});

it('executes model-declared functions reading constants and enums in Direct JIT without fallback', () => {
  const quantum = 10_000_000;
  const runFor = (execution: 'throughput' | 'precise') => {
    const modeMembers = ['idle', 'fast'] as const;
    const makeModeEnum = (b: ReturnType<typeof createDeviceBuilder>) =>
      b.enum({ name: 'Mode', members: modeMembers });
    let modeType!: ReturnType<typeof makeModeEnum>;
    const configure: NonNullable<HarnessOptions['configure']> = (builder) => {
      modeType = makeModeEnum(builder);
      builder.constant({ name: 'kBias', type: types.number, value: 11 });
      builder.state({ name: 'flag', type: types.bool, initial: false });
      builder.state({ name: 'out', type: types.number, initial: 0 });
      builder.pureFn(
        {
          name: 'pickMode',
          params: [
            { name: 'isFast', type: types.bool },
            { name: 'fallback', type: modeType },
          ],
          returns: modeType,
        },
        (body, { isFast, fallback }) => {
          body.if(isFast, (yes) => {
            yes.returnValue(yes.constant(modeType, modeType.members.fast));
          });
          body.returnValue(fallback);
        },
      );
      builder.fn(
        {
          name: 'computeBias',
          params: [{ name: 'mode', type: modeType }],
          returns: types.number,
        },
        (body, { mode }) => {
          const bias = body.readConst('kBias', types.number);
          body.if(
            body.equal(modeType, mode, body.constant(modeType, modeType.members.fast)),
            (yes) => {
              yes.returnValue(yes.add(bias, yes.constant(types.number, 100)));
            },
          );
          body.returnValue(body.add(bias, body.constant(types.number, 10)));
        },
      );
    };
    const translate: JitTranslate = (_input, block) => {
      block.instruction({ pc: 0, nextPc: 0 }, (body) => {
        const flag = body.readState('flag', types.bool);
        const chosen = body.callValue(
          'pickMode',
          modeType,
          flag,
          body.constant(modeType, modeType.members.idle),
        );
        const result = body.callValue('computeBias', types.number, chosen);
        body.writeState('out', body.add(body.readState('out', types.number), result));
        body.writeState('flag', body.not(flag));
        body.elapse(quantum);
      });
      return block.finish();
    };
    return createHarness({ configure, translate, execution });
  };

  const candidate = runFor('throughput');
  const precise = runFor('precise');
  try {
    for (const at of [quantum, 2 * quantum, 5 * quantum]) {
      candidate.board.runUntil(at);
      precise.board.runUntil(at);
      expect([...candidate.instance.states]).toEqual([...precise.instance.states]);
    }
    expect(candidate.instance.states.get('out')).toBe(21 + 111 + 21 + 111 + 21);
    const stats = directJitStats(candidate.jit);
    expect(stats?.directFallbacks).toBe(0);
    expect(stats?.directGenericInstructions).toBe(0);
  } finally {
    candidate.dispose();
    precise.dispose();
  }
});

it('accelerates polymorphic multi-block loops under IRQ phase lock without traceHints.writes', () => {
  const quantum = 1_000_000;
  const irqPeriod = 1_000_000_000;
  const translate: JitTranslate = (input, block) => {
    if (input.pc === 0) {
      block.instruction({ pc: 0, nextPc: 4 }, (body) => {
        const cur = body.readState('r0', types.number);
        body.writeState('r0', body.subtract(cur, body.constant(types.number, 1)));
        body.if(
          body.greaterThan(cur, body.constant(types.number, 15_000)),
          (yes) => {
            yes.writeState(
              'hiAcc',
              yes.add(yes.readState('hiAcc', types.number), yes.constant(types.number, 1)),
            );
          },
          (no) => {
            no.writeState(
              'loAcc',
              no.add(no.readState('loAcc', types.number), no.constant(types.number, 2)),
            );
            no.store32le(
              no.memory('sram'),
              no.constant(types.number, 0),
              no.readState('loAcc', types.number),
            );
          },
        );
        body.elapse(quantum);
      });
    } else if (input.pc === 4) {
      block.instruction({ pc: 4, nextPc: 0 }, (body) => {
        const rem = body.readState('r0', types.number);
        body.if(body.lessThanOrEqual(rem, body.constant(types.number, 500)), (exit) => {
          exit.writeState('pc', exit.constant(types.number, 8));
        });
        body.elapse(quantum);
      });
    } else if (input.pc === 8) {
      block.instruction({ pc: 8, nextPc: 8 }, (body) => {
        body.writeState('terminal', body.constant(types.number, 1));
        body.stop();
      });
    } else {
      block.instruction({ pc: 16, nextPc: 0 }, (body) => {
        body.writeState(
          'irqCount',
          body.add(body.readState('irqCount', types.number), body.constant(types.number, 1)),
        );
        body.writeState('pc', body.readState('irqReturnPc', types.number));
        body.elapse(quantum);
      });
    }
    return block.finish();
  };
  const configure: NonNullable<HarnessOptions['configure']> = (builder) => {
    builder.state({ name: 'r0', type: types.number, initial: 30_000 });
    builder.state({ name: 'hiAcc', type: types.number, initial: 0 });
    builder.state({ name: 'loAcc', type: types.number, initial: 0 });
    builder.state({ name: 'irqCount', type: types.number, initial: 0 });
    builder.state({ name: 'irqReturnPc', type: types.number, initial: 0 });
  };
  const candidate = createHarness({
    configure,
    translate,
    codeLength: 32,
    load: new Uint8Array(32),
  });
  const precise = createHarness({
    configure,
    translate,
    codeLength: 32,
    load: new Uint8Array(32),
    execution: 'precise',
  });
  try {
    const scheduleIrqs = (h: Harness) => {
      const scheduler = h.board as typeof h.board & Pick<JitRuntimeHost, 'events'>;
      const pushNext = (at: number) => {
        if (at > 80_000_000_000) return;
        scheduler.events.push(at, () => {
          const curPc = h.instance.states.get('pc') as number;
          if (curPc !== 8 && curPc !== 16) {
            h.instance.host.write('irqReturnPc', curPc);
            h.instance.host.write('pc', 16);
          }
          pushNext(at + irqPeriod);
        });
      };
      pushNext(irqPeriod);
    };
    scheduleIrqs(candidate);
    scheduleIrqs(precise);

    candidate.board.runUntil(80_000_000_000);
    precise.board.runUntil(80_000_000_000);

    expect([...candidate.instance.states]).toEqual([...precise.instance.states]);
    expect(Array.from(candidate.instance.memories.get('sram')!)).toEqual(
      Array.from(precise.instance.memories.get('sram')!),
    );
    expect(candidate.instance.states.get('terminal')).toBe(1);
    expect(candidate.instance.states.get('hiAcc')).toBe(15_000);
    expect(candidate.instance.states.get('loAcc')).toBe(29_000);
    expect(candidate.instance.states.get('irqCount') as number).toBeGreaterThan(20);
    expect(candidate.jit.direct!.writeLoops).toBeUndefined();
    const hlStats = candidate.jit.direct!.hotLoops!.stats;
    expect(hlStats.promoted).toBeGreaterThan(0);
    expect(hlStats.retired).toBe(0);
    expect(hlStats.rounds).toBeGreaterThan(10_000);
  } finally {
    candidate.dispose();
    precise.dispose();
  }
});
