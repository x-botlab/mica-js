# 3D 场景无头测试与回放

- Start Date: 2026-12-10
- Reference Issues: —（尚未实现）
- Implementation PR: —（尚未实现）

本文规定 `.scene3d`（版本 2）场景的无头自动化测试台契约、场景变体覆写规则、可观测 3D 视图交互接口，以及确定性回放包与运行宿主时间轴控制接口。`MUST` / `MUST NOT` 表示强制要求，`SHOULD` / `SHOULD NOT` 表示推荐或劝阻，`MAY` 表示可选能力。

## 声明

### 测试台配置与实例寻址

测试台加载 `.scene3d` 文档并在虚拟时钟下同步推进电气与物理仿真：

```ts
export interface Scene3DTestbenchOptions<
  Channels extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly document: Scene3DDocument;
  readonly seed?: number;
  readonly aliases?: Readonly<Record<string, string>>;
  readonly overrides?: Scene3DTestOverrides;
  readonly view3d?: boolean;
  readonly sample?: {
    readonly every?: TimePs;
    readonly includeInitial?: boolean;
    readonly channels: {
      readonly [K in keyof Channels]: (bench: Scene3DTestbenchView) => Channels[K];
    };
  };
  readonly invariants?: readonly {
    readonly name: string;
    readonly check: (bench: Scene3DTestbenchView) => boolean | Promise<boolean>;
  }[];
}
```

| 字段                    | 类型                   | 必填 | 约束                                                                          |
| ----------------------- | ---------------------- | ---- | ----------------------------------------------------------------------------- |
| `document`              | `Scene3DDocument`      | 是   | 版本 `2` 的 `.scene3d` 文档，准备阶段保持只读，覆写产生独立副本。             |
| `seed`                  | 整数                   | 否   | 传感器伪随机噪声基准种子，默认 `0`。                                          |
| `aliases`               | 映射                   | 否   | 测试别名到 `instance.id` 的映射，键非空且在所有实例与别名中唯一。             |
| `overrides`             | `Scene3DTestOverrides` | 否   | 场景变体覆写；缺省时按原文档准备。                                            |
| `view3d`                | 布尔                   | 否   | 默认 `false`；设为 `true` 时挂载可观测无头 3D 视图与音频并执行 `initialize`。 |
| `sample.every`          | `TimePs`               | 否   | 采样间隔，默认等于固定步长；指定时 MUST 为固定步长的正整数倍。                |
| `sample.includeInitial` | 布尔                   | 否   | 是否在 `t = 0`（及 `reset()` 后）记录初始点，默认 `true`。                    |
| `invariants`            | 数组                   | 否   | 每个推进步末同步或异步执行的布尔不变量列表；名称非空。                        |

固定步长按生效文档的 `physics.accuracy` 确定：`fast`（默认）为 `2_000_000_000 ps`，`precise` 取 `physics.stepMs` 转换后的皮秒值（默认 `1_000_000_000 ps`）。
实例索引按 `aliases`、唯一 `instance.name`、`instance.id` 顺序解析。

### 场景变体覆写

```ts
export interface Scene3DInitialPoseOverride {
  readonly positionMm?: readonly [number, number, number];
  readonly orientation?: readonly [number, number, number, number];
  readonly offsetMm?: readonly [number, number, number];
  readonly pitchDeg?: number;
  readonly yawDeg?: number;
  readonly rollDeg?: number;
}

export interface Scene3DDisconnectSelector {
  readonly id?: string;
  readonly instance?: string;
  readonly contact?: string;
  readonly connector?: string;
}

export interface Scene3DTestOverrides {
  readonly properties?: Readonly<Record<string, Readonly<Record<string, PropertyValue>>>>;
  readonly initialPoses?: Readonly<Record<string, Scene3DInitialPoseOverride>>;
  readonly physics?: Scene3DPhysicsConfig;
  readonly disconnect?: readonly Scene3DDisconnectSelector[];
  readonly paths?: readonly Scene3DPath[];
}
```

- `initialPoses` 仅作用于根实例；目标实例同时存在于 `mounts.child` 时 MUST 拒绝。`offsetMm` 叠加到根坐标位置，`pitchDeg` / `yawDeg` / `rollDeg` 按内禀 `YXZ` 顺序叠加到初始朝向四元数。
- `disconnect` 每一项按精确字段匹配并移除 `connections` 中的导线；任意选择器未命中任何导线时 MUST 拒绝。

### 物理观测、坐标系与时域指标

