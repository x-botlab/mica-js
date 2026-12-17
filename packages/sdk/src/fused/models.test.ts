import { timePs } from '@mica-js/core';
import { Emitter } from '@mica-js/core/lifecycle';
import type { Disposable, Event } from '@mica-js/core/lifecycle';
import type {
  CpuAddressSpace,
  CpuClockDomain,
  CpuCoreHandle,
  CpuRegistration,
  DeviceContext,
  ProcessBatchRegistration,
  TopicMessage,
} from '@mica-js/simulator';
import { describe, expect, it, vi } from 'vitest';
import { ModelBinding } from './models.js';

function fakeContext(
  registerProcessBatch: (registration: ProcessBatchRegistration) => Disposable,
  overrides: Partial<DeviceContext> = {},
) {
  const topics = new Emitter<TopicMessage>();
  const context: DeviceContext = {
    props: Object.freeze({}),
    inputs: Object.freeze({}),
    memory: Object.freeze({}),
    topics: Object.freeze({
      onDidReceive: topics.event as Event<TopicMessage>,
      publish() {},
    }),
    reportError() {},
    registerProcessBatch,
    attachJit: () => ({ dispose() {} }),
    loadBytes() {},
    createClockDomain: () =>
      ({
        cyclePs: 1,
        setCyclePs() {},
        createTimer: () => ({ armAtPs() {}, armAfterCycles() {}, cancel() {}, dispose() {} }),
        dispose() {},
      }) as unknown as CpuClockDomain,
    createAddressSpace: () =>
      ({ mapMemory() {}, mapMmio() {}, dispose() {} }) as unknown as CpuAddressSpace,
    attachCpu: () =>
      ({
        handle: {} as unknown as CpuCoreHandle,
        stats: () => ({ cachedBlocks: 0, tier1Blocks: 0, tier2Regions: 0, wasmCacheHits: 0 }),
        dispose() {},
      }) as CpuRegistration,
    readPinLevel: () => -1,
    writePinDrive() {},
    bindState: () => ({
      read: () => 0 as never,
      write() {},
      onDidChange: () => ({ dispose() {} }),
    }),
    bindModelFunctions: () => ({}),
    ...overrides,
  };
  return { context, topics };
}

describe('fused ModelBinding context', () => {
  it('forwards registerProcessBatch to the simulator device context', () => {
    const registration: ProcessBatchRegistration = {
      process: { kind: 'start', index: 0 },
      loop: 0,
      stopBefore: 'deadline',
    };
    const released = vi.fn();
    const { context, topics } = fakeContext((received) => {
      expect(received).toBe(registration);
      return { dispose: released };
    });
    const binding = new ModelBinding({
      instanceId: 'probe',
      methods: { ping: { params: { type: 'null' }, returns: { type: 'null' } } },
      events: {},
      types: {},
      props: {},
      factory: (model) => {
        const subscription = model.registerProcessBatch(registration);
        return {
          methods: {
            ping() {
              subscription.dispose();
              return null;
            },
          },
          sync() {},
          dispose() {},
        };
      },
      report: () => {},
      blocked: () => undefined,
      now: () => timePs(0),
    });
    try {
      binding.create(context);
      expect(binding.invoke('ping', null)).toBeNull();
      expect(released).toHaveBeenCalledOnce();
      expect(topics.event).toBeDefined();
    } finally {
      binding.invalidate();
      topics.dispose();
    }
  });

  it('forwards CpuHost methods to the simulator device context', () => {
    const createClockDomain = vi.fn(
      () =>
        ({
          cyclePs: 1000,
          setCyclePs() {},
          createTimer: () => ({ armAtPs() {}, armAfterCycles() {}, cancel() {}, dispose() {} }),
          dispose() {},
        }) as unknown as CpuClockDomain,
    );
    const createAddressSpace = vi.fn(
      () => ({ mapMemory() {}, mapMmio() {}, dispose() {} }) as unknown as CpuAddressSpace,
    );
    const attachCpu = vi.fn(
      () =>
        ({
          handle: {} as unknown as CpuCoreHandle,
          stats: () => ({ cachedBlocks: 0, tier1Blocks: 0, tier2Regions: 0, wasmCacheHits: 0 }),
          dispose() {},
        }) as CpuRegistration,
    );
    const readPinLevel = vi.fn(() => 1 as const);
    const writePinDrive = vi.fn();

    const { context, topics } = fakeContext(() => ({ dispose() {} }), {
      createClockDomain,
      createAddressSpace,
      attachCpu,
      readPinLevel,
      writePinDrive,
    });
    const binding = new ModelBinding({
      instanceId: 'cpu-probe',
      methods: {},
      events: {},
      types: {},
      props: {},
      factory: (model) => {
        const clock = model.createClockDomain({ cyclePs: 1000 });
        const space = model.createAddressSpace({ name: 'sys', addressBits: 32 });
        model.attachCpu({
          id: 'cpu0',
          isaId: 'test',
          clock,
          codeSpace: space,
          registers: [{ name: 'pc', type: 'u32', role: 'pc' }],
          decodeInstruction: () => ({ size: 2, cycles: 1 }),
        });
        expect(model.readPinLevel('PA0')).toBe(1);
        model.writePinDrive('PA0', 0);
        model.writePinDrive('PA1', 1, 50);
        return { methods: {}, sync() {}, dispose() {} };
      },
      report: () => {},
      blocked: () => undefined,
      now: () => timePs(0),
    });
    try {
      binding.create(context);
      expect(createClockDomain).toHaveBeenCalledOnce();
      expect(createAddressSpace).toHaveBeenCalledOnce();
      expect(attachCpu).toHaveBeenCalledOnce();
      expect(readPinLevel).toHaveBeenCalledWith('PA0');
      expect(writePinDrive).toHaveBeenNthCalledWith(1, 'PA0', 0);
      expect(writePinDrive).toHaveBeenNthCalledWith(2, 'PA1', 1, 50);
    } finally {
      binding.invalidate();
      topics.dispose();
    }
  });
});
