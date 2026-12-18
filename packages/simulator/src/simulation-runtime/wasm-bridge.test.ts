import { combineIntents, type CpuIrBuilder, type WasmSwitchedBridge } from '@mica-js/compiler';
import { createDeviceBuilder, types } from '@mica-js/device-model';
import { describe, expect, it } from 'vitest';
import { createBoard, createDeviceLibrary } from '../runtime';
import type { ResistorBranch } from '../electrical';
import { FUSION_PROBE, type BoardFusionReport } from '../runtime/board-fusion';
import type { Instance } from '../runtime/instance';
import { directJitStats } from '../runtime/jit/stats';
import type { JitRuntimeHost } from '../runtime/jit/stats';
import type { DirectJitLayout } from '../runtime/state';
import { createBoardWasmBridge, wasmBridgeDiagnostics } from '../runtime/wasm-bridge';
import type { Board, JitTranslate } from '../types';

function fusionReport(board: Board): BoardFusionReport {
  return (board as unknown as Record<symbol, () => BoardFusionReport>)[FUSION_PROBE]!();
}

function buildMcuLayout(host: JitRuntimeHost, mcu: Instance): DirectJitLayout {
  const pinNames = [...mcu.pins.keys()];
  const pinObjects = pinNames.map((n) => mcu.pins.get(n)!);
  const pinElectricalSlots = Int32Array.from(
    pinObjects.map((pin) => host.electricalSlots.get(pin) ?? -1),
  );
  const bank = mcu.directStateBank();
  return {
    stateNames: bank.stateNames,
    stateSlots: bank.stateSlots,
    memoryNames: [],
    states: new Map(bank.stateNames.map((n, i) => [n, i])),
    stateValues: bank.stateValues,
    memories: new Map(),
    memoryBanks: [],
    memoryViews: [],
    memoryVersionSlots: [],
    pinNames,
    pins: new Map(pinNames.map((n, i) => [n, i])),
    pinObjects,
    pinElectricalSlots,
  };
}

function makeMcuModel() {
  const b = createDeviceBuilder({ name: 'BridgeTestMcu' });
  b.memory({ name: 'code', length: 64 });
  b.state({ name: 'pc', type: types.number, initial: 0 });
  b.state({ name: 'trigger', type: types.number, initial: 0 });
  b.pin({ name: 'vdd' });
  b.pin({ name: 'gnd' });
  b.pin({ name: 'cs', low: 0.8, high: 2.0 });
  b.pin({ name: 'wr', low: 0.8, high: 2.0 });
  b.pin({ name: 'd0', low: 0.8, high: 2.0 });
  b.pin({ name: 'ack', low: 0.8, high: 2.0 });
  return b.finish();
}

function makeMcuTranslate(withAckCheck = false): JitTranslate {
  return ({ pc }, block) => {
    // pc 0 -> 1: drive cs=low, d0=high, wr=low
    block.instruction({ pc, nextPc: 1 }, (body) => {
      const low = body.combineIntents(
        body.resistor(body.pin('gnd'), body.constant(types.number, 25)),
      );
      const high = body.combineIntents(
        body.resistor(body.pin('vdd'), body.constant(types.number, 25)),
      );
      body.writeIntent('cs', low);
      body.writeIntent('d0', high);
      body.writeIntent('wr', low);
      body.elapse(body.constant(types.number, 5));
    });
    // pc 1 -> 2: drive wr=high (stages rising-edge reaction)
    block.instruction({ pc: 1, nextPc: 2 }, (body) => {
      const high = body.combineIntents(
        body.resistor(body.pin('vdd'), body.constant(types.number, 25)),
      );
      body.writeIntent('wr', high);
      body.elapse(body.constant(types.number, 5));
    });
    // pc 2 -> 0: drive cs=high (and optionally sample ack)
    block.instruction({ pc: 2, nextPc: 0 }, (body) => {
      const high = body.combineIntents(
        body.resistor(body.pin('vdd'), body.constant(types.number, 25)),
      );
      body.writeIntent('cs', high);
      if (withAckCheck) {
        const ack = body.field(body.readSample('ack'), 'level');
        const isLow = body.equal(types.logic, ack, types.logic.members.low);
        body.if(isLow, (yes) => {
          yes.writeState(
            'trigger',
            yes.add(yes.readState('trigger', types.number), yes.constant(types.number, 1)),
          );
        });
      }
      body.elapse(body.constant(types.number, 5));
    });
    return block.finish();
  };
}

function makePeriphModel(options?: {
  readonly oobAfter?: number;
  readonly driveAckOnLimit?: boolean;
  readonly observeWritesAndGram?: boolean;
}) {
  const b = createDeviceBuilder({ name: 'BridgeTestPeriph' });
  b.memory({ name: 'gram', length: 64 });
  b.state({ name: 'addr', type: types.number, initial: 0 });
  b.state({ name: 'writes', type: types.number, initial: 0 });
  b.state({ name: 'flag', type: types.bool, initial: false });
  b.state({ name: 'scheduled', type: types.bool, initial: false });
  b.state({ name: 'frameSeq', type: types.number, initial: 0 });
  b.state({ name: 'framesPublished', type: types.number, initial: 0 });
  b.state({ name: 'observedWrites', type: types.number, initial: 0 });
  b.state({ name: 'observedGram', type: types.number, initial: 0 });
  b.pin({ name: 'vdd' });
  b.pin({ name: 'gnd' });
  b.pin({ name: 'cs', low: 0.8, high: 2.0 });
  b.pin({ name: 'wr', low: 0.8, high: 2.0 });
  b.pin({ name: 'd0', low: 0.8, high: 2.0 });
  b.pin({ name: 'ack', low: 0.8, high: 2.0 });

  b.fn({ name: 'stepPixel', params: [] }, (body) => {
    const d0High = body.equal(
      types.logic,
      body.field(body.readSample('d0'), 'level'),
      types.logic.members.high,
    );
    const vddHigh = body.equal(
      types.logic,
      body.field(body.readSample('vdd'), 'level'),
      types.logic.members.high,
    );
    const pixel = body.add(
      body.select(
        types.number,
        d0High,
        (y) => y.constant(types.number, 0x20),
        (n) => n.constant(types.number, 0x00),
      ),
      body.select(
        types.number,
        vddHigh,
        (y) => y.constant(types.number, 0x01),
        (n) => n.constant(types.number, 0x00),
      ),
    );
    const curAddr = body.readState('addr', types.number);
    const writes = body.readState('writes', types.number);
    const curFlag = body.readState('flag', types.bool);
    const val = body.add(
      pixel,
      body.select(
        types.number,
        curFlag,
        (y) => y.constant(types.number, 0x100),
        (n) => n.constant(types.number, 0),
      ),
    );
    if (options?.oobAfter !== undefined) {
      const limit = body.constant(types.number, options.oobAfter);
      const exceeded = body.greaterThanOrEqual(writes, limit);
      body.if(
        exceeded,
        (yes) => {
          yes.store16le('gram', yes.constant(types.number, 100), val);
        },
        (no) => {
          no.store16le('gram', no.bitAnd(curAddr, no.constant(types.number, 62)), val);
        },
      );
    } else {
      body.store16le('gram', body.bitAnd(curAddr, body.constant(types.number, 62)), val);
    }
    body.writeState(
      'addr',
      body.bitAnd(
        body.add(curAddr, body.constant(types.number, 2)),
        body.constant(types.number, 62),
      ),
    );
    body.writeState('writes', body.add(writes, body.constant(types.number, 1)));
    body.writeState('flag', body.not(curFlag));

    // Only write subscribed `frameSeq` when `!scheduled` (models batched frame scheduling).
    const sched = body.readState('scheduled', types.bool);
    body.if(body.not(sched), (yes) => {
      yes.writeState('scheduled', yes.constant(types.bool, true));
      yes.writeState(
        'frameSeq',
        yes.add(yes.readState('frameSeq', types.number), yes.constant(types.number, 1)),
      );
    });
  });

  b.reaction(
    {
      name: 'wrLatch',
      sourcePath: ['wr', 'sample', 'level'],
      sourceType: types.logic,
      previous: 'prev',
      current: 'curr',
      captures: [],
    },
    {},
    (body, bindings) => {
      const csLevel = body.field(body.readSample('cs'), 'level');
      const isRising = body.and(
        body.equal(types.logic, bindings.previous, types.logic.members.low),
        (rhs) => rhs.equal(types.logic, bindings.current, types.logic.members.high),
      );
      body.if(isRising, (yes) => {
        yes.if(yes.equal(types.logic, csLevel, types.logic.members.low), (active) => {
          active.call('stepPixel');
        });
      });
    },
  );

  b.on({ name: 'publishFrames', sourcePath: ['frameSeq'] }, (body) => {
    body.if(body.readState('scheduled', types.bool), (yes) => {
      yes.wait(yes.constant(types.number, 150));
      yes.writeState('scheduled', yes.constant(types.bool, false));
      yes.writeState(
        'framesPublished',
        yes.add(yes.readState('framesPublished', types.number), yes.constant(types.number, 1)),
      );
    });
  });

  if (options?.observeWritesAndGram) {
    b.on({ name: 'watchWrites', sourcePath: ['writes'] }, (body) => {
      body.writeState(
        'observedWrites',
        body.add(body.readState('observedWrites', types.number), body.constant(types.number, 1)),
      );
    });
  }

  if (options?.driveAckOnLimit) {
    b.on({ name: 'driveAck', sourcePath: ['writes'] }, (body) => {
      body.if(
        body.equal(
          types.number,
          body.readState('writes', types.number),
          body.constant(types.number, 10),
        ),
        (yes) => {
          yes.writeIntent(
            'ack',
            yes.combineIntents(yes.resistor(yes.pin('gnd'), yes.constant(types.number, 25))),
          );
        },
      );
    });
  }

  return b.finish();
}

function createTwoDeviceBoard(
  wasmShards: boolean,
  options?: {
    readonly oobAfter?: number;
    readonly driveAckOnLimit?: boolean;
    readonly observeWritesAndGram?: boolean;
  },
) {
  const mcuModel = makeMcuModel();
  const periphModel = makePeriphModel(options);
  const translate = makeMcuTranslate(options?.driveAckOnLimit === true);

  const library = createDeviceLibrary([
    {
      id: 'mcu',
      model: mcuModel,
      create: (ctx) => {
        const reg = ctx.attachJit({
          entry: 'mcu',
          code: 'code',
          pc: 'pc',
          translate,
        });
        return { sync() {}, dispose: () => reg.dispose() };
      },
    },
    {
      id: 'periph',
      model: periphModel,
      create: () => ({ sync() {}, dispose() {} }),
    },
  ]);

  const board = createBoard(
    library,
    {
      instances: [
        { id: 'mcu', type: 'mcu' },
        { id: 'periph', type: 'periph' },
      ],
      nets: [
        {
          id: 'vdd',
          voltage: 3.3,
          pins: [
            { instance: 'mcu', pin: 'vdd' },
            { instance: 'periph', pin: 'vdd' },
          ],
        },
        {
          id: 'gnd',
          voltage: 0,
          pins: [
            { instance: 'mcu', pin: 'gnd' },
            { instance: 'periph', pin: 'gnd' },
          ],
        },
        {
          id: 'cs',
          pins: [
            { instance: 'mcu', pin: 'cs' },
            { instance: 'periph', pin: 'cs' },
          ],
        },
        {
          id: 'wr',
          pins: [
            { instance: 'mcu', pin: 'wr' },
            { instance: 'periph', pin: 'wr' },
          ],
        },
        {
          id: 'd0',
          pins: [
            { instance: 'mcu', pin: 'd0' },
            { instance: 'periph', pin: 'd0' },
          ],
        },
        {
          id: 'ack',
          pins: [
            { instance: 'mcu', pin: 'ack' },
            { instance: 'periph', pin: 'ack' },
          ],
        },
      ],
    },
    { execution: 'throughput', wasmShards },
  );

  const instances = (board as unknown as { instances: readonly Instance[] }).instances;
  return {
    board,
    mcu: instances.find((i) => i.id === 'mcu')!,
    periph: instances.find((i) => i.id === 'periph')!,
  };
}

