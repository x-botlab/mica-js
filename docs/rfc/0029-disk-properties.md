# ROM 镜像属性与装载

- Start Date: 2026-12-02
- Reference Issues: —（尚未实现）
- Implementation PR: —（本地实现，待提交）

`disk` 是统一器件的 ROM 镜像属性。每个非 `null` 的值引用一个镜像文件。框架在运行前读取原始字节，器件模型访问会话内的镜像。读写镜像在会话结束时保存。MUST / MUST NOT 表示强制要求。

修订（2026-12-02）将镜像来源统一为项目资产目录。工作台 Editor 通过资产文件句柄回写镜像，使变更保存到原项目文件。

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

`.sch` 的 `properties` 保存实例覆盖值。非 `null` 的值引用项目资产目录中的单个镜像文件。镜像字节属于运行会话。[RFC 0024](./0024-fused-schematic-format.md)

| 引用字段  | 类型   | 必填 | 约束         |
| --------- | ------ | ---- | ------------ |
| `mode`    | string | 是   | 固定 `asset` |
| `assetId` | string | 是   | 非空资产身份 |
| `name`    | string | 是   | 非空展示名称 |

- 实例覆盖值整体替换清单默认值。显式 `null` 表示无镜像，要求 `nullable: true`。实例覆盖值缺省时使用清单 `default`；两处均缺省时拒绝运行准备。
- 引用 MUST 只包含上表字段。`disk` 属性及引用均不接受地址空间、装载范围或基址。
- 框架 MUST 按 `assetId` 读取原始字节。展示名称可带任意扩展名或省略扩展名。[RFC 0028](./0028-workbench-host-resources.md)
- 每个资产在同一会话最多绑定到一个读写属性。

### 镜像保存接口

工作台的资产提供者通过 `getFileHandle(assetId)` 定位原项目文件，Editor 负责写入与提交。文件句柄合同见 [RFC 0028](./0028-workbench-host-resources.md)。无头运行的调用方通过 `writeDisk` 提供等效的保存能力。

```ts
type DiskWriter = (assetId: string, bytes: Uint8Array) => Promise<void>;
```

- 保存方 MUST 以完整的 `bytes` 原子替换该资产的内容，并保留 `assetId`。等待文件提交成功后完成 Promise。写入失败时拒绝 Promise 并保留该资产的原有内容。

## 运行时

### 准备与交付

1. 框架 MUST 在执行任何模型工厂之前，解析当前文档的全部 `disk` 属性并校验读取结果。显式 `null` 直接成为属性值。
2. 框架 MUST 按文件原样捕获字节。`read-only` 在模型工厂交付 `ReadonlyBytes`，`read-write` 交付会话持有的定长 `Uint8Array`。生成类型与交付类型一致，声明 `nullable: true` 时加入 `null`。只读值的 `slice()` 返回独立可写副本，见[只读字节合同](../spec/javascript/interfaces.rst)。
3. JavaScript 模型工厂从 `ctx.props.<属性名>` 取得镜像。读写模型直接更新会话数组，或在模型释放前把自己的存储变更复制回该数组。模型 MUST 保留该数组及其缓冲区的可用性。

- 展示获得运行准备时的独立初始快照。运行、暂停、继续和复位沿用会话镜像，复位后的模型取得该镜像的当前字节。新会话重新读取镜像。
- 加载或校验失败时，框架 MUST 保留文档中的来源引用并拒绝本次运行准备。

### 会话结束与回写

- 仿真推进、暂停、继续和复位期间，镜像读写在内存中完成。框架 MUST NOT 在这些操作中访问宿主镜像文件。
- 停止仿真或关闭会话时，框架先停止推进并释放模型，再比较读写镜像的最终字节与初始快照。内容发生变化时，框架 MUST 使用独立的完整镜像保存到原资产，并等待文件提交后完成结束操作。
- 只读镜像、`null` 镜像、内容未变的读写镜像、预热会话及未采用的候选会话在结束时直接释放其内存。
- 写入失败时，框架 MUST 报告属性诊断并使结束操作失败。每个镜像独立保存，已成功保存的其他镜像保持提交结果。

### 选择与替换

- 编辑器通过二进制资产入口请求宿主选择或上传至资产目录。`kind` 使用 `binary`，`formats` 省略。选择请求、上传能力与取消规则见 [RFC 0028](./0028-workbench-host-resources.md)。
- 选中镜像后，编辑器 MUST 读取并校验，再以一次可撤销事务提交引用。取消、结果过期或校验失败时保留原引用和历史。
- 可空属性的清除操作提交 `null`。恢复默认操作删除实例覆盖值。运行和暂停期间属性值只读。

## 校验

| 诊断码                       | 条件与行为                                                             |
| ---------------------------- | ---------------------------------------------------------------------- |
| `package/invalid-manifest`   | 属性字段、默认值或额度非法，拒绝使用清单                               |
| `schema/missing-field`       | 实例覆盖与默认值均缺失，拒绝准备                                       |
| `schema/invalid-value`       | 实例来源不适用、引用字段非法或将 `null` 用于不可空属性，拒绝编辑或准备 |
| `package/resource-limit`     | 镜像字节数超出 `maxBytes` 或宿主额度，拒绝编辑或准备                   |
| `disk/source-resolve-failed` | 宿主资产不可读或未返回镜像字节，拒绝编辑或准备                         |
| `disk/empty-image`           | 镜像文件为零字节，拒绝编辑或准备                                       |
| `disk/write-unavailable`     | 工作台缺少文件句柄接入或无头运行缺少保存回调，拒绝准备读写镜像         |
| `disk/duplicate-target`      | 多个读写镜像指向同一资产，拒绝准备                                     |
| `disk/write-failed`          | 最终镜像不可用或资产写入失败，结束操作失败                             |
| `model/invalid-interface`    | 模型 IR 声明同名属性，拒绝准备                                         |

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
    "description": "会话结束时保存的 ROM 镜像",
    "group": "存储",
    "order": 0,
    "access": "read-write",
    "nullable": true,
    "default": null,
    "maxBytes": 65536
  }
}
```

只读和读写属性使用相同的资产引用结构。

```json
{
  "rom": { "mode": "asset", "assetId": "d07f903e-86b6-4bca-ac41-21362c9e0f31", "name": "demo.rom" }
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

- 宿主资产访问由 [RFC 0028](./0028-workbench-host-resources.md) 规定。
- ROM 的内容解释与地址映射由器件模型负责。模型工厂、器件内存访问及初始化见 [RFC 0021](./0021-device-model-api.md)。
- 文档属性事务与运行生命周期分别由 [RFC 0024](./0024-fused-schematic-format.md) 和 [RFC 0025](./0025-fused-runtime.md) 规定。
- 属性的类型投影由 [RFC 0027](./0027-device-type-generation.md) 规定。
