---
'@mica-js/compiler': patch
'@mica-js/device-model': minor
'@mica-js/sdk': minor
'@mica-js/simulator': minor
---

降低 JIT 启动开销。通用 JIT 减少值分析和代码生成工作，Direct JIT 合并常量折叠与计数。器件可按需加载 JIT 辅助函数组，并通过 `finishDraft()` 在完成块 IR 融合后交由仿真器执行最终绑定校验。修复复用 Direct 函数体时访问已过期的借用翻译视图导致的启动失败。
