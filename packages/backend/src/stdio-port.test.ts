import { describe, expect, it } from 'vitest';
import { createRpc, defineRpcService } from '@mica-js/core/rpc';
import { createStdioRpcPort, type ByteSink, type ByteSource } from './stdio-port.js';

interface TestService {
  ping(payload: Uint8Array): Promise<Uint8Array>;
  noop(): Promise<void>;
}

const testService = defineRpcService<TestService>('mica.test.stdio.v1');

class InMemoryPipe {
  private readonly dataListeners = new Set<(chunk: Uint8Array) => void>();
  private readonly closeListeners = new Set<(reason?: string) => void>();
  readonly chunksWritten: Uint8Array[] = [];
  closed = false;

  readonly source: ByteSource = {
    onData: (listener) => {
      this.dataListeners.add(listener);
      return () => {
        this.dataListeners.delete(listener);
      };
    },
    onClose: (listener) => {
      this.closeListeners.add(listener);
      return () => {
        this.closeListeners.delete(listener);
      };
    },
  };

  readonly sink: ByteSink = {
    write: (chunk) => {
      this.chunksWritten.push(chunk.slice());
    },
    close: () => {
      this.close('sink closed');
    },
  };

  push(chunk: Uint8Array): void {
    if (this.closed) return;
    for (const listener of [...this.dataListeners]) {
      listener(chunk);
    }
  }

  close(reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of [...this.closeListeners]) {
      listener(reason);
    }
  }
}

describe('createStdioRpcPort', () => {
  it('round-trips CBOR RPC with fragmented headers, coalesced frames, Uint8Array, and void', async () => {
    const aToB = new InMemoryPipe();
    const bToA = new InMemoryPipe();

    const serverPipeToClient: ByteSink = {
      write(chunk) {
        // Feed byte-by-byte to exercise split 4-byte LE header & split CBOR payload handling.
        for (let i = 0; i < chunk.byteLength; i++) {
          bToA.push(chunk.subarray(i, i + 1));
        }
      },
      close: () => bToA.close('server closed'),
    };

    const clientPipeToServer: ByteSink = {
      write(chunk) {
        aToB.push(chunk);
      },
      close: () => aToB.close('client closed'),
    };

    const clientPort = createStdioRpcPort(bToA.source, clientPipeToServer);
    const serverPort = createStdioRpcPort(aToB.source, serverPipeToClient);

    const serverRpc = createRpc(serverPort);
    const clientRpc = createRpc(clientPort);

    const impl: TestService = {
      async ping(payload) {
        return new Uint8Array(payload.map((b) => b ^ 0xff));
      },
      async noop() {
        return;
      },
    };
    serverRpc.register(testService, impl);

    const proxy = clientRpc.getProxy(testService);
    const [reply, noopResult] = await Promise.all([
      proxy.ping(new Uint8Array([0x01, 0xaa, 0x55])),
      proxy.noop(),
    ]);

    expect(reply).toBeInstanceOf(Uint8Array);
    expect([...reply]).toEqual([0xfe, 0x55, 0xaa]);
    expect(noopResult).toBeUndefined();

    // Verify coalesced multi-frame chunks decode in order.
    const coalesced = new InMemoryPipe();
    const collected: unknown[] = [];
    const probeSinkPipe = new InMemoryPipe();
    const probePort = createStdioRpcPort(coalesced.source, probeSinkPipe.sink);
    probePort.addEventListener('message', (event) => {
      collected.push((event as MessageEvent<unknown>).data);
    });
    const helperSinkPipe = new InMemoryPipe();
    const helperPort = createStdioRpcPort(new InMemoryPipe().source, helperSinkPipe.sink);
    helperPort.postMessage({ id: 1 });
    helperPort.postMessage({ id: 2 });
    const joined = new Uint8Array(
      helperSinkPipe.chunksWritten[0]!.byteLength + helperSinkPipe.chunksWritten[1]!.byteLength,
    );
    joined.set(helperSinkPipe.chunksWritten[0]!, 0);
    joined.set(helperSinkPipe.chunksWritten[1]!, helperSinkPipe.chunksWritten[0]!.byteLength);
    coalesced.push(joined);
    expect(collected).toEqual([{ id: 1 }, { id: 2 }]);

    clientRpc.dispose();
    serverRpc.dispose();
    clientPort.close();
    serverPort.close();
    probePort.close();
    helperPort.close();
  });

  it('rejects zero or oversized frame headers and emits onDidClose', () => {
    const pipe = new InMemoryPipe();
    const port = createStdioRpcPort(pipe.source, pipe.sink, { maxFrameBytes: 64 });
    const reasons: Array<string | undefined> = [];
    port.onDidClose((reason) => reasons.push(reason));

    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, 65, true);
    pipe.push(header);

    expect(reasons).toEqual(['Invalid stdio RPC frame length: 65']);
    expect(() => port.postMessage({ hello: 'world' })).toThrow(/closed/i);

    const zeroPipe = new InMemoryPipe();
    const zeroPort = createStdioRpcPort(zeroPipe.source, zeroPipe.sink, { maxFrameBytes: 64 });
    const zeroReasons: Array<string | undefined> = [];
    zeroPort.onDidClose((reason) => zeroReasons.push(reason));
    zeroPort.addEventListener('message', () => {});
    zeroPipe.push(new Uint8Array([0, 0, 0, 0]));
    expect(zeroReasons).toEqual(['Invalid stdio RPC frame length: 0']);
  });

  it('rejects in-flight RPC calls when underlying stdio stream closes abruptly', async () => {
    const aToB = new InMemoryPipe();
    const bToA = new InMemoryPipe();
    const clientPort = createStdioRpcPort(bToA.source, aToB.sink);
    const rpc = createRpc(clientPort);
    const proxy = rpc.getProxy(testService);

    let closedNotified = false;
    rpc.onDidClose(() => {
      closedNotified = true;
    });

    const pending = proxy.ping(new Uint8Array([1, 2, 3]));
    bToA.close('EOF');

    await expect(pending).rejects.toThrow(/closed/i);
    expect(closedNotified).toBe(true);
    rpc.dispose();
  });
});
