# 器件调试接口

- Start Date: 2026-12-10
- Reference Issues: #469
- Implementation PR: —（尚未实现）

规定可调试 MCU 类统一器件的清单调试声明、仿真内核调试原语、器件侧调试目标接口与复合板代理合同；本文为待实现的合同草案，工作台宿主侧调试会话接口见 [RFC 0034](./0034-workbench-debug-host.md)。本文中的 `MUST` / `MUST NOT` 为强制要求，`SHOULD` 为推荐，`MAY` 为可选。

## 声明

### 清单声明

器件在包清单 `model.debug` 中声明静态调试元信息；复合板通过相同字段结构暴露被代理 MCU 的调试能力。

| 字段                         | 类型    | 必填 | 约束                                                                                                           |
| ---------------------------- | ------- | ---- | -------------------------------------------------------------------------------------------------------------- |
| `kind`                       | enum    | 是   | 固定 `machine`                                                                                                 |
| `architecture`               | string  | 是   | 匹配 `[a-z0-9]+(?:-[a-z0-9]+)*`，标识指令集架构，首批规范值为 `arm-cortex-m4` 与 `mcs51`                       |
| `chip`                       | string  | 否   | 规范化芯片型号标识，匹配 `[a-z0-9]+(?:-[a-z0-9]+)*`，例如 `stm32g431rbt6`；复合板填写内部 MCU 芯片型号         |
| `programProperty`            | string  | 否   | 引用本清单 `properties` 中已声明的 `program` 属性键                                                            |
| `endianness`                 | enum    | 是   | `little` 或 `big`                                                                                              |
| `addressBits`                | integer | 是   | 取值为 `16`、`32` 或 `53`                                                                                      |
| `addressSpaces`              | array   | 是   | 非空 `DebugAddressSpace` 数组                                                                                  |
| `addressSpaces[].id`         | string  | 是   | 非空且数组内唯一，匹配 `[a-z0-9]+(?:-[a-z0-9]+)*`                                                              |
| `addressSpaces[].title`      | string  | 否   | 非空展示名称；省略时使用 `id`                                                                                  |
| `addressSpaces[].start`      | integer | 是   | 非负安全整数起始字节地址                                                                                       |
| `addressSpaces[].size`       | integer | 是   | 正安全整数字节长度，且 `start + size` 为安全整数                                                               |
| `addressSpaces[].default`    | boolean | 否   | 默认 `false`；整个数组至多一项为 `true`，全省略时首项为默认地址空间                                            |
| `exceptionFilters`           | array   | 否   | 缺省空数组，`DebugExceptionFilter` 数组                                                                        |
| `exceptionFilters[].id`      | string  | 是   | 非空且数组内唯一，匹配 `[a-z0-9]+(?:-[a-z0-9]+)*`                                                              |
| `exceptionFilters[].title`   | string  | 是   | 非空展示名称                                                                                                   |
| `exceptionFilters[].default` | boolean | 否   | 默认 `false`                                                                                                   |
| `capabilities`               | object  | 是   | `DebugCapabilities` 对象，含必填布尔键 `breakpoints`、`stepInstruction`、`exceptionBreakpoints`、`disassembly` |

- 声明 `model.debug` 的器件 MUST 在模型实例导出 `debug`；未声明 `model.debug` 的器件省略 `debug`。
- `capabilities.exceptionBreakpoints` 为 `false` 时 `exceptionFilters` 为空数组。

### 仿真内核调试原语

```ts
type BoardTrapReason = 'breakpoint' | 'step' | 'software-breakpoint' | 'exception';
interface BoardTrapEvent {
  readonly instanceId: string;
  readonly entry: string;
  readonly reason: BoardTrapReason;
  readonly pc: number;
  readonly time: number;
  readonly detail?: string;
}
interface JitDebugOptions {
  readonly isGuestPc?: (pc: number) => boolean;
}
interface JitDebugTranslateHint {
  readonly singleInstruction: boolean;
  readonly breakpoints: ReadonlySet<number>;
}
interface JitDebugController {
  readonly halted: boolean;
  setBreakpoints(pcs: ReadonlySet<number>): void;
  setTrapFilters(filters: ReadonlySet<string>): void;
  armStep(mode: 'continue' | 'instruction'): void;
  halt(): void;
  resume(): void;
}
interface DeviceDebugAccess {
  readState(name: string): unknown;
  readMemory(name: string, offset: number, length: number): Uint8Array;
  getJitController(entry: string): JitDebugController;
}
```

