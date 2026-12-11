import { createDeviceBuilder, types } from '@mica-js/device-model';
import { describe, expect, it } from 'vitest';
import { createBoard, createDeviceLibrary } from '../runtime';
import { FUSION_PROBE, type BoardFusionReport } from '../runtime/board-fusion';
import type { Instance } from '../runtime/instance';
import { SimulationError, type Board, type BoardOptions, type JitTranslate } from '../types';

function fusionReport(board: Board): BoardFusionReport {
  return (board as unknown as Record<symbol, () => BoardFusionReport>)[FUSION_PROBE]!();
}

function networkSolves(board: Board): number {
  return (board as unknown as { network: { stats: { solves: number } } }).network.stats.solves;
}

function createLedBoard(
  options: BoardOptions,
  subscribe: boolean,
  constantWrite?: 'model' | 'jit',
): Board {
  const driver = createDeviceBuilder({ name: 'LedDriver' });
  driver.memory({ name: 'code', length: 8 });
  driver.state({ name: 'pc', type: types.number, initial: 0 });
  driver.pin({ name: 'vcc' });
  driver.pin({ name: 'gnd' });
  driver.pin({ name: 'q', low: 0.8, high: 2.0 });
  const drive: JitTranslate = ({ pc }, block) => {
    block.instruction({ pc, nextPc: (pc + 1) % 3 }, (b) => {
      b.writeIntent(
        'q',
        pc === 2
          ? b.combineIntents()
          : b.combineIntents(
              b.resistor(b.pin(pc === 0 ? 'vcc' : 'gnd'), b.constant(types.number, 25)),
            ),
      );
      b.elapse(10);
    });
    return block.finish();
  };

  const led = createDeviceBuilder({ name: 'Led' });
  led.pin({ name: 'anode', low: 0.8, high: 2.0 });
  led.pin({
    name: 'pullUp',
    initial: (b) => {
      b.returnValue(b.combineIntents(b.resistor(b.pin('anode'), b.constant(types.number, 500))));
    },
  });
  if (subscribe) {
    led.state({ name: 'rises', type: types.number, initial: 0 });
    led.reaction(
      {
        name: 'onAnodeRise',
        sourcePath: ['anode', 'sample', 'level'],
        sourceType: types.logic,
        previous: 'prev',
        current: 'next',
        captures: [],
      },
      {},
      (b, { previous, current }) => {
        b.if(
          b.and(b.equal(types.logic, previous, types.logic.members.low), (r) =>
            r.equal(types.logic, current, types.logic.members.high),
          ),
          (t) =>
            t.writeState(
              'rises',
              t.add(t.readState('rises', types.number), t.constant(types.number, 1)),
            ),
        );
      },
    );
  } else {
    led.derived({ name: 'anodeLevel', type: types.logic }, (b) => {
      b.returnValue(b.field(b.readSample('anode'), 'level'));
    });
  }
  if (constantWrite === 'model') {
    led.start((b) => {
      b.wait(15);
      b.writeIntent('pullUp', b.combineIntents());
    });
  } else if (constantWrite === 'jit') {
    led.memory({ name: 'code', length: 8 });
    led.state({ name: 'pc', type: types.number, initial: 0 });
  }
  const disconnect: JitTranslate = ({ pc }, block) => {
    block.instruction({ pc, nextPc: 1 }, (b) => {
      if (pc === 1) {
        b.elapse(2);
        b.writeIntent('pullUp', b.combineIntents());
      }
      b.elapse(pc === 0 ? 15 : 10);
    });
    return block.finish();
  };

  const library = createDeviceLibrary([
    {
      id: 'driver',
      model: driver.finish(),
      create: (ctx) => {
        const reg = ctx.attachJit({ entry: 'cpu', code: 'code', pc: 'pc', translate: drive });
        return { sync() {}, dispose: () => reg.dispose() };
      },
    },
    {
      id: 'led',
      model: led.finish(),
      create: (ctx) => {
        const reg =
          constantWrite === 'jit'
            ? ctx.attachJit({ entry: 'cpu', code: 'code', pc: 'pc', translate: disconnect })
            : undefined;
        return { sync() {}, dispose: () => reg?.dispose() };
      },
    },
  ]);
  return createBoard(
    library,
    {
      instances: [
        { id: 'u6', type: 'driver' },
        { id: 'led', type: 'led' },
      ],
      nets: [
        {
          id: 'vcc',
          voltage: 3.3,
          pins: [
            { instance: 'u6', pin: 'vcc' },
            { instance: 'led', pin: 'pullUp' },
          ],
        },
        { id: 'gnd', voltage: 0, pins: [{ instance: 'u6', pin: 'gnd' }] },
        {
          id: 'l1',
          pins: [
            { instance: 'u6', pin: 'q' },
            { instance: 'led', pin: 'anode' },
          ],
        },
      ],
    },
    options,
  );
}

function ledInstance(board: Board): Instance {
  return (board as unknown as { instances: readonly Instance[] }).instances[1]!;
}

function ledNetClassification(board: Board) {
  return fusionReport(board).nets.find((net) => net.id === 'l1')?.classification;
}

