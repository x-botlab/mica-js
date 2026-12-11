import { createDeviceBuilder, types } from '@mica-js/device-model';
import { describe, expect, it } from 'vitest';
import type { ElectricalNetwork } from '../electrical';
import { createBoard, createDeviceLibrary } from '../runtime';
import type { Instance } from '../runtime/instance';
import { directJitStats } from '../runtime/jit/stats';
import type { Jit } from '../runtime/state';
import type { Board, JitOptions } from '../types';

const HALF = 104_000_000;
const STEP = 16_000_000_000;
const MCU_TICK = 1_000_003;
const COMMAND = 733;
const TOUCH = COMMAND * MCU_TICK;
const { bool, logic, number } = types;
const PROCESS_PROBE = Symbol.for('mica-js.simulator/processes');
const adapter = () => ({ sync() {}, dispose() {} });

type Action = 'none' | 'gate' | 'drive' | 'jumper' | 'state' | 'sample' | 'directSample';

function oscillator() {
  const d = createDeviceBuilder({ name: 'NE555' });
  d.pin({ name: 'VCC' });
  d.pin({ name: 'GND' });
  d.pin({ name: 'OUT' });
  d.state({ name: 'high', type: bool, initial: false });
  d.state({ name: 'extraTicks', type: number, initial: 0 });
  d.start((b) => {
    b.loop((p) => {
      p.writeState('high', true);
      p.writeIntent('OUT', p.resistor('VCC', 0.05));
      p.wait(p.add(HALF, p.readState('extraTicks', number)));
      p.writeState('high', false);
      p.writeIntent('OUT', p.resistor('GND', 0.05));
      p.wait(HALF);
    });
  });
  return d.finish();
}

function jumper() {
  const d = createDeviceBuilder({ name: 'J3' });
  d.pin({ name: 'SIG' });
  d.pin({ name: 'T0', initial: (b) => b.returnValue(b.resistor('SIG', 0.05)) });
  return d.finish();
}

function controller(action: Action) {
  const d = createDeviceBuilder({ name: 'MCU' });
  d.pin({ name: 'GND' });
  d.pin({ name: 'VCC' });
  d.pin({
    name: 'P3_4',
    low: 0.8,
    high: 2,
    initial: (b) => b.returnValue(b.resistor('VCC', 10_000)),
  });
  d.state({ name: 'pc', type: number, initial: 0 });
  d.state({ name: 'instructions', type: number, initial: 0 });
  d.state({ name: 't0EdgeHandoff', type: bool, initial: false });
  d.state({ name: 't0EdgeEligible', type: bool, initial: true });
  d.state({ name: 'edges', type: number, initial: 0 });
  d.state({ name: 'lastEdge', type: number, initial: -1 });
  d.memory({ name: 'code', length: 2 });
  if (action === 'sample' || action === 'directSample') {
    d.state({ name: 'sampledLow', type: bool, initial: false });
    if (action === 'sample')
      d.start((b) => {
        b.wait(TOUCH);
        b.writeState(
          'sampledLow',
          b.equal(logic, b.field(b.readSample('P3_4'), 'level'), logic.members.low),
        );
      });
  }
  d.derived({ name: 't0PinSample', type: bool }, (b) => {
    // The compiler must remove this hoisted dependency while the gate is closed.
    const sample = b.readSample('P3_4');
    const enabled = b.and(b.readState('t0EdgeHandoff', bool), (c) =>
      c.readState('t0EdgeEligible', bool),
    );
    b.returnValue(
      b.select(
        bool,
        enabled,
        (c) => c.equal(logic, c.field(sample, 'level'), logic.members.high),
        () => true,
      ),
    );
  });
  d.reaction(
    {
      name: 'countT0',
      sourcePath: ['t0PinSample'],
      sourceType: bool,
      previous: 'previous',
      current: 'current',
      captures: [],
    },
    {},
    (b, { previous, current }) => {
      b.if(
        b.and(previous, (c) => c.not(current)),
        (c) => {
          c.writeState('edges', c.add(c.readState('edges', number), 1));
          c.writeState('lastEdge', c.now());
        },
      );
    },
  );
  return d.finish();
}

