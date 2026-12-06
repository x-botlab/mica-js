import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';
import { compileDDL } from '@mica-js/ddl';
import { createDeviceBuilder, types } from '../../device-model/dist/index.js';
import * as sdk from '../dist/index.js';

const source = await readFile(new URL('../src/electrical.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, {
  fileName: 'electrical.ts',
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
  reportDiagnostics: true,
});
assert.equal(compiled.diagnostics?.length ?? 0, 0, 'electrical source must transpile cleanly');
const { createElectricalNetwork } = await import(
  `data:text/javascript;base64,${Buffer.from(compiled.outputText).toString('base64')}`
);

function makePin(id, thresholds = true) {
  return {
    id,
    instance: 'test',
    name: id,
    ...(thresholds ? { low: 0.8, high: 2.0 } : {}),
    intent: [],
    sample: { voltage: null, level: 'unknown', status: 'floating' },
  };
}

test('M1.1: 1-node multi-branch, open-drain + pull-up, strong vs weak contention, and floating release', () => {
  const vcc = makePin('vcc', false);
  const gnd = makePin('gnd', false);
  const bus = makePin('bus', true);
  const pullup = makePin('pullup', false);

  const pins = [vcc, gnd, bus, pullup];
  const nets = [
    { id: 'vcc', pins: [vcc], voltage: 3.3 },
    { id: 'gnd', pins: [gnd], voltage: 0 },
    { id: 'bus', pins: [bus, pullup] },
  ];

  const fastNet = createElectricalNetwork(pins, nets);
  const refPins = pins.map((p) => ({ ...p, intent: [], sample: { ...p.sample } }));
  const refNet = createElectricalNetwork(refPins, [
    { id: 'vcc', pins: [refPins[0]], voltage: 3.3 },
    { id: 'gnd', pins: [refPins[1]], voltage: 0 },
    { id: 'bus', pins: [refPins[2], refPins[3]] },
  ]);

  // Weak pull-up (10k) on pullup pin; bus toggles open-drain low (25 ohm), contention high (25 ohm), high-Z []
  const pullIntent = [{ to: vcc, resistance: 10_000 }];
  pullup.intent = pullIntent;
  refPins[3].intent = [{ to: refPins[0], resistance: 10_000 }];
  fastNet.solve();
  refNet.solve();
  assert.equal(bus.sample.voltage, refPins[2].sample.voltage);

  const sequence = [
    [{ to: gnd, resistance: 25 }], // open-drain low vs 10k pull-up
    [], // release -> pulled up to 3.3V
    [
      { to: gnd, resistance: 100 },
      { to: vcc, resistance: 100 },
    ], // strong contention -> ~1.65V unknown
    [{ to: vcc, resistance: 10 }], // drive high
    [], // release
  ];
  const refSequence = [
    [{ to: refPins[1], resistance: 25 }],
    [],
    [
      { to: refPins[1], resistance: 100 },
      { to: refPins[0], resistance: 100 },
    ],
    [{ to: refPins[0], resistance: 10 }],
    [],
  ];

  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < sequence.length; i++) {
      bus.intent = sequence[i];
      refPins[2].intent = refSequence[i];
      const changedFast = fastNet.solveSlot(2);
      const changedRef = refNet.solve();
      assert.equal(changedFast.length, changedRef.length);
      assert.ok(
        Math.abs((bus.sample.voltage ?? 0) - (refPins[2].sample.voltage ?? 0)) < 1e-12,
        `voltage mismatch at round=${round} step=${i}: ${bus.sample.voltage} vs ${refPins[2].sample.voltage}`,
      );
      assert.equal(bus.sample.level, refPins[2].sample.level);
      assert.equal(bus.sample.status, refPins[2].sample.status);
    }
  }
});

