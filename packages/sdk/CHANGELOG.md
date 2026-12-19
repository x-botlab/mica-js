# @mica-js/sdk

## 0.26.3

### Patch Changes

- Updated dependencies [ccce850]
  - @mica-js/document@0.12.0
  - @mica-js/simulator@2.25.2
  - @mica-js/widget@0.7.2

## 0.26.2

### Patch Changes

- e453ab6: 修复 3D 节点绑定触控面拖动/释放投影使用绑定网格几何与 UV 范围并钳制 `(u, v)`，并按 RFC 0040 在回放相邻帧可见性变化或目标帧携带 `PHYSICS_BODY_FLAG_DISCONTINUOUS` 时直接采用目标帧位姿。
- Updated dependencies [5869098]
  - @mica-js/simulator@2.25.1

## 0.26.1

### Patch Changes

- Updated dependencies
  - @mica-js/device-model@0.12.0
  - @mica-js/simulator@2.25.0
  - @mica-js/ddl@0.5.1

## 0.26.0

### Minor Changes

- eeed3c7: 3D 场景相机支持 Brown-Conrady 与 Fisheye（Kannala-Brandt）光学畸变模型、像场圆裁切、暗角、确定性像素噪声及 CPU 射线渲染性能优化（#508）：

  - **`@mica-js/sdk`**：新增 `View3DCameraLens`、`View3DCameraFovAxis`、`View3DCameraLensModel` 类型定义与 `View3DCamera.lens` 字段，更新 `addCamera()` 校验规则（`fisheye` 支持 `fovDeg ∈ (5, 220)` 及多项式单调性校验）。
  - **`@mica-js/physics-mujoco`**：在编译期预计算双精度 Ray LUT（含 Brown-Conrady 保定向阻尼牛顿反解与 Kannala-Brandt 区间保护牛顿-二分反解）、暗角增益表与有效像场掩码；优化热循环为零分配求交、零分配纹理/胶带采样、帧级不变量外提与精确球-锥粗剔除；`snapshotSensorDebug` 保持无噪声隔离且 `world.reset()` 重置相机噪声流。
  - **`@mica-js/editor`**：适配 `createCameraFrustum` 的 `fovAxis` 与超广角/鱼眼视锥展示角钳制。

- 73aa1f9: 新增与 ISA 无关的高性能原生 CPU 执行引擎与多核调度契约（RFC 0038：`attachCpu`、`createAddressSpace`、`createClockDomain`、`CpuDebugController`），包含 11-Pass CpuIR 优化框架、PGO Tier-2 与跨区 Wasm Table 链式调度；保持 `attachJit` 向后兼容并将 `BoardOptions.cpuQuantum` 标记为 `@deprecated`。

### Patch Changes

- Updated dependencies [73aa1f9]
  - @mica-js/simulator@2.24.0

## 0.25.0

### Minor Changes

- 0b90e1f: 退役 `wasm-bb`（WebAssembly 基本块多核 JIT）后端，收敛 Web 端轻量仿真管线（#504）：

  - `@mica-js/compiler`：移除 `src/direct-jit/wasm-bb/` 及相关公开导出（保留 IEEE-754 浮点访存原语与既有 `wasmShards` 分片后端）。
  - `@mica-js/simulator`：移除 `wasm-bb` 运行时、`BoardOptions.wasmBlockJit` / `BoardOptions.wasmBlockSelfLoop`、`JitOptions.wasmBlocks`、`JitWasmBlockProvider`、`JitWasmBlockCoreSpec`、`JitWasmBlockTranslateInput`、`WasmBasicBlockInput`、`WasmBasicBlockStep` 与 `BB_EXIT_TRAP_*` 常量。
  - `@mica-js/sdk`：移除 `@mica-js/sdk/device` 中对应的 `wasm-bb` 公开类型与 `BB_EXIT_TRAP_*` 常量导出。

### Patch Changes

- Updated dependencies [0b90e1f]
  - @mica-js/simulator@2.23.0

## 0.24.1

### Patch Changes