interface TestBoard extends Board {
  readPinSamples: NonNullable<Board['readPinSamples']>;
  readonly network: ElectricalNetwork;
  readonly instances: readonly Instance[];
  readonly jits: readonly Jit[];
  readonly events: { push(at: number, task: () => void): void; readonly nextTime: number };
  readonly hasParkedOscillators: boolean;
  [PROCESS_PROBE](): { oscillatorParks: number; oscillatorWakes: number };
}

function makeBoard(action: Action, parking: boolean): TestBoard {
  const library = createDeviceLibrary([
    { id: 'NE555', model: oscillator(), create: adapter },
    { id: 'J3', model: jumper(), create: adapter },
    {
      id: 'MCU',
      model: controller(action),
      create(context) {
        context.attachJit({
          entry: 'cpu',
          code: 'code',
          pc: 'pc',
          translate({ pc }, block) {
            block.instruction({ pc, nextPc: 0 }, (b) => {
              if (pc === 1) {
                if (action === 'gate') b.writeState('t0EdgeHandoff', true);
                if (action === 'drive')
                  b.writeIntent(
                    'P3_4',
                    b.combineIntents(b.resistor('VCC', 10_000), b.resistor('GND', 0.01)),
                  );
                if (action === 'directSample')
                  b.writeState(
                    'sampledLow',
                    b.equal(logic, b.field(b.readSample('P3_4'), 'level'), logic.members.low),
                  );
              } else {
                const count = b.add(b.readState('instructions', number), 1);
                b.writeState('instructions', count);
                if (action === 'gate' || action === 'drive' || action === 'directSample')
                  b.if(b.equal(number, count, COMMAND), (c) => c.redirect(1, MCU_TICK));
              }
              b.elapse(pc === 1 && action === 'drive' ? HALF * 2 : MCU_TICK);
            });
            return block.finish();
          },
        } satisfies JitOptions);
        return adapter();
      },
    },
  ]);
  const board = createBoard(
    library,
    {
      instances: ['NE555', 'J3', 'MCU'].map((id) => ({ id, type: id })),
      nets: [
        {
          id: 'VCC',
          voltage: 5,
          pins: [
            { instance: 'NE555', pin: 'VCC' },
            { instance: 'MCU', pin: 'VCC' },
          ],
        },
        {
          id: 'GND',
          voltage: 0,
          pins: [
            { instance: 'NE555', pin: 'GND' },
            { instance: 'MCU', pin: 'GND' },
          ],
        },
        {
          id: 'NET_SIG',
          pins: [
            { instance: 'NE555', pin: 'OUT' },
            { instance: 'J3', pin: 'SIG' },
          ],
        },
        {
          id: 'NET_T0',
          pins: [
            { instance: 'J3', pin: 'T0' },
            { instance: 'MCU', pin: 'P3_4' },
          ],
        },
      ],
    },
    { boardFusion: parking },
  ) as TestBoard;
  if (action === 'jumper')
    board.events.push(TOUCH + 1, () => board.instances[1]!.host.intent('T0', Object.freeze([])));
  if (action === 'state')
    board.events.push(TOUCH + 1, () => board.instances[0]!.host.write('extraTicks', 17));
  return board;
}

function snapshot(board: TestBoard) {
  return {
    time: board.time,
    next: board.events.nextTime,
    samples: board.readPinSamples(),
    states: board.instances.map((device) => [...device.states]),
  };
}