test('M1.1: 2-node GPIO -> 330 ohm -> LED -> GND and disconnected sub-node equivalence', () => {
  const vcc = makePin('vcc', false);
  const gnd = makePin('gnd', false);
  const gpio = makePin('gpio', true);
  const led = makePin('led', true);
  const pins = [vcc, gnd, gpio, led];
  const nets = [
    { id: 'vcc', pins: [vcc], voltage: 3.3 },
    { id: 'gnd', pins: [gnd], voltage: 0 },
    { id: 'n_gpio', pins: [gpio] },
    { id: 'n_led', pins: [led] },
  ];

  const fastNet = createElectricalNetwork(pins, nets);
  const refPins = pins.map((p) => ({ ...p, intent: [], sample: { ...p.sample } }));
  const refNet = createElectricalNetwork(refPins, [
    { id: 'vcc', pins: [refPins[0]], voltage: 3.3 },
    { id: 'gnd', pins: [refPins[1]], voltage: 0 },
    { id: 'n_gpio', pins: [refPins[2]] },
    { id: 'n_led', pins: [refPins[3]] },
  ]);

  // LED has 330 ohm to gpio and 1500 ohm to gnd; gpio switches high/low/floating
  led.intent = [
    { to: gpio, resistance: 330 },
    { to: gnd, resistance: 1500 },
  ];
  refPins[3].intent = [
    { to: refPins[2], resistance: 330 },
    { to: refPins[1], resistance: 1500 },
  ];
  fastNet.solve();
  refNet.solve();

  const states = [
    [{ to: vcc, resistance: 25 }],
    [{ to: gnd, resistance: 25 }],
    [],
    [{ to: vcc, resistance: 25 }],
  ];
  const refStates = [
    [{ to: refPins[0], resistance: 25 }],
    [{ to: refPins[1], resistance: 25 }],
    [],
    [{ to: refPins[0], resistance: 25 }],
  ];

  for (let i = 0; i < states.length; i++) {
    gpio.intent = states[i];
    refPins[2].intent = refStates[i];
    fastNet.solveSlot(2);
    refNet.solve();
    assert.ok(Math.abs(gpio.sample.voltage - refPins[2].sample.voltage) < 1e-12);
    assert.ok(Math.abs(led.sample.voltage - refPins[3].sample.voltage) < 1e-12);
    assert.equal(led.sample.level, refPins[3].sample.level);
  }

  // Also test disconnected sub-node inside a 2-node island (led removes edge to gpio).
  led.intent = [{ to: gnd, resistance: 1500 }];
  refPins[3].intent = [{ to: refPins[1], resistance: 1500 }];
  gpio.intent = [];
  refPins[2].intent = [];
  fastNet.solveSlots([2, 3]);
  refNet.solve();
  assert.equal(gpio.sample.status, 'floating');
  assert.equal(led.sample.voltage, 0);
});

