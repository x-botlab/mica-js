# @mica-js/physics-mujoco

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
