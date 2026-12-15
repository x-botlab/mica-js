# 多后端联仿协议与传输契约

- Start Date: 2026-12-14
- Reference Issues: #493
- Implementation PR: —

本文规定 3D 工作台、自动化测试台与仿真后端之间的引擎无关协议契约，使统一工作台与统一器件包（[RFC 0020](./0020-unified-device-package.md)、[RFC 0021](./0021-device-model-api.md)）可透明运行在浏览器内 Web 后端或本机原生后端之上。本文中的 `MUST` / `MUST NOT` 表示强制要求，`SHOULD` / `SHOULD NOT` 表示推荐或劝阻，`MAY` 表示可选能力。

## 声明

### 职责边界与零改动兼容

1. **宿主侧**：负责场景文档编辑、3D 渲染与走线、提取纯数据 `View3DPlacement[]` 与地面纹理栅格、托管 HTML 视图与音频，并通过宿主服务向后端提供器件包清单、文件字节、外部资源、`disk` 镜像、固件产物及可选 L2 网络交换。
2. **后端侧**：负责以 `TimePs` 为唯一虚拟时间权威推进电气-物理联仿、原样执行器件 `model.js`、完整支持全部 12 类传感器与观测采样、按遥测配置推送帧与快照，并按能力声明提供机器级调试。
3. **强制能力范围**：`supportedScenes` 包含 `'scene3d'` 的 v1 后端 MUST 完整支持 `imu`、`encoder`、`sampleRay`、`contact`、`magneticField`、`gnss`、`camera`、`rayArray`、`forceTorque`、`weld`、`scalarField`、`beacon` 共 12 类传感器、场景观测快照、`groundRaster` 与电压基准列表 `references`。

### 能力协商（`BackendCapabilities`）

| 字段                 | 类型                          | 必填 | 约束                                                        |
| -------------------- | ----------------------------- | ---- | ----------------------------------------------------------- |
| `protocolVersion`    | `1`                           | 是   | 固定主版本号 `1`                                            |
| `backendId`          | `string`                      | 是   | 非空后端实现标识                                            |
| `backendVersion`     | `string`                      | 是   | 非空语义版本号                                              |
| `supportedScenes`    | `readonly BackendSceneKind[]` | 是   | 非空列表，取 `'scene3d' \| 'circuit'`，v1 MUST 含 `scene3d` |
| `parallelPartitions` | `boolean`                     | 是   | 是否支持多电气分区并行推进                                  |
| `debug`              | `boolean`                     | 是   | 为 `true` 时后端 MUST 同时注册 `mica.backend.debug.v1`      |
| `hardwareBridge`     | `boolean`                     | 是   | 是否支持本机硬件外设桥接                                    |
| `maxTimeScale`       | `number`                      | 是   | 正有限数，后端支持的最大仿真时间倍率                        |

### 启动请求与遥测配置

`BackendStartRequest` 字段如下：

| 字段               | 类型                               | 必填 | 约束                                                                                                |
| ------------------ | ---------------------------------- | ---- | --------------------------------------------------------------------------------------------------- |
| `scene`            | `BackendSceneInput`                | 是   | `scene.kind === 'scene3d'` 含 `document`、`placements`（必填）、可选 `groundRaster` 与 `references` |
| `simulationSeed`   | `number`                           | 否   | 仿真随机数种子整数                                                                                  |
| `timeScale`        | `number`                           | 否   | 初始时间倍率，正有限数                                                                              |
| `maxVirtualTimePs` | `TimePs`                           | 否   | 虚拟时间上限，须为正有限整数皮秒                                                                    |
| `telemetry`        | `BackendTelemetryConfig`           | 否   | 初始流式遥测开关（`poseThrottleMs`、`physicsDebug`、`electrical`、`sensorDebug`）                   |
| `hostCapabilities` | `BackendHostCapabilities`          | 否   | 声明宿主提供的回调能力（`resolveResource`、`readDisk`、`writeDisk`、`programProjects`、`network`）  |
| `binaryOverrides`  | `readonly BackendBinaryOverride[]` | 否   | 按 `(instanceId, property)` 覆盖二进制属性字节                                                      |
| `engineOptions`    | `Readonly<Record<string, Value>>`  | 否   | 引擎私有初始化选项，不得覆盖标准协议字段                                                            |

- 针对 `firmware` 与内存型 `program` 属性，后端 MUST 依据器件清单的 `addressSpaces` 与装载参数解析为分段固件映像；针对 `binary` 与 `image` 属性，MUST 原样交付为只读字节视图。

### RPC 服务契约

协议复用统一 `RpcPort` 与 6 类 `RpcMessage`，定义以下四个命名服务：