test('M1.1: 3-node coupled resistor network with extreme [0.001, 1e9] ohm scaling and fixed-to-fixed branch', () => {
  const vcc = makePin('vcc', false);
  const gnd = makePin('gnd', false);
  const n0 = makePin('n0', true);
  const n1 = makePin('n1', true);
  const n2 = makePin('n2', true);
  const pins = [vcc, gnd, n0, n1, n2];
  const nets = [
    { id: 'vcc', pins: [vcc], voltage: 5.0 },
    { id: 'gnd', pins: [gnd], voltage: 0 },
    { id: 'n0', pins: [n0] },
    { id: 'n1', pins: [n1] },
    { id: 'n2', pins: [n2] },
  ];

  const fastNet = createElectricalNetwork(pins, nets);
  const refPins = pins.map((p) => ({ ...p, intent: [], sample: { ...p.sample } }));
  const refNet = createElectricalNetwork(refPins, [
    { id: 'vcc', pins: [refPins[0]], voltage: 5.0 },
    { id: 'gnd', pins: [refPins[1]], voltage: 0 },
    { id: 'n0', pins: [refPins[2]] },
    { id: 'n1', pins: [refPins[3]] },
    { id: 'n2', pins: [refPins[4]] },
  ]);

  // Coupled triangle with extreme resistance ratios + external fixed-ref pin touching n0 AND fixed-to-fixed branch
  n0.intent = [
    { to: n1, resistance: 0.001 },
    { to: n2, resistance: 1000 },
  ];
  n1.intent = [
    { to: n2, resistance: 1_000_000_000 },
    { to: gnd, resistance: 10_000 },
  ];
  n2.intent = [{ to: gnd, resistance: 1_000_000 }];
  vcc.intent = [
    { to: n0, resistance: 50 },
    { to: gnd, resistance: 100 }, // fixed-to-fixed branch on external member pin!
  ];

  refPins[2].intent = [
    { to: refPins[3], resistance: 0.001 },
    { to: refPins[4], resistance: 1000 },
  ];
  refPins[3].intent = [
    { to: refPins[4], resistance: 1_000_000_000 },
    { to: refPins[1], resistance: 10_000 },
  ];
  refPins[4].intent = [{ to: refPins[1], resistance: 1_000_000 }];
  refPins[0].intent = [
    { to: refPins[2], resistance: 50 },
    { to: refPins[1], resistance: 100 },
  ];

  fastNet.solve();
  refNet.solve();

  // Switch external pin vcc & n2 to exercise closed-form 3-node solver + LUT
  for (const r of [100, 100_000, 50, 100_000]) {
    vcc.intent = [
      { to: n0, resistance: r },
      { to: gnd, resistance: 100 },
    ];
    refPins[0].intent = [
      { to: refPins[2], resistance: r },
      { to: refPins[1], resistance: 100 },
    ];
    fastNet.solveSlot(0);
    refNet.solve();
    for (const idx of [2, 3, 4]) {
      assert.ok(
        Math.abs(pins[idx].sample.voltage - refPins[idx].sample.voltage) < 1e-9,
        `3-node mismatch at pin ${idx} r=${r}: ${pins[idx].sample.voltage} vs ${refPins[idx].sample.voltage}`,
      );
    }
  }
});

test('M1.1: cross-island dynamic bridge fallback and atomic invalid-resistance rejection', () => {
  const vcc = makePin('vcc', false);
  const gnd = makePin('gnd', false);
  const a = makePin('a', true);
  const b = makePin('b', true);
  const network = createElectricalNetwork(
    [vcc, gnd, a, b],
    [
      { id: 'vcc', pins: [vcc], voltage: 3.3 },
      { id: 'gnd', pins: [gnd], voltage: 0 },
      { id: 'na', pins: [a] },
      { id: 'nb', pins: [b] },
    ],
  );
  a.intent = [{ to: vcc, resistance: 100 }];
  b.intent = [{ to: gnd, resistance: 100 }];
  network.solve();
  assert.equal(a.sample.voltage, 3.3);
  assert.equal(b.sample.voltage, 0);

  // Invalid resistance in batch alongside valid switch must stay atomic
  const prevA = a.sample;
  const prevB = b.sample;
  a.intent = [{ to: gnd, resistance: 100 }];
  b.intent = [{ to: vcc, resistance: Number.NaN }];
  assert.throws(() => network.solveSlots([2, 3]), { code: 'INVALID_ELECTRICAL_PARAMETER' });
  assert.equal(a.sample, prevA);
  assert.equal(b.sample, prevB);

  // Valid cross-island bridge merges a and b cleanly to 1.65V
  a.intent = [
    { to: vcc, resistance: 100 },
    { to: b, resistance: 100 },
  ];
  b.intent = [{ to: gnd, resistance: 100 }];
  network.solveSlots([2, 3]);
  assert.ok(Math.abs(a.sample.voltage - 2.2) < 1e-9);
  assert.ok(Math.abs(b.sample.voltage - 1.1) < 1e-9);
});