- Updated dependencies [281879f]
  - @mica-js/document@0.11.1
  - @mica-js/simulator@2.22.1
  - @mica-js/widget@0.7.1

## 0.24.0

### Minor Changes

- 701a9d6: chore(release): minor bump via workflow

### Patch Changes

- Updated dependencies [701a9d6]
  - @mica-js/core@0.9.0
  - @mica-js/ddl@0.5.0
  - @mica-js/device-model@0.11.0
  - @mica-js/document@0.11.0
  - @mica-js/simulator@2.22.0
  - @mica-js/widget@0.7.0

## 0.23.0

### Minor Changes

- 784125b: 将机器级调试与 3D 工作台调试协议重构为器件内核级停驻语义（`pause(instanceId)` / `continue(instanceId)` / `reset(instanceId, { halt })`）：

  - 单个 MCU 命中硬件断点、暂停或单步时仅停驻对应器件内核，虚拟时间、其余器件、MuJoCo 物理与音频继续推进。
  - `@mica-js/physics-mujoco` 透传 `IScene3DDebugService` RPC，并在多分区电学协调器中按 `instanceId` 无死锁路由单步、断点、检查与芯片级复位。
  - `@mica-js/editor/scene-3d` 暴露 `workbench.debug`，并在对象树、三维视口包围盒与悬停浮层显示已暂停器件标记。

- b7382a1: 实现 WebAssembly 基本块多核 JIT 与 IEEE-754 浮点访存原语（#473、#480）：

  - `@mica-js/device-model`、`@mica-js/compiler`、`@mica-js/ddl`、`@mica-js/simulator`：新增 `loadF32le` / `storeF32le` / `loadF64le` / `storeF64le` 原语，并为设备模型、DDL 编译器、JS 解释器和 Wasm 编译路径补齐支持。
  - `@mica-js/sdk`、`@mica-js/simulator`、`@mica-js/compiler`：新增 `JitWasmBlockProvider` / `JitWasmBlockCoreSpec` / `wasmBlocks` / `wasmBlockJit` / `wasmBlockSelfLoop` 等基本块多核 JIT 接口，支持多核因果同步、SMC 保护与浮点访存。

### Patch Changes

- Updated dependencies [784125b]
- Updated dependencies [b7382a1]
  - @mica-js/simulator@2.21.0
  - @mica-js/ddl@0.4.0
  - @mica-js/device-model@0.10.0

## 0.22.1

### Patch Changes

- @mica-js/simulator@2.20.1

## 0.22.0

### Minor Changes

- c4f9b68: 支持 Direct 多时钟寄存器循环合批（`markDirectBatch`、`directBatchDiagnostics`、`batchExecution`）与跨分片短路径融合执行。

### Patch Changes

- Updated dependencies [c4f9b68]
  - @mica-js/simulator@2.20.0

## 0.21.0

### Minor Changes

- a5c2ad7: 支持为 2D 融合仿真和 3D MuJoCo 联合仿真设置虚拟时间上限。宿主可按当前文档为每轮仿真指定上限。工作台在临近上限时提示，到限后停止推进、保留结果并通知宿主。
- 2eea27a: 3D 联合仿真支持多电气分区并行执行。场景可通过 `physics.accuracy` 选择 `fast`（默认）或 `precise`。工作台和物理接口支持稳定拖拽、触屏按点施力与一键扶正。
- 2eea27a: 破坏性变更：移除 `disk` 属性的 `access` 字段。请从器件清单中删除该字段，将镜像引用改为 `{ mode: "deviceData", path }`，并由宿主提供读写接口。`format` 默认为 `raw`，设为 `fat32` 可管理盘内文件。工作台支持从资产库选择镜像和整盘导出 ZIP。
- 2eea27a: 器件构建时可自动生成 3D 器件列表封面，供宿主在器件库中展示。

### Patch Changes

- Updated dependencies [2eea27a]
- Updated dependencies [2eea27a]
- Updated dependencies [2eea27a]
- Updated dependencies [2eea27a]
  - @mica-js/document@0.10.0
  - @mica-js/simulator@2.19.4
  - @mica-js/widget@0.6.6

