# @mica-js/editor

## 0.24.0

### Minor Changes

- ccce850: 3D 工作台俯视模式改用透视相机从正上方俯拍并移除正交相机；`Scene3DEditorCamera` 移除 `orthoHeightMm`，`top` 模式根据 `positionMm` 到 `targetMm` 的距离恢复缩放，旧文档中的 `orthoHeightMm` 按未知字段忽略。
- 4c9686f: 3D 工作台放置器件与模板时默认使用世界坐标系，并支持放置预览表面吸附与自动挂载：固定基座类器件贴合到任意器件表面时自动挂载，动态根器件保持仅对齐位姿，按住 `Alt` 可跳过吸附自由放置。
- 32ea04e: 优化 3D 工作台接线交互：草稿导线复用单一松弛仿真与固定拓扑网格并按帧刷新，降低拖线时的帧率下降；线缆拾取增加包围盒粗筛并在导线遮挡触点时优先命中触点；同一触点上的多根导线改为从共享线头平滑分叉展开。

### Patch Changes

- Updated dependencies [ccce850]
  - @mica-js/document@0.12.0
  - @mica-js/backend@0.2.6
  - @mica-js/physics-mujoco@0.5.2
  - @mica-js/sdk@0.26.3
  - @mica-js/simulator@2.25.2
  - @mica-js/widget@0.7.2

## 0.23.2

### Patch Changes

- e453ab6: 修复 3D 节点绑定触控面拖动/释放投影使用绑定网格几何与 UV 范围并钳制 `(u, v)`，并按 RFC 0040 在回放相邻帧可见性变化或目标帧携带 `PHYSICS_BODY_FLAG_DISCONTINUOUS` 时直接采用目标帧位姿。
- Updated dependencies [e453ab6]
- Updated dependencies [5869098]
  - @mica-js/sdk@0.26.2
  - @mica-js/simulator@2.25.1
  - @mica-js/backend@0.2.5
  - @mica-js/physics-mujoco@0.5.1

## 0.23.1

### Patch Changes

- Updated dependencies
  - @mica-js/simulator@2.25.0
  - @mica-js/physics-mujoco@0.5.0
  - @mica-js/sdk@0.26.1
  - @mica-js/backend@0.2.4

## 0.23.0

### Minor Changes

- c15c4a1: 为 `Scene3DWorkbench` 新增 `scene3d.replaceDocument` 命令，支持外部宿主在不销毁工作台实例的前提下原子替换场景文档、裁剪已移除实例的选中状态，并与人工编辑共享同一 Undo/Redo 栈及保存管线。

### Patch Changes

- eeed3c7: 3D 场景相机支持 Brown-Conrady 与 Fisheye（Kannala-Brandt）光学畸变模型、像场圆裁切、暗角、确定性像素噪声及 CPU 射线渲染性能优化（#508）：

  - **`@mica-js/sdk`**：新增 `View3DCameraLens`、`View3DCameraFovAxis`、`View3DCameraLensModel` 类型定义与 `View3DCamera.lens` 字段，更新 `addCamera()` 校验规则（`fisheye` 支持 `fovDeg ∈ (5, 220)` 及多项式单调性校验）。
  - **`@mica-js/physics-mujoco`**：在编译期预计算双精度 Ray LUT（含 Brown-Conrady 保定向阻尼牛顿反解与 Kannala-Brandt 区间保护牛顿-二分反解）、暗角增益表与有效像场掩码；优化热循环为零分配求交、零分配纹理/胶带采样、帧级不变量外提与精确球-锥粗剔除；`snapshotSensorDebug` 保持无噪声隔离且 `world.reset()` 重置相机噪声流。
  - **`@mica-js/editor`**：适配 `createCameraFrustum` 的 `fovAxis` 与超广角/鱼眼视锥展示角钳制。

- Updated dependencies [eeed3c7]
- Updated dependencies [73aa1f9]
  - @mica-js/sdk@0.26.0
  - @mica-js/physics-mujoco@0.4.0
  - @mica-js/simulator@2.24.0
  - @mica-js/backend@0.2.3

## 0.22.3

### Patch Changes