测试台通过 `physics` 接口读取全局物理真值与施加外力，通过 `electrical` 接口读取引脚电位与故障快照：

- **欧拉角约定**：Mica 世界坐标系为右手系、`+Y` 向上、`+Z` 朝前。测试台提供按内禀 `YXZ`（偏航 `yaw` 绕 `+Y`、俯仰 `pitch` 绕 `+X`、横滚 `roll` 绕 `+Z`）分解的弧度/角度读数，以及局部 `+Y` 相对世界 `+Y` 的绝对倾角 `tiltRad`（$[0, \pi]$）。
- **单刚体简写**：当实例仅注册 `1` 个刚体时，`body(instanceRef)` 可省略 `bodyId`；多刚体实例必须显式给出 `bodyId`。
- **可观测无头视图**：开启 `view3d: true` 时，测试方可通过 `view3d(instanceRef)` 查询控件、LED、网格（含自发光与动态纹理）和音频调用；测试方调用控件的编程输入方法时更新规范化值并触发 `onDidChange`，视图内部通过 `View3DControlHandle.setValue` 同步状态时仅更新值而不再次触发 `onDidChange`。

### 确定性回放包与运行宿主时间轴

回放包（版本 `1`）保存录制轨迹、输入配方与时域通道：

| 字段                   | 类型 | 必填 | 约束                                                                                                                 |
| ---------------------- | ---- | ---- | -------------------------------------------------------------------------------------------------------------------- |
| `version`              | 整数 | 是   | 固定为 `1`。                                                                                                         |
| `meta`                 | 对象 | 是   | 含 `createdAt`、`stepMs`（正数）、`durationMs`（非负）、`outcome`（`'passed' \| 'failed'`）与可选 `failureMessage`。 |
| `recipe`               | 对象 | 是   | 含 `document`（生效 `.scene3d` 文档）、`seed`（整数）与 `stimuli`（外力 `wrench` 与控件 `control` 激励序列）。       |
| `bodyOrder`            | 数组 | 是   | `{ instanceId, bodyId }` 列表，与帧内 `bodyPoses` / `bodyComs` 一一对应。                                            |
| `frames`               | 数组 | 是   | 按 `simTimeMs` 单调非减排列，含 `bodyPoses` 及可选 `bodyComs`、`contactForces`。                                     |
| `electricalSnapshots`  | 数组 | 否   | 电气引脚与故障快照序列。                                                                                             |
| `sensorDebugSnapshots` | 数组 | 否   | 传感器调试可视化快照序列。                                                                                           |
| `channels`             | 对象 | 否   | 按采样通道名索引的 `{ simTimeMs, value }[]` 时域序列。                                                               |
| `markers`              | 数组 | 否   | 时间轴标注 `{ timeMs, kind, label }`，`kind` 为 `'wrench' \| 'fault' \| 'invariant' \| 'event'`。                    |

运行宿主的 `Scene3DRun` 可选扩展以下回放成员，当 `durationMs` 存在时启用时间轴导航：

```ts
export interface Scene3DReplayMarker {
  readonly timeMs: number;
  readonly kind: 'wrench' | 'fault' | 'invariant' | 'event';
  readonly label: string;
}
// Scene3DRun 可选扩充字段：
// readonly durationMs?: number;
// readonly markers?: readonly Scene3DReplayMarker[];
// seek?(timeMs: number): void;
```

## 运行时

### 准备与步进顺序

1. **文档准备**：解析输入文档与 `aliases`，深拷贝后应用 `overrides` 并通过 `.scene3d` 文档校验，校验失败时中止准备。
2. **视图与联仿装配**：若 `view3d` 为 `true`，先创建可观测无头视图会话并复用其 `View3DPlacement` 装配电气网表与物理世界；联仿初始化完成后挂载各实例 `initialize` 钩子。
3. **原子推进步**：`advanceFor`、`advanceTo` 与 `advanceUntil` 的目标时间差 MUST 为固定步长的非负整数倍。每个推进步按以下顺序执行：
   1. 投递外力队列与控制激励；
   2. 电气步进与执行器写入；
   3. 物理子步积分与 `syncPhysics` 传感器回填；
   4. 虚拟时间通道采样（按 `sample.every` 整步触发，不采用墙钟节流）；
   5. 依次检查全部 `invariants`，任一返回 `false` 时立即中止推进并抛出失败错误。
4. **生命周期控制**：任意推进、等待、复位操作串行执行，并发调用立即拒绝；`reset()` 同步复位电气板、物理世界、传感器种子、已录事件与采样序列，并在 `t = 0` 重新执行初始采样；`dispose()` 释放会话与底层引擎。