test('M1.2: lazy deferral skips unobserved solves, invalidates unsubscribed derived, and flushes on read/subscriber/end', async () => {
  const model = await compileDDL(`device LazyBus {
    pin vcc;
    pin gnd;
    pin data(low: 0.8, high: 2.0) = [resistor(to: gnd, resistance: 25)];
    pin probe(low: 0.8, high: 2.0) = [resistor(to: gnd, resistance: 25)];
    state phase: number = 0;
    state sampled: number = -1;
    derived cachedDataHigh: bool = data.sample.level == Logic.high;
    input channel cmd: number(capacity: 8);
    output channel out: number(capacity: 8);

    process start {
      loop {
        const c = await cmd.receive();
        if c == 1 {
          data.intent <- [resistor(to: vcc, resistance: 25), resistor(to: gnd, resistance: 10000)];
          phase = 1;
        } else if c == 2 {
          out.send(cachedDataHigh ? 1 : 0);
        } else if c == 3 {
          data.intent <- [resistor(to: gnd, resistance: 25), resistor(to: vcc, resistance: 10000)];
          phase = 2;
        } else if c == 4 {
          sampled = data.sample.level == Logic.high ? 1 : 0;
          out.send(sampled);
        }
      }
    }
  }`);

  const events = [];
  let ctx;
  const library = sdk.createDeviceLibrary([
    {
      id: 'lazy',
      model,
      create(context) {
        ctx = context;
        return {
          sync(batch) {
            for (const m of batch.outputs.out ?? []) events.push(m.value);
          },
          dispose() {},
        };
      },
    },
  ]);

  for (const execution of ['throughput', 'precise']) {
    events.length = 0;
    const board = sdk.createBoard(
      library,
      {
        instances: [{ id: 'u0', type: 'lazy' }],
        nets: [
          { id: 'vcc', voltage: 3.3, pins: [{ instance: 'u0', pin: 'vcc' }] },
          { id: 'gnd', voltage: 0, pins: [{ instance: 'u0', pin: 'gnd' }] },
        ],
      },
      { execution },
    );
    try {
      board.runUntil(0);
      // Write unobserved data.intent -> high (deferred in boundary)
      ctx.inputs.cmd.send(1);
      board.runUntil(1);
      // Read unsubscribed cached derived (must see version bump and flush data!)
      ctx.inputs.cmd.send(2);
      board.runUntil(2);
      // Write data.intent -> low (deferred)
      ctx.inputs.cmd.send(3);
      board.runUntil(3);
      // Read data.sample directly -> must flush and see low (0)
      ctx.inputs.cmd.send(4);
      board.runUntil(4);
      assert.deepEqual(events, [1, 0], `mode=${execution}`);
    } finally {
      board.dispose();
    }
  }
});

