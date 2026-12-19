# @mica-js/widget

## 0.7.2

### Patch Changes

- Updated dependencies [ccce850]
  - @mica-js/document@0.12.0

## 0.7.1

### Patch Changes

- Updated dependencies [281879f]
  - @mica-js/document@0.11.1

## 0.7.0

### Minor Changes

- 701a9d6: chore(release): minor bump via workflow

### Patch Changes

- Updated dependencies [701a9d6]
  - @mica-js/core@0.9.0
  - @mica-js/document@0.11.0
  - @mica-js/sandbox@0.6.0

## 0.6.6

### Patch Changes

- Updated dependencies [2eea27a]
- Updated dependencies [2eea27a]
  - @mica-js/document@0.10.0

## 0.6.5

### Patch Changes

- Updated dependencies [9aa3161]
  - @mica-js/document@0.9.0

## 0.6.4

### Patch Changes

- Updated dependencies
  - @mica-js/document@0.8.0

## 0.6.3

### Patch Changes

- Updated dependencies [d56d435]
  - @mica-js/document@0.7.0

## 0.6.2

### Patch Changes

- Updated dependencies [f95b814]
- Updated dependencies [a325ed7]
  - @mica-js/document@0.6.0

## 0.6.1

### Patch Changes

- Updated dependencies [e01a040]
  - @mica-js/document@0.5.0

## 0.6.0

### Minor Changes

- 51c4538: 日志记录支持运行上下文与结构化字段，Widget 宿主可通过指定的 logger 接收 guest 日志。

### Patch Changes

- Updated dependencies [51c4538]
- Updated dependencies [51c4538]
  - @mica-js/document@0.4.0
  - @mica-js/core@0.8.0

## 0.5.1

### Patch Changes

- Updated dependencies [8c43c74]
  - @mica-js/sandbox@0.5.2

## 0.5.0

### Minor Changes

- 99b33c1: 新增融合原理图工作台、统一器件包与程序资源 API，补齐编辑交互和实例音频，修复 Worker 热更新缓存。

### Patch Changes

- Updated dependencies [99b33c1]
  - @mica-js/document@0.3.0
  - @mica-js/sandbox@0.5.1

## 0.4.0

### Minor Changes

- 8439e45: 对全部可发布包统一推进一个 minor 版本，用一次发布会话走完 `release.yml` 的 OIDC 信任发布流程。

  - 每个包各发布一个新版本，使 npm trusted publishing 在 11 个包上逐一完成校验；此前 `@mica-js/scene-3d` 因包名在 registry 中不存在而无法走 OIDC，首次版本由人工发布补位。
  - `@mica-js/simulator` 的 2.1.1 在改动前未进入 registry，本次随 minor 推进覆盖该版本。
  - 本 changeset 只做版本推进，不包含源码或行为变更。

### Patch Changes

- Updated dependencies [8439e45]
  - @mica-js/core@0.7.0
  - @mica-js/document@0.2.0
  - @mica-js/sandbox@0.5.0

## 0.3.1

### Patch Changes

- abf4169: Add editor-owned canvas audio playback with user-gesture unlocking, simulation pause/resume integration, and automatic AudioContext cleanup. Preserve audio suspension requested before the first widget mounts.

  Make the canvas simulation step configurable through `stepMs`, defaulting to 20 ms. Schedule frames against fixed deadlines and skip missed slots without overlapping or accumulating simulation work.

## 0.3.0

### Minor Changes

- New architecture for mica simulator and refactoring of editor package

### Patch Changes

- Updated dependencies
  - @mica-js/core@0.6.0
  - @mica-js/document@0.1.0
  - @mica-js/sandbox@0.4.0

## 0.2.3

### Patch Changes

- Updated dependencies [8e5870b]
  - @mica-js/simulator@2.0.0

## 0.2.2

### Patch Changes

- Updated dependencies [0aca467]
  - @mica-js/simulator@1.0.0

## 0.2.1

### Patch Changes

- Updated dependencies [368414f]
- Updated dependencies [c206942]
- Updated dependencies [c206942]
  - @mica-js/core@0.5.0
  - @mica-js/simulator@0.4.0

## 0.2.0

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
  - @mica-js/sandbox@0.3.0
  - @mica-js/simulator@0.3.0

## 0.1.1

### Patch Changes

- Updated dependencies [dea8509]
  - @mica-js/core@0.3.0

## 0.1.0

### Minor Changes

