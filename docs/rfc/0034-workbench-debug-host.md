# 工作台调试宿主接口

- Start Date: 2026-12-10
- Reference Issues: —（尚未实现）
- Implementation PR: —（尚未实现）

规定融合运行时与工作台面向外部宿主提供的强类型机器级调试接口，涵盖目标发现、随时附着、断点与异常配置、整板虚拟时间停驻、单步推进、复位控制与暂停态只读检视；器件侧清单声明、内核原语与器件调试目标接口见 [RFC 0033](./0033-device-debug-api.md)。本文中的 `MUST` / `MUST NOT` 为强制要求，`SHOULD` 为推荐，`MAY` 为可选。

## 声明

### 调试目标与停驻数据

每个声明 `model.debug` 的运行态器件实例暴露一项 `DebugTargetDescriptor`：

| 字段                 | 类型    | 必填 | 约束                                                                                                                                     |
| -------------------- | ------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `instanceId`         | string  | 是   | 原理图文档中的器件实例 ID                                                                                                                |
| `designator`         | string  | 否   | 实例位号；文档未设置位号时省略                                                                                                           |
| `deviceId`           | string  | 是   | 锁定清单的完整器件标识 `publisher:name`                                                                                                  |
| `kind`               | enum    | 是   | 固定 `machine`                                                                                                                           |
| `architecture`       | string  | 是   | 取自清单 `model.debug.architecture`                                                                                                      |
| `chip`               | string  | 否   | 取自清单 `model.debug.chip`                                                                                                              |
| `endianness`         | enum    | 是   | `little` 或 `big`                                                                                                                        |
| `addressBits`        | integer | 是   | `16`、`32` 或 `53`                                                                                                                       |
| `programProperty`    | string  | 否   | 取自清单 `model.debug.programProperty`                                                                                                   |
| `programRef`         | object  | 否   | 当前程序属性的非空引用（`ProgramReference`），属性为空或未声明 `programProperty` 时省略，见 [RFC 0024](./0024-fused-schematic-format.md) |
| `programFingerprint` | string  | 否   | 回显本次运行捕获的 `ProgramArtifact.fingerprint`，未提供或无程序时省略                                                                   |
| `addressSpaces`      | array   | 是   | 地址空间声明列表，结构见 [RFC 0033](./0033-device-debug-api.md)                                                                          |
| `exceptionFilters`   | array   | 是   | 异常过滤器列表，结构见 [RFC 0033](./0033-device-debug-api.md)                                                                            |
| `capabilities`       | object  | 是   | 调试能力开关映射，结构见 [RFC 0033](./0033-device-debug-api.md)                                                                          |
| `registerGroups`     | array   | 是   | 器件寄存器分组与位域描述列表，结构见 [RFC 0033](./0033-device-debug-api.md)                                                              |

停驻通知与复位结果使用统一的 `DebugStopEvent`：

| 字段               | 类型    | 必填 | 约束                                                                                |
| ------------------ | ------- | ---- | ----------------------------------------------------------------------------------- |
| `reason`           | enum    | 是   | `breakpoint`、`step`、`software-breakpoint`、`exception`、`pause`、`reset`、`fault` |
| `simTime`          | integer | 是   | 整板停驻时刻的整数皮秒时间戳，见 [RFC 0001](./0001-virtual-time.md)                 |
| `instanceId`       | string  | 条件 | 触发本次停驻的目标实例 ID；`pause`、`reset` 或非归属故障时省略                      |
| `pc`               | integer | 条件 | `instanceId` 存在时必填，归属目标停驻时的逻辑程序计数器                             |
| `hitBreakpointIds` | array   | 条件 | `reason` 为 `breakpoint` 时必填，给出命中的 `MachineBreakpoint.id` 列表；其余省略   |
| `detail`           | string  | 否   | 异常、软件断点或故障的可读附加说明                                                  |

### 宿主调试服务

```ts
import type { TimePs } from '@mica-js/core';
import type { Event } from '@mica-js/core/lifecycle';

type DebugStopReason =
  'breakpoint' | 'step' | 'software-breakpoint' | 'exception' | 'pause' | 'reset' | 'fault';

interface DebugStepOptions {
  /** 单次指令步进允许推进的最大虚拟时长（ps），正安全整数，默认 10_000_000_000（10 ms）。 */
  readonly maxWaitPs?: TimePs;
}

interface DebugResetOptions {
  /** 为 true 时复位后停驻在 0 ps，不自动恢复推进；默认 false。 */
  readonly halt?: boolean;
}

type DebugStepResult =
  | { readonly outcome: 'stopped'; readonly simTime: TimePs; readonly stop: DebugStopEvent }
  | { readonly outcome: 'waiting'; readonly simTime: TimePs };

interface IWorkbenchDebugService {
  getTargets(): readonly DebugTargetDescriptor[];
  readonly onDidChangeTargets: Event<readonly DebugTargetDescriptor[]>;
  readonly onDidStop: Event<DebugStopEvent>;
  readonly onDidContinue: Event<{ readonly simTime: TimePs }>;
  setBreakpoints(
    instanceId: string,
    breakpoints: readonly MachineBreakpoint[],
  ): Promise<readonly VerifiedBreakpoint[]>;
  setExceptionBreakpoints(instanceId: string, filters: readonly string[]): Promise<void>;
  pause(): Promise<DebugStopEvent>;
  continue(): Promise<void>;
  stepInstruction(instanceId: string, options?: DebugStepOptions): Promise<DebugStepResult>;
  reset(options?: DebugResetOptions): Promise<DebugStopEvent | undefined>;
  getExecutionState(instanceId: string): Promise<DebugExecutionState>;
  readRegisters(instanceId: string, groupId?: string): Promise<Readonly<Record<string, number>>>;
  readMemory(
    instanceId: string,
    addressSpace: string,
    address: number,
    length: number,
  ): Promise<Uint8Array>;
  disassemble(
    instanceId: string,
    address: number,
    count: number,
  ): Promise<readonly DisassembledInstruction[]>;
}
```

