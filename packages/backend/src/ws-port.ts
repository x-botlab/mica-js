import type { RpcPort } from '@mica-js/core/rpc';
import { createRpc } from '@mica-js/core/rpc';
import { decodeCbor, encodeCbor } from './cbor.js';
import { createBackendClient } from './client.js';
import { backendSimService, type BackendCapabilities } from './protocol.js';
import type { Scene3DBackend, Scene3DBackendRun, Scene3DBackendRunInput } from './types.js';

export interface WebSocketLike {
  binaryType: string;
  readonly readyState: number;
  send(data: ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
}

const WS_OPEN = 1;

function extractBinaryPayload(data: unknown): Uint8Array | undefined {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return undefined;
}

/**
 * Adapts a binary WebSocket speaking CBOR-encoded `@mica-js/core/rpc` messages into an `RpcPort`.
 */
export function createWebSocketRpcPort(socket: WebSocketLike): RpcPort {
  socket.binaryType = 'arraybuffer';
  const wrappedListeners = new Map<(event: Event) => void, (event: Event) => void>();

  return {
    postMessage(message: unknown) {
      if (socket.readyState !== WS_OPEN) {
        throw new Error('WebSocket RPC port is not open');
      }
      const encoded = encodeCbor(message);
      socket.send(encoded);
    },
    addEventListener(type: string, listener: (event: Event) => void) {
      if (type !== 'message') {
        socket.addEventListener(type, listener);
        return;
      }
      const wrapped = (event: Event) => {
        const raw = (event as MessageEvent<unknown>).data;
        const bytes = extractBinaryPayload(raw);
        if (bytes === undefined) return;
        let decoded: unknown;
        try {
          decoded = decodeCbor(bytes);
        } catch {
          listener({ data: undefined } as MessageEvent<unknown>);
          return;
        }
        listener({ data: decoded } as MessageEvent<unknown>);
      };
      wrappedListeners.set(listener, wrapped);
      socket.addEventListener('message', wrapped);
    },
    removeEventListener(type: string, listener: (event: Event) => void) {
      if (type !== 'message') {
        socket.removeEventListener(type, listener);
        return;
      }
      const wrapped = wrappedListeners.get(listener);
      if (wrapped !== undefined) {
        wrappedListeners.delete(listener);
        socket.removeEventListener('message', wrapped);
      }
    },
  };
}

export interface WebSocketBackendOptions {
  /** Backend identifier shown by the workbench, e.g. `'mica-bedrock'`. */
  readonly id?: string;
  /** WebSocket endpoint URL, e.g. `'ws://127.0.0.1:9420'`. */
  readonly url: string;
  /** Optional custom socket factory (defaults to global `WebSocket`). */
  readonly createSocket?: (url: string) => WebSocketLike;
  /** Optional timeout in milliseconds for establishing the WebSocket connection (default 10_000). */
  readonly connectTimeoutMs?: number;
  /** Default pose frame throttle in milliseconds (default `8`). */
  readonly poseThrottleMs?: number;
  /** Whether to automatically resume the run right after `start()` (default `true`). */
  readonly autoResume?: boolean;
}

function openSocket(
  url: string,
  createSocket: ((url: string) => WebSocketLike) | undefined,
  timeoutMs: number,
): Promise<WebSocketLike> {
  return new Promise((resolve, reject) => {
    const socket: WebSocketLike =
      createSocket !== undefined ? createSocket(url) : (new WebSocket(url) as WebSocketLike);
    socket.binaryType = 'arraybuffer';
    if (socket.readyState === WS_OPEN) {
      resolve(socket);
      return;
    }

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            cleanup();
            try {
              socket.close();
            } catch {
              /* ignore */
            }
            reject(new Error(`Timed out connecting to backend WebSocket at ${url}`));
          }, timeoutMs)
        : undefined;

    const onOpen = () => {
      cleanup();
      resolve(socket);
    };
    const onError = () => {
      cleanup();
      reject(new Error(`Failed to connect to backend WebSocket at ${url}`));
    };
    const onClose = () => {
      cleanup();
      reject(new Error(`Backend WebSocket closed before opening: ${url}`));
    };
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      socket.removeEventListener('open', onOpen);
      socket.removeEventListener('error', onError);
      socket.removeEventListener('close', onClose);
    };

