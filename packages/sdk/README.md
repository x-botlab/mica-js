# @mica-js/sdk

Mica 器件与 View3D 包开发套件，提供面向作者的 TypeScript API、`mica` 命令行工具以及统一器件包的构建、类型生成与打包能力。

## 核心能力

- **统一器件包开发**：支持使用 Mica DDL、TypeScript 模型、同步 WebAssembly 与 JIT 接口编写自包含器件包（`model.js`、`view3d.js`、`view2d.js` 及清单）。
- **类型环境生成**：`mica prepare` 根据清单与 DDL 自动生成强类型工程环境，支持编辑器即时类型提示。
- **构建与打包**：`mica build` 与 `mica pack` 输出可直接供 `@mica-js/editor/scene-3d` 或原生后端加载的目录与发布归档（含 `release.json`）。

## CLI 常用命令

```bash
pnpm exec mica prepare          # 生成强类型开发声明
pnpm exec mica build            # 构建统一器件包（支持 --watch）
pnpm exec mica pack             # 生成发布 ZIP 归档
```

## 主要入口

| 子路径                                               | 用途                                        |
| ---------------------------------------------------- | ------------------------------------------- |
| `@mica-js/sdk/fused`                                 | 统一器件模型、固件/程序/磁盘及调试宿主契约  |
| `@mica-js/sdk/fused/node`                            | Node 本地包目录加载器                       |
| `@mica-js/sdk/view3d`                                | 3D 外观、刚体、触点、传感器与执行器声明 API |
| `@mica-js/sdk/device`                                | 器件运行时上下文、通道、批次与 JIT 接口     |
| `@mica-js/sdk/model` / `/ddl` / `/metadata`          | 共享器件 IR、DDL 工具与清单元数据类型       |
| `@mica-js/sdk/config` / `/device-build` / `/prepare` | `mica.config.ts` 配置与构建准备入口         |
| `@mica-js/sdk/widget`                                | 旧版 Widget 作者类型（`@deprecated`）       |
