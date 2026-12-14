import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createRpc, defineRpcService } from '@mica-js/core/rpc';
import { createNodeStdioRpcPort, createStdioBackend } from './node.js';

interface EchoService {
  echo(bytes: Uint8Array): Promise<Uint8Array>;
}

const echoService = defineRpcService<EchoService>('mica.test.node.stdio.v1');

describe('createNodeStdioRpcPort', () => {
  it('bridges Node Readable/Writable streams using length-prefixed CBOR frames', async () => {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();

    const clientPort = createNodeStdioRpcPort(serverToClient, clientToServer);
    const serverPort = createNodeStdioRpcPort(clientToServer, serverToClient);

    const serverRpc = createRpc(serverPort);
    const clientRpc = createRpc(clientPort);

    const impl: EchoService = {
      async echo(bytes) {
        return new Uint8Array([...bytes, 0x99]);
      },
    };
    serverRpc.register(echoService, impl);

    const proxy = clientRpc.getProxy(echoService);
    const out = await proxy.echo(new Uint8Array([0x11, 0x22]));
    expect(out).toBeInstanceOf(Uint8Array);
    expect([...out]).toEqual([0x11, 0x22, 0x99]);

    clientRpc.dispose();
    serverRpc.dispose();
    clientPort.close();
    serverPort.close();
  });
});

describe('createStdioBackend', () => {
  it('cleans up cleanly if child process closes stdout before completing handshake', async () => {
    const backend = createStdioBackend({
      id: 'mock-stdio',
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      passParentPid: false,
      shutdownTimeoutMs: 200,
    });
    await expect(backend.handshake()).rejects.toThrow();
  });
});
