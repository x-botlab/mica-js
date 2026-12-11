import { useEffect, useId, useRef, useState } from 'react';
import type { RefObject } from 'react';
import {
  formatFat32Image,
  openFat32Volume,
  type Fat32Entry,
  type Fat32Stats,
} from '@mica-js/sdk/fused';
import type { IDeviceDataProvider } from '../providers';
import { Icon } from '../parts/activity-bar-part';
import { ResourcePopover } from './program';

export interface Fat32DirectoryListing {
  readonly entries: readonly Fat32Entry[];
  readonly stats: Fat32Stats;
}

export function joinFat32Path(dirPath: string, name: string): string {
  const cleanName = name.trim();
  if (cleanName === '' || cleanName.includes('/') || cleanName.includes('\\')) {
    throw new Error('disk/invalid-path: 名称不能为空且不能包含路径分隔符');
  }
  return dirPath === '/' ? `/${cleanName}` : `${dirPath.replace(/\/+$/, '')}/${cleanName}`;
}

export function parentFat32Dir(dirPath: string): string {
  const parts = dirPath.split('/').filter(Boolean);
  if (parts.length <= 1) return '/';
  return `/${parts.slice(0, -1).join('/')}`;
}

export function formatFat32Bytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/** 读取并列出 `deviceData/` 内 FAT32 镜像在指定目录下的文件与目录项。 */
export async function loadFat32Directory(
  deviceData: Pick<IDeviceDataProvider, 'read'>,
  diskPath: string,
  dirPath: string,
  signal?: AbortSignal,
): Promise<Fat32DirectoryListing> {
  const bytes = await deviceData.read(diskPath, signal);
  signal?.throwIfAborted();
  const volume = openFat32Volume(bytes);
  return {
    entries: volume.list(dirPath),
    stats: volume.stat(),
  };
}

/** 从 FAT32 镜像内读取单个文件的原始字节用于导出。 */
export async function exportFat32File(
  deviceData: Pick<IDeviceDataProvider, 'read'>,
  diskPath: string,
  filePath: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const bytes = await deviceData.read(diskPath, signal);
  signal?.throwIfAborted();
  return openFat32Volume(bytes).readFile(filePath);
}