- Updated dependencies [0b90e1f]
  - @mica-js/simulator@2.23.0
  - @mica-js/sdk@0.25.0
  - @mica-js/backend@0.2.2
  - @mica-js/physics-mujoco@0.3.2

## 0.22.2

### Patch Changes

- Updated dependencies [281879f]
  - @mica-js/document@0.11.1
  - @mica-js/backend@0.2.1
  - @mica-js/physics-mujoco@0.3.1
  - @mica-js/sdk@0.24.1
  - @mica-js/simulator@2.22.1
  - @mica-js/widget@0.7.1

## 0.22.1

### Patch Changes

- ded4b11: feat(editor): add `chrome` options (`simulationControls`, `replayTimeline`, `stats`) to `Scene3DWorkbenchOptions` for custom workbench hosts

## 0.22.0

### Minor Changes

- 701a9d6: chore(release): minor bump via workflow

### Patch Changes

- Updated dependencies [701a9d6]
  - @mica-js/backend@0.2.0
  - @mica-js/core@0.9.0
  - @mica-js/document@0.11.0
  - @mica-js/physics-mujoco@0.3.0
  - @mica-js/sandbox@0.6.0
  - @mica-js/sdk@0.24.0
  - @mica-js/simulator@2.22.0
  - @mica-js/widget@0.7.0

## 0.21.0

### Minor Changes

- 784125b: 将机器级调试与 3D 工作台调试协议重构为器件内核级停驻语义（`pause(instanceId)` / `continue(instanceId)` / `reset(instanceId, { halt })`）：

  - 单个 MCU 命中硬件断点、暂停或单步时仅停驻对应器件内核，虚拟时间、其余器件、MuJoCo 物理与音频继续推进。
  - `@mica-js/physics-mujoco` 透传 `IScene3DDebugService` RPC，并在多分区电学协调器中按 `instanceId` 无死锁路由单步、断点、检查与芯片级复位。
  - `@mica-js/editor/scene-3d` 暴露 `workbench.debug`，并在对象树、三维视口包围盒与悬停浮层显示已暂停器件标记。

- 2ef84a0: 为 3D 工作台内置纯电气沙箱运行器（无 `physics` 时零加载 MuJoCo WASM）与按需懒加载 MuJoCo 联仿运行器，补齐 `accessProvider`、`deviceVersionPolicy`、`deviceStateProvider`、`saveDocument`、`warmup`、`wasmShards`、`simulationPacing`、`observability` 及启动性能统计；并将默认物理联仿 Worker 入口抽离至 `@mica-js/physics-mujoco`。
- 61df54f: 将 `@mica-js/editor/scene-3d` 确立为推荐主力工作台入口并更新文档，同时将 `@mica-js/editor/fused` 与旧根入口（`createSchematicEditor`、`createCanvasEditor`）标记为 `@deprecated` 并冻结演进。
- a348f48: 升级 3D 工作台视口稳定性、正交 2D 俯视与高频批量编辑体验（#469）：

  - 新增渲染质量档位（`renderQuality?: 'high' | 'balanced' | 'low'`）与 WebGL 上下文丢失/恢复护栏（`webglcontextlost` / `webglcontextrestored`）。
  - 俯视图 `'top'` 升级为真正的 `OrthographicCamera`，锁定轨道旋转并贴合水平地面平面，支持与透视视图双向无缝同步焦点与缩放。
  - 补齐拖框多选（含 Shift 追加与多选高亮）、子树复制/粘贴/复制副本（含内部 `mounts` 与内部导线 UUID 重映射及 `Ctrl/Cmd+C/V/D`）、`scene3d.removeProperty` 与多选批量 Y 轴旋转（`scene3d.rotateSelection`），全部支持单次 Undo/Redo。

- b2e2773: 将 HTML 视图环境、资源属性视图、磁盘镜像、宿主 providers 与调试桥抽离到工作台共享层，3D 工作台不再依赖 2D 融合编辑器内部模块；新增 `@mica-js/editor/view-environment/*` 导出，原 `@mica-js/editor/fused/view-environment/*` 继续可用。

### Patch Changes

- Updated dependencies [784125b]
- Updated dependencies [2ef84a0]
- Updated dependencies [b7382a1]
  - @mica-js/simulator@2.21.0
  - @mica-js/sdk@0.23.0
  - @mica-js/physics-mujoco@0.2.0
  - @mica-js/backend@0.1.1

