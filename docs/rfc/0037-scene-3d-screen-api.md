# 3D 器件屏幕接口与展示

- Start Date: 2026-12-14
- Reference Issues: —（尚未实现）
- Implementation PR: —（尚未实现）

本文规定 3D 器件入口声明屏幕部件的统一接口、像素帧与背光更新契约、装配元数据形态，以及编辑器在运行态对屏幕的侧栏与浮动镜像展示行为。`MUST` / `MUST NOT` 表示强制要求，`SHOULD` / `SHOULD NOT` 表示推荐或劝阻，`MAY` 表示可选能力。

## 声明

### 屏幕声明与控制句柄

器件在 3D 视图构建阶段通过 `View3DContext.addScreen` 注册屏幕部件，支持绑定已有带 UV 网格或按局部姿态与尺寸生成独立平面屏幕：

```ts
export type View3DScreenFilter = 'nearest' | 'linear';
export type View3DScreenRotationDeg = 0 | 90 | 180 | 270;

export interface View3DScreenDescriptor {
  readonly id: string;
  readonly label?: string;
  readonly body?: string;
  readonly node?: string;
  readonly pose?: Scene3DPose;
  readonly sizeMm?: readonly [widthMm: number, heightMm: number];
  readonly width: number;
  readonly height: number;
  readonly filter?: View3DScreenFilter;
  readonly brightness?: number;
  readonly backgroundColor?: string;
  readonly aspectRatio?: number;
  readonly rotationDeg?: View3DScreenRotationDeg;
}

export interface View3DScreen extends View3DScreenDescriptor {
  readonly initialFrame?: View3DRasterTexture;
}

export interface View3DScreenHandle {
  present(frame: View3DRasterTexture): void;
  presentRect(x: number, y: number, frame: View3DRasterTexture): void;
  setBrightness(brightness: number): void;
  clear(): void;
}
```

| 字段              | 类型                    | 必填 | 约束                                                                         |
| ----------------- | ----------------------- | ---- | ---------------------------------------------------------------------------- |
| `id`              | `string`                | 是   | 非空字符串，同一实例的屏幕集合内唯一                                         |
| `label`           | `string`                | 否   | 编辑器屏幕面板标题；缺省取 `id`                                              |
| `body`            | `string`                | 否   | 所属刚体标识；缺省挂载到实例根坐标系                                         |
| `node`            | `string`                | 条件 | 已有网格标识或 `/` 分隔的子节点路径；省略时 `pose` 与 `sizeMm` 必填          |
| `pose`            | `Scene3DPose`           | 条件 | 独立平面屏幕的局部姿态（局部 `XY` 平面，`+Z` 朝外）；省略 `node` 时必填      |
| `sizeMm`          | `[number, number]`      | 条件 | 独立平面屏幕物理尺寸 `[widthMm, heightMm]`，均为正有限数；省略 `node` 时必填 |
| `width`           | `number`                | 是   | 逻辑像素宽度，`[1, 4096]` 整数                                               |
| `height`          | `number`                | 是   | 逻辑像素高度，`[1, 4096]` 整数                                               |
| `filter`          | `'nearest' \| 'linear'` | 否   | 纹理采样模式，默认 `'nearest'`                                               |
| `brightness`      | `number`                | 否   | 初始背光自发光强度，非负有限数，默认 `1`                                     |
| `backgroundColor` | `string`                | 否   | 清屏及未提交帧时的 `#rrggbb` 底色，默认 `'#0b111b'`                          |
| `aspectRatio`     | `number`                | 否   | 2D 镜像显示宽高比覆写，正有限数；缺省按 `sizeMm` 或 `width / height` 推导    |
| `rotationDeg`     | `0 \| 90 \| 180 \| 270` | 否   | 2D 镜像顺时针旋转角度，默认 `0`                                              |
| `initialFrame`    | `View3DRasterTexture`   | 否   | 初始像素帧；第 0 行对应纹理 `v = 0`（图像顶边）                              |

- 独立平面屏幕局部顶点在 `XY` 平面内从左上 `(-widthMm / 2, +heightMm / 2, 0)` 到右下 `(+widthMm / 2, -heightMm / 2, 0)`，UV 从 `(0, 0)` 映射到 `(1, 1)`，正面法线指向 `+Z`。
- `View3DPlacement.screens` 仅记录 `View3DScreenDescriptor` 元数据列表，剥离 `initialFrame` 像素缓冲以保持装配结果轻量且可结构化克隆。

## 运行时

### 帧提交与背光更新

