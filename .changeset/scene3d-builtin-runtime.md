---
'@mica-js/editor': minor
'@mica-js/physics-mujoco': minor
---

为 3D 工作台内置纯电气沙箱运行器（无 `physics` 时零加载 MuJoCo WASM）与按需懒加载 MuJoCo 联仿运行器，补齐 `accessProvider`、`deviceVersionPolicy`、`deviceStateProvider`、`saveDocument`、`warmup`、`wasmShards`、`simulationPacing`、`observability` 及启动性能统计；并将默认物理联仿 Worker 入口抽离至 `@mica-js/physics-mujoco`。
