# @mica-js/document

## 0.12.0

### Minor Changes

- ccce850: 3D 工作台俯视模式改用透视相机从正上方俯拍并移除正交相机；`Scene3DEditorCamera` 移除 `orthoHeightMm`，`top` 模式根据 `positionMm` 到 `targetMm` 的距离恢复缩放，旧文档中的 `orthoHeightMm` 按未知字段忽略。

## 0.11.1

### Patch Changes

- 281879f: 放宽 `@mica-js/document/fused` 与 `@mica-js/document/scene-3d` 解析器对未知字段的检查，统一忽略未知结构字段并在解析快照中略去（保留 `validateModelValue` 运行期载荷 `additionalProperties` 校验）。

## 0.11.0

### Minor Changes

- 701a9d6: chore(release): minor bump via workflow

### Patch Changes

- Updated dependencies [701a9d6]
  - @mica-js/core@0.9.0

## 0.10.0

### Minor Changes

- 2eea27a: 3D 联合仿真支持多电气分区并行执行。场景可通过 `physics.accuracy` 选择 `fast`（默认）或 `precise`。工作台和物理接口支持稳定拖拽、触屏按点施力与一键扶正。
- 2eea27a: 破坏性变更：移除 `disk` 属性的 `access` 字段。请从器件清单中删除该字段，将镜像引用改为 `{ mode: "deviceData", path }`，并由宿主提供读写接口。`format` 默认为 `raw`，设为 `fat32` 可管理盘内文件。工作台支持从资产库选择镜像和整盘导出 ZIP。

## 0.9.0

### Minor Changes

- 9aa3161: 发布 `@mica-js/document/scene-3d` 的物理配置解析与路径采样 API，并同步更新 3D 编辑器和 MuJoCo Worker 对文档包的精确依赖，修复消费端 ESM 导入及生产构建的缺失导出错误。

## 0.8.0

### Minor Changes

- 支持原生组合板器件（`model.kind: 'composite'`）、`pinLevelGuard` 融合跳过、多引脚 `wasmBridge` 与 Direct JIT 热循环优化。

  - `@mica-js/document` & `@mica-js/sdk`：新增 `ModelKind = 'device' | 'composite'`、`DeviceCompositeBoard`、组合板清单校验与宿主展平计划（`buildFlattenedBoardPlan`），并透传 `wasmShards` 运行时选项。
  - `@mica-js/simulator` & `@mica-js/compiler`：支持 `pinLevelGuard` 门控同步 reaction 跳过（`fusedEdgeSkips`）、`N >= 2` 引脚 switched net 与无源上/下拉网络的 `wasmBridge` 准入，以及 Direct polling loop 诱导计数折叠与 `HotLoops`/shard 降级优化。
  - `@mica-js/editor`：运行时与协议层透传 `wasmShards` 选项并修复严格类型检查。
  - `@mica-js/ddl`：修复 `PinDecl` 选项分支的 TypeScript 判别联合类型收窄。

## 0.7.0

### Minor Changes

- d56d435: 将 `DeviceDataReference.mode` 从 `device-data` 改为 `deviceData`，目录名同步为 `deviceData/`；不保留旧值兼容。

## 0.6.0

### Minor Changes

- f95b814: `disk` 属性改用文档同级 `device-data/` 镜像：`.sch` 引用为 `{ "mode": "device-data", "path": ... }`，运行时通过 `readDisk` / `writeDisk` 按路径读取与回写；编辑器属性面板从宿主的 `device-data` 提供者选择或导入镜像，并在仿真结束时等待原路径写回完成。原先的资产库 `mode: "asset"` 磁盘引用不再接受。
- a325ed7: 新增模块级 3D 场景文档入口，支持锁定器件包、保存根位姿、挂载到实例或刚体、逐触点接线及导线颜色，以及原子模板插入和撤销重做。

## 0.5.0

### Minor Changes

- e01a040: 支持器件 `disk` ROM 镜像属性。镜像按项目资产身份装载，仿真期间在内存中使用，读写镜像的变更由工作台在会话结束时保存至原项目文件。

## 0.4.0

### Minor Changes

- 51c4538: 提供器件注册表的兼容版本查询，并导出按 SemVer 范围和宿主 API 版本选择发行包的函数。

### Patch Changes

- Updated dependencies [51c4538]
  - @mica-js/core@0.8.0

## 0.3.0

### Minor Changes

- 99b33c1: 新增融合原理图工作台、统一器件包与程序资源 API，补齐编辑交互和实例音频，修复 Worker 热更新缓存。

## 0.2.0

### Minor Changes

- 8439e45: 对全部可发布包统一推进一个 minor 版本，用一次发布会话走完 `release.yml` 的 OIDC 信任发布流程。

  - 每个包各发布一个新版本，使 npm trusted publishing 在 11 个包上逐一完成校验；此前 `@mica-js/scene-3d` 因包名在 registry 中不存在而无法走 OIDC，首次版本由人工发布补位。
  - `@mica-js/simulator` 的 2.1.1 在改动前未进入 registry，本次随 minor 推进覆盖该版本。
  - 本 changeset 只做版本推进，不包含源码或行为变更。

### Patch Changes

- Updated dependencies [8439e45]
  - @mica-js/core@0.7.0

## 0.1.0

### Minor Changes

- New architecture for mica simulator and refactoring of editor package

### Patch Changes

- Updated dependencies
  - @mica-js/core@0.6.0
