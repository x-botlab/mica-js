# 工作台调试宿主接口

- Start Date: 2026-12-10
- Reference Issues: #469
- Implementation PR: —（尚未实现）

规定融合运行时与工作台面向外部宿主提供的强类型机器级调试接口，涵盖目标发现、随时附着、断点与异常配置、器件级核停驻、单步推进、芯片级复位与检视；器件侧清单声明、内核原语与器件调试目标接口见 [RFC 0033](./0033-device-debug-api.md)。本文中的 `MUST` / `MUST NOT` 为强制要求，`SHOULD` 为推荐，`MAY` 为可选。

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

停驻通知、恢复通知与复位结果使用统一的 `DebugStopEvent` 与 `DebugContinueEvent`：

| 字段               | 类型    | 必填 | 约束                                                                                |
| ------------------ | ------- | ---- | ----------------------------------------------------------------------------------- |
| `reason`           | enum    | 是   | `breakpoint`、`step`、`software-breakpoint`、`exception`、`pause`、`reset`、`fault` |
| `simTime`          | integer | 是   | 目标停驻发生时刻的整数皮秒时间戳，见 [RFC 0001](./0001-virtual-time.md)             |
| `instanceId`       | string  | 是   | 触发或执行本次停驻的目标实例 ID                                                     |
| `pc`               | integer | 条件 | 目标执行态可读时必填，给出停驻时的逻辑程序计数器                                    |
| `hitBreakpointIds` | array   | 条件 | `reason` 为 `breakpoint` 时必填，给出命中的 `MachineBreakpoint.id` 列表；其余省略   |
| `detail`           | string  | 否   | 异常、软件断点或故障的可读附加说明                                                  |

| 字段         | 类型    | 必填 | 约束                                                                |
| ------------ | ------- | ---- | ------------------------------------------------------------------- |
| `instanceId` | string  | 是   | 恢复运行的目标实例 ID                                               |
| `simTime`    | integer | 是   | 恢复发生时刻的整数皮秒时间戳，见 [RFC 0001](./0001-virtual-time.md) |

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
  /** 为 true 时复位后目标芯片保持 halted，不自动恢复执行；默认 false。 */
  readonly halt?: boolean;
}

interface DebugContinueEvent {
  readonly instanceId: string;
  readonly simTime: TimePs;
}

type DebugStepResult =
  | { readonly outcome: 'stopped'; readonly simTime: TimePs; readonly stop: DebugStopEvent }
  | { readonly outcome: 'waiting'; readonly simTime: TimePs };

interface IWorkbenchDebugService {
  getTargets(): readonly DebugTargetDescriptor[];
  readonly onDidChangeTargets: Event<readonly DebugTargetDescriptor[]>;
  readonly onDidStop: Event<DebugStopEvent>;
  readonly onDidContinue: Event<DebugContinueEvent>;
  setBreakpoints(
    instanceId: string,
    breakpoints: readonly MachineBreakpoint[],
  ): Promise<readonly VerifiedBreakpoint[]>;
  setExceptionBreakpoints(instanceId: string, filters: readonly string[]): Promise<void>;
  pause(instanceId: string): Promise<DebugStopEvent>;
  continue(instanceId: string): Promise<void>;
  stepInstruction(instanceId: string, options?: DebugStepOptions): Promise<DebugStepResult>;
  reset(instanceId: string, options?: DebugResetOptions): Promise<DebugStopEvent | undefined>;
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
- 同一运行会话内对目标执行 `reset(instanceId)` 时，框架 MUST 在恢复执行或停驻入口前自动重装该目标已保存的断点与异常过滤器。

### 器件停驻、单步与芯片复位

- **器件级停驻**：任一可调试目标触发断点、单步、软件断点或异常陷阱时，仅该目标芯片的执行核在精确皮秒时刻 `t` 进入 `halted` 状态并派发 `onDidStop`；运行时保持推进状态，虚拟时间、物理世界、音频与其余器件继续前进。因模型故障进入 `faulted` 状态时派发 `onDidStop`（`reason: 'fault'`），保留只读检视能力直至整场仿真复位或退出运行。
- **`pause` 与 `continue`**：`pause(instanceId)` 在最近同步边界挂起目标执行核（`halted: true`）并派发 `onDidStop`（`reason: 'pause'`）；目标已停驻时返回当前停驻事件。`continue(instanceId)` 解除目标核挂起、从当前板级时刻继续执行（不补偿停驻期间流逝的虚拟时间）并派发 `onDidContinue`；目标未停驻时直接完成。仿真级整体暂停由运行控制独立提供。
- **`stepInstruction`**：要求目标处于 `halted` 状态，以 `maxWaitPs`（默认 `10_000_000_000` ps）为最大虚拟推进窗放行目标执行一条客体指令；完成后再次进入 `halted` 并返回 `{ outcome: 'stopped', simTime, stop }` 与 `onDidStop`。遇等待类指令（如 `WFI`）且窗口耗尽时返回 `{ outcome: 'waiting', simTime }` 并重新回到 `halted`。
- **`reset`**：按芯片级复位（NRST / `SYSRESETREQ`）语义复用已捕获程序快照在当前 `simTime` 重建目标实例并自动重装其断点与异常过滤器，不重启整场仿真、不影响其余器件。`halt: true` 时复位后令目标保持 `halted: true`、派发并返回 `DebugStopEvent`（`reason: 'reset'`）；`halt: false`（默认）时恢复执行、派发 `onDidContinue` 并返回 `undefined`。

### 检视与并发边界

- `readRegisters` 与 `disassemble` 要求目标处于 `halted` 状态（或运行时 `faulted` 状态）；`getExecutionState` 与 `readMemory` 在目标运行与停驻期间均允许调用，可延迟到最近同步边界执行，返回该边界时刻的快照，并与模型方法共用同一安全边界串行队列。
- 目标停驻期间场景展示、物理世界、音频与其余器件照常工作，工作台调用模型方法保持在安全边界执行。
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
    IDE->>WB: reset("u1", { halt: false })
    WB->>SIM: 芯片复位、重装断点并恢复运行
    SIM-->>WB: "u1" 命中断点，核心于 t 停驻（世界继续推进）
    WB-->>IDE: onDidStop({ reason: "breakpoint", instanceId: "u1", simTime: t, ... })
    IDE->>WB: readRegisters("u1") / readMemory(...) / disassemble(...)
    IDE->>WB: stepInstruction("u1")
    WB-->>IDE: { outcome: "stopped", simTime: t2, stop }
    IDE->>WB: continue("u1")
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
- 本合同依据 `#469` 从整板停驻修订为器件级核停驻、按需芯片复位与运行时内存读取语义。
