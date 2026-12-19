# @mica-js/compiler

## 0.21.1

### Patch Changes

- 5869098: Fix multi-core attachCpu ping-pong clamp, blind cross-core MMIO burst aborts, stale inline `READ_PIN` external pin refresh, and ARM `SUBS+BNE` loop folding (#520, #521).

## 0.21.0

### Minor Changes

- Land P0/P1/P2 native CPU engine, cold-start, board-fusion, and 3D camera optimizations:

  - `@mica-js/device-model`: memoize `validateJitFunctions`, zero-clone `buildJitFunctions` freeze, and eliminate proxy/handle/`sameIR` cold-start cliffs.
  - `@mica-js/compiler`: Wasm `v128` Auto-SIMD loop vectorizer, `return_call_indirect` tail-call register passing, Tier-3 hot-leaf inlining, Shadow RAS, 4-slot PGO PIC, Flash PE `CCB_CODE_EPOCH_OFF`, generic `BurstProcessPlan`, per-instruction `sitePc` MMIO callbacks, `CCB_DEFERRED_PIN_DIRTY_OFF`, and deduplicated Wasm helper outlining for large inline MMIO fragments.
  - `@mica-js/simulator`: lazy `bindModelFunctions` with `O(V+E)` shared sync library, executable SRAM per-page SMC fast-path, 4-slot per-site polymorphic MMIO IC, O(1) deferred pin flush, `ReactionStateGuard` skip-guard admission in `WasmSwitchedBridge`, `reconcileExternalPinIntents()`, adaptive multi-core quantum with leading-peer `sliceHorizon` clamp, and mid-block `setCyclePs()` abort.
  - `@mica-js/physics-mujoco`: 4-wide SoA ray-packet BVH, 32×32 super-tile culling, and threshold-gated transparent WebGL2-PBO GPU camera rasterizer while preserving active-body visibility invalidation.

### Patch Changes

- Updated dependencies
  - @mica-js/device-model@0.12.0

## 0.20.0

### Minor Changes

- 73aa1f9: 新增与 ISA 无关的高性能原生 CPU 执行引擎与多核调度契约（RFC 0038：`attachCpu`、`createAddressSpace`、`createClockDomain`、`CpuDebugController`），包含 11-Pass CpuIR 优化框架、PGO Tier-2 与跨区 Wasm Table 链式调度；保持 `attachJit` 向后兼容并将 `BoardOptions.cpuQuantum` 标记为 `@deprecated`。

## 0.19.0

### Minor Changes

- 0b90e1f: 退役 `wasm-bb`（WebAssembly 基本块多核 JIT）后端，收敛 Web 端轻量仿真管线（#504）：

  - `@mica-js/compiler`：移除 `src/direct-jit/wasm-bb/` 及相关公开导出（保留 IEEE-754 浮点访存原语与既有 `wasmShards` 分片后端）。
  - `@mica-js/simulator`：移除 `wasm-bb` 运行时、`BoardOptions.wasmBlockJit` / `BoardOptions.wasmBlockSelfLoop`、`JitOptions.wasmBlocks`、`JitWasmBlockProvider`、`JitWasmBlockCoreSpec`、`JitWasmBlockTranslateInput`、`WasmBasicBlockInput`、`WasmBasicBlockStep` 与 `BB_EXIT_TRAP_*` 常量。
  - `@mica-js/sdk`：移除 `@mica-js/sdk/device` 中对应的 `wasm-bb` 公开类型与 `BB_EXIT_TRAP_*` 常量导出。

## 0.18.0

### Minor Changes

- 701a9d6: chore(release): minor bump via workflow

### Patch Changes

- Updated dependencies [701a9d6]
  - @mica-js/device-model@0.11.0

## 0.17.0

### Minor Changes

- b7382a1: 实现 WebAssembly 基本块多核 JIT 与 IEEE-754 浮点访存原语（#473、#480）：

  - `@mica-js/device-model`、`@mica-js/compiler`、`@mica-js/ddl`、`@mica-js/simulator`：新增 `loadF32le` / `storeF32le` / `loadF64le` / `storeF64le` 原语，并为设备模型、DDL 编译器、JS 解释器和 Wasm 编译路径补齐支持。
  - `@mica-js/sdk`、`@mica-js/simulator`、`@mica-js/compiler`：新增 `JitWasmBlockProvider` / `JitWasmBlockCoreSpec` / `wasmBlocks` / `wasmBlockJit` / `wasmBlockSelfLoop` 等基本块多核 JIT 接口，支持多核因果同步、SMC 保护与浮点访存。

### Patch Changes

- Updated dependencies [b7382a1]
  - @mica-js/device-model@0.10.0

## 0.16.1

### Patch Changes

- a18136e: Fix synchronous emitter referencing eliminated operands when `analysis.folded` produces a non-integer constant.

## 0.16.0

### Minor Changes

- c4f9b68: 支持 Direct 多时钟寄存器循环合批（`markDirectBatch`、`directBatchDiagnostics`、`batchExecution`）与跨分片短路径融合执行。

## 0.15.4

### Patch Changes

- 2eea27a: 修复 Direct JIT 中可恢复执行体的同步调用、双向总线重载和精准边内联问题，修正 Wasm Bridge 读取引脚与锁存值时的回退行为。

## 0.15.3

### Patch Changes

- dded17c: 修复外部 `instance.states.set` 未同步回 `directBank` 导致 Direct JIT 读取陈旧寄存器值（#424）、`bitAnd(..., 0xffffffff)` 误标 `uint32Results` 省略 `>>> 0`（#434）以及大块代码拼接展开导致 V8 栈溢出（#435）；同时优化 Wasm 分片跨片调度、零重编译 trace 位图、原生 helper SSA 复用与冷分支 outlining（#436）。

## 0.15.2

### Patch Changes

- 支持原生组合板器件（`model.kind: 'composite'`）、`pinLevelGuard` 融合跳过、多引脚 `wasmBridge` 与 Direct JIT 热循环优化。

  - `@mica-js/document` & `@mica-js/sdk`：新增 `ModelKind = 'device' | 'composite'`、`DeviceCompositeBoard`、组合板清单校验与宿主展平计划（`buildFlattenedBoardPlan`），并透传 `wasmShards` 运行时选项。
  - `@mica-js/simulator` & `@mica-js/compiler`：支持 `pinLevelGuard` 门控同步 reaction 跳过（`fusedEdgeSkips`）、`N >= 2` 引脚 switched net 与无源上/下拉网络的 `wasmBridge` 准入，以及 Direct polling loop 诱导计数折叠与 `HotLoops`/shard 降级优化。
  - `@mica-js/editor`：运行时与协议层透传 `wasmShards` 选项并修复严格类型检查。
  - `@mica-js/ddl`：修复 `PinDecl` 选项分支的 TypeScript 判别联合类型收窄。

## 0.15.1

### Patch Changes

- 优化 Wasm Tier-2 分片后端的热路径。

  - 编译器：缓存单遍入口分析，预划分运行时读取，合并常量内存加载，持久化已尝试的边；预计算稠密 SSA 使用表，优化 Wasm 引脚回退、PC 缓存与桥接 i32 代码生成。
  - 仿真器：非目标提交跳过无效的 `wasmBridge.syncIn`，并记录 `directNonTargetVersionBumps` 计数。`WasmSwitchedBridge.flushOut` 增加可选 `invalidateSync` 参数。

## 0.15.0

### Minor Changes

- 优化 Direct JIT 的同步与融合热路径，并新增 opt-in Wasm 分片后端。

  - 编译器：记忆化结构摘要、零拷贝字节视图、避免冷分片重复编译，并加入 O(N) 常量、knownBits 与死存储优化；新增 Wasm 分片与融合电气桥接的编译入口（`compileWasmBoardBridge` 及其布局常量与类型）。
  - 仿真器：新增 `BoardOptions.wasmShards`（默认关闭，仅在 `execution: 'throughput'` 时生效）以启用 Wasm 分片后端；精简分片 prelude、展平同步短路逻辑、复用单写融合样本，并优化融合结算、状态提交与路由。

## 0.14.1

### Patch Changes

- 3fc9776: Allow device models to declare hot write loops and service clocks for guarded Direct JIT replay. Derive resident state accesses and helper effects during IR lowering.

## 0.14.0

### Minor Changes

- adfb8d2: Direct JIT 会在分片内复用状态值，并按实际改写范围失效代码。编译器提供可撤销的 `DirectJitSession.installTrace` 接口，供运行时在指令边界重放经过验证的执行路径。

  单 MCU 吞吐模式可以合批重复轮询，CT117E-M4 的密集 LCD 写入还可以合批包含栈读写和多次 GPIO 服务调用的像素循环。运行时按实际读取分支订阅观察源，并在中断、可观察写入和调度边界交回普通执行路径。

## 0.13.1

### Patch Changes

- dbe3937: 降低 JIT 启动开销。通用 JIT 减少值分析和代码生成工作，Direct JIT 合并常量折叠与计数。器件可按需加载 JIT 辅助函数组，并通过 `finishDraft()` 在完成块 IR 融合后交由仿真器执行最终绑定校验。修复复用 Direct 函数体时访问已过期的借用翻译视图导致的启动失败。
- Updated dependencies [dbe3937]
  - @mica-js/device-model@0.9.0

## 0.13.0

### Minor Changes

- 1153f68: 增量绑定 Direct JIT 函数表，复用已校验的块，并在器件模型入口公开 `validateJitFunctions`。外设 JIT 合批支持通过 `JitBatchMark.fill16` 填充连续的小端 16 位字，合批未获准时按原指令执行。SDK 同步暴露扩展后的器件接口。

### Patch Changes

- Updated dependencies [1153f68]
  - @mica-js/device-model@0.8.0

## 0.12.0

### Minor Changes

- 0573e1b: 支持可观察的 JIT 停驻与可中断的外设合批。JIT 按原指令时刻发布停驻前缀，依赖失效后从实际 PC 恢复并保留剩余耗时。合批支持 16 位填充和搬运、关联状态和带时间戳的逐项输出，并允许外设在 CPU 等待期间使用经调度验证的时间窗。SDK 器件入口导出停驻检查点类型。

## 0.11.1

### Patch Changes

- 4cb01cb: Support proven Direct JIT service tails in fixed-duration span prefixes and self-jump loops. The compiler checks that the bound blocking guard remains stable and applies each prefix's elapsed update before the terminal instruction. Byte-counter folding also recognizes equivalent decrements masked again by the byte store.
- cf712aa: Fix Direct JIT loop folding so completed rounds update the service accumulator according to the verified instruction tail, including when the accumulator starts at zero or no service deadline is active. Preserve the accumulator for empty tails and execute unproven tails one instruction at a time.

## 0.11.0

### Minor Changes

- 794f541: Add opt-in scheduler-bounded batch execution for device processes and JIT loops.

  - `@mica-js/compiler`: prove process and JIT loop batch plans from validated IR, including the process loop-to-resume-block mapping consumed by the simulator.
  - `@mica-js/simulator`: add `BoardOptions.batchExecution` (default `false`), `DeviceContext.registerProcessBatch` with `ProcessBatchRegistration`, and `JitTranslateInput.markBatchLoop` with `JitBatchMark`. Prepared simulation loads validate the scalar switch, forward it to the board and keep it across reset.
  - `@mica-js/sdk`: re-export the batch declaration types from the device entry and accept the forwarded `batchExecution` switch in `HeadlessRuntimeOptions`. Fused `ModelBinding` forwards `registerProcessBatch` to the simulator context, and a rejected option keeps preparation and the active session untouched.
  - `@mica-js/editor`: carry `batchExecution` through the canvas simulation configuration and the fused runtime load request so the typed RPC guest creates and rebuilds boards with the captured switch.

## 0.10.0

### Minor Changes

- 37fb24a: Add Direct JIT timing admission and cross-instance artifact reuse.

  - `@mica-js/simulator`: add opt-in `directTiming` with `service`/`blocked` declarations and translation markers `markDirectSpan`/`markDirectLoop`; expose Direct span/loop execution metrics and rejection statistics. Marked spans fuse a proven pure prefix before an ordinary terminal write, and marked loops fold complete rounds before a normal boundary round.
  - `@mica-js/compiler`: add `compileDirectJit.createArtifactCache()`, `createSession(binding, cache?, artifactCache?)`, `clearArtifactCache()`, and `artifactCacheStats()`. The bounded artifact cache shares instruction templates, constants, resistor slots, and shard source/factory LRU entries across sessions; stats report hits, compiles, entries, source units, and evictions.
  - `@mica-js/device-model`: reuse structurally equal JIT function tables and cheap-shape-gated validated bound blocks. Object identity remains the fast path; structural digests only filter candidates before full IR confirmation.
  - Add opt-in `shareDirectArtifacts` (default `false`), `translationIdentity` with dependency-range validation, and `directTier.promoteAfter` for per-PC generic-to-Direct promotion. Omitting `directTier` keeps the existing immediate-Direct behavior.
  - Compile generic instruction bodies lazily on first generic execution, so Direct-resident code does not pay for unused generic compilation.

### Patch Changes

- Updated dependencies [37fb24a]
  - @mica-js/device-model@0.7.2

## 0.9.0

### Minor Changes

- 7fb9015: Add incremental Direct JIT sessions with a fixed dispatcher, per-batch route installation and resident shard reuse. The simulator now translates and dispatches Direct code on demand instead of rebuilding a whole program, reports route/shard/dispatch diagnostics, and can opt into validated cross-window instruction-body sharing through `shareDirectBodies` and `markDirectBodyShareable`.

## 0.8.0

### Minor Changes

- 8710632: Direct JIT 在指令边界按调用点动态发布观察写入：写屏障拆分为入口拦截与运行期发布，支持 immediate 块原地检查点，条件跳转与尾部延时共享续跑出口，减少可观察写入的重复发布。

  新增 opt-in 边界归因诊断：`boundary()` 记录调用点来源（`jitSignal`/`polling`/`process`/`checkpointPublish`/`checkpointFinish` 等），通过 `Symbol.for('mica-js.simulator/checkpoints')` 读取只读计数器，默认关闭、不影响正式运行。

## 0.7.1

### Patch Changes

- Updated dependencies [ee48660]
  - @mica-js/device-model@0.7.1

## 0.7.0

### Minor Changes

- 7640ca1: 缩短高频总线场景的仿真耗时：电气脏集、时间事件堆与观测派发改为零分配形式，无挂起点的进程体控制流不再拆成机器块，停泊 JIT 只在其依赖实际变化时重扫。并口摄像头负载的稳态帧耗时约降到原来的 45%（`camera-mcu`，RTF 1.8x → 3.7x）。

  `ResumableProgram` 新增只读 `blocks`，报告该 body 编译出的机器块数；过程探针新增 `programs: [{ key, blocks }]`，既有字段名不变。

## 0.6.0

### Minor Changes

- 42ac451: 缩短 direct JIT 的编译与执行时间：在有界 LRU 中复用未绑定的驻留分片工厂，保留每个实例独立的绑定；支持同帧调用同步函数、直编引脚采样和意图写入，以及在发布边界安全续跑。不能直编的操作仍走原回退路径。

  `DirectJitFrame` 的 `stateDirty` 和 `memoryDirty` 现在也可用 `Int32Array`，自定义宿主应按索引访问这些位图。

### Patch Changes

- Updated dependencies [42ac451]
  - @mica-js/device-model@0.7.0

## 0.5.1

### Patch Changes

- 0ce5a52: 发布 `compileSynchronousBody` 导出，供 simulator 使用。

## 0.5.0

### Minor Changes

- 5dbada1: 降低 direct JIT 的执行与代码规模开销，并把忙等环交给运行时折叠。

  - 直编发射器按活跃区间复用局部槽：一条指令体的上千个临时值现在共享十几个槽。外设写块的生成源码从 93 KB 降到 35 KB、声明寄存器从 1441 降到 15，单次执行 1.1 μs → 0.1 μs；带 16 脚 intent 树的服务块 1.9 μs → 0.6 μs。
  - 分片预算改用生成的源码字符数（单片 36 KB、单体上限 48 KB）。V8 的可优化规模取决于函数体积而不是槽数，槽数压缩后按旧阈值会把整份程序退化成单体大函数。
  - 条件检查（`if`/`select`/`and`/`or`/`assert`）内联 `typeof` 判断，非布尔值才调用 `H.checkBoolean`。
  - `elapse` 接受运算得到的时长：动态时长保留槽位，在操作所在位置经 `H.checkDuration` 校验后使用，与 generator 后端一致。
  - `JitOptions.delays` 声明寄存器递减型忙等环（`subs`/`bne`）。运行时在环头按剩余推进窗口取整折叠轮次，越过窗口时仍逐轮执行，不越过推进目标与下一事件。
  - 器件侧：32/16 位访存改用 `load32le`/`store32le` 一类的宽操作（一次按宽度校验，而不是每字节一次）；GPIO 配置寄存器（MODER/OTYPER/PUPDR/AFR）在 state 里维护影子，引脚意图只读 state，写寄存器时写穿到寄存器映像。

## 0.4.0

### Minor Changes

- 8439e45: 对全部可发布包统一推进一个 minor 版本，用一次发布会话走完 `release.yml` 的 OIDC 信任发布流程。

  - 每个包各发布一个新版本，使 npm trusted publishing 在 11 个包上逐一完成校验；此前 `@mica-js/scene-3d` 因包名在 registry 中不存在而无法走 OIDC，首次版本由人工发布补位。
  - `@mica-js/simulator` 的 2.1.1 在改动前未进入 registry，本次随 minor 推进覆盖该版本。
  - 本 changeset 只做版本推进，不包含源码或行为变更。

### Patch Changes

- Updated dependencies [8439e45]
  - @mica-js/device-model@0.6.0

## 0.3.0

### Minor Changes

- a935edb: 修复 direct JIT 的常量发射、select 展开和 IR 覆盖缺口。

  - 安全整数、布尔和 JSON 编码字符串直接生成源码字面量；`pc`、`nextPc` 和时长同样内联，减少常量数组 keyed access。
  - 纯值 `select` 生成三元表达式；含副作用或额外 `yield` 的分支保留标签块。
  - 支持 `load16le/be`、`load32le/be`、`store16le/be`、`store32le/be`、短路 `and`/`or` 和 `match`，并保持宿主相同的地址、取值校验顺序。
  - direct 程序可通过运行时 host 执行 `send`、`readSample`、`writeIntent`、`resistor`、`combineIntents`、`assert` 等操作；宿主调用前的片段时间会同步到板时。
  - 零时长 `elapse`/`redirect` 不再被拒绝：不推进时间，也不需要续点，服务块这类以 `elapse(0)` 结尾的指令因此能进入直接后端。
  - 超过 8 条指令的 direct 程序按「局部槽预算」生成分片函数（默认 1536 槽、最多 8 条一组），超大指令体单独成片；总槽量不超过 2048 的程序仍用单体函数。派发器进入 TurboFan。
  - STM32G431 基准新增真实 Thumb 固件、独立参考机、IR 覆盖统计和 V8 跟踪工具。

## 0.2.0

### Minor Changes

- New architecture for mica simulator and refactoring of editor package

### Patch Changes

- Updated dependencies
  - @mica-js/device-model@0.5.0
