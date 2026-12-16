# Mica

Mica 是一套基于 TypeScript 的 **3D 电气—物理协同仿真工作台与统一器件开发工具链**，面向浏览器应用、桌面客户端（Electron / VS Code 扩展）及无头自动化测试场景。

工作台与器件生态可同时运行在浏览器内 **Web 后端**（`@mica-js/physics-mujoco` + `@mica-js/simulator`）或遵循同一协议的外部本机原生后端之上，共享同一套统一器件包。

## 核心能力

- **3D 物理与电气协同仿真**：在统一虚拟时间（`TimePs`）下联动刚体动力学、电阻网络求解、传感器/执行器及器件行为模型。
- **零改动统一器件包**：支持 Mica DDL、TypeScript 模型、同步 WebAssembly 及 JIT 加速 MCU，同一器件包可跨浏览器与原生后端运行。
- **多后端传输协议**：通过 `@mica-js/backend`（[RFC 0036](docs/rfc/0036-multi-backend-protocol.md)）统一适配 Worker `MessagePort`、WebSocket + CBOR 与 Stdio Sidecar 传输。
- **机器级调试**：支持断点、单步指令、暂停/继续/复位及寄存器与内存检查（[RFC 0034](docs/rfc/0034-workbench-debug-host.md)）。
- **无头工程化测试**：提供面向电路（`.sch`）与 3D 场景（`.scene3d`）的无头测试框架及 CLI / Vite 集成。

> 仿真包本身不内置商业或外部器件库。

## 快速开始

需要 Node.js `^20.19.0 || >=22.12.0` 与 pnpm。

```bash
corepack enable pnpm
pnpm install
pnpm --filter @mica-js/playground dev
```

打开终端输出的地址即可体验本地工作台；更多示例见 [`examples/playground-components`](examples/playground-components)。

## 仓库结构与包一览

| 目录 / 包                                            | 说明                                                            |
| ---------------------------------------------------- | --------------------------------------------------------------- |
| [`@mica-js/editor`](packages/editor)                 | 3D 联仿工作台（主入口 `@mica-js/editor/scene-3d`）与旧 2D 入口  |
| [`@mica-js/backend`](packages/backend)               | 引擎无关多后端协议、统一客户端与 WebSocket / Stdio CBOR 传输    |
| [`@mica-js/physics-mujoco`](packages/physics-mujoco) | 浏览器 MuJoCo WASM 3D 物理与电气协同仿真后端                    |
| [`@mica-js/simulator`](packages/simulator)           | 同步电气网络与器件行为仿真运行时                                |
| [`@mica-js/sdk`](packages/sdk)                       | 统一器件 / View3D 作者 API 与 `mica` 构建 CLI                   |
| [`@mica-js/testing`](packages/testing)               | `@deprecated` 已冻结的旧版测试框架（请使用 `@zerobitlab/test`） |
| [`@mica-js/document`](packages/document)             | `.scene3d`、`.sch`、`.cnv`、统一器件清单与网表纯数据契约        |
| [`@mica-js/ddl`](packages/ddl)                       | 浏览器兼容的 Mica DDL 编译与 TypeScript 类型生成前端            |
| [`@mica-js/device-model`](packages/device-model)     | 器件 IR 定义、校验器与类型化 Builder                            |
| [`@mica-js/compiler`](packages/compiler)             | 已校验器件 IR 的 JavaScript 编译器                              |
| [`@mica-js/core`](packages/core)                     | 虚拟时间 `TimePs`、双向 RPC、日志与生命周期基础设施             |
| [`@mica-js/sandbox`](packages/sandbox)               | 通用 JavaScript Worker 隔离沙箱                                 |
| [`@mica-js/widget`](packages/widget)                 | `@deprecated` 已冻结的旧版 2D Widget 契约与运行时               |
| [`@mica-js/conformance`](packages/conformance)       | 私有 workspace 规范符合性用例执行器                             |
| [`apps/playground`](apps/playground)                 | 本地交互式工作台示例应用                                        |

## 文档

- **协议与格式规范**：[RFC 索引](docs/rfc/)、[格式说明](docs/formats/)、[行为仿真规范（Sphinx）](docs/spec/index.rst)
- **各包用法与子路径说明**：见对应 `packages/<name>/README.md`

```powershell
pnpm docs:html    # 生成 HTML 规范至 dist/docs/html/index.html
pnpm docs:pdf     # 生成 PDF 规范至 dist/docs/latex/mica-spec.pdf
```

## 开发命令

```bash
pnpm run build      # 构建全部包
pnpm run test       # 运行单元测试
pnpm run typecheck  # TypeScript 类型检查
pnpm run lint       # ESLint 检查
pnpm run format     # Prettier 格式化
```

## 许可证

[MIT](LICENSE)
