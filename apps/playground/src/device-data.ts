/**
 * Playground host of the document sibling `device-data/` directory (RFC 0029).
 *
 * The page has no real directory, so the files live in memory and persist as JSON in
 * `localStorage`; `read` and `write` mirror the host contract the editor expects, while `select`
 * and `import` back the property panel.
 */
import type { IDeviceDataProvider } from '@mica-js/editor/fused';

const DEFAULT_STORAGE_KEY = 'mica-workbench-device-data';

function fileNameOf(name: string): string {
  const base = name.replaceAll('\\', '/').split('/').at(-1)?.trim() ?? '';
  if (base === '' || base === '.' || base === '..') {
    throw new Error('device-data/invalid-name: 文件名无效');
  }
  return base;
}

function uniquePath(files: ReadonlyMap<string, Uint8Array>, name: string): string {
  if (!files.has(name)) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : '';
  for (let index = 2; ; index += 1) {
    const candidate = `${stem}-${index}${extension}`;
    if (!files.has(candidate)) return candidate;
  }
}

function storedFiles(storage: Storage, key: string): ReadonlyMap<string, Uint8Array> {
  const text = storage.getItem(key);
  if (text === null) return new Map();
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return new Map();
    const files = new Map<string, Uint8Array>();
    for (const [path, bytes] of Object.entries(value)) {
      if (
        Array.isArray(bytes) &&
        bytes.every(
          (byte: unknown) =>
            typeof byte === 'number' && Number.isInteger(byte) && byte >= 0 && byte <= 255,
        )
      ) {
        files.set(path, Uint8Array.from(bytes));
      }
    }
    return files;
  } catch {
    return new Map();
  }
}

export interface IPlaygroundDeviceDataOptions {
  readonly initial: Readonly<Record<string, Uint8Array>>;
  /** Picker of an existing `device-data/` path; `undefined` cancels. */
  readonly choose: (paths: readonly string[], signal: AbortSignal) => Promise<string | undefined>;
  readonly storage?: Pick<Storage, 'getItem' | 'setItem'>;
  readonly storageKey?: string;
}

export function createPlaygroundDeviceData(
  options: IPlaygroundDeviceDataOptions,
): IDeviceDataProvider {
  const storage = options.storage ?? localStorage;
  const storageKey = options.storageKey ?? DEFAULT_STORAGE_KEY;
  const files = new Map<string, Uint8Array>();
  for (const [path, bytes] of Object.entries(options.initial)) {
    files.set(path, bytes.slice());
  }
  for (const [path, bytes] of storedFiles(storage as Storage, storageKey)) {
    files.set(path, bytes);
  }

  const persist = (): void => {
    storage.setItem(
      storageKey,
      JSON.stringify(
        Object.fromEntries([...files].map(([path, bytes]) => [path, Array.from(bytes)])),
      ),
    );
  };

  return {
    async read(path, signal) {
      signal?.throwIfAborted();
      const bytes = files.get(path);
      if (bytes === undefined) throw new Error(`device-data/不存在：${path}`);
      return bytes.slice();
    },
    async write(path, bytes) {
      files.set(path, bytes.slice());
      persist();
    },
    async select(request) {
      const path = await options.choose([...files.keys()].sort(), request.signal);
      request.signal.throwIfAborted();
      if (path === undefined) return undefined;
      if (!files.has(path)) throw new Error(`device-data/不存在：${path}`);
      return path;
    },
    async import(request) {
      request.signal.throwIfAborted();
      const path = uniquePath(files, fileNameOf(request.name));
      files.set(path, request.bytes.slice());
      persist();
      return path;
    },
  };
}
