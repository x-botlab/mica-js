# 3D 器件表面触控接口

- Start Date: 2026-12-18
- Reference Issues: —（尚未实现）
- Implementation PR: —（尚未实现）

本文规定 3D 器件入口声明可点击与可触控表面的统一接口、命中坐标约定、运行态视口遮挡与交互优先级，以及无头测试与回放激励契约。本文仅规定 3D 视口内的表面指针命中事件，不规定显示像素渲染或物理刚体拖拽。`MUST` / `MUST NOT` 表示强制要求，`SHOULD` / `SHOULD NOT` 表示推荐或劝阻，`MAY` 表示可选能力。

## 声明

### 触控表面描述符与事件接口

```ts
export type View3DTouchPhase = 'down' | 'move' | 'up' | 'cancel';

export interface View3DTouchSurface {
  readonly id: string;
  readonly label?: string;
  readonly body?: string;
  /** 绑定已有 mesh 或 GLB 节点路径（`/` 分隔），要求目标网格包含 `uv` 属性。 */
  readonly node?: string;
  /** 独立矩形触控面在所属刚体/根坐标系下的位姿（XY 平面，正面法线 `+Z`）。 */
  readonly pose?: Scene3DPose;
  /** 独立矩形触控面物理尺寸 `[widthMm, heightMm]`。 */
  readonly sizeMm?: readonly [widthMm: number, heightMm: number];
  /** 指针按下后拖动时是否持续触发 `move` 事件，默认 `false`。 */
  readonly trackMove?: boolean;
}

export interface View3DTouchEvent {
  readonly phase: View3DTouchPhase;
  /** 归一化表面坐标，范围 `[0, 1]`：`u` 自左向右，`v` 自上向下。 */
  readonly u: number;
  readonly v: number;
  /** 命中点在触控表面局部坐标系下的坐标（mm）。 */
  readonly localPointMm: readonly [number, number, number];
  /** 命中点在所属器件实例根坐标系下的坐标（mm）。 */
  readonly instancePointMm: readonly [number, number, number];
}

export interface View3DTouchSurfaceHandle {
  readonly onDidTouch: Event<View3DTouchEvent>;
}
```

| 字段        | 类型                        | 必填 | 约束                                                  |
| ----------- | --------------------------- | ---- | ----------------------------------------------------- |
| `id`        | `string`                    | 是   | 非空字符串，在同一器件实例内唯一                      |
| `label`     | `string`                    | 否   | 悬停提示与无障碍名称；缺省使用 `id`                   |
| `body`      | `string`                    | 否   | 所属刚体 ID；省略表示附着在实例根坐标系               |
| `node`      | `string`                    | 条件 | 与 `pose` + `sizeMm` 二选一；解析为含 `uv` 的网格节点 |
| `pose`      | `Scene3DPose`               | 条件 | 省略 `node` 时必填；合法有限位姿                      |
| `sizeMm`    | `readonly [number, number]` | 条件 | 省略 `node` 时必填；宽与高均为正有限数（mm）          |
| `trackMove` | `boolean`                   | 否   | 默认 `false`                                          |

- 独立矩形触控面与 [RFC 0037](./0037-scene-3d-screen-api.md) 的独立平面屏幕共享同一套局部几何与 UV 约定：局部顶点位于 `XY` 平面，从左上 `(-widthMm / 2, +heightMm / 2, 0)` 到右下 `(+widthMm / 2, -heightMm / 2, 0)`，UV 从 `(0, 0)` 映射到 `(1, 1)`，正面法线指向 `+Z`。
- `View3DContext`、`View3DRenderScene` 与 `View3DPlacement` 扩展以下成员：

```ts
export interface View3DContext {
  addTouchSurface(surface: View3DTouchSurface): View3DTouchSurfaceHandle;
}

export interface View3DRenderScene extends Disposable {
  addTouchSurface?(instanceId: string, surface: View3DTouchSurface): View3DTouchSurfaceHandle;
}

export interface View3DPlacement {
  readonly touchSurfaces?: readonly View3DTouchSurface[];
}
```

### 回放激励扩展

`Scene3DReplayStimulus` 新增 `'touch'` 分支：

```ts
| {
    readonly timeMs: number;
    readonly kind: 'touch';
    readonly instanceId: string;
    readonly surfaceId: string;
    readonly phase: View3DTouchPhase;
    readonly u: number;
    readonly v: number;
    readonly localPointMm: readonly [number, number, number];
    readonly instancePointMm: readonly [number, number, number];
  }
```

## 运行时

### 注册与生命周期

- `addTouchSurface` MUST 在 `create(ctx)` 阶段调用；注册阶段结束后调用 MUST 拒绝。
- 独立矩形触控面仅参与射线拾取，MUST NOT 写入颜色或深度缓冲，也 MUST NOT 参与编辑态包围盒、选中高亮或表面吸附计算。
- 退出运行态、切换交互工具或实例销毁时，未闭合的按下序列 MUST 触发一次 `cancel` 事件并释放指针捕获。