- `Board` 新增只读事件 `readonly onDidTrap: Event<BoardTrapEvent>` 与实例级复位方法 `resetInstance(instanceId: string): void`；`Board.runUntil(target)` 持续推进至 `target`，不因单实例陷阱提前中止。
- `JitDebugController` 在板存活期间可读 `halted` 并提供 `halt()` / `resume()` 控制目标 JIT 核的挂起与恢复；器件外设可根据 `halted` 决定自身门控行为。
- 动态翻译注册选项新增可选 `debug?: JitDebugOptions`；`isGuestPc` 省略时，以已声明代码区域覆盖的地址范围判定客体 PC。
- 动态翻译输入新增可选 `debug?: JitDebugTranslateHint`。
- `DeviceContext` 新增可选 `readonly debug?: DeviceDebugAccess`（运行板实例始终提供）；`getJitController(entry)` 返回对应已挂载入口的控制器。
- 指令 IR 新增 `debugTrap(filter: string, reason: 'software-breakpoint' | 'exception', detail?: string, pc?: number): void`；省略 `pc` 时取当前指令 PC。

### 器件调试目标

```ts
interface RegisterFieldDescriptor {
  readonly name: string;
  readonly bitOffset: number;
  readonly bitWidth: number;
  readonly description?: string;
}
interface RegisterDescriptor {
  readonly id: string;
  readonly name: string;
  readonly bits: number;
  readonly role?: 'pc' | 'sp' | 'lr' | 'flags' | 'general' | 'system';
  readonly dwarfNumber?: number;
  readonly fields?: readonly RegisterFieldDescriptor[];
}
interface RegisterGroupDescriptor {
  readonly id: string;
  readonly title: string;
  readonly registers: readonly RegisterDescriptor[];
}
interface MachineBreakpoint {
  readonly id: string;
  readonly address: number;
  readonly addressSpace?: string;
}
interface VerifiedBreakpoint {
  readonly id: string;
  readonly verified: boolean;
  readonly address: number;
  readonly addressSpace: string;
  readonly message?: string;
}
interface DebugExecutionState {
  readonly pc: number;
  readonly sp?: number;
  readonly halted: boolean;
  readonly inIsr?: boolean;
}
interface DisassembledInstruction {
  readonly address: number;
  readonly bytes: Uint8Array;
  readonly mnemonic: string;
  readonly operands: string;
}
interface ModelDebugTarget {
  describeRegisters(): readonly RegisterGroupDescriptor[];
  setBreakpoints(breakpoints: readonly MachineBreakpoint[]): readonly VerifiedBreakpoint[];
  setExceptionBreakpoints(filters: readonly string[]): void;
  armStep(mode: 'continue' | 'instruction'): void;
  halt(): void;
  resume(): void;
  getExecutionState(): DebugExecutionState;
  readRegisters(groupId?: string): Readonly<Record<string, number>>;
  readMemory(addressSpace: string, address: number, length: number): Uint8Array;
  disassemble(address: number, count: number): readonly DisassembledInstruction[];
}
```

- [RFC 0021](./0021-device-model-api.md) 的 `ModelInstance` 新增可选 `readonly debug?: ModelDebugTarget`。
- `RegisterDescriptor.dwarfNumber` 为非负整数，标识对应架构 DWARF ABI 寄存器编号。
- `pc`、`MachineBreakpoint.address` 与 `DisassembledInstruction.address` 一律表示指令起始字节地址（不含架构模式位，例如 ARM Thumb 的 `bit0`）；`MachineBreakpoint.addressSpace` 省略时使用默认地址空间，`setBreakpoints` 每次传入当前全部激活断点列表。
- 复合板子模型句柄同样暴露可选 `debug`，外层模型 `bind()` 据此代理内部 MCU 的调试操作。

