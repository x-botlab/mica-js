# @mica-js/physics-mujoco

基于 MuJoCo WASM 的浏览器内 3D 物理与电气协同仿真后端，实现 `@mica-js/backend` 的 `Scene3DBackend` 契约，可直接接入 `@mica-js/editor/scene-3d` 或作为独立 Web Worker 运行。

## 核心能力

- **3D 刚体与机构仿真**：编译 `View3DPlacement[]` 与场景几何并在 MuJoCo WASM 中推进物理世界，支持外力施加与物理传感器（IMU、编码器、射线、触点、力/力矩等）。
- **电气—物理联动**：在同一虚拟时钟下协同推进 `@mica-js/simulator` 电气网络与器件模型。
- **多后端兼容**：通过 `createWebMujocoBackend` 对齐 `@mica-js/backend` 协议，同时保留向后兼容的 Worker 客户端接口。

## 用法示例

```typescript
import { createWebMujocoBackend } from '@mica-js/physics-mujoco';

const backend = createWebMujocoBackend({
  wasmUrl: '/assets/mujoco.wasm',
});

const run = await backend.startRun({ document, placements, registry });
```
