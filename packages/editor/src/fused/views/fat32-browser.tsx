import { useEffect, useId, useRef, useState } from 'react';
import type { RefObject } from 'react';
import {
  exportFat32Zip,
  formatFat32Image,
  openFat32Volume,
  type Fat32Entry,
  type Fat32Stats,
  type Fat32Volume,
} from '@mica-js/sdk/fused';
import type { IDeviceDataProvider } from '../providers';
import { Icon } from '../parts/activity-bar-part';
import { formatDiskBytes } from './disk-size';
import { ResourcePopover } from './program';

type OverwriteDisk = (bytes: Uint8Array, signal: AbortSignal) => Promise<void>;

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

export { formatDiskBytes as formatFat32Bytes };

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

async function updateFat32Volume(
  deviceData: Pick<IDeviceDataProvider, 'read'>,
  diskPath: string,
  overwriteDisk: OverwriteDisk,
  signal: AbortSignal,
  update: (volume: Fat32Volume) => void | Promise<void>,
): Promise<void> {
  const bytes = await deviceData.read(diskPath, signal);
  signal.throwIfAborted();
  const volume = openFat32Volume(bytes);
  await update(volume);
  signal.throwIfAborted();
  await overwriteDisk(volume.toBytes(), signal);
}

export function importFat32File(
  deviceData: Pick<IDeviceDataProvider, 'read'>,
  diskPath: string,
  targetPath: string,
  data: Uint8Array,
  overwriteDisk: OverwriteDisk,
  signal: AbortSignal,
): Promise<void> {
  return updateFat32Volume(deviceData, diskPath, overwriteDisk, signal, (volume) =>
    volume.writeFile(targetPath, data),
  );
}

/** 同批文件只打开和写回一次镜像；任一文件失败时不提交部分结果。 */
export async function importFat32Files(
  deviceData: Pick<IDeviceDataProvider, 'read'>,
  diskPath: string,
  dirPath: string,
  files: readonly File[],
  overwriteDisk: OverwriteDisk,
  signal: AbortSignal,
): Promise<void> {
  if (files.length === 0) return;
  await updateFat32Volume(deviceData, diskPath, overwriteDisk, signal, async (volume) => {
    for (const file of files) {
      const data = await file.arrayBuffer();
      signal.throwIfAborted();
      volume.writeFile(joinFat32Path(dirPath, file.name), new Uint8Array(data));
    }
  });
}

export function createFat32Directory(
  deviceData: Pick<IDeviceDataProvider, 'read'>,
  diskPath: string,
  dirPath: string,
  overwriteDisk: OverwriteDisk,
  signal: AbortSignal,
): Promise<void> {
  return updateFat32Volume(deviceData, diskPath, overwriteDisk, signal, (volume) =>
    volume.mkdir(dirPath),
  );
}

export function removeFat32Entry(
  deviceData: Pick<IDeviceDataProvider, 'read'>,
  diskPath: string,
  targetPath: string,
  overwriteDisk: OverwriteDisk,
  signal: AbortSignal,
): Promise<void> {
  return updateFat32Volume(deviceData, diskPath, overwriteDisk, signal, (volume) =>
    volume.remove(targetPath),
  );
}

/** 重新格式化为空白 FAT32 镜像并原子覆写原文件。 */
export async function reformatFat32Disk(
  maxBytes: number,
  overwriteDisk: OverwriteDisk,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const formatted = formatFat32Image(maxBytes);
  await overwriteDisk(formatted, signal);
}