test('M1.2: Direct JIT reading readSample sees fresh flushed value after deferred write', () => {
  const b = createDeviceBuilder({ name: 'DirectReadPin' });
  b.memory({ name: 'code', length: 8 });
  b.memory({ name: 'observed', length: 8, public: true });
  b.state({ name: 'pc', type: types.number, initial: 0 });
  b.state({ name: 'result', type: types.number, initial: -1 });
  b.pin({ name: 'vcc' });
  b.pin({ name: 'gnd' });
  b.pin({
    name: 'data',
    low: 0.8,
    high: 2.0,
    initial: (c) => c.returnValue(c.resistor(c.pin('gnd'), c.constant(types.number, 25))),
  });
  b.start((s) => {
    s.wait(10);
    s.writeIntent(
      'data',
      s.combineIntents(
        s.resistor(s.pin('vcc'), s.constant(types.number, 25)),
        s.resistor(s.pin('gnd'), s.constant(types.number, 10000)),
      ),
    );
  });
  const model = b.finish();

  const runDirectMode = (execution) => {
    let mem;
    const library = sdk.createDeviceLibrary([
      {
        id: 'jit-pin',
        model,
        create(context) {
          mem = context.memory;
          const reg = context.attachJit({
            entry: 'main',
            code: 'code',
            pc: 'pc',
            translate: ({ pc }, block) => {
              block.instruction({ pc, nextPc: pc }, (i) => {
                const s = i.readSample('data');
                const val = i.select(
                  types.number,
                  i.equal(types.logic, i.field(s, 'level'), types.logic.members.high),
                  (y) => y.constant(types.number, 1),
                  (n) => n.constant(types.number, 0),
                );
                i.writeState('result', val);
                i.store8('observed', 0, i.readState('result', types.number));
                i.elapse(5);
              });
              return block.finish();
            },
          });
          context.loadBytes('code', new Uint8Array(8));
          return { sync() {}, dispose: () => reg.dispose() };
        },
      },
    ]);

    const board = sdk.createBoard(
      library,
      {
        instances: [{ id: 'u0', type: 'jit-pin' }],
        nets: [
          { id: 'vcc', voltage: 3.3, pins: [{ instance: 'u0', pin: 'vcc' }] },
          { id: 'gnd', voltage: 0, pins: [{ instance: 'u0', pin: 'gnd' }] },
        ],
      },
      { execution },
    );
    try {
      board.runUntil(10); // Direct JIT runs at 0,5 (low=0), then data written at t=10
      const atTenBeforeHigh = mem.observed[0];
      board.runUntil(20); // Direct JIT runs at t=10 and t=15 (high=1)
      const afterHigh = mem.observed[0];
      return { status: board.status, atTenBeforeHigh, afterHigh };
    } finally {
      board.dispose();
    }
  };

  const throughput = runDirectMode('throughput');
  const precise = runDirectMode('precise');
  assert.deepEqual(throughput, precise);
  assert.equal(throughput.status, 'ready');
  assert.equal(throughput.atTenBeforeHigh, 0);
  assert.equal(throughput.afterHigh, 1);
});

test('M1.3: edge-guarded on process matches precise mode on rising, falling, and same-tick double toggles', async () => {
  const model = await compileDDL(`device EdgePair {
    state clk: bool = false;
    state rises: number = 0;
    state falls: number = 0;
    output channel log: number(capacity: 32);

    derived clkHigh: bool = clk;

    process onRise on clkHigh {
      if clkHigh {
        rises = rises + 1;
        log.send(100 + rises);
      }
    }

    process onFall on clkHigh {
      if !clkHigh {
        falls = falls + 1;
        log.send(200 + falls);
      }
    }

    process start {
      await ticks(5);
      clk = true;
      await ticks(5);
      clk = false;
      await ticks(5);
      clk = true;
      await ticks(0);
      clk = false;
      await ticks(5);
      clk = true;
    }
  }`);

  const runMode = (execution) => {
    const events = [];
    const library = sdk.createDeviceLibrary([
      {
        id: 'edge',
        model,
        create() {
          return {
            sync(batch) {
              for (const m of batch.outputs.log ?? [])
                events.push({ time: m.time, value: m.value });
            },
            dispose() {},
          };
        },
      },
    ]);
    const board = sdk.createBoard(
      library,
      { instances: [{ id: 'u0', type: 'edge' }], nets: [] },
      { execution },
    );
    try {
      board.runUntil(30);
      return events;
    } finally {
      board.dispose();
    }
  };

  const throughputEvents = runMode('throughput');
  const preciseEvents = runMode('precise');
  assert.deepEqual(throughputEvents, preciseEvents);
  assert.deepEqual(throughputEvents, [
    { time: 5, value: 101 },
    { time: 10, value: 201 },
    { time: 15, value: 102 },
    { time: 15, value: 202 },
    { time: 20, value: 103 },
  ]);
});

