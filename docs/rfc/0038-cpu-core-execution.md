# 处理器核执行与地址空间接口

- Start Date: 2026-12-17
- Reference Issues: [#507](https://github.com/x-botlab/mica-js/issues/507)
- Implementation PR: —（尚未实现）

本文规定面向器件模型的指令集无关处理器核、地址空间、时钟域与机器级调试控制器合同。`MUST` / `MUST NOT` 为强制要求，`SHOULD` 为推荐，`MAY` 为可选。

## 声明

### 宿主扩展与时钟域

```ts
interface CpuClockDomainOptions {
  readonly cyclePs: number;
}
interface CpuTimer extends Disposable {
  armAtPs(targetTimePs: number): void;
  armAfterCycles(cycles: number): void;
  cancel(): void;
}
interface CpuClockDomain extends Disposable {
  readonly cyclePs: number;
  setCyclePs(cyclePs: number): void;
  createTimer(onExpire: () => void): CpuTimer;
}
interface CpuHost {
  createClockDomain(options: CpuClockDomainOptions): CpuClockDomain;
  createAddressSpace(options: CpuAddressSpaceOptions): CpuAddressSpace;
  attachCpu(options: CpuCoreOptions): CpuRegistration;
}
```

| 字段           | 类型     | 必填 | 约束                                                           |
| -------------- | -------- | ---- | -------------------------------------------------------------- |
| `cyclePs`      | `number` | 是   | 正安全整数，表示单时钟周期长度，单位皮秒（ps）。               |
| `onExpire`     | `fn`     | 是   | 同步无参无返回回调函数；到期时在安全仿真边界执行。             |
| `targetTimePs` | `number` | 是   | 非负安全整数绝对仿真时刻，单位 ps；到期后取消同定时器旧预约。  |
| `cycles`       | `number` | 是   | 正安全整数时钟周期数，以所属时钟域当前周期与剩余进度换算时刻。 |

### 地址空间与内存映射

```ts
type CpuAccessWidth = 1 | 2 | 4 | 8;
type CpuEndianness = 'little' | 'big';
interface CpuAddressSpaceOptions {
  readonly name: string;
  readonly addressBits: 8 | 16 | 24 | 32;
  readonly pageBits?: number;
  readonly unmapped?: 'zero' | 'fault';
}
interface CpuMemoryMapRange {
  readonly base: number;
  readonly size: number;
  readonly memory: string;
  readonly offset?: number;
  readonly writable?: boolean;
  readonly executable?: boolean;
}
interface CpuMmioMapRange {
  readonly base: number;
  readonly size: number;
  readonly read: (addr: number, width: CpuAccessWidth) => number;
  readonly write: (addr: number, width: CpuAccessWidth, value: number) => void;
  readonly emitReadStatic?: (b: CpuIrBuilder, addr: number, width: CpuAccessWidth) => CpuValue;
  readonly emitWriteStatic?: (
    b: CpuIrBuilder,
    addr: number,
    width: CpuAccessWidth,
    value: CpuValue,
  ) => boolean;
}
interface CpuAddressSpace extends Disposable {
  mapMemory(range: CpuMemoryMapRange): void;
  mapMmio(range: CpuMmioMapRange): void;
}
```

| 字段          | 类型                  | 必填 | 约束                                                                                   |
| ------------- | --------------------- | ---- | -------------------------------------------------------------------------------------- |
| `name`        | `string`              | 是   | 非空字符串，同实例地址空间内唯一。                                                     |
| `addressBits` | `8 \| 16 \| 24 \| 32` | 是   | 地址位宽；地址算术按无符号位宽回绕。                                                   |
| `pageBits`    | `number`              | 否   | 整数 `8..16`，默认 `12`。                                                              |
| `unmapped`    | `'zero' \| 'fault'`   | 否   | 默认 `'zero'`（读返回 `0`，写忽略）；`'fault'` 在访问未映射地址时触发模型故障。        |
| `base`        | `number`              | 是   | 非负安全整数起址；`base + size <= 2 ** addressBits`，同空间内区间互不重叠。            |
| `size`        | `number`              | 是   | 正安全整数字节长度。                                                                   |
| `memory`      | `string`              | 是   | 引用本实例已声明 `memory` 资源名；`offset` 默认 `0`，`offset + size <= memoryLength`。 |
| `writable`    | `boolean`             | 否   | 默认 `true`；为 `false` 时忽略写入或按 `'fault'` 策略处理。                            |
| `executable`  | `boolean`             | 否   | 默认 `false`；取指区域 MUST 为 `true`，写入该区自动使已翻译执行体失效。                |

### 寄存器、指令构建与处理器核注册

```ts
type CpuValKind = 'i32' | 'i64' | 'f32' | 'f64';
type CpuRegType = 'u8' | 'u16' | 'u32' | 'u64' | 'f32' | 'f64';
type CpuRegRole = 'pc' | 'sp' | 'lr' | 'status' | 'gpr' | 'fpu' | 'csr';
interface CpuRegDecl {
  readonly name: string;
  readonly type: CpuRegType;
  readonly initial?: number | bigint;
  readonly role?: CpuRegRole;
  readonly constZero?: boolean;
  readonly aliasOf?: { readonly reg: string; readonly byteOffset: number };
}
interface CpuFlagDecl {
  readonly name: string;
  readonly initial?: 0 | 1;
}
interface CpuValue {
  readonly id: number;
  readonly kind: CpuValKind;
}
interface DecodedCpuInstruction {
  readonly size: number;
  readonly cycles: number;
  readonly mayRaiseAttention?: boolean;
}
interface CpuCoreHandle {
  readonly id: string;
  readonly pc: number;
  readonly runState: 'run' | 'sleep' | 'halt' | 'reset';
  requestAttention(mask: number): void;
  clearAttention(mask: number): void;
  readReg(name: string): number | bigint;
  writeReg(name: string, value: number | bigint): void;
  readFlag(name: string): 0 | 1;
  writeFlag(name: string, value: 0 | 1): void;
  sleep(): void;
  halt(): void;
  resume(): void;
  reset(pc?: number): void;
}
interface CpuCoreOptions {
  readonly id: string;
  readonly isaId: string;
  readonly clock: CpuClockDomain;
  readonly codeSpace: CpuAddressSpace;
  readonly dataSpaces?: Readonly<Record<string, CpuAddressSpace>>;
  readonly endianness?: CpuEndianness;
  readonly registers: readonly CpuRegDecl[];
  readonly flags?: readonly CpuFlagDecl[];
  readonly decodeInstruction: (
    pc: number,
    code: Uint8Array,
    codeBase: number,
    b: CpuIrBuilder,
  ) => DecodedCpuInstruction;
  readonly checkInterrupt?: (core: CpuCoreHandle) => {
    readonly taken: boolean;
    readonly cycles: number;
  };
  readonly onTrap?: (core: CpuCoreHandle, trapId: number, arg0: number, arg1: number) => number;
  readonly disassemble?: (
    pc: number,
    bytes: Uint8Array,
  ) => { readonly text: string; readonly byteLength: number };
}
interface CpuRegistration extends Disposable {
  readonly handle: CpuCoreHandle;
}
```

| 字段                | 类型     | 必填 | 约束                                                                                   |
| ------------------- | -------- | ---- | -------------------------------------------------------------------------------------- |
| `id`                | `string` | 是   | 非空字符串，同实例处理器核内唯一。                                                     |
| `isaId`             | `string` | 是   | 非空架构与变体标识，用于缓存隔离与调试器展示，匹配 `[a-z0-9]+(?:-[a-z0-9]+)*`。        |
| `registers`         | `array`  | 是   | 非空声明数组；`name` 唯一，其中恰好一项声明 `role: 'pc'`。`constZero` 为真时读恒 `0`。 |
| `aliasOf`           | `object` | 否   | 指向同一核内非别名寄存器的合法字节偏移；读写与基底寄存器共享同一物理字节视图。         |
| `flags`             | `array`  | 否   | 独立一位条件标志数组；`name` 唯一，`initial` 默认 `0`。                                |
| `endianness`        | `enum`   | 否   | `'little'` 或 `'big'`，默认 `'little'`。                                               |
| `decodeInstruction` | `fn`     | 是   | 同步翻译 `pc` 处单条架构指令并返回正向字节长度 `size` 与基础周期 `cycles`。            |
| `checkInterrupt`    | `fn`     | 否   | 当存在未清除关注位且处于指令边界时同步调用；返回是否响应中断及额外周期数。             |
| `onTrap`            | `fn`     | 否   | 同步异常/系统指令回调；返回附加周期数，缺省将 `trap` 视为模型故障。                    |
| `disassemble`       | `fn`     | 否   | 无副作用反汇编格式化函数；仅供调试检视使用。                                           |

### 中间表示构建与调试扩展

- `CpuIrBuilder` 提供定型值构造（`constI32`/`constI64`/`constF32`/`constF64`）、算术与位运算（含溢出/进位与前导零计数）、整型与单双精度浮点运算及类型转换、寄存器与标志读写、地址空间访存与独占原子原语（`load`/`store`/`loadLink`/`storeCond`/`atomicCmpswap`）、引脚采样与驱动意图（`readPinLevel`/`writePinDrive`）、事件时间戳读取（`nowPs`）以及控制终结操作（`fallthrough`/`branch`/`condBranch`/`jump`/`sleep`/`halt`/`trap`）。
- 除法与取余原语在除数为 `0` 或有符号最小整数除以 `-1` 时 MUST 保持确定无异常返回。
- 板上已注册核同步接入 [RFC 0033](./0033-device-debug-api.md) 机器级调试接口，`DeviceDebugAccess` 提供 `getCpuController(coreId)` 返回 `CpuDebugController`，支持 PC 断点、地址空间读写观察点（Watchpoint）、单指令步进（`step`）、暂停/恢复、寄存器与地址空间快照及反汇编。

## 运行时

### 注册阶段与虚拟时间契约

- `createClockDomain`、`createAddressSpace`、`mapMemory`、`mapMmio` 与 `attachCpu` 仅允许在器件同步工厂初始化期间调用；工厂返回后资源布局冻结。
- 处理器核每执行消耗 $c$ 个周期推进时间 $c \times \text{cyclePs}$ 皮秒，保持整数皮秒单调性；任何指令执行期间读取 `nowPs()` MUST 反映所属块内已流逝周期的精确时刻。
- `setCyclePs(newCyclePs)` 生效于当前指令完成边界，并按剩余周期数重算同域所有活动 `CpuTimer` 的到期时刻。

### 执行模式与多核调度

- `BoardOptions.execution` 为 `'precise'` 时，每个可运行核在每条架构指令边界依次完成同步反应、事件队列与中断检查。
- `BoardOptions.execution` 为 `'throughput'` 时，允许核在无外部可观察干扰的情况下沿时间视界 $H = \min(T_{\text{runUntil}},\, T_{\text{nextEvent}},\, T_{\text{board}} + Q_{\text{cpu}})$ 批量执行；当同板存在多个活跃核时，各活跃核按不超过 `cpuQuantum` 的片内时间片交替推进，并在任何连接外部网络的引脚变化、通道发送或定时器改派发生时刻将对端核对齐到该精确时刻并结算边界。
- 处于 `sleep` 或 `halt` 状态的核不消耗可执行时间预算，由 `requestAttention`、已预约 `CpuTimer` 到期或显式 `resume()` 唤醒进入 `run` 状态。
- `Board.runUntil(target)` 到达 `target` 时不再启动新指令；跨边界指令保留剩余持续时间至下一次更大目标推进，不重放已执行指令。

### 外设同步、电气短路与调试陷阱

- 写入连接到外部活跃网络（[RFC 0031](./0031-automatic-board-fusion.md)）的引脚且驱动意图发生变化时，在当前指令完成时刻结算电气网络与同步反应；未连接有效消费者的引脚仅维护驱动缓存，不触发电气求解。
- 命中断点、内存 Watchpoint 或完成单指令步进时，核置为暂停态并在 `Board.onDidTrap` 发出精确时刻与真实架构 `pc` 的陷阱事件；清除所有断点与 Watchpoint 后，恢复全速执行路径。
- `Board.resetInstance(instanceId)` 将所属实例的各核控制状态、寄存器、标志、时钟域与非保留内存恢复为初始宣言状态，并保持与同板其余实例隔离。
- `attachCpu` 与既有 `attachJit` 共享同一板级虚拟时钟、事件队列与电气网络，同一板上允许同时存在使用两类接口的器件。

## 校验

| 诊断码                   | 触发条件                                                                          |
| ------------------------ | --------------------------------------------------------------------------------- |
| `INVALID_CALL_STATE`     | 在工厂初始化阶段之外调用 `createClockDomain`、`createAddressSpace` 或 `attachCpu` |
| `INVALID_CONFIGURATION`  | 非法的 `cyclePs`、`addressBits`、`pageBits` 或多核/多空间配置参数                 |
| `INVALID_BINDING`        | 引用未知 `memory`、地址空间区间重叠、缺少或重复 `role: 'pc'`、非法 `aliasOf` 偏移 |
| `JIT_FAILED`             | `decodeInstruction` 抛错、返回非正 `size`/`cycles` 或构造出类型非法的 IR 操作     |
| `MODEL_EXECUTION_FAILED` | 访问 `unmapped: 'fault'` 地址或触发未处理 `trap`                                  |
| `OBJECT_DISPOSED`        | 在板或注册释放后调用 `CpuClockDomain`、`CpuTimer` 或 `CpuCoreHandle`              |

## 示例

以下最小模型示例声明 32 位地址空间与 100 MHz 时钟域并注册单核处理器：

```ts
const clock = ctx.createClockDomain({ cyclePs: 10_000 });
const space = ctx.createAddressSpace({
  name: 'bus',
  addressBits: 32,
  pageBits: 12,
  unmapped: 'zero',
});
space.mapMemory({
  base: 0x0800_0000,
  size: 0x2_0000,
  memory: 'code',
  writable: false,
  executable: true,
});
space.mapMemory({
  base: 0x2000_0000,
  size: 0x8000,
  memory: 'sram',
  writable: true,
  executable: false,
});
space.mapMmio({
  base: 0x4800_0000,
  size: 0x400,
  read: (addr, width) => readPeripheral(addr, width),
  write: (addr, width, value) => writePeripheral(addr, width, value),
});

const cpu = ctx.attachCpu({
  id: 'cpu0',
  isaId: 'example-risc32',
  clock,
  codeSpace: space,
  dataSpaces: { main: space },
  endianness: 'little',
  registers: [
    { name: 'r0', type: 'u32', initial: 0, role: 'gpr' },
    { name: 'pc', type: 'u32', initial: 0x0800_0000, role: 'pc' },
  ],
  flags: [{ name: 'z', initial: 0 }],
  decodeInstruction(pc, code, codeBase, b) {
    const insn = readU16(code, pc - codeBase);
    const next = b.addI32(b.readReg('r0'), b.constI32(1));
    b.writeReg('r0', next);
    b.writeFlag('z', b.eqI32(next, b.constI32(0)));
    b.fallthrough((pc + 2) >>> 0);
    return { size: 2, cycles: 1 };
  },
});
```

## 范围

- 虚拟时间整数皮秒单位、范围与推进边界由 [RFC 0001](./0001-virtual-time.md) 规定。
- 线性电气网络求解与引脚意图语义由 [RFC 0002](./0002-electrical-model.md) 与 [RFC 0004](./0004-ir-pin-io.md) 规定。
- 统一器件入口与方法事件顺序由 [RFC 0021](./0021-device-model-api.md) 规定。
- 网表分级（`dead` / `single-node-switched` / `residual`）由 [RFC 0031](./0031-automatic-board-fusion.md) 规定。
- 器件调试目标清单与外部调试协议由 [RFC 0033](./0033-device-debug-api.md) 规定。

## 关联

- [RFC 0025](./0025-fused-runtime.md)：规定模型实例运行态、暂停态与单实例复位边界。
- [RFC 0033](./0033-device-debug-api.md)：复用本合同处理器核控制器向宿主暴露断点、单步与检视能力。
