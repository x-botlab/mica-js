# 多后端联仿协议与传输契约

- Start Date: 2026-12-14
- Reference Issues: —
- Implementation PR: —

本文规定 3D 工作台与仿真后端之间的引擎无关协议契约，使统一工作台与未改动的统一器件包（[RFC 0020](./0020-unified-device-package.md)、[RFC 0021](./0021-device-model-api.md)）可透明运行在浏览器内 Web 后端或本机原生后端（如 `mica-bedrock`）之上。本文中的 `MUST` / `MUST NOT` 表示强制要求，`SHOULD` / `SHOULD NOT` 表示推荐或劝阻，`MAY` 表示可选能力。

## 声明

### 职责边界与零改动兼容

1. **工作台侧**：负责 `.scene3d` 文档编辑、3D 渲染与走线、在前端执行器件 `entries.view3d`（`view3d.js`）提取纯数据 `View3DPlacement[]`、托管 HTML 视图与音频，并向后端提供器件包、资产、`disk` 镜像与固件产物。
2. **后端侧**：负责以 `TimePs` 为唯一虚拟时间权威推进电气-物理联仿、原样执行器件 `model.js`、采集物理/电气/传感器遥测并按能力开关提供机器级调试；后端通过 `BackendStartRequest.placements` 消费前端提取好的 3D 物理与触点声明，无需在原生进程中执行 `view3d.js`。
3. **向后兼容**：既有浏览器端 `startRun` 工厂、Worker 客户端与协议重导出保持可用，工作台通过可选 `backend` 入口统一接入多后端。

### 能力协商（`BackendCapabilities`）

每个后端 MUST 实现 `handshake()` 并在 `start()` 返回结果中附带 `capabilities`：

| 字段                 | 类型    | 必填 | 约束                                                   |
| -------------------- | ------- | ---- | ------------------------------------------------------ |
| `protocolVersion`    | `1`     | 是   | 固定主版本号 `1`                                       |
| `backendId`          | string  | 是   | 非空后端标识，如 `'web-mujoco'` 或 `'mica-bedrock'`    |
| `backendVersion`     | string  | 是   | 非空实现语义版本号                                     |
| `parallelPartitions` | boolean | 是   | 是否支持多电气分区并行推进                             |
| `debug`              | boolean | 是   | 为 `true` 时后端 MUST 同时注册 `mica.backend.debug.v1` |
| `hardwareBridge`     | boolean | 是   | 是否支持本机真实硬件外设桥接                           |
| `maxTimeScale`       | number  | 是   | 正有限数，后端支持的最大仿真时间倍率                   |

### 引擎无关选项与启动契约

引擎专属配置（例如 Web 后端的 `wasmUrl`，或本机原生后端的本地快路径键 `localPackageDirs`、`localPackageRoots`、`localDiskPaths`）MUST 通过 `BackendStartRequest.engineOptions` 传递，MUST NOT 污染通用协议字段。

- `BackendBinaryOverride`（`instanceId`、`property`、`bytes`）用于按实例覆盖二进制属性：针对 `firmware` 与内存型 `program` 属性，后端 MUST 依据器件清单的 `addressSpaces` 与默认装载参数将原始 BIN 或 Intel HEX 字节解析为分段固件映像 `{ segments }`；针对 `binary` 属性，后端 MUST 原样交付为 `Uint8Array`。
- 具有本地文件系统访问权限的原生后端在配置 `localPackageDirs`、`localPackageRoots` 或 `localDiskPaths` 时，本地快路径优先于 `mica.backend.host.v1` 远程读取，且 MUST 校验相对路径并拒绝向根目录之外的路径穿越访问。

```ts
export interface BackendStartRequest {
  readonly document: Scene3DDocument;
  readonly placements?: readonly View3DPlacement[];
  readonly simulationSeed?: number;
  readonly poseThrottleMs?: number;
  readonly debugTelemetry?: boolean;
  readonly timeScale?: number;
  readonly maxVirtualTimePs?: TimePs | undefined;
  readonly hasResolveResource?: boolean;
  readonly hasReadDisk?: boolean;
  readonly hasWriteDisk?: boolean;
  readonly hasProgramProjects?: boolean;
  readonly binaryOverrides?: readonly BackendBinaryOverride[];
  readonly engineOptions?: Readonly<Record<string, Value>>;
}

export interface BackendStartResult {
  readonly bodyOrder: readonly Scene3DBodyRef[];
  readonly models: readonly BackendModelDescriptor[];
  readonly debugTargets?: readonly DebugTargetDescriptor[];
  readonly initialFrame: PhysicsWorldPoseFrame;
  readonly capabilities?: BackendCapabilities;
}
```

### RPC 服务契约