## 0.20.2

### Patch Changes

- @mica-js/simulator@2.20.1
  - @mica-js/sdk@0.22.1

## 0.20.1

### Patch Changes

- Updated dependencies [c4f9b68]
  - @mica-js/simulator@2.20.0
  - @mica-js/sdk@0.22.0

## 0.20.0

### Minor Changes

- a5c2ad7: 支持为 2D 融合仿真和 3D MuJoCo 联合仿真设置虚拟时间上限。宿主可按当前文档为每轮仿真指定上限。工作台在临近上限时提示，到限后停止推进、保留结果并通知宿主。
- 2eea27a: 3D 联合仿真支持多电气分区并行执行。场景可通过 `physics.accuracy` 选择 `fast`（默认）或 `precise`。工作台和物理接口支持稳定拖拽、触屏按点施力与一键扶正。
- 2eea27a: 2D 和 3D 工作台新增情境操作指南与动画演示。3D 工作台支持导出 WebP 场景封面，新增星云天空盒、无限工程网格、毛玻璃浮层和仿真切换动画。优化窄屏工具栏、移动端面板和属性编辑，修复近距离导航变慢的问题，并在跟随模式下禁用编辑工具。
- 2eea27a: 破坏性变更：移除 `disk` 属性的 `access` 字段。请从器件清单中删除该字段，将镜像引用改为 `{ mode: "deviceData", path }`，并由宿主提供读写接口。`format` 默认为 `raw`，设为 `fat32` 可管理盘内文件。工作台支持从资产库选择镜像和整盘导出 ZIP。

### Patch Changes

- Updated dependencies [a5c2ad7]
- Updated dependencies [2eea27a]
- Updated dependencies [2eea27a]
- Updated dependencies [2eea27a]
- Updated dependencies [2eea27a]
- Updated dependencies [2eea27a]
  - @mica-js/sdk@0.21.0
  - @mica-js/document@0.10.0
  - @mica-js/simulator@2.19.4
  - @mica-js/widget@0.6.6

## 0.19.3

### Patch Changes

- 9aa3161: 发布 `@mica-js/document/scene-3d` 的物理配置解析与路径采样 API，并同步更新 3D 编辑器和 MuJoCo Worker 对文档包的精确依赖，修复消费端 ESM 导入及生产构建的缺失导出错误。
- Updated dependencies [9aa3161]
  - @mica-js/document@0.9.0
  - @mica-js/sdk@0.20.3
  - @mica-js/simulator@2.19.3
  - @mica-js/widget@0.6.5

## 0.19.2

### Patch Changes

- Updated dependencies [dded17c]
  - @mica-js/simulator@2.19.2
  - @mica-js/sdk@0.20.2

## 0.19.1

### Patch Changes

- Updated dependencies [8a1eb39]
  - @mica-js/simulator@2.19.1
  - @mica-js/sdk@0.20.1

## 0.19.0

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
  - @mica-js/sdk@0.20.0
  - @mica-js/widget@0.6.4

## 0.18.4

### Patch Changes

- Updated dependencies
  - @mica-js/simulator@2.18.1
  - @mica-js/sdk@0.19.2

## 0.18.3

### Patch Changes

- 4a521fa: 放置带有读写 `disk` 属性的器件时自动在 `deviceData/` 生成 `0xFF` 填充的初始镜像，并将属性面板改为仅支持覆写镜像与查看路径。
- Updated dependencies
  - @mica-js/simulator@2.18.0
  - @mica-js/sdk@0.19.1

## 0.18.2

### Patch Changes

- 59895db: 修复融合编辑器编辑态 warmup 在 JIT 器件上阻塞后切入运行态永久停在“正在准备…”的问题（#413）：

  - 将编辑态 warmup 分片上限收窄至 `250 µs`（10 ms 拆分为 40 片），并在超时时标记为 `timed-out` 且记录 `runtime/warmup-timed-out` 告警诊断
  - `setMode('run')` 在 250 ms 宽限内等待编辑态 warmup 退让；超时未响应时立即释放阻塞中的编辑态 worker 并新建干净的运行态 runtime

## 0.18.1

