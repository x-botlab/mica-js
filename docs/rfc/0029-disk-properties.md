# 磁盘镜像属性与装载

- Start Date: 2026-12-02
- Reference Issues: —（尚未实现）
- Implementation PR: —（尚未实现）

`disk` 是统一器件的二进制磁盘镜像属性（适用于 ROM、EEPROM、Flash、SD 卡等）。每个非 `null` 的值通过 `DeviceDataReference` 引用文档同级 `deviceData/` 目录中的镜像文件，支持原始二进制（`raw`）与 FAT32 文件系统（`fat32`）。框架在运行前读取原始字节并统一向器件模型交付会话持有的定长 `Uint8Array`，仿真运行结束且内容变化时写回原文件；本地上传/拖入与从宿主资产库选择均以覆盖写入 `deviceData/` 文件生效。MUST / MUST NOT 表示强制要求。

修订（2026-12-06）：将镜像存储目录从固定 `asset` 目录改为与 `.sch` 同级的 `device-data/` 目录（见 [RFC 0024](./0024-fused-schematic-format.md)），并把保存时机改为仿真运行结束时保存。

修订（2026-12-07）：目录与引用 `mode` 统一改为 `deviceData`；不保留 `device-data` 兼容值，既有 `.sch` 必须同步迁移。

修订（2026-12-11）：移除 `access` 字段并新增 `format: "raw" | "fat32"`（支持 SD 卡空白盘自动格式化与工作台盘内文件管理）；`disk` 实例持久引用保持为 `deviceData`，本地上传/拖入与从资产库选择统一校验并覆盖写入 `deviceData/` 文件。

## 声明

### 属性描述

字段位于器件清单 `properties.<属性名>`。通用字段的含义沿用属性定义和统一器件包合同，见 [RFC 0009](./0009-device-properties.md) 和 [RFC 0020](./0020-unified-device-package.md)。

| 字段          | 类型    | 必填 | 约束                                                                                                                             |
| ------------- | ------- | ---- | -------------------------------------------------------------------------------------------------------------------------------- |
| `type`        | string  | 是   | 固定为 `disk`                                                                                                                    |
| `title`       | string  | 否   | 显示名称，省略时使用属性键                                                                                                       |
| `description` | string  | 否   | 属性说明                                                                                                                         |
| `group`       | string  | 否   | 属性面板分组                                                                                                                     |
| `order`       | integer | 否   | 非负安全整数，属性面板排序                                                                                                       |
| `format`      | enum    | 否   | `raw` 或 `fat32`，默认 `raw`                                                                                                     |
| `nullable`    | boolean | 否   | 默认 `false`。`true` 允许显式 `null` 表示无镜像                                                                                  |
| `default`     | `null`  | 否   | 仅在 `nullable: true` 时可声明，表示默认无镜像                                                                                   |
| `maxBytes`    | integer | 条件 | 正安全整数，限制单个镜像字节数，仍受宿主资源额度约束；`format: "fat32"` 时必填，MUST 为 `512` 字节扇区对齐且至少 `37748736` 字节 |

### 来源与实例覆盖

`.sch` 的 `properties` 保存实例覆盖值。非 `null` 的值通过 `DeviceDataReference` 引用与 `.sch` 同级 `deviceData/` 目录中的单个镜像文件，见 [RFC 0024](./0024-fused-schematic-format.md)。镜像字节属于当前运行会话。

| 引用字段 | 类型   | 必填 | 约束                                                                     |
| -------- | ------ | ---- | ------------------------------------------------------------------------ |
| `mode`   | string | 是   | 固定 `deviceData`                                                        |
| `path`   | string | 是   | 相对于 `deviceData/` 的非空 POSIX 文件路径，遵循 RFC 0024 的目录路径约束 |

- 实例覆盖值整体替换清单默认值。显式 `null` 表示无镜像，要求 `nullable: true`。实例覆盖值缺省时使用清单 `default`；两处均缺省时拒绝运行准备。
- 引用 MUST 只包含上表字段。`mode` 固定为 `deviceData`，镜像目录名为 `deviceData/`。`disk` 属性及引用均不接受地址空间、装载范围或基址。
- 框架 MUST 按 `path` 从 `.sch` 同级 `deviceData/` 目录读取原始字节；文件名可带任意扩展名或省略扩展名。
- 同一 `deviceData` 路径在同一运行会话中最多绑定到一个 `disk` 属性。

### 镜像读写接口

宿主为工作台和无头运行提供针对文档同级 `deviceData/` 目录的镜像读取与写入能力；编辑器从宿主资产库选择镜像覆盖 `deviceData/` 文件时，通过 `IAssetProvider.select` 与 `IAssetProvider.read` 读取源字节，见 [RFC 0028](./0028-workbench-host-resources.md)：