export function triggerBrowserDownload(fileName: string, bytes: Uint8Array): void {
  const blob = new Blob([bytes.slice().buffer], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  URL.revokeObjectURL(url);
}

// ResourceField 的 drop 会覆写整盘。直接在弹层根节点拦截，包含边框、滚动条和只读状态。
export function bindFat32Drop(root: HTMLElement, importFiles?: (files: File[]) => void) {
  const controller = new AbortController();
  const handle = (event: DragEvent) => {
    event.stopPropagation();
    event.preventDefault();
    const transfer = event.dataTransfer;
    if (event.type === 'dragleave' && root.contains(event.relatedTarget as Node | null)) return;
    if (event.type === 'drop' || event.type === 'dragleave') {
      root.classList.remove('is-drop-target');
      if (event.type === 'drop' && transfer?.files.length) {
        importFiles?.(Array.from(transfer.files));
      }
      return;
    }
    if (!transfer) return;
    const accept = importFiles !== undefined && transfer.types.includes('Files');
    transfer.dropEffect = accept ? 'copy' : 'none';
    root.classList.toggle('is-drop-target', accept);
  };
  for (const type of ['dragenter', 'dragover', 'dragleave', 'drop'] as const) {
    root.addEventListener(type, handle, { signal: controller.signal });
  }
  return () => {
    controller.abort();
    root.classList.remove('is-drop-target');
  };
}

interface Fat32Action {
  readonly label: string;
  readonly icon: string;
  readonly confirm?: string;
  readonly run: () => void;
}

function Fat32More(props: {
  readonly label: string;
  readonly disabled: boolean;
  readonly actions: readonly Fat32Action[];
}) {
  const id = useId();
  const anchor = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState<string>();
  const action = props.actions.find((item) => item.label === confirm);
  const close = () => {
    setOpen(false);
    setConfirm(undefined);
  };
  const dismiss = () => {
    close();
    anchor.current?.focus();
  };
  useEffect(() => {
    if (open) panel.current?.querySelector('button')?.focus();
  }, [open, confirm]);
  if (!props.actions.length) return null;
  return (
    <>
      <button
        type="button"
        ref={anchor}
        className="mica-wb-fat32-icon"
        title={props.label}
        aria-label={props.label}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        disabled={props.disabled}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <Icon name="more" />
      </button>
      <ResourcePopover
        id={id}
        anchor={anchor}
        open={open}
        onClose={close}
        className="mica-wb-fat32-menu"
        label={props.label}
      >
        <div
          ref={panel}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              dismiss();
            }
          }}
        >
          {action ? (
            <div className="mica-wb-fat32-confirm" role="alertdialog" aria-label={action.confirm}>
              <div>{action.confirm}</div>
              <button type="button" onClick={dismiss}>
                取消
              </button>
              <button
                type="button"
                className="mica-wb-fat32-danger"
                disabled={props.disabled}
                onClick={() => {
                  dismiss();
                  action.run();
                }}
              >
                确认{action.label}
              </button>
            </div>
          ) : (
            props.actions.map((item) => (
              <button
                key={item.label}
                type="button"
                className={item.confirm ? 'mica-wb-fat32-danger' : undefined}
                disabled={props.disabled}
                onClick={() => {
                  if (item.confirm) setConfirm(item.label);
                  else {
                    dismiss();
                    item.run();
                  }
                }}
              >
                <Icon name={item.icon} /> {item.label}
              </button>
            ))
          )}
        </div>
      </ResourcePopover>
    </>
  );
}

interface Fat32BrowserProps {
  readonly id: string;
  readonly anchor: RefObject<HTMLButtonElement | null>;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly diskPath: string;
  readonly title?: string | undefined;
  readonly maxBytes: number | undefined;
  readonly deviceData: IDeviceDataProvider;
  readonly disabled: boolean;
  readonly overwriteDisk: OverwriteDisk | undefined;
  readonly onError: (error: unknown) => void;
}

export function Fat32BrowserPopover(props: Fat32BrowserProps) {
  return <Fat32Browser key={props.diskPath} {...props} />;
}