协议复用统一 `RpcPort` 与 6 类 `RpcMessage`（`call` / `listen`、`unlisten`、`result`、`error` / `subscription-error`、`event`、`close`），约定以下三个命名服务：

| 服务 ID                 | 方向        | 职责                                                                              |
| ----------------------- | ----------- | --------------------------------------------------------------------------------- |
| `mica.backend.sim.v1`   | 宿主 → 后端 | 能力握手、会话启停、模型方法调用、外力施加、时间控制、状态订阅                    |
| `mica.backend.debug.v1` | 宿主 → 后端 | 可选机器级调试服务，完整对齐 [RFC 0034](./0034-workbench-debug-host.md)           |
| `mica.backend.host.v1`  | 后端 → 宿主 | 器件包读取、资源解析、[RFC 0029](./0029-disk-properties.md) `disk` 与程序产物解析 |

```ts
export interface IBackendSimService {
  handshake(): Promise<BackendCapabilities>;
  start(request: BackendStartRequest): Promise<BackendStartResult>;
  callModelMethod(instanceId: string, method: string, params: Value): Promise<Value>;
  applyExternalWrench(wrench: PhysicsExternalWrench): void;
  setDebugTelemetry(enabled: boolean): void;
  setElectricalProbe(enabled: boolean): void;
  setSensorDebug(request: PhysicsSensorDebugRequest | undefined): void;
  step(steps?: number): Promise<void>;
  resume(): Promise<void>;
  pause(): Promise<void>;
  setTimeScale(scale: number): void;
  reset(): Promise<void>;
  dispose(): Promise<void>;
  onDidPoseFrame(listener: (frame: PhysicsWorldPoseFrame) => void): () => void;
  onDidReachTimeLimit(listener: (event: Scene3DTimeLimitEvent) => void): () => void;
  onDidElectricalSnapshot(listener: (snapshot: Scene3DElectricalSnapshot) => void): () => void;
  onDidSensorDebugSnapshot(listener: (snapshot: PhysicsSensorDebugSnapshot) => void): () => void;
  onDidModelEvent(listener: (event: RuntimeModelEvent) => void): () => void;
  onDidFault(listener: (fault: BackendFault) => void): () => void;
}

export interface IBackendHostService {
  open(lock: DeviceLock): Promise<Readonly<Record<string, PackageFile>>>;
  read(lock: DeviceLock, path: string): Promise<Uint8Array>;
  resolveResource(request: ResourceRequest): Promise<Uint8Array>;
  readDisk(path: string): Promise<Uint8Array>;
  writeDisk(path: string, bytes: Uint8Array): Promise<void>;
  resolveProgram(projectId: string, target: ProgramTarget): Promise<ProgramArtifact>;
}
```

`IBackendDebugService` 的方法与事件签名与 [RFC 0034](./0034-workbench-debug-host.md) 的 `IWorkbenchDebugService` 一致（含器件级 `pause(instanceId)`、`continue(instanceId)`、`reset(instanceId, options?)` 与 `DebugContinueEvent`），其中 `getTargets()` 在 `start()` 返回的 `debugTargets` 或 `onDidChangeTargets` 快照之间保持同步。

### 跨语言 Wire 编码

- **浏览器内 Web 后端**：`RpcPort` 直接承载于 `MessagePort`，`Uint8Array`、`Float32Array` 等二进制缓冲通过 `Transferable` 零拷贝传递。
- **本机原生后端（WebSocket + CBOR）**：`RpcPort` 通过二进制 WebSocket 帧传输 **CBOR（RFC 8949）** 编码的 `RpcMessage`：
  - 所有 TypedArray 使用 **RFC 8746 小端标签**编码，解码时 MUST 校验多字节视图的字节长度整除性：

| 类型                | CBOR 标签 / 主类型         | 字节对齐 |
| ------------------- | -------------------------- | -------- |
| `Uint8Array`        | major type `2` 或 tag `64` | 1        |
| `Uint8ClampedArray` | tag `68`                   | 1        |
| `Uint16Array`       | tag `69`（little-endian）  | 2        |
| `Uint32Array`       | tag `70`（little-endian）  | 4        |
| `Int8Array`         | tag `72`                   | 1        |
| `Int16Array`        | tag `77`（little-endian）  | 2        |
| `Int32Array`        | tag `78`（little-endian）  | 4        |
| `Float32Array`      | tag `85`（little-endian）  | 4        |
| `Float64Array`      | tag `86`（little-endian）  | 8        |