```ts
type DiskReader = (path: string, signal?: AbortSignal) => Promise<Uint8Array>;
type DiskWriter = (path: string, bytes: Uint8Array) => Promise<void>;
```

- 读取方 MUST 按 `path` 返回 `deviceData/` 内对应文件的原始字节副本；路径缺失或不可读时拒绝 Promise。
- 保存方 MUST 以完整的 `bytes` 原子替换或创建 `deviceData/` 中对应 `path` 的文件内容，等待文件提交成功后完成 Promise；写入失败时拒绝 Promise 并保留目标文件的原有内容。

## 运行时

### 准备与交付

1. 框架 MUST 在执行任何模型工厂之前，解析当前文档的全部 `disk` 属性并校验读取结果。显式 `null` 直接成为属性值。
2. 框架 MUST 按文件原样捕获字节；`format: "fat32"` 镜像另须满足 `512` 字节扇区对齐与有效 FAT32 卷结构（裸 FAT32 卷或含标准 MBR 单 FAT32 分区）。
3. 无论 `format` 为何值，框架向模型工厂统一交付会话持有的定长 `Uint8Array`，声明 `nullable: true` 时加入 `null`；模型直接读写该数组（`raw` 与 `fat32` 均按原始二进制扇区/字节访问），或在模型释放前把变更复制回该数组，并保留该数组及其缓冲区的可用性。

- 展示获得运行准备时的独立初始快照。运行、暂停、继续、单步和复位沿用同一运行内存镜像，复位后的模型取得该镜像的当前字节。重新进入运行时从 `deviceData/` 重新读取镜像。
- 加载或校验失败时，框架 MUST 保留文档中的来源引用并拒绝本次运行准备。

### 仿真运行结束与回写

- 仿真推进、暂停、继续、单步和复位期间，镜像读写全部在内存中完成。框架 MUST NOT 在这些操作中读写 `deviceData/` 目录中的镜像文件。
- 仿真运行结束时（显式停止仿真并退出运行态，或运行尚未停止即销毁会话时），框架先停止推进并释放模型，再比较全部非 `null` 镜像的最终字节与本次运行准备捕获的初始快照。内容发生变化时，框架 MUST 使用独立的完整镜像写回 `deviceData/` 中的原 `path`，并等待文件提交成功后完成结束操作。
- `null` 镜像、内容未变的镜像、已完成停止后才关闭的会话、预热会话及未采用的候选会话在结束时直接释放其内存。
- 写入失败时，框架 MUST 报告 `disk/write-failed` 属性诊断并使结束操作失败。每个镜像独立保存，已成功保存的其他镜像保持提交结果。

### 生成、选择与镜像管理

- 编辑态向原理图放置器件且宿主提供 `deviceData` 读写能力时，编辑器 MUST 为清单中每个声明正整数 `maxBytes` 的 `disk` 属性自动创建 `maxBytes` 字节初始镜像，并在同一次可撤销事务中把 `{ mode: 'deviceData', path }` 绑定到新建实例：
  - `format: "raw"` 创建全 `0xFF` 镜像，默认路径 `<位号>/<属性名>.bin`；
  - `format: "fat32"` 创建格式化后的空白 FAT32 镜像（`512` 字节扇区、有效引导扇区 / FSInfo / 双 FAT 表 / 空根目录），默认路径 `<位号>/<属性名>.img`。
  - 当文档已有相同 `deviceData` 路径或 `deviceData/` 中已存在同名文件时，按 `<位号>/<属性名>-<序号>.<扩展名>`（`序号 >= 2`）顺序递增避让；未声明 `maxBytes` 时不自动创建文件，保持清单默认值。
- 属性面板针对 `disk` 属性提供来源菜单、文件拖入与路径详情查看能力：
  - **本地上传 / 文件拖入**：宿主提供 `deviceData` 写入能力时开放，读入本地文件字节并校验。
  - **从资产库选择…**：宿主同时提供 `assetProvider` 与 `deviceData` 写入能力时开放，调用 `assetProvider.select`（`kind: 'binary'`、省略 `formats`）并按 `assetId` 调用 `assetProvider.read` 读取源字节，完成相同校验（原资产库文件保持不变）。
  - **统一覆写规则**：校验字节非空、不超过 `maxBytes`（`fat32` 另校验 `512` 字节扇区对齐与有效 FAT32 卷结构）后，实例已绑定 `deviceData` 路径时直接原子覆写原 `path` 并刷新编辑态展示（保持 `path` 不变）；尚未绑定 `deviceData` 路径时按上述默认命名规则分配路径、写入文件内容，并以一次可撤销事务绑定 `{ mode: 'deviceData', path }`。
  - 可空属性允许清除（提交 `null`），已覆盖且声明了 `default` 的属性允许恢复默认。取消、结果过期、目标变更或校验/写入失败时保留原文件、原引用与撤销历史。
