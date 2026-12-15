import { spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import type { Value } from '@mica-js/document/fused';
import { createBackendConnection } from './client.js';
import type { BackendCapabilities, BackendTelemetryConfig } from './protocol.js';
import { buildBackendClientOptions, createBackendRunFromClient } from './run-helpers.js';
import {
  createStdioRpcPort,
  type ByteSink,
  type ByteSource,
  type StdioRpcPort,
  type StdioRpcPortOptions,
} from './stdio-port.js';
import type { Scene3DBackend, Scene3DBackendRun, Scene3DBackendRunInput } from './types.js';

function toUint8Array(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  if (typeof chunk === 'string') return new TextEncoder().encode(chunk);
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  throw new TypeError(`Unsupported stream chunk type: ${typeof chunk}`);
}

/**
 * Adapts a Node.js `Readable` / `Writable` stream pair into a framed-CBOR `StdioRpcPort`.
 */
export function createNodeStdioRpcPort(
  readable: Readable,
  writable: Writable,
  options?: StdioRpcPortOptions,
): StdioRpcPort {
  const source: ByteSource = {
    onData(listener) {
      const handler = (chunk: unknown) => {
        listener(toUint8Array(chunk));
      };
      readable.on('data', handler);
      return () => {
        readable.off('data', handler);
      };
    },
    onClose(listener) {
      const onEnd = () => listener('readable ended');
      const onClose = () => listener('stream closed');
      const onError = (err: Error) => listener(err.message);
      readable.on('end', onEnd);
      readable.on('close', onClose);
      readable.on('error', onError);
      writable.on('close', onClose);
      writable.on('error', onError);
      return () => {
        readable.off('end', onEnd);
        readable.off('close', onClose);
        readable.off('error', onError);
        writable.off('close', onClose);
        writable.off('error', onError);
      };
    },
  };

  const sink: ByteSink = {
    write(chunk) {
      if (!writable.destroyed && !writable.writableEnded) {
        writable.write(chunk);
      }
    },
    close() {
      if (!writable.destroyed && !writable.writableEnded) {
        writable.end();
      }
    },
  };

  return createStdioRpcPort(source, sink, options);
}

export interface StdioBackendOptions {
  /** Backend identifier shown by the workbench, e.g. `'remote-stdio'`. */
  readonly id?: string;
  /** Path to native backend executable. */
  readonly command: string;
  /** Arguments passed to the executable (defaults to `['--stdio']`). */
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Default telemetry settings merged before per-run `input.telemetry`. */
  readonly telemetry?: BackendTelemetryConfig;
  /** Whether to automatically resume the run right after `start()` (default `true`). */
  readonly autoResume?: boolean;
  /** Default backend engine options merged before per-run `input.engineOptions`. */
  readonly engineOptions?: Readonly<Record<string, Value>>;
  /** Append `--parent-pid <pid>` if not already present in `args` (default `true`). */
  readonly passParentPid?: boolean;
  /** Optional stderr chunk observer. */
  readonly onStderr?: (text: string) => void;
  /** Milliseconds to wait for graceful stdin-EOF exit before killing child (default `2000`). */
  readonly shutdownTimeoutMs?: number;
  /** Maximum stdio CBOR frame size in bytes. */
  readonly maxFrameBytes?: number;
}

interface SpawnedStdioSession {
  readonly port: StdioRpcPort;
  readonly raceWithClose: <T>(promise: Promise<T>, label: string) => Promise<T>;
  readonly stopProcess: () => Promise<void>;
}

function buildArgs(options: StdioBackendOptions): string[] {
  const args = options.args !== undefined ? [...options.args] : ['--stdio'];
  const passParentPid = options.passParentPid ?? true;
  if (passParentPid && !args.some((a) => a === '--parent-pid' || a.startsWith('--parent-pid='))) {
    args.push('--parent-pid', String(process.pid));
  }
  return args;
}

function spawnStdioSession(options: StdioBackendOptions): SpawnedStdioSession {
  const args = buildArgs(options);
  const child = spawn(options.command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  if (options.onStderr !== undefined) {
    const decoder = new TextDecoder();
    child.stderr.on('data', (chunk: Buffer) => {
      options.onStderr?.(decoder.decode(chunk, { stream: true }));
    });
  } else {
    child.stderr.resume();
  }

  let exited = child.exitCode !== null || child.signalCode !== null;
  let exitDescription = 'child process exited before initialization completed';
  const exitWaiters = new Set<(err: Error) => void>();

  const notifyClose = (message: string) => {
    exitDescription = message;
    for (const waiter of [...exitWaiters]) {
      waiter(new Error(message));
    }
    exitWaiters.clear();
  };

  const exitPromise = new Promise<void>((resolve) => {
    if (exited) {
      resolve();
      return;
    }
    child.once('exit', (code, signal) => {
      exited = true;
      notifyClose(
        `Stdio backend process exited prematurely (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
      );
      resolve();
    });
    child.once('error', (err) => {
      exited = true;
      notifyClose(`Failed to spawn stdio backend (${options.command}): ${err.message}`);
      resolve();
    });
  });

  const port = createNodeStdioRpcPort(
    child.stdout,
    child.stdin,
    options.maxFrameBytes === undefined ? undefined : { maxFrameBytes: options.maxFrameBytes },
  );

  let portClosedReason: string | undefined;
  let portClosed = false;
  port.onDidClose((reason) => {
    portClosed = true;
    portClosedReason = reason;
    notifyClose(
      reason !== undefined
        ? `Stdio RPC port closed prematurely: ${reason}`
        : 'Stdio RPC port closed prematurely',
    );
  });

  const raceWithClose = async <T>(promise: Promise<T>, label: string): Promise<T> => {
    if (exited || portClosed) {
      const detail = portClosedReason ?? exitDescription;
      throw new Error(`${label}: ${detail}`);
    }
    let waiterFn: ((err: Error) => void) | undefined;
    const closeReject = new Promise<never>((_, reject) => {
      waiterFn = (err: Error) => reject(err);
      exitWaiters.add(waiterFn);
    });
    try {
      return await Promise.race([promise, closeReject]);
    } finally {
      if (waiterFn !== undefined) {
        exitWaiters.delete(waiterFn);
      }
      // Prevent unhandled rejection if `promise` rejects after `closeReject` already won.
      promise.catch(() => undefined);
    }
  };

  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? 2000;
  let stopped = false;

  const stopProcess = async () => {
    if (stopped) {
      await exitPromise;
      return;
    }
    stopped = true;
    port.close();
    if (exited) return;

    if (shutdownTimeoutMs <= 0) {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      await exitPromise;
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        if (!exited) {
          try {
            child.kill();
          } catch {
            /* ignore */
          }
        }
        resolve();
      }, shutdownTimeoutMs);
    });

    await Promise.race([exitPromise, timeout]);
    if (timer !== undefined) clearTimeout(timer);
    if (!exited) {
      await exitPromise;
    }
  };

  return { port, raceWithClose, stopProcess };
}

/**
 * Creates a Node.js / Electron / Agent sidecar `Scene3DBackend` speaking framed CBOR RPC
 * over stdin/stdout with a native stdio backend.
 */
export function createStdioBackend(options: StdioBackendOptions): Scene3DBackend {
  const id = options.id ?? 'remote-stdio';
  const autoResume = options.autoResume ?? true;

  return {
    id,
    async handshake(): Promise<BackendCapabilities> {
      const { port, raceWithClose, stopProcess } = spawnStdioSession(options);
      const conn = await raceWithClose(createBackendConnection(port), 'Stdio handshake failed');
      try {
        return conn.capabilities;
      } finally {
        await conn.dispose();
        await stopProcess();
      }
    },
    async startRun(input: Scene3DBackendRunInput): Promise<Scene3DBackendRun> {
      const { port, raceWithClose, stopProcess } = spawnStdioSession(options);
      const conn = await raceWithClose(
        createBackendConnection(port),
        'Stdio handshake failed',
      ).catch(async (cause) => {
        await stopProcess();
        throw cause;
      });
      let client: Awaited<ReturnType<typeof conn.startSession>>;
      try {
        client = await raceWithClose(
          conn.startSession(
            buildBackendClientOptions(input, {
              ...(options.telemetry === undefined ? {} : { telemetry: options.telemetry }),
              ...(options.engineOptions === undefined
                ? {}
                : { engineOptions: options.engineOptions }),
            }),
          ),
          'Stdio startRun failed',
        );
      } catch (cause) {
        await conn.dispose();
        await stopProcess();
        throw cause;
      }

      if (autoResume) {
        try {
          await raceWithClose(client.resume(), 'Stdio resume failed');
        } catch (cause) {
          await client.stop().catch(() => undefined);
          await conn.dispose().catch(() => undefined);
          await stopProcess();
          throw cause;
        }
      }

      const wrapped = {
        ...client,
        get state() {
          return client.state;
        },
        async dispose() {
          try {
            await client.stop();
          } finally {
            await conn.dispose();
          }
        },
      };
      return createBackendRunFromClient(wrapped, stopProcess);
    },
  };
}