## 0.20.3

### Patch Changes

- Updated dependencies [9aa3161]
  - @mica-js/document@0.9.0
  - @mica-js/simulator@2.19.3
  - @mica-js/widget@0.6.5

## 0.20.2

### Patch Changes

- Updated dependencies [dded17c]
  - @mica-js/simulator@2.19.2

## 0.20.1

### Patch Changes

- Updated dependencies [8a1eb39]
  - @mica-js/simulator@2.19.1

## 0.20.0

### Minor Changes

- 支持原生组合板器件（`model.kind: 'composite'`）、`pinLevelGuard` 融合跳过、多引脚 `wasmBridge` 与 Direct JIT 热循环优化。

  - `@mica-js/document` & `@mica-js/sdk`：新增 `ModelKind = 'device' | 'composite'`、`DeviceCompositeBoard`、组合板清单校验与宿主展平计划（`buildFlattenedBoardPlan`），并透传 `wasmShards` 运行时选项。
  - `@mica-js/simulator` & `@mica-js/compiler`：支持 `pinLevelGuard` 门控同步 reaction 跳过（`fusedEdgeSkips`）、`N >= 2` 引脚 switched net 与无源上/下拉网络的 `wasmBridge` 准入，以及 Direct polling loop 诱导计数折叠与 `HotLoops`/shard 降级优化。
  - `@mica-js/editor`：运行时与协议层透传 `wasmShards` 选项并修复严格类型检查。
  - `@mica-js/ddl`：修复 `PinDecl` 选项分支的 TypeScript 判别联合类型收窄。

### Patch Changes

- Updated dependencies
  - @mica-js/document@0.8.0
  - @mica-js/simulator@2.19.0
  - @mica-js/ddl@0.3.6
  - @mica-js/widget@0.6.4

## 0.19.2

### Patch Changes

- Updated dependencies
  - @mica-js/simulator@2.18.1

## 0.19.1

### Patch Changes

- Updated dependencies
  - @mica-js/simulator@2.18.0

## 0.19.0

### Minor Changes

- d56d435: 将 `DeviceDataReference.mode` 从 `device-data` 改为 `deviceData`，目录名同步为 `deviceData/`；不保留旧值兼容。

### Patch Changes

- Updated dependencies [d56d435]
  - @mica-js/document@0.7.0
  - @mica-js/simulator@2.17.2
  - @mica-js/widget@0.6.3

## 0.18.0

### Minor Changes

- f95b814: `disk` 属性改用文档同级 `device-data/` 镜像：`.sch` 引用为 `{ "mode": "device-data", "path": ... }`，运行时通过 `readDisk` / `writeDisk` 按路径读取与回写；编辑器属性面板从宿主的 `device-data` 提供者选择或导入镜像，并在仿真结束时等待原路径写回完成。原先的资产库 `mode: "asset"` 磁盘引用不再接受。

### Patch Changes

- Updated dependencies [f95b814]
- Updated dependencies [a325ed7]
  - @mica-js/document@0.6.0
  - @mica-js/simulator@2.17.1
  - @mica-js/widget@0.6.2

## 0.17.2

### Patch Changes

- 3fc9776: Allow device models to declare hot write loops and service clocks for guarded Direct JIT replay. Derive resident state accesses and helper effects during IR lowering.
- Updated dependencies [3fc9776]
  - @mica-js/simulator@2.17.0

## 0.17.1

### Patch Changes

- Updated dependencies [adfb8d2]
- Updated dependencies [adfb8d2]
  - @mica-js/simulator@2.16.4

## 0.17.0

### Minor Changes

- e01a040: 支持器件 `disk` ROM 镜像属性。镜像按项目资产身份装载，仿真期间在内存中使用，读写镜像的变更由工作台在会话结束时保存至原项目文件。

### Patch Changes

- Updated dependencies [e01a040]
  - @mica-js/document@0.5.0
  - @mica-js/simulator@2.16.3
  - @mica-js/widget@0.6.1

## 0.16.0

### Minor Changes

