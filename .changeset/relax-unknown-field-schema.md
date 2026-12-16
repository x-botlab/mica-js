---
'@mica-js/document': patch
---

放宽 `@mica-js/document/fused` 与 `@mica-js/document/scene-3d` 解析器对未知字段的检查，统一忽略未知结构字段并在解析快照中略去（保留 `validateModelValue` 运行期载荷 `additionalProperties` 校验）。
