import { combineIntents } from '@mica-js/compiler';
import { createDeviceBuilder, types } from '@mica-js/device-model';
import { describe, expect, it } from 'vitest';
import { createBoard, createDeviceLibrary } from '../runtime';
import { FUSION_PROBE, type BoardFusionReport } from '../runtime/board-fusion';
import type { Instance } from '../runtime/instance';
import type { JitRuntimeHost } from '../runtime/jit/stats';
import type { DirectJitLayout } from '../runtime/state';
import { createBoardWasmBridge } from '../runtime/wasm-bridge';
import type { Board, JitTranslate } from '../types';

function fusionReport(board: Board): BoardFusionReport {
  return (board as unknown as Record<symbol, () => BoardFusionReport>)[FUSION_PROBE]!();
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
      const pinNames = [...wasm.mcu.pins.keys()];
      const pinObjects = pinNames.map((n) => wasm.mcu.pins.get(n)!);
      const pinElectricalSlots = Int32Array.from(
        pinObjects.map((pin) => host.electricalSlots.get(pin) ?? -1),
      );
      const bank = wasm.mcu.directStateBank();
      const layout: DirectJitLayout = {
        stateNames: bank.stateNames,
        stateSlots: bank.stateSlots,
        memoryNames: [],
        states: new Map(bank.stateNames.map((n, i) => [n, i])),
        stateValues: bank.stateValues,
        memories: new Map(),
        memoryBanks: [],
        memoryViews: [],
        pinNames,
        pins: new Map(pinNames.map((n, i) => [n, i])),
        pinObjects,
        pinElectricalSlots,
      };
      const wasmBridge = createBoardWasmBridge(host, wasm.mcu, layout);
      expect(wasmBridge).toBeDefined();

      // Drive a switched-net pin (d0) through 2 boot intents first, then 2 steady intents across
      // separate shard keys, verifying stale handles invalidate and steady writes return 0 (Wasm fast path).
      const d0Idx = pinNames.indexOf('d0');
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
      const pinNames = [...wasm.mcu.pins.keys()];
      const pinObjects = pinNames.map((n) => wasm.mcu.pins.get(n)!);
      const pinElectricalSlots = Int32Array.from(
        pinObjects.map((pin) => host.electricalSlots.get(pin) ?? -1),
      );
      const bank = wasm.mcu.directStateBank();
      const layout: DirectJitLayout = {
        stateNames: bank.stateNames,
        stateSlots: bank.stateSlots,
        memoryNames: [],
        states: new Map(bank.stateNames.map((n, i) => [n, i])),
        stateValues: bank.stateValues,
        memories: new Map(),
        memoryBanks: [],
        memoryViews: [],
        pinNames,
        pins: new Map(pinNames.map((n, i) => [n, i])),
        pinObjects,
        pinElectricalSlots,
      };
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
});