    socket.addEventListener('open', onOpen);
    socket.addEventListener('error', onError);
    socket.addEventListener('close', onClose);
  });
}

/**
 * Creates a `Scene3DBackend` that connects to a native out-of-process backend (such as
 * `mica-bedrock`) over WebSocket + CBOR.
 */
export function createWebSocketBackend(options: WebSocketBackendOptions): Scene3DBackend {
  const id = options.id ?? 'mica-bedrock';
  const connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
  const autoResume = options.autoResume ?? true;

  return {
    id,
    async handshake(): Promise<BackendCapabilities> {
      const socket = await openSocket(options.url, options.createSocket, connectTimeoutMs);
      const port = createWebSocketRpcPort(socket);
      const rpc = createRpc(port);
      try {
        const proxy = rpc.getProxy(backendSimService);
        return await proxy.handshake();
      } finally {
        rpc.dispose();
        socket.close();
      }
    },
    async startRun(input: Scene3DBackendRunInput): Promise<Scene3DBackendRun> {
      const socket = await openSocket(options.url, options.createSocket, connectTimeoutMs);
      const port = createWebSocketRpcPort(socket);
      let client: Awaited<ReturnType<typeof createBackendClient>>;
      try {
        client = await createBackendClient(port, {
          document: input.document,
          placements: input.placements,
          registry: input.registry,
          poseThrottleMs: input.poseThrottleMs ?? options.poseThrottleMs ?? 8,
          ...(input.simulationSeed === undefined ? {} : { simulationSeed: input.simulationSeed }),
          ...(input.debugTelemetry === undefined ? {} : { debugTelemetry: input.debugTelemetry }),
          ...(input.timeScale === undefined ? {} : { timeScale: input.timeScale }),
          ...(input.maxVirtualTimePs === undefined
            ? {}
            : { maxVirtualTimePs: input.maxVirtualTimePs }),
          ...(input.resolveResource === undefined
            ? {}
            : { resolveResource: input.resolveResource }),
          ...(input.readDisk === undefined ? {} : { readDisk: input.readDisk }),
          ...(input.writeDisk === undefined ? {} : { writeDisk: input.writeDisk }),
          ...(input.programs === undefined ? {} : { programs: input.programs }),
          ...(input.binaryOverrides === undefined
            ? {}
            : { binaryOverrides: input.binaryOverrides }),
        });
      } catch (cause) {
        socket.close();
        throw cause;
      }

      if (autoResume) {
        try {
          await client.resume();
        } catch (cause) {
          await client.dispose();
          socket.close();
          throw cause;
        }
      }

      return {
        getModel: (instanceId) => client.getModel(instanceId),
        ...(client.capabilities === undefined ? {} : { capabilities: client.capabilities }),
        ...(client.debug === undefined ? {} : { debug: client.debug }),
        bodyOrder: client.bodyOrder,
        initialFrame: client.initialFrame,
        onDidPoseFrame: client.onDidPoseFrame,
        ...(autoResume ? {} : { paused: true }),
        ...(input.maxVirtualTimePs === undefined
          ? {}
          : {
              maxVirtualTimePs: input.maxVirtualTimePs,
              onDidReachTimeLimit: client.onDidReachTimeLimit,
            }),
        onDidElectricalSnapshot: client.onDidElectricalSnapshot,
        onDidSensorDebugSnapshot: client.onDidSensorDebugSnapshot,
        onDidFault: client.onDidFault,
        applyExternalWrench: (wrench) => client.applyExternalWrench(wrench),
        setDebugTelemetry: (enabled) => client.setDebugTelemetry(enabled),
        setElectricalProbe: (enabled) => client.setElectricalProbe(enabled),
        setSensorDebug: (request) => client.setSensorDebug(request),
        pause: () => client.pause(),
        resume: () => client.resume(),
        step: (steps) => client.step(steps),
        setTimeScale: (scale) => client.setTimeScale(scale),
        async reset() {
          await client.reset();
          if (autoResume) await client.resume();
        },
        async dispose() {
          try {
            await client.dispose();
          } finally {
            socket.close();
          }
        },
      };
    },
  };
}
