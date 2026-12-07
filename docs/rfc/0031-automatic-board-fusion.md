# 自动板级融合

- Start Date: 2026-12-07
- Reference Issues: —（尚未实现）
- Implementation PR: —（尚未实现）

本文规定将分立器件模型与静态网表在建板阶段自动融合为语义等价执行体的合同，涵盖封闭世界可观察边界、静态网表分级、跨器件同步传播、动态翻译器件接入、校验归属与安全降级规则。`MUST` / `MUST NOT` 为强制要求，`SHOULD` 为推荐，`MAY` 为可选。

## 声明

### 封闭世界与可观察边界

- 仿真采用「一切都是器件」契约：任何探针、示波器或逻辑分析仪均作为网表中的普通器件实例接入。
- 板级公开可观察面由 `Board` 接口（`time`、`status`、`topics`、`onDidError`、`onDidDiagnostic`）、各实例的输入输出 `channel`、`sync(batch)` 交付批次、宿主方法与事件以及器件声明的 `public` 内存构成。
- 网表在板实例生命周期内保持静态；全部实例的属性在执行融合前完成解析与校验。

### 板级配置扩展

```ts
interface BoardFusionOptions {
  readonly execution?: 'throughput' | 'precise';
  readonly boardFusion?: boolean;
}
```

| 字段          | 类型                        | 必填 | 约束                                                                                                         |
| ------------- | --------------------------- | ---- | ------------------------------------------------------------------------------------------------------------ |
| `execution`   | `'throughput' \| 'precise'` | 否   | 默认 `'throughput'`。取 `'throughput'` 时启用自动板级融合；取 `'precise'` 时保持未融合逐边界执行，作为基线。 |
| `boardFusion` | `boolean`                   | 否   | 仅在 `execution` 为 `'throughput'` 时生效，省略时默认 `true`。设为 `false` 时关闭自动板级融合。              |

### 静态网表分级

融合分析依据网表拓扑与连接器件的模型行为将每条网络划入以下四类之一：

| 类别                   | 静态准入条件                                                                                           | 语义定义                                               |
| ---------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------ |
| `dead`                 | 网内所有引脚均未被任何器件读取 `sample`（含 `reaction`、`derived` 与主动采样）且不经电阻耦合到被读引脚 | 无可观察消费者，消除运行时电气求解与边界发布           |
| `constant`             | 网连接固定电压参考，且网内电位由参考源唯一确定                                                         | 读端电位与逻辑电平在融合期确定为常量                   |
| `single-node-switched` | 网对应单一未知电位节点，网内每根引脚的 `intent` 仅包含连向固定参考网的电阻支路或空支路 `[]`            | 覆盖单驱动推挽、双向三态总线与开漏上拉，脱离线性求解器 |
| `residual`             | 其余多节点耦合或含跨未知节点电阻支路的网络                                                             | 保留最小残余电气子网，由公共电气模型求解               |

### 拓扑融合等级

- 含 `0` 个动态翻译（JIT）器件的纯静态板与含 `1` 个 JIT 器件搭配任意数量静态器件的板，作为单执行体融合目标，所有参与器件共享同一融合执行上下文与同步传播。
- 同板注册多于 `1` 个 JIT 器件时，各器件共享静态网表分级与降级结果，保持各自独立的指令推进循环。

## 运行时

### 建板期融合与透明宿主契约

- 建板在全部实例属性解析、校验与网表拓扑分析完成后、首次时间推进之前同步完成静态融合。
- 每个原实例的 `DeviceFactory` 继续接收本实例的只读 `props`、`inputs`、`memory`、`topics` 与 `sync(batch)`；原实例的初始化顺序、公开内存视图、通道消息顺序与输出批次交付顺序 MUST 与未融合执行一致。
- 分立器件遵循标准 IR 与宿主契约即可参与自动板级融合。

### 四档网表语义规则

- `dead` 网在建板期 MUST 照常执行网表级参考冲突校验；运行期对静态合法常量电阻的 `writeIntent` 消除电气结算与边界发布，动态电阻表达式保留范围校验；两种情况下 `dead` 网均 MUST NOT 触发电气求解。
- `constant` 网的 `readSample` 直接解析为恒定参考电压及按读端引脚阈值解释的逻辑电平。
- `single-node-switched` 网在未连接活跃支路时表现为浮空；单活跃支路直接取对应参考电压；多活跃支路按并联电导公式 $V = \sum (V_i / R_i) / \sum (1 / R_i)$ 计算电位。每个读端引脚按自身 `(low, high)` 阈值解释 `level`，浮空与门限语义 MUST 与 [RFC 0002](./0002-electrical-model.md) 一致。
- `residual` 网交由最小残余电气子网按 [RFC 0002](./0002-electrical-model.md) 求解并发布采样。

### 原子段末结算与跨器件同步传播

- 仅用于数据读取、未被任何 `reaction` 或 `derived` 订阅的降级数据网在写入时原地更新网络状态，仅更新内部表示并省去边界调度。
- 被 `reaction` 或 `derived` 订阅的降级网在当前原子段末（`wait` 前或原子块边界）统一结算本段变更，合并同段内覆盖写入并对跨引脚 `derived` 仅求值一次。
- 无环同步依赖图（DAG）按静态拓扑顺序在同一虚拟时间边界内同步完成跨器件传播；触发同步传播的逻辑以共享融合执行体调用，极小体量同步逻辑 MAY 直接内联展开。
- 静态检测到组合反馈环（强连通分量）的网络集合 MUST 退出同步直调传播，退回标准边界不动点结算；环外无环网络继续保持融合。
- 同步传播写入被异步 `process` 订阅的状态或向通道发送消息时，MUST 按器件模型规定的精确整数皮秒时间戳与稳定队列顺序安排后续过程，并遵守 [RFC 0001](./0001-virtual-time.md) 与吞吐时间量子约束。

