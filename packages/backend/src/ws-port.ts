import type { RpcPort } from '@mica-js/core/rpc';
import { createRpc } from '@mica-js/core/rpc';
import type { Value } from '@mica-js/document/fused';
import { decodeCbor, encodeCbor } from './cbor.js';
import { createBackendClient } from './client.js';
import {
  BACKEND_ERROR_CODES,
  BACKEND_PROTOCOL_VERSION,
  backendSimService,
  type BackendCapabilities,
  type BackendTelemetryConfig,
} from './protocol.js';
import { buildBackendClientOptions, createBackendRunFromClient } from './run-helpers.js';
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
  const wrappedMessages = new Map<(event: Event) => void, (event: Event) => void>();
  const closeListeners = new Set<(event: Event) => void>();
  let closed = socket.readyState !== 0 && socket.readyState !== WS_OPEN;

  const fireClose = () => {
    if (closed) return;
    closed = true;
    const evt = {} as Event;
    for (const listener of [...closeListeners]) {
      listener(evt);
    }
    closeListeners.clear();
  };

  socket.addEventListener('close', fireClose);
  socket.addEventListener('error', fireClose);

  return {
    postMessage(message: unknown) {
      if (closed || socket.readyState !== WS_OPEN) {
        throw new Error('WebSocket RPC port is not open');
      }
      const encoded = encodeCbor(message);
      socket.send(encoded);
    },
    addEventListener(type: string, listener: (event: Event) => void) {
      if (type === 'close') {
        closeListeners.add(listener);
        if (closed) queueMicrotask(() => listener({} as Event));
        return;
      }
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
      wrappedMessages.set(listener, wrapped);
      socket.addEventListener('message', wrapped);
    },
    removeEventListener(type: string, listener: (event: Event) => void) {
      if (type === 'close') {
        closeListeners.delete(listener);
        return;
      }
      if (type !== 'message') {
        socket.removeEventListener(type, listener);
        return;
      }
      const wrapped = wrappedMessages.get(listener);
      if (wrapped !== undefined) {
        wrappedMessages.delete(listener);
        socket.removeEventListener('message', wrapped);
      }
    },
  };
}

export interface WebSocketBackendOptions {
  /** Backend identifier shown by the workbench, e.g. `'remote-ws'`. */
  readonly id?: string;
  /** WebSocket endpoint URL, e.g. `'ws://127.0.0.1:9420'`. */
  readonly url: string;
  /** Optional custom socket factory (defaults to global `WebSocket`). */
  readonly createSocket?: (url: string) => WebSocketLike;
  /** Optional timeout in milliseconds for establishing the WebSocket connection (default 10_000). */
  readonly connectTimeoutMs?: number;
  /** Default telemetry settings merged before per-run `input.telemetry`. */
  readonly telemetry?: BackendTelemetryConfig;
  /** Whether to automatically resume the run right after `start()` (default `true`). */
  readonly autoResume?: boolean;
  /** Default backend engine options merged before per-run `input.engineOptions`. */
  readonly engineOptions?: Readonly<Record<string, Value>>;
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
 * Creates a `Scene3DBackend` that connects to a remote simulation backend over WebSocket + CBOR.
 */
export function createWebSocketBackend(options: WebSocketBackendOptions): Scene3DBackend {
  const id = options.id ?? 'remote-ws';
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
        const caps = await proxy.handshake();
        if (caps.protocolVersion !== BACKEND_PROTOCOL_VERSION) {
          throw Object.assign(
            new Error(`Unsupported backend protocol version: ${caps.protocolVersion}`),
            { code: BACKEND_ERROR_CODES.unsupportedProtocol },
          );
        }
        return caps;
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
        client = await createBackendClient(
          port,
          buildBackendClientOptions(input, {
            ...(options.telemetry === undefined ? {} : { telemetry: options.telemetry }),
            ...(options.engineOptions === undefined
              ? {}
              : { engineOptions: options.engineOptions }),
          }),
        );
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

      return createBackendRunFromClient(client, () => {
        socket.close();
      });
    },
  };
}