| 服务 ID                 | 方向        | 职责                                                                                                |
| ----------------------- | ----------- | --------------------------------------------------------------------------------------------------- |
| `mica.backend.sim.v1`   | 宿主 → 后端 | 能力握手、会话启停、可控步进与快照读取、模型方法调用、外力施加、状态与遥测订阅                      |
| `mica.backend.host.v1`  | 后端 → 宿主 | 器件包清单打开与批量文件读取、资源解析、[RFC 0029](./0029-disk-properties.md) `disk` 与程序产物解析 |
| `mica.backend.debug.v1` | 宿主 → 后端 | 条件机器级调试服务，完整对齐 [RFC 0034](./0034-workbench-debug-host.md)                             |
| `mica.backend.net.v1`   | 宿主 ↔ 后端 | 可选 L2 Ethernet II 网口绑定、链路事件与帧收发桥接                                                  |

```ts
export interface IBackendSimService {
  handshake(): Promise<BackendCapabilities>;
  start(request: BackendStartRequest): Promise<BackendStartResult>;
  callModelMethod(instanceId: string, method: string, params: Value): Promise<Value>;
  applyExternalWrench(wrench: PhysicsExternalWrench): Promise<void>;
  setTelemetry(patch: BackendTelemetryConfig): Promise<void>;
  advance(steps: number, options?: BackendAdvanceOptions): Promise<BackendAdvanceResult>;
  getState(): Promise<BackendRunState>;
  readSnapshot(query: BackendSnapshotQuery): Promise<BackendSnapshot>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  setTimeScale(scale: number): Promise<void>;
  reset(): Promise<BackendSnapshot>;
  stop(): Promise<void>;
  dispose(): Promise<void>;
  onDidStateChange(listener: (state: BackendRunState) => void): () => void;
  onDidPoseFrame(listener: (frame: PhysicsWorldPoseFrame) => void): () => void;
  onDidElectricalSnapshot(listener: (snapshot: Scene3DElectricalSnapshot) => void): () => void;
  onDidSensorDebugSnapshot(listener: (snapshot: PhysicsSensorDebugSnapshot) => void): () => void;
  onDidModelEvent(listener: (event: RuntimeModelEvent) => void): () => void;
  onDidDiagnostic(listener: (diagnostic: RuntimeDiagnostic) => void): () => void;
  onDidFault(listener: (fault: BackendFault) => void): () => void;
}

export interface IBackendHostService {
  open(lock: DeviceLock): Promise<Readonly<Record<string, PackageFile>>>;
  read(lock: DeviceLock, paths: readonly string[]): Promise<Readonly<Record<string, Uint8Array>>>;
  resolveResource(request: ResourceRequest): Promise<Uint8Array>;
  readDisk(path: string): Promise<Uint8Array>;
  writeDisk(path: string, bytes: Uint8Array): Promise<void>;
  resolveProgram(projectId: string, target: ProgramTarget): Promise<ProgramArtifact>;
}

export interface IBackendNetHostService {
  attachPort(spec: BackendNetPortSpec): Promise<BackendNetPortInfo>;
  updatePort(
    portId: string,
    patch: { readonly linkUp?: boolean; readonly segment?: string },
  ): Promise<void>;
  detachPort(portId: string): Promise<void>;
  sendFrames(frames: readonly BackendNetFrame[]): Promise<void>;
  onDidReceiveFrames(listener: (frames: readonly BackendNetFrame[]) => void): () => void;
  onDidLinkChange(listener: (event: BackendNetLinkEvent) => void): () => void;
}
```

### 跨语言 Wire 编码

- **浏览器内传输**：`RpcPort` 承载于 `MessagePort`，二进制 TypedArray 通过 `Transferable` 零拷贝传递。
- **WebSocket + CBOR**：使用二进制 WebSocket 帧传输定长 CBOR（RFC 8949），TypedArray 统一使用 RFC 8746 小端标签（`Uint8Array` 为 `major type 2`/`tag 64`、`Uint16Array` 为 `69`、`Uint32Array` 为 `70`、`Int8Array` 为 `72`、`Int16Array` 为 `77`、`Int32Array` 为 `78`、`Float32Array` 为 `85`、`Float64Array` 为 `86`），解码端 MUST 校验对齐整除性与无尾随字节。
- **Stdio 帧定界 CBOR**：每条消息 MUST 采用「4 字节小端 `uint32` 长度 + 定长 CBOR 负载」帧格式，默认最大帧长 `64 MiB`；日志仅写入 `stderr`；`stdin` EOF 触发干净退出。
- **空值与整数**：`undefined` 属性（含 `void` 返回值）MUST 编码为 CBOR `0xf7`；64 位整数（含皮秒 `TimePs`）使用 CBOR `major type 0/1` 且位于 JS 安全整数范围 `[0, 2^53 - 1]`；Map 键 MUST 为 UTF-8 文本串。

## 运行时