describe('RFC 0031 Phase 1 board fusion', () => {
  it('validates BoardOptions.boardFusion and enables fusion by default in throughput mode', () => {
    const builder = createDeviceBuilder({ name: 'OptionDut' });
    builder.pin({ name: 'p' });
    const library = createDeviceLibrary([
      { id: 'dut', model: builder.finish(), create: () => ({ sync() {}, dispose() {} }) },
    ]);

    expect(() =>
      createBoard(
        library,
        { instances: [{ id: 'u1', type: 'dut' }], nets: [] },
        { boardFusion: 'yes' as unknown as boolean },
      ),
    ).toThrowError(SimulationError);

    const defaultBoard = createBoard(library, { instances: [{ id: 'u1', type: 'dut' }], nets: [] });
    expect(fusionReport(defaultBoard).enabled).toBe(true);
    defaultBoard.dispose();

    const optedOut = createBoard(
      library,
      { instances: [{ id: 'u1', type: 'dut' }], nets: [] },
      { execution: 'throughput', boardFusion: false },
    );
    expect(fusionReport(optedOut).enabled).toBe(false);
    optedOut.dispose();

    const precise = createBoard(
      library,
      { instances: [{ id: 'u1', type: 'dut' }], nets: [] },
      { execution: 'precise', boardFusion: true },
    );
    expect(fusionReport(precise).enabled).toBe(false);
    precise.dispose();
  });

  it('classifies nets into dead, constant, single-node-switched, and residual', () => {
    const drv = createDeviceBuilder({ name: 'Driver' });
    drv.pin({ name: 'vdd' });
    drv.pin({ name: 'vss' });
    drv.pin({ name: 'unused' });
    drv.pin({ name: 'pushPull', low: 0.8, high: 2.0 });
    drv.pin({ name: 'triState', low: 0.8, high: 2.0 });
    drv.pin({ name: 'openDrain', low: 0.8, high: 2.0 });
    drv.pin({ name: 'divA' });
    drv.pin({ name: 'divMid' });
    drv.state({ name: 'phase', type: types.number, initial: 0 });
    drv.start((b) => {
      b.writeIntent(
        'unused',
        b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 25))),
      );
      b.writeIntent(
        'pushPull',
        b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 25))),
      );
      b.writeIntent(
        'triState',
        b.combineIntents(b.resistor(b.pin('vss'), b.constant(types.number, 25))),
      );
      b.writeIntent(
        'openDrain',
        b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 10_000))),
      );
      b.writeIntent(
        'divA',
        b.combineIntents(
          b.resistor(b.pin('vdd'), b.constant(types.number, 100)),
          b.resistor(b.pin('divMid'), b.constant(types.number, 1000)),
        ),
      );
      b.wait(10);
      b.writeIntent('triState', b.combineIntents());
    });

    const rcv = createDeviceBuilder({ name: 'Receiver' });
    rcv.pin({ name: 'inPP', low: 0.8, high: 2.0 });
    rcv.pin({ name: 'tri', low: 0.8, high: 2.0 });
    rcv.pin({ name: 'od', low: 0.8, high: 2.0 });
    rcv.pin({ name: 'mid', low: 0.8, high: 2.0 });
    rcv.pin({ name: 'vss' });
    rcv.pin({ name: 'vdd' });
    rcv.state({ name: 'seen', type: types.number, initial: 0 });
    const reactOpts = (name: string, pin: string) => ({
      name,
      sourcePath: [pin, 'sample', 'level'] as const,
      sourceType: types.logic,
      previous: 'prev',
      current: 'next',
      captures: [] as const,
    });
    rcv.reaction(reactOpts('onPP', 'inPP'), {}, (b) => {
      b.writeState('seen', b.add(b.readState('seen', types.number), b.constant(types.number, 1)));
    });
    rcv.reaction(reactOpts('onTri', 'tri'), {}, (b) => {
      b.writeIntent(
        'tri',
        b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 25))),
      );
    });
    rcv.reaction(reactOpts('onOd', 'od'), {}, (b) => {
      b.writeIntent('od', b.combineIntents(b.resistor(b.pin('vss'), b.constant(types.number, 25))));
    });
    rcv.reaction(reactOpts('onMid', 'mid'), {}, (b) => {
      b.writeIntent(
        'mid',
        b.combineIntents(b.resistor(b.pin('vss'), b.constant(types.number, 1000))),
      );
    });

    const library = createDeviceLibrary([
      { id: 'drv', model: drv.finish(), create: () => ({ sync() {}, dispose() {} }) },
      { id: 'rcv', model: rcv.finish(), create: () => ({ sync() {}, dispose() {} }) },
    ]);

    const board = createBoard(library, {
      instances: [
        { id: 'd', type: 'drv' },
        { id: 'r', type: 'rcv' },
      ],
      nets: [
        {
          id: 'vdd',
          voltage: 3.3,
          pins: [
            { instance: 'd', pin: 'vdd' },
            { instance: 'r', pin: 'vdd' },
          ],
        },
        {
          id: 'vss',
          voltage: 0,
          pins: [
            { instance: 'd', pin: 'vss' },
            { instance: 'r', pin: 'vss' },
          ],
        },
        {
          id: 'net_pp',
          pins: [
            { instance: 'd', pin: 'pushPull' },
            { instance: 'r', pin: 'inPP' },
          ],
        },
        {
          id: 'net_tri',
          pins: [
            { instance: 'd', pin: 'triState' },
            { instance: 'r', pin: 'tri' },
          ],
        },
        {
          id: 'net_od',
          pins: [
            { instance: 'd', pin: 'openDrain' },
            { instance: 'r', pin: 'od' },
          ],
        },
        {
          id: 'net_divA',
          pins: [{ instance: 'd', pin: 'divA' }],
        },
        {
          id: 'net_divMid',
          pins: [
            { instance: 'd', pin: 'divMid' },
            { instance: 'r', pin: 'mid' },
          ],
        },
      ],
    });

    const report = fusionReport(board);
    const byId = new Map(report.nets.map((n) => [n.id, n.classification]));
    expect(byId.get('vdd')).toBe('constant');
    expect(byId.get('vss')).toBe('constant');
    expect(byId.get('net_pp')).toBe('single-node-switched');
    expect(byId.get('net_tri')).toBe('single-node-switched');
    expect(byId.get('net_od')).toBe('single-node-switched');
    expect(byId.get('net_divA')).toBe('residual');
    expect(byId.get('net_divMid')).toBe('residual');
    expect(byId.get('__unconnected:d\0unused')).toBe('dead');
    expect(report.counts).toEqual({
      dead: 1,
      constant: 2,
      singleNodeSwitched: 3,
      residual: 2,
    });
    board.dispose();
  });

  it.each([
    { wasmShards: false, subscribe: false },
    { wasmShards: false, subscribe: true },
    { wasmShards: true, subscribe: false },
    { wasmShards: true, subscribe: true },
  ])(
    'fuses the LED pull-up (wasmShards=$wasmShards, subscriber=$subscribe)',
    ({ wasmShards, subscribe }) => {
      const baseline = createLedBoard({ boardFusion: false, wasmShards }, subscribe);
      const fused = createLedBoard({ boardFusion: true, wasmShards }, subscribe);
      try {
        expect(ledNetClassification(fused)).toBe('single-node-switched');
        baseline.runUntil(0);
        fused.runUntil(0);
        const initialSolves = networkSolves(fused);
        for (const [time, level, voltage] of [
          [0, 'high', 3.3],
          [1, 'high', 3.3],
          [11, 'low', 3.3 / 21],
          [21, 'high', 3.3],
          [31, 'high', 3.3],
          [41, 'low', 3.3 / 21],
          [51, 'high', 3.3],
        ] as const) {
          baseline.runUntil(time);
          fused.runUntil(time);
          const samples = fused.readPinSamples!();
          expect(samples).toEqual(baseline.readPinSamples!());
          const anode = samples.find(
            (sample) => sample.instanceId === 'led' && sample.pin === 'anode',
          );
          expect(anode?.level).toBe(level);
          expect(anode?.voltage).toBeCloseTo(voltage, 12);
        }
        if (subscribe) {
          expect(ledInstance(fused).states.get('rises')).toBe(2);
          expect(ledInstance(baseline).states.get('rises')).toBe(2);
        }
        expect(fusionReport(fused).demotions).toBe(0);
        expect(networkSolves(fused) - initialSolves).toBe(0);
      } finally {
        baseline.dispose();
        fused.dispose();
      }
    },
  );

  it.each(['runtime', 'jit'] as const)(
    'demotes the LED net when a %s write disconnects the pull-up',
    (mode) => {
      const constantWrite = mode === 'jit' ? 'jit' : undefined;
      const baseline = createLedBoard({ boardFusion: false }, true, constantWrite);
      const fused = createLedBoard({ boardFusion: true }, true, constantWrite);
      try {
        baseline.runUntil(11);
        fused.runUntil(11);
        expect(ledNetClassification(fused)).toBe('single-node-switched');

        if (mode === 'runtime') {
          ledInstance(baseline).writeIntent('pullUp', []);
          ledInstance(fused).writeIntent('pullUp', []);
          expect(ledNetClassification(fused)).toBe('residual');
          // Publish the intents as a scheduler checkpoint would after an in-frame write.
          (baseline as Board & { boundary(): void }).boundary();
          (fused as Board & { boundary(): void }).boundary();
        } else {
          baseline.runUntil(16);
          fused.runUntil(16);
          // JIT admission demotes the net before the translated write at time 17.
          expect(ledNetClassification(fused)).toBe('residual');
          expect(fused.readPinSamples!()).toEqual(baseline.readPinSamples!());
        }
        for (const [time, voltage] of [
          [18, 0],
          [21, null],
        ] as const) {
          baseline.runUntil(time);
          fused.runUntil(time);
          const samples = fused.readPinSamples!();
          expect(samples).toEqual(baseline.readPinSamples!());
          expect(
            samples.find((sample) => sample.instanceId === 'led' && sample.pin === 'anode')
              ?.voltage,
          ).toBe(voltage);
        }
        expect(ledNetClassification(fused)).toBe('residual');
        expect(fusionReport(fused).demotions).toBe(1);
      } finally {
        baseline.dispose();
        fused.dispose();
      }
    },
  );

  it('keeps the LED net residual when a model process can disconnect the pull-up', () => {
    const board = createLedBoard({ boardFusion: true }, false, 'model');
    try {
      expect(ledNetClassification(board)).toBe('residual');
    } finally {
      board.dispose();
    }
  });

  it('elides dead-net electrical solves while preserving assembly conflict & dynamic resistance errors', () => {
    const dut = createDeviceBuilder({ name: 'DeadGpioJit' });
    dut.memory({ name: 'code', length: 32 });
    dut.state({ name: 'pc', type: types.number, initial: 0 });
    dut.state({ name: 'rVal', type: types.number, initial: 25 });
    dut.pin({ name: 'vdd' });
    dut.pin({ name: 'vss' });
    dut.pin({ name: 'deadOut', low: 0.8, high: 2.0 });

    const translate: JitTranslate = ({ pc }, block) => {
      block.instruction({ pc, nextPc: pc === 0 ? 1 : 0 }, (b) => {
        const target = b.pin(pc === 0 ? 'vdd' : 'vss');
        const res = b.resistor(target, b.readState('rVal', types.number));
        b.writeIntent('deadOut', b.combineIntents(res));
        b.elapse(1);
      });
      return block.finish();
    };

    const library = createDeviceLibrary([
      {
        id: 'dut',
        model: dut.finish(),
        create: (ctx) => {
          const reg = ctx.attachJit({ entry: 'cpu', code: 'code', pc: 'pc', translate });
          return { sync() {}, dispose: () => reg.dispose() };
        },
      },
    ]);

    // Static threshold errors on an unread dead pin still fail at assembly.
    const badThresh = createDeviceBuilder({ name: 'BadDeadPin' });
    badThresh.pin({ name: 'bad', low: 2.5, high: 1.0 });
    const badLib = createDeviceLibrary([
      { id: 'bad', model: badThresh.finish(), create: () => ({ sync() {}, dispose() {} }) },
    ]);
    expect(() =>
      createBoard(badLib, { instances: [{ id: 'x', type: 'bad' }], nets: [] }),
    ).toThrowError(SimulationError);

    // Run valid dead pin toggles and compare solves with boardFusion: false vs true.
    const desc = {
      instances: [{ id: 'u1', type: 'dut' }],
      nets: [
        { id: 'vdd', voltage: 3.3, pins: [{ instance: 'u1', pin: 'vdd' }] },
        { id: 'vss', voltage: 0, pins: [{ instance: 'u1', pin: 'vss' }] },
      ],
    };

    const unfused = createBoard(library, desc, { execution: 'throughput', boardFusion: false });
    unfused.runUntil(0);
    const s0 = networkSolves(unfused);
    unfused.runUntil(20);
    expect(networkSolves(unfused) - s0).toBe(20);
    unfused.dispose();

    const fused = createBoard(library, desc, { execution: 'throughput', boardFusion: true });
    fused.runUntil(0);
    const f0 = networkSolves(fused);
    fused.runUntil(20);
    expect(networkSolves(fused) - f0).toBe(0);
    expect(fusionReport(fused).promotions).toBe(0);

    // Dynamic invalid resistance on dead pin still throws INVALID_ELECTRICAL_PARAMETER.
    const [inst] = (fused as unknown as { instances: readonly Instance[] }).instances;
    inst!.host.write('rVal', 0);
    expect(() => fused.runUntil(25)).toThrowError(/Resistance outside/);
    fused.dispose();
  });

  it('promotes dead pins lazily on real runtime read while keeping unreached branches dead, matching precise mode', () => {
    const mcu = createDeviceBuilder({ name: 'SelfReadMcu' });
    mcu.memory({ name: 'code', length: 32 });
    mcu.state({ name: 'pc', type: types.number, initial: 0 });
    mcu.state({ name: 'phase', type: types.number, initial: 0 });
    mcu.state({ name: 'sampledHigh', type: types.bool, initial: false });
    mcu.state({ name: 'sampledLow', type: types.bool, initial: false });
    mcu.state({ name: 'sampledVolt', type: types.number, initial: -1 });
    mcu.pin({ name: 'vdd' });
    mcu.pin({ name: 'vss' });
    mcu.pin({ name: 'pa5', low: 0.8, high: 2.0 });
    mcu.pin({ name: 'pb0', low: 0.8, high: 2.0 });

    const translate: JitTranslate = ({ pc }, block) => {
      if (pc === 0) {
        // pc=0: drives dead pin `pa5` high; contains unreached branch mentioning `pb0`.
        block.instruction({ pc: 0, nextPc: 1 }, (b) => {
          b.if(
            b.equal(types.number, b.readState('phase', types.number), b.constant(types.number, 99)),
            (t) => {
              t.writeState(
                'sampledHigh',
                t.equal(
                  types.logic,
                  t.field(t.readSample('pb0'), 'level'),
                  t.constant(types.logic, types.logic.members.high),
                ),
              );
            },
          );
          b.writeIntent(
            'pa5',
            b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 25))),
          );
          b.writeState('phase', b.constant(types.number, 1));
          b.elapse(2);
        });
      } else if (pc === 1) {
        // pc=1: reads `pa5` sample (triggers lazy promotion!) then immediately writes `pa5` low in the same instruction.
        block.instruction({ pc: 1, nextPc: 2 }, (b) => {
          const s = b.readSample('pa5');
          b.writeState(
            'sampledHigh',
            b.equal(
              types.logic,
              b.field(s, 'level'),
              b.constant(types.logic, types.logic.members.high),
            ),
          );
          const v = b.field(s, 'voltage');
          b.if(
            b.isNone(v),
            () => {},
            (t) => {
              t.writeState('sampledVolt', t.nonNull(v));
            },
          );
          b.writeIntent(
            'pa5',
            b.combineIntents(b.resistor(b.pin('vss'), b.constant(types.number, 25))),
          );
          b.elapse(2);
        });
      } else {
        // pc=2: reads `pa5` again after the post-read write in pc=1; must see low (0V), NOT stale high!
        block.instruction({ pc: 2, nextPc: 2 }, (b) => {
          b.writeState(
            'sampledLow',
            b.equal(
              types.logic,
              b.field(b.readSample('pa5'), 'level'),
              b.constant(types.logic, types.logic.members.low),
            ),
          );
          b.elapse(2);
        });
      }
      return block.finish();
    };

    const library = createDeviceLibrary([
      {
        id: 'mcu',
        model: mcu.finish(),
        create: (ctx) => {
          const reg = ctx.attachJit({ entry: 'cpu', code: 'code', pc: 'pc', translate });
          return { sync() {}, dispose: () => reg.dispose() };
        },
      },
    ]);
    const desc = {
      instances: [{ id: 'u1', type: 'mcu' }],
      nets: [
        { id: 'vdd', voltage: 3.3, pins: [{ instance: 'u1', pin: 'vdd' }] },
        { id: 'vss', voltage: 0, pins: [{ instance: 'u1', pin: 'vss' }] },
      ],
    };

    const preciseBoard = createBoard(library, desc, { execution: 'precise' });
    preciseBoard.runUntil(8);
    const preciseInst = (preciseBoard as unknown as { instances: readonly Instance[] })
      .instances[0]!;

    const fusedBoard = createBoard(library, desc, { execution: 'throughput', boardFusion: true });
    // Before running pc=1, pa5 and pb0 are dead.
    expect(fusionReport(fusedBoard).counts.dead).toBe(2);
    fusedBoard.runUntil(2);
    // Running pc=0 had unreached branch on pb0 -> both stay dead!
    expect(fusionReport(fusedBoard).promotions).toBe(0);
    expect(fusionReport(fusedBoard).counts.dead).toBe(2);

    fusedBoard.runUntil(8);
    const fusedInst = (fusedBoard as unknown as { instances: readonly Instance[] }).instances[0]!;
    // pc=1 promoted pa5 once, while pb0 in unreached branch stayed dead.
    expect(fusionReport(fusedBoard).promotions).toBe(1);
    expect(fusionReport(fusedBoard).counts.dead).toBe(1);
    expect(fusedInst.states.get('sampledHigh')).toBe(preciseInst.states.get('sampledHigh'));
    expect(fusedInst.states.get('sampledHigh')).toBe(true);
    expect(fusedInst.states.get('sampledVolt')).toBe(preciseInst.states.get('sampledVolt'));
    expect(fusedInst.states.get('sampledVolt')).toBe(3.3);
    expect(fusedInst.states.get('sampledLow')).toBe(preciseInst.states.get('sampledLow'));
    expect(fusedInst.states.get('sampledLow')).toBe(true);

    preciseBoard.dispose();
    fusedBoard.dispose();
  });

  it('isolates shared artifact cache across boards with different dead pins and constant VDD voltages', () => {
    const dut = createDeviceBuilder({ name: 'SharedArtifactIsolation' });
    dut.memory({ name: 'code', length: 32 });
    dut.state({ name: 'pc', type: types.number, initial: 0 });
    dut.state({ name: 'vddRead', type: types.number, initial: 0 });
    dut.pin({ name: 'vdd' });
    dut.pin({ name: 'vss' });
    dut.pin({ name: 'sig', low: 0.8, high: 2.0 });

    const probe = createDeviceBuilder({ name: 'EdgeProbe' });
    probe.pin({ name: 'p', low: 0.8, high: 2.0 });
    probe.state({ name: 'edges', type: types.number, initial: 0 });
    probe.reaction(
      {
        name: 'onEdge',
        sourcePath: ['p', 'sample', 'level'],
        sourceType: types.logic,
        previous: 'prev',
        current: 'next',
        captures: [],
      },
      {},
      (b) => {
        b.writeState(
          'edges',
          b.add(b.readState('edges', types.number), b.constant(types.number, 1)),
        );
      },
    );

    const translate: JitTranslate = ({ pc }, block) => {
      block.instruction({ pc, nextPc: pc === 0 ? 1 : 0 }, (b) => {
        const s = b.readSample('vdd');
        const v = b.field(s, 'voltage');
        b.if(
          b.isNone(v),
          () => {},
          (t) => {
            t.writeState('vddRead', t.nonNull(v));
          },
        );
        const src = b.pin(pc === 0 ? 'vdd' : 'vss');
        b.writeIntent('sig', b.combineIntents(b.resistor(src, b.constant(types.number, 25))));
        b.elapse(2);
      });
      return block.finish();
    };

    const library = createDeviceLibrary([
      {
        id: 'dut',
        model: dut.finish(),
        create: (ctx) => {
          const reg = ctx.attachJit({ entry: 'cpu', code: 'code', pc: 'pc', translate });
          return { sync() {}, dispose: () => reg.dispose() };
        },
      },
      { id: 'probe', model: probe.finish(), create: () => ({ sync() {}, dispose() {} }) },
    ]);

    // Board 1: sig is dead, vdd is 3.3 V.
    const board1 = createBoard(library, {
      instances: [{ id: 'u1', type: 'dut' }],
      nets: [
        { id: 'vdd', voltage: 3.3, pins: [{ instance: 'u1', pin: 'vdd' }] },
        { id: 'vss', voltage: 0, pins: [{ instance: 'u1', pin: 'vss' }] },
      ],
    });
    board1.runUntil(10);
    const u1 = (board1 as unknown as { instances: readonly Instance[] }).instances[0]!;
    expect(u1.states.get('vddRead')).toBe(3.3);
    expect(fusionReport(board1).counts.dead).toBe(1);
    board1.dispose();

    // Board 2: same device + JIT shares artifact cache, but sig is live via probe and vdd is 5.0 V.
    const board2 = createBoard(library, {
      instances: [
        { id: 'u1', type: 'dut' },
        { id: 'pr', type: 'probe' },
      ],
      nets: [
        { id: 'vdd', voltage: 5.0, pins: [{ instance: 'u1', pin: 'vdd' }] },
        { id: 'vss', voltage: 0, pins: [{ instance: 'u1', pin: 'vss' }] },
        {
          id: 'wire',
          pins: [
            { instance: 'u1', pin: 'sig' },
            { instance: 'pr', pin: 'p' },
          ],
        },
      ],
    });
    board2.runUntil(10);
    const [u2, pr] = (board2 as unknown as { instances: readonly Instance[] }).instances;
    expect(u2!.states.get('vddRead')).toBe(5.0);
    expect(pr!.states.get('edges')).toBeGreaterThanOrEqual(4);
    expect(fusionReport(board2).counts.dead).toBe(0);
    board2.dispose();
  });

  it('safely falls back when beforeInstruction hook is present', () => {
    const dut = createDeviceBuilder({ name: 'HookFallback' });
    dut.memory({ name: 'code', length: 16 });
    dut.state({ name: 'pc', type: types.number, initial: 0 });
    dut.state({ name: 'gate', type: types.bool, initial: false });
    dut.pin({ name: 'vdd' });
    dut.pin({ name: 'unused' });
    dut.fn({ name: 'hook', params: [] }, () => {});
    const hookTranslate: JitTranslate = ({ pc }, block) => {
      block.instruction({ pc, nextPc: pc }, (b) => b.elapse(1));
      return block.finish();
    };
    const library = createDeviceLibrary([
      {
        id: 'dut',
        model: dut.finish(),
        create: (ctx) => {
          const reg = ctx.attachJit({
            entry: 'cpu',
            code: 'code',
            pc: 'pc',
            beforeInstruction: { when: 'gate', call: 'hook' },
            translate: hookTranslate,
          });
          return { sync() {}, dispose: () => reg.dispose() };
        },
      },
    ]);

    const board = createBoard(library, {
      instances: [{ id: 'u1', type: 'dut' }],
      nets: [{ id: 'vdd', voltage: 3.3, pins: [{ instance: 'u1', pin: 'vdd' }] }],
    });
    expect(fusionReport(board).enabled).toBe(false);
    board.runUntil(4);
    board.dispose();
  });

  it('lowers single-node-switched floating, push-pull, tri-state, and divider nets with 0 network solves', () => {
    const drv = createDeviceBuilder({ name: 'SwitchedDriver' });
    drv.memory({ name: 'code', length: 32 });
    drv.state({ name: 'pc', type: types.number, initial: 0 });
    drv.pin({ name: 'vdd' });
    drv.pin({ name: 'vss' });
    drv.pin({ name: 'bus', low: 0.8, high: 2.0 });
    drv.pin({ name: 'od', low: 0.8, high: 2.0 });

    const translate: JitTranslate = ({ pc }, block) => {
      if (pc === 0) {
        // Phase 0: bus floating ([]), od pulled up with 100 ohm to vdd & 100 ohm to vss -> 1.65V.
        block.instruction({ pc: 0, nextPc: 1 }, (b) => {
          b.writeIntent('bus', b.combineIntents());
          b.writeIntent(
            'od',
            b.combineIntents(
              b.resistor(b.pin('vdd'), b.constant(types.number, 100)),
              b.resistor(b.pin('vss'), b.constant(types.number, 100)),
            ),
          );
          b.elapse(2);
        });
      } else if (pc === 1) {
        // Phase 1: bus push-pull high (25 ohm to vdd), od open-drain released ([]).
        block.instruction({ pc: 1, nextPc: 2 }, (b) => {
          b.writeIntent(
            'bus',
            b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 25))),
          );
          b.writeIntent('od', b.combineIntents());
          b.elapse(2);
        });
      } else {
        // Phase 2: bus tri-stated ([] -> responder drives low), od pulled to vdd (1k) + responder pulls low (25).
        block.instruction({ pc: 2, nextPc: 0 }, (b) => {
          b.writeIntent('bus', b.combineIntents());
          b.writeIntent(
            'od',
            b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 1000))),
          );
          b.elapse(2);
        });
      }
      return block.finish();
    };

    const peer = createDeviceBuilder({ name: 'SwitchedPeer' });
    peer.pin({ name: 'vss' });
    peer.pin({ name: 'bus', low: 0.8, high: 2.0 });
    peer.pin({ name: 'odLow', low: 0.5, high: 1.5 });
    const traceType = peer.record({
      name: 'Trace',
      fields: {
        busHigh: types.bool,
        odVoltage: types.number,
        odHigh: types.bool,
      },
    });
    peer.channel({
      name: 'traces',
      direction: 'output',
      type: traceType,
      capacity: 32,
      overflow: types.overflow.members.error,
    });
    peer.reaction(
      {
        name: 'onOd',
        sourcePath: ['odLow', 'sample'],
        sourceType: types.sample,
        previous: 'prev',
        current: 'curr',
        captures: [],
      },
      {},
      (b) => {
        const bs = b.readSample('bus');
        const os = b.readSample('odLow');
        const ov = b.field(os, 'voltage');
        b.send(
          'traces',
          b.record(traceType, {
            busHigh: b.equal(types.logic, b.field(bs, 'level'), types.logic.members.high),
            odVoltage: b.select(
              types.number,
              b.isNone(ov),
              (y) => y.constant(types.number, -1),
              (n) => n.nonNull(ov),
            ),
            odHigh: b.equal(types.logic, b.field(os, 'level'), types.logic.members.high),
          }),
        );
        // On floating od (after push-pull phase), pull od & bus low on the next step.
        b.if(b.isNone(ov), (t) => {
          t.writeIntent(
            'bus',
            t.combineIntents(t.resistor(t.pin('vss'), t.constant(types.number, 25))),
          );
          t.writeIntent(
            'odLow',
            t.combineIntents(t.resistor(t.pin('vss'), t.constant(types.number, 25))),
          );
        });
      },
    );

    const drvModel = drv.finish();
    const peerModel = peer.finish();
    const tracesByMode: unknown[][] = [];
    for (const opts of [
      { execution: 'precise' as const },
      { execution: 'throughput' as const, boardFusion: false },
      { execution: 'throughput' as const, boardFusion: true },
    ]) {
      const captured: unknown[] = [];
      const lib = createDeviceLibrary([
        {
          id: 'drv',
          model: drvModel,
          create: (ctx) => {
            const reg = ctx.attachJit({ entry: 'cpu', code: 'code', pc: 'pc', translate });
            return { sync() {}, dispose: () => reg.dispose() };
          },
        },
        {
          id: 'peer',
          model: peerModel,
          create: () => ({
            sync: (batch) => {
              for (const msg of batch.outputs.traces ?? []) captured.push(msg.value);
            },
            dispose() {},
          }),
        },
      ]);
      const board = createBoard(
        lib,
        {
          instances: [
            { id: 'u1', type: 'drv' },
            { id: 'u2', type: 'peer' },
          ],
          nets: [
            { id: 'vdd', voltage: 3.3, pins: [{ instance: 'u1', pin: 'vdd' }] },
            {
              id: 'vss',
              voltage: 0,
              pins: [
                { instance: 'u1', pin: 'vss' },
                { instance: 'u2', pin: 'vss' },
              ],
            },
            {
              id: 'bus',
              pins: [
                { instance: 'u1', pin: 'bus' },
                { instance: 'u2', pin: 'bus' },
              ],
            },
            {
              id: 'od',
              pins: [
                { instance: 'u1', pin: 'od' },
                { instance: 'u2', pin: 'odLow' },
              ],
            },
          ],
        },
        opts,
      );
      board.runUntil(0);
      const s0 = networkSolves(board);
      board.runUntil(14);
      if (opts.boardFusion === true) {
        const rep = fusionReport(board);
        expect(rep.counts.singleNodeSwitched).toBe(2);
        expect(rep.counts.residual).toBe(0);
        expect(rep.demotions).toBe(0);
        expect(rep.switchedSolves).toBeGreaterThan(0);
        expect(networkSolves(board) - s0).toBe(0);
      }
      tracesByMode.push(captured);
      board.dispose();
    }

    expect(tracesByMode[2]).toEqual(tracesByMode[0]);
    expect(tracesByMode[2]).toEqual(tracesByMode[1]);
    // Verify divider (1.65V -> high for threshold (0.5, 1.5)) and floating (-1 / not high) appeared.
    expect(
      (tracesByMode[2] as { busHigh: boolean; odVoltage: number; odHigh: boolean }[])[0],
    ).toEqual({
      busHigh: false,
      odVoltage: 1.65,
      odHigh: true,
    });
    expect(
      (tracesByMode[2] as { odVoltage: number; odHigh: boolean }[]).some(
        (t) => t.odVoltage === -1 && t.odHigh === false,
      ),
    ).toBe(true);
  });

  it('settles unsubscribed switched data bus in-place without extra boundaries and latches cleanly on strobe', () => {
    const mcu = createDeviceBuilder({ name: 'LcdHost' });
    mcu.memory({ name: 'code', length: 32 });
    mcu.state({ name: 'pc', type: types.number, initial: 0 });
    mcu.state({ name: 'iter', type: types.number, initial: 0 });
    mcu.pin({ name: 'vdd' });
    mcu.pin({ name: 'vss' });
    mcu.pin({ name: 'd0', low: 0.8, high: 2.0 });
    mcu.pin({ name: 'd1', low: 0.8, high: 2.0 });
    mcu.pin({ name: 'wr', low: 0.8, high: 2.0 });

    const translate: JitTranslate = ({ pc }, block) => {
      if (pc === 0) {
        // Data bus write (unsubscribed switched nets) -> WR low.
        block.instruction({ pc: 0, nextPc: 1 }, (b) => {
          b.if(
            b.equal(
              types.number,
              b.bitAnd(b.readState('iter', types.number), b.constant(types.number, 1)),
              b.constant(types.number, 0),
            ),
            (t) => {
              t.writeIntent(
                'd0',
                t.combineIntents(t.resistor(t.pin('vdd'), t.constant(types.number, 25))),
              );
              t.writeIntent(
                'd1',
                t.combineIntents(t.resistor(t.pin('vss'), t.constant(types.number, 25))),
              );
            },
            (f) => {
              f.writeIntent(
                'd0',
                f.combineIntents(f.resistor(f.pin('vss'), f.constant(types.number, 25))),
              );
              f.writeIntent(
                'd1',
                f.combineIntents(f.resistor(f.pin('vdd'), f.constant(types.number, 25))),
              );
            },
          );
          b.elapse(1);
        });
      } else if (pc === 1) {
        block.instruction({ pc: 1, nextPc: 2 }, (b) => {
          b.writeIntent(
            'wr',
            b.combineIntents(b.resistor(b.pin('vss'), b.constant(types.number, 25))),
          );
          b.elapse(1);
        });
      } else {
        block.instruction({ pc: 2, nextPc: 0 }, (b) => {
          b.writeIntent(
            'wr',
            b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 25))),
          );
          b.writeState(
            'iter',
            b.add(b.readState('iter', types.number), b.constant(types.number, 1)),
          );
          b.elapse(1);
        });
      }
      return block.finish();
    };

    const latch = createDeviceBuilder({ name: 'LcdLatch' });
    latch.pin({ name: 'd0', low: 0.8, high: 2.0 });
    latch.pin({ name: 'd1', low: 0.8, high: 2.0 });
    latch.pin({ name: 'wr', low: 0.8, high: 2.0 });
    latch.channel({
      name: 'latched',
      direction: 'output',
      type: types.number,
      capacity: 32,
      overflow: types.overflow.members.error,
    });
    latch.reaction(
      {
        name: 'onWr',
        sourcePath: ['wr', 'sample', 'level'],
        sourceType: types.logic,
        previous: 'previous',
        current: 'current',
        captures: [],
      },
      {},
      (b, bindings) => {
        b.if(
          b.and(b.equal(types.logic, bindings.previous, types.logic.members.low), (rhs) =>
            rhs.equal(types.logic, bindings.current, types.logic.members.high),
          ),
          (t) => {
            const b0 = t.select(
              types.number,
              t.equal(types.logic, t.field(t.readSample('d0'), 'level'), types.logic.members.high),
              (y) => y.constant(types.number, 1),
              (n) => n.constant(types.number, 0),
            );
            const b1 = t.select(
              types.number,
              t.equal(types.logic, t.field(t.readSample('d1'), 'level'), types.logic.members.high),
              (y) => y.constant(types.number, 2),
              (n) => n.constant(types.number, 0),
            );
            t.send('latched', t.add(b0, b1));
          },
        );
      },
    );

    const mcuModel = mcu.finish();
    const latchModel = latch.finish();
    const latchedByMode: unknown[][] = [];
    for (const opts of [
      { execution: 'precise' as const },
      { execution: 'throughput' as const, boardFusion: false },
      { execution: 'throughput' as const, boardFusion: true },
    ]) {
      const latched: unknown[] = [];
      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model: mcuModel,
          create: (ctx) => {
            const reg = ctx.attachJit({ entry: 'cpu', code: 'code', pc: 'pc', translate });
            return { sync() {}, dispose: () => reg.dispose() };
          },
        },
        {
          id: 'latch',
          model: latchModel,
          create: () => ({
            sync: (batch) => {
              for (const msg of batch.outputs.latched ?? []) latched.push(msg.value);
            },
            dispose() {},
          }),
        },
      ]);
      const board = createBoard(
        lib,
        {
          instances: [
            { id: 'u1', type: 'mcu' },
            { id: 'u2', type: 'latch' },
          ],
          nets: [
            { id: 'vdd', voltage: 3.3, pins: [{ instance: 'u1', pin: 'vdd' }] },
            { id: 'vss', voltage: 0, pins: [{ instance: 'u1', pin: 'vss' }] },
            {
              id: 'd0',
              pins: [
                { instance: 'u1', pin: 'd0' },
                { instance: 'u2', pin: 'd0' },
              ],
            },
            {
              id: 'd1',
              pins: [
                { instance: 'u1', pin: 'd1' },
                { instance: 'u2', pin: 'd1' },
              ],
            },
            {
              id: 'wr',
              pins: [
                { instance: 'u1', pin: 'wr' },
                { instance: 'u2', pin: 'wr' },
              ],
            },
          ],
        },
        opts,
      );
      board.runUntil(0);
      const s0 = networkSolves(board);
      board.runUntil(20);
      if (opts.boardFusion === true) {
        const rep = fusionReport(board);
        expect(networkSolves(board) - s0).toBe(0);
        expect(rep.switchedSolves).toBeGreaterThan(0);
        expect(rep.demotions).toBe(0);
      }
      latchedByMode.push(latched);
      board.dispose();
    }
    expect(latchedByMode[2]).toEqual([1, 2, 1, 2, 1, 2]);
    expect(latchedByMode[2]).toEqual(latchedByMode[0]);
    expect(latchedByMode[2]).toEqual(latchedByMode[1]);
  });

  it('defers switched sample settlement until boundary when the same instruction reads a sample', () => {
    const dut = createDeviceBuilder({ name: 'SameInsnReadWrite' });
    dut.memory({ name: 'code', length: 32 });
    dut.state({ name: 'pc', type: types.number, initial: 0 });
    dut.state({ name: 'beforeBoundary', type: types.bool, initial: false });
    dut.state({ name: 'afterBoundary', type: types.bool, initial: false });
    dut.pin({ name: 'vdd' });
    dut.pin({ name: 'vss' });
    dut.pin({ name: 'sig', low: 0.8, high: 2.0 });

    const peer = createDeviceBuilder({ name: 'SigPeer' });
    peer.pin({ name: 'sig', low: 0.8, high: 2.0 });
    peer.fn({ name: 'sense', params: [], returns: types.logic }, (b) => {
      b.returnValue(b.field(b.readSample('sig'), 'level'));
    });

    const translate: JitTranslate = ({ pc }, block) => {
      if (pc === 0) {
        block.instruction({ pc: 0, nextPc: 1 }, (b) => {
          b.writeIntent(
            'sig',
            b.combineIntents(b.resistor(b.pin('vss'), b.constant(types.number, 25))),
          );
          b.elapse(1);
        });
      } else if (pc === 1) {
        // Drives `sig` high AND reads `sig` in the same instruction: must see pre-boundary low!
        block.instruction({ pc: 1, nextPc: 2 }, (b) => {
          b.writeIntent(
            'sig',
            b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 25))),
          );
          b.writeState(
            'beforeBoundary',
            b.equal(
              types.logic,
              b.field(b.readSample('sig'), 'level'),
              b.constant(types.logic, types.logic.members.high),
            ),
          );
          b.elapse(1);
        });
      } else {
        block.instruction({ pc: 2, nextPc: 2 }, (b) => {
          b.writeState(
            'afterBoundary',
            b.equal(
              types.logic,
              b.field(b.readSample('sig'), 'level'),
              b.constant(types.logic, types.logic.members.high),
            ),
          );
          b.elapse(1);
        });
      }
      return block.finish();
    };

    const dutModel = dut.finish();
    const peerModel = peer.finish();
    for (const opts of [
      { execution: 'precise' as const },
      { execution: 'throughput' as const, boardFusion: false },
      { execution: 'throughput' as const, boardFusion: true },
    ]) {
      const lib = createDeviceLibrary([
        {
          id: 'dut',
          model: dutModel,
          create: (ctx) => {
            const reg = ctx.attachJit({ entry: 'cpu', code: 'code', pc: 'pc', translate });
            return { sync() {}, dispose: () => reg.dispose() };
          },
        },
        { id: 'peer', model: peerModel, create: () => ({ sync() {}, dispose() {} }) },
      ]);
      const board = createBoard(
        lib,
        {
          instances: [
            { id: 'u1', type: 'dut' },
            { id: 'u2', type: 'peer' },
          ],
          nets: [
            { id: 'vdd', voltage: 3.3, pins: [{ instance: 'u1', pin: 'vdd' }] },
            { id: 'vss', voltage: 0, pins: [{ instance: 'u1', pin: 'vss' }] },
            {
              id: 'sig',
              pins: [
                { instance: 'u1', pin: 'sig' },
                { instance: 'u2', pin: 'sig' },
              ],
            },
          ],
        },
        opts,
      );
      board.runUntil(1);
      const s0 = networkSolves(board);
      board.runUntil(5);
      const u1 = (board as unknown as { instances: readonly Instance[] }).instances[0]!;
      expect(u1.states.get('beforeBoundary')).toBe(false);
      expect(u1.states.get('afterBoundary')).toBe(true);
      if (opts.boardFusion === true) {
        expect(networkSolves(board) - s0).toBe(0);
        expect(fusionReport(board).counts.singleNodeSwitched).toBe(1);
      }
      board.dispose();
    }

    // Same test when no static reader exists (sig starts dead): write+read hazard promotes safely.
    const deadPeer = createDeviceBuilder({ name: 'DeadPeer' });
    deadPeer.pin({ name: 'sig', low: 0.8, high: 2.0 });
    const deadLib = createDeviceLibrary([
      {
        id: 'dut',
        model: dutModel,
        create: (ctx) => {
          const reg = ctx.attachJit({ entry: 'cpu', code: 'code', pc: 'pc', translate });
          return { sync() {}, dispose: () => reg.dispose() };
        },
      },
      { id: 'peer', model: deadPeer.finish(), create: () => ({ sync() {}, dispose() {} }) },
    ]);
    const deadBoard = createBoard(
      deadLib,
      {
        instances: [
          { id: 'u1', type: 'dut' },
          { id: 'u2', type: 'peer' },
        ],
        nets: [
          { id: 'vdd', voltage: 3.3, pins: [{ instance: 'u1', pin: 'vdd' }] },
          { id: 'vss', voltage: 0, pins: [{ instance: 'u1', pin: 'vss' }] },
          {
            id: 'sig',
            pins: [
              { instance: 'u1', pin: 'sig' },
              { instance: 'u2', pin: 'sig' },
            ],
          },
        ],
      },
      { execution: 'throughput', boardFusion: true },
    );
    deadBoard.runUntil(5);
    const deadU1 = (deadBoard as unknown as { instances: readonly Instance[] }).instances[0]!;
    expect(deadU1.states.get('beforeBoundary')).toBe(false);
    expect(deadU1.states.get('afterBoundary')).toBe(true);
    expect(fusionReport(deadBoard).promotions).toBe(1);
    deadBoard.dispose();
  });

  it('demotes switched nets dynamically on cross-net coupling and checks dynamic resistance', () => {
    const dut = createDeviceBuilder({ name: 'CrossSwitchDut' });
    dut.memory({ name: 'code', length: 32 });
    dut.state({ name: 'pc', type: types.number, initial: 0 });
    dut.state({ name: 'couple', type: types.bool, initial: false });
    dut.state({ name: 'rVal', type: types.number, initial: 100 });
    dut.state({ name: 'observedB', type: types.number, initial: -1 });
    dut.pin({ name: 'vdd' });
    dut.pin({ name: 'vss' });
    dut.pin({ name: 'a', low: 0.8, high: 2.0 });
    dut.pin({ name: 'b', low: 0.8, high: 2.0 });
    dut.fn({ name: 'sense', params: [], returns: types.logic }, (b) => {
      b.readSample('a');
      b.returnValue(b.field(b.readSample('b'), 'level'));
    });

    const translate: JitTranslate = ({ pc }, block) => {
      if (pc === 0) {
        block.instruction({ pc: 0, nextPc: 1 }, (b) => {
          b.writeIntent(
            'a',
            b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 100))),
          );
          b.writeIntent(
            'b',
            b.combineIntents(b.resistor(b.pin('vss'), b.constant(types.number, 100))),
          );
          b.if(b.readState('couple', types.bool), (t) => {
            t.redirect(t.constant(types.number, 2), t.constant(types.number, 1));
          });
          b.elapse(1);
        });
      } else if (pc === 1) {
        block.instruction({ pc: 1, nextPc: 0 }, (b) => {
          const v = b.field(b.readSample('b'), 'voltage');
          b.writeState(
            'observedB',
            b.select(
              types.number,
              b.isNone(v),
              (y) => y.constant(types.number, -1),
              (n) => n.nonNull(v),
            ),
          );
          b.elapse(1);
        });
      } else {
        // Reached only once `couple` becomes true: statically couples `b` <-> `a` dynamically.
        block.instruction({ pc: 2, nextPc: 1 }, (b) => {
          b.writeIntent(
            'b',
            b.combineIntents(
              b.resistor(b.pin('vss'), b.constant(types.number, 100)),
              b.resistor(b.pin('a'), b.readState('rVal', types.number)),
            ),
          );
          b.elapse(1);
        });
      }
      return block.finish();
    };

    const desc = {
      instances: [{ id: 'u1', type: 'dut' }],
      nets: [
        { id: 'vdd', voltage: 3.3, pins: [{ instance: 'u1', pin: 'vdd' }] },
        { id: 'vss', voltage: 0, pins: [{ instance: 'u1', pin: 'vss' }] },
      ],
    };

    const lib = createDeviceLibrary([
      {
        id: 'dut',
        model: dut.finish(),
        create: (ctx) => {
          const reg = ctx.attachJit({ entry: 'cpu', code: 'code', pc: 'pc', translate });
          return { sync() {}, dispose: () => reg.dispose() };
        },
      },
    ]);

    const oracle = createBoard(lib, desc, { execution: 'precise' });
    const fused = createBoard(lib, desc, { execution: 'throughput', boardFusion: true });

    oracle.runUntil(4);
    fused.runUntil(4);
    const oU1 = (oracle as unknown as { instances: readonly Instance[] }).instances[0]!;
    const fU1 = (fused as unknown as { instances: readonly Instance[] }).instances[0]!;
    expect(fU1.states.get('observedB')).toBe(oU1.states.get('observedB'));
    expect(fusionReport(fused).demotions).toBe(0);

    // Flip `couple` -> true: block runs with cross-net resistor onto `a`, demoting `b` and `a`.
    oU1.host.write('couple', true);
    fU1.host.write('couple', true);
    oracle.runUntil(10);
    fused.runUntil(10);
    expect(fU1.states.get('observedB')).toBeCloseTo(oU1.states.get('observedB') as number, 10);
    expect(fusionReport(fused).demotions).toBeGreaterThanOrEqual(2);
    expect(fusionReport(fused).counts.singleNodeSwitched).toBe(0);

    // Invalid dynamic resistance still throws INVALID_ELECTRICAL_PARAMETER after demotion.
    fU1.host.write('rVal', 0);
    expect(() => fused.runUntil(14)).toThrowError(/Resistance outside/);

    oracle.dispose();
    fused.dispose();
  });
});