### 动态翻译器件接入与安全降级

- 单 JIT 板的动态翻译块在编译前按静态网表降级表重写引脚读写操作，直接与融合后的静态器件共享状态与内存空间，仅在触发异步过程、残余模拟网或时间量子边界时让出控制权。
- 当实例注册逐指令边界钩子（`beforeInstruction`）或使用尚未支持融合的宿主特性时，受影响路径或整板 MUST 自动降级到标准执行路径，保持等价输出与诊断序列。

## 校验

### 配置与电气校验规则

| 诊断或错误码                   | 触发条件                                                                         | 阶段         |
| ------------------------------ | -------------------------------------------------------------------------------- | ------------ |
| `INVALID_CONFIGURATION`        | `boardFusion` 存在但非布尔值，或 `execution` 取值超出合法枚举                    | 建板期       |
| `CONFLICTING_REFERENCE`        | 同一网络（含 `dead` 网）连接两个不同电压值的有效理想参考源                       | 建板期       |
| `INVALID_ELECTRICAL_PARAMETER` | 任意网络（含 `dead` 网动态电阻路径）传入非有限或超出 `[0.001, 1e9]` Ω 范围的电阻 | 建板与运行期 |

### 诊断归属与等价准则

- 融合执行期间产生的 `RuntimeDiagnostic` MUST 将内部融合实体还原为原始 `instanceId` 与原始 `resource` 名称，语义分类与定位与未融合执行一致。
- 对仅通过板级公开契约与网表内器件观测的合法板，`execution: 'throughput'` 开启融合（`boardFusion: true`）、关闭融合（`boardFusion: false`）以及 `execution: 'precise'`（在吞吐量子允许的观察窗口内）在通道输出、主题消息、公开内存快照与故障诊断序列上 MUST 一致。

## 示例

以下三个互相对照的配置示例覆盖 `BoardFusionOptions` 全部已定义字段：

```json
{
  "execution": "throughput",
  "boardFusion": true
}
```

```json
{
  "execution": "throughput",
  "boardFusion": false
}
```

```json
{
  "execution": "precise",
  "boardFusion": false
}
```

以下分立网表示例展示标准器件与电源参考的典型连接（MCU 悬空引脚自动划为 `dead`，电源网划为 `constant`，控制与双向数据线划为 `single-node-switched`）：

```json
{
  "instances": [
    { "id": "mcu", "type": "stm32g431rbt6", "props": { "clockFrequency": 80000000 } },
    { "id": "lcd", "type": "ili9325", "props": { "refreshRate": 60 }, "randomState": [1, 2, 3, 4] }
  ],
  "nets": [
    {
      "id": "vdd",
      "voltage": 3.3,
      "pins": [
        { "instance": "mcu", "pin": "VDD1" },
        { "instance": "lcd", "pin": "VDD" }
      ]
    },
    {
      "id": "vss",
      "voltage": 0,
      "pins": [
        { "instance": "mcu", "pin": "VSS1" },
        { "instance": "lcd", "pin": "VSS" }
      ]
    },
    {
      "id": "lcd_wr",
      "pins": [
        { "instance": "mcu", "pin": "PB5" },
        { "instance": "lcd", "pin": "WR" }
      ]
    },
    {
      "id": "lcd_d0",
      "pins": [
        { "instance": "mcu", "pin": "PC0" },
        { "instance": "lcd", "pin": "D0" }
      ]
    }
  ]
}
```

## 范围

- 虚拟时间整数皮秒单位、范围与时间点语义由 [RFC 0001](./0001-virtual-time.md) 规定。
- 线性电阻网络方程、浮空采样与电压源冲突语义由 [RFC 0002](./0002-electrical-model.md) 规定。
- 器件 IR 核心指令、标量类型与静态资源引用由 [RFC 0003](./0003-device-ir.md) 规定。
- 器件引脚 `writeIntent` / `readSample` 与采样组操作语义由 [RFC 0004](./0004-ir-pin-io.md) 规定。
- 器件内部可控连接与静态/动态拓扑边由 [RFC 0008](./0008-device-topology.md) 规定。
- 统一器件宿主方法、事件与批次交付顺序由 [RFC 0021](./0021-device-model-api.md) 规定。
- 原理图文档中的显式连接与锁定依赖由 [RFC 0024](./0024-fused-schematic-format.md) 规定。
- 融合器件无头与编辑器运行时生命周期由 [RFC 0025](./0025-fused-runtime.md) 规定。

## 关联

- [RFC 0001](./0001-virtual-time.md)：虚拟时间单位与推进上界契约。
- [RFC 0002](./0002-electrical-model.md)：公共线性电阻电气模型与浮空回退契约。
- [RFC 0003](./0003-device-ir.md)：器件执行 IR 的语义与链接契约。
- [RFC 0004](./0004-ir-pin-io.md)：IR 引脚 I/O、采样与组操作原子性契约。
- [RFC 0008](./0008-device-topology.md)：器件内部可控连接的拓扑模型。
- [RFC 0021](./0021-device-model-api.md)：统一器件模型入口与宿主交互接口。
- [RFC 0024](./0024-fused-schematic-format.md)：向运行期提供显式网表与器件锁定的原理图格式。
- [RFC 0025](./0025-fused-runtime.md)：复用同一语义边界的融合运行时装配与步进入口。
