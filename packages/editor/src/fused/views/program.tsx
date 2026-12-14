import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { DragEvent, ReactNode, RefObject } from 'react';
import type { DevicePropertyDescriptor, PropertyValue } from '@mica-js/document/fused';
import type { ProgramProject, ProgramSources, ProgramTarget } from '@mica-js/sdk/fused';
import type { IAssetInfo, IAssetProvider, IDeviceDataProvider } from '../providers';
import type { FusedPresentationValue } from '../runtime/protocol';
import { Icon } from '../parts/activity-bar-part';
import { Fat32BrowserPopover, triggerBrowserDownload } from './fat32-browser';
import { formatDiskBytes } from './disk-size';

export function programPackageCandidates(
  paths: readonly string[],
  loader: ProgramTarget['loader'],
  formats: readonly string[] = [],
): readonly string[] {
  if (loader === 'memory')
    return paths
      .filter((path) => path.startsWith('assets/') && formats.includes(programFormat(path) ?? ''))
      .sort();
  const directories = new Set<string>();
  for (const path of paths) {
    if (!path.startsWith('assets/')) continue;
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join('/'));
  }
  return [...directories].sort();
}

const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp'] as const;

/** 资源属性查询资产的用途；固件与程序绑定都按程序请求。 */
function assetRequestKind(descriptor: DevicePropertyDescriptor): 'image' | 'binary' | 'program' {
  if (descriptor.type === 'image') return 'image';
  return descriptor.type === 'program' || descriptor.type === 'firmware' ? 'program' : 'binary';
}

/** 属性接受的扩展名，不带点；返回 `undefined` 表示不限格式。 */
function assetRequestFormats(
  descriptor: DevicePropertyDescriptor,
  memory: boolean,
): readonly string[] | undefined {
  if (descriptor.type === 'program') return memory ? descriptor.formats : ['zip'];
  if (descriptor.type === 'firmware') return ['bin', 'hex', 'elf'];
  if (descriptor.type === 'binary') return descriptor.extensions?.map((ext) => ext.slice(1));
  return undefined;
}

function assetRequestAccept(
  descriptor: DevicePropertyDescriptor,
  memory: boolean,
): string | undefined {
  const formats =
    assetRequestFormats(descriptor, memory) ??
    (descriptor.type === 'image' ? IMAGE_EXTENSIONS : undefined);
  return formats === undefined || formats.length === 0
    ? undefined
    : formats.map((extension) => `.${extension}`).join(',');
}

/** 上传前按属性声明的格式快速拒绝，避免为不支持的文件打开写入流程。 */
export function resourceAcceptsFile(
  descriptor: DevicePropertyDescriptor,
  memory: boolean,
  name: string,
): boolean {
  if (descriptor.type === 'disk') return name.trim().length > 0;
  const extension = name.split('.').at(-1)?.toLowerCase() ?? '';
  if (extension === '' || extension === name.toLowerCase()) return false;
  const formats =
    assetRequestFormats(descriptor, memory) ??
    (descriptor.type === 'image' ? IMAGE_EXTENSIONS : undefined);
  return formats === undefined || formats.length === 0
    ? true
    : formats.some((format) => format.toLowerCase() === extension);
}

/** 上传入口的动词按属性类型区分，已有绑定时说明会替换或覆写。 */
function uploadLabel(descriptor: DevicePropertyDescriptor, bound: boolean): string {
  if (descriptor.type === 'disk') {
    return '从本地写入镜像…';
  }
  const noun =
    descriptor.type === 'program' || descriptor.type === 'firmware'
      ? '固件'
      : descriptor.type === 'image'
        ? '图片'
        : '文件';
  return bound ? `上传并替换${noun}…` : `上传${noun}…`;
}

function validateAssetSelection(asset: IAssetInfo): void {
  if (
    typeof asset.id !== 'string' ||
    !asset.id.trim() ||
    typeof asset.name !== 'string' ||
    !asset.name.trim()
  ) {
    throw new Error('asset/invalid-selection: 资产信息无效');
  }
}

