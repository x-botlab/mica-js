# 3D 自由刚体休眠激活与位姿控制

- Start Date: 2026-12-18
- Reference Issues: —（尚未实现）
- Implementation PR: —（尚未实现）

本文规定 3D 器件在静态装配期声明可控制自由刚体池、在联仿运行期切换刚体激活态与读写刚体状态，以及向渲染层与回放流同步可见性和跳变标记的契约。本文仅覆盖未挂载实例上的动态自由根刚体，不涉及运行期增删物理模型结构。`MUST` / `MUST NOT` 表示强制要求，`SHOULD` / `SHOULD NOT` 表示推荐或劝阻，`MAY` 表示可选能力。

## 声明

### `View3DBody` 扩展字段

```ts
export interface View3DBody {
  readonly id: string;
  readonly pose: Scene3DPose;
  readonly kind: 'fixed' | 'dynamic';
  readonly massKg?: number;
  readonly comMm?: View3DPoint;
  readonly inertiaKgMm2?: readonly [number, number, number];
  /** 运行期初始激活状态；为 `false` 时隐含 `controllable: true`。 */
  readonly initiallyActive?: boolean;
  /** 允许所属器件模型在运行期读写该自由根刚体的激活态与位姿。 */
  readonly controllable?: boolean;
}
```

| 字段              | 类型      | 必填 | 约束                                                                                   |
| ----------------- | --------- | ---- | -------------------------------------------------------------------------------------- |
| `initiallyActive` | `boolean` | 否   | 默认 `true`；仅允许在 `kind === 'dynamic'` 且为未挂载根刚体时声明为 `false`            |
| `controllable`    | `boolean` | 否   | 默认 `false`；当 `initiallyActive === false` 时默认为 `true`；仅允许在自由根刚体上启用 |

### 运行期刚体状态接口

`pose`、`linearVelocityMmS` 与 `angularVelocityRadS` 均采用**所属器件实例局部坐标系**（与 `create(ctx)` 声明 `View3DBody.pose` 时一致）。

```ts
export interface ModelBodyStatePatch {
  readonly active?: boolean;
  readonly pose?: Scene3DPose;
  readonly linearVelocityMmS?: readonly [number, number, number];
  readonly angularVelocityRadS?: readonly [number, number, number];
}

export interface ModelBodyState {
  readonly active: boolean;
  readonly pose: Scene3DPose;
  readonly linearVelocityMmS: readonly [number, number, number];
  readonly angularVelocityRadS: readonly [number, number, number];
}
```

| 字段                  | 类型                                | 必填 | 约束                                            |
| --------------------- | ----------------------------------- | ---- | ----------------------------------------------- |
| `active`              | `boolean`                           | 否   | 切换刚体激活状态                                |
| `pose`                | `Scene3DPose`                       | 否   | 实例局部坐标系位姿（mm 与单位四元数 `xyzw`）    |
| `linearVelocityMmS`   | `readonly [number, number, number]` | 否   | 实例局部坐标系线速度（mm/s），各分量均为有限数  |
| `angularVelocityRadS` | `readonly [number, number, number]` | 否   | 实例局部坐标系角速度（rad/s），各分量均为有限数 |

在 `ModelPhysicsBridge` 与 `PhysicsWorld` 上扩展以下同步方法：

```ts
export interface ModelPhysicsBridge {
  setBodyState(bodyId: string, patch: ModelBodyStatePatch): ModelBodyState;
  readBodyState(bodyId: string): ModelBodyState;
}

export interface PhysicsWorld {
  setBodyState?(instanceId: string, bodyId: string, patch: ModelBodyStatePatch): ModelBodyState;
  readBodyState?(instanceId: string, bodyId: string): ModelBodyState;
}
```

### 位姿帧可见性与跳变标记

```ts
export const PHYSICS_BODY_FLAG_VISIBLE = 1;
export const PHYSICS_BODY_FLAG_DISCONTINUOUS = 2;

export interface PhysicsWorldPoseFrame {
  readonly bodyPoses: Float32Array;
  /** 与 `bodyOrder` 一一对应的位图：`bit 0` 表示可见，`bit 1` 表示自上次快照后发生激活或瞬移。 */
  readonly bodyFlags?: Uint8Array;
  readonly rightingInstanceId?: string;
  readonly simTimeMs?: number;
  readonly bodyComs?: Float32Array;
  readonly contactForces?: Float32Array;
}
```

回放帧 `Scene3DReplayFrame` 增加对应可选字段：

```ts
export interface Scene3DReplayFrame {
  readonly simTimeMs: number;
  readonly bodyPoses: readonly number[];
  readonly bodyFlags?: readonly number[];
  readonly bodyComs?: readonly number[];
  readonly contactForces?: readonly number[];
}
```

## 运行时

### 句柄隔离与生效时机

- `setBodyState` 与 `readBodyState` MUST 仅允许操作本实例自身声明且 `controllable` 为 `true` 的自由根刚体。
- `setBodyState` MUST 同步生效并返回更新后的 `ModelBodyState`；紧随其后的 `readBodyState` 与物理传感器读取 MUST 观察到新状态。

### 休眠态（`active === false`）语义

当刚体处于休眠态时，运行时 MUST 满足以下全部条件：

