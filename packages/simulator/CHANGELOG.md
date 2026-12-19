# @mica-js/simulator

## 2.25.2

### Patch Changes

- Updated dependencies [ccce850]
  - @mica-js/document@0.12.0

## 2.25.1

### Patch Changes

- 5869098: Fix multi-core attachCpu ping-pong clamp, blind cross-core MMIO burst aborts, stale inline `READ_PIN` external pin refresh, and ARM `SUBS+BNE` loop folding (#520, #521).
- Updated dependencies [5869098]
  - @mica-js/compiler@0.21.1

## 2.25.0

### Minor Changes

- Land P0/P1/P2 native CPU engine, cold-start, board-fusion, and 3D camera optimizations:

  - `@mica-js/device-model`: memoize `validateJitFunctions`, zero-clone `buildJitFunctions` freeze, and eliminate proxy/handle/`sameIR` cold-start cliffs.
  - `@mica-js/compiler`: Wasm `v128` Auto-SIMD loop vectorizer, `return_call_indirect` tail-call register passing, Tier-3 hot-leaf inlining, Shadow RAS, 4-slot PGO PIC, Flash PE `CCB_CODE_EPOCH_OFF`, generic `BurstProcessPlan`, per-instruction `sitePc` MMIO callbacks, `CCB_DEFERRED_PIN_DIRTY_OFF`, and deduplicated Wasm helper outlining for large inline MMIO fragments.
  - `@mica-js/simulator`: lazy `bindModelFunctions` with `O(V+E)` shared sync library, executable SRAM per-page SMC fast-path, 4-slot per-site polymorphic MMIO IC, O(1) deferred pin flush, `ReactionStateGuard` skip-guard admission in `WasmSwitchedBridge`, `reconcileExternalPinIntents()`, adaptive multi-core quantum with leading-peer `sliceHorizon` clamp, and mid-block `setCyclePs()` abort.
  - `@mica-js/physics-mujoco`: 4-wide SoA ray-packet BVH, 32×32 super-tile culling, and threshold-gated transparent WebGL2-PBO GPU camera rasterizer while preserving active-body visibility invalidation.

### Patch Changes

- Updated dependencies
  - @mica-js/device-model@0.12.0
  - @mica-js/compiler@0.21.0
  - @mica-js/ddl@0.5.1

## 2.24.0

### Minor Changes

- 73aa1f9: 新增与 ISA 无关的高性能原生 CPU 执行引擎与多核调度契约（RFC 0038：`attachCpu`、`createAddressSpace`、`createClockDomain`、`CpuDebugController`），包含 11-Pass CpuIR 优化框架、PGO Tier-2 与跨区 Wasm Table 链式调度；保持 `attachJit` 向后兼容并将 `BoardOptions.cpuQuantum` 标记为 `@deprecated`。

### Patch Changes

- Updated dependencies [73aa1f9]
  - @mica-js/compiler@0.20.0

## 2.23.0

### Minor Changes

- 0b90e1f: 退役 `wasm-bb`（WebAssembly 基本块多核 JIT）后端，收敛 Web 端轻量仿真管线（#504）：

  - `@mica-js/compiler`：移除 `src/direct-jit/wasm-bb/` 及相关公开导出（保留 IEEE-754 浮点访存原语与既有 `wasmShards` 分片后端）。
  - `@mica-js/simulator`：移除 `wasm-bb` 运行时、`BoardOptions.wasmBlockJit` / `BoardOptions.wasmBlockSelfLoop`、`JitOptions.wasmBlocks`、`JitWasmBlockProvider`、`JitWasmBlockCoreSpec`、`JitWasmBlockTranslateInput`、`WasmBasicBlockInput`、`WasmBasicBlockStep` 与 `BB_EXIT_TRAP_*` 常量。
  - `@mica-js/sdk`：移除 `@mica-js/sdk/device` 中对应的 `wasm-bb` 公开类型与 `BB_EXIT_TRAP_*` 常量导出。

### Patch Changes

- Updated dependencies [0b90e1f]
  - @mica-js/compiler@0.19.0

## 2.22.1

### Patch Changes

- Updated dependencies [281879f]
  - @mica-js/document@0.11.1

## 2.22.0

### Minor Changes

- 701a9d6: chore(release): minor bump via workflow

### Patch Changes

- Updated dependencies [701a9d6]
  - @mica-js/compiler@0.18.0
  - @mica-js/core@0.9.0
  - @mica-js/ddl@0.5.0
  - @mica-js/device-model@0.11.0
  - @mica-js/document@0.11.0
  - @mica-js/sandbox@0.6.0

## 2.21.0

### Minor Changes

- 784125b: 将机器级调试与 3D 工作台调试协议重构为器件内核级停驻语义（`pause(instanceId)` / `continue(instanceId)` / `reset(instanceId, { halt })`）：

  - 单个 MCU 命中硬件断点、暂停或单步时仅停驻对应器件内核，虚拟时间、其余器件、MuJoCo 物理与音频继续推进。
  - `@mica-js/physics-mujoco` 透传 `IScene3DDebugService` RPC，并在多分区电学协调器中按 `instanceId` 无死锁路由单步、断点、检查与芯片级复位。
  - `@mica-js/editor/scene-3d` 暴露 `workbench.debug`，并在对象树、三维视口包围盒与悬停浮层显示已暂停器件标记。

- b7382a1: 实现 WebAssembly 基本块多核 JIT 与 IEEE-754 浮点访存原语（#473、#480）：

  - `@mica-js/device-model`、`@mica-js/compiler`、`@mica-js/ddl`、`@mica-js/simulator`：新增 `loadF32le` / `storeF32le` / `loadF64le` / `storeF64le` 原语，并为设备模型、DDL 编译器、JS 解释器和 Wasm 编译路径补齐支持。
  - `@mica-js/sdk`、`@mica-js/simulator`、`@mica-js/compiler`：新增 `JitWasmBlockProvider` / `JitWasmBlockCoreSpec` / `wasmBlocks` / `wasmBlockJit` / `wasmBlockSelfLoop` 等基本块多核 JIT 接口，支持多核因果同步、SMC 保护与浮点访存。

### Patch Changes

- Updated dependencies [b7382a1]
  - @mica-js/compiler@0.17.0
  - @mica-js/ddl@0.4.0
  - @mica-js/device-model@0.10.0

## 2.20.1

### Patch Changes

- Updated dependencies [a18136e]
  - @mica-js/compiler@0.16.1

## 2.20.0

### Minor Changes

- c4f9b68: 支持 Direct 多时钟寄存器循环合批（`markDirectBatch`、`directBatchDiagnostics`、`batchExecution`）与跨分片短路径融合执行。

### Patch Changes

- Updated dependencies [c4f9b68]
  - @mica-js/compiler@0.16.0

## 2.19.4

### Patch Changes

- 2eea27a: 修复直接执行跟踪和延迟刷新缓冲区隔离问题，优化稳态电气求解与振荡器停泊，并校验停泊期间的仿真时间边界。
- 2eea27a: 修复 Direct JIT 中可恢复执行体的同步调用、双向总线重载和精准边内联问题，修正 Wasm Bridge 读取引脚与锁存值时的回退行为。
- Updated dependencies [2eea27a]
- Updated dependencies [2eea27a]
- Updated dependencies [2eea27a]
  - @mica-js/document@0.10.0
  - @mica-js/compiler@0.15.4

## 2.19.3

### Patch Changes

- Updated dependencies [9aa3161]
  - @mica-js/document@0.9.0

## 2.19.2

### Patch Changes

- dded17c: 修复外部 `instance.states.set` 未同步回 `directBank` 导致 Direct JIT 读取陈旧寄存器值（#424）、`bitAnd(..., 0xffffffff)` 误标 `uint32Results` 省略 `>>> 0`（#434）以及大块代码拼接展开导致 V8 栈溢出（#435）；同时优化 Wasm 分片跨片调度、零重编译 trace 位图、原生 helper SSA 复用与冷分支 outlining（#436）。
- Updated dependencies [dded17c]
  - @mica-js/compiler@0.15.3

## 2.19.1

### Patch Changes

- 8a1eb39: 修复电气求解快路径后 `runSolve` 命中陈旧块缓存导致节点电压冻结（#429），以及 `boardFusion` 下 `promoteDeadPin` 未沿耦合图传递激活关联 `dead` 网络（#430）。

## 2.19.0

### Minor Changes

- 支持原生组合板器件（`model.kind: 'composite'`）、`pinLevelGuard` 融合跳过、多引脚 `wasmBridge` 与 Direct JIT 热循环优化。

  - `@mica-js/document` & `@mica-js/sdk`：新增 `ModelKind = 'device' | 'composite'`、`DeviceCompositeBoard`、组合板清单校验与宿主展平计划（`buildFlattenedBoardPlan`），并透传 `wasmShards` 运行时选项。
  - `@mica-js/simulator` & `@mica-js/compiler`：支持 `pinLevelGuard` 门控同步 reaction 跳过（`fusedEdgeSkips`）、`N >= 2` 引脚 switched net 与无源上/下拉网络的 `wasmBridge` 准入，以及 Direct polling loop 诱导计数折叠与 `HotLoops`/shard 降级优化。
  - `@mica-js/editor`：运行时与协议层透传 `wasmShards` 选项并修复严格类型检查。
  - `@mica-js/ddl`：修复 `PinDecl` 选项分支的 TypeScript 判别联合类型收窄。

### Patch Changes

- Updated dependencies
  - @mica-js/document@0.8.0
  - @mica-js/compiler@0.15.2
  - @mica-js/ddl@0.3.6

## 2.18.1

### Patch Changes

- 优化 Wasm Tier-2 分片后端的热路径。

  - 编译器：缓存单遍入口分析，预划分运行时读取，合并常量内存加载，持久化已尝试的边；预计算稠密 SSA 使用表，优化 Wasm 引脚回退、PC 缓存与桥接 i32 代码生成。
  - 仿真器：非目标提交跳过无效的 `wasmBridge.syncIn`，并记录 `directNonTargetVersionBumps` 计数。`WasmSwitchedBridge.flushOut` 增加可选 `invalidateSync` 参数。

- Updated dependencies
  - @mica-js/compiler@0.15.1

## 2.18.0

### Minor Changes

- 优化 Direct JIT 的同步与融合热路径，并新增 opt-in Wasm 分片后端。

  - 编译器：记忆化结构摘要、零拷贝字节视图、避免冷分片重复编译，并加入 O(N) 常量、knownBits 与死存储优化；新增 Wasm 分片与融合电气桥接的编译入口（`compileWasmBoardBridge` 及其布局常量与类型）。
  - 仿真器：新增 `BoardOptions.wasmShards`（默认关闭，仅在 `execution: 'throughput'` 时生效）以启用 Wasm 分片后端；精简分片 prelude、展平同步短路逻辑、复用单写融合样本，并优化融合结算、状态提交与路由。

### Patch Changes

- Updated dependencies
  - @mica-js/compiler@0.15.0

## 2.17.2

### Patch Changes

- Updated dependencies [d56d435]
  - @mica-js/document@0.7.0

## 2.17.1

### Patch Changes

- Updated dependencies [f95b814]
- Updated dependencies [a325ed7]
  - @mica-js/document@0.6.0

## 2.17.0

### Minor Changes

- 3fc9776: Allow device models to declare hot write loops and service clocks for guarded Direct JIT replay. Derive resident state accesses and helper effects during IR lowering.

### Patch Changes

- Updated dependencies [3fc9776]
  - @mica-js/compiler@0.14.1

## 2.16.4

### Patch Changes

- adfb8d2: Direct JIT 会在分片内复用状态值，并按实际改写范围失效代码。编译器提供可撤销的 `DirectJitSession.installTrace` 接口，供运行时在指令边界重放经过验证的执行路径。

  单 MCU 吞吐模式可以合批重复轮询，CT117E-M4 的密集 LCD 写入还可以合批包含栈读写和多次 GPIO 服务调用的像素循环。运行时按实际读取分支订阅观察源，并在中断、可观察写入和调度边界交回普通执行路径。

- adfb8d2: Direct 执行发布状态后，按名称读取或覆盖时只同步对应的状态项。枚举状态仍返回当前发布的全部值。
- Updated dependencies [adfb8d2]
  - @mica-js/compiler@0.14.0

## 2.16.3

### Patch Changes

- Updated dependencies [e01a040]
  - @mica-js/document@0.5.0

## 2.16.2

### Patch Changes

- Updated dependencies [51c4538]
- Updated dependencies [51c4538]
  - @mica-js/document@0.4.0
  - @mica-js/core@0.8.0

## 2.16.1

### Patch Changes

- Updated dependencies [8c43c74]
  - @mica-js/sandbox@0.5.2

## 2.16.0

### Minor Changes

- 678ced6: 新增可选的紧凑 JIT 模板注册接口，并支持在调度窗口内执行模板，减少 CT117E-M4 仿真启动时的同步翻译开销。

## 2.15.0

### Minor Changes

- dbe3937: 降低 JIT 启动开销。通用 JIT 减少值分析和代码生成工作，Direct JIT 合并常量折叠与计数。器件可按需加载 JIT 辅助函数组，并通过 `finishDraft()` 在完成块 IR 融合后交由仿真器执行最终绑定校验。修复复用 Direct 函数体时访问已过期的借用翻译视图导致的启动失败。

### Patch Changes

- Updated dependencies [dbe3937]
  - @mica-js/compiler@0.13.1
  - @mica-js/device-model@0.9.0
  - @mica-js/ddl@0.3.5

## 2.14.0

### Minor Changes

- 31e2b19: 新增可选的 Direct JIT 启动预编译入口。器件在加载固件后可提供启动 PC，宿主在仿真推进前校验并编译符合条件的入口。编译工件可在同一宿主的会话间复用，Flash 写入继续使当前会话的代码缓存失效。

## 2.13.0

### Minor Changes

- 1153f68: 增量绑定 Direct JIT 函数表，复用已校验的块，并在器件模型入口公开 `validateJitFunctions`。外设 JIT 合批支持通过 `JitBatchMark.fill16` 填充连续的小端 16 位字，合批未获准时按原指令执行。SDK 同步暴露扩展后的器件接口。

### Patch Changes

- Updated dependencies [1153f68]
  - @mica-js/compiler@0.13.0
  - @mica-js/device-model@0.8.0
  - @mica-js/ddl@0.3.4

## 2.12.0

### Minor Changes

- 0573e1b: 支持可观察的 JIT 停驻与可中断的外设合批。JIT 按原指令时刻发布停驻前缀，依赖失效后从实际 PC 恢复并保留剩余耗时。合批支持 16 位填充和搬运、关联状态和带时间戳的逐项输出，并允许外设在 CPU 等待期间使用经调度验证的时间窗。SDK 器件入口导出停驻检查点类型。

### Patch Changes

- Updated dependencies [0573e1b]
  - @mica-js/compiler@0.12.0

## 2.11.1

### Patch Changes

- Updated dependencies [4cb01cb]
- Updated dependencies [cf712aa]
  - @mica-js/compiler@0.11.1

## 2.11.0

### Minor Changes

- 794f541: Add opt-in scheduler-bounded batch execution for device processes and JIT loops.

  - `@mica-js/compiler`: prove process and JIT loop batch plans from validated IR, including the process loop-to-resume-block mapping consumed by the simulator.
  - `@mica-js/simulator`: add `BoardOptions.batchExecution` (default `false`), `DeviceContext.registerProcessBatch` with `ProcessBatchRegistration`, and `JitTranslateInput.markBatchLoop` with `JitBatchMark`. Prepared simulation loads validate the scalar switch, forward it to the board and keep it across reset.
  - `@mica-js/sdk`: re-export the batch declaration types from the device entry and accept the forwarded `batchExecution` switch in `HeadlessRuntimeOptions`. Fused `ModelBinding` forwards `registerProcessBatch` to the simulator context, and a rejected option keeps preparation and the active session untouched.
  - `@mica-js/editor`: carry `batchExecution` through the canvas simulation configuration and the fused runtime load request so the typed RPC guest creates and rebuilds boards with the captured switch.

### Patch Changes

- Updated dependencies [794f541]
  - @mica-js/compiler@0.11.0

## 2.10.0

### Minor Changes

- 37fb24a: Add Direct JIT timing admission and cross-instance artifact reuse.

  - `@mica-js/simulator`: add opt-in `directTiming` with `service`/`blocked` declarations and translation markers `markDirectSpan`/`markDirectLoop`; expose Direct span/loop execution metrics and rejection statistics. Marked spans fuse a proven pure prefix before an ordinary terminal write, and marked loops fold complete rounds before a normal boundary round.
  - `@mica-js/compiler`: add `compileDirectJit.createArtifactCache()`, `createSession(binding, cache?, artifactCache?)`, `clearArtifactCache()`, and `artifactCacheStats()`. The bounded artifact cache shares instruction templates, constants, resistor slots, and shard source/factory LRU entries across sessions; stats report hits, compiles, entries, source units, and evictions.
  - `@mica-js/device-model`: reuse structurally equal JIT function tables and cheap-shape-gated validated bound blocks. Object identity remains the fast path; structural digests only filter candidates before full IR confirmation.
  - Add opt-in `shareDirectArtifacts` (default `false`), `translationIdentity` with dependency-range validation, and `directTier.promoteAfter` for per-PC generic-to-Direct promotion. Omitting `directTier` keeps the existing immediate-Direct behavior.
  - Compile generic instruction bodies lazily on first generic execution, so Direct-resident code does not pay for unused generic compilation.

### Patch Changes

- Updated dependencies [37fb24a]
  - @mica-js/compiler@0.10.0
  - @mica-js/device-model@0.7.2
  - @mica-js/ddl@0.3.3

## 2.9.0

### Minor Changes

- 7fb9015: Add incremental Direct JIT sessions with a fixed dispatcher, per-batch route installation and resident shard reuse. The simulator now translates and dispatches Direct code on demand instead of rebuilding a whole program, reports route/shard/dispatch diagnostics, and can opt into validated cross-window instruction-body sharing through `shareDirectBodies` and `markDirectBodyShareable`.

### Patch Changes

- Updated dependencies [7fb9015]
  - @mica-js/compiler@0.9.0

## 2.8.0

### Minor Changes

- 8710632: Direct JIT 在指令边界按调用点动态发布观察写入：写屏障拆分为入口拦截与运行期发布，支持 immediate 块原地检查点，条件跳转与尾部延时共享续跑出口，减少可观察写入的重复发布。

  新增 opt-in 边界归因诊断：`boundary()` 记录调用点来源（`jitSignal`/`polling`/`process`/`checkpointPublish`/`checkpointFinish` 等），通过 `Symbol.for('mica-js.simulator/checkpoints')` 读取只读计数器，默认关闭、不影响正式运行。

### Patch Changes

- Updated dependencies [8710632]
  - @mica-js/compiler@0.8.0

## 2.7.1

### Patch Changes

- Updated dependencies [ee48660]
  - @mica-js/device-model@0.7.1
  - @mica-js/compiler@0.7.1
  - @mica-js/ddl@0.3.2

## 2.7.0

### Minor Changes

- 7640ca1: 缩短高频总线场景的仿真耗时：电气脏集、时间事件堆与观测派发改为零分配形式，无挂起点的进程体控制流不再拆成机器块，停泊 JIT 只在其依赖实际变化时重扫。并口摄像头负载的稳态帧耗时约降到原来的 45%（`camera-mcu`，RTF 1.8x → 3.7x）。

  `ResumableProgram` 新增只读 `blocks`，报告该 body 编译出的机器块数；过程探针新增 `programs: [{ key, blocks }]`，既有字段名不变。

### Patch Changes

- Updated dependencies [7640ca1]
  - @mica-js/compiler@0.7.0

## 2.6.0

### Minor Changes

- 42ac451: JIT 支持配置多个可执行区域、按代码写入更新版本并刷新派生元数据，以及绑定入口专用的同步函数。运行时传给 `translate` 回调的输入新增 `codeBase` 与 `codeVersion`；自行构造 `JitTranslateInput` 的调用方和测试夹具需补齐这两个字段。

  减少 GPIO 和单槽电气更新的发布开销，同时保留调度与发布边界。

### Patch Changes

- Updated dependencies [42ac451]
- Updated dependencies [42ac451]
  - @mica-js/device-model@0.7.0
  - @mica-js/compiler@0.6.0
  - @mica-js/ddl@0.3.1

## 2.5.2

### Patch Changes

- Updated dependencies [0ce5a52]
  - @mica-js/compiler@0.5.1

## 2.5.1

### Patch Changes

- Updated dependencies [99b33c1]
  - @mica-js/document@0.3.0
  - @mica-js/sandbox@0.5.1

## 2.5.0

### Minor Changes

- 2aed0c3: `TopicBridge` 收回两个框架内部成员；发布前置校验改为按意图命名的调用闸。

  2.4.0 中短暂暴露的 `hostListenerCount` 与 `assertCanPublish()` 从公开合同移除：判定所需的「宿主直连订阅数」与「发布前置校验」改由包内 `WeakMap` 传给适配层，器件与宿主继续只通过 `onDidReceive` 与 `publish` 交互。任意观察面存在时，消息条数、内容与 `simTime` 不变；跳过路径仍执行与 `publish` 相同的对象有效性、调用阶段与板故障校验，因此 `OBJECT_DISPOSED` / `INVALID_CALL_STATE` / `BOARD_FAULTED` 的抛出时机不变。

  板级内部的调用准入拆成 `assertCallAllowed` 与 `assertReadAllowed`（共用私有 `admit`），只读入口在板故障后仍可访问；`validity` 改名 `assertAlive`。

  无人订阅时的跳过行为沿用 2.4.0：每条批量输出的复制次数 5 → 0，板级发布开销 8.76 → 1.10 µs/tick（100k tick/臂、进程 CPU 时间）。

## 2.4.0

### Minor Changes

- 179d367: `TopicBridge` 新增 `hostListenerCount` 与 `assertCanPublish()`。

  `hostListenerCount` 是未携带 `owner` 的监听者数量，即宿主对板级根 bridge 的直连订阅数；实例作用域包装注册的器件监听者不计入。它让运行时能够判断「本次发布是否有人接收」，从而在无人接收时跳过载荷复制、扇出与批量输出。

  `assertCanPublish()` 以与 `publish` 相同的失效、非法阶段与故障规则校验，但不复制载荷、不组装消息、不派发，供跳过发布的调用方保留板级守护。

  对实现方是破坏性变更（新增两个必需成员）；仓库内只有 `Board` 一个实现，消费方不受影响。

## 2.3.0

### Minor Changes

- 5dbada1: 降低 direct JIT 的执行与代码规模开销，并把忙等环交给运行时折叠。

  - 直编发射器按活跃区间复用局部槽：一条指令体的上千个临时值现在共享十几个槽。外设写块的生成源码从 93 KB 降到 35 KB、声明寄存器从 1441 降到 15，单次执行 1.1 μs → 0.1 μs；带 16 脚 intent 树的服务块 1.9 μs → 0.6 μs。
  - 分片预算改用生成的源码字符数（单片 36 KB、单体上限 48 KB）。V8 的可优化规模取决于函数体积而不是槽数，槽数压缩后按旧阈值会把整份程序退化成单体大函数。
  - 条件检查（`if`/`select`/`and`/`or`/`assert`）内联 `typeof` 判断，非布尔值才调用 `H.checkBoolean`。
  - `elapse` 接受运算得到的时长：动态时长保留槽位，在操作所在位置经 `H.checkDuration` 校验后使用，与 generator 后端一致。
  - `JitOptions.delays` 声明寄存器递减型忙等环（`subs`/`bne`）。运行时在环头按剩余推进窗口取整折叠轮次，越过窗口时仍逐轮执行，不越过推进目标与下一事件。
  - 器件侧：32/16 位访存改用 `load32le`/`store32le` 一类的宽操作（一次按宽度校验，而不是每字节一次）；GPIO 配置寄存器（MODER/OTYPER/PUPDR/AFR）在 state 里维护影子，引脚意图只读 state，写寄存器时写穿到寄存器映像。

### Patch Changes

- Updated dependencies [5dbada1]
  - @mica-js/compiler@0.5.0

## 2.2.0

### Minor Changes

- 8439e45: 对全部可发布包统一推进一个 minor 版本，用一次发布会话走完 `release.yml` 的 OIDC 信任发布流程。

  - 每个包各发布一个新版本，使 npm trusted publishing 在 11 个包上逐一完成校验；此前 `@mica-js/scene-3d` 因包名在 registry 中不存在而无法走 OIDC，首次版本由人工发布补位。
  - `@mica-js/simulator` 的 2.1.1 在改动前未进入 registry，本次随 minor 推进覆盖该版本。
  - 本 changeset 只做版本推进，不包含源码或行为变更。

### Patch Changes

- Updated dependencies [8439e45]
  - @mica-js/compiler@0.4.0
  - @mica-js/core@0.7.0
  - @mica-js/ddl@0.3.0
  - @mica-js/device-model@0.6.0
  - @mica-js/document@0.2.0
  - @mica-js/sandbox@0.5.0

## 2.1.1

### Patch Changes

- a935edb: 修复 direct JIT 的常量发射、select 展开和 IR 覆盖缺口。

  - 安全整数、布尔和 JSON 编码字符串直接生成源码字面量；`pc`、`nextPc` 和时长同样内联，减少常量数组 keyed access。
  - 纯值 `select` 生成三元表达式；含副作用或额外 `yield` 的分支保留标签块。
  - 支持 `load16le/be`、`load32le/be`、`store16le/be`、`store32le/be`、短路 `and`/`or` 和 `match`，并保持宿主相同的地址、取值校验顺序。
  - direct 程序可通过运行时 host 执行 `send`、`readSample`、`writeIntent`、`resistor`、`combineIntents`、`assert` 等操作；宿主调用前的片段时间会同步到板时。
  - 零时长 `elapse`/`redirect` 不再被拒绝：不推进时间，也不需要续点，服务块这类以 `elapse(0)` 结尾的指令因此能进入直接后端。
  - 超过 8 条指令的 direct 程序按「局部槽预算」生成分片函数（默认 1536 槽、最多 8 条一组），超大指令体单独成片；总槽量不超过 2048 的程序仍用单体函数。派发器进入 TurboFan。
  - STM32G431 基准新增真实 Thumb 固件、独立参考机、IR 覆盖统计和 V8 跟踪工具。

- Updated dependencies [a935edb]
  - @mica-js/compiler@0.3.0

## 2.1.0

### Minor Changes

- New architecture for mica simulator and refactoring of editor package

### Patch Changes

- Updated dependencies
  - @mica-js/compiler@0.2.0
  - @mica-js/core@0.6.0
  - @mica-js/ddl@0.2.0
  - @mica-js/device-model@0.5.0
  - @mica-js/document@0.1.0
  - @mica-js/sandbox@0.4.0

## 2.0.0

### Major Changes

- 8e5870b: 移除通用器件访问器与电路级调试查询，器件通信统一经步边界钩子进行。

  - 移除 `DeviceAccessor` 系列类型、`Circuit.devices`、自定义访问器，以及 `Circuit.jit`、`getPin`、`getVoltage`、`getCurrent` 与 `getDiagnostics`。
  - 移除 `SchematicDeviceBinding.read` / `deliver` 状态适配器；通过 `DeviceSimulationHost.deliver` 排队输入，由工厂的 `applyInputs` 消费、`flushOutputs` 发布结果。
  - 移除未完整实现步边界输入输出的 `createCircuitDeviceSimulationHost` 及其选项类型；使用 `createSchematicDeviceSimulationHost` 或 sandbox 入口集成宿主。

  迁移说明见 [电气模型迁移指南](../docs/migration/resistive-electrical-model.md)。

## 1.0.0

### Major Changes

- 0aca467: 电气仿真改为线性电阻网络，并移除旧布尔 / 线或路径、固定电轨与宿主直写引脚。

  - 移除 `CircuitCompilationOptions.rails`、`CircuitElectricalOptions.rails` 与 `DEFAULT_RAILS` 导出。非 `GND` 参考必须用 `sources` 显式声明：`electrical: { sources: { VDD: { voltage: 5 } } }`；`GND` 固定为 `0 V`。
  - 电阻网络必须显式选择数字输入解释模式：`electrical: { interpretation: 'two-state' | 'retain-in-band' }`，没有默认值。
  - 每个器件必须提供配对同步工厂（`DeviceDescription.factory`），用 `initializePin` / `initializeResistor` 声明有限电阻能力；只有 `behaviors`、没有工厂的器件描述不再接受。
  - 以配对工厂和电气资源绑定的 `kernel` 仍受支持；删除的只是未绑定工厂／资源的旧执行路径。
  - `DevicePinDescription` 只保留 `kind` 与 `side`；`direction`、`role` 与 `DevicePinDirection` 导出不再提供。
  - 旧布尔拓扑分析器、线或求解器与共享引脚内存已删除；`CompiledCircuit.memory`、`DeviceBehaviorApi.memory` 与 `DeviceKernelContext.memory` 不再提供。
  - `Circuit.setPin` 与 `DeviceAccessor.writePin` 已移除；宿主不能直接改引脚电平，应使用器件状态与类型化 IR 操作。
  - 改为器件状态 + 类型化 IR 操作（`writeDigital`、`writeVoltage`、`setPull`、`applyResistors`、`applyConnections`）；宿主用 `DeviceAccessor.setState` 提交输入状态，用 `getState`、`getVoltage`、`getCurrent` 与 `getDiagnostics` 观察结果。
  - 多驱动网不再按线或或优先级解析。有限输出电阻、上下拉、电阻支路与闭合触点共同参与电流守恒；相反驱动形成负载，同节点异压理想源报告 `electrical/source-conflict`。
  - 新增 `resistor(name).sampleCurrent()`（第一端到第二端的支路电流，单位 A）与 `Circuit.getVoltage` / `Circuit.getCurrent` / `Circuit.getDiagnostics` 观察面。浮空模拟输入的 `sampleVoltage()` 返回确定性伪噪声，不是物理驱动；被动负载应使用支路电流计算压降。
  - 求解错误诊断新增 `target?`、`resources` 与 `pins`：`target` 标记可识别的失败操作、支路或源；`resources` 表示受影响的关联网络，不表示全部资源都有责任；`pins` 以 `device.pin` 列出相关引脚。数值求解故障无法归因到单一操作、支路或源时不给出 `target`。`electrical/overcurrent` 的载荷保持不变。

  迁移前：

  ```ts
  await Circuit.create(input);
  circuit.setPin('drive1.PA0', true);
  ```

  迁移后：

  ```ts
  await Circuit.create(input, {
    electrical: {
      sources: { VDD: { voltage: 5 } },
      interpretation: 'two-state',
    },
  });
  circuit.devices.drive1.setState('level', true);
  circuit.step();
  ```

  `input` 中的器件描述还需提供配对工厂与引脚能力声明。以 JSON 声明 `resistors.body` 与 `resistance` 属性的电阻为例：

  ```js
  export default function createResistor({ electrical, properties }) {
    electrical.initializeResistor('body', {
      resistance: properties.resistance,
      enabled: true,
    });
  }
  ```

  完整步骤见 `docs/migration/resistive-electrical-model.md`。

## 0.4.0

### Minor Changes

- c206942: 多驱动网（一个网络上接多个驱动引脚）默认按线或求解，不再需要开关：移除 `CircuitCompilationOptions.allowMultiDriver`、`CircuitElectricalOptions.allowMultiDriver` 与 `TopologyOptions.allowMultiDriver`，并移除 `driver-conflict` 诊断与错误码。双向 GPIO 与按钮接在同一个网这类必须的行为仿真因此可以直接编译，也不会再产生警告；单驱动网的求解路径与结果不变。
- c206942: 统一 IR 的全局引脚空间上限从 256 提升到 `UNIFIED_PIN_CAPACITY = 4096`，单设备引脚上限 `DEVICE_PIN_STRIDE` 从 32 提升到 512，板级原理图不再因为「一个 40 脚 MCU 就超限」而编译失败。

  共享的 `pin_mode` / `pin_output` / `pin_input` 内存改为按电路实际声明的引脚数分配，容量常量只作为分配期上限；因此提高上限不增加每个电路的内存与创建、`reset()` 开销。`createPinMemory(module, capacity?)` 新增可选参数以支持按需分配，缺省仍为全容量。`compiled.pins.capacity` 仍报告上限值。

### Patch Changes

- Updated dependencies [368414f]
  - @mica-js/core@0.5.0

## 0.3.0

### Minor Changes

- 9ed7675: - `@mica-js/canvas-editor`：导出 `CanvasEditor` 类与文档装载 API，由 host provider 创建并持有 WidgetHost；同步编辑/仿真模式，并打通 widget 与 device guest 的直连通道。保留 `createCanvasEditor` 工厂；旧 `host` 选项迁移到 `hostProvider`。
  - `@mica-js/core`：增加 RPC、logging、lifecycle 公开子路径，统一 `Event<T>` / `Emitter` 与资源释放接口，并提供 `level` / `message` 话题投递及画布端口声明。
  - `@mica-js/device`：支持话题投递声明、步首输入与步末输出钩子、诊断，以及 FIFO 和字节存储。
  - `@mica-js/ir`：增加数值与浮点位模式转换工具；JIT 新增短循环展开和热门区域间直接调用优化。
  - `@mica-js/sandbox`：通过 `?sandbox-worker` / `?sandbox-worker-code` 在内存中构建自包含 guest，不再需要发布独立 guest 脚本。
  - `@mica-js/schematic-editor`：公开 `SchematicEditor` 和 `DocumentModel` 的内容、撤销及变更事件 API，并修复导线 T 型吸附忽略网格的问题；旧编辑器 API 需要迁移。
  - `@mica-js/simulator`：新增统一 IR 编译器、`Circuit` 运行时、通用器件描述与访问器，以及原理图、电路和 sandbox 版本的 `DeviceSimulationHost`。不再导出内置器件模型，调用方需提供器件描述；旧调度器 API 继续支持但已弃用。sandbox guest 在构建时内联。
  - `@mica-js/widget`：新增画布实例事件与绑定校验、HostFs 文档读取、话题投递与器件 guest 直连，以及音频 API。guest 和 AudioWorklet 在构建时内联；移除旧 runtime 和独立脚本入口。`onDidXxx` 订阅统一返回 `Event<T>` 的 Disposable。

### Patch Changes

- Updated dependencies [9ed7675]
  - @mica-js/core@0.4.0
  - @mica-js/device@0.3.0
  - @mica-js/ir@0.4.0
  - @mica-js/sandbox@0.3.0

## 0.2.1

### Patch Changes

- Updated dependencies [dea8509]
  - @mica-js/core@0.3.0
  - @mica-js/device@0.2.1

## 0.2.0

### Minor Changes

- 2bf587b: 接入电气层：`DeviceSimHostContext` 新增 `modules`（接线端不必重复加载器件），`getTopics()` 的每一项新增 `designator`（符号未写位号时回退到 id），并新增现成宿主实现 `createCircuitHost({ supplyVoltage })`：用 `deriveSchematicTopology` 把原理图折成网表并交给 `createPowerRuntime`，`builtin:power` / `builtin:ground` 作为合成实例提供供电与 0 V 地参考，器件因此读到真实引脚电平与触点状态；`builtin:label` / `builtin:power` / `builtin:ground` / `builtin:text` 只参与建网，不再当器件实例化。

## 0.1.0

### Minor Changes

- 2bf587b: 新增 `@mica-js/simulator`：把原理图里的器件实例跑在一条虚拟时钟上。`createDeviceSimExecutor({ devices })` 返回 `DeviceSimExecutor`：`loadSchematic(document)` 按符号建实例并跑 `initialize`（先建后换，失败保留旧运行时），`advance(delta)` **同步**推进时间片并返回 `{ from, to, executed, reason }`，`getTopics()` 给出每个实例的端口，`onPublish` / `deliver(target, payload)` 与画布互投载荷，`deliver` 收 `unknown`（端口类型由器件层校验）并延迟到下一次 `advance` 开头以保持同一时刻的调用顺序，`reset()` 用缓存的模块重建实例、`dispose()` 幂等释放——两者都是同步的，除 `loadSchematic` 外整个接口不返回 promise。取值统一为方法（`getState()` / `getSimTime()` / `getSchematic()` / `getTopics()`），`loadSchematic` 只接收已解析的 `SchematicDocument`。`DeviceSimExecutor` 结构上满足 `@mica-js/widget` 的 `WidgetHostSimulation`，可以直接作为 `WidgetHostOptions.simulation` 挂到 `WidgetHost` 上，仿真与宿主跑在同一个 JS 线程。引脚、网络与电气求解尚未接入，属于下一里程碑。

### Patch Changes

- 2290810: 为 `DeviceSimExecutor` 增加宿主接线口 `DeviceSimExecutorOptions.host`：工厂在每次 `loadSchematic` / `reset()` 建运行时各调用一次，拿到该运行时自己的 `scheduler` 与 `schematic`，返回逐实例的 `pinHost`、`topology`、`instanceOptions`（例如 `updateResources: ['firmware']`）以及实例销毁后的 `dispose`。执行器仍不拥有电路定义，只负责透传与生命周期排序（先销毁实例，再释放宿主接线）；工厂抛错时按“先建后换”保留旧运行时，`dispose` 抛错转成 `simulator/dispose-failed` 诊断。这样 `b.pin.*` / `b.observeDigital` / `b.connection.apply` 的器件（例如 `packages/device/examples` 的按钮、继电器与教学 MCU）才能真正通过执行器运行；未配置 `host` 时的行为不变。
- Updated dependencies [9ea9858]
- Updated dependencies [f6c9dac]
- Updated dependencies [d699e7f]
- Updated dependencies [c5b688e]
- Updated dependencies [dbf7d60]
- Updated dependencies [766a4d1]
- Updated dependencies [a5d8ce5]
- Updated dependencies [645e731]
  - @mica-js/core@0.2.0
  - @mica-js/device@0.2.0
