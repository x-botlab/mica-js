---
'@mica-js/editor': minor
---

将 HTML 视图环境、资源属性视图、磁盘镜像、宿主 providers 与调试桥抽离到工作台共享层，3D 工作台不再依赖 2D 融合编辑器内部模块；新增 `@mica-js/editor/view-environment/*` 导出，原 `@mica-js/editor/fused/view-environment/*` 继续可用。