- 退出物理碰撞检测、重力与动力学积分，保持静止且不产生数值发散。
- 切换为休眠态时，若正被任意 `dynamicWeld` 吸附，运行时 MUST 自动解除该吸附约束；若正处于用户拖拽或扶正交互，运行时 MUST 中止该交互。
- 所有 `dynamicWeld` 候选筛选 MUST 跳过休眠刚体。
- 所有视觉相机（`camera`）、射线阵列（`rayArray`）、采样射线（`sampleRay`）与信标视线遮挡检测 MUST 忽略休眠刚体的几何体。
- 挂载在休眠刚体上的磁体（`magnet`）、磁场路径（`magneticPath`）、标量源（`scalarSource`）与信标（`beacon`）MUST 停止向外贡献场强或信号。
- 位姿帧中对应下标的 `bodyFlags` `bit 0`（`PHYSICS_BODY_FLAG_VISIBLE`）MUST 为 `0`；3D 渲染层 MUST 隐藏该刚体节点并使其退出 3D 视口拾取。

### 激活与瞬移语义

- 从休眠态切换为激活态（`active: false -> true`）时：
  - 若 `patch` 提供了 `pose`，刚体以该实例局部坐标出现；否则使用其最近一次记录的局部坐标（首次激活时为其声明初始位姿）。
  - 若 `patch` 未提供 `linearVelocityMmS` 或 `angularVelocityRadS`，未提供的速度分量 MUST 清零。
- 刚体已处于激活态时提供 `pose`：
  - 刚体瞬移至新位姿；若未提供速度分量，则保留既有速度。
  - 若正被 `dynamicWeld` 吸附且通过 `pose` 瞬移，运行时 MUST 先解除既有吸附约束再应用新位姿。
- 激活态刚体在位姿帧中的 `PHYSICS_BODY_FLAG_VISIBLE` MUST 为 `1`；若刚体自上一次位姿快照以来发生过激活（`false -> true`）或显式 `pose` 写入，最近一次快照中的 `PHYSICS_BODY_FLAG_DISCONTINUOUS` MUST 为 `1`，随后清零。

### 编辑态、复位与回放

- 编辑态下，`initiallyActive === false` 的刚体默认隐藏，并从编辑态包围盒、选中高亮与表面吸附计算中排除。
- 调用仿真复位（`reset()`）时，所有可控制刚体 MUST 恢复各自声明的 `initiallyActive` 状态与初始位姿，并清零速度与跳变标记。
- 回放播放对相邻两帧插值时，若某刚体在两帧之间的可见位发生变化，或目标帧携带 `PHYSICS_BODY_FLAG_DISCONTINUOUS`，插值器 MUST 直接采用目标帧位姿而跳过插值。

## 校验

- 静态装配阶段，以下情形 MUST 抛出异常并阻止装配或运行：
  - 在 `kind === 'fixed'` 的刚体上声明 `initiallyActive: false` 或 `controllable: true`。
  - 在作为任意 `View3DJoint.childBody` 的刚体上声明 `initiallyActive: false` 或 `controllable: true`。
  - 同时声明 `initiallyActive: false` 与 `controllable: false`。
  - 声明了 `initiallyActive: false` 或 `controllable: true` 的实例被 `Scene3DMount` 挂载到父实例。
- 运行阶段，以下情形 MUST 抛出 `PhysicsRuntimeError`：
  - `bodyId` 未在当前实例声明，或未启用 `controllable`：错误码 `physics/unknown-handle`。
  - `pose.positionMm`、`pose.orientation`、`linearVelocityMmS` 或 `angularVelocityRadS` 含非有限数，或 `pose.orientation` 模长小于或等于 `1e-12`：错误码 `physics/invalid-body-state`。

## 示例

```js
export function create(ctx) {
  ctx.addBody({
    id: 'tray',
    kind: 'fixed',
    pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] },
  });
  for (let i = 0; i < 16; i += 1) {
    const id = `stone_${i}`;
    ctx.addBody({
      id,
      kind: 'dynamic',
      pose: { positionMm: [0, 20, 0], orientation: [0, 0, 0, 1] },
      massKg: 0.005,
      initiallyActive: false,
      controllable: true,
    });
    ctx.addCollider({
      id: `${id}_col`,
      body: id,
      shape: { type: 'cylinder', radiusMm: 9, halfLengthMm: 3 },
      material: { friction: [0.6, 0.02, 0.005], restitution: 0 },
    });
  }
  return {};
}
```

```js
function spawnStone(physics, bodyId, positionMm) {
  return physics.setBodyState(bodyId, {
    active: true,
    pose: { positionMm, orientation: [0, 0, 0, 1] },
    linearVelocityMmS: [0, 0, 0],
    angularVelocityRadS: [0, 0, 0],
  });
}

function recycleStone(physics, bodyId) {
  return physics.setBodyState(bodyId, { active: false });
}
```

## 范围

- `.scene3d` 文档结构、`Scene3DMount` 与 `Scene3DPose` 定义由 [RFC 0030](./0030-scene-3d-document.md) 规定。
- `View3DBody` 基础装配、`dynamicWeld` 与 `ModelPhysicsBridge` 基础契约由 [RFC 0032](./0032-scene-3d-physics-and-cosim.md) 规定。
- 3D 联仿测试台与回放包结构由 [RFC 0035](./0035-scene-3d-testing.md) 规定。
- 多后端物理桥接协议由 [RFC 0036](./0036-multi-backend-protocol.md) 规定。

## 关联

- [RFC 0030](./0030-scene-3d-document.md)：3D 场景文档与位姿表示。
- [RFC 0032](./0032-scene-3d-physics-and-cosim.md)：3D 物理建模与电气-物理联仿。
- [RFC 0035](./0035-scene-3d-testing.md)：3D 场景无头测试与回放。
- [RFC 0036](./0036-multi-backend-protocol.md)：多后端协议。
- [RFC 0039](./0039-scene-3d-touch-surface.md)：3D 器件表面触控接口。

### 变更记录

- 2026-12-18：初版草案。
