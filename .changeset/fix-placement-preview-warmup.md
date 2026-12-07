---
'@mica-js/editor': patch
---

修复融合编辑器编辑态放置预览与后台预热问题：

- 修复同一编辑 runtime 内切换不同预览器件时报 `Missing geometry for __preview__`（#406）
- 将放置预览描述从仿真 worker 解耦，补齐 warmup 取消、编辑态安全释放与 `device.place` 预览超时保护，修复编辑态 warmup 后 `device.place` 永久挂起（#407）
