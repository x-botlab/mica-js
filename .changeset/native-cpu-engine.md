---
'@mica-js/compiler': minor
'@mica-js/simulator': minor
'@mica-js/sdk': minor
---

新增与 ISA 无关的高性能原生 CPU 执行引擎与多核调度契约（RFC 0038：`attachCpu`、`createAddressSpace`、`createClockDomain`、`CpuDebugController`），包含 11-Pass CpuIR 优化框架、PGO Tier-2 与跨区 Wasm Table 链式调度；保持 `attachJit` 向后兼容并将 `BoardOptions.cpuQuantum` 标记为 `@deprecated`。