- 51c4538: 提供器件注册表的兼容版本查询，并导出按 SemVer 范围和宿主 API 版本选择发行包的函数。

### Patch Changes

- Updated dependencies [51c4538]
- Updated dependencies [51c4538]
  - @mica-js/document@0.4.0
  - @mica-js/core@0.8.0
  - @mica-js/widget@0.6.0
  - @mica-js/simulator@2.16.2

## 0.15.0

### Minor Changes

- fae4142: 融合工作台可通过 `deviceStateProvider` 恢复和保存器件的二进制运行数据。SDK 支持仅作用于仿真会话的二进制属性覆盖。

## 0.14.0

### Minor Changes

- 25293e8: 融合编辑器按宿主给出的产物指纹作废缓存的程序产物。

  模拟 guest 里的程序产物原本按「器件 + 属性 + 加载方式 + 工程 ID」缓存到运行时结束，而工作台在停止与运行之间复用同一个运行时。代码工程在编辑态重新编译并发布固件后，下一次运行仍然用旧字节：只有刷新页面或改动原理图文档才会重新解析。

  - `ProgramArtifact` 新增可选的 `fingerprint`：宿主给产物一个身份（例如字节的 SHA-256），内容变了就必须变。
  - `ProgramProjectProvider` 新增可选的 `onDidChange`：宿主在发布新产物后通知运行时，并带上新指纹。运行时丢弃对应工程的缓存；指纹与缓存一致时保持不动。
  - 宿主没有提供 `onDidChange` 时，运行时退回「每次进入运行前作废一次缓存」，保证重新编译后的固件总能进仿真。

  同一次运行里的表现快照与模型快照仍共用同一份字节，编辑态的多次准备也不重复解析。

## 0.13.1

### Patch Changes

- @mica-js/simulator@2.16.1
  - @mica-js/widget@0.5.1

## 0.13.0

### Minor Changes

- 7426c04: 运行会话在首个固定步落地前先确认启动。

  首个固定步把复位后的整段启动路径翻译成 JS，在真实固件上需要数秒。此前后端要等这一步完成才回复 `resume`，宿主一直停在准备界面；现在 `resume` 一确认就返回，运行状态先报 `starting`，首步落地后转为 `running`。融合工作台据此提前结束准备界面并显示「仿真启动中…」。

  长步长的首个固定步被切成若干片，片间回到事件循环，启动期间的停止请求能在切片之间生效。为此 `HeadlessRuntime.step` 新增可选的 `by` 参数，用于推进一个固定步的一部分；各片之和必须正好是一个固定步。短步长不切片。

  融合工作台停止时不再回收运行时：文档没变时，沙箱线程、已校验的器件包、已求值的器件模块和 JIT 已生成的代码都留到下一次运行继续用。仿真 guest 也按发布身份缓存校验结果与模块命名空间，同一 realm 里重复装配不再重新校验或重新解析整份器件包。

  编辑态稳定后，融合工作台会在后台预热启动路径：用一个临时会话把首个固定步（即整段启动路径的翻译）跑掉再释放，真实的运行随后只需重建模型。预热不发出状态与模型事件，用户看不到它；点运行会立即取消尚未完成的预热，已翻译的代码仍留在缓存里。新增 `IWorkbenchOptions.warmup`（默认开启）用于关闭该行为，浏览器报告省流量或蜂窝网络时也会跳过。

## 0.12.0

### Minor Changes

- 678ced6: 新增可选的紧凑 JIT 模板注册接口，并支持在调度窗口内执行模板，减少 CT117E-M4 仿真启动时的同步翻译开销。

### Patch Changes

- Updated dependencies [678ced6]
  - @mica-js/simulator@2.16.0

## 0.11.0

### Minor Changes

- dbe3937: 降低 JIT 启动开销。通用 JIT 减少值分析和代码生成工作，Direct JIT 合并常量折叠与计数。器件可按需加载 JIT 辅助函数组，并通过 `finishDraft()` 在完成块 IR 融合后交由仿真器执行最终绑定校验。修复复用 Direct 函数体时访问已过期的借用翻译视图导致的启动失败。