function Fat32Browser(props: Fat32BrowserProps) {
  const { deviceData, diskPath, maxBytes } = props;
  const title = props.title?.trim() || diskPath.split('/').at(-1) || diskPath;
  const overwrite = props.disabled ? undefined : props.overwriteDisk;
  const [dirPath, setDirPath] = useState('/');
  const [listing, setListing] = useState<Fat32DirectoryListing>();
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');
  const [newDirName, setNewDirName] = useState<string>();
  const [revision, setRevision] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const breadcrumbs = useRef<HTMLElement>(null);
  const pending = useRef<AbortController | undefined>(undefined);
  const busy = loading || running;
  const stats = listing?.stats;
  const segments = dirPath.split('/').filter(Boolean);

  useEffect(() => {
    const path = breadcrumbs.current;
    if (path) path.scrollLeft = path.scrollWidth;
  }, [dirPath, props.open]);

  useEffect(() => {
    if (!props.open || !overwrite) setNewDirName(undefined);
  }, [props.open, overwrite]);

  useEffect(() => {
    if (!props.open) return;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void loadFat32Directory(deviceData, diskPath, dirPath, controller.signal)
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
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [props.open, deviceData, diskPath, dirPath, revision]);

  const writable = overwrite !== undefined;
  useEffect(
    () => () => {
      pending.current?.abort();
    },
    [writable],
  );

  const navigate = (path: string) => {
    setDirPath(path);
    setNewDirName(undefined);
  };
  const run = async (action: (signal: AbortSignal) => Promise<void>, write = true) => {
    if (busy || pending.current || (write && !overwrite)) return;
    const controller = new AbortController();
    pending.current = controller;
    setRunning(true);
    setError('');
    try {
      await action(controller.signal);
      controller.signal.throwIfAborted();
      if (write) {
        setNewDirName(undefined);
        setRevision((value) => value + 1);
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(cause instanceof Error ? cause.message : String(cause));
        props.onError(cause);
      }
    } finally {
      pending.current = undefined;
      setRunning(false);
    }
  };
  const importFiles = (files: File[]) => {
    if (!overwrite || !listing || !files.length) return;
    void run((signal) => importFat32Files(deviceData, diskPath, dirPath, files, overwrite, signal));
  };
  const diskActions: Fat32Action[] = [
    {
      label: '打包并导出',
      icon: 'file-zip',
      run: () =>
        void run(async (signal) => {
          const image = await deviceData.read(diskPath, signal);
          signal.throwIfAborted();
          const name = diskPath
            .split('/')
            .at(-1)!
            .replace(/\.[^.]+$/, '');
          triggerBrowserDownload(`${name || 'FAT32'}.zip`, exportFat32Zip(image));
        }, false),
    },
  ];
  if (overwrite && maxBytes !== undefined) {
    diskActions.push({
      label: '格式化',
      icon: 'clear-all',
      confirm: `格式化“${title}”将清空盘内所有文件和目录。此操作无法撤销。`,
      run: () =>
        void run(async (signal) => {
          await reformatFat32Disk(maxBytes, overwrite, signal);
          if (!signal.aborted) navigate('/');
        }),
    });
  }
  const entryActions = (entry: Fat32Entry) => {
    const actions: Fat32Action[] = [];
    if (entry.kind === 'file') {
      actions.push({
        label: '导出',
        icon: 'cloud-download',
        run: () =>
          void run(async (signal) => {
            const bytes = await exportFat32File(deviceData, diskPath, entry.path, signal);
            if (!signal.aborted) triggerBrowserDownload(entry.name, bytes);
          }, false),
      });
    }
    if (overwrite) {
      actions.push({
        label: '删除',
        icon: 'trash',
        confirm:
          entry.kind === 'directory'
            ? `删除目录“${entry.name}”及其所有内容？此操作无法撤销。`
            : `删除文件“${entry.name}”？此操作无法撤销。`,
        run: () =>
          void run((signal) =>
            removeFat32Entry(deviceData, diskPath, entry.path, overwrite, signal),
          ),
      });
    }
    return actions;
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
      <div
        className="mica-wb-fat32-header"
        ref={(node) => {
          if (node?.parentElement) {
            return bindFat32Drop(
              node.parentElement,
              overwrite && listing && !busy ? importFiles : undefined,
            );
          }
        }}
      >
        <Icon name="database" />
        <strong title={`${title} · ${diskPath}`}>{title}</strong>
        <small>FAT32</small>
        {!overwrite && (
          <small>
            <Icon name="lock" /> 只读
          </small>
        )}
        <Fat32More label="磁盘更多操作" disabled={busy} actions={diskActions} />
      </div>
      {stats && (
        <div className="mica-wb-fat32-stats">
          <progress aria-label="磁盘用量" max={stats.totalBytes} value={stats.usedBytes} />
          <small>
            已用 {formatDiskBytes(stats.usedBytes)} / {formatDiskBytes(stats.totalBytes)}
          </small>
          <small>剩余 {formatDiskBytes(stats.freeBytes)}</small>
        </div>
      )}
      <div className="mica-wb-fat32-toolbar">
        <button
          type="button"
          className="mica-wb-fat32-icon"
          aria-label="返回上级目录"
          title="返回上级目录"
          disabled={busy || dirPath === '/'}
          onClick={() => navigate(parentFat32Dir(dirPath))}
        >
          <Icon name="arrow-up" />
        </button>
        <nav ref={breadcrumbs} className="mica-wb-fat32-path" aria-label="目录路径" title={dirPath}>
          {['根目录', ...segments].map((name, index) => {
            const path = `/${segments.slice(0, index).join('/')}`;
            return (
              <span key={path}>
                {index > 0 && <Icon name="chevron-right" />}
                {path === dirPath ? (
                  <span aria-current="page">{name}</span>
                ) : (
                  <button type="button" disabled={busy} onClick={() => navigate(path)}>
                    {name}
                  </button>
                )}
              </span>
            );
          })}
        </nav>
        <button
          type="button"
          className="mica-wb-fat32-icon"
          aria-label="刷新目录"
          title="刷新目录"
          disabled={busy}
          onClick={() => setRevision((value) => value + 1)}
        >
          <Icon name="refresh" />
        </button>
        {overwrite && (
          <>
            <input
              ref={fileInput}
              type="file"
              hidden
              multiple
              disabled={busy || !listing}
              onChange={(event) => {
                const files = Array.from(event.currentTarget.files ?? []);
                event.currentTarget.value = '';
                importFiles(files);
              }}
            />
            <button
              type="button"
              className="mica-wb-fat32-icon"
              aria-label="导入文件"
              title="导入文件"
              disabled={busy || !listing}
              onClick={() => fileInput.current?.click()}
            >
              <Icon name="cloud-upload" />
            </button>
            <button
              type="button"
              className="mica-wb-fat32-icon"
              aria-label="新建目录"
              title="新建目录"
              aria-expanded={newDirName !== undefined}
              disabled={busy || !listing}
              onClick={() => setNewDirName(newDirName === undefined ? '' : undefined)}
            >
              <Icon name="new-folder" />
            </button>
          </>
        )}
      </div>
      {overwrite && newDirName !== undefined && (
        <form
          className="mica-wb-fat32-mkdir"
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.stopPropagation();
              setNewDirName(undefined);
            }
          }}
          onSubmit={(event) => {
            event.preventDefault();
            event.stopPropagation();
            if (!newDirName.trim()) return;
            void run((signal) =>
              createFat32Directory(
                deviceData,
                diskPath,
                joinFat32Path(dirPath, newDirName),
                overwrite,
                signal,
              ),
            );
          }}
        >
          <Icon name="folder" />
          <input
            autoFocus
            aria-label="新建目录名称"
            placeholder="目录名称"
            value={newDirName}
            disabled={busy}
            onChange={(event) => setNewDirName(event.target.value)}
          />
          <button
            type="submit"
            className="mica-wb-fat32-icon"
            aria-label="确认新建目录"
            title="确认新建目录"
            disabled={busy || !newDirName.trim()}
          >
            <Icon name="check" />
          </button>
          <button
            type="button"
            className="mica-wb-fat32-icon"
            aria-label="取消新建目录"
            title="取消新建目录"
            onClick={() => setNewDirName(undefined)}
          >
            <Icon name="close" />
          </button>
        </form>
      )}

      {error && (
        <div className="mica-wb-fat32-error" role="alert">
          <Icon name="error" /> {error}
        </div>
      )}
      <div className="mica-wb-fat32-entries" key={dirPath} aria-busy={busy}>
        {busy && (
          <div className="mica-wb-fat32-status" role="status">
            {running ? '处理中…' : '读取中…'}
          </div>
        )}
        {!busy && !error && listing?.entries.length === 0 && newDirName === undefined && (
          <div className="mica-wb-fat32-status">
            <Icon name="folder-opened" />
            目录为空
            {overwrite && <small>可拖入文件到此目录</small>}
          </div>
        )}
        {!loading &&
          listing?.entries.map((entry) => (
            <div key={entry.path} className="mica-wb-fat32-entry">
              {entry.kind === 'directory' ? (
                <button
                  type="button"
                  className="mica-wb-fat32-entry-name"
                  title={entry.name}
                  disabled={busy}
                  onClick={() => navigate(entry.path)}
                >
                  <Icon name="folder" /> <span>{entry.name}</span>
                </button>
              ) : (
                <span className="mica-wb-fat32-entry-name" title={entry.name}>
                  <Icon name="file" /> <span>{entry.name}</span>
                </span>
              )}
              <small>{entry.kind === 'directory' ? '目录' : formatDiskBytes(entry.size)}</small>
              <Fat32More
                key={writable ? 'write' : 'read'}
                label={`${entry.name} 的更多操作`}
                disabled={busy}
                actions={entryActions(entry)}
              />
            </div>
          ))}
      </div>
    </ResourcePopover>
  );
}
