# 模块级 3D 物理建模与电气-物理联仿

- Start Date: 2026-12-09
- Reference Issues: [#355](https://github.com/x-botlab/mica-js/issues/355)
- Implementation PR: —（尚未实现）

本文规定 `.scene3d`（版本 2）文档的可选 `physics` 世界配置、器件包 `entries.view3d` 中的刚体动力学与物理传感器声明、3D 接线到电气网表的装配、快速与精确联仿的推进顺序、`ModelContext.physics` 同步桥接契约，以及引擎无关的物理适配接口与 MuJoCo WASM 约定。本文中的 MUST / MUST NOT 表示强制要求，SHOULD / SHOULD NOT 表示推荐或劝阻，MAY 表示可选能力。

本文明确排除：已废弃的 `.scene3d` 版本 1 实体场景、柔体与流体仿真、2D Canvas 视图物理，以及在主线程驱动物理时间步进。

## 声明

### `.scene3d` 世界物理配置

[RFC 0030](./0030-scene-3d-document.md) 定义的 `.scene3d` 版本 2 顶层文档新增可选字段 `physics`。省略 `physics` 时，编辑态与纯可视化运行不受影响；进入电气-物理联仿时，未声明字段采用下表默认值。

| 字段          | 类型                  | 必填 | 默认值                                                                      | 约束                                                                                   |
| ------------- | --------------------- | ---- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `accuracy`    | `'fast' \| 'precise'` | 否   | `'fast'`                                                                    | 分别对应「快速」和「精确」，在启动联仿时读取。                                         |
| `gravityMmS2` | `number[3]`           | 否   | `[0, -9806.65, 0]`                                                          | 三个有限数，单位 $\text{mm/s}^2$（Mica 世界系 `+Y` 向上）。                            |
| `stepMs`      | `number`              | 否   | `1`                                                                         | 有限正数，合法范围 `[0.1, 20]` ms。在精确模式下用作联仿步长。                          |
| `substeps`    | `integer`             | 否   | `1`                                                                         | 整数，合法范围 `[1, 16]`。在精确模式下用作每个联仿步的物理子步数。                     |
| `ground`      | `boolean \| object`   | 否   | `{ enabled: true, yMm: 0, friction: [0.8, 0.005, 0.0001], restitution: 0 }` | `false`（或 `enabled: false`）时不生成默认无限平面；完全由普通器件实例搭建地面或坡道。 |

当 `ground` 为对象时，支持以下可选字段：

| 字段          | 类型           | 默认值                 | 约束                                                                                  |
| ------------- | -------------- | ---------------------- | ------------------------------------------------------------------------------------- |
| `enabled`     | `boolean`      | `true`                 | 为 `false` 时忽略其余字段，不创建默认地面。                                           |
| `yMm`         | `number`       | `0`                    | 有限数，水平法向为 `+Y` 的无限地面平面高度（mm）。                                    |
| `friction`    | `number[1..3]` | `[0.8, 0.005, 0.0001]` | 依次为 `[滑动摩擦, 扭转摩擦, 滚动摩擦]`；各项 MUST 为有限非负数。省略后项沿用默认值。 |
| `restitution` | `number`       | `0`                    | 有限数，合法范围 `[0, 1]`。                                                           |

### `entries.view3d` 无头执行与物理单一真相源

- 器件包的 `entries.view3d`（`view3d.js`）是 3D 视觉表现、物理结构与物理触点的单一真相源。
- `create(ctx)` MUST NOT 依赖 DOM、WebGL、`window` 或其他仅主线程可用的浏览器全局对象；当器件需要从包内资源生成几何或物理数据时，MUST 通过 `ctx.readAsset(path)` 读取。
- 仿真 Worker 通过注入一个无头 `View3DRenderScene`（跳过 GPU 网格构建与 GLB 材质/纹理上传，仅采集刚体、碰撞体、关节、执行器、传感器、接插件与触点声明）执行 `create(ctx)`，从而与主线程渲染保持完全一致的坐标与拓扑定义。

### 刚体、惯量与挂载装配规则

扩展 `@mica-js/sdk/view3d` 中的 `View3DBody`：

```ts
export interface View3DBody {
  readonly id: string;
  readonly pose: Scene3DPose;
  readonly kind: 'fixed' | 'dynamic';
  /** 仅 dynamic 刚体有效，单位 kg；省略时由所属碰撞体体积与材料密度自动积分。 */
  readonly massKg?: number;
  /** 刚体局部质心毫米坐标；省略时由所属碰撞体几何加权计算。 */
  readonly comMm?: View3DPoint;
  /** 刚体绕局部质心的主惯性矩 [Ixx, Iyy, Izz]（kg·mm²）；省略时按碰撞体解析张量估算。 */
  readonly inertiaKgMm2?: readonly [number, number, number];
}
```

- `kind: 'fixed'` 刚体在物理世界中视作静力学刚体（或仅作为父运动链的固定连接件），不接受 `massKg`、`comMm` 与 `inertiaKgMm2` 覆盖；若在 `fixed` 刚体上声明这些字段，校验器 SHOULD 给出警告或按无效惯量拒绝。
- 未被 `mounts` 挂载的实例中，`kind: 'dynamic'` 的根刚体（未作为任何关节 `childBody` 的 `dynamic` 刚体）在物理世界中拥有 6-DoF 自由度。
- 通过 `.scene3d` `mounts` 将子实例挂载到父实例（或父实例指定 `parent.body`）时，子实例的根节点以 `localPose` 刚性固定于父坐标系下：
  - 子实例内部未受关节驱动的刚体（包含其碰撞体与质量）在物理编译阶段并入父刚体的运动树，其质量、质心偏置与平行轴惯量贡献 MUST 计入父刚体，使电池、主控板、配重块与 IMU 的安装位置真实改变整机重心与转动惯量。
  - 若子实例内部声明了 `dynamic` 刚体并通过自身 `joint` 连接到子实例内部父刚体（例如将机械臂整体挂载到底盘顶部），子实例关节保持自身自由度，其关节父端刚性挂接在场景父刚体上。
  - 将 `dynamic` 子实例挂载到 `fixed` 父刚体时，子实例整体相对于世界固定，但自身内部受关节驱动的子刚体仍可按关节自由度运动。

### 碰撞体与材质声明

`View3DContext` 新增 `addCollider(collider: View3DCollider): void`：

```ts
export type View3DColliderShape =
  | { readonly type: 'box'; readonly halfExtentsMm: readonly [number, number, number] }
  | { readonly type: 'cylinder'; readonly radiusMm: number; readonly halfLengthMm: number }
  | { readonly type: 'sphere'; readonly radiusMm: number }
  | { readonly type: 'capsule'; readonly radiusMm: number; readonly halfLengthMm: number }
  | { readonly type: 'convexHull'; readonly verticesMm: readonly View3DPoint[] };

export interface View3DPhysicsMaterial {
  /** [滑动摩擦, 扭转摩擦?, 滚动摩擦?]，省略使用默认值。 */
  readonly friction?: readonly [sliding: number, torsional?: number, rolling?: number];
  /** 恢复系数，范围 [0, 1]，默认 0。 */
  readonly restitution?: number;
  /** 材料密度（kg/m³），默认 1200（接近亚克力/工程塑料）。 */
  readonly densityKgM3?: number;
}

export interface View3DCollider {
  readonly id: string;
  /** 所属刚体 ID；省略时归属实例根刚体（要求实例至少有一个固定或动态参考刚体，否则挂入实例根静态组）。 */
  readonly body?: string;
  /** 相对于所属刚体的局部位姿，省略为单位位姿。 */
  readonly pose?: Scene3DPose;
  readonly shape: View3DColliderShape;
  readonly material?: View3DPhysicsMaterial;
  /** 32 位无符号整型碰撞分组位掩码，默认 0xffffffff。 */
  readonly collisionGroup?: number;
  /** 32 位无符号整型碰撞过滤掩码，默认 0xffffffff。 */
  readonly collisionMask?: number;
}
```

- 视觉网格（`addMesh` / `loadGlb`）与物理碰撞体严格分离；未声明碰撞体的视觉网格不参与物理碰撞。
- `cylinder` 与 `capsule` 的中心对称轴 MUST 沿局部 `+Z` 轴，与 `hinge` 关节绕局部 `+Z` 旋转的约定保持一致，便于车轮碰撞体与轮轴关节共用同一局部朝向。
- `convexHull` 顶点数 MUST 在 `[4, 256]` 之间且构成非退化三维凸包；轮式车辆的车轮滚动面 SHOULD NOT 使用 `convexHull` 近似，而 MUST 优先使用解析 `cylinder`（或 `sphere`）以消除多边形离散滚动抖动。
- 两碰撞体 `A`、`B` 仅在 `(A.collisionGroup & B.collisionMask) !== 0 && (B.collisionGroup & A.collisionMask) !== 0` 时发生接触碰撞；同属一条直接关节链路的相邻刚体默认关闭自碰撞（可通过引擎层关节邻接过滤或显式分组控制）。

### 关节与执行器参数扩展

扩展 `View3DJoint` 与 `View3DActuator`：

```ts
export interface View3DJoint {
  readonly id: string;
  readonly parentBody: string;
  readonly childBody: string;
  readonly kind: 'fixed' | 'hinge' | 'slide';
  /** 关节在 parentBody 坐标系下的位姿；hinge 绕局部 +Z 旋转，slide 沿局部 +Z 平移。 */
  readonly localPose: Scene3DPose;
  /** 限位：[min, max]，hinge 单位为 rad，slide 单位为 mm；须满足 min < max。 */
  readonly limits?: readonly [number, number];
  /** 粘性阻尼系数（hinge: N·m·s/rad；slide: N·s/mm），>= 0，默认 0。 */
  readonly damping?: number;
  /** 库仑干摩擦损耗（hinge: N·m；slide: N），>= 0，默认 0。 */
  readonly frictionLoss?: number;
  /** 折算到关节轴的电机转子/减速箱等效惯量（kg·m² 或 kg），>= 0，默认 0。 */
  readonly armature?: number;
}

export interface View3DActuator {
  readonly id: string;
  readonly joint: string;
  /** 控制模式：torque（默认，力矩/推力）、velocity（目标角速度/线速度）、position（目标位置）。 */
  readonly mode?: 'torque' | 'velocity' | 'position';
  /** 最大输出限幅（hinge: N·m；slide: N），有限正数；省略时表示不限幅。 */
  readonly maxEffort?: number;
  /** 位置模式比例增益（position 模式有效），>= 0。 */
  readonly kp?: number;
  /** 速度/阻尼增益（position / velocity 模式有效），>= 0。 */
  readonly kv?: number;
  /** 传动比，非零有限数，默认 1。 */
  readonly gear?: number;
}
```

- `kind: 'slide'` 沿关节局部 `+Z` 轴产生平动自由度，对应执行器指令单位为毫米（`position` 模式）或毫米/秒（`velocity` 模式）或牛顿（`torque` 力推模式）。
- `armature` 对带减速箱的平衡车直流电机与舵机尤为关键，用于保证隐式积分下电机转子惯量与地面反作用力的数值稳定性。

### 物理传感器声明

`View3DContext` 保留 `addSampleRay` 并新增 `addImu`、`addEncoder`、`addContactSensor`：

```ts
export interface View3DImu {
  readonly id: string;
  readonly body?: string;
  /** 传感器局部坐标系；默认姿态下 +Y 向上、+Z 朝前。 */
  readonly pose: Scene3DPose;
  readonly noise?: {
    /** 加速度高斯白噪声标准差（mm/s²），>= 0，默认 0。 */
    readonly accelStdMmS2?: number;
    /** 角速度高斯白噪声标准差（rad/s），>= 0，默认 0。 */
    readonly gyroStdRadS?: number;
  };
}

export interface View3DEncoder {
  readonly id: string;
  /** 绑定的已注册 hinge 或 slide 关节 ID。 */
  readonly joint: string;
}

export interface View3DContactSensor {
  readonly id: string;
  /** 绑定的已注册碰撞体 ID。 */
  readonly collider: string;
}
```

各传感器输出单位与物理语义如下：

| 传感器类型      | 输出结构                                                                                                                     | 物理语义约定                                                                                                                               |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `imu`           | `{ accelMmS2: [number, number, number]; gyroRadS: [number, number, number]; orientation: [number, number, number, number] }` | `accelMmS2` 为传感器局部系**比力加速度**（静止平放于重力 `[0, -9806.65, 0]` 世界中时输出 `[0, +9806.65, 0]`）；`gyroRadS` 为局部系角速度。 |
| `encoder`       | `{ position: number; velocity: number; effort: number }`                                                                     | `hinge` 对应 `rad`、`rad/s`、`N·m`；`slide` 对应 `mm`、`mm/s`、`N`。                                                                       |
| `sampleRay`     | `{ hit: boolean; distanceMm: number; normal: [number, number, number] }`                                                     | 沿射线局部 `+Z` 在 `[0, lengthMm]` 射出，忽略自身所属刚体的碰撞体；未命中时 `distanceMm = lengthMm`、`normal = [0, 0, 0]`。                |
| `contactSensor` | `{ inContact: boolean; normalForceN: number }`                                                                               | 统计本物理步内该碰撞体承受的净接触法向力标量和（牛顿）。                                                                                   |

### 3D 接线到电气网表的装配规则

- 运行装配前，宿主根据所有实例的 `View3DPlacement.contacts` 解析 `.scene3d` 文档的 `connections`：
  1. 校验 `from` 与 `to` 均指向已注册的 `contact`；若端点声明了 `connector`，其 MUST 与触点注册的 `connector` 一致。
  2. 若任一触点缺失或接插件不匹配，宿主 MUST 保留文档中的原线头记录，上报诊断 `physics/contact-unresolved`，并阻止建立该电气连接与进入运行。
  3. 当连接两端的 `View3DContact` 均声明了非空 `pinId` 时，将 `(from.instance, from.pinId)` 与 `(to.instance, to.pinId)` 视为无向电气边；若任意一端省略 `pinId`（纯物理走线触点），该连接仅在视口渲染物理导线，MUST NOT 进入电气网表。
  4. 对所有有效电气边按并查集划分连通分量，生成与 `@mica-js/document/fused` 等价的 `FusedNet` 集合，连同各实例属性与电源/地参考规则交付 `@mica-js/simulator` 建板。
- 由此生成的板级电路 MUST 自动兼容 [RFC 0031](./0031-automatic-board-fusion.md) 的自动板级融合优化，无需单独路径。

### `ModelContext.physics` 同步桥接契约

为避免 `1 kHz` 高频控制闭环走 `ModelBinding` 异步方法队列或触发主线程事件广播风暴，本文扩展 [RFC 0021](./0021-device-model-api.md) 的 `ModelContext` 与 `ModelInstance`：

```ts
export interface ModelImuSample {
  readonly accelMmS2: readonly [number, number, number];
  readonly gyroRadS: readonly [number, number, number];
  readonly orientation: readonly [number, number, number, number];
}

export interface ModelEncoderSample {
  readonly position: number;
  readonly velocity: number;
  readonly effort: number;
}

export interface ModelSampleRayHit {
  readonly hit: boolean;
  readonly distanceMm: number;
  readonly normal: readonly [number, number, number];
}

export interface ModelContactSample {
  readonly inContact: boolean;
  readonly normalForceN: number;
}

export interface ModelPhysicsBridge {
  /** 向本实例注册的 actuatorId 写入目标指令（torque: N·m/N；velocity: rad/s 或 mm/s；position: rad/mm）。 */
  setActuator(actuatorId: string, command: number): void;
  readImu(imuId: string): ModelImuSample;
  readEncoder(encoderId: string): ModelEncoderSample;
  readSampleRay(rayId: string): ModelSampleRayHit;
  readContact(sensorId: string): ModelContactSample;
}

// 扩展 RFC 0021 ModelContext 与 ModelInstance（向后兼容）
export type PhysicsAwareModelContext<
  C extends object,
  P extends object,
  E extends Readonly<Record<string, Value>>,
> = ModelContext<C, P, E> & {
  readonly physics?: ModelPhysicsBridge;
};

export interface PhysicsAwareModelInstance<M extends Methods, B> extends ModelInstance<M, B> {
  /** 仅在存在 physics 联仿的 3D 运行中，于每个物理步完成后被 Worker 同步调用。 */
  syncPhysics?(simTime: TimePs): void;
}
```

- **实例作用域隔离**：`ctx.physics` 只能访问**当前器件实例自己**在 `view3d.js` 中注册的 `actuatorId`、`imuId`、`encoderId`、`rayId`、`sensorId`；跨实例交互 MUST 通过 3D 接线形成的电气网络或物理接触传递，禁止越权读写其他实例的内部物理句柄。
- **2D 与纯电路兼容**：在 2D 融合运行（RFC 0025）或未启用物理的纯电路无头运行中，`ctx.physics` 为 `undefined`，且框架不会调用 `syncPhysics()`。同一个器件包在 2D 下可通过 `methods` 接收用户手控/测试输入，在 3D 下自动切换到 `ctx.physics`。
- **同步语义**：`setActuator` 与 `read*` 均同步返回。跨线程联仿时，模型通过本地快照读取传感器，通过缓冲写入执行器指令。

### 物理引擎适配接口与 MuJoCo WASM 约定

物理后端与具体 WASM 引擎通过 `PhysicsEngine` / `PhysicsWorld` 接口解耦：

```ts
export interface PhysicsWorldPoseFrame {
  /** 按编译期注册顺序排列的刚体世界位姿：[pxMm, pyMm, pzMm, qx, qy, qz, qw] × bodyCount。 */
  readonly bodyPoses: Float32Array;
  /** 正在扶正的自由组合体根实例，辅助结束后省略。 */
  readonly rightingInstanceId?: string;
}

export interface PhysicsExternalWrench {
  readonly instanceId: string;
  readonly bodyId: string;
  /** 世界坐标系下的集中力（N），作用于刚体质心或指定世界/局部点。 */
  readonly forceN?: readonly [number, number, number];
  /** 世界坐标系下的力矩（N·m）。 */
  readonly torqueNm?: readonly [number, number, number];
  /** 刚体局部毫米坐标。普通外力默认作用于质心，抓取默认选取刚体原点。 */
  readonly localPointMm?: readonly [number, number, number];
  /** 请求一次扶正，优先于同一消息的其他外力字段。 */
  readonly upright?: true;
  /** 抓取目标为世界坐标（毫米）；null 释放指定刚体。 */
  readonly drag?: {
    readonly mode: 'stable' | 'point';
    readonly targetMm: readonly [number, number, number];
  } | null;
  /** 普通外力的持续时间（仿真毫秒），默认单步。 */
  readonly durationMs?: number;
}

export interface PhysicsWorld {
  readonly bodyCount: number;
  /** 将场景中 (instanceId, bodyId) 映射到 bodyPoses 的起始索引（0 .. bodyCount-1）。 */
  bodyIndex(instanceId: string, bodyId: string): number | undefined;
  setActuator(instanceId: string, actuatorId: string, command: number): void;
  applyExternalWrench(wrench: PhysicsExternalWrench): void;
  readImu(instanceId: string, imuId: string): ModelImuSample;
  readEncoder(instanceId: string, encoderId: string): ModelEncoderSample;
  readSampleRay(instanceId: string, rayId: string): ModelSampleRayHit;
  readContact(instanceId: string, sensorId: string): ModelContactSample;
  /** 推进物理世界 stepSec 秒，内部划分为 substeps 个子步。 */
  step(stepSec: number, substeps: number): void;
  /** 将当前所有刚体位姿写入目标缓冲区或返回只读视图。 */
  snapshotPoses(out?: Float32Array): PhysicsWorldPoseFrame;
  reset(): void;
  dispose(): void;
}

export interface PhysicsEngine {
  readonly name: string;
  compile(scene: CompiledPhysicsScene): Promise<PhysicsWorld>;
}
```

首个生产级实现采用 **MuJoCo WASM**，并遵守以下数学与求解约定：

1. **严格保手性的坐标与单位换算**：
   - Mica 3D 世界为右手系、`+Y` 向上、`+Z` 朝前，单位毫米（mm）；MuJoCo 为右手系、`+Z` 向上，单位米（m）。
   - 正交基变换矩阵 $R_{M \to J}$ 将 Mica 向量映射为 MuJoCo 向量：
     $$
     (x_J, y_J, z_J) = \frac{1}{1000}\,(x_M,\; -z_M,\; y_M), \qquad \det(R_{M \to J}) = +1
     $$
   - 逆变换（MuJoCo → Mica）：
     $$
     (x_M, y_M, z_M) = 1000\,(x_J,\; z_J,\; -y_J)
     $$
   - 四元数按基底共轭变换 $q_J = q_{M \to J}\, q_M\, q_{M \to J}^{-1}$；传感器输出的局部矢量（加速度、角速度、力/力矩）与局部四元数在返回给 `model.js` 前 MUST 换算回 Mica 局部右手系与对应单位（mm、$\text{mm/s}^2$、rad/s、N、$\text{N}\cdot\text{m}$）。
2. **轮式摩擦与求解器默认值**：
   - MJCF 编译时启用 `cone="elliptic"`（椭圆摩擦锥）与 `integrator="implicitfast"`（推荐 `noslip_iterations` 按需开启），以保证小车转弯、差速原地旋转及静止停泊时的真实静/滚/扭摩擦。
   - 若材料声明了非零扭转或滚动摩擦，碰撞体 `condim` 自动提升为 `4`（含扭转）或 `6`（含滚动与扭转）；仅滑动摩擦时使用 `condim="3"`。
3. **可复现噪声种子**：
   - 传感器白噪声伪随机数生成器 MUST 由 `(simulationSeed, instanceId, sensorId)` 确定性播种，确保相同输入序列与 `reset()` 后产生完全一致的传感器波形。

## 运行时

### 准备与生命周期

1. **文档校验与无头提取**：Simulation Worker 收到 `.scene3d` 快照与锁定器件包后，按父先于子的拓扑顺序以无头模式执行所有实例的 `view3d.js`，生成 `View3DPlacement` 列表并执行刚体挂载校验（[RFC 0030](./0030-scene-3d-document.md)）及物理声明校验。
2. **双引擎联合编译**：
   - 电气侧：由有效 `connections` 推导 `FusedNet` 网表，解析器件属性与 `program`/`firmware`/`disk` 资源（复用 [RFC 0025](./0025-fused-runtime.md) 与 [RFC 0029](./0029-disk-properties.md) 资源网关），创建电气 `Board` 与各器件 `ModelInstance`。
   - 物理侧：将 `.scene3d` `physics` 配置、各实例刚体树、`mounts` 合并质量与质心、碰撞体、关节、执行器与传感器编译为 `CompiledPhysicsScene`，交由 `PhysicsEngine.compile()` 生成 `PhysicsWorld`。
   - 注入桥接：为每个存在物理声明的实例构造专属 `ModelPhysicsBridge` 并注入 `ModelContext.physics`。
   - 电气分区 MAY 根据运行开始时的接线划分。每个电气分区包含完整的电气连通分量，所有分区共享同一个 `PhysicsWorld`。
3. **初始状态**：准备完成并上报初始刚体位姿帧后，联仿运行时进入 `paused` 状态（对齐 RFC 0025），等待宿主调用 `step()` 或 `resume()`。

### 精确模式的推进顺序

每次推进一个基准步长 `dt = physics.stepMs`（对应虚拟时间增量 `deltaPs = toTimePs(dt, 'ms')`）时，联仿运行时 MUST 按以下顺序推进：

1. **消费主线程外力扰动**：应用自上一帧以来队列中的 `PhysicsExternalWrench`（例如用户拖动施加推力）。
2. **电气步与执行器写入**：调用 `board.step(deltaPs)` 并依次执行各器件的 `model.sync(batch)`；电机/舵机模型在本步骤内通过 `ctx.physics.setActuator(...)` 写入扭矩、速度或目标角指令。
3. **物理子步积分**：调用 `physicsWorld.step(dt / 1000, substeps)` 推进刚体动力学。
4. **物理传感器回填**：刷新物理传感器读数，在各电气分区内按文档实例顺序同步调用 `model.syncPhysics?.(simTime)`。器件模型读取本次物理步完成后的状态，并为下一电气步更新内部状态与电气引脚意图。
5. **位姿快照下发与节流**：若距离上次向主线程发送位姿帧已达渲染节流间隔（默认 16.67 ms / 60 Hz），或本次为单步 `step()` 调用，通过零拷贝可转移缓冲区（或复用共享缓冲）向主线程发送 `PhysicsWorldPoseFrame`（以及需要更新的实例 `emissive` 等状态）。

### 快速模式的推进顺序

- 每个联仿步推进 `2_000_000_000` ps（2 ms），物理分四个 `500_000_000` ps（0.5 ms）子步积分。`stepMs` 与 `substeps` 保留用于精确模式。
- 支持分线程的场景中，电气分区与物理世界并行推进。物理积分使用步进开始前的执行器指令，电气计算读取上一份可用快照。
- 物理积分完成后即可分发传感器快照。各分区 MUST 在完成本步的电气计算后应用快照并调用 `syncPhysics`。本步产生的执行器指令用于下一物理步。
- 运行时 MUST 等待本步物理、电气和反馈全部完成才可进入下一步。计算跟不上目标倍率时，虚拟时间按实际完成的联仿步推进。
- 需要直接访问物理世界（例如相机取帧）或宿主未提供分线程能力的场景，MUST 沿用精确模式的执行顺序，步长和物理子步仍由快速模式规定。

### 主线程渲染同步、复位与故障处理

- **主线程位姿应用**：主线程收到 `PhysicsWorldPoseFrame` 后，根据 `bodyIndex(instanceId, bodyId)` 批量更新 `RenderScene` 中各刚体组的世界/局部变换；挂载在刚体上的子器件自动随父级场景图移动，同时触发 `WiringLayer` 跟随重绘导线。
- **调试可视化**：3D 编辑器的 `DebugOverlay` SHOULD 在调试面板提供开关，用于展示碰撞体线框、合并后刚体质心与主轴标记、关节旋转/平动轴、以及运行期接触法向力箭头。
- **外力交互**：运行态视口仅通过 RPC 向 Worker 投递 `PhysicsExternalWrench`，MUST NOT 改动持久化 `.scene3d` 文档。
- **抓取更新**：指定 `drag` 时，消息只控制抓取。每个世界 MUST 按物理步跟随唯一的最新目标；同一刚体和模式的更新保留初始抓取点，切换刚体或模式时重新抓取。
- **抓取方式**：`stable` 使自由运动的组合体跟随目标位移并抑制相对初始姿态的旋转；`point` 和固定基座机构按局部抓取点施力。
- **抓取结束**：视口在松开或取消时发送 `drag: null`。物理世界在收到匹配的释放消息或重置时 MUST 清除抓取目标。
- **扶正**：`upright: true` 请求按仿真时间抬升、摆正并放回所选刚体所属的自由组合体，尽量保留水平位置与朝向。固定基座机构忽略此请求。
- **辅助结束**：扶正与抓取互相替代，重置清除辅助状态。扶正 MUST 在接触支撑面并短暂稳定后或超时后逐渐撤力，保留器件运行状态。
- **复位（`reset`）与停止（`stop`）**：
  - `reset()` 同步重置电气 `Board`、将 `PhysicsWorld` 恢复到初始静止零速度位姿、清空执行器与外力队列并重置传感器噪声种子；
  - 停止运行回到编辑态时销毁 `PhysicsWorld` 与电路 `Board`（并按 RFC 0029 写回变更的 `disk` 镜像），恢复显示 `.scene3d` 编辑态初始位姿。
- **故障边界**：`syncPhysics()` 抛出未捕获异常、物理句柄越权访问、或物理引擎步进产生 `NaN` / `Infinity` 时，联仿运行时 MUST 立即停止推进并进入 `faulted` 状态，向上报诊断后等待修复与复位。

## 校验

静态校验在打开/编译物理场景前执行，运行时校验在 `create(ctx)`、`sync(batch)`、`syncPhysics()` 与 `PhysicsWorld.step()` 边界执行，诊断携带稳定代码、阶段与 JSON Pointer（文档错误）或实例/资源定位信息。

| 诊断码                       | 阶段            | 触发条件与定位                                                                                                   |
| ---------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------- |
| `physics/invalid-config`     | 文档校验        | `physics.accuracy` 不是 `fast` 或 `precise` 时定位到 `/physics/accuracy`。其他物理配置字段无效时定位到对应字段。 |
| `physics/invalid-collider`   | `create` / 装配 | 碰撞体尺寸非正、`convexHull` 顶点数不在 `[4, 256]`、材质摩擦/密度/恢复系数越界，或引用未知 `body`。              |
| `physics/missing-mass`       | 装配            | `dynamic` 刚体既未声明 `massKg`，其所属碰撞体集合（含挂载并入部分）也无法计算出正质量。                          |
| `physics/invalid-inertial`   | `create` / 装配 | `massKg <= 0`、`inertiaKgMm2` 含非正/非有限值、或 `comMm` 含非有限值（含在 `fixed` 刚体上非法声明）。            |
| `physics/invalid-joint`      | `create` / 装配 | 关节类型无效、`limits` 不满足 `min < max`、`damping`/`frictionLoss`/`armature` 为负，或引用未知刚体。            |
| `physics/invalid-actuator`   | `create` / 装配 | 执行器引用未知或 `fixed` 关节、`maxEffort <= 0`、`kp`/`kv < 0` 或 `gear === 0`。                                 |
| `physics/invalid-sensor`     | `create` / 装配 | `imu` 引用未知 `body`，`encoder` 引用未知或 `fixed` 关节，`contactSensor` 引用未知碰撞体，或噪声标准差为负。     |
| `physics/unknown-handle`     | 运行期          | `model.js` 通过 `ctx.physics` 访问未在本实例注册的资源 ID 或资源类型不匹配。                                     |
| `physics/contact-unresolved` | 装配            | 3D 导线端点触点不存在或 `connector` 不匹配，阻止建立电气连接与启动联仿，定位到 `/connections/{i}/{side}`。       |
| `physics/engine-load-failed` | 准备            | MuJoCo WASM 模块加载失败或生成的 MJCF 模型未能通过物理引擎编译。                                                 |
| `physics/diverged`           | 运行期          | 物理步进后刚体位姿、速度或传感器读数出现 `NaN` / `Infinity`，立即进入 `faulted`。                                |

## 示例

以下以**双轮自平衡车**为例展示 `.scene3d` 配置、`view3d.js` 物理声明与 `model.js` 同步桥接的协同写法。

### 1. `.scene3d` 场景文档片段

```json
{
  "version": 2,
  "physics": {
    "accuracy": "precise",
    "gravityMmS2": [0, -9806.65, 0],
    "stepMs": 1,
    "substeps": 2,
    "ground": {
      "enabled": true,
      "yMm": 0,
      "friction": [0.9, 0.005, 0.0002],
      "restitution": 0
    }
  },
  "dependencies": {
    "bot:balance-chassis": {
      "version": "1.0.0",
      "integrity": "sha256:1111111111111111111111111111111111111111111111111111111111111111"
    },
    "bot:mpu6050": {
      "version": "1.0.0",
      "integrity": "sha256:2222222222222222222222222222222222222222222222222222222222222222"
    },
    "bot:stm32": {
      "version": "1.0.0",
      "integrity": "sha256:3333333333333333333333333333333333333333333333333333333333333333"
    }
  },
  "instances": [
    {
      "id": "car-1",
      "device": "bot:balance-chassis",
      "name": "平衡车底盘",
      "pose": { "positionMm": [0, 34, 0], "orientation": [0, 0, 0, 1] }
    },
    { "id": "mcu-1", "device": "bot:stm32", "name": "主控板" },
    { "id": "imu-1", "device": "bot:mpu6050", "name": "姿态传感器" }
  ],
  "mounts": [
    {
      "child": "mcu-1",
      "parent": { "instance": "car-1", "body": "frame" },
      "localPose": { "positionMm": [0, 75, 0], "orientation": [0, 0, 0, 1] }
    },
    {
      "child": "imu-1",
      "parent": { "instance": "car-1", "body": "frame" },
      "localPose": { "positionMm": [0, 42, 0], "orientation": [0, 0, 0, 1] }
    }
  ],
  "connections": [
    {
      "id": "8c5d9960-9d6a-4fb7-8a1f-44df621f9b01",
      "from": { "instance": "mcu-1", "connector": "i2c1", "contact": "scl" },
      "to": { "instance": "imu-1", "contact": "scl" }
    }
  ]
}
```

### 2. 平衡车底盘 `view3d.js`（解析圆柱轮、关节、力矩执行器与编码器）

```js
/** @param {import('@mica-js/sdk/view3d').View3DContext} ctx */
export function create(ctx) {
  const identity = [0, 0, 0, 1];
  const rotY90 = [0, Math.SQRT1_2, 0, Math.SQRT1_2]; // 将局部 +Z 轴旋至车身左右轴（±X）

  ctx.addBody({
    id: 'frame',
    kind: 'dynamic',
    massKg: 0.45,
    pose: { positionMm: [0, 0, 0], orientation: identity },
  });
  ctx.addCollider({
    id: 'frame-box',
    body: 'frame',
    pose: { positionMm: [0, 40, 0], orientation: identity },
    shape: { type: 'box', halfExtentsMm: [45, 45, 22] },
  });

  for (const [side, xMm] of [
    ['left', -62],
    ['right', 62],
  ]) {
    const wheelBody = `${side}-wheel`;
    const wheelJoint = `${side}-axle`;
    ctx.addBody({
      id: wheelBody,
      kind: 'dynamic',
      massKg: 0.08,
      pose: { positionMm: [xMm, 0, 0], orientation: rotY90 },
    });
    ctx.addCollider({
      id: `${side}-tire`,
      body: wheelBody,
      shape: { type: 'cylinder', radiusMm: 34, halfLengthMm: 10 },
      material: { friction: [1.1, 0.01, 0.0002], restitution: 0.02 },
    });
    ctx.addJoint({
      id: wheelJoint,
      parentBody: 'frame',
      childBody: wheelBody,
      kind: 'hinge',
      localPose: { positionMm: [xMm, 0, 0], orientation: rotY90 },
      damping: 0.002,
      armature: 0.0004,
    });
    ctx.addActuator({
      id: `${side}-motor`,
      joint: wheelJoint,
      mode: 'torque',
      maxEffort: 1.5,
    });
    ctx.addEncoder({ id: `${side}-enc`, joint: wheelJoint });
  }

  return {};
}
```

### 3. IMU 器件 `view3d.js` 与 `model.js`（兼容 2D 与 3D 联仿）

```js
// view3d.js
export function create(ctx) {
  ctx.addBody({
    id: 'pcb',
    kind: 'fixed',
    pose: { positionMm: [0, 0, 0], orientation: [0, 0, 0, 1] },
  });
  ctx.addImu({
    id: 'imu',
    body: 'pcb',
    pose: { positionMm: [0, 2, 0], orientation: [0, 0, 0, 1] },
    noise: { accelStdMmS2: 15, gyroStdRadS: 0.002 },
  });
  ctx.addContact({ id: 'scl', body: 'pcb', pinId: 'SCL', positionMm: [-2.54, 1, 6] });
  return {};
}
```

```js
// model.js（同时兼容 2D 与 3D）
export function create(ctx) {
  let latestAccel = [0, 9806.65, 0];
  let latestGyro = [0, 0, 0];

  return {
    methods: {
      // 2D 模式下仍可由脚本或调试工具注入姿态数据
      setDebugSample({ accelMmS2, gyroRadS }) {
        latestAccel = accelMmS2;
        latestGyro = gyroRadS;
        return null;
      },
    },
    sync(_batch) {
      // 将 latestAccel / latestGyro 映射到 I2C 寄存器响应逻辑
    },
    syncPhysics(_simTime) {
      const sample = ctx.physics?.readImu('imu');
      if (sample === undefined) return;
      latestAccel = sample.accelMmS2;
      latestGyro = sample.gyroRadS;
    },
    dispose() {},
  };
}
```

## 关联

- [RFC 0001](./0001-virtual-time.md)：规定 `TimePs` 整数皮秒虚拟时钟与调度边界。
- [RFC 0002](./0002-electrical-model.md)：规定电阻电气网络求解与引脚采样语义。
- [RFC 0020](./0020-unified-device-package.md)：规定统一器件包清单与 `entries.view3d` 入口。
- [RFC 0021](./0021-device-model-api.md)：规定器件模型 `ModelContext`、`methods`、`events` 与实例生命周期；本文在其上扩展可选的 `physics` 同步桥接与 `syncPhysics`。
- [RFC 0025](./0025-fused-runtime.md)：规定仿真运行态生命周期、`paused`/`running`/`faulted` 状态机与资源网关。
- [RFC 0030](./0030-scene-3d-document.md)：规定 `.scene3d` 版本 2 基础文档、安装关系、导线与坐标系单位。
- [RFC 0031](./0031-automatic-board-fusion.md)：规定电气网表的自动板级融合优化，3D 接线推导网表直接复用该能力。

### 变更记录

- 2026-12-13：为避免偏心抓取失稳并在实验中恢复倒地物体，增加按物理步跟随的抓取目标、释放与扶正语义。关联议题 [#355](https://github.com/x-botlab/mica-js/issues/355)。

- 2026-12-09：初版草案，定义 `.scene3d` 物理世界配置、`entries.view3d` 动力学与传感器扩展、3D 接线电气装配、`ModelContext.physics` 同步桥接、以及 MuJoCo WASM 电气-物理锁步联仿契约。
- 2026-12-12：为多 MCU 场景增加 `physics.accuracy` 与并行推进契约。版本 2 文档省略该字段时采用 `fast`，需要沿用原有时序和配置步长的场景可显式选择 `precise`。关联议题 [#355](https://github.com/x-botlab/mica-js/issues/355)。
