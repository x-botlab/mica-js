import type { Event } from '@mica-js/core/lifecycle';
import type { DeviceLock, FusedDocument } from '@mica-js/document/fused';

export interface IAssetInfo {
  readonly id: string;
  /** File name including its extension; used to identify program formats. */
  readonly name: string;
}

export interface IAssetRequest {
  readonly kind: 'image' | 'binary' | 'program';
  readonly formats?: readonly string[];
  readonly signal: AbortSignal;
}

export interface IAssetUploadRequest {
  readonly kind: 'image' | 'binary' | 'program';
  readonly formats?: readonly string[];
  /** 目标属性的器件位号；宿主据此命名资产，实例没有位号时为 `undefined`。 */
  readonly designator: string | undefined;
  /** 目标属性的名称，与位号一起构成宿主侧的资产名。 */
  readonly property: string;
  /** 上传文件的原始文件名，含扩展名。 */
  readonly name: string;
  readonly bytes: Uint8Array;
  /**
   * 可以原位替换的资产 UUID：当前绑定，且文档里没有其他属性引用它。
   * 宿主复用它时保留 UUID，用户不会为同一个属性积累历史固件。
   */
  readonly replace: string | undefined;
  readonly signal: AbortSignal;
}

export interface IAssetProvider {
  select(request: IAssetRequest): Promise<IAssetInfo | undefined>;
  read(assetId: string, signal: AbortSignal): Promise<Uint8Array>;
  /**
   * 写入用户上传的文件并返回可直接绑定的资产。宿主决定命名与替换规则；
   * 未实现时属性面板不提供上传入口。
   */
  upload?(request: IAssetUploadRequest): Promise<IAssetInfo | undefined>;
}

/** Selection of one existing file below the document's sibling `deviceData/` directory. */
export interface IDeviceDataSelectRequest {
  readonly signal: AbortSignal;
}

/** Import of one user file into the document's sibling `deviceData/` directory. */
export interface IDeviceDataImportRequest {
  /** Original file name; the host normalizes it into a relative POSIX path. */
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly signal: AbortSignal;
}

/**
 * Host access to the `deviceData/` directory next to the edited `.sch` (RFC 0029).
 *
 * `read` and `write` back image initialization, run preparation, end-of-run persistence and
 * inspector image overwrites. `select` and `import` are optional legacy hooks.
 */
export interface IDeviceDataProvider {
  /** Actual image size in bytes, without loading its contents into the inspector. */
  stat?(path: string, signal?: AbortSignal): Promise<{ readonly size: number }>;
  read(path: string, signal?: AbortSignal): Promise<Uint8Array>;
  write(path: string, bytes: Uint8Array): Promise<void>;
  select?(request: IDeviceDataSelectRequest): Promise<string | undefined>;
  import?(request: IDeviceDataImportRequest): Promise<string | undefined>;
}

export type { DeviceRegistry as IDeviceProvider } from '@mica-js/document/fused';

export type AccessDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly code: string; readonly message: string };

export interface IDocumentAccess {
  readonly edit: AccessDecision;
  readonly run: AccessDecision;
}

export interface IDocumentAccessContext<TDocument = FusedDocument> {
  readonly document: TDocument;
}

export interface IDeviceAdditionContext<
  TDocument = FusedDocument,
> extends IDocumentAccessContext<TDocument> {
  readonly device: DeviceLock;
}

export interface IWorkbenchAccessProvider<TDocument = FusedDocument> {
  evaluateDocument(context: IDocumentAccessContext<TDocument>): Promise<IDocumentAccess>;
  canAddDevice(context: IDeviceAdditionContext<TDocument>): Promise<AccessDecision>;
  readonly onDidChange: Event<void>;
}
