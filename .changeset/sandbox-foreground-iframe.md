---
'@mica-js/sandbox': patch
'@mica-js/editor': patch
---

让透明的 SandboxWorker 启动 iframe 参与工作台前台页面渲染，避免 Chromium 将承载仿真和显示 Worker 的进程降到后台，缩短 CT117E-M4 的冷启动耗时。