1. **握手与启动**：宿主先在本地注册 `mica.backend.host.v1`（及可选 `mica.backend.net.v1`）并订阅 `mica.backend.sim.v1` 事件，随后调用 `start(request)`。后端通过 `host.open(lock)` 与 `host.read(lock, paths)` 按需批量拉取包文件并可在连接生命周期内缓存只读字节；完成初始化后返回 `initialSnapshot`、`initialDiagnostics` 与初始状态。
2. **可控步进与抢占**：`advance(steps, options?)` 在同一串行边界内按步推进联仿，支持 `sampleEverySteps` 周期采样、`emitTelemetry` 开关及结束原子 `snapshot`；`pause()` 绕过命令序列化锁，可立即抢占执行中的 `advance()` 并使其以 `stopReason: 'paused'` 返回。
3. **遥测 Patch 与原子快照**：`setTelemetry(patch)` 采用浅合并语义，未传入字段维持不变，`sensorDebug: null` 清空调试订阅；`readSnapshot(query)` 在不推进虚拟时间的前提下原子读取当前位姿、电气、调试与传感器数组样本。
4. **L2 网络桥接时序**：器件打开网口期间由宿主通过 `attachPort` 分配端口（`portId = "${instanceId}:${interfaceId}"`）；步进间隙非阻塞冲刷模型发送队列并调用 `sendFrames`；来自宿主的接收帧与链路状态变更先入环队列，统一在下一步仿真边界同步交付器件模型，避免步内重入。
5. **会话复用与断连综合**：`stop()` 停止当前运行、释放网口并回写脏 `disk`，随后使后端回到 `idle` 以在同一连接上复用后续 `start()`；非预期传输关闭（WebSocket 断开、Stdio EOF 或进程退出）MUST 触发传输层 `'close'`，拒绝未决调用并上报错码 `backend/disconnected`。

## 校验

| 错误码                         | 触发条件                                                    |
| ------------------------------ | ----------------------------------------------------------- |
| `backend/incompatible-version` | 握手或启动协商的协议版本不受支持，或启动超时限/参数无效     |
| `backend/invalid-state`        | 在未激活运行、非法状态转换或缺失调试器下执行控制或调试请求  |
| `backend/disconnected`         | RPC 传输通道在 `dispose()` 完成前意外断开或帧解码损坏       |
| `physics/unknown-handle`       | `readSnapshot` 请求不存在的实例或传感器句柄                 |
| `net/port-not-found`           | 操作未绑定或已释放的 L2 网口 `portId`                       |
| `net/mtu-exceeded`             | 提交的 L2 Ethernet II 帧负载超过网口 MTU 上限               |
| `net/host-unavailable`         | 宿主未声明或未就绪 `mica.backend.net.v1` 能力而请求网络桥接 |

## 示例

```json
{
  "protocolVersion": 1,
  "backendId": "remote-native",
  "backendVersion": "0.1.0",
  "supportedScenes": ["scene3d"],
  "parallelPartitions": true,
  "debug": true,
  "hardwareBridge": true,
  "maxTimeScale": 16
}
```

```json
{
  "scene": {
    "kind": "scene3d",
    "document": {
      "version": 2,
      "dependencies": {},
      "instances": [],
      "mounts": [],
      "connections": []
    },
    "placements": [],
    "references": []
  },
  "simulationSeed": 42,
  "timeScale": 1,
  "maxVirtualTimePs": 10000000000000,
  "telemetry": {
    "poseThrottleMs": 8,
    "physicsDebug": false,
    "electrical": false,
    "sensorDebug": null
  },
  "hostCapabilities": {
    "resolveResource": true,
    "readDisk": true,
    "writeDisk": true,
    "programProjects": true,
    "network": true
  },
  "binaryOverrides": [],
  "engineOptions": {}
}
```

## 范围

- 虚拟时间单位 `TimePs` 与精度由 [RFC 0001](./0001-virtual-time.md) 规定。
- 统一器件包结构、模型同步 API 与宿主资源解析分别由 [RFC 0020](./0020-unified-device-package.md)、[RFC 0021](./0021-device-model-api.md) 与 [RFC 0028](./0028-workbench-host-resources.md) 规定。
- 固件与 `disk` 属性格式与写回时机由 [RFC 0026](./0026-firmware-properties.md) 与 [RFC 0029](./0029-disk-properties.md) 规定。
- `.scene3d` 文档格式、3D 物理模型及 12 类传感器语义由 [RFC 0030](./0030-scene-3d-document.md) 与 [RFC 0032](./0032-scene-3d-physics-and-cosim.md) 规定。
- 机器级调试接口与诊断码由 [RFC 0034](./0034-workbench-debug-host.md) 规定。

## 关联

- [RFC 0020](./0020-unified-device-package.md)：统一器件包结构。
- [RFC 0021](./0021-device-model-api.md)：器件同步模型契约。
- [RFC 0029](./0029-disk-properties.md)：持久磁盘镜像读写。
- [RFC 0032](./0032-scene-3d-physics-and-cosim.md)：3D 物理建模与电气-物理联仿。
- [RFC 0034](./0034-workbench-debug-host.md)：工作台调试宿主接口。