## 运行时

### 器件级停驻、恢复与芯片复位

- 执行断点与 `debugTrap` 在当前指令产生可观察效果前触发，并仅对 `isGuestPc(pc)` 为 `true` 的客体 PC 生效。
- 任一陷阱在虚拟时刻 `t` 触发时，仅挂起触发该陷阱的目标 JIT（`halted = true`、暂停后续指令执行、保持最后引脚驱动意图）；`Board.runUntil(target)` 不因单实例停驻提前中止，虚拟时间与其余实例继续推进至 `target`。当 `runUntil` 结束并回到 `idle` 阶段后，按时间顺序派发 `Board.onDidTrap`（携带精确时刻 `time: t`）；复合板内部子实例陷阱的 `instanceId` 还原为外层实例 ID。
- 停驻后下一次 `resume()` 或 `stepInstruction` 按停驻原因放行一次：`breakpoint` 放行原指令并随后恢复同位置断点检测；`software-breakpoint` 越过该软件断点指令继续执行；`exception` 放行并转入架构异常处理入口。其中 `stepInstruction` 在对应客体指令完成时再次触发 `step` 陷阱并回到 `halted`。
- `resume()` 从当前板级时刻恢复目标 JIT 执行，不补偿停驻期间流逝的虚拟时间；器件外设与适配器可通过 `JitDebugController.halted` 决定核停驻期间的时钟门控行为（类比 `DBGMCU` 冻结控制）。
- `stepInstruction` 执行恰好一条客体指令；推进期间遇 `isGuestPc(pc)` 为 `false` 的内部服务 PC 时自动连续通过，直至下一条客体指令边界才触发 `step` 陷阱。
- `debugTrap` 仅在对应 `filter` 已启用时触发陷阱并保持执行入口可恢复；未启用时按器件原有硬件语义执行。
- `Board.resetInstance(instanceId)` 在当前板级时刻就地复位指定实例的状态、存储、引脚驱动意图、进程、响应体、随机数状态与适配器，保留其余实例状态与板级时间不变；处于 `halted` 状态时该实例复位为未停驻初态，调用方可按需要重新挂起。

### 翻译边界与优化降级

- 无活动断点、异常过滤与单步请求时，翻译输入省略 `debug`，执行优化与 [RFC 0031](./0031-automatic-board-fusion.md) 自动板级融合按原路径运行；启用调试后的优化降级路径须保证单个实例停驻不影响同一融合单元内其余实例推进。
- `debug.breakpoints` 非空时，多指令翻译块 MUST 在集合内任意非首条指令 PC 前截断；优化执行路径在断点 PC 处让位于陷阱出口。
- `debug.singleInstruction` 为 `true` 时，翻译块 MUST 最多包含一条客体指令，调度按逐指令边界执行。
- 变更断点集合、异常过滤或单步模式仅失效受影响的翻译缓存，保持代码存储版本不变。

### 无副作用只读检视

- `DeviceDebugAccess.readState` 与 `readMemory` 仅允许在板级 `idle` 阶段调用（含 `ready` 与 `faulted` 状态）；其余阶段抛出内核错误 `INVALID_CALL_STATE`。
- `ModelDebugTarget` 的所有检视与反汇编方法 MUST 同步返回独立只读快照，MUST NOT 修改模型状态、存储、引脚意图或触发清标志、队列出队与时钟推进等硬件副作用。
- `readMemory` 单次读取上限为 `1_048_576` 字节，已声明空间内的未映射空洞填充 `0x00`；`disassemble` 的 `count` 上限为 `1024`，无操作数时 `operands` 为空字符串，遇到不可译码字节时输出 `bytes.length >= 1` 的合法原始数据条目并继续对齐。

## 校验