### 视口交互与遮挡优先级

- 触控表面仅在**运行态**且当前交互工具为**选择**时响应主指针输入；编辑态及推拽/扶正工具下 MUST NOT 触发。
- 射线拾取遵循以下优先与遮挡规则：
  - 若最近命中的可见可交互对象为 `View3DControl`，由该控件优先处理，触控表面 MUST NOT 触发。
  - 若存在位于触控表面正前方且距离严格小于 `touchHitDistance - 0.5 mm` 的可见非拾取网格（例如摆放在棋盘上的棋子），视为被遮挡，触控表面 MUST NOT 触发；与触控面共面或距离差不超过 `0.5 mm` 的基板网格不构成遮挡。
  - 仅从触控面正面（射线方向与局部 `+Z` 法线点积为负）命中时触发。
- 当挂载在某刚体上的触控表面所属刚体处于休眠隐藏态（见 [RFC 0038](./0038-scene-3d-body-lifecycle.md)）时，该触控表面 MUST 同步退出拾取。
- 按下与释放语义：
  - `trackMove === false`：仅在 `down` 命中同一表面且指针释放时仍命中同一表面时派发 `up`；指针移出表面外或被遮挡后释放 MUST 派发 `cancel`。
  - `trackMove === true`：按下命中后捕获指针；拖动期间将射线投影到表面并持续以钳制在 `[0, 1]` 的 `(u, v)` 派发 `move`，释放时派发 `up`。
- `u` 与 `v` MUST 钳制在 `[0, 1]` 区间；独立矩形触控面命中时，`localPointMm` 为 `[(u - 0.5) * widthMm, (0.5 - v) * heightMm, 0]`，`instancePointMm` 为同一命中点变换到所属实例根坐标系的坐标。

### 无头测试触发

- 无头可观测 3D 视图 MUST 支持按 `(instanceId, surfaceId)` 编程触发 `View3DTouchEvent`，并记录已触发的事件序列供断言读取。

## 校验

- 注册阶段，以下情形 MUST 抛出异常并阻止装配完成：
  - `id` 为空、仅含空白或在同一实例内重复。
  - 引用了未声明的 `body`。
  - 缺失 `node` 且缺少 `pose` 或 `sizeMm`；或指定 `node` 为空串。
  - `sizeMm` 的任一分量不是正有限数，或 `pose` 包含非有限数/零长度四元数。
  - `trackMove` 存在但非布尔值。
- 绑定 `node` 时，装配完成阶段目标节点路径 MUST 解析到至少一个含 `uv` 属性的网格，否则装配失败。

## 示例

```js
export function create(ctx) {
  ctx.addBody({
    id: 'board',
    kind: 'fixed',
    pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] },
  });

  const surface = ctx.addTouchSurface({
    id: 'grid',
    label: '棋盘落子面',
    body: 'board',
    pose: { positionMm: [0, 5, 0], orientation: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] },
    sizeMm: [280, 280],
    trackMove: false,
  });

  return {
    initialize({ model, track }) {
      track(
        surface.onDidTouch((event) => {
          if (event.phase !== 'up') return;
          model?.call('onBoardTouch', {
            u: event.u,
            v: event.v,
            instancePointMm: event.instancePointMm,
          });
        }),
      );
    },
  };
}
```

## 范围

- `Scene3DPose` 与 `.scene3d` 场景文档格式由 [RFC 0030](./0030-scene-3d-document.md) 规定。
- 3D 器件 `create(ctx)` 装配周期与联仿运行时由 [RFC 0032](./0032-scene-3d-physics-and-cosim.md) 规定。
- 无头 3D 场景测试台与回放格式由 [RFC 0035](./0035-scene-3d-testing.md) 规定。
- 2D 镜像屏幕面板交互以及独立平面屏幕几何与 UV 坐标约定由 [RFC 0037](./0037-scene-3d-screen-api.md) 规定。
- 刚体休眠隐藏态由 [RFC 0038](./0038-scene-3d-body-lifecycle.md) 规定。

## 关联

- [RFC 0030](./0030-scene-3d-document.md)：3D 场景文档与位姿表示。
- [RFC 0032](./0032-scene-3d-physics-and-cosim.md)：3D 物理建模与电气-物理联仿。
- [RFC 0035](./0035-scene-3d-testing.md)：3D 场景测试与回放。
- [RFC 0037](./0037-scene-3d-screen-api.md)：3D 器件屏幕接口。
- [RFC 0038](./0038-scene-3d-body-lifecycle.md)：3D 自由刚体休眠激活与位姿控制。

### 变更记录

- 2026-12-18：初版草案。
