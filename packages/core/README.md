# @mica-js/core

Mica 工作区各包共享的基础设施，提供无外部依赖的虚拟时间工具、跨边界 RPC、日志契约与生命周期原语。

## 公开入口

| 子路径                    | 说明                                                   |
| ------------------------- | ------------------------------------------------------ |
| `@mica-js/core`           | 整数皮秒时间类型 `TimePs`、单位换算及包元信息          |
| `@mica-js/core/rpc`       | 基于 `MessagePort` / `RpcPort` 的类型化双向服务 RPC    |
| `@mica-js/core/logging`   | 统一日志接口与分级契约                                 |
| `@mica-js/core/lifecycle` | `Emitter`、`Event<T>`、`Disposable` 与资源组合释放工具 |