/** 将本地文件上传至宿主资产库。 */
export async function uploadAssetResource(options: {
  readonly property: string;
  readonly descriptor: DevicePropertyDescriptor;
  readonly memory: boolean;
  readonly designator: string | undefined;
  readonly replace: string | undefined;
  readonly fileName: string;
  readonly bytes: Uint8Array;
  readonly assets: Pick<IAssetProvider, 'upload'>;
  readonly signal: AbortSignal;
}): Promise<PropertyValue | undefined> {
  const formats = assetRequestFormats(options.descriptor, options.memory);
  const asset = await options.assets.upload!({
    kind: assetRequestKind(options.descriptor),
    ...(formats === undefined ? {} : { formats }),
    designator: options.designator,
    property: options.property,
    name: options.fileName,
    bytes: options.bytes,
    replace: options.replace,
    signal: options.signal,
  });
  if (asset === undefined) return undefined;
  validateAssetSelection(asset);
  return { mode: 'asset', assetId: asset.id, name: asset.name };
}

/** 从资产库选择并读取字节，作为覆写 `disk` 的数据源（不修改原资产，不保存资产引用）。 */
export async function selectDiskAsset(options: {
  readonly assets: Pick<IAssetProvider, 'select' | 'read'>;
  readonly signal: AbortSignal;
}): Promise<Uint8Array | undefined> {
  const asset = await options.assets.select({ kind: 'binary', signal: options.signal });
  if (asset === undefined) return undefined;
  validateAssetSelection(asset);
  const bytes = await options.assets.read(asset.id, options.signal);
  options.signal.throwIfAborted();
  if (!(bytes instanceof Uint8Array)) {
    throw new Error('disk/source-resolve-failed: 资产未返回有效镜像字节');
  }
  return bytes.slice();
}

export function programFormat(path: string): 'bin' | 'hex' | 'elf' | undefined {
  const ext = path.split('.').at(-1)?.toLowerCase();
  return ext === 'bin'
    ? 'bin'
    : ext === 'hex' || ext === 'ihx'
      ? 'hex'
      : ext === 'elf' || ext === 'axf'
        ? 'elf'
        : undefined;
}

export function validateProgramProjects(
  values: readonly ProgramProject[],
): readonly ProgramProject[] {
  if (
    !Array.isArray(values) ||
    values.some(
      (value) =>
        !value ||
        typeof value.id !== 'string' ||
        !value.id.trim() ||
        typeof value.title !== 'string' ||
        !value.title.trim(),
    ) ||
    new Set(values.map((value) => value.id)).size !== values.length
  )
    throw new Error('program/project-selection-failed: 项目信息无效');
  return values;
}

export function ResourcePopover(props: {
  readonly id: string;
  readonly anchor: RefObject<HTMLButtonElement | null>;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly label: string;
  readonly className: string;
  readonly children: ReactNode;
}) {
  const element = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const popup = element.current;
    const anchor = props.anchor.current;
    if (!props.open || popup === null || anchor === null) return;
    popup.showPopover();
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const width = popup.offsetWidth;
      const height = popup.offsetHeight;
      popup.style.left = `${Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8))}px`;
      popup.style.top = `${Math.max(8, Math.min(rect.bottom + 4 + height <= window.innerHeight - 8 ? rect.bottom + 4 : rect.top - height - 4, window.innerHeight - height - 8))}px`;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(popup);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [props.open, props.anchor]);
  return props.open ? (
    <div
      id={props.id}
      ref={element}
      popover="auto"
      className={`mica-wb-resource-popover ${props.className}`}
      aria-label={props.label}
      onToggle={(event) => {
        if (!event.currentTarget.matches(':popover-open')) props.onClose();
      }}
    >
      {props.children}
    </div>
  ) : null;
}