test('M1.4: hoisted constant resistors keep per-instance isolation and lazy invalid-branch behavior', async () => {
  const model = await compileDDL(`device HoistCheck(bad: bool default false) {
    pin vcc;
    pin gnd;
    pin out(low: 0.8, high: 2.0) = [resistor(to: gnd, resistance: 25)];
    output channel samples: number(capacity: 16);

    process start {
      if bad {
        out.intent <- [resistor(to: vcc, resistance: 0)];
      } else {
        out.intent <- [resistor(to: vcc, resistance: 25)];
      }
      await ticks(1);
      samples.send(out.sample.level == Logic.high ? 1 : 0);
      out.intent <- [];
      await ticks(1);
      samples.send(out.sample.status == SampleStatus.floating ? 2 : 0);
    }
  }`);

  const buckets = [];
  const library = sdk.createDeviceLibrary([
    {
      id: 'hoist',
      model,
      create() {
        const list = [];
        buckets.push(list);
        return {
          sync(batch) {
            for (const m of batch.outputs.samples ?? []) list.push(m.value);
          },
          dispose() {},
        };
      },
    },
  ]);

  const board = sdk.createBoard(library, {
    instances: [
      { id: 'a', type: 'hoist', props: { bad: false } },
      { id: 'b', type: 'hoist', props: { bad: false } },
    ],
    nets: [
      { id: 'vccA', voltage: 3.3, pins: [{ instance: 'a', pin: 'vcc' }] },
      { id: 'gndA', voltage: 0, pins: [{ instance: 'a', pin: 'gnd' }] },
      { id: 'vccB', voltage: 3.3, pins: [{ instance: 'b', pin: 'vcc' }] },
      { id: 'gndB', voltage: 0, pins: [{ instance: 'b', pin: 'gnd' }] },
    ],
  });
  try {
    board.runUntil(10);
    assert.deepEqual(buckets[0], [1, 2]);
    assert.deepEqual(buckets[1], [1, 2]);
  } finally {
    board.dispose();
  }

  // Unexecuted invalid branch (`bad: false`) never threw; executing `bad: true` still faults cleanly!
  const badBoard = sdk.createBoard(library, {
    instances: [{ id: 'a', type: 'hoist', props: { bad: true } }],
    nets: [
      { id: 'vccA', voltage: 3.3, pins: [{ instance: 'a', pin: 'vcc' }] },
      { id: 'gndA', voltage: 0, pins: [{ instance: 'a', pin: 'gnd' }] },
    ],
  });
  try {
    assert.throws(() => badBoard.runUntil(10), { code: 'INVALID_ELECTRICAL_PARAMETER' });
  } finally {
    badBoard.dispose();
  }
});

test('M2.1: Direct JIT readDerived and trackEntryBlockedStates IRQ equivalence (throughput vs precise)', () => {
  const b = createDeviceBuilder({ name: 'DirectDerivedIrq' });
  b.memory({ name: 'code', length: 8 });
  for (const name of ['pc', 'irqCount', 'outVal'])
    b.state({ name, type: types.number, initial: 0 });
  b.state({ name: 'irqPending', type: types.bool, initial: false });
  b.derived({ name: 'doubled', type: types.number }, (c) =>
    c.returnValue(c.multiply(c.readState('outVal', types.number), 2)),
  );
  b.derived({ name: 'shouldIrq', type: types.bool }, (c) =>
    c.returnValue(c.readState('irqPending', types.bool)),
  );
  b.fn({ name: 'enterIrq', params: [] }, (c) => {
    c.writeState('irqPending', false);
    c.writeState('irqCount', c.add(c.readState('irqCount', types.number), 1));
    c.redirect(1, 1);
  });
  b.channel({ name: 'log', direction: 'output', type: types.number, capacity: 16 });
  const model = b.finish();

  const runMode = (execution) => {
    const events = [];
    const library = sdk.createDeviceLibrary([
      {
        id: 'irq-cpu',
        model,
        create(context) {
          const reg = context.attachJit({
            entry: 'main',
            code: 'code',
            pc: 'pc',
            beforeInstruction: { when: 'shouldIrq', call: 'enterIrq' },
            translate: ({ pc }, block) => {
              if (pc === 0) {
                block.instruction({ pc: 0, nextPc: 0 }, (i) => {
                  const v = i.add(i.readState('outVal', types.number), 1);
                  i.writeState('outVal', v);
                  i.if(i.equal(types.number, v, 3), (y) => {
                    y.writeState('irqPending', true);
                  });
                  i.elapse(1);
                });
              } else {
                block.instruction({ pc: 1, nextPc: 1 }, (i) => {
                  i.send('log', i.readDerived('doubled', types.number));
                  i.send('log', i.readState('irqCount', types.number));
                  i.elapse(1);
                });
              }
              return block.finish();
            },
          });
          context.loadBytes('code', new Uint8Array(8));
          return {
            sync(batch) {
              for (const m of batch.outputs.log ?? [])
                events.push({ time: m.time, value: m.value });
            },
            dispose: () => reg.dispose(),
          };
        },
      },
    ]);
    const board = sdk.createBoard(
      library,
      { instances: [{ id: 'u0', type: 'irq-cpu' }], nets: [] },
      { execution },
    );
    try {
      board.runUntil(6);
      return events;
    } finally {
      board.dispose();
    }
  };

  const throughput = runMode('throughput');
  const precise = runMode('precise');
  assert.deepEqual(throughput, precise);
  assert.equal(throughput[0].value, 6);
  assert.equal(throughput[1].value, 1);
  assert.equal(throughput[0].time, 4);
});

