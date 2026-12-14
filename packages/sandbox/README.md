# @mica-js/sandbox

通用 JavaScript 沙箱基础设施，负责浏览器内的脚本隔离执行、Worker 生命周期管理及跨边界 RPC 通信。本包不定义器件或工作台业务协议。

## 公开入口

| 子路径                  | 说明                                                      |
| ----------------------- | --------------------------------------------------------- |
| `@mica-js/sandbox`      | `SandboxWorker` 沙箱实例、隔离控制与运行时类型            |
| `@mica-js/sandbox/vite` | `micaSandboxPlugins()`，用于开发态与构建期打包沙箱 Worker |