- **本机原生后端（Stdio 帧定界 CBOR）**：适用于由宿主拉起的本机伴生进程（Sidecar）场景，每条经由 `stdin` / `stdout` 传输的 RPC 消息 MUST 采用「4 字节小端无符号整数（`uint32`）负载长度 + 定长编码 CBOR 负载」帧格式；帧长为 `0` 或超出最大帧长限制（默认 `64 MiB`）时 MUST 关闭传输通道并上报错；`stdin` EOF MUST 触发会话干净退出；后端运行日志 MUST 仅输出到 `stderr` 而不得污染 `stdout`。

- 帧内所有数组、字节串、文本串与 Map MUST 使用确定长度（definite-length）CBOR 编码，且 Map 键 MUST 为 UTF-8 文本串。
- `TimePs`、地址与长度等整数字段 MUST 保持在 JS 安全整数范围 `[0, 2^53 - 1]` 内。
- 64 位整数（包含皮秒级 `TimePs`）使用 CBOR 64 位无符号/负整数（major type `0` / `1`）编码。
- Map 中值为 `undefined` 的属性（包括 `void` RPC 返回 `{ kind: 'result', id, value: undefined }`）MUST 编码为 CBOR `undefined`（`0xf7`）以保留 `Object.hasOwn(msg, 'value')` 键存在性。
- RPC `error` 与 `subscription-error` 消息 MAY 携带可选 `code?: string` 字段（解码端还原到 `Error.code`），用于跨进程透传 [RFC 0034](./0034-workbench-debug-host.md) `debug/*` 诊断码。
- 接收端解码单条 CBOR 帧时 MUST 校验无尾随多余字节；畸形 CBOR 帧或非预期传输层断连 MUST 通过 `onDidFault` 上报（其中非预期断连使用 `code: 'backend/disconnected'`）。

## 运行时

1. **握手阶段**：工作台或宿主 MAY 在启动仿真前调用 `handshake()` 获取 `BackendCapabilities`，据此展示后端能力或决定是否启用调试器与时间倍率上限。
2. **启动阶段**：宿主先在本地注册 `mica.backend.host.v1` 并订阅 `mica.backend.sim.v1` 事件，随后调用 `start(request)`。后端在 `start()` 期间通过 `mica.backend.host.v1` 按需拉取器件包、资源、磁盘与固件，返回 `BackendStartResult`。
3. **调试附着**：当 `capabilities.debug === true` 时，宿主获取 `mica.backend.debug.v1` 代理并在 `start()` 返回前完成 `getTargets()` 初始目标列表同步。
4. **运行控制与清理**：当后端以自动运行模式启动时，宿主在 `start()` 成功后立即调用 `resume()`（并在 `reset()` 后恢复）；`dispose()` 先尝试通知远端清理，再关闭底层 `MessagePort`、`WebSocket` 或 Stdio `stdin` 通道以等待伴生进程退出。

## 示例

```json
{
  "protocolVersion": 1,
  "backendId": "mica-bedrock",
  "backendVersion": "0.1.0",
  "parallelPartitions": true,
  "debug": true,
  "hardwareBridge": true,
  "maxTimeScale": 16
}
```

```json
{
  "document": {
    "version": 2,
    "dependencies": {},
    "instances": [],
    "mounts": [],
    "connections": []
  },
  "placements": [],
  "poseThrottleMs": 8,
  "timeScale": 1,
  "hasResolveResource": true,
  "hasReadDisk": true,
  "hasWriteDisk": true,
  "hasProgramProjects": true,
  "engineOptions": {
    "wasmUrl": "/assets/mujoco.wasm"
  }
}
```

## 范围

- 虚拟时间单位 `TimePs` 与合法范围由 [RFC 0001](./0001-virtual-time.md) 规定。
- 统一器件包目录清单与 `model.js` 接口由 [RFC 0020](./0020-unified-device-package.md) 与 [RFC 0021](./0021-device-model-api.md) 规定。
- 固件程序产物与解析接口由 [RFC 0026](./0026-firmware-properties.md) 规定。
- 器件持久化磁盘镜像读写由 [RFC 0029](./0029-disk-properties.md) 规定。
- `.scene3d` 文档格式与 3D 联仿物理模型、`View3DPlacement` 由 [RFC 0030](./0030-scene-3d-document.md) 与 [RFC 0032](./0032-scene-3d-physics-and-cosim.md) 规定。
- 机器级调试接口 `IWorkbenchDebugService` 与诊断码由 [RFC 0034](./0034-workbench-debug-host.md) 规定。

## 关联

- [RFC 0020](./0020-unified-device-package.md)：统一器件包结构。
- [RFC 0021](./0021-device-model-api.md)：器件同步模型契约。
- [RFC 0032](./0032-scene-3d-physics-and-cosim.md)：3D 物理建模与电气-物理联仿。
- [RFC 0034](./0034-workbench-debug-host.md)：工作台调试宿主接口。
