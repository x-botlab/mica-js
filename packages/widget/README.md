# @mica-js/widget

> **状态说明（`@deprecated`）**：本包为旧版 2D Widget 契约与运行时，已随 `@mica-js/editor/fused` 冻结新特性演进，仅保留用于既有集成兼容。新场景请使用 [`@mica-js/editor/scene-3d`](../editor) 与统一器件包。

提供 2D 画布场景下的 Widget 包加载、受控沙箱执行（基于 `@mica-js/sandbox`）、离屏帧合成与音频输出桥接。

## 公开入口

| 子路径                                        | 说明                                                    |
| --------------------------------------------- | ------------------------------------------------------- |
| `@mica-js/widget`                             | `createWidgetRuntime` 及内置沙箱与音频宿主工厂          |
| `@mica-js/widget/author`                      | 纯 Widget 作者接口类型（供 `@mica-js/sdk/widget` 复用） |
| `@mica-js/widget/vite`                        | `micaWidgetPlugins()` Vite 构建插件                     |
| `@mica-js/widget/audio-host` / `/audio-guest` | Widget 音频 worklet 宿主与访客适配器                    |