### Patch Changes

- 9ad357b: 修复融合编辑器编辑态放置预览与后台预热问题：

  - 修复同一编辑 runtime 内切换不同预览器件时报 `Missing geometry for __preview__`（#406）
  - 将放置预览描述从仿真 worker 解耦，补齐 warmup 取消、编辑态安全释放与 `device.place` 预览超时保护，修复编辑态 warmup 后 `device.place` 永久挂起（#407）

## 0.18.0

### Minor Changes

- d56d435: 将 `DeviceDataReference.mode` 从 `device-data` 改为 `deviceData`，目录名同步为 `deviceData/`；不保留旧值兼容。

### Patch Changes

- Updated dependencies [d56d435]
  - @mica-js/document@0.7.0
  - @mica-js/sdk@0.19.0
  - @mica-js/simulator@2.17.2
  - @mica-js/widget@0.6.3

## 0.17.0

### Minor Changes

- f95b814: `disk` 属性改用文档同级 `device-data/` 镜像：`.sch` 引用为 `{ "mode": "device-data", "path": ... }`，运行时通过 `readDisk` / `writeDisk` 按路径读取与回写；编辑器属性面板从宿主的 `device-data` 提供者选择或导入镜像，并在仿真结束时等待原路径写回完成。原先的资产库 `mode: "asset"` 磁盘引用不再接受。

### Patch Changes

- Updated dependencies [f95b814]
- Updated dependencies [a325ed7]
  - @mica-js/document@0.6.0
  - @mica-js/sdk@0.18.0
  - @mica-js/simulator@2.17.1
  - @mica-js/widget@0.6.2

## 0.16.3

### Patch Changes

- Updated dependencies [3fc9776]
  - @mica-js/simulator@2.17.0
  - @mica-js/sdk@0.17.2

## 0.16.2

### Patch Changes

- Updated dependencies [adfb8d2]
- Updated dependencies [adfb8d2]
  - @mica-js/simulator@2.16.4
  - @mica-js/sdk@0.17.1

## 0.16.1

### Patch Changes

- fb99dce: 删除导线时同步清理未被引用的端点，撤销与重做同时恢复导线和端点。

## 0.16.0

### Minor Changes

- e01a040: 支持器件 `disk` ROM 镜像属性。镜像按项目资产身份装载，仿真期间在内存中使用，读写镜像的变更由工作台在会话结束时保存至原项目文件。

### Patch Changes

- Updated dependencies [e01a040]
  - @mica-js/document@0.5.0
  - @mica-js/sdk@0.17.0
  - @mica-js/simulator@2.16.3
  - @mica-js/widget@0.6.1

## 0.15.1

### Patch Changes

- 51c4538: 发布时使用提供兼容器件版本解析与日志转发的 SDK、文档、内核和 Widget 版本，使融合工作台能直接从 npm 安装并启动。
- Updated dependencies [51c4538]
- Updated dependencies [51c4538]
  - @mica-js/document@0.4.0
  - @mica-js/sdk@0.16.0
  - @mica-js/core@0.8.0
  - @mica-js/widget@0.6.0
  - @mica-js/simulator@2.16.2

## 0.15.0

### Minor Changes

- 3ea6921: 融合工作台将诊断集中在「问题」面板，支持定位器件和展开技术详情。宿主可通过 `onDidFailOperation` 自行决定如何通知用户界面操作失败。

### Patch Changes

- 353a4c1: 浮动器件视图的标题栏只提供停靠。包资源 Service Worker 重启后，串口助手和 EEPROM 视图保留页面与模型订阅，并可继续加载资源。

## 0.14.0

### Minor Changes

- fae4142: 融合工作台可通过 `deviceStateProvider` 恢复和保存器件的二进制运行数据。SDK 支持仅作用于仿真会话的二进制属性覆盖。

### Patch Changes

- Updated dependencies [fae4142]
  - @mica-js/sdk@0.15.0

## 0.13.0

### Minor Changes

