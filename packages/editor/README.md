# @mica-js/editor

Mica 可视化编辑与仿真工作台包。**推荐主入口为 `@mica-js/editor/scene-3d`**，统一承接纯电气电路、MCU 固件与 3D 多体物理协同仿真场景。

> **旧 2D 入口冻结说明（`@deprecated`）**：`@mica-js/editor/fused`（`createWorkbench`）以及根入口 `@mica-js/editor` 的旧版 2D 编辑器工厂已标记为 `@deprecated` 并冻结演进，仅保留用于既有集成兼容。

## 3D 工作台（`@mica-js/editor/scene-3d`）

- **内置与可插拔后端**：未指定 `backend` 时自动按场景文档选择内置沙箱电气运行器或懒加载 `@mica-js/physics-mujoco`；传入 `options.backend`（`Scene3DBackend`）即可切换至外部原生后端。
- **场景与导线编辑**：支持 3D 透视 / 俯视切换、器件放置表面吸附与自动挂载、位姿与挂载编辑、正交手动/自动布线、多选及子树复制/粘贴与完整 Undo/Redo。
- **器件级调试**：通过 `workbench.debug` 对接 `IWorkbenchDebugService`，支持断点、单步指令、寄存器与内存查看及器件级复位。
- **宿主扩展与封面导出**：支持自定义容器、视图、工具栏与命令贡献点，并提供无界面静态封面导出 `renderScene3DCover`。

## 公开入口

| 子路径                               | 说明                                              |
| ------------------------------------ | ------------------------------------------------- |
| `@mica-js/editor/scene-3d`           | `createScene3DWorkbench`、`renderScene3DCover` 等 |
| `@mica-js/editor/scene-3d/style.css` | 3D 工作台样式表                                   |
| `@mica-js/editor/fused`              | `@deprecated` 冻结的 2D 融合工作台                |
| `@mica-js/editor`                    | `@deprecated` 冻结的旧版原理图 / 画布编辑器入口   |

## 用法示例

```typescript
import { createScene3DWorkbench } from '@mica-js/editor/scene-3d';
import '@mica-js/editor/scene-3d/style.css';

const workbench = await createScene3DWorkbench(host, {
  document,
  registry,
  loadModule,
  saveDocument: async (snapshot) => host.save(snapshot),
  physics: { wasmUrl: '/assets/mujoco.wasm' },
});
```
