# ROM 镜像属性与装载

- Start Date: 2026-12-02
- Reference Issues: —（尚未实现）
- Implementation PR: —（本地实现，待提交）

`disk` 是统一器件的 ROM 镜像属性。每个非 `null` 的值引用文档同级 `deviceData/` 目录中的镜像文件。框架在运行前读取原始字节，器件模型访问运行会话内的镜像。读写镜像在仿真运行结束时保存。MUST / MUST NOT 表示强制要求。

修订（2026-12-06）：将镜像存储目录从固定 `asset` 目录改为与 `.sch` 同级的 `device-data/` 目录（见 [RFC 0024](./0024-fused-schematic-format.md)），并把保存时机改为仿真运行结束时保存。

修订（2026-12-07）：目录与引用 `mode` 统一改为 `deviceData`；不保留 `device-data` 兼容值，既有 `.sch` 必须同步迁移。

修订（2026-12-07）：为声明了 `maxBytes` 的 `read-write` `disk` 属性在放置器件时自动于 `deviceData/` 创建全 `0xFF` 初始镜像并写入实例属性；属性面板只提供覆写镜像与路径查看操作。

## 声明

### 属性描述

字段位于器件清单 `properties.<属性名>`。通用字段的含义沿用属性定义和统一器件包合同，见 [RFC 0009](./0009-device-properties.md) 和 [RFC 0020](./0020-unified-device-package.md)。

| 字段          | 类型    | 必填 | 约束                                                                             |
| ------------- | ------- | ---- | -------------------------------------------------------------------------------- |
| `type`        | string  | 是   | 固定为 `disk`                                                                    |
| `title`       | string  | 否   | 显示名称，省略时使用属性键                                                       |
| `description` | string  | 否   | 属性说明                                                                         |
| `group`       | string  | 否   | 属性面板分组                                                                     |
| `order`       | integer | 否   | 非负安全整数，属性面板排序                                                       |
| `access`      | enum    | 否   | `read-only` 或 `read-write`，默认 `read-only`                                    |
| `nullable`    | boolean | 否   | 默认 `false`。`true` 允许显式 `null` 表示无镜像                                  |
| `default`     | `null`  | 否   | 仅在 `nullable: true` 时可声明，表示默认无镜像                                   |
| `maxBytes`    | integer | 否   | 正安全整数，限制单个镜像的字节数，仍受宿主资源额度约束。省略时使用适用的宿主额度 |

### 来源与实例覆盖

`.sch` 的 `properties` 保存实例覆盖值。非 `null` 的值通过 `DeviceDataReference` 引用与 `.sch` 同级 `deviceData/` 目录中的单个镜像文件，见 [RFC 0024](./0024-fused-schematic-format.md)。镜像字节属于当前运行会话。

| 引用字段 | 类型   | 必填 | 约束                                                                     |
| -------- | ------ | ---- | ------------------------------------------------------------------------ |
| `mode`   | string | 是   | 固定 `deviceData`                                                        |
| `path`   | string | 是   | 相对于 `deviceData/` 的非空 POSIX 文件路径，遵循 RFC 0024 的目录路径约束 |

- 实例覆盖值整体替换清单默认值。显式 `null` 表示无镜像，要求 `nullable: true`。实例覆盖值缺省时使用清单 `default`；两处均缺省时拒绝运行准备。
- 引用 MUST 只包含上表字段。`mode` 固定为 `deviceData`，镜像目录名为 `deviceData/`。`disk` 属性及引用均不接受地址空间、装载范围或基址。
- 框架 MUST 按 `path` 从 `.sch` 同级 `deviceData/` 目录读取原始字节；文件名可带任意扩展名或省略扩展名。
- 同一 `deviceData` 路径在同一运行会话中最多绑定到一个读写属性。

### 镜像读写接口

宿主为工作台和无头运行提供针对文档同级 `deviceData/` 目录的镜像读取与写入能力：

```ts
type DiskReader = (path: string, signal?: AbortSignal) => Promise<Uint8Array>;
type DiskWriter = (path: string, bytes: Uint8Array) => Promise<void>;
```

- 读取方 MUST 按 `path` 返回 `deviceData/` 内对应文件的原始字节副本；路径缺失或不可读时拒绝 Promise。
- 保存方 MUST 以完整的 `bytes` 原子替换或创建 `deviceData/` 中对应 `path` 的文件内容，等待文件提交成功后完成 Promise；写入失败时拒绝 Promise 并保留目标文件的原有内容。

## 运行时

### 准备与交付

1. 框架 MUST 在执行任何模型工厂之前，解析当前文档的全部 `disk` 属性并校验读取结果。显式 `null` 直接成为属性值。
2. 框架 MUST 按文件原样捕获字节。`read-only` 在模型工厂交付 `ReadonlyBytes`，`read-write` 交付会话持有的定长 `Uint8Array`。生成类型与交付类型一致，声明 `nullable: true` 时加入 `null`。只读值的 `slice()` 返回独立可写副本，见[只读字节合同](../spec/javascript/interfaces.rst)。
3. JavaScript 模型工厂从 `ctx.props.<属性名>` 取得镜像。读写模型直接更新会话数组，或在模型释放前把自己的存储变更复制回该数组。模型 MUST 保留该数组及其缓冲区的可用性。

- 展示获得运行准备时的独立初始快照。运行、暂停、继续、单步和复位沿用同一运行内存镜像，复位后的模型取得该镜像的当前字节。重新进入运行时从 `deviceData/` 重新读取镜像。
- 加载或校验失败时，框架 MUST 保留文档中的来源引用并拒绝本次运行准备。

### 仿真运行结束与回写