- 526dc74: 属性面板直传文件，画布左下角显示仿真速度。

  - 图片、二进制、固件与程序属性支持「上传文件…」菜单和拖拽文件：整行属性字段都是投放热区，文件进入属性面板时所有资源行显示虚框，指针所在行给出「松开以上传文件」或「松开以替换当前文件」。已有绑定时菜单入口显示「上传并替换…」，未绑定时显示「未设置 · 可拖入文件」。
  - `IAssetProvider` 新增可选的 `upload`，接收文件名、字节、目标属性的位号与名称，以及可以原位替换的资产身份；宿主决定命名与替换规则，未实现 `upload` 时只保留资产库与包资源入口。
  - 上传沿用属性校验与文档事务：请求期间属性被改动时丢弃结果，异步返回不会写到其他器件上。
  - 运行中在画布左下角显示 `<仪表盘图标> xx%`：最近一秒仿真时间相对现实时间的比例，每 500 毫秒刷新；启动中显示 `—%`，暂停显示「已暂停」，回到编辑模式后隐藏。

## 0.12.0

### Minor Changes

- 25293e8: 融合编辑器按宿主给出的产物指纹作废缓存的程序产物。

  模拟 guest 里的程序产物原本按「器件 + 属性 + 加载方式 + 工程 ID」缓存到运行时结束，而工作台在停止与运行之间复用同一个运行时。代码工程在编辑态重新编译并发布固件后，下一次运行仍然用旧字节：只有刷新页面或改动原理图文档才会重新解析。

  - `ProgramArtifact` 新增可选的 `fingerprint`：宿主给产物一个身份（例如字节的 SHA-256），内容变了就必须变。
  - `ProgramProjectProvider` 新增可选的 `onDidChange`：宿主在发布新产物后通知运行时，并带上新指纹。运行时丢弃对应工程的缓存；指纹与缓存一致时保持不动。
  - 宿主没有提供 `onDidChange` 时，运行时退回「每次进入运行前作废一次缓存」，保证重新编译后的固件总能进仿真。

  同一次运行里的表现快照与模型快照仍共用同一份字节，编辑态的多次准备也不重复解析。

### Patch Changes

- Updated dependencies [25293e8]
  - @mica-js/sdk@0.14.0

## 0.11.1

### Patch Changes

- 8c43c74: 让透明的 SandboxWorker 启动 iframe 参与工作台前台页面渲染，避免 Chromium 将承载仿真和显示 Worker 的进程降到后台，缩短 CT117E-M4 的冷启动耗时。
- Updated dependencies [8c43c74]
  - @mica-js/sandbox@0.5.2
  - @mica-js/simulator@2.16.1
  - @mica-js/widget@0.5.1
  - @mica-js/sdk@0.13.1

## 0.11.0

### Minor Changes

- 7426c04: 运行会话在首个固定步落地前先确认启动。

  首个固定步把复位后的整段启动路径翻译成 JS，在真实固件上需要数秒。此前后端要等这一步完成才回复 `resume`，宿主一直停在准备界面；现在 `resume` 一确认就返回，运行状态先报 `starting`，首步落地后转为 `running`。融合工作台据此提前结束准备界面并显示「仿真启动中…」。

  长步长的首个固定步被切成若干片，片间回到事件循环，启动期间的停止请求能在切片之间生效。为此 `HeadlessRuntime.step` 新增可选的 `by` 参数，用于推进一个固定步的一部分；各片之和必须正好是一个固定步。短步长不切片。

  融合工作台停止时不再回收运行时：文档没变时，沙箱线程、已校验的器件包、已求值的器件模块和 JIT 已生成的代码都留到下一次运行继续用。仿真 guest 也按发布身份缓存校验结果与模块命名空间，同一 realm 里重复装配不再重新校验或重新解析整份器件包。

  编辑态稳定后，融合工作台会在后台预热启动路径：用一个临时会话把首个固定步（即整段启动路径的翻译）跑掉再释放，真实的运行随后只需重建模型。预热不发出状态与模型事件，用户看不到它；点运行会立即取消尚未完成的预热，已翻译的代码仍留在缓存里。新增 `IWorkbenchOptions.warmup`（默认开启）用于关闭该行为，浏览器报告省流量或蜂窝网络时也会跳过。

### Patch Changes

- Updated dependencies [7426c04]
  - @mica-js/sdk@0.13.0

## 0.10.0

### Minor Changes