### Patch Changes

- Updated dependencies [dbe3937]
  - @mica-js/device-model@0.9.0
  - @mica-js/simulator@2.15.0
  - @mica-js/ddl@0.3.5

## 0.10.0

### Minor Changes

- 31e2b19: 新增可选的 Direct JIT 启动预编译入口。器件在加载固件后可提供启动 PC，宿主在仿真推进前校验并编译符合条件的入口。编译工件可在同一宿主的会话间复用，Flash 写入继续使当前会话的代码缓存失效。

### Patch Changes

- 8ef9f9b: 源码压缩后缺少空白移除：构建产出的器件、视图与组件模块只压缩了标识符，仍保留源码换行与缩进。现在打包时同时执行 codegen 阶段，产物为单行的紧凑模块。
- Updated dependencies [31e2b19]
  - @mica-js/simulator@2.14.0

## 0.9.0

### Minor Changes

- 1153f68: 增量绑定 Direct JIT 函数表，复用已校验的块，并在器件模型入口公开 `validateJitFunctions`。外设 JIT 合批支持通过 `JitBatchMark.fill16` 填充连续的小端 16 位字，合批未获准时按原指令执行。SDK 同步暴露扩展后的器件接口。

### Patch Changes

- Updated dependencies [1153f68]
  - @mica-js/device-model@0.8.0
  - @mica-js/simulator@2.13.0
  - @mica-js/ddl@0.3.4

## 0.8.0

### Minor Changes

- 0573e1b: 支持可观察的 JIT 停驻与可中断的外设合批。JIT 按原指令时刻发布停驻前缀，依赖失效后从实际 PC 恢复并保留剩余耗时。合批支持 16 位填充和搬运、关联状态和带时间戳的逐项输出，并允许外设在 CPU 等待期间使用经调度验证的时间窗。SDK 器件入口导出停驻检查点类型。

### Patch Changes

- Updated dependencies [0573e1b]
  - @mica-js/simulator@2.12.0

## 0.7.1

### Patch Changes

- @mica-js/simulator@2.11.1

## 0.7.0

### Minor Changes

- 794f541: Add opt-in scheduler-bounded batch execution for device processes and JIT loops.

  - `@mica-js/compiler`: prove process and JIT loop batch plans from validated IR, including the process loop-to-resume-block mapping consumed by the simulator.
  - `@mica-js/simulator`: add `BoardOptions.batchExecution` (default `false`), `DeviceContext.registerProcessBatch` with `ProcessBatchRegistration`, and `JitTranslateInput.markBatchLoop` with `JitBatchMark`. Prepared simulation loads validate the scalar switch, forward it to the board and keep it across reset.
  - `@mica-js/sdk`: re-export the batch declaration types from the device entry and accept the forwarded `batchExecution` switch in `HeadlessRuntimeOptions`. Fused `ModelBinding` forwards `registerProcessBatch` to the simulator context, and a rejected option keeps preparation and the active session untouched.
  - `@mica-js/editor`: carry `batchExecution` through the canvas simulation configuration and the fused runtime load request so the typed RPC guest creates and rebuilds boards with the captured switch.

### Patch Changes

- Updated dependencies [794f541]
  - @mica-js/simulator@2.11.0

## 0.6.5

### Patch Changes

- Updated dependencies [37fb24a]
  - @mica-js/simulator@2.10.0
  - @mica-js/device-model@0.7.2
  - @mica-js/ddl@0.3.3

## 0.6.4

### Patch Changes

- Updated dependencies [7fb9015]
  - @mica-js/simulator@2.9.0

## 0.6.3

### Patch Changes

- Updated dependencies [8710632]
  - @mica-js/simulator@2.8.0

## 0.6.2

### Patch Changes

- Updated dependencies [ee48660]
  - @mica-js/device-model@0.7.1
  - @mica-js/ddl@0.3.2
  - @mica-js/simulator@2.7.1

## 0.6.1

### Patch Changes

- Updated dependencies [7640ca1]
  - @mica-js/simulator@2.7.0

## 0.6.0

### Minor Changes

