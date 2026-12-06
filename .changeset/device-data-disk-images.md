---
'@mica-js/document': minor
'@mica-js/sdk': minor
'@mica-js/editor': minor
---

`disk` 属性改用文档同级 `device-data/` 镜像：`.sch` 引用为 `{ "mode": "device-data", "path": ... }`，运行时通过 `readDisk` / `writeDisk` 按路径读取与回写；编辑器属性面板从宿主的 `device-data` 提供者选择或导入镜像，并在仿真结束时等待原路径写回完成。原先的资产库 `mode: "asset"` 磁盘引用不再接受。
