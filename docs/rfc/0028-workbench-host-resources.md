# 工作台文档与宿主资产

- Start Date: 2026-11-17
- Reference Issues: —（尚未实现）
- Implementation PR: [#285](https://github.com/x-botlab/mica-js/pull/285)

规定融合工作台的数据接入、保存回调和宿主资产选择。为收窄宿主接入，文档直接传入，资源由稳定身份解析。MUST 表示强制要求，SHOULD 表示推荐要求。

修订（2026-12-02）：采用 [RFC 0020](./0020-unified-device-package.md) 的版本解析契约，使工作台打开已有文档时获得兼容更新。

修订（2026-12-06）：随 [RFC 0029](./0029-disk-properties.md) 将 `disk` 镜像迁移至文档同级 `device-data/` 目录，移除 `IAssetProvider` 中面向 `disk` 的 `getFileHandle` 与项目资产目录绑定要求，并新增 `deviceData` 宿主入口。

修订（2026-12-07）：文档同级目录与引用 `mode` 统一改为 `deviceData`；宿主入口名 `deviceData` 不变。

修订（2026-12-11）：随 [RFC 0029](./0029-disk-properties.md) 移除 `disk` 的 `access` 字段；`disk` 持久化保持为 `deviceData/` 目录，可通过 `IAssetProvider`（`select` / `read`）读取资产作为覆盖 `deviceData/` 文件的数据源。

## 声明

创建工作台时提供下列宿主字段；其余编辑器能力见 [RFC 0025](./0025-fused-runtime.md)。

| 字段                  | 类型                       | 必填 | 约束                                                                 |
| --------------------- | -------------------------- | ---- | -------------------------------------------------------------------- |
| `document`            | FusedDocument              | 是   | 初始文档数据，框架校验并捕获独立只读快照                             |
| `saveDocument`        | function                   | 否   | `(document: FusedDocument) => Promise<void>`，完成表示保存此快照成功 |
| `assetProvider`       | IAssetProvider             | 否   | 已保存资产引用读取和用户主动选择的宿主能力                           |
| `deviceData`          | IDeviceDataProvider        | 否   | 文档同级 `deviceData/` 目录的读取、写入及选择/导入入口，见 RFC 0029  |
| `deviceVersionPolicy` | `'compatible' \| 'locked'` | 否   | 默认 `compatible`；注册表只提供精确读取时，行为等同于 `locked`       |

```ts
interface IAssetInfo {
  readonly id: string;
  readonly name: string;
}
interface IAssetRequest {
  readonly kind: 'image' | 'binary' | 'program';
  readonly formats?: readonly string[];
  readonly signal: AbortSignal;
}
interface IAssetUploadRequest {
  readonly kind: 'image' | 'binary' | 'program';
  readonly formats?: readonly string[];
  /** 目标属性的器件位号；实例没有位号时为 `undefined`。 */
  readonly designator: string | undefined;
  readonly property: string;
  readonly name: string;
  readonly bytes: Uint8Array;
  /** 可以原位替换的资产身份：当前绑定，且文档里没有其他属性引用它。 */
  readonly replace: string | undefined;
  readonly signal: AbortSignal;
}
interface IAssetProvider {
  select(request: IAssetRequest): Promise<IAssetInfo | undefined>;
  read(assetId: string, signal: AbortSignal): Promise<Uint8Array>;
  upload?(request: IAssetUploadRequest): Promise<IAssetInfo | undefined>;
}
interface IDeviceDataProvider {
  read(path: string, signal?: AbortSignal): Promise<Uint8Array>;
  write(path: string, bytes: Uint8Array): Promise<void>;
  select(request: { readonly signal: AbortSignal }): Promise<string | undefined>;
  import?(request: {
    readonly name: string;
    readonly bytes: Uint8Array;
    readonly signal: AbortSignal;
  }): Promise<string | undefined>;
}
```

- `id` 是宿主提供的非空资产身份，通常为 UUID；`name` 为非空文件名，包含程序格式扩展名。
- `kind` 与 `formats` 表示选择条件；内存程序使用声明格式，文件集资产使用 `zip`，二进制与 `disk` 使用 `kind: 'binary'`（`disk` 省略 `formats`，普通二进制使用属性扩展名）。
- 资产 UUID SHOULD 对应不可变内容；名称作为显示及格式元信息，读取始终使用 `id`。
- 资产库的枚举、搜索和上传属于宿主选择界面，编辑器 MUST NOT 请求枚举资产。
- 提供 `upload` 时编辑器在资源属性上开放“上传文件…”与文件拖入。编辑器读入用户选中的文件，宿主负责命名、替换和写入。可用的来源入口由属性类型和宿主能力决定。
- `program` 可使用宿主项目选择接口，见 [RFC 0025](./0025-fused-runtime.md)。

## 运行时

- 宿主负责文档身份、存储位置、读取和序列化；工作台通过内容事件发布已提交的文档快照。
- `compatible` 模式打开文档时，为每个已有实例引用的器件 ID 查询一次。稳定版本以原锁版本为 caret 范围的下限，例如 `0.2.3` 使用 `^0.2.3`。预发布及 `locked` 模式按原锁读取。
- 解析成功后，编辑器、视图和仿真共用精确的会话锁。返回原版本时，摘要 MUST 与文档锁一致。解析失败时，报告诊断并保留文档供浏览，编辑与运行拒绝使用未完成解析的依赖。
- 版本选择本身保持文档的未修改状态。首次保存文档修改时，将会话锁随文档快照持久化。
- `save()` 调用可选的 `saveDocument`；缺失时拒绝为 `save/unavailable`，回调拒绝为 `save/failed`，失败保持未保存标记。
- 保存与编辑按文档事务顺序处理；保存成功仅标记传给回调的版本，后续修改继续显示未保存。
- 点击“从资产库选择”调用 `select`，宿主打开选择 UI；取消返回 `undefined`，保留原值与历史。
- `disk` 属性持久化使用 `deviceData/` 目录并通过 `deviceData` 的 `read` / `write` 读写（仿真结束且变化时写回原路径）；编辑器可通过 `assetProvider.select` 与 `read`（`kind: 'binary'`、省略 `formats`）读取资产作为数据源覆盖写入 `deviceData/`，不保存资产引用；镜像校验、格式化与盘内文件管理见 [RFC 0029](./0029-disk-properties.md)。
- 选择返回后框架按 ID 读取并校验内容，成功后以一次可撤销事务提交引用；读取失败保留原引用并显示错误。
- 已保存引用在重新打开或新运行准备时直接调用 `read`；当前运行和复位使用捕获快照。
- 目标属性改变、退出编辑或关闭工作台时取消在途选择；过期返回不得覆盖新值。
- 点击“上传文件…”或把文件拖入资源属性时，编辑器校验扩展名后把文件名、字节、目标位号与属性名交给 `upload`；`replace` 只在当前绑定没有被其他属性引用时给出，宿主据此原位替换，否则新建资产。只读或属性禁用时不开放上传。
- 上传返回后按 ID 读取并校验内容，成功后以一次可撤销事务提交引用；提交按属性当前值与请求发起时的绑定核对，期间被改动则丢弃结果。
- 字段在单行显示来源图标、名称与默认标记，同行图标打开来源菜单或详情浮层；菜单调用宿主选择器或包资源选择器，可空字段允许清除，有默认值的覆盖项允许恢复默认；浮层支持外部点击与 Esc 关闭。
- 只读状态保留详情浏览与打开项目能力，来源和装载设置保持只读。

## 校验

- 非法来源、空身份和空名称按文档校验拒绝，未知字段按文档规则忽略；已移除的来源需由宿主迁移为资产或包资源引用。
- 选择元信息及二进制内容均须校验；候选筛选不能代替运行准备的格式、额度、地址和文件集检查。
- 图片校验解码结果与像素额度；程序按装载方式校验，失败不提交部分引用或部分文件。

## 示例

合法来源的完整结构见 [资源与程序引用示例](./examples/0026-firmware-sources.json) 和 [融合文档示例](./examples/0024-fused-schematic.json)。

## 范围

- 依赖锁定与持久属性结构由 [RFC 0024](./0024-fused-schematic-format.md) 规定。
- 包资源与选择过滤由 [RFC 0020](./0020-unified-device-package.md) 规定。
- 项目选择、推荐模板 ID 透传及运行快照由 [RFC 0025](./0025-fused-runtime.md) 规定。
- 程序格式、文件集与装载额度由 [RFC 0026](./0026-firmware-properties.md) 规定。
- 文档同级 `deviceData/` 目录由 [RFC 0024](./0024-fused-schematic-format.md) 规定，`disk` 镜像的选择、读取与仿真结束回写由 [RFC 0029](./0029-disk-properties.md) 规定。