/** 向 FAT32 镜像写入单个文件并通过 `overwriteDisk` 原子覆写镜像。 */
export async function importFat32File(
  deviceData: Pick<IDeviceDataProvider, 'read'>,
  diskPath: string,
  targetPath: string,
  data: Uint8Array,
  overwriteDisk: (bytes: Uint8Array, signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  const bytes = await deviceData.read(diskPath, signal);
  signal.throwIfAborted();
  const volume = openFat32Volume(bytes);
  volume.writeFile(targetPath, data);
  await overwriteDisk(volume.toBytes(), signal);
}

/** 在 FAT32 镜像内创建目录并原子覆写镜像。 */
export async function createFat32Directory(
  deviceData: Pick<IDeviceDataProvider, 'read'>,
  diskPath: string,
  dirPath: string,
  overwriteDisk: (bytes: Uint8Array, signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  const bytes = await deviceData.read(diskPath, signal);
  signal.throwIfAborted();
  const volume = openFat32Volume(bytes);
  volume.mkdir(dirPath);
  await overwriteDisk(volume.toBytes(), signal);
}

/** 从 FAT32 镜像删除文件或目录并原子覆写镜像。 */
export async function removeFat32Entry(
  deviceData: Pick<IDeviceDataProvider, 'read'>,
  diskPath: string,
  targetPath: string,
  overwriteDisk: (bytes: Uint8Array, signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  const bytes = await deviceData.read(diskPath, signal);
  signal.throwIfAborted();
  const volume = openFat32Volume(bytes);
  volume.remove(targetPath);
  await overwriteDisk(volume.toBytes(), signal);
}

/** 重新格式化为空白 FAT32 镜像并原子覆写原文件。 */
export async function reformatFat32Disk(
  maxBytes: number,
  overwriteDisk: (bytes: Uint8Array, signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  const formatted = formatFat32Image(maxBytes);
  await overwriteDisk(formatted, signal);
}

function triggerBrowserDownload(fileName: string, bytes: Uint8Array): void {
  const blob = new Blob([bytes.slice().buffer], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  URL.revokeObjectURL(url);
}

export function Fat32BrowserPopover(props: {
  readonly id: string;
  readonly anchor: RefObject<HTMLButtonElement | null>;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly diskPath: string;
  readonly maxBytes: number | undefined;
  readonly deviceData: IDeviceDataProvider;
  readonly disabled: boolean;
  readonly overwriteDisk: ((bytes: Uint8Array, signal: AbortSignal) => Promise<void>) | undefined;
  readonly onError: (error: unknown) => void;
}) {
  const [dirPath, setDirPath] = useState('/');
  const [listing, setListing] = useState<Fat32DirectoryListing>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [newDirName, setNewDirName] = useState('');
  const [revision, setRevision] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | undefined>(undefined);
  const inputId = useId();
  const canWrite = !props.disabled && props.overwriteDisk !== undefined;

  useEffect(() => {
    setDirPath('/');
  }, [props.diskPath]);

  useEffect(() => {
    if (!props.open) return;
    const controller = new AbortController();
    setBusy(true);
    setError('');
    void loadFat32Directory(props.deviceData, props.diskPath, dirPath, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setListing(result);
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        setListing(undefined);
        setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => {
      controller.abort();
    };
  }, [props.open, props.deviceData, props.diskPath, dirPath, revision]);

  useEffect(
    () => () => {
      pending.current?.abort();
    },
    [],
  );

  const runMutation = async (action: (signal: AbortSignal) => Promise<void>) => {
    if (busy) return;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError('');
    try {
      await action(controller.signal);
      if (!controller.signal.aborted) setRevision((value) => value + 1);
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(cause instanceof Error ? cause.message : String(cause));
        props.onError(cause);
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  return (
    <ResourcePopover
      id={props.id}
      anchor={props.anchor}
      open={props.open}
      onClose={props.onClose}
      className="mica-wb-fat32-browser"
      label="管理盘内文件"
    >
      <div className="mica-wb-fat32-header">
        <button
          type="button"
          aria-label="返回上级目录"
          title="返回上级目录"
          disabled={busy || dirPath === '/'}
          onClick={() => setDirPath(parentFat32Dir(dirPath))}
        >
          <Icon name="arrow-up" />
        </button>
        <span className="mica-wb-fat32-path" title={dirPath}>
          {dirPath}
        </span>
        {listing !== undefined && (
          <small className="mica-wb-fat32-stats">
            {formatFat32Bytes(listing.stats.usedBytes)} /{' '}
            {formatFat32Bytes(listing.stats.totalBytes)}
          </small>
        )}
      </div>

      {canWrite && (
        <div className="mica-wb-fat32-toolbar">
          <input
            ref={fileInput}
            type="file"
            hidden
            disabled={busy}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file === undefined) return;
              void runMutation(async (signal) => {
                const bytes = new Uint8Array(await file.arrayBuffer());
                signal.throwIfAborted();
                const targetPath = joinFat32Path(dirPath, file.name);
                await importFat32File(
                  props.deviceData,
                  props.diskPath,
                  targetPath,
                  bytes,
                  props.overwriteDisk!,
                  signal,
                );
              });
            }}
          />
          <button type="button" disabled={busy} onClick={() => fileInput.current?.click()}>
            <Icon name="cloud-upload" /> 导入文件…
          </button>
          {props.maxBytes !== undefined && (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void runMutation(async (signal) => {
                  await reformatFat32Disk(props.maxBytes!, props.overwriteDisk!, signal);
                  setDirPath('/');
                })
              }
            >
              <Icon name="refresh" /> 格式化
            </button>
          )}
          <div className="mica-wb-fat32-mkdir">
            <input
              id={inputId}
              aria-label="新建目录名称"
              placeholder="新建目录…"
              value={newDirName}
              disabled={busy}
              onChange={(event) => setNewDirName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && newDirName.trim() !== '') {
                  event.preventDefault();
                  const targetDir = newDirName;
                  void runMutation(async (signal) => {
                    await createFat32Directory(
                      props.deviceData,
                      props.diskPath,
                      joinFat32Path(dirPath, targetDir),
                      props.overwriteDisk!,
                      signal,
                    );
                    setNewDirName('');
                  });
                }
              }}
            />
            <button
              type="button"
              aria-label="新建目录"
              disabled={busy || newDirName.trim() === ''}
              onClick={() => {
                const targetDir = newDirName;
                void runMutation(async (signal) => {
                  await createFat32Directory(
                    props.deviceData,
                    props.diskPath,
                    joinFat32Path(dirPath, targetDir),
                    props.overwriteDisk!,
                    signal,
                  );
                  setNewDirName('');
                });
              }}
            >
              <Icon name="new-folder" />
            </button>
          </div>
        </div>
      )}

      {busy && <div role="status">读取中…</div>}
      {error && <div role="alert">{error}</div>}

      <div className="mica-wb-fat32-entries">
        {listing !== undefined && listing.entries.length === 0 && (
          <div className="mica-wb-fat32-empty">目录为空</div>
        )}
        {listing?.entries.map((entry) => (
          <div key={entry.path} className="mica-wb-fat32-entry">
            {entry.kind === 'directory' ? (
              <button
                type="button"
                className="mica-wb-fat32-entry-name"
                disabled={busy}
                onClick={() => setDirPath(entry.path)}
              >
                <Icon name="folder" /> {entry.name}
              </button>
            ) : (
              <span className="mica-wb-fat32-entry-name" title={entry.name}>
                <Icon name="file" /> {entry.name}
              </span>
            )}
            <small>{entry.kind === 'directory' ? '目录' : formatFat32Bytes(entry.size)}</small>
            {entry.kind === 'file' && (
              <button
                type="button"
                aria-label={`导出 ${entry.name}`}
                title="导出"
                disabled={busy}
                onClick={() =>
                  void runMutation(async (signal) => {
                    const bytes = await exportFat32File(
                      props.deviceData,
                      props.diskPath,
                      entry.path,
                      signal,
                    );
                    if (!signal.aborted) triggerBrowserDownload(entry.name, bytes);
                  })
                }
              >
                <Icon name="cloud-download" />
              </button>
            )}
            {canWrite && (
              <button
                type="button"
                aria-label={`删除 ${entry.name}`}
                title="删除"
                disabled={busy}
                onClick={() =>
                  void runMutation(async (signal) => {
                    await removeFat32Entry(
                      props.deviceData,
                      props.diskPath,
                      entry.path,
                      props.overwriteDisk!,
                      signal,
                    );
                  })
                }
              >
                <Icon name="trash" />
              </button>
            )}
          </div>
        ))}
      </div>
    </ResourcePopover>
  );
}
