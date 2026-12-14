---
'@mica-js/simulator': minor
'@mica-js/sdk': minor
'@mica-js/physics-mujoco': minor
'@mica-js/editor': minor
---

将机器级调试与 3D 工作台调试协议重构为器件内核级停驻语义（`pause(instanceId)` / `continue(instanceId)` / `reset(instanceId, { halt })`）：

- 单个 MCU 命中硬件断点、暂停或单步时仅停驻对应器件内核，虚拟时间、其余器件、MuJoCo 物理与音频继续推进。
- `@mica-js/physics-mujoco` 透传 `IScene3DDebugService` RPC，并在多分区电学协调器中按 `instanceId` 无死锁路由单步、断点、检查与芯片级复位。
- `@mica-js/editor/scene-3d` 暴露 `workbench.debug`，并在对象树、三维视口包围盒与悬停浮层显示已暂停器件标记。