describe('RFC 0031 Phase 3 synchronous propagation & SCC fusion', () => {
  it('propagates across multi-stage acyclic DAGs, skips edge-guarded no-ops, and matches baseline', () => {
    const master = createDeviceBuilder({ name: 'DagMaster' });
    master.memory({ name: 'code', length: 16 });
    master.state({ name: 'pc', type: types.number, initial: 0 });
    master.pin({ name: 'vdd' });
    master.pin({ name: 'vss' });
    master.pin({ name: 'clk', low: 0.8, high: 2.0 });

    const translate: JitTranslate = ({ pc }, block) => {
      if (pc === 0) {
        block.instruction({ pc: 0, nextPc: 1 }, (b) => {
          b.writeIntent(
            'clk',
            b.combineIntents(b.resistor(b.pin('vss'), b.constant(types.number, 25))),
          );
          b.elapse(1);
        });
      } else {
        block.instruction({ pc: 1, nextPc: 0 }, (b) => {
          b.writeIntent(
            'clk',
            b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 25))),
          );
          b.elapse(1);
        });
      }
      return block.finish();
    };

    const stage1 = createDeviceBuilder({ name: 'DagStage1' });
    stage1.pin({ name: 'vdd' });
    stage1.pin({ name: 'vss' });
    stage1.pin({ name: 'inClk', low: 0.8, high: 2.0 });
    stage1.pin({ name: 'outB', low: 0.8, high: 2.0 });
    stage1.state({ name: 'rises', type: types.number, initial: 0 });
    stage1.state({ name: 'driveHigh', type: types.bool, initial: false });
    stage1.reaction(
      {
        name: 'onClk',
        sourcePath: ['inClk', 'sample', 'level'],
        sourceType: types.logic,
        previous: 'previous',
        current: 'current',
        captures: [],
      },
      {},
      (b, bindings) => {
        b.if(
          b.and(b.equal(types.logic, bindings.previous, types.logic.members.low), (rhs) =>
            rhs.equal(types.logic, bindings.current, types.logic.members.high),
          ),
          (t) => {
            t.writeState(
              'rises',
              t.add(t.readState('rises', types.number), t.constant(types.number, 1)),
            );
            const nextLevel = t.not(t.readState('driveHigh', types.bool));
            t.writeState('driveHigh', nextLevel);
            t.writeIntent(
              'outB',
              t.select(
                types.intent,
                nextLevel,
                (y) => y.combineIntents(y.resistor(y.pin('vdd'), y.constant(types.number, 25))),
                (n) => n.combineIntents(n.resistor(n.pin('vss'), n.constant(types.number, 25))),
              ),
            );
          },
        );
      },
    );

    const stage2 = createDeviceBuilder({ name: 'DagStage2' });
    stage2.pin({ name: 'inB', low: 0.8, high: 2.0 });
    stage2.state({ name: 'stage2Count', type: types.number, initial: 0 });
    stage2.state({ name: 'lastHigh', type: types.bool, initial: false });
    stage2.reaction(
      {
        name: 'onB',
        sourcePath: ['inB', 'sample', 'level'],
        sourceType: types.logic,
        previous: 'previous',
        current: 'current',
        captures: [],
      },
      {},
      (b, bindings) => {
        b.if(b.notEqual(types.logic, bindings.current, types.logic.members.unknown), (t) => {
          t.writeState(
            'stage2Count',
            t.add(t.readState('stage2Count', types.number), t.constant(types.number, 1)),
          );
          t.writeState(
            'lastHigh',
            t.equal(types.logic, bindings.current, types.logic.members.high),
          );
        });
      },
    );

    const lib = createDeviceLibrary([
      {
        id: 'master',
        model: master.finish(),
        create: (ctx) => {
          const reg = ctx.attachJit({ entry: 'cpu', code: 'code', pc: 'pc', translate });
          return { sync() {}, dispose: () => reg.dispose() };
        },
      },
      { id: 'stage1', model: stage1.finish(), create: () => ({ sync() {}, dispose() {} }) },
      { id: 'stage2', model: stage2.finish(), create: () => ({ sync() {}, dispose() {} }) },
    ]);

    const desc = {
      instances: [
        { id: 'm', type: 'master' },
        { id: 's1', type: 'stage1' },
        { id: 's2', type: 'stage2' },
      ],
      nets: [
        {
          id: 'vdd',
          voltage: 3.3,
          pins: [
            { instance: 'm', pin: 'vdd' },
            { instance: 's1', pin: 'vdd' },
          ],
        },
        {
          id: 'vss',
          voltage: 0,
          pins: [
            { instance: 'm', pin: 'vss' },
            { instance: 's1', pin: 'vss' },
          ],
        },
        {
          id: 'clk_net',
          pins: [
            { instance: 'm', pin: 'clk' },
            { instance: 's1', pin: 'inClk' },
          ],
        },
        {
          id: 'b_net',
          pins: [
            { instance: 's1', pin: 'outB' },
            { instance: 's2', pin: 'inB' },
          ],
        },
      ],
    };

    const off = createBoard(lib, desc, { execution: 'throughput', boardFusion: false });
    const on = createBoard(lib, desc, { execution: 'throughput', boardFusion: true });

    off.runUntil(20);
    on.runUntil(20);

    const [, offS1, offS2] = (off as unknown as { instances: readonly Instance[] }).instances;
    const [, onS1, onS2] = (on as unknown as { instances: readonly Instance[] }).instances;

    expect(onS1!.states.get('rises')).toBe(offS1!.states.get('rises'));
    expect(onS2!.states.get('stage2Count')).toBe(offS2!.states.get('stage2Count'));
    expect(onS2!.states.get('lastHigh')).toBe(offS2!.states.get('lastHigh'));
    expect(onS1!.states.get('rises')).toBe(10);

    const report = fusionReport(on);
    expect(report.cyclicNets).toEqual([]);
    expect(report.fusedSyncNets).toBe(2);
    expect(report.fusedSyncDispatches).toBeGreaterThanOrEqual(20);
    expect(report.fusedEdgeSkips).toBeGreaterThanOrEqual(9);
    expect(networkSolves(on)).toBe(1);

    off.dispose();
    on.dispose();
  });

  it('detects and excludes combinational feedback SCCs via Tarjan while keeping acyclic branches fused', () => {
    const driver = createDeviceBuilder({ name: 'SccDriver' });
    driver.memory({ name: 'code', length: 16 });
    driver.state({ name: 'pc', type: types.number, initial: 0 });
    driver.pin({ name: 'vdd' });
    driver.pin({ name: 'vss' });
    driver.pin({ name: 'acyclicOut', low: 0.8, high: 2.0 });
    driver.pin({ name: 'loopStim', low: 0.8, high: 2.0 });

    const translate: JitTranslate = ({ pc }, block) => {
      if (pc === 0) {
        block.instruction({ pc: 0, nextPc: 1 }, (b) => {
          b.writeIntent(
            'loopStim',
            b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 25))),
          );
          b.elapse(2);
        });
      } else if (pc === 1) {
        block.instruction({ pc: 1, nextPc: 2 }, (b) => {
          b.writeIntent(
            'acyclicOut',
            b.combineIntents(b.resistor(b.pin('vss'), b.constant(types.number, 25))),
          );
          b.elapse(2);
        });
      } else {
        block.instruction({ pc: 2, nextPc: 1 }, (b) => {
          b.writeIntent(
            'acyclicOut',
            b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 25))),
          );
          b.elapse(2);
        });
      }
      return block.finish();
    };

    const sink = createDeviceBuilder({ name: 'AcyclicSink' });
    sink.pin({ name: 'inPin', low: 0.8, high: 2.0 });
    sink.state({ name: 'edges', type: types.number, initial: 0 });
    sink.reaction(
      {
        name: 'onIn',
        sourcePath: ['inPin', 'sample', 'level'],
        sourceType: types.logic,
        previous: 'previous',
        current: 'current',
        captures: [],
      },
      {},
      (b) => {
        b.writeState(
          'edges',
          b.add(b.readState('edges', types.number), b.constant(types.number, 1)),
        );
      },
    );

    const loopHalf = createDeviceBuilder({ name: 'LoopHalf' });
    loopHalf.pin({ name: 'vdd' });
    loopHalf.pin({ name: 'rx', low: 0.8, high: 2.0 });
    loopHalf.pin({ name: 'tx', low: 0.8, high: 2.0 });
    loopHalf.state({ name: 'hops', type: types.number, initial: 0 });
    loopHalf.reaction(
      {
        name: 'onRx',
        sourcePath: ['rx', 'sample', 'level'],
        sourceType: types.logic,
        previous: 'previous',
        current: 'current',
        captures: [],
      },
      {},
      (b, bindings) => {
        b.writeState('hops', b.add(b.readState('hops', types.number), b.constant(types.number, 1)));
        b.if(b.equal(types.logic, bindings.current, types.logic.members.high), (t) => {
          t.writeIntent(
            'tx',
            t.combineIntents(t.resistor(t.pin('vdd'), t.constant(types.number, 25))),
          );
        });
      },
    );

    const lib = createDeviceLibrary([
      {
        id: 'drv',
        model: driver.finish(),
        create: (ctx) => {
          const reg = ctx.attachJit({ entry: 'cpu', code: 'code', pc: 'pc', translate });
          return { sync() {}, dispose: () => reg.dispose() };
        },
      },
      { id: 'sink', model: sink.finish(), create: () => ({ sync() {}, dispose() {} }) },
      { id: 'half', model: loopHalf.finish(), create: () => ({ sync() {}, dispose() {} }) },
    ]);

    const desc = {
      instances: [
        { id: 'drv', type: 'drv' },
        { id: 'sink', type: 'sink' },
        { id: 'h1', type: 'half' },
        { id: 'h2', type: 'half' },
      ],
      nets: [
        {
          id: 'vdd',
          voltage: 3.3,
          pins: [
            { instance: 'drv', pin: 'vdd' },
            { instance: 'h1', pin: 'vdd' },
            { instance: 'h2', pin: 'vdd' },
          ],
        },
        { id: 'vss', voltage: 0, pins: [{ instance: 'drv', pin: 'vss' }] },
        {
          id: 'acyclic_net',
          pins: [
            { instance: 'drv', pin: 'acyclicOut' },
            { instance: 'sink', pin: 'inPin' },
          ],
        },
        {
          id: 'loop_a',
          pins: [
            { instance: 'drv', pin: 'loopStim' },
            { instance: 'h1', pin: 'rx' },
            { instance: 'h2', pin: 'tx' },
          ],
        },
        {
          id: 'loop_b',
          pins: [
            { instance: 'h1', pin: 'tx' },
            { instance: 'h2', pin: 'rx' },
          ],
        },
      ],
    };

    const off = createBoard(lib, desc, { execution: 'throughput', boardFusion: false });
    const on = createBoard(lib, desc, { execution: 'throughput', boardFusion: true });

    off.runUntil(10);
    on.runUntil(10);

    const report = fusionReport(on);
    expect(new Set(report.cyclicNets)).toEqual(new Set(['loop_a', 'loop_b']));
    expect(report.fusedSyncNets).toBe(1);
    expect(report.fusedSyncDispatches).toBeGreaterThan(0);

    const [, offSink, offH1, offH2] = (off as unknown as { instances: readonly Instance[] })
      .instances;
    const [, onSink, onH1, onH2] = (on as unknown as { instances: readonly Instance[] }).instances;
    expect(onSink!.states.get('edges')).toBe(offSink!.states.get('edges'));
    expect(onH1!.states.get('hops')).toBe(offH1!.states.get('hops'));
    expect(onH2!.states.get('hops')).toBe(offH2!.states.get('hops'));

    off.dispose();
    on.dispose();
  });

  it('falls back to wake async on-processes at exact time and attributes faults to the target device', () => {
    const drv = createDeviceBuilder({ name: 'FaultOrWakeDriver' });
    drv.memory({ name: 'code', length: 16 });
    drv.state({ name: 'pc', type: types.number, initial: 0 });
    drv.pin({ name: 'vdd' });
    drv.pin({ name: 'vss' });
    drv.pin({ name: 'sig', low: 0.8, high: 2.0 });

    const translate: JitTranslate = ({ pc }, block) => {
      if (pc === 0) {
        block.instruction({ pc: 0, nextPc: 1 }, (b) => {
          b.writeIntent(
            'sig',
            b.combineIntents(b.resistor(b.pin('vss'), b.constant(types.number, 25))),
          );
          b.elapse(3);
        });
      } else {
        block.instruction({ pc: 1, nextPc: 0 }, (b) => {
          b.writeIntent(
            'sig',
            b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 25))),
          );
          b.elapse(3);
        });
      }
      return block.finish();
    };

    const worker = createDeviceBuilder({ name: 'WakeWorker' });
    worker.pin({ name: 'sig', low: 0.8, high: 2.0 });
    worker.state({ name: 'flag', type: types.bool, initial: false });
    worker.state({ name: 'wakes', type: types.number, initial: 0 });
    worker.state({ name: 'wokenAt', type: types.number, initial: -1 });
    worker.reaction(
      {
        name: 'latchWake',
        sourcePath: ['sig', 'sample', 'level'],
        sourceType: types.logic,
        previous: 'previous',
        current: 'current',
        captures: [],
      },
      {},
      (b, bindings) => {
        b.if(
          b.and(b.equal(types.logic, bindings.previous, types.logic.members.low), (rhs) =>
            rhs.equal(types.logic, bindings.current, types.logic.members.high),
          ),
          (t) => {
            t.writeState('flag', t.constant(types.bool, true));
          },
        );
      },
    );
    worker.on({ name: 'onFlag', sourcePath: ['flag'] }, (b) => {
      b.if(b.readState('flag', types.bool), (t) => {
        t.writeState(
          'wakes',
          t.add(t.readState('wakes', types.number), t.constant(types.number, 1)),
        );
        t.writeState('wokenAt', t.now());
      });
    });

    const drvModel = drv.finish();
    const wakeLib = createDeviceLibrary([
      {
        id: 'drv',
        model: drvModel,
        create: (ctx) => {
          const reg = ctx.attachJit({ entry: 'cpu', code: 'code', pc: 'pc', translate });
          return { sync() {}, dispose: () => reg.dispose() };
        },
      },
      { id: 'worker', model: worker.finish(), create: () => ({ sync() {}, dispose() {} }) },
    ]);
    const wakeDesc = {
      instances: [
        { id: 'mcu', type: 'drv' },
        { id: 'worker-dev', type: 'worker' },
      ],
      nets: [
        { id: 'vdd', voltage: 3.3, pins: [{ instance: 'mcu', pin: 'vdd' }] },
        { id: 'vss', voltage: 0, pins: [{ instance: 'mcu', pin: 'vss' }] },
        {
          id: 'sig',
          pins: [
            { instance: 'mcu', pin: 'sig' },
            { instance: 'worker-dev', pin: 'sig' },
          ],
        },
      ],
    };

    const offWake = createBoard(wakeLib, wakeDesc, { execution: 'throughput', boardFusion: false });
    const onWake = createBoard(wakeLib, wakeDesc, { execution: 'throughput', boardFusion: true });
    offWake.runUntil(8);
    onWake.runUntil(8);
    const [, offW] = (offWake as unknown as { instances: readonly Instance[] }).instances;
    const [, onW] = (onWake as unknown as { instances: readonly Instance[] }).instances;
    expect(onW!.states.get('wakes')).toBe(offW!.states.get('wakes'));
    expect(onW!.states.get('wokenAt')).toBe(offW!.states.get('wokenAt'));
    expect(onW!.states.get('wakes')).toBe(1);
    expect(onW!.states.get('wokenAt')).toBe(3);
    offWake.dispose();
    onWake.dispose();

    // Fault inside fused reaction must attribute SimulationError.instanceId to the target device.
    const faulty = createDeviceBuilder({ name: 'FaultyTarget' });
    faulty.pin({ name: 'sig', low: 0.8, high: 2.0 });
    faulty.reaction(
      {
        name: 'boom',
        sourcePath: ['sig', 'sample', 'level'],
        sourceType: types.logic,
        previous: 'previous',
        current: 'current',
        captures: [],
      },
      {},
      (b, bindings) => {
        b.if(b.equal(types.logic, bindings.current, types.logic.members.high), (t) => {
          t.assert(t.constant(types.bool, false));
        });
      },
    );

    const faultLib = createDeviceLibrary([
      {
        id: 'drv',
        model: drvModel,
        create: (ctx) => {
          const reg = ctx.attachJit({ entry: 'cpu', code: 'code', pc: 'pc', translate });
          return { sync() {}, dispose: () => reg.dispose() };
        },
      },
      { id: 'faulty', model: faulty.finish(), create: () => ({ sync() {}, dispose() {} }) },
    ]);
    const faultBoard = createBoard(
      faultLib,
      {
        instances: [
          { id: 'mcu', type: 'drv' },
          { id: 'faulty-dev', type: 'faulty' },
        ],
        nets: [
          { id: 'vdd', voltage: 3.3, pins: [{ instance: 'mcu', pin: 'vdd' }] },
          { id: 'vss', voltage: 0, pins: [{ instance: 'mcu', pin: 'vss' }] },
          {
            id: 'sig',
            pins: [
              { instance: 'mcu', pin: 'sig' },
              { instance: 'faulty-dev', pin: 'sig' },
            ],
          },
        ],
      },
      { execution: 'throughput', boardFusion: true },
    );
    let caught: unknown;
    try {
      faultBoard.runUntil(8);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SimulationError);
    expect((caught as SimulationError).diagnostic.instanceId).toBe('faulty-dev');
    faultBoard.dispose();
  });

  it('coalesces multi-pin derived observation chains atomically within one fused wave', () => {
    const drv = createDeviceBuilder({ name: 'AtomicTwoPinDriver' });
    drv.memory({ name: 'code', length: 16 });
    drv.state({ name: 'pc', type: types.number, initial: 0 });
    drv.pin({ name: 'vdd' });
    drv.pin({ name: 'vss' });
    drv.pin({ name: 'a', low: 0.8, high: 2.0 });
    drv.pin({ name: 'b', low: 0.8, high: 2.0 });

    const translate: JitTranslate = ({ pc }, block) => {
      if (pc === 0) {
        block.instruction({ pc: 0, nextPc: 1 }, (b) => {
          b.writeIntent(
            'a',
            b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 25))),
          );
          b.writeIntent(
            'b',
            b.combineIntents(b.resistor(b.pin('vss'), b.constant(types.number, 25))),
          );
          b.elapse(1);
        });
      } else if (pc === 1) {
        block.instruction({ pc: 1, nextPc: 2 }, (b) => {
          b.writeIntent(
            'a',
            b.combineIntents(b.resistor(b.pin('vss'), b.constant(types.number, 25))),
          );
          b.writeIntent(
            'b',
            b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 25))),
          );
          b.elapse(1);
        });
      } else {
        block.instruction({ pc: 2, nextPc: 0 }, (b) => {
          b.writeIntent(
            'a',
            b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 25))),
          );
          b.writeIntent(
            'b',
            b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 25))),
          );
          b.elapse(1);
        });
      }
      return block.finish();
    };

    const consumer = createDeviceBuilder({ name: 'TwoPinConsumer' });
    consumer.pin({ name: 'a', low: 0.8, high: 2.0 });
    consumer.pin({ name: 'b', low: 0.8, high: 2.0 });
    consumer.state({ name: 'changes', type: types.number, initial: 0 });
    consumer.state({ name: 'xorHighCount', type: types.number, initial: 0 });
    consumer.derived({ name: 'oneHigh', type: types.bool }, (b) => {
      b.returnValue(
        b.notEqual(
          types.bool,
          b.equal(types.logic, b.field(b.readSample('a'), 'level'), types.logic.members.high),
          b.equal(types.logic, b.field(b.readSample('b'), 'level'), types.logic.members.high),
        ),
      );
    });
    consumer.reaction(
      {
        name: 'onOneHigh',
        sourcePath: ['oneHigh'],
        sourceType: types.bool,
        previous: 'previous',
        current: 'current',
        captures: [],
      },
      {},
      (b, bindings) => {
        b.writeState('changes', b.add(b.readState('changes', types.number), tConst(b, 1)));
        b.if(bindings.current, (t) => {
          t.writeState(
            'xorHighCount',
            t.add(t.readState('xorHighCount', types.number), t.constant(types.number, 1)),
          );
        });
      },
    );
    function tConst(b: Parameters<Parameters<typeof consumer.reaction>[2]>[0], v: number) {
      return b.constant(types.number, v);
    }

    const lib = createDeviceLibrary([
      {
        id: 'drv',
        model: drv.finish(),
        create: (ctx) => {
          const reg = ctx.attachJit({ entry: 'cpu', code: 'code', pc: 'pc', translate });
          return { sync() {}, dispose: () => reg.dispose() };
        },
      },
      { id: 'consumer', model: consumer.finish(), create: () => ({ sync() {}, dispose() {} }) },
    ]);
    const desc = {
      instances: [
        { id: 'drv', type: 'drv' },
        { id: 'con', type: 'consumer' },
      ],
      nets: [
        { id: 'vdd', voltage: 3.3, pins: [{ instance: 'drv', pin: 'vdd' }] },
        { id: 'vss', voltage: 0, pins: [{ instance: 'drv', pin: 'vss' }] },
        {
          id: 'wire_a',
          pins: [
            { instance: 'drv', pin: 'a' },
            { instance: 'con', pin: 'a' },
          ],
        },
        {
          id: 'wire_b',
          pins: [
            { instance: 'drv', pin: 'b' },
            { instance: 'con', pin: 'b' },
          ],
        },
      ],
    };

    const off = createBoard(lib, desc, { execution: 'throughput', boardFusion: false });
    const on = createBoard(lib, desc, { execution: 'throughput', boardFusion: true });
    off.runUntil(12);
    on.runUntil(12);

    const [, offCon] = (off as unknown as { instances: readonly Instance[] }).instances;
    const [, onCon] = (on as unknown as { instances: readonly Instance[] }).instances;
    expect(onCon!.states.get('changes')).toBe(offCon!.states.get('changes'));
    expect(onCon!.states.get('xorHighCount')).toBe(offCon!.states.get('xorHighCount'));
    expect(fusionReport(on).fusedSyncNets).toBe(2);
    // Step 0 -> Step 1 flips both A and B simultaneously (xor stays true, 0 bogus false->true transitions!).
    // Over 12 ticks: t=0 true (from false), t=2 false, t=3 true, t=5 false, t=6 true, t=8 false, t=9 true, t=11 false -> 8 changes.
    expect(onCon!.states.get('changes')).toBe(8);

    off.dispose();
    on.dispose();
  });

  it('skips single-write edge-guarded transitions directly in writePinIntent and guards same-instruction double-write glitches', () => {
    const drv = createDeviceBuilder({ name: 'EdgeGlitchDriver' });
    drv.memory({ name: 'code', length: 16 });
    drv.state({ name: 'pc', type: types.number, initial: 0 });
    drv.state({ name: 'driveHigh', type: types.bool, initial: false });
    drv.pin({ name: 'vdd' });
    drv.pin({ name: 'vss' });
    drv.pin({ name: 'wr', low: 0.8, high: 2.0 });

    const translate: JitTranslate = ({ pc }, block) => {
      if (pc === 0) {
        // Initial setup: drive wr low -> pc=1
        block.instruction({ pc: 0, nextPc: 1 }, (b) => {
          b.writeIntent(
            'wr',
            b.combineIntents(b.resistor(b.pin('vss'), b.constant(types.number, 25))),
          );
          b.elapse(1);
        });
      } else if (pc === 1) {
        // Mutually-exclusive if/else branch writing `wr` once -> singleWrite=true; flip driveHigh.
        block.instruction({ pc: 1, nextPc: 2 }, (b) => {
          const next = b.not(b.readState('driveHigh', types.bool));
          b.writeState('driveHigh', next);
          b.if(
            next,
            (y) =>
              y.writeIntent(
                'wr',
                y.combineIntents(y.resistor(y.pin('vdd'), y.constant(types.number, 25))),
              ),
            (n) =>
              n.writeIntent(
                'wr',
                n.combineIntents(n.resistor(n.pin('vss'), n.constant(types.number, 25))),
              ),
          );
          b.elapse(1);
        });
      } else if (pc === 2) {
        // Falling edge via single write -> wr goes high -> low and skips pauseInline/checkpoint.
        block.instruction({ pc: 2, nextPc: 3 }, (b) => {
          b.writeState('driveHigh', b.constant(types.bool, false));
          b.writeIntent(
            'wr',
            b.combineIntents(b.resistor(b.pin('vss'), b.constant(types.number, 25))),
          );
          b.elapse(1);
        });
      } else {
        // Same-instruction double-write (`wr` low -> high): only the final settled `high` is visible at elapse.
        block.instruction({ pc: 3, nextPc: 3 }, (b) => {
          b.writeIntent(
            'wr',
            b.combineIntents(b.resistor(b.pin('vss'), b.constant(types.number, 25))),
          );
          b.writeIntent(
            'wr',
            b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 25))),
          );
          b.elapse(1);
        });
      }
      return block.finish();
    };

    const sink = createDeviceBuilder({ name: 'EdgeGlitchSink' });
    sink.pin({ name: 'wr', low: 0.8, high: 2.0 });
    sink.state({ name: 'rises', type: types.number, initial: 0 });
    sink.reaction(
      {
        name: 'onRise',
        sourcePath: ['wr', 'sample', 'level'],
        sourceType: types.logic,
        previous: 'previous',
        current: 'current',
        captures: [],
      },
      {},
      (b, bindings) => {
        b.if(
          b.and(b.equal(types.logic, bindings.previous, types.logic.members.low), (rhs) =>
            rhs.equal(types.logic, bindings.current, types.logic.members.high),
          ),
          (t) => {
            t.writeState(
              'rises',
              t.add(t.readState('rises', types.number), t.constant(types.number, 1)),
            );
          },
        );
      },
    );

    const lib = createDeviceLibrary([
      {
        id: 'drv',
        model: drv.finish(),
        create: (ctx) => {
          const reg = ctx.attachJit({ entry: 'cpu', code: 'code', pc: 'pc', translate });
          return { sync() {}, dispose: () => reg.dispose() };
        },
      },
      { id: 'sink', model: sink.finish(), create: () => ({ sync() {}, dispose() {} }) },
    ]);
    const desc = {
      instances: [
        { id: 'drv', type: 'drv' },
        { id: 'sink', type: 'sink' },
      ],
      nets: [
        { id: 'vdd', voltage: 3.3, pins: [{ instance: 'drv', pin: 'vdd' }] },
        { id: 'vss', voltage: 0, pins: [{ instance: 'drv', pin: 'vss' }] },
        {
          id: 'wr_net',
          pins: [
            { instance: 'drv', pin: 'wr' },
            { instance: 'sink', pin: 'wr' },
          ],
        },
      ],
    };

    const off = createBoard(lib, desc, { execution: 'throughput', boardFusion: false });
    const on = createBoard(lib, desc, { execution: 'throughput', boardFusion: true });

    // Run past double-write at t=3..6: t=0 wr=low, t=1 wr=high (+1 rise), t=2 wr=low (+1 skip),
    // t=3..6 pc=3 double-writes (low then high): settles to high immediately on t=3 (+1 rise), then unchanged at t=4,5!
    off.runUntil(6);
    on.runUntil(6);
    const [, offSink] = (off as unknown as { instances: readonly Instance[] }).instances;
    const [, onSink] = (on as unknown as { instances: readonly Instance[] }).instances;
    expect(onSink!.states.get('rises')).toBe(offSink!.states.get('rises'));
    expect(onSink!.states.get('rises')).toBe(2);

    const report = fusionReport(on);
    expect(report.fusedEdgeSkips).toBeGreaterThanOrEqual(2);
    expect(report.fusedSyncDispatches).toBeGreaterThanOrEqual(4);

    off.dispose();
    on.dispose();
  });

  it('executes synchronous reactions via directResources (state/memory/pin) and still wakes state observers', () => {
    const drv = createDeviceBuilder({ name: 'SyncDirectDriver' });
    drv.memory({ name: 'code', length: 16 });
    drv.state({ name: 'pc', type: types.number, initial: 0 });
    drv.pin({ name: 'vdd' });
    drv.pin({ name: 'vss' });
    drv.pin({ name: 'clk', low: 0.8, high: 2.0 });
    drv.pin({ name: 'data', low: 0.8, high: 2.0 });

    const translate: JitTranslate = ({ pc }, block) => {
      if (pc === 0) {
        block.instruction({ pc: 0, nextPc: 1 }, (b) => {
          b.writeIntent(
            'clk',
            b.combineIntents(b.resistor(b.pin('vss'), b.constant(types.number, 25))),
          );
          b.writeIntent(
            'data',
            b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 25))),
          );
          b.elapse(2);
        });
      } else if (pc === 1) {
        block.instruction({ pc: 1, nextPc: 2 }, (b) => {
          b.writeIntent(
            'clk',
            b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 25))),
          );
          b.elapse(2);
        });
      } else if (pc === 2) {
        block.instruction({ pc: 2, nextPc: 3 }, (b) => {
          b.writeIntent(
            'clk',
            b.combineIntents(b.resistor(b.pin('vss'), b.constant(types.number, 25))),
          );
          b.writeIntent(
            'data',
            b.combineIntents(b.resistor(b.pin('vss'), b.constant(types.number, 25))),
          );
          b.elapse(2);
        });
      } else {
        block.instruction({ pc: 3, nextPc: 0 }, (b) => {
          b.writeIntent(
            'clk',
            b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 25))),
          );
          b.elapse(2);
        });
      }
      return block.finish();
    };

    const dev = createDeviceBuilder({ name: 'SyncDirectTarget' });
    dev.pin({ name: 'clk', low: 0.8, high: 2.0 });
    dev.pin({ name: 'data', low: 0.8, high: 2.0 });
    dev.state({ name: 'count', type: types.number, initial: 0 });
    dev.state({ name: 'wakeCount', type: types.number, initial: 0 });
    dev.state({ name: 'trigger', type: types.bool, initial: false });
    dev.memory({ name: 'buf', length: 8 });
    dev.reaction(
      {
        name: 'onClk',
        sourcePath: ['clk', 'sample', 'level'],
        sourceType: types.logic,
        previous: 'previous',
        current: 'current',
        captures: [],
      },
      {},
      (b, bindings) => {
        b.if(
          b.and(b.equal(types.logic, bindings.previous, types.logic.members.low), (rhs) =>
            rhs.equal(types.logic, bindings.current, types.logic.members.high),
          ),
          (t) => {
            const idx = t.readState('count', types.number);
            const bit = t.select(
              types.number,
              t.equal(
                types.logic,
                t.field(t.readSample('data'), 'level'),
                types.logic.members.high,
              ),
              (y) => y.constant(types.number, 0xaa55),
              (n) => n.constant(types.number, 0x1234),
            );
            t.store16le('buf', t.multiply(idx, t.constant(types.number, 2)), bit);
            t.writeState('count', t.add(idx, t.constant(types.number, 1)));
            t.writeState('trigger', t.equal(types.number, idx, t.constant(types.number, 1)));
          },
        );
      },
    );
    dev.on({ name: 'onTrigger', sourcePath: ['trigger'] }, (b) => {
      b.if(b.readState('trigger', types.bool), (t) => {
        t.writeState(
          'wakeCount',
          t.add(t.readState('wakeCount', types.number), t.constant(types.number, 1)),
        );
      });
    });

    const lib = createDeviceLibrary([
      {
        id: 'drv',
        model: drv.finish(),
        create: (ctx) => {
          const reg = ctx.attachJit({ entry: 'cpu', code: 'code', pc: 'pc', translate });
          return { sync() {}, dispose: () => reg.dispose() };
        },
      },
      { id: 'dev', model: dev.finish(), create: () => ({ sync() {}, dispose() {} }) },
    ]);
    const desc = {
      instances: [
        { id: 'drv', type: 'drv' },
        { id: 'dev', type: 'dev' },
      ],
      nets: [
        { id: 'vdd', voltage: 3.3, pins: [{ instance: 'drv', pin: 'vdd' }] },
        { id: 'vss', voltage: 0, pins: [{ instance: 'drv', pin: 'vss' }] },
        {
          id: 'clk_net',
          pins: [
            { instance: 'drv', pin: 'clk' },
            { instance: 'dev', pin: 'clk' },
          ],
        },
        {
          id: 'data_net',
          pins: [
            { instance: 'drv', pin: 'data' },
            { instance: 'dev', pin: 'data' },
          ],
        },
      ],
    };

    const off = createBoard(lib, desc, { execution: 'throughput', boardFusion: false });
    const on = createBoard(lib, desc, { execution: 'throughput', boardFusion: true });
    off.runUntil(8);
    on.runUntil(8);

    const [, offDev] = (off as unknown as { instances: readonly Instance[] }).instances;
    const [, onDev] = (on as unknown as { instances: readonly Instance[] }).instances;
    expect(onDev!.states.get('count')).toBe(offDev!.states.get('count'));
    expect(onDev!.states.get('wakeCount')).toBe(offDev!.states.get('wakeCount'));
    expect(onDev!.states.get('count')).toBe(2);
    expect(onDev!.states.get('wakeCount')).toBe(1);
    expect(Array.from(onDev!.memories.get('buf')!)).toEqual(
      Array.from(offDev!.memories.get('buf')!),
    );

    off.dispose();
    on.dispose();
  });

  it('invalidates single-write staged fused samples when the same pin is written again before elapse', () => {
    const drv = createDeviceBuilder({ name: 'MultiWriteClkDriver' });
    drv.memory({ name: 'code', length: 32 });
    drv.state({ name: 'pc', type: types.number, initial: 0 });
    drv.pin({ name: 'vdd' });
    drv.pin({ name: 'vss' });
    drv.pin({ name: 'clk', low: 0.8, high: 2.0 });

    const translate: JitTranslate = ({ pc }, block) => {
      if (pc === 0) {
        block.instruction({ pc: 0, nextPc: 1 }, (b) => {
          b.writeIntent(
            'clk',
            b.combineIntents(b.resistor(b.pin('vss'), b.constant(types.number, 25))),
          );
          b.elapse(2);
        });
      } else {
        // First writeIntent drives clk HIGH (single-write edge candidate), then a second
        // writeIntent overwrites clk back LOW before elapse(2): the rising edge must not fire.
        block.instruction({ pc: 1, nextPc: 0 }, (b) => {
          b.writeIntent(
            'clk',
            b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 25))),
          );
          b.writeIntent(
            'clk',
            b.combineIntents(b.resistor(b.pin('vss'), b.constant(types.number, 25))),
          );
          b.elapse(2);
        });
      }
      return block.finish();
    };

    const dev = createDeviceBuilder({ name: 'MultiWriteSyncTarget' });
    dev.pin({ name: 'clk', low: 0.8, high: 2.0 });
    dev.state({ name: 'edges', type: types.number, initial: 0 });
    dev.reaction(
      {
        name: 'onClkRise',
        sourcePath: ['clk', 'sample', 'level'],
        sourceType: types.logic,
        previous: 'previous',
        current: 'current',
        captures: [],
      },
      {},
      (b, bindings) => {
        b.if(
          b.and(b.equal(types.logic, bindings.previous, types.logic.members.low), (rhs) =>
            rhs.equal(types.logic, bindings.current, types.logic.members.high),
          ),
          (t) => {
            t.writeState(
              'edges',
              t.add(t.readState('edges', types.number), t.constant(types.number, 1)),
            );
          },
        );
      },
    );

    const lib = createDeviceLibrary([
      {
        id: 'drv',
        model: drv.finish(),
        create: (ctx) => {
          const reg = ctx.attachJit({ entry: 'cpu', code: 'code', pc: 'pc', translate });
          return { sync() {}, dispose: () => reg.dispose() };
        },
      },
      { id: 'dev', model: dev.finish(), create: () => ({ sync() {}, dispose() {} }) },
    ]);
    const desc = {
      instances: [
        { id: 'drv', type: 'drv' },
        { id: 'dev', type: 'dev' },
      ],
      nets: [
        { id: 'vdd', voltage: 3.3, pins: [{ instance: 'drv', pin: 'vdd' }] },
        { id: 'vss', voltage: 0, pins: [{ instance: 'drv', pin: 'vss' }] },
        {
          id: 'clk_net',
          pins: [
            { instance: 'drv', pin: 'clk' },
            { instance: 'dev', pin: 'clk' },
          ],
        },
      ],
    };

    const off = createBoard(lib, desc, { execution: 'throughput', boardFusion: false });
    const on = createBoard(lib, desc, { execution: 'throughput', boardFusion: true });
    off.runUntil(8);
    on.runUntil(8);

    const [, offDev] = (off as unknown as { instances: readonly Instance[] }).instances;
    const [, onDev] = (on as unknown as { instances: readonly Instance[] }).instances;
    expect(offDev!.states.get('edges')).toBe(0);
    expect(onDev!.states.get('edges')).toBe(0);

    off.dispose();
    on.dispose();
  });

  it('validates BoardOptions.wasmShards and matches boardFusion results', () => {
    const mcu = createDeviceBuilder({ name: 'WasmMcu' });
    mcu.state({ name: 'pc', type: types.number, initial: 0 });
    mcu.state({ name: 'cnt', type: types.number, initial: 0 });
    mcu.state({ name: 'bit', type: types.bool, initial: false });
    mcu.memory({ name: 'code', length: 16 });
    mcu.pin({ name: 'clk', low: 0.8, high: 2.0 });
    mcu.pin({ name: 'vdd' });
    mcu.pin({ name: 'vss' });

    const dev = createDeviceBuilder({ name: 'WasmDev' });
    dev.state({ name: 'edges', type: types.number, initial: 0 });
    dev.pin({ name: 'clk', low: 0.8, high: 2.0 });
    dev.reaction(
      {
        name: 'onClkRise',
        sourcePath: ['clk', 'sample', 'level'],
        sourceType: types.logic,
        previous: 'previous',
        current: 'current',
        captures: [],
      },
      {},
      (b, bindings) => {
        b.if(
          b.and(b.equal(types.logic, bindings.previous, types.logic.members.low), (rhs) =>
            rhs.equal(types.logic, bindings.current, types.logic.members.high),
          ),
          (t) => {
            t.writeState(
              'edges',
              t.add(t.readState('edges', types.number), t.constant(types.number, 1)),
            );
          },
        );
      },
    );

    const translate: JitTranslate = ({ pc }, block) => {
      if (pc === 0) {
        block.instruction({ pc: 0, nextPc: 1 }, (b) => {
          const bit = b.readState('bit', types.bool);
          const nextBit = b.not(bit);
          b.writeState('bit', nextBit);
          const out = b.select(
            types.intent,
            nextBit,
            (y) => y.combineIntents(y.resistor(y.pin('vdd'), y.constant(types.number, 25))),
            (n) => n.combineIntents(n.resistor(n.pin('vss'), n.constant(types.number, 25))),
          );
          b.writeIntent('clk', out);
          b.elapse(10);
        });
      } else {
        block.instruction({ pc: 1, nextPc: 0 }, (b) => {
          b.writeState('cnt', b.add(b.readState('cnt', types.number), b.constant(types.number, 1)));
          b.elapse(10);
        });
      }
      return block.finish();
    };

    const lib = createDeviceLibrary([
      {
        id: 'mcu',
        model: mcu.finish(),
        create: (ctx) => {
          const reg = ctx.attachJit({ entry: 'cpu', code: 'code', pc: 'pc', translate });
          return { sync() {}, dispose: () => reg.dispose() };
        },
      },
      { id: 'dev', model: dev.finish(), create: () => ({ sync() {}, dispose() {} }) },
    ]);
    const desc = {
      instances: [
        { id: 'mcu', type: 'mcu' },
        { id: 'dev', type: 'dev' },
      ],
      nets: [
        { id: 'vdd', voltage: 3.3, pins: [{ instance: 'mcu', pin: 'vdd' }] },
        { id: 'vss', voltage: 0, pins: [{ instance: 'mcu', pin: 'vss' }] },
        {
          id: 'clk',
          pins: [
            { instance: 'mcu', pin: 'clk' },
            { instance: 'dev', pin: 'clk' },
          ],
        },
      ],
    };

    expect(() => createBoard(lib, desc, { wasmShards: 'yes' as unknown as boolean })).toThrowError(
      SimulationError,
    );

    const jsBoard = createBoard(lib, desc, {
      execution: 'throughput',
      boardFusion: true,
      wasmShards: false,
    });
    const wasmBoard = createBoard(lib, desc, {
      execution: 'throughput',
      boardFusion: true,
      wasmShards: true,
    });
    expect((jsBoard as unknown as { wasmShards: boolean }).wasmShards).toBe(false);
    expect((wasmBoard as unknown as { wasmShards: boolean }).wasmShards).toBe(true);

    jsBoard.runUntil(200);
    wasmBoard.runUntil(200);

    const [jsMcu, jsDev] = (jsBoard as unknown as { instances: readonly Instance[] }).instances;
    const [wMcu, wDev] = (wasmBoard as unknown as { instances: readonly Instance[] }).instances;
    expect(wMcu!.states.get('cnt')).toBe(jsMcu!.states.get('cnt'));
    expect(wDev!.states.get('edges')).toBe(jsDev!.states.get('edges'));
    expect(wDev!.states.get('edges')).toBeGreaterThan(0);

    jsBoard.dispose();
    wasmBoard.dispose();
  });

  it('issue #430: transitively promotes coupled dead nets (IR/J2 jumper scenario) on JIT pin read', () => {
    const makeIr = (name: string, driveAt: number, releaseAt: number) => {
      const ir = createDeviceBuilder({ name });
      ir.pin({ name: 'vdd' });
      ir.pin({ name: 'vss' });
      ir.pin({ name: 'out', low: 0.8, high: 2.0 });
      ir.start((b) => {
        b.writeIntent(
          'out',
          b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 10_000))),
        );
        b.wait(driveAt);
        b.writeIntent(
          'out',
          b.combineIntents(b.resistor(b.pin('vss'), b.constant(types.number, 25))),
        );
        b.wait(releaseAt);
        b.writeIntent(
          'out',
          b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 10_000))),
        );
      });
      return ir.finish();
    };

    const jumper = createDeviceBuilder({ name: 'JumperJ2' });
    jumper.pin({ name: 'p1' });
    jumper.pin({ name: 'p2' });
    jumper.pin({ name: 'p6' });
    jumper.start((b) => {
      b.writeIntent('p1', b.combineIntents(b.resistor(b.pin('p2'), b.constant(types.number, 1))));
      b.wait(12);
      b.writeIntent('p1', b.combineIntents(b.resistor(b.pin('p6'), b.constant(types.number, 1))));
    });

    const mcu = createDeviceBuilder({ name: 'McuIrJ2' });
    mcu.memory({ name: 'code', length: 16 });
    mcu.state({ name: 'pc', type: types.number, initial: 0 });
    mcu.state({ name: 'at8', type: types.number, initial: -1 });
    mcu.state({ name: 'at10', type: types.number, initial: -1 });
    mcu.state({ name: 'at16', type: types.number, initial: -1 });
    mcu.pin({ name: 'vdd' });
    mcu.pin({ name: 'vss' });
    mcu.pin({ name: 'p1_1', low: 0.8, high: 2.0 });
    mcu.start((b) => {
      b.writeIntent(
        'p1_1',
        b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 10_000))),
      );
    });

    const translate: JitTranslate = ({ pc }, block) => {
      const recordSample = (
        b: Parameters<Parameters<typeof block.instruction>[1]>[0],
        stateName: string,
      ) => {
        const s = b.readSample('p1_1');
        b.writeState(
          stateName,
          b.select(
            types.number,
            b.equal(
              types.logic,
              b.field(s, 'level'),
              b.constant(types.logic, types.logic.members.low),
            ),
            (y) => y.constant(types.number, 0),
            (n) => n.constant(types.number, 1),
          ),
        );
      };
      if (pc === 0) {
        block.instruction({ pc: 0, nextPc: 1 }, (b) => {
          // Wait past u11's driveAt=5 while P11, N_B1, N_B2 are still dead.
          b.elapse(8);
        });
      } else if (pc === 1) {
        block.instruction({ pc: 1, nextPc: 2 }, (b) => {
          recordSample(b, 'at8');
          b.elapse(3);
        });
      } else if (pc === 2) {
        block.instruction({ pc: 2, nextPc: 3 }, (b) => {
          recordSample(b, 'at10');
          b.elapse(5);
        });
      } else {
        block.instruction({ pc: 3, nextPc: 3 }, (b) => {
          recordSample(b, 'at16');
          b.elapse(4);
        });
      }
      return block.finish();
    };

    const lib = createDeviceLibrary([
      {
        id: 'ir11',
        model: makeIr('IrReceiver11', 5, 5),
        create: () => ({ sync() {}, dispose() {} }),
      },
      {
        id: 'ir20',
        model: makeIr('IrReceiver20', 14, 100),
        create: () => ({ sync() {}, dispose() {} }),
      },
      { id: 'jumper', model: jumper.finish(), create: () => ({ sync() {}, dispose() {} }) },
      {
        id: 'mcu',
        model: mcu.finish(),
        create: (ctx) => {
          const reg = ctx.attachJit({ entry: 'cpu', code: 'code', pc: 'pc', translate });
          return { sync() {}, dispose: () => reg.dispose() };
        },
      },
    ]);

    const desc = {
      instances: [
        { id: 'mcu', type: 'mcu' },
        { id: 'j2', type: 'jumper' },
        { id: 'u11', type: 'ir11' },
        { id: 'u20', type: 'ir20' },
      ],
      nets: [
        {
          id: 'vdd',
          voltage: 3.3,
          pins: [
            { instance: 'mcu', pin: 'vdd' },
            { instance: 'u11', pin: 'vdd' },
            { instance: 'u20', pin: 'vdd' },
          ],
        },
        {
          id: 'vss',
          voltage: 0,
          pins: [
            { instance: 'mcu', pin: 'vss' },
            { instance: 'u11', pin: 'vss' },
            { instance: 'u20', pin: 'vss' },
          ],
        },
        {
          id: 'P11',
          pins: [
            { instance: 'mcu', pin: 'p1_1' },
            { instance: 'j2', pin: 'p1' },
          ],
        },
        {
          id: 'N_B1',
          pins: [
            { instance: 'u11', pin: 'out' },
            { instance: 'j2', pin: 'p2' },
          ],
        },
        {
          id: 'N_B2',
          pins: [
            { instance: 'u20', pin: 'out' },
            { instance: 'j2', pin: 'p6' },
          ],
        },
      ],
    };

    const runWith = (options: { execution: 'throughput' | 'precise'; boardFusion?: boolean }) => {
      const board = createBoard(lib, desc, options);
      try {
        if (options.execution === 'throughput' && options.boardFusion !== false) {
          const initial = fusionReport(board);
          expect(initial.counts.dead).toBe(3);
          expect(initial.nets.find((n) => n.id === 'P11')?.classification).toBe('dead');
          expect(initial.nets.find((n) => n.id === 'N_B1')?.classification).toBe('dead');
          expect(initial.nets.find((n) => n.id === 'N_B2')?.classification).toBe('dead');
        }
        board.runUntil(20);
        const mcuInst = (board as unknown as { instances: readonly Instance[] }).instances[0]!;
        return {
          at8: mcuInst.states.get('at8'),
          at10: mcuInst.states.get('at10'),
          at16: mcuInst.states.get('at16'),
          report: fusionReport(board),
        };
      } finally {
        board.dispose();
      }
    };

    const precise = runWith({ execution: 'precise' });
    const unfused = runWith({ execution: 'throughput', boardFusion: false });
    const fused = runWith({ execution: 'throughput', boardFusion: true });

    expect(precise.at8).toBe(0);
    expect(precise.at10).toBe(1);
    expect(precise.at16).toBe(0);
    expect(unfused.at8).toBe(precise.at8);
    expect(unfused.at10).toBe(precise.at10);
    expect(unfused.at16).toBe(precise.at16);
    expect(fused.at8).toBe(precise.at8);
    expect(fused.at10).toBe(precise.at10);
    expect(fused.at16).toBe(precise.at16);
    expect(fused.report.counts.dead).toBe(0);
    expect(fused.report.promotions).toBe(3);
    expect(fused.report.nets.find((n) => n.id === 'P11')?.classification).toBe('residual');
    expect(fused.report.nets.find((n) => n.id === 'N_B1')?.classification).toBe('residual');
    expect(fused.report.nets.find((n) => n.id === 'N_B2')?.classification).toBe('residual');
  });

  it('issue #430: transitively promotes multi-hop unilateral dead chains (A <- B <- C)', () => {
    const reader = createDeviceBuilder({ name: 'DeadChainReader' });
    reader.memory({ name: 'code', length: 8 });
    reader.state({ name: 'pc', type: types.number, initial: 0 });
    reader.state({ name: 'seenLow', type: types.bool, initial: false });
    reader.pin({ name: 'pA', low: 0.8, high: 2.0 });

    const translate: JitTranslate = ({ pc }, block) => {
      if (pc === 0) {
        block.instruction({ pc: 0, nextPc: 1 }, (b) => {
          b.elapse(5);
        });
      } else {
        block.instruction({ pc: 1, nextPc: 1 }, (b) => {
          b.writeState(
            'seenLow',
            b.equal(
              types.logic,
              b.field(b.readSample('pA'), 'level'),
              b.constant(types.logic, types.logic.members.low),
            ),
          );
          b.elapse(5);
        });
      }
      return block.finish();
    };

    const bridge = createDeviceBuilder({ name: 'UnilateralBridge' });
    bridge.pin({ name: 'from' });
    bridge.pin({ name: 'to' });
    bridge.start((b) => {
      b.writeIntent('from', b.combineIntents(b.resistor(b.pin('to'), b.constant(types.number, 1))));
    });

    const driver = createDeviceBuilder({ name: 'DeadChainDriver' });
    driver.pin({ name: 'vss' });
    driver.pin({ name: 'pC' });
    driver.start((b) => {
      b.wait(2);
      b.writeIntent('pC', b.combineIntents(b.resistor(b.pin('vss'), b.constant(types.number, 25))));
    });

    const lib = createDeviceLibrary([
      {
        id: 'reader',
        model: reader.finish(),
        create: (ctx) => {
          const reg = ctx.attachJit({ entry: 'cpu', code: 'code', pc: 'pc', translate });
          return { sync() {}, dispose: () => reg.dispose() };
        },
      },
      { id: 'bridge', model: bridge.finish(), create: () => ({ sync() {}, dispose() {} }) },
      { id: 'driver', model: driver.finish(), create: () => ({ sync() {}, dispose() {} }) },
    ]);

    const desc = {
      instances: [
        { id: 'r', type: 'reader' },
        { id: 'b1', type: 'bridge' },
        { id: 'b2', type: 'bridge' },
        { id: 'd', type: 'driver' },
      ],
      nets: [
        { id: 'vss', voltage: 0, pins: [{ instance: 'd', pin: 'vss' }] },
        {
          id: 'A',
          pins: [
            { instance: 'r', pin: 'pA' },
            { instance: 'b1', pin: 'to' },
          ],
        },
        {
          id: 'B',
          pins: [
            { instance: 'b1', pin: 'from' },
            { instance: 'b2', pin: 'to' },
          ],
        },
        {
          id: 'C',
          pins: [
            { instance: 'b2', pin: 'from' },
            { instance: 'd', pin: 'pC' },
          ],
        },
      ],
    };

    const board = createBoard(lib, desc, { execution: 'throughput', boardFusion: true });
    expect(fusionReport(board).counts.dead).toBe(3);
    board.runUntil(8);
    const inst = (board as unknown as { instances: readonly Instance[] }).instances[0]!;
    expect(inst.states.get('seenLow')).toBe(true);
    expect(fusionReport(board).counts.dead).toBe(0);
    expect(fusionReport(board).promotions).toBe(3);
    board.dispose();
  });

  it('issue #430: JIT dynamic multi-target write promotes dead targets and demotes switched targets', () => {
    const dut = createDeviceBuilder({ name: 'JitMultiTargetPromote' });
    dut.memory({ name: 'code', length: 8 });
    dut.state({ name: 'pc', type: types.number, initial: 0 });
    dut.state({ name: 'observed', type: types.number, initial: -1 });
    dut.pin({ name: 'vdd' });
    dut.pin({ name: 'vss' });
    dut.pin({ name: 'deadSrc', low: 0.8, high: 2.0 });
    dut.pin({ name: 'deadDst', low: 0.8, high: 2.0 });
    dut.pin({ name: 'switchedDst', low: 0.8, high: 2.0 });
    dut.start((b) => {
      b.writeIntent(
        'deadDst',
        b.combineIntents(b.resistor(b.pin('vss'), b.constant(types.number, 25))),
      );
      b.writeIntent(
        'switchedDst',
        b.combineIntents(b.resistor(b.pin('vdd'), b.constant(types.number, 10_000))),
      );
    });
    dut.reaction(
      {
        name: 'onSwitched',
        sourcePath: ['switchedDst', 'sample', 'level'],
        sourceType: types.logic,
        previous: 'prev',
        current: 'curr',
        captures: [],
      },
      {},
      (b) => {
        const v = b.field(b.readSample('switchedDst'), 'voltage');
        b.if(
          b.isNone(v),
          () => {},
          (t) => {
            t.writeState('observed', t.nonNull(v));
          },
        );
      },
    );

    const translate: JitTranslate = ({ pc }, block) => {
      if (pc === 0) {
        block.instruction({ pc: 0, nextPc: 1 }, (b) => {
          b.elapse(2);
        });
      } else {
        block.instruction({ pc: 1, nextPc: 1 }, (b) => {
          b.writeIntent(
            'deadSrc',
            b.combineIntents(
              b.resistor(b.pin('deadDst'), b.constant(types.number, 10)),
              b.resistor(b.pin('switchedDst'), b.constant(types.number, 10)),
            ),
          );
          b.elapse(2);
        });
      }
      return block.finish();
    };

    const lib = createDeviceLibrary([
      {
        id: 'dut',
        model: dut.finish(),
        create: (ctx) => {
          const reg = ctx.attachJit({ entry: 'cpu', code: 'code', pc: 'pc', translate });
          return { sync() {}, dispose: () => reg.dispose() };
        },
      },
    ]);
    const desc = {
      instances: [{ id: 'u1', type: 'dut' }],
      nets: [
        { id: 'vdd', voltage: 3.3, pins: [{ instance: 'u1', pin: 'vdd' }] },
        { id: 'vss', voltage: 0, pins: [{ instance: 'u1', pin: 'vss' }] },
      ],
    };

    const precise = createBoard(lib, desc, { execution: 'precise' });
    precise.runUntil(6);
    const preciseVal = (
      precise as unknown as { instances: readonly Instance[] }
    ).instances[0]!.states.get('observed') as number;
    precise.dispose();

    const fused = createBoard(lib, desc, { execution: 'throughput', boardFusion: true });
    expect(fusionReport(fused).counts.dead).toBe(2);
    expect(fusionReport(fused).counts.singleNodeSwitched).toBe(1);
    fused.runUntil(6);
    const fusedVal = (
      fused as unknown as { instances: readonly Instance[] }
    ).instances[0]!.states.get('observed') as number;
    expect(fusedVal).toBeCloseTo(preciseVal, 9);
    expect(fusionReport(fused).counts.dead).toBe(0);
    expect(fusionReport(fused).counts.singleNodeSwitched).toBe(0);
    fused.dispose();
  });
});
