---
'@mica-js/editor': patch
'@mica-js/sdk': patch
---

修复 3D 节点绑定触控面拖动/释放投影使用绑定网格几何与 UV 范围并钳制 `(u, v)`，并按 RFC 0040 在回放相邻帧可见性变化或目标帧携带 `PHYSICS_BODY_FLAG_DISCONTINUOUS` 时直接采用目标帧位姿。
