---
'@mica-js/editor': minor
---

升级 3D 工作台视口稳定性、正交 2D 俯视与高频批量编辑体验（#469）：

- 新增渲染质量档位（`renderQuality?: 'high' | 'balanced' | 'low'`）与 WebGL 上下文丢失/恢复护栏（`webglcontextlost` / `webglcontextrestored`）。
- 俯视图 `'top'` 升级为真正的 `OrthographicCamera`，锁定轨道旋转并贴合水平地面平面，支持与透视视图双向无缝同步焦点与缩放。
- 补齐拖框多选（含 Shift 追加与多选高亮）、子树复制/粘贴/复制副本（含内部 `mounts` 与内部导线 UUID 重映射及 `Ctrl/Cmd+C/V/D`）、`scene3d.removeProperty` 与多选批量 Y 轴旋转（`scene3d.rotateSelection`），全部支持单次 Undo/Redo。