- 工作台与无头运行时各自暴露一致的 `readonly debug: IWorkbenchDebugService`。
- `readMemory` 返回的 `Uint8Array` 与 `disassemble` 返回条目的 `bytes` 以独立所有权快照跨隔离边界交付，调用方修改副本不影响仿真存储。
- 所有事件均使用核心 `Event<T>` 订阅并返回 `Disposable`。

## 运行时

### 随时附着与目标生命周期

- 进入运行态完成模型装载与初始求解后，框架发布 `onDidChangeTargets` 列出当前全部可调试目标；退出运行态清空目标表并发布空数组。
- 宿主 MAY 在运行态任意时刻（连续推进中或已暂停时）通过 `getTargets()` 与调试方法随时附着当前会话，并下发断点、暂停、继续或复位。
- `setBreakpoints` 与 `setExceptionBreakpoints` 按 `instanceId` 整体替换当前配置，并返回经器件验证的结果。
- 同一运行会话内执行 `reset` 重建模型时，框架 MUST 在恢复推进或停驻入口前自动重装当前已保存的断点与异常过滤器。

### 整板停驻、单步与复位

- **整板停驻**：任一可调试目标触发断点、单步或异常陷阱时，运行时立即终止连续推进并在精确皮秒时刻 `t` 冻结整板，交付 `[from, t]` 的模型事件与展示同步，会话转为 `paused` 状态并派发 `onDidStop`。因模型故障进入 `faulted` 状态时同样派发 `onDidStop`（`reason: 'fault'`），保留只读检视能力直至 `reset` 或退出运行。
- **`pause` 与 `continue`**：`pause()` 在最近安全边界暂停推进并派发 `onDidStop`（`reason: 'pause'`）；已处于 `paused` 状态时保持 `simTime` 不变并返回当前停驻事件。`continue()` 从当前 `simTime` 恢复连续推进并派发 `onDidContinue`；已处于 `running` 状态时保持推进并立即完成。
- **时间网格衔接**：陷阱停驻或单步完成后，`simTime` 保留精确停驻值 `t`；后续 `continue()` 从 `t` 直接恢复推进，不要求对齐固定步长网格。
- **`stepInstruction`**：仅在 `paused` 状态允许，以 `maxWaitPs`（默认 `10_000_000_000` ps）为单次最大虚拟推进窗。目标完成一条客体指令或任一目标先触发陷阱时返回 `{ outcome: 'stopped', simTime, stop }` 并派发 `onDidStop`；到达窗口上限目标仍处于休眠或停机状态时返回 `{ outcome: 'waiting', simTime }` 并保持 `paused`。
- **`reset`**：按 [RFC 0025](./0025-fused-runtime.md) 复用已捕获程序快照重建模型并自动重装断点与异常过滤器。`halt: true` 时停驻在 `0` ps、派发并返回 `DebugStopEvent`（`reason: 'reset'`）；`halt: false`（默认）时立即启动连续推进、派发 `onDidContinue` 并返回 `undefined`。

### 暂停态检视与并发边界

- `getExecutionState`、`readRegisters`、`readMemory` 与 `disassemble` 仅在 `paused` 与 `faulted` 状态允许调用，并与模型方法、模式切换共用同一安全边界串行队列。
- 暂停期间场景展示与 HTML 视图调用模型方法照常在安全边界执行并保持 `simTime` 不变，对模型产生的新输入在后续时间推进时生效。
- 退出运行、替换会话或销毁工作台时，在途控制与检视调用以 `debug/disconnected` 拒绝，已销毁会话不再派发后续事件。

## 校验

