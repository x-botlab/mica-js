/**
 * Serves package assets through the live outer frame of one device view (RFC 0023).
 * Fetches and attach messages use their own ports. The worker keeps no grant or RPC endpoint
 * between events, so the browser can stop it when idle and start it again for the next fetch.
 */
import { createRpc } from '@mica-js/core/rpc';
import { ASSET_ROOT_DIRECTORY, ENVIRONMENT_DOCUMENT_FILE } from '../paths';
import { HTML_VIEW_ASSET_READ, HTML_VIEW_ATTACH, fusedHtmlAssetService } from '../protocol';
import type { IAssetClientIdentity } from './asset-grant';
import { servePackageRequest } from './package-fetch';
import type { IPackageFetchEvent } from './package-fetch';

interface IWorkerClient extends IAssetClientIdentity {
  postMessage(message: unknown, transfer: Transferable[]): void;
}

interface IWorkerExtendableEvent {
  waitUntil(promise: Promise<unknown>): void;
}

interface IWorkerMessageEvent extends IWorkerExtendableEvent {
  readonly data: unknown;
  readonly ports: readonly MessagePort[];
  readonly source: IWorkerClient | null;
}

/** Minimal shape of the service worker global scope; the DOM lib has no worker declarations. */
interface IWorkerScope {
  addEventListener(type: 'install', listener: (event: IWorkerExtendableEvent) => void): void;
  addEventListener(type: 'activate', listener: (event: IWorkerExtendableEvent) => void): void;
  addEventListener(type: 'message', listener: (event: IWorkerMessageEvent) => void): void;
  addEventListener(type: 'fetch', listener: (event: IPackageFetchEvent) => void): void;
  skipWaiting(): Promise<void>;
  readonly clients: {
    claim(): Promise<void>;
    matchAll(options: { readonly type: 'window' }): Promise<readonly IWorkerClient[]>;
  };
  readonly location: { readonly origin: string };
  readonly registration: { readonly scope: string };
}

const scope = globalThis as unknown as IWorkerScope;
const environmentUrl = new URL(ENVIRONMENT_DOCUMENT_FILE, scope.registration.scope).href;
const packagePrefix = new URL(ASSET_ROOT_DIRECTORY, scope.registration.scope).pathname;

scope.addEventListener('install', (event) => event.waitUntil(scope.skipWaiting()));
scope.addEventListener('activate', (event) => event.waitUntil(scope.clients.claim()));

scope.addEventListener('message', (event) => {
  const data = event.data as { readonly type?: unknown; readonly token?: unknown } | null;
  const port = event.ports[0];
  if (data?.type !== HTML_VIEW_ATTACH || port === undefined || event.source === null) return;
  event.waitUntil(attach(event.source, data.token, port));
});

scope.addEventListener('fetch', (event) => {
  servePackageRequest(event, { origin: scope.location.origin, packagePrefix, read });
});

/** The inner client retains its content document's creation URL across document.open(). */
async function outerFrame(): Promise<IWorkerClient | undefined> {
  const clients = await scope.clients.matchAll({ type: 'window' });
  const owners = clients.filter(
    (client) => client.frameType === 'nested' && client.url === environmentUrl,
  );
  return owners.length === 1 ? owners[0] : undefined;
}

function identity(client: IWorkerClient): IAssetClientIdentity {
  return { id: client.id, frameType: client.frameType, url: client.url };
}

async function attach(client: IWorkerClient, token: unknown, port: MessagePort): Promise<void> {
  const owner = await outerFrame();
  if (owner === undefined) {
    port.close();
    return;
  }
  owner.postMessage(
    { type: HTML_VIEW_ATTACH, token, owner: identity(owner), client: identity(client) },
    [port],
  );
}

async function read(clientId: string, path: string): Promise<Uint8Array | undefined> {
  const owner = await outerFrame();
  if (owner === undefined) return undefined;
  const { port1, port2 } = new MessageChannel();
  const endpoint = createRpc(port1, { timeoutMs: 10_000 });
  try {
    owner.postMessage({ type: HTML_VIEW_ASSET_READ, clientId }, [port2]);
    return await endpoint.getProxy(fusedHtmlAssetService).read(path);
  } finally {
    endpoint.dispose();
    port2.close();
  }
}