- dc3836e: 融合工作台新增 1× 实时调度：`IWorkbenchOptions.simulationPacing` 默认按墙钟时间推进仿真，可用 `unlimited` 恢复无限制推进。

## 0.9.4

### Patch Changes

- Updated dependencies [678ced6]
  - @mica-js/simulator@2.16.0
  - @mica-js/sdk@0.12.0

## 0.9.3

### Patch Changes

- Updated dependencies [dbe3937]
  - @mica-js/sdk@0.11.0
  - @mica-js/simulator@2.15.0

## 0.9.2

### Patch Changes

- Updated dependencies [8ef9f9b]
- Updated dependencies [31e2b19]
  - @mica-js/sdk@0.10.0
  - @mica-js/simulator@2.14.0

## 0.9.1

### Patch Changes

- Updated dependencies [1153f68]
  - @mica-js/sdk@0.9.0
  - @mica-js/simulator@2.13.0

## 0.9.0

### Minor Changes

- f6f2f96: 工作台运行态主按钮改为「停止」，点击后结束仿真并返回编辑；原来的「复位」按钮改为「重启」，从捕获的字节重建运行时并继续运行。新增 `simulation.restart` 命令。

## 0.8.4

### Patch Changes

- Updated dependencies [0573e1b]
  - @mica-js/simulator@2.12.0
  - @mica-js/sdk@0.8.0

## 0.8.3

### Patch Changes

- 60d29b7: Simplify workbench simulation controls with run, pause, continue, and reset actions.

## 0.8.2

### Patch Changes

- 161a982: Render an initial overlay frame for static views after preparing or resetting a fused runtime.

## 0.8.1

### Patch Changes

- @mica-js/simulator@2.11.1
  - @mica-js/sdk@0.7.1

## 0.8.0

### Minor Changes

- 794f541: Add opt-in scheduler-bounded batch execution for device processes and JIT loops.

  - `@mica-js/compiler`: prove process and JIT loop batch plans from validated IR, including the process loop-to-resume-block mapping consumed by the simulator.
  - `@mica-js/simulator`: add `BoardOptions.batchExecution` (default `false`), `DeviceContext.registerProcessBatch` with `ProcessBatchRegistration`, and `JitTranslateInput.markBatchLoop` with `JitBatchMark`. Prepared simulation loads validate the scalar switch, forward it to the board and keep it across reset.
  - `@mica-js/sdk`: re-export the batch declaration types from the device entry and accept the forwarded `batchExecution` switch in `HeadlessRuntimeOptions`. Fused `ModelBinding` forwards `registerProcessBatch` to the simulator context, and a rejected option keeps preparation and the active session untouched.
  - `@mica-js/editor`: carry `batchExecution` through the canvas simulation configuration and the fused runtime load request so the typed RPC guest creates and rebuilds boards with the captured switch.

### Patch Changes

- Updated dependencies [794f541]
  - @mica-js/simulator@2.11.0
  - @mica-js/sdk@0.7.0

## 0.7.6

### Patch Changes

- Updated dependencies [37fb24a]
  - @mica-js/simulator@2.10.0
  - @mica-js/sdk@0.6.5

## 0.7.5

### Patch Changes

- Updated dependencies [7fb9015]
  - @mica-js/simulator@2.9.0
  - @mica-js/sdk@0.6.4

## 0.7.4

### Patch Changes

- Updated dependencies [8710632]
  - @mica-js/simulator@2.8.0
  - @mica-js/sdk@0.6.3

## 0.7.3

### Patch Changes

- @mica-js/sdk@0.6.2
  - @mica-js/simulator@2.7.1

## 0.7.2

### Patch Changes

- Updated dependencies [7640ca1]
  - @mica-js/simulator@2.7.0
  - @mica-js/sdk@0.6.1

## 0.7.1

### Patch Changes

- Updated dependencies [c138283]
- Updated dependencies [7109908]
  - @mica-js/sdk@0.6.0

## 0.7.0

### Minor Changes

- 42ac451: 融合工作台新增可选的 `measure` 回调，宿主可为每个实例指定覆盖层尺寸，让使用毫米几何的板卡有合适的显示密度；未传回调时保持原默认尺寸。

### Patch Changes