| 诊断码                         | 条件与行为                                                                    |
| ------------------------------ | ----------------------------------------------------------------------------- |
| `debug/unknown-target`         | 指定 `instanceId` 不存在或对应器件未声明 `model.debug`，拒绝调用              |
| `debug/unavailable-state`      | 在编辑态调用调试方法，或在 `running`/`faulted` 状态执行非法状态操作，拒绝调用 |
| `debug/unsupported-capability` | 调用目标 `capabilities` 中声明为 `false` 的调试能力，拒绝调用                 |
| `debug/invalid-breakpoint`     | 断点结构、地址类型、重复 ID 或地址空间非法，拒绝更新并保留原断点集            |
| `debug/invalid-filter`         | 异常过滤器 ID 或寄存器组 ID 未在目标描述符声明，拒绝调用                      |
| `debug/invalid-address`        | 内存或反汇编地址空间未知、地址/长度非法、越界或超过单次上限，拒绝调用         |
| `debug/invalid-options`        | `maxWaitPs` 非正安全整数、超出时间上限或 `reset` 选项非法，拒绝调用           |
| `debug/disconnected`           | 运行会话已退出、复位切换或工作台已销毁，拒绝在途或后续调用                    |
| `debug/execution-failed`       | 底层目标抛错或未分类故障，报告诊断并保留一致会话状态                          |

## 示例

以下为完整全字段 `DebugTargetDescriptor` 与 `DebugStopEvent` 示例（`RegisterGroupDescriptor` 结构按 [RFC 0033](./0033-device-debug-api.md) 展开）：

```json
{
  "instanceId": "u1",
  "designator": "U1",
  "deviceId": "zerobit-lab:stm32g431rbt6",
  "kind": "machine",
  "architecture": "arm-cortex-m4",
  "chip": "stm32g431rbt6",
  "endianness": "little",
  "addressBits": 32,
  "programProperty": "firmware",
  "programRef": { "mode": "project", "projectId": "proj-1", "name": "blink.elf" },
  "programFingerprint": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "addressSpaces": [
    {
      "id": "memory",
      "title": "统一 32 位地址空间",
      "start": 0,
      "size": 4294967296,
      "default": true
    }
  ],
  "exceptionFilters": [
    { "id": "bkpt", "title": "软件断点 (BKPT)", "default": true },
    { "id": "hardfault", "title": "HardFault 异常", "default": true }
  ],
  "capabilities": {
    "breakpoints": true,
    "stepInstruction": true,
    "exceptionBreakpoints": true,
    "disassembly": true
  },
  "registerGroups": [
    {
      "id": "core",
      "title": "Core",
      "registers": [
        { "id": "r0", "name": "R0", "bits": 32, "role": "general", "dwarfNumber": 0 },
        { "id": "sp", "name": "SP", "bits": 32, "role": "sp", "dwarfNumber": 13 },
        { "id": "lr", "name": "LR", "bits": 32, "role": "lr", "dwarfNumber": 14 },
        { "id": "pc", "name": "PC", "bits": 32, "role": "pc", "dwarfNumber": 15 },
        {
          "id": "xpsr",
          "name": "xPSR",
          "bits": 32,
          "role": "flags",
          "fields": [
            { "name": "N", "bitOffset": 31, "bitWidth": 1, "description": "Negative flag" },
            { "name": "Z", "bitOffset": 30, "bitWidth": 1, "description": "Zero flag" }
          ]
        }
      ]
    }
  ]
}
```

```json
{
  "reason": "breakpoint",
  "simTime": 1250000000,
  "instanceId": "u1",
  "pc": 134218020,
  "hitBreakpointIds": ["bp-main"],
  "detail": "Hit breakpoint at 0x08000124"
}
```

```mermaid
sequenceDiagram
    participant IDE as 宿主 IDE 适配器
    participant WB as 工作台调试服务
    participant SIM as 运行会话与目标
    IDE->>WB: getTargets()（运行中随时附着）
    IDE->>WB: setBreakpoints("u1", [bp1])
    WB->>SIM: 验证并下发断点
    IDE->>WB: reset({ halt: false })
    WB->>SIM: 重建模型、重装断点并推进
    SIM-->>WB: 命中断点，在精确时间 t 停驻
    WB-->>IDE: onDidStop({ reason: "breakpoint", simTime: t, ... })
    IDE->>WB: readRegisters("u1") / readMemory(...) / disassemble(...)
    IDE->>WB: stepInstruction("u1")
    WB-->>IDE: { outcome: "stopped", simTime: t2, stop }
    IDE->>WB: continue()
```

## 范围

- 虚拟时间整数皮秒单位、范围与运算由 [RFC 0001](./0001-virtual-time.md) 规定。
- 融合原理图中的 `instanceId`、`designator` 与 `ProgramReference` 结构由 [RFC 0024](./0024-fused-schematic-format.md) 规定。
- 运行态生命周期、方法与事件安全边界、暂停与复位快照语义由 [RFC 0025](./0025-fused-runtime.md) 规定。
- 程序属性装载与多来源快照捕获由 [RFC 0026](./0026-firmware-properties.md) 规定。
- 器件清单调试声明、仿真内核陷阱停驻原语与 `ModelDebugTarget` 接口由 [RFC 0033](./0033-device-debug-api.md) 规定。

## 关联

- [RFC 0021](./0021-device-model-api.md)：器件模型异步方法、事件订阅与故障边界约定。
- [RFC 0033](./0033-device-debug-api.md)：本服务在器件与仿真内核侧对应的实现接口契约。
