# @mica-js/physics-mujoco

## 0.5.2

### Patch Changes

- Updated dependencies [ccce850]
  - @mica-js/document@0.12.0
  - @mica-js/backend@0.2.6
  - @mica-js/sdk@0.26.3

## 0.5.1

### Patch Changes

- Updated dependencies [e453ab6]
  - @mica-js/sdk@0.26.2
  - @mica-js/backend@0.2.5

## 0.5.0

### Minor Changes

- Land P0/P1/P2 native CPU engine, cold-start, board-fusion, and 3D camera optimizations:

  - `@mica-js/device-model`: memoize `validateJitFunctions`, zero-clone `buildJitFunctions` freeze, and eliminate proxy/handle/`sameIR` cold-start cliffs.
  - `@mica-js/compiler`: Wasm `v128` Auto-SIMD loop vectorizer, `return_call_indirect` tail-call register passing, Tier-3 hot-leaf inlining, Shadow RAS, 4-slot PGO PIC, Flash PE `CCB_CODE_EPOCH_OFF`, generic `BurstProcessPlan`, per-instruction `sitePc` MMIO callbacks, `CCB_DEFERRED_PIN_DIRTY_OFF`, and deduplicated Wasm helper outlining for large inline MMIO fragments.
  - `@mica-js/simulator`: lazy `bindModelFunctions` with `O(V+E)` shared sync library, executable SRAM per-page SMC fast-path, 4-slot per-site polymorphic MMIO IC, O(1) deferred pin flush, `ReactionStateGuard` skip-guard admission in `WasmSwitchedBridge`, `reconcileExternalPinIntents()`, adaptive multi-core quantum with leading-peer `sliceHorizon` clamp, and mid-block `setCyclePs()` abort.
  - `@mica-js/physics-mujoco`: 4-wide SoA ray-packet BVH, 32×32 super-tile culling, and threshold-gated transparent WebGL2-PBO GPU camera rasterizer while preserving active-body visibility invalidation.

### Patch Changes

- @mica-js/sdk@0.26.1
  - @mica-js/backend@0.2.4

## 0.4.0

### Minor Changes

- eeed3c7: 3D 场景相机支持 Brown-Conrady 与 Fisheye（Kannala-Brandt）光学畸变模型、像场圆裁切、暗角、确定性像素噪声及 CPU 射线渲染性能优化（#508）：

  - **`@mica-js/sdk`**：新增 `View3DCameraLens`、`View3DCameraFovAxis`、`View3DCameraLensModel` 类型定义与 `View3DCamera.lens` 字段，更新 `addCamera()` 校验规则（`fisheye` 支持 `fovDeg ∈ (5, 220)` 及多项式单调性校验）。
  - **`@mica-js/physics-mujoco`**：在编译期预计算双精度 Ray LUT（含 Brown-Conrady 保定向阻尼牛顿反解与 Kannala-Brandt 区间保护牛顿-二分反解）、暗角增益表与有效像场掩码；优化热循环为零分配求交、零分配纹理/胶带采样、帧级不变量外提与精确球-锥粗剔除；`snapshotSensorDebug` 保持无噪声隔离且 `world.reset()` 重置相机噪声流。
  - **`@mica-js/editor`**：适配 `createCameraFrustum` 的 `fovAxis` 与超广角/鱼眼视锥展示角钳制。

### Patch Changes

- Updated dependencies [eeed3c7]
- Updated dependencies [73aa1f9]
  - @mica-js/sdk@0.26.0
  - @mica-js/backend@0.2.3

## 0.3.2

### Patch Changes

- Updated dependencies [0b90e1f]
  - @mica-js/sdk@0.25.0
  - @mica-js/backend@0.2.2

## 0.3.1

### Patch Changes

- Updated dependencies [281879f]
  - @mica-js/document@0.11.1
  - @mica-js/backend@0.2.1
  - @mica-js/sdk@0.24.1

## 0.3.0

### Minor Changes

- 701a9d6: chore(release): minor bump via workflow

### Patch Changes

- Updated dependencies [701a9d6]
  - @mica-js/backend@0.2.0
  - @mica-js/core@0.9.0
  - @mica-js/document@0.11.0
  - @mica-js/sdk@0.24.0

## 0.2.0

### Minor Changes

- 784125b: 将机器级调试与 3D 工作台调试协议重构为器件内核级停驻语义（`pause(instanceId)` / `continue(instanceId)` / `reset(instanceId, { halt })`）：

  - 单个 MCU 命中硬件断点、暂停或单步时仅停驻对应器件内核，虚拟时间、其余器件、MuJoCo 物理与音频继续推进。
  - `@mica-js/physics-mujoco` 透传 `IScene3DDebugService` RPC，并在多分区电学协调器中按 `instanceId` 无死锁路由单步、断点、检查与芯片级复位。
  - `@mica-js/editor/scene-3d` 暴露 `workbench.debug`，并在对象树、三维视口包围盒与悬停浮层显示已暂停器件标记。

- 2ef84a0: 为 3D 工作台内置纯电气沙箱运行器（无 `physics` 时零加载 MuJoCo WASM）与按需懒加载 MuJoCo 联仿运行器，补齐 `accessProvider`、`deviceVersionPolicy`、`deviceStateProvider`、`saveDocument`、`warmup`、`wasmShards`、`simulationPacing`、`observability` 及启动性能统计；并将默认物理联仿 Worker 入口抽离至 `@mica-js/physics-mujoco`。

### Patch Changes

- Updated dependencies [784125b]
- Updated dependencies [b7382a1]
  - @mica-js/sdk@0.23.0
  - @mica-js/backend@0.1.1

## 0.1.2

### Patch Changes

- @mica-js/sdk@0.22.1

## 0.1.1

### Patch Changes

- Updated dependencies [c4f9b68]
  - @mica-js/sdk@0.22.0

## 0.1.0

### Minor Changes

- a5c2ad7: 支持为 2D 融合仿真和 3D MuJoCo 联合仿真设置虚拟时间上限。宿主可按当前文档为每轮仿真指定上限。工作台在临近上限时提示，到限后停止推进、保留结果并通知宿主。
- 2eea27a: 3D 联合仿真支持多电气分区并行执行。场景可通过 `physics.accuracy` 选择 `fast`（默认）或 `precise`。工作台和物理接口支持稳定拖拽、触屏按点施力与一键扶正。
- 2eea27a: 破坏性变更：移除 `disk` 属性的 `access` 字段。请从器件清单中删除该字段，将镜像引用改为 `{ mode: "deviceData", path }`，并由宿主提供读写接口。`format` 默认为 `raw`，设为 `fat32` 可管理盘内文件。工作台支持从资产库选择镜像和整盘导出 ZIP。

### Patch Changes

- Updated dependencies [a5c2ad7]
- Updated dependencies [2eea27a]
- Updated dependencies [2eea27a]
- Updated dependencies [2eea27a]
  - @mica-js/sdk@0.21.0
  - @mica-js/document@0.10.0

## 0.0.4

### Patch Changes

- 9aa3161: 发布 `@mica-js/document/scene-3d` 的物理配置解析与路径采样 API，并同步更新 3D 编辑器和 MuJoCo Worker 对文档包的精确依赖，修复消费端 ESM 导入及生产构建的缺失导出错误。
- Updated dependencies [9aa3161]
  - @mica-js/document@0.9.0
  - @mica-js/sdk@0.20.3

## 0.0.3

### Patch Changes

- @mica-js/sdk@0.20.2

## 0.0.2

### Patch Changes

- @mica-js/sdk@0.20.1
