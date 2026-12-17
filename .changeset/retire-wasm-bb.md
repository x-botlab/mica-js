---
'@mica-js/compiler': minor
'@mica-js/simulator': minor
'@mica-js/sdk': minor
---

退役 `wasm-bb`（WebAssembly 基本块多核 JIT）后端，收敛 Web 端轻量仿真管线（#504）：

- `@mica-js/compiler`：移除 `src/direct-jit/wasm-bb/` 及相关公开导出（保留 IEEE-754 浮点访存原语与既有 `wasmShards` 分片后端）。
- `@mica-js/simulator`：移除 `wasm-bb` 运行时、`BoardOptions.wasmBlockJit` / `BoardOptions.wasmBlockSelfLoop`、`JitOptions.wasmBlocks`、`JitWasmBlockProvider`、`JitWasmBlockCoreSpec`、`JitWasmBlockTranslateInput`、`WasmBasicBlockInput`、`WasmBasicBlockStep` 与 `BB_EXIT_TRAP_*` 常量。
- `@mica-js/sdk`：移除 `@mica-js/sdk/device` 中对应的 `wasm-bb` 公开类型与 `BB_EXIT_TRAP_*` 常量导出。