- 仿真推进、暂停、继续、单步和复位期间，镜像读写全部在内存中完成。框架 MUST NOT 在这些操作中读写 `deviceData/` 目录中的镜像文件。
- 仿真运行结束时（显式停止仿真并退出运行态，或运行尚未停止即销毁会话时），框架先停止推进并释放模型，再比较读写镜像的最终字节与本次运行准备捕获的初始快照。内容发生变化时，框架 MUST 使用独立的完整镜像写回 `deviceData/` 中的原 `path`，并等待文件提交成功后完成结束操作。
- 只读镜像、`null` 镜像、内容未变的读写镜像、已完成停止后才关闭的会话、预热会话及未采用的候选会话在结束时直接释放其内存。
- 写入失败时，框架 MUST 报告 `disk/write-failed` 属性诊断并使结束操作失败。每个镜像独立保存，已成功保存的其他镜像保持提交结果。

### 生成与覆写

- 编辑态向原理图放置器件且宿主提供 `deviceData` 读写能力时，编辑器 MUST 为清单中每个同时满足 `access: "read-write"` 与正整数 `maxBytes` 的 `disk` 属性自动创建 `maxBytes` 字节、以 `0xFF` 填充的初始镜像，并在同一次可撤销事务中把 `{ mode: 'deviceData', path }` 绑定到新建实例。
- 自动创建的默认路径为 `<位号>/<属性名>.bin`；当文档已有相同 `deviceData` 路径或 `deviceData/` 中已存在同名文件时，按 `<位号>/<属性名>-<序号>.bin`（`序号 >= 2`）顺序递增避让。
- 只读（`read-only`）或未声明 `maxBytes` 的 `disk` 属性在放置时不自动创建文件，保持清单默认值。
- 属性面板针对 `disk` 属性提供镜像覆写与路径详情能力：用户选择或拖入本地文件后，编辑器 MUST 先校验字节非空且不超过 `maxBytes`，再直接覆写当前绑定的 `deviceData` 文件并刷新编辑态展示，保持实例中的 `path` 不变；校验或写入失败时保留原文件与原引用。
- 对尚未绑定 `deviceData` 路径的实例执行覆写时，编辑器按上述默认命名规则分配路径、写入文件内容，并以一次可撤销事务将 `{ mode: 'deviceData', path }` 绑定到实例。
- 运行和暂停期间属性值与镜像覆写保持只读。

## 校验

| 诊断码                       | 条件与行为                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------- |
| `package/invalid-manifest`   | 属性字段、默认值或额度非法，拒绝使用清单                                        |
| `schema/missing-field`       | 实例覆盖与默认值均缺失，拒绝准备                                                |
| `schema/invalid-value`       | 实例来源不适用、`deviceData` 路径非法或将 `null` 用于不可空属性，拒绝编辑或准备 |
| `package/resource-limit`     | 镜像字节数超出 `maxBytes` 或宿主额度，拒绝编辑或准备                            |
| `disk/source-resolve-failed` | `deviceData/` 中目标镜像缺失、不可读或未返回镜像字节，拒绝编辑或准备            |
| `disk/empty-image`           | 镜像文件为零字节，拒绝编辑或准备                                                |
| `disk/write-unavailable`     | 宿主缺少 `deviceData` 写入能力或无头运行缺少保存回调，拒绝准备读写镜像          |
| `disk/duplicate-target`      | 多个读写镜像指向同一 `deviceData` 路径，拒绝准备                                |
| `disk/write-failed`          | 最终镜像不可用或写入 `deviceData` 文件失败，结束操作失败                        |
| `model/invalid-interface`    | 模型 IR 声明同名属性，拒绝准备                                                  |

运行准备诊断须定位到实例及其 `disk` 属性。镜像读取校验来源引用、读取结果及字节长度。ROM 内容的有效性由器件模型校验。

## 示例

清单的 `properties` 对象声明可清除的只读 ROM 属性，默认无镜像。

```json
{
  "rom": {
    "type": "disk",
    "title": "ROM 镜像",
    "description": "器件启动时装载的只读镜像",
    "group": "存储",
    "order": 0,
    "access": "read-only",
    "nullable": true,
    "default": null,
    "maxBytes": 65536
  }
}
```

可写 ROM 的属性声明如下。

```json
{
  "rom": {
    "type": "disk",
    "title": "可写 ROM 镜像",
    "description": "仿真运行结束时保存的 ROM 镜像",
    "group": "存储",
    "order": 0,
    "access": "read-write",
    "nullable": true,
    "default": null,
    "maxBytes": 65536
  }
}
```

只读和读写属性使用相同的 `deviceData` 引用结构。

```json
{
  "rom": { "mode": "deviceData", "path": "U1/demo.rom" }
}
```

清除实例的 ROM 镜像。

```json
{
  "rom": null
}
```

器件模型在工厂中把快照装入自身声明的 `rom` 内存。

```js
const image = ctx.props.rom;
if (image !== null) ctx.loadBytes('rom', image.slice());
```

读写模型可直接将器件写操作应用到镜像数组。

```js
const image = ctx.props.rom;
if (image !== null) image[0] = 0xff;
```

## 范围

- `deviceData/` 目录约定、`DeviceDataReference` 结构与文档属性事务由 [RFC 0024](./0024-fused-schematic-format.md) 规定。
- 运行生命周期与会话状态由 [RFC 0025](./0025-fused-runtime.md) 规定。
- ROM 的内容解释与地址映射由器件模型负责。模型工厂、器件内存访问及初始化见 [RFC 0021](./0021-device-model-api.md)。
- 属性的类型投影由 [RFC 0027](./0027-device-type-generation.md) 规定。

## 关联

- [RFC 0028](./0028-workbench-host-resources.md)：工作台通用资产库访问合同；`disk` 镜像存放于文档同级 `deviceData/` 目录，不经项目资产库寻址。
