---
'@mica-js/editor': patch
---

修复融合编辑器编辑态 warmup 在 JIT 器件上阻塞后切入运行态永久停在“正在准备…”的问题（#413）：

- 将编辑态 warmup 分片上限收窄至 `250 µs`（10 ms 拆分为 40 片），并在超时时标记为 `timed-out` 且记录 `runtime/warmup-timed-out` 告警诊断
- `setMode('run')` 在 250 ms 宽限内等待编辑态 warmup 退让；超时未响应时立即释放阻塞中的编辑态 worker 并新建干净的运行态 runtime
