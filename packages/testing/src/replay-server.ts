import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, extname, resolve } from 'node:path';
import type { PackageFiles } from '@mica-js/document/fused';
import { readDirectoryPackage } from '@mica-js/sdk/fused/node';
import { serializeScene3DReplayBundle, type Scene3DReplayBundle } from '@mica-js/sdk/view3d';
import { createServer, type Plugin } from 'vite';
import { findProjectConfig, loadProjectConfig } from './config';
import { readReplayBundle } from './scene-3d/node';

export interface ReplayServerOptions {
  readonly replayFile: string;
  readonly root?: string;
  readonly config?: string;
  readonly host?: string;
  readonly port?: number;
  readonly devices?: Readonly<Record<string, string>>;
}

export interface ReplayServerHandle {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly bundle: Scene3DReplayBundle;
  close(): Promise<void>;
}

const VIRTUAL_ENTRY_ID = '/@mitest-replay/main.ts';
const RESOLVED_VIRTUAL_ENTRY_ID = `\0${VIRTUAL_ENTRY_ID}`;

const REPLAY_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Mica 3D Replay</title>
    <style>
      html, body, #app { width: 100%; height: 100%; margin: 0; padding: 0; overflow: hidden; background: #0f172a; color: #e2e8f0; font-family: system-ui, sans-serif; }
    </style>
  </head>
  <body>
    <div id="app"></div>
    <script type="module" src="${VIRTUAL_ENTRY_ID}"></script>
  </body>
