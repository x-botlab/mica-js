import { describe, expect, it } from 'vitest';
import { timePs } from '@mica-js/core';
import { Emitter } from '@mica-js/core/lifecycle';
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
import { createBackendClient, createBackendConnection } from './client.js';
import {
  BACKEND_ERROR_CODES,
  BACKEND_PROTOCOL_VERSION,
  backendDebugService,
  backendHostService,
  backendNetHostService,
  backendSimService,
  type BackendCapabilities,
  type BackendFault,
  type BackendNetFrame,
  type BackendNetLinkEvent,
  type BackendRunState,
  type BackendStartRequest,
  type IBackendSimService,
} from './protocol.js';
import { createWebSocketBackend, createWebSocketRpcPort, type WebSocketLike } from './ws-port.js';

function createMockWebSocketPair(): [WebSocketLike, WebSocketLike] {
  const listenersA = new Map<string, Set<(event: Event) => void>>();
  const listenersB = new Map<string, Set<(event: Event) => void>>();
  let openA = true;
  let openB = true;

  const dispatch = (map: Map<string, Set<(event: Event) => void>>, type: string, event: Event) => {
    for (const fn of [...(map.get(type) ?? [])]) fn(event);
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

const emptyPlacements = new Map();

const sampleRegistry: DeviceRegistry = {
  async open(lock) {
    return {
      lock,
      files: {
        'package.json': { size: 2, integrity: 'sha256:00' },
        'model.js': { size: 4, integrity: 'sha256:01' },
      },
      async read(path) {
        if (path === 'model.js') return new Uint8Array([1, 2, 3, 4]);
        if (path === 'package.json') return new Uint8Array([0x7b, 0x7d]);
        throw new Error(`Missing ${path}`);
      },
    };
  },
};

const baseCaps: BackendCapabilities = {
  protocolVersion: BACKEND_PROTOCOL_VERSION,
  backendId: 'remote-native',
  backendVersion: '0.2.0',
  supportedScenes: ['scene3d'],
  parallelPartitions: true,
  debug: false,
  hardwareBridge: false,
  maxTimeScale: 16,
};

function createStubSimService(overrides: Partial<IBackendSimService> = {}): IBackendSimService {
  const defaultState: BackendRunState = {
    status: 'paused',
    simTimePs: timePs(0),
    stepCount: 0,
    stepPs: timePs(2_000_000_000),
    timeScale: 1,
    timeLimitReached: false,
  };
  return {
    async handshake() {
      return baseCaps;
    },
    async start(req) {
      return {
        state: {
          ...defaultState,
          ...(req.maxVirtualTimePs === undefined ? {} : { maxVirtualTimePs: req.maxVirtualTimePs }),
        },
        models: [],
        physics: { bodyOrder: [] },
        initialSnapshot: {
          simTimePs: timePs(0),
          stepCount: 0,
          pose: { bodyPoses: new Float32Array(0) },
        },
      };
    },
    async reset() {
      return {
        simTimePs: timePs(0),
        stepCount: 0,
        pose: { bodyPoses: new Float32Array(0) },
      };
    },
    async stop() {},
    async advance(steps) {
      return {
        stepsExecuted: steps,
        stepCount: steps,
        simTimePs: timePs(steps * 2_000_000_000),
        timeLimitReached: false,
        stopReason: 'completed',
      };
    },
    async resume() {},
    async pause() {},
    async setTimeScale() {},
    async getState() {
      return defaultState;
    },
    async readSnapshot() {
      return { simTimePs: timePs(0), stepCount: 0 };
    },
    async callModelMethod() {
      return null;
    },
    async applyExternalWrench() {},
    async setTelemetry() {},
    onDidStateChange: () => () => {},
    onDidPoseFrame: () => () => {},
    onDidElectricalSnapshot: () => () => {},
    onDidSensorDebugSnapshot: () => () => {},
    onDidModelEvent: () => () => {},
    onDidDiagnostic: () => () => {},
    onDidFault: () => () => {},
    ...overrides,
  };
}

describe('BackendClient over CBOR WebSocket RpcPort (RFC 0036 v1)', () => {
  it('verifies handshake protocolVersion, batches host.read, forwards net frames, and transfers TypedArrays', async () => {
    const [clientSock, serverSock] = createMockWebSocketPair();
    const serverPort = createWebSocketRpcPort(serverSock);
    const serverRpc = createRpc(serverPort);

    const poseListeners = new Set<(frame: PhysicsWorldPoseFrame) => void>();
    const diagListeners = new Set<(d: { code: string; message: string }) => void>();
    const hostProxy = serverRpc.getProxy(backendHostService);
    const netProxy = serverRpc.getProxy(backendNetHostService);
    let capturedStartReq: BackendStartRequest | undefined;
    let receivedNetFrames: readonly BackendNetFrame[] = [];

    serverRpc.register(
      backendSimService,
      createStubSimService({
        async start(req) {
          capturedStartReq = req;
          diagListeners.forEach((fn) => fn({ code: 'boot/warn', message: 'pre-start diag' }));
          const pkgFiles = await hostProxy.read(
            { id: 'test:bot', version: '1.0.0', integrity: 'sha256:00' },
            ['package.json', 'model.js'],
          );
          expect(Object.keys(pkgFiles).sort()).toEqual(['model.js', 'package.json']);
          expect([...pkgFiles['model.js']!]).toEqual([1, 2, 3, 4]);

          const netUnsub = netProxy.onDidReceiveFrames((frames) => {
            receivedNetFrames = frames;
          });
          const portInfo = await netProxy.attachPort({
            portId: 'u1:eth0',
            instanceId: 'u1',
            interfaceId: 'eth0',
          });
          expect(portInfo.linkUp).toBe(true);
          await netProxy.sendFrames([
            { portId: 'u1:eth0', frame: new Uint8Array([0xff, 0xff, 0x01, 0x02]) },
          ]);
          await netProxy.detachPort('u1:eth0');
          netUnsub();

          return {
            state: {
              status: 'paused',
              simTimePs: timePs(0),
              stepCount: 0,
              stepPs: timePs(2_000_000_000),
              timeScale: 1,
              timeLimitReached: false,
            },
            models: [{ instanceId: 'u1', methods: ['ping'], events: ['onDidPing'] }],
            physics: { bodyOrder: [{ instanceId: 'u1', bodyId: 'chassis' }] },
            initialSnapshot: {
              simTimePs: timePs(0),
              stepCount: 0,
              pose: { bodyPoses: new Float32Array([1, 2, 3, 0, 0, 0, 1]) },
            },
            initialDiagnostics: [{ code: 'init/info', message: 'ready' }],
          };
        },
        async callModelMethod(_instanceId, method, params) {
          if (method === 'ping') return { echoed: params };
          return null;
        },
        async advance(steps, options) {
          const frame: PhysicsWorldPoseFrame = {
            bodyPoses: new Float32Array([4, 5, 6, 0, 0, 0, 1]),
            simTimeMs: steps * 2,
          };
          if (options?.emitTelemetry) {
            for (const fn of poseListeners) fn(frame);
          }
          return {
            stepsExecuted: steps,
            stepCount: steps,
            simTimePs: timePs(steps * 2_000_000_000),
            timeLimitReached: false,
            stopReason: 'completed',
            ...(options?.snapshot === undefined
              ? {}
              : {
                  snapshot: {
                    simTimePs: timePs(steps * 2_000_000_000),
                    stepCount: steps,
                    pose: frame,
                  },
                }),
            ...(options?.sampleEverySteps === undefined
              ? {}
              : {
                  samples: [{ simTimePs: timePs(2_000_000_000), stepCount: 1, pose: frame }],
                }),
          };
        },
        onDidPoseFrame: (listener) => {
          poseListeners.add(listener);
          return () => poseListeners.delete(listener);
        },
        onDidDiagnostic: (listener) => {
          diagListeners.add(listener);
          return () => diagListeners.delete(listener);
        },
      }),
    );

    const rxEmitter = new Emitter<readonly BackendNetFrame[]>();
    const linkEmitter = new Emitter<BackendNetLinkEvent>();
    const txLog: BackendNetFrame[] = [];

    const preStartDiags: string[] = [];
    const client = await createBackendClient(createWebSocketRpcPort(clientSock), {
      document: emptyDoc,
      placements: emptyPlacements,
      registry: sampleRegistry,
      groundRaster: { width: 2, height: 1, format: 'gray', data: new Uint8Array([10, 20]) },
      telemetry: { poseThrottleMs: 12, electrical: true },
      network: {
        onDidReceiveFrames: rxEmitter.event,
        onDidLinkChange: linkEmitter.event,
        async attachPort(spec) {
          return {
            portId: spec.portId,
            mac: new Uint8Array([0x02, 0, 0, 0, 0, 1]),
            mtu: 1500,
            linkUp: true,
          };
        },
        async updatePort() {},
        async detachPort() {},
        async sendFrames(frames) {
          txLog.push(...frames);
          rxEmitter.fire([{ portId: 'u1:eth0', frame: new Uint8Array([0xaa, 0xbb]) }]);
        },
      },
    });
    client.onDidDiagnostic((d) => preStartDiags.push(d.code));

    expect(capturedStartReq?.scene.kind).toBe('scene3d');
    expect(capturedStartReq?.scene.groundRaster?.data).toEqual(new Uint8Array([10, 20]));
    expect(capturedStartReq?.host?.network).toBe(true);
    expect(txLog).toHaveLength(1);
    expect(receivedNetFrames).toHaveLength(1);
    expect(client.initialDiagnostics).toEqual([{ code: 'init/info', message: 'ready' }]);
    expect([...client.initialSnapshot.pose!.bodyPoses]).toEqual([1, 2, 3, 0, 0, 0, 1]);
    expect(await client.getModel('u1')!.methods.ping!('hello')).toEqual({ echoed: 'hello' });

    const receivedPoses: PhysicsWorldPoseFrame[] = [];
    client.onDidPoseFrame((f) => receivedPoses.push(f));
    const adv = await client.advance(2, {
      snapshot: { pose: true },
      sampleEverySteps: 2,
      emitTelemetry: true,
    });
    expect(adv.stepsExecuted).toBe(2);
    expect(adv.samples).toHaveLength(1);
    expect(receivedPoses).toHaveLength(1);

    await client.dispose();
    serverRpc.dispose();
  });

  it('rejects unsupported protocolVersion during handshake', async () => {
    const [clientSock, serverSock] = createMockWebSocketPair();
    const serverRpc = createRpc(createWebSocketRpcPort(serverSock));
    serverRpc.register(
      backendSimService,
      createStubSimService({
        async handshake() {
          return { ...baseCaps, protocolVersion: 99 as unknown as 1 };
        },
      }),
    );

    await expect(createBackendConnection(createWebSocketRpcPort(clientSock))).rejects.toMatchObject(
      {
        code: BACKEND_ERROR_CODES.unsupportedProtocol,
      },
    );
    serverRpc.dispose();
  });

  it('supports connection reuse (start -> stop -> start) and surfaces abrupt disconnect', async () => {
    const [clientSock, serverSock] = createMockWebSocketPair();
    const serverRpc = createRpc(createWebSocketRpcPort(serverSock));
    let starts = 0;
    serverRpc.register(
      backendSimService,
      createStubSimService({
        async start() {
          starts += 1;
          return {
            state: {
              status: 'paused',
              simTimePs: timePs(0),
              stepCount: 0,
              stepPs: timePs(1_000_000_000),
              timeScale: 1,
              timeLimitReached: false,
            },
            models: [],
            initialSnapshot: { simTimePs: timePs(0), stepCount: 0 },
          };
        },
      }),
    );

    const conn = await createBackendConnection(createWebSocketRpcPort(clientSock));
    const s1 = await conn.startSession({
      document: emptyDoc,
      placements: emptyPlacements,
      registry: sampleRegistry,
    });
    await s1.stop();

    const s2 = await conn.startSession({
      document: emptyDoc,
      placements: emptyPlacements,
      registry: sampleRegistry,
    });
    expect(starts).toBe(2);

    const faults: BackendFault[] = [];
    s2.onDidFault((f) => faults.push(f));
    serverSock.close();
    await new Promise((r) => setTimeout(r, 10));
    expect(faults.some((f) => f.code === BACKEND_ERROR_CODES.disconnected)).toBe(true);
    await conn.dispose();
    serverRpc.dispose();
  });

  it('replays terminal onDidStateChange & onDidPoseFrame to late subscribers when timeLimitReached', async () => {
    const [clientSock, serverSock] = createMockWebSocketPair();
    const serverRpc = createRpc(createWebSocketRpcPort(serverSock));
    serverRpc.register(
      backendSimService,
      createStubSimService({
        async start() {
          return {
            state: {
              status: 'paused',
              simTimePs: timePs(0),
              stepCount: 0,
              stepPs: timePs(1_000_000_000),
              timeScale: 1,
              maxVirtualTimePs: timePs(0),
              timeLimitReached: true,
            },
            models: [],
            initialSnapshot: {
              simTimePs: timePs(0),
              stepCount: 0,
              pose: { bodyPoses: new Float32Array([7, 8, 9, 0, 0, 0, 1]) },
            },
          };
        },
      }),
    );

    const backend = createWebSocketBackend({
      url: 'ws://mock.local',
      createSocket: () => clientSock,
      autoResume: false,
    });
    const run = await backend.startRun({
      document: emptyDoc,
      placements: emptyPlacements,
      registry: sampleRegistry,
      maxVirtualTimePs: timePs(0),
    });

    const replayedStates: BackendRunState[] = [];
    const replayedPoses: PhysicsWorldPoseFrame[] = [];
    run.onDidStateChange((s) => replayedStates.push(s));
    run.onDidPoseFrame((p) => replayedPoses.push(p));

    expect(replayedStates).toHaveLength(1);
    expect(replayedStates[0]?.timeLimitReached).toBe(true);
    expect([...replayedPoses[0]!.bodyPoses]).toEqual([7, 8, 9, 0, 0, 0, 1]);

    await run.dispose();
    serverRpc.dispose();
  });

  it('propagates debug error codes over CBOR RPC and disconnects on dispose', async () => {
    const [clientSock, serverSock] = createMockWebSocketPair();
    const serverRpc = createRpc(createWebSocketRpcPort(serverSock));
    const target: DebugTargetDescriptor = {
      instanceId: 'mcu-1',
      deviceId: 'test:arm-mcu',
      kind: 'machine',
      architecture: 'arm',
      chip: 'stm32',
      endianness: 'little',
      addressBits: 32,
      addressSpaces: [{ id: 'code', title: 'Code', start: 0, size: 16, default: true }],
      registerGroups: [],
      exceptionFilters: [],
      capabilities: {
        breakpoints: true,
        stepInstruction: true,
        exceptionBreakpoints: false,
        disassembly: true,
      },
    };
    const continueListeners = new Set<(e: DebugContinueEvent) => void>();
    const stopListeners = new Set<(e: DebugStopEvent) => void>();

    serverRpc.register(
      backendSimService,
      createStubSimService({
        async handshake() {
          return { ...baseCaps, debug: true };
        },
      }),
    );
    serverRpc.register(backendDebugService, {
      getTargets: () => [target],
      setBreakpoints: async (_id, bps) =>
        bps.map((b) => ({
          id: b.id,
          verified: true,
          address: b.address,
          addressSpace: b.addressSpace ?? 'code',
        })),
      setExceptionBreakpoints: async () => {},
      pause: async () => {
        throw Object.assign(new Error('not halted'), { code: 'debug/unavailable-state' });
      },
      continue: async (id) => {
        continueListeners.forEach((fn) => fn({ instanceId: id, simTime: timePs(0) }));
      },
      stepInstruction: async () => ({ outcome: 'waiting', simTime: timePs(0) }),
      reset: async () => undefined,
      getExecutionState: async () => ({ pc: 0, halted: false, inIsr: false }),
      readRegisters: async () => ({ pc: 0 }),
      readMemory: async () => new Uint8Array([0x42]),
      disassemble: async () => [],
      onDidChangeTargets: () => () => {},
      onDidStop: (fn) => {
        stopListeners.add(fn);
        return () => stopListeners.delete(fn);
      },
      onDidContinue: (fn) => {
        continueListeners.add(fn);
        return () => continueListeners.delete(fn);
      },
    });

    const client = await createBackendClient(createWebSocketRpcPort(clientSock), {
      document: emptyDoc,
      placements: emptyPlacements,
      registry: sampleRegistry,
    });
    await expect(client.debug!.pause('mcu-1')).rejects.toBeInstanceOf(FusedRuntimeError);
    await expect(client.debug!.pause('mcu-1')).rejects.toMatchObject({
      code: 'debug/unavailable-state',
    });
    await client.dispose();
    await expect(client.debug!.readRegisters('mcu-1')).rejects.toMatchObject({
      code: 'debug/disconnected',
    });
    serverRpc.dispose();
  });
});
