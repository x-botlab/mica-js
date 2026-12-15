# @mica-js/backend

引擎无关的 Mica 多后端协议契约、统一客户端与跨语言 CBOR 传输层（参见 [RFC 0036](../../docs/rfc/0036-multi-backend-protocol.md)）。

## 核心能力

- **统一服务契约**：定义 `mica.backend.sim.v1`、`mica.backend.debug.v1`、`mica.backend.host.v1` 与可选 L2 网络桥接 `mica.backend.net.v1`，解耦 `@mica-js/editor/scene-3d` 工作台与具体仿真后端（浏览器 Worker 或本机原生后端）。
- **连接与会话复用**：提供 `createBackendConnection` / `createBackendClient`，支持单条连接内多次 `start -> advance / reset -> stop -> start` 复用与 `pause()` 抢占步进。
- **多传输适配**：提供 WebSocket + CBOR、浏览器安全 Stdio 帧定界 CBOR 与 Node/Electron/Agent Sidecar 启动器（`@mica-js/backend/node`）。
- **跨语言 Wire 编码**：零依赖实现 RFC 8949 CBOR 与 RFC 8746 小端 TypedArray 标签，原生保真 `Float32Array`、`Uint8Array` 与 64 位 `TimePs`。
- **共享一致性测试**：提供 `@mica-js/backend/conformance`（`defineBackendConformanceSuite`），以同一套 TCK 验证浏览器与本机原生后端行为等价。

## 公开入口

| 子路径                         | 适用环境        | 主要导出                                                                                                                                    |
| ------------------------------ | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `@mica-js/backend`             | 浏览器 / 通用   | 协议服务定义、`createBackendConnection`、`createBackendClient`、`createWebSocketBackend`、`createStdioRpcPort`、`encodeCbor` / `decodeCbor` |
| `@mica-js/backend/conformance` | 测试 / 通用     | `defineBackendConformanceSuite`                                                                                                             |
| `@mica-js/backend/node`        | Node / Electron | `createStdioBackend`、`createNodeStdioRpcPort`                                                                                              |

## 用法示例

```typescript
import { createStdioBackend } from '@mica-js/backend/node';

const backend = createStdioBackend({
  command: './path/to/native-backend',
});

const capabilities = await backend.handshake();
const run = await backend.startRun({ document, placements, registry });
await run.advance(10, { snapshot: { pose: true, electrical: true } });
await run.stop();
await run.dispose();
```
