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
  /** Returns a writable handle for the same project asset that `read` resolves. */
  getFileHandle?(assetId: string): Promise<Pick<FileSystemFileHandle, 'createWritable'>>;
  /**
   * 写入用户上传的文件并返回可直接绑定的资产。宿主决定命名与替换规则；
   * 未实现时属性面板不提供上传入口。
   */
  upload?(request: IAssetUploadRequest): Promise<IAssetInfo | undefined>;
}

export type { DeviceRegistry as IDeviceProvider } from '@mica-js/document/fused';

export type AccessDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly code: string; readonly message: string };

export interface IDocumentAccess {
  readonly edit: AccessDecision;
  readonly run: AccessDecision;
}

export interface IDocumentAccessContext {
  readonly document: FusedDocument;
}

export interface IDeviceAdditionContext extends IDocumentAccessContext {
  readonly device: DeviceLock;
}

export interface IWorkbenchAccessProvider {
  evaluateDocument(context: IDocumentAccessContext): Promise<IDocumentAccess>;
  canAddDevice(context: IDeviceAdditionContext): Promise<AccessDecision>;
  readonly onDidChange: Event<void>;
}