- `addScreen` MUST 在 `create(ctx)` 阶段调用；注册阶段结束后调用 MUST 拒绝。
- `present(frame)` 用完整光栅帧替换当前显示内容；当 `frame` 尺寸与当前屏幕尺寸不同时，屏幕逻辑分辨率随之更新。
- `presentRect(x, y, frame)` 仅更新 `(x, y)` 起点的子矩形区域；若此前未提交帧，则先以 `backgroundColor` 填充背景再写入子区域。
- `setBrightness(brightness)` 将背光自发光强度更新为非负有限数；`0` 表示息屏态。
- `clear()` 清除当前帧内容并恢复为 `backgroundColor`。

### 编辑器屏幕镜像展示

- 3D 视口在编辑态与运行态均渲染屏幕网格及其纹理（含 `initialFrame`）；编辑器 2D 屏幕面板仅在**运行态**展示。
- 选中单个包含屏幕的器件时，编辑器在信息侧栏检查器属性视图下方按声明顺序渲染其停靠在侧栏的屏幕面板；多个展开面板之间支持调节高度与折叠，最后一个展开视图填满侧栏剩余高度。
- 侧栏与浮动窗口均提供采样模式切换（像素锐化 / 平滑）、PNG 截图保存与停靠/浮动切换操作。
- 弹出为浮动窗口的屏幕保持独立于当前选中的器件，支持拖动、八向调整大小、选中所属器件以及停靠回信息侧栏。
- 屏幕面板的停靠/浮动位置、高度、折叠状态、采样模式覆写及浮动窗口边界持久化到 `.scene3d` 文档的 `editor.screens` 字段中；退出运行态后关闭所有运行态 2D 屏幕面板与浮动窗口并保留已持久化布局，再次进入运行态时恢复浮动窗口展示。

## 校验

- 注册阶段对重复 `id`、缺失 `node` 且缺少 `pose` 或 `sizeMm`、越界逻辑分辨率、非法 `filter` / `rotationDeg` / `backgroundColor` / `brightness` / `aspectRatio`、非法 `initialFrame` 字节长度以及引用未声明 `body` 均 MUST 抛出异常并阻止装配完成。
- 绑定到 `node` 时，目标节点路径在装配完成阶段 MUST 解析到至少一个含 `uv` 属性的网格，否则装配失败。
- `presentRect(x, y, frame)` 的坐标为负、非整数或 `x + frame.width` / `y + frame.height` 超出当前逻辑分辨率时 MUST 抛出异常，且不留下部分写入。

## 示例

```js
export function create(ctx) {
  ctx.addBody({
    id: 'console',
    kind: 'fixed',
    pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] },
  });
  const oled = ctx.addScreen({
    id: 'oled',
    label: 'OLED 状态屏',
    body: 'console',
    pose: { positionMm: [0, 29.4, -17], orientation: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] },
    sizeMm: [116, 26],
    width: 64,
    height: 28,
    filter: 'nearest',
    brightness: 1,
    backgroundColor: '#0b111b',
    aspectRatio: 116 / 26,
    rotationDeg: 0,
    initialFrame: {
      width: 64,
      height: 28,
      format: 'rgba',
      data: new Uint8Array(64 * 28 * 4),
    },
  });

  return {
    initialize({ model, track }) {
      oled.setBrightness(0.85);
      oled.presentRect(4, 4, {
        width: 8,
        height: 8,
        format: 'gray',
        data: new Uint8Array(64).fill(255),
      });
      track(
        model?.events.onDidState(({ value }) => {
          if (value) oled.present(renderFrame(value));
        }),
      );
    },
  };
}
```

## 范围

- `Scene3DPose` 与 `.scene3d` 文档格式由 [RFC 0030](./0030-scene-3d-document.md) 规定。
- 器件 HTML 视图容器、`InstanceViewLayout` 持久化结构与信息侧栏分栏规则由 [RFC 0023](./0023-device-html-ui.md) 与 [RFC 0024](./0024-fused-schematic-format.md) 规定。
- 3D 器件 `create(ctx)` 装配周期与联仿运行时由 [RFC 0032](./0032-scene-3d-physics-and-cosim.md) 规定。
- 无头 3D 视图可观测断言接口由 [RFC 0035](./0035-scene-3d-testing.md) 规定。

## 关联

- [RFC 0023](./0023-device-html-ui.md)：器件 HTML 视图容器行为与侧栏/浮动分栏约定。
- [RFC 0030](./0030-scene-3d-document.md)：`.scene3d` 场景文档与位姿表示。
- [RFC 0032](./0032-scene-3d-physics-and-cosim.md)：3D 器件注册与物理-电气联仿。
- [RFC 0035](./0035-scene-3d-testing.md)：3D 场景无头测试与可观测视图。

### 变更记录

- 2026-12-14：初版草案，规定 `View3DScreen`、`View3DScreenHandle`、装配元数据契约及编辑器运行态侧栏/浮动镜像展示行为。
- 2026-12-15：将屏幕面板布局与浮动窗口边界调整为持久化至 `.scene3d` 文档 `editor.screens` 字段，退出运行态关闭显示但保留持久化布局供下次运行恢复。
