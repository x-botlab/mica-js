import { Emitter, type Event as LifecycleEvent } from '@mica-js/core/lifecycle';
import type { RpcPort } from '@mica-js/core/rpc';
import { decodeCbor, encodeCbor } from './cbor.js';

export const STDIO_MAX_FRAME_BYTES = 64 * 1024 * 1024;

export interface ByteSink {
  write(chunk: Uint8Array): void;
  close?(): void;
}

export interface ByteSource {
  onData(listener: (chunk: Uint8Array) => void): () => void;
  onClose?(listener: (reason?: string) => void): () => void;
}

export interface StdioRpcPortOptions {
  readonly maxFrameBytes?: number;
}

export interface StdioRpcPort extends RpcPort {
  close(): void;
  readonly onDidClose: LifecycleEvent<string | undefined>;
}

/**
 * Browser-safe framed-CBOR `RpcPort` using 4-byte little-endian unsigned length headers
 * matching framed-CBOR stdio backends.
 */
export function createStdioRpcPort(
  source: ByteSource,
  sink: ByteSink,
  options?: StdioRpcPortOptions,
): StdioRpcPort {
  const maxFrameBytes = options?.maxFrameBytes ?? STDIO_MAX_FRAME_BYTES;
  if (!Number.isInteger(maxFrameBytes) || maxFrameBytes <= 0) {
    throw new RangeError('StdioRpcPort maxFrameBytes must be a positive integer');
  }

  const closeEmitter = new Emitter<string | undefined>();
  const messageListeners = new Set<(event: Event) => void>();
  const closeListeners = new Set<(event: Event) => void>();

  let closed = false;
  let buffer = new Uint8Array(4096);
  let writeOffset = 0;

  const ensureCapacity = (needed: number) => {
    if (writeOffset + needed <= buffer.byteLength) return;
    let nextCap = Math.max(buffer.byteLength * 2, writeOffset + needed);
    if (nextCap < 4096) nextCap = 4096;
    const grown = new Uint8Array(nextCap);
    grown.set(buffer.subarray(0, writeOffset), 0);
    buffer = grown;
  };

  let unsubData: (() => void) | undefined;
  let unsubClose: (() => void) | undefined;

  const terminate = (reason?: string) => {
    if (closed) return;
    closed = true;
    unsubData?.();
    unsubClose?.();
    unsubData = undefined;
    unsubClose = undefined;
    writeOffset = 0;
    buffer = new Uint8Array(0);
    try {
      sink.close?.();
    } catch {
      /* ignore */
    }
    const closeEvent = {} as Event;
    for (const listener of [...closeListeners]) {
      listener(closeEvent);
    }
    closeListeners.clear();
    messageListeners.clear();
    closeEmitter.fire(reason);
  };

  const dispatchMessage = (data: unknown) => {
    const event = { data } as MessageEvent<unknown>;
    for (const listener of [...messageListeners]) {
      listener(event);
    }
  };

  unsubData = source.onData((chunk) => {
    if (closed || chunk.byteLength === 0) return;
    ensureCapacity(chunk.byteLength);
    buffer.set(chunk, writeOffset);
    writeOffset += chunk.byteLength;

    let readOffset = 0;
    const view = new DataView(buffer.buffer, buffer.byteOffset, writeOffset);
    while (writeOffset - readOffset >= 4) {
      const frameLen = view.getUint32(readOffset, true);
      if (frameLen === 0 || frameLen > maxFrameBytes) {
        terminate(`Invalid stdio RPC frame length: ${frameLen}`);
        return;
      }
      if (writeOffset - readOffset < 4 + frameLen) {
        break;
      }
      const payload = buffer.subarray(readOffset + 4, readOffset + 4 + frameLen);
      readOffset += 4 + frameLen;

      let decoded: unknown;
      try {
        decoded = decodeCbor(payload);
      } catch {
        dispatchMessage(undefined);
        continue;
      }
      dispatchMessage(decoded);
    }

    if (readOffset > 0) {
      const remaining = writeOffset - readOffset;
      if (remaining > 0) {
        buffer.copyWithin(0, readOffset, writeOffset);
      }
      writeOffset = remaining;
    }
  });

  if (source.onClose !== undefined) {
    unsubClose = source.onClose((reason) => {
      terminate(reason);
    });
  }

  return {
    onDidClose: closeEmitter.event,
    close() {
      terminate();
    },
    postMessage(message: unknown) {
      if (closed) {
        throw new Error('Stdio RPC port is closed');
      }
      const payload = encodeCbor(message);
      if (payload.byteLength === 0 || payload.byteLength > maxFrameBytes) {
        throw new RangeError(
          `Stdio RPC frame size ${payload.byteLength} exceeds maxFrameBytes ${maxFrameBytes}`,
        );
      }
      const frame = new Uint8Array(4 + payload.byteLength);
      new DataView(frame.buffer).setUint32(0, payload.byteLength, true);
      frame.set(payload, 4);
      sink.write(frame);
    },
    addEventListener(type: string, listener: (event: Event) => void) {
      if (type === 'message') {
        messageListeners.add(listener);
      } else if (type === 'close') {
        closeListeners.add(listener);
      }
    },
    removeEventListener(type: string, listener: (event: Event) => void) {
      if (type === 'message') {
        messageListeners.delete(listener);
      } else if (type === 'close') {
        closeListeners.delete(listener);
      }
    },
  };
}