test('M2.2 & M2.3: scalar bank mirroring, direct memory handle, bytes snapshot isolation, and record capture edge cases', async () => {
  const model = await compileDDL(`device CaptureCheck {
    record Pair {
      a: number;
      b: bool;
    }
    state counter: number = 0;
    public memory ram[4];
    input channel inPair: Pair(capacity: 4);
    input channel inBytes: bytes(maxLength: 16, capacity: 4);
    output channel outPair: Pair(capacity: 4);
    output channel outBytes: bytes(maxLength: 16, capacity: 4);

    process start {
      loop {
        const p = await inPair.receive();
        counter = counter + p.a;
        store8(ram, 0, counter);
        outPair.send({ a: counter, b: p.b });
        const raw = await inBytes.receive();
        outBytes.send(raw);
      }
    }
  }`);

  let ctx;
  let ram;
  const pairs = [];
  const bytesList = [];
  const library = sdk.createDeviceLibrary([
    {
      id: 'cap',
      model,
      create(context) {
        ctx = context;
        ram = context.memory.ram;
        return {
          sync(batch) {
            for (const m of batch.outputs.outPair ?? []) pairs.push(m.value);
            for (const m of batch.outputs.outBytes ?? []) bytesList.push(m.value);
          },
          dispose() {},
        };
      },
    },
  ]);

  const board = sdk.createBoard(library, { instances: [{ id: 'u0', type: 'cap' }], nets: [] });
  try {
    board.runUntil(0);
    // Reject getters and symbol keys on input record capture
    assert.throws(
      () =>
        ctx.inputs.inPair.send({
          get a() {
            return 1;
          },
          b: true,
        }),
      TypeError,
    );
    assert.throws(() => ctx.inputs.inPair.send({ a: 1, b: true, [Symbol('s')]: 2 }), TypeError);

    // Valid send + Uint8Array isolation against caller mutation
    ctx.inputs.inPair.send({ a: 7, b: true, ignoredExtra: 99 });
    const callerBuf = new Uint8Array([10, 20, 30]);
    ctx.inputs.inBytes.send(callerBuf);
    callerBuf[0] = 255;

    board.runUntil(1);
    assert.equal(ram[0], 7);
    assert.deepEqual(pairs, [{ a: 7, b: true }]);
    assert.ok(Object.isFrozen(pairs[0]));
    assert.deepEqual([...bytesList[0]], [10, 20, 30]);
  } finally {
    board.dispose();
  }
});