- 9ea9858: 新增 `@mica-js/widget`：Widget 定义、`WidgetProvider` 接口、静态 provider 与包加载（含路径校验、内容哈希、缓存）。`@mica-js/core/canvas` 增补 `PAYLOAD_TYPES`、`parsePayloadType`、`isAssignable` 与 `PayloadType` 导出，供 widget 端口类型校验复用。
- 1a53efa: `WidgetHost` 接管 canvas 文档与实例协调（#118）：新增 `getDocument()`、`loadDocument(document)`、`applyCommand(command)`、`onDocumentChange(listener)` 与 `WidgetHostOptions.catalog`，宿主只声明 `.cnv` 文档与命令，按 id 比对文档后挂载、卸载、改尺寸、改属性并重排层顺序。`loadDocument` 只接收解析好的 `CanvasDocument`，文本由调用方先用 `parseCanvas` 解析（宿主仍会重新校验，坏文档抛同类 `SchematicError`）。`applyCommand` 同步提交快照与广播、协调在后台串行执行且不回滚文档；`loadDocument` 等首批实例挂载完成后 resolve。两条入口都会跑 `validateCanvasBindings`（未提供 catalog 时跳过引用校验），error 级诊断抛 `SchematicError` 且不改变任何状态。`WidgetLayers` 顺序即 `document.widgets` 顺序，`set-z` 只重排并新增 `{ type: 'reordered' }` 通知，不重新挂载。当前快照与图层存储统一通过 `getDocument()` / `getLayers()` 读取，接口上不再暴露 `document` / `layers` 字段。

  `mount` / `unmount` / `update` / `setProperties` 从公开接口移除并降为内部实现，`WidgetMountSpec` 与 `WidgetSize` 不再导出；实例级协调改由文档驱动，`WidgetMountCancelledError` 的清理语义（同步预留 id、释放 guest 会话、不产生诊断）保持不变。

- 03577fe: 新增 `WidgetHost.reset()`（#101）：丢弃全部实例、同步清空 `layers` 后，按当前文档在**同一条**协调队列里重新 `mount`，让 widget 回到初始状态。每次挂载都会重新调用工厂（新闭包、新画布、新订阅、初始 props），promise 在全部实例重新挂载后 resolve；`props` / `assets` 重新合并与预取。重置与其它协调共用一条队列，不会与进行中的挂载交错；失败只上报 `widget/runtime-failed`，不 reject。

  **重置不重新求值模块**：guest 保留已求值的工厂与定义，`load` 对同一 widget 幂等，因此不会再次 `import`。这与 #2 的约定一致——模块顶层只放共享常量与纯函数，实例状态全部放在工厂闭包内；顶层若有状态属于 widget 自身 bug，运行时不为它兜底。guest 新增 `reset-runtime` 方法，只卸载 session（释放画布、清订阅、丢弃工厂实例），不终止 guest，也不清模块缓存。

  资源属性（`{ src, mode }`）发生变化时改为**重挂载**该实例：字节只在挂载时预取，`set-properties` 不携带资源，若只推属性 guest 会在 `api.assets.readBinary` 上拿到「未预取」。没有新资源时属性变化仍只发 `set-properties`，不打断实例。

- 3c5fd48: 新增 `WidgetHost` 与 guest 运行时（#98）：单个 `@mica-js/sandbox` 承载全部 widget 实例，widget 代码经 `load` 注入、在 guest 内以 blob URL + `import()` 求值；每实例一块 `OffscreenCanvas`，按 `dpr` 缩放并以 `widget:frame` 事件转移 `ImageBitmap`；`invalidate()` 在同一 tick 内合并为一帧。宿主侧提供惰性启动、实例生命周期、`WidgetLayers` 位图缓存（新帧关闭旧帧）与 `WidgetDiagnostic` 上报，失败被限制在单个实例内。`instanceId` 在 `mount()` 入口同步预留，并发挂载同一 id 只启动一次；挂载期间被 `unmount()` 的实例以 `WidgetMountCancelledError` reject 并清理 guest 会话。
- e62fa7d: `WidgetHostOptions.simulation`（`WidgetHostSimulation`）把宿主接到仿真上：`onPublish` 给出的 `target` 与实例 `bindings` 里的端点相同时，宿主向对应端口 `deliver(payload, simTime)`，一个端点绑了多个实例就逐个投递；widget 发布的端口有绑定则调用 `simulation.deliver(binding, payload)`，未绑定的端口仍只在宿主侧走 `onPublish`。转发失败上报 `widget/deliver-failed`，不影响 `onPublish` 派发；`dispose()` 退订。接口只有 `onPublish` / `deliver` 两个同步方法，`DeviceSimExecutor`（`@mica-js/simulator`）结构上直接满足，宿主与仿真跑在同一个 JS 线程。

### Patch Changes

- Updated dependencies [9ea9858]
- Updated dependencies [f6c9dac]
- Updated dependencies [d699e7f]
- Updated dependencies [c5b688e]
- Updated dependencies [645e731]
  - @mica-js/core@0.2.0