export function ResourceField(props: {
  readonly name: string;
  readonly descriptor: DevicePropertyDescriptor;
  readonly value: PropertyValue | undefined;
  readonly overridden: boolean;
  readonly target: ProgramTarget;
  readonly sources: ProgramSources | undefined;
  readonly assets: IAssetProvider | undefined;
  /** 文档同级 `deviceData/` 目录；`disk` 的上传与资产库选择均覆盖写回此处。 */
  readonly deviceData?: IDeviceDataProvider | undefined;
  /** 当前属性的器件位号；宿主用它命名上传的资产。 */
  readonly designator: string | undefined;
  /** 返回可以原位替换的资产 UUID；文档里还有其他属性引用时为 `undefined`。 */
  readonly assetReplacement: (assetId: string | undefined) => string | undefined;
  readonly packagePaths: readonly string[];
  readonly snapshot: FusedPresentationValue | undefined;
  readonly disabled: boolean;
  readonly set: (value: PropertyValue) => void;
  readonly reset: () => void;
  readonly validate: (value: PropertyValue, signal: AbortSignal) => Promise<Uint8Array | undefined>;
  readonly commit: (value: PropertyValue, signal: AbortSignal) => Promise<void>;
  readonly overwriteDisk?: ((bytes: Uint8Array, signal: AbortSignal) => Promise<void>) | undefined;
  readonly onOpenProject: (id: string) => void;
  readonly onError: (error: unknown) => void;
}) {
  const { descriptor, target, sources } = props;
  const reference =
    props.value !== null && typeof props.value === 'object' ? props.value : undefined;
  const [menu, setMenu] = useState(false);
  const [packagePicker, setPackagePicker] = useState(false);
  const [details, setDetails] = useState(false);
  const [fat32Browser, setFat32Browser] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [projectFormat, setProjectFormat] = useState<string>();
  const [address, setAddress] = useState('');
  const [preview, setPreview] = useState<string>();
  const menuId = useId();
  const detailsId = useId();
  const fat32Id = useId();
  const menuButton = useRef<HTMLButtonElement>(null);
  const detailsButton = useRef<HTMLButtonElement>(null);
  const fat32Button = useRef<HTMLButtonElement>(null);
  const uploadInput = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | undefined>(undefined);
  const retryChoice = useRef<((signal: AbortSignal) => Promise<void>) | undefined>(undefined);
  const signature = JSON.stringify([target, props.value]);
  useEffect(() => {
    pending.current?.abort();
    setBusy(false);
    setError('');
    setMenu(false);
    setPackagePicker(false);
    setFat32Browser(false);
    retryChoice.current = undefined;
    return () => {
      pending.current?.abort();
    };
  }, [signature, props.disabled, sources, props.assets, props.deviceData]);
  const fail = (cause: unknown) => {
    setError(cause instanceof Error ? cause.message : String(cause));
    props.onError(cause);
  };
  const runAction = async (action: (signal: AbortSignal) => Promise<void>, readOnly = false) => {
    if (busy || (props.disabled && !readOnly)) return;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setMenu(false);
    setBusy(true);
    setError('');
    retryChoice.current = action;
    try {
      await action(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted) fail(cause);
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  const perform = (choose: (signal: AbortSignal) => Promise<PropertyValue | undefined>) =>
    runAction(async (signal) => {
      const value = await choose(signal);
      if (value === undefined || signal.aborted) return;
      const apply = async (nextSignal: AbortSignal) => {
        await props.validate(value, nextSignal);
        if (nextSignal.aborted) return;
        await props.commit(value, nextSignal);
        setPackagePicker(false);
      };
      retryChoice.current = apply;
      await apply(signal);
    });
  const program = descriptor.type === 'program';
  const disk = descriptor.type === 'disk';
  const diskPath = disk && reference?.mode === 'deviceData' ? reference.path : undefined;
  const [diskSize, setDiskSize] = useState<number>();
  const [statFailed, setStatFailed] = useState(false);
  const [diskRevision, setDiskRevision] = useState(0);
  useEffect(() => {
    setDiskSize(undefined);
    setStatFailed(false);
    if (diskPath === undefined || !props.deviceData?.stat) return;
    const controller = new AbortController();
    const { signal } = controller;
    void props.deviceData.stat(diskPath, signal).then(
      ({ size }) => {
        if (!signal.aborted) setDiskSize(size);
      },
      () => {
        if (!signal.aborted) setStatFailed(true);
      },
    );
    return () => controller.abort();
  }, [props.deviceData, diskPath, diskRevision, props.disabled]);
  const overwriteDisk =
    props.overwriteDisk &&
    (async (bytes: Uint8Array, signal: AbortSignal) => {
      await props.overwriteDisk!(bytes, signal);
      if (!signal.aborted) setDiskRevision((value) => value + 1);
    });
  const fat32Disk =
    disk &&
    descriptor.format === 'fat32' &&
    reference?.mode === 'deviceData' &&
    props.deviceData !== undefined;
  const memory = target.loader === 'memory';
  const canUpload =
    !props.disabled &&
    (disk
      ? props.deviceData !== undefined && props.overwriteDisk !== undefined
      : props.assets?.upload !== undefined);
  const referenceAssetId = reference?.mode === 'asset' ? reference.assetId : undefined;
  const chooseUpload = (file: File): void => {
    if (!canUpload) return;
    if (!resourceAcceptsFile(descriptor, memory, file.name)) {
      fail(new Error(`不支持的文件格式：${file.name}`));
      return;
    }
    if (disk) {
      void runAction(async (signal) => {
        const bytes = new Uint8Array(await file.arrayBuffer());
        signal.throwIfAborted();
        const apply = (nextSignal: AbortSignal) => overwriteDisk!(bytes, nextSignal);
        retryChoice.current = apply;
        await apply(signal);
      });
      return;
    }
    void perform(async (signal) => {
      const bytes = new Uint8Array(await file.arrayBuffer());
      signal.throwIfAborted();
      return uploadAssetResource({
        property: props.name,
        descriptor,
        memory,
        designator: props.designator,
        replace: props.assetReplacement(referenceAssetId),
        fileName: file.name,
        bytes,
        assets: props.assets!,
        signal,
      });
    });
  };
  const acceptsDrop = (event: DragEvent<HTMLDivElement>): boolean =>
    canUpload && !fat32Browser && event.dataTransfer.types.includes('Files');
  const sourceName =
    reference?.mode === 'package'
      ? reference.src
      : reference?.mode === 'deviceData'
        ? reference.path
        : reference?.name;
  const name = reference?.mode === 'project' ? (reference.name ?? reference.projectId) : sourceName;
  const source =
    reference?.mode === 'asset'
      ? '资产库'
      : reference?.mode === 'project'
        ? '项目'
        : reference?.mode === 'package'
          ? '内置资源'
          : reference?.mode === 'deviceData'
            ? '器件数据'
            : '';
  const sourceIcon =
    reference?.mode === 'asset'
      ? 'cloud'
      : reference?.mode === 'project'
        ? 'project'
        : reference?.mode === 'deviceData'
          ? 'database'
          : 'package';
  const hasDetails =
    (program && memory) ||
    (!program && (reference?.mode === 'asset' || reference?.mode === 'deviceData'));
  const detailsTitle = program ? '装载设置' : '资源详情';
  useEffect(() => {
    setPreview(undefined);
    if (descriptor.type !== 'image' || !reference) return;
    const controller = new AbortController();
    let url: string | undefined;
    void props
      .validate(reference, controller.signal)
      .then((bytes) => {
        if (controller.signal.aborted || bytes === undefined) return;
        const type = sourceName?.toLowerCase().endsWith('.svg') ? 'image/svg+xml' : 'image/png';
        url = URL.createObjectURL(new Blob([bytes.slice().buffer], { type }));
        setPreview(url);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) fail(cause);
      });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [signature, props.assets, retry]);
  const candidates = program
    ? programPackageCandidates(props.packagePaths, target.loader, descriptor.formats)
    : props.packagePaths
        .filter(
          (path) =>
            path.startsWith('assets/') &&
            (descriptor.type === 'image'
              ? /\.(png|svg)$/i.test(path)
              : descriptor.type === 'firmware'
                ? programFormat(path) !== undefined
                : !descriptor.extensions?.length ||
                  descriptor.extensions.some((ext) =>
                    path.toLowerCase().endsWith(ext.toLowerCase()),
                  )),
        )
        .sort();
  const format = reference?.mode === 'project' ? projectFormat : programFormat(sourceName ?? '');
  const defaults = program ? descriptor.defaults : undefined;
  const selectedSpace =
    reference && 'addressSpace' in reference
      ? (reference.addressSpace ?? defaults?.addressSpace)
      : defaults?.addressSpace;
  const loadAddress =
    reference && 'loadAddress' in reference
      ? (reference.loadAddress ?? defaults?.loadAddress)
      : defaults?.loadAddress;
  const spaces = descriptor.addressSpaces ?? {};
  useEffect(
    () => setAddress(loadAddress === undefined ? '' : `0x${loadAddress.toString(16)}`),
    [loadAddress, signature],
  );
  useEffect(() => {
    setProjectFormat(undefined);
    if (!details || reference?.mode !== 'project' || !sources?.projects) return;
    const controller = new AbortController();
    void sources.projects
      .resolve(reference.projectId, target, controller.signal)
      .then((artifact) => {
        if (controller.signal.aborted) return;
        if (artifact.kind !== target.loader) throw new Error('program/loader-mismatch');
        setProjectFormat(artifact.kind === 'memory' ? artifact.format : undefined);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) fail(cause);
      });
    return () => controller.abort();
  }, [details, signature, sources, retry]);
  const validAddress = (space: string, value: number) => {
    const range = spaces[space];
    return (
      range &&
      Number.isSafeInteger(value) &&
      value >= range.start &&
      value < range.start + range.size
    );
  };
  const saveAddress = () => {
    if (props.disabled || !reference || format !== 'bin') return;
    const value = /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(address.trim()) ? Number(address) : NaN;
    if (!selectedSpace || !validAddress(selectedSpace, value)) {
      fail(new Error('program/out-of-range: 装载地址不在空间范围内'));
      return;
    }
    void perform(async () => ({ ...reference, loadAddress: value }));
  };
  const snapshot = props.snapshot;
  const canReadDisk = diskPath !== undefined && props.deviceData !== undefined;
  const readDisk = async (signal: AbortSignal) => {
    if (!canReadDisk) return;
    const bytes = await props.deviceData!.read(diskPath, signal);
    signal.throwIfAborted();
    setDiskSize(bytes.byteLength);
    triggerBrowserDownload(diskPath.split('/').at(-1)!, bytes);
  };
  const diskLabel =
    diskSize !== undefined ? formatDiskBytes(diskSize) : statFailed ? '大小不可用' : '—';
  const sourceButton = (
    <button
      type="button"
      ref={menuButton}
      className="mica-wb-resource-action"
      aria-label={
        disk
          ? `${descriptor.title ?? props.name}读写`
          : `${name ? '更换' : '选择'}${descriptor.title ?? props.name}来源`
      }
      title={disk ? '镜像读写' : `${name ? '更换' : '选择'}来源`}
      aria-controls={menuId}
      aria-expanded={menu}
      disabled={busy || (disk ? !canReadDisk && !canUpload : props.disabled)}
      onClick={() => setMenu(!menu)}
    >
      <Icon name="chevron-down" />
    </button>
  );
  return (
    <div
      className={`mica-wb-property mica-wb-resource-field${dragging ? ' is-drop-target' : ''}`}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          if (menu) menuButton.current?.focus();
          else if (details) detailsButton.current?.focus();
          else if (fat32Browser) fat32Button.current?.focus();
          setMenu(false);
          setDetails(false);
          setFat32Browser(false);
          setPackagePicker(false);
        }
      }}
      onDragEnter={(event) => {
        if (!acceptsDrop(event)) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragOver={(event) => {
        if (!acceptsDrop(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setDragging(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        if (!acceptsDrop(event)) return;
        const file = event.dataTransfer.files[0];
        if (file !== undefined) chooseUpload(file);
      }}
    >
      <label title={disk ? undefined : descriptor.description}>
        {descriptor.title ?? props.name}
      </label>
      <div className="mica-wb-property-control">
        <input
          ref={uploadInput}
          type="file"
          hidden
          disabled={!canUpload}
          accept={disk ? undefined : assetRequestAccept(descriptor, memory)}
          aria-label={uploadLabel(descriptor, reference !== undefined)}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file !== undefined) chooseUpload(file);
          }}
        />
        {dragging && (
          <span className="mica-wb-resource-drop">
            {disk
              ? '松开以覆写镜像'
              : reference === undefined
                ? '松开以上传文件'
                : '松开以替换当前文件'}
          </span>
        )}
        <div className="mica-wb-program-control">
          <div className={`mica-wb-resource-control${disk ? ' mica-wb-disk-control' : ''}`}>
            {preview && <img className="mica-wb-resource-preview" src={preview} alt="" />}
            <div className="mica-wb-resource-summary">
              {(source || disk) && (
                <span
                  className="mica-wb-resource-source"
                  title={source}
                  aria-label={source || undefined}
                >
                  <Icon name={disk ? 'database' : sourceIcon} />
                </span>
              )}
              <span className="mica-wb-resource-name" title={disk ? undefined : name}>
                {disk ? diskLabel : (name ?? (canUpload ? '未设置 · 可拖入文件' : '未设置'))}
              </span>
              {disk && descriptor.format === 'fat32' && <small>· FAT32</small>}
              {!disk && source && !props.overridden && <small>默认</small>}
            </div>
            {!disk && sourceButton}
            {fat32Disk && (
              <button
                ref={fat32Button}
                className="mica-wb-resource-action"
                aria-label="管理盘内文件"
                title="管理盘内文件"
                aria-controls={fat32Id}
                aria-expanded={fat32Browser}
                disabled={busy}
                onClick={() => setFat32Browser(!fat32Browser)}
              >
                <Icon name="folder-opened" />
              </button>
            )}
            {hasDetails && (
              <button
                ref={detailsButton}
                className="mica-wb-resource-action"
                aria-label={detailsTitle}
                title={detailsTitle}
                aria-controls={detailsId}
                aria-expanded={details}
                onClick={() => setDetails(!details)}
              >
                <Icon name={program ? 'settings-gear' : 'info'} />
              </button>
            )}
            {disk && sourceButton}
            {reference?.mode === 'project' && (
              <button
                title="打开项目"
                aria-label="打开项目"
                onClick={() => props.onOpenProject(reference.projectId)}
              >
                <Icon name="go-to-file" />
              </button>
            )}
          </div>
          <ResourcePopover
            id={menuId}
            anchor={menuButton}
            open={menu}
            onClose={() => setMenu(false)}
            className="mica-wb-resource-menu"
            label={disk ? '镜像读写' : '资源来源'}
          >
            {canReadDisk && (
              <button type="button" onClick={() => void runAction(readDisk, true)}>
                读取并下载镜像
              </button>
            )}
            {canUpload && (
              <button
                disabled={props.disabled}
                onClick={() => {
                  setMenu(false);
                  uploadInput.current?.click();
                }}
              >
                {uploadLabel(descriptor, reference !== undefined)}
              </button>
            )}
            {(!disk || (canUpload && props.assets)) && (
              <button
                disabled={!props.assets}
                onClick={() => {
                  if (disk) {
                    void runAction(async (signal) => {
                      const bytes = await selectDiskAsset({ assets: props.assets!, signal });
                      if (bytes === undefined || signal.aborted) return;
                      const apply = (nextSignal: AbortSignal) => overwriteDisk!(bytes, nextSignal);
                      retryChoice.current = apply;
                      await apply(signal);
                    });
                    return;
                  }
                  void perform(async (signal) => {
                    const formats = assetRequestFormats(descriptor, memory);
                    const asset = await props.assets!.select({
                      kind: assetRequestKind(descriptor),
                      ...(formats === undefined ? {} : { formats }),
                      signal,
                    });
                    if (asset === undefined) return undefined;
                    validateAssetSelection(asset);
                    return { mode: 'asset', assetId: asset.id, name: asset.name };
                  });
                }}
              >
                {disk ? '从资产库写入镜像…' : '从资产库选择…'}
              </button>
            )}
            {program && (
              <button
                disabled={!sources?.projects?.select}
                onClick={() =>
                  void perform(async (signal) => {
                    const project = await sources!.projects!.select!(
                      { ...target, templateIds: [...(descriptor.templates ?? [])] },
                      signal,
                    );
                    if (project === undefined) return undefined;
                    validateProgramProjects([project]);
                    return { mode: 'project', projectId: project.id, name: project.title };
                  })
                }
              >
                从项目选择…
              </button>
            )}
            {!disk && (
              <button
                onClick={() => {
                  setMenu(false);
                  setPackagePicker(true);
                }}
              >
                从内置资源选择…
              </button>
            )}
            {!disk && props.overridden && descriptor.default !== undefined && (
              <button
                onClick={() => {
                  setMenu(false);
                  props.reset();
                }}
              >
                恢复默认
              </button>
            )}
            {!disk && descriptor.nullable && props.value !== null && (
              <button
                onClick={() => {
                  setMenu(false);
                  props.set(null);
                }}
              >
                清除
              </button>
            )}
          </ResourcePopover>
          {!disk && packagePicker && (
            <div className="mica-wb-resource-control">
              <select
                aria-label="内置资源"
                disabled={busy || props.disabled}
                value=""
                onChange={(event) => {
                  const src = event.target.value;
                  if (src) void perform(async () => ({ mode: 'package', src }));
                }}
              >
                <option value="">选择内置资源</option>
                {candidates.map((path) => (
                  <option key={path} value={path}>
                    {path}
                  </option>
                ))}
              </select>
              {!candidates.length && <span>没有匹配的内置资源</span>}
              <button disabled={busy} onClick={() => setPackagePicker(false)}>
                取消
              </button>
            </div>
          )}
          {busy && <span role="status">{disk ? '正在读写镜像…' : '选择／校验中…'}</span>}
          {error && (
            <div role="alert">
              {error}
              <button
                disabled={busy}
                onClick={() => {
                  setError('');
                  setRetry((value) => value + 1);
                  if (props.disabled && canReadDisk) void runAction(readDisk, true);
                  else if (retryChoice.current) void runAction(retryChoice.current);
                }}
              >
                重试
              </button>
            </div>
          )}
          <ResourcePopover
            id={detailsId}
            anchor={detailsButton}
            open={details && hasDetails}
            onClose={() => setDetails(false)}
            className="mica-wb-resource-details"
            label={detailsTitle}
          >
            {!program && reference?.mode === 'asset' && (
              <div className="mica-wb-resource-details">UUID：{reference.assetId}</div>
            )}
            {!program && reference?.mode === 'deviceData' && (
              <>
                <div>路径：{reference.path}</div>
                <div>镜像大小：{diskSize === undefined ? '不可用' : `${diskSize} B`}</div>
                {descriptor.maxBytes !== undefined && <div>容量上限：{descriptor.maxBytes} B</div>}
              </>
            )}
            {program && (
              <div className="mica-wb-resource-details">
                {reference?.mode === 'asset' && <div>UUID：{reference.assetId}</div>}
                {memory && (
                  <>
                    <div>格式：{format?.toUpperCase() ?? '等待产物信息'}</div>
                    {format === 'elf' &&
                      Object.entries(spaces).map(([id, space]) => (
                        <div key={id}>
                          {space.title ?? id}: [0x{space.start.toString(16)}, 0x
                          {(space.start + space.size).toString(16)})
                        </div>
                      ))}
                    {(format === 'bin' || format === 'hex') && (
                      <label>
                        地址空间
                        <select
                          aria-label="地址空间"
                          value={selectedSpace ?? ''}
                          disabled={
                            props.disabled || busy || Object.keys(spaces).length < 2 || !reference
                          }
                          onChange={(event) => {
                            const addressSpace = event.target.value;
                            if (
                              format === 'bin' &&
                              loadAddress !== undefined &&
                              !validAddress(addressSpace, loadAddress)
                            ) {
                              fail(new Error('program/out-of-range'));
                              return;
                            }
                            if (reference)
                              void perform(async () => ({ ...reference, addressSpace }));
                          }}
                        >
                          {Object.entries(spaces).map(([id, space]) => (
                            <option key={id} value={id}>
                              {space.title ?? id}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    {format === 'bin' && (
                      <label>
                        装载地址
                        <input
                          aria-label="装载地址"
                          value={address}
                          disabled={props.disabled || busy || !reference}
                          onChange={(event) => setAddress(event.target.value)}
                          onBlur={saveAddress}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                              event.preventDefault();
                              saveAddress();
                            }
                          }}
                        />
                      </label>
                    )}
                    {snapshot &&
                      typeof snapshot === 'object' &&
                      'kind' in snapshot &&
                      snapshot.kind === 'firmware' &&
                      snapshot.segments.map((segment, index) => (
                        <div key={index}>
                          {segment.addressSpace}: 0x{segment.address.toString(16)} ·{' '}
                          {segment.bytes.byteLength} 字节
                        </div>
                      ))}
                  </>
                )}
              </div>
            )}
          </ResourcePopover>
          {fat32Disk && (
            <Fat32BrowserPopover
              id={fat32Id}
              anchor={fat32Button}
              open={fat32Browser}
              onClose={() => setFat32Browser(false)}
              title={descriptor.title ?? props.name}
              diskPath={reference.path}
              maxBytes={descriptor.maxBytes}
              deviceData={props.deviceData!}
              disabled={props.disabled}
              overwriteDisk={overwriteDisk}
              onError={props.onError}
            />
          )}
        </div>
      </div>
    </div>
  );
}
