# WebAssembly 基本块多核 JIT 执行

- Start Date: 2026-12-13
- Reference Issues: [#473](https://github.com/x-botlab/mica-js/issues/473)
- Implementation PR: —（尚未实现）

本文规定多核 JIT 器件在 `throughput` 模式下通过基本块 WebAssembly 执行路径推进仿真时间的合同，涵盖板级配置、器件基本块提供者接口、页级访存属性、多核时间片与共享内存因果同步语义、失效保护及校验规则。`MUST` / `MUST NOT` 为强制要求，`SHOULD` 为推荐，`MAY` 为可选。

## 声明

### 板级执行选项

```ts
export interface WasmBlockJitBoardOptions {
  readonly execution?: 'throughput' | 'precise';
  readonly cpuQuantum?: number;
  readonly wasmBlockJit?: boolean;
  readonly wasmBlockSelfLoop?: boolean;
}
```

| 字段                | 类型                        | 必填 | 约束                                                                                 |
| ------------------- | --------------------------- | ---- | ------------------------------------------------------------------------------------ |
| `execution`         | `'throughput' \| 'precise'` | 否   | 默认 `'throughput'`。仅在 `'throughput'` 模式下启用基本块 WebAssembly JIT。          |
| `cpuQuantum`        | `number`                    | 否   | 正安全整数，单位为皮秒，范围 `[1, 10_000_000]`，默认 `10_000_000`。                  |
| `wasmBlockJit`      | `boolean`                   | 否   | 省略时默认 `false`。设为 `true` 时，在 `'throughput'` 模式下启用基本块执行通道。     |
| `wasmBlockSelfLoop` | `boolean`                   | 否   | 省略时默认 `false`。仅在 `wasmBlockJit` 为 `true` 时生效，启用同入口基本块自环优化。 |

### 基本块提供者合同

```ts
export interface JitWasmBlockCoreSpec {
  readonly coreIndex: number;
  readonly runnableBit: number;
  readonly pcState: string;
  readonly taggedPcState: string;
  readonly readyAtPsState: string;
  readonly readyRemainderState: string;
  readonly cyclePsState: string;
  readonly irqDirtyState: string;
  readonly zeroStates?: readonly string[];
  readonly maskedZeroStates?: readonly { readonly state: string; readonly mask: number }[];
  readonly syncStates: readonly string[];
  readonly u32States: readonly string[];
  readonly writableCodeMemories?: readonly string[];
}

export interface JitWasmBlockTranslateInput {
  readonly coreIndex: number;
  readonly guestPc: number;
  readonly cyclePs: number;
  readonly maxSteps?: number;
  readonly readMemory: (name: string) => Uint8Array | undefined;
}

export interface JitWasmBlockProvider {
  readonly cores: readonly JitWasmBlockCoreSpec[];
  readonly runnableMaskState: string;
  readonly wakeMaskState: string;
  readonly rescheduleState: string;
  readonly resetRequestState: string;
  readonly resetHeldState: string;
  readonly padsChangedState: string;
  readonly eventAtPsState: string;
  readonly lastCoreState: string;
  readonly activeCoreState?: string;
  readonly sharedMemories?: readonly string[];
  readonly faultRedirectPc: number;
  readonly decodeActivePc: (jitPc: number) =>
    | {
        readonly coreIndex: number;
        readonly guestPc: number;
        readonly codeMemory: string;
        readonly codeOffset?: number;
      }
    | undefined;
  readonly encodeActivePc: (
    coreIndex: number,
    guestPc: number,
  ) => { readonly taggedPc: number; readonly jitPc: number };
  readonly translateBlock: (input: JitWasmBlockTranslateInput) => WasmBasicBlockInput | undefined;
}
```

| 字段                | 类型                     | 必填 | 约束                                                                       |
| ------------------- | ------------------------ | ---- | -------------------------------------------------------------------------- |
| `cores`             | `JitWasmBlockCoreSpec[]` | 是   | 非空列表；每项声明一颗可调度核的 `coreIndex`、`runnableBit` 与状态名映射。 |
| `runnableMaskState` | `string`                 | 是   | 器件整型状态名，位 `runnableBit` 置位表示对应核可运行。                    |
| `wakeMaskState`     | `string`                 | 是   | 器件整型状态名；仅当值为 `0` 时允许进入基本块快路径。                      |
| `rescheduleState`   | `string`                 | 是   | 器件布尔状态名；仅当值为 `false` 时允许进入快路径。                        |
| `resetRequestState` | `string`                 | 是   | 器件整型状态名；仅当值为 `0` 时允许进入快路径。                            |
| `resetHeldState`    | `string`                 | 是   | 器件布尔状态名；仅当值为 `false` 时允许进入快路径。                        |
| `padsChangedState`  | `string`                 | 是   | 器件布尔状态名；仅当值为 `false` 时允许进入快路径。                        |
| `eventAtPsState`    | `string`                 | 是   | 器件整型状态名，表示下一器件内部定时事件时间戳（整数皮秒）。               |
| `lastCoreState`     | `string`                 | 是   | 器件整型状态名，记录最近一次实际推进周期的核编号。                         |
| `activeCoreState`   | `string`                 | 否   | 器件整型状态名；提供时在回退宿主调度边界同步写回下一待调度核编号。         |
| `sharedMemories`    | `readonly string[]`      | 否   | 多核共访问的可写客体内存名列表，用于启用多核写前因果页保护。               |
| `faultRedirectPc`   | `number`                 | 是   | 当事件边界到达或无法映射到客体执行地址时写回的宿主调度 PC。                |
| `decodeActivePc`    | 函数                     | 是   | 将宿主 PC 解码为 `{ coreIndex, guestPc, codeMemory, codeOffset? }`。       |
| `encodeActivePc`    | 函数                     | 是   | 将 `(coreIndex, guestPc)` 编码为 `{ taggedPc, jitPc }`。                   |
| `translateBlock`    | 函数                     | 是   | 从指定 `guestPc` 生成最多 `maxSteps` 步的基本块输入；无法覆盖时返回空值。  |

### 页保护类别与退出原因

每段客体内存按 4 KiB 对齐分页维护访问权限属性：`UNMAPPED`、`RO_FLASH`（只读代码/常量）、`RW_RAM`（核私有可写数据）、`CODE_EXEC`（已翻译代码所在的只读保护页，写入触发自修改代码退出）、`MMIO`（外设访问退出）与 `SHARED_SYNC`（多核并发期间需因果对齐后执行的共享内存页）。

基本块执行以整数退出码向调度宿主报告结束原因：完成单块或时间片配额（`OK` / `QUANTUM_DONE`）、到达或无法在不越界的情况下完成截止时间（`DEADLINE`）、未命中已翻译块（`MISS`）、触发外设同步（`TRAP_MMIO`）、写入已翻译代码页（`TRAP_SMC`）、多核访问受保护共享页（`TRAP_SYNC`）、睡眠等待（`TRAP_WFI`）及越界或非法访问（`TRAP_FAULT`）。

## 运行时

### 准入、热点阈值与回退边界

- 当板级处于调试激活状态、挂载了指令钩子、或存在任一注册的运行时状态/内存观察者时，调度 MUST 安全回退至常规同步路径。
- 当入口 `guestPc` 尚未达到热执行触发阈值（默认连续激活 4 次）时，对于短计算窗口（剩余可用周期小于 `256` 个周期）SHOULD 交由常规 JIT 执行冷路径代码；若剩余可用周期不少于 `256` 个周期或达到激活阈值，则立即触发基本块翻译与自环编译。
- 多核准入时，`runnableMaskState` 的每个置位比特 MUST 对应 `cores` 中的唯一声明核，且每颗核的 `irqDirtyState` 为 `false`、`readyRemainderState` 为 `0`、`zeroStates` 全为 `0`、`maskedZeroStates` 经按位与掩码后全为 `0`、`cyclePsState` 为正整数。

### 多核轮转调度、时间推进与因果边界

- 在无事件或中断打断的窗口 `[board.time, deadlinePs]` 内，调度 MUST 优先选取当前时间最小的核执行；时间相同时按 `(lastCore + 1) mod coreCount` 顺次选取，并将推进过至少 1 周期的核更新为 `lastCore`。
- 当且仅当两颗及以上核同时处于可运行状态时，`sharedMemories` 中非 `CODE_EXEC` 的可写页 MUST 切换为 `SHARED_SYNC`；单核可运行时保持 `RW_RAM`。
- 任一核访问 `SHARED_SYNC` 页时，调度 MUST 暂停该核，推进其余时间早于该访问时刻的核直至齐平于该时刻，随后在保持其余核不越界的前提下通过单步块（含 Wasm 内联单步缓存）完成该步访存并恢复多核执行。
- 任一核因 `TRAP_MMIO`、`TRAP_FAULT` 或 `TRAP_SMC` 提前退出时，调度 MUST 推进所有落后的同伴核追平至不晚于该陷阱发生的时刻后，再将一致的寄存器、内存与调度时间提交回宿主。
- 基本块执行 MUST NOT 将任意核推进超过硬截止时间戳 `deadlinePs`；在 `deadlinePs` 末尾遇到多步自环块跨界时，调度 MAY 使用单步块推进剩余整周期，若剩余时间不足一个整周期则交回宿主执行。

### 自修改代码与时钟失效

- 从 `writableCodeMemories` 翻译基本块时，覆盖其地址范围的 4 KiB 内存页 MUST 标记为 `CODE_EXEC`。
- 任意核向 `CODE_EXEC` 页执行写入并触发 `TRAP_SMC` 时，运行时 MUST 清除受保护页标记、作废已编译的基本块及单步缓存、通知内存变更，并停留在执行写入指令的 PC 交回宿主继续执行。
- 当任意已准入核的 `cyclePsState` 或对应代码内存版本号发生变化时，运行时 MUST 先作废该核的所有基本块与单步缓存再执行新块。

## 校验

- 配置字段违背正整数或布尔约束时，建板期 MUST 抛出 `INVALID_CONFIGURATION`（错误分类遵循宿主要求）。
- 器件提供者的核心声明 `cores` 为空、`runnableMaskState` 存在未声明核心位或核心状态名缺失时，运行时 MUST 拒绝进入基本块快路径并保持原语义执行或按绑定规则报错。
- 任一基本块单步触发 `TRAP_FAULT` 时，运行时 MUST 立即终止该核推进并保持故障指令之前的可见状态提交回宿主处理异常。

## 示例

下列 JSON 描述全字段板级配置及双核提供者静态元数据示例：

```json
{
  "boardOptions": {
    "execution": "throughput",
    "cpuQuantum": 10000000,
    "wasmBlockJit": true,
    "wasmBlockSelfLoop": true
  },
  "provider": {
    "runnableMaskState": "runnableMask",
    "wakeMaskState": "wakeMask",
    "rescheduleState": "reschedule",
    "resetRequestState": "resetRequest",
    "resetHeldState": "resetHeld",
    "padsChangedState": "padsChanged",
    "eventAtPsState": "eventAtPs",
    "lastCoreState": "lastCore",
    "activeCoreState": "activeCore",
    "sharedMemories": ["sram"],
    "faultRedirectPc": 268435456,
    "cores": [
      {
        "coreIndex": 0,
        "runnableBit": 0,
        "pcState": "cm0_r15",
        "taggedPcState": "cm0_taggedPc",
        "readyAtPsState": "cm0_readyAtPs",
        "readyRemainderState": "cm0_readyRemainder",
        "cyclePsState": "cm0_cyclePs",
        "irqDirtyState": "cm0_irqDirty",
        "zeroStates": [],
        "syncStates": ["cm0_r0", "cm0_r15", "cm0_apsr"],
        "u32States": ["cm0_r0", "cm0_r15", "cm0_apsr"],
        "writableCodeMemories": ["sram"]
      },
      {
        "coreIndex": 1,
        "runnableBit": 1,
        "pcState": "cm7a_r15",
        "taggedPcState": "cm7a_taggedPc",
        "readyAtPsState": "cm7a_readyAtPs",
        "readyRemainderState": "cm7a_readyRemainder",
        "cyclePsState": "cm7a_cyclePs",
        "irqDirtyState": "cm7a_irqDirty",
        "zeroStates": ["cm7a_itState"],
        "syncStates": ["cm7a_r0", "cm7a_r15", "cm7a_apsr", "cm7a_itState"],
        "u32States": ["cm7a_r0", "cm7a_r15", "cm7a_apsr", "cm7a_itState"],
        "writableCodeMemories": ["sram", "cm7a_itcm"]
      }
    ]
  }
}
```

## 范围

- 虚拟时间单位与整皮秒调度基准由 [RFC 0001](./0001-virtual-time.md) 规定。
- 器件模型中间表示与访存原语由 [RFC 0003](./0003-device-ir.md) 规定。
- 器件库接入、异步调试及断点单步行为由 [RFC 0021](./0021-device-model-api.md) 与 [RFC 0033](./0033-device-debug-api.md) 规定。
- 自动板级网表融合与 `'throughput'` / `'precise'` 双模式语义基准由 [RFC 0031](./0031-automatic-board-fusion.md) 规定。

## 关联

- [RFC 0001](./0001-virtual-time.md)
- [RFC 0003](./0003-device-ir.md)
- [RFC 0021](./0021-device-model-api.md)
- [RFC 0031](./0031-automatic-board-fusion.md)
- [RFC 0033](./0033-device-debug-api.md)
