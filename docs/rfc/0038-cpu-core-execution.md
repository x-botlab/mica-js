# 处理器核执行与地址空间接口

- Start Date: 2026-12-17
- Reference Issues: [#507](https://github.com/x-botlab/mica-js/issues/507)
- Implementation PR: —（尚未实现）

本文规定面向器件模型的指令集无关处理器核、地址空间、时钟域与机器级调试控制器合同。`MUST` / `MUST NOT` 为强制要求，`SHOULD` 为推荐，`MAY` 为可选。

## 声明

```ts
type CpuAccessWidth = 1 | 2 | 4 | 8;
type CpuEndianness = 'little' | 'big';
type CpuValKind = 'i32' | 'i64' | 'f32' | 'f64';
type CpuRegType = 'u8' | 'u16' | 'u32' | 'u64' | 'f32' | 'f64';
type CpuRegRole = 'pc' | 'sp' | 'lr' | 'status' | 'gpr' | 'fpu' | 'csr';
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
  readonly onWrite?: (address: number, value: number, width: 1 | 2 | 4) => void;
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
  readonly powerPins?: { readonly high: string; readonly low: string };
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
  readonly onFetchFault?: (core: CpuCoreHandle, pc: number) => number;
  readonly disassemble?: (
    pc: number,
    bytes: Uint8Array,
  ) => { readonly text: string; readonly byteLength: number };
}
interface CpuBoundState<T = number | boolean> {
  read(): T;
  write(value: T): void;
  onDidChange(listener: (value: T) => void): Disposable;
}
interface CpuExecutionStats {
  readonly cachedBlocks: number;
  readonly tier1Blocks: number;
  readonly tier2Regions: number;
  readonly wasmCacheHits: number;
}
interface CpuRegistration extends Disposable {
  readonly handle: CpuCoreHandle;
  stats(): CpuExecutionStats;
}
interface CpuHost {
  createClockDomain(options: CpuClockDomainOptions): CpuClockDomain;
  createAddressSpace(options: CpuAddressSpaceOptions): CpuAddressSpace;
  attachCpu(options: CpuCoreOptions): CpuRegistration;
  readPinLevel(pin: string): 0 | 1 | -1;
  writePinDrive(pin: string, level: 0 | 1 | -1, resistanceOhms?: number): void;
  bindState<T extends number | boolean = number>(name: string): CpuBoundState<T>;
  bindModelFunctions(
    build?: (device: DeviceIR) => readonly Extract<DeclarationIR, { kind: 'function' }>[],
  ): Readonly<Record<string, (...args: (number | boolean)[]) => unknown>>;
}
interface CpuWatchpoint {
  readonly space: string;
  readonly base: number;
  readonly size: number;
  readonly access: 'read' | 'write' | 'read-write';
}
interface CpuDisassembledInstruction {
  readonly pc: number;
  readonly byteLength: number;
  readonly text: string;
}
interface CpuDebugController {
  readonly halted: boolean;
  readonly pc: number;
  setBreakpoints(pcs: ReadonlySet<number>): void;
  setWatchpoints(watchpoints: readonly CpuWatchpoint[]): void;
  setTrapFilters(filters: ReadonlySet<string>): void;
  armStep(mode: 'continue' | 'instruction'): void;
  halt(): void;
  resume(): void;
  readRegisters(): Readonly<Record<string, number | bigint>>;
  writeRegister(name: string, value: number | bigint): void;
  readFlags(): Readonly<Record<string, 0 | 1>>;
  writeFlag(name: string, value: 0 | 1): void;
  readAddressSpace(space: string, address: number, length: number): Uint8Array;
  disassemble(pc: number, count: number): readonly CpuDisassembledInstruction[];
}
interface DeviceDebugAccess {
  getCpuController(coreId: string): CpuDebugController;
}
```

| 字段                | 类型     | 必填 | 约束                                                                                     |
| ------------------- | -------- | ---- | ---------------------------------------------------------------------------------------- |
| `cyclePs`           | `number` | 是   | 正安全整数，单时钟周期时长（ps）；`setCyclePs` 在当前指令完成边界生效。                  |
| `addressBits`       | `number` | 是   | `8 \| 16 \| 24 \| 32`；地址算术按无符号位宽回绕。                                        |
| `pageBits`          | `number` | 否   | 整数 `8..16`，默认 `min(12, addressBits)`。                                              |
| `unmapped`          | `enum`   | 否   | `'zero'`（默认，读 `0` 写忽略）或 `'fault'`（触发模型故障）。                            |
| `base` / `size`     | `number` | 是   | 非负起址与正长度，同空间区间互不重叠；`memory` 区间需满足 `offset + size <= len`。       |
| `writable` / `exec` | `bool`   | 否   | `writable` 默认 `true`，`executable` 默认 `false`；取指区 MUST 声明 `executable: true`。 |
| `id` / `isaId`      | `string` | 是   | 非空；`id` 在同实例内唯一，`isaId` 匹配 `[a-z0-9]+(?:-[a-z0-9]+)*`。                     |
| `registers`         | `array`  | 是   | 非空，`name` 唯一且恰好一项 `role: 'pc'`；`constZero` 读恒 `0`，`aliasOf` 共享基底字节。 |
| `flags`             | `array`  | 否   | 独立一位条件标志数组；`name` 唯一，`initial` 默认 `0`。                                  |
| `decodeInstruction` | `fn`     | 是   | 同步翻译 `pc` 处单条指令，返回正向字节长度 `size` 与基础周期 `cycles`。                  |

- `CpuIrBuilder` 提供定型常量、32/64 位整数与 `f32`/`f64` 算术位运转换（除法/取余对零除数与最小有符号数除 `-1` MUST 保持确定无异常返回）、溢出与进位助手、寄存器/标志读写、地址空间读写及原子原语（`load`/`store`/`loadLink`/`storeCond`/`atomicCmpswap`）、引脚读写、精确时刻 `nowPs` 与控制终结符（`fallthrough`/`branch`/`condBranch`/`jump`/`sleep`/`halt`/`trap`）。
- 板级已注册核接入 [RFC 0033](./0033-device-debug-api.md) 调试接口，支持 PC 断点、读写 Watchpoint、单指令步进与快照检视。

## 运行时

- `createClockDomain`、`createAddressSpace`、`mapMemory`、`mapMmio` 与 `attachCpu` 仅允许在器件同步工厂初始化期间调用；工厂返回后资源布局冻结。
- 核消耗 $c$ 个周期推进时间 $c \times \text{cyclePs}$ 皮秒，保持整数皮秒单调性；指令内 `nowPs()` MUST 反映精确已流逝时刻，`setCyclePs` 生效时按剩余周期重算活动 `CpuTimer`。
- `BoardOptions.execution` 为 `'precise'` 时每条指令边界完成反应、事件队列与中断检查；为 `'throughput'` 时核在无外部干扰下沿视界 $H = \min(T_{\text{runUntil}},\, T_{\text{nextEvent}},\, T_{\text{board}} + Q_{\text{cpu}})$ 批量执行，多核按片内时间片交替并在可观察事件时刻精确对齐。
- `sleep` 或 `halt` 态核不消耗预算，由 `requestAttention`、定时器到期或 `resume()` 唤醒；`Board.runUntil(target)` 到达 `target` 时不启动新指令，跨边界指令保留剩余持续时间至后续推进。
- 写入连接外部活跃网络（[RFC 0031](./0031-automatic-board-fusion.md)）且驱动变化时即时结算边界，未连接消费者仅更新本地缓存；断点/Watchpoint 触发 `Board.onDidTrap`，清除后恢复全速。
- `Board.resetInstance(instanceId)` 仅复位所属实例核与非保留资源；`attachCpu` 与 `attachJit` 可在同一板上共存。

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

```ts
const clock = ctx.createClockDomain({ cyclePs: 10_000 });
const space = ctx.createAddressSpace({ name: 'bus', addressBits: 32 });
space.mapMemory({ base: 0x0800_0000, size: 0x2_0000, memory: 'code', executable: true });
space.mapMemory({ base: 0x2000_0000, size: 0x8000, memory: 'sram' });
ctx.attachCpu({
  id: 'cpu0',
  isaId: 'example-risc32',
  clock,
  codeSpace: space,
  dataSpaces: { main: space },
  registers: [
    { name: 'r0', type: 'u32' },
    { name: 'pc', type: 'u32', initial: 0x0800_0000, role: 'pc' },
  ],
  decodeInstruction(pc, _code, _base, b) {
    b.writeReg('r0', b.addI32(b.readReg('r0'), b.constI32(1)));
    b.fallthrough((pc + 2) >>> 0);
    return { size: 2, cycles: 1 };
  },
});
```

## 范围

- 时间、电气、器件 API、网表融合与调试分别由 [RFC 0001](./0001-virtual-time.md)、[RFC 0002](./0002-electrical-model.md)、[RFC 0004](./0004-ir-pin-io.md)、[RFC 0021](./0021-device-model-api.md)、[RFC 0031](./0031-automatic-board-fusion.md) 与 [RFC 0033](./0033-device-debug-api.md) 规定。

## 关联

- [RFC 0025](./0025-fused-runtime.md)（运行态与实例复位）、[RFC 0033](./0033-device-debug-api.md)（处理器核调试协议）。
