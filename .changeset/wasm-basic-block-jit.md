---
'@mica-js/compiler': minor
'@mica-js/ddl': minor
'@mica-js/device-model': minor
'@mica-js/sdk': minor
'@mica-js/simulator': minor
---

实现 WebAssembly 基本块多核 JIT 与 IEEE-754 浮点访存原语（#473、#480）：

- `@mica-js/device-model`、`@mica-js/compiler`、`@mica-js/ddl`、`@mica-js/simulator`：新增 `loadF32le` / `storeF32le` / `loadF64le` / `storeF64le` 原语，并为设备模型、DDL 编译器、JS 解释器和 Wasm 编译路径补齐支持。
- `@mica-js/sdk`、`@mica-js/simulator`、`@mica-js/compiler`：新增 `JitWasmBlockProvider` / `JitWasmBlockCoreSpec` / `wasmBlocks` / `wasmBlockJit` / `wasmBlockSelfLoop` 等基本块多核 JIT 接口，支持多核因果同步、SMC 保护与浮点访存。