| 诊断码                         | 条件与行为                                                                                        |
| ------------------------------ | ------------------------------------------------------------------------------------------------- |
| `package/invalid-manifest`     | `model.debug` 结构、架构标识、地址空间、默认标记、过滤器、能力或 `programProperty` 非法，拒绝装载 |
| `model/invalid-interface`      | 清单声明 `model.debug` 但实例缺少 `debug`，或未声明却导出 `debug`，或成员形状非法，拒绝准备       |
| `debug/invalid-breakpoint`     | 断点地址非非负安全整数、ID 重复或引用未知 `addressSpace`，拒绝更新并保持原断点集                  |
| `debug/invalid-filter`         | 异常过滤器 ID 未在 `exceptionFilters` 声明，或 `groupId` 未在寄存器分组中声明，拒绝调用           |
| `debug/invalid-address`        | 空间未知、地址或长度为负或非安全整数、范围越界或超过单次读取上限，拒绝调用                        |
| `debug/unavailable-state`      | 在非许可运行阶段或失效模型状态调用 `ModelDebugTarget` 方法，拒绝调用                              |
| `debug/unsupported-capability` | 调用目标 `capabilities` 声明为 `false` 的调试能力，拒绝调用                                       |
| `debug/execution-failed`       | 调试适配器执行发生未分类异常，报告错误并保持板状态一致                                            |

- `setBreakpoints` 对结构合法但未对齐指令边界或落在不可执行区域的地址返回 `{ id, verified: false, address, addressSpace, message }`，不激活对应 PC 陷阱。

## 示例

`model.debug` 清单配置示例覆盖全部已定义字段：平坦 32 位地址空间示例见 [arm-cortex-m4 清单示例](./examples/0033-debug-manifest-arm.json)，Harvard 多地址空间示例见 [mcs51 清单示例](./examples/0033-debug-manifest-mcs51.json)。

模型工厂通过 `ctx.debug` 绑定控制器并导出 `debug` 目标：

```js
export function create(ctx) {
  const controller = ctx.debug.getJitController('cpu');
  return {
    methods: {},
    sync() {},
    debug: {
      describeRegisters: () => [
        { id: 'core', title: 'Core', registers: [{ id: 'pc', name: 'PC', bits: 32, role: 'pc' }] },
      ],
      setBreakpoints: (bps) => {
        controller.setBreakpoints(new Set(bps.map((bp) => bp.address)));
        return bps.map((bp) => ({
          id: bp.id,
          verified: true,
          address: bp.address,
          addressSpace: bp.addressSpace ?? 'memory',
        }));
      },
      setExceptionBreakpoints: (filters) => controller.setTrapFilters(new Set(filters)),
      armStep: (mode) => controller.armStep(mode),
      halt: () => controller.halt(),
      resume: () => controller.resume(),
      getExecutionState: () => ({
        pc: Number(ctx.debug.readState('pc')),
        halted: controller.halted,
      }),
      readRegisters: () => ({ pc: Number(ctx.debug.readState('pc')) }),
      readMemory: (_space, addr, len) => ctx.debug.readMemory('code', addr - 0x08000000, len),
      disassemble: () => [],
    },
    dispose() {},
  };
}
```

## 范围

- 虚拟时间整数皮秒单位与边界由 [RFC 0001](./0001-virtual-time.md) 规定。
- 统一器件包清单与属性规则由 [RFC 0020](./0020-unified-device-package.md) 规定。
- 模型工厂、实例接口与方法事件顺序由 [RFC 0021](./0021-device-model-api.md) 规定。
- 程序属性、格式与地址空间装载由 [RFC 0026](./0026-firmware-properties.md) 规定。
- 融合板级优化与调试钩子降级等价性由 [RFC 0031](./0031-automatic-board-fusion.md) 规定。
- 工作台面向外部宿主的调试会话与控制接口由 [RFC 0034](./0034-workbench-debug-host.md) 规定。

## 关联

- [RFC 0025](./0025-fused-runtime.md)：规定模型实例在运行态、暂停态与故障态的生命周期。
- [RFC 0034](./0034-workbench-debug-host.md)：消费本合同 `ModelDebugTarget` 的宿主级调试服务。
- 本合同依据 `#469` 从整板停驻修订为器件级核停驻、按需芯片复位与独立恢复语义。