### 回放执行

- 宿主调用 `seek(timeMs)` 时，将 `timeMs` 截断到 `[0, durationMs]`，定位对应或相邻帧并通过 `onDidPoseFrame`、可选 `onDidElectricalSnapshot` 与 `onDidSensorDebugSnapshot` 推送快照；位于两帧之间时可对刚体位置执行线性插值、对朝向执行球面线性插值。

## 校验

| 错误码                               | 阶段        | 触发条件                                                                  |
| ------------------------------------ | ----------- | ------------------------------------------------------------------------- |
| `testing/unknown-device`             | 准备 / 查询 | 引用的别名、实例名称或实例 ID 不存在。                                    |
| `testing/unknown-body`               | 查询 / 施力 | 目标实例未注册指定刚体，或省略 `bodyId` 时存在多于一个刚体。              |
| `testing/unknown-sensor`             | 查询        | 目标实例未注册指定类型的传感器或动态焊点。                                |
| `testing/unrecorded-event`           | 准备 / 查询 | 请求记录或读取未在器件清单中声明的事件，或读取未开启记录的事件。          |
| `testing/unrecorded-channel`         | 查询        | 请求读取未在 `sample.channels` 中注册的通道序列。                         |
| `testing/invalid-override`           | 准备        | 非法覆写、`initialPoses` 指向已挂载子实例、或 `disconnect` 未命中导线。   |
| `testing/invariant-failed`           | 运行        | 推进步末某个不变量返回 `false`，附带精确 `simTime`、步序与采样/故障摘要。 |
| `testing/timeout`                    | 运行        | `advanceUntil` 在虚拟超时边界仍未满足条件。                               |
| `testing/busy`                       | 运行        | 前序推进、复位或释放操作尚未完成时发起并发控制调用。                      |
| `testing/unsupported-replay-version` | 回放        | 回放包 `version` 非 `1` 或缺失必填轨迹结构。                              |

## 示例

```ts
const bench = await createScene3DTestbench({
  document: sceneDoc,
  registry,
  loadModule,
  engine,
  seed: 42,
  aliases: { chassis: '11111111-1111-4111-8111-111111111111' },
  sample: {
    every: ms(2),
    channels: { pitch: (s) => s.physics.body('chassis', 'frame').eulerRad.pitch },
  },
  invariants: [
    {
      name: 'upright',
      check: (s) => Math.abs(s.physics.body('chassis', 'frame').eulerRad.pitch) < 0.6,
    },
  ],
});
await bench.advanceFor(ms(400));
bench.physics.body('chassis', 'frame').applyWrench({ forceN: [0, 0, 1.2], durationMs: 70 });
await bench.advanceFor(seconds(2.2));
```

全字段回放包示例见 [0035-scene-3d-replay.json](./examples/0035-scene-3d-replay.json)。

## 范围

- 整数皮秒虚拟时间 `TimePs` 与换算语义由 [RFC 0001](./0001-virtual-time.md) 规定。
- 统一器件包清单、`entries.view3d` 与发布锁校验由 [RFC 0020](./0020-unified-device-package.md) 规定。
- 器件模型接口 `ModelContext`、`methods`、`events` 与 `syncPhysics` 由 [RFC 0021](./0021-device-model-api.md) 与 [RFC 0032](./0032-scene-3d-physics-and-cosim.md) 规定。
- 无头电气运行时状态机与资源网关由 [RFC 0025](./0025-fused-runtime.md) 规定。
- `.scene3d`（版本 2）实例、挂载、接线、物理配置与联仿执行顺序由 [RFC 0030](./0030-scene-3d-document.md) 与 [RFC 0032](./0032-scene-3d-physics-and-cosim.md) 规定。

## 关联

- [RFC 0001](./0001-virtual-time.md)：虚拟时间单位与边界。
- [RFC 0020](./0020-unified-device-package.md)：器件包与发布标识。
- [RFC 0021](./0021-device-model-api.md)：器件模型接口。
- [RFC 0025](./0025-fused-runtime.md)：无头融合运行时契约。
- [RFC 0030](./0030-scene-3d-document.md)：模块级 3D 场景文档。
- [RFC 0032](./0032-scene-3d-physics-and-cosim.md)：3D 物理建模与电气-物理联仿。

### 变更记录

- 2026-12-10：初版草案，规定 3D 场景无头测试台配置、变体覆写、可观测 3D 视图交互、确定性采样与不变量校验、以及回放包格式与运行宿主时间轴契约。
