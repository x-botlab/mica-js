import { describe, expect, it } from 'vitest';
import { timePs } from '@mica-js/core';
import { createRpc } from '@mica-js/core/rpc';
import type { DeviceRegistry } from '@mica-js/document/fused';
import type { Scene3DDocument } from '@mica-js/document/scene-3d';
import {
  FusedRuntimeError,
  type DebugContinueEvent,
  type DebugStopEvent,
  type DebugTargetDescriptor,
} from '@mica-js/sdk/fused';
import type { PhysicsWorldPoseFrame } from '@mica-js/sdk/view3d';
import { createBackendClient } from './client.js';
import {
  BACKEND_PROTOCOL_VERSION,
  backendDebugService,
  backendHostService,
  backendSimService,
  type BackendCapabilities,
} from './protocol.js';
import { createWebSocketBackend, createWebSocketRpcPort, type WebSocketLike } from './ws-port.js';

function createMockWebSocketPair(): [WebSocketLike, WebSocketLike] {
  const listenersA = new Map<string, Set<(event: Event) => void>>();
  const listenersB = new Map<string, Set<(event: Event) => void>>();
  let openA = true;
  let openB = true;

  const dispatch = (map: Map<string, Set<(event: Event) => void>>, type: string, event: Event) => {
    for (const fn of map.get(type) ?? []) fn(event);
  };

  const makeSocket = (
    selfListeners: Map<string, Set<(event: Event) => void>>,
    peerListeners: Map<string, Set<(event: Event) => void>>,
    isOpen: () => boolean,
    closeBoth: () => void,
  ): WebSocketLike => ({
    binaryType: 'arraybuffer',
    get readyState() {
      return isOpen() ? 1 : 3;
    },
    send(data) {
      const copy =
        data instanceof ArrayBuffer
          ? data.slice(0)
          : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
      queueMicrotask(() => {
        if (!isOpen()) return;
        dispatch(peerListeners, 'message', { data: copy } as MessageEvent<ArrayBuffer>);
      });
    },
    close() {
      closeBoth();
    },
    addEventListener(type, listener) {
      let set = selfListeners.get(type);
      if (set === undefined) {
        set = new Set();
        selfListeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type, listener) {
      selfListeners.get(type)?.delete(listener);
    },
  });

  const closeBoth = () => {
    if (!openA && !openB) return;
    openA = false;
    openB = false;
    dispatch(listenersA, 'close', {} as Event);
    dispatch(listenersB, 'close', {} as Event);
  };

  return [
    makeSocket(listenersA, listenersB, () => openA, closeBoth),
    makeSocket(listenersB, listenersA, () => openB, closeBoth),
  ];
}

const emptyDoc: Scene3DDocument = {
  version: 2,
  dependencies: {},
  instances: [],
  mounts: [],
  connections: [],
};

const emptyRegistry: DeviceRegistry = {
  async open(lock) {
    return {
      lock,
      files: { 'model.js': { size: 4, integrity: 'sha256:00' } },
      async read() {
        return new Uint8Array([1, 2, 3, 4]);
      },
    };
  },
};

describe('BackendClient over CBOR WebSocket RpcPort', () => {
  it('executes handshake, start, model calls, host callbacks, and Float32Array pose frames', async () => {
    const [clientSock, serverSock] = createMockWebSocketPair();
    const serverPort = createWebSocketRpcPort(serverSock);
    const serverRpc = createRpc(serverPort);

    const caps: BackendCapabilities = {
      protocolVersion: BACKEND_PROTOCOL_VERSION,
      backendId: 'remote-native',
      backendVersion: '0.1.0',
      parallelPartitions: true,
      debug: false,
      hardwareBridge: true,
      maxTimeScale: 16,
    };

    const poseListeners = new Set<(frame: PhysicsWorldPoseFrame) => void>();
    const hostProxy = serverRpc.getProxy(backendHostService);
    let readBytesFromHost: Uint8Array | undefined;

    serverRpc.register(backendSimService, {
      async handshake() {
        return caps;
      },
      async start() {
        readBytesFromHost = await hostProxy.read(
          { id: 'demo:bot', version: '1.0.0', integrity: 'sha256:00' },
          'model.js',
        );
        return {
          bodyOrder: [{ instanceId: 'car-1', bodyId: 'frame' }],
          models: [{ instanceId: 'car-1', methods: ['ping'], events: [] }],
          initialFrame: {
            bodyPoses: new Float32Array([0, 34, 0, 0, 0, 0, 1]),
          },
          capabilities: caps,
        };
      },
      async callModelMethod(_instanceId, method, params) {
        return { method, echo: params };
      },
      applyExternalWrench() {},
      setDebugTelemetry() {},
      setElectricalProbe() {},
      setSensorDebug() {},
      async step() {
        for (const fn of poseListeners) {
          fn({ bodyPoses: new Float32Array([10, 34, -5, 0, 0, 0, 1]) });
        }
      },
      async resume() {},
      async pause() {},
      setTimeScale() {},
      async reset() {},
      async dispose() {},
      onDidPoseFrame(listener) {
        poseListeners.add(listener);
        return () => poseListeners.delete(listener);
      },
      onDidReachTimeLimit() {
        return () => {};
      },
      onDidElectricalSnapshot() {
        return () => {};
      },
      onDidSensorDebugSnapshot() {
        return () => {};
      },
      onDidModelEvent() {
        return () => {};
      },
      onDidFault() {
        return () => {};
      },
    });

    const client = await createBackendClient(createWebSocketRpcPort(clientSock), {
      document: emptyDoc,
      registry: emptyRegistry,
    });

    expect(client.capabilities).toEqual(caps);
    expect(Array.from(readBytesFromHost ?? [])).toEqual([1, 2, 3, 4]);
    expect(client.initialFrame.bodyPoses).toBeInstanceOf(Float32Array);
    expect(Array.from(client.initialFrame.bodyPoses)).toEqual([0, 34, 0, 0, 0, 0, 1]);

    const reply = await client.getModel('car-1')?.methods.ping?.({ ok: true });
    expect(reply).toEqual({ method: 'ping', echo: { ok: true } });

    const receivedFrames: PhysicsWorldPoseFrame[] = [];
    const sub = client.onDidPoseFrame((f) => receivedFrames.push(f));
    await client.step(1);
    await new Promise((r) => setTimeout(r, 10));
    sub.dispose();

    expect(receivedFrames).toHaveLength(1);
    expect(receivedFrames[0]!.bodyPoses).toBeInstanceOf(Float32Array);
    expect(Array.from(receivedFrames[0]!.bodyPoses)).toEqual([10, 34, -5, 0, 0, 0, 1]);

    await client.dispose();
    serverRpc.dispose();
  });

  it('supports createWebSocketBackend handshake()', async () => {
    const backend = createWebSocketBackend({
      url: 'ws://127.0.0.1:9420',
      createSocket() {
        const [clientSock, serverSock] = createMockWebSocketPair();
        const serverRpc = createRpc(createWebSocketRpcPort(serverSock));
        serverRpc.register(backendSimService, {
          async handshake() {
            return {
              protocolVersion: BACKEND_PROTOCOL_VERSION,
              backendId: 'remote-native',
              backendVersion: '0.1.0',
              parallelPartitions: true,
              debug: true,
              hardwareBridge: true,
              maxTimeScale: 16,
            };
          },
          async start() {
            throw new Error('not called');
          },
          async callModelMethod() {
            return null;
          },
          applyExternalWrench() {},
          setDebugTelemetry() {},
          setElectricalProbe() {},
          setSensorDebug() {},
          async step() {},
          async resume() {},
          async pause() {},
          setTimeScale() {},
          async reset() {},
          async dispose() {},
          onDidPoseFrame: () => () => {},
          onDidReachTimeLimit: () => () => {},
          onDidElectricalSnapshot: () => () => {},
          onDidSensorDebugSnapshot: () => () => {},
          onDidModelEvent: () => () => {},
          onDidFault: () => () => {},
        });
        return clientSock;
      },
    });

    const caps = await backend.handshake();
    expect(caps.backendId).toBe('remote-native');
    expect(caps.debug).toBe(true);
  });

  it('round-trips mica.backend.debug.v1 over CBOR WebSocket when capabilities.debug is true', async () => {
    const [clientSock, serverSock] = createMockWebSocketPair();
    const serverRpc = createRpc(createWebSocketRpcPort(serverSock));

    const caps: BackendCapabilities = {
      protocolVersion: BACKEND_PROTOCOL_VERSION,
      backendId: 'remote-native',
      backendVersion: '0.1.0',
      parallelPartitions: true,
      debug: true,
      hardwareBridge: false,
      maxTimeScale: 8,
    };

    const initialTarget: DebugTargetDescriptor = {
      instanceId: 'u1',
      deviceId: 'demo:mcu',
      kind: 'machine',
      architecture: 'arm-cortex-m4',
      endianness: 'little',
      addressBits: 32,
      addressSpaces: [{ id: 'memory', title: 'RAM/Flash', start: 0, size: 0x10000, default: true }],
      exceptionFilters: [{ id: 'hardfault', title: 'HardFault', default: true }],
      capabilities: {
        breakpoints: true,
        stepInstruction: true,
        exceptionBreakpoints: true,
        disassembly: true,
      },
      registerGroups: [
        {
          id: 'core',
          title: 'Core',
          registers: [{ id: 'pc', name: 'PC', bits: 32, role: 'pc' }],
        },
      ],
    };
    const updatedTarget: DebugTargetDescriptor = {
      ...initialTarget,
      designator: 'U1',
    };

    const targetListeners = new Set<(targets: readonly DebugTargetDescriptor[]) => void>();
    const stopListeners = new Set<(event: DebugStopEvent) => void>();
    const continueListeners = new Set<(event: DebugContinueEvent) => void>();
    let exceptionFiltersApplied: readonly string[] = [];

    serverRpc.register(backendSimService, {
      async handshake() {
        return caps;
      },
      async start() {
        return {
          bodyOrder: [],
          models: [],
          initialFrame: { bodyPoses: new Float32Array(0) },
          capabilities: caps,
        };
      },
      async callModelMethod() {
        return null;
      },
      applyExternalWrench() {},
      setDebugTelemetry() {},
      setElectricalProbe() {},
      setSensorDebug() {},
      async step() {},
      async resume() {},
      async pause() {},
      setTimeScale() {},
      async reset() {},
      async dispose() {},
      onDidPoseFrame: () => () => {},
      onDidReachTimeLimit: () => () => {},
      onDidElectricalSnapshot: () => () => {},
      onDidSensorDebugSnapshot: () => () => {},
      onDidModelEvent: () => () => {},
      onDidFault: () => () => {},
    });

    serverRpc.register(backendDebugService, {
      async getTargets() {
        return [initialTarget];
      },
      async setBreakpoints(_instanceId, breakpoints) {
        return breakpoints.map((bp) => ({
          id: bp.id,
          verified: true,
          address: bp.address,
          addressSpace: bp.addressSpace ?? 'memory',
        }));
      },
      async setExceptionBreakpoints(_instanceId, filters) {
        exceptionFiltersApplied = filters;
      },
      async pause(instanceId) {
        const event: DebugStopEvent = {
          reason: 'pause',
          simTime: timePs(5000),
          instanceId,
          pc: 0x0800_0100,
        };
        for (const fn of stopListeners) fn(event);
        return event;
      },
      async continue(instanceId) {
        for (const fn of continueListeners) fn({ instanceId, simTime: timePs(5000) });
      },
      async stepInstruction(instanceId) {
        return {
          outcome: 'stopped',
          simTime: timePs(6000),
          stop: {
            reason: 'step',
            simTime: timePs(6000),
            instanceId,
            pc: 0x0800_0104,
          },
        };
      },
      async reset(instanceId, opts) {
        if (opts?.halt) {
          return { reason: 'reset', simTime: timePs(0), instanceId, pc: 0x0800_0000 };
        }
        return undefined;
      },
      async getExecutionState() {
        return { pc: 0x0800_0104, sp: 0x2000_1000, halted: true, inIsr: false };
      },
      async readRegisters() {
        return { r0: 42, pc: 0x0800_0104 };
      },
      async readMemory(_instanceId, _space, _address, length) {
        return new Uint8Array(Array.from({ length }, (_, idx) => idx & 0xff));
      },
      async disassemble(_instanceId, address) {
        return [
          {
            address,
            bytes: new Uint8Array([0x00, 0xbf]),
            mnemonic: 'nop',
            operands: '',
          },
        ];
      },
      onDidChangeTargets(listener) {
        targetListeners.add(listener);
        return () => targetListeners.delete(listener);
      },
      onDidStop(listener) {
        stopListeners.add(listener);
        return () => stopListeners.delete(listener);
      },
      onDidContinue(listener) {
        continueListeners.add(listener);
        return () => continueListeners.delete(listener);
      },
    });

    const client = await createBackendClient(createWebSocketRpcPort(clientSock), {
      document: emptyDoc,
      registry: emptyRegistry,
    });

    expect(client.debug).toBeDefined();
    const debug = client.debug!;
    expect(debug.getTargets()).toEqual([initialTarget]);

    const targetUpdates: Array<readonly DebugTargetDescriptor[]> = [];
    const stops: DebugStopEvent[] = [];
    const continues: DebugContinueEvent[] = [];
    const d1 = debug.onDidChangeTargets((targets) => targetUpdates.push(targets));
    const d2 = debug.onDidStop((event) => stops.push(event));
    const d3 = debug.onDidContinue((event) => continues.push(event));

    for (const fn of targetListeners) fn([updatedTarget]);
    await new Promise((r) => setTimeout(r, 10));
    expect(targetUpdates).toHaveLength(1);
    expect(debug.getTargets()).toEqual([updatedTarget]);

    const bps = await debug.setBreakpoints('u1', [{ id: 'bp1', address: 0x0800_0100 }]);
    expect(bps).toEqual([
      { id: 'bp1', verified: true, address: 0x0800_0100, addressSpace: 'memory' },
    ]);

    await debug.setExceptionBreakpoints('u1', ['hardfault']);
    expect(exceptionFiltersApplied).toEqual(['hardfault']);

    const paused = await debug.pause('u1');
    expect(paused.reason).toBe('pause');
    await debug.continue('u1');
    await new Promise((r) => setTimeout(r, 10));
    expect(stops.some((s) => s.reason === 'pause')).toBe(true);
    expect(continues).toEqual([{ instanceId: 'u1', simTime: 5000 }]);

    const stepResult = await debug.stepInstruction('u1');
    expect(stepResult.outcome).toBe('stopped');

    expect(await debug.reset('u1', { halt: true })).toMatchObject({ reason: 'reset', simTime: 0 });
    expect(await debug.reset('u1', { halt: false })).toBeUndefined();

    expect(await debug.getExecutionState('u1')).toEqual({
      pc: 0x0800_0104,
      sp: 0x2000_1000,
      halted: true,
      inIsr: false,
    });
    expect(await debug.readRegisters('u1', 'core')).toEqual({ r0: 42, pc: 0x0800_0104 });

    const mem = await debug.readMemory('u1', 'memory', 0x2000_0000, 4);
    expect(mem).toBeInstanceOf(Uint8Array);
    expect(Array.from(mem)).toEqual([0, 1, 2, 3]);

    const disasm = await debug.disassemble('u1', 0x0800_0100, 1);
    expect(disasm).toHaveLength(1);
    expect(disasm[0]!.bytes).toBeInstanceOf(Uint8Array);
    expect(Array.from(disasm[0]!.bytes)).toEqual([0x00, 0xbf]);

    d1.dispose();
    d2.dispose();
    d3.dispose();
    await client.dispose();
    serverRpc.dispose();
  });

  it('supports createWebSocketBackend startRun autoResume, reset, and socket cleanup', async () => {
    const events: string[] = [];
    let closedByDispose = false;
    const makeBackend = (autoResume: boolean) =>
      createWebSocketBackend({
        url: 'ws://127.0.0.1:9420',
        autoResume,
        poseThrottleMs: 12,
        createSocket() {
          const [clientSock, serverSock] = createMockWebSocketPair();
          const origClose = clientSock.close.bind(clientSock);
          clientSock.close = () => {
            closedByDispose = true;
            origClose();
          };
          const serverRpc = createRpc(createWebSocketRpcPort(serverSock));
          serverRpc.register(backendSimService, {
            async handshake() {
              return {
                protocolVersion: BACKEND_PROTOCOL_VERSION,
                backendId: 'remote-native',
                backendVersion: '0.1.0',
                parallelPartitions: false,
                debug: false,
                hardwareBridge: false,
                maxTimeScale: 4,
              };
            },
            async start(req) {
              events.push(`start:${req.poseThrottleMs}`);
              return {
                bodyOrder: [],
                models: [],
                initialFrame: { bodyPoses: new Float32Array(0) },
              };
            },
            async callModelMethod() {
              return null;
            },
            applyExternalWrench() {},
            setDebugTelemetry() {},
            setElectricalProbe() {},
            setSensorDebug() {},
            async step() {},
            async resume() {
              events.push('resume');
            },
            async pause() {
              events.push('pause');
            },
            setTimeScale() {},
            async reset() {
              events.push('reset');
            },
            async dispose() {
              events.push('dispose');
            },
            onDidPoseFrame: () => () => {},
            onDidReachTimeLimit: () => () => {},
            onDidElectricalSnapshot: () => () => {},
            onDidSensorDebugSnapshot: () => () => {},
            onDidModelEvent: () => () => {},
            onDidFault: () => () => {},
          });
          return clientSock;
        },
      });

    const runAuto = await makeBackend(true).startRun({
      document: emptyDoc,
      placements: new Map(),
      registry: emptyRegistry,
    });
    expect(runAuto.paused).toBeUndefined();
    await runAuto.reset?.();
    await runAuto.dispose();
    expect(events).toEqual(['start:12', 'resume', 'reset', 'resume', 'dispose']);
    expect(closedByDispose).toBe(true);

    events.length = 0;
    closedByDispose = false;
    const runPaused = await makeBackend(false).startRun({
      document: emptyDoc,
      placements: new Map(),
      registry: emptyRegistry,
    });
    expect(runPaused.paused).toBe(true);
    await runPaused.reset?.();
    await runPaused.dispose();
    expect(events).toEqual(['start:12', 'reset', 'dispose']);
    expect(closedByDispose).toBe(true);
  });

  it('routes corrupted CBOR frames to RpcEndpoint.onDidError without throwing uncaught', async () => {
    const [clientSock, serverSock] = createMockWebSocketPair();
    const clientRpc = createRpc(createWebSocketRpcPort(clientSock));
    const errors: Error[] = [];
    clientRpc.onDidError((err) => errors.push(err));

    // Send an invalid CBOR byte string (truncated tag/payload) directly to clientSock
    serverSock.send(new Uint8Array([0xd8, 85, 0x43, 1, 2, 3]));
    await new Promise((r) => setTimeout(r, 10));

    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors[0]!.name).toBe('RpcProtocolError');
    clientRpc.dispose();
  });

  it('fires backend/disconnected on unexpected close, preserves debug error codes, and toggles time limit handler', async () => {
    const [clientSock, serverSock] = createMockWebSocketPair();
    const serverRpc = createRpc(createWebSocketRpcPort(serverSock));

    const caps: BackendCapabilities = {
      protocolVersion: BACKEND_PROTOCOL_VERSION,
      backendId: 'remote-native',
      backendVersion: '0.1.0',
      parallelPartitions: false,
      debug: true,
      hardwareBridge: false,
      maxTimeScale: 4,
    };

    serverRpc.register(backendSimService, {
      async handshake() {
        return caps;
      },
      async start() {
        return {
          bodyOrder: [],
          models: [],
          initialFrame: { bodyPoses: new Float32Array(0) },
          capabilities: caps,
        };
      },
      async callModelMethod() {
        return null;
      },
      applyExternalWrench() {},
      setDebugTelemetry() {},
      setElectricalProbe() {},
      setSensorDebug() {},
      async step() {},
      async resume() {},
      async pause() {},
      setTimeScale() {},
      async reset() {},
      async dispose() {},
      onDidPoseFrame: () => () => {},
      onDidReachTimeLimit: () => () => {},
      onDidElectricalSnapshot: () => () => {},
      onDidSensorDebugSnapshot: () => () => {},
      onDidModelEvent: () => () => {},
      onDidFault: () => () => {},
    });

    serverRpc.register(backendDebugService, {
      async getTargets() {
        return [];
      },
      async setBreakpoints() {
        throw Object.assign(new Error('unknown target'), {
          name: 'DebugError',
          code: 'debug/unknown-target',
        });
      },
      async setExceptionBreakpoints() {},
      async pause() {
        throw Object.assign(new Error('bad state'), { code: 'debug/unavailable-state' });
      },
      async continue() {},
      async stepInstruction() {
        return { outcome: 'waiting', simTime: timePs(0) };
      },
      async reset() {
        return undefined;
      },
      async getExecutionState() {
        return { pc: 0, halted: true };
      },
      async readRegisters() {
        return {};
      },
      async readMemory() {
        return new Uint8Array(0);
      },
      async disassemble() {
        return [];
      },
      onDidChangeTargets: () => () => {},
      onDidStop: () => () => {},
      onDidContinue: () => () => {},
    });

    const client = await createBackendClient(createWebSocketRpcPort(clientSock), {
      document: emptyDoc,
      registry: emptyRegistry,
    });
    const faults: Array<{ code?: string; message: string }> = [];
    const faultSub = client.onDidFault((fault) => faults.push(fault));

    await expect(client.debug!.setBreakpoints('missing', [])).rejects.toSatisfy(
      (err: unknown) => err instanceof FusedRuntimeError && err.code === 'debug/unknown-target',
    );

    // Unexpected peer socket close triggers backend/disconnected fault
    serverSock.close();
    await new Promise((r) => setTimeout(r, 10));
    expect(faults).toEqual([
      {
        code: 'backend/disconnected',
        message: 'Backend connection closed unexpectedly.',
      },
    ]);

    // Subsequent debug calls after disconnect reject with debug/disconnected
    await expect(client.debug!.pause('u1')).rejects.toSatisfy(
      (err: unknown) => err instanceof FusedRuntimeError && err.code === 'debug/disconnected',
    );

    faultSub.dispose();
    await client.dispose();
    serverRpc.dispose();

    // Intentional dispose must NOT emit backend/disconnected; and maxVirtualTimePs gates onDidReachTimeLimit
    const makeLimitedBackend = () =>
      createWebSocketBackend({
        url: 'ws://127.0.0.1:9420',
        createSocket() {
          const [cSock, sSock] = createMockWebSocketPair();
          const sRpc = createRpc(createWebSocketRpcPort(sSock));
          sRpc.register(backendSimService, {
            async handshake() {
              return caps;
            },
            async start() {
              return {
                bodyOrder: [],
                models: [],
                initialFrame: { bodyPoses: new Float32Array(0) },
              };
            },
            async callModelMethod() {
              return null;
            },
            applyExternalWrench() {},
            setDebugTelemetry() {},
            setElectricalProbe() {},
            setSensorDebug() {},
            async step() {},
            async resume() {},
            async pause() {},
            setTimeScale() {},
            async reset() {},
            async dispose() {},
            onDidPoseFrame: () => () => {},
            onDidReachTimeLimit: () => () => {},
            onDidElectricalSnapshot: () => () => {},
            onDidSensorDebugSnapshot: () => () => {},
            onDidModelEvent: () => () => {},
            onDidFault: () => () => {},
          });
          return cSock;
        },
      });

    const unlimitedRun = await makeLimitedBackend().startRun({
      document: emptyDoc,
      placements: new Map(),
      registry: emptyRegistry,
    });
    const intentionalFaults: unknown[] = [];
    unlimitedRun.onDidFault?.((f) => intentionalFaults.push(f));
    expect(unlimitedRun.onDidReachTimeLimit).toBeUndefined();
    await unlimitedRun.dispose();
    expect(intentionalFaults).toEqual([]);

    const limitedRun = await makeLimitedBackend().startRun({
      document: emptyDoc,
      placements: new Map(),
      registry: emptyRegistry,
      maxVirtualTimePs: timePs(1000),
    });
    expect(limitedRun.onDidReachTimeLimit).toBeDefined();
    await limitedRun.dispose();
  });
});