describe('unobserved pin oscillator parking', () => {
  it('skips the half cycles between 16 ms publications and preserves exact boundary values', () => {
    const board = makeBoard('none', true);
    const baseline = makeBoard('none', false);
    try {
      board.runUntil(STEP);
      baseline.runUntil(STEP);
      expect(snapshot(board)).toEqual(snapshot(baseline));
      expect(board[PROCESS_PROBE]().oscillatorParks).toBeGreaterThan(0);
      for (const end of [STEP * 2, STEP * 3]) {
        const solves = board.network.stats.solves;
        const wakes = board[PROCESS_PROBE]().oscillatorWakes;
        let beforeEnd: unknown;
        board.events.push(end - 1, () => {
          beforeEnd = {
            parked: board.hasParkedOscillators,
            solves: board.network.stats.solves - solves,
            wakes: board[PROCESS_PROBE]().oscillatorWakes - wakes,
          };
        });
        board.runUntil(end);
        baseline.runUntil(end);
        expect(beforeEnd).toEqual({ parked: true, solves: 0, wakes: 0 });
        expect(board[PROCESS_PROBE]().oscillatorWakes - wakes).toBe(1);
        expect(board.network.stats.solves - solves).toBe(0);
        expect(snapshot(board)).toEqual(snapshot(baseline));
      }
      for (const end of [HALF * 520, HALF * 601 - 1, HALF * 601, HALF * 601 + 1]) {
        board.runUntil(end);
        baseline.runUntil(end);
        expect(snapshot(board)).toEqual(snapshot(baseline));
      }
      const direct = directJitStats(board.jits[0]!)!;
      expect(direct.directCalls).toBeGreaterThan(0);
      expect(direct.directDeadlines).toBeLessThan(
        directJitStats(baseline.jits[0]!)!.directDeadlines,
      );
    } finally {
      board.dispose();
      baseline.dispose();
    }
  });

  it('restores a standalone oscillator on an exact edge after many unequal cycles', () => {
    const library = createDeviceLibrary([{ id: 'NE555', model: oscillator(), create: adapter }]);
    const board = createBoard(library, {
      instances: [{ id: 'NE555', type: 'NE555' }],
      nets: [
        { id: 'VCC', voltage: 5, pins: [{ instance: 'NE555', pin: 'VCC' }] },
        { id: 'GND', voltage: 0, pins: [{ instance: 'NE555', pin: 'GND' }] },
      ],
    }) as TestBoard;
    try {
      const source = board.instances[0]!;
      source.host.write('extraTicks', 17);
      const falling = 100_000 * (2 * HALF + 17) + HALF + 17;
      board.runUntil(falling);
      expect(board[PROCESS_PROBE]()).toMatchObject({ oscillatorParks: 1, oscillatorWakes: 1 });
      expect(source.states.get('high')).toBe(false);
      expect(source.pin('OUT').intent[0]?.to.name).toBe('GND');
      expect(board.events.nextTime).toBe(falling + HALF);
      board.runUntil(falling + HALF);
      expect(source.states.get('high')).toBe(true);
      expect(source.pin('OUT').intent[0]?.to.name).toBe('VCC');
      expect(board.events.nextTime).toBe(falling + 2 * HALF + 17);
    } finally {
      board.dispose();
    }
  });

  it.each(['gate', 'drive', 'jumper', 'state', 'sample', 'directSample'] as const)(
    'catches up when %s touches the parked oscillator during a run',
    (action) => {
      const board = makeBoard(action, true);
      const baseline = makeBoard(action, false);
      try {
        const beforeAfter: unknown[] = [];
        for (const at of [TOUCH - 1, TOUCH + 2])
          board.events.push(at, () => {
            beforeAfter.push([board.hasParkedOscillators, board[PROCESS_PROBE]().oscillatorWakes]);
          });
        for (const end of [TOUCH + 3, HALF * 8, HALF * 9 + 16, HALF * 9 + 17, HALF * 20 + 1]) {
          board.runUntil(end);
          baseline.runUntil(end);
          expect(snapshot(board)).toEqual(snapshot(baseline));
          if (end === TOUCH + 3) {
            expect(beforeAfter).toEqual([
              [true, 0],
              [false, 1],
            ]);
            if (action === 'gate') {
              expect(board.instances[2]!.states.get('edges')).toBe(1);
              expect(board.instances[2]!.states.get('lastEdge')).toBe(TOUCH);
            }
            if (action === 'sample' || action === 'directSample')
              expect(board.instances[2]!.states.get('sampledLow')).toBe(true);
          }
        }
        if (action === 'gate') expect(board.instances[2]!.states.get('edges')).toBeGreaterThan(1);
      } finally {
        board.dispose();
        baseline.dispose();
      }
    },
  );

  it('accounts an opposite-phase wake as a real solve without inflating leafPropagations', () => {
    const board = makeBoard('none', true);
    const baseline = makeBoard('none', false);
    try {
      board.runUntil(STEP);
      baseline.runUntil(STEP);
      const solvesBefore = board.network.stats.solves;
      const leavesBefore = board.network.stats.leafPropagations;
      const parksBefore = board[PROCESS_PROBE]().oscillatorParks;

      const oppositeEnd = STEP + 5 * HALF;
      board.runUntil(oppositeEnd);
      baseline.runUntil(oppositeEnd);

      const solvesDelta = board.network.stats.solves - solvesBefore;
      const leavesDelta = board.network.stats.leafPropagations - leavesBefore;
      expect(board[PROCESS_PROBE]().oscillatorParks).toBeGreaterThan(parksBefore);
      expect(solvesDelta).toBeGreaterThanOrEqual(1);
      expect(leavesDelta).toBeLessThanOrEqual(solvesDelta);
      expect(snapshot(board)).toEqual(snapshot(baseline));
    } finally {
      board.dispose();
      baseline.dispose();
    }
  });

  it('rejects oscillator parking when the process uses non-whitelisted IR operations', () => {
    const d = createDeviceBuilder({ name: 'ChannelOsc' });
    d.pin({ name: 'VCC' });
    d.pin({ name: 'GND' });
    d.pin({ name: 'OUT' });
    d.channel({ name: 'tickOut', direction: 'output', type: number, capacity: 32 });
    d.start((b) => {
      b.loop((p) => {
        p.send('tickOut', p.now());
        p.writeIntent('OUT', p.resistor('VCC', 0.05));
        p.wait(HALF);
        p.writeIntent('OUT', p.resistor('GND', 0.05));
        p.wait(HALF);
      });
    });
    const library = createDeviceLibrary([{ id: 'ChannelOsc', model: d.finish(), create: adapter }]);
    const board = createBoard(library, {
      instances: [{ id: 'osc', type: 'ChannelOsc' }],
      nets: [
        { id: 'VCC', voltage: 5, pins: [{ instance: 'osc', pin: 'VCC' }] },
        { id: 'GND', voltage: 0, pins: [{ instance: 'osc', pin: 'GND' }] },
      ],
    }) as TestBoard;
    try {
      board.runUntil(10 * HALF);
      expect(board[PROCESS_PROBE]()).toMatchObject({ oscillatorParks: 0, oscillatorWakes: 0 });
      expect(board.hasParkedOscillators).toBe(false);
    } finally {
      board.dispose();
    }
  });

  it('rejects parking when now() is compared against an absolute constant timestamp (#444)', () => {
    const d = createDeviceBuilder({ name: 'NonAffineNowOsc' });
    d.pin({ name: 'VCC' });
    d.pin({ name: 'GND' });
    d.pin({ name: 'OUT' });
    d.state({ name: 'high', type: bool, initial: false });
    d.start((b) => {
      b.loop((p) => {
        p.if(
          p.lessThan(p.now(), 6 * HALF),
          (yes) => {
            yes.writeState('high', true);
            yes.writeIntent('OUT', yes.resistor('VCC', 0.05));
          },
          (no) => {
            no.writeState('high', false);
            no.writeIntent('OUT', no.resistor('GND', 0.05));
          },
        );
        p.wait(HALF);
      });
    });
    const library = createDeviceLibrary([
      { id: 'NonAffineNowOsc', model: d.finish(), create: adapter },
    ]);
    const build = (boardFusion: boolean) =>
      createBoard(
        library,
        {
          instances: [{ id: 'osc', type: 'NonAffineNowOsc' }],
          nets: [
            { id: 'VCC', voltage: 5, pins: [{ instance: 'osc', pin: 'VCC' }] },
            { id: 'GND', voltage: 0, pins: [{ instance: 'osc', pin: 'GND' }] },
          ],
        },
        { boardFusion },
      ) as TestBoard;
    const board = build(true);
    const baseline = build(false);
    try {
      board.runUntil(10 * HALF);
      baseline.runUntil(10 * HALF);
      expect(board[PROCESS_PROBE]()).toMatchObject({ oscillatorParks: 0, oscillatorWakes: 0 });
      expect(snapshot(board)).toEqual(snapshot(baseline));
    } finally {
      board.dispose();
      baseline.dispose();
    }
  });

  it('parks CT107D NE555-shaped on-running oscillator using now(), assert(), and deadline state (#444)', () => {
    function buildOnOscModel() {
      const d = createDeviceBuilder({ name: 'Ne555OnOsc' });
      d.pin({ name: 'VCC' });
      d.pin({ name: 'GND' });
      d.pin({ name: 'RESET', low: 0.8, high: 2.0 });
      d.pin({ name: 'OUT' });
      d.state({ name: 'high', type: bool, initial: false });
      d.state({ name: 'deadline', type: number, initial: 0 });
      d.state({ name: 'armed', type: bool, initial: false });
      d.start((b) => {
        b.writeState('armed', true);
      });
      d.derived({ name: 'running', type: bool }, (b) => {
        b.returnValue(
          b.and(b.readState('armed', bool), (c) =>
            c.equal(logic, c.field(c.readSample('RESET'), 'level'), logic.members.high),
          ),
        );
      });
      d.on({ name: 'oscillate', sourcePath: ['running'] }, (b) => {
        b.if(b.readDerived('running', bool), (active) => {
          active.writeState('deadline', active.now());
          active.while(
            (cond) => cond.readDerived('running', bool),
            (loop) => {
              loop.writeState('high', true);
              loop.writeIntent('OUT', loop.resistor('VCC', 0.05));
              loop.writeState(
                'deadline',
                loop.add(loop.readState('deadline', number), loop.constant(number, HALF)),
              );
              const rem1 = loop.subtract(loop.readState('deadline', number), loop.now());
              loop.assert(loop.greaterThanOrEqual(rem1, 0));
              loop.wait(rem1);

              loop.if(loop.readDerived('running', bool), (stillOn) => {
                stillOn.writeState('high', false);
                stillOn.writeIntent('OUT', stillOn.resistor('GND', 0.05));
                stillOn.writeState(
                  'deadline',
                  stillOn.add(
                    stillOn.readState('deadline', number),
                    stillOn.constant(number, HALF),
                  ),
                );
                const rem2 = stillOn.subtract(stillOn.readState('deadline', number), stillOn.now());
                stillOn.assert(stillOn.greaterThanOrEqual(rem2, 0));
                stillOn.wait(rem2);
              });
            },
          );
        });
      });
      return d.finish();
    }

    const runScenario = (mode: 'none' | 'gate' | 'reset' | 'sample', boardFusion: boolean) => {
      const osc = buildOnOscModel();
      const mcuModel = (() => {
        const d = createDeviceBuilder({ name: 'CtrlOnOsc' });
        d.pin({ name: 'GND' });
        d.pin({ name: 'VCC' });
        d.pin({
          name: 'P3_4',
          low: 0.8,
          high: 2,
          initial: (b) => b.returnValue(b.resistor('VCC', 10_000)),
        });
        d.pin({
          name: 'RST',
          initial: (b) => b.returnValue(b.resistor('VCC', 25)),
        });
        d.state({ name: 'pc', type: number, initial: 0 });
        d.state({ name: 'instructions', type: number, initial: 0 });
        d.state({ name: 't0EdgeHandoff', type: bool, initial: false });
        d.state({ name: 'edges', type: number, initial: 0 });
        d.state({ name: 'lastEdge', type: number, initial: -1 });
        d.state({ name: 'sampledLow', type: bool, initial: false });
        d.memory({ name: 'code', length: 2 });
        d.derived({ name: 't0PinSample', type: bool }, (b) => {
          const sample = b.readSample('P3_4');
          b.returnValue(
            b.select(
              bool,
              b.readState('t0EdgeHandoff', bool),
              (c) => c.equal(logic, c.field(sample, 'level'), logic.members.high),
              () => true,
            ),
          );
        });
        d.reaction(
          {
            name: 'countT0',
            sourcePath: ['t0PinSample'],
            sourceType: bool,
            previous: 'previous',
            current: 'current',
            captures: [],
          },
          {},
          (b, { previous, current }) => {
            b.if(
              b.and(previous, (c) => c.not(current)),
              (c) => {
                c.writeState('edges', c.add(c.readState('edges', number), 1));
                c.writeState('lastEdge', c.now());
              },
            );
          },
        );
        return d.finish();
      })();

      const library = createDeviceLibrary([
        { id: 'NE555', model: osc, create: adapter },
        { id: 'J3', model: jumper(), create: adapter },
        {
          id: 'MCU',
          model: mcuModel,
          create(context) {
            context.attachJit({
              entry: 'cpu',
              code: 'code',
              pc: 'pc',
              translate({ pc }, block) {
                block.instruction({ pc, nextPc: 0 }, (b) => {
                  if (pc === 1) {
                    if (mode === 'gate') b.writeState('t0EdgeHandoff', true);
                    if (mode === 'reset')
                      b.writeIntent('RST', b.combineIntents(b.resistor('GND', 25)));
                    if (mode === 'sample') {
                      b.writeState(
                        'sampledLow',
                        b.equal(logic, b.field(b.readSample('P3_4'), 'level'), logic.members.low),
                      );
                    }
                  } else {
                    const count = b.add(b.readState('instructions', number), 1);
                    b.writeState('instructions', count);
                    if (mode !== 'none') {
                      b.if(b.equal(number, count, COMMAND), (c) => c.redirect(1, MCU_TICK));
                    }
                  }
                  b.elapse(MCU_TICK);
                });
                return block.finish();
              },
            } satisfies JitOptions);
            return adapter();
          },
        },
      ]);

      return createBoard(
        library,
        {
          instances: ['NE555', 'J3', 'MCU'].map((id) => ({ id, type: id })),
          nets: [
            {
              id: 'VCC',
              voltage: 5,
              pins: [
                { instance: 'NE555', pin: 'VCC' },
                { instance: 'MCU', pin: 'VCC' },
              ],
            },
            {
              id: 'GND',
              voltage: 0,
              pins: [
                { instance: 'NE555', pin: 'GND' },
                { instance: 'MCU', pin: 'GND' },
              ],
            },
            {
              id: 'NET_RST',
              pins: [
                { instance: 'NE555', pin: 'RESET' },
                { instance: 'MCU', pin: 'RST' },
              ],
            },
            {
              id: 'NET_SIG',
              pins: [
                { instance: 'NE555', pin: 'OUT' },
                { instance: 'J3', pin: 'SIG' },
              ],
            },
            {
              id: 'NET_T0',
              pins: [
                { instance: 'J3', pin: 'T0' },
                { instance: 'MCU', pin: 'P3_4' },
              ],
            },
          ],
        },
        { boardFusion },
      ) as TestBoard;
    };

    for (const mode of ['none', 'gate', 'reset', 'sample'] as const) {
      const parked = runScenario(mode, true);
      const baseline = runScenario(mode, false);
      try {
        for (const end of [TOUCH + 3, 10 * HALF, STEP, STEP * 2 + HALF]) {
          parked.runUntil(end);
          baseline.runUntil(end);
          expect(snapshot(parked)).toEqual(snapshot(baseline));
        }
        expect(parked[PROCESS_PROBE]().oscillatorParks).toBeGreaterThan(0);
        if (mode === 'none') {
          expect(parked.instances[0]!.states.get('deadline') as number).toBeGreaterThan(STEP);
        }
        if (mode === 'gate') {
          expect(parked.instances[2]!.states.get('edges')).toBeGreaterThan(1);
        }
        if (mode === 'reset') {
          const deadline = parked.instances[0]!.states.get('deadline') as number;
          expect(deadline).toBeGreaterThan(0);
          expect(deadline).toBeLessThan(STEP);
        }
      } finally {
        parked.dispose();
        baseline.dispose();
      }
    }
  });
});