- **FAT32 盘内文件管理**（`format: "fat32"`）：编辑态下目标镜像为有效 FAT32 卷时，工作台提供盘内文件管理入口，支持浏览目录与文件列表（文件名、路径、字节大小）及导出盘内文件；宿主具备 `deviceData` 写入能力时，另支持向指定目录导入文件、新建目录、删除文件或目录以及重新格式化空白 FAT32 镜像，写操作完成后原子写回当前 `deviceData` `path` 并刷新展示。
- 运行和暂停期间属性值、来源选择、镜像覆写与盘内文件修改保持只读，保留详情查看；仿真结束后回到编辑态可浏览或导出运行期间写入盘内的文件。

## 校验

| 诊断码                       | 条件与行为                                                                                               |
| ---------------------------- | -------------------------------------------------------------------------------------------------------- |
| `package/invalid-manifest`   | 属性字段、格式、默认值或额度非法（含 `fat32` 缺少 `maxBytes`、非 512 对齐或小于 37748736），拒绝清单     |
| `schema/missing-field`       | 实例覆盖与默认值均缺失，拒绝准备                                                                         |
| `schema/invalid-value`       | 实例来源不适用（非 `deviceData`）、`deviceData` 路径非法或将 `null` 用于不可空属性，拒绝编辑或准备       |
| `package/resource-limit`     | 镜像字节数超出 `maxBytes` 或宿主额度，拒绝编辑或准备                                                     |
| `disk/source-resolve-failed` | `deviceData/` 目标镜像或从资产库选择覆写时的源资产缺失、不可读、缺少读取能力或未返回字节，拒绝编辑或准备 |
| `disk/empty-image`           | 镜像文件为零字节，拒绝编辑或准备                                                                         |
| `disk/invalid-filesystem`    | `format: "fat32"` 镜像未按 512 字节对齐、缺少有效 FAT32 卷结构或元数据损坏，拒绝编辑、盘内操作或准备     |
| `disk/no-space`              | 向 `fat32` 镜像导入文件或创建目录时卷空间不足，拒绝操作并保留原镜像                                      |
| `disk/write-unavailable`     | 宿主缺少 `deviceData` 写入能力或无头运行缺少保存回调，拒绝准备镜像、覆写或盘内写操作                     |
| `disk/duplicate-target`      | 多个 `disk` 属性指向同一 `deviceData` 路径，拒绝准备                                                     |
| `disk/write-failed`          | 最终镜像不可用或写入 `deviceData` 文件失败，结束操作失败                                                 |
| `model/invalid-interface`    | 模型 IR 声明同名属性，拒绝准备                                                                           |

运行准备诊断须定位到实例及其 `disk` 属性。镜像读取校验来源引用、读取结果、字节长度及声明格式；`raw` 镜像的内容语义由器件模型解释。

## 示例

清单的 `properties` 对象声明原始二进制镜像与 FAT32 SD 卡镜像属性，默认无镜像。

```json
{
  "eeprom": {
    "type": "disk",
    "title": "EEPROM 镜像",
    "description": "掉电持久化存储镜像",
    "group": "存储",
    "order": 0,
    "format": "raw",
    "nullable": true,
    "default": null,
    "maxBytes": 65536
  },
  "sdCard": {
    "type": "disk",
    "title": "SD 卡镜像",
    "description": "FAT32 格式 SD 卡镜像",
    "group": "存储",
    "order": 1,
    "format": "fat32",
    "nullable": true,
    "default": null,
    "maxBytes": 37748736
  }
}
```

实例绑定文档同级 `deviceData/` 目录中的 SD 卡镜像。

```json
{
  "sdCard": { "mode": "deviceData", "path": "U1/sdCard.img" }
}
```

清除实例的磁盘镜像。

```json
{
  "sdCard": null
}
```

器件模型统一通过 `Uint8Array` 读写镜像（以 SD 卡按 `512` 字节扇区读写为例）。

```js
const image = ctx.props.sdCard;
if (image !== null) {
  const sectorOffset = lba * 512;
  image.set(sectorBuffer, sectorOffset);
}
```

## 范围

- `deviceData/` 目录约定、`DeviceDataReference` 结构与文档属性事务由 [RFC 0024](./0024-fused-schematic-format.md) 规定。
- 宿主资产库选择与读取能力由 [RFC 0028](./0028-workbench-host-resources.md) 规定。
- 运行生命周期与会话状态由 [RFC 0025](./0025-fused-runtime.md) 规定。
- 磁盘控制器的协议与内容解释由器件模型负责。模型工厂、器件内存访问及初始化见 [RFC 0021](./0021-device-model-api.md)。
- 属性的类型投影由 [RFC 0027](./0027-device-type-generation.md) 规定。

## 关联

- [RFC 0026](./0026-firmware-properties.md)：程序与固件属性的资产库选择及读取交互约定。
