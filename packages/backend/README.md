# `@mica-js/backend`

引擎无关的 Mica 多后端协议、统一客户端与跨语言 CBOR/WebSocket RPC 传输层（RFC 0036）。

## 职责

- **协议契约**：定义 `IBackendSimService`、`IBackendDebugService`、`IBackendHostService` 与 `BackendCapabilities`，解耦 3D 工作台与具体仿真后端（浏览器 Web Worker / 本地原生 Rust `mica-bedrock`）。
- **统一客户端**：`createBackendClient(port, options)` 复用 `@mica-js/core/rpc`，同一套客户端代码同时适配 `MessagePort`（零拷贝 `Transferable`）与 `WebSocket`（CBOR 二进制帧）。
- **跨语言 Wire 编码**：零依赖实现 RFC 8949 CBOR 与 RFC 8746 TypedArray 标签，原生保真传输 `Float32Array`、`Uint8Array` 与 64 位整数 `TimePs`。跨语言 Golden Test Vectors 位于 `fixtures/cbor-wire-vectors.json`。
