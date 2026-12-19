---
'@mica-js/editor': minor
'@mica-js/document': minor
---

3D 工作台俯视模式改用透视相机从正上方俯拍并移除正交相机；`Scene3DEditorCamera` 移除 `orthoHeightMm`，`top` 模式根据 `positionMm` 到 `targetMm` 的距离恢复缩放，旧文档中的 `orthoHeightMm` 按未知字段忽略。