- c138283: `mica build --watch` 持续构建统一器件包：首次完整构建后监听 `sourceDir`、清单、DDL 与 `mica.config.ts`，防抖串行重建，配置或 `sourceDir` 改动后重新加载并重定向监听。构建先写入临时目录再整体替换 `outDir`，失败时保留上一份完整产物并继续监听，成功时输出带 `id@version` 与 integrity 的单行摘要。
- 7109908: 新增 `mica pack`：不重新构建，只把已有统一器件包按 `release.json` 的文件表打成确定性 ZIP（路径排序、store-only、固定时间戳），`release.json` 位于包根且不计入发布身份。`outDir` 缺失、缺少 `release.json` 或任一文件与记录不一致时直接失败且不产出 ZIP；默认输出 `<root>/<publisher>-<name>-<version>.zip`，可用 `--out` 覆盖。

## 0.5.0

### Minor Changes

- 42ac451: `@mica-js/sdk/device` 导出 JIT 可执行区域、代码版本变更和元数据提供器的类型，器件可通过 SDK 声明这些选项，而不必直接从 simulator 导入类型。

### Patch Changes

- Updated dependencies [42ac451]
- Updated dependencies [42ac451]
  - @mica-js/device-model@0.7.0
  - @mica-js/simulator@2.6.0
  - @mica-js/ddl@0.3.1

## 0.4.1

### Patch Changes

- @mica-js/simulator@2.5.2

## 0.4.0

### Minor Changes

- 99b33c1: 新增融合原理图工作台、统一器件包与程序资源 API，补齐编辑交互和实例音频，修复 Worker 热更新缓存。

### Patch Changes

- Updated dependencies [99b33c1]
  - @mica-js/document@0.3.0
  - @mica-js/widget@0.5.0
  - @mica-js/simulator@2.5.1

## 0.3.3

### Patch Changes

- Updated dependencies [2aed0c3]
  - @mica-js/simulator@2.5.0

## 0.3.2

### Patch Changes

- e85b884: 构建内联器件模型时剥离 `source` 元数据，减小产物体积与冷启动开销。

  CT107D 整板实测：模型 IR 1.44 MB → 0.50 MB，`createDeviceLibrary` 约 80 ms → 48 ms。
  代价是运行时诊断不再携带 DDL 行列位置（`source` 在 IR 中处处可选，产物仍通过校验）。

- Updated dependencies [179d367]
  - @mica-js/simulator@2.4.0

## 0.3.1

### Patch Changes

- Updated dependencies [5dbada1]
  - @mica-js/simulator@2.3.0

## 0.3.0

### Minor Changes

- 8439e45: 对全部可发布包统一推进一个 minor 版本，用一次发布会话走完 `release.yml` 的 OIDC 信任发布流程。

  - 每个包各发布一个新版本，使 npm trusted publishing 在 11 个包上逐一完成校验；此前 `@mica-js/scene-3d` 因包名在 registry 中不存在而无法走 OIDC，首次版本由人工发布补位。
  - `@mica-js/simulator` 的 2.1.1 在改动前未进入 registry，本次随 minor 推进覆盖该版本。
  - 本 changeset 只做版本推进，不包含源码或行为变更。

### Patch Changes

- Updated dependencies [8439e45]
  - @mica-js/core@0.7.0
  - @mica-js/ddl@0.3.0
  - @mica-js/device-model@0.6.0
  - @mica-js/simulator@2.2.0
  - @mica-js/widget@0.4.0

## 0.2.2

### Patch Changes

- Updated dependencies [a935edb]
  - @mica-js/simulator@2.1.1

## 0.2.1

### Patch Changes

- Updated dependencies [abf4169]
  - @mica-js/widget@0.3.1

## 0.2.0

### Minor Changes

- New architecture for mica simulator and refactoring of editor package

### Patch Changes

- Updated dependencies
  - @mica-js/core@0.6.0
  - @mica-js/ddl@0.2.0
  - @mica-js/device-model@0.5.0
  - @mica-js/simulator@2.1.0
  - @mica-js/widget@0.3.0