describe('Phase 3b Wasm switched-net and fused-reaction bridge', () => {
  it('matches JS execution bit-for-bit across states, memory, versions, and fusion counters', () => {
    const js = createTwoDeviceBoard(false);
    const wasm = createTwoDeviceBoard(true);
    try {
      js.board.runUntil(900);
      wasm.board.runUntil(900);

      for (const name of ['addr', 'writes', 'flag', 'scheduled', 'frameSeq', 'framesPublished']) {
        expect(wasm.periph.states.get(name)).toBe(js.periph.states.get(name));
      }
      expect(wasm.periph.states.get('writes')).toBe(60);
      expect(wasm.periph.states.get('framesPublished')).toBe(5);
      expect(wasm.periph.memory('gram')).toEqual(js.periph.memory('gram'));

      expect(wasm.periph.memoryResources.get('gram')!.version).toBe(
        js.periph.memoryResources.get('gram')!.version,
      );
      expect(wasm.periph.sampleResources.get('wr')!.version).toBe(
        js.periph.sampleResources.get('wr')!.version,
      );

      const wasmReport = fusionReport(wasm.board);
      const jsReport = fusionReport(js.board);
      expect(wasmReport.switchedSolves).toBe(jsReport.switchedSolves);
      expect(wasmReport.fusedSyncDispatches).toBe(jsReport.fusedSyncDispatches);
      expect(wasmReport.fusedEdgeSkips).toBe(jsReport.fusedEdgeSkips);
    } finally {
      js.board.dispose();
      wasm.board.dispose();
    }
  });

  it('publishes conditionally observed states and observed writes identically', () => {
    const js = createTwoDeviceBoard(false, { observeWritesAndGram: true });
    const wasm = createTwoDeviceBoard(true, { observeWritesAndGram: true });
    try {
      js.board.runUntil(200);
      wasm.board.runUntil(200);
      expect(wasm.periph.states.get('frameSeq')).toBe(2);
      expect(js.periph.states.get('frameSeq')).toBe(2);
      expect(wasm.periph.states.get('observedWrites')).toBe(js.periph.states.get('observedWrites'));
      expect(wasm.periph.states.get('observedWrites')).toBeGreaterThan(0);

      js.board.runUntil(650);
      wasm.board.runUntil(650);

      expect(wasm.periph.states.get('writes')).toBe(js.periph.states.get('writes'));
      expect(wasm.periph.states.get('observedWrites')).toBe(js.periph.states.get('observedWrites'));
      expect(wasm.periph.states.get('addr')).toBe(js.periph.states.get('addr'));
      expect(wasm.periph.stateResources.get('addr')!.version).toBe(
        js.periph.stateResources.get('addr')!.version,
      );
      expect(wasm.periph.memoryResources.get('gram')!.version).toBe(
        js.periph.memoryResources.get('gram')!.version,
      );
      expect(wasm.periph.memory('gram')).toEqual(js.periph.memory('gram'));
    } finally {
      js.board.dispose();
      wasm.board.dispose();
    }
  });

  it('falls back cleanly when a tracked switched net demotes mid-run', () => {
    const js = createTwoDeviceBoard(false, { driveAckOnLimit: true });
    const wasm = createTwoDeviceBoard(true, { driveAckOnLimit: true });
    try {
      js.board.runUntil(600);
      wasm.board.runUntil(600);

      expect(wasm.mcu.states.get('trigger')).toBe(js.mcu.states.get('trigger'));
      expect(wasm.mcu.states.get('trigger')).toBeGreaterThan(0);
      expect(wasm.periph.states.get('writes')).toBe(js.periph.states.get('writes'));
      expect(wasm.periph.memory('gram')).toEqual(js.periph.memory('gram'));
      expect(fusionReport(wasm.board).switchedSolves).toBe(fusionReport(js.board).switchedSolves);
    } finally {
      js.board.dispose();
      wasm.board.dispose();
    }
  });

  it('propagates RangeError memory bounds faults identically to JS mode', () => {
    const js = createTwoDeviceBoard(false, { oobAfter: 5 });
    const wasm = createTwoDeviceBoard(true, { oobAfter: 5 });
    try {
      const jsErrors: unknown[] = [];
      const wasmErrors: unknown[] = [];
      js.board.onDidError((d) => jsErrors.push(d));
      wasm.board.onDidError((d) => wasmErrors.push(d));

      let jsThrew: unknown;
      let wasmThrew: unknown;
      try {
        js.board.runUntil(300);
      } catch (err) {
        jsThrew = err;
      }
      try {
        wasm.board.runUntil(300);
      } catch (err) {
        wasmThrew = err;
      }

      expect(wasmThrew).toBeDefined();
      expect(jsThrew).toBeDefined();
      expect((wasmThrew as Error).constructor).toBe((jsThrew as Error).constructor);
      expect(wasm.board.status).toBe(js.board.status);
      expect(wasm.periph.states.get('writes')).toBe(js.periph.states.get('writes'));
      expect(wasm.periph.memory('gram')).toEqual(js.periph.memory('gram'));
      expect(wasmErrors.length).toBe(jsErrors.length);
    } finally {
      js.board.dispose();
      wasm.board.dispose();
    }
  });

  it('evicts stale boot-time pin slots via LRU and runs steady intents through writePinWasm', () => {
    const js = createTwoDeviceBoard(false);
    const wasm = createTwoDeviceBoard(true);
    try {
      wasm.board.runUntil(1);
      const host = wasm.board as unknown as JitRuntimeHost;
      const layout = buildMcuLayout(host, wasm.mcu);
      const wasmBridge = createBoardWasmBridge(host, wasm.mcu, layout);
      expect(wasmBridge).toBeDefined();

      // Drive a switched-net pin (d0) through 2 boot intents first, then 2 steady intents across
      // separate shard keys, verifying stale handles invalidate and steady writes return 0 (Wasm fast path).
      const d0Idx = layout.pinNames.indexOf('d0');
      const d0Pin = wasm.mcu.pins.get('d0')!;
      const vddPin = wasm.mcu.pins.get('vdd')!;
      const gndPin = wasm.mcu.pins.get('gnd')!;
      const emptyIntent = combineIntents([]) as typeof d0Pin.intent;
      const bootSlowIntent = combineIntents([
        wasm.mcu.host.resistor(vddPin.name, 50_000),
      ]) as typeof d0Pin.intent;
      const steadyHigh = combineIntents([
        wasm.mcu.host.resistor(vddPin.name, 25),
      ]) as typeof d0Pin.intent;
      const steadyLow = combineIntents([
        wasm.mcu.host.resistor(gndPin.name, 25),
      ]) as typeof d0Pin.intent;
      const shardA = {};
      const shardB = {};
      const dummyFrame = {
        time: 0,
        due: 0,
        resume: 0,
        stopAfterInstruction: false,
        publishPending: false,
        fusedPending: false,
        states: [],
        locals: [],
        stateDirty: new Int32Array(1),
        memories: [],
        memoryDirty: new Int32Array(1),
      };

      d0Pin.intent = emptyIntent;
      wasmBridge!.learnPinHandle(d0Idx, 0, emptyIntent, shardA);
      wasmBridge!.learnPinHandle(d0Idx, 0, emptyIntent, shardB);
      d0Pin.intent = bootSlowIntent;
      wasmBridge!.learnPinHandle(d0Idx, 1, bootSlowIntent, shardA);
      wasmBridge!.learnPinHandle(d0Idx, 1, bootSlowIntent, shardB);
      expect(wasmBridge!.syncIn(dummyFrame, shardA)).toBe(true);

      // Now learn 3rd and 4th intents (evicting boot slots 0 & 1) under shardA; leave d0Pin at steadyHigh (matching sample 'high')
      d0Pin.intent = steadyLow;
      wasmBridge!.learnPinHandle(d0Idx, 3, steadyLow, shardA);
      d0Pin.intent = steadyHigh;
      wasmBridge!.learnPinHandle(d0Idx, 2, steadyHigh, shardA);
      expect(wasmBridge!.syncIn(dummyFrame, shardA)).toBe(true);

      // Steady writes under shardA must stay purely in Wasm (return 0, not 2 fallback)
      expect(wasmBridge!.writePinWasm(d0Idx, 3, 1)).toBe(0);
      expect(d0Pin.sample.level).toBe('high'); // buffered until flushOut
      wasmBridge!.flushOut(dummyFrame);
      expect(d0Pin.sample.level).toBe('low');

      expect(wasmBridge!.writePinWasm(d0Idx, 2, 1)).toBe(0);
      wasmBridge!.flushOut(dummyFrame);
      expect(d0Pin.sample.level).toBe('high');

      // Stale handles (0, 1) on shardB must have been invalidated by epoch mismatch (return 2 fallback)
      expect(wasmBridge!.syncIn(dummyFrame, shardB)).toBe(true);
      expect(wasmBridge!.writePinWasm(d0Idx, 0, 1)).toBe(2);
      expect(wasmBridge!.writePinWasm(d0Idx, 1, 1)).toBe(2);

      // Re-learning steady handles on shardB succeeds and works in Wasm
      d0Pin.intent = steadyHigh;
      wasmBridge!.learnPinHandle(d0Idx, 10, steadyHigh, shardB);
      d0Pin.intent = steadyLow;
      wasmBridge!.learnPinHandle(d0Idx, 11, steadyLow, shardB);
      expect(wasmBridge!.writePinWasm(d0Idx, 10, 1)).toBe(0);
      wasmBridge!.flushOut(dummyFrame);
      expect(d0Pin.sample.level).toBe('high');

      // Also verify fresh board execution matches JS identically
      const jsRun = createTwoDeviceBoard(false);
      const wasmRun = createTwoDeviceBoard(true);
      try {
        jsRun.board.runUntil(300);
        wasmRun.board.runUntil(300);
        expect(wasmRun.periph.memory('gram')).toEqual(jsRun.periph.memory('gram'));
        expect(wasmRun.periph.states.get('writes')).toBe(jsRun.periph.states.get('writes'));
      } finally {
        jsRun.board.dispose();
        wasmRun.board.dispose();
      }
    } finally {
      js.board.dispose();
      wasm.board.dispose();
    }
  });

  it('tracks non-target direct commits without invalidating bridgeEpoch while syncing target updates', () => {
    const wasm = createTwoDeviceBoard(true);
    try {
      wasm.board.runUntil(1);
      const host = wasm.board as unknown as JitRuntimeHost;
      const layout = buildMcuLayout(host, wasm.mcu);
      const wasmBridge = createBoardWasmBridge(host, wasm.mcu, layout);
      expect(wasmBridge).toBeDefined();
      expect(wasm.mcu.isWasmBridgeTarget).toBe(false);
      expect(wasm.periph.isWasmBridgeTarget).toBe(true);

      const shardKey = {};
      const dummyFrame = {
        time: 0,
        due: 0,
        resume: 0,
        stopAfterInstruction: false,
        publishPending: false,
        fusedPending: false,
        states: [],
        locals: [],
        stateDirty: new Int32Array(1),
        memories: [],
        memoryDirty: new Int32Array(1),
      };
      expect(wasmBridge!.syncIn(dummyFrame, shardKey)).toBe(true);

      const epochBefore = host.versionEpochBox[0]!;
      const nonTargetBefore = host.directNonTargetVersionBumps;
      const bridgeEpochBefore = epochBefore - nonTargetBefore;

      // Non-target MCU direct state commit advances versionEpochBox and directNonTargetVersionBumps together.
      wasm.mcu.directStateBank().stateValues[0] = 123;
      const mcuDirty = new Int32Array(1);
      mcuDirty[0] = 1;
      wasm.mcu.commitDirectStates(mcuDirty);

      expect(host.versionEpochBox[0]!).toBe(epochBefore + 1);
      expect(host.directNonTargetVersionBumps).toBe(nonTargetBefore + 1);
      expect(host.versionEpochBox[0]! - host.directNonTargetVersionBumps).toBe(bridgeEpochBefore);
      expect(wasmBridge!.syncIn(dummyFrame, shardKey)).toBe(true);

      // Target peripheral state write advances versionEpochBox WITHOUT bumping directNonTargetVersionBumps.
      wasm.periph.host.write('writes', 42);
      expect(host.versionEpochBox[0]!).toBeGreaterThan(epochBefore + 1);
      expect(host.directNonTargetVersionBumps).toBe(nonTargetBefore + 1);
      expect(wasmBridge!.syncIn(dummyFrame, shardKey)).toBe(true);
    } finally {
      wasm.board.dispose();
    }
  });

  it('admits 3-pin switched nets with passive pull-down resistors into wasmBridge with zero residual solves', () => {
    const pullBuilder = createDeviceBuilder({ name: 'PassivePullDown' });
    pullBuilder.pin({ name: 'ref' });
    pullBuilder.pin({
      name: 'node',
      initial: (b) =>
        b.returnValue(b.combineIntents(b.resistor(b.pin('ref'), b.constant(types.number, 10_000)))),
    });
    const pullModel = pullBuilder.finish();
    const mcuModel = makeMcuModel();
    const periphModel = makePeriphModel();

    const makeBoard = (execution: 'throughput' | 'precise', wasmShards: boolean) => {
      let adapterCalled = false;
      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model: mcuModel,
          create: (ctx) => {
            const reg = ctx.attachJit({
              entry: 'cpu',
              code: 'code',
              pc: 'pc',
              translate: makeMcuTranslate(false),
            });
            return { sync() {}, dispose: () => reg.dispose() };
          },
        },
        { id: 'periph', model: periphModel, create: () => ({ sync() {}, dispose() {} }) },
        {
          id: 'pull',
          model: pullModel,
          create: () => {
            adapterCalled = true;
            return { sync() {}, dispose() {} };
          },
        },
      ]);
      const board = createBoard(
        lib,
        {
          instances: [
            { id: 'mcu', type: 'mcu' },
            { id: 'periph', type: 'periph' },
            { id: 'r_pd', type: 'pull' },
          ],
          nets: [
            {
              id: 'vdd',
              voltage: 3.3,
              pins: [
                { instance: 'mcu', pin: 'vdd' },
                { instance: 'periph', pin: 'vdd' },
              ],
            },
            {
              id: 'gnd',
              voltage: 0,
              pins: [
                { instance: 'mcu', pin: 'gnd' },
                { instance: 'periph', pin: 'gnd' },
                { instance: 'r_pd', pin: 'ref' },
              ],
            },
            {
              id: 'cs',
              pins: [
                { instance: 'mcu', pin: 'cs' },
                { instance: 'periph', pin: 'cs' },
              ],
            },
            {
              id: 'wr',
              pins: [
                { instance: 'mcu', pin: 'wr' },
                { instance: 'periph', pin: 'wr' },
              ],
            },
            {
              id: 'd0',
              pins: [
                { instance: 'mcu', pin: 'd0' },
                { instance: 'periph', pin: 'd0' },
                { instance: 'r_pd', pin: 'node' },
              ],
            },
          ],
        },
        { execution, wasmShards },
      );
      expect(adapterCalled).toBe(true);
      const instances = (board as unknown as { instances: readonly Instance[] }).instances;
      return { board, mcu: instances[0]!, periph: instances[1]! };
    };

    const precise = makeBoard('precise', false);
    const js = makeBoard('throughput', false);
    const wasm = makeBoard('throughput', true);
    try {
      for (const b of [precise, js, wasm]) b.board.runUntil(2_000);
      expect([...wasm.periph.states]).toEqual([...precise.periph.states]);
      expect(wasm.periph.memory('gram')).toEqual(precise.periph.memory('gram'));
      expect([...wasm.mcu.states]).toEqual([...precise.mcu.states]);
      expect(fusionReport(wasm.board).counts.residual).toBe(0);

      const host = wasm.board as unknown as JitRuntimeHost;
      const layout = buildMcuLayout(host, wasm.mcu);
      const bridge = createBoardWasmBridge(host, wasm.mcu, layout);
      expect(bridge).toBeDefined();
      const diag = wasmBridgeDiagnostics.get(bridge!)!;
      const d0Idx = layout.pins.get('d0')!;
      expect(diag.admittedMcuPinIndices).toContain(d0Idx);
    } finally {
      precise.board.dispose();
      js.board.dispose();
      wasm.board.dispose();
    }
  });

  it('keeps 3-pin shared bus with pin-guarded latch reaction in wasmBridge when inactive and syncs on active gate', () => {
    const mcuModel = makeMcuModel();
    const periphModel = makePeriphModel();
    const latchBuilder = createDeviceBuilder({ name: 'BridgeTestLatch' });
    latchBuilder.state({ name: 'stored', type: types.number, initial: 9 });
    latchBuilder.state({ name: 'followCalls', type: types.number, initial: 0 });
    latchBuilder.pin({ name: 'le', low: 0.8, high: 2.0 });
    latchBuilder.pin({ name: 'd0', low: 0.8, high: 2.0 });
    latchBuilder.reaction(
      {
        name: 'follow0',
        sourcePath: ['d0', 'sample', 'level'],
        sourceType: types.logic,
        previous: 'prev',
        current: 'curr',
        captures: [],
      },
      {},
      (body) => {
        body.if(
          body.notEqual(
            types.logic,
            body.field(body.readSample('le'), 'level'),
            types.logic.members.high,
          ),
          (skip) => {
            skip.return();
          },
        );
        body.writeState(
          'followCalls',
          body.add(body.readState('followCalls', types.number), body.constant(types.number, 1)),
        );
        body.writeState(
          'stored',
          body.select(
            types.number,
            body.equal(
              types.logic,
              body.field(body.readSample('d0'), 'level'),
              types.logic.members.high,
            ),
            (t) => t.constant(types.number, 1),
            (f) => f.constant(types.number, 0),
          ),
        );
      },
    );
    latchBuilder.reaction(
      {
        name: 'latchEdge',
        sourcePath: ['le', 'sample', 'level'],
        sourceType: types.logic,
        previous: 'prev',
        current: 'curr',
        captures: [],
      },
      {},
      (body, { previous, current }) => {
        body.if(
          body.equal(types.logic, current, types.logic.members.high),
          (rising) => {
            rising.writeState(
              'stored',
              rising.select(
                types.number,
                rising.equal(
                  types.logic,
                  rising.field(rising.readSample('d0'), 'level'),
                  types.logic.members.high,
                ),
                (t) => t.constant(types.number, 1),
                (f) => f.constant(types.number, 0),
              ),
            );
          },
          (other) => {
            other.if(other.equal(types.logic, previous, types.logic.members.high), (falling) => {
              falling.writeState(
                'stored',
                falling.select(
                  types.number,
                  falling.equal(
                    types.logic,
                    falling.field(falling.readSample('d0'), 'level'),
                    types.logic.members.high,
                  ),
                  (t) => t.constant(types.number, 1),
                  (f) => f.constant(types.number, 0),
                ),
              );
            });
          },
        );
      },
    );
    const latchModel = latchBuilder.finish();

    // Schedule uses `ack` pin as LE (gating latch.le), toggles d0 multiple times per cycle while LE is low,
    // raises LE once to check fallback + follow0 reaction tracking across prior Wasm writes, then drops LE low again.
    const translateShared: JitTranslate = ({ pc }, block) => {
      if (pc === 0) {
        // Init: LE=low, d0=high, cs=low, wr=high
        block.instruction({ pc: 0, nextPc: 1 }, (body) => {
          const low = body.combineIntents(
            body.resistor(body.pin('gnd'), body.constant(types.number, 25)),
          );
          const high = body.combineIntents(
            body.resistor(body.pin('vdd'), body.constant(types.number, 25)),
          );
          body.writeIntent('ack', low);
          body.writeIntent('d0', high);
          body.writeIntent('cs', low);
          body.writeIntent('wr', low);
          body.elapse(body.constant(types.number, 5));
        });
      } else if (pc === 1) {
        // Loop 40 times toggling d0 while LE=low -> stays inside Wasm bridge
        block.instruction({ pc: 1, nextPc: 2 }, (body) => {
          const low = body.combineIntents(
            body.resistor(body.pin('gnd'), body.constant(types.number, 25)),
          );
          const cnt = body.readState('trigger', types.number);
          const next = body.add(cnt, body.constant(types.number, 1));
          body.writeState('trigger', next);
          body.writeIntent('d0', low);
          body.writeIntent('wr', low);
          body.if(body.lessThan(next, body.constant(types.number, 40)), (cont) => {
            cont.writeState('pc', cont.constant(types.number, 2));
          });
          body.elapse(body.constant(types.number, 5));
        });
      } else if (pc === 2) {
        block.instruction({ pc: 2, nextPc: 1 }, (body) => {
          const high = body.combineIntents(
            body.resistor(body.pin('vdd'), body.constant(types.number, 25)),
          );
          body.writeIntent('d0', high);
          body.writeIntent('wr', high);
          body.if(
            body.greaterThanOrEqual(
              body.readState('trigger', types.number),
              body.constant(types.number, 40),
            ),
            (done) => {
              done.writeState('pc', done.constant(types.number, 3));
            },
          );
          body.elapse(body.constant(types.number, 5));
        });
      } else if (pc === 3) {
        // Raise LE=high (fallback turns on follow0), toggle d0=low -> d0=high while LE=high, then LE=low
        block.instruction({ pc: 3, nextPc: 4 }, (body) => {
          const high = body.combineIntents(
            body.resistor(body.pin('vdd'), body.constant(types.number, 25)),
          );
          const low = body.combineIntents(
            body.resistor(body.pin('gnd'), body.constant(types.number, 25)),
          );
          body.writeIntent('ack', high);
          body.writeIntent('d0', low);
          body.elapse(body.constant(types.number, 5));
        });
      } else if (pc === 4) {
        // Explicitly test high while LE=high when follow0 previously saw high BEFORE LE=low (tests reaction.previous sync!)
        block.instruction({ pc: 4, nextPc: 5 }, (body) => {
          const high = body.combineIntents(
            body.resistor(body.pin('vdd'), body.constant(types.number, 25)),
          );
          body.writeIntent('d0', high);
          body.elapse(body.constant(types.number, 5));
        });
      } else if (pc === 5) {
        // Drop LE=low while d0=high (latchEdge captures stored=1), then drive d0=low in pc=6 inside Wasm bridge
        block.instruction({ pc: 5, nextPc: 6 }, (body) => {
          const low = body.combineIntents(
            body.resistor(body.pin('gnd'), body.constant(types.number, 25)),
          );
          body.writeIntent('ack', low);
          body.elapse(body.constant(types.number, 5));
        });
      } else if (pc === 6) {
        block.instruction({ pc: 6, nextPc: 7 }, (body) => {
          const low = body.combineIntents(
            body.resistor(body.pin('gnd'), body.constant(types.number, 25)),
          );
          body.writeIntent('d0', low);
          body.elapse(body.constant(types.number, 5));
        });
      } else {
        block.instruction({ pc: 7, nextPc: 7 }, (body) => {
          body.stop();
        });
      }
      return block.finish();
    };

    const runShared = (execution: 'throughput' | 'precise', wasmShards: boolean) => {
      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model: mcuModel,
          create: (ctx) => {
            const reg = ctx.attachJit({
              entry: 'cpu',
              code: 'code',
              pc: 'pc',
              translate: translateShared,
            });
            return { sync() {}, dispose: () => reg.dispose() };
          },
        },
        { id: 'periph', model: periphModel, create: () => ({ sync() {}, dispose() {} }) },
        { id: 'latch', model: latchModel, create: () => ({ sync() {}, dispose() {} }) },
      ]);
      const board = createBoard(
        lib,
        {
          instances: [
            { id: 'mcu', type: 'mcu' },
            { id: 'periph', type: 'periph' },
            { id: 'latch', type: 'latch' },
          ],
          nets: [
            {
              id: 'vdd',
              voltage: 3.3,
              pins: [
                { instance: 'mcu', pin: 'vdd' },
                { instance: 'periph', pin: 'vdd' },
              ],
            },
            {
              id: 'gnd',
              voltage: 0,
              pins: [
                { instance: 'mcu', pin: 'gnd' },
                { instance: 'periph', pin: 'gnd' },
              ],
            },
            {
              id: 'cs',
              pins: [
                { instance: 'mcu', pin: 'cs' },
                { instance: 'periph', pin: 'cs' },
              ],
            },
            {
              id: 'wr',
              pins: [
                { instance: 'mcu', pin: 'wr' },
                { instance: 'periph', pin: 'wr' },
              ],
            },
            {
              id: 'le',
              pins: [
                { instance: 'mcu', pin: 'ack' },
                { instance: 'latch', pin: 'le' },
              ],
            },
            {
              id: 'd0',
              pins: [
                { instance: 'mcu', pin: 'd0' },
                { instance: 'periph', pin: 'd0' },
                { instance: 'latch', pin: 'd0' },
              ],
            },
          ],
        },
        { execution, wasmShards },
      );
      const instances = (board as unknown as { instances: readonly Instance[] }).instances;
      return { board, mcu: instances[0]!, periph: instances[1]!, latch: instances[2]! };
    };

    const precise = runShared('precise', false);
    const js = runShared('throughput', false);
    const wasm = runShared('throughput', true);
    try {
      for (const b of [precise, js, wasm]) b.board.runUntil(1_000);
      expect([...wasm.mcu.states]).toEqual([...precise.mcu.states]);
      expect([...wasm.periph.states]).toEqual([...precise.periph.states]);
      expect(wasm.periph.memory('gram')).toEqual(precise.periph.memory('gram'));
      expect([...wasm.latch.states]).toEqual([...precise.latch.states]);
      expect(wasm.latch.states.get('stored')).toBe(1);
      expect(wasm.latch.states.get('followCalls') as number).toBeGreaterThanOrEqual(1);
      expect(wasm.latch.states.get('followCalls') as number).toBeLessThanOrEqual(2);

      const host = wasm.board as unknown as JitRuntimeHost;
      const layout = buildMcuLayout(host, wasm.mcu);
      const bridge = createBoardWasmBridge(host, wasm.mcu, layout);
      expect(bridge).toBeDefined();
      const diag = wasmBridgeDiagnostics.get(bridge!)!;
      const d0Idx = layout.pins.get('d0')!;
      expect(diag.admittedMcuPinIndices).toContain(d0Idx);
    } finally {
      precise.board.dispose();
      js.board.dispose();
      wasm.board.dispose();
    }
  });

  it('relearns bidirectional bus pin handles after transient peer drive releases (#445)', () => {
    const mcuBuilder = createDeviceBuilder({ name: 'BidiMcu' });
    mcuBuilder.memory({ name: 'code', length: 16 });
    mcuBuilder.state({ name: 'pc', type: types.number, initial: 0 });
    mcuBuilder.state({ name: 'cycles', type: types.number, initial: 0 });
    mcuBuilder.pin({ name: 'vdd' });
    mcuBuilder.pin({ name: 'gnd' });
    mcuBuilder.pin({ name: 'd0', low: 0.8, high: 2.0 });
    const mcuModel = mcuBuilder.finish();

    const lcdBuilder = createDeviceBuilder({ name: 'BidiLcd' });
    lcdBuilder.pin({ name: 'gnd' });
    lcdBuilder.pin({ name: 'd0', low: 0.8, high: 2.0 });
    lcdBuilder.state({ name: 'seen', type: types.number, initial: 0 });
    lcdBuilder.state({ name: 'latched', type: types.bool, initial: false });
    // Keep bus0 live in board-fusion without triggering extra reactions during data toggling.
    lcdBuilder.reaction(
      {
        name: 'sampleD0',
        sourcePath: ['seen'],
        sourceType: types.number,
        previous: 'prev',
        current: 'curr',
        captures: [],
      },
      {},
      (body) => {
        body.writeState(
          'latched',
          body.equal(
            types.logic,
            body.field(body.readSample('d0'), 'level'),
            types.logic.members.high,
          ),
        );
      },
    );
    lcdBuilder.start((body) => {
      // Simulate transient peer drive at initialization followed by releasing back to Hi-Z.
      body.writeIntent('d0', body.combineIntents(body.resistor(body.pin('gnd'), 25)));
      body.wait(body.constant(types.number, 15));
      body.writeIntent('d0', body.combineIntents());
    });
    const lcdModel = lcdBuilder.finish();

    const runCase = (wasmShards: boolean) => {
      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model: mcuModel,
          create: (ctx) => {
            const reg = ctx.attachJit({
              entry: 'cpu',
              code: 'code',
              pc: 'pc',
              translate: (({ pc }, block) => {
                const nextPc = pc === 0 ? 1 : 2;
                block.instruction({ pc, nextPc }, (body) => {
                  const target = pc === 1 ? 'gnd' : 'vdd';
                  body.writeIntent('d0', body.combineIntents(body.resistor(body.pin(target), 25)));
                  body.writeState(
                    'cycles',
                    body.add(
                      body.readState('cycles', types.number),
                      body.constant(types.number, 1),
                    ),
                  );
                  body.if(
                    body.equal(types.number, body.readState('pc', types.number), 0),
                    () => {},
                  );
                  // After initialization window, loop pc 1 <-> 2.
                  body.if(body.equal(types.number, body.constant(types.number, pc), 2), (yes) => {
                    yes.writeState('pc', yes.constant(types.number, 1));
                  });
                  body.elapse(body.constant(types.number, 10));
                });
                return block.finish();
              }) as JitTranslate,
            });
            return { sync() {}, dispose: () => reg.dispose() };
          },
        },
        { id: 'lcd', model: lcdModel, create: () => ({ sync() {}, dispose() {} }) },
      ]);
      const board = createBoard(
        lib,
        {
          instances: [
            { id: 'mcu', type: 'mcu' },
            { id: 'lcd', type: 'lcd' },
          ],
          nets: [
            {
              id: 'vdd',
              voltage: 3.3,
              pins: [{ instance: 'mcu', pin: 'vdd' }],
            },
            {
              id: 'gnd',
              voltage: 0,
              pins: [
                { instance: 'mcu', pin: 'gnd' },
                { instance: 'lcd', pin: 'gnd' },
              ],
            },
            {
              id: 'bus0',
              pins: [
                { instance: 'mcu', pin: 'd0' },
                { instance: 'lcd', pin: 'd0' },
              ],
            },
          ],
        },
        { execution: 'throughput', wasmShards },
      );
      const instances = (board as unknown as { instances: readonly Instance[] }).instances;
      return { board, mcu: instances[0]!, lcd: instances[1]! };
    };

    const js = runCase(false);
    const wasm = runCase(true);
    try {
      js.board.runUntil(2_000);
      wasm.board.runUntil(2_000);
      expect([...wasm.mcu.states]).toEqual([...js.mcu.states]);
      expect(wasm.board.readPinSamples!()).toEqual(js.board.readPinSamples!());
      const jitStats = directJitStats(wasm.mcu.jits[0]!);
      expect(jitStats?.directCalls ?? 0).toBeGreaterThan(0);

      // Direct multi-shard epoch test on the bridge: transient peer intent -> fresh empty array.
      const host = wasm.board as unknown as JitRuntimeHost;
      const layout = buildMcuLayout(host, wasm.mcu);
      const bridge = createBoardWasmBridge(host, wasm.mcu, layout)!;
      const d0Idx = layout.pins.get('d0')!;
      const d0Pin = wasm.mcu.pin('d0');
      const lcdD0 = wasm.lcd.pin('d0');
      const gndIntent = combineIntents([
        { to: wasm.mcu.pin('gnd'), resistance: 25 },
      ]) as unknown as readonly ResistorBranch[];
      const vddIntent = combineIntents([
        { to: wasm.mcu.pin('vdd'), resistance: 25 },
      ]) as unknown as readonly ResistorBranch[];
      const lcdGnd: readonly ResistorBranch[] = [{ to: wasm.lcd.pin('gnd'), resistance: 25 }];
      const shardA = {};
      const shardB = {};
      const frame = {
        time: 0,
        due: 0,
        resume: 0,
        stopAfterInstruction: false,
        publishPending: false,
        fusedPending: false,
        states: [],
        locals: [],
        stateDirty: new Int32Array(1),
        memories: [],
        memoryDirty: new Int32Array(1),
      };

      lcdD0.intent = lcdGnd;
      d0Pin.intent = gndIntent;
      bridge.learnPinHandle(d0Idx, 1, gndIntent, shardA);
      expect(bridge.syncIn(frame, shardA)).toBe(true);
      expect(bridge.writePinWasm(d0Idx, 1, 0)).toBe(0);

      // Peer switches back to a distinct empty intent array; old handle should miss until relearned.
      lcdD0.intent = [];
      host.versionEpochBox[0]!++;
      expect(bridge.syncIn(frame, shardA)).toBe(true);
      expect(bridge.writePinWasm(d0Idx, 1, 0)).toBe(2);

      // Relearn slot0 under shardA and verify shardB invalidates old epoch and relearns cleanly.
      d0Pin.intent = vddIntent;
      bridge.learnPinHandle(d0Idx, 2, vddIntent, shardA);
      expect(bridge.syncIn(frame, shardA)).toBe(true);
      expect(bridge.writePinWasm(d0Idx, 2, 0)).toBe(0);
      expect(bridge.syncIn(frame, shardB)).toBe(true);
      expect(bridge.writePinWasm(d0Idx, 1, 0)).toBe(2);
      bridge.learnPinHandle(d0Idx, 2, vddIntent, shardB);
      expect(bridge.syncIn(frame, shardB)).toBe(true);
      expect(bridge.writePinWasm(d0Idx, 2, 0)).toBe(0);
      bridge.flushOut(frame, true);
    } finally {
      js.board.dispose();
      wasm.board.dispose();
    }
  });

  it('admits unguarded pure-numeric fastReaction (74HC573 LE latch) and safely falls back otherwise (#446-B)', () => {
    const makeMcu = () => {
      const b = createDeviceBuilder({ name: 'LatchMcu' });
      b.memory({ name: 'code', length: 16 });
      b.state({ name: 'pc', type: types.number, initial: 0 });
      b.state({ name: 'step', type: types.number, initial: 0 });
      b.pin({ name: 'vdd' });
      b.pin({ name: 'gnd' });
      b.pin({ name: 'd0', low: 0.8, high: 2.0 });
      b.pin({ name: 'le', low: 0.8, high: 2.0 });
      b.pin({ name: 'aux', low: 0.8, high: 2.0 });
      return b.finish();
    };

    const makeLatch = (guardedWritableAux: boolean) => {
      const b = createDeviceBuilder({ name: 'Latch573' });
      b.state({ name: 'q', type: types.number, initial: 0 });
      b.state({ name: 'calls', type: types.number, initial: 0 });
      b.pin({ name: 'd0', low: 0.8, high: 2.0 });
      b.pin({ name: 'le', low: 0.8, high: 2.0 });
      b.pin({ name: 'vdd' });
      b.pin({ name: 'gnd' });
      b.pin({ name: 'auxOut', low: 0.8, high: 2.0 });
      // No edgeGuard: triggers on every level change of `le` (guards: ['reaction']).
      b.reaction(
        {
          name: 'latchOnLe',
          sourcePath: ['le', 'sample', 'level'],
          sourceType: types.logic,
          previous: 'prev',
          current: 'curr',
          captures: [],
        },
        {},
        (body, { current }) => {
          body.writeState(
            'calls',
            body.add(body.readState('calls', types.number), body.constant(types.number, 1)),
          );
          body.if(body.equal(types.logic, current, types.logic.members.high), (yes) => {
            yes.writeState(
              'q',
              yes.select(
                types.number,
                yes.equal(
                  types.logic,
                  yes.field(yes.readSample('d0'), 'level'),
                  types.logic.members.high,
                ),
                (y) => y.constant(types.number, 1),
                (n) => n.constant(types.number, 0),
              ),
            );
            if (guardedWritableAux) {
              yes.writeIntent('auxOut', yes.combineIntents(yes.resistor(yes.pin('vdd'), 25)));
            }
          });
        },
      );
      return b.finish();
    };

    const runScenario = (guardedWritableAux: boolean, wasmShards: boolean) => {
      const mcuModel = makeMcu();
      const latchModel = makeLatch(guardedWritableAux);
      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model: mcuModel,
          create: (ctx) => {
            const reg = ctx.attachJit({
              entry: 'cpu',
              code: 'code',
              pc: 'pc',
              translate: (({ pc }, block) => {
                const nextPc = (pc + 1) & 3;
                block.instruction({ pc, nextPc }, (body) => {
                  const gnd = body.combineIntents(body.resistor(body.pin('gnd'), 25));
                  const vdd = body.combineIntents(body.resistor(body.pin('vdd'), 25));
                  if (pc === 0) {
                    body.writeIntent('d0', vdd);
                    body.writeIntent('le', vdd);
                  } else if (pc === 1) {
                    // Same level write on `le` (high -> high): skipped in Wasm even without edgeGuard.
                    body.writeIntent('le', vdd);
                  } else if (pc === 2) {
                    body.writeIntent('d0', gnd);
                    body.writeIntent('le', gnd);
                  } else {
                    body.writeIntent('le', gnd);
                  }
                  body.writeState(
                    'step',
                    body.add(body.readState('step', types.number), body.constant(types.number, 1)),
                  );
                  body.elapse(body.constant(types.number, 10));
                });
                return block.finish();
              }) as JitTranslate,
            });
            return { sync() {}, dispose: () => reg.dispose() };
          },
        },
        { id: 'latch', model: latchModel, create: () => ({ sync() {}, dispose() {} }) },
      ]);
      const board = createBoard(
        lib,
        {
          instances: [
            { id: 'mcu', type: 'mcu' },
            { id: 'latch', type: 'latch' },
          ],
          nets: [
            {
              id: 'vdd',
              voltage: 3.3,
              pins: [
                { instance: 'mcu', pin: 'vdd' },
                { instance: 'latch', pin: 'vdd' },
              ],
            },
            {
              id: 'gnd',
              voltage: 0,
              pins: [
                { instance: 'mcu', pin: 'gnd' },
                { instance: 'latch', pin: 'gnd' },
              ],
            },
            {
              id: 'd0',
              pins: [
                { instance: 'mcu', pin: 'd0' },
                { instance: 'latch', pin: 'd0' },
              ],
            },
            {
              id: 'le',
              pins: [
                { instance: 'mcu', pin: 'le' },
                { instance: 'latch', pin: 'le' },
              ],
            },
            {
              id: 'aux',
              pins: [
                { instance: 'mcu', pin: 'aux' },
                { instance: 'latch', pin: 'auxOut' },
              ],
            },
          ],
        },
        { execution: 'throughput', wasmShards },
      );
      const instances = (board as unknown as { instances: readonly Instance[] }).instances;
      return { board, mcu: instances[0]!, latch: instances[1]! };
    };

    const pureJs = runScenario(false, false);
    const pureWasm = runScenario(false, true);
    const nonCompJs = runScenario(true, false);
    const nonCompWasm = runScenario(true, true);
    try {
      for (const b of [pureJs, pureWasm, nonCompJs, nonCompWasm]) b.board.runUntil(2_000);
      expect([...pureWasm.mcu.states]).toEqual([...pureJs.mcu.states]);
      expect([...pureWasm.latch.states]).toEqual([...pureJs.latch.states]);
      expect(pureWasm.board.readPinSamples!()).toEqual(pureJs.board.readPinSamples!());
      expect(directJitStats(pureWasm.mcu.jits[0]!)?.directCalls ?? 0).toBeGreaterThan(0);

      const pureHost = pureWasm.board as unknown as JitRuntimeHost;
      const pureLayout = buildMcuLayout(pureHost, pureWasm.mcu);
      const pureBridge = createBoardWasmBridge(pureHost, pureWasm.mcu, pureLayout)!;
      const pureDiag = wasmBridgeDiagnostics.get(pureBridge)!;
      expect(pureDiag.compiledReactionCount).toBe(1);
      expect(pureDiag.compiledReactionIndices).toContain(pureLayout.pins.get('le')!);

      // Non-compilable unguarded reaction (contains writeIntent) must fall back safely with parity.
      expect([...nonCompWasm.mcu.states]).toEqual([...nonCompJs.mcu.states]);
      expect([...nonCompWasm.latch.states]).toEqual([...nonCompJs.latch.states]);
      expect(nonCompWasm.board.readPinSamples!()).toEqual(nonCompJs.board.readPinSamples!());
      const fbHost = nonCompWasm.board as unknown as JitRuntimeHost;
      const fbLayout = buildMcuLayout(fbHost, nonCompWasm.mcu);
      const fbBridge = createBoardWasmBridge(fbHost, nonCompWasm.mcu, fbLayout)!;
      expect(wasmBridgeDiagnostics.get(fbBridge)!.compiledReactionCount).toBe(0);
    } finally {
      pureJs.board.dispose();
      pureWasm.board.dispose();
      nonCompJs.board.dispose();
      nonCompWasm.board.dispose();
    }
  });

  it('compiles dynamic readSample(pin).level in Wasm instructions/helpers and keeps fallback coherent (#446-A)', () => {
    const mcuBuilder = createDeviceBuilder({ name: 'ReadSampleMcu' });
    mcuBuilder.memory({ name: 'code', length: 16 });
    mcuBuilder.state({ name: 'pc', type: types.number, initial: 0 });
    mcuBuilder.state({ name: 'hiCount', type: types.number, initial: 0 });
    mcuBuilder.state({ name: 'matchScore', type: types.number, initial: 0 });
    mcuBuilder.state({ name: 'd0Score', type: types.number, initial: 0 });
    mcuBuilder.state({ name: 'beforeWriteOk', type: types.number, initial: 0 });
    mcuBuilder.state({ name: 'voltReads', type: types.number, initial: 0 });
    mcuBuilder.pin({ name: 'vdd' });
    mcuBuilder.pin({ name: 'gnd' });
    mcuBuilder.pin({ name: 'btn', low: 0.8, high: 2.0 });
    mcuBuilder.pin({ name: 'd0', low: 0.8, high: 2.0 });

    // Native helper reading dynamic pin level via both `equal` and `match`.
    mcuBuilder.fn(
      {
        name: 'readBtnEncoded',
        params: [{ name: 'useMatch', type: types.bool }],
        returns: types.number,
      },
      (body, { useMatch }) => {
        const lvl = body.field(body.readSample('btn'), 'level');
        body.if(
          useMatch,
          (yes) => {
            yes.match(
              lvl,
              [
                {
                  pattern: types.logic.members.high,
                  emit: (arm) => arm.returnValue(arm.constant(types.number, 2)),
                },
                {
                  pattern: types.logic.members.low,
                  emit: (arm) => arm.returnValue(arm.constant(types.number, 1)),
                },
              ],
              (other) => other.returnValue(other.constant(types.number, 0)),
            );
          },
          (no) => {
            no.if(no.equal(types.logic, lvl, types.logic.members.high), (t) => {
              t.returnValue(t.constant(types.number, 1));
            });
          },
        );
        body.returnValue(body.constant(types.number, 0));
      },
    );

    const extBuilder = createDeviceBuilder({ name: 'BtnDriver' });
    extBuilder.pin({ name: 'vdd' });
    extBuilder.pin({ name: 'gnd' });
    extBuilder.pin({ name: 'out', low: 0.8, high: 2.0 });
    extBuilder.start((body) => {
      body.loop((p) => {
        p.writeIntent('out', p.combineIntents(p.resistor(p.pin('vdd'), 100)));
        p.wait(p.constant(types.number, 35));
        p.writeIntent('out', p.combineIntents(p.resistor(p.pin('gnd'), 100)));
        p.wait(p.constant(types.number, 35));
      });
    });

    const loadBuilder = createDeviceBuilder({ name: 'DummyLoad' });
    loadBuilder.pin({ name: 'in', low: 0.8, high: 2.0 });
    loadBuilder.state({ name: 'gate', type: types.number, initial: 0 });
    loadBuilder.state({ name: 'seen', type: types.bool, initial: false });
    loadBuilder.reaction(
      {
        name: 'keepLive',
        sourcePath: ['gate'],
        sourceType: types.number,
        previous: 'prev',
        current: 'curr',
        captures: [],
      },
      {},
      (body) => {
        body.writeState(
          'seen',
          body.equal(
            types.logic,
            body.field(body.readSample('in'), 'level'),
            types.logic.members.high,
          ),
        );
      },
    );

    const mcuModel = mcuBuilder.finish();
    const extModel = extBuilder.finish();
    const loadModel = loadBuilder.finish();

    const runCase = (wasmShards: boolean) => {
      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model: mcuModel,
          create: (ctx) => {
            const reg = ctx.attachJit({
              entry: 'cpu',
              code: 'code',
              pc: 'pc',
              translate: (({ pc }, block) => {
                if (pc === 0) {
                  // Instruction 0: drive `d0` high purely inside Wasm bridge.
                  block.instruction({ pc: 0, nextPc: 1 }, (body) => {
                    body.writeIntent('d0', body.combineIntents(body.resistor(body.pin('vdd'), 25)));
                    body.elapse(body.constant(types.number, 10));
                  });
                } else if (pc === 1) {
                  // Instruction 1: read bridge-updated `d0` sample BEFORE driving `d0` low, call `readBtnEncoded`
                  // (`equal` & `match` on `btn`), drive `d0` low (deferred publish), and re-read `d0` in same cycle.
                  block.instruction({ pc: 1, nextPc: 2 }, (body) => {
                    const pre = body.field(body.readSample('d0'), 'level');
                    body.if(body.equal(types.logic, pre, types.logic.members.high), (yes) => {
                      yes.writeState(
                        'beforeWriteOk',
                        yes.add(
                          yes.readState('beforeWriteOk', types.number),
                          yes.constant(types.number, 1),
                        ),
                      );
                    });
                    const isHi = body.callValue('readBtnEncoded', types.number, false);
                    body.writeState(
                      'hiCount',
                      body.add(body.readState('hiCount', types.number), isHi),
                    );
                    const code = body.callValue('readBtnEncoded', types.number, true);
                    body.writeState(
                      'matchScore',
                      body.add(body.readState('matchScore', types.number), code),
                    );
                    body.writeIntent('d0', body.combineIntents(body.resistor(body.pin('gnd'), 25)));
                    const sameCycle = body.field(body.readSample('d0'), 'level');
                    body.if(body.equal(types.logic, sameCycle, types.logic.members.high), (yes) => {
                      yes.writeState(
                        'beforeWriteOk',
                        yes.add(
                          yes.readState('beforeWriteOk', types.number),
                          yes.constant(types.number, 1),
                        ),
                      );
                    });
                    body.elapse(body.constant(types.number, 10));
                  });
                } else {
                  // Instruction 2: read `d0` after elapse (now low) + JS fallback reading `.voltage`, then back to PC 0.
                  block.instruction({ pc: 2, nextPc: 0 }, (body) => {
                    const post = body.field(body.readSample('d0'), 'level');
                    body.if(body.notEqual(types.logic, post, types.logic.members.high), (yes) => {
                      yes.writeState(
                        'd0Score',
                        yes.add(
                          yes.readState('d0Score', types.number),
                          yes.constant(types.number, 1),
                        ),
                      );
                    });
                    const v = body.field(body.readSample('btn'), 'voltage');
                    body.if(
                      body.and(body.not(body.isNone(v)), (c) =>
                        c.greaterThan(c.nonNull(v), c.constant(types.number, 1.5)),
                      ),
                      (yes) => {
                        yes.writeState(
                          'voltReads',
                          yes.add(
                            yes.readState('voltReads', types.number),
                            yes.constant(types.number, 1),
                          ),
                        );
                      },
                    );
                    body.elapse(body.constant(types.number, 10));
                  });
                }
                return block.finish();
              }) as JitTranslate,
            });
            return { sync() {}, dispose: () => reg.dispose() };
          },
        },
        { id: 'ext', model: extModel, create: () => ({ sync() {}, dispose() {} }) },
        { id: 'load', model: loadModel, create: () => ({ sync() {}, dispose() {} }) },
      ]);

      const board = createBoard(
        lib,
        {
          instances: [
            { id: 'mcu', type: 'mcu' },
            { id: 'ext', type: 'ext' },
            { id: 'load', type: 'load' },
          ],
          nets: [
            {
              id: 'vdd',
              voltage: 3.3,
              pins: [
                { instance: 'mcu', pin: 'vdd' },
                { instance: 'ext', pin: 'vdd' },
              ],
            },
            {
              id: 'gnd',
              voltage: 0,
              pins: [
                { instance: 'mcu', pin: 'gnd' },
                { instance: 'ext', pin: 'gnd' },
              ],
            },
            {
              id: 'btnNet',
              pins: [
                { instance: 'mcu', pin: 'btn' },
                { instance: 'ext', pin: 'out' },
              ],
            },
            {
              id: 'd0Net',
              pins: [
                { instance: 'mcu', pin: 'd0' },
                { instance: 'load', pin: 'in' },
              ],
            },
          ],
        },
        { execution: 'throughput', wasmShards },
      );
      const instances = (board as unknown as { instances: readonly Instance[] }).instances;
      return { board, mcu: instances[0]! };
    };

    const js = runCase(false);
    const wasm = runCase(true);
    try {
      js.board.runUntil(3_000);
      wasm.board.runUntil(3_000);
      expect([...wasm.mcu.states]).toEqual([...js.mcu.states]);
      expect(wasm.board.readPinSamples!()).toEqual(js.board.readPinSamples!());
      expect(wasm.mcu.states.get('hiCount') as number).toBeGreaterThan(0);
      expect(wasm.mcu.states.get('beforeWriteOk') as number).toBeGreaterThan(0);
      expect(wasm.mcu.states.get('d0Score') as number).toBeGreaterThan(0);
      expect(wasm.mcu.states.get('voltReads')).toBe(wasm.mcu.states.get('hiCount'));

      const jit = wasm.mcu.jits[0]!;
      const wasmPcMap = (
        jit.direct?.session as unknown as { wasmPcMap?: ReadonlyMap<number, unknown> } | undefined
      )?.wasmPcMap;
      expect(wasmPcMap).toBeDefined();
      expect(wasmPcMap!.has(0)).toBe(true);
      expect(wasmPcMap!.has(1)).toBe(true);
      expect(wasmPcMap!.has(2)).toBe(false);
      expect(directJitStats(jit)?.directCalls ?? 0).toBeGreaterThan(0);
    } finally {
      js.board.dispose();
      wasm.board.dispose();
    }
  });

  it('compiles 74HC573 derived + branch-bailout latch reaction and checks dynamic skipGuard in Wasm (#446-B)', () => {
    const makeMcu = () => {
      const b = createDeviceBuilder({ name: 'Hc573Mcu' });
      b.memory({ name: 'code', length: 16 });
      b.state({ name: 'pc', type: types.number, initial: 0 });
      b.state({ name: 'phase', type: types.number, initial: 0 });
      b.pin({ name: 'vdd' });
      b.pin({ name: 'gnd' });
      b.pin({ name: 'd0', low: 0.8, high: 2.0 });
      b.pin({ name: 'le', low: 0.8, high: 2.0 });
      b.pin({ name: 'qIn', low: 0.8, high: 2.0 });
      return b.finish();
    };

    const makeLatch = () => {
      const b = createDeviceBuilder({ name: 'Hc573Latch' });
      b.pin({ name: 'd0', low: 0.8, high: 2.0 });
      b.pin({ name: 'le', low: 0.8, high: 2.0 });
      b.pin({ name: 'oe', low: 0.8, high: 2.0 });
      b.pin({ name: 'q0' });
      b.pin({ name: 'vdd' });
      b.pin({ name: 'gnd' });
      b.channel({
        name: 'latch',
        direction: 'output',
        type: types.number,
        capacity: 8,
      });
      b.state({ name: 'stored', type: types.number, initial: 0 });
      b.state({ name: 'followState', type: types.number, initial: 0 });

      b.pureFn(
        {
          name: 'bit',
          params: [{ name: 'level', type: types.logic }],
          returns: types.number,
        },
        (body, { level }) => {
          body.if(body.equal(types.logic, level, types.logic.members.high), (y) => {
            y.returnValue(y.constant(types.number, 1));
          });
          body.returnValue(body.constant(types.number, 0));
        },
      );

      b.pureFn(
        {
          name: 'dataByte',
          params: [],
          returns: types.number,
        },
        (body) => {
          body.returnValue(
            body.callPureValue('bit', types.number, body.field(body.readSample('d0'), 'level')),
          );
        },
      );

      b.derived({ name: 'outputsEnabled', type: types.bool }, (body) => {
        body.returnValue(
          body.equal(
            types.logic,
            body.field(body.readSample('oe'), 'level'),
            types.logic.members.low,
          ),
        );
      });

      b.derived({ name: 'inputs', type: types.number }, (body) => {
        body.returnValue(body.callPureValue('dataByte', types.number));
      });

      b.fn({ name: 'publishQ', params: [] }, (body) => {
        body.if(
          body.not(body.readDerived('outputsEnabled', types.bool)),
          (y) => {
            y.writeIntent('q0', y.combineIntents());
          },
          (n) => {
            n.if(
              n.equal(
                types.number,
                n.readState('stored', types.number),
                n.constant(types.number, 1),
              ),
              (hi) => {
                hi.writeIntent('q0', hi.combineIntents(hi.resistor(hi.pin('vdd'), 25)));
              },
              (lo) => {
                lo.writeIntent('q0', lo.combineIntents(lo.resistor(lo.pin('gnd'), 25)));
              },
            );
          },
        );
      });

      b.start((body) => {
        body.send('latch', body.readState('stored', types.number));
        body.call('publishQ');
      });

      b.on({ name: 'follow', sourcePath: ['followState'] }, (body) => {
        body.if(
          body.notEqual(
            types.logic,
            body.field(body.readSample('le'), 'level'),
            types.logic.members.high,
          ),
          (y) => {
            y.return();
          },
        );
        const cur = body.readDerived('inputs', types.number);
        body.if(body.notEqual(types.number, cur, body.readState('stored', types.number)), (y) => {
          y.writeState('stored', cur);
          y.send('latch', cur);
          y.call('publishQ');
        });
      });

      b.reaction(
        {
          name: 'follow0',
          sourcePath: ['d0', 'sample', 'level'],
          sourceType: types.logic,
          previous: 'previous',
          current: 'current',
          captures: [],
        },
        {},
        (body) => {
          body.if(
            body.notEqual(
              types.logic,
              body.field(body.readSample('le'), 'level'),
              types.logic.members.high,
            ),
            (y) => {
              y.return();
            },
          );
          body.writeState(
            'followState',
            body.add(body.readState('followState', types.number), body.constant(types.number, 1)),
          );
        },
      );

      b.reaction(
        {
          name: 'latchEdge',
          sourcePath: ['le', 'sample', 'level'],
          sourceType: types.logic,
          previous: 'previous',
          current: 'current',
          captures: [],
        },
        {},
        (body, { previous, current }) => {
          body.if(
            body.and(body.equal(types.logic, current, types.logic.members.high), (r) =>
              r.notEqual(types.logic, previous, types.logic.members.high),
            ),
            (y) => {
              const value = y.readDerived('inputs', types.number);
              y.if(y.notEqual(types.number, value, y.readState('stored', types.number)), (ch) => {
                ch.writeState('stored', value);
                ch.send('latch', value);
                ch.call('publishQ');
              });
            },
            (n) => {
              n.if(
                n.and(n.notEqual(types.logic, current, types.logic.members.high), (r) =>
                  r.equal(types.logic, previous, types.logic.members.high),
                ),
                (y) => {
                  const value = y.readDerived('inputs', types.number);
                  y.if(
                    y.notEqual(types.number, value, y.readState('stored', types.number)),
                    (ch) => {
                      ch.writeState('stored', value);
                      ch.send('latch', value);
                      ch.call('publishQ');
                    },
                  );
                },
              );
            },
          );
        },
      );

      return b.finish();
    };

    const runCase = (wasmShards: boolean) => {
      const mcuModel = makeMcu();
      const latchModel = makeLatch();
      const sent: unknown[] = [];
      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model: mcuModel,
          create: (ctx) => {
            const reg = ctx.attachJit({
              entry: 'cpu',
              code: 'code',
              pc: 'pc',
              translate: (({ pc }, block) => {
                // Sequence across phases:
                // 0: initialize d0=0, le=0
                // 1..20: pulse le high/low while d0=0 (value === stored === 0 -> no bailout)
                // 21: set d0=1 while le=0 (guarded follow0 skipped in Wasm)
                // 22: pulse le=1 (value=1 !== stored=0 -> branch bailout -> q0=high, send(1))
                // 23..40: drop le=0 and repeat pulses while d0=1 (value === stored === 1 -> no bailout)
                // 41: raise le=1 (transparent), then 42: change d0=0 while le=1 (dynamic skipGuard -> follow0 runs)
                // 43: drop le=0, hold
                const nextPc = pc < 43 ? pc + 1 : 43;
                block.instruction({ pc, nextPc }, (body) => {
                  const gnd = body.combineIntents(body.resistor(body.pin('gnd'), 25));
                  const vdd = body.combineIntents(body.resistor(body.pin('vdd'), 25));
                  if (pc === 0) {
                    body.writeIntent('d0', gnd);
                    body.writeIntent('le', gnd);
                  } else if (pc >= 1 && pc <= 20) {
                    body.writeIntent('le', (pc & 1) === 1 ? vdd : gnd);
                  } else if (pc === 21) {
                    body.writeIntent('d0', vdd);
                  } else if (pc === 22) {
                    body.writeIntent('le', vdd);
                  } else if (pc >= 23 && pc <= 40) {
                    body.writeIntent('le', (pc & 1) === 1 ? gnd : vdd);
                  } else if (pc === 41) {
                    body.writeIntent('le', vdd);
                  } else if (pc === 42) {
                    body.writeIntent('d0', gnd);
                  } else {
                    body.writeIntent('le', gnd);
                  }
                  body.writeState('phase', body.constant(types.number, pc));
                  body.elapse(body.constant(types.number, 10));
                });
                return block.finish();
              }) as JitTranslate,
            });
            return { sync() {}, dispose: () => reg.dispose() };
          },
        },
        {
          id: 'latch',
          model: latchModel,
          create: () => ({
            sync: (batch) => {
              for (const msg of batch.outputs.latch ?? []) sent.push(msg.value);
            },
            dispose() {},
          }),
        },
      ]);

      const board = createBoard(
        lib,
        {
          instances: [
            { id: 'mcu', type: 'mcu' },
            { id: 'latch', type: 'latch' },
          ],
          nets: [
            {
              id: 'vdd',
              voltage: 3.3,
              pins: [
                { instance: 'mcu', pin: 'vdd' },
                { instance: 'latch', pin: 'vdd' },
              ],
            },
            {
              id: 'gnd',
              voltage: 0,
              pins: [
                { instance: 'mcu', pin: 'gnd' },
                { instance: 'latch', pin: 'gnd' },
                { instance: 'latch', pin: 'oe' },
              ],
            },
            {
              id: 'd0',
              pins: [
                { instance: 'mcu', pin: 'd0' },
                { instance: 'latch', pin: 'd0' },
              ],
            },
            {
              id: 'le',
              pins: [
                { instance: 'mcu', pin: 'le' },
                { instance: 'latch', pin: 'le' },
              ],
            },
            {
              id: 'q0',
              pins: [
                { instance: 'mcu', pin: 'qIn' },
                { instance: 'latch', pin: 'q0' },
              ],
            },
          ],
        },
        { execution: 'throughput', wasmShards },
      );
      const instances = (board as unknown as { instances: readonly Instance[] }).instances;
      return { board, mcu: instances[0]!, latch: instances[1]!, sent };
    };

    const js = runCase(false);
    const wasm = runCase(true);
    try {
      js.board.runUntil(230);
      wasm.board.runUntil(230);
      expect([...wasm.mcu.states]).toEqual([...js.mcu.states]);
      expect([...wasm.latch.states]).toEqual([...js.latch.states]);
      expect(wasm.sent).toEqual([0, 1]);
      expect(wasm.sent).toEqual(js.sent);

      js.board.runUntil(600);
      wasm.board.runUntil(600);
      expect([...wasm.mcu.states]).toEqual([...js.mcu.states]);
      expect([...wasm.latch.states]).toEqual([...js.latch.states]);
      expect(wasm.board.readPinSamples!()).toEqual(js.board.readPinSamples!());
      expect(wasm.sent).toEqual([0, 1, 0]);
      expect(wasm.sent).toEqual(js.sent);

      const host = wasm.board as unknown as JitRuntimeHost;
      const layout = buildMcuLayout(host, wasm.mcu);
      const bridge = createBoardWasmBridge(host, wasm.mcu, layout)!;
      const diag = wasmBridgeDiagnostics.get(bridge)!;
      expect(diag.compiledReactionIndices).toContain(layout.pins.get('le')!);
    } finally {
      js.board.dispose();
      wasm.board.dispose();
    }
  });

  it('settles zero-duration redirect fused writes via Wasm bridge and falls back cleanly on bailout (#446-B)', () => {
    const mcuModel = (() => {
      const b = createDeviceBuilder({ name: 'ZeroDurHc573Mcu' });
      b.memory({ name: 'code', length: 16 });
      b.state({ name: 'pc', type: types.number, initial: 0 });
      b.state({ name: 'rounds', type: types.number, initial: 0 });
      b.pin({ name: 'vdd' });
      b.pin({ name: 'gnd' });
      b.pin({ name: 'd0', low: 0.8, high: 2.0 });
      b.pin({ name: 'le', low: 0.8, high: 2.0 });
      b.pin({ name: 'qIn', low: 0.8, high: 2.0 });
      return b.finish();
    })();

    const latchModel = (() => {
      const b = createDeviceBuilder({ name: 'ZeroDurHc573Latch' });
      b.pin({ name: 'd0', low: 0.8, high: 2.0 });
      b.pin({ name: 'le', low: 0.8, high: 2.0 });
      b.pin({ name: 'oe', low: 0.8, high: 2.0 });
      b.pin({ name: 'q0' });
      b.pin({ name: 'vdd' });
      b.pin({ name: 'gnd' });
      b.channel({ name: 'latch', direction: 'output', type: types.number, capacity: 8 });
      b.state({ name: 'stored', type: types.number, initial: 0 });
      b.state({ name: 'checks', type: types.number, initial: 0 });

      b.derived({ name: 'inputs', type: types.number }, (body) => {
        body.if(
          body.equal(
            types.logic,
            body.field(body.readSample('d0'), 'level'),
            types.logic.members.high,
          ),
          (y) => y.returnValue(y.constant(types.number, 1)),
        );
        body.returnValue(body.constant(types.number, 0));
      });

      b.fn({ name: 'publishQ', params: [] }, (body) => {
        body.if(
          body.equal(
            types.number,
            body.readState('stored', types.number),
            body.constant(types.number, 1),
          ),
          (hi) => hi.writeIntent('q0', hi.combineIntents(hi.resistor(hi.pin('vdd'), 25))),
          (lo) => lo.writeIntent('q0', lo.combineIntents(lo.resistor(lo.pin('gnd'), 25))),
        );
      });

      b.start((body) => {
        body.send('latch', body.readState('stored', types.number));
        body.call('publishQ');
      });

      b.reaction(
        {
          name: 'latchEdge',
          sourcePath: ['le', 'sample', 'level'],
          sourceType: types.logic,
          previous: 'previous',
          current: 'current',
          captures: [],
        },
        {},
        (body, { previous, current }) => {
          body.writeState(
            'checks',
            body.add(body.readState('checks', types.number), body.constant(types.number, 1)),
          );
          body.if(
            body.and(body.equal(types.logic, current, types.logic.members.high), (r) =>
              r.notEqual(types.logic, previous, types.logic.members.high),
            ),
            (y) => {
              const v = y.readDerived('inputs', types.number);
              y.if(y.notEqual(types.number, v, y.readState('stored', types.number)), (ch) => {
                ch.writeState('stored', v);
                ch.send('latch', v);
                ch.call('publishQ');
              });
            },
          );
        },
      );

      return b.finish();
    })();

    const runCase = (wasmShards: boolean) => {
      const sent: unknown[] = [];
      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model: mcuModel,
          create: (ctx) => {
            const reg = ctx.attachJit({
              entry: 'cpu',
              code: 'code',
              pc: 'pc',
              translate: (({ pc }, block) => {
                // pc 0: initialize d0=0, le=0 (10ps)
                // pc 1: toggle le=1 with zero-duration redirect(2, 0) (non-bailout: d0 === stored === 0)
                // pc 2: drop le=0 (10ps), increment rounds; on round 5 set d0=1 -> round 6 bails out at pc 1!
                if (pc === 0) {
                  block.instruction({ pc, nextPc: 1 }, (body) => {
                    const gnd = body.combineIntents(body.resistor(body.pin('gnd'), 25));
                    body.writeIntent('d0', gnd);
                    body.writeIntent('le', gnd);
                    body.elapse(body.constant(types.number, 10));
                  });
                } else if (pc === 1) {
                  block.instruction({ pc, nextPc: 2 }, (body) => {
                    const vdd = body.combineIntents(body.resistor(body.pin('vdd'), 25));
                    body.writeIntent('le', vdd);
                    body.redirect(body.constant(types.number, 2), body.constant(types.number, 0));
                  });
                } else {
                  block.instruction({ pc: 2, nextPc: 1 }, (body) => {
                    const gnd = body.combineIntents(body.resistor(body.pin('gnd'), 25));
                    const vdd = body.combineIntents(body.resistor(body.pin('vdd'), 25));
                    const nextRound = body.add(
                      body.readState('rounds', types.number),
                      body.constant(types.number, 1),
                    );
                    body.writeState('rounds', nextRound);
                    body.writeIntent('le', gnd);
                    body.if(
                      body.equal(types.number, nextRound, body.constant(types.number, 5)),
                      (y) => y.writeIntent('d0', vdd),
                    );
                    body.elapse(body.constant(types.number, 10));
                  });
                }
                return block.finish();
              }) as JitTranslate,
            });
            return { sync() {}, dispose: () => reg.dispose() };
          },
        },
        {
          id: 'latch',
          model: latchModel,
          create: () => ({
            sync: (batch) => {
              for (const msg of batch.outputs.latch ?? []) sent.push(msg.value);
            },
            dispose() {},
          }),
        },
      ]);

      const board = createBoard(
        lib,
        {
          instances: [
            { id: 'mcu', type: 'mcu' },
            { id: 'latch', type: 'latch' },
          ],
          nets: [
            {
              id: 'vdd',
              voltage: 3.3,
              pins: [
                { instance: 'mcu', pin: 'vdd' },
                { instance: 'latch', pin: 'vdd' },
              ],
            },
            {
              id: 'gnd',
              voltage: 0,
              pins: [
                { instance: 'mcu', pin: 'gnd' },
                { instance: 'latch', pin: 'gnd' },
                { instance: 'latch', pin: 'oe' },
              ],
            },
            {
              id: 'd0',
              pins: [
                { instance: 'mcu', pin: 'd0' },
                { instance: 'latch', pin: 'd0' },
              ],
            },
            {
              id: 'le',
              pins: [
                { instance: 'mcu', pin: 'le' },
                { instance: 'latch', pin: 'le' },
              ],
            },
            {
              id: 'q0',
              pins: [
                { instance: 'mcu', pin: 'qIn' },
                { instance: 'latch', pin: 'q0' },
              ],
            },
          ],
        },
        { execution: 'throughput', wasmShards },
      );
      const instances = (board as unknown as { instances: readonly Instance[] }).instances;
      return { board, mcu: instances[0]!, latch: instances[1]!, sent };
    };

    const js = runCase(false);
    const wasm = runCase(true);
    try {
      js.board.runUntil(200);
      wasm.board.runUntil(200);
      expect([...wasm.mcu.states]).toEqual([...js.mcu.states]);
      expect([...wasm.latch.states]).toEqual([...js.latch.states]);
      expect(wasm.board.readPinSamples!()).toEqual(js.board.readPinSamples!());
      expect(wasm.sent).toEqual([0, 1]);
      expect(wasm.sent).toEqual(js.sent);
      expect(wasm.latch.states.get('checks') as number).toBeGreaterThanOrEqual(30);
    } finally {
      js.board.dispose();
      wasm.board.dispose();
    }
  });

  it('never routes threshold-mismatched tracked switched-net pins through stale extPins (#446-B)', () => {
    const mcuModel = (() => {
      const b = createDeviceBuilder({ name: 'McuMismatchedThreshold' });
      b.memory({ name: 'code', length: 16 });
      b.state({ name: 'pc', type: types.number, initial: 0 });
      b.state({ name: 'rounds', type: types.number, initial: 0 });
      b.pin({ name: 'vdd' });
      b.pin({ name: 'gnd' });
      b.pin({ name: 'd0', low: 0.8, high: 2.0 });
      b.pin({ name: 'le', low: 0.8, high: 2.0 });
      return b.finish();
    })();

    const peerModel = (() => {
      const b = createDeviceBuilder({ name: 'BusObserverPeer' });
      b.pin({ name: 'p', low: 0.8, high: 2.0 });
      b.derived({ name: 'pLevel', type: types.logic }, (body) => {
        body.returnValue(body.field(body.readSample('p'), 'level'));
      });
      return b.finish();
    })();

    const latchModel = (() => {
      const b = createDeviceBuilder({ name: 'LatchDifferentThreshold' });
      b.pin({ name: 'le', low: 0.8, high: 2.0 });
      // Intentionally different threshold from peerModel.p so it cannot alias pinSlotToMcuSource on a 3-pin net.
      b.pin({ name: 'd0', low: 1.0, high: 2.2 });
      b.state({ name: 'stored', type: types.number, initial: -1 });
      b.state({ name: 'checks', type: types.number, initial: 0 });
      b.reaction(
        {
          name: 'onLeChange',
          sourcePath: ['le', 'sample', 'level'],
          sourceType: types.logic,
          previous: 'previous',
          current: 'current',
          captures: [],
        },
        {},
        (body, { current }) => {
          body.writeState(
            'checks',
            body.add(body.readState('checks', types.number), body.constant(types.number, 1)),
          );
          body.if(body.equal(types.logic, current, types.logic.members.high), (yes) => {
            yes.writeState(
              'stored',
              yes.select(
                types.number,
                yes.equal(
                  types.logic,
                  yes.field(yes.readSample('d0'), 'level'),
                  types.logic.members.high,
                ),
                (h) => h.constant(types.number, 1),
                (l) => l.constant(types.number, 0),
              ),
            );
          });
        },
      );
      return b.finish();
    })();

    const runCase = (wasmShards: boolean) => {
      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model: mcuModel,
          create: (ctx) => {
            const reg = ctx.attachJit({
              entry: 'cpu',
              code: 'code',
              pc: 'pc',
              translate: (({ pc }, block) => {
                // Alternate d0 high/low before raising le=1 each round inside Wasm.
                if (pc === 0) {
                  block.instruction({ pc: 0, nextPc: 1 }, (body) => {
                    const gnd = body.combineIntents(body.resistor(body.pin('gnd'), 25));
                    const vdd = body.combineIntents(body.resistor(body.pin('vdd'), 25));
                    const r = body.readState('rounds', types.number);
                    body.writeIntent('le', gnd);
                    body.if(
                      body.equal(
                        types.number,
                        body.remainder(r, body.constant(types.number, 2)),
                        body.constant(types.number, 0),
                      ),
                      (even) => even.writeIntent('d0', vdd),
                      (odd) => odd.writeIntent('d0', gnd),
                    );
                    body.elapse(body.constant(types.number, 10));
                  });
                } else {
                  block.instruction({ pc: 1, nextPc: 0 }, (body) => {
                    const vdd = body.combineIntents(body.resistor(body.pin('vdd'), 25));
                    body.writeIntent('le', vdd);
                    body.writeState(
                      'rounds',
                      body.add(
                        body.readState('rounds', types.number),
                        body.constant(types.number, 1),
                      ),
                    );
                    body.elapse(body.constant(types.number, 10));
                  });
                }
                return block.finish();
              }) as JitTranslate,
            });
            return { sync() {}, dispose: () => reg.dispose() };
          },
        },
        { id: 'peer', model: peerModel, create: () => ({ sync() {}, dispose() {} }) },
        { id: 'latch', model: latchModel, create: () => ({ sync() {}, dispose() {} }) },
      ]);

      const board = createBoard(
        lib,
        {
          instances: [
            { id: 'mcu', type: 'mcu' },
            { id: 'peerA', type: 'peer' },
            { id: 'latch', type: 'latch' },
          ],
          nets: [
            { id: 'vdd', voltage: 3.3, pins: [{ instance: 'mcu', pin: 'vdd' }] },
            { id: 'gnd', voltage: 0, pins: [{ instance: 'mcu', pin: 'gnd' }] },
            {
              id: 'd0',
              pins: [
                { instance: 'mcu', pin: 'd0' },
                { instance: 'peerA', pin: 'p' },
                { instance: 'latch', pin: 'd0' },
              ],
            },
            {
              id: 'le',
              pins: [
                { instance: 'mcu', pin: 'le' },
                { instance: 'latch', pin: 'le' },
              ],
            },
          ],
        },
        { execution: 'throughput', wasmShards },
      );
      const instances = (board as unknown as { instances: readonly Instance[] }).instances;
      return { board, mcu: instances[0]!, latch: instances[2]! };
    };

    const js = runCase(false);
    const wasm = runCase(true);
    try {
      // Check parity across even (d0=1 -> stored=1) and odd (d0=0 -> stored=0) cycles.
      js.board.runUntil(210);
      wasm.board.runUntil(210);
      expect([...wasm.mcu.states]).toEqual([...js.mcu.states]);
      expect([...wasm.latch.states]).toEqual([...js.latch.states]);
      expect(wasm.board.readPinSamples!()).toEqual(js.board.readPinSamples!());

      js.board.runUntil(230);
      wasm.board.runUntil(230);
      expect([...wasm.mcu.states]).toEqual([...js.mcu.states]);
      expect([...wasm.latch.states]).toEqual([...js.latch.states]);
      expect(wasm.board.readPinSamples!()).toEqual(js.board.readPinSamples!());
      expect(wasm.latch.states.get('checks') as number).toBeGreaterThanOrEqual(20);
    } finally {
      js.board.dispose();
      wasm.board.dispose();
    }
  });

  it('compiles serial SPI/I2C reaction with pure derived record and single-pin capture reads into WasmSwitchedBridge with zero JS exits and precise parity', () => {
    const mcuB = createDeviceBuilder({ name: 'SpiMcu' });
    mcuB.memory({ name: 'flash', length: 256 });
    mcuB.pin({ name: 'VDD' });
    mcuB.pin({ name: 'GND' });
    mcuB.pin({ name: 'SCLK', low: 0.8, high: 2.0 });
    mcuB.pin({ name: 'MOSI', low: 0.8, high: 2.0 });
    mcuB.pin({ name: 'CS', low: 0.8, high: 2.0 });
    const mcuModel = mcuB.finish();

    const oledB = createDeviceBuilder({ name: 'SerialOled' });
    const BusSnap = oledB.record({
      name: 'BusSnap',
      fields: {
        csActive: types.bool,
        mosiBit: types.number,
      },
    });
    oledB.pin({ name: 'SCLK', low: 0.8, high: 2.0 });
    oledB.pin({ name: 'MOSI', low: 0.8, high: 2.0 });
    oledB.pin({ name: 'CS', low: 0.8, high: 2.0 });
    oledB.state({ name: 'shift', type: types.number, initial: 0 });
    oledB.state({ name: 'bits', type: types.number, initial: 0 });
    oledB.state({ name: 'written', type: types.number, initial: 0 });
    oledB.memory({ name: 'gram', length: 64 });

    oledB.derived({ name: 'bus', type: BusSnap }, (d) => {
      const csActive = d.equal(
        types.logic,
        d.field(d.readSample('CS'), 'level'),
        types.logic.members.low,
      );
      const mosiBit = d.select(
        types.number,
        d.equal(types.logic, d.field(d.readSample('MOSI'), 'level'), types.logic.members.high),
        (t) => t.constant(types.number, 1),
        (f) => f.constant(types.number, 0),
      );
      d.returnValue(d.record(BusSnap, { csActive, mosiBit }));
    });

    oledB.reaction(
      {
        name: 'onSclk',
        sourcePath: ['SCLK', 'sample', 'level'],
        sourceType: types.logic,
        previous: 'prev',
        current: 'curr',
        captures: [
          { name: 'capMosi', type: types.logic },
          { name: 'capCs', type: types.sample },
        ],
      },
      {
        capMosi: (v) => v.returnValue(v.field(v.readSample('MOSI'), 'level')),
        capCs: (v) => v.returnValue(v.readSample('CS')),
      },
      (body, { previous, current, captures }) => {
        body.if(
          body.and(body.equal(types.logic, previous, types.logic.members.low), (r) =>
            r.equal(types.logic, current, types.logic.members.high),
          ),
          (rising) => {
            const snap = rising.readDerived('bus', BusSnap);
            const ok = rising.and(rising.field(snap, 'csActive'), (r) =>
              r.equal(types.logic, r.field(captures.capCs, 'level'), types.logic.members.low),
            );
            rising.if(ok, (active) => {
              const bitFromCap = active.select(
                types.number,
                active.equal(types.logic, captures.capMosi, types.logic.members.high),
                (t) => t.constant(types.number, 1),
                (f) => f.constant(types.number, 0),
              );
              const bit = active.bitAnd(active.field(snap, 'mosiBit'), bitFromCap);
              const nextShift = active.bitAnd(
                active.bitOr(
                  active.shiftLeft(
                    active.readState('shift', types.number),
                    active.constant(types.number, 1),
                  ),
                  bit,
                ),
                active.constant(types.number, 0xff),
              );
              const nextBits = active.add(
                active.readState('bits', types.number),
                active.constant(types.number, 1),
              );
              active.if(
                active.equal(types.number, nextBits, active.constant(types.number, 8)),
                (full) => {
                  const idx = full.readState('written', types.number);
                  full.store8('gram', idx, nextShift);
                  full.writeState('written', full.add(idx, full.constant(types.number, 1)));
                  full.writeState('bits', full.constant(types.number, 0));
                  full.writeState('shift', full.constant(types.number, 0));
                },
                (more) => {
                  more.writeState('shift', nextShift);
                  more.writeState('bits', nextBits);
                },
              );
            });
          },
        );
      },
    );
    const oledModel = oledB.finish();

    const payload = new Uint8Array(16);
    for (let i = 0; i < payload.length; i++) payload[i] = (0x5a + i * 19) & 0xff;

    const runScenario = (execution: 'throughput' | 'precise', wasmShards: boolean) => {
      const prog = new Uint8Array(64);
      const dv = new DataView(prog.buffer);
      // 0: CS=0, SCLK=0, r0=0 (byte idx), r1=7 (bit idx)
      // 4: MOSI = (payload[r0] >> r1) & 1; SCLK=1
      // 8: SCLK=0; advance r1/r0; loop to 4 while r0 < 16 else halt
      dv.setUint32(0, 1, true);
      dv.setUint32(4, 2, true);
      dv.setUint32(8, 3, true);
      dv.setUint32(12, 99, true);

      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model: mcuModel,
          create(ctx) {
            const clock = ctx.createClockDomain({ cyclePs: 100 });
            const bus = ctx.createAddressSpace({ name: 'bus', addressBits: 32, pageBits: 12 });
            bus.mapMemory({
              base: 0,
              size: 256,
              memory: 'flash',
              writable: false,
              executable: true,
            });
            ctx.loadBytes('flash', prog, 0);
            ctx.attachCpu({
              id: 'cpu0',
              isaId: 'spi-bitbang',
              clock,
              codeSpace: bus,
              powerPins: { high: 'VDD', low: 'GND' },
              registers: [
                { name: 'pc', type: 'u32', role: 'pc', initial: 0 },
                { name: 'r0', type: 'u32', initial: 0 },
                { name: 'r1', type: 'u32', initial: 7 },
                { name: 'r2', type: 'u32', initial: 0 },
              ],
              decodeInstruction(pc: number, code: Uint8Array, base: number, ir: CpuIrBuilder) {
                const op = new DataView(code.buffer, code.byteOffset, code.byteLength).getUint32(
                  pc - base,
                  true,
                );
                if (op === 1) {
                  ir.writePinDrive('CS', ir.constI32(0), 25);
                  ir.writePinDrive('SCLK', ir.constI32(0), 25);
                  ir.writePinDrive('MOSI', ir.constI32(0), 25);
                  ir.writeReg('r0', ir.constI32(0));
                  ir.writeReg('r1', ir.constI32(7));
                  ir.fallthrough(pc + 4);
                  return { size: 4, cycles: 1 };
                }
                if (op === 2) {
                  // Compute deterministic byte = (0x5a + r0 * 19) & 0xff, extract bit r1
                  const byteVal = ir.andI32(
                    ir.addI32(ir.constI32(0x5a), ir.mulI32(ir.readReg('r0'), ir.constI32(19))),
                    ir.constI32(0xff),
                  );
                  const bit = ir.andI32(ir.shrUI32(byteVal, ir.readReg('r1')), ir.constI32(1));
                  ir.writePinDrive('MOSI', bit, 25);
                  ir.writePinDrive('SCLK', ir.constI32(1), 25);
                  ir.fallthrough(pc + 4);
                  return { size: 4, cycles: 1 };
                }
                if (op === 3) {
                  ir.writePinDrive('SCLK', ir.constI32(0), 25);
                  const r1 = ir.readReg('r1');
                  const r0 = ir.readReg('r0');
                  const nextR1 = ir.select(
                    ir.eqzI32(r1),
                    ir.constI32(7),
                    ir.subI32(r1, ir.constI32(1)),
                  );
                  const nextR0 = ir.select(ir.eqzI32(r1), ir.addI32(r0, ir.constI32(1)), r0);
                  ir.writeReg('r1', nextR1);
                  ir.writeReg('r0', nextR0);
                  ir.condBranch(ir.ltUI32(nextR0, ir.constI32(payload.length)), 4, pc + 4);
                  return { size: 4, cycles: 1 };
                }
                ir.halt(pc);
                return { size: 4, cycles: 1 };
              },
            });
            return { sync() {}, dispose() {} };
          },
        },
        {
          id: 'oled',
          model: oledModel,
          create: () => ({ sync() {}, dispose() {} }),
        },
      ]);

      const board = createBoard(
        lib,
        {
          instances: [
            { id: 'mcu', type: 'mcu' },
            { id: 'oled', type: 'oled' },
          ],
          nets: [
            { id: 'vdd', voltage: 3.3, pins: [{ instance: 'mcu', pin: 'VDD' }] },
            { id: 'gnd', voltage: 0, pins: [{ instance: 'mcu', pin: 'GND' }] },
            {
              id: 'sclk',
              pins: [
                { instance: 'mcu', pin: 'SCLK' },
                { instance: 'oled', pin: 'SCLK' },
              ],
            },
            {
              id: 'mosi',
              pins: [
                { instance: 'mcu', pin: 'MOSI' },
                { instance: 'oled', pin: 'MOSI' },
              ],
            },
            {
              id: 'cs',
              pins: [
                { instance: 'mcu', pin: 'CS' },
                { instance: 'oled', pin: 'CS' },
              ],
            },
          ],
        },
        { execution, wasmShards },
      );

      let jsSettleCalls = 0;
      const bAny = board as unknown as {
        settleFusedSwitched?: (time: number, initiator?: Instance) => boolean;
      };
      if (typeof bAny.settleFusedSwitched === 'function') {
        const orig = bAny.settleFusedSwitched.bind(board);
        bAny.settleFusedSwitched = (time: number, initiator?: Instance) => {
          jsSettleCalls++;
          return orig(time, initiator);
        };
      }

      board.runUntil(200_000);
      const instances = (board as unknown as { instances: readonly Instance[] }).instances;
      const oled = instances[1]!;
      const gram = new Uint8Array(oled.memory('gram').slice(0, payload.length));
      const written = oled.states.get('written') as number;
      const cpuCores = (
        board as unknown as {
          cpuCores?: readonly { runtime?: { wasmBridge?: WasmSwitchedBridge } }[];
        }
      ).cpuCores;
      const bridgeRef = cpuCores?.[0]?.runtime?.wasmBridge;
      const diag = bridgeRef !== undefined ? wasmBridgeDiagnostics.get(bridgeRef) : undefined;
      const fusion = fusionReport(board);
      board.dispose();
      return { gram, written, diag, fusion, jsSettleCalls };
    };

    const preciseRes = runScenario('precise', false);
    const tpWasmRes = runScenario('throughput', true);

    expect(preciseRes.written).toBe(payload.length);
    expect([...preciseRes.gram]).toEqual([...payload]);
    expect(tpWasmRes.written).toBe(payload.length);
    expect([...tpWasmRes.gram]).toEqual([...payload]);

    // Verify the serial reaction with derived record + single-pin captures compiled into WasmSwitchedBridge!
    expect(tpWasmRes.diag).toBeDefined();
    expect(tpWasmRes.diag!.compiledReactionCount).toBe(1);
    expect(tpWasmRes.diag!.compiledReactionIndices).toEqual([2]); // SCLK pin index on mcu
    // After initial handle learning (first ~2 writes), all 128 SCLK rising edges execute in Wasm with zero JS reaction exits!
    expect(tpWasmRes.fusion.fusedSyncDispatches).toBeGreaterThanOrEqual(payload.length * 8);
    expect(tpWasmRes.jsSettleCalls).toBeLessThanOrEqual(4);
  });

  it('admits pure scalar state-expression-guarded reactions as skip guards and invalidates on state change (#162)', () => {
    const mcuBuilder = createDeviceBuilder({ name: 'StateGuardMcu' });
    mcuBuilder.pin({ name: 'vdd', low: 0.8, high: 2.0 });
    mcuBuilder.pin({ name: 'gnd', low: 0.8, high: 2.0 });
    mcuBuilder.pin({ name: 'tx', low: 0.8, high: 2.0 });
    mcuBuilder.pin({ name: 'wr', low: 0.8, high: 2.0 });
    mcuBuilder.memory({ name: 'code', length: 64 });
    mcuBuilder.state({ name: 'pc', type: types.number, initial: 0 });
    mcuBuilder.state({ name: 'count', type: types.number, initial: 0 });
    // MODER = 0x400 -> ((moder >> 10) & 3) == 1 (GPIO output, NOT AF=2!)
    mcuBuilder.state({ name: 'moder', type: types.number, initial: 0x400 });
    mcuBuilder.state({ name: 'guardHits', type: types.number, initial: 0 });

    // State-expression-guarded reaction on `tx` (mirrors usart1StartPC5)
    mcuBuilder.reaction(
      {
        name: 'txAfGuard',
        sourcePath: ['tx', 'sample', 'level'],
        sourceType: types.logic,
        previous: 'prev',
        current: 'curr',
        captures: [],
      },
      {},
      (r) => {
        r.if(
          r.equal(
            types.number,
            r.bitAnd(
              r.shiftRight(r.readState('moder', types.number), r.constant(types.number, 10)),
              r.constant(types.number, 3),
            ),
            r.constant(types.number, 2),
          ),
          (t) => {
            t.writeState(
              'guardHits',
              t.add(t.readState('guardHits', types.number), t.constant(types.number, 1)),
            );
          },
        );
      },
    );
    const mcuModel = mcuBuilder.finish();

    // Peripheral with a Wasm-compilable reaction on `wr` that samples `tx` (so WasmSwitchedBridge is active
    // and `tx` only has the state-guarded reaction `mcu.txAfGuard` as a directSync target)
    const periphBuilder = createDeviceBuilder({ name: 'StateGuardSink' });
    periphBuilder.pin({ name: 'tx', low: 0.8, high: 2.0 });
    periphBuilder.pin({ name: 'wr', low: 0.8, high: 2.0 });
    periphBuilder.state({ name: 'samples', type: types.number, initial: 0 });
    periphBuilder.reaction(
      {
        name: 'onWr',
        sourcePath: ['wr', 'sample', 'level'],
        sourceType: types.logic,
        previous: 'prev',
        current: 'curr',
        captures: [],
      },
      {},
      (r, { previous, current }) => {
        r.if(
          r.and(r.equal(types.logic, previous, types.logic.members.low), (x) =>
            x.equal(types.logic, current, types.logic.members.high),
          ),
          (t) => {
            const bit = t.select(
              types.number,
              t.equal(types.logic, t.field(t.readSample('tx'), 'level'), types.logic.members.high),
              (a) => a.constant(types.number, 1),
              (b) => b.constant(types.number, 0),
            );
            t.writeState('samples', t.add(t.readState('samples', types.number), bit));
          },
        );
      },
    );
    const periphModel = periphBuilder.finish();

    const makeTranslate =
      (flipModer: boolean): JitTranslate =>
      ({ pc: startPc }, block) => {
        if (startPc === 0) {
          block.instruction({ pc: 0, nextPc: 1 }, (body) => {
            const low = body.combineIntents(
              body.resistor(body.pin('gnd'), body.constant(types.number, 25)),
            );
            const high = body.combineIntents(
              body.resistor(body.pin('vdd'), body.constant(types.number, 25)),
            );
            body.writeIntent('wr', low);
            body.writeIntent('tx', low);
            body.elapse(body.constant(types.number, 2));
            body.writeIntent('tx', high);
            body.writeIntent('wr', high);
            body.elapse(body.constant(types.number, 2));
            body.writeState(
              'count',
              body.add(body.readState('count', types.number), body.constant(types.number, 1)),
            );
            body.if(
              body.lessThan(body.readState('count', types.number), body.constant(types.number, 10)),
              (t) => t.writeState('pc', t.constant(types.number, 0)),
              (e) => e.writeState('pc', e.constant(types.number, 1)),
            );
          });
        } else if (startPc === 1 && flipModer) {
          block.instruction({ pc: 1, nextPc: 2 }, (body) => {
            const low = body.combineIntents(
              body.resistor(body.pin('gnd'), body.constant(types.number, 25)),
            );
            body.writeState('moder', body.constant(types.number, 0x800));
            body.writeIntent('tx', low);
            body.elapse(body.constant(types.number, 2));
          });
        } else {
          block.instruction({ pc: startPc, nextPc: startPc }, (body) => {
            body.stop();
          });
        }
        return block.finish();
      };

    const runCase = (
      execution: 'throughput' | 'precise',
      wasmShards: boolean,
      flipModer: boolean,
    ) => {
      const lib = createDeviceLibrary([
        {
          id: 'mcu',
          model: mcuModel,
          create: (ctx) => {
            const reg = ctx.attachJit({
              entry: 'cpu',
              code: 'code',
              pc: 'pc',
              translate: makeTranslate(flipModer),
            });
            return { sync() {}, dispose: () => reg.dispose() };
          },
        },
        { id: 'sink', model: periphModel, create: () => ({ sync() {}, dispose() {} }) },
      ]);
      const board = createBoard(
        lib,
        {
          instances: [
            { id: 'mcu', type: 'mcu' },
            { id: 'sink', type: 'sink' },
          ],
          nets: [
            { id: 'vdd', voltage: 3.3, pins: [{ instance: 'mcu', pin: 'vdd' }] },
            { id: 'gnd', voltage: 0, pins: [{ instance: 'mcu', pin: 'gnd' }] },
            {
              id: 'tx',
              pins: [
                { instance: 'mcu', pin: 'tx' },
                { instance: 'sink', pin: 'tx' },
              ],
            },
            {
              id: 'wr',
              pins: [
                { instance: 'mcu', pin: 'wr' },
                { instance: 'sink', pin: 'wr' },
              ],
            },
          ],
        },
        { execution, wasmShards },
      );
      board.runUntil(10_000);
      const instances = (board as unknown as { instances: readonly Instance[] }).instances;
      const mcu = instances[0]!;
      const sink = instances[1]!;
      const guardHits = mcu.states.get('guardHits') as number;
      const samples = sink.states.get('samples') as number;
      const host = board as unknown as JitRuntimeHost;
      const layout = buildMcuLayout(host, mcu);
      const bridge = createBoardWasmBridge(host, mcu, layout);
      const diag = bridge !== undefined ? wasmBridgeDiagnostics.get(bridge) : undefined;
      const txIdx = layout.pins.get('tx')!;
      board.dispose();
      return { guardHits, samples, diag, txIdx };
    };

    // While moder=0x400 (state guard blocking), tx MUST be admitted into WasmSwitchedBridge skip guards!
    const guarded = runCase('throughput', true, false);
    expect(guarded.guardHits).toBe(0);
    expect(guarded.samples).toBe(10);
    expect(guarded.diag).toBeDefined();
    expect(guarded.diag!.admittedMcuPinIndices).toContain(guarded.txIdx);

    // When moder flips to 0x800 (AF=2), state guard stops blocking and txAfGuard fires with precise parity!
    const pr = runCase('precise', false, true);
    const tp = runCase('throughput', true, true);
    expect(tp.guardHits).toBe(pr.guardHits);
    expect(tp.guardHits).toBe(1);
    expect(tp.samples).toBe(pr.samples);
    expect(tp.samples).toBe(10);
  });
});
