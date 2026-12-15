# @mica-js/document

Mica 文档领域纯数据契约与操作库，负责文档解析、校验、序列化、拓扑推导与编辑命令，不包含 UI、交互或仿真运行时。

## 公开入口

| 子路径                        | 说明                                                                                                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@mica-js/document`           | 共享诊断、资源引用、话题投递（`TopicInbox`）及载荷类型                                                                                                                    |
| `@mica-js/document/scene-3d`  | `.scene3d` 3D 联仿文档格式、校验与操作命令（[RFC 0030](../../docs/rfc/0030-scene-3d-document.md)）                                                                        |
| `@mica-js/document/fused`     | 统一器件清单（[RFC 0020](../../docs/rfc/0020-unified-device-package.md)）、模型接口（[RFC 0021](../../docs/rfc/0021-device-model-api.md)）、融合 `.sch` v2 文档及拓扑推导 |
| `@mica-js/document/schematic` | 经典 `.sch` 原理图文档、符号几何、网表与文档命令（见[格式说明](../../docs/formats/device.md)）                                                                            |
| `@mica-js/document/canvas`    | `.cnv` 画布文档、widget 实例与绑定校验                                                                                                                                    |

## 依赖边界

仅从 `@mica-js/core` 引入 `TimePs` 基础类型，不依赖任何编译器、仿真器或编辑器包；`@mica-js/document/fused` 与 `@mica-js/document/scene-3d` 保持纯数据与跨运行时可移植。