- Updated dependencies [42ac451]
- Updated dependencies [42ac451]
  - @mica-js/sdk@0.5.0
  - @mica-js/simulator@2.6.0

## 0.6.0

### Minor Changes

- 61639d9: 融合工作台新建电源符号默认接入 `VCC` 网络，电压为 `3.3 V`，放置预览使用同一默认值。双击电源符号或其网名、接地符号和普通网标会打开对应的属性面板。

  宿主可用 `simulation.pause` 和 `simulation.resume` 在同一运行会话中暂停和继续仿真，并通过 `simulationStatus` 观察状态。工作台界面不新增控件。底层融合运行时的 `pause()` 现在返回 Promise，可等待仿真端确认。

## 0.5.1

### Patch Changes

- 408a624: 修复融合工作台工具栏「更多」下拉菜单出现在工具栏左端的问题，菜单改为在「更多」按钮下方右对齐展开。

## 0.5.0

### Minor Changes

- 08e2836: 修复融合工作台拖动独立网标时连接点不动，接线改为只在端子锚点启动；属性面板可查看并修改电源端、接地端、网标与电压参考的角度、电压和网名。

## 0.4.1

### Patch Changes

- @mica-js/simulator@2.5.2
  - @mica-js/sdk@0.4.1

## 0.4.0

### Minor Changes

- 99b33c1: 新增融合原理图工作台、统一器件包与程序资源 API，补齐编辑交互和实例音频，修复 Worker 热更新缓存。

### Patch Changes

- Updated dependencies [99b33c1]
  - @mica-js/document@0.3.0
  - @mica-js/sdk@0.4.0
  - @mica-js/widget@0.5.0
  - @mica-js/sandbox@0.5.1
  - @mica-js/simulator@2.5.1

## 0.3.3

### Patch Changes

- Updated dependencies [2aed0c3]
  - @mica-js/simulator@2.5.0
  - @mica-js/sdk@0.3.3

## 0.3.2

### Patch Changes

- Updated dependencies [e85b884]
- Updated dependencies [179d367]
  - @mica-js/sdk@0.3.2
  - @mica-js/simulator@2.4.0

## 0.3.1

### Patch Changes

- Updated dependencies [5dbada1]
  - @mica-js/simulator@2.3.0
  - @mica-js/sdk@0.3.1

## 0.3.0

### Minor Changes

- 8439e45: 对全部可发布包统一推进一个 minor 版本，用一次发布会话走完 `release.yml` 的 OIDC 信任发布流程。

  - 每个包各发布一个新版本，使 npm trusted publishing 在 11 个包上逐一完成校验；此前 `@mica-js/scene-3d` 因包名在 registry 中不存在而无法走 OIDC，首次版本由人工发布补位。
  - `@mica-js/simulator` 的 2.1.1 在改动前未进入 registry，本次随 minor 推进覆盖该版本。
  - 本 changeset 只做版本推进，不包含源码或行为变更。

### Patch Changes

- Updated dependencies [8439e45]
  - @mica-js/core@0.7.0
  - @mica-js/document@0.2.0
  - @mica-js/sdk@0.3.0
  - @mica-js/simulator@2.2.0
  - @mica-js/widget@0.4.0

## 0.2.1

### Patch Changes

- Updated dependencies [a935edb]
  - @mica-js/simulator@2.1.1
  - @mica-js/sdk@0.2.2

## 0.2.0

### Minor Changes

- abf4169: Add editor-owned canvas audio playback with user-gesture unlocking, simulation pause/resume integration, and automatic AudioContext cleanup. Preserve audio suspension requested before the first widget mounts.

  Make the canvas simulation step configurable through `stepMs`, defaulting to 20 ms. Schedule frames against fixed deadlines and skip missed slots without overlapping or accumulating simulation work.

### Patch Changes

- Updated dependencies [abf4169]
  - @mica-js/widget@0.3.1
  - @mica-js/sdk@0.2.1

## 0.1.0

### Minor Changes

- New architecture for mica simulator and refactoring of editor package

### Patch Changes

- Updated dependencies
  - @mica-js/core@0.6.0
  - @mica-js/document@0.1.0
  - @mica-js/sdk@0.2.0
  - @mica-js/simulator@2.1.0
  - @mica-js/widget@0.3.0