</html>
`;

const VIRTUAL_ENTRY_SOURCE = `
async function boot() {
  const root = document.getElementById('app');
  if (!root) throw new Error('Missing #app mount');
  let editorMod;
  try {
    await import('@mica-js/editor/scene-3d/style.css');
    editorMod = await import('@mica-js/editor/scene-3d');
  } catch (cause) {
    root.innerHTML = '<div style="padding:24px"><h2>Unable to load @mica-js/editor/scene-3d</h2><pre>' + String(cause) + '</pre></div>';
    return;
  }

  const res = await fetch('/__mitest/replay.json');
  if (!res.ok) throw new Error('Failed to load replay bundle: HTTP ' + res.status);
  const bundle = editorMod.parseScene3DReplayBundle(await res.json());

  const registry = {
    async open(lock) {
      const base = '/__mitest/packages/' + encodeURIComponent(lock.id);
      const manifestRes = await fetch(base + '/manifest.json');
      if (!manifestRes.ok) {
        throw new Error('Failed to open device package ' + lock.id + ': HTTP ' + manifestRes.status);
      }
      const meta = await manifestRes.json();
      return {
        lock: meta.lock,
        files: meta.files,
        async read(filePath) {
          const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
          const fileRes = await fetch(base + '/files/' + encodedPath);
          if (!fileRes.ok) {
            throw new Error('Failed to read ' + filePath + ' from ' + lock.id + ': HTTP ' + fileRes.status);
          }
          return new Uint8Array(await fileRes.arrayBuffer());
        },
      };
    },
  };

  async function loadModule(source) {
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    try {
      return await import(/* @vite-ignore */ url);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  const workbench = await editorMod.createScene3DWorkbench(root, {
    document: bundle.recipe.document,
    registry,
    loadModule,
    readOnly: true,
    startRun: async () => editorMod.createScene3DReplayRun(bundle),
  });
  await workbench.executeCommand('simulation.start');
  window.addEventListener('beforeunload', () => workbench.dispose(), { once: true });
}

void boot().catch((err) => {
  const root = document.getElementById('app');
  if (root) {
    const pre = document.createElement('pre');
    pre.style.padding = '24px';
    pre.textContent = err instanceof Error ? (err.stack || err.message) : String(err);
    root.replaceChildren(pre);
  }
  console.error(err);
});
`;

function contentTypeFor(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case '.js':
    case '.mjs':
      return 'text/javascript; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.wasm':
      return 'application/wasm';
    case '.glb':
      return 'model/gltf-binary';
    case '.png':
      return 'image/png';
    case '.svg':
      return 'image/svg+xml';
    case '.css':
      return 'text/css; charset=utf-8';
    default:
      return 'application/octet-stream';
  }
}

async function resolveDeviceDirectories(
  bundle: Scene3DReplayBundle,
  replayFile: string,
  options: ReplayServerOptions,
): Promise<Map<string, PackageFiles>> {
  const deviceDirs = new Map<string, string>();

  let configBaseDir: string | undefined;
  let shouldLoadConfig = options.config !== undefined;
  if (!shouldLoadConfig) {
    try {
      await findProjectConfig(options.root ?? dirname(resolve(replayFile)));
      shouldLoadConfig = true;
    } catch {
      shouldLoadConfig = false;
    }
  }

  if (shouldLoadConfig) {
    const loaded = await loadProjectConfig({
      ...(options.root === undefined
        ? { root: dirname(resolve(replayFile)) }
        : { root: options.root }),
      ...(options.config === undefined ? {} : { config: options.config }),
    });
    configBaseDir = loaded.root;
    for (const entry of Object.values(loaded.config.testbenches)) {
      for (const [id, dir] of Object.entries(entry.devices)) {
        deviceDirs.set(id, resolve(loaded.root, dir));
      }
    }
  }

  if (options.devices !== undefined) {
    const base = options.root ?? configBaseDir ?? process.cwd();
    for (const [id, dir] of Object.entries(options.devices)) {
      deviceDirs.set(id, resolve(base, dir));
    }
  }

  const packages = new Map<string, PackageFiles>();
  for (const id of Object.keys(bundle.recipe.document.dependencies)) {
    const dir = deviceDirs.get(id);
    if (dir === undefined) {
      throw new Error(
        `Missing device directory for "${id}". Configure it in mitest.config.ts or pass --device ${id}=<dir>.`,
      );
    }
    const pkg = await readDirectoryPackage(dir);
    if (pkg.lock.id !== id) {
      throw new Error(`Device directory ${dir} exports "${pkg.lock.id}", expected "${id}".`);
    }
    packages.set(id, pkg);
  }
  return packages;
}

function sendJson(res: ServerResponse, status: number, body: string): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(body);
}

function sendText(res: ServerResponse, status: number, body: string): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.end(body);
}

/**
 * Starts an HTTP/Vite server that loads a recorded `Scene3DReplayBundle` into the read-only
 * `@mica-js/editor/scene-3d` workbench for visual timeline inspection.
 */
export async function startReplayServer(options: ReplayServerOptions): Promise<ReplayServerHandle> {
  const replayPath = resolve(options.replayFile);
  const bundle = await readReplayBundle(replayPath);
  const serializedBundle = serializeScene3DReplayBundle(bundle);
  const packages = await resolveDeviceDirectories(bundle, replayPath, options);

  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 4173;

  const replayPlugin: Plugin = {
    name: 'mitest:replay',
    resolveId(id) {
      if (id === VIRTUAL_ENTRY_ID) return RESOLVED_VIRTUAL_ENTRY_ID;
      return undefined;
    },
    load(id) {
      if (id === RESOLVED_VIRTUAL_ENTRY_ID) return VIRTUAL_ENTRY_SOURCE;
      return undefined;
    },
    configureServer(devServer) {
      devServer.middlewares.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const rawUrl = req.url ?? '/';
        const pathOnly = rawUrl.split('?')[0] ?? '/';

        if (pathOnly === '/' || pathOnly === '/index.html') {
          void devServer
            .transformIndexHtml('/', REPLAY_HTML)
            .then((html) => {
              res.statusCode = 200;
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
            })
            .catch((err: unknown) => {
              sendText(res, 500, err instanceof Error ? err.message : String(err));
            });
          return;
        }

        if (pathOnly === '/__mitest/replay.json') {
          sendJson(res, 200, serializedBundle);
          return;
        }

        if (pathOnly.startsWith('/__mitest/packages/')) {
          const rest = pathOnly.slice('/__mitest/packages/'.length);
          const slashIdx = rest.indexOf('/');
          if (slashIdx <= 0) {
            sendText(res, 404, 'Package endpoint not found');
            return;
          }
          let packageId: string;
          try {
            packageId = decodeURIComponent(rest.slice(0, slashIdx));
          } catch {
            sendText(res, 400, 'Invalid package ID');
            return;
          }
          const pkg = packages.get(packageId);
          if (pkg === undefined) {
            sendText(res, 404, `Unknown package ${packageId}`);
            return;
          }

          const sub = rest.slice(slashIdx);
          if (sub === '/manifest.json') {
            sendJson(res, 200, JSON.stringify({ lock: pkg.lock, files: pkg.files }));
            return;
          }
          if (sub.startsWith('/files/')) {
            const encodedSegments = sub.slice('/files/'.length).split('/');
            let relPath: string;
            try {
              const decodedSegments = encodedSegments.map((seg) => decodeURIComponent(seg));
              if (
                decodedSegments.some(
                  (seg) =>
                    seg === '' ||
                    seg === '.' ||
                    seg === '..' ||
                    seg.includes('/') ||
                    seg.includes('\\') ||
                    seg.includes('\0'),
                )
              ) {
                sendText(res, 403, 'Invalid file path');
                return;
              }
              relPath = decodedSegments.join('/');
            } catch {
              sendText(res, 400, 'Invalid file encoding');
              return;
            }
            if (!Object.hasOwn(pkg.files, relPath)) {
              sendText(res, 404, `Unknown package file ${relPath}`);
              return;
            }
            void pkg
              .read(relPath)
              .then((bytes) => {
                res.statusCode = 200;
                res.setHeader('Content-Type', contentTypeFor(relPath));
                res.end(Buffer.from(bytes));
              })
              .catch((err: unknown) => {
                sendText(res, 500, err instanceof Error ? err.message : String(err));
              });
            return;
          }
          sendText(res, 404, 'Not found');
          return;
        }

        next();
      });
    },
  };

  const server = await createServer({
    configFile: false,
    root: options.root ?? dirname(replayPath),
    appType: 'custom',
    logLevel: 'silent',
    server: {
      host,
      port: requestedPort,
      strictPort: requestedPort !== 0,
    },
    resolve: {
      conditions: ['source', 'module', 'browser', 'development|production'],
    },
    plugins: [replayPlugin],
  });

  try {
    await server.listen();
  } catch (error) {
    await server.close().catch(() => {});
    throw error;
  }

  const address = server.httpServer?.address() as AddressInfo | null | undefined;
  const boundPort = address?.port ?? requestedPort;
  const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;

  return {
    url: `http://${displayHost}:${boundPort}/`,
    host: displayHost,
    port: boundPort,
    bundle,
    close: () => server.close(),
  };
}
