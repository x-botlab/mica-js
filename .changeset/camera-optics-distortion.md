---
'@mica-js/sdk': minor
'@mica-js/physics-mujoco': minor
'@mica-js/editor': patch
---

3D 场景相机支持 Brown-Conrady 与 Fisheye（Kannala-Brandt）光学畸变模型、像场圆裁切、暗角、确定性像素噪声及 CPU 射线渲染性能优化（#508）：

- **`@mica-js/sdk`**：新增 `View3DCameraLens`、`View3DCameraFovAxis`、`View3DCameraLensModel` 类型定义与 `View3DCamera.lens` 字段，更新 `addCamera()` 校验规则（`fisheye` 支持 `fovDeg ∈ (5, 220)` 及多项式单调性校验）。
- **`@mica-js/physics-mujoco`**：在编译期预计算双精度 Ray LUT（含 Brown-Conrady 保定向阻尼牛顿反解与 Kannala-Brandt 区间保护牛顿-二分反解）、暗角增益表与有效像场掩码；优化热循环为零分配求交、零分配纹理/胶带采样、帧级不变量外提与精确球-锥粗剔除；`snapshotSensorDebug` 保持无噪声隔离且 `world.reset()` 重置相机噪声流。
- **`@mica-js/editor`**：适配 `createCameraFrustum` 的 `fovAxis` 与超广角/鱼眼视锥展示角钳制。
