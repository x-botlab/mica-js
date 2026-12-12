---
'@mica-js/document': minor
'@mica-js/sdk': minor
'@mica-js/editor': minor
'@mica-js/physics-mujoco': minor
---

破坏性变更：移除 `disk` 属性的 `access` 字段。请从器件清单中删除该字段，将镜像引用改为 `{ mode: "deviceData", path }`，并由宿主提供读写接口。`format` 默认为 `raw`，设为 `fat32` 可管理盘内文件。工作台支持从资产库选择镜像和整盘导出 ZIP。
