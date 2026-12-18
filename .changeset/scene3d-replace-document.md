---
'@mica-js/editor': minor
---

为 `Scene3DWorkbench` 新增 `scene3d.replaceDocument` 命令，支持外部宿主在不销毁工作台实例的前提下原子替换场景文档、裁剪已移除实例的选中状态，并与人工编辑共享同一 Undo/Redo 栈及保存管线。
